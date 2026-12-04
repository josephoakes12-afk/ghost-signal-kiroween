// Optional Google proof-intent HTTP application boundary. No runtime factory
// installs it, no provider/SDK grant is invoked here and no player is claimed.
import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {AppleBudget} from './apple-budget.js';
import {AppleBoundedDatabase} from './apple-database.js';
import {PostgresAccountControls} from './account-controls.js';
import {createNativeIdentityVerifier,requireNativeAccount,type NativeIdentity} from './native-identity.js';
import {GoogleProviderBootstrap,ProviderBootstrapError,type GoogleBootstrapOptions,type ProviderBootstrapContext} from './provider-session-bootstrap.js';
import {ProviderSessionStore,type ProviderIdentityGuard} from './provider-session-store.js';
import {PROVIDER_INTENT_MS,ProviderOperationInvalid,providerChallengeHash,providerUuid,readProviderAccountAuthority,readProviderSessionFacts} from './provider-session-policy.js';
import {CommunityStore,type CommunityPlayer} from './community-store.js';
import {privateBrowserCommunityDatabase} from './browser-provider-progress.js';
import {PostgresProgressStore} from './postgres-store.js';
import type {PostgresQuery} from './postgres-database.js';
import {nativeProviderStartResponse,nativeProviderPendingResponse,nativeProviderTimestamp,type NativeProviderRequest} from './native-provider-http-wire.js';
import {ApiError} from './types.js';

export interface NativeGoogleHttpOptions extends Omit<GoogleBootstrapOptions,'bindingSecret'>{
  readonly providerBindingSecret:string;readonly accountBindingSecret:string;
  /** Stable, purpose-separated from an existing stable player binding key;
   * never use the rotating installation envelope key. */
  readonly contextSecret:string;
}
interface Input{
  readonly request:NativeProviderRequest;
  readonly installation?:Readonly<{token:string;expiresAt:string}>;
  readonly playerAssertion:unknown;readonly accountAssertion:unknown;readonly accessToken:unknown;
  readonly rate:Readonly<{secret:string;ip:string}>;
  readonly bindingFor:(player:CommunityPlayer)=>string;
}
type PrivateIdentity=Readonly<{identity:NativeIdentity;userId:string;sessionId:string;accessExpiresAt:number}>;
const invalid=()=>new ApiError(400,'NATIVE_PROVIDER_MESSAGE_INVALID','The provider message could not be confirmed.');
const changed=()=>new ApiError(409,'PLAYER_CHANGED','The saved provider context changed. Reconnect before continuing.');
const authInvalid=()=>new ApiError(401,'AUTH_SESSION_INVALID','Sign in again to reconnect your account.');
const missing=()=>new ApiError(401,'NATIVE_SESSION_INVALID','Reconnect this installation before continuing.');
function canonicalRaw(tx:PostgresQuery){return new PostgresProgressStore({query:tx.query.bind(tx),withTransaction:async work=>work(tx),transaction:async statements=>{
  const rows:Record<string,unknown>[][]=[];for(const statement of statements)rows.push(await tx.query(statement.sql,statement.parameters));return rows;
}});}
function privateIdentity(identity:NativeIdentity,token:string):PrivateIdentity{
  try{const part=token.split('.')[1],bytes=Buffer.from(part,'base64url');if(bytes.toString('base64url')!==part)throw invalid();const c=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    if(c.sub!==identity.userId||!providerUuid(c.session_id)||!Number.isSafeInteger(c.exp)||!Number.isSafeInteger(c.exp*1000))throw invalid();
    return Object.freeze({identity,userId:identity.userId,sessionId:c.session_id,accessExpiresAt:c.exp*1000});
  }catch{throw authInvalid();}
}

export class NativeGoogleHttp{
  readonly #options:Readonly<NativeGoogleHttpOptions>;
  readonly #bootstrap:GoogleProviderBootstrap;
  constructor(options:NativeGoogleHttpOptions){
    const fields=Object.getOwnPropertyDescriptors(options);
    const allowed=['database','supabaseUrl','publishableKey','providerBindingSecret','accountBindingSecret','contextSecret','audience','scope','configurationHash','proof','fetchImpl','clock'];
    if(Reflect.ownKeys(options).some(key=>typeof key!=='string'||!allowed.includes(key))||Object.values(fields).some(field=>!Object.hasOwn(field,'value'))||!(options.database instanceof AppleBoundedDatabase)
      ||['providerBindingSecret','accountBindingSecret','contextSecret'].some(name=>typeof fields[name]?.value!=='string'||Buffer.byteLength(fields[name].value)<32||Buffer.byteLength(fields[name].value)>1024))throw new TypeError('Fixed bounded Google HTTP dependencies are required.');
    this.#options=Object.freeze({...options});
    this.#bootstrap=new GoogleProviderBootstrap({...options,bindingSecret:options.providerBindingSecret});
  }
  private now(){const value=this.#options.clock?.()??new Date();if(!(value instanceof Date)||!Number.isSafeInteger(value.getTime())||value.getTime()<=0)throw invalid();return value;}
  private store(budget:AppleBudget){return new ProviderSessionStore(this.#options.database.forBudget(budget),{bindingSecret:this.#options.providerBindingSecret,clock:()=>this.now()});}
  private async identity(input:Input,budget:AppleBudget,required=false):Promise<PrivateIdentity|undefined>{
    if(input.accessToken===undefined){if(required||input.accountAssertion!==undefined)throw authInvalid();return undefined;}
    if(typeof input.accessToken!=='string'||!input.accessToken||input.accessToken.length>4096)throw authInvalid();
    const verifier=createNativeIdentityVerifier({supabaseUrl:this.#options.supabaseUrl,publishableKey:this.#options.publishableKey,bindingSecret:this.#options.accountBindingSecret,
      accountControls:new PostgresAccountControls(this.#options.database.forBudget(budget)),fetchImpl:this.#options.fetchImpl});
    const identity=await verifier.verifyWithinBudget(input.accessToken,this.now(),budget.child(4000));
    if(input.accountAssertion!==undefined)requireNativeAccount(identity,input.accountAssertion);
    return privateIdentity(identity,input.accessToken);
  }
  private async context(input:Input,budget:AppleBudget){
    const installation=input.installation;if(!installation)throw missing();
    const db=this.#options.database.forBudget(budget),session=await canonicalRaw(db).findSession(installation.token,this.now());
    if(!session||session.expiresAt!==installation.expiresAt)throw missing();
    const player=await new CommunityStore(privateBrowserCommunityDatabase(db)).playerForSession(session.id);
    if(!player||player.mergedInto||!providerUuid(player.id)||player.accountId!==null&&!/^supabase:[0-9a-f-]{36}$/.test(player.accountId))throw changed();
    const captured=Object.freeze({...player}),expires=Date.parse(session.expiresAt),assertion=input.playerAssertion;
    function assertPlayer(){const expected=input.bindingFor(captured);if(typeof assertion!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(assertion)||typeof expected!=='string'||expected.length!==43||!timingSafeEqual(Buffer.from(assertion),Buffer.from(expected)))throw changed();}
    assertPlayer();
    const contextHash=createHmac('sha256',this.#options.contextSecret).update('ghost-signal:mobile:v1:provider-context\0')
      .update(JSON.stringify([session.id,captured.id,captured.accountId===null?'guest':'member',captured.accountId,'google',this.#options.configurationHash])).digest('hex');
    const guard=(identity?:PrivateIdentity):ProviderIdentityGuard=>async tx=>{
      budget.assert();
      if(identity&&captured.accountId!==null&&captured.accountId!==identity.identity.id)throw changed();
      const userId=identity?.userId??captured.accountId?.slice(9);
      if(userId){await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['gs-account:supabase:'+userId]);const facts=await readProviderAccountAuthority(tx,userId,identity?.sessionId);
        if(!facts?.accountActive||!facts.confirmed||identity&&!facts.live)throw authInvalid();}
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['gs-player:'+captured.id]);
      const rows=await tx.query('SELECT expires_at FROM ghost_signal_sessions WHERE id=$1 FOR UPDATE',[session.id]),expiry=rows[0]?.expires_at instanceof Date?rows[0].expires_at.getTime():Date.parse(String(rows[0]?.expires_at));
      if(rows.length!==1||expiry!==expires||expires<=this.now().getTime())throw missing();
      const mappings=await tx.query('SELECT player_id FROM ghost_signal_player_sessions WHERE session_id=$1 FOR UPDATE',[session.id]);if(mappings.length!==1||mappings[0].player_id!==captured.id)throw changed();
      const current=await new CommunityStore(privateBrowserCommunityDatabase(tx)).playerForSession(session.id);if(!current||current.id!==captured.id||current.accountId!==captured.accountId||current.mergedInto)throw changed();assertPlayer();
      if(identity){const facts=await readProviderSessionFacts(tx,identity.userId,identity.sessionId);if(!facts?.live||!facts.confirmed||facts.methods.some(value=>['recovery','otp','magiclink'].includes(value))||identity.accessExpiresAt<=this.now().getTime())throw authInvalid();}
      if(expires<=this.now().getTime())throw missing();budget.assert();
    };
    await db.withTransaction(guard());
    const bootstrap=(identity:PrivateIdentity):ProviderBootstrapContext=>({contextHash,assertContext:guard(identity),assertIdentity:info=>{
      if(info.userId!==identity.userId||info.sessionId!==undefined&&info.sessionId!==identity.sessionId||captured.accountId!==null&&captured.accountId!==identity.identity.id)throw changed();return undefined;
    }});
    return{contextHash,guard,bootstrap};
  }
  async dispatch(input:Input,budget:AppleBudget):Promise<unknown>{
    if(!(budget instanceof AppleBudget)||input.request.provider!=='google')throw invalid();budget.assert();
    const{request}=input,rate=input.rate;
    if(!rate||typeof rate.secret!=='string'||Buffer.byteLength(rate.secret)<32||typeof rate.ip!=='string'||!rate.ip)throw new TypeError('Canonical native request limits are required.');
    try{
    const db=this.#options.database.forBudget(budget),key=createHmac('sha256',rate.secret).update('native:requests:'+rate.ip).digest('hex');
    if(!await canonicalRaw(db).consumeRateLimit(key,180,60,this.now()))throw new ApiError(429,'RATE_LIMITED','Too many requests. Try again later.');
    const ctx=await this.context(input,budget),store=this.store(budget);
    const expected=request.operation==='start'?undefined:{contextHash:ctx.contextHash,provider:'google' as const,audience:this.#options.audience,configurationHash:this.#options.configurationHash,kind:'native_nonce' as const,challengeHash:providerChallengeHash(request.body.nonce)};
      if(request.operation==='start'){
        const identity=await this.identity(input,budget),issued=await this.#bootstrap.begin({contextHash:ctx.contextHash,assertContext:ctx.guard(identity),assertIdentity:()=>undefined},budget);
        return nativeProviderStartResponse(issued.ticket,issued.nonce!,nativeProviderTimestamp(Date.parse(issued.commitExpiresAt)-PROVIDER_INTENT_MS),issued.commitExpiresAt);
      }
      if(request.operation==='finish'){
        // Cheap exact challenge/context refusal precedes getUser/JWKS work.
        const inspection=await store.inspect(request.body.intent,expected!,ctx.guard());
        if(inspection.phase==='cancelled')throw invalid();
        const identity=(await this.identity(input,budget,true))!,source=ctx.bootstrap(identity);
        const result=await this.#bootstrap.completeNative({ticket:request.body.intent,rawNonce:request.body.nonce,identityToken:request.body.identityToken,accessToken:input.accessToken as string},source,budget);
        if(result.status==='completed'){
          const status=await store.nativeStatus(request.body.intent,expected!,ctx.guard(identity),identity);
          if(status.status==='verified')return{status:'verified'};
        }
        return{status:'uncertain',action:'check-status'};
      }
      const identity=await this.identity(input,budget),guard=ctx.guard(identity);
      if(request.operation==='cancel')return await store.cancelBeforeSend(request.body.intent,expected!,guard,identity);
      const status=await store.nativeStatus(request.body.intent,expected!,guard,identity);
      if(status.status==='mismatch')throw changed();
      if(status.status==='pending')return nativeProviderPendingResponse(nativeProviderTimestamp(status.serverTime),nativeProviderTimestamp(status.commitExpiresAt));
      if(status.status==='verified')return{status:'verified'};
      if(status.status==='uncertain')return{status:'uncertain',action:'sign-in-again'};
      if(status.status==='cancelled')return{status:'cancelled',scope:'proof-intent',action:'start-again'};
      return{status:'expired',action:'start-again'};
    }catch(error){
      if(error instanceof ApiError)throw error;
      if(error instanceof ProviderOperationInvalid)throw invalid();
      if(error instanceof ProviderBootstrapError){if(error.code==='PROVIDER_IDENTITY_CONFLICT')throw changed();if(error.code==='PROVIDER_IDENTITY_INVALID')throw authInvalid();throw new ApiError(503,'AUTH_UNAVAILABLE','Provider sign-in could not be confirmed.');}
      // No error/body/cause is exposed or logged. Unknown native grant outcomes
      // retain the captured journal and use status; this server never re-grants.
      if(request.operation==='finish')return{status:'uncertain',action:'check-status'};
      throw new ApiError(503,'AUTH_UNAVAILABLE','The provider request could not be confirmed. Please retry later.');
    }
  }
}
