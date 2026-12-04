// Shared persisted progress validation; no transport or database dependencies.
import type { Progress } from './types.js';
import { validTiming } from './progress.js';

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isMapping(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every(entry => typeof entry === 'string');
}

function isTimestamp(value: unknown): boolean {
  return value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function validCompetition(value: unknown): boolean {
  return isRecord(value) && exactKeys(value, ['version', 'eligible', 'startedAs', 'startedAt'])
    && value.version === 1 && typeof value.eligible === 'boolean'
    && ['member', 'guest', 'legacy'].includes(String(value.startedAs))
    && (value.eligible === true) === (value.startedAs === 'member')
    && typeof value.startedAt === 'string' && isTimestamp(value.startedAt)
    && new Date(value.startedAt).toISOString() === value.startedAt;
}

export function validAutomatic(value: unknown, mappings: Record<string, unknown>, status: unknown): boolean {
  if (!isRecord(value) || !exactKeys(value, ['version', 'mistakeLimit', 'mistakes', 'wrongGuesses', 'feedback', 'failedAt', 'operations'])
    || value.version !== 1 || value.mistakeLimit !== 5 || !Number.isInteger(value.mistakes)
    || (value.mistakes as number) < 0 || (value.mistakes as number) > 5
    || !Array.isArray(value.wrongGuesses) || value.wrongGuesses.length !== value.mistakes
    || new Set(value.wrongGuesses).size !== value.wrongGuesses.length
    || !value.wrongGuesses.every(pair => typeof pair === 'string' && /^[A-Z]{2}$/.test(pair) && Object.hasOwn(mappings, pair[0]!))
    || !isTimestamp(value.failedAt) || (value.failedAt !== null) !== (value.mistakes === 5)
    || (value.failedAt !== null && status !== 'in_progress')
    || !isRecord(value.feedback) || !Array.isArray(value.operations) || value.operations.length > 64) return false;
  const feedback = value.feedback;
  if (!Object.entries(feedback).every(([cipher, entry]) => /^[A-Z]$/.test(cipher) && isRecord(entry)
    && exactKeys(entry, ['value', 'correct']) && typeof entry.value === 'string' && /^[A-Z]$/.test(entry.value)
    && mappings[cipher] === entry.value && typeof entry.correct === 'boolean')
    || Object.entries(mappings).some(([cipher, plain]) => plain !== '' && !Object.hasOwn(feedback, cipher))) return false;
  const identifiers = new Set<string>();
  return value.operations.every(operation => {
    if (!isRecord(operation) || !exactKeys(operation, ['id', 'cipher', 'value', 'elapsedSeconds'])
      || typeof operation.id !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(operation.id) || identifiers.has(operation.id)
      || typeof operation.cipher !== 'string' || !/^[A-Z]$/.test(operation.cipher) || !Object.hasOwn(mappings, operation.cipher)
      || typeof operation.value !== 'string' || !/^[A-Z]?$/.test(operation.value)
      || !Number.isInteger(operation.elapsedSeconds) || (operation.elapsedSeconds as number) < 0 || (operation.elapsedSeconds as number) > 604800) return false;
    identifiers.add(operation.id); return true;
  });
}

function validProgress(value: unknown, puzzleId: string): value is Progress {
  return isRecord(value) && value.puzzleId === puzzleId && isRevision(value.revision)
    && isMapping(value.mappings) && isMapping(value.lockedMappings)
    && typeof value.hintUsed === 'boolean'
    && (value.clueRevealed === undefined || value.clueRevealed === true)
    && (value.status === 'in_progress' || value.status === 'solved')
    && typeof value.elapsedSeconds === 'number' && Number.isSafeInteger(value.elapsedSeconds)
    && value.elapsedSeconds >= 0 && isTimestamp(value.updatedAt) && isTimestamp(value.solvedAt)
    && (value.competition === undefined || validCompetition(value.competition))
    && (value.automatic === undefined || validAutomatic(value.automatic, value.mappings as Record<string, unknown>, value.status))
    && (value.timing === undefined || (validTiming(value.timing, value.elapsedSeconds)
      && ((value.status !== 'solved' && !(value.automatic as { failedAt?: unknown } | undefined)?.failedAt)
        || value.timing.activeSince === null)));
}
export { validProgress as validStoredProgress };
