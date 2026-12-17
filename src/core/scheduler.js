// Process-wide admission control. The console hosts many sessions; queues contain waiting
// promises, never running jobs. A waiter cancelled before admission cannot execute later.
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { activeRun } from './task-run.js';

const cpu = availableParallelism();
const cancelled = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
const priorityOf = () => activeRun()?.depth ? 1 : 0;

export class AdmissionQueue {
  constructor(limit, perGroup = limit) {
    this.limit = limit;
    this.perGroup = perGroup;
    this.active = 0;
    this.groups = new Map();
    this.waiting = [];
    this.locks = new Map();
  }

  acquire({ signal, group, priority = priorityOf(), paths = [], write = false, task, reserve = 0 } = {}) {
    if (signal?.aborted) return Promise.reject(cancelled());
    return new Promise((resolve, reject) => {
      const ticket = { group, priority, paths, write, task, reserve, resolve, reject, signal, at: Date.now() };
      ticket.abort = () => {
        const i = this.waiting.indexOf(ticket);
        if (i >= 0) { this.waiting.splice(i, 1); reject(cancelled()); this.pump(); }
      };
      signal?.addEventListener('abort', ticket.abort, { once: true });
      this.waiting.push(ticket);
      this.pump();
    });
  }

  pump() {
    const now = Date.now();
    // Promote an old worker so a busy foreground cannot starve it. Array.sort is stable.
    const rank = (t) => now - t.at > 5000 ? -1 : t.priority;
    this.waiting.sort((a, b) => rank(a) - rank(b));
    const blocked = new Set();
    for (let i = 0; i < this.waiting.length && this.active < this.limit;) {
      const t = this.waiting[i];
      const count = this.groups.get(t.group) || 0;
      const conflict = t.paths.some((p) => blocked.has(p) || (this.locks.has(p) && (t.write || this.locks.get(p) < 0)));
      if (count >= this.perGroup || conflict || (t.reserve && t.task && !t.task.canReserve(t.reserve))) {
        // A blocked writer must not be overtaken by later reads of the same file.
        if (t.write) for (const p of t.paths) blocked.add(p);
        i++;
        continue;
      }
      this.waiting.splice(i, 1);
      t.signal?.removeEventListener('abort', t.abort);
      let refund;
      try { if (t.reserve) refund = t.task?.reserve(t.reserve); } catch (e) { t.reject(e); continue; }
      this.active++;
      this.groups.set(t.group, count + 1);
      for (const p of t.paths) this.locks.set(p, t.write ? -1 : (this.locks.get(p) || 0) + 1);
      let released = false;
      t.resolve(() => {
        if (released) return;
        released = true;
        refund?.();
        for (const p of t.paths) {
          const n = this.locks.get(p);
          if (n > 1) this.locks.set(p, n - 1); else this.locks.delete(p);
        }
        const n = this.groups.get(t.group) - 1;
        if (n) this.groups.set(t.group, n); else this.groups.delete(t.group);
        this.active--;
        this.pump();
      });
    }
  }

  async run(options, work) {
    const leave = await this.acquire(options);
    try {
      if (options.signal?.aborted) throw cancelled();
      options.task?.check();
      return await work();
    } finally { leave(); }
  }
}

export const models = new AdmissionQueue(12, 8);
const workers = new Map();
export function scheduleWorker(depth, group, signal, work) {
  // A parent waiting on a child must not hold a slot in the child's pool.
  if (!workers.has(depth)) workers.set(depth, new AdmissionQueue(Math.min(8, Math.max(3, cpu)), 3));
  return workers.get(depth).run({ group, signal, task: activeRun()?.task }, work);
}

const local = new AdmissionQueue(Math.max(6, Math.min(16, cpu * 2)), 6);
const coordinator = new Set(['Task', 'TaskOutput', 'TaskStop', 'AskUserQuestion', 'KillShell']);
const fileKey = (file) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);

// Acquire the entire set at once (no AB/BA deadlock). Other calls keep the original barriers.
export function resources(tool, input, ctx) {
  if (!tool || !(tool.editsFiles || tool.name === 'Read')) return [];
  try {
    const files = tool.filePaths?.(input, ctx) || [tool.filePath?.(input, ctx)];
    return [...new Set(files.filter(Boolean).map(fileKey))];
  } catch { return []; } // the tool itself diagnoses invalid input
}

export function scheduleTool(tool, tu, ctx, work) {
  // Waiting on an existing shell consumes no worker; leave slots for uploads,
  // reads and commands that may let that shell finish.
  if (coordinator.has(tu.name) || (tu.name === 'BashOutput' && tu.input?.wait)) return work();
  return local.run({ group: ctx.config.owner || ctx.config, signal: ctx.signal, task: ctx.task,
    paths: resources(tool, tu.input, ctx), write: !!tool?.editsFiles }, work);
}
