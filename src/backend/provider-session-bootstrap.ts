// Inactive identity-only Google bootstrap + trusted BFF exchange. No route, flags,
// cookie/session replacement, guest claim, public name or runtime installation.
import { createHash } from 'node:crypto';
import { createClient, type Session, type User } from '@supabase/supabase-js';
import { AppleBudget } from './apple-budget.js';
import { AppleBoundedDatabase } from './apple-database.js';
import { GoogleProviderProofVerifier } from './google-provider-proof.js';
import { ProviderSessionStore, type ProviderIdentityGuard } from './provider-session-store.js';
import { createProviderSessionProofVerifier, providerChallengeHash, providerHash, providerText, providerUuid,
  readPrivatePkcePreflight, readProviderSessionFacts, type ProviderProofClaims } from './provider-session-policy.js';
import type { PostgresQuery } from './postgres-database.js';

export class ProviderBootstrapError extends Error {
  constructor(readonly code:'PROVIDER_IDENTITY_INVALID'|'PROVIDER_IDENTITY_CONFLICT'|'PROVIDER_BOOTSTRAP_UNAVAILABLE'){
    super(code==='PROVIDER_IDENTITY_CONFLICT'?'The verified account changed. Reconnect before continuing.':'Provider sign-in could not be confirmed.');this.name='ProviderBootstrapError';
  }
}
const invalid=()=>new ProviderBootstrapError('PROVIDER_IDENTITY_INVALID');
const conflict=()=>new ProviderBootstrapError('PROVIDER_IDENTITY_CONFLICT');
const unavailable=()=>new ProviderBootstrapError('PROVIDER_BOOTSTRAP_UNAVAILABLE');
function own(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();const out:Record<string,unknown>=Object.create(null);
  for(const [name,d]of Object.entries(Object.getOwnPropertyDescriptors(value))){if(!Object.hasOwn(d,'value'))throw invalid();out[name]=d.value;}return out;
}
function publicKey(value:unknown):value is string{
  if(typeof value!=='string'||value.length>2048)return false;if(/^sb_publishable_[A-Za-z0-9_-]+$/.test(value))return true;
  try{return value.split('.').length===3&&JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(value.split('.')[1],'base64url'))).role==='anon';}catch{return false;}
}
function claims(token:string,now:Date){
  if(typeof token!=='string'||token.length<20||token.length>4096||!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token))throw invalid();
  let c:Record<string,unknown>;try{const p=token.split('.')[1],b=Buffer.from(p,'base64url');if(b.toString('base64url')!==p)throw invalid();c=own(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b)));}catch{throw invalid();}
  if(!providerUuid(c.sub)||!providerUuid(c.session_id)||c.role!=='authenticated'||c.is_anonymous===true||!Number.isSafeInteger(c.exp)||Number(c.exp)*1000<=now.getTime()
    ||!(c.aud==='authenticated'||Array.isArray(c.aud)&&c.aud.includes('authenticated'))
    ||(c.nbf!==undefined&&(!Number.isSafeInteger(c.nbf)||Number(c.nbf)*1000>now.getTime()))
    ||Array.isArray(c.amr)&&c.amr.some(v=>v&&typeof v==='object'&&['recovery','otp','magiclink'].includes(v.method)))throw invalid();
  return{userId:c.sub,sessionId:c.session_id,tokenExpiresAt:Number(c.exp)*1000};
}
function googleSubject(user:User):{subject:string;identityId:string}{
  if(!Array.isArray(user.identities)||user.identities.length>32)throw conflict();
  const rows=user.identities.map(own).filter(x=>x.provider==='google');if(rows.length!==1)throw conflict();const r=rows[0];
  if(r.user_id!==user.id||!providerUuid(r.identity_id)||!providerText(r.id))throw conflict();
  if(r.identity_data!==undefined){const data=own(r.identity_data);if(Object.hasOwn(data,'sub')&&data.sub!==r.id)throw conflict();}return{subject:r.id,identityId:r.identity_id as string};
}
export interface ProviderBootstrapContext {
  /** Server-derived genuine installation/HttpOnly flow binding, never body JSON. */
  contextHash:string;
  assertContext:ProviderIdentityGuard;
  /** Synchronous captured account/player assertion. Must not claim/import/name. */
  assertIdentity:(identity:Readonly<{userId:string;sessionId?:string}>)=>undefined;
}
function context(input:ProviderBootstrapContext):ProviderBootstrapContext{
  const v=own(input);if(Object.keys(v).sort().join(',')!=='assertContext,assertIdentity,contextHash'||!providerHash(v.contextHash)
    ||typeof v.assertContext!=='function'||typeof v.assertIdentity!=='function')throw invalid();
  return Object.freeze({contextHash:v.contextHash,assertContext:v.assertContext as ProviderIdentityGuard,assertIdentity:v.assertIdentity as ProviderBootstrapContext['assertIdentity']});
}
function assertIdentity(ctx:ProviderBootstrapContext,identity:Readonly<{userId:string;sessionId?:string}>):void{
  const result:unknown=ctx.assertIdentity(identity);
  if(result!==undefined){
    // TypeScript's void callbacks otherwise permit an accidental async guard.
    // Fail before any bind/write and drain rejection without trusting its result.
    if(result&&typeof result==='object')void Promise.resolve(result).catch(()=>{});
    throw invalid();
  }
}
export interface GoogleBootstrapOptions {
  database:AppleBoundedDatabase;
  supabaseUrl:string;publishableKey:string;bindingSecret:string;
  audience:string;scope:string;configurationHash:string;
  proof:GoogleProviderProofVerifier;
  /** Trusted synthetic transport only; destination/path/method checks stay fixed. */
  fetchImpl?:typeof fetch;
  clock?:()=>Date;
}
interface PrivateIdentity {userId:string;sessionId:string;subject:string;identityId:string;tokenExpiresAt:number}
declare const sessionBrand:unique symbol;
export interface PrivateBffProviderSession {readonly [sessionBrand]:true}
const sessions=new WeakMap<object,{session:Session;createdAt:number}>();
/** Trusted web cookie adapter only. The opaque handle serializes to{}; do not
 * expose these raw fields in JSON, logs, ordinary DB rows or native responses. */
export function readPrivateBffProviderSession(handle:PrivateBffProviderSession):Session{
  const value=handle&&sessions.get(handle);if(!value)throw invalid();sessions.delete(handle);
  if(performance.now()-value.createdAt>30_000)throw invalid();return structuredClone(value.session);
}

export class GoogleProviderBootstrap {
  readonly #options:GoogleBootstrapOptions;
  constructor(options:GoogleBootstrapOptions){
    let origin:URL;try{origin=new URL(options.supabaseUrl);}catch{throw new TypeError('Use an explicit canonical Auth project.');}
    if(origin.protocol!=='https:'||origin.origin!==options.supabaseUrl||!publicKey(options.publishableKey)
      ||!(options.database instanceof AppleBoundedDatabase)||!(options.proof instanceof GoogleProviderProofVerifier)
      ||typeof options.bindingSecret!=='string'||Buffer.byteLength(options.bindingSecret)<32||Buffer.byteLength(options.bindingSecret)>1024
      ||!providerText(options.audience)||!providerText(options.scope)||!providerHash(options.configurationHash)
      ||options.fetchImpl!==undefined&&typeof options.fetchImpl!=='function'||options.clock!==undefined&&typeof options.clock!=='function')throw new TypeError('Explicit inactive Google bootstrap dependencies are required.');
    this.#options=Object.freeze({...options});
  }
  private now(){const now=this.#options.clock?.()??new Date();if(!(now instanceof Date)||!Number.isFinite(now.getTime()))throw invalid();return now;}
  private store(budget:AppleBudget){return new ProviderSessionStore(this.#options.database.forBudget(budget),{bindingSecret:this.#options.bindingSecret,clock:()=>this.now()});}
  private sdk(budget:AppleBudget,verifier?:string){
    const origin=this.#options.supabaseUrl,memory=new Map<string,string>(),key='ghost-provider-proof-private';
    // auth-js storage helpers JSON-decode verifier values. The BFF captures the
    // raw verifier separately; seed its private legacy slot in that exact format.
    if(verifier!==undefined)memory.set(key+'-code-verifier',JSON.stringify(verifier));
    const transport:typeof fetch=async(input,init)=>{
      const url=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url),method=init?.method??'GET';
      if(url.origin!==origin||url.hash||!(url.pathname==='/auth/v1/user'&&!url.search&&method==='GET'
        ||verifier!==undefined&&url.pathname==='/auth/v1/token'&&url.search==='?grant_type=pkce'&&method==='POST'))throw unavailable();
      budget.assert();try{return await(this.#options.fetchImpl??fetch)(input,{...init,redirect:'error',cache:'no-store',signal:AbortSignal.any([budget.signal(),...(init?.signal?[init.signal]:[])])});}
      catch{return Response.json({error_code:'request_timeout'},{status:400});} // Suppress SDK automatic fetch retries.
    };
    return createClient(origin,this.#options.publishableKey,{auth:{flowType:'pkce',storageKey:key,autoRefreshToken:false,persistSession:true,detectSessionInUrl:false,
      storage:{getItem:k=>memory.get(k)??null,setItem:(k,v)=>{memory.set(k,v);},removeItem:k=>{memory.delete(k);}}},global:{fetch:transport}});
  }
  private async identity(accessToken:string,budget:AppleBudget):Promise<PrivateIdentity>{
    const c=claims(accessToken,this.now());let response:Awaited<ReturnType<ReturnType<GoogleProviderBootstrap['sdk']>['auth']['getUser']>>;
    try{response=await this.sdk(budget).auth.getUser(accessToken);budget.assert();}catch{throw unavailable();}
    if(response.error){if(response.error.code==='request_timeout'||response.error.status===undefined||response.error.status>=500||response.error.status===429)throw unavailable();throw invalid();}
    const u=response.data.user;if(!u||u.id!==c.userId||u.is_anonymous===true||typeof u.email!=='string'||!u.email_confirmed_at||!Number.isFinite(Date.parse(u.email_confirmed_at)))throw invalid();
    return Object.freeze({...c,...googleSubject(u)});
  }
  private guard(ctx:ProviderBootstrapContext,captured:Readonly<{userId:string;sessionId?:string;tokenExpiresAt?:number}>,providerExpiresAt?:number):ProviderIdentityGuard{
    return async tx=>{
      assertIdentity(ctx,{userId:captured.userId,...(captured.sessionId?{sessionId:captured.sessionId}:{})});await ctx.assertContext(tx);
      if(captured.sessionId){const f=await readProviderSessionFacts(tx,captured.userId,captured.sessionId);
        if(!f?.live||!f.confirmed||f.methods.some(x=>['recovery','otp','magiclink'].includes(x)))throw invalid();}
      if(captured.tokenExpiresAt!==undefined&&captured.tokenExpiresAt<=this.now().getTime()
        ||providerExpiresAt!==undefined&&providerExpiresAt<=this.now().getTime())throw invalid();
    };
  }
  private owner(identity:Readonly<{userId:string;sessionId?:string;subject:string;identityId:string}>){
    return{userId:identity.userId,...(identity.sessionId?{sessionId:identity.sessionId}:{}),subject:identity.subject,identityId:identity.identityId,provider:'google' as const,audience:this.#options.audience,scope:this.#options.scope,configurationHash:this.#options.configurationHash};
  }
  async begin(input:ProviderBootstrapContext,budget=new AppleBudget()){
    const ctx=context(input);return this.store(budget).issue({contextHash:ctx.contextHash,provider:'google',audience:this.#options.audience,configurationHash:this.#options.configurationHash,kind:'native_nonce'},ctx.assertContext);
  }
  async beginBff(input:ProviderBootstrapContext,pkceChallenge:string,budget=new AppleBudget()){
    const ctx=context(input);return this.store(budget).issue({contextHash:ctx.contextHash,provider:'google',audience:this.#options.audience,configurationHash:this.#options.configurationHash,kind:'bff_pkce',pkceChallenge},ctx.assertContext);
  }
  /** The client SDK's exact known Auth result is verified twice. This function
   * never invokes another native grant, claims guest data or replaces cookies. */
  async completeNative(input:{ticket:string;rawNonce:string;identityToken:string;accessToken:string},source:ProviderBootstrapContext,budget=new AppleBudget()){
    const captured=own(input),ctx=context(source);if(Object.keys(captured).sort().join(',')!=='accessToken,identityToken,rawNonce,ticket'
      ||typeof captured.ticket!=='string'||typeof captured.rawNonce!=='string'||typeof captured.identityToken!=='string'||typeof captured.accessToken!=='string')throw invalid();
    const store=this.store(budget),inspection=await store.inspect(captured.ticket,{contextHash:ctx.contextHash,provider:'google',audience:this.#options.audience,configurationHash:this.#options.configurationHash,kind:'native_nonce',challengeHash:providerChallengeHash(captured.rawNonce)},ctx.assertContext);
    if(inspection.phase==='cancelled')throw invalid();
    if(inspection.phase==='uncertain')return{status:'uncertain' as const};
    const token=captured.accessToken,first=await this.identity(token,budget.child(4000));assertIdentity(ctx,{userId:first.userId,sessionId:first.sessionId});
    const verified=await this.#options.proof.verify(captured.identityToken,{audience:this.#options.audience,subject:first.subject,rawNonce:captured.rawNonce,now:this.now()},budget.child(5000));
    const owner=this.owner(first),guard=this.guard(ctx,first,verified.expiresAt*1000);
    await store.bind(captured.ticket,ctx.contextHash,owner,guard,'native_nonce');
    const mark=await store.markMayHaveSent(captured.ticket,ctx.contextHash,owner,guard);
    if(!mark.exchangeAllowed&&!['may_have_sent','completed'].includes(mark.phase))return{status:'uncertain' as const};
    try{
      const final=await this.identity(token,budget.child(4000));if(final.userId!==first.userId||final.sessionId!==first.sessionId||final.subject!==first.subject||final.identityId!==first.identityId)throw conflict();assertIdentity(ctx,{userId:final.userId,sessionId:final.sessionId});
      if(verified.expiresAt*1000<=this.now().getTime()||this.now().getTime()-verified.issuedAt*1000>300_000)throw invalid();
      const mint=createProviderSessionProofVerifier(async():Promise<ProviderProofClaims>=>({...owner,sessionId:first.sessionId,challengeHash:providerChallengeHash(captured.rawNonce as string),evidenceHash:createHash('sha256').update(captured.identityToken as string).digest('hex'),issuedAt:verified.issuedAt*1000}));
      const proof=await mint(undefined);
      try{return await store.complete(captured.ticket,ctx.contextHash,proof,guard);}
      catch{budget.assert();return await store.complete(captured.ticket,ctx.contextHash,proof,guard);} // Exact known response only; no provider/SDK re-exchange.
    }catch(error){try{await store.markUncertain(captured.ticket,ctx.contextHash);}catch{/* Durable send marker never permits a new native grant. */}if(error instanceof ProviderBootstrapError)throw error;return{status:'uncertain' as const};}
  }
  /** Existing BFF owns verifier/code and cookie context. Preflight is private
   * before the ONE SDK exchange; actual response identifies S, never latest user. */
  async completeBff(input:{ticket:string;code:string;verifier:string},source:ProviderBootstrapContext,budget=new AppleBudget()):Promise<{status:'uncertain'}|{status:'completed';session:PrivateBffProviderSession}>{
    const captured=own(input),ctx=context(source);if(Object.keys(captured).sort().join(',')!=='code,ticket,verifier'||typeof captured.ticket!=='string'
      ||typeof captured.code!=='string'||typeof captured.verifier!=='string'||!/^[A-Za-z0-9._~-]{43,128}$/.test(captured.verifier))throw invalid();
    const challenge=createHash('sha256').update(captured.verifier).digest('base64url'),db=this.#options.database.forBudget(budget),store=this.store(budget);
    const inspection=await store.inspect(captured.ticket,{contextHash:ctx.contextHash,provider:'google',audience:this.#options.audience,configurationHash:this.#options.configurationHash,kind:'bff_pkce',challengeHash:providerChallengeHash(challenge)},ctx.assertContext);
    if(inspection.phase!=='created'&&inspection.phase!=='bound')return{status:'uncertain'};
    const before=await readPrivatePkcePreflight(db,captured.code,challenge);if(!before||before.provider!=='google')throw conflict();assertIdentity(ctx,{userId:before.userId});
    const owner=this.owner({userId:before.userId,subject:before.subject,identityId:before.identityId}),guard=this.guard(ctx,{userId:before.userId});
    await store.bind(captured.ticket,ctx.contextHash,owner,guard,'bff_pkce');
    if(!(await store.markMayHaveSent(captured.ticket,ctx.contextHash,owner,guard)).exchangeAllowed)return{status:'uncertain'};
    let session:Session|undefined;
    try{
      const exchanged=await this.sdk(budget.child(5000),captured.verifier).auth.exchangeCodeForSession(captured.code);
      if(exchanged.error||!exchanged.data.session||exchanged.data.user?.id!==before.userId)throw invalid();session=exchanged.data.session;
      const identity=await this.identity(session.access_token,budget.child(4000));if(identity.userId!==before.userId||identity.subject!==before.subject||identity.identityId!==before.identityId)throw conflict();assertIdentity(ctx,{userId:identity.userId,sessionId:identity.sessionId});
      const completedOwner=this.owner(identity),finalGuard=this.guard(ctx,identity);
      const mint=createProviderSessionProofVerifier(async():Promise<ProviderProofClaims>=>({...completedOwner,sessionId:identity.sessionId,challengeHash:providerChallengeHash(challenge),evidenceHash:createHash('sha256').update(JSON.stringify([before.flowId,identity.userId,identity.sessionId,createHash('sha256').update(session!.access_token).digest('hex')])).digest('hex'),issuedAt:this.now().getTime()}));
      const proof=await mint(undefined);try{await store.complete(captured.ticket,ctx.contextHash,proof,finalGuard);}catch{budget.assert();await store.complete(captured.ticket,ctx.contextHash,proof,finalGuard);}
      // The BFF only needs Supabase's session. Never carry optional upstream
      // Google access/refresh credentials into the cookie handoff capability.
      const {provider_token:_upstreamAccess,provider_refresh_token:_upstreamRefresh,...supabaseSession}=session;
      const handle=Object.freeze(Object.create(null)) as PrivateBffProviderSession;sessions.set(handle,{session:structuredClone(supabaseSession),createdAt:performance.now()});return{status:'completed',session:handle};
    }catch(error){try{await store.markUncertain(captured.ticket,ctx.contextHash);}catch{/* No blind code retry/guessing an issued session. */}if(error instanceof ProviderBootstrapError&&error.code==='PROVIDER_IDENTITY_CONFLICT')throw error;return{status:'uncertain'};}
  }
}
