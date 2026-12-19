import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator } from '../engine.mjs';
import { buildFirstSeedProfile } from '../first-seed-fit.mjs';
import { publishedFirstSeedSnapshot, replayScenarioModel, scenarioCalibrationKey } from '../first-seed.mjs';
import { snapshotKey } from '../simulation-inputs.mjs';
import { applyTitleCalibration, titleMarketAnchor, titleQuote, TITLE_SAMPLES } from '../title.mjs';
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
  assert.deepEqual(fitTitleSnapshot(fitted, { team: 'DEN' }), source);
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
  source.model.firstSeedProfiles = { version: 1, seed: options.seed, sourceKey: snapshotKey(source), teams: [plan] };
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
