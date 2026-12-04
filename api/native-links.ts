import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHostedNativeLinksHandler } from '../src/backend/hosted-native-links.js';

let current: ReturnType<typeof createHostedNativeLinksHandler> | undefined;
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    current ??= createHostedNativeLinksHandler(process.env);
    await current(req, res);
  } catch {
    console.error(JSON.stringify({ event: 'native_links_start_failed', code: 'HOSTED_CONFIGURATION_ERROR' }));
    if (res.destroyed || res.writableEnded) return;
    req.resume();
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
    res.end(req.method === 'HEAD' ? undefined : 'The sign-in return page is temporarily unavailable.');
  }
}
