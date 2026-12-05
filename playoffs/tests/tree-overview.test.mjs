import test from 'node:test';
import assert from 'node:assert/strict';
import { createTreeModel } from '../tree.mjs';
import { overviewNodes, selectedOutcomeSummary } from '../tree-ui.mjs';

function modelWithGames(count, picks = {}) {
  const data = { season: 2026, teams: [{ id: 'BUF', rating: 0 }, { id: 'MIA', rating: 0 }],
    model: { homeFieldPoints: 0, spreadSigma: 13, tieProbability: 0 },
    games: Array.from({ length: count }, (_, index) => ({ id: `g${index + 1}`, week: index + 1,
      home: 'BUF', away: 'MIA', status: 'scheduled', homeWinProbability: .6, tieProbability: 0 })) };
  return createTreeModel(data, { team: 'BUF', picks, overview: true });
}

test('six-game overview includes all127 prefixes and64 complete W/L paths immediately', () => {
  const model = modelWithGames(6, { g1: 'BUF', g6: 'MIA' }), nodes = overviewNodes(model);
  assert.equal(nodes.length, 127);
  assert.equal(new Set(nodes.map(node => node.id)).size, 127);
  assert.equal(nodes.filter(node => node.depth === 6).length, 64);
  assert.ok(nodes.some(node => node.id === 'WWWWWW'));
  assert.ok(nodes.some(node => node.id === 'LLLLLL'));
  assert.equal(nodes[0].picks.g1, undefined, 'own selections do not bias the common tree root');
  for (const node of nodes.filter(candidate => candidate.depth < 6)) {
    const prefix = node.id === 'root' ? '' : node.id;
    assert.ok(nodes.some(child => child.id === prefix + 'W'));
    assert.ok(nodes.some(child => child.id === prefix + 'L'));
  }
});

test('preseason drawing stays bounded while the model still exposes every remaining game', () => {
  const model = modelWithGames(17), nodes = overviewNodes(model);
  assert.equal(model.games.length, 17);
  assert.equal(nodes.length, 511);
  assert.equal(Math.max(...nodes.map(node => node.depth)), 8);
  const late = model.node(model.games.map(game => ({ gameId: game.id, winner: 'BUF' })));
  assert.equal(late.depth, 17);
});

test('a late-week selection leaves earlier weeks open and highlights every compatible branch', () => {
  const model = modelWithGames(6, { g6: 'BUF' }), summary = selectedOutcomeSummary(model), nodes = overviewNodes(model);
  assert.equal(summary.games.length, 1);
  assert.equal(summary.likelihood, .6);
  assert.equal(nodes.filter(node => node.depth === 6 && summary.compatible(node)).length, 32);
  assert.equal(nodes.filter(node => node.depth === 1 && summary.compatible(node)).length, 2);
  assert.equal(summary.applied(model.node()), false, 'applying Start must clear the late own-team pick');
  assert.equal(summary.applied(model.node([{ gameId: 'g1', winner: 'BUF' }])), false);
  const mixed = selectedOutcomeSummary(modelWithGames(6, { g2: 'BUF', g6: 'MIA' }));
  assert.equal(mixed.likelihood, .24, 'only the two explicitly selected outcomes contribute to likelihood');
});
