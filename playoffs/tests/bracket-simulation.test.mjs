import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSimulator } from '../engine.mjs';
import { simulateBracket } from '../bracket-simulation.mjs';
import { sampleSeedFields } from '../seed-fields.mjs';

const fields = { AFC: ['BUF', 'DEN', 'BAL', 'HOU', 'KC', 'PIT', 'NE'],
  NFC: ['SF', 'CHI', 'PHI', 'CAR', 'GB', 'DET', 'SEA'] };
const alternate = { AFC: ['DEN', 'BAL', 'BUF', 'HOU', 'KC', 'PIT', 'MIA'],
  NFC: ['CHI', 'SF', 'PHI', 'CAR', 'GB', 'DET', 'DAL'] };
function fixture(nfcFirst = false) {
  const teams = Object.entries(fields).flatMap(([conference, ids]) =>
    [...ids, conference === 'AFC' ? 'MIA' : 'DAL'].map((id, i) => ({
      id, conference, division: 'D' + (i % 4), rating: 0,
    })));
  return { teams: nfcFirst ? teams.reverse() : teams, games: [], model: { homeFieldPoints: 0 } };
}

function mixedSample(data) {
  const sample = sampleSeedFields(data, { fields });
  const other = sampleSeedFields(data, { fields: alternate });
  const draws = new Uint8Array([...sample.draws, ...other.draws, ...sample.draws, ...sample.draws]);
  return { ...sample, samples: 4, draws, exact: false };
}
const slot = (bracket, id) => bracket.games.find(g => g.slot === id);
const sum = values => Object.values(values).reduce((a, b) => a + b, 0);
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-10, [a, b].join(' vs '));

function totals(bracket) {
  assert.equal(bracket.games.length, 13);
  for (const game of bracket.games) {
    close(sum(game.winners), 1);
    for (const side of ['home', 'away']) {
      close(sum(game[side]), 1);
      close(sum(game[side + 'Seeds']), 1);
      for (const [id, probability] of Object.entries(game[side])) {
        close(sum(game.bySeed[side][id]), probability);
      }
    }
  }
  for (const [metric, count] of Object.entries({ WC: 12, DIV: 8, CONF: 4, SB: 2, champion: 1 })) {
    close(sum(Object.values(bracket.chances).map(chances => chances[metric])), count);
  }
  for (const [id, chances] of Object.entries(bracket.chances)) {
    const { WC, DIV, CONF, SB, champion } = chances;
    close(WC + bracket.odds[id][1], 1 - bracket.odds[id][0]);
    assert.ok(1 >= DIV && DIV >= CONF && CONF >= SB && SB >= champion && champion >= 0);
  }
}

test('the unpicked bracket exactly reproduces the main simulator on the same regular seasons', () => {
  const data = JSON.parse(readFileSync(new URL('../data/latest.json', import.meta.url)));
  const picks = Object.fromEntries(data.games.filter(g => g.status !== 'final').slice(0, 2).map(g => [g.id, g.away]));
  for (const options of [{}, { seed: 0, picks }]) {
    const sample = sampleSeedFields(data, { ...options, samples: 512 });
    const bracket = simulateBracket(data, sample, { seed: options.seed });
    const model = createSimulator(data, { ...options, trackImpacts: false }).run(bracket.samples);
    for (const team of model.teams) {
      const conference = data.teams.find(t => t.id === team.id).conference;
      assert.deepEqual(bracket.odds[team.id].slice(1), team.seeds);
      assert.equal(bracket.chances[team.id].SB, team.conference);
      assert.equal(bracket.chances[team.id].champion, team.champion);
      assert.equal(slot(bracket, conference + '-CONF-0').home[team.id] || 0, team.hostConference);
    }
    totals(bracket);
  }
});

test('each slot includes every compatible team and seed, with both conferences conditioned together', () => {
  const data = fixture(), sample = mixedSample(data);
  const bracket = simulateBracket(data, sample);
  assert.equal(bracket.matches, 4);
  assert.deepEqual(bracket.games[0].home, { DEN: .75, BAL: .25 });
  assert.deepEqual(bracket.games[0].away, { NE: .75, MIA: .25 });
  assert.deepEqual(bracket.games[0].homeSeeds, [0, 0, 1, 0, 0, 0, 0, 0]);
  assert.deepEqual(bracket.games[0].bySeed.home.DEN, [0, 0, .75, 0, 0, 0, 0, 0]);
  assert.deepEqual(bracket.odds.BUF, [0, .75, 0, .25, 0, 0, 0, 0]);
  assert.deepEqual(slot(bracket, 'AFC-DIV-0').home, { BUF: .75, DEN: .25 });
  const locked = simulateBracket(data, sample, { locks: { NE: 0, DEN: 1 } });
  assert.equal(locked.matches, 1);
  assert.equal(locked.odds.DAL[7], 1);
  assert.equal(locked.odds.CHI[1], 1);
  assert.equal(locked.chances.SEA.WC, 0);
  for (const locks of [{ BUF: 1, DEN: 1 }, { BUF: 8 }, { BAD: 0 }]) {
    assert.equal(simulateBracket(data, sample, { locks }), null);
  }
  totals(bracket);
  totals(locked);
});

test('side picks retain different occupants and reseed both divisional games and the conference final', () => {
  const data = fixture(), sample = mixedSample(data);
  const picks = { 'AFC-WC-0': 'away', 'AFC-WC-1': 'away', 'AFC-WC-2': 'home',
    'AFC-DIV-0': 'away', 'AFC-DIV-1': 'away', 'AFC-CONF-0': 'away', SB: 'home' };
  const bracket = simulateBracket(data, sample, { picks });
  assert.equal(bracket.matches, 4);
  assert.deepEqual(bracket.picks, picks);
  assert.equal(bracket.games[0].homeWinProbability, 0);
  assert.deepEqual(bracket.games[0].winners, { NE: .75, MIA: .25 });
  assert.deepEqual(slot(bracket, 'AFC-DIV-0').away, { NE: .75, MIA: .25 });
  assert.deepEqual(slot(bracket, 'AFC-DIV-1').home, { HOU: 1 });
  assert.deepEqual(slot(bracket, 'AFC-DIV-1').away, { PIT: 1 });
  assert.deepEqual(slot(bracket, 'AFC-CONF-0').home, { PIT: 1 });
  assert.deepEqual(slot(bracket, 'AFC-CONF-0').away, { NE: .75, MIA: .25 });
  assert.deepEqual(slot(bracket, 'SB').winners, { NE: .75, MIA: .25 });
  assert.equal(bracket.chances.NE.champion, .75);
  assert.equal(bracket.chances.MIA.champion, .25);
  assert.equal(bracket.champion, null);
  totals(bracket);
});

test('a team pick requires an appearance, then awards the win regardless of the sampled winner', () => {
  const data = fixture(), sample = mixedSample(data);
  const bracket = simulateBracket(data, sample, { picks: { 'AFC-WC-0': 'MIA', 'AFC-DIV-0': 'MIA' } });
  assert.equal(bracket.matches, 1);
  assert.equal(bracket.odds.CHI[1], 1);
  assert.equal(bracket.chances.MIA.CONF, 1);
  assert.equal(bracket.chances.DEN.CONF, 0);
  assert.equal(bracket.games[0].winner, 'MIA');
  assert.deepEqual(bracket.games[0].winners, { MIA: 1 });
  const fixed = sampleSeedFields(data, { fields });
  const baseline = simulateBracket(data, fixed);
  const title = simulateBracket(data, fixed, { picks: { SB: 'PIT' } });
  assert.equal(title.matches, baseline.chances.PIT.SB * baseline.samples);
  assert.equal(title.champion, 'PIT');
  assert.equal(title.chances.PIT.champion, 1);
  assert.equal(title.chances.BAL.DIV, 0);
  for (const picks of [{ 'AFC-WC-0': 'NE', SB: 'DEN' }, { SB: 'BAD' }, { abc: 'home' }]) {
    assert.equal(simulateBracket(data, sample, { picks }), null);
  }
  totals(title);
});

test('completed games override stale picks only when settled, and lines apply by matchup and round', () => {
  const data = fixture(), sample = mixedSample(data);
  const first = { home: 'DEN', away: 'NE', round: 'WC', status: 'final', homeScore: 27, awayScore: 14 };
  const second = { home: 'BAL', away: 'MIA', round: 'WC', status: 'scheduled', homeWinProbability: 0 };
  const games = [first, second];
  const partial = simulateBracket(data, sample, { games, picks: { 'AFC-WC-0': 'away' } });
  assert.equal(partial.matches, 1);
  assert.equal(partial.games[0].winner, 'MIA');
  const full = simulateBracket(data, sample, { games });
  assert.deepEqual(full.games[0].winners, { DEN: .75, MIA: .25 });
  assert.equal(full.games[0].locked, false);
  const closed = simulateBracket(data, sample, { locks: { DEN: 2 }, games, picks: { 'AFC-WC-0': 'NE' } });
  assert.equal(closed.games[0].locked, true);
  assert.equal(closed.games[0].winner, 'DEN');
  assert.deepEqual(closed.picks, {});
  assert.equal(simulateBracket(data, sample, { games, picks: { 'NFC-WC-0': 'BUF' } }), null);
});

test('either conference may host the neutral Super Bowl, independent of the engine team order', () => {
  for (const nfcFirst of [true, false]) {
    const data = fixture(nfcFirst), sample = sampleSeedFields(data, { fields });
    const picks = { 'AFC-DIV-0': 'home', 'NFC-DIV-0': 'home', 'AFC-CONF-0': 'home', 'NFC-CONF-0': 'home' };
    const game = { home: 'SF', away: 'BUF', round: 'SB', status: 'scheduled', homeWinProbability: 1 };
    const line = simulateBracket(data, sample, { games: [game], picks });
    assert.equal(line.chances.SF.champion, 1);
    assert.equal(slot(line, 'SB').homeWinProbability, 0);
    const final = { ...game, status: 'final', homeScore: 21, awayScore: 27 };
    const completed = simulateBracket(data, sample, { games: [final], picks: { ...picks, SB: 'SF' } });
    assert.equal(completed.chances.BUF.champion, 1);
    assert.equal(completed.champion, 'BUF');
    assert.deepEqual(completed.picks, picks);
    totals(completed);
  }
});

test('picking a team in a late round allows every seed and both venues that take it there', () => {
  const data = fixture(), sample = mixedSample(data);
  const picks = { 'AFC-WC-0': 'home', 'AFC-WC-1': 'home', 'AFC-WC-2': 'home',
    'AFC-DIV-0': 'home', 'AFC-DIV-1': 'home', 'AFC-CONF-0': 'DEN', SB: 'DEN' };
  const bracket = simulateBracket(data, sample, { picks });
  assert.equal(bracket.matches, 4);
  assert.equal(bracket.champion, 'DEN');
  assert.equal(bracket.chances.DEN.champion, 1);
  const conference = slot(bracket, 'AFC-CONF-0');
  assert.equal(conference.away.DEN, .75);
  assert.equal(conference.home.DEN, .25);
  assert.equal(conference.homeWinProbability, .25);
  assert.deepEqual(slot(bracket, 'SB').bySeed.home.DEN, [0, .25, .75, 0, 0, 0, 0, 0]);
  totals(bracket);
});
