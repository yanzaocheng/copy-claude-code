// Explicit, one-shot -p attachments. Responses accepts input_audio only in user messages, not
// function_call_output. video_read needs Files or another model turn: send a labelled local
// sample instead, never an invented input_video URL. See the audio-understanding and
// tools-video-understanding guides at developers.openai.com/api/docs/guides/.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolvePath } from '../utils/paths.js';
import { APIError } from './api-error.js';

const run = promisify(execFile);
const MiB = 1024 * 1024;
const MAX_SECONDS = 20 * 60;
const SAMPLE_RATE = 16_000;
const MAX_FRAMES = 12;
const AUDIO = new Map([['.wav', 'wav'], ['.mp3', 'mp3'], ['.m4a', 'mov'], ['.ogg', 'ogg'], ['.webm', 'matroska']]);
const VIDEO = new Map([['.mp4', 'mov'], ['.mov', 'mov'], ['.webm', 'matroska']]);
const MIME = { wav: 'audio/wav', mp3: 'audio/mpeg', mov: 'audio/mp4', ogg: 'audio/ogg', matroska: 'audio/webm' };
const dataLength = (mime, size) => `data:${mime};base64,`.length + 4 * Math.ceil(size / 3);
const dataUrl = (mime, data) => `data:${mime};base64,${data.toString('base64')}`;
const text = (text) => ({ type: 'input_text', text });
const audio = (mime, data) => {
  if (!data.length || dataLength(mime, data.length) > 50 * MiB) throw new Error('Inline audio must be non-empty and fit a 50 MiB data URL.');
  return { type: 'input_audio', audio_url: dataUrl(mime, data) };
};

// Force a local container demuxer (no playlists or remote protocols). Neither stderr nor the
// execFile error is safe to forward: it may contain private paths or binary stdout.
async function decode(command, args, maxBuffer, signal) {
  try {
    const { stdout } = await run(command, ['-v', 'error', ...args], {
      cwd: path.dirname(process.execPath), windowsHide: true, encoding: 'buffer', timeout: 90_000, maxBuffer, signal,
    });
    return stdout;
  } catch (e) {
    signal?.throwIfAborted();
    if (e.code === 'ENOENT') throw new Error(`Local media needs ${command}. Install FFmpeg (including ffprobe) on PATH.`);
    throw new Error(`${command} could not decode this file within the local limits. Try a shorter, valid clip.`);
  }
}

function checkDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_SECONDS) throw new Error('Media must have a known duration of at most 20 minutes.');
}

// Re-encode a large decoded track, or extract the soundtrack. Even a full 20 minutes at this
// rate fits both the 64 MiB decoded budget and the 50 MiB data URL (including the prefix).
async function soundtrack(input, signal) {
  const samples = await decode('ffmpeg', ['-nostdin', '-xerror', ...input, '-map', '0:a:0', '-ac', '1', '-ar', String(SAMPLE_RATE),
    '-f', 's16le', 'pipe:1'], MAX_SECONDS * SAMPLE_RATE * 2, signal);
  checkDuration(samples.length / (SAMPLE_RATE * 2));
  return { ...audio('audio/pcm', samples), format: { type: 'audio/pcm', sample_rate: SAMPLE_RATE } };
}

async function sampleVideo(input, seconds, hasAudio, signal) {
  // At most two samples per second. Split only MJPEG we generated ourselves, not arbitrary user files.
  const count = Math.min(MAX_FRAMES, Math.ceil(seconds * 2));
  const step = seconds / count;
  const filter = `fps=${count}/${seconds}:start_time=0:round=up,scale='min(768,iw)':'min(768,ih)':force_original_aspect_ratio=decrease`;
  const images = await decode('ffmpeg', ['-nostdin', '-xerror', ...input, '-map', '0:V:0', '-vf', filter, '-frames:v', String(count),
    '-q:v', '4', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'], 8 * MiB, signal);
  const parts = [];
  const end = Buffer.from([0xff, 0xd9]);
  for (let i = 0, at = 0; at < images.length; i++) {
    const stop = images.indexOf(end, at);
    if (stop < 0 || images[at] !== 0xff || images[at + 1] !== 0xd8 || i >= count) throw new Error('Invalid local video frame.');
    parts.push(text(`Frame at ~${(i * step).toFixed(2)} s`), { type: 'input_image', image_url: dataUrl('image/jpeg', images.subarray(at, stop + 2)) });
    at = stop + 2;
  }
  const frames = parts.length / 2;
  if (!frames) throw new Error('No frames decoded from the video.');
  const summary = `${seconds.toFixed(2)} s video: ${frames} sampled frames, ${hasAudio ? 'first audio track (16 kHz mono)' : 'no audio track'}`;
  parts.unshift(text(`[${summary}. Not continuous video; events between samples may be missing.]`));
  if (hasAudio) parts.push(await soundtrack(input, signal));
  return { parts, summary };
}

function localPath(file) {
  // UNC and Windows device names must not be handed to stat or a decoder.
  if (!file || /^[\\/]{2}|^(?![a-z]:[\\/])[a-z][\w+.-]*:|\0/i.test(file)) throw new Error('Specify a local media file, not a URL or network path.');
  return file;
}

// Only the ordinary text notice is serializable. Normalization preserves individual blocks;
// a restored conversation (or text copied from one) cannot reopen a file or recover the bytes.
const live = new WeakMap();
export async function readMedia({ kind, file, hosted = false }, cwd, model, capabilities, signal) {
  const video = kind === 'video';
  if ((!video && kind !== 'audio') || capabilities?.[`${kind}Input`] !== true) {
    throw new Error(`--${kind} requires a direct OpenAI GPT-6.3 Astra Responses connection; no media was read.`);
  }
  if (hosted) {
    if (typeof file !== 'string' || !/^file-[a-zA-Z0-9_-]{1,128}$/.test(file)) throw new Error(`--${kind}-id requires an existing OpenAI file ID (file-…).`);
    const block = { type: 'text', text: `[Hosted ${kind} reference not retained. Reattach with --${kind}-id to inspect it again.]` };
    const reference = video ? { type: 'input_video_reference', execution: 'server', file_id: file } : { type: 'input_audio', file_id: file };
    live.set(block, { model, parts: [reference], hostedVideo: video });
    return block;
  }
  const resolved = localPath(resolvePath(localPath(file?.trim()), cwd));
  const formats = video ? VIDEO : AUDIO;
  const format = formats.get(path.extname(resolved).toLowerCase());
  if (!format) throw new Error(`--${kind} supports ${[...formats.keys()].join(', ')}.`);
  const source = localPath(await fs.realpath(resolved));
  const info = await fs.stat(source);
  if (!info.isFile() || !info.size) throw new Error('Media must be a non-empty regular file.');
  if (video && info.size > 256 * MiB) throw new Error('Local video exceeds 256 MiB. Use a shorter clip.');
  const mime = MIME[format];
  if (!video && dataLength(mime, info.size) > 50 * MiB) throw new Error('Audio exceeds the 50 MiB inline data URL limit. Use a shorter clip.');
  const input = ['-protocol_whitelist', 'file', '-f', format, '-i', source];
  const probe = await decode('ffprobe', ['-show_entries', 'format=duration:stream=codec_type,sample_rate,channels,duration:stream_disposition=attached_pic',
    '-of', 'json', ...input], 64 * 1024, signal);
  const { streams = [], format: container } = JSON.parse(probe);
  const track = streams.find((s) => s.codec_type === 'audio');
  const picture = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (video ? !picture : !track || picture) throw new Error(`Expected ${video ? 'a video' : 'an audio-only'} file for --${kind}.`);
  const seconds = Math.max(Number(container?.duration || 0), ...streams.map((s) => Number(s.duration || 0)));
  checkDuration(seconds);
  let media;
  if (video) {
    if (track && capabilities.audioInput !== true) throw new Error('This connection cannot accept the video soundtrack.');
    media = await sampleVideo(input, seconds, !!track, signal);
  } else {
    const decoded = Math.ceil(seconds * track.sample_rate) * track.channels * 2;
    const original = streams.length === 1 && decoded > 0 && decoded <= 64 * MiB && info.size <= seconds * SAMPLE_RATE * 2 + 1024;
    const part = original ? audio(mime, await fs.readFile(source, { signal })) : await soundtrack(input, signal);
    media = { parts: [part], summary: `${seconds.toFixed(2)} s audio${original ? '' : ' (16 kHz mono)'}` };
  }
  const block = { type: 'text', text: `[Local ${media.summary}; media not retained in history. Reattach with --${kind} to inspect it again.]` };
  live.set(block, { model, parts: media.parts });
  return block;
}

const rejected = (message) => new APIError(message, { status: 400, retryable: false });
export function rejectLegacyMedia(messages) {
  if (messages.some((m) => Array.isArray(m.content) && m.content.some((b) => live.has(b)))) {
    throw rejected('Local media requires OpenAI Astra Responses. Cannot fall back to Messages or Chat Completions.');
  }
}

// Call just before serializing a native Responses payload. The -p attachment is one-use even
// across retries, continuations or a route change. Only the request, never the transcript, grows.
export function applyResponseMedia(payload, messages, ep) {
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content) {
      const entry = live.get(block);
      if (!entry) continue;
      if (!entry.parts) throw rejected('Media was already sent. Automatic retries and follow-up calls are disabled for local media.');
      const item = payload.input.at(-1);
      const index = m.content.indexOf(block);
      if (m !== messages.at(-1) || m.role !== 'user' || item?.role !== 'user' || item.content?.[index]?.text !== block.text ||
          ep.provider !== entry.model.provider || ep.baseURL.replace(/\/+$/, '') !== 'https://api.openai.com/v1' || payload.model !== entry.model.id) {
        throw rejected('Local media requires the original user message and a direct OpenAI Astra Responses connection.');
      }
      if (entry.hostedVideo) payload.tools = [{ type: 'video_read', execution: 'server' }];
      item.content.splice(index, 1, ...entry.parts);
      entry.parts = null;
      return true;
    }
  }
  return false;
}
