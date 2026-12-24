import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createSimulator } from '../engine.mjs';
import { projectResult } from '../anchors.mjs';
import { applyFirstSeedCalibration, firstSeedCalibrationKey, firstSeedDiagnostic, FIRST_SEED_CALIBRATION_VERSION,
  replayScenarioModel, scenarioCalibrationKey } from '../first-seed.mjs';
import { buildFirstSeedProfiles } from '../build-first-seed.mjs';
import { titleDiagnostic } from '../title.mjs';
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

async function publishedData(seed = 0) {
  const source = await buildFirstSeedProfiles(firstSeedData(), { seed });
  const { calibration, baseline } = source.model.firstSeedProfiles;
  return { source, calibration, baseline, effective: applyFirstSeedCalibration(source, calibration) };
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

test('prepare applies a published plan and returns its saved baseline without fitting', async t => {
  const h = harness(t), seed = 0;
  const { source, baseline: saved } = await publishedData(seed);
  const prepared = await h.send({ type: 'prepare', generation: 10, data: source, focusTeam: 'BUF', seed },
    message => message.type === 'prepared' && message.generation === 10);
  assert.equal(prepared.focusTeam, 'BUF'); assert.equal(prepared.published, true);
  assert.equal(prepared.sourceKey, snapshotKey(source));
  assert.equal(prepared.calibrationKey, firstSeedCalibrationKey(source, { team: 'BUF', seed }));
  assert.deepEqual(prepared.baseline, saved.result);
  assert.deepEqual(prepared.data.teams, source.teams);
  for (const game of source.games.filter(game => game.status === 'final' || game.probabilitySource === 'kalshi')) {
    assert.deepEqual(prepared.data.games.find(candidate => candidate.id === game.id), game);
  }
  assert.notEqual(prepared.data.games[0].homeWinProbability, source.games[0].homeWinProbability);
  const first = await h.send({ type: 'scenario', runId: 101, picks: {}, focusTeam: 'BUF', mode: 'high', metric: 'bye' },
    message => message.runId === 101 && message.result);
  assert.equal(first.type, 'progress');
  assert.equal(first.result.iterations, 20000);
  assert.equal(first.plan.source, 'model');
  assert.equal(first.plan.done, false);
  assert.equal(first.plan.interval.samples, first.result.iterations);
  const expected = createSimulator(prepared.data, { seed }).run(20000);
  assert.deepEqual(first.result.teams, expected.teams);
  assert.deepEqual(first.baseline.teams, expected.teams);
  assert.deepEqual(first.result, saved.result);

  // The saved result must not masquerade as a hydrated engine accumulator.
  // Continuing after it must regenerate the deterministic prefix and add draws,
  // never replace 20k published samples with a fresh 2k accumulator.
  const continued = await h.send({ type: 'more', runId: 101 },
    message => message.type === 'progress' && message.runId === 101 && message.result.iterations > 20000);
  assert.equal(continued.baseline.iterations, continued.result.iterations);
  assert.deepEqual(continued.result.teams,
    createSimulator(prepared.data, { seed }).run(continued.result.iterations).teams);
  await h.send({ type: 'pause', runId: 101 }, message => message.type === 'paused' && message.runId === 101);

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
  assert.equal(h.messages.some(message => message.type === 'preparing'), false);
  assert.equal(h.messages.filter(message => message.type === 'prepared').length, 1);
});

test('a switch during prepare uses the shared published baseline and requests impacts for the latest team', async t => {
  const h = harness(t), seed = 0, { source, baseline } = await publishedData(seed);
  const prepared = await h.send({ type: 'prepare', generation: 1, data: source, focusTeam: 'BUF', seed },
    message => message.type === 'prepared');
  assert.equal(prepared.calibrationKey, scenarioCalibrationKey(source, { team: 'A', seed }));
  assert.deepEqual(replayScenarioModel(source, prepared.data.model, { team: 'A', seed }), prepared.data);

  const first = await h.send({ type: 'scenario', runId: 1, picks: {}, focusTeam: 'A', metric: 'bye' },
    message => message.runId === 1 && message.result);
  assert.deepEqual(first.result, baseline.result);
  const continued = await h.send({ type: 'more', runId: 1 },
    message => message.runId === 1 && message.result?.iterations > baseline.result.iterations);
  assert.deepEqual(continued.result, createSimulator(prepared.data, { seed, focusTeam: 'A' }).run(continued.result.iterations));

  const next = await h.send({ type: 'scenario', runId: 2, picks: {}, focusTeam: 'BUF', metric: 'bye' },
    message => message.runId === 2 && message.result);
  assert.deepEqual(next.result, createSimulator(prepared.data, { seed, focusTeam: 'BUF' }).run(next.result.iterations));
  assert.deepEqual(next.baseline.teams, next.result.teams);
  assert.equal(h.messages.filter(message => message.type === 'prepared').length, 1);
});

test('opening an unquoted team fits every active market before the same picks are simulated for both teams', async t => {
  const h = harness(t), source = firstSeedData(), seed = 20261205;
  source.futures.quotes.push(
    { ...source.futures.quotes[0], teamId: 'A', ticker: 'KXNFL1SEED-AFC26-A', probability: .40, yesBid: .39, yesAsk: .41 },
    { teamId: 'BUF', metric: 'champion', ticker: 'KXSB-27-BUF', eventTicker: 'KXSB-27',
      seriesTicker: 'KXSB', probability: .195, yesBid: .19, yesAsk: .20, status: 'active' });
  const prepared = await h.send({ type: 'prepare', generation: 1, data: source, focusTeam: 'B', seed },
    message => message.type === 'prepared');
  assert.equal(prepared.published, false);
  assert.equal(prepared.calibrationKey, scenarioCalibrationKey(source, { team: 'BUF', seed }));
  assert.deepEqual(replayScenarioModel(source, prepared.data.model, { team: 'BUF', seed }), prepared.data);
  assert.equal(firstSeedDiagnostic(prepared.data, 'B'), null);
  assert.equal(firstSeedDiagnostic(prepared.data, 'BUF').target, .6);
  assert.equal(firstSeedDiagnostic(prepared.data, 'A').target, .4);
  assert.equal(titleDiagnostic(prepared.data, 'BUF').target, .195);
  assert.notEqual(prepared.data.games[0].homeWinProbability, source.games[0].homeWinProbability);
  assert.deepEqual(prepared.data.games[2], source.games[2]);

  const picks = { g3: 'BUF' };
  const run = (runId, focusTeam) => h.send({ type: 'scenario', runId, picks, focusTeam, metric: 'bye' },
    message => message.runId === runId && message.result?.iterations === 2000);
  const first = await run(1, 'B'), second = await run(2, 'BUF');
  assert.deepEqual(first.result.teams, second.result.teams);
  assert.deepEqual(first.baseline, second.baseline);
  assert.deepEqual(first.result, createSimulator(prepared.data, { seed, focusTeam: 'B', picks }).run(2000));
  assert.deepEqual(second.result, createSimulator(prepared.data, { seed, focusTeam: 'BUF', picks }).run(2000));
  assert.notDeepEqual(first.result.impacts, second.result.impacts);
  assert.equal(h.messages.filter(message => message.type === 'prepared').length, 1);
});

test('preparation cancels old work, reuses metadata-only updates and fits a large price move', async t => {
  const h = harness(t), seed = 42, { source } = await publishedData(seed);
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
  assert.equal(refreshed.published, true);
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
  Object.assign(repricedSource.futures.quotes[0], { probability: .8, yesBid: .79, yesAsk: .81 });
  const repriced = await h.send({ type: 'prepare', generation: 3, data: repricedSource, focusTeam: 'BUF', seed },
    message => message.type === 'prepared' && message.generation === 3);
  assert.equal(repriced.published, false);
  assert.equal(repriced.baseline, null);
  assert.notEqual(repriced.calibrationKey, refreshed.calibrationKey);
  const fit = repriced.data.model.firstSeedCalibration;
  assert.equal(fit.status, 'accepted');
  assert.ok(fit.logOddsShift > 0);
  assert.equal(fit.target, .8);
  assert.deepEqual(fit.changedGameIds, ['g1']);
  assert.equal(repriced.data.games[0].homeMargin, source.games[0].homeMargin);
  assert.deepEqual(repriced.data.games.slice(1), source.games.slice(1));
  const baseline = await h.send({ type: 'scenario', runId: 203, picks: {}, focusTeam: 'BUF', metric: 'bye' },
    message => message.runId === 203 && message.result?.iterations === 20000);
  assert.ok(Math.abs(baseline.result.teams[0].bye - .8) <= 1 / 20000);
  assert.equal(baseline.result.teams[0].bye, fit.training.probability);
  const otherTeam = await h.send({ type: 'prepare', generation: 4, data: source, focusTeam: 'A', seed },
    message => message.type === 'prepared' && message.generation === 4);
  assert.equal(otherTeam.published, true);
  assert.equal(otherTeam.calibrationKey, first.calibrationKey);
  assert.deepEqual(otherTeam.baseline, first.baseline);
  assert.deepEqual(otherTeam.data.games, first.data.games);
  assert.deepEqual(otherTeam.data.model, first.data.model);
  assert.equal(h.messages.some(message => message.type === 'preparing'), false);
});

test('missing and mismatched publications fit current inputs without reusing stale baselines', async t => {
  const h = harness(t), source = firstSeedData();
  const invalid = (await publishedData()).source;
  invalid.model.firstSeedProfiles.sourceKey = 'wrong-model';
  for (const [index, data] of [source, invalid].entries()) {
    const prepared = await h.send({ type: 'prepare', generation: index + 1, data, focusTeam: 'BUF', seed: 0 },
      message => message.type === 'prepared' && message.generation === index + 1);
    assert.equal(prepared.published, false);
    assert.equal(prepared.baseline, null);
    const fit = prepared.data.model.firstSeedCalibration;
    assert.equal(fit.status, 'accepted');
    assert.ok(fit.validation.passed);
    assert.equal(fit.target, data.futures.quotes[0].probability);
    assert.deepEqual(fit.changedGameIds, ['g1']);
    assert.deepEqual(prepared.data.games.slice(1), data.games.slice(1));
    assert.deepEqual(prepared.data.teams, data.teams);
  }
  assert.equal(h.messages.some(message => message.type === 'preparing'), false);
});

test('a saved v1 bounded plan cannot restore the stale unpicked model over the current quote', async t => {
  const h = harness(t), seed = 20261205, source = firstSeedData();
  source.games[0].homeWinProbability = .7227;
  const target = .6632676580605815;
  Object.assign(source.futures.quotes[0], { probability: target, yesBid: target - .01, yesAsk: target + .01 });
  const sourceKey = snapshotKey(source);
  const oldPlan = { version: 1, status: 'bounded', focusTeam: 'BUF', seed, sourceKey, target,
    key: firstSeedCalibrationKey(source, { team: 'BUF', seed }).replace(/^first-seed-v\d+:/, 'first-seed-v1:'),
    quote: { ...source.futures.quotes[0] }, pointOffset: 0, attemptedPointOffset: -5,
    changedGameIds: [], gameAdjustments: [] };
  const baseline = { sourceKey, seed, result: createSimulator(source, { seed, trackImpacts: false }).run(20000) };
  source.model.firstSeedProfiles = { version: 1, sourceKey, seed, teams: [{ teamId: 'BUF', calibration: oldPlan, baseline }] };
  const prepared = await h.send({ type: 'prepare', generation: 1, data: source, focusTeam: 'BUF', seed, baseline },
    message => message.type === 'prepared' && message.generation === 1);
  assert.equal(prepared.published, false);
  assert.equal(prepared.baseline, null);
  const fit = prepared.data.model.firstSeedCalibration;
  assert.equal(fit.status, 'accepted');
  assert.equal(fit.version, FIRST_SEED_CALIBRATION_VERSION);
  assert.deepEqual(prepared.data.games.slice(1), source.games.slice(1));
  const next = await h.send({ type: 'scenario', runId: 204, picks: {}, focusTeam: 'BUF', metric: 'bye' },
    message => message.runId === 204 && message.result?.iterations === 20000);
  assert.ok(Math.abs(next.result.teams[0].bye - target) <= 1 / 20000);
  assert.ok(baseline.result.teams[0].bye - next.result.teams[0].bye > .05);
});

test('a live 52% quote informs eligible game odds but cannot override a locked 62% forecast', async t => {
  const h = harness(t), seed = 20261205, { source, baseline } = await publishedData(seed);
  Object.assign(source.futures.quotes[0], { probability: .52, yesBid: .51, yesAsk: .53 });
  const prepare = generation => h.send({ type: 'prepare', generation, data: source, focusTeam: 'BUF', seed, baseline },
    message => message.type === 'prepared' && message.generation === generation);
  const repriced = await prepare(1);
  assert.equal(repriced.reason, 'outside-published-response');
  assert.equal(repriced.data.model.firstSeedCalibration.status, 'accepted');
  assert.equal(repriced.baseline, null);

  // New estimates and a confirmed final invalidate even a matching quote.
  source.games[0].homeWinProbability = .62;
  Object.assign(source.games[1], { status: 'final', homeScore: 21, awayScore: 7 });
  const prepared = await prepare(2), fit = prepared.data.model.firstSeedCalibration;
  assert.equal(prepared.reason, 'source-changed');
  assert.equal(prepared.baseline, null);
  assert.equal(fit.status, 'accepted');
  assert.ok(Math.abs(fit.training.sourceProbability - .62) < .005);
  assert.ok(Math.abs(fit.training.probability - .52) <= 1 / 20000);
  assert.ok(fit.validation.passed);
  assert.deepEqual(fit.changedGameIds, ['g1']);
  assert.deepEqual(prepared.data.games.slice(1), source.games.slice(1));
  assert.deepEqual(applyFirstSeedCalibration(source, fit), prepared.data);

  const unpicked = await h.send({ type: 'scenario', runId: 301, picks: {}, focusTeam: 'BUF', metric: 'bye' },
    message => message.runId === 301 && message.result?.iterations === 20000);
  assert.equal(unpicked.result.teams[0].bye, fit.training.probability);
  const picks = { g3: 'BUF' };
  const picked = await h.send({ type: 'scenario', runId: 302, picks, focusTeam: 'BUF', metric: 'bye' },
    message => message.runId === 302 && message.result?.iterations === 20000);
  assert.deepEqual(picked.baseline.teams, unpicked.result.teams);
  assert.deepEqual(picked.result.teams, createSimulator(prepared.data, { seed, picks }).run(20000).teams);
  const projected = projectResult(prepared.data, picked.result, { baseline: picked.baseline, picks, focusTeam: 'BUF' });
  assert.equal(projected.teams[0].estimates.bye.source, 'conditional-market-model');
  assert.equal(projected.teams[0].estimates.bye.anchor.probability, .52);
  const branch = await h.send({ type: 'leverage', requestId: 'live', games: ['g3'], picks: {}, iterations: 20000 },
    message => message.type === 'leverageProgress' && message.requestId === 'live');
  assert.deepEqual(branch.result.raw.homeResult.teams,
    createSimulator(prepared.data, { seed, picks }).run(branch.result.iterationsPerBranch).teams);
  assert.equal(h.messages.filter(message => message.type === 'prepared').length, 2);

  // A newly posted line removes the last eligible game, even at the same price.
  source.games[0].probabilitySource = 'kalshi';
  const locked = await prepare(3);
  assert.equal(locked.data.model.firstSeedCalibration.status, 'no-eligible-games');
  assert.deepEqual(locked.data.games, source.games);
  const fixed = await h.send({ type: 'scenario', runId: 303, picks: {}, focusTeam: 'BUF', metric: 'bye' },
    message => message.runId === 303 && message.result?.iterations === 20000);
  const row = projectResult(locked.data, fixed.result).teams[0];
  assert.equal(row.bye, fixed.result.teams[0].bye);
  assert.ok(Math.abs(row.bye - .62) < .005);
  assert.equal(fixed.plan.source, 'model');
});

test('a saved baseline must match the effective model, seed, and raw joint counts', async t => {
  const h = harness(t), { source, calibration, baseline } = await publishedData();
  // Use an effective snapshot directly through legacy init, independently of
  // the published-profile lookup exercised above.
  const effective = applyFirstSeedCalibration(source, calibration);
  const variants = [
    { ...baseline, sourceKey: snapshotKey(source) },
    { ...baseline, seed: 1 },
    structuredClone(baseline),
  ];
  variants[2].result.teams[0].jointCounts[3]++;
  for (const [index, saved] of variants.entries()) {
    const ready = await h.send({ type: 'init', data: effective, seed: 0, baseline: saved }, message => message.type === 'ready');
    assert.equal(ready.baseline, null);
    const runId = 400 + index;
    const first = await h.send({ type: 'scenario', runId, picks: {}, focusTeam: 'BUF', mode: 'high', metric: 'bye' },
      message => message.type === 'progress' && message.runId === runId);
    assert.equal(first.result.iterations, 2000);
    assert.deepEqual(first.result.teams, createSimulator(effective, { seed: 0 }).run(2000).teams);
  }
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

test('a live title quote refits the postseason after a saved No. 1 adjustment, before picks', async t => {
  const h = harness(t), seed = 20261205, { source, baseline, effective } = await publishedData(seed);
  const quote = { teamId: 'BUF', metric: 'champion', ticker: 'KXSB-27-BUF', eventTicker: 'KXSB-27',
    seriesTicker: 'KXSB', probability: .195, yesBid: .19, yesAsk: .20, status: 'active' };
  source.futures.quotes.push(quote);
  const prepare = generation => h.send({ type: 'prepare', generation, data: source, focusTeam: 'BUF', seed, baseline },
    message => message.type === 'prepared' && message.generation === generation);
  const prepared = await prepare(1);
  assert.equal(prepared.published, true);
  assert.equal(prepared.baseline, null);
  assert.equal(prepared.data.model.titleCalibration.status, 'accepted');
  assert.deepEqual(prepared.data.games, effective.games);
  const scenario = (runId, picks) => h.send({ type: 'scenario', runId, focusTeam: 'BUF', metric: 'champion', picks },
    message => message.runId === runId && message.result?.iterations === 20000);
  const initial = await scenario(401, {});
  assert.equal(initial.result.teams[0].champion, .195);
  assert.equal(initial.result.teams[0].bye, baseline.result.teams[0].bye);
  const picks = { g1: 'A' }, loss = await scenario(402, picks);
  assert.deepEqual(loss.baseline.teams, initial.result.teams);
  assert.deepEqual(loss.result.teams, createSimulator(prepared.data, { seed, picks }).run(20000).teams);
  Object.assign(quote, { probability: .215, yesBid: .21, yesAsk: .22 });
  const repriced = await prepare(2);
  assert.notEqual(repriced.calibrationKey, prepared.calibrationKey);
  assert.equal(repriced.baseline, null);
  assert.deepEqual(repriced.data.games, effective.games);
  assert.equal((await scenario(403, {})).result.teams[0].champion, .215);
  quote.stale = true;
  const stale = await prepare(3);
  assert.equal(stale.data.model.titleCalibration, undefined);
  assert.deepEqual(stale.baseline.teams, baseline.result.teams);
});
