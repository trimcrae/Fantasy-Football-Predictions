import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchPostseason, postseasonGames, postseasonSeeds } from '../postseason.mjs';

const now = Date.parse('2026-02-10T01:00Z');
const order = {
  AFC: 'DEN NE JAX PIT HOU BUF LAC IND BAL MIA CIN KC CLE LV NYJ TEN'.split(' '),
  NFC: 'SEA CHI PHI CAR LAR SF GB MIN DET TB WAS NO DAL ATL ARI NYG'.split(' '),
};
const data = {
  season: 2025, games: [{ status: 'final' }],
  teams: Object.entries(order).flatMap(([conference, ids]) => ids.map((id, i) =>
    ({ conference, id: id === 'LAR' ? 'LA' : id, division: i % 4 }))),
};

function standings() {
  return { season: { year: 2025 }, children: Object.entries(order).map(([abbreviation, teams]) => ({
    abbreviation, standings: { season: 2025, seasonType: 2,
      entries: teams.map((team, i) => ({
        team: { abbreviation: team === 'WAS' ? 'WSH' : team },
        stats: [{ name: 'playoffSeed', value: i + 1 }, { name: 'wins', value: 13 },
          { name: 'losses', value: 4 }, { name: 'ties', value: 0 }],
      })).reverse() },
  })) };
}

function event(home, away, week = 1, state = 'post') {
  return { date: '2026-01-10T21:30Z', season: { year: 2025, type: 3 }, week: { number: week },
    status: { type: { state, completed: state === 'post' } },
    competitions: [{ competitors: [{ team: { abbreviation: home }, homeAway: 'home', score: '24' },
      { team: { abbreviation: away }, homeAway: 'away', score: '31' }] }] };
}

test('official playoff seeds use final conference standings, regardless of table order', () => {
  const seeds = postseasonSeeds(data, standings());
  assert.deepEqual(seeds.AFC, ['DEN', 'NE', 'JAX', 'PIT', 'HOU', 'BUF', 'LAC']);
  assert.deepEqual(seeds.NFC, ['SEA', 'CHI', 'PHI', 'CAR', 'LA', 'SF', 'GB']);
  for (const damage of [
    table => { table.season.year--; },
    table => { table.children.pop(); },
    table => { table.children[0].standings.seasonType = 3; },
    table => { table.children[0].standings.entries[0].stats[1].value--; },
    table => { table.children[0].standings.entries[0].stats[0].value = 1; },
    table => { table.children[0].standings.entries[0].team.abbreviation = 'SEA'; },
  ]) {
    const table = standings();
    damage(table);
    assert.equal(postseasonSeeds(data, table), null);
  }
});

test('calendar-year scoreboard keeps only the correct four rounds of the requested NFL season', () => {
  const regular = event('NE', 'BUF'), old = event('BUF', 'DEN');
  regular.season.type = 2; old.season.year--;
  const games = postseasonGames(data, { events: [
    regular, old, event('AFC', 'NFC', 4), event('TBD', 'TBD'), event('PHI', 'WSH', 4),
    event('BUF', 'SEA'), event('JAX', 'BUF'), event('CHI', 'LAR', 2),
    event('SEA', 'LAR', 3), event('NE', 'SEA', 5),
  ] }, now);
  assert.deepEqual(games.map(g => [g.round, g.home, g.away]), [
    ['WC', 'JAX', 'BUF'], ['DIV', 'CHI', 'LA'], ['CONF', 'SEA', 'LA'], ['SB', 'NE', 'SEA'],
  ]);
  assert.ok(games.every(g => g.status === 'final' && g.homeScore === 24 && g.awayScore === 31));
  assert.equal(postseasonGames(data, { events: [event('SEA', 'NE', 4)] }, now)[0].round, 'SB');
});

test('final requires an explicit completion flag, a past kickoff and two distinct scores', () => {
  const tied = event('NE', 'SEA', 5), missing = event('JAX', 'BUF'), future = event('CAR', 'LAR');
  tied.competitions[0].competitors[0].score = '31';
  missing.competitions[0].competitors[1].score = null;
  future.date = '2026-02-14T22:00Z';
  const active = event('PIT', 'HOU', 1, 'in');
  active.status.type.completed = 'true';
  const games = postseasonGames(data, { events: [tied, missing, future, active] }, now);
  assert.equal(games.length, 1);
  assert.equal(games[0].status, 'in_progress');
  assert.equal(games[0].homeScore, 24);
});

test('pregame lines require a complete matching two-sided book and remove the margin', () => {
  const game = event('NE', 'LAC', 1, 'pre');
  const offer = { provider: { name: 'Draft Kings' }, homeTeamOdds: { team: { abbreviation: 'NE' } },
    moneyline: { home: { close: { odds: '-150' } }, away: { close: { odds: '+125' } } } };
  game.competitions[0].odds = [offer, { ...offer, provider: { name: 'Other' } }];
  const read = () => postseasonGames(data, { events: [game] }, Date.parse('2026-01-08T00:00Z'))[0];
  const result = read();
  assert.equal(result.homeWinProbability, .6 / (.6 + 100 / 225));
  assert.equal(result.probabilitySource, 'DraftKings');
  assert.equal(result.homeScore, null);
  assert.equal(postseasonGames(data, { events: [game] }, now)[0].homeWinProbability, undefined);
  offer.homeTeamOdds.team.abbreviation = 'BUF';
  assert.equal(read().homeWinProbability, undefined);
  offer.homeTeamOdds.team.abbreviation = 'NE';
  delete offer.moneyline.away;
  assert.equal(read().homeWinProbability, undefined);
});

test('only the real regular-season finish triggers requests, and replay retains confirmed games', async () => {
  const calls = [];
  const fetchImpl = async url => {
    calls.push(url);
    return { ok: true, json: async () => url.includes('standings') ? standings() : { events: [event('JAX', 'BUF')] } };
  };
  const pending = await fetchPostseason({ ...data, games: [{ status: 'scheduled' }] }, { fetchImpl, now });
  assert.deepEqual(pending.games, []);
  assert.equal(calls.length, 0);
  const previous = await fetchPostseason(data, { fetchImpl, now });
  assert.ok(calls.some(url => url.includes('dates=2026&seasontype=3')));
  assert.ok(calls.some(url => url.includes('season=2025&seasontype=2')));
  assert.equal(previous.seeds.AFC[0], 'DEN');
  const next = await fetchPostseason(data, { previous, now, fetchImpl: async () => ({
    ok: true, json: async () => ({ events: [event('JAX', 'BUF', 1, 'in')] }),
  }) });
  assert.equal(next.games.length, 1);
  assert.equal(next.games[0].status, 'final');
  assert.deepEqual(next.seeds, previous.seeds);
});

test('scoreboard failure is reported, standings failure can still populate real scores', async () => {
  const fail = async () => ({ ok: false, status: 503 });
  await assert.rejects(fetchPostseason(data, { now, fetchImpl: fail }), /503/);
  const result = await fetchPostseason(data, { now, fetchImpl: async url => url.includes('standings') ? fail()
    : { ok: true, json: async () => ({ events: [event('JAX', 'BUF')] }) } });
  assert.equal(result.seeds, null);
  assert.equal(result.games[0].status, 'final');
});
