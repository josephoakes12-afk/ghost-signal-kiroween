// Presentation of server-owned judgements; no puzzle answers or grading live here.
export type LetterFeedback = 'blank' | 'pending' | 'correct' | 'incorrect';

interface FailureProgress {
  readonly automatic?: { readonly failedAt?: string | null };
}

interface BudgetProgress {
  readonly status?: 'in_progress' | 'solved';
  readonly automatic?: {
    readonly mistakeLimit?: number;
    readonly mistakes?: number;
    readonly failedAt?: string | null;
  };
}

export interface MistakeBudget {
  readonly limit: 5;
  readonly used: number;
  readonly remaining: number;
  readonly failed: boolean;
  readonly label: string;
}

interface FeedbackProgress {
  readonly lockedMappings?: Readonly<Record<string, string>>;
  readonly automatic?: {
    readonly feedback?: Readonly<Record<string, { readonly value: string; readonly correct: boolean }>>;
  };
}

function boundedSeconds(seconds: number): number {
  return Number.isFinite(seconds) ? Math.min(604800, Math.max(0, Math.floor(seconds))) : 0;
}

export function formatElapsed(seconds: number): string {
  const total = boundedSeconds(seconds), hours = Math.floor(total / 3600);
  const minutes = String(Math.floor(total / 60) % 60).padStart(2, '0');
  const remainder = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${minutes}:${remainder}` : `${minutes}:${remainder}`;
}

export function formatElapsedDuration(seconds: number): string {
  return `PT${boundedSeconds(seconds)}S`;
}

export function isAttemptFailed(progress: FailureProgress | null): boolean {
  const failedAt = progress?.automatic?.failedAt;
  return typeof failedAt === 'string' && failedAt.length > 0;
}

export function mistakeBudget(progress: BudgetProgress | null): MistakeBudget {
  // The current game has exactly five segments. A malformed or future wire
  // value cannot create an unbounded set of presentation elements.
  const limit = 5 as const, mistakes = progress?.automatic?.mistakes ?? 0;
  const used = Number.isFinite(mistakes) ? Math.min(limit, Math.max(0, Math.floor(mistakes))) : 0;
  const remaining = limit - used, failed = isAttemptFailed(progress);
  const history = `${used} of ${limit} incorrect guesses used.`;
  const label = failed ? `Transmission lost. ${history}`
    : progress?.status === 'solved' ? `Message deciphered. ${history}`
      : `${remaining} incorrect ${remaining === 1 ? 'guess' : 'guesses'} remaining. ${used} of ${limit} used.`;
  return { limit, used, remaining, failed, label };
}

export function letterFeedback(
  progress: FeedbackProgress | null,
  mappings: Readonly<Record<string, string | undefined>>,
  cipher: string,
): LetterFeedback {
  const value = Object.hasOwn(mappings, cipher) ? mappings[cipher] ?? '' : '';
  if (!value) return 'blank';

  const feedback = progress?.automatic?.feedback;
  const judgement = feedback && Object.hasOwn(feedback, cipher) ? feedback[cipher] : undefined;
  if (judgement?.value === value) {
    if (judgement.correct === true) return 'correct';
    if (judgement.correct === false) return 'incorrect';
  }

  // Only a matching server lock can establish correctness on an older save.
  const locked = progress?.lockedMappings;
  if (locked && Object.hasOwn(locked, cipher) && locked[cipher] === value) return 'correct';
  return 'pending';
}
