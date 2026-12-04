// Public native return links are independent of game/Auth/database initialization.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildNativeLinkArtifacts, createNativeLinkHandler, type NativeLinkConfiguration } from './native-links.js';

const invalid = () => new Error('Invalid hosted native link configuration.');
export function hostedNativeLinkConfiguration(env: NodeJS.ProcessEnv): NativeLinkConfiguration | null {
  const enabled = env.GHOST_SIGNAL_NATIVE_LINKS_ENABLED;
  if (enabled !== undefined && enabled !== 'true' && enabled !== 'false') throw invalid();
  if (enabled !== 'true') return null;
  if (env.VERCEL_ENV !== undefined && env.VERCEL_ENV !== 'production') throw invalid();
  const read = (key: string): unknown => {
    const raw = env[key]; if (raw === undefined) return undefined;
    if (Buffer.byteLength(raw) > 4096) throw invalid();
    try { return JSON.parse(raw); } catch { throw invalid(); }
  };
  // These records contain only independently verified public app identifiers and
  // signing fingerprints. No full environment object reaches a link artifact.
  const ios = read('GHOST_SIGNAL_NATIVE_IOS_ASSOCIATION');
  const android = read('GHOST_SIGNAL_NATIVE_ANDROID_ASSOCIATION');
  const configuration = { origin: env.APP_ORIGIN, callbackEnabled: true,
    ...(ios === undefined ? {} : { ios }), ...(android === undefined ? {} : { android }) } as NativeLinkConfiguration;
  try { buildNativeLinkArtifacts(configuration); } catch { throw invalid(); }
  return configuration;
}

export function createHostedNativeLinksHandler(env: NodeJS.ProcessEnv) {
  const links = createNativeLinkHandler(hostedNativeLinkConfiguration(env));
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (await links(req, res)) return;
    // Direct function URLs/other routes never select an association by query.
    req.resume();
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
    res.end(req.method === 'HEAD' ? undefined : 'Not found');
  };
}
