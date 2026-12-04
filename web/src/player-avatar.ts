/* Sidequest seed-mixer license, retained for source and browser delivery:
The MIT License (MIT)

Copyright (c) 2015-present 650 Industries, Inc. (aka Expo)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
/** Local name-seeded artwork. Seed mixing adapted from Sidequest's playerIcon.ts;
 * original Ghost Signal artwork and normalization. See docs/player-avatars.md. */
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const PALETTES = [
  ['#1b2924', '#3d5547', '#f1eddf', '#dab675'],
  ['#202925', '#49574c', '#c9d4c6', '#dab675'],
  ['#222923', '#4f5746', '#e2dcc9', '#a4b79c'],
  ['#202b2b', '#425b58', '#d6e1d7', '#dab675'],
  ['#2a2922', '#5a5742', '#e7dbc0', '#a4b79c'],
  ['#222a30', '#485e6a', '#cbdde4', '#dab675'],
  ['#2b262d', '#605264', '#ded2df', '#c6b780'],
  ['#292722', '#66583f', '#eed8b2', '#b4c4ae'],
] as const;
const BODIES = [
  'M18 46V31a14 14 0 0 1 28 0v15l-7-4-7 5-7-5Z',
  'M18 46V32c0-10 6-16 14-16s14 6 14 16v14l-6-3-8 5-8-5Z',
  'M17 46l2-16c1-8 6-13 13-13s12 5 13 13l2 16-8-3-7 5-7-5Z',
  'M14 42c3-3 3-8 3-12a15 15 0 0 1 30 0c0 4 0 9 3 12l-9 6-9-4-9 4Z',
  'M21 49V28c0-8 4-14 11-14s11 6 11 14v21l-6-5-5 6-5-6Z',
  'M15 42c0-3 3-5 3-10a14 14 0 0 1 28 0c0 5 3 7 3 10a6 6 0 0 1-11 3 7 7 0 0 1-12 0 6 6 0 0 1-11-3Z',
  'M17 47l3-17c2-10 8-15 17-15l-2 5c7 0 10 6 10 12l2 15-8-4-7 6-7-6Z',
  'M17 46V31c0-7 4-12 10-14l5 4 5-4c6 2 10 7 10 14v15l-8-3-7 6-7-6Z',
  'M17 45c3-5 1-10 2-15 1-8 6-14 13-14s12 6 13 14c1 5-1 10 2 15l-5 3-5-3-5 5-5-5-5 3Z',
] as const;
const EYES = [
  'M26 30v4m12-4v4',
  'M25 32h3m8 0h3',
  'M25 33l2-3 2 3m6 0 2-3 2 3',
  'M26 30v4m9-2h5',
  'M24 31q3 4 6 0m4 0q3 4 6 0',
  'M25 31l3 2-3 2m14-4-3 2 3 2',
  'M26 32v1m12-3v4',
  'M24 33q3-5 6 0m4 0q3-5 6 0',
] as const;
const MOUTHS = [
  'M29 39h6',
  'M29 38q3 4 6 0',
  'M30 38q2-2 4 0q1 4-2 4t-2-4Z',
  'M29 40q3-3 6 0',
  'M30 39h4m-2-1v2',
  'M29 38q3 2 6-1',
] as const;
const SIGNALS = [
  'M10 28v8m3-12v16m38-12v8m3-12v16',
  'M32 7v5m-3-2h6M10 39v4m-2-2h4m42-16v4m-2-2h4',
  'M8 28h5m-3 5h3m38-5h5m-5 5h3',
  'M10 26l5 5m-5 0 5-5m35 13 5 5m-5 0 5-5M31 8h2',
  'M8 31h5m-2-5v10m40-5h5m-2-5v10',
  'M9 24l2-3 2 3-2 3Zm42 17 2-3 2 3-2 3Z',
] as const;
const HALOS = [
  'M32 9a23 23 0 1 1 0 46 23 23 0 0 1 0-46Z',
  'M14 18a23 23 0 0 1 36 0m3 6a23 23 0 0 1-4 24m-5 4a23 23 0 0 1-24 0M13 46a23 23 0 0 1-4-22',
  'M9 32h4m38 0h4M32 9v4m0 38v4M16 16l3 3m26 26 3 3M16 48l3-3m26-26 3-3',
  'M13 24V13h11m16 0h11v11m0 16v11H40m-16 0H13V40',
] as const;

export interface PlayerAvatarOptions {
  /** Integer pixels, clamped to 16–128. Defaults to 48. */
  size?: number;
  /** Used only for a nondecorative avatar; no name or private identifier is inferred. */
  label?: string;
  /** Defaults to true when a visible name already labels the avatar. */
  decorative?: boolean;
}

export interface PlayerAvatarSpec {
  readonly version: 2;
  readonly seed: number;
  readonly background: string;
  readonly halo: string;
  readonly body: string;
  readonly accent: string;
  readonly silhouette: number;
  readonly eyes: number;
  readonly mouth: number;
  readonly signal: number;
  readonly haloStyle: number;
  readonly accessory: number;
  readonly mirrored: boolean;
}

/** Matches canonical public name keys for accepted names; never validates a name. */
export function normalizePlayerAvatarSeed(name: string): string {
  return name.slice(0, 256).normalize('NFKC').normalize('NFD')
    .replace(/[\p{M}\p{Cf}]/gu, '').trim().replace(/\s+/gu, ' ').toLowerCase();
}

export function playerAvatarSpec(name: string): PlayerAvatarSpec {
  let seed = 0x811c9dc5;
  for (const character of normalizePlayerAvatarSeed(name) || 'ghost signal') {
    seed = Math.imul(seed ^ character.codePointAt(0)!, 0x01000193) >>> 0;
  }
  // Sidequest's FNV-1a/avalanche mixer avoids storing or fetching generated art.
  seed = Math.imul(seed ^ (seed >>> 16), 0x85ebca6b) >>> 0;
  seed = Math.imul(seed ^ (seed >>> 13), 0xc2b2ae35) >>> 0;
  seed = (seed ^ (seed >>> 16)) >>> 0;
  const [background, halo, body, accent] = PALETTES[seed % PALETTES.length];
  // Reuse the stable name hash; a second mixed word gives the new details their
  // own bits rather than coupling expression, headwear and silhouette choices.
  let details = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
  details = (details ^ (details >>> 16)) >>> 0;
  return { version: 2, seed, background, halo, body, accent,
    silhouette: (seed >>> 3) % BODIES.length, eyes: (seed >>> 7) % EYES.length,
    mouth: details % MOUTHS.length, signal: (seed >>> 11) % SIGNALS.length,
    haloStyle: (details >>> 8) % HALOS.length, accessory: (details >>> 12) % 8,
    mirrored: Boolean((seed >>> 15) & 1) };
}

interface Shape { tag: 'circle' | 'path' | 'g'; attributes: Record<string, string>; children?: Shape[] }
function line(d: string, stroke: string, width = '1.3'): Shape {
  return { tag: 'path', attributes: { d, fill: 'none', stroke, 'stroke-width': width, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' } };
}
function fill(d: string, color: string): Shape { return { tag: 'path', attributes: { d, fill: color } }; }
function accessory(spec: PlayerAvatarSpec): Shape[] {
  switch (spec.accessory) {
    case 1: return [line('M32 17V9m-3 0h6', spec.accent, '1.8'),
      { tag: 'circle', attributes: { cx: '32', cy: '7', r: '2', fill: spec.accent } }];
    case 2: return [line('M19 34v-6a13 13 0 0 1 26 0v6', spec.accent, '2'),
      line('M18 29v7m28-7v7', spec.halo, '4')];
    case 3: return [fill('M20 24c0-9 4-13 12-13s12 4 12 13Z', spec.accent),
      line('M20 24h24', spec.halo, '3'),
      { tag: 'circle', attributes: { cx: '32', cy: '9', r: '3', fill: spec.body } }];
    case 4: return [fill('M18 41q14 6 28 0v5q-14 6-28 0Zm18 6v7h5v-8Z', spec.accent),
      line('M21 44q10 3 20 0', spec.halo, '0.8')];
    case 5: return [line('M27 18V9m10 9V9m-12 0h4m6 0h4', spec.accent, '1.8')];
    case 6: return [line('M20 23q12-7 24 0', spec.halo, '3'),
      fill('M28 20l4-5 4 5-4 4Z', spec.accent)];
    case 7: return [fill('M41 24l3-4 3 4-3 4Z', spec.accent),
      line('M43 24h2', spec.background, '0.8')];
    default: return [];
  }
}
function artwork(spec: PlayerAvatarSpec): Shape[] {
  return [
    { tag: 'circle', attributes: { cx: '32', cy: '32', r: '32', fill: spec.background } },
    line(HALOS[spec.haloStyle], spec.halo, '0.8'),
    { tag: 'g', attributes: spec.mirrored ? { transform: 'translate(64 0) scale(-1 1)' } : {}, children: [
      line(SIGNALS[spec.signal], spec.accent),
      fill(BODIES[spec.silhouette], spec.body),
      line(EYES[spec.eyes], '#141917', '2.8'),
      line(MOUTHS[spec.mouth], '#141917', '1.2'),
      ...accessory(spec),
    ] },
  ];
}

function optionsFor(options: PlayerAvatarOptions) {
  const size = Number.isFinite(options.size) ? Math.max(16, Math.min(128, Math.round(options.size!))) : 48;
  const decorative = options.decorative !== false;
  const label = (options.label ?? '').slice(0, 160).replace(/[\p{C}]/gu, '').trim() || 'Player avatar';
  return { size, decorative, label };
}
function rootAttributes(options: ReturnType<typeof optionsFor>): Record<string, string> {
  return { xmlns: SVG_NAMESPACE, viewBox: '0 0 64 64', width: String(options.size), height: String(options.size),
    class: 'player-avatar', focusable: 'false',
    ...(options.decorative ? { 'aria-hidden': 'true' } : { role: 'img', 'aria-label': options.label }) };
}
function escapeAttribute(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]!);
}
function serializeAttributes(attributes: Record<string, string>): string {
  return Object.entries(attributes).map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`).join('');
}
function serializeShape(shape: Shape): string {
  return `<${shape.tag}${serializeAttributes(shape.attributes)}>${(shape.children ?? []).map(serializeShape).join('')}</${shape.tag}>`;
}

/** No seed text enters the SVG. All geometry/colors come from fixed local tables. */
export function playerAvatarSvg(name: string, options: PlayerAvatarOptions = {}): string {
  return `<svg${serializeAttributes(rootAttributes(optionsFor(options)))}>${artwork(playerAvatarSpec(name)).map(serializeShape).join('')}</svg>`;
}

const rendered = new WeakMap<Element, { signature: string; node: SVGSVGElement }>();
/** Replace only this dedicated avatar container; does not change its classes or focus. */
export function renderPlayerAvatar(container: Element, name: string, options: PlayerAvatarOptions = {}): SVGSVGElement {
  const spec = playerAvatarSpec(name), resolved = optionsFor(options);
  const signature = `${spec.version}|${spec.seed}|${resolved.size}|${resolved.decorative ? '' : resolved.label}|${resolved.decorative}`;
  const previous = rendered.get(container);
  if (previous?.signature === signature && container.childElementCount === 1 && container.firstElementChild === previous.node) return previous.node;
  const document = container.ownerDocument;
  function createShape(shape: Shape): SVGElement {
    const element = document.createElementNS(SVG_NAMESPACE, shape.tag);
    for (const [key, value] of Object.entries(shape.attributes)) element.setAttribute(key, value);
    for (const child of shape.children ?? []) element.append(createShape(child));
    return element;
  }
  const node = document.createElementNS(SVG_NAMESPACE, 'svg');
  for (const [key, value] of Object.entries(rootAttributes(resolved))) node.setAttribute(key, value);
  for (const shape of artwork(spec)) node.append(createShape(shape));
  container.replaceChildren(node);
  rendered.set(container, { signature, node });
  return node;
}
