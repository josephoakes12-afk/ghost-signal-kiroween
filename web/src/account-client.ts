// Same-origin account API. Provider tokens and PKCE verifiers stay HttpOnly.
export type AccountFetch = (path: string, init?: RequestInit) => Promise<Response>;
export type AccountPrivacyScope = 'member' | 'unclaimed-account';
export interface AccountSession { signedIn: boolean; email: string | null; recovery: boolean; accountKey: string | null; privacyScope?: AccountPrivacyScope }
export interface AccountConfiguration { enabled: boolean; scopedPrivacy: boolean }
export interface AccountDeletionOutcome { privacyScope: AccountPrivacyScope; preserveGuestInstallation: boolean; accountKey: string }
export type AccountProvider = 'google' | 'apple';
export interface AccountProviders { google: boolean; apple: boolean }
export type AccountProviderRedirect = '/api/auth/oauth/redirect';
export interface AccountDataExport {
  format: 'ghost-signal-account'; version: 1; exportedAt: string;
  account: { email: string; displayName: string | null; createdAt: string; providers: string[] };
  stats: { currentStreak: number; longestStreak: number; cleanStreak: number; longestCleanStreak: number;
    weeklyActivity: boolean[]; totalPlayed: number; totalSolved: number; totalFailed: number; cleanSolves: number };
  puzzles: Array<{ puzzleId: string; revision: number; mappings: Record<string, string>; lockedMappings: Record<string, string>;
    hintUsed: boolean; clueRevealed: boolean; status: 'in_progress' | 'solved' | 'failed'; elapsedSeconds: number;
    updatedAt: string | null; solvedAt: string | null; failedAt: string | null; mistakes: number; startedAt: string | null;
    wrongGuesses: string[]; feedback: Record<string, { value: string; correct: boolean }>;
    activeMilliseconds: number | null; timingVerified: boolean; startedAs: 'guest' | 'member' | 'legacy' }>;
}
export type AccountCallback = { present: false; cleanUrl: string }
  | { present: true; cleanUrl: string; code: string | null };

export class AccountClientError extends Error {
  constructor(readonly code: string, message: string, readonly status = 0) {
    super(message); this.name = 'AccountClientError';
  }
}
const messages: Readonly<Record<string, string>> = {
  INVALID_AUTH_INPUT: 'Use a valid email address and a password between 12 and 128 characters.',
  AUTH_INVALID_CREDENTIALS: 'The email or password does not match. Please try again.',
  AUTH_EMAIL_UNVERIFIED: 'Confirm your email address before signing in. Open the confirmation link in the browser where you requested it.',
  AUTH_SESSION_REQUIRED: 'Sign in to reconnect your station.',
  AUTH_SESSION_INVALID: 'Your sign-in has expired. Sign in again to reconnect your station.',
  AUTH_PROVIDER_PROOF_REQUIRED: 'Sign in again to reconnect your profile. Your saved puzzles and waiting guesses stay here.',
  AUTH_UNAVAILABLE: 'Account sign-in is temporarily unavailable. Your guest puzzle stays saved.',
  AUTH_PROVIDER_UNAVAILABLE: 'That sign-in provider is unavailable. Continue with email.',
  AUTH_RATE_LIMITED: 'Please wait a little before trying this again.',
  AUTH_LINK_INVALID: 'This sign-in link is invalid or has already been used. Start again.',
  AUTH_FLOW_EXPIRED: 'Complete sign-in in the browser where you started it, or request a new link here.',
  AUTH_RECOVERY_REQUIRED: 'Request a new password-reset email before changing your password.',
  ACCOUNT_UNAVAILABLE: 'Account sign-in is not available on this station yet.',
  RATE_LIMITED: 'The station is busy. Please wait a moment and try again.',
  SESSION_REQUIRED: 'Your player session could not be found. Reload the page to reconnect.',
  SAME_ACCOUNT_REQUIRED: 'Use the same station account to save your waiting guesses. No guesses have been discarded.',
  ACCOUNT_DELETE_CONFIRMATION_REQUIRED: 'Type DELETE to confirm permanent account deletion.',
  ACCOUNT_PRIVACY_SCOPE_CHANGED: 'Your account scope changed. Reopen Your data before continuing.',
  ACCOUNT_PRIVACY_SCOPE_INVALID: 'Reopen Your data before continuing.',
};
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function privacyScope(value:unknown):value is AccountPrivacyScope{return value==='member'||value==='unclaimed-account';}
function scopedOutcome(value:Record<string,unknown>,expected:AccountPrivacyScope):void{
  if(value.privacyScope!==expected||typeof value.preserveGuestInstallation!=='boolean'||value.preserveGuestInstallation!==(expected==='unclaimed-account'))invalidResponse();
}
function invalidResponse(): never {
  throw new AccountClientError('INVALID_RESPONSE', 'The station returned an unreadable account update. Please try again.');
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
}
function counter(value: unknown): value is number { return Number.isSafeInteger(value) && (value as number) >= 0; }
function mapping(value: unknown, allowBlank = false): value is Record<string, string> {
  return record(value) && Object.keys(value).length <= 26
    && Object.entries(value).every(([key, letter]) => /^[A-Z]$/.test(key) && typeof letter === 'string'
      && (allowBlank ? /^[A-Z]?$/.test(letter) : /^[A-Z]$/.test(letter)));
}
/** Rebuild the download from the public export contract. Never copy extra server fields. */
function accountData(value: unknown): AccountDataExport {
  if (!record(value) || value.format !== 'ghost-signal-account' || value.version !== 1 || !timestamp(value.exportedAt)
    || !record(value.account) || !record(value.stats) || !Array.isArray(value.puzzles) || value.puzzles.length > 100000) return invalidResponse();
  const account = value.account, stats = value.stats;
  if (typeof account.email !== 'string' || account.email.length > 254 || !account.email.includes('@')
    || (account.displayName !== null && (typeof account.displayName !== 'string' || !/^[A-Za-z0-9 _-]{3,20}$/.test(account.displayName)))
    || !timestamp(account.createdAt) || !Array.isArray(account.providers) || account.providers.length > 16
    || account.providers.some(provider => typeof provider !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(provider))) return invalidResponse();
  const fields = ['currentStreak', 'longestStreak', 'cleanStreak', 'longestCleanStreak', 'totalPlayed', 'totalSolved', 'totalFailed', 'cleanSolves'] as const;
  if (fields.some(field => !counter(stats[field])) || !Array.isArray(stats.weeklyActivity) || stats.weeklyActivity.length !== 7
    || stats.weeklyActivity.some(day => typeof day !== 'boolean')) return invalidResponse();
  const puzzles: AccountDataExport['puzzles'] = value.puzzles.map(puzzle => {
    if (!record(puzzle) || typeof puzzle.puzzleId !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(puzzle.puzzleId)
      || !timestamp(puzzle.puzzleId) || new Date(puzzle.puzzleId).toISOString().slice(0, 10) !== puzzle.puzzleId
      || !counter(puzzle.revision) || !mapping(puzzle.mappings, true) || !mapping(puzzle.lockedMappings)
      || typeof puzzle.hintUsed !== 'boolean' || typeof puzzle.clueRevealed !== 'boolean'
      || !['in_progress', 'solved', 'failed'].includes(String(puzzle.status)) || !counter(puzzle.elapsedSeconds)
      || !counter(puzzle.mistakes) || puzzle.mistakes > 5 || !Array.isArray(puzzle.wrongGuesses)
      || puzzle.wrongGuesses.length !== puzzle.mistakes || new Set(puzzle.wrongGuesses).size !== puzzle.wrongGuesses.length
      || puzzle.wrongGuesses.some(pair => typeof pair !== 'string' || !/^[A-Z]{2}$/.test(pair))
      || !record(puzzle.feedback) || Object.keys(puzzle.feedback).length > 26
      || Object.entries(puzzle.feedback).some(([cipher, entry]) => !/^[A-Z]$/.test(cipher) || !record(entry)
        || typeof entry.value !== 'string' || !/^[A-Z]$/.test(entry.value) || typeof entry.correct !== 'boolean')
      || (puzzle.activeMilliseconds !== null && !counter(puzzle.activeMilliseconds)) || typeof puzzle.timingVerified !== 'boolean'
      || !['guest', 'member', 'legacy'].includes(String(puzzle.startedAs))
      || [puzzle.updatedAt, puzzle.solvedAt, puzzle.failedAt, puzzle.startedAt].some(date => date !== null && !timestamp(date))) return invalidResponse();
    const feedback: Record<string, { value: string; correct: boolean }> = {};
    for (const [cipher, entry] of Object.entries(puzzle.feedback)) {
      const checked = entry as { value: string; correct: boolean };
      feedback[cipher] = { value: checked.value, correct: checked.correct };
    }
    return { puzzleId: puzzle.puzzleId, revision: puzzle.revision, mappings: { ...puzzle.mappings }, lockedMappings: { ...puzzle.lockedMappings },
      hintUsed: puzzle.hintUsed, clueRevealed: puzzle.clueRevealed, status: puzzle.status as 'in_progress' | 'solved' | 'failed',
      elapsedSeconds: puzzle.elapsedSeconds, updatedAt: puzzle.updatedAt as string | null, solvedAt: puzzle.solvedAt as string | null,
      failedAt: puzzle.failedAt as string | null, mistakes: puzzle.mistakes, startedAt: puzzle.startedAt as string | null,
      wrongGuesses: [...puzzle.wrongGuesses] as string[], feedback, activeMilliseconds: puzzle.activeMilliseconds as number | null,
      timingVerified: puzzle.timingVerified, startedAs: puzzle.startedAs as 'guest' | 'member' | 'legacy' };
  });
  return { format: 'ghost-signal-account', version: 1, exportedAt: value.exportedAt,
    account: { email: account.email, displayName: account.displayName as string | null, createdAt: account.createdAt, providers: [...account.providers] as string[] },
    stats: { currentStreak: stats.currentStreak as number, longestStreak: stats.longestStreak as number, cleanStreak: stats.cleanStreak as number,
      longestCleanStreak: stats.longestCleanStreak as number, totalPlayed: stats.totalPlayed as number, totalSolved: stats.totalSolved as number,
      totalFailed: stats.totalFailed as number, cleanSolves: stats.cleanSolves as number, weeklyActivity: [...stats.weeklyActivity] as boolean[] }, puzzles };
}
export function needsAccountSignIn(error: unknown): boolean {
  const code = record(error) ? error.code : error instanceof Error && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && ['AUTH_SESSION_REQUIRED', 'AUTH_SESSION_INVALID', 'AUTH_PROVIDER_PROOF_REQUIRED', 'ACCOUNT_SESSION_REQUIRED', 'AUTH_RECOVERY_REQUIRED', 'PLAYER_CHANGED'].includes(code);
}

/** Consume only our static-root callback and remove its one-use code immediately. */
export function readAccountCallback(href: string): AccountCallback {
  const url = new URL(href);
  const query = url.searchParams;
  const fragment = new URLSearchParams(url.hash.slice(1));
  const authFragment = ['access_token', 'refresh_token', 'error', 'error_code'].some(key => fragment.has(key));
  const present = query.has('auth') || query.has('code') || query.has('error_code') || authFragment;
  if (!present) return { present: false, cleanUrl: url.pathname + url.search + url.hash };
  const marker = query.getAll('auth'), codes = query.getAll('code');
  const allowed = new Set(['auth', 'code', 'error', 'error_code', 'error_description']);
  let knownParameters = true;
  query.forEach((_, key) => { if (!allowed.has(key)) knownParameters = false; });
  const valid = url.pathname === '/' && marker.length === 1 && marker[0] === 'callback'
    && codes.length === 1 && /^[A-Za-z0-9._~-]{8,2048}$/.test(codes[0])
    && knownParameters && !query.has('error') && !query.has('error_code') && !authFragment && url.hash === '';
  const code = valid ? codes[0] : null;
  for (const key of allowed) query.delete(key);
  if (authFragment) url.hash = '';
  // Error details from email providers are never reflected in the interface.
  return { present: true, cleanUrl: url.pathname + url.search + url.hash, code };
}

export class AccountClient {
  constructor(private readonly fetchImpl: AccountFetch = (path, init) => fetch(path, init)) {}

  private async request(path: string, body?: unknown, signal?: AbortSignal, accountKey?: string): Promise<Record<string, unknown>> {
    const abort = new AbortController();
    const cancel = () => abort.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) abort.abort();
    const timeout = setTimeout(cancel, 15_000);
    try {
      const response = await this.fetchImpl(path, {
        method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', mode: 'same-origin',
        referrerPolicy: 'strict-origin',
        cache: 'no-store', signal: abort.signal,
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json', ...(accountKey ? { 'X-Ghost-Account': accountKey } : {}) }, body: JSON.stringify(body) }),
      });
      let value: unknown;
      try { value = await response.json(); } catch { return invalidResponse(); }
      if (signal?.aborted) throw new AccountClientError('CANCELLED', 'Account update cancelled.');
      if (!response.ok) {
        const error = record(value) && record(value.error) ? value.error : null;
        const code = typeof error?.code === 'string' ? error.code : 'ACCOUNT_ERROR';
        const message = code === 'SAME_ACCOUNT_REQUIRED' && path.startsWith('/api/account/')
          ? 'Your sign-in changed. Reopen your profile before managing your data.'
          : messages[code] ?? 'The account request could not be completed. Please try again.';
        throw new AccountClientError(code, message, response.status);
      }
      if (!record(value)) return invalidResponse();
      return value;
    } catch (error) {
      if (error instanceof AccountClientError) throw error;
      if (signal?.aborted) throw new AccountClientError('CANCELLED', 'Account update cancelled.');
      throw new AccountClientError('NETWORK_ERROR', path === '/api/account/delete'
        ? 'We couldn’t confirm deletion. Reload the page to check your account before trying again.'
        : 'The connection was interrupted. Please try again or reopen your account.');
    } finally {
      clearTimeout(timeout); signal?.removeEventListener('abort', cancel);
    }
  }

  async session(signal?: AbortSignal): Promise<AccountSession> {
    const { account } = await this.request('/api/auth/session', undefined, signal);
    if (!record(account) || typeof account.signedIn !== 'boolean' || typeof account.recovery !== 'boolean'
      || (account.email !== null && (typeof account.email !== 'string' || account.email.length > 254))
      || (!account.signedIn && (account.email !== null || account.recovery))
      || (account.signedIn && (typeof account.accountKey !== 'string' || !/^[a-f0-9]{64}$/.test(account.accountKey)))
      || (!account.signedIn && account.accountKey !== undefined)) return invalidResponse();
    if(account.privacyScope!==undefined&&(!account.signedIn||account.recovery||!privacyScope(account.privacyScope)))return invalidResponse();
    return { signedIn: account.signedIn, email: account.email, recovery: account.recovery,
      accountKey: account.signedIn ? account.accountKey as string : null,...(account.privacyScope===undefined?{}:{privacyScope:account.privacyScope as AccountPrivacyScope}) };
  }
  async enabled(signal?: AbortSignal): Promise<boolean> {
    return (await this.configuration(signal)).enabled;
  }
  async configuration(signal?: AbortSignal): Promise<AccountConfiguration> {
    const { account } = await this.request('/api/account/config', undefined, signal);
    if (!record(account) || typeof account.enabled !== 'boolean') return invalidResponse();
    if(account.scopedPrivacy!==undefined&&typeof account.scopedPrivacy!=='boolean')return invalidResponse();
    if(account.scopedPrivacy===true&&!account.enabled)return invalidResponse();
    return {enabled:account.enabled,scopedPrivacy:account.scopedPrivacy===true};
  }
  async providers(signal?: AbortSignal): Promise<AccountProviders> {
    const { providers } = await this.request('/api/auth/providers', undefined, signal);
    if (!record(providers) || typeof providers.google !== 'boolean' || typeof providers.apple !== 'boolean') return invalidResponse();
    return { google: providers.google, apple: providers.apple };
  }
  async oauth(provider: AccountProvider, signal?: AbortSignal): Promise<AccountProviderRedirect> {
    if (provider !== 'google' && provider !== 'apple') throw new AccountClientError('INVALID_AUTH_INPUT', 'Choose an available sign-in provider.');
    await this.ensurePlayer(signal);
    const result = await this.request('/api/auth/oauth', { provider }, signal);
    // Never navigate to a provider/server-selected absolute URL in the browser.
    // The continuation validates encrypted PKCE state before its own redirect.
    if (result.status !== 'redirect' || result.authorizationUrl !== '/api/auth/oauth/redirect') return invalidResponse();
    return '/api/auth/oauth/redirect';
  }
  /** Exact proof repair only. The server captures the existing installation;
   * this request never allocates or links a game session before sign-in. */
  async directGoogleProofStart(signal?: AbortSignal, expectedAccountKey?: string): Promise<AccountProviderRedirect> {
    if (expectedAccountKey !== undefined && !/^[a-f0-9]{64}$/.test(expectedAccountKey))
      throw new AccountClientError('SAME_ACCOUNT_REQUIRED', messages.SAME_ACCOUNT_REQUIRED);
    const result = await this.request('/api/auth/oauth', { provider: 'google', purpose: 'reconnect' }, signal, expectedAccountKey);
    if (result.status !== 'redirect' || result.authorizationUrl !== '/api/auth/oauth/redirect') return invalidResponse();
    return '/api/auth/oauth/redirect';
  }
  private async expect(path: string, body: unknown, status: string, signal?: AbortSignal): Promise<void> {
    if ((await this.request(path, body, signal)).status !== status) return invalidResponse();
  }
  signup(email: string, password: string, signal?: AbortSignal): Promise<void> {
    return this.expect('/api/auth/signup', { email: email.trim(), password }, 'verification_sent', signal);
  }
  login(email: string, password: string, signal?: AbortSignal): Promise<void> {
    return this.expect('/api/auth/login', { email: email.trim(), password }, 'signed_in', signal);
  }
  recovery(email: string, signal?: AbortSignal): Promise<void> {
    return this.expect('/api/auth/recovery', { email: email.trim() }, 'recovery_sent', signal);
  }
  async verify(code: string, signal?: AbortSignal): Promise<'signed_in' | 'password_required'> {
    if (!/^[A-Za-z0-9._~-]{8,2048}$/.test(code)) throw new AccountClientError('AUTH_LINK_INVALID', messages.AUTH_LINK_INVALID);
    const value = (await this.request('/api/auth/verify', { code }, signal)).status;
    if (value !== 'signed_in' && value !== 'password_required') return invalidResponse();
    return value;
  }
  password(password: string, signal?: AbortSignal): Promise<void> {
    return this.expect('/api/auth/password', { password }, 'password_updated', signal);
  }
  async exportData(expectedAccountKey: string, signal?: AbortSignal, expectedScope?:AccountPrivacyScope): Promise<AccountDataExport> {
    if (!/^[a-f0-9]{64}$/.test(expectedAccountKey)) throw new AccountClientError('SAME_ACCOUNT_REQUIRED', messages.SAME_ACCOUNT_REQUIRED);
    if(expectedScope!==undefined&&!privacyScope(expectedScope))return invalidResponse();
    const result=await this.request('/api/account/export', expectedScope?{expectedScope}:{}, signal, expectedAccountKey);
    if(expectedScope)scopedOutcome(result,expectedScope);
    return accountData(result.export);
  }
  async deleteAccount(confirmation: string, expectedAccountKey: string, signal?: AbortSignal, expectedScope?:AccountPrivacyScope): Promise<AccountDeletionOutcome> {
    if (confirmation !== 'DELETE') return Promise.reject(new AccountClientError('ACCOUNT_DELETE_CONFIRMATION_REQUIRED', messages.ACCOUNT_DELETE_CONFIRMATION_REQUIRED));
    if (!/^[a-f0-9]{64}$/.test(expectedAccountKey)) throw new AccountClientError('SAME_ACCOUNT_REQUIRED', messages.SAME_ACCOUNT_REQUIRED);
    if(expectedScope!==undefined&&!privacyScope(expectedScope))return invalidResponse();
    const result=await this.request('/api/account/delete', { confirmation,...(expectedScope?{expectedScope}:{}) }, signal, expectedAccountKey);
    if(result.status!=='deleted')return invalidResponse();
    if(expectedScope){scopedOutcome(result,expectedScope);return{privacyScope:expectedScope,preserveGuestInstallation:expectedScope==='unclaimed-account',accountKey:expectedAccountKey};}
    // Never let a legacy caller turn an unexpected Auth-only success into the
    // destructive member UI cleanup. Guarded servers refuse this before erase.
    if(result.preserveGuestInstallation!==undefined&&result.preserveGuestInstallation!==false)return invalidResponse();
    if(result.privacyScope!==undefined&&result.privacyScope!=='member')return invalidResponse();
    return{privacyScope:'member',preserveGuestInstallation:false,accountKey:expectedAccountKey};
  }
  async linkPlayer(signal?: AbortSignal, accountKey?: string): Promise<void> {
    if (accountKey !== undefined && !/^[a-f0-9]{64}$/.test(accountKey)) throw new AccountClientError('SAME_ACCOUNT_REQUIRED', messages.SAME_ACCOUNT_REQUIRED);
    await this.ensurePlayer(signal, accountKey);
    const { player } = await this.request('/api/player/sign-in', {}, signal, accountKey);
    if (!record(player) || player.kind !== 'member') return invalidResponse();
  }
  async logout(signal?: AbortSignal): Promise<void> {
    await this.ensurePlayer(signal);
    await this.clearAuthentication(signal);
    const { player } = await this.request('/api/player/sign-out', {}, signal);
    if (!record(player) || player.kind !== 'guest') return invalidResponse();
  }
  clearAuthentication(signal?: AbortSignal): Promise<void> {
    return this.expect('/api/auth/logout', {}, 'signed_out', signal);
  }
  private async ensurePlayer(signal?: AbortSignal, accountKey?: string): Promise<void> {
    const session = await this.request('/api/session', {}, signal, accountKey);
    if (typeof session.expiresAt !== 'string' || !Number.isFinite(Date.parse(session.expiresAt))
      || typeof session.existingSession !== 'boolean') return invalidResponse();
  }
}
