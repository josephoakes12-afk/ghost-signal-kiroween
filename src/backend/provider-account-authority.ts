// Pure exact-session authority shared by the optional browser/native adapters.
// The caller MUST have remotely verified its immutable principal before SQL.
import type { AccountAuthority } from './account-controls.js';
import { providerHash, providerUuid, readProviderAccountAuthority } from './provider-session-policy.js';
import { ProviderSessionStore } from './provider-session-store.js';
import { ApiError } from './types.js';

export interface ProviderAccountPolicy {
  readonly store: ProviderSessionStore;
  readonly configurationHash: string;
  readonly clock?: () => Date;
}
export interface ProviderAccountPrincipal {
  readonly userId:string;readonly sessionId:string;readonly accountId:string;
  readonly accessExpiresAt:number;readonly installationExpiresAt?:number;
}
const invalid=()=>new ApiError(401,'AUTH_SESSION_INVALID','Sign in again to reconnect your account.');
export function captureProviderAccountPolicy(value:ProviderAccountPolicy|undefined):Readonly<ProviderAccountPolicy>|undefined{
  if(value===undefined)return undefined;
  if(!value||typeof value!=='object'||Reflect.ownKeys(value).some(key=>typeof key!=='string'||!['store','configurationHash','clock'].includes(key)))throw new TypeError('Explicit provider policy dependencies are required.');
  const fields=Object.getOwnPropertyDescriptors(value);
  if(!fields.store||!Object.hasOwn(fields.store,'value')||!(fields.store.value instanceof ProviderSessionStore)
    ||!fields.configurationHash||!Object.hasOwn(fields.configurationHash,'value')||!providerHash(fields.configurationHash.value)
    ||fields.clock&&(!Object.hasOwn(fields.clock,'value')||fields.clock.value!==undefined&&typeof fields.clock.value!=='function'))throw new TypeError('Explicit provider policy dependencies are required.');
  return Object.freeze({store:fields.store.value,configurationHash:fields.configurationHash.value,...(fields.clock?.value?{clock:fields.clock.value}:{})});
}
export function providerAccountAuthority(principal:Readonly<ProviderAccountPrincipal>,policy:Readonly<ProviderAccountPolicy>):Readonly<AccountAuthority>{
  const{userId,sessionId,accountId,accessExpiresAt,installationExpiresAt}=principal;
  if(!providerUuid(userId)||!providerUuid(sessionId)||accountId!=='supabase:'+userId
    ||!Number.isSafeInteger(accessExpiresAt)||accessExpiresAt<=0
    ||installationExpiresAt!==undefined&&(!Number.isSafeInteger(installationExpiresAt)||installationExpiresAt<=0))throw invalid();
  const{store,configurationHash}=policy,clock=policy.clock??(()=>new Date());
  const assertDeadlines=()=>{
    const now=clock(),ms=now instanceof Date?now.getTime():NaN;
    if(!Number.isSafeInteger(ms)||ms<=0||accessExpiresAt<=ms)throw invalid();
    if(installationExpiresAt!==undefined&&installationExpiresAt<=ms)throw new ApiError(401,'SESSION_REQUIRED','Reconnect this installation before continuing.');
    return undefined;
  };
  const authority:AccountAuthority={assertDeadlines,prelock:async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['gs-account:'+accountId]);
    const current=await readProviderAccountAuthority(tx,userId,sessionId);assertDeadlines();
    if(!current?.accountActive||!current.live||!current.confirmed)throw invalid();
  },assert:async tx=>{
    assertDeadlines();const decision=await store.decision(tx,userId,sessionId,configurationHash);assertDeadlines();
    if(decision==='invalid')throw invalid();
    if(decision==='recovery-only')throw new ApiError(403,'AUTH_RECOVERY_REQUIRED','Finish resetting your password before opening account progress.');
    if(decision==='fresh-proof-required')throw new ApiError(403,'AUTH_PROVIDER_PROOF_REQUIRED','Sign in again to verify this provider session.');
  }};
  return Object.freeze(authority);
}
