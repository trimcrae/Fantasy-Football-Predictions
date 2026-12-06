import test from 'node:test';
import assert from 'node:assert/strict';
import { clinchedOutcomes } from '../clinch.mjs';
import { createSimulator, randomAt, rankSeason } from '../engine.mjs';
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
  assert.equal(proof.hostConference, undefined, 'the No.1 seed can still lose in the divisional round');
  for (let seed = 2; seed <= 7; seed++) assert.equal(proof[`seed${seed}`].probability, 0);
  assert.equal(clinchedOutcomes(data).T0.bye, undefined, 'a large lead with open games is not automatically a clinch');
});

test('a rival clinching on a head-to-head sweep also certifies division elimination', () => {
  const names = ['BUF', 'NE', 'NYJ', 'MIA'];
  const teams = Array.from({ length: 32 }, (_, id) => ({ id: names[id] || `T${id}`,
    conference: id < 16 ? 'AFC' : 'NFC', division: `D${Math.floor(id % 16 / 4)}`, rating: 0 }));
  const games = [];
  for (const conference of ['AFC', 'NFC']) {
    const ring = teams.filter(team => team.conference === conference).map(team => team.id), rounds = [];
    for (let round = 0; round < 15; round++) {
      rounds.push(Array.from({ length: 8 }, (_, pair) => [ring[pair], ring[15 - pair]]));
      ring.splice(1, 0, ring.pop());
    }
    for (let round = 0; round < 17; round++) for (const [pair, [home, away]] of rounds[round < 15 ? round : 29 - round].entries()) {
      games.push({ id: `${conference}-${round}-${pair}`, week: round + 1, home, away,
        status: 'final', homeScore: 21, awayScore: 10, homeWinProbability: .5, tieProbability: 0 });
    }
  }
  const involves = (game, id) => [game.home, game.away].includes(id);
  const bufWins = new Set(games.filter(game => involves(game, 'BUF') && !involves(game, 'NE')).slice(0, 10).map(game => game.id));
  const neGames = games.filter(game => involves(game, 'NE') && !involves(game, 'BUF'));
  const neWins = new Set(neGames.slice(0, 8).map(game => game.id)), open = new Set(neGames.slice(-2).map(game => game.id));
  for (const game of games) {
    if (open.has(game.id)) { game.status = 'scheduled'; delete game.homeScore; delete game.awayScore; continue; }
    let winner = game.home;
    if (involves(game, 'NYJ') || involves(game, 'MIA')) winner = ['NYJ', 'MIA'].includes(game.home) ? game.away : game.home;
    if (involves(game, 'BUF')) winner = bufWins.has(game.id) ? 'BUF' : game.home === 'BUF' ? game.away : game.home;
    if (involves(game, 'NE')) winner = involves(game, 'BUF') || neWins.has(game.id) ? 'NE' : game.home === 'NE' ? game.away : game.home;
    game.homeScore = winner === game.home ? 21 : 10; game.awayScore = winner === game.away ? 21 : 10;
  }
  const data = { season: 2026, teams, games, model: { tieProbability: 0, homeFieldPoints: 0, spreadSigma: 13.5 } };
  // BUF is fixed at 10-7. NE is 10-5 with two games open and won both meetings.
  const certificates = clinchedOutcomes(data);
  assert.equal(certificates.NE.division.probability, 1);
  assert.equal(certificates.NE.division.reason, 'record-and-tiebreak-bound');
  assert.equal(certificates.BUF.division.probability, 0);
  assert.equal(certificates.BUF.bye.probability, 0);
  const row = projectResult(data, null).teams.find(team => team.id === 'BUF');
  assert.equal(row.estimates.division.source, 'mathematical');
  assert.equal(formatPercent(row.division, { exact: row.estimates.division.exact }), '0%');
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

test('an unrelated NFC fallback cannot hide settled AFC qualification and seed certificates', () => {
  const data = fixture();
  data.games = data.games.map((game, index) => {
    const tied = Number(game.home.slice(1)) >= 16 || Number(game.away.slice(1)) >= 16;
    const homeWins = randomAt(0, Math.floor(index / 16), index % 16) < .5;
    return { ...game, status: 'final', homeScore: tied ? 10 : homeWins ? 21 : 10,
      awayScore: tied ? 10 : homeWins ? 10 : 21 };
  });
  const ranking = rankSeason(data), certificates = clinchedOutcomes(data);
  assert.equal(ranking.deepTiebreak, true);
  assert.deepEqual(ranking.deepTiebreakConferences, ['NFC']);
  assert.equal(ranking.standings.find(row => row.id === 'T15').seed, 7);
  assert.equal(certificates.T15.playoff.probability, 1);
  assert.equal(certificates.T15.seed7.probability, 1);
  assert.equal(certificates.T15.seed7.reason, 'fully-determined-standings');
  assert.equal(certificates.T15.hostConference.probability, 0);
  assert.equal(certificates.T15.hostConference.reason, 'fully-determined-standings');
  const seventh = projectResult(data, null).teams.find(team => team.id === 'T15');
  assert.equal(seventh.hostConference, 0);
  assert.equal(estimateFor(seventh, 'hostConference').source, 'mathematical');
  assert.equal(certificates.T0.seed6.probability, 1);
  for (const team of data.teams.filter(team => team.conference === 'NFC')) {
    assert.ok(Object.values(certificates[team.id]).every(fact => fact.reason !== 'fully-determined-standings'),
      'the unresolved conference stays conservative, including possible indirect effects');
  }
});

test('playoff elimination proves that hosting is impossible without simulation', () => {
  const data = fixture();
  data.games = data.games.map(game => ({ ...game, status: 'final',
    homeScore: game.home === 'T0' ? 0 : 21, awayScore: game.away === 'T0' ? 0 : 21 }));
  const certificate = clinchedOutcomes(data).T0;
  assert.equal(certificate.playoff.probability, 0);
  assert.equal(certificate.hostConference.probability, 0);
  assert.equal(certificate.hostConference.exact, true);
  const row = projectResult(data, null).teams.find(team => team.id === 'T0');
  assert.equal(row.hostConference, 0);
  assert.equal(estimateFor(row, 'hostConference').source, 'mathematical');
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
