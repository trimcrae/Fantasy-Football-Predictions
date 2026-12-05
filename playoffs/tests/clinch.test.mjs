import test from 'node:test';
import assert from 'node:assert/strict';
import { clinchedOutcomes } from '../clinch.mjs';
import { createSimulator, randomAt } from '../engine.mjs';
import { projectResult, estimateFor } from '../anchors.mjs';
import { formatPercent } from '../format.mjs';

function fixture() {
  const teams = Array.from({ length: 32 }, (_, id) => ({ id: `T${id}`, conference: id < 16 ? 'AFC' : 'NFC',
    division: `D${Math.floor(id % 16 / 4)}`, rating: 0 }));
  const ring = teams.map(team => team.id), games = [];
  for (let round = 0; round < 17; round++) {
    for (let pair = 0; pair < 16; pair++) {
      const home = ring[pair], away = ring[31 - pair];
      const win = [home, away].includes('T0') ? 'T0' : randomAt(123, round, pair) < .5 ? home : away;
      games.push({ id: `r${round}g${pair}`, week: round + 1, home, away,
        status: round < 12 ? 'final' : 'scheduled', homeWinProbability: .5, tieProbability: .005,
        ...(round < 12 ? { homeScore: win === home ? 21 : 10, awayScore: win === away ? 21 : 10 } : {}) });
    }
    ring.splice(1, 0, ring.pop());
  }
  return { season: 2026, teams, games, model: { tieProbability: .005, homeFieldPoints: 0, spreadSigma: 13.5 },
    futures: { schemaVersion: 1, season: 2026, quotes: [
      { teamId: 'T0', metric: 'playoff', probability: .99 }, { teamId: 'T0', metric: 'division', probability: .97 },
      { teamId: 'T0', metric: 'bye', probability: .9 }, { teamId: 'T0', metric: 'champion', probability: .2 },
    ] } };
}
const winOut = data => Object.fromEntries(data.games.filter(game => game.status !== 'final' && [game.home, game.away].includes('T0')).map(game => [game.id, 'T0']));

test('a forced win-out has a mathematical No.1 seed certificate without sampling', () => {
  const data = fixture(), proof = clinchedOutcomes(data, winOut(data)).T0;
  for (const metric of ['playoff', 'division', 'bye']) {
    assert.equal(proof[metric].probability, 1); assert.equal(proof[metric].exact, true);
    assert.equal(proof[metric].source, 'mathematical');
  }
  assert.equal(proof.out.probability, 0);
  assert.equal(proof.seed1.probability, 1);
  for (let seed = 2; seed <= 7; seed++) assert.equal(proof[`seed${seed}`].probability, 0);
  assert.equal(clinchedOutcomes(data).T0.bye, undefined, 'a large lead with open games is not automatically a clinch');
});

test('incomplete schedules and small toy leagues cannot produce NFL clinch certificates', () => {
  const data = fixture();
  assert.deepEqual(clinchedOutcomes({ ...data, games: data.games.slice(1) }), {});
  assert.deepEqual(clinchedOutcomes({ ...data, teams: data.teams.slice(0, 4) }), {});
  assert.deepEqual(clinchedOutcomes({ ...data, games: data.games.map((game, index) => index ? game : { ...game, away: game.home }) }), {});
});

test('a completed all-tie season does not inherit certainty from a random deep tiebreak', () => {
  const data = fixture(); data.games = data.games.map(game => ({ ...game, status: 'final', homeScore: 10, awayScore: 10 }));
  const proof = clinchedOutcomes(data).T0;
  assert.equal(proof.bye, undefined); assert.equal(proof.division, undefined); assert.equal(proof.playoff, undefined);
});

test('conditional calibration keeps impossible seeds at zero instead of adding pseudo-counts', () => {
  const data = fixture(), picks = winOut(data);
  const baseline = createSimulator(data, { seed: 31, trackImpacts: false }).run(600);
  const raw = createSimulator(data, { picks, seed: 31, trackImpacts: false }).run(600);
  const row = projectResult(data, raw, { baseline, picks }).teams.find(team => team.id === 'T0');
  assert.equal(row.bye, 1); assert.equal(row.division, 1); assert.equal(row.playoff, 1);
  assert.deepEqual(row.seeds, [1, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(row.coherentSeeds, [1, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(row.seedCdf, [1, 1, 1, 1, 1, 1, 1]);
  assert.equal(row.coherentPlayoff, 1);
  assert.equal(estimateFor(row, 'out', 600).probability, 0);
  assert.equal(row.estimates.bye.interval, null);
  assert.equal(row.coherentEstimates.bye.exact, true);
  assert.equal(formatPercent(row.bye, { exact: row.estimates.bye.exact }), '100%');
  assert.equal(formatPercent(1, { samples: 600 }), '>99%', 'all successes in a finite sample still do not establish certainty');
});

test('actual clinches override old market prices immediately and preserve exact seed support', () => {
  const data = fixture();
  data.games = data.games.map(game => ({ ...game, status: 'final',
    homeScore: game.home === 'T0' ? 21 : 10, awayScore: game.away === 'T0' ? 21 : 10 }));
  const row = projectResult(data, null, { baseline: null }).teams.find(team => team.id === 'T0');
  assert.equal(row.bye, 1); assert.equal(row.playoff, 1); assert.equal(row.division, 1);
  assert.equal(row.champion, .2, 'an unaffected directly quoted objective remains market anchored');
  assert.deepEqual(row.coherentSeeds, [1, 0, 0, 0, 0, 0, 0]);
  assert.equal(estimateFor(row, 'bye', 0).source, 'mathematical');
});
