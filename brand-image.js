'use strict';
// One central official image. Uploads live in PostgreSQL (local files without DATABASE_URL);
// existing image URLs serve the current one, so pages and templates need no copies.
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const WIKI = 'https://upload.wikimedia.org/wikipedia/commons/2/25/Seal_of_the_Central_Intelligence_Agency.svg';
const PATHS = ['/brand-image', '/brand-seal.jpg', '/blackridge-push-icon-192.png', '/blackridge-push-icon-512.png'];
const MAX = 4 * 1024 * 1024;

function sniff(b) {
  if (b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (b.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}
function createStore({ databaseUrl, dir }) {
  if (databaseUrl) {
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: databaseUrl, max: 2 });
    const ready = pool.query('CREATE TABLE IF NOT EXISTS blackridge_brand_images (id TEXT PRIMARY KEY, data BYTEA NOT NULL)');
    ready.catch(() => {});
    return {
      put: async (id, data) => { await ready; await pool.query('INSERT INTO blackridge_brand_images VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [id, data]); },
      get: async (id) => { await ready; const r = await pool.query('SELECT data FROM blackridge_brand_images WHERE id=$1', [id]); return r.rows[0]?.data; }
    };
  }
  return {
    put: async (id, data) => { await fs.mkdir(dir, { recursive: true }); await fs.writeFile(path.join(dir, id), data); },
    get: async (id) => fs.readFile(path.join(dir, id)).catch(() => null)
  };
}
const currentId = (state) => state?.settings?.brandImage?.id || null;

function middleware(getState, store) {
  let cache = {};
  return async (req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method) || !PATHS.includes(req.path)) return next();
    try {
      const id = currentId(getState());
      if (!id) return req.path === '/brand-image' ? res.redirect(302, WIKI) : next();
      if (cache.id !== id) cache = { id, data: await store.get(id) };
      if (!cache.data) return next();
      res.set({ 'Content-Type': sniff(cache.data), 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
      return res.send(cache.data);
    } catch (e) { return next(e); }
  };
}
// action: { data: Buffer } uploads, { restore: true } returns to the previous image (null = original).
async function change(state, store, action) {
  const old = state.settings?.brandImage || { id: null };
  let id;
  if (action.restore) {
    if (!('previous' in old)) throw new Error('لا توجد صورة سابقة.');
    id = old.previous;
  } else {
    const data = action.data;
    if (!Buffer.isBuffer(data) || !data.length || data.length > MAX) throw new Error('حجم الصورة يجب ألا يتجاوز 4MB.');
    if (!sniff(data)) throw new Error('الصيغ المدعومة: PNG وJPG وWEBP.');
    id = crypto.createHash('sha256').update(data).digest('hex');
    if (id === old.id) throw new Error('هذه هي الصورة الحالية.');
    await store.put(id, data);
  }
  state.settings = { ...state.settings, brandImage: { id, previous: old.id } };
  return { from: old.id, to: id };
}
function register(socket, { store, requireSocketUser, isChief, getState, saveState, addAuditLog, ok, no, broadcast }) {
  socket.on('brandImage:change', async (payload, cb) => {
    if (typeof cb !== 'function') return;
    const actor = requireSocketUser(socket);
    if (!actor || !isChief(actor)) return no(cb, 'متاح لـ CIA CHIEF فقط.');
    const state = getState();
    const before = state.settings;
    try {
      const { from, to } = await change(state, store, payload || {});
      const label = (id) => (id ? id.slice(0, 12) : 'الأصلية');
      try {
        addAuditLog('BRAND_IMAGE_CHANGED', actor, null, 'تغيير صورة الموقع من ' + label(from) + ' إلى ' + label(to));
        await saveState();
      } catch (_e) { state.settings = before; throw new Error('تعذر الحفظ.'); }
      broadcast('identity:changed', {});
      ok(cb, {});
    } catch (e) { no(cb, e.message); }
  });
}
module.exports = { createStore, middleware, register, change, currentId, sniff, WIKI };
