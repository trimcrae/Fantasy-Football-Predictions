import test from 'node:test';
import assert from 'node:assert/strict';
import { supplementListing, LISTING_URL } from '../seed-listing.mjs';
import { createLiveFeed } from '../live.mjs';
import { firstSeedQuote } from '../first-seed.mjs';

const now = Date.parse('2026-12-14T00:22:30Z');
const asOf = new Date(now).toISOString();
const data = { season: 2026, teams: ['BUF', 'DEN', 'PIT'].map((id, i) => ({
  id, name: ['Buffalo Bills', 'Denver Broncos', 'Pittsburgh Steelers'][i], conference: 'AFC',
})) };
const price = (id, oddsDecimal, oddsFractional, bookmakerCode = 'SK') => ({
  betId: id, bookmakerCode, oddsDecimal, oddsFractional, betFeedTimestamp: asOf, status: 'ACTIVE',
});
const marketId = 3581976417;
const fixture = () => ({
  marketId, eventName: 'NFL', marketName: 'AFC#1st Seed', marketTypeName: '1st Seed',
  subeventType: 'OUTRIGHT', subeventName: 'AFC', subeventStartTime: '2027-02-17T00:00:00Z',
  bets: data.teams.map(({ name }, i) => ({ marketId, betName: name, betId: i })),
  odds: [price(0, 1.5, '1/2'), price(1, 2.5, '3/2'), { ...price(2, 50, '49/1'), status: 'FAILED' }],
});
const publication = { season: 2026, seedMarkets: { version: 1, season: 2026, books: {
  'AFC-Polymarket': { provider: 'Polymarket', observedAt: asOf,
    url: 'https://polymarket.com/event/pro-football-2026-27-afc-1-seed',
    prices: { BUF: { bid: .45, ask: .55, observedAt: asOf } } },
  'NFC-Flutter': { withdrawn: true, observedAt: asOf },
} } };

test('a browser listing fills only a missing book, keeps exchange data and honors withdrawals', async () => {
  const merged = await supplementListing(publication, data, now, async url => {
    assert.equal(url, LISTING_URL);
    return [fixture()];
  });
  const books = merged.seedMarkets.books;
  assert.equal(books['AFC-Polymarket'], publication.seedMarkets.books['AFC-Polymarket']);
  assert.deepEqual(books['AFC-Flutter'].odds, { BUF: 1.5, DEN: 2.5 });
  assert.equal(books['AFC-Flutter'].observedAt, asOf);
  assert.equal(books['NFC-Flutter'].withdrawn, true);
  assert.equal(await supplementListing(merged, data, now + 1000, assert.fail), merged);
  assert.equal(await supplementListing(publication, { ...data, season: 2027 }, now, assert.fail), publication);
  assert.ok(!publication.seedMarkets.books['AFC-Flutter']);
});

test('a mismatched or incomplete sportsbook listing leaves the original publication intact', async () => {
  for (const damage of [
    m => { m.marketId++; }, m => { m.subeventName = 'NFC'; }, m => { m.subeventStartTime = '2026-02-01'; },
    m => { m.marketTypeName = 'Winner'; }, m => { m.bets[1].betName = 'Green Bay Packers'; },
    m => { m.odds.push(m.odds[0]); }, m => { m.odds.push(price(2, 21, '20/1', 'FB')); },
    m => { m.odds[1].oddsDecimal = 1.4; }, m => { m.odds[0].status = 'SUSPENDED'; },
    m => { m.odds[0].betFeedTimestamp = '2027-01-01T00:00:00Z'; },
  ]) {
    const market = fixture();
    damage(market);
    assert.equal(await supplementListing(publication, data, now, async () => [market]), publication);
  }
});

test('live sportsbook checks are rate limited and a failure leaves exchange odds available', async () => {
  let current = { ...data, games: [], model: { tieProbability: 0 } }, clock = now, checks = 0;
  const options = [];
  const feed = createLiveFeed({ getData: () => current, now: () => clock, documentRef: null, windowRef: null,
    sportsbookFallback: true, onUpdate: update => { current = update.data; },
    fetchImpl: async (url, opts) => {
      if (url === LISTING_URL) {
        options.push(opts);
        if (++checks === 1) throw new Error('unavailable');
        return { ok: true, json: () => [fixture()] };
      }
      return { ok: true, json: () => url.includes('kalshi.json') ? publication : { events: [] } };
    } });
  await feed.refresh();
  assert.equal(firstSeedQuote(current, 'BUF').probability, .5);
  clock += 30000;
  await feed.refresh();
  assert.equal(checks, 1);
  clock += 270000;
  await feed.refresh();
  feed.stop();
  assert.equal(checks, 2);
  assert.equal(options[0].credentials, 'omit');
  assert.equal(options[0].referrerPolicy, 'no-referrer');
  assert.ok(Math.abs(firstSeedQuote(current, 'BUF').probability - .5625) < 1e-9);
});

test('Paddy Power cannot supply a price, block the other books or count toward field completeness', async () => {
  const market = fixture();
  const excluded = [price(0, 2, '1/1', 'PP'), price(1, 1.8, '4/5', 'PP'), price(2, 21, '20/1', 'PP')];
  market.odds = excluded;
  assert.equal(await supplementListing(publication, data, now, async () => [market]), publication);
  const previous = structuredClone(publication);
  previous.seedMarkets.books['AFC-Flutter'] = { observedAt: asOf, provider: 'Paddy Power',
    url: 'https://www.oddschecker.com/american-football/nfl/afc/1st-seed', odds: { BUF: 2, DEN: 1.8 } };
  for (const [code, name] of [['SK', 'Sky Bet'], ['FB', 'Betfair Sportsbook']]) {
    market.odds = [...excluded, price(0, 1.5, '1/2', code), price(1, 2.5, '3/2', code)];
    const result = await supplementListing(previous, data, now, async () => [market]);
    assert.equal(result.seedMarkets.books['AFC-Flutter'].provider, name);
    assert.deepEqual(result.seedMarkets.books['AFC-Flutter'].odds, { BUF: 1.5, DEN: 2.5 });
  }
});
