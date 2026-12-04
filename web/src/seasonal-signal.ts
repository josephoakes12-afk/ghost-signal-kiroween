/** A decorative light string on the existing, audio-timed signal surfaces.
 * This adapter never receives a solution, changes a presenter, or owns a clock.
 */
const SVG = 'http://www.w3.org/2000/svg';
const BULB_COLOURS = ['warm', 'red', 'ice', 'green'] as const;
export interface SignalLight { x: number; y: number; angle: number; energy: number; colour: string; }

/** Read only the presenter's bounded M/L sample coordinates, never SVG markup. */
function signalPoints(path: string, width: number, height: number): Array<{ x: number; y: number }> {
  if (!path || path.length > 60_000 || !/^[\sML0-9.+-]*$/.test(path)) return [];
  const tokens = path.match(/[ML]|[-+]?(?:\d+\.?\d*|\.\d+)/g) ?? [];
  if (!tokens.length || tokens.length % 3 || tokens.length > 6144) return [];
  const points: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < tokens.length; i += 3) {
    const x = Number(tokens[i + 1]), y = Number(tokens[i + 2]);
    if (!['M', 'L'].includes(tokens[i]!) || (i === 0 && tokens[i] !== 'M')
      || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > width || y < 0 || y > height
      || (points.length && x < points[points.length - 1]!.x)) return [];
    points.push({ x, y });
  }
  return points;
}

export function signalLights(path: string, count = 40, sampleHeight = 120, sampleWidth = 640): readonly SignalLight[] {
  if (!Number.isInteger(count) || count < 6 || count > 40) throw new RangeError('Light count must be bounded.');
  if (!Number.isFinite(sampleHeight) || sampleHeight <= 0 || sampleHeight > 2000) throw new RangeError('Signal dimensions must be bounded.');
  if (!Number.isFinite(sampleWidth) || sampleWidth <= 0 || sampleWidth > 4000) throw new RangeError('Signal dimensions must be bounded.');
  return lightsFromPoints(signalPoints(path, sampleWidth, sampleHeight), count, sampleHeight, sampleWidth);
}

function lightsFromPoints(points: readonly { x: number; y: number }[], count: number, sampleHeight: number, sampleWidth: number): SignalLight[] {
  const columns: Array<{ x: number; low: number; high: number }> = [];
  for (const point of points) {
    const previous = columns[columns.length - 1];
    if (previous?.x === point.x) {
      previous.low = Math.min(previous.low, point.y); previous.high = Math.max(previous.high, point.y);
    } else columns.push({ x: point.x, low: point.y, high: point.y });
  }
  let cursor = 0;
  return Array.from({ length: count }, (_, index) => {
    const x = (index + .5) / count * sampleWidth;
    while (cursor < columns.length - 1 && columns[cursor + 1]!.x <= x) cursor++;
    const before = columns[cursor], after = columns[Math.min(cursor + 1, columns.length - 1)];
    // Re-sample the recording's trace along its time axis. Archive traces have
    // mirrored endpoints: alternate their actual upper/lower contours. The
    // interpolation is bounded by those samples, with no decorative waveform.
    const value = (point: { low: number; high: number }) => index % 2 ? point.high : point.low;
    const fraction = before && after && after.x > before.x ? Math.max(0, Math.min(1, (x - before.x) / (after.x - before.x))) : 0;
    const y = before && after ? value(before) + (value(after) - value(before)) * fraction : sampleHeight / 2;
    const magnitude = Math.min(1, Math.abs(y - sampleHeight / 2) / (sampleHeight * .4));
    return { x, y, angle: 0, energy: .45 + magnitude * .55,
      colour: BULB_COLOURS[index % BULB_COLOURS.length]! };
  });
}

/** A continuous wire through the sampled bulbs, without overshooting them. */
export function signalLightWire(lights: readonly SignalLight[]): string {
  if (!lights.length) return '';
  const first = lights[0]!;
  const segments = [`M ${first.x.toFixed(2)} ${first.y.toFixed(2)}`];
  for (let i = 1; i < lights.length; i++) {
    const before = lights[i - 1]!, point = lights[i]!, middle = (before.x + point.x) / 2;
    segments.push(`C ${middle.toFixed(2)} ${before.y.toFixed(2)} ${middle.toFixed(2)} ${point.y.toFixed(2)} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`);
  }
  return segments.join(' ');
}

/** Only the presenter's own local reveal clip can be inherited. */
export function signalRevealClip(value: string | null): string | null {
  return value && /^url\(#transmission-reveal-\d+\)$/.test(value) ? value : null;
}

function node<K extends keyof SVGElementTagNameMap>(document: Document, name: K,
  attributes: Record<string, string>): SVGElementTagNameMap[K] {
  const result = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) result.setAttribute(key, value);
  return result;
}

interface Binding { svg: SVGSVGElement; group: SVGGElement; observer: MutationObserver; refresh(): void; }
let nextBulbId = 0;

export function mountSeasonalSignals(document: Document): () => void {
  const Observer = document.defaultView?.MutationObserver;
  if (!Observer) return () => {};
  const bindings = new Set<Binding>(), mounted = new WeakSet<SVGSVGElement>();
  let disposed = false;
  const attach = (svg: SVGSVGElement, trace: SVGPathElement, compact = false) => {
    if (disposed || mounted.has(svg)) return;
    const group = node(document, 'g', { class: 'seasonal-light-chain', visibility: 'hidden', 'aria-hidden': 'true', 'pointer-events': 'none' });
    const count = compact ? 18 : 40, height = compact ? 88 : 120, width = compact ? 280 : 640;
    const wire = node(document, 'path', { class: 'seasonal-light-wire', fill: 'none' });
    const bulbId = 'signal-bulb-' + ++nextBulbId;
    const definitions = node(document, 'defs', {});
    const bulb = node(document, 'g', { id: bulbId });
    bulb.append(
      node(document, 'ellipse', { class: 'seasonal-light-aura', cx: '0', cy: '0', rx: '9', ry: '11' }),
      node(document, 'path', { class: 'seasonal-light-cap', d: 'M-1.8-8H1.8V-4.5H-1.8Z' }),
      node(document, 'path', { class: 'seasonal-light-bulb', d: 'M-2.8-4.5Q-5.8 1.5 0 7Q5.8 1.5 2.8-4.5Z' }),
      node(document, 'path', { class: 'seasonal-light-shine', d: 'M-1.3-2.5Q-2.7 0-1 2.5', fill: 'none' }),
    );
    definitions.append(bulb); group.append(wire, definitions);
    const lights = Array.from({ length: count }, (_, i) => {
      const item = node(document, 'use', { class: 'seasonal-light', 'data-colour': BULB_COLOURS[i % BULB_COLOURS.length]!, href: '#' + bulbId });
      group.append(item); return item;
    });
    let previousPath: string | null = null, previousClip: string | null | undefined, previousOpacity = '';
    const refresh = () => {
      const path = trace.getAttribute('d') ?? '';
      if (path !== previousPath) {
        const points = signalPoints(path, width, height);
        svg.dataset.seasonalChain = points.length ? 'ready' : 'pending';
        const values = lightsFromPoints(points, count, height, width);
        wire.setAttribute('d', signalLightWire(values));
        lights.forEach((light, i) => {
          const value = values[i]!;
          light.setAttribute('transform', `translate(${value.x.toFixed(2)} ${value.y.toFixed(2)})${compact ? ' scale(.72)' : ''}`);
          light.style.setProperty('--light-energy', value.energy.toFixed(3));
        });
        previousPath = path;
      }
      // Referencing the SAME live clip rectangle follows reception without an
      // extra animation frame, timer, DOM measurement or early full-string flash.
      const clip = signalRevealClip(trace.getAttribute('clip-path'));
      if (clip !== previousClip) {
        if (clip) group.setAttribute('clip-path', clip); else group.removeAttribute('clip-path');
        previousClip = clip;
      }
      const opacity = trace.style.opacity;
      if (opacity !== previousOpacity) { group.style.opacity = opacity; previousOpacity = opacity; }
    };
    refresh(); svg.append(group); mounted.add(svg);
    const observer = new Observer(refresh);
    observer.observe(trace, { attributes: true, attributeFilter: ['d', 'clip-path', 'style'] });
    bindings.add({ svg, group, observer, refresh });
  };
  const scan = () => {
    if (disposed) return;
    const festive = ['winter', 'christmas'].includes(document.documentElement.dataset.theme ?? '');
    for (const binding of bindings) if (!festive || !binding.svg.isConnected) {
      binding.observer.disconnect(); binding.group.remove();
      delete binding.svg.dataset.seasonalChain; mounted.delete(binding.svg); bindings.delete(binding);
    }
    if (!festive) return;
    for (const [waveId, traceId] of [['signal-wave', 'signal-trace'], ['tutorial-wave', 'tutorial-trace']]) {
      const svg = document.getElementById(waveId!), trace = document.getElementById(traceId!);
      if (svg && trace) attach(svg as unknown as SVGSVGElement, trace as unknown as SVGPathElement);
    }
    for (const svg of Array.from(document.querySelectorAll<SVGSVGElement>('.resolution-signal-band, .past-game-link[data-waveform="ready"] .past-game-wave'))) {
      const trace = svg.querySelector<SVGPathElement>('path:not(.seasonal-light-wire)');
      if (trace) attach(svg, trace, svg.classList.contains('past-game-wave'));
    }
  };
  scan();
  const rootObservers: MutationObserver[] = [];
  const themeObserver = new Observer(scan);
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  rootObservers.push(themeObserver);
  for (const id of ['resolution-layer', 'past-games-list']) {
    const root = document.getElementById(id);
    if (!root) continue;
    const observer = new Observer(scan);
    // A gallery tile becomes ready as it enters the viewport. Build its lights
    // then, rather than mounting thousands of decorative nodes offscreen.
    observer.observe(root, id === 'past-games-list'
      ? { attributes: true, attributeFilter: ['data-waveform'], subtree: true }
      : { childList: true });
    rootObservers.push(observer);
  }
  return () => {
    if (disposed) return;
    disposed = true;
    rootObservers.forEach(observer => observer.disconnect());
    for (const { svg, group, observer } of bindings) {
      observer.disconnect(); group.remove(); delete svg.dataset.seasonalChain;
    }
    bindings.clear();
  };
}
