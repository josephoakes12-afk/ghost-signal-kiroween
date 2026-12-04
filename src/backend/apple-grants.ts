// Server-only encrypted refresh-grant material. No repository, route or worker is enabled.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export interface AppleGrantOwner { accountId: string; subject: string; clientId: string }
/** No raw account ID, Apple subject, identity token, code, email or name. */
export interface EncryptedAppleGrant { version: 1; grantId: string; clientId: string; ownerBinding: string; ciphertext: string }
const invalid = () => new Error('The encrypted Apple grant could not be read.');
function validClient(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 255 && /^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*){2,}$/.test(value);
}
function captureOwner(value: AppleGrantOwner): AppleGrantOwner {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'accountId,clientId,subject') throw invalid();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.values(descriptors).some(descriptor => !Object.hasOwn(descriptor, 'value'))) throw invalid();
  const owner = { accountId: descriptors.accountId.value, subject: descriptors.subject.value, clientId: descriptors.clientId.value };
  if (typeof owner.accountId !== 'string' || !/^supabase:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(owner.accountId)
    || typeof owner.subject !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(owner.subject) || !validClient(owner.clientId)) throw invalid();
  return { accountId: owner.accountId, subject: owner.subject, clientId: owner.clientId } as AppleGrantOwner;
}
function record(value: EncryptedAppleGrant): EncryptedAppleGrant {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'ciphertext,clientId,grantId,ownerBinding,version'
    || Object.values(Object.getOwnPropertyDescriptors(value)).some(descriptor => !Object.hasOwn(descriptor, 'value'))) throw invalid();
  const snapshot = { ...value };
  if (snapshot.version !== 1 || !validClient(snapshot.clientId) || !/^[A-Za-z0-9_-]{43}$/.test(snapshot.grantId)
    || !/^[a-f0-9]{64}$/.test(snapshot.ownerBinding) || typeof snapshot.ciphertext !== 'string' || snapshot.ciphertext.length > 5600
    || !/^ags1\.[A-Za-z0-9_-]+$/.test(snapshot.ciphertext)) throw invalid();
  return snapshot;
}

export class AppleGrantCipher {
  readonly #encryptionKey: Buffer;
  readonly #bindingKey: Buffer;
  constructor(secret: string) {
    if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32 || Buffer.byteLength(secret) > 4096) throw new TypeError('A dedicated strong Apple grant secret is required.');
    this.#encryptionKey = createHash('sha256').update('ghost-signal:apple:v1:encryption\0').update(secret).digest();
    this.#bindingKey = createHash('sha256').update('ghost-signal:apple:v1:owner\0').update(secret).digest();
  }
  private binding(owner: AppleGrantOwner, grantId: string): string {
    return createHmac('sha256', this.#bindingKey).update(JSON.stringify([owner.accountId, owner.subject, owner.clientId, grantId])).digest('hex');
  }
  private aad(value: Pick<EncryptedAppleGrant, 'grantId' | 'clientId' | 'ownerBinding'>): Buffer {
    return Buffer.from(JSON.stringify(['ghost-signal:apple:v1:refresh', value.grantId, value.clientId, value.ownerBinding]));
  }
  seal(owner: AppleGrantOwner, refreshToken: string): EncryptedAppleGrant {
    const captured = captureOwner(owner);
    if (typeof refreshToken !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(refreshToken)) throw invalid();
    const grantId = randomBytes(32).toString('base64url'), ownerBinding = this.binding(captured, grantId);
    const value = { version: 1 as const, grantId, clientId: captured.clientId, ownerBinding };
    const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.#encryptionKey, nonce);
    cipher.setAAD(this.aad(value));
    const encrypted = Buffer.concat([cipher.update(refreshToken, 'utf8'), cipher.final()]);
    return Object.freeze({ ...value, ciphertext: 'ags1.' + Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url') });
  }
  openForOwner(value: EncryptedAppleGrant, expectedOwner: AppleGrantOwner): string {
    try {
      const owner = captureOwner(expectedOwner), snapshot = record(value);
      const expected = Buffer.from(this.binding(owner, snapshot.grantId), 'hex'), actual = Buffer.from(snapshot.ownerBinding, 'hex');
      if (snapshot.clientId !== owner.clientId || !timingSafeEqual(actual, expected)) throw invalid();
      return this.openForRevocation(snapshot);
    } catch { throw invalid(); }
  }
  /** Trusted future deletion worker only: owner fields need not survive erasure. */
  openForRevocation(value: EncryptedAppleGrant): string {
    try {
      const snapshot = record(value), encoded = snapshot.ciphertext.slice(5), bytes = Buffer.from(encoded, 'base64url');
      if (bytes.toString('base64url') !== encoded || bytes.length < 29 || bytes.length > 4124) throw invalid();
      const decipher = createDecipheriv('aes-256-gcm', this.#encryptionKey, bytes.subarray(0, 12));
      decipher.setAAD(this.aad(snapshot)); decipher.setAuthTag(bytes.subarray(12, 28));
      const token = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
      if (!/^[\x21-\x7e]{1,4096}$/.test(token)) throw invalid();
      return token;
    } catch { throw invalid(); }
  }
}
