import test from 'node:test';
import assert from 'node:assert/strict';
import { currentStandings } from '../engine.mjs';
import { snapshotKey } from '../leverage.mjs';
import { parseScoreboard, parseSummary, matchLiveEvent, mergeLiveUpdates, liveDateWindow,
  livePollInterval, createLiveFeed, LIVE_POLL_MS, IDLE_POLL_MS, expectedKalshiEvent,
  parseKalshiQuotes, applyKalshiQuotes } from '../live.mjs';

// Synthetic in-progress fixtures: no actual live NFL game was available during
// implementation. The provider shape and historical final edge case are real.
const NOW = Date.parse('2026-12-06T20:00:05Z');
const ID = '999001';
const kickoff = '2026-12-06T18:00:00Z';
function dataFixture() {
  return { season: 2026, generatedAt: '2026-12-05T12:00:00Z', model: { tieProbability: 0.005 },
    teams: ['NE', 'BUF'].map(id => ({ id, shortName: id === 'NE' ? 'Patriots' : 'Bills', conference: 'AFC', division: 'East', rating: 0 })),
    games: [{ id: '2026_13_BUF_NE', week: 13, kickoff, espnEventId: ID,
      home: 'NE', away: 'BUF', status: 'scheduled', homeScore: null, awayScore: null,
      homeWinProbability: 0.4, tieProbability: 0.005, probabilitySource: 'moneyline',
      probabilityAsOf: '2026-12-05T12:00:00Z' }] };
}
function competitors(homeScore = 14, awayScore = 10) {
  return [{ homeAway: 'home', score: String(homeScore), team: { abbreviation: 'NE' } },
    { homeAway: 'away', score: String(awayScore), team: { abbreviation: 'BUF' } }];
}
function scoreboard() {
  return { events: [{ id: ID, date: kickoff, season: { year: 2026, type: 2 },
    status: { period: 3, displayClock: '5:00', type: { state: 'in', completed: false, shortDetail: '5:00 - 3rd' } },
    competitions: [{ id: ID, date: kickoff, competitors: competitors(), situation: { lastPlay: { id: 'p1' } } }] }] };
}
function summary() {
  return { header: { id: ID, season: { year: 2026, type: 2 }, competitions: [{ id: ID, date: kickoff,
    competitors: competitors(), status: { type: { state: 'in', completed: false, shortDetail: '5:00 - 3rd' } } }] },
    winprobability: [{ homeWinPercentage: 0.35, tiePercentage: 0.01, playId: 'p0' },
      { homeWinPercentage: 0.6, tiePercentage: 0.02, playId: 'p1' }],
    drives: { previous: [{ plays: [{ id: 'p0', sequenceNumber: '10', wallclock: '2026-12-06T19:58:00Z',
      modified: '2026-12-08T12:00:00Z', period: { number: 3 }, clock: { displayValue: '5:20' }, homeScore: 7, awayScore: 10 }] }],
    current: { plays: [{ id: 'p1', sequenceNumber: '20', wallclock: '2026-12-06T20:00:00Z',
      modified: '2026-12-08T12:00:00Z', period: { number: 3 }, clock: { displayValue: '5:00' }, homeScore: 14, awayScore: 10 }] } },
    meta: { lastUpdatedAt: '2026-12-06T20:00:00Z', lastPlayWallClock: '2026-12-06T20:00:00Z' } };
}
const parsedBoard = value => parseScoreboard(value, { season: 2026, fetchedAt: new Date(NOW).toISOString() });
const parsedSummary = value => parseSummary(value, { season: 2026, fetchedAt: new Date(NOW).toISOString() });
const merge = (data, options = {}) => mergeLiveUpdates(data, { now: NOW, fetchedAt: new Date(NOW).toISOString(), ...options });

test('live win/tie masses are converted into the engine conditional probability', () => {
  const original = dataFixture();
  const result = merge(original, { events: parsedBoard(scoreboard()), summaries: [parsedSummary(summary())] });
  const game = result.data.games[0];
  assert.equal(game.homeWinProbability, 0.6 / 0.98);
  assert.equal(game.tieProbability, 0.02);
  assert.equal(game.live.homeWinProbability, 0.6);
  assert.equal(game.probabilitySource, 'espn-live');
  assert.equal(game.status, 'in_progress');
  assert.equal(game.homeScore, null);
  assert.equal(game.live.homeScore, 14);
  assert.equal(game.live.available, true);
  assert.equal(game.live.stale, false);
  assert.equal(game.live.probabilityAsOf, '2026-12-06T20:00:00Z');
  assert.equal(game.probabilityAsOf, game.live.probabilityAsOf);
  assert.equal(result.modelChanged, true);
  assert.equal(result.data.generatedAt, original.generatedAt);
  assert.equal(original.games[0].status, 'scheduled');
});

test('scoreboard clock and fetch time alone do not restart the model or invalidate caches', () => {
  const first = merge(dataFixture(), { events: parsedBoard(scoreboard()), summaries: [parsedSummary(summary())] }).data;
  const board = scoreboard(); board.events[0].status.displayClock = '4:40';
  board.events[0].status.type.shortDetail = '4:40 - 3rd';
  const next = merge(first, { events: parsedBoard(board), summaries: [parsedSummary(summary())], fetchedAt: new Date(NOW + 30000).toISOString() });
  assert.equal(next.modelChanged, false);
  assert.equal(next.displayChanged, true);
  assert.equal(next.data.games[0].live.clock, '4:40');
  assert.equal(next.data.liveAsOf, first.liveAsOf);
  assert.equal(snapshotKey(first), snapshotKey(next.data));
});

test('score changes and live probability changes are material', () => {
  const first = merge(dataFixture(), { events: parsedBoard(scoreboard()), summaries: [parsedSummary(summary())] }).data;
  const board = scoreboard(); board.events[0].competitions[0].competitors = competitors(21, 10);
  board.events[0].status.displayClock = '4:00';
  const scored = merge(first, { events: parsedBoard(board), summaries: [parsedSummary(summary())] });
  assert.equal(scored.modelChanged, true);
  assert.equal(scored.data.games[0].live.homeScore, 21);
  assert.equal(scored.data.games[0].live.stale, true);
  const updated = summary(); updated.winprobability[1].homeWinPercentage = 0.7;
  assert.equal(merge(first, { events: parsedBoard(scoreboard()), summaries: [parsedSummary(updated)] }).modelChanged, true);
});

test('probability zero, one, or all-tie mass does not declare a completed game', () => {
  for (const [home, tie] of [[0, 0], [1, 0], [0, 1]]) {
    const payload = summary(); payload.winprobability[1] = { homeWinPercentage: home, tiePercentage: tie, playId: 'p1' };
    const result = merge(dataFixture(), { events: parsedBoard(scoreboard()), summaries: [parsedSummary(payload)] });
    assert.equal(result.data.games[0].status, 'in_progress');
    assert.equal(result.data.games[0].homeScore, null);
    assert.equal(result.finalizedGameIds.length, 0);
    assert.equal(result.data.games[0].homeWinProbability, tie === 1 ? 0.5 : home);
  }
});

test('only explicit completed=true locks real scores; completed finals are immutable', () => {
  const board = scoreboard();
  board.events[0].status.type = { state: 'post', completed: true, shortDetail: 'Final' };
  const result = merge(dataFixture(), { events: parsedBoard(board) });
  assert.deepEqual(result.finalizedGameIds, ['2026_13_BUF_NE']);
  assert.equal(result.data.games[0].homeScore, 14);
  assert.equal(result.data.games[0].status, 'final');
  const changed = scoreboard(); changed.events[0].competitions[0].competitors = competitors(0, 50);
  const replay = merge(result.data, { events: parsedBoard(changed), summaries: [parsedSummary(summary())] });
  assert.equal(replay.modelChanged, false);
  assert.equal(replay.data.games[0].homeScore, 14);
  board.events[0].status.type.completed = 'true';
  assert.equal(merge(dataFixture(), { events: parsedBoard(board) }).data.games[0].status, 'scheduled');
});

test('actual tied-final edge case uses scores even when ESPN WP says 50/50 and zero ties', () => {
  // ESPN summary401772921: GB@DAL, Sept28 2025, final40–40. Its final
  // WP row is home=.5/tie=0, so a probability cannot substitute for completion.
  const data = dataFixture(); data.season = 2025;
  data.teams = ['DAL', 'GB'].map(id => ({ id, conference: 'NFC', division: id === 'DAL' ? 'East' : 'North', rating: 0 }));
  Object.assign(data.games[0], { id: '2025_04_GB_DAL', home: 'DAL', away: 'GB', espnEventId: '401772921', kickoff: '2025-09-29T00:20Z' });
  const payload = { header: { id: '401772921', season: { year: 2025, type: 2 }, competitions: [{
    date: '2025-09-29T00:20Z', status: { type: { state: 'post', completed: true } },
    competitors: [{ homeAway: 'home', team: { abbreviation: 'DAL' }, score: '40' },
      { homeAway: 'away', team: { abbreviation: 'GB' }, score: '40' }],
  }] }, winprobability: [{ homeWinPercentage: 0.5, tiePercentage: 0, playId: '4017729215124' }] };
  const parsed = parseSummary(payload, { season: 2025 });
  const result = merge(data, { summaries: [parsed] });
  assert.equal(result.data.games[0].status, 'final');
  assert.equal(currentStandings(result.data).standings[0].ties, 1);
});

test('strict year, regular-season type, teams, event ID, and kickoff matching', () => {
  const data = dataFixture(); const event = parsedBoard(scoreboard())[0];
  assert.equal(matchLiveEvent(data, event, NOW).id, data.games[0].id);
  for (const changed of [{ ...event, season: 2025 }, { ...event, seasonType: 3 },
    { ...event, home: 'BUF', away: 'NE' }, { ...event, eventId: '999002' }]) {
    assert.equal(matchLiveEvent(data, changed, NOW), null);
  }
  delete data.games[0].espnEventId;
  assert.equal(matchLiveEvent(data, event, NOW).id, data.games[0].id);
  assert.equal(matchLiveEvent(data, { ...event, kickoff: '2026-12-13T18:00Z' }, NOW), null);
  assert.equal(matchLiveEvent(data, { ...event, completed: true, kickoff: '2026-12-06T22:00Z' }, NOW), null);
  const wrong = scoreboard(); wrong.events[0].season.type = 1;
  assert.deepEqual(parsedBoard(wrong), []);
  const alias = summary(); alias.header.competitions[0].competitors[0].team.abbreviation = 'LAR';
  assert.equal(parsedSummary(alias).home, 'LA');
});

test('malformed masses cannot enter the model; an older valid row is labeled stale', () => {
  for (const [home, tie] of [[0.8, 0.3], [65, 0], [-0.1, 0], [0.5, '0'], [NaN, 0]]) {
    const payload = summary(); payload.winprobability = [{ homeWinPercentage: home, tiePercentage: tie, playId: 'p1' }];
    assert.equal(parsedSummary(payload).probability, null);
  }
  const payload = summary(); payload.winprobability[1].homeWinPercentage = 5;
  const parsed = parsedSummary(payload);
  assert.equal(parsed.probability.rawHome, 0.35);
  assert.equal(parsed.probability.stale, true);
});

test('older source rows and network failures retain last known live odds explicitly', () => {
  const current = merge(dataFixture(), { events: parsedBoard(scoreboard()), summaries: [parsedSummary(summary())] }).data;
  const old = summary(); old.winprobability.pop(); old.drives.current.plays = [];
  const regressed = merge(current, { events: parsedBoard(scoreboard()), summaries: [parsedSummary(old)] });
  assert.equal(regressed.data.games[0].homeWinProbability, current.games[0].homeWinProbability);
  assert.equal(regressed.data.games[0].live.stale, true);
  const failed = merge(current, { scoreboardFailed: true, failedEventIds: [ID] });
  assert.equal(failed.modelChanged, false);
  assert.equal(failed.data.games[0].probabilitySource, 'espn-live');
  assert.equal(failed.data.games[0].live.probabilityAsOf, current.games[0].live.probabilityAsOf);
  assert.equal(failed.data.games[0].live.stale, true);
});

test('missing in-game WP retains clearly marked pregame odds; halftime age is not fabricated', () => {
  const payload = summary(); delete payload.winprobability;
  const unavailable = merge(dataFixture(), { events: parsedBoard(scoreboard()), summaries: [parsedSummary(payload)] }).data.games[0];
  assert.equal(unavailable.probabilitySource, 'moneyline');
  assert.equal(unavailable.homeWinProbability, 0.4);
  assert.equal(unavailable.live.available, false);
  const sameState = merge(dataFixture(), { events: parsedBoard(scoreboard()), summaries: [parsedSummary(summary())], now: NOW + 15 * 60000 });
  assert.equal(sameState.data.games[0].live.probabilityAsOf, '2026-12-06T20:00:00Z');
  assert.equal(sameState.data.games[0].live.stale, false);
});

test('date windows use Eastern calendar dates across UTC midnight and DST', () => {
  assert.deepEqual(liveDateWindow(Date.parse('2026-12-04T01:00:00Z')), ['20261202', '20261203', '20261204']);
  assert.deepEqual(liveDateWindow(Date.parse('2026-11-01T06:30:00Z')), ['20261031', '20261101', '20261102']);
  assert.equal(livePollInterval(dataFixture(), NOW), LIVE_POLL_MS);
  assert.equal(livePollInterval(dataFixture(), Date.parse('2026-12-05T12:00Z')), IDLE_POLL_MS);
});

function fakeDocument() {
  const listeners = new Set();
  return { hidden: false, addEventListener(_type, listener) { listeners.add(listener); },
    removeEventListener(_type, listener) { listeners.delete(listener); },
    change(hidden) { this.hidden = hidden; for (const listener of listeners) listener(); },
    get listenerCount() { return listeners.size; } };
}
function fakeTimers() {
  let serial = 0; const pending = new Map();
  return { pending, set(fn, delay) { const id = ++serial; pending.set(id, { fn, delay }); return id; },
    clear(id) { pending.delete(id); } };
}
function fakeWindow() {
  const listeners = new Map();
  return { addEventListener(type, listener) {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(listener);
  }, removeEventListener(type, listener) { listeners.get(type)?.delete(listener); },
  emit(type) { for (const listener of listeners.get(type) || []) listener(); },
  count(type) { return listeners.get(type)?.size || 0; } };
}
const response = payload => ({ ok: true, status: 200, json: async () => structuredClone(payload) });

test('polls coalesce, only live summaries are fetched, and same-play cache reuse is bounded', async () => {
  let current = dataFixture(), clock = NOW, summaries = 0, boards = 0;
  const updates = [];
  const feed = createLiveFeed({ getData: () => current, now: () => clock, documentRef: null, kalshiUrl: null,
    onUpdate(update) { current = update.data; updates.push(update); }, fetchImpl: async url => {
      if (url.includes('/summary?')) { summaries++; return response(summary()); }
      boards++; return response(scoreboard());
    } });
  const first = feed.refresh(), duplicate = feed.refresh();
  assert.equal(first, duplicate);
  await first;
  assert.equal(boards, 3); assert.equal(summaries, 1);
  clock += 30000; await feed.refresh();
  assert.equal(summaries, 1);
  assert.equal(updates.at(-1).modelChanged, false);
  clock += 40000; await feed.refresh();
  assert.equal(summaries, 2);
  feed.stop();
});

test('start is idempotent; hidden pages pause polling and resume immediately', async () => {
  let current = dataFixture(), requests = 0;
  const doc = fakeDocument(), timers = fakeTimers();
  const feed = createLiveFeed({ getData: () => current, onUpdate(update) { current = update.data; },
    now: () => NOW, documentRef: doc, kalshiUrl: null, setTimeoutImpl: timers.set, clearTimeoutImpl: timers.clear,
    fetchImpl: async url => { requests++; return response(url.includes('/summary?') ? summary() : scoreboard()); } });
  feed.start(); feed.start(); await feed.refresh();
  assert.equal(doc.listenerCount, 1); assert.equal(requests, 4);
  assert.deepEqual([...timers.pending.values()].map(timer => timer.delay), [30000]);
  doc.change(true); await feed.refresh();
  assert.equal(requests, 4); assert.equal(timers.pending.size, 0);
  doc.change(false); await feed.refresh();
  assert.ok(requests >= 7);
  feed.stop(); assert.equal(doc.listenerCount, 0); assert.equal(timers.pending.size, 0);
});

test('timeouts are bounded even when fetch ignores abort, and live values remain stale', async () => {
  let current = merge(dataFixture(), { events: parsedBoard(scoreboard()), summaries: [parsedSummary(summary())] }).data;
  const original = current.games[0].homeWinProbability; const statuses = [];
  const feed = createLiveFeed({ getData: () => current, onUpdate(update) { current = update.data; },
    onStatus(value) { statuses.push(value); }, now: () => NOW, documentRef: null, kalshiUrl: null, timeoutMs: 10,
    fetchImpl: async () => new Promise(() => {}) });
  await feed.refresh(); feed.stop();
  assert.equal(current.games[0].homeWinProbability, original);
  assert.equal(current.games[0].live.stale, true);
  assert.equal(statuses.at(-1).state, 'offline');
});

test('stopping a pending request prevents obsolete responses from changing data', async () => {
  const updates = [];
  const feed = createLiveFeed({ getData: dataFixture, onUpdate: value => updates.push(value), now: () => NOW,
    documentRef: null, kalshiUrl: null, fetchImpl: async () => new Promise(() => {}) });
  const request = feed.refresh(); feed.stop();
  await request;
  assert.equal(updates.length, 0);
});

function kalshiFixture(capturedAt = new Date(NOW).toISOString()) {
  const event = 'KXNFLGAME-26DEC06BUFNE';
  return { schemaVersion: 1, season: 2026, capturedAt, source: { fetchedAt: capturedAt, cacheAgeSeconds: 0 },
    markets: [['NE', '.2000', '.2100'], ['BUF', '.7900', '.8000']].map(([team, bid, ask]) => ({
      event_ticker: event, ticker: `${event}-${team}`, status: 'active', market_type: 'binary',
      yes_sub_title: team === 'NE' ? 'New England' : 'Buffalo', result: '',
      open_time: '2026-11-30T12:00:00Z', close_time: '2026-12-08T18:00:00Z',
      yes_bid_dollars: `0${bid}`, yes_ask_dollars: `0${ask}`, yes_bid_size_fp: '100.0', yes_ask_size_fp: '100.0',
      rules_primary: `If ${team === 'NE' ? 'New England' : 'Buffalo'} wins the Buffalo vs New England Pro Football game originally scheduled for Dec 6, 2026, then the market resolves to Yes.`,
      rules_secondary: 'If the game ends in a tie, the market will resolve to $0.50 for each team.',
      updated_time: '2026-11-30T00:00:00Z', last_price_dollars: '0.9900',
    })) };
}

test('Kalshi date/teams match the exact full-game event and normalize paired midpoints', () => {
  const data = dataFixture();
  assert.equal(expectedKalshiEvent(data.games[0]), 'KXNFLGAME-26DEC06BUFNE');
  const quotes = parseKalshiQuotes(kalshiFixture(), data, { now: NOW });
  assert.equal(quotes.length, 1);
  assert.ok(Math.abs(quotes[0].marketHomeProbability - 0.205) < 1e-12);
  assert.ok(Math.abs(quotes[0].homeWinProbability - (0.205 - 0.005 / 2) / 0.995) < 1e-12);
  assert.equal(quotes[0].marketUrl, 'https://kalshi.com/markets/kxnflgame/bills-vs-patriots/kxnflgame-26dec06bufne');
  const wrong = kalshiFixture(); wrong.markets.forEach(market => market.event_ticker = market.event_ticker.replace('DEC06', 'DEC13'));
  assert.equal(parseKalshiQuotes(wrong, data, { now: NOW }).length, 0);
  const aliases = { ...data.games[0], home: 'LA', away: 'JAX', kickoff: '2027-01-04T01:15Z' };
  assert.equal(expectedKalshiEvent(aliases), 'KXNFLGAME-27JAN03JACLAR');
  data.games[0].kickoffTbd = true;
  assert.equal(parseKalshiQuotes(kalshiFixture(), data, { now: NOW }).length, 1);
  data.games[0].kickoff = null;
  assert.equal(parseKalshiQuotes(kalshiFixture(), data, { now: NOW }).length, 0);
});

test('one usable Kalshi contract supplies its complement; wide valid books remain eligible', () => {
  const data = dataFixture(); const single = kalshiFixture(); single.markets.shift();
  const quote = parseKalshiQuotes(single, data, { now: NOW })[0];
  assert.equal(quote.singleContract, true);
  assert.ok(Math.abs(quote.marketHomeProbability - 0.205) < 1e-12);
  const wide = kalshiFixture(); wide.markets[0].yes_bid_dollars = '0.1'; wide.markets[0].yes_ask_dollars = '0.6';
  const usable = parseKalshiQuotes(wide, data, { now: NOW })[0];
  assert.equal(usable.spread, 0.5);
});

test('invalid, crossed, empty, wrong-rule, or unexpected third-strike Kalshi books are rejected', () => {
  for (const change of [
    market => market.yes_bid_dollars = '0.9', market => market.yes_ask_dollars = null,
    market => market.yes_bid_size_fp = '0', market => market.status = 'settled',
    market => market.rules_secondary = 'Ties settle No.', market => market.market_type = 'scalar',
    market => market.rules_primary = market.rules_primary.replace('New England wins', 'Buffalo wins'),
    market => market.rules_primary = market.rules_primary.replace('Dec 6', 'Dec 13'),
    market => market.yes_sub_title = 'Buffalo', market => market.notional_value_dollars = '2.0000',
    market => market.close_time = '2026-12-06T19:00:00Z', market => market.result = 'yes',
    market => { market.yes_bid_dollars = '0'; market.yes_ask_dollars = '1'; delete market.yes_bid_size_fp; },
  ]) {
    const feed = kalshiFixture(); feed.markets.splice(1); change(feed.markets[0]);
    assert.equal(parseKalshiQuotes(feed, dataFixture(), { now: NOW }).length, 0);
  }
  const third = kalshiFixture(); third.markets.push({ ...third.markets[0], ticker: 'KXNFLGAME-26DEC06BUFNE-TIE' });
  assert.equal(parseKalshiQuotes(third, dataFixture(), { now: NOW }).length, 0);
  const malformed = kalshiFixture(); malformed.markets.push(null);
  assert.equal(parseKalshiQuotes(malformed, dataFixture(), { now: NOW }).length, 0);
});

test('quote freshness uses observed time plus cache age, never metadata update or last trade', () => {
  const data = dataFixture(); data.games[0].status = 'in_progress';
  const old = kalshiFixture(new Date(NOW - 121000).toISOString());
  old.markets.forEach(market => market.updated_time = new Date(NOW).toISOString());
  assert.equal(parseKalshiQuotes(old, data, { now: NOW }).length, 0);
  const aged = kalshiFixture(); aged.source.cacheAgeSeconds = 121;
  assert.equal(parseKalshiQuotes(aged, data, { now: NOW }).length, 0);
  const pregame = dataFixture();
  assert.equal(parseKalshiQuotes(old, pregame, { now: NOW }).length, 1);
  assert.equal(parseKalshiQuotes(kalshiFixture(new Date(NOW - 901000).toISOString()), pregame, { now: NOW }).length, 0);
});

test('Kalshi takes priority while fresh and falls back to preserved ESPN live probabilities', () => {
  const espn = merge(dataFixture(), { events: parsedBoard(scoreboard()), summaries: [parsedSummary(summary())] }).data;
  const selected = applyKalshiQuotes(espn, kalshiFixture(), { now: NOW });
  const game = selected.games[0];
  assert.equal(game.probabilitySource, 'kalshi-live');
  assert.equal(game.live.source, 'kalshi');
  assert.equal(game.tieProbability, 0.02);
  assert.ok(Math.abs(game.homeWinProbability - (0.205 - 0.01) / 0.98) < 1e-12);
  assert.equal(game.live.homeScore, 14);
  const fallback = applyKalshiQuotes(selected, null, { now: NOW + 121000 });
  assert.equal(fallback.games[0].probabilitySource, 'espn-live');
  assert.equal(fallback.games[0].homeWinProbability, espn.games[0].homeWinProbability);
  assert.equal(fallback.games[0].live.probabilityAsOf, '2026-12-06T20:00:00Z');
});

test('scheduled games retain last known Kalshi quotes when the feed fails or ages', () => {
  const original = dataFixture();
  const selected = applyKalshiQuotes(original, kalshiFixture(), { now: NOW });
  assert.equal(selected.games[0].probabilitySource, 'kalshi');
  assert.equal(selected.games[0].status, 'scheduled');
  for (const publication of [null, kalshiFixture(), { schemaVersion: 99 }]) {
    const retained = applyKalshiQuotes(selected, publication, { now: NOW + 901000 });
    assert.equal(retained.games[0].probabilitySource, 'kalshi');
    assert.equal(retained.games[0].homeWinProbability, selected.games[0].homeWinProbability);
    assert.equal(retained.games[0].probabilityAsOf, selected.games[0].probabilityAsOf);
    assert.equal(retained.games[0].live.stale, true);
    assert.equal(retained.games[0].live.pregame.homeWinProbability, original.games[0].homeWinProbability);
  }
});

test('a fresh publication confirming no usable scheduled market restores saved pregame odds', () => {
  const original = dataFixture();
  const selected = applyKalshiQuotes(original, kalshiFixture(), { now: NOW });
  const publication = kalshiFixture(new Date(NOW + 901000).toISOString());
  publication.markets = [];
  const fallback = applyKalshiQuotes(selected, publication, { now: NOW + 901000 });
  assert.equal(fallback.games[0].probabilitySource, 'moneyline');
  assert.equal(fallback.games[0].homeWinProbability, original.games[0].homeWinProbability);
  assert.equal(fallback.games[0].live.available, false);
  assert.equal(fallback.games[0].live.stale, false);
});

test('older Kalshi feed responses cannot regress a fresher retained quote', () => {
  const selected = applyKalshiQuotes(dataFixture(), kalshiFixture(), { now: NOW });
  const older = kalshiFixture(new Date(NOW - 30000).toISOString());
  older.markets[0].yes_bid_dollars = '0.5'; older.markets[0].yes_ask_dollars = '0.6';
  const next = applyKalshiQuotes(selected, older, { now: NOW + 10000 });
  assert.equal(next.games[0].homeWinProbability, selected.games[0].homeWinProbability);
  assert.equal(next.games[0].live.quoteAsOf, selected.games[0].live.quoteAsOf);
});

test('the browser feed reads the published Kalshi bridge and changes sources without losing ESPN finals', async () => {
  let current = dataFixture(), clock = NOW, market = kalshiFixture(), board = scoreboard();
  const urls = [];
  const feed = createLiveFeed({ getData: () => current, onUpdate(update) { current = update.data; }, now: () => clock,
    documentRef: null, fetchImpl: async url => { urls.push(url); return response(url.includes('kalshi.json') ? market
      : url.includes('/summary?') ? summary() : board); } });
  await feed.refresh();
  assert.equal(current.games[0].probabilitySource, 'kalshi-live');
  assert.ok(urls.some(url => url.startsWith('https://raw.githubusercontent.com/') && url.includes('?v=')));
  assert.equal(urls.some(url => url.includes('api.elections.kalshi.com')), false);
  clock += 121000; await feed.refresh();
  assert.equal(current.games[0].probabilitySource, 'espn-live');
  market = kalshiFixture(new Date(clock).toISOString());
  board.events[0].status.type = { state: 'post', completed: true, shortDetail: 'Final' };
  await feed.refresh(); feed.stop();
  assert.equal(current.games[0].status, 'final');
  assert.equal(current.games[0].homeScore, 14);
});

function futuresFixture(observedAt, quotes = null) {
  return { schemaVersion: 1, season: 2026, capturedAt: observedAt, warnings: [],
    quotes: quotes || [{ teamId: 'BUF', metric: 'champion', probability: .165,
      quoteAsOf: observedAt, marketUrl: 'https://kalshi.com/markets/kxsb',
      ticker: 'KXSB-27-BUF', eventTicker: 'KXSB-27', seriesTicker: 'KXSB',
      yesBid: .16, yesAsk: .17, spread: .01, lastPrice: .18,
      status: 'active', priceBasis: 'bid_ask_midpoint' }] };
}

test('saved scheduled odds have quiet status and recover on the automatic idle timer', async () => {
  let clock = NOW - 4 * 3600000;
  const oldTime = new Date(clock - 3600000).toISOString();
  let current = applyKalshiQuotes(dataFixture(), kalshiFixture(oldTime), { now: clock - 3600000 });
  current.futures = futuresFixture(oldTime);
  const originalProbability = current.games[0].homeWinProbability;
  let publication = null;
  const statuses = [], updates = [], timers = fakeTimers();
  const feed = createLiveFeed({ getData: () => current, now: () => clock, documentRef: null, windowRef: null,
    setTimeoutImpl: timers.set, clearTimeoutImpl: timers.clear,
    onStatus: status => statuses.push(status), onUpdate: update => { current = update.data; updates.push(update); },
    fetchImpl: async url => {
      if (url.includes('kalshi.json') && !publication) throw new Error('HTTP 429: provider diagnostic');
      return response(url.includes('kalshi.json') ? publication : { events: [] });
    } });
  feed.start(); await feed.refresh();
  assert.equal(current.games[0].homeWinProbability, originalProbability);
  assert.equal(current.games[0].live.quoteAsOf, oldTime);
  assert.equal(current.games[0].live.stale, true);
  assert.equal(current.futures.stale, true);
  assert.equal(statuses.at(-1).liveGames, 0);
  assert.equal(statuses.at(-1).message, 'Using saved odds · refreshing automatically.');
  assert.doesNotMatch(statuses.at(-1).message, /live|429|provider/);
  assert.match(statuses.at(-1).diagnostic, /429/);
  assert.equal(statuses.at(-1).nextPollAt, new Date(clock + IDLE_POLL_MS).toISOString());

  const [timerId, timer] = [...timers.pending.entries()][0];
  assert.equal(timer.delay, IDLE_POLL_MS);
  clock += timer.delay;
  const freshTime = new Date(clock).toISOString();
  publication = { ...kalshiFixture(freshTime), futures: futuresFixture(freshTime) };
  timers.pending.delete(timerId); timer.fn(); await feed.refresh();
  assert.equal(current.games[0].homeWinProbability, originalProbability);
  assert.equal(current.games[0].live.stale, false);
  assert.equal(current.futures.stale, false);
  assert.equal(current.futures.quotes[0].quoteAsOf, freshTime);
  assert.equal(updates.at(-1).modelChanged, false);
  assert.equal(updates.at(-1).futuresChanged, false);
  assert.equal(statuses.at(-1).state, 'idle');
  assert.match(statuses.at(-1).message, /up to date/);
  assert.equal(statuses.at(-1).diagnostic, null);
  assert.deepEqual([...timers.pending.values()].map(item => item.delay), [IDLE_POLL_MS]);
  feed.stop();
});

test('futures-only staleness is visible without claiming unavailable Kalshi odds are fresh', async () => {
  const oldTime = new Date(NOW - 3600000).toISOString();
  let current = { ...dataFixture(), games: [], futures: futuresFixture(oldTime) };
  let publication = null;
  const statuses = [];
  const feed = createLiveFeed({ getData: () => current, now: () => NOW, documentRef: null, windowRef: null,
    onUpdate: update => { current = update.data; }, onStatus: status => statuses.push(status),
    fetchImpl: async url => response(url.includes('kalshi.json') ? publication : { events: [] }) });
  await feed.refresh();
  assert.equal(statuses.at(-1).state, 'stale');
  assert.equal(statuses.at(-1).message, 'Using saved odds · refreshing automatically.');
  publication = { ...kalshiFixture(new Date(NOW).toISOString()), markets: [],
    futures: futuresFixture(new Date(NOW).toISOString(), []) };
  await feed.refresh();
  assert.equal(current.futures.quotes.length, 0);
  assert.equal(statuses.at(-1).state, 'idle');
  assert.doesNotMatch(statuses.at(-1).message, /up to date|fresh odds available/i);
  feed.stop();
});

test('a live game without a live probability is not reported as fully connected', async () => {
  let current = dataFixture(); const statuses = [];
  const missingProbability = summary(); missingProbability.winprobability = [];
  const feed = createLiveFeed({ getData: () => current, now: () => NOW, documentRef: null, windowRef: null,
    kalshiUrl: null, onUpdate: update => { current = update.data; }, onStatus: status => statuses.push(status),
    fetchImpl: async url => response(url.includes('/summary?') ? missingProbability : scoreboard()) });
  await feed.refresh();
  assert.equal(current.games[0].status, 'in_progress');
  assert.equal(statuses.at(-1).state, 'stale');
  assert.equal(statuses.at(-1).message, 'Live odds delayed · refreshing automatically.');
  feed.stop();
});

test('network reconnection refreshes once, queues one followup in flight, and respects hidden or stopped pages', async () => {
  const current = { ...dataFixture(), games: [] };
  const doc = fakeDocument(), win = fakeWindow(), timers = fakeTimers();
  let requests = 0, block = false; const deferred = [];
  const feed = createLiveFeed({ getData: () => current, now: () => NOW, documentRef: doc, windowRef: win,
    kalshiUrl: null, setTimeoutImpl: timers.set, clearTimeoutImpl: timers.clear,
    fetchImpl: async () => {
      requests++;
      if (block) await new Promise(resolve => deferred.push(resolve));
      return response({ events: [] });
    } });
  feed.start(); feed.start(); await feed.refresh();
  assert.equal(requests, 3); assert.equal(win.count('online'), 1);
  win.emit('online'); await feed.refresh();
  assert.equal(requests, 6);
  doc.change(true); win.emit('online');
  assert.equal(requests, 6); assert.equal(timers.pending.size, 0);
  doc.change(false); await feed.refresh();
  assert.equal(requests, 9);
  block = true;
  const pending = feed.refresh();
  win.emit('online'); win.emit('online');
  assert.equal(requests, 12);
  block = false; deferred.forEach(resolve => resolve());
  await pending; await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 15);
  assert.deepEqual([...timers.pending.values()].map(item => item.delay), [IDLE_POLL_MS]);
  feed.stop();
  assert.equal(win.count('online'), 0); assert.equal(doc.listenerCount, 0);
  win.emit('online'); assert.equal(requests, 15);
});

test('unexpected refresh errors keep diagnostics separate and advertise the scheduled retry', async () => {
  const timers = fakeTimers(), statuses = [];
  const feed = createLiveFeed({ getData: dataFixture, now: () => NOW, documentRef: null, windowRef: null,
    kalshiUrl: null, setTimeoutImpl: timers.set, clearTimeoutImpl: timers.clear,
    onStatus: status => statuses.push(status), onUpdate: () => { throw new Error('Internal application stack detail'); },
    fetchImpl: async url => response(url.includes('/summary?') ? summary() : scoreboard()) });
  feed.start(); await feed.refresh();
  assert.equal(statuses.at(-1).state, 'offline');
  assert.doesNotMatch(statuses.at(-1).message, /Internal|stack/);
  assert.equal(statuses.at(-1).diagnostic, 'Internal application stack detail');
  assert.equal(statuses.at(-1).nextPollAt, new Date(NOW + LIVE_POLL_MS).toISOString());
  assert.deepEqual([...timers.pending.values()].map(item => item.delay), [LIVE_POLL_MS]);
  feed.stop();
});

test('pregame average follows fresh Kalshi changes, then gives way to live estimates and confirmed results', async () => {
  let now = Date.parse(kickoff) - 600000, data = dataFixture(), events = { events: [] }, market;
  const feed = createLiveFeed({ getData: () => data, onUpdate: update => { data = update.data; },
    documentRef: null, now: () => now, fetchImpl: async url =>
      response(url.includes('kalshi.json') ? market : url.includes('summary') ? summary() : events) });
  try {
    const observedAt = new Date(now).toISOString();
    const gameBooks = { observedAt, quotes: [{ gameId: data.games[0].id, home: 'NE', away: 'BUF',
      kickoff, observedAt, homeMoneyline: -110, awayMoneyline: -110, book: 'FanDuel', provider: 'VegasInsider' }] };
    market = { ...kalshiFixture(observedAt), gameBooks };
    await feed.refresh();
    const avg = p => ((p - .005 / 2) / .995 + .5) / 2;
    assert.ok(Math.abs(data.games[0].homeWinProbability - avg(.205)) < 1e-12);
    now += 10000;
    market = kalshiFixture(new Date(now).toISOString());
    Object.assign(market.markets[0], { yes_bid_dollars: '0.3000', yes_ask_dollars: '0.3100' });
    Object.assign(market.markets[1], { yes_bid_dollars: '0.6900', yes_ask_dollars: '0.7000' });
    await feed.refresh();
    assert.ok(Math.abs(data.games[0].homeWinProbability - avg(.305)) < 1e-12);
    now = NOW;
    events = scoreboard();
    market = { ...kalshiFixture(), gameBooks };
    await feed.refresh();
    assert.equal(data.games[0].gameConsensus, undefined);
    assert.equal(data.games[0].probabilitySource, 'kalshi-live');
    assert.ok(Math.abs(data.games[0].homeWinProbability - (.205 - .01) / .98) < 1e-12);
    events.events[0].status.type = { completed: true, state: 'post' };
    await feed.refresh();
    assert.equal(data.games[0].status, 'final');
    assert.equal(data.games[0].homeScore, 14);
  } finally { feed.stop(); }
});
