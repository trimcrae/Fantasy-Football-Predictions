import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator, sampleFirstSeeds } from '../engine.mjs';
import { fitFirstSeedSnapshot, buildFirstSeedProfile } from '../first-seed-fit.mjs';
import { firstSeedDiagnostic, firstSeedCalibrationKey, applyFirstSeedCalibration, publishedFirstSeedSnapshot,
  sourceFirstSeedSnapshot, replayScenarioModel, scenarioCalibrationKey } from '../first-seed.mjs';
import { snapshotKey } from '../simulation-inputs.mjs';

const seed = 20261205;
function fixture() {
  const teams = ['BUF', 'DEN', 'CHI', 'SF'].map((id, i) => ({
    id, conference: i < 2 ? 'AFC' : 'NFC', division: i % 2 ? 'East' : 'West', rating: 0,
  }));
  const games = [['BUF','DEN'], ['CHI','SF'], ['BUF','CHI'], ['DEN','SF']].map(([home, away], i) =>
    ({ id: home + away, home, away, week: 17 + (i >= 2), status: 'scheduled', homeWinProbability: .5,
      probabilitySource: i < 2 ? 'rating' : 'kalshi' }));
  const quotes = [.65, .35, .3, .7].map((p, i) => ({ teamId: teams[i].id, metric: 'bye', status: 'active',
    probability: p, yesBid: p - .01, yesAsk: p + .01, quoteAsOf: '2026-12-22T11:00:00Z' }));
  return { season: 2026, teams, games, model: { tieProbability: 0 },
    futures: { schemaVersion: 1, season: 2026, quotes } };
}

test('one shared schedule fits both races and exposes the same prices to every viewer', () => {
  const source = fixture(), original = structuredClone(source);
  const plan = buildFirstSeedProfile(source, { seed, team: 'BUF' });
  const data = { ...source, model: { ...source.model, firstSeedProfiles: {
    version: 2, seed, sourceKey: snapshotKey(source), ...plan } } };
  const base = publishedFirstSeedSnapshot(data, { seed, team: 'BUF' });
  assert.equal(base.matched, true);
  assert.equal(base.baseline, plan.baseline);
  assert.deepEqual(source, original);
  assert.deepEqual(sourceFirstSeedSnapshot(base.data), data);
  assert.deepEqual(base.data.games.slice(2), source.games.slice(2), 'no changes to posted prices');
  assert.ok(base.data.games[0].homeWinProbability > .6);
  assert.ok(base.data.games[1].homeWinProbability < .35);
  for (const { id } of data.teams) {
    const options = { team: id, seed };
    const replay = publishedFirstSeedSnapshot(data, options);
    assert.deepEqual(replay, base);
    assert.deepEqual(replayScenarioModel(data, base.data.model, options), base.data);
    assert.equal(scenarioCalibrationKey(source, options), scenarioCalibrationKey(data));
    const diagnostic = firstSeedDiagnostic(base.data, id);
    const row = plan.baseline.result.teams.find(t => t.id === id);
    assert.ok(Math.abs(row.bye - diagnostic.target) < .003);
    assert.equal(diagnostic.training.probability, row.bye);
  }
  assert.deepEqual(fitFirstSeedSnapshot(source, { team: 'DEN' }).games, base.data.games);
  const shuffled = structuredClone(source);
  shuffled.futures.quotes.reverse();
  assert.deepEqual(fitFirstSeedSnapshot(shuffled, { team: 'SF' }).games, base.data.games);
  assert.equal(firstSeedCalibrationKey(shuffled), firstSeedCalibrationKey(source));
  const counts = sampleFirstSeeds(base.data, { seed: 17, samples: 2000 });
  const raw = createSimulator(base.data, { seed: 17, trackImpacts: false }).run(2000);
  for (const team of raw.teams) assert.equal(team.bye, counts[team.id].probability);
});

test('inconsistent markets share one bye, favor tighter quotes and preserve visible residuals', () => {
  const source = fixture();
  Object.assign(source.futures.quotes[0], { probability: .8, yesBid: .79, yesAsk: .81 });
  Object.assign(source.futures.quotes[1], { probability: .6, yesBid: .56, yesAsk: .64 });
  const fitted = fitFirstSeedSnapshot(source);
  const bills = firstSeedDiagnostic(fitted, 'BUF'), broncos = firstSeedDiagnostic(fitted, 'DEN');
  assert.equal(bills.status, 'compromise');
  assert.equal(broncos.status, 'compromise');
  assert.equal(bills.target, .8); assert.equal(broncos.target, .6);
  assert.equal(bills.training.probability + broncos.training.probability, 1);
  assert.ok(Math.abs(bills.training.residual) < Math.abs(broncos.training.residual));
  assert.deepEqual(applyFirstSeedCalibration(source, fitted.model.firstSeedCalibration), fitted);
  const tampered = structuredClone(fitted.model.firstSeedCalibration);
  tampered.shifts.BUFDEN += .1;
  assert.equal(applyFirstSeedCalibration(source, tampered), null);
});

test('a rival repricing or new direct game line invalidates the whole plan, a clock change does not', () => {
  const source = fixture(), fit = fitFirstSeedSnapshot(source).model.firstSeedCalibration;
  const update = structuredClone(source);
  update.futures.quotes[1].quoteAsOf = '2026-12-22T11:01:00Z';
  const replay = applyFirstSeedCalibration(update, fit);
  assert.equal(firstSeedDiagnostic(replay, 'DEN').quote.quoteAsOf, update.futures.quotes[1].quoteAsOf);
  for (const change of [
    d => { d.futures.quotes[1].probability = .3; },
    d => { d.futures.quotes[1].yesBid -= .02; d.futures.quotes[1].yesAsk += .02; },
    d => { d.futures.quotes.pop(); },
    d => { d.games[1].probabilitySource = 'kalshi'; },
  ]) {
    const fresh = structuredClone(source);
    change(fresh);
    assert.notEqual(scenarioCalibrationKey(fresh), scenarioCalibrationKey(source));
    assert.equal(applyFirstSeedCalibration(fresh, fit), null);
  }
});

test('a seed probability inside a wide book stays put and a narrower book with the same midpoint invalidates it', () => {
  const data = fixture();
  data.model.ratingSource = 'inpredictable';
  data.futures.quotes = [{ ...data.futures.quotes[0], probability: .55, yesBid: .47, yesAsk: .63 }];
  const fitted = fitFirstSeedSnapshot(data), plan = fitted.model.firstSeedCalibration;
  const row = firstSeedDiagnostic(fitted, 'BUF');
  assert.equal(row.status, 'in-range');
  assert.equal(row.training.rangeResidual, 0);
  assert.notEqual(row.training.residual, 0);
  assert.deepEqual(fitted.games, data.games);
  assert.deepEqual(plan.changedGameIds, []);
  assert.deepEqual(applyFirstSeedCalibration(data, plan), fitted);
  Object.assign(data.futures.quotes[0], { yesBid: .53, yesAsk: .57 });
  assert.equal(applyFirstSeedCalibration(data, plan), null);
  const narrow = fitFirstSeedSnapshot(data), next = firstSeedDiagnostic(narrow, 'BUF');
  assert.ok(next.training.probability > row.training.probability);
  assert.ok(next.training.probability < next.target);
  assert.ok(Math.abs(next.training.rangeResidual - Math.min(0, next.training.probability - .53)) < 1e-12);
});
