import test from 'node:test';
import assert from 'node:assert/strict';
import { createTreeModel } from '../tree.mjs';
import { snapshotKey } from '../leverage.mjs';
import { projectPrecomputedPaths, terminalPathNodes, PATH_CACHE_SCHEMA_VERSION } from '../path-cache.mjs';

function fixture() {
  const ids = ['BUF','NE','MIA','KC','DEN'];
  const data = { season: 2026, generatedAt: '2026-12-05T12:00:00Z', model: { tieProbability: 0 },
    teams: ids.map((id, index) => ({ id, conference: 'AFC', division: index < 3 ? 'East' : 'West', rating: 0 })),
    games: [{ id: 'one', week: 13, home: 'BUF', away: 'NE', status: 'scheduled', homeWinProbability: .7 },
      { id: 'two', week: 14, home: 'MIA', away: 'BUF', status: 'scheduled', homeWinProbability: .4 },
      { id: 'external', week: 13, home: 'KC', away: 'DEN', status: 'scheduled', homeWinProbability: .5 }] };
  const samples = 20000;
  const row = id => ({ id, expectedWins: 1, playoff: .5, division: .5, bye: .5, conference: 0, champion: 0,
    seeds: [.5,0,0,0,0,0,0], jointCounts: [10000,0,0,10000,...Array(20).fill(0)] });
  const model = createTreeModel(data, { team: 'BUF', overview: true });
  const payload = { schemaVersion: PATH_CACHE_SCHEMA_VERSION, season: 2026, seed: 20261205,
    generatedAt: '2026-12-05T12:01:00Z', asOf: data.generatedAt, snapshotKey: snapshotKey(data),
    iterationsPerPath: samples, baseline: { iterations: samples, teams: ids.map(row) },
    teams: [{ teamId: 'BUF', gameIds: model.games.map(game => game.id),
      paths: terminalPathNodes(model).map(node => ({ nodeId: node.id, row: row('BUF'), deepTiebreakCount: 0 })) }] };
  return { data, payload, model };
}

test('a complete saved path map supplies all goals and is reused when only own picks change', () => {
  const { data, payload, model } = fixture();
  const result = projectPrecomputedPaths(data, payload, { team: 'BUF' });
  assert.equal(result.size, 4);
  for (const node of terminalPathNodes(model)) {
    const value = result.get(node.key);
    assert.equal(value.iterations, 20000);
    assert.equal(value.precomputed, true);
    for (const goal of ['playoff','division','bye']) assert.ok(Number.isFinite(value.estimates[goal].probability));
  }
  assert.equal(projectPrecomputedPaths(data, payload, { team: 'BUF', picks: { two: 'BUF' } }), result);
  assert.ok(['playoff','division','bye'].includes(result.preferredGoal));
});

test('external picks and changed results or game odds cannot silently reuse saved samples', () => {
  const { data, payload } = fixture();
  assert.equal(projectPrecomputedPaths(data, payload, { team: 'BUF', picks: { external: 'KC' } }), null);
  const changedPrice = { ...data, games: data.games.map(game => game.id === 'one' ? { ...game, homeWinProbability: .9 } : game) };
  assert.equal(projectPrecomputedPaths(changedPrice, payload, { team: 'BUF' }), null);
  const final = { ...data, games: data.games.map(game => game.id === 'one'
    ? { ...game, status: 'final', homeScore: 24, awayScore: 17 } : game) };
  assert.equal(projectPrecomputedPaths(final, payload, { team: 'BUF' }), null);
  const metadata = { ...data, generatedAt: '2026-12-05T12:05:00Z' };
  assert.ok(projectPrecomputedPaths(metadata, payload, { team: 'BUF' }));
});

test('partial, under-sampled, duplicate or inconsistent saved path sets are rejected', () => {
  const { data, payload } = fixture();
  for (const mutate of [
    value => value.teams[0].paths.pop(),
    value => { value.iterationsPerPath = 1000; },
    value => { value.teams[0].paths[1].nodeId = value.teams[0].paths[0].nodeId; },
    value => { value.teams[0].paths[0].row.jointCounts[0]--; },
  ]) {
    const damaged = structuredClone(payload); mutate(damaged);
    assert.equal(projectPrecomputedPaths(data, damaged, { team: 'BUF' }), null);
  }
});
