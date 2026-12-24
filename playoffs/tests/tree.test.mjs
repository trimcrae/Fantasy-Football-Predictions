import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator } from '../engine.mjs';
import { createTreeModel, createTreeSampler, createTreeCache, createTreeRunner,
  normalizeTreePicks, outcomeProbability, reconcileTreePath, summarizeSeeds, TREE_INITIAL_SAMPLES } from '../tree.mjs';
import { formatPathProbability } from '../tree-ui.mjs';

function season() {
  const teams = ['A', 'B', 'C', 'D'].map((id, index) => ({
    id, shortName: id, conference: 'AFC', division: index < 2 ? 'East' : 'West', rating: 0,
  }));
  const games = [
    { id: 'final', week: 1, home: 'A', away: 'B', homeScore: 24, awayScore: 17, status: 'final' },
    { id: 'locked', week: 2, home: 'A', away: 'C', homeWinProbability: 0.2 },
    { id: 'first', week: 3, home: 'D', away: 'A', homeWinProbability: 0.9999 },
    { id: 'second', week: 4, home: 'A', away: 'B', homeWinProbability: 0.00001 },
    { id: 'outside', week: 3, home: 'C', away: 'D', homeWinProbability: 0.6 },
  ].map(game => ({ status: 'scheduled', homeScore: null, awayScore: null, tieProbability: 0,
    kickoff: `2026-12-${String(5 + game.week).padStart(2, '0')}T18:00:00Z`, ...game }));
  return { schemaVersion: 1, season: 2026, generatedAt: '2026-12-05T16:00:00Z',
    model: { homeFieldPoints: 1.6, spreadSigma: 11.57, tieProbability: 0 }, teams, games };
}

test('tree skips final/locked games, keeps external assumptions, and orders the rest', () => {
  const data = season();
  data.games.reverse();
  const picks = { locked: 'C', outside: 'D' };
  const model = createTreeModel(data, { team: 'A', picks });
  assert.deepEqual(model.games.map(game => game.id), ['first', 'second']);
  assert.equal(model.lockedTeamGames.length, 1);
  const root = model.node();
  assert.equal(root.cumulativeProbability, 1);
  assert.equal(root.branchProbability, 1);
  assert.deepEqual(root.picks, picks);
  const [win, loss] = model.children(root);
  assert.equal(win.picks.first, 'A');
  assert.equal(loss.picks.first, 'D');
  assert.equal(win.picks.locked, 'C');
  assert.equal(win.picks.outside, 'D');
  assert.deepEqual(picks, { locked: 'C', outside: 'D' });
});

test('overview conditions every own path on the same external assumptions and preserves own picks as controls', () => {
  const data = season(), picks = { locked: 'C', outside: 'D', second: 'B' };
  const model = createTreeModel(data, { team: 'A', picks, overview: true });
  assert.deepEqual(model.games.map(game => game.id), ['locked', 'first', 'second']);
  assert.deepEqual(model.basePicks, { outside: 'D' });
  assert.deepEqual(model.ownPicks, { locked: 'C', second: 'B' });
  assert.deepEqual(model.selectionPicks, picks);
  assert.deepEqual(model.node().picks, { outside: 'D' });
  const win = model.children(model.node())[0];
  assert.equal(win.picks.locked, 'A');
  assert.equal(win.picks.outside, 'D');
  assert.equal(win.picks.second, undefined, 'later own picks do not leak into a prefix forecast');
  assert.deepEqual(picks, { locked: 'C', outside: 'D', second: 'B' });
  const next = createTreeModel(data, { team: 'A', picks: win.picks, overview: true });
  assert.equal(next.games.length, 3, 'applying a path does not remove its weeks from the overview');
  assert.equal(next.key, model.key, 'own control picks do not invalidate external-root raw samples');
  const all = [model.node()];
  for (let index = 0; index < all.length; index++) all.push(...model.children(all[index]));
  assert.equal(all.length, 15); assert.equal(all.filter(node => !node.nextGame).length, 8);
});

test('branch probabilities use full outcome mass and cumulative likelihood multiplies path only', () => {
  const data = season();
  data.games.find(game => game.id === 'first').homeWinProbability = 0.8;
  data.games.find(game => game.id === 'first').tieProbability = 0.01;
  data.games.find(game => game.id === 'second').homeWinProbability = 0.7;
  data.games.find(game => game.id === 'second').tieProbability = 0.02;
  const model = createTreeModel(data, { team: 'A', picks: { locked: 'A', outside: 'D' } });
  const root = model.node();
  const [win, loss, tie] = model.children(root, { includeTie: true });
  assert.ok(Math.abs(win.branchProbability - 0.198) < 1e-12);
  assert.ok(Math.abs(loss.branchProbability - 0.792) < 1e-12);
  assert.equal(tie.branchProbability, 0.01);
  assert.ok(Math.abs(win.branchProbability + loss.branchProbability + tie.branchProbability - 1) < 1e-12);
  const [secondWin] = model.children(win);
  assert.ok(Math.abs(secondWin.cumulativeProbability - 0.198 * 0.98 * 0.7) < 1e-12);
  assert.equal(model.node().cumulativeProbability, 1, 'the probability of existing global assumptions is not charged again');
  assert.equal(model.children(root).length, 2);
  assert.ok(Math.abs(model.children(root).reduce((sum, child) => sum + child.branchProbability, 0) - 0.99) < 1e-12);
});

test('neutral fallback probabilities are consistent with the game model', () => {
  const data = season();
  const game = { id: 'neutral', home: 'A', away: 'B', neutral: true, tieProbability: 0.02 };
  assert.ok(Math.abs(outcomeProbability(data, game, 'A') - 0.49) < 1e-8);
  assert.ok(Math.abs(outcomeProbability(data, game, 'B') - 0.49) < 1e-8);
  assert.equal(outcomeProbability(data, game, 'tie'), 0.02);
});

test('conflicting finals, locked results, bad outcomes and non-prefix paths are rejected', () => {
  const data = season();
  assert.deepEqual(normalizeTreePicks(data, { final: 'A', locked: 'C' }), { locked: 'C' });
  assert.throws(() => normalizeTreePicks(data, { final: 'B' }), /cannot be changed/);
  assert.throws(() => normalizeTreePicks(data, { missing: 'A' }), /Unknown/);
  const model = createTreeModel(data, { team: 'A', picks: { locked: 'C' } });
  assert.throws(() => model.node([{ gameId: 'locked', winner: 'A' }]), /already locked/);
  assert.throws(() => model.node([{ gameId: 'final', winner: 'B' }]), /Final game/);
  assert.throws(() => model.node([{ gameId: 'second', winner: 'A' }]), /in order/);
  assert.throws(() => model.node([{ gameId: 'first', winner: 'C' }]), /Invalid winner/);
  assert.throws(() => model.node([{ gameId: 'outside', winner: 'C' }]), /in order/);
});

test('stacked one-in-a-billion paths receive the full conditional sample, never surviving baseline samples', () => {
  const data = season();
  const model = createTreeModel(data, { team: 'A', picks: { locked: 'C', outside: 'D' } });
  const [win] = model.children(model.node());
  const [winWin, winLose] = model.children(win);
  assert.ok(winWin.cumulativeProbability < 1.1e-9 && winWin.cumulativeProbability > 0.9e-9);
  const sampler = createTreeSampler(model, winWin.path);
  sampler.run(200, 'bye');
  const result = sampler.run(312, 'bye');
  assert.equal(result.iterations, 512);
  assert.equal(result.expectedWins, 3, 'one real win and two forced wins in every simulation');
  assert.equal(result.interval.samples, 512);
  const direct = createSimulator(data, { picks: winWin.picks, focusTeam: 'A', seed: model.seed, trackImpacts: false }).run(512);
  const row = direct.teams.find(team => team.id === 'A');
  assert.equal(result.probability, row.bye);
  assert.deepEqual(result.seedSummary.seeds, row.seeds);
  assert.equal(createTreeSampler(model, winLose.path).run(512).expectedWins, 2);
  assert.equal(sampler.summary('division').iterations, 512, 'changing goals reuses all samples');
  assert.equal(model.children(winWin).length, 0);
});

test('every node summarizes the modal overall seed, including missing the playoffs', () => {
  const out = summarizeSeeds([0.02, 0.03, 0.05, 0.1, 0.1, 0.1, 0.1]);
  assert.equal(out.mode.label, 'Miss playoffs');
  assert.equal(out.mode.seed, null);
  assert.equal(out.mode.probability, 0.5);
  const seeded = summarizeSeeds([0.02, 0.61, 0.03, 0.04, 0.05, 0.05, 0]);
  assert.equal(seeded.mode.seed, 2);
  assert.equal(seeded.mode.probability, 0.61);
  assert.equal(summarizeSeeds([0.5, 0.5, 0, 0, 0, 0, 0]).modes.length, 2);
  assert.throws(() => summarizeSeeds([1, 1, 0, 0, 0, 0, 0]), /exceed/);
});

test('preseason tree construction stays lazy through all 17 games', () => {
  const data = season();
  data.games = Array.from({ length: 17 }, (_, index) => ({ id: `week-${index + 1}`, week: index + 1,
    status: 'scheduled', home: 'A', away: index % 2 ? 'B' : 'C', homeWinProbability: 0.6, tieProbability: 0.003 }));
  const model = createTreeModel(data, { team: 'A' });
  let node = model.node(), constructed = 1;
  for (let index = 0; index < 17; index++) {
    const children = model.children(node);
    assert.equal(children.length, 2);
    assert.equal(children[0].depth, index + 1);
    assert.equal(Object.hasOwn(children[0], 'children'), false, 'descendant arrays are never recursively allocated');
    constructed += children.length;
    node = children[0];
  }
  assert.equal(constructed, 35);
  assert.equal(model.children(node).length, 0);
});

test('cache keys distinguish snapshot, main picks, team and complete path; LRU is bounded', () => {
  const data = season();
  const a = createTreeModel(data, { team: 'A', picks: { locked: 'C', outside: 'D' } });
  const b = createTreeModel(data, { team: 'A', picks: { outside: 'D', locked: 'C' } });
  assert.equal(a.key, b.key);
  assert.notEqual(a.key, createTreeModel(data, { team: 'A', picks: { locked: 'A', outside: 'D' } }).key);
  assert.notEqual(a.key, createTreeModel(data, { team: 'B', picks: { locked: 'C', outside: 'D' } }).key);
  const changed = structuredClone(data); changed.games[2].homeWinProbability = 0.4;
  assert.notEqual(a.key, createTreeModel(changed, { team: 'A', picks: a.basePicks }).key);
  const [win, loss] = a.children(a.node());
  assert.notEqual(win.key, loss.key);
  const cache = createTreeCache(2);
  const first = cache.get('one', () => ({ samples: 12 }));
  cache.get('two', () => ({}));
  assert.equal(cache.get('one'), first);
  cache.get('three', () => ({}));
  assert.equal(cache.size, 2);
  assert.equal(cache.get('two'), undefined);
});

test('live probability refresh preserves the exact explored path under unchanged main picks', () => {
  const data = season(), picks = { locked: 'C', outside: 'D' };
  const previous = createTreeModel(data, { team: 'A', picks });
  const path = previous.children(previous.children(previous.node())[0])[0].path;
  const updated = structuredClone(data);
  updated.games.find(game => game.id === 'first').homeWinProbability = 0.4;
  updated.games.find(game => game.id === 'first').status = 'in_progress';
  updated.liveAsOf = '2026-12-08T20:45:00Z';
  const next = createTreeModel(updated, { team: 'A', picks: { outside: 'D', locked: 'C' } });
  const result = reconcileTreePath(previous, next, path);
  assert.equal(result.reason, 'preserved');
  assert.deepEqual(result.path, path);
  assert.equal(result.notice, '');
  assert.notEqual(next.node(result.path).cumulativeProbability, previous.node(path).cumulativeProbability);
  assert.notEqual(next.node(result.path).key, previous.node(path).key, 'new odds require new samples without changing the chosen path');
});

test('matching finals are absorbed while the remaining explored path and its likelihood are preserved', () => {
  const data = season(), picks = { locked: 'C' };
  const previous = createTreeModel(data, { team: 'A', picks });
  const path = [{ gameId: 'first', winner: 'A' }, { gameId: 'second', winner: 'A' }];
  const updated = structuredClone(data);
  Object.assign(updated.games.find(game => game.id === 'first'), { status: 'final', homeScore: 10, awayScore: 24 });
  const next = createTreeModel(updated, { team: 'A', picks });
  const result = reconcileTreePath(previous, next, path);
  assert.equal(result.reason, 'finals');
  assert.equal(result.removed, 1);
  assert.deepEqual(result.path.map(step => step.gameId), ['second']);
  assert.match(result.notice, /remaining path is preserved/);
  assert.equal(next.node(result.path).cumulativeProbability, 0.00001, 'the now-observed first win is no longer charged as a future event');
  Object.assign(updated.games.find(game => game.id === 'second'), { status: 'final', homeScore: 28, awayScore: 17 });
  const allFinal = reconcileTreePath(previous, createTreeModel(updated, { team: 'A', picks }), path);
  assert.equal(allFinal.path.length, 0);
  assert.match(allFinal.notice, /All explored results are now confirmed/);
});

test('a final result conflicting with a branch resets to Start with an explicit explanation', () => {
  const data = season(), picks = { locked: 'C' };
  const previous = createTreeModel(data, { team: 'A', picks });
  const updated = structuredClone(data);
  const game = updated.games.find(candidate => candidate.id === 'first');
  Object.assign(game, { status: 'final', homeScore: 24, awayScore: 10 });
  const path = [{ gameId: 'first', winner: 'A' }, { gameId: 'second', winner: 'A' }];
  const conflict = reconcileTreePath(previous, createTreeModel(updated, { team: 'A', picks }), path);
  assert.equal(conflict.reason, 'conflict');
  assert.deepEqual(conflict.path, []);
  assert.match(conflict.notice, /Week 3 finished with a D win/);
  assert.match(conflict.notice, /returned to Start/);
  game.homeScore = game.awayScore = 17;
  const tie = reconcileTreePath(previous, createTreeModel(updated, { team: 'A', picks }), path);
  assert.match(tie.notice, /finished with a tie/);
  const matchingTie = reconcileTreePath(previous, createTreeModel(updated, { team: 'A', picks }), [{ gameId: 'first', winner: 'tie' }, path[1]]);
  assert.equal(matchingTie.reason, 'finals');
  assert.equal(matchingTie.path[0].gameId, 'second');
});

test('effective unfinished main picks allow settled assumptions to disappear without losing tree focus', () => {
  const data = season(), picks = { locked: 'C', outside: 'D' };
  const previous = createTreeModel(data, { team: 'A', picks });
  const path = [{ gameId: 'first', winner: 'A' }];
  const updated = structuredClone(data);
  const locked = updated.games.find(game => game.id === 'locked');
  Object.assign(locked, { status: 'final', homeScore: 14, awayScore: 17 });
  let next = createTreeModel(updated, { team: 'A', picks: { outside: 'D' } });
  const matching = reconcileTreePath(previous, next, path);
  assert.equal(matching.path[0].gameId, 'first');
  assert.equal(matching.notice, '');
  Object.assign(locked, { homeScore: 24, awayScore: 17 });
  next = createTreeModel(updated, { team: 'A', picks: { outside: 'D' } });
  const contrary = reconcileTreePath(previous, next, path);
  assert.equal(contrary.path[0].gameId, 'first');
  assert.match(contrary.notice, /confirmed final replaced a different main pick/);
});

test('changed main assumptions or game order reset the tree instead of applying a non-prefix path', () => {
  const data = season(), picks = { locked: 'C', outside: 'D' };
  const previous = createTreeModel(data, { team: 'A', picks });
  const path = [{ gameId: 'first', winner: 'A' }];
  const changedPicks = createTreeModel(data, { team: 'A', picks: { locked: 'C', outside: 'C' } });
  const assumptionChange = reconcileTreePath(previous, changedPicks, path);
  assert.equal(assumptionChange.reason, 'picks');
  assert.deepEqual(assumptionChange.path, []);
  assert.match(assumptionChange.notice, /main picks changed/);
  const updated = structuredClone(data);
  updated.games.find(game => game.id === 'second').week = 2;
  const reordered = reconcileTreePath(previous, createTreeModel(updated, { team: 'A', picks }), path);
  assert.equal(reordered.reason, 'schedule');
  assert.match(reordered.notice, /remaining game order changed/);
  assert.deepEqual(reconcileTreePath(previous, createTreeModel(data, { team: 'B', picks }), path).path, []);
});

function waitFor(check, milliseconds = 5000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => check() ? resolve() : Date.now() - started > milliseconds ? reject(new Error('Runner timed out')) : setTimeout(poll, 1);
    poll();
  });
}

test('runner gives every visible branch its own N, retains accumulation, and ignores obsolete generations', async () => {
  const data = season(), picks = { locked: 'C', outside: 'D' };
  const model = createTreeModel(data, { team: 'A', picks });
  const nodes = [model.node(), ...model.children(model.node())];
  const messages = [];
  const runner = createTreeRunner(message => messages.push(message), { initialSamples: 20, batchSize: 4, cacheLimit: 2 });
  try {
    runner.handle({ type: 'configure', generation: 1, data, picks, team: 'A', metric: 'bye' });
    runner.handle({ type: 'request', generation: 1, nodes: nodes.map(node => ({ path: node.path })) });
    await waitFor(() => nodes.every(node => messages.some(message => message.type === 'node' && message.nodeId === node.id && message.state === 'complete')));
    for (const node of nodes) {
      const result = messages.findLast(message => message.nodeId === node.id && message.type === 'node').result;
      assert.equal(result.iterations, 20);
      assert.equal(result.interval.samples, 20);
    }
    assert.ok(runner.state().cached <= 2);
    const before = messages.length;
    runner.handle({ type: 'configure', generation: 2, data, picks, team: 'A', metric: 'division' });
    runner.handle({ type: 'request', generation: 1, nodes: [{ path: nodes[1].path }] });
    assert.equal(runner.state().queued, 0);
    runner.handle({ type: 'request', generation: 2, nodes: [{ path: nodes[2].path }] });
    await waitFor(() => messages.slice(before).some(message => message.type === 'node' && message.state === 'complete'));
    const latest = messages.findLast(message => message.type === 'node');
    assert.equal(latest.generation, 2);
    assert.equal(latest.result.metric, 'division');
    assert.equal(latest.result.iterations, 20);
  } finally { runner.destroy(); }
});

test('runner queue stays bounded and focus cancellation removes hidden work', async () => {
  const data = season(), model = createTreeModel(data, { team: 'A', picks: { locked: 'C' } });
  const messages = [];
  const runner = createTreeRunner(message => messages.push(message), { initialSamples: 20, batchSize: 2, maxQueue: 2 });
  try {
    runner.handle({ type: 'configure', generation: 10, data, picks: { locked: 'C' }, team: 'A' });
    runner.handle({ type: 'pause', generation: 10 });
    runner.handle({ type: 'request', generation: 10, nodes: [model.node(), ...model.children(model.node())].map(node => ({ path: node.path })) });
    assert.equal(runner.state().queued, 2);
    assert.ok(messages.some(message => message.type === 'error' && /queue is full/.test(message.message)));
    runner.handle({ type: 'visible', generation: 10, nodeIds: ['W'] });
    assert.equal(runner.state().queued, 1);
    runner.handle({ type: 'resume', generation: 10 });
    await waitFor(() => messages.some(message => message.nodeId === 'W' && message.state === 'complete'));
    assert.equal(messages.filter(message => message.nodeId === 'root' && message.type === 'node').length, 0);
    assert.equal(runner.state().queued, 0);
  } finally { runner.destroy(); }
});

test('live reconfiguration preserves an explicit tree pause until the user resumes', async () => {
  const data = season(), picks = { locked: 'C' };
  const messages = [];
  const runner = createTreeRunner(message => messages.push(message), { initialSamples: 8, batchSize: 2 });
  try {
    runner.handle({ type: 'configure', generation: 1, data, picks, team: 'A' });
    runner.handle({ type: 'pause', generation: 1 });
    const updated = structuredClone(data);
    updated.games.find(game => game.id === 'first').homeWinProbability = 0.2;
    runner.handle({ type: 'configure', generation: 2, data: updated, picks, team: 'A', paused: true });
    runner.handle({ type: 'request', generation: 2, nodes: [{ path: [{ gameId: 'first', winner: 'A' }] }] });
    assert.equal(runner.state().paused, true);
    assert.equal(runner.state().queued, 1);
    assert.equal(messages.filter(message => message.type === 'node').length, 0);
    runner.handle({ type: 'resume', generation: 2 });
    await waitFor(() => messages.some(message => message.nodeId === 'W' && message.state === 'complete'));
    assert.equal(messages.findLast(message => message.type === 'node').result.iterations, 8);
  } finally { runner.destroy(); }
});

test('futures updates reprice division, preserving simulated bye odds, cached samples and paused state', async () => {
  const data = season();
  data.futures = { schemaVersion: 1, season: 2026,
    quotes: ['bye', 'division'].map(metric => ({ teamId: 'A', metric, probability: .3, quoteAsOf: '2026-12-05T18:00:00Z' })) };
  const messages = [];
  const runner = createTreeRunner(message => messages.push(message), { initialSamples: 8, batchSize: 4 });
  try {
    runner.handle({ type: 'configure', generation: 1, data, team: 'A', metric: 'bye', overview: true });
    runner.handle({ type: 'request', generation: 1, nodes: [{ path: [] }] });
    await waitFor(() => messages.some(message => message.type === 'node' && message.state === 'complete'));
    const first = messages.findLast(message => message.type === 'node').result;
    const simulated = createSimulator(data, { focusTeam: 'A', seed: 20261205 }).run(8).teams.find(team => team.id === 'A');
    assert.equal(first.iterations, 8); assert.equal(first.probability, simulated.bye);
    assert.equal(first.estimate.source, 'model'); assert.equal(first.interval.samples, 8);
    assert.equal(first.seedSummary.seeds[0], simulated.bye);
    assert.equal(first.estimates.division.source, 'market');
    assert.equal(first.estimates.division.probability, .3);
    assert.equal(first.estimates.division.interval, null);
    runner.handle({ type: 'pause', generation: 1 });
    runner.handle({ type: 'futures', generation: 1, futures: { ...data.futures,
      quotes: data.futures.quotes.map(quote => ({ ...quote, probability: .45 })) } });
    const updated = messages.findLast(message => message.type === 'node').result;
    assert.equal(updated.iterations, 8); assert.equal(updated.probability, simulated.bye);
    assert.equal(updated.seedSummary.seeds[0], simulated.bye);
    assert.equal(updated.estimates.division.probability, .45);
    assert.equal(runner.state().paused, true); assert.equal(runner.state().queued, 0);
  } finally { runner.destroy(); }
});

test('priority, repeated preview requests, and futures updates preserve active refinement jobs', async () => {
  const data = season();
  data.futures = { schemaVersion: 1, season: 2026,
    quotes: [{ teamId: 'A', metric: 'bye', probability: .3, quoteAsOf: '2026-12-05T18:00:00Z' }] };
  const model = createTreeModel(data, { team: 'A', overview: true });
  const [win, loss] = model.children(model.node()), messages = [];
  let releaseYield = null;
  const runner = createTreeRunner(message => messages.push(message), {
    initialSamples: 8, batchSize: 8,
    yieldTask: () => new Promise(resolve => { releaseYield = resolve; }),
  });
  const release = () => { const resume = releaseYield; releaseYield = null; resume?.(); };
  const latest = id => messages.findLast(message => message.type === 'node' && message.nodeId === id);
  try {
    runner.handle({ type: 'configure', generation: 1, data, team: 'A', metric: 'bye', overview: true, paused: true });
    runner.handle({ type: 'request', generation: 1, nodes: [{ path: win.path }] });
    runner.handle({ type: 'resume', generation: 1 });
    assert.equal(latest(win.id).result.iterations, 8);
    runner.handle({ type: 'pause', generation: 1 }); release();
    await new Promise(resolve => setTimeout(resolve, 0));

    runner.handle({ type: 'request', generation: 1, nodes: [{ path: win.path, refine: true }, { path: loss.path, refine: true }] });
    runner.handle({ type: 'resume', generation: 1 });
    const refining = latest(win.id);
    assert.equal(refining.result.iterations, 16);
    assert.equal(refining.state, 'running');
    assert.ok(refining.target >= 50008, 'Refine has a higher target than the eight-sample preview');
    runner.handle({ type: 'pause', generation: 1 });

    runner.handle({ type: 'futures', generation: 1, futures: { ...data.futures,
      quotes: [{ ...data.futures.quotes[0], probability: .45 }] } });
    assert.equal(latest(win.id).result.iterations, 16, 'repricing does not consume or discard samples');
    assert.equal(runner.state().paused, true);
    runner.handle({ type: 'visible', generation: 1, nodeIds: [win.id, loss.id] });
    // Round robin left Loss first after Win's batch. Reprioritization should
    // move Win first again without reconstructing either refinement job.
    runner.handle({ type: 'prioritize', generation: 1, nodeIds: [win.id, win.id, 'unknown', loss.id] });
    const ordinaryRequestStart = messages.length;
    runner.handle({ type: 'request', generation: 1, nodes: [{ path: win.path }, { path: loss.path }] });
    assert.equal(runner.state().queued, 2);
    assert.equal(messages.slice(ordinaryRequestStart).some(message => message.type === 'node' && message.state === 'complete'), false);
    runner.handle({ type: 'resume', generation: 1 }); release();
    await waitFor(() => latest(win.id)?.result.iterations === 24);
    assert.ok(latest(win.id).target >= 50008, 'the requested higher minimum survives; the adaptive precision target can change with new prices');
    assert.equal(latest(win.id).state, 'running');
    assert.equal(latest(loss.id), undefined, 'the requested priority was respected');

    runner.handle({ type: 'pause', generation: 1 });
    runner.handle({ type: 'prioritize', generation: 1, nodeIds: [loss.id] });
    runner.handle({ type: 'resume', generation: 1 }); release();
    await waitFor(() => latest(loss.id)?.result.iterations === 8);
    assert.ok(latest(loss.id).target >= 50000, 'even an unstarted Refine job retains its target after a repeated preview request');
    assert.equal(latest(loss.id).state, 'running');
    assert.equal(runner.state().queued, 2, 'priority never cancels other visible combinations');
  } finally { runner.destroy(); release(); }
});

test('exact rare path formatting never rounds a positive path likelihood to zero', () => {
  assert.equal(formatPathProbability(1), '100%');
  for (const probability of [1e-4, 1e-9, 1e-35]) {
    assert.notEqual(formatPathProbability(probability), '0%');
    assert.match(formatPathProbability(probability), /[1-9]/);
  }
  assert.equal(TREE_INITIAL_SAMPLES, 20000);
});
