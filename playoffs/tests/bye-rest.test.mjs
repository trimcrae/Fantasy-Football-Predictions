import test from 'node:test';
import assert from 'node:assert/strict';
import { createByeRest } from '../bye-rest.mjs';
import { normalCDF, snapshotKey } from '../simulation-inputs.mjs';
import { createSimulator, week18Forecast, titleThresholds, createFirstSeedCounter } from '../engine.mjs';

// A complete schedule with Buffalo 11–2, Denver 10–3 through Week 14.
// Rotate opponents so Buffalo finishes against CHI, DEN, MIA, NYJ.
function fixture() {
  const names = { 0: 'BUF', 15: 'NYJ', 16: 'MIA', 17: 'DEN', 18: 'CHI' };
  const ring = Array.from({ length: 32 }, (_, i) => names[i] || 'T' + i);
  const teams = ['BUF', 'NYJ', 'DEN', 'MIA', ...ring.filter(id => id.startsWith('T')), 'CHI']
    .map((id, i) => ({ id, conference: i < 16 ? 'AFC' : 'NFC', division: 'D' + Math.floor(i / 4) }));
  const games = [];
  for (let week = 1; week <= 18; week++) {
    if (week === 7) continue;
    for (let i = 0; i < 16; i++) {
      const home = week === 18 ? teams[i * 2].id : ring[i];
      const away = week === 18 ? teams[i * 2 + 1].id : ring[31 - i];
      const game = { id: week + '-' + home, home, away, week, status: 'scheduled',
        probabilitySource: 'rating', homeWinProbability: .65, homeMargin: 11 };
      if (week < 15) {
        const result = home === 'BUF' ? (week <= 12 ? 1 : -1) : away === 'DEN' ? (week <= 11 ? -1 : 1) : 0;
        Object.assign(game, { status: 'final', homeScore: 21 + result, awayScore: 21 });
      }
      games.push(game);
    }
    ring.splice(1, 0, ring.pop());
  }
  return { season: 2026, teams, games, model: { spreadSigma: 12, byeRestPoints: 9.6 } };
}

function wins(data, team) {
  return Int8Array.from(data.games, g => g.home === team ? 1 : g.away === team ? -1 : 0);
}

test('the Week 18 proof uses prior scores, simulated wins and ties, and no Week 18 outcomes', () => {
  const data = fixture(), rest = createByeRest(data);
  const { index, home } = rest.games.get('18-BUF');
  const outcomes = wins(data, 'DEN');
  const flags = rest.clinched(outcomes);
  assert.equal(flags[home], 0);
  const win = week => { outcomes[data.games.findIndex(g => g.home === 'BUF' && g.week === week)] = 1; };
  win(15); win(16); win(17);
  assert.equal(rest.clinched(outcomes), flags);
  assert.equal(flags[home], 1, '14–2 Buffalo is two games clear of 12–4 Denver');
  outcomes[index] = -1;
  assert.equal(rest.clinched(outcomes)[home], 1);
  const bears = data.games.findIndex(g => g.id === '15-BUF');
  outcomes[bears] = -1;
  assert.equal(rest.clinched(outcomes)[home], 1, 'a tie at 13 wins goes to Buffalo on head-to-head');
  win(15);
  const denver = data.games.findIndex(g => g.id === '16-BUF');
  outcomes[denver] = 0;
  assert.equal(rest.clinched(outcomes)[home], 0, 'a tied meeting is no sweep');
  Object.assign(data.games.find(g => g.week === 18 && g.home === 'DEN'),
    { status: 'final', homeScore: 0, awayScore: 27 });
  assert.equal(createByeRest(data).clinched(outcomes)[home], 0, 'an earlier Week 18 final cannot establish a prior clinch');
  outcomes[denver] = -1;
  assert.equal(rest.clinched(outcomes)[home], 0);
});

test('a one-game lead cannot certify a bye against an unplayed opponent or a Week 18 rematch', () => {
  for (const rival of ['T1', 'NYJ']) {
    const data = fixture();
    if (rival === 'NYJ') {
      const opener = data.games[0], other = data.games.find(g => g.week === 1 && g.home === 'NYJ');
      [opener.away, other.home] = [other.home, opener.away];
    }
    let winsLeft = 10;
    for (const game of data.games) {
      if (game.status !== 'final' || game.home === 'BUF' || ![game.home, game.away].includes(rival)) continue;
      game.homeScore = (game.home === rival) === (winsLeft-- > 0) ? 27 : 13;
      game.awayScore = 20;
    }
    const rest = createByeRest(data), outcomes = wins(data, rival);
    for (const [i, game] of data.games.entries()) if (game.home === 'BUF') outcomes[i] = 1;
    assert.equal(rest.clinched(outcomes)[0], 0, rival);
  }
});

test('rest shifts the effective conditional win probability in spread units for either team', () => {
  const data = fixture(), game = data.games.find(g => g.id === '18-BUF');
  game.probabilitySource = 'market-calibrated-rating';
  game.homeWinProbability = normalCDF(.6);
  const before = structuredClone(data);
  const rest = createByeRest(data), entry = rest.games.get(game.id);
  assert.equal(rest.games.size, 16);
  assert.equal(data.games[entry.index], game);
  assert.equal(data.teams[entry.home].id, 'BUF');
  assert.equal(data.teams[entry.away].id, 'NYJ');
  assert.ok(Math.abs(entry.homeRest - normalCDF(-.2)) < 1e-10);
  assert.ok(Math.abs(entry.awayRest - normalCDF(1.4)) < 1e-10);
  assert.deepEqual(data, before);
});

test('only inferred Week 18 games in complete, opted-in modern schedules are eligible', () => {
  for (const patch of [{ probabilitySource: 'kalshi' }, { probabilitySource: 'moneyline' },
    { postedHomeMargin: 0 }, { homeMoneyline: 120 }, { awayMoneyline: -100 }, { status: 'in_progress' },
    { live: { available: true } }, { live: { pregame: { probabilitySource: 'spread' } } },
    { status: 'final', homeScore: 21, awayScore: 14 }]) {
    const data = fixture();
    Object.assign(data.games.find(g => g.id === '18-BUF'), patch);
    assert.equal(createByeRest(data).games.has('18-BUF'), false);
  }
  for (const change of [
    d => { d.season = 2020; },
    d => { delete d.model.byeRestPoints; },
    d => { d.model.byeRestPoints = 0; },
    d => { d.games.pop(); },
    d => { d.games[0].week = 2; },
    d => { d.games[0].homeScore = null; },
    d => { [d.teams[1].conference, d.teams[31].conference] = ['NFC', 'AFC']; },
    d => { for (const g of d.games) if (g.week === 18) g.probabilitySource = 'kalshi'; },
  ]) {
    const data = fixture();
    change(data);
    assert.equal(createByeRest(data), null);
  }
});

test('earlier picks reprice the open finale in the actual season draws, without moving a locked bye', () => {
  const data = fixture(), game = data.games.find(g => g.id === '18-BUF');
  const clinch = { '15-BUF': 'BUF', '16-BUF': 'BUF', '17-BUF': 'BUF' };
  const loss = { ...clinch, '15-BUF': 'CHI', '16-BUF': 'DEN' };
  const mixed = week18Forecast(data, game);
  const rested = week18Forecast(data, game, clinch);
  assert.equal(rested.homeClinch, 1);
  assert.equal(week18Forecast(data, game, loss).homeClinch, 0);
  assert.ok(rested.homeWinProbability < mixed.homeWinProbability);
  assert.ok(mixed.homeWinProbability < week18Forecast(data, game, { '15-BUF': 'CHI' }).homeWinProbability);
  const result = createSimulator(data, { picks: clinch }).run(1500);
  const impact = result.impacts.find(g => g.gameId === game.id);
  assert.equal(result.teams[0].bye, 1);
  assert.ok(Math.abs(impact.homeSamples / (impact.homeSamples + impact.awaySamples) - rested.homeRest) < .04);
  const forced = createSimulator(data, { picks: { ...clinch, [game.id]: 'NYJ' } }).run(100);
  assert.equal(forced.teams[0].expectedWins, 14);
  assert.equal(forced.teams[0].bye, 1);
  const quoted = structuredClone(data);
  quoted.games.find(g => g.id === game.id).probabilitySource = 'kalshi';
  assert.notEqual(snapshotKey(data), snapshotKey(quoted));
  assert.equal(week18Forecast(quoted, quoted.games.find(g => g.id === game.id), clinch), null);
});

test('seed and title fitting see the same Week 18 draws as the scenario simulator', () => {
  const data = fixture(), samples = 1200, options = { focusTeam: 'BUF', seed: 123, samples };
  const row = createSimulator(data, options).run(samples).teams[0];
  assert.equal(createFirstSeedCounter(data, options).run(samples), row.bye);
  assert.equal(titleThresholds(data, options).filter(x => x <= 0).length / samples, row.champion);
});
