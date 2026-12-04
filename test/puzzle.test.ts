// Ghost Signal — Practice Transmission 001 puzzle logic tests
// Pure function tests; no DOM required.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  initPuzzle,
  applyMapping,
  applyHint,
  checkMessage,
  revealSolution,
  resetPuzzle,
  renderDecrypted,
  cipherLettersInText,
  undo,
} from '../web/src/puzzle.js';

const CIPHERTEXT = 'ZIT LOUFQS OL EGDOFU YKGD OFLORT';
const PLAINTEXT = 'THE SIGNAL IS COMING FROM INSIDE';
const SOLUTION: Record<string, string> = {
  Z: 'T', I: 'H', T: 'E', L: 'S', O: 'I', U: 'G', F: 'N', Q: 'A', S: 'L',
  E: 'C', G: 'O', D: 'M', K: 'R', Y: 'F', R: 'D',
};

function fillSolution(state: ReturnType<typeof initPuzzle>): void {
  for (const [cipher, plain] of Object.entries(SOLUTION)) {
    if (!state.locked.has(cipher)) {
      assert.deepEqual(applyMapping(state, cipher, plain), { ok: true });
    }
  }
}

// ---------------------------------------------------------------------------
// cipherLettersInText
// ---------------------------------------------------------------------------
describe('cipherLettersInText', () => {
  it('returns unique letters in order of first occurrence', () => {
    const letters = cipherLettersInText(CIPHERTEXT);
    assert.deepEqual(letters, ['Z', 'I', 'T', 'L', 'O', 'U', 'F', 'Q', 'S', 'E', 'G', 'D', 'Y', 'K', 'R']);
  });

  it('handles lower-case input', () => {
    const letters = cipherLettersInText('abc');
    assert.deepEqual(letters, ['A', 'B', 'C']);
  });
});

// ---------------------------------------------------------------------------
// initPuzzle
// ---------------------------------------------------------------------------
describe('initPuzzle', () => {
  it('creates locked starters Z->T, T->E, O->I', () => {
    const state = initPuzzle(CIPHERTEXT);
    assert.equal(state.sub.get('Z'), 'T');
    assert.equal(state.sub.get('T'), 'E');
    assert.equal(state.sub.get('O'), 'I');
    assert.ok(state.locked.has('Z'));
    assert.ok(state.locked.has('T'));
    assert.ok(state.locked.has('O'));
  });

  it('populates sub map only for letters in ciphertext', () => {
    const state = initPuzzle(CIPHERTEXT);
    const letters = cipherLettersInText(CIPHERTEXT);
    for (const [cipher] of state.sub) {
      assert.ok(letters.includes(cipher), `unexpected key: ${cipher}`);
    }
  });

  it('starts with empty history, hintUsed=false, revealed=false', () => {
    const state = initPuzzle(CIPHERTEXT);
    assert.equal(state.history.length, 0);
    assert.equal(state.hintUsed, false);
    assert.equal(state.revealed, false);
  });
});

// ---------------------------------------------------------------------------
// applyMapping
// ---------------------------------------------------------------------------
describe('applyMapping', () => {
  it('accepts a valid single letter mapping', () => {
    const state = initPuzzle(CIPHERTEXT);
    const result = applyMapping(state, 'L', 'S');
    assert.equal(result.ok, true);
    assert.equal(state.sub.get('L'), 'S');
  });

  it('rejects mapping for a locked starter', () => {
    const state  = initPuzzle(CIPHERTEXT);
    const result = applyMapping(state, 'Z', 'X');
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'locked');
    assert.equal(state.sub.get('Z'), 'T'); // unchanged
  });

  it('rejects a duplicate plaintext letter (conflict)', () => {
    const state = initPuzzle(CIPHERTEXT);
    // T->E is a starter; try to map another letter to E
    const result = applyMapping(state, 'L', 'E');
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, 'conflict');
      assert.equal(result.plain, 'E');
    }
    assert.equal(state.sub.get('L'), ''); // unchanged
  });

  it('preserves the previous valid guess and history when a replacement conflicts', () => {
    const state = initPuzzle(CIPHERTEXT);
    applyMapping(state, 'L', 'A');
    const history = [...state.history];

    assert.deepEqual(applyMapping(state, 'L', 'E'), {
      ok: false, reason: 'conflict', cipher: 'L', conflictWith: 'T', plain: 'E',
    });
    assert.equal(state.sub.get('L'), 'A');
    assert.deepEqual(state.history, history);
  });

  it('allows clearing a mapping with empty string', () => {
    const state = initPuzzle(CIPHERTEXT);
    applyMapping(state, 'L', 'S');
    const result = applyMapping(state, 'L', '');
    assert.equal(result.ok, true);
    assert.equal(state.sub.get('L'), '');
  });

  it('normalises lower-case input', () => {
    const state  = initPuzzle(CIPHERTEXT);
    const result = applyMapping(state, 'l', 's');
    assert.equal(result.ok, true);
    assert.equal(state.sub.get('L'), 'S');
  });

  it('pushes a history snapshot on valid mapping', () => {
    const state = initPuzzle(CIPHERTEXT);
    assert.equal(state.history.length, 0);
    applyMapping(state, 'L', 'S');
    assert.equal(state.history.length, 1);
  });

  it('does not push history on a rejected mapping', () => {
    const state = initPuzzle(CIPHERTEXT);
    applyMapping(state, 'Z', 'X'); // locked — rejected
    assert.equal(state.history.length, 0);
  });

  it('propagation: same cipher letter in multiple positions updates all at once', () => {
    const state     = initPuzzle(CIPHERTEXT);
    applyMapping(state, 'L', 'S');
    // renderDecrypted should show S everywhere L appears
    const rendered  = renderDecrypted(state);
    const positions = [...CIPHERTEXT].reduce<number[]>((acc, ch, i) => {
      if (ch === 'L') acc.push(i);
      return acc;
    }, []);
    for (const pos of positions) {
      assert.equal(rendered[pos], 'S', `Expected S at position ${pos}`);
    }
  });
});

// ---------------------------------------------------------------------------
// undo
// ---------------------------------------------------------------------------
describe('undo', () => {
  it('restores the previous mapping state', () => {
    const state = initPuzzle(CIPHERTEXT);
    applyMapping(state, 'L', 'S');
    assert.equal(state.sub.get('L'), 'S');
    const restored = undo(state);
    assert.equal(restored, true);
    assert.equal(state.sub.get('L'), '');
  });

  it('returns false at initial state (no-op)', () => {
    const state  = initPuzzle(CIPHERTEXT);
    const result = undo(state);
    assert.equal(result, false);
  });

  it('preserves locked starters after undo', () => {
    const state = initPuzzle(CIPHERTEXT);
    applyMapping(state, 'L', 'S');
    undo(state);
    assert.equal(state.sub.get('Z'), 'T');
    assert.equal(state.sub.get('T'), 'E');
    assert.equal(state.sub.get('O'), 'I');
  });

  it('preserves a hint lock after undo of a later guess', () => {
    const state = initPuzzle(CIPHERTEXT);
    applyHint(state); // locks L->S
    assert.equal(state.sub.get('L'), 'S');
    // Make another guess, then undo it
    applyMapping(state, 'U', 'G');
    undo(state);
    // Hint lock should still be in place
    assert.equal(state.sub.get('L'), 'S');
    assert.ok(state.locked.has('L'));
  });

  it('preserves a corrected hint while undoing guesses made before the hint', () => {
    const state = initPuzzle(CIPHERTEXT);
    applyMapping(state, 'L', 'A');
    applyMapping(state, 'I', 'S');
    assert.deepEqual(applyHint(state), {
      applied: true, cipher: 'L', plain: 'S', corrected: true, clearedConflict: 'I',
    });

    assert.equal(undo(state), true);
    assert.equal(state.sub.get('L'), 'S');
    assert.equal(state.sub.get('I'), '');
    assert.ok(state.locked.has('L'));
    assert.equal(state.hintUsed, true);
    assert.deepEqual(applyMapping(state, 'L', 'A'), { ok: false, reason: 'locked', cipher: 'L' });
    assert.equal(state.sub.get('Z'), 'T');
    assert.equal(state.sub.get('T'), 'E');
    assert.equal(state.sub.get('O'), 'I');

    fillSolution(state);
    assert.equal(checkMessage(state).status, 'correct');
  });

  it('does not restore historical guesses that conflict with a later hint lock', () => {
    const state = initPuzzle(CIPHERTEXT);
    applyMapping(state, 'I', 'S');
    applyMapping(state, 'U', 'G');
    applyHint(state);

    // The snapshot before U->G contains I->S, which now conflicts with locked L->S.
    assert.equal(undo(state), true);
    assert.equal(state.sub.get('I'), '');
    assert.equal(state.sub.get('U'), '');
    assert.equal(state.sub.get('L'), 'S');
    const filled = [...state.sub.values()].filter(Boolean);
    assert.equal(filled.length, new Set(filled).size);

    assert.equal(undo(state), true);
    assert.equal(undo(state), false);
    assert.equal(state.sub.get('L'), 'S');
    assert.ok(state.locked.has('L'));
    assert.equal(state.hintUsed, true);
    assert.deepEqual(applyHint(state), { applied: false, reason: 'already_used' });
  });

  it('stacks multiple undos', () => {
    const state = initPuzzle(CIPHERTEXT);
    applyMapping(state, 'L', 'S');
    applyMapping(state, 'U', 'G');
    undo(state);
    assert.equal(state.sub.get('U'), '');
    assert.equal(state.sub.get('L'), 'S');
    undo(state);
    assert.equal(state.sub.get('L'), '');
  });
});

// ---------------------------------------------------------------------------
// applyHint
// ---------------------------------------------------------------------------
describe('applyHint', () => {
  it('reveals L->S as the priority hint', () => {
    const state  = initPuzzle(CIPHERTEXT);
    const result = applyHint(state);
    assert.equal(result.applied, true);
    if (result.applied) {
      assert.equal(result.cipher, 'L');
      assert.equal(result.plain,  'S');
    }
    assert.equal(state.sub.get('L'), 'S');
    assert.ok(state.locked.has('L'));
    assert.equal(state.hintUsed, true);
  });

  it('returns already_used on second call', () => {
    const state = initPuzzle(CIPHERTEXT);
    applyHint(state);
    const result = applyHint(state);
    assert.equal(result.applied, false);
    if (!result.applied) assert.equal(result.reason, 'already_used');
  });

  it('corrects a wrong guess on hint', () => {
    const state = initPuzzle(CIPHERTEXT);
    applyMapping(state, 'L', 'X'); // wrong guess
    const result = applyHint(state);
    assert.equal(result.applied, true);
    if (result.applied) {
      assert.equal(result.corrected, true);
      assert.equal(result.cipher, 'L');
      assert.equal(result.plain, 'S');
    }
  });

  it('clears a conflicting wrong guess when hint reveals the correct letter', () => {
    const state = initPuzzle(CIPHERTEXT);
    // Map some other cipher letter to S (conflict with the hint target)
    applyMapping(state, 'U', 'S');
    const result = applyHint(state);
    assert.equal(result.applied, true);
    if (result.applied) {
      assert.equal(result.clearedConflict, 'U');
    }
    assert.equal(state.sub.get('U'), ''); // conflict cleared
    assert.equal(state.sub.get('L'), 'S'); // hint applied
  });

  it('locks the hinted mapping so undo cannot clear it', () => {
    const state = initPuzzle(CIPHERTEXT);
    applyHint(state);
    // Attempt to overwrite (should fail as locked)
    const result = applyMapping(state, 'L', 'X');
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'locked');
  });

  it('reveals the next unresolved mapping when L->S is already correct', () => {
    const state = initPuzzle(CIPHERTEXT);
    applyMapping(state, 'L', 'S');

    assert.deepEqual(applyHint(state), {
      applied: true, cipher: 'I', plain: 'H', corrected: false, clearedConflict: null,
    });
    assert.equal(state.sub.get('L'), 'S');
    assert.ok(state.locked.has('I'));
    assert.ok(!state.locked.has('L'));
    assert.equal(state.hintUsed, true);
  });

  it('does not consume a hint or change state when the message is already solved', () => {
    const state = initPuzzle(CIPHERTEXT);
    fillSolution(state);
    const before = {
      sub: [...state.sub], locked: [...state.locked], history: [...state.history],
    };

    assert.deepEqual(applyHint(state), { applied: false, reason: 'all_solved' });
    assert.equal(state.hintUsed, false);
    assert.deepEqual({ sub: [...state.sub], locked: [...state.locked], history: [...state.history] }, before);
    assert.equal(checkMessage(state).status, 'correct');
  });
});

// ---------------------------------------------------------------------------
// checkMessage
// ---------------------------------------------------------------------------
describe('checkMessage', () => {
  it('returns incomplete when no guesses entered', () => {
    const state  = initPuzzle(CIPHERTEXT);
    const result = checkMessage(state);
    assert.equal(result.status, 'incomplete');
  });

  it('returns incorrect when all filled but mappings are wrong', () => {
    const state = initPuzzle(CIPHERTEXT);
    fillSolution(state);
    // Swap two unlocked guesses so the message is full and conflict-free, but wrong.
    applyMapping(state, 'I', '');
    applyMapping(state, 'U', '');
    assert.deepEqual(applyMapping(state, 'I', 'G'), { ok: true });
    assert.deepEqual(applyMapping(state, 'U', 'H'), { ok: true });

    assert.equal(checkMessage(state).status, 'incorrect');
  });

  it('returns correct when full solution is entered', () => {
    const state = initPuzzle(CIPHERTEXT);
    fillSolution(state);
    const result = checkMessage(state);
    assert.equal(result.status, 'correct');
    assert.equal(renderDecrypted(state), PLAINTEXT);
  });
});

// ---------------------------------------------------------------------------
// revealSolution
// ---------------------------------------------------------------------------
describe('revealSolution', () => {
  it('fills in all correct mappings and sets revealed=true', () => {
    const state = initPuzzle(CIPHERTEXT);
    revealSolution(state);
    assert.equal(state.revealed, true);
    // Check a few correct values
    assert.equal(state.sub.get('Z'), 'T');
    assert.equal(state.sub.get('L'), 'S');
    assert.equal(state.sub.get('U'), 'G');
  });

  it('checkMessage returns correct after reveal', () => {
    const state = initPuzzle(CIPHERTEXT);
    revealSolution(state);
    const result = checkMessage(state);
    assert.equal(result.status, 'correct');
  });
});

// ---------------------------------------------------------------------------
// resetPuzzle
// ---------------------------------------------------------------------------
describe('resetPuzzle', () => {
  it('returns a fresh state with starters locked', () => {
    const state = initPuzzle(CIPHERTEXT);
    applyMapping(state, 'L', 'A');
    applyHint(state);
    revealSolution(state);
    const fresh = resetPuzzle(CIPHERTEXT);
    assert.equal(fresh.history.length, 0);
    assert.equal(fresh.hintUsed, false);
    assert.equal(fresh.revealed, false);
    assert.equal(fresh.sub.get('L'), '');
    assert.equal(fresh.sub.get('Z'), 'T'); // starters preserved
    assert.equal(fresh.sub.get('T'), 'E');
    assert.equal(fresh.sub.get('O'), 'I');
    assert.deepEqual([...fresh.locked], ['Z', 'T', 'O']);
    assert.equal(checkMessage(fresh).status, 'incomplete');
    assert.notEqual(fresh.sub, state.sub);
    assert.notEqual(fresh.locked, state.locked);
    assert.notEqual(fresh.history, state.history);
    assert.equal(state.revealed, true); // resetting must not mutate the old state
  });
});

// ---------------------------------------------------------------------------
// renderDecrypted
// ---------------------------------------------------------------------------
describe('renderDecrypted', () => {
  it('renders _ for unknown letters and space for spaces', () => {
    const state    = initPuzzle(CIPHERTEXT);
    const rendered = renderDecrypted(state);
    // Z->T locked, T->E locked, O->I locked; spaces preserved
    assert.equal(rendered, 'T_E _I____ I_ ___I__ ____ I__I_E');
    // T renders as E
    const tPositions = [...CIPHERTEXT].reduce<number[]>((acc, ch, i) => {
      if (ch === 'T') acc.push(i); return acc;
    }, []);
    for (const pos of tPositions) {
      assert.equal(rendered[pos], 'E');
    }
  });

  it('renders underscores for all unknown cipher letters', () => {
    const state = initPuzzle(CIPHERTEXT);
    const rendered = renderDecrypted(state);
    for (let i = 0; i < CIPHERTEXT.length; i++) {
      const ch = CIPHERTEXT[i]!;
      if (ch === ' ') {
        assert.equal(rendered[i], ' ');
      } else if (!state.locked.has(ch)) {
        assert.equal(rendered[i], '_', `pos ${i}: expected _ for ${ch}`);
      }
    }
  });
});
