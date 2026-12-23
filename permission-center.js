'use strict';

const crypto = require('node:crypto');

const CATALOG = Object.freeze([
  Object.freeze({ key: 'operations.manage', system: 'العمليات', label: 'إدارة العمليات', grantable: true }),
  Object.freeze({ key: 'battalions.manage', system: 'الكتائب', label: 'إدارة الكتائب', grantable: true }),
  Object.freeze({ key: 'operations.note', system: 'العمليات', label: 'إضافة ملاحظة', events: 'operation:addNote', grantable: false }),
  Object.freeze({ key: 'operations.delete', system: 'العمليات', label: 'حذف عملية', events: 'operation:delete', grantable: false }),
  Object.freeze({ key: 'reports.create', system: 'التقارير', label: 'إنشاء تقرير', events: 'report:create', grantable: false }),
  Object.freeze({ key: 'reports.update', system: 'التقارير', label: 'تعديل تقرير', events: 'report:update', grantable: false }),
  Object.freeze({ key: 'reports.delete', system: 'التقارير', label: 'حذف تقرير', events: 'report:delete', grantable: false }),
  Object.freeze({ key: 'cases.create', system: 'القضايا', label: 'إنشاء قضية', events: 'case:create', grantable: false }),
  Object.freeze({ key: 'cases.update', system: 'القضايا', label: 'تعديل قضية', events: 'case:update', grantable: false }),
  Object.freeze({ key: 'radio.join', system: 'الراديو', label: 'دخول الموجات', events: 'radio:join radio:setChannel', grantable: false }),
  Object.freeze({ key: 'radio.send', system: 'الراديو', label: 'الإرسال', events: 'radio:message radio:text radio:code radio:ptt:start', grantable: false }),
  Object.freeze({ key: 'radio.admin', system: 'الراديو', label: 'إدارة الموجات', events: 'radio:admin:set-access-mode radio:admin:update-allowlist', grantable: false }),
  Object.freeze({ key: 'bank.view', system: 'البنك', label: 'عرض البنك', events: 'bank:get', grantable: false }),
  Object.freeze({ key: 'bank.transact', system: 'البنك', label: 'إيداع وسحب واستلام راتب', events: 'bank:deposit bank:withdraw bank:claimSalary', grantable: false }),
  Object.freeze({ key: 'bank.manage', system: 'البنك', label: 'إدارة الأرصدة والرواتب', events: 'bank:manage bank:setBalance bank:paySalary bank:freeze bank:toggleSalary bank:setSalary bank:setRankSalary', grantable: false }),
  Object.freeze({ key: 'chat.send', system: 'المراسلات', label: 'إرسال الرسائل', events: 'chat:send chat:global chat:private', grantable: false }),
  Object.freeze({ key: 'chat.delete', system: 'المراسلات', label: 'حذف الرسائل', events: 'chat:delete', grantable: false }),
  Object.freeze({ key: 'sos.send', system: 'الطوارئ', label: 'إرسال SOS', events: 'sos:broadcast', grantable: false }),
  Object.freeze({ key: 'sos.update', system: 'الطوارئ', label: 'تحديث حالة SOS', events: 'sos:updateStatus', grantable: false }),
  Object.freeze({ key: 'sos.delete', system: 'الطوارئ', label: 'حذف SOS', events: 'sos:delete', grantable: false }),
  Object.freeze({ key: 'cipher.use', system: 'التشفير', label: 'استخدام التشفير', events: 'cipher:inbox:send cipher:decoded morse:translate', grantable: false }),
  Object.freeze({ key: 'map.view', system: 'الخريطة', label: 'عرض المواقع', events: 'map:listLocations', grantable: false }),
  Object.freeze({ key: 'map.edit', system: 'الخريطة', label: 'تعديل المواقع', events: 'map:setLocation map:removeLocation', grantable: false }),
  // events of the two grantable permissions, so that deny blocks them too
].concat([]));
const GRANTABLE = new Set(CATALOG.filter((p) => p.grantable).map((p) => p.key));
const EVENTS = new Map(CATALOG.flatMap((p) => String(p.events || '').split(' ').map((e) => [e, p.key])));
for (const e of 'operation:create operation:update operation:updateStatus operation:addMarker operation:addDrawing operation:agents'.split(' ')) EVENTS.set(e, 'operations.manage');
for (const e of 'ibp:battalions:list ibp:battalion:save ibp:directory:list'.split(' ')) EVENTS.set(e, 'battalions.manage');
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
      by: actor.id,
      byName: String(actor.identity?.fullName || actor.name || '').slice(0, 120),
      at: new Date().toISOString(),
      before,
      after
    });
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
    if (typeof socket.use === 'function') {
      socket.use(([event, ...args], next) => {
        if (!denied(getActor(socket), EVENTS.get(event))) return next();
        respond(args[args.length - 1], { ok: false, message: 'تم سحب هذه الصلاحية من حسابك.' });
      });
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
      const grant = uniqueKnownKeys(payload.grant, GRANTABLE);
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
      const after = { name, permissions: uniqueKnownKeys(payload.permissions, GRANTABLE) };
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
