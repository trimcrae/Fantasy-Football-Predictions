import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createSimulator } from '../engine.mjs';
import { projectResult } from '../anchors.mjs';
import { firstSeedCalibrationKey } from '../first-seed.mjs';
import { snapshotKey } from '../leverage.mjs';

// Run the actual browser worker module behind a small Node message adapter.
const entry = new URL('../worker.mjs', import.meta.url).href;
const bootstrap = `import { parentPort } from 'node:worker_threads';
globalThis.self = { postMessage: value => parentPort.postMessage(value) };
await import(${JSON.stringify(entry)});
parentPort.on('message', data => self.onmessage({ data }));`;

function syntheticData() {
  return {
    model: { tieProbability: 0, spreadSigma: 13.5, homeFieldPoints: 1.5 },
    teams: [
      { id: 'BUF', conference: 'AFC', division: 'East', rating: 0 },
      { id: 'A', conference: 'AFC', division: 'West', rating: 0 },
      { id: 'B', conference: 'NFC', division: 'East', rating: 0 },
      { id: 'C', conference: 'NFC', division: 'West', rating: 0 },
    ],
    games: [
      { id: 'g1', home: 'BUF', away: 'A' },
      { id: 'g2', home: 'B', away: 'C' },
      { id: 'g3', home: 'BUF', away: 'B' },
      { id: 'g4', home: 'A', away: 'C' },
    ].map(game => ({ ...game, status: 'scheduled', homeWinProbability: 0.5, tieProbability: 0 }))
      .concat({ id: 'finished', home: 'B', away: 'C', status: 'final', homeScore: 17, awayScore: 10 }),
  };
}

function firstSeedData() {
  const data = syntheticData(), observed = new Date(Date.now() - 60000).toISOString();
  data.schemaVersion = 1; data.season = 2026; data.generatedAt = observed;
  data.games = data.games.map(game => game.status === 'final' ? game : {
    ...game, probabilitySource: 'rating', homeMargin: 0, probabilityAsOf: observed,
  });
  // In this small AFC, the BUF–A winner takes No.1 regardless of the other
  // games. That gives the fitter an identifiable, genuinely adjustable target.
  data.games[2] = { ...data.games[2], probabilitySource: 'kalshi', homeWinProbability: .7,
    homeMargin: 7, probabilityDetail: 'Published game quote', homeMoneyline: -233 };
  data.futures = { schemaVersion: 1, season: 2026, capturedAt: observed, quotes: [
    { teamId: 'BUF', metric: 'bye', probability: .60, yesBid: .59, yesAsk: .61,
      status: 'active', ticker: 'KXNFL1SEED-AFC26-BUF', quoteAsOf: observed,
      seriesTicker: 'KXNFL1SEED', eventTicker: 'KXNFL1SEED-AFC26', priceBasis: 'bid_ask_midpoint', spread: .02,
      marketUrl: 'https://kalshi.com/markets/kxnfl1seed/afc-number-1-seed/kxnfl1seed-afc26' },
  ] };
  return data;
}

function harness(t) {
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`), { type: 'module' });
  const messages = [], pending = new Set();
  let failure = null;
  worker.on('message', message => {
    messages.push(message);
    for (const waiter of [...pending]) if (waiter.matches(message)) {
      pending.delete(waiter); clearTimeout(waiter.timer); waiter.resolve(message);
    }
  });
  worker.on('error', error => {
    failure = error;
    for (const waiter of pending) { clearTimeout(waiter.timer); waiter.reject(error); }
    pending.clear();
  });
  const wait = (matches, after = messages.length) => {
    if (failure) return Promise.reject(failure);
    const existing = messages.slice(after).find(matches);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = { matches, resolve, reject };
      waiter.timer = setTimeout(() => { pending.delete(waiter); reject(new Error('Worker response timed out.')); }, 10000);
      pending.add(waiter);
    });
  };
  t.after(async () => {
    for (const waiter of pending) clearTimeout(waiter.timer);
    pending.clear();
    await worker.terminate();
  });
  return { messages, post: message => worker.postMessage(message), wait,
    send(message, matches) { const response = wait(matches); worker.postMessage(message); return response; } };
}

test('automatic goal is chosen after the full initial sample and survives unchanged controls', async t => {
  const h = harness(t), data = syntheticData();
  await h.send({ type: 'init', data, seed: 42 }, message => message.type === 'ready');
  const initial = await h.send({ type: 'scenario', runId: 70, picks: {}, focusTeam: 'BUF', mode: 'high', metric: null },
    message => message.type === 'progress' && message.runId === 70);
  assert.ok(initial.result.iterations < 20000);
  assert.equal(initial.metric, null);
  const chosen = await h.wait(message => message.runId === 70 && message.result?.iterations >= 20000 && message.metric, 0);
  assert.ok(['playoff', 'division', 'bye', 'champion'].includes(chosen.metric));
  const paused = await h.send({ type: 'pause', runId: 70 }, message => message.type === 'paused' && message.runId === 70);
  const resumed = await h.send({ type: 'configure', runId: 70, mode: 'high', metric: null },
    message => message.runId === 70 && message.result?.iterations > paused.result.iterations);
  assert.equal(resumed.metric, chosen.metric);
});

test('persistent worker counts, continuation, cancellation, and error isolation', async t => {
  const h = harness(t), data = syntheticData(), picks = { g3: 'BUF' };
  await h.send({ type: 'init', data, seed: 0 }, message => message.type === 'ready');
  let paused;

  await t.test('scenario/baseline counts match and seed zero is honored', async () => {
    const first = await h.send({ type: 'scenario', runId: 1, picks, focusTeam: 'BUF', mode: 'high', metric: 'bye' },
      message => message.type === 'progress' && message.runId === 1);
    assert.equal(first.result.iterations, first.baseline.iterations);
    assert.deepEqual(first.result.teams, createSimulator(data, { picks, seed: 0 }).run(first.result.iterations).teams);
    paused = await h.send({ type: 'pause', runId: 1 }, message => message.type === 'paused' && message.runId === 1);
  });

  await t.test('pause/resume continues the same accumulator and random sequence', async () => {
    const previous = paused.result.iterations;
    const resumed = await h.send({ type: 'resume', runId: 1 },
      message => message.type === 'progress' && message.runId === 1 && message.result.iterations > previous);
    assert.ok(resumed.result.iterations > previous);
    assert.deepEqual(resumed.result.teams, createSimulator(data, { picks, seed: 0 }).run(resumed.result.iterations).teams);
    assert.equal(resumed.baseline.iterations, resumed.result.iterations);
    paused = await h.send({ type: 'pause', runId: 1 }, message => message.type === 'paused' && message.runId === 1);
  });

  await t.test('a new scenario suppresses stale work and ignores old run controls', async () => {
    await h.send({ type: 'scenario', runId: 2, picks: { g4: 'A' }, focusTeam: 'BUF', mode: 'high', metric: 'bye' },
      message => message.type === 'progress' && message.runId === 2);
    const current = await h.send({ type: 'scenario', runId: 3, picks: { g4: 'C' }, focusTeam: 'BUF', mode: 'high', metric: 'bye' },
      message => message.type === 'progress' && message.runId === 3);
    const after = h.messages.length;
    h.post({ type: 'pause', runId: 2 });
    await h.wait(message => message.type === 'progress' && message.runId === 3 && message.result.iterations > current.result.iterations, after);
    assert.equal(h.messages.slice(after).some(message => message.runId === 2), false);
    paused = await h.send({ type: 'pause', runId: 3 }, message => message.type === 'paused' && message.runId === 3);
  });

  await t.test('a rejected branch request does not stop the main scenario', async () => {
    const running = await h.send({ type: 'resume', runId: 3 },
      message => message.type === 'progress' && message.runId === 3 && message.result.iterations > paused.result.iterations);
    const after = h.messages.length;
    const error = await h.send({ type: 'leverage', requestId: 'bad-final', games: ['finished'], picks: {}, iterations: 20000 },
      message => message.type === 'error' && message.requestId === 'bad-final');
    assert.match(error.message, /open, unpicked game/);
    const continued = await h.wait(message => message.type === 'progress' && message.runId === 3
      && message.result.iterations > running.result.iterations, after);
    assert.equal(continued.result.iterations, continued.baseline.iterations);
    await h.send({ type: 'pause', runId: 3 }, message => message.type === 'paused' && message.runId === 3);
  });
});

test('quoted baseline completes at20k and futures refreshes preserve baseline and paused scenario samples', async t => {
  const h = harness(t), data = syntheticData();
  data.season = 2026;
  const quote = { teamId: 'BUF', metric: 'champion', probability: .165,
    yesBid: .16, yesAsk: .17, quoteAsOf: '2026-12-05T18:00:00Z', status: 'active' };
  data.futures = { schemaVersion: 1, season: 2026, quotes: [quote] };
  await h.send({ type: 'init', data, seed: 0 }, message => message.type === 'ready');
  const complete = await h.send({ type: 'scenario', runId: 20, picks: {}, focusTeam: 'BUF', mode: 'high', metric: 'champion' },
    message => message.type === 'complete' && message.runId === 20);
  assert.equal(complete.result.iterations, 20000);
  assert.equal(complete.baseline.iterations, 20000);
  assert.equal(complete.plan.reason, 'market'); assert.equal(complete.plan.interval, null);

  const repriced = { ...data.futures, quotes: [{ ...quote, probability: .225, yesBid: .22, yesAsk: .23 }] };
  const refreshed = await h.send({ type: 'futures', futures: repriced },
    message => message.type === 'complete' && message.runId === 20);
  assert.deepEqual(refreshed.result, complete.result);
  assert.deepEqual(refreshed.baseline, complete.baseline);
  const displayed = projectResult({ ...data, futures: repriced }, refreshed.result, { baseline: refreshed.baseline });
  const row = displayed.teams.find(team => team.id === 'BUF');
  assert.equal(row.champion, .225); assert.equal(row.estimates.champion.source, 'market');
  assert.equal(row.estimates.champion.interval, null);

  await h.send({ type: 'scenario', runId: 21, picks: { g3: 'BUF' }, focusTeam: 'BUF', mode: 'high', metric: 'champion' },
    message => message.type === 'progress' && message.runId === 21);
  const paused = await h.send({ type: 'pause', runId: 21 }, message => message.type === 'paused' && message.runId === 21);
  const nextFutures = { ...repriced, quotes: [{ ...quote, probability: .305, yesBid: .30, yesAsk: .31 }] };
  const preserved = await h.send({ type: 'futures', futures: nextFutures },
    message => message.type === 'paused' && message.runId === 21);
  assert.equal(preserved.paused, true);
  assert.deepEqual(preserved.result, paused.result);
  assert.deepEqual(preserved.baseline, paused.baseline);
  for (const team of preserved.result.teams) {
    assert.equal(team.jointCounts.reduce((sum, count) => sum + count, 0), preserved.result.iterations);
  }
});

test('prepare fits once and all baseline, picked, and leverage samples use that exact snapshot', async t => {
  const h = harness(t), source = firstSeedData(), seed = 0;
  const prepared = await h.send({ type: 'prepare', generation: 10, data: source, focusTeam: 'BUF', seed },
    message => message.type === 'prepared' && message.generation === 10);
  assert.equal(prepared.focusTeam, 'BUF'); assert.equal(prepared.cached, false);
  assert.equal(prepared.sourceKey, snapshotKey(source));
  assert.equal(prepared.calibrationKey, firstSeedCalibrationKey(source, { team: 'BUF', seed }));
  assert.deepEqual(prepared.data.teams, source.teams);
  for (const game of source.games.filter(game => game.status === 'final' || game.probabilitySource === 'kalshi')) {
    assert.deepEqual(prepared.data.games.find(candidate => candidate.id === game.id), game);
  }
  assert.notEqual(prepared.data.games[0].homeWinProbability, source.games[0].homeWinProbability);
  const preparationMessages = h.messages.filter(message => ['prepared', 'preparing'].includes(message.type)).length;

  const complete = await h.send({ type: 'scenario', runId: 101, picks: {}, focusTeam: 'BUF', mode: 'high', metric: 'bye' },
    message => message.type === 'complete' && message.runId === 101);
  assert.equal(complete.result.iterations, 20000);
  const expected = createSimulator(prepared.data, { seed }).run(20000);
  assert.deepEqual(complete.result.teams, expected.teams);
  assert.deepEqual(complete.baseline.teams, expected.teams);

  const picks = { g1: 'A', g3: 'BUF' };
  const picked = await h.send({ type: 'scenario', runId: 102, picks, focusTeam: 'BUF', mode: 'high', metric: 'bye' },
    message => message.type === 'progress' && message.runId === 102);
  assert.deepEqual(picked.result.teams, createSimulator(prepared.data, { seed, picks }).run(picked.result.iterations).teams);
  assert.deepEqual(picked.baseline.teams, createSimulator(prepared.data, { seed }).run(picked.baseline.iterations).teams);
  assert.equal(picked.baseline.iterations, picked.result.iterations);
  await h.send({ type: 'pause', runId: 102 }, message => message.type === 'paused' && message.runId === 102);

  const branch = await h.send({ type: 'leverage', requestId: 'prepared-branches', games: ['g1'], picks: {}, iterations: 20000 },
    message => message.type === 'leverageProgress' && message.requestId === 'prepared-branches');
  const n = branch.result.iterationsPerBranch;
  assert.deepEqual(branch.result.raw.homeResult.teams,
    createSimulator(prepared.data, { seed, picks: { g1: 'BUF' }, focusTeam: 'BUF', trackImpacts: false }).run(n).teams);
  assert.deepEqual(branch.result.raw.awayResult.teams,
    createSimulator(prepared.data, { seed, picks: { g1: 'A' }, focusTeam: 'A', trackImpacts: false }).run(n).teams);
  assert.equal(h.messages.filter(message => ['prepared', 'preparing'].includes(message.type)).length, preparationMessages);
});

test('prepare cancels old work, refreshes cache metadata, and refits changed numeric targets', async t => {
  const h = harness(t), source = firstSeedData(), seed = 42;
  const first = await h.send({ type: 'prepare', generation: 1, data: source, focusTeam: 'BUF', seed },
    message => message.type === 'prepared' && message.generation === 1);
  await h.send({ type: 'scenario', runId: 201, picks: { g3: 'BUF' }, focusTeam: 'BUF', mode: 'high', metric: 'champion' },
    message => message.type === 'progress' && message.runId === 201);
  h.post({ type: 'leverage', requestId: 'obsolete-branches', games: ['g1'], picks: {}, iterations: 1000000 });

  const refreshedSource = structuredClone(source), observed = new Date().toISOString();
  refreshedSource.generatedAt = observed; refreshedSource.futures.capturedAt = observed;
  refreshedSource.futures.quotes[0].quoteAsOf = observed;
  refreshedSource.futures.quotes.push({ teamId: 'BUF', metric: 'champion', probability: .2,
    yesBid: .19, yesAsk: .21, status: 'active', quoteAsOf: observed });
  const refreshed = await h.send({ type: 'prepare', generation: 2, data: refreshedSource, focusTeam: 'BUF', seed },
    message => message.type === 'prepared' && message.generation === 2);
  assert.equal(refreshed.cached, true);
  assert.equal(refreshed.calibrationKey, first.calibrationKey);
  assert.deepEqual(refreshed.data.futures, refreshedSource.futures);
  assert.equal(refreshed.data.generatedAt, observed);
  assert.equal(snapshotKey(refreshed.data), snapshotKey(first.data));
  const after = h.messages.length;
  h.post({ type: 'resume', runId: 201 });
  const current = await h.send({ type: 'scenario', runId: 202, picks: { g4: 'C' }, focusTeam: 'BUF', mode: 'high', metric: 'champion' },
    message => message.type === 'progress' && message.runId === 202);
  assert.equal(h.messages.slice(after).some(message => message.runId === 201 || message.requestId === 'obsolete-branches'), false);
  assert.equal(current.result.iterations, 2000);
  assert.deepEqual(current.result.teams,
    createSimulator(refreshed.data, { seed, picks: { g4: 'C' } }).run(current.result.iterations).teams);

  const repricedSource = structuredClone(refreshedSource);
  Object.assign(repricedSource.futures.quotes[0], { probability: .62, yesBid: .61, yesAsk: .63 });
  const repriced = await h.send({ type: 'prepare', generation: 3, data: repricedSource, focusTeam: 'BUF', seed },
    message => message.type === 'prepared' && message.generation === 3);
  assert.equal(repriced.cached, false);
  assert.notEqual(repriced.calibrationKey, refreshed.calibrationKey);
  assert.notEqual(repriced.data.games[0].homeWinProbability, refreshed.data.games[0].homeWinProbability);
  assert.deepEqual(repriced.data.games[2], source.games[2]);
});

test('malformed preparation reports its generation and does not leave an old simulator running', async t => {
  const h = harness(t), data = syntheticData();
  await h.send({ type: 'init', data, seed: 0 }, message => message.type === 'ready');
  await h.send({ type: 'scenario', runId: 301, picks: { g3: 'BUF' }, focusTeam: 'BUF', mode: 'high', metric: 'bye' },
    message => message.type === 'progress' && message.runId === 301);
  const invalid = await h.send({ type: 'prepare', generation: 4, data: null, focusTeam: 'BUF', seed: 0 },
    message => message.type === 'error' && message.generation === 4);
  assert.match(invalid.message, /season snapshot/);
  const after = h.messages.length;
  const uninitialized = await h.send({ type: 'scenario', runId: 302, picks: {}, focusTeam: 'BUF', mode: 'high', metric: 'bye' },
    message => message.type === 'error' && message.runId === 302);
  assert.match(uninitialized.message, /season snapshot/);
  assert.equal(h.messages.slice(after).some(message => message.runId === 301), false);
  const badTeam = await h.send({ type: 'prepare', generation: 5, data, focusTeam: 'unknown', seed: 0 },
    message => message.type === 'error' && message.generation === 5);
  assert.match(badTeam.message, /team in that snapshot/);
});
