import { SEED_MAX_AGE_MS, SEED_SPORTSBOOKS, validSportsbook } from './seed-consensus.mjs?v=20261219-books';

/** Read the public, CORS-enabled prices when the publisher has no sportsbook listing.
 * These IDs come from data-mid on the 2026 regular-season conference grids. */
const IDS = { AFC: 3581976417, NFC: 3581976419 };
export const LISTING_URL = 'https://www.oddschecker.com/api/markets/v2/all-odds?market-ids='
  + Object.values(IDS).join(',') + '&repub=OC';

function listing(market, conference, teams, now) {
  if (market.eventName !== 'NFL' || market.marketName !== conference + '#1st Seed'
    || market.subeventName !== conference || market.marketTypeName !== '1st Seed'
    || market.subeventType !== 'OUTRIGHT' || !/^2027-0[12]-/.test(market.subeventStartTime)
    || !Number.isFinite(Date.parse(market.subeventStartTime)) || !Array.isArray(market.bets)
    || !Array.isArray(market.odds) || market.bets.length > 16 || market.odds.length > 2000) return;
  const names = new Map(), seen = new Set();
  for (const bet of market.bets) {
    if (!bet || bet.marketId !== market.marketId || !Number.isSafeInteger(bet.betId)
      || names.has(bet.betId) || typeof bet.betName !== 'string' || seen.has(bet.betName)) return;
    names.set(bet.betId, bet.betName);
    seen.add(bet.betName);
  }
  const fields = Object.keys(SEED_SPORTSBOOKS).map(code => ({ code, odds: {} }));
  const contenders = new Set();
  for (const price of market.odds) {
    if (price?.status !== 'ACTIVE' || !Object.hasOwn(SEED_SPORTSBOOKS, price.bookmakerCode)) continue;
    const field = fields.find(f => f.code === price.bookmakerCode);
    const id = teams.find(t => t.conference === conference && t.name === names.get(price.betId))?.id;
    const decimal = price.oddsDecimal, fraction = /^(\d{1,6})\/([1-9]\d{0,5})$/.exec(price.oddsFractional);
    const changed = Date.parse(price.betFeedTimestamp);
    if (!field || !id || Object.hasOwn(field.odds, id) || !Number.isFinite(decimal) || decimal <= 1
      || !fraction || Math.abs(decimal - 1 - Number(fraction[1]) / Number(fraction[2])) > .005001
      || !Number.isFinite(changed) || changed > now + 60000) return;
    field.odds[id] = decimal;
    if (decimal <= 100) contenders.add(id);
  }
  const best = fields.filter(({ odds }) => {
    const values = Object.values(odds), total = values.reduce((s, x) => s + 1 / x, 0);
    return values.length >= 2 && total >= 1 && total <= 1.35 && [...contenders].every(id => odds[id]);
  }).sort((a, b) => Object.keys(b.odds).length - Object.keys(a.odds).length)[0];
  if (!best) return;
  // The browser cannot read Date/Age across origins. Record the start of this
  // no-store check, not a claim that a bookmaker just changed every price.
  return { provider: SEED_SPORTSBOOKS[best.code], odds: best.odds, observedAt: new Date(now).toISOString(),
    url: 'https://www.oddschecker.com/american-football/nfl/' + conference.toLowerCase() + '/1st-seed' };
}

/** Request both conferences together. Never send team selections or game picks. */
export async function supplementListing(publication, data, now, fetchListing) {
  if (data.season !== 2026 || !Array.isArray(data.teams)) return publication;
  const existing = publication?.seedMarkets;
  if (existing && (existing.version !== 1 || existing.season !== data.season)) return publication;
  const missing = Object.keys(IDS).filter(conference => {
    const key = conference + '-Flutter';
    const published = existing?.books?.[key], prior = data.futures?.seedMarkets?.books?.[key];
    // An explicit withdrawal is authoritative for its full lifetime.
    const fresh = book => {
      const age = now - Date.parse(book?.observedAt);
      return age >= -60000 && age <= SEED_MAX_AGE_MS;
    };
    const covered = fresh(published) && (published.withdrawn || validSportsbook(published, conference));
    return !covered && !(prior?.withdrawn && fresh(prior));
  });
  if (!missing.length) return publication;
  const markets = await fetchListing(LISTING_URL);
  if (!Array.isArray(markets) || markets.length > 2) return publication;
  const books = { ...existing?.books };
  let changed = false;
  for (const conference of missing) {
    const matches = markets.filter(m => m?.marketId === IDS[conference]);
    const book = matches.length === 1 && listing(matches[0], conference, data.teams, now);
    if (!book) continue;
    books[conference + '-Flutter'] = book;
    changed = true;
  }
  return changed ? { ...publication, seedMarkets: { version: 1, season: data.season, books } } : publication;
}
