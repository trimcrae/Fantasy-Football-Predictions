import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSimulator, firstSeedThresholds, randomAt } from '../engine.mjs';

function shifted(data, focusTeam, gameIds, shift) {
  return { ...data, games: data.games.map(game => {
    if (!gameIds.includes(game.id) || shift === 0) return game;
    const p = game.homeWinProbability;
    const odds = p / (1 - p) * Math.exp(game.home === focusTeam ? shift : -shift);
    return { ...game, homeWinProbability: odds === Infinity ? 1 : odds / (1 + odds) };
  }) };
}

function compare(data, focusTeam, seed, gameIds, samples) {
  const thresholds = firstSeedThresholds(data, { focusTeam, seed, gameIds, samples });
  assert.ok(thresholds instanceof Float64Array);
  assert.equal(thresholds.length, samples);
  assert.ok(!thresholds.some(Number.isNaN));
  for (const shift of [-Infinity, -4, -.78, 0, .25, 3, Infinity]) {
    const simulator = createSimulator(shifted(data, focusTeam, gameIds, shift), { seed, focusTeam, trackImpacts: false });
    const result = simulator.run(samples).teams.find(row => row.id === focusTeam);
    const byes = thresholds.filter(x => x !== Infinity && x <= shift).length;
    assert.equal(result.bye, byes / samples, `${focusTeam} with log odds shift ${shift}`);
  }
  return thresholds;
}

test('first-seed thresholds reproduce league standings with adjustable home and road odds', () => {
  const data = JSON.parse(readFileSync(new URL('../data/latest.json', import.meta.url)));
  for (const [focusTeam, seed] of [['BUF', 20261205], ['SF', 0]]) {
    const gameIds = data.games.filter(game => game.status !== 'final' && [game.home, game.away].includes(focusTeam)
      && game.homeWinProbability > 0 && game.homeWinProbability < 1).map(game => game.id);
    compare(data, focusTeam, seed, gameIds, 600);
  }
});

const teams = ['BUF', 'MIA', 'DEN', 'CHI'].map((id, i) =>
  ({ id, conference: i < 3 ? 'AFC' : 'NFC', division: i < 2 ? 'East' : 'West' }));

test('first-seed thresholds preserve fixed games, ties, tiebreak draws and unreachable byes', () => {
  const games = [['BUF', 'MIA'], ['DEN', 'BUF'], ['MIA', 'BUF'], ['CHI', 'BUF'], ['DEN', 'MIA'], ['MIA', 'DEN']]
    .map(([home, away], i) => ({ id: 'g' + i, home, away, status: 'scheduled',
      homeWinProbability: .3 + i / 10, tieProbability: .25 }));
  const data = { teams, games };
  const original = structuredClone(data);
  const gameIds = ['g0', 'g1'];
  const thresholds = compare(data, 'BUF', 114, gameIds, 2000);
  assert.ok(thresholds.includes(-Infinity) && thresholds.includes(Infinity) && thresholds.some(Number.isFinite));
  assert.deepEqual(data, original);
  assert.ok(!compare(data, 'BUF', 114, [], 100).some(Number.isFinite));
  assert.throws(() => firstSeedThresholds(data, { samples: -1 }), /sample/);
  assert.throws(() => firstSeedThresholds(data, { focusTeam: 'unknown' }), /Unknown team/);
});

test('each individual draw uses the home comparison and gives equality to the away team', () => {
  const seed = 14, samples = 250;
  const data = { teams: teams.slice(0, 2), games: [{ id: 'game', home: 'BUF', away: 'MIA',
    status: 'scheduled', tieProbability: 0, homeWinProbability: randomAt(seed, 0, 0) }] };
  for (const focusTeam of ['BUF', 'MIA']) {
    const options = { focusTeam, seed, samples, gameIds: ['game'] };
    const thresholds = firstSeedThresholds(data, options);
    assert.equal(thresholds[0] <= 0, focusTeam === 'MIA');
    for (const shift of [-1.5, 0, 1.5]) {
      const simulator = createSimulator(shifted(data, focusTeam, options.gameIds, shift), options);
      let byes = 0;
      for (const threshold of thresholds) {
        if (threshold <= shift) byes++;
        const result = simulator.run(1);
        assert.equal(result.teams.find(row => row.id === focusTeam).bye, byes / result.iterations);
      }
    }
  }
});
