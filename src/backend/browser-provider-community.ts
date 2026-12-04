// Inactive browser Profile/name/claim/import vertical slice. No runtime wiring.
import type { WithPlayerOwner, PlayerOwnerScope, PlayerProjectionScope, WithPlayerView, PlayerViewScope } from './community-http.js';
import { CommunityStore, type CommunityPlayer } from './community-store.js';
import { capturePrivateBrowserAuthority, assertPrivateBrowserAccount, privateBrowserCommunityDatabase, type BrowserProviderProgressOptions } from './browser-provider-progress.js';
import { providerHash, readProviderAccountAuthority } from './provider-session-policy.js';
import { ProviderSessionStore } from './provider-session-store.js';
import { ApiError, type Progress } from './types.js';
import { validStoredProgress } from './stored-progress.js';
import type { IncomingMessage } from 'node:http';
import type { SessionRecord } from './repository.js';
import type { CommunityAttempt } from './community.js';

export type BrowserProviderCommunityOptions = Omit<BrowserProviderProgressOptions, 'playerBindingSecret'>;
const changed = () => new ApiError(409, 'PLAYER_CHANGED', 'Your player changed. Reload your profile.');
const invalid = () => new ApiError(401, 'AUTH_SESSION_INVALID', 'Sign in again to reconnect your account.');
const missing = () => new ApiError(401, 'SESSION_REQUIRED', 'Reconnect your player before continuing.');
const frozen = (p: CommunityPlayer) => Object.freeze({ ...p });

/** Uses only canonical stored legacy rows. No request-body history/scores. */
export function createBrowserProviderCommunityScope(options: BrowserProviderCommunityOptions): WithPlayerOwner {
  return createCommunityScope(options);
}

/** Read-only projection over existing ownership, including unimported saves. */
export function createBrowserProviderCommunityViewScope(options: BrowserProviderCommunityOptions): WithPlayerView {
  const run = createCommunityScope(options);
  return (req, session, now, work) => run(req, session, now, 'view', work);
}

function createCommunityScope(options: BrowserProviderCommunityOptions) {
  if (!options?.database || typeof options.database.withTransaction !== 'function' || typeof options.database.query !== 'function'
    || !(options.policy instanceof ProviderSessionStore) || typeof options.getAuthority !== 'function'
    || !providerHash(options.configurationHash) || options.clock !== undefined && typeof options.clock !== 'function')
    throw new TypeError('Private browser community needs fixed transactional authority.');
  const { database, policy, getAuthority, configurationHash } = options, clock = options.clock ?? (() => new Date());
  function fresh() { const value = clock(); if (!(value instanceof Date) || !Number.isSafeInteger(value.getTime()) || value.getTime() <= 0) throw invalid(); return value; }
  return async <T>(req: IncomingMessage, session: Readonly<SessionRecord>, requestTime: Date, mode: 'resolve' | 'detach' | 'view',
    work: ((scope: PlayerOwnerScope) => Promise<T>) | ((scope: PlayerViewScope) => Promise<T>)): Promise<T> => {
    if (!session || !providerHash(session.id) || !['resolve', 'detach', 'view'].includes(mode) || typeof work !== 'function') throw invalid();
    const principal = capturePrivateBrowserAuthority(await getAuthority(req)), assertion = req.headers['x-ghost-account'];
    assertPrivateBrowserAccount(assertion, principal);
    if (mode === 'detach' && principal) throw new ApiError(409, 'SIGN_OUT_FIRST', 'Finish signing out before changing player.');
    return database.withTransaction(async tx => {
      if (principal) {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['gs-account:' + principal.accountId]);
        const facts = await readProviderAccountAuthority(tx, principal.userId, principal.sessionId);
        if (!facts?.accountActive || !facts.live || !facts.confirmed || principal.accessExpiresAt <= fresh().getTime()) throw invalid();
      }
      const community = new CommunityStore(privateBrowserCommunityDatabase(tx)), source = await community.playerForSession(session.id);
      if (source?.mergedInto) throw changed();
      const targetRows = principal && mode !== 'view' ? await tx.query('SELECT id FROM ghost_signal_players WHERE account_id=$1 AND merged_into IS NULL LIMIT 2', [principal.accountId]) : [];
      if (targetRows.length > 1) throw invalid();
      const expectedTarget = targetRows[0]?.id;
      // Every EXISTING source/target is locked in one deterministic order before
      // the installation. Newly created rows stay private in this transaction.
      const ids = [...new Set([source?.id, expectedTarget].filter((v): v is string => typeof v === 'string'))].sort();
      for (const id of ids) await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['gs-player:' + id]);
      const installation = await tx.query('SELECT expires_at FROM ghost_signal_sessions WHERE id=$1 AND expires_at>$2::timestamptz FOR UPDATE', [session.id, fresh().toISOString()]);
      if (installation.length !== 1) throw missing();
      const expiresAt = installation[0].expires_at instanceof Date ? installation[0].expires_at.getTime() : Date.parse(String(installation[0].expires_at));
      if (!Number.isSafeInteger(expiresAt)) throw invalid();
      const mapping = await tx.query('SELECT player_id FROM ghost_signal_player_sessions WHERE session_id=$1 FOR UPDATE', [session.id]);
      if (mapping.length > 1 || mapping[0]?.player_id !== source?.id) throw changed();
      const settled = await community.playerForSession(session.id);
      if (settled?.id !== source?.id || settled?.accountId !== source?.accountId || settled?.mergedInto) throw changed();
      if (principal && mode !== 'view') {
        const currentTarget = await tx.query('SELECT id FROM ghost_signal_players WHERE account_id=$1 AND merged_into IS NULL LIMIT 2', [principal.accountId]);
        if (currentTarget.length > 1 || currentTarget[0]?.id !== expectedTarget) throw changed();
      }
      function deadlines() {
        const at = fresh().getTime(); if (expiresAt <= at) throw missing();
        if (principal && principal.accessExpiresAt <= at) throw invalid();
      }
      async function authorize() {
        assertPrivateBrowserAccount(assertion, principal); deadlines();
        if (principal) {
          const result = await policy.decision(tx, principal.userId, principal.sessionId, configurationHash);
          deadlines();
          if (result === 'invalid') throw invalid();
          if (result === 'recovery-only') throw new ApiError(403, 'AUTH_RECOVERY_REQUIRED', 'Finish resetting your password before opening account progress.');
          if (result === 'fresh-proof-required') throw new ApiError(403, 'AUTH_PROVIDER_PROOF_REQUIRED', 'Sign in again to verify this provider session.');
        }
      }
      await authorize(); // Before ensure/import/claim/quota/name side effects.
      if (mode === 'view') {
        const bound = source ? frozen(source) : null;
        async function finalViewAuthority() {
          const current = await community.playerForSession(session.id);
          if (current?.id !== bound?.id || current?.accountId !== bound?.accountId || current?.legacySessionId !== bound?.legacySessionId || current?.mergedInto) throw changed();
          if (!principal && current?.accountId != null)
            throw new ApiError(401, 'ACCOUNT_SESSION_REQUIRED', 'Sign in again to load your account progress.');
          if (principal && (!current || current.accountId !== principal.accountId)) throw changed();
          await authorize();
        }
        await finalViewAuthority();
        const scope: PlayerViewScope = Object.freeze({ player: bound, attempts: async () => {
          const attempts = new Map((bound ? await community.attempts(bound.id) : []).map(value => [value.puzzleId, value]));
          if (!bound || bound.legacySessionId === session.id) {
            const rows = await tx.query('SELECT puzzle_id,revision::text AS revision,progress_json FROM ghost_signal_progress WHERE session_id=$1', [session.id]);
            for (const row of rows) {
              const saved = structuredClone(row.progress_json);
              if (!validStoredProgress(saved, String(row.puzzle_id)) || saved.revision !== Number(row.revision))
                throw new ApiError(503, 'HISTORY_UNAVAILABLE', 'Saved progress could not be confirmed. Please try again.');
              if (saved.revision > 0 && !attempts.has(saved.puzzleId)) attempts.set(saved.puzzleId, {
                puzzleId: saved.puzzleId, solvedAt: saved.solvedAt, failedAt: saved.automatic?.failedAt ?? null,
                hintUsed: saved.hintUsed, mistakes: saved.automatic?.mistakes ?? 0,
              } satisfies CommunityAttempt);
            }
          }
          return [...attempts.values()];
        } });
        const response = await (work as (scope: PlayerViewScope) => Promise<T>)(scope);
        await finalViewAuthority(); return response;
      }
      let player = source ?? await community.ensureGuest(session.id, requestTime);
      if (!principal && mode !== 'detach' && player.accountId !== null)
        throw new ApiError(401, 'ACCOUNT_SESSION_REQUIRED', 'Sign in again to load your account progress.');
      if (mode === 'detach' && player.accountId !== null && player.legacySessionId === session.id)
        throw new ApiError(409, 'PLAYER_SETUP_REQUIRED', 'Reconnect the previous account to finish importing its saved progress before signing out.');
      if (principal && player.accountId !== null && player.accountId !== principal.accountId && player.legacySessionId === session.id)
        throw new ApiError(409, 'PLAYER_SETUP_REQUIRED', 'Reconnect the previous account to finish importing its saved progress before switching.');
      if (player.legacySessionId === session.id && (player.accountId === null || player.accountId === principal?.accountId)) {
        const rows = await tx.query('SELECT puzzle_id,revision::text AS revision,progress_json FROM ghost_signal_progress WHERE session_id=$1', [session.id]);
        const legacy: Progress[] = rows.map(row => {
          const value = structuredClone(row.progress_json);
          if (!validStoredProgress(value, String(row.puzzle_id)) || value.revision !== Number(row.revision)) throw new Error('Invalid stored progress.');
          return value;
        });
        await community.importLegacy(player.id, legacy);
        await community.finishLegacyImport(player.id, session.id);
        player = (await community.getPlayer(player.id))!;
      }
      if (mode === 'detach') {
        if (player.accountId !== null) player = await community.detachAccount(session.id, requestTime);
      } else if (principal) player = await community.attachAccount(session.id, principal.accountId, requestTime);
      if (!player || player.mergedInto) throw changed();
      const bound = frozen(player), expectedAccount = mode === 'detach' ? null : principal?.accountId ?? null;
      if (bound.accountId !== expectedAccount) throw changed();
      async function finalAuthority() {
        const current = await community.playerForSession(session.id);
        if (!current || current.id !== bound.id || current.accountId !== bound.accountId || current.mergedInto) throw changed();
        await authorize();
      }
      await finalAuthority();
      const scope: PlayerOwnerScope = Object.freeze({ player: bound,
        attempts: () => community.attempts(bound.id),
        puzzleResult: (date: string, ranking?: 'accuracy' | 'fastest', includePeers?: boolean) => community.puzzleResult(bound.id, date, ranking, includePeers),
        leaderboardSnapshot: (date: string, ranking?: 'accuracy' | 'fastest') => community.leaderboardSnapshot(date, ranking, bound.id),
        ...(tx.savepoint?{readProjection:<R>(read:(scope:PlayerProjectionScope)=>Promise<R>)=>tx.savepoint!(async inner=>{
          const projected=new CommunityStore(privateBrowserCommunityDatabase(inner));
          const readers:PlayerProjectionScope=Object.freeze({player:bound,attempts:()=>projected.attempts(bound.id),
            puzzleResult:(date:string,ranking?:'accuracy'|'fastest',includePeers?:boolean)=>projected.puzzleResult(bound.id,date,ranking,includePeers),
            leaderboardSnapshot:(date:string,ranking?:'accuracy'|'fastest')=>projected.leaderboardSnapshot(date,ranking,bound.id)});
          return read(readers);
        })}:{}),
        changeName: async (input: unknown) => {
          if (!tx.savepoint) throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Transactional name changes are unavailable. Please retry later.');
          if (!await community.consumeNameChange(bound.id, requestTime)) return { error: new ApiError(429, 'NAME_RATE_LIMIT', 'Please wait before changing your station name again.') };
          try { const updated = await tx.savepoint(inner => new CommunityStore(privateBrowserCommunityDatabase(inner)).setName(bound.id, input, requestTime)); return { player: frozen(updated) }; }
          catch (error) {
            if (!(error instanceof ApiError) || error.status >= 500) throw error;
            return { error };
          }
        },
      });
      const response = await (work as (scope: PlayerOwnerScope) => Promise<T>)(scope); await finalAuthority(); return response;
    }, { isolation: 'read committed' });
  };
}
