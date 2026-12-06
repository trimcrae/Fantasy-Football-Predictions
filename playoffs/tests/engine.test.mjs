import test from 'node:test';
import assert from 'node:assert/strict';
import { breakTie, createSimulator, currentStandings, normalCDF, rankSeason } from '../engine.mjs';

const team = (id, division = 'East', conference = 'AFC', rating = 0) => ({
  id, name: id, shortName: id, division, conference, rating,
});

function fixture(teams, outcomes) {
  return {
    season: 2026, model: { homeFieldPoints: 1.5, spreadSigma: 13.5, tieProbability: 0 }, teams,
    games: outcomes.map(([home, away, homeScore = 24, awayScore = 17], index) => ({
      id: `g${index}`, home, away, homeScore, awayScore, week: index + 1, status: 'final',
    })),
  };
}

function syntheticSeason() {
  const divisions = ['East', 'North', 'South', 'West'];
  const teams = ['AFC', 'NFC'].flatMap((conference, c) => Array.from({ length: 16 }, (_, i) =>
    team(`${c ? 'N' : 'A'}${i}`, divisions[Math.floor(i / 4)], conference, (i - 8) / 2)));
  const games = [];
  const add = (home, away) => games.push({
    id: `g${games.length}`, home, away, week: 1 + games.length % 18,
    status: 'scheduled', homeWinProbability: 0.5, tieProbability: 0,
  });
  for (const prefix of ['A', 'N']) {
    for (let i = 0; i < 16; i++) for (let j = i + 1; j < 16; j++) add(`${prefix}${i}`, `${prefix}${j}`);
  }
  for (let i = 0; i < 16; i++) {
    add(`A${i}`, `N${i}`);
    add(`N${i}`, `A${(i + 1) % 16}`);
  }
  return { season: 2026, model: { homeFieldPoints: 1.5, spreadSigma: 13.5, tieProbability: 0 }, teams, games };
}

function fixedSevenSeeds() {
  const divisions = ['East', 'North', 'South', 'West', 'East', 'North', 'South'];
  const teams = divisions.map((division, index) => team(`S${index + 1}`, division));
  const outcomes = [];
  // Distinct records 6–0 through 0–6 give fixed seeds with four division winners.
  for (let first = 0; first < 7; first++) for (let second = first + 1; second < 7; second++) {
    outcomes.push([teams[first].id, teams[second].id]);
  }
  return fixture(teams, outcomes);
}

test('ties are half a win in standings; final scores cannot be overwritten by picks', () => {
  const data = fixture([team('A'), team('B'), team('C')], [['A', 'B'], ['A', 'C', 20, 20]]);
  const standings = currentStandings(data).standings;
  assert.deepEqual(standings.find(row => row.id === 'A'), {
    id: 'A', wins: 1, losses: 0, ties: 1, winPercentage: 0.75,
    strengthOfVictory: 0, strengthOfSchedule: 0.25, divisionRank: 1, seed: 1,
  });
  const result = createSimulator(data, { picks: { g0: 'B', g1: 'C' } }).run(20);
  assert.equal(result.teams.find(row => row.id === 'A').expectedWins, 1);
  assert.equal(result.teams.find(row => row.id === 'B').expectedWins, 0);
  assert.equal(result.teams.find(row => row.id === 'A').ties, 1);
});

test('division common games precede conference record', () => {
  const data = fixture([
    team('A'), team('B'), team('C', 'North'), team('D', 'South'),
    team('X', 'East', 'NFC'), team('Y', 'North', 'NFC'),
  ], [['A', 'B'], ['B', 'A'], ['A', 'X'], ['A', 'Y'], ['B', 'X'], ['Y', 'B'], ['C', 'A'], ['B', 'D']]);
  assert.equal(breakTie(data, ['A', 'B'], { type: 'division' }), 'A');
});

test('division three-to-two elimination restarts at head-to-head', () => {
  const data = fixture([
    ...['A', 'B', 'C', 'D'].map(id => team(id)),
    ...['E', 'F', 'G'].map(id => team(id, 'West', 'NFC')),
  ], [['A', 'B'], ['B', 'C'], ['C', 'A'], ['A', 'D'], ['B', 'D'], ['D', 'C'], ['E', 'A'], ['F', 'B'], ['C', 'G']]);
  // A/B/C are all 2–2. A/B lead the division subset; A beat B even
  // though B has the better record against their common opponents C/D.
  assert.equal(breakTie(data, ['A', 'B', 'C'], { type: 'division' }), 'A');
});

test('conference three-to-two elimination restarts at head-to-head', () => {
  const data = fixture([
    team('A', 'East'), team('B', 'North'), team('C', 'South'), team('D', 'West'), team('X', 'West', 'NFC'),
  ], [['A', 'B'], ['D', 'A'], ['B', 'D'], ['D', 'C'], ['C', 'X']]);
  assert.equal(breakTie(data, ['A', 'B', 'C']), 'A');
});

test('cross-division multi-team head-to-head requires a sweep', () => {
  const data = fixture([
    team('A', 'East'), team('B', 'North'), team('C', 'South'), team('D', 'West'),
    team('E', 'East'), team('F', 'North'),
  ], [['A', 'B'], ['C', 'A'], ['B', 'C'], ['B', 'D'], ['C', 'E'], ['C', 'F']]);
  // B has the best mini-table record but no sweep; C has the best
  // conference record (3–1 versus B's 2–1) and must advance.
  assert.equal(breakTie(data, ['A', 'B', 'C', 'D']), 'C');
});

test('a head-to-head sweep wins before conference record', () => {
  const data = fixture([
    team('A', 'East'), team('B', 'North'), team('C', 'South'), team('D', 'West'),
  ], [['A', 'B'], ['A', 'C'], ['D', 'A'], ['D', 'A'], ['B', 'D'], ['B', 'D'], ['B', 'D']]);
  assert.equal(breakTie(data, ['A', 'B', 'C']), 'A');
});

test('wildcards preserve division precedence across successive berths', () => {
  const teams = [team('A'), team('B'), team('D'), team('C', 'North'), team('E', 'North'),
    team('F', 'South'), team('G', 'West'), team('X', 'East', 'NFC'), team('Y', 'North', 'NFC')];
  const outcomes = [['A', 'B'], ['C', 'A'], ['B', 'C']];
  for (const id of ['A', 'B', 'C']) outcomes.push([id, 'X'], ['Y', id]);
  for (const id of ['D', 'E', 'F', 'G']) for (let i = 0; i < 7; i++) outcomes.push([id, 'X']);
  const data = fixture(teams, outcomes);
  const ranking = rankSeason(data);
  // B beat C, but A ranks ahead of B within the East. C wins its
  // comparison with A for #5; A must still precede B for #6/#7.
  assert.deepEqual(ranking.conferences.AFC.slice(4), ['C', 'A', 'B']);
  assert.deepEqual(ranking.divisions['AFC East'], ['D', 'A', 'B']);
});

test('minimum four common games includes repeated common opponents for each club', () => {
  const teams = [team('A', 'East'), team('B', 'North'),
    ...['X', 'Y', 'Z', 'U', 'V', 'W'].map(id => team(id, 'West', 'NFC'))];
  // Three distinct common opponents, four games apiece. A goes 3–1,
  // B goes 2–2. Their total/conference records tie, while B's beaten
  // opponents have the stronger aggregate record, so common games matter.
  const outcomes = [['A', 'X'], ['A', 'X'], ['A', 'Y'], ['Z', 'A'],
    ['X', 'B'], ['B', 'Y'], ['Y', 'B'], ['B', 'Z'], ['U', 'A'], ['B', 'V']];
  for (let i = 0; i < 10; i++) outcomes.push(['Z', 'W'], ['Y', 'W']);
  const data = fixture(teams, outcomes);
  assert.equal(breakTie(data, ['A', 'B']), 'A');
});

test('strength of victory weights repeated defeated opponents, not unique teams', () => {
  const data = fixture([team('A', 'East'), team('B', 'North'),
    ...['X', 'Y', 'Z'].map(id => team(id, 'West', 'NFC'))],
  [['A', 'X'], ['A', 'X'], ['A', 'Y'], ['B', 'Y'], ['B', 'Y'], ['B', 'X'],
    ['X', 'Z'], ['X', 'Z'], ['X', 'Z'], ['Z', 'Y'], ['Z', 'Y'], ['Z', 'Y']]);
  const standings = currentStandings(data).standings;
  assert.equal(standings.find(row => row.id === 'A').strengthOfVictory, 1 / 3);
  assert.equal(standings.find(row => row.id === 'B').strengthOfVictory, 1 / 6);
  assert.equal(breakTie(data, ['A', 'B']), 'A');
});

test('strength of schedule breaks winless teams after strength of victory ties', () => {
  const data = fixture([team('A', 'East'), team('B', 'North'),
    ...['X', 'Y', 'Z'].map(id => team(id, 'West', 'NFC'))],
  [['X', 'A'], ['Y', 'B'], ['X', 'Z'], ['Z', 'Y']]);
  assert.equal(breakTie(data, ['A', 'B']), 'A');
});

test('opponents future results change strength of victory in every simulation', () => {
  const data = fixture([team('A', 'East'), team('B', 'North'),
    ...['X', 'Y', 'Z', 'W'].map((id, index) => team(id, ['East', 'North', 'South', 'West'][index], 'NFC'))],
  [['A', 'X'], ['B', 'Y']]);
  data.games.push({ id: 'x', home: 'X', away: 'Z', status: 'scheduled' },
    { id: 'y', home: 'Y', away: 'W', status: 'scheduled' });
  const first = createSimulator(data, { picks: { x: 'X', y: 'W' } }).run(10);
  const second = createSimulator(data, { picks: { x: 'Z', y: 'Y' } }).run(10);
  assert.equal(first.teams.find(row => row.id === 'A').bye, 1);
  assert.equal(second.teams.find(row => row.id === 'B').bye, 1);
});

test('an entirely final schedule uses known scoring ranks after record tiebreakers', () => {
  const data = fixture([team('A', 'East'), team('B', 'North'), team('X', 'East', 'NFC'), team('Y', 'North', 'NFC')],
    [['A', 'X', 35, 7], ['B', 'Y', 21, 14]]);
  for (const seed of [1, 42, 20261205]) assert.equal(breakTie(data, ['A', 'B'], { seed }), 'A');
});

test('future tied records surface deep random tiebreaks without fabricated scores', () => {
  const data = fixture([team('A'), team('B')], []);
  data.games.push({ id: 'tie', home: 'A', away: 'B', status: 'scheduled' });
  const result = createSimulator(data, { picks: { tie: 'tie' } }).run(100);
  assert.equal(result.deepTiebreakRate, 1);
  assert.equal(result.teams[0].expectedWins, 0);
  assert.ok(result.teams[0].bye > 0.2 && result.teams[0].bye < 0.8);
});

test('deep tiebreak diagnostics identify only the affected conference', () => {
  const data = fixture([team('A'), team('B', 'North'),
    team('C', 'East', 'NFC'), team('D', 'East', 'NFC')],
  [['A', 'B'], ['C', 'D', 10, 10]]);
  for (const seed of [1, 42, 20261205]) {
    const ranking = rankSeason(data, {}, { seed });
    assert.equal(ranking.deepTiebreak, true);
    assert.deepEqual(ranking.deepTiebreakConferences, ['NFC']);
    assert.deepEqual(ranking.conferences.AFC, ['A', 'B']);
  }
  data.games[1].homeScore = 17;
  const settled = rankSeason(data);
  assert.equal(settled.deepTiebreak, false);
  assert.deepEqual(settled.deepTiebreakConferences, []);
});

test('each conference sends four division champions and three wildcards', () => {
  const data = syntheticSeason();
  const simulator = createSimulator(data, { focusTeam: 'A0', seed: 912 });
  const result = simulator.run(300);
  const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} != ${expected}`);
  close(result.teams.reduce((sum, row) => sum + row.playoff, 0), 14);
  close(result.teams.reduce((sum, row) => sum + row.division, 0), 8);
  close(result.teams.reduce((sum, row) => sum + row.bye, 0), 2);
  close(result.teams.reduce((sum, row) => sum + row.hostConference, 0), 2);
  close(result.teams.reduce((sum, row) => sum + row.conference, 0), 2);
  close(result.teams.reduce((sum, row) => sum + row.champion, 0), 1);
  for (const conference of ['A', 'N']) {
    close(result.teams.filter(row => row.id.startsWith(conference)).reduce((sum, row) => sum + row.hostConference, 0), 1);
    for (let seed = 0; seed < 7; seed++) {
      close(result.teams.filter(row => row.id.startsWith(conference)).reduce((sum, row) => sum + row.seeds[seed], 0), 1);
    }
  }
  for (const row of result.teams) {
    close(row.seeds.reduce((a, b) => a + b, 0), row.playoff);
    close(row.seeds.slice(0, 4).reduce((a, b) => a + b, 0), row.division);
    assert.ok(row.champion <= row.conference && row.conference <= row.playoff);
    assert.ok(row.hostConference <= row.playoff);
    assert.equal(row.hostConference, row.hostConferenceCount / result.iterations);
    assert.ok(Number.isInteger(row.hostConferenceCount));
    assert.ok(row.expectedWins >= 0 && row.expectedWins <= 17);
  }
  for (const impact of result.impacts) {
    assert.equal(impact.homeSamples + impact.awaySamples + impact.tieSamples, result.iterations);
    const focus = result.teams.find(row => row.id === 'A0');
    for (const [field, metric] of [['Playoff', 'playoff'], ['Division', 'division'], ['Bye', 'bye'], ['Champion', 'champion']]) {
      const weighted = ['home', 'away', 'tie'].reduce((sum, outcome) =>
        sum + (impact[`${outcome}${field}`] || 0) * impact[`${outcome}Samples`], 0) / result.iterations;
      close(weighted, focus[metric]);
    }
  }
});

test('the No. 1 seed hosts only after reaching the conference championship; other draws stay unchanged', () => {
  const data = fixedSevenSeeds();
  const result = createSimulator(data, { seed: 701, trackImpacts: false }).run(1000);
  const top = result.teams[0];
  assert.equal(top.bye, 1);
  assert.ok(top.hostConference > 0 && top.hostConference < 1);
  assert.ok(top.hostConference > top.conference);
  // Recorded before adding the hosting counter: logging the final pairing
  // must not consume a draw or change any conference champion.
  assert.deepEqual(result.teams.map(row => Math.round(row.conference * result.iterations)),
    [306, 153, 156, 106, 105, 85, 89]);

  data.teams[0].rating = -1000;
  const eliminatedInDivisionalRound = createSimulator(data, { seed: 701 }).run(40).teams[0];
  assert.equal(eliminatedInDivisionalRound.bye, 1);
  assert.equal(eliminatedInDivisionalRound.hostConference, 0);
  assert.equal(eliminatedInDivisionalRound.hostConferenceCount, 0);
});

test('a No. 6 seed can host after higher seeds lose, but a No. 7 seed never hosts', () => {
  const data = fixedSevenSeeds();
  data.teams[5].rating = 1000;
  data.teams[6].rating = 900;
  const result = createSimulator(data).run(40);
  assert.equal(result.teams[5].seeds[5], 1);
  assert.equal(result.teams[5].hostConference, 1);
  assert.equal(result.teams[5].hostConferenceCount, 40);
  assert.equal(result.teams[6].seeds[6], 1);
  assert.equal(result.teams[6].hostConference, 0);
  assert.equal(result.teams.reduce((sum, row) => sum + row.hostConferenceCount, 0), 40);

  data.teams[5].rating = 0;
  data.teams[6].rating = 1000;
  const roadChampion = createSimulator(data).run(40).teams[6];
  assert.equal(roadChampion.conference, 1);
  assert.equal(roadChampion.hostConference, 0);
});

test('forced regular-season picks change the hosting branch with a full conditional sample', () => {
  const data = fixedSevenSeeds();
  data.teams[5].rating = 1000;
  data.teams[6].rating = 900;
  const game = data.games.find(game => game.home === 'S6' && game.away === 'S7');
  game.status = 'scheduled'; game.homeWinProbability = 0; game.tieProbability = 0;
  for (const pick of ['S6', 'S7']) {
    const simulator = createSimulator(data, { picks: { [game.id]: pick } });
    simulator.run(15);
    const result = simulator.run(25);
    assert.equal(result.iterations, 40);
    const host = result.teams.find(row => row.id === pick);
    const visitor = result.teams.find(row => row.id === (pick === 'S6' ? 'S7' : 'S6'));
    assert.equal(host.seeds[5], 1);
    assert.equal(host.hostConference, 1);
    assert.equal(host.hostConferenceCount, 40);
    assert.equal(visitor.seeds[6], 1);
    assert.equal(visitor.hostConference, 0);
    assert.equal(result.teams.find(row => row.id === 'S6').conference, 1);
  }
});

test('small synthetic conferences record a host only when a championship game is played', () => {
  const data = fixture([team('A'), team('B'), team('C', 'East', 'NFC')], [['A', 'B']]);
  const result = createSimulator(data).run(30);
  assert.deepEqual(result.teams.map(row => row.hostConferenceCount), [30, 0, 0]);
  assert.equal(result.teams[2].conference, 1);
  assert.equal(result.teams[2].hostConference, 0);
});

test('chunked simulation is identical to a single run with the same seed', () => {
  const data = syntheticSeason();
  const batched = createSimulator(data, { seed: 100, focusTeam: 'A0' });
  batched.run(20);
  const actual = batched.run(30);
  const expected = createSimulator(data, { seed: 100, focusTeam: 'A0' }).run(50);
  assert.deepEqual(actual, expected);
});

test('fixed picks and probability endpoints are honored; fixed games leave the rooting guide', () => {
  const data = fixture([team('A'), team('B'), team('C')], []);
  data.games = [
    { id: 'fixed', home: 'A', away: 'B', status: 'scheduled', homeWinProbability: 0, tieProbability: 0 },
    { id: 'certain', home: 'A', away: 'C', status: 'scheduled', homeWinProbability: 1, tieProbability: 0 },
  ];
  const result = createSimulator(data, { picks: { fixed: 'A' }, focusTeam: 'A' }).run(50);
  assert.equal(result.teams.find(row => row.id === 'A').expectedWins, 2);
  assert.deepEqual(result.impacts.map(row => row.gameId), ['certain']);
  assert.equal(result.impacts[0].homeSamples, 50);
  assert.equal(result.impacts[0].awayPlayoff, null);
});

test('two-way win probabilities are conditional on the game not ending in a tie', () => {
  const data = fixture([team('A'), team('B')], []);
  data.games.push({ id: 'g', home: 'A', away: 'B', status: 'scheduled', homeWinProbability: 0.8, tieProbability: 0.1 });
  const result = createSimulator(data, { seed: 777 }).run(3000);
  assert.ok(Math.abs(result.teams[0].expectedWins - 0.72) < 0.035);
  assert.ok(Math.abs(result.impacts[0].tieSamples / result.iterations - 0.1) < 0.025);
});

test('bad final scores, mismatched picks, and duplicate games fail clearly', () => {
  const data = fixture([team('A'), team('B')], [['A', 'B']]);
  data.games[0].homeScore = null;
  assert.throws(() => createSimulator(data), /missing valid scores/);
  data.games[0].status = 'scheduled';
  assert.throws(() => createSimulator(data, { picks: { g0: 'C' } }), /must be its home team/);
  data.games.push({ ...data.games[0] });
  assert.throws(() => createSimulator(data), /duplicate game/);
});

test('normal margin model is symmetric, monotone, and centered', () => {
  assert.ok(Math.abs(normalCDF(0) - 0.5) < 1e-7);
  assert.ok(Math.abs(normalCDF(1.25) + normalCDF(-1.25) - 1) < 1e-12);
  assert.ok(normalCDF(2) > normalCDF(1));
});
