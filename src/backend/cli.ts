#!/usr/bin/env node
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { ProgressStore } from './store.js';
import { createBackendServer, json } from './server.js';
import { SQLiteCommunityDatabase } from './community-database.js';
import { CommunityStore } from './community-store.js';
import { createCommunityRuntime } from './community-http.js';
import { ApiError } from './types.js';

const port = Number(process.env.GHOST_SIGNAL_API_PORT ?? '4174');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('GHOST_SIGNAL_API_PORT must be 1-65535.');
const database = resolve(process.env.GHOST_SIGNAL_DB ?? 'data/ghost-signal.sqlite');
const store = new ProgressStore(database);
const communityDatabase = new SQLiteCommunityDatabase(store.getSqliteConnection());
const community = new CommunityStore(communityDatabase);
function closeStores(): void {
  communityDatabase.close();
  store.close();
}
try {
  // Local startup owns its schema initialization; hosted startup never does.
  await community.migrate();
} catch {
  closeStores();
  throw new Error('Local player storage could not initialize.');
}
const runtime = createCommunityRuntime({
  sessions: store, community, secureCookies: false,
  accountConfiguration: { enabled: false },
  playerBindingSecret: createHash('sha256').update('ghost-signal-local-player-binding:').update(database).digest('hex'),
});
const server = createBackendServer({
  store: runtime.repository,
  resolveProgressOwner: runtime.resolveProgressOwner,
  progressOwnerBinding: runtime.progressOwnerBinding,
  extension: async (req, res, context) => {
    if (context.path === '/api/auth/session') {
      if (req.method !== 'GET') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
      json(res, 200, { account: { signedIn: false, email: null, recovery: false } }); return true;
    }
    if (context.path.startsWith('/api/auth/')) throw new ApiError(409, 'ACCOUNT_UNAVAILABLE', 'Accounts are not enabled on this station.');
    return runtime.extension(req, res, context);
  },
});
server.once('close', closeStores);
server.once('error', () => {
  process.stderr.write('Backend could not start. Check the API port and database access.\n');
  closeStores();
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`Ghost Signal API: http://127.0.0.1:${port}/api/health\n`);
});
function shutdown(): void {
  server.close();
  server.closeIdleConnections();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
