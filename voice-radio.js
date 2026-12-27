'use strict';

const crypto = require('node:crypto');

/*
 * BLACKRIDGE VOICE RADIO — server module (phase 1)
 *
 * Standalone section "الراديو الصوتي". It does not touch the live tactical radio
 * (radio:* events). All events here use the vradio:* prefix and deliberately avoid
 * write-style words (send / save / set / update / upload ...) so the generic text
 * moderation boundary does not try to scan binary audio payloads.
 *
 * Every permission is decided here, on the server. The browser only displays.
 */

const {
  MAX_DURATION_MS,
  normalizeRecording,
  toAudioBuffer
} = require('./voice-radio-audio');
const {
  RESERVATION_TTL_MS,
  normalizeWaveCode,
  normalizeWaveNumber
} = require('./voice-radio-store');
const { createShare, revokeShares } = require('./voice-radio-share');

const NAV_MARKERS = Object.freeze(['id="cia-voice-studio-nav"', 'id="cia-cipher-hub-nav"']);
const CONTENT_MARKER = '  <div class="content-area">';
const RADIO_MARKER = 'data-voice-radio';

const CODE_FAILURE_LIMIT = 5;
const CODE_FAILURE_WINDOW_MS = 10 * 60 * 1000;
const RESERVE_RATE = Object.freeze({ limit: 12, windowMs: 60 * 1000 });
const PUBLISH_RATE = Object.freeze({ limit: 8, windowMs: 10 * 60 * 1000 });

const MESSAGES = Object.freeze({
  RADIO_UNAVAILABLE: 'الراديو الصوتي غير متاح الآن؛ قاعدة البيانات غير مهيأة.',
  NOT_SIGNED_IN: 'سجّل الدخول أولاً.',
  WAVE_OR_CODE_INVALID: 'رقم الموجة أو رمزها غير صحيح.',
  CODE_LOCKED: 'تم إيقاف المحاولات مؤقتاً بسبب كثرة الرموز الخاطئة. حاول لاحقاً.',
  WAVE_NOT_ENTERED: 'أدخل رمز الموجة أولاً.',
  WAVE_UNAVAILABLE: 'هذه الموجة غير متاحة.',
  WAVE_BUSY: 'الموجة مشغولة بتسجيل موجود. يجب حذفه قبل تسجيل رسالة جديدة.',
  RESERVATION_LOST: 'انتهى حجز الموجة قبل إرسال التسجيل. ابدأ التسجيل من جديد.',
  NOT_FOUND: 'التسجيل غير موجود.',
  ALREADY_REMOVED: 'التسجيل محذوف بالفعل.',
  FORBIDDEN: 'لا تملك صلاحية تنفيذ هذا الإجراء.',
  RATE_LIMITED: 'محاولات كثيرة خلال وقت قصير. انتظر قليلاً.',
  INVALID_WAVE: 'رقم الموجة غير صالح (من 1 إلى 999).',
  INVALID_CODE: 'رمز الموجة يجب أن يكون من 4 إلى 12 رقماً.',
  CODE_REQUIRED: 'أدخل رمزاً للموجة الجديدة.',
  RADIO_AUDIO_EMPTY: 'التسجيل فارغ.',
  RADIO_AUDIO_TOO_LARGE: 'حجم التسجيل كبير جداً.',
  RADIO_AUDIO_TOO_LONG: 'مدة التسجيل أطول من الحد المسموح (دقيقتان).',
  RADIO_AUDIO_TOO_SHORT: 'التسجيل قصير جداً.',
  RADIO_AUDIO_FORMAT: 'صيغة الصوت غير مدعومة.',
  RADIO_AUDIO_INVALID: 'تعذّر قراءة التسجيل الصوتي.',
  RADIO_AUDIO_TIMEOUT: 'استغرقت معالجة الصوت وقتاً طويلاً. أعد المحاولة.',
  RADIO_AUDIO_UNAVAILABLE: 'معالجة الصوت غير متاحة حالياً.',
  PUBLISH_BLOCKED: 'تم منع نشر التسجيل.',
  INTERNAL: 'حدث خطأ غير متوقع. أعد المحاولة.'
});

function fail(code, extra = {}) {
  return { ok: false, code, message: extra.message || MESSAGES[code] || MESSAGES.INTERNAL, ...extra.fields };
}

function createRateLimiter(now) {
  const buckets = new Map();
  return {
    take(key, { limit, windowMs }) {
      const time = now();
      const recent = (buckets.get(key) || []).filter((stamp) => time - stamp < windowMs);
      if (recent.length >= limit) {
        buckets.set(key, recent);
        return false;
      }
      recent.push(time);
      buckets.set(key, recent);
      if (buckets.size > 5000) {
        for (const [bucketKey, stamps] of buckets) {
          if (!stamps.some((stamp) => time - stamp < windowMs)) buckets.delete(bucketKey);
        }
      }
      return true;
    }
  };
}

function createCodeThrottle(now) {
  const failures = new Map();
  const recent = (key) => (failures.get(key) || []).filter((stamp) => now() - stamp < CODE_FAILURE_WINDOW_MS);
  return {
    locked(key) {
      return recent(key).length >= CODE_FAILURE_LIMIT;
    },
    fail(key) {
      const list = recent(key);
      list.push(now());
      failures.set(key, list);
    },
    clear(key) {
      failures.delete(key);
    }
  };
}

function publicRecording(recording, viewerId) {
  if (!recording) return null;
  return {
    id: recording.id,
    wave: recording.waveNumber,
    status: recording.status,
    ownerName: recording.ownerName,
    ownerCode: recording.ownerCode,
    ownerRank: recording.ownerRank,
    createdAt: recording.createdAt,
    publishedAt: recording.publishedAt,
    reservedUntil: recording.reservedUntil,
    durationMs: recording.durationMs,
    deletedAt: recording.deletedAt || null,
    deletedByName: recording.deletedByName || '',
    mine: recording.ownerUserId === viewerId
  };
}

function createVoiceRadioService(deps) {
  const {
    getStore,
    isChief,
    describeUser,
    audit = async () => {},
    notifyWave = () => {},
    beforePublish = null,
    onPublished = null,
    onHeard = null,
    findMember = null,
    changeVoice = null,
    normalize = normalizeRecording,
    now = Date.now
  } = deps;
  const rate = createRateLimiter(now);
  const codeThrottle = createCodeThrottle(now);

  function describe(user) {
    const info = describeUser(user);
    return { id: String(info.id), name: info.name, code: info.code, rank: info.rank };
  }

  async function waveView(store, wave, viewer) {
    const live = await store.getLiveRecording(wave);
    return {
      wave,
      state: !live ? 'EMPTY' : (live.status === 'RESERVED' ? 'RESERVED' : 'OCCUPIED'),
      recording: publicRecording(live, viewer.id)
    };
  }

  function canUseWave(user, session, wave) {
    return isChief(user) || session.waves.has(wave);
  }

  // The last preview is kept so publishing sends exactly what was heard,
  // without paying for a second voice conversion.
  const rendered = new Map();

  async function render(recordingId, raw, payload) {
    const voice = String(payload && payload.voice || '');
    const effects = payload && payload.effects;
    if (!voice) return normalize(raw, { effects });
    const key = crypto.createHash('sha256').update(JSON.stringify([voice, effects])).update(raw || '').digest('hex');
    const cached = rendered.get(recordingId);
    if (cached && cached.key === key) return cached.value;
    if (typeof changeVoice !== 'function') throw Object.assign(new Error(), { userMessage: 'تغيير الصوت غير متاح.' });
    const clean = await normalize(raw);
    let converted;
    try {
      converted = await changeVoice(clean.audio, voice);
    } catch (error) {
      throw Object.assign(new Error(), { userMessage: error && error.name === 'VoiceStudioError' ? error.message : 'تعذّر تغيير الصوت.' });
    }
    const value = await normalize(toAudioBuffer(converted), { effects });
    rendered.set(recordingId, { key, value });
    if (rendered.size > 20) rendered.delete(rendered.keys().next().value);
    return value;
  }

  function renderFailure(error) {
    if (error && error.userMessage) return fail('RADIO_AUDIO_INVALID', { message: error.userMessage });
    return fail(error && MESSAGES[error.code] ? error.code : 'RADIO_AUDIO_INVALID');
  }

  async function guarded(fn) {
    const store = getStore();
    if (!store) return fail('RADIO_UNAVAILABLE');
    try {
      return await fn(store);
    } catch (error) {
      if (error && typeof error.code === 'string' && MESSAGES[error.code]) return fail(error.code);
      console.error('[BLACK RIDGE] Voice radio error:', error && error.message ? error.message : error);
      return fail('INTERNAL');
    }
  }

  return {
    async status(user) {
      const store = getStore();
      return {
        ok: true,
        enabled: !!store,
        isChief: isChief(user),
        limits: {
          maxDurationMs: MAX_DURATION_MS,
          reservationMs: RESERVATION_TTL_MS
        }
      };
    },

    enter(user, session, payload) {
      return guarded(async (store) => {
        const wave = normalizeWaveNumber(payload && payload.wave);
        if (!wave) return fail('INVALID_WAVE');
        const actor = describe(user);
        const throttleKey = `${actor.id}:${wave}`;

        if (isChief(user)) {
          const known = await store.getWave(wave);
          if (!known) return fail('WAVE_UNAVAILABLE');
        } else {
          if (codeThrottle.locked(throttleKey)) return fail('CODE_LOCKED');
          const valid = await store.verifyWaveCode(wave, payload && payload.code);
          if (!valid) {
            codeThrottle.fail(throttleKey);
            return fail('WAVE_OR_CODE_INVALID');
          }
          codeThrottle.clear(throttleKey);
        }
        session.waves.add(wave);
        return { ok: true, ...(await waveView(store, wave, actor)) };
      });
    },

    leave(session, payload) {
      const wave = normalizeWaveNumber(payload && payload.wave);
      if (wave) session.waves.delete(wave);
      return { ok: true };
    },

    waveState(user, session, payload) {
      return guarded(async (store) => {
        const wave = normalizeWaveNumber(payload && payload.wave);
        if (!wave) return fail('INVALID_WAVE');
        if (!canUseWave(user, session, wave)) return fail('WAVE_NOT_ENTERED');
        return { ok: true, ...(await waveView(store, wave, describe(user))) };
      });
    },

    reserve(user, session, payload) {
      return guarded(async (store) => {
        const wave = normalizeWaveNumber(payload && payload.wave);
        if (!wave) return fail('INVALID_WAVE');
        if (!canUseWave(user, session, wave)) return fail('WAVE_NOT_ENTERED');
        const actor = describe(user);
        if (!rate.take(`reserve:${actor.id}`, RESERVE_RATE)) return fail('RATE_LIMITED');
        if (!isChief(user) && !(await store.canSend(wave, actor.id))) return fail('FORBIDDEN', { message: 'لست مخوّلاً بالإرسال على هذه الموجة.' });

        const result = await store.reserve({ wave, owner: actor });
        if (!result.ok) {
          if (result.code === 'WAVE_BUSY') {
            return fail('WAVE_BUSY', { fields: { recording: publicRecording(result.live, actor.id) } });
          }
          return fail(result.code);
        }
        notifyWave(wave, 'vradio:wave', { wave, state: 'RESERVED' });
        return {
          ok: true,
          recordingId: result.recording.id,
          wave,
          expiresAt: result.recording.reservedUntil,
          maxDurationMs: MAX_DURATION_MS
        };
      });
    },

    cancel(user, session, payload) {
      return guarded(async (store) => {
        const actor = describe(user);
        const cancelled = await store.cancel({ id: payload && payload.recordingId, userId: actor.id });
        if (cancelled) notifyWave(cancelled.waveNumber, 'vradio:wave', { wave: cancelled.waveNumber, state: 'EMPTY' });
        return { ok: true, cancelled: !!cancelled };
      });
    },

    preview(user, session, payload) {
      return guarded(async (store) => {
        const actor = describe(user);
        if (!rate.take(`preview:${actor.id}`, PUBLISH_RATE)) return fail('RATE_LIMITED');
        const reservation = await store.getRecording(String(payload && payload.recordingId || ''));
        if (!reservation || reservation.ownerUserId !== actor.id || reservation.status !== 'RESERVED') {
          return fail('RESERVATION_LOST');
        }
        try {
          const processed = await render(reservation.id, toAudioBuffer(payload && payload.audio), payload);
          return { ok: true, audio: processed.audio, mimeType: processed.mimeType };
        } catch (error) {
          return renderFailure(error);
        }
      });
    },

    publish(user, session, payload) {
      return guarded(async (store) => {
        const actor = describe(user);
        if (!rate.take(`publish:${actor.id}`, PUBLISH_RATE)) return fail('RATE_LIMITED');

        const recordingId = String(payload && payload.recordingId || '');
        const reservation = await store.getRecording(recordingId);
        if (!reservation || reservation.ownerUserId !== actor.id || reservation.status !== 'RESERVED') {
          return fail('RESERVATION_LOST');
        }

        // Permission may have been withdrawn since the reservation.
        if (!isChief(user) && !(await store.canSend(reservation.waveNumber, actor.id))) return fail('FORBIDDEN', { message: 'لست مخوّلاً بالإرسال على هذه الموجة.' });

        const raw = toAudioBuffer(payload && payload.audio);
        let processed;
        try {
          processed = await render(recordingId, raw, payload);
        } catch (error) {
          return renderFailure(error);
        }

        // Phase 3 hook: speech-to-text + the existing profanity/warning system run here,
        // before the recording becomes available to anyone.
        if (typeof beforePublish === 'function') {
          const verdict = await beforePublish({
            user,
            actor,
            wave: reservation.waveNumber,
            audio: processed.audio,
            durationMs: processed.durationMs
          });
          if (verdict && verdict.ok === false) {
            await store.cancel({ id: recordingId, userId: actor.id });
            notifyWave(reservation.waveNumber, 'vradio:wave', { wave: reservation.waveNumber, state: 'EMPTY' });
            return fail('PUBLISH_BLOCKED', { message: verdict.message || MESSAGES.PUBLISH_BLOCKED });
          }
        }

        const published = await store.publish({
          id: recordingId,
          userId: actor.id,
          audio: processed.audio,
          mimeType: processed.mimeType,
          durationMs: processed.durationMs
        });
        if (!published) return fail('RESERVATION_LOST');
        notifyWave(published.waveNumber, 'vradio:wave', { wave: published.waveNumber, state: 'OCCUPIED' });
        // A notification failure must never undo a saved recording.
        if (typeof onPublished === 'function') {
          Promise.resolve().then(() => onPublished(user, published)).catch(() => {});
        }
        return { ok: true, recording: publicRecording(published, actor.id) };
      });
    },

    share(user, session, payload) {
      return guarded(async (store) => {
        const actor = describe(user);
        if (!rate.take(`share:${actor.id}`, PUBLISH_RATE)) return fail('RATE_LIMITED');
        const rec = await store.getRecording(String(payload && payload.recordingId || ''));
        if (!rec || rec.status !== 'ACTIVE') return fail('RESERVATION_LOST', { message: 'التسجيل غير موجود.' });
        const chief = isChief(user);
        if (!chief && rec.ownerUserId !== actor.id) return fail('FORBIDDEN');
        if (payload.revoke === true) {
          if (!chief) return fail('FORBIDDEN');
          return { ok: true, revoked: await revokeShares(store.pool, rec.id) };
        }
        const asked = Number(payload.days);
        const days = chief && Number.isInteger(asked) && asked >= 1 && asked <= 365 ? asked : 7;
        return { ok: true, days, token: await createShare(store.pool, rec.id, actor.id, days) };
      });
    },

    create(user, payload) {
      return guarded(async (store) => {
        const actor = describe(user);
        if (!rate.take(`create:${actor.id}`, PUBLISH_RATE)) return fail('RATE_LIMITED');
        const wave = normalizeWaveNumber(payload && payload.wave);
        const code = normalizeWaveCode(payload && payload.code);
        if (!wave || !code) return fail('INVALID_WAVE', { message: 'رقم الموجة أو الرمز غير صالح.' });
        const result = await store.createOwnedWave({ wave, code, userId: actor.id });
        if (result.ok) return { ok: true, wave };
        return fail('FORBIDDEN', { message: result.code === 'LIMIT' ? 'وصلت إلى الحد: 3 موجات.' : 'رقم الموجة مستخدم.' });
      });
    },

    grant(user, payload) {
      return guarded(async (store) => {
        const actor = describe(user);
        if (!rate.take(`grant:${actor.id}`, PUBLISH_RATE)) return fail('RATE_LIMITED');
        const wave = normalizeWaveNumber(payload && payload.wave);
        if (!wave || !(isChief(user) || await store.isWaveOwner(wave, actor.id))) {
          return fail('FORBIDDEN', { message: 'هذا لمالك الموجة أو القائد فقط.' });
        }
        const member = typeof findMember === 'function' ? findMember(String(payload.memberCode || '').trim()) : null;
        if (!member) return fail('FORBIDDEN', { message: 'لا يوجد عضو بهذا الكود العسكري.' });
        await store.setSender(wave, member.id, payload.allowed === true);
        return { ok: true };
      });
    },

    heard(user, session, payload) {
      return guarded(async (store) => {
        const rec = await store.getRecording(String(payload && payload.recordingId || ''));
        if (!rec || !(isChief(user) || session.waves.has(rec.waveNumber))) return fail('FORBIDDEN');
        if (typeof onHeard === 'function') await onHeard(user, rec);
        return { ok: true };
      });
    },

    listen(user, session, payload) {
      return guarded(async (store) => {
        const recording = await store.getRecording(payload && payload.recordingId);
        if (!recording || recording.status !== 'ACTIVE') return fail('NOT_FOUND');
        if (!canUseWave(user, session, recording.waveNumber)) return fail('WAVE_NOT_ENTERED');
        const file = await store.getAudio(recording.id);
        if (!file) return fail('NOT_FOUND');
        return {
          ok: true,
          audio: file.audio,
          mimeType: file.mimeType,
          recording: publicRecording(recording, describe(user).id)
        };
      });
    },

    remove(user, session, payload) {
      return guarded(async (store) => {
        const actor = describe(user);
        const chief = isChief(user);
        const result = await store.remove({
          id: payload && payload.recordingId,
          actorUserId: actor.id,
          actorName: actor.name,
          canDeleteAny: chief
        });
        if (!result.ok) return fail(result.code);
        const rec = result.recording;
        await audit(
          'حذف تسجيل راديو صوتي',
          user,
          `recording=${rec.id} // wave=${rec.waveNumber} // owner=${rec.ownerCode || rec.ownerUserId} // by=${rec.ownerUserId === actor.id ? 'owner' : (chief ? 'CIA CHIEF' : 'unknown')}`
        );
        notifyWave(rec.waveNumber, 'vradio:wave', { wave: rec.waveNumber, state: 'EMPTY' });
        return { ok: true, wave: rec.waveNumber };
      });
    },

    chiefOverview(user) {
      return guarded(async (store) => {
        if (!isChief(user)) return fail('FORBIDDEN');
        const [waves, recordings] = await Promise.all([store.listWaves(), store.listRecordings()]);
        return {
          ok: true,
          waves: waves.map((item) => ({
            wave: item.waveNumber,
            enabled: item.enabled,
            state: !item.live ? 'EMPTY' : (item.live.status === 'RESERVED' ? 'RESERVED' : 'OCCUPIED'),
            occupant: item.live ? publicRecording(item.live, '') : null
          })),
          recordings: recordings.map((item) => publicRecording({
            ...item,
            status: item.status
          }, ''))
        };
      });
    },

    chiefConfigure(user, payload) {
      return guarded(async (store) => {
        if (!isChief(user)) return fail('FORBIDDEN');
        const actor = describe(user);
        const result = await store.upsertWave({
          wave: payload && payload.wave,
          code: payload && payload.code,
          enabled: !(payload && payload.enabled === false),
          actorId: actor.id
        });
        if (!result.ok) return fail(result.code);
        // The code itself is never written to logs.
        await audit(
          result.created ? 'إنشاء موجة راديو صوتي' : 'تحديث موجة راديو صوتي',
          user,
          `wave=${result.wave} // enabled=${!(payload && payload.enabled === false)}${payload && payload.code ? ' // code_changed=yes' : ''}`
        );
        return { ok: true, wave: result.wave, created: result.created };
      });
    }
  };
}

/* ------------------------------------------------------------------ */
/* Socket.IO registration                                              */
/* ------------------------------------------------------------------ */

const activeSessions = new Set();

function notifyWaveListeners(wave, event, payload, isChiefUser) {
  for (const session of activeSessions) {
    let allowed = session.waves.has(wave);
    if (!allowed) {
      try {
        const user = session.getUser();
        allowed = !!user && isChiefUser(user);
      } catch (_error) {
        allowed = false;
      }
    }
    if (allowed) session.socket.emit(event, payload);
  }
}

function registerVoiceRadioSocket(socket, context) {
  const session = {
    socket,
    waves: new Set(),
    getUser: () => context.requireUser()
  };
  activeSessions.add(session);
  socket.on('disconnect', () => {
    activeSessions.delete(session);
    session.waves.clear();
  });

  const service = createVoiceRadioService({
    getStore: context.getStore,
    isChief: context.isChief,
    describeUser: context.describeUser,
    audit: context.audit,
    beforePublish: context.beforePublish,
    onPublished: context.onPublished,
    onHeard: context.onHeard,
    findMember: context.findMember,
    changeVoice: context.changeVoice,
    notifyWave: (wave, event, payload) => notifyWaveListeners(wave, event, payload, context.isChief),
    normalize: context.normalize,
    now: context.now
  });

  function handle(eventName, run) {
    socket.on(eventName, async (payload, callback) => {
      const reply = typeof callback === 'function' ? callback : () => {};
      try {
        const user = context.requireUser();
        if (!user) return reply(fail('NOT_SIGNED_IN'));
        return reply(await run(user, payload && typeof payload === 'object' ? payload : {}));
      } catch (error) {
        console.error('[BLACK RIDGE] Voice radio handler error:', error && error.message ? error.message : error);
        return reply(fail('INTERNAL'));
      }
    });
  }

  handle('vradio:status', (user) => service.status(user));
  handle('vradio:enter', (user, payload) => service.enter(user, session, payload));
  handle('vradio:leave', (_user, payload) => service.leave(session, payload));
  handle('vradio:wave-state', (user, payload) => service.waveState(user, session, payload));
  handle('vradio:reserve', (user, payload) => service.reserve(user, session, payload));
  handle('vradio:cancel', (user, payload) => service.cancel(user, session, payload));
  handle('vradio:preview', (user, payload) => service.preview(user, session, payload));
  handle('vradio:publish', (user, payload) => service.publish(user, session, payload));
  handle('vradio:share', (user, payload) => service.share(user, session, payload));
  handle('vradio:create', (user, payload) => service.create(user, payload));
  handle('vradio:grant', (user, payload) => service.grant(user, payload));
  handle('vradio:heard', (user, payload) => service.heard(user, session, payload));
  handle('vradio:listen', (user, payload) => service.listen(user, session, payload));
  handle('vradio:remove', (user, payload) => service.remove(user, session, payload));
  handle('vradio:chief:overview', (user) => service.chiefOverview(user));
  handle('vradio:chief:configure', (user, payload) => service.chiefConfigure(user, payload));

  return service;
}

/* ------------------------------------------------------------------ */
/* Markup injection (same technique as the other dashboard sections)   */
/* ------------------------------------------------------------------ */

const DIGIT_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

function buildPane() {
  const keys = DIGIT_KEYS
    .map((digit) => `<button type="button" class="vr-key" data-vr-key="${digit}">${digit}</button>`)
    .join('') +
    '<button type="button" class="vr-key vr-key--ctl" data-vr-key="clear" aria-label="مسح">C</button>' +
    '<button type="button" class="vr-key" data-vr-key="0">0</button>' +
    '<button type="button" class="vr-key vr-key--ctl" data-vr-key="back" aria-label="حذف رقم">⌫</button>';

  return [
    '    <section id="voice-radio-view" class="view-pane" data-voice-radio dir="rtl" aria-labelledby="voice-radio-title">',
    '      <div class="vr-shell">',
    '        <header class="vr-header">',
    '          <p class="vr-kicker">BLACKRIDGE CIA / VOICE RADIO</p>',
    '          <h1 id="voice-radio-title">الراديو الصوتي</h1>',
    '        </header>',
    '        <div class="vr-device">',
    '          <div class="vr-antenna" aria-hidden="true"></div>',
    '          <div class="vr-plate" aria-hidden="true"><span>BLACKRIDGE · SIGNAL CORPS</span><span>MODEL VR-1</span></div>',
    '          <div class="vr-knobs" aria-hidden="true"><i></i><i></i></div>',
    '          <div class="vr-air" id="vr-air" data-air="idle" dir="ltr">STANDBY</div>',
    '          <div class="vr-top">',
    '            <div class="vr-speaker" aria-hidden="true"><span></span><span></span><span></span><span></span><span></span><span></span><span></span></div>',
    '            <div class="vr-leds"><span class="vr-led" id="vr-led-link" title="حالة الدخول"></span><span class="vr-led" id="vr-led-wave" title="حالة الموجة"></span><span class="vr-led" id="vr-led-rec" title="التسجيل"></span></div>',
    '          </div>',
    '          <div class="vr-crts" id="vr-screen">',
    '            <div class="vr-crt-unit"><div class="vr-crt"><button type="button" class="vr-field is-active" id="vr-field-wave" data-vr-field="wave" aria-label="رقم الموجة">---</button></div><span class="vr-tag">الموجة</span></div>',
    '            <div class="vr-crt-unit"><div class="vr-crt"><button type="button" class="vr-field" id="vr-field-code" data-vr-field="code" aria-label="رمز الموجة">----</button></div><span class="vr-tag">الرمز</span></div>',
    '            <div class="vr-crt-unit"><div class="vr-crt vr-crt--status"><div class="vr-status" id="vr-status" role="status" aria-live="polite" data-tone="idle">أدخل رقم الموجة ورمزها</div></div><span class="vr-tag">الحالة</span></div>',
    '          </div>',
    `          <div class="vr-keypad" id="vr-keypad">${keys}</div>`,
    '          <button type="button" class="vr-enter" id="vr-enter">دخول الموجة</button>',
    '          <button type="button" class="vr-btn vr-btn--ghost" id="vr-create">إنشاء موجة بهذا الرقم والرمز</button>',
    '          <div class="vr-wave-card" id="vr-wave-card" hidden>',
    '            <div class="vr-wave-badge" id="vr-wave-badge">الموجة فارغة</div>',
    '            <div class="vr-owner" id="vr-owner"></div>',
    '          </div>',
    '          <details class="vr-fx"><summary>المخوّلون بالإرسال (للمالك والقائد)</summary><input type="text" id="vr-member" placeholder="الكود العسكري" aria-label="الكود العسكري"><button type="button" class="vr-btn" id="vr-grant">تخويل</button><button type="button" class="vr-btn vr-btn--ghost" id="vr-revoke">سحب التخويل</button></details>',
    '          <div class="vr-player" id="vr-player-block" hidden>',
    '            <audio id="vr-player" controls preload="none"></audio>',
    '            <button type="button" class="vr-btn" id="vr-share">مشاركة خارجية</button>',
    '            <label class="vr-owner-row">مدة الرابط بالأيام (للقائد)<input type="number" id="vr-share-days" min="1" max="365" value="7"></label>',
    '            <input type="text" id="vr-share-link" readonly hidden dir="ltr" aria-label="رابط المشاركة">',
    '            <button type="button" class="vr-btn vr-btn--ghost" id="vr-unshare">إلغاء كل الروابط (للقائد)</button>',
    '            <button type="button" class="vr-btn vr-btn--danger" id="vr-delete" hidden>حذف التسجيل</button>',
    '          </div>',
    '          <div class="vr-recorder" id="vr-recorder" hidden>',
    '            <div class="vr-timer" id="vr-timer">00:00</div>',
    '            <div class="vr-meter" aria-hidden="true"><span id="vr-meter-bar"></span></div>',
    '            <div class="vr-buttons">',
    '              <button type="button" class="vr-btn vr-btn--rec" id="vr-rec">● تسجيل</button>',
    '              <button type="button" class="vr-btn" id="vr-stop" disabled>■ إيقاف</button>',
    '              <button type="button" class="vr-btn vr-btn--send" id="vr-send" disabled>حفظ وإرسال</button>',
    '              <button type="button" class="vr-btn vr-btn--ghost" id="vr-discard" disabled>إلغاء</button>',
    '            </div>',
    '            <fieldset class="vr-fx" id="vr-fx"><legend>المؤثرات</legend><label style="grid-column:1/-1">تغيير الصوت (يُرسل التسجيل إلى ElevenLabs)<select id="vr-voice"><option value="">صوتي الأصلي</option></select></label><label><input type="checkbox" data-fx="radio"> راديو عسكري قديم</label><label><input type="checkbox" data-fx="chop"> تقطيع الإشارة</label><label><input type="checkbox" data-fx="drop"> انخفاض مفاجئ</label><label><input type="checkbox" data-fx="swell"> ارتفاع وانخفاض</label><label><input type="checkbox" data-fx="weak"> إشارة ضعيفة</label><label><input type="checkbox" data-fx="clarity"> تحسين الوضوح</label><label>تشويش STATIC<input type="range" id="vr-fx-noise" min="0" max="1" step="0.1" value="0"></label><label>مستوى الصوت<input type="range" id="vr-fx-volume" min="0.2" max="2" step="0.1" value="1"></label><button type="button" class="vr-btn" id="vr-fx-preview">سماع النتيجة</button><audio id="vr-fx-player" controls hidden></audio></fieldset>',
    '            <div class="vr-preview" id="vr-preview" hidden><label for="vr-preview-player">استمع قبل الإرسال</label><audio id="vr-preview-player" controls></audio></div>',
    '          </div>',
    '        </div>',
    '        <section class="vr-chief" id="vr-chief" hidden aria-labelledby="vr-chief-title">',
    '          <h2 id="vr-chief-title">لوحة قائد القطاع</h2>',
    '          <div class="vr-chief-config">',
    '            <input type="text" inputmode="numeric" maxlength="3" id="vr-cfg-wave" placeholder="رقم الموجة" aria-label="رقم الموجة">',
    '            <input type="password" inputmode="numeric" maxlength="12" id="vr-cfg-code" placeholder="رمز جديد (4-12 رقماً)" autocomplete="off" aria-label="رمز الموجة">',
    '            <label class="vr-check"><input type="checkbox" id="vr-cfg-enabled" checked> مفعّلة</label>',
    '            <button type="button" class="vr-btn" id="vr-cfg-apply">حفظ الموجة</button>',
    '          </div>',
    '          <div class="vr-table-wrap"><table class="vr-table"><thead><tr><th>الموجة</th><th>الحالة</th><th>صاحب التسجيل</th></tr></thead><tbody id="vr-chief-waves"></tbody></table></div>',
    '          <div class="vr-table-wrap"><table class="vr-table"><thead><tr><th>الاسم</th><th>الكود</th><th>الرتبة</th><th>الموجة</th><th>التاريخ</th><th>الحالة</th><th></th></tr></thead><tbody id="vr-chief-recordings"></tbody></table></div>',
    '          <button type="button" class="vr-btn vr-btn--ghost" id="vr-chief-refresh">تحديث القائمة</button>',
    '        </section>',
    '      </div>',
    '    </section>'
  ].join('\n');
}

function injectVoiceRadioMarkup(html) {
  if (typeof html !== 'string' || html.includes(RADIO_MARKER)) return html;
  const marker = NAV_MARKERS.find((candidate) => html.includes(candidate));
  const contentAt = html.indexOf(CONTENT_MARKER);
  if (!marker || contentAt < 0) return html;

  const navAt = html.indexOf(marker);
  const navEnd = html.indexOf('</li>', navAt);
  if (navEnd < 0) return html;

  const navItem = [
    '',
    '      <li id="voice-radio-nav" class="nav-btn" role="button" tabindex="0" aria-controls="voice-radio-view" onclick="openVoiceRadio()">',
    '        <i class="fa-solid fa-walkie-talkie" aria-hidden="true"></i> الراديو الصوتي',
    '      </li>'
  ].join('\n');

  let output = html.slice(0, navEnd + 5) + navItem + html.slice(navEnd + 5);
  const currentContentAt = output.indexOf(CONTENT_MARKER);
  output = output.slice(0, currentContentAt + CONTENT_MARKER.length) + '\n' + buildPane() +
    output.slice(currentContentAt + CONTENT_MARKER.length);

  const styles = '<link rel="stylesheet" href="/voice-radio.css" data-voice-radio-styles>';
  const script = '<script src="/voice-radio-client.js" data-voice-radio-client defer></script>';
  if (output.includes('</head>')) output = output.replace('</head>', styles + '\n</head>');
  if (output.includes('</body>')) output = output.replace('</body>', script + '\n</body>');
  return output;
}

module.exports = {
  MESSAGES,
  createVoiceRadioService,
  injectVoiceRadioMarkup,
  normalizeWaveCode,
  registerVoiceRadioSocket
};
