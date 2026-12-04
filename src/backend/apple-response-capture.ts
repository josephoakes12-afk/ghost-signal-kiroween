// Trusted server-only correlation. These digests identify one locally initiated
// response; none of them verifies a provider or establishes an account owner.
import { createHash, createHmac } from 'node:crypto';
import type { AppleCaptureOwner } from './apple-grant-store.js';

export interface AppleResponseCapture {
  readonly intent: string;
  readonly contextHash: string;
  readonly configurationHash: string;
  readonly challengeHash: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly identityId: string;
  readonly identityTokenHash: string;
  readonly authorizationCodeHash: string;
  readonly nonceHash: string;
}
const FIELDS = ['intent', 'contextHash', 'configurationHash', 'challengeHash', 'userId', 'sessionId', 'identityId',
  'identityTokenHash', 'authorizationCodeHash', 'nonceHash'] as const;
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const invalid = () => new Error('The private Apple response capture is invalid.');
export const appleResponseEvidenceHash = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

export function captureAppleResponse(value: AppleResponseCapture, owner: AppleCaptureOwner): Readonly<AppleResponseCapture> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const descriptors = Object.getOwnPropertyDescriptors(value), keys = Reflect.ownKeys(value);
  if (keys.length !== FIELDS.length || keys.some(key => typeof key !== 'string' || !FIELDS.includes(key as typeof FIELDS[number]))
    || Object.values(descriptors).some(d => !Object.hasOwn(d, 'value'))) throw invalid();
  const copy = Object.fromEntries(FIELDS.map(key => [key, descriptors[key]?.value])) as unknown as AppleResponseCapture;
  if (typeof copy.intent !== 'string' || !/^gspi1\.[A-Za-z0-9_-]{43}$/.test(copy.intent)
    || Buffer.from(copy.intent.slice(6), 'base64url').toString('base64url') !== copy.intent.slice(6)
    || ![copy.userId, copy.sessionId, copy.identityId].every(x => typeof x === 'string' && UUID.test(x))
    || owner.accountId !== 'supabase:' + copy.userId
    || ![copy.contextHash, copy.configurationHash, copy.challengeHash, copy.identityTokenHash,
      copy.authorizationCodeHash, copy.nonceHash].every(x => typeof x === 'string' && HASH.test(x))
    || copy.challengeHash !== copy.nonceHash) throw invalid();
  return Object.freeze(copy);
}

/** Fixed v1 field order and 32-bit UTF-8 byte lengths avoid delimiter aliases.
 * The secret is already a purpose-separated server key, never client input. */
export function appleResponseCaptureHash(secret: Uint8Array, owner: AppleCaptureOwner, value: AppleResponseCapture): string {
  const capture = captureAppleResponse(value, owner);
  const parts = ['ghost-signal:apple:v1:unverified-response-capture', owner.accountId, owner.playerId, owner.installationHash,
    owner.subject, owner.clientId, ...FIELDS.map(key => capture[key])];
  const hmac = createHmac('sha256', secret);
  for (const part of parts) {
    const bytes = Buffer.from(part, 'utf8'), length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
    hmac.update(length); hmac.update(bytes);
  }
  return hmac.digest('hex');
}
