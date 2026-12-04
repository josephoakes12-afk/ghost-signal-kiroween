// Explicit Apple custody admission/recovery. No timer, worker installation,
// hosted flag, new pool, provider activation or public/private-item endpoint.
import { createHash, timingSafeEqual } from 'node:crypto';
import { AppleBudget } from './apple-budget.js';
import { AppleBoundedDatabase } from './apple-database.js';
import { AppleGrantCipher } from './apple-grants.js';
import { AppleGrantStore, retainedAppleResponseDeadline, type RetainedAppleResponse } from './apple-grant-store.js';
import { AppleProtocolClient } from './apple-protocol.js';
import { providerHash } from './provider-session-policy.js';
import { ApiError } from './types.js';

export const APPLE_CUSTODY_SLOTS = 4;
export const APPLE_OPERATIONS_BACKLOG_LIMIT = 64;
export const APPLE_OPERATIONS_STAGE_LAG_MS = 30 * 60_000;
export const APPLE_OPERATIONS_URGENT_MS = 24 * 3600_000;
export interface AppleCustodyLease { readonly kind?: never }
export type AppleOperationsIncident = Readonly<{ code: 'custody-retained' | 'custody-expired-manual-revoke' | 'capacity-exhausted' | 'maintenance-degraded'; active: number; retained: number; expired: number }>;
export interface AppleOperationsOptions {
  readonly database: AppleBoundedDatabase;
  readonly protocol: AppleProtocolClient;
  readonly cipher: AppleGrantCipher;
  readonly reservationSecret: string;
  readonly configurationHash: string;
  readonly scope: string;
  /** Fixed scalar-only synchronous observer. Never receives private material. */
  readonly onIncident: (incident: AppleOperationsIncident) => undefined;
  readonly clock?: () => Date;
}
interface Slot { handle?: RetainedAppleResponse; expiresAt?: number; recovering: boolean }
const leases = new WeakMap<object, AppleOperations>();
const configurations = new WeakMap<object, { database: AppleBoundedDatabase; protocol: AppleProtocolClient; cipher: AppleGrantCipher; reservation: Buffer; hash: string; scope: string }>();
const unavailable = () => new ApiError(503, 'APPLE_OPERATIONS_UNAVAILABLE', 'Apple sign-in recovery is temporarily unavailable. Please try again later.');
const invalid = () => new TypeError('Use the exact private Apple operations context.');
const digest = (key: string) => createHash('sha256').update('ghost-signal:apple:v1:operations-reservation\0').update(key).digest();
export function assertAppleOperations(operations: AppleOperations, expected: { database: AppleBoundedDatabase; protocol: AppleProtocolClient; cipher: AppleGrantCipher; reservationSecret: string; configurationHash: string; scope: string }): void {
  const configured = operations && configurations.get(operations);
  if (!configured || configured.database !== expected.database || configured.protocol !== expected.protocol || configured.cipher !== expected.cipher || configured.hash !== expected.configurationHash || configured.scope !== expected.scope
    || typeof expected.reservationSecret !== 'string' || !timingSafeEqual(configured.reservation, digest(expected.reservationSecret))) throw invalid();
}

export class AppleOperations {
  readonly #options: Readonly<AppleOperationsOptions>;
  readonly #slots = new Map<AppleCustodyLease, Slot>();
  #expired = 0;
  #observerFailures = 0;
  constructor(input: AppleOperationsOptions) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
    const values: Record<string, unknown> = Object.create(null);
    for (const key of Reflect.ownKeys(input)) {
      const d = Object.getOwnPropertyDescriptor(input, key);
      if (typeof key !== 'string' || !['database','protocol','cipher','reservationSecret','configurationHash','scope','onIncident','clock'].includes(key) || !d || !Object.hasOwn(d,'value')) throw invalid();
      values[key] = d.value;
    }
    if (!(values.database instanceof AppleBoundedDatabase) || !(values.protocol instanceof AppleProtocolClient) || !(values.cipher instanceof AppleGrantCipher)
      || typeof values.reservationSecret !== 'string' || Buffer.byteLength(values.reservationSecret) < 32 || Buffer.byteLength(values.reservationSecret) > 1024
      || !providerHash(values.configurationHash) || values.scope !== values.protocol.clientId || typeof values.onIncident !== 'function' || values.clock !== undefined && typeof values.clock !== 'function') throw invalid();
    this.#options = Object.freeze({ ...values }) as unknown as Readonly<AppleOperationsOptions>;
    configurations.set(this, { database: this.#options.database, protocol: this.#options.protocol, cipher: this.#options.cipher, reservation: digest(this.#options.reservationSecret), hash: this.#options.configurationHash, scope: this.#options.scope });
  }
  private now() { const date = this.#options.clock?.() ?? new Date(), ms = date instanceof Date ? date.getTime() : NaN; if (!Number.isSafeInteger(ms) || ms <= 0) throw unavailable(); return ms; }
  private store(budget: AppleBudget) { return new AppleGrantStore(this.#options.database.forBudget(budget), { cipher: this.#options.cipher, reservationSecret: this.#options.reservationSecret, responseCustody: true, clock: () => new Date(this.now()) }); }
  snapshot() {
    const retained = [...this.#slots.values()].filter(slot => slot.handle !== undefined).length;
    return Object.freeze({ active: this.#slots.size - retained, retained, expired: this.#expired, observerFailures: this.#observerFailures });
  }
  private incident(code: AppleOperationsIncident['code']) {
    const { active, retained, expired } = this.snapshot();
    try {
      const returned: unknown = this.#options.onIncident(Object.freeze({ code, active, retained, expired }));
      if (returned !== undefined) { if (returned && (typeof returned === 'object' || typeof returned === 'function')) void Promise.resolve(returned).catch(() => {}); throw invalid(); }
    } catch { this.#observerFailures = Math.min(1_000_000, this.#observerFailures + 1); }
  }
  private expire() {
    const now = this.now();
    for (const [lease, slot] of this.#slots) if (slot.handle && slot.expiresAt! <= now) {
      // Privacy expiry never means provider revocation. Record the incident
      // before releasing encrypted process material; failure blocks admission.
      this.#expired = Math.min(1_000_000, this.#expired + 1);
      this.incident('custody-expired-manual-revoke'); this.#slots.delete(lease);
    }
  }
  private expired(count: number) {
    if (count) { this.#expired = Math.min(1_000_000, this.#expired + count); this.incident('custody-expired-manual-revoke'); }
  }
  acquire(budget: AppleBudget): AppleCustodyLease {
    budget.assert(); this.expire();
    if (this.#slots.size >= APPLE_CUSTODY_SLOTS || this.#observerFailures || this.#expired) { this.incident('capacity-exhausted'); throw unavailable(); }
    const lease = Object.freeze(Object.create(null)) as AppleCustodyLease;
    leases.set(lease, this); this.#slots.set(lease, { recovering: false }); return lease;
  }
  retain(lease: AppleCustodyLease, handle: RetainedAppleResponse): undefined {
    const slot = leases.get(lease) === this ? this.#slots.get(lease) : undefined;
    if (!slot || slot.handle && slot.handle !== handle) throw invalid();
    const expiresAt = retainedAppleResponseDeadline(handle);
    // A slot was reserved before POST. No capacity test/eviction can discard
    // material here, and observer exceptions happen only AFTER private capture.
    slot.handle = handle; slot.expiresAt = expiresAt; this.incident('custody-retained'); this.expire(); return undefined;
  }
  finish(lease: AppleCustodyLease): void {
    if (leases.get(lease) !== this) throw invalid();
    const slot = this.#slots.get(lease); if (slot && !slot.handle) this.#slots.delete(lease);
  }
  private async recoverHeld(budget: AppleBudget, limit: number) {
    this.expire(); let recovered = 0, unresolved = 0;
    for (const [lease, slot] of this.#slots) {
      if (!slot.handle || slot.recovering || recovered + unresolved >= limit || budget.remaining() < 200) continue;
      const handle = slot.handle; slot.recovering = true;
      try {
        const result = await this.store(budget).compensateRetainedResponse(handle);
        if (this.#slots.get(lease) !== slot || slot.handle !== handle) continue;
        if (result.status === 'persistence-uncertain') { slot.handle = result.retained; unresolved++; }
        else { if (result.status === 'expired') { this.#expired = Math.min(1_000_000, this.#expired + 1); this.incident('custody-expired-manual-revoke'); } this.#slots.delete(lease); recovered++; }
      } catch { unresolved++; }
      finally { slot.recovering = false; }
    }
    return { recovered, unresolved };
  }
  /** Same warm instance may recover private handles with an explicitly bounded
   * NEW compensation-only budget. No flow completion, identity proof or code. */
  async health(budget: AppleBudget) {
    budget.assert(); await this.recoverHeld(budget, 2); budget.assert();
    const now = new Date(this.now()).toISOString();
    try {
      const row = (await this.#options.database.forBudget(budget).query(`SELECT
        (SELECT count(*)::int FROM(SELECT 1 FROM ghost_signal.apple_grant_responses WHERE expires_at>$1::timestamptz ORDER BY recover_after,operation_hash LIMIT 65)s) AS stages,
        (SELECT COALESCE(min(recover_after)<$1::timestamptz-interval '30 minutes',false) FROM ghost_signal.apple_grant_responses WHERE expires_at>$1::timestamptz) AS stages_late,
        (SELECT count(*)::int FROM(SELECT 1 FROM ghost_signal.apple_revocation_jobs WHERE expires_at>$1::timestamptz ORDER BY expires_at,grant_id LIMIT 65)j) AS jobs,
        (SELECT COALESCE(min(expires_at)<$1::timestamptz+interval '24 hours',false) FROM ghost_signal.apple_revocation_jobs WHERE expires_at>$1::timestamptz) AS jobs_urgent,
        EXISTS(SELECT 1 FROM ghost_signal.apple_grant_responses WHERE expires_at<=$1::timestamptz) OR EXISTS(SELECT 1 FROM ghost_signal.apple_revocation_jobs WHERE expires_at<=$1::timestamptz) AS expired,
        EXISTS(SELECT 1 FROM ghost_signal.apple_revocation_jobs WHERE client_id<>$2) AS foreign_client`, [now, this.#options.protocol.clientId]))[0];
      if (!row || typeof row.stages !== 'number' || typeof row.jobs !== 'number' || !Number.isInteger(row.stages) || !Number.isInteger(row.jobs) || row.stages < 0 || row.stages > 65 || row.jobs < 0 || row.jobs > 65
        || ['stages_late','jobs_urgent','expired','foreign_client'].some(key => typeof row[key] !== 'boolean')) throw unavailable();
      const local = this.snapshot(), ready = !local.retained && !local.observerFailures && !local.expired && row.stages <= 64 && row.jobs <= 64 && !row.stages_late && !row.jobs_urgent && !row.expired && !row.foreign_client;
      if (!ready) this.incident('maintenance-degraded'); budget.assert();
      return Object.freeze({ ready, ...this.snapshot(), stages: row.stages as number, jobs: row.jobs as number, stageLag: row.stages_late as boolean, urgentJobs: row.jobs_urgent as boolean, expiredMaterial: row.expired as boolean, foreignClient: row.foreign_client as boolean });
    } catch { this.incident('maintenance-degraded'); throw unavailable(); }
  }
  /** Caller is the authenticated scheduled/manual maintenance path. No internal
   * timer or orphan promise; leases are acquired one at a time with ACK reserve. */
  async tick(budget: AppleBudget) {
    try {
    budget.assert(); const held = await this.recoverHeld(budget, 2), store = this.store(budget);
    const stages = await store.recoverAbandonedResponses(2);
    const result = { heldRecovered: held.recovered, heldUnresolved: held.unresolved, stagesCompensated: stages.compensated, stagesReconciled: stages.attached, stagesExpired: stages.expired, revoked: 0, retry: 0, unresolved: 0, expiredOperations: 0, expiredJobs: 0 };
    this.expired(stages.expired);
    for (let i = 0; i < 2 && budget.remaining() >= 2000; i++) {
      const jobs = await store.leaseRevocations(1); if (!jobs.length) break; const job = jobs[0]; let revoked = false;
      try {
        if (job.grant.clientId !== this.#options.protocol.clientId) throw unavailable();
        const token = this.#options.cipher.openForRevocation(job.grant);
        await this.#options.protocol.revokeRefreshToken(token, budget.child(3000, 1000)); revoked = true;
      } catch { /* Provider outage/foreign material never means revoked. */ }
      try { const acknowledged = await store.finishRevocation(job.grant.grantId, job.leaseId, revoked ? 'revoked' : 'retry'); if (acknowledged) result[revoked ? 'revoked' : 'retry']++; else result.unresolved++; }
      catch { result.unresolved++; }
    }
    if (budget.remaining() >= 500) {
      const expired = await store.cleanup(); result.expiredOperations = expired.operations; result.expiredJobs = expired.jobs;
      this.expired(expired.jobs);
    }
    if (result.heldUnresolved || result.unresolved) this.incident('maintenance-degraded');
    budget.assert(); return Object.freeze(result);
    } catch { this.incident('maintenance-degraded'); throw unavailable(); }
  }
}
