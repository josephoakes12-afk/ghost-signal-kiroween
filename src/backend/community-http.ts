import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ApiError, type PuzzleDefinition } from './types.js';
import type { ProgressRepository, SessionRecord } from './repository.js';
import { CommunityProgressRepository, CommunityStore, type CommunityPlayer } from './community-store.js';
import { computePlayerStats, validateStationName, type CommunityAttempt } from './community.js';
import { PUZZLES, getPublishedPuzzle, utcDate } from './catalog.js';
import { cookieToken, json, object, readJson, requireMethod, type WithProgressOwner } from './server.js';

/** Server-verified identity only; accountKey is the Auth session's opaque principal assertion. */
export interface VerifiedAccount { id: string; accountKey?: string; suggestedDisplayName?: string | null }
export interface PublicAccountConfiguration { enabled: boolean; publishableKey?: string; frontendApi?: string; scopedPrivacy?: true }
export interface PlayerProjectionScope {
  readonly player: Readonly<CommunityPlayer>;
  attempts(): Promise<CommunityAttempt[]>;
  puzzleResult(date: string, mode?: 'accuracy' | 'fastest', includePeers?: boolean): ReturnType<CommunityStore['puzzleResult']>;
  leaderboardSnapshot(date: string, mode?: 'accuracy' | 'fastest'): ReturnType<CommunityStore['leaderboardSnapshot']>;
}
export interface PlayerOwnerScope extends PlayerProjectionScope {
  /** Isolate a read failure without releasing the captured owner transaction. */
  readProjection?<T>(work: (scope: PlayerProjectionScope) => Promise<T>): Promise<T>;
  changeName(value: unknown): Promise<{ player: Readonly<CommunityPlayer> } | { error: ApiError }>;
}
export type WithPlayerOwner = <T>(req: IncomingMessage, session: Readonly<SessionRecord>, now: Date, mode: 'resolve' | 'detach',
  work: (scope: PlayerOwnerScope) => Promise<T>) => Promise<T>;
/** Archive history reads existing ownership only; this scope cannot set up,
 * import, claim, enrol or mutate a player. An unmapped guest remains unmapped. */
export interface PlayerViewScope {
  readonly player: Readonly<CommunityPlayer> | null;
  attempts(): Promise<CommunityAttempt[]>;
}
export type WithPlayerView = <T>(req: IncomingMessage, session: Readonly<SessionRecord>, now: Date,
  work: (scope: PlayerViewScope) => Promise<T>) => Promise<T>;
export interface CommunityRuntimeOptions {
  sessions: ProgressRepository; community: CommunityStore;
  getAccount?: (req: IncomingMessage) => Promise<VerifiedAccount | null>;
  accountConfiguration?: PublicAccountConfiguration;
  secureCookies?: boolean; puzzles?: readonly PuzzleDefinition[];
  ranking?: 'accuracy' | 'fastest';
  playerBindingSecret?: string;
  withProgressOwner?: WithProgressOwner;
  withPlayerOwner?: WithPlayerOwner;
  withPlayerView?: WithPlayerView;
}

export function createCommunityRuntime(options: CommunityRuntimeOptions) {
  const {sessions,community}=options;
  if(options.playerBindingSecret!==undefined&&options.playerBindingSecret.length<32)throw new TypeError('Player binding secret must contain at least 32 characters.');
  const cookieName=options.secureCookies?'__Host-gs_session':'gs_session';
  const ranking=options.ranking??'accuracy', puzzles=options.puzzles??PUZZLES;
  const accountConfiguration=options.getAccount && options.accountConfiguration?.enabled
    ? options.accountConfiguration : {enabled:false};
  const repository=new CommunityProgressRepository(sessions,community);
  const verifiedAccounts=new WeakMap<IncomingMessage,VerifiedAccount|null>();
  async function verifiedAccount(req:IncomingMessage):Promise<VerifiedAccount|null> {
    if(verifiedAccounts.has(req))return verifiedAccounts.get(req)!;
    const account=options.getAccount?await options.getAccount(req):null;
    verifiedAccounts.set(req,account);
    return account;
  }
  async function assertExpectedAccount(req:IncomingMessage):Promise<void> {
    const expected=req.headers['x-ghost-account'];
    if(expected===undefined)return; // Existing clients may continue without an assertion.
    if(typeof expected!=='string'||!/^[a-f0-9]{64}$/.test(expected)) {
      throw new ApiError(409,'PLAYER_CHANGED','Your player changed. Reload the puzzle.');
    }
    const account=await verifiedAccount(req);
    if(typeof account?.accountKey!=='string'||!/^[a-f0-9]{64}$/.test(account.accountKey)
      ||!timingSafeEqual(Buffer.from(expected,'hex'),Buffer.from(account.accountKey,'hex'))) {
      throw new ApiError(409,'PLAYER_CHANGED','Your player changed. Reload the puzzle.');
    }
  }
  async function resolvePlayer(req:IncomingMessage, sessionId:string, now:Date):Promise<CommunityPlayer> {
    const account=await verifiedAccount(req);
    let p=await community.ensureGuest(sessionId,now);
    if (p.legacySessionId===sessionId && sessions.listProgress) {
      await community.importLegacy(p.id,await sessions.listProgress(sessionId));
      await community.finishLegacyImport(p.id,sessionId);
    }
    if (account) p=await community.attachAccount(sessionId,account.id,now);
    else if(p.accountId!==null) throw new ApiError(401,'ACCOUNT_SESSION_REQUIRED','Sign in again to load your account progress.');
    if(p.mergedInto) throw new ApiError(409,'PLAYER_CHANGED','Your player changed. Reload the puzzle.');
    return p;
  }
  async function session(req:IncomingMessage, now:Date) {
    const s=await sessions.findSession(cookieToken(req,cookieName),now);
    if(!s) throw new ApiError(401,'SESSION_REQUIRED','Start a player session first.');
    return s;
  }
  async function profile(req:IncomingMessage,p:Readonly<CommunityPlayer>,now:Date,attempts=()=>community.attempts(p.id)) {
    const account=verifiedAccounts.get(req);
    let suggestedDisplayName:string|undefined;
    if(p.accountId!==null&&p.displayName===null&&account?.id===p.accountId) {
      try { suggestedDisplayName=validateStationName(account.suggestedDisplayName).displayName; }
      catch { /* A display-only suggestion cannot block an otherwise valid profile. */ }
    }
    return {displayName:p.displayName,kind:p.accountId===null?'guest':'member',
      ...(suggestedDisplayName===undefined?{}:{suggestedDisplayName}),
      stats:computePlayerStats(await attempts(),now),serverDate:utcDate(now)};
  }
  function history(attempts: readonly CommunityAttempt[], now: Date, kind: 'member' | 'guest') {
    const today=utcDate(now), released=new Set(puzzles.filter(puzzle=>puzzle.id<today).map(puzzle=>puzzle.id));
    const rows=attempts.filter(attempt=>released.has(attempt.puzzleId)).map(attempt=>{
      const terminal=(value:string|null):boolean=>value!==null&&Number.isFinite(Date.parse(value))
        &&Date.parse(value)>=Date.parse(attempt.puzzleId+'T00:00:00.000Z')&&Date.parse(value)<=now.getTime();
      if((attempt.solvedAt!==null&&!terminal(attempt.solvedAt))||(attempt.failedAt!==null&&!terminal(attempt.failedAt)))
        throw new ApiError(503,'HISTORY_UNAVAILABLE','Saved progress could not be confirmed. Please try again.');
      return {puzzleId:attempt.puzzleId,status:attempt.failedAt!==null?'lost':attempt.solvedAt!==null?'solved':'started'};
    }).sort((a,b)=>a.puzzleId>b.puzzleId?-1:a.puzzleId<b.puzzleId?1:0);
    return {serverDate:today,kind,attempts:rows};
  }
  type ViewPart<T> = { status: 'fulfilled'; value: T } | { status: 'rejected'; error: { code: string; status: number } };
  const rejected = (code: string, status: number): ViewPart<never> => ({status:'rejected',error:{code,status}});
  async function projection<T>(scope: PlayerOwnerScope, read: (scope: PlayerProjectionScope) => Promise<T>): Promise<ViewPart<T>> {
    try {
      const value=scope.readProjection?await scope.readProjection(read):await read(scope);
      return {status:'fulfilled',value};
    } catch(error) {
      // Identity/ownership refusals are never downgraded into a partial view.
      // SQL/shape failures receive one fixed safe error, never driver detail.
      if(error instanceof ApiError&&(error.status<500||/^(AUTH_|ACCOUNT_|PLAYER_|SESSION_)/.test(error.code)))throw error;
      return rejected('COMMUNITY_UNAVAILABLE',503);
    }
  }
  async function board(date: string, now: Date, scope?: PlayerProjectionScope) {
    const snapshot=scope?await scope.leaderboardSnapshot(date,ranking):await community.leaderboardSnapshot(date,ranking,null);
    return {puzzleId:date,ranking,entries:snapshot.entries.map(row=>({...row,isYou:scope?row.displayName===scope.player.displayName:false})),
      yourEntry:snapshot.yourEntry,totalEntries:snapshot.totalEntries,serverDate:utcDate(now)};
  }
  async function publicView(date: string, now: Date, view: 'leaderboard'|'results', code: 'SESSION_REQUIRED'|'ACCOUNT_SESSION_REQUIRED') {
    let publicBoard:ViewPart<Awaited<ReturnType<typeof board>>>|null=null;
    if(view==='leaderboard') {
      try { publicBoard={status:'fulfilled',value:await board(date,now)}; }
      catch { publicBoard=rejected('COMMUNITY_UNAVAILABLE',503); }
    }
    return {view,puzzleId:date,serverDate:utcDate(now),ranking,board:publicBoard,
      player:rejected(code,401),result:rejected(code,401),account:{enabled:accountConfiguration.enabled}};
  }
  async function ownedView(req: IncomingMessage, scope: PlayerOwnerScope, date: string, now: Date, view: 'leaderboard'|'results') {
    // Shared transaction connections do not support parallel statements. Each
    // isolated read uses the same immutable owner and the same request clock.
    const publicBoard=view==='leaderboard'?await projection(scope,read=>board(date,now,read)):null;
    const player=await projection(scope,read=>profile(req,read.player,now,read.attempts));
    const result=await projection(scope,async read=>({puzzleId:date,serverDate:utcDate(now),ranking,result:await read.puzzleResult(date,ranking,true)}));
    return {view,puzzleId:date,serverDate:utcDate(now),ranking,board:publicBoard,player,result,account:{enabled:accountConfiguration.enabled}};
  }
  return {
    repository,
    ...(options.withProgressOwner ? { withProgressOwner: options.withProgressOwner } : {}),
    resolveProgressOwner:async(req:IncomingMessage,id:string,now:Date)=>(await resolvePlayer(req,id,now)).id,
    progressOwnerBinding:options.playerBindingSecret?async(id:string)=>{
      const player=await community.getPlayer(id);
      if(!player||player.mergedInto)throw new ApiError(409,'PLAYER_CHANGED','Your player changed. Reload the puzzle.');
      return {binding:createHmac('sha256',options.playerBindingSecret!).update('gs-player:'+id).digest('base64url'),required:player.accountId!==null};
    }:undefined,
    extension:async(req:IncomingMessage,res:ServerResponse,{path,now}:{path:string;now:Date;cookieName:string}):Promise<boolean>=>{
      if(path==='/api/account/config') {
        requireMethod(req,res,['GET']);
        json(res,200,{account:accountConfiguration});return true;
      }
      const combined=/^\/api\/community\/([0-9-]+)(\/results)?$/.exec(path);
      if(combined) {
        requireMethod(req,res,['GET']); const puzzle=getPublishedPuzzle(combined[1],now,puzzles);
        const view=combined[2]?'results':'leaderboard';
        // The optional assertion is checked before player setup/import/claim.
        // A public fallback never selects or exposes any private owner.
        await assertExpectedAccount(req);
        const own=await sessions.findSession(cookieToken(req,cookieName),now);
        if(!own) { json(res,200,await publicView(puzzle.id,now,view,'SESSION_REQUIRED'));return true; }
        await verifiedAccount(req);
        try {
          const response=options.withPlayerOwner
            ?await options.withPlayerOwner(req,Object.freeze({...own}),now,'resolve',scope=>ownedView(req,scope,puzzle.id,now,view))
            :await (async()=>{
              const player=await resolvePlayer(req,own.id,now);
              const scope:PlayerOwnerScope={player:Object.freeze({...player}),attempts:()=>community.attempts(player.id),
                puzzleResult:(date,mode,includePeers)=>community.puzzleResult(player.id,date,mode,includePeers),
                leaderboardSnapshot:(date,mode)=>community.leaderboardSnapshot(date,mode,player.id),
                changeName:async()=>{throw new Error('This projection cannot change a name.');}};
              const value=await ownedView(req,scope,puzzle.id,now,view);
              const current=await community.playerForSession(own.id);
              if(current?.id!==player.id||current.accountId!==player.accountId||current.mergedInto)
                throw new ApiError(409,'PLAYER_CHANGED','Your player changed. Reload the puzzle.');
              return value;
            })();
          // No private response bytes leave before the guarded owner commits.
          json(res,200,response);return true;
        } catch(error) {
          if(!(error instanceof ApiError)||error.code!=='ACCOUNT_SESSION_REQUIRED')throw error;
          json(res,200,await publicView(puzzle.id,now,view,'ACCOUNT_SESSION_REQUIRED'));return true;
        }
      }
      if(path==='/api/player/history') {
        requireMethod(req,res,['GET']);
        await assertExpectedAccount(req);
        const account=await verifiedAccount(req);
        const own=await sessions.findSession(cookieToken(req,cookieName),now);
        const suppliedCookie=(req.headers.cookie??'').split(';').some(part=>part.trim().startsWith(cookieName+'='));
        if(!own&&(suppliedCookie||account))
          throw new ApiError(401,'SESSION_REQUIRED','Reconnect your player before loading progress.');
        if(options.withPlayerView&&own) {
          const response=await options.withPlayerView(req,Object.freeze({...own}),now,async scope=>
            history(await scope.attempts(),now,scope.player?.accountId?'member':'guest'));
          json(res,200,response);return true;
        }
        const current=own?await community.playerForSession(own.id):null;
        // Archive browsing must not create a player, import old rows, link an
        // account or enrol an attempt. Account setup owns those mutations.
        if(current?.mergedInto) throw new ApiError(409,'PLAYER_CHANGED','Your player changed. Reload the puzzle.');
        if(current?.accountId!==null&&current?.accountId!==undefined&&!account)
          throw new ApiError(401,'ACCOUNT_SESSION_REQUIRED','Sign in again to load your account progress.');
        if(account&&(!own||!current||current.accountId!==account.id))
          throw new ApiError(409,'PLAYER_CHANGED','Reconnect your player before loading progress.');
        const attempts=current?await community.attempts(current.id):[];
        const byDate=new Map(attempts.map(attempt=>[attempt.puzzleId,attempt]));
        // Read any not-yet-imported legacy saves without changing their owner.
        // Canonical account/guest rows retain the existing duplicate-date win.
        if(own&&(!current||current.legacySessionId===own.id)&&sessions.listProgress) {
          for(const saved of await sessions.listProgress(own.id)) if(!byDate.has(saved.puzzleId)&&saved.revision>0)
            byDate.set(saved.puzzleId,{puzzleId:saved.puzzleId,solvedAt:saved.solvedAt,
              failedAt:saved.automatic?.failedAt??null,hintUsed:saved.hintUsed,mistakes:saved.automatic?.mistakes??0});
        }
        const response=history(Array.from(byDate.values()),now,account?'member':'guest');
        // Recheck the read owner: a concurrent account merge cannot turn a guest
        // request into a projection of the account that just replaced it.
        const settled=own?await community.playerForSession(own.id):null;
        if(current?.id!==settled?.id||current?.accountId!==settled?.accountId||settled?.mergedInto)
          throw new ApiError(409,'PLAYER_CHANGED','Your player changed. Reload the puzzle.');
        json(res,200,response);return true;
      }
      const results=/^\/api\/results\/([0-9-]+)$/.exec(path);
      if(results) {
        requireMethod(req,res,['GET']); const puzzle=getPublishedPuzzle(results[1],now,puzzles);
        if(options.withPlayerOwner) {
          const own=await session(req,now);
          const response=await options.withPlayerOwner(req,Object.freeze({...own}),now,'resolve',async scope=>({
            puzzleId:puzzle.id,serverDate:utcDate(now),ranking,result:await scope.puzzleResult(puzzle.id,ranking)}));
          json(res,200,response);return true;
        }
        const own=await session(req,now), player=await resolvePlayer(req,own.id,now);
        json(res,200,{puzzleId:puzzle.id,serverDate:utcDate(now),ranking,
          result:await community.puzzleResult(player.id,puzzle.id,ranking)});return true;
      }
      const board=/^\/api\/leaderboard\/([0-9-]+)$/.exec(path);
      if(board) {
        requireMethod(req,res,['GET']); const puzzle=getPublishedPuzzle(board[1],now,puzzles);
        // Only a caller's own name is used for highlighting; identities and
        // provider/email/session details never enter a public leaderboard row.
        let myName:string|null=null, myId:string|null=null;
        const own=await sessions.findSession(cookieToken(req,cookieName),now);
        if(options.withPlayerOwner&&own) {
          try {
            const response=await options.withPlayerOwner(req,Object.freeze({...own}),now,'resolve',async scope=>{
              const snapshot=await scope.leaderboardSnapshot(puzzle.id,ranking);
              return {puzzleId:puzzle.id,ranking,entries:snapshot.entries.map(row=>({...row,isYou:row.displayName===scope.player.displayName})),
                yourEntry:snapshot.yourEntry,totalEntries:snapshot.totalEntries,serverDate:utcDate(now)};
            });
            json(res,200,response);return true;
          } catch(error) {
            if(!(error instanceof ApiError)||error.code!=='ACCOUNT_SESSION_REQUIRED')throw error;
          }
          // The signed-out fallback is deliberately public: do not fall through
          // to resolvePlayer and accidentally import/enrol the old owner.
          const snapshot=await community.leaderboardSnapshot(puzzle.id,ranking,null);
          json(res,200,{puzzleId:puzzle.id,ranking,entries:snapshot.entries.map(row=>({...row,isYou:false})),
            yourEntry:null,totalEntries:snapshot.totalEntries,serverDate:utcDate(now)});return true;
        }
        if(own) {
          try { const player=await resolvePlayer(req,own.id,now);myName=player.displayName;myId=player.id; }
          catch(error) {
            // A signed-out account binding cannot reveal its private player,
            // but its cookie must not turn the public board into a login wall.
            if(!(error instanceof ApiError) || error.code!=='ACCOUNT_SESSION_REQUIRED') throw error;
          }
        }
        const snapshot=await community.leaderboardSnapshot(puzzle.id,ranking,myId);
        json(res,200,{puzzleId:puzzle.id,ranking,entries:snapshot.entries.map(row=>({...row,isYou:row.displayName===myName})),
          yourEntry:snapshot.yourEntry,totalEntries:snapshot.totalEntries,serverDate:utcDate(now)});return true;
      }
      if(!['/api/player','/api/player/name','/api/player/sign-in','/api/player/sign-out'].includes(path)) return false;
      requireMethod(req,res,path==='/api/player'?['GET']:['POST']);
      const s=await session(req,now);
      if(options.withPlayerOwner) {
        // Consume network input before entering a guarded SQL transaction.
        const body=path==='/api/player'?undefined:object(await readJson(req),path==='/api/player/name'?['displayName']:[]);
        if(path!=='/api/player/sign-out')await assertExpectedAccount(req);
        const account=await verifiedAccount(req);
        if(path==='/api/player/sign-out'&&account)throw new ApiError(409,'SIGN_OUT_FIRST','Finish signing out before changing player.');
        if(path==='/api/player/sign-in'&&!accountConfiguration.enabled)throw new ApiError(409,'ACCOUNT_UNAVAILABLE','Accounts are not enabled on this station.');
        const response=await options.withPlayerOwner(req,Object.freeze({...s}),now,path==='/api/player/sign-out'?'detach':'resolve',async scope=>{
          let player=scope.player;
          if(path==='/api/player/name') {
            const changed=await scope.changeName(body!.displayName);
            if('error' in changed)return{status:changed.error.status,body:{error:{code:changed.error.code,message:changed.error.message}}};
            player=changed.player;
          }
          if(path==='/api/player/sign-in'&&player.accountId===null)throw new ApiError(401,'ACCOUNT_SESSION_REQUIRED','Finish signing in first.');
          return{status:200,body:{player:await profile(req,player,now,scope.attempts)}};
        });
        json(res,response.status,response.body);return true;
      }
      // Check the displayed account before binding/importing a player or charging
      // a name change. The assertion never selects or grants an identity.
      if(path==='/api/player'||path==='/api/player/name'||path==='/api/player/sign-in')await assertExpectedAccount(req);
      if(path==='/api/player/sign-out') {
        object(await readJson(req),[]);
        if(options.getAccount && await options.getAccount(req)) throw new ApiError(409,'SIGN_OUT_FIRST','Finish signing out before changing player.');
        const existing=await community.ensureGuest(s.id,now);
        if(existing.accountId===null) {
          if(existing.legacySessionId===s.id && sessions.listProgress) {
            await community.importLegacy(existing.id,await sessions.listProgress(s.id));
            await community.finishLegacyImport(existing.id,s.id);
          }
          json(res,200,{player:await profile(req,existing,now)});return true;
        }
        const p=await community.detachAccount(s.id,now);json(res,200,{player:await profile(req,p,now)});return true;
      }
      if(path==='/api/player/sign-in' && !accountConfiguration.enabled) {
        throw new ApiError(409,'ACCOUNT_UNAVAILABLE','Accounts are not enabled on this station.');
      }
      const p=await resolvePlayer(req,s.id,now);
      if(path==='/api/player/name') {
        const body=object(await readJson(req),['displayName']);
        if(!await community.consumeNameChange(p.id,now)) throw new ApiError(429,'NAME_RATE_LIMIT','Please wait before changing your station name again.');
        const updated=await community.setName(p.id,body.displayName,now);
        json(res,200,{player:await profile(req,updated,now)});return true;
      }
      if(path==='/api/player/sign-in') {
        object(await readJson(req),[]);
        if(p.accountId===null) throw new ApiError(401,'ACCOUNT_SESSION_REQUIRED','Finish signing in first.');
      }
      json(res,200,{player:await profile(req,p,now)});return true;
    },
  };
}
