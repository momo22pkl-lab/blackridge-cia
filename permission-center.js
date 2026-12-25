'use strict';

const crypto = require('node:crypto');

const CATALOG = Object.freeze([
  Object.freeze({ key: 'operations.manage', system: 'العمليات', label: 'إدارة العمليات', grantable: true }),
  Object.freeze({ key: 'battalions.manage', system: 'الكتائب', label: 'إدارة الكتائب', grantable: true }),
  Object.freeze({ key: 'permissions.manage', system: 'إدارة الصلاحيات', label: 'تفويض إدارة الصلاحيات', grantable: true }),
  Object.freeze({ key: 'operations.note', system: 'العمليات', label: 'إضافة ملاحظة', events: 'operation:addNote', grantable: true }),
  Object.freeze({ key: 'operations.delete', system: 'العمليات', label: 'حذف عملية', events: 'operation:delete', grantable: true }),
  Object.freeze({ key: 'reports.create', system: 'التقارير', label: 'إنشاء تقرير', events: 'report:create', grantable: true }),
  Object.freeze({ key: 'reports.update', system: 'التقارير', label: 'تعديل تقرير', events: 'report:update', grantable: true }),
  Object.freeze({ key: 'reports.delete', system: 'التقارير', label: 'حذف تقرير', events: 'report:delete', grantable: true }),
  Object.freeze({ key: 'cases.create', system: 'القضايا', label: 'إنشاء قضية', events: 'case:create', grantable: true }),
  Object.freeze({ key: 'cases.update', system: 'القضايا', label: 'تعديل قضية', events: 'case:update', grantable: true }),
  Object.freeze({ key: 'radio.join', system: 'الراديو', label: 'دخول الموجات', events: 'radio:join radio:setChannel', grantable: true }),
  Object.freeze({ key: 'radio.send', system: 'الراديو', label: 'الإرسال', events: 'radio:message radio:text radio:code radio:ptt:start', grantable: true }),
  Object.freeze({ key: 'radio.admin', system: 'الراديو', label: 'إدارة الموجات', events: 'radio:admin:set-access-mode radio:admin:update-allowlist', grantable: true }),
  Object.freeze({ key: 'bank.view', system: 'البنك', label: 'عرض البنك', events: 'bank:get', grantable: true }),
  Object.freeze({ key: 'bank.transact', system: 'البنك', label: 'إيداع وسحب واستلام راتب', events: 'bank:deposit bank:withdraw bank:claimSalary', grantable: true }),
  Object.freeze({ key: 'bank.manage', system: 'البنك', label: 'إدارة الأرصدة والرواتب', events: 'bank:manage bank:setBalance bank:paySalary bank:freeze bank:toggleSalary bank:setSalary bank:setRankSalary', grantable: true }),
  Object.freeze({ key: 'chat.send', system: 'المراسلات', label: 'إرسال الرسائل', events: 'chat:send chat:global chat:private', grantable: true }),
  Object.freeze({ key: 'chat.delete', system: 'المراسلات', label: 'حذف الرسائل', events: 'chat:delete', grantable: true }),
  Object.freeze({ key: 'sos.send', system: 'الطوارئ', label: 'إرسال SOS', events: 'sos:broadcast', grantable: true }),
  Object.freeze({ key: 'sos.update', system: 'الطوارئ', label: 'تحديث حالة SOS', events: 'sos:updateStatus', grantable: true }),
  Object.freeze({ key: 'sos.delete', system: 'الطوارئ', label: 'حذف SOS', events: 'sos:delete', grantable: true }),
  Object.freeze({ key: 'cipher.use', system: 'التشفير', label: 'استخدام التشفير', events: 'cipher:inbox:send cipher:decoded morse:translate', grantable: true }),
  Object.freeze({ key: 'map.view', system: 'الخريطة', label: 'عرض المواقع', events: 'map:listLocations', grantable: true }),
  Object.freeze({ key: 'map.edit', system: 'الخريطة', label: 'تعديل المواقع', events: 'map:setLocation map:removeLocation', grantable: true }),
  // events of the two grantable permissions, so that deny blocks them too
].concat([]));
const GRANTABLE = new Set(CATALOG.filter((p) => p.grantable).map((p) => p.key));
const NON_DELEGATE_GRANTABLE = new Set([...GRANTABLE].filter((key) => key !== 'permissions.manage'));
const EVENTS = new Map(CATALOG.flatMap((p) => String(p.events || '').split(' ').map((e) => [e, p.key])));
for (const e of 'operation:create operation:update operation:updateStatus operation:addMarker operation:addDrawing operation:agents'.split(' ')) EVENTS.set(e, 'operations.manage');
for (const e of 'ibp:battalions:list ibp:battalion:save ibp:directory:list'.split(' ')) EVENTS.set(e, 'battalions.manage');
const PERMISSION_KEYS = new Set(CATALOG.map(({ key }) => key));
const MAX_AUDIT_ENTRIES = 200;
const MAX_TITLES = 100;

const { AsyncLocalStorage } = require('node:async_hooks');
const elevation = new AsyncLocalStorage();
const elevated = (user) => !!user && elevation.getStore() === user.id;
const PROTECTED = /^perm:|^disconnect|chief|auth|login|logout|register|password|bootstrap|reset|wipe|backup|restore|purge/i;
const EXTRA = [];
function register(events) {
  for (const event of events) {
    if (typeof event !== 'string' || EVENTS.has(event) || PROTECTED.test(event)) continue;
    const key = 'ev:' + event;
    EXTRA.push({ key, system: 'باقي النظام: ' + event.split(':')[0], label: event, grantable: true });
    EVENTS.set(event, key);
    [PERMISSION_KEYS, GRANTABLE, NON_DELEGATE_GRANTABLE].forEach((set) => set.add(key));
  }
}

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
    if (!store.ranks || typeof store.ranks !== 'object' || Array.isArray(store.ranks)) store.ranks = {};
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
    const rank = data().ranks[String(user.rank || '')] || {};
    if (member.deny.includes(key) || uniqueKnownKeys(rank.deny).includes(key)) return false;
    if (member.grant.includes(key)) return true;
    if (key === 'permissions.manage') return false;
    const store = data();
    if (uniqueKnownKeys(rank.grant, GRANTABLE).includes(key)) return true;
    return member.titles.some((id) => store.titles[id]?.active !== false &&
      uniqueKnownKeys(store.titles[id]?.permissions, GRANTABLE).includes(key));
  }

  function denied(user, key) {
    if (!user || !PERMISSION_KEYS.has(key) || isChief(user)) return false;
    const rank = data().ranks[String(user.rank || '')] || {};
    return memberRecord(user).deny.includes(key) || uniqueKnownKeys(rank.deny).includes(key);
  }

  function canManage(user) {
    return !!user && (isChief(user) || granted(user, 'permissions.manage'));
  }

  function canManageOperations(user, rankLevel) {
    return !!user && !denied(user, 'operations.manage') &&
      (rankLevel(user.rank) >= 2 || granted(user, 'operations.manage'));
  }

  function canManageBattalions(user, isLeadership) {
    return granted(user, 'battalions.manage') ||
      (!!user && isLeadership(user) && !denied(user, 'battalions.manage'));
  }

  function snapshot(users, actor) {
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
        en: String(title?.en || '').slice(0, 60),
        desc: String(title?.desc || '').slice(0, 300),
        icon: String(title?.icon || '').slice(0, 12),
        color: /^#[0-9a-f]{6}$/i.test(title?.color) ? title.color : '#e2bd6e',
        active: title?.active !== false,
        permissions: uniqueKnownKeys(title?.permissions, NON_DELEGATE_GRANTABLE)
      };
    }
    const validRanks = new Set((Array.isArray(users) ? users : [])
      .filter((user) => user && typeof user.rank === 'string' && !isChief(user))
      .map((user) => user.rank));
    const ranks = {};
    for (const rank of validRanks) {
      const current = store.ranks[rank] || {};
      ranks[rank] = {
        grant: uniqueKnownKeys(current.grant, NON_DELEGATE_GRANTABLE),
        deny: uniqueKnownKeys(current.deny)
      };
    }
    return {
      users: safeUsers,
      members,
      titles,
      ranks,
      me: {
        id: String(actor?.id || ''),
        name: String(actor?.identity?.fullName || actor?.name || '').slice(0, 120),
        chief: !!actor && isChief(actor)
      },
      catalog: [...CATALOG, ...EXTRA],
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
    const sync = () => register(typeof socket.eventNames === 'function' ? socket.eventNames() : []);
    // A grant never applies to requests aimed at yourself, at the CIA CHIEF, or that assign that rank.
    const safe = (actor, event, args) => {
      if (PROTECTED.test(event)) return false;
      const text = JSON.stringify(args.filter((a) => typeof a !== 'function'));
      const blocked = getUsers().filter((u) => u.id === actor.id || u.rank === 'CIA CHIEF')
        .flatMap((u) => [u.id, u.publicCode]).filter(Boolean).map(String);
      return !text.includes('CIA CHIEF') && !blocked.some((v) => text.includes(JSON.stringify(v)));
    };
    if (!socket || typeof socket.on !== 'function' || typeof getUsers !== 'function') {
      throw new TypeError('A Socket.IO socket and user provider are required.');
    }
    if (typeof socket.use === 'function') {
      socket.use(([event, ...args], next) => {
        sync();
        const actor = getActor(socket);
        const key = EVENTS.get(event);
        if (!denied(actor, key)) {
          return granted(actor, key) && safe(actor, event, args) ? elevation.run(actor.id, next) : next();
        }
        respond(args[args.length - 1], { ok: false, message: 'تم سحب هذه الصلاحية من حسابك.' });
      });
    }
    socket.on('perm:whoami', (_payload, cb) => {
      const actor = getActor(socket);
      return respond(cb, canManage(actor) ? { ok: true } : { ok: false });
    });
    const onRequest = (handler) => (payload, cb) => {
      sync();
      const actor = getActor(socket);
      if (!canManage(actor)) return respond(cb, { ok: false, message: 'إدارة الصلاحيات متاحة للقائد أو المفوضين منه فقط.' });
      return handler(actor, payload || {}, cb);
    };
    const onChiefRequest = (handler) => (payload, cb) => {
      const actor = getActor(socket);
      if (!actor || !isChief(actor)) return respond(cb, { ok: false, message: 'تعديل صلاحيات الرتب والمسميات متاح للقائد فقط.' });
      return handler(actor, payload || {}, cb);
    };
    socket.on('perm:get', onRequest((actor, _payload, cb) => respond(cb, { ok: true, ...snapshot(getUsers(), actor) })));
    socket.on('perm:rank:save', onChiefRequest(async (actor, payload, cb) => {
      const rank = String(payload.rank || '').trim().slice(0, 80);
      const users = getUsers();
      const validRank = Array.isArray(users) && users.some((user) =>
        user && user.rank === rank && !isChief(user));
      if (!validRank) return respond(cb, { ok: false, message: 'الرتبة غير موجودة أو لا يمكن تعديلها.' });

      const store = data();
      const before = store.ranks[rank] || { grant: [], deny: [] };
      const after = {
        grant: uniqueKnownKeys(payload.grant, NON_DELEGATE_GRANTABLE),
        deny: uniqueKnownKeys(payload.deny)
      };
      store.ranks[rank] = after;
      recordAudit(actor, 'rank:save', rank, before, after);
      await persist(cb, snapshot(users, actor));
    }));
    socket.on('perm:member:save', onRequest(async (actor, payload, cb) => {
      const users = getUsers();
      const target = Array.isArray(users) ? users.find((user) => String(user?.id) === String(payload.userId || '')) : null;
      if (!target) return respond(cb, { ok: false, message: 'لم يتم العثور على العضو.' });
      if (isChief(target) || (!isChief(actor) &&
          (String(target.id) === String(actor.id) || granted(target, 'permissions.manage')))) {
        return respond(cb, { ok: false, message: 'لا يمكن تعديل صلاحيات القائد أو حسابك أو حساب مفوض آخر.' });
      }

      const store = data();
      const id = String(target.id);
      const before = store.members[id] ? memberRecord(target) : { titles: [], grant: [], deny: [] };
      const titles = Array.isArray(payload.titles)
        ? [...new Set(payload.titles.filter((titleId) => Object.prototype.hasOwnProperty.call(store.titles, titleId)))]
        : [];
      const grant = uniqueKnownKeys(payload.grant, isChief(actor)
        ? GRANTABLE
        : new Set([...GRANTABLE].filter((key) => key !== 'permissions.manage')));
      const deny = uniqueKnownKeys(payload.deny);
      const after = { titles, grant, deny };
      store.members[id] = after;
      recordAudit(actor, 'member:save', id, before, after);
      if (await persist(cb, snapshot(users, actor))) {
        notify(target, actor, CATALOG.filter(({ key }) => granted(target, key)).map(({ label }) => label));
      }
    }));
    socket.on('perm:title:save', onChiefRequest(async (actor, payload, cb) => {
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
      const after = {
        name,
        en: String(payload.en || '').trim().slice(0, 60),
        desc: String(payload.desc || '').trim().slice(0, 300),
        icon: String(payload.icon || '').trim().slice(0, 12),
        color: /^#[0-9a-f]{6}$/i.test(payload.color) ? payload.color : '#e2bd6e',
        active: payload.active !== false,
        permissions: uniqueKnownKeys(payload.permissions, NON_DELEGATE_GRANTABLE)
      };
      store.titles[id] = after;
      for (const member of Object.values(store.members)) {
        if (member && Array.isArray(member.titles)) {
          member.titles = [...new Set(member.titles.filter((titleId) =>
            Object.prototype.hasOwnProperty.call(store.titles, titleId)))];
        }
      }
      recordAudit(actor, 'title:save', id, before, after);
      await persist(cb, snapshot(getUsers(), actor));
    }));
    socket.on('perm:title:delete', onChiefRequest(async (actor, payload, cb) => {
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
      await persist(cb, snapshot(getUsers(), actor));
    }));
  }

  function route(app) {
    if (!app || typeof app.get !== 'function') throw new TypeError('An Express application is required.');
    app.get('/api/permission-center/catalog', (_req, res) => res.json({ catalog: CATALOG }));
  }

  return { attach, canManage, canManageBattalions, canManageOperations, denied, granted, route };
}

module.exports = { createPermissionCenter, elevated, elevation };
