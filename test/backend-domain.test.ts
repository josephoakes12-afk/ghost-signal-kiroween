/**
 * Ghost Signal – backend domain tests
 *
 * Covers: UTC date utilities, leap/DST edge cases, future/past puzzle access,
 * publicPuzzle metadata whitelist, ciphertext encode/decode round-trips via
 * the audio codec, corrupt catalog rejection, saveProgress validation
 * (exact keys, duplicate plains, locks, elapsed timer), hint (conflict
 * clearing, one-hint limit, correct-all rejection), checkProgress,
 * resetProgress, and non-mutation of inputs.
 *
 * Initial suite authored by Kiro CLI V2, 3 November 2026.
 * Integration Assistant added the contract-review regressions at the end of this file.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';

import {
  PUZZLES,
  validateCatalog,
  utcDate,
  nextResetAt,
  getPublishedPuzzle,
  publicPuzzle,
  ciphertextFor,
  solutionMappings,
} from '../src/backend/catalog.js';

import {
  initialProgress,
  validateRevision,
  saveProgress,
  hintProgress,
  checkProgress,
  resetProgress,
} from '../src/backend/progress.js';

import { ApiError, type PuzzleDefinition, type Progress } from '../src/backend/types.js';
import { encode, decode } from '../src/audio/index.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal valid PuzzleDefinition for isolated tests. */
function makePuzzle(overrides: Partial<PuzzleDefinition> = {}): PuzzleDefinition {
  // rot-1 alphabet: B->A, C->B, ..., A->Z  (maps A->B,B->C,...Z->A)
  const alphabet = 'BCDEFGHIJKLMNOPQRSTUVWXYZA';
  const solution = 'HELLO WORLD';
  // H->I, E->F, L->M, L->M, O->P, W->X, O->P, R->S, L->M, D->E
  // Starters: first 3 distinct cipher letters
  // H(8)->I, E(4)->F, L(11)->M  => starters = {I:'H', F:'E', M:'L'}
  return {
    id: '2026-11-03',
    number: 1,
    clue: 'Test puzzle',
    solution,
    alphabet,
    starters: { I: 'H', F: 'E', M: 'L' },
    ...overrides,
  };
}

/** Build a progress with all present-letter mappings filled correctly. */
function makeCorrectProgress(puzzle: PuzzleDefinition): Progress {
  const correct = solutionMappings(puzzle);
  const prog = initialProgress(puzzle);
  return {
    ...prog,
    mappings: { ...correct },
    lockedMappings: { ...prog.lockedMappings },
  };
}

// ---------------------------------------------------------------------------
// utcDate
// ---------------------------------------------------------------------------

describe('utcDate', () => {
  it('formats a UTC midnight as YYYY-MM-DD', () => {
    const d = new Date('2026-11-03T00:00:00.000Z');
    assert.equal(utcDate(d), '2026-11-03');
  });

  it('uses UTC, not local time (23:59:59 UTC is still the same UTC date)', () => {
    const d = new Date('2026-11-03T23:59:59.999Z');
    assert.equal(utcDate(d), '2026-11-03');
  });

  it('rolls to next day at UTC midnight', () => {
    const d = new Date('2026-11-04T00:00:00.000Z');
    assert.equal(utcDate(d), '2026-11-04');
  });

  it('handles leap day 2028-02-29', () => {
    const d = new Date('2028-02-29T12:00:00.000Z');
    assert.equal(utcDate(d), '2028-02-29');
  });

  it('handles year boundary 2026-12-31 → 2027-01-01', () => {
    const eve = new Date('2026-12-31T23:59:59.999Z');
    const new_year = new Date('2027-01-01T00:00:00.000Z');
    assert.equal(utcDate(eve), '2026-12-31');
    assert.equal(utcDate(new_year), '2027-01-01');
  });

  it('DST: 2026-03-29 02:00 local UK → still produces correct UTC date', () => {
    // Clocks spring forward in UK on 2026-03-29; UTC is unaffected.
    const d = new Date('2026-03-29T01:30:00.000Z');
    assert.equal(utcDate(d), '2026-03-29');
  });
});

// ---------------------------------------------------------------------------
// nextResetAt
// ---------------------------------------------------------------------------

describe('nextResetAt', () => {
  it('returns the next UTC midnight', () => {
    const d = new Date('2026-11-03T15:00:00.000Z');
    assert.equal(nextResetAt(d), '2026-11-04T00:00:00.000Z');
  });

  it('returns the very next day even at 23:59:59.999Z', () => {
    const d = new Date('2026-11-03T23:59:59.999Z');
    assert.equal(nextResetAt(d), '2026-11-04T00:00:00.000Z');
  });

  it('handles month-end rollover (30 Nov → 1 Dec)', () => {
    const d = new Date('2026-11-30T10:00:00.000Z');
    assert.equal(nextResetAt(d), '2026-12-01T00:00:00.000Z');
  });

  it('handles year-end rollover (31 Dec → 1 Jan)', () => {
    const d = new Date('2026-12-31T10:00:00.000Z');
    assert.equal(nextResetAt(d), '2027-01-01T00:00:00.000Z');
  });

  it('handles leap year: 2028-02-28 → 2028-02-29', () => {
    const d = new Date('2028-02-28T12:00:00.000Z');
    assert.equal(nextResetAt(d), '2028-02-29T00:00:00.000Z');
  });

  it('always ends with .000Z (full millis)', () => {
    const d = new Date('2026-11-03T15:37:51.383Z');
    const result = nextResetAt(d);
    assert.match(result, /\.000Z$/);
  });
});

// ---------------------------------------------------------------------------
// validateCatalog
// ---------------------------------------------------------------------------

describe('validateCatalog', () => {
  it('passes the seed PUZZLES without throwing', () => {
    assert.doesNotThrow(() => validateCatalog());
  });

  it('rejects an empty array', () => {
    assert.throws(() => validateCatalog([]), /empty/i);
  });

  it('rejects a puzzle with an invalid date (bad format)', () => {
    const bad: PuzzleDefinition = { ...makePuzzle(), id: '20261103' };
    assert.throws(() => validateCatalog([bad]));
  });

  it('rejects an impossible date (Feb 30)', () => {
    const bad: PuzzleDefinition = { ...makePuzzle(), id: '2026-02-30' };
    assert.throws(() => validateCatalog([bad]));
  });

  it('rejects a leap-year rollover (2025-02-29 does not exist)', () => {
    const bad: PuzzleDefinition = { ...makePuzzle(), id: '2025-02-29' };
    assert.throws(() => validateCatalog([bad]));
  });

  it('accepts a real leap day (2028-02-29 exists)', () => {
    const good: PuzzleDefinition = { ...makePuzzle(), id: '2028-02-29' };
    assert.doesNotThrow(() => validateCatalog([good]));
  });

  it('rejects duplicate dates', () => {
    const p1 = makePuzzle({ id: '2026-11-03', number: 1 });
    const p2 = makePuzzle({ id: '2026-11-03', number: 2 });
    assert.throws(() => validateCatalog([p1, p2]), /duplicate/i);
  });

  it('rejects duplicate numbers', () => {
    const p1 = makePuzzle({ id: '2026-11-03', number: 1 });
    const p2 = makePuzzle({ id: '2026-11-04', number: 1 });
    assert.throws(() => validateCatalog([p1, p2]), /ascending|duplicate/i);
  });

  it('rejects non-ascending numbers', () => {
    const p1 = makePuzzle({ id: '2026-11-03', number: 2 });
    const p2 = makePuzzle({ id: '2026-11-04', number: 1 });
    assert.throws(() => validateCatalog([p1, p2]), /ascending/i);
  });

  it('rejects a solution with lowercase characters', () => {
    const bad: PuzzleDefinition = { ...makePuzzle(), solution: 'hello' };
    assert.throws(() => validateCatalog([bad]));
  });

  it('rejects a solution with only spaces', () => {
    const bad: PuzzleDefinition = { ...makePuzzle(), solution: '   ' };
    assert.throws(() => validateCatalog([bad]));
  });

  it('rejects a solution that is too long (> 256)', () => {
    const bad: PuzzleDefinition = { ...makePuzzle(), solution: 'A'.repeat(257) };
    assert.throws(() => validateCatalog([bad]));
  });

  it('rejects a non-permutation alphabet (repeated letter)', () => {
    const bad: PuzzleDefinition = { ...makePuzzle(), alphabet: 'AACDEFGHIJKLMNOPQRSTUVWXYZ' };
    assert.throws(() => validateCatalog([bad]));
  });

  it('rejects a non-permutation alphabet (wrong length)', () => {
    const bad: PuzzleDefinition = { ...makePuzzle(), alphabet: 'BCDEFGHIJKLMNOPQRSTUVWXY' };
    assert.throws(() => validateCatalog([bad]));
  });

  it('rejects a starter with an incorrect mapping', () => {
    // HELLO WORLD with rot-1: H->I, E->F, L->M, O->P, W->X, R->S, D->E
    // Inject a wrong mapping: {I:'Z'} (I should map to H, not Z)
    const bad: PuzzleDefinition = { ...makePuzzle(), starters: { I: 'Z' } };
    assert.throws(() => validateCatalog([bad]));
  });

  it('rejects a starter cipher key not present in ciphertext', () => {
    // Y does not appear in 'HELLO WORLD' enciphered by rot-1
    const bad: PuzzleDefinition = { ...makePuzzle(), starters: { Y: 'X' } };
    assert.throws(() => validateCatalog([bad]));
  });

  it('rejects duplicate plain values in starters', () => {
    // I->H and F->H would be duplicates
    const bad: PuzzleDefinition = { ...makePuzzle(), starters: { I: 'H', F: 'H' } };
    assert.throws(() => validateCatalog([bad]));
  });
});

// ---------------------------------------------------------------------------
// getPublishedPuzzle
// ---------------------------------------------------------------------------

describe('getPublishedPuzzle', () => {
  const now = new Date('2026-11-05T10:00:00.000Z'); // today = 2026-11-05

  it('returns a puzzle for today', () => {
    const p = getPublishedPuzzle('2026-11-05', now);
    assert.equal(p.id, '2026-11-05');
  });

  it('returns an archived (past) puzzle', () => {
    const p = getPublishedPuzzle('2026-11-03', now);
    assert.equal(p.id, '2026-11-03');
  });

  it('throws 404 for a valid future date', () => {
    try {
      getPublishedPuzzle('2026-11-06', now);
      assert.fail('Expected ApiError');
    } catch (e) {
      assert.ok(e instanceof ApiError);
      assert.equal(e.status, 404);
      assert.equal(e.code, 'PUZZLE_NOT_FOUND');
    }
  });

  it('throws 404 for a valid date not in the catalog', () => {
    try {
      getPublishedPuzzle('2020-01-01', now);
      assert.fail('Expected ApiError');
    } catch (e) {
      assert.ok(e instanceof ApiError);
      assert.equal(e.status, 404);
      assert.equal(e.code, 'PUZZLE_NOT_FOUND');
    }
  });

  it('throws 400 INVALID_DATE for malformed date', () => {
    for (const bad of ['not-a-date', '20261103', '2026/11/03', '', '2026-13-01']) {
      try {
        getPublishedPuzzle(bad, now);
        assert.fail(`Expected ApiError for "${bad}"`);
      } catch (e) {
        assert.ok(e instanceof ApiError, `Expected ApiError for "${bad}"`);
        assert.equal(e.status, 400, `Expected 400 for "${bad}"`);
        assert.equal(e.code, 'INVALID_DATE', `Expected INVALID_DATE for "${bad}"`);
      }
    }
  });

  it('throws 400 INVALID_DATE for Feb 30', () => {
    try {
      getPublishedPuzzle('2026-02-30', now);
      assert.fail('Expected ApiError');
    } catch (e) {
      assert.ok(e instanceof ApiError);
      assert.equal(e.status, 400);
      assert.equal(e.code, 'INVALID_DATE');
    }
  });

  it('throws 400 INVALID_DATE for non-leap Feb 29 (2025)', () => {
    try {
      getPublishedPuzzle('2025-02-29', now);
      assert.fail('Expected ApiError');
    } catch (e) {
      assert.ok(e instanceof ApiError);
      assert.equal(e.status, 400);
      assert.equal(e.code, 'INVALID_DATE');
    }
  });
});

// ---------------------------------------------------------------------------
// publicPuzzle – metadata whitelist
// ---------------------------------------------------------------------------

describe('publicPuzzle', () => {
  const puzzle = PUZZLES[0]!;
  const pub = publicPuzzle(puzzle);

  it('includes id', () => { assert.equal(pub.id, puzzle.id); });
  it('includes number', () => { assert.equal(pub.number, puzzle.number); });
  it('includes date equal to id', () => { assert.equal(pub.date, puzzle.id); });
  it('includes clue', () => { assert.equal(pub.clue, puzzle.clue); });
  it('includes starters copy', () => {
    assert.deepEqual(pub.starters, puzzle.starters);
    // must be a copy, not the same reference
    assert.notEqual(pub.starters, puzzle.starters);
  });
  it('includes correct audioUrl', () => {
    assert.equal(pub.audioUrl, '/api/puzzles/' + puzzle.id + '/audio');
  });
  it('includes publishedAt as T00:00:00.000Z', () => {
    assert.equal(pub.publishedAt, puzzle.id + 'T00:00:00.000Z');
  });
  it('does NOT expose solution', () => {
    assert.ok(!('solution' in pub));
  });
  it('does NOT expose alphabet', () => {
    assert.ok(!('alphabet' in pub));
  });
  it('has no extra keys beyond the whitelist', () => {
    const allowed = new Set(['id', 'number', 'date', 'clue', 'starters', 'audioUrl', 'publishedAt']);
    for (const key of Object.keys(pub)) {
      assert.ok(allowed.has(key), `Unexpected key "${key}" in publicPuzzle`);
    }
  });
});

// ---------------------------------------------------------------------------
// ciphertextFor + solutionMappings – correctness checks
// ---------------------------------------------------------------------------

describe('ciphertextFor', () => {
  it('enciphers a simple puzzle correctly (rot-1)', () => {
    const puzzle = makePuzzle();
    // HELLO WORLD with BCDEFGHIJKLMNOPQRSTUVWXYZA:
    // H->I, E->F, L->M, L->M, O->P, space, W->X, O->P, R->S, L->M, D->E
    const cipher = ciphertextFor(puzzle);
    assert.equal(cipher, 'IFMMP XPSME');
  });

  it('preserves spaces as spaces', () => {
    const puzzle = makePuzzle();
    const cipher = ciphertextFor(puzzle);
    assert.equal(cipher[5], ' ');
  });

  it('produces uppercase output only', () => {
    for (const p of PUZZLES) {
      const cipher = ciphertextFor(p);
      assert.match(cipher, /^[A-Z ]+$/, `Cipher for puzzle ${p.id} has non-uppercase/space chars`);
    }
  });
});

describe('solutionMappings', () => {
  it('contains only letters present in the ciphertext', () => {
    const puzzle = makePuzzle();
    const mappings = solutionMappings(puzzle);
    const cipher = ciphertextFor(puzzle);
    for (const key of Object.keys(mappings)) {
      assert.ok(cipher.includes(key), `"${key}" is not in ciphertext`);
    }
  });

  it('all present cipher letters are covered', () => {
    const puzzle = makePuzzle();
    const mappings = solutionMappings(puzzle);
    const cipher = ciphertextFor(puzzle);
    for (const ch of cipher) {
      if (ch !== ' ') {
        assert.ok(ch in mappings, `"${ch}" missing from solutionMappings`);
      }
    }
  });

  it('maps cipher -> correct plain', () => {
    const puzzle = makePuzzle();
    const mappings = solutionMappings(puzzle);
    // I -> H, F -> E, M -> L, P -> O, X -> W, S -> R, E -> D
    assert.equal(mappings['I'], 'H');
    assert.equal(mappings['F'], 'E');
    assert.equal(mappings['M'], 'L');
  });
});

// ---------------------------------------------------------------------------
// Audio codec round-trip for all catalog puzzle ciphertexts
// ---------------------------------------------------------------------------

describe('ciphertextFor – audio codec round-trip', () => {
  for (const puzzle of PUZZLES) {
    it(`puzzle ${puzzle.id} (${puzzle.number}): ciphertext survives encode→decode`, () => {
      const cipher = ciphertextFor(puzzle);
      // The codec requires printable ASCII; cipher is uppercase A-Z and spaces
      // (space is 0x20, A-Z are 0x41-0x5A — all within printable ASCII)
      const wavBytes = encode(cipher);
      const recovered = decode(wavBytes);
      assert.equal(recovered, cipher, `Codec round-trip failed for puzzle ${puzzle.id}`);
    });
  }
});

// ---------------------------------------------------------------------------
// initialProgress
// ---------------------------------------------------------------------------

describe('initialProgress', () => {
  it('sets puzzleId from puzzle.id', () => {
    const prog = initialProgress(makePuzzle());
    assert.equal(prog.puzzleId, '2026-11-03');
  });

  it('starts at revision 0', () => {
    const prog = initialProgress(makePuzzle());
    assert.equal(prog.revision, 0);
  });

  it('seeds mappings from starters', () => {
    const puzzle = makePuzzle();
    const prog = initialProgress(puzzle);
    assert.deepEqual(prog.mappings, puzzle.starters);
    assert.notEqual(prog.mappings, puzzle.starters); // separate copy
  });

  it('seeds lockedMappings from starters', () => {
    const puzzle = makePuzzle();
    const prog = initialProgress(puzzle);
    assert.deepEqual(prog.lockedMappings, puzzle.starters);
    assert.notEqual(prog.lockedMappings, puzzle.starters);
  });

  it('hintUsed is false', () => {
    assert.equal(initialProgress(makePuzzle()).hintUsed, false);
  });

  it('status is in_progress', () => {
    assert.equal(initialProgress(makePuzzle()).status, 'in_progress');
  });

  it('elapsedSeconds is 0', () => {
    assert.equal(initialProgress(makePuzzle()).elapsedSeconds, 0);
  });

  it('updatedAt and solvedAt are null', () => {
    const prog = initialProgress(makePuzzle());
    assert.equal(prog.updatedAt, null);
    assert.equal(prog.solvedAt, null);
  });
});

// ---------------------------------------------------------------------------
// validateRevision
// ---------------------------------------------------------------------------

describe('validateRevision', () => {
  it('accepts 0', () => { assert.equal(validateRevision(0), 0); });
  it('accepts positive integers', () => { assert.equal(validateRevision(42), 42); });
  it('accepts Number.MAX_SAFE_INTEGER', () => {
    assert.equal(validateRevision(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  });

  const invalidCases: [unknown, string][] = [
    [-1, 'negative integer'],
    [1.5, 'float'],
    ['0', 'string'],
    [null, 'null'],
    [undefined, 'undefined'],
    [{}, 'object'],
    [Number.MAX_SAFE_INTEGER + 1, 'unsafe integer'],
    [NaN, 'NaN'],
    [Infinity, 'Infinity'],
  ];
  for (const [val, label] of invalidCases) {
    it(`rejects ${label}`, () => {
      assert.throws(
        () => validateRevision(val),
        (e: unknown) => e instanceof ApiError && e.status === 400 && e.code === 'INVALID_PROGRESS',
      );
    });
  }
});

// ---------------------------------------------------------------------------
// saveProgress
// ---------------------------------------------------------------------------

describe('saveProgress', () => {
  function makeProg(): Progress {
    return initialProgress(makePuzzle());
  }

  it('accepts a valid save with all present letters + starters', () => {
    const puzzle = makePuzzle();
    const prog = makeProg();
    // ciphertext: IFMMP XPSME -> I,F,M,P,X,S,E present
    // starters: I->H, F->E, M->L; add P->O, X->W, S->R, E->D
    const input = {
      revision: 0,
      mappings: { I: 'H', F: 'E', M: 'L', P: 'O', X: 'W', S: 'R', E: 'D' },
      elapsedSeconds: 10,
    };
    const result = saveProgress(puzzle, prog, input);
    assert.equal(result.elapsedSeconds, 10);
    assert.equal(result.mappings['P'], 'O');
  });

  it('normalises lowercase plain values to uppercase', () => {
    const puzzle = makePuzzle();
    const prog = makeProg();
    const input = {
      revision: 0,
      mappings: { I: 'H', F: 'E', M: 'L', P: 'o', X: 'W', S: 'R', E: 'D' },
      elapsedSeconds: 5,
    };
    const result = saveProgress(puzzle, prog, input);
    assert.equal(result.mappings['P'], 'O');
  });

  it('rejects an extra key in body', () => {
    const puzzle = makePuzzle();
    const prog = makeProg();
    const input = { revision: 0, mappings: {}, elapsedSeconds: 0, extra: true };
    assert.throws(
      () => saveProgress(puzzle, prog, input),
      (e: unknown) => e instanceof ApiError && e.status === 400 && e.code === 'INVALID_PROGRESS',
    );
  });

  it('rejects a missing key (no elapsedSeconds)', () => {
    const puzzle = makePuzzle();
    const prog = makeProg();
    const input = { revision: 0, mappings: {} };
    assert.throws(
      () => saveProgress(puzzle, prog, input as object),
      (e: unknown) => e instanceof ApiError && e.status === 400,
    );
  });

  it('rejects unknown cipher key in mappings', () => {
    const puzzle = makePuzzle();
    const prog = makeProg();
    // Z does not appear in 'IFMMP XPSME'
    const input = {
      revision: 0,
      mappings: { I: 'H', F: 'E', M: 'L', P: 'O', X: 'W', S: 'R', E: 'D', Z: 'A' },
      elapsedSeconds: 0,
    };
    assert.throws(
      () => saveProgress(puzzle, prog, input),
      (e: unknown) => e instanceof ApiError && e.status === 400 && e.code === 'INVALID_PROGRESS',
    );
  });

  it('rejects multi-character plain value', () => {
    const puzzle = makePuzzle();
    const prog = makeProg();
    const input = {
      revision: 0,
      mappings: { I: 'HH', F: 'E', M: 'L', P: 'O', X: 'W', S: 'R', E: 'D' },
      elapsedSeconds: 0,
    };
    assert.throws(
      () => saveProgress(puzzle, prog, input),
      (e: unknown) => e instanceof ApiError && e.status === 400 && e.code === 'INVALID_PROGRESS',
    );
  });

  it('rejects duplicate non-empty plain values', () => {
    const puzzle = makePuzzle();
    const prog = makeProg();
    // Both P and X mapped to 'W' — duplicate non-empty plain
    const input = {
      revision: 0,
      mappings: { I: 'H', F: 'E', M: 'L', P: 'W', X: 'W', S: 'R', E: 'D' },
      elapsedSeconds: 0,
    };
    assert.throws(
      () => saveProgress(puzzle, prog, input),
      (e: unknown) => e instanceof ApiError && e.status === 400 && e.code === 'INVALID_PROGRESS',
    );
  });

  it('rejects changing a locked mapping', () => {
    const puzzle = makePuzzle();
    const prog = makeProg();
    // I is locked to H; try to change it to A
    const input = {
      revision: 0,
      mappings: { I: 'A', F: 'E', M: 'L', P: 'O', X: 'W', S: 'R', E: 'D' },
      elapsedSeconds: 0,
    };
    assert.throws(
      () => saveProgress(puzzle, prog, input),
      (e: unknown) => e instanceof ApiError && e.status === 400 && e.code === 'INVALID_PROGRESS',
    );
  });

  it('rejects omitting a locked mapping', () => {
    const puzzle = makePuzzle();
    const prog = makeProg();
    // Omit I (which is locked)
    const input = {
      revision: 0,
      mappings: { F: 'E', M: 'L', P: 'O', X: 'W', S: 'R', E: 'D' },
      elapsedSeconds: 0,
    };
    assert.throws(
      () => saveProgress(puzzle, prog, input),
      (e: unknown) => e instanceof ApiError && e.status === 400 && e.code === 'INVALID_PROGRESS',
    );
  });

  it('rejects elapsed decrease', () => {
    const puzzle = makePuzzle();
    const prog = { ...makeProg(), elapsedSeconds: 100 };
    const input = {
      revision: 0,
      mappings: { I: 'H', F: 'E', M: 'L', P: 'O', X: 'W', S: 'R', E: 'D' },
      elapsedSeconds: 50, // less than 100
    };
    assert.throws(
      () => saveProgress(puzzle, prog, input),
      (e: unknown) => e instanceof ApiError && e.status === 400 && e.code === 'INVALID_PROGRESS',
    );
  });

  it('rejects elapsedSeconds > 604800', () => {
    const puzzle = makePuzzle();
    const prog = makeProg();
    const input = {
      revision: 0,
      mappings: { I: 'H', F: 'E', M: 'L', P: 'O', X: 'W', S: 'R', E: 'D' },
      elapsedSeconds: 604801,
    };
    assert.throws(
      () => saveProgress(puzzle, prog, input),
      (e: unknown) => e instanceof ApiError && e.status === 400 && e.code === 'INVALID_PROGRESS',
    );
  });

  it('rejects non-integer elapsedSeconds', () => {
    const puzzle = makePuzzle();
    const prog = makeProg();
    const input = { revision: 0, mappings: { I: 'H', F: 'E', M: 'L' }, elapsedSeconds: 1.5 };
    assert.throws(
      () => saveProgress(puzzle, prog, input),
      (e: unknown) => e instanceof ApiError && e.status === 400 && e.code === 'INVALID_PROGRESS',
    );
  });

  it('rejects save when puzzle is solved (409)', () => {
    const puzzle = makePuzzle();
    const prog = { ...makeProg(), status: 'solved' as const };
    const input = {
      revision: 0,
      mappings: { I: 'H', F: 'E', M: 'L', P: 'O', X: 'W', S: 'R', E: 'D' },
      elapsedSeconds: 0,
    };
    assert.throws(
      () => saveProgress(puzzle, prog, input),
      (e: unknown) => e instanceof ApiError && e.status === 409 && e.code === 'PUZZLE_SOLVED',
    );
  });

  it('does not mutate current progress', () => {
    const puzzle = makePuzzle();
    const prog = makeProg();
    const frozen = JSON.parse(JSON.stringify(prog));
    const input = {
      revision: 0,
      mappings: { I: 'H', F: 'E', M: 'L', P: 'O', X: 'W', S: 'R', E: 'D' },
      elapsedSeconds: 10,
    };
    saveProgress(puzzle, prog, input);
    assert.deepEqual(prog, frozen);
  });

  it('does not mutate the raw input', () => {
    const puzzle = makePuzzle();
    const prog = makeProg();
    const input = {
      revision: 0,
      mappings: { I: 'H', F: 'E', M: 'L', P: 'O', X: 'W', S: 'R', E: 'D' },
      elapsedSeconds: 10,
    };
    const inputCopy = JSON.parse(JSON.stringify(input));
    saveProgress(puzzle, prog, input);
    assert.deepEqual(input, inputCopy);
  });

  it('preserves server-owned hintUsed on save', () => {
    const puzzle = makePuzzle();
    const prog = { ...makeProg(), hintUsed: true };
    const input = {
      revision: 0,
      mappings: { I: 'H', F: 'E', M: 'L', P: 'O', X: 'W', S: 'R', E: 'D' },
      elapsedSeconds: 0,
    };
    const result = saveProgress(puzzle, prog, input);
    assert.equal(result.hintUsed, true);
  });

  it('accepts empty string as a mapping value (clearing a guess)', () => {
    const puzzle = makePuzzle();
    const prog = makeProg();
    // P left as empty string
    const input = {
      revision: 0,
      mappings: { I: 'H', F: 'E', M: 'L', P: '', X: 'W', S: 'R', E: 'D' },
      elapsedSeconds: 0,
    };
    const result = saveProgress(puzzle, prog, input);
    assert.equal(result.mappings['P'], '');
  });

  it('rejects body that is an array', () => {
    const puzzle = makePuzzle();
    const prog = makeProg();
    assert.throws(
      () => saveProgress(puzzle, prog, []),
      (e: unknown) => e instanceof ApiError && e.status === 400,
    );
  });

  it('rejects non-string value in mappings', () => {
    const puzzle = makePuzzle();
    const prog = makeProg();
    const input = {
      revision: 0,
      mappings: { I: 'H', F: 'E', M: 'L', P: 42, X: 'W', S: 'R', E: 'D' },
      elapsedSeconds: 0,
    };
    assert.throws(
      () => saveProgress(puzzle, prog, input),
      (e: unknown) => e instanceof ApiError && e.status === 400 && e.code === 'INVALID_PROGRESS',
    );
  });
});

// ---------------------------------------------------------------------------
// hintProgress
// ---------------------------------------------------------------------------

describe('hintProgress', () => {
  it('gives the correct plain for the first unresolved cipher letter', () => {
    const puzzle = makePuzzle();
    // starters lock I->H, F->E, M->L.  First unresolved in ciphertext order:
    // IFMMP XPSME  =>  I(locked), F(locked), M(locked), M(locked), P(?), X(?), S(?), E(?)
    // First unresolved is P
    const prog = initialProgress(puzzle);
    const result = hintProgress(puzzle, prog);
    assert.equal(result.mappings['P'], 'O');
    assert.equal(result.lockedMappings['P'], 'O');
    assert.equal(result.hintUsed, true);
  });

  it('clears a conflicting wrong guess when hinting', () => {
    const puzzle = makePuzzle();
    const prog = initialProgress(puzzle);
    // Manually assign P->O to X (wrong), then hint should pick P and clear X's value
    const progWithConflict: Progress = {
      ...prog,
      mappings: { ...prog.mappings, X: 'O' }, // X wrongly guessed as O
    };
    const result = hintProgress(puzzle, progWithConflict);
    // Hint reveals P->O
    assert.equal(result.mappings['P'], 'O');
    // X's wrong guess should be cleared
    assert.equal(result.mappings['X'], '');
  });

  it('throws 409 HINT_USED if hint already taken', () => {
    const puzzle = makePuzzle();
    const prog = { ...initialProgress(puzzle), hintUsed: true };
    assert.throws(
      () => hintProgress(puzzle, prog),
      (e: unknown) => e instanceof ApiError && e.status === 409 && e.code === 'HINT_USED',
    );
  });

  it('throws 409 NO_HINT_AVAILABLE when all mappings are already correct', () => {
    const puzzle = makePuzzle();
    const prog = makeCorrectProgress(puzzle);
    assert.throws(
      () => hintProgress(puzzle, prog),
      (e: unknown) => e instanceof ApiError && e.status === 409 && e.code === 'NO_HINT_AVAILABLE',
    );
  });

  it('throws 409 NO_HINT_AVAILABLE if puzzle is solved', () => {
    const puzzle = makePuzzle();
    const prog = { ...makeCorrectProgress(puzzle), status: 'solved' as const };
    assert.throws(
      () => hintProgress(puzzle, prog),
      (e: unknown) => e instanceof ApiError && e.status === 409,
    );
  });

  it('does not mutate current progress', () => {
    const puzzle = makePuzzle();
    const prog = initialProgress(puzzle);
    const frozen = JSON.parse(JSON.stringify(prog));
    hintProgress(puzzle, prog);
    assert.deepEqual(prog, frozen);
  });

  it('preserves revision, elapsedSeconds, and timestamps', () => {
    const puzzle = makePuzzle();
    const prog: Progress = {
      ...initialProgress(puzzle),
      revision: 5,
      elapsedSeconds: 120,
      updatedAt: '2026-11-03T10:00:00.000Z',
      solvedAt: null,
    };
    const result = hintProgress(puzzle, prog);
    assert.equal(result.revision, 5);
    assert.equal(result.elapsedSeconds, 120);
    assert.equal(result.updatedAt, '2026-11-03T10:00:00.000Z');
    assert.equal(result.solvedAt, null);
  });

  it('only one hint can be used (second call throws HINT_USED)', () => {
    const puzzle = makePuzzle();
    const prog = initialProgress(puzzle);
    const afterHint = hintProgress(puzzle, prog);
    assert.equal(afterHint.hintUsed, true);
    assert.throws(
      () => hintProgress(puzzle, afterHint),
      (e: unknown) => e instanceof ApiError && e.status === 409 && e.code === 'HINT_USED',
    );
  });
});

// ---------------------------------------------------------------------------
// checkProgress
// ---------------------------------------------------------------------------

describe('checkProgress', () => {
  it('returns incomplete when some present letters are empty', () => {
    const puzzle = makePuzzle();
    const prog = initialProgress(puzzle); // only starters filled, rest empty
    const { result } = checkProgress(puzzle, prog);
    assert.equal(result, 'incomplete');
  });

  it('returns incorrect when all present letters filled but some are wrong', () => {
    const puzzle = makePuzzle();
    const correct = solutionMappings(puzzle);
    // Fill all with correct except P which we set wrong
    const mappings = { ...correct, P: 'A' };
    const prog: Progress = { ...initialProgress(puzzle), mappings };
    const { result } = checkProgress(puzzle, prog);
    assert.equal(result, 'incorrect');
  });

  it('returns correct and sets status=solved when all present letters are right', () => {
    const puzzle = makePuzzle();
    const prog = makeCorrectProgress(puzzle);
    const { result, progress } = checkProgress(puzzle, prog);
    assert.equal(result, 'correct');
    assert.equal(progress.status, 'solved');
  });

  it('does not trust client-provided status; re-evaluates always', () => {
    // Manually set status=solved but mappings are incomplete
    const puzzle = makePuzzle();
    const prog = { ...initialProgress(puzzle), status: 'solved' as const };
    const { result } = checkProgress(puzzle, prog);
    // Starters only fill 3 of 7 distinct cipher letters => incomplete
    assert.notEqual(result, 'correct');
  });

  it('does not stamp solvedAt (left to API layer)', () => {
    const puzzle = makePuzzle();
    const prog = makeCorrectProgress(puzzle);
    const { progress } = checkProgress(puzzle, prog);
    assert.equal(progress.solvedAt, null);
  });

  it('does not mutate current progress', () => {
    const puzzle = makePuzzle();
    const prog = makeCorrectProgress(puzzle);
    const frozen = JSON.parse(JSON.stringify(prog));
    checkProgress(puzzle, prog);
    assert.deepEqual(prog, frozen);
  });
});

// ---------------------------------------------------------------------------
// resetProgress
// ---------------------------------------------------------------------------

describe('resetProgress', () => {
  for (const state of ['untouched', 'in progress', 'solved'] as const) it(`rejects a ${state} daily attempt without changing it`, () => {
    const puzzle = makePuzzle();
    const prog: Progress = state === 'untouched' ? initialProgress(puzzle) : {
      ...makeCorrectProgress(puzzle), revision: 7, elapsedSeconds: 300, hintUsed: true,
      status: state === 'solved' ? 'solved' : 'in_progress', updatedAt: '2026-11-03T10:00:00.000Z',
      solvedAt: state === 'solved' ? '2026-11-03T10:05:00.000Z' : null,
    };
    const before = structuredClone(prog), starters = structuredClone(puzzle.starters);
    assert.throws(() => resetProgress(puzzle, prog), error => error instanceof ApiError && error.status === 409 && error.code === 'RESET_NOT_ALLOWED');
    assert.deepEqual(prog, before); assert.deepEqual(puzzle.starters, starters);
  });
});

// ---------------------------------------------------------------------------
// All seed puzzles: validateCatalog integration check
// ---------------------------------------------------------------------------

describe('seed PUZZLES integration', () => {
  it('all scheduled puzzles have distinct alphabets', () => {
    const alphabets = PUZZLES.map((p) => p.alphabet);
    const unique = new Set(alphabets);
    assert.equal(unique.size, PUZZLES.length);
  });

  it('puzzle 1 solution is THE SIGNAL IS COMING FROM INSIDE', () => {
    assert.equal(PUZZLES[0]!.solution, 'THE SIGNAL IS COMING FROM INSIDE');
  });

  it('preserves published puzzle mechanics for existing progress and immutable audio', () => {
    // Mechanics-only SHA-256 captured from the unchanged 3–9 November catalog
    // before the winter editorial revision. Clues may be clarified; published
    // IDs, numbers, solutions, keys and starter locks must not change.
    const originalFingerprints = [
      '909c63db601a0f3000e7055bd293fa3487eef45d774034d747ee238aa4ed4ac4',
      '093f2b483b5eed80c2a5c6d6dab323fbf0cefc0ce2396487bc4f74884ad108e5',
      '201193856d7345682d2d781bb4996991f5a1cbcc11d487126e1dcac5f9bc2042',
      '251ccb8e769e87abbed10cc163867e9a01035f1bc8a5c7643d11753a3334a41a',
      '63c095e6c21286986e5ea0986f04b549876128a0306d247056a6517bde720a89',
      '036566961f0b93cb5819bac613e36f1901dbbabbd654c3b99a4b16c43b1c6207',
      '10327b775ceb34c079df8276a3c5858fb6101d0e1b071736cec2eaba118b5d68',
    ];
    assert.deepEqual(
      PUZZLES.slice(0, 7).map(p => createHash('sha256').update(JSON.stringify({
        id: p.id, number: p.number, solution: p.solution, alphabet: p.alphabet, starters: p.starters,
      })).digest('hex')),
      originalFingerprints,
    );
  });

  it('puzzles from 10 November onward provide three or four correct present starters', () => {
    for (const puzzle of PUZZLES.slice(7)) {
      const cipher = ciphertextFor(puzzle);
      assert.ok(Object.keys(puzzle.starters).length >= 3 && Object.keys(puzzle.starters).length <= 4,
        `${puzzle.id}: expected three or four starter letters`);
      for (const [letter, plain] of Object.entries(puzzle.starters)) {
        assert.ok(cipher.includes(letter), `${puzzle.id}: starter ${letter} is absent`);
        assert.equal(puzzle.alphabet[plain.charCodeAt(0) - 65], letter);
      }
    }
  });

  it('all puzzles have at least 3 starters', () => {
    for (const p of PUZZLES) {
      const count = Object.keys(p.starters).length;
      assert.ok(count >= 3, `Puzzle ${p.id} has only ${count} starters`);
    }
  });

  for (const puzzle of PUZZLES) {
    it(`puzzle ${puzzle.id}: solutionMappings deciphers back to solution`, () => {
      const mappings = solutionMappings(puzzle);
      const cipher = ciphertextFor(puzzle);
      let decoded = '';
      for (const ch of cipher) {
        if (ch === ' ') { decoded += ' '; continue; }
        assert.ok(ch in mappings, `Cipher char "${ch}" missing from solutionMappings`);
        decoded += mappings[ch];
      }
      assert.equal(decoded, puzzle.solution, `Round-trip failed for puzzle ${puzzle.id}`);
    });
  }
});


// Integration Assistant review regressions: complete snapshots, server-owned revisions, strict
// unknown-input handling and canonical UTC dates outside Date.UTC's 1900 shortcut.
describe('Integration Assistant backend contract review', () => {
  it('rejects out-of-order dates even when puzzle numbers ascend', () => {
    const later = makePuzzle({ id: '2026-11-04', number: 1 });
    const earlier = makePuzzle({ id: '2026-11-03', number: 2 });
    assert.throws(() => validateCatalog([later, earlier]), /dates.*ascending/i);
  });

  it('uses identical public not-found errors for missing and future puzzles', () => {
    const now = new Date('2026-11-03T12:00:00.000Z');
    for (const id of ['2026-11-04', '2026-12-01', '2020-01-01']) {
      assert.throws(
        () => getPublishedPuzzle(id, now),
        (error: unknown) => error instanceof ApiError && error.status === 404 &&
          error.code === 'PUZZLE_NOT_FOUND' && error.message === 'Puzzle not found.'
      );
    }
  });

  function inputFor(puzzle: PuzzleDefinition, current: Progress) {
    return {
      revision: current.revision,
      mappings: Object.fromEntries(
        Object.keys(solutionMappings(puzzle)).map(cipher => [cipher, current.mappings[cipher] ?? ''])
      ),
      elapsedSeconds: current.elapsedSeconds,
    };
  }

  function invalidProgress(error: unknown): boolean {
    return error instanceof ApiError && error.status === 400 && error.code === 'INVALID_PROGRESS';
  }

  it('rejects a save missing an unlocked present symbol', () => {
    const puzzle = makePuzzle();
    const current = initialProgress(puzzle);
    const input = inputFor(puzzle, current);
    delete input.mappings['P'];
    assert.throws(() => saveProgress(puzzle, current, input), invalidProgress);
  });

  it('accepts a full snapshot with empty unsolved letters', () => {
    const puzzle = makePuzzle();
    const current = initialProgress(puzzle);
    const input = inputFor(puzzle, current);
    const saved = saveProgress(puzzle, current, input);
    assert.deepEqual(Object.keys(saved.mappings), Object.keys(solutionMappings(puzzle)));
    assert.equal(saved.mappings['P'], '');
    assert.equal(saved.status, 'in_progress');
  });

  it('validates but does not copy the client revision into server state', () => {
    const puzzle = makePuzzle();
    const current = { ...initialProgress(puzzle), revision: 7 };
    const input = inputFor(puzzle, current);
    input.revision = 99; // API/store compares this separately.
    assert.equal(saveProgress(puzzle, current, input).revision, 7);
  });

  it('rejects inherited request fields rather than accepting a non-plain body', () => {
    const puzzle = makePuzzle();
    const current = initialProgress(puzzle);
    const inherited = Object.create(inputFor(puzzle, current));
    assert.throws(() => saveProgress(puzzle, current, inherited), invalidProgress);
  });

  it('rejects inherited mapping values rather than treating them as a snapshot', () => {
    const puzzle = makePuzzle();
    const current = initialProgress(puzzle);
    const input = inputFor(puzzle, current);
    input.mappings = Object.create(input.mappings);
    assert.throws(() => saveProgress(puzzle, current, input), invalidProgress);
  });

  it('rejects non-JSON revision values with ApiError, not stringify errors', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const value of [1n, circular]) {
      assert.throws(() => validateRevision(value), invalidProgress);
    }
  });

  it('rejects a non-JSON timer value with ApiError', () => {
    const puzzle = makePuzzle();
    const current = initialProgress(puzzle);
    assert.throws(
      () => saveProgress(puzzle, current, { ...inputFor(puzzle, current), elapsedSeconds: 1n }),
      invalidProgress
    );
  });

  it('recognises real canonical early-year dates without the 1900 shortcut', () => {
    const puzzle = makePuzzle({ id: '0099-11-03' });
    assert.doesNotThrow(() => validateCatalog([puzzle]));
    assert.equal(getPublishedPuzzle(puzzle.id, new Date('0100-01-01T00:00:00.000Z'), [puzzle]), puzzle);
  });

  it('resets an early-year clock to the next UTC midnight', () => {
    assert.equal(
      nextResetAt(new Date('0099-12-31T23:59:59.999Z')),
      '0100-01-01T00:00:00.000Z'
    );
  });

  it('uses UTC date boundaries even when a UK daylight-saving offset differs', () => {
    const now = new Date('2026-03-29T00:15:00+01:00');
    assert.equal(utcDate(now), '2026-03-28');
    assert.equal(nextResetAt(now), '2026-03-29T00:00:00.000Z');
  });
});
