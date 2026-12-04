// Account-owned portability and erasure share the production transaction pool.
// Auth operations use explicitly migrated private, runtime-only SQL routines.
// No administrative API key or public SQL function is exposed.
import { ApiError, type Progress } from './types.js';
import { validStoredProgress } from './stored-progress.js';
import { computePlayerStats } from './community.js';
import type { PostgresDatabase, PostgresQuery } from './postgres-database.js';

const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function accountId(userId:string):string {
  if(!UUID.test(userId))throw new ApiError(401,'AUTH_SESSION_INVALID','Sign in again to reconnect your account.');
  return 'supabase:'+userId.toLowerCase();
}
function invalidSession():never{throw new ApiError(401,'AUTH_SESSION_INVALID','Sign in again to reconnect your account.');}
function verifiedSessionId(userId:string,accessToken:string):string{
  accountId(userId);
  let payload:Record<string,unknown>;
  try{payload=JSON.parse(Buffer.from(accessToken.split('.')[1]??'','base64url').toString('utf8'));}catch{return invalidSession();}
  if(!payload||payload.sub!==userId||typeof payload.session_id!=='string'||!UUID.test(payload.session_id))invalidSession();
  return payload.session_id;
}

export function portableProgress(p:Progress) {
  return {puzzleId:p.puzzleId,revision:p.revision,mappings:{...p.mappings},lockedMappings:{...p.lockedMappings},
    hintUsed:p.hintUsed,clueRevealed:p.clueRevealed===true,status:p.automatic?.failedAt?'failed' as const:p.status,
    elapsedSeconds:p.elapsedSeconds,updatedAt:p.updatedAt,solvedAt:p.solvedAt,failedAt:p.automatic?.failedAt??null,
    mistakes:p.automatic?.mistakes??0,startedAt:p.timing?.startedAt??p.competition?.startedAt??null,
    wrongGuesses:[...(p.automatic?.wrongGuesses??[])],feedback:structuredClone(p.automatic?.feedback??{}),
    activeMilliseconds:p.timing?.totalMilliseconds??null,timingVerified:p.timing?.eligible===true,
    startedAs:p.competition?.startedAs??'legacy'};
}
export type AccountExport = {
  format:'ghost-signal-account';version:1;exportedAt:string;
  account:{email:string;displayName:string|null;createdAt:string;providers:string[]};
  stats:ReturnType<typeof computePlayerStats>;puzzles:ReturnType<typeof portableProgress>[];
};
/** Server-owned hook only; never supplied from HTTP fields or public metadata. */
export type AccountTransactionGuard = (transaction: PostgresQuery) => Promise<void>;
/** Pure request-owned authority, distinct from a one-shot receipt/erasure guard.
 * assert must tolerate this transaction erasing its own game rows. No network,
 * claim, quota, name, receipt completion or other side effect is permitted. */
export interface AccountAuthority {
  prelock(transaction: PostgresQuery): Promise<void>;
  assert(transaction: PostgresQuery): Promise<void>;
  /** Synchronous captured deadlines only; safe after this TX erased its Auth.
   * Never read Auth/game rows, call a provider or repeat an erasure guard. */
  assertDeadlines?(): undefined;
}
/** Trusted route-only choice; never read from a request body. */
export interface AccountExportOptions { consistency: 'fresh-owner'; authority?: AccountAuthority;beforeWork?:AccountTransactionGuard }
export interface AccountControls {
  assertSession(userId:string,accessToken:string,now:Date):Promise<void>;
  exportData(userId:string,now:Date,identity:AccountIdentity,accessToken:string,guard?:AccountTransactionGuard,options?:AccountExportOptions):Promise<AccountExport>;
  deleteAccount(userId:string,guard?:AccountTransactionGuard,authority?:AccountAuthority,beforeWork?:AccountTransactionGuard):Promise<void>;
}
export interface AccountIdentity {email:string;createdAt:string;providers:string[]}

async function lockedAccount(tx:PostgresQuery,id:string):Promise<void>{
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['gs-account:'+accountId(id)]);
  if((await tx.query('SELECT ghost_signal.lock_account_identity($1::uuid) AS present',[id]))[0]?.present!==true)invalidSession();
}
function captureAuthority(input:AccountAuthority|undefined):Readonly<AccountAuthority>|undefined {
  if(input===undefined)return undefined;
  if(!input||typeof input!=='object'||Reflect.ownKeys(input).some(key=>typeof key!=='string'||!['assert','prelock','assertDeadlines'].includes(key)))throw new TypeError('A trusted pure account authority is required.');
  const prelock=Object.getOwnPropertyDescriptor(input,'prelock'),assert=Object.getOwnPropertyDescriptor(input,'assert');
  const deadlines=Object.getOwnPropertyDescriptor(input,'assertDeadlines');
  if(!prelock||!Object.hasOwn(prelock,'value')||typeof prelock.value!=='function'||!assert||!Object.hasOwn(assert,'value')||typeof assert.value!=='function')
    throw new TypeError('A trusted pure account authority is required.');
  if(deadlines&&(!Object.hasOwn(deadlines,'value')||typeof deadlines.value!=='function'))throw new TypeError('A trusted synchronous deadline assertion is required.');
  const assertDeadlines=deadlines?()=>{
    const result=deadlines.value();
    if(result!==undefined){void Promise.resolve(result).catch(()=>{});throw new TypeError('Deadline assertions must finish synchronously.');}
    return undefined;
  }:undefined;
  return Object.freeze({prelock:prelock.value,assert:assert.value,...(assertDeadlines?{assertDeadlines}:{})});
}

export class PostgresAccountControls implements AccountControls {
  constructor(private readonly database:Pick<PostgresDatabase,'query'|'withTransaction'>){}

  async assertSession(userId:string,accessToken:string,now:Date):Promise<void>{
    // This extraction follows Auth's remote getUser verification. JWT fields
    // never select a different user; the provider-verified immutable ID does.
    const rows=await this.database.query('SELECT ghost_signal.account_session_exists($1::uuid,$2::uuid) AS present',[userId,verifiedSessionId(userId,accessToken)]);
    if(rows[0]?.present!==true)invalidSession();
  }

  async exportData(userId:string,now:Date,identity:AccountIdentity,accessToken:string,guard?:AccountTransactionGuard,options?:AccountExportOptions):Promise<AccountExport>{
    const freshOwner=options!==undefined;
    const descriptors=options&&Object.getOwnPropertyDescriptors(options),consistency=descriptors?.consistency,providedAuthority=descriptors?.authority,before=descriptors?.beforeWork;
    if(freshOwner&&(!options||Reflect.ownKeys(options).some(key=>typeof key!=='string'||!['consistency','authority','beforeWork'].includes(key))
      ||!consistency||!Object.hasOwn(consistency,'value')||consistency.value!=='fresh-owner'
      ||providedAuthority&&!Object.hasOwn(providedAuthority,'value')||before&&(!Object.hasOwn(before,'value')||typeof before.value!=='function')||!guard))
      throw new TypeError('Fresh-owner export requires an explicit trusted option and ownership guard.');
    const authority=captureAuthority(providedAuthority?.value);
    const id=accountId(userId);
    return this.database.withTransaction(async tx=>{
      if(guard){await lockedAccount(tx,userId);await authority?.prelock(tx);await guard(tx);}
      await authority?.assert(tx);
      await before?.value?.(tx); // Explicit one-shot work, never a final pure check.
      if((await tx.query('SELECT ghost_signal.account_session_exists($1::uuid,$2::uuid) AS present',[userId,verifiedSessionId(userId,accessToken)]))[0]?.present!==true)invalidSession();
      const profiles=await tx.query('SELECT id,display_name FROM ghost_signal_players WHERE account_id=$1 AND merged_into IS NULL',[id]);
      const rows=profiles[0]?await tx.query('SELECT puzzle_id,revision,progress_json FROM ghost_signal_player_progress WHERE player_id=$1 ORDER BY puzzle_id',[profiles[0].id]):[];
      const progress=rows.map(row=>{
        const value:unknown=JSON.parse(String(row.progress_json));
        if(!validStoredProgress(value,String(row.puzzle_id))||value.revision!==Number(row.revision))throw new Error('Invalid account progress.');
        return value;
      });
      // A new unclaimed-account privacy route prioritizes post-wait ownership
      // freshness over a global point-in-time snapshot. Legacy exports retain
      // their previous REPEATABLE READ behavior and exact serialized format.
      if(freshOwner)await guard!(tx);
      await authority?.assert(tx);
      return {format:'ghost-signal-account',version:1,exportedAt:now.toISOString(),
        account:{email:identity.email,displayName:profiles[0]?.display_name==null?null:String(profiles[0].display_name),
          createdAt:identity.createdAt,providers:[...identity.providers]},
        stats:computePlayerStats(progress.map(p=>({puzzleId:p.puzzleId,solvedAt:p.solvedAt,failedAt:p.automatic?.failedAt??null,
          hintUsed:p.hintUsed,mistakes:p.automatic?.mistakes??0})),now),puzzles:progress.map(portableProgress)};
    },{readOnly:!guard,isolation:freshOwner?'read committed':'repeatable read'});
  }

  async deleteAccount(userId:string,guard?:AccountTransactionGuard,inputAuthority?:AccountAuthority,beforeWork?:AccountTransactionGuard):Promise<void>{
    const authority=captureAuthority(inputAuthority);
    if(beforeWork!==undefined&&typeof beforeWork!=='function')throw new TypeError('A trusted one-shot account callback is required.');
    const id=accountId(userId);
    await this.database.withTransaction(async tx=>{
      await lockedAccount(tx,userId);
      await authority?.prelock(tx);
      // An account claim uses the same account lock before its player locks.
      // A recursive chain also includes historical merged guest source rows.
      const owned=await tx.query(`WITH RECURSIVE owned(id,legacy_session_id) AS (
        SELECT id,legacy_session_id FROM ghost_signal_players WHERE account_id=$1
        UNION SELECT p.id,p.legacy_session_id FROM ghost_signal_players p JOIN owned o ON p.merged_into=o.id)
        SELECT id,legacy_session_id FROM owned ORDER BY id`,[id]);
      const ids=owned.map(row=>String(row.id));
      for(const player of ids)await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['gs-player:'+player]);
      // Native callers recheck the displayed installation after the normal
      // account/player locks, in this same transaction, before any deletion.
      if(guard)await guard(tx);
      await authority?.assert(tx);
      await beforeWork?.(tx);
      const linked=ids.length?await tx.query('SELECT session_id FROM ghost_signal_player_sessions WHERE player_id=ANY($1::text[])',[ids]):[];
      const sessions=[...new Set([...linked.map(row=>String(row.session_id)),...owned.filter(row=>row.legacy_session_id!==null).map(row=>String(row.legacy_session_id))])];
      if(sessions.length){
        // Serialize against another account claiming this browser. Re-evaluate
        // its current binding in a fresh statement after any row-lock wait.
        await tx.query('SELECT id FROM ghost_signal_sessions WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE',[sessions]);
        await authority?.assert(tx);
        await tx.query(`DELETE FROM ghost_signal_progress WHERE session_id=ANY($1::text[]) AND NOT EXISTS
          (SELECT 1 FROM ghost_signal_player_sessions s WHERE s.session_id=ghost_signal_progress.session_id AND NOT(s.player_id=ANY($2::text[])))`,[sessions,ids]);
        await tx.query(`DELETE FROM ghost_signal_sessions WHERE id=ANY($1::text[]) AND NOT EXISTS
          (SELECT 1 FROM ghost_signal_player_sessions s WHERE s.session_id=ghost_signal_sessions.id AND NOT(s.player_id=ANY($2::text[])))`,[sessions,ids]);
      }
      if(ids.length){
        await tx.query('DELETE FROM ghost_signal_player_sessions WHERE player_id=ANY($1::text[])',[ids]);
        await tx.query('UPDATE ghost_signal_players SET merged_into=NULL WHERE id=ANY($1::text[])',[ids]);
        await tx.query('DELETE FROM ghost_signal_players WHERE id=ANY($1::text[])',[ids]);
      }
      // Game rows may now be gone. Only the captured Auth/provider/deadline
      // authority is repeated after these final application DML waits.
      await authority?.assert(tx);
      // The private, server-only operation revokes sessions/refresh tokens first.
      // Its Auth deletion and all prior app deletion share this same transaction.
      const removed=await tx.query('SELECT ghost_signal.erase_account_identity($1::uuid) AS erased',[userId]);
      if(removed[0]?.erased!==true)invalidSession();
      // The Auth erase itself may wait on its session/FK cascade rows. Only
      // captured clocks remain valid after Auth is gone; refusal rolls back it
      // and the earlier game/receipt changes in this SAME transaction.
      authority?.assertDeadlines?.();
    });
  }
}
