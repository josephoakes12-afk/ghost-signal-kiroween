// Optional pure native authority. No runtime installation or remote HTTP in SQL.
import type { AccountAuthority } from './account-controls.js';
import type { NativeIdentity } from './native-identity.js';
import type { SessionRecord } from './repository.js';
import { providerUuid } from './provider-session-policy.js';
import { captureProviderAccountPolicy,providerAccountAuthority,type ProviderAccountPolicy } from './provider-account-authority.js';
import { ApiError } from './types.js';
import { DELETION_COMMIT_MS } from './native-deletion-receipts.js';

export interface NativeProviderPolicy extends ProviderAccountPolicy {}
const invalid = () => new ApiError(401, 'AUTH_SESSION_INVALID', 'Sign in again to reconnect your account.');
export function captureNativeProviderPolicy(value: NativeProviderPolicy | undefined): Readonly<NativeProviderPolicy> | undefined {
  return captureProviderAccountPolicy(value);
}

/** Identity/token have ALREADY passed remote verification. Token decoding only
 * captures the exact session and deadline for private final SQL authority. */
export function nativeProviderAuthority(input: { identity?: NativeIdentity; accessToken?: string; session?: Readonly<SessionRecord> },
  policy: Readonly<NativeProviderPolicy> | undefined): Readonly<AccountAuthority> | undefined {
  if (!policy || !input.identity) return undefined;
  const userId = input.identity.userId, accountId = input.identity.id, token = input.accessToken;
  let sessionId: string, accessExpiresAt: number;
  try {
    if (!providerUuid(userId) || accountId !== 'supabase:' + userId || typeof token !== 'string' || token.length > 4096
      || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) throw invalid();
    const encoded = token.split('.')[1], bytes = Buffer.from(encoded, 'base64url'); if (bytes.toString('base64url') !== encoded) throw invalid();
    const claims = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!claims || claims.sub !== userId || !providerUuid(claims.session_id) || claims.role !== 'authenticated' || !Number.isSafeInteger(claims.exp)) throw invalid();
    sessionId = claims.session_id; accessExpiresAt = claims.exp * 1000;
    if (!Number.isSafeInteger(accessExpiresAt) || accessExpiresAt <= 0) throw invalid();
  } catch { throw invalid(); }
  const installationExpiresAt = input.session === undefined ? undefined : Date.parse(input.session.expiresAt);
  if (installationExpiresAt !== undefined && (!Number.isSafeInteger(installationExpiresAt) || installationExpiresAt <= 0)) throw invalid();
  return providerAccountAuthority({userId,sessionId,accountId,accessExpiresAt,...(installationExpiresAt===undefined?{}:{installationExpiresAt})},policy);
}

/** A syntactically parsed deadline can only refuse more work, never authorize
 * deletion. The one-shot receipt guard still verifies MAC/owner/ledger first. */
export function nativeReceiptDeadlineAuthority(authority:Readonly<AccountAuthority>|undefined,expires:number,clock:()=>Date):Readonly<AccountAuthority>|undefined{
  if(!authority)return undefined; // Preserve the absent-policy legacy path.
  if(!Number.isSafeInteger(expires)||expires<=0||typeof clock!=='function')throw new TypeError('A captured receipt deadline is required.');
  const assertDeadlines=()=>{
    if(authority.assertDeadlines){const returned=authority.assertDeadlines();if(returned!==undefined){void Promise.resolve(returned).catch(()=>{});throw new TypeError('Deadline assertions must finish synchronously.');}}
    const now=clock(),ms=now instanceof Date?now.getTime():NaN;
    if(!Number.isSafeInteger(ms)||ms<=0||expires<=ms||expires>ms+DELETION_COMMIT_MS)
      throw new ApiError(409,'DELETION_RECEIPT_EXPIRED','Prepare a new deletion request before continuing.');
    return undefined;
  };
  return Object.freeze({prelock:authority.prelock,assertDeadlines,assert:async(tx:Parameters<AccountAuthority['assert']>[0])=>{
    await authority.assert(tx);assertDeadlines();
  }});
}
