// Explicit, additive native release boundary. No browser-cookie fallback.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { NativeCredentials, type PreviousNativeCredentialKey } from './native-credentials.js';
import { createNativeBackendHandler, NATIVE_API_PREFIX } from './native-server.js';
import { createNativeIdentityVerifier } from './native-identity.js';
import type { NativeClientConfiguration } from './native-client-config.js';
import type { AccountControls } from './account-controls.js';
import type { CommunityStore } from './community-store.js';
import type { ProgressRepository } from './repository.js';
import type { PuzzleDefinition } from './types.js';
import { json } from './server.js';
import {assertHostedProviderComposition,type HostedProviderComposition} from './hosted-provider.js';

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;
function booleanSetting(env: NodeJS.ProcessEnv, name: string): boolean | undefined {
  const value = env[name];
  if (value !== undefined && value !== 'true' && value !== 'false') throw new Error(`${name} must be true or false.`);
  return value === undefined ? undefined : value === 'true';
}
export interface HostedNativeConfiguration {
  origin: string;
  credentialSecret: string;
  previousCredentialKeys: readonly PreviousNativeCredentialKey[];
  playerBindingSecret: string;
  accountBindingSecret: string;
  deletionReceiptSecret: string;
  guestDeletionReceipts: boolean;
  unclaimedAccountPrivacy: boolean;
}

/** Disabled environments do not need native secrets or consult native Auth. */
export function hostedNativeConfiguration(env: NodeJS.ProcessEnv): HostedNativeConfiguration | null {
  if (booleanSetting(env, 'GHOST_SIGNAL_NATIVE_ENABLED') !== true) return null;
  if (env.DATABASE_PROVIDER !== 'supabase' || env.AUTH_ENABLED !== 'true') throw new Error('Native release requires canonical Supabase accounts.');
  if (env.VERCEL_ENV !== undefined && env.VERCEL_ENV !== 'production') throw new Error('Native production transport cannot use a preview deployment.');
  let origin: URL;
  try { origin = new URL(env.APP_ORIGIN ?? ''); } catch { throw new Error('Native release requires APP_ORIGIN.'); }
  if (origin.protocol !== 'https:' || origin.origin !== env.APP_ORIGIN || origin.username || origin.password) throw new Error('Native release requires a canonical HTTPS APP_ORIGIN.');
  const secret = (name: string, maximum = 4096) => {
    const value = env[name];
    if (!value || Buffer.byteLength(value) < 32 || Buffer.byteLength(value) > maximum) throw new Error(`Configure a strong dedicated ${name}.`);
    return value;
  };
  const credentialSecret = secret('GHOST_SIGNAL_NATIVE_CREDENTIAL_SECRET');
  const playerBindingSecret = secret('GHOST_SIGNAL_NATIVE_PLAYER_BINDING_SECRET');
  const accountBindingSecret = secret('GHOST_SIGNAL_NATIVE_ACCOUNT_BINDING_SECRET');
  const deletionReceiptSecret = secret('GHOST_SIGNAL_NATIVE_DELETION_RECEIPT_SECRET', 1024);
  const nativeSecrets = [credentialSecret, playerBindingSecret, accountBindingSecret, deletionReceiptSecret];
  if (new Set(nativeSecrets).size !== 4
    || [env.RATE_LIMIT_SECRET, env.AUTH_COOKIE_SECRET].some(existing => existing && nativeSecrets.includes(existing))) {
    throw new Error('Native credentials and bindings require independent dedicated secrets.');
  }
  let previousCredentialKeys: PreviousNativeCredentialKey[] = [];
  if (env.GHOST_SIGNAL_NATIVE_PREVIOUS_CREDENTIAL_KEYS !== undefined) {
    const encoded = env.GHOST_SIGNAL_NATIVE_PREVIOUS_CREDENTIAL_KEYS;
    if (Buffer.byteLength(encoded) > 10_000) throw new Error('Invalid native credential keyring configuration.');
    try {
      const value: unknown = JSON.parse(encoded);
      if (!Array.isArray(value)) throw new Error();
      previousCredentialKeys = value;
      // Reuse the envelope's bounded windows, exact fields and distinct-key checks.
      new NativeCredentials(credentialSecret, previousCredentialKeys);
      const otherDomains = [playerBindingSecret, accountBindingSecret, deletionReceiptSecret, env.RATE_LIMIT_SECRET, env.AUTH_COOKIE_SECRET];
      if (previousCredentialKeys.some(key => otherDomains.includes(key.secret))) throw new Error();
    } catch { throw new Error('Invalid native credential keyring configuration.'); }
  }
  const guestDeletionReceipts = booleanSetting(env, 'GHOST_SIGNAL_NATIVE_GUEST_DELETION_RECEIPTS_READY') === true;
  const unclaimedAccountPrivacy = booleanSetting(env, 'GHOST_SIGNAL_NATIVE_UNCLAIMED_ACCOUNT_PRIVACY_READY') === true;
  return { origin: origin.origin, credentialSecret, previousCredentialKeys, playerBindingSecret, accountBindingSecret,
    deletionReceiptSecret, guestDeletionReceipts, unclaimedAccountPrivacy };
}

/** A native-off rollback can retain bounded anonymous-ledger maintenance. */
export function hostedNativeMaintenanceEnabled(env: NodeJS.ProcessEnv): boolean {
  const native = booleanSetting(env, 'GHOST_SIGNAL_NATIVE_ENABLED');
  const maintenance = booleanSetting(env, 'GHOST_SIGNAL_NATIVE_MAINTENANCE_ENABLED');
  if (native && maintenance === false) throw new Error('Native receipt transport requires retention maintenance.');
  if (!native && !maintenance) return false;
  if (env.DATABASE_PROVIDER !== 'supabase') throw new Error('Native receipt maintenance requires canonical Supabase storage.');
  if (env.VERCEL_ENV !== undefined && env.VERCEL_ENV !== 'production') throw new Error('Native receipt maintenance cannot use a preview deployment.');
  return true;
}

/** Readiness is explicitly verified per platform; staged IDs stay private until ready. */
export function hostedNativeClientConfiguration(configuration: Pick<HostedNativeConfiguration, 'origin'>,
  env: NodeJS.ProcessEnv, projectUrl: string, publishableKey: string): NativeClientConfiguration {
  const providers = (platform: 'IOS' | 'ANDROID') => ({
    email: booleanSetting(env, `GHOST_SIGNAL_NATIVE_${platform}_EMAIL_READY`) === true,
    google: booleanSetting(env, `GHOST_SIGNAL_NATIVE_${platform}_GOOGLE_READY`) === true,
    apple: booleanSetting(env, `GHOST_SIGNAL_NATIVE_${platform}_APPLE_READY`) === true,
  });
  const ios = providers('IOS'), android = providers('ANDROID');
  const publicSetting = (name: string): string => {
    const value = env[name]; if (!value) throw new Error(`Configure the public native setting ${name}.`); return value;
  };
  return { apiBaseUrl: configuration.origin + NATIVE_API_PREFIX,
    auth: { projectUrl, publishableKey, callbackUrl: configuration.origin + '/auth/native/callback',
      platforms: {
        ios: { providers: ios, ...(ios.google ? { google: { clientId: publicSetting('GHOST_SIGNAL_NATIVE_GOOGLE_IOS_CLIENT_ID'),
          serverClientId: publicSetting('GHOST_SIGNAL_NATIVE_GOOGLE_SERVER_CLIENT_ID') } } : {}) },
        android: { providers: android, ...(android.google ? { google: { serverClientId: publicSetting('GHOST_SIGNAL_NATIVE_GOOGLE_SERVER_CLIENT_ID') } } : {}) },
      } },
  };
}

export function createHostedNativeHandler(configuration: HostedNativeConfiguration, dependencies: {
  sessions: ProgressRepository;
  community: CommunityStore;
  accountControls: AccountControls;
  supabaseUrl: string;
  publishableKey: string;
  rateLimit: { secret: string; getClientIp: (req: IncomingMessage) => string };
  puzzles: readonly PuzzleDefinition[];
  env?: NodeJS.ProcessEnv;
  /** Complete branded common policy; no partial optimistic provider metadata. */
  providerComposition?:HostedProviderComposition;
}): Handler {
  const field=Object.getOwnPropertyDescriptor(dependencies,'providerComposition');
  if(field&&!Object.hasOwn(field,'value'))throw new TypeError('Explicit hosted provider composition is required.');
  const composition:unknown=field?.value;
  if(composition!==undefined)assertHostedProviderComposition(composition,{native:configuration,projectUrl:dependencies.supabaseUrl,publishableKey:dependencies.publishableKey,rateSecret:dependencies.rateLimit.secret});
  const env=dependencies.env??process.env,mode=Object.getOwnPropertyDescriptor(env,'GHOST_SIGNAL_PROVIDER_POLICY_ENABLED');
  if(mode&&(!Object.hasOwn(mode,'value')||mode.value!==undefined&&mode.value!=='true'&&mode.value!=='false')||!composition&&mode?.value==='true')throw new TypeError('Common native authority requires its complete installed composition.');
  const clientConfiguration=composition?.native.clientConfiguration??hostedNativeClientConfiguration(configuration,env,dependencies.supabaseUrl,dependencies.publishableKey);
  if(!composition&&Object.values(clientConfiguration.auth.platforms??{}).some(platform=>platform.providers?.google===true||platform.providers?.apple===true))throw new TypeError('Native provider readiness requires its installed reviewed proof handler.');
  const accountControls=composition?.native.accountControls??dependencies.accountControls;
  const verifier = createNativeIdentityVerifier({ supabaseUrl: dependencies.supabaseUrl,
    publishableKey: dependencies.publishableKey, bindingSecret: configuration.accountBindingSecret,
    accountControls });
  return createNativeBackendHandler({ sessions: dependencies.sessions, community: dependencies.community,
    puzzles: dependencies.puzzles, rateLimit: dependencies.rateLimit, credentialSecret: configuration.credentialSecret,
    previousCredentialKeys: configuration.previousCredentialKeys, playerBindingSecret: configuration.playerBindingSecret,
    deletionReceipts: { secret: configuration.deletionReceiptSecret },
    guestDeletionReceipts: configuration.guestDeletionReceipts,
    unclaimedAccountPrivacy: configuration.unclaimedAccountPrivacy,
    clientConfiguration,
    ...(composition?{providerPolicy:composition.native.providerPolicy,...(composition.native.googleProvider?{googleProvider:composition.native.googleProvider}:{}),...(composition.native.appleProvider?{appleProvider:composition.native.appleProvider}:{})}:{}),
    origins: [configuration.origin], auth: { verify: verifier.verify, accountControls },
    logger: event => { console.error(JSON.stringify(event)); } });
}

/** Reuse the existing authenticated cron; no public cleanup endpoint or new pool. */
export function withHostedNativeMaintenance(store: ProgressRepository, receipts: {
  cleanup: (now: Date) => Promise<number>; checkHealth: () => Promise<void>;
}, monotonic: () => number = () => performance.now()): ProgressRepository {
  if (typeof store.cleanup !== 'function') throw new TypeError('Native maintenance requires the existing repository cleanup.');
  const cleanup = store.cleanup.bind(store);
  return {
    createSession: store.createSession.bind(store), findSession: store.findSession.bind(store),
    getProgress: store.getProgress.bind(store), mutateProgress: store.mutateProgress.bind(store),
    ...(store.listProgress ? { listProgress: store.listProgress.bind(store) } : {}),
    ...(store.deleteSession ? { deleteSession: store.deleteSession.bind(store) } : {}),
    ...(store.consumeRateLimit ? { consumeRateLimit: store.consumeRateLimit.bind(store) } : {}),
    checkHealth: async () => { await store.checkHealth?.(); await receipts.checkHealth(); },
    cleanup: async now => {
      const startedAt = monotonic();
      const result = await cleanup(now);
      // Each SQL batch itself caps1000 rows. Bound a cron invocation to5000;
      // later scheduled runs continue any remaining expired anonymous records.
      // Leave room within the existing30-second Function limit for a bounded
      // in-flight SQL query; a slow base cleanup must not start extra work.
      for (let batch = 0; batch < 5 && monotonic() - startedAt < 15_000; batch++) {
        const count = await receipts.cleanup(now);
        if (!Number.isSafeInteger(count) || count < 0 || count > 1000) throw new Error('Invalid native maintenance count.');
        if (count < 1000) break;
      }
      return result; // Preserve the existing cleanup response contract.
    },
  };
}

/** Every mobile subtree spelling stays outside the browser dispatcher. */
export function withHostedNativeTransport(browser: Handler, native: Handler | null): Handler {
  return async (req, res) => {
    const path = req.url ?? '/';
    if (path === NATIVE_API_PREFIX || path.startsWith(NATIVE_API_PREFIX + '/') || path.startsWith(NATIVE_API_PREFIX + '?')) {
      if (native) await native(req, res);
      else {
        json(res, 404, { error: { code: 'NOT_FOUND', message: 'Route not found.' } });
      }
      return;
    }
    await browser(req, res);
  };
}
