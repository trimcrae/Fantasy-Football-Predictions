import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutPieTree } from '../pie-tree-layout.mjs';

function completeTree(games, depthLimit = games.length) {
  const nodes = [{ id: 'root', depth: 0, nextGame: games[0] || null }];
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index];
    if (!node.nextGame || node.depth >= depthLimit) continue;
    const prefix = node.id === 'root' ? '' : node.id;
    for (const outcome of ['W', 'L']) nodes.push({ id: prefix + outcome, depth: node.depth + 1,
      nextGame: games[node.depth + 1] || null });
  }
  return nodes;
}
const games = Array.from({ length: 6 }, (_, index) => ({ id: `game-${index + 1}`, week: 13 + index }));
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test('all six-game pies and64 final combinations fit exact320px and390px widths', () => {
  for (const width of [320, 390]) {
    const input = completeTree(games), layout = layoutPieTree(input, { width });
    assert.equal(layout.width, width);
    assert.equal(layout.nodes.length, 127);
    assert.equal(layout.edges.length, 126);
    assert.equal(layout.nodes.filter(node => !node.terminal).length, 63);
    assert.equal(layout.leaves.length, 64);
    assert.deepEqual(layout.rows.map(row => row.count), [1, 2, 4, 8, 16, 32, 64]);
    assert.equal(layout.byId.get('root').game, games[0]);
    assert.equal(layout.byId.get('WWWWW').game, games[5]);
    close(layout.byId.get('root').x, width / 2);
    for (const node of layout.nodes) {
      assert.ok(node.x - node.radius >= layout.padding);
      assert.ok(node.x + node.radius <= width - layout.padding);
      assert.ok(node.y - node.radius >= 0);
      assert.ok(node.y + node.radius < layout.height);
      assert.equal(node.node.x, undefined, 'layout does not mutate model nodes');
    }
    assert.ok(layout.nodes.filter(node => !node.terminal).every(node => node.radius > 0 && node.radius <= 14));
    assert.ok(layout.leaves.every(node => node.radius === 0 && node.game === null));
  }
});

test('a reserved label gutter still keeps every pie and endpoint inside the drawing width', () => {
  for (const phoneWidth of [320, 390]) {
    const drawingWidth = phoneWidth - 58;
    const layout = layoutPieTree(completeTree(games), { width: drawingWidth });
    assert.equal(layout.width + 58, phoneWidth);
    assert.equal(layout.leaves.length, 64);
    assert.ok(layout.nodes.every(node => node.x - node.radius >= 0 && node.x + node.radius <= drawingWidth));
    assert.ok(layout.rows[5].nodes.every(node => node.radius > 0), 'last game row remains visible without width overflow');
  }
});

test('balanced parents split into orderedW/L children with clear vertical separation', () => {
  const layout = layoutPieTree(completeTree(games));
  for (const parent of layout.nodes.filter(node => !node.terminal)) {
    const prefix = parent.id === 'root' ? '' : parent.id;
    const win = layout.byId.get(prefix + 'W'), loss = layout.byId.get(prefix + 'L');
    close((win.x + loss.x) / 2, parent.x);
    assert.ok(win.x < loss.x);
    assert.ok(win.x + win.radius < loss.x - loss.radius);
    assert.ok(parent.y < win.y && parent.y < loss.y);
  }
  for (const edge of layout.edges) {
    assert.ok(edge.y1 < edge.y2);
    assert.equal(edge.outcome, edge.childId.at(-1));
    assert.equal(edge.x1, layout.byId.get(edge.parentId).x);
    assert.equal(edge.x2, layout.byId.get(edge.childId).x);
  }
});

test('pie radii shrink only for dense rows and terminal anchors use their own final gap', () => {
  const layout = layoutPieTree(completeTree(games), { width: 320, rowGap: 48, leafGap: 25 });
  assert.equal(layout.byId.get('root').radius, 14);
  assert.equal(layout.byId.get('WW').radius, 14);
  close(layout.byId.get('WWWWW').radius, layout.innerWidth / 64 - 1);
  close(layout.byId.get('WWWWWW').y - layout.byId.get('WWWWW').y, 25);
  assert.equal(layout.rows[5].game, games[5]);
  assert.equal(layout.rows[6].terminal, true);
});

test('terminal outcomes are ranked left-to-right even when incoming nodes are shuffled', () => {
  const layout = layoutPieTree(completeTree(games).reverse());
  assert.equal(layout.leaves[0].id, 'WWWWWW');
  assert.equal(layout.leaves.at(-1).id, 'LLLLLL');
  assert.deepEqual(layout.leaves.map(node => node.rank), Array.from({ length: 64 }, (_, index) => index));
  assert.ok(layout.leaves.every((node, index) => !index || node.x > layout.leaves[index - 1].x));
  assert.equal(layout.nodes[0].id, 'root');
});

test('an8-of17-game preview does not mislabel truncated nodes as final outcomes', () => {
  const longSchedule = Array.from({ length: 17 }, (_, index) => ({ id: `g${index}` }));
  const layout = layoutPieTree(completeTree(longSchedule, 8), { width: 320 });
  assert.equal(layout.nodes.length, 511);
  assert.equal(layout.maxDepth, 8);
  assert.equal(layout.leaves.length, 0);
  assert.equal(layout.boundaryNodes.length, 256);
  assert.ok(layout.boundaryNodes.every(node => !node.terminal && node.game === longSchedule[8]));
});

test('all-final schedules have one outcome endpoint and invalid geometry is rejected', () => {
  const layout = layoutPieTree(completeTree([]), { width: 320 });
  assert.equal(layout.nodes.length, 1);
  assert.equal(layout.leaves.length, 1);
  assert.equal(layout.edges.length, 0);
  assert.equal(layout.nodes[0].terminal, true);
  assert.equal(layout.nodes[0].radius, 0);
  assert.equal(layout.nodes[0].x, 160);
  assert.throws(() => layoutPieTree(completeTree(games), { width: 0 }), /positive/);
  assert.throws(() => layoutPieTree(completeTree(games), { width: 28, padding: 14 }), /exceed/);
  assert.throws(() => layoutPieTree([{ id: 'WT' }]), /W\/L/);
  assert.throws(() => layoutPieTree([{ id: 'root' }, { id: 'root' }]), /Duplicate/);
  assert.throws(() => layoutPieTree([{ id: 'WW', depth: 1 }]), /Depth/);
});
