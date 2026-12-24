// Full-game contracts use the scheduled Eastern date, including TBD hours.
const eastern = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York',
  year: '2-digit', month: 'short', day: '2-digit' });
export function kalshiTeam(id) { return { LA: 'LAR', JAX: 'JAC' }[id] || id; }
export function expectedKalshiEvent(game) {
  if (typeof game.kickoff !== 'string' || !Number.isFinite(Date.parse(game.kickoff))) return null;
  const parts = Object.fromEntries(eastern.formatToParts(new Date(game.kickoff))
    .filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  return `KXNFLGAME-${parts.year}${parts.month.toUpperCase()}${parts.day}${kalshiTeam(game.away)}${kalshiTeam(game.home)}`;
}

const close = (a, b) => Number.isFinite(a) && Math.abs(a - b) <= 1e-9;
function validBook(book, ticker) {
  return book?.ticker === ticker && Number.isFinite(book.bid) && Number.isFinite(book.ask)
    && book.bid > 0 && book.ask < 1 && book.bid <= book.ask
    && close(book.midpoint, (book.bid + book.ask) / 2) && close(book.spread, book.ask - book.bid);
}

/** Both quoted payouts must allow the move. The feed validates active status
 * and freshness on ingestion. Use its flags so replay never uses a new clock. */
export function gameRange(game) {
  // Only the Kalshi share can move. The other books keep their quoted
  // probabilities, so a three-source average has one third of the range.
  if (game?.probabilitySource === 'game-consensus') {
    const { prices, base } = game.gameConsensus || {};
    if (base?.probabilitySource !== 'kalshi' || prices?.[0]?.book !== 'Kalshi'
      || !close(prices[0].homeWinProbability, base.homeWinProbability)) return null;
    const fixed = prices.slice(1).reduce((sum, price) => sum + price.homeWinProbability, 0);
    const blend = p => (fixed + p) / prices.length;
    if (!close(game.homeWinProbability, blend(base.homeWinProbability))) return null;
    const range = gameRange({ ...game, ...base });
    return range && { lower: blend(range.lower), upper: blend(range.upper) };
  }
  const live = game?.live, quote = live?.kalshiQuote;
  if (game?.status !== 'scheduled' || game.probabilitySource !== 'kalshi'
    || live?.source !== 'kalshi' || live.available !== true || live.stale !== false
    || live.singleContract || quote?.singleContract !== false || quote.gameId !== game.id
    || !quote.homeBook || !quote.awayBook || quote.tieProbability !== game.tieProbability
    || !Number.isFinite(game.tieProbability) || game.tieProbability < 0 || game.tieProbability >= 1) return null;
  const { homeBook: home, awayBook: away } = quote;
  const low = Math.max(home.bid, 1 - away.ask), high = Math.min(home.ask, 1 - away.bid);
  if (!(high - low > .02 + 1e-10)) return null;
  const observed = Date.parse(quote.quoteAsOf);
  if (!Number.isFinite(observed) || quote.quoteAsOf !== live.quoteAsOf || observed >= Date.parse(game.kickoff)
    || Date.parse(live.fetchedAt) - observed > 900000) return null;
  const event = expectedKalshiEvent(game);
  if (!event || quote.eventTicker !== event || live.kalshiEventTicker !== event
    || !validBook(home, event + '-' + kalshiTeam(game.home))
    || !validBook(away, event + '-' + kalshiTeam(game.away))) return null;

  const payout = home.midpoint / (home.midpoint + away.midpoint), tie = game.tieProbability;
  // A tie pays each contract half a dollar. Hold the tie probability fixed.
  const conditional = q => (q - tie / 2) / (1 - tie);
  if (payout < low || payout > high || !close(quote.marketHomeProbability, payout)
    || !close(live.marketHomeProbability, payout) || !close(quote.homeWinProbability, conditional(payout))
    || !close(quote.rawHome, payout - tie / 2) || !close(live.homeWinProbability, quote.rawHome)
    || !close(game.homeWinProbability, conditional(payout)) || !(game.homeWinProbability > 0 && game.homeWinProbability < 1)) return null;
  return { lower: Math.max(0, conditional(low)), upper: Math.min(1, conditional(high)) };
}
