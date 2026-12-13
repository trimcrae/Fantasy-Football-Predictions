import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFirstSeedCounter, createSimulator } from '../engine.mjs';

function compare(data, seed, batches, teamIds = data.teams.map(team => team.id)) {
  const simulator = createSimulator(data, { seed, trackImpacts: false });
  const counters = teamIds.map(focusTeam => [focusTeam, createFirstSeedCounter(data, { seed, focusTeam })]);
  for (const count of batches) {
    const result = simulator.run(count);
    for (const [team, counter] of counters) {
      assert.equal(counter.run(count), result.teams.find(row => row.id === team).bye,
        `${team} after ${result.iterations} seasons with seed ${seed}`);
    }
  }
}

test('first seed counter matches the full league simulator across incremental batches', () => {
  const data = JSON.parse(readFileSync(new URL('../data/latest.json', import.meta.url)));
  compare(data, 20261205, [0, 1, 79, 920, 0, 1000]);
  compare(data, 1374772829, [3, 997], ['BUF', 'GB']);
});

// Interleave divisions so division winners can appear in a different order
// than the divisions themselves. Clubs play different numbers of games.
const teams = ['BUF', 'KC', 'MIA', 'DEN', 'PIT', 'GB'].map((id, i) => ({
  id, conference: id === 'GB' ? 'NFC' : 'AFC', division: ['East', 'West', 'East', 'West', 'North', 'North'][i],
}));
const games = [
  ['BUF', 'MIA'], ['MIA', 'BUF'], ['DEN', 'KC'], ['PIT', 'KC'], ['GB', 'DEN'],
  ['KC', 'BUF'], ['PIT', 'MIA'], ['GB', 'PIT'], ['MIA', 'DEN'], ['BUF', 'GB'],
].map(([home, away], i) => ({ id: `g${i}`, home, away, status: i < 2 ? 'final' : 'scheduled',
  homeScore: 20, awayScore: 17, tieProbability: .25, homeWinProbability: .45 }));

test('the same sampled games resolve ties within divisions and across divisions', () => {
  compare({ teams, games }, 0, [1, 9, 90, 900, 4000]);
});

test('deep random ties and completed seasons use the same ranking rules as the full simulator', () => {
  const tied = games.map(game => ({ ...game, status: 'final', homeScore: 14, awayScore: 14 }));
  compare({ teams, games: tied }, 12345, [1, 4, 99]);
  const scored = games.map(game => ({ ...game, status: 'final' }));
  compare({ teams, games: scored }, 12345, [1, 4, 99]);
});
