// Storage adapters for community tables. Schema changes are always explicit.
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { neon, type NeonQueryFunction } from '@neondatabase/serverless';
import type { CommunityDatabase, Statement } from './community-store.js';

const QUERY_TIMEOUT_MS = 10_000;
const TRANSACTION_TIMEOUT_MS = 30_000;

export class NeonCommunityDatabase implements CommunityDatabase {
  readonly dialect = 'postgres' as const;
  private readonly sql: NeonQueryFunction<false, false>;

  constructor(connectionString: string) {
    let url: URL;
    try { url = new URL(connectionString); }
    catch { throw new TypeError('A Postgres connection URL is required.'); }
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) {
      throw new TypeError('A Postgres connection URL is required.');
    }
    this.sql = neon(connectionString);
  }

  async query(statement: string, parameters: unknown[] = []): Promise<Record<string, unknown>[]> {
    return this.sql.query(statement, parameters, {
      fetchOptions: { signal: AbortSignal.timeout(QUERY_TIMEOUT_MS) },
    });
  }

  async transaction(statements: readonly Statement[]): Promise<Record<string, unknown>[][]> {
    if (statements.length === 0) return [];
    // neon's HTTP batch is one database transaction, including advisory locks.
    // Do not await individual queries before giving the batch to the driver.
    return this.sql.transaction(tx => statements.map(statement => (
      tx.query(statement.sql, statement.parameters ?? [])
    )), { fetchOptions: { signal: AbortSignal.timeout(TRANSACTION_TIMEOUT_MS) } });
  }
}

function isInside(directory: string, file: string): boolean {
  const path = relative(directory, file);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

function sqliteValue(value: unknown): SQLInputValue {
  if (value === null || typeof value === 'string' || typeof value === 'bigint' || value instanceof Uint8Array
    || (typeof value === 'number' && Number.isFinite(value))) return value;
  throw new TypeError('Unsupported database parameter.');
}

export class SQLiteCommunityDatabase implements CommunityDatabase {
  readonly dialect = 'sqlite' as const;
  private readonly database: DatabaseSync;
  private readonly ownsConnection: boolean;
  private closed = false;

  constructor(pathOrDatabase: string | DatabaseSync) {
    this.ownsConnection = typeof pathOrDatabase === 'string';
    if (typeof pathOrDatabase === 'string') {
      if (pathOrDatabase.trim() === '') throw new TypeError('Database path must not be empty.');
      let path = pathOrDatabase;
      if (path !== ':memory:') {
        path = resolve(path);
        if ([resolve('web/public'), resolve('web/dist')].some(root => isInside(root, path))) {
          throw new Error('Database must be outside the public/static directories.');
        }
        mkdirSync(dirname(path), { recursive: true });
      }
      this.database = new DatabaseSync(path);
    } else {
      this.database = pathOrDatabase;
    }
    try {
      this.database.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      if (this.ownsConnection) this.database.exec('PRAGMA journal_mode = WAL;');
    } catch (error) {
      if (this.ownsConnection) this.database.close();
      throw error;
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Community database is closed.');
  }

  query(sql: string, parameters: unknown[] = []): Record<string, unknown>[] {
    this.assertOpen();
    const statement = this.database.prepare(sql);
    // SQLite understands PostgreSQL's numbered placeholders as named bindings.
    // Binding by name preserves repeated/out-of-order references, and leaves
    // placeholder-like content inside string literals or comments untouched.
    const bindings: Record<string, SQLInputValue> = {};
    parameters.forEach((value, index) => { bindings[`$${index + 1}`] = sqliteValue(value); });
    const rows = statement.all(bindings);
    return rows.map(row => ({ ...row }));
  }

  transaction(statements: readonly Statement[]): Record<string, unknown>[][] {
    this.assertOpen();
    if (statements.length === 0) return [];
    // BEGIN happens outside the catch: a failed nested BEGIN must not roll back
    // a transaction owned by a caller using the supplied DatabaseSync instance.
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map(statement => this.query(statement.sql, statement.parameters ?? []));
      this.database.exec('COMMIT');
      return results;
    } catch (error) {
      try { this.database.exec('ROLLBACK'); } catch { /* Preserve the original error. */ }
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsConnection) this.database.close();
  }
}
