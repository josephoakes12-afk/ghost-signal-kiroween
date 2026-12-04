// Inactive private orchestration. No HTTP route, hosted factory or provider flag
// imports this module. All request authority is captured server state.
import { timingSafeEqual } from 'node:crypto';
import { AppleBudget } from './apple-budget.js';
import { AppleBoundedDatabase } from './apple-database.js';
import { AppleGrantCipher, type EncryptedAppleGrant } from './apple-grants.js';
import { AppleGrantStore, type AppleCaptureOwner, type AppleGrantCaptureResult } from './apple-grant-store.js';
import { AppleProtocolClient, AppleProtocolError } from './apple-protocol.js';
import { withAppleAccountDeletion } from './apple-account-controls.js';
import { PostgresAccountControls, type AccountTransactionGuard } from './account-controls.js';
import { createNativeIdentityVerifier, requireNativeAccount, verifiedNativeAppleSubject, type NativeIdentityOptions } from './native-identity.js';
import { lockNativeOwner, type NativeOwner } from './native-ownership.js';
import type { CommunityPlayer } from './community-store.js';
import type { PostgresQuery } from './postgres-database.js';
import { ApiError } from './types.js';

export interface AppleNativeContext {
  /** Captured installation/player from canonical native transport, not a DTO upload. */
  nativeOwner: NativeOwner;
  accessToken: string;
  accountAssertion: string;
  playerAssertion: string;
}
export interface AppleNativeCapture extends AppleNativeContext { operationId: string; authorizationCode: string; identityToken: string; rawNonce: string }
export interface AppleLifecycleOptions {
  database: AppleBoundedDatabase;
  identity: Omit<NativeIdentityOptions, 'accountControls'>;
  protocol: AppleProtocolClient;
  cipher: AppleGrantCipher;
  reservationSecret: string;
  /** Existing stable server HMAC renderer; no request-supplied expected value. */
  playerBinding: (player: CommunityPlayer) => string;
  clock?: () => Date;
}
export type AppleLifecycleCaptureResult = AppleGrantCaptureResult | { status: 'not-submitted' | 'rejected' | 'uncertain' };
const changed = () => new ApiError(409, 'PLAYER_CHANGED', 'Your player changed. Reconnect before continuing.');
const invalid = () => new ApiError(400, 'INVALID_REQUEST', 'A fresh Apple authorization is required.');
function safeFailure(error: unknown): never {
  if (error instanceof ApiError) throw error;
  throw new ApiError(503, 'APPLE_LIFECYCLE_UNAVAILABLE', 'Apple account maintenance is temporarily unavailable.');
}

export class NativeAppleLifecycle {
  readonly #options: AppleLifecycleOptions;
  constructor(options: AppleLifecycleOptions) {
    if (!(options.database instanceof AppleBoundedDatabase) || !(options.protocol instanceof AppleProtocolClient)
      || !(options.cipher instanceof AppleGrantCipher) || typeof options.playerBinding !== 'function'
      || typeof options.reservationSecret !== 'string' || Buffer.byteLength(options.reservationSecret) < 32 || Buffer.byteLength(options.reservationSecret) > 4096) throw new TypeError('Explicit private Apple lifecycle dependencies are required.');
    // Snapshot configuration; no runtime/hosted options are read here.
    this.#options = Object.freeze({ ...options, identity: Object.freeze({ ...options.identity }) });
  }
  private now(): Date { return this.#options.clock?.() ?? new Date(); }
  private store(budget: AppleBudget): AppleGrantStore {
    return new AppleGrantStore(this.#options.database.forBudget(budget), { reservationSecret: this.#options.reservationSecret, cipher: this.#options.cipher, clock: () => this.now() });
  }
  private async scope(input: AppleNativeContext, budget: AppleBudget, apple: boolean) {
    const accessToken = input.accessToken, accountAssertion = input.accountAssertion, playerAssertion = input.playerAssertion;
    const session = Object.freeze({ ...input.nativeOwner.session }), player = Object.freeze({ ...input.nativeOwner.player });
    const previous = input.nativeOwner.identity ? { id: input.nativeOwner.identity.id, accountKey: input.nativeOwner.identity.accountKey } : undefined;
    const db = this.#options.database.forBudget(budget), controls = new PostgresAccountControls(db);
    const identityBudget = budget.child(5000), identityControls = new PostgresAccountControls(this.#options.database.forBudget(identityBudget));
    const verifier = createNativeIdentityVerifier({ ...this.#options.identity, accountControls: identityControls });
    const identity = apple ? await verifier.verifyApple(accessToken, this.now(), identityBudget)
      : await verifier.verifyWithinBudget(accessToken, this.now(), identityBudget);
    requireNativeAccount(identity, accountAssertion);
    if (previous && (previous.id !== identity.id || previous.accountKey !== identity.accountKey)) throw changed();
    const expected = this.#options.playerBinding(player);
    if (typeof playerAssertion !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(playerAssertion) || typeof expected !== 'string'
      || expected.length !== playerAssertion.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(playerAssertion))) throw changed();
    const subject = apple ? verifiedNativeAppleSubject(identity) : undefined;
    const captured: NativeOwner = Object.freeze({ session, player, accessToken, identity: Object.freeze({ ...identity, identity: Object.freeze({ ...identity.identity, providers: [...identity.identity.providers] }) }) });
    const guard = async (tx: PostgresQuery) => { await lockNativeOwner({ dialect: 'postgres', query: (sql, params) => tx.query(sql, params), transaction: async () => { throw new Error('Nested account transactions are unavailable.'); } }, captured, this.now(), controls, 'claim'); };
    const owner: AppleCaptureOwner | undefined = subject === undefined ? undefined : Object.freeze({ accountId: identity.id, playerId: player.id, installationHash: session.id, subject, clientId: this.#options.protocol.clientId });
    return { captured, identity, owner, guard, controls };
  }
  async capture(input: AppleNativeCapture, budget = new AppleBudget()): Promise<AppleLifecycleCaptureResult> {
    // Capture sensitive inputs before the first await. They never enter a DTO,
    // error, SQL field, name/publication action or background process cache.
    const operationId = input.operationId, authorizationCode = input.authorizationCode, identityToken = input.identityToken, rawNonce = input.rawNonce;
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(operationId)
      || typeof authorizationCode !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(authorizationCode)
      || typeof identityToken !== 'string' || identityToken.length > 16384 || typeof rawNonce !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(rawNonce)) throw invalid();
    const primary = budget.child(18000, 4000);
    let scope: Awaited<ReturnType<NativeAppleLifecycle['scope']>>, reservation: Awaited<ReturnType<AppleGrantStore['reserve']>>;
    try { scope = await this.scope(input, primary, true); reservation = await this.store(primary).reserve(scope.owner!, operationId, scope.guard); }
    catch (error) { return safeFailure(error); }
    const owner = scope.owner!, store = this.store(primary);
    if (reservation.phase === 'attached' || reservation.phase === 'compensated') return { status: reservation.phase };
    if (reservation.phase !== 'reserved') return { status: 'uncertain' }; // Never resend a settled/may-have-sent code.
    let marked = false, candidate: string | undefined, encrypted: EncryptedAppleGrant | undefined;
    try {
      const exchangeBudget = primary.child(8000, 2000);
      const prepared = await this.#options.protocol.prepareAuthorizationCode({ authorizationCode, identityToken, rawNonce, subject: owner.subject }, exchangeBudget);
      if (!(await store.markMayHaveSent(reservation.ticket, owner, scope.guard)).exchangeAllowed) return { status: 'uncertain' };
      marked = true;
      const received = await this.#options.protocol.exchangePreparedCode(prepared, { budget: exchangeBudget, onRefreshToken: value => { candidate = value; } });
      encrypted = this.#options.cipher.seal({ accountId: owner.accountId, subject: owner.subject, clientId: owner.clientId }, received.refreshToken);
      const result = await store.captureKnownGrant(reservation.ticket, owner, encrypted, scope.guard);
      if (result.status !== 'persistence-uncertain') return result;
      // Recovery has its own remaining root slice, not a reset HTTP deadline.
      return this.store(budget).captureKnownGrant(reservation.ticket, owner, encrypted, scope.guard);
    } catch (error) {
      if (candidate !== undefined) {
        encrypted ??= this.#options.cipher.seal({ accountId: owner.accountId, subject: owner.subject, clientId: owner.clientId }, candidate);
        try { return await this.store(budget).compensateKnownGrant(reservation.ticket, owner, encrypted); }
        catch { return { status: 'persistence-uncertain', retainedGrant: encrypted }; }
      }
      if (marked) { try { await this.store(budget).markUncertain(reservation.ticket, owner); } catch { /* Marker is already durable and never authorizes resend. */ } }
      return { status: error instanceof AppleProtocolError && error.outcome === 'rejected' ? 'rejected' : marked ? 'uncertain' : 'not-submitted' };
    }
  }
  /** Typed deletion of a verified Auth account can precede public name/game claim.
   * The optional caller receipt/final guard is trusted, side-effectful and ONCE. */
  async deleteAccount(input: AppleNativeContext & { confirmation: string }, finalGuard?: AccountTransactionGuard, budget = new AppleBudget()) {
    if (input.confirmation !== 'DELETE') throw new ApiError(400, 'CONFIRMATION_REQUIRED', 'Type DELETE to confirm permanent account deletion.');
    try {
      const scope = await this.scope(input, budget, false), store = this.store(budget);
      const controls = withAppleAccountDeletion(scope.controls, store, async tx => { await scope.guard(tx); });
      await controls.deleteAccount(scope.identity.userId, async tx => { await scope.guard(tx); if (finalGuard) await finalGuard(tx); });
      return { deleted: true as const, preserveGuestInstallation: scope.captured.player.accountId === null };
    } catch (error) { return safeFailure(error); }
  }
  /** Bounded outside-transaction worker; provider errors become retry state only. */
  async runRevocations(limit = 2, budget = new AppleBudget()) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 2) throw new TypeError('Process at most two private Apple revocations.');
    const store = this.store(budget);
    let jobs: Awaited<ReturnType<AppleGrantStore['leaseRevocations']>>;
    try { jobs = await store.leaseRevocations(limit); } catch (error) { return safeFailure(error); }
    const result = { leased: jobs.length, revoked: 0, retry: 0, unresolved: 0 };
    for (const job of jobs) {
      let revoked = false;
      try {
        budget.assert(2000);
        if (job.grant.clientId !== this.#options.protocol.clientId) throw invalid();
        const refreshToken = this.#options.cipher.openForRevocation(job.grant);
        await this.#options.protocol.revokeRefreshToken(refreshToken, budget.child(5000, 1000)); revoked = true;
      } catch { /* Outage, bad custody/config or exhausted budget never claims revocation. */ }
      try {
        if (await store.finishRevocation(job.grant.grantId, job.leaseId, revoked ? 'revoked' : 'retry')) result[revoked ? 'revoked' : 'retry']++;
        else result.unresolved++;
      } catch { result.unresolved++; }
    }
    return result;
  }
}
