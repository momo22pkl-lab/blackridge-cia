'use strict';

const { spawn } = require('node:child_process');

const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
const SAMPLE_RATE = 44100;
const PROCESS_TIMEOUT_MS = 60000;

function unit(value) {
  const parsed = Number(value);
  return Math.max(0, Math.min(1, Number.isFinite(parsed) ? parsed : 0));
}

function buildVoiceProcessingFilter(controls = {}) {
  const intensity = unit(controls.intensity);
  const clarity = unit(controls.clarity);
  const depth = unit(controls.depth);
  const pitchRate = 1 - depth * 0.04;
  const gainDb = -2.5 + intensity * 6.5;
  const gain = Math.pow(10, gainDb / 20);
  const noiseReduction = 0.5 + clarity * 4;
  const compressorRatio = 1.15 + clarity * 1.55;
  const compressorMakeup = 1 + clarity * 0.15;
  const bodyGain = intensity * 2.4;
  const presenceGain = intensity * 1.6;
  const clarityPresenceGain = clarity * 4;

  return [
    'aresample=' + SAMPLE_RATE,
    'highpass=f=' + Math.round(55 + clarity * 35),
    'afftdn=nr=' + noiseReduction.toFixed(2) + ':nf=-50:tn=1',
    'acompressor=threshold=0.14:ratio=' + compressorRatio.toFixed(2) +
      ':attack=20:release=180:makeup=' + compressorMakeup.toFixed(2),
    'equalizer=f=180:width_type=o:width=1:g=' + bodyGain.toFixed(2),
    'equalizer=f=3000:width_type=o:width=0.8:g=' + presenceGain.toFixed(2),
    'equalizer=f=4000:width_type=o:width=0.8:g=' + clarityPresenceGain.toFixed(2),
    'volume=' + gain.toFixed(5),
    'asetrate=' + Math.round(SAMPLE_RATE * pitchRate) + ',aresample=' + SAMPLE_RATE,
    'alimiter=limit=0.94:level=false:attack=5:release=80'
  ].join(',');
}

function resolveFfmpegPath(override) {
  if (typeof override === 'string' && override.trim()) return override.trim();
  try {
    const bundledPath = require('ffmpeg-static');
    if (typeof bundledPath === 'string' && bundledPath.trim()) return bundledPath.trim();
  } catch (_error) {
    // Use the system executable when the static package is not installed.
  }
  return 'ffmpeg';
}

function voiceProcessingError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizePipedWav(buffer) {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' ||
      buffer.toString('ascii', 8, 12) !== 'WAVE') return buffer;
  const normalized = Buffer.from(buffer);
  normalized.writeUInt32LE(normalized.length - 8, 4);
  for (let offset = 12; offset + 8 <= normalized.length;) {
    const chunkId = normalized.toString('ascii', offset, offset + 4);
    const chunkSize = normalized.readUInt32LE(offset + 4);
    const chunkDataStart = offset + 8;
    if (chunkId === 'data' && chunkSize === 0xffffffff) {
      normalized.writeUInt32LE(normalized.length - chunkDataStart, offset + 4);
      break;
    }
    const chunkEnd = chunkDataStart + chunkSize;
    if (chunkEnd > normalized.length || chunkSize === 0xffffffff) break;
    if (chunkId === 'data') break;
    offset = chunkEnd + (chunkSize % 2);
  }
  return normalized;
}

function processVoiceAudio(audio, format, controls, ffmpegPath) {
  if (!Buffer.isBuffer(audio) || !audio.length || audio.length > MAX_AUDIO_BYTES) {
    return Promise.reject(voiceProcessingError(
      'VOICE_PROCESSING_INVALID_AUDIO',
      'Audio input is empty or exceeds the processing limit.'
    ));
  }
  if (format !== 'mp3' && format !== 'wav') {
    return Promise.reject(voiceProcessingError('VOICE_PROCESSING_INVALID_FORMAT', 'Unsupported audio format.'));
  }

  const outputArgs = format === 'wav'
    ? ['-c:a', 'pcm_s16le', '-ar', '22050', '-f', 'wav']
    : ['-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', '-f', 'mp3'];
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-nostdin',
    '-i', 'pipe:0',
    '-map', '0:a:0',
    '-af', buildVoiceProcessingFilter(controls),
    '-map_metadata', '-1',
    ...outputArgs,
    'pipe:1'
  ];

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(resolveFfmpegPath(ffmpegPath), args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (_error) {
      reject(voiceProcessingError('VOICE_PROCESSING_UNAVAILABLE', 'Audio processing could not start.'));
      return;
    }

    let settled = false;
    let outputBytes = 0;
    const outputChunks = [];
    const stderrChunks = [];
    let timeout;
    const finish = (error, output) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (error) reject(error);
      else resolve(output);
    };

    timeout = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_error) {}
      finish(voiceProcessingError('VOICE_PROCESSING_TIMEOUT', 'Audio processing timed out.'));
    }, PROCESS_TIMEOUT_MS);
    if (typeof timeout.unref === 'function') timeout.unref();

    child.stdout.on('data', (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_AUDIO_BYTES) {
        try { child.kill('SIGKILL'); } catch (_error) {}
        finish(voiceProcessingError('VOICE_PROCESSING_TOO_LARGE', 'Processed audio exceeds the output limit.'));
        return;
      }
      outputChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (stderrChunks.reduce((total, item) => total + item.length, 0) < 8192) stderrChunks.push(chunk);
    });
    child.once('error', () => {
      finish(voiceProcessingError('VOICE_PROCESSING_UNAVAILABLE', 'Audio processing could not start.'));
    });
    child.once('close', (code) => {
      if (settled) return;
      if (code !== 0 || outputBytes === 0) {
        finish(voiceProcessingError('VOICE_PROCESSING_FAILED', 'Audio processing failed.'));
        return;
      }
      const output = Buffer.concat(outputChunks, outputBytes);
      finish(null, format === 'wav' ? normalizePipedWav(output) : output);
    });
    child.stdin.once('error', () => {});
    child.stdin.end(audio);
  });
}

module.exports = {
  buildVoiceProcessingFilter,
  processVoiceAudio
};
