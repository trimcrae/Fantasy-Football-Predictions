/** Validate the public, normalized NFL futures feed without changing its prices. */
import { marketQuotes, mergeSeedMarkets, SEED_MAX_AGE_MS } from './seed-consensus.mjs?v=20261214-seed-consensus';
export const FUTURES_MAX_AGE_MS = SEED_MAX_AGE_MS;
const ALIGNMENT = {};
for (const [conference, divisions] of Object.entries({
  AFC: { East: 'BUF MIA NE NYJ', North: 'BAL CIN CLE PIT', South: 'HOU IND JAX TEN', West: 'DEN KC LAC LV' },
  NFC: { East: 'DAL NYG PHI WAS', North: 'CHI DET GB MIN', South: 'ATL CAR NO TB', West: 'ARI LA SEA SF' },
})) for (const [division, ids] of Object.entries(divisions)) {
  for (const id of ids.split(' ')) ALIGNMENT[id] = { conference, division };
}
const PRICE_BASES = new Set(['bid_ask_midpoint', 'bid_ask_midpoint_wide', 'one_sided_boundary_midpoint']);
const SERIES = new Set(['KXSB', 'KXNFLPLAYOFF', 'KXNFL1SEED', 'KXNFLSEED', 'KXNFLSEEDOU',
  ...['AFC', 'NFC'].flatMap(conference => ['CHAMP', 'EAST', 'NORTH', 'SOUTH', 'WEST'].map(suffix => `KXNFL${conference}${suffix}`))]);
const probability = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
const time = value => typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const teamId = value => ({ JAC: 'JAX', LAR: 'LA' }[value] || value);

export function futureIdentity(ticker, eventTicker, season) {
  if (typeof ticker !== 'string' || typeof eventTicker !== 'string' || !Number.isInteger(season)) return null;
  if (ticker.startsWith('KXNFL1SEED-')) {
    // This family uses the regular-season year, unlike the championship-year
    // suffix on KXNFLSEED and the other season futures.
    const first = ticker.match(/^KXNFL1SEED-(AFC|NFC)(\d{2})-([A-Z]+)$/);
    if (!first || first[2] !== String(season % 100).padStart(2, '0')
      || eventTicker !== ticker.slice(0, ticker.lastIndexOf('-'))) return null;
    const id = teamId(first[3]);
    return ALIGNMENT[id]?.conference === first[1]
      ? { teamId: id, metric: 'bye', seriesTicker: 'KXNFL1SEED' } : null;
  }
  const year = String((season + 1) % 100).padStart(2, '0');
  const match = ticker.match(/^(KXSB|KXNFLPLAYOFF|KXNFL(?:AFC|NFC)(?:CHAMP|EAST|NORTH|SOUTH|WEST)|KXNFLSEED|KXNFLSEEDOU)-(\d{2})(AFC|NFC)?([1-7])?-([A-Z]+)([1-7])?$/);
  if (!match || match[2] !== year || eventTicker !== ticker.slice(0, ticker.lastIndexOf('-'))) return null;
  const [, series, , conference, seed, rawTeam, threshold] = match;
  const id = teamId(rawTeam), alignment = ALIGNMENT[id];
  if (!alignment) return null;
  let metric;
  if (series === 'KXNFLSEED') {
    if (!seed || threshold || conference !== alignment.conference) return null;
    metric = 'seed' + seed;
  } else if (series === 'KXNFLSEEDOU') {
    if (!threshold || conference || seed) return null;
    metric = 'seedLe' + threshold;
  } else {
    if (conference || seed || threshold) return null;
    if (series === 'KXSB') metric = 'champion';
    else if (series === 'KXNFLPLAYOFF') metric = 'playoff';
    else if (series === 'KXNFL' + alignment.conference + 'CHAMP') metric = 'conference';
    else if (series === 'KXNFL' + alignment.conference + alignment.division.toUpperCase()) metric = 'division';
    else return null;
  }
  return { teamId: id, metric, seriesTicker: series };
}

function marketUrl(quote) {
  const series = quote.seriesTicker;
  const slug = series === 'KXNFL1SEED' ? `pro-football-${quote.eventTicker.split('-')[1].slice(0, 3).toLowerCase()}-1-seed`
    : { KXSB: 'super-bowl', KXNFLPLAYOFF: 'pro-football-playoff-qualifiers',
    KXNFLAFCCHAMP: 'american-football-conference-champion',
    KXNFLNFCCHAMP: 'national-football-conference-champion' }[series] || series.toLowerCase();
  return 'https://kalshi.com/markets/' + series.toLowerCase() + '/' + slug + '/'
    + quote.eventTicker.toLowerCase() + '?op_market_ticker=' + encodeURIComponent(quote.ticker);
}

/** null means an invalid/old publication, distinct from a valid empty market list. */
export function validateFutures(payload, data, { now = Date.now(), allowStale = false,
  maxAgeMs = FUTURES_MAX_AGE_MS } = {}) {
  if (!payload || payload.schemaVersion !== 1 || payload.season !== data.season
    || !Array.isArray(payload.quotes) || payload.quotes.length > 1000) return null;
  const captured = time(payload.capturedAt), fetched = time(payload.source?.fetchedAt || payload.capturedAt);
  if (captured === null || fetched === null || captured > fetched || fetched > now + 60000
    || !allowStale && now - fetched > maxAgeMs) return null;
  const partial = Object.hasOwn(payload, 'completedSeries');
  if (partial && (!Array.isArray(payload.completedSeries)
    || payload.completedSeries.some(series => !SERIES.has(series))
    || new Set(payload.completedSeries).size !== payload.completedSeries.length)) return null;
  if (payload.failedSeries !== undefined && (!Array.isArray(payload.failedSeries)
    || payload.failedSeries.some(series => !SERIES.has(series) || payload.completedSeries?.includes(series)))) return null;
  if ((partial || payload.seriesAsOf !== undefined) && (!Array.isArray(payload.sources) || payload.sources.some(source => !source || !SERIES.has(source.seriesTicker)
    || time(source.fetchedAt) === null || time(source.fetchedAt) > fetched
    || !Number.isFinite(Number(source.cacheAgeSeconds || 0)) || Number(source.cacheAgeSeconds || 0) < 0))) return null;
  if (payload.seriesAsOf !== undefined) {
    if (!payload.seriesAsOf || typeof payload.seriesAsOf !== 'object' || Array.isArray(payload.seriesAsOf)) return null;
    const observations = seriesObservations(payload);
    if (Object.entries(payload.seriesAsOf).some(([series, at]) => !SERIES.has(series) || time(at) === null
      || !observations.has(series) || time(at) > observations.get(series))) return null;
  }
  const known = new Set(data.teams.map(team => team.id)), seen = new Set(), quotes = [];
  const warnings = (Array.isArray(payload.warnings) ? payload.warnings : [])
    .filter(value => typeof value === 'string').slice(0, 1000);
  for (const quote of payload.quotes) {
    const identity = quote && futureIdentity(quote.ticker, quote.eventTicker, data.season);
    const observed = time(quote?.quoteAsOf);
    const valid = identity && known.has(identity.teamId) && identity.teamId === quote.teamId
      && identity.metric === quote.metric && identity.seriesTicker === quote.seriesTicker
      && quote.status === 'active' && PRICE_BASES.has(quote.priceBasis)
      && ['yesBid', 'yesAsk', 'probability', 'spread'].every(field => probability(quote[field]))
      && quote.yesBid <= quote.yesAsk && !(quote.yesBid === 0 && quote.yesAsk === 1)
      && Math.abs(quote.probability - (quote.yesBid + quote.yesAsk) / 2) < 1e-9
      && Math.abs(quote.spread - quote.yesAsk + quote.yesBid) < 1e-9
      && observed !== null && observed <= fetched && observed <= now + 60000;
    if (!valid || !allowStale && !partial && now - observed > maxAgeMs) {
      // Only an explicitly empty upstream list means markets disappeared.
      // A malformed/aged partial publication must never erase a good anchor.
      return null;
    }
    const key = identity.teamId + ':' + identity.metric;
    // Ambiguous duplicates invalidate the publication, preserving last known data.
    if (seen.has(key)) return null;
    seen.add(key);
    const clean = { ...quote, marketUrl: marketUrl(quote), stale: now - observed > maxAgeMs };
    delete clean.marketSources;
    quotes.push(clean);
  }
  quotes.sort((a, b) => (a.teamId + ':' + a.metric).localeCompare(b.teamId + ':' + b.metric));
  return { ...payload, quotes, warnings, stale: quotes.some(quote => quote.stale) };
}

/** A complete series can remove absent contracts only at its own source clock. */
function seriesObservations(futures) {
  const observations = new Map();
  for (const source of futures?.sources || []) {
    const fetched = time(source.fetchedAt), age = Number(source.cacheAgeSeconds || 0);
    if (!SERIES.has(source.seriesTicker) || fetched === null || !Number.isFinite(age) || age < 0) continue;
    const observed = fetched - age * 1000;
    observations.set(source.seriesTicker, Math.min(observations.get(source.seriesTicker) ?? Infinity, observed));
  }
  return observations;
}

/** Prices AND book bounds affect calibration; transport metadata does not. */
export function futuresSignature(futures) {
  return JSON.stringify(marketQuotes(futures).map(quote => [
    quote.teamId, quote.metric, quote.ticker, quote.probability, quote.yesBid, quote.yesAsk,
    quote.marketSources?.map(q => [q.name, q.probability, q.weight]),
  ]).sort((a, b) => String(a).localeCompare(String(b))));
}

/** Keep a last good observation on an outage, without labelling it freshly observed. */
export function applyFuturesQuotes(data, publication, { now = Date.now(), allowStaleIncoming = false } = {}) {
  const previous = validateFutures(data.futures, data, { now, allowStale: true });
  let incoming = validateFutures(publication?.futures, data, { now, allowStale: allowStaleIncoming });
  const partial = incoming && Object.hasOwn(incoming, 'completedSeries');
  if (incoming && previous && !partial && time(incoming.capturedAt) < time(previous.capturedAt)) incoming = null;
  const seedMarkets = mergeSeedMarkets(data.futures?.seedMarkets,
    publication?.seedMarkets ?? publication?.futures?.seedMarkets, data, now);
  let futures = incoming || previous;
  if (!futures && seedMarkets) {
    const capturedAt = Object.values(seedMarkets.books).map(book => book.observedAt).sort().at(-1);
    futures = { schemaVersion: 1, season: data.season, capturedAt, quotes: [], warnings: [], stale: false };
  }
  if (!futures) {
    if (!data.futures) return { data, futuresChanged: false, displayChanged: false };
    const clean = { ...data };
    delete clean.futures;
    return { data: clean, futuresChanged: !!data.futures.quotes?.length, displayChanged: true };
  }
  if (incoming) {
    const key = quote => quote.teamId + ':' + quote.metric;
    const old = new Map((previous?.quotes || []).map(quote => [key(quote), quote]));
    const observed = seriesObservations(incoming);
    const watermarks = Object.fromEntries(Object.entries(previous?.seriesAsOf || {}).filter(([series, value]) =>
      SERIES.has(series) && time(value) !== null && time(value) <= now + 60000));
    const complete = new Map();
    // A server can complete this family in an earlier poll and refresh only
    // another one now. Its retained, source-bounded coverage still supersedes
    // an older local quote, even when that completed poll is no longer fresh.
    for (const [series, value] of Object.entries(incoming.seriesAsOf || {})) {
      const at = time(value);
      if (at < (time(watermarks[series]) ?? -Infinity)) continue;
      complete.set(series, at); watermarks[series] = value;
    }
    for (const series of partial ? incoming.completedSeries : []) {
      const at = observed.get(series);
      if (at === undefined || now - at > FUTURES_MAX_AGE_MS
        || incoming.quotes.some(quote => quote.seriesTicker === series && quote.stale)) continue;
      if (at < (time(watermarks[series]) ?? -Infinity)) continue;
      complete.set(series, at); watermarks[series] = new Date(at).toISOString();
    }
    // Legacy publications were complete. Partial feeds must identify each
    // successfully refreshed series; missing/failed families retain old quotes.
    const freshLegacy = !partial && !incoming.stale
      && now - time(incoming.source?.fetchedAt || incoming.capturedAt) <= FUTURES_MAX_AGE_MS;
    const merged = new Map((partial || !freshLegacy ? previous?.quotes || [] : []).map(quote => [key(quote), quote]));
    const present = new Set(incoming.quotes.map(key));
    for (const [identity, quote] of merged) if (!present.has(identity)
      && complete.has(quote.seriesTicker) && complete.get(quote.seriesTicker) >= time(quote.quoteAsOf)) merged.delete(identity);
    for (const quote of incoming.quotes) {
      const prior = old.get(key(quote));
      // A cached partial payload must not resurrect a market removed by a
      // newer complete series, or overwrite a newer locally observed price.
      if (!prior && (time(quote.quoteAsOf) <= (time(previous?.seriesAsOf?.[quote.seriesTicker]) ?? -Infinity)
        || time(quote.quoteAsOf) < (time(watermarks[quote.seriesTicker]) ?? -Infinity))) continue;
      merged.set(key(quote), prior && time(prior.quoteAsOf) > time(quote.quoteAsOf) ? prior : quote);
    }
    const groups = new Map(), previousObserved = seriesObservations(previous);
    for (const source of previous?.sources || []) {
      if (!groups.has(source.seriesTicker)) groups.set(source.seriesTicker, []);
      groups.get(source.seriesTicker).push(source);
    }
    for (const series of new Set((incoming.sources || []).map(source => source.seriesTicker))) {
      if ((observed.get(series) ?? -Infinity) >= (previousObserved.get(series) ?? -Infinity)) {
        groups.set(series, incoming.sources.filter(source => source.seriesTicker === series));
      }
    }
    futures = { ...incoming, quotes: [...merged.values()].sort((a, b) => key(a).localeCompare(key(b))),
      ...(groups.size ? { sources: [...groups.values()].flat() } : {}),
      ...(Object.keys(watermarks).length ? { seriesAsOf: watermarks } : {}) };
    if (previous && time(previous.capturedAt) > time(futures.capturedAt)) futures.capturedAt = previous.capturedAt;
    if (previous && time(previous.source?.fetchedAt || previous.capturedAt) > time(futures.source?.fetchedAt || futures.capturedAt)) {
      futures.source = { ...(futures.source || {}), fetchedAt: previous.source?.fetchedAt || previous.capturedAt };
    }
    futures.stale = futures.quotes.some(quote => quote.stale);
  }
  if (seedMarkets) futures.seedMarkets = seedMarkets;
  else delete futures.seedMarkets;
  // An explicitly fresh, empty list removes expired markets. Missing or failed
  // responses retain the prior observation; neither case fabricates a timestamp.
  const futuresChanged = futuresSignature(data.futures) !== futuresSignature(futures);
  const displayChanged = JSON.stringify(data.futures) !== JSON.stringify(futures);
  return { data: displayChanged ? { ...data, futures } : data, futuresChanged, displayChanged };
}
