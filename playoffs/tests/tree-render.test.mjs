import test from 'node:test';
import assert from 'node:assert/strict';
import { createTreeExplorer } from '../tree-ui.mjs';
import { createTreeModel, terminalPathInputKey, publishedPathStructureKey } from '../tree.mjs';
import { snapshotKey } from '../leverage.mjs';
import { terminalPathNodes } from '../path-cache.mjs';
import { firstSeedQuote } from '../first-seed.mjs';

const observerContexts = new WeakSet();
const decode = value => String(value).replace(/&(amp|lt|gt|quot|#39);/g,
  (_, entity) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }[entity]));

/** A small DOM surface for the real renderer; no layout or application logic. */
class Element {
  constructor(tagName = 'div', attributes = {}, parent = null) {
    this.tagName = tagName; this.attributes = new Map(Object.entries(attributes)); this.parentElement = parent;
    this.children = []; this.style = {}; this.listeners = new Map(); this.scrollTop = 0; this.htmlWrites = 0;
    this.dataset = new Proxy({}, { get: (_, key) => this.getAttribute(`data-${String(key).replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`) });
    this.classList = {
      contains: name => (this.getAttribute('class') || '').split(/\s+/).includes(name),
      add: (...names) => this.setAttribute('class', [...new Set([...(this.getAttribute('class') || '').split(/\s+/).filter(Boolean), ...names])].join(' ')),
      remove: (...names) => this.setAttribute('class', (this.getAttribute('class') || '').split(/\s+/).filter(name => !names.includes(name)).join(' ')),
    };
  }
  get clientWidth() { return this.width ?? this.parentElement?.clientWidth ?? 390; }
  get clientHeight() { return this.height ?? this.parentElement?.clientHeight ?? 600; }
  get disabled() { return this.attributes.has('disabled'); }
  set disabled(value) { if (value) this.attributes.set('disabled', ''); else this.attributes.delete('disabled'); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  get textContent() { return this.children.map(child => typeof child === 'string' ? child : child.textContent).join(''); }
  set textContent(value) { this.children = [String(value)]; }
  get innerHTML() {
    return this.children.map(child => typeof child === 'string' ? child : `<${child.tagName}${[...child.attributes].map(([key, value]) => ` ${key}="${value}"`).join('')}>${child.innerHTML}</${child.tagName}>`).join('');
  }
  set innerHTML(value) {
    this.htmlWrites++; this.children = [];
    const stack = [this];
    for (const token of String(value).match(/<!--[\s\S]*?-->|<\/?[A-Za-z][^>]*>|[^<]+|</g) || []) {
      if (token.startsWith('<!--')) continue;
      if (token.startsWith('</')) { stack.pop(); continue; }
      if (/^<[A-Za-z]/.test(token)) {
        const tagName = token.match(/^<([\w-]+)/)[1], attributes = {};
        const tail = token.slice(tagName.length + 1).replace(/\/?\s*>$/, '');
        for (const match of tail.matchAll(/([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?/g))
          attributes[match[1]] = decode(match[2] ?? match[3] ?? match[4] ?? '');
        const parent = stack.at(-1), element = new Element(tagName, attributes, parent);
        parent.children.push(element);
        if (!token.endsWith('/>') && !['br', 'hr', 'img', 'input', 'meta', 'link'].includes(tagName)) stack.push(element);
      } else stack.at(-1).children.push(decode(token));
    }
  }
  matches(selector) {
    let valid = true;
    const rest = selector.replace(/\[([\w-]+)(?:="([^"]*)")?\]/g, (_, name, value) => {
      if (!this.attributes.has(name) || (value !== undefined && this.getAttribute(name) !== value)) valid = false;
      return '';
    });
    const tag = rest.match(/^[\w-]+/)?.[0];
    if (tag && tag !== this.tagName) valid = false;
    for (const match of rest.matchAll(/\.([\w-]+)/g)) if (!this.classList.contains(match[1])) valid = false;
    return valid;
  }
  querySelectorAll(selector) {
    const result = [];
    for (const child of this.children) if (child instanceof Element) {
      if (child.matches(selector)) result.push(child);
      result.push(...child.querySelectorAll(selector));
    }
    return result;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null; }
  contains(element) { return element === this || this.children.some(child => child instanceof Element && child.contains(element)); }
  addEventListener(name, listener) { this.listeners.set(name, listener); }
  removeEventListener(name) { this.listeners.delete(name); }
  focus() { this.focused = true; }
}

function seasonFixture(probabilities = [.79, .6, .7, .55, .65, .8]) {
  return {
    season: 2026,
    teams: [{ id: 'BUF', shortName: 'Bills', rating: 3, color: '#00338d', conference: 'AFC', division: 'East' },
      { id: 'MIA', shortName: 'Dolphins', rating: 0, color: '#008e97', conference: 'AFC', division: 'East' },
      { id: 'KC', shortName: 'Chiefs', rating: 2, color: '#e31837', conference: 'AFC', division: 'West' },
      { id: 'DEN', shortName: 'Broncos', rating: 1, color: '#fb4f14', conference: 'AFC', division: 'West' }],
    model: { homeFieldPoints: 0, spreadSigma: 13, tieProbability: 0 },
    games: [...probabilities.map((probability, index) => ({ id: `g${index + 1}`, week: index + 13,
      home: 'BUF', away: 'MIA', status: 'scheduled', homeWinProbability: probability, tieProbability: 0 })),
      { id: 'external', week: 14, home: 'KC', away: 'DEN', status: 'scheduled', homeWinProbability: .6, tieProbability: 0 }],
  };
}

function ownPicks(data, winner = 'BUF') {
  return Object.fromEntries(data.games.filter(game => [game.home, game.away].includes('BUF')).map(game => [game.id, winner]));
}

function scenarioRow(probabilities = {}) {
  const values = { playoff: .91, division: .54, bye: .23, ...probabilities };
  return { id: 'BUF', ...values, estimates: Object.fromEntries(Object.entries(values).map(([goal, probability]) =>
    [goal, { probability, source: 'conditional-market', interval: { low: Math.max(0, probability - .01), high: Math.min(1, probability + .01) } }])) };
}

function harness(t, data = seasonFixture(), picks = {}, options = {}) {
  if (!observerContexts.has(t)) {
    observerContexts.add(t);
    const previousObserver = globalThis.IntersectionObserver;
    // Keep the component offscreen, so renderer tests do not start Monte Carlo jobs.
    globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
    t.after(() => {
      if (previousObserver === undefined) delete globalThis.IntersectionObserver;
      else globalThis.IntersectionObserver = previousObserver;
    });
  }
  const container = new Element(), applied = [];
  container.width = options.width ?? 390; container.height = 600;
  let context = { data, team: 'BUF', picks, metric: 'bye', ...options };
  const explorer = createTreeExplorer(container, { onApplyPicks: (next, callbackOptions) => {
    applied.push({ picks: next, options: callbackOptions });
    context = { ...context, picks: next }; explorer.update(context);
  } });
  explorer.update(context);
  t.after(() => explorer.destroy());
  return {
    explorer, container, applied,
    get plot() { return container.querySelector('[data-tree-overview]'); },
    get picks() { return context.picks; },
    query: selector => container.querySelector(selector),
    all: selector => container.querySelectorAll(selector),
    update(next) { context = { ...context, ...next }; explorer.update(context); },
    click(selector) {
      const target = container.querySelector(selector);
      assert.ok(target, `click target exists: ${selector}`);
      container.listeners.get('click')({ target, preventDefault() {} });
    },
  };
}

const flushPaint = () => new Promise(resolve => setTimeout(resolve, 150));
const combination = (view, id) => view.query(`[data-combination="${id}"]`);
const chance = (view, id) => combination(view, id).querySelector('[data-combination-chance]').textContent;
const goal = (view, id) => combination(view, id).querySelector('[data-combination-goal]').textContent;

test('six game controls each have one pie, every branch is visible, and percentages stay at endpoints', t => {
  const view = harness(t);
  assert.equal(view.all('[data-tree-row]').length, 6);
  assert.equal(view.all('[data-game-pie]').length, 6);
  assert.equal(view.all('[data-tree-point]').length, 127);
  assert.equal(view.all('[data-tree-edge]').length, 126);
  assert.equal(view.all('[data-combination]').length, 64);
  assert.equal(view.all('[data-combination-chance]').length, 64);
  assert.equal(view.all('[data-combination-goal]').length, 64);
  for (const row of view.all('[data-tree-row]')) {
    assert.equal(row.tagName, 'button');
    assert.equal(row.querySelectorAll('[data-game-pie]').length, 1);
    assert.doesNotMatch(row.textContent, /\d\s*%/);
  }
  assert.doesNotMatch(view.plot.querySelector('.path-overview-svg').textContent, /\d\s*%/, 'percentages belong to endpoint buttons, not internal forks');
  assert.ok(view.all('[data-combination]').every(card => !card.querySelector('[data-game-pie]')));
});

test('the graph fits a phone width without a pan or zoom surface', t => {
  const view = harness(t, seasonFixture(), {}, { width: 320 });
  const svg = view.plot.querySelector('.path-overview-svg');
  assert.equal(Number(svg.getAttribute('width')), 320);
  assert.equal(Number(svg.getAttribute('viewBox').split(' ')[2]), 320);
  assert.ok(Number(svg.getAttribute('height')) > 0);
  for (const point of view.all('[data-tree-point]')) assert.ok(Number(point.getAttribute('cx')) >= 0 && Number(point.getAttribute('cx')) <= 320);
  assert.deepEqual([...view.container.listeners.keys()], ['click'], 'the tree does not require a drag gesture');
});

test('combination chances condition on selected rows and only multiply open games', t => {
  const data = seasonFixture([.79, .6, 1, 1, 1, 1]), view = harness(t, data, { external: 'DEN' });
  assert.equal(chance(view, 'WWWWWW'), '47%', '79% × 60% is the complete combination chance');
  view.click('[data-tree-row][data-game="g1"]');
  assert.equal(chance(view, 'WWWWWW'), '60%', 'the selected first win is an assumption, not another probability factor');
  assert.equal(chance(view, 'LWWWWW'), '0%');
  assert.equal(combination(view, 'LWWWWW').getAttribute('data-compatible'), 'false');
  assert.ok(combination(view, 'LWWWWW').classList.contains('is-incompatible'));
  view.update({ picks: { external: 'DEN', ...ownPicks(data) } });
  assert.equal(chance(view, 'WWWWWW'), '100%');
  assert.equal(view.all('[data-combination]').filter(card => card.getAttribute('data-compatible') === 'true').length, 1);
  assert.ok(view.all('[data-combination]').filter(card => card.dataset.combination !== 'WWWWWW')
    .every(card => card.querySelector('[data-combination-chance]').textContent === '0%' && card.classList.contains('is-incompatible')));
});

test('tapping a nested pie cycles open, win, loss, open while preserving other games', t => {
  const view = harness(t, seasonFixture(), { external: 'DEN', g3: 'MIA' });
  const row = () => view.query('[data-tree-row][data-game="g1"]');
  assert.equal(row().dataset.selection, 'open');
  const clickPie = () => view.container.listeners.get('click')({ target: row().querySelector('[data-game-pie]'), preventDefault() {} });
  clickPie();
  assert.deepEqual(view.picks, { external: 'DEN', g3: 'MIA', g1: 'BUF' });
  assert.equal(row().dataset.selection, 'win');
  assert.equal(row().querySelector('[data-game-pie]').dataset.pick, 'win');
  clickPie();
  assert.deepEqual(view.picks, { external: 'DEN', g3: 'MIA', g1: 'MIA' });
  assert.equal(row().dataset.selection, 'loss');
  clickPie();
  assert.deepEqual(view.picks, { external: 'DEN', g3: 'MIA' });
  assert.equal(row().dataset.selection, 'open');
  assert.ok(view.applied.every(entry => entry.options.keepPosition && entry.options.quiet));
});

test('reset clears only followed-team picks and restores every alternative', t => {
  const view = harness(t, seasonFixture(), { external: 'DEN', g1: 'BUF', g4: 'MIA' });
  view.click('[data-tree-action="clear-picks"]');
  assert.deepEqual(view.picks, { external: 'DEN' });
  assert.ok(view.all('[data-tree-row]').every(row => row.dataset.selection === 'open'));
  assert.equal(view.all('[data-combination]').filter(card => card.getAttribute('data-compatible') === 'true').length, 64);
  assert.ok(view.query('[data-tree-action="clear-picks"]').disabled);
});

test('a combination tap highlights its branch without changing main picks', t => {
  const view = harness(t, seasonFixture(), { external: 'DEN', g2: 'BUF' });
  view.click('[data-combination="WLWWLW"]');
  assert.deepEqual(view.applied, []);
  assert.deepEqual(view.picks, { external: 'DEN', g2: 'BUF' });
  assert.equal(combination(view, 'WLWWLW').getAttribute('aria-pressed'), 'true');
  assert.ok(combination(view, 'WLWWLW').classList.contains('is-focused'));
  assert.match(view.query('[data-tree-focus]').textContent, /W · L · W · W · L · W/);
  view.click('[data-combination="WLWWLW"]');
  assert.equal(combination(view, 'WLWWLW').getAttribute('aria-pressed'), 'false');
  assert.deepEqual(view.applied, []);
});

test('a matching complete scenario supplies its goal only to that combination', async t => {
  const data = seasonFixture(), picks = { external: 'DEN', ...ownPicks(data) }, view = harness(t, data, picks);
  view.explorer.updateScenario({ picks, iterations: 20000, row: scenarioRow() });
  await flushPaint();
  assert.equal(goal(view, 'WWWWWW'), '23%');
  assert.equal(combination(view, 'WWWWWW').querySelector('[data-combination-goal-label]').textContent, '#1 seed');
  assert.equal(view.all('[data-combination-goal]').filter(label => label.textContent === '23%').length, 1);
  assert.equal(goal(view, 'LLLLLL'), '…');
  assert.equal(chance(view, 'WWWWWW'), '100%');
  view.update({ picks: { external: 'DEN', ...ownPicks(data, 'MIA') } });
  assert.equal(goal(view, 'LLLLLL'), '…', 'a new all-loss selection cannot borrow an all-win estimate');
  assert.equal(goal(view, 'WWWWWW'), '23%', 'the old complete scenario remains valid as a visible counterfactual');
  assert.equal(chance(view, 'WWWWWW'), '0%');
});

test('incomplete main scenarios and materially older model results never fill complete combinations', async t => {
  const data = seasonFixture(), view = harness(t, data, { external: 'DEN', g1: 'BUF' });
  view.explorer.updateScenario({ picks: view.picks, iterations: 20000, row: scenarioRow() });
  await flushPaint();
  assert.ok(view.all('[data-combination-goal]').every(label => label.textContent === '…'));
  const picks = { external: 'DEN', ...ownPicks(data) };
  view.update({ picks });
  view.explorer.updateScenario({ picks, iterations: 20000, row: scenarioRow() });
  await flushPaint();
  assert.equal(goal(view, 'WWWWWW'), '23%');
  const changed = { ...data, games: data.games.map(game => game.id === 'g1' ? { ...game, homeWinProbability: .55 } : game) };
  view.update({ data: changed });
  assert.equal(goal(view, 'WWWWWW'), '…', 'a changed game model invalidates earlier scenario estimates');
});

test('completed terminal odds stay steady through background main-scenario progress', async t => {
  const data = seasonFixture(), picks = ownPicks(data), view = harness(t, data, picks);
  const row = view.query('[data-tree-row][data-game="g1"]'), plot = view.plot;
  const card = combination(view, 'WWWWWW'), goalText = card.querySelector('[data-combination-goal]');
  const scroll = view.query('[data-combination-scroll]'); scroll.scrollTop = 220;
  const writes = view.container.htmlWrites, plotWrites = plot.htmlWrites;
  view.explorer.updateScenario({ picks, iterations: 20000, row: scenarioRow() });
  await flushPaint();
  assert.equal(goalText.textContent, '23%');
  assert.equal(view.container.htmlWrites, writes);
  assert.equal(plot.htmlWrites, plotWrites);
  assert.equal(view.query('[data-tree-row][data-game="g1"]'), row);
  assert.equal(view.plot, plot);
  assert.equal(combination(view, 'WWWWWW'), card);
  assert.equal(view.query('[data-combination-scroll]'), scroll);
  assert.equal(scroll.scrollTop, 220);
  view.explorer.updateScenario({ picks, iterations: 40000, running: true, row: scenarioRow({ bye: .31 }) });
  await flushPaint();
  assert.equal(goalText.textContent, '23%', 'background main sampling does not replace an already published path forecast');
  assert.equal(chance(view, 'WWWWWW'), '100%', 'sampling progress does not modify exact game-odds likelihoods');
  view.explorer.updateScenario({ picks, iterations: 60000, running: false, row: scenarioRow({ bye: .32 }) });
  await flushPaint();
  assert.equal(goalText.textContent, '32%');
  assert.equal(view.query('[data-overall-value]').textContent, '32%', 'the selected endpoint matches the final main calculation');
  assert.equal(view.container.htmlWrites, writes);
});

test('worker batches stay hidden until complete and explicit refinement replaces a value once', async t => {
  const previousWorker = globalThis.Worker;
  let worker;
  globalThis.Worker = class {
    constructor() { worker = this; this.messages = []; }
    postMessage(message) { this.messages.push(message); }
    terminate() {}
  };
  t.after(() => { if (previousWorker === undefined) delete globalThis.Worker; else globalThis.Worker = previousWorker; });
  const data = seasonFixture(), view = harness(t, data), node = createTreeModel(data, { team: 'BUF', overview: true })
    .node(data.games.slice(0, 6).map(game => ({ gameId: game.id, winner: 'BUF' })));
  view.explorer.setViewport(true);
  const emit = (iterations, probability, state) => worker.onmessage({ data: {
    type: 'node', generation: worker.messages.findLast(message => message.type === 'configure').generation,
    nodeId: node.id, state, result: { nodeId: node.id, nodeKey: node.key, iterations,
      estimates: Object.fromEntries(['playoff', 'division', 'bye'].map(metric => [metric,
        { probability, source: 'model', interval: { low: probability - .01, high: probability + .01 } }])) },
  } });
  emit(500, .9, 'running'); await flushPaint();
  assert.equal(goal(view, 'WWWWWW'), '…');
  emit(20000, .23, 'complete'); await flushPaint();
  assert.equal(goal(view, 'WWWWWW'), '23%');
  emit(40000, .31, 'complete'); await flushPaint();
  assert.equal(goal(view, 'WWWWWW'), '23%', 'unsolicited later batches cannot move a displayed completed value');
  view.click('[data-combination="WWWWWW"]'); view.click('[data-tree-action="refine"]');
  emit(50000, .45, 'running'); await flushPaint();
  assert.equal(goal(view, 'WWWWWW'), '23%', 'the prior completed forecast stays visible while refining');
  emit(70000, .45, 'complete'); await flushPaint();
  assert.equal(goal(view, 'WWWWWW'), '45%');
});

test('overall No. 1 odds use current selections and update when the matching simulation finishes', async t => {
  const data = seasonFixture(), view = harness(t, data, { g1: 'BUF' });
  const label = () => view.query('[data-overall-value]').textContent;
  const source = () => view.query('[data-overall-source]').textContent;
  view.explorer.updateScenario({ picks: view.picks, iterations: 500, row: scenarioRow({ bye: .8 }) });
  await flushPaint(); assert.equal(label(), '…');
  view.explorer.updateScenario({ picks: view.picks, iterations: 20000, row: scenarioRow({ bye: .27 }) });
  await flushPaint(); assert.equal(label(), '27%');
  assert.equal(source(), 'Scenario model', 'an unavailable unpicked reference is omitted');
  assert.equal(view.query('[data-overall-label]').textContent, 'Overall #1 seed');
  view.explorer.updateScenario({ picks: view.picks, iterations: 40000, running: true, row: scenarioRow({ bye: .4 }) });
  await flushPaint(); assert.equal(label(), '27%');
  view.explorer.updateScenario({ picks: view.picks, iterations: 60000, running: false, row: scenarioRow({ bye: .28 }) });
  await flushPaint(); assert.equal(label(), '28%');
  view.update({ picks: { g1: 'BUF', g2: 'MIA' } });
  assert.equal(label(), '…', 'the old selection never appears as the new scenario');
  assert.doesNotMatch(view.container.textContent, /\d+\/\d+\s+ready/);
  view.update({ picks: {} });
  const pending = scenarioRow({ playoff: .999, division: .999, bye: null });
  const modelBaseline = { modelKey: snapshotKey(data), team: 'BUF', iterations: 20000,
    estimates: { bye: { probability: .61, source: 'model' } } };
  view.explorer.updateScenario({ picks: {}, iterations: 0, row: pending, modelBaseline });
  await flushPaint(); assert.equal(label(), '61%', 'the unpicked simulation is already available');
  assert.equal(source(), 'Model estimate');
  view.update({ picks: { g1: 'MIA', external: 'KC' } });
  const selected = scenarioRow({ bye: .48 });
  selected.estimates.bye.source = 'conditional-model';
  selected.estimates.bye.rawProbability = .48;
  view.explorer.updateScenario({ picks: view.picks, iterations: 20000, row: selected, modelBaseline });
  await flushPaint();
  assert.equal(label(), '48%');
  assert.equal(source(), 'Scenario model · Unpicked model 61%', 'selected rawProbability never replaces the unpicked reference');
  assert.match(view.query('.path-overall').getAttribute('aria-label'), /Scenario model, conditioned on your selected games.*Unpicked model 61%, with all picks cleared/);
  const changedData = { ...data, model: { ...data.model, spreadSigma: 14 } };
  view.update({ data: changedData });
  view.explorer.updateScenario({ picks: view.picks, iterations: 20000, row: selected, modelBaseline });
  await flushPaint();
  assert.equal(source(), 'Scenario model', 'a reference from a different game model is rejected');
  view.update({ picks: { g2: 'BUF' } });
  const certain = scenarioRow({ bye: 1 });
  certain.estimates.bye = { probability: 1, exact: true, source: 'mathematical' };
  view.explorer.updateScenario({ picks: view.picks, iterations: 0, row: certain });
  await flushPaint();
  assert.equal(label(), '100%');
  assert.equal(source(), 'Clinched');
});

test('No. 1 seed uses one model baseline and puts single and combined exchange prices in the comparison', async t => {
  const data = seasonFixture(), observedAt = '2026-12-13T22:00:00Z';
  const book = { provider: 'Sky Bet', observedAt, odds: { BUF: 1 + 8 / 13, MIA: 2.1 },
    url: 'https://www.oddschecker.com/american-football/nfl/afc/1st-seed' };
  const poly = { provider: 'Polymarket', observedAt, prices: { BUF: { observedAt, bid: .56, ask: .76 } },
    url: 'https://polymarket.com/event/pro-football-2026-27-afc-1-seed' };
  data.futures = { schemaVersion: 1, season: 2026,
    quotes: [{ teamId: 'BUF', metric: 'bye', probability: .52, yesBid: .49, yesAsk: .55,
      status: 'active', quoteAsOf: observedAt, marketUrl: 'https://kalshi.com.example.org/fake' }],
    seedMarkets: { version: 1, season: 2026, books: { 'AFC-Flutter': book, 'AFC-Polymarket': poly } } };
  const view = harness(t, data, {}, { width: 320 });
  const source = () => view.query('[data-overall-source]').textContent;
  const publish = async snapshot => {
    const row = scenarioRow({ bye: .62 });
    row.estimates.bye = { source: 'model', probability: .62 };
    view.explorer.updateScenario({ picks: {}, iterations: 20000, row, modelBaseline: {
      modelKey: snapshotKey(snapshot), team: 'BUF', iterations: 20000,
      estimates: { bye: { probability: .62, source: 'model' } } } });
    await flushPaint();
  };
  await publish(data);
  assert.equal(view.query('[data-overall-value]').textContent, '62%');
  assert.equal(source(), 'Model estimate · Market average 57%');
  assert.match(view.query('.path-overall').getAttribute('aria-label'), /#1 seed 62%.*Market average 57% for comparison.*Market range/);
  view.click('[data-tree-action="details"]');
  const details = view.query('.path-details');
  assert.match(details.textContent, /Kalshi 52% · 66.7% weight · 49–55¢ bid–ask/);
  assert.doesNotMatch(details.textContent, /Sky Bet|Betfair|Oddschecker/);
  assert.match(details.textContent, /Polymarket 66% · 33.3% weight · 56–76¢ bid–ask · Dec 13/);
  assert.deepEqual(details.querySelectorAll('a').map(a => a.getAttribute('href')), [poly.url]);
  assert.match(details.textContent, /Switching teams keeps the same game odds/);
  const target = firstSeedQuote(data, 'BUF').probability;
  const jointFit = status => ({ ...data, model: { ...data.model, firstSeedCalibration: {
    focusTeam: null, status: 'joint', byTeam: { BUF: { status, target }, MIA: { status: 'accepted', target: .2 } } } } });
  view.update({ data: jointFit('compromise') });
  assert.equal(source(), 'Model estimate · Market average 57%');
  view.update({ data: jointFit('aligned') });
  assert.equal(source(), 'Model estimate · Market average 57%');
  view.update({ picks: { g1: 'BUF' } });
  view.explorer.updateScenario({ picks: view.picks, iterations: 20000, row: scenarioRow({ bye: .72 }) });
  await flushPaint();
  assert.equal(view.query('[data-overall-value]').textContent, '72%');
  assert.equal(source(), 'Scenario model · Unpicked model 62%');
  const single = { ...data, futures: { ...data.futures, quotes: [], seedMarkets: {
    ...data.futures.seedMarkets, books: { 'AFC-Polymarket': poly } } } };
  view.update({ data: single, picks: {} });
  await publish(single);
  assert.equal(view.query('[data-overall-value]').textContent, '62%');
  assert.equal(source(), 'Model estimate · Polymarket quote 66%');
  assert.doesNotMatch(view.query('.path-details').textContent, /Kalshi 52%|Sky Bet|Betfair/);
});

test('the largest available game swing chooses the relevant goal and keeps it stable while sampling', async t => {
  const view = harness(t), row = scenarioRow();
  view.explorer.updateScenario({ row, result: { teams: [row], impacts: [] }, iterations: 20000, picks: {} });
  await flushPaint();
  assert.equal(view.query('[data-path-goal]').textContent, 'Playoffs', 'shared rows use the new team’s own outlook until its impacts arrive');
  const impact = { gameId: 'g1', homeSamples: 1000, awaySamples: 1000,
    homePlayoff: .95, awayPlayoff: .85, homeDivision: .8, awayDivision: .1, homeBye: .5, awayBye: .4 };
  view.explorer.updateScenario({ row, result: { teams: [row], impacts: [impact] }, iterations: 20000, picks: {} });
  await flushPaint();
  assert.equal(view.query('[data-path-goal]').textContent, 'Division', 'available swings take priority over the main bye hint');
  assert.ok(view.all('[data-combination-goal-label]').every(label => label.textContent === 'Division'));
  view.explorer.updateScenario({ row, result: { teams: [row], impacts: [{ ...impact, homeBye: .99, awayBye: .01 }] }, iterations: 40000, picks: {} });
  await flushPaint();
  assert.equal(view.query('[data-path-goal]').textContent, 'Division', 'progress does not make the goal label jump between objectives');
});

test('all 32 saved leaves open without a worker, survive quote changes, and accept a newer publication', async t => {
  const previousWorker = globalThis.Worker, workers = [];
  globalThis.Worker = class {
    constructor() { workers.push(this); this.messages = []; }
    postMessage(message) { this.messages.push(message); }
    terminate() {}
  };
  t.after(() => { if (previousWorker === undefined) delete globalThis.Worker; else globalThis.Worker = previousWorker; });
  const data = seasonFixture([.79, .6, .7, .55, .65]);
  data.futures = { schemaVersion: 1, season: 2026, quotes: [{ teamId: 'BUF', metric: 'bye',
    status: 'active', quoteAsOf: '2026-12-07T21:00:00Z', probability: .71, yesBid: .69, yesAsk: .73 }] };
  const model = createTreeModel(data, { team: 'BUF', overview: true }), samples = 20000;
  const rawRow = bye => {
    const jointCounts = Array(24).fill(0);
    jointCounts[3] = Math.round(bye * samples);
    jointCounts[6] = samples - jointCounts[3];
    return { id: 'BUF', expectedWins: 3, playoff: 1, division: 1, bye, conference: 0, champion: 0,
      seeds: [bye, 1 - bye, 0, 0, 0, 0, 0], jointCounts };
  };
  const publication = (generatedAt, asOf, win, loss) => ({
    schemaVersion: 1, season: data.season, seed: 20261205, generatedAt, asOf,
    snapshotKey: snapshotKey(data), structureKey: publishedPathStructureKey(data), iterationsPerPath: samples,
    baseline: { iterations: samples, teams: [rawRow(.75825)] },
    teams: [{ teamId: 'BUF', gameIds: model.games.map(game => game.id), terminalInputKey: terminalPathInputKey(data, 'BUF'),
      paths: terminalPathNodes(model).map(node => ({ nodeId: node.id,
        row: rawRow(node.id.startsWith('W') ? win : loss), deepTiebreakCount: 0 })) }],
  });
  const precomputed = publication('2026-12-07T22:00:00Z', '2026-12-07T21:00:00Z', .8, .2);
  const view = harness(t, data, {}, { precomputed });
  const goals = () => view.all('[data-combination-goal]').map(label => label.textContent);
  const expected = [...Array(16).fill('80%'), ...Array(16).fill('20%')];
  assert.equal(view.all('[data-combination]').length, 32);
  assert.deepEqual(goals(), expected, 'every endpoint has its saved estimate on the first render');
  assert.equal(view.query('[data-overall-value]').textContent, '76%', 'the saved model is immediately available');
  assert.equal(view.query('[data-overall-source]').textContent, 'Model estimate · Kalshi quote 71%');
  for (const [iterations, probability] of [[samples, .75825], [2 * samples, .749]]) {
    view.explorer.updateScenario({ row: rawRow(probability), iterations, modelBaseline: {
      modelKey: snapshotKey(data), team: 'BUF', iterations, estimates: { bye: { source: 'model', probability } } } });
  }
  await flushPaint();
  assert.equal(view.query('[data-overall-value]').textContent, '75%', 'the latest shared simulation supersedes the saved baseline');
  assert.equal(view.query('[data-overall-source]').textContent, 'Model estimate · Kalshi quote 71%');
  view.explorer.setViewport(true);
  assert.equal(workers.length, 0, 'opening a fully saved tree does not start simulation work');
  view.click('[data-tree-row][data-game="g1"]');
  assert.deepEqual(goals(), expected, 'own picks only filter the already-computed alternatives');
  assert.equal(chance(view, 'LWWWW'), '0%');
  assert.equal(workers.length, 0);

  const live = { ...data, games: data.games.map(game => game.id === 'external'
    ? { ...game, homeWinProbability: game.homeWinProbability + .003 } : game) };
  view.update({ data: live });
  assert.deepEqual(goals(), expected, 'an unrelated price tick keeps the published estimates visible');
  assert.equal(workers.length, 0, 'the price refresh does not trigger 32 new branch simulations');
  assert.match(combination(view, 'WWWWW').getAttribute('aria-label'), /Saved forecast from/);
  view.update({ picks: ownPicks(live) });
  assert.equal(view.query('[data-overall-value]').textContent, '80%');
  const savedTime = date => new Date(date).toLocaleString([], { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
  assert.equal(view.query('[data-tree-status]').textContent, `Saved · ${savedTime(precomputed.asOf)}`);
  assert.match(view.query('[data-overall-source]').textContent, /Saved forecast/);

  const newer = publication('2026-12-07T23:00:00Z', '2026-12-07T22:00:00Z', .67, .13);
  view.explorer.updatePrecomputed(newer);
  assert.equal(newer.iterationsPerPath, precomputed.iterationsPerPath);
  assert.deepEqual(goals(), [...Array(16).fill('67%'), ...Array(16).fill('13%')],
    'a newer saved forecast replaces the older preview even with the same sample count');
  assert.equal(view.query('[data-overall-value]').textContent, '67%');
  assert.equal(view.query('[data-tree-status]').textContent, `Saved · ${savedTime(newer.asOf)}`);
  assert.equal(workers.length, 0);
});

test('saved path goals yield once to current scenario impacts and then remain stable', async t => {
  const data = seasonFixture(), picks = ownPicks(data, 'MIA');
  const model = createTreeModel(data, { team: 'BUF', overview: true });
  const samples = 20000;
  const rawRow = bye => {
    const counts = Array(24).fill(0);
    counts[3] = Math.round(bye * samples);
    counts[6] = samples - counts[3];
    return { id: 'BUF', expectedWins: 3, playoff: 1, division: 1, bye,
      conference: 0, champion: 0, seeds: [bye, 1 - bye, 0, 0, 0, 0, 0], jointCounts: counts };
  };
  const precomputed = { schemaVersion: 1, season: data.season, seed: 20261205,
    generatedAt: '2026-12-05T20:00:00Z', snapshotKey: snapshotKey(data), iterationsPerPath: samples,
    baseline: { iterations: samples, teams: [rawRow(.5)] },
    teams: [{ teamId: 'BUF', gameIds: model.games.map(game => game.id),
      paths: terminalPathNodes(model).map(node => ({ nodeId: node.id,
        row: rawRow(node.id.startsWith('W') ? .9 : .1), deepTiebreakCount: 0 })) }] };
  const view = harness(t, data, picks, { precomputed });
  assert.equal(view.query('[data-path-goal]').textContent, '#1 seed');
  assert.match(view.query('[data-overall-source]').textContent, /Unpicked model 50%/, 'saved paths supply their raw unpicked reference immediately');
  const row = scenarioRow({ playoff: .99, division: .75, bye: 0 });
  const impact = { gameId: 'external', homeSamples: 1000, awaySamples: 1000,
    homePlayoff: .995, awayPlayoff: .985, homeDivision: .95, awayDivision: .55,
    homeBye: 0, awayBye: 0 };
  view.explorer.updateScenario({ picks, row, result: { teams: [row], impacts: [impact] }, iterations: 2000 });
  await flushPaint();
  assert.equal(view.query('[data-path-goal]').textContent, '#1 seed', 'partial batches do not replace the immediate cached goal');
  view.explorer.updateScenario({ picks, row, result: { teams: [row], impacts: [impact] }, iterations: 20000 });
  await flushPaint();
  assert.equal(view.query('[data-path-goal]').textContent, 'Division', 'current external-game impacts can replace a cached unconditional goal');
  view.update({ precomputed });
  assert.equal(view.query('[data-path-goal]').textContent, 'Division', 'reloading saved leaves cannot undo the selected scenario goal');
  view.explorer.updateScenario({ picks, row, result: { teams: [row], impacts: [{ ...impact,
    homeBye: .99, awayBye: .01 }] }, iterations: 40000 });
  await flushPaint();
  assert.equal(view.query('[data-path-goal]').textContent, 'Division', 'later simulation batches retain the chosen goal');
  const nextPicks = { ...picks, g1: 'BUF' };
  view.update({ picks: nextPicks });
  view.explorer.updateScenario({ picks: nextPicks, row, result: { teams: [row], impacts: [{ ...impact,
    homePlayoff: .99, awayPlayoff: .01 }] }, iterations: 20000 });
  await flushPaint();
  assert.equal(view.query('[data-path-goal]').textContent, 'Playoffs', 'changed picks permit one new goal selection');
});

test('a selected tie rules out binary combinations, and tapping its row reopens it', t => {
  const data = seasonFixture(); data.games[0].tieProbability = .01;
  const view = harness(t, data, { external: 'DEN', g1: 'tie' });
  assert.equal(view.query('[data-tree-row][data-game="g1"]').dataset.selection, 'tie');
  assert.ok(view.all('[data-combination]').every(card => card.dataset.compatible === 'false' && card.querySelector('[data-combination-chance]').textContent === '0%'));
  assert.match(view.container.textContent, /Ties selected on the Scenario page stay fixed/);
  view.click('[data-tree-row][data-game="g1"]');
  assert.deepEqual(view.picks, { external: 'DEN' });
  assert.equal(view.all('[data-combination]').filter(card => card.dataset.compatible === 'true').length, 64);
});
