import type { Progress } from './types.js';

/** Publication follows a claimed account; original enrollment is never rewritten. */
export function confirmedRankingSolve(progress: Progress, date: string): boolean {
  const mistakes = progress.automatic?.mistakes ?? 0;
  const dayStart=Date.parse(date+'T00:00:00.000Z');
  return progress.puzzleId === date && progress.status === 'solved' && !!progress.solvedAt
    && Number.isFinite(Date.parse(progress.solvedAt)) && (!Number.isFinite(dayStart)||Date.parse(progress.solvedAt)>=dayStart)
    && !progress.automatic?.failedAt && Number.isSafeInteger(progress.elapsedSeconds)
    && progress.elapsedSeconds >= 0 && progress.elapsedSeconds <= 604800
    && Number.isSafeInteger(mistakes) && mistakes >= 0 && mistakes < 5;
}

/** SQL mirrors the persisted terminal summary, not the obsolete eligibility cache. */
export function confirmedRankingSql(dialect: 'postgres' | 'sqlite', alias = 'a'): string {
  if (!/^[a-z][a-z0-9_]*$/i.test(alias)) throw new TypeError('Invalid ranking alias.');
  const value = (path: string) => dialect === 'postgres'
    ? `(${alias}.progress_json::jsonb #>> '{${path.split('.').join(',')}}')`
    : `json_extract(${alias}.progress_json,'$.${path}')`;
  const type = (path: string) => dialect === 'postgres'
    ? `jsonb_typeof(${alias}.progress_json::jsonb #> '{${path.split('.').join(',')}}')`
    : `json_type(${alias}.progress_json,'$.${path}')`;
  const text = (column: string) => dialect === 'postgres' ? `${alias}.${column}::text` : `${alias}.${column}`;
  return `${alias}.solved_at IS NOT NULL AND ${alias}.failed_at IS NULL
    AND ${alias}.elapsed_seconds BETWEEN 0 AND 604800 AND ${alias}.mistakes BETWEEN 0 AND 4
    AND ${alias}.hint_used IN (0,1)
    AND (LENGTH(${alias}.puzzle_id)<>10 OR ${alias}.solved_at>=${alias}.puzzle_id||'T00:00:00.000Z')
    AND ${value('status')}='solved' AND ${value('puzzleId')}=${alias}.puzzle_id
    AND ${value('solvedAt')}=${alias}.solved_at AND ${value('automatic.failedAt')} IS NULL
    AND ${type('elapsedSeconds')}='${dialect === 'postgres' ? 'number' : 'integer'}'
    AND ${type('hintUsed')}${dialect === 'postgres' ? "='boolean'" : " IN ('true','false')"}
    AND ${value('elapsedSeconds')}=${text('elapsed_seconds')}
    AND ${value('revision')}=${text('revision')}
    AND COALESCE(${value('automatic.mistakes')},'0')=${text('mistakes')}
    AND ${value('hintUsed')}=${dialect === 'postgres' ? `CASE WHEN ${alias}.hint_used=1 THEN 'true' ELSE 'false' END` : `${alias}.hint_used`}`;
}

/** Only saved clocks lacking verified active timing get the visible import mark. */
export function importedRankingSql(dialect: 'postgres' | 'sqlite', alias = 'a'): string {
  if (!/^[a-z][a-z0-9_]*$/i.test(alias)) throw new TypeError('Invalid ranking alias.');
  return dialect === 'postgres'
    ? `CASE WHEN (${alias}.progress_json::jsonb #>> '{timing,eligible}')='true'
        AND jsonb_typeof(${alias}.progress_json::jsonb #> '{timing,eligible}')='boolean' THEN 0 ELSE 1 END`
    : `CASE WHEN json_type(${alias}.progress_json,'$.timing.eligible')='true' THEN 0 ELSE 1 END`;
}
