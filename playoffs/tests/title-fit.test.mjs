import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator } from '../engine.mjs';
import { buildFirstSeedProfile } from '../first-seed-fit.mjs';
import { publishedFirstSeedSnapshot, replayScenarioModel, scenarioCalibrationKey } from '../first-seed.mjs';
import { snapshotKey } from '../simulation-inputs.mjs';
import { applyTitleCalibration, titleCalibrationKey, titleDiagnostic, titleMarketAnchor, titleQuote, TITLE_SAMPLES } from '../title.mjs';
import { fitTitleSnapshot } from '../title-fit.mjs';

const options = { team: 'BUF', seed: 20261205 };
function fixture() {
  return {
    season: 2026,
    teams: ['BUF', 'DEN', 'CHI', 'SF'].map((id, i) => ({
      id, conference: i < 2 ? 'AFC' : 'NFC', division: i % 2 ? 'West' : 'East', rating: 0,
    })),
    games: [
      { id: 'other', home: 'DEN', away: 'SF', homeWinProbability: .5 },
      { id: 'today', home: 'BUF', away: 'CHI', homeWinProbability: .62 },
    ].map(game => ({ ...game, week: 15, status: 'scheduled', probabilitySource: 'kalshi' })),
    model: { homeFieldPoints: 2, tieProbability: 0, spreadSigma: 13 },
    futures: { schemaVersion: 1, season: 2026, quotes: [{
      teamId: 'BUF', metric: 'champion', seriesTicker: 'KXSB', ticker: 'KXSB-27-BUF',
      eventTicker: 'KXSB-27', yesBid: .19, yesAsk: .20, probability: .195, status: 'active',
    }] },
  };
}

test('Bills loss used to exceed the quote despite hurting their chances within the model', () => {
  const source = fixture(), original = structuredClone(source), fitted = fitTitleSnapshot(source);
  const forecast = (data, picks = {}) => createSimulator(data, { picks, trackImpacts: false }).run(TITLE_SAMPLES).teams[0];
  const loss = { today: 'CHI' }, win = { today: 'BUF' };
  const raw = forecast(source), rawLoss = forecast(source, loss);
  assert.ok(raw.champion > rawLoss.champion && rawLoss.champion > .195);
  assert.deepEqual(source, original);
  assert.deepEqual(fitted.games, source.games);
  assert.deepEqual(fitted.teams, source.teams);
  const fit = fitted.model.titleCalibration;
  assert.equal(fit.status, 'accepted');
  assert.ok(fit.validation.passed && fit.validation.seed !== fit.seed);
  assert.equal(fit.training.sourceProbability, raw.champion);
  const baseline = forecast(fitted), afterLoss = forecast(fitted, loss);
  assert.equal(baseline.champion, .195);
  assert.ok(afterLoss.champion < baseline.champion && baseline.champion < forecast(fitted, win).champion);
  assert.equal(raw.bye, baseline.bye);
  assert.equal(rawLoss.bye, afterLoss.bye);
  assert.deepEqual(fitTitleSnapshot(fitted), fitted);
  assert.deepEqual(fitTitleSnapshot(fitted, { team: 'DEN' }), fitted);
  assert.deepEqual(applyTitleCalibration(source, fit, { team: 'DEN' }), fitted);
});

test('only one active two-sided Kalshi title midpoint for this team and season can drive a fit', () => {
  for (const change of [{ stale: true }, { yesAsk: null }, { yesBid: 0 }, { status: 'closed' },
    { ticker: 'KXSB-26-BUF', eventTicker: 'KXSB-26' }, { seriesTicker: 'KXNFLSEED' },
    { ticker: 'KXSB-27-CHI' }, { probability: .2 }, { yesBid: .2, yesAsk: .19 }]) {
    const data = fixture();
    Object.assign(data.futures.quotes[0], change);
    assert.equal(titleQuote(data, 'BUF'), null);
    assert.equal(fitTitleSnapshot(data), data);
  }
  const data = fixture();
  data.futures.quotes.push({ ...data.futures.quotes[0] });
  assert.equal(fitTitleSnapshot(data), data);
});

test('a reachable Kalshi price takes precedence even beyond five playoff rating points', () => {
  const source = fixture();
  Object.assign(source.futures.quotes[0], { probability: .90, yesBid: .89, yesAsk: .91 });
  const fitted = fitTitleSnapshot(source);
  assert.equal(fitted.model.titleCalibration.status, 'accepted');
  assert.ok(fitted.model.titleCalibration.pointOffset > 5);
  assert.deepEqual(fitted.games, source.games);
  assert.equal(createSimulator(fitted, { trackImpacts: false }).run(TITLE_SAMPLES).teams[0].champion, .90);
  assert.deepEqual(applyTitleCalibration(source, fitted.model.titleCalibration, options), fitted);
});

test('a market cannot award the title to a team that missed the playoffs', () => {
  const source = fixture();
  source.teams = ['BUF', 'NE', 'NYJ', 'MIA', 'OTHER', 'GB'].map((id, i) =>
    ({ id, division: 'East', conference: i === 5 ? 'NFC' : 'AFC', rating: 0 }));
  source.games = source.teams.slice(1, 5).map(({ id }, i) => ({
    id: 'g' + i, home: 'BUF', away: id, status: 'final', homeScore: 7, awayScore: 21,
  }));
  const fitted = fitTitleSnapshot(source);
  assert.equal(fitted.model.titleCalibration.status, 'infeasible');
  assert.equal(titleMarketAnchor(fitted, 'BUF'), null);
  assert.equal(snapshotKey(fitted), snapshotKey(source));
});

test('published title baselines replay only with matching prices, inputs and validation', () => {
  const source = fixture(), plan = buildFirstSeedProfile(source);
  source.model.firstSeedProfiles = { version: 2, seed: options.seed, sourceKey: snapshotKey(source), ...plan };
  const first = publishedFirstSeedSnapshot(source);
  assert.equal(first.matched, true);
  assert.equal(first.baseline.result.teams[0].champion, .195);
  const fit = plan.titleCalibration, key = scenarioCalibrationKey(source);
  assert.equal(fit.status, 'accepted');
  for (const bad of [{ pointOffset: 0 }, { validation: { ...fit.validation, passed: false } },
    { sourceKey: 'obsolete' }, { seed: 0 }]) {
    assert.equal(applyTitleCalibration(source, { ...fit, ...bad }, options), null);
  }
  const changed = structuredClone(source);
  changed.games[1].homeWinProbability = .63;
  assert.equal(applyTitleCalibration(changed, fit, options), null);
  const quote = source.futures.quotes[0];
  quote.quoteAsOf = '2026-12-19T13:09:48Z';
  assert.equal(scenarioCalibrationKey(source), key);
  assert.equal(replayScenarioModel(source, first.data.model, options).futures.quotes[0].quoteAsOf, quote.quoteAsOf);
  Object.assign(quote, { probability: .205, yesBid: .20, yesAsk: .21 });
  assert.notEqual(scenarioCalibrationKey(source), key);
  assert.equal(replayScenarioModel(source, first.data.model, options), null);
  const repriced = publishedFirstSeedSnapshot(source);
  assert.equal(repriced.matched, true);
  assert.equal(repriced.baseline, null);
  assert.equal(repriced.data.model.titleCalibration, undefined);
  source.futures.quotes = [];
  assert.equal(publishedFirstSeedSnapshot(source).baseline, null);
});

function addTitlePrice(data, teamId, probability) {
  data.futures.quotes.push({ ...data.futures.quotes[0], teamId, ticker: 'KXSB-27-' + teamId,
    probability, yesBid: probability - .005, yesAsk: probability + .005 });
}

test('one postseason model fits every quoted team and replays identically across team selections', () => {
  const source = fixture();
  addTitlePrice(source, 'DEN', .25);
  const fitted = fitTitleSnapshot(source, options), fit = fitted.model.titleCalibration;
  const denver = { ...options, team: 'DEN' };
  assert.deepEqual(fitTitleSnapshot(source, denver), fitted);
  assert.deepEqual(applyTitleCalibration(source, fit, denver), fitted);
  assert.notEqual(snapshotKey(fitted), snapshotKey(source));
  assert.deepEqual(fitted.games, source.games);
  assert.deepEqual(fitted.teams, source.teams);
  assert.equal(titleDiagnostic(fitted, 'CHI'), null);
  const forecast = data => createSimulator(data, { trackImpacts: false }).run(TITLE_SAMPLES).teams;
  const prior = forecast(source), result = forecast(fitted);
  assert.ok(Math.abs(result.reduce((sum, t) => sum + t.champion, 0) - 1) < 1e-12);
  for (const [i, team] of result.entries()) {
    assert.equal(team.bye, prior[i].bye);
    const record = titleDiagnostic(fitted, source.teams[i].id);
    if (!record) continue;
    assert.equal(record.training.sourceProbability, prior[i].champion);
    assert.equal(record.training.probability, team.champion);
    assert.equal(record.training.goal, source.futures.quotes[i].probability);
    assert.ok(Math.abs(record.training.residual) < .001);
    assert.ok(record.validation.passed);
  }
  assert.deepEqual(Object.keys(fit.offsets), ['BUF', 'DEN']);
  const tampered = structuredClone(fit);
  tampered.offsets.DEN += 1;
  assert.equal(applyTitleCalibration(source, tampered, options), null);
  const key = titleCalibrationKey(source);
  source.futures.quotes.reverse();
  assert.equal(titleCalibrationKey(source), key);
  assert.deepEqual(applyTitleCalibration(source, fit, options).model.titleCalibration, fit);
  source.futures.quotes[0].stale = true;
  assert.notEqual(titleCalibrationKey(source), key);
  assert.equal(applyTitleCalibration(source, fit, options), null);
});

test('incompatible league midpoints share the residual and keep one champion per draw', () => {
  const source = fixture();
  addTitlePrice(source, 'DEN', .20);
  addTitlePrice(source, 'CHI', .30);
  addTitlePrice(source, 'SF', .405);
  const fitted = fitTitleSnapshot(source);
  const result = createSimulator(fitted, { trackImpacts: false }).run(TITLE_SAMPLES).teams;
  let total = 0;
  for (const [index, quote] of source.futures.quotes.entries()) {
    const row = titleDiagnostic(fitted, quote.teamId);
    // 110% total, with ample room to subtract 2.5 percentage points from each quote.
    assert.equal(row.status, 'approximate');
    assert.ok(Math.abs(row.training.goal - (quote.probability - .025)) < 1e-10);
    assert.ok(Math.abs(row.training.residual + .025) < .001);
    assert.equal(row.training.probability, result[index].champion);
    assert.equal(titleMarketAnchor(fitted, quote.teamId), null);
    total += row.training.probability;
  }
  assert.ok(Math.abs(total - 1) < 1e-12);
  assert.deepEqual(applyTitleCalibration(source, fitted.model.titleCalibration), fitted);
});

function setRange(quote, yesBid, yesAsk) {
  Object.assign(quote, { yesBid, yesAsk, probability: (yesBid + yesAsk) / 2 });
}

test('a wide Super Bowl book accepts a non-midpoint forecast and reprices on a width-only change', () => {
  const source = fixture(), quote = source.futures.quotes[0];
  setRange(quote, .19, .41);
  const prior = createSimulator(source, { trackImpacts: false }).run(TITLE_SAMPLES).teams[0].champion;
  const data = fitTitleSnapshot(source), fit = data.model.titleCalibration;
  const result = titleDiagnostic(data, 'BUF');
  assert.equal(result.status, 'in-range');
  assert.equal(result.pointOffset, 0);
  assert.equal(result.training.probability, prior);
  assert.equal(result.target, quote.probability);
  assert.notEqual(result.target, prior);
  assert.equal(result.validation.residual, 0);
  assert.equal(titleMarketAnchor(data, 'BUF'), null);
  assert.deepEqual(applyTitleCalibration(source, fit), data);
  assert.equal(applyTitleCalibration(source, { ...fit, marketStatus: 'aligned' }), null);
  const key = titleCalibrationKey(source);
  setRange(quote, .29, .31);
  assert.equal(result.target, quote.probability);
  assert.notEqual(titleCalibrationKey(source), key);
  assert.equal(applyTitleCalibration(source, fit), null);
  assert.equal(titleDiagnostic(fitTitleSnapshot(source), 'BUF').training.probability, .30);
});

test('a lone wide title market fits the nearest edge if the rating is outside the spread', () => {
  for (const [bid, ask, edge] of [[.1, .2, .2], [.35, .45, .35]]) {
    const source = fixture();
    setRange(source.futures.quotes[0], bid, ask);
    const data = fitTitleSnapshot(source), result = titleDiagnostic(data, 'BUF');
    assert.equal(result.status, 'in-range');
    assert.equal(result.training.probability, edge);
    assert.equal(createSimulator(data, { trackImpacts: false }).run(TITLE_SAMPLES).teams[0].champion, edge);
    assert.equal(titleMarketAnchor(data, 'BUF'), null);
    assert.deepEqual(applyTitleCalibration(source, data.model.titleCalibration), data);
  }
});

test('a broad title market can move inside its range while another team fits a tighter quote', () => {
  const source = fixture();
  addTitlePrice(source, 'DEN', .3);
  setRange(source.futures.quotes[1], .18, .42);
  const data = fitTitleSnapshot(source);
  const denver = titleDiagnostic(data, 'DEN'), buffalo = titleDiagnostic(data, 'BUF');
  assert.equal(denver.status, 'in-range');
  assert.equal(denver.pointOffset, 0);
  assert.notEqual(denver.training.sourceProbability, denver.training.probability);
  assert.ok(denver.training.probability >= .18 && denver.training.probability <= .42);
  assert.ok(Math.abs(buffalo.training.probability - .195) < .001);
  assert.deepEqual(applyTitleCalibration(source, data.model.titleCalibration), data);
});
