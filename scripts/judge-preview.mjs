import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPreviewServer } from '../web/src/server.mjs';
import { PUZZLES, solutionMappings } from '../dist/src/backend/catalog.js';
import { SQLiteCommunityDatabase } from '../dist/src/backend/community-database.js';
import { CommunityStore } from '../dist/src/backend/community-store.js';
import { activityProgress, guessProgress, initialProgress } from '../dist/src/backend/progress.js';

const demoDay = '2026-11-08';
const judgeDatabase = fileURLToPath(new URL('../data/judge-preview.sqlite', import.meta.url));
const demoPlayers = [
  { name: 'Demo Ash Lantern', seconds: 42 },
  { name: 'Demo River Echo', seconds: 19 },
];

async function addDemoSolve(store, puzzle, { name, seconds }) {
  const start = new Date(demoDay + 'T11:59:00Z');
  const key = name.toLowerCase().replaceAll(' ', '-');
  const player = await store.attachAccount('judge-session-' + key, 'judge-account-' + key, start);
  if (player.displayName !== name) await store.setName(player.id, name, start);
  if (await store.getProgress(player.id, puzzle.id)) return;

  const attempt = activityProgress(puzzle, initialProgress(puzzle), {
    revision: 0, state: 'resume', operationId: 'judge-resume', leaseId: 'judge-lease',
  }, start);
  const guesses = Object.entries(solutionMappings(puzzle)).filter(([cipher]) => !Object.hasOwn(puzzle.starters, cipher));
  const finish = new Date(start.getTime() + seconds * 1000);
  try {
    // Commit a complete local fixture only after the game has validated every guess and its clock.
    await store.mutateProgress(player.id, puzzle.id, 0, attempt, finish, progress => {
      for (const [index, [cipher, value]] of guesses.entries()) {
        const elapsed = Math.round((index + 1) * seconds * 1000 / guesses.length);
        progress = guessProgress(puzzle, progress, {
          revision: progress.revision, operationId: 'judge-guess-' + cipher,
          cipher, value, elapsedSeconds: Math.floor(elapsed / 1000),
        }, new Date(start.getTime() + elapsed));
      }
      if (progress.status !== 'solved' || progress.elapsedSeconds !== seconds) throw new Error('Judge sample solve failed.');
      return progress;
    });
  } catch (error) {
    // Another local preview can finish seeding the same unique account and puzzle first.
    if (error.code !== 'REVISION_CONFLICT' || !(await store.getProgress(player.id, puzzle.id))) throw error;
  }
}

export async function createJudgePreview(day = demoDay, database = judgeDatabase) {
  if (!PUZZLES.some(puzzle => puzzle.id === day)) {
    throw new Error('Choose one of the sample dates from 2026-11-03 to 2026-11-12.');
  }
  if (day >= demoDay) {
    const connection = new SQLiteCommunityDatabase(database);
    try {
      const store = new CommunityStore(connection);
      await store.migrate();
      const puzzle = PUZZLES.find(entry => entry.id === demoDay);
      for (const player of demoPlayers) await addDemoSolve(store, puzzle, player);
    } finally {
      connection.close();
    }
  }
  const started = Date.now();
  const noon = Date.parse(day + 'T12:00:00Z');
  return createPreviewServer({ database, clock: () => new Date(noon + Date.now() - started) });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const day = process.argv[2] ?? demoDay;
  if (process.argv.length > 3) throw new Error('Pass at most one sample date.');
  const port = Number(process.env.GHOST_SIGNAL_WEB_PORT ?? 4173);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid preview port.');
  const server = await createJudgePreview(day);
  server.listen(port, '127.0.0.1', () => {
    const origin = 'http://127.0.0.1:' + port;
    console.log('Ghost Signal · ' + day + ' · ' + origin + '/');
    if (day >= demoDay) console.log('Two local demo players · ' + origin + '/transmission/' + demoDay + '#leaderboard');
  });
  function stop() {
    server.close();
    server.closeIdleConnections();
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
