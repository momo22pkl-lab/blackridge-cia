'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPermissionCenter } = require('./permission-center');

function setup() {
  const chief = { id: 'chief', name: 'Chief', rank: 'CIA CHIEF' };
  const member = { id: 'agent', name: 'Agent', rank: 'AGENT' };
  const state = { cia_users: [chief, member] };
  const handlers = new Map();
  const center = createPermissionCenter({
    getState: () => state,
    save: async () => {},
    isChief: (user) => user?.rank === 'CIA CHIEF',
    getActor: () => chief
  });
  center.attach({ on: (event, handler) => handlers.set(event, handler) }, () => state.cia_users);
  return { center, handlers, state, chief, member };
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

test('only the intended permission keys are grantable', () => {
  const { handlers, chief } = setup();
  let response;
  handlers.get('perm:get')({}, (result) => { response = result; });
  assert.equal(chief.rank, 'CIA CHIEF');
  assert.deepEqual(
    response.catalog.filter(({ grantable }) => grantable).map(({ key }) => key),
    ['operations.manage', 'battalions.manage', 'permissions.manage', 'reports.delete']
  );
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
  const { handlers, member, state } = setup();
  let response;
  await handlers.get('perm:title:save')({ name: 'Operations', permissions: ['operations.manage', 'invalid'] }, (result) => { response = result; });
  assert.equal(response.ok, true);
  const titleId = Object.keys(response.titles).find((id) => response.titles[id].name === 'Operations');
  assert.deepEqual(response.titles[titleId].permissions, ['operations.manage']);

  await handlers.get('perm:member:save')({ userId: member.id, titles: [titleId] }, (result) => { response = result; });
  assert.equal(response.ok, true);
  await handlers.get('perm:title:delete')({ id: titleId }, (result) => { response = result; });
  assert.equal(response.ok, true);
  assert.deepEqual(state.permissionCenter.members[member.id].titles, []);
  assert.equal(state.permissionCenter.audit.length, 3);
});
