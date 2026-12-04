// Integration Assistant CLI acceptance checks for the Kiro-authored offline authoring report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PUZZLES } from '../src/backend/catalog.js';

const script = fileURLToPath(new URL('../scripts/review-puzzles.js', import.meta.url));
function run(args: string[] = []) { return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' }); }

test('offline authoring report checks the complete schedule without revealing answer fields by default', () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.summary.checkedPuzzles, PUZZLES.length);
  assert.equal(report.summary.allCodecRoundTripsPass, true);
  assert.deepEqual(report.rows.map((row: {date: string}) => row.date), PUZZLES.map(p => p.id));
  for (const row of report.rows) {
    for (const field of ['solution', 'clue', 'alphabet', 'ciphertext', 'maskedStartingView']) assert.equal(field in row, false);
    assert.equal(row.codecRoundTrip, true);
    assert.ok(row.actualWavDurationSeconds > 0);
  }
  assert.match(report.summary.note, /not human playtesting/);
});

test('explicit solutions mode provides the corresponding clues and a genuinely masked starting board', () => {
  const result = run(['--solutions']);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  for (const [index, row] of report.rows.entries()) {
    const puzzle = PUZZLES[index]!;
    assert.equal(row.solution, puzzle.solution);
    assert.equal(row.clue, puzzle.clue);
    assert.equal(row.maskedStartingView.length, puzzle.solution.length);
    assert.ok(row.maskedStartingView.includes('_'));
    assert.notEqual(row.maskedStartingView, puzzle.solution);
  }
});

test('mistyped or repeated authoring flags fail with no partial puzzle output', () => {
  for (const args of [['--solution'], ['--solutions', '--solutions'], ['--help', '--unknown']]) {
    const result = run(args);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Usage:/);
  }
});
