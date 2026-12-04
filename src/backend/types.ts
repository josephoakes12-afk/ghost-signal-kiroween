// Backend contract prepared by Integration Assistant. Kept separate from the practice UI.
export type Mapping = Record<string, string>;

export interface PuzzleDefinition {
  id: string; // Canonical UTC date, YYYY-MM-DD; stable once published.
  number: number;
  clue: string;
  solution: string; // Server-only authoring data. Never serialize publicly.
  alphabet: string; // Plain A-Z -> cipher alphabet; a permutation.
  starters: Mapping; // Cipher -> plain, drawn from this puzzle.
}

export interface PublicPuzzle {
  id: string;
  number: number;
  date: string;
  clue: string;
  starters: Mapping;
  audioUrl: string;
  publishedAt: string;
}

export interface Progress {
  puzzleId: string;
  revision: number;
  mappings: Mapping;
  lockedMappings: Mapping;
  hintUsed: boolean;
  // One-way disclosure, owned by the clue action; absent on legacy/unrevealed saves.
  clueRevealed?: true;
  status: 'in_progress' | 'solved';
  elapsedSeconds: number;
  updatedAt: string | null;
  solvedAt: string | null;
  // Optional rules extension: legacy saves remain readable without migration.
  automatic?: AutomaticProgress;
  // Optional server-owned active-play clock with bounded foreground recovery.
  // Legacy elapsed time is retained; checkpoints can never lower saved time.
  timing?: TimingProgress;
  // Immutable server-owned first-play enrollment; missing historical records
  // remain personal rather than acquiring competitive eligibility on sign-in.
  competition?: CompetitionProgress;
}

export interface CompetitionProgress {
  version: 1;
  eligible: boolean;
  startedAs: 'member' | 'guest' | 'legacy';
  startedAt: string;
}

export type ActivityState = 'resume' | 'heartbeat' | 'pause';
export interface ActivityOperation { id: string; leaseId: string; state: ActivityState }
export interface TimingProgress {
  version: 1;
  totalMilliseconds: number;
  activeSince: string | null;
  leaseId: string | null;
  startedAt: string;
  eligible: boolean;
  operations: ActivityOperation[];
}
export interface ActivityInput { revision: number; operationId: string; leaseId: string; state: ActivityState }

export interface GuessOperation {
  id: string;
  cipher: string;
  value: string;
  elapsedSeconds: number;
}

export interface AutomaticProgress {
  version: 1;
  mistakeLimit: 5;
  mistakes: number;
  wrongGuesses: string[];
  feedback: Record<string, { value: string; correct: boolean }>;
  failedAt: string | null;
  operations: GuessOperation[];
}

export interface GuessInput {
  revision: number;
  operationId: string;
  cipher: string;
  value: string;
  elapsedSeconds: number;
}

export interface ProgressInput {
  revision: number;
  mappings: Mapping;
  elapsedSeconds: number;
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}
