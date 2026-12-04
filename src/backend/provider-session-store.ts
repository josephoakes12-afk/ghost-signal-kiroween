// Inactive private intent/attestation storage. No routes/provider calls/actions.
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import {ApiError} from './types.js';
import type { PostgresDatabase, PostgresQuery } from './postgres-database.js';
import {
  PROVIDER_ATTESTATION_MS, PROVIDER_INTENT_MS, PROVIDER_INTENT_RETENTION_MS,
  PROVIDER_MAX_HOURLY_INTENTS, PROVIDER_MAX_LIVE_INTENTS, providerChallengeHash,
  providerHash, providerInvalid, providerName, providerSessionDecision, providerText, providerTime, providerUuid,
  readProviderAccountAuthority, readVerifiedProviderSessionProof,
  type ProviderSecurityFence, type ProviderSessionAttestation, type SessionProvider, type VerifiedProviderSessionProof,
} from './provider-session-policy.js';

type Database = Pick<PostgresDatabase, 'query' | 'withTransaction'>;
/** PURE captured-context/identity guard; bootstrap must not require the policy
 * that this operation is establishing. It must never claim/name/import/erase.
 * Store methods prelock the known canonical account before this guard; it then
 * follows canonical player/installation ordering and verifies captured context.
 * A BFF context-only check without its expected user/session checks is not proof. */
export type ProviderIdentityGuard = (tx: PostgresQuery) => Promise<void>;
export interface ProviderIntentConfiguration {
  contextHash: string; provider: SessionProvider; audience: string; configurationHash: string;
  kind: 'native_nonce' | 'bff_pkce'; pkceChallenge?: string;
}
export interface ProviderIntentOwner {
  userId: string; sessionId?: string; identityId:string; provider: SessionProvider; audience: string;
  configurationHash: string; subject: string; scope: string;
}
type Phase = 'created' | 'bound' | 'may_have_sent' | 'completed' | 'uncertain' | 'cancelled';
export type NativeProviderStatus=Readonly<{status:'expired'|'cancelled'|'uncertain'|'verified'|'mismatch'}|{status:'pending';serverTime:number;commitExpiresAt:number}>;
export type ProviderStatusPrincipal=Readonly<{userId:string;sessionId:string;accessExpiresAt:number}>;
const time = (value: unknown) => value instanceof Date ? value.getTime() : Date.parse(String(value));
const checkGuard = (guard: ProviderIdentityGuard) => { if (typeof guard !== 'function') throw providerInvalid(); };
function owner(value: ProviderIntentOwner): ProviderIntentOwner {
  if (!value || !providerUuid(value.userId) || !providerUuid(value.identityId) || (value.sessionId !== undefined && !providerUuid(value.sessionId))
    || !providerName(value.provider) || !providerText(value.audience) || !providerHash(value.configurationHash)
    || !providerText(value.subject) || !providerText(value.scope)) throw providerInvalid();
  return { userId: value.userId, identityId:value.identityId, ...(value.sessionId === undefined ? {} : { sessionId: value.sessionId }), provider: value.provider,
    audience: value.audience, configurationHash: value.configurationHash, subject: value.subject, scope: value.scope };
}
function attestation(row: Record<string, unknown>): ProviderSessionAttestation {
  return { userId: String(row.user_id), sessionId: String(row.session_id), provider: row.provider as SessionProvider,
    audience: String(row.audience), configurationHash: String(row.configuration_hash), subjectHash: String(row.subject_hash),
    scope: String(row.scope), epoch: String(row.epoch), verifiedAt: time(row.verified_at), expiresAt: time(row.expires_at),
    ...(typeof row.identity_binding_hash==='string'?{identityBindingHash:row.identity_binding_hash}:{}) };
}
function fence(row: Record<string, unknown>): ProviderSecurityFence {
  return { provider: row.provider as SessionProvider, scope: String(row.scope), subjectHash: String(row.subject_hash),
    epoch: String(row.epoch), barrierAt: row.barrier_at === null ? null : time(row.barrier_at), conflicted: row.conflicted === true, expiresAt: time(row.expires_at) };
}

export class ProviderSessionStore {
  readonly #key: Buffer;
  readonly #clock: () => Date;
  constructor(private readonly database: Database, options: { bindingSecret: string; clock?: () => Date }) {
    if (!database || typeof database.query !== 'function' || typeof database.withTransaction !== 'function'
      || typeof options?.bindingSecret !== 'string' || Buffer.byteLength(options.bindingSecret) < 32 || Buffer.byteLength(options.bindingSecret) > 1024
      || (options.clock !== undefined && typeof options.clock !== 'function')) throw new TypeError('Private provider storage needs transactional storage and a dedicated stable key.');
    this.#key = createHash('sha256').update('ghost-signal:provider-session:v1:key\0').update(options.bindingSecret).digest();
    this.#clock = options.clock ?? (() => new Date());
  }
  private now() { const value = this.#clock(); providerTime(value); return value; }
  private async prelockAccount(tx: PostgresQuery, userId: string, requirePresent = true) {
    if (!providerUuid(userId)) throw providerInvalid();
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['gs-account:supabase:' + userId]);
    const present=await readProviderAccountAuthority(tx,userId);
    if(requirePresent&&!present)throw providerInvalid();return present!==null;
  }
  subjectHash(provider: SessionProvider, scope: string, subject: string): string {
    if (!providerName(provider) || !providerText(scope) || !providerText(subject)) throw providerInvalid();
    return createHmac('sha256', this.#key).update('subject\0').update(JSON.stringify([provider, scope, subject])).digest('hex');
  }
  private identityBinding(value:Pick<ProviderIntentOwner,'userId'|'provider'|'identityId'|'subject'>):string{
    if(!providerUuid(value.userId)||!providerUuid(value.identityId)||!providerName(value.provider)||!providerText(value.subject))throw providerInvalid();
    return createHmac('sha256',this.#key).update('identity-binding\0').update(JSON.stringify([value.userId,value.provider,value.identityId,value.subject])).digest('hex');
  }
  private async assertCurrentIdentity(tx:PostgresQuery,value:ProviderIntentOwner){
    const current=await readProviderAccountAuthority(tx,value.userId,value.sessionId,value.provider);
    if(!current?.accountActive||!current.confirmed||current.identityId!==value.identityId||current.subject!==value.subject
      ||value.sessionId!==undefined&&(!current.live||current.methods.some(x=>['recovery','otp','magiclink'].includes(x))))throw providerInvalid();
    return current;
  }
  private ticketHash(ticket: string) {
    if (typeof ticket !== 'string' || !/^gspi1\.[A-Za-z0-9_-]{43}$/.test(ticket)
      || Buffer.from(ticket.slice(6), 'base64url').toString('base64url') !== ticket.slice(6)) throw providerInvalid();
    return createHash('sha256').update('ghost-signal:provider-session:v1:intent\0').update(ticket).digest('hex');
  }
  private async row(tx: PostgresQuery, ticket: string, contextHash: string) {
    if (!providerHash(contextHash)) throw providerInvalid();
    const hash = this.ticketHash(ticket), row = (await tx.query('SELECT * FROM ghost_signal.provider_auth_intents WHERE intent_hash=$1 FOR UPDATE', [hash]))[0];
    if (!row || row.context_hash !== contextHash) throw providerInvalid();
    return { hash, row };
  }
  private deadline(row: Record<string, unknown>, now: Date) {
    const ms = providerTime(now), created = time(row.created_at);
    if (created > ms || time(row.commit_expires_at) !== created + PROVIDER_INTENT_MS || time(row.commit_expires_at) <= ms
      || time(row.expires_at) !== created + PROVIDER_INTENT_RETENTION_MS) throw providerInvalid();
  }
  /** Context must be a real existing guest/install or HttpOnly BFF flow. The
   * guard is rechecked after the context lock; quotas count retained rows. */
  async issue(input: ProviderIntentConfiguration, guard: ProviderIdentityGuard) {
    checkGuard(guard);
    if (!input || !providerHash(input.contextHash) || !providerName(input.provider) || !providerText(input.audience)
      || !providerHash(input.configurationHash) || !['native_nonce', 'bff_pkce'].includes(input.kind)
      || (input.kind === 'native_nonce' ? input.pkceChallenge !== undefined : typeof input.pkceChallenge !== 'string'
        || !/^[A-Za-z0-9_-]{43}$/.test(input.pkceChallenge) || Buffer.from(input.pkceChallenge, 'base64url').toString('base64url') !== input.pkceChallenge)) throw providerInvalid();
    const captured = { ...input }, challenge = input.kind === 'native_nonce' ? randomBytes(32).toString('base64url') : input.pkceChallenge!;
    const ticket = 'gspi1.' + randomBytes(32).toString('base64url'), hash = this.ticketHash(ticket);
    return this.database.withTransaction(async tx => {
      await guard(tx);
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['gs-provider-context:' + captured.contextHash]);
      await guard(tx); const now = this.now();
      const counts = (await tx.query(`SELECT count(*) FILTER(WHERE created_at>$2::timestamptz-interval '1 hour') AS hourly,
        count(*) FILTER(WHERE commit_expires_at>$2::timestamptz AND phase IN ('created','bound','may_have_sent')) AS live
        FROM ghost_signal.provider_auth_intents WHERE context_hash=$1`, [captured.contextHash, now.toISOString()]))[0];
      if (Number(counts.hourly) >= PROVIDER_MAX_HOURLY_INTENTS || Number(counts.live) >= PROVIDER_MAX_LIVE_INTENTS) throw new ApiError(429,'AUTH_RATE_LIMITED','Please wait before starting another sign-in.');
      await tx.query(`INSERT INTO ghost_signal.provider_auth_intents
        (intent_hash,context_hash,provider,audience,configuration_hash,challenge_hash,kind,phase,created_at,commit_expires_at,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,'created',$8::timestamptz,$9::timestamptz,$10::timestamptz)`,
      [hash, captured.contextHash, captured.provider, captured.audience, captured.configurationHash, providerChallengeHash(challenge), captured.kind,
        now.toISOString(), new Date(now.getTime() + PROVIDER_INTENT_MS).toISOString(), new Date(now.getTime() + PROVIDER_INTENT_RETENTION_MS).toISOString()]);
      return { ticket, ...(captured.kind === 'native_nonce' ? { nonce: challenge } : {}), commitExpiresAt: new Date(now.getTime() + PROVIDER_INTENT_MS).toISOString() };
    }, { isolation: 'read committed' });
  }
  /** Cheap private bootstrap rejection BEFORE remote identity/JWKS work. This
   * is no authorization; binding/completion recheck all mutable state later. */
  async inspect(ticket: string, expected: Omit<ProviderIntentConfiguration, 'pkceChallenge'> & { challengeHash: string }, guard: ProviderIdentityGuard) {
    checkGuard(guard);
    if (!expected || !providerHash(expected.contextHash) || !providerName(expected.provider) || !providerText(expected.audience)
      || !providerHash(expected.configurationHash) || !providerHash(expected.challengeHash) || !['native_nonce', 'bff_pkce'].includes(expected.kind)) throw providerInvalid();
    const hash = this.ticketHash(ticket);
    return this.database.withTransaction(async tx => {
      await guard(tx);
      const row = (await tx.query('SELECT * FROM ghost_signal.provider_auth_intents WHERE intent_hash=$1', [hash]))[0];
      await guard(tx); const now = this.now();
      if (!row || row.context_hash !== expected.contextHash || row.provider !== expected.provider || row.audience !== expected.audience
        || row.configuration_hash !== expected.configurationHash || row.kind !== expected.kind || row.challenge_hash !== expected.challengeHash
        || time(row.expires_at) <= now.getTime()) throw providerInvalid();
      if (row.phase !== 'completed'&&row.phase!=='cancelled') this.deadline(row, now);
      if(time(row.created_at)>now.getTime()||time(row.expires_at)!==time(row.created_at)+PROVIDER_INTENT_RETENTION_MS)throw providerInvalid();
      return Object.freeze({ phase: row.phase as Phase });
    }, { isolation: 'read committed' });
  }
  /** Cancels only the unconsumed SERVER PROOF intent. A native SDK grant may
   * already have been sent outside this server; cancellation says nothing
   * about its session/account or permission to clear the client's journal. */
  async cancelBeforeSend(ticket:string,expected:Omit<ProviderIntentConfiguration,'pkceChallenge'>&{challengeHash:string},guard:ProviderIdentityGuard,principal?:ProviderStatusPrincipal){
    checkGuard(guard);
    if(!expected||!providerHash(expected.contextHash)||!providerName(expected.provider)||!providerText(expected.audience)
      ||!providerHash(expected.configurationHash)||!providerHash(expected.challengeHash)||!['native_nonce','bff_pkce'].includes(expected.kind)
      ||principal&&(!providerUuid(principal.userId)||!providerUuid(principal.sessionId)||!Number.isSafeInteger(principal.accessExpiresAt)||principal.accessExpiresAt<=0))throw providerInvalid();
    const hash=this.ticketHash(ticket),captured={...expected},identity=principal?Object.freeze({...principal}):undefined;
    return this.database.withTransaction(async tx=>{
      // Peek only immutable binding, never hold intent before canonical account.
      const peek=(await tx.query('SELECT user_id,session_id,context_hash,provider,audience,configuration_hash,kind,challenge_hash FROM ghost_signal.provider_auth_intents WHERE intent_hash=$1',[hash]))[0];
      // Refuse a borrowed context before locking somebody else's account.
      if(!peek||peek.context_hash!==captured.contextHash||peek.provider!==captured.provider||peek.audience!==captured.audience
        ||peek.configuration_hash!==captured.configurationHash||peek.kind!==captured.kind||peek.challenge_hash!==captured.challengeHash
        ||peek.user_id!==null&&!providerUuid(peek.user_id))throw providerInvalid();
      const userId=peek.user_id as string|null;
      if(identity&&userId!==null&&(userId!==identity.userId||peek.session_id!==null&&peek.session_id!==identity.sessionId))throw new ApiError(409,'PLAYER_CHANGED','The saved provider session changed. Reconnect before continuing.');
      if(identity||userId!==null)await this.prelockAccount(tx,identity?.userId??userId!,false);
      await guard(tx);const{row}=await this.row(tx,ticket,captured.contextHash);
      if(row.user_id!==userId||row.provider!==captured.provider||row.audience!==captured.audience||row.configuration_hash!==captured.configurationHash
        ||row.kind!==captured.kind||row.challenge_hash!==captured.challengeHash)throw providerInvalid();
      await guard(tx);const now=this.now();
      if(identity&&identity.accessExpiresAt<=now.getTime())throw new ApiError(401,'AUTH_SESSION_INVALID','Sign in again to reconnect your account.');
      if(identity&&row.user_id!==null&&(row.user_id!==identity.userId||row.session_id!==null&&row.session_id!==identity.sessionId))throw new ApiError(409,'PLAYER_CHANGED','The saved provider session changed. Reconnect before continuing.');
      if(time(row.created_at)>now.getTime()||time(row.expires_at)<=now.getTime()||time(row.expires_at)!==time(row.created_at)+PROVIDER_INTENT_RETENTION_MS)throw providerInvalid();
      if(row.phase==='cancelled')return{status:'cancelled' as const,scope:'proof-intent' as const};
      if(!['created','bound'].includes(String(row.phase)))throw new ApiError(409,'PROVIDER_PROOF_UNCERTAIN','Check the saved provider request before starting again.');
      this.deadline(row,now);
      await tx.query("UPDATE ghost_signal.provider_auth_intents SET phase='cancelled' WHERE intent_hash=$1 AND phase IN ('created','bound')",[hash]);
      return{status:'cancelled' as const,scope:'proof-intent' as const};
    },{isolation:'read committed'});
  }
  /** Native reconciliation only. No IDs/subject/token leave this private
   * boundary. Missing/expired is never proof of Auth or deletion. */
  async nativeStatus(ticket:string,expected:Omit<ProviderIntentConfiguration,'pkceChallenge'>&{challengeHash:string},guard:ProviderIdentityGuard,principal?:ProviderStatusPrincipal):Promise<NativeProviderStatus>{
    if(expected.kind!=='native_nonce')throw providerInvalid();
    return this.proofStatus(ticket,expected,guard,principal);
  }
  /** Same exact current-attestation check for the trusted BFF cookie handoff. */
  async bffStatus(ticket:string,expected:Omit<ProviderIntentConfiguration,'pkceChallenge'>&{challengeHash:string},guard:ProviderIdentityGuard,principal:ProviderStatusPrincipal):Promise<NativeProviderStatus>{
    if(expected.kind!=='bff_pkce')throw providerInvalid();
    return this.proofStatus(ticket,expected,guard,principal);
  }
  private async proofStatus(ticket:string,expected:Omit<ProviderIntentConfiguration,'pkceChallenge'>&{challengeHash:string},guard:ProviderIdentityGuard,principal?:ProviderStatusPrincipal):Promise<NativeProviderStatus>{
    checkGuard(guard);
    if(!expected||!providerHash(expected.contextHash)||!providerName(expected.provider)||!providerText(expected.audience)||!providerHash(expected.configurationHash)||!providerHash(expected.challengeHash)||!['native_nonce','bff_pkce'].includes(expected.kind)
      ||principal!==undefined&&(!providerUuid(principal.userId)||!providerUuid(principal.sessionId)||!Number.isSafeInteger(principal.accessExpiresAt)||principal.accessExpiresAt<=0))throw providerInvalid();
    const captured={...expected},identity=principal?Object.freeze({...principal}):undefined,hash=this.ticketHash(ticket);
    return this.database.withTransaction(async tx=>{
      const peek=(await tx.query('SELECT * FROM ghost_signal.provider_auth_intents WHERE intent_hash=$1',[hash]))[0];
      if(!peek||peek.context_hash!==captured.contextHash||peek.provider!==captured.provider||peek.audience!==captured.audience||peek.configuration_hash!==captured.configurationHash||peek.kind!==captured.kind||peek.challenge_hash!==captured.challengeHash){await guard(tx);return{status:'expired'};}
      if(peek.user_id!==null&&!providerUuid(peek.user_id)||peek.session_id!==null&&!providerUuid(peek.session_id))throw providerInvalid();
      if(identity&&peek.user_id!==null&&(peek.user_id!==identity.userId||peek.session_id!==null&&peek.session_id!==identity.sessionId))return{status:'mismatch'};
      const userId=identity?.userId??peek.user_id;
      if(userId!==null)await this.prelockAccount(tx,userId,false);
      await guard(tx);
      const{row}=await this.row(tx,ticket,captured.contextHash);
      if(row.user_id!==peek.user_id||row.session_id!==peek.session_id||row.provider!==captured.provider||row.audience!==captured.audience||row.configuration_hash!==captured.configurationHash||row.kind!==captured.kind||row.challenge_hash!==captured.challengeHash)return{status:'mismatch'};
      await guard(tx);let now=this.now();
      if(time(row.created_at)>now.getTime()||time(row.expires_at)!==time(row.created_at)+PROVIDER_INTENT_RETENTION_MS||time(row.commit_expires_at)!==time(row.created_at)+PROVIDER_INTENT_MS)throw providerInvalid();
      if(time(row.expires_at)<=now.getTime())return{status:'expired'};
      if(row.phase==='completed'){
        if(!identity)return{status:'uncertain'};
        const saved=(await tx.query('SELECT intent_hash,evidence_hash FROM ghost_signal.provider_session_attestations WHERE user_id=$1::uuid AND session_id=$2::uuid',[identity.userId,identity.sessionId]))[0];
        if(saved?.intent_hash!==hash||saved.evidence_hash!==row.evidence_hash)return{status:'uncertain'};
        // Context checks hold the same canonical locks before final facts/fence
        // work. Exact scalar deadlines are then sampled after that last wait.
        await guard(tx);const final=await this.decision(tx,identity.userId,identity.sessionId,captured.configurationHash);
        // Policy can wait on a fence while this installation's own deadline
        // passes. Repeat only the already-captured pure context after that wait.
        await guard(tx);now=this.now();
        if(identity.accessExpiresAt<=now.getTime())throw new ApiError(401,'AUTH_SESSION_INVALID','Sign in again to reconnect your account.');
        return{status:final==='admit-provider'&&time(row.expires_at)>now.getTime()?'verified':'uncertain'};
      }
      if(row.phase==='cancelled')return{status:'cancelled'};
      if(time(row.commit_expires_at)<=now.getTime())return{status:'expired'};
      if(row.phase==='uncertain')return{status:'uncertain'};
      if(!['created','bound','may_have_sent'].includes(String(row.phase)))throw providerInvalid();
      return{status:'pending',serverTime:now.getTime(),commitExpiresAt:time(row.commit_expires_at)};
    },{isolation:'read committed'});
  }
  private async lockedFence(tx: PostgresQuery, value: ProviderIntentOwner, create: boolean): Promise<Record<string, unknown>> {
    const subject = this.subjectHash(value.provider, value.scope, value.subject), now = this.now();
    if (create) await tx.query(`INSERT INTO ghost_signal.provider_security_fences(provider,scope,subject_hash,epoch,expires_at)
      VALUES($1,$2,$3,$4::uuid,$5::timestamptz) ON CONFLICT(provider,scope,subject_hash) DO NOTHING`,
    [value.provider, value.scope, subject, randomUUID(), new Date(now.getTime() + PROVIDER_ATTESTATION_MS).toISOString()]);
    let row = (await tx.query('SELECT * FROM ghost_signal.provider_security_fences WHERE provider=$1 AND scope=$2 AND subject_hash=$3 FOR UPDATE',
      [value.provider, value.scope, subject]))[0];
    // An expired fence never maps to epoch zero. A newly verified intent can
    // allocate a random epoch only after its full retention has elapsed.
    const fresh = this.now();
    if (row && create && time(row.expires_at) <= fresh.getTime()) {
      row = (await tx.query(`UPDATE ghost_signal.provider_security_fences SET epoch=$4::uuid,event_at=NULL,event_kind=NULL,
        event_hash=NULL,barrier_at=NULL,conflicted=false,expires_at=$5::timestamptz
        WHERE provider=$1 AND scope=$2 AND subject_hash=$3 RETURNING *`,
      [value.provider, value.scope, subject, randomUUID(), new Date(fresh.getTime() + PROVIDER_ATTESTATION_MS).toISOString()]))[0];
    }
    if (!row || row.conflicted !== false || time(row.expires_at) <= this.now().getTime()) throw providerInvalid();
    return row;
  }
  private assertBinding(row: Record<string, unknown>, value: ProviderIntentOwner, subject: string) {
    if (row.provider !== value.provider || row.audience !== value.audience || row.configuration_hash !== value.configurationHash
      || row.user_id !== value.userId || row.subject_hash !== subject || row.scope !== value.scope
      ||row.identity_binding_hash!==this.identityBinding(value)
      || (row.session_id !== null && row.session_id !== value.sessionId)) throw providerInvalid();
  }
  /** Native binds U/S before Apple exchange. BFF may bind expected U with S
   * absent; only exact known SDK exchange proof can supply S on completion. */
  async bind(ticket: string, contextHash: string, input: ProviderIntentOwner, guard: ProviderIdentityGuard, expectedKind?: ProviderIntentConfiguration['kind']) {
    const value = owner(input); checkGuard(guard);
    if (expectedKind !== undefined && !['native_nonce', 'bff_pkce'].includes(expectedKind)) throw providerInvalid();
    return this.database.withTransaction(async tx => {
      await this.prelockAccount(tx, value.userId); await guard(tx); const { row, hash } = await this.row(tx, ticket, contextHash);
      if (row.provider !== value.provider || row.audience !== value.audience || row.configuration_hash !== value.configurationHash
        || (expectedKind !== undefined && row.kind !== expectedKind) || (row.kind === 'native_nonce' && !value.sessionId)) throw providerInvalid();
      const f = await this.lockedFence(tx, value, row.phase === 'created');
      await guard(tx);await this.assertCurrentIdentity(tx,value); this.deadline(row, this.now());
      if (f.barrier_at !== null && time(row.created_at) <= time(f.barrier_at)) throw providerInvalid();
      const subject = this.subjectHash(value.provider, value.scope, value.subject);
      if (row.phase !== 'created') { this.assertBinding(row, value, subject); if (row.epoch !== f.epoch) throw providerInvalid(); return { phase: row.phase as Phase }; }
      await tx.query(`UPDATE ghost_signal.provider_auth_intents SET phase='bound',user_id=$2::uuid,session_id=$3::uuid,
        subject_hash=$4,scope=$5,epoch=$6::uuid,identity_binding_hash=$7 WHERE intent_hash=$1`, [hash, value.userId, value.sessionId ?? null, subject, value.scope, f.epoch,this.identityBinding(value)]);
      return { phase: 'bound' as const };
    }, { isolation: 'read committed' });
  }
  /** One committed authorization to send. Any duplicate/uncertain reply requires
   * reconciliation/fresh sign-in, never a blind repeat of the one-use exchange. */
  async markMayHaveSent(ticket: string, contextHash: string, input: ProviderIntentOwner, guard: ProviderIdentityGuard) {
    const value = owner(input); checkGuard(guard);
    return this.database.withTransaction(async tx => {
      await this.prelockAccount(tx, value.userId); await guard(tx); const { row, hash } = await this.row(tx, ticket, contextHash);
      this.assertBinding(row, value, this.subjectHash(value.provider, value.scope, value.subject));
      const f = await this.lockedFence(tx, value, false);
      await guard(tx);await this.assertCurrentIdentity(tx,value); this.deadline(row, this.now());
      if (row.epoch !== f.epoch || (f.barrier_at !== null && time(row.created_at) <= time(f.barrier_at))) throw providerInvalid();
      if (row.phase !== 'bound') return { exchangeAllowed: false, phase: row.phase as Phase };
      await tx.query("UPDATE ghost_signal.provider_auth_intents SET phase='may_have_sent' WHERE intent_hash=$1", [hash]);
      return { exchangeAllowed: true, phase: 'may_have_sent' as const };
    }, { isolation: 'read committed' });
  }
  async markUncertain(ticket: string, contextHash: string): Promise<void> {
    await this.database.withTransaction(async tx => {
      const { row, hash } = await this.row(tx, ticket, contextHash);
      if (row.phase === 'may_have_sent') await tx.query("UPDATE ghost_signal.provider_auth_intents SET phase='uncertain' WHERE intent_hash=$1", [hash]);
    }, { isolation: 'read committed' });
  }
  /** The proof capability must already exist before SQL; this method never
   * calls a provider. Known completion can reconcile only the exact U/S/evidence. */
  async complete(ticket: string, contextHash: string, proof: VerifiedProviderSessionProof, guard: ProviderIdentityGuard) {
    const claims = readVerifiedProviderSessionProof(proof), value = owner(claims); checkGuard(guard);
    return this.database.withTransaction(async tx => {
      await this.prelockAccount(tx, value.userId); await guard(tx); const { row, hash } = await this.row(tx, ticket, contextHash);
      this.assertBinding(row, value, this.subjectHash(value.provider, value.scope, value.subject));
      // Serialize exact-session replacements and take every possible row wait
      // before the final pure identity/facts checks.
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['gs-provider-session:' + claims.userId + ':' + claims.sessionId]);
      await tx.query('SELECT session_id FROM ghost_signal.provider_session_attestations WHERE user_id=$1::uuid AND session_id=$2::uuid FOR UPDATE', [claims.userId, claims.sessionId]);
      const f = await this.lockedFence(tx, value, false);
      await guard(tx);
      const facts = await this.assertCurrentIdentity(tx,value);
      const now = this.now(); readVerifiedProviderSessionProof(proof);
      if (!facts.live || !facts.confirmed || facts.methods.some(x => ['recovery', 'otp', 'magiclink'].includes(x))) throw providerInvalid();
      if (time(row.expires_at) <= now.getTime()) throw providerInvalid();
      if (row.epoch !== f.epoch || (f.barrier_at !== null && time(row.created_at) <= time(f.barrier_at))
        || row.challenge_hash !== claims.challengeHash || claims.issuedAt < time(row.created_at) - 60_000 || claims.issuedAt > now.getTime() + 60_000) throw providerInvalid();
      if (row.phase === 'completed') {
        const existing = (await tx.query('SELECT intent_hash,evidence_hash,session_id FROM ghost_signal.provider_session_attestations WHERE user_id=$1::uuid AND session_id=$2::uuid', [claims.userId, claims.sessionId]))[0];
        if (row.evidence_hash !== claims.evidenceHash || row.session_id !== claims.sessionId || existing?.intent_hash !== hash || existing.evidence_hash !== claims.evidenceHash) throw providerInvalid();
        return { status: 'completed' as const };
      }
      this.deadline(row, now);
      if (row.phase !== 'may_have_sent') throw providerInvalid();
      const expires = new Date(now.getTime() + PROVIDER_ATTESTATION_MS);
      await tx.query(`INSERT INTO ghost_signal.provider_session_attestations
        (user_id,session_id,provider,audience,configuration_hash,subject_hash,scope,epoch,intent_hash,evidence_hash,verified_at,expires_at,identity_binding_hash)
        VALUES($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8::uuid,$9,$10,$11::timestamptz,$12::timestamptz,$13)
        ON CONFLICT(user_id,session_id) DO UPDATE SET provider=EXCLUDED.provider,audience=EXCLUDED.audience,configuration_hash=EXCLUDED.configuration_hash,
          subject_hash=EXCLUDED.subject_hash,scope=EXCLUDED.scope,epoch=EXCLUDED.epoch,intent_hash=EXCLUDED.intent_hash,
          evidence_hash=EXCLUDED.evidence_hash,verified_at=EXCLUDED.verified_at,expires_at=EXCLUDED.expires_at,identity_binding_hash=EXCLUDED.identity_binding_hash`,
      [claims.userId, claims.sessionId, claims.provider, claims.audience, claims.configurationHash, row.subject_hash, claims.scope, row.epoch,
        hash, claims.evidenceHash, now.toISOString(), expires.toISOString(),this.identityBinding(value)]);
      await tx.query(`UPDATE ghost_signal.provider_auth_intents SET phase='completed',session_id=$2::uuid,evidence_hash=$3,completed_at=$4::timestamptz WHERE intent_hash=$1`, [hash, claims.sessionId, claims.evidenceHash, now.toISOString()]);
      await tx.query('UPDATE ghost_signal.provider_security_fences SET expires_at=GREATEST(expires_at,$4::timestamptz) WHERE provider=$1 AND scope=$2 AND subject_hash=$3', [claims.provider, claims.scope, row.subject_hash, expires.toISOString()]);
      return { status: 'completed' as const };
    }, { isolation: 'read committed' });
  }
  /** Read in caller's canonical final transaction; no hidden identity cache. */
  async decision(tx: PostgresQuery, userId: string, sessionId: string, configurationHash: string) {
    if (!providerUuid(userId) || !providerUuid(sessionId) || !providerHash(configurationHash)) throw providerInvalid();
    const transaction = (await tx.query("SELECT current_setting('transaction_isolation') AS isolation,txid_current()::text AS transaction"))[0];
    if (transaction?.isolation !== 'read committed' || typeof transaction.transaction !== 'string') throw new TypeError('Provider policy requires one READ COMMITTED transaction.');
    if(!await this.prelockAccount(tx,userId,false))return'invalid' as const;
    const row = (await tx.query('SELECT * FROM ghost_signal.provider_session_attestations WHERE user_id=$1::uuid AND session_id=$2::uuid', [userId, sessionId]))[0];
    const toFacts=(f:Awaited<ReturnType<typeof readProviderAccountAuthority>>)=>f?{userId,sessionId,live:f.live,confirmed:f.confirmed,methods:f.methods}:null;
    if (!row) return providerSessionDecision(toFacts(await readProviderAccountAuthority(tx, userId, sessionId,undefined,transaction.transaction)), configurationHash, this.now());
    if(!providerName(row.provider))throw providerInvalid();
    const f = (await tx.query('SELECT * FROM ghost_signal.provider_security_fences WHERE provider=$1 AND scope=$2 AND subject_hash=$3 FOR SHARE', [row.provider, row.scope, row.subject_hash]))[0];
    // Auth facts follow the last additional DB read too. No caller awaits a new
    // blocking lock between this final read and its protected work.
    const current=await readProviderAccountAuthority(tx,userId,sessionId,row.provider,transaction.transaction);
    const binding=current?.identityId&&current.subject?this.identityBinding({userId,provider:row.provider,identityId:current.identityId,subject:current.subject}):undefined;
    return providerSessionDecision(toFacts(current), configurationHash, this.now(), attestation(row), f ? fence(f) : undefined,binding);
  }
  /** Trusted canonical erase hook only; prelocks SAME account in its RC TX.
   * This serializes its attestation->intent suffix against completion's
   * intent->attestation suffix. No Auth deletion/network. */
  async eraseAccountProofs(tx: PostgresQuery, userId: string) {
    if (!providerUuid(userId)) throw providerInvalid();
    await this.prelockAccount(tx, userId, false);
    await tx.query('DELETE FROM ghost_signal.provider_session_attestations WHERE user_id=$1::uuid', [userId]);
    await tx.query('DELETE FROM ghost_signal.provider_auth_intents WHERE user_id=$1::uuid', [userId]);
  }
  /** Inactive trusted bounded cleanup. No automatic hook or Auth-row sweep. */
  async cleanup(): Promise<{ intents: number; attestations: number; fences: number }> {
    return this.database.withTransaction(async tx => {
      const now = this.now().toISOString();
      const intents = await tx.query(`DELETE FROM ghost_signal.provider_auth_intents WHERE intent_hash IN
        (SELECT intent_hash FROM ghost_signal.provider_auth_intents WHERE expires_at<=$1::timestamptz ORDER BY expires_at,intent_hash LIMIT 1000 FOR UPDATE SKIP LOCKED) RETURNING intent_hash`, [now]);
      const attestations = await tx.query(`DELETE FROM ghost_signal.provider_session_attestations WHERE (user_id,session_id) IN
        (SELECT user_id,session_id FROM ghost_signal.provider_session_attestations WHERE expires_at<=$1::timestamptz ORDER BY expires_at,session_id LIMIT 1000 FOR UPDATE SKIP LOCKED) RETURNING session_id`, [now]);
      const fences = await tx.query(`DELETE FROM ghost_signal.provider_security_fences f WHERE (provider,scope,subject_hash) IN
        (SELECT provider,scope,subject_hash FROM ghost_signal.provider_security_fences f WHERE expires_at<=$1::timestamptz
          AND NOT EXISTS(SELECT 1 FROM ghost_signal.provider_session_attestations a WHERE a.provider=f.provider AND a.scope=f.scope AND a.subject_hash=f.subject_hash AND a.expires_at>$1::timestamptz)
          ORDER BY expires_at,subject_hash LIMIT 1000 FOR UPDATE SKIP LOCKED) RETURNING subject_hash`, [now]);
      return { intents: intents.length, attestations: attestations.length, fences: fences.length };
    }, { isolation: 'read committed' });
  }
}
