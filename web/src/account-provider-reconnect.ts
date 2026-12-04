import { AccountClient, AccountClientError, type AccountSession } from './account-client.js';
import type { DailySnapshot } from './daily-client.js';

export interface ProviderProofReconnectRequest { readonly expectedAccountKey: string | null }
export type ProviderProofReconnect = (request: ProviderProofReconnectRequest, signal: AbortSignal) => Promise<AccountSession>;
export const RECONNECT_PATH = '/auth/reconnect.html';
/** An empty failed bootstrap has nothing to flush. Retained work must still
 * take the existing owner-bound save/reconnect barrier. */
export function hasRetainedAccountWork(snapshot: Pick<DailySnapshot, 'progress' | 'pendingGuesses' | 'recoverableDraft'> | null | undefined): boolean {
  return !!(snapshot?.progress || snapshot?.pendingGuesses || snapshot?.recoverableDraft);
}
const LIFETIME = 300_000;
const stopped = () => new AccountClientError('CANCELLED', 'Sign-in observation stopped. Your waiting guesses stay here.');
const unknown = () => new AccountClientError('AUTH_RECONNECT_UNCONFIRMED', 'Sign-in could not be confirmed. Keep this page open and try reconnecting again. Your waiting guesses stay here.');
function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(stopped()); return; }
    const cancel = () => { clearTimeout(timer); signal.removeEventListener('abort', cancel); reject(stopped()); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, milliseconds);
    signal.addEventListener('abort', cancel, { once: true });
  });
}
interface Popup { location: { href: string }; opener: unknown; close(): void }
export interface ProviderReconnectEnvironment {
  client?: AccountClient;
  open?: (name: string) => Popup | null;
  randomId?: () => string;
  elapsed?: () => number;
  pause?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

/** Invocation must stay directly in the explicit click handler. No popup,
 * storage, Auth or player work occurs when this function is constructed. */
export function createProviderProofReconnect(environment: ProviderReconnectEnvironment = {}): ProviderProofReconnect {
  const client = environment.client ?? new AccountClient();
  const elapsed = environment.elapsed ?? (() => performance.now());
  const pause = environment.pause ?? wait;
  return async (request, signal) => {
    const expected = request.expectedAccountKey;
    if (expected !== null && !/^[a-f0-9]{64}$/.test(expected)) throw new AccountClientError('SAME_ACCOUNT_REQUIRED', 'Reconnect the original account. Your waiting guesses stay here.');
    if (signal.aborted) throw stopped();
    const id = environment.randomId?.() ?? crypto.randomUUID();
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) throw unknown();
    const start = elapsed();
    let popup: Popup | null = null;
    const abort = new AbortController(), cancel = () => abort.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(cancel, LIFETIME);
    const current = () => {
      if (signal.aborted) throw stopped();
      const now = elapsed();
      if (abort.signal.aborted || !Number.isFinite(start) || !Number.isFinite(now) || now < start || now - start >= LIFETIME) throw unknown();
    };
    try {
      current();
      popup = environment.open ? environment.open('gs-reconnect-' + id)
        : window.open('about:blank', 'gs-reconnect-' + id, 'popup,width=480,height=680');
      if (!popup) throw new AccountClientError('AUTH_POPUP_BLOCKED', 'Allow the sign-in window, then try again. Your waiting guesses stay here.');
      popup.opener = null; // The external chooser does not need parent access.
      current();
      const path = await client.directGoogleProofStart(abort.signal, expected ?? undefined);
      current(); popup.location.href = path;
      while (true) {
        await pause(2_000, abort.signal); current();
        let session: AccountSession;
        try { session = await client.session(abort.signal); }
        catch (error) {
          current();
          if (error instanceof AccountClientError && ['AUTH_PROVIDER_PROOF_REQUIRED', 'AUTH_SESSION_REQUIRED', 'AUTH_SESSION_INVALID'].includes(error.code)) continue;
          throw error;
        }
        current();
        if (!session.signedIn) continue;
        if (session.recovery || !session.accountKey) throw unknown();
        if (expected !== null && session.accountKey !== expected) throw new AccountClientError('SAME_ACCOUNT_REQUIRED', 'Use the same profile to save your waiting guesses. No guesses have been discarded.');
        return Object.freeze({ ...session });
      }
    } catch (error) {
      if (signal.aborted) throw stopped();
      if (error instanceof AccountClientError) throw error;
      throw unknown();
    } finally {
      clearTimeout(timeout); signal.removeEventListener('abort', cancel); abort.abort();
      try { popup?.close(); } catch { /* COOP can sever the reference; never infer an outcome. */ }
    }
  };
}

/** Dedicated surface only. Its URL is scrubbed before any API call. Reloads,
 * malformed/duplicate query fields and provider errors cannot replay a code. */
export function readProviderReconnectCode(href: string): string | null {
  const url = new URL(href), allowed = new Set(['code', 'error', 'error_code', 'error_description']);
  const codes = url.searchParams.getAll('code');
  let known = true; url.searchParams.forEach((_value, key) => { if (!allowed.has(key)) known = false; });
  if (url.pathname !== RECONNECT_PATH || url.hash || codes.length !== 1 || !/^[A-Za-z0-9_-]{20,512}$/.test(codes[0])
    || !known || url.searchParams.has('error') || url.searchParams.has('error_code')) return null;
  return codes[0];
}
export async function completeProviderReconnectPage(options: {
  href: string; scrub: () => void; show: (message: string) => void; client?: AccountClient;
}): Promise<void> {
  let code: string | null = null;
  try { code = readProviderReconnectCode(options.href); } catch { /* Fixed failure below. */ }
  try { options.scrub(); } catch { options.show('Sign-in could not be confirmed. Return to your puzzle and try again.'); return; }
  if (!code) { options.show('Return to your puzzle to check sign-in or start again.'); return; }
  options.show('Completing sign-in…');
  try {
    if (await (options.client ?? new AccountClient()).verify(code) !== 'signed_in') throw unknown();
    options.show('Sign-in completed. Return to your puzzle. You can close this window.');
  } catch { options.show('Sign-in could not be confirmed. Return to your puzzle and try again. Your waiting guesses stay there.'); }
}
