// Pure reserved native-provider boundary. No route, SDK, clock or Auth authority.
import { ApiError } from './types.js';
import { PROVIDER_INTENT_MS } from './provider-session-policy.js';
import { nativeProviderAuthPath, type NativeProofProvider, type NativeProviderOperation,
  type NativeProviderIntent, type NativeProviderIntentBody, type NativeGoogleFinishBody,
  type NativeAppleFinishBody, type NativeProviderStartResponse } from './native-provider-http-contract.js';

export const NATIVE_PROVIDER_MAX_BODY_BYTES = 8192;
export type NativeProviderRequest = Readonly<
  { provider: NativeProofProvider; operation: 'start'; body: Readonly<Record<string, never>> }
  | { provider: NativeProofProvider; operation: 'status' | 'cancel'; body: NativeProviderIntentBody }
  | { provider: 'google'; operation: 'finish'; body: NativeGoogleFinishBody }
  | { provider: 'apple'; operation: 'finish'; body: NativeAppleFinishBody }>;
const invalid = () => new ApiError(400, 'NATIVE_PROVIDER_MESSAGE_INVALID', 'The provider message could not be confirmed.');
const providers = ['google', 'apple'] as const;
const operations = ['start', 'finish', 'status', 'cancel'] as const;

/** Match only the fixed literal path, before any URL decoding/normalization. */
export function matchNativeProviderAuthPath(path: string): Readonly<{ provider: NativeProofProvider; operation: NativeProviderOperation }> | null {
  for (const provider of providers) for (const operation of operations) {
    if (path === nativeProviderAuthPath(provider, operation)) return Object.freeze({ provider, operation });
  }
  return null;
}

function canonical32(value: string): void {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw invalid();
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== value) throw invalid();
}
function intent(value: string): NativeProviderIntent {
  if (typeof value !== 'string' || !value.startsWith('gspi1.') || value.length !== 49) throw invalid();
  canonical32(value.slice(6)); return value as NativeProviderIntent;
}
function nonce(value: string): string { if (typeof value !== 'string') throw invalid(); canonical32(value); return value; }
function wellFormed(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = value.charCodeAt(++i); if (!(low >= 0xdc00 && low <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

// JSON.parse alone silently accepts duplicate keys. This bounded flat grammar
// decodes each key first, so escaped aliases cannot overwrite an earlier value.
function flatStrings(bytes: Uint8Array): Map<string, string> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 2) throw invalid();
  if (bytes.byteLength > NATIVE_PROVIDER_MAX_BODY_BYTES)
    throw new ApiError(413, 'BODY_TOO_LARGE', 'Request body exceeds 8192 bytes.');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { throw invalid(); }
  let at = 0;
  const whitespace = () => { while (at < text.length && ' \t\r\n'.includes(text[at])) at++; };
  const take = (character: string) => { whitespace(); if (text[at++] !== character) throw invalid(); };
  const string = (): string => {
    whitespace(); const start = at; take('"');
    while (at < text.length) {
      const character = text[at++];
      if (character === '\\') { at++; continue; }
      if (character !== '"') continue;
      let value: unknown;
      try { value = JSON.parse(text.slice(start, at)); } catch { throw invalid(); }
      if (typeof value !== 'string' || !wellFormed(value)) throw invalid();
      return value;
    }
    throw invalid();
  };
  take('{'); whitespace(); const values = new Map<string, string>();
  if (text[at] !== '}') while (true) {
    const key = string(); if (values.has(key)) throw invalid();
    take(':'); const value = string(); values.set(key, value); whitespace();
    if (text[at] === '}') break;
    take(','); // A trailing comma cannot satisfy the following string().
  }
  take('}'); whitespace(); if (at !== text.length) throw invalid();
  return values;
}
/** Shared bounded raw grammar for trusted fixed-field BFF provider messages.
 * A caller supplies code-owned field names, never an HTTP-selected schema. */
export function parseProviderStringObject(bytes:Uint8Array,fields:readonly string[]):Readonly<Record<string,string>>{
  if(!Array.isArray(fields)||fields.length>4||new Set(fields).size!==fields.length||fields.some(key=>typeof key!=='string'||!/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(key)))throw new TypeError('Use a fixed provider field set.');
  const values=flatStrings(bytes);if(values.size!==fields.length||fields.some(key=>!values.has(key)))throw invalid();
  const result:Record<string,string>=Object.create(null);for(const key of fields)result[key]=values.get(key)!;return Object.freeze(result);
}

/** Raw bytes only: a pre-parsed req.body cannot prove duplicate-key/UTF8 bounds.
 * The HTTP adopter must bound streaming bytes before calling this leaf, and
 * start its whole-operation budget before body collection. No implicit retries. */
export function parseNativeProviderRequest(provider: NativeProofProvider, operation: NativeProviderOperation, bytes: Uint8Array): NativeProviderRequest {
  if (!providers.includes(provider) || !operations.includes(operation)) throw invalid();
  const values = flatStrings(bytes);
  const expected = operation === 'start' ? [] : operation === 'finish'
    ? ['intent', 'nonce', 'identityToken', ...(provider === 'apple' ? ['authorizationCode'] : [])] : ['intent', 'nonce'];
  if (values.size !== expected.length || expected.some(key => !values.has(key))) throw invalid();
  if (operation === 'start') return Object.freeze({ provider, operation, body: Object.freeze({}) });
  const common = { intent: intent(values.get('intent')!), nonce: nonce(values.get('nonce')!) };
  if (operation === 'status' || operation === 'cancel') return Object.freeze({ provider, operation, body: Object.freeze(common) });
  const identityToken = values.get('identityToken')!;
  if (!identityToken.length) throw invalid();
  if (provider === 'google') return Object.freeze({ provider, operation, body: Object.freeze({ ...common, identityToken }) });
  const authorizationCode = values.get('authorizationCode')!;
  if (!authorizationCode.length) throw invalid();
  return Object.freeze({ provider, operation, body: Object.freeze({ ...common, identityToken, authorizationCode }) });
}

/** HTTP-v1 operational range, deliberately narrower than JS/SQL timestamps. */
export function parseNativeProviderTimestamp(value: string): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) throw invalid();
  const milliseconds = Date.parse(value);
  if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0 || value.slice(0, 4) < '1970'
    || new Date(milliseconds).toISOString() !== value) throw invalid();
  return milliseconds;
}
export function nativeProviderTimestamp(milliseconds: number): string {
  if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0 || milliseconds > 253402300799999) throw invalid();
  const value = new Date(milliseconds).toISOString(); parseNativeProviderTimestamp(value); return value;
}

/** serverTime is the issuance sample paired with the committed deadline, never
 * a later response-time clock sample. This helper does not sample any clock. */
export function nativeProviderStartResponse(ticket: string, rawNonce: string, serverTime: string, commitExpiresAt: string): NativeProviderStartResponse {
  if (parseNativeProviderTimestamp(commitExpiresAt) - parseNativeProviderTimestamp(serverTime) !== PROVIDER_INTENT_MS) throw invalid();
  return Object.freeze({ intent: intent(ticket), nonce: nonce(rawNonce), serverTime, commitExpiresAt });
}
export function nativeProviderPendingResponse(serverTime: string, commitExpiresAt: string): Readonly<{ status: 'pending'; serverTime: string; commitExpiresAt: string }> {
  const remaining = parseNativeProviderTimestamp(commitExpiresAt) - parseNativeProviderTimestamp(serverTime);
  if (remaining <= 0 || remaining > PROVIDER_INTENT_MS) throw invalid();
  return Object.freeze({ status: 'pending', serverTime, commitExpiresAt });
}
