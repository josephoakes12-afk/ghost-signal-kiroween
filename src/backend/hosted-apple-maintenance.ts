// Optional authenticated maintenance ingress. No cron/timer/provider install.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AppleBudget } from './apple-budget.js';
import { AppleOperations, assertAppleOperations, type AppleOperationsOptions } from './apple-operations.js';
import { assertHostedAppleConfiguration, type HostedAppleConfiguration } from './hosted-apple-config.js';

export const HOSTED_APPLE_CLEANUP_PATH = '/api/admin/apple/cleanup';
export type HostedAppleMaintenanceBinding = Readonly<Pick<AppleOperationsOptions,
  'database' | 'protocol' | 'cipher' | 'reservationSecret' | 'configurationHash' | 'scope'>>;
export interface HostedAppleMaintenanceOptions {
  readonly origin: string;
  /** Exact Vercel system deployment hostname, solely for authenticated cron.
   * Never used by player/Auth routes and never selected from a request. */
  readonly deploymentHost?: string;
  readonly cronSecret: string;
  readonly configuration: Readonly<HostedAppleConfiguration>;
  readonly operations: AppleOperations;
  readonly binding: HostedAppleMaintenanceBinding;
  /** Trusted monotonic test clock only; does not change the eight-second cap. */
  readonly monotonic?: () => number;
}
export type HostedAppleMaintenanceHandler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
const invalid = () => new TypeError('Use the exact private Apple maintenance composition.');
function own(input: unknown, names: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    const d = Object.getOwnPropertyDescriptor(input, key);
    if (typeof key !== 'string' || !names.includes(key) || !d || !Object.hasOwn(d, 'value')) throw invalid();
    result[key] = d.value;
  }
  return result;
}
/** Classifies only; never authorizes a normalized alias. The wrapper must run
 * before generic browser routing. Reserved-prefix mistakes are handled here,
 * including URL-normalized/escaped aliases, rather than becoming account reads. */
export function claimsHostedAppleMaintenance(rawUrl: string | undefined): boolean {
  if (typeof rawUrl !== 'string') return false;
  if (/^\/api\/admin\/apple/i.test(rawUrl)) return true;
  try { return /^\/api\/admin\/apple/i.test(decodeURIComponent(new URL(rawUrl, 'https://reserved.invalid').pathname)); }
  catch { return false; }
}
const COUNTS = ['heldRecovered','heldUnresolved','stagesCompensated','stagesReconciled','stagesExpired','revoked','retry','unresolved','expiredOperations','expiredJobs'] as const;
function counts(input: unknown): Readonly<Record<typeof COUNTS[number], number>> {
  const values = own(input, COUNTS);
  if (Object.keys(values).length !== COUNTS.length) throw invalid();
  for (const field of COUNTS) if (!Number.isSafeInteger(values[field]) || (values[field] as number) < 0 || (values[field] as number) > (field === 'expiredOperations' || field === 'expiredJobs' ? 1000 : 2)) throw invalid();
  return Object.freeze(values) as Readonly<Record<typeof COUNTS[number], number>>;
}
function reply(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.setHeader('Cache-Control', 'no-store'); res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  res.end(JSON.stringify(body));
}
/** Fixed private diagnostics for platform scheduled-request compatibility.
 * No request/header values, credentials, hosts or identity fields are logged. */
function rejected(reason:'host'|'browser-state',req:IncomingMessage):void{
 const h=req.headers,names=Object.keys(h).filter(name=>name.startsWith('sec-fetch-'));
 console.info(JSON.stringify({component:'apple-maintenance',reason,origin:h.origin!==undefined,cookie:h.cookie!==undefined,cookieEmpty:h.cookie==='',
  cookieVercelProtectionOnly:typeof h.cookie==='string'&&/^_vercel_jwt=[^;\r\n]+$/.test(h.cookie),referer:h.referer!==undefined,
  fetchMetadata:names.length>0,secFetchModeCors:h['sec-fetch-mode']==='cors',secFetchOnlyMode:names.length===1&&names[0]==='sec-fetch-mode',
  nativeState:Object.keys(h).some(name=>name.startsWith('x-ghost-')),otherAuthState:['x-supabase-auth','x-auth-token','x-authorization'].some(name=>h[name]!==undefined)}));
}
/** Vercel's scheduler supplies its deployment-protection cookie. Ignore only
 * that single opaque platform cookie on this exact captured deployment host.
 * It never supplies authority: the independent CRON bearer remains mandatory.
 * Canonical-domain calls still cannot carry cookies or player/browser state. */
function protectionCookieOnly(req:IncomingMessage,deploymentHost:string|undefined,canonicalHost:string):boolean{
 const cookie=req.headers.cookie;
 return deploymentHost!==undefined&&req.headers.host?.toLowerCase()===deploymentHost&&deploymentHost!==canonicalHost
  &&req.rawHeaders.filter((_,i)=>i%2===0&&req.rawHeaders[i].toLowerCase()==='cookie').length===1
  &&typeof cookie==='string'&&Buffer.byteLength(cookie)<=4096
  &&/^_vercel_jwt=[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+(?![\s\S])/.test(cookie);
}
/** Null mode performs no secret/configuration/operations inspection. Factory
 * enables this wrapper only while explicit Apple maintenance is configured. */
export function createHostedAppleMaintenance(options: HostedAppleMaintenanceOptions | null): HostedAppleMaintenanceHandler | null {
  if (options === null) return null;
  const v = own(options, ['origin','deploymentHost','cronSecret','configuration','operations','binding','monotonic']);
  if (typeof v.origin !== 'string' || typeof v.cronSecret !== 'string' || Buffer.byteLength(v.cronSecret) < 32 || Buffer.byteLength(v.cronSecret) > 1024
    || v.monotonic !== undefined && typeof v.monotonic !== 'function') throw invalid();
  let origin: URL; try { origin = new URL(v.origin); } catch { throw invalid(); }
  if (origin.protocol !== 'https:' || origin.origin !== v.origin || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/') throw invalid();
  if(v.deploymentHost!==undefined&&(typeof v.deploymentHost!=='string'||! /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.vercel\.app$/.test(v.deploymentHost)))throw invalid();
  assertHostedAppleConfiguration(v.configuration);
  const config = v.configuration;
  if (!config.maintenance) throw invalid();
  const binding = own(v.binding, ['database','protocol','cipher','reservationSecret','configurationHash','scope']) as unknown as HostedAppleMaintenanceBinding;
  if (binding.cipher !== config.cipher || binding.reservationSecret !== config.reservationSecret || binding.scope !== config.scope) throw invalid();
  assertAppleOperations(v.operations as AppleOperations, binding);
  const operations = v.operations as AppleOperations, hosts = new Set([origin.host,...(typeof v.deploymentHost==='string'?[v.deploymentHost]:[])]);
  const expected = createHash('sha256').update('Bearer ' + v.cronSecret).digest();
  const monotonic = v.monotonic as (() => number) | undefined;
  return async (req, res) => {
    if (!claimsHostedAppleMaintenance(req.url)) return false;
    try {
      const budget = new AppleBudget(8000, monotonic); // Original entry budget, never reset.
      budget.assert();
      const hostCount = req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === 'host').length;
      const authorizationCount = req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === 'authorization').length;
      if (hostCount !== 1 || typeof req.headers.host !== 'string' || !hosts.has(req.headers.host.toLowerCase())) { rejected('host',req);reply(res, 403, { error: { code: 'APPLE_MAINTENANCE_REJECTED' } }); return true; }
      if (req.url !== HOSTED_APPLE_CLEANUP_PATH) { reply(res, 404, { error: { code: 'NOT_FOUND' } }); return true; }
      if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); reply(res, 405, { error: { code: 'METHOD_NOT_ALLOWED' } }); return true; }
      const headers = req.headers;
      if (headers.cookie !== undefined && !protectionCookieOnly(req,v.deploymentHost as string|undefined,origin.host) || headers.origin !== undefined || headers.referer !== undefined
        || Object.keys(headers).some(name => name.startsWith('sec-fetch-') || name.startsWith('x-ghost-') || ['x-supabase-auth','x-auth-token','x-authorization'].includes(name))) {
        rejected('browser-state',req);reply(res, 403, { error: { code: 'APPLE_MAINTENANCE_REJECTED' } }); return true;
      }
      if (headers['transfer-encoding'] !== undefined || headers['content-type'] !== undefined || headers.expect !== undefined
        || headers.trailer !== undefined || headers['content-encoding'] !== undefined
        || headers['content-length'] !== undefined && headers['content-length'] !== '0') { reply(res, 400, { error: { code: 'APPLE_MAINTENANCE_REJECTED' } }); return true; }
      const supplied = createHash('sha256').update(typeof headers.authorization === 'string' ? headers.authorization : '').digest();
      if (authorizationCount !== 1 || typeof headers.authorization !== 'string' || !timingSafeEqual(expected, supplied)) { reply(res, 401, { error: { code: 'UNAUTHORIZED' } }); return true; }
      const result = counts(await operations.tick(budget)); budget.assert();
      reply(res, 200, { cleaned: result });
    } catch { reply(res, 503, { error: { code: 'APPLE_MAINTENANCE_UNAVAILABLE' } }); }
    return true;
  };
}
