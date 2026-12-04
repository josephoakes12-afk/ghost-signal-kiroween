// Player-owned attempts and public profiles. Anonymous browser tokens remain
// in the existing session store; no authentication secret or email is stored here.
import { randomUUID } from 'node:crypto';
import type { ProgressRepository, Awaitable } from './repository.js';
import { ApiError, type Progress } from './types.js';
import { validStoredProgress } from './stored-progress.js';
import { validateStationName, type CommunityAttempt, type LeaderboardCandidate, type PublicLeaderboardEntry } from './community.js';
import { confirmedRankingSolve, confirmedRankingSql, importedRankingSql } from './ranking-policy.js';

export interface CommunityPlayer {
  id: string; accountId: string | null; displayName: string | null;
  createdAt: string; legacySessionId: string | null; mergedInto: string | null;
}
export interface Statement { sql: string; parameters?: unknown[] }
export interface CommunityDatabase {
  dialect: 'postgres' | 'sqlite';
  query(sql: string, parameters?: unknown[]): Awaitable<Record<string, unknown>[]>;
  transaction(statements: readonly Statement[]): Awaitable<Record<string, unknown>[][]>;
  withTransaction?<T>(work: (database: CommunityDatabase) => Promise<T>): Promise<T>;
  /** Trusted driver savepoint on the current transaction, never a new pool. */
  savepoint?<T>(work: (database: CommunityDatabase) => Promise<T>): Promise<T>;
}
export type RankingReason = 'member_at_start' | 'guest_start' | 'legacy' | 'not_started' | 'timing_unverified';
const MAX_RESULT_PEERS = 4;
interface ResultPeer {
  displayName: string; elapsedSeconds: number; mistakes: number; hintUsed: boolean; imported?: true;
}
export interface PrivatePuzzleResult {
  status: 'not_started' | 'in_progress' | 'solved' | 'failed';
  elapsedSeconds: number; mistakes: number; hintUsed: boolean;
  ranking: { eligible: boolean; reason: RankingReason; published: boolean; imported?: true };
  comparison: null | {
    population: number; better: number; tied: number; worse: number;
    percentile: number | null; placement: number | null; cohort: 'ranked_accounts';
    peers?: ResultPeer[];
    distribution: { mistakes: number; population: number; bins: { fromSeconds: number; toSeconds: number; count: number }[] };
  };
}
export const COMMUNITY_TABLES = [
  `CREATE TABLE IF NOT EXISTS ghost_signal_players (
    id TEXT PRIMARY KEY, account_id TEXT UNIQUE, display_name TEXT, name_key TEXT UNIQUE,
    created_at TEXT NOT NULL, name_updated_at TEXT, legacy_session_id TEXT,
    merged_into TEXT REFERENCES ghost_signal_players(id),
    CHECK ((display_name IS NULL) = (name_key IS NULL)))`,
  `CREATE INDEX IF NOT EXISTS ghost_signal_players_merged_into ON ghost_signal_players(merged_into)`,
  `CREATE TABLE IF NOT EXISTS ghost_signal_player_sessions (
    session_id TEXT PRIMARY KEY, player_id TEXT NOT NULL REFERENCES ghost_signal_players(id) ON DELETE CASCADE)`,
  `CREATE INDEX IF NOT EXISTS ghost_signal_player_sessions_player ON ghost_signal_player_sessions(player_id)`,
  `CREATE TABLE IF NOT EXISTS ghost_signal_player_name_limits (
    player_id TEXT NOT NULL REFERENCES ghost_signal_players(id) ON DELETE CASCADE,
    day TEXT NOT NULL, attempts INTEGER NOT NULL CHECK(attempts>0), PRIMARY KEY(player_id,day))`,
  `CREATE TABLE IF NOT EXISTS ghost_signal_player_progress (
    player_id TEXT NOT NULL REFERENCES ghost_signal_players(id) ON DELETE CASCADE,
    puzzle_id TEXT NOT NULL, revision BIGINT NOT NULL CHECK (revision > 0), updated_at TEXT NOT NULL,
    first_started_at TEXT NOT NULL, progress_json TEXT NOT NULL,
    solved_at TEXT, failed_at TEXT, hint_used INTEGER NOT NULL, mistakes INTEGER NOT NULL,
    elapsed_seconds INTEGER NOT NULL, ranking_eligible INTEGER NOT NULL,
    PRIMARY KEY(player_id, puzzle_id))`,
  `CREATE INDEX IF NOT EXISTS ghost_signal_player_progress_rank ON ghost_signal_player_progress
    (puzzle_id, ranking_eligible, mistakes, elapsed_seconds)`,
];

function player(row: Record<string, unknown>): CommunityPlayer {
  return { id: String(row.id), accountId: row.account_id == null ? null : String(row.account_id),
    displayName: row.display_name == null ? null : String(row.display_name), createdAt: String(row.created_at),
    legacySessionId: row.legacy_session_id == null ? null : String(row.legacy_session_id),
    mergedInto: row.merged_into == null ? null : String(row.merged_into) };
}
function columns(p: Progress): unknown[] {
  return [p.solvedAt, p.automatic?.failedAt ?? null, p.hintUsed ? 1 : 0, p.automatic?.mistakes ?? 0,
    p.elapsedSeconds, p.timing?.eligible === true && p.competition?.eligible === true ? 1 : 0];
}
function stored(row: Record<string, unknown>, date: string): Progress {
  const p: unknown = JSON.parse(String(row.progress_json));
  if (!validStoredProgress(p, date) || p.revision !== Number(row.revision)) throw new Error('Invalid player progress.');
  return p;
}

export class CommunityStore {
  constructor(readonly db: CommunityDatabase, private readonly requireSupabaseAccount = false) {}
  async migrate(): Promise<void> {
    await this.db.transaction([
      {sql:'CREATE TABLE IF NOT EXISTS ghost_signal_community_schema (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL)'},
      {sql:'INSERT INTO ghost_signal_community_schema(id,version) VALUES(1,0) ON CONFLICT(id) DO NOTHING'},
    ]);
    const version=Number((await this.db.query('SELECT version FROM ghost_signal_community_schema WHERE id=1'))[0]?.version);
    if (version!==0 && version!==1) throw new Error('Unsupported community schema.');
    await this.db.transaction([...COMMUNITY_TABLES.map(sql=>({sql})),{sql:'UPDATE ghost_signal_community_schema SET version=1 WHERE id=1 AND version=0'}]);
  }
  async checkHealth(): Promise<void> {
    if (Number((await this.db.query('SELECT version FROM ghost_signal_community_schema WHERE id=1'))[0]?.version)!==1) throw new Error('Community migration is required.');
    await this.db.query('SELECT id FROM ghost_signal_players LIMIT 0');
    await this.db.query('SELECT player_id FROM ghost_signal_player_progress LIMIT 0');
    await this.db.query('SELECT session_id FROM ghost_signal_player_sessions LIMIT 0');
    await this.db.query('SELECT player_id FROM ghost_signal_player_name_limits LIMIT 0');
  }
  async getPlayer(id: string): Promise<CommunityPlayer | null> {
    const rows = await this.db.query('SELECT * FROM ghost_signal_players WHERE id = $1', [id]);
    return rows[0] ? player(rows[0]) : null;
  }
  private async accountPlayer(accountId:string):Promise<CommunityPlayer> {
    const rows=await this.db.query('SELECT * FROM ghost_signal_players WHERE account_id=$1',[accountId]);
    if (!rows[0]) throw new Error('Account player was not found.');
    return player(rows[0]);
  }
  async playerForSession(sessionId: string): Promise<CommunityPlayer | null> {
    const rows = await this.db.query(`SELECT p.* FROM ghost_signal_players p
      JOIN ghost_signal_player_sessions s ON s.player_id = p.id WHERE s.session_id = $1`, [sessionId]);
    return rows[0] ? player(rows[0]) : null;
  }
  async ensureGuest(sessionId: string, now: Date): Promise<CommunityPlayer> {
    if (this.requireSupabaseAccount) {
      if (!this.db.withTransaction) throw new Error('Transactional account storage is required.');
      return this.db.withTransaction(async database => {
        if (!(await database.query('SELECT id FROM ghost_signal_sessions WHERE id=$1 AND expires_at>$2::timestamptz FOR KEY SHARE',[sessionId,now.toISOString()])).length) {
          throw new ApiError(401,'SESSION_REQUIRED','Start a new player session first.');
        }
        return new CommunityStore(database).ensureGuest(sessionId,now);
      });
    }
    const existing = await this.playerForSession(sessionId); if (existing) return existing;
    const id = randomUUID();
    await this.db.transaction([
      { sql: 'INSERT INTO ghost_signal_players (id, created_at, legacy_session_id) VALUES ($1,$2,$3)', parameters: [id, now.toISOString(), sessionId] },
      { sql: `INSERT INTO ghost_signal_player_sessions (session_id, player_id) VALUES ($1,$2)
          ON CONFLICT(session_id) DO NOTHING`, parameters: [sessionId, id] },
      { sql: `DELETE FROM ghost_signal_players WHERE id = $1 AND NOT EXISTS
          (SELECT 1 FROM ghost_signal_player_sessions WHERE player_id = $1)`, parameters: [id] },
    ]);
    return (await this.playerForSession(sessionId))!;
  }
  async setName(id: string, input: unknown, now: Date): Promise<CommunityPlayer> {
    const { displayName, nameKey } = validateStationName(input);
    const current = await this.getPlayer(id); if (!current || current.mergedInto) throw new ApiError(404, 'PLAYER_NOT_FOUND', 'Player not found.');
    try {
      const rows = await this.db.query(`UPDATE ghost_signal_players SET display_name=$2, name_key=$3, name_updated_at=$4
        WHERE id=$1 AND merged_into IS NULL RETURNING *`, [id, displayName, nameKey, now.toISOString()]);
      if (!rows[0]) throw new ApiError(409, 'PLAYER_CHANGED', 'Your player changed. Reload your profile.');
      return player(rows[0]);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === '23505' || (error as {errcode?:number}).errcode===2067 || String(error).includes('UNIQUE constraint')) {
        throw new ApiError(409, 'NAME_UNAVAILABLE', 'That station name is already in use.');
      }
      throw error;
    }
  }
  async consumeNameChange(id: string, now: Date): Promise<boolean> {
    const rows = await this.db.query(`INSERT INTO ghost_signal_player_name_limits AS limits (player_id,day,attempts)
      VALUES($1,$2,1) ON CONFLICT(player_id,day) DO UPDATE SET attempts=limits.attempts+1
      WHERE limits.attempts<10 RETURNING attempts`, [id, now.toISOString().slice(0, 10)]);
    return rows.length === 1;
  }
  async importLegacy(id: string, progress: readonly Progress[]): Promise<void> {
    if (!progress.length) return;
    await this.db.transaction(progress.map(p => {
      if (!validStoredProgress(p, p.puzzleId) || p.revision < 1) throw new Error('Invalid legacy progress.');
      const started = p.timing?.startedAt ?? p.updatedAt!;
      return { sql: `INSERT INTO ghost_signal_player_progress
        (player_id,puzzle_id,revision,updated_at,first_started_at,progress_json,solved_at,failed_at,hint_used,mistakes,elapsed_seconds,ranking_eligible)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(player_id,puzzle_id) DO NOTHING`,
        parameters: [id,p.puzzleId,p.revision,p.updatedAt,started,JSON.stringify(p),...columns(p)] };
    }));
  }
  async finishLegacyImport(id: string, sessionId: string): Promise<void> {
    // Canonical import committed first. Remove its old duplicate before dropping
    // the source marker, so a later sign-out cannot orphan personal history.
    const source = this.db.dialect === 'postgres' ? 'ghost_signal_progress' : 'progress';
    const exists = this.db.dialect === 'postgres' || (await this.db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='progress'")).length > 0;
    await this.db.transaction([
      ...(exists ? [{sql:`DELETE FROM ${source} WHERE session_id=$2 AND EXISTS
        (SELECT 1 FROM ghost_signal_players WHERE id=$1 AND legacy_session_id=$2 AND merged_into IS NULL)`,parameters:[id,sessionId]}] : []),
      {sql:`UPDATE ghost_signal_players SET legacy_session_id=NULL
        WHERE id=$1 AND legacy_session_id=$2 AND merged_into IS NULL`,parameters:[id,sessionId]},
    ]);
  }
  async getProgress(id: string, date: string): Promise<Progress | null> {
    const rows = await this.db.query('SELECT revision,progress_json FROM ghost_signal_player_progress WHERE player_id=$1 AND puzzle_id=$2', [id,date]);
    return rows[0] ? stored(rows[0], date) : null;
  }
  async mutateProgress(id: string, date: string, revision: number, initial: Progress, now: Date,
    change: (current: Progress) => Progress): Promise<Progress> {
    const p = await this.getPlayer(id); if (!p || p.mergedInto) throw new ApiError(409, 'PLAYER_CHANGED', 'Your player changed. Reload the puzzle.');
    const current = await this.getProgress(id,date) ?? structuredClone(initial);
    if (!Number.isSafeInteger(revision) || revision < 0) throw new ApiError(400, 'INVALID_REVISION', 'Invalid revision.');
    if (current.revision !== revision || revision === Number.MAX_SAFE_INTEGER) throw new ApiError(409, 'REVISION_CONFLICT', 'Progress changed. Reload it before trying again.');
    const competition = current.competition ?? {
      version: 1 as const, eligible: current.revision === 0 && p.accountId !== null,
      startedAs: current.revision > 0 ? 'legacy' as const : p.accountId === null ? 'guest' as const : 'member' as const,
      startedAt: new Date(current.timing?.startedAt ?? current.updatedAt ?? now.toISOString()).toISOString(),
    };
    const next = { ...change(structuredClone(current)), puzzleId: date, revision: revision+1,
      updatedAt: now.toISOString(), competition: structuredClone(competition) };
    if (!validStoredProgress(next,date)) throw new Error('Invalid progress mutation.');
    const statements: Statement[] = [];
    if (this.db.dialect === 'postgres') statements.push({ sql: 'SELECT pg_advisory_xact_lock(hashtextextended($1,0))', parameters: ['gs-player:'+id] });
    statements.push({ sql: `INSERT INTO ghost_signal_player_progress AS stored
      (player_id,puzzle_id,revision,updated_at,first_started_at,progress_json,solved_at,failed_at,hint_used,mistakes,elapsed_seconds,ranking_eligible)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12 WHERE EXISTS
        (SELECT 1 FROM ghost_signal_players WHERE id=$1 AND merged_into IS NULL)
      ON CONFLICT(player_id,puzzle_id) DO UPDATE SET revision=excluded.revision,updated_at=excluded.updated_at,
        progress_json=excluded.progress_json,solved_at=excluded.solved_at,failed_at=excluded.failed_at,
        hint_used=excluded.hint_used,mistakes=excluded.mistakes,elapsed_seconds=excluded.elapsed_seconds,
        ranking_eligible=excluded.ranking_eligible WHERE stored.revision=$13 RETURNING revision,progress_json`,
      parameters: [id,date,next.revision,next.updatedAt,next.timing?.startedAt ?? next.updatedAt,JSON.stringify(next),...columns(next),revision] });
    const results = await this.db.transaction(statements), rows = results.at(-1)!;
    if (!rows[0]) throw new ApiError(409,'REVISION_CONFLICT','Progress changed. Reload it before trying again.');
    return stored(rows[0],date);
  }
  async attempts(id: string): Promise<CommunityAttempt[]> {
    const rows=await this.db.query(`SELECT puzzle_id,solved_at,failed_at,hint_used,mistakes FROM ghost_signal_player_progress WHERE player_id=$1`,[id]);
    return rows.map(r=>({puzzleId:String(r.puzzle_id),solvedAt:r.solved_at==null?null:String(r.solved_at),failedAt:r.failed_at==null?null:String(r.failed_at),hintUsed:Number(r.hint_used)===1,mistakes:Number(r.mistakes)}));
  }
  async leaderboard(date: string, mode:'accuracy'|'fastest'='accuracy'): Promise<LeaderboardCandidate[]> {
    const rows=await this.db.query(`SELECT p.id,p.display_name,a.puzzle_id,a.solved_at,a.mistakes,a.elapsed_seconds,a.hint_used,
        ${importedRankingSql(this.db.dialect)} AS imported
      FROM ghost_signal_player_progress a JOIN ghost_signal_players p ON p.id=a.player_id
      WHERE a.puzzle_id=$1 AND ${confirmedRankingSql(this.db.dialect)}
        AND p.display_name IS NOT NULL AND p.account_id IS NOT NULL AND p.merged_into IS NULL
      ORDER BY ${mode==='fastest'?'a.elapsed_seconds,a.mistakes':'a.mistakes,a.elapsed_seconds'},a.solved_at,p.id LIMIT 500`,[date]);
    return rows.map(r=>({playerId:String(r.id),displayName:String(r.display_name),puzzleId:String(r.puzzle_id),solvedAt:String(r.solved_at),mistakes:Number(r.mistakes),elapsedSeconds:Number(r.elapsed_seconds),hintUsed:Number(r.hint_used)===1,
      ...(Number(r.imported)===1?{imported:true as const}:{})}));
  }
  async leaderboardSnapshot(date: string, mode: 'accuracy' | 'fastest' = 'accuracy', viewerId: string | null = null)
    : Promise<{ entries: PublicLeaderboardEntry[]; yourEntry: PublicLeaderboardEntry | null; totalEntries: number }> {
    const performance = mode === 'fastest' ? 'a.elapsed_seconds,a.mistakes' : 'a.mistakes,a.elapsed_seconds';
    // Rank all eligible players in the database, returning only the visible
    // hundred plus this player. A player's true rank is not capped at 500.
    const rows = await this.db.query(`WITH ranked AS (
      SELECT p.id,p.display_name,a.puzzle_id,a.solved_at,a.mistakes,a.elapsed_seconds,a.hint_used,
        ${importedRankingSql(this.db.dialect)} AS imported,
        DENSE_RANK() OVER (ORDER BY ${performance}) AS placement,
        ROW_NUMBER() OVER (ORDER BY ${performance},a.solved_at,p.id) AS position,
        COUNT(*) OVER () AS total_entries
      FROM ghost_signal_player_progress a JOIN ghost_signal_players p ON p.id=a.player_id
      WHERE a.puzzle_id=$1 AND ${confirmedRankingSql(this.db.dialect)}
        AND p.display_name IS NOT NULL AND p.account_id IS NOT NULL AND p.merged_into IS NULL
        )
      SELECT * FROM ranked WHERE position<=100 OR id=$2 ORDER BY position`, [date, viewerId]);
    const entry = (row: Record<string, unknown>): PublicLeaderboardEntry => ({
      rank: Number(row.placement), displayName: String(row.display_name), puzzleId: String(row.puzzle_id),
      mistakes: Number(row.mistakes), elapsedSeconds: Number(row.elapsed_seconds),
      hintUsed: Number(row.hint_used) === 1, solvedAt: String(row.solved_at),
      ...(Number(row.imported)===1?{imported:true as const}:{}),
    });
    const own = rows.find(row => row.id === viewerId);
    return { entries: rows.filter(row => Number(row.position) <= 100).map(entry), yourEntry: own ? entry(own) : null,
      totalEntries: rows[0] ? Number(rows[0].total_entries) : 0 };
  }
  async puzzleResult(id: string, date: string, mode: 'accuracy' | 'fastest' = 'accuracy', includePeers = false): Promise<PrivatePuzzleResult> {
    const owner = await this.getPlayer(id);
    if (!owner || owner.mergedInto) throw new ApiError(409, 'PLAYER_CHANGED', 'Your player changed. Reload the puzzle.');
    const progress = await this.getProgress(id, date);
    if (!progress) return { status: 'not_started', elapsedSeconds: 0, mistakes: 0, hintUsed: false,
      ranking: { eligible: false, reason: 'not_started', published: false }, comparison: null };
    const eligible = owner.accountId !== null;
    const reason: RankingReason = !progress.competition || progress.competition.startedAs === 'legacy' ? 'legacy'
      : progress.competition.startedAs === 'guest' ? 'guest_start'
      : progress.timing?.eligible === true ? 'member_at_start' : 'timing_unverified';
    const status = progress.automatic?.failedAt ? 'failed' : progress.status;
    const result: PrivatePuzzleResult = { status, elapsedSeconds: progress.elapsedSeconds,
      mistakes: progress.automatic?.mistakes ?? 0, hintUsed: progress.hintUsed,
      ranking: { eligible, reason, published: eligible && confirmedRankingSolve(progress,date) && owner.displayName !== null,
        ...(confirmedRankingSolve(progress,date)&&progress.timing?.eligible!==true?{imported:true as const}:{}) }, comparison: null };
    // Claimed historical server solves use their saved time, visibly marked as
    // imported. Unclaimed unverified clocks never become a ranked publication.
    if (!confirmedRankingSolve(progress,date) || (progress.timing?.eligible !== true && !eligible)) return result;
    const better = mode === 'fastest'
      ? '(elapsed_seconds<$4 OR (elapsed_seconds=$4 AND mistakes<$3))'
      : '(mistakes<$3 OR (mistakes=$3 AND elapsed_seconds<$4))';
    const worse = mode === 'fastest'
      ? '(elapsed_seconds>$4 OR (elapsed_seconds=$4 AND mistakes>$3))'
      : '(mistakes>$3 OR (mistakes=$3 AND elapsed_seconds>$4))';
    // The optional browser comparison uses the same snapshot and public eligible
    // cohort as the statistics. Return at most four peer rows alongside the bins.
    const peerKey = includePeers ? ',a.player_id' : '';
    const observations = includePeers ? `(
      SELECT bin,frequency,NULL AS display_name,NULL AS mistakes,NULL AS elapsed_seconds,NULL AS hint_used,NULL AS imported FROM histogram
      UNION ALL
      SELECT NULL,NULL,p.display_name,c.mistakes,c.elapsed_seconds,a.hint_used,${importedRankingSql(this.db.dialect)}
      FROM cohort c JOIN ghost_signal_players p ON p.id=c.player_id
      JOIN ghost_signal_player_progress a ON a.player_id=c.player_id AND a.puzzle_id=$1
      WHERE (SELECT population FROM summary) <= ${MAX_RESULT_PEERS}
    )` : 'histogram';
    const rows = await this.db.query(`WITH cohort AS (
      SELECT a.mistakes,a.elapsed_seconds${peerKey} FROM ghost_signal_player_progress a
      JOIN ghost_signal_players p ON p.id=a.player_id
      WHERE a.puzzle_id=$1 AND p.id<>$2 AND ${confirmedRankingSql(this.db.dialect)}
        AND p.display_name IS NOT NULL AND p.account_id IS NOT NULL AND p.merged_into IS NULL
        ), summary AS (
      SELECT COUNT(*) AS population,
        COALESCE(SUM(CASE WHEN ${better} THEN 1 ELSE 0 END),0) AS better,
        COALESCE(SUM(CASE WHEN mistakes=$3 AND elapsed_seconds=$4 THEN 1 ELSE 0 END),0) AS tied,
        COALESCE(SUM(CASE WHEN ${worse} THEN 1 ELSE 0 END),0) AS worse,
        (SELECT COUNT(*) FROM (SELECT mistakes,elapsed_seconds FROM cohort WHERE ${better}
          GROUP BY mistakes,elapsed_seconds) AS performances) AS distinct_better
      FROM cohort), bounds AS (
      SELECT COUNT(*) AS tier_population,MIN(elapsed_seconds) AS lower_seconds,MAX(elapsed_seconds) AS upper_seconds,
        CASE WHEN COUNT(*)=0 THEN 1 ELSE (MAX(elapsed_seconds)-MIN(elapsed_seconds)+10)/10 END AS bin_width
      FROM cohort WHERE mistakes=$3), histogram AS (
      SELECT (elapsed_seconds-lower_seconds)/bin_width AS bin,COUNT(*) AS frequency
      FROM cohort CROSS JOIN bounds WHERE mistakes=$3
      GROUP BY (elapsed_seconds-lower_seconds)/bin_width)
      SELECT summary.*,bounds.*,observations.* FROM summary CROSS JOIN bounds
      LEFT JOIN ${observations} AS observations ON 1=1`, [date, id, result.mistakes, result.elapsedSeconds]);
    const row = rows[0]!;
    const population = Number(row.population), tierPopulation = Number(row.tier_population);
    const bins: { fromSeconds: number; toSeconds: number; count: number }[] = [];
    if (tierPopulation) {
      const lower = Number(row.lower_seconds), upper = Number(row.upper_seconds) + 1, width = Number(row.bin_width);
      const frequencies = new Map(rows.filter(r => r.bin != null).map(r => [Number(r.bin), Number(r.frequency)]));
      for (let from = lower, index = 0; from < upper; from += width, index++)
        bins.push({ fromSeconds: from, toSeconds: Math.min(upper, from + width), count: frequencies.get(index) ?? 0 });
    }
    result.comparison = { population, better: Number(row.better), tied: Number(row.tied), worse: Number(row.worse),
      percentile: population ? Math.floor(100 * Number(row.worse) / population) : null,
      placement: population ? Number(row.distinct_better) + 1 : null, cohort: 'ranked_accounts',
      distribution: { mistakes: result.mistakes, population: tierPopulation, bins } };
    if (includePeers && population <= MAX_RESULT_PEERS) {
      result.comparison.peers = rows.filter(r => r.display_name != null).map(r => ({
        displayName: String(r.display_name), elapsedSeconds: Number(r.elapsed_seconds), mistakes: Number(r.mistakes),
        hintUsed: Number(r.hint_used) === 1, ...(Number(r.imported) === 1 ? { imported: true as const } : {}),
      })).sort((a, b) => {
        const time = a.elapsedSeconds - b.elapsedSeconds, accuracy = a.mistakes - b.mistakes;
        return (mode === 'fastest' ? time || accuracy : accuracy || time) || a.displayName.localeCompare(b.displayName, 'en');
      });
    }
    return result;
  }
  async removeSession(sessionId: string): Promise<void> {
    const p=await this.playerForSession(sessionId); if (!p) return;
    await this.db.transaction([
      {sql:'DELETE FROM ghost_signal_player_sessions WHERE session_id=$1',parameters:[sessionId]},
      {sql:`DELETE FROM ghost_signal_players WHERE id=$1 AND account_id IS NULL AND NOT EXISTS
        (SELECT 1 FROM ghost_signal_player_sessions WHERE player_id=$1)`,parameters:[p.id]},
    ]);
  }
  async detachAccount(sessionId: string, now: Date): Promise<CommunityPlayer> {
    const id=randomUUID();
    await this.db.transaction([
      {sql:'INSERT INTO ghost_signal_players (id,created_at) VALUES ($1,$2)',parameters:[id,now.toISOString()]},
      {sql:'UPDATE ghost_signal_player_sessions SET player_id=$2 WHERE session_id=$1',parameters:[sessionId,id]},
    ]);
    return (await this.getPlayer(id))!;
  }
  async attachAccount(sessionId: string, accountId: string, now: Date): Promise<CommunityPlayer> {
    if (this.requireSupabaseAccount) {
      if (!this.db.withTransaction || this.db.dialect !== 'postgres' || !/^supabase:[a-f0-9-]{36}$/.test(accountId)) {
        throw new ApiError(401,'AUTH_SESSION_INVALID','Sign in again to reconnect your account.');
      }
      return this.db.withTransaction(async database => {
        await database.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['gs-account:'+accountId]);
        // Remote verification can precede a concurrent deletion. Recheck the
        // provider row while holding the same lock as deletion before binding.
        if ((await database.query('SELECT ghost_signal.lock_account_identity($1::uuid) AS present',[accountId.slice(9)]))[0]?.present!==true) {
          throw new ApiError(401,'AUTH_SESSION_INVALID','Sign in again to reconnect your account.');
        }
        if (!(await database.query('SELECT id FROM ghost_signal_sessions WHERE id=$1 FOR KEY SHARE',[sessionId])).length) {
          throw new ApiError(401,'SESSION_REQUIRED','Start a new player session first.');
        }
        return new CommunityStore(database).attachAccount(sessionId,accountId,now);
      });
    }
    const guest=await this.ensureGuest(sessionId,now);
    if (guest.accountId===accountId) return guest;
    // The provider's verified immutable ID selects an account. Browser fields do not.
    const id=randomUUID();
    const statements:Statement[]=[];
    if (guest.accountId!==null) {
      await this.db.transaction([
        {sql:`INSERT INTO ghost_signal_players (id,account_id,created_at) VALUES ($1,$2,$3)
          ON CONFLICT(account_id) DO NOTHING`,parameters:[id,accountId,now.toISOString()]},
        {sql:`UPDATE ghost_signal_player_sessions SET player_id=(SELECT id FROM ghost_signal_players WHERE account_id=$2)
          WHERE session_id=$1`,parameters:[sessionId,accountId]},
      ]);
      return this.accountPlayer(accountId);
    }
    if (this.db.dialect==='postgres') statements.push(
      {sql:'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',parameters:['gs-account:'+accountId]},
      {sql:'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',parameters:['gs-player:'+guest.id]},
    );
    statements.push(
      {sql:`INSERT INTO ghost_signal_players (id,account_id,created_at) VALUES ($1,$2,$3)
        ON CONFLICT(account_id) DO NOTHING`,parameters:[id,accountId,now.toISOString()]},
    );
    if (this.db.dialect==='postgres') statements.push({sql:`SELECT pg_advisory_xact_lock(hashtextextended('gs-player:'||id,0))
      FROM ghost_signal_players WHERE account_id=$1`,parameters:[accountId]});
    statements.push(
      {sql:`INSERT INTO ghost_signal_player_progress
        (player_id,puzzle_id,revision,updated_at,first_started_at,progress_json,solved_at,failed_at,hint_used,mistakes,elapsed_seconds,ranking_eligible)
        SELECT target.id,a.puzzle_id,a.revision,a.updated_at,a.first_started_at,a.progress_json,a.solved_at,a.failed_at,a.hint_used,a.mistakes,a.elapsed_seconds,a.ranking_eligible
        FROM ghost_signal_player_progress a JOIN ghost_signal_players source ON source.id=a.player_id
        JOIN ghost_signal_players target ON target.account_id=$2
        WHERE source.id=$1 AND source.account_id IS NULL AND source.merged_into IS NULL
        ON CONFLICT(player_id,puzzle_id) DO NOTHING`,parameters:[guest.id,accountId]},
      {sql:`UPDATE ghost_signal_players SET display_name=NULL,name_key=NULL,
        merged_into=(SELECT id FROM ghost_signal_players WHERE account_id=$2)
        WHERE id=$1 AND account_id IS NULL AND merged_into IS NULL`,parameters:[guest.id,accountId]},
      ...(guest.accountId === null && guest.displayName ? [{sql:`UPDATE ghost_signal_players SET display_name=$2,name_key=$3
        WHERE account_id=$1 AND display_name IS NULL AND EXISTS
          (SELECT 1 FROM ghost_signal_players source WHERE source.id=$4 AND source.merged_into=ghost_signal_players.id)`,
        parameters:[accountId,guest.displayName,validateStationName(guest.displayName).nameKey,guest.id]}] : []),
      {sql:`UPDATE ghost_signal_player_sessions SET player_id=(SELECT id FROM ghost_signal_players WHERE account_id=$2)
        WHERE session_id=$1`,parameters:[sessionId,accountId]},
    );
    await this.db.transaction(statements);
    return this.accountPlayer(accountId);
  }
}

// The API supplies a resolved player ID to progress methods, while cookie/session
// methods still delegate to the existing hashed-token repository.
export class CommunityProgressRepository implements ProgressRepository {
  constructor(readonly sessions: ProgressRepository, readonly community: CommunityStore) {}
  createSession(now:Date){return this.sessions.createSession(now);}
  findSession(token:string,now:Date){return this.sessions.findSession(token,now);}
  getProgress(id:string,date:string){return this.community.getProgress(id,date);}
  mutateProgress(id:string,date:string,revision:number,initial:Progress,now:Date,change:(current:Progress)=>Progress){return this.community.mutateProgress(id,date,revision,initial,now,change);}
  async deleteSession(id:string){await this.community.removeSession(id);await this.sessions.deleteSession?.(id);}
  consumeRateLimit(key:string,limit:number,window:number,now:Date){return this.sessions.consumeRateLimit?.(key,limit,window,now)??true;}
  async cleanup(now:Date){
    const result=await this.sessions.cleanup?.(now)??{sessions:0,rateLimits:0};
    const source=this.community.db.dialect==='postgres'?'ghost_signal_sessions':'sessions';
    const exists=this.community.db.dialect==='postgres' || (await this.community.db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'")).length>0;
    if (exists) await this.community.db.transaction([
      {sql:'DELETE FROM ghost_signal_player_name_limits WHERE day<$1',parameters:[now.toISOString().slice(0,10)]},
      {sql:`DELETE FROM ghost_signal_player_sessions WHERE session_id NOT IN (SELECT id FROM ${source})`},
      {sql:`DELETE FROM ghost_signal_players WHERE account_id IS NULL AND NOT EXISTS
        (SELECT 1 FROM ghost_signal_player_sessions WHERE player_id=ghost_signal_players.id)`},
    ]);
    return result;
  }
  async checkHealth(){await this.sessions.checkHealth?.();await this.community.checkHealth();}
}
