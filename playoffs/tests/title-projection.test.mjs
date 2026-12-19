import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator } from '../engine.mjs';
import { projectResult } from '../anchors.mjs';
import { createLeverageJob } from '../leverage.mjs';

function fixture() {
  const title = { teamId: 'BUF', metric: 'champion', status: 'active', seriesTicker: 'KXSB',
    ticker: 'KXSB-27-BUF', eventTicker: 'KXSB-27', quoteAsOf: '2026-12-19T13:00:00Z',
    probability: .155, yesBid: .15, yesAsk: .16, spread: .01, priceBasis: 'bid_ask_midpoint' };
  return {
    season: 2026,
    teams: ['BUF', 'DEN', 'CHI', 'GB'].map((id, i) => ({
      id, conference: i < 2 ? 'AFC' : 'NFC', division: 'East', rating: 0,
    })),
    games: [
      { id: 'today', week: 15, home: 'BUF', away: 'CHI', status: 'scheduled', homeWinProbability: .6 },
      { id: 'next', week: 16, home: 'DEN', away: 'BUF', status: 'scheduled', homeWinProbability: .4 },
    ],
    futures: { schemaVersion: 1, season: 2026, capturedAt: title.quoteAsOf,
      quotes: [title, { teamId: 'BUF', metric: 'bye', probability: .6, status: 'active' }] },
    model: { tieProbability: .05,
      firstSeedCalibration: { focusTeam: 'BUF', status: 'aligned', target: .6, pointOffset: 0 },
      titleCalibration: { focusTeam: 'BUF', status: 'accepted', target: title.probability, pointOffset: -1,
        validation: { passed: true } } },
  };
}

test('the title and first-seed anchors coexist without modifying picks or impact counts', () => {
  const data = fixture(), picks = { today: 'CHI' }, focusTeam = 'BUF';
  const raw = createSimulator(data, { picks, focusTeam }).run(1000);
  const projected = projectResult(data, raw, { picks, focusTeam });
  const row = projected.teams[0];
  assert.deepEqual(row.calibration.marketMetrics, ['bye', 'champion']);
  assert.deepEqual(row.jointCounts, raw.teams[0].jointCounts);
  assert.equal(row.champion, raw.teams[0].champion);
  assert.equal(row.estimates.champion.source, 'conditional-market-model');
  assert.equal(row.estimates.champion.anchor.ticker, 'KXSB-27-BUF');
  assert.equal(row.estimates.bye.anchor.metric, 'bye');
  assert.equal(row.estimates.conference.source, 'conditional-model');
  assert.equal(projected.teams[1].estimates.champion.source, 'conditional-model');
  for (const side of ['home', 'away', 'tie']) {
    const estimate = projected.impacts[0][side + 'Estimates'].champion;
    assert.equal(estimate.probability, raw.impacts[0][side + 'Champion']);
    assert.equal(estimate.samples, raw.impacts[0][side + 'Samples']);
    assert.equal(estimate.anchor.ticker, 'KXSB-27-BUF');
  }
});

test('both forced branches use the selected team’s title anchor while a changed quote invalidates it', () => {
  const data = fixture(), job = createLeverageJob(data, { gameId: 'today' });
  const rows = result => result.rows.find(row => row.teamId === 'BUF' && row.goal === 'champion');
  const result = job.run(500), title = rows(result);
  assert.equal(title.winEstimate.source, 'conditional-market-model');
  assert.equal(title.loseEstimate.source, 'conditional-market-model');
  assert.equal(title.ifWin, result.raw.homeResult.teams[0].champion);
  assert.equal(title.ifLose, result.raw.awayResult.teams[0].champion);
  const next = structuredClone(data.futures);
  Object.assign(next.quotes[0], { probability: .165, yesBid: .16, yesAsk: .17 });
  job.updateFutures(next);
  assert.equal(rows(job.run(0)).loseEstimate.source, 'conditional-model');
});
