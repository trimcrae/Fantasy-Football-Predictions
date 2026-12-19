import test from 'node:test';
import assert from 'node:assert/strict';
import { createTreeModel } from '../tree.mjs';
import { selectedOutcomeSummary } from '../tree-ui.mjs';
import { createPathProbabilities, conditionalPathProbability, compatiblePath, cycleRowPick,
  relevantPathGoal } from '../path-probability.mjs';

const close = (actual, expected, epsilon = 1e-12) => assert.ok(Math.abs(actual - expected) <= epsilon, `${actual} != ${expected}`);
function modelOf(probabilities = [.6, .7, .8, .4], picks = {}, ties = []) {
  const data = { season: 2026, teams: [{ id: 'BUF', rating: 0 }, { id: 'MIA', rating: 0 }],
    model: { homeFieldPoints: 0, spreadSigma: 13, tieProbability: 0 },
    games: probabilities.map((p, index) => ({ id: `g${index + 1}`, week: index + 1,
      home: 'BUF', away: 'MIA', status: 'scheduled', homeWinProbability: p, tieProbability: ties[index] || 0 })) };
  return createTreeModel(data, { team: 'BUF', picks, overview: true });
}
function path(model, letters) {
  return model.node([...letters].map((outcome, index) => ({ gameId: model.games[index].id,
    winner: outcome === 'W' ? 'BUF' : outcome === 'L' ? 'MIA' : 'tie' })));
}
function leaves(model) {
  let nodes = [model.node()];
  for (let depth = 0; depth < model.games.length; depth++) nodes = nodes.flatMap(node => model.children(node));
  return nodes;
}

test('nonconsecutive picks condition every combination without changing earlier open prefixes', () => {
  const model = modelOf([.6, .7, .8, .4], { g2: 'BUF', g4: 'MIA' });
  const context = createPathProbabilities(model);
  close(context.forNode(path(model, 'W')).probability, .6);
  close(context.forNode(path(model, 'WW')).probability, .6);
  close(context.forNode(path(model, 'WWLL')).probability, .6 * .2);
  close(context.forNode(path(model, 'LWWL')).probability, .4 * .8);
  close(context.conditionProbability, .7 * .6);
  close(leaves(model).reduce((sum, node) => sum + context.forNode(node).probability, 0), 1);
  assert.equal(context.forNode(path(model, 'WL')).compatible, false);
  assert.equal(context.forNode(path(model, 'WL')).probability, 0);
  assert.equal(compatiblePath(path(model, 'W'), model.selectionPicks), true);
  assert.equal(compatiblePath(path(model, 'WWLW'), model.selectionPicks), false);
});

test('all picked games give exactly one matching full combination with a 100% chance', () => {
  const model = modelOf([.6, .7, .8], { g1: 'MIA', g2: 'BUF', g3: 'MIA' });
  const context = createPathProbabilities(model), result = context.forNode(path(model, 'LWL'));
  assert.equal(result.probability, 1); assert.equal(result.logProbability, 0);
  assert.equal(result.compatible, true); assert.equal(result.forced, false);
  for (const node of leaves(model)) assert.equal(context.forNode(node).probability, node.id === 'LWL' ? 1 : 0);
  assert.equal(context.forOutcome('g1', 'BUF'), 0);
  assert.equal(context.forOutcome('g1', 'MIA'), 1);
});

test('rare selected outcomes can underflow jointly without corrupting conditional chances', () => {
  const picks = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`g${i + 1}`, 'BUF']));
  const model = modelOf([...Array(16).fill(1e-30), .7], picks), context = createPathProbabilities(model);
  assert.equal(context.conditionProbability, 0);
  assert.equal(context.conditionUnderflow, true);
  assert.equal(Number.isFinite(context.conditionLogProbability), true);
  assert.equal(context.forced, false, 'numerical underflow is distinct from a true zero-probability assumption');
  close(context.forNode(path(model, 'W'.repeat(17))).probability, .7);
  close(context.forNode(path(model, 'W'.repeat(16) + 'L')).probability, .3);
});

test('zero-probability picks are explicitly forced and never produce division by zero', () => {
  const model = modelOf([0, .65], { g1: 'BUF' }), context = createPathProbabilities(model);
  assert.equal(context.forced, true);
  assert.deepEqual(context.zeroProbabilityPicks, ['g1']);
  assert.equal(context.conditionProbability, 0); assert.equal(context.conditionUnderflow, false);
  assert.equal(context.conditionLogProbability, -Infinity);
  close(context.forNode(path(model, 'WW')).probability, .65);
  close(context.forNode(path(model, 'WL')).probability, .35);
  assert.equal(context.forNode(path(model, 'LW')).probability, 0);
  const allPicked = createPathProbabilities(model, { picks: { g1: 'BUF', g2: 'MIA' } });
  assert.equal(allPicked.forNode(path(model, 'WL')).probability, 1);
});

test('positive but unrepresentably small unpicked paths retain a finite log probability', () => {
  const model = modelOf([1e-200, 1e-200]), result = conditionalPathProbability(model, path(model, 'WW'));
  assert.equal(result.probability, 0); assert.equal(result.underflow, true);
  assert.equal(result.compatible, true); assert.equal(result.forced, false);
  close(result.logProbability, 2 * Math.log(1e-200));
});

test('unpicked tie mass stays outside the binary tree instead of being renormalized away', () => {
  const model = modelOf([.6, .7], {}, [.1, .2]), context = createPathProbabilities(model);
  close(context.forNode(path(model, 'WW')).probability, .9 * .6 * .8 * .7);
  close(leaves(model).reduce((sum, node) => sum + context.forNode(node).probability, 0), .72);
  close(context.binaryMass, .72); close(context.omittedTieMass, .28);
  close(context.forOutcome('g1', 'tie'), .1);
  const picked = createPathProbabilities(model, { picks: { g1: 'BUF' } });
  close(picked.binaryMass, .8); close(picked.omittedTieMass, .2);
  close(leaves(model).reduce((sum, node) => sum + picked.forNode(node).probability, 0), .8);
  assert.equal(picked.forOutcome('g1', 'tie'), 0);
});

test('a picked tie grays every complete binary combination but remains a valid selected outcome', () => {
  const model = modelOf([.6, .7], { g2: 'tie' }, [.1, .2]), context = createPathProbabilities(model);
  close(context.forNode(path(model, 'W')).probability, .54);
  assert.equal(context.forNode(path(model, 'W')).compatible, true, 'the later tie does not contradict this prefix');
  for (const node of leaves(model)) {
    assert.equal(context.forNode(node).compatible, false); assert.equal(context.forNode(node).probability, 0);
  }
  close(context.forNode(path(model, 'WT')).probability, .54);
  assert.equal(context.binaryMass, 0); assert.equal(context.omittedTieMass, 1);
  assert.equal(context.forOutcome('g2', 'tie'), 1);
});

test('outside picks condition the metadata and preserve independent own-team path chances', () => {
  const base = modelOf([.6]);
  const data = { ...base.data, teams: [...base.data.teams, { id: 'LA' }, { id: 'SEA' }],
    games: [...base.data.games, { id: 'outside', week: 2, home: 'LA', away: 'SEA', status: 'scheduled',
      homeWinProbability: .01, tieProbability: 0 }] };
  const model = createTreeModel(data, { team: 'BUF', overview: true, picks: { outside: 'LA' } });
  const context = createPathProbabilities(model);
  close(context.conditionProbability, .01); close(context.forNode(path(model, 'W')).probability, .6);
  assert.equal(context.binaryMass, 1); assert.equal(context.omittedTieMass, 0);
  assert.throws(() => context.forNode([{ gameId: 'outside', winner: 'LA' }]), /tree schedule/);
});

test('each path uses its own Week 18 starter status, including rival picks and the separate tie chance', () => {
  // T0 leads T4 by half a game. Only a T0 win and T4 loss in Week 17 clinch the bye.
  const teams = Array.from({ length: 32 }, (_, i) => ({ id: `T${i}`, conference: i < 16 ? 'AFC' : 'NFC',
    division: `D${Math.floor(i / 4)}`, rating: 0 }));
  const ring = teams.map(t => t.id), games = [];
  for (let week = 2; week <= 18; week++) {
    for (let i = 0; i < 16; i++) {
      // The finale pairs division rivals in the same conference.
      const home = week === 18 ? teams[2 * i].id : ring[i];
      const away = week === 18 ? teams[2 * i + 1].id : ring[31 - i];
      const favorite = [home, away].find(id => id === 'T0' || id === 'T4');
      const winner = week > 2 ? favorite : favorite === 'T4' ? (favorite === home ? away : home) : null;
      games.push({ id: `w${week}-${i}`, home, away, week, homeWinProbability: week === 18 ? .8 : .6,
        probabilitySource: 'rating', tieProbability: week === 18 ? .01 : 0,
        ...(week >= 17 ? { status: 'scheduled' } : { status: 'final', homeScore: winner === home ? 21 : 10,
          awayScore: winner === away ? 21 : 10 }) });
    }
    ring.splice(1, 0, ring.pop());
  }
  const data = { season: 2026, teams, games, model: { byeRestPoints: 9.6, spreadSigma: 13 } };
  const rival = games.find(g => g.week === 17 && [g.home, g.away].includes('T4'));
  const withPicks = picks => createTreeModel(data, { team: 'T0', overview: true, picks });
  const model = withPicks({ [rival.id]: 'T28' }), [first, last] = model.games;
  const [win, loss] = model.children(model.node());
  const [ww, wl] = model.children(win), [lw] = model.children(loss);
  const resting = ww.branchProbability, playing = .8 * .99;
  assert.ok(resting < playing);
  close(lw.branchProbability, playing);
  close(resting + wl.branchProbability, .99);
  const context = createPathProbabilities(model);
  close(context.forNode(ww).probability, .6 * resting);
  close(context.forNode(lw).probability, .4 * playing);
  close(context.forNode(wl).probability, .6 * (.99 - resting));
  close(leaves(model).reduce((sum, node) => sum + context.forNode(node).probability, 0), .99);
  const clinched = { ...model.selectionPicks, [first.id]: 'T0' };
  const locked = createPathProbabilities(model, { picks: clinched });
  close(locked.forOutcome(last, 'T0'), resting);
  close(locked.forNode(ww).probability, resting);
  close(locked.forNode(lw).probability, 0);
  const both = withPicks({ ...clinched, [last.id]: 'T0' });
  close(selectedOutcomeSummary(both).likelihood, .6 * resting);
  close(createPathProbabilities(both).forNode(ww).probability, 1);
  const contested = withPicks({ [first.id]: 'T0', [rival.id]: 'T4' });
  close(createPathProbabilities(contested).forOutcome(last, 'T0'), playing);
});

test('malformed paths and conflicting actual finals cannot enter a conditional calculation', () => {
  const model = modelOf([.6]), context = createPathProbabilities(model);
  assert.throws(() => createPathProbabilities(model, { picks: { unknown: 'BUF' } }), /Unknown/);
  assert.throws(() => context.forNode([{ gameId: 'g1', winner: 'XX' }]), /Invalid/);
  assert.throws(() => context.forNode([{ gameId: 'g1', winner: 'BUF' }, { gameId: 'g1', winner: 'BUF' }]), /unique/);
  const finalized = { ...model.data, games: [{ ...model.games[0], status: 'final', homeScore: 20, awayScore: 10 }] };
  const finalModel = createTreeModel(finalized, { team: 'BUF', overview: true });
  assert.equal(createPathProbabilities(finalModel, { picks: { g1: 'BUF' } }).conditionProbability, 1);
  assert.throws(() => createPathProbabilities(finalModel, { picks: { g1: 'MIA' } }), /Final result/);
});

test('row pick cycling follows the team for home and away games without mutating other selections', () => {
  for (const game of [{ id: 'g1', home: 'BUF', away: 'MIA' }, { id: 'g1', home: 'MIA', away: 'BUF' }]) {
    const original = { another: 'SEA' };
    const win = cycleRowPick(game, 'BUF', original), loss = cycleRowPick(game, 'BUF', win), open = cycleRowPick(game, 'BUF', loss);
    assert.deepEqual(win, { another: 'SEA', g1: 'BUF' });
    assert.deepEqual(loss, { another: 'SEA', g1: 'MIA' });
    assert.deepEqual(open, original); assert.deepEqual(original, { another: 'SEA' });
    assert.deepEqual(cycleRowPick(game, 'BUF', { ...original, g1: 'tie' }), original);
    assert.throws(() => cycleRowPick({ ...game, status: 'final' }, 'BUF', original), /unfinished/);
  }
});

test('goal ranking excludes championship even when it has the largest impact', () => {
  const result = { impacts: [{ gameId: 'g1', homeSamples: 1000, awaySamples: 1000,
    homePlayoff: .99, awayPlayoff: .98, homeDivision: .8, awayDivision: .65,
    homeBye: .6, awayBye: .2, homeChampion: .9, awayChampion: .01 }] };
  assert.equal(relevantPathGoal(result, { automaticGoal: 'champion' }), 'bye');
  assert.equal(relevantPathGoal(result, { automaticGoal: 'playoff' }), 'bye', 'current reliable allowed impacts outrank a fallback automatic goal');
  result.impacts[0].homeEstimates = { bye: { probability: .3 }, division: { probability: .9 } };
  result.impacts[0].awayEstimates = { bye: { probability: .25 }, division: { probability: .1 } };
  assert.equal(relevantPathGoal(result), 'division', 'projected calibrated impacts take precedence over raw cohort numbers');
});

test('goal ranking ignores locked and sparse impacts and uses direct futures before samples exist', () => {
  const result = { impacts: [{ gameId: 'g1', homeSamples: 1000, awaySamples: 1000, homeBye: .9, awayBye: .1 }],
    teams: [{ id: 'BUF', estimates: { playoff: { probability: .999, source: 'market', samples: 0 },
      division: { probability: .6, source: 'market', samples: 0 }, bye: { probability: .4, source: 'market', samples: 0 } } }] };
  assert.equal(relevantPathGoal(result, { teamId: 'BUF', picks: { g1: 'BUF' } }), 'division');
  result.impacts[0].awaySamples = 1;
  assert.equal(relevantPathGoal(result, { teamId: 'BUF' }), 'division');
  assert.equal(relevantPathGoal(null, { row: { playoff: 1, division: 1, bye: .8 } }), 'bye');
  assert.equal(relevantPathGoal(null, { row: { playoff: .8, division: .5, bye: .1 } }), 'playoff');
  assert.equal(relevantPathGoal(null, { row: { estimates: { bye: { probability: .4 } } } }), 'bye');
  assert.equal(relevantPathGoal(null, { automaticGoal: 'division' }), 'division');
  assert.equal(relevantPathGoal(null, { automaticGoal: 'champion' }), 'playoff');
});

test('compatible branch results can identify the goal while stable ties reuse existing ordering', () => {
  const branchResults = [{ metrics: { playoff: .9, division: .8, bye: .2 } },
    { metrics: { playoff: .8, division: .3, bye: .1 } },
    { compatible: false, metrics: { playoff: .01, division: .8, bye: .9 } }];
  assert.equal(relevantPathGoal(null, { branchResults }), 'division');
  assert.equal(relevantPathGoal(null, { branchResults: [
    { playoff: .8, division: .8, bye: .8 }, { playoff: .3, division: .3, bye: .3 }] }), 'playoff');
});
