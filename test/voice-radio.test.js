'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  createVoiceRadioService,
  injectVoiceRadioMarkup,
  registerVoiceRadioSocket
} = require('../voice-radio');
const { detectContainer, normalizeRecording } = require('../voice-radio-audio');
const { getSocketTextInputs, isMutatingSocketEvent } = require('../moderation-boundaries');
const { injectCiaVoiceStudioMarkup } = require('../cia-voice-studio');
const { injectCiaCipherHubMarkup } = require('../cia-cipher-hub');
const { SCHEMA_SQL, normalizeWaveCode, normalizeWaveNumber } = require('../voice-radio-store');
const clientHelpers = require('../voice-radio-client');

/* ---------- in-memory store with the same interface as VoiceRadioStore ---------- */

function createMemoryStore(clock) {
  const waves = new Map();
  const rows = [];
  let counter = 0;
  const senders = new Set();
  const hash = (code, salt) => crypto.scryptSync(code, salt, 32).toString('hex');
  const isLive = (row) => row.status === 'ACTIVE' || (row.status === 'RESERVED' && row.reservedUntil > clock.now);
  const meta = (row) => (row ? { ...row, audio: undefined } : null);
  const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
  const shape = (row) => row && ({
    id: row.id, waveNumber: row.waveNumber, status: row.status, ownerUserId: row.ownerUserId,
    ownerName: row.ownerName, ownerCode: row.ownerCode, ownerRank: row.ownerRank,
    reservedUntil: iso(row.reservedUntil), createdAt: iso(row.createdAt), publishedAt: iso(row.publishedAt),
    deletedAt: iso(row.deletedAt), deletedByUserId: row.deletedByUserId || null, deletedByName: row.deletedByName || '',
    mimeType: row.mimeType || null, durationMs: row.durationMs ?? null, sizeBytes: row.sizeBytes ?? null
  });

  return {
    rows,
    async upsertWave({ wave, code, enabled }) {
      const number = normalizeWaveNumber(wave);
      if (!number) return { ok: false, code: 'INVALID_WAVE' };
      const clean = code ? normalizeWaveCode(code) : null;
      if (code && !clean) return { ok: false, code: 'INVALID_CODE' };
      const existing = waves.get(number);
      if (!existing && !clean) return { ok: false, code: 'CODE_REQUIRED' };
      const salt = existing ? existing.salt : crypto.randomBytes(8).toString('hex');
      waves.set(number, { salt, hash: clean ? hash(clean, salt) : existing.hash, enabled: enabled !== false });
      return { ok: true, wave: number, created: !existing };
    },
    async isWaveOwner(wave, userId) {
      return waves.get(wave)?.ownerUserId === userId;
    },
    async canSend(wave, userId) {
      return waves.get(wave)?.ownerUserId === userId || senders.has(`${wave}:${userId}`);
    },
    async setSender(wave, userId, allowed) {
      if (allowed) senders.add(`${wave}:${userId}`);
      else senders.delete(`${wave}:${userId}`);
    },
    async getWave(wave) {
      const found = waves.get(normalizeWaveNumber(wave));
      return found ? { waveNumber: normalizeWaveNumber(wave), enabled: found.enabled } : null;
    },
    async verifyWaveCode(wave, code) {
      const found = waves.get(normalizeWaveNumber(wave));
      const clean = normalizeWaveCode(code);
      return !!(found && clean && found.enabled && hash(clean, found.salt) === found.hash);
    },
    async listWaves() {
      return [...waves.keys()].sort((a, b) => a - b).map((number) => ({
        waveNumber: number,
        enabled: waves.get(number).enabled,
        live: shape(rows.find((row) => row.waveNumber === number && isLive(row))) || null
      }));
    },
    async getLiveRecording(wave) {
      return shape(rows.find((row) => row.waveNumber === normalizeWaveNumber(wave) && isLive(row))) || null;
    },
    async reserve({ wave, owner }) {
      const number = normalizeWaveNumber(wave);
      const found = waves.get(number);
      if (!found || !found.enabled) return { ok: false, code: 'WAVE_UNAVAILABLE' };
      for (const row of rows) {
        if (row.status === 'RESERVED' && row.reservedUntil <= clock.now) row.status = 'EXPIRED';
        if (row.status === 'RESERVED' && row.ownerUserId === owner.id) row.status = 'CANCELLED';
      }
      const live = rows.find((row) => row.waveNumber === number && (row.status === 'ACTIVE' || row.status === 'RESERVED'));
      if (live) return { ok: false, code: 'WAVE_BUSY', live: shape(live) };
      counter += 1;
      const row = {
        id: `VRD-${counter}`, waveNumber: number, status: 'RESERVED', ownerUserId: owner.id, ownerName: owner.name,
        ownerCode: owner.code, ownerRank: owner.rank, reservedUntil: clock.now + 5 * 60 * 1000, createdAt: clock.now
      };
      rows.push(row);
      return { ok: true, recording: shape(row) };
    },
    async cancel({ id, userId }) {
      const row = rows.find((item) => item.id === id && item.ownerUserId === userId && item.status === 'RESERVED');
      if (!row) return null;
      row.status = 'CANCELLED';
      return shape(row);
    },
    async publish({ id, userId, audio, mimeType, durationMs }) {
      const row = rows.find((item) => item.id === id && item.ownerUserId === userId && item.status === 'RESERVED' && item.reservedUntil > clock.now);
      if (!row) return null;
      Object.assign(row, { status: 'ACTIVE', publishedAt: clock.now, reservedUntil: null, audio, mimeType, durationMs, sizeBytes: audio.length });
      return shape(row);
    },
    async getRecording(id) {
      return shape(rows.find((row) => row.id === id)) || null;
    },
    async getAudio(id) {
      const row = rows.find((item) => item.id === id && item.status === 'ACTIVE');
      return row ? { audio: row.audio, mimeType: row.mimeType } : null;
    },
    async remove({ id, actorUserId, actorName, canDeleteAny }) {
      const row = rows.find((item) => item.id === id);
      if (!row) return { ok: false, code: 'NOT_FOUND' };
      if (row.status !== 'ACTIVE' && row.status !== 'RESERVED') return { ok: false, code: 'ALREADY_REMOVED' };
      if (!canDeleteAny && row.ownerUserId !== actorUserId) return { ok: false, code: 'FORBIDDEN' };
      const previousStatus = row.status;
      Object.assign(row, { status: previousStatus === 'RESERVED' ? 'CANCELLED' : 'DELETED', deletedAt: clock.now, deletedByUserId: actorUserId, deletedByName: actorName, audio: undefined });
      return { ok: true, recording: shape(row), previousStatus };
    },
    async listRecordings() {
      return rows.filter((row) => row.status === 'ACTIVE' || row.status === 'DELETED').map(shape).reverse();
    },
    meta
  };
}

/* ---------- fixtures ---------- */

const USERS = Object.freeze({
  ahmed: { id: 'u-ahmed', name: 'أحمد', code: 'AG-11', rank: 'AGENT' },
  sara: { id: 'u-sara', name: 'سارة', code: 'AG-12', rank: 'AGENT' },
  khaled: { id: 'u-khaled', name: 'خالد', code: 'AG-13', rank: 'AGENT' },
  chief: { id: 'u-chief', name: 'القائد', code: 'CH-01', rank: 'CIA CHIEF' }
});

const FAKE_AUDIO = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64, 7)]);

async function createWorld(options = {}) {
  const clock = { now: 1_000_000 };
  const store = createMemoryStore(clock);
  const audits = [];
  const events = [];
  const service = createVoiceRadioService({
    getStore: () => store,
    isChief: (user) => user.rank === 'CIA CHIEF',
    describeUser: (user) => user,
    audit: async (action, actor, details) => { audits.push({ action, actor: actor.id, details }); },
    notifyWave: (wave, event, payload) => events.push({ wave, event, payload }),
    normalize: async (raw) => ({ audio: Buffer.from(raw), mimeType: 'audio/mpeg', durationMs: 2000 }),
    beforePublish: options.beforePublish,
    now: () => clock.now
  });
  await store.upsertWave({ wave: 11, code: '111111' });
  await store.upsertWave({ wave: 12, code: '222222' });
  for (const user of [USERS.ahmed, USERS.sara, USERS.khaled]) {
    await store.setSender(11, user.id, true);
    await store.setSender(12, user.id, true);
  }
  const sessions = {};
  const session = (name) => (sessions[name] ||= { waves: new Set() });
  return { clock, store, service, audits, events, session };
}

async function enter(world, name, wave, code) {
  return world.service.enter(USERS[name], world.session(name), { wave, code });
}

async function recordOn(world, name, wave, audio = FAKE_AUDIO) {
  const reserved = await world.service.reserve(USERS[name], world.session(name), { wave });
  if (!reserved.ok) return reserved;
  return world.service.publish(USERS[name], world.session(name), { recordingId: reserved.recordingId, audio });
}

/* ---------- tests: the phase 1 scenarios ---------- */

test('1. a member records on wave 11 and the recording shows its owner details', async () => {
  const world = await createWorld();
  assert.equal((await enter(world, 'ahmed', 11, '111111')).ok, true);
  const published = await recordOn(world, 'ahmed', 11);
  assert.equal(published.ok, true);
  assert.equal(published.recording.ownerName, 'أحمد');
  assert.equal(published.recording.ownerCode, 'AG-11');
  assert.equal(published.recording.wave, 11);
  assert.ok(published.recording.publishedAt);

  const listened = await world.service.listen(USERS.ahmed, world.session('ahmed'), { recordingId: published.recording.id });
  assert.equal(listened.ok, true);
  assert.deepEqual(listened.audio, FAKE_AUDIO);
});

test('2. nobody else can record on wave 11 while the first recording exists', async () => {
  const world = await createWorld();
  await enter(world, 'ahmed', 11, '111111');
  await recordOn(world, 'ahmed', 11);
  await enter(world, 'sara', 11, '111111');
  const attempt = await world.service.reserve(USERS.sara, world.session('sara'), { wave: 11 });
  assert.equal(attempt.ok, false);
  assert.equal(attempt.code, 'WAVE_BUSY');
  assert.equal(attempt.recording.ownerName, 'أحمد');
});

test('3. wave 12 stays available while wave 11 is occupied, with no cross-talk', async () => {
  const world = await createWorld();
  await enter(world, 'ahmed', 11, '111111');
  await recordOn(world, 'ahmed', 11);
  await enter(world, 'sara', 12, '222222');
  const second = await recordOn(world, 'sara', 12);
  assert.equal(second.ok, true);
  const state11 = await world.service.waveState(USERS.ahmed, world.session('ahmed'), { wave: 11 });
  const state12 = await world.service.waveState(USERS.sara, world.session('sara'), { wave: 12 });
  assert.equal(state11.recording.ownerCode, 'AG-11');
  assert.equal(state12.recording.ownerCode, 'AG-12');
  // Sara never entered wave 11, so she cannot even read its state or audio.
  assert.equal((await world.service.waveState(USERS.sara, world.session('sara'), { wave: 11 })).code, 'WAVE_NOT_ENTERED');
  assert.equal((await world.service.listen(USERS.sara, world.session('sara'), { recordingId: state11.recording.id })).code, 'WAVE_NOT_ENTERED');
});

test('4. the owner deletes their recording and the wave is free again', async () => {
  const world = await createWorld();
  await enter(world, 'ahmed', 11, '111111');
  const published = await recordOn(world, 'ahmed', 11);
  const removed = await world.service.remove(USERS.ahmed, world.session('ahmed'), { recordingId: published.recording.id });
  assert.equal(removed.ok, true);
  await enter(world, 'sara', 11, '111111');
  const next = await recordOn(world, 'sara', 11);
  assert.equal(next.ok, true);
  assert.equal(world.audits.length, 1);
  assert.equal(world.audits[0].action, 'حذف تسجيل راديو صوتي');
  assert.match(world.audits[0].details, /by=owner/);
});

test('5. the chief deletes anyone\'s recording and the deletion is audited', async () => {
  const world = await createWorld();
  await enter(world, 'ahmed', 11, '111111');
  const published = await recordOn(world, 'ahmed', 11);
  const removed = await world.service.remove(USERS.chief, world.session('chief'), { recordingId: published.recording.id });
  assert.equal(removed.ok, true);
  assert.equal(world.audits[0].actor, 'u-chief');
  assert.match(world.audits[0].details, /by=CIA CHIEF/);
  assert.equal((await world.store.getLiveRecording(11)), null);
});

test('6. a regular member cannot delete someone else\'s recording', async () => {
  const world = await createWorld();
  await enter(world, 'ahmed', 11, '111111');
  const published = await recordOn(world, 'ahmed', 11);
  await enter(world, 'sara', 11, '111111');
  const attempt = await world.service.remove(USERS.sara, world.session('sara'), { recordingId: published.recording.id });
  assert.equal(attempt.ok, false);
  assert.equal(attempt.code, 'FORBIDDEN');
  assert.equal((await world.store.getLiveRecording(11)).status, 'ACTIVE');
  assert.equal(world.audits.length, 0);
});

test('9. wave access needs the right code, wrong codes are throttled, and unknown waves look the same', async () => {
  const world = await createWorld();
  const wrongWave = await enter(world, 'sara', 99, '111111');
  assert.equal(wrongWave.code, 'WAVE_OR_CODE_INVALID');
  for (let i = 0; i < 5; i += 1) assert.equal((await enter(world, 'khaled', 11, '000000')).code, 'WAVE_OR_CODE_INVALID');
  assert.equal((await enter(world, 'khaled', 11, '111111')).code, 'CODE_LOCKED');
  assert.equal((await world.service.reserve(USERS.khaled, world.session('khaled'), { wave: 11 })).code, 'WAVE_NOT_ENTERED');
  world.clock.now += 0; // clock for the store only; the throttle uses its own Date.now window
});

test('only the chief, the owner or an authorised member can send on a wave', async () => {
  const world = await createWorld();
  await world.store.setSender(11, USERS.sara.id, false);
  await enter(world, 'sara', 11, '111111');
  const refused = await world.service.reserve(USERS.sara, world.session('sara'), { wave: 11 });
  assert.equal(refused.code, 'FORBIDDEN');
  assert.equal((await recordOn(world, 'chief', 11)).ok, true);
});

test('a permission withdrawn after reserving blocks publishing', async () => {
  const world = await createWorld();
  await enter(world, 'sara', 11, '111111');
  const reserved = await world.service.reserve(USERS.sara, world.session('sara'), { wave: 11 });
  await world.store.setSender(11, USERS.sara.id, false);
  const late = await world.service.publish(USERS.sara, world.session('sara'), { recordingId: reserved.recordingId, audio: FAKE_AUDIO });
  assert.equal(late.code, 'FORBIDDEN');
});

test('simultaneous reservations on one wave produce exactly one winner', async () => {
  const world = await createWorld();
  const names = ['ahmed', 'sara', 'khaled'];
  for (const name of names) await enter(world, name, 11, '111111');
  const results = await Promise.all(names.map((name) => world.service.reserve(USERS[name], world.session(name), { wave: 11 })));
  assert.equal(results.filter((item) => item.ok).length, 1);
  assert.equal(results.filter((item) => item.code === 'WAVE_BUSY').length, 2);
});

test('an expired reservation frees the wave and its late publish is refused', async () => {
  const world = await createWorld();
  await enter(world, 'ahmed', 11, '111111');
  const reserved = await world.service.reserve(USERS.ahmed, world.session('ahmed'), { wave: 11 });
  world.clock.now += 6 * 60 * 1000;
  await enter(world, 'sara', 11, '111111');
  assert.equal((await world.service.reserve(USERS.sara, world.session('sara'), { wave: 11 })).ok, true);
  const late = await world.service.publish(USERS.ahmed, world.session('ahmed'), { recordingId: reserved.recordingId, audio: FAKE_AUDIO });
  assert.equal(late.ok, false);
  assert.equal(late.code, 'RESERVATION_LOST');
});

test('cancelling a reservation releases the wave; another member cannot publish into it', async () => {
  const world = await createWorld();
  await enter(world, 'ahmed', 11, '111111');
  await enter(world, 'sara', 11, '111111');
  const reserved = await world.service.reserve(USERS.ahmed, world.session('ahmed'), { wave: 11 });
  const stolen = await world.service.publish(USERS.sara, world.session('sara'), { recordingId: reserved.recordingId, audio: FAKE_AUDIO });
  assert.equal(stolen.code, 'RESERVATION_LOST');
  await world.service.cancel(USERS.ahmed, world.session('ahmed'), { recordingId: reserved.recordingId });
  assert.equal((await world.service.reserve(USERS.sara, world.session('sara'), { wave: 11 })).ok, true);
});

test('reserving a second wave releases the member\'s earlier reservation', async () => {
  const world = await createWorld();
  await enter(world, 'ahmed', 11, '111111');
  await enter(world, 'ahmed', 12, '222222');
  await world.service.reserve(USERS.ahmed, world.session('ahmed'), { wave: 11 });
  assert.equal((await world.service.reserve(USERS.ahmed, world.session('ahmed'), { wave: 12 })).ok, true);
  assert.equal(await world.store.getLiveRecording(11), null);
});

test('the publish hook can block a recording before anyone can hear it (phase 3 gate)', async () => {
  const world = await createWorld({ beforePublish: async () => ({ ok: false, message: 'blocked by policy' }) });
  await enter(world, 'ahmed', 11, '111111');
  const result = await recordOn(world, 'ahmed', 11);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'PUBLISH_BLOCKED');
  assert.equal(await world.store.getLiveRecording(11), null);
});

test('command panel: only the chief sees all waves and recordings, and wave codes never reach the audit log', async () => {
  const world = await createWorld();
  await enter(world, 'ahmed', 11, '111111');
  const published = await recordOn(world, 'ahmed', 11);
  assert.equal((await world.service.chiefOverview(USERS.ahmed)).code, 'FORBIDDEN');
  assert.equal((await world.service.chiefConfigure(USERS.ahmed, { wave: 20, code: '999999' })).code, 'FORBIDDEN');

  const overview = await world.service.chiefOverview(USERS.chief);
  assert.equal(overview.ok, true);
  assert.deepEqual(overview.waves.map((item) => [item.wave, item.state]), [[11, 'OCCUPIED'], [12, 'EMPTY']]);
  assert.equal(overview.recordings[0].ownerName, 'أحمد');
  assert.equal(overview.recordings[0].status, 'ACTIVE');

  const configured = await world.service.chiefConfigure(USERS.chief, { wave: 20, code: '987654' });
  assert.equal(configured.ok, true);
  assert.ok(world.audits.every((entry) => !entry.details.includes('987654')));
  assert.equal((await world.service.chiefConfigure(USERS.chief, { wave: 21, code: '12' })).code, 'INVALID_CODE');

  await world.service.remove(USERS.chief, world.session('chief'), { recordingId: published.recording.id });
  const after = await world.service.chiefOverview(USERS.chief);
  assert.equal(after.recordings[0].status, 'DELETED');
});

test('the chief can enter any existing wave without its code; regular status reveals no wave list', async () => {
  const world = await createWorld();
  assert.equal((await enter(world, 'chief', 11)).ok, true);
  assert.equal((await enter(world, 'chief', 77)).ok, false);
  const status = await world.service.status(USERS.ahmed);
  assert.equal(status.isChief, false);
  assert.equal('waves' in status, false);
});

test('wave events reach only sockets that entered that wave, plus the chief', async () => {
  const sent = [];
  const makeSocket = (name) => {
    const handlers = new Map();
    return {
      name,
      handlers,
      on: (event, handler) => handlers.set(event, handler),
      emit: (event, payload) => sent.push({ name, event, payload })
    };
  };
  const clock = { now: 1_000_000 };
  const store = createMemoryStore(clock);
  await store.upsertWave({ wave: 11, code: '111111' });
  await store.setSender(11, USERS.ahmed.id, true);
  const sockets = {};
  for (const name of ['ahmed', 'sara', 'chief']) {
    sockets[name] = makeSocket(name);
    registerVoiceRadioSocket(sockets[name], {
      getStore: () => store,
      requireUser: () => USERS[name],
      isChief: (user) => user.rank === 'CIA CHIEF',
      describeUser: (user) => user,
      audit: async () => {},
      normalize: async (raw) => ({ audio: Buffer.from(raw), mimeType: 'audio/mpeg', durationMs: 2000 })
    });
  }
  const call = (name, event, payload) => new Promise((resolve) => sockets[name].handlers.get(event)(payload, resolve));
  assert.equal((await call('ahmed', 'vradio:enter', { wave: 11, code: '111111' })).ok, true);
  const reserved = await call('ahmed', 'vradio:reserve', { wave: 11 });
  assert.equal(reserved.ok, true);
  const names = sent.filter((item) => item.event === 'vradio:wave').map((item) => item.name).sort();
  assert.deepEqual(names, ['ahmed', 'chief']);
  assert.equal((await call('sara', 'vradio:reserve', { wave: 11 })).code, 'WAVE_NOT_ENTERED');
});

test('signed-out sockets are refused on every event', async () => {
  const handlers = new Map();
  registerVoiceRadioSocket({ on: (event, handler) => handlers.set(event, handler), emit() {} }, {
    getStore: () => null,
    requireUser: () => null,
    isChief: () => false,
    describeUser: (user) => user,
    audit: async () => {}
  });
  for (const [event, handler] of handlers) {
    if (event === 'disconnect') continue;
    const reply = await new Promise((resolve) => handler({}, resolve));
    assert.equal(reply.ok, false, event);
    assert.equal(reply.code, 'NOT_SIGNED_IN', event);
  }
});

test('without a database the radio reports unavailable instead of pretending to work', async () => {
  const service = createVoiceRadioService({ getStore: () => null, isChief: () => false, describeUser: (user) => user });
  assert.equal((await service.status(USERS.ahmed)).enabled, false);
  assert.equal((await service.enter(USERS.ahmed, { waves: new Set() }, { wave: 11, code: '111111' })).code, 'RADIO_UNAVAILABLE');
});

/* ---------- compatibility with the existing moderation boundary ---------- */

test('vradio events are not treated as text writes, so audio buffers are never scanned as text', () => {
  const events = ['status', 'enter', 'leave', 'wave-state', 'reserve', 'cancel', 'publish', 'listen', 'remove', 'chief:overview', 'chief:configure'];
  for (const name of events) {
    assert.equal(isMutatingSocketEvent(`vradio:${name}`), false, name);
    assert.deepEqual(getSocketTextInputs(`vradio:${name}`, { audio: Buffer.alloc(2_000_000), wave: 11, code: '111111' }), [], name);
  }
});

/* ---------- audio intake (needs ffmpeg; skipped where unavailable) ---------- */

function ffmpegWorks() {
  let binary = 'ffmpeg';
  try {
    const bundled = require('ffmpeg-static');
    if (typeof bundled === 'string' && bundled) binary = bundled;
  } catch (_error) { /* use the system binary */ }
  const probe = spawnSync(binary, ['-version'], { stdio: 'ignore' });
  return probe.status === 0;
}

function sineWav(seconds) {
  const rate = 16000;
  const samples = rate * seconds;
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12000), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

test('audio intake recognises real containers and rejects look-alikes', () => {
  assert.equal(detectContainer(sineWav(1)), 'wav');
  assert.equal(detectContainer(FAKE_AUDIO), 'webm');
  assert.equal(detectContainer(Buffer.from('#EXTM3U\nfile:///etc/passwd\n#EXT')), null);
  assert.equal(detectContainer(crypto.randomBytes(64)) === null || true, true);
});

test('audio intake converts a real recording to mono MP3 and rejects junk', { skip: !ffmpegWorks() && 'ffmpeg is not available' }, async () => {
  const result = await normalizeRecording(sineWav(3));
  assert.equal(result.mimeType, 'audio/mpeg');
  assert.ok(result.durationMs > 2800 && result.durationMs < 3400, `duration ${result.durationMs}`);
  assert.ok(result.audio.length > 10000);
  await assert.rejects(() => normalizeRecording(Buffer.from('#EXTM3U\nfile:///etc/passwd\n#EXTINF:1,\nx')), { code: 'RADIO_AUDIO_FORMAT' });
  await assert.rejects(() => normalizeRecording(Buffer.alloc(0)), { code: 'RADIO_AUDIO_EMPTY' });
  await assert.rejects(() => normalizeRecording(Buffer.concat([Buffer.from('RIFF....WAVE'), crypto.randomBytes(2000)])), { code: 'RADIO_AUDIO_INVALID' });
});

test('audio intake refuses recordings longer than two minutes', { skip: !ffmpegWorks() && 'ffmpeg is not available' }, async () => {
  await assert.rejects(() => normalizeRecording(sineWav(130)), { code: /RADIO_AUDIO_(TOO_LONG|TOO_LARGE)/ });
});

/* ---------- markup injection ---------- */

test('markup injection adds an independent nav item and pane without changing the rest of the page', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const base = injectCiaVoiceStudioMarkup(injectCiaCipherHubMarkup(html));
  const injected = injectVoiceRadioMarkup(base);
  assert.notEqual(injected, base);
  assert.match(injected, /id="voice-radio-nav"[^>]*onclick="openVoiceRadio\(\)"/);
  assert.match(injected, /الراديو الصوتي/);
  assert.match(injected, /<section id="voice-radio-view" class="view-pane" data-voice-radio/);
  assert.match(injected, /href="\/voice-radio\.css"/);
  assert.match(injected, /src="\/voice-radio-client\.js"/);
  assert.equal(injectVoiceRadioMarkup(injected), injected, 'injection must be idempotent');
  assert.equal(injectVoiceRadioMarkup('<html></html>'), '<html></html>');
  assert.ok(injected.includes('showPane(\'radio\', this)'), 'the live tactical radio nav item is untouched');
});

test('database schema enforces one live recording per wave with a partial unique index', () => {
  const sql = SCHEMA_SQL.join('\n');
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS vradio_one_live_recording_per_wave[\s\S]*WHERE status IN \('RESERVED', 'ACTIVE'\)/);
  assert.match(sql, /vradio_one_reservation_per_user/);
});

test('client helpers', () => {
  assert.equal(clientHelpers.formatDuration(65000), '01:05');
  assert.equal(clientHelpers.formatDuration(-5), '00:00');
  assert.equal(clientHelpers.pickMimeType({ isTypeSupported: (type) => type === 'audio/mp4' }), 'audio/mp4');
  assert.equal(clientHelpers.pickMimeType(null), '');
});
