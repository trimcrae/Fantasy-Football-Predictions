import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFuturesQuotes, futuresSignature } from '../futures.mjs';
import { marketQuotes } from '../seed-consensus.mjs';
import { firstSeedCalibrationKey, firstSeedQuote, publishedFirstSeedSnapshot } from '../first-seed.mjs';
import { buildFirstSeedProfile } from '../first-seed-fit.mjs';
import { firstSeedMarketAnchor, projectResult } from '../anchors.mjs';
import { calibrationTargets } from '../calibrate.mjs';
import { snapshotKey } from '../simulation-inputs.mjs';

const now = Date.parse('2026-12-14T00:10:00Z');
const stamp = (seconds = 0) => new Date(now + 1000 * seconds).toISOString();
const approx = (value, expected) => assert.ok(Math.abs(value - expected) < 1e-9, `${value} != ${expected}`);
const base = () => ({
  season: 2026, model: { tieProbability: 0, spreadSigma: 13 },
  teams: ['BUF', 'DEN', 'GB', 'CHI'].map((id, i) => ({
    id, rating: 0, conference: i < 2 ? 'AFC' : 'NFC', division: i < 2 ? 'East' : 'North',
  })),
  games: [{ id: 'a', home: 'BUF', away: 'DEN', week: 16, status: 'scheduled', homeWinProbability: .6, probabilitySource: 'rating' },
    { id: 'b', home: 'CHI', away: 'GB', week: 16, status: 'scheduled', homeWinProbability: .6, probabilitySource: 'kalshi' }],
  futures: { schemaVersion: 1, season: 2026, capturedAt: stamp(), quotes: [
    { teamId: 'BUF', metric: 'bye', ticker: 'KXNFL1SEED-AFC26-BUF', eventTicker: 'KXNFL1SEED-AFC26',
      seriesTicker: 'KXNFL1SEED', probability: .52, yesBid: .48, yesAsk: .56, spread: .08, status: 'active',
      priceBasis: 'bid_ask_midpoint', quoteAsOf: stamp() },
  ] },
});
const feed = () => ({ version: 1, season: 2026, books: {
  'AFC-Flutter': { provider: 'Sky Bet', observedAt: stamp(-10),
    url: 'https://www.oddschecker.com/american-football/nfl/afc/1st-seed', odds: { BUF: 1.5, DEN: 2.25 } },
  'AFC-Polymarket': { provider: 'Polymarket', observedAt: stamp(-10),
    url: 'https://polymarket.com/event/pro-football-2026-27-afc-1-seed',
    prices: { BUF: { bid: .4, ask: .6, observedAt: stamp(-20) } } },
} });
const merge = (data, seedMarkets, at = now) => applyFuturesQuotes(data, { seedMarkets }, { now: at }).data;

test('single average for display, both fits and scenarios, with the raw feed preserved', () => {
  const data = merge(base(), feed()), q = firstSeedQuote(data, 'BUF');
  // 2/3 and 4/9 implied odds normalize to 60% and 40%. A 20-cent spread gets half weight.
  const expected = (.52 + .6 + .5 / 2) / 2.5;
  approx(q.probability, expected);
  assert.equal(q.quoteAsOf, stamp(-20));
  assert.deepEqual(q.marketSources.map(s => s.name), ['Kalshi', 'Sky Bet', 'Polymarket']);
  approx(q.marketSources[2].weight, .2);
  assert.equal(data.futures.quotes[0].probability, .52);
  assert.deepEqual(firstSeedQuote(merge(data, feed()), 'BUF'), q);
  const unpicked = projectResult(data, null).teams[0];
  for (const key of ['bye', 'seed1', 'seedLe1']) approx(unpicked.estimates[key].probability, expected);
  const target = calibrationTargets(data, { now }).targets.filter(t => t.teamId === 'BUF');
  assert.equal(target.length, 1);
  approx((target[0].bid + target[0].ask) / 2, expected);
  const seed = 20261205, profile = buildFirstSeedProfile(data, { seed });
  approx(profile.calibration.target, expected);
  const saved = { ...data, model: { ...data.model,
    firstSeedProfiles: { version: 1, seed, sourceKey: snapshotKey(data), teams: [profile] } } };
  const plan = publishedFirstSeedSnapshot(saved);
  assert.ok(plan.matched);
  assert.equal(profile.calibration.status, 'accepted');
  approx(firstSeedMarketAnchor(plan.data, 'BUF').probability, expected);
  const next = feed();
  next.books['AFC-Polymarket'].prices.BUF.ask = .61;
  const repriced = merge(saved, next);
  const replay = publishedFirstSeedSnapshot(repriced);
  assert.equal(replay.reason, 'published-quantile');
  assert.equal(replay.baseline, null);
  approx(firstSeedMarketAnchor(replay.data, 'BUF').probability, firstSeedQuote(repriced, 'BUF').probability);
});

test('a change in book price invalidates the fit, a clock change or an older poll does not', () => {
  const data = merge(base(), feed());
  const latest = feed();
  latest.books['AFC-Flutter'].observedAt = stamp();
  const updated = merge(data, latest);
  assert.equal(firstSeedCalibrationKey(updated), firstSeedCalibrationKey(data));
  assert.equal(futuresSignature(updated.futures), futuresSignature(data.futures));
  latest.books['AFC-Flutter'].odds.BUF = 1.6;
  const moved = merge(data, latest);
  assert.notEqual(firstSeedCalibrationKey(moved), firstSeedCalibrationKey(data));
  assert.notEqual(futuresSignature(moved.futures), futuresSignature(data.futures));
  assert.deepEqual(firstSeedQuote(merge(moved, feed()), 'BUF'), firstSeedQuote(moved, 'BUF'));
});

test('stale, one-sided, misidentified and over-wide inputs cannot dilute a current quote', () => {
  for (const damage of [
    f => { f.season--; },
    f => { f.books['AFC-Polymarket'].prices.BUF.bid = 0; f.books['AFC-Flutter'].odds.DEN = 10; },
    f => { f.books['AFC-Polymarket'].prices.BUF.ask = .8; f.books['AFC-Flutter'].odds.GB = 3; },
    f => { f.books['AFC-Polymarket'].prices.BUF.observedAt = stamp(-901); f.books['AFC-Flutter'].withdrawn = true; },
    f => { f.books['AFC-Polymarket'].url += '-nfc'; f.books['AFC-Flutter'].observedAt = stamp(70); },
  ]) {
    const seedMarkets = feed();
    damage(seedMarkets);
    const d = merge(base(), seedMarkets);
    assert.equal(firstSeedQuote(d, 'BUF').probability, .52);
    assert.equal(marketQuotes(d.futures)[0].marketSources, undefined);
  }
  const data = merge(base(), feed());
  assert.equal(firstSeedQuote(merge(data, null, now + 895000), 'BUF').probability, .52);
  const stale = base();
  stale.futures.quotes[0].quoteAsOf = stamp(-950);
  const quote = firstSeedQuote(merge(stale, feed()), 'BUF');
  approx(quote.probability, (.6 + .25) / 1.5);
  assert.equal(quote.marketSources.length, 2);
});

test('independent books work during a Kalshi outage and can be withdrawn without resurrecting old prices', () => {
  const data = base();
  delete data.futures;
  const current = merge(data, feed());
  approx(firstSeedQuote(current, 'DEN').probability, .4);
  assert.equal(firstSeedQuote(current, 'CHI'), null);
  const withdrawn = feed();
  withdrawn.books['AFC-Flutter'] = { observedAt: stamp(), withdrawn: true };
  const next = merge(current, withdrawn);
  assert.equal(firstSeedQuote(merge(next, feed()), 'DEN'), null);
  const q = firstSeedQuote(next, 'BUF');
  assert.equal(q.marketSources.length, 1);
  assert.equal(q.marketSources[0].name, 'Polymarket');
});

test('retired Paddy Power prices are excluded from saved and live averages, including both model fits', () => {
  const data = base(), retired = feed();
  retired.books['AFC-Flutter'].provider = 'Paddy Power';
  retired.books['NFC-Flutter'] = { ...retired.books['AFC-Flutter'], odds: { GB: 2, CHI: 1.8 },
    url: 'https://www.oddschecker.com/american-football/nfl/nfc/1st-seed' };
  const exchanges = feed();
  delete exchanges.books['AFC-Flutter'];
  const expected = merge(base(), exchanges);
  data.futures.seedMarkets = retired;
  for (const input of [data, merge(base(), retired), merge(data, null)]) {
    const price = firstSeedQuote(input, 'BUF');
    approx(price.probability, (.52 + .5 / 2) / 1.5);
    assert.deepEqual(price.marketSources.map(source => source.name), ['Kalshi', 'Polymarket']);
    assert.equal(firstSeedQuote(input, 'GB'), null);
    assert.equal(firstSeedQuote(input, 'DEN'), null);
    assert.equal(firstSeedCalibrationKey(input), firstSeedCalibrationKey(expected));
    assert.deepEqual(calibrationTargets(input, { now }).targets, calibrationTargets(expected, { now }).targets);
    assert.deepEqual(projectResult(input, null).teams[0].estimates.bye.anchor, price);
  }
  delete retired.books['AFC-Polymarket'];
  assert.deepEqual(firstSeedQuote(data, 'BUF'), data.futures.quotes[0]);
  assert.equal(merge(data, null).futures.seedMarkets, undefined);
});
