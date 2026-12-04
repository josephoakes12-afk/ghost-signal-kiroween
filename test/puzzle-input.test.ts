import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { PuzzleInputController } from '../web/src/puzzle-input.js';

class FakeClasses {
  constructor(private readonly element: FakeElement) {}
  toggle(name: string, force?: boolean): boolean {
    const values = new Set(this.element.className.split(' ').filter(Boolean));
    const enabled = force ?? !values.has(name);
    if (enabled) values.add(name); else values.delete(name);
    this.element.className = [...values].join(' '); return enabled;
  }
  remove(name: string): void { this.toggle(name, false); }
  contains(name: string): boolean { return this.element.className.split(' ').includes(name); }
}
class FakeViewport extends EventTarget { offsetTop = 0; height = 800 }
class FakeView extends EventTarget {
  readonly visualViewport = new FakeViewport();
  readonly frames = new Map<number, FrameRequestCallback>();
  readonly scrolls: ScrollToOptions[] = [];
  innerHeight = 800;
  private nextFrame = 0;
  requestAnimationFrame(callback: FrameRequestCallback): number { const id = ++this.nextFrame; this.frames.set(id, callback); return id; }
  cancelAnimationFrame(id: number): void { this.frames.delete(id); }
  scrollBy(options: ScrollToOptions): void { this.scrolls.push(options); }
  flush(): void { const frames = [...this.frames]; this.frames.clear(); for (const [, callback] of frames) callback(0); }
}
class FakeDocument extends EventTarget {
  activeElement: FakeElement | null = null;
  hidden = false;
  dialogOpen = false;
  root!: FakeElement;
  constructor(readonly defaultView: FakeView | null) { super(); }
  querySelector(): FakeElement | null { return this.dialogOpen ? this.root : null; }
}
class FakeElement extends EventTarget {
  readonly classList = new FakeClasses(this);
  readonly dataset: Record<string, string> = {};
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  className = '';
  disabled = false;
  readOnly = false;
  hidden = false;
  inert = false;
  isConnected = true;
  value = '';
  enterKeyHint = '';
  selects = 0;
  focuses: FocusOptions[] = [];
  rect = { left: 0, top: 100, width: 44, height: 51 };
  constructor(readonly ownerDocument: FakeDocument) { super(); }
  append(child: FakeElement): void { child.parentElement = this; this.children.push(child); }
  matches(selector: string): boolean {
    return selector.split(',').some(item => {
      const match = item.trim();
      if (match.startsWith('.')) return this.classList.contains(match.slice(1));
      if (match === '[hidden]') return this.hidden;
      if (match === '[inert]') return this.inert;
      return false;
    });
  }
  closest(selector: string): FakeElement | null { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
  contains(target: FakeElement): boolean { return target === this || this.children.some(child => child.contains(target)); }
  querySelectorAll(selector: string): FakeElement[] {
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector: string): FakeElement | null { return this.querySelectorAll(selector)[0] ?? null; }
  select(): void { this.selects++; }
  focus(options: FocusOptions = {}): void {
    this.focuses.push(options);
    const previous = this.ownerDocument.activeElement;
    this.ownerDocument.activeElement = this;
    if (previous !== this) {
      if (previous) emit(this.ownerDocument.root, 'focusout', previous);
      emit(this.ownerDocument.root, 'focusin', this);
    }
  }
  getBoundingClientRect(): DOMRect {
    return { ...this.rect, x: this.rect.left, y: this.rect.top, bottom: this.rect.top + this.rect.height,
      right: this.rect.left + this.rect.width, toJSON: () => ({ ...this.rect }) } as DOMRect;
  }
}
function emit(root: FakeElement, type: string, target: FakeElement, props: Record<string, unknown> = {}, cancelable = true): Event {
  const event = new Event(type, { bubbles: true, cancelable });
  Object.defineProperty(event, 'target', { value: target });
  for (const [key, value] of Object.entries(props)) Object.defineProperty(event, key, { value });
  root.dispatchEvent(event); return event;
}
interface Cell { cipher: string; value?: string; locked?: boolean; x?: number; y?: number }
function surface(t: TestContext, cells: Cell[], withView = true) {
  const view = withView ? new FakeView() : null, document = new FakeDocument(view), root = new FakeElement(document);
  document.root = root;
  const inputs = cells.map((cell, i) => {
    const wrapper = new FakeElement(document); wrapper.className = 'letter-cell';
    const input = new FakeElement(document); input.className = 'answer-input'; input.dataset.cipher = cell.cipher;
    input.value = cell.value ?? ''; input.disabled = !!cell.locked;
    input.rect = { left: cell.x ?? i * 50, top: cell.y ?? 100, width: 44, height: 51 }; wrapper.rect = { ...input.rect, height: 88 };
    wrapper.append(input); root.append(wrapper); return input;
  });
  let available = true, submitted = 0, undone = 0;
  const edits: Array<{ cipher: string; value: string }> = [], invalid: string[] = [], selected: string[] = [];
  const mapping = Object.fromEntries(inputs.map(input => [input.dataset.cipher!, input.value]));
  const history: Record<string, string>[] = [];
  let controller!: PuzzleInputController;
  controller = new PuzzleInputController({ root: root as unknown as HTMLElement,
    isAvailable: () => available,
    onEdit: (field, value) => {
      const cipher = field.dataset.cipher!;
      if (value && Object.entries(mapping).some(([other, plain]) => other !== cipher && plain === value)) return false;
      if (mapping[cipher] !== value) { history.push({ ...mapping }); edits.push({ cipher, value }); }
      mapping[cipher] = value;
      for (const input of inputs) controller.setValue(input as unknown as HTMLInputElement, mapping[input.dataset.cipher!]!);
      return true;
    },
    onSelect: input => selected.push(input.dataset.cipher!),
    onSubmit: () => submitted++,
    onUndo: () => { undone++; const previous = history.pop(); if (previous) {
      Object.assign(mapping, previous);
      for (const input of inputs) controller.setValue(input as unknown as HTMLInputElement, mapping[input.dataset.cipher!]!);
    } },
    onInvalid: message => invalid.push(message),
  });
  t.after(() => controller.dispose());
  const key = (at: number, key: string, modifiers: Record<string, unknown> = {}) => emit(root, 'keydown', inputs[at]!, { key, ...modifiers });
  const before = (at: number, data: string | null, inputType = 'insertText', cancelable = true) => emit(root, 'beforeinput', inputs[at]!, { data, inputType, isComposing: false }, cancelable);
  const focus = (at: number) => inputs[at]!.focus({ preventScroll: true });
  return { controller, root, inputs, document, view, edits, invalid, mapping, selected, key, before, focus,
    available: (value: boolean) => { available = value; controller.refresh(); }, submitted: () => submitted, undone: () => undone };
}

test('native cell selection supports label taps and retaps without initial autofocus', t => {
  const f = surface(t, [{ cipher: 'A', value: 'N' }, { cipher: 'A', value: 'N' }, { cipher: 'B', locked: true, value: 'O' }]);
  assert.equal(f.document.activeElement, null); assert.equal(f.view!.frames.size, 0);
  emit(f.root, 'click', f.inputs[0]!.parentElement!);
  assert.equal(f.document.activeElement, f.inputs[0]); assert.equal(f.inputs[0]!.focuses[0]!.preventScroll, true);
  assert.equal(f.inputs[0]!.parentElement!.classList.contains('is-current'), true);
  assert.equal(f.inputs[1]!.parentElement!.classList.contains('is-current'), false);
  const selected = f.inputs[0]!.selects;
  emit(f.root, 'click', f.inputs[0]!); assert.ok(f.inputs[0]!.selects > selected);
  emit(f.root, 'click', f.inputs[2]!.parentElement!); assert.equal(f.document.activeElement, f.inputs[0]);
});

test('accepted letters replace and advance over filled, repeated and locked mappings, wrapping only to blanks', t => {
  const f = surface(t, [{ cipher: 'A', value: 'N' }, { cipher: 'B', value: 'O' }, { cipher: 'A', value: 'N' }, { cipher: 'C' }, { cipher: 'D', value: 'T', locked: true }, { cipher: 'E' }]);
  f.focus(0); assert.equal(f.before(0, 's').defaultPrevented, true);
  assert.equal(f.mapping.A, 'S'); assert.equal(f.inputs[2]!.value, 'S'); assert.equal(f.document.activeElement, f.inputs[3]);
  f.before(3, 'm'); assert.equal(f.document.activeElement, f.inputs[5]);
  f.before(5, 'i'); assert.equal(f.document.activeElement, f.inputs[5]); assert.equal(f.submitted(), 0);
  assert.equal(f.inputs[5]!.enterKeyHint, 'done');
  f.controller.setValue(f.inputs[0] as unknown as HTMLInputElement, ''); f.mapping.A = '';
  f.before(5, 'i'); assert.equal(f.document.activeElement, f.inputs[0]);
});

test('enter-key hints exclude same-code, locked and hidden blanks and follow editing availability', t => {
  const f = surface(t, [{ cipher: 'A', value: 'N' }, { cipher: 'A' }, { cipher: 'B', value: 'O' },
    { cipher: 'C', locked: true }, { cipher: 'D' }, { cipher: 'E' }]);
  f.inputs[4]!.readOnly = true;
  f.inputs[5]!.parentElement!.hidden = true;
  f.controller.refresh();
  assert.equal(f.inputs[0]!.enterKeyHint, 'done', 'Another blank occurrence of the same code is not the next mapping.');
  assert.equal(f.inputs[2]!.enterKeyHint, 'next', 'A different editable blank remains.');
  assert.equal(f.inputs[1]!.enterKeyHint, 'next');
  f.inputs[4]!.readOnly = false; f.controller.refresh();
  assert.equal(f.inputs[0]!.enterKeyHint, 'next');
  f.controller.setValue(f.inputs[4] as unknown as HTMLInputElement, 'T'); f.controller.refresh();
  assert.equal(f.inputs[0]!.enterKeyHint, 'done');
  f.focus(0); f.root.inert = true; f.controller.refresh();
  assert.equal(f.inputs[2]!.enterKeyHint, 'done');
  assert.equal(f.inputs[0]!.parentElement!.classList.contains('is-current'), false);
  f.root.inert = false; f.controller.refresh();
  assert.equal(f.inputs[2]!.enterKeyHint, 'next');
  assert.equal(f.inputs[0]!.parentElement!.classList.contains('is-current'), true);
  assert.equal(f.inputs[0]!.value, 'N', 'Hint refresh never edits the field or its composition.');
});

test('duplicate guesses and multi-letter paste reject atomically and never move the active field', t => {
  const f = surface(t, [{ cipher: 'A', value: 'N' }, { cipher: 'B', value: 'O' }, { cipher: 'C' }]);
  f.focus(0); f.before(0, 'o'); assert.equal(f.mapping.A, 'N'); assert.equal(f.document.activeElement, f.inputs[0]);
  emit(f.root, 'input', f.inputs[0]!, { inputType: 'insertText', data: 'O' }); assert.equal(f.document.activeElement, f.inputs[0]);
  const paste = (text: string) => emit(f.root, 'paste', f.inputs[0]!, { clipboardData: { getData: () => text } });
  assert.equal(paste('Ab').defaultPrevented, true); assert.equal(f.mapping.A, 'N'); assert.equal(f.invalid.length, 1);
  paste(' k '); assert.equal(f.mapping.A, 'K'); assert.equal(f.document.activeElement, f.inputs[2]);
  f.focus(0); f.before(0, 'ß'); assert.equal(f.mapping.A, 'K'); assert.equal(f.invalid.length, 2);
});

test('backspace clears current then previous distinct editable mapping once, while Delete stays and locks survive', async t => {
  const f = surface(t, [{ cipher: 'A', value: 'N' }, { cipher: 'B', value: 'O' }, { cipher: 'B', value: 'O' }, { cipher: 'C', value: 'T', locked: true }, { cipher: 'D' }]);
  f.focus(4); assert.equal(f.before(4, null, 'deleteContentBackward').defaultPrevented, true);
  assert.equal(f.document.activeElement, f.inputs[2]); assert.equal(f.mapping.B, ''); assert.equal(f.inputs[1]!.value, ''); assert.equal(f.edits.length, 1);
  f.key(2, 'Backspace'); f.before(2, null, 'deleteContentBackward');
  assert.equal(f.mapping.A, ''); assert.equal(f.edits.length, 2); assert.equal(f.document.activeElement, f.inputs[0]);
  await Promise.resolve(); f.before(0, null, 'deleteContentBackward'); assert.equal(f.edits.length, 2); assert.equal(f.document.activeElement, f.inputs[0]);
  assert.equal(f.mapping.C, 'T');
  f.key(0, 'z', { ctrlKey: true }); assert.equal(f.mapping.A, 'N'); assert.equal(f.undone(), 1);
  f.key(0, 'Delete'); assert.equal(f.mapping.A, ''); assert.equal(f.document.activeElement, f.inputs[0]);
});

test('arrow and row navigation use rendered geometry and preserve native Tab and browser shortcuts', t => {
  const f = surface(t, [{ cipher: 'A', x: 0 }, { cipher: 'B', x: 50, value: 'O', locked: true }, { cipher: 'C', x: 100 },
    { cipher: 'D', x: 10, y: 220 }, { cipher: 'E', x: 100, y: 220 }, { cipher: 'F', x: 45, y: 340 }]);
  f.focus(2); f.key(2, 'ArrowDown'); assert.equal(f.document.activeElement, f.inputs[4]);
  f.key(4, 'ArrowDown'); assert.equal(f.document.activeElement, f.inputs[5]);
  f.key(5, 'ArrowUp'); assert.equal(f.document.activeElement, f.inputs[4], 'Vertical movement retains its original x anchor.');
  f.key(4, 'Home'); assert.equal(f.document.activeElement, f.inputs[3]);
  f.key(3, 'End'); assert.equal(f.document.activeElement, f.inputs[4]);
  f.key(4, 'Home', { ctrlKey: true }); assert.equal(f.document.activeElement, f.inputs[0]);
  f.key(0, 'ArrowLeft'); assert.equal(f.document.activeElement, f.inputs[0]);
  f.key(0, 'ArrowRight'); assert.equal(f.document.activeElement, f.inputs[2]);
  f.key(2, 'End', { metaKey: true }); assert.equal(f.document.activeElement, f.inputs[5]);
  for (const [key, props] of [['Tab', {}], ['ArrowLeft', { altKey: true }], ['ArrowLeft', { metaKey: true }], ['a', { ctrlKey: true }], ['v', { metaKey: true }]] as const) {
    assert.equal(f.key(5, key, props).defaultPrevented, false);
  }
});

test('IME commits once after composition and a late old-target input cannot advance past the new typed field', t => {
  const f = surface(t, [{ cipher: 'A' }, { cipher: 'B' }, { cipher: 'C' }, { cipher: 'D' }]);
  f.focus(0); emit(f.root, 'compositionstart', f.inputs[0]!);
  f.inputs[0]!.value = 'n';
  f.controller.setValue(f.inputs[0] as unknown as HTMLInputElement, ''); assert.equal(f.inputs[0]!.value, 'n');
  const selects = f.inputs[0]!.selects; emit(f.root, 'click', f.inputs[0]!); assert.equal(f.inputs[0]!.selects, selects);
  emit(f.root, 'input', f.inputs[0]!, { inputType: 'insertCompositionText', data: 'n', isComposing: true }); assert.equal(f.edits.length, 0);
  emit(f.root, 'compositionend', f.inputs[0]!, { data: 'n' }); assert.equal(f.mapping.A, 'N'); assert.equal(f.document.activeElement, f.inputs[1]);
  f.before(1, 'o'); assert.equal(f.document.activeElement, f.inputs[2]);
  f.focus(3); f.inputs[0]!.value = 'n';
  emit(f.root, 'input', f.inputs[0]!, { inputType: 'insertText', data: 'n' });
  assert.equal(f.document.activeElement, f.inputs[3]); assert.equal(f.inputs[0]!.value, 'N');
  assert.deepEqual(f.edits, [{ cipher: 'A', value: 'N' }, { cipher: 'B', value: 'O' }]);
});

test('late old-target beforeinput, input and paste cannot change mappings or steal a newer selection', t => {
  const f = surface(t, [{ cipher: 'A' }, { cipher: 'B' }, { cipher: 'C' }, { cipher: 'D' }]);
  f.focus(0); emit(f.root, 'compositionstart', f.inputs[0]!); f.inputs[0]!.value = 'n';
  emit(f.root, 'compositionend', f.inputs[0]!, { data: 'n' }); f.before(1, 'o'); f.focus(3);
  const selects = f.inputs[0]!.selects;
  assert.equal(f.before(0, 's').defaultPrevented, true);
  f.inputs[0]!.value = 's'; emit(f.root, 'input', f.inputs[0]!, { inputType: 'insertText', data: 's' });
  emit(f.root, 'paste', f.inputs[0]!, { clipboardData: { getData: () => 'T' } });
  assert.equal(f.mapping.A, 'N'); assert.equal(f.inputs[0]!.value, 'N'); assert.equal(f.document.activeElement, f.inputs[3]);
  assert.equal(f.inputs[0]!.selects, selects); assert.equal(f.edits.length, 2);
});

test('cancelled, invalid and newly locked compositions restore current authoritative values without late edits', t => {
  const f = surface(t, [{ cipher: 'A' }, { cipher: 'B' }]);
  f.focus(0); emit(f.root, 'compositionstart', f.inputs[0]!); f.inputs[0]!.value = 'é';
  emit(f.root, 'compositionend', f.inputs[0]!, { data: 'é' }); assert.equal(f.inputs[0]!.value, ''); assert.equal(f.edits.length, 0); assert.equal(f.invalid.length, 1);
  emit(f.root, 'compositionstart', f.inputs[0]!); f.inputs[0]!.value = 'n';
  f.available(false); assert.equal(f.inputs[0]!.value, '');
  f.available(true); emit(f.root, 'click', f.inputs[0]!); f.before(0, 's'); assert.equal(f.mapping.A, 'S', 'Missing browser compositionend cannot block all future typing.');
  f.focus(1); emit(f.root, 'compositionstart', f.inputs[1]!); f.inputs[1]!.value = 'o'; f.inputs[1]!.disabled = true;
  f.mapping.B = 'T'; f.controller.setValue(f.inputs[1] as unknown as HTMLInputElement, 'T');
  emit(f.root, 'compositionend', f.inputs[1]!, { data: 'o' }); assert.equal(f.inputs[1]!.value, 'T'); assert.equal(f.mapping.B, 'T'); assert.equal(f.edits.length, 1);
});

test('input fallback handles non-cancellable edits and minimal synthetic input without depending on keydown', t => {
  const f = surface(t, [{ cipher: 'A', value: 'N' }, { cipher: 'B' }, { cipher: 'C' }], false);
  f.focus(0); assert.equal(f.before(0, null, 'deleteContentBackward', false).defaultPrevented, false);
  f.inputs[0]!.value = ''; emit(f.root, 'input', f.inputs[0]!, { inputType: 'deleteContentBackward' }); assert.equal(f.mapping.A, '');
  f.inputs[0]!.value = 'n'; emit(f.root, 'input', f.inputs[0]!); assert.equal(f.mapping.A, 'N'); assert.equal(f.document.activeElement, f.inputs[1]);
  f.before(1, null, 'deleteContentBackward'); assert.equal(f.mapping.A, ''); assert.equal(f.document.activeElement, f.inputs[0]);
});

test('a fresh retap releases stale prevented-input suppression for non-cancellable same-letter replacement', t => {
  const f = surface(t, [{ cipher: 'A' }, { cipher: 'B' }, { cipher: 'C' }]);
  f.focus(0); f.before(0, 'n'); assert.equal(f.document.activeElement, f.inputs[1]);
  // The prevented beforeinput did not produce an input event. Retapping A is
  // new intent, so an OS replacement event must not be mistaken for its tail.
  emit(f.root, 'click', f.inputs[0]!);
  emit(f.root, 'input', f.inputs[0]!, { inputType: 'insertReplacementText', data: 'N' }, false);
  assert.equal(f.mapping.A, 'N'); assert.equal(f.document.activeElement, f.inputs[1]);
});

test('consecutive input-only Backspaces clear the current and then previous mapping without an extra keystroke', t => {
  const f = surface(t, [{ cipher: 'A', value: 'N' }, { cipher: 'B', value: 'O' }, { cipher: 'B', value: 'O' }]);
  f.focus(2);
  f.inputs[2]!.value = '';
  emit(f.root, 'input', f.inputs[2]!, { inputType: 'deleteContentBackward' }, false);
  assert.equal(f.mapping.B, ''); assert.equal(f.document.activeElement, f.inputs[2]); assert.equal(f.edits.length, 1);
  emit(f.root, 'input', f.inputs[2]!, { inputType: 'deleteContentBackward' }, false);
  assert.equal(f.mapping.A, ''); assert.equal(f.document.activeElement, f.inputs[0]); assert.equal(f.edits.length, 2);
  assert.equal(f.inputs[1]!.value, '');
});

test('a new non-cancellable deletion is not swallowed by an earlier prevented edit tail', t => {
  const f = surface(t, [{ cipher: 'A', value: 'N' }, { cipher: 'B', value: 'O' }]);
  f.focus(1); f.before(1, null, 'deleteContentBackward');
  assert.equal(f.mapping.B, ''); assert.equal(f.document.activeElement, f.inputs[1]);
  f.before(1, null, 'deleteContentBackward', false);
  emit(f.root, 'input', f.inputs[1]!, { inputType: 'deleteContentBackward' }, false);
  assert.equal(f.mapping.A, ''); assert.equal(f.document.activeElement, f.inputs[0]); assert.equal(f.edits.length, 2);
});

test('input-only Return remains explicit after the final letter even with a pending insertion marker', t => {
  const f = surface(t, [{ cipher: 'A', value: 'N' }, { cipher: 'B' }]);
  f.focus(1); f.before(1, 'o'); assert.equal(f.submitted(), 0);
  emit(f.root, 'input', f.inputs[1]!, { inputType: 'insertLineBreak' }, false);
  assert.equal(f.submitted(), 1);
});

test('Return moves to blanks, never checks an unfinished last blank, and submits only on explicit filled Return', async t => {
  const f = surface(t, [{ cipher: 'A' }, { cipher: 'B' }]);
  f.focus(0); f.key(0, 'Enter'); assert.equal(f.document.activeElement, f.inputs[1]); assert.equal(f.submitted(), 0);
  f.before(1, 'o'); assert.equal(f.document.activeElement, f.inputs[0]);
  f.key(0, 'Enter'); assert.equal(f.submitted(), 0); assert.equal(f.inputs[0]!.enterKeyHint, 'next');
  f.before(0, 'n'); assert.equal(f.submitted(), 0); assert.equal(f.inputs[0]!.enterKeyHint, 'done');
  f.key(0, 'Enter'); f.before(0, null, 'insertLineBreak'); assert.equal(f.submitted(), 1);
  await Promise.resolve(); f.before(0, null, 'insertParagraph'); assert.equal(f.submitted(), 2);
});

test('rapid focus moves scroll only the final cell into the keyboard-sized viewport', t => {
  const f = surface(t, [{ cipher: 'A', y: 150 }, { cipher: 'B', y: 500 }]);
  f.view!.visualViewport.height = 270;
  f.focus(0); f.focus(1);
  assert.equal(f.view!.frames.size, 1);
  f.view!.flush();
  assert.deepEqual(f.view!.scrolls, [{ top: 332, behavior: 'instant' }]);
});

test('viewport visibility adjusts only clipped active cells and cannot hijack manual scroll or survive disposal', t => {
  const f = surface(t, [{ cipher: 'A', y: 420 }, { cipher: 'B', y: 150 }]);
  f.view!.visualViewport.height = 500; f.view!.visualViewport.offsetTop = 20;
  f.focus(0); f.view!.flush(); assert.deepEqual(f.view!.scrolls, [{ top: 2, behavior: 'instant' }]);
  f.controller.refresh(); f.controller.refresh(); assert.equal(f.view!.frames.size, 0, 'Save acknowledgements do not scroll the focused field back into view.');
  f.view!.visualViewport.dispatchEvent(new Event('scroll')); assert.equal(f.view!.frames.size, 0, 'Manual viewport pans are not recentered.');
  f.focus(1); f.view!.flush(); assert.equal(f.view!.scrolls.length, 1);
  f.view!.visualViewport.dispatchEvent(new Event('resize')); assert.equal(f.view!.frames.size, 1);
  f.document.dialogOpen = true; f.view!.flush(); assert.equal(f.view!.scrolls.length, 1);
  f.document.dialogOpen = false; f.focus(0); assert.equal(f.view!.frames.size, 1); f.available(false); assert.equal(f.view!.frames.size, 0);
  f.available(true); f.view!.visualViewport.dispatchEvent(new Event('resize')); assert.equal(f.view!.frames.size, 1);
  f.controller.dispose(); assert.equal(f.view!.frames.size, 0); f.view!.visualViewport.dispatchEvent(new Event('resize')); assert.equal(f.view!.frames.size, 0);
  const edits = f.edits.length; f.before(0, 'n'); assert.equal(f.edits.length, edits);
});
