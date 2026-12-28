'use strict';
// WebRTC audio never reaches the server, so the speaker's browser records its own PTT audio and uploads numbered parts.
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

function createStore({ databaseUrl, dir }) {
  if (databaseUrl) {
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: databaseUrl, max: 3 });
    const ready = pool.query(`CREATE TABLE IF NOT EXISTS radio_archive (id TEXT PRIMARY KEY, meta JSONB NOT NULL);
      CREATE TABLE IF NOT EXISTS radio_archive_parts (id TEXT, seq INT, data BYTEA NOT NULL, PRIMARY KEY (id, seq))`);
    ready.catch(() => {});
    const q = async (sql, args) => { await ready; return (await pool.query(sql, args)).rows; };
    return {
      save: (m) => q('INSERT INTO radio_archive VALUES ($1,$2) ON CONFLICT (id) DO UPDATE SET meta=$2', [m.id, m]),
      get: async (id) => (await q('SELECT meta FROM radio_archive WHERE id=$1', [id]))[0]?.meta,
      list: async () => (await q("SELECT meta FROM radio_archive ORDER BY meta->>'startedAt' DESC LIMIT 500")).map((r) => r.meta),
      put: (id, seq, data) => q('INSERT INTO radio_archive_parts VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [id, seq, data]),
      parts: async (id) => q('SELECT seq, data FROM radio_archive_parts WHERE id=$1 ORDER BY seq', [id]),
      remove: async (id) => { await q('DELETE FROM radio_archive_parts WHERE id=$1', [id]); await q('DELETE FROM radio_archive WHERE id=$1', [id]); }
    };
  }
  const file = (name) => path.join(dir, name);
  const names = async () => fs.readdir(dir).catch(() => []);
  const write = async (name, data) => { await fs.mkdir(dir, { recursive: true }); await fs.writeFile(file(name), data); };
  const get = async (id) => fs.readFile(file(id + '.json'), 'utf8').then(JSON.parse, () => undefined);
  return {
    save: (m) => write(m.id + '.json', JSON.stringify(m)),
    get,
    list: async () => (await Promise.all((await names()).filter((n) => n.endsWith('.json')).map((n) => get(n.slice(0, -5))))).sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
    put: (id, seq, data) => write(id + '.' + seq + '.part', data),
    parts: async (id) => Promise.all((await names()).filter((n) => n.startsWith(id + '.') && n.endsWith('.part')).map((n) => Number(n.split('.')[1])).sort((a, b) => a - b).map(async (seq) => ({ seq, data: await fs.readFile(file(id + '.' + seq + '.part')) }))),
    remove: async (id) => Promise.all((await names()).filter((n) => n.startsWith(id + '.')).map((n) => fs.unlink(file(n))))
  };
}

function createArchive(store) {
  const live = new Map(); // socketId+channel -> recording id
  let queue = Promise.resolve(); // serialises metadata updates
  const serial = (fn) => { const run = queue.then(fn); queue = run.catch((e) => console.error('radio archive:', e.message)); return run; };
  function speaker(channel, talker, active, user, emit) {
    const key = talker.socketId + '|' + channel;
    if (active) {
      const meta = { id: crypto.randomUUID(), userId: user?.id, name: user?.name || '', code: talker.userCode, rank: talker.rank, channel, startedAt: new Date().toISOString(), endedAt: null, total: null, parts: 0, size: 0 };
      live.set(key, meta.id);
      return serial(async () => { await store.save(meta); emit('radio:archive:begin', { id: meta.id }); });
    }
    const id = live.get(key);
    live.delete(key);
    if (!id) return queue;
    return serial(async () => {
      const meta = await store.get(id);
      if (meta) await store.save({ ...meta, endedAt: new Date().toISOString() });
      emit('radio:archive:end', { id });
    });
  }
  // Part (seq + data) or the final count (total) from the member who spoke.
  const upload = (userId, { id, seq, data, total }) => serial(async () => {
    const meta = await store.get(String(id));
    if (!meta || meta.userId !== userId) throw new Error('غير مصرح.');
    if (Number.isInteger(total)) return store.save({ ...meta, total });
    if (!Number.isInteger(seq) || seq < 0 || seq > 2000 || !Buffer.isBuffer(data) || data.length > 900000) throw new Error('جزء غير صالح.');
    await store.put(meta.id, seq, data);
    const parts = await store.parts(meta.id);
    return store.save({ ...meta, parts: parts.length, size: parts.reduce((n, p) => n + p.data.length, 0) });
  });
  const complete = (m) => Boolean(m.endedAt && m.total > 0 && m.parts === m.total);
  return { speaker, upload, complete };
}

function register(socket, { archive, store, requireSocketUser, isChief, addAuditLog, saveState }) {
  const handle = (event, chiefOnly, fn) => socket.on(event, async (payload, cb) => {
    if (typeof cb !== 'function') return;
    const actor = requireSocketUser(socket);
    if (!actor || (chiefOnly && !isChief(actor))) return cb({ ok: false, message: 'غير مصرح.' });
    try { cb({ ok: true, ...(await fn(actor, payload || {})) }); } catch (e) { cb({ ok: false, message: e.message }); }
  });
  const audit = (actor, type, m) => { addAuditLog(type, actor, null, type + ' ' + m.channel + ' ' + m.code + ' ' + m.startedAt); saveState(); };
  const find = async (id) => { const m = await store.get(String(id)); if (!m) throw new Error('التسجيل غير موجود.'); return m; };
  handle('radio:archive:upload', false, async (actor, p) => { await archive.upload(actor.id, p); return {}; });
  handle('radio:archive:list', true, async () => ({ items: (await store.list()).map((m) => ({ ...m, complete: archive.complete(m) })) }));
  handle('radio:archive:audio', true, async (actor, p) => {
    const m = await find(p.id);
    const parts = await store.parts(m.id);
    const whole = parts.filter((part, i) => part.seq === i); // stop at the first gap
    audit(actor, p.download ? 'RADIO_DOWNLOAD' : 'RADIO_LISTEN', m);
    return { data: Buffer.concat(whole.map((x) => x.data)) };
  });
  handle('radio:archive:delete', true, async (actor, p) => { const m = await find(p.id); await store.remove(m.id); audit(actor, 'RADIO_DELETE', m); return {}; });
}
module.exports = { createStore, createArchive, register };
