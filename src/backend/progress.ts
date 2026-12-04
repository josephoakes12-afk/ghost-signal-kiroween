/**
 * Ghost Signal backend – progress domain
 *
 * Pure domain logic for player progress on a puzzle.  No HTTP, no database,
 * no authentication.  The root API/store layer handles revision comparison,
 * incrementing, and timestamp stamping; this module only validates inputs and
 * produces new immutable Progress values.
 *
 * Initial implementation authored by Kiro CLI V2, 3 November 2026.
 * Integration Assistant review tightened full snapshots, typed validation and revision ownership.
 */

import { ApiError, type Mapping, type Progress, type PuzzleDefinition, type GuessInput, type ActivityInput, type TimingProgress } from './types.js';
import { ciphertextFor, solutionMappings } from './catalog.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Return a shallow copy of a Mapping. */
function copyMapping(m: Mapping): Mapping {
  return { ...m };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Return the set of cipher letters that are actually present (non-space) in
 * the puzzle's ciphertext.  These are the only valid keys in a player's
 * mappings object.
 */
function presentCipherLetters(puzzle: PuzzleDefinition): Set<string> {
  const cipher = ciphertextFor(puzzle);
  const letters = new Set<string>();
  for (const ch of cipher) {
    if (ch !== ' ') letters.add(ch);
  }
  return letters;
}

// ---------------------------------------------------------------------------
// initialProgress
// ---------------------------------------------------------------------------

/**
 * Produce the initial Progress for a player starting `puzzle`.
 * Both mappings and lockedMappings are seeded with the puzzle's starters.
 * revision is 0; timestamps are null; status is in_progress.
 */
export function initialProgress(puzzle: PuzzleDefinition): Progress {
  const starterCopy = copyMapping(puzzle.starters);
  return {
    puzzleId: puzzle.id,
    revision: 0,
    mappings: copyMapping(puzzle.starters),
    lockedMappings: starterCopy,
    hintUsed: false,
    status: 'in_progress',
    elapsedSeconds: 0,
    updatedAt: null,
    solvedAt: null,
  };
}

// ---------------------------------------------------------------------------
// validateRevision
// ---------------------------------------------------------------------------

/**
 * Validate that `value` is a non-negative safe integer.
 * Throws 400 INVALID_PROGRESS if not.
 */
export function validateRevision(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new ApiError(
      400,
      'INVALID_PROGRESS',
      'revision must be a non-negative safe integer',
    );
  }
  return value;
}

// ---------------------------------------------------------------------------
// saveProgress
// ---------------------------------------------------------------------------

/**
 * Validate and merge a client progress save into the current server state.
 *
 * Accepts a raw unknown body and applies the full validation suite:
 *  - Exact keys {revision, mappings, elapsedSeconds}, no others
 *  - revision: non-negative safe integer (API layer compares/increments)
 *  - mappings: full snapshot with every present-cipher-letter key, single uppercase
 *    or empty-string values (lowercase normalised), no duplicate non-empty plains,
 *    locked letters cannot be changed or omitted
 *  - elapsedSeconds: integer 0–604800, cannot decrease from current
 *
 * Throws 400 INVALID_PROGRESS for malformed input.
 * Throws 409 PUZZLE_SOLVED if the current progress is already solved.
 *
 * The root API layer is responsible for revision mismatch (optimistic
 * concurrency) and timestamp stamping.  This function does not mutate
 * `current` or `rawInput`.
 *
 * Returns a new Progress with merged mappings, server-owned fields preserved.
 */
export function saveProgress(
  puzzle: PuzzleDefinition,
  current: Progress,
  rawInput: unknown,
  now?: Date,
): Progress {
  assertAutomaticActive(current);
  // Reject saves on a solved puzzle
  if (current.status === 'solved') {
    throw new ApiError(409, 'PUZZLE_SOLVED', 'This puzzle has already been solved');
  }

  // --- Structural validation ---
  if (!isPlainRecord(rawInput)) {
    throw new ApiError(400, 'INVALID_PROGRESS', 'Request body must be a plain object');
  }

  const body = rawInput as Record<string, unknown>;
  const REQUIRED_KEYS = new Set(['revision', 'mappings', 'elapsedSeconds']);
  const bodyKeys = Reflect.ownKeys(body);

  for (const key of bodyKeys) {
    if (typeof key !== 'string' || !REQUIRED_KEYS.has(key)) {
      throw new ApiError(
        400,
        'INVALID_PROGRESS',
        'Unexpected key in progress input',
      );
    }
  }
  for (const key of REQUIRED_KEYS) {
    if (!Object.hasOwn(body, key)) {
      throw new ApiError(
        400,
        'INVALID_PROGRESS',
        `Missing required key "${key}" in progress input`,
      );
    }
  }

  // --- revision ---
  validateRevision(body['revision']); // API/store compares and increments it.

  // --- elapsedSeconds ---
  const rawElapsed = body['elapsedSeconds'];
  if (
    typeof rawElapsed !== 'number' ||
    !Number.isInteger(rawElapsed) ||
    rawElapsed < 0 ||
    rawElapsed > 604800
  ) {
    throw new ApiError(
      400,
      'INVALID_PROGRESS',
      'elapsedSeconds must be an integer 0–604800',
    );
  }
  if (!current.timing && rawElapsed < current.elapsedSeconds) {
    throw new ApiError(
      400,
      'INVALID_PROGRESS',
      `elapsedSeconds cannot decrease (current: ${current.elapsedSeconds}, provided: ${rawElapsed})`,
    );
  }

  // --- mappings ---
  const rawMappings = body['mappings'];
  if (!isPlainRecord(rawMappings)) {
    throw new ApiError(400, 'INVALID_PROGRESS', 'mappings must be a plain object');
  }
  const clientMappings = rawMappings as Record<string, unknown>;
  const present = presentCipherLetters(puzzle);

  if (Reflect.ownKeys(clientMappings).some(key => typeof key !== 'string')) {
    throw new ApiError(400, 'INVALID_PROGRESS', 'mappings keys must be cipher letters');
  }
  // Saves replace a complete snapshot; missing guesses are not silently erased.
  // Initial progress is deliberately sparse, so clients fill absent letters with ''.
  for (const cipher of present) {
    if (!Object.hasOwn(clientMappings, cipher)) {
      throw new ApiError(400, 'INVALID_PROGRESS', `Missing present cipher letter "${cipher}"`);
    }
  }
  const serverLocks: Mapping = { ...current.lockedMappings, ...puzzle.starters };

  // Validate each entry
  for (const [cKey, cVal] of Object.entries(clientMappings)) {
    // Key must be a present cipher letter
    if (!/^[A-Z]$/.test(cKey)) {
      throw new ApiError(
        400,
        'INVALID_PROGRESS',
        `mappings key "${cKey}" is not a single uppercase letter`,
      );
    }
    if (!present.has(cKey)) {
      throw new ApiError(
        400,
        'INVALID_PROGRESS',
        `mappings key "${cKey}" does not appear in this puzzle's ciphertext`,
      );
    }
    if (typeof cVal !== 'string') {
      throw new ApiError(
        400,
        'INVALID_PROGRESS',
        `mappings["${cKey}"] must be a string`,
      );
    }
    // Normalise lowercase single letter to uppercase
    const normalised = cVal.toUpperCase();
    if (normalised !== '' && (normalised.length !== 1 || normalised < 'A' || normalised > 'Z')) {
      throw new ApiError(
        400,
        'INVALID_PROGRESS',
        `mappings["${cKey}"] must be a single ASCII letter or empty string, got "${cVal}"`,
      );
    }
    if (cVal.length > 1) {
      throw new ApiError(
        400,
        'INVALID_PROGRESS',
        `mappings["${cKey}"] must be a single ASCII letter or empty string, got "${cVal}"`,
      );
    }
    // ASCII check (reject non-ASCII single chars)
    if (cVal.length === 1 && (cVal.charCodeAt(0) > 127)) {
      throw new ApiError(
        400,
        'INVALID_PROGRESS',
        `mappings["${cKey}"] must be ASCII`,
      );
    }
  }

  // Locked letters must be present and unchanged
  for (const [lockedCipher, lockedPlain] of Object.entries(serverLocks)) {
    if (!Object.hasOwn(clientMappings, lockedCipher)) {
      throw new ApiError(
        400,
        'INVALID_PROGRESS',
        `Locked mapping "${lockedCipher}" is missing from submitted mappings`,
      );
    }
    const clientVal = (clientMappings[lockedCipher] as string).toUpperCase();
    if (clientVal !== lockedPlain) {
      throw new ApiError(
        400,
        'INVALID_PROGRESS',
        `Cannot change locked mapping "${lockedCipher}" (locked to "${lockedPlain}")`,
      );
    }
  }

  // Build merged mappings (normalise lowercase, preserve locks)
  const merged: Mapping = {};

  // Start with all present cipher letters; default to empty
  for (const cipher of present) {
    merged[cipher] = '';
  }

  // Apply client values (normalised)
  for (const [cKey, cVal] of Object.entries(clientMappings)) {
    merged[cKey] = (cVal as string).toUpperCase();
  }

  // Force locked values (cannot be overridden by client)
  for (const [lockedCipher, lockedPlain] of Object.entries(serverLocks)) {
    merged[lockedCipher] = lockedPlain;
  }

  // Check for duplicate non-empty plain values (after locks are applied)
  const usedPlains = new Map<string, string>(); // plain -> cipher
  for (const [cipher, plain] of Object.entries(merged)) {
    if (plain === '') continue;
    if (usedPlains.has(plain)) {
      throw new ApiError(
        400,
        'INVALID_PROGRESS',
        `Duplicate plain value "${plain}" assigned to "${cipher}" and "${usedPlains.get(plain)}"`,
      );
    }
    usedPlains.set(plain, cipher);
  }

  if (current.automatic && [...present].some(cipher => merged[cipher] !== (current.mappings[cipher] ?? ''))) {
    throw new ApiError(409, 'AUTOMATIC_GUESS_REQUIRED', 'Use an individual guess to change automatic puzzle letters.');
  }

  const timed = recoverElapsedCheckpoint(current, settleTiming(current, now), rawElapsed, now);
  return {
    puzzleId: current.puzzleId,
    revision: current.revision, // The client never supplies a new stored revision.
    mappings: merged,
    lockedMappings: serverLocks,
    hintUsed: current.hintUsed,
    ...(current.clueRevealed ? { clueRevealed: true as const } : {}),
    status: current.status,
    elapsedSeconds: current.timing ? timed.elapsedSeconds : rawElapsed,
    updatedAt: current.updatedAt,   // API layer stamps
    solvedAt: current.solvedAt,
    ...(current.automatic ? { automatic: structuredClone(current.automatic) } : {}),
    ...(timed.timing ? { timing: timed.timing } : {}),
    ...(current.competition ? { competition: structuredClone(current.competition) } : {}),
  };
}

// ---------------------------------------------------------------------------
// hintProgress
// ---------------------------------------------------------------------------

/**
 * Apply one optional hint to the current progress.
 *
 * Rules:
 *  - 409 HINT_USED if a hint has already been used.
 *  - 409 NO_HINT_AVAILABLE if all present-letter mappings are already correct,
 *    or if the puzzle is solved.
 *  - Picks the first unresolved present cipher letter by solution-occurrence
 *    order (scanning the ciphertext left-to-right, first unseen cipher letter
 *    whose current mapping is wrong or empty).
 *  - Gives the correct plain letter, clears any conflicting wrong guess
 *    elsewhere in the mappings, and locks the target cipher letter.
 *  - Sets hintUsed=true.
 *
 * Does not mutate `current`.  Preserves revision, timestamps, elapsedSeconds.
 */
export function hintProgress(
  puzzle: PuzzleDefinition,
  current: Progress,
  now?: Date,
): Progress {
  current = settleTiming(current, now);
  assertAutomaticActive(current);
  if (current.hintUsed) {
    throw new ApiError(409, 'HINT_USED', 'A hint has already been used for this puzzle');
  }
  if (current.status === 'solved') {
    throw new ApiError(409, 'NO_HINT_AVAILABLE', 'Puzzle is already solved');
  }

  const correct = solutionMappings(puzzle);
  const cipher = ciphertextFor(puzzle);

  // Find the first unresolved present cipher letter (solution-occurrence order)
  let hintCipher: string | null = null;
  const seen = new Set<string>();
  for (const ch of cipher) {
    if (ch === ' ') continue;
    if (seen.has(ch)) continue;
    seen.add(ch);
    if (current.mappings[ch] !== correct[ch]) {
      hintCipher = ch;
      break;
    }
  }

  if (hintCipher === null) {
    throw new ApiError(
      409,
      'NO_HINT_AVAILABLE',
      'All mappings for letters in this puzzle are already correct',
    );
  }

  const hintPlain = correct[hintCipher]!;

  // Build new mappings: clear any conflicting wrong guess (different cipher -> same plain),
  // then apply the hint.
  const newMappings = copyMapping(current.mappings);
  for (const [c, p] of Object.entries(newMappings)) {
    if (c !== hintCipher && p === hintPlain) {
      newMappings[c] = ''; // clear the conflict
    }
  }
  newMappings[hintCipher] = hintPlain;

  // Build new lockedMappings: add the hint target
  const newLocked = copyMapping(current.lockedMappings);
  newLocked[hintCipher] = hintPlain;

  const next: Progress = {
    puzzleId: current.puzzleId,
    revision: current.revision,
    mappings: newMappings,
    lockedMappings: newLocked,
    hintUsed: true,
    ...(current.clueRevealed ? { clueRevealed: true as const } : {}),
    status: current.status,
    elapsedSeconds: current.elapsedSeconds,
    updatedAt: current.updatedAt,
    solvedAt: current.solvedAt,
    ...(current.automatic ? { automatic: structuredClone(current.automatic) } : {}),
    ...(current.timing ? { timing: structuredClone(current.timing) } : {}),
    ...(current.competition ? { competition: structuredClone(current.competition) } : {}),
  };
  return current.automatic ? refreshAutomatic(puzzle, next, now) : next;
}

/** Record written-clue disclosure without changing letters, scoring or time.
 * Completed attempts may retain this annotation; it never reopens an attempt.
 */
export function revealClueProgress(current: Progress): Progress {
  return { ...structuredClone(current), clueRevealed: true };
}

// ---------------------------------------------------------------------------
// checkProgress
// ---------------------------------------------------------------------------

/**
 * Check the current mappings against the solution.
 *
 * Compares only the present cipher letters (those in the ciphertext).
 * Returns:
 *  - 'correct'    if every present letter has the right plain letter
 *  - 'incomplete' if any present letter has an empty mapping
 *  - 'incorrect'  if all present letters are filled but at least one is wrong
 *
 * On 'correct': returns a new Progress with status='solved'.
 * Otherwise: returns an unchanged copy of current.
 *
 * Does not trust current.status; always re-evaluates.
 * Does not mutate `current`.
 * The API layer is responsible for stamping solvedAt.
 */
export function checkProgress(
  puzzle: PuzzleDefinition,
  current: Progress,
  now?: Date,
): { result: 'incomplete' | 'incorrect' | 'correct'; progress: Progress } {
  assertAutomaticActive(current);
  current = settleTiming(current, now);
  const correct = solutionMappings(puzzle);

  let incomplete = false;
  let incorrect  = false;

  for (const [cipherLetter, plainLetter] of Object.entries(correct)) {
    const playerGuess = current.mappings[cipherLetter] ?? '';
    if (playerGuess === '') {
      incomplete = true;
    } else if (playerGuess !== plainLetter) {
      incorrect = true;
    }
  }

  if (incomplete) {
    return { result: 'incomplete', progress: structuredClone(current) };
  }
  if (incorrect) {
    return { result: 'incorrect', progress: structuredClone(current) };
  }

  // Correct — update status; API layer stamps solvedAt
  const solved: Progress = {
    ...structuredClone(current),
    mappings: copyMapping(current.mappings),
    lockedMappings: copyMapping(current.lockedMappings),
    status: 'solved',
  };
  return { result: 'correct', progress: settleTiming(solved, now, true) };
}

// ---------------------------------------------------------------------------
// resetProgress
// ---------------------------------------------------------------------------

/**
 * Daily attempts are final. Keep this former entry point as an explicit denial
 * for older callers; only the separate disposable practice lesson may reset.
 */
export function resetProgress(
  _puzzle: PuzzleDefinition,
  _current: Progress,
): never {
  throw new ApiError(409, 'RESET_NOT_ALLOWED', 'Each daily transmission has one attempt and cannot be reset.');
}

// Automatic judging is server-owned. Nothing here exposes unentered plaintext.
export function assertAutomaticActive(current: Progress): void {
  if (current.automatic?.failedAt) {
    throw new ApiError(409, 'ATTEMPT_FAILED', 'This attempt has reached its incorrect-guess limit.');
  }
}

export function initializeAutomatic(puzzle: PuzzleDefinition, current: Progress): Progress {
  const next = structuredClone(current);
  if (!next.automatic) next.automatic = {
    version: 1, mistakeLimit: 5, mistakes: 0, wrongGuesses: [], feedback: {}, failedAt: null, operations: [],
  };
  return refreshAutomatic(puzzle, next);
}

export function refreshAutomatic(puzzle: PuzzleDefinition, current: Progress, now?: Date): Progress {
  const next = structuredClone(current);
  if (!next.automatic) return next;
  const correct = solutionMappings(puzzle);
  next.automatic.feedback = {};
  for (const [cipher, plain] of Object.entries(correct)) {
    const value = next.mappings[cipher] ?? '';
    if (value) next.automatic.feedback[cipher] = { value, correct: value === plain };
  }
  if (!next.automatic.failedAt && Object.entries(correct).every(([cipher, plain]) => next.mappings[cipher] === plain)) {
    next.status = 'solved';
    if (!next.solvedAt && now) next.solvedAt = now.toISOString();
  }
  return next.status === 'solved' || next.automatic.failedAt ? settleTiming(next, now, true) : next;
}

export function validateGuessInput(puzzle: PuzzleDefinition, raw: unknown): GuessInput {
  const fail = (message: string): never => { throw new ApiError(400, 'INVALID_GUESS', message); };
  const keys = ['revision', 'operationId', 'cipher', 'value', 'elapsedSeconds'];
  if (!isPlainRecord(raw) || Reflect.ownKeys(raw).length !== keys.length || keys.some(key => !Object.hasOwn(raw, key))) {
    return fail('A guess requires revision, operationId, cipher, value and elapsedSeconds only.');
  }
  validateRevision(raw.revision);
  if (typeof raw.operationId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(raw.operationId)) return fail('A valid operationId is required.');
  if (typeof raw.cipher !== 'string' || !/^[A-Za-z]$/.test(raw.cipher) || !presentCipherLetters(puzzle).has(raw.cipher.toUpperCase())) {
    return fail('The coded letter must occur in this puzzle.');
  }
  if (typeof raw.value !== 'string' || !/^[A-Za-z]?$/.test(raw.value)) return fail('Enter a single ASCII letter or an empty guess.');
  if (typeof raw.elapsedSeconds !== 'number' || !Number.isInteger(raw.elapsedSeconds) || raw.elapsedSeconds < 0 || raw.elapsedSeconds > 604800) {
    return fail('elapsedSeconds must be an integer from 0 to 604800.');
  }
  return { revision: raw.revision as number, operationId: raw.operationId, cipher: raw.cipher.toUpperCase(),
    value: raw.value.toUpperCase(), elapsedSeconds: raw.elapsedSeconds };
}

/** Exact operation replay is checked before revision matching, including after a lost response. */
export function isGuessReplay(current: Progress, input: GuessInput): boolean {
  const prior = current.automatic?.operations.find(operation => operation.id === input.operationId);
  if (!prior) return false;
  if (prior.cipher !== input.cipher || prior.value !== input.value || prior.elapsedSeconds !== input.elapsedSeconds) {
    throw new ApiError(400, 'INVALID_OPERATION_ID', 'This operationId has already been used for another guess.');
  }
  return true;
}

export function guessProgress(puzzle: PuzzleDefinition, current: Progress, raw: unknown, now: Date): Progress {
  const input = validateGuessInput(puzzle, raw);
  if (isGuessReplay(current, input)) return structuredClone(current);
  assertAutomaticActive(current);
  const sameValue = (current.mappings[input.cipher] ?? '') === input.value;
  if (current.status === 'solved' && (current.automatic || !sameValue)) {
    throw new ApiError(409, 'PUZZLE_SOLVED', 'This puzzle has already been solved');
  }
  if (!current.timing && input.elapsedSeconds < current.elapsedSeconds) {
    throw new ApiError(400, 'INVALID_PROGRESS', 'elapsedSeconds cannot decrease.');
  }
  let next = initializeAutomatic(puzzle, current);
  if (current.status !== 'solved') {
    // Reuse the complete legacy validation, without permitting its PUT bypass.
    const legacy = structuredClone(current); delete legacy.automatic;
    const mappings = Object.fromEntries([...presentCipherLetters(puzzle)].map(cipher => [cipher, current.mappings[cipher] ?? '']));
    mappings[input.cipher] = input.value;
    const validated = saveProgress(puzzle, legacy, { revision: input.revision, mappings, elapsedSeconds: input.elapsedSeconds }, now);
    next = { ...validated, automatic: next.automatic! };
  }
  const automatic = next.automatic!;
  if (!sameValue && input.value && solutionMappings(puzzle)[input.cipher] !== input.value) {
    const pair = input.cipher + input.value;
    if (!automatic.wrongGuesses.includes(pair)) {
      automatic.wrongGuesses.push(pair); automatic.mistakes = automatic.wrongGuesses.length;
      if (automatic.mistakes >= automatic.mistakeLimit) automatic.failedAt = now.toISOString();
    }
  }
  automatic.operations = [...automatic.operations, { id: input.operationId, cipher: input.cipher,
    value: input.value, elapsedSeconds: input.elapsedSeconds }].slice(-64);
  return refreshAutomatic(puzzle, next, now);
}

export const ACTIVE_LEASE_MS = 15_000;
const MAX_ACTIVE_MS = 604800_000;
const operationIdentifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(value);
const activityState = (value: unknown): value is ActivityInput['state'] => value === 'resume' || value === 'heartbeat' || value === 'pause';
function canonicalTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

/** Shared persisted-JSON validation, also used by the hosted adapter/restore gate. */
export function validTiming(value: unknown, elapsedSeconds: unknown): value is TimingProgress {
  if (!isPlainRecord(value) || !['version', 'totalMilliseconds', 'activeSince', 'leaseId', 'startedAt', 'eligible', 'operations']
    .every(key => Object.hasOwn(value, key)) || Reflect.ownKeys(value).length !== 7 || value.version !== 1
    || !Number.isSafeInteger(value.totalMilliseconds) || (value.totalMilliseconds as number) < 0 || (value.totalMilliseconds as number) > MAX_ACTIVE_MS
    || Math.floor((value.totalMilliseconds as number) / 1000) !== elapsedSeconds
    || !canonicalTimestamp(value.startedAt) || typeof value.eligible !== 'boolean'
    || !((value.activeSince === null && value.leaseId === null) || (canonicalTimestamp(value.activeSince) && operationIdentifier(value.leaseId)))
    || !Array.isArray(value.operations) || value.operations.length > 64) return false;
  const identifiers = new Set<string>();
  return value.operations.every(operation => {
    if (!isPlainRecord(operation) || Reflect.ownKeys(operation).length !== 3
      || !['id', 'leaseId', 'state'].every(key => Object.hasOwn(operation, key))
      || !operationIdentifier(operation.id) || identifiers.has(operation.id)
      || !operationIdentifier(operation.leaseId) || !activityState(operation.state)) return false;
    identifiers.add(operation.id); return true;
  });
}

/** No GET/read accrual. Only an acknowledged recent active lease earns time. */
export function settleTiming(current: Progress, now?: Date, stop = false): Progress {
  const next = structuredClone(current), timing = next.timing;
  if (!timing) return next;
  if (!validTiming(timing, current.elapsedSeconds)) throw new Error('Stored active-play timing is invalid.');
  const terminal = current.status === 'solved' || Boolean(current.automatic?.failedAt);
  if (!terminal && timing.activeSince && now) {
    const delta = now.getTime() - Date.parse(timing.activeSince);
    if (delta >= 0) {
      // A stale lease drops its unacknowledged interval rather than charging
      // time away. Resume always starts a new interval, even within this bound.
      if (delta <= ACTIVE_LEASE_MS) timing.totalMilliseconds = Math.min(MAX_ACTIVE_MS, timing.totalMilliseconds + delta);
      timing.activeSince = now.toISOString();
    }
  }
  if (stop || terminal) { timing.activeSince = null; timing.leaseId = null; }
  next.elapsedSeconds = Math.floor(timing.totalMilliseconds / 1000);
  return next;
}

/**
 * Recover an absolute foreground checkpoint that a stale lease could not earn.
 * It can only raise the server total, within trusted first-enrollment wall time;
 * it cannot reduce existing accrual or turn time away into a wall-time delta.
 * Legacy timing has no immutable zero baseline, so its existing saved total is
 * retained as the additional ceiling allowance. This is a bound, not proof of
 * foreground activity, and does not upgrade its eligibility or other metadata.
 */
function recoverElapsedCheckpoint(current: Progress, settled: Progress, seconds: number, now?: Date): Progress {
  const timing = current.timing, nextTiming = settled.timing;
  if (!timing || !nextTiming || current.status === 'solved' || current.automatic?.failedAt
    || !(now instanceof Date) || !Number.isFinite(now.getTime())) return settled;
  const milliseconds = seconds * 1000;
  if (milliseconds <= nextTiming.totalMilliseconds) return settled;
  const anchors = [timing.startedAt, current.competition?.startedAt]
    .filter((value): value is string => canonicalTimestamp(value))
    .map(value => Date.parse(value));
  if (!anchors.length) return settled;
  const age = now.getTime() - Math.min(...anchors);
  if (!Number.isSafeInteger(age) || age < 0) return settled;
  const baseline = timing.eligible ? 0 : timing.totalMilliseconds;
  const ceiling = Math.min(MAX_ACTIVE_MS, baseline + Math.min(MAX_ACTIVE_MS, age));
  // Ignore an impossible claim rather than converting it into the ceiling.
  if (milliseconds > ceiling) return settled;
  nextTiming.totalMilliseconds = milliseconds;
  settled.elapsedSeconds = Math.floor(milliseconds / 1000);
  return settled;
}

export function validateActivityInput(raw: unknown): ActivityInput {
  const keys = ['revision', 'operationId', 'leaseId', 'state'];
  if (!isPlainRecord(raw) || Reflect.ownKeys(raw).length !== keys.length || keys.some(key => !Object.hasOwn(raw, key))) {
    throw new ApiError(400, 'INVALID_ACTIVITY', 'An activity update requires revision, operationId, leaseId and state only.');
  }
  validateRevision(raw.revision);
  if (!operationIdentifier(raw.operationId) || !operationIdentifier(raw.leaseId) || !activityState(raw.state)) {
    throw new ApiError(400, 'INVALID_ACTIVITY', 'A valid operation, lease and activity state are required.');
  }
  return { revision: raw.revision as number, operationId: raw.operationId, leaseId: raw.leaseId, state: raw.state };
}

export function isActivityReplay(current: Progress, input: ActivityInput): boolean {
  const prior = current.timing?.operations.find(operation => operation.id === input.operationId);
  if (!prior) return false;
  if (prior.leaseId !== input.leaseId || prior.state !== input.state) {
    throw new ApiError(400, 'INVALID_OPERATION_ID', 'This operationId has already been used for another activity update.');
  }
  return true;
}

export function activityProgress(puzzle: PuzzleDefinition, current: Progress, raw: unknown, now: Date): Progress {
  const input = validateActivityInput(raw);
  if (isActivityReplay(current, input)) return structuredClone(current);
  if (current.status === 'solved' || current.automatic?.failedAt) {
    throw new ApiError(409, 'ATTEMPT_FINAL', 'This transmission attempt is finished.');
  }
  let next = initializeAutomatic(puzzle, current);
  if (input.state === 'resume') {
    if (!next.timing) {
      const untouched = Object.entries(current.mappings).every(([cipher, value]) => !value || value === puzzle.starters[cipher]);
      const noGuessHistory = current.automatic?.operations.every(operation => !operation.value || operation.value === puzzle.starters[operation.cipher]) ?? current.revision === 0;
      next.timing = { version: 1, totalMilliseconds: current.elapsedSeconds * 1000, activeSince: null, leaseId: null,
        startedAt: now.toISOString(), eligible: current.elapsedSeconds === 0 && !current.hintUsed
          && !current.automatic?.mistakes && untouched && noGuessHistory, operations: [] };
      if (!validTiming(next.timing, next.elapsedSeconds)) throw new Error('Existing progress cannot enrol active-play timing.');
    }
    // This is deliberately not settleTiming(): an unseen/paused/closed-tab
    // interval is never credited when the player comes back.
    next.timing.activeSince = now.toISOString(); next.timing.leaseId = input.leaseId;
  } else {
    if (!current.timing?.activeSince || current.timing.leaseId !== input.leaseId) {
      throw new ApiError(409, 'ACTIVITY_LEASE_CONFLICT', 'Resume this puzzle before updating its active-play clock.');
    }
    next = settleTiming(next, now, input.state === 'pause');
  }
  next.timing!.operations = [...next.timing!.operations, { id: input.operationId, leaseId: input.leaseId, state: input.state }].slice(-64);
  return refreshAutomatic(puzzle, next, now);
}
