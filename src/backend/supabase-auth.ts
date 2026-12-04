// Native HTTP authentication. Supabase verifies identity; game ownership stays in its repository.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createClient, type Session, type User, type SupabaseClient } from '@supabase/supabase-js';
import { ApiError } from './types.js';
import { object, readJson, requireMethod,cookieToken,type EarlyAuthExtension } from './server.js';
import { AuthCookies,AUTH_PROVIDER_CONTEXT_MS,type AuthProviderContextCookie,type AuthSessionCookie } from './auth-cookies.js';
import {BrowserGoogleProof,type BrowserGoogleContextInput} from './browser-google-proof.js';
import {AppleBudget} from './apple-budget.js';
import {readNativeProviderBody} from './native-provider-http-body.js';
import {parseProviderStringObject} from './native-provider-http-wire.js';
import { validateStationName } from './community.js';
import type { VerifiedAccount } from './community-http.js';
import type { AccountControls } from './account-controls.js';
import type { PostgresDatabase } from './postgres-database.js';
import {captureProviderAccountPolicy,providerAccountAuthority,type ProviderAccountPolicy} from './provider-account-authority.js';
import {consumeBrowserAccountQuota,type CaptureBrowserPrivacyOwner} from './browser-provider-session.js';

const STORAGE_KEY = 'gs-server-auth';
const FLOW_MS = 30 * 60_000;
const RECOVERY_MS = 15 * 60_000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const OAUTH_REDIRECT = '/api/auth/oauth/redirect';
type OAuthProvider = 'google' | 'apple';
type Providers = { google: boolean; apple: boolean };
type FetchLike = typeof fetch;
type AuthContext = { origin: string; res: ServerResponse; now: Date; resolved?: Promise<Resolved | null> };
type Resolved = { user: User; session: AuthSessionCookie };
type RateLimit = {
  secret: string; getClientIp: (req: IncomingMessage) => string;
  consume: (key: string, limit: number, windowSeconds: number, now: Date) => boolean | Promise<boolean>;
};
export interface SupabaseAuthOptions {
  supabaseUrl: string; publishableKey: string; cookieSecret: string; origins: readonly string[];
  secureCookies?: boolean; fetchImpl?: FetchLike; rateLimit?: RateLimit;
  accountControls?: AccountControls;
  /** Website readiness is independent from Supabase's global native provider switch. */
  providerReadiness?: Partial<Providers>;
  /** Optional common policy, uninstalled until both transports are covered. */
  providerPolicy?: ProviderAccountPolicy & {database:Pick<PostgresDatabase,'query'|'withTransaction'>};
  capturePrivacyOwner?: CaptureBrowserPrivacyOwner;
  /** Explicit trusted BFF PKCE adapter. No provider readiness is inferred. */
  googleProof?:BrowserGoogleProof;
  /** Explicit client-contract advertisement only; never inferred from Profile. */
  scopedPrivacy?:boolean;
}
/** Private per-request authority after remote getUser/session verification.
 * Never include it in an account DTO or persist its access token. */
export interface PrivateBrowserAuthority {
  readonly userId: string; readonly sessionId: string; readonly accountId: string;
  readonly accountKey: string; readonly accessExpiresAt: number;
}

function authJson(res: ServerResponse, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store',
    Pragma: 'no-cache', Expires: '0', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}
function invalidInput(): never { throw new ApiError(400, 'INVALID_AUTH_INPUT', 'Use a valid email address and a password of 12–128 characters.'); }
function email(value: unknown): string {
  if (typeof value !== 'string') return invalidInput();
  const normalized = value.trim().toLowerCase();
  if (normalized.length > 254 || !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,63}$/.test(normalized)) return invalidInput();
  return normalized;
}
function password(value: unknown): string {
  if (typeof value !== 'string' || value.length < 12 || value.length > 128 || value.includes('\0')) return invalidInput();
  return value;
}
function confirmed(user: User | null): user is User & { email: string } {
  return !!user && UUID.test(user.id) && user.is_anonymous !== true && typeof user.email === 'string'
    && user.email.length <= 254 && typeof user.email_confirmed_at === 'string' && Number.isFinite(Date.parse(user.email_confirmed_at));
}
function suggestedProviderName(user: User): string | undefined {
  const metadata: unknown = user.user_metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  // Supabase metadata is user-editable, even on a remotely verified user. It is
  // only a moderated form suggestion: never identity, ownership or a public name.
  const fields = metadata as Record<string, unknown>;
  for (const field of ['given_name', 'full_name', 'name']) {
    const candidate = fields[field];
    if (typeof candidate !== 'string' || candidate.length > 256) continue;
    try { return validateStationName(candidate).displayName; }
    catch { /* Missing/unsuitable names must not prevent account sign-in. */ }
  }
  return undefined;
}
function providerFailure(error: unknown, action: 'login' | 'flow' | 'session' | 'other'): ApiError {
  const value = error as { status?: number; code?: string } | null;
  if (!value || value.status === undefined || value.status >= 500 || value.code === 'request_timeout') {
    return new ApiError(503, 'AUTH_UNAVAILABLE', 'Account sign-in is temporarily unavailable. Please try again.');
  }
  if (value.status === 429 || value.code?.startsWith('over_')) return new ApiError(429, 'AUTH_RATE_LIMITED', 'Please wait before trying again.');
  if (value.code === 'email_not_confirmed') return new ApiError(403, 'AUTH_EMAIL_UNVERIFIED', 'Confirm your email address before signing in.');
  if (action === 'login') return new ApiError(401, 'AUTH_INVALID_CREDENTIALS', 'The email or password was not accepted.');
  if (action === 'session') return new ApiError(401, 'AUTH_SESSION_INVALID', 'Sign in again to reconnect your station.');
  if (action === 'flow') return new ApiError(400, 'AUTH_LINK_INVALID', 'This link is invalid or has already been used. Request a new one.');
  return new ApiError(400, 'INVALID_AUTH_INPUT', 'The account request was not accepted. Check your details and try again.');
}
function sessionCookie(session: Session, recoveryUntil: number | null = null): AuthSessionCookie {
  if (!Number.isSafeInteger(session.expires_at) || !session.access_token || !session.refresh_token) {
    throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Account sign-in is temporarily unavailable.');
  }
  return { version: 1, accessToken: session.access_token, refreshToken: session.refresh_token,
    expiresAt: session.expires_at!, recoveryUntil };
}

// The optional proof path bounds settings allocation/body wait by its SAME
// entry deadline, even when a synthetic transport ignores fetch cancellation.
async function proofSettingsText(response:Response,budget:AppleBudget):Promise<string>{
  const reader=response.body?.getReader();if(!reader)throw new Error('Missing settings body.');
  const signal=budget.signal(),chunks:Uint8Array[]=[];let total=0;
  try{
    for(;;){
      budget.assert();let stop!:()=>void;
      const item=await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve,reject)=>{
        const abort=()=>{void reader.cancel().catch(()=>{});reject(new Error('Settings deadline reached.'));};
        stop=()=>signal.removeEventListener('abort',abort);signal.addEventListener('abort',abort,{once:true});
        if(signal.aborted){abort();return;}void reader.read().then(resolve,reject);
      }).finally(()=>stop());
      if(item.done)break;total+=item.value.byteLength;if(total>65536)throw new Error('Settings too large.');chunks.push(item.value);
    }
    budget.assert();return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
  }finally{void reader.cancel().catch(()=>{});}
}

export function createSupabaseAuth(options: SupabaseAuthOptions) {
  const policyField=Object.getOwnPropertyDescriptor(options,'providerPolicy');
  if(policyField&&!Object.hasOwn(policyField,'value'))throw new TypeError('Browser provider policy must be explicit.');
  const policyInput=policyField?.value;
  let policy:Readonly<ProviderAccountPolicy>|undefined,policyDatabase:Pick<PostgresDatabase,'query'|'withTransaction'>|undefined;
  if(policyInput!==undefined){
    if(!policyInput||typeof policyInput!=='object'||Reflect.ownKeys(policyInput).some(key=>typeof key!=='string'||!['store','configurationHash','clock','database'].includes(key)))throw new TypeError('Fixed browser policy dependencies are required.');
    const fields=Object.getOwnPropertyDescriptors(policyInput);
    if(Object.values(fields).some(field=>!Object.hasOwn(field,'value'))||!fields.database||typeof fields.database.value?.query!=='function'||typeof fields.database.value?.withTransaction!=='function'||!options.accountControls)throw new TypeError('Transactional browser policy and account controls are required.');
    policyDatabase=fields.database.value;
    policy=captureProviderAccountPolicy({store:fields.store?.value,configurationHash:fields.configurationHash?.value,...(fields.clock?{clock:fields.clock.value}:{})});
  }
  const privacyField=Object.getOwnPropertyDescriptor(options,'capturePrivacyOwner');
  if(privacyField&&(!Object.hasOwn(privacyField,'value')||typeof privacyField.value!=='function'))throw new TypeError('A trusted privacy-owner capture is required.');
  const capturePrivacyOwner=privacyField?.value as CaptureBrowserPrivacyOwner|undefined;
  const scopedField=Object.getOwnPropertyDescriptor(options,'scopedPrivacy');
  if(scopedField&&(!Object.hasOwn(scopedField,'value')||scopedField.value!==undefined&&typeof scopedField.value!=='boolean'))throw new TypeError('Scoped browser privacy readiness must be explicit.');
  const scopedPrivacy=scopedField?.value===true;
  if(scopedPrivacy&&(!policy||!capturePrivacyOwner||!options.accountControls))throw new TypeError('Scoped browser privacy requires canonical guarded controls.');
  const googleField=Object.getOwnPropertyDescriptor(options,'googleProof');
  if(googleField&&(!Object.hasOwn(googleField,'value')||googleField.value!==undefined&&!(googleField.value instanceof BrowserGoogleProof)))throw new TypeError('Use the fixed BFF Google proof adapter.');
  const googleProof=googleField?.value as BrowserGoogleProof|undefined;
  if(googleProof&&(!policy||!options.rateLimit||!googleProof.matches(options.supabaseUrl,options.publishableKey,policy.configurationHash)))throw new TypeError('BFF proof needs matching Auth/common policy and bounded distributed limits.');
  if(policy){
    const supplied=Object.getOwnPropertyDescriptor(options,'providerReadiness'),readiness=supplied&&Object.hasOwn(supplied,'value')?supplied.value:undefined;
    const fields=readiness&&typeof readiness==='object'?Object.getOwnPropertyDescriptors(readiness):undefined;
    if(!fields||Reflect.ownKeys(readiness).some(key=>!['google','apple'].includes(String(key)))
      ||['google','apple'].some(key=>!fields[key]||!Object.hasOwn(fields[key],'value')||typeof fields[key].value!=='boolean'||fields[key].value!==false&&(key!=='google'||!googleProof)))
      throw new TypeError('Keep both website providers explicitly disabled until trusted proof hooks are installed.');
  }
  const secure = options.secureCookies ?? true;
  if (options.providerReadiness !== undefined && (!options.providerReadiness || typeof options.providerReadiness !== 'object'
    || Array.isArray(options.providerReadiness) || Object.entries(options.providerReadiness).some(([key, value]) => !['google', 'apple'].includes(key) || typeof value !== 'boolean'))) {
    throw new TypeError('Configure explicit boolean website provider readiness.');
  }
  // Apple native capability testing must not enable website OAuth implicitly.
  // Copy configuration once; later caller mutation cannot open a provider gate.
  const readiness: Providers = { google: options.providerReadiness?.google ?? true, apple: options.providerReadiness?.apple ?? false };
  const providerUrl = new URL(options.supabaseUrl);
  const loopback = (url: URL) => ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (providerUrl.origin !== options.supabaseUrl || providerUrl.username || providerUrl.password
    || (providerUrl.protocol !== 'https:' && !(providerUrl.protocol === 'http:' && !secure && loopback(providerUrl)))) {
    throw new TypeError('Configure a canonical HTTPS Supabase origin.');
  }
  // A service-role/secret key is never needed by end-user auth.
  let publicKey = options.publishableKey.startsWith('sb_publishable_');
  if (!publicKey && options.publishableKey.split('.').length === 3) {
    try { publicKey = JSON.parse(Buffer.from(options.publishableKey.split('.')[1], 'base64url').toString()).role === 'anon'; }
    catch { /* Reject malformed or privileged keys below. */ }
  }
  if (!publicKey) throw new TypeError('Use a Supabase publishable or legacy anon key.');
  if (!options.origins.length || new Set(options.origins.map(origin => new URL(origin).host)).size !== options.origins.length) throw new TypeError('Configure distinct trusted auth origins.');
  for (const origin of options.origins) {
    const url = new URL(origin);
    if (url.origin !== origin || url.username || url.password
      || (url.protocol !== 'https:' && !(url.protocol === 'http:' && !secure && loopback(url)))) throw new TypeError('Invalid auth origin.');
  }
  if (secure && (!options.rateLimit || options.rateLimit.secret.length < 32)) throw new TypeError('Hosted auth requires distributed rate limiting.');
  const cookies = new AuthCookies(options.cookieSecret, secure);
  const contexts = new WeakMap<IncomingMessage, AuthContext>();
  const refreshing = new Map<string, { promise: Promise<Session>; expires: number }>();
  let providerSettings: { providers: Providers; expires: number } | undefined;

  async function providers(fresh = false,budget?:AppleBudget): Promise<Providers> {
    if (!fresh && providerSettings && providerSettings.expires > Date.now()) return providerSettings.providers;
    try {
      // Supabase exposes enabled providers without an administrative key. Never
      // infer availability from a UI flag or disclose the rest of its settings.
      budget?.assert();
      const response = await (options.fetchImpl ?? fetch)(`${providerUrl.origin}/auth/v1/settings`, {
        headers: { apikey: options.publishableKey }, signal: budget?AbortSignal.any([budget.signal(),AbortSignal.timeout(Math.min(8000,budget.remaining()))]):AbortSignal.timeout(8000), redirect: 'error',
      });
      if (!response.ok) throw new Error('Unavailable settings.');
      const text = budget?await proofSettingsText(response,budget):await response.text();
      budget?.assert();
      if (text.length > 65536) throw new Error('Invalid settings.');
      const settings = JSON.parse(text) as { external?: Record<string, unknown> };
      const external = settings?.external;
      if (!external || typeof external !== 'object' || Array.isArray(external)) throw new Error('Invalid settings.');
      for (const name of ['google', 'apple']) {
        if (external[name] !== undefined && typeof external[name] !== 'boolean') throw new Error('Invalid settings.');
      }
      const enabled = { google: external.google === true && readiness.google, apple: external.apple === true && readiness.apple };
      providerSettings = { providers: enabled, expires: Date.now() + 30_000 };
      return enabled;
    } catch {
      // Failed discovery must never turn into an advertised sign-in option.
      throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Account sign-in is temporarily unavailable. Please try again.');
    }
  }
  function authorizationUrl(value: string, provider: OAuthProvider, origin: string, verifier: string, callback?: 'reconnect'): string {
    let url: URL, decodedVerifier: unknown;
    // The SDK's custom storage serializes its verifier as JSON. Preserve that
    // representation for exchangeCodeForSession, but hash its actual value.
    try { url = new URL(value); decodedVerifier = JSON.parse(verifier); } catch { throw providerFailure(null, 'other'); }
    if (typeof decodedVerifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(decodedVerifier)) throw providerFailure(null, 'other');
    const expected = { provider, redirect_to: callback === 'reconnect' ? `${origin}/auth/reconnect.html` : `${origin}/?auth=callback`,
      code_challenge: createHash('sha256').update(decodedVerifier).digest('base64url'), code_challenge_method: 's256' };
    if (url.origin !== providerUrl.origin || url.pathname !== '/auth/v1/authorize' || url.username || url.password || url.hash
      || [...url.searchParams.keys()].length !== Object.keys(expected).length
      || Object.entries(expected).some(([key, value]) => url.searchParams.getAll(key).length !== 1 || url.searchParams.get(key) !== value)) {
      throw providerFailure(null, 'other');
    }
    return url.href;
  }

  function makeClient(verifier?: string,budget?:AppleBudget): { client: SupabaseClient; storage: Map<string, string> } {
    const storage = new Map<string, string>();
    if (verifier) storage.set(`${STORAGE_KEY}-code-verifier`, verifier);
    const deadline = Date.now() + Math.min(8000,budget?.remaining()??8000);
    const requestFetch: FetchLike = async (input, init) => {
      const remaining = Math.min(deadline-Date.now(),budget?.remaining()??8000);
      if (remaining <= 0) return Response.json({ error_code: 'request_timeout', msg: 'Authentication transport unavailable.' }, { status: 400 });
      try {
        return await (options.fetchImpl ?? fetch)(input, { ...init,
          signal: AbortSignal.any([AbortSignal.timeout(remaining),...(init?.signal?[init.signal]:[]),...(budget?[budget.signal()]:[])]) });
      } catch {
        // Make a transport failure non-retryable inside the SDK's 30s refresh
        // loop; the public mapper turns it into a safe, retryable HTTP503.
        return Response.json({ error_code: 'request_timeout', msg: 'Authentication transport unavailable.' }, { status: 400 });
      }
    };
    // Each client/storage map belongs to ONE request. The SDK needs persistence
    // enabled to use custom PKCE storage, but no browser/disk storage is used.
    const client = createClient(options.supabaseUrl, options.publishableKey, {
      auth: { flowType: 'pkce', autoRefreshToken: false, detectSessionInUrl: false,
        persistSession: true, storageKey: STORAGE_KEY, storage: {
          getItem: key => storage.get(key) ?? null,
          setItem: (key, value) => { storage.set(key, value); }, removeItem: key => { storage.delete(key); },
        } }, global: { fetch: requestFetch },
    });
    return { client, storage };
  }
  function context(req: IncomingMessage): AuthContext {
    const found = contexts.get(req);
    if (!found) throw new Error('Run the auth extension before resolving an account.');
    return found;
  }
  async function rate(req: IncomingMessage, ctx: AuthContext, action: string, address?: string): Promise<void> {
    const limiter = options.rateLimit; if (!limiter) return;
    const ip = limiter.getClientIp(req); if (!ip) throw new Error('Trusted auth client address is unavailable.');
    const sending = action === 'signup' || action === 'recovery';
    const limit = sending ? 5 : action === 'login' || action === 'oauth' ? 12 : 30;
    const window = sending ? 3600 : 300;
    const values = [`ip:${ip}`, ...(address ? [`email:${address}`] : [])];
    for (const value of values) {
      const key = createHmac('sha256', limiter.secret).update(`auth:${action}:${value}`).digest('hex');
      if (!await limiter.consume(key, limit, window, ctx.now)) {
        ctx.res.setHeader('Retry-After', '60');
        throw new ApiError(429, 'AUTH_RATE_LIMITED', 'Please wait before trying again.');
      }
    }
  }
  async function refresh(refreshToken: string): Promise<Session> {
    const now = Date.now();
    for (const [key, value] of refreshing) if (value.expires <= now) refreshing.delete(key);
    const key = createHmac('sha256', options.cookieSecret).update(refreshToken).digest('hex');
    const existing = refreshing.get(key); if (existing) return existing.promise;
    if (refreshing.size >= 64) throw new ApiError(503, 'AUTH_UNAVAILABLE', 'The station is busy. Please try again.');
    const promise = (async () => {
      const { client } = makeClient();
      const { data, error } = await client.auth.refreshSession({ refresh_token: refreshToken });
      if (error || !data.session) throw providerFailure(error, 'session');
      return data.session;
    })();
    const entry = { promise, expires: now + 5000 }; refreshing.set(key, entry);
    const timer = setTimeout(() => { if (refreshing.get(key) === entry) refreshing.delete(key); }, 5000); timer.unref();
    void promise.catch(() => { if (refreshing.get(key) === entry) refreshing.delete(key); });
    return promise;
  }
  async function resolveAccount(req: IncomingMessage, ctx: AuthContext): Promise<Resolved | null> {
    if (req.headers.authorization !== undefined) {
      // This BFF accepts only its HttpOnly session, never a browser-supplied
      // bearer/identity field. An explicit token cannot become a new guest.
      throw new ApiError(401, 'AUTH_SESSION_INVALID', 'Use the station sign-in form to reconnect.');
    }
    let session: AuthSessionCookie | null;
    try { session = cookies.getSession(req, ctx.origin); }
    catch { cookies.clearSession(ctx.res); throw new ApiError(401, 'AUTH_SESSION_INVALID', 'Sign in again to reconnect your station.'); }
    if (!session) return null;
    if (session.recoveryUntil !== null && session.recoveryUntil <= ctx.now.getTime()) {
      cookies.clearSession(ctx.res); throw new ApiError(401, 'AUTH_SESSION_INVALID', 'Your recovery session expired. Request a new link.');
    }
    try {
      let refreshed=false;
      if (session.expiresAt * 1000 <= ctx.now.getTime() + 30_000) {
        session = sessionCookie(await refresh(session.refreshToken), session.recoveryUntil);
        if(policy)refreshed=true;else cookies.setSession(ctx.res, ctx.origin, session);
      }
      const { client } = makeClient();
      const { data, error } = await client.auth.getUser(session.accessToken);
      if (error) throw providerFailure(error, 'session');
      if (!confirmed(data.user)) throw new ApiError(403, 'AUTH_EMAIL_UNVERIFIED', 'Confirm your email address before signing in.');
      await options.accountControls?.assertSession(data.user.id,session.accessToken,ctx.now);
      const account={user:data.user,session};await admit(account,ctx.now);
      if(refreshed)cookies.setSession(ctx.res,ctx.origin,session);
      return account;
    } catch (error) {
      if (error instanceof ApiError && error.status !== 503 && error.status !== 429&&!(policy&&error.code==='AUTH_PROVIDER_PROOF_REQUIRED')) cookies.clearSession(ctx.res);
      throw error;
    }
  }
  function resolved(req: IncomingMessage): Promise<Resolved | null> {
    const ctx = context(req); return ctx.resolved ??= resolveAccount(req, ctx);
  }
  function accountKey(userId: string): string {
    return createHmac('sha256', options.cookieSecret).update(`supabase:${userId.toLowerCase()}`).digest('hex');
  }
  function privatePrincipal(account:Resolved,now:Date):Readonly<PrivateBrowserAuthority>{
    let claims:Record<string,unknown>;
    try{
      const parts=account.session.accessToken.split('.');
      if(parts.length!==3||parts[1].length>16384||!/^[A-Za-z0-9_-]+$/.test(parts[1]))throw new Error();
      const bytes=Buffer.from(parts[1],'base64url');if(bytes.toString('base64url')!==parts[1])throw new Error();
      claims=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
      if(!claims||typeof claims!=='object'||Array.isArray(claims)||claims.sub!==account.user.id||typeof claims.session_id!=='string'||!UUID.test(claims.session_id)||claims.role!=='authenticated'||!Number.isSafeInteger(claims.exp)||Number(claims.exp)*1000<=now.getTime())throw new Error();
    }catch{throw new ApiError(401,'AUTH_SESSION_INVALID','Sign in again to reconnect your station.');}
    const userId=account.user.id.toLowerCase();
    return Object.freeze({userId,sessionId:String(claims.session_id).toLowerCase(),accountId:'supabase:'+userId,accountKey:accountKey(userId),accessExpiresAt:Math.min(Number(claims.exp),account.session.expiresAt)*1000});
  }
  async function admit(account:Resolved,now:Date):Promise<void>{
    if(!policy)return;
    const principal=privatePrincipal(account,now),authority=providerAccountAuthority(principal,policy);
    await policyDatabase!.withTransaction(async tx=>{
      await authority.prelock(tx);
      if(account.session.recoveryUntil===null)await authority.assert(tx);
      else{
        const decision=await policy!.store.decision(tx,principal.userId,principal.sessionId,policy!.configurationHash);authority.assertDeadlines?.();
        if(decision!=='recovery-only')throw new ApiError(403,'AUTH_RECOVERY_REQUIRED','Request a new password recovery link before continuing.');
        assertRecoveryDeadline(account.session);
      }
    },{isolation:'read committed'});
  }
  function assertRecoveryDeadline(session:AuthSessionCookie):void{
    if(!policy||session.recoveryUntil===null)return;
    const value=policy.clock?.()??new Date(),ms=value instanceof Date?value.getTime():NaN;
    if(!Number.isSafeInteger(ms)||ms<=0||session.recoveryUntil<=ms)throw new ApiError(401,'AUTH_SESSION_INVALID','Your recovery session expired. Request a new link.');
  }
  async function admitNew(user:User,session:AuthSessionCookie,now:Date):Promise<void>{
    if(!policy)return;
    const{client}=makeClient(),verified=await client.auth.getUser(session.accessToken);
    if(verified.error)throw providerFailure(verified.error,'session');
    if(!confirmed(verified.data.user)||verified.data.user.id!==user.id)throw new ApiError(401,'AUTH_SESSION_INVALID','Sign in again to reconnect your station.');
    await options.accountControls!.assertSession(user.id,session.accessToken,now);await admit({user:verified.data.user,session},now);
  }
  const proofRate=googleProof?Object.freeze({secret:options.rateLimit!.secret,getClientIp:options.rateLimit!.getClientIp}):undefined;
  async function boundedProofRate(req:IncomingMessage,res:ServerResponse,budget:AppleBudget,action?:'oauth'|'verify'){
    const ip=proofRate!.getClientIp(req);if(typeof ip!=='string'||!ip)throw new Error('Trusted auth client address is unavailable.');
    const namespace=action?`auth:${action}:ip:${ip}`:`requests:${ip}`,key=createHmac('sha256',proofRate!.secret).update(namespace).digest('hex');
    if(!await googleProof!.consume(key,action?action==='oauth'?12:30:180,action?300:60,budget)){res.setHeader('Retry-After','60');throw new ApiError(429,action?'AUTH_RATE_LIMITED':'RATE_LIMITED','Please wait before trying again.');}
  }
  const rawVerifier=(serialized:string)=>{let value:unknown;try{value=JSON.parse(serialized);}catch{throw new ApiError(400,'AUTH_FLOW_EXPIRED','Start provider sign-in again.');}if(typeof value!=='string'||!/^[A-Za-z0-9._~-]{43,128}$/.test(value))throw new ApiError(400,'AUTH_FLOW_EXPIRED','Start provider sign-in again.');return value;};
  function proofContext(req:IncomingMessage,origin:string,seed:AuthProviderContextCookie,cookieName:string):BrowserGoogleContextInput{
    const assertion=req.headers['x-ghost-account'];
    if(assertion!==undefined&&(typeof assertion!=='string'||!/^[a-f0-9]{64}$/.test(assertion)))throw new ApiError(409,'PLAYER_CHANGED','Your account changed. Start sign-in again.');
    return Object.freeze({origin,seed:Object.freeze({...seed}),gameToken:cookieToken(req,cookieName),suppliedGameCookie:(req.headers.cookie??'').split(';').some(part=>part.trim().startsWith(cookieName+'=')),assertIdentity:(identity:Readonly<{userId:string;sessionId?:string}>)=>{
      if(assertion!==undefined&&!timingSafeEqual(Buffer.from(assertion,'hex'),Buffer.from(accountKey(identity.userId),'hex')))throw new ApiError(409,'PLAYER_CHANGED','Your account changed. Start sign-in again.');return undefined;
    }});
  }
  const earlyAuthExtension:EarlyAuthExtension|undefined=googleProof?Object.freeze({
    claims:(req:IncomingMessage)=>{
      if(req.url==='/api/auth/oauth'||req.url==='/api/auth/oauth/redirect')return true;
      if(req.url!=='/api/auth/verify')return false;
      const origin=options.origins.find(origin=>new URL(origin).host===req.headers.host);if(!origin)return true;
      try{return cookies.getFlow(req,origin,policy!.clock?.()??new Date())?.purpose==='oauth';}
      catch{return true;} // Invalid sealed flow is refused, never legacy fallback.
    },
    handle:async(req:IncomingMessage,res:ServerResponse,ctx:Parameters<EarlyAuthExtension['handle']>[2])=>{
      try{
      const{origin,now,budget,cookieName}=ctx;contexts.set(req,{origin,res,now});
      requireMethod(req,res,ctx.path==='/api/auth/oauth/redirect'?['GET']:['POST']);
      if(req.headers.authorization!==undefined)throw new ApiError(401,'AUTH_SESSION_INVALID','Use the station sign-in form to reconnect.');
      if(ctx.path!=='/api/auth/oauth/redirect'&&req.headers.origin!==origin||req.headers['sec-fetch-site']==='cross-site')throw new ApiError(403,'FORBIDDEN_ORIGIN','Use the station page for account changes.');
      for(const name of ['host','origin','authorization','x-ghost-account'])if(req.rawHeaders.filter((value,index)=>index%2===0&&value.toLowerCase()===name).length>1)throw new ApiError(400,'INVALID_AUTH_INPUT','Use unambiguous account request headers.');
      if(ctx.path==='/api/auth/oauth'){
        const bytes=await readNativeProviderBody(req,res,budget);
        let body:Readonly<Record<string,string>>;
        try{body=parseProviderStringObject(bytes,['provider']);}catch{body=parseProviderStringObject(bytes,['provider','purpose']);}
        if(body.purpose!==undefined&&body.purpose!=='reconnect')throw new ApiError(400,'INVALID_AUTH_INPUT','Choose an available sign-in method.');
        const callback=body.purpose==='reconnect'?'reconnect' as const:undefined;
        if(body.provider!=='google')throw new ApiError(503,'AUTH_PROVIDER_UNAVAILABLE','Use an available sign-in provider.');
        await boundedProofRate(req,res,budget);
        await boundedProofRate(req,res,budget,'oauth');
        if(!readiness.google||!(await providers(true,budget)).google)throw new ApiError(503,'AUTH_PROVIDER_UNAVAILABLE','This sign-in provider is not available. Use email to continue.');
        let seed:AuthProviderContextCookie|null;
        try{seed=cookies.getProviderContext(req,origin);}catch{cookies.clearProviderContext(res);cookies.clearFlow(res);throw new ApiError(400,'AUTH_FLOW_EXPIRED','Start provider sign-in again in this browser.');}
        if(!seed||seed.expiresAt<=now.getTime())seed={version:1,seed:randomBytes(32).toString('base64url'),expiresAt:now.getTime()+AUTH_PROVIDER_CONTEXT_MS};
        // Context metadata is minted ONLY for this explicit sign-in request. It
        // grants no Auth/game authority and survives an uncertain issue reply.
        cookies.setProviderContext(res,origin,seed,now);
        const{client,storage}=makeClient(undefined,budget),{data,error}=await client.auth.signInWithOAuth({provider:'google',options:{redirectTo:callback==='reconnect'?`${origin}/auth/reconnect.html`:`${origin}/?auth=callback`,skipBrowserRedirect:true}}),verifier=storage.get(`${STORAGE_KEY}-code-verifier`);
        if(error||!data.url||!verifier)throw providerFailure(error,'other');
        const target=authorizationUrl(data.url,'google',origin,verifier,callback),issued=await googleProof.begin(proofContext(req,origin,seed,cookieName),rawVerifier(verifier),budget);
        budget.assert();cookies.setFlow(res,origin,{version:1,verifier,purpose:'oauth',provider:'google',authorizationUrl:target,expiresAt:Date.parse(issued.commitExpiresAt),proof:issued.proof,...(callback?{callback}:{})});authJson(res,{status:'redirect',authorizationUrl:OAUTH_REDIRECT});return;
      }
      let flow,seed:AuthProviderContextCookie|null;
      try{flow=cookies.getFlow(req,origin,now);seed=cookies.getProviderContext(req,origin);}catch{flow=null;seed=null;}
      if(!flow||flow.purpose!=='oauth'||flow.provider!=='google'||!flow.proof||!seed||seed.expiresAt<=now.getTime()){
        cookies.clearFlow(res);throw new ApiError(400,'AUTH_FLOW_EXPIRED','Start provider sign-in again in this browser.');
      }
      if(!readiness.google){cookies.clearFlow(res);throw new ApiError(503,'AUTH_PROVIDER_UNAVAILABLE','This sign-in provider is not available. Use email to continue.');}
      const source=proofContext(req,origin,seed,cookieName),verifier=rawVerifier(flow.verifier);
      if(ctx.path==='/api/auth/oauth/redirect'){
        await boundedProofRate(req,res,budget);
        await googleProof.inspect(source,flow.proof,verifier,budget);budget.assert();const target=authorizationUrl(flow.authorizationUrl,'google',origin,flow.verifier,flow.callback);
        res.writeHead(302,{Location:target,'Cache-Control':'private, no-store',Pragma:'no-cache',Expires:'0','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'});res.end();return;
      }
      const body=parseProviderStringObject(await readNativeProviderBody(req,res,budget),['code']);
      if(!/^[A-Za-z0-9_-]{20,512}$/.test(body.code))throw new ApiError(400,'AUTH_LINK_INVALID','This link is invalid. Start sign-in again.');
      await boundedProofRate(req,res,budget);await boundedProofRate(req,res,budget,'verify');
      let result;
      try{result=await googleProof.complete(source,flow.proof,body.code,verifier,budget);}finally{cookies.clearFlow(res);}
      if(result.status!=='completed')throw new ApiError(503,'AUTH_UNAVAILABLE','Sign-in could not be confirmed. Start a new sign-in; your previous account has been kept.');
      budget.assert();cookies.setSession(res,origin,sessionCookie(result.session));authJson(res,{status:'signed_in'});
      }catch(error){if(error instanceof ApiError)throw error;throw new ApiError(503,'AUTH_UNAVAILABLE','Provider sign-in could not be confirmed. Start a new sign-in; your previous account has been kept.');}
    },
  }):undefined;

  return {
    accountConfiguration: { enabled: true, ...(scopedPrivacy?{scopedPrivacy:true as const}:{}) } as const,
    ...(earlyAuthExtension?{earlyAuthExtension}:{}),
    async getPrivateAuthority(req: IncomingMessage): Promise<Readonly<PrivateBrowserAuthority> | null> {
      const account = await resolved(req); if (!account) return null;
      if (account.session.recoveryUntil !== null) throw new ApiError(403, 'AUTH_RECOVERY_REQUIRED', 'Finish resetting your password before opening account progress.');
      // The cookie and remotely verified user supply the trust. Decoding these
      // exact token fields only captures which already-verified session to
      // recheck in SQL; JWT metadata never selects a provider or player.
      return privatePrincipal(account,context(req).now);
    },
    async getAccount(req: IncomingMessage): Promise<VerifiedAccount | null> {
      const account = await resolved(req); if (!account) return null;
      if (account.session.recoveryUntil !== null) throw new ApiError(403, 'AUTH_RECOVERY_REQUIRED', 'Finish resetting your password before opening account progress.');
      const suggestedDisplayName = suggestedProviderName(account.user);
      return { id: `supabase:${account.user.id.toLowerCase()}`, accountKey: accountKey(account.user.id),
        ...(suggestedDisplayName === undefined ? {} : { suggestedDisplayName }) };
    },
    async extension(req: IncomingMessage, res: ServerResponse, { path, now }: { path: string; now: Date }): Promise<boolean> {
      const origin = options.origins.find(origin => new URL(origin).host === req.headers.host);
      if (!origin) throw new ApiError(403, 'FORBIDDEN_ORIGIN', 'Untrusted account request.');
      const ctx: AuthContext = { origin, res, now }; contexts.set(req, ctx);
      // Missing-cookie account recovery must check its displayed principal before
      // the ordinary session route can create or replace any player session.
      if(path==='/api/session'&&req.method==='POST'&&req.headers['x-ghost-account']!==undefined) {
        const expected=req.headers['x-ghost-account'];
        if(typeof expected!=='string'||!/^[a-f0-9]{64}$/.test(expected)) {
          throw new ApiError(409,'PLAYER_CHANGED','Your player changed. Reload the puzzle.');
        }
        const account=await resolved(req);
        if(!account)throw new ApiError(409,'PLAYER_CHANGED','Your player changed. Reload the puzzle.');
        if(account.session.recoveryUntil!==null)throw new ApiError(403,'AUTH_RECOVERY_REQUIRED','Finish resetting your password before opening account progress.');
        if(!timingSafeEqual(Buffer.from(expected,'hex'),Buffer.from(accountKey(account.user.id),'hex'))) {
          throw new ApiError(409,'PLAYER_CHANGED','Your player changed. Reload the puzzle.');
        }
      }
      if (path === '/api/account/export' || path === '/api/account/delete') {
        requireMethod(req,res,['POST']);
        if(req.headers.origin!==origin||req.headers['sec-fetch-site']==='cross-site')throw new ApiError(403,'FORBIDDEN_ORIGIN','Use the station page for account changes.');
        const deleting=path.endsWith('/delete');
        const body=object(await readJson(req),deleting?['confirmation',...(policy?['expectedScope']:[])]:policy?['expectedScope']:[]);
        const expectedScope=body.expectedScope;
        if(expectedScope!==undefined&&(typeof expectedScope!=='string'||!['member','unclaimed-account'].includes(expectedScope)))throw new ApiError(400,'ACCOUNT_PRIVACY_SCOPE_INVALID','Reopen Your data before continuing.');
        if(deleting&&body.confirmation!=='DELETE')throw new ApiError(400,'ACCOUNT_DELETE_CONFIRMATION_REQUIRED','Type DELETE to confirm account deletion.');
        if(!options.accountControls)throw new ApiError(503,'AUTH_UNAVAILABLE','Account controls are temporarily unavailable.');
        const account=await resolved(req);
        if(!account)throw new ApiError(401,'AUTH_SESSION_REQUIRED','Sign in to manage your account.');
        if(account.session.recoveryUntil!==null)throw new ApiError(403,'AUTH_RECOVERY_REQUIRED','Finish resetting your password before managing your account.');
        const expected=Buffer.from(accountKey(account.user.id),'hex');
        const assertion=req.headers['x-ghost-account'];
        if(typeof assertion!=='string'||!/^[a-f0-9]{64}$/.test(assertion)||!timingSafeEqual(Buffer.from(assertion,'hex'),expected)){
          throw new ApiError(409,'SAME_ACCOUNT_REQUIRED','Your signed-in account changed. Reopen Profile before continuing.');
        }
        const limiter=options.rateLimit;
        if(policy&&!capturePrivacyOwner)throw new ApiError(503,'AUTH_UNAVAILABLE','Guarded account controls are temporarily unavailable.');
        const privacy=policy?await capturePrivacyOwner!(req,privatePrincipal(account,now),now):undefined;
        const privacyScope=privacy?.preserveGuestInstallation?'unclaimed-account':'member';
        // An old cached client always discards its player after a generic
        // success. It may keep legacy member semantics, but MUST NOT receive
        // Auth-only success without explicitly accepting the preserved guest.
        if(privacy&&(privacyScope==='unclaimed-account'&&expectedScope===undefined||expectedScope!==undefined&&expectedScope!==privacyScope))
          throw new ApiError(409,'ACCOUNT_PRIVACY_SCOPE_CHANGED','Reopen Your data to review the current account scope.');
        const quotaKey=limiter?createHmac('sha256',limiter.secret).update(`account:${deleting?'delete':'export'}:${account.user.id}`).digest('hex'):undefined;
        const beforeWork=privacy&&quotaKey?async(tx:Parameters<typeof consumeBrowserAccountQuota>[0])=>{
          if(!await consumeBrowserAccountQuota(tx,quotaKey,deleting?5:10,3600,now)){
            // A denied UPSERT may itself wait behind another row writer. Do
            // not publish a settled quota outcome from revoked/changed Auth.
            await privacy.guard(tx);await privacy.authority.assert(tx);
            res.setHeader('Retry-After','60');throw new ApiError(429,'AUTH_RATE_LIMITED','Please wait before trying again.');
          }
        }:undefined;
        if(limiter&&!privacy){
          const key=createHmac('sha256',limiter.secret).update(`account:${deleting?'delete':'export'}:${account.user.id}`).digest('hex');
          if(!await limiter.consume(key,deleting?5:10,3600,now)){res.setHeader('Retry-After','60');throw new ApiError(429,'AUTH_RATE_LIMITED','Please wait before trying again.');}
        }
        if(!deleting){
          const createdAt=new Date(account.user.created_at).toISOString();
          const providers=[...new Set((account.user.identities??[]).map(identity=>identity.provider)
            .filter(provider=>typeof provider==='string'&&/^[a-z][a-z0-9_-]{0,31}$/.test(provider)))].sort();
          const identity={email:account.user.email!,createdAt,providers};
          const exported=privacy?await options.accountControls.exportData(account.user.id,now,identity,account.session.accessToken,privacy.guard,{consistency:'fresh-owner',authority:privacy.authority,...(beforeWork?{beforeWork}:{})})
            :await options.accountControls.exportData(account.user.id,now,identity,account.session.accessToken);
          authJson(res,{export:exported,...(expectedScope===undefined?{}:{privacyScope,preserveGuestInstallation:privacy!.preserveGuestInstallation})});return true;
        }
        if(privacy)await options.accountControls.deleteAccount(account.user.id,privacy.guard,privacy.authority,beforeWork);
        else await options.accountControls.deleteAccount(account.user.id);
        cookies.clearSession(res);cookies.clearFlow(res);
        const old=res.getHeader('Set-Cookie');
        if(!privacy?.preserveGuestInstallation)res.setHeader('Set-Cookie',[...(Array.isArray(old)?old.map(String):old?[String(old)]:[]),
          `${secure?'__Host-gs_session':'gs_session'}=; ${secure?'Path=/; Secure':'Path=/api'}; HttpOnly; SameSite=Lax; Max-Age=0`]);
        authJson(res,{status:'deleted',...(privacy?{preserveGuestInstallation:privacy.preserveGuestInstallation}:{}),...(expectedScope===undefined?{}:{privacyScope})});return true;
      }
      if (!path.startsWith('/api/auth/')) return false;
      const route = path.slice('/api/auth/'.length);
      if (!['session', 'providers', 'oauth', 'oauth/redirect', 'signup', 'login', 'logout', 'recovery', 'verify', 'password'].includes(route)) return false;
      if(googleProof&&['oauth','oauth/redirect'].includes(route))throw new ApiError(400,'INVALID_AUTH_INPUT','Open sign-in through the configured literal station path.');
      const readOnly = ['session', 'providers', 'oauth/redirect'].includes(route);
      requireMethod(req, res, readOnly ? ['GET'] : ['POST']);
      if ((!readOnly && req.headers.origin !== origin) || (route !== 'session' && req.headers['sec-fetch-site'] === 'cross-site')) {
        throw new ApiError(403, 'FORBIDDEN_ORIGIN', 'Use the station page for account changes.');
      }
      if (route === 'providers') { authJson(res, { providers: await providers() }); return true; }
      if (route === 'oauth/redirect') {
        // The browser receives only this fixed same-origin continuation path.
        // Neither a query string nor a body can choose its redirect target.
        if (new URL(req.url ?? path, origin).search) throw new ApiError(400, 'INVALID_AUTH_INPUT', 'Open provider sign-in from the sign-in page.');
        let flow;
        try { flow = cookies.getFlow(req, origin, now); } catch { flow = null; }
        if (!flow || flow.purpose !== 'oauth') {
          cookies.clearFlow(res); throw new ApiError(400, 'AUTH_FLOW_EXPIRED', 'Start provider sign-in again in this browser.');
        }
        if (!readiness[flow.provider]) {
          cookies.clearFlow(res); throw new ApiError(503, 'AUTH_PROVIDER_UNAVAILABLE', 'This sign-in provider is not available. Use email to continue.');
        }
        const target = authorizationUrl(flow.authorizationUrl, flow.provider, origin, flow.verifier);
        res.writeHead(302, { Location: target, 'Cache-Control': 'private, no-store', Pragma: 'no-cache', Expires: '0',
          'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' }); res.end(); return true;
      }
      if (route === 'session') {
        const account = await resolved(req);
        let privacyScope:'member'|'unclaimed-account'|undefined;
        if(scopedPrivacy&&account&&account.session.recoveryUntil===null){
          const privacy=await capturePrivacyOwner!(req,privatePrincipal(account,now),now);
          await policyDatabase!.withTransaction(async tx=>{
            await privacy.authority.prelock(tx);await privacy.guard(tx);await privacy.authority.assert(tx);
          },{isolation:'read committed'});
          privacyScope=privacy.preserveGuestInstallation?'unclaimed-account':'member';
        }
        authJson(res, { account: account ? { signedIn: true, email: account.user.email,
          recovery: account.session.recoveryUntil !== null,
          accountKey: accountKey(account.user.id),
          ...(privacyScope?{privacyScope}:{}),
        } : { signedIn: false, email: null, recovery: false } }); return true;
      }
      const body = object(await readJson(req), route === 'signup' || route === 'login' ? ['email', 'password']
        : route === 'oauth' ? ['provider'] : route === 'recovery' ? ['email'] : route === 'verify' ? ['code'] : route === 'password' ? ['password'] : []);
      if (route === 'oauth') {
        if (body.provider !== 'google' && body.provider !== 'apple') throw new ApiError(400, 'INVALID_AUTH_INPUT', 'Choose an available sign-in provider.');
        await rate(req, ctx, route);
        if (!(await providers(true))[body.provider]) throw new ApiError(503, 'AUTH_PROVIDER_UNAVAILABLE', 'This sign-in provider is not available. Use email to continue.');
        const { client, storage } = makeClient();
        const { data, error } = await client.auth.signInWithOAuth({ provider: body.provider,
          options: { redirectTo: `${origin}/?auth=callback`, skipBrowserRedirect: true } });
        const verifier = storage.get(`${STORAGE_KEY}-code-verifier`);
        if (error || !data.url || !verifier) throw providerFailure(error, 'other');
        const target = authorizationUrl(data.url, body.provider, origin, verifier);
        cookies.setFlow(res, origin, { version: 1, verifier, purpose: 'oauth', provider: body.provider,
          authorizationUrl: target, expiresAt: now.getTime() + FLOW_MS });
        authJson(res, { status: 'redirect', authorizationUrl: OAUTH_REDIRECT }); return true;
      }
      if (route === 'signup' || route === 'login' || route === 'recovery') {
        const address = email(body.email); const secret = route === 'recovery' ? undefined : password(body.password);
        await rate(req, ctx, route, address);
        const { client, storage } = makeClient();
        if (route === 'login') {
          const { data, error } = await client.auth.signInWithPassword({ email: address, password: secret! });
          if (error || !data.session) throw providerFailure(error, 'login');
          if (!confirmed(data.user)) throw new ApiError(403, 'AUTH_EMAIL_UNVERIFIED', 'Confirm your email address before signing in.');
          const candidate=sessionCookie(data.session);await admitNew(data.user,candidate,now);
          cookies.setSession(res, origin, candidate); cookies.clearFlow(res);
          authJson(res, { status: 'signed_in' }); return true;
        }
        const redirectTo = `${origin}/?auth=callback`;
        const result = route === 'signup'
          ? await client.auth.signUp({ email: address, password: secret!, options: { emailRedirectTo: redirectTo } })
          : await client.auth.resetPasswordForEmail(address, { redirectTo });
        if (result.error && !['user_already_exists', 'email_exists'].includes(result.error.code ?? '')) throw providerFailure(result.error, 'other');
        if (route === 'signup' && result.data && 'session' in result.data && result.data.session) {
          // Confirmation accidentally disabled is a configuration failure, not
          // evidence that an address was verified or that an email was sent.
          await client.auth.signOut({ scope: 'local' }); cookies.clearFlow(res);
          throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Email confirmation is temporarily unavailable. Please try again later.');
        }
        const verifier = storage.get(`${STORAGE_KEY}-code-verifier`);
        if (verifier) cookies.setFlow(res, origin, { version: 1, verifier, email: address,
          purpose: route === 'signup' ? 'signup' : 'recovery', expiresAt: now.getTime() + FLOW_MS });
        // Deliberately identical for existing/unknown addresses. Signup never
        // creates a local signed-in session before email confirmation.
        authJson(res, { status: route === 'signup' ? 'verification_sent' : 'recovery_sent' }); return true;
      }
      if (route === 'verify') {
        await rate(req, ctx, route);
        if (typeof body.code !== 'string' || !/^[A-Za-z0-9_-]{20,512}$/.test(body.code)) throw new ApiError(400, 'AUTH_LINK_INVALID', 'This link is invalid. Request a new one.');
        let flow;
        try { flow = cookies.getFlow(req, origin, now); }
        catch { flow = null; }
        if (!flow) { cookies.clearFlow(res); throw new ApiError(400, 'AUTH_FLOW_EXPIRED', 'Open this link in the browser where you requested it, or request a new link.'); }
        if(googleProof&&flow.purpose==='oauth'){cookies.clearFlow(res);throw new ApiError(400,'AUTH_FLOW_EXPIRED','Start provider sign-in through the configured station path.');}
        if (flow.purpose === 'oauth' && !readiness[flow.provider]) {
          cookies.clearFlow(res); throw new ApiError(503, 'AUTH_PROVIDER_UNAVAILABLE', 'This sign-in provider is not available. Use email to continue.');
        }
        const { client } = makeClient(flow.verifier);
        const { data, error } = await client.auth.exchangeCodeForSession(body.code);
        cookies.clearFlow(res);
        if (error || !data.session) throw providerFailure(error, 'flow');
        if (!confirmed(data.user) || (flow.purpose !== 'oauth' && data.user.email.toLowerCase() !== flow.email)) throw new ApiError(403, 'AUTH_EMAIL_UNVERIFIED', 'The account could not be verified. Request a new link.');
        if (flow.purpose === 'oauth') {
          // Check the exchanged access token with Auth before creating our own
          // session. User metadata or an unverified provider email grant no identity.
          const verified = await client.auth.getUser(data.session.access_token);
          if (verified.error) throw providerFailure(verified.error, 'session');
          if (!confirmed(verified.data.user) || verified.data.user.id !== data.user.id) {
            throw new ApiError(403, 'AUTH_EMAIL_UNVERIFIED', 'The account could not be verified. Try signing in again.');
          }
        }
        // The encrypted purpose is bound to the SDK-created PKCE verifier;
        // a code from another flow cannot be exchanged with this verifier.
        const candidate=sessionCookie(data.session,flow.purpose==='recovery'?now.getTime()+RECOVERY_MS:null);await admitNew(data.user,candidate,now);
        cookies.setSession(res, origin, candidate);
        authJson(res, { status: flow.purpose === 'recovery' ? 'password_required' : 'signed_in' }); return true;
      }
      if (route === 'logout') {
        let session: AuthSessionCookie | null = null;
        try { session = cookies.getSession(req, origin); } catch { /* A malformed cookie can always be cleared. */ }
        if (session && session.expiresAt * 1000 <= now.getTime() + 30_000) {
          try { session = sessionCookie(await refresh(session.refreshToken), session.recoveryUntil); }
          catch (error) {
            // An expired access JWT cannot revoke a still-valid refresh token.
            // Refresh first; a rejected refresh is already signed out, while an
            // outage keeps the cookie so the user can retry the revocation.
            if (error instanceof ApiError && error.status === 401) session = null;
            else throw error;
          }
        }
        if (session) {
          const { client } = makeClient();
          const { error } = await client.auth.admin.signOut(session.accessToken, 'local');
          if (error && ![401, 403, 404].includes(error.status ?? 0)) throw providerFailure(error, 'other');
        }
        cookies.clearSession(res); cookies.clearFlow(res); authJson(res, { status: 'signed_out' }); return true;
      }
      await rate(req, ctx, route);
      const nextPassword = password(body.password), account = await resolved(req);
      if (!account) throw new ApiError(401, 'AUTH_SESSION_REQUIRED', 'Request a password recovery link first.');
      if (account.session.recoveryUntil === null) throw new ApiError(403, 'AUTH_RECOVERY_REQUIRED', 'Use a password recovery link to change your password.');
      const { client } = makeClient();
      const installed = await client.auth.setSession({ access_token: account.session.accessToken, refresh_token: account.session.refreshToken });
      if (installed.error) throw providerFailure(installed.error, 'session');
      // A provider call may wait too. Recheck the captured recovery window
      // immediately before handing off a new remote password mutation.
      assertRecoveryDeadline(account.session);
      const updated = await client.auth.updateUser({ password: nextPassword });
      if (updated.error) throw providerFailure(updated.error, 'other');
      let revocationFailed = false;
      try { revocationFailed = !!(await client.auth.signOut({ scope: 'global' })).error; }
      catch { revocationFailed = true; }
      finally { cookies.clearSession(res); cookies.clearFlow(res); }
      if (revocationFailed) throw new ApiError(503, 'AUTH_PASSWORD_UPDATED', 'Your password was updated. Sign in again; other sessions could not be confirmed signed out.');
      authJson(res, { status: 'password_updated' }); return true;
    },
  };
}
