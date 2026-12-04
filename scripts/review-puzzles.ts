/**
 * Ghost Signal — puzzle review authoring tool
 * Kiro CLI V2, 9 November 2026.
 * Integration Assistant review made failure output atomic and kept validation diagnostics generic.
 * No claim that tests ran or content fairness is proven.
 *
 * Usage:
 *   node dist/scripts/review-puzzles.js
 *   node dist/scripts/review-puzzles.js --solutions
 *   node dist/scripts/review-puzzles.js --help
 *
 * Default output is JSON with mechanics-only rows (no answers).
 * --solutions adds solution, clue and maskedStartingView fields for private
 * editorial review.
 */

import { PUZZLES, validateCatalog, ciphertextFor } from '../src/backend/catalog.js';
import { encode, decode } from '../src/audio/index.js';
import { parseWav } from '../src/audio/wav.js';
import { SAMPLE_RATE } from '../src/audio/constants.js';

// ---------------------------------------------------------------------------
// Argument validation
// ---------------------------------------------------------------------------

const KNOWN_FLAGS = new Set(['--solutions', '--help']);

function parseArgs(argv: string[]): { showSolutions: boolean; showHelp: boolean } {
  const seen = new Set<string>();
  let showSolutions = false;
  let showHelp = false;

  for (const arg of argv) {
    if (!KNOWN_FLAGS.has(arg)) {
      process.stderr.write(
        `Usage: node dist/scripts/review-puzzles.js [--solutions] [--help]\n` +
        `Unknown argument supplied.\n`
      );
      process.exitCode = 1;
      process.exit(1);
    }
    if (seen.has(arg)) {
      process.stderr.write(
        `Usage: node dist/scripts/review-puzzles.js [--solutions] [--help]\n` +
        `Duplicate flag supplied.\n`
      );
      process.exitCode = 1;
      process.exit(1);
    }
    seen.add(arg);
    if (arg === '--solutions') showSolutions = true;
    if (arg === '--help') showHelp = true;
  }

  return { showSolutions, showHelp };
}

// ---------------------------------------------------------------------------
// Mechanics helpers
// ---------------------------------------------------------------------------

/** Count words in a solution (space-delimited). */
function wordCount(solution: string): number {
  return solution.trim().split(' ').filter((w) => w.length > 0).length;
}

/** Longest word in the solution by character count. */
function longestWord(solution: string): number {
  return solution
    .trim()
    .split(' ')
    .filter((w) => w.length > 0)
    .reduce((max, w) => Math.max(max, w.length), 0);
}

/** Count distinct A-Z letters in a solution (spaces excluded). */
function distinctPlainLetters(solution: string): number {
  const seen = new Set<string>();
  for (const ch of solution) {
    if (ch >= 'A' && ch <= 'Z') seen.add(ch);
  }
  return seen.size;
}

/**
 * Sorted array of plain letters revealed by the starters.
 * starters is a Record<cipherLetter, plainLetter>.
 */
function starterPlainLetters(starters: Record<string, string>): string[] {
  const plains = Object.values(starters)
    .filter((p) => p >= 'A' && p <= 'Z');
  return [...new Set(plains)].sort();
}

/**
 * Percentage of non-space letter cells in the ciphertext that are revealed by
 * the starters (including repeated occurrences).
 * Rounded to one decimal place.
 */
function knownCellPercent(ciphertext: string, starters: Record<string, string>): number {
  let totalCells = 0;
  let knownCells = 0;
  for (const ch of ciphertext) {
    if (ch === ' ') continue;
    totalCells++;
    if (ch in starters) knownCells++;
  }
  if (totalCells === 0) return 0;
  return Math.round((knownCells / totalCells) * 1000) / 10;
}

/**
 * Count distinct cipher letters that are NOT revealed by the starters and
 * appear in the ciphertext (excluding spaces).
 */
function unresolvedDistinctLetters(ciphertext: string, starters: Record<string, string>): number {
  const unresolved = new Set<string>();
  for (const ch of ciphertext) {
    if (ch === ' ') continue;
    if (!(ch in starters)) unresolved.add(ch);
  }
  return unresolved.size;
}

/**
 * Build the masked starting view of the solution.
 * Spaces are preserved as spaces.
 * Where the ciphertext letter is a starter key, the plain letter is shown.
 * Otherwise, an underscore is shown.
 */
function maskedStartingView(
  solution: string,
  ciphertext: string,
  starters: Record<string, string>,
): string {
  let out = '';
  for (let i = 0; i < ciphertext.length; i++) {
    const c = ciphertext[i]!;
    if (c === ' ') {
      out += ' ';
    } else if (c in starters) {
      out += solution[i]!;
    } else {
      out += '_';
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main(): void {
  // Parse and validate arguments (all args after the two Node built-ins)
  const userArgs = process.argv.slice(2);
  const { showSolutions, showHelp } = parseArgs(userArgs);

  if (showHelp) {
    process.stdout.write(
      'Usage: node dist/scripts/review-puzzles.js [--solutions] [--help]\n' +
      '\n' +
      'Offline authoring report over the Ghost Signal source catalog.\n' +
      'Default output: JSON with mechanics-only rows (no answers or ciphertext).\n' +
      '--solutions: adds solution, clue and maskedStartingView to each row.\n' +
      '             Intended for private editorial review only.\n' +
      '--help:      print this message and exit.\n'
    );
    process.exit(0);
  }

  // Validate catalog
  try {
    validateCatalog(PUZZLES);
  } catch {
    // Validator messages can contain authoring content. The default report
    // deliberately exposes mechanics only, including on failure.
    process.stderr.write('Catalog validation failed; no report was produced.\n');
    process.exitCode = 1;
    return;
  }

  // Per-puzzle mechanical checks
  type MechanicsRow = {
    date: string;
    number: number;
    wordCount: number;
    longestWord: number;
    distinctPlainLetters: number;
    starterPlainLetters: string[];
    knownCellPercent: number;
    unresolvedDistinctLetters: number;
    actualWavDurationSeconds: number;
    codecRoundTrip: boolean;
    // Optional editorial fields (only present on --solutions)
    solution?: string;
    clue?: string;
    maskedStartingView?: string;
  };

  const rows: MechanicsRow[] = [];
  let anyFailure = false;

  for (const puzzle of PUZZLES) {
    const puzzleLabel = `puzzle ${puzzle.number} (${puzzle.id})`;

    // Compute ciphertext
    let ciphertext: string;
    try {
      ciphertext = ciphertextFor(puzzle);
    } catch (err: unknown) {
      process.stderr.write(
        `Mechanical failure for ${puzzleLabel}: could not compute ciphertext.\n`
      );
      anyFailure = true;
      continue;
    }

    // Encode ciphertext to WAV
    let wavBytes: Uint8Array;
    try {
      wavBytes = encode(ciphertext);
    } catch (err: unknown) {
      process.stderr.write(
        `Mechanical failure for ${puzzleLabel}: encode failed.\n`
      );
      anyFailure = true;
      continue;
    }

    // Decode WAV and check round-trip
    let recovered: string;
    let codecRoundTrip: boolean;
    try {
      recovered = decode(wavBytes);
      codecRoundTrip = recovered === ciphertext;
      if (!codecRoundTrip) {
        process.stderr.write(
          `Mechanical failure for ${puzzleLabel}: round-trip mismatch.\n`
        );
        anyFailure = true;
      }
    } catch (err: unknown) {
      process.stderr.write(
        `Mechanical failure for ${puzzleLabel}: decode failed.\n`
      );
      anyFailure = true;
      // Still record the row with codecRoundTrip=false
      codecRoundTrip = false;
    }

    // WAV duration from actual PCM sample count
    let actualWavDurationSeconds: number;
    try {
      const { dataSamples } = parseWav(wavBytes);
      // Round to 2 decimal places
      actualWavDurationSeconds = Math.round((dataSamples / SAMPLE_RATE) * 100) / 100;
    } catch (err: unknown) {
      process.stderr.write(
        `Mechanical failure for ${puzzleLabel}: parseWav failed.\n`
      );
      anyFailure = true;
      actualWavDurationSeconds = 0;
    }

    const row: MechanicsRow = {
      date: puzzle.id,
      number: puzzle.number,
      wordCount: wordCount(puzzle.solution),
      longestWord: longestWord(puzzle.solution),
      distinctPlainLetters: distinctPlainLetters(puzzle.solution),
      starterPlainLetters: starterPlainLetters(puzzle.starters),
      knownCellPercent: knownCellPercent(ciphertext, puzzle.starters),
      unresolvedDistinctLetters: unresolvedDistinctLetters(ciphertext, puzzle.starters),
      actualWavDurationSeconds,
      codecRoundTrip,
    };

    if (showSolutions) {
      row.solution = puzzle.solution;
      row.clue = puzzle.clue;
      row.maskedStartingView = maskedStartingView(puzzle.solution, ciphertext, puzzle.starters);
    }

    rows.push(row);
  }

  if (anyFailure) {
    process.stderr.write('Mechanical checks failed; no report was produced.\n');
    process.exitCode = 1;
    return;
  }

  const allRoundTrips = rows.every((r) => r.codecRoundTrip);

  const output = {
    rows,
    summary: {
      checkedPuzzles: rows.length,
      allCodecRoundTripsPass: allRoundTrips,
      note: 'Automated checks only; not human playtesting or a uniqueness proof.',
    },
  };

  process.stdout.write(JSON.stringify(output, null, 2) + '\n');

}

main();
