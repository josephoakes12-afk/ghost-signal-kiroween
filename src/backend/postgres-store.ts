// Provider-neutral Postgres session repository, hosted behind the private schema.
import { createHash, randomBytes } from 'node:crypto';
import type { ProgressRepository, SessionRecord } from './repository.js';
import { ApiError, type Progress } from './types.js';
import { validStoredProgress } from './stored-progress.js';
import { COMMUNITY_TABLES } from './community-store.js';
import { PostgresDatabase } from './postgres-database.js';

const TTL = 180 * 24 * 60 * 60 * 1000;
const conflict = () => new ApiError(409, 'REVISION_CONFLICT', 'Progress changed. Reload it before trying again.');
const revision = (value: number) => Number.isSafeInteger(value) && value >= 0;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export const PRIVATE_TABLES = [
  'ghost_signal_schema', 'ghost_signal_community_schema', 'ghost_signal_sessions', 'ghost_signal_progress',
  'ghost_signal_rate_limits', 'ghost_signal_players', 'ghost_signal_player_sessions',
  'ghost_signal_player_progress', 'ghost_signal_player_name_limits',
] as const;

export class PostgresProgressStore implements ProgressRepository {
  constructor(readonly database: Pick<PostgresDatabase,'query'|'transaction'|'withTransaction'>) {}

  /** Explicit setup only. All application tables remain outside exposed schemas. */
  async migrate(): Promise<void> {
    await this.database.withTransaction(async tx => {
      await tx.query('SELECT pg_advisory_xact_lock(1684238707,1)');
      // A pre-created owned schema needs no database-wide CREATE privilege.
      await tx.query(`DO $schema$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='ghost_signal') THEN
        CREATE SCHEMA ghost_signal; END IF; END $schema$`);
      // DDL uses the owned private namespace as its creation target. The
      // transaction-local change ends at COMMIT; runtime queries keep pg_catalog first.
      await tx.query('SET LOCAL search_path TO ghost_signal, pg_catalog, pg_temp');
      await tx.query('REVOKE ALL ON SCHEMA ghost_signal FROM PUBLIC');
      for (const role of ['anon', 'authenticated', 'service_role']) {
        await tx.query(`DO $role$ BEGIN IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='${role}') THEN
          REVOKE ALL ON SCHEMA ghost_signal FROM ${role}; END IF; END $role$`);
      }
      await tx.query(`CREATE TABLE IF NOT EXISTS ghost_signal.ghost_signal_schema (
        id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL CHECK(version>=0))`);
      await tx.query('INSERT INTO ghost_signal.ghost_signal_schema VALUES(1,0) ON CONFLICT(id) DO NOTHING');
      const version = Number((await tx.query('SELECT version FROM ghost_signal.ghost_signal_schema WHERE id=1'))[0]?.version);
      if (version !== 0 && version !== 1) throw new Error('Unsupported Postgres schema.');
      if (version === 0) {
        await tx.query(`CREATE TABLE ghost_signal.ghost_signal_sessions (
          id TEXT PRIMARY KEY CHECK(id~'^[a-f0-9]{64}$'),expires_at TIMESTAMPTZ NOT NULL)`);
        await tx.query('CREATE INDEX ghost_signal_sessions_expiry ON ghost_signal.ghost_signal_sessions(expires_at)');
        await tx.query(`CREATE TABLE ghost_signal.ghost_signal_progress (
          session_id TEXT NOT NULL REFERENCES ghost_signal.ghost_signal_sessions(id) ON DELETE CASCADE,
          puzzle_id TEXT NOT NULL,revision BIGINT NOT NULL CHECK(revision>0 AND revision<=9007199254740991),
          updated_at TIMESTAMPTZ NOT NULL,progress_json JSONB NOT NULL CHECK(jsonb_typeof(progress_json)='object'),
          PRIMARY KEY(session_id,puzzle_id),CHECK(progress_json->>'puzzleId'=puzzle_id),
          CHECK((progress_json->>'revision')::numeric=revision))`);
        await tx.query(`CREATE TABLE ghost_signal.ghost_signal_rate_limits (
          key_hash TEXT NOT NULL CHECK(key_hash~'^[a-f0-9]{64}$'),window_start BIGINT NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL,count INTEGER NOT NULL CHECK(count>0),PRIMARY KEY(key_hash,window_start))`);
        await tx.query('CREATE INDEX ghost_signal_rate_limits_expiry ON ghost_signal.ghost_signal_rate_limits(expires_at)');
        await tx.query('UPDATE ghost_signal.ghost_signal_schema SET version=1 WHERE id=1');
      }
      await tx.query(`CREATE TABLE IF NOT EXISTS ghost_signal_community_schema (
        id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL)`);
      await tx.query('INSERT INTO ghost_signal_community_schema VALUES(1,0) ON CONFLICT(id) DO NOTHING');
      const communityVersion = Number((await tx.query('SELECT version FROM ghost_signal_community_schema WHERE id=1'))[0]?.version);
      if (communityVersion !== 0 && communityVersion !== 1) throw new Error('Unsupported community schema.');
      for (const sql of COMMUNITY_TABLES) await tx.query(sql);
      await tx.query('UPDATE ghost_signal_community_schema SET version=1 WHERE id=1');
      for (const table of PRIVATE_TABLES) {
        await tx.query(`ALTER TABLE ghost_signal.${table} ENABLE ROW LEVEL SECURITY`);
        await tx.query(`REVOKE ALL ON ghost_signal.${table} FROM PUBLIC`);
        for (const role of ['anon', 'authenticated', 'service_role']) {
          await tx.query(`DO $role$ BEGIN IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='${role}') THEN
            REVOKE ALL ON ghost_signal.${table} FROM ${role}; END IF; END $role$`);
        }
      }
      // New tables created later by this owner receive no API role grants.
      await tx.query('ALTER DEFAULT PRIVILEGES IN SCHEMA ghost_signal REVOKE ALL ON TABLES FROM PUBLIC');
    });
  }

  async checkHealth(): Promise<void> {
    const rows = await this.database.query(`SELECT version,
      to_regclass('ghost_signal.ghost_signal_sessions') IS NOT NULL AS sessions_ready,
      to_regclass('ghost_signal.ghost_signal_progress') IS NOT NULL AS progress_ready,
      to_regclass('ghost_signal.ghost_signal_rate_limits') IS NOT NULL AS limits_ready
      FROM ghost_signal.ghost_signal_schema WHERE id=1`);
    if (Number(rows[0]?.version) !== 1 || !rows[0]?.sessions_ready || !rows[0]?.progress_ready || !rows[0]?.limits_ready)
      throw new Error('Postgres schema is not ready. Run the explicit migration.');
  }
  async createSession(now: Date): Promise<{ token: string; session: SessionRecord }> {
    const token = randomBytes(32).toString('base64url');
    const session = { id: hash(token), expiresAt: new Date(now.getTime() + TTL).toISOString() };
    await this.database.query('INSERT INTO ghost_signal.ghost_signal_sessions(id,expires_at) VALUES($1,$2::timestamptz)',[session.id,session.expiresAt]);
    return { token, session };
  }
  async findSession(token: string, now: Date): Promise<SessionRecord | null> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token) || Buffer.from(token,'base64url').toString('base64url') !== token) return null;
    const rows=await this.database.query('SELECT id,expires_at FROM ghost_signal.ghost_signal_sessions WHERE id=$1 AND expires_at>$2::timestamptz',[hash(token),now.toISOString()]);
    return rows[0]?{id:String(rows[0].id),expiresAt:new Date(rows[0].expires_at as string).toISOString()}:null;
  }
  async getProgress(id:string,date:string):Promise<Progress|null> {
    const rows=await this.database.query('SELECT revision::text AS revision,progress_json FROM ghost_signal.ghost_signal_progress WHERE session_id=$1 AND puzzle_id=$2',[id,date]);
    return rows[0]?this.progress(rows[0],date):null;
  }
  private progress(row:Record<string,unknown>,date:string):Progress {
    const p=structuredClone(row.progress_json);
    if(!validStoredProgress(p,date)||p.revision!==Number(row.revision))throw new Error('Invalid stored progress.');
    return p;
  }
  async listProgress(id:string):Promise<Progress[]> {
    const rows=await this.database.query('SELECT puzzle_id,revision::text AS revision,progress_json FROM ghost_signal.ghost_signal_progress WHERE session_id=$1',[id]);
    return rows.map(row=>this.progress(row,String(row.puzzle_id)));
  }
  async mutateProgress(id:string,date:string,expected:number,initial:Progress,now:Date,change:(current:Progress)=>Progress):Promise<Progress> {
    if(!revision(expected))throw new ApiError(400,'INVALID_REVISION','Revision must be a non-negative safe integer.');
    if(initial.puzzleId!==date||!revision(initial.revision))throw new ApiError(400,'INVALID_PROGRESS','Initial progress must match its puzzle.');
    const current=await this.getProgress(id,date)??structuredClone(initial);
    if(current.revision!==expected||expected===Number.MAX_SAFE_INTEGER)throw conflict();
    const next={...change(structuredClone(current)),puzzleId:date,revision:expected+1,updatedAt:now.toISOString()};
    if(!validStoredProgress(next,date))throw new Error('Invalid progress mutation.');
    const rows=await this.database.query(`INSERT INTO ghost_signal.ghost_signal_progress AS stored
      (session_id,puzzle_id,revision,updated_at,progress_json) VALUES($1,$2,$3,$4::timestamptz,$5::jsonb)
      ON CONFLICT(session_id,puzzle_id) DO UPDATE SET revision=excluded.revision,updated_at=excluded.updated_at,progress_json=excluded.progress_json
      WHERE stored.revision=$6 RETURNING revision::text AS revision,progress_json`,[id,date,next.revision,next.updatedAt,next,expected]);
    if(!rows[0])throw conflict();return this.progress(rows[0],date);
  }
  async deleteSession(id:string):Promise<void>{await this.database.query('DELETE FROM ghost_signal.ghost_signal_sessions WHERE id=$1',[id]);}
  async consumeRateLimit(key:string,limit:number,seconds:number,now:Date):Promise<boolean>{
    if(!/^[a-f0-9]{64}$/.test(key)||!Number.isSafeInteger(limit)||limit<1||limit>2147483647
      ||!Number.isSafeInteger(seconds)||seconds<1||!Number.isSafeInteger(seconds*1000))throw new TypeError('Invalid rate limit.');
    const window=seconds*1000,start=Math.floor(now.getTime()/window)*window;
    const rows=await this.database.query(`INSERT INTO ghost_signal.ghost_signal_rate_limits AS bucket
      (key_hash,window_start,expires_at,count) VALUES($1,$2,$3::timestamptz,1)
      ON CONFLICT(key_hash,window_start) DO UPDATE SET count=bucket.count+1 WHERE bucket.count<$4 RETURNING count`,
    [key,start,new Date(start+window).toISOString(),limit]);return rows.length===1;
  }
  async cleanup(now:Date):Promise<{sessions:number;rateLimits:number}>{
    const results=await this.database.transaction(['sessions','rate_limits'].map(table=>({
      sql:`WITH removed AS (DELETE FROM ghost_signal.ghost_signal_${table} WHERE expires_at<=$1::timestamptz RETURNING 1) SELECT count(*)::integer AS count FROM removed`,parameters:[now.toISOString()],
    })));
    return {sessions:Number(results[0][0]?.count),rateLimits:Number(results[1][0]?.count)};
  }
}
