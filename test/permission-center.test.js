'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPermissionCenter } = require('../permission-center');
const { canDeleteReport } = require('../report-permissions');

function setup(actorId = 'chief') {
  const chief = { id: 'chief', name: 'Chief', rank: 'CIA CHIEF' };
  const member = { id: 'agent', name: 'Agent', rank: 'AGENT' };
  const state = { cia_users: [chief, member] };
  const handlers = new Map();
  let middleware;
  const center = createPermissionCenter({
    getState: () => state,
    save: async () => {},
    isChief: (user) => user?.rank === 'CIA CHIEF',
    getActor: () => state.cia_users.find((user) => user.id === actorId)
  });
  center.attach({
    on: (event, handler) => handlers.set(event, handler),
    use: (handler) => { middleware = handler; }
  }, () => state.cia_users);
  return { center, handlers, middleware: (...args) => middleware(...args), state, chief, member };
}

test('permission center grants and denies scoped permissions with deny taking precedence', async () => {
  const { center, handlers, member } = setup();
  let response;
  await handlers.get('perm:member:save')({ userId: 'agent', grant: ['battalions.manage'], deny: ['battalions.manage'] }, (result) => { response = result; });
  assert.equal(response.ok, true);
  assert.equal(center.granted(member, 'battalions.manage'), false);
  assert.equal(center.denied(member, 'battalions.manage'), true);

  await handlers.get('perm:member:save')({ userId: 'agent', grant: ['battalions.manage'], deny: [] }, (result) => { response = result; });
  assert.equal(center.granted(member, 'battalions.manage'), true);
  assert.equal(center.denied(member, 'battalions.manage'), false);
});

test('every grantable permission enables its real authorization guard only when granted', async () => {
  const { center, handlers, member } = setup();
  const permissions = (await new Promise((resolve) =>
    handlers.get('perm:get')({}, resolve))).catalog.filter(({ key }) => ['battalions.manage', 'operations.manage', 'permissions.manage', 'reports.delete'].includes(key));
  assert.deepEqual(permissions.map(({ key }) => key).sort(), [
    'battalions.manage',
    'operations.manage',
    'permissions.manage',
    'reports.delete'
  ]);
  const leadership = (user) => user?.rank === 'CIA CHIEF';
  const canDelete = () => canDeleteReport(member, {
    isChief: () => false,
    isLeadership: () => false,
    permissionCenter: center
  });

  assert.equal(center.canManageOperations(member, () => 0), false);
  assert.equal(center.canManageBattalions(member, leadership), false);
  assert.equal(center.canManage(member), false);
  assert.equal(canDelete(), false);

  let response;
  await handlers.get('perm:member:save')({
    userId: member.id,
    grant: permissions.map(({ key }) => key)
  }, (result) => { response = result; });
  assert.equal(response.ok, true);
  assert.equal(center.canManageOperations(member, () => 0), true);
  assert.equal(center.canManageBattalions(member, leadership), true);
  assert.equal(center.canManage(member), true);
  assert.equal(canDelete(), true);

  await handlers.get('perm:member:save')({
    userId: member.id,
    grant: [],
    deny: permissions.map(({ key }) => key)
  }, (result) => { response = result; });
  assert.equal(response.ok, true);
  assert.equal(center.canManageOperations(member, () => 0), false);
  assert.equal(center.canManageBattalions(member, leadership), false);
  assert.equal(center.canManage(member), false);
  assert.equal(canDelete(), false);
});

test('explicit deny stops a real mapped socket action', () => {
  const { center, middleware, member, state } = setup('agent');
  state.permissionCenter = { members: { [member.id]: { deny: ['operations.manage'] } } };
  let called = false;
  let response;
  middleware(['operation:create', {}, (result) => { response = result; }], () => { called = true; });
  assert.equal(called, false);
  assert.equal(response.ok, false);
  assert.equal(center.canManageOperations(member, () => 0), false);
});

test('permission center returns caller details and applies rank grants and denies', async () => {
  const { center, handlers, member } = setup();
  let response;
  handlers.get('perm:get')({}, (result) => { response = result; });
  assert.deepEqual(response.me, { id: 'chief', name: 'Chief', chief: true });

  await handlers.get('perm:rank:save')({
    rank: 'AGENT',
    grant: ['operations.manage', 'battalions.manage', 'reports.delete'],
    deny: ['operations.manage', 'battalions.manage']
  }, (result) => { response = result; });
  assert.equal(response.ok, true);
  assert.deepEqual(response.ranks.AGENT, {
    grant: ['operations.manage', 'battalions.manage', 'reports.delete'],
    deny: ['operations.manage', 'battalions.manage']
  });
  assert.equal(center.granted(member, 'operations.manage'), false);
  assert.equal(center.denied(member, 'operations.manage'), true);
  assert.equal(center.canManageOperations(member, () => 0), false);
  assert.equal(center.canManageBattalions(member, () => false), false);

  await handlers.get('perm:rank:save')({
    rank: 'AGENT',
    grant: ['permissions.manage', 'operations.manage', 'battalions.manage', 'reports.delete'],
    deny: []
  }, (result) => { response = result; });
  assert.equal(center.granted(member, 'operations.manage'), true);
  assert.equal(center.denied(member, 'operations.manage'), false);
  assert.equal(center.canManageOperations(member, () => 0), true);
  assert.equal(center.canManageBattalions(member, () => false), true);
  assert.equal(center.canManage(member), false);

  await handlers.get('perm:rank:save')({
    rank: 'CIA CHIEF',
    grant: ['operations.manage'],
    deny: []
  }, (result) => { response = result; });
  assert.equal(response.ok, false);
});

test('permission center delegation permits only chief-issued grants and protects delegates', async () => {
  const { center, handlers, state, chief, member } = setup();
  const delegate = { id: 'delegate', name: 'Delegate', rank: 'AGENT' };
  const secondDelegate = { id: 'delegate-2', name: 'Second Delegate', rank: 'AGENT' };
  state.cia_users.push(delegate, secondDelegate);
  let response;

  await handlers.get('perm:member:save')({
    userId: delegate.id,
    grant: ['permissions.manage']
  }, (result) => { response = result; });
  assert.equal(response.ok, true);
  await handlers.get('perm:member:save')({
    userId: secondDelegate.id,
    grant: ['permissions.manage']
  }, (result) => { response = result; });
  assert.equal(response.ok, true);

  const delegated = setup('delegate');
  delegated.state.cia_users.push(delegate, secondDelegate);
  delegated.state.permissionCenter = state.permissionCenter;
  const delegateHandlers = new Map();
  delegated.center.attach({ on: (event, handler) => delegateHandlers.set(event, handler) }, () => delegated.state.cia_users);
  delegateHandlers.get('perm:whoami')({}, (result) => { response = result; });
  assert.deepEqual(response, { ok: true });
  delegateHandlers.get('perm:get')({}, (result) => { response = result; });
  assert.equal(response.ok, true);
  assert.equal(response.me.chief, false);

  for (const userId of [chief.id, delegate.id, secondDelegate.id]) {
    await delegateHandlers.get('perm:member:save')({ userId, grant: ['battalions.manage'] }, (result) => { response = result; });
    assert.equal(response.ok, false, `delegate must not edit ${userId}`);
  }

  await delegateHandlers.get('perm:member:save')({
    userId: member.id,
    grant: ['permissions.manage', 'battalions.manage']
  }, (result) => { response = result; });
  assert.equal(response.ok, true);
  assert.deepEqual(response.members[member.id].grant, ['battalions.manage']);

  await delegateHandlers.get('perm:rank:save')({
    rank: 'AGENT',
    grant: ['permissions.manage', 'operations.manage']
  }, (result) => { response = result; });
  assert.equal(response.ok, false);

  await delegateHandlers.get('perm:title:save')({
    name: 'Delegated',
    permissions: ['permissions.manage', 'operations.manage']
  }, (result) => { response = result; });
  assert.equal(response.ok, false);

  const revoked = setup('delegate');
  revoked.state.cia_users.push(delegate);
  revoked.state.permissionCenter = structuredClone(state.permissionCenter);
  revoked.state.permissionCenter.members.delegate.deny = ['permissions.manage'];
  const revokedHandlers = new Map();
  revoked.center.attach({ on: (event, handler) => revokedHandlers.set(event, handler) }, () => revoked.state.cia_users);
  revokedHandlers.get('perm:whoami')({}, (result) => { response = result; });
  assert.deepEqual(response, { ok: false });
  revokedHandlers.get('perm:get')({}, (result) => { response = result; });
  assert.equal(response.ok, false);
});

test('permission center denies non-chief administration and protects the chief account', () => {
  const { handlers, member, chief } = setup();
  let response;
  handlers.get('perm:get')({}, (result) => { response = result; });
  assert.equal(response.ok, true);
  assert.deepEqual(response.users.map(({ id }) => id), ['chief', 'agent']);

  const nonChief = { id: 'agent', rank: 'AGENT' };
  const nonChiefCenter = createPermissionCenter({
    getState: () => ({ cia_users: [member] }),
    save: async () => {},
    isChief: (user) => user?.rank === 'CIA CHIEF',
    getActor: () => nonChief
  });
  const nonChiefHandlers = new Map();
  nonChiefCenter.attach({ on: (event, handler) => nonChiefHandlers.set(event, handler) }, () => [member]);
  nonChiefHandlers.get('perm:get')({}, (result) => { response = result; });
  assert.equal(response.ok, false);

  handlers.get('perm:member:save')({ userId: chief.id, grant: ['operations.manage'] }, (result) => { response = result; });
  assert.equal(response.ok, false);
});

test('permission center title lifecycle persists normalized permissions and audits changes', async () => {
  const { center, handlers, member, state } = setup();
  let response;
  await handlers.get('perm:title:save')({
    name: 'Operations',
    en: 'Operations',
    desc: 'Operational access',
    icon: '⚙',
    color: '#123abc',
    active: false,
    permissions: ['operations.manage', 'permissions.manage', 'invalid']
  }, (result) => { response = result; });
  assert.equal(response.ok, true);
  const titleId = Object.keys(response.titles)[0];
  assert.deepEqual(response.titles[titleId].permissions, ['operations.manage']);
  assert.equal(response.titles[titleId].en, 'Operations');
  assert.equal(response.titles[titleId].desc, 'Operational access');
  assert.equal(response.titles[titleId].icon, '⚙');
  assert.equal(response.titles[titleId].color, '#123abc');
  assert.equal(response.titles[titleId].active, false);
  assert.equal(response.titles[titleId].permissions.includes('permissions.manage'), false);

  await handlers.get('perm:member:save')({ userId: member.id, titles: [titleId] }, (result) => { response = result; });
  assert.equal(response.ok, true);
  assert.equal(center.granted(member, 'operations.manage'), false);
  assert.equal(center.canManageOperations(member, () => 0), false);
  await handlers.get('perm:title:save')({
    id: titleId,
    name: 'Operations',
    active: true,
    permissions: ['operations.manage']
  }, (result) => { response = result; });
  assert.equal(response.ok, true);
  assert.equal(center.granted(member, 'operations.manage'), true);
  assert.equal(center.canManageOperations(member, () => 0), true);
  await handlers.get('perm:title:delete')({ id: titleId }, (result) => { response = result; });
  assert.equal(response.ok, true);
  assert.deepEqual(state.permissionCenter.members[member.id].titles, []);
  assert.equal(state.permissionCenter.audit.length, 4);
});
