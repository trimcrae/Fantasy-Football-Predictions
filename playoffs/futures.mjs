/** Validate the public, normalized NFL futures feed without changing its prices. */
export const FUTURES_MAX_AGE_MS = 15 * 60 * 1000;
const ALIGNMENT = {};
for (const [conference, divisions] of Object.entries({
  AFC: { East: 'BUF MIA NE NYJ', North: 'BAL CIN CLE PIT', South: 'HOU IND JAX TEN', West: 'DEN KC LAC LV' },
  NFC: { East: 'DAL NYG PHI WAS', North: 'CHI DET GB MIN', South: 'ATL CAR NO TB', West: 'ARI LA SEA SF' },
})) for (const [division, ids] of Object.entries(divisions)) {
  for (const id of ids.split(' ')) ALIGNMENT[id] = { conference, division };
}
const PRICE_BASES = new Set(['bid_ask_midpoint', 'bid_ask_midpoint_wide', 'one_sided_boundary_midpoint']);
const probability = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
const time = value => typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const teamId = value => ({ JAC: 'JAX', LAR: 'LA' }[value] || value);

export function futureIdentity(ticker, eventTicker, season) {
  if (typeof ticker !== 'string' || typeof eventTicker !== 'string' || !Number.isInteger(season)) return null;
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
  const slug = { KXSB: 'super-bowl', KXNFLPLAYOFF: 'pro-football-playoff-qualifiers',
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
    if (!valid || !allowStale && now - observed > maxAgeMs) {
      // Only an explicitly empty upstream list means markets disappeared.
      // A malformed/aged partial publication must never erase a good anchor.
      return null;
    }
    const key = identity.teamId + ':' + identity.metric;
    // Ambiguous duplicates invalidate the publication, preserving last known data.
    if (seen.has(key)) return null;
    seen.add(key);
    quotes.push({ ...quote, marketUrl: marketUrl(quote), stale: now - observed > maxAgeMs });
  }
  quotes.sort((a, b) => (a.teamId + ':' + a.metric).localeCompare(b.teamId + ':' + b.metric));
  return { ...payload, quotes, warnings, stale: quotes.some(quote => quote.stale) };
}

/** Prices AND book bounds affect calibration; transport metadata does not. */
export function futuresSignature(futures) {
  return JSON.stringify((futures?.quotes || []).map(quote => [
    quote.teamId, quote.metric, quote.ticker, quote.probability, quote.yesBid, quote.yesAsk,
  ]).sort((a, b) => String(a).localeCompare(String(b))));
}

/** Keep a last good observation on an outage, without labelling it freshly observed. */
export function applyFuturesQuotes(data, publication, { now = Date.now() } = {}) {
  const previous = validateFutures(data.futures, data, { now, allowStale: true });
  let incoming = validateFutures(publication?.futures, data, { now });
  if (incoming && previous && time(incoming.capturedAt) < time(previous.capturedAt)) incoming = null;
  let futures = incoming || previous;
  if (!futures) {
    if (!data.futures) return { data, futuresChanged: false, displayChanged: false };
    const clean = { ...data };
    delete clean.futures;
    return { data: clean, futuresChanged: !!data.futures.quotes?.length, displayChanged: true };
  }
  if (incoming && previous) {
    const old = new Map(previous.quotes.map(quote => [quote.teamId + ':' + quote.metric, quote]));
    futures = { ...incoming, quotes: incoming.quotes.map(quote => {
      const prior = old.get(quote.teamId + ':' + quote.metric);
      return prior && time(prior.quoteAsOf) > time(quote.quoteAsOf) ? prior : quote;
    }) };
    futures.stale = futures.quotes.some(quote => quote.stale);
  }
  // An explicitly fresh, empty list removes expired markets. Missing or failed
  // responses retain the prior observation; neither case fabricates a timestamp.
  const futuresChanged = futuresSignature(data.futures) !== futuresSignature(futures);
  const displayChanged = JSON.stringify(data.futures) !== JSON.stringify(futures);
  return { data: displayChanged ? { ...data, futures } : data, futuresChanged, displayChanged };
}
