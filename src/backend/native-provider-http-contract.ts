// Typed v1 adoption contract only. No HTTP route, provider or readiness enabled.
import { NATIVE_API_PREFIX } from './native-constants.js';

export type NativeProofProvider = 'google' | 'apple';
export type NativeProviderOperation = 'start' | 'finish' | 'status' | 'cancel';
export type NativeProviderIntent = `gspi1.${string}`;
export type NativeProviderStartBody = Readonly<Record<string, never>>;
export interface NativeProviderStartResponse {
  readonly intent: NativeProviderIntent;
  /** Raw server nonce. Provider receives SHA256 hex; Supabase receives raw. */
  readonly nonce: string;
  readonly serverTime: string;
  readonly commitExpiresAt: string;
}
export interface NativeProviderIntentBody {
  readonly intent: NativeProviderIntent;
  readonly nonce: string;
}
export interface NativeGoogleFinishBody extends NativeProviderIntentBody {
  readonly identityToken: string;
}
export interface NativeAppleFinishBody extends NativeGoogleFinishBody {
  readonly authorizationCode: string;
}
export type NativeProviderFinishBody<P extends NativeProofProvider> = P extends 'apple' ? NativeAppleFinishBody : NativeGoogleFinishBody;
export type NativeProviderFinishResponse = Readonly<{ status: 'verified' }
  | { status: 'uncertain'; action: 'check-status' }>;
export type NativeProviderStatusResponse = Readonly<{ status: 'pending'; serverTime: string; commitExpiresAt: string }
  | { status: 'verified' }
  | { status: 'uncertain'; action: 'sign-in-again' }
  | { status: 'cancelled'; scope: 'proof-intent'; action: 'start-again' }
  | { status: 'expired'; action: 'start-again' }>;
export interface NativeProviderCancelResponse {
  readonly status: 'cancelled';
  /** Never a statement about an external SDK grant/account or session erasure. */
  readonly scope: 'proof-intent';
}

/** Fixed public path only; never accepts an origin, redirect or endpoint URL. */
export function nativeProviderAuthPath(provider: NativeProofProvider, operation: NativeProviderOperation): string {
  if (!['google', 'apple'].includes(provider) || !['start', 'finish', 'status', 'cancel'].includes(operation))
    throw new TypeError('Use a fixed native provider operation.');
  return `${NATIVE_API_PREFIX}/auth/providers/${provider}/${operation}`;
}
