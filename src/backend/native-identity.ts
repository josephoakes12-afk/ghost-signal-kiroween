// Additive native identity verification. Browser cookie authentication is unchanged.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createClient, type User } from '@supabase/supabase-js';
import type { AccountControls, AccountIdentity } from './account-controls.js';
import { validateStationName } from './community.js';
import { ApiError } from './types.js';
import { AppleBudget } from './apple-budget.js';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const INVALID = () => new ApiError(401, 'AUTH_SESSION_INVALID', 'Sign in again to reconnect your account.');
const UNAVAILABLE = () => new ApiError(503, 'AUTH_UNAVAILABLE', 'Account sign-in is temporarily unavailable. Please try again.');
const TIMEOUT_MS = 8000;
export interface NativeAppleIdentityWitness {
  readonly subject: string; readonly identityId: string; readonly userId: string; readonly sessionId: string; readonly accessExpiresAt: number;
}
const appleWitnesses = new WeakMap<NativeIdentity, NativeAppleIdentityWitness & { id: string; accountKey: string; verifiedAt: number }>();

export interface NativeIdentity {
  readonly id: string;
  readonly userId: string;
  readonly accountKey: string;
  readonly suggestedDisplayName?: string;
  readonly identity: AccountIdentity;
}
export interface NativeIdentityOptions {
  supabaseUrl: string;
  publishableKey: string;
  bindingSecret: string;
  /** Required: a remotely valid JWT alone does not prove a still-live session. */
  accountControls: Pick<AccountControls, 'assertSession'>;
  fetchImpl?: typeof fetch;
}

function publicKey(value: string): boolean {
  if (typeof value !== 'string' || value.length > 2048) return false;
  if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(value)) return true;
  try {
    return value.split('.').length === 3
      && JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString('utf8')).role === 'anon';
  } catch { return false; }
}

type Claims = Record<string, unknown> & { sub: string; session_id: string; exp: number };
function readClaims(token: unknown, now: Date): Claims {
  // These are rejection checks only. No decoded claim grants identity or ownership.
  if (typeof token !== 'string' || token.length < 20 || token.length > 4096
    || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)
    || !Number.isFinite(now.getTime())) throw INVALID();
  let claims: unknown;
  try {
    const encoded = token.split('.')[1];
    const decoded = Buffer.from(encoded, 'base64url');
    if (decoded.toString('base64url') !== encoded) throw INVALID();
    claims = JSON.parse(decoded.toString('utf8'));
  } catch { throw INVALID(); }
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) throw INVALID();
  const value = claims as Record<string, unknown>;
  const audience = value.aud;
  if (typeof value.sub !== 'string' || !UUID.test(value.sub)
    || typeof value.session_id !== 'string' || !UUID.test(value.session_id)
    || !Number.isSafeInteger(value.exp) || Number(value.exp) * 1000 <= now.getTime()
    || value.role !== 'authenticated' || value.is_anonymous === true
    || !(audience === 'authenticated' || (Array.isArray(audience) && audience.includes('authenticated')))
    || (value.nbf !== undefined && (!Number.isSafeInteger(value.nbf) || Number(value.nbf) * 1000 > now.getTime()))) throw INVALID();
  return value as Claims;
}

function suggestion(user: User): string | undefined {
  const metadata: unknown = user.user_metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  for (const field of ['given_name', 'full_name', 'name']) {
    const value = (metadata as Record<string, unknown>)[field];
    if (typeof value !== 'string' || value.length > 256) continue;
    try { return validateStationName(value).displayName; }
    catch { /* Private, moderated suggestion only; explicit public confirmation follows. */ }
  }
  return undefined;
}

function appleSubject(user: User): { subject: string; identityId: string } | undefined {
  if (!Array.isArray(user.identities) || user.identities.length > 32) return undefined;
  const ownValue = (value: unknown, name: string): unknown => {
    if (!value || typeof value !== 'object') return undefined;
    const field = Object.getOwnPropertyDescriptor(value, name); return field && Object.hasOwn(field, 'value') ? field.value : undefined;
  };
  const apple = user.identities.filter(value => ownValue(value, 'provider') === 'apple');
  if (apple.length !== 1) return undefined;
  const row = apple[0], id = ownValue(row, 'id'), userId = ownValue(row, 'user_id'), identityId = ownValue(row, 'identity_id'), data = ownValue(row, 'identity_data');
  // GoTrue2.197 Identity.ProviderID is JSON id; identity_id is the internal UUID.
  if (typeof id !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(id)
    || typeof userId !== 'string' || userId.toLowerCase() !== user.id.toLowerCase()
    || typeof identityId !== 'string' || !UUID.test(identityId)) return undefined;
  if (data !== undefined && (!data || typeof data !== 'object' || Array.isArray(data)
    || (Object.hasOwn(data, 'sub') && ownValue(data, 'sub') !== id))) return undefined;
  return { subject: id, identityId: identityId.toLowerCase() };
}
/** Private server capability, absent from every enumerable/public identity DTO.
 * Only verifyApple's fresh remote response can mint it; clones/metadata cannot. */
export function verifiedNativeAppleSubject(identity: NativeIdentity): string {
  return verifiedNativeAppleIdentity(identity).subject;
}
/** Exact private SDK result, not user metadata or a public identity DTO. */
export function verifiedNativeAppleIdentity(identity: NativeIdentity): Readonly<NativeAppleIdentityWitness> {
  const witness = appleWitnesses.get(identity);
  if (!witness || witness.userId !== identity.userId || witness.id !== identity.id || witness.accountKey !== identity.accountKey
    || performance.now() - witness.verifiedAt > 30_000) throw new ApiError(403, 'APPLE_IDENTITY_REQUIRED', 'Verify this Apple account before continuing.');
  return Object.freeze({ subject: witness.subject, identityId: witness.identityId, userId: witness.userId,
    sessionId: witness.sessionId, accessExpiresAt: witness.accessExpiresAt });
}

/** No principal cache or token refresh. The native SDK owns secure refresh storage. */
export function createNativeIdentityVerifier(options: NativeIdentityOptions) {
  let origin: URL;
  try { origin = new URL(options.supabaseUrl); } catch { throw new TypeError('Configure a canonical HTTPS Supabase origin.'); }
  if (origin.protocol !== 'https:' || origin.origin !== options.supabaseUrl || origin.username || origin.password) {
    throw new TypeError('Configure a canonical HTTPS Supabase origin.');
  }
  if (!publicKey(options.publishableKey)) throw new TypeError('Use a Supabase publishable or legacy anon key.');
  if (typeof options.bindingSecret !== 'string' || Buffer.byteLength(options.bindingSecret) < 32) throw new TypeError('A strong native account binding secret is required.');
  if (typeof options.accountControls?.assertSession !== 'function') throw new TypeError('Native accounts require live-session verification.');

  const verify = async (accessToken: string, now: Date, appleBudget?: AppleBudget, captureApple = false): Promise<NativeIdentity> => {
      const claims = readClaims(accessToken, now);
      appleBudget?.assert();
      const deadline = Date.now() + Math.min(TIMEOUT_MS, appleBudget?.remaining() ?? TIMEOUT_MS);
      const transport: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        // A verifier has no reason to contact any other host/path or follow redirects.
        if (url.origin !== origin.origin || url.pathname !== '/auth/v1/user' || url.search || url.hash) throw UNAVAILABLE();
        const remaining = Math.min(deadline - Date.now(), appleBudget?.remaining() ?? TIMEOUT_MS);
        if (remaining <= 0) return Response.json({ error_code: 'request_timeout' }, { status: 400 });
        try {
          return await (options.fetchImpl ?? fetch)(input, { ...init, redirect: 'error',
            signal: AbortSignal.any([AbortSignal.timeout(remaining), ...(init?.signal ? [init.signal] : []), ...(appleBudget ? [appleBudget.signal()] : [])]) });
        } catch {
          // Stop SDK transport retries; map a bounded safe response below.
          return Response.json({ error_code: 'request_timeout' }, { status: 400 });
        }
      };
      const client = createClient(options.supabaseUrl, options.publishableKey, {
        auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
        global: { fetch: transport },
      });
      let user: User | null;
      try {
        const { data, error } = await client.auth.getUser(accessToken);
        if (error) {
          if (error.status === 429) throw new ApiError(429, 'AUTH_RATE_LIMITED', 'Please wait before trying again.');
          if (error.code === 'request_timeout' || error.status === undefined || error.status >= 500) throw UNAVAILABLE();
          throw INVALID();
        }
        user = data.user;
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw UNAVAILABLE();
      }
      if (!user || !UUID.test(user.id) || user.id !== claims.sub || user.is_anonymous === true) throw INVALID();
      if (typeof user.email !== 'string' || user.email.length < 3 || user.email.length > 254 || /[\x00-\x20\x7f]/.test(user.email)
        || typeof user.email_confirmed_at !== 'string' || !Number.isFinite(Date.parse(user.email_confirmed_at))) {
        throw new ApiError(403, 'AUTH_EMAIL_UNVERIFIED', 'Confirm your email address before signing in.');
      }
      if (typeof user.created_at !== 'string' || !Number.isFinite(Date.parse(user.created_at))) throw UNAVAILABLE();
      if (Array.isArray(claims.amr) && claims.amr.some(value => value && typeof value === 'object' && value.method === 'recovery')) {
        throw new ApiError(403, 'AUTH_RECOVERY_REQUIRED', 'Finish resetting your password, then sign in again.');
      }
      try { appleBudget?.assert(); await options.accountControls.assertSession(user.id, accessToken, now); appleBudget?.assert(); }
      catch (error) {
        if (error instanceof ApiError) throw error;
        throw UNAVAILABLE();
      }
      const userId = user.id.toLowerCase(), id = `supabase:${userId}`;
      const accountKey = createHmac('sha256', options.bindingSecret)
        .update(`ghost-signal:mobile:v1:account:${id}`).digest('hex');
      const suggestedDisplayName = suggestion(user);
      const providers = [...new Set((Array.isArray(user.identities) ? user.identities : []).map(value => value?.provider)
        .filter(value => typeof value === 'string' && /^[a-z0-9_-]{1,32}$/.test(value)))].sort().slice(0, 16);
      const identity: NativeIdentity = { id, userId, accountKey, ...(suggestedDisplayName === undefined ? {} : { suggestedDisplayName }),
        identity: { email: user.email, createdAt: new Date(user.created_at).toISOString(), providers } };
      if (captureApple) {
        const apple = appleSubject(user);
        if (!apple) throw new ApiError(403, 'APPLE_IDENTITY_REQUIRED', 'Verify this Apple account before continuing.');
        if (!Number.isSafeInteger(claims.exp * 1000)) throw INVALID();
        appleWitnesses.set(identity, { ...apple, userId, sessionId: claims.session_id.toLowerCase(), accessExpiresAt: claims.exp * 1000, id, accountKey, verifiedAt: performance.now() });
      }
      return identity;
  };
  return {
    verify: (accessToken: string, now: Date) => verify(accessToken, now),
    verifyWithinBudget: (accessToken: string, now: Date, budget: AppleBudget) => {
      if (!(budget instanceof AppleBudget)) throw new TypeError('A bounded private identity request is required.');
      return verify(accessToken, now, budget);
    },
    verifyApple: (accessToken: string, now: Date, budget: AppleBudget) => {
      if (!(budget instanceof AppleBudget)) throw new TypeError('A bounded private Apple identity request is required.');
      return verify(accessToken, now, budget, true);
    },
  };
}

/** A captured principal assertion prevents a stale view acting on a new account. */
export function requireNativeAccount(identity: NativeIdentity, assertion: unknown): void {
  if (typeof assertion !== 'string' || !/^[a-f0-9]{64}$/.test(assertion)
    || !timingSafeEqual(Buffer.from(assertion, 'hex'), Buffer.from(identity.accountKey, 'hex'))) {
    throw new ApiError(409, 'PLAYER_CHANGED', 'Your player changed. Reload the puzzle.');
  }
}
