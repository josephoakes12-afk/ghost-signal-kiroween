export type PageTransitionOutcome = 'completed' | 'cancelled';

/** Only the current route's outstanding save can hold a panel's input. */
export class PageInteractionLock {
  private releaseCurrent: (() => void) | null = null;

  get held(): boolean { return this.releaseCurrent !== null; }
  release(): void { this.releaseCurrent?.(); }

  hold(panel: HTMLElement): () => void {
    this.release();
    panel.inert = true;
    const release = () => {
      if (this.releaseCurrent !== release) return;
      this.releaseCurrent = null;
      panel.inert = panel.hidden;
    };
    this.releaseCurrent = release;
    return release;
  }
}

export interface PageTransitionRequest {
  from: HTMLElement;
  to: HTMLElement;
  /** The caller alone changes active view, hidden/inert state and history. */
  commit: () => void;
  /** Recheck the caller's route/save generation at every asynchronous boundary. */
  isCurrent: () => boolean;
  focus?: () => void;
  /** Main navigation commits as soon as its caller has saved the outgoing game. */
  enterOnly?: boolean;
}

export interface PageTransitionOptions {
  reduceMotion: () => boolean;
  isHidden: () => boolean;
  setTimer?: (callback: () => void, delay: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** Changes the height in normal flow so the footer follows short and long panels.
 * The incoming panel is laid out once at its final size inside the moving frame. */
export class StageHeightTransition {
  private effect: Animation | null = null;

  constructor(private readonly frame: HTMLElement, private readonly reduced: () => boolean) {}

  capture(): { top: number; height: number; scroll: number } {
    const { top, height } = this.frame.getBoundingClientRect();
    return { top, height, scroll: this.frame.ownerDocument.defaultView?.scrollY ?? 0 };
  }

  change(commit: () => void): void {
    const frame = this.frame;
    if (!frame.ownerDocument.defaultView || frame.ownerDocument.hidden || this.reduced() || typeof frame.animate !== 'function') {
      this.finish();
      commit();
      return;
    }
    // An interrupted route starts from the height the player actually sees.
    const old = this.capture();
    this.finish();
    commit();
    this.settleFrom(old);
  }

  settleFrom(old: ReturnType<StageHeightTransition['capture']>): void {
    const frame = this.frame, view = frame.ownerDocument.defaultView;
    this.finish();
    if (!view || frame.ownerDocument.hidden || this.reduced() || typeof frame.animate !== 'function') return;
    const next = frame.getBoundingClientRect();
    if (Math.abs(old.scroll - view.scrollY) > 1) return;
    // A long gallery can extend many screens below the window. Once the moving
    // boundary leaves the viewport it can settle immediately to its natural size.
    const edge = Math.max(0, view.innerHeight - next.top + 8);
    const start = Math.min(Math.max(0, old.top + old.height - next.top), edge), end = Math.min(next.height, edge);
    const distance = Math.abs(start - end);
    if (distance < 2) return;
    frame.style.setProperty('--destination-height', next.height + 'px');
    frame.dataset.resizing = '';
    try {
      const effect = frame.animate([{ height: start + 'px' }, { height: end + 'px' }], {
        duration: Math.min(390, 190 + distance * .5), easing: 'cubic-bezier(.4,0,.2,1)', fill: 'both',
      });
      this.effect = effect;
      const release = () => { if (this.effect === effect) this.finish(); };
      void effect.finished.then(release, release);
    } catch { this.finish(); }
  }

  finish(): void {
    const effect = this.effect;
    this.effect = null;
    effect?.cancel();
    delete this.frame.dataset.resizing;
    this.frame.style.removeProperty('--destination-height');
  }
}

interface Run {
  cancelled: boolean;
  static: boolean;
  animations: Set<Animation>;
  wake: (() => void) | null;
}

const EXIT_MS = 95;
const ENTER_MS = 140;
const FALLBACK_MARGIN_MS = 64;
const EASE_IN = 'cubic-bezier(.4,0,1,1)';
const EASE_OUT = 'cubic-bezier(.16,1,.3,1)';

/** Animates the existing panels while the caller owns layout, focus and navigation. */
export class PageTransitionController {
  private run: Run | null = null;
  private readonly setTimer: NonNullable<PageTransitionOptions['setTimer']>;
  private readonly clearTimer: NonNullable<PageTransitionOptions['clearTimer']>;

  constructor(private readonly options: PageTransitionOptions) {
    this.setTimer = options.setTimer ?? ((callback, delay) => setTimeout(callback, delay));
    this.clearTimer = options.clearTimer ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** Superseding navigation/pagehide must not commit or focus the previous destination. */
  cancel(): void {
    const run = this.run;
    if (!run) return;
    this.run = null; run.cancelled = true;
    this.cancelAnimations(run); run.wake?.();
  }

  /** A new reduced-motion preference completes authorized navigation without more motion. */
  finish(): void {
    const run = this.run;
    if (!run) return;
    run.static = true;
    this.cancelAnimations(run); run.wake?.();
  }

  async transition(request: PageTransitionRequest): Promise<PageTransitionOutcome> {
    if (!request.isCurrent()) return 'cancelled';
    // Read before cancelling an interrupted entry, so a rapid next navigation
    // can fade out from its currently displayed position instead of flashing.
    const exitStart = request.enterOnly ? undefined : this.currentAppearance(request.from);
    this.cancel();
    const run: Run = { cancelled: false, static: false, animations: new Set(), wake: null };
    this.run = run;
    const current = () => this.run === run && !run.cancelled && request.isCurrent();
    const animated = () => !run.static && !this.options.reduceMotion() && !this.options.isHidden();
    try {
      if (exitStart && request.from !== request.to && animated()) {
        const exit = this.animate(run, request.from, [exitStart,
          { opacity: 0, transform: 'translateY(-3px)' }],
        { duration: EXIT_MS, easing: EASE_IN, fill: 'both' });
        await this.wait(run, exit ? [exit] : [], EXIT_MS);
      }
      if (!current()) return 'cancelled';
      request.commit();
      const focusAtCommit = request.to.ownerDocument.activeElement;
      // The outgoing panel is now hidden by the caller. Release its effect.
      this.cancelAnimations(run);
      if (!current()) return 'cancelled';
      if (request.from !== request.to && animated()) {
        // Immediate page switches keep the text and controls at their final
        // coordinates, including when the player changes tools mid-fade.
        const frames = request.enterOnly
          ? [{ opacity: 0.78 }, { opacity: 1 }]
          : [{ opacity: 0, transform: 'translateY(3px)' }, { opacity: 1, transform: 'translateY(0)' }];
        const panel = this.animate(run, request.to, frames,
          { duration: ENTER_MS, easing: EASE_OUT, fill: 'both' });
        await this.wait(run, panel ? [panel] : [], ENTER_MS);
      }
      if (!current()) return 'cancelled';
      this.cancelAnimations(run);
      // Someone may have tapped a field while the destination was entering.
      // A decorative transition must not take that deliberate focus away.
      if (!this.options.isHidden() && request.to.ownerDocument.activeElement === focusAtCommit) request.focus?.();
      return 'completed';
    } finally {
      this.cancelAnimations(run); run.wake?.();
      if (this.run === run) this.run = null;
    }
  }

  private currentAppearance(node: HTMLElement): Keyframe {
    try {
      const style = node.ownerDocument.defaultView?.getComputedStyle(node);
      if (style) return { opacity: style.opacity, transform: style.transform };
    } catch { /* Disconnected/unavailable style inspection uses a natural start. */ }
    return { opacity: 1, transform: 'translateY(0)' };
  }

  private animate(run: Run, node: HTMLElement, frames: Keyframe[], timing: KeyframeAnimationOptions): Animation | null {
    if (typeof node.animate !== 'function') return null;
    try {
      const animation = node.animate(frames, timing);
      run.animations.add(animation);
      return animation;
    } catch { return null; } // Animation support is optional; navigation is not.
  }

  private cancelAnimations(run: Run): void {
    for (const animation of run.animations) {
      try { animation.cancel(); } catch { /* A detached animation cannot block navigation. */ }
    }
    run.animations.clear();
  }

  private async wait(run: Run, animations: Animation[], duration: number): Promise<void> {
    if (!animations.length || run.cancelled || run.static) return;
    await new Promise<void>(resolve => {
      let settled = false, timer: unknown;
      const done = () => {
        if (settled) return;
        settled = true; this.clearTimer(timer);
        if (run.wake === done) run.wake = null;
        resolve();
      };
      run.wake = done;
      timer = this.setTimer(done, duration + FALLBACK_MARGIN_MS);
      // Handle rejected finished promises immediately, including cancel().
      void Promise.all(animations.map(animation => Promise.resolve(animation.finished).catch(() => {}))).then(done);
    });
  }
}
