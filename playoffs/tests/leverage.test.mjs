import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator } from '../engine.mjs';
import { createLeverageJob, projectLeverageResult, snapshotKey, scenarioKey, leverageKey } from '../leverage.mjs';

function fixture() {
  return { season: 2026, generatedAt: '2026-12-05T12:00:00Z',
    model: { tieProbability: 0, homeFieldPoints: 1.5, spreadSigma: 13.5 },
    teams: ['A', 'B', 'C', 'D'].map((id, index) => ({ id, conference: 'AFC',
      division: index < 2 ? 'East' : 'West', rating: 0 })),
    games: [
      { id: 'target', week: 13, home: 'A', away: 'B', status: 'scheduled', homeWinProbability: 0.999999, tieProbability: 0 },
      { id: 'other', week: 13, home: 'C', away: 'D', status: 'scheduled', homeWinProbability: 0.000001, tieProbability: 0 },
      { id: 'final', week: 12, home: 'A', away: 'D', status: 'final', homeScore: 0, awayScore: 30 },
    ] };
}

test('snapshot keys reflect ratings, probabilities, actual scores, and season changes', () => {
  const original = fixture(), key = snapshotKey(original);
  for (const change of [
    value => value.teams[0].rating++, value => value.games[0].homeWinProbability = 0.6,
    value => value.games[2].homeScore = 35, value => value.season++,
  ]) {
    const updated = structuredClone(original); change(updated);
    assert.notEqual(snapshotKey(updated), key);
  }
  assert.equal(snapshotKey({ games: original.games, teams: original.teams, model: original.model,
    generatedAt: original.generatedAt, season: original.season }), key);
});

test('scenario keys are canonical, seed-aware, and ignore ineffective final picks', () => {
  const data = fixture();
  assert.equal(scenarioKey(data, { target: 'A', other: 'C' }), scenarioKey(data, { other: 'C', target: 'A' }));
  assert.equal(scenarioKey(data, { final: 'A' }), scenarioKey(data, {}));
  assert.notEqual(scenarioKey(data, {}, 1), scenarioKey(data, {}, 2));
  assert.notEqual(scenarioKey(data, { other: 'C' }), scenarioKey(data, { other: 'D' }));
  assert.equal(leverageKey(data, { gameId: 'target', picks: { target: 'A', other: 'C' } }),
    leverageKey(data, { gameId: 'target', picks: { target: 'B', other: 'C' } }));
});

test('display-only live clocks and fetch timestamps retain cached samples', () => {
  const first = fixture();
  first.games[0].status = 'in_progress';
  first.games[0].live = { homeScore: 7, awayScore: 3, clock: '5:30', fetchedAt: '2026-12-05T12:00:00Z' };
  const next = structuredClone(first);
  next.generatedAt = '2026-12-05T12:01:00Z';
  next.liveAsOf = '2026-12-05T12:01:00Z';
  next.games[0].live.clock = '5:00';
  next.games[0].live.fetchedAt = '2026-12-05T12:01:00Z';
  assert.equal(snapshotKey(first), snapshotKey(next));
  next.games[0].live.homeScore = 14;
  assert.notEqual(snapshotKey(first), snapshotKey(next));
});

test('each direct branch gets the full sample, including an almost impossible away win', () => {
  const job = createLeverageJob(fixture(), { gameId: 'target', picks: { other: 'C' }, seed: 42 });
  const result = job.run(200);
  assert.equal(result.homeResult.iterations, 200);
  assert.equal(result.awayResult.iterations, 200);
  assert.equal(result.iterationsPerBranch, 200);
  for (const branch of [result.homeResult, result.awayResult]) {
    assert.equal(branch.teams.find(team => team.id === 'C').expectedWins, 1);
    assert.deepEqual(branch.impacts, []);
    assert.equal(branch.teams.find(team => team.id === 'A').losses, 1);
  }
  assert.equal(result.homeResult.teams.find(team => team.id === 'A').expectedWins, 1);
  assert.equal(result.awayResult.teams.find(team => team.id === 'A').expectedWins, 0);
  assert.equal(result.awayResult.teams.find(team => team.id === 'B').expectedWins, 1);
});

test('team rows orient if-win/if-lose to each team, including the away club', () => {
  const result = createLeverageJob(fixture(), { gameId: 'target', picks: { other: 'C' } }).run(100);
  for (const teamId of ['A', 'B']) {
    const row = result.rows.find(row => row.teamId === teamId && row.goal === 'division');
    assert.equal(row.ifWin, 1);
    assert.equal(row.ifLose, 0);
    assert.equal(row.swing, 1);
    assert.equal(row.winSamples, 100);
    assert.ok(row.winInterval.low < 1 && row.loseInterval.high > 0);
    assert.ok(row.swingInterval.low < 1);
  }
  assert.equal(result.rows.length, 8);
  assert.doesNotThrow(() => JSON.stringify(result));
});

test('both branch accumulators resume reproducibly without discarding earlier samples', () => {
  const data = fixture();
  const job = createLeverageJob(data, { gameId: 'target', seed: 713 });
  job.run(40);
  assert.deepEqual(job.run(60), createLeverageJob(data, { gameId: 'target', seed: 713 }).run(100));
});

test('locked-game override is explicit, preserves other picks, and never mutates input', () => {
  const data = fixture(), picks = { target: 'A', other: 'C', final: 'A' };
  assert.throws(() => createLeverageJob(data, { gameId: 'target', picks }), /locked/);
  const overridden = createLeverageJob(data, { gameId: 'target', picks, allowOverride: true }).run(100);
  const ordinary = createLeverageJob(data, { gameId: 'target', picks: { other: 'C' } }).run(100);
  assert.deepEqual(overridden, ordinary);
  assert.deepEqual(picks, { target: 'A', other: 'C', final: 'A' });
  assert.throws(() => createLeverageJob(data, { gameId: 'final', allowOverride: true }), /Completed game/);
});

test('disabling impact aggregation leaves all team probabilities and seeded outcomes unchanged', () => {
  const data = fixture();
  const options = { seed: 1234, focusTeam: 'A' };
  const ordinary = createSimulator(data, options).run(200);
  const compact = createSimulator(data, { ...options, trackImpacts: false }).run(200);
  assert.deepEqual(ordinary.teams, compact.teams);
  assert.equal(ordinary.deepTiebreakRate, compact.deepTiebreakRate);
  assert.deepEqual(compact.impacts, []);
});

test('zero-sample and malformed requests do not manufacture estimates', () => {
  const job = createLeverageJob(fixture(), { gameId: 'target' });
  assert.equal(job.run(0).rows[0].ifWin, null);
  assert.throws(() => job.run(-1), RangeError);
  assert.throws(() => createLeverageJob(fixture(), { gameId: 'absent' }), /Unknown leverage game/);
});

test('futures-only updates preserve live and saved conditional branches without new simulations', () => {
  const data = fixture();
  data.futures = { schemaVersion: 1, season: 2026, quotes: [{ teamId: 'A', metric: 'bye', probability: .2 }] };
  const job = createLeverageJob(data, { gameId: 'target', seed: 7 });
  const first = job.run(200);
  assert.equal(first.raw.baseline.iterations, 0, 'conditional branches do not simulate an unused baseline');
  const rawHome = first.raw.homeResult, rawAway = first.raw.awayResult;
  const updatedData = { ...data, futures: { ...data.futures, quotes: [{ ...data.futures.quotes[0], probability: .6 }] } };
  job.updateFutures(updatedData.futures);
  const updated = job.run(0);
  assert.equal(updated.iterationsPerBranch, 200);
  assert.deepEqual(updated.raw.homeResult, rawHome); assert.deepEqual(updated.raw.awayResult, rawAway);
  const before = first.rows.find(row => row.teamId === 'A' && row.goal === 'bye');
  const after = updated.rows.find(row => row.teamId === 'A' && row.goal === 'bye');
  assert.equal(after.ifWin, before.ifWin);
  assert.equal(after.ifLose, before.ifLose);
  assert.equal(after.winEstimate.source, 'conditional-model');
  assert.deepEqual(updated.rows, first.rows);
  const cache = { ...first, raw: { homeResult: { ...rawHome, teams: rawHome.teams.filter(team => ['A', 'B'].includes(team.id)) },
    awayResult: { ...rawAway, teams: rawAway.teams.filter(team => ['A', 'B'].includes(team.id)) } } };
  const reprojected = projectLeverageResult(updatedData, cache, { baseline: first.raw.baseline });
  assert.deepEqual(reprojected.rows, updated.rows);
  assert.equal(snapshotKey(data), snapshotKey(updatedData), 'future prices do not invalidate raw simulation caches');
});
