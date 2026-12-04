// Optional native-only lost-acknowledgement proof. No account or raw capability
// is persisted; completion is written in the existing account erasure transaction.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PostgresQuery } from './postgres-database.js';
import { ApiError } from './types.js';
import { retireNativeDeletionReceipt, type DeletionReceiptReviewOwnerCheck } from './native-deletion-receipt-reviews.js';

export const DELETION_COMMIT_MS = 15 * 60_000;
export const DELETION_STATUS_MS = 24 * 60 * 60_000;
export type DeletionReceiptOwner = { accountId: string; sessionId: string; playerId: string };
export type DeletionReceiptStatus = 'pending' | 'completed' | 'unknown';
const CAPABILITY = /^gsdr1\.([0-9a-z]{1,10})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;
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
/** Bounded syntax validation is safe without the now-deleted owner's identity. */
export function deletionReceiptHash(receipt: unknown): string {
  return createHash('sha256').update(parse(receipt).value).digest('hex');
}
/** Extra final rejection only, never authorization. complete MUST still verify
 * the owner MAC and ledger in the same erasure transaction exactly once. */
export function deletionReceiptCommitDeadline(receipt: unknown): number {
  return parse(receipt).expires;
}

/** Trusted maintenance needs neither an identity nor a signing secret. */
export async function cleanupNativeDeletionReceipts(database: PostgresQuery, now: Date): Promise<number> {
  const rows = await database.query(`WITH expired AS (SELECT receipt_hash FROM ghost_signal.native_deletion_receipts
      WHERE expires_at<=$1::timestamptz ORDER BY expires_at,receipt_hash LIMIT 1000 FOR UPDATE SKIP LOCKED)
      DELETE FROM ghost_signal.native_deletion_receipts r USING expired e WHERE r.receipt_hash=e.receipt_hash RETURNING r.receipt_hash`, [now.toISOString()]);
  return rows.length;
}

export class NativeDeletionReceipts {
  constructor(private readonly database: PostgresQuery, private readonly secret: string) {
    if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32 || Buffer.byteLength(secret) > 1024) {
      throw new TypeError('A dedicated strong deletion receipt secret is required.');
    }
  }
  private signature(prefix: string, owner: DeletionReceiptOwner): string {
    // Length-framed JSON avoids separator ambiguity; these IDs come only from
    // the captured, transaction-rechecked owner, never HTTP metadata.
    return createHmac('sha256', this.secret).update('ghost-signal:mobile:v1:deletion\0')
      .update(JSON.stringify([prefix, owner.accountId, owner.sessionId, owner.playerId])).digest('base64url');
  }
  async prepare(tx: PostgresQuery, owner: DeletionReceiptOwner, now: Date) {
    const commitExpires = now.getTime() + DELETION_COMMIT_MS, statusExpires = now.getTime() + DELETION_STATUS_MS;
    const prefix = `gsdr1.${commitExpires.toString(36)}.${randomBytes(32).toString('base64url')}`;
    const receipt = prefix + '.' + this.signature(prefix, owner);
    await tx.query(`INSERT INTO ghost_signal.native_deletion_receipts
      (receipt_hash,operation_id,created_at,expires_at) VALUES ($1,$2::uuid,$3::timestamptz,$4::timestamptz)`,
    [deletionReceiptHash(receipt), randomUUID(), now.toISOString(), new Date(statusExpires).toISOString()]);
    return { receipt, commitExpiresAt: new Date(commitExpires).toISOString(), statusExpiresAt: new Date(statusExpires).toISOString() };
  }
  /** Call only after native ownership locks, inside AccountControls.deleteAccount's guard. */
  async complete(tx: PostgresQuery, receipt: unknown, owner: DeletionReceiptOwner, clock: () => Date,
    assertStillOwner?: (tx: PostgresQuery) => Promise<void>): Promise<void> {
    const parsed = parse(receipt), split = parsed.value.lastIndexOf('.');
    const expected = this.signature(parsed.value.slice(0, split), owner);
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(parsed.value.slice(split + 1)))) throw invalid();
    const assertDeadline = (now: Date) => {
      if (parsed.expires <= now.getTime() || parsed.expires > now.getTime() + DELETION_COMMIT_MS) {
        throw new ApiError(409, 'DELETION_RECEIPT_EXPIRED', 'Prepare a new deletion request before continuing.');
      }
    };
    assertDeadline(clock());
    const rows = await tx.query(`SELECT created_at,expires_at,completed_at FROM ghost_signal.native_deletion_receipts
      WHERE receipt_hash=$1 FOR UPDATE`, [deletionReceiptHash(parsed.value)]);
    // The receipt itself can wait behind maintenance or another trusted
    // transaction. Recheck after the FINAL lock, not only after owner locks.
    const now = clock(); assertDeadline(now);
    const row = rows[0];
    if (!row || milliseconds(row.created_at) !== parsed.expires - DELETION_COMMIT_MS
      || milliseconds(row.expires_at) !== parsed.expires - DELETION_COMMIT_MS + DELETION_STATUS_MS) throw invalid();
    if (row.completed_at !== null) throw new ApiError(409, 'DELETION_ALREADY_COMPLETED', 'This deletion has already completed. Check its receipt.');
    // Logout can commit while this transaction waits for the receipt row. The
    // caller supplies its PURE captured-owner guard, not a side-effectful erase
    // callback. Run it after this final wait and resample the deadline afterward.
    if (assertStillOwner) await assertStillOwner(tx);
    const completedAt = clock(); assertDeadline(completedAt);
    // Pending remains externally visible until all application/Auth erasure
    // commits. Any later erasure failure rolls this update back as well.
    await tx.query('UPDATE ghost_signal.native_deletion_receipts SET completed_at=$2::timestamptz WHERE receipt_hash=$1',
      [deletionReceiptHash(parsed.value), completedAt.toISOString()]);
  }
  async status(receipt: unknown, now: Date): Promise<DeletionReceiptStatus> {
    const rows = await this.database.query(`SELECT completed_at FROM ghost_signal.native_deletion_receipts
      WHERE receipt_hash=$1 AND expires_at>$2::timestamptz`, [deletionReceiptHash(receipt), now.toISOString()]);
    return !rows[0] ? 'unknown' : rows[0].completed_at === null ? 'pending' : 'completed';
  }
  /** Caller already holds this same canonical member's ownership locks. No
   * deletion/positive proof: retire only after the old commit window expires. */
  async review(tx: PostgresQuery, receipt: unknown, owner: DeletionReceiptOwner, reviewNonce: string,
    clock: () => Date, assertStillOwner: DeletionReceiptReviewOwnerCheck) {
    if (typeof owner?.accountId !== 'string' || !/^supabase:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(owner.accountId)
      || typeof owner.sessionId !== 'string' || !/^[a-f0-9]{64}$/.test(owner.sessionId)
      || typeof owner.playerId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(owner.playerId)) throw invalid();
    const parsed = parse(receipt), split = parsed.value.lastIndexOf('.');
    const expected = this.signature(parsed.value.slice(0, split), owner);
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(parsed.value.slice(split + 1)))) throw invalid();
    return retireNativeDeletionReceipt(tx, { receiptHash: deletionReceiptHash(parsed.value), purpose: 'member', commitExpiresAt: parsed.expires }, reviewNonce, clock, assertStillOwner);
  }
  /** Explicit trusted maintenance, never request-time DDL or a public endpoint. */
  async cleanup(now: Date): Promise<number> {
    return cleanupNativeDeletionReceipts(this.database, now);
  }
}
