'use strict';

/*
 * BLACKRIDGE VOICE RADIO — PostgreSQL store (phase 1)
 *
 * Isolated, additive tables: vradio_waves and vradio_recordings.
 * The "one live recording per wave" rule is enforced by the database itself
 * with a partial unique index, so two simultaneous requests can never both
 * hold the same wave, regardless of what the browser does.
 */

const crypto = require('node:crypto');

const WAVE_MIN = 1;
const WAVE_MAX = 999;
const CODE_PATTERN = /^\d{4,12}$/;
const RESERVATION_TTL_MS = 5 * 60 * 1000;
const CHIEF_LIST_LIMIT = 300;

const SCHEMA_SQL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS vradio_waves (
     wave_number integer PRIMARY KEY CHECK (wave_number BETWEEN 1 AND 999),
     code_salt text NOT NULL,
     code_hash text NOT NULL,
     enabled boolean NOT NULL DEFAULT true,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_by text NOT NULL,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS vradio_recordings (
     id text PRIMARY KEY,
     wave_number integer NOT NULL,
     status text NOT NULL CHECK (status IN ('RESERVED', 'ACTIVE', 'DELETED', 'CANCELLED', 'EXPIRED')),
     owner_user_id text NOT NULL,
     owner_name text NOT NULL DEFAULT '',
     owner_code text NOT NULL DEFAULT '',
     owner_rank text NOT NULL DEFAULT '',
     reserved_until timestamptz,
     created_at timestamptz NOT NULL DEFAULT now(),
     published_at timestamptz,
     deleted_at timestamptz,
     deleted_by_user_id text,
     deleted_by_name text,
     mime_type text,
     duration_ms integer,
     size_bytes integer,
     audio_sha256 text,
     audio bytea
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS vradio_one_live_recording_per_wave
     ON vradio_recordings (wave_number) WHERE status IN ('RESERVED', 'ACTIVE')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS vradio_one_reservation_per_user
     ON vradio_recordings (owner_user_id) WHERE status = 'RESERVED'`,
  `CREATE INDEX IF NOT EXISTS vradio_recordings_wave_created_idx
     ON vradio_recordings (wave_number, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS vradio_shares (
     token_hash text PRIMARY KEY,
     recording_id text NOT NULL,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     expires_at timestamptz NOT NULL,
     revoked_at timestamptz
   )`,
  `ALTER TABLE vradio_waves ADD COLUMN IF NOT EXISTS owner_user_id text`,
  `CREATE TABLE IF NOT EXISTS vradio_senders (
     wave_number integer NOT NULL,
     user_id text NOT NULL,
     PRIMARY KEY (wave_number, user_id)
   )`
]);

// Columns returned to callers. The audio bytes are never part of this list.
const META_COLUMNS = `id, wave_number, status, owner_user_id, owner_name, owner_code, owner_rank,
  reserved_until, created_at, published_at, deleted_at, deleted_by_user_id, deleted_by_name,
  mime_type, duration_ms, size_bytes`;

function normalizeWaveNumber(value) {
  const number = typeof value === 'string' && /^\d{1,3}$/.test(value.trim()) ? Number(value.trim()) : value;
  return Number.isInteger(number) && number >= WAVE_MIN && number <= WAVE_MAX ? number : null;
}

function normalizeWaveCode(value) {
  const code = String(value == null ? '' : value).trim();
  return CODE_PATTERN.test(code) ? code : null;
}

function iso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toRecording(row) {
  if (!row) return null;
  return {
    id: row.id,
    waveNumber: Number(row.wave_number),
    status: row.status,
    ownerUserId: row.owner_user_id,
    ownerName: row.owner_name || '',
    ownerCode: row.owner_code || '',
    ownerRank: row.owner_rank || '',
    reservedUntil: iso(row.reserved_until),
    createdAt: iso(row.created_at),
    publishedAt: iso(row.published_at),
    deletedAt: iso(row.deleted_at),
    deletedByUserId: row.deleted_by_user_id || null,
    deletedByName: row.deleted_by_name || '',
    mimeType: row.mime_type || null,
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    sizeBytes: row.size_bytes == null ? null : Number(row.size_bytes)
  };
}

function scryptAsync(secret, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(secret, salt, 32, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

class VoiceRadioStore {
  constructor(pool, options = {}) {
    if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
      throw new TypeError('VoiceRadioStore requires a PostgreSQL pool.');
    }
    this.pool = pool;
    this.makeId = typeof options.makeId === 'function'
      ? options.makeId
      : (prefix) => `${prefix}-${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
  }

  async initialize() {
    for (const sql of SCHEMA_SQL) await this.pool.query(sql);
  }

  async withTransaction(callback) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await callback(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_rollbackError) { /* connection already failed */ }
      throw error;
    } finally {
      if (typeof client.release === 'function') client.release();
    }
  }

  /* ---------------- waves ---------------- */

  async upsertWave({ wave, code, enabled, actorId }) {
    const waveNumber = normalizeWaveNumber(wave);
    if (!waveNumber) return { ok: false, code: 'INVALID_WAVE' };
    const cleanCode = code == null || code === '' ? null : normalizeWaveCode(code);
    if (code != null && code !== '' && !cleanCode) return { ok: false, code: 'INVALID_CODE' };

    const existing = await this.pool.query(
      'SELECT wave_number FROM vradio_waves WHERE wave_number = $1',
      [waveNumber]
    );
    if (!existing.rows.length && !cleanCode) return { ok: false, code: 'CODE_REQUIRED' };

    if (cleanCode) {
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = (await scryptAsync(cleanCode, salt)).toString('hex');
      await this.pool.query(
        `INSERT INTO vradio_waves (wave_number, code_salt, code_hash, enabled, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (wave_number) DO UPDATE
           SET code_salt = EXCLUDED.code_salt,
               code_hash = EXCLUDED.code_hash,
               enabled = EXCLUDED.enabled,
               updated_by = EXCLUDED.updated_by,
               updated_at = now()`,
        [waveNumber, salt, hash, enabled !== false, String(actorId || '')]
      );
    } else {
      await this.pool.query(
        `UPDATE vradio_waves
            SET enabled = $2, updated_by = $3, updated_at = now()
          WHERE wave_number = $1`,
        [waveNumber, enabled !== false, String(actorId || '')]
      );
    }
    return { ok: true, wave: waveNumber, created: !existing.rows.length };
  }

  // A member claims an unused wave number. Existing waves are never taken over.
  async createOwnedWave({ wave, code, userId, limit = 3 }) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = (await scryptAsync(code, salt)).toString('hex');
    const owned = await this.pool.query('SELECT count(*)::int AS total FROM vradio_waves WHERE owner_user_id = $1', [userId]);
    if (owned.rows[0].total >= limit) return { ok: false, code: 'LIMIT' };
    const result = await this.pool.query(
      `INSERT INTO vradio_waves (wave_number, code_salt, code_hash, created_by, updated_by, owner_user_id)
       VALUES ($1, $2, $3, $4, $4, $4) ON CONFLICT (wave_number) DO NOTHING`,
      [wave, salt, hash, userId]
    );
    return result.rowCount ? { ok: true } : { ok: false, code: 'TAKEN' };
  }

  async isWaveOwner(wave, userId) {
    const result = await this.pool.query(
      'SELECT 1 FROM vradio_waves WHERE wave_number = $1 AND owner_user_id = $2', [wave, userId]);
    return result.rows.length > 0;
  }

  async canSend(wave, userId) {
    if (await this.isWaveOwner(wave, userId)) return true;
    const result = await this.pool.query(
      'SELECT 1 FROM vradio_senders WHERE wave_number = $1 AND user_id = $2', [wave, userId]);
    return result.rows.length > 0;
  }

  async setSender(wave, userId, allowed) {
    await this.pool.query(
      allowed
        ? 'INSERT INTO vradio_senders (wave_number, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING'
        : 'DELETE FROM vradio_senders WHERE wave_number = $1 AND user_id = $2',
      [wave, userId]
    );
  }

  async getWave(wave) {
    const waveNumber = normalizeWaveNumber(wave);
    if (!waveNumber) return null;
    const result = await this.pool.query(
      'SELECT wave_number, enabled FROM vradio_waves WHERE wave_number = $1',
      [waveNumber]
    );
    if (!result.rows.length) return null;
    return { waveNumber: Number(result.rows[0].wave_number), enabled: result.rows[0].enabled === true };
  }

  // Returns true only for an existing, enabled wave with the matching code.
  // A dummy hash is computed for unknown waves so timing does not reveal them.
  async verifyWaveCode(wave, code) {
    const waveNumber = normalizeWaveNumber(wave);
    const cleanCode = normalizeWaveCode(code);
    const result = waveNumber
      ? await this.pool.query(
        'SELECT code_salt, code_hash, enabled FROM vradio_waves WHERE wave_number = $1',
        [waveNumber]
      )
      : { rows: [] };
    const row = result.rows[0];
    const salt = row ? row.code_salt : 'unknown-wave-salt';
    const candidate = await scryptAsync(cleanCode || '0', salt);
    if (!row || !cleanCode || row.enabled !== true) return false;
    const expected = Buffer.from(String(row.code_hash), 'hex');
    return expected.length === candidate.length && crypto.timingSafeEqual(expected, candidate);
  }

  // Every wave with the one live recording (if any). Expired reservations count as empty.
  async listWaves() {
    const result = await this.pool.query(
      `SELECT w.wave_number, w.enabled,
              r.id, r.wave_number AS rec_wave, r.status, r.owner_user_id, r.owner_name, r.owner_code,
              r.owner_rank, r.reserved_until, r.created_at, r.published_at, r.deleted_at,
              r.deleted_by_user_id, r.deleted_by_name, r.mime_type, r.duration_ms, r.size_bytes
         FROM vradio_waves w
         LEFT JOIN vradio_recordings r
                ON r.wave_number = w.wave_number
               AND (r.status = 'ACTIVE' OR (r.status = 'RESERVED' AND r.reserved_until > now()))
        ORDER BY w.wave_number`
    );
    return result.rows.map((row) => ({
      waveNumber: Number(row.wave_number),
      enabled: row.enabled === true,
      live: row.id ? toRecording({ ...row, wave_number: row.rec_wave }) : null
    }));
  }

  async getLiveRecording(wave) {
    const waveNumber = normalizeWaveNumber(wave);
    if (!waveNumber) return null;
    const result = await this.pool.query(
      `SELECT ${META_COLUMNS}
         FROM vradio_recordings
        WHERE wave_number = $1
          AND (status = 'ACTIVE' OR (status = 'RESERVED' AND reserved_until > now()))
        LIMIT 1`,
      [waveNumber]
    );
    return toRecording(result.rows[0]);
  }

  /* ---------------- recordings ---------------- */

  // Atomically take the wave. The partial unique index is the real guard.
  async reserve({ wave, owner, ttlMs = RESERVATION_TTL_MS }) {
    const waveNumber = normalizeWaveNumber(wave);
    if (!waveNumber) return { ok: false, code: 'INVALID_WAVE' };
    const ttl = Math.max(30 * 1000, Math.min(Number(ttlMs) || RESERVATION_TTL_MS, 15 * 60 * 1000));

    return this.withTransaction(async (client) => {
      const waveRow = await client.query(
        'SELECT enabled FROM vradio_waves WHERE wave_number = $1',
        [waveNumber]
      );
      if (!waveRow.rows.length || waveRow.rows[0].enabled !== true) {
        return { ok: false, code: 'WAVE_UNAVAILABLE' };
      }

      // Ordered + SKIP LOCKED so many simultaneous reservations can never deadlock each other.
      await client.query(
        `UPDATE vradio_recordings
            SET status = 'EXPIRED'
          WHERE id IN (
            SELECT id FROM vradio_recordings
             WHERE status = 'RESERVED' AND reserved_until <= now()
             ORDER BY id
             FOR UPDATE SKIP LOCKED
          )`
      );
      await client.query(
        `UPDATE vradio_recordings
            SET status = 'CANCELLED'
          WHERE status = 'RESERVED' AND owner_user_id = $1`,
        [owner.id]
      );

      const id = this.makeId('VRD');
      const inserted = await client.query(
        `INSERT INTO vradio_recordings
           (id, wave_number, status, owner_user_id, owner_name, owner_code, owner_rank, reserved_until)
         VALUES ($1, $2, 'RESERVED', $3, $4, $5, $6, now() + ($7::double precision * interval '1 millisecond'))
         ON CONFLICT DO NOTHING
         RETURNING ${META_COLUMNS}`,
        [id, waveNumber, owner.id, owner.name || '', owner.code || '', owner.rank || '', ttl]
      );
      if (inserted.rows.length) return { ok: true, recording: toRecording(inserted.rows[0]) };

      const live = await client.query(
        `SELECT ${META_COLUMNS}
           FROM vradio_recordings
          WHERE wave_number = $1 AND status IN ('RESERVED', 'ACTIVE')
          LIMIT 1`,
        [waveNumber]
      );
      return { ok: false, code: 'WAVE_BUSY', live: toRecording(live.rows[0]) };
    });
  }

  async cancel({ id, userId }) {
    const result = await this.pool.query(
      `UPDATE vradio_recordings
          SET status = 'CANCELLED'
        WHERE id = $1 AND owner_user_id = $2 AND status = 'RESERVED'
        RETURNING ${META_COLUMNS}`,
      [String(id || ''), String(userId || '')]
    );
    return toRecording(result.rows[0]);
  }

  // Succeeds only while the caller still holds a valid reservation.
  async publish({ id, userId, audio, mimeType, durationMs }) {
    const sha = crypto.createHash('sha256').update(audio).digest('hex');
    const result = await this.pool.query(
      `UPDATE vradio_recordings
          SET status = 'ACTIVE',
              published_at = now(),
              reserved_until = NULL,
              audio = $3,
              mime_type = $4,
              duration_ms = $5,
              size_bytes = $6,
              audio_sha256 = $7
        WHERE id = $1 AND owner_user_id = $2 AND status = 'RESERVED' AND reserved_until > now()
        RETURNING ${META_COLUMNS}`,
      [String(id || ''), String(userId || ''), audio, mimeType, Math.round(durationMs), audio.length, sha]
    );
    return toRecording(result.rows[0]);
  }

  async getRecording(id) {
    const result = await this.pool.query(
      `SELECT ${META_COLUMNS} FROM vradio_recordings WHERE id = $1`,
      [String(id || '')]
    );
    return toRecording(result.rows[0]);
  }

  async getAudio(id) {
    const result = await this.pool.query(
      `SELECT audio, mime_type FROM vradio_recordings WHERE id = $1 AND status = 'ACTIVE'`,
      [String(id || '')]
    );
    const row = result.rows[0];
    if (!row || !row.audio) return null;
    return { audio: Buffer.from(row.audio), mimeType: row.mime_type || 'audio/mpeg' };
  }

  // Owner or an authorised deleter (decided by the service layer). Frees the wave.
  async remove({ id, actorUserId, actorName, canDeleteAny }) {
    return this.withTransaction(async (client) => {
      const found = await client.query(
        `SELECT ${META_COLUMNS} FROM vradio_recordings WHERE id = $1 FOR UPDATE`,
        [String(id || '')]
      );
      const row = found.rows[0];
      if (!row) return { ok: false, code: 'NOT_FOUND' };
      if (row.status !== 'ACTIVE' && row.status !== 'RESERVED') return { ok: false, code: 'ALREADY_REMOVED' };
      if (canDeleteAny !== true && row.owner_user_id !== String(actorUserId || '')) {
        return { ok: false, code: 'FORBIDDEN' };
      }
      const nextStatus = row.status === 'RESERVED' ? 'CANCELLED' : 'DELETED';
      const updated = await client.query(
        `UPDATE vradio_recordings
            SET status = $2, deleted_at = now(), deleted_by_user_id = $3, deleted_by_name = $4, audio = NULL
          WHERE id = $1
          RETURNING ${META_COLUMNS}`,
        [row.id, nextStatus, String(actorUserId || ''), String(actorName || '')]
      );
      return { ok: true, recording: toRecording(updated.rows[0]), previousStatus: row.status };
    });
  }

  // Command view: published and deleted recordings (cancelled/expired reservations are noise).
  async listRecordings(limit = CHIEF_LIST_LIMIT) {
    const max = Math.max(1, Math.min(Number(limit) || CHIEF_LIST_LIMIT, 500));
    const result = await this.pool.query(
      `SELECT ${META_COLUMNS}
         FROM vradio_recordings
        WHERE status IN ('ACTIVE', 'DELETED')
        ORDER BY COALESCE(published_at, created_at) DESC
        LIMIT $1`,
      [max]
    );
    return result.rows.map(toRecording);
  }
}

module.exports = {
  VoiceRadioStore,
  SCHEMA_SQL,
  WAVE_MIN,
  WAVE_MAX,
  RESERVATION_TTL_MS,
  normalizeWaveNumber,
  normalizeWaveCode
};
