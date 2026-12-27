'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCommandAccess, MESSAGE } = require('../command-access');

const rows = new Map();
const query = async (sql, args) => {
  if (sql.startsWith('SELECT * ')) return { rows: [...rows].map(([section_id, data]) => ({ section_id, data })) };
  if (sql.startsWith('INSERT INTO command_access_sections')) rows.set(...args);
  return { rows: [] };
};
const pg = { query, connect: async () => ({ query, release() {} }) };

test('closing blocks members, not the chief, survives restart and reopens', async () => {
  const access = createCommandAccess();
  await access.initialize(pg);
  await access.decide({ id: 'c', name: 'chief' }, ['bank', 'osd'], true);
  const after = createCommandAccess();
  await after.initialize(pg);
  const attempt = (user, event) => {
    let gate; let passed = false; let reply;
    after.guard({ use: (fn) => { gate = fn; } }, () => user, (u) => u.chief);
    gate([event, {}, (r) => { reply = r; }], () => { passed = true; });
    return { passed, reply };
  };
  assert.equal(attempt({}, 'bank:transfer').reply.message, MESSAGE);
  assert.equal(attempt(null, 'bank:transfer').passed, false);
  assert.equal(attempt({ chief: true }, 'bank:transfer').passed, true);
  assert.equal(attempt({}, 'chat:send').passed, true);
  let status;
  after.http({ path: '/api/osd/x' }, { status: (s) => { status = s; return { json() {} }; } }, () => {});
  assert.equal(status, 423);
  await after.decide({ id: 'c', name: 'chief' }, ['bank'], false);
  assert.equal(attempt({}, 'bank:transfer').passed, true);
});
