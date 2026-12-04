/** Foreground play timing. Browser lifecycle code supplies eligibility explicitly. */
export interface ActivePlayState {
  daily: boolean;
  ready: boolean;
  editable: boolean;
  visible: boolean;
  focused: boolean;
  modalOpen: boolean;
}

export function isActivePlay(state: ActivePlayState): boolean {
  return state.daily && state.ready && state.editable && state.visible && state.focused && !state.modalOpen;
}

const MAX_MILLISECONDS = 604800000;
const MAX_OBSERVED_GAP = 15000;

export class ActivePlayClock {
  private accumulated = 0;
  private since: number | null = null;

  constructor(private readonly now: () => number = () => performance.now()) {}

  get running(): boolean { return this.since !== null; }
  get milliseconds(): number {
    if (this.since !== null) {
      const now = this.now(), addition = Math.max(0, now - this.since);
      // A sleeping/frozen browser cannot demonstrate continuous foreground play.
      // Normal display samples preserve thinking time without an input-idle rule.
      if (addition <= MAX_OBSERVED_GAP) this.accumulated = Math.min(MAX_MILLISECONDS, this.accumulated + addition);
      this.since = now;
    }
    return this.accumulated;
  }
  get seconds(): number { return Math.floor(this.milliseconds / 1000); }

  resume(): void { if (this.since === null) this.since = this.now(); }
  pause(): void { this.accumulated = this.milliseconds; this.since = null; }

  /** Replace with authoritative saved state; loading another date never carries a live epoch across it. */
  replace(seconds: number, milliseconds?: number): void {
    const value = milliseconds === undefined ? seconds * 1000 : milliseconds;
    this.accumulated = Number.isFinite(value) ? Math.min(MAX_MILLISECONDS, Math.max(0, value)) : 0;
    this.since = null;
  }
}
