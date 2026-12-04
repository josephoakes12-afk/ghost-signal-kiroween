// Optional complete hosted composition, used only by the explicit default-off
// factory branch. No DDL/provider activation occurs here. Keys/target/roster are
// trusted server inputs only.
import {createHash,createHmac} from 'node:crypto';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {PostgresDatabase,assertPostgresDatabaseConfiguration} from './postgres-database.js';
import {PostgresProgressStore} from './postgres-store.js';
import {PostgresAccountControls} from './account-controls.js';
import {AppleBoundedDatabase} from './apple-database.js';
import {AppleBudget} from './apple-budget.js';
import type {ProgressRepository} from './repository.js';
import {ProviderSessionStore} from './provider-session-store.js';
import {GoogleProviderProofVerifier} from './google-provider-proof.js';
import {BrowserGoogleProof} from './browser-google-proof.js';
import {NativeGoogleHttp} from './native-google-http.js';
import {NativeAppleHttp} from './native-apple-http.js';
import {AppleProtocolClient} from './apple-protocol.js';
import {AppleGrantStore} from './apple-grant-store.js';
import {AppleOperations} from './apple-operations.js';
import {withAppleAccountDeletion} from './apple-account-controls.js';
import {AppleNotificationBridge} from './apple-notification-bridge.js';
import {AppleNotificationStore} from './apple-notification-store.js';
import {createAppleNotificationReceiver,APPLE_NOTIFICATION_PATH} from './apple-notification-http.js';
import {createHostedAppleMaintenance,claimsHostedAppleMaintenance} from './hosted-apple-maintenance.js';
import {assertAppleRuntimeSchema} from './apple-runtime-schema.js';
import {hostedAppleConfiguration,type HostedAppleConfiguration} from './hosted-apple-config.js';
import {createSupabaseAuth} from './supabase-auth.js';
import {createBrowserProviderProgressScope} from './browser-provider-progress.js';
import {createBrowserProviderCommunityScope,createBrowserProviderCommunityViewScope} from './browser-provider-community.js';
import {createBrowserProviderSessionLifecycle} from './browser-provider-session.js';
import {hostedNativeConfiguration,type HostedNativeConfiguration} from './hosted-native.js';
import {nativePublicClientConfiguration,type NativeClientConfiguration} from './native-client-config.js';
import {NATIVE_API_PREFIX} from './native-constants.js';
import {ApiError} from './types.js';
import {json} from './server.js';

export const HOSTED_PROVIDER_SCOPE='GHOST_SIGNAL_PRIMARY_V1';
type Ready=Readonly<{email:boolean;google:boolean;apple:boolean}>;
interface Roster{
 readonly version:1;readonly serverClientId:string;
 readonly nativeProfile:Readonly<{authorizedParties:readonly string[];allowMissingAuthorizedParty:boolean}>;
 readonly iosClientId:string|null;readonly androidClientId:string|null;
}
export interface HostedProviderConfiguration{
 readonly origin:string;readonly projectUrl:string;readonly publishableKey:string;
 readonly cookieSecret:string;readonly rateSecret:string;readonly bindingSecret:string;
 readonly contextKeys:Readonly<{browser:string;native:string}>;
 readonly configurationHash:string;readonly scope:typeof HOSTED_PROVIDER_SCOPE;
 readonly googleProofEnabled:boolean;readonly roster:Roster|null;
 readonly nativeGoogleEnabled:boolean;
 readonly apple:Readonly<HostedAppleConfiguration>|null;
 readonly appleCronSecret:string|null;
 readonly appleDeploymentHost:string|null;
 readonly web:Readonly<{google:boolean;apple:false}>;
 readonly platforms:Readonly<{ios:Ready;android:Ready}>;
 readonly native:Readonly<HostedNativeConfiguration>|null;
}
const configurations=new WeakSet<object>();
const compositions=new WeakMap<object,Readonly<HostedProviderConfiguration>>();
const invalid=()=>new TypeError('Invalid explicit hosted provider composition.');
function own(input:unknown,allowed:readonly string[]):Record<string,unknown>{
 if(!input||typeof input!=='object'||Array.isArray(input))throw invalid();const out:Record<string,unknown>=Object.create(null);
 for(const key of Reflect.ownKeys(input)){if(typeof key!=='string'||!allowed.includes(key))throw invalid();const field=Object.getOwnPropertyDescriptor(input,key)!;if(!Object.hasOwn(field,'value'))throw invalid();out[key]=field.value;}return out;
}
function envValue(env:NodeJS.ProcessEnv,name:string):string|undefined{
 const field=Object.getOwnPropertyDescriptor(env,name);if(!field)return undefined;if(!Object.hasOwn(field,'value')||field.value!==undefined&&typeof field.value!=='string')throw invalid();return field.value;
}
function bool(env:NodeJS.ProcessEnv,name:string):boolean{
 const value=envValue(env,name);if(value!==undefined&&!['true','false'].includes(value))throw invalid();return value==='true';
}
function required(env:NodeJS.ProcessEnv,name:string):string{const value=envValue(env,name);if(!value)throw invalid();return value;}
function key(env:NodeJS.ProcessEnv,name:string):string{const value=required(env,name);if(Buffer.byteLength(value)<32||Buffer.byteLength(value)>1024)throw invalid();return value;}
function freeze<T>(value:T):T{if(value&&typeof value==='object'){for(const field of Object.values(Object.getOwnPropertyDescriptors(value)))if(Object.hasOwn(field,'value'))freeze(field.value);Object.freeze(value);}return value;}
function client(value:unknown):string{if(typeof value!=='string'||! /^[A-Za-z0-9_-]{1,200}\.apps\.googleusercontent\.com$/.test(value))throw invalid();return value;}
function strictJson(encoded:string):unknown{
 const value:unknown=JSON.parse(encoded),stack:{object:boolean;key:boolean;seen:Set<string>}[]=[];
 // JSON.parse validates grammar; this independent token pass rejects duplicate
 // decoded object keys before a trusted nested roster can silently last-win.
 for(const token of encoded.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\],]/g)){
  const raw=token[0];if(raw==='{'||raw==='['){stack.push({object:raw==='{',key:raw==='{',seen:new Set()});continue;}
  if(raw==='}'||raw===']'){stack.pop();continue;}const top=stack.at(-1);if(raw===','){if(top?.object)top.key=true;continue;}
  if(top?.object&&top.key){const key=JSON.parse(raw)as string;if(top.seen.has(key))throw invalid();top.seen.add(key);top.key=false;}
 }
 return value;
}
function roster(encoded:string):Roster{
 if(Buffer.byteLength(encoded)>8192)throw invalid();let v:Record<string,unknown>;try{v=own(strictJson(encoded),['version','serverClientId','nativeProfile','iosClientId','androidClientId']);}catch{throw invalid();}
 if(Object.keys(v).length!==5||v.version!==1)throw invalid();const profile=own(v.nativeProfile,['authorizedParties','allowMissingAuthorizedParty']);
 if(Object.keys(profile).length!==2||typeof profile.allowMissingAuthorizedParty!=='boolean'||!Array.isArray(profile.authorizedParties)||profile.authorizedParties.length>4)throw invalid();
 const parties=profile.authorizedParties.map(client);if(new Set(parties).size!==parties.length)throw invalid();
 return Object.freeze({version:1,serverClientId:client(v.serverClientId),nativeProfile:Object.freeze({authorizedParties:Object.freeze(parties.sort()),allowMissingAuthorizedParty:profile.allowMissingAuthorizedParty}),iosClientId:v.iosClientId===null?null:client(v.iosClientId),androidClientId:v.androidClientId===null?null:client(v.androidClientId)});
}
/** Exact own env settings. Disabled mode never reads keys/rosters or allocates a
 * pool; the legacy factory is untouched and does not call this function yet. */
export function hostedProviderConfiguration(env:NodeJS.ProcessEnv):Readonly<HostedProviderConfiguration>|null{
 if(!env||typeof env!=='object'||Array.isArray(env))throw invalid();
 if(!bool(env,'GHOST_SIGNAL_PROVIDER_POLICY_ENABLED')){
  if(bool(env,'GHOST_SIGNAL_GOOGLE_PROOF_ENABLED')||bool(env,'GHOST_SIGNAL_NATIVE_GOOGLE_ENABLED'))throw invalid();
  hostedAppleConfiguration(env,{nativeEnabled:false,policyEnabled:false,forbiddenSecrets:[]});return null;
 }
 if(envValue(env,'DATABASE_PROVIDER')!=='supabase'||envValue(env,'AUTH_ENABLED')!=='true'||envValue(env,'VERCEL_ENV')!=='production')throw invalid();
 const origin=required(env,'APP_ORIGIN'),projectUrl=required(env,'SUPABASE_URL'),publishableKey=required(env,'SUPABASE_PUBLISHABLE_KEY');
 let app:URL,project:URL;try{app=new URL(origin);project=new URL(projectUrl);}catch{throw invalid();}
 if(app.protocol!=='https:'||app.origin!==origin||app.username||app.password||project.protocol!=='https:'||project.origin!==projectUrl||! /^[a-z0-9]{20}\.supabase\.co$/.test(project.hostname)||project.username||project.password)throw invalid();
 // Reuse the public-key/JWT whitelist; this object is never used as authority.
 nativePublicClientConfiguration({apiBaseUrl:origin+NATIVE_API_PREFIX,auth:{projectUrl,publishableKey,callbackUrl:origin+'/auth/native/callback'}},{origins:[origin],deletionReceipts:false});
 if(!publishableKey.startsWith('sb_publishable_')){
  const claim=JSON.parse(Buffer.from(publishableKey.split('.')[1],'base64url').toString('utf8'))as Record<string,unknown>;
  if(claim.ref!==undefined&&claim.ref!==project.hostname.slice(0,20))throw invalid();
 }
 const cookieSecret=key(env,'AUTH_COOKIE_SECRET'),rateSecret=key(env,'RATE_LIMIT_SECRET'),bindingSecret=key(env,'GHOST_SIGNAL_PROVIDER_BINDING_SECRET');
 const native=hostedNativeConfiguration(Object.fromEntries(Object.keys(env).map(name=>[name,envValue(env,name)])));
 const domains=[cookieSecret,rateSecret,...['CRON_SECRET','GHOST_SIGNAL_NATIVE_CREDENTIAL_SECRET','GHOST_SIGNAL_NATIVE_PLAYER_BINDING_SECRET','GHOST_SIGNAL_NATIVE_ACCOUNT_BINDING_SECRET','GHOST_SIGNAL_NATIVE_DELETION_RECEIPT_SECRET'].map(name=>envValue(env,name)),...(native?.previousCredentialKeys.map(v=>v.secret)??[])];
 if(domains.includes(bindingSecret))throw invalid();
 const apple=hostedAppleConfiguration(env,{nativeEnabled:native!==null,policyEnabled:true,forbiddenSecrets:[bindingSecret,...domains.filter((value):value is string=>typeof value==='string')]});
 const appleCronSecret=apple?key(env,'CRON_SECRET'):null;
 const appleDeploymentHost=apple?envValue(env,'VERCEL_URL')??null:null;
 if(appleDeploymentHost!==null&&! /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.vercel\.app$/.test(appleDeploymentHost))throw invalid();
 const googleProofEnabled=bool(env,'GHOST_SIGNAL_GOOGLE_PROOF_ENABLED'),webGoogle=bool(env,'GHOST_SIGNAL_WEB_GOOGLE_READY');
 if(bool(env,'GHOST_SIGNAL_WEB_APPLE_READY'))throw invalid();
 const ready=(platform:'IOS'|'ANDROID'):Ready=>Object.freeze({email:bool(env,`GHOST_SIGNAL_NATIVE_${platform}_EMAIL_READY`),google:bool(env,`GHOST_SIGNAL_NATIVE_${platform}_GOOGLE_READY`),apple:platform==='IOS'&&apple?.iosReady===true});
 const ios=ready('IOS'),android=ready('ANDROID'),nativeGoogle=ios.google||android.google;
 // Explicit prepared transport supports signed-device acceptance while public
 // provider availability stays false. Existing ready=true remains compatible.
 const nativeGoogleEnabled=bool(env,'GHOST_SIGNAL_NATIVE_GOOGLE_ENABLED')||nativeGoogle;
 if(!native&&(ios.email||ios.google||android.email||android.google||nativeGoogleEnabled)||!googleProofEnabled&&(webGoogle||nativeGoogleEnabled))throw invalid();
 const approved=googleProofEnabled?roster(required(env,'GHOST_SIGNAL_GOOGLE_PROOF_ROSTER')):null;
 if(approved){
  if(nativeGoogleEnabled&&(!approved.nativeProfile.authorizedParties.length||![approved.iosClientId,approved.androidClientId].some(id=>id!==null&&approved.nativeProfile.authorizedParties.includes(id))))throw invalid();
  for(const[enabled,id]of[[ios.google,approved.iosClientId],[android.google,approved.androidClientId]]as const)if(enabled&&(!id||!approved.nativeProfile.authorizedParties.includes(id)))throw invalid();
  for(const[name,expected]of[['GHOST_SIGNAL_NATIVE_GOOGLE_SERVER_CLIENT_ID',approved.serverClientId],['GHOST_SIGNAL_NATIVE_GOOGLE_IOS_CLIENT_ID',approved.iosClientId]]as const){const supplied=envValue(env,name);if(supplied!==undefined&&supplied!==expected)throw invalid();}
 }
 const platforms=Object.freeze({ios,android}),web=Object.freeze({google:webGoogle,apple:false as const});
 const securityTuple=['ghost-signal:provider-configuration:v1',origin,origin+'/?auth=callback',origin+'/auth/reconnect.html',origin+'/auth/native/callback',projectUrl,HOSTED_PROVIDER_SCOPE,approved,'native-sha256-nonce-v1','bff-pkce-preflight-v1',apple?.securityProfile??null];
 const configurationHash=createHash('sha256').update(JSON.stringify(securityTuple)).digest('hex');
 const derive=(purpose:string)=>createHmac('sha256',bindingSecret).update('ghost-signal:hosted:provider-context-key:v1\0'+purpose).digest('hex');
 const result=Object.freeze({origin,projectUrl,publishableKey,cookieSecret,rateSecret,bindingSecret,contextKeys:Object.freeze({browser:derive('browser'),native:derive('native')}),configurationHash,scope:HOSTED_PROVIDER_SCOPE,googleProofEnabled,nativeGoogleEnabled,apple,appleCronSecret,appleDeploymentHost,roster:approved,web,platforms,
  native:native?Object.freeze({...native,previousCredentialKeys:Object.freeze(native.previousCredentialKeys.map(v=>Object.freeze({...v})))}):null});
 configurations.add(result);return result;
}

export interface HostedProviderDependencies{
 /** Passed together from the existing validated canonical constructor. Never
  * select/rebind a target from a request or construct a pool per request. */
 readonly database:PostgresDatabase;readonly connectionString:string;readonly ca:string;
 readonly getClientIp:(request:IncomingMessage)=>string;
 /** Trusted local protocol fixtures only; no env/network endpoint override. */
 readonly fetchImpl?:typeof fetch;
}
/** Returns complete hooks ONLY; no runtime/HTTP router installs them here.
 * Constructor is synchronous and runs no migration/readiness/network query. */
export function createHostedProviderComposition(configuration:Readonly<HostedProviderConfiguration>|null,input:HostedProviderDependencies){
 if(configuration===null)return null;
 if(!configurations.has(configuration))throw invalid();
 const deps=own(input,['database','connectionString','ca','getClientIp','fetchImpl']);
 if(!(deps.database instanceof PostgresDatabase)||typeof deps.connectionString!=='string'||typeof deps.ca!=='string'||!deps.ca.includes('-----BEGIN CERTIFICATE-----')||typeof deps.getClientIp!=='function'||deps.fetchImpl!==undefined&&typeof deps.fetchImpl!=='function')throw invalid();
 assertPostgresDatabaseConfiguration(deps.database,deps.connectionString,deps.ca);
 const database=deps.database,raw=new PostgresProgressStore(database),baseControls=new PostgresAccountControls(database),policy=new ProviderSessionStore(database,{bindingSecret:configuration.bindingSecret}),getClientIp=deps.getClientIp as HostedProviderDependencies['getClientIp'];
 const nativeGoogle=configuration.nativeGoogleEnabled;
 const needed=configuration.web.google||nativeGoogle;
 // ONE pool for this enabled composition, shared by all proof objects/requests.
 // Its constructor enforces max<=2 and the unchanged strict TLS options.
 // One pool also owns bounded metadata readiness/retention when issuance is
 // paused. It is never constructed per request or per cron invocation.
 const bounded=new AppleBoundedDatabase(deps.connectionString,{ca:deps.ca,maxConnections:2});
 const apple=configuration.apple,transport=deps.fetchImpl?{fetchImpl:deps.fetchImpl as typeof fetch}:{};
 const appleProtocol=apple?new AppleProtocolClient({signer:apple.signer,...transport}):undefined;
 const appleBinding=apple?{database:bounded,protocol:appleProtocol!,cipher:apple.cipher,reservationSecret:apple.reservationSecret,configurationHash:configuration.configurationHash,scope:apple.scope}:undefined;
 // A fixed scalar incident contains no identity, private handle or provider body.
 const appleOperations=apple?new AppleOperations({...appleBinding!,onIncident:event=>{console.error(JSON.stringify({component:'apple-custody',...event}));return undefined;}}):undefined;
 const controls=apple?withAppleAccountDeletion(baseControls,new AppleGrantStore(database,{cipher:apple.cipher,reservationSecret:apple.reservationSecret,responseCustody:true})):baseControls;
 const subjectSecret=apple?createHmac('sha256',configuration.bindingSecret).update('ghost-signal:hosted:apple-notification-subject:v1').digest('hex'):undefined;
 const bridgeOptions=apple?{database:bounded,providerStore:policy,clientId:apple.clientId,scope:apple.scope,subjectSecret:subjectSecret!}:undefined;
 const bridge=apple?new AppleNotificationBridge(bridgeOptions!):undefined;
 bridge?.assertComposition(bridgeOptions!);
 const notificationOptions=apple?{origin:configuration.origin,bridge:bridge!,rateSecret:configuration.rateSecret,getClientIp,...transport}:undefined;
 const notifications=apple?createAppleNotificationReceiver(notificationOptions!):undefined;
 notifications?.assertComposition(notificationOptions!);
 const appleMaintenance=apple?createHostedAppleMaintenance({origin:configuration.origin,...(configuration.appleDeploymentHost?{deploymentHost:configuration.appleDeploymentHost}:{}),cronSecret:configuration.appleCronSecret!,configuration:apple,operations:appleOperations!,binding:appleBinding!}):null;
 const approved=configuration.roster;
 const proof=needed?new GoogleProviderProofVerifier({profiles:[{audience:approved!.serverClientId,authorizedParties:approved!.nativeProfile.authorizedParties.length?approved!.nativeProfile.authorizedParties:[approved!.serverClientId],allowMissingAuthorizedParty:approved!.nativeProfile.allowMissingAuthorizedParty}]}):undefined;
 const common={database:bounded!,supabaseUrl:configuration.projectUrl,publishableKey:configuration.publishableKey,audience:approved?.serverClientId??'',scope:configuration.scope,configurationHash:configuration.configurationHash,proof:proof!,...(deps.fetchImpl?{fetchImpl:deps.fetchImpl as typeof fetch}:{})};
 const browserProof=configuration.web.google?new BrowserGoogleProof({...common,bindingSecret:configuration.bindingSecret,contextSecret:configuration.contextKeys.browser}):undefined;
 let lifecycle:ReturnType<typeof createBrowserProviderSessionLifecycle>;
 const baseAuth=createSupabaseAuth({supabaseUrl:configuration.projectUrl,publishableKey:configuration.publishableKey,cookieSecret:configuration.cookieSecret,origins:[configuration.origin],secureCookies:true,accountControls:controls,providerReadiness:configuration.web,scopedPrivacy:true,
  providerPolicy:{database,store:policy,configurationHash:configuration.configurationHash},rateLimit:{secret:configuration.rateSecret,getClientIp,consume:(...args)=>raw.consumeRateLimit(...args)},
  capturePrivacyOwner:(...args)=>lifecycle.capturePrivacy(...args),...(browserProof?{googleProof:browserProof}:{}),...(deps.fetchImpl?{fetchImpl:deps.fetchImpl as typeof fetch}:{})});
 const canonical=(req:IncomingMessage)=>req.headers.host===new URL(configuration.origin).host;
 const auth=Object.freeze({...baseAuth,
  getAccount:(req:IncomingMessage)=>canonical(req)?baseAuth.getAccount(req):Promise.resolve(null),
  getPrivateAuthority:(req:IncomingMessage)=>canonical(req)?baseAuth.getPrivateAuthority(req):Promise.resolve(null),
  extension:(...args:Parameters<typeof baseAuth.extension>)=>{if(!canonical(args[0])){if(isProviderAccountPath(args[2].path))throw new ApiError(403,'FORBIDDEN_ORIGIN','Use the canonical station page for account changes.');return Promise.resolve(false);}return baseAuth.extension(...args);},
  ...(baseAuth.earlyAuthExtension?{earlyAuthExtension:Object.freeze({claims:baseAuth.earlyAuthExtension.claims,handle:async(...args:Parameters<typeof baseAuth.earlyAuthExtension.handle>)=>{if(!canonical(args[0]))throw new ApiError(403,'FORBIDDEN_ORIGIN','Use the canonical station page for account changes.');return baseAuth.earlyAuthExtension!.handle(...args);}})}:{}),
 });
 const scopes={database,policy,getAuthority:auth.getPrivateAuthority,configurationHash:configuration.configurationHash};
 lifecycle=createBrowserProviderSessionLifecycle(scopes);
 const web=Object.freeze({auth,withProgressOwner:createBrowserProviderProgressScope({...scopes,playerBindingSecret:configuration.rateSecret}),withPlayerOwner:createBrowserProviderCommunityScope(scopes),withPlayerView:createBrowserProviderCommunityViewScope(scopes),withSessionOwner:lifecycle.withSessionOwner});
 const googleProvider=nativeGoogle?new NativeGoogleHttp({...common,providerBindingSecret:configuration.bindingSecret,accountBindingSecret:configuration.native!.accountBindingSecret,contextSecret:configuration.contextKeys.native}):undefined;
 const appleProvider=apple?.enabled?new NativeAppleHttp({database:bounded,supabaseUrl:configuration.projectUrl,publishableKey:configuration.publishableKey,providerBindingSecret:configuration.bindingSecret,accountBindingSecret:configuration.native!.accountBindingSecret,contextSecret:configuration.contextKeys.native,reservationSecret:apple.reservationSecret,configurationHash:configuration.configurationHash,audience:apple.clientId,scope:apple.scope,protocol:appleProtocol!,cipher:apple.cipher,accountControls:controls,operations:appleOperations!,onCustodyUnresolved:()=>undefined,...transport}):undefined;
 appleProvider?.assertComposition(controls,configuration.configurationHash);
 appleProvider?.assertOperations(appleOperations);
 const clientConfiguration:NativeClientConfiguration|undefined=configuration.native?freeze({
  apiBaseUrl:configuration.origin+NATIVE_API_PREFIX,auth:{projectUrl:configuration.projectUrl,publishableKey:configuration.publishableKey,callbackUrl:configuration.origin+'/auth/native/callback',platforms:{
   ios:{providers:configuration.platforms.ios,...(configuration.platforms.ios.google?{google:{clientId:approved!.iosClientId!,serverClientId:approved!.serverClientId}}:{})},
   android:{providers:configuration.platforms.android,...(configuration.platforms.android.google?{google:{serverClientId:approved!.serverClientId}}:{})},
  }}}):undefined;
 if(!!auth.earlyAuthExtension!==configuration.web.google||!!googleProvider!==nativeGoogle)throw invalid();
 let closed=false;
 const result=Object.freeze({configurationHash:configuration.configurationHash,scope:configuration.scope,
  browser:web,native:Object.freeze({providerPolicy:Object.freeze({store:policy,configurationHash:configuration.configurationHash}),...(googleProvider?{googleProvider}:{}),...(apple?{accountControls:controls}:{}),...(appleProvider?{appleProvider}:{}),...(clientConfiguration?{clientConfiguration}:{} )}),
  appleIngress:apple?Object.freeze({notifications:notifications!,maintenance:appleMaintenance!}):null,
  /** No private rows/tokens/config keys are included in this public snapshot. */
  publicNative:clientConfiguration?nativePublicClientConfiguration(clientConfiguration,{origins:[configuration.origin],deletionReceipts:true,guestDeletionReceipts:configuration.native!.guestDeletionReceipts,unclaimedAccountPrivacy:configuration.native!.unclaimedAccountPrivacy}):undefined,
  maintenance:Object.freeze({
   checkHealth:async()=>{const budget=new AppleBudget(apple?8000:2000),tx=bounded.forBudget(budget);
    const rows=await tx.query(`SELECT current_user AS role,r.rolsuper,r.rolbypassrls,r.rolcreaterole,r.rolcreatedb,r.rolreplication,
      has_function_privilege(current_user,'ghost_signal.provider_session_facts(uuid,uuid)'::regprocedure,'EXECUTE') AS facts,
      has_function_privilege(current_user,'ghost_signal.provider_pkce_preflight(text,text)'::regprocedure,'EXECUTE') AS preflight,
      has_function_privilege(current_user,'ghost_signal.provider_account_authority(uuid,uuid,text)'::regprocedure,'EXECUTE') AS authority FROM pg_roles r WHERE r.rolname=current_user`);
    if(rows.length!==1||rows[0].role!=='ghost_signal_owner'||['rolsuper','rolbypassrls','rolcreaterole','rolcreatedb','rolreplication'].some(name=>rows[0][name]!==false)||rows[0].facts!==true||rows[0].preflight!==true||rows[0].authority!==true)throw new Error('Provider policy readiness is unavailable.');
    await tx.query(`SELECT i.intent_hash,i.identity_binding_hash,i.phase,a.user_id,a.session_id,a.identity_binding_hash,f.provider,f.scope,f.subject_hash,f.epoch
      FROM ghost_signal.provider_auth_intents i,ghost_signal.provider_session_attestations a,ghost_signal.provider_security_fences f WHERE false`);
    if(appleOperations){
     await tx.withTransaction(assertAppleRuntimeSchema,{readOnly:true,isolation:'repeatable read'});
     const health=await appleOperations.health(budget);if(!health.ready)throw new Error('Apple recovery readiness is unavailable.');
    }
    budget.assert();
   },
   cleanup:async(milliseconds:number)=>{
    if(!Number.isInteger(milliseconds)||milliseconds<1||milliseconds>8000)throw invalid();
    const budget=new AppleBudget(milliseconds),tx=bounded.forBudget(budget);
    const counts=await new ProviderSessionStore(tx,{bindingSecret:configuration.bindingSecret}).cleanup();
    if(apple&&budget.remaining()>=1000)await new AppleNotificationStore(tx,{clientId:apple.clientId,subjectSecret:subjectSecret!}).cleanup();
    budget.assert();return counts;
   },
  }),
  close:async()=>{if(closed)return;closed=true;await bounded?.close();},
 });
 compositions.set(result,configuration);return result;
}
export type HostedProviderComposition=NonNullable<ReturnType<typeof createHostedProviderComposition>>;
/** Provider-to-server and scheduled requests have their own fixed ingress.
 * Reserve these paths even while disabled; they never enter browser Auth. */
export function withHostedAppleIngress(handler:(req:IncomingMessage,res:ServerResponse)=>Promise<void>,composition:HostedProviderComposition|null){
 if(composition&&!compositions.has(composition))throw invalid();
 const ingress=composition?.appleIngress;
 return async(req:IncomingMessage,res:ServerResponse)=>{
  if(claimsHostedAppleMaintenance(req.url)){
   if(ingress&&await ingress.maintenance(req,res))return;
   json(res,404,{error:{code:'NOT_FOUND',message:'Not found.'}});return;
  }
  let path=req.url??'';try{path=decodeURIComponent(new URL(path,'https://reserved.invalid').pathname);}catch{/* Only literal reserved prefixes below are relevant. */}
  if(/^\/api\/auth\/apple\/notifications/i.test(path)){
   if(req.url===APPLE_NOTIFICATION_PATH&&ingress&&await ingress.notifications(req,res))return;
   json(res,404,{error:{code:'NOT_FOUND',message:'Not found.'}});return;
  }
  await handler(req,res);
 };
}
function isProviderAccountPath(path:string):boolean{return /^\/api\/(?:auth|account)(?:\/|$|\?)/.test(path);}
/** CPU-only before generic quota/body work. Aliases keep public/guest API
 * dispatch but never resolve Auth or run account/proof operations. */
export function withHostedProviderCanonicalAuth(handler:(req:IncomingMessage,res:ServerResponse)=>Promise<void>,origin:string){
 const host=new URL(origin).host;
 return async(req:IncomingMessage,res:ServerResponse)=>{let path=req.url??'/';try{if(path.length<=2048)path=decodeURIComponent(path);}catch{/* Existing CPU path validation handles malformed encoding. */}
  if(req.headers.host!==host&&isProviderAccountPath(path)){json(res,403,{error:{code:'FORBIDDEN_ORIGIN',message:'Use the canonical station page for account changes.'}});return;}await handler(req,res);
 };
}
/** Only a complete branded composition with matching immutable native keys may
 * replace factory policy/metadata. This never takes request fields. */
export function assertHostedProviderComposition(value:unknown,expected:{native:HostedNativeConfiguration;projectUrl:string;publishableKey:string;rateSecret:string}):asserts value is HostedProviderComposition{
 const source=value&&typeof value==='object'?compositions.get(value):undefined,native=source?.native;
 if(!source||!native||source.projectUrl!==expected.projectUrl||source.publishableKey!==expected.publishableKey||source.rateSecret!==expected.rateSecret)throw invalid();
 const fields=own(expected.native,['origin','credentialSecret','previousCredentialKeys','playerBindingSecret','accountBindingSecret','deletionReceiptSecret','guestDeletionReceipts','unclaimedAccountPrivacy']);
 for(const name of ['origin','credentialSecret','playerBindingSecret','accountBindingSecret','deletionReceiptSecret','guestDeletionReceipts','unclaimedAccountPrivacy']as const)if(fields[name]!==native[name])throw invalid();
 if(!Array.isArray(fields.previousCredentialKeys)||fields.previousCredentialKeys.length!==native.previousCredentialKeys.length)throw invalid();
 for(let i=0;i<native.previousCredentialKeys.length;i++){const key=own(fields.previousCredentialKeys[i],['secret','notBefore','acceptUntil']);for(const name of ['secret','notBefore','acceptUntil']as const)if(key[name]!==native.previousCredentialKeys[i][name])throw invalid();}
}
/** Additional bounded retention on the existing authenticated cleanup route;
 * this does not impose a new deadline on the unchanged legacy base cleanup. */
export function withHostedProviderMaintenance(store:ProgressRepository,maintenance:HostedProviderComposition['maintenance'],monotonic:()=>number=()=>performance.now()):ProgressRepository{
 if(typeof store.cleanup!=='function'||typeof maintenance.cleanup!=='function'||typeof maintenance.checkHealth!=='function'||typeof monotonic!=='function')throw invalid();
 const cleanup=store.cleanup.bind(store);
 return{createSession:store.createSession.bind(store),findSession:store.findSession.bind(store),getProgress:store.getProgress.bind(store),mutateProgress:store.mutateProgress.bind(store),
  ...(store.listProgress?{listProgress:store.listProgress.bind(store)}:{}),...(store.deleteSession?{deleteSession:store.deleteSession.bind(store)}:{}),...(store.consumeRateLimit?{consumeRateLimit:store.consumeRateLimit.bind(store)}:{}),
  checkHealth:async()=>{await store.checkHealth?.();await maintenance.checkHealth();},
  cleanup:async now=>{const started=monotonic(),result=await cleanup(now),elapsed=monotonic()-started;if(!Number.isFinite(elapsed)||elapsed<0)throw invalid();
   if(elapsed<15000){const available=Math.min(8000,Math.floor(23000-elapsed));if(available>=1000){const counts=await maintenance.cleanup(available);for(const name of ['intents','attestations','fences']as const)if(!Number.isSafeInteger(counts[name])||counts[name]<0||counts[name]>1000)throw invalid();}}
   return result;
  }};
}
