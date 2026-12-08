import test from 'node:test';
import assert from 'node:assert/strict';
import { createTreeModel, terminalPathInputKey, publishedPathStructureKey } from '../tree.mjs';
import { snapshotKey } from '../leverage.mjs';
import { projectPrecomputedPaths, terminalPathNodes, PATH_CACHE_SCHEMA_VERSION } from '../path-cache.mjs';
import { createSimulator, normalCDF } from '../engine.mjs';
import { applyFirstSeedCalibration, firstSeedCalibrationKey, FIRST_SEED_CALIBRATION_VERSION } from '../first-seed.mjs';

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

function addInputKeys(data, payload) {
  payload.structureKey = publishedPathStructureKey(data);
  for (const entry of payload.teams) entry.terminalInputKey = terminalPathInputKey(data, entry.teamId);
  return payload;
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

test('new own-game market odds reuse exactly forced leaf samples and update only path likelihoods', () => {
  const { data, payload, model } = fixture(), samples = payload.iterationsPerPath;
  const originals = new Map();
  payload.teams[0].paths = terminalPathNodes(model).map(node => {
    const raw = createSimulator(data, { picks: node.picks, focusTeam: 'BUF', seed: payload.seed,
      trackImpacts: false }).run(samples);
    originals.set(node.id, raw);
    return { nodeId: node.id, row: raw.teams.find(row => row.id === 'BUF'), deepTiebreakCount: raw.deepTiebreakCount };
  });
  addInputKeys(data, payload);
  const current = { ...data, games: data.games.map(game => game.id === 'one'
    ? { ...game, homeWinProbability: .8, homeMargin: 7, tieProbability: .01, probabilitySource: 'kalshi' } : game) };
  const nextModel = createTreeModel(current, { team: 'BUF', overview: true });
  const results = projectPrecomputedPaths(current, payload, { team: 'BUF', metric: 'bye' });
  assert.ok(results);
  assert.equal(results.freshness, 'current');
  assert.equal(results.baselineResult, null);
  assert.equal(results.size, 4);
  for (const node of terminalPathNodes(nextModel)) {
    const direct = createSimulator(current, { picks: node.picks, focusTeam: 'BUF', seed: payload.seed,
      trackImpacts: false }).run(samples);
    assert.deepEqual(direct.teams, originals.get(node.id).teams,
      'forcing an own-game winner cancels its updated market and tie probabilities');
    const result = results.get(node.key);
    assert.equal(result.freshness, 'current');
    assert.equal(result.publishedPreview, false);
    assert.equal(result.cumulativeProbability, node.cumulativeProbability);
    assert.notEqual(node.cumulativeProbability, model.node(node.path).cumulativeProbability);
  }
});

test('a small unrelated market move offers dated published leaves only with explicit opt-in', () => {
  const { data, payload } = fixture();
  data.games.find(game => game.id === 'external').homeWinProbability = .6053536842229025;
  payload.snapshotKey = snapshotKey(data);
  addInputKeys(data, payload);
  // The actual IND–PHI quote move that invalidated all 32 saved Bills paths.
  const current = { ...data, games: data.games.map(game => game.id === 'external'
    ? { ...game, homeWinProbability: .6023335951940063 } : game) };
  assert.equal(projectPrecomputedPaths(current, payload, { team: 'BUF' }), null);
  const results = projectPrecomputedPaths(current, payload, { team: 'BUF', allowPublished: true });
  assert.ok(results);
  assert.equal(results.size, 4);
  assert.equal(results.freshness, 'published');
  assert.equal(results.asOf, payload.asOf);
  assert.equal(results.sourceSnapshotKey, payload.snapshotKey);
  assert.equal(results.baselineResult, null, 'an older unpicked baseline must never become a current forecast');
  let sampledEstimates = 0;
  for (const result of results.values()) {
    assert.equal(result.freshness, 'published');
    assert.equal(result.publishedPreview, true);
    assert.equal(result.asOf, payload.asOf);
    for (const estimate of Object.values(result.estimates)) if (!estimate.exact) {
      sampledEstimates++;
      assert.equal(estimate.source, 'published-model');
      assert.ok(!estimate.anchor);
    }
  }
  assert.ok(sampledEstimates > 0);
  assert.equal(projectPrecomputedPaths(current, payload, { team: 'BUF', allowPublished: true,
    picks: { one: 'BUF' } }), results, 'own picks select saved combinations immediately');
  assert.equal(projectPrecomputedPaths(current, payload, { team: 'BUF', allowPublished: true,
    picks: { external: 'KC' } }), null, 'additional external picks change every leaf conditional');
});

test('published previews never admit changed ratings, structure, ties, results or live scores', () => {
  const { data, payload } = fixture();
  addInputKeys(data, payload);
  for (const mutate of [
    value => { value.teams[0].rating += .1; },
    value => { value.model.homeFieldPoints = 2; },
    value => { value.games[0].week++; },
    value => { value.games[0].tieProbability = .02; },
    value => Object.assign(value.games[2], { status: 'final', homeScore: 24, awayScore: 17 }),
    value => Object.assign(value.games[2], { status: 'in_progress', live: { homeScore: 7, awayScore: 0 } }),
  ]) {
    const changed = structuredClone(data);
    changed.games[2].homeWinProbability = .51;
    mutate(changed);
    assert.equal(projectPrecomputedPaths(changed, payload, { team: 'BUF', allowPublished: true }), null);
  }
});

test('an own-game market fit reuses forced leaves with new likelihoods but never their old baseline', () => {
  const { data, payload } = fixture(), samples = payload.iterationsPerPath;
  data.model = { tieProbability: 0, homeFieldPoints: 1.5, spreadSigma: 13.5 };
  data.games = data.games.map(game => {
    let low = -10, high = 10;
    for (let i = 0; i < 60; i++) {
      const middle = (low + high) / 2;
      if (normalCDF(middle) < game.homeWinProbability) low = middle;
      else high = middle;
    }
    return { ...game, homeMargin: (low + high) / 2 * data.model.spreadSigma,
      probabilitySource: game.id === 'external' ? 'kalshi' : 'rating' };
  });
  const before = createTreeModel(data, { team: 'BUF', overview: true });
  const baseline = createSimulator(data, { seed: payload.seed, trackImpacts: false }).run(samples);
  const target = baseline.teams.find(row => row.id === 'BUF').bye - .03;
  data.futures = { schemaVersion: 1, season: data.season, capturedAt: data.generatedAt,
    source: { fetchedAt: data.generatedAt, status: 'ok' }, quotes: [{ teamId: 'BUF', metric: 'bye',
    probability: target, yesBid: target - .005, yesAsk: target + .005,
    quoteAsOf: data.generatedAt, status: 'active' }] };
  payload.snapshotKey = snapshotKey(data);
  payload.baseline = baseline;
  const originals = new Map();
  payload.teams[0].paths = terminalPathNodes(before).map(node => {
    const result = createSimulator(data, { picks: node.picks, focusTeam: 'BUF', seed: payload.seed,
      trackImpacts: false }).run(samples);
    originals.set(node.id, result);
    return { nodeId: node.id, row: result.teams.find(row => row.id === 'BUF'),
      deepTiebreakCount: result.deepTiebreakCount };
  });
  // This test isolates cache invariance from optimizer acceptance. Replay a
  // structurally valid one-point plan, then compare its actual season samples.
  const pointOffset = -1;
  const gameAdjustments = data.games.filter(game => game.id !== 'external').map(game => {
    const homeMargin = game.homeMargin + (game.home === 'BUF' ? pointOffset : -pointOffset);
    return { gameId: game.id, home: game.home, away: game.away,
      original: { homeWinProbability: game.homeWinProbability, homeMargin: game.homeMargin },
      fitted: { homeWinProbability: normalCDF(homeMargin / data.model.spreadSigma), homeMargin } };
  });
  const fitted = applyFirstSeedCalibration(data, { version: FIRST_SEED_CALIBRATION_VERSION,
    key: firstSeedCalibrationKey(data, { team: 'BUF', seed: payload.seed }), sourceKey: payload.snapshotKey,
    focusTeam: 'BUF', seed: payload.seed, target, pointOffset, status: 'accepted',
    changedGameIds: gameAdjustments.map(entry => entry.gameId), gameAdjustments });
  assert.ok(fitted);
  assert.notEqual(snapshotKey(fitted), payload.snapshotKey, 'the fixture must actually move the game model');
  const after = createTreeModel(fitted, { team: 'BUF', overview: true });
  const result = projectPrecomputedPaths(fitted, payload, { team: 'BUF' });
  assert.ok(result, 'the complete forced paths remain valid');
  assert.equal(result.baselineResult, null, 'the unpicked model changed and must be recomputed');
  assert.equal(result.size, 4);
  for (const node of terminalPathNodes(after)) {
    const oldNode = terminalPathNodes(before).find(old => old.id === node.id);
    const direct = createSimulator(fitted, { picks: node.picks, focusTeam: 'BUF', seed: payload.seed,
      trackImpacts: false }).run(samples);
    assert.deepEqual(direct.teams, originals.get(node.id).teams,
      'every sampled team outcome is unchanged when all fitted games are forced');
    assert.equal(result.has(oldNode.key), false);
    assert.equal(result.get(node.key).nodeKey, node.key);
    assert.equal(result.get(node.key).cumulativeProbability, node.cumulativeProbability);
    assert.notEqual(node.cumulativeProbability, oldNode.cumulativeProbability);
    assert.equal(result.get(node.key).estimates.bye.probability, direct.teams.find(row => row.id === 'BUF').bye);
  }
  assert.equal(projectPrecomputedPaths(fitted, payload, { team: 'BUF', picks: { external: 'KC' } }), null);
  for (const mutate of [
    value => { value.teams[0].rating += .1; },
    value => { value.games.find(game => game.id === 'external').homeWinProbability = .55; },
    value => { value.games[0].tieProbability = .01; },
    value => Object.assign(value.games[0], { status: 'final', homeScore: 24, awayScore: 17 }),
    value => Object.assign(value.games[0], { probabilitySource: 'kalshi', homeWinProbability: .9 }),
    value => { value.model.firstSeedCalibration.focusTeam = 'NE'; },
    value => { value.model.firstSeedCalibration.key += ':stale'; },
  ]) {
    const changed = structuredClone(fitted); mutate(changed);
    assert.equal(projectPrecomputedPaths(changed, payload, { team: 'BUF' }), null,
      'the own-game exception must not admit unrelated or obsolete inputs');
  }
});
