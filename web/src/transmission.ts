// Integration Assistant-authored transmission presentation. The shared Kiro codec remains the
// source of truth; neither the motion nor the sound looks up a stored message.
import { SAMPLE_RATE } from '../../src/audio/constants.js';
import { decode } from '../../src/audio/decoder.js';
import { parseWav } from '../../src/audio/wav.js';

export type TransmissionPhase = 'idle' | 'receiving' | 'recovering' | 'arranging' | 'settled' | 'cancelled' | 'error';
export interface TransmissionElements {
  stage: HTMLElement;
  wave: SVGSVGElement;
  trace: SVGPathElement;
  halo?: SVGPathElement;
  point?: SVGCircleElement;
  ticks?: SVGPathElement;
  glyphLayer: HTMLElement;
  grid: HTMLElement;
}
export interface TransmissionSettlement { skipped: boolean; reducedMotion: boolean }
export interface TransmissionCallbacks {
  onPhase?: (phase: TransmissionPhase) => void;
  onSettled?: (detail: TransmissionSettlement) => void;
  onAudioError?: () => void;
}
export interface TransmissionOptions {
  /** Archived recordings open briefly; live reception retains its real duration. */
  presentation?: 'live' | 'archive';
  sound?: boolean;
  volume?: number;
  reducedMotion?: boolean;
  signal?: AbortSignal;
}
export interface TransmissionOutcome {
  status: 'settled' | 'cancelled' | 'error';
  skipped: boolean;
  error?: Error;
}
/** One owned recording shared by reception, playback and the solved reveal. */
export class TransmissionRecording {
  readonly ciphertext: string;
  readonly durationMs: number;
  private pcm: DataView | null;
  private waveform: Float32Array | null = null;

  constructor(bytes: Uint8Array) {
    const packet = new Uint8Array(bytes);
    this.ciphertext = decode(packet);
    const { dataOffset, dataSamples } = parseWav(packet);
    this.durationMs = dataSamples / SAMPLE_RATE * 1000;
    this.pcm = new DataView(packet.buffer, dataOffset, dataSamples * 2);
  }

  get samples(): Float32Array {
    if (this.waveform) return this.waveform;
    const view = this.pcm!;
    const samples = new Float32Array(view.byteLength / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
    this.waveform = samples;
    this.pcm = null;
    return samples;
  }
}
export type TransmissionSamples = Pick<TransmissionRecording, 'samples' | 'durationMs' | 'ciphertext'>;

export function readTransmission(source: Uint8Array | TransmissionRecording, ciphertext: string): TransmissionRecording {
  const recording = source instanceof TransmissionRecording ? source : new TransmissionRecording(source);
  if (recording.ciphertext !== ciphertext) throw new Error('The transmission does not match the recovered ciphertext.');
  return recording;
}

/** A sample-domain preview, not fabricated/random activity. */
export function sampleWaveformPath(samples: Float32Array, width = 640, height = 120, points = 720): string {
  if (!samples.length || !Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0
    || !Number.isInteger(points) || points < 2 || points > 2048) throw new Error('Invalid waveform dimensions.');
  const path: string[] = [];
  for (let i = 0; i < points; i++) {
    const sample = samples[Math.floor(i / (points - 1) * (samples.length - 1))]!;
    path.push(`${i ? 'L' : 'M'} ${(i / (points - 1) * width).toFixed(2)} ${(height / 2 - sample * height * .4).toFixed(2)}`);
  }
  return path.join(' ');
}

interface Glyph { element: HTMLSpanElement; target: HTMLElement; x: number; y: number }
interface ReceptionReveal {
  definitions: SVGDefsElement;
  rectangle: SVGRectElement;
  previous: Array<{ line: SVGPathElement; clip: string | null }>;
}
interface Run {
  data: TransmissionSamples;
  targets: readonly HTMLElement[];
  abort: AbortController;
  animations: Set<Animation>;
  glyphs: Glyph[];
  phase: TransmissionPhase;
  presentation: 'live' | 'archive';
  reduced: boolean;
  soundEnabled: boolean;
  receptionStartedAt: number | null;
  pointFrame?: number;
  reveal?: ReceptionReveal;
  resolve: (outcome: TransmissionOutcome) => void;
  restoreGrid: () => void;
  restoreArchive?: () => void;
  removeExternalAbort: () => void;
  observer?: ResizeObserver;
}
interface PlayingAudio { context: AudioContext; source: AudioBufferSourceNode; gain: GainNode }
const EASE = 'cubic-bezier(.22,1,.36,1)';
let revealSequence = 0;

// Resolves on every path, including a never-resolving browser audio permission
// promise. Its rejection handler remains attached after cancellation/timeout.
function bounded(promise: Promise<unknown>, milliseconds: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    let done = false;
    const finish = (success: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve(success);
    };
    const abort = () => finish(false);
    const timer = setTimeout(() => finish(false), milliseconds);
    signal?.addEventListener('abort', abort, { once: true });
    promise.then(() => finish(true), () => finish(false));
    if (signal?.aborted) finish(false);
  });
}

export class TransmissionController {
  private active: Run | null = null;
  private audio: PlayingAudio | null = null;
  private readyData: TransmissionSamples | null = null;
  private volume = .13;
  private disposed = false;
  private epoch = 0;
  private readonly reduced: MediaQueryList;
  private readonly pagehide = () => this.cancel();
  private readonly preferenceChange = () => {
    if (this.reduced.matches && this.active) {
      this.active.reduced = true;
      this.skip();
    }
  };

  constructor(private readonly elements: TransmissionElements, private readonly callbacks: TransmissionCallbacks = {}) {
    this.reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    window.addEventListener('pagehide', this.pagehide);
    this.reduced.addEventListener('change', this.preferenceChange);
    elements.glyphLayer.setAttribute('aria-hidden', 'true');
    elements.glyphLayer.style.pointerEvents = 'none';
  }

  receive(bytes: Uint8Array | TransmissionRecording, ciphertext: string, targets: readonly HTMLElement[],
    options: TransmissionOptions = {}): Promise<TransmissionOutcome> {
    this.cancel();
    this.readyData = null;
    if (this.disposed || options.signal?.aborted) return Promise.resolve({ status: 'cancelled', skipped: false });
    let data: TransmissionSamples;
    try {
      data = readTransmission(bytes, ciphertext);
      const letters = [...ciphertext].filter(character => character !== ' ');
      if (!letters.length || targets.length !== letters.length
        || targets.some((target, i) => target.textContent !== letters[i] || !this.elements.grid.contains(target))) {
        throw new Error('The recovered ciphertext does not match its target cells.');
      }
    } catch (error) {
      this.notifyPhase('error');
      return Promise.resolve({ status: 'error', skipped: false, error: this.asError(error) });
    }
    if (options.volume !== undefined) this.setVolume(options.volume);
    const grid = this.elements.grid;
    const previous = { visibility: grid.style.visibility, inert: grid.inert, ariaHidden: grid.getAttribute('aria-hidden') };
    grid.style.visibility = 'hidden';
    grid.inert = true;
    grid.setAttribute('aria-hidden', 'true');
    return new Promise(resolve => {
      const run: Run = {
        data, targets: [...targets], abort: new AbortController(), animations: new Set(), glyphs: [],
        phase: 'receiving', presentation: options.presentation ?? 'live', reduced: options.reducedMotion ?? this.reduced.matches,
        soundEnabled: options.presentation !== 'archive' && Boolean(options.sound), receptionStartedAt: null, resolve,
        restoreGrid: () => {
          grid.style.visibility = previous.visibility;
          grid.inert = previous.inert;
          if (previous.ariaHidden === null) grid.removeAttribute('aria-hidden');
          else grid.setAttribute('aria-hidden', previous.ariaHidden);
        },
        removeExternalAbort: () => {},
      };
      this.active = run;
      if (options.signal) {
        const abort = () => { if (this.active === run) this.cancel(); };
        options.signal.addEventListener('abort', abort, { once: true });
        run.removeExternalAbort = () => options.signal!.removeEventListener('abort', abort);
      }
      void this.present(run).catch(error => {
        if (this.active === run) this.finish(run, 'error', false, this.asError(error));
      });
    });
  }

  skip(): void {
    if (this.active) this.finish(this.active, 'settled', true);
  }

  cancel(): void {
    this.epoch++;
    const run = this.active;
    this.stopAudio();
    if (run) this.finish(run, 'cancelled', false);
  }

  /** Plays the accepted PCM again, without changing glyphs, phase or inputs. */
  async replay(options: { volume?: number } = {}): Promise<boolean> {
    if (this.disposed || this.active || !this.readyData) return false;
    if (options.volume !== undefined) this.setVolume(options.volume);
    return this.playSamples(this.readyData);
  }

  setVolume(value: number): void {
    if (!Number.isFinite(value)) return;
    this.volume = Math.max(0, Math.min(1, value));
    if (this.audio) this.audio.gain.gain.value = this.volume;
  }

  /** Opt in to the remaining real PCM while the waveform is arriving. */
  setSoundEnabled(enabled: boolean): void {
    const run = this.active;
    if (!enabled) {
      if (run) run.soundEnabled = false;
      this.stopAudio();
      return;
    }
    if (!run || run.presentation === 'archive' || run.phase !== 'receiving' || run.receptionStartedAt === null || this.disposed) return;
    if (run.soundEnabled && this.audio) return;
    run.soundEnabled = true;
    void this.playSamples(run.data, run);
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
    this.readyData = null;
    window.removeEventListener('pagehide', this.pagehide);
    this.reduced.removeEventListener('change', this.preferenceChange);
  }

  private async present(run: Run): Promise<void> {
    if (run.presentation === 'archive') { await this.presentArchive(run); return; }
    const { stage, wave, trace, halo, point, ticks, glyphLayer } = this.elements;
    glyphLayer.replaceChildren();
    wave.style.opacity = '1';
    wave.style.transform = 'none';
    // Install a hard horizontal reveal before making the SVG visible. Stroke
    // dash animations alone can briefly expose the complete path on mobile.
    // The same reception clock drives this clip and the existing playhead.
    if (!run.reduced) {
      const definitions = wave.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'defs');
      const clip = wave.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'clipPath');
      const rectangle = wave.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'rect');
      const clipId = `transmission-reveal-${++revealSequence}`;
      clip.setAttribute('id', clipId);
      clip.setAttribute('clipPathUnits', 'userSpaceOnUse');
      rectangle.setAttribute('x', '0'); rectangle.setAttribute('y', '-12');
      rectangle.setAttribute('height', '144'); rectangle.setAttribute('width', '0');
      clip.append(rectangle); definitions.append(clip); wave.append(definitions);
      const previous = [trace, halo].filter((line): line is SVGPathElement => Boolean(line))
        .map(line => ({ line, clip: line.getAttribute('clip-path') }));
      run.reveal = { definitions, rectangle, previous };
      for (const { line } of previous) line.setAttribute('clip-path', `url(#${clipId})`);
    }
    const path = sampleWaveformPath(run.data.samples);
    trace.setAttribute('d', path);
    const length = trace.getTotalLength();
    for (const line of [trace, halo]) {
      if (!line) continue;
      line.setAttribute('d', path);
      line.style.strokeDasharray = String(length);
      line.style.strokeDashoffset = run.reduced ? '0' : String(length);
    }
    if (halo) halo.style.opacity = '.24';
    if (point) point.style.opacity = '0';
    if (ticks) ticks.style.opacity = '.65';
    wave.removeAttribute('hidden');
    wave.style.visibility = 'visible';
    const initialBounds = stage.getBoundingClientRect();
    if (typeof ResizeObserver !== 'undefined') {
      run.observer = new ResizeObserver(() => {
        const size = stage.getBoundingClientRect();
        if (this.active === run && (Math.abs(size.width - initialBounds.width) > 1 || Math.abs(size.height - initialBounds.height) > 1)) this.skip();
      });
      run.observer.observe(stage);
    }
    run.receptionStartedAt = performance.now();
    this.phase(run, 'receiving');
    if (this.active !== run) return;
    if (run.reduced) {
      if (run.soundEnabled) await this.playSamples(run.data, run);
      if (this.active !== run) return;
      // A static puzzle can be usable while explicitly requested sound plays.
      this.finish(run, 'settled', false, undefined, true);
      return;
    }
    if (run.soundEnabled) void this.playSamples(run.data, run);
    this.drawReceptionPoint(run);
    if (halo) void this.animate(run, halo, [{ strokeDashoffset: String(length) }, { strokeDashoffset: '0' }],
      { duration: run.data.durationMs, easing: 'linear' });
    if (!await this.animate(run, trace, [{ strokeDashoffset: String(length) }, { strokeDashoffset: '0' }],
      { duration: run.data.durationMs, easing: 'linear' })) return;
    if (this.active !== run) return;
    run.reveal?.rectangle.setAttribute('width', '640');
    this.stopReceptionPoint(run);
    this.stopAudio();
    this.phase(run, 'recovering');
    if (this.active !== run) return;
    if (!await this.wait(run, 250)) return;
    const bounds = stage.getBoundingClientRect();
    const waveBounds = wave.getBoundingClientRect();
    const columns = Math.max(1, Math.min(run.targets.length, Math.floor(bounds.width / 22)));
    const rows = Math.ceil(run.targets.length / columns);
    run.glyphs = run.targets.map((target, i) => {
      const element = document.createElement('span');
      element.className = 'transmission-glyph';
      element.textContent = target.textContent;
      const size = target.getBoundingClientRect();
      const style = getComputedStyle(target);
      const row = Math.floor(i / columns);
      const rowCount = Math.min(columns, run.targets.length - row * columns);
      const x = (bounds.width - rowCount * 22) / 2 + i % columns * 22 + (22 - size.width) / 2;
      const y = Math.max(12, waveBounds.top - bounds.top + waveBounds.height / 2 - rows * 15) + row * 30;
      Object.assign(element.style, {
        position: 'absolute', left: `${x}px`, top: `${y}px`, width: `${size.width}px`, height: `${size.height}px`,
        font: style.font, letterSpacing: style.letterSpacing, textAlign: 'center', opacity: '0', pointerEvents: 'none',
      });
      return { element, target, x, y };
    });
    // Measure the existing cells before mounting their animated copies.
    glyphLayer.append(...run.glyphs.map(({ element }) => element));
    await Promise.all([
      this.animate(run, wave, [{ opacity: 1, transform: 'scaleY(1)' }, { opacity: 0, transform: 'scaleY(.06)' }],
        { duration: 800, easing: EASE }),
      ...run.glyphs.map(({ element }, i) => this.animate(run, element,
        [{ opacity: 0, transform: 'translateY(7px) scale(.9)' }, { opacity: 1, transform: 'translateY(0) scale(1)' }],
        { duration: 650, delay: Math.min(i * 20, 240), easing: EASE })),
    ]);
    if (this.active !== run || !await this.wait(run, 200)) return;
    this.phase(run, 'arranging');
    if (this.active !== run) return;
    const origin = stage.getBoundingClientRect();
    const destinations = run.glyphs.map(({ target }) => target.getBoundingClientRect());
    await Promise.all(run.glyphs.map(({ element, x, y }, i) => {
      const destination = destinations[i]!;
      return this.animate(run, element,
        [{ transform: 'translate(0,0)', opacity: 1 },
          { transform: `translate(${destination.left - origin.left - x}px,${destination.top - origin.top - y}px)`, opacity: 1 }],
        { duration: 1150, delay: Math.min(i * 16, 250), easing: EASE });
    }));
    if (this.active !== run || !await this.wait(run, 160)) return;
    this.finish(run, 'settled', false);
  }

  /** A recorded signal opens into its existing board, without replaying reception. */
  private async presentArchive(run: Run): Promise<void> {
    const { wave, trace, halo, point, ticks, glyphLayer, grid } = this.elements;
    const previous = { opacity: wave.style.opacity, transform: wave.style.transform };
    run.restoreArchive = () => {
      wave.style.opacity = previous.opacity;
      wave.style.transform = previous.transform;
    };
    glyphLayer.replaceChildren();
    this.phase(run, 'recovering');
    if (this.active !== run) return;
    if (run.reduced) { this.finish(run, 'settled', false); return; }
    const path = sampleWaveformPath(run.data.samples);
    for (const line of [trace, halo]) {
      if (!line) continue;
      line.setAttribute('d', path);
      line.style.strokeDasharray = 'none'; line.style.strokeDashoffset = '0';
    }
    wave.style.opacity = '1'; wave.style.transform = 'none';
    if (halo) halo.style.opacity = '.18';
    if (point) point.style.opacity = '0';
    if (ticks) ticks.style.opacity = '0';
    // Fill-both effects are installed before exposure, so no complete board
    // flashes first. Interaction/semantics remain gated until finish restores it.
    const animations = [
      this.archiveAnimate(run, wave,
        [{ opacity: 1, transform: 'scaleY(1)' }, { opacity: 0, transform: 'scaleY(.08)' }],
        { duration: 240, easing: EASE }),
      this.archiveAnimate(run, grid,
        [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'translateY(0)' }],
        { duration: 340, delay: 120, easing: EASE, fill: 'both' }),
    ];
    wave.removeAttribute('hidden'); wave.style.visibility = 'visible';
    grid.style.visibility = 'visible';
    this.phase(run, 'arranging');
    if (this.active !== run) return;
    await Promise.all(animations);
    if (this.active === run) this.finish(run, 'settled', false);
  }

  private async archiveAnimate(run: Run, element: Element, frames: Keyframe[], timing: KeyframeAnimationOptions): Promise<void> {
    // Archive entry is optional polish: unsupported/rejected/stalled animation
    // must never hold the already validated recording and playable board.
    try { await bounded(this.animate(run, element, frames, timing), 600, run.abort.signal); }
    catch { /* The static board remains usable. */ }
  }

  private drawReceptionPoint(run: Run): void {
    const point = this.elements.point;
    if (this.active !== run || run.phase !== 'receiving' || run.receptionStartedAt === null) return;
    const fraction = Math.max(0, Math.min(1, (performance.now() - run.receptionStartedAt) / run.data.durationMs));
    run.reveal?.rectangle.setAttribute('width', String(fraction * 640));
    if (point) {
      const sample = run.data.samples[Math.floor(fraction * (run.data.samples.length - 1))]!;
      point.setAttribute('cx', String(fraction * 640));
      point.setAttribute('cy', String(60 - sample * 48));
      point.style.opacity = fraction < 1 ? '1' : '0';
    }
    if (fraction < 1) run.pointFrame = window.requestAnimationFrame(() => this.drawReceptionPoint(run));
  }

  private stopReceptionPoint(run: Run): void {
    if (run.pointFrame !== undefined) window.cancelAnimationFrame(run.pointFrame);
    run.pointFrame = undefined;
    if (this.elements.point) this.elements.point.style.opacity = '0';
  }

  private animate(run: Run, element: Element, frames: Keyframe[], options: KeyframeAnimationOptions): Promise<boolean> {
    if (this.active !== run) return Promise.resolve(false);
    const animation = element.animate(frames, { fill: 'forwards', ...options });
    run.animations.add(animation);
    // Keep completed fill-forwards animations until cleanup; attach rejection
    // handling before cancel() can reject Animation.finished.
    return animation.finished.then(() => this.active === run, () => false);
  }

  private wait(run: Run, milliseconds: number): Promise<boolean> {
    return new Promise(resolve => {
      const finish = (success: boolean) => {
        clearTimeout(timer);
        run.abort.signal.removeEventListener('abort', abort);
        resolve(success);
      };
      const abort = () => finish(false);
      const timer = setTimeout(() => finish(this.active === run), milliseconds);
      run.abort.signal.addEventListener('abort', abort, { once: true });
      if (run.abort.signal.aborted) finish(false);
    });
  }

  private finish(run: Run, status: TransmissionOutcome['status'], skipped: boolean, error?: Error, keepAudio = false): void {
    if (this.active !== run) return;
    this.active = null;
    run.abort.abort();
    run.removeExternalAbort();
    run.observer?.disconnect();
    this.stopReceptionPoint(run);
    for (const animation of run.animations) animation.cancel();
    if (!keepAudio) this.stopAudio();
    this.elements.glyphLayer.replaceChildren();
    this.elements.wave.setAttribute('hidden', '');
    this.elements.wave.style.visibility = 'hidden';
    if (run.reveal) {
      for (const { line, clip } of run.reveal.previous) {
        if (clip === null) line.removeAttribute('clip-path');
        else line.setAttribute('clip-path', clip);
      }
      run.reveal.definitions.remove();
      run.reveal = undefined;
    }
    this.elements.trace.style.strokeDasharray = '';
    this.elements.trace.style.strokeDashoffset = '';
    if (this.elements.halo) {
      this.elements.halo.style.strokeDasharray = '';
      this.elements.halo.style.strokeDashoffset = '';
      this.elements.halo.style.opacity = '0';
    }
    if (this.elements.ticks) this.elements.ticks.style.opacity = '0';
    run.restoreArchive?.();
    run.restoreGrid();
    if (status === 'settled') this.readyData = run.data;
    const epoch = this.epoch;
    this.notifyPhase(status);
    run.resolve({ status, skipped, ...(error ? { error } : {}) });
    if (status === 'settled' && this.epoch === epoch && !this.disposed) {
      this.notify(() => this.callbacks.onSettled?.({ skipped, reducedMotion: run.reduced }));
    }
  }

  private async playSamples(data: TransmissionSamples, run?: Run): Promise<boolean> {
    this.stopAudio();
    let playing: PlayingAudio | undefined;
    let context: AudioContext | undefined;
    try {
      const Constructor = window.AudioContext
        ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Constructor) throw new Error('Audio is unavailable.');
      context = new Constructor();
      const source = context.createBufferSource();
      const gain = context.createGain();
      playing = { context, source, gain };
      this.audio = playing;
      const buffer = context.createBuffer(1, data.samples.length, SAMPLE_RATE);
      buffer.getChannelData(0).set(data.samples);
      source.buffer = buffer;
      gain.gain.value = this.volume;
      source.connect(gain);
      gain.connect(context.destination);
      source.onended = () => { if (this.audio === playing) this.stopAudio(); };
      const resumed = context.state === 'running' || await bounded(context.resume(), 1500, run?.abort.signal);
      if (!resumed || this.audio !== playing || this.disposed || (run && (this.active !== run || !run.soundEnabled || run.phase !== 'receiving'))) {
        const current = this.audio === playing;
        if (current) this.stopAudio();
        if (!resumed && current && !this.disposed && (!run || this.active === run)) this.notify(() => this.callbacks.onAudioError?.());
        return false;
      }
      const offset = run && run.receptionStartedAt !== null ? Math.max(0, (performance.now() - run.receptionStartedAt) / 1000) : 0;
      if (offset >= data.durationMs / 1000) { this.stopAudio(); return false; }
      source.start(0, offset);
      return true;
    } catch {
      const current = playing ? this.audio === playing : !this.disposed && (!run || this.active === run);
      if (playing && current) this.stopAudio();
      if (!playing && context) { try { void context.close().catch(() => {}); } catch { /* Already closed. */ } }
      if (current && !this.disposed && (!run || this.active === run)) this.notify(() => this.callbacks.onAudioError?.());
      return false;
    }
  }

  private stopAudio(): void {
    const playing = this.audio;
    this.audio = null;
    if (!playing) return;
    playing.source.onended = null;
    try { playing.source.stop(); } catch { /* A source may not have started yet. */ }
    try { playing.source.disconnect(); playing.gain.disconnect(); } catch { /* Already disconnected. */ }
    try { void playing.context.close().catch(() => {}); } catch { /* Already closed. */ }
  }

  private phase(run: Run, phase: TransmissionPhase): void {
    if (this.active !== run) return;
    run.phase = phase;
    this.notifyPhase(phase);
  }
  private notifyPhase(phase: TransmissionPhase): void { this.notify(() => this.callbacks.onPhase?.(phase)); }
  private notify(callback: () => void): void {
    // Consumer callback failures must not leave resources alive or produce an
    // unhandled promise after cancellation. Page-level rendering owns errors.
    try { callback(); } catch { /* The controller still completes cleanup. */ }
  }
  private asError(error: unknown): Error { return error instanceof Error ? error : new Error('Transmission failed.'); }
}
