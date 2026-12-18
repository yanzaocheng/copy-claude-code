// A goal outlives a model turn. Its workers and subsequent reports share one ledger; two
// overlapping goals in a session must not be charged by subtraction from a session total.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { Verification } from './verification.js';
import { DeliveryReview } from './delivery.js';

const execution = new AsyncLocalStorage();
const DAY = 86_400_000;
export const activeRun = () => execution.getStore();
export const withRun = (task, depth, work) => execution.run({ task, depth }, work);

export class TaskLimit extends Error {
  constructor(message) { super(message); this.name = 'TaskLimit'; }
}

export class TaskRun {
  constructor({ id = randomUUID(), deadline = 0, limit = 0, spent = 0, sessionId = null, verification, delivery } = {}) {
    this.id = id;
    this.sessionId = sessionId;
    this.deadline = deadline;
    this.limit = limit;
    this.spent = spent;
    this.reserved = 0;
    this.phase = 'created';
    this.verification = new Verification(verification);
    this.delivery = new DeliveryReview(delivery);
    this.controller = new AbortController();
    if (deadline && deadline > Date.now()) {
      this.signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(Math.max(0, Math.min(DAY, deadline - Date.now())))]);
    } else this.signal = this.controller.signal;
  }

  static start(config) {
    const persistent = config.effort === 'persistent';
    return new TaskRun({ sessionId: config.sessionId, ...(persistent ? { deadline: Date.now() + DAY, limit: config.persistentBudgetUsd ?? 10 } : {}) });
  }

  snapshot() {
    const { id, deadline, limit, spent, sessionId } = this;
    const verification = this.verification.snapshot();
    const delivery = this.delivery.snapshot();
    return { id, deadline, limit, spent, sessionId, ...(verification && { verification }), ...(delivery && { delivery }) };
  }

  cancel() { this.controller.abort(); }
  check() {
    if (this.deadline && (Date.now() >= this.deadline || (this.signal.aborted && !this.controller.signal.aborted))) {
      throw new TaskLimit('Persistent task deadline reached. Work is incomplete.');
    }
    if (this.limit && this.spent >= this.limit) throw new TaskLimit(`Persistent task paused at the estimated $${this.limit} budget. No further steps will start.`);
    this.signal.throwIfAborted();
  }

  // The first request may cross the soft limit. Other concurrent requests wait for settlement
  // rather than all spending the same remaining budget, or failing on a pessimistic estimate.
  canReserve(usd) {
    return !this.limit || !this.reserved || this.spent + this.reserved + usd <= this.limit;
  }
  reserve(usd) {
    this.check();
    if (!this.limit) return () => {};
    this.reserved += usd;
    return () => { this.reserved = Math.max(0, this.reserved - usd); if (this.reserved < 1e-9) this.reserved = 0; };
  }
  charge(usd) { if (Number.isFinite(usd) && usd > 0) this.spent += usd; }
}
