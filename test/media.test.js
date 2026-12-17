import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sev-media-'));
const cwd = path.join(root, 'project');
fs.mkdirSync(cwd);
Object.assign(process.env, { SEV_CONFIG_DIR: path.join(root, 'config'), SEV_GATEWAY_URL: 'http://127.0.0.1:1', SEV_ONLINE: '0' });
const originalFetch = globalThis.fetch;
globalThis.fetch = () => { throw new Error('Unexpected network access'); };
after(() => { globalThis.fetch = originalFetch; fs.rmSync(root, { recursive: true, force: true }); });
const { applyResponseMedia, readMedia, rejectLegacyMedia } = await import('../src/providers/media.js');
const responses = await import('../src/providers/openai-responses.js');
const { modelCapabilities } = await import('../src/providers/model-routing.js');
const { saveConnection } = await import('../src/providers/providers.js');
const { main } = await import('../src/main.js');
const model = { id: 'gpt-6.3-astra', provider: 'openai' };
const ep = { provider: 'openai', baseURL: 'https://api.openai.com/v1' };
saveConnection('openai', { apiKey: 'test', models: [{ id: model.id }] });
const caps = modelCapabilities(model, {});
const media = (file, kind = 'audio', capabilities = caps) => readMedia({ file, kind }, cwd, model, capabilities);
const ffmpeg = ['ffmpeg', 'ffprobe'].every((name) => spawnSync(name, ['-version'], { windowsHide: true }).status === 0);
const needsDecoder = { skip: !ffmpeg && 'Install FFmpeg and ffprobe to run the local codec tests' };
const generate = (file, ...args) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args, path.join(cwd, file)], { windowsHide: true });
const tone = ['-f', 'lavfi', '-i', 'sine=sample_rate=16000:duration=0.5'];
const picture = ['-f', 'lavfi', '-i', 'color=red:size=80x48:rate=6:duration=7'];
function request(attachment) {
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'Describe this.' }, attachment] }];
  const payload = responses.buildResponsesRequest({ model: model.id, messages }, { gateway: false });
  return { messages, payload };
}

test('CLI rejects missing, repeated, interactive or resumed media flags before starting a session', async (t) => {
  const err = t.mock.method(process.stderr, 'write', () => true);
  for (const argv of [['-p', '--audio'], ['-p', '--video', '--model'], ['--audio=a.wav', 'test'],
    ['-p', '-c', '--video', 'a.mp4', 'test'], ['-p', '--audio=a.wav', '--video=v.mp4', 'test']]) {
    assert.equal(await main(argv), 2);
  }
  assert.equal(err.mock.callCount(), 5);
});

test('capability check precedes local I/O; no remote, untyped, empty or oversized attachments', async () => {
  for (const kind of ['audio', 'video']) {
    for (const capabilities of [{}, { audioInput: false, videoInput: false }]) {
      await assert.rejects(media('missing', kind, capabilities), /direct OpenAI/);
    }
  }
  for (const file of ['https://example.org/clip.mp3', 'data:audio/mpeg;base64,AAA', '//server/share/private.wav']) {
    await assert.rejects(media(file), /local media file/);
  }
  await assert.rejects(media('raw.pcm'), /supports/);
  await assert.rejects(media('clip.m3u8', 'video'), /supports/);
  const file = path.join(cwd, 'size.wav');
  fs.writeFileSync(file, '');
  await assert.rejects(media(file), /non-empty/);
  fs.truncateSync(file, 50 * 1024 * 1024 * 3 / 4); // base64 would fit, prefix would not
  await assert.rejects(media(file), /50 MiB/);
  fs.truncateSync(file, 1);
  await assert.rejects(media(file), /ffprobe/);
});

test('overlong audio is rejected even when the encoded file is small', needsDecoder, async () => {
  generate('long.wav', '-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono', '-t', '1201', '-c:a', 'pcm_u8');
  await assert.rejects(media('long.wav'), /20 minutes/);
});

test('inline audio lives only on the original user request; replay, fallback and resume cannot send it', needsDecoder, async () => {
  const file = 'private clip.WAV';
  generate(file, ...tone);
  const attachment = await media(file);
  const { messages, payload } = request(attachment);
  const history = JSON.stringify(messages);
  assert.match(history, /not retained/);
  assert.doesNotMatch(history, /private clip|base64|audio_url/);
  assert.throws(() => rejectLegacyMedia(messages), /Cannot fall back/);
  assert.throws(() => applyResponseMedia(payload, messages, { ...ep, baseURL: 'https://third.invalid/v1' }), /direct OpenAI/);
  assert.throws(() => applyResponseMedia({ ...payload, model: 'gpt-5' }, messages, ep), /direct OpenAI/);
  assert.equal(applyResponseMedia(payload, messages, ep), true);
  const parts = payload.input[0].content;
  assert.equal(parts[1].type, 'input_audio');
  assert.equal(parts[1].audio_url, 'data:audio/wav;base64,' + fs.readFileSync(path.join(cwd, file)).toString('base64'));
  assert.equal(JSON.stringify(messages), history);
  assert.throws(() => applyResponseMedia(payload, messages, ep), /already sent/);
  const restored = request(JSON.parse(history)[0].content[1]);
  assert.equal(applyResponseMedia(restored.payload, restored.messages, ep), false);
  rejectLegacyMedia(restored.messages);
  assert.match(JSON.stringify(restored.payload), /Reattach with --audio/);
});

test('video is a bounded, labelled sample of JPEGs with an optional inline PCM track, never a file upload', needsDecoder, async () => {
  for (const sound of [false, true]) {
    const file = sound ? 'speech.mp4' : 'silent.mp4';
    generate(file, ...picture, ...(sound ? tone : []), '-c:v', 'mpeg4');
    const { payload, messages } = request(await media(file, 'video'));
    applyResponseMedia(payload, messages, ep);
    const parts = payload.input[0].content;
    assert.match(parts[1].text, /Not continuous video/);
    const frames = parts.filter((part) => part.type === 'input_image');
    assert.equal(frames.length, 12);
    assert.ok(frames.every((p) => p.image_url.startsWith('data:image/jpeg;base64,/9j/')));
    const audio = parts.find((part) => part.type === 'input_audio');
    assert.equal(!!audio, sound);
    if (sound) {
      assert.match(audio.audio_url, /^data:audio\/pcm;base64,/);
      assert.deepEqual(audio.format, { type: 'audio/pcm', sample_rate: 16000 });
    }
    assert.doesNotMatch(JSON.stringify(payload), /video_read|input_video|file_id|\.mp4/);
    assert.doesNotMatch(JSON.stringify(messages), /base64|\.mp4/);
  }
});

test('print mode sends one mocked direct Responses request and keeps bytes out of stream-json and session storage',
  needsDecoder, async (t) => {
    const { runPrint } = await import('../src/ui/print.js');
    const { SessionStore } = await import('../src/core/session.js');
    generate('test.wav', ...tone);
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      calls.push({ url, init });
      return Response.json({ model: model.id, status: 'completed', output: [{ type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: 'A tone.' }] }], usage: { input_tokens: 64, output_tokens: 4 } });
    });
    const flags = { print: true, model: 'openai/' + model.id, media: { kind: 'audio', file: 'test.wav' }, outputFormat: 'stream-json' };
    let log = '';
    const sink = { write(s) { log += s; } };
    assert.equal(await runPrint({ prompt: 'What is this?', flags, cwd, stdout: sink, stderr: sink }), 0, log);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, ep.baseURL + '/responses');
    assert.equal(calls[0].init.redirect, 'error');
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.tools?.length || 0, 0);
    assert.ok(body.input[0].content.some((part) => part.type === 'input_audio'));
    assert.match(log, /A tone/);
    const [row] = await SessionStore.listAsync(cwd);
    const session = fs.readFileSync(row.file, 'utf8');
    assert.match(session, /not retained/);
    assert.doesNotMatch(session + log, /base64|audio_url|test\.wav/);
  });

test('existing file IDs use OpenAI hosted media without uploading files or saving video items', async (t) => {
  const { runPrint } = await import('../src/ui/print.js');
  const { SessionStore } = await import('../src/core/session.js');
  const file = 'file-sevReferenceTest';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, ep.baseURL + '/responses');
    assert.equal(init.redirect, 'error');
    calls.push(JSON.parse(init.body));
    return Response.json({ model: model.id, status: 'completed', output: [
      { type: 'video_read_call', file_id: file, id: 'vr_test' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] },
    ], usage: { input_tokens: 100, output_tokens: 1 } });
  });
  let log = '';
  const sink = { write(s) { log += s; } };
  for (const kind of ['audio', 'video']) {
    const flags = { print: true, model: 'openai/' + model.id, media: { kind, hosted: true, file } };
    assert.equal(await runPrint({ prompt: 'Describe', flags, cwd, stdout: sink, stderr: sink }), 0, log);
    const body = calls.at(-1);
    const part = body.input[0].content.find((p) => p.file_id === file);
    assert.equal(part.type, kind === 'video' ? 'input_video_reference' : 'input_audio');
    if (kind === 'video') {
      assert.equal(part.execution, 'server');
      assert.deepEqual(body.tools, [{ type: 'video_read', execution: 'server' }]);
    } else assert.equal(body.tools, undefined);
  }
  assert.equal(calls.length, 2);
  for (const row of await SessionStore.listAsync(cwd)) assert(!fs.readFileSync(row.file, 'utf8').includes(file));
  assert(!log.includes(file));
  await assert.rejects(readMedia({ hosted: true, kind: 'video', file: '../video.mp4' }, cwd, model, caps), /file ID/);
});

test('a video HTTP failure neither exposes quoted bytes nor falls back to a second request', needsDecoder, async (t) => {
  const { runPrint } = await import('../src/ui/print.js');
  generate('fail.mp4', ...picture, ...tone, '-c:v', 'mpeg4');
  const calls = [];
  let status = 400;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const clip = body.input[0].content.find((p) => p.type === 'input_audio');
    return Response.json({ error: { message: `Rejected: ${clip.audio_url}` } }, { status });
  });
  const flags = { print: true, model: 'openai/' + model.id, media: { kind: 'video', file: 'fail.mp4' }, outputFormat: 'stream-json' };
  for (status of [400, 404]) {
    let log = '';
    const sink = { write(s) { log += s; } };
    assert.equal(await runPrint({ prompt: 'Describe the video', flags, cwd, stdout: sink, stderr: sink }), 1);
    assert.equal(calls.length, 1);
    const { url, body } = calls.pop();
    assert.equal(url, ep.baseURL + '/responses');
    assert.ok(body.input[0].content.some((p) => p.type === 'input_image'));
    assert.match(log, /sampled locally/);
    assert.match(log, status === 400 ? /withheld/ : /Cannot fall back/);
    assert.doesNotMatch(log, /base64|audio_url/);
  }
});
