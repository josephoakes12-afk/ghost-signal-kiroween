import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PageInteractionLock, PageTransitionController, StageHeightTransition } from '../web/src/page-transition.js';

class Timers {
  jobs: Array<{ callback: () => void; delay: number; cleared: boolean }> = [];
  set = (callback: () => void, delay: number): unknown => {
    const job = { callback, delay, cleared: false }; this.jobs.push(job); return job;
  };
  clear = (handle: unknown): void => { if (handle) (handle as { cleared: boolean }).cleared = true; };
  fire(): void { for (const job of [...this.jobs]) if (!job.cleared) { job.cleared = true; job.callback(); } }
}

class Effect {
  finished: Promise<void>;
  cancelled = 0;
  finish!: () => void;
  private reject!: () => void;
  constructor(readonly frames: Keyframe[], readonly timing: KeyframeAnimationOptions) {
    this.finished = new Promise<void>((resolve, reject) => { this.finish = resolve; this.reject = () => reject(new Error('cancelled')); });
  }
  cancel(): void { this.cancelled++; this.reject(); }
}

class Panel {
  hidden = false;
  inert = false;
  effects: Effect[] = [];
  appearance = { opacity: '1', transform: 'none' };
  ownerDocument = { activeElement: null as object | null, defaultView: { getComputedStyle: () => this.appearance } };
  animate = (frames: Keyframe[], timing: KeyframeAnimationOptions): Animation => {
    const effect = new Effect(frames, timing); this.effects.push(effect); return effect as unknown as Animation;
  };
  get node(): HTMLElement { return this as unknown as HTMLElement; }
}

async function drain(): Promise<void> { for (let count = 0; count < 8; count++) await Promise.resolve(); }
function heightFixture() {
  let height = 400, reduced = false;
  const effects: Effect[] = [], properties = new Map<string,string>();
  const view = { scrollY: 0, innerHeight: 900 };
  const frame = {
    dataset: {} as Record<string,string>, ownerDocument: { hidden: false, defaultView: view },
    getBoundingClientRect: () => ({ height, top: 100 }),
    style: { setProperty: (key: string, value: string) => properties.set(key,value), removeProperty: (key: string) => properties.delete(key) },
    animate: (frames: Keyframe[], options: KeyframeAnimationOptions) => {
      const effect = new Effect(frames,options); effects.push(effect); return effect;
    },
  };
  return { frame, view, effects, properties, move: (size: number) => { height=size; }, reduce: () => { reduced=true; },
    layout: new StageHeightTransition(frame as unknown as HTMLElement, () => reduced) };
}
test('a rapid route starts at the displayed stage height and releases only its own sizing', async () => {
  const { frame, effects, properties, move, layout } = heightFixture();
  layout.change(() => move(600));
  assert.deepEqual(effects[0].frames,[{height:'400px'},{height:'600px'}]);
  move(470); // Sample the preceding animation midway through its expansion.
  layout.change(() => move(4800));
  assert.deepEqual(effects[1].frames,[{height:'470px'},{height:'808px'}]);
  await drain();
  assert.equal(properties.get('--destination-height'),'4800px');
  effects[1].finish();await drain();
  assert.equal(properties.size,0);assert.equal(frame.dataset.resizing,undefined);
});
test('reduced motion, a restored scroll position and an off-screen footer keep natural stage geometry', () => {
  const { frame, view, effects, move, reduce, layout } = heightFixture();
  layout.change(() => { view.scrollY=200; move(1000); });
  layout.change(() => move(2000));
  reduce();layout.change(() => move(420));
  assert.equal(effects.length,0);assert.equal(frame.dataset.resizing,undefined);
});
test('a prepared archive route carries the visible footer edge across theme header heights', () => {
  const { effects, move, layout } = heightFixture();
  const gallery = layout.capture();
  move(520);
  layout.settleFrom({ ...gallery, top: gallery.top + 3 });
  assert.deepEqual(effects[0].frames, [{height:'403px'},{height:'520px'}]);
});
test('cancelling a pending departure restores input before its save resolves', () => {
  const panel = new Panel(), lock = new PageInteractionLock();
  const oldSaveFinished = lock.hold(panel.node);
  assert.ok(lock.held && panel.inert);
  lock.release();
  assert.ok(!lock.held && !panel.inert);
  const nextSaveFinished = lock.hold(panel.node);
  oldSaveFinished();
  assert.ok(lock.held && panel.inert, 'Late completion cannot clear the newer save guard.');
  panel.hidden = true;
  nextSaveFinished();
  assert.ok(!lock.held && panel.inert, 'The outgoing, hidden panel stays inert.');
});

function fixture() {
  const timers = new Timers(); let reduced = false, hidden = false;
  const controller = new PageTransitionController({ reduceMotion: () => reduced, isHidden: () => hidden,
    setTimer: timers.set, clearTimer: timers.clear });
  return { controller, timers, from: new Panel(), to: new Panel(),
    reduce: () => { reduced = true; }, hide: () => { hidden = true; } };
}

test('a two-phase page transition commits between exit and entry, then focuses once', async () => {
  const { controller, from, to, timers } = fixture(), events: string[] = [];
  const done = controller.transition({ from: from.node, to: to.node, isCurrent: () => true,
    commit: () => { events.push('commit'); from.hidden = true; to.hidden = false; }, focus: () => events.push('focus') });
  assert.deepEqual(events, []);
  assert.equal(from.effects[0].timing.duration, 95);
  assert.equal(from.effects[0].timing.fill, 'both');
  from.effects[0].finish(); await drain();
  assert.deepEqual(events, ['commit']);
  assert.equal(to.effects[0].timing.duration, 140);
  assert.equal(from.effects[0].cancelled, 1);
  to.effects[0].finish();
  assert.equal(await done, 'completed');
  assert.deepEqual(events, ['commit', 'focus']);
  assert.equal(to.effects[0].cancelled, 1);
  assert.ok([...from.effects, ...to.effects].every(effect => effect.frames.every(frame => !('filter' in frame))), 'large panels use compositor-friendly opacity and transforms');
  assert.equal(from.inert, false, 'Hidden/inert/focus/DOM ownership stays with the caller.');
  assert.ok(timers.jobs.every(job => job.cleared));
});

test('superseding an exit wakes it promptly and cannot commit or focus its destination', async () => {
  const { controller, from, to } = fixture(), next = new Panel(), events: string[] = [];
  const old = controller.transition({ from: from.node, to: to.node, isCurrent: () => true,
    commit: () => events.push('old commit'), focus: () => events.push('old focus') });
  from.appearance = { opacity: '.4', transform: 'matrix(1, 0, 0, 1, 0, -2)' };
  const latest = controller.transition({ from: from.node, to: next.node, isCurrent: () => true,
    commit: () => events.push('latest commit'), focus: () => events.push('latest focus') });
  assert.equal(await old, 'cancelled');
  assert.deepEqual(from.effects[1].frames[0], from.appearance, 'Interrupted visual position seeds the replacement exit.');
  from.effects[0].finish(); await drain(); assert.deepEqual(events, []);
  from.effects[1].finish(); await drain(); next.effects[0].finish();
  assert.equal(await latest, 'completed'); assert.deepEqual(events, ['latest commit', 'latest focus']);
});

test('cancelling an entry preserves the committed panel and prevents late focus', async () => {
  const { controller, from, to, timers } = fixture(); let commits = 0, focuses = 0;
  const done = controller.transition({ from: from.node, to: to.node, isCurrent: () => true,
    commit: () => commits++, focus: () => focuses++ });
  from.effects[0].finish(); await drain();
  controller.cancel(); controller.cancel();
  assert.equal(await done, 'cancelled'); assert.equal(commits, 1); assert.equal(focuses, 0);
  to.effects[0].finish(); timers.fire(); await drain();
  assert.equal(focuses, 0); assert.ok(timers.jobs.every(job => job.cleared));
});

test('caller generations guard the exit, the commit and final focus', async () => {
  for (const staleAt of ['before', 'exit', 'commit', 'entry']) {
    const { controller, from, to } = fixture(); let current = staleAt !== 'before', commits = 0, focuses = 0;
    const done = controller.transition({ from: from.node, to: to.node, isCurrent: () => current,
      commit: () => { commits++; if (staleAt === 'commit') current = false; }, focus: () => focuses++ });
    if (staleAt === 'exit') current = false;
    from.effects[0]?.finish(); await drain();
    if (staleAt === 'entry') current = false;
    to.effects[0]?.finish();
    assert.equal(await done, 'cancelled'); assert.equal(focuses, 0);
    assert.equal(commits, ['commit', 'entry'].includes(staleAt) ? 1 : 0);
  }
});

test('a missing or throwing WAAPI implementation cannot prevent navigation', async () => {
  for (const mode of ['missing', 'throwing']) {
    const { controller, from, to, timers } = fixture(); let commits = 0, focuses = 0;
    for (const panel of [from, to]) panel.animate = mode === 'missing' ? undefined as never : () => { throw new Error('unsupported'); };
    assert.equal(await controller.transition({ from: from.node, to: to.node, isCurrent: () => true,
      commit: () => commits++, focus: () => focuses++ }), 'completed');
    assert.equal(commits, 1); assert.equal(focuses, 1); assert.equal(timers.jobs.length, 0);
  }
});

test('reduced motion and same-panel navigation are static, while hidden pages never focus', async () => {
  for (const mode of ['reduced', 'hidden', 'same']) {
    const { controller, from, to, reduce, hide } = fixture(); let commits = 0, focuses = 0;
    if (mode === 'reduced') reduce(); if (mode === 'hidden') hide();
    assert.equal(await controller.transition({ from: from.node, to: mode === 'same' ? from.node : to.node,
      isCurrent: () => true, commit: () => commits++, focus: () => focuses++ }), 'completed');
    assert.equal(commits, 1); assert.equal(focuses, mode === 'hidden' ? 0 : 1);
    assert.equal(from.effects.length + to.effects.length, 0);
  }
});

test('finish completes a current exit or entry statically when motion preferences change', async () => {
  for (const phase of ['exit', 'entry']) {
    const { controller, from, to, reduce } = fixture(); let commits = 0, focuses = 0;
    const done = controller.transition({ from: from.node, to: to.node, isCurrent: () => true,
      commit: () => commits++, focus: () => focuses++ });
    if (phase === 'entry') { from.effects[0].finish(); await drain(); }
    reduce(); controller.finish();
    assert.equal(await done, 'completed'); assert.equal(commits, 1); assert.equal(focuses, 1);
    assert.equal(to.effects.length, phase === 'entry' ? 1 : 0);
    assert.ok([...from.effects, ...to.effects].every(effect => effect.cancelled > 0));
  }
});

test('bounded fallback timers release hung finished promises and cancel retained effects', async () => {
  const { controller, from, to, timers } = fixture(); let commits = 0, focuses = 0;
  const done = controller.transition({ from: from.node, to: to.node, isCurrent: () => true,
    commit: () => commits++, focus: () => focuses++ });
  assert.equal(timers.jobs[0].delay, 159); timers.fire(); await drain();
  assert.equal(commits, 1); assert.equal(timers.jobs[1].delay, 204);
  timers.fire(); assert.equal(await done, 'completed'); assert.equal(focuses, 1);
  assert.ok([...from.effects, ...to.effects].every(effect => effect.cancelled > 0));
});

test('main navigation commits immediately and animates one readable incoming panel', async () => {
  const { controller, from, to, timers } = fixture();
  let committed = false;
  const done = controller.transition({ from: from.node, to: to.node, enterOnly: true, isCurrent: () => true,
    commit: () => { committed = true; } });
  assert.ok(committed);
  assert.equal(from.effects.length, 0);
  assert.equal(to.effects.length, 1);
  assert.ok(Number(to.effects[0].frames[0].opacity) >= 0.7);
  assert.ok(to.effects[0].frames.every(frame => !('transform' in frame)), 'menu controls stay under the pointer');
  assert.equal(timers.jobs.length, 1);
  to.effects[0].finish();
  assert.equal(await done, 'completed');
});

test('a focus callback can start a replacement without old cleanup cancelling the new run', async () => {
  const { controller, from, to } = fixture(), final = new Panel();
  let replacement: Promise<string> | undefined;
  const done = controller.transition({ from: from.node, to: to.node, isCurrent: () => true, commit: () => {},
    focus: () => { replacement = controller.transition({ from: to.node, to: final.node, isCurrent: () => true, commit: () => {} }); } });
  from.effects[0].finish(); await drain(); to.effects[0].finish();
  assert.equal(await done, 'completed'); assert.ok(replacement);
  to.effects[1].finish(); await drain(); final.effects[0].finish();
  assert.equal(await replacement, 'completed');
});

test('entry does not steal deliberate user focus or focus a newly hidden document', async () => {
  for (const interaction of ['focus', 'hidden']) {
    const { controller, from, to, hide } = fixture(); let focuses = 0;
    const done = controller.transition({ from: from.node, to: to.node, isCurrent: () => true,
      commit: () => {}, focus: () => focuses++ });
    from.effects[0].finish(); await drain();
    if (interaction === 'focus') to.ownerDocument.activeElement = { input: true };
    else hide();
    to.effects[0].finish(); assert.equal(await done, 'completed'); assert.equal(focuses, 0);
  }
});
