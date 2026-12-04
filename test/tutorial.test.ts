// Public welcome lesson and its cancellation/retry boundary; no daily fixtures.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { encode } from '../src/audio/encoder.js';
import { parseWav } from '../src/audio/wav.js';
import { TutorialController, WelcomeLesson, type TutorialElements, type TutorialOptions } from '../web/src/tutorial.js';

const packet = encode('JRYPBZR GB TUBFG FVTANY');
const lesson = () => new WelcomeLesson(packet);

test('welcome recovers its ciphertext from actual samples, including a byte subarray', () => {
  const envelope = new Uint8Array(packet.length + 19);
  envelope.set(packet, 7);
  const recovered = new WelcomeLesson(envelope.subarray(7, packet.length + 7));
  assert.equal(recovered.ciphertext, 'JRYPBZR GB TUBFG FVTANY');
  assert.equal(recovered.plaintext(), 'WELC_ME __ _____ _____L');
  const mapping = recovered.mapping as Record<string, string>;
  mapping.B = 'O';
  assert.equal(recovered.canContinue, false, 'a snapshot cannot mutate the lesson');
  assert.throws(() => (recovered.letters as string[]).push('X'));
});

test('missing, silent, corrupt, and valid but unrelated audio cannot become a welcome board', () => {
  assert.throws(() => new WelcomeLesson(new Uint8Array(44)));
  const silent = packet.slice(); silent.fill(0, parseWav(silent).dataOffset);
  assert.throws(() => new WelcomeLesson(silent));
  const truncated = packet.subarray(0, packet.length - 20);
  assert.throws(() => new WelcomeLesson(truncated));
  assert.throws(() => new WelcomeLesson(encode('SOME OTHER SIGNAL')), /welcome transmission/);
});

test('the first step gates unknowns and one O fills every repeated B without unlocking givens', () => {
  const welcome = lesson();
  for (const cipher of welcome.letters) assert.equal(welcome.isEditable(cipher), cipher === 'B');
  assert.equal(welcome.continue(), false);
  assert.equal(welcome.assist(), null);
  assert.equal(welcome.check(), 'incomplete');
  assert.throws(() => welcome.assign('G', 'T'), /fixed/);
  assert.throws(() => welcome.assign('J', 'A'), /fixed/);
  assert.throws(() => welcome.assign('B', 'A'), /Try O/);
  welcome.assign('B', 'o');
  assert.equal(welcome.plaintext(), 'WELCOME _O __O__ _____L');
  assert.equal(welcome.plaintext().split('O').length - 1, 3);
  assert.equal(welcome.canContinue, true);
  assert.equal(welcome.continue(), true);
  assert.equal(welcome.step, 'finish');
  assert.equal(welcome.isLocked('B'), true);
  for (const cipher of ['J', 'R', 'Y', 'P', 'Z']) {
    assert.equal(welcome.isLocked(cipher), true);
    assert.throws(() => welcome.assign(cipher, ''), /fixed/);
  }
  assert.throws(() => welcome.assign('B', ''), /fixed/);
  assert.equal(welcome.isEditable('G'), true);
});

test('finish mappings accept single letters, reject conflicts, and can be cleared', () => {
  const welcome = lesson(); welcome.assign('B', 'O'); welcome.continue();
  assert.throws(() => welcome.assign('G', 'O'), /already used/);
  assert.throws(() => welcome.assign('G', '12'), /one letter/);
  assert.throws(() => welcome.assign('?', 'A'), /fixed/);
  welcome.assign('G', 't');
  assert.equal(welcome.mapping.G, 'T');
  assert.throws(() => welcome.assign('T', 'T'), /already used/);
  welcome.assign('G', ''); welcome.assign('T', 'T');
  assert.equal(welcome.mapping.G, '');
  assert.equal(welcome.mapping.T, 'T');
});

test('assistance repairs a misplaced conflicting guess and locks only the revealed mapping', () => {
  const welcome = lesson(); welcome.assign('B', 'O'); welcome.continue();
  welcome.assign('T', 'T'); // T belongs to coded G, the first unresolved mapping.
  assert.deepEqual(welcome.assist(), { cipher: 'G', plain: 'T' });
  assert.equal(welcome.mapping.T, '');
  assert.equal(welcome.mapping.G, 'T');
  assert.equal(welcome.isLocked('G'), true);
  assert.equal(welcome.isEditable('T'), true);
  assert.throws(() => welcome.assign('G', ''), /fixed/);
  let revealed = 1;
  while (welcome.assist()) revealed++;
  assert.equal(revealed, 7);
  assert.equal(welcome.step, 'finish', 'assistance never awards completion');
  assert.equal(welcome.check(), 'correct');
  assert.equal(welcome.plaintext(), 'WELCOME TO GHOST SIGNAL');
  assert.equal(welcome.step, 'complete');
  assert.equal(welcome.assist(), null);
  assert.equal(welcome.letters.some(cipher => welcome.isEditable(cipher)), false);
});

test('a complete but wrong bijection cannot pass the welcome check', () => {
  const welcome = lesson(); welcome.assign('B', 'O'); welcome.continue();
  for (const [cipher, plain] of Object.entries({ G: 'G', T: 'T', U: 'H', F: 'S', V: 'I', A: 'N', N: 'A' })) welcome.assign(cipher, plain);
  assert.equal(welcome.check(), 'incorrect');
  assert.equal(welcome.step, 'finish');
  while (welcome.assist()) { /* correct the two swapped mappings */ }
  assert.equal(welcome.check(), 'correct');
});

// Minimal DOM surfaces exercise real controller + real reduced-motion receive.
class FakeElement extends EventTarget {
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly style = { visibility: '', opacity: '', transform: '', strokeDasharray: '', strokeDashoffset: '', setProperty() {} };
  readonly classList = {
    contains: (value: string) => this.className.split(/\s+/).includes(value),
    toggle: (value: string, force?: boolean) => {
      const classes = new Set(this.className.split(/\s+/).filter(Boolean));
      const present = force ?? !classes.has(value);
      if (present) classes.add(value); else classes.delete(value);
      this.className = [...classes].join(' ');
      return present;
    },
    add: (value: string) => { this.classList.toggle(value, true); },
    remove: (value: string) => { this.classList.toggle(value, false); },
  };
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  hidden = false; disabled = false; checked = false; inert = false;
  textContent = ''; value = ''; className = '';
  selectionStart = 0; selectionEnd = 0;
  constructor(readonly ownerDocument: FakeDocument, readonly tagName = 'DIV') { super(); }
  get isConnected(): boolean { return this === this.ownerDocument.body || !!this.parentElement?.isConnected; }
  override dispatchEvent(event: Event): boolean {
    if (!event.target) Object.defineProperty(event, 'target', { configurable: true, value: this });
    const result = super.dispatchEvent(event);
    if (event.bubbles && !event.cancelBubble) this.parentElement?.dispatchEvent(event);
    return result;
  }
  setAttribute(key: string, value: string): void { this.attributes.set(key, value); }
  getAttribute(key: string): string | null { return this.attributes.get(key) ?? null; }
  removeAttribute(key: string): void { this.attributes.delete(key); }
  replaceChildren(...children: FakeElement[]): void {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this.append(...children);
  }
  append(...children: FakeElement[]): void { for (const child of children) { child.parentElement = this; this.children.push(child); } }
  contains(target: unknown): boolean { return target === this || this.children.some(child => child.contains(target)); }
  matches(selector: string): boolean {
    return selector.split(',').some(raw => {
      const item = raw.trim();
      if (item === '[hidden]') return this.hidden;
      if (item === '[inert]') return this.inert;
      if (item === ':disabled') return this.disabled;
      if (item === 'input') return this.tagName === 'INPUT';
      if (item === 'dialog[open]') return false;
      return item.startsWith('.') && this.classList.contains(item.slice(1));
    });
  }
  closest(selector: string): FakeElement | null { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
  querySelectorAll(selector: string): FakeElement[] {
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector: string): FakeElement | null { return this.querySelectorAll(selector)[0] ?? null; }
  getTotalLength(): number { return 100; }
  getBoundingClientRect(): DOMRect { return { top: 0, left: 0, right: 640, bottom: 120, width: 640, height: 120 } as DOMRect; }
  focus(): void {
    const previous = this.ownerDocument.activeElement;
    this.ownerDocument.activeElement = this;
    if (previous !== this) {
      previous?.dispatchEvent(new Event('focusout', { bubbles: true }));
      this.dispatchEvent(new Event('focusin', { bubbles: true }));
    }
  }
  select(): void { this.selectionStart = 0; this.selectionEnd = this.value.length; }
}
class FakeDocument extends EventTarget {
  hidden = false;
  readonly body = new FakeElement(this);
  activeElement: FakeElement | null = null;
  createElement(tagName = 'div'): FakeElement { return new FakeElement(this, tagName.toUpperCase()); }
  querySelector(selector: string): FakeElement | null { return this.body.querySelector(selector); }
}
class FakeMedia extends EventTarget { matches = true }
class FakeWindow extends EventTarget { AudioContext: unknown; matchMedia(): FakeMedia { return new FakeMedia(); } }

function surface(t: TestContext, fetchImpl: typeof fetch, onComplete?: () => void, options: Pick<TutorialOptions, 'getSoundEnabled'> = {}) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const window = new FakeWindow();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: window });
  const document = new FakeDocument();
  const node = () => new FakeElement(document);
  const elements = { root: node(), stage: node(), wave: node(), trace: node(), glyphLayer: node(), grid: node(),
    stepLabel: node(), title: node(), instruction: node(), feedback: node(), sound: node(), skipButton: node(),
    nextButton: node(), assistButton: node(), retryButton: node(), startButton: node(), restartButton: node(), finishButton: node() };
  document.body.append(elements.root);
  elements.root.append(elements.stage, elements.stepLabel, elements.title, elements.instruction, elements.feedback,
    elements.sound, elements.skipButton, elements.nextButton, elements.assistButton, elements.retryButton,
    elements.startButton, elements.restartButton, elements.finishButton);
  elements.stage.append(elements.wave, elements.trace, elements.glyphLayer, elements.grid);
  const controller = new TutorialController(elements as unknown as TutorialElements, { fetchImpl, onComplete, ...options });
  t.after(() => {
    controller.dispose();
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  return { elements, controller, document, window };
}
function audioEngine(window: FakeWindow) {
  const state = { starts: 0, closes: 0, samples: new Float32Array() };
  window.AudioContext = class {
    state = 'running'; destination = {};
    createBufferSource() { return { buffer: null, onended: null, connect() {}, disconnect() {}, stop() {}, start: () => { state.starts++; } }; }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    createBuffer(_channels: number, length: number) { state.samples = new Float32Array(length); return { getChannelData: () => state.samples }; }
    close() { state.closes++; return Promise.resolve(); }
  };
  return state;
}
function response(bytes = packet): Response { return new Response(bytes.slice().buffer as ArrayBuffer); }
function field(elements: ReturnType<typeof surface>['elements'], cipher: string): FakeElement {
  for (const word of elements.grid.children) {
    for (const cell of word.children) {
      if (cell.children[0].textContent !== cipher) continue;
      return cell.children[1];
    }
  }
  throw new Error('Missing fake input.');
}
function answer(elements: ReturnType<typeof surface>['elements'], cipher: string, plain: string): void {
  const input = field(elements, cipher); input.focus(); input.value = plain;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
function beforeInput(input: FakeElement, value: string, inputType = 'insertText'): Event {
  const event = new Event('beforeinput', { bubbles: true, cancelable: true });
  Object.assign(event, { data: value, inputType, isComposing: false });
  input.dispatchEvent(event);
  return event;
}
function key(input: FakeElement, value: string): Event {
  const event = new Event('keydown', { bubbles: true, cancelable: true });
  Object.assign(event, { key: value, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false });
  input.dispatchEvent(event);
  return event;
}

test('cancelled pending fetch and replacement receive cannot restore stale tutorial state', async t => {
  let resolve!: (response: Response) => void;
  let signal: AbortSignal | undefined;
  let calls = 0;
  const f = surface(t, (async (_url, init) => {
    calls++; signal = init?.signal as AbortSignal;
    if (calls === 1) return new Promise<Response>(done => { resolve = done; });
    return response();
  }) as typeof fetch);
  f.elements.sound.checked = true;
  const abandoned = f.controller.start();
  assert.equal(f.elements.sound.checked, false);
  assert.equal(f.elements.root.dataset.tutorialStep, 'loading');
  const oldSignal = signal;
  f.controller.cancel();
  assert.equal(oldSignal?.aborted, true);
  await f.controller.start();
  assert.equal(f.elements.root.dataset.tutorialStep, 'letter');
  resolve(response(encode('INVALID OLD PAYLOAD')));
  await abandoned;
  assert.equal(f.elements.root.dataset.tutorialStep, 'letter');
  assert.equal(f.elements.grid.children.length, 4);
  f.controller.cancel();
  assert.equal(f.elements.root.dataset.tutorialStep, 'idle');
  assert.equal(f.elements.grid.hidden, true);
  assert.equal(f.elements.grid.children.length, 0);
});

test('corrupt audio shows retry; real recovery automatically continues and completes the local lesson', async t => {
  let calls = 0, completions = 0;
  const f = surface(t, (async () => response(++calls === 1 ? new Uint8Array(44) : packet)) as typeof fetch, () => completions++);
  await f.controller.start();
  assert.equal(f.elements.root.dataset.tutorialStep, 'error');
  assert.equal(f.elements.retryButton.hidden, false);
  assert.equal(f.elements.grid.children.length, 0);
  await f.controller.start();
  assert.equal(f.elements.root.dataset.tutorialStep, 'letter');
  assert.equal(f.elements.nextButton.hidden, true);
  answer(f.elements, 'B', 'O');
  assert.equal(f.elements.root.dataset.tutorialStep, 'finish');
  assert.equal(f.elements.nextButton.hidden, true);
  for (let i = 0; i < 7; i++) f.elements.assistButton.dispatchEvent(new Event('click'));
  assert.equal(f.elements.root.dataset.tutorialStep, 'complete');
  assert.equal(f.elements.finishButton.hidden, false);
  assert.equal(f.elements.nextButton.hidden, true);
  assert.equal(f.document.activeElement, f.elements.root);
  assert.equal(completions, 1);
  f.elements.assistButton.dispatchEvent(new Event('click'));
  assert.equal(completions, 1);
  assert.equal(calls, 2, 'all letter changes and completion are local');
});

test('visibility change mutes the welcome checkbox and dispose removes the listener', async t => {
  const f = surface(t, (async () => response()) as typeof fetch);
  await f.controller.start();
  f.elements.sound.checked = true;
  f.document.hidden = true; f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.elements.sound.checked, false);
  f.controller.dispose();
  f.elements.sound.checked = true;
  f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.elements.sound.checked, true);
  const state = f.elements.root.dataset.tutorialStep;
  await f.controller.start();
  assert.equal(f.elements.root.dataset.tutorialStep, state);
});

test('welcome reception uses the current shared sound preference and a new explicit start reapplies it', async t => {
  let enabled = true;
  const f = surface(t, (async () => response()) as typeof fetch, undefined, { getSoundEnabled: () => enabled });
  const audio = audioEngine(f.window);
  await f.controller.start();
  assert.equal(audio.starts, 1);
  assert.ok(audio.samples.some(sample => sample !== 0), 'only decoded welcome PCM reaches playback');
  assert.equal(f.elements.sound.checked, true);
  assert.equal(f.elements.root.dataset.tutorialStep, 'letter');
  f.controller.cancel();
  assert.equal(f.elements.sound.checked, false); assert.ok(audio.closes > 0);
  enabled = false;
  await f.controller.start();
  assert.equal(f.elements.sound.checked, false); assert.equal(audio.starts, 1);
  enabled = true;
  await f.controller.start();
  assert.equal(f.elements.sound.checked, true); assert.equal(audio.starts, 2);
});

test('blocked welcome playback keeps the shared sound choice while recovery continues silently', async t => {
  let enabled = true, attempts = 0;
  const f = surface(t, (async () => response()) as typeof fetch, undefined, { getSoundEnabled: () => enabled });
  f.window.AudioContext = class { constructor() { attempts++; throw Error('Autoplay unavailable'); } };
  await f.controller.start();
  assert.equal(attempts, 1); assert.equal(f.elements.sound.checked, true);
  assert.equal(f.elements.root.dataset.tutorialStep, 'letter');
  assert.match(f.elements.feedback.textContent, /continues silently/);
  enabled = false;
  await f.controller.start();
  assert.equal(attempts, 1); assert.equal(f.elements.sound.checked, false);
});

test('hiding the welcome page mutes immediately without changing preference or resuming on visibility', async t => {
  const f = surface(t, (async () => response()) as typeof fetch, undefined, { getSoundEnabled: () => true });
  const audio = audioEngine(f.window);
  await f.controller.start();
  assert.equal(audio.starts, 1);
  f.document.hidden = true; f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.elements.sound.checked, false); assert.ok(audio.closes > 0);
  f.document.hidden = false; f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(audio.starts, 1, 'visibility alone never resumes audio');
  assert.equal(f.elements.sound.checked, false);
  await f.controller.start();
  assert.equal(audio.starts, 2, 'an explicit new lesson re-reads the shared preference');
  f.document.hidden = true;
  await f.controller.start();
  assert.equal(audio.starts, 2, 'a hidden start cannot play despite an enabled preference');
});

test('welcome keyboard navigation automatically continues after the coached O and gives per-letter feedback', async t => {
  let requests = 0;
  const f = surface(t, (async () => { requests++; return response(); }) as typeof fetch);
  await f.controller.start();
  assert.equal(f.document.activeElement, null, 'arrival does not focus a field or open a keyboard');
  const taught = field(f.elements, 'B');
  taught.focus();
  beforeInput(taught, 'A');
  assert.equal(taught.value, '', 'the shared input path cannot bypass the taught O');
  assert.equal(f.elements.nextButton.hidden, true);
  assert.equal(f.document.activeElement, taught);
  assert.match(f.elements.feedback.textContent, /Try O/);
  assert.equal(taught.dataset.feedback, 'incorrect');
  assert.equal(taught.getAttribute('aria-invalid'), 'true');
  assert.equal(taught.parentElement!.children[2]!.textContent, '×');
  beforeInput(taught, 'o');
  assert.equal(taught.value, 'O');
  assert.equal(f.elements.root.dataset.tutorialStep, 'finish');
  assert.equal(f.elements.nextButton.hidden, true);
  assert.equal(taught.disabled, true, 'the lesson locks the learned mapping');
  assert.equal(taught.dataset.feedback, 'correct');
  assert.equal(taught.getAttribute('aria-invalid'), null);
  assert.equal(taught.parentElement!.children[2]!.textContent, '✓');
  const remaining = field(f.elements, 'G');
  assert.equal(f.document.activeElement, remaining, 'the same typing gesture continues into the next allowed blank');
  beforeInput(remaining, 'T');
  const next = field(f.elements, 'T');
  assert.equal(f.document.activeElement, next, 'typing reaches the next blank editable mapping');
  assert.equal(remaining.value, 'T');
  assert.equal(remaining.dataset.feedback, 'correct');
  key(next, 'Backspace');
  assert.equal(f.document.activeElement, remaining);
  assert.equal(remaining.value, '');
  assert.equal(remaining.dataset.feedback, 'blank');
  assert.equal(taught.value, 'O', 'moving back cannot clear the learned locked mapping');
  assert.equal(requests, 1, 'navigation and lesson edits do not fetch or save daily progress');
});

test('unlimited welcome practice distinguishes wrong guesses from correct ones without a loss budget', async t => {
  let requests = 0;
  const f = surface(t, (async () => { requests++; return response(); }) as typeof fetch);
  await f.controller.start();
  answer(f.elements, 'B', 'O');
  for (const value of ['X', 'Y', 'Z', 'A', 'B', 'D', 'F']) {
    answer(f.elements, 'G', value);
    const input = field(f.elements, 'G');
    assert.equal(input.dataset.feedback, 'incorrect');
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    assert.equal(input.parentElement!.classList.contains('is-incorrect'), true);
    assert.equal(input.parentElement!.children[2]!.textContent, '×');
    assert.equal(f.elements.root.dataset.tutorialStep, 'finish');
    assert.equal(input.disabled, false);
  }
  answer(f.elements, 'G', 'T');
  assert.equal(field(f.elements, 'G').dataset.feedback, 'correct');
  assert.equal(field(f.elements, 'G').getAttribute('aria-invalid'), null);
  assert.equal(field(f.elements, 'G').parentElement!.classList.contains('is-incorrect'), false);
  assert.equal(field(f.elements, 'G').parentElement!.classList.contains('is-correct'), true);
  assert.equal(requests, 1, 'all practice judgements stay local to the recovered welcome');
});

test('a full wrong welcome stays editable, then the final correction completes once without a button or Enter', async t => {
  let completions = 0;
  const f = surface(t, (async () => response()) as typeof fetch, () => completions++);
  await f.controller.start();
  answer(f.elements, 'B', 'O');
  for (const [cipher, plain] of Object.entries({ G: 'G', T: 'T', U: 'H', F: 'S', V: 'I', A: 'N', N: 'A' })) answer(f.elements, cipher, plain);
  assert.equal(f.elements.root.dataset.tutorialStep, 'finish');
  assert.equal(completions, 0);
  assert.equal(field(f.elements, 'G').dataset.feedback, 'incorrect');
  assert.equal(field(f.elements, 'T').dataset.feedback, 'incorrect');
  assert.equal(field(f.elements, 'U').dataset.feedback, 'correct');
  answer(f.elements, 'G', '');
  answer(f.elements, 'T', 'G');
  answer(f.elements, 'G', 'T');
  assert.equal(f.elements.root.dataset.tutorialStep, 'complete');
  assert.equal(completions, 1);
  assert.equal(f.elements.nextButton.hidden, true);
  assert.equal(f.document.activeElement, f.elements.root, 'completion focuses the region without refocusing a native input');
  for (const input of f.elements.grid.querySelectorAll('.answer-input')) {
    assert.equal(input.disabled, true);
    assert.equal(input.dataset.feedback, 'correct');
    assert.equal(input.parentElement!.children[2]!.textContent, '✓');
  }
  beforeInput(field(f.elements, 'G'), 'X');
  assert.equal(field(f.elements, 'G').value, 'T');
  assert.equal(completions, 1, 'late edits cannot complete the lesson twice');
});

test('cancelled lesson fields cannot change a restarted welcome through stale delegated input', async t => {
  const f = surface(t, (async () => response()) as typeof fetch);
  await f.controller.start();
  const stale = field(f.elements, 'B');
  f.controller.cancel();
  await f.controller.start();
  stale.value = 'O'; stale.dispatchEvent(new Event('input', { bubbles: true }));
  assert.equal(field(f.elements, 'B').value, '');
  assert.equal(f.elements.nextButton.disabled, true);
  assert.equal(f.elements.root.dataset.tutorialStep, 'letter');
});
