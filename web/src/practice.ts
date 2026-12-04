// Ghost Signal practice receiver. Initially implemented in Kiro;
// Integration Assistant integration review added stable keyboard focus, bounded audio URLs,
// reset-safe async handling and the shared codec imports.
import { decode } from '../../src/audio/decoder.js';
import { CodecError } from '../../src/audio/error.js';
import { parseWav } from '../../src/audio/wav.js';
import {
  initPuzzle, applyMapping, applyHint, checkMessage, renderDecrypted,
  cipherLettersInText, undo, type PuzzleState,
} from './puzzle.js';

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing interface element: ${id}`);
  return found as T;
}
const status = element('status');
const intercept = element<HTMLButtonElement>('btn-intercept');
const silent = element<HTMLButtonElement>('btn-silent');
const replay = element<HTMLButtonElement>('btn-replay');
const volume = element<HTMLInputElement>('volume');
const ciphertext = element('ciphertext-display');
const decrypted = element('decrypted-display');
const mappings = element('mappings');
const hint = element<HTMLButtonElement>('btn-hint');
const check = element<HTMLButtonElement>('btn-check');
const reset = element<HTMLButtonElement>('btn-reset');
const undoButton = element<HTMLButtonElement>('btn-undo');
const result = element('check-result');
const success = element('success-banner');
const receiveArea = element('receive-area');
const puzzleArea = element('puzzle-area');
const waveform = element('waveform');
const main = document.querySelector('main')!;
const inputNodes = new Map<string, HTMLInputElement>();

let state: PuzzleState | null = null;
let audioBlob: Blob | null = null;
let currentAudio: HTMLAudioElement | null = null;
let currentAudioUrl: string | null = null;
let generation = 0;
let earnedSolve = false;

function setStatus(message: string, kind: 'info' | 'error' | 'success' = 'info'): void {
  status.textContent = message;
  status.dataset.role = kind;
}
function clearResult(): void {
  result.textContent = '';
  delete result.dataset.role;
  success.hidden = true;
}
function stopAudio(): void {
  const audio = currentAudio;
  currentAudio = null;
  if (audio) { audio.pause(); audio.removeAttribute('src'); audio.load(); }
  if (currentAudioUrl) URL.revokeObjectURL(currentAudioUrl);
  currentAudioUrl = null;
}
function playAudio(): void {
  if (!audioBlob) return;
  stopAudio();
  const token = generation;
  const url = URL.createObjectURL(audioBlob);
  const audio = new Audio(url);
  currentAudioUrl = url;
  currentAudio = audio;
  audio.volume = Number(volume.value);
  audio.addEventListener('ended', () => {
    URL.revokeObjectURL(url);
    if (currentAudio === audio) { currentAudio = null; currentAudioUrl = null; }
  }, { once: true });
  audio.play().then(() => {
    if (currentAudio === audio && token === generation &&
        status.textContent === 'Sound could not start. Try Replay audio, or keep solving silently.') {
      setStatus('Audio playing. Follow the repeated letters.');
    }
  }).catch(() => {
    URL.revokeObjectURL(url);
    if (currentAudio !== audio || token !== generation) return;
    currentAudio = null;
    currentAudioUrl = null;
    setStatus('Sound could not start. Try Replay audio, or keep solving silently.', 'error');
  });
}
function drawWaveform(bytes: Uint8Array): void {
  const { dataOffset, dataSamples } = parseWav(bytes);
  const samples = new DataView(bytes.buffer, bytes.byteOffset + dataOffset, dataSamples * 2);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(320, Math.round(waveform.clientWidth));
  canvas.height = 64;
  canvas.setAttribute('aria-hidden', 'true');
  const context = canvas.getContext('2d');
  if (!context) return;
  context.strokeStyle = '#d9b45f';
  context.lineWidth = 1.25;
  context.beginPath();
  // A real close-up of the first two symbols, not a fabricated activity meter.
  const previewSamples = Math.min(dataSamples, 960);
  for (let x = 0; x < canvas.width; x++) {
    const sample = Math.min(previewSamples - 1, Math.floor(x * previewSamples / canvas.width));
    const y = 32 - samples.getInt16(sample * 2, true) / 32768 * 48;
    if (x === 0) context.moveTo(x, y); else context.lineTo(x, y);
  }
  context.stroke();
  waveform.replaceChildren(canvas);
  waveform.hidden = false;
}

function renderMappings(): void {
  if (!state) return;
  for (const cipher of cipherLettersInText(state.ciphertext)) {
    let input = inputNodes.get(cipher);
    if (!input) {
      const tile = document.createElement('div');
      tile.className = 'mapping-item';
      const label = document.createElement('label');
      const symbol = document.createElement('span');
      symbol.className = 'cipher-letter';
      symbol.textContent = cipher;
      symbol.setAttribute('aria-hidden', 'true');
      const arrow = document.createElement('span');
      arrow.className = 'mapping-arrow';
      arrow.textContent = '↓';
      arrow.setAttribute('aria-hidden', 'true');
      input = document.createElement('input');
      input.type = 'text';
      input.id = `mapping-${cipher}`;
      input.className = 'mapping-input';
      input.maxLength = 1;
      input.dataset.cipher = cipher;
      input.autocomplete = 'off';
      input.setAttribute('autocapitalize', 'characters');
      input.spellcheck = false;
      input.inputMode = 'text';
      input.addEventListener('focus', () => input!.select());
      input.addEventListener('input', onGuess);
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); check.click(); }
      });
      label.append(symbol, arrow, input);
      tile.append(label);
      mappings.append(tile);
      inputNodes.set(cipher, input);
    }
    const locked = state.locked.has(cipher);
    input.value = state.sub.get(cipher) ?? '';
    input.disabled = locked || earnedSolve;
    input.closest('.mapping-item')!.classList.toggle('locked', locked);
    input.setAttribute('aria-label', locked
      ? `Cipher ${cipher} decodes to ${input.value}, locked`
      : `Plaintext letter for cipher ${cipher}`);
  }
}
function render(): void {
  if (!state) return;
  ciphertext.textContent = state.ciphertext;
  decrypted.textContent = renderDecrypted(state);
  renderMappings();
  undoButton.disabled = earnedSolve || state.history.length === 0;
  hint.disabled = earnedSolve || state.hintUsed || checkMessage(state).status === 'correct';
  hint.textContent = state.hintUsed ? 'Hint used' : 'Use one hint';
  check.disabled = earnedSolve;
}
function onGuess(event: Event): void {
  if (!state || earnedSolve) return;
  const input = event.target as HTMLInputElement;
  const cipher = input.dataset.cipher!;
  const value = input.value.toUpperCase();
  if (value !== '' && !/^[A-Z]$/.test(value)) {
    input.value = state.sub.get(cipher) ?? '';
    setStatus('Use a letter from A to Z, or clear the box to remove a guess.', 'error');
    input.select();
    return;
  }
  if (value === (state.sub.get(cipher) ?? '')) return;
  clearResult();
  const change = applyMapping(state, cipher, value);
  if (!change.ok) {
    input.value = state.sub.get(cipher) ?? '';
    setStatus(change.reason === 'conflict'
      ? `${change.plain} is already assigned to ${change.conflictWith}. Clear that guess first.`
      : `${cipher} is locked. Try another symbol.`, 'error');
  } else {
    render(); // Existing fields are retained so typing never loses keyboard focus.
    if (status.dataset.role === 'error') setStatus('Signal recovered. Follow the repeated letters.');
  }
  input.select();
}

async function receive(withPlayback: boolean): Promise<void> {
  const token = generation;
  intercept.disabled = true;
  silent.disabled = true;
  setStatus('Receiving the transmission…');
  try {
    const response = await fetch('/audio/practice-001.wav');
    if (!response.ok) throw new Error('The transmission file could not be loaded.');
    const buffer = await response.arrayBuffer();
    if (token !== generation) return;
    const bytes = new Uint8Array(buffer);
    const recovered = decode(bytes); // Real sample demodulation; never a display lookup.
    if (token !== generation) return;
    state = initPuzzle(recovered);
    audioBlob = new Blob([buffer], { type: 'audio/wav' });
    earnedSolve = false;
    mappings.replaceChildren();
    inputNodes.clear();
    receiveArea.hidden = false;
    puzzleArea.hidden = false;
    main.classList.add('has-signal');
    replay.disabled = false;
    render();
    drawWaveform(bytes);
    setStatus(withPlayback ? 'Signal recovered. Listen, then follow the repeated letters.'
      : 'Signal recovered silently. Follow the repeated letters.');
    if (withPlayback) playAudio();
    // A deliberate destination after receiving makes the newly revealed puzzle findable.
    puzzleArea.focus();
  } catch (error) {
    if (token !== generation) return;
    const detail = error instanceof CodecError
      ? 'The transmission failed its integrity check.'
      : 'The transmission could not be loaded.';
    setStatus(`${detail} Try Intercept again or Receive silently.`, 'error');
    intercept.disabled = false;
    silent.disabled = false;
  }
}

intercept.addEventListener('click', () => { void receive(true); });
silent.addEventListener('click', () => { void receive(false); });
replay.addEventListener('click', playAudio);
volume.addEventListener('input', () => { if (currentAudio) currentAudio.volume = Number(volume.value); });
undoButton.addEventListener('click', () => {
  if (!state || earnedSolve) return;
  clearResult();
  undo(state);
  render();
});
hint.addEventListener('click', () => {
  if (!state || earnedSolve) return;
  const revealed = applyHint(state);
  if (!revealed.applied) return;
  clearResult();
  let message = `Hint: ${revealed.cipher} stands for ${revealed.plain}. That letter is now locked.`;
  if (revealed.clearedConflict) message += ` The conflicting guess on ${revealed.clearedConflict} was cleared.`;
  setStatus(message);
  render();
});
check.addEventListener('click', () => {
  if (!state || earnedSolve) return;
  const checked = checkMessage(state);
  if (checked.status === 'correct') {
    earnedSolve = true;
    result.textContent = 'Message decrypted. You found the source of the signal.';
    result.dataset.role = 'success';
    success.textContent = renderDecrypted(state);
    success.hidden = false;
    render();
  } else {
    result.textContent = checked.status === 'incomplete'
      ? 'Some symbols are still blank. Follow the patterns, or use your hint.'
      : 'Not quite. Review the repeated letters and the night operator’s clue.';
    result.dataset.role = 'error';
  }
});
reset.addEventListener('click', () => {
  generation++;
  stopAudio();
  state = null;
  audioBlob = null;
  earnedSolve = false;
  inputNodes.clear();
  mappings.replaceChildren();
  receiveArea.hidden = true;
  puzzleArea.hidden = true;
  main.classList.remove('has-signal');
  intercept.disabled = false;
  silent.disabled = false;
  replay.disabled = true;
  hint.textContent = 'Use one hint';
  waveform.replaceChildren();
  waveform.hidden = true;
  ciphertext.textContent = '';
  decrypted.textContent = '';
  clearResult();
  setStatus('Receiver ready. A signal is waiting.');
  intercept.focus({ preventScroll: true });
});
window.addEventListener('pagehide', stopAudio);
