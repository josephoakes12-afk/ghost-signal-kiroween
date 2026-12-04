// SQLite persistence implemented by Integration Assistant; no browser or in-memory fallback state.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { ApiError, type Progress } from './types.js';

const SCHEMA_VERSION = 1;
const SESSION_TTL_MS = 180 * 24 * 60 * 60 * 1000;

interface Session {
  id: string;
  expiresAt: string;
}

function isInside(directory: string, file: string): boolean {
  const path = relative(directory, file);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function isSessionToken(token: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  const bytes = Buffer.from(token, 'base64url');
  return bytes.length === 32 && bytes.toString('base64url') === token;
}

function isRevision(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export class ProgressStore {
  private readonly database: DatabaseSync;
  private readonly insertSession: StatementSync;
  private readonly selectSession: StatementSync;
  private readonly selectProgress: StatementSync;
  private readonly upsertProgress: StatementSync;
  private closed = false;

  constructor(path: string) {
    if (path.trim() === '') throw new TypeError('Database path must not be empty.');
    let databasePath = path;
    if (path !== ':memory:') {
      databasePath = resolve(path);
      // Keep persistence outside both source assets and the served build tree.
      if ([resolve('web/public'), resolve('web/dist')].some(root => isInside(root, databasePath))) {
        throw new Error('Database must be outside the public/static directories.');
      }
      mkdirSync(dirname(databasePath), { recursive: true });
    }

    const database = new DatabaseSync(databasePath);
    this.database = database;
    try {
      database.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      this.migrate();
      database.exec('PRAGMA journal_mode = WAL;');
      this.insertSession = database.prepare('INSERT INTO sessions (id, expires_at) VALUES (?, ?)');
      this.selectSession = database.prepare(
        'SELECT id, expires_at FROM sessions WHERE id = ? AND expires_at > ?',
      );
      this.selectProgress = database.prepare(
        'SELECT progress_json FROM progress WHERE session_id = ? AND puzzle_id = ?',
      );
      this.upsertProgress = database.prepare(`
        INSERT INTO progress (session_id, puzzle_id, revision, updated_at, progress_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (session_id, puzzle_id) DO UPDATE SET
          revision = excluded.revision,
          updated_at = excluded.updated_at,
          progress_json = excluded.progress_json
      `);
    } catch (error) {
      try { database.close(); } catch { /* Preserve the original initialization error. */ }
      throw error;
    }
  }

  private migrate(): void {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const row = this.database.prepare('PRAGMA user_version').get();
      const version = Number(row?.user_version);
      if (version !== 0 && version !== SCHEMA_VERSION) {
        throw new Error(`Unsupported database schema version ${version}; supported version is ${SCHEMA_VERSION}.`);
      }
      if (version === 0) {
        this.database.exec(`
          CREATE TABLE sessions (
            id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 64),
            expires_at TEXT NOT NULL
          ) STRICT;
          CREATE TABLE progress (
            session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            puzzle_id TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK (revision > 0),
            updated_at TEXT NOT NULL,
            progress_json TEXT NOT NULL CHECK (json_valid(progress_json)),
            PRIMARY KEY (session_id, puzzle_id)
          ) STRICT;
          PRAGMA user_version = 1;
        `);
      }
      this.database.exec('COMMIT');
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('ProgressStore is closed.');
  }

  private rollback(): void {
    try { this.database.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back. */ }
  }

  /** Borrow the initialized local connection; this store retains close ownership. */
  getSqliteConnection(): DatabaseSync {
    this.assertOpen();
    return this.database;
  }

  close(): void {
    if (this.closed) return;
    this.database.close();
    this.closed = true;
  }

  createSession(now: Date): { token: string; session: Session } {
    this.assertOpen();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
    const token = randomBytes(32).toString('base64url');
    const session = { id: tokenHash(token), expiresAt };
    this.insertSession.run(session.id, session.expiresAt);
    return { token, session };
  }

  findSession(token: string, now: Date): Session | null {
    this.assertOpen();
    if (!isSessionToken(token)) return null;
    const row = this.selectSession.get(tokenHash(token), now.toISOString());
    return row ? { id: String(row.id), expiresAt: String(row.expires_at) } : null;
  }

  getProgress(sessionId: string, puzzleId: string): Progress | null {
    this.assertOpen();
    const row = this.selectProgress.get(sessionId, puzzleId);
    if (!row) return null;
    // JSON parsing supplies a fresh object, including both nested mapping objects.
    const progress = JSON.parse(String(row.progress_json)) as Progress;
    if (progress.puzzleId !== puzzleId || !isRevision(progress.revision)) {
      throw new Error('Stored progress has invalid identity or revision.');
    }
    return progress;
  }

  deleteSession(sessionId: string): void {
    this.assertOpen();
    // The existing FK deletes only this session's progress rows as well.
    this.database.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
  }

  listProgress(sessionId: string): Progress[] {
    this.assertOpen();
    return this.database.prepare('SELECT progress_json FROM progress WHERE session_id=?').all(sessionId)
      .map(row => JSON.parse(String(row.progress_json)) as Progress);
  }

  cleanup(now: Date): { sessions: number; rateLimits: number } {
    this.assertOpen();
    const removed = this.database.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now.toISOString());
    return { sessions: Number(removed.changes), rateLimits: 0 };
  }

  mutateProgress(
    sessionId: string,
    puzzleId: string,
    expectedRevision: number,
    initial: Progress,
    now: Date,
    change: (current: Progress) => Progress,
  ): Progress {
    this.assertOpen();
    if (!isRevision(expectedRevision)) {
      throw new ApiError(400, 'INVALID_REVISION', 'Revision must be a non-negative safe integer.');
    }
    if (initial.puzzleId !== puzzleId || !isRevision(initial.revision)) {
      throw new ApiError(400, 'INVALID_PROGRESS', 'Initial progress must match the puzzle and have a valid revision.');
    }
    const updatedAt = now.toISOString();

    this.database.exec('BEGIN IMMEDIATE');
    try {
      const current = this.getProgress(sessionId, puzzleId) ?? structuredClone(initial);
      if (expectedRevision !== current.revision || current.revision === Number.MAX_SAFE_INTEGER) {
        throw new ApiError(409, 'REVISION_CONFLICT', 'Progress changed. Reload it before trying again.');
      }

      const revision = current.revision + 1;
      const changed = change(structuredClone(current));
      const next: Progress = { ...changed, puzzleId, revision, updatedAt };
      const json = JSON.stringify(next);
      this.upsertProgress.run(sessionId, puzzleId, revision, updatedAt, json);
      this.database.exec('COMMIT');
      // Neither a callback-held object nor the initial default is retained or returned.
      return JSON.parse(json) as Progress;
    } catch (error) {
      this.rollback();
      throw error;
    }
  }
}
