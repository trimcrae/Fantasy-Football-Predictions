/** One price per independent operator, only for the conference's actual No. 1 seed. */
export const SEED_MAX_AGE_MS = 15 * 60 * 1000;
// The same eligible books and tie-break order apply to live and saved listings.
export const SEED_SPORTSBOOKS = Object.freeze({ SK: 'Sky Bet', FB: 'Betfair Sportsbook' });
const FLUTTER = new Set(Object.values(SEED_SPORTSBOOKS));
const METRICS = ['bye', 'seed1', 'seedLe1'];
const time = value => typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
const fresh = (value, now) => time(value) >= now - SEED_MAX_AGE_MS && time(value) <= now + 60000;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
export function validSportsbook(book, conference) {
  if (!FLUTTER.has(book?.provider) || book.withdrawn || !object(book.odds)
    || book.url !== `https://www.oddschecker.com/american-football/nfl/${conference.toLowerCase()}/1st-seed`) return false;
  const odds = Object.values(book.odds);
  if (odds.length < 2 || odds.some(price => !Number.isFinite(price) || price <= 1)) return false;
  const total = odds.reduce((sum, price) => sum + 1 / price, 0);
  return total >= 1 && total <= 1.35;
}

const validBook = (book, group, conference, season) => {
  if (group === 'Flutter') return validSportsbook(book, conference);
  const slug = conference.toLowerCase();
  const years = season + '-' + String((season + 1) % 100).padStart(2, '0');
  return book.provider === 'Polymarket' && object(book.prices)
    && book.url === `https://polymarket.com/event/pro-football-${years}-${slug}-1-seed`;
};

/** Independently age each conference and operator. A failed fetch has no newer clock. */
export function mergeSeedMarkets(previous, incoming, { season, teams }, now) {
  const books = {};
  for (const collection of [previous, incoming]) {
    if (collection?.version !== 1 || collection.season !== season || !object(collection.books)) continue;
    for (const [key, book] of Object.entries(collection.books)) {
      const match = /^(AFC|NFC)-(Flutter|Polymarket)$/.exec(key);
      if (!match || !object(book) || !fresh(book.observedAt, now)
        || time(book.observedAt) < time(books[key]?.observedAt)) continue;
      const [, conference, group] = match;
      if (book.withdrawn === true) {
        books[key] = { withdrawn: true, observedAt: book.observedAt };
        continue;
      }
      if (!validBook(book, group, conference, season)) continue;
      const prices = group === 'Flutter' ? book.odds : book.prices;
      if (Object.keys(prices).some(id => !teams.some(t => t.id === id && t.conference === conference))) continue;
      if (group === 'Flutter') books[key] = book;
      else books[key] = { ...book, prices: Object.fromEntries(Object.entries(prices).filter(([, p]) =>
        fresh(p?.observedAt, now) && time(p.observedAt) <= time(book.observedAt))) };
    }
  }
  return Object.keys(books).length ? { version: 1, season, books } : undefined;
}

function exchange(name, url, bid, ask, quoteAsOf) {
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask >= 1 || bid > ask) return null;
  const width = ask - bid;
  if (width > .30 + 1e-9) return null;
  return { name, url, bid, ask, probability: (bid + ask) / 2, quoteAsOf,
    weight: .10 / Math.max(.10, width) };
}

function average(teamId, season, inputs) {
  const total = inputs.reduce((sum, q) => sum + q.weight, 0);
  const marketSources = inputs.map(q => ({ ...q, weight: q.weight / total }));
  const mean = field => marketSources.reduce((sum, q) => sum + q.weight * (q[field] ?? q.probability), 0);
  // Weighted bounds are uncertainty inputs for the general fit, not tradable prices.
  const yesBid = mean('bid'), yesAsk = mean('ask');
  return { teamId, metric: 'bye', status: 'active', probability: mean('probability'),
    ticker: `NFL-${season}-1SEED-${teamId}`, priceBasis: 'seed_consensus',
    yesBid, yesAsk, spread: yesAsk - yesBid, marketSources,
    quoteAsOf: marketSources.map(q => q.quoteAsOf).sort((a, b) => time(a) - time(b))[0] };
}

/** Keep the Kalshi feed intact so repeated polls and replay never average an average. */
export function marketQuotes(futures) {
  const raw = futures?.quotes || [], collection = futures?.seedMarkets;
  if (collection?.version !== 1 || collection.season !== futures.season || !object(collection.books)) return raw;
  const replacements = new Map();
  for (const conference of ['AFC', 'NFC']) {
    const book = collection.books[`${conference}-Flutter`], poly = collection.books[`${conference}-Polymarket`];
    // Offline snapshots can reach calibration without passing through the live merge.
    const odds = validSportsbook(book, conference) ? book.odds : {}, prices = poly?.prices || {};
    const total = Object.values(odds).reduce((sum, price) => sum + 1 / price, 0);
    for (const id of new Set([...Object.keys(odds), ...Object.keys(prices)])) {
      const inputs = [];
      if (odds[id]) inputs.push({ name: book.provider, url: book.url, decimalOdds: odds[id],
        probability: (1 / odds[id]) / total, weight: 1, quoteAsOf: book.observedAt });
      const p = prices[id];
      const other = p && exchange('Polymarket', poly.url, p.bid, p.ask, p.observedAt);
      if (other) inputs.push(other);
      if (!inputs.length) continue;
      const quote = METRICS.map(metric => raw.find(q => q.teamId === id && q.metric === metric
        && !q.stale && q.status === 'active')).find(Boolean);
      const kalshi = quote && exchange('Kalshi', quote.marketUrl, quote.yesBid, quote.yesAsk, quote.quoteAsOf);
      if (kalshi) inputs.unshift(kalshi);
      replacements.set(id, average(id, futures.season, inputs));
    }
  }
  if (!replacements.size) return raw;
  return raw.filter(q => !replacements.has(q.teamId) || !METRICS.includes(q.metric)).concat([...replacements.values()]);
}
