'use strict';

/*
 * BLACKRIDGE VOICE RADIO — audio intake (phase 1)
 *
 * Every recording is verified by its real bytes (not the browser-declared type),
 * decoded with the project's existing ffmpeg-static, and re-encoded as mono MP3
 * so it plays on every phone. The demuxer is forced from the detected container,
 * which keeps ffmpeg from treating an upload as a playlist that points at files
 * or URLs. Phase 3 effects (Morse, radio noise) will plug into this same step.
 */

const { spawn } = require('node:child_process');

const { processVoiceAudio } = require('./cia-voice-audio-processing');

const MAX_INPUT_BYTES = 4 * 1024 * 1024;
const MAX_DURATION_MS = 120 * 1000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const TRANSCODE_TIMEOUT_MS = 45 * 1000;
const OUTPUT_BITRATE = 64000;
const OUTPUT_MIME_TYPE = 'audio/mpeg';

const DEMUXERS = Object.freeze({
  webm: 'matroska,webm',
  ogg: 'ogg',
  mp4: 'mov,mp4,m4a,3gp,3g2,mj2',
  wav: 'wav',
  mp3: 'mp3'
});

function audioError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function toAudioBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value && value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
  return null;
}

function detectContainer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return 'webm';
  if (buffer.toString('ascii', 0, 4) === 'OggS') return 'ogg';
  if (buffer.toString('ascii', 4, 8) === 'ftyp') return 'mp4';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WAVE') return 'wav';
  if (buffer.toString('ascii', 0, 3) === 'ID3') return 'mp3';
  // MPEG audio frame sync with layer III (rejects ADTS/AAC and random data).
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0 && (buffer[1] & 0x06) === 0x02) return 'mp3';
  return null;
}

function resolveFfmpegPath(override) {
  if (typeof override === 'string' && override.trim()) return override.trim();
  try {
    const bundled = require('ffmpeg-static');
    if (typeof bundled === 'string' && bundled.trim()) return bundled.trim();
  } catch (_error) {
    // Fall back to a system ffmpeg when the bundled one is not installed.
  }
  return 'ffmpeg';
}

// Only fixed filter strings and clamped numbers reach ffmpeg.
function buildEffectsFilter(effects) {
  const fx = effects || {};
  const level = (value, fallback, max) => {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.min(max, number)) : fallback;
  };
  const chain = [];
  if (fx.radio === true) chain.push('highpass=f=400', 'lowpass=f=3000', 'acrusher=bits=8:mix=0.5');
  if (fx.weak === true) chain.push('lowpass=f=1300', 'volume=0.55');
  if (fx.chop === true) chain.push("volume='if(lt(mod(t,0.8),0.12),0,1)':eval=frame");
  if (fx.drop === true) chain.push("volume='if(between(mod(t,4),2,2.8),0.12,1)':eval=frame");
  if (fx.swell === true) chain.push('tremolo=f=0.5:d=0.7');
  chain.push('volume=' + level(fx.volume, 1, 2).toFixed(2));
  const noise = level(fx.noise, 0, 1);
  if (noise > 0) {
    return chain.join(',') + '[voice];anoisesrc=r=32000:c=pink:a=' + (noise * 0.2).toFixed(3) +
      '[static];[voice][static]amix=inputs=2:duration=first,volume=2,alimiter=limit=0.95';
  }
  return chain.concat('alimiter=limit=0.95').join(',');
}

function transcodeToMp3(input, container, ffmpegPath, effects) {
  const demuxer = DEMUXERS[container];
  if (!demuxer) return Promise.reject(audioError('RADIO_AUDIO_FORMAT', 'Unsupported audio container.'));

  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-nostdin',
    '-protocol_whitelist', 'pipe',
    '-f', demuxer,
    '-i', 'pipe:0',
    '-map', '0:a:0',
    '-vn',
    ...(effects ? ['-af', buildEffectsFilter(effects)] : []),
    '-t', String(MAX_DURATION_MS / 1000 + 1),
    '-map_metadata', '-1',
    '-ac', '1',
    '-ar', '32000',
    '-c:a', 'libmp3lame',
    '-b:a', String(OUTPUT_BITRATE),
    '-f', 'mp3',
    'pipe:1'
  ];

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(resolveFfmpegPath(ffmpegPath), args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (_error) {
      reject(audioError('RADIO_AUDIO_UNAVAILABLE', 'Audio processing could not start.'));
      return;
    }

    let settled = false;
    let outputBytes = 0;
    const chunks = [];
    const finish = (error, output) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(output);
    };
    const timeout = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_error) { /* already gone */ }
      finish(audioError('RADIO_AUDIO_TIMEOUT', 'Audio processing timed out.'));
    }, TRANSCODE_TIMEOUT_MS);
    if (typeof timeout.unref === 'function') timeout.unref();

    child.stdout.on('data', (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        try { child.kill('SIGKILL'); } catch (_error) { /* already gone */ }
        finish(audioError('RADIO_AUDIO_TOO_LARGE', 'Processed audio exceeds the output limit.'));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', () => { /* intentionally not logged: may echo input details */ });
    child.once('error', () => finish(audioError('RADIO_AUDIO_UNAVAILABLE', 'Audio processing could not start.')));
    child.once('close', (code) => {
      if (settled) return;
      if (code !== 0 || outputBytes === 0) {
        finish(audioError('RADIO_AUDIO_INVALID', 'The recording could not be decoded.'));
        return;
      }
      finish(null, Buffer.concat(chunks, outputBytes));
    });
    child.stdin.once('error', () => { /* ffmpeg may close early on bad input */ });
    child.stdin.end(input);
  });
}

// Constant bitrate output, so the length follows from the byte count.
function estimateDurationMs(mp3Bytes) {
  return Math.round((mp3Bytes * 8 * 1000) / OUTPUT_BITRATE);
}

async function normalizeRecording(rawAudio, options = {}) {
  const buffer = toAudioBuffer(rawAudio);
  if (!buffer || !buffer.length) throw audioError('RADIO_AUDIO_EMPTY', 'The recording is empty.');
  if (buffer.length > MAX_INPUT_BYTES) throw audioError('RADIO_AUDIO_TOO_LARGE', 'The recording is too large.');

  const container = detectContainer(buffer);
  if (!container) throw audioError('RADIO_AUDIO_FORMAT', 'Unsupported audio format.');

  const transcode = typeof options.transcode === 'function' ? options.transcode : transcodeToMp3;
  let mp3 = await transcode(buffer, container, options.ffmpegPath);
  const effects = options.effects && typeof options.effects === 'object' ? options.effects : null;
  if (effects) {
    let source = mp3;
    // Clarity reuses the CIA Voice Studio processing engine.
    if (effects.clarity === true) source = await processVoiceAudio(mp3, 'mp3', { clarity: 1, intensity: 0.4, depth: 0 }, options.ffmpegPath);
    mp3 = await transcode(source, 'mp3', options.ffmpegPath, effects);
  }
  const durationMs = estimateDurationMs(mp3.length);
  if (durationMs > MAX_DURATION_MS + 600) throw audioError('RADIO_AUDIO_TOO_LONG', 'The recording is too long.');
  if (durationMs < 400) throw audioError('RADIO_AUDIO_TOO_SHORT', 'The recording is too short.');

  return { audio: mp3, mimeType: OUTPUT_MIME_TYPE, durationMs, container };
}

module.exports = {
  buildEffectsFilter,
  MAX_INPUT_BYTES,
  MAX_DURATION_MS,
  OUTPUT_MIME_TYPE,
  detectContainer,
  estimateDurationMs,
  normalizeRecording,
  toAudioBuffer,
  transcodeToMp3
};
