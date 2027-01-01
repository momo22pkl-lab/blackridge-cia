'use strict';

/*
  BLACK RIDGE CITY CIA SYSTEM
  server.js

  This server is intentionally matched to the Socket.IO API used by the
  current BLACK RIDGE HTML UI (account:create, auth:claimChief, auth:login,
  join:request, admin:action, character:* , radio:* , sos:broadcast, etc.).

  Install:
    npm i express socket.io

  Run:
    node server.js

  Open:
    http://localhost:3000
*/

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { PostgresStateStore, checkReadiness, createReadinessReporter } = require('./state-store');
const { isPrimaryChief, restorePrimaryChiefInState } = require('./primary-chief-protection');
const { createOsdRouter } = require('./osd/server');
const { createOsdSsoTicketStore } = require('./osd/sso-tickets');
const { NotificationsStore } = require('./notifications-store');
const {
  DEFAULT_BLOCKED_TERMS,
  SECURITY_BLOCKED_TERMS_VERSION,
  canRestoreSecurityMember,
  inspectMessage,
  migrateBlockedTerms,
  normalizeBlockedTerms,
  normalizeMessage,
  parseBlockedTerms,
  updateBlockedTerms
} = require('./security-moderation');
const { isProfanityDetection, normalizeProfanityStrikes, registerProfanityStrike, resetProfanityStrikes } = require('./profanity-strikes');
const { registerPages } = require('./ibp/pages');
const { registerIBPSocket } = require('./ibp/handlers');
const { readChiefBootstrapConfig, withoutBootstrapCodes } = require('./chief-bootstrap');
const { registerOfficialWarnings } = require('./official-warnings');
const { WebPushStore, createWebPushTransport, injectMobilePushMarkup, registerMobilePushSocket } = require('./mobile-push');
const { WeaponArmoryStore } = require('./weapon-armory-store');
const { WantedPersonsStore } = require('./wanted-persons-store');
const { MilitaryPersonnelDossierStore } = require('./military-personnel-dossier-store');
const { injectWeaponArmoryMarkup, registerWeaponArmorySocket } = require('./weapon-armory-server');
const { injectWantedPersonsMarkup, registerWantedPersonsSocket } = require('./wanted-persons-server');
const { injectMilitaryPersonnelDossierMarkup } = require('./military-personnel-dossier-server');
const { registerMilitaryPersonnelDossierSocket } = require('./military-personnel-dossier-socket');
const {
  PuzzleSystemStore,
  injectPuzzleMarkup,
  registerPuzzleRoutes,
  registerPuzzleSocket,
  registerPublicPuzzleSocket
} = require('./puzzle-system');
const { injectCiaCipherHubMarkup } = require('./cia-cipher-hub');
const { injectCiaVoiceStudioMarkup, registerCiaVoiceStudioSocket } = require('./cia-voice-studio');
const { injectVoiceRadioMarkup, registerVoiceRadioSocket } = require('./voice-radio');
const { VoiceRadioStore } = require('./voice-radio-store');
const { registerShareRoute } = require('./voice-radio-share');
const radioVoiceStudio = require('./cia-voice-studio').createCiaVoiceStudioService();
const { injectCoverIdentityMarkup, registerCoverIdentitySocket } = require('./cover-identity');
const siteName = require('./site-name');
const { createPermissionCenter } = require('./permission-center');
const { canDeleteReport } = require('./report-permissions');
const { createRadioIceConfig } = require('./radio-ice-config');
const { installSocketModerationBoundary } = require('./moderation-boundaries');
const {
  accountIdentity,
  normalizeSocialContactName,
  normalizeSocialAccounts,
  normalizePlatformName,
  createManualSocialAccount,
  createDiscordSocialAccount,
  upsertSocialAccount,
  findDuplicateSocialAccountOwner
} = require('./social-accounts');

const DEFAULT_SECURITY_BLOCKED_TERMS = Object.freeze(DEFAULT_BLOCKED_TERMS.map(({ term }) => term));
const SECURITY_BLOCKED_TERM_LIMIT = 250;
const osdSsoTickets = createOsdSsoTicketStore();
const reportReadiness = createReadinessReporter();

function normalizeSecurityBlockedTerms(value) {
  return normalizeBlockedTerms(value, SECURITY_BLOCKED_TERM_LIMIT);
}

function injectOsdSsoMarkup(html) {
  if (typeof html !== 'string' || html.includes('data-osd-sso-client')) return html;
  const script = '<script src="/osd/sso-client.js" data-osd-sso-client defer></script>';
  return html.includes('</body>') ? html.replace('</body>', `${script}</body>`) : `${html}${script}`;
}

function getSecurityBlockedTerms() {
  if (!state.systemConfig || typeof state.systemConfig !== 'object' || Array.isArray(state.systemConfig)) state.systemConfig = {};
  const terms = normalizeSecurityBlockedTerms(state.systemConfig.securityBlockedTerms ?? DEFAULT_SECURITY_BLOCKED_TERMS);
  state.systemConfig.securityBlockedTerms = terms;
  return terms;
}

const PORT = Number(process.env.PORT || 3000);
const DATABASE_URL = String(process.env.DATABASE_URL || '').trim();
const IS_RENDER_RUNTIME = process.env.RENDER === 'true' || Boolean(process.env.RENDER_SERVICE_ID);
const LEGACY_DATA_FILE = path.resolve(path.join(__dirname, 'cia-data.json'));
const DEFAULT_DATA_FILE = IS_RENDER_RUNTIME
  ? path.join('/tmp', 'cia-data.json')
  : path.join(__dirname, '.blackridge-data', 'cia-data.json');
const DATA_FILE = path.resolve(
  IS_RENDER_RUNTIME && !DATABASE_URL
    ? path.join('/tmp', 'cia-data.json')
    : (process.env.CIA_DATA_FILE || DEFAULT_DATA_FILE)
);

function prepareFileStorage() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(DATA_FILE)) {
    const legacy = readLegacyStateFile();
    if (legacy && legacy.file !== DATA_FILE) {
      fs.copyFileSync(legacy.file, DATA_FILE);
      console.log('[BLACK RIDGE] Migrated existing data from ' + legacy.file + ' to ' + DATA_FILE);
    }
  }
}

let postgresPool = null;
let stateStore = null;
let notificationsStore = null;
let mobilePushStore = null;
let weaponArmoryStore = null;
let voiceRadioStore = null;
let wantedPersonsStore = null;
let militaryPersonnelDossierStore = null;
let puzzleStore = null;
let appEntryHtml = null;
const mobilePushTransport = createWebPushTransport();

const app = express();
const httpServer = http.createServer(app);
const commandAccess = require('./command-access').createCommandAccess();
app.use(commandAccess.http);
registerShareRoute(app, () => voiceRadioStore);
const io = new Server(httpServer, {
  maxHttpBufferSize: 6 * 1024 * 1024,
  cors: {
    origin: true,
    credentials: true
  }
});
io.use((socket, next) => {
  installSocketModerationBoundary(socket, {
    getActor: requireSocketUser,
    moderateOutgoingText
  });
  commandAccess.guard(socket, requireSocketUser, isPrimaryChief);
  commandAccess.register(socket, { getUser: requireSocketUser, isChief: isPrimaryChief, io });
  next();
});

siteName.configureSiteName(() => (state && state.settings ? state.settings.siteName : ''));
app.use(siteName.createSiteNameRewriter());
const brandImage = require('./brand-image');
const legalNotice = require('./legal-notice');
const radioArchive = require('./radio-archive');
const radioStore = radioArchive.createStore({ databaseUrl: process.env.DATABASE_URL, dir: path.join(__dirname, '.blackridge-data', 'radio') });
const radioRecorder = radioArchive.createArchive(radioStore);
const brandStore = brandImage.createStore({ databaseUrl: process.env.DATABASE_URL, dir: path.join(__dirname, '.blackridge-data', 'brand') });
app.use(brandImage.middleware(() => state, brandStore));
app.get('/brand-image.json', (req, res) => res.set('Cache-Control', 'no-store').json({ id: brandImage.currentId(state) }));
const sectorIdentity = require('./sector-identity');
sectorIdentity.configure(() => state);
app.get('/sector-identity.json', (req, res) => res.set('Cache-Control', 'no-store').json(sectorIdentity.identity(state)));
app.use(express.json({ limit: '8mb' }));
app.use(express.urlencoded({ extended: true }));
app.use((req, res, next) => {
  if (/^\/cia-data\.json(?:\.tmp)?$/i.test(req.path)) return res.sendStatus(404);
  next();
});
const osdRouter = createOsdRouter({
  getPool: () => postgresPool,
  moderateOutgoingText,
  consumeMilitarySsoTicket: (ticket) => {
    const issued = osdSsoTickets.consume(ticket);
    if (!issued) return null;
    const person = getUserById(issued.userId);
    if (!person ||
        normalizeRank(person.rank) !== 'CIA CHIEF' ||
        person.approved === false ||
        person.serviceApproved === false ||
        person.suspended === true ||
        person.securityStatus !== 'ACTIVE') return null;
    return {
      personnelId: String(person.id || ''),
      militaryCode: clean(person.publicCode, 100).toUpperCase()
    };
  },
  getPersonnel: () => state.cia_users.map((person) => ({
    id: person.id,
    militaryCode: clean(person.publicCode, 100).toUpperCase(),
    displayName: clean(person.identity?.fullName || person.name || '', 120),
    rank: normalizeRank(person.rank),
    active: person.approved !== false &&
      person.serviceApproved !== false &&
      person.suspended !== true &&
      person.securityStatus === 'ACTIVE'
  }))
});
const osdPublicFiles = new Set([
  '/', '/index.html', '/styles.css', '/app.js', '/qr-code.js',
  '/share.html', '/share.css', '/share.js', '/sso-client.js'
]);
const osdStatic = express.static(path.join(__dirname, 'osd'), { index: 'index.html' });
app.use('/osd', (req, res, next) => {
  if (!osdPublicFiles.has(req.path)) return res.sendStatus(404);
  return osdStatic(req, res, next);
});
app.use('/api/osd', osdRouter);

// Serve the standalone warning prototype without changing the main CIA or OSD entry points.
app.get('/blackridge-warning-prototype', (req, res) => {
  const entryPoint = path.join(__dirname, 'blackridge-warning-prototype', 'index.html');
  if (!fs.existsSync(entryPoint)) return res.status(404).send('BLACKRIDGE warning prototype not found.');
  return res.sendFile(entryPoint);
});

const publicAssets = Object.freeze({
  '/notifications.css': 'notifications.css',
  '/notifications-client.js': 'notifications-client.js',
  '/mobile-push-client.js': 'mobile-push-client.js',
  '/manifest.webmanifest': 'manifest.webmanifest',
  '/blackridge-push-icon-192.png': 'blackridge-push-icon-192.png',
  '/blackridge-push-icon-512.png': 'blackridge-push-icon-512.png',
  '/official-warnings.css': 'official-warnings.css',
  '/official-warnings-client.js': 'official-warnings-client.js',
  '/weapon-armory.css': 'weapon-armory.css',
  '/weapon-armory-client.js': 'weapon-armory-client.js',
  '/wanted-persons.css': 'wanted-persons.css',
  '/wanted-persons-client.js': 'wanted-persons-client.js',
  '/military-personnel-dossier.css': 'military-personnel-dossier.css',
  '/military-personnel-dossier-client.js': 'military-personnel-dossier-client.js',
  '/cover-identity.css': 'cover-identity.css',
  '/cover-identity-client.js': 'cover-identity-client.js',
  '/permission-center-client.js': 'permission-center-client.js',
  '/site-name-client.js': 'site-name-client.js',
  '/sector-identity-client.js': 'sector-identity-client.js',
  '/brand-image-client.js': 'brand-image-client.js',
  '/legal-notice-client.js': 'legal-notice-client.js',
  '/radio-archive-client.js': 'radio-archive-client.js',
  '/blackridge-cipher.css': 'blackridge-cipher.css',
  '/blackridge-cipher.js': 'blackridge-cipher.js',
  '/cia-cipher-hub.css': 'cia-cipher-hub.css',
  '/cia-cipher-hub-client.js': 'cia-cipher-hub-client.js',
  '/cia-voice-studio.css': 'cia-voice-studio.css',
  '/cia-voice-studio-client.js': 'cia-voice-studio-client.js',
  '/voice-radio.css': 'voice-radio.css',
  '/voice-radio-client.js': 'voice-radio-client.js',
  '/sos-alert-sound.js': 'sos-alert-sound.js',
  '/radio-signal-policy.js': 'radio-signal-policy.js',
  '/radio-audio-health.js': 'radio-audio-health.js',
  '/sos-alert.mp3': 'sos-alert.mp3',
  '/ibp/ibp.css': path.join('ibp', 'ibp.css'),
  '/ibp/ibp.js': path.join('ibp', 'ibp.js'),
  '/ibp/los-santos-map-reference.jpg': path.join('ibp', 'los-santos-map-reference.jpg'),
  '/brand-seal.jpg': path.join('blackridge-personnel-module', 'public', 'blackridge-official-seal.jpg'),
  '/command-access-client.js': 'command-access-client.js',
  '/warning-alert.mp3': 'warning-alert.mp3'
});

for (const [route, file] of Object.entries(publicAssets)) {
  app.get(route, (req, res) => res.sendFile(path.join(__dirname, file)));
}

registerPuzzleRoutes(app, { getStore: () => puzzleStore });

app.get('/service-worker.js', (req, res) => {
  res.set({
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Service-Worker-Allowed': '/',
    'X-Content-Type-Options': 'nosniff'
  });
  return res.sendFile(path.join(__dirname, 'service-worker.js'));
});

app.get(['/', '/index.html'], (req, res) => {
  const entryPoint = path.join(__dirname, 'index.html');
  if (!fs.existsSync(entryPoint)) {
    return res.status(404).send('BLACK RIDGE CIA: index.html not found.');
  }
  try {
    if (appEntryHtml === null) appEntryHtml = fs.readFileSync(entryPoint, 'utf8');
    return res.status(200).type('html').send(
      commandAccess.inject(injectVoiceRadioMarkup(injectCiaVoiceStudioMarkup(injectCiaCipherHubMarkup(injectPuzzleMarkup(injectOsdSsoMarkup(injectMilitaryPersonnelDossierMarkup(injectWantedPersonsMarkup(injectCoverIdentityMarkup(injectWeaponArmoryMarkup(injectMobilePushMarkup(appEntryHtml)))))))))))
    );
  } catch (_error) {
    return res.status(500).send('BLACK RIDGE CIA: index.html could not be loaded.');
  }
});

registerPages(app);

const now = () => new Date().toISOString();
const clean = (value, max = 1000) => String(value ?? '').trim().slice(0, max);
const redactSecurityReason = (value) => clean(value, 300)
  .replace(/\b(password|passcode|secret(?:\s+code)?|api[\s-]*key|access[\s-]*token|token)\s*(?::|=|\bis\b)\s*[^\s,;]+/giu, '$1=[REDACTED]')
  .replace(/(كلمة المرور|كلمه المرور|رمز الدخول|الكود السري)\s*(?::|=|هو)?\s*[^\s,;]+/gu, '$1=[محجوب]');
const lower = (value) => clean(value, 200).toLowerCase();
const makeId = (prefix = 'ID') => `${prefix}-${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
const RADIO_MAIN_CHANNELS = Object.freeze([
  { id: 'CH-1', name: 'القناة العامة', frequency: '104.50' },
  { id: 'TAC-1', name: 'قناة المطاردات', frequency: '108.20' },
  { id: 'CH-3', name: 'القيادة المشفرة', frequency: '112.90' },
  { id: 'CH-4', name: 'موجة 4', frequency: '114.50' },
  { id: 'CH-5', name: 'موجة 5', frequency: '116.50' },
  { id: 'CH-6', name: 'موجة 6', frequency: '118.50' },
  { id: 'CH-7', name: 'موجة 7', frequency: '120.50' },
  { id: 'CH-8', name: 'موجة 8', frequency: '122.50' },
  { id: 'CH-9', name: 'موجة 9', frequency: '124.50' },
  { id: 'CH-10', name: 'موجة 10', frequency: '126.50' }
]);
const RADIO_MAIN_CHANNEL_IDS = new Set(RADIO_MAIN_CHANNELS.map((channel) => channel.id));
const RADIO_PUBLIC_CHANNEL_IDS = new Set(RADIO_MAIN_CHANNELS.filter((channel) => channel.id !== 'CH-3').map((channel) => channel.id));
const RADIO_CUSTOM_CHANNEL_PREFIX = 'CUSTOM:';
const RADIO_CUSTOM_CHANNEL_LIMIT = 500;

function normalizeCustomRadioLabel(value) {
  const raw = String(value ?? '').normalize('NFKC');
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(raw)) return '';
  const label = raw.trim().replace(/\s+/gu, ' ');
  if (!label || label.length > 43) return '';
  return label;
}

function customRadioChannelKey(value) {
  const label = normalizeCustomRadioLabel(value);
  return label ? RADIO_CUSTOM_CHANNEL_PREFIX + label.toLowerCase() : '';
}

function isCustomRadioChannel(value) {
  return String(value ?? '').startsWith(RADIO_CUSTOM_CHANNEL_PREFIX);
}

function isPrivateRadioChannel(value) {
  const channel = String(value || 'CH-1');
  return channel === 'CH-3' || !RADIO_MAIN_CHANNEL_IDS.has(channel);
}

function normalizeCustomRadioChannels(value) {
  const channels = [];
  const seen = new Set();
  for (const entry of Array.isArray(value) ? value : []) {
    const source = entry && typeof entry === 'object' ? entry.label : entry;
    const label = normalizeCustomRadioLabel(source);
    const id = customRadioChannelKey(label);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const allowedUserIds = [];
    const allowedSet = new Set();
    for (const value of Array.isArray(entry?.allowedUserIds) ? entry.allowedUserIds : []) {
      const userId = clean(value, 120);
      if (!userId || allowedSet.has(userId)) continue;
      allowedSet.add(userId);
      allowedUserIds.push(userId);
      if (allowedUserIds.length >= 1000) break;
    }
    channels.push({
      id,
      label,
      createdAt: clean(entry?.createdAt, 40) || null,
      accessMode: entry?.accessMode === 'restricted' ? 'restricted' : 'open',
      allowedUserIds
    });
    if (channels.length >= RADIO_CUSTOM_CHANNEL_LIMIT) break;
  }
  return channels;
}

const CHIEF_BOOTSTRAP = readChiefBootstrapConfig(process.env);
const SYSTEM = Object.freeze({
  chiefRegistrationCode: CHIEF_BOOTSTRAP.registrationCode,
  chiefSaveCode: CHIEF_BOOTSTRAP.saveCode,
  memberRequestCode: '0012',
  defaultSalary: 580
});

function chiefBootstrapCodesAreConfigured() {
  return CHIEF_BOOTSTRAP.configured;
}

const EMPTY_STATE = {
  cia_users: [],
  cia_custom_radio_channels: [],
  cia_radio_bans: [],
  cia_queue: [],
  cia_support: [],
  cia_character_queue: [],
  cia_accounts: [],
  cia_chats: { global: [], private: {} },
  cia_sos: [],
  cia_reports: [],
  cia_cases: [],
  cia_map_locations: {},
  cia_morse_logs: [],
  cia_cipher_logs: [],
  cia_cipher_inbox: [],
  cia_hq_locations: [],
  cia_audit_logs: [],
  cia_security_incidents: [],
  cia_attendance: [],
  cia_operations: [],
  cia_notifications: [],
  cia_web_push_subscriptions: [],
  cia_cover_badges: [],
  cia_battalions: [],
  ibp_deployments: [],
  ibp_operations: [],
  ibp_intelligence: [],
  ibp_reports: [],
  ibp_messages: [],
  settings: {
    publicSalary: SYSTEM.defaultSalary,
    rankSalaries: {
      AGENT: SYSTEM.defaultSalary,
      'HIGH COMMANDER': SYSTEM.defaultSalary,
      'SUPREME COMMANDER': SYSTEM.defaultSalary,
      'CIA CHIEF': SYSTEM.defaultSalary
    }
  },
  systemConfig: {
    securityBlockedTerms: [...DEFAULT_SECURITY_BLOCKED_TERMS],
    securityBlockedTermsVersion: SECURITY_BLOCKED_TERMS_VERSION
  }
};

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function normalizePersistedState(parsed, source = 'persisted state') {
  if (typeof parsed === 'string') parsed = JSON.parse(parsed);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.cia_users)) {
    throw new Error('Persisted state at ' + source + ' is missing its required cia_users data; refusing to start with an empty state.');
  }
  const base = clone(EMPTY_STATE);
  const storedSystemConfig = parsed.systemConfig && typeof parsed.systemConfig === 'object'
    ? parsed.systemConfig
    : {};
  const securityBlockedTerms = migrateBlockedTerms(
    storedSystemConfig.securityBlockedTerms ?? base.systemConfig.securityBlockedTerms,
    storedSystemConfig.securityBlockedTermsVersion,
    SECURITY_BLOCKED_TERM_LIMIT
  );
  const loadedState = {
    ...base,
    ...parsed,
    settings: {
      ...base.settings,
      ...(parsed.settings || {}),
      rankSalaries: {
        ...(base.settings.rankSalaries || {}),
        ...((parsed.settings && parsed.settings.rankSalaries) || {})
      }
    },
    systemConfig: withoutBootstrapCodes({
      ...base.systemConfig,
      ...storedSystemConfig,
      securityBlockedTerms,
      securityBlockedTermsVersion: SECURITY_BLOCKED_TERMS_VERSION
    }),
    cia_chats: {
      global: Array.isArray(parsed.cia_chats?.global) ? parsed.cia_chats.global : [],
      private: parsed.cia_chats?.private && typeof parsed.cia_chats.private === 'object' ? parsed.cia_chats.private : {}
    },
    cia_custom_radio_channels: normalizeCustomRadioChannels(parsed.cia_custom_radio_channels),
    cia_radio_bans: Array.isArray(parsed.cia_radio_bans) ? parsed.cia_radio_bans : []
  };

  if (loadedState.settings.rankSalaries && loadedState.settings.rankSalaries['Senior Commander CIA'] !== undefined) {
    const legacySeniorSalary = Number(loadedState.settings.rankSalaries['Senior Commander CIA']);
    if (!Number.isFinite(Number(loadedState.settings.rankSalaries['SUPREME COMMANDER'])) || Number(loadedState.settings.rankSalaries['SUPREME COMMANDER']) === SYSTEM.defaultSalary) {
      if (Number.isFinite(legacySeniorSalary) && legacySeniorSalary >= 0) {
        loadedState.settings.rankSalaries['SUPREME COMMANDER'] = Math.floor(legacySeniorSalary);
      }
    }
    delete loadedState.settings.rankSalaries['Senior Commander CIA'];
  }

  for (const key of [
    'cia_users', 'cia_queue', 'cia_character_queue', 'cia_accounts',
    'cia_support', 'cia_sos', 'cia_reports', 'cia_cases', 'cia_hq_locations',
    'cia_morse_logs', 'cia_cipher_logs', 'cia_cipher_inbox', 'cia_audit_logs', 'cia_security_incidents', 'cia_attendance', 'cia_operations', 'cia_battalions',
    'cia_notifications', 'cia_web_push_subscriptions', 'cia_cover_badges', 'ibp_deployments', 'ibp_operations', 'ibp_intelligence', 'ibp_reports', 'ibp_messages'
  ]) {
    if (!Array.isArray(loadedState[key])) loadedState[key] = [];
  }
  if (!loadedState.cia_map_locations || typeof loadedState.cia_map_locations !== 'object') {
    loadedState.cia_map_locations = {};
  }

  const previousState = state;
  state = loadedState;
  try {
    normalizeAllUsers(loadedState);
  } finally {
    state = previousState;
  }
  return loadedState;
}

function readLegacyStateFile() {
  const candidates = [...new Set([
    DATA_FILE,
    LEGACY_DATA_FILE,
    path.join(__dirname, '.blackridge-data', 'cia-data.json'),
    path.join('/var/data', 'cia-data.json')
  ])];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      return { file, state: JSON.parse(fs.readFileSync(file, 'utf8')) };
    } catch (error) {
      throw new Error('Unable to read legacy state at ' + file + ': ' + error.message);
    }
  }
  return null;
}

function loadState() {
  if (!fs.existsSync(DATA_FILE)) return normalizePersistedState(clone(EMPTY_STATE), DATA_FILE);
  try {
    return normalizePersistedState(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')), DATA_FILE);
  } catch (error) {
    console.error('[BLACK RIDGE] Refusing to start without saved data at ' + DATA_FILE + ':', error.message);
    throw new Error('Unable to load persisted state at ' + DATA_FILE + ': ' + error.message);
  }
}

function saveState(options = {}) {
  if (stateStore) {
    const pendingWrite = stateStore.save(state, options);
    pendingWrite.catch((error) => {
      console.error('[BLACK RIDGE] Failed to persist state to PostgreSQL:', error.message);
    });
    return pendingWrite;
  }
  try {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, DATA_FILE);
    return Promise.resolve();
  } catch (error) {
    console.error('[BLACK RIDGE] Failed to save persistent state at ' + DATA_FILE + ':', error.message);
    throw new Error('Unable to persist application state at ' + DATA_FILE + ': ' + error.message);
  }
}


let state = clone(EMPTY_STATE);

const sessions = new Map();
const discordOAuthStates = new Map();
const accountCharacterLoginFailures = new Map();
const socketToUser = new Map();
const radioChannels = new Map();
const radioTalkers = new Map();
const radioIceConfigCache = new Map();
const radioIceConfigPending = new Map();
const pendingRequestSockets = new Map();
const supportThreadSockets = new Map();

async function getRadioIceConfigForSocket(socketId) {
  const cached = radioIceConfigCache.get(socketId);
  if (cached && cached.expiresAt > Date.now()) return cached.config;
  const pending = radioIceConfigPending.get(socketId);
  if (pending) return pending;
  const request = createRadioIceConfig(socketId).then((config) => {
    const cacheMs = config.turnStatus === 'configured' ? 50 * 60 * 1000 : 30000;
    radioIceConfigCache.set(socketId, { config, expiresAt: Date.now() + cacheMs });
    return config;
  }).finally(() => radioIceConfigPending.delete(socketId));
  radioIceConfigPending.set(socketId, request);
  return request;
}

function notificationCanReach(user, details) {
  if (!user || user.suspended || user.securityStatus !== 'ACTIVE' || user.approved === false || user.serviceApproved === false) return false;
  const targetUserId = details.targetUserId ? String(details.targetUserId) : '';
  const sourceUserId = details.sourceUserId ? String(details.sourceUserId) : '';
  if (details.type === 'SECURITY' && details.leadershipOnly === true) return details.chiefOnly === true ? isChief(user) : isSecuritySupervisor(user);
  if (details.type === 'SYSTEM' && details.leadershipOnly === true) return isLeadership(user);
  if (details.type === 'MESSAGE' || details.type === 'SALARY' || details.type === 'TRANSACTION' || details.type === 'FINANCE') {
    return !!targetUserId && user.id === targetUserId;
  }
  if (details.type === 'SOS') return user.id !== sourceUserId;
  if (details.type === 'WARNING' || details.type === 'WARNING_RESPONSE') {
    return !!targetUserId && user.id === targetUserId;
  }
  if (details.type === 'OPERATION') {
    const ownCode = clean(user.publicCode, 100).toUpperCase();
    const memberCodes = Array.isArray(details.memberCodes) ? details.memberCodes : [];
    return user.id !== sourceUserId && (rankLevel(user.rank) >= 2 ||
      (!!ownCode && memberCodes.some((code) => clean(code, 100).toUpperCase() === ownCode)));
  }
  if (details.type === 'CASE') {
    const ownCode = clean(user.publicCode, 100).toUpperCase();
    return isLeadership(user) ||
      (!!ownCode && clean(details.createdByCode, 100).toUpperCase() === ownCode) ||
      (!!ownCode && clean(details.assignedCode, 100).toUpperCase() === ownCode);
  }
  if (details.type === 'REPORT') {
    return isLeadership(user) ||
      (!!targetUserId && user.id === targetUserId) ||
      details.isSecret !== true;
  }
  if (details.type === 'LOGIN') return isLeadership(user) && user.id !== sourceUserId;
  if (['RANK', 'PERMISSION', 'PROFILE', 'REQUEST', 'SECURITY'].includes(details.type)) {
    return (!!targetUserId && user.id === targetUserId) ||
      (details.leadershipOnly === true && isLeadership(user));
  }
  return (!!targetUserId && user.id === targetUserId) ||
    (details.leadershipOnly === true && isLeadership(user));
}

async function sendNotificationCounts(userId) {
  if (!notificationsStore || !userId) return null;
  try {
    try {
      await notificationsStore.markDelivered(userId);
    } catch (error) {
      console.error('[BLACK RIDGE] Could not mark queued notifications delivered:', error.message);
    }
    const counts = await notificationsStore.countsForUser(userId);
    for (const socketId of sessions.get(userId) || []) {
      const targetSocket = io.sockets.sockets.get(socketId);
      if (targetSocket) targetSocket.emit('notification:count', counts);
    }
    return counts;
  } catch (error) {
    console.error('[BLACK RIDGE] Could not load notification counts:', error.message);
    return null;
  }
}

async function publishNotifications(recipients, details = {}) {
  if (!notificationsStore || !Array.isArray(recipients) || !recipients.length) return [];
  const seen = new Set();
  const targets = recipients.filter((user) => {
    if (!user || seen.has(user.id) || !notificationCanReach(user, details)) return false;
    seen.add(user.id);
    return true;
  });
  if (!targets.length) return [];
  const priority = ['CRITICAL', 'HIGH', 'NOTICE', 'SYSTEM'].includes(String(details.priority || '').toUpperCase())
    ? String(details.priority).toUpperCase()
    : 'NOTICE';
  const source = details.sourceUserId ? state.cia_users.find((user) => user.id === details.sourceUserId) : null;
  const records = targets.map((user) => ({
    id: makeId('NTF'),
    userId: user.id,
    type: clean(details.type || 'SYSTEM', 40).toUpperCase(),
    title: clean(details.title || (siteName.brandUpper() + ' INTELLIGENCE'), 180),
    message: clean(details.message || '', ['WARNING', 'WARNING_RESPONSE', 'COMMAND_CIRCULAR'].includes(String(details.type || '').toUpperCase()) ? 3000 : 1000),
    priority,
    status: (sessions.get(user.id)?.size || 0) > 0 ? 'DELIVERED' : 'SENT',
    sourceUserId: source?.id || null,
    sourceCode: clean(details.sourceCode || source?.publicCode || '', 100),
    relatedId: clean(details.relatedId || '', 200) || null,
    metadata: {
      ...(details.metadata && typeof details.metadata === 'object' && !Array.isArray(details.metadata)
        ? details.metadata
        : {}),
      ...(source && (isChief(user) || user.id === source.id || details.sourceNameVisible === true)
        ? { sourceName: clean(source.identity?.fullName || source.name, 120) }
        : {})
    }
  }));
  try {
    const created = await notificationsStore.createMany(records);
    const countsToRefresh = new Set();
    for (const notification of created) {
      countsToRefresh.add(notification.userId);
      for (const socketId of sessions.get(notification.userId) || []) {
        const targetSocket = io.sockets.sockets.get(socketId);
        if (targetSocket) targetSocket.emit('notification:new', notification);
      }
    }
    await Promise.all([...countsToRefresh].map(sendNotificationCounts));
    return created;
  } catch (error) {
    console.error('[BLACK RIDGE] Notification persistence failed:', error.message);
    return [];
  }
}

async function persistPushNotifications(records) {
  if (!notificationsStore || !Array.isArray(records) || !records.length) return [];
  const created = await notificationsStore.createMany(records);
  const usersToRefresh = new Set();
  for (const notification of created) {
    usersToRefresh.add(notification.userId);
    for (const socketId of sessions.get(notification.userId) || []) {
      const targetSocket = io.sockets.sockets.get(socketId);
      if (targetSocket) targetSocket.emit('notification:new', notification);
    }
  }
  await Promise.all([...usersToRefresh].map(sendNotificationCounts));
  return created;
}

function missionMapColor(value) {
  const color = String(value || '').trim();
  return /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : '#facc15';
}
const MISSION_DRAWING_SHAPES = new Set(['freehand', 'circle', 'rectangle', 'line', 'polygon']);

const MORSE_CODES = Object.freeze({"0":"-----","1":".----","2":"..---","3":"...--","4":"....-","5":".....","6":"-....","7":"--...","8":"---..","9":"----.","A":".-","B":"-...","C":"-.-.","D":"-..","E":".","F":"..-.","G":"--.","H":"....","I":"..","J":".---","K":"-.-","L":".-..","M":"--","N":"-.","O":"---","P":".--.","Q":"--.-","R":".-.","S":"...","T":"-","U":"..-","V":"...-","W":".--","X":"-..-","Y":"-.--","Z":"--..",".":".-.-.-",",":"--..--","?":"..--..","'":".----.","!":"-.-.--","/":"-..-.","(":"-.--.",")":"-.--.-","&":".-...",":":"---...",";":"-.-.-.","=":"-...-","+":".-.-.","-":"-....-","\"":".-..-.","$":"...-..-","@":".--.-."});
const MORSE_CHARACTERS = Object.fromEntries(Object.entries(MORSE_CODES).map(([character, code]) => [code, character]));

function normalizeRank(rank) {
  const value = clean(rank, 100).toUpperCase();

  if (value === 'CIA CHIEF') return 'CIA CHIEF';

  if (
    value === 'SUPREME COMMANDER' ||
    value === 'SENIOR COMMANDER' ||
    value === 'SENIOR COMMANDER CIA'
  ) {
    return 'SUPREME COMMANDER';
  }

  if (value === 'HIGH COMMANDER') return 'HIGH COMMANDER';

  return 'AGENT';
}

function rankLabel(rank) {
  switch (normalizeRank(rank)) {
    case 'CIA CHIEF':
      return 'CIA CHIEF';

    case 'SUPREME COMMANDER':
      return 'Senior Commander CIA';

    case 'HIGH COMMANDER':
      return 'High Commander';

    default:
      return 'Agent';
  }
}

function rankLevel(rank) {
  switch (normalizeRank(rank)) {
    case 'CIA CHIEF':
      return 4;

    case 'SUPREME COMMANDER':
      return 3;

    case 'HIGH COMMANDER':
      return 2;

    default:
      return 1;
  }
}

function defaultSalaryForRank(rank) {
  const normalized = normalizeRank(rank);

  const configured = Number(
    state &&
    state.settings &&
    state.settings.rankSalaries
      ? state.settings.rankSalaries[normalized]
      : NaN
  );

  return Number.isFinite(configured) && configured >= 0
    ? Math.floor(configured)
    : SYSTEM.defaultSalary;
}

function canManageBank(actor, target) {
  if (permissionCenter.granted(actor, 'bank.manage') && target && !isChief(target)) return true;
  if (!actor || !target) return false;

  if (isChief(actor)) return true;

  if (isSenior(actor)) {
    return (
      target.id !== actor.id &&
      !isChief(target) &&
      !isSenior(target)
    );
  }

  if (isHighCommander(actor)) {
    return normalizeRank(target.rank) === 'AGENT';
  }

  return false;
}

function canDepositBank(actor, target) {
  if (!actor || !target) return false;

  if (isChief(actor)) return true;

  if (isSenior(actor)) {
    return !isChief(target) && !isSenior(target);
  }

  return false;
}

function canSetRankSalary(actor, rank) {
  if (!actor) return false;

  const desired = normalizeRank(rank);

  if (isChief(actor)) return true;

  if (isSenior(actor)) {
    return (
      desired === 'AGENT' ||
      desired === 'HIGH COMMANDER'
    );
  }

  if (isHighCommander(actor)) {
    return desired === 'AGENT';
  }

  return false;
}

const isChief = (user) => 
  !!user && normalizeRank(user.rank) === 'CIA CHIEF';

const isSenior = (user) => 
  !!user && normalizeRank(user.rank) === 'SUPREME COMMANDER';

const isHighCommander = (user) => 
  !!user && normalizeRank(user.rank) === 'HIGH COMMANDER';

const isMorseSupervisor = (user) =>
  isChief(user);

const isSecuritySupervisor = (user) =>
  isChief(user) || isSenior(user) || isHighCommander(user);

function morseLogForViewer(log, viewer) {
  if (!log || !isMorseSupervisor(viewer)) return null;
  const visibleLog = { ...log };
  if (!isChief(viewer)) {
    delete visibleLog.realName;
    delete visibleLog.userName;
    delete visibleLog.userId;
  }
  return visibleLog;
}

function cipherLogForViewer(log, viewer) {
  if (!log || !isMorseSupervisor(viewer)) return null;
  return { ...log };
}

function appendCipherAuditLog(actor, sourceCode, translation, activity) {
  const log = {
    id: makeId('CIPHER'),
    userId: actor.id,
    realName: clean(actor.identity?.fullName || actor.name, 160),
    userName: clean(actor.name, 120),
    publicCode: clean(actor.publicCode, 100),
    rank: normalizeRank(actor.rank),
    rankLabel: rankLabel(actor.rank),
    activity,
    sourceCode: clean(sourceCode, 120000),
    translation: String(translation || '').trim(),
    at: now()
  };
  state.cia_cipher_logs.unshift(log);
  state.cia_cipher_logs = state.cia_cipher_logs.slice(0, 10);
  saveState();
  emitState();

  const connectedSockets = io.sockets && io.sockets.sockets;
  const socketList = connectedSockets instanceof Map
    ? connectedSockets.values()
    : Object.values(connectedSockets || {});
  for (const targetSocket of socketList) {
    const recipient = requireAuthenticatedUser(targetSocket);
    if (isMorseSupervisor(recipient)) {
      const visibleLog = cipherLogForViewer(log, recipient);
      if (visibleLog) targetSocket.emit('cipher:activity', { log: visibleLog });
    }
  }
  return log;
}

function cipherInboxMessageForViewer(message, viewer) {
  if (!message || !isChief(viewer)) return null;
  return { ...message };
}

const isLeadership = (user) =>
  isChief(user) || isSenior(user);

const canManageOperations = (user) => permissionCenter.canManageOperations(user, rankLevel);

function ensureBank(user) {
  if (!user.bank || typeof user.bank !== 'object') {
    user.bank = {};
  }

  if (!Number.isFinite(Number(user.bank.balance))) {
    user.bank.balance = 0;
  }

  user.bankAccount = clean(user.bankAccount || '', 60);

  if (!Number.isFinite(Number(user.bank.salary))) {
    user.bank.salary = defaultSalaryForRank(user.rank);
  }

  if (!Object.prototype.hasOwnProperty.call(user.bank, 'lastSalaryAt')) {
    user.bank.lastSalaryAt = null;
  }

  if (!Object.prototype.hasOwnProperty.call(user.bank, 'salaryClaimedToday')) {
    user.bank.salaryClaimedToday = false;
  }

  user.bank.frozen = user.bank.frozen === true;
  user.bank.enabled = user.bank.enabled !== false;
  user.bank.salaryEnabled = user.bank.salaryEnabled !== false;

  // Older records may have stored a BANK-* identifier or already saved a
  // military code. Migrate those existing bindings without allowing a second link.
  const hadLegacyBankBinding =
    /^BANK-/i.test(user.bankAccount) ||
    /^BANK-/i.test(clean(user.bank.bankCode || '', 60));
  const hadExistingBinding =
    user.bank.militaryCodeLinked === true ||
    !!user.bankAccount ||
    hadLegacyBankBinding;
  if (user.publicCode && hadExistingBinding) {
    user.bankAccount = user.publicCode;
    user.bank.militaryCodeLinked = true;
  } else {
    user.bank.militaryCodeLinked = user.bank.militaryCodeLinked === true;
  }
  if (user.publicCode) user.bank.bankCode = user.publicCode;

  return user.bank;
}

function hasLinkedMilitaryBankCode(user) {
  if (!user) return false;
  const bank = ensureBank(user);
  return bank.militaryCodeLinked === true &&
    !!user.publicCode &&
    user.bankAccount === user.publicCode &&
    bank.bankCode === user.publicCode;
}

function normalizeUser(user) {
  if (!user.id) user.id = makeId('USER');

  user.name = clean(user.name || 'Unnamed', 120);
  user.rank = normalizeRank(user.rank);
  user.publicCode = clean(user.publicCode || '', 100);
  user.secretCode = clean(user.secretCode || '', 100);
  user.status = clean(user.status || 'في الخدمة', 100);

  user.approved = user.approved !== false;
  user.activeService = user.activeService !== false;
  user.serviceApproved = user.serviceApproved !== false;
  user.identityApprovalPending = user.identityApprovalPending === true;
  user.rejectionMessage = clean(user.rejectionMessage || '', 500);
  user.suspensionReason = clean(user.suspensionReason || '', 1000);
  user.suspended = user.suspended === true;
  user.securityStatus = ['ACTIVE', 'SECURITY_RESTRICTED', 'SUSPENDED'].includes(user.securityStatus)
    ? user.securityStatus
    : (user.suspended ? 'SUSPENDED' : 'ACTIVE');
  if (user.suspended) user.securityStatus = 'SUSPENDED';
  user.securityViolationCount = Math.max(0, Math.floor(Number(user.securityViolationCount) || 0));
  user.profanityStrikes = normalizeProfanityStrikes(user.profanityStrikes);
  user.online = user.online === true;

  user.identity = user.identity || null;
  user.identityRequired = user.identityRequired !== false;
  user.identityApproved = user.identityApproved === true || (user.serviceApproved !== false && !!user.identity && user.identityApprovalPending !== true);
  user.serviceApprovalPending = user.serviceApprovalPending === true;

  user.loginCount = Number(user.loginCount || 0);
  user.lastLoginAt = user.lastLoginAt || null;
  user.lastLogoutAt = user.lastLogoutAt || null;
  user.lastSeenAt = user.lastSeenAt || user.lastLogoutAt || user.lastLoginAt || null;
  user.lastNotificationCheckAt = user.lastNotificationCheckAt || null;
  user.notificationSessionSinceAt = user.notificationSessionSinceAt || null;

  user.radioChannel = clean(user.radioChannel || 'CH-1', 50);
  user.radioOnline = user.radioOnline === true;

  user.hobbies = clean(user.hobbies || '', 1000);
  user.socialContactName = normalizeSocialContactName(user.socialContactName);
  user.socialAccounts = normalizeSocialAccounts(user.socialAccounts);

  user.accountId = user.accountId || null;
  user.characterOwnerId =
    user.characterOwnerId ||
    user.accountId ||
    user.id;

  user.characterType =
    user.characterType ||
    'main';

  user.separatedAt =
    user.separatedAt ||
    null;

  user.separationReason =
    user.separationReason ||
    '';

  ensureBank(user);

  return user;
}

function normalizeAllUsers(targetState) {
  for (const user of targetState.cia_users || []) {
    normalizeUser(user);
  }
  restorePrimaryChiefInState(targetState);
}

function makePublicCode(rank) {
  const prefix = {
    'CIA CHIEF': 'CHIEF',
    'SUPREME COMMANDER': 'SC',
    'HIGH COMMANDER': 'HC',
    'AGENT': 'AG'
  }[normalizeRank(rank)] || 'AG';

  let value;

  do {
    value =
      `${prefix}-${Math.floor(100 + Math.random() * 900)}`;
  } while (
    state.cia_users.some(
      (u) => u.publicCode === value
    )
  );

  return value;
}

function makeSecretCode() {
  let value;

  do {
    value =
      String(Math.floor(1000 + Math.random() * 9000));
  } while (
    state.cia_users.some(
      (u) => u.secretCode === value
    ) ||
    value === SYSTEM.memberRequestCode ||
    value === SYSTEM.chiefRegistrationCode ||
    value === SYSTEM.chiefSaveCode
  );

  return value;
}

function validateSecretCode(value, target = null) {
  const code = clean(value, 100);

  if (code.length < 4) {
    return 'الكود يجب أن يكون 4 أحرف/أرقام على الأقل.';
  }

  if (code === SYSTEM.memberRequestCode) {
    return 'هذا الكود محجوز لطلبات القبول.';
  }

  if (code === SYSTEM.chiefRegistrationCode) {
    return 'هذا الكود محجوز لتأسيس القيادة.';
  }

  if (code === SYSTEM.chiefSaveCode) {
    return 'هذا الكود محجوز كرمز حماية القيادة.';
  }

  if (
    state.cia_users.some(
      (u) =>
        u.id !== target?.id &&
        u.secretCode === code
    )
  ) {
    return 'كود الدخول مستخدم من شخصية أخرى.';
  }

  return null;
}

function getUserById(userId) {
  return (
    state.cia_users.find(
      (u) => u.id === userId
    ) || null
  );
}

function getUserByPublicCode(publicCode) {
  const wanted = clean(publicCode, 100);

  return (
    state.cia_users.find(
      (u) => u.publicCode === wanted
    ) || null
  );
}

function getUserByMilitaryOrSecretCode(value) {
  const wanted = clean(value, 100);

  return (
    state.cia_users.find(
      (u) =>
        u.publicCode === wanted ||
        u.secretCode === wanted
    ) || null
  );
}

function findUser(name, secretCode) {
  const n = lower(name);
  const c = clean(secretCode, 100);

  return (
    state.cia_users.find(
      (u) =>
        lower(u.name) === n &&
        u.secretCode === c &&
        u.approved !== false &&
        u.suspended !== true &&
        u.securityStatus === 'ACTIVE'
    ) || null
  );
}

function publicUser(user, viewer = null) {
  if (!user) return null;

  const leadership = isLeadership(viewer);
  const canSeeOtherNames = isChief(viewer);
  const self =
    !!viewer &&
    viewer.id === user.id;
  const sameCharacterOwner = !!viewer && (
    (!!viewer.accountId && !!user.accountId && viewer.accountId === user.accountId) ||
    (user.characterOwnerId || user.accountId || user.id) === (viewer.characterOwnerId || viewer.id)
  );
  const canSeeCharacterOwnership = self || leadership || sameCharacterOwner;
  const privateRadio = isPrivateRadioChannel(user.radioChannel);
  const canSeeRadioChannel = self || isLeadership(viewer) || !privateRadio;

  const result = {
    id: user.id,
    publicCode: user.publicCode,

    name:
      self
        ? user.name
        : canSeeOtherNames
          ? (user.identity?.fullName || user.name)
          : null,

    rank: normalizeRank(user.rank),
    rankLabel: rankLabel(user.rank),

    online: !!user.online,

    status:
      user.status ||
      'في الخدمة',

    loginCount:
      Number(user.loginCount || 0),

    lastLoginAt:
      user.lastLoginAt || null,

    lastLogoutAt:
      user.lastLogoutAt || null,

    identity:
      self || canSeeOtherNames
        ? (user.identity || null)
        : null,

    identityRequired:
      user.identityRequired !== false,

    characterOwnerId:
      canSeeCharacterOwnership ? (user.characterOwnerId || user.accountId || user.id) : null,

    characterType:
      canSeeCharacterOwnership ? (user.characterType || 'main') : null,

    accountId:
      self || canSeeOtherNames
        ? user.accountId || null
        : null,

    activeService:
      user.activeService !== false,

    serviceApproved:
      user.serviceApproved !== false,

    identityApprovalPending:
      user.identityApprovalPending === true,

    identityApproved:
      self || leadership ? user.identityApproved === true : false,

    serviceApprovalPending:
      self || isChief(viewer) ? user.serviceApprovalPending === true : false,

    rejectionMessage:
      self
        ? (user.rejectionMessage || '')
        : '',

    suspended:
      user.suspended === true,

    securityStatus:
      self || isSecuritySupervisor(viewer)
        ? (user.suspended ? 'SUSPENDED' : (user.securityStatus || 'ACTIVE'))
        : null,

    bank:
      self || canSeeOtherNames
        ? {
            accountNumber:
              user.bankAccount || '',

            balance:
              ensureBank(user).balance,

            salary:
              ensureBank(user).salary,

            lastSalaryAt:
              ensureBank(user).lastSalaryAt,

            frozen:
              !!ensureBank(user).frozen,

            enabled:
              ensureBank(user).enabled !== false,

            salaryEnabled:
              ensureBank(user).salaryEnabled !== false,

            bankCode:
              ensureBank(user).bankCode ||
              null,

            militaryCodeLinked:
              ensureBank(user).militaryCodeLinked === true
          }
        : null,

    radioChannel:
      canSeeRadioChannel ? (user.radioChannel || 'CH-1') : null,

    ibpLanguage:
      user.ibpLanguage === 'en' ? 'en' : 'ar',

    radioOnline:
      canSeeRadioChannel && !!user.radioOnline
  };

  if (self || canManageMember(viewer, user)) {
    result.socialAccounts = normalizeSocialAccounts(user.socialAccounts);
    result.socialContactName = normalizeSocialContactName(user.socialContactName);
  }

  if (self) {
    result.secretCode =
      user.secretCode;

    result.hobbies =
      user.hobbies || '';
  } else if (leadership) {
    result.hobbies =
      user.hobbies || '';
  }

  return result;
}

function addAuditLog(
  action,
  actor = null,
  target = null,
  details = ''
) {
  state.cia_audit_logs.unshift({
    id: makeId('AUD'),

    action:
      clean(action, 120),

    actorId:
      actor?.id || null,

    actorName:
      actor?.name || '',

    actorCode:
      actor?.publicCode || '',

    targetId:
      target?.id || null,

    targetName:
      target?.name || '',

    targetCode:
      target?.publicCode || '',

    details:
      clean(details, 1000),

    at: now()
  });

  state.cia_audit_logs =
    state.cia_audit_logs.slice(0, 500);
}

function isProfanitySecurityIncident(incident) {
  return !!incident && isProfanityDetection({ type: incident.type });
}

function isProfanitySeparation(incident) {
  return isProfanitySecurityIncident(incident) &&
    incident.action === 'MEMBER_SUSPENDED' &&
    incident.status === 'SUSPENDED' &&
    Number(incident.profanityStrikeCount) >= 3;
}

function securityIncidentCanBeViewed(incident, viewer) {
  if (!incident || !viewer || incident.securityCenterHiddenAt) return false;
  return isChief(viewer) || (isSecuritySupervisor(viewer) && isProfanitySeparation(incident));
}

function recordSecurityEvent({
  actor = null,
  target = null,
  action,
  type = 'SECURITY',
  level = 1,
  reason = '',
  status = 'REVIEW_REQUIRED',
  relatedId = null,
  notificationCount = null,
  profanityStrikeCount = null,
  profanityTerm = null
}) {
  const timestamp = now();
  const incident = {
    id: makeId('SEC'),
    userId: target?.id || actor?.id || null,
    userName: clean(target?.identity?.fullName || target?.name || actor?.name || '', 120),
    publicCode: clean(target?.publicCode || actor?.publicCode || '', 100),
    rank: normalizeRank(target?.rank || actor?.rank || 'AGENT'),
    actorId: actor?.id || null,
    actorName: clean(actor?.identity?.fullName || actor?.name || '', 120),
    actorCode: clean(actor?.publicCode || '', 100),
    actorRank: normalizeRank(actor?.rank || 'AGENT'),
    timestamp,
    at: timestamp,
    type: clean(type, 80).toUpperCase(),
    level: `LEVEL ${Math.max(1, Math.min(4, Number(level) || 1))}`,
    severity: `LEVEL ${Math.max(1, Math.min(4, Number(level) || 1))}`,
    action: clean(action, 80).toUpperCase(),
    reason: redactSecurityReason(reason),
    status: clean(status, 40).toUpperCase(),
    ...(relatedId ? { relatedId: clean(relatedId, 200) } : {}),
    ...(Number.isFinite(notificationCount) ? { notificationCount } : {}),
    ...(Number.isFinite(profanityStrikeCount) ? { profanityStrikeCount } : {}),
    ...(isProfanitySecurityIncident({ type }) && typeof profanityTerm === 'string' && clean(profanityTerm, 80)
      ? { profanityTerm: clean(profanityTerm, 80) }
      : {})
  };
  state.cia_security_incidents.unshift(incident);
  state.cia_security_incidents = state.cia_security_incidents.slice(0, 2000);
  addAuditLog(
    `SECURITY_${incident.action}`,
    actor,
    target,
    `${incident.type} // ${incident.level} // ${incident.reason} // ${incident.status}`
  );
  saveState();
  for (const targetSocket of io.sockets.sockets.values()) {
    const viewer = targetSocket.userId ? getUserById(targetSocket.userId) : null;
    if (viewer && securityIncidentCanBeViewed(incident, viewer)) {
      const visibleIncident = securityEventForViewer(incident, viewer);
      if (visibleIncident) targetSocket.emit('security:incident', visibleIncident);
    }
  }
  return incident;
}

function securityEventForViewer(incident, viewer) {
  if (!securityIncidentCanBeViewed(incident, viewer)) return null;
  const result = {
    id: incident.id,
    publicCode: incident.publicCode,
    rank: incident.rank,
    timestamp: incident.timestamp || incident.at,
    type: incident.type,
    level: incident.level,
    action: incident.action,
    status: incident.status,
    relatedId: incident.relatedId || null,
    ...(Number.isFinite(incident.profanityStrikeCount) ? { profanityStrikeCount: incident.profanityStrikeCount } : {})
  };
  if (isChief(viewer)) {
    result.userId = incident.userId;
    result.userName = incident.userName;
    result.actorId = incident.actorId;
    result.actorName = incident.actorName;
    result.actorCode = incident.actorCode || '';
    result.actorRank = incident.actorRank || '';
    if (isProfanitySecurityIncident(incident) && incident.profanityTerm) {
      result.profanityTerm = clean(incident.profanityTerm, 80);
    }
    result.severity = incident.severity;
    if (Number.isFinite(incident.notificationCount)) result.notificationCount = incident.notificationCount;
    const suspendedMember = incident.type === 'MANUAL_REVIEW' && incident.action === 'MEMBER_SUSPENDED'
      ? state.cia_users.find((user) => user.id === incident.userId)
      : null;
    result.reason = redactSecurityReason(incident.reason || suspendedMember?.suspensionReason || '');
  }
  return result;
}

async function notifySecurityLeadership(incident, options = {}) {
  const profanitySeparation = isProfanitySeparation(incident);
  const priority = incident.level === 'LEVEL 4' || incident.level === 'LEVEL 3'
    ? 'CRITICAL'
    : incident.level === 'LEVEL 2' ? 'HIGH' : 'NOTICE';
  const notifications = await publishNotifications(state.cia_users, {
    type: 'SECURITY',
    title: 'SECURITY ALERT',
    message: clean(options.message || `${incident.publicCode ? `#${incident.publicCode}` : 'عضو'} — ${incident.type} — ${incident.level} — ${incident.action}`, 500),
    priority,
    sourceUserId: incident.userId,
    sourceCode: incident.publicCode,
    relatedId: incident.id,
    leadershipOnly: true,
    chiefOnly: !profanitySeparation,
    metadata: {
      incidentId: incident.id,
      publicCode: incident.publicCode,
      rank: incident.rank,
      type: incident.type,
      level: incident.level,
      action: incident.action,
      status: incident.status,
      ...(Number.isFinite(incident.profanityStrikeCount) ? { profanityStrikeCount: incident.profanityStrikeCount } : {}),
      ...(incident.profanityStrikeCount && incident.reason ? { reason: incident.reason } : {})
    }
  });
  if (notifications.length) {
    recordSecurityEvent({
      actor: null,
      target: state.cia_users.find((user) => user.id === incident.userId) || null,
      action: 'NOTIFICATION_CREATED',
      type: 'SECURITY_NOTIFICATION',
      level: Number(incident.level.replace('LEVEL ', '')) || 1,
      reason: `Security alert delivered to ${notifications.length} leadership account(s).`,
      status: 'DELIVERED',
      relatedId: incident.id,
      notificationCount: notifications.length
    });
  }
  return notifications;
}

function endRestrictedSessions(user, reason) {
  for (const socketId of [...(sessions.get(user.id) || [])]) {
    const targetSocket = io.sockets.sockets.get(socketId);
    if (!targetSocket) continue;
    targetSocket.emit('security:restricted', {
      status: user.securityStatus,
      reason: clean(reason, 300)
    });
    targetSocket.disconnect(true);
  }
}

async function recordModerationViolation(actor, detection, channel) {
  if (isProfanityDetection(detection)) {
    const protectedChief = isPrimaryChief(actor);
    const strike = protectedChief
      ? { count: normalizeProfanityStrikes(actor.profanityStrikes) + 1, separated: false }
      : registerProfanityStrike(actor);
    if (protectedChief) actor.profanityStrikes = strike.count;
    const separated = !protectedChief && strike.separated;
    const channelName = clean(channel, 40).toUpperCase();
    const memberMessage = protectedChief
      ? `تحذير رسمي: تم حظر الرسالة وتسجيل المخالفة ${strike.count}. لا يؤدي نظام المخالفات إلى إيقاف حساب CIA CHIEF.`
      : strike.count === 1
      ? 'تحذير أولي رسمي من القيادة بسبب استخدام ألفاظ مسيئة. تم حظر رسالتك. المخالفة 1/3.'
      : strike.count === 2
        ? 'تحذير ثانوي رسمي من القيادة بسبب تكرار استخدام ألفاظ مسيئة. تم حظر رسالتك. المخالفة 2/3، والتكرار التالي يؤدي إلى فصلك من الخدمة.'
        : 'تحذير نهائي: تم فصلك من الخدمة بسبب تكرار المخالفات اللفظية للمرة الثالثة (3/3). يحق للقائد فقط إعادتك للخدمة.';
    const reason = `PROFANITY_STRIKE_${strike.count}${separated ? '_AUTO_SEPARATION' : ''} // ${detection.reason} // CHANNEL_${channelName}`;

    const incident = recordSecurityEvent({
      actor,
      target: actor,
      action: separated ? 'MEMBER_SUSPENDED' : 'PROFANITY_WARNING',
      type: detection.type,
      level: separated ? 3 : 1,
      reason,
      status: separated ? 'SUSPENDED' : 'REVIEW_REQUIRED',
      profanityStrikeCount: strike.count,
      profanityTerm: detection.matchedTerm || null
    });
    const leadershipMessage = separated
      ? `تم فصل #${clean(actor.publicCode || '—', 100)} بعد المخالفة ${strike.count}/3 بسبب إساءة لفظية في ${channelName}.`
      : undefined;

    await saveState();
    emitState();
    if (!separated) {
      const warningId = makeId('WRN');
      await publishNotifications([actor], {
        type: 'WARNING',
        title: 'تحذير رسمي من القيادة',
        message: memberMessage,
        priority: 'CRITICAL',
        targetUserId: actor.id,
        sourceCode: 'CIA COMMAND',
        relatedId: warningId,
        metadata: {
          warningId,
          warningType: 'سلوكي',
          warningContent: memberMessage,
          allowJustification: false,
          recipientCode: actor.publicCode || '',
          recipientName: actor.identity?.fullName || actor.name || '',
          recipientRank: rankLabel(actor.rank),
          autoGenerated: true,
          profanityStrikeCount: strike.count,
          strikeLimit: 3
        }
      });
    }
    if (separated) endRestrictedSessions(actor, memberMessage);
    await notifySecurityLeadership(incident, leadershipMessage ? { message: leadershipMessage } : {});
    await saveState();

    return {
      blocked: true,
      message: memberMessage,
      strikeCount: strike.count,
      separated,
      incident
    };
  }

  actor.securityViolationCount = (Number(actor.securityViolationCount) || 0) + 1;
  let level = detection.level;
  if (level < 2 && actor.securityViolationCount >= 2) level = 2;
  const protectedChief = isPrimaryChief(actor);
  const status = level >= 3 ? 'SUSPENDED' : level === 2 ? 'SECURITY_RESTRICTED' : 'REVIEW_REQUIRED';
  if (level >= 2 && !protectedChief) {
    actor.securityStatus = status;
    actor.suspended = level >= 3;
    actor.activeService = false;
    actor.radioOnline = false;
    actor.status = level >= 3 ? 'موقوف أمنياً' : 'مقيّد أمنياً';
    actor.suspensionReason = clean(detection.reason, 1000);
  }
  const incident = recordSecurityEvent({
    actor,
    target: actor,
    action: 'MESSAGE_BLOCKED',
    type: detection.type,
    level,
    reason: `${detection.reason} // CHANNEL_${clean(channel, 40).toUpperCase()}`,
    status: level >= 2 && !protectedChief ? status : 'REVIEW_REQUIRED'
  });
  if (level >= 2 && !protectedChief) endRestrictedSessions(actor, 'تم تقييد الحساب أمنيًا. راجع القيادة.');
  await notifySecurityLeadership(incident);
  saveState();
  emitState();
  return incident;
}

const PROFANITY_LEET_MAP = Object.freeze({ '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '9': 'g' });
const PROFANITY_ARABIZI_MAP = Object.freeze({ '2': 'ء', '3': 'ع', '5': 'خ', '6': 'ط', '7': 'ح', '9': 'ص' });

function findMatchedProfanityTerm(value, detection) {
  const source = detection && detection.decodedText ? detection.decodedText : String(value == null ? '' : value);
  const normalized = normalizeMessage(source);
  if (!normalized) return '';

  const terms = [...new Set([
    ...getSecurityBlockedTerms(),
    ...parseBlockedTerms(process.env.CIA_SECURITY_BLOCKED_TERMS || '').map((rule) => rule.term)
  ].map((term) => normalizeMessage(term)).filter(Boolean))];
  const candidates = new Set([normalized]);
  const punctuationCollapsed = normalized
    .split(/\s+/u)
    .map((word) => word.replace(/[^\p{L}\p{N}]/gu, ''))
    .join(' ')
    .trim();
  if (punctuationCollapsed) candidates.add(punctuationCollapsed);

  const addWordForms = (word) => {
    const forms = new Set([word]);
    const collapsed = word.replace(/(.)\1{2,}/gu, '$1');
    forms.add(collapsed);
    if (/[a-z]/u.test(word) && /\d/u.test(word)) {
      forms.add(word.replace(/[01345789]/gu, (digit) => PROFANITY_LEET_MAP[digit] || digit));
      forms.add(word.replace(/[235679]/gu, (digit) => PROFANITY_ARABIZI_MAP[digit] || digit));
    }
    for (const form of forms) {
      candidates.add(form);
      if ([...form].length >= 4) candidates.add([...form].reverse().join(''));
    }
  };
  const words = normalized.match(/[\p{L}\p{N}]+/gu) || [];
  for (const word of words) addWordForms(word);
  let singleLetterRun = '';
  const flushSingleLetters = () => {
    if ([...singleLetterRun].length >= 4) addWordForms(singleLetterRun);
    singleLetterRun = '';
  };
  for (const piece of normalized.split(/[^\p{L}\p{N}]+/gu).filter(Boolean)) {
    if ([...piece].length === 1) singleLetterRun += piece;
    else flushSingleLetters();
  }
  flushSingleLetters();

  const wordSequence = (candidate) => normalizeMessage(candidate).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  for (const term of terms) {
    const paddedTerm = ' ' + wordSequence(term) + ' ';
    for (const candidate of candidates) {
      if ((' ' + wordSequence(candidate) + ' ').includes(paddedTerm)) return term;
    }
  }
  return '';
}

async function moderateOutgoingText(actor, text, channel) {
  const configuredTerms = [
    getSecurityBlockedTerms().join('\n'),
    process.env.CIA_SECURITY_BLOCKED_TERMS || ''
  ].filter(Boolean).join('\n');
  const detection = inspectMessage(text, configuredTerms);
  if (!detection) return false;
  if (isProfanityDetection(detection)) {
    detection.matchedTerm = findMatchedProfanityTerm(text, detection);
  }
  if (actor) {
    const result = await recordModerationViolation(actor, detection, channel);
    return result && result.blocked === true ? result : true;
  } else {
    const incident = recordSecurityEvent({
      actor: null,
      target: null,
      action: 'MESSAGE_BLOCKED',
      type: detection.type,
      level: detection.level,
      reason: `${detection.reason} // CHANNEL_${clean(channel, 40).toUpperCase()}`,
      status: 'REVIEW_REQUIRED'
    });
    await notifySecurityLeadership(incident);
    saveState();
    emitState();
  }
  return true;
}

function chatKey(a, b) {
  return [
    clean(a, 100),
    clean(b, 100)
  ]
    .sort()
    .join('::');
}

function privateChatsFor(viewer) {
  if (!viewer?.publicCode) return {};

  if (isLeadership(viewer)) {
    return state.cia_chats.private || {};
  }

  const result = {};
  const own = viewer.publicCode;

  for (
    const [key, value]
    of Object.entries(
      state.cia_chats.private || {}
    )
  ) {
    if (
      key
        .split('::')
        .includes(own)
    ) {
      result[key] = value;
    }
  }

  return result;
}

function sanitizeShared(key, value) {
  const allowed = new Set([
    'cia_chats',
    'cia_reports',
    'cia_cases',
    'cia_map_locations',
    'cia_hq_locations'
  ]);

  if (!allowed.has(key)) return null;

  if (key === 'cia_chats') {
    const global =
      Array.isArray(value?.global)
        ? value.global
            .filter(
              (m) => !m?.targetCode
            )
            .slice(-1000)
        : [];

    const privateChats = {};

    const src =
      value?.private &&
      typeof value.private === 'object'
        ? value.private
        : {};

    for (
      const [k, messages]
      of Object.entries(src)
    ) {
      if (!Array.isArray(messages)) continue;

      privateChats[
        clean(k, 150)
      ] = messages.slice(-500);
    }

    return {
      global,
      private: privateChats
    };
  }

  if (key === 'cia_map_locations') {
    return value &&
      typeof value === 'object'
      ? value
      : {};
  }

  if (key === 'cia_hq_locations') {
    return Array.isArray(value)
      ? value.slice(-20)
      : [];
  }

  if (key === 'cia_reports') {
    const incoming =
      Array.isArray(value)
        ? value
        : [];

    const existing =
      Array.isArray(state.cia_reports)
        ? state.cia_reports
        : [];

    const byId = new Map(
      existing.map(
        (r) => [String(r.id), r]
      )
    );

    for (const report of incoming) {
      if (
        !report ||
        report.id === undefined ||
        report.id === null
      ) continue;

      const id =
        String(report.id);

      if (!byId.has(id)) {
        byId.set(id, {
          ...report,
          id: report.id,
          immutable: true,
          createdAt:
            report.createdAt ||
            report.date ||
            now()
        });
      }
    }

    return [
      ...byId.values()
    ].slice(-1000);
  }

  return Array.isArray(value)
    ? value.slice(-1000)
    : [];
}


function canManageIBPBattalions(actor) { return permissionCenter.canManageBattalions(actor, isLeadership); }
function ibpResolveCode(value) {
  const wanted = clean(value, 100).toUpperCase();
  return wanted ? state.cia_users.find((user) => clean(user.publicCode, 100).toUpperCase() === wanted) || null : null;
}
function ibpPersonnelBattalionFor(person) {
  const wanted = clean(person?.publicCode, 100).toUpperCase();
  if (!wanted) return null;
  const units = Array.isArray(state.cia_battalions) ? state.cia_battalions : [];
  const match = units.find((unit) => {
    if (!unit || unit.status === 'ARCHIVED') return false;
    const members = Array.isArray(unit.memberCodes) ? unit.memberCodes : [];
    return members.some((code) => clean(code, 100).toUpperCase() === wanted) ||
      [unit.commanderCode, unit.deputyCode, unit.seniorCommanderCode].some((code) => clean(code, 100).toUpperCase() === wanted);
  });
  return match ? {
    id: clean(match.id, 120),
    code: clean(match.code || match.id, 32),
    name: clean(match.nameAr || match.nameEn || match.name || match.code, 100),
    sector: clean(match.sector, 100),
    position:
      clean(person.position || person.jobTitle || person.title || person.assignmentTitle, 100) ||
      (clean(match.commanderCode, 100).toUpperCase() === wanted
        ? 'قائد الكتيبة'
        : clean(match.deputyCode, 100).toUpperCase() === wanted
          ? 'نائب قائد الكتيبة'
          : clean(match.seniorCommanderCode, 100).toUpperCase() === wanted
            ? 'قائد القطاع'
            : '')
  } : null;
}
function ibpPersonnelPortraitUrl(person, viewer) {
  if (!isChief(viewer)) return '';
  const value = clean(person?.profilePhotoUrl || person?.identity?.profilePhotoUrl || person?.identity?.portraitUrl, 1200);
  if (!value) return '';
  if (value.startsWith('/') && !value.startsWith('//')) return value;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    return url.href;
  } catch (_error) {
    return '';
  }
}
function ibpPersonnelInScope(actor, target) {
  if (!actor || !target) return false;
  if (String(actor.id) === String(target.id) || isLeadership(actor)) return true;
  if (target.suspended || target.approved === false || target.serviceApproved === false) return false;
  const viewerCode = clean(actor.publicCode, 100).toUpperCase();
  const targetCode = clean(target.publicCode, 100).toUpperCase();
  if (!viewerCode || !targetCode) return false;
  return (Array.isArray(state.cia_battalions) ? state.cia_battalions : []).some((unit) => {
    if (!unit || unit.status === 'ARCHIVED') return false;
    const memberCodes = Array.isArray(unit.memberCodes) ? unit.memberCodes : [];
    const unitCodes = [
      ...memberCodes,
      unit.commanderCode,
      unit.deputyCode,
      unit.seniorCommanderCode
    ].map((code) => clean(code, 100).toUpperCase()).filter(Boolean);
    return unitCodes.includes(viewerCode) && unitCodes.includes(targetCode);
  });
}
function ibpPersonnelStatus(person) {
  if (person?.suspended === true || person?.securityStatus === 'SUSPENDED') return 'SUSPENDED';
  if (person?.securityStatus === 'SECURITY_RESTRICTED') return 'RESTRICTED';
  if (person?.approved === false || person?.serviceApproved === false || person?.serviceApprovalPending === true || person?.identityApprovalPending === true || (person?.identityRequired === true && person?.identityApproved !== true)) return 'PENDING APPROVAL';
  if (person?.activeService === true) return 'ON DUTY';
  if (person?.online === true) return 'ONLINE';
  return 'OFF DUTY';
}
function ibpPersonnelRecordForViewer(person, viewer) {
  const canManage = canManageMember(viewer, person);
  const canEditCode = canManage && person.serviceApproved !== false;
  const canEditName = isChief(viewer) && canManage;
  const editableRanks = canManage
    ? ['AGENT', 'HIGH COMMANDER', 'SUPREME COMMANDER'].filter((rank) => canChangeRank(viewer, person, rank))
    : [];
  const canEditBattalion = canManageIBPBattalions(viewer) && !!person.publicCode;
  const isSelf = String(viewer?.id) === String(person?.id);
  const canSeeName = isChief(viewer);
  const unit = ibpPersonnelBattalionFor(person);
  const record = {
    id: clean(person.id, 120),
    publicCode: clean(person.publicCode, 100),
    rank: normalizeRank(person.rank),
    rankLabel: rankLabel(person.rank),
    name: canSeeName ? clean(person.identity?.fullName || person.name, 120) : '',
    portraitUrl: ibpPersonnelPortraitUrl(person, viewer),
    battalion: unit,
    position: unit?.position || clean(person.position || person.jobTitle || person.title || person.assignmentTitle, 100),
    statusLabel: ibpPersonnelStatus(person),
    online: person.online === true,
    activeService: person.activeService === true,
    serviceApproved: person.serviceApproved !== false,
    identityApproved: person.identityApproved === true,
    createdAt: person.createdAt || person.joinedAt || null,
    lastLoginAt: isLeadership(viewer) || isSelf ? (person.lastLoginAt || null) : null,
    canEditName,
    canEditCode,
    canEditBattalion,
    editableRanks
  };
  return record;
}
function updateIBPPersonnelBattalion(person, requestedId) {
  const wantedCode = clean(person?.publicCode, 100).toUpperCase();
  const requested = clean(requestedId, 120);
  if (!wantedCode) return 'The personnel record has no military code to assign.';
  const activeUnits = (Array.isArray(state.cia_battalions) ? state.cia_battalions : []).filter((unit) => unit && unit.status !== 'ARCHIVED');
  const selected = requested ? activeUnits.find((unit) => String(unit.id) === requested) : null;
  if (requested && !selected) return 'The selected active battalion does not exist.';
  const assignedUnits = activeUnits.filter((unit) => {
    const members = Array.isArray(unit.memberCodes) ? unit.memberCodes : [];
    return members.some((code) => clean(code, 100).toUpperCase() === wantedCode) ||
      [unit.commanderCode, unit.deputyCode, unit.seniorCommanderCode].some((code) => clean(code, 100).toUpperCase() === wantedCode);
  });
  const roleTransfer = assignedUnits.find((unit) => String(unit.id) !== String(selected?.id || '') &&
    [unit.commanderCode, unit.deputyCode, unit.seniorCommanderCode].some((code) => clean(code, 100).toUpperCase() === wantedCode));
  if (roleTransfer) return 'A battalion commander or deputy assignment must be changed in the battalion command workflow first.';
  const duplicateUnit = assignedUnits.find((unit) => String(unit.id) !== String(selected?.id || '') &&
    (Array.isArray(unit.memberCodes) ? unit.memberCodes : []).some((code) => clean(code, 100).toUpperCase() === wantedCode));
  if (duplicateUnit && selected) return 'This person is already linked to another active battalion; resolve the existing assignment first.';
  for (const unit of activeUnits) {
    const current = Array.isArray(unit.memberCodes) ? unit.memberCodes : [];
    if (String(unit.id) === String(selected?.id || '')) {
      if (!current.some((code) => clean(code, 100).toUpperCase() === wantedCode)) unit.memberCodes = [...current, person.publicCode];
    } else if (current.some((code) => clean(code, 100).toUpperCase() === wantedCode)) {
      unit.memberCodes = current.filter((code) => clean(code, 100).toUpperCase() !== wantedCode);
    }
  }
  return null;
}
function replaceIBPPersonnelCode(oldCode, newCode) {
  const oldValue = clean(oldCode, 100).toUpperCase();
  const newValue = clean(newCode, 100);
  if (!oldValue || !newValue) return;
  const replace = (value) => clean(value, 100).toUpperCase() === oldValue ? newValue : value;
  const replaceArray = (value) => {
    if (!Array.isArray(value)) return value;
    return [...new Set(value.map(replace))];
  };
  for (const unit of Array.isArray(state.cia_battalions) ? state.cia_battalions : []) {
    if (unit.status === 'ARCHIVED') continue;
    unit.memberCodes = replaceArray(unit.memberCodes);
    for (const key of ['commanderCode', 'deputyCode', 'seniorCommanderCode']) {
      if (clean(unit[key], 100).toUpperCase() === oldValue) unit[key] = newValue;
    }
  }
  for (const collection of [state.cia_operations, state.ibp_operations]) {
    for (const operation of Array.isArray(collection) ? collection : []) {
      if (['COMPLETE', 'COMPLETED', 'CANCELLED', 'ARCHIVED'].includes(clean(operation.status, 40).toUpperCase())) continue;
      operation.memberCodes = replaceArray(operation.memberCodes);
      if (clean(operation.commanderCode, 100).toUpperCase() === oldValue) operation.commanderCode = newValue;
    }
  }
  for (const deployment of Array.isArray(state.ibp_deployments) ? state.ibp_deployments : []) {
    if (['COMPLETE', 'COMPLETED', 'CANCELLED', 'ARCHIVED'].includes(clean(deployment.status, 40).toUpperCase())) continue;
    deployment.assignedCodes = replaceArray(deployment.assignedCodes);
  }
  for (const caseItem of Array.isArray(state.cia_cases) ? state.cia_cases : []) {
    if (['CLOSED', 'RESOLVED', 'COMPLETE', 'COMPLETED', 'ARCHIVED'].includes(clean(caseItem.status, 40).toUpperCase())) continue;
    if (clean(caseItem.assignedCode, 100).toUpperCase() === oldValue) caseItem.assignedCode = newValue;
  }
  const mapLocations = state.cia_map_locations;
  if (mapLocations && !Array.isArray(mapLocations) && typeof mapLocations === 'object') {
    const oldKey = Object.keys(mapLocations).find((key) => key.toUpperCase() === oldValue);
    if (oldKey) {
      if (!Object.prototype.hasOwnProperty.call(mapLocations, newValue)) mapLocations[newValue] = mapLocations[oldKey];
      delete mapLocations[oldKey];
    }
  }
}
function ibpBattalionForViewer(record, viewer) {
  if (!record || !viewer) return null;
  const memberCodes = [...new Set((Array.isArray(record.memberCodes) ? record.memberCodes : []).map((value) => clean(value,100).toUpperCase()).filter(Boolean))];
  const commanderCode = clean(record.commanderCode,100).toUpperCase();
  const deputyCode = clean(record.deputyCode,100).toUpperCase();
  const seniorCommanderCode = clean(record.seniorCommanderCode,100).toUpperCase();
  const viewerCode = clean(viewer.publicCode,100).toUpperCase();
  const isMember = !!viewerCode && (memberCodes.includes(viewerCode) || commanderCode === viewerCode || deputyCode === viewerCode);
  const isLinkedCommander = rankLevel(viewer.rank) >= 2 && [commanderCode, seniorCommanderCode].includes(viewerCode);
  if (!isLeadership(viewer) && !isMember && !isLinkedCommander) return null;
  const commander = ibpResolveCode(record.commanderCode);
  const members = memberCodes.map((memberCode) => ibpResolveCode(memberCode)).filter((person) => person && !person.suspended && person.approved !== false && person.serviceApproved !== false).map((person) => {
    const item = { publicCode: person.publicCode, rank: normalizeRank(person.rank), rankLabel: rankLabel(person.rank), online: !!person.online, status: person.status || 'في الخدمة', activeService: person.activeService === true };
    if (isChief(viewer)) item.name = person.identity?.fullName || person.name || '';
    return item;
  });
  const deployments = Array.isArray(state.ibp_deployments) ? state.ibp_deployments : [];
  const history = canManageIBPBattalions(viewer) && Array.isArray(record.history) ? record.history.slice(-40) : [];
  const mapPosition = record.mapPosition && Number.isFinite(Number(record.mapPosition.x)) && Number.isFinite(Number(record.mapPosition.y)) ? { x: Number(record.mapPosition.x), y: Number(record.mapPosition.y) } : null;
  return {
    id: clean(record.id,120), code: clean(record.code || record.id,32), name: clean(record.nameAr || record.nameEn || record.name,100), nameAr: clean(record.nameAr || record.name,100), nameEn: clean(record.nameEn || record.name,100),
    sector: clean(record.sector,100), status: ['ACTIVE','ALERT','STANDBY','ARCHIVED'].includes(record.status) ? record.status : 'ACTIVE',
    color: /^#[0-9a-fA-F]{6}$/.test(record.color || '') ? record.color : '#c7a25a', symbol: clean(record.symbol,16), emblem: clean(record.emblem || record.symbol,32),
    commanderCode: commander?.publicCode || clean(record.commanderCode,100), commanderRank: commander ? normalizeRank(commander.rank) : '',
    commanderName: isChief(viewer) && commander ? (commander.identity?.fullName || commander.name || '') : '',
    deputyCode: clean(record.deputyCode,100), seniorCommanderCode: clean(record.seniorCommanderCode,100), members, memberCodes: members.map((person) => person.publicCode), memberCount: members.length,
    notes: canManageIBPBattalions(viewer) ? clean(record.notes,1000) : '', history,
    mapPosition, canManage: canManageIBPBattalions(viewer), deploymentCount: deployments.filter((item) => String(item.battalionId) === String(record.id) && item.status !== 'ARCHIVED').length,
    createdAt: record.createdAt || null, updatedAt: record.updatedAt || null, archivedAt: record.archivedAt || null
  };
}
function emitIBPBattalionState() {
  for (const targetSocket of io.sockets.sockets.values()) {
    const viewer = targetSocket.userId ? getUserById(targetSocket.userId) : null;
    if (!viewer) continue;
    const battalions = (state.cia_battalions || []).map((item) => ibpBattalionForViewer(item, viewer)).filter(Boolean);
    targetSocket.emit('ibp:battalions:update', { battalions });
  }
}

function snapshot(viewer = null) {
    return {
    cia_users:
      state.cia_users.map(
        (u) => publicUser(u, viewer)
      ),

    cia_queue:
      isLeadership(viewer)
        ? state.cia_queue.map((request) => {
            const account = request.accountId
              ? state.cia_accounts.find((item) => item.id === request.accountId)
              : null;
            const displayName = [
              request.name,
              request.characterName,
              request.requestedName,
              account?.pendingPrimary?.name
            ]
              .map((value) => clean(value, 120))
              .find((value) => value && !['unknown', 'غير معروف', 'unnamed'].includes(lower(value))) || '';
            return {
              ...request,
              name: displayName
            };
          })
        : [],

    cia_identity_queue:
      isLeadership(viewer)
        ? state.cia_users
            .filter((u) => u.identityApprovalPending === true)
            .map((u) => publicUser(u, viewer))
        : [],

    cia_service_queue:
      isChief(viewer)
        ? state.cia_users
            .filter((u) => u.serviceApprovalPending === true)
            .map((u) => publicUser(u, viewer))
        : [],

    cia_character_queue:
      isChief(viewer)
        ? state.cia_character_queue
        : [],

    cia_support:
      isLeadership(viewer)
        ? (state.cia_support || [])
        : [],

    cia_chats: {
      global:
        state.cia_chats.global || [],

      private:
        privateChatsFor(viewer)
    },

    cia_sos:
      state.cia_sos || [],

    cia_reports:
      state.cia_reports || [],

    reportPermissions: {
      canDelete: canDeleteReport(viewer, { isChief, isLeadership, permissionCenter })
    },

    cia_cases:
      state.cia_cases || [],

    cia_map_locations:
      state.cia_map_locations || {},

    cia_morse_logs:
      isMorseSupervisor(viewer)
        ? (state.cia_morse_logs || [])
            .map((log) => morseLogForViewer(log, viewer))
            .filter(Boolean)
        : [],

    cia_cipher_logs:
      isMorseSupervisor(viewer)
        ? (state.cia_cipher_logs || [])
            .map((log) => cipherLogForViewer(log, viewer))
            .filter(Boolean)
        : [],

    cia_hq_locations:
      state.cia_hq_locations || [],

    cia_audit_logs:
      isLeadership(viewer)
        ? state.cia_audit_logs
        : [],

    cia_attendance:
      isLeadership(viewer)
        ? (state.cia_attendance || [])
        : [],

    cia_operations:
      (state.cia_operations || [])
        .map(
          (op) =>
            operationSanitize(
              op,
              viewer
            )
        )
        .filter(Boolean)
  };
}

function emitState() {
  if (stateStore) {
    stateStore.flush().then(() => emitStateNow()).catch((error) => {
      console.error('[BLACK RIDGE] State broadcast skipped because persistence failed:', error.message);
    });
    return;
  }
  return emitStateNow();
}

function emitStateNow() {
  for (
    const socket
    of io.sockets.sockets.values()
  ) {
    const user =
      socket.userId
        ? getUserById(socket.userId)
        : null;

    socket.emit(
      'state:update',
      snapshot(user)
    );
  }
}

function reply(cb, payload) {
  if (typeof cb === 'function') {
    cb(payload);
  }

  return payload;
}

function ok(cb, payload = {}) {
  const response = {
    ok: true,
    ...payload
  };
  if (typeof cb === 'function' && stateStore) {
    stateStore.flush().then(() => {
      reply(cb, response);
    }).catch((error) => {
      console.error('[BLACK RIDGE] Success acknowledgement withheld; PostgreSQL write failed:', error.message);
      reply(cb, { ok: false, message: 'تعذر تأكيد حفظ التغيير في قاعدة البيانات. أعد المحاولة بعد استقرار الاتصال.' });
    });
    return response;
  }
  return reply(cb, response);
}

function no(cb, message, details = {}) {
  const normalizedMessage = clean(message, 500);
  const loginMessage =
    normalizedMessage === 'يجب تسجيل الدخول.' ||
    normalizedMessage === 'يجب تسجيل الدخول أولاً.'
      ? 'يلزم تسجيل الدخول إلى الحساب أولاً. إذا كنت قد سجلت الدخول بالفعل، اضغط «تسجيل الدخول للخدمة» من بطاقة الحالة الميدانية؛ وإذا كانت هويتك بانتظار الاعتماد فانتظر موافقة القيادة.'
      : normalizedMessage;

  return reply(cb, {
    ...details,
    ok: false,
    message: loginMessage
  });
}

function sessionSet(userId) {
  if (!sessions.has(userId)) {
    sessions.set(
      userId,
      new Set()
    );
  }

  return sessions.get(userId);
}

function markLogin(socket, user, options = {}) {
  legalNotice.begin(socket, user);
  const set =
    sessionSet(user.id);

  const hasOtherLiveSession =
    [...set].some(
      (sessionId) => sessionId !== socket.id && io.sockets.sockets.has(sessionId)
    );
  const first =
    set.size === 0;

  set.add(socket.id);

  socket.userId =
    user.id;

  socketToUser.set(
    socket.id,
    user.id
  );

  user.online = true;
  // Account login is deliberately separate from starting duty. During a
  // short Socket.IO reconnect, preserve an already active duty session.
  const resumeService =
    (options.resumeService === true || hasOtherLiveSession) &&
    user.serviceApproved !== false &&
    user.activeService === true;
  if (!resumeService) {
    user.activeService = false;
    user.status = 'خارج الخدمة';
  }
  if (!hasOtherLiveSession) user.radioOnline = false;

  if (first) {
    const sessionStartedAt = now();
    const priorSessionAt = user.lastSeenAt || user.lastLogoutAt || user.lastLoginAt || null;
    if (options.resumeSession !== true || !user.notificationSessionSinceAt) {
      user.notificationSessionSinceAt = priorSessionAt;
    }
    socket.notificationSessionSinceAt = options.resumeSession === true ? null : user.notificationSessionSinceAt;
    user.lastSeenAt = sessionStartedAt;
    user.loginCount += 1;
    user.lastLoginAt = sessionStartedAt;

    addAuditLog(
      'تسجيل الدخول',
      user,
      user,
      'تم تسجيل دخول الشخصية.'
    );
  }

  saveState();
  emitState();
  announceActiveRadioTalkersToSocket(socket.id);
}

function markLogout(socket) {
  releaseRadioTransmission(socket.id);
  removeRadioMember(socket.id);
  const userId =
    socket.userId;

  if (!userId) return;

  const set =
    sessions.get(userId);

  if (set) {
    set.delete(socket.id);

    if (set.size > 0) {
      socket.userId = null;
      socketToUser.delete(
        socket.id
      );
      return;
    }

    sessions.delete(userId);
  }

  const user =
    getUserById(userId);

  if (user) {
    user.online = false;
    user.radioOnline = false;
    user.lastLogoutAt = now();
    user.lastSeenAt = user.lastLogoutAt;

    addAuditLog(
      'تسجيل الخروج',
      user,
      user,
      'تم تسجيل خروج الشخصية.'
    );

    saveState();
  }

  socket.userId = null;
  socketToUser.delete(
    socket.id
  );

  emitState();
}

function requireSocketUser(socket) {
  const user =
    socket.userId
      ? getUserById(socket.userId)
      : null;

  if (!user || user.suspended || user.securityStatus !== 'ACTIVE' || user.approved === false || user.serviceApproved === false) {
    return null;
  }

  // A signed-in account remains authorized for ordinary and leadership actions
  // while off duty. Duty-only access is checked explicitly by its feature.
  return user;
}

function requireAuthenticatedUser(socket) {
  const user =
    socket.userId
      ? getUserById(socket.userId)
      : null;

  if (!user || user.suspended || user.securityStatus !== 'ACTIVE' || user.approved === false) return null;
  return user;
}

const permissionCenter = createPermissionCenter({
  getState: () => state,
  save: () => saveState(),
  isChief,
  getActor: requireAuthenticatedUser,
  notify: (user, actor, labels) => publishNotifications([user], {
    type: 'SYSTEM', title: 'تحديث صلاحياتك', source: actor,
    message: labels.length ? `صلاحياتك الإضافية الحالية: ${labels.join('، ')}` : 'تم تحديث صلاحياتك.'
  })
});
permissionCenter.route(app);

// One connection listener per feature; Node warns above 10 by default.
io.sockets.setMaxListeners(20);
const voiceGuard = require('./radio-voice-guard');
console.log(`[VOICE GUARD] ${voiceGuard.enabled() ? 'enabled' : 'DISABLED: set STT_API_KEY'}`);

const GATE_SKIP_EVENTS = /^(security:|auth:|presence:|radio:voice:|radio:ice|radio:admin:)|blocked|terms/i;
const GATE_SKIP_KEYS = /^(id|\w*Id|publicCode|\w*[Pp]assword|token|avatar|photo|image|audio|sdp|candidate|url)$/;

function profanityTerms() {
  return [getSecurityBlockedTerms().join('\n'), process.env.CIA_SECURITY_BLOCKED_TERMS || ''].filter(Boolean).join('\n');
}

function findProfanity(value, terms, event, key = '', depth = 0) {
  if (GATE_SKIP_KEYS.test(key) || depth > 8) return '';
  if (typeof value === 'string') {
    if (value.startsWith('data:')) return '';
    if (/^\s*[[{]/.test(value)) {
      try { return findProfanity(JSON.parse(value), terms, event, key, depth + 1); } catch (error) { /* plain text */ }
    }
    for (let at = 0; at < value.length; at += 7000) {
      const detection = inspectMessage(value.slice(at, at + 7000), terms);
      if (!detection || !isProfanityDetection(detection)) continue;
      // Do not punish an edit for text that was already stored.
      if (/update|save|data:set|edit/i.test(event) && JSON.stringify(state).includes(JSON.stringify(value))) return '';
      return value.slice(at, at + 7000);
    }
    return '';
  }
  if (value && typeof value === 'object' && !Buffer.isBuffer(value)) {
    for (const [childKey, child] of Object.entries(value)) {
      const hit = findProfanity(child, terms, event, childKey, depth + 1);
      if (hit) return hit;
    }
  }
  return '';
}

// Everyone sharing a wave with this user, the user included.
function radioListenersOf(userId) {
  const ids = new Set();
  for (const members of radioChannels.values()) {
    const list = [...members.keys()];
    if (list.some((id) => String(io.sockets.sockets.get(id)?.userId) === String(userId))) list.forEach((id) => ids.add(id));
  }
  return ids;
}

const voiceStrikeAt = new Map();

const RADIO_STOPPED_NOTE = ' تم إيقاف الراديو عنك حتى يسمح لك القائد.';

// Any offensive word on the radio stops it until the CHIEF allows it again.
function stopRadioFor(actor, scramble) {
  if (!Array.isArray(state.cia_radio_bans)) state.cia_radio_bans = [];
  if (!isRadioBanned(actor)) {
    state.cia_radio_bans.push({ userId: actor.id, publicCode: clean(actor.publicCode, 100), name: clean(actor.identity?.fullName || actor.name, 160) });
  }
  if (scramble) {
    for (const id of radioListenersOf(actor.id)) io.to(id).emit('radio:scramble');
  }
  for (const target of io.sockets.sockets.values()) {
    if (String(target.userId) !== String(actor.id)) continue;
    releaseRadioTransmission(target.id);
    removeRadioMember(target.id, false);
    io.to(target.id).emit('radio:removed', { message: RADIO_STOPPED_NOTE.trim() });
  }
  saveState();
}

// Same three-strike system as typed messages; the third strike separates the member.
async function penalizeVoice(actor, text, detection, source) {
  // Overlapping clips can hold the same word twice.
  if (Date.now() - (voiceStrikeAt.get(actor.id) || 0) < 15000) return;
  voiceStrikeAt.set(actor.id, Date.now());
  const socketIds = [...io.sockets.sockets.values()].filter((t) => String(t.userId) === String(actor.id)).map((t) => t.id);
  const chief = isChief(actor) || isPrimaryChief(actor);
  if (!chief) stopRadioFor(actor, source === 'RADIO_VOICE');
  detection.matchedTerm = findMatchedProfanityTerm(text, detection);
  const result = await recordModerationViolation(actor, detection, source);
  if (result?.message && !result.separated) {
    for (const id of socketIds) io.to(id).emit('chat:send:result', { ok: false, message: result.message + (chief ? '' : RADIO_STOPPED_NOTE) });
  }
  emitState();
  emitRadioAdminState();
}

async function screenRadioVoice(actor, audio, mimeType, source = 'RADIO_VOICE') {
  if (!voiceGuard.enabled()) return false;
  const text = await voiceGuard.transcribe(audio, mimeType);
  const detection = inspectMessage(text, profanityTerms());
  if (!detection || !isProfanityDetection(detection)) return false;
  await penalizeVoice(actor, text, detection, source);
  return true;
}

io.on('connection', (socket) => {
  socket.use((packet, next) => {
    const [event, ...args] = packet;
    const cb = typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
    const actor = requireSocketUser(socket);
    if (actor && /^(vradio:|radio:(join|setChannel|ptt:start|message|text|code))/.test(event) && isRadioBanned(actor)) {
      return no(cb, 'الراديو موقوف عنك حتى يسمح لك القائد.');
    }
    if (GATE_SKIP_EVENTS.test(event)) return next();
    const hit = findProfanity(args, profanityTerms(), event);
    if (!hit) return next();
    const channel = event.toUpperCase();
    Promise.resolve(moderateOutgoingText(actor, hit, channel))
      .then((result) => {
        // The radio screen sends text without a reply handler, so push the warning.
        const onRadio = actor && /^V?RADIO/.test(channel);
        const chief = onRadio && (isChief(actor) || isPrimaryChief(actor));
        if (onRadio && !chief) { stopRadioFor(actor, false); emitState(); emitRadioAdminState(); }
        if (onRadio && result?.message && !result.separated) socket.emit('chat:send:result', { ok: false, message: result.message + (chief ? '' : RADIO_STOPPED_NOTE) });
        no(cb, result?.message || 'تم حظر النص بواسطة مركز الأمن.');
      })
      .catch((error) => { console.error('[TEXT GUARD]', error.message); no(cb, 'تعذر إرسال النص.'); });
    return undefined;
  });

  socket.on('radio:voice:check', (payload) => {
    const actor = requireSocketUser(socket);
    const audio = payload?.audio;
    if (!actor || !Buffer.isBuffer(audio) || !audio.length || audio.length > 400000) return;
    const time = Date.now();
    socket.voiceChecks = (socket.voiceChecks || []).filter((at) => time - at < 60000);
    if (socket.voiceChecks.length >= 15) return;
    socket.voiceChecks.push(time);
    screenRadioVoice(actor, audio, clean(payload.mimeType, 60) || 'audio/webm')
      .catch((error) => console.error('[VOICE GUARD]', error.message));
  });
});

io.on('connection', (socket) => {
  radioArchive.register(socket, { archive: radioRecorder, store: radioStore, requireSocketUser, isChief, addAuditLog, saveState });
  legalNotice.register(socket, { getUser: getUserById, saveState });
  permissionCenter.attach(socket, () => state.cia_users);
  socket.on('osd:sso:issue', (payload, callback) => {
    if (typeof callback !== 'function') return;
    const actor = requireAuthenticatedUser(socket);
    if (!actor ||
        normalizeRank(actor.rank) !== 'CIA CHIEF' ||
        actor.serviceApproved === false) {
      return callback({ ok: false, message: 'سجّل الدخول بحساب CIA CHIEF نشط عبر بوابة CIA أولاً.' });
    }
    try {
      return callback({ ok: true, ticket: osdSsoTickets.issue(actor.id) });
    } catch (error) {
      return callback({ ok: false, message: error.message || 'تعذر بدء دخول OSD الآمن.' });
    }
  });
});

function serviceError(cb, user) {
  if (!user) {
    return no(cb, 'يجب تسجيل الدخول أولاً.');
  }
  if (user.serviceApproved === false) {
    return no(cb, 'لا يمكنك تسجيل الدخول للخدمة قبل قبول الهوية من القيادة.');
  }
  if (user.activeService !== true) {
    return no(cb, 'يلزم تسجيل الدخول للخدمة أولاً.');
  }
  return null;
}

function socketRequirementMessage(socket) {
  const user = requireAuthenticatedUser(socket);
  if (!user) return 'سجّل الدخول إلى حسابك أولاً.';
  if (user.serviceApproved === false) return 'هويتك بانتظار اعتماد القيادة؛ أكمل اعتمادها قبل استخدام النظام.';
  return 'تعذر ربط الجلسة بالخادم؛ أعد الاتصال ثم حاول مجددًا.';
}

// A delegate acts only on others, never on the CIA CHIEF or a higher rank.
function delegatedOn(actor, target, key) {
  return !!actor && !!target && target.id !== actor.id && !isChief(target)
    && rankLevel(target.rank) <= rankLevel(actor.rank) && permissionCenter.hasPermission(actor, key);
}

function canManageMember(
  actor,
  target
) {
  if (
    !actor ||
    !target ||
    actor.id === target.id
  ) {
    return false;
  }

  if (isChief(actor)) {
    return true;
  }

  if (isSenior(actor)) {
    return (
      !isChief(target) &&
      !isSenior(target)
    );
  }

  if (isHighCommander(actor)) {
    return (
      normalizeRank(target.rank) ===
      'AGENT'
    );
  }

  return false;
}
function isDismissedMember(user) {
  return !!user &&
    user.suspended === true &&
    user.activeService !== true &&
    !isPrimaryChief(user) &&
    normalizeRank(user.rank) !== 'CIA CHIEF';
}

function canPermanentlyDeleteMember(actor) {
  return !!actor && canRestoreSecurityMember(actor);
}

function canChangeRank(
  actor,
  target,
  newRank
) {
  if (!actor || !target) {
    return false;
  }

  const desired =
    normalizeRank(newRank);

  if (desired === 'CIA CHIEF') {
    return false;
  }

  if (isChief(actor)) {
    return !isChief(target);
  }

  if (isSenior(actor)) {
    return (
      !isChief(target) &&
      !isSenior(target) &&
      desired !== 'SUPREME COMMANDER'
    );
  }

  return false;
}

function canChangeSecret(
  actor,
  target
) {
  if (!actor || !target) {
    return false;
  }

  if (isChief(actor)) {
    return !isChief(target);
  }

  if (isSenior(actor)) {
    return (
      !isChief(target) &&
      !isSenior(target)
    );
  }

  if (isHighCommander(actor)) {
    return (
      normalizeRank(target.rank) ===
      'AGENT'
    );
  }

  return false;
}

function sanitizeMapLocationsForActor(
  actor,
  incoming
) {
  const source =
    incoming &&
    typeof incoming === 'object'
      ? incoming
      : {};

  const current =
    state.cia_map_locations &&
    typeof state.cia_map_locations === 'object'
      ? state.cia_map_locations
      : {};

  if (
    isChief(actor) ||
    isSenior(actor) ||
    isHighCommander(actor)
  ) {
    return source;
  }

  const ownCode =
    actor?.publicCode;

  if (!ownCode) {
    return current;
  }

  const result = {
    ...current
  };

  if (
    Object.prototype.hasOwnProperty.call(
      source,
      ownCode
    ) &&
    source[ownCode]
  ) {
    result[ownCode] =
      source[ownCode];
  } else {
    delete result[ownCode];
  }

  return result;
}

function canRemoveAnyMapLocation(
  actor
) {
  return !!actor &&
    (
      isChief(actor) ||
      isSenior(actor) ||
      isHighCommander(actor)
    );
}

function removeMapLocationByCode(
  code
) {
  const wanted =
    clean(code, 100);

  if (
    !wanted ||
    !state.cia_map_locations ||
    typeof state.cia_map_locations !== 'object'
  ) {
    return false;
  }

  if (
    !Object.prototype.hasOwnProperty.call(
      state.cia_map_locations,
      wanted
    )
  ) {
    return false;
  }

  delete state.cia_map_locations[wanted];

  return true;
}

function addRadioMember(
  channel,
  socketId
) {
  if (
    !radioChannels.has(channel)
  ) {
    radioChannels.set(
      channel,
      new Set()
    );
  }

  radioChannels
    .get(channel)
    .add(socketId);
}

function resolveRadioChannel(value) {
  const candidate = clean(value, 50);
  if (!candidate) return null;
  if (RADIO_MAIN_CHANNEL_IDS.has(candidate)) {
    return { id: candidate, label: candidate, custom: false };
  }

  const label = normalizeCustomRadioLabel(
    isCustomRadioChannel(candidate)
      ? candidate.slice(RADIO_CUSTOM_CHANNEL_PREFIX.length)
      : candidate
  );
  if (!label) return null;

  const id = customRadioChannelKey(label);
  let channel = state.cia_custom_radio_channels.find((item) => item.id === id);
  if (!channel) {
    if (state.cia_custom_radio_channels.length >= RADIO_CUSTOM_CHANNEL_LIMIT) return null;
    channel = { id, label, createdAt: now(), accessMode: 'open', allowedUserIds: [] };
    state.cia_custom_radio_channels.push(channel);
  }
  return { id: channel.id, label: channel.label, custom: true };
}

function findCustomRadioChannelById(value) {
  const channelId = clean(value, 50);
  if (!isCustomRadioChannel(channelId)) return null;
  return state.cia_custom_radio_channels.find((channel) => channel.id === channelId) || null;
}

function radioCustomChannelAllows(channelId, userId) {
  const channel = findCustomRadioChannelById(channelId);
  if (!channel) return false;
  if (channel.accessMode !== 'restricted') return true;
  return channel.allowedUserIds.includes(String(userId || ''));
}

function radioAdminDirectoryMembers() {
  return state.cia_users
    .filter((user) =>
      user.approved !== false &&
      user.serviceApproved !== false &&
      user.suspended !== true &&
      user.securityStatus === 'ACTIVE'
    )
    .map((user) => ({
      id: String(user.id),
      name: clean(user.identity?.fullName || user.name || '', 160),
      publicCode: clean(user.publicCode, 100),
      rank: rankLabel(user.rank)
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function enforceCustomRadioAllowlist(channel) {
  if (!channel || channel.accessMode !== 'restricted') return;
  const revokedUsers = new Set();
  for (const socketId of radioTargets(channel.id)) {
    const targetSocket = io.sockets.sockets.get(socketId);
    const user = targetSocket ? requireSocketUser(targetSocket) : null;
    if (user && radioCustomChannelAllows(channel.id, user.id)) continue;
    if (user) revokedUsers.add(String(user.id));
    releaseRadioTransmission(socketId);
    removeRadioMember(socketId, false);
    if (user && user.radioChannel === channel.id) user.radioChannel = 'CH-1';
    if (targetSocket) {
      targetSocket.emit('radio:access-revoked', {
        channel: channel.id,
        message: 'تم تحديث صلاحيات الموجة، ولم تعد ضمن قائمة الأعضاء المسموح لهم.'
      });
    }
  }
  for (const userId of revokedUsers) {
    const user = getUserById(userId);
    if (user) user.radioOnline = hasOtherRadioMemberForUser(userId);
  }
  if (revokedUsers.size) {
    saveState();
    emitState();
  }
  emitRadioAdminState();
}

function removeRadioMember(
  socketId,
  notifyAdmin = true
) {
  for (const [channel, members] of radioChannels.entries()) {
    if (!members.delete(socketId)) continue;
    emitRadioToChannel(channel, 'radio:voice:peer-left', { channel, socketId });
    if (members.size === 0) radioChannels.delete(channel);
  }
  const targetSocket = io.sockets.sockets.get(socketId);
  if (targetSocket) {
    targetSocket.radioOnline = false;
    targetSocket.radioChannel = '';
  }
  const userId = socketToUser.get(socketId);
  const user = userId ? getUserById(userId) : null;
  if (user) user.radioOnline = hasOtherRadioMemberForUser(userId, socketId);
  if (notifyAdmin) emitRadioAdminState();
}

function hasOtherRadioMemberForUser(userId, excludingSocketId = '') {
  const wantedUserId = String(userId || '');
  if (!wantedUserId) return false;
  for (const socketId of sessions.get(userId) || []) {
    if (String(socketId) === String(excludingSocketId)) continue;
    if (String(socketToUser.get(socketId) || '') !== wantedUserId) continue;
    const targetSocket = io.sockets.sockets.get(socketId);
    if (!targetSocket || targetSocket.radioOnline !== true || !targetSocket.radioChannel) continue;
    if (radioChannels.get(targetSocket.radioChannel)?.has(socketId)) return true;
  }
  return false;
}

function removeUserRadioMembers(userId) {
  const wantedUserId = String(userId || '');
  if (!wantedUserId) return;
  const socketIds = new Set(sessions.get(userId) || []);
  for (const members of radioChannels.values()) {
    for (const socketId of members) {
      if (String(socketToUser.get(socketId) || '') === wantedUserId) socketIds.add(socketId);
    }
  }
  for (const socketId of socketIds) {
    releaseRadioTransmission(socketId);
    removeRadioMember(socketId, false);
    const targetSocket = io.sockets.sockets.get(socketId);
    if (targetSocket) {
      targetSocket.radioOnline = false;
      targetSocket.radioChannel = '';
      targetSocket.emit('radio:service-ended', { stopped: true });
    }
  }
  const user = getUserById(userId);
  if (user) user.radioOnline = false;
  emitRadioAdminState();
}

function radioTargets(channel) {
  const members =
    radioChannels.get(channel);

  return members
    ? [...members]
    : [];
}

function getRadioTalkers(channel, create = false) {
  let talkers = radioTalkers.get(channel);
  if (!talkers && create) {
    talkers = new Map();
    radioTalkers.set(channel, talkers);
  }
  return talkers || null;
}

function announceActiveRadioTalkers(channel, joiningSocketId) {
  const joiningSocket = io.sockets.sockets.get(joiningSocketId);
  for (const talker of getRadioTalkers(channel)?.values() || []) {
    if (talker.active !== true || talker.socketId === joiningSocketId) continue;
    if (!radioSocketCanReceiveState(talker.socketId, channel)) continue;
    const talkerSocket = io.sockets.sockets.get(talker.socketId);
    if (talkerSocket) talkerSocket.emit('radio:voice:peer', { channel, peerId: joiningSocketId });
    if (joiningSocket && radioSocketCanReceiveState(joiningSocketId, channel)) {
      joiningSocket.emit('radio:state', {
        channel, userCode: talker.userCode, socketId: talker.socketId, ptt: true,
        statusHtml: 'جاري البث الصوتي...'
      });
      emitRadioSpeakerStateToSocket(joiningSocketId, channel, talker, true);
    }
  }
}

function announceActiveRadioTalkersToSocket(socketId) {
  for (const [channel, talkers] of radioTalkers.entries()) {
    if (!RADIO_PUBLIC_CHANNEL_IDS.has(channel)) continue;
    if (!radioSocketCanReceiveSpeakerNotice(socketId, channel)) continue;
    for (const talker of talkers.values()) {
      if (talker.active !== true || talker.socketId === socketId) continue;
      if (!radioSocketIsEligible(talker.socketId, channel)) continue;
      emitRadioSpeakerStateToSocket(socketId, channel, talker, true);
    }
  }
}

function emitRadioToChannel(channel, event, payload) {
  for (const socketId of radioTargets(channel)) {
    const targetSocket = io.sockets.sockets.get(socketId);
    if (targetSocket) targetSocket.emit(event, payload);
  }
}

function isRadioBanned(user) {
  return !!user && (state.cia_radio_bans || []).some((ban) => String(ban.userId) === String(user.id));
}

function radioBanList() {
  return (state.cia_radio_bans || []).map(({ publicCode, name }) => ({ publicCode, name }));
}

function radioSocketIsEligible(socketId, channel) {
  if (!radioChannels.get(channel)?.has(socketId)) return false;
  const targetSocket = io.sockets.sockets.get(socketId);
  const user = targetSocket ? requireSocketUser(targetSocket) : null;
  return !!user && !isRadioBanned(user) && targetSocket.radioOnline === true && targetSocket.radioChannel === channel &&
    user.activeService === true && user.suspended !== true && user.securityStatus === 'ACTIVE' &&
    (channel !== 'CH-3' || isLeadership(user)) &&
    (!isCustomRadioChannel(channel) || radioCustomChannelAllows(channel, user.id));
}

function radioSocketCanReceiveState(socketId, channel) {
  if (!radioSocketIsEligible(socketId, channel)) return false;
  const targetSocket = io.sockets.sockets.get(socketId);
  const viewer = targetSocket ? requireSocketUser(targetSocket) : null;
  return !!viewer &&
    (channel !== 'CH-3' || isLeadership(viewer)) &&
    (!isCustomRadioChannel(channel) || radioCustomChannelAllows(channel, viewer.id));
}

function emitRadioStateToChannel(channel, payload) {
  for (const socketId of radioTargets(channel)) {
    if (!radioSocketCanReceiveState(socketId, channel)) continue;
    const targetSocket = io.sockets.sockets.get(socketId);
    if (targetSocket) targetSocket.emit('radio:state', payload);
  }
}

function radioSocketCanReceiveSpeakerNotice(socketId, channel) {
  if (!RADIO_PUBLIC_CHANNEL_IDS.has(channel)) return false;
  const targetSocket = io.sockets.sockets.get(socketId);
  const viewer = targetSocket ? requireSocketUser(targetSocket) : null;
  return !!viewer && viewer.activeService === true;
}

function emitRadioSpeakerStateToSocket(socketId, channel, speaker, speaking) {
  if (!RADIO_PUBLIC_CHANNEL_IDS.has(channel) || socketId === speaker.socketId) return;
  if (!radioSocketCanReceiveSpeakerNotice(socketId, channel)) return;
  const targetSocket = io.sockets.sockets.get(socketId);
  if (!targetSocket) return;
  targetSocket.emit('radio:speaker', {
    channel,
    socketId: speaker.socketId,
    userCode: clean(speaker.userCode, 100),
    rank: clean(speaker.rank, 80),
    speaking: speaking === true
  });
}

function emitRadioSpeakerState(channel, speaker, speaking) {
  radioRecorder.speaker(channel, speaker, speaking === true, getUserById(socketToUser.get(speaker.socketId)), (event, data) => io.to(speaker.socketId).emit(event, data))
    .catch((e) => console.error('radio archive:', e.message));
  if (!RADIO_PUBLIC_CHANNEL_IDS.has(channel)) return;
  for (const socketIds of sessions.values()) {
    for (const socketId of socketIds) {
      emitRadioSpeakerStateToSocket(socketId, channel, speaker, speaking);
    }
  }
}

function radioAdminMembers(channel) {
  const membersByUser = new Map();
  for (const socketId of radioTargets(channel)) {
    if (!radioSocketIsEligible(socketId, channel)) continue;
    const targetSocket = io.sockets.sockets.get(socketId);
    const user = targetSocket ? requireSocketUser(targetSocket) : null;
    if (!user) continue;
    const key = String(user.id);
    let member = membersByUser.get(key);
    if (!member) {
      member = {
        name: clean(user.identity?.fullName || user.name, 160),
        publicCode: clean(user.publicCode, 100),
        rank: rankLabel(user.rank),
        connectionStatus: 'متصل',
        protected: isChief(user),
        connections: 0
      };
      membersByUser.set(key, member);
    }
    if (targetSocket.connected) member.connections += 1;
  }
  return [...membersByUser.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function radioAdminChannelList() {
  const directory = radioAdminDirectoryMembers();
  const directoryById = new Map(directory.map((member) => [member.id, member]));
  const main = RADIO_MAIN_CHANNELS.map((channel) => {
    const members = radioAdminMembers(channel.id);
    return {
      id: channel.id,
      name: channel.id,
      description: channel.name,
      frequency: channel.frequency,
      type: 'main',
      memberCount: members.length,
      members
    };
  });
  const custom = normalizeCustomRadioChannels(state.cia_custom_radio_channels)
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((channel) => {
      const members = radioAdminMembers(channel.id);
      const allowedMembers = channel.allowedUserIds
        .map((userId) => directoryById.get(String(userId)))
        .filter(Boolean);
      return {
        id: channel.id,
        name: channel.label,
        description: 'موجة مخصصة',
        frequency: '',
        type: 'custom',
        accessMode: channel.accessMode,
        allowedMembers,
        eligibleMembers: directory,
        memberCount: members.length,
        members
      };
    });
  return [...main, ...custom];
}

function emitRadioAdminState() {
  const channels = radioAdminChannelList();
  for (const targetSocket of io.sockets.sockets.values()) {
    const viewer = requireSocketUser(targetSocket);
    if (targetSocket.radioAdminSubscribed === true && isChief(viewer)) {
      targetSocket.emit('radio:admin:state', { channels });
      targetSocket.emit('radio:admin:bans', radioBanList());
    }
  }
}

function releaseRadioTransmission(socketId) {
  for (const [channel, talkers] of radioTalkers.entries()) {
    const speaker = talkers.get(socketId);
    if (!speaker) continue;
    talkers.delete(socketId);
    if (talkers.size === 0) radioTalkers.delete(channel);
    if (speaker.active === true) {
      emitRadioStateToChannel(channel, {
        channel, userCode: speaker.userCode || '', socketId, ptt: false, statusHtml: 'انتهى البث.'
      });
      emitRadioSpeakerState(channel, speaker, false);
    }
  }
}

function dailySalary(user) {
  ensureBank(user);

  if (
    !user.approved ||
    user.activeService === false ||
    user.suspended
  ) {
    return null;
  }

  if (
    user.bank.enabled === false ||
    user.bank.frozen ||
    user.bank.salaryEnabled === false
  ) {
    return null;
  }

  if (
    !user.online ||
    !user.lastLoginAt
  ) {
    return null;
  }

  const lastSalary =
    user.bank.lastSalaryAt
      ? new Date(
          user.bank.lastSalaryAt
        ).getTime()
      : 0;

  const dayMs =
    24 * 60 * 60 * 1000;

  if (
    lastSalary &&
    Date.now() - lastSalary <
      dayMs
  ) {
    user.bank.salaryClaimedToday =
      true;

    return null;
  }

  const amount =
    Math.max(
      0,
      Math.floor(
        Number(user.bank.salary) || 0
      )
    );

  user.bank.balance +=
    amount;

  user.bank.lastSalaryAt =
    now();

  user.bank.salaryClaimedToday =
    true;

  addAuditLog(
    'صرف راتب',
    null,
    user,
    `تم إيداع ${amount} في الحساب البنكي.`
  );

  return amount;
}

function characterListForUser(
  user
) {
  return state.cia_users.filter(
    (u) =>
      (
        u.accountId &&
        u.accountId ===
          user.accountId
      ) ||
      u.characterOwnerId ===
        (
          user.characterOwnerId ||
          user.id
        )
  );
}

/* ---------------------------------------------------------
   REST compatibility endpoints
--------------------------------------------------------- */

async function healthHandler(_req, res) {
  const readiness = await checkReadiness({
    state,
    postgresPool,
    stateStore,
    requirePostgres: IS_RENDER_RUNTIME
  });
  reportReadiness(readiness);
  const ready = readiness.ready === true;
  return res.status(ready ? 200 : 503).json({
    ok: ready,
    ready,
    service: 'BLACK RIDGE CITY CIA SYSTEM',
    time: now(),
    personnel: Array.isArray(state && state.cia_users) ? state.cia_users.length : 0,
    ...(ready
      ? { storage: readiness.storage }
      : {
          system: readiness.system,
          reason: readiness.reason,
          ...(readiness.code ? { code: readiness.code } : {})
        })
  });
}

app.get('/health', healthHandler);
app.get('/api/health', healthHandler);

app.get(
  '/api/state',
  (_req, res) => {
    res.status(401).json({
      ok: false,
      message: 'يلزم تسجيل الدخول عبر جلسة مخولة.'
    });
  }
);


function parseMoney(value) {
  const amount =
    Math.floor(
      Number(value)
    );

  return Number.isFinite(amount)
    ? amount
    : NaN;
}

function bankView(
  user,
  viewer = user
) {
  ensureBank(user);

  const chiefViewer =
    isChief(viewer);

  const financeDirectoryViewer =
    isChief(viewer) || isSenior(viewer) || isHighCommander(viewer);

  const self =
    !!viewer &&
    viewer.id === user.id;

  const managerAccess =
    canManageBank(
      viewer,
      user
    );

  const visible =
    self ||
    financeDirectoryViewer ||
    managerAccess;

  const showName =
    self ||
    chiefViewer;

  return {
    id: user.id,
    code: user.publicCode,

    accountNumber:
      visible
        ? (user.bankAccount || '')
        : '',

    name:
      showName
        ? (user.identity?.fullName || user.name)
        : '',

    rank:
      normalizeRank(
        user.rank
      ),

    balance:
      visible
        ? user.bank.balance
        : null,

    salary:
      visible
        ? user.bank.salary
        : null,

    canManage: managerAccess,

    online:
      !!user.online,

    lastSalaryAt:
      user.bank.lastSalaryAt ||
      null,

    salaryClaimedToday:
      !!user.bank.salaryClaimedToday,

    frozen:
      !!user.bank.frozen,

    enabled:
      user.bank.enabled !== false,

    salaryEnabled:
      user.bank.salaryEnabled !== false,

    bankCode:
      visible
        ? (
            user.bank.bankCode ||
            null
          )
        : null,

    militaryCodeLinked:
      visible
        ? user.bank.militaryCodeLinked === true
        : null
  };
}

function canSetSalary(
  actor,
  target
) {
  if (!actor || !target) {
    return false;
  }

  if (isChief(actor)) {
    return true;
  }

  if (isSenior(actor)) {
    return (
      target.id !== actor.id &&
      !isChief(target) &&
      !isSenior(target)
    );
  }

  if (isHighCommander(actor)) {
    return (
      normalizeRank(target.rank) ===
      'AGENT'
    );
  }

  return false;
}

function statusLabelForResult(
  status
) {
  const labels = {
    PLANNED: 'مخططة',
    IN_PROGRESS: 'قيد التنفيذ',
    COMPLETED: 'مكتملة',
    FAILED: 'فشلت',
    CANCELLED: 'ملغاة'
  };

  return (
    labels[status] ||
    status
  );
}

function operationSanitize(
  op,
  viewer
) {
  if (!op || !viewer) return null;

  const normalizedViewerRank =
    normalizeRank(
      viewer?.rank
    );

  const leadershipMissionViewer =
    canManageOperations(viewer);

  const privilegedMissionViewer =
    canManageOperations(viewer);

  const chiefMissionViewer = isChief(viewer);

  const viewerPublicCode = clean(viewer.publicCode, 100).toUpperCase();
  const matchesViewerCode = (code) =>
    !!viewerPublicCode && clean(code, 100).toUpperCase() === viewerPublicCode;

  const assignedMissionAgent =
    normalizedViewerRank === 'AGENT' &&
    Array.isArray(op.memberCodes) &&
    op.memberCodes.some(matchesViewerCode);

  const crews =
    (
      Array.isArray(
        op.memberCodes
      )
        ? op.memberCodes
        : []
    ).map((code) => {
      const normalizedMemberCode = clean(code, 100).toUpperCase();
      const member =
        getUserByPublicCode(code) ||
        state.cia_users.find((candidate) => clean(candidate.publicCode, 100).toUpperCase() === normalizedMemberCode);

      if (leadershipMissionViewer && member) {
        const safeMember = {
          code,
          rank: normalizeRank(member.rank),
          rankLabel: rankLabel(member.rank),
          online: !!member.online,
          activeService: member.activeService === true
        };
        if (chiefMissionViewer) {
          safeMember.name = member.identity?.fullName || member.name;
        }
        return safeMember;
      }
      if (normalizedViewerRank === 'AGENT' && matchesViewerCode(code)) {
        return { code, assignedToSelf: true };
      }
      return { code };
    });

  if (
    viewer &&
    normalizedViewerRank ===
      'AGENT' &&
    !privilegedMissionViewer
  ) {
    return {
      id: op.id,

      missionNumber:
        op.missionNumber ||
        op.id,

      title: op.title,
      type: op.type,
      risk: op.risk,
      objective:
        op.objective,

      status:
        op.status,

      startLocation:
        assignedMissionAgent ? (op.startLocation || null) : null,

      endLocation:
        assignedMissionAgent ? (op.endLocation || null) : null,

      missionLocation:
        null,

      mapMarkers: [],

      mapDrawings: [],

      commanderCode: '',
      battalionLeaderCode: '',
      commanderName: '',

      crew: assignedMissionAgent ? [{ code: viewer.publicCode, assignedToSelf: true }] : [],

      battalionCount: assignedMissionAgent ? 1 : 0,

      notes: [],
      statusHistory: [],

      createdAt:
        op.createdAt,

      updatedAt:
        op.updatedAt,

      createdByCode: '',
      createdByName: ''
    };
  }

  return {
    id: op.id,

    missionNumber:
      op.missionNumber ||
      op.id,

    title: op.title,
    type: op.type,
    risk: op.risk,
    objective:
      op.objective,

    status:
      op.status,

    startLocation:
      op.startLocation ||
      null,

    endLocation:
      op.endLocation ||
      null,

    missionLocation:
      op.startLocation ||
      op.endLocation ||
      null,

    mapMarkers: Array.isArray(op.mapMarkers)
      ? op.mapMarkers.slice(-200)
      : [],

    mapDrawings: Array.isArray(op.mapDrawings)
      ? op.mapDrawings.slice(-100)
      : [],

    commanderCode:
      op.commanderCode ||
      '',

    battalionLeaderCode:
      op.commanderCode ||
      '',

    commanderName:
      chiefMissionViewer
        ? (
            op.commanderName ||
            ''
          )
        : '',

    crew: crews,

    battalionCount:
      Array.isArray(
        op.memberCodes
      )
        ? op.memberCodes.length
        : 0,

    notes:
      (
        Array.isArray(op.notes)
          ? op.notes
          : []
      ).map((n) => ({
        at: n.at,

        authorCode:
          n.authorCode ||
          '',

        authorName:
          chiefMissionViewer
            ? (
                n.authorName ||
                ''
              )
            : '',

        text:
          n.text ||
          ''
      })),

    statusHistory:
      chiefMissionViewer
        ? (Array.isArray(op.statusHistory) ? op.statusHistory.slice(-50).map((entry) => ({
            at: entry.at || '',
            status: entry.status || '',
            actorCode: entry.actorCode || '',
            actorName: entry.actorName || '',
            actorRank: entry.actorRank || ''
          })) : [])
        : [],

    createdAt:
      op.createdAt,

    updatedAt:
      op.updatedAt,

    createdByCode:
      op.createdByCode ||
      '',

    createdByName:
      chiefMissionViewer
        ? (
            op.createdByName ||
            ''
          )
        : ''
  };
}

function canAnnotateOperation(actor, operation) {
  return !!actor && !!operation && canManageOperations(actor);
}

function addOperationStatusHistory(operation, actor, previousStatus) {
  const status = clean(operation?.status, 100).toUpperCase();
  const previous = clean(previousStatus, 100).toUpperCase();
  if (!['COMPLETED', 'FAILED'].includes(status) || status === previous) return;
  operation.statusHistory = Array.isArray(operation.statusHistory) ? operation.statusHistory : [];
  operation.statusHistory.push({
    at: now(),
    status,
    actorCode: clean(actor?.publicCode, 100),
    actorName: clean(actor?.identity?.fullName || actor?.name, 120),
    actorRank: rankLabel(actor?.rank)
  });
  operation.statusHistory = operation.statusHistory.slice(-100);
}

function missionPoint(value) {
  const x = Number(value?.x ?? value?.lng);
  const y = Number(value?.y ?? value?.lat);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    x: Math.max(0, Math.min(1000, x)),
    y: Math.max(0, Math.min(1000, y))
  };
}

function emitOperationState() {
  if (stateStore) {
    stateStore.flush().then(() => emitOperationStateNow()).catch((error) => {
      console.error('[BLACK RIDGE] Operation broadcast skipped because persistence failed:', error.message);
    });
    return;
  }
  return emitOperationStateNow();
}

function emitOperationStateNow() {
  for (
    const socket
    of io.sockets.sockets.values()
  ) {
    const viewer =
      socket.userId
        ? getUserById(
            socket.userId
          )
        : null;

    if (!viewer) continue;

    socket.emit(
      'operation:list:result',
      {
        ok: true,

        operations:
          (
            state.cia_operations ||
            []
          )
            .map(
              (op) =>
                operationSanitize(
                  op,
                  viewer
                )
            )
            .filter(Boolean)
      }
    );
  }
}

/* ---------------------------------------------------------
   SOCKET.IO
--------------------------------------------------------- */

io.on(
  'connection',
  (socket) => {
    const originalSocketEmit = socket.emit.bind(socket);
    socket.emit = function(event, ...args) {
      if (!stateStore) return originalSocketEmit(event, ...args);
      stateStore.flush().then(() => originalSocketEmit(event, ...args)).catch((error) => {
        console.error('[BLACK RIDGE] Socket message skipped because persistence failed:', error.message);
      });
      return socket;
    };

    registerOfficialWarnings(socket, {
      getAuthenticatedUser: () => requireSocketUser(socket),
      getUsers: () => state.cia_users,
      getNotificationsStore: () => notificationsStore,
      isChief,
      normalizeRank,
      rankLabel,
      publishNotifications,
      makeId,
      recordAudit: async (action, actor, target, details) => {
        addAuditLog(action, actor, target, details);
        await saveState();
        emitState();
      },
      notifyWarningRecipient: (userId, event, payload) => {
        for (const socketId of sessions.get(userId) || []) {
          const targetSocket = io.sockets.sockets.get(socketId);
          if (targetSocket) targetSocket.emit(event, payload);
        }
      }
    });

    registerCoverIdentitySocket(socket, {
      requireSocketUser,
      getState: () => state,
      getUsers: () => state.cia_users,
      getUnits: () => state.cia_battalions,
      isChief,
      isSenior,
      isHighCommander,
      normalizeRank,
      makeId,
      addAuditLog,
      saveState,
      ok,
      no
    });

    brandImage.register(socket, { store: brandStore, requireSocketUser, isChief, getState: () => state, saveState, addAuditLog, ok, no, broadcast: (e, p) => io.emit(e, p) });
    sectorIdentity.register(socket, { requireSocketUser, isChief, normalizeRank, getState: () => state, saveState, ok, no, broadcast: (e, p) => io.emit(e, p) });
    siteName.registerSiteNameSocket(socket, {
      requireSocketUser,
      isChief,
      getState: () => state,
      addAuditLog,
      saveState,
      ok,
      no,
      broadcast: (event, payload) => io.emit(event, payload)
    });

    registerMobilePushSocket(socket, {
      requireSocketUser,
      isLeadership: (user) => isLeadership(user) || permissionCenter.granted(user, 'notifications.send'),
      getUsers: () => state.cia_users,
      getUnits: () => state.cia_battalions,
      store: mobilePushStore,
      transport: mobilePushTransport,
      makeId,
      persistNotifications: persistPushNotifications,
      addAuditLog,
      saveState
    });

    socket.emit(
      'state:update',
      snapshot(null)
    );

    socket.on('notification:count', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      try {
        const counts = await notificationsStore.countsForUser(actor.id);
        socket.emit('notification:count', counts);
        return ok(cb, { counts });
      } catch (error) {
        console.error('[BLACK RIDGE] Notification count query failed:', error.message);
        return no(cb, 'تعذر تحميل عداد الإشعارات.');
      }
    });

    socket.on('notification:list', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      try {
        const result = await notificationsStore.listForUser({
          userId: actor.id,
          category: payload?.category,
          search: payload?.search,
          priority: payload?.priority,
          type: payload?.type,
          limit: payload?.limit,
          offset: payload?.offset
        });
        actor.lastNotificationCheckAt = now();
        saveState();
        const response = {
          ok: true,
          rows: result.rows,
          hasMore: result.hasMore,
          offset: Math.max(0, Number(payload?.offset) || 0),
          counts: await notificationsStore.countsForUser(actor.id)
        };
        socket.emit('notification:list:result', response);
        return ok(cb, response);
      } catch (error) {
        console.error('[BLACK RIDGE] Notification list query failed:', error.message);
        return no(cb, 'تعذر تحميل مركز الإشعارات.');
      }
    });

    socket.on('notification:since', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      try {
        const since = actor.notificationSessionSinceAt || null;
        const [summary, result] = await Promise.all([
          notificationsStore.summarySince(actor.id, since),
          notificationsStore.listForUser({
            userId: actor.id,
            since,
            limit: payload?.limit,
            offset: payload?.offset
          })
        ]);
        actor.lastNotificationCheckAt = now();
        saveState();
        const response = {
          ok: true,
          since,
          summary,
          rows: result.rows,
          hasMore: result.hasMore,
          offset: Math.max(0, Number(payload?.offset) || 0)
        };
        socket.emit('notification:since:result', response);
        return ok(cb, response);
      } catch (error) {
        console.error('[BLACK RIDGE] Missed-notification query failed:', error.message);
        return no(cb, 'تعذر تحميل ملخص الغياب.');
      }
    });

    socket.on('notification:read', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      try {
        const notification = await notificationsStore.markRead(actor.id, clean(payload?.id, 200));
        if (!notification) return no(cb, 'الإشعار غير موجود أو لا تملك صلاحية عرضه.');
        if (notification.type === 'SECURITY') {
          recordSecurityEvent({
            actor,
            target: actor,
            action: 'NOTIFICATION_READ',
            type: 'SECURITY_NOTIFICATION',
            level: 1,
            reason: 'SECURITY_NOTIFICATION_READ',
            status: 'READ',
            relatedId: notification.id
          });
        }
        const result = { ok: true, notification };
        socket.emit('notification:read:result', result);
        await sendNotificationCounts(actor.id);
        return ok(cb, result);
      } catch (error) {
        console.error('[BLACK RIDGE] Mark-read update failed:', error.message);
        return no(cb, 'تعذر تحديث حالة الإشعار.');
      }
    });

    socket.on('notification:markAllRead', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      try {
        const before = await notificationsStore.countsForUser(actor.id);
        const changed = await notificationsStore.markAllRead(actor.id);
        if (before.unreadSecurity > 0) {
          recordSecurityEvent({
            actor,
            target: actor,
            action: 'NOTIFICATIONS_MARKED_READ',
            type: 'SECURITY_NOTIFICATION',
            level: 1,
            reason: `SECURITY_NOTIFICATIONS_READ_${before.unreadSecurity}`,
            status: 'READ'
          });
        }
        const result = { ok: true, changed };
        socket.emit('notification:markAllRead:result', result);
        await sendNotificationCounts(actor.id);
        return ok(cb, result);
      } catch (error) {
        console.error('[BLACK RIDGE] Mark-all-read update failed:', error.message);
        return no(cb, 'تعذر تحديث الإشعارات.');
      }
    });

    socket.on('notification:acknowledge', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      try {
        const notification = await notificationsStore.acknowledge(actor.id, clean(payload?.id, 200));
        if (!notification) return no(cb, 'يمكن تأكيد الإشعارات الحرجة الخاصة بحسابك فقط.');
        if (notification.type === 'SECURITY') {
          recordSecurityEvent({
            actor,
            target: actor,
            action: 'NOTIFICATION_ACKNOWLEDGED',
            type: 'SECURITY_NOTIFICATION',
            level: 1,
            reason: 'SECURITY_NOTIFICATION_ACKNOWLEDGED',
            status: 'ACKNOWLEDGED',
            relatedId: notification.id
          });
        }
        const result = { ok: true, notification };
        socket.emit('notification:acknowledged', result);
        await sendNotificationCounts(actor.id);
        return ok(cb, result);
      } catch (error) {
        console.error('[BLACK RIDGE] Critical acknowledgement failed:', error.message);
        return no(cb, 'تعذر تأكيد التنبيه الحرج.');
      }
    });

    socket.on('security:getLogs', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      if (!isSecuritySupervisor(actor)) {
        const incident = recordSecurityEvent({
          actor,
          target: actor,
          action: 'SECURITY_CENTER_ACCESS_DENIED',
          type: 'ACCESS_CONTROL',
          level: 2,
          reason: 'UNAUTHORIZED_SECURITY_CENTER_ACCESS',
          status: 'BLOCKED'
        });
        await notifySecurityLeadership(incident);
        return no(cb, 'مركز الأمن متاح للقيادة الأمنية فقط.');
      }
      try {
        const counts = await notificationsStore.countsForUser(actor.id);
        const response = {
          ok: true,
          ...(isChief(actor) ? { blockedTerms: getSecurityBlockedTerms() } : {}),
          incidents: state.cia_security_incidents
            .filter((incident) => securityIncidentCanBeViewed(incident, actor))
            .slice(0, 300)
            .map((incident) => securityEventForViewer(incident, actor))
            .filter(Boolean),
          unreadSecurityNotifications: counts.unreadSecurity || 0
        };
        socket.emit('security:logs:result', response);
        return ok(cb, response);
      } catch (error) {
        console.error('[BLACK RIDGE] Security center read failed:', error.message);
        return no(cb, 'تعذر تحميل سجل الأمن.');
      }
    });

    socket.on('security:manageBlockedTerm', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      if (!isChief(actor)) {
        const incident = recordSecurityEvent({
          actor,
          target: actor,
          action: 'UNAUTHORIZED_DICTIONARY_EDIT',
          type: 'ACCESS_CONTROL',
          level: 3,
          reason: 'ONLY_CIA_CHIEF_CAN_EDIT_PROFANITY_DICTIONARY',
          status: 'BLOCKED'
        });
        await notifySecurityLeadership(incident);
        return no(cb, 'إدارة معجم الكلمات متاحة لـ CIA CHIEF فقط.');
      }

      const action = String(payload?.action || '').trim().toLowerCase();
      const current = getSecurityBlockedTerms();
      const update = updateBlockedTerms(
        current,
        action,
        payload?.term,
        payload?.replacementTerm,
        SECURITY_BLOCKED_TERM_LIMIT
      );
      if (!update.ok) {
        const messages = {
          'invalid-action': 'اختر إضافة كلمة أو تعديلها أو إزالتها.',
          'invalid-term': 'اكتب كلمة أو عبارة من حرفين إلى 80 حرفًا، من دون رموز.',
          'invalid-replacement': 'اكتب كلمة بديلة من حرفين إلى 80 حرفًا، من دون رموز.',
          'term-not-found': 'الكلمة غير موجودة في المعجم.',
          'duplicate-term': 'الكلمة البديلة موجودة بالفعل في المعجم.',
          'dictionary-full': 'وصل المعجم إلى الحد الأقصى للكلمات.'
        };
        return no(cb, messages[update.error] || 'تعذر تحديث معجم الكلمات.');
      }
      if (!update.changed) {
        return ok(cb, {
          ok: true,
          action,
          blockedTerms: current,
          message: action === 'add' ? 'هذه الكلمة موجودة بالفعل في المعجم.' : 'لم يتغير اللفظ.'
        });
      }
      const updated = update.blockedTerms;

      state.systemConfig.securityBlockedTerms = updated;
      try {
        await saveState();
      } catch (error) {
        state.systemConfig.securityBlockedTerms = current;
        console.error('[BLACK RIDGE] Failed to save profanity dictionary:', error.message);
        return no(cb, 'تعذر حفظ التغيير في معجم الكلمات.');
      }
      return ok(cb, {
        ok: true,
        action,
        blockedTerms: updated,
        message: action === 'add'
          ? 'تمت إضافة الكلمة إلى المعجم.'
          : action === 'edit'
            ? 'تم تعديل الكلمة في المعجم.'
            : 'تمت إزالة الكلمة من المعجم.'
      });
    });

    socket.on('security:suspendMember', async (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      if (!isChief(actor)) {
        const incident = recordSecurityEvent({
          actor,
          target: actor,
          action: 'UNAUTHORIZED_SUSPENSION_ATTEMPT',
          type: 'ACCESS_CONTROL',
          level: 3,
          reason: 'ONLY_CIA_CHIEF_CAN_SUSPEND_MEMBERS',
          status: 'BLOCKED'
        });
        await notifySecurityLeadership(incident);
        return no(cb, 'إيقاف العضو أمنيًا متاح لـ CIA CHIEF فقط.');
      }
      const target = getUserById(clean(payload?.userId, 120));
      const reason = redactSecurityReason(payload?.reason);
      if (!target || target.id === actor.id) return no(cb, 'اختر عضوًا آخر لإيقافه.');
      if (isPrimaryChief(target)) return no(cb, 'لا يمكن إيقاف حساب Primary Chief أو تقييده.');
      if (!reason) return no(cb, 'سبب الإيقاف مطلوب.');
      if (target.securityStatus !== 'ACTIVE') return no(cb, 'العضو مقيّد أو موقوف بالفعل.');

      target.securityStatus = 'SUSPENDED';
      target.suspended = true;
      target.suspensionReason = reason;
      target.activeService = false;
      target.online = false;
      target.radioOnline = false;
      target.status = 'موقوف أمنياً';
      const incident = recordSecurityEvent({
        actor,
        target,
        action: 'MEMBER_SUSPENDED',
        type: 'MANUAL_REVIEW',
        level: 2,
        reason,
        status: 'SUSPENDED'
      });
      endRestrictedSessions(target, 'تم إيقاف الحساب أمنيًا. راجع القيادة.');
      await notifySecurityLeadership(incident);
      saveState();
      emitState();
      return ok(cb, { action: 'suspend', user: publicUser(target, actor) });
    });

    socket.on('security:restoreMember', async (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const target = getUserById(clean(payload?.userId, 120));
      if (!canRestoreSecurityMember(actor)) {
        const incident = recordSecurityEvent({
          actor,
          target: actor,
          action: 'UNAUTHORIZED_RESTORE_ATTEMPT',
          type: 'ACCESS_CONTROL',
          level: 3,
          reason: 'ONLY_CIA_CHIEF_CAN_RESTORE_SECURITY_RESTRICTED_MEMBERS',
          status: 'BLOCKED'
        });
        await notifySecurityLeadership(incident);
        return no(cb, 'إعادة العضو من الإيقاف الأمني متاحة لـ CIA CHIEF فقط.');
      }
      if (!target || target.id === actor.id) return no(cb, 'لا يمكن استعادة هذا الحساب.');
      if (target.securityStatus === 'ACTIVE' && !target.suspended) {
        return no(cb, 'الحساب غير موقوف أو مقيّد أمنيًا.');
      }

      target.securityStatus = 'ACTIVE';
      target.suspended = false;
      target.suspensionReason = '';
      resetProfanityStrikes(target);
      target.activeService = false;
      target.online = false;
      target.radioOnline = false;
      target.status = 'خارج الخدمة';
      const incident = recordSecurityEvent({
        actor,
        target,
        action: 'MEMBER_RESTORED',
        type: 'MANUAL_REVIEW',
        level: 1,
        reason: 'RESTORED_BY_CIA_CHIEF',
        status: 'RESTORED'
      });
      await notifySecurityLeadership(incident);
      saveState();
      emitState();
      return ok(cb, { action: 'restore', user: publicUser(target, actor) });
    });

    socket.on('security:deleteProfanityIncident', async (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      if (!isChief(actor)) return no(cb, 'حذف سجلات المخالفات اللفظية متاح للقائد فقط.');
      const incident = state.cia_security_incidents.find((item) =>
        item.id === clean(payload?.incidentId, 120) &&
        isProfanitySecurityIncident(item) &&
        !item.securityCenterHiddenAt
      );
      if (!incident) return no(cb, 'سجل المخالفة غير موجود أو غير قابل للحذف.');
      incident.securityCenterHiddenAt = now();
      incident.securityCenterHiddenBy = actor.id;
      const target = state.cia_users.find((user) => user.id === incident.userId) || null;
      addAuditLog(
        'إخفاء سجل مخالفة لفظية من مركز الأمن',
        actor,
        target,
        `incident=${incident.id} // strike=${incident.profanityStrikeCount || 0}/3`
      );
      await saveState();
      emitState();
      return ok(cb, {
        ok: true,
        incidentId: incident.id,
        message: 'تم حذف سجل المخالفة من مركز الأمن مع الاحتفاظ بأثر الإجراء في سجل التدقيق.'
      });
    });

    socket.on('security:deleteOwnManualIncidentReason', async (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      if (!isChief(actor)) return no(cb, 'حذف أسباب الإيقاف متاح للقائد فقط.');

      const incident = state.cia_security_incidents.find((item) =>
        item.id === clean(payload?.incidentId, 120) &&
        item.actorId === actor.id &&
        item.type === 'MANUAL_REVIEW' &&
        item.action === 'MEMBER_SUSPENDED' &&
        !item.securityCenterHiddenAt
      );
      if (!incident) return no(cb, 'السبب غير موجود أو لا تملك صلاحية حذفه.');

      const target = state.cia_users.find((user) => user.id === incident.userId) || null;
      const originalReason = incident.reason || target?.suspensionReason || '';
      if (!originalReason) return no(cb, 'لا يوجد سبب محفوظ لهذا السجل.');

      incident.reason = '';
      incident.reasonDeletedAt = now();
      incident.reasonDeletedBy = actor.id;
      if (target && target.suspensionReason === originalReason) target.suspensionReason = '';
      addAuditLog(
        'حذف سبب إيقاف أمني من مركز الأمن',
        actor,
        target,
        `incident=${incident.id} // reason_removed=true`
      );
      await saveState();
      emitState();
      return ok(cb, {
        ok: true,
        incidentId: incident.id,
        message: 'تم حذف السبب من مركز الأمن مع الاحتفاظ بالسجل الأمني وأثر الحذف في سجل التدقيق.'
      });
    });

    socket.on(
      'shared:data:seed',
      (seed, cb) => {
        try {
          const object =
            seed &&
            typeof seed === 'object'
              ? seed
              : {};

          const actor =
            requireSocketUser(
              socket
            );

          for (
            const [key, value]
            of Object.entries(object)
          ) {
            const safe =
              sanitizeShared(
                key,
                value
              );

            if (safe === null) {
              continue;
            }

            if (key === 'cia_cases') {
              if (!isLeadership(actor) || (Array.isArray(state.cia_cases) && state.cia_cases.length > 0)) continue;
              if (Array.isArray(safe) && safe.length) {
                addAuditLog('استيراد أرشيف القضايا', actor, null, `تم استيراد ${safe.length} قضية قديمة إلى سجل CIA.`);
              }
            }

            state[key] =
              key ===
              'cia_map_locations'
                ? sanitizeMapLocationsForActor(
                    actor,
                    safe
                  )
                : safe;
          }

          saveState();

          if (
            typeof cb === 'function'
          ) {
            ok(cb);
          }

          emitState();
        } catch (error) {
          no(
            cb,
            error.message ||
              'تعذر حفظ البيانات المشتركة.'
          );
        }
      }
    );

    socket.on(
      'shared:data:set',
      (payload, cb) => {
        try {
          const key =
            clean(
              payload?.key,
              100
            );

          if (key === 'cia_cases') {
            return no(cb, 'تعديل القضايا عبر التخزين المشترك غير مسموح؛ استخدم عمليات CIA المعتمدة.');
          }

          const safe =
            sanitizeShared(
              key,
              payload?.value
            );

          if (safe === null) {
            return no(
              cb,
              'نوع البيانات غير مسموح.'
            );
          }

          const actor =
            requireSocketUser(
              socket
            );

          if (
            key ===
              'cia_map_locations' &&
            !actor
          ) {
            return no(
              cb,
              'يجب تسجيل الدخول لإدارة مواقع الخريطة.'
            );
          }

          const finalValue =
            key ===
              'cia_map_locations'
              ? sanitizeMapLocationsForActor(
                  actor,
                  safe
                )
              : safe;

          state[key] =
            finalValue;

          saveState();

          io.emit(
            'shared:data:update',
            {
              key,
              value:
                finalValue
            }
          );

          if (
            typeof cb ===
            'function'
          ) {
            ok(cb);
          }
        } catch (error) {
          no(
            cb,
            error.message ||
              'تعذر حفظ البيانات.'
          );
        }
      }
    );

    /* =====================================================
       ACCOUNT CREATE
    ===================================================== */

    socket.on(
      'account:create',
      (payload, cb) => {
        try {
          const loginName =
            clean(
              payload?.loginName,
              100
            );

          const password =
            String(
              payload?.password ||
                ''
            );

          const characterName =
            clean(
              payload?.characterName,
              120
            );

          const characterCode =
            clean(
              payload?.characterCode,
              100
            );

          if (
            !loginName ||
            password.length < 4 ||
            !characterName ||
            !characterCode
          ) {
            return no(
              cb,
              'أكمل بيانات إنشاء الحساب.'
            );
          }

          if (
            state.cia_accounts.some(
              (a) =>
                lower(
                  a.loginName
                ) ===
                lower(
                  loginName
                )
            )
          ) {
            return no(
              cb,
              'اسم تسجيل الدخول مستخدم بالفعل.'
            );
          }

          if (
            state.cia_users.some(
              (u) =>
                lower(u.name) ===
                lower(
                  characterName
                )
            )
          ) {
            return no(
              cb,
              'اسم الشخصية مستخدم بالفعل.'
            );
          }

          if (
            state.cia_accounts.some(
              (a) =>
                lower(
                  a.pendingPrimary?.name
                ) ===
                lower(
                  characterName
                )
            )
          ) {
            return no(
              cb,
              'يوجد طلب معلق لهذه الشخصية.'
            );
          }

          const account = {
            id: makeId('ACCT'),

            loginName,

            passwordHash:
              crypto
                .createHash(
                  'sha256'
                )
                .update(password)
                .digest('hex'),

            createdAt:
              now(),

            status:
              'PENDING_APPROVAL',

            pendingPrimary: {
              name:
                characterName,

              initialCode:
                characterCode,

              createdAt:
                now()
            }
          };

          state.cia_accounts.push(
            account
          );

          const request = {
            id: makeId('JOIN'),
            accountId: account.id,
            name: characterName,
            characterName,
            initialCode: SYSTEM.memberRequestCode,
            requestedRank: 'AGENT',
            requestedAt: now(),
            status: 'PENDING'
          };
          state.cia_queue.push(request);
          pendingRequestSockets.set(request.id, socket.id);

          addAuditLog(
            'إنشاء حساب',
            null,
            null,
            `تم إنشاء حساب ${loginName} مع الشخصية ${characterName}.`
          );

          saveState();
          emitState();

          return ok(
            cb,
            {
              account: {
                id:
                  account.id,

                loginName:
                  account.loginName
              },

              pending:
                true,

              message:
                'تم إنشاء الحساب وإرسال طلب القبول إلى القيادة.'
            }
          );
        } catch (error) {
          return no(
            cb,
            error.message ||
              'تعذر إنشاء الحساب.'
          );
        }
      }
    );

    /* =====================================================
       FIRST CIA CHIEF
    ===================================================== */

    socket.on(
      'auth:claimChief',
      (payload, cb) => {
        try {
          if (
            state.cia_users.some(
              isChief
            )
          ) {
            const result =
              no(
                cb,
                'يوجد CIA CHIEF بالفعل.'
              );

            socket.emit(
              'auth:chief:result',
              result
            );

            return;
          }

          const name =
            clean(
              payload?.name,
              120
            );

          const personalCode =
            clean(
              payload?.code,
              100
            );

          const officialCode =
            clean(
              payload?.officialCode,
              100
            );

          const registrationCode =
            clean(
              payload?.registrationCode,
              100
            );

          const hobbies =
            clean(
              payload?.hobbies,
              1000
            );

          if (
            !name ||
            !personalCode ||
            !officialCode ||
            !registrationCode
          ) {
            const result =
              no(
                cb,
                'أكمل بيانات تأسيس القيادة.'
              );

            socket.emit(
              'auth:chief:result',
              result
            );

            return;
          }

          if (!chiefBootstrapCodesAreConfigured()) {
            const result = no(
              cb,
              'تأسيس القيادة غير متاح؛ اضبط متغيري CIA_CHIEF_REGISTRATION_CODE وCIA_CHIEF_SAVE_CODE بقيمتين عشوائيتين مختلفتين لا تقل كل منهما عن 24 حرفاً.'
            );
            socket.emit('auth:chief:result', result);
            return;
          }

          if (
            registrationCode !==
            SYSTEM.chiefRegistrationCode
          ) {
            const result =
              no(
                cb,
                'رمز تأسيس القيادة غير صحيح.'
              );

            socket.emit(
              'auth:chief:result',
              result
            );

            return;
          }

          if (
            officialCode !==
            SYSTEM.chiefSaveCode
          ) {
            const result =
              no(
                cb,
                'رمز الحفظ السري للقيادة غير صحيح.'
              );

            socket.emit(
              'auth:chief:result',
              result
            );

            return;
          }

          const codeError =
            validateSecretCode(
              personalCode
            );

          if (codeError) {
            const result =
              no(
                cb,
                codeError
              );

            socket.emit(
              'auth:chief:result',
              result
            );

            return;
          }

          const chief =
            normalizeUser({
              id:
                makeId('CHIEF'),

              accountId:
                null,

              characterOwnerId:
                null,

              characterType:
                'main',

              name,

              secretCode:
                personalCode,

              publicCode:
                'CHIEF-01',

              rank:
                'CIA CHIEF',

              online:
                false,

              approved:
                true,

              activeService:
                true,

              status:
                'في الخدمة',

              loginCount:
                0,

              lastLoginAt:
                null,

              lastLogoutAt:
                null,

              identity:
                null,

              identityRequired:
                true,

              hobbies,

              bank: {
                balance:
                  0,

                salary:
                  SYSTEM.defaultSalary,

                lastSalaryAt:
                  null,

                salaryClaimedToday:
                  false
              }
            });

          chief.characterOwnerId =
            chief.id;

          state.cia_users.push(
            chief
          );

          addAuditLog(
            'تأسيس القيادة',
            chief,
            chief,
            'تم إنشاء CIA CHIEF لأول مرة.'
          );

          markLogin(
            socket,
            chief
          );

          const result =
            ok(
              cb,
              {
                user:
                  publicUser(
                    chief,
                    chief
                  ),

                needsIdentity:
                  true
              }
            );

          socket.emit(
            'auth:chief:result',
            result
          );

          emitState();
        } catch (error) {
          const result =
            no(
              cb,
              error.message ||
                'تعذر تأسيس القيادة.'
            );

          socket.emit(
            'auth:chief:result',
            result
          );
        }
      }
    );

    socket.on('account:characters:login', async (payload, cb) => {
      if (socket.userId) return no(cb, 'سجّل الخروج من الجلسة الحالية أولاً.');
      const loginName = lower(clean(payload?.loginName, 100));
      const password = String(payload?.password || '');
      const attemptKey = String(socket.handshake?.address || socket.request?.socket?.remoteAddress || socket.id || 'unknown').slice(0, 160);
      const currentAttempts = accountCharacterLoginFailures.get(attemptKey);
      if (currentAttempts && Date.now() - currentAttempts.startedAt >= 15 * 60 * 1000) accountCharacterLoginFailures.delete(attemptKey);
      const activeAttempts = accountCharacterLoginFailures.get(attemptKey);
      if (activeAttempts && activeAttempts.count >= 5) return no(cb, 'محاولات كثيرة. حاول مجددًا بعد 15 دقيقة.');

      const account = loginName ? state.cia_accounts.find((item) => lower(item.loginName) === loginName) : null;
      const suppliedDigest = crypto.createHash('sha256').update(password, 'utf8').digest();
      const storedDigest = account ? Buffer.from(String(account.passwordHash || ''), 'hex') : Buffer.alloc(0);
      const passwordMatches = !!account && storedDigest.length === suppliedDigest.length && crypto.timingSafeEqual(storedDigest, suppliedDigest);
      if (!loginName || password.length < 4 || password.length > 4096 || !passwordMatches) {
        const prior = accountCharacterLoginFailures.get(attemptKey);
        accountCharacterLoginFailures.set(attemptKey, { startedAt: prior?.startedAt || Date.now(), count: (prior?.count || 0) + 1 });
        if (accountCharacterLoginFailures.size > 1000) {
          const cutoff = Date.now() - 15 * 60 * 1000;
          for (const [key, value] of accountCharacterLoginFailures) if (value.startedAt < cutoff) accountCharacterLoginFailures.delete(key);
          if (accountCharacterLoginFailures.size > 1000) accountCharacterLoginFailures.delete(accountCharacterLoginFailures.keys().next().value);
        }
        return no(cb, 'اسم الحساب أو كلمة المرور غير صحيحين.');
      }
      accountCharacterLoginFailures.delete(attemptKey);

      if (account.status === 'PENDING_APPROVAL' || (!account.status && account.pendingPrimary)) return no(cb, 'حسابك بانتظار اعتماد القيادة.');
      if (account.status && account.status !== 'APPROVED') return no(cb, 'هذا الحساب غير نشط.');
      const primary = (account.characterId && getUserById(account.characterId)) || state.cia_users.find((user) => user.accountId === account.id && user.characterType !== 'secondary');
      if (!primary || (primary.accountId !== account.id && account.characterId !== primary.id) || primary.suspended === true || primary.securityStatus !== 'ACTIVE' || primary.approved === false) {
        return no(cb, 'تعذر فتح الشخصيات لهذا الحساب.');
      }
      if (primary.serviceApproved === false) return no(cb, 'حسابك بانتظار اعتماد الخدمة من القيادة.');

      markLogin(socket, primary);
      const result = {
        ok: true,
        user: publicUser(primary, primary),
        needsIdentity: primary.identityRequired !== false && !primary.identity,
        serviceApproved: primary.serviceApproved !== false,
        serviceRequired: primary.activeService !== true || primary.serviceApproved === false
      };
      socket.emit('auth:login:result', result);
      if (typeof cb === 'function') cb(result);
      try { await sendNotificationCounts(primary.id); } catch (_error) {}
      emitState();
      return result;
    });

    /* =====================================================
       LOGIN
    ===================================================== */

    socket.on(
      'auth:login',
      async (payload, cb) => {
        try {
          const name =
            clean(
              payload?.name,
              120
            );

          const code =
            clean(
              payload?.code,
              100
            );

          const user =
            findUser(
              name,
              code
            );

          if (!user) {
            const suspended =
              state.cia_users.find(
                (candidate) =>
                  lower(candidate.name) === lower(name) &&
                  candidate.secretCode === code &&
                   (candidate.suspended === true || candidate.securityStatus !== 'ACTIVE')
              );
            const rejected =
              state.cia_users.find(
                (candidate) =>
                  lower(candidate.name) === lower(name) &&
                  candidate.secretCode === code &&
                  candidate.rejectionMessage
              );
            const pending =
              state.cia_accounts.some(
                (a) =>
                  (a.status === 'PENDING_APPROVAL' || !a.status) &&
                  lower(
                    a.pendingPrimary?.name
                  ) ===
                  lower(name)
              );

            const message =
              suspended
                ? `تم تقييد هذه الشخصية أمنيًا. ${suspended.suspensionReason ? `سبب الإجراء: ${suspended.suspensionReason}` : 'راجع القيادة لمعرفة الإجراء.'}`
                : rejected
                ? rejected.rejectionMessage
                : pending
                ? 'هذه الشخصية بانتظار قبول CIA CHIEF. كود التسجيل الأولي لا يمنح صلاحية دخول.'
                : 'الاسم أو كود الدخول غير متطابقين.';

            const result =
              no(
                cb,
                message
              );

            socket.emit(
              'auth:login:result',
              result
            );

            return;
          }

          markLogin(
            socket,
            user,
            {
              resumeService:
                payload?.resumeService === true,
              resumeSession:
                payload?.resumeSession === true
            }
          );

          const salary =
            dailySalary(
              user
            );

          if (
            salary !== null
          ) {
            saveState();
            await publishNotifications([user], {
              type: 'SALARY',
              title: 'FINANCIAL // SALARY DEPOSIT',
              message: `تم إيداع راتبك: ${salary}$`,
              priority: 'NOTICE',
              targetUserId: user.id,
              relatedId: user.id,
              metadata: { amount: salary }
            });
          }

          if (payload?.resumeSession !== true) {
            await publishNotifications(state.cia_users, {
              type: 'LOGIN',
              title: 'IMPORTANT SIGN-IN',
              message: `تسجيل دخول جديد من ${user.publicCode || 'حساب CIA'}.`,
              priority: 'SYSTEM',
              sourceUserId: user.id,
              relatedId: user.id,
              leadershipOnly: true
            });
          }

          let welcomeBack = null;
          if (payload?.resumeSession !== true && socket.notificationSessionSinceAt && notificationsStore) {
            try {
              const summary = await notificationsStore.summarySince(user.id, socket.notificationSessionSinceAt);
              if (summary.total > 0) welcomeBack = summary;
            } catch (error) {
              console.error('[BLACK RIDGE] Welcome-back summary query failed:', error.message);
            }
          }

          const result =
            ok(
              cb,
              {
                user:
                  publicUser(
                    user,
                    user
                  ),

                needsIdentity:
                  !user.identity &&
                  (user.identityRequired !== false || isChief(user)),

                serviceApproved:
                  user.serviceApproved !== false,

                serviceRequired:
                  user.activeService !== true ||
                  user.serviceApproved === false,

                welcomeBack,
                resumeSession: payload?.resumeSession === true
              }
            );

          socket.emit(
            'auth:login:result',
            result
          );

          await sendNotificationCounts(user.id);
          emitState();
        } catch (error) {
          const result =
            no(
              cb,
              error.message ||
                'تعذر تسجيل الدخول.'
            );

          socket.emit(
            'auth:login:result',
            result
          );
        }
      }
    );
    /* =====================================================
       LOGOUT
    ===================================================== */

    socket.on(
      'auth:logout',
      (payload, cb) => {
        markLogout(socket);

        return ok(cb, {
          message:
            'تم تسجيل الخروج.'
        });
      }
    );
socket.on('member:saveIdentity', (payload, cb) => {
  try {
    const actor = requireAuthenticatedUser(socket);

    if (!actor) {
      return no(cb, 'يجب تسجيل الدخول أولاً.');
    }

    const x = payload?.identity || {};

    const identity = {
      fullName: clean(x.fullName, 160),
      birthDate: clean(x.birthDate, 30),
      nationality: clean(x.nationality, 80),
      height: clean(x.height, 40),
      bloodType: clean(x.bloodType, 20),
      occupation: clean(x.occupation, 120),
      notes: clean(x.notes, 1000)
    };

    if (!identity.fullName || !identity.birthDate || !identity.nationality) {
      return no(cb, 'الاسم الكامل وتاريخ الميلاد والجنسية إلزامية.');
    }

    actor.identity = identity;
    actor.identityRequired = false;
    if (!isLeadership(actor)) {
      actor.identityApproved = false;
      actor.identityApprovalPending = true;
      actor.serviceApprovalPending = false;
      actor.serviceApproved = false;
      actor.activeService = false;
      actor.status = 'بانتظار اعتماد الهوية';
    }

    saveState();

    addAuditLog(
      'اعتماد الهوية',
      actor,
      actor,
      isLeadership(actor)
        ? 'تم حفظ الهوية الأمنية للشخصية القيادية.'
        : 'تم حفظ الهوية وإرسال طلب اعتمادها إلى القيادة.'
    );

    const result = ok(cb, {
      user: publicUser(actor, actor)
    });

    socket.emit('identity:result', result);

    emitState();

    if (!isLeadership(actor)) {
      for (const targetSocket of io.sockets.sockets.values()) {
        const targetUser = targetSocket.userId
          ? getUserById(targetSocket.userId)
          : null;
        if (targetUser && isLeadership(targetUser)) {
          targetSocket.emit('identity:approval:new', {
            user: publicUser(actor, targetUser)
          });
        }
      }
    }

  } catch (error) {
    return no(
      cb,
      error.message || 'تعذر حفظ الهوية.'
    );
  }
});

    socket.on('service:request', (payload, cb) => {
      try {
        const actor = requireAuthenticatedUser(socket);
        if (!actor) return no(cb, 'يجب تسجيل الدخول أولاً.');
        if (actor.suspended || actor.approved === false) return no(cb, 'لا يمكن إرسال طلب الخدمة لهذا الحساب.');
        if (actor.identityApprovalPending || actor.identityApproved !== true) {
          return no(cb, 'يجب اعتماد هويتك أولاً قبل طلب دخول الخدمة.');
        }
        if (actor.serviceApproved === true) return no(cb, 'تم اعتماد دخولك للخدمة بالفعل.');
        if (actor.serviceApprovalPending === true) return no(cb, 'طلب دخول الخدمة قيد المراجعة بالفعل.');
        actor.serviceApprovalPending = true;
        actor.activeService = false;
        actor.status = 'بانتظار موافقة القائد على دخول الخدمة';
        addAuditLog('طلب دخول الخدمة', actor, actor, 'تم إرسال طلب دخول الخدمة بعد اعتماد الهوية.');
        saveState();
        emitState();
        for (const targetSocket of io.sockets.sockets.values()) {
          const targetUser = targetSocket.userId ? getUserById(targetSocket.userId) : null;
          if (targetUser && isChief(targetUser)) targetSocket.emit('service:approval:new', { userId: actor.id });
        }
        return ok(cb, { pending: true, user: publicUser(actor, actor) });
      } catch (error) {
        return no(cb, error.message || 'تعذر إرسال طلب دخول الخدمة.');
      }
    });

    socket.on(
      'auth:me',
      (payload, cb) => {
        const user =
          requireAuthenticatedUser(socket);

        if (!user) {
          return no(
            cb,
            'غير مسجل الدخول.'
          );
        }

        return ok(cb, {
          user:
            publicUser(
              user,
              user
            )
        });
      }
    );

    socket.on('social:discord:start', (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول أولاً.');
      const config = getDiscordOAuthConfig();
      if (!config) {
        return no(cb, 'ربط Discord غير مهيأ بعد. يجب إعداد DISCORD_CLIENT_ID وDISCORD_CLIENT_SECRET وDISCORD_REDIRECT_URI على الخادم.');
      }

      pruneDiscordOAuthStates();
      if (discordOAuthStates.size >= 1000) return no(cb, 'تعذر بدء الربط الآن. حاول مرة أخرى بعد قليل.');

      const stateToken = crypto.randomBytes(32).toString('base64url');
      const codeVerifier = crypto.randomBytes(32).toString('base64url');
      const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
      discordOAuthStates.set(stateToken, {
        userId: actor.id,
        codeVerifier,
        clientId: config.clientId,
        redirectUri: config.redirectUri,
        expiresAt: Date.now() + 10 * 60 * 1000
      });

      const authorizationUrl = new URL('https://discord.com/oauth2/authorize');
      authorizationUrl.search = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
        response_type: 'code',
        scope: 'identify',
        state: stateToken,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        prompt: 'consent'
      }).toString();
      return ok(cb, { authorizationUrl: authorizationUrl.toString() });
    });

    socket.on('social:contact-name:save', async (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول أولاً.');

      const contactName = normalizeSocialContactName(payload?.socialContactName);
      if (!contactName) return no(cb, 'اكتب اسم التواصل قبل الحفظ.');

      const previousContactName = actor.socialContactName;
      const previousAuditLogs = Array.isArray(state.cia_audit_logs) ? state.cia_audit_logs.slice() : [];
      actor.socialContactName = contactName;
      addAuditLog('تحديث اسم التواصل', actor, actor, 'تم تحديث الاسم البديل للتواصل من ملف العضو.');
      try {
        await saveState();
      } catch (_error) {
        actor.socialContactName = previousContactName;
        state.cia_audit_logs = previousAuditLogs;
        return no(cb, 'تعذر حفظ اسم التواصل في قاعدة البيانات. لم يتم اعتماد التغيير.');
      }

      emitState();
      return ok(cb, { socialContactName: actor.socialContactName });
    });

    socket.on('social:accounts:manual', async (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول أولاً.');

      try {
        const candidate = createManualSocialAccount(payload);
        const duplicateOwner = findDuplicateSocialAccountOwner(state.cia_users, candidate, actor.id);
        if (duplicateOwner) return no(cb, 'هذا الحساب الخارجي مرتبط بعضوية أخرى بالفعل.');

        const accounts = normalizeSocialAccounts(actor.socialAccounts);
        const sameIdentity = accounts.find((account) => accountIdentity(account) === accountIdentity(candidate));
        const samePlatform = accounts.find((account) =>
          account.provider === 'manual' &&
          normalizePlatformName(account.platform) === normalizePlatformName(candidate.platform)
        );
        if (sameIdentity && sameIdentity !== samePlatform) {
          return no(cb, 'هذا الحساب مرتبط بالفعل بمنصة أخرى في ملفك.');
        }

        const nextAccounts = upsertSocialAccount(accounts, candidate);
        const previousAccounts = actor.socialAccounts;
        const previousAuditLogs = Array.isArray(state.cia_audit_logs) ? state.cia_audit_logs.slice() : [];
        actor.socialAccounts = nextAccounts;
        addAuditLog('ربط حساب تواصل يدوي', actor, actor, `المنصة: ${candidate.platform} // غير موثّق`);
        try {
          await saveState();
        } catch (_error) {
          actor.socialAccounts = previousAccounts;
          state.cia_audit_logs = previousAuditLogs;
          return no(cb, 'تعذر حفظ حساب التواصل في قاعدة البيانات. لم يتم اعتماد التغيير.');
        }
        emitState();
        return ok(cb, { socialAccounts: normalizeSocialAccounts(actor.socialAccounts) });
      } catch (error) {
        return no(cb, error.message || 'تعذر ربط حساب التواصل.');
      }
    });

    socket.on('social:accounts:remove', async (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول أولاً.');
      const accountId = clean(payload?.accountId, 160);
      const accounts = normalizeSocialAccounts(actor.socialAccounts);
      if (!accountId || !accounts.some((account) => account.id === accountId)) {
        return no(cb, 'حساب التواصل المطلوب غير موجود في ملفك.');
      }

      const previousAccounts = actor.socialAccounts;
      const previousAuditLogs = Array.isArray(state.cia_audit_logs) ? state.cia_audit_logs.slice() : [];
      actor.socialAccounts = accounts.filter((account) => account.id !== accountId);
      addAuditLog('فصل حساب تواصل', actor, actor, 'تم فصل حساب تواصل من ملف العضو.');
      try {
        await saveState();
      } catch (_error) {
        actor.socialAccounts = previousAccounts;
        state.cia_audit_logs = previousAuditLogs;
        return no(cb, 'تعذر حفظ فصل الحساب في قاعدة البيانات. لم يتم اعتماد التغيير.');
      }
      emitState();
      return ok(cb, { socialAccounts: normalizeSocialAccounts(actor.socialAccounts) });
    });

    socket.on(
      'presence:ping',
      (payload, cb) => {
        const user =
          requireSocketUser(socket);

        if (!user) {
          return no(
            cb,
            'غير مسجل الدخول.'
          );
        }

        user.online = true;
        // Presence does not start duty; only duty:start changes activeService.
        user.status =
          clean(
            payload?.status ||
              user.status ||
              (user.activeService === true ? 'في الخدمة' : 'خارج الخدمة'),
            100
          );

        if (
          payload?.radioChannel
        ) {
          user.radioChannel =
            clean(
              payload.radioChannel,
              50
            );
        }

        if (
          typeof payload?.radioOnline ===
          'boolean'
        ) {
          user.radioOnline =
            payload.radioOnline;
        }

        saveState();

        return ok(cb, {
          user:
            publicUser(
              user,
              user
            )
        });
      }
    );

    /* =====================================================
       JOIN REQUEST
    ===================================================== */

    socket.on(
      'join:request',
      (payload, cb) => {
        try {
          const name =
            clean(
              payload?.name ||
              payload?.characterName,
              120
            );

          const code =
            clean(
              payload?.code ||
              payload?.characterCode,
              100
            );

          if (
            !name ||
            !code
          ) {
            return no(
              cb,
              'أدخل اسم الشخصية والكود.'
            );
          }

          if (
            code !==
            SYSTEM.memberRequestCode
          ) {
            return no(
              cb,
              'كود طلب القبول غير صحيح.'
            );
          }

          const existing =
            state.cia_queue.find(
              (item) =>
                lower(item.name) ===
                lower(name)
            );

          if (existing) {
            return no(
              cb,
              'يوجد طلب قبول مسبق لهذه الشخصية.'
            );
          }

          if (
            state.cia_users.some(
              (u) =>
                lower(u.name) ===
                lower(name)
            )
          ) {
            return no(
              cb,
              'الشخصية موجودة بالفعل في النظام.'
            );
          }

          const request = {
            id:
              makeId('JOIN'),

            name,

            characterName:
              name,

            initialCode:
              code,

            requestedRank:
              'AGENT',

            requestedAt:
              now(),

            status:
              'PENDING'
          };

          state.cia_queue.push(
            request
          );
          pendingRequestSockets.set(request.id, socket.id);

          addAuditLog(
            'طلب قبول',
            null,
            null,
            `تم تقديم طلب قبول للشخصية ${name}.`
          );

          saveState();
          emitState();

          return ok(
            cb,
            {
              request
            }
          );
        } catch (error) {
          return no(
            cb,
            error.message ||
              'تعذر إرسال طلب القبول.'
          );
        }
      }
    );

    /* =====================================================
       ADMIN ACTIONS
    ===================================================== */

    socket.on(
      'admin:action',
      async (payload, cb) => {
        try {
          const actor =
            requireAuthenticatedUser(socket);

          if (!actor) {
            return no(
              cb,
              'يجب تسجيل الدخول.'
            );
          }

          const action =
            clean(
              payload?.action,
              100
            ).toLowerCase();

          const targetId =
            clean(
              payload?.targetId ||
              payload?.userId ||
              payload?.id ||
              payload?.requestId,
              100
            );

          const target =
            getUserById(
              targetId
            );

          /* -------------------------------------------------
             IDENTITY APPROVAL
          ------------------------------------------------- */

          if (
            action === 'approve_identity' ||
            action === 'accept_identity' ||
            action === 'reject_identity' ||
            action === 'deny_identity'
          ) {
            if (!isLeadership(actor)) {
              return no(cb, 'اعتماد الهويات متاح للقائد وSenior Commander CIA فقط.');
            }
            if (!target) {
              return no(cb, 'الشخصية المستهدفة غير موجودة.');
            }
            if (!target.identityApprovalPending) {
              return no(cb, 'لا يوجد طلب اعتماد هوية لهذه الشخصية.');
            }

            const rejecting =
              action === 'reject_identity' ||
              action === 'deny_identity';
            if (rejecting && isPrimaryChief(target)) return no(cb, 'لا يمكن رفض هوية أو تعطيل حساب Primary Chief.');

            if (rejecting) {
              target.identityApprovalPending = false;
              target.identityApproved = false;
              target.serviceApprovalPending = false;
              target.serviceApproved = false;
              target.approved = false;
              target.activeService = false;
              target.online = false;
              target.status = 'مرفوضة';
              target.rejectionMessage =
                'تم رفضك. لأي استفسار قم بإرساله هنا، وسيصل إلى CIA CHIEF وSenior Commander CIA فقط.';
              addAuditLog('رفض الهوية', actor, target, target.rejectionMessage);
            } else {
              target.identityApprovalPending = false;
              target.identityApproved = true;
              target.serviceApprovalPending = false;
              target.serviceApproved = false;
              target.activeService = false;
              target.approved = true;
              target.rejectionMessage = '';
              target.status = 'بانتظار طلب دخول الخدمة';
              addAuditLog('اعتماد الهوية', actor, target, 'تم اعتماد الهوية من القيادة.');
            }

            saveState();
            emitState();

            for (const socketId of sessions.get(target.id) || []) {
              const targetSocket = io.sockets.sockets.get(socketId);
              if (targetSocket) {
                targetSocket.emit(rejecting ? 'identity:rejected' : 'identity:approved', {
                  ok: !rejecting,
                  message: rejecting
                    ? target.rejectionMessage
                    : 'تم اعتماد هويتك. أرسل طلب دخول الخدمة من لوحة الحالة للمتابعة.',
                  secretCode: null,
                  publicCode: null
                });
              }
            }

            return ok(cb, {
              action: rejecting ? 'reject_identity' : 'approve_identity',
              user: publicUser(target, actor),
              message: rejecting
                ? target.rejectionMessage
                : 'تم اعتماد الهوية؛ بانتظار طلب دخول الخدمة.',
              secretCode: null,
              publicCode: null
            });
          }

          /* -------------------------------------------------
             FINAL SERVICE APPROVAL
          ------------------------------------------------- */

          if (action === 'approve_service' || action === 'reject_service') {
            if (!isChief(actor)) return no(cb, 'اعتماد دخول الخدمة متاح لـ CIA CHIEF فقط.');
            if (!target) return no(cb, 'الشخصية المستهدفة غير موجودة.');
            if (target.identityApproved !== true || target.identityApprovalPending === true) {
              return no(cb, 'اعتماد الهوية مطلوب قبل مراجعة طلب دخول الخدمة.');
            }
            if (target.serviceApproved === true) return no(cb, 'تم اعتماد دخول هذه الشخصية للخدمة بالفعل.');
            if (target.serviceApprovalPending !== true) return no(cb, 'لا يوجد طلب دخول خدمة معلق لهذه الشخصية.');
            if (action === 'reject_service' && isPrimaryChief(target)) return no(cb, 'لا يمكن تعطيل دخول Primary Chief إلى الخدمة.');

            const rejecting = action === 'reject_service';
            target.serviceApprovalPending = false;
            target.activeService = false;
            if (rejecting) {
              target.serviceApproved = false;
              target.status = 'تم رفض طلب دخول الخدمة';
              addAuditLog('رفض طلب دخول الخدمة', actor, target, 'يمكن للشخصية إرسال طلب جديد لاحقاً.');
            } else {
              if (!target.publicCode) target.publicCode = makePublicCode(target.rank);
              target.serviceApproved = true;
              target.approved = true;
              target.status = 'خارج الخدمة';
              addAuditLog('اعتماد دخول الخدمة', actor, target, `تم اعتماد ${target.name} وإصدار الكود العسكري ${target.publicCode}.`);
            }

            saveState();
            emitState();
            for (const socketId of sessions.get(target.id) || []) {
              const targetSocket = io.sockets.sockets.get(socketId);
              if (targetSocket) targetSocket.emit('member:service:reviewed', {
                ok: !rejecting,
                message: rejecting ? 'تم رفض طلب دخول الخدمة؛ يمكنك إرسال طلب جديد بعد مراجعة السبب مع القيادة.' : 'تم اعتماد طلبك ودخولك للخدمة.',
                publicCode: rejecting ? null : target.publicCode
              });
            }
            return ok(cb, {
              action,
              user: publicUser(target, actor),
              publicCode: rejecting ? null : target.publicCode,
              message: rejecting ? 'تم رفض طلب دخول الخدمة.' : 'تم اعتماد دخول الخدمة وإصدار الكود العسكري.'
            });
          }

          /* -------------------------------------------------
             ACCEPT JOIN
          ------------------------------------------------- */

          if (
            action ===
              'accept_join' ||
            action ===
              'approve_join' ||
            action ===
              'accept' ||
            action ===
              'approve'
          ) {
            if (
              !isChief(actor)
            ) {
              return no(
                cb,
                'قبول أعضاء جدد متاح لـ CIA CHIEF فقط.'
              );
            }

            const request =
              state.cia_queue.find(
                (item) =>
                  item.id ===
                  targetId
              ) ||
              state.cia_queue.find(
                (item) =>
                  item.name ===
                  clean(
                    payload?.name,
                    120
                  )
              );

            if (!request) {
              return no(
                cb,
                'طلب القبول غير موجود.'
              );
            }

            const requestAccount = request.accountId
              ? state.cia_accounts.find((account) => account.id === request.accountId)
              : null;
            const requestedName = [
              request.name,
              request.characterName,
              request.requestedName,
              requestAccount?.pendingPrimary?.name,
              payload?.name
            ]
              .map((value) => clean(value, 120))
              .find((value) => value && !['unknown', 'غير معروف', 'unnamed'].includes(lower(value))) || '';
            if (!requestedName) {
              return no(cb, 'اسم الشخصية غير موجود في طلب القبول؛ حدّث الطلب قبل اعتماده.');
            }

            const secretCode =
              clean(
                payload?.secretCode ||
                payload?.loginCode ||
                makeSecretCode(),
                100
              );

            const codeError =
              validateSecretCode(
                secretCode
              );

            if (codeError) {
              return no(
                cb,
                codeError
              );
            }

            const rank =
              normalizeRank(
                payload?.rank ||
                'AGENT'
              );

            if (
              rank ===
              'CIA CHIEF'
            ) {
              return no(
                cb,
                'لا يمكن إنشاء CIA CHIEF من طلب قبول.'
              );
            }

            const newUser =
              normalizeUser({
                id:
                  makeId('AGENT'),

                accountId:
                  request.accountId ||
                  payload?.accountId ||
                  null,

                characterOwnerId:
                  request.accountId ||
                  payload?.accountId ||
                  null,

                characterType:
                  'main',

                name:
                  requestedName,

                secretCode,

                publicCode: '',

                rank,

                approved:
                  true,

                activeService:
                  false,

                serviceApproved:
                  false,

                identityApproved:
                  false,

                serviceApprovalPending:
                  false,

                identityApprovalPending:
                  false,

                suspended:
                  false,

                online:
                  false,

                status:
                  'بانتظار إكمال الهوية',

                identity:
                  null,

                identityRequired:
                  true,

                hobbies:
                  clean(
                    payload?.hobbies,
                    1000
                  ),

                bank: {
                  balance:
                    0,

                  salary:
                    defaultSalaryForRank(
                      rank
                    ),

                  lastSalaryAt:
                    null,

                  salaryClaimedToday:
                    false
                }
              });

            newUser.characterOwnerId =
              newUser.characterOwnerId ||
              newUser.id;

            state.cia_users.push(
              newUser
            );

            state.cia_queue =
              state.cia_queue.filter(
                (item) =>
                  item.id !==
                  request.id
              );

            const account = request.accountId
              ? state.cia_accounts.find((a) => a.id === request.accountId)
              : null;
            if (account) {
              account.status = 'APPROVED';
              account.approvedAt = now();
              account.characterId = newUser.id;
              account.rejectionMessage = '';
              account.rejectedAt = null;
            }

            addAuditLog(
              'قبول عضو',
              actor,
              newUser,
              `تم قبول ${newUser.name} برتبة ${rankLabel(newUser.rank)}.`
            );

            saveState();
            emitState();

            const requesterSocketId = pendingRequestSockets.get(request.id);
            pendingRequestSockets.delete(request.id);
            const requesterSocket = requesterSocketId
              ? io.sockets.sockets.get(requesterSocketId)
              : null;
            if (requesterSocket) {
              requesterSocket.emit('member:approved', {
                ok: true,
                user: publicUser(newUser, newUser),
                secretCode: newUser.secretCode,
                publicCode: newUser.publicCode,
                message: 'تم قبولك. سجّل الدخول بكودك الشخصي لإكمال إنشاء هويتك.'
              });
            }

            return ok(
              cb,
              {
                user:
                  publicUser(
                    newUser,
                    actor
                  ),

                secretCode:
                  newUser.secretCode,

                publicCode:
                  newUser.publicCode
              }
            );
          }

          /* -------------------------------------------------
             REJECT JOIN
          ------------------------------------------------- */

          if (
            action ===
              'reject_join' ||
            action ===
              'deny_join' ||
            action ===
              'reject'
          ) {
            if (
              !isChief(actor)
            ) {
              return no(
                cb,
                'رفض طلبات القبول متاح لـ CIA CHIEF فقط.'
              );
            }

            const request =
              state.cia_queue.find(
                (item) =>
                  item.id ===
                  targetId
              ) ||
              state.cia_queue.find(
                (item) =>
                  item.name ===
                  clean(
                    payload?.name,
                    120
                  )
              );

            if (!request) {
              return no(
                cb,
                'طلب القبول غير موجود.'
              );
            }

            state.cia_queue =
              state.cia_queue.filter(
                (item) =>
                  item.id !==
                  request.id
              );

            const rejectionMessage = 'تم رفض طلب الانضمام. لأي استفسار، تواصل مع القيادة.';
            const rejectedAccount = request.accountId
              ? state.cia_accounts.find((account) => account.id === request.accountId)
              : null;
            if (rejectedAccount) {
              rejectedAccount.status = 'REJECTED';
              rejectedAccount.rejectionMessage = rejectionMessage;
              rejectedAccount.rejectedAt = now();
            }

            addAuditLog(
              'رفض عضو',
              actor,
              null,
              `تم رفض طلب ${request.name}.`
            );

            saveState();
            emitState();

            const requesterSocketId = pendingRequestSockets.get(request.id);
            pendingRequestSockets.delete(request.id);
            const requesterSocket = requesterSocketId
              ? io.sockets.sockets.get(requesterSocketId)
              : null;
            if (requesterSocket) {
              requesterSocket.emit('join:rejected', {
                ok: false,
                message: rejectionMessage
              });
            }

            return ok(cb, {
              message: rejectionMessage
            });
          }

          /* -------------------------------------------------
             CHANGE RANK
          ------------------------------------------------- */

          if (
            action ===
              'change_rank' ||
            action ===
              'set_rank'
          ) {
            if (!target) {
              return no(
                cb,
                'الشخصية المستهدفة غير موجودة.'
              );
            }
            if (isPrimaryChief(target)) return no(cb, 'لا يمكن تغيير رتبة أو صلاحيات حساب Primary Chief عبر إجراء الإدارة.');

            const desiredRank =
              normalizeRank(
                payload?.rank
              );

            if (
              !canChangeRank(
                actor,
                target,
                desiredRank
              )
            ) {
              return no(
                cb,
                'لا تملك صلاحية تغيير رتبة هذه الشخصية.'
              );
            }

            const oldRank =
              normalizeRank(
                target.rank
              );

            target.rank =
              desiredRank;

            ensureBank(
              target
            );

            target.bank.salary =
              defaultSalaryForRank(
                desiredRank
              );

            addAuditLog(
              'تغيير رتبة',
              actor,
              target,
              `${rankLabel(oldRank)} → ${rankLabel(desiredRank)}`
            );

            saveState();
            await publishNotifications(state.cia_users, {
              type: 'RANK',
              title: 'RANK CHANGE',
              message: `تم تحديث رتبتك: ${rankLabel(oldRank)} ← ${rankLabel(desiredRank)}.`,
              priority: 'HIGH',
              sourceUserId: actor.id,
              targetUserId: target.id,
              relatedId: target.id,
              leadershipOnly: true,
              metadata: { oldRank, newRank: desiredRank }
            });
            emitState();

            return ok(
              cb,
              {
                user:
                  publicUser(
                    target,
                    actor
                  )
              }
            );
          }

          /* -------------------------------------------------
             CHANGE SECRET CODE
          ------------------------------------------------- */

          if (
            action ===
              'change_secret' ||
            action ===
              'change_code' ||
            action ===
              'reset_code'
          ) {
            if (!target) {
              return no(
                cb,
                'الشخصية غير موجودة.'
              );
            }
            if (isPrimaryChief(target)) return no(cb, 'لا يمكن تغيير كود دخول حساب Primary Chief عبر إجراء الإدارة.');

            if (
              !canChangeSecret(
                actor,
                target
              )
            ) {
              return no(
                cb,
                'لا تملك صلاحية تغيير كود هذه الشخصية.'
              );
            }

            const newCode =
              clean(
                payload?.secretCode ||
                payload?.code,
                100
              );

            const codeError =
              validateSecretCode(
                newCode,
                target
              );

            if (codeError) {
              return no(
                cb,
                codeError
              );
            }

            target.secretCode =
              newCode;

            addAuditLog(
              'تغيير كود الدخول',
              actor,
              target,
              'تم تغيير كود الدخول.'
            );

            saveState();
            emitState();

            return ok(
              cb,
              {
                user:
                  publicUser(
                    target,
                    actor
                  ),

                secretCode:
                  newCode
              }
            );
          }

          /* -------------------------------------------------
             SUSPEND
          ------------------------------------------------- */

          if (
            action ===
              'suspend' ||
            action ===
              'ban'
          ) {
            const suspensionReason = clean(payload?.reason, 1000);
            if (!target) {
              return no(
                cb,
                'الشخصية غير موجودة.'
              );
            }
            if (isPrimaryChief(target)) return no(cb, 'لا يمكن إيقاف أو حظر حساب Primary Chief.');
            if (!suspensionReason) {
              return no(cb, 'سبب الفصل إلزامي.');
            }

            if (
              !canManageMember(
                actor,
                target
              )
            ) {
              return no(
                cb,
                'لا تملك صلاحية إيقاف هذه الشخصية.'
              );
            }

            target.suspended =
              true;
            target.suspensionReason =
              suspensionReason;

            target.activeService =
              false;

            target.online =
              false;

            target.radioOnline =
              false;

            const targetSessions =
              sessions.get(
                target.id
              );

            if (
              targetSessions
            ) {
              for (
                const socketId
                of targetSessions
              ) {
                const s =
                  io.sockets.sockets.get(
                    socketId
                  );

                if (s) {
                  s.emit('member:kicked', {
                    message: 'تم فصل الشخصية من الخدمة.',
                    reason: suspensionReason
                  });

                  s.disconnect(
                    true
                  );
                }
              }

              sessions.delete(
                target.id
              );
            }

            addAuditLog(
              'فصل من الخدمة',
              actor,
              target,
              `سبب الفصل: ${suspensionReason}`
            );

            saveState();
            emitState();

            return ok(cb, {
              user:
                publicUser(
                  target,
                  actor
                )
            });
          }

          /* -------------------------------------------------
             UNSUSPEND
          ------------------------------------------------- */

          if (
            action ===
              'unsuspend' ||
            action ===
              'unban'
          ) {
            if (!target) {
              return no(
                cb,
                'الشخصية غير موجودة.'
              );
            }

            if (
              !canManageMember(
                actor,
                target
              )
            ) {
              return no(
                cb,
                'لا تملك صلاحية إعادة تفعيل هذه الشخصية.'
              );
            }

            target.suspended =
              false;

            target.activeService =
              true;

            target.status =
              'في الخدمة';

            addAuditLog(
              'إعادة تفعيل شخصية',
              actor,
              target,
              'تمت إعادة تفعيل الشخصية.'
            );

            saveState();
            emitState();

            return ok(cb, {
              user:
                publicUser(
                  target,
                  actor
                )
            });
          }

          /* -------------------------------------------------
             DELETE USER
          ------------------------------------------------- */

          if (
            action ===
              'delete' ||
            action ===
              'delete_user' ||
            action ===
              'remove'
          ) {
            if (!target) {
              return no(
                cb,
                'الشخصية غير موجودة.'
              );
            }

            if (
              isChief(target)
            ) {
              return no(
                cb,
                'لا يمكن حذف CIA CHIEF.'
              );
            }

            if (
              !canManageMember(
                actor,
                target
              )
            ) {
              return no(
                cb,
                'لا تملك صلاحية حذف هذه الشخصية.'
              );
            }

            const oldName =
              target.name;

            const targetSessions =
              sessions.get(
                target.id
              );

            if (
              targetSessions
            ) {
              for (
                const socketId
                of targetSessions
              ) {
                const s =
                  io.sockets.sockets.get(
                    socketId
                  );

                if (s) {
                  s.emit(
                    'auth:forcedLogout',
                    {
                      reason:
                        'تم حذف الشخصية من النظام.'
                    }
                  );

                  s.disconnect(
                    true
                  );
                }
              }

              sessions.delete(
                target.id
              );
            }

            state.cia_users =
              state.cia_users.filter(
                (u) =>
                  u.id !==
                  target.id
              );

            addAuditLog(
              'حذف شخصية',
              actor,
              target,
              `تم حذف الشخصية ${oldName}.`
            );

            saveState();
            emitState();

            return ok(cb, {
              message:
                'تم حذف الشخصية.'
            });
          }

          /* -------------------------------------------------
             EDIT NAME / HOBBIES
          ------------------------------------------------- */

          if (
            action ===
              'edit_user' ||
            action ===
              'edit_profile'
          ) {
            if (!target) {
              return no(
                cb,
                'الشخصية غير موجودة.'
              );
            }

            if (
              !canManageMember(
                actor,
                target
              )
            ) {
              return no(
                cb,
                'لا تملك صلاحية تعديل هذه الشخصية.'
              );
            }

            if (
              payload?.name !==
              undefined
            ) {
              const newName =
                clean(
                  payload.name,
                  120
                );

              if (
                !newName
              ) {
                return no(
                  cb,
                  'اسم الشخصية لا يمكن أن يكون فارغاً.'
                );
              }

              const duplicate =
                state.cia_users.some(
                  (u) =>
                    u.id !== target.id &&
                    lower(u.name) ===
                      lower(newName)
                );

              if (duplicate) {
                return no(
                  cb,
                  'اسم الشخصية مستخدم بالفعل.'
                );
              }

              target.name =
                newName;
            }

            if (
              payload?.hobbies !==
              undefined
            ) {
              target.hobbies =
                clean(
                  payload.hobbies,
                  1000
                );
            }

            addAuditLog(
              'تعديل شخصية',
              actor,
              target,
              'تم تعديل بيانات الشخصية.'
            );

            saveState();
            emitState();

            return ok(cb, {
              user:
                publicUser(
                  target,
                  actor
                )
            });
          }

          return no(
            cb,
            'إجراء الإدارة غير معروف.'
          );
        } catch (error) {
          return no(
            cb,
            error.message ||
              'حدث خطأ في إجراء الإدارة.'
          );
        }
      }
    );

    /* =====================================================
       SELF / LEADERSHIP MANAGEMENT
    ===================================================== */

    socket.on('admin:updateSelf', (payload, cb) => {
      try {
        const actor = requireSocketUser(socket);
        if (!actor) return no(cb, 'يجب تسجيل الدخول.');

        if (payload?.secretCode !== undefined) {
          const secretCode = clean(payload.secretCode, 100);
          const error = validateSecretCode(secretCode, actor);
          if (error) return no(cb, error);
          actor.secretCode = secretCode;
        }
        if (payload?.publicCode !== undefined) {
          const publicCode = clean(payload.publicCode, 100);
          if (!publicCode || publicCode === 'PENDING') return no(cb, 'الكود العسكري غير صالح.');
          const duplicate = getUserByPublicCode(publicCode);
          if (duplicate && duplicate.id !== actor.id) return no(cb, 'الكود العسكري مستخدم من شخصية أخرى.');
          actor.publicCode = publicCode;
        }

        saveState();
        emitState();
        const result = ok(cb, { user: publicUser(actor, actor) });
        if (payload?.secretCode !== undefined) socket.emit('admin:chief-secret:result', result);
        else socket.emit('admin:member:result', { ...result, action: 'code' });
        return result;
      } catch (error) {
        return no(cb, error.message || 'تعذر تحديث بياناتك.');
      }
    });

    socket.on('admin:updateChiefProfile', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor || !isChief(actor)) return no(cb, 'هذه العملية متاحة لـ CIA CHIEF فقط.');
      actor.hobbies = clean(payload?.hobbies, 1000);
      saveState();
      emitState();
      const result = ok(cb, { user: publicUser(actor, actor) });
      socket.emit('admin:chief-profile:result', result);
      return result;
    });

    socket.on('leader:updateProfile', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor || !isLeadership(actor)) return no(cb, 'تعديل بيانات القيادة متاح للقيادة فقط.');
      const name = clean(payload?.name, 120);
      if (!name) return no(cb, 'اسم القائد لا يمكن أن يكون فارغاً.');
      const duplicate = state.cia_users.find(
        (user) => user.id !== actor.id && lower(user.name) === lower(name)
      );
      if (duplicate) return no(cb, 'اسم الشخصية مستخدم بالفعل.');
      actor.name = name;
      saveState();
      emitState();
      const result = ok(cb, { user: publicUser(actor, actor) });
      socket.emit('leader:profile:result', result);
      return result;
    });

    socket.on('leadership:handover', (payload, cb) => {
      try {
        const actor = requireSocketUser(socket);
        if (!actor || !isChief(actor)) return no(cb, 'تسليم القيادة متاح لـ CIA CHIEF فقط.');
        const targetCode = clean(payload?.targetCode || payload?.publicCode, 100);
        const target = getUserByPublicCode(targetCode);
        if (!target) return no(cb, 'الشخصية المستهدفة غير موجودة.');
        if (target.id === actor.id) return no(cb, 'لا يمكنك تسليم القيادة لنفسك.');
        if (target.suspended || target.serviceApproved === false || target.approved === false || target.identityApprovalPending === true) {
          return no(cb, 'لا يمكن تسليم القيادة لشخصية موقوفة أو لم تعتمد دخول الخدمة بعد.');
        }

        target.rank = 'CIA CHIEF';
        actor.rank = 'SUPREME COMMANDER';
        ensureBank(target);
        ensureBank(actor);
        target.bank.salary = defaultSalaryForRank('CIA CHIEF');
        actor.bank.salary = defaultSalaryForRank('SUPREME COMMANDER');
        addAuditLog('تسليم القيادة', actor, target, `تم نقل منصب CIA CHIEF إلى ${target.name}.`);
        saveState({ primaryChiefHandoverFrom: actor.id });
        emitState();

        const result = ok(cb, {
          previousChief: publicUser(actor, actor),
          newChief: publicUser(target, target)
        });
        socket.emit('leader:handover:result', result);
        return result;
      } catch (error) {
        return no(cb, error.message || 'تعذر تسليم القيادة.');
      }
    });

    /* =====================================================
       CHARACTER MANAGEMENT
    ===================================================== */

    socket.on(
      'character:create',
      (payload, cb) => {
        try {
          const actor =
            requireSocketUser(socket);

          if (!actor) {
            return no(
              cb,
              'يجب تسجيل الدخول.'
            );
          }

          const name =
            clean(
              payload?.name ||
              payload?.characterName,
              120
            );

          const characterType =
            clean(
              payload?.characterType ||
              payload?.type ||
              'main',
              50
            );

          if (!name) {
            return no(
              cb,
              'أدخل اسم الشخصية.'
            );
          }

          if (
            characterType ===
              'main' &&
            characterListForUser(
              actor
            ).some(
              (u) =>
                u.characterType ===
                'main'
            )
          ) {
            return no(
              cb,
              'لديك شخصية أساسية بالفعل.'
            );
          }

          if (
            state.cia_users.some(
              (u) =>
                lower(u.name) ===
                lower(name)
            )
          ) {
            return no(
              cb,
              'اسم الشخصية مستخدم بالفعل.'
            );
          }

          const character =
            normalizeUser({
              id:
                makeId('CHAR'),

              accountId:
                actor.accountId ||
                null,

              characterOwnerId:
                actor.characterOwnerId ||
                actor.id,

              characterType,

              name,

              secretCode:
                makeSecretCode(),

              publicCode:
                '',

              rank:
                'AGENT',

              approved:
                false,

              activeService:
                false,

              serviceApproved:
                false,

              identityApproved:
                false,

              serviceApprovalPending:
                false,

              suspended:
                false,

              online:
                false,

              status:
                'بانتظار اعتماد الشخصية',

              identity:
                null,

              identityRequired:
                true,

              hobbies:
                '',

              bank: {
                balance:
                  0,

                salary:
                  defaultSalaryForRank(
                    'AGENT'
                  ),

                lastSalaryAt:
                  null,

                salaryClaimedToday:
                  false
              }
            });

          state.cia_character_queue.push({
            id:
              makeId('CHARREQ'),

            ownerId:
              actor.id,

            accountId:
              actor.accountId ||
              null,

            characterId:
              character.id,

            name:
              character.name,

            characterType,

            requestedAt:
              now(),

            status:
              'PENDING'
          });

          state.cia_users.push(
            character
          );

          addAuditLog(
            'إنشاء شخصية',
            actor,
            character,
            `تم إنشاء شخصية ${character.name} بانتظار التفعيل.`
          );

          saveState();
          emitState();

          return ok(
            cb,
            {
              user:
                publicUser(
                  character,
                  actor
                ),

              secretCode:
                null,

              publicCode:
                null,

              pending:
                true
            }
          );
        } catch (error) {
          return no(
            cb,
            error.message ||
              'تعذر إنشاء الشخصية.'
          );
        }
      }
    );

    socket.on(
      'character:activate',
      (payload, cb) => {
        try {
          const actor =
            requireSocketUser(socket);

          if (!actor) {
            return no(
              cb,
              'يجب تسجيل الدخول.'
            );
          }

          const characterId =
            clean(
              payload?.characterId ||
              payload?.id,
              100
            );

          const target =
            getUserById(
              characterId
            );

          if (!target) {
            return no(
              cb,
              'الشخصية غير موجودة.'
            );
          }

          const owner =
            target.characterOwnerId ===
              (
                actor.characterOwnerId ||
                actor.id
              ) ||
            target.accountId ===
              actor.accountId;

          if (
            !owner &&
            !isLeadership(actor)
          ) {
            return no(
              cb,
              'لا تملك صلاحية تفعيل هذه الشخصية.'
            );
          }
          if (target.serviceApproved !== true || (!isLeadership(target) && !target.publicCode)) {
            return no(cb, 'اعتماد الشخصية والهوية وطلب دخول الخدمة مع إصدار الكود العسكري مطلوب قبل التفعيل.');
          }

          target.activeService =
            true;

          target.approved =
            true;

          target.suspended =
            false;

          target.status =
            'في الخدمة';

          const request =
            state.cia_character_queue.find(
              (item) =>
                item.characterId ===
                target.id
            );

          if (request) {
            request.status =
              'APPROVED';
          }

          addAuditLog(
            'تفعيل شخصية',
            actor,
            target,
            'تم تفعيل الشخصية.'
          );

          saveState();
          emitState();

          return ok(cb, {
            user:
              publicUser(
                target,
                actor
              )
          });
        } catch (error) {
          return no(
            cb,
            error.message ||
              'تعذر تفعيل الشخصية.'
          );
        }
      }
    );

    socket.on(
      'character:delete',
      (payload, cb) => {
        try {
          const actor =
            requireSocketUser(socket);

          if (!actor) {
            return no(
              cb,
              'يجب تسجيل الدخول.'
            );
          }

          const characterId =
            clean(
              payload?.characterId ||
              payload?.id,
              100
            );

          const target =
            getUserById(
              characterId
            );

          if (!target) {
            return no(
              cb,
              'الشخصية غير موجودة.'
            );
          }

          const owner =
            target.characterOwnerId ===
              (
                actor.characterOwnerId ||
                actor.id
              ) ||
            target.accountId ===
              actor.accountId;

          if (
            !owner &&
            !isLeadership(actor)
          ) {
            return no(
              cb,
              'لا تملك صلاحية حذف هذه الشخصية.'
            );
          }

          if (
            isChief(target)
          ) {
            return no(
              cb,
              'لا يمكن حذف CIA CHIEF.'
            );
          }

          state.cia_users =
            state.cia_users.filter(
              (u) =>
                u.id !==
                target.id
            );

          state.cia_character_queue =
            state.cia_character_queue.filter(
              (item) =>
                item.characterId !==
                target.id
            );

          addAuditLog(
            'حذف شخصية',
            actor,
            target,
            'تم حذف الشخصية.'
          );

          saveState();
          emitState();

          return ok(cb, {
            message:
              'تم حذف الشخصية.'
          });
        } catch (error) {
          return no(
            cb,
            error.message ||
              'تعذر حذف الشخصية.'
          );
        }
      }
    );

    /* =====================================================
       CHARACTER ACCOUNT UI ALIASES
    ===================================================== */

    socket.on('character:list', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول أولاً.');
      const characters = characterListForUser(actor)
        .filter((user) => user.suspended !== true && !user.separatedAt && user.approved !== false && user.serviceApproved !== false && user.securityStatus === 'ACTIVE')
        .map((user) => publicUser(user, actor));
      return ok(cb, {
        owner: { id: actor.characterOwnerId || actor.id, name: actor.name, accountId: actor.accountId || null },
        characters,
        limit: 10
      });
    });

    socket.on('character:request', (payload, cb) => {
      try {
        const actor = requireSocketUser(socket);
        if (!actor) return no(cb, 'يجب تسجيل الدخول أولاً.');
        const name = clean(payload?.requestedName || payload?.name || payload?.characterName, 120);
        if (!name) return no(cb, 'أدخل اسم الشخصية الجديدة.');

        const owned = characterListForUser(actor).filter((user) => user.suspended !== true && !user.separatedAt);
        if (owned.length >= 10) return no(cb, 'وصلت إلى الحد الأقصى للشخصيات في حسابك.');
        if (state.cia_users.some((user) => lower(user.name) === lower(name))) {
          return no(cb, 'اسم الشخصية مستخدم بالفعل.');
        }

        const direct = isLeadership(actor);
        const character = normalizeUser({
          id: makeId('CHAR'),
          accountId: actor.accountId || null,
          characterOwnerId: actor.characterOwnerId || actor.id,
          characterType: 'secondary',
          name,
          secretCode: makeSecretCode(),
          publicCode: direct ? makePublicCode('AGENT') : '',
          rank: 'AGENT',
          approved: direct,
          activeService: direct,
          serviceApproved: direct,
          identityApproved: direct,
          serviceApprovalPending: false,
          suspended: false,
          online: false,
          status: direct ? 'في الخدمة' : 'بانتظار اعتماد الشخصية',
          identity: null,
          identityRequired: true,
          hobbies: '',
          bank: { balance: 0, salary: defaultSalaryForRank('AGENT'), lastSalaryAt: null, salaryClaimedToday: false }
        });
        state.cia_users.push(character);

        let request = null;
        if (!direct) {
          request = {
            id: makeId('CHARREQ'),
            ownerId: actor.id,
            accountId: actor.accountId || null,
            characterId: character.id,
            name: character.name,
            requestedName: character.name,
            characterType: character.characterType,
            requestedAt: now(),
            status: 'PENDING'
          };
          state.cia_character_queue.push(request);
        }

        addAuditLog(
          direct ? 'إنشاء شخصية قيادية' : 'طلب شخصية',
          actor,
          character,
          direct ? `تم إنشاء شخصية ${character.name} مباشرة للقائد.` : `تم تقديم طلب شخصية ${character.name}.`
        );
        saveState();
        emitState();

        const result = ok(cb, {
          direct,
          pending: !direct,
          user: publicUser(character, actor),
          secretCode: direct ? character.secretCode : null,
          publicCode: direct ? character.publicCode : null
        });
        if (direct) socket.emit('character:request:result', result);
        if (!direct) {
          io.emit('character:request:new', {
            ownerId: actor.id,
            ownerName: actor.name,
            requestedName: character.name
          });
        }
        return result;
      } catch (error) {
        return no(cb, error.message || 'تعذر إنشاء الشخصية.');
      }
    });

    socket.on('character:login', (payload, cb) => {
      try {
        const actor = requireSocketUser(socket);
        if (!actor) return no(cb, 'يجب تسجيل الدخول أولاً.');
        const characterId = clean(payload?.characterId || payload?.id, 120);
        const code = clean(payload?.characterCode || payload?.code, 100);
        const target = getUserById(characterId);
        if (!target) return no(cb, 'الشخصية غير موجودة.');

        const sameOwner =
          (target.accountId && actor.accountId && target.accountId === actor.accountId) ||
          target.characterOwnerId === (actor.characterOwnerId || actor.id);
        if (!sameOwner) return no(cb, 'لا تملك صلاحية الدخول إلى هذه الشخصية.');
        if (!target.approved || target.suspended) {
          return no(cb, 'هذه الشخصية لم تعتمد أو تم إيقافها.');
        }
        if (
          code &&
          code !== target.secretCode &&
          code !== target.publicCode
        ) {
          return no(cb, 'كود الشخصية غير صحيح.');
        }

        markLogout(socket);
        markLogin(socket, target);
        const result = ok(cb, {
          user: publicUser(target, target),
          needsIdentity: target.identityRequired !== false && !target.identity
        });
        socket.emit('auth:login:result', result);
        emitState();
        return result;
      } catch (error) {
        return no(cb, error.message || 'تعذر تسجيل الدخول إلى الشخصية.');
      }
    });

    socket.on('character:admin:action', (payload, cb) => {
      try {
        const actor = requireSocketUser(socket);
        if (!actor || !isChief(actor)) return no(cb, 'اعتماد الشخصيات متاح لـ CIA CHIEF فقط.');
        const action = clean(payload?.action, 40).toLowerCase();
        const requestId = clean(payload?.requestId || payload?.id, 120);
        const request = state.cia_character_queue.find((item) => item.id === requestId);
        if (!request) return no(cb, 'طلب الشخصية غير موجود.');
        const target = getUserById(request.characterId);
        if (!target) return no(cb, 'الشخصية المطلوبة غير موجودة.');
        if (isPrimaryChief(target)) return no(cb, 'لا يمكن تعديل حساب Primary Chief عبر إدارة طلبات الشخصيات.');

        if (action === 'reject' || action === 'deny') {
          target.activeService = false;
          target.serviceApproved = false;
          target.identityApproved = false;
          target.serviceApprovalPending = false;
          target.approved = false;
          target.status = 'مرفوضة';
          state.cia_character_queue = state.cia_character_queue.filter((item) => item.id !== request.id);
          saveState();
          emitState();
          const result = ok(cb, { action: 'reject', user: publicUser(target, actor) });
          for (const socketId of sessions.get(request.ownerId) || []) {
            const ownerSocket = io.sockets.sockets.get(socketId);
            if (ownerSocket) ownerSocket.emit('character:rejected', { message: `تم رفض طلب الشخصية ${target.name}.` });
          }
          return result;
        }
        if (action !== 'approve' && action !== 'accept') return no(cb, 'إجراء الشخصية غير معروف.');

        if (!target.secretCode) target.secretCode = makeSecretCode();
        target.publicCode = '';
        target.approved = true;
        target.activeService = false;
        target.serviceApproved = false;
        target.identityApproved = false;
        target.serviceApprovalPending = false;
        target.identityApprovalPending = false;
        target.identityRequired = true;
        target.status = 'بانتظار إكمال الهوية';
        state.cia_character_queue = state.cia_character_queue.filter((item) => item.id !== request.id);
        addAuditLog('اعتماد شخصية', actor, target, `تم اعتماد الشخصية ${target.name}.`);
        saveState();
        emitState();

        const result = ok(cb, {
          action: 'approve',
          user: publicUser(target, actor),
          secretCode: target.secretCode,
          publicCode: null
        });
        for (const socketId of sessions.get(request.ownerId) || []) {
          const ownerSocket = io.sockets.sockets.get(socketId);
          if (ownerSocket) ownerSocket.emit('character:approved', result);
        }
        return result;
      } catch (error) {
        return no(cb, error.message || 'تعذر تنفيذ طلب الشخصية.');
      }
    });

    /* =====================================================
       BANK
    ===================================================== */

    socket.on('bank:setAccount', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const accountBank = ensureBank(actor);
      if (accountBank.militaryCodeLinked === true) {
        return no(cb, 'تم ربط الكود العسكري مسبقاً ولا يمكن إعادة ربطه.');
      }
      const bankCode = clean(payload?.bankCode || payload?.code || '', 100);
      if (bankCode && bankCode !== actor.publicCode) {
        return no(cb, 'كود البنك يجب أن يساوي الكود العسكري للشخصية الحالية.');
      }
      const accountNumber = clean(payload?.accountNumber || payload?.account || '', 60);
      if (accountNumber !== actor.publicCode) {
        return no(cb, 'أدخل كودك العسكري نفسه لربطه بالحساب البنكي.');
      }
      actor.bankAccount = actor.publicCode;
      accountBank.bankCode = actor.publicCode;
      accountBank.militaryCodeLinked = true;
      accountBank.militaryCodeLinkedAt = now();
      saveState();
      emitState();
      const bank = bankView(actor, actor);
      return ok(cb, { bank, self: bank });
    });

    socket.on('bank:setBalance', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const target = getUserById(clean(payload?.memberId || payload?.userId, 120)) ||
        getUserByPublicCode(payload?.publicCode || payload?.code);
      const amount = parseMoney(payload?.amount);
      if (!target) return no(cb, 'الشخصية غير موجودة.');
      if (!Number.isFinite(amount) || amount < 0) return no(cb, 'الرصيد غير صالح.');
      if (target.id !== actor.id && !canManageBank(actor, target)) {
        return no(cb, 'لا تملك صلاحية تعديل هذا الحساب.');
      }
      ensureBank(target);
      target.bank.balance = amount;
      addAuditLog('تعديل رصيد بنكي', actor, target, `تم ضبط الرصيد إلى ${amount}.`);
      saveState();
      await publishNotifications([target], {
        type: 'TRANSACTION',
        title: 'FINANCIAL // BALANCE UPDATE',
        message: 'تم تحديث رصيد حسابك البنكي.',
        priority: 'NOTICE',
        sourceUserId: actor.id,
        targetUserId: target.id,
        relatedId: target.id,
        metadata: { action: 'balance_update', amount }
      });
      emitState();
      const bank = bankView(target, actor);
      return ok(cb, { bank, self: target.id === actor.id ? bank : bankView(actor, actor) });
    });

    socket.on('bank:manage', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const action = clean(payload?.action, 50).toLowerCase();
      const target = getUserByPublicCode(payload?.targetCode || payload?.publicCode || payload?.code);
      if (!target) return no(cb, 'الشخصية غير موجودة.');
      if (target.id !== actor.id && !canManageBank(actor, target)) {
        return no(cb, 'لا تملك صلاحية إدارة هذا الحساب.');
      }
      ensureBank(target);

      if (action === 'freeze' || action === 'unfreeze') {
        target.bank.frozen = action === 'freeze';
      } else if (action === 'stop-account' || action === 'start-account') {
        target.bank.enabled = action === 'start-account';
      } else if (action === 'withdraw' || action === 'deduct') {
        const amount = parseMoney(payload?.amount);
        if (!Number.isFinite(amount) || amount <= 0) return no(cb, 'اكتب مبلغاً صحيحاً.');
        if (target.bank.frozen || target.bank.enabled === false) return no(cb, 'الحساب البنكي مجمد أو موقوف.');
        if (target.bank.balance < amount) return no(cb, 'الرصيد غير كافٍ.');
        target.bank.balance -= amount;
      } else {
        return no(cb, 'إجراء البنك غير معروف.');
      }

      addAuditLog('إدارة حساب بنكي', actor, target, `الإجراء: ${action}.`);
      saveState();
      const isMoneyMovement = ['withdraw', 'deduct'].includes(action);
      const isAccountControl = ['freeze', 'unfreeze', 'stop-account', 'start-account'].includes(action);
      if (isMoneyMovement || isAccountControl) {
        await publishNotifications([target], {
          type: isMoneyMovement ? 'TRANSACTION' : 'FINANCE',
          title: isMoneyMovement ? 'FINANCIAL // WITHDRAWAL' : 'FINANCIAL // ACCOUNT STATUS',
          message: isMoneyMovement
            ? `تم سحب ${Math.floor(Number(payload?.amount) || 0)}$ من حسابك البنكي.`
            : `تم تحديث حالة حسابك البنكي: ${action}.`,
          priority: action === 'freeze' || action === 'stop-account' ? 'HIGH' : 'NOTICE',
          sourceUserId: actor.id,
          targetUserId: target.id,
          relatedId: target.id,
          metadata: { action, amount: isMoneyMovement ? Math.floor(Number(payload?.amount) || 0) : null }
        });
      }
      emitState();
      const bank = bankView(target, actor);
      const result = ok(cb, { bank, self: target.id === actor.id ? bank : bankView(actor, actor) });
      socket.emit('bank:manage:result', result);
      return result;
    });

    socket.on('bank:paySalary', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const target = getUserByPublicCode(payload?.targetCode || payload?.publicCode || payload?.code);
      if (!target) return no(cb, 'الشخصية غير موجودة.');
      if (target.id !== actor.id && !canManageBank(actor, target)) {
        return no(cb, 'لا تملك صلاحية صرف راتب هذه الشخصية.');
      }
      ensureBank(target);
      if (target.id === actor.id && !hasLinkedMilitaryBankCode(target)) {
        return no(cb, 'احفظ كودك العسكري مرة واحدة في البنك قبل تنفيذ العمليات.');
      }
      if (target.bank.enabled === false || target.bank.frozen || target.bank.salaryEnabled === false) {
        return no(cb, 'الحساب أو الراتب موقوف.');
      }
      const amount = Math.max(0, Math.floor(Number(target.bank.salary) || 0));
      target.bank.balance += amount;
      target.bank.lastSalaryAt = now();
      target.bank.salaryClaimedToday = true;
      addAuditLog('صرف راتب يدوي', actor, target, `تم صرف ${amount}.`);
      saveState();
      await publishNotifications([target], {
        type: 'SALARY',
        title: 'FINANCIAL // SALARY DEPOSIT',
        message: `تم إيداع راتبك: ${amount}$`,
        priority: 'NOTICE',
        sourceUserId: actor.id,
        targetUserId: target.id,
        relatedId: target.id,
        metadata: { amount }
      });
      emitState();
      const bank = bankView(target, actor);
      const result = ok(cb, {
        amount,
        bank,
        self: target.id === actor.id ? bank : bankView(actor, actor)
      });
      socket.emit('bank:paySalary:result', result);
      return result;
    });

    socket.on(
      'bank:get',
      (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        const requestedCode =
          clean(
            payload?.code ||
            payload?.publicCode,
            100
          );

        let target =
          requestedCode
            ? getUserByPublicCode(
                requestedCode
              )
            : actor;

        if (!target) {
          target = actor;
        }

        if (
          target.id !== actor.id &&
          !canManageBank(
            actor,
            target
          )
        ) {
          return no(
            cb,
            'لا تملك صلاحية عرض هذا الحساب.'
          );
        }

        ensureBank(target);

        return ok(
          cb,
          {
            bank:
              bankView(
                target,
                actor
              ),

            rankSalaries: Object.fromEntries(
              ['AGENT', 'HIGH COMMANDER', 'SUPREME COMMANDER', 'CIA CHIEF']
                .map((rank) => [rank, defaultSalaryForRank(rank)])
            ),

            users:
              isLeadership(actor) ||
              isHighCommander(actor)
                ? state.cia_users.map(
                    (u) =>
                      bankView(
                        u,
                        actor
                      )
                  )
                : []
          }
        );
      }
    );

    socket.on(
      'bank:claimSalary',
      async (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        if (!hasLinkedMilitaryBankCode(actor)) {
          return no(cb, 'احفظ كودك العسكري مرة واحدة في البنك قبل استلام الراتب.');
        }

        const amount =
          dailySalary(
            actor
          );

        if (
          amount === null
        ) {
          ensureBank(actor);

          if (
            actor.bank.frozen
          ) {
            return no(
              cb,
              'الحساب البنكي مجمد.'
            );
          }

          if (
            actor.bank.salaryEnabled ===
            false
          ) {
            return no(
              cb,
              'الراتب متوقف.'
            );
          }

          return no(
            cb,
            'تم صرف الراتب مسبقاً أو لا يمكن صرفه حالياً.'
          );
        }

        saveState();
        await publishNotifications([actor], {
          type: 'SALARY',
          title: 'FINANCIAL // SALARY DEPOSIT',
          message: `تم إيداع راتبك: ${amount}$`,
          priority: 'NOTICE',
          targetUserId: actor.id,
          relatedId: actor.id,
          metadata: { amount }
        });
        emitState();

        return ok(
          cb,
          {
            amount,

            balance:
              actor.bank.balance,

            bank:
              bankView(
                actor,
                actor
              )
          }
        );
      }
    );

    socket.on(
      'bank:setRankSalary',
      (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        const rank =
          normalizeRank(
            payload?.rank
          );

        const amount =
          parseMoney(
            payload?.salary ??
            payload?.amount
          );

        if (
          !Number.isFinite(
            amount
          ) ||
          amount < 0
        ) {
          return no(
            cb,
            'قيمة الراتب غير صحيحة.'
          );
        }

        if (
          !canSetRankSalary(
            actor,
            rank
          )
        ) {
          return no(
            cb,
            'لا تملك صلاحية تعديل راتب هذه الرتبة.'
          );
        }

        state.settings.rankSalaries[
          rank
        ] =
          Math.floor(
            amount
          );

        for (
          const user
          of state.cia_users
        ) {
          if (
            normalizeRank(
              user.rank
            ) === rank
          ) {
            ensureBank(user);

            user.bank.salary =
              Math.floor(
                amount
              );
          }
        }

        addAuditLog(
          'تعديل راتب رتبة',
          actor,
          null,
          `${rankLabel(rank)} = ${Math.floor(amount)}`
        );

        saveState();
        emitState();

        return ok(
          cb,
          {
            rank,
            salary:
              Math.floor(
                amount
              )
          }
        );
      }
    );

    socket.on(
      'bank:setSalary',
      (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        const target =
          getUserByPublicCode(
            payload?.publicCode ||
            payload?.code
          );

        if (!target) {
          return no(
            cb,
            'الشخصية غير موجودة.'
          );
        }

        const amount =
          parseMoney(
            payload?.salary
          );

        if (
          !Number.isFinite(
            amount
          ) ||
          amount < 0
        ) {
          return no(
            cb,
            'قيمة الراتب غير صحيحة.'
          );
        }

        if (
          !canSetSalary(
            actor,
            target
          )
        ) {
          return no(
            cb,
            'لا تملك صلاحية تعديل راتب هذه الشخصية.'
          );
        }

        ensureBank(target);

        target.bank.salary =
          Math.floor(
            amount
          );

        addAuditLog(
          'تعديل راتب شخصية',
          actor,
          target,
          `تم تحديد راتب هذه الشخصية فقط إلى ${Math.floor(amount)} دون تغيير راتب رتبتها.`
        );

        saveState();
        emitState();

        return ok(
          cb,
          {
            user:
              publicUser(
                target,
                actor
              ),

            salary:
              Math.floor(
                amount
              )
          }
        );
      }
    );

    socket.on(
      'bank:deposit',
      (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        const target =
          getUserByPublicCode(
            payload?.publicCode ||
            payload?.code
          ) || actor;

        const amount =
          parseMoney(
            payload?.amount
          );

        if (
          !Number.isFinite(
            amount
          ) ||
          amount <= 0
        ) {
          return no(
            cb,
            'قيمة الإيداع غير صحيحة.'
          );
        }

        if (
          target.id !== actor.id &&
          !canDepositBank(
            actor,
            target
          )
        ) {
          return no(
            cb,
            'لا تملك صلاحية الإيداع لهذا الحساب.'
          );
        }

        ensureBank(target);
        if (target.id === actor.id && !hasLinkedMilitaryBankCode(target)) {
          return no(cb, 'احفظ كودك العسكري مرة واحدة في البنك قبل تنفيذ العمليات.');
        }

        target.bank.balance +=
          Math.floor(
            amount
          );

        addAuditLog(
          'إيداع بنكي',
          actor,
          target,
          `تم إيداع ${Math.floor(amount)}.`
        );

        saveState();
        emitState();

        return ok(
          cb,
          {
            bank:
              bankView(
                target,
                actor
              )
          }
        );
      }
    );

    socket.on(
      'bank:withdraw',
      (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        const target =
          getUserByPublicCode(
            payload?.publicCode ||
            payload?.code
          ) || actor;

        const amount =
          parseMoney(
            payload?.amount
          );

        if (
          !Number.isFinite(
            amount
          ) ||
          amount <= 0
        ) {
          return no(
            cb,
            'قيمة السحب غير صحيحة.'
          );
        }

        if (
          target.id !== actor.id &&
          !canManageBank(
            actor,
            target
          )
        ) {
          return no(
            cb,
            'لا تملك صلاحية السحب من هذا الحساب.'
          );
        }

        ensureBank(target);

        if (target.id === actor.id && !hasLinkedMilitaryBankCode(target)) {
          return no(cb, 'احفظ كودك العسكري مرة واحدة في البنك قبل تنفيذ العمليات.');
        }

        if (
          target.bank.frozen
        ) {
          return no(
            cb,
            'الحساب البنكي مجمد.'
          );
        }

        const availableBalance = Number(target.bank.balance);
        if (
          !Number.isFinite(availableBalance) ||
          availableBalance < amount
        ) {
          const bank = bankView(target, actor);
          return no(cb, 'الرصيد غير كافٍ.', {
            bank,
            self: target.id === actor.id ? bank : bankView(actor, actor),
            requestedAmount: amount,
            availableBalance
          });
        }

        target.bank.balance = availableBalance - amount;

        addAuditLog(
          'سحب بنكي',
          actor,
          target,
          `تم سحب ${Math.floor(amount)}.`
        );

        saveState();
        emitState();

        return ok(
          cb,
          {
            bank:
              bankView(
                target,
                actor
              )
          }
        );
      }
    );

    socket.on(
      'bank:freeze',
      (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        const target =
          getUserByPublicCode(
            payload?.publicCode ||
            payload?.code
          );

        if (!target) {
          return no(
            cb,
            'الشخصية غير موجودة.'
          );
        }

        if (
          !canManageBank(
            actor,
            target
          )
        ) {
          return no(
            cb,
            'لا تملك صلاحية تجميد هذا الحساب.'
          );
        }

        ensureBank(target);

        target.bank.frozen =
          payload?.frozen !== false;

        addAuditLog(
          target.bank.frozen
            ? 'تجميد حساب بنكي'
            : 'فك تجميد حساب بنكي',
          actor,
          target,
          ''
        );

        saveState();
        emitState();

        return ok(
          cb,
          {
            bank:
              bankView(
                target,
                actor
              )
          }
        );
      }
    );

    socket.on(
      'bank:toggleSalary',
      (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        const target =
          getUserByPublicCode(
            payload?.publicCode ||
            payload?.code
          );

        if (!target) {
          return no(
            cb,
            'الشخصية غير موجودة.'
          );
        }

        if (
          !canManageBank(
            actor,
            target
          )
        ) {
          return no(
            cb,
            'لا تملك صلاحية التحكم براتب هذه الشخصية.'
          );
        }

        ensureBank(target);

        target.bank.salaryEnabled =
          payload?.enabled !== false;

        addAuditLog(
          target.bank.salaryEnabled
            ? 'تفعيل راتب'
            : 'إيقاف راتب',
          actor,
          target,
          ''
        );

        saveState();
        emitState();

        return ok(
          cb,
          {
            bank:
              bankView(
                target,
                actor
              )
          }
        );
      }
    );

    /* =====================================================
       MAP — NORMAL GTA LOCATION
    ===================================================== */

    socket.on(
      'map:setLocation',
      (payload, cb) => {
        try {
          const actor =
            requireAuthenticatedUser(socket);

          if (!actor) {
            return no(
              cb,
              'يجب تسجيل الدخول لتحديد موقعك.'
            );
          }

          const x =
            Number(
              payload?.x
            );

          const y =
            Number(
              payload?.y
            );

          if (
            !Number.isFinite(x) ||
            !Number.isFinite(y)
          ) {
            return no(
              cb,
              'إحداثيات الموقع غير صحيحة.'
            );
          }

          if (
            !state.cia_map_locations ||
            typeof state.cia_map_locations !==
              'object'
          ) {
            state.cia_map_locations = {};
          }

          const code =
            actor.publicCode;

          state.cia_map_locations[
            code
          ] = {
            x,
            y,

            name:
              actor.name,

            rank:
              normalizeRank(
                actor.rank
              ),

            rankLabel:
              rankLabel(
                actor.rank
              ),

            radioChannel:
              actor.radioChannel ||
              'CH-1',

            radioOnline:
              !!actor.radioOnline,

            updatedAt:
              now()
          };

          saveState();

          io.emit(
            'shared:data:update',
            {
              key:
                'cia_map_locations',

              value:
                state.cia_map_locations
            }
          );

          return ok(
            cb,
            {
              location:
                state.cia_map_locations[
                  code
                ],

              locations:
                state.cia_map_locations
            }
          );
        } catch (error) {
          return no(
            cb,
            error.message ||
              'تعذر حفظ موقعك.'
          );
        }
      }
    );

    socket.on(
      'map:removeLocation',
      (payload, cb) => {
        try {
          const actor =
            requireAuthenticatedUser(socket);

          if (!actor) {
            return no(
              cb,
              'يجب تسجيل الدخول.'
            );
          }

          const requestedCode =
            clean(
              payload?.code ||
              payload?.publicCode,
              100
            );

          const targetCode =
            requestedCode ||
            actor.publicCode;

          if (
            targetCode !==
              actor.publicCode &&
            !canRemoveAnyMapLocation(
              actor
            )
          ) {
            return no(
              cb,
              'لا تملك صلاحية إزالة هذا الموقع.'
            );
          }

          const removed = removeMapLocationByCode(
            targetCode
          );

          if (removed) {
            io.emit('map:location:removed', { code: targetCode, byCode: actor.publicCode });
          }

          saveState();

          io.emit(
            'shared:data:update',
            {
              key:
                'cia_map_locations',

              value:
                state.cia_map_locations
            }
          );

          return ok(
            cb,
            {
              removed,
              removedCode:
                removed ? targetCode : null,
              locations:
                state.cia_map_locations
            }
          );
        } catch (error) {
          return no(
            cb,
            error.message ||
              'تعذر إزالة الموقع.'
          );
        }
      }
    );

    socket.on(
      'map:listLocations',
      (payload, cb) => {
        const actor =
            requireAuthenticatedUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        return ok(
          cb,
          {
            locations:
              state.cia_map_locations ||
              {}
          }
        );
      }
    );

    socket.on('morse:translate', async (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      if (!actor) return no(cb, 'سجّل الدخول إلى حسابك أولاً لاستخدام مورس.');
      if (actor.serviceApproved === false) return no(cb, 'اعتماد الهوية من القيادة مطلوب قبل استخدام مورس.');
      const direction = clean(payload?.direction, 20).toLowerCase();
      const source = clean(payload?.text, 500);
      if (!['encode','decode'].includes(direction)) return no(cb, 'اختر اتجاه الترجمة الصحيح.');
      if (!source) return no(cb, 'اكتب النص أو شفرة مورس أولاً.');
      const moderation = await moderateOutgoingText(actor, source, 'MORSE');
      if (moderation) {
        return no(cb, moderation.message || 'تم حظر النص بواسطة مركز الأمن.');
      }

      let translation;
      if (direction === 'encode') {
        const normalized = source.toUpperCase();
        const unsupported = [...normalized].find(character => !/\s/.test(character) && !Object.prototype.hasOwnProperty.call(MORSE_CODES, character));
        if (unsupported) return no(cb, 'اكتب النص باللغة الإنجليزية فقط، مع الأرقام وعلامات الترقيم المدعومة.');
        translation = normalized.trim().split(/\s+/).map(word => [...word].map(character => MORSE_CODES[character]).join(' ')).join(' / ');
      } else {
        if ([...source].some(character => !['.','-','/'].includes(character) && !/\s/.test(character))) {
          return no(cb, 'أدخل شفرة مورس باستخدام النقاط والشرطات والمسافات أو / بين الكلمات.');
        }
        try {
          const words = source.trim().split(/\s*\/\s*|\s{3,}/);
          translation = words.map(word => word.trim().split(/\s+/).map(code => {
            const character = MORSE_CHARACTERS[code];
            if (!character) throw new Error('رمز مورس غير معروف: ' + code);
            return character;
          }).join('')).join(' ');
        } catch (error) {
          return no(cb, error.message || 'تعذر فك شفرة مورس.');
        }
      }

      const log = {
        id: makeId('MORSE'),
        userId: actor.id,
        realName: clean(actor.identity?.fullName || actor.name, 160),
        userName: clean(actor.name, 120),
        publicCode: clean(actor.publicCode, 100),
        rank: normalizeRank(actor.rank),
        rankLabel: rankLabel(actor.rank),
        direction,
        source,
        translation,
        at: now()
      };
      state.cia_morse_logs.unshift(log);
      state.cia_morse_logs = state.cia_morse_logs.slice(0, 500);
      saveState();
      emitState();
      const connectedSockets = io.sockets && io.sockets.sockets;
      const socketList = connectedSockets instanceof Map
        ? connectedSockets.values()
        : Object.values(connectedSockets || {});
      for (const targetSocket of socketList) {
        const recipient = requireAuthenticatedUser(targetSocket);
        if (isMorseSupervisor(recipient)) {
          const visibleLog = morseLogForViewer(log, recipient);
          if (visibleLog) targetSocket.emit('morse:activity', { log: visibleLog });
        }
      }
      return ok(cb, { translation, logId: log.id });
    });

    socket.on('cipher:inbox:list', (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      if (!actor) return no(cb, 'سجّل الدخول إلى حسابك أولاً.');
      if (actor.serviceApproved === false) return no(cb, 'اعتماد الهوية من القيادة مطلوب.');
      if (!isChief(actor)) return no(cb, 'صندوق الرسائل المشفّرة متاح لـ CIA CHIEF فقط.');

      const messages = (state.cia_cipher_inbox || [])
        .map((message) => cipherInboxMessageForViewer(message, actor))
        .filter(Boolean);
      return ok(cb, { messages });
    });

    socket.on('cipher:inbox:send', async (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      if (!actor) return no(cb, 'سجّل الدخول إلى حسابك أولاً لإرسال الرسالة.');
      if (actor.serviceApproved === false) return no(cb, 'اعتماد الهوية من القيادة مطلوب قبل الإرسال.');

      const rawSourceCode = typeof payload?.sourceCode === 'string' ? payload.sourceCode : '';
      const passphrase = typeof payload?.passphrase === 'string' ? payload.passphrase : '';
      const rawTranslation = typeof payload?.translation === 'string' ? payload.translation : '';
      if (!rawSourceCode.trim() || !rawTranslation.trim() || passphrase.length < 8) {
        return no(cb, 'الشفرة وترجمتها ورمزها السري مطلوبة، ويجب أن يتكون الرمز من 8 أحرف على الأقل.');
      }
      if (rawSourceCode.length > 120000 || rawTranslation.length > 20000 || passphrase.length > 1024) {
        return no(cb, 'الشفرة أو الترجمة أو الرمز السري يتجاوز الحد المسموح.');
      }
      const translation = rawTranslation.trim();
      const moderation = await moderateOutgoingText(actor, translation, 'CIPHER');
      if (moderation) return no(cb, moderation.message || 'تم حظر النص بواسطة مركز الأمن.');

      const message = {
        id: makeId('CIPHERMSG'),
        senderId: actor.id,
        senderName: clean(actor.identity?.fullName || actor.name, 160),
        senderUserName: clean(actor.name, 120),
        senderPublicCode: clean(actor.publicCode, 100),
        senderRank: normalizeRank(actor.rank),
        senderRankLabel: rankLabel(actor.rank),
        sourceCode: rawSourceCode.trim(),
        passphrase,
        at: now()
      };
      state.cia_cipher_inbox.unshift(message);
      state.cia_cipher_inbox = state.cia_cipher_inbox.slice(0, 20);
      const auditLog = appendCipherAuditLog(actor, message.sourceCode, translation, 'sent');

      const connectedSockets = io.sockets && io.sockets.sockets;
      const socketList = connectedSockets instanceof Map
        ? connectedSockets.values()
        : Object.values(connectedSockets || {});
      for (const targetSocket of socketList) {
        const recipient = requireAuthenticatedUser(targetSocket);
        if (recipient && recipient.serviceApproved !== false && isChief(recipient)) {
          targetSocket.emit('cipher:inbox:received', {
            message: cipherInboxMessageForViewer(message, recipient)
          });
        }
      }
      return ok(cb, { messageId: message.id, logId: auditLog.id, at: message.at });
    });

    socket.on('cipher:audit:send', async (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      if (!actor) return no(cb, 'سجّل الدخول إلى حسابك أولاً لاستخدام شفرة الاستخبارات.');
      if (actor.serviceApproved === false) return no(cb, 'اعتماد الهوية من القيادة مطلوب قبل تسجيل التشفير.');
      if (payload?.activity !== 'encrypted') return no(cb, 'نوع نشاط الشفرة غير صالح.');

      const rawSourceCode = typeof payload?.sourceCode === 'string' ? payload.sourceCode : '';
      const rawTranslation = typeof payload?.translation === 'string' ? payload.translation : '';
      if (!rawSourceCode.trim() || !rawTranslation.trim()) return no(cb, 'بيانات التشفير غير مكتملة.');
      if (rawSourceCode.length > 100000 || rawTranslation.length > 20000) {
        return no(cb, 'الشفرة أو النص يتجاوز الحد المسموح للسجل.');
      }
      const sourceCode = clean(rawSourceCode, 100000);
      const translation = rawTranslation.trim();
      if (!sourceCode || !translation) return no(cb, 'بيانات التشفير غير مكتملة.');
      const moderation = await moderateOutgoingText(actor, translation, 'CIPHER');
      if (moderation) return no(cb, moderation.message || 'تم حظر النص بواسطة مركز الأمن.');

      const log = appendCipherAuditLog(actor, sourceCode, translation, 'encrypted');
      return ok(cb, { logId: log.id });
    });

    socket.on('cipher:decoded', async (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      if (!actor) return no(cb, 'سجّل الدخول إلى حسابك أولاً لاستخدام شفرة الاستخبارات.');
      if (actor.serviceApproved === false) return no(cb, 'اعتماد الهوية من القيادة مطلوب قبل تسجيل فك الشفرة.');
      const rawSourceCode = typeof payload?.sourceCode === 'string' ? payload.sourceCode : '';
      const rawTranslation = typeof payload?.translation === 'string' ? payload.translation : '';
      if (!rawSourceCode.trim() || !rawTranslation.trim()) return no(cb, 'بيانات فك الشفرة غير مكتملة.');
      if (rawSourceCode.length > 100000 || rawTranslation.length > 20000) return no(cb, 'الشفرة أو النص المفكوك يتجاوز الحد المسموح للسجل.');
      const sourceCode = clean(rawSourceCode, 100000);
      const translation = rawTranslation.trim();
      if (!sourceCode || !translation) return no(cb, 'بيانات فك الشفرة غير مكتملة.');
      const moderation = await moderateOutgoingText(actor, translation, 'CIPHER');
      if (moderation) return no(cb, moderation.message || 'تم حظر النص بواسطة مركز الأمن.');

      const log = appendCipherAuditLog(actor, sourceCode, translation, 'decoded');
      return ok(cb, { logId: log.id });
    });

    /* =====================================================
       RADIO
    ===================================================== */

    socket.on('radio:admin:subscribe', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      if (!isChief(actor)) return no(cb, 'لوحة متابعة الموجات متاحة لـ CIA CHIEF فقط.');
      socket.radioAdminSubscribed = true;
      socket.emit('radio:admin:bans', radioBanList());
      return ok(cb, { channels: radioAdminChannelList() });
    });

    socket.on('radio:admin:unsubscribe', (payload, cb) => {
      socket.radioAdminSubscribed = false;
      return ok(cb);
    });

    socket.on('radio:admin:moderate', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      if (!isChief(actor)) return no(cb, 'الطرد والمنع متاحان لـ CIA CHIEF فقط.');
      const code = clean(payload?.publicCode, 100);
      const action = payload?.action;
      if (!code || !['kick', 'ban', 'unban'].includes(action)) return no(cb, 'طلب غير صالح.');
      if (!Array.isArray(state.cia_radio_bans)) state.cia_radio_bans = [];
      if (action === 'unban') {
        state.cia_radio_bans = state.cia_radio_bans.filter((ban) => ban.publicCode !== code);
      } else {
        const sessions = [...io.sockets.sockets.values()]
          .map((target) => ({ target, user: requireSocketUser(target) }))
          .filter((entry) => entry.user && clean(entry.user.publicCode, 100) === code);
        const user = sessions[0]?.user;
        if (!user) return no(cb, 'العضو غير متصل.');
        if (String(user.id) === String(actor.id) || isChief(user)) return no(cb, 'لا يمكن طرد القائد أو منعه.');
        if (action === 'ban' && !isRadioBanned(user)) {
          state.cia_radio_bans.push({ userId: user.id, publicCode: code, name: clean(user.identity?.fullName || user.name, 160) });
        }
        const message = action === 'ban' ? 'الراديو موقوف عنك حتى يسمح لك القائد.' : 'أخرجك القائد من الموجة.';
        for (const { target } of sessions) {
          if (![...radioChannels.values()].some((members) => members.has(target.id))) continue;
          releaseRadioTransmission(target.id);
          removeRadioMember(target.id, false);
          target.emit('radio:removed', { message });
        }
      }
      saveState();
      emitState();
      emitRadioAdminState();
      return ok(cb);
    });

    socket.on('radio:admin:set-access-mode', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      if (!isChief(actor) && !permissionCenter.granted(actor, 'radio.admin')) return no(cb, 'تعديل صلاحيات الموجات متاح لـ CIA CHIEF فقط.');
      const channel = findCustomRadioChannelById(payload?.channel);
      if (!channel) return no(cb, 'الموجة المخصصة غير موجودة.');
      const accessMode = payload?.mode;
      if (!['open', 'restricted'].includes(accessMode)) return no(cb, 'وضع الوصول غير صالح.');

      channel.accessMode = accessMode;
      saveState();
      if (accessMode === 'restricted') enforceCustomRadioAllowlist(channel);
      else emitRadioAdminState();
      return ok(cb, { channel: channel.id, accessMode: channel.accessMode });
    });

    socket.on('radio:admin:update-allowlist', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      if (!isChief(actor) && !permissionCenter.granted(actor, 'radio.admin')) return no(cb, 'تعديل صلاحيات الموجات متاح لـ CIA CHIEF فقط.');
      const channel = findCustomRadioChannelById(payload?.channel);
      if (!channel) return no(cb, 'الموجة المخصصة غير موجودة.');
      const userId = clean(payload?.userId, 120);
      const target = getUserById(userId);
      if (!target ||
          target.approved === false ||
          target.serviceApproved === false ||
          target.suspended === true ||
          target.securityStatus !== 'ACTIVE') {
        return no(cb, 'العضو غير موجود أو غير مخوّل لدخول الخدمة.');
      }

      if (payload?.action === 'add') {
        if (!channel.allowedUserIds.includes(String(target.id))) {
          channel.allowedUserIds.push(String(target.id));
        }
        channel.accessMode = 'restricted';
      } else if (payload?.action === 'remove') {
        channel.allowedUserIds = channel.allowedUserIds.filter((id) => id !== String(target.id));
      } else {
        return no(cb, 'إجراء قائمة السماح غير صالح.');
      }

      saveState();
      if (channel.accessMode === 'restricted') enforceCustomRadioAllowlist(channel);
      else emitRadioAdminState();
      return ok(cb, {
        channel: channel.id,
        accessMode: channel.accessMode,
        allowedUserIds: channel.allowedUserIds
      });
    });

    socket.on(
      'radio:join',
      (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }
        if (actor.activeService !== true) return no(cb, 'يجب بدء المناوبة قبل تشغيل الراديو.');
        if (isRadioBanned(actor)) return no(cb, 'الراديو موقوف عنك حتى يسمح لك القائد.');

        const requestedChannel = payload && Object.prototype.hasOwnProperty.call(payload, 'channel')
          ? payload.channel
          : (actor.radioChannel || 'CH-1');
        const resolvedChannel = resolveRadioChannel(requestedChannel);
        if (!resolvedChannel) return no(cb, 'أدخل اسم موجة صالحاً (حتى 43 حرفاً، دون محارف تحكم).');
        const channel = resolvedChannel.id;
        if (channel === 'CH-3' && !isLeadership(actor)) {
          return no(cb, 'هذه الموجة مشفّرة ومخصصة للقيادة فقط.');
        }
        if (resolvedChannel.custom && !radioCustomChannelAllows(channel, actor.id)) {
          return no(cb, 'هذه الموجة مقيّدة بالأعضاء المسموح لهم فقط.');
        }

        releaseRadioTransmission(socket.id);
        removeRadioMember(
          socket.id,
          false
        );

        addRadioMember(
          channel,
          socket.id
        );

        socket.radioChannel = channel;
        socket.radioOnline = true;
        actor.radioChannel =
          channel;

        actor.radioOnline =
          true;

        announceActiveRadioTalkers(channel, socket.id);
        saveState();
        emitState();
        emitRadioAdminState();

        return ok(
          cb,
          {
            channel,
            channelLabel: resolvedChannel.label,
            custom: resolvedChannel.custom
          }
        );
      }
    );

    socket.on(
      'radio:leave',
      (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        releaseRadioTransmission(socket.id);
        removeRadioMember(
          socket.id
        );

        actor.radioOnline = hasOtherRadioMemberForUser(actor.id, socket.id);

        saveState();
        emitState();

        return ok(cb, {
          message:
            'تم الخروج من القناة.'
        });
      }
    );

    socket.on(
      'radio:setChannel',
      (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }
        if (actor.activeService !== true) return no(cb, 'يجب بدء المناوبة قبل تغيير قناة الراديو.');
        if (isRadioBanned(actor)) return no(cb, 'الراديو موقوف عنك حتى يسمح لك القائد.');

        const resolvedChannel = resolveRadioChannel(payload?.channel);
        if (!resolvedChannel) return no(cb, 'أدخل اسم موجة صالحاً (حتى 43 حرفاً، دون محارف تحكم).');
        const channel = resolvedChannel.id;
        if (channel === 'CH-3' && !isLeadership(actor)) {
          return no(cb, 'هذه الموجة مشفّرة ومخصصة للقيادة فقط.');
        }
        if (resolvedChannel.custom && !radioCustomChannelAllows(channel, actor.id)) {
          return no(cb, 'هذه الموجة مقيّدة بالأعضاء المسموح لهم فقط.');
        }

        releaseRadioTransmission(socket.id);
        removeRadioMember(
          socket.id,
          false
        );

        addRadioMember(
          channel,
          socket.id
        );

        socket.radioChannel = channel;
        socket.radioOnline = true;
        actor.radioChannel =
          channel;

        actor.radioOnline =
          true;

        announceActiveRadioTalkers(channel, socket.id);
        saveState();
        emitState();
        emitRadioAdminState();

        return ok(
          cb,
          {
            channel,
            channelLabel: resolvedChannel.label,
            custom: resolvedChannel.custom
          }
        );
      }
    );

    socket.on(
      'radio:message',
      (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        const channel =
          clean(
            payload?.channel ||
            actor.radioChannel ||
            'CH-1',
            50
          );

        const message =
          clean(
            payload?.message ||
            payload?.text,
            2000
          );

        if (!message) {
          return no(
            cb,
            'الرسالة فارغة.'
          );
        }

        const packet = {
          id:
            makeId('RADIO'),

          channel,

          fromCode:
            actor.publicCode,

          fromRank:
            rankLabel(
              actor.rank
            ),

          text:
            message,

          at:
            now()
        };

        for (
          const socketId
          of radioTargets(channel)
        ) {
          const targetSocket =
            io.sockets.sockets.get(
              socketId
            );

          if (
            targetSocket
          ) {
            targetSocket.emit(
              'radio:message',
              packet
            );
          }
        }

        return ok(cb, {
          message:
            packet
        });
      }
    );

    /* =====================================================
       SOS — AUTHORIZED LIVE LIST
    ===================================================== */

    socket.on(
      'sos:list',
      (payload, cb) => {
        try {
          const actor = requireSocketUser(socket);
          if (!actor) return no(cb, 'Sign in to view the S.O.S. board.');

          const alerts = (Array.isArray(state.cia_sos) ? state.cia_sos : [])
            .slice(0, 500)
            .map((alert) => {
              const rawLocation = alert && alert.location;
              let location = null;
              if (rawLocation && typeof rawLocation === 'object') {
                const lat = Number(rawLocation.lat);
                const lng = Number(rawLocation.lng);
                location = {
                  lat: Number.isFinite(lat) ? lat : null,
                  lng: Number.isFinite(lng) ? lng : null,
                  label: clean(rawLocation.label || rawLocation.name || '', 500)
                };
              } else if (rawLocation) {
                location = clean(rawLocation, 500);
              }
              const rawCoords = alert?.locationCoords;
              const locationCoords = rawCoords && typeof rawCoords === 'object'
                ? {
                    x: Number.isFinite(Number(rawCoords.x)) ? Number(rawCoords.x) : null,
                    y: Number.isFinite(Number(rawCoords.y)) ? Number(rawCoords.y) : null
                  }
                : null;
              const countValue = alert?.count ?? alert?.crewCount ?? alert?.membersCount;
              const count = countValue === null || countValue === undefined || countValue === ''
                ? null
                : (Number.isFinite(Number(countValue)) ? Math.max(0, Math.floor(Number(countValue))) : null);
              return {
                id: clean(alert?.id, 200),
                fromCode: clean(alert?.fromCode || alert?.userCode, 100),
                fromRank: clean(alert?.fromRank || alert?.rankLabel || alert?.rank, 100),
                location,
                locationCoords,
                count,
                status: clean(alert?.status || alert?.statusCode || 'OPEN', 100),
                note: clean(alert?.note || alert?.text || '', 2000),
                at: clean(alert?.at || alert?.createdAt || '', 80),
                updatedAt: clean(alert?.updatedAt || '', 80)
              };
            });

          return ok(cb, {
            alerts,
            canManage: isChief(actor) || isSenior(actor) || isHighCommander(actor),
            servedAt: now()
          });
        } catch (error) {
          return no(cb, error.message || 'Unable to load the S.O.S. board.');
        }
      }
    );

    /* =====================================================
       SOS — BROADCAST
    ===================================================== */

    socket.on(
      'sos:broadcast',
      async (payload, cb) => {
        try {
          const actor =
            requireSocketUser(socket);

          if (!actor) {
            return no(
              cb,
              'يجب تسجيل الدخول لإرسال S.O.S.'
            );
          }

          const locationRaw =
            payload?.location;

          let location =
            null;

          let locationCoords =
            null;

          if (
            locationRaw &&
            typeof locationRaw ===
              'object'
          ) {
            const lat =
              Number(
                locationRaw.lat
              );

            const lng =
              Number(
                locationRaw.lng
              );

            const x =
              Number(
                locationRaw.x ??
                locationRaw.lng
              );

            const y =
              Number(
                locationRaw.y ??
                locationRaw.lat
              );

            location = {
              lat:
                Number.isFinite(lat)
                  ? lat
                  : null,

              lng:
                Number.isFinite(lng)
                  ? lng
                  : null,

              label:
                clean(
                  locationRaw.label ||
                  locationRaw.name ||
                  '',
                  500
                )
            };

            if (
              Number.isFinite(x) &&
              Number.isFinite(y)
            ) {
              locationCoords = {
                x,
                y
              };
            }
          } else if (
            locationRaw
          ) {
            location = {
              lat: null,
              lng: null,

              label:
                clean(
                  locationRaw,
                  500
                )
            };
          }

          if (
            !locationCoords &&
            payload?.locationCoords &&
            typeof payload.locationCoords ===
              'object'
          ) {
            const x =
              Number(
                payload.locationCoords.x
              );

            const y =
              Number(
                payload.locationCoords.y
              );

            if (
              Number.isFinite(x) &&
              Number.isFinite(y)
            ) {
              locationCoords = {
                x,
                y
              };
            }
          }

          const countCandidates = [
            payload?.count,
            payload?.crewCount,
            payload?.membersCount
          ];

          let count = null;

          for (
            const candidate
            of countCandidates
          ) {
            if (
              candidate ===
              null ||
              candidate ===
              undefined ||
              candidate === ''
            ) {
              continue;
            }

            const parsed =
              Number(
                candidate
              );

            if (
              Number.isFinite(
                parsed
              )
            ) {
              count =
                Math.max(
                  0,
                  Math.floor(
                    parsed
                  )
                );

              break;
            }
          }

          const text =
            clean(
              payload?.text ||
              payload?.message ||
              '',
              4000
            );

          const status =
            clean(
              payload?.status ||
              payload?.dangerStatus ||
              '',
              200
            );

          const note =
            clean(
              payload?.note ||
              payload?.message ||
              '',
              2000
            );

          const alert = {
            id:
              makeId('SOS'),

            fromCode:
              actor.publicCode,

            fromRank:
              normalizeRank(
                actor.rank
              ),

            rankLabel:
              rankLabel(
                actor.rank
              ),

            rank:
              rankLabel(
                actor.rank
              ),

            location,

            locationCoords,

            count,

            crewCount:
              count,

            membersCount:
              count,

            status:
              status ||
              'OPEN',

            note,

            statusCode:
              'OPEN',

            userCode:
              actor.publicCode,

            text,

            createdAt:
              now(),

            at:
              now(),

            senderName:
              actor.name
          };

          state.cia_sos.unshift(
            alert
          );

          state.cia_sos =
            state.cia_sos.slice(
              0,
              500
            );

          addAuditLog(
            'S.O.S',
            actor,
            null,
            `تم إرسال بلاغ استغاثة ${alert.id}.`
          );

          saveState();

          await publishNotifications(state.cia_users, {
            type: 'SOS',
            title: 'CRITICAL — S.O.S RECEIVED',
            message: `${actor.publicCode || 'Agent'} أرسل استغاثة${location?.label ? ` من ${location.label}` : ''}${count !== null ? ` — عدد الأفراد: ${count}` : ''}.`,
            priority: 'CRITICAL',
            sourceUserId: actor.id,
            sourceCode: actor.publicCode,
            sourceNameVisible: true,
            relatedId: alert.id,
            metadata: { location: location?.label || '', count }
          });

          io.emit(
            'sos:alert',
            alert
          );

          emitState();

          return ok(
            cb,
            {
              alert
            }
          );
        } catch (error) {
          return no(
            cb,
            error.message ||
              'تعذر إرسال بلاغ S.O.S.'
          );
        }
      }
    );

    /* =====================================================
       SOS — DELETE
    ===================================================== */

    socket.on('sos:deleteAll', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      if (!(isChief(actor) || isSenior(actor) || isHighCommander(actor))) {
        return no(cb, 'حذف جميع بلاغات الاستغاثة متاح للرتب القيادية فقط.');
      }
      const count = state.cia_sos.length;
      state.cia_sos = [];
      addAuditLog('حذف جميع بلاغات S.O.S', actor, null, `تم حذف ${count} بلاغ.`);
      saveState();
      emitState();
      io.emit('sos:cleared');
      return ok(cb, count);
    });

    socket.on(
      'sos:delete',
      (payload, cb) => {
        try {
          const actor =
            requireSocketUser(socket);

          if (!actor) {
            return no(
              cb,
              'يجب تسجيل الدخول.'
            );
          }

          if (
            !(
              permissionCenter.granted(actor, 'sos.delete') ||
              isChief(actor) ||
              isSenior(actor) ||
              isHighCommander(actor)
            )
          ) {
            return no(
              cb,
              'حذف بلاغات الاستغاثة متاح للقيادة فقط.'
            );
          }

          const id =
            clean(
              payload?.id ||
              payload?.sosId,
              200
            );

          if (!id) {
            return no(
              cb,
              'معرف البلاغ غير موجود.'
            );
          }

          const exists =
            state.cia_sos.some(
              (alert) =>
                String(alert.id) ===
                String(id)
            );

          if (!exists) {
            return no(
              cb,
              'بلاغ الاستغاثة غير موجود.'
            );
          }

          state.cia_sos =
            state.cia_sos.filter(
              (alert) =>
                String(alert.id) !==
                String(id)
            );

          addAuditLog(
            'حذف S.O.S',
            actor,
            null,
            `تم حذف البلاغ ${id}.`
          );

          saveState();

          io.emit(
            'sos:deleted',
            {
              id
            }
          );

          emitState();

          return ok(
            cb,
            {
              id
            }
          );
        } catch (error) {
          return no(
            cb,
            error.message ||
              'تعذر حذف بلاغ الاستغاثة.'
          );
        }
      }
    );

    /* =====================================================
       SOS STATUS
    ===================================================== */

    socket.on(
      'sos:updateStatus',
      (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        const id =
          clean(
            payload?.id ||
            payload?.sosId,
            200
          );

        const alert =
          state.cia_sos.find(
            (item) =>
              String(item.id) ===
              String(id)
          );

        if (!alert) {
          return no(
            cb,
            'بلاغ الاستغاثة غير موجود.'
          );
        }

        if (
          !(
            isChief(actor) ||
            isSenior(actor) ||
            isHighCommander(actor)
          )
        ) {
          return no(
            cb,
            'لا تملك صلاحية تحديث حالة البلاغ.'
          );
        }

        const newStatus =
          clean(
            payload?.status ||
            'OPEN',
            100
          );

        alert.status =
          newStatus;

        alert.statusCode =
          newStatus;

        alert.updatedAt =
          now();

        addAuditLog(
          'تحديث S.O.S',
          actor,
          null,
          `${id} → ${newStatus}`
        );

        saveState();

        io.emit(
          'sos:updated',
          alert
        );

        emitState();

        return ok(
          cb,
          {
            alert
          }
        );
      }
    );

    /* =====================================================
       GLOBAL CHAT
    ===================================================== */

    socket.on(
      'chat:global',
      (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        const text =
          clean(
            payload?.text ||
            payload?.message,
            4000
          );

        if (!text) {
          return no(
            cb,
            'الرسالة فارغة.'
          );
        }

        const message = {
          id:
            makeId('CHAT'),

          fromCode:
            actor.publicCode,

          fromRank:
            rankLabel(
              actor.rank
            ),

          text,

          at:
            now()
        };

        state.cia_chats.global.push(
          message
        );

        state.cia_chats.global =
          state.cia_chats.global.slice(
            -1000
          );

        saveState();

        io.emit(
          'chat:global',
          message
        );

        return ok(
          cb,
          {
            message
          }
        );
      }
    );

    /* =====================================================
       PRIVATE CHAT
    ===================================================== */

    socket.on(
      'chat:private',
      (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        const targetCode =
          clean(
            payload?.targetCode ||
            payload?.toCode,
            100
          );

        const text =
          clean(
            payload?.text ||
            payload?.message,
            4000
          );

        if (
          !targetCode ||
          !text
        ) {
          return no(
            cb,
            'بيانات المحادثة غير مكتملة.'
          );
        }

        const target =
          getUserByPublicCode(
            targetCode
          );

        if (!target) {
          return no(
            cb,
            'المستخدم المستهدف غير موجود.'
          );
        }

        const key =
          chatKey(
            actor.publicCode,
            target.publicCode
          );

        if (
          !state.cia_chats.private[key]
        ) {
          state.cia_chats.private[key] =
            [];
        }

        const message = {
          id:
            makeId('PCHAT'),

          fromCode:
            actor.publicCode,

          toCode:
            target.publicCode,

          fromName:
            isLeadership(actor)
              ? actor.name
              : null,

          text,

          at:
            now()
        };

        state.cia_chats.private[key].push(
          message
        );

        state.cia_chats.private[key] =
          state.cia_chats.private[key].slice(
            -500
          );

        saveState();

        const targetSockets =
          sessions.get(
            target.id
          );

        if (
          targetSockets
        ) {
          for (
            const socketId
            of targetSockets
          ) {
            const targetSocket =
              io.sockets.sockets.get(
                socketId
              );

            if (
              targetSocket
            ) {
              targetSocket.emit(
                'chat:private',
                message
              );
            }
          }
        }

        socket.emit(
          'chat:private',
          message
        );

        return ok(
          cb,
          {
            message
          }
        );
      }
    );

    /* =====================================================
       REPORTS
    ===================================================== */

    socket.on(
      'report:create',
      async (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        const report = {
          id:
            makeId('REPORT'),

          title:
            clean(
              payload?.title ||
              'تقرير CIA',
              200
            ),

          type:
            clean(
              payload?.type ||
              'GENERAL',
              100
            ),

           text:
             clean(
               payload?.text ||
               payload?.body ||
               payload?.description ||
               '',
               10000
             ),

           body:
             clean(
               payload?.body ||
               payload?.text ||
               payload?.description ||
               '',
               10000
             ),

           img:
             clean(
               payload?.img ||
               payload?.image ||
               '',
               8 * 1024 * 1024
             ),

           isSecret:
             payload?.isSecret === true,

          status:
            clean(
              payload?.status ||
              'OPEN',
              100
            ),

          fromCode:
            actor.publicCode,

          fromRank:
            rankLabel(
              actor.rank
            ),

           code:
             actor.publicCode,

           author:
             actor.name,

          createdAt:
            now(),

           date:
             now(),

          immutable:
            true
        };

        if (!report.text) {
          return no(
            cb,
            'التقرير فارغ.'
          );
        }

        state.cia_reports.unshift(
          report
        );

        state.cia_reports =
          state.cia_reports.slice(
            0,
            1000
          );

        addAuditLog(
          'إنشاء تقرير',
          actor,
          null,
          `تم إنشاء التقرير ${report.id}.`
        );

        saveState();

        await publishNotifications(state.cia_users, {
          type: 'REPORT',
          title: 'NEW REPORT',
          message: `تم إنشاء تقرير جديد: ${report.title}`,
          priority: report.isSecret ? 'HIGH' : 'NOTICE',
          sourceUserId: actor.id,
          targetUserId: actor.id,
          sourceNameVisible: true,
          relatedId: report.id,
          isSecret: report.isSecret,
          metadata: { reportType: report.type, status: report.status }
        });

        io.emit(
          'report:new',
          report
        );

        emitState();

        return ok(
          cb,
          {
            report
          }
        );
      }
    );

    socket.on(
      'report:update',
      async (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        const id =
          clean(
            payload?.id,
            200
          );

        const report =
          state.cia_reports.find(
            (r) =>
              String(r.id) ===
              String(id)
          );

        if (!report) {
          return no(
            cb,
            'التقرير غير موجود.'
          );
        }

        if (
          !(
            isLeadership(actor) ||
            permissionCenter.granted(actor, 'reports.update') ||
            report.fromCode ===
              actor.publicCode
          )
        ) {
          return no(
            cb,
            'لا تملك صلاحية تعديل هذا التقرير.'
          );
        }

        if (
          payload?.status !==
          undefined
        ) {
          report.status =
            clean(
              payload.status,
              100
            );
        }

        if (
          payload?.text !==
          undefined
        ) {
          report.text =
            clean(
              payload.text,
              10000
            );
        }

        report.updatedAt =
          now();

        addAuditLog(
          'تحديث تقرير',
          actor,
          null,
          `تم تحديث التقرير ${id}.`
        );

        saveState();

        const reportOwner = getUserByPublicCode(report.fromCode);
        await publishNotifications(state.cia_users, {
          type: 'REPORT',
          title: report.isSecret ? 'CLASSIFIED REPORT UPDATED' : 'REPORT UPDATED',
          message: `تم تحديث التقرير${report.status ? ` — الحالة: ${report.status}` : ''}.`,
          priority: report.isSecret ? 'HIGH' : 'NOTICE',
          sourceUserId: actor.id,
          targetUserId: reportOwner?.id || null,
          relatedId: report.id,
          isSecret: report.isSecret === true,
          metadata: { reportType: report.type, status: report.status }
        });

        io.emit(
          'report:update',
          report
        );

        emitState();

        return ok(
          cb,
          {
            report
          }
        );
      }
    );

    /* =====================================================
       CASES
    ===================================================== */

    socket.on(
      'case:create',
      async (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        if (payload?.finalDecision && !isLeadership(actor)) {
          return no(cb, 'تسجيل القرار النهائي متاح للقيادة فقط.');
        }

        const title =
          clean(
            payload?.title ||
            'CIA CASE',
            200
          );

        const description =
          clean(
            payload?.description ||
            payload?.text ||
            '',
            10000
          );

        const mediaInput = clean(payload?.media, 700);
        let media = '';
        if (mediaInput) {
          try {
            const parsedMedia = new URL(mediaInput);
            if (parsedMedia.protocol !== 'https:') return no(cb, 'رابط ملف القضية يجب أن يستخدم HTTPS.');
            media = parsedMedia.toString();
          } catch (_error) {
            return no(cb, 'رابط ملف القضية غير صالح.');
          }
        }

        const caseNumberPrefix = `CASE-${Date.now()}`;
        let caseNumber = caseNumberPrefix;
        let caseNumberSuffix = 1;
        while ((Array.isArray(state.cia_cases) ? state.cia_cases : []).some((item) => String(item?.caseNumber || '') === caseNumber)) {
          caseNumber = `${caseNumberPrefix}-${caseNumberSuffix}`;
          caseNumberSuffix += 1;
        }

        const caseItem = {
          id:
            makeId('CASE'),

          caseNumber:
            caseNumber,

          title,

          description,
          details: description,
          siad: clean(payload?.siad, 200),
          media,
          author: clean(actor.name, 120),
          code: clean(actor.publicCode, 100),
          date: now(),

          status:
            clean(
              payload?.status ||
              'OPEN',
              100
            ),

          classification:
            clean(
              payload?.classification ||
              'CONFIDENTIAL',
              100
            ),

          finalDecision:
            clean(
              payload?.finalDecision || '',
              2000
            ),

          assignedCode:
            clean(
              payload?.assignedCode ||
              '',
              100
            ),

          createdByCode:
            actor.publicCode,

          createdByName:
            isLeadership(actor)
              ? actor.name
              : '',

          createdAt:
            now(),

          updatedAt:
            now()
        };

        const previousCases = Array.isArray(state.cia_cases) ? state.cia_cases.slice() : [];
        const previousAuditLogs = Array.isArray(state.cia_audit_logs) ? state.cia_audit_logs.slice() : [];
        state.cia_cases.unshift(
          caseItem
        );

        state.cia_cases =
          state.cia_cases.slice(
            0,
            1000
          );

        addAuditLog(
          'فتح قضية',
          actor,
          null,
          `تم فتح القضية ${caseItem.caseNumber}.`
        );

        try {
          await saveState();
        } catch (_error) {
          state.cia_cases = previousCases;
          state.cia_audit_logs = previousAuditLogs;
          return no(cb, 'تعذر حفظ القضية في قاعدة البيانات. لم يتم اعتماد التغيير.');
        }

        await publishNotifications(state.cia_users, {
          type: 'CASE',
          title: 'NEW CASE FILE',
          message: `تم فتح قضية جديدة: ${caseItem.caseNumber} — ${caseItem.title}`,
          priority: 'HIGH',
          sourceUserId: actor.id,
          relatedId: caseItem.id,
          createdByCode: caseItem.createdByCode,
          assignedCode: caseItem.assignedCode,
          metadata: { caseNumber: caseItem.caseNumber, classification: caseItem.classification }
        });

        io.emit(
          'case:new',
          caseItem
        );

        emitState();

        return ok(
          cb,
          {
            case:
              caseItem
          }
        );
      }
    );

    socket.on(
      'case:update',
      async (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            'يجب تسجيل الدخول.'
          );
        }

        const id =
          clean(
            payload?.id,
            200
          );

        const caseItem =
          state.cia_cases.find(
            (c) =>
              String(c.id) ===
              String(id)
          );

        if (!caseItem) {
          return no(
            cb,
            'القضية غير موجودة.'
          );
        }

        if (
          !(
            isLeadership(actor) ||
            (caseItem.createdByCode || caseItem.code) === actor.publicCode
          )
        ) {
          return no(
            cb,
            'لا تملك صلاحية تعديل هذه القضية.'
          );
        }

        if (payload?.finalDecision !== undefined && !isLeadership(actor)) {
          return no(cb, 'تسجيل القرار النهائي متاح للقيادة فقط.');
        }

        const previousCase = JSON.parse(JSON.stringify(caseItem));
        const previousAuditLogs = Array.isArray(state.cia_audit_logs) ? state.cia_audit_logs.slice() : [];
        const changedCaseFields = [];
        if (!caseItem.caseNumber) {
          caseItem.caseNumber = `CASE-${clean(caseItem.id, 100)}`;
          changedCaseFields.push('caseNumber');
        }

        if (
          payload?.title !==
          undefined
        ) {
          if (caseItem.title !== clean(payload.title, 200)) changedCaseFields.push('title');
          caseItem.title =
            clean(
              payload.title,
              200
            );
        }

        if (
          payload?.description !==
          undefined
        ) {
          if (caseItem.description !== clean(payload.description, 10000)) changedCaseFields.push('description');
          caseItem.description =
            clean(
              payload.description,
              10000
            );
          if (Object.prototype.hasOwnProperty.call(caseItem, 'details')) {
            caseItem.details = caseItem.description;
          }
        }

        if (
          payload?.status !==
          undefined
        ) {
          if (caseItem.status !== clean(payload.status, 100)) changedCaseFields.push('status');
          caseItem.status =
            clean(
              payload.status,
              100
            );
        }

        if (
          payload?.classification !==
          undefined
        ) {
          if (caseItem.classification !== clean(payload.classification, 100)) changedCaseFields.push('classification');
          caseItem.classification =
            clean(
              payload.classification,
              100
            );
        }

        if (
          payload?.assignedCode !==
          undefined
        ) {
          if (caseItem.assignedCode !== clean(payload.assignedCode, 100)) changedCaseFields.push('assignedCode');
          caseItem.assignedCode =
            clean(
              payload.assignedCode,
              100
            );
        }

        if (payload?.finalDecision !== undefined) {
          if (caseItem.finalDecision !== clean(payload.finalDecision, 2000)) changedCaseFields.push('finalDecision');
          caseItem.finalDecision =
            clean(
              payload.finalDecision,
              2000
            );
        }

        caseItem.updatedAt =
          now();

        addAuditLog(
          'تحديث قضية',
          actor,
          null,
          `تم تحديث القضية ${caseItem.caseNumber}. الحقول المعدلة: ${changedCaseFields.join('، ') || 'لا تغييرات'}.`
        );

        try {
          await saveState();
        } catch (_error) {
          Object.assign(caseItem, previousCase);
          state.cia_audit_logs = previousAuditLogs;
          return no(cb, 'تعذر حفظ القضية في قاعدة البيانات. لم يتم اعتماد التغيير.');
        }

        await publishNotifications(state.cia_users, {
          type: 'CASE',
          title: 'CASE FILE UPDATED',
          message: `تم تحديث القضية ${caseItem.caseNumber}: ${caseItem.title}`,
          priority: 'HIGH',
          sourceUserId: actor.id,
          relatedId: caseItem.id,
          createdByCode: caseItem.createdByCode,
          assignedCode: caseItem.assignedCode,
          metadata: { caseNumber: caseItem.caseNumber, status: caseItem.status }
        });

        io.emit(
          'case:update',
          caseItem
        );

        emitState();

        return ok(
          cb,
          {
            case:
              caseItem
          }
        );
      }
    );

    /* =====================================================
       OPERATION / MISSIONS
    ===================================================== */

    const personnelStateBackup = (target = null) => ({
      target: target ? clone(target) : null,
      battalions: clone(state.cia_battalions || []),
      ciaOperations: clone(state.cia_operations || []),
      ibpOperations: clone(state.ibp_operations || []),
      deployments: clone(state.ibp_deployments || []),
      cases: clone(state.cia_cases || []),
      mapLocations: clone(state.cia_map_locations),
      auditLogs: clone(state.cia_audit_logs || [])
    });
    const restorePersonnelState = (backup, target = null, createdId = '') => {
      if (target && backup.target) Object.assign(target, backup.target);
      if (createdId) state.cia_users = state.cia_users.filter((user) => String(user.id) !== String(createdId));
      state.cia_battalions = backup.battalions;
      state.cia_operations = backup.ciaOperations;
      state.ibp_operations = backup.ibpOperations;
      state.ibp_deployments = backup.deployments;
      state.cia_cases = backup.cases;
      state.cia_map_locations = backup.mapLocations;
      state.cia_audit_logs = backup.auditLogs;
    };
    const persistPersonnelMutation = async ({ cb, actor, target, backup, action, details, response, createdId = '', battalionsChanged = false }) => {
      try {
        addAuditLog(action, actor, target, details);
        await saveState();
      } catch (error) {
        restorePersonnelState(backup, target, createdId);
        console.error('[IBP] Personnel persistence failed:', error && error.message || error);
        return no(cb, 'تعذر حفظ سجل الفرد في قاعدة البيانات. لم يتم اعتماد التغيير.');
      }
      emitState();
      if (battalionsChanged) emitIBPBattalionState();
      return ok(cb, response);
    };

    socket.on('ibp:directory:list', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول للخدمة أولاً.');
      const records = (Array.isArray(state.cia_users) ? state.cia_users : [])
        .filter((person) => ibpPersonnelInScope(actor, person))
        .map((person) => ibpPersonnelRecordForViewer(person, actor));
      const search = clean(payload?.search, 120).toLocaleLowerCase();
      const people = (search ? records.filter((person) => [
        person.name, person.publicCode, person.rankLabel, person.battalion?.code, person.battalion?.name, person.statusLabel
      ].join(' ').toLocaleLowerCase().includes(search)) : records)
        .sort((a, b) => String(a.publicCode || '').localeCompare(String(b.publicCode || '')));
      const canManageBattalions = canManageIBPBattalions(actor);
      const rankOptions = isChief(actor)
        ? ['AGENT', 'HIGH COMMANDER', 'SUPREME COMMANDER']
        : isSenior(actor) ? ['AGENT', 'HIGH COMMANDER'] : [];
      return ok(cb, {
        people,
        battalions: canManageBattalions
          ? (Array.isArray(state.cia_battalions) ? state.cia_battalions : [])
            .filter((unit) => unit && unit.status !== 'ARCHIVED')
            .map((unit) => ({
              id: clean(unit.id, 120),
              code: clean(unit.code || unit.id, 32),
              name: clean(unit.nameAr || unit.nameEn || unit.name || unit.code, 100)
            }))
          : [],
        rankOptions,
        permissions: {
          canAdd: isLeadership(actor),
          canManageBattalions,
          canViewNames: isChief(actor)
        },
        viewer: {
          publicCode: clean(actor.publicCode, 100),
          name: isChief(actor) ? clean(actor.identity?.fullName || actor.name, 120) : '',
          rankLabel: rankLabel(actor.rank)
        }
      });
    });

    socket.on('ibp:directory:detail', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول للخدمة أولاً.');
      const id = clean(payload?.id, 120);
      const code = clean(payload?.publicCode, 100).toUpperCase();
      const target = (Array.isArray(state.cia_users) ? state.cia_users : []).find((person) =>
        (id && String(person.id) === id) ||
        (code && clean(person.publicCode, 100).toUpperCase() === code)
      );
      if (!target || !ibpPersonnelInScope(actor, target)) return no(cb, 'السجل غير موجود أو لا تملك صلاحية الاطلاع عليه.');
      return ok(cb, { person: ibpPersonnelRecordForViewer(target, actor) });
    });

    socket.on('ibp:directory:save', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول للخدمة أولاً.');
      const mode = clean(payload?.mode, 20).toLowerCase();
      if (mode === 'create') {
        if (!isLeadership(actor)) return no(cb, 'إضافة أفراد جديدة متاحة لـ CIA CHIEF و SUPREME COMMANDER فقط.');
        const rawName = clean(payload?.name, 120);
        if (!rawName) return no(cb, 'أدخل اسم الفرد.');
        if ((state.cia_users || []).some((person) => lower(person.name) === lower(rawName))) return no(cb, 'اسم الحساب مستخدم بالفعل.');
        const createRank = normalizeRank(payload?.rank || 'AGENT');
        const allowedRanks = isChief(actor) ? ['AGENT', 'HIGH COMMANDER', 'SUPREME COMMANDER'] : ['AGENT', 'HIGH COMMANDER'];
        if (!allowedRanks.includes(createRank)) return no(cb, 'لا تملك صلاحية إنشاء فرد بهذه الرتبة.');
        const requestedCode = clean(payload?.publicCode, 100).toUpperCase();
        const publicCode = requestedCode || makePublicCode(createRank);
        if (!/^[A-Z0-9][A-Z0-9_-]{1,39}$/.test(publicCode)) return no(cb, 'الكود العسكري يجب أن يتكون من حرفين أو رقمين على الأقل، ويحتوي أحرفاً أو أرقاماً أو شرطة فقط.');
        if ((state.cia_users || []).some((person) => clean(person.publicCode, 100).toUpperCase() === publicCode)) return no(cb, 'الكود العسكري مستخدم بالفعل.');
        const requestedBattalion = clean(payload?.battalionId, 120);
        if (requestedBattalion && !canManageIBPBattalions(actor)) return no(cb, 'لا تملك صلاحية إسناد الفرد إلى كتيبة.');
        if (requestedBattalion && !(state.cia_battalions || []).some((unit) => String(unit.id) === requestedBattalion && unit.status !== 'ARCHIVED')) {
          return no(cb, 'الكتيبة المحددة غير موجودة أو مؤرشفة.');
        }
        const id = makeId('USER');
        const temporarySecretCode = makeSecretCode();
        const person = normalizeUser({
          id,
          name: rawName,
          rank: createRank,
          publicCode,
          secretCode: temporarySecretCode,
          status: 'بانتظار إكمال الهوية',
          approved: true,
          activeService: false,
          serviceApproved: true,
          serviceApprovalPending: false,
          identityApprovalPending: false,
          identityRequired: true,
          identityApproved: false,
          identity: null,
          suspended: false,
          securityStatus: 'ACTIVE',
          online: false,
          accountId: null,
          characterOwnerId: id,
          characterType: 'main',
          createdAt: now(),
          addedByCode: clean(actor.publicCode, 100)
        });
        const backup = personnelStateBackup();
        state.cia_users.push(person);
        if (requestedBattalion) {
          const assignmentError = updateIBPPersonnelBattalion(person, requestedBattalion);
          if (assignmentError) {
            restorePersonnelState(backup, null, id);
            return no(cb, assignmentError);
          }
        }
        return persistPersonnelMutation({
          cb,
          actor,
          target: person,
          backup,
          action: 'إضافة فرد إلى سجل الأفراد',
          details: `تم إنشاء سجل ${person.publicCode} برتبة ${rankLabel(person.rank)}${requestedBattalion ? ' وإسناده إلى كتيبة.' : '.'}`,
          response: {
            person: ibpPersonnelRecordForViewer(person, actor),
            temporarySecretCode
          },
          createdId: id,
          battalionsChanged: !!requestedBattalion
        });
      }

      const id = clean(payload?.id, 120);
      const target = (state.cia_users || []).find((person) => String(person.id) === id);
      if (!target || !canManageMember(actor, target)) return no(cb, 'لا تملك صلاحية تعديل سجل هذا الفرد.');
      if (isPrimaryChief(target)) return no(cb, 'لا يمكن تعديل سجل Primary Chief عبر إدارة الأفراد.');
      const backup = personnelStateBackup(target);
      const rejectUpdate = (message) => {
        restorePersonnelState(backup, target);
        return no(cb, message);
      };
      const changed = [];
      let battalionsChanged = false;

      if (payload?.name !== undefined) {
        if (!isChief(actor)) return rejectUpdate('تغيير اسم الحساب والاسم المعروض متاح لـ CIA CHIEF فقط.');
        const name = clean(payload.name, 120);
        if (!name) return rejectUpdate('اسم الفرد لا يمكن أن يكون فارغاً.');
        if ((state.cia_users || []).some((person) => person.id !== target.id && lower(person.name) === lower(name))) return rejectUpdate('اسم الحساب مستخدم بالفعل.');
        if (name !== target.name) {
          target.name = name;
          if (target.identity && typeof target.identity === 'object') target.identity.fullName = name;
          changed.push('name');
        }
      }

      if (payload?.rank !== undefined) {
        const rank = normalizeRank(payload.rank);
        if (!canChangeRank(actor, target, rank)) return rejectUpdate('لا تملك صلاحية تعيين هذه الرتبة لهذا الفرد.');
        if (rank !== normalizeRank(target.rank)) {
          target.rank = rank;
          ensureBank(target).salary = defaultSalaryForRank(rank);
          changed.push('rank');
        }
      }

      if (payload?.publicCode !== undefined) {
        if (!canManageMember(actor, target) || target.serviceApproved === false) return rejectUpdate('لا تملك صلاحية تغيير الكود العسكري لهذا الفرد.');
        const publicCode = clean(payload.publicCode, 100).toUpperCase();
        if (!/^[A-Z0-9][A-Z0-9_-]{1,39}$/.test(publicCode)) return rejectUpdate('أدخل كوداً عسكرياً صحيحاً.');
        if ((state.cia_users || []).some((person) => person.id !== target.id && clean(person.publicCode, 100).toUpperCase() === publicCode)) return rejectUpdate('الكود العسكري مستخدم بالفعل.');
        const oldCode = clean(target.publicCode, 100);
        if (publicCode !== oldCode.toUpperCase()) {
          replaceIBPPersonnelCode(oldCode, publicCode);
          target.publicCode = publicCode;
          ensureBank(target);
          changed.push('publicCode');
          battalionsChanged = true;
        }
      }

      if (payload?.battalionId !== undefined) {
        if (!canManageIBPBattalions(actor)) return rejectUpdate('تعديل إسناد الكتائب متاح لـ CIA CHIEF و SUPREME COMMANDER فقط.');
        const requestedBattalion = clean(payload.battalionId, 120);
        const previousBattalionId = ibpPersonnelBattalionFor(target)?.id || '';
        if (requestedBattalion !== previousBattalionId) {
          const assignmentError = updateIBPPersonnelBattalion(target, requestedBattalion);
          if (assignmentError) return rejectUpdate(assignmentError);
          battalionsChanged = true;
          changed.push('battalion');
        }
      }

      if (!changed.length) return no(cb, 'لم يتم إدخال أي تغييرات.');
      target.updatedAt = now();
      return persistPersonnelMutation({
        cb,
        actor,
        target,
        backup,
        action: 'تحديث سجل الأفراد',
        details: `تم تحديث الحقول: ${changed.join(', ')}.`,
        response: { person: ibpPersonnelRecordForViewer(target, actor) },
        battalionsChanged
      });
    });

    socket.on('ibp:user-language:set', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول للخدمة أولاً.');
      const language = payload?.language;
      if (language !== 'ar' && language !== 'en') return no(cb, 'اللغة غير مدعومة.');
      actor.ibpLanguage = language;
      saveState();
      return ok(cb, { language });
    });
    socket.on('ibp:battalions:list', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول للخدمة أولاً.');
      const includeArchived = payload?.includeArchived === true;
      const battalions = (state.cia_battalions || []).filter((item) => includeArchived || item.status !== 'ARCHIVED').map((item) => ibpBattalionForViewer(item, actor)).filter(Boolean);
      const canManage = canManageIBPBattalions(actor);
      const assignablePersonnel = canManage ? state.cia_users.filter((user) => user.publicCode && user.approved !== false && user.suspended !== true && user.serviceApproved !== false).map((user) => {
        const item = { publicCode: user.publicCode, rank: normalizeRank(user.rank), rankLabel: rankLabel(user.rank), online: !!user.online };
        if (isChief(actor)) item.name = user.identity?.fullName || user.name || '';
        return item;
      }) : [];
      return ok(cb, { battalions, assignablePersonnel, canManage, canCreate: canManage, canTransfer: canManage, permissions: { leadership: canManageOperations(actor), admin: canManage } });
    });
    socket.on('ibp:battalion:save', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول للخدمة أولاً.');
      if (!canManageIBPBattalions(actor)) return no(cb, 'إنشاء الكتائب وتعديلها متاح لـ CIA CHIEF و SUPREME COMMANDER فقط.');
      const id = clean(payload?.id, 120);
      const existing = id ? (state.cia_battalions || []).find((item) => String(item.id) === id) : null;
      if (id && !existing) return no(cb, 'الكتيبة المطلوبة غير موجودة.');
      if (existing?.status === 'ARCHIVED') return no(cb, 'السجل المؤرشف للقراءة فقط.');
      const code = clean(payload?.code || existing?.code, 32).toUpperCase().replace(/\s+/g, '-');
      if (!/^[A-Z0-9][A-Z0-9_-]{1,31}$/.test(code)) return no(cb, 'أدخل رمز كتيبة فريداً من حرفين إلى 32 حرفاً أو رقماً.');
      const duplicateCode = (state.cia_battalions || []).find((item) => String(item.id) !== String(existing?.id || '') && String(item.code || '').toUpperCase() === code);
      if (duplicateCode) return no(cb, 'رمز الكتيبة مستخدم بالفعل.');
      const nameAr = clean(payload?.nameAr || existing?.nameAr, 100);
      const nameEn = clean(payload?.nameEn || existing?.nameEn, 100);
      if (!nameAr && !nameEn) return no(cb, 'أدخل اسم الكتيبة بالعربية أو الإنجليزية.');
      const sector = clean(payload?.sector, 100);
      const status = ['ACTIVE','ALERT','STANDBY'].includes(payload?.status) ? payload.status : 'ACTIVE';
      const color = /^#[0-9a-fA-F]{6}$/.test(payload?.color || '') ? payload.color : (existing?.color || '#c7a25a');
      const symbol = clean(payload?.symbol || existing?.symbol || 'UNIT', 16).replace(/[^a-zA-Z0-9 -]/g, '').trim().toUpperCase() || 'UNIT';
      const emblem = clean(payload?.emblem || existing?.emblem || symbol, 32);
      const resolveRole = (value, minRank, label) => {
        const roleCode = clean(value, 100);
        const person = roleCode ? ibpResolveCode(roleCode) : null;
        if (roleCode && (!person || person.approved === false || person.suspended === true || person.serviceApproved === false)) throw new Error('رمز ' + label + ' غير صالح.');
        if (person && rankLevel(person.rank) < minRank) throw new Error('يجب أن يكون ' + label + ' من الرتبة القيادية المطلوبة.');
        return person;
      };
      let commander, deputy, seniorCommander;
      try {
        commander = resolveRole(payload?.commanderCode ?? existing?.commanderCode, 2, 'قائد الكتيبة');
        deputy = resolveRole(payload?.deputyCode ?? existing?.deputyCode, 2, 'نائب قائد الكتيبة');
        seniorCommander = resolveRole(payload?.seniorCommanderCode ?? existing?.seniorCommanderCode, 3, 'القائد الأعلى');
      } catch (error) { return no(cb, error.message); }
      if (commander && deputy && clean(commander.publicCode,100).toUpperCase() === clean(deputy.publicCode,100).toUpperCase()) return no(cb, 'يجب أن يكون القائد والنائب شخصين مختلفين.');
      const requested = Array.isArray(payload?.memberCodes) ? payload.memberCodes.slice(0, 150) : (existing?.memberCodes || []);
      const memberMap = new Map();
      for (const value of requested) {
        const memberCode = clean(value, 100);
        if (!memberCode) continue;
        const person = ibpResolveCode(memberCode);
        if (!person || person.approved === false || person.suspended === true || person.serviceApproved === false) return no(cb, 'تعذر التحقق من أحد أكواد الأفراد المختارين.');
        memberMap.set(clean(person.publicCode, 100).toUpperCase(), person.publicCode);
      }
      for (const person of [commander, deputy]) if (person) memberMap.set(clean(person.publicCode,100).toUpperCase(), person.publicCode);
      const memberCodes = [...memberMap.values()];
      const wanted = new Set(memberCodes.map((memberCode) => clean(memberCode, 100).toUpperCase()));
      const conflict = (state.cia_battalions || []).find((unit) => String(unit.id) !== String(existing?.id || '') && unit.status !== 'ARCHIVED' && [...(Array.isArray(unit.memberCodes) ? unit.memberCodes : []), unit.commanderCode || '', unit.deputyCode || ''].some((memberCode) => wanted.has(clean(memberCode, 100).toUpperCase())));
      if (conflict) return no(cb, 'أحد الأفراد المحددّين معيّن بالفعل ضمن كتيبة أخرى نشطة.');
      const nowValue = now();
      const action = existing ? 'تعديل بيانات كتيبة' : 'إنشاء كتيبة';
      const detail = 'تم حفظ الكتيبة ' + code + ' وربط ' + memberCodes.length + ' من الأفراد.';
      const history = Array.isArray(existing?.history) ? existing.history.slice(-99) : [];
      history.push({ action, actorCode: actor.publicCode || '', at: nowValue, detail });
      const record = {
        ...(existing || {}), id: existing ? existing.id : makeId('BAT'), code, name: nameAr || nameEn, nameAr, nameEn, sector,
        status, color, symbol, emblem, commanderCode: commander ? commander.publicCode : '', deputyCode: deputy ? deputy.publicCode : '',
        seniorCommanderCode: seniorCommander ? seniorCommander.publicCode : '', memberCodes,
        notes: clean(payload?.notes ?? existing?.notes, 1000), mapPosition: existing?.mapPosition || null, history,
        createdAt: existing?.createdAt || nowValue, createdByCode: existing?.createdByCode || actor.publicCode,
        updatedAt: nowValue, updatedByCode: actor.publicCode
      };
      if (!Array.isArray(state.cia_battalions)) state.cia_battalions = [];
      if (existing) state.cia_battalions = state.cia_battalions.map((item) => String(item.id) === String(existing.id) ? record : item);
      else state.cia_battalions.unshift(record);
      addAuditLog(action, actor, null, detail);
      if (state.cia_audit_logs[0]) { state.cia_audit_logs[0].system = 'IBP'; state.cia_audit_logs[0].ibpBattalionId = String(record.id); }
      const persistence = saveState();
      const result = ok(cb, { battalion: ibpBattalionForViewer(record, actor) });
      Promise.resolve(persistence).then(() => emitIBPBattalionState()).catch(() => {});
      return result;
    });

    socket.on(
      'operation:create',
      async (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            socketRequirementMessage(socket)
          );
        }

        if (!canManageOperations(actor)) {
          return no(cb, 'إنشاء المهمات متاح للرتب العليا الثلاث فقط.');
        }

        const requestedCodes = Array.isArray(payload?.memberCodes)
          ? payload.memberCodes
          : [payload?.agentCode || ''];
        const memberCodes = [...new Set(
          requestedCodes.map((code) => clean(code, 100)).filter(Boolean)
        )];
        if (!memberCodes.length || memberCodes.length > 50) {
          return no(cb, 'اختر من فرد واحد إلى 50 فردًا للمهمة.');
        }
        const assignedAgents = memberCodes.map((code) => getUserByPublicCode(code));
        if (assignedAgents.some((member) =>
          !member ||
          member.approved === false ||
          member.suspended
        )) {
          return no(cb, 'تأكد أن جميع الأفراد المختارين معتمدون وغير موقوفين. يمكن إسناد المهمة حتى لمن هو غير متصل بالخدمة.');
        }

        const operation = {
          id:
            makeId('OP'),

          missionNumber:
            clean(
              payload?.missionNumber ||
              `OP-${Date.now()}`,
              100
            ),

          title:
            clean(
              payload?.title ||
              'CIA OPERATION',
              200
            ),

          type:
            clean(
              payload?.type ||
              'GENERAL',
              100
            ),

          risk:
            clean(
              payload?.risk ||
              'MEDIUM',
              100
            ),

          objective:
            clean(
              payload?.objective ||
              '',
              5000
            ),

          status:
            clean(
              payload?.status ||
              'PLANNED',
              100
            ),

          startLocation:
            payload?.startLocation ||
            null,

          endLocation:
            payload?.endLocation ||
            null,

          commanderCode:
            actor.publicCode,

          commanderName:
            actor.name,

          memberCodes:
            assignedAgents.map((member) => member.publicCode),

          notes: [],

          mapMarkers: [],

          mapDrawings: [],

          createdByCode:
            actor.publicCode,

          createdByName:
            isLeadership(actor)
              ? actor.name
              : '',

          createdAt:
            now(),

          updatedAt:
            now()
        };

        state.cia_operations.push(
          operation
        );

        addAuditLog(
          'إنشاء عملية',
          actor,
          null,
          `تم إنشاء العملية ${operation.missionNumber}.`
        );

        saveState();

        await publishNotifications(state.cia_users, {
          type: 'OPERATION',
          title: 'NEW OPERATION ASSIGNMENT',
          message: `تمت إضافتك إلى عملية جديدة: ${operation.missionNumber} — ${operation.title}`,
          priority: operation.risk === 'HIGH' || operation.risk === 'CRITICAL' ? 'HIGH' : 'NOTICE',
          sourceUserId: actor.id,
          relatedId: operation.id,
          memberCodes: operation.memberCodes,
          metadata: { missionNumber: operation.missionNumber, risk: operation.risk }
        });

        emitOperationState();

        return ok(
          cb,
          {
            operation:
              operationSanitize(
                operation,
                actor
              )
          }
        );
      }
    );

    socket.on(
      'operation:list',
      (payload, cb) => {
        const actor =
          requireAuthenticatedUser(socket);

        if (!actor) {
          return no(
            cb,
            socketRequirementMessage(socket)
          );
        }
        if (actor.serviceApproved === false && normalizeRank(actor.rank) !== 'AGENT') {
          return no(cb, 'عرض المهمات متاح للقيادة بعد اعتماد دخول الخدمة.');
        }

        return ok(
          cb,
          {
            operations:
              state.cia_operations
                .map(
                  (op) =>
                    operationSanitize(
                      op,
                      actor
                    )
                )
                .filter(Boolean)
          }
        );
      }
    );

    socket.on('operation:agents', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, socketRequirementMessage(socket));
      if (!canManageOperations(actor)) {
        return no(cb, 'قائمة اختيار أعضاء المهمة متاحة للرتب العليا الثلاث فقط.');
      }
      const members = state.cia_users
        .filter((member) =>
          member.approved !== false &&
          !member.suspended &&
          member.publicCode
        )
        .sort((left, right) =>
          rankLevel(right.rank) - rankLevel(left.rank) ||
          clean(left.publicCode, 100).localeCompare(clean(right.publicCode, 100))
        )
        .map((member) => {
          const safeMember = {
            code: member.publicCode,
            rank: normalizeRank(member.rank),
            rankLabel: rankLabel(member.rank),
            online: !!member.online,
            activeService: member.activeService === true
          };
          if (isChief(actor)) safeMember.name = member.identity?.fullName || member.name;
          return safeMember;
        });
      return ok(cb, { agents: members });
    });

    socket.on(
      'operation:update',
      async (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            socketRequirementMessage(socket)
          );
        }

        if (!canManageOperations(actor)) {
          return no(cb, 'تعديل المهمات متاح للرتب العليا الثلاث فقط.');
        }

        const id =
          clean(
            payload?.id,
            200
          );

        const operation =
          state.cia_operations.find(
            (op) =>
              String(op.id) ===
              String(id)
          );

        if (!operation) {
          return no(
            cb,
            'العملية غير موجودة.'
          );
        }

        if (!canAnnotateOperation(actor, operation)) {
          return no(cb, 'التحديثات الميدانية متاحة لمنشئ المهمة والقيادة والمشارك المحدد فقط.');
        }

        const previousMemberCodes = Array.isArray(operation.memberCodes) ? [...operation.memberCodes] : [];
        let selectedAgents = null;
        if (Array.isArray(payload?.memberCodes)) {
          const selectedCodes = [...new Set(
            payload.memberCodes.map((code) => clean(code, 100)).filter(Boolean)
          )];
          if (!selectedCodes.length || selectedCodes.length > 50) {
            return no(cb, 'اختر من فرد واحد إلى 50 فردًا للمهمة.');
          }
          selectedAgents = selectedCodes.map((code) => getUserByPublicCode(code));
          if (selectedAgents.some((member) =>
            !member ||
            member.approved === false ||
            member.suspended
          )) {
            return no(cb, 'تأكد أن الأكواد المختارة تخص أفرادًا معتمدين وغير موقوفين.');
          }
        }

        if (selectedAgents) {
          operation.memberCodes = selectedAgents.map((member) => member.publicCode);
        }

        const previousStatus = operation.status;
        const fields = [
          'missionNumber',
          'title',
          'type',
          'risk',
          'objective',
          'status',
          'commanderCode'
        ];

        for (
          const field
          of fields
        ) {
          if (
            payload?.[field] !==
            undefined
          ) {
            operation[field] =
              clean(
                payload[field],
                field ===
                  'objective'
                  ? 5000
                  : 500
              );
          }
        }

        addOperationStatusHistory(operation, actor, previousStatus);

        if (
          payload?.startLocation !==
          undefined
        ) {
          operation.startLocation =
            payload.startLocation;
        }

        if (
          payload?.endLocation !==
          undefined
        ) {
          operation.endLocation =
            payload.endLocation;
        }

        operation.updatedAt =
          now();

        addAuditLog(
          'تحديث عملية',
          actor,
          null,
          `تم تحديث العملية ${operation.missionNumber}.`
        );

        saveState();

        await publishNotifications(state.cia_users, {
          type: 'OPERATION',
          title: 'OPERATION UPDATED',
          message: `تم تحديث العملية ${operation.missionNumber} — ${operation.title}.`,
          priority: operation.risk === 'HIGH' || operation.risk === 'CRITICAL' ? 'HIGH' : 'NOTICE',
          sourceUserId: actor.id,
          relatedId: operation.id,
          memberCodes: [...new Set([...previousMemberCodes, ...(operation.memberCodes || [])])],
          metadata: { missionNumber: operation.missionNumber, risk: operation.risk, status: operation.status }
        });

        emitOperationState();

        return ok(
          cb,
          {
            operation:
              operationSanitize(
                operation,
                actor
              )
          }
        );
      }
    );

    socket.on(
      'operation:addNote',
      async (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            socketRequirementMessage(socket)
          );
        }

        const id =
          clean(
            payload?.id,
            200
          );

        const operation =
          state.cia_operations.find(
            (op) =>
              String(op.id) ===
              String(id)
          );

        if (!operation) {
          return no(
            cb,
            'العملية غير موجودة.'
          );
        }

        if (!canAnnotateOperation(actor, operation)) {
          return no(cb, 'التحديثات الميدانية متاحة لمنشئ المهمة والقيادة والمشارك المحدد فقط.');
        }

        const text =
          clean(
            payload?.text ||
            payload?.note,
            3000
          );

        if (!text) {
          return no(
            cb,
            'الملاحظة فارغة.'
          );
        }

        operation.notes =
          Array.isArray(
            operation.notes
          )
            ? operation.notes
            : [];

        operation.notes.push({
          at:
            now(),

          authorCode:
            actor.publicCode,

          authorName:
            isChief(actor)
              ? actor.name
              : '',

          text
        });

        operation.notes =
          operation.notes.slice(
            -200
          );

        operation.updatedAt =
          now();

        saveState();

        await publishNotifications(state.cia_users, {
          type: 'OPERATION',
          title: 'FIELD UPDATE // OPERATION NOTE',
          message: `أُضيف تحديث ميداني إلى العملية ${operation.missionNumber}.`,
          priority: operation.risk === 'HIGH' || operation.risk === 'CRITICAL' ? 'HIGH' : 'NOTICE',
          sourceUserId: actor.id,
          relatedId: operation.id,
          memberCodes: operation.memberCodes,
          metadata: { missionNumber: operation.missionNumber, risk: operation.risk }
        });

        emitOperationState();

        return ok(
          cb,
          {
            operation:
              operationSanitize(
                operation,
                actor
              )
          }
        );
      }
    );

    socket.on(
      'operation:delete',
      (payload, cb) => {
        const actor =
          requireSocketUser(socket);

        if (!actor) {
          return no(
            cb,
            socketRequirementMessage(socket)
          );
        }

        if (
          !isChief(actor) && !permissionCenter.granted(actor, 'operations.delete')
        ) {
          return no(
            cb,
            'حذف العمليات متاح لـ CIA CHIEF فقط.'
          );
        }

        const id =
          clean(
            payload?.id,
            200
          );

        const exists =
          state.cia_operations.some(
            (op) =>
              String(op.id) ===
              String(id)
          );

        if (!exists) {
          return no(
            cb,
            'العملية غير موجودة.'
          );
        }

        state.cia_operations =
          state.cia_operations.filter(
            (op) =>
              String(op.id) !==
              String(id)
          );

        addAuditLog(
          'حذف عملية',
          actor,
          null,
          `تم حذف العملية ${id}.`
        );

        saveState();

        emitOperationState();

        return ok(
          cb,
          {
            id
          }
        );
      }
    );

    socket.on('operation:addMarker', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يلزم تسجيل الدخول للخدمة أولاً.');
      const id = clean(payload?.id || payload?.operationId, 200);
      const operation = state.cia_operations.find((item) => String(item.id) === String(id));
      if (!operation) return no(cb, 'المهمة غير موجودة.');
      if (!canManageOperations(actor)) {
        return no(cb, 'مراجعة خريطة المهمة متاحة للرتب العليا الثلاث فقط.');
      }
      const point = missionPoint(payload?.point || payload);
      if (!point) return no(cb, 'موقع العلامة غير صحيح.');
      const marker = {
        id: makeId('OPMARK'),
        ...point,
        label: clean(payload?.label || 'علامة ميدانية', 180),
        kind: ['criminal', 'people'].includes(payload?.kind) ? payload.kind : 'point',
        count: Number.isInteger(Number(payload?.count)) && Number(payload?.count) >= 1 && Number(payload?.count) <= 1000
          ? Number(payload.count)
          : null,
        color: missionMapColor(payload?.color),
        authorCode: actor.publicCode,
        at: now()
      };
      operation.mapMarkers = Array.isArray(operation.mapMarkers) ? operation.mapMarkers : [];
      operation.mapMarkers.push(marker);
      operation.mapMarkers = operation.mapMarkers.slice(-200);
      operation.updatedAt = now();
      saveState();
      emitOperationState();
      return ok(cb, { marker, operation: operationSanitize(operation, actor) });
    });

    socket.on('operation:addDrawing', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يلزم تسجيل الدخول للخدمة أولاً.');
      const id = clean(payload?.id || payload?.operationId, 200);
      const operation = state.cia_operations.find((item) => String(item.id) === String(id));
      if (!operation) return no(cb, 'المهمة غير موجودة.');
      if (!canManageOperations(actor)) {
        return no(cb, 'مراجعة خريطة المهمة متاحة للرتب العليا الثلاث فقط.');
      }
      const points = Array.isArray(payload?.points)
        ? payload.points.map(missionPoint).filter(Boolean).slice(0, 500)
        : [];
      if (points.length < 2) return no(cb, 'الرسم يحتاج نقطتين على الأقل.');
      const shape = MISSION_DRAWING_SHAPES.has(payload?.shape) ? payload.shape : 'freehand';
      const drawing = {
        id: makeId('OPDRAW'),
        points,
        shape,
        color: missionMapColor(payload?.color),
        authorCode: actor.publicCode,
        at: now()
      };
      operation.mapDrawings = Array.isArray(operation.mapDrawings) ? operation.mapDrawings : [];
      operation.mapDrawings.push(drawing);
      operation.mapDrawings = operation.mapDrawings.slice(-100);
      operation.updatedAt = now();
      saveState();
      emitOperationState();
      return ok(cb, { drawing, operation: operationSanitize(operation, actor) });
    });

    /* =====================================================
       CLIENT COMPATIBILITY EVENTS
    ===================================================== */

    socket.on('admin:updateMember', (payload, cb) => {
      try {
        const actor = requireSocketUser(socket);
        if (!actor) return no(cb, 'يجب تسجيل الدخول.');
        const target = getUserById(clean(payload?.memberId || payload?.userId, 120));
        if (!target) return no(cb, 'الشخصية غير موجودة.');
        if (!canManageMember(actor, target) && !delegatedOn(actor, target, 'members.edit')) return no(cb, 'لا تملك صلاحية تعديل هذه الشخصية.');
        if (isPrimaryChief(target) && (payload?.rank !== undefined || payload?.secretCode !== undefined || payload?.publicCode !== undefined)) {
          return no(cb, 'لا يمكن تغيير رتبة أو أكواد حساب Primary Chief.');
        }

        let action = 'code';
        if (payload?.rank !== undefined) {
          const rank = normalizeRank(payload.rank);
          if (!canChangeRank(actor, target, rank) && !(delegatedOn(actor, target, 'members.rank') && rank !== 'CIA CHIEF' && rankLevel(rank) <= rankLevel(actor.rank))) return no(cb, 'لا تملك صلاحية تغيير رتبة هذه الشخصية.');
          target.rank = rank;
          ensureBank(target).salary = defaultSalaryForRank(rank);
          action = 'rank';
        }
        if (payload?.secretCode !== undefined) {
          const secretCode = clean(payload.secretCode, 100);
          const error = validateSecretCode(secretCode, target);
          if (error || !canChangeSecret(actor, target)) return no(cb, error || 'لا تملك صلاحية تغيير كود هذه الشخصية.');
          target.secretCode = secretCode;
          action = 'code';
        }
        if (payload?.publicCode !== undefined) {
          const publicCode = clean(payload.publicCode, 100);
          const duplicate = getUserByPublicCode(publicCode);
          if (!publicCode || publicCode === 'PENDING' || (duplicate && duplicate.id !== target.id)) {
            return no(cb, 'الكود العسكري غير صالح أو مستخدم.');
          }
          if (!canManageMember(actor, target) && !delegatedOn(actor, target, 'members.edit')) return no(cb, 'لا تملك صلاحية تغيير الكود العسكري.');
          if (target.serviceApproved !== true) return no(cb, 'لا يمكن إصدار أو تغيير الكود العسكري قبل موافقة دخول الخدمة.');
          target.publicCode = publicCode;
          action = 'code';
        }
        saveState();
        emitState();
        const result = ok(cb, { action, user: publicUser(target, actor) });
        socket.emit('admin:member:result', result);
        return result;
      } catch (error) {
        return no(cb, error.message || 'تعذر تعديل الشخصية.');
      }
    });

    socket.on('admin:reactivateMember', async (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      const target = getUserById(clean(payload?.memberId || payload?.userId, 120));
      if (!actor || !target) return no(cb, 'الشخصية غير موجودة.');
      if (!canRestoreSecurityMember(actor) && !delegatedOn(actor, target, 'members.reactivate')) {
        const incident = recordSecurityEvent({
          actor,
          target: actor,
          action: 'UNAUTHORIZED_RESTORE_ATTEMPT',
          type: 'ACCESS_CONTROL',
          level: 3,
          reason: 'ONLY_CIA_CHIEF_CAN_RESTORE_MEMBERS',
          status: 'BLOCKED'
        });
        await notifySecurityLeadership(incident);
        return no(cb, 'لا تملك صلاحية إعادة هذه الشخصية للخدمة.');
      }
      if (target.id === actor.id) return no(cb, 'لا يمكن استعادة حسابك بهذه العملية.');
      if (target.securityStatus === 'ACTIVE' && !target.suspended) {
        return no(cb, 'الحساب غير موقوف أو مقيّد أمنيًا.');
      }
      target.securityStatus = 'ACTIVE';
      target.activeService = false;
      target.suspended = false;
      target.suspensionReason = '';
      resetProfanityStrikes(target);
      target.status = 'خارج الخدمة';
      const incident = recordSecurityEvent({
        actor,
        target,
        action: 'MEMBER_RESTORED',
        type: 'MANUAL_REVIEW',
        level: 1,
        reason: 'RESTORED_BY_CIA_CHIEF',
        status: 'RESTORED'
      });
      await notifySecurityLeadership(incident);
      saveState();
      emitState();
      const result = ok(cb, { action: 'reactivate', user: publicUser(target, actor) });
      socket.emit('admin:member:result', result);
      return result;
    });

    socket.on('admin:kickMember', async (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      const target = getUserById(clean(payload?.memberId || payload?.userId, 120));
      const reason = redactSecurityReason(payload?.reason);
      if (!actor) return no(cb, 'يجب تسجيل الدخول إلى الحساب أولاً.');
      if (!target) return no(cb, 'الشخصية غير موجودة.');
      if (isPrimaryChief(target)) return no(cb, 'لا يمكن فصل أو حظر حساب Primary Chief.');
      if (!canManageMember(actor, target) && !delegatedOn(actor, target, 'members.kick')) return no(cb, 'لا تملك صلاحية فصل هذه الشخصية.');
      if (!reason) return no(cb, 'سبب الفصل إلزامي.');
      target.activeService = false;
      target.suspended = true;
      target.securityStatus = 'SUSPENDED';
      target.suspensionReason = reason;
      target.online = false;
      target.status = 'مفصول';
      for (const socketId of sessions.get(target.id) || []) {
        const targetSocket = io.sockets.sockets.get(socketId);
        if (targetSocket) {
          targetSocket.emit('member:kicked', { message: 'تم فصل الشخصية من الخدمة.', reason });
        }
      }
      addAuditLog('فصل من الخدمة', actor, target, `سبب الفصل: ${redactSecurityReason(reason)}`);
      const incident = recordSecurityEvent({
        actor,
        target,
        action: 'MEMBER_SUSPENDED',
        type: 'ADMINISTRATIVE_SUSPENSION',
        level: 2,
        reason,
        status: 'SUSPENDED'
      });
      await notifySecurityLeadership(incident);
      saveState();
      emitState();
      const result = ok(cb, { action: 'kick', user: publicUser(target, actor) });
      socket.emit('admin:member:result', result);
      return result;
    });

    socket.on('admin:kickUser', async (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      const target = getUserById(clean(payload?.userId || payload?.memberId, 120));
      const reason = redactSecurityReason(payload?.reason);
      if (!actor) return no(cb, 'يجب تسجيل الدخول إلى الحساب أولاً.');
      if (!target) return no(cb, 'الشخصية غير موجودة.');
      if (isPrimaryChief(target)) return no(cb, 'لا يمكن فصل أو حظر حساب Primary Chief.');
      if (!canManageMember(actor, target) && !delegatedOn(actor, target, 'members.kick')) return no(cb, 'لا تملك صلاحية فصل هذه الشخصية.');
      if (!reason) return no(cb, 'سبب الفصل إلزامي.');
      target.activeService = false;
      target.suspended = true;
      target.securityStatus = 'SUSPENDED';
      target.suspensionReason = reason;
      target.online = false;
      target.status = 'مفصول';
      for (const socketId of sessions.get(target.id) || []) {
        const targetSocket = io.sockets.sockets.get(socketId);
        if (targetSocket) {
          targetSocket.emit('member:kicked', { message: 'تم فصل الشخصية من الخدمة.', reason });
        }
      }
      addAuditLog('فصل من الخدمة', actor, target, `سبب الفصل: ${redactSecurityReason(reason)}`);
      const incident = recordSecurityEvent({
        actor,
        target,
        action: 'MEMBER_SUSPENDED',
        type: 'ADMINISTRATIVE_SUSPENSION',
        level: 2,
        reason,
        status: 'SUSPENDED'
      });
      await notifySecurityLeadership(incident);
      saveState();
      emitState();
      return ok(cb, { action: 'kick', user: publicUser(target, actor) });
    });
    socket.on('admin:deleteDismissedMember', async (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول إلى الحساب أولاً.');
      const targetId = clean(payload?.memberId || payload?.userId, 120);
      const target = targetId ? getUserById(targetId) : null;
      if (!canPermanentlyDeleteMember(actor)) {
        addAuditLog('محاولة حذف نهائي مرفوضة', actor, target, 'صلاحية الحذف النهائي لـ CIA CHIEF فقط.');
        saveState();
        return no(cb, 'لا تملك صلاحية الحذف النهائي للأعضاء المفصولين.');
      }
      if (payload?.confirmed !== true) return no(cb, 'يجب تأكيد الحذف النهائي أولاً.');
      if (!target) return no(cb, 'الشخصية غير موجودة.');
      if (target.id === actor.id) return no(cb, 'لا يمكن حذف حسابك بهذه العملية.');
      if (isPrimaryChief(target) || normalizeRank(target.rank) === 'CIA CHIEF') {
        return no(cb, 'لا يمكن حذف حساب CIA CHIEF.');
      }
      if (!isDismissedMember(target)) {
        return no(cb, 'لا يمكن حذف عضو نشط. الحذف النهائي متاح للأعضاء المفصولين فقط.');
      }

      const users = Array.isArray(state.cia_users) ? state.cia_users : [];
      const index = users.findIndex((user) => user.id === target.id);
      if (index === -1) return no(cb, 'الشخصية غير موجودة.');
      const removed = users[index];
      const removedSnapshot = { id: removed.id, name: removed.name, publicCode: removed.publicCode };
      const previousAuditLogs = [...(state.cia_audit_logs || [])];

      users.splice(index, 1);
      try {
        addAuditLog('حذف نهائي لعضو مفصول', actor, removedSnapshot,
          'تم حذف سجل العضو المفصول نهائيًا من قاعدة البيانات مع الإبقاء على بقية السجلات.');
        await saveState();
        if (stateStore) await stateStore.flush();
      } catch (error) {
        users.splice(index, 0, removed);
        state.cia_audit_logs = previousAuditLogs;
        console.error('[BLACK RIDGE] Permanent member deletion failed to persist:', error && error.message || error);
        return no(cb, 'تعذر حفظ الحذف في قاعدة البيانات. لم يتم حذف العضو.');
      }

      for (const socketId of [...(sessions.get(removed.id) || [])]) {
        const targetSocket = io.sockets.sockets.get(socketId);
        if (targetSocket) targetSocket.disconnect(true);
      }
      sessions.delete(removed.id);
      emitState();
      const result = ok(cb, { action: 'delete', memberId: removed.id });
      socket.emit('admin:member:result', result);
      return result;
    });
    
    socket.on('radio:text', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const channel = clean(payload?.channel || actor.radioChannel || 'CH-1', 50);
      if (!radioSocketIsEligible(socket.id, channel)) return no(cb, 'يجب الانضمام إلى القناة المحددة قبل الإرسال.');
      const text = clean(payload?.text || payload?.message, 2000);
      if (!text) return no(cb, 'الرسالة فارغة.');
      const moderation = await moderateOutgoingText(actor, text, 'RADIO');
      if (moderation) {
        return no(cb, moderation.message || 'تم حظر الرسالة بواسطة مركز الأمن.');
      }
      const packet = {
        id: makeId('RADIO'),
        channel,
        userCode: actor.publicCode,
        fromCode: actor.publicCode,
        fromRank: rankLabel(actor.rank),
        text,
        at: now()
      };
      emitRadioToChannel(channel, 'radio:text', packet);
      return ok(cb, { message: packet });
    });

    socket.on('radio:code', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const channel = clean(payload?.channel || actor.radioChannel || 'CH-1', 50);
      if (!radioSocketIsEligible(socket.id, channel)) return no(cb, 'يجب الانضمام إلى القناة المحددة قبل الإرسال.');
      const packet = {
        channel,
        userCode: actor.publicCode,
        userName: actor.name,
        code: clean(payload?.code, 50),
        meaning: clean(payload?.meaning, 200)
      };
      if (!packet.code) return no(cb, 'كود الراديو غير موجود.');
      const moderation = await moderateOutgoingText(actor, `${packet.code} ${packet.meaning}`, 'RADIO_CODE');
      if (moderation) {
        return no(cb, moderation.message || 'تم حظر كود الراديو بواسطة مركز الأمن.');
      }
      emitRadioToChannel(channel, 'radio:code', packet);
      return ok(cb, { message: packet });
    });

    socket.on('radio:ptt:start', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const channel = clean(payload?.channel || actor.radioChannel || 'CH-1', 50);
      if (actor.activeService !== true) {
        return no(cb, 'يجب بدء المناوبة قبل إرسال الصوت عبر زر PTT.');
      }
      if (!radioSocketIsEligible(socket.id, channel)) {
        return no(cb, 'الراديو غير منضم إلى القناة المحددة. أعد تشغيل الراديو ثم حاول مجدداً.');
      }
      const talkers = getRadioTalkers(channel, true);
      if (!talkers.has(socket.id)) {
        talkers.set(socket.id, {
          socketId: socket.id,
          userCode: actor.publicCode,
          rank: rankLabel(actor.rank),
          active: false
        });
      }
      const peers = radioTargets(channel).filter((peerId) => peerId !== socket.id && radioSocketIsEligible(peerId, channel));
      return ok(cb, { peers });
    });

    socket.on('radio:ptt:ready', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const channel = clean(payload?.channel || actor.radioChannel || 'CH-1', 50);
      if (actor.activeService !== true || !radioSocketIsEligible(socket.id, channel)) {
        return no(cb, 'الراديو غير مخوّل للإرسال على هذه الموجة.');
      }
      const talkers = getRadioTalkers(channel);
      const speaker = talkers?.get(socket.id);
      if (!speaker) return no(cb, 'لم يبدأ طلب إرسال صالح على هذه الموجة.');
      if (speaker.active !== true) {
        speaker.userCode = clean(actor.publicCode, 100);
        speaker.rank = rankLabel(actor.rank);
        speaker.active = true;
        emitRadioStateToChannel(channel, {
          channel, userCode: speaker.userCode, socketId: socket.id, ptt: true,
          statusHtml: 'جاري البث الصوتي...'
        });
        emitRadioSpeakerState(channel, speaker, true);
      }
      const peers = radioTargets(channel).filter((peerId) => peerId !== socket.id && radioSocketIsEligible(peerId, channel));
      return ok(cb, { peers });
    });

    socket.on('radio:ptt:stop', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const channel = clean(payload?.channel || actor.radioChannel || 'CH-1', 50);
      const talkers = getRadioTalkers(channel);
      const speaker = talkers?.get(socket.id);
      if (!speaker) return ok(cb);
      talkers.delete(socket.id);
      if (talkers.size === 0) radioTalkers.delete(channel);
      if (speaker.active === true) {
        emitRadioStateToChannel(channel, {
          channel, userCode: speaker.userCode || actor.publicCode, socketId: socket.id, ptt: false,
          statusHtml: 'انتهى البث.'
        });
        emitRadioSpeakerState(channel, speaker, false);
      }
      return ok(cb);
    });

    socket.on('radio:voice:signal', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const channel = clean(payload?.channel || actor.radioChannel || 'CH-1', 50);
      const targetId = clean(payload?.to, 120);
      const type = clean(payload?.type, 16).toLowerCase();
      if (!['offer', 'answer', 'ice'].includes(type)) return no(cb, 'إشارة الصوت غير صالحة.');
      if (!targetId || targetId === socket.id || !radioSocketIsEligible(socket.id, channel) || !radioSocketIsEligible(targetId, channel)) {
        return no(cb, 'المستمع غير موجود على القناة نفسها.');
      }
      const talkers = getRadioTalkers(channel);
      const senderIsTalking = talkers?.get(socket.id)?.active === true;
      const targetIsTalking = talkers?.get(targetId)?.active === true;
      if (!senderIsTalking && !targetIsTalking) {
        return no(cb, 'إشارة الصوت لا تتبع إرسالاً نشطاً على هذه القناة.');
      }
      if (type === 'offer' && !senderIsTalking) return no(cb, 'مصدر العرض الصوتي غير مخوّل.');
      const targetSocket = io.sockets.sockets.get(targetId);
      if (!targetSocket) return no(cb, 'انقطع اتصال المستمع.');
      const packet = { channel, from: socket.id, type };
      if (type === 'ice') {
        const candidate = payload?.candidate;
        if (!candidate || typeof candidate !== 'object') return no(cb, 'مرشح اتصال الصوت غير صالح.');
        const candidateText = typeof candidate.candidate === 'string' ? candidate.candidate : '';
        if (candidateText.length > 4096) return no(cb, 'مرشح اتصال الصوت كبير جداً.');
        if (!candidateText) return ok(cb);
        packet.candidate = {
          candidate: candidateText,
          sdpMid: clean(candidate.sdpMid, 64) || null,
          sdpMLineIndex: Number.isInteger(candidate.sdpMLineIndex) ? candidate.sdpMLineIndex : null,
          usernameFragment: clean(candidate.usernameFragment, 128) || undefined
        };
      } else {
        const sdp = payload?.sdp;
        if (!sdp || typeof sdp.sdp !== 'string' || sdp.sdp.length > 64000) return no(cb, 'وصف اتصال الصوت غير صالح.');
        packet.sdp = { type, sdp: sdp.sdp };
      }
      targetSocket.emit('radio:voice:signal', packet);
      return ok(cb);
    });

    socket.on('radio:ice-config', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const channel = clean(payload?.channel || actor.radioChannel || 'CH-1', 50);
      if (!radioSocketIsEligible(socket.id, channel)) return no(cb, 'يجب الانضمام إلى قناة الراديو أولاً.');
      try {
        const iceConfig = await getRadioIceConfigForSocket(socket.id);
        return ok(cb, iceConfig);
      } catch (error) {
        // Never log provider responses or credentials; the stage is enough to diagnose setup failures.
        console.warn('[BLACK RIDGE] Radio ICE configuration failed:', error?.name || 'Error');
        return ok(cb, {
          iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
          turnStatus: 'provider-error'
        });
      }
    });

    socket.on('radio:voice:restart-request', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const channel = clean(payload?.channel || actor.radioChannel || 'CH-1', 50);
      const speakerId = clean(payload?.peerId, 120);
      if (!radioSocketIsEligible(socket.id, channel) || !getRadioTalkers(channel)?.has(speakerId) || speakerId === socket.id) {
        return no(cb, 'لا يوجد متحدث نشط على القناة نفسها.');
      }
      const speakerSocket = io.sockets.sockets.get(speakerId);
      if (!speakerSocket) return no(cb, 'انقطع اتصال المتحدث.');
      speakerSocket.emit('radio:voice:peer', { channel, peerId: socket.id, restart: true });
      return ok(cb);
    });

    socket.on('radio:voice:media-status', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const channel = clean(payload?.channel || actor.radioChannel || 'CH-1', 50);
      const speakerId = clean(payload?.to, 120);
      const talkers = getRadioTalkers(channel);
      if (!radioSocketIsEligible(socket.id, channel) || !radioSocketIsEligible(speakerId, channel) ||
          (!talkers?.has(socket.id) && !talkers?.has(speakerId)) || speakerId === socket.id) {
        return no(cb, 'لا يمكن تأكيد صوت خارج القناة النشطة.');
      }
      const speakerSocket = io.sockets.sockets.get(speakerId);
      if (!speakerSocket) return no(cb, 'انقطع اتصال المتحدث.');
      speakerSocket.emit('radio:voice:media-status', {
        channel,
        from: socket.id,
        receiving: payload?.receiving === true
      });
      return ok(cb);
    });

    socket.on('report:delete', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      if (!canDeleteReport(actor, { isChief, isLeadership, permissionCenter })) return no(cb, 'ليس لديك صلاحية حذف التقرير.');
      const id = clean(payload?.id || payload?.reportId, 200);
      const exists = state.cia_reports.some((report) => String(report.id) === String(id));
      if (!exists) return no(cb, 'التقرير غير موجود.');
      state.cia_reports = state.cia_reports.filter((report) => String(report.id) !== String(id));
      addAuditLog('حذف تقرير', actor, null, `تم حذف التقرير ${id}.`);
      saveState();
      emitState();
      return ok(cb, { id });
    });

    socket.on('duty:start', (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      if (actor.serviceApproved !== true) {
        return no(cb, 'يلزم قبول الشخصية واعتماد الهوية وطلب دخول الخدمة قبل مباشرة الخدمة.');
      }
      if (!actor.publicCode && !isLeadership(actor)) {
        return no(cb, 'لم يصدر الكود العسكري بعد؛ اطلب من CIA CHIEF إكمال اعتماد دخول الخدمة.');
      }
      if (actor.activeService === true) {
        announceActiveRadioTalkersToSocket(socket.id);
        return ok(cb, { attendance: null, user: publicUser(actor, actor) });
      }
      const dayKey = now().slice(0, 10);
      const current = (state.cia_attendance || []).find(
        (item) => item.userId === actor.id && item.dayKey === dayKey && !item.endedAt
      );
      if (current) {
        actor.activeService = true;
        actor.online = true;
        actor.status = 'في الخدمة';
        saveState();
        emitState();
        announceActiveRadioTalkersToSocket(socket.id);
        return ok(cb, { attendance: current, user: publicUser(actor, actor) });
      }
      const attendance = {
        id: makeId('DUTY'),
        userId: actor.id,
        userCode: actor.publicCode,
        userName: actor.name,
        dayKey,
        startedAt: now(),
        endedAt: null,
        salaryPaid: false
      };
      state.cia_attendance.unshift(attendance);
      actor.activeService = true;
      actor.online = true;
      actor.status = 'في الخدمة';
      saveState();
      emitState();
      announceActiveRadioTalkersToSocket(socket.id);
      return ok(cb, { attendance, user: publicUser(actor, actor) });
    });

    socket.on('duty:end', (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const current = (state.cia_attendance || []).find(
        (item) => item.userId === actor.id && !item.endedAt
      );
      if (current) current.endedAt = now();
      removeUserRadioMembers(actor.id);
      actor.radioOnline = false;
      actor.activeService = false;
      actor.status = 'خارج الخدمة';
      saveState();
      emitState();
      return ok(cb, { attendance: current, user: publicUser(actor, actor) });
    });

    socket.on('operation:updateStatus', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, socketRequirementMessage(socket));
      const id = clean(payload?.operationId || payload?.id, 200);
      const operation = state.cia_operations.find((item) => String(item.id) === String(id));
      if (!operation) return no(cb, 'المهمة غير موجودة.');
      if (!canManageOperations(actor)) {
        return no(cb, 'تحديث المهمة متاح للرتب العليا الثلاث فقط.');
      }
      const previousStatus = operation.status;
      operation.status = clean(payload?.status, 100) || operation.status;
      addOperationStatusHistory(operation, actor, previousStatus);
      operation.updatedAt = now();
      saveState();
      await publishNotifications(state.cia_users, {
        type: 'OPERATION',
        title: 'OPERATION STATUS CHANGE',
        message: `تغيرت حالة العملية ${operation.missionNumber}: ${previousStatus} ← ${operation.status}.`,
        priority: operation.risk === 'HIGH' || operation.risk === 'CRITICAL' ? 'HIGH' : 'NOTICE',
        sourceUserId: actor.id,
        relatedId: operation.id,
        memberCodes: operation.memberCodes,
        metadata: { missionNumber: operation.missionNumber, status: operation.status, risk: operation.risk }
      });
      emitOperationState();
      return ok(cb, { operation: operationSanitize(operation, actor) });
    });

    socket.on('chat:send', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const mode = payload?.mode === 'private' ? 'private' : 'global';
      const text = clean(payload?.text || payload?.message, 4000);
      const image = clean(payload?.image, 8 * 1024 * 1024);
      if (!text && !image) return no(cb, 'الرسالة فارغة.');
      const moderation = text
        ? await moderateOutgoingText(actor, text, mode === 'private' ? 'PRIVATE_CHAT' : 'CHAT')
        : false;
      if (moderation) {
        return no(cb, moderation.message || 'تم حظر الرسالة بواسطة مركز الأمن.');
      }

      const message = {
        id: makeId(mode === 'private' ? 'PCHAT' : 'CHAT'),
        senderCode: actor.publicCode,
        senderName: actor.name,
        fromCode: actor.publicCode,
        fromName: actor.name,
        targetCode: clean(payload?.targetCode, 100),
        text,
        image,
        timestamp: now(),
        at: now()
      };
      let privateRecipient = null;
      if (mode === 'private') {
        const target = getUserByPublicCode(message.targetCode);
        if (!target) return no(cb, 'المستخدم المستهدف غير موجود.');
        privateRecipient = target;
        const key = chatKey(actor.publicCode, target.publicCode);
        state.cia_chats.private[key] = state.cia_chats.private[key] || [];
        state.cia_chats.private[key].push(message);
        state.cia_chats.private[key] = state.cia_chats.private[key].slice(-500);
        const targets = new Set([...(sessions.get(actor.id) || []), ...(sessions.get(target.id) || [])]);
        for (const socketId of targets) {
          const targetSocket = io.sockets.sockets.get(socketId);
          if (targetSocket) targetSocket.emit('chat:private', message);
        }
      } else {
        state.cia_chats.global.push(message);
        state.cia_chats.global = state.cia_chats.global.slice(-1000);
        io.emit('chat:global', message);
      }
      saveState();
      if (privateRecipient && privateRecipient.id !== actor.id) {
        await publishNotifications([privateRecipient], {
          type: 'MESSAGE',
          title: 'NEW MESSAGE',
          message: `وصلتك رسالة خاصة من ${actor.publicCode || 'Agent'}.`,
          priority: 'NOTICE',
          sourceUserId: actor.id,
          targetUserId: privateRecipient.id,
          sourceNameVisible: true,
          relatedId: message.id,
          metadata: { senderCode: actor.publicCode }
        });
      }
      emitState();
      return ok(cb, { message });
    });

    socket.on('chat:delete', (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor) return no(cb, 'يجب تسجيل الدخول.');
      const messageId = clean(payload?.messageId || payload?.id, 200);
      const admin = payload?.admin === true;
      if (admin && !isLeadership(actor) && !permissionCenter.granted(actor, 'chat.delete')) return no(cb, 'لا تملك صلاحية الحذف الإداري.');
      let removed = false;
      if (payload?.mode === 'private') {
        for (const key of Object.keys(state.cia_chats.private || {})) {
          const before = state.cia_chats.private[key].length;
          state.cia_chats.private[key] = state.cia_chats.private[key].filter(
            (message) => String(message.id) !== String(messageId) ||
              (!admin && message.senderCode !== actor.publicCode)
          );
          removed = removed || before !== state.cia_chats.private[key].length;
        }
      } else {
        const before = state.cia_chats.global.length;
        state.cia_chats.global = state.cia_chats.global.filter(
          (message) => String(message.id) !== String(messageId)
        );
        removed = before !== state.cia_chats.global.length;
      }
      if (!removed) return no(cb, 'الرسالة غير موجودة أو لا تملك صلاحية حذفها.');
      saveState();
      emitState();
      return ok(cb, { id: messageId });
    });

    socket.on('support:send', async (payload, cb) => {
      const actor = requireAuthenticatedUser(socket);
      const senderName = actor
        ? actor.name
        : clean(payload?.name || payload?.characterName || 'شخصية غير معتمدة', 120);
      const text = clean(payload?.text || payload?.message, 3000);
      if (!text) return no(cb, 'اكتب الاستفسار أولاً.');
      const moderation = await moderateOutgoingText(actor, text, 'SUPPORT');
      if (moderation) {
        return no(cb, moderation.message || 'تم حظر الاستفسار بواسطة مركز الأمن.');
      }

      let threadId = clean(payload?.threadId, 120);
      let ownerToken = clean(payload?.ownerToken, 200);
      let original = null;
      if (threadId) {
        original = state.cia_support.find((item) => item.threadId === threadId && item.reply !== true);
        const suppliedHash = ownerToken
          ? crypto.createHash('sha256').update(ownerToken).digest('hex')
          : '';
        if (!original?.ownerTokenHash || suppliedHash !== original.ownerTokenHash) {
          return no(cb, 'تعذر إثبات ملكية محادثة الاستفسار.');
        }
      } else {
        threadId = `THREAD-${crypto.randomBytes(24).toString('hex')}`;
        ownerToken = crypto.randomBytes(32).toString('hex');
      }

      const message = {
        id: makeId('SUPPORT'),
        threadId,
        senderCode: actor?.publicCode || '',
        senderName,
        senderRank: actor ? rankLabel(actor.rank) : 'Agent قيد الاعتماد',
        text,
        at: now(),
        reply: false,
        ownerUserId: original?.ownerUserId || actor?.id || null,
        ...(!original ? {
          ownerTokenHash: crypto.createHash('sha256').update(ownerToken).digest('hex')
        } : {})
      };
      supportThreadSockets.set(message.threadId, socket.id);
      state.cia_support.push(message);
      state.cia_support = state.cia_support.slice(-500);
      saveState();

      for (const targetSocket of io.sockets.sockets.values()) {
        const targetUser = targetSocket.userId ? getUserById(targetSocket.userId) : null;
        if (targetUser && isLeadership(targetUser)) {
          targetSocket.emit('support:message', message);
        }
      }
      return ok(cb, { message, threadId: message.threadId, ownerToken });
    });

    socket.on('support:history', (payload, cb) => {
      const threadId = clean(payload?.threadId, 120);
      const ownerToken = clean(payload?.ownerToken, 200);
      const original = state.cia_support.find((item) => item.threadId === threadId && item.reply !== true);
      const suppliedHash = ownerToken
        ? crypto.createHash('sha256').update(ownerToken).digest('hex')
        : '';
      if (!original?.ownerTokenHash || suppliedHash !== original.ownerTokenHash) {
        return no(cb, 'تعذر إثبات ملكية محادثة الاستفسار.');
      }
      supportThreadSockets.set(threadId, socket.id);
      const messages = state.cia_support.filter((item) => item.threadId === threadId);
      return ok(cb, { threadId, messages });
    });

    socket.on('support:reply', async (payload, cb) => {
      const actor = requireSocketUser(socket);
      if (!actor || !isLeadership(actor)) {
        return no(cb, 'الرد على استفسارات الاعتماد متاح للقائد وSenior Commander CIA فقط.');
      }
      const text = clean(payload?.text || payload?.message, 3000);
      const threadId = clean(payload?.threadId, 120);
      if (!text || !threadId) return no(cb, 'بيانات الرد غير مكتملة.');
      const moderation = await moderateOutgoingText(actor, text, 'SUPPORT_REPLY');
      if (moderation) {
        return no(cb, moderation.message || 'تم حظر الرد بواسطة مركز الأمن.');
      }
      const original = state.cia_support.find((item) => item.threadId === threadId && item.reply !== true);
      if (!original) return no(cb, 'محادثة الاستفسار غير موجودة.');
      const message = {
        id: makeId('SUPPORT'),
        threadId,
        senderCode: actor.publicCode,
        senderName: actor.name,
        senderRank: rankLabel(actor.rank),
        text,
        at: now(),
        reply: true
      };
      state.cia_support.push(message);
      state.cia_support = state.cia_support.slice(-500);
      saveState();
      for (const targetSocket of io.sockets.sockets.values()) {
        const targetUser = targetSocket.userId ? getUserById(targetSocket.userId) : null;
        if (targetUser && isLeadership(targetUser)) targetSocket.emit('support:message', message);
      }
      const requesterIds = new Set();
      if (original.ownerUserId) {
        for (const socketId of sessions.get(original.ownerUserId) || []) requesterIds.add(socketId);
      }
      const activeOwnerSocket = supportThreadSockets.get(threadId);
      if (activeOwnerSocket) requesterIds.add(activeOwnerSocket);
      for (const socketId of requesterIds) {
        const requesterSocket = io.sockets.sockets.get(socketId);
        if (requesterSocket) requesterSocket.emit('support:private-reply', { threadId, message });
      }
      return ok(cb, { message });
    });

    /* =====================================================
       DISCONNECT
    ===================================================== */

    socket.on(
      'disconnect',
      () => {
        radioIceConfigCache.delete(socket.id);
        releaseRadioTransmission(socket.id);
        removeRadioMember(
          socket.id
        );

        markLogout(socket);
      }
    );
  }
);

io.on('connection', (socket) => {
  socket.on('brw:intelligence:overview', (payload, callback) => {
    const reply = typeof callback === 'function' ? callback : () => {};
    const actor = requireSocketUser(socket);
    if (!actor) return reply({ ok: false, message: 'Authentication is required to view intelligence.' });
    const rank = rankLevel(actor.rank);
    const senior = isChief(actor) || isSenior(actor);
    const actorCode = clean(actor.publicCode, 100).toUpperCase();
    const allUnits = Array.isArray(state.cia_battalions) ? state.cia_battalions : [];
    const unitInScope = (unit) => {
      if (!unit) return false;
      if (senior) return true;
      if (!actorCode) return false;
      const members = Array.isArray(unit.memberCodes) ? unit.memberCodes : [];
      const memberMatch = members.some((code) => clean(code, 100).toUpperCase() === actorCode);
      if (memberMatch || clean(unit.commanderCode, 100).toUpperCase() === actorCode) return true;
      return rank >= 2 && [unit.commanderCode, unit.seniorCommanderCode].some((code) => clean(code, 100).toUpperCase() === actorCode);
    };
    const visibleUnits = allUnits.filter((unit) => unit && String(unit.status || '').toUpperCase() !== 'ARCHIVED' && unitInScope(unit));
    const visibleUnitIds = new Set(visibleUnits.map((unit) => String(unit.id)));
    const classificationOrder = ['PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'SECRET', 'TOP SECRET'];
    const classificationLevel = { PUBLIC: 0, INTERNAL: 1, CONFIDENTIAL: 2, SECRET: 3, 'TOP SECRET': 4 };
    const clearance = isChief(actor) ? 4 : isSenior(actor) ? 3 : Math.min(2, rank);
    const classifications = classificationOrder.filter((value) => classificationLevel[value] <= clearance);
    const records = Array.isArray(state.ibp_intelligence) ? state.ibp_intelligence : [];
    const visibleRecords = records.filter((item) => {
      const classification = String(item && item.classification || 'INTERNAL').replace(/_/g, ' ').toUpperCase();
      return item && classificationLevel[classification] !== undefined && classificationLevel[classification] <= clearance && (!item.battalionId || visibleUnitIds.has(String(item.battalionId)));
    }).sort((a, b) => String(b.createdAt || b.at || '').localeCompare(String(a.createdAt || a.at || '')));
    const battalions = visibleUnits.map((unit) => ({
      id: clean(unit.id, 120),
      code: clean(unit.code || unit.name || unit.id, 48),
      canManage: senior || (rank >= 2 && unitInScope(unit))
    }));
    const items = visibleRecords.slice(0, 500).map((item) => {
      const unit = visibleUnits.find((candidate) => String(candidate.id) === String(item.battalionId));
      return {
        id: clean(item.id, 120),
        title: clean(item.title, 140),
        type: clean(item.type || 'INTELLIGENCE', 80),
        classification: String(item.classification || 'INTERNAL').replace(/_/g, ' ').toUpperCase(),
        battalionId: item.battalionId ? clean(item.battalionId, 120) : '',
        battalionCode: clean(item.battalionCode || unit && (unit.code || unit.name) || '', 48),
        summary: clean(item.summary || '', 1800),
        authorCode: clean(item.authorCode || '', 100),
        createdAt: item.createdAt || item.at || ''
      };
    });
    const operations = (Array.isArray(state.ibp_operations) ? state.ibp_operations : []).filter((operation) => {
      if (!operation) return false;
      const unit = allUnits.find((candidate) => String(candidate.id) === String(operation.battalionId));
      const members = Array.isArray(operation.memberCodes) ? operation.memberCodes : [];
      return (unit && unitInScope(unit)) || (actorCode && members.some((code) => clean(code, 100).toUpperCase() === actorCode)) || (actorCode && clean(operation.commanderCode, 100).toUpperCase() === actorCode);
    }).map((operation) => ({
      id: clean(operation.id, 120),
      status: clean(operation.status || 'PLANNED', 40).toUpperCase(),
      priority: clean(operation.priority || 'NORMAL', 40).toUpperCase(),
      battalionId: operation.battalionId ? clean(operation.battalionId, 120) : ''
    }));
    return reply({ ok: true, items, totalIntel: visibleRecords.length, operations, battalions, classifications, canCreate: rank >= 2 });
  });
});

io.on('connection', (socket) => {
  registerIBPSocket(socket, {
    getState: () => state,
    requireSocketUser,
    clean,
    rankLevel,
    normalizeRank,
    rankLabel,
    isChief,
    isSenior,
    isLeadership,
    canManageIBPBattalions,
    ibpResolveCode,
    ibpBattalionForViewer,
    publicUser,
    now,
    makeId,
    addAuditLog,
    saveState,
    emitState,
    markLogin,
    markLogout,
    socketToUser
  });
});

io.on('connection', (socket) => {
  registerWeaponArmorySocket(socket, {
    getStore: () => weaponArmoryStore,
    getState: () => state,
    requireUser: () => requireSocketUser(socket),
    isLeadership,
    rankLevel
  });
});

io.on('connection', (socket) => {
  registerWantedPersonsSocket(socket, {
    getStore: () => wantedPersonsStore,
    getState: () => state,
    requireUser: () => requireSocketUser(socket),
    isLeadership
  });
});

io.on('connection', (socket) => {
  registerMilitaryPersonnelDossierSocket(socket, {
    getStore: () => militaryPersonnelDossierStore,
    getState: () => state,
    requireUser: () => requireSocketUser(socket),
    canViewPersonnel: (actor, target) => ibpPersonnelInScope(actor, target),
    canSeeNames: isChief,
    isLeadership
  });
});

io.on('connection', (socket) => {
  registerPuzzleSocket(socket, {
    getStore: () => puzzleStore,
    getState: () => state,
    requireUser: requireSocketUser,
    normalizeRank,
    isLeadership: isSecuritySupervisor
  });
});

io.of('/public-puzzles').on('connection', (socket) => {
  registerPublicPuzzleSocket(socket, { getStore: () => puzzleStore });
});

io.on('connection', (socket) => {
  registerCiaVoiceStudioSocket(socket, {
    requireUser: () => requireSocketUser(socket)
  });
});

io.on('connection', (socket) => {
  registerVoiceRadioSocket(socket, {
    beforePublish: async ({ user, actor, audio }) => {
      const speaker = requireSocketUser(socket) || actor || user;
      const blocked = await screenRadioVoice(speaker, audio, 'audio/webm', 'VRADIO').catch(() => false);
      return blocked ? { ok: false, message: 'تم حظر التسجيل بسبب لفظ مسيء.' } : { ok: true };
    },
    getStore: () => voiceRadioStore,
    requireUser: () => requireSocketUser(socket),
    isChief,
    describeUser: (user) => ({
      id: user.id,
      name: clean(user.name, 120),
      code: clean(user.publicCode, 60),
      rank: rankLabel(user.rank)
    }),
    audit: async (action, actor, details) => {
      addAuditLog(action, actor, null, details);
      saveState();
    },
    onPublished: (user, recording) => publishNotifications(state.cia_users.filter((member) => member.id !== user.id), {
      type: 'RADIO_MESSAGE',
      title: 'AIR INCOMING',
      message: 'رسالة صوتية جديدة على الموجة ' + recording.waveNumber,
      sourceUserId: user.id,
      relatedId: recording.id,
      metadata: { wave: recording.waveNumber }
    }),
    changeVoice: async (audio, preset) => (await radioVoiceStudio.process({ mode: 'voice', preset, audio, mimeType: 'audio/mpeg' })).audio,
    findMember: (code) => (code ? state.cia_users.find((member) => member.publicCode === code) : null),
    onHeard: async (user, recording) => {
      if (!notificationsStore) return;
      await notificationsStore.markListened(user.id, recording.id);
      await sendNotificationCounts(user.id);
    }
  });
});

/* =====================================================
   HTTP SERVER START
===================================================== */

function installPersistenceEmitBarriers() {
  const originalIoEmit = io.emit.bind(io);
  io.emit = function(event, ...args) {
    if (!stateStore) return originalIoEmit(event, ...args);
    stateStore.flush().then(() => originalIoEmit(event, ...args)).catch((error) => {
      console.error('[BLACK RIDGE] Broadcast skipped because persistence failed:', error.message);
    });
    return io;
  };
}

async function initializePersistence() {
  if (IS_RENDER_RUNTIME && !DATABASE_URL) {
    const error = new Error('Render startup requires DATABASE_URL for durable core state.');
    error.code = 'DATABASE_URL_REQUIRED';
    throw error;
  }

  if (DATABASE_URL) {
    const { Pool } = require('pg');
    postgresPool = new Pool({
      connectionString: DATABASE_URL,
      max: 5,
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 30000
    });
    postgresPool.on('error', (error) => {
      console.error('[BLACK RIDGE] Idle PostgreSQL connection error:', error.message);
    });
    await postgresPool.query('SELECT 1');
    stateStore = new PostgresStateStore(postgresPool);
    state = await stateStore.load({
      initialState: EMPTY_STATE,
      getLegacyState: () => {
        const legacy = readLegacyStateFile();
        if (legacy) console.log('[BLACK RIDGE] Importing legacy JSON data from ' + legacy.file);
        return legacy ? legacy.state : null;
      },
      normalizeState: (value) => normalizePersistedState(value, 'PostgreSQL state')
    });
    notificationsStore = new NotificationsStore(postgresPool, {
      getRows: () => state.cia_notifications || [],
      setRows: (rows) => {
        state.cia_notifications = rows;
        saveState();
      }
    });
    await notificationsStore.initialize();
    mobilePushStore = new WebPushStore(postgresPool);
    await mobilePushStore.initialize();
    weaponArmoryStore = new WeaponArmoryStore(postgresPool, { makeId });
    await weaponArmoryStore.initialize();
    wantedPersonsStore = new WantedPersonsStore(postgresPool, { makeId });
    await wantedPersonsStore.initialize();
    militaryPersonnelDossierStore = new MilitaryPersonnelDossierStore(postgresPool, { makeId });
    await militaryPersonnelDossierStore.initialize();
    voiceRadioStore = new VoiceRadioStore(postgresPool, { makeId });
    await voiceRadioStore.initialize();
    await commandAccess.initialize(postgresPool);
    installPersistenceEmitBarriers();
    console.log('[BLACK RIDGE] PostgreSQL state store ready.');
    console.log('[BLACK RIDGE] PostgreSQL notification store ready.');
    console.log('[BLACK RIDGE] PostgreSQL weapon armory store ready.');
    console.log('[BLACK RIDGE] PostgreSQL wanted persons store ready.');
    console.log('[BLACK RIDGE] PostgreSQL military personnel dossier store ready.');
    puzzleStore = new PuzzleSystemStore(postgresPool);
    await puzzleStore.initialize();
    console.log('[BLACK RIDGE] PostgreSQL puzzle system store ready.');
    return;
  }

  weaponArmoryStore = null;
  voiceRadioStore = null;
  wantedPersonsStore = null;
  militaryPersonnelDossierStore = null;
  puzzleStore = null;
  if (IS_RENDER_RUNTIME) {
    console.warn('[BLACK RIDGE] DATABASE_URL is not configured; using temporary JSON state at ' + DATA_FILE + '. State may be lost on restart or redeploy.');
  }
  console.warn('[BLACK RIDGE] Weapon armory is disabled without PostgreSQL; issue, return, and stock changes fail closed.');

  prepareFileStorage();
  state = loadState();
  notificationsStore = new NotificationsStore(null, {
    getRows: () => state.cia_notifications || [],
    setRows: (rows) => {
      state.cia_notifications = rows;
      saveState();
    }
  });
  await notificationsStore.initialize();
  mobilePushStore = new WebPushStore(null, {
    getRows: () => state.cia_web_push_subscriptions || [],
    setRows: async (rows) => {
      state.cia_web_push_subscriptions = rows;
      await saveState();
    }
  });
  await mobilePushStore.initialize();
  console.log((IS_RENDER_RUNTIME ? '[BLACK RIDGE] Render temporary JSON state store ready: ' : '[BLACK RIDGE] Local JSON state store ready: ') + DATA_FILE);
}

function getDiscordOAuthConfig() {
  const clientId = clean(process.env.DISCORD_CLIENT_ID, 200);
  const clientSecret = clean(process.env.DISCORD_CLIENT_SECRET, 500);
  const redirectUri = clean(process.env.DISCORD_REDIRECT_URI, 1000);
  if (!clientId || !clientSecret || !redirectUri) return null;

  let parsed;
  try {
    parsed = new URL(redirectUri);
  } catch (_error) {
    return null;
  }
  const localHost = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname.toLowerCase());
  if (
    (!localHost && parsed.protocol !== 'https:') ||
    (localHost && !['http:', 'https:'].includes(parsed.protocol)) ||
    parsed.pathname !== '/auth/discord/callback' ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password
  ) {
    return null;
  }
  return { clientId, clientSecret, redirectUri: parsed.toString() };
}

function pruneDiscordOAuthStates() {
  const currentTime = Date.now();
  for (const [stateToken, pending] of discordOAuthStates) {
    if (!pending || pending.expiresAt <= currentTime) discordOAuthStates.delete(stateToken);
  }
}

function sendDiscordOAuthCallbackPage(res, success, message, status = 200) {
  const nonce = crypto.randomBytes(18).toString('base64');
  const payload = JSON.stringify({
    type: 'blackridge:discord-oauth',
    ok: success === true,
    message: clean(message, 180)
  }).replace(/</g, '\\u003c');
  res.status(status).set({
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'`,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff'
  }).type('html').send(`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ربط Discord</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#090d13;color:#e8edf1;font:16px system-ui,sans-serif"><main style="max-width:420px;padding:24px;text-align:center"><h1 style="color:#d6b168;font-size:20px">ربط Discord</h1><p>${success ? 'تم ربط الحساب. يمكنك إغلاق هذه النافذة.' : 'تعذر إكمال ربط الحساب. ارجع إلى الموقع وحاول مرة أخرى.'}</p><button id="close-window" type="button" style="padding:10px 16px;border:1px solid #d6b168;border-radius:4px;background:#111827;color:#e8edf1;cursor:pointer">إغلاق النافذة</button></main><script nonce="${nonce}">try{if(window.opener)window.opener.postMessage(${payload},window.location.origin)}catch(_error){}document.getElementById('close-window').addEventListener('click',function(){window.close()});try{window.close()}catch(_error){}</script></body></html>`);
}

app.get('/auth/discord/callback', async (req, res) => {
  const stateToken = clean(req.query?.state, 128);
  const pending = stateToken ? discordOAuthStates.get(stateToken) : null;
  if (stateToken) discordOAuthStates.delete(stateToken);
  if (!pending || pending.expiresAt <= Date.now()) {
    return sendDiscordOAuthCallbackPage(res, false, 'انتهت صلاحية جلسة الربط أو لم تعد صالحة.', 400);
  }
  if (req.query?.error) {
    return sendDiscordOAuthCallbackPage(res, false, 'تم إلغاء ربط Discord أو رفضه.');
  }

  const authorizationCode = clean(req.query?.code, 2048);
  if (!authorizationCode) {
    return sendDiscordOAuthCallbackPage(res, false, 'لم يصل رمز التفويض من Discord.', 400);
  }

  const user = getUserById(pending.userId);
  const liveSessions = user ? sessions.get(user.id) : null;
  const hasLiveSession = !!liveSessions && [...liveSessions].some((socketId) => io.sockets.sockets.has(socketId));
  if (!user || !hasLiveSession || user.approved === false || user.suspended === true || user.securityStatus !== 'ACTIVE') {
    return sendDiscordOAuthCallbackPage(res, false, 'انتهت جلسة الموقع. سجّل الدخول مجدداً ثم ابدأ الربط مرة أخرى.', 403);
  }

  const config = getDiscordOAuthConfig();
  if (!config || config.clientId !== pending.clientId || config.redirectUri !== pending.redirectUri) {
    return sendDiscordOAuthCallbackPage(res, false, 'إعدادات ربط Discord غير مكتملة أو تغيرت أثناء العملية.', 503);
  }

  let previousAccounts = null;
  let previousAuditLogs = null;
  try {
    const tokenResponse = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        grant_type: 'authorization_code',
        code: authorizationCode,
        redirect_uri: config.redirectUri,
        code_verifier: pending.codeVerifier
      }),
      signal: AbortSignal.timeout(10000)
    });
    const tokenResult = await tokenResponse.json().catch(() => null);
    if (!tokenResponse.ok || !tokenResult || typeof tokenResult.access_token !== 'string' || !tokenResult.access_token) {
      return sendDiscordOAuthCallbackPage(res, false, 'رفض Discord إتمام التفويض. أعد المحاولة.');
    }

    const profileResponse = await fetch('https://discord.com/api/users/@me', {
      method: 'GET',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${tokenResult.access_token}`
      },
      signal: AbortSignal.timeout(10000)
    });
    const profile = await profileResponse.json().catch(() => null);
    if (!profileResponse.ok || !profile || !profile.id) {
      return sendDiscordOAuthCallbackPage(res, false, 'تعذر التحقق من حساب Discord. أعد المحاولة.');
    }

    const account = createDiscordSocialAccount(profile, now());
    const duplicateOwner = findDuplicateSocialAccountOwner(state.cia_users, account, user.id);
    if (duplicateOwner) {
      return sendDiscordOAuthCallbackPage(res, false, 'حساب Discord هذا مرتبط بعضوية أخرى بالفعل.');
    }

    const nextAccounts = upsertSocialAccount(user.socialAccounts, account);
    previousAccounts = user.socialAccounts;
    previousAuditLogs = Array.isArray(state.cia_audit_logs) ? state.cia_audit_logs.slice() : [];
    user.socialAccounts = nextAccounts;
    addAuditLog('ربط Discord', user, user, 'تم التحقق من الحساب عبر OAuth2.');
    try {
      await saveState();
    } catch (_error) {
      user.socialAccounts = previousAccounts;
      state.cia_audit_logs = previousAuditLogs;
      return sendDiscordOAuthCallbackPage(res, false, 'تعذر حفظ حساب Discord في قاعدة البيانات. لم يتم اعتماد التغيير.', 500);
    }

    emitState();
    for (const socketId of sessions.get(user.id) || []) {
      const targetSocket = io.sockets.sockets.get(socketId);
      if (targetSocket) targetSocket.emit('social:discord:complete', { ok: true });
    }
    return sendDiscordOAuthCallbackPage(res, true, 'تم ربط حساب Discord بنجاح.');
  } catch (_error) {
    if (previousAccounts !== null) user.socialAccounts = previousAccounts;
    if (previousAuditLogs !== null) state.cia_audit_logs = previousAuditLogs;
    return sendDiscordOAuthCallbackPage(res, false, 'حدث خطأ أثناء ربط Discord. لم يتم حفظ بيانات التفويض.', 502);
  }
});

let shutdownPromise = null;
function installGracefulShutdown() {
  const shutdown = (signal) => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      console.log('[BLACK RIDGE] ' + signal + ' received; draining connections and saved-state writes.');
      const forceExitTimer = setTimeout(() => {
        console.error('[BLACK RIDGE] Shutdown timed out while draining state writes.');
        process.exit(1);
      }, 25000);
      if (typeof forceExitTimer.unref === 'function') forceExitTimer.unref();

      try {
        await new Promise((resolve) => io.close(resolve));
      } catch (error) {
        console.error('[BLACK RIDGE] Error closing Socket.IO:', error.message);
        process.exitCode = 1;
      }
      try {
        if (stateStore) await stateStore.flush();
      } catch (error) {
        console.error('[BLACK RIDGE] Pending PostgreSQL writes did not finish cleanly:', error.message);
        process.exitCode = 1;
      }
      try {
        if (postgresPool) await postgresPool.end();
      } catch (error) {
        console.error('[BLACK RIDGE] Error closing PostgreSQL pool:', error.message);
        process.exitCode = 1;
      } finally {
        clearTimeout(forceExitTimer);
      }
    })();
    return shutdownPromise;
  };

  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.once('SIGINT', () => { void shutdown('SIGINT'); });
}

async function startServer() {
  await initializePersistence();
  try {
    await osdRouter.initialize();
  } catch (error) {
    console.error('[OSD] Schema initialization failed; the API will retry on its next request:', error.message);
  }
  httpServer.listen(PORT, () => {
    console.log('');
    console.log('==================================================');
    console.log(' BLACK RIDGE CITY CIA SYSTEM');
    console.log(' PORT: ' + PORT);
    console.log(' STATUS: ONLINE');
    console.log(' LOGIN / LEADERSHIP / RADIO / SOS: READY');
    console.log('==================================================');
    installGracefulShutdown();
  });
}

startServer().catch(async (error) => {
  console.error('[BLACK RIDGE] Startup failed:', error.message);
  if (postgresPool) {
    try {
      await postgresPool.end();
    } catch (closeError) {
      console.error('[BLACK RIDGE] Error closing PostgreSQL pool after startup failure:', closeError.message);
    }
  }
  process.exitCode = 1;
});
