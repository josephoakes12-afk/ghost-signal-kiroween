import type { ResultDistribution, StationBoard, StationResult } from './community-client.js';
import { formatElapsed } from './play-status.js';

export interface BoardChartModel {
  distribution: ResultDistribution;
  ownSeconds: number | null;
  caption: string;
  description: string;
}

/** A public top-100 snapshot is labelled as shown results, never a full cohort. */
export function boardChartModel(board: StationBoard | null, update: StationResult | null): BoardChartModel | null {
  if (update && (!board || update.puzzleId === board.puzzleId) && update.result.status === 'solved') {
    const result = update.result;
    const distribution = result.comparison?.distribution ?? { mistakes: result.mistakes, population: 0, bins: [] };
    const mistakes = `${result.mistakes} ${result.mistakes === 1 ? 'mistake' : 'mistakes'}`;
    const caption = distribution.population
      ? `${distribution.population} other ${distribution.population === 1 ? 'finish' : 'finishes'} · ${mistakes}`
      : result.comparison ? result.comparison.population ? `No other finishes with ${mistakes}.` : 'No other ranked times yet.'
      : 'Your saved time · personal result';
    return { distribution, ownSeconds: result.elapsedSeconds, caption,
      description: `${distribution.population ? `Finish times for ${distribution.population} other ranked finishes with ${mistakes}.` : 'Only your saved time is shown.'} Your ${result.ranking.imported ? 'saved time' : 'active time'} is ${formatElapsed(result.elapsedSeconds)}.` };
  }
  if (!board?.entries.length) return null;
  const times = board.entries.map(entry => entry.elapsedSeconds);
  const first = Math.min(...times), last = Math.max(...times);
  const padding = Math.max(15, Math.ceil((last - first) * .08));
  const start = Math.max(0, first - padding), end = Math.min(604801, last + padding + 1);
  const count = Math.min(12, Math.max(3, Math.ceil(Math.sqrt(times.length))));
  const size = Math.max(1, Math.ceil((end - start) / count));
  const bins = Array.from({ length: Math.ceil((end - start) / size) }, (_, index) => ({ fromSeconds: start + index * size,
    toSeconds: Math.min(end, start + (index + 1) * size), count: 0 }));
  for (const time of times) bins[Math.floor((time - start) / size)].count++;
  const shown = board.entries.length;
  return { ownSeconds: null, distribution: { mistakes: 0, population: shown, bins },
    caption: board.totalEntries > shown ? `Finish times · ${shown} of ${board.totalEntries} ranked results shown` : `Finish times · ${shown} ranked ${shown === 1 ? 'result' : 'results'}`,
    description: `Finish times for the ${shown} ranked results shown in the table, across all mistake counts. No personal time is plotted.` };
}
