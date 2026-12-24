/** Pregame, full-game, two-way prices. Keep ties separate and remove each
 * bookmaker's margin before averaging with Kalshi's tie-adjusted price. */
const books = ['DraftKings', 'FanDuel'];
const providers = new Set(['SportsLine', 'VegasInsider']);
const eastern = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York' });
const stamp = value => typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
const fresh = (time, now) => time <= now + 30000 && now - time <= 900000;

function noVig(home, away) {
  if (![home, away].every(v => Number.isInteger(v) && Math.abs(v) >= 100 && Math.abs(v) <= 100000)) return null;
  const implied = line => line < 0 ? -line / (100 - line) : 100 / (100 + line);
  const total = implied(home) + implied(away);
  return total >= 1 - 1e-10 && total <= 1.15 ? implied(home) / total : null;
}

// Restore the unblended input before merging a new scoreboard, snapshot or
// exchange quote. Never treat yesterday's average as a new observation.
export function withoutGameBooks(data) {
  if (!data?.games?.some?.(game => game?.gameConsensus)) return data;
  const games = data.games.map(game => {
    if (!game.gameConsensus) return game;
    const { gameConsensus, ...rest } = game;
    if (game.status !== 'scheduled' || game.probabilitySource !== 'game-consensus') return rest;
    const { homeWinProbability, probabilitySource, probabilityAsOf, probabilityDetail } = gameConsensus.base;
    return { ...rest, homeWinProbability, probabilitySource, probabilityAsOf, probabilityDetail };
  });
  return { ...data, games };
}

export function latestGameBooks(now, ...collections) {
  let chosen;
  for (const item of collections) {
    if (!Array.isArray(item?.quotes) || item.quotes.length > 544 || !fresh(stamp(item.observedAt), now)) continue;
    if (!chosen || stamp(item.observedAt) > stamp(chosen.observedAt)) chosen = item;
  }
  return chosen;
}

export function applyGameBooks(data, incoming, now = Date.now()) {
  const base = withoutGameBooks(data);
  const gameBooks = latestGameBooks(now, base.gameBooks, incoming);
  if (!gameBooks) {
    if (!base.gameBooks) return base;
    const { gameBooks: expired, ...rest } = base;
    return rest;
  }
  const lines = new Map();
  for (const row of gameBooks.quotes) {
    if (!books.includes(row?.book) || !providers.has(row.provider)
      || !fresh(stamp(row.observedAt), now) || stamp(row.observedAt) > stamp(gameBooks.observedAt) + 30000) continue;
    const homeWinProbability = noVig(row.homeMoneyline, row.awayMoneyline);
    if (homeWinProbability === null) continue;
    const key = row.gameId + '/' + row.book;
    // A duplicate from another vendor is never an extra vote.
    lines.set(key, lines.has(key) ? null : { ...row, homeWinProbability });
  }
  const games = base.games.map(game => {
    const kickoff = stamp(game.kickoff);
    if (game.status !== 'scheduled' || game.kickoffTbd || !(kickoff > now)) return game;
    const prices = books.map(book => lines.get(game.id + '/' + book)).filter(row =>
      row && row.home === game.home && row.away === game.away && row.gameId === game.id
      && stamp(row.kickoff) > now && eastern.format(stamp(row.kickoff)) === eastern.format(kickoff));
    if (!prices.length) return game;
    const { homeWinProbability, probabilitySource, probabilityAsOf, probabilityDetail } = game;
    if (probabilitySource === 'kalshi' && game.live?.available && !game.live.stale
      && fresh(stamp(probabilityAsOf), now) && game.live.kalshiQuote?.gameId === game.id
      && game.live.kalshiQuote.homeWinProbability === homeWinProbability) {
      prices.unshift({ book: 'Kalshi', homeWinProbability, observedAt: probabilityAsOf });
    }
    const mean = prices.reduce((sum, price) => sum + price.homeWinProbability, 0) / prices.length;
    return { ...game, homeWinProbability: mean, probabilitySource: 'game-consensus',
      probabilityAsOf: prices.reduce((a, b) => stamp(a.observedAt) <= stamp(b.observedAt) ? a : b).observedAt,
      probabilityDetail: prices.map(p => p.book).join(' · ') + ' · Bookmaker margins removed. Win percentages exclude ties.',
      gameConsensus: { prices, base: { homeWinProbability, probabilitySource, probabilityAsOf, probabilityDetail } } };
  });
  return { ...base, games, gameBooks };
}
