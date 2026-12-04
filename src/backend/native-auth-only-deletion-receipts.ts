// Optional Auth-only erasure for a verified account BEFORE guest claim. No DDL
// or endpoint is enabled here. AccountControls owns the surrounding erasure TX.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PostgresQuery } from './postgres-database.js';
import { ApiError } from './types.js';
import { retireNativeDeletionReceipt } from './native-deletion-receipt-reviews.js';
import { cleanupNativeDeletionReceipts, DELETION_COMMIT_MS, DELETION_STATUS_MS,
  type DeletionReceiptStatus } from './native-deletion-receipts.js';

export type AuthOnlyDeletionReceiptOwner = Readonly<{ accountId: string; userId: string; sessionId: string; playerId: string }>;
/** Reentrant check of the SAME verified account + still-unclaimed installation.
 * Never bootstrap/claim or adapt the captured kind to a later member binding. */
export type AuthOnlyDeletionOwnerCheck = (transaction: PostgresQuery) => Promise<void>;
const CAPABILITY = /^gsar1\.([0-9a-z]{1,10})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;
const DOMAIN = 'ghost-signal:mobile:v1:auth-only-deletion:';
const invalid = () => new ApiError(400, 'DELETION_RECEIPT_INVALID', 'Prepare a new deletion request before continuing.');
const milliseconds = (value: unknown) => value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
function parse(receipt: unknown): { value: string; expires: number } {
  if (typeof receipt !== 'string' || receipt.length > 110) throw invalid();
  const match = CAPABILITY.exec(receipt);
  if (!match) throw invalid();
  const expires = Number.parseInt(match[1], 36);
  if (!Number.isSafeInteger(expires) || expires <= 0 || expires > 8_640_000_000_000_000
    || expires.toString(36) !== match[1]
    || [match[2], match[3]].some(part => Buffer.from(part, 'base64url').toString('base64url') !== part)) throw invalid();
  return { value: receipt, expires };
}
function capturedOwner(owner: AuthOnlyDeletionReceiptOwner): AuthOnlyDeletionReceiptOwner {
  const sessionId = owner?.sessionId, playerId = owner?.playerId, userId = owner?.userId, accountId = owner?.accountId;
  if (typeof userId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(userId)
    || accountId !== 'supabase:' + userId || typeof sessionId !== 'string' || !/^[0-9a-f]{64}$/.test(sessionId)
    || typeof playerId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(playerId)) throw invalid();
  return Object.freeze({ accountId, userId, sessionId, playerId });
}
function instant(now: Date): number {
  const value = now instanceof Date ? now.getTime() : NaN;
  if (!Number.isSafeInteger(value) || value <= 0 || value > 8_640_000_000_000_000 - DELETION_STATUS_MS) throw invalid();
  return value;
}
/** Prefix/key/hash purposes separate both member and guest erasure. Anonymous
 * lookup needs no Auth identity; it never resumes the preserved guest either. */
export function authOnlyDeletionReceiptHash(receipt: unknown): string {
  return createHash('sha256').update(DOMAIN + 'receipt-hash\0').update(parse(receipt).value).digest('hex');
}
/** Additional final deadline rejection only. This never replaces complete's
 * captured-kind/owner MAC, ledger or same-transaction erasure checks. */
export function authOnlyDeletionReceiptCommitDeadline(receipt: unknown): number {
  return parse(receipt).expires;
}

export class NativeAuthOnlyDeletionReceipts {
  readonly #key: Buffer;
  constructor(private readonly database: PostgresQuery, stableReceiptSecret: string) {
    if (typeof stableReceiptSecret !== 'string' || Buffer.byteLength(stableReceiptSecret) < 32
      || Buffer.byteLength(stableReceiptSecret) > 1024) throw new TypeError('A strong Auth-only deletion receipt secret is required.');
    // The member primitive and gsdr1 HMAC remain byte-for-byte unchanged.
    this.#key = createHmac('sha256', stableReceiptSecret).update(DOMAIN + 'key\0').digest();
  }
  private signature(prefix: string, owner: AuthOnlyDeletionReceiptOwner): string {
    return createHmac('sha256', this.#key).update(DOMAIN + 'signature\0')
      .update(JSON.stringify(['unclaimed-account', prefix, owner.accountId, owner.userId, owner.sessionId, owner.playerId])).digest('base64url');
  }
  /** Caller checked typed confirmation, verified Auth and captured unclaimed
   * installation in this transaction. Preparation cannot erase/claim anything. */
  async prepare(tx: PostgresQuery, owner: AuthOnlyDeletionReceiptOwner, now: Date) {
    const captured = capturedOwner(owner), created = instant(now);
    const commitExpires = created + DELETION_COMMIT_MS, statusExpires = created + DELETION_STATUS_MS;
    const prefix = `gsar1.${commitExpires.toString(36)}.${randomBytes(32).toString('base64url')}`;
    const receipt = prefix + '.' + this.signature(prefix, captured);
    await tx.query(`INSERT INTO ghost_signal.native_deletion_receipts
      (receipt_hash,operation_id,created_at,expires_at) VALUES ($1,$2::uuid,$3::timestamptz,$4::timestamptz)`,
    [authOnlyDeletionReceiptHash(receipt), randomUUID(), new Date(created).toISOString(), new Date(statusExpires).toISOString()]);
    return { receipt, receiptKind: 'unclaimed-account' as const, preserveGuestInstallation: true as const, commitExpiresAt: new Date(commitExpires).toISOString(), statusExpiresAt: new Date(statusExpires).toISOString() };
  }
  /** Requires canonical account/player/installation locks. The required pure
   * guard follows the final receipt wait; completion and Auth/account erasure
   * share the same transaction. NO guest/player/installation deletion belongs
   * to this purpose, even if that installation was subsequently claimed. */
  async complete(tx: PostgresQuery, receipt: unknown, owner: AuthOnlyDeletionReceiptOwner,
    clock: () => Date, assertStillUnclaimed: AuthOnlyDeletionOwnerCheck): Promise<void> {
    if (typeof clock !== 'function' || typeof assertStillUnclaimed !== 'function') throw new TypeError('Auth-only erasure requires a clock and final unclaimed-owner check.');
    const captured = capturedOwner(owner), parsed = parse(receipt), split = parsed.value.lastIndexOf('.');
    const expected = this.signature(parsed.value.slice(0, split), captured);
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(parsed.value.slice(split + 1)))) throw invalid();
    const assertDeadline = (now: Date) => {
      const value = instant(now);
      if (parsed.expires <= value || parsed.expires > value + DELETION_COMMIT_MS)
        throw new ApiError(409, 'DELETION_RECEIPT_EXPIRED', 'Prepare a new deletion request before continuing.');
      return value;
    };
    assertDeadline(clock());
    const hash = authOnlyDeletionReceiptHash(parsed.value);
    const rows = await tx.query(`SELECT created_at,expires_at,completed_at FROM ghost_signal.native_deletion_receipts
      WHERE receipt_hash=$1 FOR UPDATE`, [hash]);
    await assertStillUnclaimed(tx);
    const now = clock(), completed = assertDeadline(now), row = rows[0];
    if (!row || milliseconds(row.created_at) !== parsed.expires - DELETION_COMMIT_MS
      || milliseconds(row.expires_at) !== parsed.expires - DELETION_COMMIT_MS + DELETION_STATUS_MS) throw invalid();
    if (row.completed_at !== null) throw new ApiError(409, 'DELETION_ALREADY_COMPLETED', 'This deletion has already completed. Check its receipt.');
    await tx.query('UPDATE ghost_signal.native_deletion_receipts SET completed_at=$2::timestamptz WHERE receipt_hash=$1',
      [hash, new Date(completed).toISOString()]);
  }
  async status(receipt: unknown, now: Date): Promise<DeletionReceiptStatus> {
    instant(now);
    const rows = await this.database.query(`SELECT completed_at FROM ghost_signal.native_deletion_receipts
      WHERE receipt_hash=$1 AND expires_at>$2::timestamptz`, [authOnlyDeletionReceiptHash(receipt), now.toISOString()]);
    return !rows[0] ? 'unknown' : rows[0].completed_at === null ? 'pending' : 'completed';
  }
  /** Exact verified U + still-unclaimed captured guest; never claim or erase. */
  async review(tx: PostgresQuery, receipt: unknown, owner: AuthOnlyDeletionReceiptOwner, reviewNonce: string,
    clock: () => Date, assertStillUnclaimed: AuthOnlyDeletionOwnerCheck) {
    const captured = capturedOwner(owner), parsed = parse(receipt), split = parsed.value.lastIndexOf('.');
    const expected = this.signature(parsed.value.slice(0, split), captured);
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(parsed.value.slice(split + 1)))) throw invalid();
    return retireNativeDeletionReceipt(tx, { receiptHash: authOnlyDeletionReceiptHash(parsed.value), purpose: 'unclaimed-account', commitExpiresAt: parsed.expires }, reviewNonce, clock, assertStillUnclaimed);
  }
  /** Same anonymous five-column ledger, same trusted bounded maintenance. */
  async cleanup(now: Date): Promise<number> { instant(now); return cleanupNativeDeletionReceipts(this.database, now); }
}
