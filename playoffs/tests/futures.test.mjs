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
    ['KXNFL1SEED-AFC26-BUF', 'BUF', 'bye'], ['KXNFL1SEED-NFC26-LAR', 'LA', 'bye'],
  ]) {
    const identity = futureIdentity(ticker, ticker.slice(0, ticker.lastIndexOf('-')), 2026);
    assert.equal(identity.teamId, id);
    assert.equal(identity.metric, metric);
  }
  for (const ticker of ['KXSB-26-BUF', 'KXNFLNFCEAST-27-BUF', 'KXNFLAFCWEST-27-BUF',
    'KXNFLNFCCHAMP-27-BUF', 'KXNFLSEED-27NFC2-BUF', 'KXNFLSEED-27AFC8-BUF',
    'KXNFLSEEDOU-27-BUF8', 'KXSB-27-BUF2', 'KXSB-27-XYZ',
    'KXNFL1SEED-AFC27-BUF', 'KXNFL1SEED-NFC26-BUF', 'KXNFL1SEED-AFC26-XYZ',
    'KXNFL1SEED-26AFC-BUF', 'KXNFL1SEED-AFC26-BUF2']) {
    assert.equal(futureIdentity(ticker, ticker.slice(0, ticker.lastIndexOf('-')), 2026), null, ticker);
  }
});

test('dedicated first-seed quotes retain their exact price and verified public route', () => {
  const firstSeed = quote({ metric: 'bye', ticker: 'KXNFL1SEED-AFC26-BUF',
    eventTicker: 'KXNFL1SEED-AFC26', seriesTicker: 'KXNFL1SEED',
    yesBid: .57, yesAsk: .59, spread: .02, probability: .58, lastPrice: .57 });
  const result = validateFutures(collection([firstSeed]), data(), { now: NOW });
  assert.equal(result.quotes[0].probability, .58);
  assert.equal(result.quotes[0].metric, 'bye');
  assert.equal(result.quotes[0].marketUrl,
    'https://kalshi.com/markets/kxnfl1seed/pro-football-afc-1-seed/kxnfl1seed-afc26?op_market_ticker=KXNFL1SEED-AFC26-BUF');
  assert.equal(validateFutures(collection([{ ...firstSeed, metric: 'conference' }]), data(), { now: NOW }), null);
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

const firstSeedQuote = (overrides = {}) => quote({ metric: 'bye', ticker: 'KXNFL1SEED-AFC26-BUF',
  eventTicker: 'KXNFL1SEED-AFC26', seriesTicker: 'KXNFL1SEED',
  probability: .58, yesBid: .57, yesAsk: .59, spread: .02, ...overrides });
function partial(quotes, completedSeries, at = NOW, sources = null) {
  return collection(quotes, { capturedAt: stamp(at), source: { fetchedAt: stamp(at) }, completedSeries,
    sources: sources || completedSeries.map(seriesTicker => ({ seriesTicker, fetchedAt: stamp(at), cacheAgeSeconds: 0 })) });
}

test('fresh completed futures update independently while failed families retain their original observations', () => {
  const old = NOW - 3600000;
  const original = { ...data(), futures: collection([quote({ quoteAsOf: stamp(old) }),
    firstSeedQuote({ quoteAsOf: stamp(old) })], { capturedAt: stamp(old) }) };
  const incoming = partial([quote(), firstSeedQuote({ quoteAsOf: stamp(old) })], ['KXSB'], NOW,
    [{ seriesTicker: 'KXSB', fetchedAt: stamp(NOW), cacheAgeSeconds: 0 },
      { seriesTicker: 'KXNFL1SEED', fetchedAt: stamp(old), cacheAgeSeconds: 0 }]);
  incoming.failedSeries = ['KXNFL1SEED'];
  const result = applyFuturesQuotes(original, { futures: incoming }, { now: NOW });
  const rows = new Map(result.data.futures.quotes.map(row => [row.metric, row]));
  assert.equal(rows.get('champion').quoteAsOf, stamp(NOW));
  assert.equal(rows.get('champion').stale, false);
  assert.equal(rows.get('bye').probability, .58);
  assert.equal(rows.get('bye').quoteAsOf, stamp(old));
  assert.equal(rows.get('bye').stale, true);
  assert.equal(result.data.futures.stale, true);
});

test('missing first-seed quotes survive partial updates and disappear only after that series completes', () => {
  const original = { ...data(), futures: collection([quote(), firstSeedQuote()]) };
  const updated = applyFuturesQuotes(original, { futures: partial([quote({ quoteAsOf: stamp(NOW + 30000) })],
    ['KXSB'], NOW + 30000) }, { now: NOW + 30000 }).data;
  assert.equal(updated.futures.quotes.find(row => row.metric === 'bye').probability, .58);
  const closed = applyFuturesQuotes(updated, { futures: partial([], ['KXNFL1SEED'], NOW + 60000) }, { now: NOW + 60000 }).data;
  assert.deepEqual(closed.futures.quotes.map(row => row.metric), ['champion']);
  const cached = partial([firstSeedQuote()], [], NOW + 90000);
  const repeated = applyFuturesQuotes(closed, { futures: cached }, { now: NOW + 90000 }).data;
  assert.deepEqual(repeated.futures.quotes.map(row => row.metric), ['champion']);
});

test('old or incomplete series coverage cannot erase anchors or weaken contract validation', () => {
  const original = { ...data(), futures: collection([quote(), firstSeedQuote()]) };
  for (const incoming of [
    partial([], ['KXNFL1SEED'], NOW, [{ seriesTicker: 'KXNFL1SEED', fetchedAt: stamp(NOW), cacheAgeSeconds: 3600 }]),
    partial([], ['KXNFL1SEED'], NOW, []),
    partial([quote({ probability: .9 })], ['KXSB']),
    partial([firstSeedQuote({ ticker: 'KXNFL1SEED-NFC26-BUF' })], ['KXNFL1SEED']),
    partial([], ['UNKNOWN']),
  ]) {
    const result = applyFuturesQuotes(original, { futures: incoming }, { now: NOW });
    assert.equal(result.data.futures.quotes.find(row => row.metric === 'bye').probability, .58);
    assert.equal(result.data.futures.quotes.find(row => row.metric === 'champion').probability, .165);
  }
});

test('fresh partial futures are independent of the game-feed clock and cannot roll newer local quotes back', () => {
  const original = { ...data(), futures: collection([firstSeedQuote({ quoteAsOf: stamp(NOW + 30000) })],
    { capturedAt: stamp(NOW + 30000) }) };
  const incoming = partial([quote(), firstSeedQuote({ probability: .48, yesBid: .47, yesAsk: .49 })], ['KXSB']);
  const result = applyFuturesQuotes(original, { schemaVersion: 1, season: 2026,
    capturedAt: stamp(NOW - 3600000), markets: [], futures: incoming }, { now: NOW + 30000 });
  assert.equal(result.data.futures.quotes.find(row => row.metric === 'champion').probability, .165);
  assert.equal(result.data.futures.quotes.find(row => row.metric === 'bye').probability, .58);
  assert.equal(result.data.futures.quotes.find(row => row.metric === 'bye').quoteAsOf, stamp(NOW + 30000));
});

test('retained server coverage removes older local contracts even when only a different family refreshed', () => {
  const original = { ...data(), futures: collection([quote(), firstSeedQuote()]) };
  const publication = partial([firstSeedQuote({ quoteAsOf: stamp(NOW + 3600000) })], ['KXNFL1SEED'], NOW + 3600000,
    [{ seriesTicker: 'KXSB', fetchedAt: stamp(NOW + 300000), cacheAgeSeconds: 0 },
      { seriesTicker: 'KXNFL1SEED', fetchedAt: stamp(NOW + 3600000), cacheAgeSeconds: 0 }]);
  publication.seriesAsOf = { KXSB: stamp(NOW + 300000) };
  const result = applyFuturesQuotes(original, { futures: publication }, { now: NOW + 3600000 });
  assert.deepEqual(result.data.futures.quotes.map(row => row.metric), ['bye']);
  assert.equal(result.data.futures.quotes[0].probability, .58);
  assert.equal(validateFutures(result.data.futures, data(), { now: NOW + 3600000, allowStale: true }) !== null, true);
  const forged = structuredClone(publication); forged.seriesAsOf.KXSB = stamp(NOW + 300001);
  assert.equal(validateFutures(forged, data(), { now: NOW + 3600000 }), null);
});

test('a quote at the prior closure timestamp stays removed while equality to new coverage remains valid', () => {
  const closed = applyFuturesQuotes(data(), { futures: partial([], ['KXNFL1SEED']) }, { now: NOW }).data;
  const cached = applyFuturesQuotes(closed, { futures: partial([firstSeedQuote()], [], NOW + 30000) },
    { now: NOW + 30000 });
  assert.deepEqual(cached.data.futures.quotes, []);
  assert.equal(cached.futuresChanged, false);

  const fresh = partial([firstSeedQuote({ quoteAsOf: stamp(NOW + 30000) })], ['KXNFL1SEED'], NOW + 30000);
  const reopened = applyFuturesQuotes(cached.data, { futures: fresh }, { now: NOW + 30000 });
  assert.equal(reopened.data.futures.quotes[0].probability, .58);
  assert.equal(reopened.data.futures.quotes[0].quoteAsOf, reopened.data.futures.seriesAsOf.KXNFL1SEED);
  assert.equal(reopened.futuresChanged, true);

  const initial = applyFuturesQuotes(data(), { futures: partial([firstSeedQuote()], ['KXNFL1SEED']) }, { now: NOW });
  assert.equal(initial.data.futures.quotes[0].probability, .58);
});
