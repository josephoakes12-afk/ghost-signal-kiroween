// Optional request-bound browser session/privacy lifecycle. No runtime install.
import { CommunityStore } from './community-store.js';
import { PostgresProgressStore } from './postgres-store.js';
import type { PostgresQuery } from './postgres-database.js';
import type { AccountAuthority,AccountTransactionGuard } from './account-controls.js';
import type { IncomingMessage } from 'node:http';
import type { PrivateBrowserAuthority } from './supabase-auth.js';
import type { SessionRecord } from './repository.js';
import {cookieToken,type WithSessionOwner} from './server.js';
import { capturePrivateBrowserAuthority,assertPrivateBrowserAccount,privateBrowserCommunityDatabase,type BrowserProviderProgressOptions } from './browser-provider-progress.js';
import { captureProviderAccountPolicy,providerAccountAuthority } from './provider-account-authority.js';
import { providerHash } from './provider-session-policy.js';
import { ApiError } from './types.js';

export type BrowserSessionLifecycleOptions=Omit<BrowserProviderProgressOptions,'playerBindingSecret'>&{secureCookies?:boolean};
export interface BrowserPrivacyOwner {readonly guard:AccountTransactionGuard;readonly authority:Readonly<AccountAuthority>;readonly preserveGuestInstallation:boolean}
export type CaptureBrowserPrivacyOwner=(req:IncomingMessage,principal:Readonly<PrivateBrowserAuthority>,now:Date)=>Promise<Readonly<BrowserPrivacyOwner>>;
const changed=()=>new ApiError(409,'PLAYER_CHANGED','Your player changed. Reopen the account controls before continuing.');
const missing=()=>new ApiError(401,'SESSION_REQUIRED','Reconnect this installation before continuing.');

function rawIn(tx:PostgresQuery){
  return new PostgresProgressStore({query:tx.query.bind(tx),withTransaction:async work=>work(tx),transaction:async statements=>{
    const rows:Record<string,unknown>[][]=[];for(const statement of statements)rows.push(await tx.query(statement.sql,statement.parameters));return rows;
  }});
}
/** Trusted account/IP quota only, called once by canonical controls in their TX. */
export async function consumeBrowserAccountQuota(tx:PostgresQuery,key:string,limit:number,windowSeconds:number,now:Date):Promise<boolean>{
  return rawIn(tx).consumeRateLimit(key,limit,windowSeconds,now);
}

export function createBrowserProviderSessionLifecycle(options:BrowserSessionLifecycleOptions){
  const{database,getAuthority}=options;
  if(!database||typeof database.query!=='function'||typeof database.withTransaction!=='function'||typeof getAuthority!=='function')throw new TypeError('Browser lifecycle needs fixed transactional dependencies.');
  const policy=captureProviderAccountPolicy({store:options.policy,configurationHash:options.configurationHash,...(options.clock?{clock:options.clock}:{})})!;
  const clock=policy.clock??(()=>new Date()),outside=new CommunityStore(privateBrowserCommunityDatabase(database));
  const fresh=()=>{const now=clock();if(!(now instanceof Date)||!Number.isSafeInteger(now.getTime())||now.getTime()<=0)throw missing();return now;};
  const cookieName=options.secureCookies===false?'gs_session':'__Host-gs_session';
  async function capture(session:Readonly<SessionRecord>|null){
    if(!session)return{session:null,source:null,expires:undefined};
    const copy=Object.freeze({...session}),expires=Date.parse(copy.expiresAt);
    if(!providerHash(copy.id)||!Number.isSafeInteger(expires)||expires<=0)throw missing();
    const source=await outside.playerForSession(copy.id);
    if(source?.mergedInto)throw changed();
    return{session:copy,source:source?Object.freeze({...source}):null,expires};
  }
  function capturedGuard(bound:Awaited<ReturnType<typeof capture>>,principal:Readonly<PrivateBrowserAuthority>|null){
    return async(tx:PostgresQuery)=>{
      const{session,source,expires}=bound;if(!session)return;
      if(source)await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['gs-player:'+source.id]);
      const raw=await tx.query('SELECT expires_at FROM ghost_signal_sessions WHERE id=$1 FOR UPDATE',[session.id]);
      const actualExpires=raw[0]?.expires_at instanceof Date?raw[0].expires_at.getTime():Date.parse(String(raw[0]?.expires_at));
      if(raw.length!==1||actualExpires!==expires||expires!<=fresh().getTime())throw missing();
      const mappings=await tx.query('SELECT player_id FROM ghost_signal_player_sessions WHERE session_id=$1 FOR UPDATE',[session.id]);
      if(mappings.length>1||mappings[0]?.player_id!==source?.id)throw changed();
      const current=await new CommunityStore(privateBrowserCommunityDatabase(tx)).playerForSession(session.id);
      if(current?.id!==source?.id||current?.accountId!==source?.accountId||current?.mergedInto)throw changed();
      if(source?.accountId&&!principal)throw new ApiError(401,'ACCOUNT_SESSION_REQUIRED','Sign in again to manage this account installation.');
      if(source?.accountId&&source.accountId!==principal?.accountId)throw changed();
    };
  }
  const withSessionOwner:WithSessionOwner=async(req,input,now)=>{
    const{operation,token:capturedToken,rateKey}=input,capturedSession=input.session?Object.freeze({...input.session}):null;
    if(!['connect','remove'].includes(operation)||typeof capturedToken!=='string'||rateKey!==undefined&&!providerHash(rateKey))throw changed();
    if(operation==='remove'&&!capturedSession)throw missing();
    const principal=capturePrivateBrowserAuthority(await getAuthority(req));assertPrivateBrowserAccount(req.headers['x-ghost-account'],principal);
    const bound=await capture(capturedSession),guard=capturedGuard(bound,principal),authority=principal?providerAccountAuthority({...principal,...(bound.expires===undefined?{}:{installationExpiresAt:bound.expires})},policy):undefined;
    return database.withTransaction(async tx=>{
      await authority?.prelock(tx);await guard(tx);await authority?.assert(tx);
      const raw=rawIn(tx),community=new CommunityStore(privateBrowserCommunityDatabase(tx));
      if(operation==='remove'){
        await community.removeSession(bound.session!.id);await raw.deleteSession(bound.session!.id);
        await authority?.assert(tx);authority?.assertDeadlines?.();
        if(bound.expires!<=fresh().getTime())throw missing();
        return{operation:'remove',deleted:true};
      }
      let token=capturedToken,session=bound.session;
      if(!session){
        if(rateKey&&!await raw.consumeRateLimit(rateKey,30,3600,now)){
          await guard(tx);await authority?.assert(tx);
          throw new ApiError(429,'RATE_LIMITED','Too many requests. Try again later.');
        }
        ({token,session}=await raw.createSession(now));
      }
      await guard(tx);await authority?.assert(tx);
      if(Date.parse(session.expiresAt)<=fresh().getTime())throw missing();
      return{operation:'connect',token,session:Object.freeze({...session}),existingSession:bound.session!==null};
    },{isolation:'read committed'});
  };
  const capturePrivacy:CaptureBrowserPrivacyOwner=async(req,value,now)=>{
    const principal=capturePrivateBrowserAuthority(value);if(!principal)throw changed();assertPrivateBrowserAccount(req.headers['x-ghost-account'],principal);
    const token=cookieToken(req,cookieName);
    const session=await rawIn(database).findSession(token,now),bound=await capture(session);
    if(bound.source?.accountId&&bound.source.accountId!==principal.accountId)throw changed();
    const guard=capturedGuard(bound,principal),authority=providerAccountAuthority({...principal,...(bound.expires===undefined?{}:{installationExpiresAt:bound.expires})},policy);
    return Object.freeze({guard,authority,preserveGuestInstallation:!bound.source?.accountId});
  };
  return Object.freeze({withSessionOwner,capturePrivacy});
}
