import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBracket } from '../bracket.mjs';
import { normalCDF } from '../simulation-inputs.mjs';

const fields = {
  AFC: ['BUF', 'DEN', 'BAL', 'HOU', 'KC', 'PIT', 'NE'],
  NFC: ['SF', 'CHI', 'PHI', 'CAR', 'GB', 'DET', 'SEA'],
};
function fixture(model = {}) {
  const teams = Object.entries(fields).flatMap(([conference, ids]) => ids.map((id, i) =>
    ({ id, conference, division: ['East', 'West', 'North', 'South'][i % 4], rating: 0 })));
  return { teams, games: [], model: { homeFieldPoints: 0, spreadSigma: 10, ...model } };
}
const close = (actual, expected, tolerance = 1e-12) =>
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} vs. ${expected}`);
const slot = (bracket, id) => bracket.games.find(g => g.slot === id);
const division = { 'WC-DEN-NE': 'NE', 'WC-BAL-PIT': 'PIT', 'WC-HOU-KC': 'HOU' };
const afc = { ...division, 'DIV-BUF-NE': 'NE', 'DIV-HOU-PIT': 'PIT', 'CONF-PIT-NE': 'PIT' };
const nfc = { 'WC-CHI-SEA': 'CHI', 'WC-PHI-DET': 'PHI', 'WC-CAR-GB': 'CAR',
  'DIV-SF-CAR': 'SF', 'DIV-CHI-PHI': 'CHI', 'CONF-SF-CHI': 'SF' };
const complete = { ...afc, ...nfc, 'SB-PIT-SF': 'SF' };

function checkTotals(bracket) {
  for (const ids of Object.values(fields)) {
    for (const [metric, total] of Object.entries({ WC: 6, DIV: 4, CONF: 2, SB: 1 })) {
      close(ids.reduce((sum, id) => sum + bracket.chances[id][metric], 0), total);
    }
  }
  close(Object.values(bracket.chances).reduce((sum, row) => sum + row.champion, 0), 1);
  for (const row of Object.values(bracket.chances)) {
    assert.ok(1 >= row.DIV && row.DIV >= row.CONF && row.CONF >= row.SB && row.SB >= row.champion && row.champion >= 0);
  }
}

test('a fixed field has two byes, six Wild Cards and exactly one champion across 13 game slots', () => {
  const bracket = buildBracket(fixture(), fields);
  assert.equal(bracket.games.length, 13);
  assert.equal(new Set(bracket.games.map(g => g.slot)).size, 13);
  assert.deepEqual(bracket.games.filter(g => g.id).map(g => [g.homeSeed, g.awaySeed]),
    [[2, 7], [3, 6], [4, 5], [2, 7], [3, 6], [4, 5]]);
  assert.equal(bracket.champion, null);
  assert.deepEqual(bracket.picks, {});
  checkTotals(bracket);
  for (const [conference, ids] of Object.entries(fields)) {
    const first = slot(bracket, conference + '-DIV-0');
    assert.equal(first.home, ids[0]);
    assert.equal(first.away, null);
    assert.equal(first.id, null);
    assert.equal(first.homeWinProbability, null);
    assert.equal(bracket.chances[ids[0]].WC, 0);
    assert.equal(bracket.chances[ids[0]].DIV, 1);
    close(bracket.chances[ids[0]].champion, 1 / 8, 1e-8);
    for (const id of ids.slice(1)) close(bracket.chances[id].champion, 1 / 16, 1e-8);
  }
});

test('a matchup is selectable as soon as certain and home field follows the remaining seeds', () => {
  const data = fixture();
  const upset = buildBracket(data, fields, { 'WC-DEN-NE': 'NE', 'DIV-BUF-NE': 'NE' });
  assert.equal(slot(upset, 'AFC-DIV-0').id, 'DIV-BUF-NE');
  assert.equal(slot(upset, 'AFC-DIV-1').id, null);
  assert.equal(slot(upset, 'AFC-CONF-0').away, 'NE');
  assert.equal(upset.chances.NE.CONF, 1);
  assert.equal(upset.chances.BUF.CONF, 0);
  assert.equal(upset.chances.DEN.DIV, 0);
  const second = buildBracket(data, fields, { ...division, 'DIV-HOU-PIT': 'PIT' });
  assert.equal(slot(second, 'AFC-DIV-1').id, 'DIV-HOU-PIT');
  const pending = slot(second, 'AFC-CONF-0');
  assert.equal(pending.venuePending, true);
  assert.equal(pending.home, 'PIT');
  assert.equal(pending.id, null);
  const finalists = buildBracket(data, fields, afc);
  assert.equal(slot(finalists, 'AFC-CONF-0').id, 'CONF-PIT-NE');
  assert.equal(slot(finalists, 'SB').home, 'PIT');
  assert.equal(slot(finalists, 'SB').away, null);
  assert.equal(finalists.chances.PIT.SB, 1);
  checkTotals(finalists);
});

test('changing a winner or seed removes invalid dependent picks and retains unrelated matches', () => {
  const data = fixture(), bracket = buildBracket(data, fields, complete);
  checkTotals(bracket);
  assert.deepEqual(bracket.picks, complete);
  assert.equal(bracket.champion, 'SF');
  assert.equal(bracket.chances.SF.champion, 1);
  const changed = buildBracket(data, fields, { ...complete, 'WC-DEN-NE': 'DEN' });
  assert.equal(slot(changed, 'AFC-DIV-0').id, 'DIV-BUF-PIT');
  assert.equal(slot(changed, 'AFC-DIV-1').id, 'DIV-DEN-HOU');
  assert.deepEqual(changed.picks, { ...nfc, ...division, 'WC-DEN-NE': 'DEN' });
  assert.equal(changed.champion, null);
  assert.equal(slot(changed, 'SB').away, 'SF');
  const swapped = { ...fields, AFC: ['BUF', 'BAL', 'DEN', ...fields.AFC.slice(3)] };
  const next = buildBracket(data, swapped, { ...complete, 'WC-BAL-NE': 'BUF', 'fake': 'KC' });
  assert.deepEqual(next.picks, { ...nfc, 'WC-HOU-KC': 'HOU' });
  assert.equal(slot(next, 'AFC-DIV-0').winner, null);
  assert.equal(next.champion, null);
  checkTotals(changed);
  checkTotals(next);
});

test('prices use fitted playoff strengths, higher-seed home field, and a neutral Super Bowl', () => {
  const data = fixture({ homeFieldPoints: 2, titleCalibration: {
    status: 'accepted', offsets: { PIT: 2, NE: -1, SF: -2 },
  } });
  data.teams.find(team => team.id === 'PIT').rating = 1;
  const bracket = buildBracket(data, fields, { ...afc, ...nfc });
  const championship = slot(bracket, 'AFC-CONF-0');
  assert.equal(championship.source, 'model');
  assert.equal(championship.homeWinProbability, normalCDF(.6));
  const sb = slot(bracket, 'SB');
  assert.equal(sb.id, 'SB-PIT-SF');
  assert.equal(sb.homeWinProbability, normalCDF(.5));
  assert.equal(bracket.chances.PIT.champion, sb.homeWinProbability);
  close(bracket.chances.SF.champion, 1 - sb.homeWinProbability);
  const other = fixture({ titleCalibration: { status: 'accepted', focusTeam: 'NE', pointOffset: 1 } });
  assert.equal(slot(buildBracket(other, fields), 'AFC-WC-0').homeWinProbability, normalCDF(-.1));
  checkTotals(bracket);
});

test('posted probabilities and forced-upset branches reproduce the open bracket exactly', () => {
  const data = fixture({ homeFieldPoints: 3 });
  const scheduled = { home: 'DEN', away: 'NE', round: 'WC', status: 'scheduled',
    homeWinProbability: .62, probabilitySource: 'DraftKings', kickoff: '2027-01-16T17:00:00Z' };
  const run = picks => buildBracket(data, fields, picks, [scheduled]);
  const open = run({}), home = run({ 'WC-DEN-NE': 'DEN' }), away = run({ 'WC-DEN-NE': 'NE' });
  assert.equal(open.chances.DEN.DIV, .62);
  assert.equal(open.games[0].source, 'market');
  assert.equal(open.games[0].probabilitySource, 'DraftKings');
  assert.equal(open.games[0].kickoff, scheduled.kickoff);
  assert.equal(away.games[0].homeWinProbability, .62);
  for (const [team, stages] of Object.entries(open.chances)) {
    for (const [stage, p] of Object.entries(stages)) {
      close(p, .62 * home.chances[team][stage] + .38 * away.chances[team][stage]);
    }
  }
  checkTotals(open);
  checkTotals(home);
  checkTotals(away);
});

test('confirmed scores supersede picks, and live or tied games stay playable', () => {
  const data = fixture();
  const final = { home: 'DEN', away: 'NE', round: 'WC', status: 'final', homeScore: 17, awayScore: 21 };
  const picks = { 'WC-DEN-NE': 'DEN', 'WC-BAL-PIT': 'PIT' };
  const locked = buildBracket(data, fields, picks, [final]);
  assert.equal(locked.games[0].winner, 'NE');
  assert.equal(locked.games[0].source, 'final');
  assert.equal(locked.games[0].locked, true);
  assert.deepEqual(locked.picks, { 'WC-BAL-PIT': 'PIT' });
  assert.equal(locked.chances.NE.DIV, 1);
  for (const invalid of [{ ...final, homeScore: 21 }, { ...final, awayScore: null },
    { ...final, round: 'DIV' }, { ...final, status: 'in_progress', homeWinProbability: .99 }]) {
    const game = buildBracket(data, fields, picks, [invalid]).games[0];
    assert.equal(game.locked, false);
    assert.equal(game.winner, 'DEN');
    assert.equal(game.source, 'model');
    if (invalid.status === 'in_progress') assert.equal(game.awayScore, 21);
  }
});

test('an NFC-designated Super Bowl host has its price and scores correctly oriented', () => {
  const data = fixture();
  const sb = { home: 'SF', away: 'PIT', round: 'SB', status: 'scheduled', homeWinProbability: .28 };
  const preview = buildBracket(data, fields, { ...afc, ...nfc }, [sb]);
  close(preview.chances.PIT.champion, .72);
  const finished = buildBracket(data, fields, complete, [{ ...sb, status: 'final', homeScore: 13, awayScore: 20 }]);
  const game = slot(finished, 'SB');
  assert.equal(game.locked, true);
  assert.equal(game.home, 'PIT');
  assert.equal(game.homeScore, 20);
  assert.equal(game.awayScore, 13);
  assert.equal(finished.champion, 'PIT');
  assert.equal(finished.chances.PIT.champion, 1);
  assert.equal(finished.chances.SF.champion, 0);
  assert.equal(finished.picks[game.id], undefined);
});

test('missing, duplicate, or wrong-conference seeds cannot create a bracket', () => {
  const data = fixture();
  for (const AFC of [fields.AFC.slice(0, 6), [...fields.AFC.slice(0, 6), 'DEN'], fields.NFC]) {
    assert.throws(() => buildBracket(data, { ...fields, AFC }), /seed/);
  }
});
