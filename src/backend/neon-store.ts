// Hosted Postgres persistence implemented by Integration Assistant. No local-file fallback.
import { createHash, randomBytes } from 'node:crypto';
import { neon, type NeonQueryFunction } from '@neondatabase/serverless';
import type { ProgressRepository, SessionRecord } from './repository.js';
import { ApiError, type Progress } from './types.js';
import { validStoredProgress as validProgress } from './stored-progress.js';
export { validStoredProgress, validAutomatic } from './stored-progress.js';

const SCHEMA_VERSION = 1;
const SESSION_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const QUERY_TIMEOUT_MS = 10_000;
const MIGRATION_TIMEOUT_MS = 30_000;

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function isToken(token: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  const bytes = Buffer.from(token, 'base64url');
  return bytes.length === 32 && bytes.toString('base64url') === token;
}

function conflict(): ApiError {
  return new ApiError(409, 'REVISION_CONFLICT', 'Progress changed. Reload it before trying again.');
}

export class NeonProgressStore implements ProgressRepository {
  private readonly sql: NeonQueryFunction<false, false>;

  constructor(connectionString: string) {
    if (typeof connectionString !== 'string' || connectionString.trim() === '') {
      throw new TypeError('A Postgres connection string is required.');
    }
    this.sql = neon(connectionString);
  }

  private query(statement: string, parameters: unknown[] = []) {
    // A fresh signal per call is essential: a constructor-time signal expires
    // permanently and would break later requests on a warm function instance.
    return this.sql.query(statement, parameters, {
      fetchOptions: { signal: AbortSignal.timeout(QUERY_TIMEOUT_MS) },
    });
  }

  /** Explicit deployment step; never called from a request or constructor. */
  async migrate(): Promise<void> {
    await this.sql.transaction(tx => [
      // This lock is held until the entire HTTP batch commits or rolls back.
      tx.query('SELECT pg_advisory_xact_lock(1684238707, 1)'),
      tx.query(`CREATE TABLE IF NOT EXISTS public.ghost_signal_schema (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL CHECK (version >= 0)
      )`),
      tx.query('INSERT INTO public.ghost_signal_schema (id, version) VALUES (1, 0) ON CONFLICT (id) DO NOTHING'),
      tx.query(`DO $migration$
        DECLARE current_version INTEGER;
        BEGIN
          SELECT version INTO current_version FROM public.ghost_signal_schema WHERE id = 1;
          IF current_version IS NULL OR current_version NOT IN (0, ${SCHEMA_VERSION}) THEN
            RAISE EXCEPTION 'Unsupported Ghost Signal database schema version';
          END IF;
          IF current_version = 0 THEN
            CREATE TABLE public.ghost_signal_sessions (
              id TEXT PRIMARY KEY CHECK (id ~ '^[a-f0-9]{64}$'),
              expires_at TIMESTAMPTZ NOT NULL
            );
            CREATE INDEX ghost_signal_sessions_expiry ON public.ghost_signal_sessions (expires_at);
            CREATE TABLE public.ghost_signal_progress (
              session_id TEXT NOT NULL REFERENCES public.ghost_signal_sessions(id) ON DELETE CASCADE,
              puzzle_id TEXT NOT NULL,
              revision BIGINT NOT NULL CHECK (revision > 0 AND revision <= 9007199254740991),
              updated_at TIMESTAMPTZ NOT NULL,
              progress_json JSONB NOT NULL CHECK (jsonb_typeof(progress_json) = 'object'),
              PRIMARY KEY (session_id, puzzle_id),
              CHECK (progress_json ->> 'puzzleId' = puzzle_id),
              CHECK ((progress_json ->> 'revision')::numeric = revision)
            );
            CREATE TABLE public.ghost_signal_rate_limits (
              key_hash TEXT NOT NULL CHECK (key_hash ~ '^[a-f0-9]{64}$'),
              window_start BIGINT NOT NULL,
              expires_at TIMESTAMPTZ NOT NULL,
              count INTEGER NOT NULL CHECK (count > 0),
              PRIMARY KEY (key_hash, window_start)
            );
            CREATE INDEX ghost_signal_rate_limits_expiry ON public.ghost_signal_rate_limits (expires_at);
            UPDATE public.ghost_signal_schema SET version = ${SCHEMA_VERSION} WHERE id = 1;
          END IF;
        END
      $migration$`),
    ], { fetchOptions: { signal: AbortSignal.timeout(MIGRATION_TIMEOUT_MS) } });
  }

  async createSession(now: Date): Promise<{ token: string; session: SessionRecord }> {
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
    const token = randomBytes(32).toString('base64url');
    const session = { id: hashToken(token), expiresAt };
    await this.query('INSERT INTO public.ghost_signal_sessions (id, expires_at) VALUES ($1, $2::timestamptz)',
      [session.id, expiresAt]);
    return { token, session };
  }

  async checkHealth(): Promise<void> {
    const rows = await this.query(`SELECT version,
      to_regclass('public.ghost_signal_sessions') IS NOT NULL AS sessions_ready,
      to_regclass('public.ghost_signal_progress') IS NOT NULL AS progress_ready,
      to_regclass('public.ghost_signal_rate_limits') IS NOT NULL AS limits_ready
      FROM public.ghost_signal_schema WHERE id = 1`);
    if (rows.length !== 1 || rows[0]!.version !== SCHEMA_VERSION
      || !rows[0]!.sessions_ready || !rows[0]!.progress_ready || !rows[0]!.limits_ready) {
      throw new Error('Postgres schema is not ready. Run the explicit migration.');
    }
  }

  async findSession(token: string, now: Date): Promise<SessionRecord | null> {
    if (!isToken(token)) return null;
    const rows = await this.query(`SELECT id, expires_at FROM public.ghost_signal_sessions
      WHERE id = $1 AND expires_at > $2::timestamptz`, [hashToken(token), now.toISOString()]);
    if (rows.length === 0) return null;
    const row = rows[0]!;
    return { id: String(row.id), expiresAt: new Date(row.expires_at as string).toISOString() };
  }

  async getProgress(sessionId: string, puzzleId: string): Promise<Progress | null> {
    const rows = await this.query(`SELECT revision::text AS revision, progress_json
      FROM public.ghost_signal_progress WHERE session_id = $1 AND puzzle_id = $2`, [sessionId, puzzleId]);
    if (rows.length === 0) return null;
    const row = rows[0]!;
    const progress: unknown = structuredClone(row.progress_json);
    if (!validProgress(progress, puzzleId) || progress.revision !== Number(row.revision)) {
      throw new Error('Stored progress has invalid data, identity or revision.');
    }
    return progress;
  }

  async listProgress(sessionId: string): Promise<Progress[]> {
    const rows = await this.query('SELECT puzzle_id, revision::text AS revision, progress_json FROM public.ghost_signal_progress WHERE session_id=$1', [sessionId]);
    return rows.map(row => {
      const p: unknown = structuredClone(row.progress_json);
      if (!validProgress(p, String(row.puzzle_id)) || p.revision !== Number(row.revision)) throw new Error('Invalid stored legacy progress.');
      return p;
    });
  }

  async mutateProgress(sessionId: string, puzzleId: string, expectedRevision: number,
    initial: Progress, now: Date, change: (current: Progress) => Progress): Promise<Progress> {
    if (!isRevision(expectedRevision)) {
      throw new ApiError(400, 'INVALID_REVISION', 'Revision must be a non-negative safe integer.');
    }
    if (initial.puzzleId !== puzzleId || !isRevision(initial.revision)) {
      throw new ApiError(400, 'INVALID_PROGRESS', 'Initial progress must match the puzzle and have a valid revision.');
    }
    const updatedAt = now.toISOString();
    const current = await this.getProgress(sessionId, puzzleId) ?? structuredClone(initial);
    if (current.revision !== expectedRevision || current.revision === Number.MAX_SAFE_INTEGER) throw conflict();

    // The callback runs before any write. Failures cannot partially persist a
    // hint/reset, and the conditional upsert rejects races after this read.
    const changed = change(structuredClone(current));
    const json = JSON.stringify({ ...changed, puzzleId, revision: current.revision + 1, updatedAt });
    const next: unknown = JSON.parse(json);
    if (!validProgress(next, puzzleId)) throw new Error('Progress callback returned invalid data.');
    const rows = await this.query(`INSERT INTO public.ghost_signal_progress AS stored
        (session_id, puzzle_id, revision, updated_at, progress_json)
      VALUES ($1, $2, $3, $4::timestamptz, $5::jsonb)
      ON CONFLICT (session_id, puzzle_id) DO UPDATE SET
        revision = EXCLUDED.revision, updated_at = EXCLUDED.updated_at, progress_json = EXCLUDED.progress_json
      WHERE stored.revision = $6
      RETURNING progress_json`, [sessionId, puzzleId, next.revision, updatedAt, json, expectedRevision]);
    if (rows.length === 0) throw conflict();
    const saved: unknown = structuredClone(rows[0]!.progress_json);
    if (!validProgress(saved, puzzleId) || saved.revision !== next.revision) {
      throw new Error('Postgres returned invalid stored progress.');
    }
    return saved;
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.query('DELETE FROM public.ghost_signal_sessions WHERE id = $1', [sessionId]);
  }

  async consumeRateLimit(key: string, limit: number, windowSeconds: number, now: Date): Promise<boolean> {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new TypeError('Rate limit key must already be a SHA-256 hex hash.');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2147483647
      || !Number.isSafeInteger(windowSeconds) || windowSeconds < 1
      || !Number.isSafeInteger(windowSeconds * 1000)) {
      throw new TypeError('Rate limit and window must be positive bounded integers.');
    }
    const milliseconds = now.getTime();
    const windowMs = windowSeconds * 1000;
    const windowStart = Math.floor(milliseconds / windowMs) * windowMs;
    const expiresAt = new Date(windowStart + windowMs).toISOString();
    const rows = await this.query(`INSERT INTO public.ghost_signal_rate_limits AS bucket
        (key_hash, window_start, expires_at, count) VALUES ($1, $2, $3::timestamptz, 1)
      ON CONFLICT (key_hash, window_start) DO UPDATE SET count = bucket.count + 1
      WHERE bucket.count < $4 RETURNING count`, [key, windowStart, expiresAt, limit]);
    return rows.length === 1;
  }

  async cleanup(now: Date): Promise<{ sessions: number; rateLimits: number }> {
    const timestamp = now.toISOString();
    const results = await this.sql.transaction(tx => [
      tx.query(`WITH removed AS (DELETE FROM public.ghost_signal_sessions
        WHERE expires_at <= $1::timestamptz RETURNING 1) SELECT count(*)::integer AS count FROM removed`, [timestamp]),
      tx.query(`WITH removed AS (DELETE FROM public.ghost_signal_rate_limits
        WHERE expires_at <= $1::timestamptz RETURNING 1) SELECT count(*)::integer AS count FROM removed`, [timestamp]),
    ], { fetchOptions: { signal: AbortSignal.timeout(QUERY_TIMEOUT_MS) } });
    return { sessions: Number(results[0]![0]!.count), rateLimits: Number(results[1]![0]!.count) };
  }
}
