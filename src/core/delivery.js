// A task, not the session, owns the evidence. Hints ride existing requests; they
// never dispatch a worker, open a page, replay a click or upgrade a billing tier.
import { createHash } from 'node:crypto';

const views = ['desktop', 'mobile'];
const profiles = ['game', 'site', 'focus'];
const uiFile = /\.(?:html?|css|scss|sass|less|jsx|tsx|vue|svelte|astro)$/i;
const runtimeFile = /\.(?:[mc]?[jt]s|json|svg|png|webp|jpe?g|glsl|wgsl|wasm)$/i;
const nearLimit = (task) => Boolean((task.limit && task.spent + task.reserved >= task.limit * .8) || (task.deadline && task.deadline - Date.now() < 120_000));

// Only a short direct request can influence initial planning. File changes can
// also bring the local review tool to the model's attention later in the work.
function intent(content) {
  const text = typeof content === 'string' ? content : content?.find?.((b) => b?.type === 'text')?.text;
  if (typeof text !== 'string') return null;
  const line = text.trimStart().slice(0, 480).split('\n', 1)[0];
  if (/^[<`>\[#{]|[?？]|为什么|如何|怎么做|只(?:看|分析|解释|讨论)|不要(?:改|写|做|开发|实现)|\b(?:why|explain|how to|do not build|don't build)\b/i.test(line)) return null;
  const build = /^(?:(?:please|can you|could you)\s+)?(?:make|build|create|implement|develop|redesign|design)\b|^(?:请你?|麻烦|能不能)?(?:帮我|给我|我们)?\s*(?:用.{1,40}?)?(?:开发|写|做|制作|设计|实现|重做|搭建|创建|生成)/i.test(line);
  const change = /^(?:fix|improve|style|update|polish|adjust)\b|^(?:请你?)?(?:帮我|给我)?(?:把|将|调整|修复|优化|美化|改)/i.test(line);
  const game = /游戏|\b(?:games?|moba|platformer|shooter|rpg)\b/i.test(line);
  if ((!build && !change) || (!game && !/网站|网页|官网|页面|前端|界面|落地页|仪表盘|首页|\b(?:website|site|web ?app|page|dashboard|frontend|ui)\b/i.test(line))) return null;
  if (/教程|文档|开发工具|开发框架|服务端|后端|\b(?:tutorial|backend|server|documentation)\b/i.test(line)) return null;
  const light = !build || /快速|简单|原型|只(?:需要?|要)|\b(?:quick|simple|prototype|tiny|minimal)\b/i.test(line);
  return { profile: light ? 'focus' : game ? 'game' : 'site',
    solo: /不要.{0,6}(?:委派|子\s*agent|并行)|\b(?:solo|no (?:subagents|delegation))\b/i.test(line),
    local: /纯代码|不用.{0,4}生图|不要.{0,4}(?:生图|付费)|免费|\b(?:free only|no (?:paid|image generation)|code only)\b/i.test(line) };
}

export class DeliveryReview {
  constructor(saved) {
    this.revision = 0;
    this.flows = new Map();
    if (saved?.version !== 1 || !profiles.includes(saved.profile)) return;
    this.profile = saved.profile;
    this.changed = saved.changed === true;
    this.prompted = saved.prompted === true;
    this.stale = saved.stale === true;
    this.blocked = saved.blocked === true;
    if (!Array.isArray(saved.flows)) return;
    for (const row of saved.flows.slice(0, 32)) {
      if (typeof row?.key !== 'string' || !/^[a-f0-9]{24}$/.test(row.key) || !views.includes(row.view)) continue;
      this.flows.set(row.key, { view: row.view, issue: row.issue === true, interacted: row.interacted === true });
    }
  }

  snapshot() {
    if (!this.profile) return undefined;
    const { profile, changed, prompted, stale, blocked } = this;
    return { version: 1, profile, changed, prompted, stale, blocked, flows: [...this.flows].map(([key, row]) => ({ key, ...row })) };
  }

  begin(content, task, { delegate, images }) {
    if (this.profile) return null;
    const request = intent(content);
    if (!request) return null;
    this.profile = nearLimit(task) ? 'focus' : request.profile;
    if (this.profile === 'focus') return 'Keep this UI change focused. Check the affected state at its relevant size with VisualCheck if runnable; no unrelated redesign or extras.';
    const game = this.profile === 'game';
    const notes = [game
      ? 'Build a playable slice first. Choose a coherent art direction; separate scenery, readable actors and responsive impact feedback. Exercise play, failure and restart, not just the menu. Check frame pacing and game balance where relevant.'
      : 'Build around the actual content and the primary visitor journey. Establish hierarchy, typography, spacing and a coherent palette; include meaningful interaction and edge states.'];
    if (delegate && !request.solo) notes.push(`If substantial independent pieces exist, agree on the shared interface and style first, then use concurrent Task assignments with disjoint files (${game ? 'gameplay, scene, actors' : 'interface, service'} as useful). Own integration and final review yourself. Keep coupled or small work local.`);
    notes.push('Inventory supplied assets first. Decide whether a bespoke focal illustration adds value; keep live controls and text in code.',
      images && !request.local ? 'For missing original art, ImageGen can request approval per image. Plan composition, cropping and consistent style. Without approval use local art; never bypass a refusal.' : 'Use existing assets or create local art; avoid generic placeholders.',
      'Before delivery use VisualCheck on the runnable local result at desktop and mobile sizes with a safe key interaction where applicable. Inspect the pictures, correct visible problems, and recheck affected states. Report evidence or specific gaps, not just build success. Respect narrower user requirements.');
    return notes.join(' ');
  }

  // This is also called on worker edits. Only the integrating agent can supply
  // visual evidence: a text summary from a worker does not contain its pictures.
  edited(paths) {
    if (!paths.some((p) => !/\.(?:test|spec)\.[^.]+$/i.test(p) && (uiFile.test(p) || (this.profile && runtimeFile.test(p))))) return;
    this.profile ||= 'focus';
    this.changed = true;
    this.revision++;
    const firstChange = this.flows.size && !this.stale;
    if (firstChange) this.stale = true;
    for (const [key, row] of this.flows) if (!row.issue) this.flows.delete(key);
    if (this.pending === 'inspect') this.pending = null;
    if (!this.prompted || firstChange) this.pending = 'check';
  }

  capture(input, result, revision) {
    const meta = result.visualCheck;
    const count = Array.isArray(result.content) ? result.content.filter((b) => b?.type === 'image' && b.source?.data).length : 0;
    if (!count || !Array.isArray(meta?.views) || !meta.views.length) {
      if (this.profile) { this.blocked = true; this.pending = 'blocked'; }
      return;
    }
    this.profile ||= 'focus';
    if (revision !== this.revision) { this.stale = true; this.pending = 'check'; return; }
    for (const view of meta.views.slice(0, count)) {
      if (!views.includes(view)) continue;
      // A later clean landing page cannot erase an issue on another route or
      // interaction path. Never put URLs, selectors or screenshot data in handover.
      const key = createHash('sha256').update(JSON.stringify([input.url, input.steps || [], view])).digest('hex').slice(0, 24);
      const state = result.viewEvidence?.[view] || meta;
      this.flows.set(key, { view, issue: Boolean(result.isError || state.issues), interacted: state.interacted === true });
      if (this.flows.size > 32) this.flows.delete(this.flows.keys().next().value);
    }
    this.stale = false;
    this.blocked = false;
    this.pending = 'inspect';
  }

  get gaps() {
    const rows = [...this.flows.values()];
    if (this.stale) return 'source changed since capture';
    if (this.blocked) return 'no fresh VisualCheck screenshots for the latest check';
    if (!rows.length) return this.changed ? 'no fresh VisualCheck screenshots' : '';
    const missing = [];
    if (rows.some((r) => r.issue)) missing.push('flagged state not rechecked cleanly');
    if (this.profile !== 'focus') {
      for (const view of views) if (!rows.some((r) => r.view === view)) missing.push(`${view} not captured`);
      if (!rows.some((r) => r.interacted)) missing.push('no interaction exercised');
    }
    return missing.join('; ');
  }

  summary() {
    if (!this.profile || !(this.changed || this.flows.size || this.blocked)) return null;
    const rows = this.stale ? [] : [...this.flows.values()];
    return { profile: this.profile, views: views.filter((v) => rows.some((r) => r.view === v)),
      interacted: rows.some((r) => r.interacted), gaps: this.gaps || null };
  }

  takeReminder(task) {
    const pending = this.pending;
    this.pending = null;
    if (!pending) return null;
    this.prompted = true;
    if (nearLimit(task)) return 'Little time or budget remains. Prioritize one essential check, avoid optional work and state any gaps.';
    if (pending === 'blocked') return 'No review images came back. Resolve the blocker if practical or describe the missing evidence. Do not claim visual success.';
    if (pending === 'check') return this.stale
      ? 'UI source changed after capture. Recheck the affected local view and safe interaction when ready; do not replay real side effects.'
      : 'When the UI is runnable, use VisualCheck on the local artifact if appropriate. A build alone cannot show layout or behavior.';
    return `Inspect these screenshots for composition, readability, overlap and feedback. ${this.gaps ? `Review gaps: ${this.gaps}. ` : ''}Fix material defects and recheck affected states. A screenshot alone is not a pass; skip unnecessary or unsafe repetitions.`;
  }
}
