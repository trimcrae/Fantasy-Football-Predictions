import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutTree, binaryRank, initialCamera, clampCamera, zoomAroundPoint, panCamera,
  worldToScreen, screenToWorld, hitTest } from '../tree-layout.mjs';

function completeTree(depth) {
  const nodes = [{ id: 'root', depth: 0 }];
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index];
    if (node.depth >= depth) continue;
    const prefix = node.id === 'root' ? '' : node.id;
    nodes.push({ id: prefix + 'W', depth: node.depth + 1 }, { id: prefix + 'L', depth: node.depth + 1 });
  }
  return nodes;
}
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test('all127 six-game nodes remain top-down with separated sibling cards', () => {
  const input = completeTree(6), layout = layoutTree(input);
  assert.equal(layout.nodes.length, 127); assert.equal(layout.edges.length, 126);
  assert.equal(layout.nodes.filter(node => node.leaf).length, 64);
  assert.equal(layout.width, 64 * 88 + 32);
  for (const edge of layout.edges) {
    const parent = layout.byId.get(edge.parentId), child = layout.byId.get(edge.childId);
    assert.ok(parent.y < child.y);
    assert.ok(edge.y1 < edge.y2, 'edges leave space between the parent and child cards');
  }
  for (const parent of layout.nodes.filter(node => !node.leaf)) {
    const prefix = parent.id === 'root' ? '' : parent.id;
    const win = layout.byId.get(prefix + 'W'), loss = layout.byId.get(prefix + 'L');
    assert.equal(loss.x - win.x, 88);
    assert.ok(win.x + win.width / 2 < loss.x - loss.width / 2);
  }
  assert.equal(input[0].x, undefined, 'geometry never mutates simulation nodes');
});

test('first four outcomes fit a352px column while initial phone scale stays1x', () => {
  const layout = layoutTree(completeTree(6)), viewport = { width: 390, height: 620 };
  const camera = initialCamera(layout, viewport);
  assert.equal(camera.scale, 1); assert.equal(camera.y, 0);
  close(worldToScreen(layout.byId.get('root'), camera).x, viewport.width / 2);
  const row = layout.nodes.filter(node => node.depth === 2);
  const left = Math.min(...row.map(node => node.x - node.width / 2));
  const right = Math.max(...row.map(node => node.x + node.width / 2));
  assert.ok(right - left <= 352);
  assert.ok(worldToScreen({ x: left, y: 0 }, camera).x >= 0);
  assert.ok(worldToScreen({ x: right, y: 0 }, camera).x <= viewport.width);
});

test('panning reaches the farthest leaves and clamps to real world boundaries', () => {
  const layout = layoutTree(completeTree(6)), viewport = { width: 390, height: 420 };
  const initial = initialCamera(layout, viewport);
  const farRight = panCamera(initial, { x: -1e9, y: -1e9 }, viewport, layout);
  assert.equal(farRight.x, viewport.width - layout.width);
  assert.equal(farRight.y, viewport.height - layout.height);
  const rightLeaf = layout.byId.get('LLLLLL'), point = worldToScreen(rightLeaf, farRight);
  assert.ok(point.x >= 0 && point.x <= viewport.width);
  assert.ok(point.y >= 0 && point.y <= viewport.height);
  assert.equal(hitTest(layout, point, farRight)?.id, 'LLLLLL');
  const farLeft = panCamera(farRight, { dx: 1e9, dy: 0 }, viewport, layout);
  assert.equal(farLeft.x, 0);
  assert.equal(hitTest(layout, worldToScreen(layout.byId.get('WWWWWW'), farLeft), farLeft)?.id, 'WWWWWW');
});

test('zoom holds a finger focal point stable away from clamped boundaries', () => {
  const layout = layoutTree(completeTree(6)), viewport = { width: 390, height: 400 };
  const camera = panCamera(initialCamera(layout, viewport), { x: -100, y: -90 }, viewport, layout);
  const finger = { x: 170, y: 145 }, world = screenToWorld(finger, camera);
  const zoomed = zoomAroundPoint(camera, 2, finger, viewport, layout);
  const after = worldToScreen(world, zoomed);
  close(after.x, finger.x); close(after.y, finger.y);
  const back = zoomAroundPoint(zoomed, 1, finger, viewport, layout);
  close(back.x, camera.x); close(back.y, camera.y);
});

test('card hit testing follows camera transforms and rejects empty space', () => {
  const layout = layoutTree(completeTree(3)), viewport = { width: 390, height: 400 };
  const camera = initialCamera(layout, viewport, { scale: 1.5 });
  const node = layout.byId.get('WL'), point = worldToScreen(node, camera);
  assert.equal(hitTest(layout, point, camera)?.id, 'WL');
  assert.equal(hitTest(layout, { x: -10000, y: -10000 }, camera), null);
  assert.equal(hitTest(layout, { x: point.x + node.width * camera.scale / 2 + 4, y: point.y }, camera), null);
  assert.equal(hitTest(layout, { x: point.x + node.width * camera.scale / 2 + 4, y: point.y }, camera, { padding: 5 })?.id, 'WL');
});

test('dynamic mobile row spacing preserves readable card sizes and terminal height', () => {
  const viewport = { width: 320, height: 520 }, depth = 6;
  const rowGap = Math.max(64, Math.min(92, (viewport.height - 32 - 22 - 39) / depth));
  const layout = layoutTree(completeTree(depth), { rowGap, nodeHeight: 44, leafHeight: 78 });
  close(layout.height, viewport.height);
  assert.equal(layout.byId.get('root').height, 44);
  assert.equal(layout.byId.get('WWWWWW').height, 78);
  assert.equal(initialCamera(layout, viewport).scale, 1);
  assert.equal(clampCamera({ x: 100, y: 100, scale: 1 }, viewport, layout).y, 0);
});

test('a render boundary is not mislabeled as a terminal football outcome', () => {
  const nodes = completeTree(2).map(node => ({ ...node, nextGame: { id: 'future' } }));
  const layout = layoutTree(nodes);
  assert.equal(layout.nodes.some(node => node.leaf), false);
  assert.equal(binaryRank('WLL'), 3);
  assert.throws(() => layoutTree([{ id: 'root' }, { id: 'WT', depth: 2 }]), /W\/L/);
  assert.throws(() => initialCamera(layout, { width: 0, height: 100 }), /positive/);
});
