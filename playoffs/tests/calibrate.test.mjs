import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSimulator, normalCDF } from '../engine.mjs';
import { applyRatingOffsets, baseSnapshot, calibrateSnapshot, calibrationLoss,
  calibrationTargets, isInferredGame, main, metricProbability, projectOffsets } from '../calibrate.mjs';

const NOW = '2026-12-05T18:10:00Z';
const SETTINGS = { now: NOW, steps: 50, samples: 1200, validationSamples: 8000,
  seed: 0x12345678, validationSeed: 0x98765432, perturbationSeed: 0x193c489a };

function fixture() {
  const teams = ['AFC', 'NFC'].flatMap((conference, group) => Array.from({ length: 4 }, (_, index) => ({
    id: `${group ? 'N' : 'A'}${index}`, conference, division: index < 2 ? 'East' : 'West', rating: 0,
  })));
  const games = [];
  const add = (home, away) => games.push({ id: `g${games.length}`, home, away,
    status: 'scheduled', week: 1, kickoff: '2026-12-06T18:00:00Z',
    homeMargin: 1.5, homeWinProbability: normalCDF(1.5 / 11.5), tieProbability: 0,
    probabilitySource: 'rating', probabilityDetail: 'Base team rating', probabilityAsOf: NOW,
    homeScore: null, awayScore: null, homeMoneyline: null, awayMoneyline: null, postedHomeMargin: null });
  for (const prefix of ['A', 'N']) {
    for (let home = 0; home < 4; home++) for (let away = home + 1; away < 4; away++) add(`${prefix}${home}`, `${prefix}${away}`);
  }
  for (let index = 0; index < 4; index++) add(`A${index}`, `N${index}`);
  games[0] = { ...games[0], status: 'final', homeScore: 17, awayScore: 21 };
  games[1] = { ...games[1], probabilitySource: 'kalshi', homeWinProbability: .62, homeMargin: 4,
    live: { source: 'kalshi', available: true, pregame: { probabilitySource: 'spread', homeWinProbability: .6, homeMargin: 3.5 } } };
  return { schemaVersion: 1, season: 2026, generatedAt: NOW, teams, games,
    model: { homeFieldPoints: 1.5, spreadSigma: 11.5, tieProbability: 0, ratingSource: 'inpredictable' }, sources: [] };
}

function withPlantedTargets() {
  const data = fixture();
  const planted = applyRatingOffsets(baseSnapshot(data), [3, -2, -.5, -.5, 1.5, -1, .5, -1]);
  const result = createSimulator(planted, { seed: 49137, trackImpacts: false }).run(16000);
  const quotes = result.teams.flatMap(team => ['division', 'bye', 'conference', 'champion'].map(metric => {
    const probability = team[metric], bid = Math.max(0, probability - .004), ask = Math.min(1, probability + .004);
    return { teamId: team.id, metric, probability: (bid + ask) / 2, yesBid: bid, yesAsk: ask,
      status: 'active', quoteAsOf: NOW, ticker: `PLANTED-${team.id}-${metric}` };
  }));
  data.futures = { schemaVersion: 1, season: 2026, capturedAt: NOW, quotes, warnings: [], source: { fetchedAt: NOW } };
  return data;
}

test('projection keeps rating offsets centered and bounded, including extreme inputs', () => {
  for (const values of [[20, 8, -3, -9], [5, 5, 5, 5], [1e6, -1e6, 3, 4], [2, -2]]) {
    const projected = projectOffsets(values, 5);
    assert.ok(Math.abs(projected.reduce((sum, value) => sum + value, 0)) < 1e-10);
    assert.ok(projected.every(value => value >= -5 && value <= 5));
    assert.deepEqual(projectOffsets(values, 5), projected);
  }
  assert.throws(() => projectOffsets([NaN, 1]), /finite/);
});

test('quoted games, their pregame prices, and all final fields are immutable', () => {
  const original = fixture(), base = baseSnapshot(original);
  const changed = applyRatingOffsets(base, [3, -2, -.5, -.5, 1.5, -1, .5, -1], { asOf: NOW });
  assert.deepEqual(changed.games[0], original.games[0]);
  assert.deepEqual(changed.games[1], original.games[1]);
  const inferred = changed.games.find(game => game.id === 'g2');
  assert.equal(inferred.probabilitySource, 'market-calibrated-rating');
  assert.equal(inferred.baseMargin, original.games[2].homeMargin);
  assert.notEqual(inferred.homeWinProbability, original.games[2].homeWinProbability);
  assert.ok(Math.abs(inferred.homeWinProbability - normalCDF(inferred.homeMargin / 11.5)) < 1e-12);
  assert.equal(isInferredGame({ ...original.games[2], postedHomeMargin: 0 }), false);
  assert.equal(isInferredGame({ ...original.games[2], homeMoneyline: -110 }), false);
  assert.deepEqual(original, fixture());
});

test('base metadata prevents cumulative adjustments when a calibrated snapshot is fitted again', () => {
  const original = fixture(), base = baseSnapshot(original), offsets = [3, -2, -.5, -.5, 1.5, -1, .5, -1];
  const first = applyRatingOffsets(base, offsets, { asOf: NOW });
  const second = applyRatingOffsets(baseSnapshot(first), offsets, { asOf: NOW });
  assert.deepEqual(second.teams, first.teams);
  assert.deepEqual(second.games, first.games);
  const restored = applyRatingOffsets(baseSnapshot(first), offsets.map(() => 0));
  assert.deepEqual(restored.teams.map(team => team.rating), original.teams.map(team => team.rating));
  assert.deepEqual(restored.games.map(game => game.homeWinProbability), original.games.map(game => game.homeWinProbability));
});

test('loss has a bid/ask deadzone, wide-book downweight, and balanced seed family', () => {
  const result = { teams: [{ id: 'A', champion: .2, playoff: .7, seeds: [.1, .1, .1, .1, .1, .1, .1] }] };
  const point = { teamId: 'A', metric: 'champion', family: 'champion', bid: .1, ask: .1, weight: 1 };
  const narrow = calibrationLoss(result, [point], [0, 0], 0);
  const wide = calibrationLoss(result, [{ ...point, weight: .2 }], [0, 0], 0);
  assert.ok(Math.abs(narrow.market - .01) < 1e-12);
  assert.ok(Math.abs(wide.market - .002) < 1e-12);
  assert.equal(calibrationLoss(result, [{ ...point, bid: .19, ask: .21 }], [0, 0], 0).market, 0);
  const seed = { teamId: 'A', metric: 'seed1', family: 'seeding', bid: .2, ask: .2, weight: 1 };
  const single = calibrationLoss(result, [point, seed], [0, 0], 0);
  const repeated = calibrationLoss(result, [point, ...Array.from({ length: 7 }, () => seed)], [0, 0], 0);
  assert.ok(Math.abs(single.market - repeated.market) < 1e-12);
  assert.ok(Math.abs(metricProbability(result.teams[0], 'seedLe3') - .3) < 1e-12);
  assert.ok(calibrationLoss(result, [point], [2, -2], .001).total > narrow.total);
});

test('unavailable, explicitly stale, and wrong-season futures preserve original ratings', () => {
  for (const change of [undefined, { stale: true }, { season: 2025 }]) {
    const data = withPlantedTargets();
    if (change === undefined) delete data.futures;
    else Object.assign(data.futures, change);
    const result = calibrateSnapshot(data, SETTINGS);
    assert.equal(result.model.futuresCalibration.status, 'unavailable');
    assert.equal(result.model.futuresCalibration.optimizationSteps, 0);
    assert.deepEqual(result.teams.map(team => team.rating), data.teams.map(team => team.rating));
    assert.deepEqual(result.games.map(game => game.homeWinProbability), data.games.map(game => game.homeWinProbability));
  }
});

test('stale quotes and mismatched source times cannot calibrate a fresh-looking snapshot', () => {
  const data = withPlantedTargets();
  data.futures.quotes[0].quoteAsOf = '2026-12-05T17:00:00Z';
  data.futures.quotes[1].quoteAsOf = '2026-12-05T18:20:00Z';
  const { targets, warnings } = calibrationTargets(data, { now: NOW });
  assert.equal(targets.length, data.futures.quotes.length - 2);
  assert.equal(warnings.length, 2);
});

test('SPSA improves a planted target on an independent seed and is deterministic', () => {
  const data = withPlantedTargets();
  const first = calibrateSnapshot(data, SETTINGS);
  const fit = first.model.futuresCalibration;
  assert.equal(fit.status, 'accepted');
  assert.ok(fit.validationLossAfter.total < fit.validationLossBefore.total * .9);
  assert.ok(fit.trainingLossAfter.total < fit.trainingLossBefore.total);
  assert.notEqual(fit.seeds.optimization, fit.seeds.validation);
  assert.ok(Math.abs(Object.values(fit.offsets).reduce((sum, value) => sum + value, 0)) < 1e-10);
  assert.ok(Object.values(fit.offsets).every(value => Math.abs(value) <= 5));
  assert.equal(fit.lockedQuotedGames, 1);
  assert.equal(fit.finalGames, 1);
  assert.deepEqual(first.games[0], data.games[0]);
  assert.deepEqual(first.games[1], data.games[1]);
  const second = calibrateSnapshot(first, SETTINGS);
  assert.deepEqual(second, first);
});

test('an improvement that fails the materiality gate cannot change ratings or probabilities', () => {
  const data = withPlantedTargets();
  const result = calibrateSnapshot(data, { ...SETTINGS, steps: 2, samples: 200, validationSamples: 400,
    minRelativeImprovement: 2 });
  assert.equal(result.model.futuresCalibration.status, 'rejected');
  assert.deepEqual(result.teams.map(team => team.rating), data.teams.map(team => team.rating));
  assert.deepEqual(result.games.map(game => game.homeWinProbability), data.games.map(game => game.homeWinProbability));
  assert.ok(result.model.futuresCalibration.warnings.length);
});

test('CLI accepts --snapshot and leaves its old file intact when calibration is invalid', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'playoffs-calibrate-'));
  try {
    const path = join(directory, 'latest.json');
    const original = JSON.stringify(fixture());
    await writeFile(path, original);
    await assert.rejects(main(['--snapshot', path, '--samples', '-1']), /positive integer/);
    assert.equal(await readFile(path, 'utf8'), original);
    const result = await main(['--snapshot', path]);
    assert.equal(result.model.futuresCalibration.status, 'unavailable');
    assert.equal(JSON.parse(await readFile(path, 'utf8')).model.futuresCalibration.status, 'unavailable');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
