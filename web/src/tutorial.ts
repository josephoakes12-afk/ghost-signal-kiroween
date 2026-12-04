// Public, local welcome lesson. Daily puzzles, answers and saves stay outside
// this module; the displayed ciphertext must first be recovered from WAV PCM.
import { decode } from '../../src/audio/decoder.js';
import { TransmissionController, type TransmissionElements } from './transmission.js';
import { PuzzleInputController } from './puzzle-input.js';
import { letterFeedback } from './play-status.js';

const WELCOME_MESSAGE = 'WELCOME TO GHOST SIGNAL';
const GIVEN_LETTERS = new Set('WELCM');
type Mapping = Record<string, string>;
export type WelcomeStep = 'letter' | 'finish' | 'complete';
export type WelcomeCheck = 'incomplete' | 'incorrect' | 'correct';

function rot13(letter: string): string {
  return /^[A-Z]$/.test(letter) ? String.fromCharCode((letter.charCodeAt(0) - 65 + 13) % 26 + 65) : letter;
}

/** The welcome solution is public teaching material, never a daily answer. */
export class WelcomeLesson {
  readonly ciphertext: string;
  readonly letters: readonly string[];
  private values: Mapping = {};
  private locked = new Set<string>();
  private currentStep: WelcomeStep = 'letter';

  constructor(bytes: Uint8Array) {
    this.ciphertext = decode(bytes.slice());
    if ([...this.ciphertext].map(rot13).join('') !== WELCOME_MESSAGE) {
      throw new Error('This audio does not carry the welcome transmission.');
    }
    this.letters = Object.freeze([...new Set(this.ciphertext.replace(/ /g, ''))]);
    for (const cipher of this.letters) {
      const plain = rot13(cipher);
      this.values[cipher] = GIVEN_LETTERS.has(plain) ? plain : '';
      if (GIVEN_LETTERS.has(plain)) this.locked.add(cipher);
    }
  }

  get step(): WelcomeStep { return this.currentStep; }
  get mapping(): Readonly<Mapping> { return { ...this.values }; }
  isLocked(cipher: string): boolean { return this.locked.has(cipher) || this.currentStep === 'complete'; }
  isEditable(cipher: string): boolean {
    return this.letters.includes(cipher) && !this.isLocked(cipher)
      && (this.currentStep === 'finish' || (this.currentStep === 'letter' && cipher === 'B'));
  }
  get canContinue(): boolean { return this.currentStep === 'letter' && this.values.B === 'O'; }

  assign(cipher: string, raw: string): void {
    if (!this.isEditable(cipher)) throw new Error('That letter is fixed for this step.');
    const plain = raw.toUpperCase();
    if (!/^[A-Z]?$/.test(plain)) throw new Error('Enter one letter from A to Z.');
    if (this.currentStep === 'letter' && plain && plain !== 'O') {
      throw new Error('B means O here. Try O.');
    }
    if (plain && Object.entries(this.values).some(([other, value]) => other !== cipher && value === plain)) {
      throw new Error(`${plain} is already used by another code.`);
    }
    this.values[cipher] = plain;
  }

  continue(): boolean {
    if (!this.canContinue) return false;
    this.locked.add('B');
    this.currentStep = 'finish';
    return true;
  }

  /** Reveal one unresolved mapping, clearing any conflicting editable guess. */
  assist(): { cipher: string; plain: string } | null {
    if (this.currentStep !== 'finish') return null;
    const cipher = this.letters.find(letter => this.values[letter] !== rot13(letter));
    if (!cipher) return null;
    const plain = rot13(cipher);
    for (const other of this.letters) {
      if (other !== cipher && this.values[other] === plain && !this.locked.has(other)) this.values[other] = '';
    }
    this.values[cipher] = plain;
    this.locked.add(cipher);
    return { cipher, plain };
  }

  plaintext(): string { return [...this.ciphertext].map(letter => letter === ' ' ? ' ' : this.values[letter] || '_').join(''); }

  check(): WelcomeCheck {
    if (this.currentStep === 'complete') return 'correct';
    if (this.currentStep !== 'finish' || this.letters.some(letter => !this.values[letter])) return 'incomplete';
    if (this.plaintext() !== WELCOME_MESSAGE) return 'incorrect';
    this.currentStep = 'complete';
    return 'correct';
  }
}

export interface TutorialElements extends TransmissionElements {
  root: HTMLElement;
  stepLabel: HTMLElement;
  title: HTMLElement;
  instruction: HTMLElement;
  feedback?: HTMLElement;
  sound: HTMLInputElement;
  skipButton: HTMLButtonElement;
  nextButton: HTMLButtonElement;
  assistButton: HTMLButtonElement;
  retryButton: HTMLButtonElement;
  startButton?: HTMLButtonElement;
  restartButton?: HTMLButtonElement;
  finishButton?: HTMLButtonElement;
}
export interface TutorialOptions { fetchImpl?: typeof fetch; onComplete?: () => void; getReducedMotion?: () => boolean; getSoundEnabled?: () => boolean }
type TutorialState = 'idle' | 'loading' | 'receiving' | WelcomeStep | 'error';
interface Cell { cipher: string; wrapper: HTMLElement; input: HTMLInputElement; label: HTMLElement }

/** Browser-only walkthrough controller. No progress is persisted or submitted. */
export class TutorialController {
  private readonly fetchImpl: typeof fetch;
  private readonly inputNavigation: PuzzleInputController;
  private generation = 0;
  private abort: AbortController | null = null;
  private motion: TransmissionController | null = null;
  private lesson: WelcomeLesson | null = null;
  private state: TutorialState = 'idle';
  private cells: Cell[] = [];
  private disposed = false;
  private completed = false;
  private selected = '';
  private rejectedCipher = '';
  private readonly removeListeners: (() => void)[] = [];

  constructor(private readonly elements: TutorialElements, private readonly options: TutorialOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.inputNavigation = new PuzzleInputController({
      root: elements.grid,
      isAvailable: () => !!this.lesson && (this.state === 'letter' || this.state === 'finish')
        && !elements.root.hidden && !elements.root.inert && !elements.grid.hidden && !elements.grid.inert,
      getReducedMotion: options.getReducedMotion,
      onSelect: input => { this.selected = input.dataset.cipher ?? ''; this.render(); },
      onEdit: (input, value) => {
        const lesson = this.lesson;
        if (!lesson || (this.state !== 'letter' && this.state !== 'finish')) return false;
        const cipher = input.dataset.cipher ?? '';
        try {
          lesson.assign(cipher, value);
          this.rejectedCipher = '';
          const taught = lesson.canContinue;
          const expected = WELCOME_MESSAGE[lesson.ciphertext.indexOf(cipher)];
          this.feedback(value && value !== expected ? 'Try another letter.' : '', value && value !== expected ? 'error' : 'success');
          this.settleEdits();
          if (taught && this.state === 'finish') this.feedback('One O fills every B.', 'success');
          return true;
        } catch (error) {
          if (lesson.step === 'letter' && cipher === 'B' && value && value !== 'O') this.rejectedCipher = cipher;
          this.feedback(error instanceof Error ? error.message : 'Try another letter.', 'error');
          this.render();
          return false;
        }
      },
      onInvalid: message => this.feedback(message, 'error'),
    });
    const bind = (element: EventTarget | undefined, event: string, handler: EventListener) => {
      if (!element) return;
      element.addEventListener(event, handler);
      this.removeListeners.push(() => element.removeEventListener(event, handler));
    };
    bind(elements.startButton, 'click', () => { void this.start(); });
    bind(elements.restartButton, 'click', () => { void this.start(); });
    bind(elements.retryButton, 'click', () => { void this.start(); });
    bind(elements.skipButton, 'click', () => this.motion?.skip());
    bind(elements.sound, 'change', () => this.motion?.setSoundEnabled(elements.sound.checked));
    bind(elements.nextButton, 'click', () => this.advance());
    bind(elements.assistButton, 'click', () => {
      if (this.state !== 'finish') return;
      const revealed = this.lesson?.assist();
      if (revealed) this.feedback(`${revealed.cipher} means ${revealed.plain}.`, 'success');
      this.settleEdits();
    });
    bind(elements.root.ownerDocument, 'visibilitychange', () => {
      if (elements.root.ownerDocument.hidden) {
        elements.sound.checked = false;
        this.motion?.setSoundEnabled(false);
        this.motion?.skip();
      }
    });
    this.show('idle');
  }

  async start(): Promise<void> {
    if (this.disposed) return;
    this.cancel();
    if (this.options.getSoundEnabled) this.elements.sound.checked = this.options.getSoundEnabled();
    const token = ++this.generation;
    const abort = new AbortController(); this.abort = abort;
    this.completed = false;
    this.show('loading');
    this.feedback('');
    try {
      const response = await this.fetchImpl('/audio/welcome.wav', { signal: abort.signal, credentials: 'same-origin' });
      if (token !== this.generation) return;
      if (!response.ok) throw new Error('Welcome audio could not be loaded.');
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (token !== this.generation) return;
      const lesson = new WelcomeLesson(bytes);
      this.lesson = lesson;
      const targets = this.buildGrid(lesson);
      this.show('receiving');
      this.elements.grid.hidden = false;
      this.motion = new TransmissionController(this.elements, {
        onPhase: phase => {
          if (token !== this.generation) return;
          if (phase === 'recovering') {
            this.elements.title.textContent = 'Recover the letters';
            this.elements.instruction.textContent = 'The receiver reads the code from sound.';
          } else if (phase === 'arranging') {
            this.elements.title.textContent = 'Decipher the message';
            this.elements.instruction.textContent = 'Matching codes always share the same letter.';
          }
        },
        onSettled: () => {
          if (token !== this.generation) return;
          this.show(lesson.step); this.render();
        },
        onAudioError: () => {
          if (token !== this.generation) return;
          if (!this.options.getSoundEnabled) this.elements.sound.checked = false;
          this.feedback('Sound is unavailable. The lesson continues silently.');
        },
      });
      const result = await this.motion.receive(bytes, lesson.ciphertext, targets,
        { sound: this.elements.sound.checked && !this.elements.root.ownerDocument.hidden, signal: abort.signal,
          reducedMotion: this.elements.root.ownerDocument.hidden || this.options.getReducedMotion?.() ? true : undefined });
      if (token !== this.generation) return;
      if (result.status === 'error') throw result.error ?? new Error('Welcome audio could not be recovered.');
    } catch {
      if (token !== this.generation || abort.signal.aborted) return;
      this.motion?.dispose(); this.motion = null;
      this.lesson = null; this.cells = [];
      this.elements.grid.replaceChildren();
      this.show('error');
      this.feedback('The welcome could not be recovered. Try again.', 'error');
    } finally {
      if (token === this.generation) this.abort = null;
    }
  }

  reset(): Promise<void> { return this.start(); }

  /** Settle a live welcome animation when the player asks for less motion. */
  skipAnimation(): void { this.motion?.skip(); }

  cancel(): void {
    this.generation++;
    this.abort?.abort(); this.abort = null;
    this.motion?.dispose(); this.motion = null;
    this.lesson = null; this.cells = []; this.selected = ''; this.rejectedCipher = '';
    this.elements.sound.checked = false;
    this.elements.grid.replaceChildren();
    this.inputNavigation.refresh();
    this.elements.glyphLayer.replaceChildren();
    this.elements.stage.dataset.phase = 'idle';
    this.show('idle'); this.feedback('');
  }

  dispose(): void {
    this.cancel();
    this.disposed = true;
    this.inputNavigation.dispose();
    for (const remove of this.removeListeners.splice(0)) remove();
  }

  private advance(): void {
    const lesson = this.lesson;
    if (!lesson) return;
    if (lesson.step === 'letter') {
      if (!lesson.continue()) return;
      this.show('finish'); this.feedback(''); this.render();
      return;
    }
    const result = lesson.check();
    if (result === 'incomplete') this.feedback('Fill the blanks, or reveal a letter.', 'error');
    else if (result === 'incorrect') this.feedback('Some letters still need changing.', 'error');
    else { this.complete(); return; }
    this.render();
  }

  /** Only the public welcome message is judged locally; daily answers stay remote. */
  private settleEdits(): void {
    const lesson = this.lesson;
    if (!lesson) return;
    if (lesson.canContinue) lesson.continue();
    if (lesson.step === 'finish' && lesson.check() === 'correct') { this.complete(); return; }
    this.show(lesson.step); this.render();
  }

  private complete(): void {
    this.show('complete');
    this.feedback('');
    this.render();
    const document = this.elements.root.ownerDocument;
    if (!document.hidden && !this.elements.root.hidden && !this.elements.root.inert && !document.querySelector('dialog[open]')) {
      this.elements.root.focus({ preventScroll: true });
    }
    if (!this.completed) { this.completed = true; this.options.onComplete?.(); }
  }

  private buildGrid(lesson: WelcomeLesson): HTMLElement[] {
    const document = this.elements.root.ownerDocument;
    const targets: HTMLElement[] = [];
    this.cells = [];
    this.elements.grid.replaceChildren();
    for (const [wordIndex, word] of lesson.ciphertext.split(' ').entries()) {
      const group = document.createElement('div');
      group.className = 'puzzle-word'; group.style.setProperty('--letter-count', String(word.length));
      group.dataset.longWord = String(word.length > 10);
      for (const [letterIndex, cipher] of [...word].entries()) {
        const wrapper = document.createElement('div'); wrapper.className = 'letter-cell';
        const coded = document.createElement('span'); coded.className = 'cipher-character'; coded.textContent = cipher; coded.setAttribute('aria-hidden', 'true');
        const input = document.createElement('input'); input.className = 'answer-input'; input.type = 'text'; input.maxLength = 1;
        input.dataset.cipher = cipher;
        input.dataset.word = String(wordIndex + 1); input.dataset.position = String(letterIndex + 1);
        input.autocomplete = 'off'; input.setAttribute('autocapitalize', 'characters'); input.spellcheck = false; input.inputMode = 'text';
        const label = document.createElement('span'); label.className = 'lock-label'; label.setAttribute('aria-hidden', 'true');
        wrapper.append(coded, input, label); group.append(wrapper);
        this.cells.push({ cipher, wrapper, input, label }); targets.push(coded);
      }
      this.elements.grid.append(group);
    }
    this.render();
    return targets;
  }

  private render(): void {
    const lesson = this.lesson;
    if (!lesson) return;
    const mapping = lesson.mapping;
    const expected: Mapping = {};
    [...lesson.ciphertext].forEach((cipher, index) => { if (cipher !== ' ') expected[cipher] = WELCOME_MESSAGE[index]!; });
    const judgement = { automatic: { feedback: Object.fromEntries(lesson.letters.map(cipher => [cipher,
      { value: mapping[cipher] ?? '', correct: mapping[cipher] === expected[cipher] }])) } };
    const playable = this.state === 'letter' || this.state === 'finish';
    for (const cell of this.cells) {
      const locked = lesson.isLocked(cell.cipher);
      const feedback = cell.cipher === this.rejectedCipher ? 'incorrect' : letterFeedback(judgement, mapping, cell.cipher);
      cell.input.disabled = !playable || !lesson.isEditable(cell.cipher);
      this.inputNavigation.setValue(cell.input, mapping[cell.cipher] || '');
      const verdict = feedback === 'blank' ? '' : ', ' + feedback;
      cell.input.setAttribute('aria-label', `Coded ${cell.cipher}, ${locked ? 'fixed as ' : ''}${mapping[cell.cipher] || 'blank'}${verdict}, word ${cell.input.dataset.word}, letter ${cell.input.dataset.position}`);
      if (feedback === 'incorrect') cell.input.setAttribute('aria-invalid', 'true'); else cell.input.removeAttribute('aria-invalid');
      cell.wrapper.dataset.feedback = feedback;
      cell.input.dataset.feedback = feedback;
      cell.wrapper.classList.toggle('locked', locked);
      cell.wrapper.classList.toggle('selected', cell.cipher === this.selected);
      cell.wrapper.classList.toggle('is-correct', feedback === 'correct');
      cell.wrapper.classList.toggle('is-incorrect', feedback === 'incorrect');
      cell.wrapper.classList.toggle('tutorial-target', lesson.step === 'letter' && cell.cipher === 'B');
      cell.label.textContent = feedback === 'correct' ? '✓' : feedback === 'incorrect' ? '×' : '';
    }
    this.elements.nextButton.disabled = lesson.step === 'letter' && !lesson.canContinue;
    this.inputNavigation.refresh();
  }

  private show(state: TutorialState): void {
    this.state = state;
    const e = this.elements;
    e.root.dataset.tutorialStep = state;
    e.grid.hidden = !['receiving', 'letter', 'finish', 'complete'].includes(state);
    e.skipButton.hidden = state !== 'receiving';
    e.nextButton.hidden = true;
    e.assistButton.hidden = state !== 'finish';
    e.retryButton.hidden = state !== 'error';
    if (e.startButton) e.startButton.hidden = state !== 'idle';
    if (e.restartButton) e.restartButton.hidden = state !== 'letter' && state !== 'finish' && state !== 'complete';
    if (e.finishButton) e.finishButton.hidden = state !== 'complete';
    e.sound.disabled = state !== 'receiving';
    const copy: Record<TutorialState, [string, string, string]> = {
      idle: ['1 / 3', 'Receive', 'A recording carries coded letters. Watch them form the puzzle.'],
      loading: ['1 / 3', 'Tuning in…', 'Loading the welcome recording.'],
      receiving: ['1 / 3', 'Receive', 'Watch the sound become coded letters.'],
      letter: ['2 / 3', 'Try O', 'B means O. Type O in a highlighted tile; every B changes together.'],
      finish: ['3 / 3', 'Finish the message', 'The message is WELCOME TO GHOST SIGNAL. Green is correct; red needs changing. Use a hint if stuck.'],
      complete: ['Complete', 'You’re ready.', 'Daily games allow five incorrect guesses. Hints offers a clue and one letter. This lesson has no limit.'],
      error: ['Receive', 'Signal interrupted', 'Try receiving the welcome again.'],
    };
    [e.stepLabel.textContent, e.title.textContent, e.instruction.textContent] = copy[state];
  }

  private feedback(message: string, kind: '' | 'error' | 'success' = ''): void {
    const element = this.elements.feedback;
    if (element) { element.textContent = message; element.dataset.kind = kind; }
    else if (message) this.elements.instruction.textContent = message;
  }
}
