// Optional standalone ingress adapter only. No hosted route/env/provider setup.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AppleBudget } from './apple-budget.js';
import { AppleNotificationBridge, assertAppleNotificationBridge } from './apple-notification-bridge.js';
import { verifyAppleNotification } from './apple-notification.js';
import { readNativeProviderBody } from './native-provider-http-body.js';
import { parseProviderStringObject } from './native-provider-http-wire.js';
import { ApiError } from './types.js';

export const APPLE_NOTIFICATION_PATH = '/api/auth/apple/notifications';
const KEYS_URL = 'https://appleid.apple.com/auth/keys';
const rejected = () => new ApiError(400, 'APPLE_NOTIFICATION_REJECTED', 'The notification could not be accepted.');
const unavailable = () => new ApiError(503, 'APPLE_NOTIFICATION_UNAVAILABLE', 'The notification could not be confirmed.');
export interface AppleNotificationReceiverOptions {
  readonly origin: string;
  readonly bridge: AppleNotificationBridge;
  readonly rateSecret: string;
  readonly getClientIp: (req: IncomingMessage) => string;
  /** Synthetic transport only. Endpoint remains the fixed Apple HTTPS URL. */
  readonly fetchImpl?: typeof fetch;
  readonly clock?: () => Date;
}
export interface AppleNotificationReceiver {
  (req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  assertComposition(expected: AppleNotificationReceiverOptions): void;
}
async function keys(fetchImpl: typeof fetch, budget: AppleBudget): Promise<unknown> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    budget.assert();
    const response = await fetchImpl(KEYS_URL, { method: 'GET', headers: { Accept: 'application/json' }, cache: 'no-store', redirect: 'error', signal: budget.signal() });
    const type = response.headers.get('content-type'), length = response.headers.get('content-length');
    if (response.status !== 200 || response.redirected || type === null || type.length > 128
      || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(type)
      || length !== null && (!/^\d{1,6}$/.test(length) || Number(length) > 32768)) throw unavailable();
    reader = response.body?.getReader(); if (!reader) throw unavailable();
    const chunks: Uint8Array[] = []; let size = 0;
    for (;;) {
      const item = await reader.read(); budget.assert(); if (item.done) break;
      size += item.value.byteLength; if (size > 32768) throw unavailable(); chunks.push(item.value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
  } catch { throw unavailable(); }
  finally { if (reader) void reader.cancel().catch(() => {}); }
}
function reply(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache'); res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  res.end(JSON.stringify(body));
}
/** Absent configuration means no factory call/no route at all. Caller installs
 * this exact adapter separately; ordinary browser Auth/native API is unchanged.
 * Literal URL matching deliberately precedes parsing/normalizing a request URL.
 */
export function createAppleNotificationReceiver(options: AppleNotificationReceiverOptions): AppleNotificationReceiver {
  const fields = Object.getOwnPropertyDescriptors(options), allowed = ['origin', 'bridge', 'rateSecret', 'getClientIp', 'fetchImpl', 'clock'];
  if (Reflect.ownKeys(options).some(key => typeof key !== 'string' || !allowed.includes(key)) || Object.values(fields).some(d => !Object.hasOwn(d, 'value'))
    || typeof fields.origin?.value !== 'string' || typeof fields.getClientIp?.value !== 'function'
    || typeof fields.rateSecret?.value !== 'string' || Buffer.byteLength(fields.rateSecret.value) < 32 || Buffer.byteLength(fields.rateSecret.value) > 4096
    || fields.fetchImpl !== undefined && typeof fields.fetchImpl.value !== 'function' || fields.clock !== undefined && typeof fields.clock.value !== 'function') throw new TypeError('Fixed canonical notification ingress settings are required.');
  assertAppleNotificationBridge(fields.bridge?.value);
  let origin: URL;
  try { origin = new URL(options.origin); } catch { throw new TypeError('A canonical HTTPS notification origin is required.'); }
  if (origin.protocol !== 'https:' || origin.origin !== options.origin || origin.pathname !== '/' || origin.username || origin.password || origin.search || origin.hash) throw new TypeError('A canonical HTTPS notification origin is required.');
  const fixed: Readonly<AppleNotificationReceiverOptions> = Object.freeze(Object.assign(Object.create(null), options)), host = origin.host;
  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    if (req.url !== APPLE_NOTIFICATION_PATH) return false;
    const budget = new AppleBudget(); // ONE original entry budget before gates/body/SQL/JWKS.
    try {
      if (typeof req.headers.host !== 'string' || req.headers.host.toLowerCase() !== host
        || req.rawHeaders.filter((_, index) => index % 2 === 0 && req.rawHeaders[index].toLowerCase() === 'host').length !== 1)
        throw new ApiError(403, 'FORBIDDEN_HOST', 'The notification host was refused.');
      if (req.headers.cookie !== undefined || req.headers.authorization !== undefined || req.headers.origin !== undefined
        || Object.keys(req.headers).some(name => name.startsWith('sec-fetch-') || name.startsWith('x-ghost-')))
        throw new ApiError(403, 'NOTIFICATION_TRANSPORT_REQUIRED', 'Use the provider notification transport.');
      if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Use POST.'); }
      const body = parseProviderStringObject(await readNativeProviderBody(req, res, budget), ['payload']);
      if (!await fixed.bridge.consumeIngressQuota(fixed.getClientIp(req), fixed.rateSecret, budget))
        throw new ApiError(429, 'RATE_LIMITED', 'Please retry later.');
      const started = fixed.clock?.() ?? new Date(), monotonic = performance.now();
      if (!(started instanceof Date) || !Number.isSafeInteger(started.getTime())) throw unavailable();
      const jwks = await keys(fixed.fetchImpl ?? fetch, budget);
      const sampled = fixed.clock?.() ?? new Date();
      if (!(sampled instanceof Date) || !Number.isSafeInteger(sampled.getTime())) throw unavailable();
      const now = new Date(Math.max(sampled.getTime(), started.getTime() + Math.max(0, performance.now() - monotonic)));
      let event;
      try { event = verifyAppleNotification(body.payload, jwks, { clientId: fixed.bridge.clientId, now }); }
      catch { throw rejected(); }
      await fixed.bridge.ingest(event, budget); budget.assert();
      reply(res, 200, { received: true });
    } catch (error) {
      const status = error instanceof ApiError && [400, 403, 405, 413, 415, 429].includes(error.status) ? error.status : 503;
      reply(res, status, { error: { code: status === 503 ? 'APPLE_NOTIFICATION_UNAVAILABLE' : 'APPLE_NOTIFICATION_REJECTED',
        message: status === 503 ? 'The notification could not be confirmed.' : 'The notification could not be accepted.' } });
    }
    return true;
  };
  Object.defineProperty(handler, 'assertComposition', { enumerable: false, configurable: false, writable: false,
    value: (expected: AppleNotificationReceiverOptions) => {
      const descriptors = Object.getOwnPropertyDescriptors(expected);
      if (Reflect.ownKeys(expected).some(key => typeof key !== 'string' || !allowed.includes(key))
        || Object.values(descriptors).some(d => !Object.hasOwn(d, 'value'))
        || ['origin','bridge','rateSecret','getClientIp','fetchImpl','clock'].some(key => descriptors[key]?.value !== Reflect.get(fixed,key)))
        throw new TypeError('Apple notification receiver must share the exact canonical ingress context.');
    } });
  return Object.freeze(handler) as AppleNotificationReceiver;
}
