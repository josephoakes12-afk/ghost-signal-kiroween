import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ownResultPresentation } from '../web/src/own-result-presentation.js';
import type { BoardEntry, StationProfile, StationResult } from '../web/src/community-client.js';

const DATE = '2026-11-10';
function result(): StationResult {
  return { puzzleId: DATE, serverDate: DATE, ranking: 'accuracy', result: {
    status: 'solved', elapsedSeconds: 75, mistakes: 0, hintUsed: true,
    ranking: { eligible: false, reason: 'guest_start', published: false },
    comparison: { population: 0, better: 0, tied: 0, worse: 0, percentile: null, placement: null,
      cohort: 'ranked_accounts', distribution: { population: 0, mistakes: 0, bins: [] } },
  } };
}
function profile(): StationProfile {
  return { kind: 'member', displayName: 'Winter Echo', serverDate: DATE,
    stats: { currentStreak: 0, longestStreak: 0, cleanStreak: 0, longestCleanStreak: 0,
      weeklyActivity: [false, false, false, false, false, false, false], totalPlayed: 1,
      totalSolved: 1, totalFailed: 0, cleanSolves: 0 } };
}
function publicOwn(rank = 7): BoardEntry {
  return { rank, puzzleId: DATE, displayName: 'Snow Listener', elapsedSeconds: 75, mistakes: 0,
    hintUsed: true, solvedAt: DATE + 'T12:00:00Z', isYou: true };
}

test('a saved private solve appears with its actual performance and an honest singleton comparison', () => {
  const saved = result();
  assert.deepEqual(ownResultPresentation({ puzzleId: DATE, result: saved }), {
    displayName: 'You', elapsedSeconds: 75, mistakes: 0, hintUsed: true, isPersonal: true, publicRank: null,
    position: { label: 'Comparison', value: '1 of 1', detail: 'No other ranked results to compare with.' }, showSeparateRow: true,
  });
  assert.equal(saved.result.comparison!.placement, null);
  assert.equal(saved.result.comparison!.percentile, null);
  assert.equal(saved.result.ranking.published, false);
});

test('the chosen public name wins and a provider suggestion never becomes an own-row name', () => {
  const member = profile();
  assert.equal(ownResultPresentation({ puzzleId: DATE, result: result(), profile: member })!.displayName, 'Winter Echo');
  member.displayName = null; member.suggestedDisplayName = 'Private Suggestion';
  const model = ownResultPresentation({ puzzleId: DATE, result: result(), profile: member })!;
  assert.equal(model.displayName, 'You'); assert.equal(JSON.stringify(model).includes('Private Suggestion'), false);
});

test('a nonempty personal comparison uses server dense placement, all opponents and exact tie wording', () => {
  const saved = result();
  saved.result.comparison = { population: 24, better: 20, tied: 3, worse: 1, percentile: 4, placement: 2,
    cohort: 'ranked_accounts', distribution: { mistakes: 0, population: 1, bins: [{ fromSeconds: 70, toSeconds: 90, count: 1 }] } };
  const model = ownResultPresentation({ puzzleId: DATE, result: saved })!;
  assert.deepEqual(model.position, { label: 'Comparison', value: '2 of 25',
    detail: 'Compared with 24 other ranked results. 3 results tie yours.' });
  assert.equal(Object.hasOwn(model, 'percentile'), false);
  assert.equal(model.publicRank, null);
});

test('one tied opponent uses singular copy without inventing a sole winner', () => {
  const saved = result();
  saved.result.comparison = { population: 1, better: 0, tied: 1, worse: 0, percentile: 0, placement: 1,
    cohort: 'ranked_accounts', distribution: { mistakes: 0, population: 1, bins: [{ fromSeconds: 75, toSeconds: 76, count: 1 }] } };
  assert.deepEqual(ownResultPresentation({ puzzleId: DATE, result: saved })!.position,
    { label: 'Comparison', value: '1 of 2', detail: 'Compared with 1 other ranked result. 1 result ties yours.' });
});

test('legacy or unverified saved times remain visible without acquiring comparison positions', () => {
  for (const reason of ['legacy', 'timing_unverified'] as const) {
    const saved = result(); saved.result.ranking.reason = reason; saved.result.comparison = null;
    const model = ownResultPresentation({ puzzleId: DATE, result: saved })!;
    assert.equal(model.elapsedSeconds, 75); assert.equal(model.isPersonal, true); assert.equal(model.position, null);
  }
});

test('an authoritative public rank is retained and a visible public own row is not duplicated', () => {
  const saved = result(); saved.result.ranking = { eligible: true, reason: 'member_at_start', published: true };
  const model = ownResultPresentation({ puzzleId: DATE, result: saved, publicOwn: publicOwn(), publicOwnVisible: true })!;
  assert.equal(model.isPersonal, false); assert.equal(model.publicRank, 7); assert.equal(model.showSeparateRow, false);
  assert.deepEqual(model.position, { label: 'Rank', value: '#7', detail: 'Published result.' });
  const outsideTopRows = ownResultPresentation({ puzzleId: DATE, result: saved, publicOwn: publicOwn(117), publicOwnVisible: false })!;
  assert.equal(outsideTopRows.publicRank, 117); assert.equal(outsideTopRows.showSeparateRow, true);
});

test('a failed private read can fall back to the authenticated public own row without fabricating an opponent', () => {
  const model = ownResultPresentation({ puzzleId: DATE, result: null, publicOwn: publicOwn() })!;
  assert.equal(model.displayName, 'Snow Listener'); assert.equal(model.isPersonal, false);
  assert.equal(model.publicRank, 7); assert.equal(model.elapsedSeconds, 75);
  assert.equal(model.showSeparateRow, true);
  assert.deepEqual(model.position, { label: 'Rank', value: '#7', detail: 'Published result.' });
});

test('a missing private read never accepts a different puzzle or a different player as the own result', () => {
  assert.equal(ownResultPresentation({ puzzleId: DATE, result: null }), null);
  assert.equal(ownResultPresentation({ puzzleId: DATE, result: null, publicOwn: { ...publicOwn(), puzzleId: '2026-11-09' } }), null);
  assert.equal(ownResultPresentation({ puzzleId: DATE, result: null, publicOwn: { ...publicOwn(), isYou: false } }), null);
});

test('explicit unfinished, failed or different-puzzle responses do not acquire a solved position from another snapshot', () => {
  for (const status of ['not_started', 'in_progress', 'failed'] as const) {
    const saved = result(); saved.result.status = status; saved.result.comparison = null;
    assert.equal(ownResultPresentation({ puzzleId: DATE, result: saved, publicOwn: publicOwn() }), null);
  }
  const previous = result(); previous.puzzleId = '2026-11-09';
  assert.equal(ownResultPresentation({ puzzleId: DATE, result: previous, publicOwn: publicOwn() }), null);
});

test('a personal solve cannot be promoted by an unrelated public-row argument', () => {
  const model = ownResultPresentation({ puzzleId: DATE, result: result(), publicOwn: publicOwn(), publicOwnVisible: false })!;
  assert.equal(model.isPersonal, true); assert.equal(model.publicRank, null); assert.equal(model.showSeparateRow, true);
  assert.equal(model.displayName, 'You'); assert.equal(model.position!.label, 'Comparison');
});

test('a visible authoritative own row suppresses duplicates when the private read predates publication', () => {
  const olderPrivate = result();
  const model = ownResultPresentation({ puzzleId: DATE, result: olderPrivate, publicOwn: publicOwn(), publicOwnVisible: true })!;
  assert.equal(model.showSeparateRow, false);
  assert.equal(model.isPersonal, true, 'Deduplication does not rewrite the private snapshot.');
  assert.equal(model.publicRank, null);
  assert.equal(olderPrivate.result.ranking.published, false);
  assert.equal(model.position!.label, 'Comparison');
  assert.equal(ownResultPresentation({ puzzleId: DATE, result: olderPrivate,
    publicOwn: { ...publicOwn(), isYou: false }, publicOwnVisible: true })!.showSeparateRow, true);
});

test('the explicit private imported-clock marker is copied without changing saved performance or publication state', () => {
  const saved = result(); Object.assign(saved.result.ranking, { imported: true });
  const model = ownResultPresentation({ puzzleId: DATE, result: saved })!;
  assert.equal(model.imported, true); assert.equal(model.elapsedSeconds, 75);
  assert.equal(model.hintUsed, true); assert.equal(model.isPersonal, true); assert.equal(model.publicRank, null);
  assert.equal(saved.result.ranking.published, false);
});

test('an unavailable private read preserves the authoritative own public row imported marker', () => {
  const row = { ...publicOwn(), imported: true as const };
  const model = ownResultPresentation({ puzzleId: DATE, result: null, publicOwn: row })!;
  assert.equal(model.imported, true); assert.equal(model.publicRank, 7); assert.equal(model.isPersonal, false);
  assert.equal(ownResultPresentation({ puzzleId: DATE, result: null,
    publicOwn: { ...row, isYou: false } }), null);
});

test('old verified shapes stay unchanged and imported clocks are never inferred from provenance or truthy values', () => {
  for (const reason of ['guest_start', 'legacy', 'timing_unverified'] as const) {
    const saved = result(); saved.result.ranking.reason = reason;
    assert.equal(Object.hasOwn(ownResultPresentation({ puzzleId: DATE, result: saved })!, 'imported'), false);
  }
  for (const imported of [false, 'true', 1, null]) {
    const saved = result(); Object.assign(saved.result.ranking, { imported });
    assert.equal(Object.hasOwn(ownResultPresentation({ puzzleId: DATE, result: saved })!, 'imported'), false);
  }
  assert.equal(Object.hasOwn(ownResultPresentation({ puzzleId: DATE, result: null, publicOwn: publicOwn() })!, 'imported'), false);
});

test('a public marker cannot override an available private clock snapshot', () => {
  const model = ownResultPresentation({ puzzleId: DATE, result: result(),
    publicOwn: { ...publicOwn(), imported: true } as BoardEntry })!;
  assert.equal(Object.hasOwn(model, 'imported'), false);
});

test('malformed performance values fail closed rather than inventing a completed row', () => {
  for (const patch of [{ elapsedSeconds: -1 }, { elapsedSeconds: 604801 }, { elapsedSeconds: NaN }, { mistakes: -1 }, { mistakes: 6 }]) {
    const saved = result(); Object.assign(saved.result, patch);
    assert.equal(ownResultPresentation({ puzzleId: DATE, result: saved }), null);
  }
  assert.equal(ownResultPresentation({ puzzleId: DATE, result: null, publicOwn: { ...publicOwn(), rank: 0 } }), null);
});

test('presentation copies only row fields and leaves all caller state unchanged', () => {
  const saved = result(), member = profile(), published = publicOwn();
  const before = JSON.stringify({ saved, member, published });
  const model = ownResultPresentation({ puzzleId: DATE, result: saved, profile: member, publicOwn: published })!;
  assert.equal(JSON.stringify({ saved, member, published }), before);
  assert.deepEqual(Object.keys(model).sort(), ['displayName', 'elapsedSeconds', 'mistakes', 'hintUsed', 'isPersonal',
    'publicRank', 'position', 'showSeparateRow'].sort());
  model.position!.value = 'local rendering change';
  assert.equal(saved.result.comparison!.placement, null);
});
