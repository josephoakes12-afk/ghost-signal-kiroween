// One monotonic budget shared by private Apple phases. No request route/timer reset.
export class AppleBudgetExceeded extends Error {
  constructor() { super('The private Apple operation exceeded its budget.'); this.name = 'AppleBudgetExceeded'; }
}
export class AppleBudget {
  readonly #clock: () => number;
  readonly #deadline: number;
  readonly #signal: AbortSignal;
  #last: number;
  constructor(milliseconds = 23_000, clock: () => number = () => performance.now()) {
    if (!Number.isInteger(milliseconds) || milliseconds < 1 || milliseconds > 23_000 || typeof clock !== 'function') throw new TypeError('Use a bounded Apple operation budget.');
    const started = clock(); if (!Number.isFinite(started)) throw new TypeError('A monotonic clock is required.');
    this.#clock = clock; this.#last = started; this.#deadline = started + milliseconds; this.#signal = AbortSignal.timeout(milliseconds);
  }
  private now(): number { const value = this.#clock(); if (!Number.isFinite(value)) throw new AppleBudgetExceeded(); return this.#last = Math.max(this.#last, value); }
  remaining(reserveMilliseconds = 0): number {
    if (!Number.isInteger(reserveMilliseconds) || reserveMilliseconds < 0 || reserveMilliseconds > 23_000) throw new TypeError('Invalid Apple recovery reserve.');
    return Math.max(0, Math.floor(this.#deadline - this.now() - reserveMilliseconds));
  }
  assert(minimumMilliseconds = 1): void { if (this.#signal.aborted || this.remaining() < minimumMilliseconds) throw new AppleBudgetExceeded(); }
  signal(): AbortSignal { this.assert(); return this.#signal; }
  /** Keys+token share ONE child budget; each request must not restart eight seconds. */
  child(maximumMilliseconds: number, reserveMilliseconds = 0): AppleBudget {
    if (!Number.isInteger(maximumMilliseconds) || maximumMilliseconds < 1 || maximumMilliseconds > 23_000) throw new TypeError('Invalid Apple phase budget.');
    const available = Math.min(maximumMilliseconds, this.remaining(reserveMilliseconds)); if (available < 1 || this.#signal.aborted) throw new AppleBudgetExceeded();
    return new AppleBudget(available, () => this.now());
  }
}
