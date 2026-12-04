// Shared Supavisor transaction-pool adapter. No schema initialization on connect.
import postgres from 'postgres';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { CommunityDatabase, Statement } from './community-store.js';

export const POSTGRES_SCHEMA = 'ghost_signal';
// Server-only constructor identity. Never log/export either digest; this binds
// an existing canonical pool to the exact URL/CA used by an optional proof pool.
const canonicalConfigurations=new WeakMap<object,{connection:Buffer;ca:Buffer}>();
function configurationDigest(purpose:string,value:string|undefined):Buffer{return createHash('sha256').update('ghost-signal:postgres-constructor:v1\0'+purpose+'\0').update(value===undefined?'absent':'present\0'+value).digest();}
export function assertPostgresDatabaseConfiguration(database:PostgresDatabase,connectionString:string,ca?:string):void{
  const existing=database&&canonicalConfigurations.get(database);
  if(!existing||typeof connectionString!=='string'||ca!==undefined&&typeof ca!=='string'
    ||!timingSafeEqual(existing.connection,configurationDigest('connection',connectionString))
    ||!timingSafeEqual(existing.ca,configurationDigest('ca',ca)))throw new TypeError('Canonical database and proof pool configuration must match.');
}
export interface PostgresSettings { ca?: string; maxConnections?: number }
export interface PostgresQuery {
  query(statement: string, parameters?: unknown[]): Promise<Record<string, unknown>[]>;
  /** Optional trusted driver savepoint on this SAME active transaction. */
  savepoint?<T>(work: (transaction: PostgresQuery) => Promise<T>): Promise<T>;
}
export interface TransactionSettings { readOnly?: boolean; isolation?: 'read committed' | 'repeatable read' | 'serializable' }
export function postgresTargetFingerprint(connectionString:string):string {
  let url:URL;
  try{url=new URL(connectionString);}catch{throw new TypeError('A Postgres connection URL is required.');}
  // Shared Supavisor hosts serve many projects; the role.project-ref username
  // is essential to distinguish them without including a password.
  return createHash('sha256').update(url.hostname+':'+(url.port||'5432')+url.pathname+'|'+url.username).digest('hex');
}

export function postgresOptions(connectionString: string, settings: PostgresSettings = {}) {
  let url: URL;
  try { url = new URL(connectionString); } catch { throw new TypeError('A Postgres connection URL is required.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username || !url.pathname.slice(1)
    || url.hash || url.search || (url.port && !['5432', '6543'].includes(url.port))) {
    throw new TypeError('Use a plain Postgres connection URL on port 5432 or 6543; TLS is configured explicitly.');
  }
  const maximum = settings.maxConnections ?? 1;
  if (!Number.isInteger(maximum) || maximum < 1 || maximum > 5) throw new TypeError('Postgres connection limit must be 1–5.');
  if (settings.ca !== undefined && !settings.ca.includes('-----BEGIN CERTIFICATE-----')) throw new TypeError('Invalid Postgres CA certificate.');
  return {
    max: maximum, prepare: false, max_pipeline: 1,
    connect_timeout: 10, query_timeout: 12, cancel_timeout: 3,
    idle_timeout: 20, max_lifetime: 300,
    ssl: { rejectUnauthorized: true, ...(settings.ca ? { ca: settings.ca } : {}) },
    connection: { application_name: 'ghost-signal' },
    onnotice: () => {},
  };
}

function transactionQuery(sql: postgres.TransactionSql): PostgresQuery {
  return {
    query: async (statement, parameters = []) => {
      const rows = await sql.unsafe(statement, parameters as never[], { prepare: false });
      return Array.from(rows, row => ({ ...row }));
    },
    savepoint<T>(work: (transaction: PostgresQuery) => Promise<T>): Promise<T> {
      if (typeof work !== 'function') throw new TypeError('A trusted savepoint callback is required.');
      // Driver scope matters: raw SAVEPOINT SQL cannot clear postgres-js's
      // outer uncaught-query flag after a rejected unique-constraint query.
      return sql.savepoint(inner => work(transactionQuery(inner))) as Promise<T>;
    },
  };
}

export class PostgresDatabase implements PostgresQuery {
  private readonly sql: ReturnType<typeof postgres>;
  constructor(connectionString: string, settings: PostgresSettings = {}) {
    const configured=postgresOptions(connectionString,settings);
    this.sql = postgres(connectionString, configured);
    // Bind the resolved data actually handed to postgres, not a second read of
    // a caller's possibly stateful settings property.
    canonicalConfigurations.set(this,{connection:configurationDigest('connection',connectionString),ca:configurationDigest('ca',configured.ssl.ca)});
  }
  async withTransaction<T>(work: (transaction: PostgresQuery) => Promise<T>, settings: TransactionSettings = {}): Promise<T> {
    const isolation = settings.isolation ?? 'read committed';
    if (!['read committed', 'repeatable read', 'serializable'].includes(isolation)) throw new TypeError('Invalid transaction isolation.');
    return this.sql.begin(`isolation level ${isolation}${settings.readOnly ? ' read only' : ''}`, async sql => {
      // Transaction-local settings are essential: Supavisor can change the
      // backend after COMMIT. One statement replaces four setup round trips for
      // every read/write; explicit pg_temp last still prevents shadowing.
      await sql.unsafe(`SELECT
        pg_catalog.set_config('search_path','pg_catalog, ghost_signal, pg_temp',true),
        pg_catalog.set_config('statement_timeout','10000ms',true),
        pg_catalog.set_config('lock_timeout','5000ms',true),
        pg_catalog.set_config('idle_in_transaction_session_timeout','15000ms',true)`);
      return work(transactionQuery(sql));
    }) as Promise<T>;
  }
  query(statement: string, parameters: unknown[] = []): Promise<Record<string, unknown>[]> {
    return this.withTransaction(tx => tx.query(statement, parameters));
  }
  async transaction(statements: readonly Statement[]): Promise<Record<string, unknown>[][]> {
    if (statements.length === 0) return [];
    return this.withTransaction(async tx => {
      const results: Record<string, unknown>[][] = [];
      // Await each query: transaction-pooling does not support pipelining.
      for (const statement of statements) results.push(await tx.query(statement.sql, statement.parameters));
      return results;
    });
  }
  async close(): Promise<void> { await this.sql.end({ timeout: 5 }); }
}

export class PostgresCommunityDatabase implements CommunityDatabase {
  readonly dialect = 'postgres' as const;
  constructor(readonly database: PostgresDatabase) {}
  query(statement: string, parameters?: unknown[]) { return this.database.query(statement, parameters); }
  transaction(statements: readonly Statement[]) { return this.database.transaction(statements); }
  withTransaction<T>(work: (database: CommunityDatabase) => Promise<T>): Promise<T> {
    return this.database.withTransaction(tx => work(communityTransaction(tx)));
  }
}

function communityTransaction(tx: PostgresQuery): CommunityDatabase {
  return { dialect:'postgres', query:(sql,parameters)=>tx.query(sql,parameters),
    transaction:async statements=>{ const results:Record<string,unknown>[][]=[];
      for(const statement of statements) results.push(await tx.query(statement.sql,statement.parameters));
      return results; },
    ...(tx.savepoint ? { savepoint: <T>(work:(database:CommunityDatabase)=>Promise<T>) => tx.savepoint!(inner=>work(communityTransaction(inner))) } : {}),
  };
}
