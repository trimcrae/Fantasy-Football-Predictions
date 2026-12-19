import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSimulator, titleThresholds } from '../engine.mjs';

function adjusted(data, focusTeam, pointOffset, status = 'accepted') {
  return { ...data, model: { ...data.model, titleCalibration: { status, focusTeam, pointOffset } } };
}

function regularSeason(result) {
  return result.teams.map(({ id, expectedWins, playoff, division, bye, seeds }) =>
    ({ id, expectedWins, playoff, division, bye, seeds }));
}

function compareThresholds(data, focusTeam, seed, samples) {
  const thresholds = titleThresholds(data, { focusTeam, seed, samples });
  assert.ok(thresholds instanceof Float64Array);
  assert.equal(thresholds.length, samples);
  const simulate = snapshot => createSimulator(snapshot, { focusTeam, seed, trackImpacts: false }).run(samples);
  const base = simulate(data);
  const baseline = base.teams.find(row => row.id === focusTeam);
  assert.equal(thresholds.filter(Number.isFinite).length / samples, baseline.playoff);
  assert.equal(thresholds.filter(x => x <= 0).length / samples, baseline.champion);
  for (const offset of [-4, -1.5, 2.75, 4]) {
    const result = simulate(adjusted(data, focusTeam, offset));
    const row = result.teams.find(team => team.id === focusTeam);
    assert.equal(row.champion, thresholds.filter(x => x <= offset).length / samples);
    assert.deepEqual(regularSeason(result), regularSeason(base));
    assert.equal(result.teams.reduce((sum, team) => sum + Math.round(team.champion * samples), 0), samples);
    for (const team of result.teams) {
      assert.ok(team.champion <= team.conference && team.conference <= team.playoff);
      assert.equal(team.jointCounts.reduce((total, n, i) => i % 3 === 2 ? total + n : total, 0) / samples,
        team.champion);
    }
  }
  return thresholds;
}

test('the same playoff draw thresholds predict AFC and NFC champion counts through reseeding and the neutral final', () => {
  const data = JSON.parse(readFileSync(new URL('../data/latest.json', import.meta.url)));
  compareThresholds(data, 'BUF', 20261205, 1200);
  compareThresholds(data, 'CHI', 0, 1200);
});

test('a title offset leaves inferred game odds alone and cannot undo a missed playoff berth', () => {
  const teams = ['BUF', 'NE', 'NYJ', 'MIA', 'OTHER', 'GB'].map((id, i) =>
    ({ id, division: 'East', conference: i === 5 ? 'NFC' : 'AFC', rating: i - 2 }));
  const games = teams.slice(1, 5).map(({ id }, index) => ({
    id: 'g' + index, home: 'BUF', away: id, status: 'scheduled',
  }));
  const data = { teams, games, model: { homeFieldPoints: 2.1, spreadSigma: 10, tieProbability: .08 } };
  const thresholds = compareThresholds(data, 'BUF', 1234, 1300);
  assert.ok(thresholds.includes(Infinity));
  assert.ok(thresholds.some(t => t < -1) && thresholds.some(t => t > 1 && t < Infinity));
  const original = createSimulator(data).run(100);
  assert.deepEqual(createSimulator(adjusted(data, 'BUF', 4, 'infeasible')).run(100), original);
  const noFinal = { ...data, teams: teams.slice(0, 5) };
  assert.deepEqual([...titleThresholds(noFinal, { samples: 2 })], [Infinity, Infinity]);
  assert.throws(() => titleThresholds(data, { focusTeam: 'unknown' }), /Unknown team/);
  assert.throws(() => titleThresholds(data, { samples: -1 }), /sample/);
});

test('neutral finals keep each iteration aligned and never use home-field points', () => {
  const teams = ['BUF', 'CHI'].map((id, i) => ({ id, division: 'East', conference: i ? 'NFC' : 'AFC', rating: i }));
  const data = { teams, games: [], model: { homeFieldPoints: 25, spreadSigma: 12 } };
  for (const focusTeam of ['BUF', 'CHI']) {
    const options = { focusTeam, seed: 8, samples: 120 };
    const thresholds = titleThresholds(data, options);
    assert.deepEqual(thresholds, titleThresholds({ ...data, model: { ...data.model, homeFieldPoints: 0 } }, options));
    const simulator = createSimulator(adjusted(data, focusTeam, 1.75), options);
    let wins = 0;
    for (const threshold of thresholds) {
      const { teams, iterations } = simulator.run(1);
      if (threshold <= 1.75) wins++;
      assert.equal(teams.find(team => team.id === focusTeam).champion, wins / iterations);
    }
  }
});
