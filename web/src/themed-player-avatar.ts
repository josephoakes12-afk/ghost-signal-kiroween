import {
  playerAvatarSvg as originalAvatarSvg,
  renderPlayerAvatar as renderOriginalAvatar,
  type PlayerAvatarOptions as OriginalAvatarOptions,
} from './player-avatar.js';
import { seasonalAvatarArtwork, seasonalAvatarSpec, type Shape } from './seasonal-avatar-art.js';

export type PlayerAvatarTheme = 'original' | 'halloween' | 'winter' | 'christmas';
export interface PlayerAvatarOptions extends OriginalAvatarOptions {
  /** Omit for the document's current theme; useful for fixed artwork previews. */
  theme?: PlayerAvatarTheme;
}

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const HOST_MARKER = 'data-player-avatar-host';
const tracked = new WeakMap<Element, { name: string; options: PlayerAvatarOptions; node: SVGSVGElement }>();
const rendered = new WeakMap<Element, { signature: string; node: SVGSVGElement }>();

function themeFor(value: unknown): PlayerAvatarTheme {
  return value === 'halloween' || value === 'winter' || value === 'christmas' ? value : 'original';
}
function documentTheme(document: Document): PlayerAvatarTheme {
  return themeFor(document.documentElement?.dataset?.theme ?? document.documentElement?.getAttribute?.('data-theme'));
}
function resolveOptions(options: PlayerAvatarOptions) {
  const size = Number.isFinite(options.size) ? Math.max(16, Math.min(128, Math.round(options.size!))) : 48;
  const decorative = options.decorative !== false;
  const label = (options.label ?? '').slice(0, 160).replace(/[\p{C}]/gu, '').trim() || 'Player avatar';
  return { size, decorative, label };
}
function attributes(options: ReturnType<typeof resolveOptions>, theme: PlayerAvatarTheme): Record<string, string> {
  return { xmlns: SVG_NAMESPACE, viewBox: '0 0 64 64', width: String(options.size), height: String(options.size),
    class: 'player-avatar', focusable: 'false', 'data-avatar-theme': theme,
    ...(options.decorative ? { 'aria-hidden': 'true' } : { role: 'img', 'aria-label': options.label }) };
}
function escapeAttribute(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]!);
}
function serializeAttributes(values: Record<string, string>): string {
  return Object.entries(values).map(([key, value]) => ` ${key}="${escapeAttribute(value)}"`).join('');
}
function serializeShape(shape: Shape): string {
  return `<${shape.tag}${serializeAttributes(shape.attributes)}>${(shape.children ?? []).map(serializeShape).join('')}</${shape.tag}>`;
}

/** Pure export: no browser state, private identity, network or stored image. */
export function playerAvatarSvg(name: string, options: PlayerAvatarOptions = {}): string {
  const theme = themeFor(options.theme);
  if (theme === 'original') return originalAvatarSvg(name, options);
  return `<svg${serializeAttributes(attributes(resolveOptions(options), theme))}>${seasonalAvatarArtwork(seasonalAvatarSpec(name, theme)).map(serializeShape).join('')}</svg>`;
}

/** A dedicated avatar host only; the unmodified v2 renderer owns Original. */
export function renderPlayerAvatar(container: Element, name: string, options: PlayerAvatarOptions = {}): SVGSVGElement {
  const theme = options.theme === undefined ? documentTheme(container.ownerDocument) : themeFor(options.theme);
  const resolved = resolveOptions(options);
  let node: SVGSVGElement;
  if (theme === 'original') node = renderOriginalAvatar(container, name, options);
  else {
    const spec = seasonalAvatarSpec(name, theme);
    const signature = `${spec.version}|${spec.theme}|${spec.seed}|${resolved.size}|${resolved.decorative ? '' : resolved.label}|${resolved.decorative}`;
    const previous = rendered.get(container);
    if (previous?.signature === signature && container.childElementCount === 1 && container.firstElementChild === previous.node) node = previous.node;
    else {
      const document = container.ownerDocument;
      function createShape(shape: Shape): SVGElement {
        const element = document.createElementNS(SVG_NAMESPACE, shape.tag);
        for (const [key, value] of Object.entries(shape.attributes)) element.setAttribute(key, value);
        for (const child of shape.children ?? []) element.append(createShape(child));
        return element;
      }
      node = document.createElementNS(SVG_NAMESPACE, 'svg');
      for (const [key, value] of Object.entries(attributes(resolved, theme))) node.setAttribute(key, value);
      for (const shape of seasonalAvatarArtwork(spec)) node.append(createShape(shape));
      container.replaceChildren(node);
      rendered.set(container, { signature, node });
    }
  }
  // A WeakMap retains no detached host. Only the bounded public-name seed is
  // remembered; no name, email or account identifier is put into attributes.
  if (!tracked.has(container) || container.getAttribute?.(HOST_MARKER) === null) container.setAttribute(HOST_MARKER, '');
  tracked.set(container, { name: name.slice(0, 256), options: { ...resolved,
    ...(options.theme === undefined ? {} : { theme: themeFor(options.theme) }) }, node });
  return node;
}

/** Called by the existing theme-change hook, without a new observer or timer. */
export function refreshPlayerAvatarThemes(document: Document): void {
  if (typeof document.querySelectorAll !== 'function') return;
  for (const host of Array.from(document.querySelectorAll(`[${HOST_MARKER}]`))) {
    const saved = tracked.get(host);
    if (!saved) continue;
    // Logout clears the rail's child. Never restore its former public identity
    // merely because the visitor changes the appearance afterwards.
    if (host.childElementCount !== 1 || host.firstElementChild !== saved.node) {
      tracked.delete(host); rendered.delete(host); host.removeAttribute(HOST_MARKER); continue;
    }
    if (saved.options.theme === undefined) renderPlayerAvatar(host, saved.name, saved.options);
  }
}
