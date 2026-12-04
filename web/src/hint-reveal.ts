export type HintRevealKind = 'clue' | 'letter';
export type HintRevealOutcome = 'settled' | 'skipped' | 'cancelled';
export interface HintRevealToken { readonly kind: HintRevealKind; readonly id: number }
export interface HintRevealNodes {
  clue?: HTMLElement | null;
  letter?: HTMLElement | null;
  cells?: Iterable<HTMLElement>;
}
export interface HintRevealOptions { reduceMotion: () => boolean; isHidden: () => boolean }
interface Run {
  token: HintRevealToken;
  held: Set<HTMLElement>;
  clues: Set<HTMLElement>;
  letters: Set<HTMLElement>;
  cells: Set<HTMLElement>;
  animations: Set<Animation>;
  timer: ReturnType<typeof setTimeout> | null;
  revealing: boolean;
  promise: Promise<HintRevealOutcome>;
  resolve: (outcome: HintRevealOutcome) => void;
}
interface HeldStyle { opacity: string; priority: string; owners: Set<HintRevealToken> }
const EASE = 'cubic-bezier(.22,1,.36,1)';
const MAX_TARGETS = 64;

/** Presentation only: callers supply confirmed hint nodes and decide when the page has entered.
 * No plaintext, letter values, focus, hidden attributes or accessibility text are changed. */
export class HintRevealController {
  private readonly runs = new Map<HintRevealKind, Run>();
  private readonly held = new Map<HTMLElement, HeldStyle>();
  private readonly outcomes = new WeakMap<HintRevealToken, Promise<HintRevealOutcome>>();
  private readonly documents = new Map<Document, () => void>();
  private generation = 0;
  private disposed = false;

  constructor(private readonly options: HintRevealOptions) {}

  begin(kind: HintRevealKind): HintRevealToken {
    this.cancel(kind);
    const token = Object.freeze({ kind, id: ++this.generation });
    if (this.disposed) return token;
    let resolve!: (outcome: HintRevealOutcome) => void;
    const promise = new Promise<HintRevealOutcome>(done => { resolve = done; });
    this.outcomes.set(token, promise);
    this.runs.set(kind, { token, held: new Set(), clues: new Set(), letters: new Set(), cells: new Set(),
      animations: new Set(), timer: null, revealing: false, promise, resolve });
    return token;
  }

  /** May add newly confirmed cells to an existing hold; does not restart another hint kind. */
  hold(token: HintRevealToken, nodes: HintRevealNodes): void {
    const run = this.run(token);
    if (!run || run.revealing) return;
    if (this.options.reduceMotion()) { this.finish(run, 'skipped'); return; }
    if (nodes.clue) { run.clues.add(nodes.clue); this.holdNode(run, nodes.clue); }
    if (nodes.letter) { run.letters.add(nodes.letter); this.holdNode(run, nodes.letter); }
    if (nodes.cells) for (const cell of nodes.cells) {
      if (run.cells.size >= MAX_TARGETS) break;
      run.cells.add(cell); this.holdNode(run, cell);
    }
    if ([...run.held].some(node => node.ownerDocument.hidden)) { this.finish(run, 'skipped'); return; }
    if (run.timer === null && run.held.size) {
      // A missed page-entry callback must never leave confirmed content transparent.
      run.timer = setTimeout(() => this.finish(run, 'skipped'), 6_000);
    }
  }

  reveal(token: HintRevealToken): Promise<HintRevealOutcome> {
    const run = this.run(token);
    if (!run) return this.outcomes.get(token) ?? Promise.resolve('cancelled');
    if (run.revealing) return run.promise;
    if (this.options.reduceMotion() || this.options.isHidden()
      || [...run.held].some(node => node.ownerDocument.hidden) || !run.held.size) {
      this.finish(run, 'skipped'); return run.promise;
    }
    run.revealing = true;
    if (run.timer !== null) clearTimeout(run.timer);
    run.timer = setTimeout(() => this.finish(run, 'skipped'), 1_500);
    const completions: Promise<boolean>[] = [];
    const animate = (node: HTMLElement, frames: Keyframe[], duration: number, delay: number) => {
      const animation = node.animate(frames, { duration, delay, easing: EASE, fill: 'both' });
      run.animations.add(animation);
      completions.push(animation.finished.then(() => true, () => false));
    };
    try {
      let wordIndex = 0;
      for (const clue of run.clues) {
        const words = Array.from(clue.querySelectorAll<HTMLElement>('[data-clue-word]')).slice(0, MAX_TARGETS);
        if (words.length) {
          // Hide children before releasing their container: no intermediate visible frame.
          for (const word of words) this.holdNode(run, word);
          this.releaseNode(run, clue);
        }
        for (const word of words.length ? words : [clue]) {
          animate(word, [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'translateY(0)' }],
            650, Math.min(wordIndex++ * 42, 420));
        }
      }
      let cellIndex = 0;
      for (const cell of run.cells) {
        animate(cell, [
          { opacity: 0, transform: 'translateY(3px) scale(.97)', textShadow: '0 0 0 #dab67500' },
          { opacity: 1, transform: 'translateY(0) scale(1.025)', textShadow: '0 0 18px #dab67580', offset: .45 },
          { opacity: 1, transform: 'translateY(0) scale(1)', textShadow: '0 0 0 #dab67500' },
        ], 700, Math.min(cellIndex++ * 36, 240));
      }
      for (const letter of run.letters) {
        animate(letter, [{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'translateY(0)' }],
          600, run.cells.size ? 320 : 0);
      }
      if (!completions.length) this.finish(run, 'skipped');
      else void Promise.all(completions).then(finished => {
        if (this.run(token) === run) this.finish(run, finished.every(Boolean) ? 'settled' : 'skipped');
      });
    } catch { this.finish(run, 'skipped'); }
    return run.promise;
  }

  cancel(kind?: HintRevealKind): void {
    for (const run of [...this.runs.values()]) if (kind === undefined || run.token.kind === kind) this.finish(run, 'cancelled');
  }

  private run(token: HintRevealToken): Run | undefined {
    const run = this.runs.get(token.kind);
    return run?.token === token ? run : undefined;
  }
  private holdNode(run: Run, node: HTMLElement): void {
    if (run.held.has(node)) return;
    this.watch(node.ownerDocument);
    let saved = this.held.get(node);
    if (!saved) {
      saved = { opacity: node.style.getPropertyValue('opacity'), priority: node.style.getPropertyPriority('opacity'), owners: new Set() };
      this.held.set(node, saved);
    }
    saved.owners.add(run.token); run.held.add(node); node.style.setProperty('opacity', '0');
  }
  private releaseNode(run: Run, node: HTMLElement): void {
    run.held.delete(node);
    const saved = this.held.get(node);
    if (!saved) return;
    saved.owners.delete(run.token);
    if (saved.owners.size) return;
    if (saved.opacity) node.style.setProperty('opacity', saved.opacity, saved.priority); else node.style.removeProperty('opacity');
    this.held.delete(node);
  }
  private watch(document: Document): void {
    if (this.documents.has(document)) return;
    const visibility = () => { if (document.hidden) this.cancel(); };
    const pagehide = () => this.cancel();
    const media = document.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)');
    const preference = () => { if (this.options.reduceMotion()) this.cancel(); };
    document.addEventListener('visibilitychange', visibility);
    document.defaultView?.addEventListener('pagehide', pagehide);
    media?.addEventListener('change', preference);
    this.documents.set(document, () => {
      document.removeEventListener('visibilitychange', visibility);
      document.defaultView?.removeEventListener('pagehide', pagehide);
      media?.removeEventListener('change', preference);
    });
  }
  private finish(run: Run, outcome: HintRevealOutcome): void {
    if (this.run(run.token) !== run) return;
    this.runs.delete(run.token.kind);
    if (run.timer !== null) clearTimeout(run.timer);
    for (const node of [...run.held]) this.releaseNode(run, node);
    for (const animation of run.animations) { try { animation.cancel(); } catch { /* Static confirmed content is already restored. */ } }
    run.resolve(outcome);
  }

  dispose(): void {
    if (this.disposed) return;
    this.cancel(); this.disposed = true;
    for (const cleanup of this.documents.values()) cleanup();
    this.documents.clear();
  }
}
