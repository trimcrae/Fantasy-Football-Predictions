import { fitFirstSeedSnapshot } from '../first-seed-fit.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { firstSeedCalibrationKey, sourceFirstSeedSnapshot, applyFirstSeedCalibration } from '../first-seed.mjs';
import { snapshotKey } from '../leverage.mjs';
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
  assert.ok(Math.abs(calibration.pointOffset) <= 5);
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

test('calibration identity ignores quote clocks but changes with source odds, target, team and seed', () => {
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
  assert.notEqual(firstSeedCalibrationKey(data, { team: 'MIA' }), key);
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

test('skipped and bounded fits return replayable honest no-op plans', () => {
  const data = fixture();
  const variants = [
    [{ ...data, futures: undefined }, 'no-quote'],
    [{ ...data, games: data.games.map(game => game.id === 'g1' ? { ...game, probabilitySource: 'kalshi' } : game) }, 'no-eligible-games'],
    [{ ...data, futures: { ...data.futures, quotes: [{ ...data.futures.quotes[0], probability: .01 }] } }, 'bounded'],
  ];
  for (const [source, status] of variants) {
    const fitted = fitFirstSeedSnapshot(source), plan = fitted.model.firstSeedCalibration;
    assert.equal(plan.status, status);
    assert.equal(plan.pointOffset, 0);
    assert.deepEqual(plan.changedGameIds, []);
    assert.deepEqual(fitted.games, source.games);
    assert.deepEqual(applyFirstSeedCalibration(source, plan), fitted);
  }
});

test('only a source-keyed same-seed raw20k baseline may save the initial evaluation', () => {
  const data = fixture(), sourceKey = snapshotKey(data), seed = 20261205;
  const result = createSimulator(data, { seed, focusTeam: 'BUF', trackImpacts: false }).run(20000);
  const baselineResult = { sourceKey, seed, result };
  const fitted = fitFirstSeedSnapshot(data, { baselineResult });
  assert.equal(fitted.model.firstSeedCalibration.training.usedProvidedBaseline, true);
  for (const untrusted of [result, { ...baselineResult, sourceKey: 'different' }, { ...baselineResult, seed: seed + 1 }]) {
    const checked = fitFirstSeedSnapshot(data, { baselineResult: untrusted });
    assert.equal(checked.model.firstSeedCalibration.training.usedProvidedBaseline, false);
    assert.equal(checked.model.firstSeedCalibration.pointOffset, fitted.model.firstSeedCalibration.pointOffset);
  }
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
