import { supplementListing } from './seed-listing.mjs?v=20261214-book-fallback';
import { marketQuotes } from './seed-consensus.mjs?v=20261214-seed-consensus';
import { applyFuturesQuotes, futuresSignature } from './futures.mjs?v=20261214-seed-consensus';
import { mergeSeasonSnapshot, simulationFingerprint } from './snapshot-refresh.mjs?v=20261214-seed-consensus';

/** ESPN's public, CORS-enabled site feeds. No key or client-side secret is used. */
export const ESPN_SCOREBOARD_URL = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard';
export const ESPN_SUMMARY_URL = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/summary';
export const KALSHI_FEED_URL = 'https://raw.githubusercontent.com/trimcrae/Fantasy-Football-Predictions/live-odds/kalshi.json';
export const LIVE_POLL_MS = 30000;
export const IDLE_POLL_MS = 300000;
const TEAMS = new Set('ARI ATL BAL BUF CAR CHI CIN CLE DAL DEN DET GB HOU IND JAX KC LA LAC LV MIA MIN NE NO NYG NYJ PHI PIT SEA SF TB TEN WAS'.split(' '));
const ALIASES = { LAR: 'LA', STL: 'LA', WSH: 'WAS', WSN: 'WAS', WFT: 'WAS', JAC: 'JAX', OAK: 'LV', SD: 'LAC', SDC: 'LAC' };
const iso = value => new Date(value).toISOString();
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const score = value => {
  const raw = value && typeof value === 'object' ? value.value ?? value.displayValue : value;
  if (!(typeof raw === 'number' || typeof raw === 'string' && /^\d+$/.test(raw))) return null;
  const number = Number(raw);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
};
const validProbability = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
const marketSource = source => ['kalshi', 'kalshi-live', 'espn-live'].includes(source);

export function normalizeEspnTeam(value) {
  const input = String(value || '').toUpperCase();
  const team = ALIASES[input] || input;
  return TEAMS.has(team) ? team : null;
}

function seasonType(value) {
  return Number(value && typeof value === 'object' ? value.type ?? value.id : value);
}

function eventRecord(event, competition, season, fetchedAt) {
  const year = Number(event.season?.year);
  if (year !== Number(season) || seasonType(event.season?.type) !== 2) return null;
  const eventId = String(event.id ?? competition.id ?? '');
  if (!/^\d+$/.test(eventId)) return null;
  const competitors = competition.competitors || [];
  const home = competitors.find(team => team.homeAway === 'home');
  const away = competitors.find(team => team.homeAway === 'away');
  const homeId = normalizeEspnTeam(home?.team?.abbreviation);
  const awayId = normalizeEspnTeam(away?.team?.abbreviation);
  if (!homeId || !awayId || homeId === awayId) return null;
  const status = competition.status || event.status || {};
  const type = status.type || {};
  const completed = type.completed === true;
  const homeScore = score(home.score), awayScore = score(away.score);
  if (completed && (homeScore === null || awayScore === null)) return null;
  return {
    eventId, season: year, seasonType: 2, home: homeId, away: awayId,
    kickoff: competition.date || event.date || null,
    status: completed ? 'final' : type.state === 'in' ? 'in_progress' : 'scheduled',
    completed, homeScore, awayScore,
    period: Number.isInteger(status.period) && status.period >= 0 ? status.period : null,
    clock: typeof status.displayClock === 'string' ? status.displayClock : null,
    statusDetail: String(type.shortDetail || type.detail || type.description || ''),
    lastPlayId: competition.situation?.lastPlay?.id ? String(competition.situation.lastPlay.id) : null,
    fetchedAt,
  };
}

export function parseScoreboard(payload, { season, fetchedAt = iso(Date.now()) } = {}) {
  if (!Array.isArray(payload?.events)) throw new Error('ESPN returned an invalid scoreboard.');
  return payload.events.flatMap(event => {
    const record = eventRecord({ ...event, season: event.season || payload.season }, event.competitions?.[0] || {}, season, fetchedAt);
    return record ? [record] : [];
  });
}

function playSequence(play, fallback = -1) {
  const value = Number(play?.sequenceNumber);
  return Number.isFinite(value) ? value : fallback;
}

/** Keep the WP row's own play time; modified is a correction time, not its age. */
export function parseSummary(payload, { season, fetchedAt = iso(Date.now()) } = {}) {
  const header = payload?.header;
  const competition = header?.competitions?.[0];
  if (!header || !competition) throw new Error('ESPN returned an invalid game summary.');
  const record = eventRecord(header, competition, season, fetchedAt);
  if (!record) return null;
  const plays = [...(payload.drives?.previous || []).flatMap(drive => drive.plays || []),
    ...(payload.drives?.current?.plays || [])];
  const byId = new Map(plays.filter(play => play.id !== undefined).map(play => [String(play.id), play]));
  const latestPlay = plays.reduce((latest, play, index) => !latest
    || playSequence(play, index) >= playSequence(latest, -1) ? play : latest, null);
  const rows = Array.isArray(payload.winprobability) ? payload.winprobability : [];
  let selected = null, selectedIndex = -1, selectedSequence = -Infinity, newestSequence = -Infinity;
  rows.forEach((row, index) => {
    const play = byId.get(String(row.playId));
    const sequence = play ? playSequence(play, index) : index;
    newestSequence = Math.max(newestSequence, sequence);
    if (!validProbability(row.homeWinPercentage) || !validProbability(row.tiePercentage)
      || row.homeWinPercentage + row.tiePercentage > 1 + 1e-12) return;
    if (sequence >= selectedSequence) { selected = row; selectedIndex = index; selectedSequence = sequence; }
  });
  const matched = selected ? byId.get(String(selected.playId)) : null;
  const rawHome = selected?.homeWinPercentage, tie = selected?.tiePercentage;
  const valid = validProbability(rawHome) && validProbability(tie) && rawHome + tie <= 1 + 1e-12;
  let probability = null;
  if (valid) {
    const playId = String(selected.playId || '');
    const time = timestamp(matched?.wallclock) !== null ? matched.wallclock
      : matched && String(latestPlay?.id) === playId && timestamp(payload.meta?.lastPlayWallClock) !== null
        ? payload.meta.lastPlayWallClock : null;
    probability = { rawHome, tie, conditionalHome: tie === 1 ? 0.5 : Math.max(0, Math.min(1, rawHome / (1 - tie))),
      playId, asOf: time, homeScore: score(matched?.homeScore), awayScore: score(matched?.awayScore),
      period: Number.isInteger(matched?.period?.number) ? matched.period.number : null,
      clock: typeof matched?.clock?.displayValue === 'string' ? matched.clock.displayValue : null,
      // An older row is useful as last-known information, but never called fresh.
      stale: !matched || !time || selectedIndex < rows.length - 1 || selectedSequence < newestSequence
        || !!latestPlay && playSequence(latestPlay, selectedSequence) > selectedSequence,
    };
  }
  return { ...record, period: record.period ?? latestPlay?.period?.number ?? null,
    clock: record.clock ?? latestPlay?.clock?.displayValue ?? null,
    lastPlayId: latestPlay?.id ? String(latestPlay.id) : record.lastPlayId,
    sourceUpdatedAt: payload.meta?.lastUpdatedAt || null, probability };
}

export function matchLiveEvent(data, event, now = Date.now()) {
  if (!event || event.season !== data.season || event.seasonType !== 2) return null;
  const kickoff = timestamp(event.kickoff);
  if (event.completed && kickoff !== null && kickoff > now + 5 * 60000) return null;
  const candidates = data.games.filter(game => {
    if (game.home !== event.home || game.away !== event.away) return false;
    const knownId = game.espnEventId ?? game.live?.eventId;
    if (knownId) return String(knownId) === event.eventId;
    const planned = timestamp(game.kickoff);
    return kickoff !== null && planned !== null && Math.abs(kickoff - planned) <= 6 * 3600000;
  });
  return candidates.length === 1 ? candidates[0] : null;
}

function progress(event) {
  const parts = typeof event.clock === 'string' ? event.clock.match(/^(\d+):(\d{2})$/) : null;
  const seconds = parts ? Number(parts[1]) * 60 + Number(parts[2]) : 900;
  return (event.period || 0) * 10000 - seconds;
}

function newerView(first, second) {
  if (!first) return second;
  if (!second) return first;
  const priority = { scheduled: 0, in_progress: 1, final: 2 };
  if (priority[first.status] !== priority[second.status]) return priority[first.status] > priority[second.status] ? first : second;
  return progress(second) >= progress(first) ? second : first;
}

function modelSignature(game) {
  return JSON.stringify([game.status, game.homeScore, game.awayScore,
    game.homeWinProbability, game.tieProbability,
    game.status === 'in_progress' ? game.live?.homeScore : null,
    game.status === 'in_progress' ? game.live?.awayScore : null]);
}

/** Immutable merge. No live probability, even 0/1, can turn a game into a final. */
export function mergeLiveUpdates(data, { events = [], summaries = [], failedEventIds = [],
  scoreboardFailed = false, fetchedAt = iso(Date.now()), now = Date.now() } = {}) {
  const boards = new Map(), details = new Map(), failed = new Set(failedEventIds.map(String));
  for (const event of events) if (matchLiveEvent(data, event, now)) boards.set(event.eventId, newerView(boards.get(event.eventId), event));
  for (const event of summaries) if (matchLiveEvent(data, event, now)) details.set(event.eventId, event);
  const updatedGameIds = [], finalizedGameIds = [], staleGameIds = [];
  let modelChanged = false, displayChanged = false;
  const games = data.games.map(game => {
    if (game.status === 'final') return game;
    const related = [...new Set([...boards.keys(), ...details.keys()])].filter(id => {
      const event = boards.get(id) || details.get(id);
      return matchLiveEvent(data, event, now)?.id === game.id;
    });
    const id = related[0] || String(game.espnEventId || game.live?.eventId || '');
    const board = boards.get(id), detail = details.get(id), view = newerView(board, detail);
    const wasLive = game.status === 'in_progress' || marketSource(game.probabilitySource);
    if (!view || view.status === 'scheduled') {
      if (!wasLive || !failed.has(id) && !scoreboardFailed && !view) return game;
      const live = { ...(game.live || {}), eventId: id || null, available: !!game.live?.available,
        stale: true, fetchedAt };
      const next = { ...game, live };
      staleGameIds.push(game.id); updatedGameIds.push(game.id); displayChanged = true;
      return next;
    }
    const next = { ...game, espnEventId: id };
    const prior = game.live || {};
    const pregame = prior.pregame || (!marketSource(game.probabilitySource) ? {
      homeWinProbability: game.homeWinProbability, tieProbability: game.tieProbability,
      probabilitySource: game.probabilitySource, probabilityAsOf: game.probabilityAsOf,
      probabilityDetail: game.probabilityDetail,
    } : null);
    const live = { ...prior, eventId: id,
      homeScore: view.homeScore ?? prior.homeScore ?? null, awayScore: view.awayScore ?? prior.awayScore ?? null,
      period: view.period ?? prior.period ?? null, clock: view.clock ?? prior.clock ?? null,
      statusDetail: view.statusDetail || prior.statusDetail || '', fetchedAt,
      probabilityAsOf: prior.probabilityAsOf || null, playId: prior.playId || null,
      available: false, stale: false, source: prior.source || 'pregame', homeWinProbability: prior.homeWinProbability ?? null,
      tieProbability: prior.tieProbability ?? null,
      pregame,
      url: `${ESPN_SUMMARY_URL}?event=${encodeURIComponent(id)}` };
    if (view.completed) {
      next.status = 'final'; next.homeScore = view.homeScore; next.awayScore = view.awayScore;
      live.statusDetail = view.statusDetail || 'Final';
      finalizedGameIds.push(game.id);
    } else {
      next.status = 'in_progress';
      const prediction = detail?.probability;
      const candidateTime = timestamp(prediction?.asOf), previousTime = timestamp(prior.espn?.probabilityAsOf
        || (game.probabilitySource === 'espn-live' ? prior.probabilityAsOf : null));
      const older = previousTime !== null && (candidateTime === null || candidateTime < previousTime);
      if (prediction && !older) {
        next.homeWinProbability = prediction.conditionalHome;
        next.tieProbability = prediction.tie;
        next.probabilitySource = 'espn-live';
        next.probabilityAsOf = prediction.asOf;
        live.homeWinProbability = prediction.rawHome; live.tieProbability = prediction.tie;
        live.probabilityAsOf = prediction.asOf; live.playId = prediction.playId; live.available = true;
        live.source = 'espn'; live.marketUrl = null; live.quoteAsOf = prediction.asOf;
        const scoreLag = prediction.homeScore !== null && prediction.awayScore !== null
          && (prediction.homeScore !== live.homeScore || prediction.awayScore !== live.awayScore);
        const playLag = board?.lastPlayId && prediction.playId && board.lastPlayId !== prediction.playId;
        live.stale = !!prediction.stale || !!scoreLag || !!playLag;
        live.espn = { homeWinProbability: prediction.conditionalHome, rawHome: prediction.rawHome,
          tieProbability: prediction.tie, probabilityAsOf: prediction.asOf, playId: prediction.playId,
          available: true, stale: live.stale, fetchedAt };
        next.probabilityDetail = `ESPN in-game probability${live.stale ? ' (last known; newer game state may be available)' : ''}; play ${prediction.playId}.`;
      } else if (marketSource(game.probabilitySource)) {
        // A timeout/missing or older row never silently reverts to pregame odds.
        live.available = !!prior.available; live.stale = true;
        if (live.espn) live.espn = { ...live.espn, stale: true };
        next.probabilityDetail = `Last known ${prior.source === 'kalshi' ? 'Kalshi market' : 'ESPN in-game'} probability; a current update is unavailable.`;
      }
      if (failed.has(id) && !prediction) live.stale = marketSource(game.probabilitySource);
    }
    next.live = live;
    const changed = JSON.stringify(next) !== JSON.stringify(game);
    if (modelSignature(next) !== modelSignature(game)) modelChanged = true;
    if (changed) { displayChanged = true; updatedGameIds.push(game.id); }
    if (live.stale) staleGameIds.push(game.id);
    return changed ? next : game;
  });
  return { data: displayChanged ? { ...data, games, ...(modelChanged ? { liveAsOf: fetchedAt } : {}) } : data,
    modelChanged, displayChanged, updatedGameIds, finalizedGameIds, staleGameIds };
}

const KALSHI_LABELS = Object.fromEntries('ARI:Arizona|ATL:Atlanta|BAL:Baltimore|BUF:Buffalo|CAR:Carolina|CHI:Chicago|CIN:Cincinnati|CLE:Cleveland|DAL:Dallas|DEN:Denver|DET:Detroit|GB:Green Bay|HOU:Houston|IND:Indianapolis|JAC:Jacksonville|KC:Kansas City|LAC:Los Angeles C|LAR:Los Angeles R|LV:Las Vegas|MIA:Miami|MIN:Minnesota|NE:New England|NO:New Orleans|NYG:New York G|NYJ:New York J|PHI:Philadelphia|PIT:Pittsburgh|SEA:Seattle|SF:San Francisco|TB:Tampa Bay|TEN:Tennessee|WAS:Washington'.split('|').map(entry => entry.split(':')));
function kalshiTeam(id) { return { LA: 'LAR', JAX: 'JAC' }[id] || id; }
export function expectedKalshiEvent(game) {
  // An unconfirmed kickoff hour still has a usable scheduled calendar date.
  // Exact date, both teams and contract rules must continue to agree.
  if (timestamp(game.kickoff) === null) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York',
    year: '2-digit', month: 'short', day: '2-digit' }).formatToParts(new Date(game.kickoff))
    .filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  return `KXNFLGAME-${parts.year}${parts.month.toUpperCase()}${parts.day}${kalshiTeam(game.away)}${kalshiTeam(game.home)}`;
}

function dollar(value) {
  if (!(typeof value === 'number' || typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value))) return null;
  const number = Number(value);
  return validProbability(number) ? number : null;
}
function kalshiIdentity(market, game, eventTicker, data) {
  if (market.market_type !== 'binary'
    || market.notional_value_dollars !== undefined && dollar(market.notional_value_dollars) !== 1
    || market.settlement_bounds_type !== undefined && market.settlement_bounds_type !== 'default') return false;
  const side = market.ticker.slice(eventTicker.length + 1);
  const label = KALSHI_LABELS[side];
  if (!label) return false;
  const shortName = data.teams.find(team => kalshiTeam(team.id) === side)?.shortName;
  const subtitle = typeof market.yes_sub_title === 'string' ? market.yes_sub_title.trim().toLowerCase() : '';
  if (![label.toLowerCase(), side.toLowerCase(), `${label} ${shortName || ''}`.trim().toLowerCase()].includes(subtitle)) return false;
  const date = eventTicker.match(/^KXNFLGAME-(\d{2})([A-Z]{3})(\d{2})/);
  if (!date) return false;
  const expected = `if ${label} wins the ${KALSHI_LABELS[kalshiTeam(game.away)]} vs ${KALSHI_LABELS[kalshiTeam(game.home)]} pro football game originally scheduled for ${date[2]} ${Number(date[3])}, ${2000 + Number(date[1])}`.toLowerCase();
  const primary = String(market.rules_primary || '').replace(/\s+/g, ' ').toLowerCase();
  return primary.includes(expected)
    && !/(?:first|second) half|\bquarter\b|regulation only/.test(primary)
    && /tie[\s\S]*resolve to \$0\.50 for each team/i.test(market.rules_secondary || '');
}
function usableBook(market, now) {
  if (market.status !== 'active' || market.result) return null;
  const opened = timestamp(market.open_time), closed = timestamp(market.close_time);
  if (opened === null || closed === null || opened > now || closed <= now) return null;
  const bid = dollar(market.yes_bid_dollars), ask = dollar(market.yes_ask_dollars);
  if (bid === null || ask === null || bid > ask) return null;
  for (const field of ['yes_bid_size_fp', 'yes_ask_size_fp']) {
    if (market[field] !== undefined && (!(Number(market[field]) > 0) || !Number.isFinite(Number(market[field])))) return null;
  }
  if (bid === 0 && ask === 1 && ['yes_bid_size_fp', 'yes_ask_size_fp'].some(field => market[field] === undefined)) return null;
  return { midpoint: (bid + ask) / 2, bid, ask, spread: ask - bid, ticker: market.ticker };
}

function kalshiObservation(payload, data, now) {
  if (payload?.schemaVersion !== 1 || payload.season !== data.season || !Array.isArray(payload.markets)
    || payload.markets.some(market => !market || typeof market !== 'object' || Array.isArray(market))) return null;
  const captured = timestamp(payload.capturedAt);
  const sourceTime = timestamp(payload.source?.fetchedAt);
  const ageSeconds = Number(payload.source?.cacheAgeSeconds || 0);
  if (captured === null || captured > now + 30000 || !Number.isFinite(ageSeconds) || ageSeconds < 0) return null;
  return Math.min(captured, sourceTime ?? captured) - ageSeconds * 1000;
}

/** Fresh, executable book midpoints; updated_time and last_price are not quote timestamps. */
export function parseKalshiQuotes(payload, data, { now = Date.now(), liveMaxAgeMs = 120000, pregameMaxAgeMs = 900000 } = {}) {
  const observed = kalshiObservation(payload, data, now);
  if (observed === null) return [];
  const groups = new Map();
  for (const market of payload.markets) {
    if (typeof market.event_ticker !== 'string' || !market.event_ticker.startsWith('KXNFLGAME-')) continue;
    if (!groups.has(market.event_ticker)) groups.set(market.event_ticker, []);
    groups.get(market.event_ticker).push(market);
  }
  return data.games.flatMap(game => {
    if (game.status === 'final') return [];
    const maximum = game.status === 'in_progress' ? liveMaxAgeMs : pregameMaxAgeMs;
    if (now - observed > maximum) return [];
    const eventTicker = expectedKalshiEvent(game), markets = groups.get(eventTicker) || [];
    const homeTicker = `${eventTicker}-${kalshiTeam(game.home)}`, awayTicker = `${eventTicker}-${kalshiTeam(game.away)}`;
    if (!markets.length || markets.length > 2 || markets.some(market => ![homeTicker, awayTicker].includes(market.ticker))) return [];
    if (new Set(markets.map(market => market.ticker)).size !== markets.length) return [];
    if (markets.some(market => !kalshiIdentity(market, game, eventTicker, data))) return [];
    const home = markets.find(market => market.ticker === homeTicker), away = markets.find(market => market.ticker === awayTicker);
    const homeBook = home ? usableBook(home, now) : null, awayBook = away ? usableBook(away, now) : null;
    if (!homeBook && !awayBook) return [];
    if (homeBook && awayBook && homeBook.midpoint + awayBook.midpoint <= 0) return [];
    const q = homeBook && awayBook ? homeBook.midpoint / (homeBook.midpoint + awayBook.midpoint)
      : homeBook ? homeBook.midpoint : 1 - awayBook.midpoint;
    // A contract pays 50 cents for a tie: q=P(win)+.5P(tie). Prices cannot
    // identify the tie probability separately, so keep the stated model input.
    const assumedTie = validProbability(game.live?.espn?.tieProbability) ? game.live.espn.tieProbability
      : validProbability(game.live?.pregame?.tieProbability) ? game.live.pregame.tieProbability
        : validProbability(game.tieProbability) ? game.tieProbability : data.model?.tieProbability || 0;
    const tie = Math.max(0, Math.min(assumedTie, 2 * Math.min(q, 1 - q)));
    const rawHome = Math.max(0, q - 0.5 * tie);
    const conditionalHome = tie === 1 ? 0.5 : Math.max(0, Math.min(1, rawHome / (1 - tie)));
    const label = id => (data.teams.find(team => team.id === id)?.shortName || id).toLowerCase().replace(/[^a-z0-9]+/g, '-');
    return [{ gameId: game.id, eventTicker, quoteAsOf: iso(observed), marketHomeProbability: q,
      homeWinProbability: conditionalHome, rawHome, tieProbability: tie, modeledTieProbability: assumedTie,
      spread: Math.max(homeBook?.spread || 0, awayBook?.spread || 0), homeBook, awayBook,
      singleContract: !homeBook || !awayBook,
      marketUrl: `https://kalshi.com/markets/kxnflgame/${label(game.away)}-vs-${label(game.home)}/${eventTicker.toLowerCase()}` }];
  });
}

/** Apply preference after ESPN states/WP: fresh Kalshi, then ESPN, then labeled older information. */
export function applyKalshiQuotes(data, payload, { now = Date.now(), fetchedAt = iso(now) } = {}) {
  const observed = kalshiObservation(payload, data, now);
  const quotes = new Map(parseKalshiQuotes(payload, data, { now }).map(quote => [quote.gameId, quote]));
  const games = data.games.map(game => {
    if (game.status === 'final') return game;
    const prior = game.live || {};
    let quote = quotes.get(game.id);
    if (quote && prior.kalshiQuote && timestamp(quote.quoteAsOf) < timestamp(prior.kalshiQuote.quoteAsOf)) {
      const age = now - timestamp(prior.kalshiQuote.quoteAsOf);
      quote = age <= (game.status === 'in_progress' ? 120000 : 900000) ? prior.kalshiQuote : null;
    }
    if (quote) {
      const pregame = prior.pregame || (!marketSource(game.probabilitySource) ? {
        homeWinProbability: game.homeWinProbability, tieProbability: game.tieProbability,
        probabilitySource: game.probabilitySource, probabilityAsOf: game.probabilityAsOf,
        probabilityDetail: game.probabilityDetail,
      } : null);
      return { ...game, homeWinProbability: quote.homeWinProbability, tieProbability: quote.tieProbability,
        probabilitySource: game.status === 'in_progress' ? 'kalshi-live' : 'kalshi', probabilityAsOf: quote.quoteAsOf,
        probabilityDetail: `Kalshi ${quote.singleContract ? 'single-contract' : 'paired-contract'} book midpoint; ${Math.round(quote.spread * 100)}¢ maximum bid–ask spread. The modeled tie chance is separated from the contract's half-dollar tie payout.`,
        live: { ...prior, pregame, source: 'kalshi', available: true, stale: false,
          fetchedAt, quoteAsOf: quote.quoteAsOf, probabilityAsOf: quote.quoteAsOf,
          homeWinProbability: quote.rawHome, tieProbability: quote.tieProbability,
          marketHomeProbability: quote.marketHomeProbability, spread: quote.spread,
          singleContract: quote.singleContract, marketUrl: quote.marketUrl, url: quote.marketUrl,
          kalshiEventTicker: quote.eventTicker, kalshiQuote: quote } };
    }
    if (!['kalshi', 'kalshi-live'].includes(game.probabilitySource)) return game;
    if (game.status === 'in_progress' && prior.espn?.available) {
      const espn = prior.espn;
      return { ...game, homeWinProbability: espn.homeWinProbability, tieProbability: espn.tieProbability,
        probabilitySource: 'espn-live', probabilityAsOf: espn.probabilityAsOf,
        probabilityDetail: `ESPN in-game probability; current Kalshi quotes unavailable${espn.stale ? '; last known ESPN estimate' : ''}.`,
        live: { ...prior, source: 'espn', homeWinProbability: espn.rawHome, tieProbability: espn.tieProbability,
          probabilityAsOf: espn.probabilityAsOf, playId: espn.playId, quoteAsOf: espn.probabilityAsOf,
          available: true, stale: !!espn.stale, marketUrl: null,
          url: `${ESPN_SUMMARY_URL}?event=${encodeURIComponent(prior.eventId || game.espnEventId || '')}` } };
    }
    // A failed or aged feed says nothing about whether a scheduled market is
    // still usable. Keep its last known quote instead of replacing it solely
    // because the saved pregame source happens to have no freshness threshold.
    const previousQuote = timestamp(prior.quoteAsOf || game.probabilityAsOf);
    const freshPublication = observed !== null && now - observed <= 900000
      && (previousQuote === null || observed >= previousQuote);
    if (game.status !== 'in_progress' && prior.pregame && freshPublication) {
      return { ...game, ...prior.pregame, live: { ...prior, source: 'pregame', available: false,
        stale: false, kalshiStale: true, marketUrl: null, fetchedAt } };
    }
    return { ...game, live: { ...prior, stale: true, fetchedAt },
      probabilityDetail: game.status === 'in_progress'
        ? 'Last known Kalshi probability; fresh Kalshi and ESPN updates are unavailable.'
        : 'Last known Kalshi pregame probability; the current market feed is unavailable or delayed.' };
  });
  return { ...data, games };
}

/** ESPN's scoreboard dates are Eastern dates, including games after UTC midnight. */
export function liveDateWindow(now = Date.now()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(now)).filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  const anchor = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), 12);
  return [-1, 0, 1].map(offset => new Date(anchor + offset * 86400000).toISOString().slice(0, 10).replaceAll('-', ''));
}

export function livePollInterval(data, now = Date.now()) {
  return data.games.some(game => game.status === 'in_progress'
    || game.status !== 'final' && timestamp(game.kickoff) !== null
      && timestamp(game.kickoff) - now <= 30 * 60000 && timestamp(game.kickoff) - now >= -8 * 3600000)
    ? LIVE_POLL_MS : IDLE_POLL_MS;
}

export function createLiveFeed({ getData, onUpdate = () => {}, onStatus = () => {},
  fetchImpl = globalThis.fetch, now = Date.now, documentRef = globalThis.document,
  windowRef = globalThis.window,
  kalshiUrl = KALSHI_FEED_URL, sportsbookFallback = false,
  snapshotUrl = null, snapshotIntervalMs = IDLE_POLL_MS, validateSnapshot,
  timeoutMs = 10000, summaryConcurrency = 3, setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout } = {}) {
  if (typeof getData !== 'function' || typeof fetchImpl !== 'function') throw new Error('Live checks need a data getter and fetch.');
  let active = false, timer = null, inFlight = null, generation = 0, rerun = false;
  let lastSnapshotCheck = -Infinity, lastBookCheck = -Infinity, snapshotRequested = true;
  const controllers = new Set(), summaryCache = new Map();
  const hidden = () => documentRef?.hidden === true;
  const clearTimer = () => { if (timer !== null) clearTimeoutImpl(timer); timer = null; };
  const status = (state, message, nextPollAt = null, diagnostic = null) => onStatus({ state, message,
    checkedAt: iso(now()), nextPollAt, diagnostic,
    liveGames: getData()?.games?.filter(game => game.status === 'in_progress').length || 0 });
  const nextCheck = () => active && !hidden() ? iso(now() + livePollInterval(getData(), now())) : null;
  async function fetchJSON(url, timeoutLimit = timeoutMs) {
    const controller = new AbortController(); controllers.add(controller);
    const timeout = setTimeoutImpl(() => controller.abort('Live request timed out.'), timeoutLimit);
    let rejectAbort;
    const aborted = new Promise((_resolve, reject) => {
      rejectAbort = () => reject(new Error(typeof controller.signal.reason === 'string' ? controller.signal.reason : 'Live request cancelled.'));
      controller.signal.addEventListener('abort', rejectAbort, { once: true });
    });
    try {
      return await Promise.race([aborted, (async () => {
        const response = await fetchImpl(url, { mode: 'cors', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: controller.signal });
        if (!response.ok) throw new Error(`Live-data request failed (${response.status}).`);
        return response.json();
      })()]);
    } finally {
      clearTimeoutImpl(timeout); controllers.delete(controller);
      controller.signal.removeEventListener('abort', rejectAbort);
    }
  }
  function schedule() {
    clearTimer();
    if (!active || hidden()) return;
    const delay = livePollInterval(getData(), now());
    timer = setTimeoutImpl(() => { timer = null; void refresh(); }, delay);
  }
  async function collect() {
    const token = generation, starting = getData();
    if (!starting?.games || !Number.isInteger(starting.season)) return null;
    status('refreshing', 'Checking odds…');
    let kalshiError = null, snapshotError = null;
    const kalshiRequest = kalshiUrl ? fetchJSON(`${kalshiUrl}${kalshiUrl.includes('?') ? '&' : '?'}v=${Math.floor(now() / LIVE_POLL_MS)}`)
      .catch(error => { kalshiError = error instanceof Error ? error.message : String(error); return null; }) : Promise.resolve(null);
    const marketRequest = kalshiRequest.then(async publication => {
      if (!sportsbookFallback || token !== generation || hidden() || now() - lastBookCheck < IDLE_POLL_MS) return publication;
      try {
        return await supplementListing(publication, starting, now(), url => {
          lastBookCheck = now();
          return fetchJSON(url, Math.min(timeoutMs, 2500));
        });
      } catch { return publication; } // An optional listing cannot discard a valid exchange publication.
    });
    const checkSnapshot = snapshotUrl && (snapshotRequested || now() - lastSnapshotCheck >= snapshotIntervalMs);
    if (checkSnapshot) { lastSnapshotCheck = now(); snapshotRequested = false; }
    const snapshotRequest = checkSnapshot
      ? fetchJSON(`${snapshotUrl}${String(snapshotUrl).includes('?') ? '&' : '?'}v=${Math.floor(now() / IDLE_POLL_MS)}`)
        .catch(error => { snapshotError = error instanceof Error ? error.message : String(error); return null; })
      : Promise.resolve(null);
    const boards = await Promise.allSettled(liveDateWindow(now()).map(async date => {
      const payload = await fetchJSON(`${ESPN_SCOREBOARD_URL}?dates=${date}&seasontype=2&limit=100`);
      return parseScoreboard(payload, { season: starting.season, fetchedAt: iso(now()) });
    }));
    if (token !== generation || hidden()) { await Promise.all([marketRequest, snapshotRequest]); return null; }
    const events = boards.flatMap(result => result.status === 'fulfilled' ? result.value : []);
    const failures = boards.filter(result => result.status === 'rejected').length;
    const liveEvents = new Map();
    for (const event of events) if (event.status === 'in_progress' && matchLiveEvent(starting, event, now())) liveEvents.set(event.eventId, event);
    // An already-live game may disappear from a partially failed scoreboard.
    for (const game of starting.games) if (game.status === 'in_progress') {
      const id = String(game.espnEventId || game.live?.eventId || '');
      const final = events.some(event => event.eventId === id && event.completed);
      if (/^\d+$/.test(id) && !final && !liveEvents.has(id)) liveEvents.set(id, null);
    }
    const jobs = [...liveEvents], summaries = [], failedEventIds = [];
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(Math.max(1, summaryConcurrency), jobs.length) }, async () => {
      while (cursor < jobs.length && token === generation) {
        const [id, event] = jobs[cursor++];
        try {
          const cached = summaryCache.get(id);
          const reuse = event?.lastPlayId && cached?.lastPlayId === event.lastPlayId && now() - cached.fetchedAt < 60000;
          const payload = reuse ? cached.payload : await fetchJSON(`${ESPN_SUMMARY_URL}?event=${encodeURIComponent(id)}`);
          const fetched = reuse ? cached.fetchedAt : now();
          const parsed = parseSummary(payload, { season: starting.season, fetchedAt: iso(fetched) });
          if (!parsed || parsed.eventId !== id || !matchLiveEvent(starting, parsed, now())) throw new Error('Live summary does not match this season and game.');
          summaries.push(parsed);
          if (!reuse) {
            summaryCache.delete(id);
            summaryCache.set(id, { payload, fetchedAt: fetched, lastPlayId: event?.lastPlayId || parsed.lastPlayId });
            while (summaryCache.size > 16) summaryCache.delete(summaryCache.keys().next().value);
          }
        } catch { failedEventIds.push(id); }
      }
    }));
    const [kalshiPayload, snapshotPayload] = await Promise.all([marketRequest, snapshotRequest]);
    if (token !== generation || hidden()) return null;
    const latest = getData();
    if (latest.season !== starting.season) { rerun = true; return null; }
    const snapshotMerged = mergeSeasonSnapshot(latest, snapshotPayload, { now: now(), validateSnapshot });
    snapshotError ||= snapshotMerged.diagnostic;
    const espnMerged = mergeLiveUpdates(snapshotMerged.data, { events, summaries, failedEventIds,
      scoreboardFailed: failures > 0, fetchedAt: iso(now()), now: now() });
    const gamesSelected = applyKalshiQuotes(espnMerged.data, kalshiPayload, { now: now(), fetchedAt: iso(now()) });
    const futuresMerged = applyFuturesQuotes(gamesSelected, kalshiPayload, { now: now() });
    const selected = futuresMerged.data;
    const oldGames = new Map(latest.games.map(game => [game.id, game]));
    const updatedGameIds = selected.games.filter(game => JSON.stringify(game) !== JSON.stringify(oldGames.get(game.id))).map(game => game.id);
    const finalizedGameIds = selected.games.filter(game => game.status === 'final' && oldGames.get(game.id)?.status !== 'final').map(game => game.id);
    const modelChanged = simulationFingerprint(selected) !== simulationFingerprint(latest);
    const futuresChanged = futuresSignature(selected.futures) !== futuresSignature(latest.futures);
    const displayChanged = snapshotMerged.snapshotChanged || updatedGameIds.length > 0 || futuresMerged.displayChanged;
    const merged = { ...espnMerged, modelChanged, futuresChanged, displayChanged, updatedGameIds, finalizedGameIds,
      snapshotChanged: snapshotMerged.snapshotChanged,
      staleGameIds: selected.games.filter(game => game.status !== 'final' && game.live?.stale).map(game => game.id),
      data: displayChanged ? { ...selected, liveAsOf: modelChanged ? iso(now()) : latest.liveAsOf } : latest };
    const stillLive = new Set(merged.data.games.filter(game => game.status === 'in_progress')
      .map(game => String(game.espnEventId || game.live?.eventId || '')));
    for (const id of summaryCache.keys()) if (!stillLive.has(id)) summaryCache.delete(id);
    if (merged.displayChanged) onUpdate(merged);
    const openGames = merged.data.games.filter(game => game.status !== 'final');
    const liveGames = openGames.filter(game => game.status === 'in_progress');
    const staleLive = liveGames.some(game => game.live?.stale || game.live?.available !== true
      || !['kalshi-live', 'espn-live'].includes(game.probabilitySource));
    const savedPregame = openGames.some(game => game.status !== 'in_progress' && game.live?.stale);
    const futureQuotes = marketQuotes(merged.data.futures);
    const savedFutures = !!merged.data.futures?.stale || futureQuotes.some(quote => quote.stale);
    const savedOdds = savedPregame || savedFutures;
    const freshKalshi = openGames.some(game => ['kalshi', 'kalshi-live'].includes(game.probabilitySource) && !game.live?.stale)
      || futureQuotes.some(quote => !quote.stale);
    const diagnostic = [kalshiError && `Kalshi publication: ${kalshiError}`,
      snapshotError && `Season snapshot: ${snapshotError}`,
      ...boards.filter(result => result.status === 'rejected').map(result => `ESPN scoreboard: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`),
      failedEventIds.length && `ESPN summaries unavailable: ${failedEventIds.join(', ')}.`].filter(Boolean).join(' ') || null;
    const next = nextCheck();
    if (failures === boards.length && !summaries.length) {
      status(freshKalshi || savedOdds ? 'stale' : 'offline', savedOdds
        ? 'Using saved odds · refreshing automatically.'
        : freshKalshi ? 'Fresh odds available · game updates delayed.'
          : 'Updates delayed · refreshing automatically.', next, diagnostic);
    } else if (staleLive) status('stale', 'Live odds delayed · refreshing automatically.', next, diagnostic);
    else if (savedOdds) status('stale', 'Using saved odds · refreshing automatically.', next, diagnostic);
    else if (liveGames.length) status('live', `Following ${liveGames.length} live game${liveGames.length === 1 ? '' : 's'} · updates every 30 seconds.`, next, diagnostic);
    else status('idle', freshKalshi ? 'Odds are up to date · checking automatically.'
      : 'No live games · checking odds automatically.', next, diagnostic);
    return merged;
  }
  function refresh({ snapshot = false } = {}) {
    if (snapshot) snapshotRequested = true;
    if (inFlight) { if (snapshot) rerun = true; return inFlight; }
    clearTimer();
    if (hidden()) { status('paused', 'Updates resume when you return.'); return Promise.resolve(null); }
    const token = generation;
    inFlight = collect().catch(error => {
      if (token === generation && !hidden()) status('offline', 'Updates delayed · refreshing automatically.',
        nextCheck(), error instanceof Error ? error.message : String(error));
      return null;
    }).finally(() => {
      inFlight = null;
      if (rerun && active && !hidden()) { rerun = false; void refresh(); }
      else schedule();
    });
    return inFlight;
  }
  function visibilityChanged() {
    if (!active) return;
    if (hidden()) {
      generation++; clearTimer(); controllers.forEach(controller => controller.abort('Page hidden.'));
      status('paused', 'Updates resume when you return.');
    } else {
      snapshotRequested = true;
      if (inFlight) rerun = true; else void refresh();
    }
  }
  function online() {
    if (!active || hidden()) return;
    snapshotRequested = true;
    // A reconnect can arrive while an offline request is still timing out.
    // Queue one fresh pass after it settles; never overlap requests.
    if (inFlight) rerun = true;
    else void refresh();
  }
  return {
    start() {
      if (active) return;
      active = true; documentRef?.addEventListener?.('visibilitychange', visibilityChanged);
      windowRef?.addEventListener?.('online', online);
      if (inFlight) rerun = true; else void refresh();
    },
    stop() {
      active = false; rerun = false; generation++; clearTimer();
      controllers.forEach(controller => controller.abort('Live checks stopped.'));
      documentRef?.removeEventListener?.('visibilitychange', visibilityChanged);
      windowRef?.removeEventListener?.('online', online);
    },
    refresh,
  };
}
