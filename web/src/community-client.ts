// Public community API only. No credentials, provider IDs or puzzle answers.
export type CommunityFetch = (path: string, init?: RequestInit) => Promise<Response>;
export interface StationStats {
  currentStreak: number; longestStreak: number; cleanStreak: number; longestCleanStreak: number;
  weeklyActivity: boolean[]; totalPlayed: number; totalSolved: number; totalFailed: number; cleanSolves: number;
}
export interface StationProfile {
  displayName: string | null; kind: 'guest' | 'member'; stats: StationStats; serverDate: string;
  suggestedDisplayName?: string | null;
}
export interface BoardEntry {
  rank: number; displayName: string; puzzleId: string; mistakes: number;
  elapsedSeconds: number; hintUsed: boolean; solvedAt: string; isYou: boolean;
  imported?: true;
}
export interface StationBoard {
  puzzleId: string; ranking: 'accuracy' | 'fastest'; entries: BoardEntry[];
  yourEntry: BoardEntry | null; serverDate: string; totalEntries: number;
}
export type RankingReason = 'member_at_start' | 'guest_start' | 'legacy' | 'not_started' | 'timing_unverified';
export interface ResultDistribution {
  mistakes: number; population: number;
  bins: Array<{ fromSeconds: number; toSeconds: number; count: number }>;
}
export interface ResultPeer {
  displayName: string; elapsedSeconds: number; mistakes: number; hintUsed: boolean; imported?: true;
}
export interface ResultComparison {
  population: number; better: number; tied: number; worse: number;
  percentile: number | null; placement: number | null; cohort: 'ranked_accounts';
  distribution: ResultDistribution;
  /** All other public finishers on small boards. Older servers send aggregate data only. */
  peers?: ResultPeer[];
}
export interface StationResult {
  puzzleId: string; serverDate: string; ranking: 'accuracy' | 'fastest';
  result: {
    status: 'not_started' | 'in_progress' | 'solved' | 'failed';
    elapsedSeconds: number; mistakes: number; hintUsed: boolean;
    ranking: { eligible: boolean; reason: RankingReason; published: boolean; imported?: true };
    comparison: ResultComparison | null;
  };
}
export interface AccountConfiguration { enabled: boolean }
/** One fresh response; rejected sections contain only locally worded errors. */
export interface StationView {
  view: 'leaderboard' | 'results';
  board: PromiseSettledResult<StationBoard> | null;
  player: PromiseSettledResult<StationProfile>;
  result: PromiseSettledResult<StationResult>;
  account: PromiseSettledResult<AccountConfiguration>;
}
export interface StationViewOptions {
  purpose?: 'leaderboard' | 'results';
  /** A scheduling hint for old-server fallback, never an identity assertion. */
  knownMember?: boolean;
  accountKey?: string;
}
export type ArchiveAttemptStatus = 'started' | 'solved' | 'lost';
export interface StationHistory {
  serverDate: string; kind: 'guest' | 'member';
  attempts: Array<{ puzzleId: string; status: ArchiveAttemptStatus }>;
}

export class CommunityClientError extends Error {
  constructor(readonly code: string, message: string, readonly status = 0) {
    super(message); this.name = 'CommunityClientError';
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function integer(value: unknown): value is number { return Number.isSafeInteger(value) && (value as number) >= 0; }
function date(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}
function name(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9 _-]{3,20}$/.test(value);
}
function malformed(): never { throw new CommunityClientError('INVALID_RESPONSE', 'The station returned an unreadable update. Please try again.'); }

function profile(value: unknown): StationProfile {
  if (!record(value) || (value.displayName !== null && !name(value.displayName))
    || (value.kind !== 'guest' && value.kind !== 'member') || !date(value.serverDate) || !record(value.stats)) return malformed();
  if (value.suggestedDisplayName !== undefined && (value.kind !== 'member' || value.displayName !== null
    || (value.suggestedDisplayName !== null && !name(value.suggestedDisplayName)))) return malformed();
  const stats = value.stats;
  const fields = ['currentStreak', 'longestStreak', 'cleanStreak', 'longestCleanStreak', 'totalPlayed', 'totalSolved', 'totalFailed', 'cleanSolves'] as const;
  if (fields.some(field => !integer(stats[field])) || !Array.isArray(stats.weeklyActivity)
    || stats.weeklyActivity.length !== 7 || stats.weeklyActivity.some(day => typeof day !== 'boolean')) return malformed();
  return {
    displayName: value.displayName, kind: value.kind, serverDate: value.serverDate,
    ...(value.suggestedDisplayName === undefined ? {} : { suggestedDisplayName: value.suggestedDisplayName as string | null }),
    stats: {
      currentStreak: stats.currentStreak as number, longestStreak: stats.longestStreak as number,
      cleanStreak: stats.cleanStreak as number, longestCleanStreak: stats.longestCleanStreak as number,
      totalPlayed: stats.totalPlayed as number, totalSolved: stats.totalSolved as number,
      totalFailed: stats.totalFailed as number, cleanSolves: stats.cleanSolves as number,
      weeklyActivity: [...stats.weeklyActivity] as boolean[],
    },
  };
}

function entry(value: unknown, puzzleId: string, own = false): BoardEntry {
  if (!record(value) || !integer(value.rank) || value.rank === 0 || !name(value.displayName)
    || value.puzzleId !== puzzleId || !integer(value.mistakes) || value.mistakes > 5
    || !integer(value.elapsedSeconds) || value.elapsedSeconds > 604800 || typeof value.hintUsed !== 'boolean'
    || typeof value.solvedAt !== 'string' || !Number.isFinite(Date.parse(value.solvedAt))
    || (!own && typeof value.isYou !== 'boolean') || (value.imported !== undefined && value.imported !== true)) return malformed();
  return { rank: value.rank, displayName: value.displayName, puzzleId, mistakes: value.mistakes,
    elapsedSeconds: value.elapsedSeconds, hintUsed: value.hintUsed, solvedAt: value.solvedAt,
    isYou: own || value.isYou === true, ...(value.imported === true ? { imported: true as const } : {}) };
}

function board(value: unknown, puzzleId: string): StationBoard {
  if (!record(value) || value.puzzleId !== puzzleId || (value.ranking !== 'accuracy' && value.ranking !== 'fastest')
    || !date(value.serverDate) || !Array.isArray(value.entries) || value.entries.length > 100
    || !integer(value.totalEntries) || value.totalEntries < value.entries.length) return malformed();
  return { puzzleId, ranking: value.ranking, serverDate: value.serverDate, totalEntries: value.totalEntries,
    entries: value.entries.map(value => entry(value, puzzleId)),
    yourEntry: value.yourEntry === null ? null : entry(value.yourEntry, puzzleId, true) };
}

function comparison(value: unknown, mistakes: number): ResultComparison {
  if (!record(value) || value.cohort !== 'ranked_accounts'
    || !integer(value.population) || !integer(value.better) || !integer(value.tied) || !integer(value.worse)
    || value.better + value.tied + value.worse !== value.population
    || (value.population === 0 ? value.percentile !== null || value.placement !== null
      : !integer(value.percentile) || value.percentile !== Math.floor(100 * value.worse / value.population)
        || !integer(value.placement) || value.placement < 1 || value.placement > value.better + 1)
    || !record(value.distribution)) return malformed();
  const distribution = value.distribution;
  if (distribution.mistakes !== mistakes || !integer(distribution.population)
    || distribution.population > value.population || !Array.isArray(distribution.bins)
    || distribution.bins.length > 10) return malformed();
  const bins: ResultDistribution['bins'] = [];
  for (const candidate of distribution.bins) {
    if (!record(candidate) || !integer(candidate.fromSeconds) || !integer(candidate.toSeconds)
      || candidate.toSeconds <= candidate.fromSeconds || candidate.toSeconds > 604801
      || !integer(candidate.count) || candidate.count > distribution.population
      || (bins.length > 0 && bins.at(-1)!.toSeconds !== candidate.fromSeconds)) return malformed();
    bins.push({ fromSeconds: candidate.fromSeconds, toSeconds: candidate.toSeconds, count: candidate.count });
  }
  if (bins.reduce((total, bin) => total + bin.count, 0) !== distribution.population
    || (distribution.population > 0 && bins.length === 0)) return malformed();
  let peers: ResultPeer[] | undefined;
  if (value.peers !== undefined) {
    if (!Array.isArray(value.peers) || value.peers.length !== value.population || value.peers.length > 4) return malformed();
    peers = value.peers.map((peer: unknown) => {
      if (!record(peer) || !name(peer.displayName) || !integer(peer.elapsedSeconds) || peer.elapsedSeconds > 604800
        || !integer(peer.mistakes) || peer.mistakes >= 5 || typeof peer.hintUsed !== 'boolean'
        || (peer.imported !== undefined && peer.imported !== true)) return malformed();
      return { displayName: peer.displayName, elapsedSeconds: peer.elapsedSeconds, mistakes: peer.mistakes,
        hintUsed: peer.hintUsed, ...(peer.imported === true ? { imported: true as const } : {}) };
    });
    const tier = peers.filter(peer => peer.mistakes === mistakes);
    if (new Set(peers.map(peer => peer.displayName.toLowerCase())).size !== peers.length || tier.length !== distribution.population
      || bins.some(bin => tier.filter(peer => peer.elapsedSeconds >= bin.fromSeconds && peer.elapsedSeconds < bin.toSeconds).length !== bin.count)) return malformed();
  }
  return {
    population: value.population, better: value.better, tied: value.tied, worse: value.worse,
    percentile: value.percentile as number | null, placement: value.placement as number | null,
    cohort: 'ranked_accounts', distribution: { mistakes, population: distribution.population, bins },
    ...(peers === undefined ? {} : { peers }),
  };
}

export function parseStationResult(value: unknown, puzzleId: string): StationResult {
  if (!date(puzzleId) || !record(value) || value.puzzleId !== puzzleId || !date(value.serverDate)
    || (value.ranking !== 'accuracy' && value.ranking !== 'fastest') || !record(value.result)) return malformed();
  const result = value.result, ranking = result.ranking;
  if (!['not_started', 'in_progress', 'solved', 'failed'].includes(String(result.status))
    || !integer(result.elapsedSeconds) || result.elapsedSeconds > 604800
    || !integer(result.mistakes) || result.mistakes > 5 || typeof result.hintUsed !== 'boolean'
    || !record(ranking) || typeof ranking.eligible !== 'boolean' || typeof ranking.published !== 'boolean'
    || !['member_at_start', 'guest_start', 'legacy', 'not_started', 'timing_unverified'].includes(String(ranking.reason))
    || ((result.status === 'not_started') !== (ranking.reason === 'not_started'))
    || (ranking.reason === 'not_started' && (ranking.eligible || ranking.published))
    || (ranking.imported !== undefined && (ranking.imported !== true || result.status !== 'solved' || ranking.reason === 'member_at_start'))
    || (ranking.published && (!ranking.eligible || result.status !== 'solved'))
    || (result.comparison !== null && result.status !== 'solved')) return malformed();
  return {
    puzzleId, serverDate: value.serverDate, ranking: value.ranking,
    result: {
      status: result.status as StationResult['result']['status'], elapsedSeconds: result.elapsedSeconds,
      mistakes: result.mistakes, hintUsed: result.hintUsed,
      ranking: { eligible: ranking.eligible, reason: ranking.reason as RankingReason, published: ranking.published,
        ...(ranking.imported === true ? { imported: true as const } : {}) },
      comparison: result.comparison === null ? null : comparison(result.comparison, result.mistakes),
    },
  };
}

const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  INVALID_STATION_NAME: 'Choose another station name. Use 3–20 letters, numbers, spaces, underscores or hyphens.',
  NAME_UNAVAILABLE: 'That station name is already in use. Try another.',
  NAME_RATE_LIMIT: 'You’ve changed your station name a few times. Please try again tomorrow.',
  SESSION_REQUIRED: 'Your player session could not be found. Reload the page to reconnect.',
  ACCOUNT_SESSION_REQUIRED: 'Sign in again to reconnect your station.',
  PLAYER_CHANGED: 'Your station changed in another tab. Reload the page to reconnect.',
  PUZZLE_UNAVAILABLE: 'This transmission’s leaderboard is not available.',
  RATE_LIMITED: 'The station is busy. Please wait a moment and try again.',
};

const VIEW_ERROR_STATUS: Readonly<Record<string, number>> = {
  SESSION_REQUIRED: 401, ACCOUNT_SESSION_REQUIRED: 401, COMMUNITY_UNAVAILABLE: 503,
};
function section<T>(value: unknown, parse: (value: unknown) => T): PromiseSettledResult<T> {
  if (!record(value)) return malformed();
  if (value.status === 'fulfilled') {
    if (!Object.hasOwn(value, 'value') || Object.hasOwn(value, 'error')) return malformed();
    return { status: 'fulfilled', value: parse(value.value) };
  }
  if (value.status !== 'rejected' || Object.hasOwn(value, 'value') || !record(value.error)
    || typeof value.error.code !== 'string' || !Object.hasOwn(VIEW_ERROR_STATUS, value.error.code)
    || value.error.status !== VIEW_ERROR_STATUS[value.error.code]) return malformed();
  return { status: 'rejected', reason: new CommunityClientError(value.error.code,
    ERROR_MESSAGES[value.error.code] ?? 'The station could not load this update. Please try again.', value.error.status as number) };
}

function stationView(value: Record<string, unknown>, puzzleId: string, view: 'leaderboard' | 'results'): StationView {
  if (value.puzzleId !== puzzleId || !date(value.serverDate) || puzzleId > value.serverDate
    || value.view !== view || (view === 'results' ? value.board !== null : value.board === null)
    || (value.ranking !== 'accuracy' && value.ranking !== 'fastest')
    || !record(value.account) || typeof value.account.enabled !== 'boolean') return malformed();
  const checked = <T extends { serverDate: string; ranking?: string }>(parsed: T): T => {
    if (parsed.serverDate !== value.serverDate || parsed.ranking !== undefined && parsed.ranking !== value.ranking) return malformed();
    return parsed;
  };
  const parsed: StationView = {
    view, board: view === 'results' ? null : section(value.board, candidate => checked(board(candidate, puzzleId))),
    player: section(value.player, candidate => checked(profile(candidate))),
    result: section(value.result, candidate => checked(parseStationResult(candidate, puzzleId))),
    account: { status: 'fulfilled', value: { enabled: value.account.enabled } },
  };
  const denied = [parsed.player, parsed.result].filter(section => section.status === 'rejected'
    && section.reason instanceof CommunityClientError && section.reason.status === 401);
  if (denied.length) {
    if (parsed.player.status !== 'rejected' || parsed.result.status !== 'rejected'
      || !(parsed.player.reason instanceof CommunityClientError) || !(parsed.result.reason instanceof CommunityClientError)
      || parsed.player.reason.status !== 401 || parsed.player.reason.code !== parsed.result.reason.code
      || parsed.board?.status === 'fulfilled' && (parsed.board.value.yourEntry !== null || parsed.board.value.entries.some(entry => entry.isYou))) return malformed();
  }
  return parsed;
}

export class CommunityClient {
  private legacyViews = false;
  constructor(private readonly fetchImpl: CommunityFetch = (path, init) => fetch(path, init)) {}

  private async request(path: string, body?: unknown, signal?: AbortSignal, accountKey?: string): Promise<Record<string, unknown>> {
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) abort.abort();
    const timeout = setTimeout(() => abort.abort(), 12_000);
    try {
      const headers: Record<string, string> = {};
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (accountKey !== undefined) headers['X-Ghost-Account'] = accountKey;
      const response = await this.fetchImpl(path, {
        method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', mode: 'same-origin',
        referrerPolicy: 'strict-origin',
        cache: 'no-store', signal: abort.signal,
        ...(Object.keys(headers).length ? { headers } : {}),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      let data: unknown;
      try { data = await response.json(); } catch { return malformed(); }
      if (!response.ok) {
        const error = record(data) && record(data.error) ? data.error : null;
        const code = typeof error?.code === 'string' ? error.code : 'COMMUNITY_UNAVAILABLE';
        throw new CommunityClientError(code, ERROR_MESSAGES[code] ?? 'The station could not load this update. Please try again.', response.status);
      }
      if (!record(data)) return malformed();
      return data;
    } catch (error) {
      if (error instanceof CommunityClientError) throw error;
      if (signal?.aborted) throw new CommunityClientError('CANCELLED', 'Update cancelled.');
      throw new CommunityClientError('NETWORK_ERROR', 'The station could not be reached. Please try again.');
    } finally {
      clearTimeout(timeout); signal?.removeEventListener('abort', onAbort);
    }
  }

  async getProfile(signal?: AbortSignal, accountKey?: string): Promise<StationProfile> {
    return profile((await this.request('/api/player', undefined, signal, accountKey)).player);
  }
  async getHistory(signal?: AbortSignal, accountKey?: string): Promise<StationHistory> {
    const data = await this.request('/api/player/history', undefined, signal, accountKey);
    if (!date(data.serverDate) || (data.kind !== 'guest' && data.kind !== 'member')
      || !Array.isArray(data.attempts) || data.attempts.length > 3660) return malformed();
    const serverDate = data.serverDate;
    const seen = new Set<string>();
    const attempts = data.attempts.map(value => {
      if (!record(value) || !date(value.puzzleId) || value.puzzleId >= serverDate
        || seen.has(value.puzzleId) || typeof value.status !== 'string'
        || !['started', 'solved', 'lost'].includes(value.status)) return malformed();
      seen.add(value.puzzleId);
      return { puzzleId: value.puzzleId, status: value.status as ArchiveAttemptStatus };
    });
    return { serverDate: data.serverDate, kind: data.kind, attempts };
  }
  async setName(displayName: string, signal?: AbortSignal, accountKey?: string): Promise<StationProfile> {
    return profile((await this.request('/api/player/name', { displayName }, signal, accountKey)).player);
  }
  async getBoard(puzzleId: string, signal?: AbortSignal): Promise<StationBoard> {
    if (!date(puzzleId)) throw new CommunityClientError('INVALID_PUZZLE', 'Choose a valid transmission.');
    const data = await this.request(`/api/leaderboard/${encodeURIComponent(puzzleId)}`, undefined, signal);
    return board(data, puzzleId);
  }
  async getView(puzzleId: string, signal?: AbortSignal, options: StationViewOptions = {}): Promise<StationView> {
    if (!date(puzzleId)) throw new CommunityClientError('INVALID_PUZZLE', 'Choose a valid transmission.');
    const cancelled = () => { if (signal?.aborted) throw new CommunityClientError('CANCELLED', 'Update cancelled.'); };
    const view = options.purpose === 'results' ? 'results' : 'leaderboard';
    cancelled();
    if (!this.legacyViews || options.accountKey !== undefined) {
      try {
        const data = await this.request(`/api/community/${encodeURIComponent(puzzleId)}${view === 'results' ? '/results' : ''}`, undefined, signal, options.accountKey);
        cancelled();
        return stationView(data, puzzleId, view);
      } catch (error) {
        cancelled();
        if (!(error instanceof CommunityClientError)
          || !(error.status === 404 && error.code === 'NOT_FOUND'
            || error.status === 405 && error.code === 'METHOD_NOT_ALLOWED')) throw error;
        // The old independent reads cannot guarantee one asserted owner for
        // their combined snapshot. Never weaken an explicit account assertion.
        if (options.accountKey !== undefined) throw error;
        this.legacyViews = true;
      }
    }
    // Only an explicitly unsupported endpoint uses the previous read paths.
    // Their independent failures and known-member scheduling stay compatible.
    const resultsOnly = view === 'results', knownMember = options.knownMember === true;
    const resultRead = resultsOnly ? Promise.allSettled([this.getResult(puzzleId, signal)]).then(values => values[0]) : null;
    const [boardResult, player, result, configuration] = await Promise.all([
      resultsOnly ? Promise.resolve(null) : Promise.allSettled([this.getBoard(puzzleId, signal)]).then(values => values[0]),
      Promise.allSettled([this.getProfile(signal, options.accountKey)]).then(values => values[0]),
      resultRead ?? Promise.allSettled([this.getResult(puzzleId, signal)]).then(values => values[0]),
      !resultsOnly || knownMember ? Promise.resolve<PromiseSettledResult<AccountConfiguration>>({ status: 'fulfilled', value: { enabled: false } })
        : Promise.allSettled([this.getAccountConfiguration(signal)]).then(values => values[0]),
    ]);
    cancelled();
    let account = configuration;
    if (resultsOnly && knownMember && (player.status !== 'fulfilled' || player.value.kind !== 'member')) {
      [account] = await Promise.allSettled([this.getAccountConfiguration(signal)]);
      cancelled();
    }
    return { view, board: boardResult, player, result, account };
  }
  async getResult(puzzleId: string, signal?: AbortSignal): Promise<StationResult> {
    if (!date(puzzleId)) throw new CommunityClientError('INVALID_PUZZLE', 'Choose a valid transmission.');
    return parseStationResult(await this.request(`/api/results/${encodeURIComponent(puzzleId)}`, undefined, signal), puzzleId);
  }
  async getAccountConfiguration(signal?: AbortSignal): Promise<AccountConfiguration> {
    const { account } = await this.request('/api/account/config', undefined, signal);
    if (!record(account) || typeof account.enabled !== 'boolean') return malformed();
    // Provider setup belongs to its own integration; no secrets or remote script
    // URLs are accepted or executed by the community view.
    return { enabled: account.enabled };
  }
}
