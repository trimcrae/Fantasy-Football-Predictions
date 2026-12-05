import test from 'node:test';
import assert from 'node:assert/strict';
import { createTreeExplorer } from '../tree-ui.mjs';

const observerContexts = new WeakSet();

function seasonFixture() {
  const probabilities = [.79, .6, .7, .55, .65, .8];
  return {
    season: 2026, teams: [{ id: 'BUF', shortName: 'Bills', rating: 3, color: '#00338d' },
      { id: 'MIA', shortName: 'Dolphins', rating: 0, color: '#008e97' }],
    model: { homeFieldPoints: 0, spreadSigma: 13, tieProbability: 0 },
    games: probabilities.map((probability, index) => ({ id: `g${index + 1}`, week: index + 13,
      home: 'BUF', away: 'MIA', status: 'scheduled', homeWinProbability: probability, tieProbability: 0 })),
  };
}

/** Only the DOM surface used by the renderer, not a parallel renderer. */
function harness(t, data = seasonFixture(), picks = {}) {
  if (!observerContexts.has(t)) {
    observerContexts.add(t);
    const previousObserver = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
    t.after(() => {
      if (previousObserver === undefined) delete globalThis.IntersectionObserver;
      else globalThis.IntersectionObserver = previousObserver;
    });
  }
  const listeners = new Map(), captures = new Set(), attributes = new Map();
  const world = { setAttribute: (name, value) => attributes.set(name, String(value)) };
  const svg = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 600 }),
    closest: selector => selector === '.path-overview-svg' ? svg : null,
    focus() {},
  };
  let markup = '', writes = 0;
  const plot = { clientWidth: 390, clientHeight: 600,
    get innerHTML() { return markup; },
    set innerHTML(value) {
      markup = value; writes++;
      attributes.set('transform', value.match(/data-tree-world transform="([^"]+)"/)?.[1] || '');
    },
  };
  const container = {
    clientWidth: 390, innerHTML: '', classList: { add() {}, remove() {} },
    querySelector(selector) {
      return selector === '[data-tree-overview]' ? plot
        : selector === '.path-overview-svg' ? svg
        : selector === '[data-tree-world]' ? world : null;
    },
    querySelectorAll: () => [],
    addEventListener: (name, listener) => listeners.set(name, listener),
    removeEventListener: name => listeners.delete(name),
    contains: () => true,
    setPointerCapture: id => captures.add(id),
    hasPointerCapture: id => captures.has(id),
    releasePointerCapture: id => captures.delete(id),
  };
  const applied = [];
  const explorer = createTreeExplorer(container, { onApplyPicks: value => applied.push(value) });
  explorer.update({ data, team: 'BUF', picks, metric: 'bye' });
  t.after(() => explorer.destroy());
  return {
    explorer, container, plot, applied, data,
    get writes() { return writes; },
    camera() {
      const match = attributes.get('transform').match(/translate\(([-\d.]+) ([-\d.]+)\) scale\(([-\d.]+)\)/);
      assert.ok(match, 'renderer emits a camera transform');
      return { x: Number(match[1]), y: Number(match[2]), scale: Number(match[3]) };
    },
    pointer(type, id, x, y) {
      listeners.get(type)({ type, pointerId: id, pointerType: 'touch', button: 0,
        clientX: x, clientY: y, target: svg, preventDefault() {} });
    },
  };
}

function nodeMarkup(svg, id) {
  const match = svg.match(new RegExp(`<g data-tree-action="select" data-node="${id}"[\\s\\S]*?<\\/g>`));
  assert.ok(match, `node ${id} is rendered`);
  return match[0];
}

function chance(svg, id) {
  return nodeMarkup(svg, id).match(/<text data-tree-path-chance[^>]*>([^<]*)<\/text>/)?.[1];
}

function nodeCenter(svg, id, camera) {
  const match = nodeMarkup(svg, id).match(/<rect x="([-\d.]+)" y="([-\d.]+)" width="([-\d.]+)" height="([-\d.]+)"/);
  assert.ok(match);
  return { x: (Number(match[1]) + Number(match[3]) / 2) * camera.scale + camera.x,
    y: (Number(match[2]) + Number(match[4]) / 2) * camera.scale + camera.y };
}

test('real SVG keeps every six-game branch and separates path likelihood from terminal seed odds', t => {
  const view = harness(t), svg = view.plot.innerHTML;
  assert.equal((svg.match(/data-tree-point=/g) || []).length, 127);
  assert.equal((svg.match(/data-tree-edge=/g) || []).length, 126);
  assert.equal((svg.match(/data-tree-leaf(?=[ >])/g) || []).length, 64);
  assert.equal((svg.match(/data-leaf-bye/g) || []).length, 64);
  assert.equal((svg.match(/data-leaf-mode/g) || []).length, 64);
  assert.equal(chance(svg, 'root'), '100%');
  assert.equal(chance(svg, 'W'), '79%');
  assert.equal(chance(svg, 'WW'), '47%', '79% × 60% is the path likelihood, not a seed estimate');
  for (const id of ['root', 'W', 'L', 'WW', 'WWWWW'])
    assert.doesNotMatch(nodeMarkup(svg, id), /data-leaf-bye|data-leaf-mode|No\. 1 seed/);
  assert.equal(view.camera().scale, 1, 'initial mobile view preserves readable text size');
  assert.match(svg, /Top-down outcome tree/);
});

test('seed estimate updates populate terminal labels without changing internal path percentages', t => {
  const data = seasonFixture(), picks = Object.fromEntries(data.games.map(game => [game.id, 'BUF']));
  const view = harness(t, data, picks);
  view.explorer.updateScenario({ picks, iterations: 20000,
    row: { id: 'BUF', coherentSeeds: [.7, .1, .05, .02, .02, .02, .01],
      estimates: { bye: { probability: .23, source: 'conditional-market', interval: { low: .22, high: .24 } } } } });
  view.explorer.resize();
  const svg = view.plot.innerHTML;
  assert.match(nodeMarkup(svg, 'WWWWWW'), /data-leaf-bye[^>]*>23%<\/tspan>/);
  assert.match(nodeMarkup(svg, 'WWWWWW'), /data-leaf-mode[^>]*>#1<\/tspan>/);
  assert.equal(chance(svg, 'root'), '100%');
  assert.equal(chance(svg, 'WW'), '47%');
  assert.equal((svg.match(/data-leaf-bye[^>]*>23%<\/tspan>/g) || []).length, 1,
    'a main-scenario result is only used by its matching complete path');
});

test('a new selection cannot borrow terminal seed odds from the previous main scenario', t => {
  const data = seasonFixture();
  const wins = Object.fromEntries(data.games.map(game => [game.id, 'BUF']));
  const losses = Object.fromEntries(data.games.map(game => [game.id, 'MIA']));
  const view = harness(t, data, wins);
  view.explorer.updateScenario({ picks: wins, iterations: 20000,
    row: { id: 'BUF', coherentSeeds: [.7, .1, .05, .02, .02, .02, .01],
      estimates: { bye: { probability: .23, source: 'conditional-market', interval: { low: .22, high: .24 } } } } });
  view.explorer.update({ data, team: 'BUF', picks: losses, metric: 'bye' });
  assert.doesNotMatch(nodeMarkup(view.plot.innerHTML, 'LLLLLL'), /data-leaf-bye[^>]*>23%<\/tspan>/,
    'while a replacement estimate is pending, the all-loss path must not show the old all-win estimate');
});

test('a card tap inspects its path but a drag pans without accidentally selecting a node', t => {
  const tap = harness(t), point = nodeCenter(tap.plot.innerHTML, 'WW', tap.camera());
  tap.pointer('pointerdown', 1, point.x, point.y);
  tap.pointer('pointerup', 1, point.x, point.y);
  assert.match(tap.container.innerHTML, /data-tree-node="WW"/);
  assert.match(tap.container.innerHTML, /47% chance/);
  assert.deepEqual(tap.applied, [], 'inspecting a branch does not silently change the scenario');

  const drag = harness(t), start = drag.camera();
  drag.pointer('pointerdown', 1, 195, 220);
  drag.pointer('pointermove', 1, 95, 220);
  drag.pointer('pointerup', 1, 95, 220);
  assert.equal(drag.camera().x, start.x - 100);
  assert.match(drag.container.innerHTML, /data-tree-node="selection"/);
  assert.deepEqual(drag.applied, []);
});

test('progress paints and context refreshes preserve the user camera', async t => {
  const view = harness(t);
  view.pointer('pointerdown', 1, 195, 220);
  view.pointer('pointermove', 1, 95, 220);
  view.pointer('pointerup', 1, 95, 220);
  const camera = view.camera(), writes = view.writes;
  view.explorer.updateScenario({ iterations: 20000, row: { id: 'BUF',
    coherentSeeds: [.7, .1, .05, .02, .02, .02, .01],
    estimates: { bye: { probability: .7, source: 'model', interval: { low: .69, high: .71 } } } } });
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal(view.writes, writes, 'sample progress changes labels without replacing the gesture surface');
  assert.deepEqual(view.camera(), camera);
  view.explorer.update({ data: { ...view.data }, team: 'BUF', picks: {}, metric: 'bye' });
  assert.deepEqual(view.camera(), camera, 'same-model updates retain pan and zoom');
  view.explorer.resize();
  assert.deepEqual(view.camera(), camera);
});

test('a pinch zooms the camera and cannot turn the final finger release into a branch tap', t => {
  const view = harness(t);
  view.pointer('pointerdown', 1, 130, 200);
  view.pointer('pointerdown', 2, 260, 200);
  view.pointer('pointermove', 1, 100, 200);
  view.pointer('pointermove', 2, 290, 200);
  assert.ok(view.camera().scale > 1.4);
  view.pointer('pointerup', 1, 100, 200);
  view.pointer('pointerup', 2, 290, 200);
  assert.match(view.container.innerHTML, /data-tree-node="selection"/);
  assert.deepEqual(view.applied, []);
});
