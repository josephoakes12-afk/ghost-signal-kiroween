// Optional native Apple proof orchestration. No hosted factory installs this,
// no public readiness is implied and no method claims/names a guest player.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { AppleBudget } from './apple-budget.js';
import { AppleBoundedDatabase } from './apple-database.js';
import { AppleGrantCipher, type EncryptedAppleGrant } from './apple-grants.js';
import { AppleGrantStore, type AppleCaptureOwner, type AppleResponseCustodyResult, type RetainedAppleResponse } from './apple-grant-store.js';
import { AppleProtocolClient, readVerifiedAppleExchange } from './apple-protocol.js';
import { appleResponseEvidenceHash, type AppleResponseCapture } from './apple-response-capture.js';
import { PostgresAccountControls, type AccountControls } from './account-controls.js';
import { assertAppleResponseCustodyControls } from './apple-account-controls.js';
import { AppleOperations, assertAppleOperations, type AppleCustodyLease } from './apple-operations.js';
import { CommunityStore, type CommunityPlayer } from './community-store.js';
import { privateBrowserCommunityDatabase } from './browser-provider-progress.js';
import { PostgresProgressStore } from './postgres-store.js';
import { createNativeIdentityVerifier, requireNativeAccount, verifiedNativeAppleIdentity, type NativeIdentity, type NativeAppleIdentityWitness } from './native-identity.js';
import { ProviderSessionStore, type ProviderIdentityGuard } from './provider-session-store.js';
import { createProviderSessionProofVerifier, PROVIDER_INTENT_MS, ProviderOperationInvalid, providerChallengeHash, providerHash, providerUuid,
  readProviderAccountAuthority, readProviderSessionFacts } from './provider-session-policy.js';
import { nativeProviderPendingResponse, nativeProviderStartResponse, nativeProviderTimestamp, parseNativeProviderRequest, type NativeProviderRequest } from './native-provider-http-wire.js';
import type { PostgresQuery } from './postgres-database.js';
import { ApiError } from './types.js';

export interface NativeAppleHttpOptions {
  readonly database: AppleBoundedDatabase;
  readonly supabaseUrl: string;
  readonly publishableKey: string;
  readonly providerBindingSecret: string;
  readonly accountBindingSecret: string;
  readonly contextSecret: string;
  readonly reservationSecret: string;
  readonly configurationHash: string;
  readonly audience: string;
  readonly scope: string;
  /** Constructed only by the protected server/Mac deployment path, never a
   * client upload or a Windows copy of actual Apple signing material. */
  readonly protocol: AppleProtocolClient;
  readonly cipher: AppleGrantCipher;
  /** The SAME branded object must serve native and browser deletion routes. */
  readonly accountControls: AccountControls;
  /** Optional compatibility binding. Hosted/public activation MUST require the
   * actual branded operations object, not the legacy observer alone. */
  readonly operations?: AppleOperations;
  /** Synchronous, private capture-only fallback. It may hold the opaque handle
   * in explicit process custody; it is NOT a durable/crash-safe acknowledgement.
   * No logging, public JSON, network, background task or automatic resend. */
  readonly onCustodyUnresolved: (retained: RetainedAppleResponse, budget: AppleBudget) => undefined;
  readonly fetchImpl?: typeof fetch;
  readonly clock?: () => Date;
}
interface Input {
  readonly request: NativeProviderRequest;
  readonly installation?: Readonly<{ token: string; expiresAt: string }>;
  readonly playerAssertion: unknown;
  readonly accountAssertion: unknown;
  readonly accessToken: unknown;
  readonly rate: Readonly<{ secret: string; ip: string }>;
  readonly bindingFor: (player: CommunityPlayer) => string;
}
interface PrivateIdentity { readonly identity: NativeIdentity; readonly userId: string; readonly sessionId: string; readonly accessExpiresAt: number; readonly apple?: Readonly<NativeAppleIdentityWitness> }
const invalid = () => new ApiError(400, 'NATIVE_PROVIDER_MESSAGE_INVALID', 'The provider message could not be confirmed.');
const changed = () => new ApiError(409, 'PLAYER_CHANGED', 'The saved provider context changed. Reconnect before continuing.');
const authInvalid = () => new ApiError(401, 'AUTH_SESSION_INVALID', 'Sign in again to reconnect your account.');
const missing = () => new ApiError(401, 'NATIVE_SESSION_INVALID', 'Reconnect this installation before continuing.');
const uncertain = () => Object.freeze({ status: 'uncertain' as const, action: 'check-status' as const });
function raw(tx: PostgresQuery) {
  return new PostgresProgressStore({ query: tx.query.bind(tx), withTransaction: async work => work(tx), transaction: async statements => {
    const rows: Record<string, unknown>[][] = []; for (const statement of statements) rows.push(await tx.query(statement.sql, statement.parameters)); return rows;
  } });
}
function own(value: unknown, names: readonly string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !names.includes(key) || !d || !Object.hasOwn(d, 'value')) throw invalid();
    result[key] = d.value;
  }
  return result;
}
function capturedRequest(value: NativeProviderRequest): NativeProviderRequest {
  const r = own(value, ['provider', 'operation', 'body']); if (r.provider !== 'apple' || typeof r.operation !== 'string') throw invalid();
  const fields = r.operation === 'start' ? [] : r.operation === 'finish' ? ['intent', 'nonce', 'identityToken', 'authorizationCode'] : ['intent', 'nonce'];
  const body = own(r.body, fields); if (Object.values(body).some(value => typeof value !== 'string')) throw invalid();
  return parseNativeProviderRequest('apple', r.operation as 'start' | 'finish' | 'status' | 'cancel', new TextEncoder().encode(JSON.stringify(body)));
}
function publicKey(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 2048) return false;
  if (/^sb_publishable_[A-Za-z0-9_-]{16,}$/.test(value)) return true;
  try {
    const parts = value.split('.'); if (parts.length !== 3 || parts.some(part => !part || Buffer.from(part, 'base64url').toString('base64url') !== part)) return false;
    const read = (part: string) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(part, 'base64url')));
    const header = own(read(parts[0]), ['alg', 'typ']), payload = own(read(parts[1]), ['iss', 'ref', 'role', 'iat', 'exp']);
    return header.alg === 'HS256' && header.typ === 'JWT' && payload.role === 'anon'
      && ['iss', 'ref'].every(key => payload[key] === undefined || typeof payload[key] === 'string' && payload[key].length > 0 && payload[key].length <= 256)
      && ['iat', 'exp'].every(key => payload[key] === undefined || Number.isSafeInteger(payload[key]) && Number(payload[key]) >= 0);
  } catch { return false; }
}
function tokenSession(identity: NativeIdentity, token: string): PrivateIdentity {
  try {
    const part = token.split('.')[1], bytes = Buffer.from(part, 'base64url'); if (bytes.toString('base64url') !== part) throw invalid();
    const claims = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (claims.sub !== identity.userId || !providerUuid(claims.session_id) || !Number.isSafeInteger(claims.exp * 1000)) throw invalid();
    return Object.freeze({ identity, userId: identity.userId, sessionId: claims.session_id, accessExpiresAt: claims.exp * 1000 });
  } catch { throw authInvalid(); }
}

export class NativeAppleHttp {
  readonly #options: Readonly<NativeAppleHttpOptions>;
  constructor(options: NativeAppleHttpOptions) {
    let fields: Record<string, unknown>;
    try { fields = own(options, ['database', 'supabaseUrl', 'publishableKey', 'providerBindingSecret', 'accountBindingSecret', 'contextSecret',
      'reservationSecret', 'configurationHash', 'audience', 'scope', 'protocol', 'cipher', 'accountControls', 'operations', 'onCustodyUnresolved', 'fetchImpl', 'clock']); }
    catch { throw new TypeError('Fixed private Apple HTTP dependencies are required.'); }
    let origin: URL; try { origin = new URL(String(fields.supabaseUrl)); } catch { throw new TypeError('Fixed private Apple HTTP dependencies are required.'); }
    const secrets = ['providerBindingSecret', 'accountBindingSecret', 'contextSecret', 'reservationSecret'].map(key => fields[key]);
    if (!(fields.database instanceof AppleBoundedDatabase) || !(fields.protocol instanceof AppleProtocolClient) || !(fields.cipher instanceof AppleGrantCipher)
      || origin.protocol !== 'https:' || origin.origin !== fields.supabaseUrl || !publicKey(fields.publishableKey)
      || !providerHash(fields.configurationHash) || fields.protocol.clientId !== fields.audience || fields.scope !== fields.audience
      || secrets.some(value => typeof value !== 'string' || Buffer.byteLength(value) < 32 || Buffer.byteLength(value) > 1024) || new Set(secrets).size !== secrets.length
      || typeof fields.onCustodyUnresolved !== 'function' || fields.fetchImpl !== undefined && typeof fields.fetchImpl !== 'function' || fields.clock !== undefined && typeof fields.clock !== 'function')
      throw new TypeError('Fixed private Apple HTTP dependencies are required.');
    assertAppleResponseCustodyControls(fields.accountControls as AccountControls, fields.cipher as AppleGrantCipher, fields.reservationSecret as string);
    this.#options = Object.freeze({ ...fields }) as unknown as Readonly<NativeAppleHttpOptions>;
    if (this.#options.operations !== undefined) this.assertOperations(this.#options.operations);
  }
  assertComposition(controls: AccountControls, configurationHash: string): void {
    if (controls !== this.#options.accountControls || configurationHash !== this.#options.configurationHash) throw new TypeError('Apple transport must share the exact account controls and common configuration.');
    assertAppleResponseCustodyControls(controls, this.#options.cipher, this.#options.reservationSecret);
  }
  assertOperations(expected?: AppleOperations): void {
    const operations = this.#options.operations;
    if (!operations || expected !== undefined && expected !== operations) throw new TypeError('Apple activation requires the exact bounded operations binding.');
    assertAppleOperations(operations, this.#options);
  }
  private now() { const value = this.#options.clock?.() ?? new Date(); if (!(value instanceof Date)) throw invalid(); nativeProviderTimestamp(value.getTime()); return value; }
  private common(budget: AppleBudget) { return new ProviderSessionStore(this.#options.database.forBudget(budget), { bindingSecret: this.#options.providerBindingSecret, clock: () => this.now() }); }
  private custody(budget: AppleBudget) { return new AppleGrantStore(this.#options.database.forBudget(budget), { cipher: this.#options.cipher, reservationSecret: this.#options.reservationSecret, responseCustody: true, clock: () => this.now() }); }
  private async identity(input: Input, budget: AppleBudget, apple = false, required = false): Promise<PrivateIdentity | undefined> {
    if (input.accessToken === undefined) { if (required || input.accountAssertion !== undefined) throw authInvalid(); return undefined; }
    if (typeof input.accessToken !== 'string' || !input.accessToken || input.accessToken.length > 4096) throw authInvalid();
    const verifier = createNativeIdentityVerifier({ supabaseUrl: this.#options.supabaseUrl, publishableKey: this.#options.publishableKey, bindingSecret: this.#options.accountBindingSecret,
      accountControls: new PostgresAccountControls(this.#options.database.forBudget(budget)), fetchImpl: this.#options.fetchImpl });
    const verified = apple ? await verifier.verifyApple(input.accessToken, this.now(), budget.child(4000)) : await verifier.verifyWithinBudget(input.accessToken, this.now(), budget.child(4000));
    if (input.accountAssertion !== undefined) requireNativeAccount(verified, input.accountAssertion);
    const result = tokenSession(verified, input.accessToken);
    if (!apple) return result;
    const witness = verifiedNativeAppleIdentity(verified);
    if (witness.userId !== result.userId || witness.sessionId !== result.sessionId || witness.accessExpiresAt !== result.accessExpiresAt) throw authInvalid();
    return Object.freeze({ ...result, apple: witness });
  }
  private async context(input: Input, budget: AppleBudget) {
    if (!input.installation || typeof input.bindingFor !== 'function') throw missing();
    const db = this.#options.database.forBudget(budget), session = await raw(db).findSession(input.installation.token, this.now());
    if (!session || session.expiresAt !== input.installation.expiresAt) throw missing();
    const found = await new CommunityStore(privateBrowserCommunityDatabase(db)).playerForSession(session.id);
    if (!found || found.mergedInto || !providerUuid(found.id) || found.accountId !== null && (!found.accountId.startsWith('supabase:') || !providerUuid(found.accountId.slice(9)))) throw changed();
    const player = Object.freeze({ ...found }), expiresAt = Date.parse(session.expiresAt), assertion = input.playerAssertion, bindingFor = input.bindingFor;
    const assertPlayer = () => { const expected = bindingFor(player); if (typeof assertion !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(assertion) || typeof expected !== 'string' || expected.length !== 43 || !timingSafeEqual(Buffer.from(assertion), Buffer.from(expected))) throw changed(); };
    assertPlayer();
    const contextHash = createHmac('sha256', this.#options.contextSecret).update('ghost-signal:mobile:v1:provider-context\0')
      .update(JSON.stringify([session.id, player.id, player.accountId === null ? 'guest' : 'member', player.accountId, 'apple', this.#options.configurationHash])).digest('hex');
    const deadlines = (identity?: PrivateIdentity) => () => { budget.assert(); const now = this.now().getTime(); if (expiresAt <= now) throw missing(); if (identity && identity.accessExpiresAt <= now) throw authInvalid(); return undefined; };
    const guard = (identity?: PrivateIdentity): ProviderIdentityGuard => async tx => {
      deadlines(identity)();
      if (identity && player.accountId !== null && player.accountId !== identity.identity.id) throw changed();
      const userId = identity?.userId ?? player.accountId?.slice(9);
      if (userId) { await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['gs-account:supabase:' + userId]); const facts = await readProviderAccountAuthority(tx, userId, identity?.sessionId);
        if (!facts?.accountActive || !facts.confirmed || identity && !facts.live) throw authInvalid(); }
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['gs-player:' + player.id]);
      const rows = await tx.query('SELECT expires_at FROM ghost_signal_sessions WHERE id=$1 FOR UPDATE', [session.id]);
      const expiry = rows[0]?.expires_at instanceof Date ? rows[0].expires_at.getTime() : Date.parse(String(rows[0]?.expires_at));
      if (rows.length !== 1 || expiry !== expiresAt) throw missing();
      const mappings = await tx.query('SELECT player_id FROM ghost_signal_player_sessions WHERE session_id=$1 FOR UPDATE', [session.id]);
      if (mappings.length !== 1 || mappings[0].player_id !== player.id) throw changed();
      const current = await new CommunityStore(privateBrowserCommunityDatabase(tx)).playerForSession(session.id);
      if (!current || current.id !== player.id || current.accountId !== player.accountId || current.mergedInto) throw changed(); assertPlayer();
      if (identity) { const f = await readProviderSessionFacts(tx, identity.userId, identity.sessionId); if (!f?.live || !f.confirmed || f.methods.some(method => ['recovery', 'otp', 'magiclink'].includes(method))) throw authInvalid(); }
      deadlines(identity)();
    };
    await db.withTransaction(guard());
    return { contextHash, guard, deadlines, player, session: Object.freeze({ ...session }) };
  }
  private retain(retained: RetainedAppleResponse, budget: AppleBudget, lease?: AppleCustodyLease) {
    if (this.#options.operations && lease) this.#options.operations.retain(lease, retained);
    // A pure capture may still hold known material when the budget has elapsed.
    // It must not start I/O or background work, extend time or claim persistence.
    try { const result: unknown = this.#options.onCustodyUnresolved(retained, budget); if (result !== undefined) {
      if (result && (typeof result === 'object' || typeof result === 'function')) void Promise.resolve(result).catch(() => {});
      throw new Error('Private Apple custody capture must be synchronous.');
    } }
    catch { /* Never expose/log the private handle, handler body or cause. */ }
  }
  private finishResult(verified: boolean, budget: AppleBudget) {
    if (!verified) return uncertain();
    try { budget.assert(); return Object.freeze({ status: 'verified' as const }); }
    catch { return uncertain(); } // A late COMMIT ACK is not a fresh time budget.
  }
  async dispatch(source: Input, budget: AppleBudget): Promise<unknown> {
    if (!(budget instanceof AppleBudget)) throw invalid(); budget.assert();
    const request = capturedRequest(source.request); if (request.provider !== 'apple') throw invalid();
    const input = Object.freeze({ ...source, request, installation: source.installation && Object.freeze({ ...source.installation }), rate: Object.freeze({ ...source.rate }) });
    const rate = input.rate;
    if (typeof rate.secret !== 'string' || Buffer.byteLength(rate.secret) < 32 || typeof rate.ip !== 'string' || !rate.ip) throw new TypeError('Canonical native request limits are required.');
    try {
      const db = this.#options.database.forBudget(budget), key = createHmac('sha256', rate.secret).update('native:requests:' + rate.ip).digest('hex');
      if (!await raw(db).consumeRateLimit(key, 180, 60, this.now())) throw new ApiError(429, 'RATE_LIMITED', 'Too many requests. Try again later.');
      const ctx = await this.context(input, budget), common = this.common(budget);
      if (request.operation === 'start') {
        const identity = await this.identity(input, budget), issued = await common.issue({ contextHash: ctx.contextHash, provider: 'apple', audience: this.#options.audience, configurationHash: this.#options.configurationHash, kind: 'native_nonce' }, ctx.guard(identity));
        return nativeProviderStartResponse(issued.ticket, issued.nonce!, nativeProviderTimestamp(Date.parse(issued.commitExpiresAt) - PROVIDER_INTENT_MS), issued.commitExpiresAt);
      }
      const expected = { contextHash: ctx.contextHash, provider: 'apple' as const, audience: this.#options.audience, configurationHash: this.#options.configurationHash, kind: 'native_nonce' as const, challengeHash: providerChallengeHash(request.body.nonce) };
      if (request.operation !== 'finish') {
        const identity = await this.identity(input, budget), guard = ctx.guard(identity);
        if (request.operation === 'cancel') return await common.cancelBeforeSend(request.body.intent, expected, guard, identity);
        const status = await common.nativeStatus(request.body.intent, expected, guard, identity);
        if (status.status === 'mismatch') throw changed();
        if (status.status === 'pending') return nativeProviderPendingResponse(nativeProviderTimestamp(status.serverTime), nativeProviderTimestamp(status.commitExpiresAt));
        if (status.status === 'verified') { budget.assert(); return { status: 'verified' }; }
        if (status.status === 'uncertain') return { status: 'uncertain', action: 'sign-in-again' };
        if (status.status === 'cancelled') return { status: 'cancelled', scope: 'proof-intent', action: 'start-again' };
        return { status: 'expired', action: 'start-again' };
      }
      const inspection = await common.inspect(request.body.intent, expected, ctx.guard());
      if (inspection.phase === 'cancelled') throw invalid();
      if (['completed', 'may_have_sent', 'uncertain'].includes(inspection.phase)) {
        // Resolve the ORIGINAL exact session/evidence; these phases can never
        // authorize another Apple code POST or promotion from a new response.
        const identity = await this.identity(input, budget, false, true);
        const status = await common.nativeStatus(request.body.intent, expected, ctx.guard(identity), identity);
        return this.finishResult(status.status === 'verified', budget);
      }
      const operations = this.#options.operations;
      let lease: AppleCustodyLease | undefined;
      if (operations) {
        const health = await operations.health(budget.child(2000, 4000)); if (!health.ready) throw new ApiError(503,'APPLE_OPERATIONS_UNAVAILABLE','Apple sign-in recovery is temporarily unavailable. Please try again later.');
        lease = operations.acquire(budget);
      }
      try {
      const primary = budget.child(18000, 4000), first = (await this.identity(input, primary, true, true))!, apple = first.apple!;
      const captured: AppleResponseCapture = Object.freeze({ intent: request.body.intent, contextHash: ctx.contextHash, configurationHash: this.#options.configurationHash,
        challengeHash: expected.challengeHash, userId: first.userId, sessionId: first.sessionId, identityId: apple.identityId,
        identityTokenHash: appleResponseEvidenceHash(request.body.identityToken), authorizationCodeHash: appleResponseEvidenceHash(request.body.authorizationCode), nonceHash: appleResponseEvidenceHash(request.body.nonce) });
      const owner: AppleCaptureOwner = Object.freeze({ accountId: first.identity.id, playerId: ctx.player.id, installationHash: ctx.session.id, subject: apple.subject, clientId: this.#options.audience });
      const bound = { userId: first.userId, sessionId: first.sessionId, identityId: apple.identityId, subject: apple.subject, provider: 'apple' as const, audience: this.#options.audience, configurationHash: this.#options.configurationHash, scope: this.#options.scope };
      const guard = ctx.guard(first), custody = this.custody(primary), exchangeBudget = primary.child(8000, 2000);
      const prepared = await this.#options.protocol.prepareAuthorizationCode({ authorizationCode: request.body.authorizationCode, identityToken: request.body.identityToken, rawNonce: request.body.nonce, subject: apple.subject }, exchangeBudget);
      await this.common(primary).bind(request.body.intent, ctx.contextHash, bound, guard, 'native_nonce');
      const reservation = await custody.reserve(owner, custody.responseOperationId(owner, captured), guard);
      if (reservation.phase !== 'reserved') return uncertain();
      if (!(await this.common(primary).markMayHaveSent(request.body.intent, ctx.contextHash, bound, guard)).exchangeAllowed) return uncertain();
      if (!(await custody.markMayHaveSent(reservation.ticket, owner, guard)).exchangeAllowed) return uncertain();
      let candidate: string | undefined, envelope: EncryptedAppleGrant | undefined, retained: RetainedAppleResponse | undefined, attachmentAttempted = false;
      try {
        const received = await this.#options.protocol.exchangePreparedCode(prepared, { budget: exchangeBudget,
          onRefreshToken: value => { candidate = value; envelope ??= this.#options.cipher.seal({ accountId: owner.accountId, subject: owner.subject, clientId: owner.clientId }, value); },
          persistRefreshToken: async () => {
            const result = await custody.stageUnverifiedResponse(reservation.ticket, owner, captured, envelope!);
            if (result.status === 'persistence-uncertain') retained = result.retained;
            if (result.status !== 'staged') throw new Error('Private Apple custody is unresolved.');
          } });
        const final = (await this.identity(input, primary, true, true))!;
        if (final.userId !== first.userId || final.sessionId !== first.sessionId || final.apple!.identityId !== apple.identityId || final.apple!.subject !== apple.subject) throw changed();
        attachmentAttempted = true;
        const attached = await custody.attachStagedResponse(reservation.ticket, owner, captured, envelope!, received, ctx.guard(final), ctx.deadlines(final));
        if (attached.status === 'persistence-uncertain') retained = attached.retained;
        if (attached.status !== 'attached') throw new Error('Private Apple custody is unresolved.');
        const response = readVerifiedAppleExchange(received), mint = createProviderSessionProofVerifier(async () => ({ ...bound,
          challengeHash: expected.challengeHash, evidenceHash: createHash('sha256').update(JSON.stringify(['ghost-signal:apple:v1:session-evidence', captured.intent, captured.identityTokenHash, captured.authorizationCodeHash, captured.nonceHash, envelope!.grantId, response.refreshTokenHash])).digest('hex'), issuedAt: response.issuedAt * 1000 }));
        const proof = await mint(undefined);
        try { await this.common(primary).complete(request.body.intent, ctx.contextHash, proof, ctx.guard(final)); }
        catch { budget.assert(); await this.common(budget).complete(request.body.intent, ctx.contextHash, proof, ctx.guard(final)); }
        const status = await this.common(budget).nativeStatus(request.body.intent, expected, ctx.guard(final), final);
        return this.finishResult(status.status === 'verified', budget);
      } catch {
        if (envelope) {
          let recovery: AppleResponseCustodyResult | undefined;
          try { recovery = await this.custody(budget).compensateStagedResponse(reservation.ticket, owner, captured, envelope); } catch { /* Preserve held material below. */ }
          if (recovery?.status === 'persistence-uncertain') retained = recovery.retained;
          // A known/lost-ACK ATTACH may have committed: never revoke that valid
          // attached grant merely because later common completion was unknown.
          if (recovery?.status === 'attached' || recovery?.status === 'compensated') retained = undefined;
          if (retained && candidate && !attachmentAttempted) {
            try { budget.assert(1000); await this.#options.protocol.revokeRefreshToken(candidate, budget.child(3000)); retained = undefined; }
            catch { /* No durable ACK or confirmed revocation: private custody only. */ }
          }
          if (retained) this.retain(retained, budget, lease);
        }
        try { await this.common(budget).markUncertain(request.body.intent, ctx.contextHash); } catch { /* One-send markers remain, never resend. */ }
        try { await this.custody(budget).markUncertain(reservation.ticket, owner); } catch { /* Same immutable operation. */ }
        return uncertain();
      }
      } finally { if (operations && lease) operations.finish(lease); }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof ProviderOperationInvalid) throw invalid();
      if (request.operation === 'finish') return uncertain();
      throw new ApiError(503, 'AUTH_UNAVAILABLE', 'The provider request could not be confirmed. Please retry later.');
    }
  }
}
