// Integration Assistant-authored wordmark introduction for the approved spectral design.
// The receiver owns audio recovery; this controller introduces then retires the brand.
export interface ArrivalElements { brand: HTMLElement; stage: HTMLElement; caption: HTMLElement }
export interface ArrivalOptions { reducedMotion?: boolean; signal?: AbortSignal }
export type ArrivalOutcome = 'complete' | 'skipped' | 'cancelled';
interface ArrivalRun {
  animations: Set<Animation>;
  abort: AbortController;
  resolve: (outcome: ArrivalOutcome) => void;
  restore: () => void;
  removeAbort: () => void;
}
const EASE = 'cubic-bezier(.22,1,.36,1)';

export class ArrivalController {
  private active: ArrivalRun | null = null;
  constructor(private readonly elements: ArrivalElements,
    private readonly onPhase: (phase: 'opening' | 'docking' | 'ready') => void = () => {}) {}

  play(options: ArrivalOptions = {}): Promise<ArrivalOutcome> {
    this.cancel();
    if (options.signal?.aborted) return Promise.resolve('cancelled');
    if (options.reducedMotion) { this.phase('ready'); return Promise.resolve('skipped'); }
    const { brand, caption } = this.elements;
    const old = { transform: brand.style.transform, transformOrigin: brand.style.transformOrigin,
      opacity: brand.style.opacity, filter: brand.style.filter, inert: brand.inert,
      captionOpacity: caption.style.opacity, captionTransform: caption.style.transform, captionTop: caption.style.top };
    return new Promise(resolve => {
      const run: ArrivalRun = { animations: new Set(), abort: new AbortController(), resolve,
        restore: () => {
          Object.assign(brand.style, { transform: old.transform, transformOrigin: old.transformOrigin, opacity: old.opacity, filter: old.filter });
          brand.style.removeProperty('--wordmark-interference');
          brand.inert = old.inert;
          caption.hidden = true;
          Object.assign(caption.style, { opacity: old.captionOpacity, transform: old.captionTransform, top: old.captionTop });
        }, removeAbort: () => {} };
      this.active = run;
      if (options.signal) {
        const abort = () => { if (this.active === run) this.cancel(); };
        options.signal.addEventListener('abort', abort, { once: true });
        run.removeAbort = () => options.signal!.removeEventListener('abort', abort);
      }
      void this.present(run).catch(() => { if (this.active === run) this.finish(run, 'skipped'); });
    });
  }

  skip(): void { if (this.active) this.finish(this.active, 'skipped'); }
  cancel(): void { if (this.active) this.finish(this.active, 'cancelled'); }

  private async present(run: ArrivalRun): Promise<void> {
    const { brand, stage, caption } = this.elements;
    this.phase('opening');
    brand.inert = true;
    brand.style.transformOrigin = '0 0';
    const b = brand.getBoundingClientRect(), s = stage.getBoundingClientRect();
    const scale = Math.max(1, Math.min(2.2, (s.width - 24) / b.width));
    const x = s.left + s.width / 2 - b.left - b.width * scale / 2;
    const y = s.top + 22 - b.top;
    const centered = `translate(${x}px,${y}px) scale(${scale})`;
    caption.hidden = false;
    caption.style.top = `${22 + b.height * scale + 24}px`;
    caption.style.opacity = '0';
    brand.style.setProperty('--wordmark-interference', '4px');
    this.animate(run, caption, [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'translateY(0)' }],
      { duration: 800, delay: 450, easing: EASE });
    this.animate(run, brand,
      [{ opacity: 0, filter: 'blur(5px)', transform: `translate(${x}px,${y + 12}px) scale(${scale * .98})` },
        { opacity: 1, filter: 'blur(0px)', transform: centered }], { duration: 1050, easing: EASE });
    if (!await this.wait(run, 380)) return;
    brand.style.setProperty('--wordmark-interference', '-3px');
    if (!await this.wait(run, 180)) return;
    brand.style.setProperty('--wordmark-interference', '0px');
    if (!await this.wait(run, 850)) return;
    this.phase('docking');
    this.animate(run, caption, [{ opacity: 1, transform: 'translateY(0)' }, { opacity: 0, transform: 'translateY(-5px)' }],
      { duration: 550, easing: EASE });
    if (!await this.animate(run, brand, [{ opacity: 1, filter: 'blur(0px)', transform: centered },
      { opacity: 0, filter: 'blur(3px)', transform: `translate(${x}px,${y - 12}px) scale(${scale * .98})` }],
      { duration: 900, easing: EASE })) return;
    this.finish(run, 'complete');
  }

  private animate(run: ArrivalRun, element: HTMLElement, frames: Keyframe[], options: KeyframeAnimationOptions): Promise<boolean> {
    if (this.active !== run) return Promise.resolve(false);
    const animation = element.animate(frames, { fill: 'forwards', ...options });
    run.animations.add(animation);
    return animation.finished.then(() => this.active === run, () => false);
  }

  private wait(run: ArrivalRun, milliseconds: number): Promise<boolean> {
    return new Promise(resolve => {
      const finish = (success: boolean) => { clearTimeout(timer); run.abort.signal.removeEventListener('abort', abort); resolve(success); };
      const abort = () => finish(false);
      const timer = setTimeout(() => finish(this.active === run), milliseconds);
      run.abort.signal.addEventListener('abort', abort, { once: true });
      if (run.abort.signal.aborted) finish(false);
    });
  }

  private finish(run: ArrivalRun, outcome: ArrivalOutcome): void {
    if (this.active !== run) return;
    this.active = null;
    run.abort.abort();
    run.removeAbort();
    for (const animation of run.animations) animation.cancel();
    run.restore();
    this.phase('ready');
    run.resolve(outcome);
  }

  private phase(next: 'opening' | 'docking' | 'ready'): void {
    try { this.onPhase(next); } catch { /* Presentation callbacks never own cleanup. */ }
  }
}
