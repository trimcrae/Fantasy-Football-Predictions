import { ESPN_SCOREBOARD_URL, normalizeEspnTeam } from './live.mjs?v=20261229-bracket';

const STANDINGS_URL = 'https://site.api.espn.com/apis/v2/sports/football/nfl/standings';
const rounds = { 1: 'WC', 2: 'DIV', 3: 'CONF', 4: 'SB', 5: 'SB' };

// ESPN sometimes puts the bye team last in the list. Use playoffSeed and
// reject provisional standings, even if a seven-team field is already shown.
export function postseasonSeeds(data, payload) {
  if (payload?.season?.year !== data.season || !Array.isArray(payload.children)) return null;
  const teams = new Map(data.teams.map(team => [team.id, team]));
  const seeds = {};
  for (const conference of ['AFC', 'NFC']) {
    const table = payload.children.find(group => group.abbreviation === conference)?.standings;
    if (table?.season !== data.season || table.seasonType !== 2 || table.entries?.length !== 16) return null;
    const order = new Map();
    for (const row of table.entries) {
      const id = normalizeEspnTeam(row.team?.abbreviation);
      if (teams.get(id)?.conference !== conference || !Array.isArray(row.stats)) return null;
      const stat = name => row.stats.find(item => item.name === name)?.value;
      const record = ['wins', 'losses', 'ties'].map(stat);
      if (record.some(n => !Number.isInteger(n) || n < 0) || record[0] + record[1] + record[2] !== 17) return null;
      const seed = stat('playoffSeed');
      if (!Number.isInteger(seed) || seed < 1 || seed > 16 || order.has(seed)) return null;
      order.set(seed, id);
    }
    if (new Set(order.values()).size !== 16) return null;
    seeds[conference] = Array.from({ length: 7 }, (_, i) => order.get(i + 1));
    if (new Set(seeds[conference].slice(0, 4).map(id => teams.get(id).division)).size !== 4) return null;
  }
  return seeds;
}

function moneyline(offers, home, away) {
  const prices = new Map();
  for (const offer of Array.isArray(offers) ? offers : []) {
    const name = offer.provider?.name?.toLowerCase().replace(/\s/g, '');
    const book = { draftkings: 'DraftKings', fanduel: 'FanDuel' }[name];
    if (!book || prices.has(book)) continue;
    const line = (side, id) => {
      const team = offer[side + 'TeamOdds'];
      if (team?.team?.abbreviation && normalizeEspnTeam(team.team.abbreviation) !== id) return null;
      const odds = Number(offer.moneyline?.[side]?.close?.odds ?? team?.moneyLine);
      if (!Number.isInteger(odds) || Math.abs(odds) < 100 || Math.abs(odds) > 100000) return null;
      return odds < 0 ? -odds / (100 - odds) : 100 / (100 + odds);
    };
    const h = line('home', home), a = line('away', away);
    if (h && a && h + a >= 1 - 1e-10 && h + a <= 1.15) prices.set(book, h / (h + a));
  }
  return prices.size ? { homeWinProbability: [...prices.values()].reduce((sum, p) => sum + p, 0) / prices.size,
    probabilitySource: [...prices.keys()].join(' · ') } : {};
}

function score(raw) {
  const value = raw?.value ?? raw?.displayValue ?? raw;
  return /^\d{1,3}$/.test(String(value)) ? Number(value) : null;
}

export function postseasonGames(data, payload, now = Date.now()) {
  if (!Array.isArray(payload?.events)) throw new Error('ESPN returned an invalid playoff scoreboard.');
  const conferences = new Map(data.teams.map(team => [team.id, team.conference]));
  const games = [];
  for (const event of payload.events) {
    if (event?.season?.year !== data.season || event.season.type !== 3) continue;
    const round = rounds[event.week?.number], game = event.competitions?.[0];
    if (!round || !Array.isArray(game?.competitors) || game.competitors.length !== 2) continue;
    const host = game.competitors.find(t => t.homeAway === 'home');
    const visitor = game.competitors.find(t => t.homeAway === 'away');
    const home = normalizeEspnTeam(host?.team?.abbreviation), away = normalizeEspnTeam(visitor?.team?.abbreviation);
    // The Super Bowl can be week 4 or 5 depending on the Pro Bowl slot.
    // Conference all-stars and "TBD" placeholders are not NFL teams.
    if (home === away || !conferences.has(home) || !conferences.has(away)
        || (round === 'SB') !== (conferences.get(home) !== conferences.get(away))) continue;
    const type = (game.status || event.status)?.type;
    const kickoff = game.date || event.date;
    if (!type || !Number.isFinite(Date.parse(kickoff))) continue;
    const status = type.completed === true ? 'final' : type.state === 'in' ? 'in_progress' : 'scheduled';
    const homeScore = status === 'scheduled' ? null : score(host.score);
    const awayScore = status === 'scheduled' ? null : score(visitor.score);
    if (status === 'final' && (Date.parse(kickoff) > now || homeScore === null || awayScore === null || homeScore === awayScore)) continue;
    const odds = status === 'scheduled' && Date.parse(kickoff) > now ? moneyline(game.odds, home, away) : {};
    games.push({ round, home, away, status, homeScore, awayScore, kickoff, ...odds });
  }
  return games;
}

/** Load real playoff results separately so they never count in regular season records. */
export async function fetchPostseason(data, { previous, fetchImpl = globalThis.fetch, now = Date.now(), timeoutMs = 10000 } = {}) {
  const { season } = data;
  if (!data.games?.length || data.games.some(game => game.status !== 'final'))
    return { season, games: [], seeds: null, fetchedAt: null };
  const saved = previous?.season === season ? previous : null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const read = async url => {
    const response = await fetchImpl(url, { signal: controller.signal, cache: 'no-store', credentials: 'omit' });
    if (!response.ok) throw new Error(`ESPN playoff request failed (${response.status}).`);
    return response.json();
  };
  try {
    // The scoreboard dates parameter is a calendar year. It also returns
    // Week 18 and preseason games, so filter each event by NFL season/type.
    const [games, seeds] = await Promise.all([
      read(`${ESPN_SCOREBOARD_URL}?dates=${season + 1}&seasontype=3&limit=50`).then(board => postseasonGames(data, board, now)),
      saved?.seeds || read(`${STANDINGS_URL}?season=${season}&seasontype=2&type=0&level=2`)
        .then(table => postseasonSeeds(data, table)).catch(() => null),
    ]);
    for (const game of saved?.games || []) {
      if (game.status !== 'final') continue;
      const index = games.findIndex(g => g.round === game.round && g.home === game.home && g.away === game.away);
      if (index < 0) games.push(game);
      else games[index] = game;
    }
    return { season, games, seeds, fetchedAt: new Date(now).toISOString() };
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}
