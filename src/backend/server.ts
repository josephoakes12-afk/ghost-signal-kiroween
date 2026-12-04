// Local and hosted daily API, implemented by Integration Assistant. No static UI/file serving.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { AudioResponseCache, audioEncoding } from './audio-response.js';
import {
  PUZZLES, validateCatalog, utcDate, nextResetAt, getPublishedPuzzle,
  publicPuzzle, ciphertextFor,
} from './catalog.js';
import {
  initialProgress, validateRevision, saveProgress, hintProgress,
  revealClueProgress,
  checkProgress, resetProgress,
  guessProgress, validateGuessInput, isGuessReplay,
  activityProgress, validateActivityInput, isActivityReplay,
} from './progress.js';
import type { ProgressRepository, SessionRecord } from './repository.js';
import { ApiError, type Progress, type PuzzleDefinition } from './types.js';
import {AppleBudget} from './apple-budget.js';

const MAX_BODY_BYTES = 8192;
const LOCAL_COOKIE = 'gs_session';
const HOSTED_COOKIE = '__Host-gs_session';

export function json(res: ServerResponse, code: number, value: unknown): void {
  const payload = JSON.stringify(value); // Serialize before committing headers.
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

export function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !keys.includes(key))) {
    throw new ApiError(400, 'INVALID_REQUEST', 'Unexpected request fields.');
  }
  return value as Record<string, unknown>;
}

function declaredBodyLength(req: IncomingMessage): number | undefined {
  const value = req.headers['content-length'];
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new ApiError(400, 'INVALID_REQUEST', 'Invalid request size.');
  }
  return Number(value);
}

export async function readJson(req: IncomingMessage): Promise<unknown> {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    req.resume();
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use application/json.');
  }
  const declared = declaredBodyLength(req);
  if (declared !== undefined && declared > MAX_BODY_BYTES) {
    req.resume();
    throw new ApiError(413, 'BODY_TOO_LARGE', 'Request body exceeds 8192 bytes.');
  }
  // Vercel's Node helper supplies a lazily parsed request.body getter. It can
  // throw on malformed JSON; accessing it must not expose adapter exceptions.
  let parsed: unknown;
  try { parsed = (req as IncomingMessage & { body?: unknown }).body; }
  catch { throw new ApiError(400, 'INVALID_JSON', 'A valid JSON body is required.'); }
  if (parsed !== undefined) {
    let serialized: string | undefined;
    try { serialized = JSON.stringify(parsed); }
    catch { throw new ApiError(400, 'INVALID_JSON', 'A valid JSON body is required.'); }
    if (serialized === undefined) throw new ApiError(400, 'INVALID_JSON', 'A valid JSON body is required.');
    if (Buffer.byteLength(serialized, 'utf8') > MAX_BODY_BYTES) {
      throw new ApiError(413, 'BODY_TOO_LARGE', 'Request body exceeds 8192 bytes.');
    }
    return parsed;
  }
  if (req.readableEnded) throw new ApiError(400, 'INVALID_JSON', 'A valid JSON body is required.');
  return new Promise((resolve, reject) => {
    let length = 0;
    let failed = false;
    let chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      if (failed) return;
      length += chunk.length;
      if (length > MAX_BODY_BYTES) {
        failed = true;
        chunks = [];
        reject(new ApiError(413, 'BODY_TOO_LARGE', 'Request body exceeds 8192 bytes.'));
      } else chunks.push(chunk);
    });
    req.once('end', () => {
      if (failed) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new ApiError(400, 'INVALID_JSON', 'A valid JSON body is required.')); }
    });
    req.once('aborted', () => reject(new ApiError(400, 'INCOMPLETE_REQUEST', 'Incomplete request.')));
    req.once('error', () => reject(new ApiError(400, 'INCOMPLETE_REQUEST', 'Incomplete request.')));
  });
}

export function cookieToken(req: IncomingMessage, name: string): string {
  const values = (req.headers.cookie ?? '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(name + '='));
  const token = values.length === 1 ? values[0].slice(name.length + 1) : '';
  return /^[A-Za-z0-9_-]{43}$/.test(token) && Buffer.from(token, 'base64url').toString('base64url') === token ? token : '';
}

export function requireMethod(req: IncomingMessage, res: ServerResponse, methods: string[]): void {
  if (!methods.includes(req.method ?? '')) {
    res.setHeader('Allow', methods.join(', '));
    throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
  }
}

export interface BackendLogEvent {
  code: string;
  method: string;
  routeClass: string;
  requestId: string;
}

/** Request-owned canonical progress access. A callback must settle its one
 * transaction before returning; the HTTP adapter serializes only afterwards. */
export interface ProgressOwnerScope {
  readonly ownerId: string;
  readonly repository: Pick<ProgressRepository, 'getProgress' | 'mutateProgress'>;
  readonly binding?: { readonly binding: string; readonly required: boolean };
}
export type WithProgressOwner = <T>(req: IncomingMessage, session: Readonly<SessionRecord>, now: Date,
  work: (scope: ProgressOwnerScope) => Promise<T>) => Promise<T>;
/** Fixed trusted lifecycle delegate. Input is captured by the HTTP adapter;
 * results are serialized only after its owning transaction settles. */
export type SessionOwnerInput = Readonly<{operation:'connect'|'remove';token:string;session:Readonly<SessionRecord>|null;rateKey?:string}>;
export type SessionOwnerResult = Readonly<{operation:'connect';token:string;session:Readonly<SessionRecord>;existingSession:boolean}|{operation:'remove';deleted:true}>;
export type WithSessionOwner = (req:IncomingMessage,input:SessionOwnerInput,now:Date)=>Promise<SessionOwnerResult>;
export type EarlyAuthPath='/api/auth/oauth'|'/api/auth/oauth/redirect'|'/api/auth/verify';
export interface EarlyAuthExtension{
  /** Trusted CPU-only predicate; no body consumption, network, writes or logs. */
  claims(req:IncomingMessage):boolean;
  handle(req:IncomingMessage,res:ServerResponse,context:{path:EarlyAuthPath;origin:string;now:Date;cookieName:string;budget:AppleBudget}):Promise<void>;
}

export interface BackendHandlerOptions {
  store: ProgressRepository;
  clock?: () => Date;
  puzzles?: readonly PuzzleDefinition[];
  origins: readonly string[];
  secureCookies?: boolean;
  logger?: (event: BackendLogEvent) => void;
  rateLimit?: { secret: string; getClientIp: (req: IncomingMessage) => string };
  cronSecret?: string;
  resolveProgressOwner?: (req: IncomingMessage, sessionId: string, now: Date) => Promise<string>;
  progressOwnerBinding?: (ownerId: string) => Promise<{ binding: string; required: boolean }>;
  withProgressOwner?: WithProgressOwner;
  withSessionOwner?: WithSessionOwner;
  earlyAuthExtension?:EarlyAuthExtension;
  extension?: (req: IncomingMessage, res: ServerResponse, context: { path: string; now: Date; cookieName: string }) => Promise<boolean>;
}

export type BackendOptions = Omit<BackendHandlerOptions, 'origins'> & { origins?: readonly string[] };

function validateOrigins(origins: readonly string[]): void {
  const hosts = new Set<string>();
  if (origins.length === 0) throw new TypeError('Configure at least one trusted origin.');
  for (const origin of origins) {
    const url = new URL(origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin || hosts.has(url.host)) {
      throw new TypeError('Trusted origins must be distinct canonical HTTP(S) origins.');
    }
    hosts.add(url.host);
  }
}

function routeClass(path: string): string {
  if (path === '/') return 'root';
  if (path === '/api/session') return 'session';
  if (path === '/api/health' || path === '/api/ready') return 'health';
  if (path === '/api/internal/cleanup') return 'cleanup';
  if (path.startsWith('/api/puzzles/')) return 'puzzles';
  if (path === '/api/puzzles') return 'puzzles';
  if (path.startsWith('/api/progress/')) return 'progress';
  if (path.startsWith('/api/player')) return 'player';
  if (path.startsWith('/api/leaderboard/')) return 'leaderboard';
  if (path.startsWith('/api/community/')) return 'community';
  if (path.startsWith('/api/account/')) return 'account';
  return 'unknown';
}

function progressBodyKeys(action: string | undefined): string[] {
  return action === 'activity' ? ['revision', 'operationId', 'leaseId', 'state'] : action === 'guess'
    ? ['revision', 'operationId', 'cipher', 'value', 'elapsedSeconds']
    : action ? ['revision'] : ['revision', 'mappings', 'elapsedSeconds'];
}
type ProgressResponse = { status: number; body: unknown };
/** The optional guarded path keeps replay/conflict reads inside its captured
 * owner transaction. The existing unconfigured route below stays unchanged. */
async function scopedProgressResponse(scope: ProgressOwnerScope, puzzle: PuzzleDefinition, action: string | undefined,
  method: string, suppliedBinding: string | string[] | undefined, body: Record<string, unknown> | undefined,
  now: Date): Promise<ProgressResponse> {
  const { repository: store, ownerId, binding } = scope, initial = initialProgress(puzzle);
  const ok = (progress: Progress): ProgressResponse => ({ status: 200, body: { progress } });
  if (method === 'GET') return { status: 200, body: { progress: await store.getProgress(ownerId, puzzle.id) ?? initial,
    ...(binding ? { playerBinding: binding.binding } : {}) } };
  if (binding?.required || suppliedBinding !== undefined) {
    const supplied = typeof suppliedBinding === 'string' ? suppliedBinding : '';
    const matches = timingSafeEqual(createHash('sha256').update(supplied).digest(), createHash('sha256').update(binding?.binding ?? '').digest());
    if (!binding || !/^[A-Za-z0-9_-]{43}$/.test(supplied) || !matches)
      throw new ApiError(409, 'PLAYER_CHANGED', 'Your player changed. Reload the puzzle before continuing.');
  }
  if (!body) throw new ApiError(400, 'INVALID_REQUEST', 'A progress request is required.');
  const revision = validateRevision(body.revision);
  if (action === 'reset') resetProgress(puzzle, initial);
  try {
    if (action === 'clue') {
      const current = await store.getProgress(ownerId, puzzle.id) ?? initial;
      if (current.clueRevealed) return ok(current);
      let progress: Progress;
      try { progress = await store.mutateProgress(ownerId, puzzle.id, revision, initial, now, revealClueProgress); }
      catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'REVISION_CONFLICT') throw error;
        const latest = await store.getProgress(ownerId, puzzle.id) ?? initial;
        if (!latest.clueRevealed) throw error;
        progress = latest;
      }
      return ok(progress);
    }
    if (action === 'activity' || action === 'guess') {
      const input = action === 'activity' ? validateActivityInput(body) : validateGuessInput(puzzle, body);
      const replay = (saved: Progress) => action === 'activity'
        ? isActivityReplay(saved, input as ReturnType<typeof validateActivityInput>)
        : isGuessReplay(saved, input as ReturnType<typeof validateGuessInput>);
      const current = await store.getProgress(ownerId, puzzle.id) ?? initial;
      if (replay(current)) return ok(current);
      let progress: Progress;
      try { progress = await store.mutateProgress(ownerId, puzzle.id, revision, initial, now, saved => action === 'activity'
        ? activityProgress(puzzle, saved, input as ReturnType<typeof validateActivityInput>, now)
        : guessProgress(puzzle, saved, input as ReturnType<typeof validateGuessInput>, now)); }
      catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'REVISION_CONFLICT') throw error;
        const latest = await store.getProgress(ownerId, puzzle.id) ?? initial;
        if (!replay(latest)) throw error;
        progress = latest;
      }
      return ok(progress);
    }
    let result: 'incomplete' | 'incorrect' | 'correct' | undefined;
    const progress = await store.mutateProgress(ownerId, puzzle.id, revision, initial, now, current => {
      if (action === 'hint') return hintProgress(puzzle, current, now);
      if (action === 'check') {
        const checked = checkProgress(puzzle, current, now); result = checked.result;
        if (result === 'correct' && !checked.progress.solvedAt) checked.progress.solvedAt = now.toISOString();
        return checked.progress;
      }
      return saveProgress(puzzle, current, body, now);
    });
    return { status: 200, body: result ? { result, progress } : { progress } };
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'REVISION_CONFLICT') throw error;
    // Do not throw this projection to the global catch, which would re-read
    // through the unscoped repository after releasing the captured owner.
    return { status: error.status, body: { error: { code: error.code, message: error.message },
      progress: await store.getProgress(ownerId, puzzle.id) ?? initial } };
  }
}

export function createBackendHandler(options: BackendHandlerOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  validateOrigins(options.origins);
  const origins = [...options.origins];
  return internalHandler(options, () => origins, options.secureCookies ?? true);
}

export function createBackendServer(options: BackendOptions) {
  // Local trust comes from the actual bound loopback port, never caller Host.
  const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
    void handler(req, res).catch(() => { res.destroy(); });
  });
  const handler = internalHandler(options, () => {
    const address = server.address();
    return address && typeof address === 'object' && address.address === '127.0.0.1'
      ? [`http://127.0.0.1:${address.port}`] : [];
  }, options.secureCookies ?? false);
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 1000;
  return server;
}

function internalHandler(
  { store, clock = () => new Date(), puzzles = PUZZLES, logger, rateLimit, cronSecret, resolveProgressOwner, progressOwnerBinding, withProgressOwner, withSessionOwner, earlyAuthExtension:inputEarly, extension }: BackendOptions,
  originsForRequest: () => readonly string[],
  secureCookies: boolean,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  validateCatalog(puzzles);
  if (rateLimit && !rateLimit.secret) throw new TypeError('A rate-limit secret is required.');
  if (withProgressOwner !== undefined && typeof withProgressOwner !== 'function') throw new TypeError('A request-owned progress callback is required.');
  if(withSessionOwner!==undefined&&typeof withSessionOwner!=='function')throw new TypeError('A request-owned session callback is required.');
  let earlyAuthExtension:Readonly<EarlyAuthExtension>|undefined;
  if(inputEarly!==undefined){
    const fields=inputEarly&&Object.getOwnPropertyDescriptors(inputEarly);
    if(!fields||Reflect.ownKeys(inputEarly).sort().join(',')!=='claims,handle'||['claims','handle'].some(key=>!fields[key]||!Object.hasOwn(fields[key],'value')||typeof fields[key].value!=='function'))throw new TypeError('A fixed early Auth extension is required.');
    earlyAuthExtension=Object.freeze({claims:fields.claims.value!,handle:fields.handle.value!});
  }
  const earlyPaths:readonly string[]=['/api/auth/oauth','/api/auth/oauth/redirect','/api/auth/verify'];
  const cookieName = secureCookies ? HOSTED_COOKIE : LOCAL_COOKIE;
  const cookieScope = secureCookies ? 'Path=/; Secure; HttpOnly; SameSite=Lax' : 'Path=/api; HttpOnly; SameSite=Lax';
  const audioCache = new AudioResponseCache();

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Only these literal Auth paths may claim this hook. Its one budget exists
    // before the CPU gates and before ANY generic rate/body/extension work.
    const earlyBudget=earlyAuthExtension&&earlyPaths.includes(req.url??'')?new AppleBudget():undefined;
    let conflict: { sessionId: string; puzzle: PuzzleDefinition } | undefined;
    const requestId = randomUUID();
    let classifiedRoute = 'unknown';
    function logFailure() {
      try { logger?.({ code: 'INTERNAL_ERROR', method: ['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS', 'PATCH'].includes(req.method ?? '') ? req.method! : 'OTHER', routeClass: classifiedRoute, requestId }); }
      catch { /* Logging must never break error recovery. */ }
    }
    try {
      res.setHeader('X-Request-Id', requestId);
      const actualOrigin = originsForRequest().find(origin => new URL(origin).host === req.headers.host);
      if (!actualOrigin) throw new ApiError(403, 'FORBIDDEN_HOST', 'Untrusted request host.');
      if (req.headers.origin && req.headers.origin !== actualOrigin) {
        throw new ApiError(403, 'FORBIDDEN_ORIGIN', 'Cross-origin requests are not supported.');
      }
      if (req.headers['sec-fetch-site'] === 'cross-site') {
        throw new ApiError(403, 'FORBIDDEN_ORIGIN', 'Cross-site requests are not supported.');
      }
      if ((req.url?.length ?? 0) > 2048 || req.url?.includes('?')) {
        throw new ApiError(400, 'INVALID_REQUEST', 'Query parameters are not supported.');
      }
      let path: string;
      try { path = decodeURIComponent(req.url ?? '/'); }
      catch { throw new ApiError(400, 'INVALID_REQUEST', 'Invalid URL encoding.'); }
      classifiedRoute = routeClass(path);
      if (['GET', 'HEAD'].includes(req.method ?? '') &&
          ((declaredBodyLength(req) ?? 0) !== 0 || req.headers['transfer-encoding'])) {
        throw new ApiError(400, 'INVALID_REQUEST', 'Read requests must not contain a body.');
      }
      // One clock snapshot drives release, reset and session checks throughout.
      const now = clock();
      const time = { serverTime: now.toISOString(), nextResetAt: nextResetAt(now) };
      if(earlyBudget){
        const claimed:unknown=earlyAuthExtension!.claims(req);if(typeof claimed!=='boolean'){if(claimed&&typeof claimed==='object')void Promise.resolve(claimed).catch(()=>{});throw new TypeError('Early Auth claims must be synchronous boolean values.');}
        if(claimed){await earlyAuthExtension!.handle(req,res,{path:path as EarlyAuthPath,origin:actualOrigin,now,cookieName,budget:earlyBudget});return;}
      }
      let rateKey: string | undefined;
      async function consume(key: string, limit: number, seconds: number) {
        if (!store.consumeRateLimit) throw new Error('Distributed rate limiting is unavailable.');
        if (!await store.consumeRateLimit(key, limit, seconds, now)) {
          const retry = Math.max(1, Math.ceil((seconds * 1000 - now.getTime() % (seconds * 1000)) / 1000));
          res.setHeader('Retry-After', String(retry));
          throw new ApiError(429, 'RATE_LIMITED', 'Too many requests. Try again later.');
        }
      }
      if (rateLimit) {
        const ip = rateLimit.getClientIp(req);
        if (!ip || typeof ip !== 'string') throw new Error('Trusted client address is unavailable.');
        rateKey = createHmac('sha256', rateLimit.secret).update('sessions:' + ip).digest('hex');
        await consume(createHmac('sha256', rateLimit.secret).update('requests:' + ip).digest('hex'), 180, 60);
      }

      if (path === '/') {
        requireMethod(req, res, ['GET']);
        json(res, 200, { service: 'Ghost Signal API', health: '/api/health', readiness: '/api/ready' });
        return;
      }
      if (path === '/api/ready') {
        requireMethod(req, res, ['GET']);
        if (store.checkHealth) await store.checkHealth();
        else if (!secureCookies) await store.getProgress('', '');
        else throw new Error('Hosted readiness check is unavailable.');
        json(res, 200, { status: 'ready', ...time });
        return;
      }
      if (path === '/api/internal/cleanup') {
        if (!cronSecret) throw new ApiError(404, 'NOT_FOUND', 'API route not found.');
        requireMethod(req, res, ['GET']);
        const supplied = createHash('sha256').update(req.headers.authorization ?? '').digest();
        const expected = createHash('sha256').update('Bearer ' + cronSecret).digest();
        if (!timingSafeEqual(supplied, expected)) throw new ApiError(401, 'UNAUTHORIZED', 'Authorization required.');
        if (!store.cleanup) throw new Error('Cleanup is unavailable.');
        json(res, 200, { cleaned: await store.cleanup(now) });
        return;
      }

      if (path === '/api/health') {
        requireMethod(req, res, ['GET']);
        json(res, 200, { status: 'ok', ...time });
        return;
      }
      if (extension && await extension(req, res, { path, now, cookieName })) return;
      if (path === '/api/session') {
        requireMethod(req, res, ['POST', 'DELETE']);
        let token = cookieToken(req, cookieName);
        let session = await store.findSession(token, now);
        if(withSessionOwner){
          // Network input is consumed before entering the owning transaction.
          if(req.method==='POST')object(await readJson(req),[]);
          let result:SessionOwnerResult;
          try{result=await withSessionOwner(req,Object.freeze({operation:req.method==='DELETE'?'remove':'connect',token,session:session?Object.freeze({...session}):null,...(rateKey?{rateKey}:{})}),now);}
          catch(error){if(error instanceof ApiError&&error.status===429&&error.code==='RATE_LIMITED')res.setHeader('Retry-After',String(Math.max(1,Math.ceil((3600000-now.getTime()%3600000)/1000))));throw error;}
          if(req.method==='DELETE'){
            if(result.operation!=='remove')throw new Error('Invalid session lifecycle response.');
            res.setHeader('Set-Cookie',`${cookieName}=; ${cookieScope}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`);json(res,200,{deleted:true});return;
          }
          if(result.operation!=='connect')throw new Error('Invalid session lifecycle response.');
          const ttl=Math.max(0,Math.floor((Date.parse(result.session.expiresAt)-now.getTime())/1000));
          res.setHeader('Set-Cookie',`${cookieName}=${result.token}; ${cookieScope}; Max-Age=${ttl}`);json(res,200,{expiresAt:result.session.expiresAt,existingSession:result.existingSession});return;
        }
        if (req.method === 'DELETE') {
          if (!session) throw new ApiError(401, 'SESSION_REQUIRED', 'Start an anonymous session first.');
          if (!store.deleteSession) throw new Error('Session deletion is unavailable.');
          await store.deleteSession(session.id);
          res.setHeader('Set-Cookie', `${cookieName}=; ${cookieScope}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`);
          json(res, 200, { deleted: true });
          return;
        }
        object(await readJson(req), []);
        // Classify the cookie supplied with this request, before a missing or
        // expired session is replaced. This exposes no token or saved state.
        const existingSession = session !== null;
        if (!session) {
          if (rateKey) await consume(rateKey, 30, 3600);
          ({ token, session } = await store.createSession(now));
        }
        const ttl = Math.max(0, Math.floor((Date.parse(session.expiresAt) - now.getTime()) / 1000));
        res.setHeader('Set-Cookie', `${cookieName}=${token}; ${cookieScope}; Max-Age=${ttl}`);
        json(res, 200, { expiresAt: session.expiresAt, existingSession });
        return;
      }
      if (path === '/api/puzzles' || path === '/api/puzzles/today') {
        requireMethod(req, res, ['GET']);
        if (path.endsWith('/today')) {
          const today = puzzles.find(puzzle => puzzle.id === utcDate(now));
          if (!today) {
            const latestPublishedId = puzzles.filter(puzzle => puzzle.id <= utcDate(now)).at(-1)?.id ?? null;
            json(res, 404, {
              error: { code: 'PUZZLE_UNAVAILABLE', message: 'No puzzle is scheduled for today.' },
              ...time, latestPublishedId,
            });
          } else json(res, 200, { puzzle: publicPuzzle(today), ...time });
        } else {
          json(res, 200, { puzzles: puzzles.filter(puzzle => puzzle.id <= utcDate(now)).map(publicPuzzle), ...time });
        }
        return;
      }
      const puzzleRoute = /^\/api\/puzzles\/([^/]+)(\/audio)?$/.exec(path);
      if (puzzleRoute) {
        requireMethod(req, res, ['GET']);
        const puzzle = getPublishedPuzzle(puzzleRoute[1], now, puzzles);
        if (puzzleRoute[2]) {
          res.setHeader('Vary', 'Accept-Encoding');
          const encoding = audioEncoding(req.headers['accept-encoding']);
          if (!encoding) throw new ApiError(406, 'AUDIO_ENCODING_NOT_ACCEPTABLE', 'No supported audio encoding was accepted.');
          const audio = audioCache.get(ciphertextFor(puzzle))[encoding];
          res.writeHead(200, {
            'Content-Type': 'audio/wav',
            'Content-Length': audio.byteLength,
            ...(encoding === 'gzip' ? { 'Content-Encoding': 'gzip' } : {}),
            'Cache-Control': 'public, max-age=31536000, immutable',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(audio);
        } else json(res, 200, { puzzle: publicPuzzle(puzzle), ...time });
        return;
      }
      const progressRoute = /^\/api\/progress\/([^/]+)(?:\/(hint|clue|check|reset|guess|activity))?$/.exec(path);
      if (progressRoute) {
        const action = progressRoute[2];
        requireMethod(req, res, action ? ['POST'] : ['GET', 'PUT']);
        const puzzle = getPublishedPuzzle(progressRoute[1], now, puzzles);
        const session = await store.findSession(cookieToken(req, cookieName), now);
        if (!session) throw new ApiError(401, 'SESSION_REQUIRED', 'Start an anonymous session first.');
        if (withProgressOwner) {
          // Fully consume/validate network input BEFORE opening a SQL scope.
          const body = req.method === 'GET' ? undefined : object(await readJson(req), progressBodyKeys(action));
          if (body) validateRevision(body.revision);
          const response = await withProgressOwner(req, Object.freeze({ ...session }), now,
            scope => scopedProgressResponse(scope, puzzle, action, req.method!, req.headers['x-ghost-player'], body, now));
          json(res, response.status, response.body);
          return;
        }
        const ownerId = resolveProgressOwner ? await resolveProgressOwner(req, session.id, now) : session.id;
        const binding = progressOwnerBinding ? await progressOwnerBinding(ownerId) : undefined;
        const initial = initialProgress(puzzle);
        if (req.method === 'GET') {
          json(res, 200, { progress: await store.getProgress(ownerId, puzzle.id) ?? initial,
            ...(binding ? { playerBinding: binding.binding } : {}) });
          return;
        }
        const suppliedBinding = req.headers['x-ghost-player'];
        if (binding?.required || suppliedBinding !== undefined) {
          const supplied = typeof suppliedBinding === 'string' ? suppliedBinding : '';
          const matches = timingSafeEqual(createHash('sha256').update(supplied).digest(),
            createHash('sha256').update(binding?.binding ?? '').digest());
          if (!binding || !/^[A-Za-z0-9_-]{43}$/.test(supplied) || !matches)
            throw new ApiError(409, 'PLAYER_CHANGED', 'Your player changed. Reload the puzzle before continuing.');
        }
        const body = object(await readJson(req), action === 'activity' ? ['revision', 'operationId', 'leaseId', 'state'] : action === 'guess'
          ? ['revision', 'operationId', 'cipher', 'value', 'elapsedSeconds']
          : action ? ['revision'] : ['revision', 'mappings', 'elapsedSeconds']);
        const revision = validateRevision(body.revision);
        // Reject before CAS/mutation, including stale callers of the old action.
        if (action === 'reset') resetProgress(puzzle, initial);
        conflict = { sessionId: ownerId, puzzle };
        if (action === 'clue') {
          const current = await store.getProgress(ownerId, puzzle.id) ?? initial;
          // A retry after a lost response must not consume another revision,
          // including when another operation has advanced this attempt.
          if (current.clueRevealed) { json(res, 200, { progress: current }); return; }
          let progress: Progress;
          try {
            progress = await store.mutateProgress(ownerId, puzzle.id, revision, initial, now, revealClueProgress);
          } catch (error) {
            if (!(error instanceof ApiError) || error.code !== 'REVISION_CONFLICT') throw error;
            const latest = await store.getProgress(ownerId, puzzle.id) ?? initial;
            if (!latest.clueRevealed) throw error;
            progress = latest;
          }
          json(res, 200, { progress }); return;
        }
        if (action === 'activity') {
          const input = validateActivityInput(body);
          const current = await store.getProgress(ownerId, puzzle.id) ?? initial;
          if (isActivityReplay(current, input)) { json(res, 200, { progress: current }); return; }
          let progress: Progress;
          try {
            progress = await store.mutateProgress(ownerId, puzzle.id, revision, initial, now,
              saved => activityProgress(puzzle, saved, input, now));
          } catch (error) {
            if (!(error instanceof ApiError) || error.code !== 'REVISION_CONFLICT') throw error;
            const latest = await store.getProgress(ownerId, puzzle.id) ?? initial;
            if (!isActivityReplay(latest, input)) throw error;
            progress = latest;
          }
          json(res, 200, { progress }); return;
        }
        if (action === 'guess') {
          const input = validateGuessInput(puzzle, body);
          const current = await store.getProgress(ownerId, puzzle.id) ?? initial;
          if (isGuessReplay(current, input)) { json(res, 200, { progress: current }); return; }
          let progress: Progress;
          try {
            progress = await store.mutateProgress(ownerId, puzzle.id, revision, initial, now,
              saved => guessProgress(puzzle, saved, input, now));
          } catch (error) {
            // Two copies of one operation can race after the pre-read. The
            // committed receipt wins; unrelated concurrent edits still 409.
            if (!(error instanceof ApiError) || error.code !== 'REVISION_CONFLICT') throw error;
            const latest = await store.getProgress(ownerId, puzzle.id) ?? initial;
            if (!isGuessReplay(latest, input)) throw error;
            progress = latest;
          }
          json(res, 200, { progress }); return;
        }
        let result: 'incomplete' | 'incorrect' | 'correct' | undefined;
        const progress = await store.mutateProgress(ownerId, puzzle.id, revision, initial, now, current => {
          if (action === 'hint') return hintProgress(puzzle, current, now);
          if (action === 'check') {
            const checked = checkProgress(puzzle, current, now);
            result = checked.result;
            if (result === 'correct' && !checked.progress.solvedAt) checked.progress.solvedAt = now.toISOString();
            return checked.progress;
          }
          return saveProgress(puzzle, current, body, now);
        });
        json(res, 200, result ? { result, progress } : { progress });
        return;
      }
      throw new ApiError(404, 'NOT_FOUND', 'API route not found.');
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) { logFailure(); res.destroy(); return; }
      let failure = error instanceof ApiError && (error.status < 500 || ['AUTH_UNAVAILABLE', 'AUTH_PROVIDER_UNAVAILABLE', 'AUTH_PASSWORD_UPDATED'].includes(error.code)) ? error
        : (error as { code?: unknown } | null)?.code === 'GS001'
          ? new ApiError(503, 'MIGRATION_IN_PROGRESS', 'The station is moving its saved signals. Please retry shortly.')
          : new ApiError(500, 'INTERNAL_ERROR', 'The request could not be completed.');
      if (failure.code === 'MIGRATION_IN_PROGRESS') res.setHeader('Retry-After', '30');
      if (failure.status === 413 || failure.code === 'UNSUPPORTED_MEDIA_TYPE') res.setHeader('Connection', 'close');
      let current: Progress | undefined;
      if (failure.code === 'REVISION_CONFLICT' && conflict) {
        try { current = await store.getProgress(conflict.sessionId, conflict.puzzle.id) ?? initialProgress(conflict.puzzle); }
        catch { failure = new ApiError(500, 'INTERNAL_ERROR', 'The request could not be completed.'); }
      }
      if (failure.status >= 500 && failure.code !== 'MIGRATION_IN_PROGRESS') logFailure();
      try {
        json(res, failure.status, {
          error: { code: failure.code, message: failure.message },
          ...(current ? { progress: current } : {}),
        });
      } catch {
        logFailure();
        if (!res.headersSent) {
          try { json(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'The request could not be completed.' } }); }
          catch { res.destroy(); }
        } else res.destroy();
      }
    }
  };
}
