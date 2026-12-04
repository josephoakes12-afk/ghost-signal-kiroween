import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PUZZLES, utcDate } from '../backend/catalog.js';
import { SHARE_ORIGIN, previewDate, publishedPreview, type TransmissionPreview } from './public-preview.js';

export interface DiscoveryOptions {
  clock?: () => Date;
  directory?: string;
  /** Explicit loopback hosts for isolated previews/tests; never read from a request. */
  hosts?: readonly string[];
  /** Keep navigation inside the explicitly configured loopback preview. */
  localNavigation?: boolean;
  read?: (path: string) => Promise<Buffer>;
}

const CANONICAL_HOST = new URL(SHARE_ORIGIN).host;
const PAGES = new Map([
  ['/', 'index.html'], ['/index.html', 'index.html'], ['/archive', 'archive.html'],
  ['/how-to-play', 'how-to-play.html'], ['/about', 'about.html'],
]);
const ARCHIVE_MARKER = '<!--PUBLISHED_TRANSMISSIONS-->';
const TRACKING_PARAMETERS = new Set(['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
  'gclid', 'dclid', 'fbclid', 'msclkid', 'gbraid', 'wbraid']);

function trustedHosts(): string[] {
  return [CANONICAL_HOST, ...['VERCEL_URL', 'VERCEL_BRANCH_URL', 'VERCEL_PROJECT_PRODUCTION_URL']
    .map(key => process.env[key]).filter((value): value is string => !!value && /^[a-z0-9.-]+\.vercel\.app$/i.test(value))];
}
function safeDate(now: Date): string {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new RangeError('Valid server time required.');
  return utcDate(now);
}
function escaped(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

/** Only immutable published identifiers enter discovery output, never puzzle contents. */
export function releasedTransmissions(now: Date): readonly TransmissionPreview[] {
  const today = safeDate(now);
  return Object.freeze(PUZZLES.filter(puzzle => puzzle.id <= today)
    .map(({ id, number }) => Object.freeze({ id, number })));
}

export function sitemapXml(now: Date): string {
  const paths = ['/', '/how-to-play', '/archive', '/about',
    ...releasedTransmissions(now).map(preview => `/transmission/${preview.id}`)];
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + paths.map(path => `  <url><loc>${escaped(SHARE_ORIGIN + path)}</loc></url>`).join('\n')
    + '\n</urlset>\n';
}

/** Archive keeps the existing past-only meaning; Today remains a separate destination. */
export function archiveLinksHtml(now: Date): string {
  const today = safeDate(now), past = releasedTransmissions(now).filter(preview => preview.id < today).reverse();
  if (!past.length) return '<p class="discovery-empty">Past transmissions will appear here after their daily release.</p>';
  return '<ol class="discovery-transmissions">'
    + past.map(preview => `<li><a href="/transmission/${preview.id}"><span>Transmission ${String(preview.number).padStart(3, '0')}</span><time datetime="${preview.id}">${escaped(previewDate(preview.id))}</time></a></li>`).join('')
    + '</ol>';
}

function robotsText(canonical: boolean): string {
  if (!canonical) return 'User-agent: *\nDisallow: /\n';
  return 'User-agent: *\nAllow: /\nDisallow: /api/\nAllow: /api/puzzles\n'
    + ['auth', 'account', 'player', 'progress', 'session', 'admin', 'internal', 'results', 'mobile']
      .map(path => `Disallow: /api/${path}`).join('\n')
    + '\nDisallow: /auth/\n'
    + `\nSitemap: ${SHARE_ORIGIN}/sitemap.xml\n`;
}
function matchesEtag(value: string | string[] | undefined, etag: string): boolean {
  return typeof value === 'string' && value.split(',').some(item => {
    const token = item.trim();
    return token === '*' || token.replace(/^W\//, '') === etag;
  });
}
function releaseCacheSeconds(now: Date): number {
  safeDate(now);
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.min(300, Math.max(1, Math.ceil((midnight - now.getTime()) / 1000)));
}

/** Public crawl surfaces are independent of Auth, player allocation and private API guards. */
export function createDiscoveryHandler(options: DiscoveryOptions = {}) {
  const hosts = new Set((options.hosts ?? trustedHosts()).map(host => host.toLowerCase()));
  const directory = resolve(options.directory ?? 'build/discovery');
  const read = options.read ?? readFile;
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    const fail = (status: number, message: string): void => {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
      res.end(req.method === 'HEAD' ? undefined : message);
    };
    const host = (req.headers.host ?? '').toLowerCase();
    if (!hosts.has(host)) { req.resume(); fail(400, 'Invalid host'); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      req.resume(); res.setHeader('Allow', 'GET, HEAD'); fail(405, 'Method not allowed'); return;
    }
    if (req.headers['transfer-encoding'] || (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')) {
      req.resume(); fail(400, 'Unexpected body'); return;
    }
    const raw = req.url ?? '';
    // Leave enough room for existing 2,048-character one-use callback codes.
    if (raw.length > 8192 || !raw.startsWith('/') || raw.startsWith('//') || /[\\\x00-\x20\x7f#]/.test(raw)) {
      fail(404, 'Not found'); return;
    }
    const path = raw.split('?', 1)[0];
    if (path !== '/robots.txt' && path !== '/sitemap.xml' && path !== '/archive/waves.json' && !PAGES.has(path)) { fail(404, 'Not found'); return; }
    try {
      const canonical = host === CANONICAL_HOST;
      const redirectBase = options.localNavigation ? '' : SHARE_ORIGIN;
      const query = new URL(raw, SHARE_ORIGIN).searchParams;
      const privateQuery = path === '/index.html' && raw.includes('?')
        || Array.from(query.keys()).some(key => !TRACKING_PARAMETERS.has(key));
      const noindex = !canonical || privateQuery;
      if (path === '/index.html' && !raw.includes('?')) {
        res.writeHead(308, { Location: redirectBase + '/', 'Cache-Control': 'public, max-age=0, s-maxage=300',
          ...(canonical ? {} : { 'X-Robots-Tag': 'noindex, nofollow' }) });
        res.end(); return;
      }
      if (path === '/' && query.size === 1 && query.has('puzzle')) {
        const now = (options.clock ?? (() => new Date()))(); safeDate(now);
        const preview = publishedPreview(query.get('puzzle')!, now);
        if (!preview) { fail(404, 'Not found'); return; }
        // Only a sole published puzzle selector redirects. Auth/callback query
        // strings, including mixed ones, remain intact for the existing client.
        res.writeHead(308, { Location: `${redirectBase}/transmission/${preview.id}`,
          'Cache-Control': 'public, max-age=0, s-maxage=300', ...(canonical ? {} : { 'X-Robots-Tag': 'noindex, nofollow' }) });
        res.end(); return;
      }
      let body: Buffer, contentType: string, ttl = 300;
      if (path === '/robots.txt') {
        body = Buffer.from(robotsText(canonical)); contentType = 'text/plain; charset=utf-8';
      } else if (path === '/archive/waves.json') {
        const now = (options.clock ?? (() => new Date()))();
        const today = safeDate(now);
        const shapes: Record<string, number[]> = JSON.parse((await read(resolve(directory, 'archive-waves.json'))).toString('utf8'));
        const released = releasedTransmissions(now).filter(puzzle => puzzle.id < today);
        body = Buffer.from(JSON.stringify(Object.fromEntries(released.map(({ id }) => {
          const shape = shapes[id];
          if (!Array.isArray(shape) || shape.length !== 96 || !shape.every(height => Number.isInteger(height) && height >= 0 && height <= 3200)) {
            throw new Error('Incomplete archive artwork.');
          }
          return [id, shape];
        }))));
        contentType = 'application/json; charset=utf-8'; ttl = releaseCacheSeconds(now);
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      } else if (path === '/sitemap.xml') {
        const now = (options.clock ?? (() => new Date()))();
        body = Buffer.from(sitemapXml(now)); ttl = releaseCacheSeconds(now); contentType = 'application/xml; charset=utf-8';
      } else {
        let links: string | undefined;
        if (path === '/archive') {
          const now = (options.clock ?? (() => new Date()))();
          links = archiveLinksHtml(now); ttl = releaseCacheSeconds(now);
        }
        let html = (await read(resolve(directory, PAGES.get(path)!))).toString('utf8');
        if (path === '/archive') {
          if (html.split(ARCHIVE_MARKER).length !== 2) throw new Error('Archive discovery template is incomplete.');
          html = html.replace(ARCHIVE_MARKER, links!);
        }
        body = Buffer.from(html); contentType = 'text/html; charset=utf-8';
      }
      const headers: Record<string, string> = { 'Content-Type': contentType,
        'Cache-Control': noindex ? 'no-store' : `public, max-age=0, s-maxage=${ttl}`,
        ...(noindex ? { 'X-Robots-Tag': canonical ? 'noindex' : 'noindex, nofollow' } : {}) };
      // Private callback variants always receive a complete, uncached app page.
      // Neither their values nor any cookie are reflected in body or headers.
      if (!privateQuery) {
        const etag = '"' + createHash('sha256').update(body).digest('hex') + '"'; headers.ETag = etag;
        if (matchesEtag(req.headers['if-none-match'], etag)) { res.writeHead(304, headers); res.end(); return; }
      }
      res.writeHead(200, { ...headers, 'Content-Length': String(body.byteLength) });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch { fail(503, 'The public page is temporarily unavailable.'); }
  };
}
