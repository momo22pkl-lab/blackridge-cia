'use strict';
const enabled = () => Boolean(process.env.STT_API_KEY);

async function transcribe(audio, mimeType = 'audio/webm') {
  const ext = (/(mp4|ogg|wav|mpeg)/.exec(mimeType) || [, 'webm'])[1].replace('mpeg', 'mp3');
  const form = new FormData();
  form.append('file', new Blob([audio], { type: mimeType }), `clip.${ext}`);
  form.append('model', process.env.STT_MODEL || 'whisper-large-v3');
  form.append('language', process.env.STT_LANGUAGE || 'ar');
  form.append('temperature', '0');
  const response = await fetch(process.env.STT_API_URL || 'https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.STT_API_KEY}` },
    body: form,
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error(`STT HTTP ${response.status}`);
  return String((await response.json()).text || '');
}

module.exports = { enabled, transcribe };
