'use strict';

(function attachVoiceRadio(root, factory) {
  const radio = factory(root);
  if (root && root.document) {
    root.openVoiceRadio = radio.openVoiceRadio;
    radio.initialize();
  }
  if (typeof module === 'object' && module.exports) {
    module.exports = { createVoiceRadioClient: factory, formatDuration: radio.formatDuration, pickMimeType: radio.pickMimeType };
  }
})(typeof window !== 'undefined' ? window : undefined, function createVoiceRadioClient(root) {
  const MAX_RECORD_MS = 118 * 1000;
  const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];

  let initialized = false;
  let socket = null;
  let isChief = false;
  let enabled = false;
  let activeField = 'wave';
  const input = { wave: '', code: '' };

  let enteredWave = null;
  let waveInfo = null;
  let playerUrl = '';

  let mediaStream = null;
  let recorder = null;
  let chunks = [];
  let reservation = null;
  let recordStartedAt = 0;
  let timerHandle = null;
  let stopTimeout = null;
  let audioContext = null;
  let meterFrame = null;
  let recordedBlob = null;
  let previewUrl = '';
  let busy = false;

  function el(id) {
    return root && root.document ? root.document.getElementById(id) : null;
  }

  function formatDuration(ms) {
    const total = Math.max(0, Math.floor(Number(ms) / 1000) || 0);
    const minutes = String(Math.floor(total / 60)).padStart(2, '0');
    const seconds = String(total % 60).padStart(2, '0');
    return minutes + ':' + seconds;
  }

  function pickMimeType(recorderClass) {
    if (!recorderClass || typeof recorderClass.isTypeSupported !== 'function') return '';
    return MIME_CANDIDATES.find((type) => recorderClass.isTypeSupported(type)) || '';
  }

  function getSocket() {
    return root && root.blackRidgeSocket ? root.blackRidgeSocket : null;
  }

  function setStatus(message, tone) {
    const node = el('vr-status');
    if (!node) return;
    node.textContent = message;
    node.dataset.tone = tone || 'idle';
  }

  function setLed(id, tone) {
    const led = el(id);
    if (led) led.dataset.tone = tone || 'off';
  }

  function show(id, visible) {
    const node = el(id);
    if (node) node.hidden = !visible;
  }

  function emit(event, payload, timeoutMs) {
    return new Promise((resolve) => {
      const current = getSocket();
      if (!current || !current.connected) {
        resolve({ ok: false, message: 'لا يوجد اتصال بالخادم.' });
        return;
      }
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        resolve({ ok: false, message: 'انتهت مهلة الاتصال بالخادم.' });
      }, timeoutMs || 20000);
      current.emit(event, payload || {}, (response) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(response && typeof response === 'object' ? response : { ok: false, message: 'استجابة غير صالحة.' });
      });
    });
  }

  /* ---------------- screen / keypad ---------------- */

  function renderFields() {
    const waveField = el('vr-field-wave');
    const codeField = el('vr-field-code');
    if (waveField) {
      waveField.textContent = input.wave || '---';
      waveField.classList.toggle('is-active', activeField === 'wave');
    }
    if (codeField) {
      codeField.textContent = input.code ? '•'.repeat(input.code.length) : '----';
      codeField.classList.toggle('is-active', activeField === 'code');
    }
  }

  function pressKey(key) {
    const max = activeField === 'wave' ? 3 : 12;
    if (key === 'clear') input[activeField] = '';
    else if (key === 'back') input[activeField] = input[activeField].slice(0, -1);
    else if (/^\d$/.test(key) && input[activeField].length < max) input[activeField] += key;
    renderFields();
  }

  function resetEntry(message, tone) {
    leaveWaveLocally();
    input.code = '';
    activeField = 'code';
    renderFields();
    if (message) setStatus(message, tone || 'warn');
  }

  function leaveWaveLocally() {
    enteredWave = null;
    waveInfo = null;
    abortRecording(false);
    clearPlayer();
    show('vr-wave-card', false);
    show('vr-player-block', false);
    show('vr-recorder', false);
    setLed('vr-led-link', 'off');
    setLed('vr-led-wave', 'off');
  }

  /* ---------------- wave view ---------------- */

  function clearPlayer() {
    const player = el('vr-player');
    if (player) {
      try { player.pause(); } catch (_error) { /* not playing */ }
      player.removeAttribute('src');
      if (typeof player.load === 'function') player.load();
    }
    if (playerUrl) {
      root.URL.revokeObjectURL(playerUrl);
      playerUrl = '';
    }
  }

  function formatDate(value) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('ar');
  }

  function renderOwner(recording) {
    const owner = el('vr-owner');
    if (!owner) return;
    owner.textContent = '';
    if (!recording) return;
    const rows = [
      ['صاحب التسجيل', recording.ownerName || '—'],
      ['الكود العسكري', recording.ownerCode || '—'],
      ['الرتبة', recording.ownerRank || '—'],
      ['الموجة', String(recording.wave)],
      ['التاريخ', formatDate(recording.publishedAt || recording.reservedUntil)]
    ];
    for (const [label, value] of rows) {
      const row = root.document.createElement('div');
      row.className = 'vr-owner-row';
      const key = root.document.createElement('span');
      key.textContent = label;
      const val = root.document.createElement('strong');
      val.textContent = value;
      row.append(key, val);
      owner.appendChild(row);
    }
  }

  async function loadRecordingIntoPlayer(recordingId) {
    clearPlayer();
    const result = await emit('vradio:listen', { recordingId }, 45000);
    if (!result.ok) {
      setStatus(result.message || 'تعذّر تحميل التسجيل.', 'error');
      return false;
    }
    const blob = new root.Blob([result.audio], { type: result.mimeType || 'audio/mpeg' });
    playerUrl = root.URL.createObjectURL(blob);
    const player = el('vr-player');
    if (player) {
      player.src = playerUrl;
      player.onplay = () => { setAir('rx'); emit('vradio:heard', { recordingId }); };
      player.onpause = player.onended = () => setAir('incoming');
    }
    return true;
  }

  async function applyWaveInfo(info) {
    waveInfo = info;
    loadVoices();
    const link = el('vr-share-link');
    if (link) { link.hidden = true; link.value = ''; }
    refreshRecorderButtons();
    setAir(info.state === 'OCCUPIED' ? 'incoming' : 'idle');
    const badge = el('vr-wave-badge');
    const recording = info.recording;
    show('vr-wave-card', true);
    renderOwner(recording);

    if (info.state === 'OCCUPIED' && recording) {
      if (badge) badge.textContent = 'يوجد تسجيل على الموجة';
      setLed('vr-led-wave', 'busy');
      show('vr-recorder', false);
      show('vr-player-block', true);
      const deleteButton = el('vr-delete');
      if (deleteButton) deleteButton.hidden = !(recording.mine || isChief);
      setStatus('الموجة ' + info.wave + ' — اضغط تشغيل للاستماع', 'ok');
      await loadRecordingIntoPlayer(recording.id);
    } else if (info.state === 'RESERVED' && recording && !recording.mine) {
      if (badge) badge.textContent = 'شخص يسجّل الآن';
      setLed('vr-led-wave', 'warn');
      show('vr-recorder', false);
      show('vr-player-block', false);
      setStatus('الموجة محجوزة مؤقتاً لتسجيل جارٍ', 'warn');
    } else {
      if (badge) badge.textContent = 'الموجة فارغة';
      setLed('vr-led-wave', 'free');
      clearPlayer();
      show('vr-player-block', false);
      show('vr-recorder', true);
      setStatus('الموجة ' + info.wave + ' فارغة — يمكنك التسجيل', 'ok');
    }
  }

  async function refreshWave() {
    if (!enteredWave || recorder || busy) return;
    const result = await emit('vradio:wave-state', { wave: enteredWave });
    if (result.ok) await applyWaveInfo(result);
    else if (result.code === 'WAVE_NOT_ENTERED') resetEntry('أعد إدخال رمز الموجة.', 'warn');
  }

  async function enterWave() {
    if (busy) return;
    const wave = Number(input.wave);
    if (!Number.isInteger(wave) || wave < 1 || wave > 999) {
      setStatus('رقم الموجة من 1 إلى 999', 'error');
      return;
    }
    if (!/^\d{4,12}$/.test(input.code)) {
      setStatus('رمز الموجة من 4 إلى 12 رقماً', 'error');
      activeField = 'code';
      renderFields();
      return;
    }
    busy = true;
    setStatus('جارٍ التحقق من الموجة…', 'idle');
    leaveWaveLocally();
    const result = await emit('vradio:enter', { wave, code: input.code });
    busy = false;
    refreshRecorderButtons();
    if (!result.ok) {
      setLed('vr-led-link', 'bad');
      setStatus(result.message || 'تعذّر دخول الموجة.', 'error');
      return;
    }
    enteredWave = wave;
    setLed('vr-led-link', 'ok');
    await applyWaveInfo(result);
  }

  /* ---------------- recording ---------------- */

  function stopMeter() {
    if (meterFrame && root.cancelAnimationFrame) root.cancelAnimationFrame(meterFrame);
    meterFrame = null;
    if (audioContext) {
      try { audioContext.close(); } catch (_error) { /* already closed */ }
      audioContext = null;
    }
    const bar = el('vr-meter-bar');
    if (bar) bar.style.width = '0%';
  }

  function startMeter(stream) {
    const Context = root.AudioContext || root.webkitAudioContext;
    if (!Context) return;
    try {
      audioContext = new Context();
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 256;
      audioContext.createMediaStreamSource(stream).connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        analyser.getByteTimeDomainData(data);
        let peak = 0;
        for (let i = 0; i < data.length; i += 1) peak = Math.max(peak, Math.abs(data[i] - 128));
        const bar = el('vr-meter-bar');
        if (bar) bar.style.width = Math.min(100, Math.round((peak / 128) * 140)) + '%';
        meterFrame = root.requestAnimationFrame(tick);
      };
      tick();
    } catch (_error) {
      audioContext = null;
    }
  }

  function releaseMedia() {
    stopMeter();
    if (mediaStream) {
      mediaStream.getTracks().forEach((track) => track.stop());
      mediaStream = null;
    }
    if (timerHandle) clearInterval(timerHandle);
    if (stopTimeout) clearTimeout(stopTimeout);
    timerHandle = null;
    stopTimeout = null;
  }

  function clearPreview() {
    clearEffectsPreview();
    recordedBlob = null;
    if (previewUrl) {
      root.URL.revokeObjectURL(previewUrl);
      previewUrl = '';
    }
    const preview = el('vr-preview-player');
    if (preview) preview.removeAttribute('src');
    show('vr-preview', false);
  }

  function setAir(state) {
    const node = el('vr-air');
    if (!node) return;
    node.dataset.air = state;
    node.textContent = { incoming: 'AIR INCOMING', tx: 'TRANSMITTING', rx: 'RECEIVING', rec: 'RECORDING' }[state] || 'STANDBY';
  }

  function refreshRecorderButtons() {
    const rec = el('vr-rec');
    const stop = el('vr-stop');
    const send = el('vr-send');
    const discard = el('vr-discard');
    if (rec) rec.disabled = busy || !!recorder || !!recordedBlob;
    if (stop) stop.disabled = !recorder;
    if (send) send.disabled = busy || !recordedBlob || !reservation;
    if (discard) discard.disabled = busy || (!recorder && !recordedBlob && !reservation);
    setAir(recorder ? 'rec' : (waveInfo && waveInfo.state === 'OCCUPIED' ? 'incoming' : 'idle'));
    setLed('vr-led-rec', recorder ? 'rec' : (recordedBlob ? 'warn' : 'off'));
  }

  async function cancelReservation() {
    const current = reservation;
    reservation = null;
    if (current) await emit('vradio:cancel', { recordingId: current.recordingId }, 8000);
  }

  function abortRecording(notifyServer) {
    if (recorder) {
      recorder.onstop = null;
      try { recorder.stop(); } catch (_error) { /* already stopped */ }
      recorder = null;
    }
    releaseMedia();
    chunks = [];
    clearPreview();
    const timer = el('vr-timer');
    if (timer) timer.textContent = '00:00';
    if (notifyServer !== false) cancelReservation();
    else reservation = null;
    refreshRecorderButtons();
  }

  async function startRecording() {
    if (busy || recorder || !enteredWave) return;
    const Recorder = root.MediaRecorder;
    if (!Recorder || !root.navigator || !root.navigator.mediaDevices) {
      setStatus('هذا المتصفح لا يدعم تسجيل الصوت.', 'error');
      return;
    }
    busy = true;
    refreshRecorderButtons();
    setStatus('جارٍ حجز الموجة…', 'idle');
    const reserved = await emit('vradio:reserve', { wave: enteredWave });
    if (!reserved.ok) {
      busy = false;
      refreshRecorderButtons();
      setStatus(reserved.message || 'تعذّر حجز الموجة.', 'error');
      if (reserved.code === 'WAVE_BUSY') refreshWave();
      return;
    }
    reservation = reserved;

    try {
      mediaStream = await root.navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      busy = false;
      await cancelReservation();
      refreshRecorderButtons();
      const reasons = {
        NotAllowedError: 'إذن الميكروفون مرفوض. فعّله من إعدادات الموقع في المتصفح.',
        NotFoundError: 'لا يوجد ميكروفون في هذا الجهاز.',
        NotReadableError: 'الميكروفون مشغول بتطبيق آخر.'
      };
      setStatus(reasons[error && error.name] || 'تعذّر تشغيل الميكروفون.', 'error');
      return;
    }

    const mimeType = pickMimeType(Recorder);
    chunks = [];
    recorder = mimeType ? new Recorder(mediaStream, { mimeType }) : new Recorder(mediaStream);
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size) chunks.push(event.data);
    };
    recorder.onstop = () => {
      const type = (recorder && recorder.mimeType) || mimeType || 'audio/webm';
      recorder = null;
      releaseMedia();
      recordedBlob = new root.Blob(chunks, { type });
      previewUrl = root.URL.createObjectURL(recordedBlob);
      const preview = el('vr-preview-player');
      if (preview) preview.src = previewUrl;
      show('vr-preview', true);
      setStatus('استمع إلى التسجيل ثم اضغط حفظ وإرسال', 'ok');
      refreshRecorderButtons();
    };
    recorder.start(1000);
    recordStartedAt = Date.now();
    startMeter(mediaStream);
    timerHandle = setInterval(() => {
      const timer = el('vr-timer');
      if (timer) timer.textContent = formatDuration(Date.now() - recordStartedAt);
    }, 250);
    stopTimeout = setTimeout(stopRecording, MAX_RECORD_MS);
    busy = false;
    setStatus('جارٍ التسجيل… الموجة ' + enteredWave + ' محجوزة لك', 'warn');
    refreshRecorderButtons();
  }

  function stopRecording() {
    if (!recorder) return;
    try { recorder.stop(); } catch (_error) { /* already stopped */ }
  }

  let fxUrl = '';

  function readEffects() {
    const effects = {};
    root.document.querySelectorAll('[data-fx]').forEach((box) => { effects[box.dataset.fx] = box.checked; });
    effects.noise = Number((el('vr-fx-noise') || {}).value || 0);
    effects.volume = Number((el('vr-fx-volume') || {}).value || 1);
    return effects;
  }

  function clearEffectsPreview() {
    if (fxUrl) root.URL.revokeObjectURL(fxUrl);
    fxUrl = '';
    const player = el('vr-fx-player');
    if (player) { player.removeAttribute('src'); player.hidden = true; }
  }

  async function previewEffects() {
    if (busy || !recordedBlob || !reservation) {
      setStatus('سجّل أولاً ثم اسمع النتيجة.', 'warn');
      return;
    }
    busy = true;
    refreshRecorderButtons();
    setStatus('جارٍ تطبيق المؤثرات…', 'idle');
    const audio = await recordedBlob.arrayBuffer();
    const result = await emit('vradio:preview', { recordingId: reservation.recordingId, audio, effects: readEffects(), voice: selectedVoice() }, 180000);
    busy = false;
    refreshRecorderButtons();
    clearEffectsPreview();
    const player = el('vr-fx-player');
    if (!result.ok || !player) {
      setStatus(result.message || 'تعذّر تطبيق المؤثرات.', 'error');
      return;
    }
    fxUrl = root.URL.createObjectURL(new root.Blob([result.audio], { type: result.mimeType }));
    player.src = fxUrl;
    player.hidden = false;
    setStatus('هذا ما سيسمعه المستمع', 'ok');
  }

  async function shareRecording(revoke) {
    const recording = waveInfo && waveInfo.recording;
    if (!recording) return;
    const result = await emit('vradio:share', {
      recordingId: recording.id,
      revoke: revoke === true,
      days: Number((el('vr-share-days') || {}).value)
    });
    const field = el('vr-share-link');
    if (field) { field.hidden = true; field.value = ''; }
    if (!result.ok) return setStatus(result.message || 'غير مصرح لك.', 'error');
    if (revoke === true) return setStatus('أُلغيت الروابط', 'ok');
    if (field) {
      field.value = root.location.origin + '/r/' + result.token;
      field.hidden = false;
      field.select();
    }
    setStatus('انسخ الرابط. صالح ' + result.days + ' يوم', 'ok');
  }

  async function createWave() {
    const result = await emit('vradio:create', { wave: input.wave, code: input.code });
    if (!result.ok) return setStatus(result.message || 'تعذّر إنشاء الموجة.', 'error');
    await enterWave();
  }

  async function grantSender(allowed) {
    if (!enteredWave) return setStatus('ادخل الموجة أولاً.', 'warn');
    const result = await emit('vradio:grant', { wave: enteredWave, memberCode: (el('vr-member') || {}).value, allowed });
    setStatus(result.ok ? (allowed ? 'تم التخويل' : 'سُحب التخويل') : (result.message || 'تعذّر التنفيذ.'), result.ok ? 'ok' : 'error');
  }

  async function loadVoices() {
    const select = el('vr-voice');
    if (!select || select.options.length > 1) return;
    const result = await emit('cia-voice:status', {});
    if (!result.ok || select.options.length > 1) return;
    (result.presets || []).filter((preset) => preset.available && preset.credentialReady).forEach((preset) => {
      const option = root.document.createElement('option');
      option.value = preset.id;
      option.textContent = preset.label;
      select.appendChild(option);
    });
  }

  function selectedVoice() {
    return (el('vr-voice') || {}).value || '';
  }

  async function publishRecording() {
    if (busy || !recordedBlob || !reservation) return;
    busy = true;
    refreshRecorderButtons();
    setStatus('جارٍ المعالجة والحفظ…', 'idle');
    setAir('tx');
    const audio = await recordedBlob.arrayBuffer();
    const result = await emit('vradio:publish', { recordingId: reservation.recordingId, audio, effects: readEffects(), voice: selectedVoice() }, 180000);
    busy = false;
    if (!result.ok) {
      setStatus(result.message || 'تعذّر حفظ التسجيل.', 'error');
      if (result.code === 'RESERVATION_LOST') {
        reservation = null;
        clearPreview();
      }
      refreshRecorderButtons();
      return;
    }
    reservation = null;
    clearPreview();
    refreshRecorderButtons();
    setStatus('تم حفظ التسجيل ونشره على الموجة ' + enteredWave, 'ok');
    await refreshWave();
    if (isChief) loadChiefOverview();
  }

  async function discardRecording() {
    abortRecording(true);
    setStatus('أُلغي التسجيل وحُرّرت الموجة', 'idle');
    await refreshWave();
  }

  /* ---------------- delete ---------------- */

  async function deleteRecording(recordingId, afterDelete) {
    if (!recordingId || busy) return;
    if (!root.confirm('حذف هذا التسجيل نهائياً؟ ستصبح الموجة متاحة للتسجيل من جديد.')) return;
    busy = true;
    const result = await emit('vradio:remove', { recordingId });
    busy = false;
    if (!result.ok) {
      setStatus(result.message || 'تعذّر حذف التسجيل.', 'error');
      return;
    }
    setStatus('تم حذف التسجيل وتحرير الموجة', 'ok');
    if (typeof afterDelete === 'function') await afterDelete();
    await refreshWave();
    if (isChief) loadChiefOverview();
  }

  /* ---------------- command panel ---------------- */

  function cell(text, className) {
    const td = root.document.createElement('td');
    td.textContent = text;
    if (className) td.className = className;
    return td;
  }

  async function loadChiefOverview() {
    if (!isChief) return;
    const result = await emit('vradio:chief:overview', {});
    if (!result.ok) return;

    const waves = el('vr-chief-waves');
    if (waves) {
      waves.textContent = '';
      for (const item of result.waves) {
        const tr = root.document.createElement('tr');
        const stateText = !item.enabled ? 'معطّلة' : (item.state === 'EMPTY' ? 'فارغة' : (item.state === 'RESERVED' ? 'قيد التسجيل' : 'مشغولة'));
        tr.append(cell(String(item.wave)), cell(stateText), cell(item.occupant ? `${item.occupant.ownerName} (${item.occupant.ownerCode})` : '—'));
        waves.appendChild(tr);
      }
      if (!result.waves.length) {
        const tr = root.document.createElement('tr');
        tr.append(cell('لا توجد موجات بعد — أضف موجة بالنموذج أعلاه.'));
        tr.firstChild.colSpan = 3;
        waves.appendChild(tr);
      }
    }

    const body = el('vr-chief-recordings');
    if (body) {
      body.textContent = '';
      for (const item of result.recordings) {
        const tr = root.document.createElement('tr');
        const live = item.status === 'ACTIVE';
        tr.append(
          cell(item.ownerName || '—'),
          cell(item.ownerCode || '—'),
          cell(item.ownerRank || '—'),
          cell(String(item.wave)),
          cell(formatDate(item.publishedAt)),
          cell(live ? 'موجود' : 'محذوف', live ? 'vr-live' : 'vr-gone')
        );
        const actions = root.document.createElement('td');
        if (live) {
          const listen = root.document.createElement('button');
          listen.type = 'button';
          listen.className = 'vr-btn vr-btn--small';
          listen.textContent = 'استماع';
          listen.addEventListener('click', async () => {
            show('vr-player-block', true);
            const deleteButton = el('vr-delete');
            if (deleteButton) deleteButton.hidden = true;
            if (await loadRecordingIntoPlayer(item.id)) {
              const player = el('vr-player');
              if (player && typeof player.play === 'function') player.play().catch(() => {});
            }
          });
          const remove = root.document.createElement('button');
          remove.type = 'button';
          remove.className = 'vr-btn vr-btn--small vr-btn--danger';
          remove.textContent = 'حذف';
          remove.addEventListener('click', () => deleteRecording(item.id));
          actions.append(listen, remove);
        }
        tr.appendChild(actions);
        body.appendChild(tr);
      }
    }
  }

  async function applyWaveConfig() {
    const wave = (el('vr-cfg-wave') || {}).value;
    const code = (el('vr-cfg-code') || {}).value;
    const enabledBox = el('vr-cfg-enabled');
    const result = await emit('vradio:chief:configure', {
      wave: String(wave || '').trim(),
      code: String(code || '').trim(),
      enabled: enabledBox ? enabledBox.checked : true
    });
    setStatus(result.ok ? 'تم حفظ إعدادات الموجة ' + result.wave : (result.message || 'تعذّر حفظ الموجة.'), result.ok ? 'ok' : 'error');
    if (result.ok) {
      const codeField = el('vr-cfg-code');
      if (codeField) codeField.value = '';
      loadChiefOverview();
    }
  }

  /* ---------------- lifecycle ---------------- */

  async function requestStatus() {
    const result = await emit('vradio:status', {});
    if (!result.ok) return;
    enabled = result.enabled === true;
    isChief = result.isChief === true;
    show('vr-chief', isChief && enabled);
    if (!enabled) setStatus('الراديو الصوتي غير متاح: قاعدة البيانات غير مهيأة.', 'error');
    if (isChief && enabled) loadChiefOverview();
  }

  function attachSocketListeners() {
    const current = getSocket();
    if (!current || current === socket || typeof current.on !== 'function') return;
    socket = current;
    socket.on('vradio:wave', (event) => {
      if (event && event.wave === enteredWave) refreshWave();
      if (isChief) loadChiefOverview();
    });
    socket.on('connect', () => {
      // Server-side wave authorisation is per connection, so a reconnect needs the code again.
      if (enteredWave) resetEntry('انقطع الاتصال. أعد إدخال رمز الموجة.', 'warn');
      requestStatus();
    });
  }

  function openVoiceRadio(wave) {
    if (Number.isInteger(Number(wave)) && Number(wave) > 0) {
      resetEntry('أدخل رمز الموجة للاستماع.', 'warn');
      input.wave = String(Number(wave));
      renderFields();
    }
    if (!root || typeof root.showPane !== 'function') return false;
    attachSocketListeners();
    root.showPane('voice-radio-view', el('voice-radio-nav'));
    requestStatus();
    return true;
  }

  function installListeners() {
    const doc = root.document;
    doc.querySelectorAll('[data-vr-key]').forEach((button) => {
      button.addEventListener('click', () => pressKey(button.dataset.vrKey));
    });
    doc.querySelectorAll('[data-vr-field]').forEach((button) => {
      button.addEventListener('click', () => {
        activeField = button.dataset.vrField;
        renderFields();
      });
    });
    const bind = (id, handler) => {
      const node = el(id);
      if (node) node.addEventListener('click', handler);
    };
    bind('vr-enter', enterWave);
    bind('vr-rec', startRecording);
    bind('vr-stop', stopRecording);
    if (el('vr-fx-preview')) el('vr-fx-preview').addEventListener('click', previewEffects);
    if (el('vr-fx')) el('vr-fx').addEventListener('input', clearEffectsPreview);
    bind('vr-send', publishRecording);
    bind('vr-create', createWave);
    bind('vr-grant', () => grantSender(true));
    bind('vr-revoke', () => grantSender(false));
    bind('vr-share', () => shareRecording(false));
    bind('vr-unshare', () => shareRecording(true));
    bind('vr-discard', discardRecording);
    bind('vr-delete', () => {
      if (waveInfo && waveInfo.recording) deleteRecording(waveInfo.recording.id);
    });
    bind('vr-cfg-apply', applyWaveConfig);
    bind('vr-chief-refresh', loadChiefOverview);

    root.addEventListener('pagehide', () => {
      if (reservation) {
        const current = getSocket();
        if (current && current.connected) current.emit('vradio:cancel', { recordingId: reservation.recordingId });
      }
    });
  }

  function initialize() {
    if (initialized || !root || !root.document || !el('voice-radio-view')) return false;
    initialized = true;
    installListeners();
    renderFields();
    refreshRecorderButtons();
    attachSocketListeners();
    return true;
  }

  return { formatDuration, initialize, openVoiceRadio, pickMimeType };
});
