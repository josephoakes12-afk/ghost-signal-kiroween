import type { Progress } from './types.js';

export type Awaitable<T> = T | Promise<T>;
export interface SessionRecord { id: string; expiresAt: string }

// SQLite remains a local/test adapter. Hosted persistence implements this
// contract asynchronously; no hosted path may fall back to a local file.
export interface ProgressRepository {
  createSession(now: Date): Awaitable<{ token: string; session: SessionRecord }>;
  findSession(token: string, now: Date): Awaitable<SessionRecord | null>;
  getProgress(sessionId: string, puzzleId: string): Awaitable<Progress | null>;
  listProgress?(sessionId: string): Awaitable<Progress[]>;
  mutateProgress(sessionId: string, puzzleId: string, expectedRevision: number,
    initial: Progress, now: Date, change: (current: Progress) => Progress): Awaitable<Progress>;
  deleteSession?(sessionId: string): Awaitable<void>;
  consumeRateLimit?(key: string, limit: number, windowSeconds: number, now: Date): Awaitable<boolean>;
  cleanup?(now: Date): Awaitable<{ sessions: number; rateLimits: number }>;
  checkHealth?(): Awaitable<void>;
}
