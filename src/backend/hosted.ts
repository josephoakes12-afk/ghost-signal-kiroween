import type { IncomingMessage } from 'node:http';
import { NeonProgressStore } from './neon-store.js';
import { NeonCommunityDatabase } from './community-database.js';
import { CommunityStore } from './community-store.js';
import { createCommunityRuntime } from './community-http.js';
import { createBackendHandler } from './server.js';
import { json } from './server.js';
import { PostgresDatabase, PostgresCommunityDatabase } from './postgres-database.js';
import { PostgresProgressStore } from './postgres-store.js';
import { createSupabaseAuth } from './supabase-auth.js';
import { sourceFenceFrozen } from './source-write-fence.js';
import { ApiError } from './types.js';
import { PostgresAccountControls } from './account-controls.js';
import { createHostedNativeHandler, hostedNativeConfiguration, hostedNativeMaintenanceEnabled, withHostedNativeMaintenance, withHostedNativeTransport } from './hosted-native.js';
import { cleanupNativeDeletionReceipts } from './native-deletion-receipts.js';
import { PUZZLES } from './catalog.js';
import {hostedProviderConfiguration,createHostedProviderComposition,withHostedProviderMaintenance,withHostedProviderCanonicalAuth,withHostedAppleIngress} from './hosted-provider.js';

function required(name: string): string {
  const value = process.env[name];
  if (!value || value.length < (name.endsWith('_SECRET') ? 32 : 1)) throw new Error(`Missing hosted setting: ${name}`);
  return value;
}

export function hostedOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const origins: string[] = [];
  if (env.APP_ORIGIN) {
    const url = new URL(env.APP_ORIGIN);
    if (url.protocol !== 'https:' || url.origin !== env.APP_ORIGIN || url.username || url.password) {
      throw new Error('APP_ORIGIN must be an HTTPS origin.');
    }
    origins.push(url.origin);
  }
  for (const name of ['VERCEL_URL', 'VERCEL_BRANCH_URL', 'VERCEL_PROJECT_PRODUCTION_URL']) {
    const hostname = env[name];
    // Only platform-provided Vercel hostnames, never Host or forwarded input.
    if (hostname && /^[a-z0-9-]+\.vercel\.app$/.test(hostname)) origins.push(`https://${hostname}`);
  }
  if (origins.length === 0) throw new Error('No hosted origin configured.');
  return [...new Set(origins)];
}

/** Readiness is an explicit release decision, not inferred from a shared Auth flag. */
export function hostedWebProviderReadiness(env: NodeJS.ProcessEnv = process.env) {
  const value = env.GHOST_SIGNAL_WEB_APPLE_READY;
  if (value !== undefined && value !== 'true' && value !== 'false') throw new Error('GHOST_SIGNAL_WEB_APPLE_READY must be true or false.');
  return { google: true, apple: value === 'true' };
}

let handler: ReturnType<typeof createBackendHandler> | undefined;
export function getHostedHandler(): ReturnType<typeof createBackendHandler> {
  if (handler) return handler;
  const connectionString = required('DATABASE_URL');
  const provider = process.env.DATABASE_PROVIDER ?? 'neon';
  if (provider !== 'neon' && provider !== 'supabase') throw new Error('Unsupported hosted database provider.');
  const providerConfiguration=hostedProviderConfiguration(process.env);
  const nativeConfiguration = providerConfiguration?.native??hostedNativeConfiguration(process.env);
  const nativeMaintenance = hostedNativeMaintenanceEnabled(process.env);
  const secret = required('RATE_LIMIT_SECRET');
  const cronSecret = required('CRON_SECRET');
  const origins = hostedOrigins();
  const getClientIp = (req: IncomingMessage) => {
    const forwarded = req.headers['x-vercel-forwarded-for'];
    return (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : '') || 'unknown';
  };
  const databaseCa=provider==='supabase'?required('DATABASE_CA_CERT'):undefined;
  const database = provider === 'supabase'
    ? new PostgresDatabase(connectionString, { ca: databaseCa }) : null;
  const sessions = database ? new PostgresProgressStore(database) : new NeonProgressStore(connectionString);
  const community = new CommunityStore(database ? new PostgresCommunityDatabase(database) : new NeonCommunityDatabase(connectionString),provider==='supabase');
  const authEnabled = process.env.AUTH_ENABLED === 'true';
  if (authEnabled && provider !== 'supabase') throw new Error('Account sign-in requires the Supabase production database.');
  if (provider === 'supabase') validateSupabaseProject(connectionString, required('SUPABASE_URL'));
  const accountControls = database ? new PostgresAccountControls(database) : undefined;
  const composition=providerConfiguration?createHostedProviderComposition(providerConfiguration,{database:database!,connectionString,ca:databaseCa!,getClientIp}):null;
  const auth = composition?.browser.auth??(authEnabled ? createSupabaseAuth({
    supabaseUrl: required('SUPABASE_URL'), publishableKey: required('SUPABASE_PUBLISHABLE_KEY'),
    cookieSecret: required('AUTH_COOKIE_SECRET'), origins, secureCookies: true,
    providerReadiness: hostedWebProviderReadiness(),
    rateLimit: { secret, getClientIp, consume: (key, limit, seconds, now) => sessions.consumeRateLimit(key, limit, seconds, now) },
    accountControls,
  }) : null);
  // Both schemas are migrated by the explicit deployment command, never here.
  const runtime = createCommunityRuntime({
    sessions, community, secureCookies: true,
    getAccount: auth?.getAccount,
    accountConfiguration: auth?.accountConfiguration??{enabled:authEnabled},
    playerBindingSecret: secret,
    ...(composition?{withPlayerOwner:composition.browser.withPlayerOwner,withPlayerView:composition.browser.withPlayerView}:{}),
  });
  const baseBrowserStore = nativeMaintenance ? withHostedNativeMaintenance(runtime.repository, {
    cleanup: now => cleanupNativeDeletionReceipts({ query: async (sql, parameters) => community.db.query(sql, parameters) }, now),
    checkHealth: async () => { await community.db.query('SELECT receipt_hash,operation_id,created_at,expires_at,completed_at FROM ghost_signal.native_deletion_receipts LIMIT 0'); },
  }) : runtime.repository;
  const browserStore=composition?withHostedProviderMaintenance(baseBrowserStore,composition.maintenance):baseBrowserStore;
  const inner = createBackendHandler({
    store: browserStore,
    resolveProgressOwner: runtime.resolveProgressOwner,
    progressOwnerBinding: runtime.progressOwnerBinding,
    ...(composition?{withProgressOwner:composition.browser.withProgressOwner,withSessionOwner:composition.browser.withSessionOwner,...(composition.browser.auth.earlyAuthExtension?{earlyAuthExtension:composition.browser.auth.earlyAuthExtension}:{})}:{}),
    extension: async (req, res, context) => {
      if (auth && await auth.extension(req, res, context)) return true;
      if (!auth && context.path === '/api/auth/session') {
        if (req.method !== 'GET') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
        json(res, 200, { account: { signedIn: false, email: null, recovery: false } }); return true;
      }
      if (!auth && context.path.startsWith('/api/auth/')) throw new ApiError(409, 'ACCOUNT_UNAVAILABLE', 'Accounts are not enabled on this station.');
      return runtime.extension(req, res, context);
    },
    origins,
    secureCookies: true,
    rateLimit: {
      secret,
      // Vercel overwrites this header with its trusted client address. This
      // adapter is deployed only on Vercel; raw addresses are never persisted.
      getClientIp,
    },
    cronSecret,
    logger: event => { console.error(JSON.stringify(event)); },
  });
  const transports = withHostedNativeTransport(inner, nativeConfiguration ? createHostedNativeHandler(nativeConfiguration, {
    sessions, community, accountControls: accountControls!, puzzles: PUZZLES,
    supabaseUrl: required('SUPABASE_URL'), publishableKey: required('SUPABASE_PUBLISHABLE_KEY'),
    rateLimit: { secret, getClientIp },
    ...(composition?{providerComposition:composition}:{}),
  }) : null);
  const dispatch=withHostedAppleIngress(composition?withHostedProviderCanonicalAuth(transports,providerConfiguration!.origin):transports,composition);
  handler = async (req, res) => {
    // This source-only gate is enabled after its explicit additive migration.
    // Database triggers also stop old/in-flight deployments during the transfer.
    if (provider === 'neon' && process.env.SOURCE_FENCE_CHECK === 'true'
      && origins.some(origin => new URL(origin).host === req.headers.host)
      && (!req.headers.origin || origins.includes(req.headers.origin))
      && req.headers['sec-fetch-site'] !== 'cross-site') {
      let frozen = true;
      try { frozen = await sourceFenceFrozen(connectionString); } catch { /* Fail closed during source maintenance. */ }
      if (frozen) {
        res.setHeader('Retry-After', '30');
        json(res, 503, { error: { code: 'MIGRATION_IN_PROGRESS', message: 'The station is moving its saved signals. Your guesses are still here; please retry shortly.' } });
        return;
      }
    }
    await dispatch(req, res);
  };
  return handler;
}

export function validateSupabaseProject(connectionString: string, authOrigin: string): void {
  const database = new URL(connectionString), auth = new URL(authOrigin);
  const match = /^([a-z0-9]{20})\.supabase\.co$/.exec(auth.hostname);
  if (auth.protocol !== 'https:' || auth.origin !== authOrigin || !match
    || !database.hostname.endsWith('.pooler.supabase.com')
    || !database.username.endsWith('.' + match[1]) || database.port !== '6543' || database.pathname !== '/postgres') {
    throw new Error('Supabase database and authentication must belong to the same project.');
  }
}
