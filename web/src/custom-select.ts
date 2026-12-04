export interface CustomSelectOptions { label?: string }

let nextSelectId = 0;

/** Progressive enhancement of a single native select; it remains the form value. */
export class CustomSelect {
  private readonly wrapper: HTMLDivElement;
  private readonly trigger: HTMLButtonElement;
  private readonly value: HTMLSpanElement;
  private readonly list: HTMLDivElement;
  private readonly label: string;
  private choices: Array<{ node: HTMLDivElement; index: number; disabled: boolean }> = [];
  private activeIndex = -1;
  private opened = false;
  private disposed = false;
  private search = '';
  private searchedAt = 0;
  private readonly cleanups: Array<() => void> = [];
  private readonly placementCleanups: Array<() => void> = [];
  private readonly observer: MutationObserver | null;
  private readonly original: { hidden: boolean; tabIndex: string | null; ariaHidden: string | null };

  constructor(private readonly select: HTMLSelectElement, options: CustomSelectOptions = {}) {
    if (select.multiple) throw new Error('CustomSelect requires a single selection.');
    if (!select.parentNode) throw new Error('CustomSelect requires an attached select.');
    const document = select.ownerDocument;
    const label = options.label ?? select.getAttribute('aria-label') ?? 'Choose an option';
    this.label = label;
    const id = `station-options-${++nextSelectId}`;
    this.original = { hidden: select.hidden, tabIndex: select.getAttribute('tabindex'), ariaHidden: select.getAttribute('aria-hidden') };
    this.wrapper = document.createElement('div'); this.wrapper.className = 'station-select';
    this.trigger = document.createElement('button'); this.trigger.type = 'button';
    this.trigger.className = 'station-select-trigger'; this.trigger.setAttribute('aria-label', label);
    this.trigger.setAttribute('aria-haspopup', 'listbox'); this.trigger.setAttribute('aria-controls', id);
    this.trigger.setAttribute('aria-expanded', 'false');
    const description = select.getAttribute('aria-describedby');
    if (description) this.trigger.setAttribute('aria-describedby', description);
    this.value = document.createElement('span'); this.value.className = 'station-select-value';
    const chevron = document.createElement('span'); chevron.className = 'station-select-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    this.trigger.append(this.value, chevron);
    this.list = document.createElement('div'); this.list.id = id; this.list.className = 'station-select-options';
    this.list.setAttribute('role', 'listbox'); this.list.setAttribute('aria-label', label);
    this.list.tabIndex = -1; this.list.hidden = true;
    select.parentNode.insertBefore(this.wrapper, select);
    this.wrapper.append(this.trigger, this.list, select);
    select.hidden = true; select.tabIndex = -1; select.setAttribute('aria-hidden', 'true');
    this.listen(this.trigger, 'click', () => this.opened ? this.close(true) : this.open());
    this.listen(this.trigger, 'keydown', event => this.key(event as KeyboardEvent));
    this.listen(this.list, 'keydown', event => this.key(event as KeyboardEvent));
    this.listen(select, 'change', () => this.refresh());
    this.listen(document, 'pointerdown', event => {
      if (this.opened && event.target instanceof Node && !this.wrapper.contains(event.target)) this.close();
    });
    this.listen(this.wrapper, 'focusout', event => {
      const next = (event as FocusEvent).relatedTarget;
      if (this.opened && (!next || !(next instanceof Node) || !this.wrapper.contains(next))) this.close();
    });
    this.observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => this.refresh());
    this.observer?.observe(select, { subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['disabled', 'label', 'value'] });
    this.refresh();
  }

  private listen(target: EventTarget, type: string, listener: EventListener): void {
    target.addEventListener(type, listener);
    this.cleanups.push(() => target.removeEventListener(type, listener));
  }

  get isOpen(): boolean { return this.opened; }

  refresh(): void {
    if (this.disposed) return;
    this.value.textContent = this.select.selectedOptions[0]?.label ?? '';
    this.trigger.setAttribute('aria-label', `${this.label}: ${this.value.textContent}`);
    this.trigger.disabled = this.select.disabled;
    this.wrapper.dataset.disabled = String(this.select.disabled);
    this.wrapper.dataset.value = this.select.value;
    const current = this.activeIndex;
    this.choices = [];
    const nodes: HTMLDivElement[] = [];
    for (let index = 0; index < this.select.options.length; index++) {
      const option = this.select.options[index];
      if (option.hidden) continue;
      const group = option.parentElement;
      const disabled = option.disabled || (group?.tagName === 'OPTGROUP' && (group as HTMLOptGroupElement).disabled);
      const node = this.select.ownerDocument.createElement('div'); node.className = 'station-select-option';
      node.id = `${this.list.id}-${index}`; node.setAttribute('role', 'option');
      node.setAttribute('aria-selected', String(option.selected)); node.setAttribute('aria-disabled', String(disabled));
      node.dataset.selected = String(option.selected); node.textContent = option.label;
      node.dataset.value = option.value;
      node.addEventListener('click', () => { if (!disabled) this.choose(index); });
      node.addEventListener('pointermove', () => { if (!disabled) this.activate(index); });
      this.choices.push({ node, index, disabled }); nodes.push(node);
    }
    this.list.replaceChildren(...nodes);
    const active = this.enabled().includes(current) ? current : this.selectedIndex();
    if (this.opened) this.place();
    this.activate(active);
    if (this.select.disabled || this.enabled().length === 0) this.close();
  }

  open(index = this.selectedIndex()): void {
    if (this.disposed || this.select.disabled || this.enabled().length === 0) return;
    const alreadyOpen = this.opened;
    this.opened = true; this.list.hidden = false;
    this.wrapper.dataset.open = 'true'; this.trigger.setAttribute('aria-expanded', 'true');
    if (!alreadyOpen) this.watchPlacement();
    this.place(); this.search = ''; this.activate(index);
    this.list.focus({ preventScroll: true });
  }

  close(focus = false): void {
    if (this.disposed) return;
    this.opened = false; this.list.hidden = true;
    this.placementCleanups.splice(0).forEach(cleanup => cleanup());
    this.list.style.removeProperty('top'); this.list.style.removeProperty('max-height');
    delete this.wrapper.dataset.placement;
    this.wrapper.dataset.open = 'false'; this.trigger.setAttribute('aria-expanded', 'false'); this.search = '';
    if (focus && !this.trigger.disabled) this.trigger.focus({ preventScroll: true });
  }

  dispose(): void {
    if (this.disposed) return;
    this.close(); this.disposed = true;
    this.observer?.disconnect(); this.cleanups.splice(0).forEach(cleanup => cleanup());
    this.wrapper.parentNode?.insertBefore(this.select, this.wrapper);
    this.wrapper.remove(); this.select.hidden = this.original.hidden;
    for (const [name, value] of [['tabindex', this.original.tabIndex], ['aria-hidden', this.original.ariaHidden]] as const) {
      if (value === null) this.select.removeAttribute(name); else this.select.setAttribute(name, value);
    }
  }

  private watchPlacement(): void {
    const view = this.select.ownerDocument.defaultView;
    if (!view) return;
    const changed = (event: Event) => {
      // Scrolling the bounded choices must not snap them back to the active item.
      if (event.type === 'scroll' && event.target instanceof Node && this.list.contains(event.target)) return;
      if (this.opened) { this.place(); this.activate(this.activeIndex); }
    };
    for (const target of [view, view.visualViewport]) {
      if (!target) continue;
      for (const type of ['resize', 'scroll']) {
        const capture = type === 'scroll';
        target.addEventListener(type, changed, capture);
        this.placementCleanups.push(() => target.removeEventListener(type, changed, capture));
      }
    }
  }

  /** Fit the measured popup inside the current visible viewport without scrolling the page. */
  private place(): void {
    const view = this.select.ownerDocument.defaultView;
    if (!this.opened || !view) return;
    const viewport = view.visualViewport;
    const height = viewport?.height ?? view.innerHeight;
    const offset = viewport?.offsetTop ?? 0;
    if (!Number.isFinite(height) || !Number.isFinite(offset) || height <= 0) return;
    const edge = Math.min(8, height / 2), gap = 8;
    const topEdge = offset + edge, bottomEdge = offset + height - edge;
    const trigger = this.trigger.getBoundingClientRect(), wrapper = this.wrapper.getBoundingClientRect();
    const measuredHeight = this.list.scrollHeight + Math.max(0, this.list.offsetHeight - this.list.clientHeight);
    const above = Math.max(0, Math.min(trigger.top - gap, bottomEdge) - topEdge);
    const below = Math.max(0, bottomEdge - Math.max(trigger.bottom + gap, topEdge));
    const upward = below < measuredHeight && above > below;
    // If the trigger moves entirely outside the viewport, keep the open choices visible.
    const available = (upward ? above : below) || Math.max(0, bottomEdge - topEdge);
    const popupHeight = Math.min(measuredHeight, available);
    const preferredTop = upward ? Math.min(trigger.top - gap, bottomEdge) - popupHeight
      : Math.max(trigger.bottom + gap, topEdge);
    const top = Math.min(Math.max(preferredTop, topEdge), bottomEdge - popupHeight);
    this.wrapper.dataset.placement = upward ? 'above' : 'below';
    this.list.style.setProperty('top', `${top - wrapper.top}px`);
    this.list.style.setProperty('max-height', `${available}px`);
  }

  private enabled(): number[] { return this.choices.filter(choice => !choice.disabled).map(choice => choice.index); }
  private selectedIndex(): number {
    const enabled = this.enabled();
    return enabled.includes(this.select.selectedIndex) ? this.select.selectedIndex : enabled[0] ?? -1;
  }
  private activate(index: number): void {
    if (!this.enabled().includes(index)) return;
    this.activeIndex = index;
    for (const choice of this.choices) choice.node.dataset.active = String(choice.index === index);
    const node = this.choices.find(choice => choice.index === index)!.node;
    this.list.setAttribute('aria-activedescendant', node.id);
    // Scroll only the popup, never the page or the phone's current viewport.
    const top = node.offsetTop, bottom = top + node.offsetHeight;
    if (top < this.list.scrollTop) this.list.scrollTop = top;
    else if (this.list.clientHeight > 0 && bottom > this.list.scrollTop + this.list.clientHeight)
      this.list.scrollTop = bottom - this.list.clientHeight;
  }
  private choose(index: number): void {
    if (this.select.disabled || !this.enabled().includes(index)) return;
    const changed = this.select.selectedIndex !== index;
    this.select.selectedIndex = index;
    this.refresh(); this.close(true);
    if (changed) this.select.dispatchEvent(new Event('change', { bubbles: true }));
  }
  private move(delta: number): void {
    const enabled = this.enabled(), current = enabled.indexOf(this.activeIndex);
    this.activate(enabled[Math.max(0, Math.min(enabled.length - 1, current + delta))]);
  }
  private key(event: KeyboardEvent): void {
    if (this.select.disabled || event.metaKey || event.ctrlKey) return;
    const key = event.key;
    if (key === 'Tab') { if (this.opened) this.close(true); return; }
    if (key === 'Escape') {
      if (this.opened) { event.preventDefault(); event.stopPropagation(); this.close(true); }
      return;
    }
    if (event.altKey && !['ArrowDown', 'ArrowUp'].includes(key)) return;
    if (['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' '].includes(key)) {
      event.preventDefault(); event.stopPropagation();
      if (event.altKey && key === 'ArrowUp') { this.close(true); return; }
      if (!this.opened) {
        const enabled = this.enabled();
        this.open(key === 'Home' ? enabled[0] : key === 'End' ? enabled[enabled.length - 1] : this.selectedIndex());
        return;
      }
      if (key === 'ArrowDown' || key === 'ArrowUp') this.move(key === 'ArrowDown' ? 1 : -1);
      else if (key === 'Home' || key === 'End') {
        const enabled = this.enabled(); this.activate(key === 'Home' ? enabled[0] : enabled[enabled.length - 1]);
      } else this.choose(this.activeIndex);
      return;
    }
    if (!event.altKey && key.length === 1 && /\S/u.test(key)) {
      event.preventDefault(); event.stopPropagation();
      if (!this.opened) this.open();
      const now = Date.now(), letter = key.toLocaleLowerCase();
      this.search = now - this.searchedAt > 700 ? letter : this.search + letter;
      this.searchedAt = now;
      if ([...this.search].every(character => character === letter)) this.search = letter;
      const enabled = this.enabled(), current = enabled.indexOf(this.activeIndex);
      const ordered = [...enabled.slice(current + 1), ...enabled.slice(0, current + 1)];
      const next = ordered.find(index => this.select.options[index].label.toLocaleLowerCase().startsWith(this.search));
      if (next !== undefined) this.activate(next);
    }
  }
}
