import test from 'node:test';
import assert from 'node:assert/strict';
import { orderGoalsBySwing, largestImpactGoal } from '../goal-order.mjs';

test('Bills-like seed leverage leads near-certain division and playoff outcomes', () => {
  const rows = [{ goal: 'playoff', swing: .002 }, { goal: 'division', swing: .044 },
    { goal: 'bye', swing: .378 }, { goal: 'champion', swing: .032 }];
  assert.deepEqual(orderGoalsBySwing(rows, ['playoff', 'division', 'bye']), ['bye', 'division', 'playoff']);
});

test('section order uses the current context, absolute swings, and stable ties', () => {
  assert.deepEqual(orderGoalsBySwing([{ goal: 'playoff', swing: -.4 }, { goal: 'bye', swing: .2 }],
    ['playoff', 'division', 'bye']), ['playoff', 'bye', 'division']);
  assert.deepEqual(orderGoalsBySwing([], ['playoff', 'division', 'bye']), ['playoff', 'division', 'bye']);
});

test('automatic goal excludes locked or sparse branches and chooses largest computed effect', () => {
  const impact = { gameId: 'open', homeSamples: 10000, awaySamples: 10000,
    homePlayoff: .99, awayPlayoff: .989, homeDivision: .98, awayDivision: .94,
    homeBye: .8, awayBye: .42, homeChampion: .2, awayChampion: .17 };
  assert.equal(largestImpactGoal({ impacts: [impact] }), 'bye');
  assert.equal(largestImpactGoal({ impacts: [impact] }, { picks: { open: 'BUF' } }), null);
  assert.equal(largestImpactGoal({ impacts: [{ ...impact, awaySamples: 1 }] }), null);
});
