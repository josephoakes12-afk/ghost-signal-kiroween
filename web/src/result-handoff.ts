// Presentation only: wait until a confirmed solve's written phrase has settled.
// The caller owns solve confirmation, view state and current-puzzle checks.
export interface FreshResultContext {
  userInitiated: boolean;
  restoring: boolean;
  replaying: boolean;
  conflict: boolean;
  visible: boolean;
  daily: boolean;
}

export function eligibleFreshResult(context: FreshResultContext): boolean {
  return context.userInitiated && !context.restoring && !context.replaying
    && !context.conflict && context.visible && context.daily;
}

export interface ResultHandoffOptions {
  onReady: (key: string) => void;
  delayMs?: number;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface PendingHandoff { key: string; generation: number; handle: unknown }

export class ResultHandoff {
  private readonly consumed = new Set<string>();
  private readonly delay: number;
  private readonly setTimer: NonNullable<ResultHandoffOptions['setTimer']>;
  private readonly clearTimer: NonNullable<ResultHandoffOptions['clearTimer']>;
  private pending: PendingHandoff | null = null;
  private generation = 0;
  private disposed = false;

  constructor(private readonly options: ResultHandoffOptions) {
    this.delay = options.delayMs ?? 4500;
    if (!Number.isFinite(this.delay) || this.delay < 0) throw new TypeError('Result hold must be a nonnegative duration.');
    this.setTimer = options.setTimer ?? ((callback, delay) => globalThis.setTimeout(callback, delay));
    this.clearTimer = options.clearTimer ?? (handle => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** Call only after a fresh, authoritative solve's phrase has become readable. */
  arm(key: string): boolean {
    if (this.disposed || !key || this.consumed.has(key)) return false;
    this.consumed.add(key);
    this.cancel();
    const pending: PendingHandoff = { key, generation: this.generation, handle: undefined };
    this.pending = pending;
    pending.handle = this.setTimer(() => {
      if (this.disposed || this.pending !== pending || pending.generation !== this.generation) return;
      this.pending = null;
      this.options.onReady(pending.key);
    }, this.delay);
    return true;
  }

  /** User navigation, replay, hiding or replacement cancels the automatic move. */
  cancel(): void {
    this.generation++;
    if (this.pending) this.clearTimer(this.pending.handle);
    this.pending = null;
  }

  dispose(): void { this.disposed = true; this.cancel(); }
}
