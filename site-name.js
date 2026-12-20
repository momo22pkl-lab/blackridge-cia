'use strict';

/*
  Central site name (تغيير اسم الموقع).

  - The name is stored in state.settings.siteName (the existing PostgreSQL/JSON state).
  - While the name is the default "BLACK RIDGE" nothing is rewritten at all.
  - When a different name is saved, the server replaces the *display* name in the HTML,
    JavaScript and manifest files it serves (pages, notification cards, OSD document and
    print templates, page titles). Identifiers such as socket event names, storage keys,
    file names, database tables, the cipher format prefix and API JSON are never touched.
*/

const crypto = require('node:crypto');

const DEFAULT_SITE_NAME = 'BLACK RIDGE';
const MIN_NAME_LENGTH = 2;
const MAX_NAME_LENGTH = 40;
const MIN_PASSWORD_LENGTH = 8;
const PASSWORD_ENV = 'SECTOR_BRANDING_ACCESS_CODE';

// The cipher engine uses the BLACKRIDGE-CIPHER format prefix; it is served untouched.
const REWRITE_SKIP_PATHS = new Set(['/blackridge-cipher.js']);
const REWRITABLE_CONTENT_TYPE = /(?:text\/html|javascript|manifest\+json)/i;

let nameReader = () => '';

function configureSiteName(reader) {
  nameReader = typeof reader === 'function' ? reader : () => '';
}

function validateSiteName(input) {
  const value = String(input == null ? '' : input).replace(/\s+/g, ' ').trim();
  if (value.length < MIN_NAME_LENGTH || value.length > MAX_NAME_LENGTH) {
    return { ok: false, message: 'يجب أن يتراوح طول الاسم بين ' + MIN_NAME_LENGTH + ' و' + MAX_NAME_LENGTH + ' حرفًا.' };
  }
  // Letters (any language), numbers, spaces, dot, hyphen, underscore and middle dot only. Quotes, slashes,
  // angle brackets and similar symbols are refused because the name is placed inside page code.
  if (!/^[\p{L}\p{M}\p{N} .\-_·]+$/u.test(value) || !/[\p{L}\p{N}]/u.test(value)) {
    return { ok: false, message: 'يمكن استخدام الحروف والأرقام والمسافة والنقطة والشرطة فقط (بدون علامات اقتباس أو رموز خاصة).' };
  }
  return { ok: true, name: value };
}

function currentSiteName() {
  let stored = '';
  try { stored = nameReader(); } catch (_error) { stored = ''; }
  const checked = validateSiteName(stored);
  return checked.ok ? checked.name : DEFAULT_SITE_NAME;
}

// Upper-case form used for the places that originally showed "BLACK RIDGE" in capitals.
function brandUpper() {
  return currentSiteName().toUpperCase();
}

// Short form of the name (e.g. "SILVER HARBOR" -> "SH"), used where the old text showed the "BR" initials.
function siteNameInitials(name) {
  const words = String(name || '').toUpperCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (!words.length) return '';
  const letters = (word) => Array.from(word);
  return words.length > 1 ? letters(words[0])[0] + letters(words[1])[0] : letters(words[0]).slice(0, 2).join('');
}

function rewriteSiteName(text, name) {
  const value = String(name || DEFAULT_SITE_NAME);
  if (value === DEFAULT_SITE_NAME) return String(text);
  const upper = value.toUpperCase();
  const initials = siteNameInitials(value);
  return String(text)
    .replace(/BLACK RIDGE/g, () => upper)
    .replace(/Black Ridge/g, () => value)
    .replace(/BLACKRIDGE(?![-_A-Za-z0-9/:])/g, () => upper)
    .replace(/\bBR CIA\b/g, () => initials + ' CIA');
}

function createSiteNameRewriter() {
  return function siteNameRewriter(req, res, next) {
    if (req.method !== 'GET') return next();
    const name = currentSiteName();
    const requestPath = String(req.path || String(req.url || '').split('?')[0]);
    if (name === DEFAULT_SITE_NAME || REWRITE_SKIP_PATHS.has(requestPath)) return next();

    // A cached copy would still carry the old name, so conditional requests are not answered with 304.
    delete req.headers['if-none-match'];
    delete req.headers['if-modified-since'];

    const originalWrite = res.write;
    const originalEnd = res.end;
    const chunks = [];
    let buffering = null;

    const decide = () => {
      if (buffering === null) {
        buffering = res.statusCode === 200 && REWRITABLE_CONTENT_TYPE.test(String(res.getHeader('Content-Type') || ''));
      }
      return buffering;
    };
    const toBuffer = (chunk, encoding) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding || 'utf8'));

    res.write = function write(chunk, encoding, callback) {
      if (!decide()) return originalWrite.apply(res, arguments);
      if (typeof encoding === 'function') { callback = encoding; encoding = undefined; }
      if (chunk != null) chunks.push(toBuffer(chunk, encoding));
      if (typeof callback === 'function') process.nextTick(callback);
      return true;
    };

    res.end = function end(chunk, encoding, callback) {
      if (typeof chunk === 'function') { callback = chunk; chunk = undefined; encoding = undefined; }
      else if (typeof encoding === 'function') { callback = encoding; encoding = undefined; }
      res.write = originalWrite;
      res.end = originalEnd;
      if (!decide()) return originalEnd.call(res, chunk, encoding, callback);
      if (chunk != null) chunks.push(toBuffer(chunk, encoding));
      const body = Buffer.from(rewriteSiteName(Buffer.concat(chunks).toString('utf8'), name), 'utf8');
      res.removeHeader('ETag');
      res.removeHeader('Last-Modified');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Content-Length', body.length);
      return originalEnd.call(res, body, callback);
    };
    return next();
  };
}

function passwordMatches(candidate, expected) {
  const a = crypto.createHash('sha256').update(String(candidate == null ? '' : candidate)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function createAttemptLimiter({ maxFailures = 5, lockMs = 10 * 60 * 1000, now = () => Date.now() } = {}) {
  const failures = new Map();
  return {
    isLocked(key) {
      const entry = failures.get(key);
      if (!entry) return false;
      if (entry.lockedUntil && entry.lockedUntil > now()) return true;
      if (entry.lockedUntil) failures.delete(key);
      return false;
    },
    fail(key) {
      const entry = failures.get(key) || { count: 0, lockedUntil: 0 };
      entry.count += 1;
      if (entry.count >= maxFailures) { entry.lockedUntil = now() + lockMs; entry.count = 0; }
      failures.set(key, entry);
    },
    reset(key) { failures.delete(key); }
  };
}

const passwordAttempts = createAttemptLimiter();

function registerSiteNameSocket(socket, deps) {
  const { requireSocketUser, isChief, getState, saveState, addAuditLog, ok, no, broadcast } = deps;

  // Server-side gate shared by both steps: active CIA CHIEF account + the private password.
  function authorize(payload, cb) {
    const actor = requireSocketUser(socket);
    if (!actor || !isChief(actor)) {
      no(cb, 'هذه الميزة متاحة لقائد القطاع (CIA CHIEF) فقط.');
      return null;
    }
    const expected = String(process.env[PASSWORD_ENV] || '');
    if (expected.length < MIN_PASSWORD_LENGTH) {
      no(cb, 'لم يتم ضبط كلمة مرور تغيير اسم الموقع على الخادم بعد.');
      return null;
    }
    if (passwordAttempts.isLocked(actor.id)) {
      no(cb, 'تم إيقاف المحاولات مؤقتًا بسبب كلمة مرور خاطئة متكررة. حاول بعد عدة دقائق.');
      return null;
    }
    if (!passwordMatches(payload && payload.password, expected)) {
      passwordAttempts.fail(actor.id);
      no(cb, 'كلمة المرور غير صحيحة.');
      return null;
    }
    passwordAttempts.reset(actor.id);
    return actor;
  }

  socket.on('siteName:unlock', (payload, cb) => {
    if (typeof cb !== 'function') return;
    try {
      const actor = authorize(payload, cb);
      if (!actor) return;
      ok(cb, { name: currentSiteName() });
    } catch (_error) {
      no(cb, 'تعذر التحقق الآن. أعد المحاولة.');
    }
  });

  socket.on('siteName:save', async (payload, cb) => {
    if (typeof cb !== 'function') return;
    try {
      const actor = authorize(payload, cb);
      if (!actor) return;
      const checked = validateSiteName(payload && payload.name);
      if (!checked.ok) return no(cb, checked.message);
      const state = getState();
      const previous = currentSiteName();
      const previousStored = state.settings ? state.settings.siteName : undefined;
      state.settings = state.settings || {};
      state.settings.siteName = checked.name;
      try {
        addAuditLog('SITE_NAME_CHANGED', actor, null, 'تغيير اسم الموقع من «' + previous + '» إلى «' + checked.name + '»');
        await saveState();
      } catch (error) {
        state.settings.siteName = previousStored; // keep memory identical to what is saved
        throw error;
      }
      if (typeof broadcast === 'function') broadcast('siteName:changed', { name: checked.name });
      return ok(cb, { name: checked.name });
    } catch (_error) {
      return no(cb, 'تعذر حفظ الاسم. أعد المحاولة.');
    }
  });
}

module.exports = {
  DEFAULT_SITE_NAME,
  PASSWORD_ENV,
  configureSiteName,
  validateSiteName,
  currentSiteName,
  brandUpper,
  rewriteSiteName,
  siteNameInitials,
  createSiteNameRewriter,
  passwordMatches,
  createAttemptLimiter,
  registerSiteNameSocket
};
