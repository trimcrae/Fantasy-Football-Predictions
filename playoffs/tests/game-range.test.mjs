import test from 'node:test';
import assert from 'node:assert/strict';
import { gameRange } from '../game-range.mjs';
import { fitFirstSeedSnapshot } from '../first-seed-fit.mjs';
import { applyFirstSeedCalibration, applySeedShifts, firstSeedCalibrationKey, sourceFirstSeedSnapshot } from '../first-seed.mjs';

function fixture(home = [.54, .66], away = [.36, .43], tie = .01) {
  // The original Eastern game date is Sunday, despite the UTC Monday kickoff.
  const eventTicker = 'KXNFLGAME-27JAN03JACLAR', gameId = '2026_17_JAX_LA';
  const quoteAsOf = '2026-12-28T18:00:00Z';
  const book = ([bid, ask], team) => ({ bid, ask, midpoint: (bid + ask) / 2,
    spread: ask - bid, ticker: eventTicker + '-' + team });
  const homeBook = book(home, 'LAR'), awayBook = book(away, 'JAC');
  const marketHomeProbability = homeBook.midpoint / (homeBook.midpoint + awayBook.midpoint);
  const rawHome = marketHomeProbability - tie / 2, homeWinProbability = rawHome / (1 - tie);
  return { id: gameId, home: 'LA', away: 'JAX', kickoff: '2027-01-04T01:20:00Z',
    status: 'scheduled', probabilitySource: 'kalshi', tieProbability: tie, homeWinProbability,
    live: { source: 'kalshi', available: true, stale: false, singleContract: false, quoteAsOf,
      kalshiEventTicker: eventTicker, marketHomeProbability, homeWinProbability: rawHome,
      kalshiQuote: { eventTicker, gameId, homeBook, awayBook, quoteAsOf, singleContract: false,
        marketHomeProbability, rawHome, homeWinProbability, tieProbability: tie } } };
}

test('full-game range uses both contracts and the same half-tie payout conversion', () => {
  const game = fixture(), original = structuredClone(game);
  const { lower, upper } = gameRange(game);
  assert.ok(Math.abs(lower * .99 + .005 - .57) < 1e-12);
  assert.ok(Math.abs(upper * .99 + .005 - .64) < 1e-12);
  assert.ok(lower < game.homeWinProbability && game.homeWinProbability < upper);
  assert.deepEqual(game, original);
  assert.deepEqual(gameRange(fixture([.01, .96], [.01, .99], .1)), { lower: 0, upper: 1 });
});

test('narrow, incompatible or one-sided quotes cannot authorize movement', () => {
  for (const game of [
    fixture([.57, .59], [.39, .44]),
    fixture([.55, .60], [.39, .42]), // Only two cents overlap.
    fixture([.54, .8], [.42, .49]), // The normalized payout falls outside the overlap.
    fixture([.25, .31], [.4, .43]),
    fixture([0, .8], [.4, .9]),
    fixture([.15, .8], [.4, 1]),
  ]) assert.equal(gameRange(game), null);
});

test('missing, stale, mismatched, superseded and in-play prices stay fixed', () => {
  for (const change of [
    g => { g.status = 'in_progress'; },
    g => { g.status = 'final'; },
    g => { g.probabilitySource = 'moneyline'; },
    g => { g.kickoff = '2027-01-05T01:20:00Z'; },
    g => { g.homeWinProbability += .01; },
    g => { g.tieProbability = .05; },
    g => { g.live.stale = true; },
    g => { g.live.available = false; },
    g => { g.live.fetchedAt = '2026-12-28T18:16:00Z'; },
    g => { g.live.kalshiQuote.rawHome = .5; },
    g => { g.live.singleContract = true; },
    g => { g.live.kalshiQuote.homeBook = null; },
    g => { g.live.kalshiQuote.awayBook.midpoint += .01; },
    g => { g.live.kalshiQuote.awayBook.ticker += 'X'; },
    g => { g.live.kalshiQuote.gameId = 'other'; },
    g => { g.live.kalshiQuote.quoteAsOf = '2026-12-20T00:00:00Z'; },
    g => { g.live.kalshiQuote.marketHomeProbability = .52; },
    g => { g.live.kalshiQuote.homeWinProbability = .5; },
    g => { delete g.live; },
  ]) {
    const game = fixture();
    change(game);
    assert.equal(gameRange(game), null);
  }
});

test('the league fit can use a wide game price only within both contracts, and replay cannot compound it', () => {
  // The winner of this synthetic two-team race earns the bye. Both seed
  // contracts demand a larger move than the intersected game books allow.
  const game = fixture([.50, .70], [.35, .45]);
  const source = { season: 2026, model: {}, teams: [game.home, game.away].map(id =>
    ({ id, conference: 'AFC', division: 'East', rating: 0 })), games: [game],
    futures: { schemaVersion: 1, season: 2026, quotes: [game.home, game.away].map((teamId, i) => ({
      teamId, metric: 'bye', status: 'active', probability: i ? .1 : .9,
      yesBid: i ? .095 : .895, yesAsk: i ? .105 : .905 })) } };
  const { upper } = gameRange(game);
  const fitted = fitFirstSeedSnapshot(source), plan = fitted.model.firstSeedCalibration;
  assert.equal(plan.status, 'joint');
  assert.deepEqual(plan.changedGameIds, [game.id]);
  assert.equal(plan.byTeam[game.home].status, 'compromise');
  assert.ok(Math.abs(fitted.games[0].homeWinProbability - upper) < 1e-12);
  assert.deepEqual(fitted.games[0].live, game.live);
  assert.deepEqual(sourceFirstSeedSnapshot(fitted), source);
  assert.deepEqual(applyFirstSeedCalibration(fitted, plan), fitted);
  assert.deepEqual(fitFirstSeedSnapshot(fitted), fitted);
  for (const movement of [-1, 1]) assert.equal(applySeedShifts(source, { [game.id]: movement }), null);
  const stale = structuredClone(game);
  stale.live.stale = true;
  for (const fresh of [stale, fixture([.58, .62], [.38, .42]), fixture([.59, .61], [.39, .41])]) {
    const changed = { ...source, games: [fresh] };
    assert.equal(fresh.homeWinProbability, game.homeWinProbability);
    assert.notEqual(firstSeedCalibrationKey(changed), firstSeedCalibrationKey(source));
    assert.equal(applySeedShifts(changed, plan.shifts), null);
    assert.equal(applyFirstSeedCalibration(changed, plan), null);
  }
});

test('the consensus only moves the Kalshi share of a wide game price', async () => {
  const { applyGameBooks } = await import('../game-books.mjs');
  const game = fixture(), observedAt = game.live.quoteAsOf;
  game.probabilityAsOf = observedAt;
  const { lower, upper } = gameRange(game);
  const row = { gameId: game.id, home: game.home, away: game.away, kickoff: game.kickoff,
    provider: 'VegasInsider', observedAt, homeMoneyline: -110, awayMoneyline: -110 };
  const source = applyGameBooks({ games: [game], model: {} }, { observedAt,
    quotes: ['DraftKings', 'FanDuel'].map(book => ({ ...row, book })) }, Date.parse(observedAt));
  const adjusted = gameRange(source.games[0]);
  assert.deepEqual(adjusted, { lower: (lower + 1) / 3, upper: (upper + 1) / 3 });
  assert.equal(applySeedShifts(source, { [game.id]: 1 }), null);
  const result = applySeedShifts(source, { [game.id]: .001 });
  result.data.model = { firstSeedCalibration: { version: 5, gameAdjustments: result.gameAdjustments } };
  assert.deepEqual(sourceFirstSeedSnapshot(result.data), source);
});
