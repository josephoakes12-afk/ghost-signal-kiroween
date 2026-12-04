import type { BoardEntry, StationProfile, StationResult } from './community-client.js';

export interface OwnResultInput {
  puzzleId: string;
  /** Null means the private read was unavailable, not an unfinished attempt. */
  result: StationResult | null;
  profile?: StationProfile | null;
  /** A same-player row from the authenticated board response, never an arbitrary player. */
  publicOwn?: BoardEntry | null;
  publicOwnVisible?: boolean;
}

export interface OwnResultPresentation {
  displayName: string;
  elapsedSeconds: number;
  mistakes: number;
  hintUsed: boolean;
  /** Explicit server marker for a claimed historical/unverified saved clock. */
  imported?: true;
  isPersonal: boolean;
  publicRank: number | null;
  position: { label: 'Rank' | 'Comparison'; value: string; detail: string } | null;
  /** An existing visible public own row already provides these saved row details. */
  showSeparateRow: boolean;
}

function publicName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9 _-]{3,20}$/.test(value) && /[A-Za-z0-9]/.test(value);
}
function savedPerformance(value: { elapsedSeconds: number; mistakes: number; hintUsed: boolean }): boolean {
  return Number.isSafeInteger(value.elapsedSeconds) && value.elapsedSeconds >= 0 && value.elapsedSeconds <= 604800
    && Number.isSafeInteger(value.mistakes) && value.mistakes >= 0 && value.mistakes <= 5 && typeof value.hintUsed === 'boolean';
}

/** A private saved-result summary, never a new public BoardEntry or eligibility decision. */
export function ownResultPresentation(input: OwnResultInput): OwnResultPresentation | null {
  const { puzzleId, result, profile } = input;
  const candidate = input.publicOwn;
  const publicOwn = candidate?.puzzleId === puzzleId && candidate.isYou === true
    && Number.isSafeInteger(candidate.rank) && candidate.rank > 0
    && publicName(candidate.displayName) && savedPerformance(candidate) ? candidate : null;
  // An explicit unfinished or different-puzzle response must not be papered over
  // with another snapshot. Only an unavailable private read can use the fallback.
  if (result !== null && (result.puzzleId !== puzzleId || result.result.status !== 'solved'
    || !savedPerformance(result.result))) return null;
  if (result === null && !publicOwn) return null;
  const performance = result?.result ?? publicOwn!;
  const clockSource = result?.result.ranking ?? publicOwn!;
  const imported = 'imported' in clockSource && clockSource.imported === true;
  const isPersonal = result !== null && !result.result.ranking.published;
  const publicRank = !isPersonal && publicOwn ? publicOwn.rank : null;
  const displayName = publicName(profile?.displayName) ? profile.displayName
    : !isPersonal && publicOwn ? publicOwn.displayName : 'You';
  let position: OwnResultPresentation['position'] = null;
  if (publicRank !== null) {
    position = { label: 'Rank', value: `#${publicRank}`, detail: 'Published result.' };
  } else if (result?.result.comparison) {
    const comparison = result.result.comparison;
    if (comparison.population === 0) {
      // A one-result comparison is exact; it does not create a public rank,
      // opponent, percentile or a server placement where those remain null.
      position = { label: 'Comparison', value: '1 of 1', detail: 'No other ranked results to compare with.' };
    } else if (Number.isSafeInteger(comparison.population) && comparison.population > 0
      && Number.isSafeInteger(comparison.placement) && comparison.placement! > 0
      && comparison.placement! <= comparison.population + 1) {
      const other = `${comparison.population} other ranked ${comparison.population === 1 ? 'result' : 'results'}`;
      const ties = comparison.tied > 0
        ? ` ${comparison.tied} ${comparison.tied === 1 ? 'result ties' : 'results tie'} yours.` : '';
      position = { label: 'Comparison', value: `${comparison.placement} of ${comparison.population + 1}`,
        detail: `Compared with ${other}.${ties}` };
    }
  }
  return {
    displayName, elapsedSeconds: performance.elapsedSeconds, mistakes: performance.mistakes, hintUsed: performance.hintUsed,
    ...(imported ? { imported: true as const } : {}),
    isPersonal, publicRank, position,
    // Public and private requests can straddle a successful name choice. The
    // authoritative visible own row prevents duplication without changing the
    // older private snapshot's publication state.
    showSeparateRow: !(publicOwn !== null && input.publicOwnVisible === true),
  };
}
