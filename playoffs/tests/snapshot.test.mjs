import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createSimulator } from '../engine.mjs';

const data = JSON.parse(readFileSync(new URL('../data/latest.json', import.meta.url), 'utf8'));
const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-8, `${message}: ${actual} != ${expected}`);

test('published snapshot has one complete regular-season schedule and valid model inputs', () => {
  assert.equal(data.schemaVersion, 1);
  assert.equal(data.teams.length, 32);
  assert.equal(new Set(data.teams.map(t => t.id)).size, 32);
  assert.equal(data.games.length, 272);
  assert.equal(new Set(data.games.map(g => g.id)).size, 272);
  assert.ok(Number.isFinite(Date.parse(data.generatedAt)));
  assert.ok(Number.isFinite(data.model.homeFieldPoints));
  assert.ok(data.model.spreadSigma > 0);
  const ids = new Set(data.teams.map(t => t.id));
  for (const team of data.teams) {
    assert.ok(Number.isFinite(team.rating), `${team.id} must have a rating`);
    const schedule = data.games.filter(g => g.home === team.id || g.away === team.id);
    assert.equal(schedule.length, 17, `${team.id}: a missing game changes playoff probabilities`);
    assert.equal(new Set(schedule.map(g => g.week)).size, 17, `${team.id}: duplicate game in a week`);
  }
  for (const game of data.games) {
    assert.ok(ids.has(game.home) && ids.has(game.away) && game.home !== game.away);
    assert.ok(game.week >= 1 && game.week <= 18);
    assert.ok(Number.isFinite(Date.parse(game.kickoff)));
    if (game.status === 'final') {
      assert.ok(Number.isInteger(game.homeScore) && game.homeScore >= 0);
      assert.ok(Number.isInteger(game.awayScore) && game.awayScore >= 0);
    } else {
      assert.ok(game.homeWinProbability >= 0 && game.homeWinProbability <= 1, game.id);
      assert.ok(game.tieProbability >= 0 && game.tieProbability < 1, game.id);
      assert.ok(game.probabilitySource, `${game.id}: missing source attribution`);
    }
  }
});

test('actual data produces exactly seven qualifiers and one champion per simulation', () => {
  const result = createSimulator(data, { seed: 42, focusTeam: 'BUF' }).run(300);
  assert.equal(result.iterations, 300);
  assert.equal(result.teams.length, 32);
  for (const conference of ['AFC', 'NFC']) {
    const members = new Set(data.teams.filter(t => t.conference === conference).map(t => t.id));
    const rows = result.teams.filter(t => members.has(t.id));
    near(rows.reduce((s, t) => s + t.playoff, 0), 7, `${conference} playoff field`);
    near(rows.reduce((s, t) => s + t.division, 0), 4, `${conference} division winners`);
    near(rows.reduce((s, t) => s + t.bye, 0), 1, `${conference} bye`);
    near(rows.reduce((s, t) => s + t.conference, 0), 1, `${conference} conference champion`);
    for (let seed = 0; seed < 7; seed++) {
      near(rows.reduce((s, t) => s + t.seeds[seed], 0), 1, `${conference} seed ${seed + 1}`);
    }
  }
  near(result.teams.reduce((s, t) => s + t.champion, 0), 1, 'Super Bowl champion');
  for (const row of result.teams) {
    near(row.seeds.reduce((s, p) => s + p, 0), row.playoff, `${row.id} playoff vs seed distribution`);
    assert.ok(row.bye <= row.division && row.division <= row.playoff);
    assert.ok(row.champion <= row.conference && row.conference <= row.playoff);
  }
  assert.ok(result.deepTiebreakRate >= 0 && result.deepTiebreakRate <= 1);
});

test('a real team win-out scenario preserves final results and honors every future pick', () => {
  const team = 'BUF';
  const games = data.games.filter(g => g.home === team || g.away === team);
  const remaining = games.filter(g => g.status !== 'final');
  const finalWins = games.filter(g => g.status === 'final' && (g.home === team ? g.homeScore > g.awayScore : g.awayScore > g.homeScore)).length;
  const picks = Object.fromEntries(remaining.map(g => [g.id, team]));
  const result = createSimulator(data, { picks, seed: 74, focusTeam: team }).run(100);
  const row = result.teams.find(t => t.id === team);
  assert.equal(row.wins, finalWins);
  near(row.expectedWins, finalWins + remaining.length, 'picked wins must be certain');
  const original = JSON.parse(readFileSync(new URL('../data/latest.json', import.meta.url), 'utf8'));
  assert.deepEqual(data, original, 'simulating must not mutate the published snapshot');
});
