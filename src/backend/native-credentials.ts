// Native credentials never expose the raw browser-session bearer to the app.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { ApiError } from './types.js';

const PREFIX = 'gsn1.';
const AAD = Buffer.from('ghost-signal:mobile:v1:installation');
const MAX_CREDENTIAL_BYTES = 384;
const invalid = () => new ApiError(401, 'NATIVE_SESSION_INVALID', 'Reconnect this installation before continuing.');
export interface NativeInstallation { token: string; expiresAt: string }
export interface PreviousNativeCredentialKey { secret: string; notBefore: string; acceptUntil: string }
export const MAX_PREVIOUS_NATIVE_KEYS = 2;
export const MAX_NATIVE_KEY_GRACE_MS = 180 * 86400000;
const derive = (secret: string) => createHash('sha256').update('ghost-signal:mobile:v1:key\0').update(secret).digest();
function secretBytes(secret: string): boolean { return typeof secret === 'string' && Buffer.byteLength(secret) >= 32 && Buffer.byteLength(secret) <= 4096; }
function timestamp(value: string): number {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value ? parsed : NaN;
}

/** AEAD-bound, versioned transport for an existing hashed repository session. */
export class NativeCredentials {
  private readonly key: Buffer;
  private readonly previous: { key: Buffer; notBefore: number; acceptUntil: number }[];
  constructor(secret: string, previous: readonly PreviousNativeCredentialKey[] = []) {
    if (!secretBytes(secret)) throw new TypeError('A strong native credential secret is required.');
    if (!Array.isArray(previous) || previous.length > MAX_PREVIOUS_NATIVE_KEYS) throw new TypeError('Configure at most two bounded previous native keys.');
    this.key = derive(secret);
    const seen = new Set([this.key.toString('hex')]);
    this.previous = previous.map(value => {
      if (!value || typeof value !== 'object' || Object.keys(value).length !== 3 || !secretBytes(value.secret)) throw new TypeError('Invalid previous native key configuration.');
      const notBefore = timestamp(value.notBefore), acceptUntil = timestamp(value.acceptUntil), key = derive(value.secret);
      if (!Number.isFinite(notBefore) || !Number.isFinite(acceptUntil) || acceptUntil <= notBefore || acceptUntil - notBefore > MAX_NATIVE_KEY_GRACE_MS || seen.has(key.toString('hex'))) throw new TypeError('Previous native keys require distinct secrets and a bounded canonical UTC window.');
      seen.add(key.toString('hex')); return { key, notBefore, acceptUntil };
    });
  }
  seal(installation: NativeInstallation): string {
    if (!/^[A-Za-z0-9_-]{43}$/.test(installation.token)
      || Buffer.from(installation.token, 'base64url').toString('base64url') !== installation.token
      || !Number.isFinite(Date.parse(installation.expiresAt))
      || new Date(installation.expiresAt).toISOString() !== installation.expiresAt) throw new TypeError('Invalid native installation.');
    const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(AAD);
    const bytes = Buffer.concat([cipher.update(JSON.stringify(installation)), cipher.final()]);
    return PREFIX + Buffer.concat([nonce, cipher.getAuthTag(), bytes]).toString('base64url');
  }
  open(value: unknown, now: Date): NativeInstallation {
    return this.openWithStatus(value, now).installation;
  }
  /** Reissue is offered only by explicit bootstrap; reads never rotate state. */
  openWithStatus(value: unknown, now: Date): { installation: NativeInstallation; needsReissue: boolean } {
    if (!(now instanceof Date) || !Number.isFinite(now.getTime()) || typeof value !== 'string'
      || value.length > MAX_CREDENTIAL_BYTES || !/^gsn1\.[A-Za-z0-9_-]+$/.test(value)) throw invalid();
    const encoded = value.slice(PREFIX.length), bytes = Buffer.from(encoded, 'base64url');
    if (bytes.length < 29 || bytes.toString('base64url') !== encoded) throw invalid();
    const keys = [this.key, ...this.previous.filter(key => now.getTime() >= key.notBefore && now.getTime() < key.acceptUntil).map(key => key.key)];
    for (let index = 0; index < keys.length; index++) {
      try {
        const cipher = createDecipheriv('aes-256-gcm', keys[index], bytes.subarray(0, 12));
        cipher.setAAD(AAD); cipher.setAuthTag(bytes.subarray(12, 28));
        const data: unknown = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8'));
        if (!data || typeof data !== 'object' || Array.isArray(data)
          || Object.keys(data).length !== 2 || !Object.hasOwn(data, 'token') || !Object.hasOwn(data, 'expiresAt')) throw invalid();
        const installation = data as NativeInstallation;
        if (typeof installation.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(installation.token)
          || Buffer.from(installation.token, 'base64url').toString('base64url') !== installation.token
          || !Number.isFinite(timestamp(installation.expiresAt)) || timestamp(installation.expiresAt) <= now.getTime()) throw invalid();
        return { installation, needsReissue: index > 0 };
      } catch { /* Only a bounded, explicitly active previous-key set is tried. */ }
    }
    throw invalid();
  }
}
