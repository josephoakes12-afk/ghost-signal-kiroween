// Integration Assistant-authored presentation of a server-confirmed solve. The caller supplies
// authoritative plaintext; this controller never solves or looks up a puzzle.
import { readTransmission, sampleWaveformPath, type TransmissionRecording } from './transmission.js';
import { isTouchHeightResize } from './motion-preference.js';

export type ResolutionPhase = 'gathering' | 'wave' | 'unlocking' | 'letters' | 'settled' | 'cancelled' | 'error';
export interface ResolutionElements {
  stage: HTMLElement;
  wave: SVGSVGElement;
  trace: SVGPathElement;
  grid: HTMLElement;
  glyphLayer: HTMLElement;
  panel: HTMLElement;
  message: HTMLElement;
}
export interface ResolutionCallbacks {
  onPhase?: (phase: ResolutionPhase) => void;
  onSettled?: () => void;
}
export interface ResolutionOptions { reducedMotion?: boolean; signal?: AbortSignal }
export interface ResolutionOutcome { status: 'settled' | 'cancelled' | 'error'; skipped: boolean; error?: Error }
interface Run {
  plaintext: string;
  viewportWidth: number;
  path: string;
  sources: HTMLInputElement[];
  abort: AbortController;
  animations: Set<Animation>;
  generation: number;
  resolve: (outcome: ResolutionOutcome) => void;
  restore: () => void;
  removeExternalAbort: () => void;
  observer?: ResizeObserver;
  deadline?: number;
}
const EASE = 'cubic-bezier(.22,1,.36,1)';
const SVG = 'http://www.w3.org/2000/svg';
// These are presentation offsets, not a shuffled recording. Bands keep their
// original time positions and retain the exact path recovered from the WAV.
const BAND_OFFSETS = [8, -7, 10, -9, 6, -5] as const;

function assertPlaintext(plaintext: string, ciphertext?: string): void {
  if (!/^[A-Z]+(?: [A-Z]+)*$/.test(plaintext)) throw new Error('The confirmed message must contain complete uppercase words.');
  if (ciphertext === undefined) return;
  if (!/^[A-Z]+(?: [A-Z]+)*$/.test(ciphertext) || plaintext.length !== ciphertext.length
    || [...ciphertext].some((letter, i) => (letter === ' ') !== (plaintext[i] === ' '))) {
    throw new Error('The confirmed message does not match the recovered letter layout.');
  }
  const mapping = new Map<string, string>(), assigned = new Map<string, string>();
  for (let i = 0; i < ciphertext.length; i++) {
    const coded = ciphertext[i]!, plain = plaintext[i]!;
    if (coded === ' ') continue;
    if ((mapping.has(coded) && mapping.get(coded) !== plain) || (assigned.has(plain) && assigned.get(plain) !== coded)) {
      throw new Error('The confirmed message is not a consistent substitution.');
    }
    mapping.set(coded, plain); assigned.set(plain, coded);
  }
}

export class ResolutionController {
  private active: Run | null = null;
  private generation = 0;
  private disposed = false;
  private readonly document: Document;
  private readonly view: Window;
  private readonly reduced: MediaQueryList;
  private readonly pagehide = () => this.cancel();
  private readonly visibility = () => { if (this.document.hidden) this.skip(); };
  private readonly resize = () => {
    const run = this.active;
    if (!run || isTouchHeightResize(this.view, run.viewportWidth, this.view.innerWidth)) return;
    this.skip();
  };
  private readonly preference = () => { if (this.reduced.matches) this.skip(); };

  constructor(private readonly elements: ResolutionElements, private readonly callbacks: ResolutionCallbacks = {}) {
    this.document = elements.stage.ownerDocument;
    this.view = this.document.defaultView ?? window;
    this.reduced = this.view.matchMedia('(prefers-reduced-motion: reduce)');
    this.view.addEventListener('pagehide', this.pagehide);
    this.view.addEventListener('resize', this.resize);
    this.document.addEventListener('visibilitychange', this.visibility);
    this.reduced.addEventListener('change', this.preference);
    elements.glyphLayer.setAttribute('aria-hidden', 'true');
    elements.glyphLayer.style.pointerEvents = 'none';
  }

  play(bytes: Uint8Array | TransmissionRecording, ciphertext: string, plaintext: string, options: ResolutionOptions = {}): Promise<ResolutionOutcome> {
    this.cancel();
    if (this.disposed || options.signal?.aborted) return Promise.resolve({ status: 'cancelled', skipped: false });
    let path: string, sources: HTMLInputElement[];
    try {
      assertPlaintext(plaintext, ciphertext);
      const data = readTransmission(bytes, ciphertext);
      path = sampleWaveformPath(data.samples);
      sources = Array.from(this.elements.grid.querySelectorAll<HTMLInputElement>('.answer-input'));
      if (sources.map(input => input.value).join('') !== plaintext.replace(/ /g, '')) {
        throw new Error('The completed grid does not match the confirmed message.');
      }
    } catch (error) {
      this.notify(() => this.callbacks.onPhase?.('error'));
      return Promise.resolve({ status: 'error', skipped: false, error: this.asError(error) });
    }
    const { stage, wave, trace, grid, panel } = this.elements;
    const old = {
      gridHidden: grid.hidden, gridInert: grid.inert, gridAria: grid.getAttribute('aria-hidden'),
      gridVisibility: grid.style.visibility, gridOpacity: grid.style.opacity,
      waveHidden: wave.getAttribute('hidden'), waveLabel: wave.getAttribute('aria-label'),
      waveVisibility: wave.style.visibility, waveOpacity: wave.style.opacity, waveTransform: wave.style.transform,
      tracePath: trace.getAttribute('d'), traceDash: trace.style.strokeDasharray, traceOffset: trace.style.strokeDashoffset, traceOpacity: trace.style.opacity,
      panelHidden: panel.hidden, panelAria: panel.getAttribute('aria-hidden'), panelVisibility: panel.style.visibility, panelOpacity: panel.style.opacity,
      stageMinHeight: stage.style.minHeight,
    };
    return new Promise(resolve => {
      const run: Run = { plaintext, path, sources, viewportWidth: this.view.innerWidth, abort: new AbortController(), animations: new Set(),
        generation: this.generation, resolve, removeExternalAbort: () => {}, restore: () => {
          grid.hidden = old.gridHidden; grid.inert = old.gridInert;
          Object.assign(grid.style, { visibility: old.gridVisibility, opacity: old.gridOpacity });
          this.attribute(grid, 'aria-hidden', old.gridAria);
          this.attribute(wave, 'hidden', old.waveHidden); this.attribute(wave, 'aria-label', old.waveLabel);
          Object.assign(wave.style, { visibility: old.waveVisibility, opacity: old.waveOpacity, transform: old.waveTransform });
          this.attribute(trace, 'd', old.tracePath);
          Object.assign(trace.style, { strokeDasharray: old.traceDash, strokeDashoffset: old.traceOffset, opacity: old.traceOpacity });
          panel.hidden = old.panelHidden; Object.assign(panel.style, { visibility: old.panelVisibility, opacity: old.panelOpacity });
          this.attribute(panel, 'aria-hidden', old.panelAria); stage.style.minHeight = old.stageMinHeight;
        } };
      this.active = run;
      if (options.signal) {
        const abort = () => { if (this.active === run) this.cancel(); };
        options.signal.addEventListener('abort', abort, { once: true });
        run.removeExternalAbort = () => options.signal!.removeEventListener('abort', abort);
      }
      if (options.reducedMotion || this.reduced.matches || this.document.hidden || stage.getBoundingClientRect().width <= 0) {
        this.finish(run, 'settled', false);
        return;
      }
      // A stalled browser animation can never leave a confirmed solve stuck.
      run.deadline = this.view.setTimeout(() => { if (this.active === run) this.skip(); }, 7500);
      void this.present(run).catch(error => { if (this.active === run) this.finish(run, 'error', false, this.asError(error)); });
    });
  }

  /** Saved solves resume directly, without replaying their celebration. */
  show(plaintext: string): void {
    assertPlaintext(plaintext);
    if (this.disposed) return;
    this.cancel(); this.displayMessage(plaintext);
  }

  skip(): void { if (this.active) this.finish(this.active, 'settled', true); }

  cancel(): void {
    this.generation++;
    if (this.active) this.finish(this.active, 'cancelled', false);
    else { this.elements.glyphLayer.replaceChildren(); delete this.elements.stage.dataset.resolution; }
  }

  dispose(): void {
    this.disposed = true; this.cancel();
    this.view.removeEventListener('pagehide', this.pagehide);
    this.view.removeEventListener('resize', this.resize);
    this.document.removeEventListener('visibilitychange', this.visibility);
    this.reduced.removeEventListener('change', this.preference);
  }

  private async present(run: Run): Promise<void> {
    const { stage, wave, trace, grid, glyphLayer, panel, message } = this.elements;
    const bounds = stage.getBoundingClientRect(), minimum = Number.parseFloat(this.view.getComputedStyle(stage).minHeight) || 0;
    if (typeof ResizeObserver !== 'undefined') {
      run.observer = new ResizeObserver(() => { if (this.active === run && Math.abs(stage.getBoundingClientRect().width - bounds.width) > 1) this.skip(); });
      run.observer.observe(stage);
    }
    stage.style.minHeight = `${bounds.height}px`;
    grid.inert = true; grid.setAttribute('aria-hidden', 'true');
    panel.hidden = true; glyphLayer.replaceChildren();
    this.phase(run, 'gathering'); if (this.active !== run) return;
    const originals = run.sources.map(input => {
      const rect = input.getBoundingClientRect();
      const x = rect.left - bounds.left, y = rect.top - bounds.top;
      return { glyph: this.glyph(input.value, input, rect, x, y), x, y };
    });
    wave.removeAttribute('hidden'); wave.setAttribute('aria-label', 'The recovered transmission waveform');
    Object.assign(wave.style, { visibility: 'visible', opacity: '0', transform: 'none' });
    trace.setAttribute('d', run.path);
    const length = trace.getTotalLength(); trace.style.strokeDasharray = String(length); trace.style.strokeDashoffset = String(length);
    const signal = wave.getBoundingClientRect();
    const centerY = signal.top - bounds.top + signal.height / 2;
    const bands = this.signalBands(run.path, signal, bounds);
    const { lock, shackle } = this.signalLock(signal, bounds);
    const sweep = this.document.createElement('span');
    sweep.className = 'resolution-unlock-sweep';
    Object.assign(sweep.style, { position: 'absolute', left: `${signal.left - bounds.left}px`, top: `${signal.top - bounds.top}px`,
      width: '1px', height: `${signal.height}px`, opacity: '0', pointerEvents: 'none' });
    // The original trace stays ready underneath the presentation bands. A key
    // sweep aligns those bands in place; it never rearranges or fabricates PCM.
    trace.style.opacity = '0';
    glyphLayer.append(...originals.map(({ glyph }) => glyph), ...bands, lock, sweep);
    const gather = originals.map(({ glyph, x, y }, i) => {
      const destination = (i + .5) / originals.length * Math.max(0, bounds.width - 30) + 15;
      return this.animate(run, glyph,
        [{ opacity: 1, transform: 'translate(0,0) scale(1)' },
          { opacity: 0, transform: `translate(${destination - x}px,${centerY - y}px) scale(.25)` }],
        { duration: 900, delay: Math.min(i * 8, 140), easing: EASE });
    });
    if (!await this.all(run, [
      ...gather,
      this.animate(run, grid, [{ opacity: 1 }, { opacity: 0 }], { duration: 550, easing: EASE }),
      this.animate(run, wave, [{ opacity: 0, transform: 'scaleY(.15)' }, { opacity: 1, transform: 'scaleY(1)' }], { duration: 850, delay: 190, easing: EASE }),
      this.animate(run, trace, [{ strokeDashoffset: String(length) }, { strokeDashoffset: '0' }], { duration: 850, delay: 190, easing: EASE }),
      ...bands.map((band, i) => this.animate(run, band,
        [{ opacity: 0, transform: `translateY(${BAND_OFFSETS[i]}px)` }, { opacity: .55, transform: `translateY(${BAND_OFFSETS[i]}px)` }],
        { duration: 850, delay: 190, easing: EASE })),
    ])) return;
    grid.hidden = true; glyphLayer.replaceChildren(...bands, lock, sweep);
    this.phase(run, 'wave'); if (this.active !== run) return;
    wave.setAttribute('aria-label', 'The coded transmission, ready to unlock');
    if (!await this.animate(run, lock, [{ opacity: 0, transform: 'translateY(4px)' }, { opacity: .8, transform: 'translateY(0)' }],
      { duration: 260, easing: EASE }) || !await this.wait(run, 180)) return;
    this.phase(run, 'unlocking'); if (this.active !== run) return;
    wave.setAttribute('aria-label', 'The deciphered key is unlocking the transmission');
    if (!await this.all(run, [
      this.animate(run, shackle, [{ transform: 'rotate(0deg)' }, { transform: 'translate(-1px,-1px) rotate(-34deg)' }],
        { duration: 420, easing: EASE }),
      this.animate(run, lock, [{ opacity: .8, transform: 'translateY(0)' }, { opacity: 0, transform: 'translateY(-5px)' }],
        { duration: 400, delay: 650, easing: EASE }),
      this.animate(run, sweep,
        [{ opacity: 0, transform: 'translateX(0)' }, { opacity: .85, transform: `translateX(${signal.width * .12}px)`, offset: .12 },
          { opacity: .85, transform: `translateX(${signal.width * .88}px)`, offset: .88 }, { opacity: 0, transform: `translateX(${signal.width}px)` }],
        { duration: 1150, easing: 'linear' }),
      ...bands.map((band, i) => this.animate(run, band,
        [{ opacity: .55, transform: `translateY(${BAND_OFFSETS[i]}px)` }, { opacity: 1, transform: 'translateY(0)' }],
        { duration: 640, delay: i * 90, easing: EASE })),
    ])) return;
    trace.style.opacity = '1'; glyphLayer.replaceChildren();
    wave.setAttribute('aria-label', 'The unlocked original transmission waveform');
    if (!await this.wait(run, 260)) return;
    this.renderMessage(run.plaintext);
    panel.hidden = false; panel.style.visibility = 'hidden'; panel.setAttribute('aria-hidden', 'true');
    const targets = Array.from(message.querySelectorAll<HTMLElement>('.solution-letter'));
    const columns = Math.max(1, Math.min(targets.length, Math.floor(Math.max(24, bounds.width - 24) / 24)));
    const rows = Math.ceil(targets.length / columns);
    const letters = targets.map((target, i) => {
      const rect = target.getBoundingClientRect(), row = Math.floor(i / columns), rowCount = Math.min(columns, targets.length - row * columns);
      const x = (bounds.width - rowCount * 24) / 2 + (i % columns) * 24 + (24 - rect.width) / 2;
      const y = centerY - rows * 13 + row * 26;
      const glyph = this.glyph(target.textContent ?? '', target, rect, x, y);
      glyph.style.opacity = '0';
      return { glyph, target, x, y };
    });
    glyphLayer.append(...letters.map(({ glyph }) => glyph));
    this.phase(run, 'letters'); if (this.active !== run) return;
    if (!await this.all(run, [
      this.animate(run, wave, [{ opacity: 1, transform: 'scaleY(1)' }, { opacity: 0, transform: 'scaleY(.08)' }], { duration: 650, easing: EASE }),
      ...letters.map(({ glyph }, i) => this.animate(run, glyph,
        [{ opacity: 0, transform: 'translateY(5px) scale(.58)' }, { opacity: 1, transform: 'translateY(0) scale(.68)' }],
        { duration: 620, delay: Math.min(i * 10, 180), easing: EASE })),
    ])) return;
    const origin = stage.getBoundingClientRect();
    const destinations = letters.map(({ target }) => target.getBoundingClientRect());
    if (!await this.all(run, letters.map(({ glyph, x, y }, i) => {
      const destination = destinations[i]!;
      return this.animate(run, glyph,
        [{ opacity: 1, transform: 'translate(0,0) scale(.68)' },
          { opacity: 1, transform: `translate(${destination.left - origin.left - x}px,${destination.top - origin.top - y}px) scale(1)` }],
        { duration: 1150, delay: Math.min(i * 10, 200), easing: EASE });
    }))) return;
    panel.style.visibility = 'visible'; panel.style.opacity = '1';
    const destinationHeight = Math.max(minimum, panel.getBoundingClientRect().height);
    if (!await this.all(run, [
      ...letters.map(({ glyph }) => this.animate(run, glyph, [{ opacity: 1 }, { opacity: 0 }], { duration: 210, easing: EASE })),
      this.animate(run, panel, [{ opacity: 0 }, { opacity: 1 }], { duration: 210, easing: EASE }),
      this.animate(run, stage, [{ minHeight: `${bounds.height}px` }, { minHeight: `${destinationHeight}px` }], { duration: 360, easing: EASE }),
    ])) return;
    this.finish(run, 'settled', false);
  }

  private renderMessage(plaintext: string): void {
    // Keep one natural reading while the visual letters retain individual
    // geometry for the waveform-to-message transition.
    const accessible = this.document.createElement('span');
    accessible.className = 'solution-accessible sr-only'; accessible.textContent = plaintext;
    const nodes: Node[] = [accessible];
    plaintext.split(' ').forEach((word, index) => {
      if (index) nodes.push(this.document.createTextNode(' '));
      const group = this.document.createElement('span'); group.className = 'solution-word';
      group.setAttribute('aria-hidden', 'true');
      for (const character of word) { const letter = this.document.createElement('span'); letter.className = 'solution-letter'; letter.textContent = character; group.append(letter); }
      nodes.push(group);
    });
    this.elements.message.replaceChildren(...nodes);
  }

  private signalBands(path: string, signal: DOMRect, bounds: DOMRect): SVGSVGElement[] {
    return BAND_OFFSETS.map((offset, index) => {
      const band = this.document.createElementNS(SVG, 'svg');
      band.setAttribute('class', 'resolution-signal-band');
      band.setAttribute('viewBox', '0 0 640 120'); band.setAttribute('preserveAspectRatio', 'none');
      band.setAttribute('aria-hidden', 'true'); band.setAttribute('focusable', 'false');
      band.dataset.order = String(index);
      Object.assign(band.style, { position: 'absolute', left: `${signal.left - bounds.left}px`, top: `${signal.top - bounds.top}px`,
        width: `${signal.width}px`, height: `${signal.height}px`, opacity: '0', transform: `translateY(${offset}px)`,
        clipPath: `inset(0 ${(100 - (index + 1) / BAND_OFFSETS.length * 100).toFixed(4)}% 0 ${(index / BAND_OFFSETS.length * 100).toFixed(4)}%)`,
        overflow: 'visible', pointerEvents: 'none' });
      const trace = this.document.createElementNS(SVG, 'path');
      trace.setAttribute('d', path); trace.setAttribute('fill', 'none'); trace.setAttribute('stroke', 'currentColor');
      trace.setAttribute('stroke-width', '1.6'); trace.setAttribute('stroke-linecap', 'round'); trace.setAttribute('stroke-linejoin', 'round');
      band.append(trace);
      return band;
    });
  }

  private signalLock(signal: DOMRect, bounds: DOMRect): { lock: SVGSVGElement; shackle: SVGPathElement } {
    const lock = this.document.createElementNS(SVG, 'svg');
    lock.setAttribute('class', 'resolution-lock'); lock.setAttribute('viewBox', '0 0 28 28');
    lock.setAttribute('aria-hidden', 'true'); lock.setAttribute('focusable', 'false');
    Object.assign(lock.style, { position: 'absolute', left: `${signal.left - bounds.left + signal.width / 2 - 14}px`,
      top: `${signal.top - bounds.top - 36}px`, width: '28px', height: '28px', opacity: '0', overflow: 'visible', pointerEvents: 'none' });
    const body = this.document.createElementNS(SVG, 'path'), shackle = this.document.createElementNS(SVG, 'path');
    body.setAttribute('class', 'resolution-lock-body'); body.setAttribute('d', 'M7 12H21V24H7ZM14 17V20');
    shackle.setAttribute('class', 'resolution-lock-shackle'); shackle.setAttribute('d', 'M9 12V8A5 5 0 0 1 19 8V12');
    shackle.style.transformOrigin = '9px 12px';
    for (const part of [body, shackle]) {
      part.setAttribute('fill', 'none'); part.setAttribute('stroke', 'currentColor'); part.setAttribute('stroke-width', '1.4');
      part.setAttribute('stroke-linecap', 'round'); part.setAttribute('stroke-linejoin', 'round');
    }
    lock.append(body, shackle);
    return { lock, shackle };
  }

  private displayMessage(plaintext: string): void {
    this.renderMessage(plaintext);
    const { stage, wave, grid, panel, glyphLayer } = this.elements;
    glyphLayer.replaceChildren(); grid.hidden = true; grid.inert = true; grid.setAttribute('aria-hidden', 'true');
    wave.setAttribute('hidden', ''); wave.style.visibility = 'hidden';
    panel.hidden = false; panel.style.visibility = 'visible'; panel.style.opacity = '1'; panel.removeAttribute('aria-hidden');
    stage.dataset.resolution = 'settled';
  }

  private glyph(text: string, source: HTMLElement, rect: DOMRect, x: number, y: number): HTMLSpanElement {
    const glyph = this.document.createElement('span'), style = this.view.getComputedStyle(source);
    glyph.className = 'resolution-glyph'; glyph.textContent = text;
    Object.assign(glyph.style, { position: 'absolute', left: `${x}px`, top: `${y}px`, width: `${rect.width}px`, height: `${rect.height}px`,
      font: style.font, letterSpacing: style.letterSpacing, lineHeight: style.lineHeight, display: 'grid', placeItems: 'center', textAlign: 'center', transformOrigin: '50% 50%', pointerEvents: 'none' });
    return glyph;
  }

  private animate(run: Run, element: Element, frames: Keyframe[], options: KeyframeAnimationOptions): Promise<boolean> {
    if (this.active !== run) return Promise.resolve(false);
    const animation = element.animate(frames, { fill: 'forwards', ...options }); run.animations.add(animation);
    return animation.finished.then(() => this.active === run, error => { if (this.active === run) throw error; return false; });
  }

  private async all(run: Run, animations: Promise<boolean>[]): Promise<boolean> { return (await Promise.all(animations)).every(Boolean) && this.active === run; }

  private wait(run: Run, milliseconds: number): Promise<boolean> {
    return new Promise(resolve => {
      const finish = (success: boolean) => { this.view.clearTimeout(timer); run.abort.signal.removeEventListener('abort', abort); resolve(success); };
      const abort = () => finish(false);
      const timer = this.view.setTimeout(() => finish(this.active === run), milliseconds);
      run.abort.signal.addEventListener('abort', abort, { once: true }); if (run.abort.signal.aborted) finish(false);
    });
  }

  private phase(run: Run, phase: ResolutionPhase): void { if (this.active === run) { this.elements.stage.dataset.resolution = phase; this.notify(() => this.callbacks.onPhase?.(phase)); } }

  private finish(run: Run, status: ResolutionOutcome['status'], skipped: boolean, error?: Error): void {
    if (this.active !== run) return;
    this.active = null; run.abort.abort(); run.removeExternalAbort(); run.observer?.disconnect();
    if (run.deadline !== undefined) this.view.clearTimeout(run.deadline);
    for (const animation of run.animations) animation.cancel();
    this.elements.glyphLayer.replaceChildren(); run.restore(); delete this.elements.stage.dataset.resolution;
    if (status === 'settled') this.displayMessage(run.plaintext);
    this.notify(() => this.callbacks.onPhase?.(status));
    run.resolve({ status, skipped, ...(error ? { error } : {}) });
    if (status === 'settled' && this.generation === run.generation && !this.disposed) this.notify(() => this.callbacks.onSettled?.());
  }

  private attribute(element: Element, name: string, value: string | null): void { if (value === null) element.removeAttribute(name); else element.setAttribute(name, value); }
  private notify(callback: () => void): void { try { callback(); } catch { /* Presentation callbacks cannot strand a solve. */ } }
  private asError(value: unknown): Error { return value instanceof Error ? value : new Error(String(value)); }
}
