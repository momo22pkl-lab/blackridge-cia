'use strict';

const crypto = require('node:crypto');

const CATALOG = Object.freeze([
  Object.freeze({ key: 'operations.manage', system: 'العمليات', label: 'إدارة العمليات', grantable: true }),
  Object.freeze({ key: 'battalions.manage', system: 'الكتائب', label: 'إدارة الكتائب', grantable: true })
]);
const PERMISSION_KEYS = new Set(CATALOG.map(({ key }) => key));
const MAX_AUDIT_ENTRIES = 200;
const MAX_TITLES = 100;

function uniqueKnownKeys(values, allowed = PERMISSION_KEYS) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter((value) => typeof value === 'string' && allowed.has(value)))];
}

function createPermissionCenter({ getState, save, isChief, getActor, notify = () => {} } = {}) {
  if (typeof getState !== 'function' || typeof save !== 'function' ||
      typeof isChief !== 'function' || typeof getActor !== 'function') {
    throw new TypeError('Permission center dependencies are required.');
  }

  function data() {
    const state = getState();
    if (!state || typeof state !== 'object') throw new TypeError('Application state is unavailable.');
    if (!state.permissionCenter || typeof state.permissionCenter !== 'object' || Array.isArray(state.permissionCenter)) {
      state.permissionCenter = {};
    }
    const store = state.permissionCenter;
    if (!store.members || typeof store.members !== 'object' || Array.isArray(store.members)) store.members = {};
    if (!store.titles || typeof store.titles !== 'object' || Array.isArray(store.titles)) store.titles = {};
    if (!Array.isArray(store.audit)) store.audit = [];
    return store;
  }

  function memberRecord(user) {
    const store = data();
    const record = store.members[String(user?.id || '')] || {};
    const titles = Array.isArray(record.titles)
      ? record.titles.filter((id) => Object.prototype.hasOwnProperty.call(store.titles, id))
      : [];
    return {
      titles: [...new Set(titles)],
      grant: uniqueKnownKeys(record.grant),
      deny: uniqueKnownKeys(record.deny)
    };
  }

  function granted(user, key) {
    if (!user || !PERMISSION_KEYS.has(key) || isChief(user)) return false;
    const member = memberRecord(user);
    if (member.deny.includes(key)) return false;
    if (member.grant.includes(key)) return true;
    const store = data();
    return member.titles.some((id) => uniqueKnownKeys(store.titles[id]?.permissions).includes(key));
  }

  function denied(user, key) {
    if (!user || !PERMISSION_KEYS.has(key) || isChief(user)) return false;
    return memberRecord(user).deny.includes(key);
  }

  function snapshot(users) {
    const store = data();
    const safeUsers = (Array.isArray(users) ? users : []).filter((user) => user && typeof user.id === 'string')
      .map((user) => ({
        id: user.id,
        name: String(user.identity?.fullName || user.name || '').slice(0, 120),
        code: String(user.publicCode || user.code || '').slice(0, 100),
        rank: String(user.rank || '').slice(0, 80)
      }));
    const members = {};
    for (const user of safeUsers) {
      const current = store.members[user.id];
      if (current) members[user.id] = memberRecord({ id: user.id });
    }
    const titles = {};
    for (const [id, title] of Object.entries(store.titles)) {
      titles[id] = {
        name: String(title?.name || '').slice(0, 60),
        permissions: uniqueKnownKeys(title?.permissions)
      };
    }
    return {
      users: safeUsers,
      members,
      titles,
      catalog: CATALOG,
      audit: store.audit.slice(0, MAX_AUDIT_ENTRIES)
    };
  }

  function recordAudit(actor, action, target, before, after) {
    const store = data();
    store.audit.unshift({
      action,
      target,
      byName: String(actor.identity?.fullName || actor.name || '').slice(0, 120),
      at: new Date().toISOString(),
      before,
      after
    });
    store.audit.length = Math.min(store.audit.length, MAX_AUDIT_ENTRIES);
  }

  function respond(cb, result) {
    if (typeof cb === 'function') cb(result);
    return result;
  }

  async function persist(cb, result) {
    try {
      await save();
      respond(cb, { ok: true, ...result });
      return true;
    } catch (error) {
      respond(cb, { ok: false, message: error?.message || 'تعذر حفظ تغييرات الصلاحيات.' });
      return false;
    }
  }

  function attach(socket, getUsers) {
    if (!socket || typeof socket.on !== 'function' || typeof getUsers !== 'function') {
      throw new TypeError('A Socket.IO socket and user provider are required.');
    }
    const onRequest = (handler) => (payload, cb) => {
      const actor = getActor(socket);
      if (!actor || !isChief(actor)) return respond(cb, { ok: false, message: 'إدارة الصلاحيات متاحة للقائد فقط.' });
      return handler(actor, payload || {}, cb);
    };
    socket.on('perm:get', onRequest((_actor, _payload, cb) => respond(cb, { ok: true, ...snapshot(getUsers()) })));
    socket.on('perm:member:save', onRequest(async (actor, payload, cb) => {
      const users = getUsers();
      const target = Array.isArray(users) ? users.find((user) => String(user?.id) === String(payload.userId || '')) : null;
      if (!target) return respond(cb, { ok: false, message: 'لم يتم العثور على العضو.' });
      if (isChief(target)) return respond(cb, { ok: false, message: 'لا يمكن تعديل صلاحيات حساب القائد.' });

      const store = data();
      const id = String(target.id);
      const before = store.members[id] ? memberRecord(target) : { titles: [], grant: [], deny: [] };
      const titles = Array.isArray(payload.titles)
        ? [...new Set(payload.titles.filter((titleId) => Object.prototype.hasOwnProperty.call(store.titles, titleId)))]
        : [];
      const grant = uniqueKnownKeys(payload.grant);
      const deny = uniqueKnownKeys(payload.deny);
      const after = { titles, grant, deny };
      store.members[id] = after;
      recordAudit(actor, 'member:save', id, before, after);
      if (await persist(cb, snapshot(users))) {
        notify(target, actor, CATALOG.filter(({ key }) => granted(target, key)).map(({ label }) => label));
      }
    }));
    socket.on('perm:title:save', onRequest(async (actor, payload, cb) => {
      const store = data();
      const id = String(payload.id || '') || crypto.randomUUID();
      if (!/^[\w-]{1,80}$/.test(id)) return respond(cb, { ok: false, message: 'معرّف المسمى غير صالح.' });
      if (!store.titles[id] && Object.keys(store.titles).length >= MAX_TITLES) {
        return respond(cb, { ok: false, message: 'تم بلوغ الحد الأقصى للمسميات.' });
      }
      const name = String(payload.name || '').trim().slice(0, 60);
      if (!name) return respond(cb, { ok: false, message: 'أدخل اسم المسمى الوظيفي.' });
      const duplicate = Object.entries(store.titles).some(([otherId, title]) =>
        otherId !== id && String(title?.name || '').trim().toLocaleLowerCase() === name.toLocaleLowerCase());
      if (duplicate) return respond(cb, { ok: false, message: 'يوجد مسمى آخر بالاسم نفسه.' });
      const before = store.titles[id] ? { ...store.titles[id] } : null;
      const after = { name, permissions: uniqueKnownKeys(payload.permissions) };
      store.titles[id] = after;
      for (const member of Object.values(store.members)) {
        if (member && Array.isArray(member.titles)) {
          member.titles = [...new Set(member.titles.filter((titleId) =>
            Object.prototype.hasOwnProperty.call(store.titles, titleId)))];
        }
      }
      recordAudit(actor, 'title:save', id, before, after);
      await persist(cb, snapshot(getUsers()));
    }));
    socket.on('perm:title:delete', onRequest(async (actor, payload, cb) => {
      const id = String(payload.id || '');
      const store = data();
      if (!Object.prototype.hasOwnProperty.call(store.titles, id)) {
        return respond(cb, { ok: false, message: 'المسمى غير موجود.' });
      }
      const before = store.titles[id];
      delete store.titles[id];
      for (const member of Object.values(store.members)) {
        if (member && Array.isArray(member.titles)) member.titles = member.titles.filter((titleId) => titleId !== id);
      }
      recordAudit(actor, 'title:delete', id, before, null);
      await persist(cb, snapshot(getUsers()));
    }));
  }

  function route(app) {
    if (!app || typeof app.get !== 'function') throw new TypeError('An Express application is required.');
    app.get('/api/permission-center/catalog', (_req, res) => res.json({ catalog: CATALOG }));
  }

  return { attach, denied, granted, route };
}

module.exports = { createPermissionCenter };
