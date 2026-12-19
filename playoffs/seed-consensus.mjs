/** One price per exchange, only for the conference's actual No. 1 seed. */
export const SEED_MAX_AGE_MS = 15 * 60 * 1000;
const METRICS = ['bye', 'seed1', 'seedLe1'];
const time = value => typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
const fresh = (value, now) => time(value) >= now - SEED_MAX_AGE_MS && time(value) <= now + 60000;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
function validPolymarket(book, conference, season) {
  const slug = conference.toLowerCase();
  const years = season + '-' + String((season + 1) % 100).padStart(2, '0');
  return book?.provider === 'Polymarket' && !book.withdrawn && object(book.prices)
    && book.url === `https://polymarket.com/event/pro-football-${years}-${slug}-1-seed`;
}

/** Independently age each conference. A failed fetch has no newer clock. */
export function mergeSeedMarkets(previous, incoming, { season, teams }, now) {
  const books = {};
  for (const collection of [previous, incoming]) {
    if (collection?.version !== 1 || collection.season !== season || !object(collection.books)) continue;
    for (const [key, book] of Object.entries(collection.books)) {
      const match = /^(AFC|NFC)-Polymarket$/.exec(key);
      if (!match || !object(book) || !fresh(book.observedAt, now)
        || time(book.observedAt) < time(books[key]?.observedAt)) continue;
      const [, conference] = match;
      if (book.withdrawn === true && (book.provider == null || book.provider === 'Polymarket')) {
        books[key] = { withdrawn: true, observedAt: book.observedAt };
        continue;
      }
      if (!validPolymarket(book, conference, season)) continue;
      const { prices } = book;
      if (Object.keys(prices).some(id => !teams.some(t => t.id === id && t.conference === conference))) continue;
      books[key] = { ...book, prices: Object.fromEntries(Object.entries(prices).filter(([, p]) =>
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
  const mean = field => marketSources.reduce((sum, q) => sum + q.weight * q[field], 0);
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
    const poly = collection.books[`${conference}-Polymarket`];
    // A saved forecast can reach calibration without passing through the live merge.
    if (!validPolymarket(poly, conference, futures.season)) continue;
    for (const [id, p] of Object.entries(poly.prices)) {
      const other = p && exchange('Polymarket', poly.url, p.bid, p.ask, p.observedAt);
      if (!other) continue;
      const quote = METRICS.map(metric => raw.find(q => q.teamId === id && q.metric === metric
        && !q.stale && q.status === 'active')).find(Boolean);
      const kalshi = quote && exchange('Kalshi', quote.marketUrl, quote.yesBid, quote.yesAsk, quote.quoteAsOf);
      replacements.set(id, average(id, futures.season, kalshi ? [kalshi, other] : [other]));
    }
  }
  if (!replacements.size) return raw;
  return raw.filter(q => !replacements.has(q.teamId) || !METRICS.includes(q.metric)).concat([...replacements.values()]);
}
