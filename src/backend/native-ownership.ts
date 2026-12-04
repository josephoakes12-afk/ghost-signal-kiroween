// Atomic native installation guards over the existing canonical repositories.
import { createHash, randomBytes } from 'node:crypto';
import type { AccountControls, AccountAuthority } from './account-controls.js';
import { CommunityStore, type CommunityDatabase, type CommunityPlayer } from './community-store.js';
import type { NativeIdentity } from './native-identity.js';
import type { SessionRecord } from './repository.js';
import { ApiError } from './types.js';

export interface NativeOwner {
  session: SessionRecord;
  player: CommunityPlayer;
  identity?: NativeIdentity;
  accessToken?: string;
  /** Trusted pure authority captured per request, never from HTTP metadata. */
  authority?: Readonly<AccountAuthority>;
}
const changed = () => new ApiError(409, 'PLAYER_CHANGED', 'Your player changed. Reload before continuing.');
const invalid = () => new ApiError(401, 'AUTH_SESSION_INVALID', 'Sign in again to reconnect your account.');

function verifiedSession(identity: NativeIdentity, token: string | undefined): string {
  // This follows the remote verifier; these fields never grant a new identity.
  try {
    const claims = JSON.parse(Buffer.from(token?.split('.')[1] ?? '', 'base64url').toString('utf8'));
    if (claims.sub !== identity.userId || typeof claims.session_id !== 'string'
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(claims.session_id)) throw invalid();
    return claims.session_id;
  } catch { throw invalid(); }
}

async function lockAccount(database: CommunityDatabase, identity: NativeIdentity, token: string,
  now: Date, controls: Pick<AccountControls, 'assertSession'>, authority?: Readonly<AccountAuthority>) {
  if (database.dialect === 'postgres') {
    if(authority){await authority.prelock({query:async(sql,parameters)=>database.query(sql,parameters)});await authority.assert({query:async(sql,parameters)=>database.query(sql,parameters)});return;}
    await database.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['gs-account:' + identity.id]);
    if ((await database.query('SELECT ghost_signal.lock_account_identity($1::uuid) AS present', [identity.userId]))[0]?.present !== true
      || (await database.query('SELECT ghost_signal.account_session_exists($1::uuid,$2::uuid) AS present',
        [identity.userId, verifiedSession(identity, token)]))[0]?.present !== true) throw invalid();
  } else await controls.assertSession(identity.userId, token, now);
}

/** Authenticated missing-installation bootstrap cannot race account deletion. */
export async function createNativeMemberInstallation(community: CommunityStore, identity: NativeIdentity,
  accessToken: string, now: Date, controls: Pick<AccountControls, 'assertSession'>, authority?: Readonly<AccountAuthority>) {
  if (!community.db.withTransaction) throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Transactional account storage is unavailable.');
  return community.db.withTransaction(async database => {
    await lockAccount(database, identity, accessToken, now, controls, authority);
    const token = randomBytes(32).toString('base64url');
    const session = { id: createHash('sha256').update(token).digest('hex'), expiresAt: new Date(now.getTime() + 180 * 86400000).toISOString() };
    const table = database.dialect === 'postgres' ? 'ghost_signal_sessions' : 'sessions';
    await database.query(`INSERT INTO ${table}(id,expires_at) VALUES($1,$2${database.dialect === 'postgres' ? '::timestamptz' : ''})`, [session.id, session.expiresAt]);
    const player = await new CommunityStore(database).ensureGuest(session.id, now);
    if(authority)await authority.assert({query:async(sql,parameters)=>database.query(sql,parameters)});
    return { token, session, player };
  });
}

/** Called inside a transaction, before any protected reads/writes or name quota. */
export async function lockNativeOwner(database: CommunityDatabase, owner: NativeOwner, now: Date,
  controls: Pick<AccountControls, 'assertSession'> | undefined, mode: 'play' | 'claim' = 'play'): Promise<CommunityStore> {
  let targetId:string|undefined;
  if (database.dialect === 'postgres') {
    if (owner.identity) {
      if(owner.authority)await owner.authority.prelock({query:async(sql,parameters)=>database.query(sql,parameters)});
      else{
        await database.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['gs-account:' + owner.identity.id]);
        if ((await database.query('SELECT ghost_signal.lock_account_identity($1::uuid) AS present', [owner.identity.userId]))[0]?.present !== true) throw invalid();
      }
    }
    // A guarded claim may merge into an existing player. Capture that target
    // under the account/user barrier and lock BOTH known players in one order
    // before the installation/mapping. A missing target is created canonically
    // by attachAccount while this same account lock remains held.
    if(owner.authority&&owner.identity&&mode==='claim'){
      const targets=await database.query('SELECT id FROM ghost_signal_players WHERE account_id=$1 AND merged_into IS NULL',[owner.identity.id]);
      if(targets.length>1)throw changed();
      targetId=targets.length?String(targets[0].id):undefined;
    }
    // Match account erasure's account -> sorted players -> session order.
    for(const id of [...new Set([owner.player.id,...(targetId?[targetId]:[])])].sort())
      await database.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['gs-player:' + id]);
    if(targetId){
      const targets=await database.query('SELECT id FROM ghost_signal_players WHERE account_id=$1 AND merged_into IS NULL',[owner.identity!.id]);
      if(targets.length!==1||targets[0].id!==targetId)throw changed();
    }
  }
  const table = database.dialect === 'postgres' ? 'ghost_signal_sessions' : 'sessions';
  const live = await database.query(`SELECT id FROM ${table} WHERE id=$1 AND expires_at>$2${database.dialect === 'postgres' ? '::timestamptz FOR UPDATE' : ''}`,
    [owner.session.id, now.toISOString()]);
  if (!live.length) throw new ApiError(401, 'SESSION_REQUIRED', 'Reconnect this installation before continuing.');
  if(owner.authority&&database.dialect==='postgres'){
    const mapping=await database.query('SELECT player_id FROM ghost_signal_player_sessions WHERE session_id=$1 FOR UPDATE',[owner.session.id]);
    if(mapping.length!==1||mapping[0].player_id!==owner.player.id)throw changed();
  }
  const store = new CommunityStore(database), current = await store.playerForSession(owner.session.id);
  if (!current || current.id !== owner.player.id || current.accountId !== owner.player.accountId || current.mergedInto) throw changed();
  if (owner.identity) {
    if (mode === 'claim' ? current.accountId !== null && current.accountId !== owner.identity.id : current.accountId !== owner.identity.id) throw changed();
    if (database.dialect === 'postgres') {
      if ((await database.query('SELECT ghost_signal.account_session_exists($1::uuid,$2::uuid) AS present',
        [owner.identity.userId, verifiedSession(owner.identity, owner.accessToken)]))[0]?.present !== true) throw invalid();
    } else {
      // SQLite is an explicitly injected local test/development adapter only;
      // hosted account factories reject it. No fake principal is configured here.
      if (!controls) throw invalid();
      await controls.assertSession(owner.identity.userId, owner.accessToken!, now);
    }
  } else if (current.accountId !== null) throw new ApiError(401, 'ACCOUNT_SESSION_REQUIRED', 'Sign in again to load your account progress.');
  if(owner.authority)await owner.authority.assert({query:async(sql,parameters)=>database.query(sql,parameters)});
  return store;
}

export async function withNativeOwner<T>(community: CommunityStore, owner: NativeOwner, now: Date,
  controls: Pick<AccountControls, 'assertSession'> | undefined, work: (store: CommunityStore) => Promise<T>, mode: 'play' | 'claim' = 'play'): Promise<T> {
  if (!community.db.withTransaction) throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Transactional account storage is unavailable.');
  return community.db.withTransaction(async database => {
    const result=await work(await lockNativeOwner(database,owner,now,controls,mode));
    if(owner.authority)await owner.authority.assert({query:async(sql,parameters)=>database.query(sql,parameters)});
    return result;
  });
}
