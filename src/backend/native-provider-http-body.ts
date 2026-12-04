// Reserved provider HTTP input only. Not installed by the native dispatcher.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AppleBudget, AppleBudgetExceeded } from './apple-budget.js';
import { NATIVE_PROVIDER_MAX_BODY_BYTES } from './native-provider-http-wire.js';
import { ApiError } from './types.js';

const incomplete = () => new ApiError(400, 'INCOMPLETE_REQUEST', 'The provider request could not be received.');
const oversized = () => new ApiError(413, 'BODY_TOO_LARGE', 'Request body exceeds 8192 bytes.');

/** A refused partial request must not occupy a reusable connection or keep a
 * body flowing after its budget. Preserve delivery of the caller's error reply,
 * then close only this request/socket; never destroy it before res.end flushes. */
function refuseInput(req: IncomingMessage, res: ServerResponse): void {
  req.pause(); res.shouldKeepAlive = false;
  if (!res.headersSent && !res.destroyed) res.setHeader('Connection', 'close');
  const ignoreLateError = () => {};
  const release = () => {
    res.off('finish', release); res.off('close', release);
    req.destroy();
    if (req.closed) { req.off('close', closed); req.off('error', ignoreLateError); }
  };
  const closed = () => {
    req.off('error', ignoreLateError); res.off('finish', release); res.off('close', release);
  };
  req.on('error', ignoreLateError); req.once('close', closed);
  if (res.writableFinished || res.destroyed || req.destroyed) release();
  else { res.once('finish', release); res.once('close', release); }
}

/** Caller creates ONE operation budget at HTTP entry, before context/body work,
 * and reuses it for subsequent SQL/provider phases. This never accesses the
 * platform's potentially lossy/lazy req.body getter or installs provider routes.
 * An adapter that already consumed/decoded the original stream fails closed. */
export async function readNativeProviderBody(req: IncomingMessage, res: ServerResponse, budget: AppleBudget): Promise<Uint8Array> {
  let signal: AbortSignal;
  let declared: number | undefined;
  try {
    if (!(budget instanceof AppleBudget)) throw new TypeError('Use the entry operation budget.');
    budget.assert(); signal = budget.signal();
    if (req.destroyed || req.readableEnded || req.readableDidRead || req.readableEncoding !== null) throw incomplete();
    const types = req.rawHeaders.filter((_, index) => index % 2 === 0 && req.rawHeaders[index].toLowerCase() === 'content-type');
    const type = req.headers['content-type'];
    if (types.length !== 1 || typeof type !== 'string'
      || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(type))
      throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use application/json with UTF8.');
    const encoding = req.headers['content-encoding'];
    if (encoding !== undefined && (typeof encoding !== 'string' || encoding.toLowerCase() !== 'identity'))
      throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send an uncompressed JSON request.');
    const length = req.headers['content-length'];
    if (length !== undefined) {
      if (typeof length !== 'string' || !/^\d{1,5}$/.test(length)) throw incomplete();
      declared = Number(length); if (declared > NATIVE_PROVIDER_MAX_BODY_BYTES) throw oversized();
      if (req.headers['transfer-encoding'] !== undefined) throw incomplete();
    }
  } catch (error) { refuseInput(req, res); throw error; }

  return new Promise<Uint8Array>((resolve, reject) => {
    let settled = false, count = 0;
    let chunks: Buffer[] = [];
    const cleanup = () => {
      req.off('data', data); req.off('end', end); req.off('aborted', aborted); req.off('error', errored); req.off('close', closed);
      signal.removeEventListener('abort', expired);
    };
    const fail = (error: unknown) => {
      if (settled) return; settled = true; chunks = []; cleanup(); refuseInput(req, res); reject(error);
    };
    const data = (chunk: unknown) => {
      if (settled) return;
      try {
        budget.assert();
        if (!(chunk instanceof Uint8Array)) throw incomplete();
        count += chunk.byteLength; if (count > NATIVE_PROVIDER_MAX_BODY_BYTES) throw oversized();
        chunks.push(Buffer.from(chunk));
      } catch (error) { fail(error); }
    };
    const end = () => {
      if (settled) return;
      try {
        budget.assert(); if (declared !== undefined && declared !== count) throw incomplete();
        const bytes = Buffer.concat(chunks, count); chunks = []; settled = true; cleanup(); resolve(bytes);
      } catch (error) { fail(error); }
    };
    const aborted = () => fail(incomplete());
    const errored = () => fail(incomplete());
    const closed = () => { if (!req.complete) fail(incomplete()); };
    const expired = () => fail(new AppleBudgetExceeded());
    req.on('data', data); req.once('end', end); req.once('aborted', aborted); req.once('error', errored); req.once('close', closed);
    signal.addEventListener('abort', expired, { once: true });
    // Close the admission race between the initial assertion and listener setup.
    try { budget.assert(); } catch (error) { fail(error); }
  });
}
