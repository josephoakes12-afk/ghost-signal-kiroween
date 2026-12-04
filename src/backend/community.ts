// Public community rules. Authentication and persistence remain in their adapters.
import { DataSet, RegExpMatcher, englishDataset, englishRecommendedTransformers, pattern } from 'obscenity';
import { ApiError } from './types.js';

const englishNameTerms = englishDataset.build();
const nameMatcher = new RegExpMatcher({
  ...englishNameTerms,
  // Exceptions cover only these spans, never the rest of a submitted name.
  // Keep legitimate names alongside the preset's Scunthorpe/Dickens exceptions.
  whitelistedTerms: [...(englishNameTerms.whitelistedTerms ?? []), 'dickson', 'dickinson', 'penistone', 'shital', 'sanal'],
  ...englishRecommendedTransformers,
});
// A small supplement for UK abuse and explicit harassment the English preset
// does not include. Optional doubled vowels follow the preset's transformers.
const abuseMatcher = new RegExpMatcher({
  ...new DataSet()
    .addPhrase(phrase => phrase.addPattern(pattern`|no[o]nce[e]`))
    .addPhrase(phrase => phrase.addPattern(pattern`|pae[e]do[o]`))
    .addPhrase(phrase => phrase.addPattern(pattern`|pe[e]do[o]`).addWhitelistedTerm('pedometer'))
    .addPhrase(phrase => phrase.addPattern(pattern`|kys[s]|`))
    .addPhrase(phrase => phrase
      .addPattern(pattern`kil[l] yourse[e]l[l]f`)
      .addPattern(pattern`kil[l]yourse[e]l[l]f`)
      .addPattern(pattern`kil[l] yourse[e]if`)
      .addPattern(pattern`kil[l]yourse[e]if`))
    .addPhrase(phrase => phrase
      .addPattern(pattern`|g[g]o[o] die[e]|`)
      .addPattern(pattern`|g[g]o[o]die[e]|`))
    .addPhrase(phrase => phrase
      .addPattern(pattern`he[e]il[l] hitl[l]e[e]r`)
      .addPattern(pattern`he[e]il[l]hitl[l]e[e]r`))
    .build(),
  ...englishRecommendedTransformers,
});
const INVALID_NAME = 'Choose another station name: use 3–20 letters, numbers, spaces, underscores or hyphens, and avoid offensive or official-looking names.';
const DAY_MS = 86_400_000;

export interface StationName {
  displayName: string;
  nameKey: string;
}

function invalidName(): never {
  // Neither the rejected text nor the matched term belongs in API errors/logs.
  throw new ApiError(400, 'INVALID_STATION_NAME', INVALID_NAME);
}

/** A deliberately small character set prevents scripts, links and lookalike names. */
export function validateStationName(input: unknown): StationName {
  if (typeof input !== 'string' || input.length > 256) return invalidName();
  const displayName = input.normalize('NFKC').normalize('NFD')
    .replace(/[\p{M}\p{Cf}]/gu, '')
    .trim().replace(/ +/g, ' ');
  if (!/^[A-Za-z0-9 _-]{3,20}$/.test(displayName) || !/[A-Za-z0-9]/.test(displayName)) return invalidName();
  const nameKey = displayName.toLowerCase();
  const compact = nameKey.replace(/[ _-]/g, '');
  const impersonationWords = nameKey.replace(/[013457]/g, character => (
    ({ '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't' } as Record<string, string>)[character]
  ));
  const impersonationKey = impersonationWords.replace(/[ _-]/g, '');
  const reserved = /admin|moderator|support|officia[il]|ghostsigna[il]|stationstaff|staff|system|builtby2/.test(impersonationKey)
    || /(?:^|[ _-])mod(?:[ _-]|\d|$)/.test(nameKey)
    || /^(?:mod|owner|developer|dev|team)(?:\d+)?$/.test(impersonationKey);
  const words = nameKey.replace(/[ _-]+/g, ' ');
  if (reserved || nameMatcher.hasMatch(displayName) || nameMatcher.hasMatch(compact)
    || abuseMatcher.hasMatch(words) || abuseMatcher.hasMatch(compact)) return invalidName();
  return { displayName, nameKey };
}

export interface CommunityAttempt {
  puzzleId: string;
  solvedAt: string | null;
  failedAt: string | null;
  hintUsed: boolean;
  mistakes: number;
}

export interface PlayerStats {
  currentStreak: number;
  longestStreak: number;
  cleanStreak: number;
  longestCleanStreak: number;
  /** Oldest first: six days ago through today, all in UTC. */
  weeklyActivity: boolean[];
  totalPlayed: number;
  totalSolved: number;
  totalFailed: number;
  cleanSolves: number;
}

interface AttemptOutcome {
  puzzleId: string;
  day: number;
  completedAt: number | null;
  solved: boolean;
  clean: boolean;
}

function dateDay(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value ? parsed / DAY_MS : null;
}

function timestamp(value: string | null): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  if (dateDay(value.slice(0, 10)) === null || Number(value.slice(11, 13)) > 23
    || Number(value.slice(14, 16)) > 59 || Number(value.slice(17, 19)) > 59) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function longestRun(days: ReadonlySet<number>): number {
  let previous = -Infinity;
  let length = 0;
  let longest = 0;
  for (const day of [...days].sort((a, b) => a - b)) {
    length = day === previous + 1 ? length + 1 : 1;
    longest = Math.max(longest, length);
    previous = day;
  }
  return longest;
}

function currentRun(days: ReadonlySet<number>, today: number): number {
  let cursor = days.has(today) ? today : today - 1;
  let count = 0;
  while (days.has(cursor)) { count++; cursor--; }
  return count;
}

/**
 * Finishing today's transmission keeps the daily streak, including a lost attempt.
 * Archive finishes count towards totals but never repair an earlier daily streak.
 */
export function computePlayerStats(attempts: readonly CommunityAttempt[], now: Date): PlayerStats {
  const nowMilliseconds = now.getTime();
  if (!Number.isFinite(nowMilliseconds)) throw new TypeError('A valid current time is required.');
  const today = Math.floor(nowMilliseconds / DAY_MS);
  const outcomes = new Map<string, AttemptOutcome>();
  for (const attempt of attempts) {
    const day = dateDay(attempt.puzzleId);
    if (day === null || day > today) continue;
    const solvedAt = timestamp(attempt.solvedAt);
    const failedAt = timestamp(attempt.failedAt);
    const terminals = [solvedAt, failedAt].filter((value): value is number => (
      value !== null && value >= day * DAY_MS && value <= nowMilliseconds
    ));
    const completedAt = terminals.length ? Math.min(...terminals) : null;
    const solved = completedAt !== null && completedAt === solvedAt && completedAt !== failedAt;
    const outcome: AttemptOutcome = {
      puzzleId: attempt.puzzleId, day, completedAt, solved,
      clean: solved && attempt.hintUsed === false && attempt.mistakes === 0,
    };
    const previous = outcomes.get(attempt.puzzleId);
    // Repeated rows cannot improve a first finished attempt. At an exact tie,
    // use the conservative result so inconsistent input cannot create a win.
    const earlier = previous !== undefined && outcome.completedAt !== null
      && (previous.completedAt === null || outcome.completedAt < previous.completedAt);
    const worseAtTie = previous !== undefined && outcome.completedAt !== null
      && outcome.completedAt === previous.completedAt && ((!outcome.solved && previous.solved)
        || (outcome.solved === previous.solved && !outcome.clean && previous.clean));
    if (!previous || earlier || worseAtTie) {
      outcomes.set(attempt.puzzleId, outcome);
    }
  }
  const finishedDays = new Set<number>();
  const cleanDays = new Set<number>();
  let totalSolved = 0;
  let totalFailed = 0;
  let cleanSolves = 0;
  for (const outcome of outcomes.values()) {
    if (outcome.completedAt === null) continue;
    if (outcome.solved) totalSolved++; else totalFailed++;
    if (outcome.clean) cleanSolves++;
    if (Math.floor(outcome.completedAt / DAY_MS) !== outcome.day) continue;
    finishedDays.add(outcome.day);
    if (outcome.clean) cleanDays.add(outcome.day);
  }
  const todayOutcome = [...outcomes.values()].find(outcome => outcome.day === today);
  // A completed, non-clean today ends this streak immediately. A day still in
  // progress gives the player the rest of today to continue yesterday's streak.
  const cleanStreak = todayOutcome?.completedAt !== null && todayOutcome?.completedAt !== undefined
    && !todayOutcome.clean ? 0 : currentRun(cleanDays, today);
  return {
    currentStreak: currentRun(finishedDays, today),
    longestStreak: longestRun(finishedDays),
    cleanStreak,
    longestCleanStreak: longestRun(cleanDays),
    weeklyActivity: Array.from({ length: 7 }, (_, index) => finishedDays.has(today - 6 + index)),
    totalPlayed: outcomes.size,
    totalSolved, totalFailed, cleanSolves,
  };
}

export type LeaderboardMode = 'accuracy' | 'fastest';
export interface LeaderboardCandidate {
  playerId: string;
  displayName: string;
  puzzleId: string;
  solvedAt: string;
  mistakes: number;
  elapsedSeconds: number;
  hintUsed: boolean;
  imported?: true;
}

export interface PublicLeaderboardEntry {
  rank: number;
  displayName: string;
  puzzleId: string;
  mistakes: number;
  elapsedSeconds: number;
  hintUsed: boolean;
  solvedAt: string;
  imported?: true;
}

/** Hints remain visibly marked. They do not secretly alter the selected ranking. */
export function compareLeaderboardPerformance(
  left: Pick<LeaderboardCandidate, 'mistakes' | 'elapsedSeconds'>,
  right: Pick<LeaderboardCandidate, 'mistakes' | 'elapsedSeconds'>,
  mode: LeaderboardMode = 'accuracy',
): number {
  return mode === 'fastest'
    ? left.elapsedSeconds - right.elapsedSeconds || left.mistakes - right.mistakes
    : left.mistakes - right.mistakes || left.elapsedSeconds - right.elapsedSeconds;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Input is a single puzzle's eligible, server-confirmed solves. Only explicit
 * public fields are copied; IDs, emails, session keys and puzzle answers stay out.
 */
export function rankLeaderboard(
  candidates: readonly LeaderboardCandidate[], mode: LeaderboardMode = 'accuracy',
): PublicLeaderboardEntry[] {
  if (mode !== 'accuracy' && mode !== 'fastest') throw new TypeError('Unknown leaderboard ranking.');
  const valid: LeaderboardCandidate[] = [];
  for (const candidate of candidates) {
    const day = dateDay(candidate.puzzleId);
    const solvedAt = timestamp(candidate.solvedAt);
    if (day === null || solvedAt === null || solvedAt < day * DAY_MS
      || typeof candidate.playerId !== 'string' || candidate.playerId.length === 0
      || !Number.isSafeInteger(candidate.mistakes) || candidate.mistakes < 0 || candidate.mistakes > 5
      || !Number.isSafeInteger(candidate.elapsedSeconds) || candidate.elapsedSeconds < 0
      || typeof candidate.hintUsed !== 'boolean') continue;
    let name: StationName;
    try { name = validateStationName(candidate.displayName); }
    catch { continue; }
    valid.push({
      playerId: candidate.playerId, displayName: name.displayName, puzzleId: candidate.puzzleId,
      solvedAt: new Date(solvedAt).toISOString(), mistakes: candidate.mistakes,
      elapsedSeconds: candidate.elapsedSeconds, hintUsed: candidate.hintUsed,
      ...(candidate.imported === true ? { imported: true as const } : {}),
    });
  }
  valid.sort((left, right) => compareLeaderboardPerformance(left, right, mode)
    || compareText(left.solvedAt, right.solvedAt) || compareText(left.playerId, right.playerId));
  let rank = 0;
  return valid.map((candidate, index) => {
    if (index === 0 || compareLeaderboardPerformance(valid[index - 1], candidate, mode) !== 0) rank++;
    return {
      rank, displayName: candidate.displayName, puzzleId: candidate.puzzleId,
      mistakes: candidate.mistakes, elapsedSeconds: candidate.elapsedSeconds,
      hintUsed: candidate.hintUsed, solvedAt: candidate.solvedAt,
      ...(candidate.imported === true ? { imported: true as const } : {}),
    };
  });
}
