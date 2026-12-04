/**
 * Ghost Signal – DailyClient
 *
 * Browser-side API client for the daily puzzle and progress API.
 * No DOM references; pure TypeScript with injected fetch.
 * Initial implementation by Kiro CLI, 5 November 2026; Integration Assistant completed queue,
 * conflict/lifecycle review and verification after Kiro reached a 429 limit.
 *
 * Contract:
 *   - All HTTP calls use relative /api paths with credentials:'same-origin',
 *     mode:'same-origin'. No auth tokens or cookie values are touched here.
 *   - Revision conflicts (409 REVISION_CONFLICT) adopt server state, preserve
 *     a recoverable draft and throw DailyClientError.
 *   - Debounced saves, serialised PUT queue, no concurrent PUTs.
 *   - Disposed client ignores stale responses/callbacks.
 */

// Browser-local wire types: importing backend types would emit a backend module
// in the unbundled public build even when that import is type-only.
export type Mapping = Record<string, string>;
export interface PublicPuzzle {
  id: string; number: number; date: string; clue: string; starters: Mapping;
  audioUrl: string; publishedAt: string;
}
export interface Progress {
  puzzleId: string; revision: number; mappings: Mapping; lockedMappings: Mapping;
  hintUsed: boolean; status: 'in_progress' | 'solved'; elapsedSeconds: number;
  clueRevealed?: true;
  updatedAt: string | null; solvedAt: string | null;
  automatic?: AutomaticProgress;
  timing?: TimingProgress;
  competition?: { version: 1; eligible: boolean; startedAs: 'member' | 'guest' | 'legacy'; startedAt: string };
}
export type ActivityState = 'resume' | 'heartbeat' | 'pause';
export interface TimingProgress {
  version: 1; totalMilliseconds: number; activeSince: string | null; leaseId: string | null;
  startedAt: string; eligible: boolean;
  operations: Array<{ id: string; leaseId: string; state: ActivityState }>;
}
export interface AutomaticProgress {
  version: 1; mistakeLimit: 5; mistakes: number; wrongGuesses: string[];
  feedback: Record<string, { value: string; correct: boolean }>;
  failedAt: string | null;
  operations: Array<{ id: string; cipher: string; value: string; elapsedSeconds: number }>;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface DailyMetadata {
  puzzle: PublicPuzzle;
  serverTime: string;
  nextResetAt: string;
}

export interface ArchiveMetadata {
  puzzles: PublicPuzzle[];
  serverTime: string;
  nextResetAt: string;
}

export interface DailySnapshot {
  puzzle: PublicPuzzle | null;
  progress: Progress | null;
  mappings: Mapping;
  elapsedSeconds: number;
  saveStatus: 'idle' | 'saving' | 'saved' | 'error' | 'conflict';
  actionPending: boolean;
  recoverableDraft: Mapping | null;
  error: DailyClientError | null;
  pendingGuesses: number;
}

export interface DailyClientOptions {
  fetchImpl?: FetchLike;
  debounceMs?: number;
  onChange?: (snapshot: DailySnapshot) => void;
  automatic?: boolean;
  /** Local heartbeat freshness only; never a source of saved puzzle time. */
  monotonicNow?: () => number;
}

export class DailyClientError extends Error {
  status: number;
  code: string;
  retryAfter: number | null;
  details: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    retryAfter: number | null = null,
    details: unknown = undefined,
  ) {
    super(message);
    this.name = 'DailyClientError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Shallow-copy a Mapping so callers cannot mutate internal state. */
function copyMapping(m: Mapping): Mapping {
  return { ...m };
}

/** Normalise a mapping value: trim and uppercase. */
function normalisePlain(v: string): string {
  if (typeof v !== 'string' || !/^[A-Za-z]?$/.test(v)) {
    throw new DailyClientError(0, 'INVALID_MAPPING_VALUE', 'Use one A–Z letter or leave the guess blank.');
  }
  return v.toUpperCase();
}

function copyProgress(progress: Progress): Progress {
  if (progress.clueRevealed !== undefined && progress.clueRevealed !== true)
    throw new DailyClientError(502, 'INVALID_RESPONSE', 'The written clue state is invalid.');
  const result = { ...progress, mappings: copyMapping(progress.mappings), lockedMappings: copyMapping(progress.lockedMappings) };
  if (progress.competition !== undefined) {
    const entry = progress.competition;
    if (!entry || entry.version !== 1 || typeof entry.eligible !== 'boolean'
      || !['member', 'guest', 'legacy'].includes(entry.startedAs) || entry.eligible !== (entry.startedAs === 'member')
      || typeof entry.startedAt !== 'string' || !Number.isFinite(Date.parse(entry.startedAt))
      || new Date(entry.startedAt).toISOString() !== entry.startedAt)
      throw new DailyClientError(502, 'INVALID_RESPONSE', 'The saved attempt eligibility could not be confirmed.');
    result.competition = { ...entry };
  }
  if (progress.automatic !== undefined) {
    const automatic = progress.automatic;
    const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
    const timestamp = (value: unknown) => value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
    if (!record(automatic) || automatic.version !== 1 || automatic.mistakeLimit !== 5
      || !Number.isInteger(automatic.mistakes) || automatic.mistakes < 0 || automatic.mistakes > 5
      || !Array.isArray(automatic.wrongGuesses) || automatic.wrongGuesses.length !== automatic.mistakes
      || automatic.wrongGuesses.some(pair => typeof pair !== 'string' || !/^[A-Z]{2}$/.test(pair))
      || new Set(automatic.wrongGuesses).size !== automatic.wrongGuesses.length
      || !timestamp(automatic.failedAt) || (automatic.failedAt !== null) !== (automatic.mistakes === 5)
      || !record(automatic.feedback) || Object.entries(automatic.feedback).some(([cipher, judgment]) => !/^[A-Z]$/.test(cipher)
        || !record(judgment) || !/^[A-Z]$/.test(String(judgment.value)) || typeof judgment.correct !== 'boolean'
        || progress.mappings[cipher] !== judgment.value)
      || !Array.isArray(automatic.operations) || automatic.operations.length > 64
      || automatic.operations.some(operation => !record(operation) || typeof operation.id !== 'string'
        || !/^[A-Za-z0-9_-]{8,80}$/.test(operation.id) || !/^[A-Z]$/.test(String(operation.cipher))
        || !/^[A-Z]?$/.test(String(operation.value)) || !Number.isSafeInteger(operation.elapsedSeconds)
        || operation.elapsedSeconds < 0 || operation.elapsedSeconds > 604800)
      || new Set(automatic.operations.map(operation => operation.id)).size !== automatic.operations.length) {
      throw new DailyClientError(502, 'INVALID_RESPONSE', 'The automatic puzzle state is invalid.');
    }
    result.automatic = {
      ...automatic, wrongGuesses: [...automatic.wrongGuesses],
      feedback: Object.fromEntries(Object.entries(automatic.feedback).map(([cipher, judgment]) => [cipher, { ...judgment }])),
      operations: automatic.operations.map(operation => ({ ...operation })),
    };
  }
  if (progress.timing !== undefined) {
    const timing = progress.timing;
    const timestamp = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
    const identifier = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(value);
    if (!timing || timing.version !== 1 || !Number.isSafeInteger(timing.totalMilliseconds)
      || timing.totalMilliseconds < 0 || timing.totalMilliseconds > 604800000
      || Math.floor(timing.totalMilliseconds / 1000) !== progress.elapsedSeconds
      || !timestamp(timing.startedAt) || typeof timing.eligible !== 'boolean'
      || (timing.activeSince !== null && !timestamp(timing.activeSince))
      || (timing.leaseId !== null && !identifier(timing.leaseId))
      || (timing.activeSince === null) !== (timing.leaseId === null)
      || !Array.isArray(timing.operations) || timing.operations.length > 64
      || timing.operations.some(operation => !operation || !identifier(operation.id) || !identifier(operation.leaseId)
        || !['resume', 'heartbeat', 'pause'].includes(operation.state))
      || new Set(timing.operations.map(operation => operation.id)).size !== timing.operations.length) {
      throw new DailyClientError(502, 'INVALID_RESPONSE', 'The activity timer state is invalid.');
    }
    result.timing = { ...timing, operations: timing.operations.map(operation => ({ ...operation })) };
  }
  return result;
}

interface GuessOperation { operationId: string; cipher: string; value: string; elapsedSeconds: number; puzzleId: string; sent?: boolean }
interface ActivityOperation { operationId: string; leaseId: string; state: ActivityState; puzzleId: string; revision?: number }
interface HeartbeatClock { monotonic: number; wall: number }
interface GuessLeaseCheckpoint {
  puzzleId: string; intent: number; revision: number; activeSince: string; sentAt: HeartbeatClock;
}
const RECENT_GUESS_HEARTBEAT_MS = 1_000;

/** Parse a Retry-After header value as a number of seconds (integer), or null. */
function parseRetryAfter(headers: Headers): number | null {
  const v = headers.get('retry-after');
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.ceil(n) : null;
}

/**
 * Unwrap an API response, throwing DailyClientError on non-2xx responses.
 * Preserves Retry-After and full error body via .details.
 */
async function unwrapResponse<T>(response: Response): Promise<T> {
  if (response.ok) {
    return response.json() as Promise<T>;
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const retryAfter = parseRetryAfter(response.headers);
  let code = 'API_ERROR';
  let message = `HTTP ${response.status}`;
  if (
    body !== null &&
    typeof body === 'object' &&
    'error' in (body as Record<string, unknown>)
  ) {
    const err = (body as { error?: { code?: string; message?: string } | null }).error;
    if (typeof err?.code === 'string') code = err.code;
    if (typeof err?.message === 'string') message = err.message;
  }
  throw new DailyClientError(response.status, code, message, retryAfter, body);
}

// ---------------------------------------------------------------------------
// DailyClient
// ---------------------------------------------------------------------------

export class DailyClient {
  // --- configuration --------------------------------------------------------
  private readonly _fetch: FetchLike;
  private readonly _debounceMs: number;
  private readonly _onChange: ((snapshot: DailySnapshot) => void) | undefined;
  private readonly _monotonicNow: () => number;
  private _automatic: boolean;
  private _automaticStarting = false;
  private _enablePromise: Promise<Progress> | null = null;
  private _guessOperations: GuessOperation[] = [];
  private _guessScheduled = false;
  private _guessBlocked = false;
  private readonly _leaseId = crypto.randomUUID();
  private _pendingActivity: ActivityOperation | null = null;
  private _activityDesired = false;
  private _activityIntent = 0;
  private _heartbeatPending: { intent: number; promise: Promise<Progress> } | null = null;
  private _requestedPause: ActivityOperation | null = null;
  private _recentGuessCheckpoint: GuessLeaseCheckpoint | null = null;

  // --- puzzle / progress state ----------------------------------------------
  private _puzzle: PublicPuzzle | null = null;
  private _progress: Progress | null = null;
  private _playerBinding: string | null = null;

  // --- optimistic mapping state --------------------------------------------
  /** Full set of cipher keys present in the decoded ciphertext for the open puzzle. */
  private _cipherKeys: Set<string> = new Set();
  /** Current optimistic mappings, kept in sync with server acks. */
  private _mappings: Mapping = {};
  /** Latest elapsed seconds (optimistic). */
  private _elapsedSeconds = 0;

  // --- save queue state -----------------------------------------------------
  /** Whether a staged change needs to be saved. */
  private _dirty = false;
  /** Mapping snapshot at the last stage (may differ from _mappings if further edits arrive). */
  private _stagedMappings: Mapping = {};
  private _stagedElapsed = 0;
  /** Debounce timer handle. */
  private _debounceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Serial save queue: each flush waits for the previous to finish. */
  private _saveQueue: Promise<void> = Promise.resolve();
  /** Tracks whether a PUT is currently in-flight (for no-concurrent-PUTs guarantee). */
  private _savePending = false;
  private _editVersion = 0;

  // --- status ---------------------------------------------------------------
  private _saveStatus: DailySnapshot['saveStatus'] = 'idle';
  private _actionPending = false;
  private _opening = false;
  private _recoverableDraft: Mapping | null = null;
  private _error: DailyClientError | null = null;

  // --- session / dispose state ----------------------------------------------
  /** Shared session deduplication: pending POST /api/session promise. */
  private _sessionPromise: Promise<void> | null = null;
  /** Whether the session has been established. */
  private _sessionEstablished = false;
  /** First valid classification returned before session creation/reuse. */
  private _sessionWasExisting: boolean | null = null;
  /** Generation counter; incremented on openPuzzle to prevent stale opens overwriting newer state. */
  private _openGeneration = 0;
  /** Whether this instance has been disposed. */
  private _disposed = false;

  constructor(options: DailyClientOptions = {}) {
    const fetchImpl = options.fetchImpl ?? fetch;
    this._fetch = (url, init) => {
      if (this._disposed) return Promise.reject(new DailyClientError(0, 'DISPOSED', 'Client disposed.'));
      // A document-level no-referrer policy can make same-origin POST Origin
      // opaque in WebKit. Keep the origin, without sending page paths/queries.
      return fetchImpl(url, { ...init, referrerPolicy: 'strict-origin' });
    };
    this._debounceMs = options.debounceMs ?? 800;
    this._onChange = options.onChange;
    this._monotonicNow = options.monotonicNow ?? (() => performance.now());
    this._automatic = options.automatic ?? false;
  }

  // ---------------------------------------------------------------------------
  // Public read
  // ---------------------------------------------------------------------------

  /**
   * Whether the first classified session request reused a valid cookie.
   * Unknown until a successful response supplies an actual boolean. Legacy or
   * malformed classification fields never imply that this is a new visitor.
   * This accessor performs no request and survives session-renewal retries.
   */
  getSessionWasExisting(): boolean | null {
    return this._sessionWasExisting;
  }

  /** Cheap scalar reads for the foreground clock. Mapping state stays private. */
  get hasActiveAttempt(): boolean {
    return this._progress?.status === 'in_progress' && !this._progress.automatic?.failedAt;
  }

  get actionPending(): boolean {
    return this._actionPending || this._opening || this._automaticStarting;
  }

  /** Return a fresh snapshot with defensive copies of mapping state. */
  snapshot(): DailySnapshot {
    return {
      puzzle: this._puzzle ? { ...this._puzzle, starters: copyMapping(this._puzzle.starters) } : null,
      progress: this._progress ? copyProgress(this._progress) : null,
      mappings: copyMapping(this._mappings),
      elapsedSeconds: this._elapsedSeconds,
      saveStatus: this._saveStatus,
      actionPending: this.actionPending,
      recoverableDraft: this._recoverableDraft ? copyMapping(this._recoverableDraft) : null,
      error: this._error,
      pendingGuesses: this._guessOperations.length,
    };
  }

  // ---------------------------------------------------------------------------
  // Metadata endpoints (no session required)
  // ---------------------------------------------------------------------------

  async getToday(): Promise<DailyMetadata> {
    const response = await this._fetch('/api/puzzles/today', {
      credentials: 'same-origin',
      mode: 'same-origin',
    });
    return unwrapResponse<DailyMetadata>(response);
  }

  async getArchive(): Promise<ArchiveMetadata> {
    const response = await this._fetch('/api/puzzles', {
      credentials: 'same-origin',
      mode: 'same-origin',
    });
    return unwrapResponse<ArchiveMetadata>(response);
  }

  async getPuzzle(id: string): Promise<DailyMetadata> {
    const response = await this._fetch(`/api/puzzles/${encodeURIComponent(id)}`, {
      credentials: 'same-origin',
      mode: 'same-origin',
    });
    return unwrapResponse<DailyMetadata>(response);
  }

  /**
   * Fetch the WAV bytes for a puzzle.
   * Rejects if audioUrl is not a same-origin /api/puzzles/:id/audio path
   * (prevents metadata injection with an external URL).
   */
  async getAudio(puzzle: PublicPuzzle): Promise<Uint8Array> {
    const { audioUrl } = puzzle;
    // Validate it is a relative same-origin path, not an external URL.
    if (audioUrl !== `/api/puzzles/${encodeURIComponent(puzzle.id)}/audio`) {
      throw new DailyClientError(
        0,
        'INVALID_AUDIO_URL',
        `Unexpected audioUrl: ${audioUrl}`,
      );
    }
    const response = await this._fetch(audioUrl, {
      credentials: 'same-origin',
      mode: 'same-origin',
    });
    if (!response.ok) {
      const retryAfter = parseRetryAfter(response.headers);
      throw new DailyClientError(
        response.status,
        'AUDIO_FETCH_ERROR',
        `Audio fetch failed: ${response.status}`,
        retryAfter,
      );
    }
    const buffer = await response.arrayBuffer();
    return new Uint8Array(buffer);
  }

  // ---------------------------------------------------------------------------
  // Session management (internal)
  // ---------------------------------------------------------------------------

  /**
   * Ensure we have an anonymous session cookie.
   * Deduplicates concurrent calls; retries once on 401.
   */
  private _ensureSession(retry = true): Promise<void> {
    if (this._disposed) return Promise.reject(new DailyClientError(0, 'DISPOSED', 'Client disposed.'));
    if (this._sessionEstablished) return Promise.resolve();
    if (this._sessionPromise) return this._sessionPromise;
    this._sessionPromise = (async () => {
      const send = () => this._fetch('/api/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        credentials: 'same-origin', mode: 'same-origin',
      });
      let response = await send();
      if (response.status === 401 && retry) response = await send();
      const data = await unwrapResponse<unknown>(response);
      if (this._disposed) throw new DailyClientError(0, 'DISPOSED', 'Client disposed.');
      if (this._sessionWasExisting === null && data !== null && typeof data === 'object'
        && 'existingSession' in data && typeof data.existingSession === 'boolean') {
        this._sessionWasExisting = data.existingSession;
      }
      this._sessionEstablished = true;
    })().finally(() => { this._sessionPromise = null; });
    return this._sessionPromise;
  }

  // ---------------------------------------------------------------------------
  // Open puzzle
  // ---------------------------------------------------------------------------

  /**
   * Open a puzzle for play.
   * Ensures session, loads saved progress or initial state, normalises mappings.
   * Flushes any pending edits for a previously open puzzle first.
   * Guards against stale older open() calls overwriting a newer open().
   */
  async openPuzzle(puzzle: PublicPuzzle, ciphertext: string): Promise<Progress> {
    if (this._disposed) throw new DailyClientError(0, 'DISPOSED', 'Client disposed.');
    if (this._actionPending || this._automaticStarting) throw new DailyClientError(0, 'BUSY', 'Wait for the current action.');
    const generation = ++this._openGeneration;
    this._opening = true;
    this._notify();
    try {
    // A failed save blocks navigation so an unsaved attempt is not discarded.
    if (this._puzzle !== null) await this.flush();
    await this._ensureSession();

    // Retry once on 401 (session cookie may have expired between session create and get).
    let response = await this._fetch(`/api/progress/${encodeURIComponent(puzzle.id)}`, {
      credentials: 'same-origin',
      mode: 'same-origin',
    });
    if (response.status === 401) {
      this._sessionEstablished = false;
      this._sessionPromise = null;
      await this._ensureSession(false);
      response = await this._fetch(`/api/progress/${encodeURIComponent(puzzle.id)}`, {
        credentials: 'same-origin',
        mode: 'same-origin',
      });
    }
    let data: { progress: Progress; playerBinding?: unknown };
    try {
      data = await unwrapResponse<{ progress: Progress; playerBinding?: unknown }>(response);
    } catch (error) {
      if (!(error instanceof DailyClientError && error.status === 409 && error.code === 'PLAYER_SETUP_REQUIRED')) throw error;
      const requireCurrentOpen = () => {
        if (this._disposed) throw new DailyClientError(0, 'DISPOSED', 'Client disposed.');
        if (generation !== this._openGeneration) throw new DailyClientError(0, 'STALE_PUZZLE', 'A different puzzle is open.');
      };
      // A raw installation can exist before its canonical guest/player record.
      // Use the existing guarded setup/import path, without replacing cookies,
      // guessing an owner or treating an ordinary guest as a sign-in failure.
      requireCurrentOpen();
      await unwrapResponse(await this._fetch('/api/player', {
        credentials: 'same-origin', mode: 'same-origin', cache: 'no-store',
      }));
      requireCurrentOpen();
      // One retry only. Progress still independently verifies its exact owner;
      // setup errors and a repeated refusal remain failures, never a reset.
      data = await unwrapResponse<{ progress: Progress; playerBinding?: unknown }>(await this._fetch(`/api/progress/${encodeURIComponent(puzzle.id)}`, {
        credentials: 'same-origin', mode: 'same-origin',
      }));
    }
    const progress = data.progress;
    if (data.playerBinding !== undefined && (typeof data.playerBinding !== 'string'
      || !/^[A-Za-z0-9_-]{43}$/.test(data.playerBinding))) {
      throw new DailyClientError(502, 'INVALID_RESPONSE', 'The saved player identity could not be confirmed.');
    }
    if (this._disposed) throw new DailyClientError(0, 'DISPOSED', 'Client disposed.');
    if (progress.puzzleId !== puzzle.id) throw new DailyClientError(502, 'INVALID_RESPONSE', 'The saved attempt belongs to another puzzle.');

    // Guard: a newer openPuzzle() has already run.
    if (generation !== this._openGeneration) {
      return progress;
    }

    // Build full cipher key set from the decoded ciphertext.
    const keys = new Set<string>();
    for (const ch of ciphertext.toUpperCase()) {
      if (ch >= 'A' && ch <= 'Z') keys.add(ch);
    }

    // Normalise: every cipher key gets an entry; merge starters + server locks.
    const fullMappings: Mapping = {};
    for (const key of keys) {
      fullMappings[key] = '';
    }
    // Merge server mappings first (includes starters).
    for (const [k, v] of Object.entries(progress.mappings)) {
      if (keys.has(k)) fullMappings[k] = normalisePlain(v);
    }
    // Merge locked mappings on top (they win).
    for (const [k, v] of Object.entries(progress.lockedMappings)) {
      if (keys.has(k)) fullMappings[k] = normalisePlain(v);
    }

    this._puzzle = { ...puzzle, starters: copyMapping(puzzle.starters) };
    this._playerBinding = typeof data.playerBinding === 'string' ? data.playerBinding : null;
    this._progress = copyProgress(progress);
    this._cipherKeys = keys;
    this._mappings = fullMappings;
    this._elapsedSeconds = progress.elapsedSeconds;
    this._dirty = false;
    this._stagedMappings = copyMapping(fullMappings);
    this._stagedElapsed = progress.elapsedSeconds;
    this._saveStatus = 'idle';
    this._actionPending = false;
    this._recoverableDraft = null;
    this._error = null;
    this._editVersion = 0;
    this._guessOperations = [];
    this._guessBlocked = false;
    this._pendingActivity = null;
    this._activityDesired = false;
    this._activityIntent++;
    this._heartbeatPending = null;
    this._requestedPause = null;
    this._recentGuessCheckpoint = null;

    this._notify();
    return copyProgress(progress);
    } finally {
      if (generation === this._openGeneration) { this._opening = false; this._notify(); }
    }
  }

  // ---------------------------------------------------------------------------
  // setMappings
  // ---------------------------------------------------------------------------

  /** Enrol a legacy unsolved save without charging its existing guesses again. */
  enableAutomatic(): Promise<Progress> {
    if (this._enablePromise) return this._enablePromise;
    if (this._disposed) return Promise.reject(new DailyClientError(0, 'DISPOSED', 'Client disposed.'));
    if (!this._puzzle || !this._progress) return Promise.reject(new DailyClientError(0, 'NO_PUZZLE', 'No puzzle is open.'));
    if (this._actionPending || this._opening) return Promise.reject(new DailyClientError(0, 'BUSY', 'Wait for the current action.'));
    this._automatic = true;
    if (this._progress.automatic || this._progress.status === 'solved') return Promise.resolve(copyProgress(this._progress));
    const cipher = this._cipherKeys.values().next().value as string | undefined;
    if (!cipher) return Promise.reject(new DailyClientError(0, 'INVALID_MAPPING_KEYS', 'No recovered letters are available.'));
    this._automaticStarting = true;
    if (!this._guessOperations.length) this._guessOperations.push(this._newGuess(cipher, this._progress.mappings[cipher] ?? ''));
    this._setSaveStatus('saving'); this._notify();
    this._enablePromise = this.flush().finally(() => {
      this._automaticStarting = false; this._enablePromise = null; this._notify();
    });
    return this._enablePromise;
  }

  /** Capture each accepted gesture immediately; network acknowledgement stays ordered. */
  guess(cipher: string, value: string, elapsedSeconds?: number): boolean {
    if (this._disposed || this._actionPending || this._opening || this._automaticStarting || !this._puzzle || !this._progress) return false;
    if (this._progress.status === 'solved' || this._progress.automatic?.failedAt) return false;
    if (!this._automatic) throw new DailyClientError(0, 'AUTOMATIC_REQUIRED', 'Automatic letter checking is not enabled.');
    if (!this._cipherKeys.has(cipher)) throw new DailyClientError(0, 'INVALID_MAPPING_KEYS', 'Choose a recovered coded letter.');
    const plain = normalisePlain(value), locked = this._progress.lockedMappings;
    if (Object.hasOwn(locked, cipher) && locked[cipher] !== plain) throw new DailyClientError(0, 'LOCKED_MAPPING', 'That letter is locked.');
    if (plain && Object.entries(this._mappings).some(([other, guess]) => other !== cipher && guess === plain)) {
      throw new DailyClientError(0, 'DUPLICATE_PLAIN_GUESS', 'That letter is already assigned to another code.');
    }
    if (elapsedSeconds !== undefined) this.setElapsedSeconds(elapsedSeconds);
    if ((this._mappings[cipher] ?? '') === plain) return true;
    if (this._guessOperations.length >= 64) throw new DailyClientError(0, 'CHECKS_PENDING', 'Let the pending letter checks finish before adding more guesses.');
    this._mappings = { ...this._mappings, [cipher]: plain };
    this._guessOperations.push(this._newGuess(cipher, plain));
    this._editVersion++;
    if (!this._guessBlocked) { this._error = null; this._setSaveStatus('saving'); }
    this._notify(); this._scheduleGuesses();
    return true;
  }

  private _newGuess(cipher: string, value: string): GuessOperation {
    return { operationId: crypto.randomUUID(), cipher, value, elapsedSeconds: this._elapsedSeconds, puzzleId: this._puzzle!.id };
  }

  private _scheduleGuesses(): void {
    if (this._guessScheduled || this._guessBlocked || this._disposed || !this._guessOperations.length || this._saveStatus === 'conflict') return;
    this._guessScheduled = true;
    void this._enqueue(async () => {
      try { await this._drainGuesses(); }
      finally { this._guessScheduled = false; }
    }).catch(() => { /* The snapshot retains the failed operation for explicit retry. */ }).finally(() => {
      this._scheduleGuesses();
    });
  }

  private _automaticMappings(): Mapping {
    const mappings: Mapping = {};
    for (const key of this._cipherKeys) mappings[key] = this._progress?.mappings[key] ?? '';
    for (const operation of this._guessOperations) mappings[operation.cipher] = operation.value;
    for (const [key, value] of Object.entries(this._progress?.lockedMappings ?? {})) if (this._cipherKeys.has(key)) mappings[key] = value;
    return mappings;
  }

  private async _drainGuesses(keepalive = false): Promise<void> {
    if (this._pendingActivity) await this._sendActivity(this._pendingActivity, keepalive);
    await this._pauseBeforeGuesses();
    while (this._guessOperations.length) {
      if (this._disposed) throw new DailyClientError(0, 'DISPOSED', 'Client disposed.');
      if (this._saveStatus === 'conflict') throw this._error ?? new DailyClientError(409, 'REVISION_CONFLICT', 'Progress changed.');
      // Leaving the board must close its lease before a long batch can send
      // another unsent guess. The same mutex still owns every CAS mutation.
      await this._pauseBeforeGuesses();
      if (!this._guessOperations.length) break; // A pause may adopt a terminal state from another device.
      const operation = this._guessOperations[0]!;
      if (!this._progress || operation.puzzleId !== this._puzzle?.id) throw new DailyClientError(0, 'STALE_PUZZLE', 'A different puzzle is open.');
      this._setSaveStatus('saving'); this._notify();
      const firstSend = !operation.sent, previousRevision = this._progress.revision;
      const previousActiveSince = this._progress.timing?.leaseId === this._leaseId
        ? this._progress.timing.activeSince : null;
      const intent = this._activityIntent, sentAt = this._heartbeatClock();
      this._recentGuessCheckpoint = null;
      const abort = new AbortController(), timeout = setTimeout(() => abort.abort(), 15000);
      try {
        if (!operation.sent) {
          operation.elapsedSeconds = Math.max(operation.elapsedSeconds, this._progress.elapsedSeconds);
          operation.sent = true;
        }
        const { puzzleId, sent: _sent, ...body } = operation;
        const response = await this._fetch(`/api/progress/${encodeURIComponent(puzzleId)}/guess`, {
          method: 'POST', headers: this._mutationHeaders(),
          body: JSON.stringify({ revision: this._progress.revision, ...body }),
          credentials: 'same-origin', mode: 'same-origin', signal: abort.signal,
          ...(keepalive ? { keepalive: true } : {}),
        });
        const data = await unwrapResponse<{ progress: Progress }>(response);
        if (this._disposed) return;
        if (!data.progress?.automatic) throw new DailyClientError(502, 'INVALID_RESPONSE', 'The letter check did not return automatic progress.');
        this._adoptServerProgress(data.progress, puzzleId, true);
        const activeSince = this._progress.timing?.leaseId === this._leaseId
          ? this._progress.timing.activeSince : null;
        // A fresh, first-send receipt that advanced this same active lease can
        // replace one immediately following heartbeat. A replay or slow ACK is
        // never evidence of a recent renewal; measure age from request send.
        if (firstSend && sentAt && previousActiveSince && activeSince
          && Date.parse(activeSince) > Date.parse(previousActiveSince)
          && Number.isSafeInteger(previousRevision) && this._progress.revision === previousRevision + 1
          && intent === this._activityIntent && this._activityDesired
          && this._progress.status !== 'solved' && !this._progress.automatic!.failedAt
          && this._progress.automatic!.operations.some(receipt => receipt.id === operation.operationId
            && receipt.cipher === operation.cipher && receipt.value === operation.value
            && receipt.elapsedSeconds === operation.elapsedSeconds)
          && this._recentHeartbeatClock(sentAt)) {
          this._recentGuessCheckpoint = { puzzleId, intent, revision: this._progress.revision, activeSince, sentAt };
        }
        this._guessOperations.shift();
        this._guessBlocked = false; this._error = null;
        if (this._progress.status === 'solved' || this._progress.automatic!.failedAt) {
          this._guessOperations = []; this._dirty = false;
          this._mappings = this._automaticMappings(); this._elapsedSeconds = this._progress.elapsedSeconds;
        } else {
          this._mappings = this._automaticMappings();
          this._elapsedSeconds = Math.max(this._elapsedSeconds, this._progress.elapsedSeconds);
        }
        this._setSaveStatus(this._guessOperations.length ? 'saving' : 'saved'); this._notify();
      } catch (error) {
        if (this._disposed) throw new DailyClientError(0, 'DISPOSED', 'Client disposed.');
        const failure = error instanceof DailyClientError ? error : new DailyClientError(0, 'NETWORK_ERROR', 'The letter check could not reach the server.');
        if (!this._acceptConflict(failure, operation.puzzleId)) {
          this._guessBlocked = true; this._error = failure; this._setSaveStatus('error'); this._notify();
        }
        throw failure;
      } finally { clearTimeout(timeout); }
    }
  }

  private async _pauseBeforeGuesses(): Promise<void> {
    const operation = this._requestedPause;
    if (!operation || !this._progress || operation.puzzleId !== this._puzzle?.id) return;
    if (this._progress.status !== 'solved' && !this._progress.automatic?.failedAt
      && this._progress.timing?.activeSince && this._progress.timing.leaseId === this._leaseId) {
      await this._sendActivity(operation, true);
    }
    if (this._requestedPause === operation) this._requestedPause = null;
  }

  /**
   * Synchronously apply optimistic mapping changes.
   * Validates keys/values, enforces locks, normalises case.
   * Stages a debounced save.
   */
  setMappings(full: Mapping, elapsedSeconds?: number): void {
    if (this._disposed) return;
    if (this._actionPending || this._opening || this._automaticStarting) return;
    if (this._progress?.status === 'solved' || this._progress?.automatic?.failedAt) return;
    if (!this._puzzle) return;

    const locked = this._progress?.lockedMappings ?? {};

    // Validate: must have exactly the cipher keys present.
    const incomingKeys = Object.keys(full).sort().join(',');
    const expectedKeys = [...this._cipherKeys].sort().join(',');
    if (incomingKeys !== expectedKeys) {
      throw new DailyClientError(
        0,
        'INVALID_MAPPING_KEYS',
        `Mapping keys must be exactly the cipher letters present in the puzzle. Expected: ${expectedKeys}`,
      );
    }

    // Build normalised mapping, enforcing locks and uniqueness of non-empty plain guesses.
    const result: Mapping = {};
    const usedPlain = new Set<string>();

    for (const key of this._cipherKeys) {
      const raw = full[key] ?? '';
      let plain = normalisePlain(raw);

      // Single letter or empty only.
      if (plain.length > 1) {
        throw new DailyClientError(0, 'INVALID_MAPPING_VALUE', `Mapping value must be a single letter or empty, got: '${plain}'`);
      }

      // Enforce locks: locked keys keep their server value.
      if (key in locked && locked[key] !== '') {
        plain = normalisePlain(locked[key]);
      }

      // Check uniqueness of non-empty plain guesses.
      if (plain !== '') {
        if (usedPlain.has(plain)) {
          throw new DailyClientError(
            0,
            'DUPLICATE_PLAIN_GUESS',
            `Plain letter '${plain}' is already used by another cipher letter.`,
          );
        }
        usedPlain.add(plain);
      }

      result[key] = plain;
    }

    if (elapsedSeconds !== undefined) {
      this.setElapsedSeconds(elapsedSeconds);
    }
    if (this._automatic) {
      if (this._saveStatus === 'conflict') throw this._error ?? new DailyClientError(409, 'REVISION_CONFLICT', 'Progress changed.');
      const changed = [...this._cipherKeys].filter(key => result[key] !== (this._mappings[key] ?? ''));
      const required = changed.filter(key => !!this._mappings[key]).length + changed.filter(key => !!result[key]).length;
      if (this._guessOperations.length + required > 64) throw new DailyClientError(0, 'CHECKS_PENDING', 'Let the pending letter checks finish before changing more guesses.');
      // Bulk Undo/restoration can swap values. Clear changed assignments before
      // replaying the target, so each individual server operation is valid.
      for (const key of changed) if (this._mappings[key]) this._guessOperations.push(this._newGuess(key, ''));
      for (const key of changed) if (result[key]) this._guessOperations.push(this._newGuess(key, result[key]!));
      this._mappings = result;
      if (changed.length) {
        this._editVersion++;
        if (!this._guessBlocked) { this._error = null; this._setSaveStatus('saving'); }
        this._notify(); this._scheduleGuesses();
      } else {
        this._dirty = this._elapsedSeconds > (this._progress?.elapsedSeconds ?? 0);
        if (this._dirty) this._scheduleDebounce();
        this._notify();
      }
      return;
    }
    this._mappings = result;

    this._stageForSave();
    this._notify();
  }

  // ---------------------------------------------------------------------------
  // setElapsedSeconds
  // ---------------------------------------------------------------------------

  /**
   * Update elapsed time without triggering an extra network save on every timer tick.
   * Nondecreasing, integer, 0..604800. Ignored after solved.
   * Does NOT schedule a debounce itself; flush or a later setMappings will send it.
   */
  setElapsedSeconds(seconds: number): void {
    if (this._disposed) return;
    if (this._progress?.status === 'solved' || this._progress?.automatic?.failedAt) return;
    if (!Number.isFinite(seconds)) throw new DailyClientError(0, 'INVALID_TIME', 'Elapsed time must be finite.');
    const v = Math.max(0, Math.min(604800, Math.floor(seconds)));
    if (v < this._elapsedSeconds) return; // nondecreasing
    this._elapsedSeconds = v;
    // Update staged elapsed so the next flush includes it, but don't reschedule debounce.
    this._stagedElapsed = v;
    // No _stageForSave() / no _notify() to avoid a save drain on every second.
  }

  // ---------------------------------------------------------------------------
  // flush
  // ---------------------------------------------------------------------------

  /**
   * Cancel any pending debounce and serialise a save through the queue.
   * Resolves with the latest server-returned Progress.
   */
  async flush(options?: { force?: boolean; keepalive?: boolean }): Promise<Progress> {
    if (this._disposed) throw new DailyClientError(0, 'DISPOSED', 'Client disposed.');
    this._cancelDebounce();
    if (this._automatic) return this._flushAutomatic(options);
    const puzzleId = this._puzzle?.id;
    return this._enqueue(async () => {
      if (this._disposed) throw new DailyClientError(0, 'DISPOSED', 'Client disposed.');
      if (!this._puzzle || !this._progress) throw new DailyClientError(0, 'NO_PUZZLE', 'No puzzle is open.');
      if (this._puzzle.id !== puzzleId) throw new DailyClientError(0, 'STALE_PUZZLE', 'A different puzzle is open.');
      if (this._saveStatus === 'conflict') throw this._error ?? new DailyClientError(409, 'REVISION_CONFLICT', 'Progress changed.');
      if (this._progress.status === 'solved') return copyProgress(this._progress);
      let shouldSave = this._dirty || !!options?.force || this._elapsedSeconds > this._progress.elapsedSeconds;
      while (shouldSave) {
        const sentVersion = this._editVersion;
        const sentMappings = copyMapping(this._mappings);
        const sentElapsed = this._elapsedSeconds;
        this._savePending = true;
        this._setSaveStatus('saving');
        this._notify();
        try {
          const response = await this._fetch('/api/progress/' + encodeURIComponent(puzzleId!), {
            method: 'PUT', headers: this._mutationHeaders(),
            body: JSON.stringify({ revision: this._progress.revision, mappings: sentMappings, elapsedSeconds: sentElapsed }),
            credentials: 'same-origin', mode: 'same-origin', ...(options?.keepalive ? { keepalive: true } : {}),
          });
          const data = await unwrapResponse<{ progress: Progress }>(response);
          if (this._disposed) return copyProgress(this._progress);
          this._adoptServerProgress(data.progress, puzzleId!, true);
          this._dirty = this._editVersion !== sentVersion;
          this._error = null;
          this._setSaveStatus(this._dirty ? 'saving' : 'saved');
          this._notify();
          // Drain new mapping edits; timer-only updates never extend this loop.
          shouldSave = this._dirty;
          if (shouldSave) this._cancelDebounce();
        } catch (error) {
          if (this._disposed) throw new DailyClientError(0, 'DISPOSED', 'Client disposed.');
          const failure = error instanceof DailyClientError ? error : new DailyClientError(0, 'NETWORK_ERROR', 'The save could not reach the server.');
          if (!this._acceptConflict(failure, puzzleId!)) {
            this._dirty = true;
            this._error = failure;
            this._setSaveStatus('error');
            this._notify();
          }
          throw failure;
        } finally {
          this._savePending = false;
        }
      }
      return copyProgress(this._progress);
    });
  }

  private _flushAutomatic(options?: { force?: boolean; keepalive?: boolean }): Promise<Progress> {
    const puzzleId = this._puzzle?.id;
    return this._enqueue(async () => {
      if (this._disposed) throw new DailyClientError(0, 'DISPOSED', 'Client disposed.');
      if (!this._puzzle || !this._progress) throw new DailyClientError(0, 'NO_PUZZLE', 'No puzzle is open.');
      if (this._puzzle.id !== puzzleId) throw new DailyClientError(0, 'STALE_PUZZLE', 'A different puzzle is open.');
      if (this._saveStatus === 'conflict') throw this._error ?? new DailyClientError(409, 'REVISION_CONFLICT', 'Progress changed.');
      this._guessBlocked = false;
      await this._drainGuesses(!!options?.keepalive);
      if (this._progress.status === 'solved' || this._progress.automatic?.failedAt) return copyProgress(this._progress);
      // Server time stays the minimum. An explicit flush may checkpoint a
      // higher foreground counter after a delayed/lost lease update; the
      // server validates its bound. Timer ticks themselves never save.
      if (this._progress.timing && this._elapsedSeconds <= this._progress.elapsedSeconds) {
        this._dirty = false; return copyProgress(this._progress);
      }
      if (this._dirty || options?.force || this._elapsedSeconds > this._progress.elapsedSeconds) {
        this._setSaveStatus('saving'); this._notify();
        const sentElapsed = this._elapsedSeconds;
        const mappings: Mapping = {};
        for (const key of this._cipherKeys) mappings[key] = this._progress.mappings[key] ?? '';
        try {
          const response = await this._fetch(`/api/progress/${encodeURIComponent(puzzleId!)}`, {
            method: 'PUT', headers: this._mutationHeaders(),
            body: JSON.stringify({ revision: this._progress.revision, mappings, elapsedSeconds: sentElapsed }),
            credentials: 'same-origin', mode: 'same-origin', ...(options?.keepalive ? { keepalive: true } : {}),
          });
          const data = await unwrapResponse<{ progress: Progress }>(response);
          if (this._disposed) return copyProgress(this._progress);
          this._adoptServerProgress(data.progress, puzzleId!, true);
          this._mappings = this._automaticMappings();
          this._elapsedSeconds = Math.max(this._elapsedSeconds, this._progress.elapsedSeconds);
          this._dirty = false; this._error = null;
          this._setSaveStatus(this._guessOperations.length ? 'saving' : 'saved'); this._notify();
        } catch (error) {
          if (this._disposed) throw new DailyClientError(0, 'DISPOSED', 'Client disposed.');
          const failure = error instanceof DailyClientError ? error : new DailyClientError(0, 'NETWORK_ERROR', 'The save could not reach the server.');
          if (!this._acceptConflict(failure, puzzleId!)) {
            this._dirty = true; this._error = failure; this._setSaveStatus('error'); this._notify();
          }
          throw failure;
        }
      }
      // A letter typed during a timer save belongs before navigation/hint/reset.
      await this._drainGuesses(!!options?.keepalive);
      return copyProgress(this._progress);
    });
  }

  private _enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this._saveQueue.then(operation);
    this._saveQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private _acceptConflict(error: DailyClientError, puzzleId: string): boolean {
    const progress = (error.details as { progress?: Progress } | undefined)?.progress;
    if (error.status !== 409 || error.code !== 'REVISION_CONFLICT' || !progress) return false;
    this._cancelDebounce();
    this._recoverableDraft = copyMapping(this._mappings);
    if (this._automatic) { this._guessOperations = []; this._guessBlocked = false; }
    this._adoptServerProgress(progress, puzzleId);
    this._dirty = false;
    this._error = error;
    this._setSaveStatus('conflict');
    this._notify();
    return true;
  }

  // ---------------------------------------------------------------------------
  // hint / check / reset
  // ---------------------------------------------------------------------------

  async hint(): Promise<Progress> {
    return this._action('hint');
  }

  /** Persist disclosure before the view reveals the written clue. */
  async revealClue(): Promise<Progress> {
    return this._action('clue');
  }

  async check(): Promise<{ result: 'incomplete' | 'incorrect' | 'correct'; progress: Progress }> {
    return this._actionCheck();
  }

  async reset(): Promise<Progress> {
    throw new DailyClientError(409, 'ATTEMPT_RESET_DISABLED', 'Each transmission allows one attempt.');
  }

  /** Share the existing mutation mutex; heartbeat traffic never locks editing. */
  activity(state: ActivityState, options?: { keepalive?: boolean }): Promise<Progress> {
    const puzzleId = this._puzzle?.id;
    // Capture foreground intent when the caller pauses/resumes, not when a
    // slow mutation queue eventually sends it. Only one heartbeat per intent
    // may wait/in-flight; a later pause invalidates unsent active updates.
    if (state !== 'heartbeat') {
      this._recentGuessCheckpoint = null;
      this._activityDesired = state === 'resume';
      this._activityIntent++;
      if (state === 'pause' && puzzleId) this._requestedPause ??= {
        puzzleId, operationId: crypto.randomUUID(), leaseId: this._leaseId, state: 'pause',
      };
    }
    const intent = this._activityIntent;
    if (state === 'heartbeat' && this._heartbeatPending?.intent === intent) return this._heartbeatPending.promise;
    const superseded = () => state !== 'pause' && (!this._activityDesired || intent !== this._activityIntent);
    const result = this._enqueue(async () => {
      if (this._disposed) throw new DailyClientError(0, 'DISPOSED', 'Client disposed.');
      if (!this._progress || !puzzleId || this._puzzle?.id !== puzzleId) throw new DailyClientError(0, 'NO_PUZZLE', 'No puzzle is open.');
      if (superseded()) return copyProgress(this._progress);
      if (state === 'resume' && this._saveStatus === 'conflict') { this._saveStatus = 'idle'; this._error = null; }
      // An already-sent operation still retries its exact receipt before later
      // guesses/pause. Superseding intent only drops work not yet sent.
      await this._drainGuesses(!!options?.keepalive);
      if (superseded() || this._progress.status === 'solved' || this._progress.automatic?.failedAt) return copyProgress(this._progress);
      if (state === 'pause' && (!this._progress.timing?.activeSince || this._progress.timing.leaseId !== this._leaseId)) return copyProgress(this._progress);
      if (state === 'heartbeat' && this._consumeRecentGuessCheckpoint(puzzleId, intent)) return copyProgress(this._progress);
      await this._sendActivity({ puzzleId, operationId: crypto.randomUUID(), leaseId: this._leaseId, state }, !!options?.keepalive);
      return copyProgress(this._progress);
    });
    if (state !== 'heartbeat') return result;
    const pending = result.finally(() => {
      if (this._heartbeatPending?.promise === pending) this._heartbeatPending = null;
    });
    this._heartbeatPending = { intent, promise: pending };
    return pending;
  }

  activityOwnedElsewhere(): boolean {
    return !!this._progress?.timing?.activeSince && this._progress.timing.leaseId !== this._leaseId;
  }

  private _heartbeatClock(): HeartbeatClock | null {
    try {
      const monotonic = this._monotonicNow(), wall = Date.now();
      return Number.isFinite(monotonic) && monotonic >= 0 && Number.isFinite(wall)
        ? { monotonic, wall } : null;
    } catch { return null; }
  }

  private _recentHeartbeatClock(sentAt: HeartbeatClock): boolean {
    const now = this._heartbeatClock();
    if (!now) return false;
    // Both bounds must hold: wall time catches sleep on platforms whose
    // monotonic source pauses, while the monotonic source catches wall edits.
    return [now.monotonic - sentAt.monotonic, now.wall - sentAt.wall]
      .every(age => age >= 0 && age <= RECENT_GUESS_HEARTBEAT_MS);
  }

  private _consumeRecentGuessCheckpoint(puzzleId: string, intent: number): boolean {
    const checkpoint = this._recentGuessCheckpoint;
    const progress = this._progress;
    this._recentGuessCheckpoint = null; // A confirmed guess replaces at most one heartbeat.
    return !!checkpoint && !!progress && checkpoint.puzzleId === puzzleId && checkpoint.intent === intent
      && checkpoint.revision === progress.revision
      && checkpoint.activeSince === progress.timing?.activeSince
      && progress.timing.leaseId === this._leaseId
      && this._recentHeartbeatClock(checkpoint.sentAt);
  }

  private async _sendActivity(operation: ActivityOperation, keepalive: boolean): Promise<void> {
    this._recentGuessCheckpoint = null;
    if (!this._progress || this._puzzle?.id !== operation.puzzleId) throw new DailyClientError(0, 'STALE_PUZZLE', 'A different puzzle is open.');
    operation.revision ??= this._progress.revision;
    this._pendingActivity = operation;
    const abort = new AbortController(), timeout = setTimeout(() => abort.abort(), 15000);
    try {
      const { puzzleId, ...body } = operation;
      const response = await this._fetch(`/api/progress/${encodeURIComponent(puzzleId)}/activity`, {
        method: 'POST', headers: this._mutationHeaders(), body: JSON.stringify(body),
        credentials: 'same-origin', mode: 'same-origin', signal: abort.signal,
        ...(keepalive ? { keepalive: true } : {}),
      });
      const data = await unwrapResponse<{ progress: Progress }>(response);
      if (this._disposed) return;
      if (!data.progress?.timing) throw new DailyClientError(502, 'INVALID_RESPONSE', 'The activity timer was not confirmed.');
      this._adoptServerProgress(data.progress, puzzleId, true);
      this._pendingActivity = null; this._error = null;
      if (this._progress.status === 'solved' || this._progress.automatic?.failedAt) {
        this._guessOperations = []; this._dirty = false;
        this._elapsedSeconds = this._progress.elapsedSeconds;
      } else this._elapsedSeconds = Math.max(this._elapsedSeconds, this._progress.elapsedSeconds);
      this._mappings = this._automatic ? this._automaticMappings() : this._mappings;
      this._setSaveStatus(this._guessOperations.length ? 'saving' : 'saved'); this._notify();
    } catch (error) {
      const failure = error instanceof DailyClientError ? error : new DailyClientError(0, 'NETWORK_ERROR', 'The activity timer could not reach the server.');
      if (!this._disposed && failure.code === 'ATTEMPT_FINAL') {
        this._pendingActivity = null;
        try {
          const response = await this._fetch(`/api/progress/${encodeURIComponent(operation.puzzleId)}`, { credentials: 'same-origin', mode: 'same-origin' });
          const data = await unwrapResponse<{ progress: Progress }>(response);
          if (!this._disposed && (data.progress?.status === 'solved' || data.progress?.automatic?.failedAt)) {
            this._guessOperations = []; this._dirty = false; this._recoverableDraft = null;
            this._adoptServerProgress(data.progress, operation.puzzleId);
            this._error = null; this._setSaveStatus('saved'); this._notify(); return;
          }
        } catch { /* Keep the final-attempt error if its fresh state cannot be reached. */ }
      }
      // Only ambiguous transport failures retain the identical operation for retry.
      if (failure.status >= 400 && failure.status < 500) this._pendingActivity = null;
      if (!this._disposed && !this._acceptConflict(failure, operation.puzzleId)) {
        this._error = failure; this._setSaveStatus('error'); this._notify();
      }
      throw failure;
    } finally { clearTimeout(timeout); }
  }

  // ---------------------------------------------------------------------------
  // restoreDraft
  // ---------------------------------------------------------------------------

  /**
   * Explicit user-triggered restore of recoverableDraft under current locks.
   * Clears plain conflicts with locks; stages a save.
   * Refuses to restore against a solved state.
   */
  restoreDraft(): void {
    if (this._disposed) return;
    if (this._actionPending || this._opening) return;
    if (!this._recoverableDraft) return;
    if (this._progress?.status === 'solved' || this._progress?.automatic?.failedAt) return;

    const locked = this._progress?.lockedMappings ?? {};
    const draft = this._recoverableDraft;

    // Build merged mapping: draft values, then locked on top.
    const result: Mapping = {};
    const usedPlain = new Set<string>();

    // First pass: apply locked values.
    for (const key of this._cipherKeys) {
      if (key in locked && locked[key] !== '') {
        const plain = normalisePlain(locked[key]);
        result[key] = plain;
        if (plain !== '') usedPlain.add(plain);
      }
    }

    // Second pass: apply draft values for non-locked keys, skip conflicts.
    for (const key of this._cipherKeys) {
      if (key in result) continue; // already locked
      const plain = normalisePlain(draft[key] ?? '');
      if (plain === '' || usedPlain.has(plain)) {
        result[key] = '';
      } else {
        result[key] = plain;
        usedPlain.add(plain);
      }
    }

    this._recoverableDraft = null;
    this._saveStatus = 'idle';
    this._error = null;
    if (this._automatic) {
      this._guessBlocked = false;
      this.setMappings(result);
      return;
    }
    this._mappings = result;
    this._stageForSave();
    this._notify();
  }

  // ---------------------------------------------------------------------------
  // dispose
  // ---------------------------------------------------------------------------

  /**
   * Cancel pending debounce and prevent future callbacks/writes from this instance.
   * In-flight server mutations may have already been sent.
   */
  dispose(): void {
    this._disposed = true;
    this._cancelDebounce();
    this._guessOperations = [];
    this._pendingActivity = null;
    this._activityDesired = false;
    this._activityIntent++;
    this._heartbeatPending = null;
    this._requestedPause = null;
    this._recentGuessCheckpoint = null;
    this._playerBinding = null;
    // The save queue may have in-flight work; it will see _disposed=true and suppress callbacks.
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /** Stage current state for a debounced save. */
  private _stageForSave(): void {
    this._dirty = true;
    this._editVersion++;
    this._saveStatus = 'idle';
    this._error = null;
    this._stagedMappings = copyMapping(this._mappings);
    this._stagedElapsed = this._elapsedSeconds;
    this._scheduleDebounce();
  }

  private _scheduleDebounce(): void {
    this._cancelDebounce();
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      this.flush().catch(() => {
        // Errors are captured in this._error and surfaced via onChange.
      });
    }, this._debounceMs);
  }

  private _cancelDebounce(): void {
    if (this._debounceTimer !== null) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
  }

  private _mutationHeaders(): Record<string, string> {
    return { 'Content-Type': 'application/json', ...(this._playerBinding ? { 'X-Ghost-Player': this._playerBinding } : {}) };
  }

  private _setSaveStatus(status: DailySnapshot['saveStatus']): void {
    this._saveStatus = status;
  }

  /**
   * Adopt server-returned progress.
   * If keepOptimistic=true, retain the current in-memory _mappings (newer optimistic edits)
   * but update all server-owned fields (revision, lockedMappings, hintUsed, status, elapsed, timestamps).
   */
  private _adoptServerProgress(serverProgress: Progress, puzzleId: string, keepOptimistic = false): void {
    if (serverProgress.puzzleId !== puzzleId) throw new DailyClientError(502, 'INVALID_RESPONSE', 'The save belongs to a different puzzle.');
    const accepted = copyProgress(serverProgress);
    this._recentGuessCheckpoint = null;
    this._progress = accepted;
    if (!keepOptimistic) {
      const merged: Mapping = {};
      for (const key of this._cipherKeys) merged[key] = normalisePlain(serverProgress.mappings[key] ?? '');
      for (const [key, value] of Object.entries(serverProgress.lockedMappings)) {
        if (this._cipherKeys.has(key)) merged[key] = normalisePlain(value);
      }
      this._mappings = merged;
      this._elapsedSeconds = serverProgress.elapsedSeconds;
    }
  }

  private async _performAction(action: 'hint' | 'clue' | 'check'): Promise<{ progress: Progress; result?: 'incomplete' | 'incorrect' | 'correct' }> {
    if (this._disposed) throw new DailyClientError(0, 'DISPOSED', 'Client disposed.');
    if (!this._puzzle || !this._progress) throw new DailyClientError(0, 'NO_PUZZLE', 'No puzzle is open.');
    if (this._actionPending || this._opening || this._automaticStarting) throw new DailyClientError(0, 'BUSY', 'Wait for the current action.');
    this._actionPending = true;
    this._cancelDebounce();
    // A new explicit action uses the authoritative state adopted at conflict;
    // it never replays the retained recovery draft without restoreDraft().
    if (this._saveStatus === 'conflict') { this._saveStatus = 'idle'; this._error = null; }
    this._notify();
    try {
      await this.flush();
      if (this._automatic && action !== 'clue' && this._progress?.automatic?.failedAt) {
        throw new DailyClientError(409, 'PUZZLE_FAILED', 'This attempt has reached its mistake limit.');
      }
      if (this._automatic && action === 'hint' && this._progress?.status === 'solved') return { progress: copyProgress(this._progress) };
      return await this._enqueue(async () => {
        if (this._disposed) throw new DailyClientError(0, 'DISPOSED', 'Client disposed.');
        const puzzleId = this._puzzle!.id;
        try {
          const response = await this._fetch('/api/progress/' + encodeURIComponent(puzzleId) + '/' + action, {
            method: 'POST', headers: this._mutationHeaders(),
            body: JSON.stringify({ revision: this._progress!.revision }),
            credentials: 'same-origin', mode: 'same-origin',
          });
          const data = await unwrapResponse<{ progress: Progress; result?: 'incomplete' | 'incorrect' | 'correct' }>(response);
          if (this._disposed) throw new DailyClientError(0, 'DISPOSED', 'Client disposed.');
          if (action === 'clue' && data.progress.clueRevealed !== true)
            throw new DailyClientError(502, 'INVALID_RESPONSE', 'The written clue disclosure was not confirmed.');
          this._adoptServerProgress(data.progress, puzzleId);
          this._dirty = false;
          this._recoverableDraft = null;
          this._error = null;
          this._setSaveStatus('idle');
          return { ...data, progress: copyProgress(data.progress) };
        } catch (error) {
          const failure = error instanceof DailyClientError ? error : new DailyClientError(0, 'NETWORK_ERROR', 'The action could not reach the server.');
          if (!this._disposed && !this._acceptConflict(failure, puzzleId)) {
            this._error = failure;
            this._setSaveStatus('error');
          }
          throw failure;
        }
      });
    } finally {
      this._actionPending = false;
      this._notify();
    }
  }

  private async _action(action: 'hint' | 'clue'): Promise<Progress> {
    return (await this._performAction(action)).progress;
  }

  private async _actionCheck(): Promise<{ result: 'incomplete' | 'incorrect' | 'correct'; progress: Progress }> {
    const result = await this._performAction('check');
    if (!result.result) throw new DailyClientError(502, 'INVALID_RESPONSE', 'The check response is incomplete.');
    return { result: result.result, progress: result.progress };
  }

  /** Emit onChange if not disposed. */
  private _notify(): void {
    if (this._disposed) return;
    try { this._onChange?.(this.snapshot()); } catch { /* A view callback cannot break persistence. */ }
  }
}
