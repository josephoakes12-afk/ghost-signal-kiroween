// Inactive browser vertical slice. No hosted installation or Auth/network in SQL.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { CommunityStore, type CommunityDatabase, type CommunityPlayer } from './community-store.js';
import type { PostgresDatabase, PostgresQuery } from './postgres-database.js';
import { providerHash, providerUuid, readProviderAccountAuthority } from './provider-session-policy.js';
import { ProviderSessionStore } from './provider-session-store.js';
import type { PrivateBrowserAuthority } from './supabase-auth.js';
import type { WithProgressOwner, ProgressOwnerScope } from './server.js';
import { ApiError } from './types.js';

type Database = Pick<PostgresDatabase, 'query' | 'withTransaction'>;
export interface BrowserProviderProgressOptions {
  database: Database;
  policy: ProviderSessionStore;
  /** Must use the exact request's remotely verified BFF session. Runs BEFORE SQL. */
  getAuthority: (req: IncomingMessage) => Promise<Readonly<PrivateBrowserAuthority> | null>;
  configurationHash: string;
  playerBindingSecret: string;
  clock?: () => Date;
}
const changed = () => new ApiError(409, 'PLAYER_CHANGED', 'Your player changed. Reload the puzzle before continuing.');
const invalid = () => new ApiError(401, 'AUTH_SESSION_INVALID', 'Sign in again to reconnect your account.');
const setup = () => new ApiError(409, 'PLAYER_SETUP_REQUIRED', 'Reconnect your player before loading saved progress.');
function authority(value: Readonly<PrivateBrowserAuthority> | null): Readonly<PrivateBrowserAuthority> | null {
  if (value === null) return null;
  if (!value || !providerUuid(value.userId) || !providerUuid(value.sessionId) || value.accountId !== 'supabase:' + value.userId
    || !providerHash(value.accountKey) || !Number.isSafeInteger(value.accessExpiresAt) || value.accessExpiresAt <= 0) throw invalid();
  return Object.freeze({ userId: value.userId, sessionId: value.sessionId, accountId: value.accountId,
    accountKey: value.accountKey, accessExpiresAt: value.accessExpiresAt });
}
function sameAssertion(value: string | string[] | undefined, captured: Readonly<PrivateBrowserAuthority> | null) {
  if (value === undefined) return;
  if (typeof value !== 'string' || !providerHash(value) || !captured
    || !timingSafeEqual(Buffer.from(value, 'hex'), Buffer.from(captured.accountKey, 'hex'))) throw changed();
}
function scopedDatabase(tx: PostgresQuery): CommunityDatabase {
  return { dialect: 'postgres', query: (sql, parameters) => tx.query(sql, parameters), transaction: async statements => {
    const results: Record<string, unknown>[][] = [];
    for (const statement of statements) results.push(await tx.query(statement.sql, statement.parameters));
    return results;
  } };
}
// Internal reuse by the adjacent guarded community routes, never public DTOs.
export { authority as capturePrivateBrowserAuthority, sameAssertion as assertPrivateBrowserAccount, scopedDatabase as privateBrowserCommunityDatabase };

/** Captures one immutable U/S per request; never stores a principal on a shared
 * repository. Only existing canonical players are in this tranche. Legacy
 * import/account claim/name setup remains with its existing explicit flow and
 * must receive its own guards before this option can be activated globally. */
export function createBrowserProviderProgressScope(options: BrowserProviderProgressOptions): WithProgressOwner {
  if (!options?.database || typeof options.database.withTransaction !== 'function' || typeof options.database.query !== 'function'
    || !(options.policy instanceof ProviderSessionStore) || typeof options.getAuthority !== 'function'
    || !providerHash(options.configurationHash) || typeof options.playerBindingSecret !== 'string'
    || Buffer.byteLength(options.playerBindingSecret) < 32 || Buffer.byteLength(options.playerBindingSecret) > 1024
    || options.clock !== undefined && typeof options.clock !== 'function') throw new TypeError('Private browser progress needs fixed transactional authority.');
  const { database, policy, getAuthority, configurationHash, playerBindingSecret } = options, clock = options.clock ?? (() => new Date());
  function fresh() { const now = clock(); if (!(now instanceof Date) || !Number.isSafeInteger(now.getTime()) || now.getTime() <= 0) throw invalid(); return now; }
  return async (req, session, _requestTime, work) => {
    if (!session || !providerHash(session.id) || !Number.isFinite(Date.parse(session.expiresAt)) || typeof work !== 'function') throw invalid();
    // HTTP and remote getUser finish before opening a transaction. Copy the
    // result and header, so another request/account cannot overwrite this one.
    const captured = authority(await getAuthority(req)), assertion = req.headers['x-ghost-account'];
    sameAssertion(assertion, captured);
    return database.withTransaction(async tx => {
      if (captured) {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['gs-account:' + captured.accountId]);
        const current = await readProviderAccountAuthority(tx, captured.userId, captured.sessionId);
        if (!current?.accountActive || !current.live || !current.confirmed || captured.accessExpiresAt <= fresh().getTime()) throw invalid();
      }
      const community = new CommunityStore(scopedDatabase(tx)), initial = await community.playerForSession(session.id);
      if (!initial || initial.mergedInto || initial.legacySessionId !== null) throw setup();
      const player: Readonly<CommunityPlayer> = Object.freeze({ ...initial });
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['gs-player:' + player.id]);
      const live = await tx.query('SELECT id,expires_at FROM ghost_signal_sessions WHERE id=$1 AND expires_at>$2::timestamptz FOR UPDATE', [session.id, fresh().toISOString()]);
      if (!live.length) throw new ApiError(401, 'SESSION_REQUIRED', 'Reconnect your player before continuing.');
      const expiresAt = live[0].expires_at instanceof Date ? live[0].expires_at.getTime() : Date.parse(String(live[0].expires_at));
      if (!Number.isSafeInteger(expiresAt)) throw invalid();
      // Existing detach can update this mapping without taking the raw session
      // row. Hold its exact row before any final policy wait; never silently
      // recapture a different player after the initial request-owned lookup.
      const mapping = await tx.query('SELECT player_id FROM ghost_signal_player_sessions WHERE session_id=$1 FOR UPDATE', [session.id]);
      if (mapping.length !== 1 || mapping[0].player_id !== player.id) throw changed();
      function installationLive() {
        if (expiresAt <= fresh().getTime()) throw new ApiError(401, 'SESSION_REQUIRED', 'Reconnect your player before continuing.');
      }
      async function finalAuthority() {
        const now = fresh(), current = await community.playerForSession(session.id);
        if (!current || current.id !== player.id || current.accountId !== player.accountId || current.mergedInto || current.legacySessionId !== null) throw changed();
        installationLive();
        sameAssertion(assertion, captured);
        if (!captured) {
          if (current.accountId !== null) throw new ApiError(401, 'ACCOUNT_SESSION_REQUIRED', 'Sign in again to load your account progress.');
          return;
        }
        if (current.accountId !== captured.accountId) throw changed();
        if (captured.accessExpiresAt <= now.getTime()) throw invalid();
        const decision = await policy.decision(tx, captured.userId, captured.sessionId, configurationHash);
        // Re-sample after the policy's final fence/user waits too.
        installationLive();
        if (captured.accessExpiresAt <= fresh().getTime()) throw invalid();
        if (decision === 'invalid') throw invalid();
        if (decision === 'recovery-only') throw new ApiError(403, 'AUTH_RECOVERY_REQUIRED', 'Finish resetting your password before opening account progress.');
        if (decision === 'fresh-proof-required') throw new ApiError(403, 'AUTH_PROVIDER_PROOF_REQUIRED', 'Sign in again to verify this provider session.');
      }
      await finalAuthority();
      const requireOwner = (id: string) => { if (id !== player.id) throw changed(); };
      const repository: ProgressOwnerScope['repository'] = {
        getProgress: (id, date) => { requireOwner(id); return community.getProgress(player.id, date); },
        mutateProgress: (id, ...args) => { requireOwner(id); return community.mutateProgress(player.id, ...args); },
      };
      const response = await work(Object.freeze({ ownerId: player.id,
        repository: Object.freeze(repository),
        binding: Object.freeze({ binding: createHmac('sha256', playerBindingSecret).update('gs-player:' + player.id).digest('base64url'), required: player.accountId !== null }) }));
      // Any protected-work wait finishes before the last pure captured-owner
      // check. A rejection rolls back mutations AND private response data.
      await finalAuthority();
      return response;
    }, { isolation: 'read committed' });
  };
}
