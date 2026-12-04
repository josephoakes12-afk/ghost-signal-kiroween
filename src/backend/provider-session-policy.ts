// Inactive private policy. No HTTP, Auth replacement or runtime installation.
import { createHash } from 'node:crypto';
import type { PostgresQuery } from './postgres-database.js';

export const PROVIDER_INTENT_MS = 5 * 60_000;
export const PROVIDER_INTENT_RETENTION_MS = 24 * 3600_000;
export const PROVIDER_ATTESTATION_MS = 30 * 86400_000;
export const PROVIDER_MAX_LIVE_INTENTS = 3;
export const PROVIDER_MAX_HOURLY_INTENTS = 10;
export type SessionProvider = 'apple' | 'google';
export const providerUuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
export const providerHash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const providerName = (value: unknown): value is SessionProvider => value === 'apple' || value === 'google';
export const providerText = (value: unknown): value is string => typeof value === 'string' && /^[\x21-\x7e]{1,255}$/.test(value);
export class ProviderOperationInvalid extends Error{
  constructor(){super('Invalid private provider session operation.');this.name='ProviderOperationInvalid';}
}
export const providerInvalid = () => new ProviderOperationInvalid();
export function providerTime(value: unknown): number {
  const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : NaN;
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 8_640_000_000_000_000 - PROVIDER_ATTESTATION_MS) throw providerInvalid();
  return ms;
}
export interface ProviderSessionFacts {
  readonly userId: string; readonly sessionId: string; readonly live: boolean;
  readonly confirmed: boolean; readonly methods: readonly string[];
}
export interface ProviderSessionAttestation {
  readonly userId: string; readonly sessionId: string; readonly provider: SessionProvider;
  readonly audience: string; readonly configurationHash: string; readonly subjectHash: string;
  readonly scope: string; readonly epoch: string; readonly verifiedAt: number; readonly expiresAt: number;
  /** Missing legacy binding always requires fresh proof, even if sub matches. */
  readonly identityBindingHash?: string;
}
export interface ProviderSecurityFence {
  readonly provider: SessionProvider; readonly scope: string; readonly subjectHash: string;
  readonly epoch: string; readonly barrierAt: number | null; readonly conflicted: boolean; readonly expiresAt: number;
}
export type ProviderSessionDecision = 'admit-password' | 'admit-signup' | 'admit-provider'
  | 'recovery-only' | 'fresh-proof-required' | 'invalid';

/** Server facts only, never user_metadata, linked provider lists or OAuth AMR guesses. */
export function providerSessionDecision(facts: ProviderSessionFacts | null, configurationHash: string, now: Date,
  attestation?: ProviderSessionAttestation, fence?: ProviderSecurityFence, currentIdentityBinding?: string): ProviderSessionDecision {
  const ms = providerTime(now);
  if (!providerHash(configurationHash)) throw providerInvalid();
  if (!facts || !providerUuid(facts.userId) || !providerUuid(facts.sessionId) || facts.live !== true || facts.confirmed !== true
    || !Array.isArray(facts.methods) || facts.methods.length > 32 || facts.methods.some(x => typeof x !== 'string' || !/^[a-z0-9/_-]{1,64}$/.test(x))) return 'invalid';
  if (facts.methods.some(x => ['recovery', 'otp', 'magiclink'].includes(x))) return 'recovery-only';
  if (facts.methods.includes('password')) return 'admit-password';
  if (facts.methods.includes('email/signup')) return 'admit-signup';
  if (!facts.methods.includes('oauth')) return 'fresh-proof-required';
  if (!attestation || !fence || attestation.userId !== facts.userId || attestation.sessionId !== facts.sessionId
    || !providerName(attestation.provider) || !providerText(attestation.audience) || !providerHash(attestation.subjectHash)
    || !providerText(attestation.scope) || !providerUuid(attestation.epoch) || attestation.configurationHash !== configurationHash
    || !providerHash(attestation.identityBindingHash) || !providerHash(currentIdentityBinding) || attestation.identityBindingHash !== currentIdentityBinding
    || !Number.isSafeInteger(attestation.verifiedAt) || attestation.verifiedAt > ms || !Number.isSafeInteger(attestation.expiresAt)
    || attestation.expiresAt <= ms || attestation.expiresAt > attestation.verifiedAt + PROVIDER_ATTESTATION_MS
    || fence.provider !== attestation.provider || fence.scope !== attestation.scope || fence.subjectHash !== attestation.subjectHash
    || fence.epoch !== attestation.epoch || fence.conflicted !== false || !Number.isSafeInteger(fence.expiresAt) || fence.expiresAt <= ms
    || (fence.barrierAt !== null && (!Number.isSafeInteger(fence.barrierAt) || fence.barrierAt >= attestation.verifiedAt))) return 'fresh-proof-required';
  return 'admit-provider';
}

export interface ProviderAccountAuthority {
  readonly userId: string; readonly sessionId: string | null; readonly accountActive: boolean;
  readonly live: boolean; readonly confirmed: boolean; readonly methods: readonly string[];
  /** Auth.identities.id UUID, not the legacy JSON id/provider_id subject. */
  readonly identityId: string | null; readonly subject: string | null;
}
/** Takes the canonical Auth-user row barrier, then reads plain identity facts.
 * Caller must hold account advisory first and use one RC transaction. Never
 * take an Auth identity row lock: GoTrue unlink holds it before updating user. */
export async function readProviderAccountAuthority(tx: PostgresQuery, userId: string, sessionId?: string, provider?: SessionProvider, requiredTransaction?: string): Promise<ProviderAccountAuthority | null> {
  if (!providerUuid(userId) || sessionId !== undefined && !providerUuid(sessionId) || provider !== undefined && !providerName(provider)) throw providerInvalid();
  const rows = await tx.query('SELECT *,txid_current()::text AS private_transaction FROM ghost_signal.provider_account_authority($1::uuid,$2::uuid,$3)', [userId, sessionId ?? null, provider ?? null]);
  if (!rows.length) return null;const row=rows[0];
  if (rows.length !== 1 || row.user_id !== userId || row.session_id !== (sessionId ?? null)
    || requiredTransaction !== undefined && row.private_transaction !== requiredTransaction
    || typeof row.account_active !== 'boolean' || typeof row.live !== 'boolean' || typeof row.confirmed !== 'boolean'
    || !Array.isArray(row.methods) || row.methods.length > 32 || row.methods.some(x=>typeof x!=='string'||!/^[a-z0-9/_-]{1,64}$/.test(x))
    || !((row.identity_id===null&&row.subject===null)||(providerUuid(row.identity_id)&&providerText(row.subject)))) throw providerInvalid();
  return Object.freeze({userId,sessionId:sessionId??null,accountActive:row.account_active,live:row.live,confirmed:row.confirmed,methods:Object.freeze([...row.methods] as string[]),identityId:row.identity_id as string|null,subject:row.subject as string|null});
}

/** A new statement in a READ COMMITTED transaction follows the final owner wait.
 * Its private SQL routine uses clock_timestamp(), never transaction-start now(). */
export async function readProviderSessionFacts(tx: PostgresQuery, userId: string, sessionId: string, requiredTransaction?: string): Promise<ProviderSessionFacts | null> {
  if (!providerUuid(userId) || !providerUuid(sessionId)) throw providerInvalid();
  const rows = await tx.query('SELECT *,txid_current()::text AS private_transaction FROM ghost_signal.provider_session_facts($1::uuid,$2::uuid)', [userId, sessionId]);
  if (!rows.length) return null;
  const row = rows[0];
  if (rows.length !== 1 || (requiredTransaction !== undefined && row.private_transaction !== requiredTransaction)
    || row.user_id !== userId || row.session_id !== sessionId || typeof row.live !== 'boolean'
    || typeof row.confirmed !== 'boolean' || !Array.isArray(row.methods) || row.methods.length > 32
    || row.methods.some(x => typeof x !== 'string' || !/^[a-z0-9/_-]{1,64}$/.test(x))) throw providerInvalid();
  return Object.freeze({ userId, sessionId, live: row.live, confirmed: row.confirmed, methods: Object.freeze([...row.methods] as string[]) });
}
export interface PrivatePkcePreflight {
  readonly flowId: string; readonly userId: string; readonly provider: SessionProvider;
  readonly identityId: string;
  /** Private transient witness only. Never copy this into an app DTO or ordinary storage. */
  readonly subject: string;
}
export async function readPrivatePkcePreflight(tx: PostgresQuery, code: string, challenge: string): Promise<PrivatePkcePreflight | null> {
  if (!providerUuid(code) || typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)
    || Buffer.from(challenge, 'base64url').toString('base64url') !== challenge) throw providerInvalid();
  const rows = await tx.query('SELECT * FROM ghost_signal.provider_pkce_preflight($1,$2)', [code, challenge]);
  if (!rows.length) return null;
  const row = rows[0];
  if (rows.length !== 1 || !providerUuid(row.flow_id) || !providerUuid(row.user_id) || !providerName(row.provider)
    || !providerText(row.subject) || !providerUuid(row.identity_id)) throw providerInvalid();
  return Object.freeze({ flowId: row.flow_id, userId: row.user_id, provider: row.provider, subject: row.subject, identityId:row.identity_id });
}

export interface ProviderProofClaims {
  readonly userId: string; readonly sessionId: string; readonly provider: SessionProvider;
  readonly identityId: string;
  readonly audience: string; readonly configurationHash: string; readonly subject: string;
  readonly scope: string; readonly challengeHash: string; readonly evidenceHash: string; readonly issuedAt: number;
}
declare const proofBrand: unique symbol;
export interface VerifiedProviderSessionProof { readonly [proofBrand]: true }
const proofs = new WeakMap<object, { claims: Readonly<ProviderProofClaims>; at: number }>();
/** Trusted verifier injection ONLY: the future issuer must cryptographically
 * verify native proof or the exact BFF exchange response. No default/fake verifier
 * is installed. Synthetic callbacks are confined to the isolated test harness. */
export function createProviderSessionProofVerifier<Input>(verify: (input: Input) => Promise<ProviderProofClaims>) {
  if (typeof verify !== 'function') throw new TypeError('A trusted provider proof verifier is required.');
  return async (input: Input): Promise<VerifiedProviderSessionProof> => {
    const claims = await verify(input);
    if (!claims || !providerUuid(claims.userId) || !providerUuid(claims.sessionId) || !providerUuid(claims.identityId) || !providerName(claims.provider)
      || !providerText(claims.audience) || !providerText(claims.subject) || !providerText(claims.scope)
      || !providerHash(claims.configurationHash) || !providerHash(claims.challengeHash) || !providerHash(claims.evidenceHash)) throw providerInvalid();
    providerTime(claims.issuedAt);
    // Copy a fixed whitelist: caller mutation/extra fields cannot alter evidence.
    const captured = Object.freeze({ userId: claims.userId, sessionId: claims.sessionId, identityId:claims.identityId, provider: claims.provider,
      audience: claims.audience, subject: claims.subject, scope: claims.scope, configurationHash: claims.configurationHash,
      challengeHash: claims.challengeHash, evidenceHash: claims.evidenceHash, issuedAt: claims.issuedAt });
    const capability = Object.freeze(Object.create(null)) as VerifiedProviderSessionProof;
    proofs.set(capability, { claims: captured, at: performance.now() }); return capability;
  };
}
export function readVerifiedProviderSessionProof(proof: VerifiedProviderSessionProof): Readonly<ProviderProofClaims> {
  const captured = proof && proofs.get(proof);
  if (!captured || performance.now() - captured.at > 30_000) throw providerInvalid();
  return captured.claims;
}
export const providerChallengeHash = (value: string) => createHash('sha256').update(value).digest('hex');
