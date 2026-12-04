// A successful save or heartbeat does not acknowledge a failed hint request.
export type HintRetryAction = 'clue' | 'hint';
export interface HintRetryProgress {
  clueRevealed?: true;
  hintUsed: boolean;
  status: 'in_progress' | 'solved';
  automatic?: { failedAt: string | null };
}
export interface HintRetryAvailability {
  actionPending: boolean;
  busy: boolean;
  leaseBlocked: boolean;
}

export function hintRetryDecision(requested: HintRetryAction | null, progress: HintRetryProgress | null,
  availability: HintRetryAvailability): { request: HintRetryAction | null; visible: boolean } {
  let request = requested;
  if ((request === 'clue' && progress?.clueRevealed === true)
    || (request === 'hint' && (progress?.hintUsed || progress?.status === 'solved' || progress?.automatic?.failedAt))) request = null;
  return { request, visible: request !== null && progress !== null && !availability.actionPending
    && !availability.busy && !availability.leaseBlocked };
}
