import type { ResultDistribution, StationResult } from './community-client.js';
import { formatElapsed } from './play-status.js';

export interface ResultHeadline { title: string; percentile: number | null; summary: string; detail: string }

/** Percentages are withheld for very small cohorts; all counts remain exact. */
export function resultHeadline(update: StationResult): ResultHeadline {
  const { result, puzzleId, serverDate } = update;
  const period = puzzleId === serverDate ? 'today’s' : 'this transmission’s';
  const imported = result.ranking.imported === true ? ' Your saved time was imported from earlier play.' : '';
  if (result.status === 'failed') return {
    title: 'The signal slipped away.', percentile: null,
    summary: 'Your attempt is finished and saved. There is another transmission tomorrow.',
    detail: 'Lost signals stay in your personal history and do not enter the ranked board.',
  };
  if (result.status !== 'solved') return {
    title: result.status === 'not_started' ? 'Your signal is waiting.' : 'There is more to decipher.', percentile: null,
    summary: 'Return to the transmission to finish your message.', detail: '',
  };
  const comparison = result.comparison;
  if (!comparison) return {
    title: 'Signal deciphered.', percentile: null,
    summary: 'Your deciphered message is saved.',
    detail: `A ranked comparison is not available for this saved attempt.${imported}`,
  };
  if (comparison.population === 0) return {
    title: 'Your signal, decoded.', percentile: null,
    summary: 'No other ranked finishes yet.',
    detail: `Your result is saved. The comparison will grow as more players finish.${imported}`,
  };
  const playerCount = `${comparison.population} other ranked ${comparison.population === 1 ? 'result' : 'results'}`;
  const tied = comparison.tied ? ` ${comparison.tied} ${comparison.tied === 1 ? 'result ties' : 'results tie'} yours.` : '';
  const detail = `Compared with ${playerCount}: ${comparison.better} ahead, ${comparison.worse} behind.${tied}${imported}`;
  if (comparison.population < 5) return {
    title: 'Your signal is through.', percentile: null,
    summary: `Just ${playerCount} so far. A wider comparison will appear as more players finish.`, detail,
  };
  return {
    title: `You beat ${comparison.percentile}% of ${period} ranked players.`,
    percentile: comparison.percentile,
    summary: `${comparison.population} other ranked finishes · ${update.ranking === 'accuracy' ? 'accuracy, then time' : 'time, then accuracy'}.`,
    detail,
  };
}

export interface HistogramLayout {
  width: number; height: number; baseline: number; markerX: number;
  markerLabelX: number; markerAnchor: 'start' | 'end';
  bars: Array<{ x: number; y: number; width: number; height: number; label: string }>;
  ticks: Array<{ x: number; label: string; anchor: 'start' | 'middle' | 'end' }>;
}

/** Geometry uses the actual SVG width. An empty cohort draws only the own marker. */
export function histogramLayout(distribution: ResultDistribution, ownSeconds: number, width: number, height = 156): HistogramLayout | null {
  const ownOnly = distribution.population === 0 && distribution.bins.length === 0;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 100 || height < 90
    || !Number.isSafeInteger(ownSeconds) || ownSeconds < 0 || ownSeconds > 604800
    || (!ownOnly && (!distribution.bins.length || distribution.population === 0))) return null;
  const margin = Math.max(30, Math.round(ownSeconds / 4));
  const start = ownOnly ? Math.max(0, ownSeconds - margin) : Math.min(distribution.bins[0].fromSeconds, ownSeconds);
  const end = ownOnly ? Math.min(604801, ownSeconds + margin) : Math.max(distribution.bins.at(-1)!.toSeconds, ownSeconds + 1);
  const span = end - start, padding = 4, plotWidth = width - padding * 2, baseline = height - 27;
  const x = (seconds: number) => padding + (seconds - start) / span * plotWidth;
  const maximum = ownOnly ? 1 : Math.max(...distribution.bins.map(bin => bin.count));
  if (maximum <= 0 || span <= 0) return null;
  const markerX = x(ownSeconds);
  const labelWidth = Math.min(width - padding * 2, `You · ${formatElapsed(ownSeconds)}`.length * 6.5);
  const markerAnchor = markerX > width - labelWidth - 12 ? 'end' : 'start';
  return {
    width, height, baseline, markerX,
    markerLabelX: markerAnchor === 'end' ? Math.max(labelWidth + padding, markerX - 8) : Math.min(width - labelWidth - padding, markerX + 8), markerAnchor,
    bars: distribution.bins.map(bin => {
      const barHeight = bin.count / maximum * (baseline - 40);
      return { x: x(bin.fromSeconds) + 2, y: baseline - barHeight,
        width: Math.max(1, x(bin.toSeconds) - x(bin.fromSeconds) - 5), height: barHeight,
        label: `${bin.count} ${bin.count === 1 ? 'finish' : 'finishes'} from ${formatElapsed(bin.fromSeconds)} to ${formatElapsed(bin.toSeconds)}` };
    }),
    ticks: Array.from({ length: width < 280 ? 3 : 4 }, (_, index) => {
      const last = (width < 280 ? 3 : 4) - 1, fraction = index / last;
      return { x: padding + plotWidth * fraction, label: formatElapsed(Math.round(start + span * fraction)),
        anchor: index === 0 ? 'start' as const : index === last ? 'end' as const : 'middle' as const };
    }),
  };
}
