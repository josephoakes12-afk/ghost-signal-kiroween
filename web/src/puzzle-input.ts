// Native input/navigation shared by the daily receiver and the welcome lesson.
// It edits caller-owned mappings; it never solves, saves or awards a result.
export interface PuzzleInputOptions {
  root: HTMLElement;
  onEdit: (input: HTMLInputElement, value: string) => boolean;
  onSelect?: (input: HTMLInputElement) => void;
  onSubmit?: () => void;
  onUndo?: () => void;
  onInvalid?: (message: string) => void;
  isAvailable?: () => boolean;
  getReducedMotion?: () => boolean;
}

export class PuzzleInputController {
  private readonly document: Document;
  private readonly view: Window | null;
  private readonly values = new WeakMap<HTMLInputElement, string>();
  private readonly ignoredInput = new WeakMap<HTMLInputElement, string>();
  private readonly listeners: Array<() => void> = [];
  private composing: HTMLInputElement | null = null;
  private cancelledComposition = new WeakSet<HTMLInputElement>();
  private verticalAnchor: number | null = null;
  private verticalMove = false;
  private frame: number | null = null;
  private disposed = false;
  private keyDefault: { input: HTMLInputElement; type: string } | null = null;

  constructor(private readonly options: PuzzleInputOptions) {
    this.document = options.root.ownerDocument;
    this.view = this.document.defaultView;
    for (const type of ['focusin', 'focusout', 'click', 'keydown', 'beforeinput', 'input', 'paste', 'compositionstart', 'compositionend']) {
      this.listen(options.root, type, event => this.event(type, event));
    }
    this.listen(this.document, 'visibilitychange', () => this.refresh());
    if (this.view) {
      this.listen(this.view, 'resize', () => this.ensureVisible());
      this.listen(this.view, 'pagehide', () => { this.cancelFrame(); this.abandonComposition(); });
      this.listen(this.view, 'pageshow', () => this.refresh());
      if (this.view.visualViewport) {
        this.listen(this.view.visualViewport, 'resize', () => this.ensureVisible());
      }
    }
    this.refresh();
  }

  /** Authoritative view refreshes must not replace an unfinished IME composition. */
  setValue(input: HTMLInputElement, value: string): void {
    if (this.disposed) return;
    this.values.set(input, value);
    if (this.composing === input && !input.disabled) return;
    if (this.composing === input) this.abandonComposition();
    if (input.value !== value) input.value = value;
  }

  refresh(): void {
    if (this.disposed) return;
    if (this.composing && (!this.available(this.composing) || this.document.activeElement !== this.composing)) this.abandonComposition();
    const active = this.document.activeElement;
    const inputs = this.inputs();
    // Enter-key hints need only know whether another editable cipher is blank.
    // Collect that once instead of rescanning the entire grid for every cell.
    const blankCodes = new Set(inputs.filter(input => !input.value && this.available(input)).map(input => input.dataset.cipher));
    for (const input of inputs) {
      if (!this.values.has(input)) this.values.set(input, input.value);
      const current = active === input && this.available(input);
      const cell = input.closest('.letter-cell');
      if (cell && cell.classList.contains('is-current') !== current) cell.classList.toggle('is-current', current);
      const otherBlank = blankCodes.size > 1 || (blankCodes.size === 1 && !blankCodes.has(input.dataset.cipher));
      const hint = !input.value || otherBlank ? 'next' : 'done';
      if (input.enterKeyHint !== hint) input.enterKeyHint = hint;
    }
    if (!active || !this.available(active as HTMLInputElement)) this.cancelFrame();
  }

  dispose(): void {
    if (this.disposed) return;
    this.cancelFrame(); this.abandonComposition();
    for (const input of this.inputs()) input.closest('.letter-cell')?.classList.remove('is-current');
    this.disposed = true;
    for (const remove of this.listeners) remove();
    this.listeners.length = 0;
  }

  private inputs(): HTMLInputElement[] {
    return Array.from(this.options.root.querySelectorAll<HTMLInputElement>('.answer-input'));
  }
  private available(input: HTMLInputElement): boolean {
    return !this.disposed && !this.document.hidden && this.options.root.isConnected
      && this.options.root.contains(input) && input.matches('.answer-input') && !input.disabled && !input.readOnly
      && !input.closest('[hidden], [inert]') && this.options.isAvailable?.() !== false;
  }
  private source(event: Event): HTMLInputElement | null {
    const target = event.target as Element | null;
    if (!target || typeof target.closest !== 'function') return null;
    const input = target.closest('.answer-input') ?? target.closest('.letter-cell')?.querySelector('.answer-input');
    return input && this.options.root.contains(input) ? input as HTMLInputElement : null;
  }
  private listen(target: EventTarget, type: string, listener: (event: Event) => void): void {
    target.addEventListener(type, listener);
    this.listeners.push(() => target.removeEventListener(type, listener));
  }

  private event(type: string, event: Event): void {
    if (this.disposed) return;
    if (type === 'focusout') { queueMicrotask(() => this.refresh()); return; }
    const input = this.source(event);
    if (!input) return;
    if (type === 'compositionend') { this.endComposition(input, event as CompositionEvent); return; }
    if (['beforeinput', 'input', 'paste'].includes(type) && this.document.activeElement !== input) {
      if (event.cancelable) event.preventDefault();
      if (this.composing === input) { this.composing = null; this.cancelledComposition.add(input); }
      this.restore(input, false); return;
    }
    if (!this.available(input)) return;
    if (type === 'focusin' || type === 'click') {
      if (this.composing && this.composing !== input) this.abandonComposition();
      if (this.composing === input) return;
      this.cancelledComposition.delete(input);
      this.ignoredInput.delete(input);
      if (!this.verticalMove) this.verticalAnchor = null;
      if (type === 'click' && this.document.activeElement !== input) input.focus({ preventScroll: true });
      input.select(); this.options.onSelect?.(input); this.refresh(); this.ensureVisible(); return;
    }
    if (type === 'compositionstart') {
      this.abandonComposition(); this.cancelledComposition.delete(input);
      this.composing = input; this.ignoredInput.delete(input); return;
    }
    if (type === 'keydown') { this.key(input, event as KeyboardEvent); return; }
    if (type === 'paste') {
      const paste = event as ClipboardEvent;
      if (!paste.clipboardData) return;
      event.preventDefault();
      this.markKeyDefault(input, 'insertFromPaste');
      this.insert(input, paste.clipboardData.getData('text/plain').trim()); return;
    }
    const edit = event as InputEvent;
    const inputType = edit.inputType ?? '';
    if (edit.isComposing || this.composing === input) return;
    if (/Composition/.test(inputType)) { if (edit.cancelable) edit.preventDefault(); this.restore(input); return; }
    this.cancelledComposition.delete(input);
    if (type === 'beforeinput') {
      const action = inputType === 'insertLineBreak' || inputType === 'insertParagraph' ? 'enter' : inputType;
      if (!this.wasKeyDefault(input, action)) this.ignoredInput.delete(input);
      if (inputType === 'insertFromPaste' && this.wasKeyDefault(input, inputType)) { edit.preventDefault(); return; }
      if (inputType.startsWith('delete')) {
        if (!edit.cancelable) return;
        edit.preventDefault();
        if (!this.wasKeyDefault(input, inputType)) this.remove(input, inputType === 'deleteContentBackward');
      } else if (inputType === 'insertLineBreak' || inputType === 'insertParagraph') {
        if (!edit.cancelable) return;
        edit.preventDefault(); if (!this.wasKeyDefault(input, 'enter')) this.enter(input);
      } else if (inputType.startsWith('insert') && typeof edit.data === 'string' && edit.cancelable) {
        edit.preventDefault(); this.insert(input, edit.data);
      }
      return;
    }
    const ignored = this.ignoredInput.get(input);
    const deletion = inputType.startsWith('delete'), enter = inputType === 'insertLineBreak' || inputType === 'insertParagraph';
    if (this.wasKeyDefault(input, enter ? 'enter' : inputType)) return;
    if (!deletion && !enter && ignored !== undefined && (this.document.activeElement !== input || input.value.toUpperCase() === ignored)) {
      this.ignoredInput.delete(input);
      const authoritative = this.values.get(input) ?? ignored;
      if (input.value !== authoritative) input.value = authoritative;
      return;
    }
    this.ignoredInput.delete(input);
    if (deletion) {
      // A non-cancellable virtual edit has already changed the DOM. Use the
      // last accepted mapping to distinguish clearing from blank-backspace.
      const before = this.values.get(input) ?? '';
      if (before) this.commit(input, '', false, false);
      else this.remove(input, inputType === 'deleteContentBackward', false);
    } else if (enter) this.enter(input);
    else this.insert(input, input.value, false);
  }

  private key(input: HTMLInputElement, event: KeyboardEvent): void {
    if (event.isComposing || this.composing === input || event.keyCode === 229 || event.altKey) return;
    this.cancelledComposition.delete(input);
    const modified = event.ctrlKey || event.metaKey;
    if (modified && event.key.toLowerCase() === 'z' && !event.shiftKey && this.options.onUndo) {
      event.preventDefault(); this.options.onUndo(); this.refresh(); return;
    }
    if (modified && event.key !== 'Home' && event.key !== 'End') return;
    if (event.key === 'Backspace' || event.key === 'Delete') {
      event.preventDefault();
      this.markKeyDefault(input, event.key === 'Backspace' ? 'deleteContentBackward' : 'deleteContentForward');
      this.remove(input, event.key === 'Backspace'); return;
    }
    if (event.key === 'Enter') {
      event.preventDefault(); this.markKeyDefault(input, 'enter'); this.enter(input); return;
    }
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const editable = this.inputs().filter(item => this.available(item)), at = editable.indexOf(input);
    let destination = input;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      this.verticalAnchor = null;
      destination = editable[Math.max(0, Math.min(editable.length - 1, at + (event.key === 'ArrowRight' ? 1 : -1)))] ?? input;
    } else if (event.key === 'Home' || event.key === 'End') {
      this.verticalAnchor = null;
      const row = modified ? editable : this.row(input, editable);
      destination = (event.key === 'Home' ? row[0] : row.at(-1)) ?? input;
    } else {
      const current = input.getBoundingClientRect(), x = this.verticalAnchor ?? (current.left + current.width / 2);
      this.verticalAnchor = x;
      const direction = event.key === 'ArrowDown' ? 1 : -1, y = current.top + current.height / 2;
      const candidates = editable.map(item => { const r = item.getBoundingClientRect(); return { item, x: r.left + r.width / 2, y: r.top + r.height / 2 }; })
        .filter(item => (item.y - y) * direction > Math.max(2, current.height / 2));
      const nearestY = candidates.sort((a, b) => Math.abs(a.y - y) - Math.abs(b.y - y))[0]?.y;
      destination = candidates.filter(item => nearestY !== undefined && Math.abs(item.y - nearestY) < 2)
        .sort((a, b) => Math.abs(a.x - x) - Math.abs(b.x - x))[0]?.item ?? input;
    }
    this.focus(destination, event.key === 'ArrowUp' || event.key === 'ArrowDown');
  }
  private row(input: HTMLInputElement, editable: HTMLInputElement[]): HTMLInputElement[] {
    const current = input.getBoundingClientRect(), y = current.top + current.height / 2;
    return editable.filter(item => { const r = item.getBoundingClientRect(); return Math.abs(r.top + r.height / 2 - y) < Math.max(2, current.height / 2); });
  }
  private nextBlank(input: HTMLInputElement): HTMLInputElement | undefined {
    const all = this.inputs(), at = all.indexOf(input);
    for (let step = 1; step < all.length; step++) {
      const candidate = all[(at + step) % all.length]!;
      if (candidate.dataset.cipher !== input.dataset.cipher && !candidate.value && this.available(candidate)) return candidate;
    }
    return undefined;
  }
  private insert(input: HTMLInputElement, raw: string, expectInput = true): void {
    this.verticalAnchor = null;
    const value = raw.toUpperCase();
    if (!/^[A-Z]?$/.test(value)) {
      this.restore(input, expectInput); this.options.onInvalid?.('Enter or paste one letter from A to Z.'); return;
    }
    this.commit(input, value, !!value, expectInput);
  }
  private commit(input: HTMLInputElement, value: string, advance: boolean, expectInput = true): void {
    if (!this.available(input)) return;
    const previous = this.values.get(input) ?? input.value;
    if (!this.options.onEdit(input, value)) {
      if (input.value !== (this.values.get(input) ?? previous)) input.value = this.values.get(input) ?? previous;
      if (expectInput) this.ignoredInput.set(input, input.value); else this.ignoredInput.delete(input);
      input.select(); this.refresh(); return;
    }
    this.setValue(input, value);
    if (expectInput) this.ignoredInput.set(input, value); else this.ignoredInput.delete(input);
    this.refresh();
    const next = advance ? this.nextBlank(input) : undefined;
    if (next) this.focus(next); else if (this.available(input) && this.document.activeElement === input) { input.select(); this.ensureVisible(); }
  }
  private remove(input: HTMLInputElement, backwards: boolean, expectInput = true): void {
    this.verticalAnchor = null;
    if ((this.values.get(input) ?? input.value) || !backwards) { this.commit(input, '', false, expectInput); return; }
    const all = this.inputs(), at = all.indexOf(input);
    for (let i = at - 1; i >= 0; i--) {
      const previous = all[i]!;
      if (previous.dataset.cipher !== input.dataset.cipher && this.available(previous)) {
        this.focus(previous); this.commit(previous, '', false, false); break;
      }
    }
    if (expectInput) this.ignoredInput.set(input, ''); else this.ignoredInput.delete(input);
  }
  private enter(input: HTMLInputElement): void {
    const next = this.nextBlank(input);
    if (next) this.focus(next);
    else if (!input.value) { input.select(); this.ensureVisible(); }
    else { this.options.onSubmit?.(); this.refresh(); }
  }
  private focus(input: HTMLInputElement, vertical = false): void {
    if (!this.available(input)) return;
    this.verticalMove = vertical;
    input.focus({ preventScroll: true }); input.select();
    this.verticalMove = false; this.refresh(); this.ensureVisible();
  }
  private restore(input: HTMLInputElement, expectInput = true): void {
    const value = this.values.get(input) ?? '';
    if (input.value !== value) input.value = value;
    if (expectInput) this.ignoredInput.set(input, value); else this.ignoredInput.delete(input);
    if (this.document.activeElement === input && this.available(input)) input.select();
    this.refresh();
  }
  private endComposition(input: HTMLInputElement, event: CompositionEvent): void {
    if (this.cancelledComposition.has(input)) { this.cancelledComposition.delete(input); this.restore(input); return; }
    if (this.composing !== input) return;
    this.composing = null;
    if (!this.available(input) || this.document.activeElement !== input) { this.restore(input, false); return; }
    if (!event.data) { this.restore(input); return; }
    this.insert(input, event.data);
  }
  private abandonComposition(): void {
    const input = this.composing;
    if (!input) return;
    this.composing = null; this.cancelledComposition.add(input); this.restore(input);
  }
  private markKeyDefault(input: HTMLInputElement, type: string): void {
    const marker = { input, type }; this.keyDefault = marker;
    queueMicrotask(() => { if (this.keyDefault === marker) this.keyDefault = null; });
  }
  private wasKeyDefault(input: HTMLInputElement, type: string): boolean {
    return this.keyDefault?.input === input && this.keyDefault.type === type;
  }

  private ensureVisible(): void {
    const active = this.document.activeElement as HTMLInputElement | null;
    if (!this.view || !active || !this.available(active) || this.document.querySelector('dialog[open]')) { this.cancelFrame(); return; }
    if (this.frame !== null) return;
    this.frame = this.view.requestAnimationFrame(() => {
      this.frame = null;
      // A second tap or key can move focus again before the scheduled frame.
      const focused = this.document.activeElement as HTMLInputElement | null;
      if (!focused || !this.available(focused) || this.document.querySelector('dialog[open]')) return;
      const viewport = this.view!.visualViewport;
      const top = (viewport?.offsetTop ?? 0) + 14, bottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? this.view!.innerHeight) - 14;
      let rect = (focused.closest('.letter-cell') ?? focused).getBoundingClientRect();
      if (rect.height > bottom - top) rect = focused.getBoundingClientRect();
      const delta = rect.bottom > bottom ? rect.bottom - bottom : rect.top < top ? rect.top - top : 0;
      if (delta) this.view!.scrollBy({ top: delta, behavior: 'instant' });
    });
  }
  private cancelFrame(): void { if (this.frame !== null && this.view) this.view.cancelAnimationFrame(this.frame); this.frame = null; }
}
