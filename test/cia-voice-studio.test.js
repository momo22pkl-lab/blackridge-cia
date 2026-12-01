'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {
  MAX_AUDIO_BYTES,
  createCiaVoiceStudioService,
  injectCiaVoiceStudioMarkup,
  registerCiaVoiceStudioSocket
} = require('../cia-voice-studio');

function findFfmpegPath() {
  if (String(process.env.FFMPEG_PATH || '').trim()) return process.env.FFMPEG_PATH.trim();
  try {
    const bundledPath = require('ffmpeg-static');
    if (typeof bundledPath === 'string' && bundledPath.trim()) return bundledPath.trim();
  } catch (_error) {}
  return 'ffmpeg';
}

const FFMPEG_PATH = findFfmpegPath();

const fixture = [
  '<!doctype html><html><head></head><body>',
  '<ul class="nav-list">',
  '      <li id="cia-cipher-hub-nav" class="nav-btn">شفرات الـCIA</li>',
  '    </ul>',
  '  <div class="content-area">',
  '    <div id="existing-view" class="view-pane">باقٍ كما هو</div>',
  '  </div>',
  '</body></html>'
].join('\n');

function okJson(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
}

let cachedMp3Bytes;

function mp3Bytes() {
  if (!cachedMp3Bytes) {
    const result = spawnSync(FFMPEG_PATH, [
      '-hide_banner', '-loglevel', 'error',
      '-i', 'pipe:0',
      '-map', '0:a:0',
      '-c:a', 'libmp3lame',
      '-b:a', '128k',
      '-f', 'mp3',
      'pipe:1'
    ], { input: wavBytes(), maxBuffer: 5 * 1024 * 1024 });
    assert.equal(result.status, 0, result.stderr && result.stderr.toString());
    cachedMp3Bytes = Buffer.from(result.stdout);
  }
  return Buffer.from(cachedMp3Bytes);
}

function wavBytes() {
  const sampleRate = 22050;
  const sampleCount = sampleRate;
  const bytes = Buffer.alloc(44 + sampleCount * 2);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVE', 8);
  bytes.write('fmt ', 12);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let index = 0; index < sampleCount; index += 1) {
    const time = index / sampleRate;
    const amplitude = index < sampleRate * 0.4 ? 0.055 : 0.21;
    const harmonics = Math.sin(2 * Math.PI * 220 * time) * 0.6 +
      Math.sin(2 * Math.PI * 720 * time) * 0.25 +
      Math.sin(2 * Math.PI * 4200 * time) * 0.1;
    const noise = (((index * 37) % 101) / 50 - 1) * 0.04;
    bytes.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round((harmonics + noise) * amplitude * 32767))), 44 + index * 2);
  }
  return bytes;
}

function okAudio(bytes = mp3Bytes()) {
  const payload = Buffer.from(bytes);
  const mimeType = payload.toString('ascii', 0, 4) === 'RIFF' ? 'audio/wav' : 'audio/mpeg';
  return new Response(payload, {
    status: 200,
    headers: { 'Content-Type': mimeType }
  });
}

function baseEnv(extra = {}) {
  return {
    ELEVENLABS_API_KEY: 'unit-test-key',
    OPENAI_API_KEY: 'unit-test-openai-key',
    ELEVENLABS_VOICE_ID_OBSIDIAN: 'voice-not-a-real-person',
    CIA_VOICE_FFMPEG_PATH: FFMPEG_PATH,
    ...extra
  };
}

function wavSamples(buffer) {
  let dataStart = -1;
  let dataLength = 0;
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    if (chunkId === 'data') {
      dataStart = offset + 8;
      dataLength = Math.min(chunkSize, buffer.length - dataStart);
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }
  assert.ok(dataStart >= 0, 'processed WAV must contain a data chunk');
  const samples = [];
  for (let offset = dataStart; offset + 1 < dataStart + dataLength; offset += 2) {
    samples.push(buffer.readInt16LE(offset) / 32768);
  }
  return { samples, sampleRate: buffer.readUInt32LE(24) };
}

function rms(samples, start, end) {
  const from = Math.max(0, Math.floor(start * samples.length));
  const to = Math.min(samples.length, Math.ceil(end * samples.length));
  let sum = 0;
  for (let index = from; index < to; index += 1) sum += samples[index] * samples[index];
  return Math.sqrt(sum / Math.max(1, to - from));
}

function estimateFrequency(samples, sampleRate) {
  const alpha = 1 - Math.exp(-2 * Math.PI * 350 / sampleRate);
  const lowFrequency = new Array(samples.length);
  let smoothed = 0;
  for (let index = 0; index < samples.length; index += 1) {
    smoothed += alpha * (samples[index] - smoothed);
    lowFrequency[index] = smoothed;
  }
  const start = Math.floor(samples.length * 0.2);
  const end = Math.floor(samples.length * 0.4);
  let crossings = 0;
  for (let index = start + 1; index < end; index += 1) {
    if ((lowFrequency[index - 1] <= 0 && lowFrequency[index] > 0) ||
        (lowFrequency[index - 1] >= 0 && lowFrequency[index] < 0)) crossings += 1;
  }
  return crossings * sampleRate / (2 * Math.max(1, end - start));
}

function goertzelAmplitude(samples, sampleRate, frequency, start = 0.1, end = 0.35) {
  const from = Math.floor(start * samples.length);
  const to = Math.min(samples.length, Math.ceil(end * samples.length));
  const count = Math.max(1, to - from);
  const coefficient = 2 * Math.cos(2 * Math.PI * frequency / sampleRate);
  let previous = 0;
  let previousPrevious = 0;
  for (let index = from; index < to; index += 1) {
    const current = samples[index] + coefficient * previous - previousPrevious;
    previousPrevious = previous;
    previous = current;
  }
  const power = Math.max(0, previous * previous + previousPrevious * previousPrevious -
    coefficient * previous * previousPrevious);
  return Math.sqrt(power) / count;
}

test('injects one independent voice section and is idempotent', () => {
  const once = injectCiaVoiceStudioMarkup(fixture);
  assert.match(once, /id="cia-voice-studio-nav"/);
  assert.match(once, /id="cia-voice-studio-view"/);
  assert.match(once, /href="\/cia-voice-studio\.css"/);
  assert.match(once, /src="\/cia-voice-studio-client\.js"/);
  assert.match(once, /accept="audio\/\*"/);
  assert.match(once, /data-mode="translate"/);
  assert.match(once, /data-mode="text"/);
  assert.match(once, /id="cvs-script-generate"/);
  assert.match(once, /id="cvs-script-text"/);
  assert.match(once, /id="cvs-voice-preview-list"/);
  assert.equal(injectCiaVoiceStudioMarkup(once), once);
  assert.equal((once.match(/id="cia-voice-studio-nav"/g) || []).length, 1);
  assert.equal((once.match(/id="cia-voice-studio-view"/g) || []).length, 1);
  assert.match(once, /id="existing-view" class="view-pane">باقٍ كما هو/);
});

test('main server serves the new assets and registers only authenticated voice events', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const client = fs.readFileSync(path.join(__dirname, '..', 'cia-voice-studio-client.js'), 'utf8');
  assert.match(server, /'\/cia-voice-studio\.css': 'cia-voice-studio\.css'/);
  assert.match(server, /'\/cia-voice-studio-client\.js': 'cia-voice-studio-client\.js'/);
  assert.match(server, /injectCiaVoiceStudioMarkup\(injectCiaCipherHubMarkup/);
  assert.match(server, /registerCiaVoiceStudioSocket\(socket,\s*\{\s*requireUser:\s*\(\)\s*=>\s*requireSocketUser\(socket\)/);
  assert.doesNotMatch(server, /express\.static\(__dirname\)/);
  assert.match(client, /cia-voice:generate-script/);
  assert.match(client, /cia-voice:preview/);
  assert.match(client, /mode: requestMode/);
  assert.match(client, /URL\.revokeObjectURL/);
});

test('status reports configured presets without returning voice IDs or keys', () => {
  const service = createCiaVoiceStudioService({ env: baseEnv() });
  const status = service.getStatus();
  assert.equal(status.voiceReady, true);
  assert.equal(status.translationReady, true);
  assert.equal(status.scriptReady, true);
  assert.equal(status.presets.find((preset) => preset.id === 'obsidian').available, true);
  assert.ok(status.presets.find((preset) => preset.id === 'obsidian').description);
  assert.equal(status.presets.find((preset) => preset.id === 'authority').available, false);
  assert.ok(status.presets.every((preset) => !Object.hasOwn(preset, 'voiceId')));
  assert.ok(!JSON.stringify(status).includes('unit-test-key'));
});

test('default service configuration safely reads the Node environment', () => {
  const service = createCiaVoiceStudioService();
  const status = service.getStatus();
  assert.equal(typeof status.voiceReady, 'boolean');
  assert.equal(typeof status.translationReady, 'boolean');
});

test('missing provider credentials disable voice features without throwing', () => {
  const service = createCiaVoiceStudioService({ env: {} });
  const status = service.getStatus();
  assert.equal(status.voiceReady, false);
  assert.equal(status.translationReady, false);
  assert.equal(status.scriptReady, false);
  assert.ok(status.presets.every((preset) => preset.available === false));
});

test('voice initialization failures stay isolated from Socket.IO connections', async () => {
  const handlers = {};
  const socket = { on: (event, handler) => { handlers[event] = handler; } };
  const brokenEnv = new Proxy({}, {
    get(_target, key) {
      if (key === 'CIA_VOICE_TRANSLATION_MODEL') throw new TypeError('test-only configuration read failure');
      return undefined;
    }
  });

  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    assert.doesNotThrow(() => registerCiaVoiceStudioSocket(socket, {
      env: brokenEnv,
      requireUser: () => ({ id: 'member-init-failure' })
    }));
  } finally {
    console.warn = originalWarn;
  }

  assert.match(warnings[0], /system=voice-studio reason=configuration_type_error action=disabled/);
  assert.ok(!warnings[0].includes('test-only configuration read failure'));

  let status;
  handlers['cia-voice:status']({}, (value) => { status = value; });
  assert.equal(status.ok, true);
  assert.equal(status.voiceReady, false);
  assert.equal(status.translationReady, false);

  let response;
  await handlers['cia-voice:process']({ consent: true }, (value) => { response = value; });
  assert.equal(response.ok, false);
  assert.equal(response.code, 'SERVICE_UNAVAILABLE');
});

test('voice mode sends the required audio field to the ElevenLabs voice-changer endpoint', async () => {
  const calls = [];
  const service = createCiaVoiceStudioService({
    env: baseEnv(),
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return okAudio();
    }
  });
  const result = await service.process({
    mode: 'voice',
    preset: 'obsidian',
    format: 'mp3',
    audio: Buffer.alloc(512, 7),
    mimeType: 'audio/webm;codecs=opus',
    intensity: 88,
    clarity: 91
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v1\/voice-changer\/voice-not-a-real-person/);
  assert.match(calls[0].url, /output_format=mp3_44100_128/);
  assert.equal(calls[0].init.body.get('model_id'), 'eleven_multilingual_sts_v2');
  assert.equal(calls[0].init.body.get('remove_background_noise'), 'true');
  assert.equal(calls[0].init.body.get('audio').name, 'recording.webm');
  assert.equal(calls[0].init.body.get('audiofile'), null);
  assert.equal(JSON.parse(calls[0].init.body.get('voice_settings')).speed, 0.87);
  assert.equal(result.mimeType, 'audio/mpeg');
  assert.equal(result.extension, 'mp3');
  assert.equal(result.transcript, '');
  assert.notDeepEqual(result.audio, mp3Bytes());
});

for (const [status, providerStatus, expectedCode] of [
  [401, 'invalid_api_key', 'ELEVENLABS_AUTH_FAILED'],
  [403, 'voice_not_authorized', 'ELEVENLABS_VOICE_FORBIDDEN'],
  [422, 'invalid_voice_settings', 'ELEVENLABS_REQUEST_INVALID']
]) {
  test('classifies ElevenLabs ' + status + ' errors without exposing provider details', async () => {
    const service = createCiaVoiceStudioService({
      env: baseEnv(),
      fetchImpl: async () => new Response(JSON.stringify({
        detail: { status: providerStatus, message: 'private provider details' }
      }), {
        status,
        headers: { 'Content-Type': 'application/json' }
      })
    });
    await assert.rejects(service.process({ mode: 'text', text: 'اختبار', preset: 'obsidian' }), (error) => {
      assert.equal(error.code, expectedCode);
      assert.doesNotMatch(error.message, /unit-test-key|private provider details/);
      if (status === 401) assert.match(error.message, /ELEVENLABS_API_KEY/);
      if (status === 403) assert.match(error.message, /صلاحية|إذن/);
      if (status === 422) assert.match(error.message, /إعدادات الطلب/);
      return true;
    });
  });
}

test('reports upstream HTTP status and a safe provider code without leaking response text', async () => {
  const service = createCiaVoiceStudioService({
    env: baseEnv(),
    fetchImpl: async () => new Response(JSON.stringify({
      detail: { status: 'invalid_audio', message: 'provider response detail should stay private' }
    }), {
      status: 422,
      headers: { 'Content-Type': 'application/json' }
    })
  });

  await assert.rejects(service.process({
    mode: 'voice',
    preset: 'obsidian',
    format: 'mp3',
    audio: Buffer.alloc(512, 7),
    mimeType: 'audio/webm;codecs=opus'
  }), (error) => {
    assert.equal(error.code, 'ELEVENLABS_REQUEST_INVALID');
    assert.match(error.message, /HTTP 422: invalid_audio/);
    assert.doesNotMatch(error.message, /provider response detail should stay private|unit-test-key/);
    return true;
  });
});

const voiceRoutingCases = [
  { id: 'obsidian', env: 'ELEVENLABS_VOICE_ID_OBSIDIAN', voiceId: 'test-obsidian-voice', expectedKey: 'primary-route-test-key' },
  { id: 'authority', env: 'ELEVENLABS_VOICE_ID_DEEP_AUTHORITY', voiceId: 'test-authority-voice', expectedKey: 'primary-route-test-key' },
  { id: 'operator', env: 'ELEVENLABS_VOICE_ID_OPERATOR', voiceId: 'test-operator-voice', expectedKey: 'primary-route-test-key' },
  { id: 'professional', env: 'ELEVENLABS_VOICE_ID_PROFESSIONAL', voiceId: 'test-professional-voice', expectedKey: 'secondary-route-test-key' }
];

for (const voiceCase of voiceRoutingCases) {
  test('routes ' + voiceCase.id + ' text and voice conversion through its assigned account key', async () => {
    const env = baseEnv({
      ELEVENLABS_API_KEY: 'primary-route-test-key',
      ELEVENLABS_API_KEY_SECONDARY: 'secondary-route-test-key',
      ELEVENLABS_VOICE_ID_OBSIDIAN: 'test-obsidian-voice',
      ELEVENLABS_VOICE_ID_DEEP_AUTHORITY: 'test-authority-voice',
      ELEVENLABS_VOICE_ID_OPERATOR: 'test-operator-voice',
      ELEVENLABS_VOICE_ID_PROFESSIONAL: 'test-professional-voice'
    });
    const calls = [];
    const service = createCiaVoiceStudioService({
      env,
      fetchImpl: async (url, init) => { calls.push({ url: String(url), init }); return okAudio(); }
    });
    await service.process({ mode: 'text', text: 'اختبار الصوت', preset: voiceCase.id, format: 'mp3' });
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, new RegExp('/v1/text-to-speech/' + voiceCase.voiceId));
    assert.equal(calls[0].init.headers['xi-api-key'], voiceCase.expectedKey);
    assert.equal(JSON.parse(calls[0].init.body).model_id, 'eleven_multilingual_v2');

    await service.process({ mode: 'voice', preset: voiceCase.id, audio: Buffer.alloc(512, 7), mimeType: 'audio/webm' });
    assert.equal(calls.length, 2);
    assert.match(calls[1].url, new RegExp('/v1/voice-changer/' + voiceCase.voiceId));
    assert.equal(calls[1].init.headers['xi-api-key'], voiceCase.expectedKey);
    assert.equal(calls[1].init.body.get('model_id'), 'eleven_multilingual_sts_v2');
  });
}

test('professional voice preview metadata uses the secondary account key', async () => {
  const calls = [];
  const service = createCiaVoiceStudioService({
    env: baseEnv({
      ELEVENLABS_API_KEY_SECONDARY: 'secondary-preview-test-key',
      ELEVENLABS_VOICE_ID_PROFESSIONAL: 'test-professional-voice'
    }),
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return String(url).includes('/v1/voices/')
        ? okJson({ preview_url: 'https://storage.googleapis.com/test-preview.mp3' })
        : okAudio();
    }
  });
  const preview = await service.getVoicePreview('professional');
  assert.equal(preview.available, true);
  assert.equal(calls[0].init.headers['xi-api-key'], 'secondary-preview-test-key');
  assert.equal(calls[1].init.headers, undefined);
});

test('professional translation keeps transcription on the primary account and speech on the secondary account', async () => {
  const calls = [];
  const service = createCiaVoiceStudioService({
    env: baseEnv({
      ELEVENLABS_API_KEY: 'primary-translation-test-key',
      ELEVENLABS_API_KEY_SECONDARY: 'secondary-translation-test-key',
      ELEVENLABS_VOICE_ID_PROFESSIONAL: 'test-professional-voice'
    }),
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).includes('/speech-to-text')) return okJson({ text: 'نص تجريبي', language_code: 'ar' });
      if (String(url).includes('/chat/completions')) return okJson({ choices: [{ message: { content: 'Test text.' } }] });
      return okAudio(wavBytes());
    }
  });
  await service.process({
    mode: 'translate', preset: 'professional', format: 'wav',
    audio: Buffer.alloc(512, 3), mimeType: 'audio/webm', sourceLanguage: 'ar', targetLanguage: 'en'
  });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].init.headers['xi-api-key'], 'primary-translation-test-key');
  assert.equal(calls[2].init.headers['xi-api-key'], 'secondary-translation-test-key');
});

test('translation mode transcribes, translates, then speaks before returning both texts', async () => {
  const calls = [];
  const service = createCiaVoiceStudioService({
    env: baseEnv(),
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).includes('/speech-to-text')) return okJson({ text: 'افتحوا البوابة الآن', language_code: 'ar' });
      if (String(url).includes('/chat/completions')) return okJson({ choices: [{ message: { content: 'Open the gate now.' } }] });
      if (String(url).includes('/text-to-speech/')) return okAudio(wavBytes());
      throw new Error('unexpected provider');
    }
  });
  const result = await service.process({
    mode: 'translate',
    preset: 'obsidian',
    format: 'wav',
    audio: Buffer.alloc(512, 3),
    mimeType: 'audio/webm',
    sourceLanguage: 'ar',
    targetLanguage: 'en'
  });
  assert.equal(calls.length, 3);
  assert.match(calls[0].url, /\/v1\/speech-to-text$/);
  assert.equal(calls[0].init.body.get('model_id'), 'scribe_v2');
  assert.equal(calls[0].init.body.get('language_code'), 'ar');
  assert.match(calls[1].url, /\/v1\/chat\/completions$/);
  assert.equal(JSON.parse(calls[1].init.body).messages[1].content, 'افتحوا البوابة الآن');
  assert.match(calls[2].url, /\/v1\/text-to-speech\/voice-not-a-real-person/);
  assert.equal(JSON.parse(calls[2].init.body).text, 'Open the gate now.');
  assert.equal(result.transcript, 'افتحوا البوابة الآن');
  assert.equal(result.translation, 'Open the gate now.');
  assert.equal(result.mimeType, 'audio/wav');
  assert.equal(result.extension, 'wav');
});

test('text mode generates valid MP3 and WAV through text-to-speech only', async () => {
  for (const [format, expectedMime, expectedProviderFormat, bytes] of [
    ['mp3', 'audio/mpeg', 'mp3_44100_128', mp3Bytes()],
    ['wav', 'audio/wav', 'wav_22050', wavBytes()]
  ]) {
    const calls = [];
    const service = createCiaVoiceStudioService({
      env: baseEnv(),
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return okAudio(bytes);
      }
    });
    const result = await service.process({
      mode: 'text',
      text: 'هذه مسودة قابلة للتعديل.',
      preset: 'obsidian',
      modelId: 'untrusted-client-model',
      format,
      intensity: 88,
      clarity: 91,
      depth: 64
    });
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/v1\/text-to-speech\/voice-not-a-real-person/);
    assert.equal(new URL(calls[0].url).searchParams.get('output_format'), expectedProviderFormat);
    assert.equal(JSON.parse(calls[0].init.body).text, 'هذه مسودة قابلة للتعديل.');
    assert.equal(JSON.parse(calls[0].init.body).model_id, 'eleven_multilingual_v2');
    assert.doesNotMatch(calls[0].url, /speech-to-speech/);
    assert.equal(result.mimeType, expectedMime);
    assert.equal(result.extension, format);
    assert.notDeepEqual(result.audio, bytes);
    if (format === 'wav') {
      assert.equal(result.audio.toString('ascii', 0, 4), 'RIFF');
      assert.equal(result.audio.toString('ascii', 8, 12), 'WAVE');
    } else {
      const hasId3 = result.audio.toString('ascii', 0, 3) === 'ID3';
      const hasMpegFrame = result.audio[0] === 0xff && (result.audio[1] & 0xe0) === 0xe0;
      assert.ok(hasId3 || hasMpegFrame);
    }
  }
});

test('the three voice controls change isolated provider settings and measurable audio traits', async () => {
  const profiles = [
    { name: 'baseline', intensity: 50, clarity: 50, depth: 50 },
    { name: 'intensity', intensity: 100, clarity: 50, depth: 50 },
    { name: 'clarity', intensity: 50, clarity: 100, depth: 50 },
    { name: 'depth', intensity: 50, clarity: 50, depth: 100 }
  ];
  const results = {};
  const providerSettings = {};
  const source = wavBytes();

  for (const profile of profiles) {
    const service = createCiaVoiceStudioService({
      env: baseEnv(),
      fetchImpl: async (_url, init) => {
        providerSettings[profile.name] = JSON.parse(init.body).voice_settings;
        return okAudio(source);
      }
    });
    results[profile.name] = await service.process({
      mode: 'text',
      text: 'هذه جملة اختبار موحّدة للصوت.',
      preset: 'obsidian',
      format: 'wav',
      ...profile
    });
  }

  const baseline = providerSettings.baseline;
  const intensity = providerSettings.intensity;
  const clarity = providerSettings.clarity;
  const depth = providerSettings.depth;
  assert.notEqual(intensity.style, baseline.style);
  assert.equal(intensity.stability, baseline.stability);
  assert.equal(intensity.similarity_boost, baseline.similarity_boost);
  assert.equal(intensity.speed, baseline.speed);
  assert.equal(clarity.style, baseline.style);
  assert.notEqual(clarity.stability, baseline.stability);
  assert.notEqual(clarity.similarity_boost, baseline.similarity_boost);
  assert.equal(clarity.speed, baseline.speed);
  assert.equal(depth.style, baseline.style);
  assert.equal(depth.stability, baseline.stability);
  assert.equal(depth.similarity_boost, baseline.similarity_boost);
  assert.notEqual(depth.speed, baseline.speed);

  const baseWave = wavSamples(results.baseline.audio);
  const strongWave = wavSamples(results.intensity.audio);
  const clearWave = wavSamples(results.clarity.audio);
  const deepWave = wavSamples(results.depth.audio);
  assert.ok(rms(strongWave.samples, 0.15, 0.8) > rms(baseWave.samples, 0.15, 0.8) * 1.3);
  assert.notDeepEqual(clearWave.samples, baseWave.samples);
  const baselineDynamics = rms(baseWave.samples, 0.5, 0.9) / rms(baseWave.samples, 0.1, 0.3);
  const clearDynamics = rms(clearWave.samples, 0.5, 0.9) / rms(clearWave.samples, 0.1, 0.3);
  assert.ok(clearDynamics < baselineDynamics);
  assert.ok(goertzelAmplitude(clearWave.samples, clearWave.sampleRate, 4200) >
    goertzelAmplitude(baseWave.samples, baseWave.sampleRate, 4200) * 1.15);
  assert.ok(deepWave.samples.length > baseWave.samples.length * 1.015);
  assert.ok(estimateFrequency(deepWave.samples, deepWave.sampleRate) <
    estimateFrequency(baseWave.samples, baseWave.sampleRate) * 0.99);
});

test('processing fails closed instead of returning provider audio without effects', async () => {
  const service = createCiaVoiceStudioService({
    env: baseEnv(),
    ffmpegPath: '/missing/cia-voice-test-ffmpeg',
    fetchImpl: async () => okAudio(wavBytes())
  });
  await assert.rejects(service.process({
    mode: 'text',
    text: 'اختبار معالجة الخادم.',
    preset: 'obsidian',
    format: 'wav',
    intensity: 90,
    clarity: 90,
    depth: 90
  }), (error) => {
    assert.equal(error.code, 'PROCESSING_UNAVAILABLE');
    assert.match(error.message, /أُوقفت النتيجة/);
    return true;
  });
});

test('text mode rejects empty or oversized text and invalid audio output before returning a result', async () => {
  let calls = 0;
  const service = createCiaVoiceStudioService({
    env: baseEnv(),
    fetchImpl: async () => { calls += 1; return okAudio(); }
  });
  await assert.rejects(service.process({ mode: 'text', text: '   ', preset: 'obsidian' }), /أدخل النص/);
  await assert.rejects(service.process({ mode: 'text', text: 'x'.repeat(12001), preset: 'obsidian' }), /12000 حرف/);
  assert.equal(calls, 0);
  const invalidAudioService = createCiaVoiceStudioService({
    env: baseEnv(),
    fetchImpl: async () => new Response(Buffer.alloc(512, 1), { status: 200 })
  });
  await assert.rejects(invalidAudioService.process({
    mode: 'text', text: 'نص صالح', preset: 'obsidian', format: 'mp3'
  }), /لا يطابق صيغة النتيجة/);
});

test('script generator returns an editable draft and edited text is sent only to TTS', async () => {
  const calls = [];
  const service = createCiaVoiceStudioService({
    env: baseEnv(),
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).includes('/chat/completions')) {
        return okJson({ choices: [{ message: { content: 'مسودة أولية للمراجعة.' } }] });
      }
      return okAudio(mp3Bytes());
    }
  });
  const draft = await service.generateScript({
    type: 'radio_call',
    language: 'ar',
    tone: 'calm',
    lengthSeconds: 15,
    notes: 'اذكر نقطة التجمع.'
  });
  assert.equal(draft.text, 'مسودة أولية للمراجعة.');
  assert.equal(calls.length, 1);
  const generatedPayload = JSON.parse(calls[0].init.body);
  assert.equal(generatedPayload.model, 'gpt-4o-mini');
  assert.match(generatedPayload.messages[1].content, /نداء لاسلكي/);
  assert.match(generatedPayload.messages[1].content, /15 seconds/);
  assert.match(generatedPayload.messages[1].content, /اذكر نقطة التجمع/);

  const editedText = 'النص بعد مراجعة المستخدم.';
  await service.process({
    mode: 'text',
    text: editedText,
    preset: 'obsidian',
    format: 'mp3'
  });
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /\/v1\/text-to-speech\//);
  assert.equal(JSON.parse(calls[1].init.body).text, editedText);
  assert.doesNotMatch(calls[1].url, /speech-to-speech/);
});

test('script generation rejects unsupported inputs and unavailable OpenAI configuration', async () => {
  let calls = 0;
  const service = createCiaVoiceStudioService({
    env: baseEnv(),
    fetchImpl: async () => { calls += 1; return okJson({ choices: [{ message: { content: 'مسودة.' } }] }); }
  });
  const valid = { type: 'mission_brief', language: 'ar', tone: 'formal', lengthSeconds: 30 };
  await assert.rejects(service.generateScript({ ...valid, type: 'unknown' }), /نوع النص غير مدعوم/);
  await assert.rejects(service.generateScript({ ...valid, language: 'de' }), /لغة النص غير مدعومة/);
  await assert.rejects(service.generateScript({ ...valid, tone: 'angry' }), /نبرة النص غير مدعومة/);
  await assert.rejects(service.generateScript({ ...valid, lengthSeconds: 90 }), /15 أو 30 أو 60/);
  await assert.rejects(service.generateScript({ ...valid, notes: 'x'.repeat(501) }), /500 حرف/);
  assert.equal(calls, 0);

  const unavailable = createCiaVoiceStudioService({ env: {}, fetchImpl: async () => { calls += 1; } });
  assert.equal(unavailable.getStatus().scriptReady, false);
  await assert.rejects(unavailable.generateScript(valid), /مولّد النصوص غير مهيأ/);
  assert.equal(calls, 0);
});

test('voice preview uses only a configured provider sample and never fabricates one', async () => {
  const calls = [];
  const service = createCiaVoiceStudioService({
    env: baseEnv(),
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).includes('/v1/voices/')) {
        return okJson({ preview_url: 'https://storage.googleapis.com/eleven-public-prod/preview.mp3' });
      }
      return okAudio(mp3Bytes());
    }
  });
  const preview = await service.getVoicePreview('obsidian');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.headers['xi-api-key'], 'unit-test-key');
  assert.equal(calls[1].init.headers, undefined);
  assert.equal(preview.available, true);
  assert.equal(preview.mimeType, 'audio/mpeg');
  assert.equal(preview.extension, 'mp3');
  assert.ok(Buffer.isBuffer(preview.audio));
  assert.ok(!JSON.stringify({ ...preview, audio: undefined }).includes('voice-not-a-real-person'));

  const noSampleCalls = [];
  const noSampleService = createCiaVoiceStudioService({
    env: baseEnv(),
    fetchImpl: async (url) => {
      noSampleCalls.push(String(url));
      return okJson({});
    }
  });
  const noSample = await noSampleService.getVoicePreview('obsidian');
  assert.deepEqual(noSample, { available: false });
  assert.equal(noSampleCalls.length, 1);
});

test('rejects unsupported formats and oversize recordings before provider calls', async () => {
  let calls = 0;
  const service = createCiaVoiceStudioService({
    env: baseEnv(),
    fetchImpl: async () => { calls += 1; return okAudio(); }
  });
  await assert.rejects(service.process({
    mode: 'voice',
    preset: 'obsidian',
    audio: Buffer.alloc(512),
    mimeType: 'video/mp4'
  }), /صيغة الصوت غير مدعومة/);
  await assert.rejects(service.process({
    mode: 'voice',
    preset: 'obsidian',
    audio: Buffer.alloc(MAX_AUDIO_BYTES + 1),
    mimeType: 'audio/wav'
  }), /حجم الصوت يتجاوز الحد/);
  assert.equal(calls, 0);
});

test('socket handler requires a signed-in user and explicit provider consent', async () => {
  const handlers = {};
  let user = null;
  let processCalls = 0;
  let scriptCalls = 0;
  const socket = { on: (event, handler) => { handlers[event] = handler; } };
  registerCiaVoiceStudioSocket(socket, {
    requireUser: () => user,
    service: {
      getStatus: () => ({ voiceReady: true, translationReady: true, presets: [] }),
      generateScript: async () => {
        scriptCalls += 1;
        return { text: 'مسودة.' };
      },
      process: async () => {
        processCalls += 1;
        return { audio: Buffer.from([4, 5]), mimeType: 'audio/mpeg', extension: 'mp3', transcript: '', translation: '', sourceLanguage: '' };
      }
    }
  });
  let response;
  await handlers['cia-voice:process']({ consent: true }, (value) => { response = value; });
  assert.equal(response.code, 'AUTH_REQUIRED');
  user = { id: 'member-1' };
  await handlers['cia-voice:process']({ consent: false }, (value) => { response = value; });
  assert.equal(response.code, 'CONSENT_REQUIRED');
  assert.equal(processCalls, 0);
  await handlers['cia-voice:generate-script']({ consent: false }, (value) => { response = value; });
  assert.equal(response.code, 'CONSENT_REQUIRED');
  assert.equal(scriptCalls, 0);
  await handlers['cia-voice:process']({ consent: true }, (value) => { response = value; });
  assert.equal(response.ok, true);
  assert.equal(response.audio.length, 2);
  assert.equal(processCalls, 1);
});

test('script socket rejects missing login and missing OpenAI setup without a provider call', async () => {
  const handlers = {};
  let user = null;
  let calls = 0;
  const socket = { on: (event, handler) => { handlers[event] = handler; } };
  registerCiaVoiceStudioSocket(socket, {
    env: {},
    fetchImpl: async () => { calls += 1; return okJson({}); },
    requireUser: () => user
  });
  const payload = {
    type: 'mission_brief',
    language: 'ar',
    tone: 'formal',
    lengthSeconds: 30,
    consent: true
  };
  let response;
  await handlers['cia-voice:generate-script'](payload, (value) => { response = value; });
  assert.equal(response.code, 'AUTH_REQUIRED');
  user = { id: 'member-script-setup' };
  await handlers['cia-voice:generate-script'](payload, (value) => { response = value; });
  assert.equal(response.code, 'SCRIPT_UNAVAILABLE');
  assert.equal(response.ok, false);
  assert.equal(calls, 0);
});

test('text-mode controls work and temporary result URLs are revoked on deletion and exit', () => {
  const elements = new Map();
  const observers = [];
  const listeners = {};
  const makeElement = (id) => {
    const classes = new Set();
    const childLabel = { textContent: '' };
    return {
      id,
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      dataset: {},
      options: [],
      selectedOptions: [],
      classList: {
        add(name) { classes.add(name); },
        remove(name) { classes.delete(name); },
        toggle(name, force) { if (force) classes.add(name); else classes.delete(name); },
        contains(name) { return classes.has(name); }
      },
      addEventListener() {},
      pause() {},
      removeAttribute(name) { delete this[name]; },
      load() {},
      querySelector(selector) { return selector === 'span' ? childLabel : null; },
      querySelectorAll() { return []; }
    };
  };
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    },
    querySelectorAll() { return []; }
  };
  const pane = document.getElementById('cia-voice-studio-view');
  const grid = document.getElementById('cvs-grid');
  pane.querySelector = (selector) => selector === '.cvs-grid' ? grid : null;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  let objectId = 0;
  const revoked = [];
  URL.createObjectURL = () => 'blob:test-' + (++objectId);
  URL.revokeObjectURL = (url) => revoked.push(url);
  try {
    class FakeMutationObserver {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe() {}
    }
    const root = {
      document,
      MutationObserver: FakeMutationObserver,
      addEventListener(name, callback) { listeners[name] = callback; },
      showPane() { return true; }
    };
    const client = require('../cia-voice-studio-client.js').createCiaVoiceStudioClient(root);
    assert.equal(client.initialize(), true);
    client.selectMode('text');
    assert.equal(document.getElementById('cvs-record-card').hidden, true);
    assert.equal(document.getElementById('cvs-text-card').hidden, false);
    assert.equal(document.getElementById('cvs-process').querySelector('span').textContent, 'تحويل النص إلى صوت');

    client.showResult({ audio: Buffer.from([0xff, 0xfb, 0, 0]), mimeType: 'audio/mpeg', extension: 'mp3' }, 'text');
    const deletedUrl = document.getElementById('cvs-result-player').src;
    client.clearAll();
    assert.ok(revoked.includes(deletedUrl));
    assert.equal(document.getElementById('cvs-result-card').hidden, true);

    client.showResult({ audio: Buffer.from([0xff, 0xfb, 0, 0]), mimeType: 'audio/mpeg', extension: 'mp3' }, 'text');
    const exitUrl = document.getElementById('cvs-result-player').src;
    pane.classList.add('active');
    observers[0].callback();
    pane.classList.remove('active');
    observers[0].callback();
    assert.ok(revoked.includes(exitUrl));
    assert.equal(typeof listeners.pagehide, 'function');
  } finally {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

test('socket rate limit prevents repeated costly processing without saving recordings', async () => {
  const handlers = {};
  let calls = 0;
  const socket = { on: (event, handler) => { handlers[event] = handler; } };
  registerCiaVoiceStudioSocket(socket, {
    requireUser: () => ({ id: 'member-rate-limit' }),
    now: () => 1000,
    service: {
      getStatus: () => ({ voiceReady: true, translationReady: true, presets: [] }),
      process: async () => {
        calls += 1;
        return { audio: Buffer.from([1]), mimeType: 'audio/mpeg', extension: 'mp3', transcript: '', translation: '', sourceLanguage: '' };
      }
    }
  });
  const results = [];
  for (let index = 0; index < 7; index += 1) {
    await handlers['cia-voice:process']({ consent: true }, (response) => results.push(response));
  }
  assert.equal(calls, 6);
  assert.equal(results[6].code, 'RATE_LIMITED');
  assert.ok(!Object.hasOwn(results[0], 'recording'));
});
