import test from 'node:test';
import assert from 'node:assert/strict';
import { applyGameBooks, withoutGameBooks } from '../game-books.mjs';
import { createLiveFeed } from '../live.mjs';
import { calibrateSnapshot } from '../calibrate.mjs';

const observedAt = '2026-12-24T14:00:00Z';
const now = Date.parse(observedAt);
const kickoff = '2026-12-25T21:30:00Z';
const gameId = '2026_16_BUF_DEN';
const stamp = offset => new Date(now + offset * 1000).toISOString();
const approx = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, a + ' vs ' + b);

function fixture() {
  return { season: 2026, generatedAt: observedAt, teams: ['BUF', 'DEN'].map(id =>
    ({ id, shortName: id, conference: 'AFC', division: 'East', rating: 0 })),
    model: { tieProbability: .01, homeFieldPoints: 1.5, spreadSigma: 12 },
    games: [{ id: gameId, week: 16, home: 'DEN', away: 'BUF', kickoff, status: 'scheduled',
      probabilitySource: 'kalshi', homeWinProbability: .375, tieProbability: .01,
      probabilityDetail: 'Kalshi', probabilityAsOf: observedAt, live: { available: true, stale: false, source: 'kalshi',
        quoteAsOf: observedAt, kalshiQuote: { gameId, homeWinProbability: .375, quoteAsOf: observedAt } } }] };
}
function board() {
  const shared = { gameId, home: 'DEN', away: 'BUF', kickoff, provider: 'VegasInsider', observedAt };
  return { observedAt, quotes: [
    { ...shared, homeMoneyline: 151, awayMoneyline: -180, book: 'DraftKings' },
    { ...shared, homeMoneyline: 140, awayMoneyline: -168, book: 'FanDuel' },
  ] };
}
const dk = (100 / 251) / (100 / 251 + 180 / 280);
const fd = (100 / 240) / (100 / 240 + 168 / 268);

test('paired book probabilities enter the shared simulation once each, leaving ties and fallback intact', () => {
  const data = fixture(), copy = structuredClone(data);
  const result = applyGameBooks(data, board(), now);
  const game = result.games[0];
  approx(game.homeWinProbability, (dk + fd + .375) / 3);
  assert.equal(game.tieProbability, .01);
  assert.equal(game.probabilitySource, 'game-consensus');
  assert.deepEqual(game.gameConsensus.prices.map(p => p.book), ['Kalshi', 'DraftKings', 'FanDuel']);
  assert.deepEqual(data, copy);
  assert.deepEqual(withoutGameBooks(result).games, data.games);
  assert.deepEqual(applyGameBooks(result, board(), now), result);
  assert.deepEqual(applyGameBooks(result, null, now + 901000).games, data.games);
  const saved = calibrateSnapshot({ ...data, gameBooks: board() });
  assert.deepEqual(saved.games[0], game);
  assert.equal(saved.model.remainingSourceCounts['game-consensus'], 1);
});

test('missing, stale, malformed, ambiguous or different-event lines cannot move a forecast', () => {
  const data = fixture();
  for (const patch of [{ book: 'Other' }, { provider: 'Other' }, { homeMoneyline: 0 },
    { awayMoneyline: -90 }, { awayMoneyline: null }, { awayMoneyline: 160 }, { homeMoneyline: -190 },
    { observedAt: stamp(-901) }, { observedAt: stamp(60) }, { gameId: 'wrong' }, { home: 'NYJ' },
    { away: 'DEN' }, { kickoff: '2026-12-27T21:30:00Z' }, { kickoff: 'bad' }]) {
    const b = board();
    Object.assign(b.quotes[0], patch);
    approx(applyGameBooks(data, b, now).games[0].homeWinProbability, (.375 + fd) / 2);
  }
  const dup = board();
  dup.quotes.push({ ...dup.quotes[0], provider: 'SportsLine' });
  approx(applyGameBooks(data, dup, now).games[0].homeWinProbability, (.375 + fd) / 2);
  for (const bad of [null, {}, { quotes: 'oops', observedAt }, { ...board(), observedAt: stamp(60) },
    { ...board(), observedAt: stamp(-901) }, { observedAt, quotes: [null] }]) {
    assert.deepEqual(applyGameBooks(data, bad, now).games, data.games);
  }
});

test('overrides apply to other teams, exclude stale Kalshi, and stop at kickoff', () => {
  const data = fixture(), b = board();
  for (const row of [data.games[0], ...b.quotes]) Object.assign(row, { home: 'CHI', away: 'GB' });
  data.games[0].live.stale = true;
  const blended = applyGameBooks(data, b, now);
  approx(blended.games[0].homeWinProbability, (dk + fd) / 2);
  data.games[0].probabilitySource = 'moneyline';
  approx(applyGameBooks(data, b, now).games[0].homeWinProbability, (dk + fd) / 2);
  for (const patch of [{ status: 'in_progress' }, { status: 'final' }, { kickoffTbd: true }, { kickoff: observedAt }]) {
    const other = structuredClone(data);
    Object.assign(other.games[0], patch);
    assert.deepEqual(applyGameBooks(other, b, now).games, other.games);
  }
});

test('live refresh updates and withdraws book prices independently of Kalshi, without averaging twice', async () => {
  let data = fixture(), b = board();
  data.games[0].probabilitySource = 'moneyline';
  delete data.games[0].live;
  const live = createLiveFeed({ getData: () => data, documentRef: null, now: () => now,
    fetchImpl: async url => ({ ok: true, json: async () => url.includes('kalshi.json')
      ? { schemaVersion: 1, season: 2026, gameBooks: b } : { events: [] } }) });
  try {
    const first = await live.refresh();
    assert.equal(first.modelChanged, true);
    data = first.data;
    approx(data.games[0].homeWinProbability, (dk + fd) / 2);
    assert.equal((await live.refresh()).modelChanged, false);
    b = { observedAt: stamp(-1), quotes: [] };
    assert.equal((await live.refresh()).modelChanged, false);
    b = { observedAt: stamp(2), quotes: [] };
    const last = await live.refresh();
    assert.equal(last.modelChanged, true);
    assert.equal(last.data.games[0].homeWinProbability, .375);
    assert.equal(last.data.games[0].probabilitySource, 'moneyline');
  } finally { live.stop(); }
});
