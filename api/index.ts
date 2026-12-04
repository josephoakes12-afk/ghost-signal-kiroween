import type { IncomingMessage, ServerResponse } from 'node:http';
import { getHostedHandler } from '../src/backend/hosted.js';

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  try { await getHostedHandler()(req, res); }
  catch {
    console.error(JSON.stringify({ event: 'backend_start_failed', code: 'HOSTED_CONFIGURATION_ERROR' }));
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: 'The service is temporarily unavailable.' } }));
  }
}
