#!/usr/bin/env node
// Local daily preview: static web/dist and the genuine API on one loopback origin.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { createReadStream, realpathSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENTRY_PATH = fileURLToPath(import.meta.url);
const WEB = resolve(dirname(ENTRY_PATH), '..');
const ROOT = resolve(WEB, '..');
const DIST = resolve(WEB, 'dist');
const HOST = '127.0.0.1';
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wav': 'audio/wav',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function staysInside(parent, target) {
  const rel = relative(parent, target);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

function fail(res, status, message) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(message);
}

// Export an unbound server so bounded verification need not leave a helper running.
// Optional database/clock overrides keep bounded QA isolated from personal saves.
// Direct execution always binds 127.0.0.1, with GHOST_SIGNAL_WEB_PORT or 4173.
export function createPreviewServer(options = {}) {
  const root = realpathSync(DIST);
  if (!staysInside(realpathSync(WEB), root)) {
    throw new Error('Preview output must stay inside the web workspace.');
  }
  // Auth is an explicit QA override, never a hosted key loaded from env files.
  if (options.auth) {
    const provider = new URL(options.auth.supabaseUrl);
    if (provider.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(provider.hostname)
      || provider.origin !== options.auth.supabaseUrl || provider.username || provider.password) {
      throw new Error('Preview authentication must use an explicit loopback provider.');
    }
  }

  let backend;
  let store;
  let communityDatabase;
  function closeStores() {
    communityDatabase?.close();
    store?.close();
  }
  // Start local initialization when the preview is created, rather than
  // migrating tables in an API request. Both adapters share the raw connection,
  // including ':memory:' previews, and no hosted/environment-file DB is loaded.
  const initialization = (async () => {
    const [{ createBackendHandler, json }, { ProgressStore }, { SQLiteCommunityDatabase }, { CommunityStore }, { createCommunityRuntime }, { createSupabaseAuth }, { ApiError }] = await Promise.all([
      import('../../dist/src/backend/server.js'),
      import('../../dist/src/backend/store.js'),
      import('../../dist/src/backend/community-database.js'),
      import('../../dist/src/backend/community-store.js'),
      import('../../dist/src/backend/community-http.js'),
      import('../../dist/src/backend/supabase-auth.js'),
      import('../../dist/src/backend/types.js'),
    ]);
    const database = options.database ?? process.env.GHOST_SIGNAL_DB ?? 'data/frontend-preview.sqlite';
    store = new ProgressStore(database === ':memory:' ? database : resolve(ROOT, database));
    communityDatabase = new SQLiteCommunityDatabase(store.getSqliteConnection());
    const community = new CommunityStore(communityDatabase);
    await community.migrate();
    // The local binding is stable across restarts. Real auth uses its explicitly
    // supplied cookie secret; disabled previews use only a local path-derived key.
    const playerBindingSecret = createHash('sha256').update('ghost-signal-local-player-binding:')
      .update(options.auth?.cookieSecret ?? (database === ':memory:' ? ':memory:' : resolve(ROOT, database))).digest('hex');
    return { createBackendHandler, createCommunityRuntime, createSupabaseAuth, community, playerBindingSecret, json, ApiError };
  })();
  // A failed startup is reported as the existing sanitized API error. Observe
  // the rejection even if a preview only requests static assets.
  void initialization.catch(closeStores);
  const previews = import('../../dist/src/sharing/preview-http.js');
  const discovery = import('../../dist/src/sharing/discovery-http.js');
  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    const rawPath = (req.url ?? '/').split(/[?#]/, 1)[0];
    if (/^\/(?:api(?:\/.*)?|auth(?:\/.*)?|practice\.html|delete-account\.html)$/.test(rawPath)) {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    }
    if (['/', '/index.html', '/robots.txt', '/sitemap.xml', '/archive', '/archive/waves.json', '/how-to-play', '/about'].includes(rawPath)) {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      const { createDiscoveryHandler } = await discovery;
      await createDiscoveryHandler({
        directory: resolve(ROOT, 'build/discovery'), hosts: [`127.0.0.1:${port}`, `localhost:${port}`], localNavigation: true,
        ...(options.clock ? { clock: options.clock } : {}),
      })(req, res);
      return;
    }
    if (rawPath.startsWith('/transmission/') || rawPath.startsWith('/preview/')
      || rawPath === '/api/share-page' || rawPath === '/api/share-image') {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      const { createPreviewHandler } = await previews;
      await createPreviewHandler(rawPath.startsWith('/transmission/') || rawPath === '/api/share-page' ? 'page' : 'image', {
        directory: resolve(ROOT, 'build/share'), hosts: [`127.0.0.1:${port}`, `localhost:${port}`],
        ...(options.clock ? { clock: options.clock } : {}),
      })(req, res);
      return;
    }
    if (rawPath === '/api' || rawPath.startsWith('/api/')) {
      try {
        // Resolve trust from the actual listening socket, never a request Host.
        // Shared initialization prevents concurrent requests opening stores.
        backend ??= (async () => {
          const { createBackendHandler, createCommunityRuntime, createSupabaseAuth, community, playerBindingSecret, json, ApiError } = await initialization;
          const address = server.address();
          if (!address || typeof address === 'string') throw new Error('Preview server is not listening.');
          const origin = 'http://' + HOST + ':' + address.port;
          const auth = options.auth ? createSupabaseAuth({ ...options.auth, origins: [origin], secureCookies: false }) : null;
          const runtime = createCommunityRuntime({
            sessions: store, community, secureCookies: false, playerBindingSecret,
            getAccount: auth?.getAccount, accountConfiguration: { enabled: Boolean(auth) },
          });
          return createBackendHandler({
            store: runtime.repository,
            resolveProgressOwner: runtime.resolveProgressOwner,
            progressOwnerBinding: runtime.progressOwnerBinding,
            extension: async (req, res, context) => {
              // Run for every backend request, not only auth paths: lazy account
              // verification/refresh needs its native response registered first.
              if (auth && await auth.extension(req, res, context)) return true;
              if (!auth && context.path === '/api/auth/session') {
                if (req.method !== 'GET') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
                json(res, 200, { account: { signedIn: false, email: null, recovery: false } }); return true;
              }
              if (!auth && context.path.startsWith('/api/auth/')) throw new ApiError(409, 'ACCOUNT_UNAVAILABLE', 'Accounts are not enabled on this station.');
              return runtime.extension(req, res, context);
            },
            origins: [origin],
            secureCookies: false,
            ...(options.clock ? { clock: options.clock } : {}),
          });
        })();
        const handler = await backend;
        await handler(req, res);
      } catch {
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: 'The local API is temporarily unavailable.' } }));
        } else if (!res.writableEnded) res.destroy();
      }
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      req.resume();
      res.setHeader('Allow', 'GET, HEAD');
      fail(res, 405, 'Method not allowed');
      return;
    }

    let pathname;
    try {
      pathname = decodeURIComponent(rawPath);
    } catch {
      fail(res, 400, 'Invalid URL encoding');
      return;
    }
    if (!pathname.startsWith('/') || /[\\\0:]/.test(pathname) || pathname.split('/').includes('..')) {
      fail(res, 403, 'Forbidden');
      return;
    }

    const candidate = resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!staysInside(root, candidate)) {
      fail(res, 403, 'Forbidden');
      return;
    }

    try {
      const filePath = await realpath(candidate);
      // Recheck the real target, preventing an asset symlink from exposing
      // files outside the build output.
      if (!staysInside(root, filePath)) {
        fail(res, 403, 'Forbidden');
        return;
      }
      const info = await stat(filePath);
      if (!info.isFile()) {
        fail(res, 404, 'Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream',
        'Content-Length': info.size,
        'Cache-Control': /^\/assets\/immutable\/[a-z0-9-]+\.[a-f0-9]{64}\.(?:js|css|woff2)$/.test(pathname)
          ? 'public, max-age=31536000, immutable' : 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = createReadStream(filePath);
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    } catch (error) {
      fail(res, error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 404 : 500, 'Not found');
    }
  });
  server.once('close', () => { void initialization.then(closeStores, closeStores); });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === ENTRY_PATH) {
  const port = Number(process.env.GHOST_SIGNAL_WEB_PORT ?? '4173');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('GHOST_SIGNAL_WEB_PORT must be 1-65535.');
  }
  const server = createPreviewServer();
  server.on('error', () => {
    process.stderr.write('Preview could not start. Check the web port and local database access.\n');
    process.exitCode = 1;
  });
  server.listen(port, HOST, () => {
    console.log('Ghost Signal daily preview: http://' + HOST + ':' + port + '/');
  });
  function shutdown() {
    server.close();
    server.closeIdleConnections();
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
