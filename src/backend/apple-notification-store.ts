// Private validation/inbox only. No account lookup, provider/session/Auth action,
// route, delivery, reauthorization or whole-account deletion is present here.
import { createHash, createHmac } from 'node:crypto';
import type { PostgresDatabase } from './postgres-database.js';
import { assertAppleNotificationFresh, readVerifiedAppleNotification, APPLE_NOTIFICATION_INBOX_MS, APPLE_NOTIFICATION_STATE_MS, type VerifiedAppleNotification } from './apple-notification.js';
type Database = Pick<PostgresDatabase, 'query' | 'withTransaction'>;
type Outcome = 'applied' | 'stale' | 'equal' | 'conflict' | 'duplicate';
const invalid = () => new Error('Invalid private Apple notification storage operation.');
const time = (v: unknown): number => v instanceof Date ? v.getTime() : Date.parse(String(v));
const date = (v: number | null): string | null => v === null ? null : new Date(v).toISOString();
const nullableTime = (v: unknown): number | null => v == null ? null : time(v);

export class AppleNotificationStore {
  readonly #database: Database;
  readonly #clientId: string;
  readonly #key: Buffer;
  readonly #clock: () => Date;
  constructor(database: Database, options: { clientId: string; subjectSecret: string; clock?: () => Date }) {
    if (!database || typeof database.query !== 'function' || typeof database.withTransaction !== 'function' || typeof options.clientId !== 'string'
      || options.clientId.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*){2,}$/.test(options.clientId)
      || typeof options.subjectSecret !== 'string' || Buffer.byteLength(options.subjectSecret) < 32 || Buffer.byteLength(options.subjectSecret) > 4096) throw new TypeError('Explicit private notification storage and strong subject key are required.');
    this.#database = database; this.#clientId = options.clientId; this.#clock = options.clock ?? (() => new Date());
    this.#key = createHash('sha256').update('ghost-signal:apple:notification:v1:subject-key\0').update(options.subjectSecret).digest();
  }
  private now(): Date { const value = this.#clock(); if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw invalid(); return value; }
  /** Trusted verified-identity bridge only; never accept a client-supplied erase target. */
  subjectHash(subject: string): string {
    if (typeof subject !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(subject)) throw invalid();
    return createHmac('sha256', this.#key).update(JSON.stringify([this.#clientId, subject])).digest('hex');
  }
  async ingest(capability: VerifiedAppleNotification): Promise<{ status: Outcome }> {
    const value = readVerifiedAppleNotification(capability);
    if (value.clientId !== this.#clientId) throw invalid(); assertAppleNotificationFresh(value, this.now());
    const proposedSubject = this.subjectHash(value.subject);
    return this.#database.withTransaction(async tx => {
      const received = this.now();
      await tx.query(`INSERT INTO ghost_signal.apple_notification_inbox
        (event_hash,payload_digest,subject_hash,client_id,kind,issued_at,event_at,received_at,expires_at,outcome)
        VALUES($1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,$8::timestamptz,$9::timestamptz,'pending') ON CONFLICT(event_hash) DO NOTHING`,
      [value.eventHash, value.digest, proposedSubject, this.#clientId, value.kind, date(value.issuedAt), date(value.eventAt), received.toISOString(), date(value.issuedAt + APPLE_NOTIFICATION_INBOX_MS)]);
      const row = (await tx.query('SELECT * FROM ghost_signal.apple_notification_inbox WHERE event_hash=$1 FOR UPDATE', [value.eventHash]))[0];
      if (!row || row.client_id !== this.#clientId) throw invalid();
      // Event row first, canonical ORIGINAL subject second. A conflicting jti
      // cannot apply/lock the second payload's proposed different subject.
      const subject = String(row.subject_hash);
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['gs-apple-notification:' + subject]);
      const state = (await tx.query('SELECT * FROM ghost_signal.apple_notification_state WHERE subject_hash=$1 FOR UPDATE', [subject]))[0];
      const now = this.now(); assertAppleNotificationFresh(value, now); // Fresh after final wait.
      if (row.payload_digest !== value.digest) {
        await tx.query("UPDATE ghost_signal.apple_notification_inbox SET outcome='conflict',conflicted_at=COALESCE(conflicted_at,$2::timestamptz) WHERE event_hash=$1", [value.eventHash, now.toISOString()]);
        await tx.query(`UPDATE ghost_signal.apple_notification_state SET
          security_conflicted=CASE WHEN security_event_hash=$2 THEN true ELSE security_conflicted END,
          relay_conflicted=CASE WHEN relay_event_hash=$2 THEN true ELSE relay_conflicted END WHERE subject_hash=$1`, [subject, value.eventHash]);
        return { status: 'conflict' };
      }
      if (row.outcome === 'conflict') return { status: 'conflict' };
      if (row.outcome !== 'pending') return { status: 'duplicate' }; // Never extend any expiry.
      if (subject !== proposedSubject || (state && state.client_id !== this.#clientId)) throw invalid();
      let securityAt = nullableTime(state?.security_at), securityKind = state?.security_kind ?? null,
        securityHash = state?.security_event_hash ?? null, securityConflict = state?.security_conflicted === true,
        securityExpiry = nullableTime(state?.security_expires_at), relayAt = nullableTime(state?.relay_at),
        relayEnabled: boolean | null = state?.relay_enabled == null ? null : state.relay_enabled === true,
        relayHash = state?.relay_event_hash ?? null, relayConflict = state?.relay_conflicted === true, relayExpiry = nullableTime(state?.relay_expires_at);
      let outcome: Outcome = 'equal', update = false;
      if (value.kind === 'consent-revoked' || value.kind === 'account-deleted') {
        if (securityAt === null || value.eventAt > securityAt) {
          securityAt = value.eventAt; securityKind = value.kind; securityHash = value.eventHash; securityConflict = false;
          securityExpiry = value.eventAt + APPLE_NOTIFICATION_STATE_MS; outcome = 'applied'; update = true;
        } else if (value.eventAt < securityAt) outcome = 'stale';
        else if (value.kind === 'account-deleted' && securityKind !== 'account-deleted') {
          securityKind = value.kind; securityHash = value.eventHash; update = true; // Equal time cannot clear conflict.
        }
      } else {
        const enabled = value.kind === 'email-enabled';
        if (relayAt === null || value.eventAt > relayAt) {
          relayAt = value.eventAt; relayEnabled = enabled; relayHash = value.eventHash; relayConflict = false;
          relayExpiry = value.eventAt + APPLE_NOTIFICATION_STATE_MS; outcome = 'applied'; update = true;
        } else if (value.eventAt < relayAt) outcome = 'stale';
        else if (!enabled && relayEnabled !== false) { relayEnabled = false; relayHash = value.eventHash; update = true; }
      }
      if (update) await tx.query(`INSERT INTO ghost_signal.apple_notification_state
        (subject_hash,client_id,security_at,security_kind,security_event_hash,security_conflicted,security_expires_at,relay_at,relay_enabled,relay_event_hash,relay_conflicted,relay_expires_at)
        VALUES($1,$2,$3::timestamptz,$4,$5,$6,$7::timestamptz,$8::timestamptz,$9,$10,$11,$12::timestamptz)
        ON CONFLICT(subject_hash) DO UPDATE SET security_at=EXCLUDED.security_at,security_kind=EXCLUDED.security_kind,
          security_event_hash=EXCLUDED.security_event_hash,security_conflicted=EXCLUDED.security_conflicted,security_expires_at=EXCLUDED.security_expires_at,
          relay_at=EXCLUDED.relay_at,relay_enabled=EXCLUDED.relay_enabled,relay_event_hash=EXCLUDED.relay_event_hash,relay_conflicted=EXCLUDED.relay_conflicted,relay_expires_at=EXCLUDED.relay_expires_at`,
      [subject, this.#clientId, date(securityAt), securityKind, securityHash, securityConflict, date(securityExpiry), date(relayAt), relayEnabled, relayHash, relayConflict, date(relayExpiry)]);
      await tx.query('UPDATE ghost_signal.apple_notification_inbox SET outcome=$2 WHERE event_hash=$1', [value.eventHash, outcome]);
      return { status: outcome };
    }, { isolation: 'read committed' });
  }
  /** Private read. UNKNOWN is never permission to authorize an Apple account. */
  async stateForSubject(subject: string) {
    const row = (await this.#database.query('SELECT * FROM ghost_signal.apple_notification_state WHERE subject_hash=$1 AND client_id=$2', [this.subjectHash(subject), this.#clientId]))[0], now = this.now().getTime();
    const securityKnown = row?.security_at != null && time(row.security_expires_at) > now, relayKnown = row?.relay_at != null && time(row.relay_expires_at) > now && row.relay_conflicted !== true;
    return { security: { status: securityKnown ? String(row.security_kind) : 'unknown', quarantined: securityKnown && row.security_conflicted === true },
      relay: { status: relayKnown ? row.relay_enabled === true ? 'enabled' : 'disabled' : 'unknown', quarantined: row?.relay_conflicted === true && time(row.relay_expires_at) > now } };
  }
  /** Erases currently stored rows only. No tombstone/no suppression of a later
   * valid provider event; canonical verified-identity linkage remains uninstalled. */
  async eraseSubject(subject: string): Promise<{ events: number; states: number }> {
    const hash = this.subjectHash(subject);
    return this.#database.withTransaction(async tx => {
      await tx.query('SELECT event_hash FROM ghost_signal.apple_notification_inbox WHERE subject_hash=$1 ORDER BY event_hash FOR UPDATE', [hash]);
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['gs-apple-notification:' + hash]);
      const events = await tx.query('DELETE FROM ghost_signal.apple_notification_inbox WHERE subject_hash=$1 RETURNING event_hash', [hash]);
      const states = await tx.query('DELETE FROM ghost_signal.apple_notification_state WHERE subject_hash=$1 RETURNING subject_hash', [hash]);
      return { events: events.length, states: states.length };
    }, { isolation: 'read committed' });
  }
  async cleanup(): Promise<{ events: number; statesRemoved: number; statesCleared: number }> {
    const now = this.now().toISOString();
    return this.#database.withTransaction(async tx => {
      const events = await tx.query(`WITH expired AS (SELECT event_hash FROM ghost_signal.apple_notification_inbox WHERE expires_at<=$1::timestamptz
        ORDER BY expires_at,event_hash LIMIT 1000 FOR UPDATE SKIP LOCKED) DELETE FROM ghost_signal.apple_notification_inbox i USING expired e WHERE i.event_hash=e.event_hash RETURNING i.event_hash`, [now]);
      const rows = await tx.query(`WITH candidates AS (SELECT *,
          (security_at IS NULL OR security_expires_at<=$1::timestamptz) AND (relay_at IS NULL OR relay_expires_at<=$1::timestamptz) AS empty
          FROM ghost_signal.apple_notification_state WHERE security_expires_at<=$1::timestamptz OR relay_expires_at<=$1::timestamptz
          ORDER BY LEAST(security_expires_at,relay_expires_at),subject_hash LIMIT 1000 FOR UPDATE SKIP LOCKED),
        removed AS (DELETE FROM ghost_signal.apple_notification_state s USING candidates c WHERE s.subject_hash=c.subject_hash AND c.empty RETURNING s.subject_hash),
        cleared AS (UPDATE ghost_signal.apple_notification_state s SET
          security_at=CASE WHEN s.security_expires_at<=$1::timestamptz THEN NULL ELSE s.security_at END,
          security_kind=CASE WHEN s.security_expires_at<=$1::timestamptz THEN NULL ELSE s.security_kind END,
          security_event_hash=CASE WHEN s.security_expires_at<=$1::timestamptz THEN NULL ELSE s.security_event_hash END,
          security_conflicted=CASE WHEN s.security_expires_at<=$1::timestamptz THEN false ELSE s.security_conflicted END,
          security_expires_at=CASE WHEN s.security_expires_at<=$1::timestamptz THEN NULL ELSE s.security_expires_at END,
          relay_at=CASE WHEN s.relay_expires_at<=$1::timestamptz THEN NULL ELSE s.relay_at END,
          relay_enabled=CASE WHEN s.relay_expires_at<=$1::timestamptz THEN NULL ELSE s.relay_enabled END,
          relay_event_hash=CASE WHEN s.relay_expires_at<=$1::timestamptz THEN NULL ELSE s.relay_event_hash END,
          relay_conflicted=CASE WHEN s.relay_expires_at<=$1::timestamptz THEN false ELSE s.relay_conflicted END,
          relay_expires_at=CASE WHEN s.relay_expires_at<=$1::timestamptz THEN NULL ELSE s.relay_expires_at END
          FROM candidates c WHERE s.subject_hash=c.subject_hash AND NOT c.empty RETURNING s.subject_hash)
        SELECT (SELECT count(*) FROM removed)::int AS removed,(SELECT count(*) FROM cleared)::int AS cleared`, [now]);
      return { events: events.length, statesRemoved: Number(rows[0].removed), statesCleared: Number(rows[0].cleared) };
    }, { isolation: 'read committed' });
  }
}
