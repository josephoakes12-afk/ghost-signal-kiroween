// Additive native guest transport. Not connected to the hosted/browser handler.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { NativeCredentials, type PreviousNativeCredentialKey } from './native-credentials.js';
import { NativeDeletionReceipts, deletionReceiptHash, deletionReceiptCommitDeadline } from './native-deletion-receipts.js';
import { NativeGuestDeletionReceipts, guestDeletionReceiptHash } from './native-guest-deletion-receipts.js';
import { NativeAuthOnlyDeletionReceipts, authOnlyDeletionReceiptHash, authOnlyDeletionReceiptCommitDeadline } from './native-auth-only-deletion-receipts.js';
import { nativePublicClientConfiguration, type NativeClientConfiguration } from './native-client-config.js';
import { nativeWaveformPreview } from './native-waveform-preview.js';
import { NATIVE_API_PREFIX } from './native-constants.js';
export { NATIVE_API_PREFIX } from './native-constants.js';
import { AudioResponseCache, audioEncoding } from './audio-response.js';
import { CommunityProgressRepository, CommunityStore, type CommunityDatabase, type CommunityPlayer } from './community-store.js';
import { computePlayerStats } from './community.js';
import { requireNativeAccount, type NativeIdentity } from './native-identity.js';
import { createNativeMemberInstallation, lockNativeOwner, withNativeOwner, type NativeOwner } from './native-ownership.js';
import { captureNativeProviderPolicy, nativeProviderAuthority, nativeReceiptDeadlineAuthority, type NativeProviderPolicy } from './native-provider-authority.js';
import {NativeGoogleHttp} from './native-google-http.js';
import {NativeAppleHttp} from './native-apple-http.js';
import {AppleBudget} from './apple-budget.js';
import {readNativeProviderBody} from './native-provider-http-body.js';
import {matchNativeProviderAuthPath,parseNativeProviderRequest,parseProviderStringObject} from './native-provider-http-wire.js';
import type { AccountControls, AccountTransactionGuard } from './account-controls.js';
import type { ProgressRepository, SessionRecord } from './repository.js';
import { getPublishedPuzzle, ciphertextFor, nextResetAt, publicPuzzle, utcDate, validateCatalog } from './catalog.js';
import { ACTIVE_LEASE_MS, activityProgress, assertAutomaticActive, guessProgress, hintProgress, initialProgress,
  isActivityReplay, isGuessReplay, resetProgress, revealClueProgress, validateActivityInput,
  validateGuessInput, validateRevision } from './progress.js';
import { json, object, readJson, requireMethod, type BackendLogEvent } from './server.js';
import { ApiError, type Progress, type PuzzleDefinition } from './types.js';

export interface NativeBackendOptions {
  sessions: ProgressRepository;
  community: CommunityStore;
  credentialSecret: string;
  previousCredentialKeys?: readonly PreviousNativeCredentialKey[];
  /** Keep this stable while envelope keys rotate; assertions do not select owners. */
  playerBindingSecret?: string;
  /** Explicit injected catalog: a demo harness must never default to production. */
  puzzles: readonly PuzzleDefinition[];
  clock?: () => Date;
  /** Deployment-owned canonical origins, not a request-derived Host/forwarded value. */
  origins: readonly string[];
  logger?: (event: BackendLogEvent) => void;
  rateLimit?: { secret: string; getClientIp: (req: IncomingMessage) => string };
  /** Optional explicitly migrated PostgreSQL ledger; never enabled by default. */
  deletionReceipts?: { secret: string };
  /** Optional guest privacy erasure proof; separate purpose, same anonymous ledger. */
  guestDeletionReceipts?: boolean;
  /** Optional verified Auth privacy before guest claim/name; preserves the guest. */
  unclaimedAccountPrivacy?: boolean;
  /** Separate reviewed retirement protocol; requires all receipt scopes and
   * common authority. Never inferred from schema or enabled for old clients. */
  deletionReceiptReview?: boolean;
  /** Public SDK metadata; absent by default and never inferred from Auth toggles. */
  clientConfiguration?: NativeClientConfiguration;
  /** Optional common exact-session policy; never inferred from provider flags. */
  providerPolicy?: NativeProviderPolicy;
  /** Optional fixed Google proof-intent adapter; never enables public readiness. */
  googleProvider?:NativeGoogleHttp;
  /** Optional staged-custody Apple core. No public/provider readiness implied. */
  appleProvider?:NativeAppleHttp;
  auth?: {
    verify: (accessToken: string, now: Date) => Promise<NativeIdentity>;
    accountControls: AccountControls;
  };
}

function nativePuzzle(puzzle: PuzzleDefinition) {
  const { clue: _hiddenUntilRequested, ...safe } = publicPuzzle(puzzle);
  return { ...safe, audioUrl: `${NATIVE_API_PREFIX}/puzzles/${puzzle.id}/audio` };
}
function exposure(puzzle: PuzzleDefinition, progress: Progress) {
  return { progress, ...(progress.clueRevealed === true ? { clue: puzzle.clue } : {}),
    ...(progress.status === 'solved' && !progress.automatic?.failedAt ? { answer: puzzle.solution } : {}) };
}
function assertOrigins(origins: readonly string[]): void {
  if (!origins.length || new Set(origins).size !== origins.length) throw new TypeError('Configure distinct trusted native origins.');
  const hosts = new Set<string>();
  for (const origin of origins) {
    const url = new URL(origin), local = url.protocol === 'http:' && url.hostname === '127.0.0.1';
    if ((!local && url.protocol !== 'https:') || url.origin !== origin || hosts.has(url.host)) throw new TypeError('Native origins require HTTPS or explicit loopback.');
    hosts.add(url.host);
  }
}
function authorization(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (header === undefined) return undefined;
  if (typeof header !== 'string' || header.length > 400 || !header.startsWith('GhostNative ')) {
    throw new ApiError(401, 'NATIVE_SESSION_INVALID', 'Use a native installation credential.');
  }
  return header.slice('GhostNative '.length);
}

/** No Origin/cookie rewriting and no calls back into the browser dispatcher. */
export function createNativeBackendHandler(options: NativeBackendOptions) {
  assertOrigins(options.origins);
  if (options.origins.some(origin => origin.startsWith('https:')) && !options.rateLimit) throw new TypeError('Hosted native transport requires distributed rate limiting.');
  if (options.auth && options.origins.some(origin => origin.startsWith('https:')) && options.community.db.dialect !== 'postgres') throw new TypeError('Hosted native accounts require the canonical Postgres database.');
  return nativeHandler(options, () => options.origins);
}

/** Development/test server bound by its actual loopback listener address. */
export function createNativeBackendServer(options: Omit<NativeBackendOptions, 'origins'>) {
  const server = createServer({ maxHeaderSize: 8192 }, (req, res) => { void handler(req, res).catch(() => res.destroy()); });
  const handler = nativeHandler(options, () => {
    const address = server.address();
    return address && typeof address === 'object' && address.address === '127.0.0.1' ? [`http://127.0.0.1:${address.port}`] : [];
  });
  server.requestTimeout = 10_000; server.headersTimeout = 10_000; server.keepAliveTimeout = 1000;
  return server;
}

function nativeHandler(options: Omit<NativeBackendOptions, 'origins'>,
  originsForRequest: () => readonly string[]) {
  const { sessions, community, puzzles } = options;
  const policyField=Object.getOwnPropertyDescriptor(options,'providerPolicy');
  if(policyField&&!Object.hasOwn(policyField,'value'))throw new TypeError('Native provider policy must be explicit.');
  const providerPolicy=captureNativeProviderPolicy(policyField?.value);
  if(providerPolicy&&(!options.auth||community.db.dialect!=='postgres'))throw new TypeError('Native provider policy requires canonical PostgreSQL accounts.');
  const googleField=Object.getOwnPropertyDescriptor(options,'googleProvider');
  if(googleField&&(!Object.hasOwn(googleField,'value')||googleField.value!==undefined&&!(googleField.value instanceof NativeGoogleHttp)))throw new TypeError('Use the fixed bounded Google HTTP adapter.');
  const googleProvider=googleField?.value as NativeGoogleHttp|undefined;
  if(googleProvider&&(!providerPolicy||!options.auth||!options.rateLimit||community.db.dialect!=='postgres'))throw new TypeError('Google proof transport requires common native policy and canonical rate-limited accounts.');
  const appleField=Object.getOwnPropertyDescriptor(options,'appleProvider');
  if(appleField&&(!Object.hasOwn(appleField,'value')||appleField.value!==undefined&&!(appleField.value instanceof NativeAppleHttp)))throw new TypeError('Use the fixed bounded Apple HTTP adapter.');
  const appleProvider=appleField?.value as NativeAppleHttp|undefined;
  if(appleProvider&&(!providerPolicy||!options.auth||!options.rateLimit||community.db.dialect!=='postgres'))throw new TypeError('Apple proof transport requires common native policy and canonical rate-limited accounts.');
  if(appleProvider)appleProvider.assertComposition(options.auth!.accountControls,providerPolicy!.configurationHash);
  validateCatalog(puzzles);
  if ((options.previousCredentialKeys?.length ?? 0) > 0 && typeof options.playerBindingSecret !== 'string') {
    throw new TypeError('Native credential rotation requires an explicit stable player binding secret.');
  }
  const credentials = new NativeCredentials(options.credentialSecret, options.previousCredentialKeys);
  const repository = new CommunityProgressRepository(sessions, community);
  const audioCache = new AudioResponseCache();
  if (options.rateLimit && (options.rateLimit.secret.length < 32 || !sessions.consumeRateLimit)) {
    throw new TypeError('Native rate limiting requires a strong secret and distributed repository.');
  }
  if (options.auth && (!community.db.withTransaction || typeof options.auth.verify !== 'function'
    || typeof options.auth.accountControls?.assertSession !== 'function'
    || typeof options.auth.accountControls.exportData !== 'function' || typeof options.auth.accountControls.deleteAccount !== 'function')) {
    throw new TypeError('Native accounts require complete verification, transactional storage and account controls.');
  }
  const playerBindingSecret = options.playerBindingSecret === undefined ? options.credentialSecret : options.playerBindingSecret;
  if (typeof playerBindingSecret !== 'string' || Buffer.byteLength(playerBindingSecret) < 32) throw new TypeError('A strong native player binding secret is required.');
  const bindingFor = (player: CommunityPlayer) => createHmac('sha256', playerBindingSecret)
    .update('ghost-signal:mobile:v1:player:' + player.id).digest('base64url');
  if (options.deletionReceipts && (!options.auth || community.db.dialect !== 'postgres' || !options.rateLimit
    || [options.credentialSecret, playerBindingSecret, options.rateLimit.secret, ...(options.previousCredentialKeys??[]).map(key=>key.secret)].includes(options.deletionReceipts.secret))) {
    throw new TypeError('Deletion receipts require native accounts, PostgreSQL, distributed limits and a dedicated secret.');
  }
  const deletionReceipts = options.deletionReceipts ? new NativeDeletionReceipts({ query: async (sql, parameters) => community.db.query(sql, parameters) }, options.deletionReceipts.secret) : undefined;
  if (options.guestDeletionReceipts !== undefined && typeof options.guestDeletionReceipts !== 'boolean') throw new TypeError('Guest deletion receipt readiness must be explicit.');
  if (options.guestDeletionReceipts && !deletionReceipts) throw new TypeError('Guest deletion receipts require the reviewed private receipt ledger and account-capable native storage.');
  const guestDeletionReceipts = options.guestDeletionReceipts ? new NativeGuestDeletionReceipts(
    { query: async (sql, parameters) => community.db.query(sql, parameters) }, options.deletionReceipts!.secret) : undefined;
  if (options.unclaimedAccountPrivacy !== undefined && typeof options.unclaimedAccountPrivacy !== 'boolean') throw new TypeError('Unclaimed account privacy readiness must be explicit.');
  if (options.unclaimedAccountPrivacy && !deletionReceipts) throw new TypeError('Unclaimed account privacy requires canonical accounts and the private receipt ledger.');
  const authOnlyDeletionReceipts = options.unclaimedAccountPrivacy ? new NativeAuthOnlyDeletionReceipts(
    { query: async (sql, parameters) => community.db.query(sql, parameters) }, options.deletionReceipts!.secret) : undefined;
  const reviewField = Object.getOwnPropertyDescriptor(options, 'deletionReceiptReview');
  if (reviewField && (!Object.hasOwn(reviewField, 'value') || reviewField.value !== undefined && typeof reviewField.value !== 'boolean'))
    throw new TypeError('Native deletion receipt review readiness must be explicit.');
  const receiptReview = reviewField?.value === true;
  if (receiptReview && (!deletionReceipts || !guestDeletionReceipts || !authOnlyDeletionReceipts || !providerPolicy || !options.auth || !options.rateLimit || community.db.dialect !== 'postgres'))
    throw new TypeError('Native receipt review requires all receipt scopes, common account policy and canonical storage.');
  const reviewPaths = new Set([`${NATIVE_API_PREFIX}/account/deletion/review`, `${NATIVE_API_PREFIX}/session/deletion/review`, `${NATIVE_API_PREFIX}/account/privacy/deletion/review`]);
  if (options.clientConfiguration && (!options.auth || !options.rateLimit || community.db.dialect !== 'postgres')) {
    throw new TypeError('Public native client configuration requires canonical accounts and distributed limits.');
  }
  const clientConfiguration = options.clientConfiguration === undefined ? undefined
    : nativePublicClientConfiguration(options.clientConfiguration, { origins:originsForRequest(), deletionReceipts:deletionReceipts!==undefined,
      guestDeletionReceipts:guestDeletionReceipts!==undefined, unclaimedAccountPrivacy:authOnlyDeletionReceipts!==undefined, deletionReceiptReview:receiptReview });
  if(clientConfiguration?.auth.platforms.android.providers.apple)throw new TypeError('Apple sign-in is available only on iOS.');
  if(clientConfiguration?.auth.platforms.ios.providers.apple){
    if(!appleProvider)throw new TypeError('Public Apple readiness requires its complete operations binding.');
    appleProvider.assertOperations();
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // ONE entry budget precedes body, rate/context SQL and every provider phase.
    // Ordinary absent-option requests keep their existing transport path.
    const providerRoute=googleProvider||appleProvider?matchNativeProviderAuthPath(req.url??'/'):null;
    const providerAdapter=providerRoute?.provider==='google'?googleProvider:providerRoute?.provider==='apple'?appleProvider:undefined;
    const providerBudget=providerAdapter?new AppleBudget():undefined;
    const reviewBodyBudget=receiptReview&&reviewPaths.has(req.url??'/')?new AppleBudget(8000):undefined;
    const requestId = randomUUID();
    let conflict: { player: CommunityPlayer; sessionId: string; puzzle: PuzzleDefinition; owner?: NativeOwner } | undefined;
    let routeClass = 'native';
    try {
      res.setHeader('X-Request-Id', requestId);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      const origin = originsForRequest().find(origin => new URL(origin).host === req.headers.host);
      if (!origin) throw new ApiError(403, 'FORBIDDEN_HOST', 'Untrusted request host.');
      // Native bearer authorization is the security boundary; rejecting browser
      // state additionally prevents accidentally mixing the two identity channels.
      if (req.headers.cookie !== undefined || req.headers.origin !== undefined
        || Object.keys(req.headers).some(key => key.startsWith('sec-fetch-'))) {
        throw new ApiError(403, 'NATIVE_TRANSPORT_REQUIRED', 'Use the native application transport.');
      }
      for (const name of ['authorization', 'host', 'x-ghost-access-token', 'x-ghost-account', 'x-ghost-player', 'x-ghost-lease']) {
        if (req.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === name).length > 1) {
          throw new ApiError(400, 'INVALID_REQUEST', 'Ambiguous native request headers.');
        }
      }
      if (!options.auth && (req.headers['x-ghost-access-token'] !== undefined || req.headers['x-ghost-account'] !== undefined)) {
        throw new ApiError(409, 'NATIVE_ACCOUNTS_UNAVAILABLE', 'Native account transport is not enabled on this station.');
      }
      if ((req.url?.length ?? 0) > 2048 || req.url?.includes('?') || req.url?.includes('#')) throw new ApiError(400, 'INVALID_REQUEST', 'Use a canonical native API path.');
      const path = req.url ?? '/';
      // No alternate escaped spellings, dot segments or repeated separators.
      if (!/^\/api\/mobile\/v1(?:\/[A-Za-z0-9-]+)*$/.test(path)) throw new ApiError(404, 'NOT_FOUND', 'Native API route not found.');
      if (reviewPaths.has(path) && !receiptReview) throw new ApiError(404, 'NOT_FOUND', 'Native API route not found.');
      if (path === `${NATIVE_API_PREFIX}/session/deletion/review`
        && ['x-ghost-access-token','x-ghost-account','x-ghost-lease'].some(name => req.headers[name] !== undefined))
        throw new ApiError(403, 'DELETION_REVIEW_TRANSPORT_REQUIRED', 'Review this guest request without account or play credentials.');
      if (['GET', 'HEAD'].includes(req.method ?? '')
        && ((req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') || req.headers['transfer-encoding'])) {
        throw new ApiError(400, 'INVALID_REQUEST', 'Read requests must not contain a body.');
      }
      const now = options.clock?.() ?? new Date();
      const time = { serverTime: now.toISOString(), nextResetAt: nextResetAt(now) };
      const receiptRoute = path.startsWith(`${NATIVE_API_PREFIX}/account/deletion/`);
      if (receiptRoute && !deletionReceipts) throw new ApiError(404, 'NOT_FOUND', 'Native API route not found.');
      const guestReceiptRoute = path.startsWith(`${NATIVE_API_PREFIX}/session/deletion/`);
      if (guestReceiptRoute && !guestDeletionReceipts) throw new ApiError(404, 'NOT_FOUND', 'Native API route not found.');
      const unclaimedPrivacyRoute = path.startsWith(`${NATIVE_API_PREFIX}/account/privacy/`);
      if (unclaimedPrivacyRoute && !authOnlyDeletionReceipts) throw new ApiError(404, 'NOT_FOUND', 'Native API route not found.');
      if ((path === `${NATIVE_API_PREFIX}/account/deletion/status` || path === `${NATIVE_API_PREFIX}/session/deletion/status` || path === `${NATIVE_API_PREFIX}/account/privacy/deletion/status`)
        && ['authorization','x-ghost-access-token','x-ghost-account','x-ghost-player','x-ghost-lease'].some(name => req.headers[name] !== undefined)) {
        throw new ApiError(403, 'DELETION_RECEIPT_TRANSPORT_REQUIRED', 'Check the deletion receipt without account credentials.');
      }
      const accessToken = req.headers['x-ghost-access-token'], accountAssertion = req.headers['x-ghost-account'];
      let identity: NativeIdentity | undefined;
      const encoded = authorization(req);
      // Authenticate a supplied credential even for a public route: never silently
      // downgrade an invalid installation to an unauthenticated public response.
      const credentialStatus = encoded === undefined ? undefined : credentials.openWithStatus(encoded, now);
      const installation = credentialStatus?.installation;
      let reviewBody:Readonly<Record<string,string>>|undefined;
      if(reviewBodyBudget){
        routeClass='native-deletion-review';requireMethod(req,res,['POST']);
        reviewBody=parseProviderStringObject(await readNativeProviderBody(req,res,reviewBodyBudget),['receipt','reviewNonce']);
        if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(reviewBody.reviewNonce))
          throw new ApiError(400,'DELETION_REVIEW_INVALID','The saved deletion request could not be reviewed.');
        (path===`${NATIVE_API_PREFIX}/session/deletion/review`?guestDeletionReceiptHash:path===`${NATIVE_API_PREFIX}/account/privacy/deletion/review`?authOnlyDeletionReceiptHash:deletionReceiptHash)(reviewBody.receipt);
      }
      if(providerAdapter&&providerRoute){
        routeClass='native-provider';requireMethod(req,res,['POST']);
        const request=parseNativeProviderRequest(providerRoute.provider,providerRoute.operation,await readNativeProviderBody(req,res,providerBudget!));
        const ip=options.rateLimit!.getClientIp(req);
        if(typeof ip!=='string'||!ip)throw new Error('Trusted native client address is unavailable.');
        const result=await providerAdapter.dispatch({request,installation,playerAssertion:req.headers['x-ghost-player'],accountAssertion,accessToken,
          rate:{secret:options.rateLimit!.secret,ip},bindingFor},providerBudget!);
        try{providerBudget!.assert();}catch{throw new ApiError(503,'AUTH_UNAVAILABLE','The provider request could not be confirmed within its budget.');}
        json(res,200,result);return;
      }
      let requestRateKey: string | undefined;
      let requestRate: ((kind: string) => string) | undefined;
      async function consume(key: string, limit: number, seconds: number) {
        if (!sessions.consumeRateLimit || !await sessions.consumeRateLimit(key, limit, seconds, now)) {
          res.setHeader('Retry-After', '60');
          throw new ApiError(429, 'RATE_LIMITED', 'Too many requests. Try again later.');
        }
      }
      if (options.rateLimit) {
        const ip = options.rateLimit.getClientIp(req);
        if (typeof ip !== 'string' || !ip) throw new Error('Trusted native client address is unavailable.');
        const rateKey = requestRate = (kind: string) => createHmac('sha256', options.rateLimit!.secret).update(`native:${kind}:${ip}`).digest('hex');
        requestRateKey = rateKey('sessions'); await consume(rateKey('requests'), 180, 60);
      }
      // This route deliberately survives account/session erasure. It accepts
      // only a random capability, and never bootstraps or resolves a player.
      if (path === `${NATIVE_API_PREFIX}/account/deletion/status`) {
        routeClass = 'native-deletion-receipt'; requireMethod(req, res, ['POST']);
        await consume(requestRate!('deletion-status'), 30, 60);
        const body = object(await readJson(req), ['receipt']);
        const hash = deletionReceiptHash(body.receipt);
        await consume(createHmac('sha256', options.rateLimit!.secret).update('native:deletion-status-capability:' + hash).digest('hex'), 60, 60);
        json(res, 200, { status: await deletionReceipts!.status(body.receipt, now) }); return;
      }
      if (path === `${NATIVE_API_PREFIX}/session/deletion/status`) {
        routeClass = 'native-guest-deletion-receipt'; requireMethod(req, res, ['POST']);
        await consume(requestRate!('guest-deletion-status'), 30, 60);
        const body = object(await readJson(req), ['receipt']), hash = guestDeletionReceiptHash(body.receipt);
        await consume(createHmac('sha256', options.rateLimit!.secret).update('native:guest-deletion-status-capability:' + hash).digest('hex'), 60, 60);
        json(res, 200, { status: await guestDeletionReceipts!.status(body.receipt, now) }); return;
      }
      if (path === `${NATIVE_API_PREFIX}/account/privacy/deletion/status`) {
        routeClass = 'native-auth-only-deletion-receipt'; requireMethod(req, res, ['POST']);
        await consume(requestRate!('auth-only-deletion-status'), 30, 60);
        const body = object(await readJson(req), ['receipt']), hash = authOnlyDeletionReceiptHash(body.receipt);
        await consume(createHmac('sha256', options.rateLimit!.secret).update('native:auth-only-deletion-status-capability:' + hash).digest('hex'), 60, 60);
        json(res, 200, { status: await authOnlyDeletionReceipts!.status(body.receipt, now) }); return;
      }
      if (accessToken !== undefined) {
        if (typeof accessToken !== 'string' || !accessToken || accessToken.length > 4096) throw new ApiError(401, 'AUTH_SESSION_INVALID', 'Sign in again to reconnect your account.');
        identity = await options.auth!.verify(accessToken, now);
        // The identity handshake is read-only. All other authenticated routes,
        // including bootstrap, require the principal captured by that handshake.
        if (path !== `${NATIVE_API_PREFIX}/account/session` || req.method !== 'GET') requireNativeAccount(identity, accountAssertion);
      } else if (accountAssertion !== undefined) {
        throw new ApiError(401, 'AUTH_SESSION_INVALID', 'Sign in again to reconnect your account.');
      }
      const own = installation ? await sessions.findSession(installation.token, now) : null;
      if (installation && (!own || own.expiresAt !== installation.expiresAt)) throw new ApiError(401, 'NATIVE_SESSION_INVALID', 'Reconnect this installation before continuing.');
      async function playerFor(session: SessionRecord, allowUnclaimed = false): Promise<CommunityPlayer> {
        const p = await community.playerForSession(session.id);
        if (!p) throw new ApiError(409, 'PLAYER_CHANGED', 'Reconnect your player before continuing.');
        if (p.mergedInto) throw new ApiError(409, 'PLAYER_CHANGED', 'Your player changed. Reconnect before continuing.');
        if (!identity && p.accountId !== null) throw new ApiError(401, 'ACCOUNT_SESSION_REQUIRED', 'Sign in again to load your account progress.');
        if (identity && p.accountId !== identity.id && !(allowUnclaimed && p.accountId === null)) {
          throw new ApiError(409, p.accountId === null ? 'ACCOUNT_LINK_REQUIRED' : 'PLAYER_CHANGED', 'Reconnect your account before continuing.');
        }
        return p;
      }
      function requiredSession(): SessionRecord {
        if (!own) throw new ApiError(401, 'SESSION_REQUIRED', 'Connect this installation first.');
        return own;
      }
      function assertBinding(player: CommunityPlayer) {
        const supplied = req.headers['x-ghost-player'];
        if (typeof supplied !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(supplied)
          || !timingSafeEqual(createHash('sha256').update(supplied).digest(), createHash('sha256').update(bindingFor(player)).digest())) {
          throw new ApiError(409, 'PLAYER_CHANGED', 'Your player changed. Reload the puzzle before continuing.');
        }
      }
      function requiredIdentity(): NativeIdentity {
        if (!identity || !options.auth) throw new ApiError(401, 'ACCOUNT_SESSION_REQUIRED', 'Sign in to use this account control.');
        return identity;
      }
      const ownerFor = (player: CommunityPlayer): NativeOwner => {
        const owner={session:requiredSession(),player,...(identity?{identity,accessToken:accessToken as string}:{})};
        const authority=nativeProviderAuthority(owner,providerPolicy);
        return{...owner,...(authority?{authority}:{})};
      };
      async function guarded<T>(player: CommunityPlayer, work: (store: CommunityStore) => Promise<T>, mode: 'play' | 'claim' = 'play'): Promise<T> {
        if (!options.auth) return work(community); // Guest-only proof cannot claim accounts concurrently.
        return withNativeOwner(community, ownerFor(player), now, options.auth.accountControls, work, mode);
      }
      async function settled(player: CommunityPlayer,mode:'play'|'claim'='play') {
        if(providerPolicy){await guarded(player,async()=>{},mode);return;}
        const current = await community.playerForSession(requiredSession().id);
        if (!current || current.id !== player.id || current.accountId !== player.accountId || current.mergedInto) {
          throw new ApiError(409, 'PLAYER_CHANGED', 'Your player changed. Reload before continuing.');
        }
      }
      async function readOwned<T>(player:CommunityPlayer,work:(store:CommunityStore)=>Promise<T>,mode:'play'|'claim'='play'):Promise<T>{
        if(providerPolicy)return guarded(player,work,mode);
        const result=await work(community);await settled(player);return result;
      }
      async function profile(store: CommunityStore, player: CommunityPlayer) {
        return { displayName: player.displayName, kind: player.accountId === null ? 'guest' as const : 'member' as const,
          ...(player.accountId !== null && player.displayName === null && identity?.suggestedDisplayName ? { suggestedDisplayName: identity.suggestedDisplayName } : {}),
          stats: computePlayerStats(await store.attempts(player.id), now), serverDate: utcDate(now) };
      }
      function accountGuard(player: CommunityPlayer, mode: 'play' | 'claim' = 'play', requireUnclaimed = false): AccountTransactionGuard {
        const owner = ownerFor(player), controls = options.auth!.accountControls;
        return async tx => {
          const database: CommunityDatabase = { dialect: community.db.dialect,
            query: (sql, parameters) => tx.query(sql, parameters), transaction: async statements => {
              const results: Record<string, unknown>[][] = [];
              for (const statement of statements) results.push(await tx.query(statement.sql, statement.parameters));
              return results;
            } };
          const store = await lockNativeOwner(database, owner, options.clock?.() ?? new Date(), controls, mode);
          if (requireUnclaimed && (await store.playerForSession(owner.session.id))?.accountId !== null)
            throw new ApiError(409, 'UNCLAIMED_ACCOUNT_REQUIRED', 'Use the privacy controls for the account shown on this device.');
        };
      }

      if (reviewPaths.has(path)) {
        routeClass = 'native-deletion-review'; requireMethod(req, res, ['POST']);
        const body = reviewBody!;
        const guest = path === `${NATIVE_API_PREFIX}/session/deletion/review`, unclaimed = path === `${NATIVE_API_PREFIX}/account/privacy/deletion/review`;
        const account = guest ? undefined : requiredIdentity(), player = await playerFor(requiredSession(), unclaimed); assertBinding(player);
        if ((guest || unclaimed) && player.accountId !== null)
          throw new ApiError(409, unclaimed ? 'UNCLAIMED_ACCOUNT_REQUIRED' : 'ACCOUNT_DELETE_REQUIRED', 'Use the privacy control for the player shown on this device.');
        await consume(requestRate!('deletion-review'), 30, 900);
        const pureOwner = accountGuard(player, unclaimed ? 'claim' : 'play', unclaimed), session = Object.freeze({...requiredSession()});
        const capturedExpiry = Date.parse(session.expiresAt), clock = () => options.clock?.() ?? new Date();
        const guard: AccountTransactionGuard = async tx => {
          // Acquire the exact mapping BEFORE the first receipt lock, also for
          // guests without an Auth authority. Subsequent checks are reentrant.
          const rows = await tx.query('SELECT player_id FROM ghost_signal_player_sessions WHERE session_id=$1 FOR UPDATE', [session.id]);
          if (rows.length !== 1 || rows[0].player_id !== player.id) throw new ApiError(409, 'PLAYER_CHANGED', 'Your player changed. Reconnect before reviewing this request.');
          await pureOwner(tx);
          const at = clock().getTime();
          if (!Number.isSafeInteger(at) || !Number.isSafeInteger(capturedExpiry) || capturedExpiry <= at)
            throw new ApiError(401, 'SESSION_REQUIRED', 'Reconnect this installation before continuing.');
        };
        const response = await guarded(player, async store => {
          const tx = { query: async (sql: string, parameters?: unknown[]) => store.db.query(sql, parameters) };
          await guard(tx);
          if (guest) return guestDeletionReceipts!.review(tx, body.receipt, {sessionId:session.id,playerId:player.id}, body.reviewNonce as string, clock, guard);
          if (unclaimed) return authOnlyDeletionReceipts!.review(tx, body.receipt, {accountId:account!.id,userId:account!.userId,sessionId:session.id,playerId:player.id}, body.reviewNonce as string, clock, guard);
          return deletionReceipts!.review(tx, body.receipt, {accountId:account!.id,sessionId:session.id,playerId:player.id}, body.reviewNonce as string, clock, guard);
        }, unclaimed ? 'claim' : 'play');
        json(res, 200, response); return;
      }

      if (path === `${NATIVE_API_PREFIX}/config`) {
        routeClass = 'native-config';
        if (!clientConfiguration) throw new ApiError(404, 'NOT_FOUND', 'Native API route not found.');
        requireMethod(req, res, ['GET']);
        json(res, 200, clientConfiguration); return;
      }

      if (path === `${NATIVE_API_PREFIX}/account/session`) {
        routeClass = 'native-account'; requireMethod(req, res, ['GET']);
        if(providerPolicy&&identity){
          const authority=nativeProviderAuthority({identity,accessToken:accessToken as string},providerPolicy)!;
          // The ordinary handshake is logically read-only but takes the same
          // private Auth-user barrier. Provisional provider finish/status use
          // their separate internal capture, never this admitted handshake.
          await community.db.withTransaction!(async database=>{
            const tx={query:async(sql:string,parameters?:unknown[])=>database.query(sql,parameters)};
            await authority.prelock(tx);await authority.assert(tx);
          });
        }
        json(res, 200, { account: identity ? { signedIn: true, accountKey: identity.accountKey,
          email: identity.identity.email, providers: identity.identity.providers } : { signedIn: false }, ...time }); return;
      }

      if (path === `${NATIVE_API_PREFIX}/session`) {
        routeClass = 'native-session'; requireMethod(req, res, ['POST', 'DELETE']);
        const body = object(await readJson(req), req.method === 'DELETE' ? ['confirmation'] : []);
        if (req.method === 'DELETE') {
          if (body.confirmation !== 'DELETE') throw new ApiError(400, 'CONFIRMATION_REQUIRED', 'Type DELETE to remove this guest installation and its data.');
          const player = await playerFor(requiredSession()); assertBinding(player);
          if (player.accountId !== null || identity) throw new ApiError(409, 'ACCOUNT_DELETE_REQUIRED', 'Use account controls to delete a signed-in account.');
          await withNativeOwner(community, ownerFor(player), now, options.auth?.accountControls, async store => {
            await store.removeSession(requiredSession().id);
            await store.db.query(`DELETE FROM ${store.db.dialect === 'postgres' ? 'ghost_signal_sessions' : 'sessions'} WHERE id=$1`, [requiredSession().id]);
          });
          json(res, 200, { deleted: true }); return;
        }
        let token = installation?.token, session = own, newPlayer: CommunityPlayer | undefined;
        if (!session) {
          if (requestRateKey) await consume(requestRateKey, 30, 3600);
          if (identity) ({ token, session, player: newPlayer } = await createNativeMemberInstallation(community, identity, accessToken as string, now, options.auth!.accountControls,
            nativeProviderAuthority({identity,accessToken:accessToken as string},providerPolicy)));
          else ({ token, session } = await sessions.createSession(now));
        }
        const player = own ? await playerFor(session, true) : newPlayer ?? await community.ensureGuest(session.id, now);
        if(providerPolicy&&identity&&own)await settled(player,'claim');
        json(res, 200, { version: 1, kind: player.accountId === null ? 'guest' : 'member', expiresAt: session.expiresAt, existingSession: own !== null,
          ...(own && !credentialStatus?.needsReissue ? {} : { credential: credentials.seal({ token: token!, expiresAt: session.expiresAt }) }),
          playerBinding: bindingFor(player), ...time });
        return;
      }
      if (path === `${NATIVE_API_PREFIX}/session/deletion/prepare` || path === `${NATIVE_API_PREFIX}/session/deletion/commit`) {
        routeClass = 'native-guest-deletion-receipt'; requireMethod(req, res, ['POST']);
        const committing = path.endsWith('/commit');
        const body = object(await readJson(req), committing ? ['confirmation','receipt'] : ['confirmation']);
        if (body.confirmation !== 'DELETE') throw new ApiError(400, 'CONFIRMATION_REQUIRED', 'Type DELETE to remove this guest installation and its data.');
        if (identity) throw new ApiError(409, 'ACCOUNT_DELETE_REQUIRED', 'Use account controls to delete a signed-in account.');
        const player = await playerFor(requiredSession()); assertBinding(player);
        if (player.accountId !== null) throw new ApiError(409, 'ACCOUNT_DELETE_REQUIRED', 'Use account controls to delete a signed-in account.');
        const receiptOwner = { sessionId: requiredSession().id, playerId: player.id };
        if (committing) {
          guestDeletionReceiptHash(body.receipt);
          const guard = accountGuard(player);
          await withNativeOwner(community, ownerFor(player), now, options.auth!.accountControls, async store => {
            await guestDeletionReceipts!.complete({ query: async (sql, parameters) => store.db.query(sql, parameters) },
              body.receipt, receiptOwner, () => options.clock?.() ?? new Date(), guard);
            await store.removeSession(requiredSession().id);
            await store.db.query('DELETE FROM ghost_signal_sessions WHERE id=$1', [requiredSession().id]);
          });
          json(res, 200, { deleted: true });
        } else {
          await consume(requestRate!('guest-deletion-prepare'), 30, 900);
          const data = await guarded(player, store => guestDeletionReceipts!.prepare(
            { query: async (sql, parameters) => store.db.query(sql, parameters) }, receiptOwner, options.clock?.() ?? new Date()));
          json(res, 200, data);
        }
        return;
      }
      if (path === `${NATIVE_API_PREFIX}/account/claim` || path === `${NATIVE_API_PREFIX}/account/detach`) {
        routeClass = 'native-account'; requireMethod(req, res, ['POST']); object(await readJson(req), []);
        const account = requiredIdentity(), player = await playerFor(requiredSession(), path.endsWith('/claim'));
        assertBinding(player);
        if(providerPolicy){
          const outcome=await guarded(player,async store=>{
            const next=path.endsWith('/claim')?await store.attachAccount(requiredSession().id,account.id,now):await store.detachAccount(requiredSession().id,now);
            return{player:await profile(store,next),playerBinding:bindingFor(next)};
          },path.endsWith('/claim')?'claim':'play');
          json(res,200,{...outcome,...time});return;
        }
        const next = await guarded(player, async store => path.endsWith('/claim')
          ? store.attachAccount(requiredSession().id, account.id, now) : store.detachAccount(requiredSession().id, now), path.endsWith('/claim') ? 'claim' : 'play');
        const data = await profile(community, next); await settled(next);
        json(res, 200, { player: data, playerBinding: bindingFor(next), ...time }); return;
      }
      if (path === `${NATIVE_API_PREFIX}/account/privacy/export`
        || path === `${NATIVE_API_PREFIX}/account/privacy/deletion/prepare`
        || path === `${NATIVE_API_PREFIX}/account/privacy/deletion/commit`) {
        routeClass = 'native-auth-only-privacy'; requireMethod(req, res, ['POST']);
        const exporting = path.endsWith('/export'), committing = path.endsWith('/commit');
        const body = object(await readJson(req), exporting ? [] : committing ? ['confirmation','receipt'] : ['confirmation']);
        if (!exporting && body.confirmation !== 'DELETE') throw new ApiError(400, 'CONFIRMATION_REQUIRED', 'Type DELETE to permanently delete this account while keeping this device’s guest puzzles.');
        const account = requiredIdentity(), player = await playerFor(requiredSession(), true); assertBinding(player);
        if (player.accountId !== null) throw new ApiError(409, 'UNCLAIMED_ACCOUNT_REQUIRED', 'Use the privacy controls for your signed-in player.');
        const guard = accountGuard(player, 'claim', true);
        const authority=ownerFor(player).authority;
        if (exporting) {
          const data = await options.auth!.accountControls.exportData(account.userId, now, account.identity, accessToken as string, guard, {consistency:'fresh-owner',...(authority?{authority}:{})});
          json(res, 200, { data, scope: 'account', preserveGuestInstallation: true });
        } else {
          const receiptOwner = {accountId:account.id,userId:account.userId,sessionId:requiredSession().id,playerId:player.id};
          if (committing) {
            authOnlyDeletionReceiptHash(body.receipt);
            const finalAuthority=nativeReceiptDeadlineAuthority(authority,authOnlyDeletionReceiptCommitDeadline(body.receipt),()=>options.clock?.()??new Date());
            const complete:AccountTransactionGuard=async tx => {
              await guard(tx);
              await authOnlyDeletionReceipts!.complete(tx, body.receipt, receiptOwner, () => options.clock?.() ?? new Date(), guard);
            };
            if(finalAuthority)await options.auth!.accountControls.deleteAccount(account.userId,complete,finalAuthority);
            else await options.auth!.accountControls.deleteAccount(account.userId,complete);
            json(res, 200, {deleted:true,preserveGuestInstallation:true});
          } else {
            await consume(requestRate!('auth-only-deletion-prepare'), 30, 900);
            const data = await guarded(player, store => authOnlyDeletionReceipts!.prepare(
              {query:async(sql,parameters)=>store.db.query(sql,parameters)},receiptOwner,options.clock?.()??new Date()),'claim');
            json(res,200,data);
          }
        }
        return;
      }
      if (path === `${NATIVE_API_PREFIX}/account/export` || path === `${NATIVE_API_PREFIX}/account/delete`) {
        routeClass = 'native-account'; requireMethod(req, res, ['POST']);
        const deleting = path.endsWith('/delete'), body = object(await readJson(req), deleting ? ['confirmation'] : []);
        if (deleting && body.confirmation !== 'DELETE') throw new ApiError(400, 'CONFIRMATION_REQUIRED', 'Type DELETE to confirm permanent account deletion.');
        const account = requiredIdentity(), player = await playerFor(requiredSession()); assertBinding(player);
        const authority=ownerFor(player).authority,guard=accountGuard(player);
        if (deleting) { if(authority)await options.auth!.accountControls.deleteAccount(account.userId,guard,authority);else await options.auth!.accountControls.deleteAccount(account.userId,guard);json(res, 200, { deleted: true }); }
        else json(res, 200, { data: authority?await options.auth!.accountControls.exportData(account.userId, now, account.identity, accessToken as string, guard,{consistency:'fresh-owner',authority})
          :await options.auth!.accountControls.exportData(account.userId, now, account.identity, accessToken as string, guard) });
        return;
      }
      if (path === `${NATIVE_API_PREFIX}/account/deletion/prepare` || path === `${NATIVE_API_PREFIX}/account/deletion/commit`) {
        routeClass = 'native-deletion-receipt'; requireMethod(req, res, ['POST']);
        const committing = path.endsWith('/commit'), body = object(await readJson(req), committing ? ['confirmation','receipt'] : []);
        if (committing && body.confirmation !== 'DELETE') throw new ApiError(400, 'CONFIRMATION_REQUIRED', 'Type DELETE to confirm permanent account deletion.');
        const account = requiredIdentity(), player = await playerFor(requiredSession()); assertBinding(player);
        const receiptOwner = { accountId: account.id, sessionId: requiredSession().id, playerId: player.id };
        if (committing) {
          deletionReceiptHash(body.receipt); // Reject oversized/malformed capabilities before opening a deletion transaction.
          const guard = accountGuard(player),authority=nativeReceiptDeadlineAuthority(ownerFor(player).authority,deletionReceiptCommitDeadline(body.receipt),()=>options.clock?.()??new Date());
          const complete:AccountTransactionGuard=async tx => {
            await guard(tx);
            await deletionReceipts!.complete(tx, body.receipt, receiptOwner, () => options.clock?.() ?? new Date(), guard);
          };
          if(authority)await options.auth!.accountControls.deleteAccount(account.userId,complete,authority);
          else await options.auth!.accountControls.deleteAccount(account.userId,complete);
          json(res, 200, { deleted: true });
        } else {
          // This is an IP-only abuse bucket, separate from player/name quotas.
          // The owner recheck and ledger insert share the canonical transaction.
          await consume(requestRate!('deletion-prepare'), 30, 900);
          const data = await guarded(player, store => deletionReceipts!.prepare({ query: async (sql, parameters) => store.db.query(sql, parameters) }, receiptOwner, now));
          json(res, 200, data);
        }
        return;
      }
      if (path === `${NATIVE_API_PREFIX}/player` || path === `${NATIVE_API_PREFIX}/player/name`) {
        routeClass = 'native-player'; requireMethod(req, res, path.endsWith('/name') ? ['POST'] : ['GET']);
        const body = req.method === 'POST' ? object(await readJson(req), ['displayName']) : undefined;
        const player = await playerFor(requiredSession());
        if (body) {
          requiredIdentity(); assertBinding(player);
          const result = await guarded(player, async store => {
            if (store.db.dialect === 'postgres' && !store.db.savepoint)
              throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Transactional name changes are unavailable. Please retry later.');
            if (!await store.consumeNameChange(player.id, now)) throw new ApiError(429, 'NAME_RATE_LIMIT', 'Please wait before changing your display name again.');
            if (store.db.dialect === 'postgres') {
              const finish = async<T>(outcome:T):Promise<T> => {
                // A uniqueness wait can outlive the initial remote/session
                // check. Recheck only pure owner liveness before COMMIT.
                await lockNativeOwner(store.db,ownerFor(player),options.clock?.()??new Date(),options.auth!.accountControls);
                return outcome;
              };
              try {
                const updated = await store.db.savepoint!(database=>new CommunityStore(database).setName(player.id,body.displayName,now));
                return finish({ player:await profile(store,updated) });
              } catch(error) {
                if (!(error instanceof ApiError) || !['INVALID_STATION_NAME','NAME_UNAVAILABLE'].includes(error.code)) throw error;
                return finish({error});
              }
            }
            // Preserve charged moderation/name attempts without losing the whole
            // SQLite owner transaction. PostgreSQL needs its driver scope above.
            await store.db.query('SAVEPOINT gs_native_name');
            try {
              const updated = await store.setName(player.id, body.displayName, now);
              await store.db.query('RELEASE SAVEPOINT gs_native_name');
              return { player: await profile(store, updated) };
            } catch (error) {
              if (!(error instanceof ApiError) || !['INVALID_STATION_NAME', 'NAME_UNAVAILABLE'].includes(error.code)) throw error;
              await store.db.query('ROLLBACK TO SAVEPOINT gs_native_name'); await store.db.query('RELEASE SAVEPOINT gs_native_name');
              return { error };
            }
          });
          if ('error' in result) throw result.error;
          json(res, 200, { ...result, playerBinding: bindingFor(player), ...time }); return;
        }
        const data = await readOwned(player,store=>profile(store,player));
        json(res, 200, { player: data, playerBinding: bindingFor(player), ...time }); return;
      }
      if (path === `${NATIVE_API_PREFIX}/player/history`) {
        routeClass = 'native-player'; requireMethod(req, res, ['GET']); const player = await playerFor(requiredSession());
        const today = utcDate(now), released = new Set(puzzles.filter(puzzle => puzzle.id < today).map(puzzle => puzzle.id));
        const attempts = await readOwned(player,async store=>(await store.attempts(player.id)).filter(attempt => released.has(attempt.puzzleId)).map(attempt => {
          for (const value of [attempt.solvedAt, attempt.failedAt]) if (value !== null && (!Number.isFinite(Date.parse(value))
            || Date.parse(value) < Date.parse(attempt.puzzleId + 'T00:00:00.000Z') || Date.parse(value) > now.getTime())) {
            throw new ApiError(503, 'HISTORY_UNAVAILABLE', 'Saved progress could not be confirmed. Please try again.');
          }
          return { puzzleId: attempt.puzzleId, status: attempt.failedAt !== null ? 'lost' : attempt.solvedAt !== null ? 'solved' : 'started' };
        }).sort((a, b) => b.puzzleId.localeCompare(a.puzzleId)));
        json(res, 200, { serverDate: today, kind: player.accountId === null ? 'guest' : 'member', attempts }); return;
      }
      const resultRoute = /^\/api\/mobile\/v1\/results\/([^/]+)$/.exec(path);
      if (resultRoute) {
        routeClass = 'native-results'; requireMethod(req, res, ['GET']); const puzzle = getPublishedPuzzle(resultRoute[1], now, puzzles);
        const player = await playerFor(requiredSession()), result = await readOwned(player,store=>store.puzzleResult(player.id,puzzle.id,'accuracy'));
        json(res, 200, { puzzleId: puzzle.id, serverDate: utcDate(now), ranking: 'accuracy', result }); return;
      }
      const boardRoute = /^\/api\/mobile\/v1\/leaderboard\/([^/]+)$/.exec(path);
      if (boardRoute) {
        routeClass = 'native-leaderboard'; requireMethod(req, res, ['GET']); const puzzle = getPublishedPuzzle(boardRoute[1], now, puzzles);
        let me: CommunityPlayer | undefined;
        if (own) {
          const current = await community.playerForSession(own.id);
          // An expired member login never blocks the public board or grants a
          // private identity. Personalization requires a verified matching member.
          if (current && !current.mergedInto && (current.accountId === null && !identity || current.accountId === identity?.id)) me = current;
        }
        const snapshot = me?await readOwned(me,store=>store.leaderboardSnapshot(puzzle.id,'accuracy',me!.id)):await community.leaderboardSnapshot(puzzle.id,'accuracy',null);
        json(res, 200, { puzzleId: puzzle.id, ranking: 'accuracy', entries: snapshot.entries.map(row => ({ ...row, isYou: me?.displayName != null && row.displayName === me.displayName })),
          yourEntry: snapshot.yourEntry, totalEntries: snapshot.totalEntries, serverDate: utcDate(now) }); return;
      }
      if (path === `${NATIVE_API_PREFIX}/puzzles` || path === `${NATIVE_API_PREFIX}/puzzles/today`) {
        routeClass = 'native-puzzles'; requireMethod(req, res, ['GET']);
        if (path.endsWith('/today')) {
          const today = puzzles.find(puzzle => puzzle.id === utcDate(now));
          if (!today) {
            json(res, 404, { error: { code: 'PUZZLE_UNAVAILABLE', message: 'No puzzle is scheduled for today.' },
              latestPublishedId: puzzles.filter(puzzle => puzzle.id <= utcDate(now)).at(-1)?.id ?? null, ...time });
          } else json(res, 200, { puzzle: nativePuzzle(today), ...time });
        } else json(res, 200, { puzzles: puzzles.filter(puzzle => puzzle.id <= utcDate(now)).map(nativePuzzle), ...time });
        return;
      }
      const puzzleRoute = new RegExp('^'+NATIVE_API_PREFIX+'/puzzles/([^/]+)(?:/(audio|preview))?$').exec(path);
      if (puzzleRoute) {
        routeClass = 'native-puzzles'; requireMethod(req, res, ['GET']);
        const puzzle = getPublishedPuzzle(puzzleRoute[1], now, puzzles);
        if (!puzzleRoute[2]) { json(res, 200, { puzzle: nativePuzzle(puzzle), ...time }); return; }
        if (puzzleRoute[2] === 'preview') {
          routeClass = 'native-waveform-preview';
          json(res,200,{puzzleId:puzzle.id,number:puzzle.number,waveform:nativeWaveformPreview(audioCache.get(ciphertextFor(puzzle)).identity)});return;
        }
        const encoding = audioEncoding(req.headers['accept-encoding']);
        res.setHeader('Vary', 'Accept-Encoding');
        if (!encoding) throw new ApiError(406, 'AUDIO_ENCODING_NOT_ACCEPTABLE', 'No supported audio encoding was accepted.');
        const audio = audioCache.get(ciphertextFor(puzzle))[encoding];
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': audio.byteLength,
          ...(encoding === 'gzip' ? { 'Content-Encoding': 'gzip' } : {}),
          'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
        res.end(audio); return;
      }
      const progressRoute = /^\/api\/mobile\/v1\/progress\/([^/]+)(?:\/(guess|activity|hint|clue|reset))?$/.exec(path);
      if (progressRoute) {
        routeClass = 'native-progress'; const action = progressRoute[2];
        requireMethod(req, res, action ? ['POST'] : ['GET']);
        const puzzle = getPublishedPuzzle(progressRoute[1], now, puzzles), initial = initialProgress(puzzle);
        const body = action ? object(await readJson(req), action === 'guess' ? ['revision', 'operationId', 'cipher', 'value', 'elapsedSeconds']
          : action === 'activity' ? ['revision', 'operationId', 'leaseId', 'state'] : ['revision']) : undefined;
        const revision = body ? validateRevision(body.revision) : undefined;
        const player = await playerFor(requiredSession());
        if (!action) {
          const data = await readOwned(player,async store=>exposure(puzzle,await store.getProgress(player.id,puzzle.id)??initial));
          json(res, 200, { ...data, playerBinding: bindingFor(player), ...time }); return;
        }
        assertBinding(player);
        if (action === 'reset') resetProgress(puzzle, initial);
        conflict = { player, sessionId: requiredSession().id, puzzle,...(providerPolicy?{owner:ownerFor(player)}:{}) };
        const current = providerPolicy?await readOwned(player,async store=>await store.getProgress(player.id,puzzle.id)??initial):await repository.getProgress(player.id, puzzle.id) ?? initial;
        const input = action === 'guess' ? validateGuessInput(puzzle, body) : action === 'activity' ? validateActivityInput(body) : undefined;
        const replay = (p: Progress) => action === 'guess' ? isGuessReplay(p, input as ReturnType<typeof validateGuessInput>)
          : action === 'activity' ? isActivityReplay(p, input as ReturnType<typeof validateActivityInput>)
          : action === 'clue' ? p.clueRevealed === true : action === 'hint' && p.hintUsed;
        if (replay(current)) { await settled(player); json(res, 200, { ...exposure(puzzle, current), ...time }); return; }
        function change(p: Progress): Progress {
          if (action === 'activity') return activityProgress(puzzle, p, input, now);
          if ((action === 'clue' || action === 'hint') && !p.timing && p.status !== 'solved' && !p.automatic?.failedAt) {
            throw new ApiError(409, 'ACTIVITY_REQUIRED', 'Receive and resume this puzzle before using a hint.');
          }
          if (action === 'clue') return revealClueProgress(p);
          if (action === 'hint') return hintProgress(puzzle, p, now);
          // A guessed time cannot enrol timing or bypass the foreground lease.
          assertAutomaticActive(p);
          if (p.status === 'solved') throw new ApiError(409, 'PUZZLE_SOLVED', 'This puzzle has already been solved.');
          if (!p.timing?.activeSince || typeof req.headers['x-ghost-lease'] !== 'string'
            || req.headers['x-ghost-lease'] !== p.timing.leaseId
            || now.getTime() < Date.parse(p.timing.activeSince)
            || now.getTime() - Date.parse(p.timing.activeSince) > ACTIVE_LEASE_MS) {
            throw new ApiError(409, 'ACTIVITY_LEASE_CONFLICT', 'Resume this puzzle before entering a guess.');
          }
          return guessProgress(puzzle, p, input, now);
        }
        let progress: Progress;
        try { progress = await guarded(player, store => store.mutateProgress(player.id, puzzle.id, revision!, initial, now, change)); }
        catch (error) {
          if (!(error instanceof ApiError) || error.code !== 'REVISION_CONFLICT') throw error;
          const latest = providerPolicy?await readOwned(player,async store=>await store.getProgress(player.id,puzzle.id)??initial):await repository.getProgress(player.id, puzzle.id) ?? initial;
          if (!replay(latest)) throw error;
          progress = latest;
        }
        if(!providerPolicy)await settled(player);
        json(res, 200, { ...exposure(puzzle, progress), ...time }); return;
      }
      throw new ApiError(404, 'NOT_FOUND', 'Native API route not found.');
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) { res.destroy(); return; }
      let failure = error instanceof ApiError && (error.status < 500 || ['AUTH_UNAVAILABLE', 'HISTORY_UNAVAILABLE', 'DELETION_REVIEW_UNAVAILABLE'].includes(error.code)) ? error
        : new ApiError(500, 'INTERNAL_ERROR', 'The request could not be completed.');
      let saved: ReturnType<typeof exposure> | undefined;
      if (failure.code === 'REVISION_CONFLICT' && conflict) {
        try {
          if(providerPolicy&&conflict.owner){
            saved=await withNativeOwner(community,conflict.owner,options.clock?.()??new Date(),options.auth?.accountControls,
              async store=>exposure(conflict!.puzzle,await store.getProgress(conflict!.player.id,conflict!.puzzle.id)??initialProgress(conflict!.puzzle)));
          }else{
          const current = await community.playerForSession(conflict.sessionId);
          if (!current || current.id !== conflict.player.id || current.accountId !== conflict.player.accountId || current.mergedInto) throw new ApiError(409, 'PLAYER_CHANGED', 'Your player changed. Reload before continuing.');
          saved = exposure(conflict.puzzle, await repository.getProgress(conflict.player.id, conflict.puzzle.id) ?? initialProgress(conflict.puzzle));
          }
        } catch (error) { failure = error instanceof ApiError && (error.code === 'PLAYER_CHANGED'||providerPolicy&&error.status<500) ? error : new ApiError(500, 'INTERNAL_ERROR', 'The request could not be completed.'); }
      }
      if (failure.status >= 500) {
        try { options.logger?.({ code: 'INTERNAL_ERROR', method: ['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS', 'PATCH'].includes(req.method ?? '') ? req.method! : 'OTHER', routeClass, requestId }); } catch { /* No secrets or exception payloads. */ }
      }
      if (failure.status === 413 || failure.status === 415) res.setHeader('Connection', 'close');
      json(res, failure.status, { error: { code: failure.code, message: failure.message }, ...saved });
    }
  };
}
