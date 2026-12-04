// Ghost Signal — Practice Transmission 001 puzzle logic
// Pure, testable state functions. No DOM references.
// Exports are called by main.ts and by test/puzzle.test.ts.

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Map from cipher letter -> player's guessed plaintext letter (or '' if unset). */
export type SubMap = Map<string, string>;

export interface PuzzleState {
  /** The ciphertext string recovered from the WAV (upper-case, spaces, letters only). */
  readonly ciphertext: string;
  /** Current substitution guesses. Locked entries must not be changed by normal setMapping(). */
  sub: SubMap;
  /** Letters that are permanently locked (starters + any revealed hint). */
  locked: Set<string>;
  /** Whether the one hint has been used. */
  hintUsed: boolean;
  /** History of sub snapshots for undo. Each entry is a serialised copy. */
  readonly history: string[];
  /** Whether the puzzle has been revealed (give-up). */
  revealed: boolean;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Plain ABCDEFGHIJKLMNOPQRSTUVWXYZ -> Cipher QWERTYUIOPASDFGHJKLZXCVBNM
// Reverse: Cipher -> Plain
const CIPHER_TO_PLAIN: Record<string, string> = {
  Q: 'A', W: 'B', E: 'C', R: 'D', T: 'E', Y: 'F', U: 'G', I: 'H', O: 'I', P: 'J',
  A: 'K', S: 'L', D: 'M', F: 'N', G: 'O', H: 'P', J: 'Q', K: 'R', L: 'S', Z: 'T',
  X: 'U', C: 'V', V: 'W', B: 'X', N: 'Y', M: 'Z',
};

/** Cipher letters present in the puzzle ciphertext (in order of first occurrence). */
export function cipherLettersInText(ciphertext: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const ch of ciphertext.toUpperCase()) {
    if (/[A-Z]/.test(ch) && !seen.has(ch)) {
      seen.add(ch);
      result.push(ch);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Serialisation helpers (for history snapshots)
// ---------------------------------------------------------------------------

function serialiseSub(sub: SubMap): string {
  return JSON.stringify(Object.fromEntries(sub));
}

function deserialiseSub(s: string): SubMap {
  return new Map(Object.entries(JSON.parse(s) as Record<string, string>));
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

/**
 * Initialise a fresh PuzzleState given a decoded ciphertext.
 * Starters: Z->T, T->E, O->I (locked from the start).
 */
export function initPuzzle(ciphertext: string): PuzzleState {
  const upper = ciphertext.toUpperCase();
  const sub: SubMap = new Map();

  // Pre-populate with empty strings for all cipher letters in the text
  for (const ch of cipherLettersInText(upper)) {
    sub.set(ch, '');
  }

  // Apply starters
  const starters: [string, string][] = [
    ['Z', 'T'],
    ['T', 'E'],
    ['O', 'I'],
  ];
  for (const [cipher, plain] of starters) {
    if (sub.has(cipher)) {
      sub.set(cipher, plain);
    }
  }

  const locked = new Set(
    starters.filter(([c]) => sub.has(c)).map(([c]) => c)
  );

  return {
    ciphertext: upper,
    sub,
    locked,
    hintUsed: false,
    history: [],
    revealed: false,
  };
}

// ---------------------------------------------------------------------------
// applyMapping
// ---------------------------------------------------------------------------

export type MappingResult =
  | { ok: true }
  | { ok: false; reason: 'locked'; cipher: string }
  | { ok: false; reason: 'conflict'; cipher: string; conflictWith: string; plain: string };

/**
 * Attempt to set cipher -> plain mapping.
 * - Normalises plain to upper-case; accepts '' to clear.
 * - Rejects if cipher letter is locked.
 * - Rejects if another cipher letter already maps to the same plain letter.
 * - Pushes a history snapshot before applying.
 */
export function applyMapping(
  state: PuzzleState,
  cipher: string,
  plain: string,
): MappingResult {
  const c = cipher.toUpperCase();
  const p = plain.toUpperCase().trim();

  if (state.locked.has(c)) {
    return { ok: false, reason: 'locked', cipher: c };
  }

  // Validate plain is a single A-Z letter or empty
  if (p !== '' && !/^[A-Z]$/.test(p)) {
    // Silently ignore non-letter input
    return { ok: true };
  }

  // Check for conflict: another cipher letter already holds this plain letter
  if (p !== '') {
    for (const [existingCipher, existingPlain] of state.sub) {
      if (existingCipher !== c && existingPlain === p) {
        return { ok: false, reason: 'conflict', cipher: c, conflictWith: existingCipher, plain: p };
      }
    }
  }

  // Push snapshot before mutation
  state.history.push(serialiseSub(state.sub));

  state.sub.set(c, p);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// undo
// ---------------------------------------------------------------------------

/**
 * Restore the previous sub snapshot.
 * Locked entries and hintUsed are preserved regardless of history.
 * Returns true if a snapshot was restored, false if already at initial state.
 */
export function undo(state: PuzzleState): boolean {
  const snapshot = state.history.pop();
  if (!snapshot) return false;

  // A snapshot from before a hint can contain both the old target guess and
  // another guess using the hinted plaintext. Current locks must win over both.
  const lockedPlaintexts = new Set<string>();
  for (const cipher of state.locked) {
    const plain = state.sub.get(cipher);
    if (plain) lockedPlaintexts.add(plain);
  }

  const restored = deserialiseSub(snapshot);
  for (const [cipher, plain] of restored) {
    if (state.locked.has(cipher)) continue;
    state.sub.set(cipher, lockedPlaintexts.has(plain) ? '' : plain);
  }
  return true;
}

// ---------------------------------------------------------------------------
// applyHint
// ---------------------------------------------------------------------------

export type HintResult =
  | { applied: false; reason: 'already_used' | 'all_solved' | 'not_in_puzzle' }
  | {
      applied: true;
      cipher: string;
      plain: string;
      corrected: boolean;     // true if it replaced a wrong guess
      clearedConflict: string | null; // cipher letter whose wrong guess was cleared
    };

/**
 * Reveal one correct mapping.
 * Priority: L->S if unresolved in puzzle, otherwise first unresolved correct mapping.
 * Locks the revealed mapping. Does NOT push to undo history (hints survive undo).
 * If another cipher letter holds the same correct plain letter, clears that wrong guess.
 */
export function applyHint(state: PuzzleState): HintResult {
  if (state.hintUsed) {
    return { applied: false, reason: 'already_used' };
  }
  if (state.revealed) {
    return { applied: false, reason: 'already_used' };
  }

  // Find the target cipher letter
  let target: string | null = null;

  // Priority: L->S if L is in puzzle and not yet correct
  if (state.sub.has('L') && state.sub.get('L') !== 'S') {
    target = 'L';
  }

  if (!target) {
    // Find first cipher letter in text that doesn't have the correct mapping yet
    for (const cipher of cipherLettersInText(state.ciphertext)) {
      const correct = CIPHER_TO_PLAIN[cipher];
      if (correct !== undefined && state.sub.get(cipher) !== correct) {
        target = cipher;
        break;
      }
    }
  }

  if (!target) {
    return { applied: false, reason: 'all_solved' };
  }

  const correct = CIPHER_TO_PLAIN[target];
  if (!correct) {
    return { applied: false, reason: 'not_in_puzzle' };
  }

  const previous = state.sub.get(target) ?? '';
  const corrected = previous !== '' && previous !== correct;

  // If another cipher letter holds this correct plain letter, clear it (unless locked)
  let clearedConflict: string | null = null;
  for (const [otherCipher, otherPlain] of state.sub) {
    if (otherCipher !== target && otherPlain === correct && !state.locked.has(otherCipher)) {
      state.sub.set(otherCipher, '');
      clearedConflict = otherCipher;
      break;
    }
  }

  state.sub.set(target, correct);
  state.locked.add(target);
  state.hintUsed = true;

  return { applied: true, cipher: target, plain: correct, corrected, clearedConflict };
}

// ---------------------------------------------------------------------------
// checkMessage
// ---------------------------------------------------------------------------

export type CheckResult =
  | { status: 'correct' }
  | { status: 'incomplete' }
  | { status: 'incorrect' };

/**
 * Check the current state against the full solution.
 * Returns 'incomplete' if any cipher letter in the text has no guess yet.
 * Returns 'incorrect' if all filled but any mapping is wrong.
 * Returns 'correct' only when all mappings are exact.
 * Never reveals the solution.
 */
export function checkMessage(state: PuzzleState): CheckResult {
  if (state.revealed) return { status: 'correct' };

  const letters = cipherLettersInText(state.ciphertext);
  let allFilled = true;

  for (const cipher of letters) {
    const guess = state.sub.get(cipher) ?? '';
    if (guess === '') {
      allFilled = false;
    }
  }

  if (!allFilled) return { status: 'incomplete' };

  // All filled — check correctness
  for (const cipher of letters) {
    const guess = state.sub.get(cipher) ?? '';
    const correct = CIPHER_TO_PLAIN[cipher];
    if (guess !== correct) return { status: 'incorrect' };
  }

  return { status: 'correct' };
}

// ---------------------------------------------------------------------------
// reveal
// ---------------------------------------------------------------------------

/**
 * Reveal the full solution. Fills in all correct mappings and marks state revealed.
 * Does NOT record this as a correct solve.
 */
export function revealSolution(state: PuzzleState): void {
  for (const cipher of cipherLettersInText(state.ciphertext)) {
    const correct = CIPHER_TO_PLAIN[cipher];
    if (correct !== undefined) {
      state.sub.set(cipher, correct);
    }
  }
  state.revealed = true;
}

// ---------------------------------------------------------------------------
// reset
// ---------------------------------------------------------------------------

/**
 * Reset the puzzle to its initial state, preserving the ciphertext.
 * Clears sub, locked, history, hintUsed, revealed.
 * Returns a fresh state.
 */
export function resetPuzzle(ciphertext: string): PuzzleState {
  return initPuzzle(ciphertext);
}

// ---------------------------------------------------------------------------
// renderDecrypted
// ---------------------------------------------------------------------------

/**
 * Apply current substitutions to the ciphertext and return the partially
 * decrypted string. Unknown letters render as '_'.
 */
export function renderDecrypted(state: PuzzleState): string {
  return state.ciphertext
    .split('')
    .map(ch => {
      if (!/[A-Z]/.test(ch)) return ch;
      const plain = state.sub.get(ch) ?? '';
      return plain || '_';
    })
    .join('');
}
