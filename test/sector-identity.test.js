const test = require('node:test'), assert = require('node:assert');
const s = require('../sector-identity');
test('rename keeps ids, members and permissions data; suggests and logs', () => {
  const users = { a: { rank: 'CIA CHIEF' } };
  const state = { cia_users: Object.values(users), settings: { siteName: 'BLACK RIDGE' } };
  const titles = s.suggest(state, 'SHL');
  assert.equal(titles['CIA CHIEF'], 'SHL CHIEF');
  assert.equal(s.identity(state).sector, 'CIA'); // preview saves nothing
  titles.AGENT = 'Operative';
  assert.ok(s.apply(state, { id: 'a' }, { sector: 'SHL', titles }));
  assert.equal(s.identity(state).titles.AGENT, 'Operative');
  assert.equal(users.a.rank, 'CIA CHIEF');
  assert.equal(state.settings.siteName, 'BLACK RIDGE');
  assert.equal(state.settings.identityHistory.length, 4);
  assert.throws(() => s.apply(state, { id: 'a' }, { titles: { AGENT: 'SHL CHIEF' } }));
});
test('server text uses the new names', () => {
  s.configure(() => ({ settings: { sectorName: 'SHL', rankTitles: { 'CIA CHIEF': 'SHL CHIEF' } } }));
  assert.equal(s.rename('CIA CHIEF of CIA'), 'SHL CHIEF of SHL');
});
