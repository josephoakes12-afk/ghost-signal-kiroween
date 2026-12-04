// Server-only optional Apple composition inputs. Parsing never performs IO,
// creates credentials, changes a provider setting or publishes readiness.
import { AppleClientSecretSigner } from './apple-protocol.js';
import { AppleGrantCipher } from './apple-grants.js';

export const HOSTED_NATIVE_APPLE_CLIENT_ID = 'uk.co.builtby2.ghostsignal';
export interface HostedAppleConfiguration {
  readonly enabled: boolean;
  readonly maintenance: true;
  readonly operationsReady: boolean;
  readonly iosReady: boolean;
  readonly clientId: typeof HOSTED_NATIVE_APPLE_CLIENT_ID;
  readonly scope: typeof HOSTED_NATIVE_APPLE_CLIENT_ID;
  readonly teamId: string;
  readonly signer: AppleClientSecretSigner;
  readonly cipher: AppleGrantCipher;
  /** Private server input, never part of public client configuration/logs. */
  readonly reservationSecret: string;
  /** Public protocol identity only. Signing-key rotation does not revoke a
   * previously verified exact session or expose private key material. */
  readonly securityProfile: readonly string[];
}
export interface HostedAppleContext {
  readonly nativeEnabled: boolean;
  readonly policyEnabled: boolean;
  readonly forbiddenSecrets: readonly string[];
}
const configurations = new WeakSet<object>();
const invalid = () => new TypeError('Invalid explicit hosted Apple composition.');
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const field = Object.getOwnPropertyDescriptor(env, name);
  if (!field) return undefined;
  if (!Object.hasOwn(field, 'value') || field.value !== undefined && typeof field.value !== 'string') throw invalid();
  return field.value;
}
function flag(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = envValue(env, name);
  if (value !== undefined && value !== 'true' && value !== 'false') throw invalid();
  return value === 'true';
}
function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = envValue(env, name);
  if (!value) throw invalid();
  return value;
}
function secret(env: NodeJS.ProcessEnv, name: string): string {
  const value = required(env, name);
  if (Buffer.byteLength(value) < 32 || Buffer.byteLength(value) > 1024) throw invalid();
  return value;
}
function context(value: HostedAppleContext): HostedAppleContext {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(value).some(key => typeof key !== 'string' || !['nativeEnabled', 'policyEnabled', 'forbiddenSecrets'].includes(key))
    || Object.keys(descriptors).length !== 3 || Object.values(descriptors).some(field => !Object.hasOwn(field, 'value'))
    || typeof descriptors.nativeEnabled?.value !== 'boolean' || typeof descriptors.policyEnabled?.value !== 'boolean'
    || !Array.isArray(descriptors.forbiddenSecrets?.value) || descriptors.forbiddenSecrets.value.length > 32) throw invalid();
  const source = descriptors.forbiddenSecrets.value;
  const secrets: string[] = [];
  for (let i = 0; i < source.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(source, String(i));
    if (!entry || !Object.hasOwn(entry, 'value') || typeof entry.value !== 'string') throw invalid();
    secrets.push(entry.value);
  }
  return { nativeEnabled: descriptors.nativeEnabled.value, policyEnabled: descriptors.policyEnabled.value,
    forbiddenSecrets: secrets };
}

/** Absent/false flags return before reading PEM, keys or context. Maintenance
 * may remain on with issuance/native UI off; it still requires common policy.
 * Enabled routes with iosReady=false support explicit signed-device acceptance
 * without advertising an unverified provider to ordinary players. */
export function hostedAppleConfiguration(env: NodeJS.ProcessEnv, source: HostedAppleContext): Readonly<HostedAppleConfiguration> | null {
  if (!env || typeof env !== 'object' || Array.isArray(env)) throw invalid();
  const enabled = flag(env, 'GHOST_SIGNAL_NATIVE_APPLE_ENABLED');
  const maintenance = flag(env, 'GHOST_SIGNAL_APPLE_MAINTENANCE_ENABLED');
  const operationsReady = flag(env, 'GHOST_SIGNAL_APPLE_OPERATIONS_READY');
  const iosReady = flag(env, 'GHOST_SIGNAL_NATIVE_IOS_APPLE_READY');
  if (flag(env, 'GHOST_SIGNAL_NATIVE_ANDROID_APPLE_READY') || flag(env, 'GHOST_SIGNAL_WEB_APPLE_READY')) throw invalid();
  if (!enabled && !maintenance && !operationsReady && !iosReady) return null;
  const captured = context(source);
  if (!captured.policyEnabled || !maintenance
    || enabled && (!captured.nativeEnabled || !operationsReady) || iosReady && !enabled) throw invalid();
  const clientId = required(env, 'GHOST_SIGNAL_NATIVE_APPLE_CLIENT_ID');
  if (clientId !== HOSTED_NATIVE_APPLE_CLIENT_ID) throw invalid();
  const teamId = required(env, 'GHOST_SIGNAL_NATIVE_APPLE_TEAM_ID');
  const keyId = required(env, 'GHOST_SIGNAL_NATIVE_APPLE_KEY_ID');
  const privateKey = required(env, 'GHOST_SIGNAL_NATIVE_APPLE_PRIVATE_KEY_P8');
  const custodySecret = secret(env, 'GHOST_SIGNAL_APPLE_CUSTODY_SECRET');
  const reservationSecret = secret(env, 'GHOST_SIGNAL_APPLE_RESERVATION_SECRET');
  if (custodySecret === reservationSecret || custodySecret === privateKey || reservationSecret === privateKey || captured.forbiddenSecrets.includes(custodySecret)
    || captured.forbiddenSecrets.includes(reservationSecret)) throw invalid();
  let signer: AppleClientSecretSigner, cipher: AppleGrantCipher;
  try { signer = new AppleClientSecretSigner({ clientId, teamId, keyId, privateKey }); cipher = new AppleGrantCipher(custodySecret); }
  catch { throw invalid(); } // No PEM, upstream cause or private value in errors.
  const result = Object.freeze({ enabled, maintenance: true as const, operationsReady, iosReady, clientId, scope: clientId,
    teamId, signer, cipher, reservationSecret,
    securityProfile: Object.freeze(['ghost-signal:native-apple-profile:v1', clientId, teamId, 'sha256-nonce-v1', 'staged-refresh-custody-v1']) });
  configurations.add(result);
  return result;
}
export function assertHostedAppleConfiguration(value: unknown): asserts value is Readonly<HostedAppleConfiguration> {
  if (!value || typeof value !== 'object' || !configurations.has(value)) throw invalid();
}
