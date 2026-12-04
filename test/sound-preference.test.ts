import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SoundPreferenceController } from '../web/src/sound-preference.js';

test('new visitors have sound enabled without a storage write or autoplay permission', () => {
  for (const saved of [null, '', 'on', 'ON', 'false', 'true', 'obsolete']) {
    let reads = 0, writes = 0;
    const preference = new SoundPreferenceController({ read: () => { reads++; return saved; }, write: () => { writes++; } });
    assert.equal(preference.enabled, true);
    assert.equal(reads, 1); assert.equal(writes, 0);
  }
});

test('an explicit sound-off choice survives reload and can be enabled again', () => {
  let saved: string | null = null;
  const writes: string[] = [];
  const storage = { read: () => saved, write: (value: string) => { saved = value; writes.push(value); } };
  const first = new SoundPreferenceController(storage);
  first.setEnabled(false); first.setEnabled(false);
  const next = new SoundPreferenceController(storage);
  assert.equal(next.enabled, false);
  next.setEnabled(true);
  assert.equal(new SoundPreferenceController(storage).enabled, true);
  assert.deepEqual(writes, ['off', 'on']);
});

test('blocked storage retains sound choices in memory throughout the visit', () => {
  let writes = 0;
  const preference = new SoundPreferenceController({ read: () => { throw Error('blocked'); }, write: () => { writes++; throw Error('blocked'); } });
  assert.equal(preference.enabled, true);
  assert.doesNotThrow(() => preference.setEnabled(false));
  assert.equal(preference.enabled, false);
  preference.setEnabled(false);
  assert.equal(writes, 1);
  assert.doesNotThrow(() => preference.setEnabled(true));
  assert.equal(preference.enabled, true);
  assert.equal(writes, 2);
});
