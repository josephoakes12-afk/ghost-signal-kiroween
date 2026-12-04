// Private inactive storage only. Network calls, provider configuration and Auth
// authority never live here; a trusted canonical transaction guard supplies them.
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { AppleGrantCipher, type AppleGrantOwner, type EncryptedAppleGrant } from './apple-grants.js';
import type { AccountTransactionGuard } from './account-controls.js';
import type { PostgresDatabase, PostgresQuery } from './postgres-database.js';
import { appleResponseCaptureHash, captureAppleResponse, appleResponseEvidenceHash, type AppleResponseCapture } from './apple-response-capture.js';
import { readVerifiedAppleExchange, type AppleRefreshGrant } from './apple-protocol.js';
import { readProviderAccountAuthority } from './provider-session-policy.js';

export const APPLE_OPERATION_RETENTION_MS = 24 * 3600_000;
export const APPLE_SEND_WINDOW_MS = 5 * 60_000;
export const APPLE_REVOCATION_RETENTION_MS = 7 * 86400_000;
export const APPLE_REVOCATION_LEASE_MS = 60_000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
type Database = Pick<PostgresDatabase, 'query' | 'withTransaction'>;
/** Trusted captured fields from the SAME verified NativeOwner as the guard.
 * Neither this value nor an encrypted grant may be supplied by an HTTP client. */
export interface AppleCaptureOwner extends AppleGrantOwner { playerId: string; installationHash: string }
export type AppleOperationPhase = 'reserved' | 'may_have_sent' | 'response_staged' | 'attached' | 'compensated' | 'uncertain' | 'abandoned';
export interface AppleReservation { ticket: string; phase: AppleOperationPhase; sendExpiresAt: string; expiresAt: string }
export type AppleGrantCaptureResult = { status: 'attached' | 'compensated' }
  | { status: 'persistence-uncertain'; retainedGrant: EncryptedAppleGrant };
export interface AppleRevocationLease { grant: EncryptedAppleGrant; leaseId: string; expiresAt: string; leaseUntil: string; attempts: number }
/** Private held material. Serializes to {}, never a crash-safe recovery store. */
export interface RetainedAppleResponse { readonly kind?: never }
export type AppleResponseCustodyResult = { status: 'staged' | 'attached' | 'compensated' | 'expired' }
  | { status: 'persistence-uncertain'; retained: RetainedAppleResponse };
const retainedResponses = new WeakMap<object, { ticket: string; owner: AppleCaptureOwner; capture: AppleResponseCapture; grant: EncryptedAppleGrant; expiresAt: number }>();
/** Private metadata only; this is neither identity nor a revocation proof. */
export function retainedAppleResponseDeadline(retained: RetainedAppleResponse): number {
  const held = retained && retainedResponses.get(retained); if (!held) throw invalid(); return held.expiresAt;
}
export const APPLE_RESPONSE_RECOVERY_DELAY_MS = 60_000; // Greater than the maximum 23s dispatch.
const invalid = () => new Error('Invalid private Apple grant operation.');
const time = (value: unknown): number => value instanceof Date ? value.getTime() : Date.parse(String(value));
function clockDate(clock: () => Date): Date {
  const value = clock(); if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw invalid(); return value;
}
function own(value: unknown, names: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== names.sort().join(',')) throw invalid();
  const result: Record<string, unknown> = Object.create(null);
  for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!Object.hasOwn(d, 'value') || !names.includes(key)) throw invalid(); result[key] = d.value;
  }
  return result;
}
function owner(value: AppleCaptureOwner): AppleCaptureOwner {
  const v = own(value, ['accountId', 'subject', 'clientId', 'playerId', 'installationHash']);
  if (typeof v.accountId !== 'string' || !v.accountId.startsWith('supabase:') || !UUID.test(v.accountId.slice(9))
    || typeof v.subject !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(v.subject) || typeof v.clientId !== 'string' || v.clientId.length > 255
    || !/^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*){2,}$/.test(v.clientId)
    || typeof v.playerId !== 'string' || !UUID.test(v.playerId) || typeof v.installationHash !== 'string' || !HASH.test(v.installationHash)) throw invalid();
  return v as unknown as AppleCaptureOwner;
}
function envelope(row: Record<string, unknown>): EncryptedAppleGrant {
  return Object.freeze({ version: 1, grantId: String(row.grant_id), clientId: String(row.client_id), ownerBinding: String(row.owner_binding), ciphertext: String(row.ciphertext) });
}
const sameGrant = (row: Record<string, unknown>, value: EncryptedAppleGrant) => row.grant_id === value.grantId && row.client_id === value.clientId
  && row.owner_binding === value.ownerBinding && row.ciphertext === value.ciphertext;
const grantColumns = 'grant_id,client_id,owner_binding,ciphertext';

export class AppleGrantStore {
  readonly #key: Buffer;
  readonly #cipher: AppleGrantCipher;
  readonly #database: Database;
  readonly #clock: () => Date;
  readonly #responses: boolean;
  constructor(database: Database, options: { reservationSecret: string; cipher: AppleGrantCipher; clock?: () => Date; responseCustody?: boolean }) {
    const responseOption = Object.getOwnPropertyDescriptor(options, 'responseCustody');
    if (!database || typeof database.withTransaction !== 'function' || typeof database.query !== 'function'
      || typeof options.reservationSecret !== 'string' || Buffer.byteLength(options.reservationSecret) < 32 || Buffer.byteLength(options.reservationSecret) > 4096
      || !(options.cipher instanceof AppleGrantCipher) || responseOption && (!Object.hasOwn(responseOption, 'value')
        || responseOption.value !== undefined && typeof responseOption.value !== 'boolean')) throw new TypeError('Private Apple storage requires transactional storage and dedicated strong keys.');
    this.#key = createHash('sha256').update('ghost-signal:apple:v1:reservation\0').update(options.reservationSecret).digest();
    this.#cipher = options.cipher; this.#database = database; this.#clock = options.clock ?? (() => new Date());
    this.#responses = responseOption?.value === true;
  }
  /** Pure compatibility assertion for the actual deletion decorator. No DB,
   * key export, runtime readiness inference or per-budget adapter identity. */
  assertResponseCustodyConfiguration(cipher: AppleGrantCipher, reservationSecret: string): void {
    if (!this.#responses || cipher !== this.#cipher || typeof reservationSecret !== 'string'
      || Buffer.byteLength(reservationSecret) < 32 || Buffer.byteLength(reservationSecret) > 4096) throw invalid();
    const expected = createHash('sha256').update('ghost-signal:apple:v1:reservation\0').update(reservationSecret).digest();
    if (!timingSafeEqual(expected, this.#key)) throw invalid();
  }
  private hmac(scope: string, captured: AppleCaptureOwner, parts: unknown[]): Buffer {
    return createHmac('sha256', this.#key).update('ghost-signal:apple:v1:' + scope + '\0')
      .update(JSON.stringify([captured.accountId, captured.playerId, captured.installationHash, captured.subject, captured.clientId, ...parts])).digest();
  }
  private opHash(captured: AppleCaptureOwner, operationId: string): string { return this.hmac('operation', captured, [operationId]).toString('hex'); }
  private binding(captured: AppleCaptureOwner, operationHash: string): string { return this.hmac('binding', captured, [operationHash]).toString('hex'); }
  private ticket(captured: AppleCaptureOwner, operationId: string, created: number): string {
    const prefix = `agr1.${created.toString(36)}.${operationId}`;
    return prefix + '.' + this.hmac('ticket', captured, [prefix]).toString('base64url');
  }
  private parse(ticket: string, captured: AppleCaptureOwner): { hash: string; created: number; binding: string } {
    if (typeof ticket !== 'string' || ticket.length > 120) throw invalid();
    const match = /^agr1\.([a-z0-9]{1,10})\.([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/.exec(ticket);
    if (!match || !UUID.test(match[2])) throw invalid();
    const created = Number.parseInt(match[1], 36), signature = Buffer.from(match[3], 'base64url');
    if (!Number.isSafeInteger(created) || created <= 0 || created.toString(36) !== match[1] || signature.length !== 32
      || signature.toString('base64url') !== match[3] || !timingSafeEqual(signature, this.hmac('ticket', captured, [ticket.slice(0, ticket.lastIndexOf('.'))]))) throw invalid();
    const hash = this.opHash(captured, match[2]); return { hash, created, binding: this.binding(captured, hash) };
  }
  private assertRow(row: Record<string, unknown> | undefined, parsed: { created: number; binding: string }): void {
    if (!row || row.owner_binding !== parsed.binding || time(row.created_at) !== parsed.created
      || time(row.expires_at) !== parsed.created + APPLE_OPERATION_RETENTION_MS) throw invalid();
  }
  private captureGrant(value: EncryptedAppleGrant, captured: AppleCaptureOwner): EncryptedAppleGrant {
    const v = own(value, ['version', 'grantId', 'clientId', 'ownerBinding', 'ciphertext']) as unknown as EncryptedAppleGrant;
    try { this.#cipher.openForOwner(v, { accountId: captured.accountId, subject: captured.subject, clientId: captured.clientId }); }
    catch { throw invalid(); }
    return Object.freeze(v);
  }
  async reserve(value: AppleCaptureOwner, operationId: string, guard: AccountTransactionGuard): Promise<AppleReservation> {
    const captured = owner(value); if (!UUID.test(operationId) || typeof guard !== 'function') throw invalid();
    const hash = this.opHash(captured, operationId), binding = this.binding(captured, hash);
    return this.#database.withTransaction(async tx => {
      await guard(tx); const now = clockDate(this.#clock);
      await tx.query(`INSERT INTO ghost_signal.apple_grant_operations(operation_hash,owner_binding,account_id,phase,created_at,expires_at)
        VALUES($1,$2,$3,'reserved',$4::timestamptz,$5::timestamptz) ON CONFLICT(operation_hash) DO NOTHING`,
      [hash, binding, captured.accountId, now.toISOString(), new Date(now.getTime() + APPLE_OPERATION_RETENTION_MS).toISOString()]);
      const row = (await tx.query('SELECT * FROM ghost_signal.apple_grant_operations WHERE operation_hash=$1 FOR UPDATE', [hash]))[0];
      // Reentrant locks on the SAME captured owner; a fresh READ COMMITTED
      // statement must observe Auth logout during the operation-row wait.
      await guard(tx);
      const fresh = clockDate(this.#clock);
      if (!row || row.owner_binding !== binding || row.account_id !== captured.accountId || time(row.expires_at) <= fresh.getTime()) throw invalid();
      return { ticket: this.ticket(captured, operationId, time(row.created_at)), phase: row.phase as AppleOperationPhase,
        sendExpiresAt: new Date(time(row.created_at) + APPLE_SEND_WINDOW_MS).toISOString(), expiresAt: new Date(time(row.expires_at)).toISOString() };
    }, { isolation: 'read committed' });
  }
  /** A committed may-have-sent marker is never permission to submit again. */
  async markMayHaveSent(ticket: string, value: AppleCaptureOwner, guard: AccountTransactionGuard): Promise<{ exchangeAllowed: boolean; phase: AppleOperationPhase }> {
    const captured = owner(value), parsed = this.parse(ticket, captured); if (typeof guard !== 'function') throw invalid();
    return this.#database.withTransaction(async tx => {
      await guard(tx);
      const row = (await tx.query('SELECT * FROM ghost_signal.apple_grant_operations WHERE operation_hash=$1 FOR UPDATE', [parsed.hash]))[0];
      await guard(tx);
      this.assertRow(row, parsed); const now = clockDate(this.#clock);
      if (row.account_id !== captured.accountId || now.getTime() < parsed.created || now.getTime() >= parsed.created + APPLE_SEND_WINDOW_MS) throw invalid();
      if (row.phase !== 'reserved') return { exchangeAllowed: false, phase: row.phase as AppleOperationPhase };
      await tx.query("UPDATE ghost_signal.apple_grant_operations SET phase='may_have_sent',sent_at=$2::timestamptz WHERE operation_hash=$1", [parsed.hash, now.toISOString()]);
      return { exchangeAllowed: true, phase: 'may_have_sent' };
    }, { isolation: 'read committed' });
  }
  /** Call after an uncertain external exchange; this method can never authorize a resend. */
  async markUncertain(ticket: string, value: AppleCaptureOwner): Promise<void> {
    const parsed = this.parse(ticket, owner(value));
    await this.#database.withTransaction(async tx => {
      const row = (await tx.query('SELECT * FROM ghost_signal.apple_grant_operations WHERE operation_hash=$1 FOR UPDATE', [parsed.hash]))[0];
      if (!row) return; this.assertRow(row, parsed);
      if (row.phase === 'may_have_sent') await tx.query("UPDATE ghost_signal.apple_grant_operations SET phase='uncertain',settled_at=$2::timestamptz WHERE operation_hash=$1", [parsed.hash, clockDate(this.#clock).toISOString()]);
    }, { isolation: 'read committed' });
  }
  private async enqueue(tx: PostgresQuery, grant: EncryptedAppleGrant, now: Date, expires: Date): Promise<void> {
    if (expires.getTime() <= now.getTime()) throw invalid();
    await tx.query(`INSERT INTO ghost_signal.apple_revocation_jobs(${grantColumns},created_at,expires_at,next_attempt_at)
      VALUES($1,$2,$3,$4,$5::timestamptz,$6::timestamptz,$5::timestamptz) ON CONFLICT(grant_id) DO NOTHING`,
    [grant.grantId, grant.clientId, grant.ownerBinding, grant.ciphertext, now.toISOString(), expires.toISOString()]);
    const existing = (await tx.query(`SELECT ${grantColumns} FROM ghost_signal.apple_revocation_jobs WHERE grant_id=$1`, [grant.grantId]))[0];
    if (!existing || !sameGrant(existing, grant)) throw invalid();
  }
  /** Known encrypted material survives failed ownership/erasure/acknowledgement paths. */
  async captureKnownGrant(ticket: string, value: AppleCaptureOwner, record: EncryptedAppleGrant, guard: AccountTransactionGuard): Promise<AppleGrantCaptureResult> {
    const captured = owner(value), parsed = this.parse(ticket, captured), grant = this.captureGrant(record, captured);
    if (typeof guard !== 'function') throw invalid();
    try {
      const attached = await this.#database.withTransaction(async tx => {
        await guard(tx);
        const row = (await tx.query('SELECT * FROM ghost_signal.apple_grant_operations WHERE operation_hash=$1 FOR UPDATE', [parsed.hash]))[0];
        await guard(tx);
        this.assertRow(row, parsed); const now = clockDate(this.#clock);
        if (row.phase === 'attached' && row.account_id === captured.accountId) {
          const existing = (await tx.query(`SELECT ${grantColumns} FROM ghost_signal.apple_refresh_grants WHERE operation_hash=$1`, [parsed.hash]))[0];
          return existing && sameGrant(existing, grant) ? true : false;
        }
        if (row.phase !== 'may_have_sent' || row.account_id !== captured.accountId || time(row.expires_at) <= now.getTime() || now.getTime() < parsed.created) return false;
        await tx.query(`INSERT INTO ghost_signal.apple_refresh_grants(${grantColumns},operation_hash,account_id,created_at)
          VALUES($1,$2,$3,$4,$5,$6,$7::timestamptz)`, [grant.grantId, grant.clientId, grant.ownerBinding, grant.ciphertext, parsed.hash, captured.accountId, now.toISOString()]);
        await tx.query("UPDATE ghost_signal.apple_grant_operations SET phase='attached',grant_id=$2,settled_at=$3::timestamptz WHERE operation_hash=$1", [parsed.hash, grant.grantId, now.toISOString()]);
        return true;
      }, { isolation: 'read committed' });
      if (attached) return { status: 'attached' };
    } catch { /* Reconcile a possibly committed attach before compensation. */ }
    return this.compensate(parsed, grant, true);
  }
  /** Trusted invalid-response/failed-capture compensation, NEVER an attach path. */
  async compensateKnownGrant(ticket: string, value: AppleCaptureOwner, record: EncryptedAppleGrant): Promise<AppleGrantCaptureResult> {
    const captured = owner(value), parsed = this.parse(ticket, captured), grant = this.captureGrant(record, captured);
    return this.compensate(parsed, grant, false);
  }
  private async compensate(parsed: { hash: string; created: number; binding: string }, grant: EncryptedAppleGrant, reconcileAttach: boolean): Promise<AppleGrantCaptureResult> {
    try {
      return await this.#database.withTransaction(async tx => {
        const row = (await tx.query('SELECT * FROM ghost_signal.apple_grant_operations WHERE operation_hash=$1 FOR UPDATE', [parsed.hash]))[0];
        if (row) this.assertRow(row, parsed);
        // A lost COMMIT acknowledgement must not revoke a successfully attached grant.
        const attached = (await tx.query(`SELECT ${grantColumns} FROM ghost_signal.apple_refresh_grants WHERE operation_hash=$1`, [parsed.hash]))[0];
        if (attached && sameGrant(attached, grant)) return reconcileAttach ? { status: 'attached' as const } : { status: 'persistence-uncertain' as const, retainedGrant: grant };
        const now = clockDate(this.#clock), deadline = new Date(parsed.created + APPLE_REVOCATION_RETENTION_MS);
        if (row?.phase === 'compensated' && row.grant_id === grant.grantId && now.getTime() < deadline.getTime()) return { status: 'compensated' as const };
        // Account/session/operation may be gone: this authenticated server-held
        // encrypted record still goes into an ownerless job, without resurrection.
        await this.enqueue(tx, grant, now, deadline);
        if (row && row.phase !== 'attached' && row.phase !== 'compensated') await tx.query(
          "UPDATE ghost_signal.apple_grant_operations SET phase='compensated',grant_id=$2,settled_at=$3::timestamptz WHERE operation_hash=$1", [parsed.hash, grant.grantId, now.toISOString()]);
        return { status: 'compensated' as const };
      }, { isolation: 'read committed' });
    } catch { return { status: 'persistence-uncertain', retainedGrant: grant }; }
  }
  /** Server-derived reservation UUID. A different common pregrant, Auth session,
   * identity generation or original response evidence cannot select this op. */
  responseOperationId(value: AppleCaptureOwner, capture: AppleResponseCapture): string {
    if (!this.#responses) throw invalid();
    const hash = appleResponseCaptureHash(this.#key, owner(value), capture);
    const id = createHmac('sha256', this.#key).update('response-operation-v1\0').update(hash).digest('hex').slice(0, 32);
    return [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20)].join('-');
  }
  private responseInput(ticket: string, value: AppleCaptureOwner, capture: AppleResponseCapture, record: EncryptedAppleGrant) {
    if (!this.#responses) throw invalid();
    const captured = owner(value), correlated = captureAppleResponse(capture, captured), parsed = this.parse(ticket, captured);
    if (parsed.hash !== this.opHash(captured, this.responseOperationId(captured, correlated))) throw invalid();
    return { captured, correlated, parsed, grant: this.captureGrant(record, captured), captureHash: appleResponseCaptureHash(this.#key, captured, correlated) };
  }
  private assertResponse(row: Record<string, unknown>, input: ReturnType<AppleGrantStore['responseInput']>) {
    if (row.operation_hash !== input.parsed.hash || row.capture_hash !== input.captureHash || !sameGrant(row, input.grant)
      || time(row.recover_after) !== time(row.staged_at) + APPLE_RESPONSE_RECOVERY_DELAY_MS
      || time(row.expires_at) !== input.parsed.created + APPLE_REVOCATION_RETENTION_MS) throw invalid();
  }
  private retainResponse(ticket: string, input: ReturnType<AppleGrantStore['responseInput']>): AppleResponseCustodyResult {
    const retained = Object.freeze(Object.create(null)) as RetainedAppleResponse;
    retainedResponses.set(retained, { ticket, owner: input.captured, capture: input.correlated, grant: input.grant, expiresAt: input.parsed.created + APPLE_REVOCATION_RETENTION_MS });
    return { status: 'persistence-uncertain', retained };
  }
  /** No authority or network. Used only to resume private custody of the EXACT
   * already-received ciphertext; never re-exchanges an Apple code. */
  async recoverRetainedResponse(retained: RetainedAppleResponse): Promise<AppleResponseCustodyResult> {
    const held = retained && retainedResponses.get(retained);
    if (!held) throw invalid(); // This store rechecks MAC/custody key/capture before SQL.
    return this.stageUnverifiedResponse(held.ticket, held.owner, held.capture, held.grant);
  }
  /** Explicit maintenance may only reconcile/compensate held known material.
   * It cannot stage a new attach window, attest an identity or re-exchange code. */
  async compensateRetainedResponse(retained: RetainedAppleResponse): Promise<AppleResponseCustodyResult> {
    const held = retained && retainedResponses.get(retained); if (!held) throw invalid();
    return this.compensateStagedResponse(held.ticket, held.owner, held.capture, held.grant);
  }
  private async responseRows(tx: PostgresQuery, hash: string) {
    const operation = (await tx.query('SELECT * FROM ghost_signal.apple_grant_operations WHERE operation_hash=$1 FOR UPDATE', [hash]))[0];
    const response = (await tx.query('SELECT * FROM ghost_signal.apple_grant_responses WHERE operation_hash=$1 FOR UPDATE', [hash]))[0];
    const attached = (await tx.query(`SELECT ${grantColumns} FROM ghost_signal.apple_refresh_grants WHERE operation_hash=$1 FOR UPDATE`, [hash]))[0];
    return { operation, response, attached };
  }
  /** Await this durable acknowledgement before validating/attesting a candidate.
   * No current owner is required to preserve known material after owner loss.
   * Lock suffix: operation -> response -> attached grant -> ownerless job. */
  async stageUnverifiedResponse(ticket: string, value: AppleCaptureOwner, capture: AppleResponseCapture, record: EncryptedAppleGrant): Promise<AppleResponseCustodyResult> {
    const input = this.responseInput(ticket, value, capture, record), { parsed, captured, grant, captureHash } = input;
    try {
      return await this.#database.withTransaction(async tx => {
        const { operation, response, attached } = await this.responseRows(tx, parsed.hash);
        if (operation) this.assertRow(operation, parsed);
        if (response) this.assertResponse(response, input);
        if (attached && sameGrant(attached, grant)) return { status: 'attached' as const };
        if (response && operation?.phase === 'response_staged' && operation.account_id === captured.accountId && operation.grant_id === grant.grantId) return { status: 'staged' as const };
        const now = clockDate(this.#clock), expires = new Date(parsed.created + APPLE_REVOCATION_RETENTION_MS);
        if (response || !operation || operation.phase !== 'may_have_sent' || operation.account_id !== captured.accountId
          || time(operation.expires_at) <= now.getTime() || parsed.created > now.getTime()) {
          return this.compensateResponseIn(tx, input, { operation, response, attached }, now);
        }
        if (expires.getTime() <= now.getTime() + APPLE_RESPONSE_RECOVERY_DELAY_MS) return { status: 'expired' as const };
        await tx.query(`INSERT INTO ghost_signal.apple_grant_responses
          (${grantColumns},operation_hash,capture_hash,staged_at,recover_after,expires_at)
          VALUES($1,$2,$3,$4,$5,$6,$7::timestamptz,$8::timestamptz,$9::timestamptz)`,
        [grant.grantId, grant.clientId, grant.ownerBinding, grant.ciphertext, parsed.hash, captureHash, now.toISOString(),
          new Date(now.getTime() + APPLE_RESPONSE_RECOVERY_DELAY_MS).toISOString(), expires.toISOString()]);
        await tx.query("UPDATE ghost_signal.apple_grant_operations SET phase='response_staged',grant_id=$2 WHERE operation_hash=$1", [parsed.hash, grant.grantId]);
        return { status: 'staged' as const };
      }, { isolation: 'read committed' });
    } catch {
      // Re-read, do not blindly repeat INSERT after a possibly committed stage.
      try {
        const reconciled = await this.#database.withTransaction(async tx => {
          const rows = await this.responseRows(tx, parsed.hash);
          if (rows.operation) this.assertRow(rows.operation, parsed);
          if (rows.response) this.assertResponse(rows.response, input);
          if (rows.attached && sameGrant(rows.attached, grant)) return { status: 'attached' as const };
          if (rows.response && rows.operation?.phase === 'response_staged' && rows.operation.grant_id === grant.grantId) return { status: 'staged' as const };
          const job = (await tx.query(`SELECT ${grantColumns} FROM ghost_signal.apple_revocation_jobs WHERE grant_id=$1 FOR UPDATE`, [grant.grantId]))[0];
          if (job && sameGrant(job, grant) || rows.operation?.phase === 'compensated' && rows.operation.grant_id === grant.grantId) return { status: 'compensated' as const };
          return null;
        }, { isolation: 'read committed' });
        if (reconciled) return reconciled;
      } catch { /* Only the opaque, still-private held record can leave here. */ }
      return this.retainResponse(ticket, input);
    }
  }
  private async compensateResponseIn(tx: PostgresQuery, input: ReturnType<AppleGrantStore['responseInput']>, rows: Awaited<ReturnType<AppleGrantStore['responseRows']>>, now: Date): Promise<AppleResponseCustodyResult> {
    const { parsed, grant } = input, { operation, response, attached } = rows;
    if (operation) this.assertRow(operation, parsed);
    if (response) this.assertResponse(response, input);
    if (attached && sameGrant(attached, grant)) {
      if (response) await tx.query('DELETE FROM ghost_signal.apple_grant_responses WHERE grant_id=$1', [grant.grantId]);
      return { status: 'attached' }; // Unknown COMMIT never revokes an exact attached grant.
    }
    const expiry = new Date(parsed.created + APPLE_REVOCATION_RETENTION_MS);
    // A legacy compensation may already have been revoked/expired. Never
    // recreate a second job from an unverified stage left by that old writer.
    const settled = operation?.phase === 'compensated' && operation.grant_id === grant.grantId;
    if (!settled && expiry.getTime() > now.getTime()) await this.enqueue(tx, grant, now, expiry);
    if (response) await tx.query('DELETE FROM ghost_signal.apple_grant_responses WHERE grant_id=$1', [grant.grantId]);
    if (operation && operation.phase !== 'attached' && operation.phase !== 'compensated') await tx.query(
      "UPDATE ghost_signal.apple_grant_operations SET phase='compensated',grant_id=$2,settled_at=$3::timestamptz WHERE operation_hash=$1",
      [parsed.hash, grant.grantId, now.toISOString()]);
    return { status: settled || expiry.getTime() > now.getTime() ? 'compensated' : 'expired' };
  }
  async compensateStagedResponse(ticket: string, value: AppleCaptureOwner, capture: AppleResponseCapture, record: EncryptedAppleGrant): Promise<AppleResponseCustodyResult> {
    const input = this.responseInput(ticket, value, capture, record);
    try {
      return await this.#database.withTransaction(async tx => this.compensateResponseIn(tx, input,
        await this.responseRows(tx, input.parsed.hash), clockDate(this.#clock)), { isolation: 'read committed' });
    } catch { return this.retainResponse(ticket, input); }
  }
  /** Promotion requires the actual opaque protocol result, original evidence,
   * exact current private Auth session/identity, and the captured installation.
   * A durable stage or a cloned result is NEVER provider identity authority. */
  async attachStagedResponse(ticket: string, value: AppleCaptureOwner, capture: AppleResponseCapture, record: EncryptedAppleGrant,
    verified: AppleRefreshGrant, guard: AccountTransactionGuard, assertDeadlines: () => undefined): Promise<AppleResponseCustodyResult> {
    const input = this.responseInput(ticket, value, capture, record), { parsed, captured, correlated, grant } = input;
    if (typeof guard !== 'function' || typeof assertDeadlines !== 'function') throw invalid();
    let pregrantExpiresAt: number | undefined, recoverAfter: number | undefined, materialExpiresAt: number | undefined;
    const validate = (final = false) => {
      const proof = readVerifiedAppleExchange(verified), now = clockDate(this.#clock).getTime();
      if (proof.subject !== captured.subject || proof.clientId !== captured.clientId || proof.identityTokenHash !== correlated.identityTokenHash
        || proof.authorizationCodeHash !== correlated.authorizationCodeHash || proof.nonceHash !== correlated.nonceHash
        || proof.refreshTokenHash !== appleResponseEvidenceHash(this.#cipher.openForOwner(grant, { accountId: captured.accountId, subject: captured.subject, clientId: captured.clientId }))
        || proof.expiresAt * 1000 <= now || proof.issuedAt * 1000 > now || now - proof.issuedAt * 1000 > 300_000
        || final && (pregrantExpiresAt === undefined || pregrantExpiresAt <= now || recoverAfter !== undefined && recoverAfter <= now
          || materialExpiresAt !== undefined && materialExpiresAt <= now)) throw invalid();
      const outcome: unknown = assertDeadlines();
      if (outcome !== undefined) {
        if (outcome && (typeof outcome === 'object' || typeof outcome === 'function')) void Promise.resolve(outcome).catch(() => {});
        throw invalid();
      }
    };
    validate(); // Forged/cloned response cannot enter any transaction.
    const identity = async (tx: PostgresQuery) => {
      const facts = await readProviderAccountAuthority(tx, correlated.userId, correlated.sessionId, 'apple');
      if (!facts?.accountActive || !facts.confirmed || !facts.live || facts.identityId !== correlated.identityId || facts.subject !== captured.subject
        || facts.methods.some(method => ['recovery', 'otp', 'magiclink'].includes(method))) throw invalid();
    };
    const intentHash = createHash('sha256').update('ghost-signal:provider-session:v1:intent\0').update(correlated.intent).digest('hex');
    const pregrant = async (tx: PostgresQuery, lock: boolean) => {
      const row = (await tx.query(`SELECT user_id,session_id,provider,audience,context_hash,configuration_hash,challenge_hash,kind,phase,commit_expires_at
        FROM ghost_signal.provider_auth_intents WHERE intent_hash=$1${lock ? ' FOR UPDATE' : ''}`, [intentHash]))[0];
      if (!row || row.user_id !== correlated.userId || row.session_id !== correlated.sessionId || row.provider !== 'apple' || row.audience !== captured.clientId
        || row.context_hash !== correlated.contextHash || row.configuration_hash !== correlated.configurationHash || row.challenge_hash !== correlated.challengeHash
        || row.kind !== 'native_nonce' || row.phase !== 'may_have_sent'
        || time(row.commit_expires_at) <= clockDate(this.#clock).getTime()) throw invalid();
      pregrantExpiresAt = time(row.commit_expires_at);
    };
    try {
      return await this.#database.withTransaction(async tx => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['gs-account:' + captured.accountId]);
        await identity(tx); await guard(tx); // Canonical account/Auth user before player/install/pregrant/operation.
        await pregrant(tx, true);
        const rows = await this.responseRows(tx, parsed.hash), { operation, response, attached } = rows;
        await guard(tx); await pregrant(tx, false); await identity(tx); validate(true);
        if (operation) this.assertRow(operation, parsed);
        if (response) this.assertResponse(response, input);
        if (attached && sameGrant(attached, grant)) return { status: 'attached' as const };
        const now = clockDate(this.#clock);
        if (!operation || operation.phase !== 'response_staged' || operation.account_id !== captured.accountId || operation.grant_id !== grant.grantId
          || !response || time(response.recover_after) <= now.getTime() || time(response.expires_at) <= now.getTime()) throw invalid();
        recoverAfter = time(response.recover_after); materialExpiresAt = time(response.expires_at);
        await tx.query(`INSERT INTO ghost_signal.apple_refresh_grants(${grantColumns},operation_hash,account_id,created_at)
          VALUES($1,$2,$3,$4,$5,$6,$7::timestamptz)`, [grant.grantId, grant.clientId, grant.ownerBinding, grant.ciphertext, parsed.hash, captured.accountId, now.toISOString()]);
        await tx.query("UPDATE ghost_signal.apple_grant_operations SET phase='attached',settled_at=$2::timestamptz WHERE operation_hash=$1", [parsed.hash, now.toISOString()]);
        await tx.query('DELETE FROM ghost_signal.apple_grant_responses WHERE grant_id=$1', [grant.grantId]);
        await guard(tx); await pregrant(tx, false); await identity(tx); validate(true); // Last awaited read, then pure deadlines only.
        return { status: 'attached' as const };
      }, { isolation: 'read committed' });
    } catch { return this.compensateStagedResponse(ticket, captured, correlated, grant); }
  }
  /** Explicit bounded recovery, never a timer/startup hook. Peek is nonlocking;
   * then operation -> response -> attached -> job. No later canonical locks. */
  async recoverAbandonedResponses(limit = 2): Promise<{ compensated: number; attached: number; expired: number }> {
    if (!this.#responses || !Number.isInteger(limit) || limit < 1 || limit > 1000) throw invalid();
    return this.#database.withTransaction(async tx => {
      const now = clockDate(this.#clock), result = { compensated: 0, attached: 0, expired: 0 };
      const candidates = await tx.query(`SELECT operation_hash FROM ghost_signal.apple_grant_responses
        WHERE recover_after<=$1::timestamptz ORDER BY recover_after,operation_hash LIMIT $2`, [now.toISOString(), limit]);
      for (const candidate of candidates) {
        const hash = String(candidate.operation_hash);
        const op = (await tx.query('SELECT * FROM ghost_signal.apple_grant_operations WHERE operation_hash=$1 FOR UPDATE SKIP LOCKED', [hash]))[0];
        if (!op && (await tx.query('SELECT operation_hash FROM ghost_signal.apple_grant_operations WHERE operation_hash=$1', [hash])).length) continue;
        const row = (await tx.query('SELECT * FROM ghost_signal.apple_grant_responses WHERE operation_hash=$1 FOR UPDATE SKIP LOCKED', [hash]))[0];
        if (!row || time(row.recover_after) > clockDate(this.#clock).getTime()) continue;
        const attached = (await tx.query(`SELECT ${grantColumns} FROM ghost_signal.apple_refresh_grants WHERE operation_hash=$1 FOR UPDATE`, [hash]))[0], grant = envelope(row);
        if (attached && sameGrant(attached, grant)) result.attached++;
        else if (time(row.expires_at) <= clockDate(this.#clock).getTime()) result.expired++;
        else {
          if (!(op?.phase === 'compensated' && op.grant_id === grant.grantId)) await this.enqueue(tx, grant, clockDate(this.#clock), new Date(time(row.expires_at)));
          result.compensated++;
        }
        await tx.query('DELETE FROM ghost_signal.apple_grant_responses WHERE grant_id=$1', [grant.grantId]);
        if (op && op.phase !== 'attached' && op.phase !== 'compensated') await tx.query(
          "UPDATE ghost_signal.apple_grant_operations SET phase='compensated',grant_id=$2,settled_at=$3::timestamptz WHERE operation_hash=$1",
          [hash, grant.grantId, clockDate(this.#clock).toISOString()]);
      }
      return result;
    }, { isolation: 'read committed' });
  }
  /** Existing canonical account/all-owned-player locks MUST already be held.
   * The current AccountControls guard precedes its later linked-session locks;
   * native guards may already hold their captured session. No lock here is
   * followed by another account/player/session acquisition in this module.
   * Compose in the SAME erasure transaction; never call Apple here. */
  async stageAccountDeletion(tx: PostgresQuery, accountId: string): Promise<number> {
    if (typeof accountId !== 'string' || !accountId.startsWith('supabase:') || !UUID.test(accountId.slice(9))) throw invalid();
    // Always lock operations before grants/jobs; capture and compensation use
    // this same suffix of the canonical account -> player -> session order.
    const operations = await tx.query('SELECT operation_hash,phase,grant_id FROM ghost_signal.apple_grant_operations WHERE account_id=$1 ORDER BY operation_hash FOR UPDATE', [accountId]);
    const responses = this.#responses ? await tx.query(`SELECT r.* FROM ghost_signal.apple_grant_responses r
      JOIN ghost_signal.apple_grant_operations o USING(operation_hash) WHERE o.account_id=$1 ORDER BY r.operation_hash FOR UPDATE OF r`, [accountId]) : [];
    const grants = await tx.query(`SELECT ${grantColumns} FROM ghost_signal.apple_refresh_grants WHERE account_id=$1 ORDER BY grant_id FOR UPDATE`, [accountId]);
    const now = clockDate(this.#clock), expires = new Date(now.getTime() + APPLE_REVOCATION_RETENTION_MS);
    for (const row of grants) await this.enqueue(tx, envelope(row), now, expires);
    for (const row of responses) {
      const operation = operations.find(op => op.operation_hash === row.operation_hash), grant = envelope(row);
      if (time(row.expires_at) > now.getTime() && !(operation?.phase === 'compensated' && operation.grant_id === grant.grantId)) {
        await this.enqueue(tx, grant, now, new Date(time(row.expires_at)));
      }
      await tx.query('DELETE FROM ghost_signal.apple_grant_responses WHERE grant_id=$1', [grant.grantId]);
    }
    await tx.query('DELETE FROM ghost_signal.apple_refresh_grants WHERE account_id=$1', [accountId]);
    await tx.query(`UPDATE ghost_signal.apple_grant_operations SET account_id=NULL,
      phase=CASE WHEN phase='reserved' THEN 'abandoned' WHEN phase='may_have_sent' THEN 'uncertain' WHEN phase='attached'${this.#responses ? " OR phase='response_staged'" : ''} THEN 'compensated' ELSE phase END,
      settled_at=COALESCE(settled_at,GREATEST(created_at,$2::timestamptz)) WHERE account_id=$1`, [accountId, now.toISOString()]);
    return grants.length;
  }
  /** Trusted worker: return only bounded ownerless encrypted material, outside SQL before network. */
  async leaseRevocations(limit = 10): Promise<AppleRevocationLease[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw invalid();
    const lease = randomUUID();
    return this.#database.withTransaction(async tx => {
      const now = clockDate(this.#clock);
      const rows = await tx.query(`WITH ready AS (SELECT grant_id FROM ghost_signal.apple_revocation_jobs
        WHERE next_attempt_at<=$1::timestamptz AND expires_at>$1::timestamptz AND attempts<1000
        AND (lease_until IS NULL OR lease_until<=$1::timestamptz)
        ORDER BY next_attempt_at,grant_id LIMIT $2 FOR UPDATE SKIP LOCKED)
        UPDATE ghost_signal.apple_revocation_jobs j SET lease_id=$3::uuid,
          lease_until=LEAST(j.expires_at,$4::timestamptz),attempts=j.attempts+1
        FROM ready r WHERE j.grant_id=r.grant_id RETURNING j.*`,
      [now.toISOString(), limit, lease, new Date(now.getTime() + APPLE_REVOCATION_LEASE_MS).toISOString()]);
      return rows.map(row => Object.freeze({ grant: envelope(row), leaseId: String(row.lease_id), expiresAt: new Date(time(row.expires_at)).toISOString(),
        leaseUntil: new Date(time(row.lease_until)).toISOString(), attempts: Number(row.attempts) }));
    }, { isolation: 'read committed' });
  }
  async finishRevocation(grantId: string, leaseId: string, outcome: 'revoked' | 'retry'): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(grantId) || !UUID.test(leaseId) || !['revoked', 'retry'].includes(outcome)) throw invalid();
    return this.#database.withTransaction(async tx => {
      const row = (await tx.query('SELECT attempts,expires_at,lease_id,lease_until FROM ghost_signal.apple_revocation_jobs WHERE grant_id=$1 FOR UPDATE', [grantId]))[0];
      const now = clockDate(this.#clock); // Fresh after the final row-lock wait.
      if (!row || row.lease_id !== leaseId || time(row.lease_until) <= now.getTime() || time(row.expires_at) <= now.getTime()) return false;
      if (outcome === 'revoked') await tx.query('DELETE FROM ghost_signal.apple_revocation_jobs WHERE grant_id=$1', [grantId]);
      else {
        const backoff = Math.min(6 * 3600_000, 60_000 * 2 ** Math.min(20, Number(row.attempts) - 1));
        const next = Math.min(time(row.expires_at), now.getTime() + backoff);
        await tx.query('UPDATE ghost_signal.apple_revocation_jobs SET lease_id=NULL,lease_until=NULL,next_attempt_at=$2::timestamptz WHERE grant_id=$1', [grantId, new Date(next).toISOString()]);
      }
      return true;
    }, { isolation: 'read committed' });
  }
  async cleanup(): Promise<{ operations: number; jobs: number }> {
    const now = clockDate(this.#clock).toISOString();
    return this.#database.withTransaction(async tx => {
      const operations = await tx.query(`WITH expired AS (SELECT operation_hash FROM ghost_signal.apple_grant_operations
        WHERE expires_at<=$1::timestamptz ORDER BY expires_at,operation_hash LIMIT 1000 FOR UPDATE SKIP LOCKED)
        DELETE FROM ghost_signal.apple_grant_operations o USING expired e WHERE o.operation_hash=e.operation_hash RETURNING o.operation_hash`, [now]);
      const jobs = await tx.query(`WITH expired AS (SELECT grant_id FROM ghost_signal.apple_revocation_jobs
        WHERE expires_at<=$1::timestamptz ORDER BY expires_at,grant_id LIMIT 1000 FOR UPDATE SKIP LOCKED)
        DELETE FROM ghost_signal.apple_revocation_jobs j USING expired e WHERE j.grant_id=e.grant_id RETURNING j.grant_id`, [now]);
      return { operations: operations.length, jobs: jobs.length };
    }, { isolation: 'read committed' });
  }
}
