// Server-only protocol primitives. Importing this module enables no provider or route.
import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { AppleBudget } from './apple-budget.js';

const APPLE_ORIGIN = 'https://appleid.apple.com';
const KEYS_URL = `${APPLE_ORIGIN}/auth/keys`;
const TOKEN_URL = `${APPLE_ORIGIN}/auth/token`;
const REVOKE_URL = `${APPLE_ORIGIN}/auth/revoke`;
const MAX_TOKEN = 16_384;
const MAX_RESPONSE = 65_536;
const MAX_KEYS = 8;
const CLOCK_SKEW_SECONDS = 30;
const MAX_IDENTITY_AGE_SECONDS = 600;
const MAX_CLIENT_SECRET_SECONDS = 600;

export type AppleProtocolCode = 'APPLE_IDENTITY_INVALID' | 'APPLE_KEYS_UNAVAILABLE' | 'APPLE_CODE_REJECTED'
  | 'APPLE_CODE_OUTCOME_UNKNOWN' | 'APPLE_REVOCATION_RETRY';
export type AppleProtocolOutcome = 'not-submitted' | 'rejected' | 'uncertain' | 'retryable';
/** Errors intentionally contain neither provider bodies nor token/transport causes. */
export class AppleProtocolError extends Error {
  constructor(readonly code: AppleProtocolCode, readonly outcome: AppleProtocolOutcome) {
    super('The Apple authorization operation could not be completed.');
    this.name = 'AppleProtocolError';
  }
}
const invalid = () => new AppleProtocolError('APPLE_IDENTITY_INVALID', 'not-submitted');

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const result: Record<string, unknown> = Object.create(null);
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!Object.hasOwn(descriptor, 'value')) throw invalid();
    result[key] = descriptor.value;
  }
  return result;
}
function base64(value: unknown, maximum: number): Buffer {
  if (typeof value !== 'string' || !value.length || value.length > maximum || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalid();
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.toString('base64url') !== value) throw invalid();
  return decoded;
}
function text(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && /^[\x21-\x7e]+$/.test(value);
}
function clientId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 255 && /^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*){2,}$/.test(value);
}
function seconds(now: Date): number {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw invalid();
  return Math.floor(now.getTime() / 1000);
}
function integer(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value); }

function publicKeys(value: unknown): ReadonlyMap<string, KeyObject> {
  const root = object(value);
  if (Object.keys(root).length !== 1 || !Array.isArray(root.keys) || root.keys.length < 1 || root.keys.length > MAX_KEYS) throw invalid();
  const keys = new Map<string, KeyObject>();
  for (const item of root.keys) {
    const key = object(item);
    if (Object.keys(key).some(name => !['kty', 'kid', 'use', 'alg', 'n', 'e'].includes(name))
      || key.kty !== 'RSA' || key.use !== 'sig' || key.alg !== 'RS256'
      || typeof key.kid !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(key.kid) || keys.has(key.kid)) throw invalid();
    const modulus = base64(key.n, 684), exponent = base64(key.e, 8);
    if (modulus.length < 256 || modulus.length > 512 || modulus[0] < 128 || exponent.toString('hex') !== '010001') throw invalid();
    try {
      const parsed = createPublicKey({ key: { kty: 'RSA', n: key.n as string, e: key.e as string }, format: 'jwk' });
      if (parsed.asymmetricKeyType !== 'rsa' || (parsed.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw invalid();
      keys.set(key.kid, parsed);
    } catch { throw invalid(); }
  }
  return keys;
}

export interface AppleIdentityExpectation {
  /** Obtained from verified private Supabase identities, never public/user metadata. */
  subject: string;
  clientId: string;
  /** The exact nonce retained for this locally initiated AuthenticationServices request. */
  rawNonce: string;
  now: Date;
  authorizationCode: string;
}
export interface VerifiedAppleIdentity { subject: string; clientId: string; issuedAt: number; expiresAt: number }
function checkIdentity(token: string, keys: ReadonlyMap<string, KeyObject>, expected: AppleIdentityExpectation): VerifiedAppleIdentity {
  if (!text(token, MAX_TOKEN) || !clientId(expected.clientId) || !text(expected.subject, 255)
    || !/^[A-Za-z0-9_-]{32,128}$/.test(expected.rawNonce)
    || !text(expected.authorizationCode, 2048)) throw invalid();
  const now = seconds(expected.now), parts = token.split('.');
  if (parts.length !== 3) throw invalid();
  let header: Record<string, unknown>, payload: Record<string, unknown>;
  try {
    header = object(JSON.parse(base64(parts[0], 1024).toString('utf8')));
    payload = object(JSON.parse(base64(parts[1], MAX_TOKEN).toString('utf8')));
  } catch { throw invalid(); }
  if (Object.keys(header).some(key => !['alg', 'kid', 'typ'].includes(key)) || header.alg !== 'RS256'
    || (header.typ !== undefined && header.typ !== 'JWT') || typeof header.kid !== 'string') throw invalid();
  const key = keys.get(header.kid), signature = base64(parts[2], 684);
  if (!key || signature.length !== (key.asymmetricKeyDetails!.modulusLength! / 8)
    || !verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, signature)) throw invalid();
  if (payload.iss !== APPLE_ORIGIN || payload.aud !== expected.clientId || payload.sub !== expected.subject
    || !integer(payload.iat) || !integer(payload.exp) || payload.iat > now + CLOCK_SKEW_SECONDS
    || now - payload.iat > MAX_IDENTITY_AGE_SECONDS || payload.exp <= now || payload.exp <= payload.iat
    || payload.exp - payload.iat > 3600 || payload.nonce !== createHash('sha256').update(expected.rawNonce).digest('hex')) throw invalid();
  // Apple's native credential documentation does not guarantee c_hash.
  // Whenever present, it must bind the exact code; nonce/sub/aud are mandatory
  // on both original and exchanged tokens even when this optional hash is absent.
  if (payload.c_hash !== undefined) {
    if (!expected.authorizationCode || payload.c_hash !== createHash('sha256').update(expected.authorizationCode).digest().subarray(0, 16).toString('base64url')) throw invalid();
  }
  return Object.freeze({ subject: expected.subject, clientId: expected.clientId, issuedAt: payload.iat, expiresAt: payload.exp });
}
/** Pure credential+code verification; expected private subject is not account authorization. */
export function verifyAppleIdentityToken(token: string, jwks: unknown, expected: AppleIdentityExpectation): VerifiedAppleIdentity {
  try { return checkIdentity(token, publicKeys(jwks), expected); } catch { throw invalid(); }
}

export interface AppleClientSecretConfiguration { teamId: string; keyId: string; clientId: string; privateKey: string }
/** Native App ID client secrets are distinct from a web Services ID's secret. */
export class AppleClientSecretSigner {
  readonly clientId: string;
  readonly #key: KeyObject;
  readonly #teamId: string;
  readonly #keyId: string;
  constructor(configuration: AppleClientSecretConfiguration) {
    const config = object(configuration);
    if (Object.keys(config).sort().join(',') !== 'clientId,keyId,privateKey,teamId'
      || !clientId(config.clientId) || typeof config.teamId !== 'string' || !/^[A-Z0-9]{10}$/.test(config.teamId)
      || typeof config.keyId !== 'string' || !/^[A-Z0-9]{10}$/.test(config.keyId)
      || typeof config.privateKey !== 'string' || config.privateKey.length > 8192) throw new TypeError('Invalid Apple signing configuration.');
    try { this.#key = createPrivateKey(config.privateKey); }
    catch { throw new TypeError('Invalid Apple signing configuration.'); }
    if (this.#key.asymmetricKeyType !== 'ec' || this.#key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new TypeError('Invalid Apple signing configuration.');
    this.clientId = config.clientId; this.#teamId = config.teamId; this.#keyId = config.keyId;
    Object.freeze(this);
  }
  sign(now: Date, lifetimeSeconds = 300): string {
    if (!integer(lifetimeSeconds) || lifetimeSeconds < 30 || lifetimeSeconds > MAX_CLIENT_SECRET_SECONDS) throw new TypeError('Use a short-lived Apple client secret.');
    const issued = seconds(now);
    const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: this.#keyId, typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ iss: this.#teamId, iat: issued, exp: issued + lifetimeSeconds, aud: APPLE_ORIGIN, sub: this.clientId })).toString('base64url');
    const input = `${header}.${payload}`;
    return `${input}.${sign('sha256', Buffer.from(input), { key: this.#key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  }
}

export interface AppleProtocolOptions {
  signer: AppleClientSecretSigner;
  /** Trusted test transport only; all requested URLs remain the fixed Apple HTTPS endpoints. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
}
export interface AppleAuthorizationCodeInput { authorizationCode: string; identityToken: string; subject: string; rawNonce: string }
export interface AppleRefreshGrant { readonly refreshToken: string; readonly subject: string; readonly clientId: string }
export interface VerifiedAppleExchange {
  readonly subject: string; readonly clientId: string; readonly issuedAt: number; readonly expiresAt: number;
  readonly refreshTokenHash: string; readonly identityTokenHash: string; readonly authorizationCodeHash: string; readonly nonceHash: string;
}
const verifiedExchanges = new WeakMap<object, { value: Readonly<VerifiedAppleExchange>; at: number }>();
/** Private protocol capability reader. Copies/clones and arbitrary token JSON
 * cannot authorize promotion of an unverified durable response. */
export function readVerifiedAppleExchange(grant: AppleRefreshGrant): Readonly<VerifiedAppleExchange> {
  const proof = grant && verifiedExchanges.get(grant);
  if (!proof || performance.now() - proof.at > 30_000) throw invalid();
  return proof.value;
}
export type PreparedAppleCode = Readonly<{ kind: 'apple-prepared-code' }>;
interface PreparedCodeData { client: AppleProtocolClient; keys: ReadonlyMap<string, KeyObject>; code: string; token: string; expected: AppleIdentityExpectation; createdAt: number }
const preparedCodes = new WeakMap<PreparedAppleCode, PreparedCodeData>();
export interface AppleExchangeContext {
  budget?: AppleBudget;
  /** Trusted synchronous in-memory observer: candidate is NOT identity authority. */
  onRefreshToken?: (refreshToken: string) => void;
  /** Optional private durable-custody hook. Awaited BEFORE later response
   * validation. It must not attach, publish or attest the unverified candidate. */
  persistRefreshToken?: (refreshToken: string) => Promise<void>;
}

/** No internal code retries, redirects, endpoint overrides, persistence or SQL. */
export class AppleProtocolClient {
  private readonly signer: AppleClientSecretSigner;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  constructor(options: AppleProtocolOptions) {
    if (!(options.signer instanceof AppleClientSecretSigner)) throw new TypeError('An Apple client-secret signer is required.');
    const timeout = options.timeoutMs ?? 8000;
    if (!Number.isInteger(timeout) || timeout < 10 || timeout > 8000) throw new TypeError('Invalid bounded Apple timeout.');
    this.signer = options.signer; this.fetchImpl = options.fetchImpl ?? fetch; this.timeoutMs = timeout; this.now = options.now ?? (() => new Date());
  }
  get clientId(): string { return this.signer.clientId; }
  private async request(url: string, init: RequestInit, maximum = MAX_RESPONSE, budget?: AppleBudget): Promise<{ status: number; text: string; json: boolean }> {
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), this.timeoutMs);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await this.fetchImpl(url, { ...init, redirect: 'error', signal: budget ? AbortSignal.any([abort.signal, budget.signal()]) : abort.signal, cache: 'no-store' });
      const length = response.headers.get('content-length');
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximum)) throw new Error();
      const chunks: Uint8Array[] = []; let total = 0;
      reader = response.body?.getReader();
      if (reader) for (;;) {
        const item = await reader.read(); if (item.done) break;
        total += item.value.byteLength; if (total > maximum) throw new Error(); chunks.push(item.value);
      }
      const type = response.headers.get('content-type');
      return { status: response.status, text: Buffer.concat(chunks).toString('utf8'),
        json: type !== null && type.length <= 128 && type.split(';', 1)[0].trim().toLowerCase() === 'application/json' };
    } finally {
      clearTimeout(timer); if (reader) await reader.cancel().catch(() => {});
    }
  }
  async prepareAuthorizationCode(input: AppleAuthorizationCodeInput, budget?: AppleBudget): Promise<PreparedAppleCode> {
    // Snapshot all caller data before asynchronous verification/exchange.
    const captured = object(input), code = captured.authorizationCode, token = captured.identityToken,
      subject = captured.subject, nonce = captured.rawNonce, nativeClientId = this.signer.clientId;
    if (Object.keys(captured).sort().join(',') !== 'authorizationCode,identityToken,rawNonce,subject'
      || !text(code, 2048) || !text(token, MAX_TOKEN) || !text(subject, 255) || typeof nonce !== 'string') throw invalid();
    let keys: ReadonlyMap<string, KeyObject>;
    try {
      const response = await this.request(KEYS_URL, { method: 'GET', headers: { Accept: 'application/json' } }, 32_768, budget);
      if (response.status !== 200 || !response.json) throw new Error();
      keys = publicKeys(JSON.parse(response.text));
    } catch { throw new AppleProtocolError('APPLE_KEYS_UNAVAILABLE', 'not-submitted'); }
    const expected = { subject, clientId: nativeClientId, rawNonce: nonce, authorizationCode: code, now: this.now() };
    checkIdentity(token, keys, expected);
    const capability = Object.freeze({ kind: 'apple-prepared-code' as const });
    preparedCodes.set(capability, { client: this, keys, code, token, expected, createdAt: performance.now() });
    return capability;
  }
  async exchangePreparedCode(prepared: PreparedAppleCode, context: AppleExchangeContext = {}): Promise<AppleRefreshGrant> {
    const data = preparedCodes.get(prepared);
    if (!data || data.client !== this || performance.now() - data.createdAt > 30_000 || (context.onRefreshToken !== undefined && typeof context.onRefreshToken !== 'function')
      || (context.persistRefreshToken !== undefined && typeof context.persistRefreshToken !== 'function')) throw invalid();
    context.budget?.assert(); const original = checkIdentity(data.token, data.keys, { ...data.expected, now: this.now() });
    const { code, keys, expected } = data, nativeClientId = this.signer.clientId, subject = expected.subject;
    const body = new URLSearchParams({ client_id: nativeClientId, client_secret: this.signer.sign(this.now()), code, grant_type: 'authorization_code' });
    // Consume the in-memory capability before any one-use POST, including its
    // ambiguous failures. A clone/second invocation can never submit again.
    preparedCodes.delete(prepared);
    let response: { status: number; text: string; json: boolean };
    try { response = await this.request(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body }, MAX_RESPONSE, context.budget); }
    catch { throw new AppleProtocolError('APPLE_CODE_OUTCOME_UNKNOWN', 'uncertain'); }
    if (response.status === 400 && response.json) {
      let error: unknown; try { error = object(JSON.parse(response.text)).error; } catch { /* Redacted ambiguous provider failure. */ }
      if (['invalid_grant', 'invalid_client', 'invalid_request', 'unauthorized_client', 'unsupported_grant_type'].includes(String(error))) {
        throw new AppleProtocolError('APPLE_CODE_REJECTED', 'rejected');
      }
    }
    try {
      if (response.status !== 200 || !response.json) throw new Error();
      const value = object(JSON.parse(response.text));
      // Retain a known bounded candidate before later identity validation can
      // fail. It may ONLY be compensated, never attached as verified authority.
      if (text(value.refresh_token, 4096)) context.onRefreshToken?.(value.refresh_token);
      if (text(value.refresh_token, 4096) && context.persistRefreshToken) {
        context.budget?.assert();
        const persisted = context.persistRefreshToken(value.refresh_token);
        if (!persisted || typeof persisted.then !== 'function') throw new Error();
        await persisted; context.budget?.assert();
      }
      if (!text(value.refresh_token, 4096) || !text(value.access_token, 4096) || value.token_type !== 'Bearer'
        || !integer(value.expires_in) || value.expires_in < 1 || value.expires_in > 86400 || !text(value.id_token, MAX_TOKEN)) throw new Error();
      const validated = checkIdentity(value.id_token, keys, { ...expected, now: this.now() });
      // Access and identity tokens, names and email are deliberately discarded.
      const grant = Object.freeze({ refreshToken: value.refresh_token, subject, clientId: nativeClientId });
      const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
      verifiedExchanges.set(grant, { value: Object.freeze({ subject, clientId: nativeClientId,
        issuedAt: original.issuedAt, expiresAt: Math.min(original.expiresAt, validated.expiresAt),
        refreshTokenHash: hash(value.refresh_token), identityTokenHash: hash(data.token), authorizationCodeHash: hash(code), nonceHash: hash(expected.rawNonce) }), at: performance.now() });
      return grant;
    } catch { throw new AppleProtocolError('APPLE_CODE_OUTCOME_UNKNOWN', 'uncertain'); }
  }
  async exchangeAuthorizationCode(input: AppleAuthorizationCodeInput, context: AppleExchangeContext = {}): Promise<AppleRefreshGrant> {
    const budget = context.budget ?? new AppleBudget(Math.min(8000, this.timeoutMs));
    const prepared = await this.prepareAuthorizationCode(input, budget);
    return this.exchangePreparedCode(prepared, { ...context, budget });
  }
  async revokeRefreshToken(refreshToken: string, budget?: AppleBudget): Promise<void> {
    if (!text(refreshToken, 4096)) throw new TypeError('Invalid Apple refresh grant.');
    const body = new URLSearchParams({ client_id: this.signer.clientId, client_secret: this.signer.sign(this.now()), token: refreshToken, token_type_hint: 'refresh_token' });
    try {
      const response = await this.request(REVOKE_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body }, 4096, budget);
      // Apple also returns200 for a previously invalidated token.
      if (response.status !== 200 || response.text.length !== 0) throw new Error();
    } catch { throw new AppleProtocolError('APPLE_REVOCATION_RETRY', 'retryable'); }
  }
}
