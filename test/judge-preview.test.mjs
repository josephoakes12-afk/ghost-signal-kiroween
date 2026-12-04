import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPreviewServer } from '../web/src/server.mjs';
import { createJudgePreview } from '../scripts/judge-preview.mjs';
import { PUZZLES, ciphertextFor } from '../dist/src/backend/catalog.js';
import { decode } from '../dist/src/audio/index.js';

test('the judge edition contains ten released samples and serves each real transmission', async () => {
  const dates = Array.from({ length: 10 }, (_, index) => '2026-11-' + String(index + 3).padStart(2, '0'));
  assert.deepEqual(PUZZLES.map(puzzle => puzzle.id), dates);
  let day = dates[0];
  const server = createPreviewServer({ database: ':memory:', clock: () => new Date(day + 'T12:00:00Z') });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const legacy = await fetch(origin + '/?puzzle=' + day, { redirect: 'manual' });
    assert.equal(legacy.status, 308);
    assert.equal(legacy.headers.get('location'), '/transmission/' + day);
    for (const puzzle of PUZZLES) {
      day = puzzle.id;
      const metadata = await fetch(origin + '/api/puzzles/today');
      assert.equal(metadata.status, 200);
      const { puzzle: published } = await metadata.json();
      assert.equal(published.id, puzzle.id);
      assert.equal('solution' in published || 'alphabet' in published, false);
      const audio = await fetch(origin + published.audioUrl);
      assert.equal(audio.status, 200);
      assert.equal(decode(new Uint8Array(await audio.arrayBuffer())), ciphertextFor(puzzle));
    }
  } finally {
    server.close();
    server.closeIdleConnections();
    await once(server, 'close');
  }
});

test('a fresh guest sees the two local demo finishes on transmission 006, including after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ghost-signal-judges-'));
  const database = join(directory, 'preview.sqlite');
  try {
    for (const day of ['2026-11-07', '2026-11-08', '2026-11-09']) {
      const server = await createJudgePreview(day, database);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const origin = 'http://127.0.0.1:' + server.address().port;
        const otherBoard = await fetch(origin + '/api/leaderboard/2026-11-07');
        assert.equal(otherBoard.status, 200);
        assert.equal((await otherBoard.json()).totalEntries, 0);
        const response = await fetch(origin + '/api/leaderboard/2026-11-08');
        if (day === '2026-11-07') {
          assert.equal(response.status, 404);
          continue;
        }
        assert.equal(response.status, 200);
        const board = await response.json();
        assert.equal(board.totalEntries, 2);
        assert.equal(board.yourEntry, null);
        assert.deepEqual(board.entries.map(row => [
          row.rank, row.displayName, row.elapsedSeconds, row.mistakes, row.isYou, Boolean(row.imported),
        ]), [
          [1, 'Demo River Echo', 19, 0, false, false],
          [2, 'Demo Ash Lantern', 42, 0, false, false],
        ]);
      } finally {
        server.close();
        server.closeIdleConnections();
        await once(server, 'close');
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
