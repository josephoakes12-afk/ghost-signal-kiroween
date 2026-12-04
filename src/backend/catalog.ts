/**
 * Ghost Signal backend – catalog
 *
 * Provides puzzle definitions for days 2026-11-03 through 2027-01-29,
 * validation of the catalog, date utilities, and the puzzle lookup / projection
 * functions used by the root API layer.
 *
 * Initial implementation authored by Kiro CLI V2, 3 November 2026.
 * Integration Assistant review tightened UTC date handling, chronology and public not-found errors.
 * Integration Assistant reviewed clues and authored the winter/Kiroween schedule on 9 November.
 * Integration Assistant authored the winter/festive schedule on 11 November; 3–12 November
 * definitions remain unchanged, including every clue, alphabet and starter.
 * Published 3–9 November mechanics are unchanged; their clues are clearer.
 * Editorial/automated review is not human playtesting or a fairness guarantee.
 */

import { ApiError, type Mapping, type PuzzleDefinition, type PublicPuzzle } from './types.js';
import { JANUARY_PUZZLES } from './january-catalog.js';
import { WINTER_PUZZLES } from './winter-catalog.js';

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** True if `s` is a valid permutation of the 26 uppercase ASCII letters. */
function isAlphabetPermutation(s: string): boolean {
  if (s.length !== 26) return false;
  const seen = new Set<string>();
  for (const ch of s) {
    if (ch < 'A' || ch > 'Z') return false;
    if (seen.has(ch)) return false;
    seen.add(ch);
  }
  return true;
}

/** True if `date` is a real calendar date in YYYY-MM-DD (UTC). */
function isValidDate(date: string): boolean {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  // ISO parsing avoids Date.UTC's special interpretation of years 00–99.
  // Round-trip validation also rejects impossible days that Date normalises.
  const dt = new Date(date + 'T00:00:00.000Z');
  return Number.isFinite(dt.getTime()) && utcDate(dt) === date;
}

// ---------------------------------------------------------------------------
// Seed puzzles
// ---------------------------------------------------------------------------

// The first ten definitions remain stable for released/reserved saves and WAVs.
// Future winter entries use distinct, offline-shuffled substitution alphabets
// and deliberately selected plaintext starters, rather than the first letters.

/**
 * Given a plain solution and an alphabet permutation, return the ciphertext.
 * Exported as ciphertextFor() below; duplicated here to derive seed starters
 * without a circular dependency.
 */
function encipher(plain: string, alphabet: string): string {
  let out = '';
  for (const ch of plain) {
    if (ch === ' ') {
      out += ' ';
    } else {
      const idx = ch.charCodeAt(0) - 65; // A=0
      out += alphabet[idx];
    }
  }
  return out;
}

/**
 * Return the first `n` distinct cipher->plain starter pairs from a ciphertext,
 * preserving solution-occurrence order and skipping spaces.
 */
function deriveStarters(cipher: string, plain: string, n: number): Mapping {
  const starters: Mapping = {};
  for (let i = 0; i < cipher.length && Object.keys(starters).length < n; i++) {
    const c = cipher[i]!;
    const p = plain[i]!;
    if (c === ' ') continue;
    if (!(c in starters)) {
      starters[c] = p;
    }
  }
  return starters;
}

// --- Puzzle 1: 2026-11-03 ---
// Solution: THE SIGNAL IS COMING FROM INSIDE  (36 chars inc spaces)
// Alphabet: shift A->Q B->R ... Z->P  (rot-16)
const ALPHA_1 = 'QRSTUVWXYZABCDEFGHIJKLMNOP'; // A->Q, B->R, ... P->F, Q->G ... Z->P
const SOL_1   = 'THE SIGNAL IS COMING FROM INSIDE';
const CIPH_1  = encipher(SOL_1, ALPHA_1);
// Pick 3 starters
const START_1 = deriveStarters(CIPH_1, SOL_1, 3);

// --- Puzzle 2: 2026-11-04 ---
// Solution: STAY OFF THE FREQUENCY
// Alphabet: reverse (A->Z, B->Y, ...)
const ALPHA_2 = 'ZYXWVUTSRQPONMLKJIHGFEDCBA';
const SOL_2   = 'STAY OFF THE FREQUENCY';
const CIPH_2  = encipher(SOL_2, ALPHA_2);
const START_2 = deriveStarters(CIPH_2, SOL_2, 3);

// --- Puzzle 3: 2026-11-05 ---
// Solution: SILENCE BEFORE THE STORM
// Alphabet: rot-7 (A->H, B->I, ...)
const ALPHA_3 = 'HIJKLMNOPQRSTUVWXYZABCDEFG';
const SOL_3   = 'SILENCE BEFORE THE STORM';
const CIPH_3  = encipher(SOL_3, ALPHA_3);
const START_3 = deriveStarters(CIPH_3, SOL_3, 3);

// --- Puzzle 4: 2026-11-06 ---
// Solution: SOMETHING IS WATCHING
// Alphabet: swap pairs (A<->B, C<->D, ...) then reverse the halves
const ALPHA_4 = 'BADCFEHGJILKNMPORQTSVUXWZY';
const SOL_4   = 'SOMETHING IS WATCHING';
const CIPH_4  = encipher(SOL_4, ALPHA_4);
const START_4 = deriveStarters(CIPH_4, SOL_4, 3);

// --- Puzzle 5: 2026-11-07 ---
// Solution: TRUST NO TRANSMISSION
// Alphabet: interleaved: A->N, B->O, ..., M->Z, N->A, O->B, ..., Z->M  (rot-13)
const ALPHA_5 = 'NOPQRSTUVWXYZABCDEFGHIJKLM';
const SOL_5   = 'TRUST NO TRANSMISSION';
const CIPH_5  = encipher(SOL_5, ALPHA_5);
const START_5 = deriveStarters(CIPH_5, SOL_5, 3);

// --- Puzzle 6: 2026-11-08 ---
// Solution: THE GHOST REPEATS ITSELF
// Alphabet: keyword-style: GHOSTABC... (G=A, H=B, O=C, S=D, T=E, then remaining)
// GHOST = indices 6,7,14,18,19 mapped to A,B,C,D,E
// Remaining letters in order: A B C D E F I J K L M N P Q R U V W X Y Z -> F G H I J K L M N O P Q R S T U V W X Y Z
const ALPHA_6 = 'FGHIBJKLMNPQRUVWXYZEODSTCA'; // hand-built keyword-ish permutation
// Verify it's a valid permutation before using
const SOL_6   = 'THE GHOST REPEATS ITSELF';
const CIPH_6  = encipher(SOL_6, ALPHA_6);
const START_6 = deriveStarters(CIPH_6, SOL_6, 3);

// --- Puzzle 7: 2026-11-09 ---
// Solution: LISTEN CAREFULLY TO THE DARK
// Alphabet: rot-3 (A->D, B->E, ...)
const ALPHA_7 = 'DEFGHIJKLMNOPQRSTUVWXYZABC';
const SOL_7   = 'LISTEN CAREFULLY TO THE DARK';
const CIPH_7  = encipher(SOL_7, ALPHA_7);
const START_7 = deriveStarters(CIPH_7, SOL_7, 3);

// These original upcoming messages were edited for natural wording, concrete
// winter clues, repeated-letter footholds and narrow-screen word lengths.
// Choosing a fourth starter on denser days is editorial, not a measured rating.
function winterPuzzle(id: string, number: number, solution: string, alphabet: string,
  starterPlainLetters: string, clue: string): PuzzleDefinition {
  const starters = Object.fromEntries([...starterPlainLetters].map(plain =>
    [alphabet[plain.charCodeAt(0) - 65]!, plain]));
  return { id, number, clue, solution, alphabet, starters };
}

// ---------------------------------------------------------------------------
// Seed catalog
// ---------------------------------------------------------------------------

export const PUZZLES: readonly PuzzleDefinition[] = Object.freeze([
  {
    id: '2026-11-03',
    number: 1,
    clue: 'The blizzard has broken the outside aerial. The receiver still points towards a locked room.',
    solution: SOL_1,
    alphabet: ALPHA_1,
    starters: START_1,
  },
  {
    id: '2026-11-04',
    number: 2,
    clue: 'The dial is iced over at one setting. The last operator\'s note warns you not to tune there.',
    solution: SOL_2,
    alphabet: ALPHA_2,
    starters: START_2,
  },
  {
    id: '2026-11-05',
    number: 3,
    clue: 'The pines stop moving and the receiver falls quiet. Then the blizzard reaches the station.',
    solution: SOL_3,
    alphabet: ALPHA_3,
    starters: START_3,
  },
  {
    id: '2026-11-06',
    number: 4,
    clue: 'Beyond the frosted window, an unseen observer follows every move you make.',
    solution: SOL_4,
    alphabet: ALPHA_4,
    starters: START_4,
  },
  {
    id: '2026-11-07',
    number: 5,
    clue: 'Calls from the whiteout imitate the crew. The operator\'s warning is to believe none of them.',
    solution: SOL_5,
    alphabet: ALPHA_5,
    starters: START_5,
  },
  {
    id: '2026-11-08',
    number: 6,
    clue: 'The winter keeper died long ago. His final sentence returns through the receiver, word for word.',
    solution: SOL_6,
    alphabet: ALPHA_6,
    starters: START_6,
  },
  {
    id: '2026-11-09',
    number: 7,
    clue: 'During the snowstorm blackout, the keeper asks you to pay close attention to the faint sounds around you.',
    solution: SOL_7,
    alphabet: ALPHA_7,
    starters: START_7,
  },
  winterPuzzle('2026-11-10', 8,
    'FROST FORMS ON THE INSIDE', 'TUAIOHVWFPNMKCJDEGXZYLBRQS', 'EOT',
    'The fire is lit, but the room-facing glass keeps turning white.'),
  winterPuzzle('2026-11-11', 9,
    'TRACKS STOP AT THE DOOR', 'RLZSWXVEMUNGOHYFBCJPKDTAQI', 'TOA',
    'A trail crosses fresh snow to an entrance that has been bricked up for decades.'),
  winterPuzzle('2026-11-12', 10,
    'THE RADIO WORKS WITHOUT POWER', 'RIBZJKMNLVAGYUXHWEDSPOQFTC', 'EOT',
    'The blizzard has severed the station\'s mains cable. Its unplugged receiver still speaks.'),
  ...WINTER_PUZZLES,
  ...JANUARY_PUZZLES,
]);

// ---------------------------------------------------------------------------
// Date utilities
// ---------------------------------------------------------------------------

/** Return the current UTC date as a canonical YYYY-MM-DD string. */
export function utcDate(now: Date): string {
  return (
    now.getUTCFullYear().toString().padStart(4, '0') +
    '-' +
    (now.getUTCMonth() + 1).toString().padStart(2, '0') +
    '-' +
    now.getUTCDate().toString().padStart(2, '0')
  );
}

/**
 * Return the ISO 8601 timestamp for the next UTC midnight after `now`,
 * including milliseconds (.000Z).
 */
export function nextResetAt(now: Date): string {
  const next = new Date(now.getTime());
  next.setUTCHours(24, 0, 0, 0); // rolls month/year without a local-time/DST rule.
  return next.toISOString(); // always ends .000Z from UTC midnight
}

// ---------------------------------------------------------------------------
// Catalog validation
// ---------------------------------------------------------------------------

/**
 * Validate the entire puzzle catalog for authoring correctness.
 * Throws Error (or ApiError) if any invariant is violated.
 * Deterministic: same input always produces the same result.
 */
export function validateCatalog(puzzles: readonly PuzzleDefinition[] = PUZZLES): void {
  if (puzzles.length === 0) {
    throw new Error('Catalog is empty');
  }

  const seenDates = new Set<string>();
  const seenNumbers = new Set<number>();
  let prevNumber = 0;
  let prevDate = '';

  for (let i = 0; i < puzzles.length; i++) {
    const p = puzzles[i]!;

    // id: canonical YYYY-MM-DD real date
    if (!isValidDate(p.id)) {
      throw new Error(`Puzzle ${i}: id "${p.id}" is not a valid YYYY-MM-DD UTC date`);
    }
    if (seenDates.has(p.id)) {
      throw new Error(`Puzzle ${i}: duplicate id "${p.id}"`);
    }
    seenDates.add(p.id);
    if (p.id <= prevDate) {
      throw new Error(`Puzzle ${i}: dates must be strictly ascending chronologically`);
    }
    prevDate = p.id;

    // number: strictly ascending positive safe integer
    if (
      !Number.isSafeInteger(p.number) ||
      p.number <= 0 ||
      p.number <= prevNumber
    ) {
      throw new Error(
        `Puzzle ${i}: number ${p.number} is not a strictly ascending positive safe integer (prev: ${prevNumber})`
      );
    }
    if (seenNumbers.has(p.number)) {
      throw new Error(`Puzzle ${i}: duplicate number ${p.number}`);
    }
    seenNumbers.add(p.number);
    prevNumber = p.number;

    // solution: printable uppercase A-Z and spaces, 1–256 chars, at least one A-Z
    if (p.solution.length < 1 || p.solution.length > 256) {
      throw new Error(`Puzzle ${i}: solution length ${p.solution.length} out of range 1–256`);
    }
    let hasLetter = false;
    for (const ch of p.solution) {
      if ((ch < 'A' || ch > 'Z') && ch !== ' ') {
        throw new Error(`Puzzle ${i}: solution contains non-uppercase/non-space char "${ch}"`);
      }
      if (ch >= 'A' && ch <= 'Z') hasLetter = true;
    }
    if (!hasLetter) {
      throw new Error(`Puzzle ${i}: solution contains no A-Z letters`);
    }

    // alphabet: permutation of 26 uppercase letters
    if (!isAlphabetPermutation(p.alphabet)) {
      throw new Error(`Puzzle ${i}: alphabet is not a valid permutation of A-Z`);
    }

    // starters: correct present non-duplicate mappings
    const ciphertext = ciphertextFor(p);
    const usedCipherKeys = new Set<string>();
    const usedPlainValues = new Set<string>();
    for (const [cipher, plain] of Object.entries(p.starters)) {
      // cipher key must be a single uppercase letter
      if (!/^[A-Z]$/.test(cipher)) {
        throw new Error(`Puzzle ${i}: starter cipher key "${cipher}" is not a single uppercase letter`);
      }
      // plain value must be a single uppercase letter
      if (!/^[A-Z]$/.test(plain)) {
        throw new Error(`Puzzle ${i}: starter plain value "${plain}" is not a single uppercase letter`);
      }
      // cipher key must appear in the ciphertext (non-space)
      if (!ciphertext.includes(cipher)) {
        throw new Error(`Puzzle ${i}: starter cipher key "${cipher}" does not appear in the ciphertext`);
      }
      // mapping must be correct (consistent with alphabet)
      const plainIdx = plain.charCodeAt(0) - 65;
      const expectedCipher = p.alphabet[plainIdx];
      if (expectedCipher !== cipher) {
        throw new Error(
          `Puzzle ${i}: starter "${cipher}"→"${plain}" is incorrect; expected cipher for "${plain}" to be "${expectedCipher}"`
        );
      }
      // no duplicate cipher keys
      if (usedCipherKeys.has(cipher)) {
        throw new Error(`Puzzle ${i}: duplicate starter cipher key "${cipher}"`);
      }
      usedCipherKeys.add(cipher);
      // no duplicate plain values
      if (usedPlainValues.has(plain)) {
        throw new Error(`Puzzle ${i}: duplicate starter plain value "${plain}"`);
      }
      usedPlainValues.add(plain);
    }
  }
}

// ---------------------------------------------------------------------------
// Puzzle lookup
// ---------------------------------------------------------------------------

/**
 * Look up a puzzle by its date-string id.
 *
 * - Validates the id is a real YYYY-MM-DD date; throws 400 INVALID_DATE if not.
 * - Returns any puzzle whose id <= utcDate(now) (today or archive).
 * - Returns 404 PUZZLE_NOT_FOUND for future dates or dates not in the catalog.
 */
export function getPublishedPuzzle(
  id: string,
  now: Date,
  puzzles: readonly PuzzleDefinition[] = PUZZLES,
): PuzzleDefinition {
  // Validate the id is a real date
  if (!isValidDate(id)) {
    throw new ApiError(400, 'INVALID_DATE', `"${id}" is not a valid YYYY-MM-DD date`);
  }

  // Future dates are not accessible
  const today = utcDate(now);
  if (id > today) {
    throw new ApiError(404, 'PUZZLE_NOT_FOUND', 'Puzzle not found.');
  }

  // Find in catalog
  const puzzle = puzzles.find((p) => p.id === id);
  if (puzzle == null) {
    throw new ApiError(404, 'PUZZLE_NOT_FOUND', 'Puzzle not found.');
  }

  return puzzle;
}

// ---------------------------------------------------------------------------
// Projections
// ---------------------------------------------------------------------------

/**
 * Return a public-safe projection of a puzzle.
 * Includes only the whitelisted fields: id, number, date, clue, starters (copy),
 * audioUrl, publishedAt. Never includes solution, alphabet, or any other field.
 */
export function publicPuzzle(puzzle: PuzzleDefinition): PublicPuzzle {
  return {
    id: puzzle.id,
    number: puzzle.number,
    date: puzzle.id,
    clue: puzzle.clue,
    starters: { ...puzzle.starters },
    audioUrl: '/api/puzzles/' + puzzle.id + '/audio',
    publishedAt: puzzle.id + 'T00:00:00.000Z',
  };
}

/**
 * Encipher the solution using this puzzle's alphabet permutation.
 * Preserves spaces; maps each plain A-Z letter to its cipher equivalent.
 * Does not use any hardcoded ciphertext.
 */
export function ciphertextFor(puzzle: PuzzleDefinition): string {
  return encipher(puzzle.solution, puzzle.alphabet);
}

/**
 * Return only the cipher->plain mappings for letters that actually appear
 * in this puzzle's solution (derived from the ciphertext).
 */
export function solutionMappings(puzzle: PuzzleDefinition): Mapping {
  const result: Mapping = {};
  const cipher = ciphertextFor(puzzle);
  for (let i = 0; i < cipher.length; i++) {
    const c = cipher[i]!;
    if (c === ' ') continue;
    if (!(c in result)) {
      result[c] = puzzle.solution[i]!;
    }
  }
  return result;
}
