import { abortError } from '../browser/cdp.js';
import { checkView, localTarget, views, namedKeys } from '../browser/visual-check.js';

const actions = ['click', 'tap', 'press', 'wait', 'assert'];
const nonempty = (s) => typeof s === 'string' && s.trim() && s.length <= 300;
const inside = (n, limit) => Number.isFinite(n) && n >= 0 && n < limit;

// Validate the whole path before sending ANY input. In particular don't mistake a malformed selector for a
// coordinate request, or a misspelt assertion for an assertion that always succeeds.
function validate(viewports, steps) {
  if (!Array.isArray(viewports) || !viewports.length || viewports.length > 2 || new Set(viewports).size !== viewports.length
      || viewports.some((v) => typeof v !== 'string' || !Object.hasOwn(views, v))) return 'Choose desktop, mobile, or both (no duplicates).';
  if (!Array.isArray(steps) || steps.length > 12) return 'Use at most 12 steps.';
  let wait = 0;
  for (const [i, s] of steps.entries()) {
    const only = (...fields) => Object.keys(s).every((k) => k === 'action' || fields.includes(k));
    switch (s?.action) {
      case 'click': case 'tap':
        if (only('selector') && nonempty(s.selector)) continue;
        if (only('x', 'y') && viewports.every((v) => inside(s.x, views[v].width) && inside(s.y, views[v].height))) continue;
        break;
      case 'press':
        if (only('key') && typeof s.key === 'string' && (Object.hasOwn(namedKeys, s.key) || /^[a-zA-Z0-9]$/.test(s.key))) continue;
        break;
      case 'wait':
        if (only('ms') && Number.isInteger(s.ms) && s.ms >= 0 && s.ms <= 2000 && (wait += s.ms) <= 4000) continue;
        break;
      case 'assert':
        if (only('selector', 'text', 'visible') && (s.selector === undefined || nonempty(s.selector))
            && (s.text === undefined || nonempty(s.text)) && (s.selector || s.text)
            && (s.visible === undefined || s.visible === true || (s.visible === false && s.selector && !s.text))) continue;
    }
    return `Invalid step ${i + 1}. Use click/tap with one CSS selector or in-viewport x,y; press with a supported key; wait (0–2000 ms, 4000 total); or assert with selector and/or text.`;
  }
}

export const VisualCheckTool = {
  name: 'VisualCheck',
  description: `Inspect your local UI in disposable, logged-out headless desktop (1366×900) and touch mobile (390×844) views. Give a loopback HTTP(S) URL or an HTML path under the working directory. Use local, non-sensitive fixtures only: screenshots show real page contents. External resources are blocked. Images are evidence, not a pass: inspect layout, readability and behavior yourself, not just the issue count.
No input by default. Optional steps run once per view, with screenshots before and after. Only request authorized, safe interactions: click/tap (CSS selector or viewport x,y; mobile uses touch), press (Enter, Tab, Escape, Space, arrows, Backspace, Delete, Home, End or a letter/digit), wait (ms, 2000 each / 4000 total), assert (visible CSS selector, text substring, or both; visible:false for a hidden/absent selector). Stops that path on failure. Example: [{"action":"click","selector":"#menu"},{"action":"assert","selector":"nav","text":"Home"}].`,
  input_schema: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      viewports: { type: 'array', items: { type: 'string', enum: Object.keys(views) }, minItems: 1, maxItems: 2, uniqueItems: true },
      steps: {
        type: 'array', maxItems: 12,
        items: {
          type: 'object', required: ['action'], additionalProperties: false,
          properties: {
            action: { type: 'string', enum: actions }, selector: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' },
            key: { type: 'string' }, ms: { type: 'integer', minimum: 0, maximum: 2000 }, text: { type: 'string' }, visible: { type: 'boolean' },
          },
        },
      },
    },
    required: ['url'],
  },
  summarize() { return 'Local UI screenshots and checks'; },
  async call(input, ctx) {
    if (ctx.signal?.aborted) throw abortError();
    const { url, viewports = Object.keys(views), steps = [] } = input || {};
    const visualCheck = { views: [], interacted: false, issues: 0 };
    const error = validate(viewports, steps);
    const target = !error && localTarget(url, ctx.cwd);
    if (!target) {
      visualCheck.issues++;
      return { isError: true, visualCheck, content: [{ type: 'text', text: error || 'Use a loopback HTTP(S) URL without credentials, or an existing .html/.htm file inside the working directory.' }] };
    }
    const lines = ['Screenshots are evidence, not a pass. Inspect each image and check the requested outcome.'];
    const images = [];
    const viewEvidence = {};
    for (const view of viewports) {
      const result = await checkView(target, view, steps, ctx.signal);
      if (result.shots.length) visualCheck.views.push(view);
      viewEvidence[view] = { issues: result.issues.size, interacted: result.interacted };
      visualCheck.interacted ||= result.interacted;
      visualCheck.issues += result.issues.size;
      const { width, height } = views[view];
      const shots = result.shots.map(({ phase, data }) => {
        images.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } });
        return `image ${images.length} ${phase}`;
      });
      lines.push(`${view} ${width}×${height}: ${shots.join(', ') || 'no screenshot'}; ${steps.length ? `${result.completed}/${steps.length} steps completed` : 'no input requested'}.`);
      for (const issue of result.issues) lines.push(`- ${issue}`);
    }
    return { content: [{ type: 'text', text: lines.join('\n') }, ...images], visualCheck, viewEvidence, isError: !images.length };
  },
};
