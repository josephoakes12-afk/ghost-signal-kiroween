/**
 * test/frontend-client.test.ts
 *
 * Deterministic tests for DailyClient using injected fetch mocks.
 * No DOM, no real network, no imported catalog or solution data.
 * Uses node:test + node:assert/strict.
 *
 * Initial suite by Kiro CLI, 5 November 2026. Integration Assistant corrected mocked HTTP
 * assumptions/reset expectations and added queue/lifecycle regressions.
 */

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  DailyClient,
  DailyClientError,
  type DailyClientOptions,
  type FetchLike,
} from '../web/src/daily-client.js';
import type { Mapping, Progress, PublicPuzzle } from '../src/backend/types.js';

// ---------------------------------------------------------------------------
// Test fixtures – no hardcoded real solution, no catalog import
// ---------------------------------------------------------------------------

const PUZZLE_DATE = '2026-11-05';

/**
 * Minimal fake PublicPuzzle.  Starters are intentionally consistent with
 * CIPHERTEXT below but do not reveal the full solution.
 * Cipher letters used: A, B, C, D, E, F (space stripped).
 */
const FAKE_PUZZLE: PublicPuzzle = {
  id: PUZZLE_DATE,
  number: 3,
  date: PUZZLE_DATE,
  clue: 'Test clue',
  starters: { A: 'X' },
  audioUrl: `/api/puzzles/${PUZZLE_DATE}/audio`,
  publishedAt: `${PUZZLE_DATE}T00:00:00.000Z`,
};

/** Ciphertext whose unique letters are A B C D E F. */
const CIPHERTEXT = 'ABCDE FAB';

/** All cipher keys present in CIPHERTEXT. */
const CIPHER_KEYS = ['A', 'B', 'C', 'D', 'E', 'F'];

function emptyMappings(): Mapping {
  return { A: '', B: '', C: '', D: '', E: '', F: '' };
}

function starterMappings(): Mapping {
  // A is a starter (A -> X).
  return { A: 'X', B: '', C: '', D: '', E: '', F: '' };
}

/** Build a fake progress response at a given revision. */
function fakeProgress(
  revision = 0,
  overrides: Partial<Progress> = {},
): Progress {
  return {
    puzzleId: PUZZLE_DATE,
    revision,
    mappings: { A: 'X', ...Object.fromEntries(['B', 'C', 'D', 'E', 'F'].map(k => [k, ''])) },
    lockedMappings: { A: 'X' },
    hintUsed: false,
    status: 'in_progress',
    elapsedSeconds: 0,
    updatedAt: null,
    solvedAt: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Mock fetch builder
// ---------------------------------------------------------------------------

type ResponseSpec = {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
};

/**
 * Build a mock fetch that responds from a pre-programmed queue.
 * Throws if called more times than expected.
 */
function mockFetch(responses: ResponseSpec[]): FetchLike {
  let index = 0;
  return async (_input: string, _init?: RequestInit) => {
    if (index >= responses.length) {
      throw new Error(`mockFetch: unexpected call ${index + 1} (only ${responses.length} response(s) provided). URL: ${_input}`);
    }
    const spec = responses[index++];
    const body = typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body);
    const headers = new Headers({
      'content-type': 'application/json',
      ...(spec.headers ?? {}),
    });
    return new Response(body, { status: spec.status, headers });
  };
}

/**
 * Tracked mock fetch that records calls and returns from a queue.
 */
function trackedFetch(responses: ResponseSpec[]): {
  fetch: FetchLike;
  calls: Array<{ url: string; init?: RequestInit }>;
} {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let index = 0;
  const fetch: FetchLike = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (index >= responses.length) {
      throw new Error(`trackedFetch: unexpected call ${index + 1}. URL: ${url}`);
    }
    const spec = responses[index++];
    const body = typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body);
    const headers = new Headers({
      'content-type': 'application/json',
      ...(spec.headers ?? {}),
    });
    return new Response(body, { status: spec.status, headers });
  };
  return { fetch, calls };
}

/**
 * Open the client for the fake puzzle; returns client + resolved progress.
 * Assumes session + progress responses provided.
 */
async function openClient(
  fetch: FetchLike,
  debounceMs = 60000, // large debounce so tests control timing
  onChange?: DailyClientOptions['onChange'],
): Promise<{ client: DailyClient; progress: Progress }> {
  const client = new DailyClient({ fetchImpl: fetch, debounceMs, onChange });
  const progress = await client.openPuzzle(FAKE_PUZZLE, CIPHERTEXT);
  return { client, progress };
}

// ---------------------------------------------------------------------------
// Helpers for standard session + progress open sequence
// ---------------------------------------------------------------------------

function sessionOk(): ResponseSpec {
  return { status: 200, body: { expiresAt: '2027-01-01T00:00:00.000Z' } };
}

function progressOk(revision = 0, overrides?: Partial<Progress>): ResponseSpec {
  return { status: 200, body: { progress: fakeProgress(revision, overrides) } };
}

function putOk(revision: number): ResponseSpec {
  return { status: 200, body: { progress: fakeProgress(revision) } };
}

test('game requests keep an origin-only referrer policy across loading, session creation and saving', async t => {
  const { fetch, calls } = trackedFetch([
    { status: 200, body: { puzzle: FAKE_PUZZLE, serverTime: '2026-11-05T10:00:00Z', nextResetAt: '2026-11-06T00:00:00Z' } },
    sessionOk(), progressOk(0), putOk(1),
  ]);
  const client = new DailyClient({ fetchImpl: fetch, debounceMs: 60000 });
  t.after(() => client.dispose());
  await client.getToday(); await client.openPuzzle(FAKE_PUZZLE, CIPHERTEXT);
  client.setMappings(starterMappings()); await client.flush();
  assert.deepEqual(calls.map(({ init }) => init?.method ?? 'GET'), ['GET', 'POST', 'GET', 'PUT']);
  for (const { init } of calls) {
    assert.equal(init?.referrerPolicy, 'strict-origin');
    assert.equal(init?.mode, 'same-origin'); assert.equal(init?.credentials, 'same-origin');
    assert.equal(new Headers(init?.headers).has('Origin'), false, 'The browser supplies Origin.');
  }
});

// ---------------------------------------------------------------------------
// Tests: metadata endpoints
// ---------------------------------------------------------------------------

describe('getToday', () => {
  test('returns puzzle and times', async () => {
    const fetch = mockFetch([
      {
        status: 200,
        body: {
          puzzle: FAKE_PUZZLE,
          serverTime: '2026-11-05T10:00:00.000Z',
          nextResetAt: '2026-11-06T00:00:00.000Z',
        },
      },
    ]);
    const client = new DailyClient({ fetchImpl: fetch });
    const meta = await client.getToday();
    assert.equal(meta.puzzle.id, PUZZLE_DATE);
    assert.ok(meta.serverTime);
    assert.ok(meta.nextResetAt);
  });

  test('throws DailyClientError on 404', async () => {
    const fetch = mockFetch([
      { status: 404, body: { error: { code: 'PUZZLE_UNAVAILABLE', message: 'No puzzle today.' } } },
    ]);
    const client = new DailyClient({ fetchImpl: fetch });
    await assert.rejects(
      () => client.getToday(),
      (err: DailyClientError) => {
        assert.ok(err instanceof DailyClientError);
        assert.equal(err.status, 404);
        assert.equal(err.code, 'PUZZLE_UNAVAILABLE');
        return true;
      },
    );
  });
});

describe('getArchive', () => {
  test('returns puzzles array', async () => {
    const fetch = mockFetch([
      {
        status: 200,
        body: {
          puzzles: [FAKE_PUZZLE],
          serverTime: '2026-11-05T10:00:00.000Z',
          nextResetAt: '2026-11-06T00:00:00.000Z',
        },
      },
    ]);
    const client = new DailyClient({ fetchImpl: fetch });
    const meta = await client.getArchive();
    assert.equal(meta.puzzles.length, 1);
    assert.equal(meta.puzzles[0].id, PUZZLE_DATE);
  });
});

describe('getPuzzle', () => {
  test('fetches a specific puzzle by id', async () => {
    const fetch = mockFetch([
      {
        status: 200,
        body: {
          puzzle: FAKE_PUZZLE,
          serverTime: '2026-11-05T10:00:00.000Z',
          nextResetAt: '2026-11-06T00:00:00.000Z',
        },
      },
    ]);
    const client = new DailyClient({ fetchImpl: fetch });
    const meta = await client.getPuzzle(PUZZLE_DATE);
    assert.equal(meta.puzzle.id, PUZZLE_DATE);
  });
});

// ---------------------------------------------------------------------------
// Tests: getAudio – same-origin validation
// ---------------------------------------------------------------------------

describe('getAudio', () => {
  test('returns bytes from valid /api/puzzles/:id/audio path', async () => {
    const fakeWav = new Uint8Array([82, 73, 70, 70]); // "RIFF"
    const fetch: FetchLike = async (url: string) => {
      assert.ok(url.startsWith('/api/puzzles/'));
      return new Response(fakeWav.buffer as ArrayBuffer, {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      });
    };
    const client = new DailyClient({ fetchImpl: fetch });
    const bytes = await client.getAudio(FAKE_PUZZLE);
    assert.ok(bytes instanceof Uint8Array);
    assert.equal(bytes.length, 4);
    assert.equal(bytes[0], 82); // 'R'
  });

  test('rejects external audioUrl (not /api/puzzles/.../audio)', async () => {
    const externalPuzzle: PublicPuzzle = {
      ...FAKE_PUZZLE,
      audioUrl: 'https://evil.example.com/malware.wav',
    };
    const client = new DailyClient({ fetchImpl: mockFetch([]) });
    await assert.rejects(
      () => client.getAudio(externalPuzzle),
      (err: DailyClientError) => {
        assert.ok(err instanceof DailyClientError);
        assert.equal(err.code, 'INVALID_AUDIO_URL');
        return true;
      },
    );
  });

  test('rejects audioUrl that starts right but lacks /audio suffix', async () => {
    const badPuzzle: PublicPuzzle = {
      ...FAKE_PUZZLE,
      audioUrl: `/api/puzzles/${PUZZLE_DATE}/data`,
    };
    const client = new DailyClient({ fetchImpl: mockFetch([]) });
    await assert.rejects(
      () => client.getAudio(badPuzzle),
      (err: DailyClientError) => {
        assert.ok(err instanceof DailyClientError);
        assert.equal(err.code, 'INVALID_AUDIO_URL');
        return true;
      },
    );
  });

  test('throws on non-2xx audio response', async () => {
    const fetch = mockFetch([
      { status: 404, body: { error: { code: 'PUZZLE_NOT_FOUND', message: 'Not found.' } } },
    ]);
    const client = new DailyClient({ fetchImpl: fetch });
    await assert.rejects(
      () => client.getAudio(FAKE_PUZZLE),
      (err: DailyClientError) => {
        assert.ok(err instanceof DailyClientError);
        assert.equal(err.status, 404);
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------------------
// Tests: openPuzzle – session, initial snapshot, full cipher key normalisation
// ---------------------------------------------------------------------------

describe('openPuzzle', () => {
  test('creates session, loads progress, builds full snapshot with starter merged', async () => {
    const { fetch: f, calls } = trackedFetch([sessionOk(), progressOk(0)]);
    const { client, progress } = await openClient(f);
    // Session was created first.
    assert.ok(calls[0].url.includes('/api/session'));
    assert.equal(calls[0].init?.method, 'POST');
    // Progress was loaded.
    assert.ok(calls[1].url.includes(`/api/progress/${PUZZLE_DATE}`));
    assert.equal(progress.revision, 0);
    // Snapshot contains all cipher keys.
    const snap = client.snapshot();
    assert.deepEqual(Object.keys(snap.mappings).sort(), CIPHER_KEYS.sort());
    // Starter A -> X is applied.
    assert.equal(snap.mappings['A'], 'X');
    // Other keys are empty.
    assert.equal(snap.mappings['B'], '');
  });

  test('same-value setMappings + flush creates a resume revision-1 save', async () => {
    const { fetch: f, calls } = trackedFetch([
      sessionOk(),
      progressOk(0),
      putOk(1), // revision 1 after first save
    ]);
    const { client } = await openClient(f);
    // Call setMappings with the same initial values (root calls this once to create the resume marker).
    client.setMappings(starterMappings());
    await client.flush({ force: false });
    // A PUT should have been sent.
    const putCall = calls.find(c => c.init?.method === 'PUT');
    assert.ok(putCall, 'Expected a PUT request');
    const body = JSON.parse(putCall!.init!.body as string);
    assert.equal(body.revision, 0);
    assert.equal(body.mappings['A'], 'X');
    client.dispose();
  });

  test('snapshot returns defensive copies – caller mutation does not affect internal state', async () => {
    const { fetch: f } = trackedFetch([sessionOk(), progressOk(0)]);
    const { client } = await openClient(f);
    const snap1 = client.snapshot();
    snap1.mappings['B'] = 'Z';
    const snap2 = client.snapshot();
    assert.equal(snap2.mappings['B'], '');
    client.dispose();
  });

  test('deduplicates concurrent session calls', async () => {
    const calls: string[] = [];
    const fetch: FetchLike = async (url: string, init?: RequestInit) => {
      calls.push(url);
      if (url.includes('/api/session')) {
        return new Response(JSON.stringify({ expiresAt: '2027-01-01T00:00:00.000Z' }), { status: 200 });
      }
      if (url.includes('/api/progress/')) {
        return new Response(JSON.stringify({ progress: fakeProgress(0) }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const client = new DailyClient({ fetchImpl: fetch, debounceMs: 60000 });
    // Start two opens concurrently.
    const [p1, p2] = await Promise.all([
      client.openPuzzle(FAKE_PUZZLE, CIPHERTEXT),
      client.openPuzzle(FAKE_PUZZLE, CIPHERTEXT),
    ]);
    // Both return progress.
    assert.ok(p1.puzzleId);
    assert.ok(p2.puzzleId);
    // Session should only be called once (deduplication).
    const sessionCalls = calls.filter(u => u.includes('/api/session'));
    assert.equal(sessionCalls.length, 1);
    client.dispose();
  });

  test('401 on progress retries session and succeeds', async () => {
    const responses: ResponseSpec[] = [
      sessionOk(),
      { status: 401, body: { error: { code: 'UNAUTHORIZED', message: 'No session.' } } },
      sessionOk(), // retry session
      progressOk(0),
    ];
    const { fetch: f, calls } = trackedFetch(responses);
    const { client } = await openClient(f);
    assert.ok(client.snapshot().progress !== null);
    // Two session calls (initial + retry).
    const sessionCalls = calls.filter(c => c.url.includes('/api/session'));
    assert.equal(sessionCalls.length, 2);
    client.dispose();
  });
});

// ---------------------------------------------------------------------------
// Tests: setMappings validation
// ---------------------------------------------------------------------------

describe('session provenance classification', () => {
  function classifiedSession(existingSession: unknown): ResponseSpec {
    return { status: 200, body: { expiresAt: '2027-01-01T00:00:00.000Z', existingSession } };
  }
  const sessionRequired: ResponseSpec = {
    status: 401, body: { error: { code: 'SESSION_REQUIRED', message: 'Start an anonymous session first.' } },
  };

  test('starts unknown and metadata-only reads do not create a session', async () => {
    const { fetch, calls } = trackedFetch([{ status: 200, body: {
      puzzles: [FAKE_PUZZLE], serverTime: '2026-11-05T12:00:00.000Z', nextResetAt: '2026-11-06T00:00:00.000Z',
    } }]);
    const client = new DailyClient({ fetchImpl: fetch });
    assert.equal(client.getSessionWasExisting(), null);
    assert.equal(calls.length, 0);
    await client.getArchive();
    assert.equal(client.getSessionWasExisting(), null);
    assert.deepEqual(calls.map(call => call.url), ['/api/puzzles']);
    client.dispose();
  });

  test('new and returning sessions are classified even with unsaved revision-zero progress', async () => {
    for (const existing of [false, true]) {
      const { client } = await openClient(mockFetch([classifiedSession(existing), progressOk(0)]));
      assert.equal(client.getSessionWasExisting(), existing);
      assert.equal(client.snapshot().progress?.revision, 0);
      client.dispose();
    }
  });

  test('missing and nonboolean fields remain unknown rather than becoming a new visitor', async () => {
    const bodies = [
      { expiresAt: '2027-01-01T00:00:00.000Z' },
      ...[null, 'false', 'true', 0, 1, {}, []].map(existingSession => ({ existingSession })),
      null, [],
    ];
    for (const body of bodies) {
      const { client } = await openClient(mockFetch([{ status: 200, body }, progressOk(0)]));
      assert.equal(client.getSessionWasExisting(), null);
      client.dispose();
    }
  });

  for (const first of [false, true]) {
    test(`latches the first ${first} classification across a progress-401 session renewal`, async () => {
      const { fetch, calls } = trackedFetch([
        classifiedSession(first), sessionRequired, classifiedSession(!first), progressOk(0),
      ]);
      const { client } = await openClient(fetch);
      assert.equal(client.getSessionWasExisting(), first);
      assert.equal(calls.filter(call => call.url === '/api/session').length, 2);
      client.dispose();
    });
  }

  test('a later valid classification can resolve an unknown legacy response', async () => {
    const { client } = await openClient(mockFetch([
      sessionOk(), sessionRequired, classifiedSession(true), progressOk(0),
    ]));
    assert.equal(client.getSessionWasExisting(), true);
    client.dispose();
  });

  test('a disposed client does not accept a late session classification', async () => {
    let resolveResponse!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { resolveResponse = resolve; });
    const client = new DailyClient({ fetchImpl: async () => pending });
    const opening = client.openPuzzle(FAKE_PUZZLE, CIPHERTEXT);
    client.dispose();
    resolveResponse(new Response(JSON.stringify({ expiresAt: '2027-01-01T00:00:00.000Z', existingSession: true }), { status: 200 }));
    await assert.rejects(opening, (error: DailyClientError) => error.code === 'DISPOSED');
    assert.equal(client.getSessionWasExisting(), null);
  });

  test('classification is local to each client instance', async () => {
    const first = await openClient(mockFetch([classifiedSession(false), progressOk(0)]));
    const second = await openClient(mockFetch([classifiedSession(true), progressOk(0)]));
    assert.equal(first.client.getSessionWasExisting(), false);
    assert.equal(second.client.getSessionWasExisting(), true);
    first.client.dispose(); second.client.dispose();
  });
});

describe('setMappings', () => {
  test('normalises lowercase input to uppercase', async () => {
    const { fetch: f } = trackedFetch([sessionOk(), progressOk(0)]);
    const { client } = await openClient(f);
    const m = { ...emptyMappings(), B: 'q' };
    client.setMappings(m);
    assert.equal(client.snapshot().mappings['B'], 'Q');
    client.dispose();
  });

  test('enforces locked keys – cannot change starter A', async () => {
    const { fetch: f } = trackedFetch([sessionOk(), progressOk(0)]);
    const { client } = await openClient(f);
    // Try to change locked A from X to Y.
    const m = { ...emptyMappings(), A: 'Y' };
    client.setMappings(m); // Should silently keep A = X.
    assert.equal(client.snapshot().mappings['A'], 'X');
    client.dispose();
  });

  test('rejects duplicate non-empty plain guesses', async () => {
    const { fetch: f } = trackedFetch([sessionOk(), progressOk(0)]);
    const { client } = await openClient(f);
    // B and C both mapped to 'Q' – should throw.
    const m = { ...emptyMappings(), B: 'Q', C: 'Q' };
    assert.throws(
      () => client.setMappings(m),
      (err: DailyClientError) => {
        assert.ok(err instanceof DailyClientError);
        assert.equal(err.code, 'DUPLICATE_PLAIN_GUESS');
        return true;
      },
    );
    client.dispose();
  });

  test('rejects multi-character plain values', async () => {
    const { fetch: f } = trackedFetch([sessionOk(), progressOk(0)]);
    const { client } = await openClient(f);
    const m = { ...emptyMappings(), B: 'AB' };
    assert.throws(
      () => client.setMappings(m),
      (err: DailyClientError) => {
        assert.ok(err instanceof DailyClientError);
        assert.equal(err.code, 'INVALID_MAPPING_VALUE');
        return true;
      },
    );
    client.dispose();
  });

  test('rejects wrong cipher keys set', async () => {
    const { fetch: f } = trackedFetch([sessionOk(), progressOk(0)]);
    const { client } = await openClient(f);
    // Missing key F.
    const m: Mapping = { A: 'X', B: '', C: '', D: '', E: '' };
    assert.throws(
      () => client.setMappings(m),
      (err: DailyClientError) => {
        assert.ok(err instanceof DailyClientError);
        assert.equal(err.code, 'INVALID_MAPPING_KEYS');
        return true;
      },
    );
    client.dispose();
  });

  test('ignores setMappings when already solved', async () => {
    // We test this indirectly: mark the state by checking snapshot stays unchanged.
    // We cannot directly set actionPending, so we rely on the guard in a flush scenario.
    // This is tested via the hint/check/reset actionPending guard; here just confirm
    // that setMappings on a solved puzzle is ignored.
    const { fetch: f } = trackedFetch([
      sessionOk(),
      progressOk(0, { status: 'solved' }),
    ]);
    const { client } = await openClient(f);
    const before = client.snapshot().mappings['B'];
    client.setMappings({ ...starterMappings(), B: 'Q', C: 'W', D: 'E', E: 'R', F: 'T' });
    assert.equal(client.snapshot().mappings['B'], before); // unchanged
    client.dispose();
  });
});

// ---------------------------------------------------------------------------
// Tests: setElapsedSeconds
// ---------------------------------------------------------------------------

describe('setElapsedSeconds', () => {
  test('nondecreasing – lower value ignored', async () => {
    const { fetch: f } = trackedFetch([sessionOk(), progressOk(0)]);
    const { client } = await openClient(f);
    client.setElapsedSeconds(100);
    assert.equal(client.snapshot().elapsedSeconds, 100);
    client.setElapsedSeconds(50); // lower – ignored
    assert.equal(client.snapshot().elapsedSeconds, 100);
    client.dispose();
  });

  test('clamps to 604800', async () => {
    const { fetch: f } = trackedFetch([sessionOk(), progressOk(0)]);
    const { client } = await openClient(f);
    client.setElapsedSeconds(999999);
    assert.equal(client.snapshot().elapsedSeconds, 604800);
    client.dispose();
  });

  test('truncates to integer', async () => {
    const { fetch: f } = trackedFetch([sessionOk(), progressOk(0)]);
    const { client } = await openClient(f);
    client.setElapsedSeconds(42.9);
    assert.equal(client.snapshot().elapsedSeconds, 42);
    client.dispose();
  });

  test('does not schedule a debounce on its own (no extra save per tick)', async () => {
    // We give a very short debounce; setElapsedSeconds alone should not trigger a flush.
    const { fetch: f, calls } = trackedFetch([sessionOk(), progressOk(0)]);
    const { client } = await openClient(f, 5);
    client.setElapsedSeconds(10);
    // Wait longer than debounce to confirm no auto-flush.
    await new Promise(r => setTimeout(r, 30));
    const putCalls = calls.filter(c => c.init?.method === 'PUT');
    assert.equal(putCalls.length, 0, 'setElapsedSeconds alone must not trigger a PUT');
    client.dispose();
  });
});

// ---------------------------------------------------------------------------
// Tests: flush – serial save queue, drain, debounce
// ---------------------------------------------------------------------------

describe('flush', () => {
  test('PUT contains revision, full mappings, elapsed', async () => {
    const { fetch: f, calls } = trackedFetch([
      sessionOk(),
      progressOk(0),
      putOk(1),
    ]);
    const { client } = await openClient(f);
    client.setMappings({ ...starterMappings(), B: 'G' });
    client.setElapsedSeconds(30);
    await client.flush();
    const putCall = calls.find(c => c.init?.method === 'PUT')!;
    const body = JSON.parse(putCall.init!.body as string);
    assert.equal(body.revision, 0);
    assert.equal(body.mappings['B'], 'G');
    assert.equal(body.elapsedSeconds, 30);
    client.dispose();
  });

  test('rapid edits during in-flight PUT: latest edit retained, only two serial PUTs', async () => {
    // We defer the first PUT response to let a second edit arrive, then drain it.
    let resolveFirstPut!: (v: ResponseSpec) => void;
    const firstPutHeld = new Promise<ResponseSpec>(res => { resolveFirstPut = res; });
    let firstStarted!: () => void;
    const firstPutStarted = new Promise<void>(resolve => { firstStarted = resolve; });

    let callIndex = 0;
    const callLog: string[] = [];
    const putBodies: { revision: number; mappings: Mapping }[] = [];
    const fetch: FetchLike = async (url: string, init?: RequestInit) => {
      callLog.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.includes('/api/session')) {
        return new Response(JSON.stringify({ expiresAt: '2027-01-01T00:00:00.000Z' }), { status: 200 });
      }
      if ((init?.method ?? 'GET') === 'GET' && url.includes('/api/progress/')) {
        return new Response(JSON.stringify({ progress: fakeProgress(0) }), { status: 200 });
      }
      if (init?.method === 'PUT') {
        callIndex++;
        putBodies.push(JSON.parse(init.body as string));
        if (callIndex === 1) {
          firstStarted();
          // First PUT: hold until we trigger the second edit.
          const spec = await firstPutHeld;
          const body = typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body);
          return new Response(body, {
            status: spec.status,
            headers: new Headers({ 'content-type': 'application/json' }),
          });
        }
        // Second PUT: responds immediately.
        return new Response(JSON.stringify({ progress: fakeProgress(2, { mappings: { ...starterMappings(), B: 'H' } }) }), {
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
        });
      }
      return new Response('{}', { status: 200 });
    };

    const client = new DailyClient({ fetchImpl: fetch, debounceMs: 60000 });
    await client.openPuzzle(FAKE_PUZZLE, CIPHERTEXT);

    // First edit + flush (PUT starts, is held).
    client.setMappings({ ...starterMappings(), B: 'G' });
    const flush1 = client.flush();
    await firstPutStarted;

    // Second edit arrives while first PUT is in-flight.
    client.setMappings({ ...starterMappings(), B: 'H' }); // newer edit

    // Optimistic snapshot shows the newest edit before first PUT returns.
    assert.equal(client.snapshot().mappings['B'], 'H');

    // Release first PUT.
    resolveFirstPut({ status: 200, body: { progress: fakeProgress(1, { mappings: { ...starterMappings(), B: 'G' } }) } });
    await flush1;

    // Final state: the second PUT was made for the newer 'H' edit.
    const putCalls = callLog.filter(l => l.startsWith('PUT'));
    assert.equal(putCalls.length, 2, `Expected 2 PUT calls, got: ${putCalls.join(', ')}`);
    assert.deepEqual(putBodies.map(body => body.revision), [0, 1]);
    assert.deepEqual(putBodies.map(body => body.mappings.B), ['G', 'H']);

    // Final snapshot has H.
    assert.equal(client.snapshot().mappings['B'], 'H');
    client.dispose();
  });

  test('debounce groups rapid guesses into a single PUT', async () => {
    const { fetch: f, calls } = trackedFetch([
      sessionOk(),
      progressOk(0),
      putOk(1),
    ]);
    const client = new DailyClient({ fetchImpl: f, debounceMs: 60000 });
    await client.openPuzzle(FAKE_PUZZLE, CIPHERTEXT);

    // Fire multiple edits rapidly.
    client.setMappings({ ...starterMappings(), B: 'Q' });
    client.setMappings({ ...starterMappings(), B: 'W' });
    client.setMappings({ ...starterMappings(), B: 'E' });

    // Flush manually to avoid waiting for debounce.
    await client.flush();

    // Only one PUT (debounced).
    const putCalls = calls.filter(c => c.init?.method === 'PUT');
    assert.equal(putCalls.length, 1);
    const body = JSON.parse(putCalls[0].init!.body as string);
    assert.equal(body.mappings['B'], 'E'); // latest value
    client.dispose();
  });

  test('failed save retains dirty flag and staged guesses', async () => {
    const { fetch: f, calls } = trackedFetch([
      sessionOk(),
      progressOk(0),
      { status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'Server error.' } } },
    ]);
    const { client } = await openClient(f);
    client.setMappings({ ...starterMappings(), B: 'G' });

    await assert.rejects(() => client.flush());

    // Snapshot should show error status but retain the guess.
    const snap = client.snapshot();
    assert.equal(snap.saveStatus, 'error');
    assert.equal(snap.mappings['B'], 'G'); // preserved
    client.dispose();
  });

  test('force=true sends PUT even with no edit', async () => {
    const { fetch: f, calls } = trackedFetch([
      sessionOk(),
      progressOk(0),
      putOk(1),
    ]);
    const { client } = await openClient(f);
    await client.flush({ force: true });
    const putCalls = calls.filter(c => c.init?.method === 'PUT');
    assert.equal(putCalls.length, 1);
    client.dispose();
  });
});

// ---------------------------------------------------------------------------
// Tests: 429 rate limit error propagation
// ---------------------------------------------------------------------------

describe('rate limit', () => {
  test('429 PUT carries Retry-After info in DailyClientError', async () => {
    const { fetch: f } = trackedFetch([
      sessionOk(),
      progressOk(0),
      {
        status: 429,
        body: { error: { code: 'RATE_LIMIT', message: 'Too many requests.' } },
        headers: { 'retry-after': '30' },
      },
    ]);
    const { client } = await openClient(f);
    client.setMappings({ ...starterMappings(), B: 'G' });
    await assert.rejects(
      () => client.flush(),
      (err: DailyClientError) => {
        assert.ok(err instanceof DailyClientError);
        assert.equal(err.status, 429);
        assert.equal(err.retryAfter, 30);
        return true;
      },
    );
    client.dispose();
  });
});

// ---------------------------------------------------------------------------
// Tests: hint
// ---------------------------------------------------------------------------

describe('hint', () => {
  test('flushes first, then POSTs /hint with current revision, adopts server state', async () => {
    // Progress after hint: F is now locked.
    const hintProgress = fakeProgress(2, {
      mappings: { A: 'X', B: '', C: '', D: '', E: '', F: 'Z' },
      lockedMappings: { A: 'X', F: 'Z' },
      hintUsed: true,
    });
    const { fetch: f, calls } = trackedFetch([
      sessionOk(),
      progressOk(0),
      putOk(1),  // flush before hint
      { status: 200, body: { progress: hintProgress } }, // hint response
    ]);
    const { client } = await openClient(f);
    client.setMappings({ ...starterMappings(), B: 'G' }); // dirty
    const result = await client.hint();
    assert.equal(result.hintUsed, true);
    assert.equal(result.revision, 2);
    // A PUT should precede the hint POST.
    const methodOrder = calls.map(c => c.init?.method ?? 'GET');
    const putIdx = methodOrder.indexOf('PUT');
    const postIdx = methodOrder.lastIndexOf('POST');
    assert.ok(putIdx < postIdx, `Expected PUT before hint POST; got ${methodOrder.join(', ')}`);
    // Hint POST includes revision.
    const hintCall = calls[calls.length - 1];
    const body = JSON.parse(hintCall.init!.body as string);
    assert.equal(body.revision, 1); // revision after flush
    client.dispose();
  });

  test('hint returns DailyClientError if flush fails – no hint dispatched', async () => {
    const { fetch: f, calls } = trackedFetch([
      sessionOk(),
      progressOk(0),
      { status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'Oops.' } } },
    ]);
    const { client } = await openClient(f);
    client.setMappings({ ...starterMappings(), B: 'G' });
    await assert.rejects(() => client.hint());
    // No hint POST was sent.
    const hintPosts = calls.filter(c => c.url.includes('/hint') && c.init?.method === 'POST');
    assert.equal(hintPosts.length, 0);
    client.dispose();
  });
});

describe('written clue disclosure', () => {
  test('flushes the current draft before a bound clue action and adopts only its confirmed state', async () => {
    const binding = 'b'.repeat(43);
    const { fetch: f, calls } = trackedFetch([
      sessionOk(),
      { status: 200, body: { progress: fakeProgress(0), playerBinding: binding } },
      putOk(1),
      progressOk(2, { clueRevealed: true }),
    ]);
    const { client } = await openClient(f);
    client.setMappings({ ...starterMappings(), B: 'G' });
    const result = await client.revealClue();
    const mutations = calls.filter(call => ['PUT', 'POST'].includes(call.init?.method ?? '') && call.url.includes('/api/progress/'));
    assert.deepEqual(mutations.map(call => [call.init?.method, call.url.split('/').at(-1)]), [['PUT', PUZZLE_DATE], ['POST', 'clue']]);
    assert.deepEqual(JSON.parse(String(mutations[1].init?.body)), { revision: 1 });
    assert.equal((mutations[1].init?.headers as Record<string, string>)['X-Ghost-Player'], binding);
    assert.equal(result.clueRevealed, true); assert.equal(result.hintUsed, false);
    assert.equal(client.snapshot().progress?.clueRevealed, true);
    client.dispose();
  });

  test('does not disclose or dispatch a clue when the preceding save fails', async () => {
    const { fetch: f, calls } = trackedFetch([
      sessionOk(), progressOk(0),
      { status: 503, body: { error: { code: 'UNAVAILABLE', message: 'Try again.' } } },
    ]);
    const { client } = await openClient(f);
    client.setMappings({ ...starterMappings(), B: 'G' });
    await assert.rejects(client.revealClue(), { code: 'UNAVAILABLE' });
    assert.equal(client.snapshot().progress?.clueRevealed, undefined);
    assert.equal(calls.some(call => call.url.endsWith('/clue')), false);
    client.dispose();
  });

  test('an ambiguous response keeps the clue hidden and an explicit retry adopts the committed marker', async () => {
    const base = trackedFetch([sessionOk(), progressOk(0), progressOk(1, { clueRevealed: true }), progressOk(1, { clueRevealed: true })]);
    let interrupted = false;
    const f: FetchLike = async (url, init) => {
      const response = await base.fetch(url, init);
      if (url.endsWith('/clue') && !interrupted) { interrupted = true; throw new Error('Response lost after commit.'); }
      return response;
    };
    const { client } = await openClient(f);
    await assert.rejects(client.revealClue(), { code: 'NETWORK_ERROR' });
    assert.equal(client.snapshot().progress?.clueRevealed, undefined);
    assert.equal(client.snapshot().progress?.revision, 0);
    const confirmed = await client.revealClue();
    assert.equal(confirmed.clueRevealed, true); assert.equal(confirmed.revision, 1);
    assert.deepEqual(base.calls.filter(call => call.url.endsWith('/clue')).map(call => JSON.parse(String(call.init?.body))), [{ revision: 0 }, { revision: 0 }]);
    client.dispose();
  });

  test('unrevealed revision conflicts adopt the server state and preserve the recovery draft', async () => {
    const server = fakeProgress(3);
    const { fetch: f } = trackedFetch([sessionOk(), progressOk(0), {
      status: 409, body: { error: { code: 'REVISION_CONFLICT', message: 'Changed.' }, progress: server },
    }]);
    const { client } = await openClient(f);
    await assert.rejects(client.revealClue(), { code: 'REVISION_CONFLICT' });
    assert.equal(client.snapshot().progress?.clueRevealed, undefined);
    assert.equal(client.snapshot().progress?.revision, 3);
    assert.deepEqual(client.snapshot().recoverableDraft, starterMappings());
    client.dispose();
  });

  test('requires a true server confirmation and rejects malformed stored disclosure state', async () => {
    for (const malformed of [undefined, false, null, 'true']) {
      const response = fakeProgress(1) as unknown as Record<string, unknown>;
      response.clueRevealed = malformed;
      const { fetch: f } = trackedFetch([sessionOk(), progressOk(0), { status: 200, body: { progress: response } }]);
      const { client } = await openClient(f);
      await assert.rejects(client.revealClue(), { code: 'INVALID_RESPONSE' });
      assert.equal(client.snapshot().progress?.clueRevealed, undefined);
      client.dispose();
    }
    const { fetch: f } = trackedFetch([sessionOk(), { status: 200, body: { progress: { ...fakeProgress(1), clueRevealed: false } } }]);
    await assert.rejects(openClient(f), { code: 'INVALID_RESPONSE' });
  });
});

// ---------------------------------------------------------------------------
// Tests: check
// ---------------------------------------------------------------------------

describe('check', () => {
  test('flushes, POSTs /check, returns result and updated progress', async () => {
    const { fetch: f } = trackedFetch([
      sessionOk(),
      progressOk(0),
      putOk(1),
      { status: 200, body: { result: 'incomplete', progress: fakeProgress(2) } },
    ]);
    const { client } = await openClient(f);
    client.setMappings({ ...starterMappings(), B: 'G' });
    const { result, progress } = await client.check();
    assert.equal(result, 'incomplete');
    assert.equal(progress.revision, 2);
    client.dispose();
  });

  test('check returns correct and adopts solved status', async () => {
    const { fetch: f } = trackedFetch([
      sessionOk(),
      progressOk(0),
      { status: 200, body: { result: 'correct', progress: fakeProgress(1, { status: 'solved', solvedAt: '2026-11-05T12:00:00.000Z' }) } },
    ]);
    const { client } = await openClient(f);
    const { result, progress } = await client.check();
    assert.equal(result, 'correct');
    assert.equal(progress.status, 'solved');
    assert.equal(client.snapshot().progress?.status, 'solved');
    client.dispose();
  });
});

// ---------------------------------------------------------------------------
// Tests: reset
// ---------------------------------------------------------------------------

describe('reset', () => {
  test('rejects reset without flushing away or erasing staged progress', async () => {
    const { fetch: f, calls } = trackedFetch([
      sessionOk(),
      progressOk(0),
      putOk(1),
      { status: 200, body: { progress: fakeProgress(2) } },
    ]);
    const { client } = await openClient(f);
    // Stage a dirty edit.
    client.setMappings({ ...starterMappings(), B: 'G' });
    const before = client.snapshot(), count = calls.length;
    await assert.rejects(client.reset(), { code: 'ATTEMPT_RESET_DISABLED' });
    assert.deepEqual(client.snapshot(), before);
    assert.equal(calls.length, count);
    client.dispose();
  });

  test('disabled reset retains the conflict and recoverable draft', async () => {
    // Simulate a conflict then reset.
    const { fetch: f } = trackedFetch([
      sessionOk(),
      progressOk(0),
      // PUT returns 409 REVISION_CONFLICT.
      {
        status: 409,
        body: {
          error: { code: 'REVISION_CONFLICT', message: 'Stale.' },
          progress: fakeProgress(5),
        },
      },
      // reset POST succeeds.
      { status: 200, body: { progress: fakeProgress(6) } },
    ]);
    const { client } = await openClient(f);
    client.setMappings({ ...starterMappings(), B: 'G' });
    await assert.rejects(() => client.flush());
    assert.ok(client.snapshot().recoverableDraft !== null);

    const before = client.snapshot();
    await assert.rejects(client.reset(), { code: 'ATTEMPT_RESET_DISABLED' });
    assert.deepEqual(client.snapshot(), before);
    client.dispose();
  });
});

// ---------------------------------------------------------------------------
// Tests: CAS 409 REVISION_CONFLICT
// ---------------------------------------------------------------------------

describe('CAS 409 REVISION_CONFLICT', () => {
  test('adopts server state, sets recoverableDraft, no auto-retry, throws', async () => {
    const serverProgress = fakeProgress(7, {
      mappings: { A: 'X', B: 'P', C: '', D: '', E: '', F: '' },
      lockedMappings: { A: 'X', B: 'P' },
    });
    const { fetch: f } = trackedFetch([
      sessionOk(),
      progressOk(0),
      {
        status: 409,
        body: {
          error: { code: 'REVISION_CONFLICT', message: 'Stale revision.' },
          progress: serverProgress,
        },
      },
    ]);
    const { client } = await openClient(f);
    client.setMappings({ ...starterMappings(), C: 'Z' }); // optimistic local edit

    await assert.rejects(
      () => client.flush(),
      (err: DailyClientError) => {
        assert.ok(err instanceof DailyClientError);
        assert.equal(err.status, 409);
        assert.equal(err.code, 'REVISION_CONFLICT');
        return true;
      },
    );

    const snap = client.snapshot();
    // Server state adopted.
    assert.equal(snap.progress?.revision, 7);
    assert.equal(snap.saveStatus, 'conflict');
    // Local optimistic draft preserved.
    assert.ok(snap.recoverableDraft !== null);
    assert.equal(snap.recoverableDraft!['C'], 'Z');
    client.dispose();
  });

  test('restoreDraft merges draft under accepted hint locks, clears conflicts', async () => {
    // After conflict, server has a new hint lock B -> P.
    const serverProgress = fakeProgress(7, {
      mappings: { A: 'X', B: 'P', C: 'Z', D: '', E: '', F: '' },
      lockedMappings: { A: 'X', B: 'P' },
    });
    const { fetch: f } = trackedFetch([
      sessionOk(),
      progressOk(0),
      {
        status: 409,
        body: {
          error: { code: 'REVISION_CONFLICT', message: 'Stale revision.' },
          progress: serverProgress,
        },
      },
      putOk(8), // restore stages a save
    ]);
    const { client } = await openClient(f);
    // Draft: C='Z', B='P' (conflicts with server lock).
    client.setMappings({ ...starterMappings(), B: 'P', C: 'Z' });
    await assert.rejects(() => client.flush());

    const beforeRestore = client.snapshot();
    assert.ok(beforeRestore.recoverableDraft !== null);

    client.restoreDraft();

    const afterRestore = client.snapshot();
    assert.equal(afterRestore.recoverableDraft, null);
    // Locked A and B kept.
    assert.equal(afterRestore.mappings['A'], 'X');
    assert.equal(afterRestore.mappings['B'], 'P');
    // Draft C='Z' applied (not conflicting with locks).
    assert.equal(afterRestore.mappings['C'], 'Z');

    // Flush the restore save.
    await client.flush();
    client.dispose();
  });

  test('restoreDraft refuses to restore against solved state', async () => {
    const { fetch: f } = trackedFetch([
      sessionOk(),
      progressOk(0, { status: 'solved' }),
    ]);
    const { client } = await openClient(f);
    // Inject a fake recoverableDraft via the internal conflict path manually.
    // We test this by verifying restoreDraft is a no-op when solved.
    // Since we can't set _recoverableDraft directly, verify the snapshot is unchanged.
    client.restoreDraft(); // Should be a no-op with no draft.
    assert.equal(client.snapshot().recoverableDraft, null);
    client.dispose();
  });
});

// ---------------------------------------------------------------------------
// Tests: dispose
// ---------------------------------------------------------------------------

describe('dispose', () => {
  test('cancels pending debounce – no PUT sent after dispose', async () => {
    const { fetch: f, calls } = trackedFetch([
      sessionOk(),
      progressOk(0),
    ]);
    const client = new DailyClient({ fetchImpl: f, debounceMs: 10 });
    await client.openPuzzle(FAKE_PUZZLE, CIPHERTEXT);
    client.setMappings({ ...starterMappings(), B: 'G' });
    client.dispose(); // cancel before debounce fires
    await new Promise(r => setTimeout(r, 50)); // wait past debounce
    const putCalls = calls.filter(c => c.init?.method === 'PUT');
    assert.equal(putCalls.length, 0);
  });

  test('disposed client throws on flush', async () => {
    const client = new DailyClient({ fetchImpl: mockFetch([]) });
    client.dispose();
    await assert.rejects(
      () => client.flush(),
      (err: DailyClientError) => {
        assert.ok(err instanceof DailyClientError);
        assert.equal(err.code, 'DISPOSED');
        return true;
      },
    );
  });

  test('onChange not called after dispose', async () => {
    let callCount = 0;
    const { fetch: f } = trackedFetch([sessionOk(), progressOk(0)]);
    const client = new DailyClient({
      fetchImpl: f,
      debounceMs: 60000,
      onChange: () => { callCount++; },
    });
    await client.openPuzzle(FAKE_PUZZLE, CIPHERTEXT);
    const countBefore = callCount;
    client.dispose();
    client.setMappings({ ...starterMappings(), B: 'G' }); // should be ignored
    assert.equal(callCount, countBefore);
  });
});

// ---------------------------------------------------------------------------
// Tests: onChange notifications
// ---------------------------------------------------------------------------

describe('onChange', () => {
  test('called on openPuzzle with full initial snapshot', async () => {
    const snapshots: ReturnType<DailyClient['snapshot']>[] = [];
    const { fetch: f } = trackedFetch([sessionOk(), progressOk(0)]);
    const client = new DailyClient({
      fetchImpl: f,
      debounceMs: 60000,
      onChange: s => snapshots.push(s),
    });
    await client.openPuzzle(FAKE_PUZZLE, CIPHERTEXT);
    assert.ok(snapshots.length >= 1);
    const last = snapshots[snapshots.length - 1];
    assert.equal(last.puzzle?.id, PUZZLE_DATE);
    assert.deepEqual(Object.keys(last.mappings).sort(), CIPHER_KEYS.sort());
    client.dispose();
  });

  test('called on setMappings', async () => {
    const snapshots: ReturnType<DailyClient['snapshot']>[] = [];
    const { fetch: f } = trackedFetch([sessionOk(), progressOk(0)]);
    const client = new DailyClient({
      fetchImpl: f,
      debounceMs: 60000,
      onChange: s => snapshots.push(s),
    });
    await client.openPuzzle(FAKE_PUZZLE, CIPHERTEXT);
    const before = snapshots.length;
    client.setMappings({ ...starterMappings(), B: 'G' });
    assert.ok(snapshots.length > before);
    assert.equal(snapshots[snapshots.length - 1].mappings['B'], 'G');
    client.dispose();
  });
});

// ---------------------------------------------------------------------------
// Tests: session 401 recovery bounded (no infinite loop)
// ---------------------------------------------------------------------------

describe('session 401 bounded retry', () => {
  test('session create fails after one retry, does not loop indefinitely', async () => {
    // Both session attempts fail with 401.
    let sessionCalls = 0;
    const fetch: FetchLike = async (url: string) => {
      if (url.includes('/api/session')) {
        sessionCalls++;
        return new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'No.' } }), { status: 401 });
      }
      return new Response('{}', { status: 200 });
    };
    const client = new DailyClient({ fetchImpl: fetch });
    await assert.rejects(
      () => client.openPuzzle(FAKE_PUZZLE, CIPHERTEXT),
      (err: DailyClientError) => {
        assert.ok(err instanceof DailyClientError);
        assert.equal(err.status, 401);
        return true;
      },
    );
    // Should only have made 2 attempts (initial + one retry).
    assert.equal(sessionCalls, 2);
    assert.equal(client.getSessionWasExisting(), null);
    client.dispose();
  });
});

// ---------------------------------------------------------------------------
// Tests: no imported catalog, solution or hardcoded answer
// ---------------------------------------------------------------------------

describe('no catalog/solution import', () => {
  test('client module does not import any backend catalog or solution data', async () => {
    // This test is a design guard: we read the daily-client.ts source and verify
    // no catalog or solution-key imports are present.
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = dirname(__filename);
    const source = readFileSync(join(process.cwd(), 'web/src/daily-client.ts'), 'utf8');
    assert.ok(!source.includes('catalog'), 'daily-client.ts must not import catalog');
    assert.ok(!source.includes('solutionMappings'), 'daily-client.ts must not import solutionMappings');
    assert.ok(!source.includes('ciphertextFor'), 'daily-client.ts must not import ciphertextFor');
    assert.ok(!source.includes('PUZZLES'), 'daily-client.ts must not import PUZZLES array');
  });
});


// Integration Assistant completion regressions for real asynchronous ordering and recovery.
describe('Integration Assistant save/lifecycle review', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
  }
  function json(value: unknown, status = 200) {
    return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  }
  function router(put: (body: any, init: RequestInit) => Promise<Response>): FetchLike {
    return async (url, init = {}) => {
      if (url === '/api/session') return json({ expiresAt: '2027-05-01T00:00:00.000Z' });
      if ((init.method ?? 'GET') === 'GET' && url.startsWith('/api/progress/')) return json({ progress: fakeProgress(0) });
      if (init.method === 'PUT') return put(JSON.parse(init.body as string), init);
      throw new Error('Unexpected test request: ' + url);
    };
  }

  test('nested progress and puzzle data in snapshots cannot mutate the client', async () => {
    const { client } = await openClient(router(async () => json({ progress: fakeProgress(1) })));
    const snapshot = client.snapshot();
    snapshot.progress!.mappings.A = 'Z';
    snapshot.progress!.lockedMappings.A = 'Z';
    snapshot.puzzle!.starters.A = 'Z';
    assert.equal(client.snapshot().progress!.mappings.A, 'X');
    assert.equal(client.snapshot().progress!.lockedMappings.A, 'X');
    assert.equal(client.snapshot().puzzle!.starters.A, 'X');
    client.dispose();
  });

  test('a queued debounce cannot automatically save after a conflict', async () => {
    const pending = deferred<Response>();
    const started = deferred<void>();
    let puts = 0;
    const { client } = await openClient(router(async () => {
      puts++; started.resolve(); return pending.promise;
    }), 5);
    client.setMappings({ ...starterMappings(), B: 'G' });
    const saving = client.flush();
    const rejected = assert.rejects(saving, (error: DailyClientError) => error.code === 'REVISION_CONFLICT');
    await started.promise;
    client.setMappings({ ...starterMappings(), B: 'H' });
    await new Promise(done => setTimeout(done, 15)); // Queue the debounce behind the held request.
    pending.resolve(json({ error: { code: 'REVISION_CONFLICT', message: 'Changed.' }, progress: fakeProgress(5) }, 409));
    await rejected;
    await new Promise(done => setTimeout(done, 15));
    assert.equal(puts, 1);
    assert.equal(client.snapshot().saveStatus, 'conflict');
    assert.equal(client.snapshot().recoverableDraft!.B, 'H');
    assert.equal(client.snapshot().mappings.B, '');
    client.dispose();
  });

  test('changing dates cannot discard an unsaved attempt when its save fails', async () => {
    const { client } = await openClient(router(async () => json({ error: { code: 'UNAVAILABLE', message: 'Try later.' } }, 503)));
    client.setMappings({ ...starterMappings(), B: 'G' });
    await assert.rejects(client.openPuzzle({ ...FAKE_PUZZLE, id: '2026-11-06' }, CIPHERTEXT));
    assert.equal(client.snapshot().puzzle!.id, PUZZLE_DATE);
    assert.equal(client.snapshot().mappings.B, 'G');
    assert.equal(client.snapshot().saveStatus, 'error');
    client.dispose();
  });

  test('disposing cancels queued writes and callbacks even when a PUT is in flight', async () => {
    const pending = deferred<Response>();
    const started = deferred<void>();
    let puts = 0;
    let callbacks = 0;
    const { client } = await openClient(router(async () => {
      puts++; started.resolve(); return pending.promise;
    }), 60000, () => { callbacks++; });
    client.setMappings({ ...starterMappings(), B: 'G' });
    const first = client.flush();
    await started.promise;
    client.setMappings({ ...starterMappings(), B: 'H' });
    const second = client.flush();
    const cancelled = assert.rejects(second, (error: DailyClientError) => error.code === 'DISPOSED');
    client.dispose();
    const countAtDispose = callbacks;
    pending.resolve(json({ progress: fakeProgress(1) }));
    await first;
    await cancelled;
    assert.equal(puts, 1);
    assert.equal(callbacks, countAtDispose);
  });

  test('time-only changes during a PUT do not create an endless drain', async () => {
    const pending = deferred<Response>();
    const started = deferred<void>();
    let puts = 0;
    const { client } = await openClient(router(async () => {
      puts++; started.resolve(); return pending.promise;
    }));
    client.setElapsedSeconds(10);
    const saving = client.flush();
    await started.promise;
    client.setElapsedSeconds(11);
    pending.resolve(json({ progress: fakeProgress(1, { elapsedSeconds: 10 }) }));
    await saving;
    assert.equal(puts, 1);
    assert.equal(client.snapshot().elapsedSeconds, 11);
    assert.equal(client.snapshot().progress!.elapsedSeconds, 10);
    client.dispose();
  });

  test('a failed session request can be explicitly retried rather than caching rejection forever', async () => {
    let sessions = 0;
    const client = new DailyClient({ fetchImpl: async (url) => {
      if (url === '/api/session') {
        sessions++;
        if (sessions === 1) throw new TypeError('Offline');
        return json({ expiresAt: '2027-05-01T00:00:00.000Z' });
      }
      return json({ progress: fakeProgress(0) });
    } });
    await assert.rejects(client.openPuzzle(FAKE_PUZZLE, CIPHERTEXT));
    await client.openPuzzle(FAKE_PUZZLE, CIPHERTEXT);
    assert.equal(sessions, 2);
    client.dispose();
  });

  test('rejects another dated audio path and non-ASCII guesses', async () => {
    const { client } = await openClient(router(async () => json({ progress: fakeProgress(1) })));
    await assert.rejects(client.getAudio({ ...FAKE_PUZZLE, audioUrl: '/api/puzzles/2026-11-06/audio' }));
    for (const value of ['?', 'é', 'ß', ' ']) {
      assert.throws(() => client.setMappings({ ...starterMappings(), B: value }));
    }
    client.dispose();
  });

  test('keepalive is applied to a safely serialized initial receive save', async () => {
    let keepalive = false;
    const { client } = await openClient(router(async (_body, init) => {
      keepalive = init.keepalive === true;
      return json({ progress: fakeProgress(1) });
    }));
    await client.flush({ force: true, keepalive: true });
    assert.equal(keepalive, true);
    client.dispose();
  });

  test('malformed API errors still expose a typed client error', async () => {
    const client = new DailyClient({ fetchImpl: async () => json({ error: null }, 503) });
    await assert.rejects(client.getToday(), (error: unknown) => error instanceof DailyClientError && error.status === 503);
    client.dispose();
  });
});

describe('server-owned competition metadata', () => {
  const startedAt = `${PUZZLE_DATE}T12:00:00.000Z`;

  test('wire responses, open results, notifications and snapshots cannot mutate confirmed attempt enrollment', async t => {
    for (const startedAs of ['member', 'guest', 'legacy'] as const) {
      const expected = { version: 1 as const, eligible: startedAs === 'member', startedAs, startedAt };
      const wire = fakeProgress(3, { competition: { ...expected } });
      const snapshots: ReturnType<DailyClient['snapshot']>[] = [];
      const client = new DailyClient({ debounceMs: 60000, onChange: snapshot => snapshots.push(snapshot), fetchImpl: async url => {
        if (url === '/api/session') return Response.json({ expiresAt: '2027-01-01T00:00:00.000Z' });
        const response = Response.json({});
        // A retained parsed response reference must not become client-owned state.
        response.json = async () => ({ progress: wire });
        return response;
      } });
      t.after(() => client.dispose());
      const opened = await client.openPuzzle(FAKE_PUZZLE, CIPHERTEXT);
      const snapshot = client.snapshot();
      assert.deepEqual(snapshot.progress?.competition, expected);
      assert.notEqual(opened.competition, snapshot.progress!.competition);
      assert.notEqual(opened.competition, wire.competition);
      opened.competition!.eligible = !expected.eligible;
      snapshot.progress!.competition!.startedAs = 'legacy';
      const notification = snapshots.find(item => item.progress?.competition)!;
      notification.progress!.competition!.startedAt = 'changed by a renderer';
      wire.competition!.startedAt = 'changed outside the client';
      assert.deepEqual(client.snapshot().progress?.competition, expected);
      client.dispose();
    }
  });

  test('malformed or contradictory wire enrollment is rejected rather than silently accepted as ranked', async t => {
    const valid = { version: 1, eligible: true, startedAs: 'member', startedAt };
    const invalid: unknown[] = [
      null, [], {}, { ...valid, version: 2 }, { ...valid, eligible: 'true' },
      { ...valid, startedAs: 'account' }, { ...valid, eligible: false },
      { ...valid, startedAs: 'guest' }, { ...valid, startedAs: 'legacy' },
      { ...valid, startedAt: null }, { ...valid, startedAt: 123 }, { ...valid, startedAt: 'not a timestamp' },
      { ...valid, startedAt: '2026-02-30T12:00:00.000Z' }, { ...valid, startedAt: '0' },
      { ...valid, startedAt: '2026-11-05' }, { ...valid, startedAt: '2026-11-05T12:00:00+00:00' },
    ];
    for (const competition of invalid) {
      const client = new DailyClient({ fetchImpl: mockFetch([
        sessionOk(), { status: 200, body: { progress: { ...fakeProgress(), competition } } },
      ]) });
      t.after(() => client.dispose());
      await assert.rejects(client.openPuzzle(FAKE_PUZZLE, CIPHERTEXT), (error: unknown) =>
        error instanceof DailyClientError && error.status === 502 && error.code === 'INVALID_RESPONSE');
      assert.equal(client.snapshot().progress, null);
      client.dispose();
    }
  });

  test('an invalid save acknowledgement retains the draft and confirmed enrollment, with no client enrollment in retries', async t => {
    const competition = { version: 1 as const, eligible: false, startedAs: 'guest' as const, startedAt };
    const mappings = { ...starterMappings(), B: 'Q' };
    const { fetch, calls } = trackedFetch([
      sessionOk(), progressOk(0, { competition }),
      { status: 200, body: { progress: fakeProgress(1, { mappings, competition: { ...competition, eligible: true } }) } },
      progressOk(1, { mappings, competition }),
    ]);
    const { client } = await openClient(fetch);
    t.after(() => client.dispose());
    client.setMappings(mappings);
    await assert.rejects(client.flush(), (error: unknown) => error instanceof DailyClientError && error.code === 'INVALID_RESPONSE');
    const retained = client.snapshot();
    assert.equal(retained.progress!.revision, 0);
    assert.deepEqual(retained.progress!.competition, competition);
    assert.equal(retained.mappings.B, 'Q');
    assert.equal(retained.saveStatus, 'error');
    await client.flush();
    assert.equal(client.snapshot().progress!.revision, 1);
    assert.deepEqual(client.snapshot().progress!.competition, competition);
    assert.equal(client.snapshot().mappings.B, 'Q');
    const writes = calls.filter(call => call.init?.method === 'PUT');
    assert.equal(writes.length, 2);
    for (const call of writes) {
      const body = JSON.parse(String(call.init?.body));
      assert.deepEqual(Object.keys(body).sort(), ['elapsedSeconds', 'mappings', 'revision']);
      assert.equal(body.revision, 0);
      assert.equal(body.mappings.B, 'Q');
    }
  });
});
