'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const databaseUrl = process.env.VRADIO_TEST_DATABASE_URL || '';

test('voice radio store enforces wave exclusivity in real PostgreSQL', {
  skip: !databaseUrl && 'Set VRADIO_TEST_DATABASE_URL to a disposable PostgreSQL test database.'
}, async (t) => {
  const { Pool } = require('pg');
  const { VoiceRadioStore } = require('../voice-radio-store');

  const admin = new Pool({ connectionString: databaseUrl, max: 1 });
  const schema = 'vradio_test_' + crypto.randomBytes(5).toString('hex');
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({ connectionString: databaseUrl, max: 10, options: '-c search_path=' + schema });
  t.after(async () => {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  });

  const store = new VoiceRadioStore(pool, { makeId: (prefix) => prefix + '-' + crypto.randomUUID() });
  await store.initialize();
  await store.initialize(); // schema creation must be repeatable at every start-up

  const owner = (n) => ({ id: 'user-' + n, name: 'Agent ' + n, code: 'AG-' + n, rank: 'AGENT' });
  const audio = Buffer.from('fake-mp3-bytes-for-test');

  await t.test('wave codes are stored hashed and verified', async () => {
    assert.deepEqual(await store.upsertWave({ wave: 11, code: '111111', actorId: 'chief' }), { ok: true, wave: 11, created: true });
    assert.equal((await store.upsertWave({ wave: 12, code: '222222', actorId: 'chief' })).ok, true);
    assert.equal(await store.verifyWaveCode(11, '111111'), true);
    assert.equal(await store.verifyWaveCode(11, '222222'), false);
    assert.equal(await store.verifyWaveCode(99, '111111'), false);
    const stored = await pool.query('SELECT code_hash FROM vradio_waves WHERE wave_number = 11');
    assert.ok(!stored.rows[0].code_hash.includes('111111'));
  });

  await t.test('25 simultaneous reservations on wave 11 produce exactly one winner', async () => {
    const results = await Promise.all(Array.from({ length: 25 }, (_, i) => store.reserve({ wave: 11, owner: owner(i) })));
    assert.equal(results.filter((item) => item.ok).length, 1);
    assert.equal(results.filter((item) => item.code === 'WAVE_BUSY').length, 24);
    const live = await pool.query("SELECT count(*)::int AS n FROM vradio_recordings WHERE wave_number = 11 AND status IN ('RESERVED','ACTIVE')");
    assert.equal(live.rows[0].n, 1);
    const winner = results.find((item) => item.ok).recording;
    await store.cancel({ id: winner.id, userId: winner.ownerUserId });
  });

  await t.test('publish, exclusivity, independent waves, delete and release', async () => {
    const first = await store.reserve({ wave: 11, owner: owner(1) });
    assert.equal(first.ok, true);
    const published = await store.publish({ id: first.recording.id, userId: 'user-1', audio, mimeType: 'audio/mpeg', durationMs: 2500 });
    assert.equal(published.status, 'ACTIVE');
    assert.deepEqual((await store.getAudio(first.recording.id)).audio, audio);

    const blocked = await store.reserve({ wave: 11, owner: owner(2) });
    assert.equal(blocked.code, 'WAVE_BUSY');
    assert.equal(blocked.live.ownerName, 'Agent 1');

    const other = await store.reserve({ wave: 12, owner: owner(2) });
    assert.equal(other.ok, true, 'wave 12 is independent of wave 11');

    const forbidden = await store.remove({ id: first.recording.id, actorUserId: 'user-2', actorName: 'x', canDeleteAny: false });
    assert.equal(forbidden.code, 'FORBIDDEN');
    assert.equal((await store.getLiveRecording(11)).status, 'ACTIVE');

    const removed = await store.remove({ id: first.recording.id, actorUserId: 'user-1', actorName: 'Agent 1', canDeleteAny: false });
    assert.equal(removed.ok, true);
    assert.equal(removed.recording.status, 'DELETED');
    assert.equal(await store.getAudio(first.recording.id), null);
    const row = await pool.query('SELECT audio FROM vradio_recordings WHERE id = $1', [first.recording.id]);
    assert.equal(row.rows[0].audio, null);

    const again = await store.reserve({ wave: 11, owner: owner(3) });
    assert.equal(again.ok, true, 'wave 11 is free again after the deletion');
    await store.cancel({ id: again.recording.id, userId: 'user-3' });
    await store.cancel({ id: other.recording.id, userId: 'user-2' });
  });

  await t.test('chief can delete any recording; list shows live and deleted', async () => {
    const reserved = await store.reserve({ wave: 12, owner: owner(4) });
    await store.publish({ id: reserved.recording.id, userId: 'user-4', audio, mimeType: 'audio/mpeg', durationMs: 2000 });
    const removed = await store.remove({ id: reserved.recording.id, actorUserId: 'chief', actorName: 'Chief', canDeleteAny: true });
    assert.equal(removed.ok, true);
    assert.equal(removed.recording.deletedByName, 'Chief');
    const list = await store.listRecordings();
    assert.ok(list.some((item) => item.id === reserved.recording.id && item.status === 'DELETED'));
  });

  await t.test('an expired reservation frees the wave and the late publish fails', async () => {
    const stale = await store.reserve({ wave: 11, owner: owner(5) });
    await pool.query("UPDATE vradio_recordings SET reserved_until = now() - interval '1 minute' WHERE id = $1", [stale.recording.id]);
    assert.equal(await store.getLiveRecording(11), null);
    const fresh = await store.reserve({ wave: 11, owner: owner(6) });
    assert.equal(fresh.ok, true);
    const late = await store.publish({ id: stale.recording.id, userId: 'user-5', audio, mimeType: 'audio/mpeg', durationMs: 2000 });
    assert.equal(late, null);
    await store.cancel({ id: fresh.recording.id, userId: 'user-6' });
  });

  await t.test('a member holds only one reservation at a time', async () => {
    const a = await store.reserve({ wave: 11, owner: owner(7) });
    const b = await store.reserve({ wave: 12, owner: owner(7) });
    assert.equal(a.ok && b.ok, true);
    assert.equal(await store.getLiveRecording(11), null);
    assert.equal((await store.getLiveRecording(12)).ownerUserId, 'user-7');
    await store.cancel({ id: b.recording.id, userId: 'user-7' });
  });

  await t.test('disabled or unknown waves cannot be reserved', async () => {
    await store.upsertWave({ wave: 12, enabled: false, actorId: 'chief' });
    assert.equal((await store.reserve({ wave: 12, owner: owner(8) })).code, 'WAVE_UNAVAILABLE');
    assert.equal((await store.reserve({ wave: 500, owner: owner(8) })).code, 'WAVE_UNAVAILABLE');
    assert.equal(await store.verifyWaveCode(12, '222222'), false);
  });
});
