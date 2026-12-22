import { fitFirstSeedSnapshot } from '../first-seed-fit.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { firstSeedCalibrationKey, sourceFirstSeedSnapshot, applyFirstSeedCalibration } from '../first-seed.mjs';
import { firstSeedMarketAnchor } from '../anchors.mjs';
import { createSimulator } from '../engine.mjs';

function fixture() {
  return { schemaVersion: 1, season: 2026,
    teams: [
      { id: 'BUF', rating: 3, conference: 'AFC', division: 'East' },
      { id: 'MIA', rating: 1, conference: 'AFC', division: 'East' },
      { id: 'LA', rating: 2, conference: 'NFC', division: 'West' },
      { id: 'SF', rating: 4, conference: 'NFC', division: 'West' },
    ],
    model: { homeFieldPoints: 0, spreadSigma: 13, tieProbability: 0,
      futuresCalibration: { status: 'accepted', offsets: { BUF: .3, MIA: -.3, LA: 0, SF: 0 } } },
    games: [
      { id: 'g1', week: 17, home: 'BUF', away: 'MIA', status: 'scheduled', homeWinProbability: .7, probabilitySource: 'rating' },
      { id: 'g2', week: 17, home: 'LA', away: 'SF', status: 'scheduled', homeWinProbability: .6, homeMargin: 3, probabilitySource: 'rating' },
      { id: 'g3', week: 18, home: 'BUF', away: 'LA', status: 'scheduled', homeWinProbability: .55, probabilitySource: 'kalshi' },
      { id: 'g4', week: 18, home: 'MIA', away: 'SF', status: 'scheduled', homeWinProbability: .5, probabilitySource: 'rating' },
      { id: 'final', week: 16, home: 'LA', away: 'SF', status: 'final', homeScore: 7, awayScore: 10, homeWinProbability: .6, probabilitySource: 'rating' },
    ],
    futures: { schemaVersion: 1, season: 2026, capturedAt: '2026-12-07T21:00:00Z', quotes: [
      { teamId: 'BUF', metric: 'bye', probability: .6, yesBid: .59, yesAsk: .61, status: 'active',
        seriesTicker: 'KXNFL1SEED', ticker: 'KXNFL1SEED-AFC26-BUF', quoteAsOf: '2026-12-07T21:00:00Z' },
    ] },
  };
}
let sharedFitted;
const fittedFixture = () => sharedFitted ||= fitFirstSeedSnapshot(fixture());

test('a common fitted game model reaches the No1 quote while preserving ratings, quoted games and results', () => {
  const data = fixture(), before = structuredClone(data), updates = [];
  const fitted = sharedFitted = fitFirstSeedSnapshot(data, { onProgress: update => updates.push(update) });
  const calibration = fitted.model.firstSeedCalibration;
  assert.equal(calibration.status, 'accepted');
  assert.ok(Math.abs(calibration.training.probability - .6) <= .0015);
  assert.equal(calibration.validation.passed, true);
  assert.ok(Math.abs(calibration.validation.probability - .6) <= calibration.validation.tolerance);
  assert.ok(Math.abs(fitted.games[0].homeWinProbability - .6) < .015, 'the fixture No1 event is precisely winning g1');
  assert.ok(calibration.logOddsShift < 0);
  assert.equal(calibration.training.probability, .6);
  assert.equal(firstSeedMarketAnchor(fitted, 'BUF').probability, .6);
  assert.deepEqual(calibration.changedGameIds, ['g1']);
  assert.deepEqual(fitted.teams, data.teams, 'postseason team strengths remain unchanged');
  assert.deepEqual(fitted.model.futuresCalibration, data.model.futuresCalibration);
  for (const id of ['g2', 'g3', 'g4', 'final']) assert.deepEqual(fitted.games.find(game => game.id === id), data.games.find(game => game.id === id));
  assert.deepEqual(data, before, 'fitting never mutates the source');
  assert.ok(updates.some(update => update.stage === 'validation'));
  assert.deepEqual(sourceFirstSeedSnapshot(fitted), data, 'restoration preserves absent homeMargin fields');
  assert.deepEqual(applyFirstSeedCalibration(data, calibration), fitted);
  assert.deepEqual(applyFirstSeedCalibration(fitted, calibration), fitted, 'reapplying an overlay never compounds it');
});

test('calibration identity ignores quote clocks but changes with source odds, target and seed', () => {
  const data = fixture(), key = firstSeedCalibrationKey(data);
  const refreshed = structuredClone(data);
  refreshed.futures.quotes[0].quoteAsOf = '2026-12-07T21:10:00Z';
  refreshed.futures.quotes[0].stale = true;
  assert.equal(firstSeedCalibrationKey(refreshed), key, 'retained stale quotes keep their numeric anchoring identity');
  for (const changed of [
    { ...data, games: data.games.map(game => game.id === 'g1' ? { ...game, homeWinProbability: .71 } : game) },
    { ...data, games: data.games.map(game => game.id === 'g1' ? { ...game, probabilitySource: 'kalshi' } : game) },
    { ...data, futures: { ...data.futures, quotes: [{ ...data.futures.quotes[0], probability: .61 }] } },
  ]) assert.notEqual(firstSeedCalibrationKey(changed), key);
  assert.equal(firstSeedCalibrationKey(data, { team: 'MIA' }), key, 'the viewer is not an input');
  assert.notEqual(firstSeedCalibrationKey(data, { seed: 7 }), key);
  const fitted = fittedFixture(), plan = fitted.model.firstSeedCalibration;
  assert.equal(firstSeedCalibrationKey(fitted), key);
  assert.equal(applyFirstSeedCalibration(refreshed, plan).model.firstSeedCalibration.quote.quoteAsOf, refreshed.futures.quotes[0].quoteAsOf);
  const newQuote = structuredClone(refreshed); newQuote.futures.quotes[0].probability = .61;
  assert.equal(applyFirstSeedCalibration(newQuote, plan), null);
});

test('restoring an overlay cannot overwrite a newly quoted game or confirmed final', () => {
  const fitted = fittedFixture();
  const freshGame = { ...fitted.games[0], homeWinProbability: .52, homeMargin: 1, probabilitySource: 'kalshi' };
  const updated = { ...fitted, games: [freshGame, ...fitted.games.slice(1)] };
  assert.deepEqual(sourceFirstSeedSnapshot(updated).games[0], freshGame);
  assert.equal(applyFirstSeedCalibration(updated, fitted.model.firstSeedCalibration), null);
  const final = { ...fitted.games[0], status: 'final', homeScore: 10, awayScore: 7 };
  assert.deepEqual(sourceFirstSeedSnapshot({ ...fitted, games: [final, ...fitted.games.slice(1)] }).games[0], final);
});

test('missing quotes and locked games return replayable no-op plans', () => {
  const data = fixture();
  const variants = [
    [{ ...data, futures: undefined }, 'no-quote'],
    [{ ...data, games: data.games.map(game => game.id === 'g1' ? { ...game, probabilitySource: 'kalshi' } : game) }, 'no-eligible-games'],
  ];
  for (const [source, status] of variants) {
    const fitted = fitFirstSeedSnapshot(source), plan = fitted.model.firstSeedCalibration;
    assert.equal(plan.status, status);
    assert.equal(plan.logOddsShift, 0);
    assert.deepEqual(plan.changedGameIds, []);
    assert.deepEqual(fitted.games, source.games);
    assert.deepEqual(applyFirstSeedCalibration(source, plan), fitted);
  }
});

test('market targets in both tails are reachable without a point limit or a spread change', () => {
  const data = fixture();
  data.games[0].homeMargin = 6.8;
  for (const target of [.01, .995, .6632676580605815, .6649343247272482]) {
    Object.assign(data.futures.quotes[0], { probability: target, yesBid: target - .005, yesAsk: target + .005 });
    const fitted = fitFirstSeedSnapshot(data), fit = fitted.model.firstSeedCalibration;
    assert.equal(fit.status, 'accepted');
    assert.equal(fit.logOddsShift > 0, target > .7);
    assert.equal(fitted.games[0].homeMargin, data.games[0].homeMargin);
    assert.deepEqual(fitted.games.slice(1), data.games.slice(1));
    const raw = createSimulator(fitted, { trackImpacts: false }).run(20000).teams;
    assert.equal(raw[0].bye, Math.round(20000 * target) / 20000);
    assert.equal(raw[0].bye + raw[1].bye, 1);
    assert.equal(firstSeedMarketAnchor(fitted, 'BUF').probability, target);
    assert.equal(fit.training.probability, raw[0].bye);
    assert.deepEqual(applyFirstSeedCalibration(data, fit), fitted);
    assert.equal(fitFirstSeedSnapshot(fitted).model.firstSeedCalibration.logOddsShift, fit.logOddsShift);
  }
});

test('a market inconsistent with fixed results cannot silently change a priced game', () => {
  const data = fixture();
  // The directly priced head-to-head decides the bye even with an unpriced interconference game.
  data.games[0].probabilitySource = 'kalshi';
  data.games[2].probabilitySource = 'rating';
  const fitted = fitFirstSeedSnapshot(data), diagnostic = fitted.model.firstSeedCalibration;
  assert.equal(diagnostic.status, 'infeasible');
  assert.equal(diagnostic.training.min, diagnostic.training.max);
  assert.equal(firstSeedMarketAnchor(fitted, 'BUF'), null);
  assert.deepEqual(fitted.games, data.games);
  assert.deepEqual(applyFirstSeedCalibration(data, diagnostic), fitted);
});

test('a mathematical elimination overrides an active quote without fitting or changing games', () => {
  const teams = Array.from({ length: 32 }, (_, index) => ({ id: `T${index}`, rating: 0,
    conference: index < 16 ? 'AFC' : 'NFC', division: `D${Math.floor(index % 16 / 4)}` }));
  const ring = teams.map(team => team.id), games = [];
  for (let round = 0; round < 17; round++) {
    for (let pair = 0; pair < 16; pair++) {
      const home = ring[pair], away = ring[31 - pair], homeWins = home !== 'T0';
      games.push({ id: `${round}-${pair}`, week: round + 1, home, away, status: 'final',
        homeScore: homeWins ? 21 : 7, awayScore: homeWins ? 7 : 21 });
    }
    ring.splice(1, 0, ring.pop());
  }
  const data = { ...fixture(), teams, games, futures: { schemaVersion: 1, season: 2026,
    quotes: [{ teamId: 'T0', metric: 'bye', probability: .5, status: 'active' }] } };
  const fitted = fitFirstSeedSnapshot(data, { team: 'T0' });
  assert.equal(fitted.model.firstSeedCalibration.status, 'mathematical');
  assert.equal(fitted.model.firstSeedCalibration.mathematicalProbability, 0);
  assert.deepEqual(fitted.games, data.games);
  assert.deepEqual(applyFirstSeedCalibration(data, fitted.model.firstSeedCalibration), fitted);
});

function conferenceRace() {
  const data = fixture();
  data.teams[1].id = 'DEN';
  // Two contenders with identical schedules. A final head-to-head tie leaves
  // both teams' out-of-conference results important to the race.
  data.games = [
    { id: 'played', home: 'BUF', away: 'DEN', week: 15, status: 'final', homeScore: 20, awayScore: 20 },
    ...[['BUF','LA'], ['SF','DEN'], ['SF','BUF'], ['DEN','LA'], ['SF','LA']].map(([home, away], i) =>
      ({ id: 'race' + i, home, away, week: 16 + Math.floor(i / 2), status: 'scheduled',
        probabilitySource: i < 2 ? 'kalshi' : 'rating', homeWinProbability: .5, tieProbability: .01 })),
  ];
  return data;
}

test('the conference fit shares the move with a pivotal rival while posted odds and unrelated games stay fixed', () => {
  const data = conferenceRace(), original = structuredClone(data);
  const fitted = fitFirstSeedSnapshot(data), plan = fitted.model.firstSeedCalibration;
  assert.equal(plan.status, 'accepted');
  assert.deepEqual(plan.changedGameIds, ['race2', 'race3']);
  assert.ok(fitted.games[3].homeWinProbability < .5, 'Buffalo more likely to win away');
  assert.ok(fitted.games[4].homeWinProbability < .5, 'Denver less likely to win at home');
  for (const i of [0, 1, 2, 5]) assert.deepEqual(fitted.games[i], data.games[i]);
  assert.deepEqual(data, original);
  assert.deepEqual(sourceFirstSeedSnapshot(fitted), original);
  assert.deepEqual(applyFirstSeedCalibration(data, plan), fitted);
  assert.equal(createSimulator(fitted, { trackImpacts: false }).run(20000).teams[0].bye, .6);
  const posted = structuredClone(data);
  posted.games[4].postedHomeMargin = 0;
  assert.notEqual(firstSeedCalibrationKey(data), firstSeedCalibrationKey(posted));
  assert.equal(applyFirstSeedCalibration(posted, plan), null);
  const updated = structuredClone(fitted);
  updated.games[4] = { ...updated.games[4], probabilitySource: 'kalshi', homeWinProbability: .43 };
  assert.deepEqual(sourceFirstSeedSnapshot(updated).games[4], updated.games[4]);
  assert.equal(applyFirstSeedCalibration(data, { ...plan, version: 2 }), null);
});

test('a rival game can anchor the seed when every game for the selected team has a price', () => {
  const data = conferenceRace();
  data.games[3].probabilitySource = 'moneyline';
  const result = fitFirstSeedSnapshot(data);
  assert.deepEqual(result.model.firstSeedCalibration.changedGameIds, ['race3']);
  assert.deepEqual(result.games[3], data.games[3]);
  assert.equal(result.model.firstSeedCalibration.training.probability, .6);
});
