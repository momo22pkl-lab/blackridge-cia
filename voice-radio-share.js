'use strict';

/* External listen-only links. Only a SHA-256 of each token is stored. */
const crypto = require('node:crypto');

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

async function createShare(pool, recordingId, createdBy, days) {
  const token = crypto.randomBytes(32).toString('base64url');
  await pool.query(
    `INSERT INTO vradio_shares (token_hash, recording_id, created_by, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(days => $4))`,
    [hash(token), recordingId, createdBy, days]
  );
  return token;
}

async function revokeShares(pool, recordingId) {
  const result = await pool.query(
    'UPDATE vradio_shares SET revoked_at = now() WHERE recording_id = $1 AND revoked_at IS NULL',
    [recordingId]
  );
  return result.rowCount;
}

function page(body, nonce) {
  return '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>رسالة صوتية</title>' +
    '<style>body{margin:0;min-height:100vh;display:grid;place-content:center;gap:16px;text-align:center;background:#0c0e0f;color:#dfe7e2;font-family:sans-serif}button{padding:12px 24px}</style>' +
    body + (nonce ? '<script nonce="' + nonce + '">var a=document.querySelector("audio"),b=document.querySelector("button");a.play().catch(function(){b.hidden=false});b.onclick=function(){a.play();b.hidden=true}</script>' : '');
}

function registerShareRoute(app, getStore) {
  app.get('/r/:token', async (req, res) => {
    const nonce = crypto.randomBytes(16).toString('base64');
    res.set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex, nofollow',
      'Content-Security-Policy': `default-src 'none'; media-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`
    });
    try {
      const token = String(req.params.token || '');
      const store = getStore();
      if (!store || !/^[A-Za-z0-9_-]{43}$/.test(token)) return res.status(404).send(page('<p>الرابط غير صالح.</p>'));
      const result = await store.pool.query(
        `SELECT r.audio FROM vradio_shares s JOIN vradio_recordings r ON r.id = s.recording_id
          WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND r.status = 'ACTIVE'`,
        [hash(token)]
      );
      const row = result.rows[0];
      if (!row || !row.audio) return res.status(404).send(page('<p>الرابط منتهٍ أو ملغى.</p>'));
      const data = Buffer.from(row.audio).toString('base64');
      return res.send(page('<h1>رسالة صوتية</h1><audio controls src="data:audio/mpeg;base64,' + data + '"></audio><button hidden>تشغيل</button>', nonce));
    } catch (_error) {
      return res.status(500).send(page('<p>تعذّر فتح الرابط.</p>'));
    }
  });
}

module.exports = { createShare, revokeShares, registerShareRoute };
