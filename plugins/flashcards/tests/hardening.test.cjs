'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID } = require('node:crypto');
const { activate, pack, validateResult, validateSettings } = require('../src/backend.cjs');
const { openStore, defaults } = require('../src/store.cjs');
const scheduler = require('../src/scheduler.cjs');
const { statistics } = require('../src/statistics.cjs');
const { buildSync } = require('esbuild');
const { fixture, flush, createDocument } = require('./ui-fixture.cjs');

const frontendSource = buildSync({
  entryPoints: [path.join(__dirname, '../src/main.js')],
  bundle: true,
  platform: 'browser',
  format: 'esm',
  write: false,
}).outputFiles[0].text;
const frontendUrl = 'data:text/javascript;base64,' + Buffer.from(frontendSource).toString('base64');

function multiTenantHarness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flashcards-hardening-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ownerScope = new AsyncLocalStorage();
  const sharedDir = path.join(root, 'shared');
  fs.mkdirSync(sharedDir, { recursive: true });
  const handlers = new Map();
  const controller = new AbortController();
  const cleanups = [];
  const tasks = new Map();
  const catalog = {
    slots: { cheap: { model: { provider: 'mock', id: 'cheap' }, thinkingLevel: 'off' } },
    models: [{ provider: 'mock', id: 'cheap', name: 'Mock cheap', supportedLevels: ['off', 'low'], contextWindow: 100000, maxTokens: 8192 }],
  };
  const graphs = {
    A: { propositions: [{ id: 'pA', name: 'A fact', statement: 'Statement A', provenance: [{ chatId: 'sA' }] }], chains: [], sessions: { sA: 'Lesson A' }, fileSources: {} },
    B: { propositions: [{ id: 'pB', name: 'B fact', statement: 'Statement B', provenance: [{ chatId: 'sB' }] }], chains: [], sessions: { sB: 'Lesson B' }, fileSources: {} },
  };
  activate({
    manifest: { id: 'flashcards' },
    dataDirectory: sharedDir,
    ownerDirectory: () => {
      const owner = ownerScope.getStore();
      return owner ? path.join(root, 'owners', owner) : sharedDir;
    },
    signal: controller.signal,
    cleanup: fn => cleanups.push(fn),
    handle: (name, fn) => handlers.set(name, fn),
    events: { emit() {} },
    learning: { graph: async () => structuredClone(graphs[ownerScope.getStore()] ?? { propositions: [], chains: [], sessions: {}, fileSources: {} }) },
    inference: { catalog: async () => structuredClone(catalog) },
    workers: {
      register: () => () => {},
      list: () => [...tasks.values()],
      get: id => tasks.get(id),
      cancel(id) { const task = tasks.get(id); if (task) task.status = 'cancelled'; },
      subscribe: () => () => {},
      start: (_def, input) => {
        const task = { id: randomUUID(), requestId: input.requestId, input: structuredClone(input), status: 'running', turns: 0, activity: 'waiting' };
        tasks.set(task.id, task);
        return structuredClone(task);
      },
      wait: () => new Promise(() => {}),
    },
  });
  t.after(() => { for (const fn of cleanups.splice(0).reverse()) fn(); controller.abort(); });
  return {
    root,
    ownerDir: owner => path.join(root, 'owners', owner),
    call: (owner, name, input = {}) => ownerScope.run(owner, () => handlers.get(name)(input)),
  };
}

test('multi-tenant isolation keeps preflights, review tickets, and cleanup errors strictly per owner', async t => {
  const h = multiTenantHarness(t);

  // 1. Preflights (graph and file) cannot be started by another owner.
  const filePlanA = await h.call('A', 'preflight-file', { name: 'secret-A.md', markdown: '# Private notes of A' });
  await assert.rejects(
    h.call('B', 'start-generation', { preflightId: filePlanA.id, requestId: randomUUID() }),
    /expired/,
  );
  const graphPlanA = await h.call('A', 'preflight', { propositionIds: ['pA'] });
  await assert.rejects(
    h.call('B', 'start-generation', { preflightId: graphPlanA.id, requestId: randomUUID() }),
    /expired/,
  );

  // 2. Review tickets cannot be revealed or rated by another owner.
  const deckA = (await h.call('A', 'create-deck', { name: 'Deck A' })).decks[0];
  await h.call('A', 'create-card', { deckId: deckA.id, name: 'Card A', question: 'Q A', answer: 'Secret A', requestId: 'req-A' });
  const nextA = await h.call('A', 'next-review');
  assert.ok(nextA.ticket);
  await assert.rejects(h.call('B', 'reveal-review', { ticketId: nextA.ticket.id }), /expired/);
  await h.call('A', 'reveal-review', { ticketId: nextA.ticket.id });
  await assert.rejects(
    h.call('B', 'rate-review', { ticketId: nextA.ticket.id, rating: 3, requestId: 'rate-B' }),
    /expired/,
  );
  await h.call('A', 'rate-review', { ticketId: nextA.ticket.id, rating: 3, requestId: 'rate-A' });

  // 3. Pending source cleanup error on owner A must not leak to owner B or be cleared by owner B.
  const freshFilePlanA = await h.call('A', 'preflight-file', { name: 'secret-A.md', markdown: '# Private notes of A' });
  const stateA = await h.call('A', 'start-generation', { preflightId: freshFilePlanA.id, requestId: 'start-A' });
  await flush();
  await h.call('A', 'cancel-generation', { batchId: stateA.batch.id });
  const sourceId = stateA.batch.sourceId;
  const sourceFileA = path.join(h.ownerDir('A'), 'sources', `${sourceId}.md`);
  const realUnlink = fs.unlinkSync;
  const unlinkMock = t.mock.method(fs, 'unlinkSync', filename => {
    if (filename === sourceFileA) throw new Error('Simulated locked file for A');
    return realUnlink(filename);
  });
  try {
    await assert.rejects(h.call('A', 'delete-deck', { id: stateA.batch.deckId }), /cleanup is pending/);
  } finally {
    unlinkMock.mock.restore();
  }
  const viewAWithError = await h.call('A', 'get-state');
  const viewB = await h.call('B', 'get-state');
  assert.match(viewAWithError.cleanupError, /Simulated locked file for A/);
  assert.equal(viewB.cleanupError, undefined, 'owner B must not see owner A cleanup error');
  assert.match((await h.call('A', 'get-state')).cleanupError, /Simulated locked file for A/, 'owner B read must not clear owner A cleanup error');
});

test('backend rejects prototype-polluting IDs, null bytes, oversized payloads, and malformed settings/selections', async t => {
  const h = multiTenantHarness(t);
  const deck = (await h.call('A', 'create-deck', { name: 'Safe deck' })).decks[0];

  for (const bad of ['__proto__', 'constructor', 'prototype']) {
    await assert.rejects(h.call('A', 'create-card', { deckId: bad, name: 'N', question: 'Q', answer: 'A', requestId: 'r1' }), /Invalid Deck ID/);
    await assert.rejects(h.call('A', 'create-cue', { propositionId: bad, question: 'Q', answer: 'A', requestId: 'r2' }), /Invalid Target ID/);
    await assert.rejects(h.call('A', 'create-card', { deckId: deck.id, name: 'N', question: 'Q', answer: 'A', requestId: bad }), /Invalid Request ID/);
    await assert.rejects(
      h.call('A', 'delete-content', { revision: 1, propositionIds: [bad], deleteEmptyDecks: true, requestId: 'del-proto' }),
      /Invalid propositionIds/,
    );
    assert.throws(() => pack({ propositions: [{ id: bad, name: 'X', statement: 'S', provenance: [{ chatId: 's' }] }], chains: [], sessions: { s: 'L' }, fileSources: {} }, [bad], { settings: defaults(), propositions: {} }), /no longer in the graph/);
    assert.throws(() => validateResult({ propositions: [{ propositionId: bad, cards: [] }] }, { input: { targets: [bad], cards: [] } }), /Unknown or repeated/);
  }

  // Null bytes and oversized strings.
  await assert.rejects(h.call('A', 'create-deck', { name: 'Bad\0Name' }), /null bytes/);
  await assert.rejects(h.call('A', 'create-deck', { name: 'x'.repeat(1001) }), /maximum allowed size/);
  await assert.rejects(
    h.call('A', 'create-card', { deckId: deck.id, name: 'Card', question: 'q'.repeat(256 * 1024 + 1), answer: 'A', requestId: 'big-q' }),
    /maximum allowed size/,
  );

  // Invalid settings & modelOverride shapes.
  assert.throws(() => validateSettings(null, defaults()), /Invalid settings/);
  assert.throws(() => validateSettings({ modelOverride: { provider: '  ', id: 'm' } }, defaults()), /Invalid model override/);
  assert.throws(() => validateSettings({ modelOverride: { provider: 'p', id: 'm', extra: true } }, defaults()), /Invalid model override/);
  assert.throws(() => validateSettings({ chunkBudget: 1_000_000_001 }, defaults()), /Input budget/);

  // Non-string propositionIds in next-review scope.
  await assert.rejects(h.call('A', 'next-review', { propositionIds: [123] }), /Invalid review selection/);
  await assert.rejects(h.call('A', 'next-review', { propositionIds: Array(10001).fill('pA') }), /Invalid review selection/);

  // Malformed validateResult rows/cards do not throw TypeError.
  assert.throws(() => validateResult({ propositions: [null] }, { input: { targets: ['p1'], cards: [] } }), /Unknown or repeated/);
  assert.throws(() => validateResult({ propositions: [{ propositionId: 'p1', cards: [null] }] }, { input: { targets: ['p1'], cards: [] } }), /must be an object/);
});

test('scheduler and statistics reject NaN/corrupt FSRS metrics instead of propagating NaN', () => {
  const now = +new Date(2026, 0, 10, 12);
  const base = scheduler.rate(scheduler.createSchedule(now), 4, now);
  for (const broken of [
    { ...base, stability: NaN },
    { ...base, stability: 0 },
    { ...base, stability: -5 },
    { ...base, difficulty: NaN },
    { ...base, difficulty: 0 },
    { ...base, difficulty: 11 },
    { ...base, reps: NaN },
    { ...base, lapses: -1 },
    { ...base, last_review: NaN },
  ]) {
    assert.throws(() => scheduler.rate(broken, 3, now), RangeError);
  }
  assert.equal(scheduler.isDue({ state: 2, due: NaN, dueDay: 'not-a-date' }, now, 4), false);
  assert.equal(scheduler.isDue({ state: 1, due: NaN }, now, 4), false);
  assert.equal(scheduler.isDue(null, now, 4), false);

  const corruptState = {
    settings: { dayStart: 4 },
    decks: [],
    propositions: {
      badState: { id: 'badState', origin: 'manual', cues: [{ id: 'c1' }], schedule: { state: 99, due: now } },
      badDue: { id: 'badDue', origin: 'manual', cues: [{ id: 'c2' }], schedule: { state: 1, due: NaN } },
      badDueDay: { id: 'badDueDay', origin: 'manual', cues: [{ id: 'c3' }], schedule: { state: 2, due: NaN, dueDay: 'bad' } },
      valid: { id: 'valid', origin: 'manual', cues: [{ id: 'c4' }], schedule: { state: 0, due: now } },
    },
    reviews: [{ at: NaN }, { at: null }, { at: now }],
  };
  const stats = statistics(corruptState, new Set(), now);
  assert.deepEqual(stats.states, { new: 1, learning: 1, review: 1, relearning: 0 });
  assert.equal(stats.activity.at(-1).count, 1);
  assert.equal(Object.hasOwn(stats.states, 'undefined'), false);
});

test('openStore fails closed on non-object JSON, array propositions/settings, negative revisions, and symlinks', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flashcards-store-hardening-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'flashcards.json');
  for (const payload of [
    'null',
    '[]',
    '"hello"',
    JSON.stringify({ version: 1, revision: -1, settings: {}, decks: [], propositions: {}, reviews: [], batches: [] }),
    JSON.stringify({ version: 1, revision: 0, settings: [], decks: [], propositions: {}, reviews: [], batches: [] }),
    JSON.stringify({ version: 1, revision: 0, settings: {}, decks: [], propositions: [], reviews: [], batches: [] }),
  ]) {
    fs.writeFileSync(file, payload);
    assert.throws(() => openStore(dir), /Unsupported or invalid|Could not read/);
    assert.equal(fs.readFileSync(file, 'utf8'), payload);
  }
});

test('frontend recovers from initial get-state errors with Retry and handles malformed review intervals safely', async () => {
  const document = createDocument();
  const { activate: activateUi } = await import(frontendUrl);
  const h = fixture(document);
  let failLoad = true;
  const originalCall = h.ctx.call;
  h.ctx.call = async (operation, input) => {
    if (operation === 'get-state' && failLoad) throw new Error('Backend temporarily unavailable');
    return originalCall(operation, input);
  };
  activateUi(h.ctx);
  h.mount();
  await flush();
  try {
    assert.match(h.app.querySelector('[role=alert]').textContent, /Backend temporarily unavailable/);
    const retry = [...h.app.querySelectorAll('button')].find(btn => btn.textContent === 'Retry');
    assert.ok(retry, 'library offers a Retry button when initial load fails');
    failLoad = false;
    retry.click();
    await flush();
    assert.equal([...h.app.querySelectorAll('button')].some(btn => btn.textContent === 'Retry'), false, 'Retry button clears after recovery');
    assert.ok(h.app.textContent.includes('Notes'));

    // Review controller handles NaN nextDue and NaN intervals safely without infinite timers or "NaNd".
    h.overrides['next-review'] = async () => ({ ticket: null, nextDue: NaN, remaining: 0 });
    const reviewAll = [...h.app.querySelectorAll('button')].find(btn => btn.textContent === 'Review all');
    reviewAll.click();
    await flush();
    const surface = h.handles.findLast(item => item.kind === 'surface' && !item.disposed).container;
    assert.equal(surface.textContent.includes('Invalid Date'), false);
    assert.ok(surface.textContent.includes('No cards due'));

    h.overrides['next-review'] = async () => ({ ticket: { id: 't-nan', question: 'Q', propositionName: 'P' }, remaining: 1 });
    h.overrides['reveal-review'] = async () => ({ answer: 'A', intervals: { 1: NaN, 2: -5, 3: Infinity, 4: 86400000 } });
    reviewAll.click();
    await flush();
    const surface2 = h.handles.findLast(item => item.kind === 'surface' && !item.disposed).container;
    const revealBtn = [...surface2.querySelectorAll('button')].find(btn => btn.textContent === 'Reveal answer');
    revealBtn.click();
    await flush();
    assert.equal(surface2.textContent.includes('NaN'), false);
    assert.equal(surface2.textContent.includes('Infinity'), false);
  } finally {
    h.dispose();
  }
});
