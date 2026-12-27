'use strict';
// Display names only. Rank IDs, permissions and member records are never modified.
const { validateSiteName } = require('./site-name');
const DEFAULT_SECTOR = 'CIA';
const DEFAULT_TITLES = Object.freeze({ 'CIA CHIEF': 'CIA CHIEF', 'SUPREME COMMANDER': 'Senior Commander CIA', 'HIGH COMMANDER': 'High Commander', AGENT: 'Agent' });
const DESCRIPTIONS = { 'CIA CHIEF': 'قائد القطاع (المستوى 4)', 'SUPREME COMMANDER': 'المستوى 3', 'HIGH COMMANDER': 'المستوى 2', AGENT: 'المستوى 1' };

function identity(state) {
  const s = (state && state.settings) || {};
  return { changedAt: ((s.identityHistory || [])[0] || {}).at || null, sector: s.sectorName || DEFAULT_SECTOR, titles: { ...DEFAULT_TITLES, ...(s.rankTitles || {}) } };
}
let reader = () => null;
const configure = (fn) => { reader = fn; };
// Display form of server-generated text (push notifications). Stored records are not touched.
function rename(text) {
  const { sector, titles } = identity(reader());
  const map = new Map();
  for (const [id, title] of Object.entries(titles)) {
    if (title === DEFAULT_TITLES[id]) continue;
    for (const form of [DEFAULT_TITLES[id], id]) map.set(form, title);
  }
  if (sector !== DEFAULT_SECTOR) map.set(DEFAULT_SECTOR, sector);
  if (!map.size) return String(text);
  const keys = [...map.keys()].sort((a, b) => b.length - a.length);
  return String(text).replace(new RegExp('\\b(?:' + keys.join('|') + ')\\b', 'g'), (m) => map.get(m));
}
function suggest(state, sector) {
  const now = identity(state);
  const word = new RegExp('(?<![\\p{L}\\p{N}])' + now.sector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\p{L}\\p{N}])', 'giu');
  return Object.fromEntries(Object.entries(now.titles).map(([id, t]) => [id, t.replace(word, () => sector)]));
}
function check(value) {
  const r = validateSiteName(value);
  if (!r.ok) throw new Error(r.message);
  return r.name;
}
// Mutates state.settings and appends to the history log. Returns false if nothing changed.
function apply(state, actor, { sector, titles }) {
  const now = identity(state);
  const nextSector = sector == null ? now.sector : check(sector);
  const next = { ...now.titles };
  for (const [id, title] of Object.entries(titles || {})) {
    if (!Object.hasOwn(DEFAULT_TITLES, id)) throw new Error('رتبة غير معروفة.');
    next[id] = check(title);
  }
  if (new Set(Object.values(next).map((t) => t.toLowerCase())).size !== Object.keys(next).length) throw new Error('لا يمكن أن تحمل رتبتان المسمى نفسه.');
  const base = { by: actor.id, byName: actor.name || actor.publicCode || actor.id, at: new Date().toISOString() };
  const log = [];
  if (nextSector !== now.sector) log.push({ ...base, type: 'sector', from: now.sector, to: nextSector });
  for (const id of Object.keys(next)) if (next[id] !== now.titles[id]) log.push({ ...base, type: 'rank', rankId: id, from: now.titles[id], to: next[id] });
  if (!log.length) return false;
  state.settings = { ...state.settings, sectorName: nextSector, rankTitles: next, identityHistory: [...((state.settings || {}).identityHistory || []), ...log] };
  return true;
}
function register(socket, { requireSocketUser, isChief, normalizeRank, getState, saveState, ok, no, broadcast }) {
  const chief = (cb) => {
    const actor = requireSocketUser(socket);
    if (actor && isChief(actor)) return actor;
    no(cb, 'متاح لقائد القطاع الأعلى فقط.');
    return null;
  };
  socket.on('identity:get', (payload, cb) => {
    if (typeof cb !== 'function' || !chief(cb)) return;
    const state = getState();
    const users = (state.cia_users || []);
    const members = {};
    for (const u of users) { const id = normalizeRank(u.rank); members[id] = (members[id] || 0) + 1; }
    const sector = payload && payload.sector;
    ok(cb, { ...identity(state), members, descriptions: DESCRIPTIONS, suggested: sector ? suggest(state, String(sector).trim()) : null, history: ((state.settings || {}).identityHistory || []).slice(-50).reverse() });
  });
  socket.on('identity:save', async (payload, cb) => {
    if (typeof cb !== 'function') return;
    const actor = chief(cb);
    if (!actor) return;
    const state = getState();
    const before = state.settings;
    try {
      if (apply(state, actor, payload || {})) {
        try { await saveState(); } catch (_e) { state.settings = before; throw new Error('تعذر الحفظ.'); }
        broadcast('identity:changed', {});
      }
      ok(cb, identity(state));
    } catch (e) { no(cb, e.message); }
  });
}
module.exports = { configure, rename, DEFAULT_TITLES, identity, suggest, apply, register };
