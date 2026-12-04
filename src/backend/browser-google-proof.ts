// Optional server-only BFF Google coordinator. No routes/providers are installed.
import {createHash,createHmac} from 'node:crypto';
import type {Session} from '@supabase/supabase-js';
import {AppleBudget} from './apple-budget.js';
import {GoogleProviderBootstrap,ProviderBootstrapError,readPrivateBffProviderSession,type GoogleBootstrapOptions,type ProviderBootstrapContext} from './provider-session-bootstrap.js';
import {ProviderSessionStore,type ProviderIdentityGuard} from './provider-session-store.js';
import {providerHash,providerUuid,providerChallengeHash,readProviderAccountAuthority,readProviderSessionFacts} from './provider-session-policy.js';
import {PostgresProgressStore} from './postgres-store.js';
import type {PostgresQuery} from './postgres-database.js';
import {CommunityStore} from './community-store.js';
import {privateBrowserCommunityDatabase} from './browser-provider-progress.js';
import {AUTH_PROVIDER_CONTEXT_MS,type AuthProviderContextCookie,type AuthProviderFlowProof} from './auth-cookies.js';
import {ApiError} from './types.js';

export interface BrowserGoogleProofOptions extends GoogleBootstrapOptions{readonly contextSecret:string}
export interface BrowserGoogleContextInput{
 readonly origin:string;readonly seed:Readonly<AuthProviderContextCookie>;readonly gameToken:string;readonly suppliedGameCookie:boolean;
 /** Already captured expected account assertion; this callback only rejects,
  * never chooses/claims an account and must return synchronously. */
 readonly assertIdentity:(identity:Readonly<{userId:string;sessionId?:string}>)=>undefined;
}
const changed=()=>new ApiError(409,'PLAYER_CHANGED','The sign-in context changed. Start sign-in again.');
const invalid=()=>new ApiError(400,'AUTH_FLOW_EXPIRED','Start provider sign-in again in this browser.');
function raw(tx:PostgresQuery){return new PostgresProgressStore({query:tx.query.bind(tx),withTransaction:async work=>work(tx),transaction:async statements=>{const out:Record<string,unknown>[][]=[];for(const statement of statements)out.push(await tx.query(statement.sql,statement.parameters));return out;}});}
export class BrowserGoogleProof{
 readonly #options:Readonly<BrowserGoogleProofOptions>;
 readonly #bootstrap:GoogleProviderBootstrap;
 constructor(options:BrowserGoogleProofOptions){
  const allowed=['database','supabaseUrl','publishableKey','bindingSecret','audience','scope','configurationHash','proof','fetchImpl','clock','contextSecret'];
  const fields=options&&typeof options==='object'&&!Array.isArray(options)?Object.getOwnPropertyDescriptors(options):undefined;
  if(!fields||Reflect.ownKeys(options).some(key=>typeof key!=='string'||!allowed.includes(key))||Object.values(fields).some(field=>!Object.hasOwn(field,'value'))
    ||allowed.filter(key=>!['fetchImpl','clock'].includes(key)).some(key=>!Object.hasOwn(fields,key))
    ||typeof fields.contextSecret?.value!=='string'||Buffer.byteLength(fields.contextSecret.value)<32||Buffer.byteLength(fields.contextSecret.value)>1024)throw new TypeError('A stable purpose-separated BFF context key is required.');
  this.#options=Object.freeze({...options});this.#bootstrap=new GoogleProviderBootstrap(this.#options);
 }
 matches(project:string,key:string,configurationHash:string):boolean{return project===this.#options.supabaseUrl&&key===this.#options.publishableKey&&configurationHash===this.#options.configurationHash;}
 private now(){const now=this.#options.clock?.()??new Date();if(!(now instanceof Date)||!Number.isSafeInteger(now.getTime())||now.getTime()<=0)throw invalid();return now;}
 private store(budget:AppleBudget){return new ProviderSessionStore(this.#options.database.forBudget(budget),{bindingSecret:this.#options.bindingSecret,clock:()=>this.now()});}
 /** Existing fixed browser limiter keyspaces. No user or score authority. */
 async consume(key:string,limit:number,seconds:number,budget:AppleBudget):Promise<boolean>{return raw(this.#options.database.forBudget(budget)).consumeRateLimit(key,limit,seconds,this.now());}
 private async context(input:BrowserGoogleContextInput,budget:AppleBudget){
  const origin=input.origin,seed=Object.freeze({...input.seed}),assertIdentity=input.assertIdentity;
  let parsed:URL;try{parsed=new URL(origin);}catch{throw invalid();}
  if(parsed.origin!==origin||parsed.username||parsed.password||!['http:','https:'].includes(parsed.protocol)||typeof assertIdentity!=='function'||typeof input.gameToken!=='string'||typeof input.suppliedGameCookie!=='boolean'
    ||seed.version!==1||!/^[A-Za-z0-9_-]{43}$/.test(seed.seed)||Buffer.from(seed.seed,'base64url').toString('base64url')!==seed.seed||!Number.isSafeInteger(seed.expiresAt)||seed.expiresAt<=this.now().getTime()||seed.expiresAt>this.now().getTime()+AUTH_PROVIDER_CONTEXT_MS)throw invalid();
  const db=this.#options.database.forBudget(budget),session=await raw(db).findSession(input.gameToken,this.now());
  if(input.suppliedGameCookie&&!session)throw new ApiError(401,'SESSION_REQUIRED','Reconnect this installation before signing in.');
  const player=session?await new CommunityStore(privateBrowserCommunityDatabase(db)).playerForSession(session.id):null;
  if(player?.mergedInto||player?.accountId!=null&&(!player.accountId.startsWith('supabase:')||!providerUuid(player.accountId.slice(9))))throw changed();
  const bound=player?Object.freeze({...player}):null,expires=session?Date.parse(session.expiresAt):undefined;
  const contextHash=createHmac('sha256',this.#options.contextSecret).update('ghost-signal:browser:google-proof-context:v1\0')
   .update(JSON.stringify([origin,seed.seed,seed.expiresAt,this.#options.configurationHash,session?.id??null,bound?.id??null,bound?bound.accountId===null?'guest':'member':'unmapped',bound?.accountId??null])).digest('hex');
  const guard:ProviderIdentityGuard=async tx=>{
   budget.assert();
   if(bound?.accountId){await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['gs-account:'+bound.accountId]);const account=await readProviderAccountAuthority(tx,bound.accountId.slice(9));if(!account?.accountActive||!account.confirmed)throw changed();}
   if(bound)await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['gs-player:'+bound.id]);
   if(session){const rows=await tx.query('SELECT expires_at FROM ghost_signal_sessions WHERE id=$1 FOR UPDATE',[session.id]),actual=rows[0]?.expires_at instanceof Date?rows[0].expires_at.getTime():Date.parse(String(rows[0]?.expires_at));if(rows.length!==1||actual!==expires||expires!<=this.now().getTime())throw changed();
    const mapping=await tx.query('SELECT player_id FROM ghost_signal_player_sessions WHERE session_id=$1 FOR UPDATE',[session.id]);if(mapping.length>1||mapping[0]?.player_id!==bound?.id)throw changed();const current=await new CommunityStore(privateBrowserCommunityDatabase(tx)).playerForSession(session.id);if(current?.id!==bound?.id||current?.accountId!==bound?.accountId||current?.mergedInto)throw changed();}
   if(seed.expiresAt<=this.now().getTime()||expires!==undefined&&expires<=this.now().getTime())throw invalid();budget.assert();
  };
  await db.withTransaction(guard);
  const ctx:ProviderBootstrapContext={contextHash,assertContext:guard,assertIdentity:identity=>{
   if(bound?.accountId&&bound.accountId!=='supabase:'+identity.userId)throw changed();const result:unknown=assertIdentity(identity);if(result!==undefined){if(result&&typeof result==='object')void Promise.resolve(result).catch(()=>{});throw changed();}return undefined;
  }};
  return ctx;
 }
 async begin(input:BrowserGoogleContextInput,verifier:string,budget:AppleBudget){
  if(!(budget instanceof AppleBudget)||!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier))throw invalid();
  const ctx=await this.context(input,budget),challenge=createHash('sha256').update(verifier).digest('base64url'),issued=await this.#bootstrap.beginBff(ctx,challenge,budget);
  return Object.freeze({proof:Object.freeze({intent:issued.ticket,contextHash:ctx.contextHash,configurationHash:this.#options.configurationHash}),commitExpiresAt:issued.commitExpiresAt});
 }
 async inspect(input:BrowserGoogleContextInput,proof:Readonly<AuthProviderFlowProof>,verifier:string,budget:AppleBudget):Promise<void>{
  if(!proof||proof.configurationHash!==this.#options.configurationHash||!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier))throw invalid();
  const ctx=await this.context(input,budget);if(ctx.contextHash!==proof.contextHash)throw changed();
  const state=await this.store(budget).inspect(proof.intent,{contextHash:ctx.contextHash,provider:'google',audience:this.#options.audience,configurationHash:this.#options.configurationHash,kind:'bff_pkce',challengeHash:providerChallengeHash(createHash('sha256').update(verifier).digest('base64url'))},ctx.assertContext);
  if(!['created','bound'].includes(state.phase))throw invalid();
 }
 async complete(input:BrowserGoogleContextInput,proof:Readonly<AuthProviderFlowProof>,code:string,verifier:string,budget:AppleBudget):Promise<{status:'uncertain'}|{status:'completed';session:Session}>{
  if(!(budget instanceof AppleBudget)||!proof||!providerHash(proof.contextHash)||proof.configurationHash!==this.#options.configurationHash)throw invalid();
  const ctx=await this.context(input,budget);if(ctx.contextHash!==proof.contextHash)throw changed();
  try{
   const result=await this.#bootstrap.completeBff({ticket:proof.intent,code,verifier},ctx,budget);if(result.status!=='completed')return{status:'uncertain'};
   const session=readPrivateBffProviderSession(result.session),encoded=session.access_token.split('.')[1],bytes=Buffer.from(encoded,'base64url');if(bytes.toString('base64url')!==encoded)throw invalid();const claims=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
   if(!providerUuid(claims.sub)||!providerUuid(claims.session_id)||claims.sub!==session.user.id||!Number.isSafeInteger(claims.exp)||!Number.isSafeInteger(claims.exp*1000))throw invalid();
   const principal={userId:claims.sub,sessionId:claims.session_id,accessExpiresAt:claims.exp*1000},store=this.store(budget),expected={contextHash:ctx.contextHash,provider:'google' as const,audience:this.#options.audience,configurationHash:this.#options.configurationHash,kind:'bff_pkce' as const,challengeHash:providerChallengeHash(createHash('sha256').update(verifier).digest('base64url'))};
   const guard:ProviderIdentityGuard=async tx=>{await ctx.assertContext(tx);const facts=await readProviderSessionFacts(tx,principal.userId,principal.sessionId);if(!facts?.live||!facts.confirmed||facts.methods.some(value=>['recovery','otp','magiclink'].includes(value))||principal.accessExpiresAt<=this.now().getTime())throw changed();};
   const current=await store.bffStatus(proof.intent,expected,guard,principal);if(current.status!=='verified')return{status:'uncertain'};
   return{status:'completed',session};
  }catch(error){if(error instanceof ApiError)throw error;if(error instanceof ProviderBootstrapError&&error.code==='PROVIDER_IDENTITY_CONFLICT')throw changed();return{status:'uncertain'};}
 }
}
