import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator } from '../engine.mjs';
import { precisionInterval, probabilityInterval, samplingPolicy, samplingPlan,
  differenceInterval, formatProbability, rootingRefinementPlan, Z95 } from '../precision.mjs';

const estimate = (p, n) => ({ iterations: n, teams: [{ id: 'BUF', playoff: p, division: p, bye: p, champion: p }] });

test('Wilson interval matches a known binomial result and is symmetric', () => {
  const interval = precisionInterval(50, 100);
  assert.ok(Math.abs(interval.low - 0.4038315303659956) < 1e-12);
  assert.ok(Math.abs(interval.high - 0.5961684696340044) < 1e-12);
  const a = precisionInterval(2, 100), b = precisionInterval(98, 100);
  assert.ok(Math.abs(a.low + b.high - 1) < 1e-12);
  assert.ok(Math.abs(a.high + b.low - 1) < 1e-12);
});

test('zero observations retain an upper bound; all observations retain a lower bound', () => {
  const zero = precisionInterval(0, 20000), all = precisionInterval(20000, 20000);
  assert.equal(zero.low, 0);
  assert.ok(Math.abs(zero.high - Z95 * Z95 / (20000 + Z95 * Z95)) < 1e-15);
  assert.equal(all.high, 1);
  assert.ok(all.low < 1 && all.low > 0.999);
  assert.equal(precisionInterval(0, 0).estimate, null);
  assert.equal(formatProbability(0, 0), '—');
  assert.throws(() => precisionInterval(101, 100), RangeError);
});

test('probability roundoff reconstructs exact counts and never asserts zero/100', () => {
  assert.equal(probabilityInterval(7 / 300, 300).successes, 7);
  assert.match(formatProbability(0, 20000), /^<0\.0/);
  assert.match(formatProbability(1, 20000), /^>99\.9/);
  assert.match(formatProbability(1 / 1000000, 1000000), /0\.0001%/);
  assert.equal(formatProbability(0.5, 20000), '50%');
  assert.ok(!formatProbability(0.999999, 1000000).startsWith('100'));
});

test('Auto and High adapt beyond initial20k to their absolute precision targets', () => {
  for (const mode of ['auto', 'high']) {
    const policy = samplingPolicy(mode);
    const plan = samplingPlan(estimate(0.5, 20000), { team: 'BUF', mode });
    assert.equal(plan.done, false);
    assert.ok(plan.target > 20000 && plan.target <= policy.max);
    assert.ok(probabilityInterval(0.5, plan.target).radius <= policy.targetRadius + 1e-8);
    assert.equal(samplingPlan(estimate(0.5, plan.target + 10), { team: 'BUF', mode }).done, true);
  }
});

test('zero/all observations stop at a finite tail bound instead of seeking impossible hits', () => {
  for (const p of [0, 1]) for (const mode of ['auto', 'high']) {
    const first = samplingPlan(estimate(p, 20000), { team: 'BUF', mode });
    assert.equal(first.reason, 'boundary');
    assert.ok(first.target < first.max);
    const finished = samplingPlan(estimate(p, first.target), { team: 'BUF', mode });
    assert.equal(finished.done, true);
    assert.ok(finished.interval.radius <= samplingPolicy(mode).boundaryTarget + 1e-14);
  }
});

test('observed rare events receive extra samples and respect the automatic cap', () => {
  const plan = samplingPlan(estimate(1 / 20000, 20000), { team: 'BUF' });
  assert.equal(plan.reason, 'rare-events');
  assert.equal(plan.target, 500000);
  assert.equal(plan.required, 2000000);
  const finished = samplingPlan(estimate(25 / 500000, 500000), { team: 'BUF' });
  assert.equal(finished.done, true);
  assert.equal(finished.reason, 'limit');
  assert.equal(finished.precisionMet, false);
});

test('an explicit keep-sampling minimum raises the budget without throwing away samples', () => {
  const plan = samplingPlan(estimate(0.5, 500000), { team: 'BUF', minimum: 600000 });
  assert.equal(plan.done, false);
  assert.equal(plan.reason, 'requested');
  assert.equal(plan.target, 600000);
  assert.equal(plan.max, 600000);
});

test('comparison intervals use each baseline sample size and tolerate shared draws', () => {
  const mismatched = differenceInterval(0.6, 100000, 0.5, 1000);
  const matched = differenceInterval(0.6, 100000, 0.5, 100000);
  assert.equal(mismatched.matchedSamples, false);
  assert.equal(mismatched.firstSamples, 100000);
  assert.equal(mismatched.secondSamples, 1000);
  assert.ok(mismatched.high - mismatched.low > matched.high - matched.low);
  assert.ok(mismatched.low < 0.1 && mismatched.high > 0.1);
  assert.equal(differenceInterval(0.5, 0, 0.5, 1000), null);
});

test('sparse conditional outcome buckets trigger direct branch refinement', () => {
  const plan = rootingRefinementPlan({ homePlayoff: 0.5, awayPlayoff: 0.2,
    homeSamples: 99990, awaySamples: 10 });
  assert.equal(plan.needsRefinement, true);
  assert.equal(plan.reason, 'sparse-outcome');
  assert.equal(plan.iterationsPerBranch, 20000);
  assert.equal(rootingRefinementPlan({ homeSamples: 20000, awaySamples: 0 }).reason, 'missing-outcome');
});

test('stacking rare fixed picks still produces a full fresh conditional sample', () => {
  const teams = ['A', 'B', 'C', 'D'].map((id, i) => ({ id, conference: 'AFC', division: i < 2 ? 'East' : 'West', rating: 0 }));
  const games = [
    { id: 'one', home: 'A', away: 'B', homeWinProbability: 0.00001 },
    { id: 'two', home: 'C', away: 'D', homeWinProbability: 0.00001 },
    { id: 'three', home: 'A', away: 'D', homeWinProbability: 0.5 },
  ].map(game => ({ ...game, status: 'scheduled', tieProbability: 0 }));
  const sim = createSimulator({ teams, games }, { picks: { one: 'A', two: 'C' }, focusTeam: 'A' });
  sim.run(100);
  const result = sim.run(100);
  assert.equal(result.iterations, 200);
  assert.equal(result.impacts[0].homeSamples + result.impacts[0].awaySamples, 200);
  assert.ok(result.teams.find(row => row.id === 'A').expectedWins >= 1);
  assert.equal(result.teams.find(row => row.id === 'C').expectedWins, 1);
  assert.equal(result.teams.find(row => row.id === 'B').expectedWins, 0);
});
