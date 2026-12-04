// Optional signed-inbox -> Apple-only common-fence boundary. No Auth/account
// action, credential-state inference, remote request or runtime installation.
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { AppleBudget } from './apple-budget.js';
import { AppleBoundedDatabase } from './apple-database.js';
import { AppleNotificationStore } from './apple-notification-store.js';
import { assertAppleNotificationFresh, readVerifiedAppleNotification, type VerifiedAppleNotification } from './apple-notification.js';
import { ProviderSessionStore } from './provider-session-store.js';
import { PROVIDER_ATTESTATION_MS, providerText } from './provider-session-policy.js';
import type { PostgresQuery, TransactionSettings } from './postgres-database.js';
import { PostgresProgressStore } from './postgres-store.js';

export interface AppleNotificationBridgeOptions {
  readonly database: AppleBoundedDatabase;
  readonly providerStore: ProviderSessionStore;
  readonly clientId: string;
  /** One-to-one audience scope; never the unrelated common Google scope. */
  readonly scope: string;
  readonly subjectSecret: string;
  readonly clock?: () => Date;
}
const invalid = () => new Error('The private Apple notification could not be recorded.');
const time = (value: unknown) => value instanceof Date ? value.getTime() : Date.parse(String(value));
const branded = new WeakSet<AppleNotificationBridge>();
export function assertAppleNotificationBridge(value: unknown): asserts value is AppleNotificationBridge {
  if (!(value instanceof AppleNotificationBridge) || !branded.has(value)) throw new TypeError('An exact private Apple notification bridge is required.');
}

export class AppleNotificationBridge {
  readonly #options: Readonly<AppleNotificationBridgeOptions>;
  constructor(options: AppleNotificationBridgeOptions) {
    const fields = Object.getOwnPropertyDescriptors(options);
    const allowed = ['database', 'providerStore', 'clientId', 'scope', 'subjectSecret', 'clock'];
    if (Reflect.ownKeys(options).some(key => typeof key !== 'string' || !allowed.includes(key))
      || Object.values(fields).some(d => !Object.hasOwn(d, 'value'))
      || !(fields.database?.value instanceof AppleBoundedDatabase) || !(fields.providerStore?.value instanceof ProviderSessionStore)
      || typeof fields.clientId?.value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*){2,}$/.test(fields.clientId.value)
      || fields.clientId.value.length > 255 || fields.scope?.value !== fields.clientId.value
      || typeof fields.subjectSecret?.value !== 'string' || Buffer.byteLength(fields.subjectSecret.value) < 32 || Buffer.byteLength(fields.subjectSecret.value) > 4096
      || fields.clock !== undefined && typeof fields.clock.value !== 'function') throw new TypeError('Fixed bounded Apple notification dependencies are required.');
    this.#options = Object.freeze(Object.assign(Object.create(null), options)); branded.add(this);
  }
  get clientId(): string { return this.#options.clientId; }
  /** Pure hosted-composition readback, not an event or identity assertion. No
   * target/key digest is exposed, and no pool/query/provider work is started. */
  assertComposition(expected: AppleNotificationBridgeOptions): void {
    const fields = Object.getOwnPropertyDescriptors(expected);
    const allowed = ['database', 'providerStore', 'clientId', 'scope', 'subjectSecret', 'clock'];
    if (Reflect.ownKeys(expected).some(key => typeof key !== 'string' || !allowed.includes(key))
      || Object.values(fields).some(d => !Object.hasOwn(d, 'value'))
      || fields.database?.value !== this.#options.database || fields.providerStore?.value !== this.#options.providerStore
      || fields.clientId?.value !== this.#options.clientId || fields.scope?.value !== this.#options.scope
      || fields.clock?.value !== this.#options.clock || typeof fields.subjectSecret?.value !== 'string'
      || Buffer.byteLength(fields.subjectSecret.value) < 32 || Buffer.byteLength(fields.subjectSecret.value) > 4096
      || !timingSafeEqual(createHash('sha256').update(fields.subjectSecret.value).digest(), createHash('sha256').update(this.#options.subjectSecret).digest()))
      throw new TypeError('Apple notification ingress must share the exact common policy context.');
  }
  /** Only the fixed nonauthorizing ingress quota may precede signature checks. */
  async consumeIngressQuota(ip: string, secret: string, budget: AppleBudget): Promise<boolean> {
    if (typeof ip !== 'string' || !ip || ip.length > 255 || /[\x00-\x20\x7f]/.test(ip)
      || typeof secret !== 'string' || Buffer.byteLength(secret) < 32 || Buffer.byteLength(secret) > 4096 || !(budget instanceof AppleBudget)) throw invalid();
    const database = this.#options.database.forBudget(budget);
    const raw = new PostgresProgressStore({ ...database, transaction: async statements => {
      const rows: Record<string, unknown>[][] = [];
      await database.withTransaction(async tx => { for (const statement of statements) rows.push(await tx.query(statement.sql, statement.parameters)); });
      return rows;
    } });
    const allowed = await raw.consumeRateLimit(createHmac('sha256', secret).update('ghost-signal:apple-notification:v1:ip\0').update(ip).digest('hex'), 180, 60, new Date(this.clock()));
    budget.assert(); return allowed;
  }
  private clock() {
    const value = this.#options.clock?.() ?? new Date();
    if (!(value instanceof Date) || !Number.isSafeInteger(value.getTime()) || value.getTime() <= 0) throw invalid();
    return value.getTime();
  }
  /** Only a private verified capability reaches this method. Inbox+watermark+
   * fence commit together. Notification locks precede the final fence; no
   * account/user/player lock or network is acquired after it. */
  async ingest(capability: VerifiedAppleNotification, budget: AppleBudget): Promise<void> {
    if (!(budget instanceof AppleBudget)) throw invalid(); budget.assert();
    const value = readVerifiedAppleNotification(capability);
    if (value.clientId !== this.#options.clientId) throw invalid();
    const start = this.clock(), monotonic = performance.now();
    const now = () => new Date(Math.max(this.clock(), start + Math.max(0, performance.now() - monotonic)));
    const fresh = () => { budget.assert(); assertAppleNotificationFresh(value, now()); };
    fresh();
    await this.#options.database.forBudget(budget).withTransaction(async tx => {
      // The existing inbox owns its exact event->original subject/state locks.
      // This adapter borrows ONLY the active outer transaction, never a pool.
      const supplied = { query: tx.query.bind(tx), withTransaction: async <T>(work: (query: PostgresQuery) => Promise<T>, settings: TransactionSettings = {}) => {
        if (settings.isolation !== 'read committed' || settings.readOnly) throw invalid();
        return work(tx);
      } };
      const inbox = new AppleNotificationStore(supplied, { clientId: value.clientId, subjectSecret: this.#options.subjectSecret, clock: now });
      await inbox.ingest(capability);
      const row = (await tx.query('SELECT * FROM ghost_signal.apple_notification_inbox WHERE event_hash=$1 FOR UPDATE', [value.eventHash]))[0];
      if (!row || row.client_id !== value.clientId) throw invalid();
      const state = (await tx.query('SELECT * FROM ghost_signal.apple_notification_state WHERE subject_hash=$1 AND client_id=$2', [row.subject_hash, value.clientId]))[0];
      if (row.outcome === 'conflict') {
        // The incoming payload may name ANOTHER subject. Only the original
        // CURRENT security fence can be quarantined. Never hash/apply that
        // proposed replacement subject, or quarantine a superseding event.
        const originals = await tx.query(`SELECT * FROM ghost_signal.provider_security_fences
          WHERE provider='apple' AND scope=$1 AND event_hash=$2
          ORDER BY subject_hash LIMIT 2 FOR UPDATE`, [this.#options.scope, value.eventHash]);
        fresh();
        if (originals.length > 1) throw invalid();
        if (!originals.length) {
          // A legacy unbridged CURRENT security watermark cannot be silently
          // acknowledged: no reversible mapping exists for its original sub.
          if (state?.security_event_hash === value.eventHash) throw invalid();
        } else if (originals[0].conflicted !== true) {
          const original = originals[0], received = now();
          await tx.query(`UPDATE ghost_signal.provider_security_fences SET epoch=$4::uuid,conflicted=true,barrier_at=$5::timestamptz,
            expires_at=GREATEST(expires_at,$6::timestamptz) WHERE provider=$1 AND scope=$2 AND subject_hash=$3`,
          ['apple', this.#options.scope, original.subject_hash, randomUUID(), received.toISOString(), new Date(received.getTime() + PROVIDER_ATTESTATION_MS).toISOString()]);
        }
        fresh(); return;
      }
      if (value.kind !== 'consent-revoked' && value.kind !== 'account-deleted') { fresh(); return; }
      if (state?.security_event_hash !== value.eventHash) { fresh(); return; } // Older/equal permissive event.
      if (row.payload_digest !== value.digest || row.subject_hash !== inbox.subjectHash(value.subject)
        || state.security_kind !== value.kind || time(state.security_at) !== value.eventAt) throw invalid();
      const subject = this.#options.providerStore.subjectHash('apple', this.#options.scope, value.subject);
      if (!providerText(value.subject)) throw invalid();
      // Insert a nonauthorizing base epoch, then lock the same primary key used
      // by common bind/complete/decision. A concurrent read already holding its
      // share lock may commit before this event's linearization; later reads
      // see the new epoch/barrier and cannot admit that old attestation.
      const received = now();
      await tx.query(`INSERT INTO ghost_signal.provider_security_fences(provider,scope,subject_hash,epoch,expires_at)
        VALUES('apple',$1,$2,$3::uuid,$4::timestamptz) ON CONFLICT(provider,scope,subject_hash) DO NOTHING`,
      [this.#options.scope, subject, randomUUID(), new Date(received.getTime() + PROVIDER_ATTESTATION_MS).toISOString()]);
      const fence = (await tx.query("SELECT * FROM ghost_signal.provider_security_fences WHERE provider='apple' AND scope=$1 AND subject_hash=$2 FOR UPDATE", [this.#options.scope, subject]))[0];
      fresh(); if (!fence) throw invalid();
      const previous = fence.event_at === null ? null : time(fence.event_at);
      const newer = previous === null || value.eventAt > previous
        || value.eventAt === previous && value.kind === 'account-deleted' && fence.event_kind !== 'account-deleted';
      if (newer) {
        const barrier = now();
        await tx.query(`UPDATE ghost_signal.provider_security_fences SET epoch=$4::uuid,event_at=$5::timestamptz,event_kind=$6,
          event_hash=$7,barrier_at=$8::timestamptz,conflicted=$10,expires_at=GREATEST(expires_at,$9::timestamptz)
          WHERE provider=$1 AND scope=$2 AND subject_hash=$3`, ['apple', this.#options.scope, subject, randomUUID(),
        new Date(value.eventAt).toISOString(), value.kind, value.eventHash, barrier.toISOString(), new Date(barrier.getTime() + PROVIDER_ATTESTATION_MS).toISOString(), state.security_conflicted === true]);
      }
      // Duplicate/current watermark doesn't rotate, clear conflict or extend
      // any retention, including after a new proof in the current generation.
      fresh();
    }, { isolation: 'read committed' });
    budget.assert(); // A late COMMIT ACK is not a fresh response budget.
  }
}
