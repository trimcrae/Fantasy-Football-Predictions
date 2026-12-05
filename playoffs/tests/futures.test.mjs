import test from 'node:test';
import assert from 'node:assert/strict';
import { futureIdentity, validateFutures, applyFuturesQuotes, futuresSignature } from '../futures.mjs';
import { createLiveFeed } from '../live.mjs';

const NOW = Date.parse('2026-12-05T18:00:00Z');
const stamp = value => new Date(value).toISOString();
const data = () => ({ season: 2026, teams: [
  { id: 'BUF', conference: 'AFC', division: 'East' },
  { id: 'LA', conference: 'NFC', division: 'West' },
  { id: 'JAX', conference: 'AFC', division: 'South' },
], games: [] });
function quote(overrides = {}) {
  return { teamId: 'BUF', metric: 'champion', probability: .165,
    quoteAsOf: stamp(NOW), marketUrl: 'https://kalshi.com/markets/kxsb',
    ticker: 'KXSB-27-BUF', eventTicker: 'KXSB-27', seriesTicker: 'KXSB',
    yesBid: .16, yesAsk: .17, spread: .01, lastPrice: .18,
    status: 'active', priceBasis: 'bid_ask_midpoint', ...overrides };
}
function collection(quotes = [quote()], overrides = {}) {
  return { schemaVersion: 1, season: 2026, capturedAt: stamp(NOW), quotes, warnings: [], ...overrides };
}

test('futures contract identities match season, actual division/conference, seed and aliases', () => {
  for (const [ticker, id, metric] of [
    ['KXSB-27-BUF', 'BUF', 'champion'], ['KXNFLPLAYOFF-27-BUF', 'BUF', 'playoff'],
    ['KXNFLAFCEAST-27-BUF', 'BUF', 'division'], ['KXNFLAFCCHAMP-27-BUF', 'BUF', 'conference'],
    ['KXNFLSEED-27AFC1-BUF', 'BUF', 'seed1'], ['KXNFLSEEDOU-27-BUF2', 'BUF', 'seedLe2'],
    ['KXNFLSEED-27NFC7-LAR', 'LA', 'seed7'], ['KXSB-27-JAC', 'JAX', 'champion'],
  ]) {
    const identity = futureIdentity(ticker, ticker.slice(0, ticker.lastIndexOf('-')), 2026);
    assert.equal(identity.teamId, id);
    assert.equal(identity.metric, metric);
  }
  for (const ticker of ['KXSB-26-BUF', 'KXNFLNFCEAST-27-BUF', 'KXNFLAFCWEST-27-BUF',
    'KXNFLNFCCHAMP-27-BUF', 'KXNFLSEED-27NFC2-BUF', 'KXNFLSEED-27AFC8-BUF',
    'KXNFLSEEDOU-27-BUF8', 'KXSB-27-BUF2', 'KXSB-27-XYZ']) {
    assert.equal(futureIdentity(ticker, ticker.slice(0, ticker.lastIndexOf('-')), 2026), null, ticker);
  }
});

test('normalized quotes preserve exact market midpoint and validate book bounds', () => {
  const valid = validateFutures(collection(), data(), { now: NOW });
  assert.equal(valid.quotes[0].probability, .165);
  assert.equal(valid.quotes[0].lastPrice, .18);
  assert.match(valid.quotes[0].marketUrl, /^https:\/\/kalshi\.com\/markets\/kxsb\/super-bowl\//);
  for (const override of [{ yesBid: .18 }, { probability: .18 }, { spread: .1 },
    { yesBid: 0, yesAsk: 1, spread: 1, probability: .5 }, { status: 'settled' },
    { priceBasis: 'last_trade' }, { teamId: 'LA' }, { metric: 'division' },
    { quoteAsOf: '2026-12-05T19:00:00Z' }, { quoteAsOf: '2026-12-05T18:00:00' }]) {
    assert.equal(validateFutures(collection([quote(override)]), data(), { now: NOW }), null);
  }
  assert.equal(validateFutures(collection([quote(), quote()]), data(), { now: NOW }), null);
});

test('boundary and thin-book quotes stay as quoted without artificial renormalization', () => {
  for (const [bid, ask, basis] of [[0, .01, 'one_sided_boundary_midpoint'],
    [.99, 1, 'one_sided_boundary_midpoint'], [.1, .3, 'bid_ask_midpoint_wide']]) {
    const payload = collection([quote({ yesBid: bid, yesAsk: ask, probability: (bid + ask) / 2,
      spread: ask - bid, priceBasis: basis })]);
    assert.equal(validateFutures(payload, data(), { now: NOW }).quotes[0].probability, (bid + ask) / 2);
  }
});

test('quote-only changes are distinguished from timestamp refreshes and from book-width changes', () => {
  const first = applyFuturesQuotes(data(), { futures: collection() }, { now: NOW });
  assert.equal(first.futuresChanged, true);
  const fresher = collection([quote({ quoteAsOf: stamp(NOW + 30000) })], { capturedAt: stamp(NOW + 30000) });
  const metadata = applyFuturesQuotes(first.data, { futures: fresher }, { now: NOW + 30000 });
  assert.equal(metadata.futuresChanged, false);
  assert.equal(metadata.displayChanged, true);
  const wider = collection([quote({ yesBid: .15, yesAsk: .18, spread: .03 })]);
  assert.notEqual(futuresSignature(collection()), futuresSignature(wider));
  assert.equal(applyFuturesQuotes(first.data, { futures: wider }, { now: NOW }).futuresChanged, true);
});

test('outages retain original observations with age labels; fresh empty feeds remove closed markets', () => {
  const first = applyFuturesQuotes(data(), { futures: collection() }, { now: NOW }).data;
  const outage = applyFuturesQuotes(first, null, { now: NOW + 3600000 });
  assert.equal(outage.futuresChanged, false);
  assert.equal(outage.data.futures.quotes[0].probability, .165);
  assert.equal(outage.data.futures.quotes[0].quoteAsOf, stamp(NOW));
  assert.equal(outage.data.futures.quotes[0].stale, true);
  const empty = applyFuturesQuotes(first, { futures: collection([]) }, { now: NOW });
  assert.equal(empty.data.futures.quotes.length, 0);
  assert.equal(empty.futuresChanged, true);
  const wrongSeason = applyFuturesQuotes(first, { futures: collection([], { season: 2025 }) }, { now: NOW });
  assert.equal(wrongSeason.data.futures.quotes.length, 1);
});

test('delayed publications and individual cached rows cannot overwrite newer prices', () => {
  const fresh = collection([quote({ yesBid: .18, yesAsk: .2, probability: .19, spread: .02 })]);
  const first = applyFuturesQuotes(data(), { futures: fresh }, { now: NOW }).data;
  const older = collection([quote({ quoteAsOf: stamp(NOW - 30000) })], { capturedAt: stamp(NOW - 30000) });
  assert.equal(applyFuturesQuotes(first, { futures: older }, { now: NOW }).data.futures.quotes[0].probability, .19);
  const cached = { ...older, capturedAt: stamp(NOW) };
  assert.equal(applyFuturesQuotes(first, { futures: cached }, { now: NOW }).data.futures.quotes[0].probability, .19);
});

test('malformed and stale rows cannot masquerade as an explicitly empty publication', () => {
  const first = applyFuturesQuotes(data(), { futures: collection() }, { now: NOW }).data;
  for (const invalid of [
    collection([quote({ probability: .9 })]),
    collection([quote({ quoteAsOf: stamp(NOW - 3600000) })]),
    collection([quote(), quote({ ticker: 'KXSB-27-LAR', teamId: 'LA', probability: .8 })]),
  ]) {
    const result = applyFuturesQuotes(first, { futures: invalid }, { now: NOW });
    assert.equal(result.futuresChanged, false);
    assert.equal(result.data.futures.quotes.length, 1);
    assert.equal(result.data.futures.quotes[0].probability, .165);
    assert.equal(result.data.futures.quotes[0].quoteAsOf, stamp(NOW));
  }
});

test('live refresh reports futures changes without resetting the game model', async () => {
  let current = data(), update;
  const feed = createLiveFeed({
    getData: () => current, now: () => NOW, documentRef: null,
    onUpdate: value => { update = value; current = value.data; },
    fetchImpl: async url => ({ ok: true, json: async () => url.includes('kalshi.json')
      ? { schemaVersion: 1, season: 2026, capturedAt: stamp(NOW), markets: [], futures: collection() }
      : { events: [] } }),
  });
  await feed.refresh();
  assert.equal(update.modelChanged, false);
  assert.equal(update.futuresChanged, true);
  assert.equal(update.displayChanged, true);
  assert.equal(current.futures.quotes[0].probability, .165);
  const repeated = await feed.refresh();
  assert.equal(repeated.modelChanged, false);
  assert.equal(repeated.futuresChanged, false);
  feed.stop();
});
