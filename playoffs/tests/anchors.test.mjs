import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator } from '../engine.mjs';
import { ANCHOR_METRICS, jointMask, fitMarketPrior, projectResult, estimateFor,
  futuresKey, anchoredSamplingPlan, modelEstimateFor } from '../anchors.mjs';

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

test('other eligible unpicked prices remain direct quotes alongside the simulated No. 1 seed', () => {
  const data = dataFixture([{ metric: 'playoff', probability: .65 }, { metric: 'division', probability: .4 },
    { metric: 'bye', probability: .15 }, { metric: 'conference', probability: .25 }, { metric: 'champion', probability: .12 },
    { metric: 'seed2', probability: .1 }, { metric: 'seedLe6', probability: .6 }]);
  const raw = resultFixture(), projected = projectResult(data, raw), row = projected.teams[0];
  assert.equal(row.calibration.status, 'exact');
  for (const quote of data.futures.quotes.filter(q => q.metric !== 'bye')) {
    assert.equal(estimateFor(row, quote.metric, raw.iterations).probability, quote.probability);
    assert.equal(estimateFor(row, quote.metric, raw.iterations).interval, null);
  }
  assert.equal(row.bye, raw.teams[0].bye);
  close(row.seeds.reduce((a, b) => a + b, 0), row.playoff);
  close(row.seeds.slice(0, 4).reduce((a, b) => a + b, 0), row.division);
  assert.equal(raw.teams[0].champion, .14);
});

test('No. 1 is pending before samples, then all aliases and the seed chart use the same unpicked model', () => {
  const metrics = ['bye', 'seed1', 'seedLe1'];
  const data = dataFixture([...metrics.map(metric => ({ metric, probability: .71 })),
    { metric: 'division', probability: .95 }, { metric: 'playoff', probability: .99 }]);
  const pending = projectResult(data, null).teams[0];
  const counts = Array(24).fill(0);
  counts[3] = 15165; counts[6] = 3835; counts[15] = 800; counts[0] = 200;
  const raw = resultFixture(counts), row = projectResult(data, raw).teams[0];
  for (const metric of metrics) {
    assert.equal(estimateFor(pending, metric).probability, null);
    const estimate = estimateFor(row, metric, raw.iterations);
    assert.equal(estimate.probability, .75825);
    assert.equal(estimate.source, 'model');
    assert.equal(estimate.anchor, null);
    assert.equal(estimate.interval.successes, 15165);
    assert.equal(row.coherentEstimates[metric].probability, .75825);
    const plan = anchoredSamplingPlan(data, raw, { team: 'BUF', metric });
    assert.equal(plan.source, 'model');
    assert.equal(plan.interval.successes, 15165);
    assert.ok(!plan.done && plan.target > raw.iterations);
  }
  assert.equal(row.bye, .75825);
  assert.equal(row.seedCdf[0], .75825);
  assert.equal(row.seeds[0], .75825);
  assert.equal(row.coherentSeeds[0], .75825);
  close(row.coherentSeeds.reduce((sum, p) => sum + p, 0), row.coherentPlayoff);
  close(row.coherentSeeds.slice(0, 4).reduce((sum, p) => sum + p, 0), row.division);
  assert.equal(data.futures.quotes[0].probability, .71);
});

test('unpicked teams share one No. 1 seed per conference despite conflicting prices and missing quotes', () => {
  const data = dataFixture([{ metric: 'bye', probability: .85 }, { metric: 'seed2', probability: 1 },
    { metric: 'bye', teamId: 'T1', probability: .65 }, { metric: 'seedLe1', teamId: 'T16', probability: .8 }]);
  const raw = createSimulator(data, { seed: 3, trackImpacts: false }).run(500);
  const { teams } = projectResult(data, raw);
  for (const conference of ['AFC', 'NFC']) {
    const members = data.teams.filter(t => t.conference === conference).map(t => t.id);
    const rows = teams.filter(row => members.includes(row.id));
    close(rows.reduce((sum, row) => sum + row.bye, 0), 1);
    for (const row of rows) {
      assert.equal(row.bye, raw.teams.find(t => t.id === row.id).bye);
      const seeds = row.coherentSeeds || row.seeds;
      assert.equal(seeds[0], row.bye);
      close(seeds.reduce((sum, p) => sum + p, 0), row.coherentPlayoff ?? row.playoff);
    }
  }
});

test('a fitted No.1 input model labels its anchor without changing conditional season frequencies', () => {
  const data = dataFixture([{ metric: 'bye', probability: .58, ticker: 'KXNFL1SEED-AFC26-BUF' }]);
  data.model.firstSeedCalibration = { status: 'accepted', focusTeam: 'BUF', target: .58 };
  const raw = resultFixture(), row = projectResult(data, raw, { baseline: raw, picks: { g: 'BUF' } }).teams[0];
  for (const metric of ['bye', 'seed1', 'seedLe1']) {
    close(row.estimates[metric].probability, modelEstimateFor(raw.teams[0], metric, raw.iterations).probability);
    assert.equal(row.estimates[metric].source, 'conditional-market-model');
    assert.equal(row.estimates[metric].anchor.ticker, 'KXNFL1SEED-AFC26-BUF');
    assert.equal(row.estimates[metric].effectiveSamples, raw.iterations);
  }
  assert.equal(row.estimates.division.source, 'conditional-model');
  assert.deepEqual(row.jointCounts, raw.teams[0].jointCounts);
  data.futures.quotes[0].probability = .55;
  const stale = projectResult(data, raw, { baseline: raw, picks: { g: 'BUF' } }).teams[0];
  assert.equal(stale.estimates.bye.source, 'conditional-model', 'a changed target must be fitted before it can label the scenario');
});

test('a joint fit labels only individually matched quotes, independent of the selected team', () => {
  const data = dataFixture([{ metric: 'bye', probability: .58 }, { teamId: 'T1', metric: 'bye', probability: .45 }]);
  data.model.firstSeedCalibration = { status: 'joint', focusTeam: null, byTeam: {
    BUF: { status: 'accepted', target: .58, training: { probability: .58 } },
    T1: { status: 'compromise', target: .45, training: { probability: .42 } },
  } };
  const raw = resultFixture();
  raw.teams.push({ ...raw.teams[0], id: 'T1' });
  for (const focusTeam of ['BUF', 'T1']) {
    const priced = projectResult(data, raw, { focusTeam });
    assert.equal(priced.teams[0].bye, raw.teams[0].bye);
    assert.equal(priced.teams[1].bye, raw.teams[1].bye);
    const picked = projectResult(data, raw, { focusTeam, baseline: raw, picks: { g: 'BUF' } });
    assert.equal(picked.teams[0].estimates.bye.source, 'conditional-market-model');
    assert.equal(picked.teams[1].estimates.bye.source, 'conditional-model');
    assert.equal(picked.teams[1].estimates.bye.anchor, null);
    assert.equal(picked.teams[1].bye, raw.teams[1].bye);
  }
});

test('conditional scenarios preserve game-model frequencies instead of transporting futures priors', () => {
  const data = dataFixture([{ metric: 'playoff', probability: .6 }, { metric: 'champion', probability: .1 }]);
  const raw = resultFixture();
  const result = projectResult(data, raw, { baseline: raw, picks: { g: 'BUF' } });
  const row = result.teams[0];
  close(row.playoff, raw.teams[0].playoff); close(row.champion, raw.teams[0].champion);
  assert.equal(row.estimates.champion.source, 'conditional-model');
  assert.equal(row.estimates.champion.interval.successes, 1400);
  assert.equal(row.estimates.champion.samples, 10000);
  assert.equal(row.estimates.champion.effectiveSamples, 10000);
  assert.equal(row.estimates.champion.baselineSamples, 0);
  assert.equal(row.estimates.champion.anchor, null);
});

test('conditional model preserves seed CDF, division, bye, and title nesting', () => {
  const data = dataFixture([{ metric: 'playoff', probability: .6 }, { metric: 'division', probability: .3 },
    { metric: 'bye', probability: .08 }, { metric: 'conference', probability: .2 }, { metric: 'champion', probability: .1 }]);
  const counts = countsFixture(); counts[0] -= 2000; counts[3] += 1000; counts[5] += 1000;
  const baseline = resultFixture(), conditional = resultFixture(counts);
  const row = projectResult(data, conditional, { baseline, picks: { g: 'BUF' } }).teams[0];
  assert.ok(row.champion <= row.conference && row.conference <= row.playoff);
  assert.ok(row.bye <= row.division && row.division <= row.playoff);
  close(row.bye, row.seeds[0]); close(row.playoff, row.seeds.reduce((a, b) => a + b, 0));
  for (let index = 1; index < 7; index++) assert.ok(row.seedCdf[index] >= row.seedCdf[index - 1]);
  for (const metric of ANCHOR_METRICS) {
    const estimate = row.estimates[metric];
    close(estimate.probability, modelEstimateFor(conditional.teams[0], metric, conditional.iterations).probability);
    assert.ok(estimate.interval.low <= estimate.probability && estimate.probability <= estimate.interval.high);
    assert.equal(estimate.effectiveSamples, conditional.iterations);
  }
});

test('finite-sample zeros retain a Wilson bound without adding phantom outcome counts', () => {
  const data = dataFixture([{ metric: 'playoff', probability: 1 }]);
  const zeros = Array(24).fill(0); zeros[0] = 20000;
  const result = projectResult(data, resultFixture(zeros), { baseline: resultFixture(), picks: { g: 'T1' } });
  const estimate = result.teams[0].estimates.playoff;
  assert.equal(estimate.probability, 0);
  assert.ok(estimate.interval.high > 0);
  assert.equal(estimate.exact, undefined);
  assert.equal(estimate.effectiveSamples, 20000);
  assert.equal(result.iterations, 20000);
});

test('model estimates recover raw counts from a row displaying exact market quotes', () => {
  const data = dataFixture([{ metric: 'playoff', probability: .6 }, { metric: 'champion', probability: .1 }]);
  const raw = resultFixture();
  const marketRow = projectResult(data, raw).teams[0];
  assert.equal(marketRow.playoff, .6);
  const model = modelEstimateFor(marketRow, 'playoff', raw.iterations);
  assert.equal(model.probability, .7); assert.equal(model.interval.successes, 7000);
  assert.equal(model.samples, 10000); assert.equal(model.source, 'model');
  assert.equal(modelEstimateFor(marketRow, 'champion').probability, .14);
});

test('hosting uses its own bracket counts while other unpicked goals keep their market quotes', () => {
  const data = dataFixture([{ metric: 'bye', probability: .15 }, { metric: 'conference', probability: .25 },
    { metric: 'champion', probability: .12 }, { metric: 'hostConference', probability: .99 }]);
  const raw = resultFixture();
  Object.assign(raw.teams[0], { hostConference: .57, hostConferenceCount: 5730 });
  const row = projectResult(data, raw).teams[0];
  assert.equal(ANCHOR_METRICS.includes('hostConference'), false);
  assert.equal(row.hostConference, .573, 'exact hosting count wins over a rounded raw field');
  assert.equal(row.bye, .1); assert.equal(row.conference, .25); assert.equal(row.champion, .12);
  const estimate = estimateFor(row, 'hostConference', raw.iterations);
  assert.equal(estimate.source, 'model'); assert.equal(estimate.anchor, null);
  assert.equal(estimate.interval.successes, 5730); assert.equal(estimate.samples, 10000);
  assert.equal(modelEstimateFor(row, 'hostConference').probability, .573);
  assert.equal(estimateFor(raw.teams[0], 'hostConference').probability, .573);
  const plan = anchoredSamplingPlan(data, raw, { team: 'BUF', metric: 'hostConference' });
  assert.equal(plan.source, 'model'); assert.notEqual(plan.reason, 'market');
});

test('conditional hosting remains a separate model estimate with valid joint counts', () => {
  const data = dataFixture([{ metric: 'conference', probability: .99 }]);
  const baseline = resultFixture(), raw = resultFixture();
  Object.assign(baseline.teams[0], { hostConference: .573, hostConferenceCount: 5730 });
  Object.assign(raw.teams[0], { hostConference: .387, hostConferenceCount: 3870 });
  const row = projectResult(data, raw, { baseline, picks: { g: 'T1' } }).teams[0];
  assert.equal(row.hostConference, .387);
  const estimate = estimateFor(row, 'hostConference', raw.iterations);
  assert.equal(estimate.source, 'conditional-model'); assert.equal(estimate.interval.successes, 3870);
  assert.equal(estimate.effectiveSamples, 10000); assert.equal(estimate.anchor, null);
  assert.equal(row.coherentEstimates.hostConference.probability, .387);
  delete raw.teams[0].hostConferenceCount;
  assert.equal(modelEstimateFor(raw.teams[0], 'hostConference').probability, .387,
    'a valid raw hosting probability remains usable without a separate count');
});

test('old cached rows have unknown hosting rather than a fabricated zero', () => {
  const data = dataFixture([{ metric: 'conference', probability: .25 }]);
  const raw = resultFixture();
  assert.equal(modelEstimateFor(raw.teams[0], 'hostConference', raw.iterations).probability, null);
  assert.equal(estimateFor(raw.teams[0], 'hostConference', raw.iterations).probability, null);
  for (const picks of [{}, { g: 'T1' }]) {
    const row = projectResult(data, raw, { baseline: raw, picks }).teams[0];
    assert.equal(row.hostConference, null);
    const estimate = estimateFor(row, 'hostConference', raw.iterations);
    assert.equal(estimate.probability, null); assert.equal(estimate.interval, null);
  }
  Object.assign(raw.teams[0], { hostConference: 0, hostConferenceCount: 0 });
  const zero = estimateFor(raw.teams[0], 'hostConference', raw.iterations);
  assert.equal(zero.probability, 0); assert.ok(zero.interval.high > 0);
  assert.equal(zero.exact, undefined, 'a sampled zero is not a mathematical certificate');
});

test('Bills lose-out seed quote cannot turn a 75% division model into a 12% scenario', () => {
  const data = dataFixture([{ metric: 'division', probability: .99, yesBid: .98, yesAsk: 1 },
    { metric: 'playoff', probability: .995, yesBid: .99, yesAsk: 1 },
    { metric: 'seed6', probability: .015, yesBid: .01, yesAsk: .02 }]);
  const baseline = resultFixture([0,0,0,9325,2673,3358,2272,397,423,935,110,138,304,22,31,4,0,0,4,0,0,4,0,0]);
  const conditional = resultFixture([168,0,0,0,0,0,10,0,2,903,99,129,11612,995,1157,90,16,12,2205,165,203,1930,141,163]);
  const row = projectResult(data, conditional, { baseline, picks: { g: 'T1' } }).teams[0];
  close(row.division, .74535); close(row.seeds[5], .12865); close(row.playoff, .9916);
  assert.equal(row.estimates.division.effectiveSamples, 20000);
  assert.equal(projectResult(data, baseline).teams[0].division, .99);
});

test('conditional forecasts conserve league totals and every division has one winner', () => {
  const data = dataFixture([{ metric: 'playoff', probability: .9 }, { metric: 'division', probability: .99 },
    { metric: 'champion', probability: .8 }]);
  const raw = createSimulator(data, { seed: 3, picks: { g: 'T1' }, focusTeam: 'BUF' }).run(300);
  const result = projectResult(data, raw, { baseline: raw, picks: { g: 'T1' }, focusTeam: 'BUF' });
  for (const conference of ['AFC', 'NFC']) {
    const members = data.teams.filter(team => team.conference === conference);
    const rows = result.teams.filter(row => members.some(team => team.id === row.id));
    close(rows.reduce((sum, row) => sum + row.playoff, 0), 7);
    close(rows.reduce((sum, row) => sum + row.bye, 0), 1);
    close(rows.reduce((sum, row) => sum + row.conference, 0), 1);
    for (const division of new Set(members.map(team => team.division))) {
      close(rows.filter(row => members.find(team => team.id === row.id).division === division)
        .reduce((sum, row) => sum + row.division, 0), 1);
    }
  }
  close(result.teams.reduce((sum, row) => sum + row.champion, 0), 1);
});

test('reduced fixtures do not count wildcard seeds as division winners', () => {
  const data = dataFixture([{ metric: 'division', probability: .99 }]);
  data.teams.forEach((team, index) => { team.division = `D${Math.floor(index % 16 / 8)}`; });
  const raw = createSimulator(data, { seed: 3, picks: { g: 'T1' }, trackImpacts: false }).run(100);
  const result = projectResult(data, raw, { baseline: raw, picks: { g: 'T1' } });
  for (const row of result.teams) {
    const before = raw.teams.find(team => team.id === row.id);
    close(row.division, before.division);
    close(modelEstimateFor(row, 'division', raw.iterations, { divisionSlots: 2 }).probability, before.division);
    close(estimateFor(before, 'division', raw.iterations).probability, before.division);
  }
});

test('unpicked impact branches also retain their conditional game-model frequencies', () => {
  const data = dataFixture([{ metric: 'playoff', probability: .9 }, { metric: 'division', probability: .99 }]);
  const raw = createSimulator(data, { seed: 3, focusTeam: 'BUF' }).run(300);
  const result = projectResult(data, raw, { baseline: raw, focusTeam: 'BUF' });
  const before = raw.impacts[0], after = result.impacts[0];
  for (const side of ['home', 'away']) {
    close(after[`${side}Division`], before[`${side}Division`]);
    assert.equal(after[`${side}Estimates`].division.source, 'conditional-model');
    assert.equal(after[`${side}Estimates`].division.effectiveSamples, after[`${side}Samples`]);
  }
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
  close(conditional.playoff, raw.teams[0].playoff);
});

test('contradictory unpicked prices do not alter conditional model scenarios', () => {
  const data = dataFixture([{ metric: 'playoff', probability: .2, yesBid: .19, yesAsk: .21 },
    { metric: 'champion', probability: .3, yesBid: .29, yesAsk: .31 }]);
  const raw = resultFixture();
  const baseline = projectResult(data, raw).teams[0];
  assert.equal(baseline.playoff, .2); assert.equal(baseline.champion, .3);
  const conditional = projectResult(data, raw, { baseline: raw, picks: { g: 'BUF' } }).teams[0];
  assert.equal(conditional.playoff, raw.teams[0].playoff);
  assert.equal(conditional.estimates.playoff.source, 'conditional-model');
  assert.equal(conditional.calibration.status, 'conditional-model');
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

test('quoted baseline precision stops at its floor, and forced scenarios use actual sample counts', () => {
  const data = dataFixture([{ metric: 'champion', probability: .1 }]);
  const raw = resultFixture(countsFixture().map(count => count * 2));
  const plan = anchoredSamplingPlan(data, raw, { baseline: raw, team: 'BUF', metric: 'champion' });
  assert.equal(plan.done, true); assert.equal(plan.reason, 'market'); assert.equal(plan.interval, null);
  const conditional = anchoredSamplingPlan(data, raw, { baseline: raw, picks: { g: 'BUF' }, team: 'BUF', metric: 'champion' });
  assert.equal(conditional.source, 'conditional-model');
  assert.equal(conditional.interval.successes, 2800);
  assert.equal(conditional.effectiveSamples, raw.iterations);
  assert.equal(conditional.interval.samples, raw.iterations);
});

test('legacy snapshots without futures preserve raw output exactly', () => {
  const data = dataFixture(); delete data.futures;
  const raw = resultFixture();
  assert.equal(projectResult(data, raw), raw);
  assert.equal(estimateFor(raw.teams[0], 'seed2', raw.iterations).source, 'model');
  assert.equal(fitMarketPrior(Array(24).fill(0), [{ metric: 'playoff', probability: .6 }]).status, 'pending');
});
