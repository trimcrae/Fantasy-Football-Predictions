import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFuturesQuotes, futuresSignature } from '../futures.mjs';
import { createLiveFeed, ESPN_SCOREBOARD_URL, KALSHI_FEED_URL } from '../live.mjs';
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
  'AFC-Polymarket': { provider: 'Polymarket', observedAt: stamp(-10),
    url: 'https://polymarket.com/event/pro-football-2026-27-afc-1-seed',
    prices: { BUF: { bid: .4, ask: .6, observedAt: stamp(-20) } } },
} });
const merge = (data, seedMarkets, at = now) => applyFuturesQuotes(data, { seedMarkets }, { now: at }).data;

test('the same average informs both fits while the No. 1 forecast comes from the fitted games', () => {
  const data = merge(base(), feed()), q = firstSeedQuote(data, 'BUF');
  // The 20-cent Polymarket spread gets half the weight of the 8-cent Kalshi spread.
  const expected = (.52 + .5 / 2) / 1.5;
  approx(q.probability, expected);
  assert.equal(q.quoteAsOf, stamp(-20));
  assert.deepEqual(q.marketSources.map(s => s.name), ['Kalshi', 'Polymarket']);
  approx(q.marketSources[1].weight, 1 / 3);
  assert.equal(data.futures.quotes[0].probability, .52);
  assert.deepEqual(firstSeedQuote(merge(data, feed()), 'BUF'), q);
  const unpicked = projectResult(data, null).teams[0];
  for (const key of ['bye', 'seed1', 'seedLe1']) assert.equal(unpicked.estimates[key].probability, null);
  const target = calibrationTargets(data, { now }).targets.filter(t => t.teamId === 'BUF');
  assert.equal(target.length, 1);
  approx((target[0].bid + target[0].ask) / 2, expected);
  const seed = 20261205, profile = buildFirstSeedProfile(data, { seed });
  approx(profile.calibration.byTeam.BUF.target, expected);
  const saved = { ...data, model: { ...data.model,
    firstSeedProfiles: { version: 2, seed, sourceKey: snapshotKey(data), ...profile } } };
  const plan = publishedFirstSeedSnapshot(saved);
  assert.ok(plan.matched);
  const simulation = profile.calibration.byTeam.BUF.training;
  const projected = projectResult(plan.data, plan.baseline.result).teams[0];
  for (const key of ['bye', 'seed1', 'seedLe1']) approx(projected.estimates[key].probability, simulation.probability);
  assert.ok(simulation.probability > expected && simulation.probability < simulation.sourceProbability);
  approx(simulation.rangeResidual, Math.max(0, simulation.probability - q.yesAsk));
  assert.equal(firstSeedMarketAnchor(plan.data, 'BUF'), null, 'a range is not an exact midpoint anchor');
  const next = feed();
  next.books['AFC-Polymarket'].prices.BUF.ask = .61;
  const repriced = merge(saved, next);
  const replay = publishedFirstSeedSnapshot(repriced);
  assert.equal(replay.matched, false, 'a changed range cannot reuse a midpoint lookup');
  assert.equal(replay.baseline, null);
  const nextFit = buildFirstSeedProfile(repriced, { seed });
  approx(nextFit.calibration.byTeam.BUF.target, firstSeedQuote(repriced, 'BUF').probability);
});

test('a change in exchange price invalidates the fit, a clock change or an older poll does not', () => {
  const data = merge(base(), feed());
  const latest = feed();
  const poly = latest.books['AFC-Polymarket'];
  poly.observedAt = poly.prices.BUF.observedAt = stamp();
  const updated = merge(data, latest);
  assert.equal(firstSeedCalibrationKey(updated), firstSeedCalibrationKey(data));
  assert.equal(futuresSignature(updated.futures), futuresSignature(data.futures));
  poly.prices.BUF.ask = .61;
  const moved = merge(data, latest);
  assert.notEqual(firstSeedCalibrationKey(moved), firstSeedCalibrationKey(data));
  assert.notEqual(futuresSignature(moved.futures), futuresSignature(data.futures));
  assert.deepEqual(firstSeedQuote(merge(moved, feed()), 'BUF'), firstSeedQuote(moved, 'BUF'));
});

test('stale, one-sided, misidentified and over-wide inputs cannot dilute a current quote', () => {
  for (const damage of [
    f => { f.season--; },
    f => { f.books['AFC-Polymarket'].prices.BUF.bid = 0; },
    f => { f.books['AFC-Polymarket'].prices.BUF.ask = .8; },
    f => { f.books['AFC-Polymarket'].prices.GB = f.books['AFC-Polymarket'].prices.BUF; },
    f => { f.books['AFC-Polymarket'].prices.BUF.observedAt = stamp(-901); },
    f => { f.books['AFC-Polymarket'].observedAt = stamp(70); },
    f => { f.books['AFC-Polymarket'].url += '-nfc'; },
    f => { f.books['AFC-Polymarket'].provider = 'Other'; },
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
  approx(quote.probability, .5);
  assert.deepEqual(quote.marketSources.map(s => s.name), ['Polymarket']);
});

test('Polymarket alone covers a Kalshi outage until withdrawn, even after an older poll', () => {
  const data = base();
  delete data.futures;
  const current = merge(data, feed());
  const q = firstSeedQuote(current, 'BUF');
  approx(q.probability, .5);
  assert.deepEqual(q.marketSources.map(s => [s.name, s.weight]), [['Polymarket', 1]]);
  assert.equal(firstSeedQuote(current, 'CHI'), null);
  const withdrawn = feed();
  withdrawn.books['AFC-Polymarket'] = { observedAt: stamp(), withdrawn: true };
  const next = merge(current, withdrawn);
  assert.equal(firstSeedQuote(next, 'BUF'), null);
  assert.equal(firstSeedQuote(merge(next, feed()), 'BUF'), null);
});

test('only the two exchanges contribute to saved and live averages and both model fits', () => {
  const expected = merge(base(), feed());
  for (const provider of ['Paddy Power', 'Sky Bet', 'Betfair Sportsbook', 'Other']) {
    const data = base(), retired = feed();
    retired.books['AFC-Flutter'] = { provider, observedAt: stamp(-10), odds: { BUF: 1.5, DEN: 2.25 },
      url: 'https://www.oddschecker.com/american-football/nfl/afc/1st-seed' };
    retired.books['NFC-Flutter'] = { provider, observedAt: stamp(-10), odds: { GB: 2, CHI: 1.8 },
      url: 'https://www.oddschecker.com/american-football/nfl/nfc/1st-seed' };
    data.futures.seedMarkets = retired;
    for (const input of [data, merge(base(), retired), merge(data, null)]) {
      const price = firstSeedQuote(input, 'BUF');
      approx(price.probability, (.52 + .5 / 2) / 1.5);
      assert.deepEqual(price.marketSources.map(source => source.name), ['Kalshi', 'Polymarket']);
      assert.equal(firstSeedQuote(input, 'GB'), null);
      assert.equal(firstSeedQuote(input, 'DEN'), null);
      assert.equal(firstSeedCalibrationKey(input), firstSeedCalibrationKey(expected));
      assert.deepEqual(calibrationTargets(input, { now }).targets, calibrationTargets(expected, { now }).targets);
      assert.equal(projectResult(input, null).teams[0].estimates.bye.anchor, null);
    }
    retired.books['AFC-Polymarket'].provider = provider;
    assert.deepEqual(firstSeedQuote(data, 'BUF'), data.futures.quotes[0]);
    assert.equal(merge(data, null).futures.seedMarkets, undefined);
    delete retired.books['AFC-Polymarket'];
    assert.deepEqual(firstSeedQuote(data, 'BUF'), data.futures.quotes[0]);
  }
});

test('two narrow exchange quotes get equal weight', () => {
  const data = base(), markets = feed();
  Object.assign(data.futures.quotes[0], { yesBid: .68, yesAsk: .69, spread: .01, probability: .685 });
  Object.assign(markets.books['AFC-Polymarket'].prices.BUF, { bid: .66, ask: .68 });
  const q = firstSeedQuote(merge(data, markets), 'BUF');
  approx(q.probability, .6775);
  assert.deepEqual(q.marketSources.map(s => [s.name, s.weight]), [['Kalshi', .5], ['Polymarket', .5]]);
});

test('live refresh uses the exchange feed and scoreboard without a sportsbook lookup', async () => {
  const data = base(), requested = [];
  delete data.futures;
  const live = createLiveFeed({ getData: () => data, now: () => now,
    fetchImpl: async url => {
      requested.push(url);
      return { ok: true, json: () => url.startsWith(KALSHI_FEED_URL) ? { seedMarkets: feed() } : { events: [] } };
    } });
  const result = await live.refresh();
  live.stop();
  assert.ok(requested.every(url => url.startsWith(KALSHI_FEED_URL) || url.startsWith(ESPN_SCOREBOARD_URL)));
  assert.deepEqual(firstSeedQuote(result.data, 'BUF').marketSources.map(s => s.name), ['Polymarket']);
});
