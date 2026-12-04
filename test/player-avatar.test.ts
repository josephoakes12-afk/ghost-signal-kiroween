import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizePlayerAvatarSeed, playerAvatarSpec, playerAvatarSvg, renderPlayerAvatar } from '../web/src/player-avatar.js';

test('public-name normalization keeps avatars stable across case, accents, width and spacing', () => {
  const variants = ['Station Keeper', ' station   KEEPER ', 'Ｓｔａｔｉｏｎ Keeper', 'Státion Kéeper', 'Sta\u200btion Keeper'];
  for (const name of variants) {
    assert.equal(normalizePlayerAvatarSeed(name), 'station keeper');
    assert.deepEqual(playerAvatarSpec(name), playerAvatarSpec(variants[0]));
    assert.equal(playerAvatarSvg(name), playerAvatarSvg(variants[0]));
  }
  assert.equal(normalizePlayerAvatarSeed('  North_9-Relay  '), 'north_9-relay');
});

test('avatar version and local artwork stay deterministic without browser state or random values', () => {
  const first = playerAvatarSpec('Station Keeper');
  assert.equal(first.version, 2);
  assert.equal(first.seed, 1319435954);
  assert.equal(playerAvatarSvg('Station Keeper'), playerAvatarSvg('Station Keeper'));
  assert.equal(playerAvatarSvg(''), playerAvatarSvg(' \u200b '));
  const samples = Array.from({ length: 100 }, (_, index) => playerAvatarSvg(`Player ${index}`));
  assert.ok(new Set(samples).size > 80, 'names should produce varied silhouettes, faces, signals and palettes');
  // Avatars are decoration, not unique identifiers or a security boundary.
  assert.ok(samples.every(source => source.length < 1800));
});

test('expanded artwork covers visibly different bodies, expressions, headwear and winter palettes', () => {
  const samples = Array.from({ length: 2048 }, (_, index) => playerAvatarSpec(`Signal ${index}`));
  for (const [trait, expected] of [
    ['silhouette', 9], ['eyes', 8], ['mouth', 6], ['signal', 6],
    ['haloStyle', 4], ['accessory', 8], ['background', 8],
  ] as const) {
    assert.equal(new Set(samples.map(spec => spec[trait])).size, expected, `all ${trait} variants should be reachable`);
  }
  // Palette or mirror changes alone must not account for the apparent variety.
  const characters = samples.map(spec => `${spec.silhouette}|${spec.eyes}|${spec.mouth}|${spec.accessory}`);
  assert.ok(new Set(characters).size > 1500, 'the sample should contain a broad family of distinct characters');
  assert.notDeepEqual(playerAvatarSpec('Joseph Oakes'), playerAvatarSpec('Georgie'));
});

test('expanded seed samples retain small static vectors and bounded local-only geometry', () => {
  for (let index = 0; index < 2048; index++) {
    const source = playerAvatarSvg(`Signal ${index}`);
    assert.ok(Buffer.byteLength(source) < 1800, 'normal avatars stay under 1.8 KiB');
    assert.ok((source.match(/<(?:path|circle|g)\b/g) ?? []).length <= 11, 'accessories stay lightweight');
    assert.doesNotMatch(source, /undefined|NaN|Infinity|\bid=|\bhref=|url\(|<image|<filter|<animate|<style|<script/iu);
  }
});

test('seed work is bounded and arbitrary seed text never appears in SVG markup', () => {
  assert.equal(playerAvatarSvg('A'.repeat(100_000)), playerAvatarSvg('A'.repeat(256)));
  const source = playerAvatarSvg('<script>alert("private@example.com")</script>');
  assert.doesNotMatch(source, /script|private@example|onload|href=|<image|<foreignObject|<style|<animate|<filter/iu);
  assert.match(source, /^<svg /);
  assert.match(source, /aria-hidden="true"/);
  assert.doesNotMatch(source, /role=|aria-label=/);
});

test('the accessible label is escaped and bounded separately from the seed', () => {
  const source = playerAvatarSvg('Player', { decorative: false, label: '<img onerror="x"> & \'name\'\u0000' });
  assert.match(source, /role="img"/);
  assert.match(source, /aria-label="&lt;img onerror=&quot;x&quot;&gt; &amp; &apos;name&apos;"/);
  assert.doesNotMatch(source, /<img|\u0000|aria-hidden/);
  assert.match(playerAvatarSvg('Player', { decorative: false }), /aria-label="Player avatar"/);
  assert.ok(playerAvatarSvg('Player', { decorative: false, label: '"'.repeat(100_000) }).length < 2400);
  assert.equal(playerAvatarSvg('Player', { label: 'Ignored label' }), playerAvatarSvg('Player'));
});

test('render sizes are finite, rounded and bounded without changing the name-derived artwork', () => {
  for (const [size, expected] of [[0, 16], [500, 128], [32.8, 33], [NaN, 48], [Infinity, 48]]) {
    const source = playerAvatarSvg('Player', { size });
    assert.match(source, new RegExp(`width="${expected}" height="${expected}"`));
    assert.match(source, /viewBox="0 0 64 64"/);
  }
});

class ElementFixture {
  children: ElementFixture[] = [];
  attributes = new Map<string, string>();
  replacements = 0;
  constructor(readonly ownerDocument: DocumentFixture, readonly tagName = 'div') {}
  get childElementCount() { return this.children.length; }
  get firstElementChild() { return this.children[0] ?? null; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  append(...children: ElementFixture[]) { this.children.push(...children); }
  replaceChildren(...children: ElementFixture[]) { this.replacements++; this.children = children; }
  set innerHTML(_value: string) { throw new Error('Avatar renderer must use safe DOM creation.'); }
}
class DocumentFixture {
  createElementNS(namespace: string, tag: string) {
    assert.equal(namespace, 'http://www.w3.org/2000/svg');
    return new ElementFixture(this, tag);
  }
}

test('renderer uses safe SVG nodes and preserves unchanged avatars during profile refreshes', () => {
  const document = new DocumentFixture(), container = new ElementFixture(document);
  container.setAttribute('class', 'existing-profile-avatar');
  const host = container as unknown as Element;
  const first = renderPlayerAvatar(host, 'Station Keeper');
  assert.equal(container.firstElementChild?.tagName, 'svg');
  assert.equal(container.firstElementChild?.attributes.get('aria-hidden'), 'true');
  assert.equal(container.firstElementChild?.attributes.get('focusable'), 'false');
  assert.equal(container.attributes.get('class'), 'existing-profile-avatar');
  assert.equal(renderPlayerAvatar(host, 'STATION KEEPER'), first);
  assert.equal(container.replacements, 1);
  assert.notEqual(renderPlayerAvatar(host, 'Winter Relay'), first);
  assert.equal(container.replacements, 2);
  assert.equal(container.children.length, 1);
});

test('renderer creates literal accessible attributes, updates options and repairs a replaced host child', () => {
  const document = new DocumentFixture(), container = new ElementFixture(document);
  const host = container as unknown as Element;
  const options = { decorative: false, label: 'A <player> "avatar"', size: 64 };
  const first = renderPlayerAvatar(host, 'Player', options);
  assert.equal(container.firstElementChild?.attributes.get('aria-label'), options.label);
  assert.equal(container.firstElementChild?.attributes.get('role'), 'img');
  assert.equal(container.firstElementChild?.attributes.get('width'), '64');
  assert.equal(renderPlayerAvatar(host, 'Player', options), first);
  const resized = renderPlayerAvatar(host, 'Player', { ...options, size: 96 });
  assert.notEqual(resized, first);
  container.replaceChildren(new ElementFixture(document, 'span'));
  assert.notEqual(renderPlayerAvatar(host, 'Player', { ...options, size: 96 }), resized);
  assert.equal(container.children.length, 1);
});
