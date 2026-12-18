// A first-class tool, but not an always-enabled server-side generator: the
// authorization dialog and budget check must precede the single billable POST.
import fs from 'node:fs';
import path from 'node:path';
import { GATEWAY_DEFAULT_URL } from '../config.js';
import { keptGatewayList } from '../providers/gateway.js';
import { endpointFor } from '../providers/model-routing.js';
import { GATEWAY_PROVIDER } from '../providers/providers.js';
import { imageSize } from '../utils/images.js';

const approve = '仅同意生成这 1 张';
const refused = new WeakSet();
const shapes = ['1024x1024', '1536x1024', '1024x1536'];
const outputHold = { low: 2500, medium: 4000, high: 8000 };
const maxBytes = 28 * 1024 * 1024;
const restricted = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u;

function route(config, model) {
  if (config.setting?.('imageGeneration') !== 'ask') return null;
  let ep;
  try { ep = endpointFor(config, model); } catch { return null; }
  if (ep.provider === GATEWAY_PROVIDER && ep.baseURL === GATEWAY_DEFAULT_URL) {
    const images = keptGatewayList({ url: ep.baseURL, apiKey: ep.key })?.images;
    const entry = images?.find((m) => m.id === 'gpt-image-2.6' || m.id === 'gpt-image-2');
    if (images && !entry) return null;
    return { url: `${ep.baseURL}/v1/images/generations`, key: ep.key, model: entry?.id || 'gpt-image-2.6', gateway: true, pricing: entry?.pricing };
  }
  if (ep.provider === 'openai' && ep.baseURL === 'https://api.openai.com/v1') {
    return { url: `${ep.baseURL}/images/generations`, key: ep.key, model: 'gpt-image-2' };
  }
  return null;
}

// New PNG in an existing project directory only. Validate before asking, then
// again at write time; a generation can take minutes. Never replace a file.
function destination(file, cwd) {
  if (typeof file !== 'string' || restricted.test(file) || !/\.png$/i.test(file) || file.includes(':') ||
      file.split(/[\\/]/).some((p) => !p || p === '..' || p === '.' || /^(?:con|nul|prn|aux|lpt\d|com\d)\./i.test(p))) {
    throw Error('Choose a new relative .png path inside this project.');
  }
  const root = fs.realpathSync(cwd);
  const dir = fs.realpathSync(path.dirname(path.resolve(root, file)));
  const rel = path.relative(root, dir);
  if (path.isAbsolute(rel) || rel.split(path.sep)[0] === '..') throw Error('Output must stay inside this project.');
  const absolute = path.join(dir, path.basename(file));
  if (fs.lstatSync(absolute, { throwIfNoEntry: false })) throw Error('Output already exists. Use the existing asset or choose a new path.');
  fs.accessSync(dir, fs.constants.W_OK);
  return absolute;
}

async function readReply(response) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) throw Error('No usable reply');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw Error('Oversized reply');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function png(data) {
  const encoded = data?.length === 1 && data[0]?.b64_json;
  if (typeof encoded !== 'string' || !/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded)) throw Error('Missing PNG');
  const bytes = Buffer.from(encoded, 'base64');
  const size = imageSize(bytes);
  if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || bytes.toString('ascii', 12, 16) !== 'IHDR' ||
      bytes.subarray(-12).toString('hex') !== '0000000049454e44ae426082' || !size?.width || !size.height || size.width * size.height > 32_000_000) throw Error('Invalid PNG');
  return { bytes, size };
}

const failure = (content) => ({ isError: true, content });
export const ImageGenTool = {
  name: 'ImageGen', editsFiles: true, interactive: true,
  available: (config, model) => Boolean(route(config, model)),
  description: `Generate one original PNG via the current connection's paid Images API. For a substantial game/site consider a bespoke focal asset after inspecting existing art. Give the composition, lighting, style and UI-safe areas. Never include secrets. Use a NEW relative .png in an existing project directory. The user confirms each charge here. On decline or unknown outcome do not retry or use another paid route.`,
  input_schema: { type: 'object', properties: {
    prompt: { type: 'string', minLength: 1, maxLength: 3200 }, file_path: { type: 'string', description: 'e.g. assets/hero.png' },
    size: { type: 'string', enum: shapes }, quality: { type: 'string', enum: Object.keys(outputHold) },
  }, required: ['prompt', 'file_path'] },
  summarize: (input) => `${input.file_path} · ${input.size || shapes[0]} · ${input.quality || 'medium'}`,
  filePaths: (input, ctx) => [path.resolve(ctx.cwd, input.file_path)],
  async call({ file_path: file, prompt, size = shapes[0], quality = 'medium' }, ctx) {
    const { task, agent, config, signal } = ctx;
    if (!task || !agent || agent.isSubagent || refused.has(task)) return failure('ImageGen is unavailable for this task. Use local assets.');
    const ep = route(config, agent.model);
    if (!ep) return failure('ImageGen requires an enabled, supported connection.');
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 3200 || restricted.test(prompt.replace(/[\r\n\t]/g, '')) || !shapes.includes(size) ||
        typeof quality !== 'string' || !Object.hasOwn(outputHold, quality)) return failure('Invalid prompt, size or quality.');
    prompt = prompt.replace(/[\r\n\t]+/g, ' ').trim();
    const out = destination(file, ctx.cwd);
    // Account list prices when available, otherwise standard text-in / image-out
    // estimates. Usage units are tokens, not a flat price per generated picture.
    const listed = [ep.pricing?.input_per_million_usd, ep.pricing?.output_per_million_usd];
    const account = listed.every((v) => Number.isFinite(v) && v >= 0);
    const [inputRate, outputRate] = account ? listed : [5, 30];
    const usd = (i, o) => (i * inputRate + o * outputRate) / 1e6;
    const hold = usd(Buffer.byteLength(prompt) + 80, outputHold[quality]);
    const fits = () => !task.limit || task.spent + task.reserved + hold <= task.limit;
    task.check();
    if (!fits()) return failure('Image estimate exceeds the remaining task budget. No request sent.');
    const answer = await ctx.io.askQuestion({ header: '付费生图', multiSelect: false,
      question: `向 ${new URL(ep.url).host} 发送下方提示词并收费生成 1 张 PNG？${ep.model} · ${size} · ${quality} · ${file}\n按${account ? '目录价' : '参考价'}预估 $${hold.toFixed(4)}，非费用上限，按服务商实际用量计费。\n${prompt}`,
      options: [{ label: '不生成', description: '不发送请求，改用本地素材' }, { label: approve, description: '仅授权本次请求，不自动重试' }],
    });
    agent.transition?.('waiting_tools');
    if (answer !== approve) { refused.add(task); return failure('Not approved. No image request sent. Do not ask again or switch to another paid route.'); }
    signal?.throwIfAborted();
    task.check();
    const current = route(config, agent.model);
    if (!fits() || current?.url !== ep.url || current.key !== ep.key || current.model !== ep.model || destination(file, ctx.cwd) !== out) return failure('Connection, budget or destination changed; no request sent.');
    const release = task.reserve(hold);
    let cost = hold, status;
    try {
      const body = { model: ep.model, prompt, n: 1, size, quality, output_format: 'png', ...(ep.gateway && { response_format: 'b64_json' }) };
      const timeout = AbortSignal.timeout(330_000);
      const response = await fetch(ep.url, { method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ep.key}` }, body: JSON.stringify(body) });
      status = response.status;
      if ([400, 401, 403, 404, 422, 429].includes(status)) cost = 0;
      const { data, usage } = await readReply(response);
      if (Number.isSafeInteger(usage?.input_tokens) && usage.input_tokens >= 0 && Number.isSafeInteger(usage.output_tokens) && usage.output_tokens > 0) cost = usd(usage.input_tokens, usage.output_tokens);
      const { bytes, size: actual } = png(data);
      signal?.throwIfAborted();
      if (destination(file, ctx.cwd) !== out) throw Error('Output changed');
      ctx.checkpoints?.track(out);
      fs.writeFileSync(out, bytes, { flag: 'wx', mode: 0o600 });
      const text = `Saved ${file} (${actual.width}×${actual.height}, ${bytes.length} bytes; estimated $${cost.toFixed(4)}, not a billing receipt). Inspect before use.`;
      const content = /^(?:gpt-|claude-)/i.test(agent.model.id)
        ? [{ type: 'text', text }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: data[0].b64_json } }]
        : text;
      return { content, display: { summary: `PNG · ${file} · ~$${cost.toFixed(4)}` } };
    } catch {
      refused.add(task);
      signal?.throwIfAborted();
      return failure(`No usable image saved${status ? ` (HTTP ${status})` : ''}. A charge may have occurred. Check the destination and billing; do not repeat this request.`);
    } finally {
      release();
      task.charge(cost); // unknown outcomes retain the conservative estimate
      if (cost > 0 && status === 200) {
        config.meteredUsd = (config.meteredUsd || 0) + cost;
        config.onCost?.(cost);
      }
    }
  },
};
