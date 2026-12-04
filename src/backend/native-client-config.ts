// Public SDK metadata only. Readiness is supplied explicitly by the deployment;
// it never establishes identity, provider eligibility or signing verification.
import { NATIVE_API_PREFIX } from './native-constants.js';

type Providers = { email: boolean; google: boolean; apple: boolean };
type PlatformInput = { providers?: Partial<Providers> };
export interface NativeClientConfiguration {
  apiBaseUrl: string;
  auth: {
    projectUrl: string;
    publishableKey: string;
    callbackUrl: string;
    platforms?: {
      ios?: PlatformInput & { google?: { clientId: string; serverClientId: string } };
      android?: PlatformInput & { google?: { serverClientId: string } };
    };
  };
}
export interface NativePublicClientConfiguration {
  version: 1;
  apiBaseUrl: string;
  auth: {
    projectUrl: string; publishableKey: string; callbackUrl: string;
    flowType: 'pkce'; emailConfirmationRequired: true;
    platforms: {
      ios: { providers: Providers; google?: { clientId: string; serverClientId: string } };
      android: { providers: Providers; google?: { serverClientId: string } };
    };
  };
  capabilities: { deletionReceipts: boolean; guestDeletionReceipts?: true; unclaimedAccountPrivacy?: true; deletionReceiptReview?: true };
}
const invalid = () => new TypeError('Invalid public native client configuration.');
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !keys.includes(key)) throw invalid();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) throw invalid();
    copy[key] = descriptor.value;
  }
  return copy;
}
function url(value: unknown): URL {
  if (typeof value !== 'string' || value.length > 2048) throw invalid();
  let parsed: URL; try { parsed = new URL(value); } catch { throw invalid(); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) throw invalid();
  return parsed;
}
function origin(value: unknown): string {
  const parsed = url(value); if (parsed.origin !== value) throw invalid(); return parsed.origin;
}
function publicKey(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048) throw invalid();
  if (/^sb_publishable_[A-Za-z0-9_-]{16,}$/.test(value)) return value;
  // Legacy project anon JWTs are public identifiers. Authenticated user tokens,
  // service_role keys and secret keys are never valid client configuration.
  try {
    if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) throw invalid();
    const parts = value.split('.');
    if (parts.some(part => Buffer.from(part, 'base64url').toString('base64url') !== part)) throw invalid();
    const header = object(JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')), ['alg','typ']);
    const payload = object(JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')), ['iss','ref','role','iat','exp']);
    if (header.alg !== 'HS256' || header.typ !== 'JWT' || payload.role !== 'anon'
      || ['iss','ref'].some(key => payload[key] !== undefined && (typeof payload[key] !== 'string' || !payload[key] || payload[key].length > 256))
      || ['iat','exp'].some(key => payload[key] !== undefined && (!Number.isSafeInteger(payload[key]) || Number(payload[key]) < 0))) throw invalid();
    return value;
  } catch { throw invalid(); }
}
function providers(input: unknown): Providers {
  const value = object(input === undefined ? {} : input, ['email','google','apple']);
  for (const flag of Object.values(value)) if (typeof flag !== 'boolean') throw invalid();
  return Object.freeze({ email:value.email===true, google:value.google===true, apple:value.apple===true });
}
function clientId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,200}\.apps\.googleusercontent\.com$/.test(value)) throw invalid();
  return value;
}

/** Validate/copy once at construction; a later caller mutation cannot publish IDs. */
export function nativePublicClientConfiguration(input: NativeClientConfiguration,
  context: { origins: readonly string[]; deletionReceipts: boolean; guestDeletionReceipts?: boolean; unclaimedAccountPrivacy?: boolean; deletionReceiptReview?: boolean }): NativePublicClientConfiguration {
  const reviewField = Object.getOwnPropertyDescriptor(context, 'deletionReceiptReview');
  if (reviewField && (!Object.hasOwn(reviewField, 'value') || reviewField.value !== undefined && typeof reviewField.value !== 'boolean')) throw invalid();
  const review = reviewField?.value === true;
  if (typeof context.deletionReceipts !== 'boolean') throw invalid();
  if (context.guestDeletionReceipts !== undefined && typeof context.guestDeletionReceipts !== 'boolean') throw invalid();
  if (context.guestDeletionReceipts && !context.deletionReceipts) throw invalid();
  if (context.unclaimedAccountPrivacy !== undefined && typeof context.unclaimedAccountPrivacy !== 'boolean') throw invalid();
  if (context.unclaimedAccountPrivacy && !context.deletionReceipts) throw invalid();
  if (review && !(context.deletionReceipts && context.guestDeletionReceipts && context.unclaimedAccountPrivacy)) throw invalid();
  const value = object(input, ['apiBaseUrl','auth']), api = url(value.apiBaseUrl);
  if (value.apiBaseUrl !== api.origin + NATIVE_API_PREFIX || !context.origins.includes(api.origin)) throw invalid();
  const auth = object(value.auth, ['projectUrl','publishableKey','callbackUrl','platforms']);
  const callback = url(auth.callbackUrl);
  if (auth.callbackUrl !== api.origin + '/auth/native/callback' || callback.origin !== api.origin) throw invalid();
  const platforms = object(auth.platforms === undefined ? {} : auth.platforms, ['ios','android']);
  const iosInput = object(platforms.ios === undefined ? {} : platforms.ios, ['providers','google']);
  const androidInput = object(platforms.android === undefined ? {} : platforms.android, ['providers','google']);
  const ios: NativePublicClientConfiguration['auth']['platforms']['ios'] = { providers:providers(iosInput.providers) };
  const android: NativePublicClientConfiguration['auth']['platforms']['android'] = { providers:providers(androidInput.providers) };
  if (ios.providers.google) {
    const google = object(iosInput.google, ['clientId','serverClientId']);
    ios.google = Object.freeze({ clientId:clientId(google.clientId), serverClientId:clientId(google.serverClientId) });
  } else if (iosInput.google !== undefined) throw invalid();
  if (android.providers.google) {
    const google = object(androidInput.google, ['serverClientId']);
    android.google = Object.freeze({ serverClientId:clientId(google.serverClientId) });
  } else if (androidInput.google !== undefined) throw invalid();
  return Object.freeze({ version:1, apiBaseUrl:api.origin+NATIVE_API_PREFIX,
    auth:Object.freeze({ projectUrl:origin(auth.projectUrl), publishableKey:publicKey(auth.publishableKey), callbackUrl:callback.href,
      flowType:'pkce', emailConfirmationRequired:true,
      platforms:Object.freeze({ios:Object.freeze(ios),android:Object.freeze(android)}) }),
    capabilities:Object.freeze({deletionReceipts:context.deletionReceipts,
      ...(context.guestDeletionReceipts ? {guestDeletionReceipts:true as const} : {}),
      ...(context.unclaimedAccountPrivacy ? {unclaimedAccountPrivacy:true as const} : {}),
      ...(review ? {deletionReceiptReview:true as const} : {})}) });
}
