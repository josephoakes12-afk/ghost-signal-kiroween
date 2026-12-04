// Browser-only archive presentation. Server time, rather than the device's
// local date, defines which transmissions belong in Past games.
import type { PublicPuzzle } from './daily-client.js';

export interface PastGame {
  id: string;
  date: string;
  number: number;
  title: string;
  dateLabel: string;
  label: string;
  href: string;
  selected: boolean;
}

function canonicalDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Fail closed when an archive response has no usable server timestamp. */
export function utcDateFromServer(serverTime: string): string {
  const timestamp = typeof serverTime === 'string'
    ? /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(serverTime)
    : null;
  if (!timestamp || !canonicalDate(timestamp[1])) throw new RangeError('Invalid archive server time.');
  const instant = new Date(serverTime);
  if (!Number.isFinite(instant.getTime())) throw new RangeError('Invalid archive server time.');
  const date = instant.toISOString().slice(0, 10);
  if (!canonicalDate(date)) throw new RangeError('Invalid archive server time.');
  return date;
}

const dateFormatter = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
});

/**
 * Project released API metadata into spoiler-free links, newest first.
 * A malformed entry is omitted; the first valid occurrence of a repeated date
 * wins. Neither missing dates nor status/solution information are invented.
 */
export function pastGames(
  puzzles: readonly Pick<PublicPuzzle, 'id' | 'date' | 'number'>[],
  todayId: string,
  selectedId?: string | null,
): PastGame[] {
  if (!canonicalDate(todayId)) throw new RangeError('Invalid current UTC puzzle date.');
  if (!Array.isArray(puzzles)) throw new TypeError('Invalid archive puzzle list.');
  const seen = new Set<string>();
  const result: PastGame[] = [];
  for (const puzzle of puzzles) {
    if (!puzzle || typeof puzzle !== 'object' || !canonicalDate(puzzle.id)
      || puzzle.date !== puzzle.id || puzzle.id >= todayId || seen.has(puzzle.id)
      || !Number.isSafeInteger(puzzle.number) || puzzle.number < 1) continue;
    seen.add(puzzle.id);
    const serial = String(puzzle.number).padStart(3, '0');
    const dateLabel = dateFormatter.format(new Date(puzzle.date + 'T12:00:00.000Z'));
    result.push({
      id: puzzle.id, date: puzzle.date, number: puzzle.number,
      title: `Transmission ${serial}`, dateLabel, label: `#${serial} · ${dateLabel}`,
      href: `/transmission/${puzzle.id}`, selected: puzzle.id === selectedId,
    });
  }
  return result.sort((a, b) => a.id === b.id ? 0 : a.id > b.id ? -1 : 1);
}
