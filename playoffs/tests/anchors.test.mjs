import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator } from '../engine.mjs';
import { ANCHOR_METRICS, jointMask, fitMarketPrior, projectResult, estimateFor,
  futuresKey, anchoredSamplingPlan } from '../anchors.mjs';

function dataFixture(quotes = []) {
  const teams = Array.from({ length: 32 }, (_, index) => ({ id: index === 0 ? 'BUF' : `T${index}`,
    conference: index < 16 ? 'AFC' : 'NFC', division: `D${Math.floor(index % 16 / 4)}`, rating: 0 }));
  return { season: 2026, teams, model: { tieProbability: 0, homeFieldPoints: 0, spreadSigma: 13.5 },
    games: [{ id: 'g', home: 'BUF', away: 'T1', week: 13, status: 'scheduled', homeWinProbability: 0.5, tieProbability: 0 }],
    futures: { schemaVersion: 1, season: 2026, capturedAt: '2026-12-05T18:00:00Z',
      quotes: quotes.map(quote => ({ teamId: 'BUF', quoteAsOf: '2026-12-05T18:00:00Z',
        marketUrl: 'https://kalshi.com/markets/example', ticker: quote.metric, ...quote })) } };
}
function countsFixture() {
  const counts = Array(24).fill(0); counts[0] = 3000;
  for (let seed = 1; seed <= 7; seed++) {
    counts[seed * 3] = 500; counts[seed * 3 + 1] = 300; counts[seed * 3 + 2] = 200;
  }
  return counts;
}
function resultFixture(counts = countsFixture()) {
  const iterations = counts.reduce((sum, value) => sum + value, 0);
  const metric = name => counts.reduce((sum, value, cell) => sum + value * jointMask(name)[cell], 0) / iterations;
  return { iterations, teams: [{ id: 'BUF', wins: 8, losses: 4, ties: 0, expectedWins: 11,
    ...Object.fromEntries(['playoff', 'division', 'bye', 'conference', 'champion'].map(name => [name, metric(name)])),
    seeds: Array.from({ length: 7 }, (_, index) => metric(`seed${index + 1}`)), jointCounts: counts }], impacts: [], deepTiebreakRate: 0 };
}
const close = (actual, expected, epsilon = 1e-7) => assert.ok(Math.abs(actual - expected) <= epsilon, `${actual} != ${expected}`);

test('engine joint cells conserve every season and exactly reproduce its marginals', () => {
  const data = dataFixture();
  const result = createSimulator(data, { seed: 3, focusTeam: 'BUF' }).run(300);
  for (const row of result.teams) {
    assert.equal(row.jointCounts.length, 24);
    assert.equal(row.jointCounts[1], 0); assert.equal(row.jointCounts[2], 0);
    assert.equal(row.jointCounts.reduce((sum, count) => sum + count, 0), result.iterations);
    for (const metric of ['playoff', 'division', 'bye', 'conference', 'champion']) {
      close(row.jointCounts.reduce((sum, count, cell) => sum + count * jointMask(metric)[cell], 0) / result.iterations, row[metric]);
    }
  }
  const impact = result.impacts[0];
  for (const side of ['home', 'away', 'tie']) assert.equal(impact[`${side}JointCounts`].reduce((a, b) => a + b, 0), impact[`${side}Samples`]);
});

test('direct baseline prices render before any Monte Carlo estimate and have no sampling interval', () => {
  const data = dataFixture([{ metric: 'champion', probability: 0.165 }, { metric: 'playoff', probability: 0.82 }]);
  const projected = projectResult(data, null, { baseline: null, picks: {} });
  const row = projected.teams.find(team => team.id === 'BUF');
  assert.equal(projected.iterations, 0); assert.equal(projected.teams.length, 32);
  assert.equal(row.champion, 0.165); assert.equal(row.playoff, 0.82);
  assert.equal(row.division, null);
  const estimate = estimateFor(row, 'champion', 0);
  assert.equal(estimate.source, 'market'); assert.equal(estimate.interval, null);
  assert.equal(estimate.anchor.marketUrl, data.futures.quotes[0].marketUrl);
  close(estimateFor(row, 'out', 0).probability, 0.18);
});

test('unpicked baselines match every coherent available quote exactly, including CDF and exact seeds', () => {
  const data = dataFixture([{ metric: 'playoff', probability: .65 }, { metric: 'division', probability: .4 },
    { metric: 'bye', probability: .15 }, { metric: 'conference', probability: .25 }, { metric: 'champion', probability: .12 },
    { metric: 'seed2', probability: .1 }, { metric: 'seedLe6', probability: .6 }]);
  const raw = resultFixture(), projected = projectResult(data, raw), row = projected.teams[0];
  assert.equal(row.calibration.status, 'exact');
  for (const quote of data.futures.quotes) {
    assert.equal(estimateFor(row, quote.metric, raw.iterations).probability, quote.probability);
    assert.equal(estimateFor(row, quote.metric, raw.iterations).interval, null);
  }
  close(row.seeds.reduce((a, b) => a + b, 0), row.playoff);
  close(row.seeds.slice(0, 4).reduce((a, b) => a + b, 0), row.division);
  assert.equal(raw.teams[0].champion, .14);
});

test('a conditional scenario with the same joint frequencies reproduces the market joint prior', () => {
  const data = dataFixture([{ metric: 'playoff', probability: .6 }, { metric: 'champion', probability: .1 }]);
  const raw = resultFixture();
  const result = projectResult(data, raw, { baseline: raw, picks: { g: 'BUF' } });
  const row = result.teams[0];
  close(row.playoff, .6); close(row.champion, .1);
  assert.equal(row.estimates.champion.source, 'conditional-market');
  assert.equal(row.estimates.champion.interval.method, 'calibrated-delta');
  assert.equal(row.estimates.champion.samples, 10000);
  assert.equal(row.estimates.champion.baselineSamples, 10000);
});

test('conditional joint replacement preserves seed CDF, division, bye, and title nesting', () => {
  const data = dataFixture([{ metric: 'playoff', probability: .6 }, { metric: 'division', probability: .3 },
    { metric: 'bye', probability: .08 }, { metric: 'conference', probability: .2 }, { metric: 'champion', probability: .1 }]);
  const counts = countsFixture(); counts[0] -= 2000; counts[3] += 1000; counts[5] += 1000;
  const baseline = resultFixture(), conditional = resultFixture(counts);
  const row = projectResult(data, conditional, { baseline, picks: { g: 'BUF' } }).teams[0];
  assert.ok(row.playoff > .6); assert.ok(row.champion > .1);
  assert.ok(row.champion <= row.conference && row.conference <= row.playoff);
  assert.ok(row.bye <= row.division && row.division <= row.playoff);
  close(row.bye, row.seeds[0]); close(row.playoff, row.seeds.reduce((a, b) => a + b, 0));
  for (let index = 1; index < 7; index++) assert.ok(row.seedCdf[index] >= row.seedCdf[index - 1]);
  for (const metric of ANCHOR_METRICS) {
    const estimate = row.estimates[metric];
    assert.ok(estimate.interval.low <= estimate.probability && estimate.probability <= estimate.interval.high);
    assert.ok(estimate.effectiveSamples >= 0 && estimate.effectiveSamples <= conditional.iterations + 1e-8);
  }
});

test('finite-sample zero outcomes are smoothed, with full counts and nonzero uncertainty retained', () => {
  const data = dataFixture([{ metric: 'playoff', probability: .6 }]);
  const zeros = Array(24).fill(0); zeros[0] = 20000;
  const result = projectResult(data, resultFixture(zeros), { baseline: resultFixture(), picks: { g: 'T1' } });
  const estimate = result.teams[0].estimates.playoff;
  assert.ok(estimate.probability > 0 && estimate.probability < .01);
  assert.ok(estimate.interval.high > estimate.probability);
  assert.equal(result.iterations, 20000); assert.equal(estimate.baselineSamples, 10000);
});

test('a scenario with no observed support under a boundary market prior reports zero effective samples', () => {
  const data = dataFixture([{ metric: 'playoff', probability: 1 }]);
  const counts = Array(24).fill(0); counts[0] = 20000;
  const row = projectResult(data, resultFixture(counts), { baseline: resultFixture(), picks: { g: 'T1' } }).teams[0];
  const estimate = row.estimates.playoff;
  assert.equal(estimate.samples, 20000); assert.equal(estimate.effectiveSamples, 0);
  assert.equal(estimate.interval.low, 0); assert.equal(estimate.interval.high, 1);
  assert.ok(estimate.warnings.some(warning => warning.includes('no observed support')));
});

test('a single-event joint calibration equals Bayesian odds transport and its analytic delta uncertainty', () => {
  const data = dataFixture([{ metric: 'playoff', probability: .6 }]);
  const counts = countsFixture(); counts[0] -= 1000; counts[3] += 1000;
  const baseline = resultFixture(), conditional = resultFixture(counts);
  const estimate = projectResult(data, conditional, { baseline, picks: { g: 'BUF' } }).teams[0].estimates.playoff;
  // Dirichlet half counts over22 cells:21 qualify, one misses the playoffs.
  const pb = (7000 + 10.5) / 10011, pc = (8000 + 10.5) / 10011;
  const odds = (.6 / .4) * (pc / (1 - pc)) / (pb / (1 - pb));
  const expected = odds / (1 + odds);
  close(estimate.probability, expected);
  const se = expected * (1 - expected) * (1 / Math.sqrt(pb * (1 - pb) * 10012)
    + 1 / Math.sqrt(pc * (1 - pc) * 10012));
  close(estimate.interval.standardError, se, 1e-9);
});

test('inconsistent midpoints use a disclosed coherent fit within their bid–ask bounds', () => {
  const data = dataFixture([{ metric: 'playoff', probability: .6, yesBid: .58, yesAsk: .62 },
    { metric: 'seedLe7', probability: .61, yesBid: .59, yesAsk: .63 }]);
  const raw = resultFixture();
  const baseline = projectResult(data, raw).teams[0];
  assert.equal(baseline.playoff, .6); assert.equal(baseline.seedCdf[6], .61);
  assert.equal(baseline.calibration.status, 'spread-fit');
  assert.ok(baseline.calibration.warnings.length);
  const conditional = projectResult(data, raw, { baseline: raw, picks: { g: 'BUF' } }).teams[0];
  close(conditional.playoff, conditional.seedCdf[6]);
  assert.ok(conditional.playoff >= .59 - 1e-8 && conditional.playoff <= .62 + 1e-8);
});

test('contradictions even outside bid–ask ranges retain direct prices and explicitly fall back conditionally', () => {
  const data = dataFixture([{ metric: 'playoff', probability: .2, yesBid: .19, yesAsk: .21 },
    { metric: 'champion', probability: .3, yesBid: .29, yesAsk: .31 }]);
  const raw = resultFixture();
  const baseline = projectResult(data, raw).teams[0];
  assert.equal(baseline.playoff, .2); assert.equal(baseline.champion, .3);
  const conditional = projectResult(data, raw, { baseline: raw, picks: { g: 'BUF' } }).teams[0];
  assert.equal(conditional.playoff, raw.teams[0].playoff);
  assert.equal(conditional.estimates.playoff.source, 'model-fallback');
  assert.equal(conditional.calibration.status, 'inconsistent');
});

test('joint seed constraints detect aggregate contradictions and implicit zero seed cells', () => {
  const counts = countsFixture();
  const boundary = fitMarketPrior(counts, [{ metric: 'division', probability: .005, yesBid: 0, yesAsk: .01 },
    { metric: 'seed4', probability: .015, yesBid: .01, yesAsk: .02 }]);
  assert.equal(boundary.status, 'spread-fit');
  close(boundary.probabilities.slice(3, 12).reduce((sum, value) => sum + value, 0), 0);
  const incompatible = fitMarketPrior(counts, [{ metric: 'division', probability: .435, yesBid: .43, yesAsk: .44 },
    { metric: 'playoff', probability: .985, yesBid: .98, yesAsk: .99 },
    { metric: 'seed5', probability: .385, yesBid: .36, yesAsk: .41 },
    { metric: 'seed6', probability: .01, yesBid: 0, yesAsk: .02 },
    { metric: 'seed7', probability: .03, yesBid: 0, yesAsk: .06 }]);
  assert.equal(incompatible.status, 'inconsistent');
});

test('quote-only refresh changes projection without changing raw counts or model samples', () => {
  const data = dataFixture([{ metric: 'champion', probability: .1 }]), raw = resultFixture();
  const first = projectResult(data, raw).teams[0];
  const repriced = structuredClone(data); repriced.futures.quotes[0].probability = .17;
  assert.notEqual(futuresKey(data), futuresKey(repriced));
  const updated = projectResult(repriced, raw).teams[0];
  assert.equal(first.champion, .1); assert.equal(updated.champion, .17);
  assert.equal(updated.jointCounts, raw.teams[0].jointCounts);
  repriced.futures.quotes[0].quoteAsOf = '2026-12-05T18:30:00Z';
  assert.equal(futuresKey(repriced), futuresKey({ ...repriced, futures: { ...repriced.futures, capturedAt: 'later' } }));
});

test('quoted baseline precision stops at the reference floor, and forced scenarios use calibrated uncertainty', () => {
  const data = dataFixture([{ metric: 'champion', probability: .1 }]);
  const raw = resultFixture(countsFixture().map(count => count * 2));
  const plan = anchoredSamplingPlan(data, raw, { baseline: raw, team: 'BUF', metric: 'champion' });
  assert.equal(plan.done, true); assert.equal(plan.reason, 'market'); assert.equal(plan.interval, null);
  const conditional = anchoredSamplingPlan(data, raw, { baseline: raw, picks: { g: 'BUF' }, team: 'BUF', metric: 'champion' });
  assert.equal(conditional.interval.method, 'calibrated-delta');
  assert.equal(conditional.interval.samples, raw.iterations);
});

test('legacy snapshots without futures preserve raw output exactly', () => {
  const data = dataFixture(); delete data.futures;
  const raw = resultFixture();
  assert.equal(projectResult(data, raw), raw);
  assert.equal(estimateFor(raw.teams[0], 'seed2', raw.iterations).source, 'model');
  assert.equal(fitMarketPrior(Array(24).fill(0), [{ metric: 'playoff', probability: .6 }]).status, 'pending');
});
