// Inactive, transaction-owned expiry review. This is retirement, NOT deletion
// completion. The three purpose helpers must verify their owner MAC first.
import type { PostgresQuery } from './postgres-database.js';
import { ApiError } from './types.js';
import { DELETION_COMMIT_MS, DELETION_STATUS_MS } from './native-deletion-receipts.js';

export type DeletionReceiptReviewPurpose = 'member' | 'guest' | 'unclaimed-account';
export type DeletionReceiptReviewOwnerCheck = (transaction: PostgresQuery) => Promise<void>;
export interface DeletionReceiptReviewResult {
  status: 'reviewed-present'; receiptKind: DeletionReceiptReviewPurpose;
  reviewNonce: string; receiptHash: string; retiredAt: string; serverTime: string;
  preserveGuestInstallation: boolean;
}
const purposes = new Set<DeletionReceiptReviewPurpose>(['member', 'guest', 'unclaimed-account']);
const invalid = () => new ApiError(400, 'DELETION_RECEIPT_INVALID', 'The saved deletion request could not be reviewed.');
const inconsistent = () => new ApiError(503, 'DELETION_REVIEW_UNAVAILABLE', 'The saved deletion request could not be confirmed. Please retry later.');
const milliseconds = (value: unknown) => value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
function instant(value: Date): number {
  const ms = value instanceof Date ? value.getTime() : NaN;
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 8_640_000_000_000_000 - DELETION_STATUS_MS) throw invalid();
  return ms;
}

/** Caller holds canonical account/Auth -> sorted players -> raw installation /
 * mapping locks, and has verified the OLD capability MAC against that exact
 * current purpose/owner. No arbitrary hash or user may come from HTTP here.
 * Work and final DTO delivery remain inside/after the caller's SAME transaction.
 * The required check is pure/reentrant and follows every final receipt wait. */
export async function retireNativeDeletionReceipt(tx: PostgresQuery,
  captured: Readonly<{ receiptHash: string; purpose: DeletionReceiptReviewPurpose; commitExpiresAt: number }>,
  reviewNonce: string, clock: () => Date, assertStillOwner: DeletionReceiptReviewOwnerCheck): Promise<DeletionReceiptReviewResult> {
  if (!tx || typeof tx.query !== 'function' || !captured || !/^[a-f0-9]{64}$/.test(captured.receiptHash)
    || !purposes.has(captured.purpose) || !Number.isSafeInteger(captured.commitExpiresAt)
    || captured.commitExpiresAt <= DELETION_COMMIT_MS || captured.commitExpiresAt > 8_640_000_000_000_000 - DELETION_STATUS_MS
    || typeof reviewNonce !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(reviewNonce)
    || typeof clock !== 'function' || typeof assertStillOwner !== 'function') throw invalid();
  const { receiptHash, purpose, commitExpiresAt } = captured;
  function expired() {
    const at = instant(clock());
    if (at < commitExpiresAt) throw new ApiError(409, 'DELETION_REVIEW_TOO_EARLY', 'This request can still be sent. Keep or check the saved request.');
    return at;
  }
  expired();
  const receipts = await tx.query(`SELECT created_at,expires_at,completed_at FROM ghost_signal.native_deletion_receipts
    WHERE receipt_hash=$1 FOR UPDATE`, [receiptHash]);
  const receipt = receipts[0];
  if (receipts.length > 1 || receipt && (milliseconds(receipt.created_at) !== commitExpiresAt - DELETION_COMMIT_MS
    || milliseconds(receipt.expires_at) !== commitExpiresAt - DELETION_COMMIT_MS + DELETION_STATUS_MS)) throw invalid();
  // Never consume, rewrite, retire or remove positive deletion evidence.
  if (receipt && receipt.completed_at !== null)
    throw new ApiError(409, 'DELETION_ALREADY_COMPLETED', 'This deletion has completed. Check its saved receipt.');
  let rows = await tx.query(`SELECT purpose,retired_at,expires_at FROM ghost_signal.native_deletion_receipt_reviews
    WHERE receipt_hash=$1 FOR UPDATE`, [receiptHash]);
  if (!rows.length) {
    const at = expired();
    await tx.query(`INSERT INTO ghost_signal.native_deletion_receipt_reviews(receipt_hash,purpose,retired_at,expires_at)
      VALUES($1,$2,$3::timestamptz,$4::timestamptz) ON CONFLICT(receipt_hash) DO NOTHING`,
    [receiptHash, purpose, new Date(at).toISOString(), new Date(at + DELETION_STATUS_MS).toISOString()]);
    // ON CONFLICT can wait. Read/lock the actual winning row, not the proposed
    // timestamp, before repeating current-owner authority and the fresh clock.
    rows = await tx.query(`SELECT purpose,retired_at,expires_at FROM ghost_signal.native_deletion_receipt_reviews
      WHERE receipt_hash=$1 FOR UPDATE`, [receiptHash]);
  }
  if (rows.length !== 1 || rows[0].purpose !== purpose) throw inconsistent();
  const retiredAt = milliseconds(rows[0].retired_at), expiresAt = milliseconds(rows[0].expires_at);
  if (!Number.isSafeInteger(retiredAt) || retiredAt < commitExpiresAt || expiresAt !== retiredAt + DELETION_STATUS_MS) throw inconsistent();
  await assertStillOwner(tx);
  const at = expired();
  if (retiredAt > at) throw inconsistent(); // A clock rollback grants no review proof.
  // The physical row removal is also the old-writer barrier. Every existing
  // gsdr1/gsgr1/gsar1 completion needs this exact locked row; old maintenance
  // deletes only and old prepare always creates a fresh random capability.
  const removed = await tx.query(`DELETE FROM ghost_signal.native_deletion_receipts
    WHERE receipt_hash=$1 AND completed_at IS NULL RETURNING receipt_hash`, [receiptHash]);
  if (removed.length !== (receipt ? 1 : 0) || removed.some(row => row.receipt_hash !== receiptHash)) throw inconsistent();
  // Keep last-DML discipline even though the ordinary row lock was acquired
  // earlier: a trusted adapter/trigger may still delay DELETE. A late denial
  // rolls back BOTH retirement and physical removal in this transaction.
  await assertStillOwner(tx);
  const finishedAt = expired();
  if (retiredAt > finishedAt) throw inconsistent();
  return Object.freeze({ status: 'reviewed-present', receiptKind: purpose, reviewNonce, receiptHash,
    retiredAt: new Date(retiredAt).toISOString(), serverTime: new Date(finishedAt).toISOString(),
    preserveGuestInstallation: purpose === 'unclaimed-account' });
}

/** Explicit trusted maintenance only. Removing a retirement after its TTL never
 * recreates the deleted v1 pending row, so an old commit remains invalid. */
export async function cleanupNativeDeletionReceiptReviews(database: PostgresQuery, now: Date): Promise<number> {
  instant(now);
  const rows = await database.query(`WITH expired AS (SELECT receipt_hash FROM ghost_signal.native_deletion_receipt_reviews
      WHERE expires_at<=$1::timestamptz ORDER BY expires_at,receipt_hash LIMIT 1000 FOR UPDATE SKIP LOCKED)
    DELETE FROM ghost_signal.native_deletion_receipt_reviews r USING expired e WHERE r.receipt_hash=e.receipt_hash RETURNING r.receipt_hash`, [now.toISOString()]);
  return rows.length;
}
