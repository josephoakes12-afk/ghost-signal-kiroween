import { CommunityClient, type ArchiveAttemptStatus, type StationHistory } from './community-client.js';

export type ArchiveOwner = 'guest' | string;
export interface ArchiveProgressState {
  phase: 'idle' | 'loading' | 'ready' | 'unavailable';
  attempts: ReadonlyMap<string, ArchiveAttemptStatus>;
}
interface ArchiveProgressOptions {
  getOwner(): ArchiveOwner | null;
  isActive(): boolean;
  onChange(state: ArchiveProgressState): void;
  read?: (signal: AbortSignal, accountKey?: string) => Promise<StationHistory>;
}

/** One private read per archive entry. No local scores, writes or identity cache. */
export class ArchiveProgressController {
  private generation = 0;
  private abort: AbortController | null = null;
  private pendingOwner: ArchiveOwner | null = null;
  private state: ArchiveProgressState = { phase: 'idle', attempts: new Map() };
  private readonly read: NonNullable<ArchiveProgressOptions['read']>;
  constructor(private readonly options: ArchiveProgressOptions) {
    const client = new CommunityClient();
    this.read = options.read ?? ((signal, key) => client.getHistory(signal, key));
  }
  snapshot(): ArchiveProgressState { return { phase: this.state.phase, attempts: new Map(this.state.attempts) }; }
  private publish(phase: ArchiveProgressState['phase'], attempts = new Map<string, ArchiveAttemptStatus>()): void {
    this.state = { phase, attempts }; this.options.onChange(this.snapshot());
  }
  cancel(clear = false): void {
    this.generation++; this.abort?.abort(); this.abort = null;
    this.pendingOwner = null;
    if (clear) this.publish('idle');
  }
  async load(): Promise<void> {
    // A browser return may deliver focus and visibility together. Keep their
    // same-owner refresh one request, rather than restarting the private read.
    if (this.abort && !this.abort.signal.aborted && this.pendingOwner === this.options.getOwner() && this.options.isActive()) return;
    this.cancel();
    if (!this.options.isActive()) return;
    const owner = this.options.getOwner();
    if (!owner) { this.publish('unavailable'); return; }
    const generation = this.generation, abort = new AbortController(); this.abort = abort;
    this.pendingOwner = owner;
    const current = () => !abort.signal.aborted && generation === this.generation
      && owner === this.options.getOwner() && this.options.isActive();
    this.publish('loading');
    try {
      const data = await this.read(abort.signal, owner === 'guest' ? undefined : owner);
      if (!current()) return;
      if (data.kind !== (owner === 'guest' ? 'guest' : 'member')) { this.publish('unavailable'); return; }
      this.publish('ready', new Map(data.attempts.map(attempt => [attempt.puzzleId, attempt.status])));
    } catch {
      if (current()) this.publish('unavailable');
    } finally {
      if (this.abort === abort) { this.abort = null; this.pendingOwner = null; }
    }
  }
}
