// Private pure notification verification only; no route, Auth action or network.
import { createHash, createPublicKey, verify } from 'node:crypto';
export const APPLE_NOTIFICATION_AGE_MS = 7 * 86400000;
export const APPLE_NOTIFICATION_INBOX_MS = 8 * 86400000;
export const APPLE_NOTIFICATION_STATE_MS = 30 * 86400000;
export type AppleNotificationKind = 'email-enabled' | 'email-disabled' | 'consent-revoked' | 'account-deleted';
export type VerifiedAppleNotification = Readonly<{ kind: 'verified-apple-notification' }>;
export interface PrivateAppleNotification { clientId: string; subject: string; eventHash: string; digest: string; kind: AppleNotificationKind; issuedAt: number; eventAt: number; expiresAt?: number; notBefore?: number }
const verified = new WeakMap<VerifiedAppleNotification, Readonly<PrivateAppleNotification>>();
const invalid = () => new Error('Invalid private Apple server notification.');
const utf8 = new TextDecoder('utf-8', { fatal: true });
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const result: Record<string, unknown> = Object.create(null);
  for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(value))) { if (!Object.hasOwn(d, 'value')) throw invalid(); result[key] = d.value; }
  return result;
}
function decode(value: string, maximum: number): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length > maximum) throw invalid();
  const bytes = Buffer.from(value, 'base64url'); if (bytes.toString('base64url') !== value) throw invalid(); return bytes;
}
const seconds = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 8_640_000_000_000) throw invalid(); return value * 1000;
};
/** OUR bounded admission policy, not an Apple delivery/retry guarantee. */
export function assertAppleNotificationFresh(value: PrivateAppleNotification, now: Date): void {
  const time = now.getTime();
  if (!Number.isFinite(time) || value.issuedAt < time - APPLE_NOTIFICATION_AGE_MS || value.issuedAt > time + 30000
    || value.eventAt < time - APPLE_NOTIFICATION_AGE_MS || value.eventAt > time + 30000 || value.eventAt > value.issuedAt + 30000
    || (value.expiresAt !== undefined && value.expiresAt <= time) || (value.notBefore !== undefined && value.notBefore > time + 30000)) throw invalid();
}
function canonical(value: unknown, depth = 0, count = { nodes: 0 }): string {
  if (++count.nodes > 256 || depth > 8) throw invalid();
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') { if (value.length > 2048) throw invalid(); return JSON.stringify(value); }
  if (typeof value === 'number') { if (!Number.isFinite(value)) throw invalid(); return JSON.stringify(value); }
  if (Array.isArray(value)) { if (value.length > 64) throw invalid(); return '[' + value.map(x => canonical(x, depth + 1, count)).join(',') + ']'; }
  const record = object(value), keys = Object.keys(record).sort();
  if (keys.length > 64 || keys.some(key => key.length > 64)) throw invalid();
  return '{' + keys.map(key => JSON.stringify(key) + ':' + canonical(record[key], depth + 1, count)).join(',') + '}';
}
/** jwks is a TRUSTED server dependency fetched only from Apple's fixed HTTPS
 * keys endpoint by eventual ingress; it can never be a request/body field. */
export function verifyAppleNotification(payload: string, jwks: unknown, options: { clientId: string; now: Date }): VerifiedAppleNotification {
  try {
    if (typeof payload !== 'string' || payload.length > 16384 || typeof options.clientId !== 'string'
      || options.clientId.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*){2,}$/.test(options.clientId)) throw invalid();
    const parts = payload.split('.'); if (parts.length !== 3) throw invalid();
    const header = object(JSON.parse(utf8.decode(decode(parts[0], 1024)))), claims = object(JSON.parse(utf8.decode(decode(parts[1], 16384))));
    if (Object.keys(header).some(key => !['alg', 'kid', 'typ'].includes(key)) || header.alg !== 'RS256'
      || (header.typ !== undefined && header.typ !== 'JWT') || typeof header.kid !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(header.kid)) throw invalid();
    const root = object(jwks); if (Object.keys(root).length !== 1 || !Array.isArray(root.keys) || root.keys.length < 1 || root.keys.length > 8) throw invalid();
    const keys = new Map<string, ReturnType<typeof createPublicKey>>();
    for (const item of root.keys) {
      const key = object(item);
      if (Object.keys(key).some(name => !['kty', 'kid', 'use', 'alg', 'n', 'e'].includes(name)) || key.kty !== 'RSA' || key.alg !== 'RS256' || key.use !== 'sig'
        || typeof key.kid !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(key.kid) || keys.has(key.kid) || typeof key.n !== 'string' || typeof key.e !== 'string') throw invalid();
      const n = decode(key.n, 684), e = decode(key.e, 8);
      if (n.length < 256 || n.length > 512 || n[0] < 128 || e.toString('hex') !== '010001') throw invalid();
      const parsed = createPublicKey({ key: { kty: 'RSA', n: key.n, e: key.e }, format: 'jwk' });
      if (parsed.asymmetricKeyType !== 'rsa' || (parsed.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw invalid(); keys.set(key.kid, parsed);
    }
    const key = keys.get(header.kid), signature = decode(parts[2], 684);
    if (!key || signature.length !== key.asymmetricKeyDetails!.modulusLength! / 8 || !verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), key, signature)) throw invalid();
    const event = object(claims.events), kind = event.type;
    if (claims.iss !== 'https://appleid.apple.com' || claims.aud !== options.clientId || typeof claims.jti !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(claims.jti)
      || typeof kind !== 'string' || !['email-enabled', 'email-disabled', 'consent-revoked', 'account-deleted'].includes(kind) || typeof event.sub !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(event.sub)) throw invalid();
    // Optional delivery metadata is bounded and discarded, never an Auth email.
    if ((event.email !== undefined && (typeof event.email !== 'string' || event.email.length > 254 || /[\x00-\x1f\x7f]/.test(event.email)))
      || (event.is_private_email !== undefined && ![true, false, 'true', 'false'].includes(event.is_private_email as never))) throw invalid();
    const value = Object.freeze({ clientId: options.clientId, subject: event.sub, eventHash: createHash('sha256').update('ghost-signal:apple:notification:v1:event\0').update(JSON.stringify([options.clientId, claims.jti])).digest('hex'),
      digest: createHash('sha256').update(canonical(claims)).digest('hex'), kind: kind as AppleNotificationKind, issuedAt: seconds(claims.iat), eventAt: seconds(event.event_time),
      ...(claims.exp === undefined ? {} : { expiresAt: seconds(claims.exp) }), ...(claims.nbf === undefined ? {} : { notBefore: seconds(claims.nbf) }) });
    assertAppleNotificationFresh(value, options.now);
    const capability = Object.freeze({ kind: 'verified-apple-notification' as const }); verified.set(capability, value); return capability;
  } catch { throw invalid(); }
}
/** Private server-only read; forged/copied capabilities cannot supply events. */
export function readVerifiedAppleNotification(value: VerifiedAppleNotification): Readonly<PrivateAppleNotification> {
  const result = verified.get(value); if (!result) throw invalid(); return result;
}
