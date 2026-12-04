import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { publishedPreview, transmissionHtml } from './public-preview.js';
import { challengeThemeFromUrl, isThemeId, previewImagePath } from '../../web/src/theme-preference.js';

export interface PreviewOptions {
  clock?: () => Date;
  directory?: string;
  /** Explicit loopback origins for the isolated local preview/tests only. */
  hosts?: readonly string[];
  read?: (path: string) => Promise<Buffer>;
}
function trustedHosts(): string[] {
  return ['ghostsignal.builtby2.co.uk', ...['VERCEL_URL', 'VERCEL_BRANCH_URL', 'VERCEL_PROJECT_PRODUCTION_URL']
    .map(key => process.env[key]).filter((value): value is string => !!value && /^[a-z0-9.-]+\.vercel\.app$/i.test(value))];
}
/** Separate public GET handlers, deliberately outside private API mutation guards. */
export function createPreviewHandler(kind: 'page' | 'image', options: PreviewOptions = {}) {
  const directory = resolve(options.directory ?? 'build/share');
  const hosts = new Set(options.hosts ?? trustedHosts());
  const read = options.read ?? readFile;
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    if (req.headers.host !== 'ghostsignal.builtby2.co.uk') res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    const fail = (status: number, message: string): void => {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      res.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(req.method === 'HEAD' ? undefined : message);
    };
    if (!hosts.has(req.headers.host ?? '')) { req.resume(); fail(400, 'Invalid host'); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') { req.resume(); res.setHeader('Allow', 'GET, HEAD'); fail(405, 'Method not allowed'); return; }
    if (req.headers['transfer-encoding'] || (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')) {
      req.resume(); fail(400, 'Unexpected body'); return;
    }
    const raw = req.url ?? '';
    if (raw.length > 2048 || !raw.startsWith('/') || /[\\\x00-\x20#]/.test(raw)) { fail(404, 'Not found'); return; }
    // Match the original public pathname; direct function URLs and query-selected
    // dates never grant access to a private generated file.
    const path = raw.split('?', 1)[0];
    const match = kind === 'page' ? /^\/transmission\/(20\d{2}-\d{2}-\d{2})$/.exec(path)
      : /^\/preview\/(brand|20\d{2}-\d{2}-\d{2})(?:-([a-z]+))?\.png$/.exec(path);
    if (!match || (match[2] && (match[1] === 'brand' || !isThemeId(match[2])))) { fail(404, 'Not found'); return; }
    const id = match[1], preview = id === 'brand' && kind === 'image' ? null : publishedPreview(id, (options.clock ?? (() => new Date()))());
    // Gate before *any* asset read or conditional/cache response, including future
    // images already present privately for the scheduled release.
    if (id !== 'brand' && !preview) { fail(404, 'Not found'); return; }
    try {
      const theme = kind === 'page' ? challengeThemeFromUrl(new URL(raw, 'https://ghostsignal.builtby2.co.uk'))?.theme
        : isThemeId(match[2]) ? match[2] : undefined;
      const filename = kind === 'page' ? 'index.html' : preview ? previewImagePath(id, theme).slice('/preview/'.length) : 'brand.png';
      const file = await read(resolve(directory, filename));
      const body = kind === 'page' ? Buffer.from(transmissionHtml(file.toString('utf8'), preview!, theme)) : file;
      const etag = '"' + createHash('sha256').update(body).digest('hex') + '"';
      const privateQuery = raw.includes('?');
      if (privateQuery) res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      const headers = { 'Content-Type': kind === 'page' ? 'text/html; charset=utf-8' : 'image/png',
        'Cache-Control': privateQuery ? 'no-store' : kind === 'page' ? 'public, max-age=0, s-maxage=300' : 'public, max-age=86400, s-maxage=86400',
        ETag: etag };
      if (!privateQuery && req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return; }
      res.writeHead(200, { ...headers, 'Content-Length': body.byteLength });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch { fail(503, 'The transmission preview is temporarily unavailable.'); }
  };
}
