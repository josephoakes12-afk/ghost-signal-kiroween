export type ToastKind = 'info' | 'success' | 'error';
interface ToastEntry {
  key: string;
  message: string;
  kind: ToastKind;
  node: HTMLElement;
  remaining: number | null;
  startedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  announcement: ReturnType<typeof setTimeout> | null;
  hovered: boolean;
  focused: boolean;
  dismiss: HTMLButtonElement;
  previousFocus: Element | null;
  cleanup: Array<() => void>;
}
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const EXPIRY_MS = 6_000;

/** Quiet, local notifications. Recovery instructions and field errors belong in the form. */
export class ToastController {
  private readonly entries: ToastEntry[] = [];
  private readonly document: Document;
  private readonly polite: HTMLElement;
  private readonly assertive: HTMLElement;
  private lastOutsideFocus: HTMLElement | null = null;
  private destroyed = false;
  private readonly visibility = () => {
    for (const entry of this.entries) { this.pause(entry); this.schedule(entry); }
  };
  private readonly focusChanged = () => this.rememberOutsideFocus(this.document.activeElement);

  constructor(private readonly container: HTMLElement) {
    this.document = container.ownerDocument;
    this.polite = this.announcer('status', 'polite');
    this.assertive = this.announcer('alert', 'assertive');
    this.document.addEventListener('visibilitychange', this.visibility);
    this.document.addEventListener('focusin', this.focusChanged);
    this.rememberOutsideFocus(this.document.activeElement);
  }

  show(message: string, kind: ToastKind = 'info'): void {
    if (this.destroyed) return;
    const text = message.slice(0, 500).trim();
    if (!text) return;
    this.rememberOutsideFocus(this.document.activeElement);
    kind = kind === 'success' || kind === 'error' ? kind : 'info';
    const key = `${kind}\n${text}`;
    const repeated = this.entries.find(entry => entry.key === key);
    if (repeated) {
      this.pause(repeated); repeated.remaining = kind === 'error' ? null : EXPIRY_MS;
      this.schedule(repeated); return;
    }
    if (this.entries.length === 3) {
      // Do not discard a notification while its dismiss button has keyboard focus.
      const oldest = this.entries.find(entry => !entry.node.contains(this.document.activeElement));
      if (!oldest) return;
      this.remove(oldest);
    }
    const node = this.document.createElement('div'); node.className = 'toast'; node.dataset.kind = kind;
    const mark = this.icon('M5 10v4m4-7v10m6-10v10m4-7v4', 'toast-mark');
    const copy = this.document.createElement('p'); copy.className = 'toast-message'; copy.textContent = text;
    const dismiss = this.document.createElement('button'); dismiss.className = 'toast-dismiss'; dismiss.type = 'button';
    dismiss.setAttribute('aria-label', 'Dismiss notification');
    dismiss.append(this.icon('M7 7l10 10M17 7 7 17'));
    node.append(mark, copy, dismiss);
    const entry: ToastEntry = { key, message: text, kind, node, remaining: kind === 'error' ? null : EXPIRY_MS,
      startedAt: 0, timer: null, announcement: null, hovered: false, focused: false,
      dismiss, previousFocus: this.lastOutsideFocus, cleanup: [] };
    const listen = (target: HTMLElement, event: string, listener: EventListener) => {
      target.addEventListener(event, listener); entry.cleanup.push(() => target.removeEventListener(event, listener));
    };
    listen(node, 'pointerenter', () => { this.pause(entry); entry.hovered = true; });
    listen(node, 'pointerleave', () => { entry.hovered = false; this.schedule(entry); });
    listen(node, 'focusin', () => { this.pause(entry); entry.focused = true; });
    listen(node, 'focusout', event => {
      const next = (event as FocusEvent).relatedTarget;
      if (next && node.contains(next as Node)) return;
      entry.focused = false; this.schedule(entry);
    });
    listen(dismiss, 'click', () => this.remove(entry));
    this.entries.push(entry); this.container.append(node); this.schedule(entry);
    // The empty live regions already exist in the document before their text changes.
    // Visual cards do not own competing live roles. Dedupe never reannounces a card.
    const announcer = kind === 'error' ? this.assertive : this.polite;
    announcer.textContent = '';
    entry.announcement = setTimeout(() => {
      entry.announcement = null;
      if (!this.destroyed && this.entries.includes(entry)) announcer.textContent = text;
    }, 0);
  }

  private announcer(role: string, live: string): HTMLElement {
    const node = this.document.createElement('div'); node.className = 'toast-announcer';
    node.setAttribute('role', role); node.setAttribute('aria-live', live); node.setAttribute('aria-atomic', 'true');
    this.document.body.append(node); return node;
  }

  /** Resolve one source message without clearing unrelated account notifications. */
  dismiss(message: string): void {
    const text = message.slice(0, 500).trim();
    for (const entry of [...this.entries]) if (entry.key.slice(entry.key.indexOf('\n') + 1) === text) this.remove(entry);
  }

  private icon(pathData: string, className?: string): SVGSVGElement {
    const svg = this.document.createElementNS(SVG_NAMESPACE, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '24'); svg.setAttribute('height', '24');
    svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false');
    if (className) svg.setAttribute('class', className);
    const path = this.document.createElementNS(SVG_NAMESPACE, 'path');
    path.setAttribute('d', pathData); path.setAttribute('fill', 'none'); path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.5'); path.setAttribute('stroke-linecap', 'round');
    svg.append(path); return svg;
  }

  private pause(entry: ToastEntry): void {
    if (entry.timer === null) return;
    clearTimeout(entry.timer); entry.timer = null;
    if (entry.remaining !== null) entry.remaining = Math.max(0, entry.remaining - Math.max(0, this.now() - entry.startedAt));
  }
  private schedule(entry: ToastEntry): void {
    if (this.destroyed || entry.remaining === null || entry.timer !== null
      || entry.hovered || entry.focused || this.document.hidden) return;
    entry.startedAt = this.now();
    entry.timer = setTimeout(() => { entry.timer = null; this.remove(entry); }, entry.remaining);
  }
  private now(): number { return this.document.defaultView?.performance.now() ?? Date.now(); }
  private validReturnControl(value: Element | null): value is HTMLElement {
    return !!value && value !== this.document.body && value !== this.document.documentElement && value.isConnected
      && typeof (value as HTMLElement).focus === 'function'
      && !value.matches(':disabled, [aria-disabled="true"]')
      && !value.closest('[hidden], [inert], [aria-hidden="true"]');
  }
  private rememberOutsideFocus(value: Element | null): void {
    if (this.validReturnControl(value) && !this.container.contains(value)) this.lastOutsideFocus = value;
  }
  private remove(entry: ToastEntry, restoreFocus = true): void {
    this.pause(entry);
    const index = this.entries.indexOf(entry);
    if (index < 0) return;
    const heldFocus = entry.node.contains(this.document.activeElement);
    this.entries.splice(index, 1);
    if (entry.announcement !== null) clearTimeout(entry.announcement);
    const announcer = entry.kind === 'error' ? this.assertive : this.polite;
    if (announcer.textContent === entry.message) announcer.textContent = '';
    for (const cleanup of entry.cleanup) cleanup();
    entry.node.remove();
    if (restoreFocus && heldFocus) {
      const previous = entry.previousFocus;
      const target = this.validReturnControl(this.lastOutsideFocus) ? this.lastOutsideFocus
        : this.validReturnControl(previous) ? previous
        : this.entries.find(other => this.validReturnControl(other.dismiss))?.dismiss;
      target?.focus({ preventScroll: true });
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true; this.document.removeEventListener('visibilitychange', this.visibility);
    this.document.removeEventListener('focusin', this.focusChanged);
    for (const entry of [...this.entries]) this.remove(entry, false);
    this.polite.remove(); this.assertive.remove();
  }
}
