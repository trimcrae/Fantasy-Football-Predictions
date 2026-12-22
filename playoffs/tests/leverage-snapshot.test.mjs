import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { publishedFirstSeedSnapshot } from '../first-seed.mjs';
import { createLeverageJob, projectLeverageResult, LEVERAGE_SCHEMA_VERSION, LEVERAGE_GOALS,
  leverageKey, scenarioKey, snapshotKey } from '../leverage.mjs';

const source = JSON.parse(readFileSync(new URL('../data/latest.json', import.meta.url), 'utf8'));
const cache = JSON.parse(readFileSync(new URL('../data/leverage.json', import.meta.url), 'utf8'));
// Before the shared fit existed the leverage cache used the unmodified league.
const shared = source.model.firstSeedProfiles?.version === 2
  ? publishedFirstSeedSnapshot(source, { seed: cache.seed }) : null;
const data = shared?.data || source;
const remaining = data.games.filter(game => game.status !== 'final');

test('published leverage cache matches the published model inputs and includes every remaining game', () => {
  if (shared) {
    assert.ok(shared.matched);
    assert.equal(shared.baseline.sourceKey, cache.snapshotKey);
    if (shared.baseline.result.iterations === cache.iterationsPerBranch)
      assert.deepEqual(cache.baseline.teams, shared.baseline.result.teams);
  }
  assert.equal(cache.schemaVersion, LEVERAGE_SCHEMA_VERSION);
  assert.equal(cache.season, data.season);
  assert.equal(cache.asOf, data.generatedAt);
  assert.equal(cache.snapshotKey, snapshotKey(data));
  assert.equal(cache.scenarioKey, scenarioKey(data, {}, cache.seed));
  assert.ok(Number.isFinite(Date.parse(cache.generatedAt)));
  assert.ok(Number.isInteger(cache.iterationsPerBranch) && cache.iterationsPerBranch >= 20000);
  assert.deepEqual(cache.games.map(game => game.gameId).sort(), remaining.map(game => game.id).sort());
  assert.equal(new Set(cache.games.map(game => game.gameId)).size, remaining.length);
  assert.equal(cache.baseline.iterations, cache.iterationsPerBranch);
  assert.equal(cache.baseline.teams.length, 32);
});

test('every published leverage endpoint has complete samples and uncertainty or a mathematical certificate', () => {
  for (const entry of cache.games) {
    const game = remaining.find(game => game.id === entry.gameId);
    assert.ok(game, `Cannot branch a final or unknown game: ${entry.gameId}`);
    assert.equal(entry.key, leverageKey(data, { gameId: game.id, seed: cache.seed }));
    assert.equal(entry.home, game.home);
    assert.equal(entry.away, game.away);
    assert.equal(entry.week, game.week);
    assert.equal(entry.iterationsPerBranch, cache.iterationsPerBranch);
    const projected = projectLeverageResult(data, entry, { baseline: cache.baseline });
    assert.equal(projected.rows.length, 2 * LEVERAGE_GOALS.length);
    for (const branch of [entry.raw.homeResult, entry.raw.awayResult]) {
      assert.equal(branch.iterations, cache.iterationsPerBranch);
      assert.equal(branch.teams.length, 2);
      for (const row of branch.teams) assert.equal(row.jointCounts.reduce((a, b) => a + b, 0), branch.iterations);
    }
    for (const teamId of [game.home, game.away]) {
      const rows = projected.rows.filter(row => row.teamId === teamId);
      assert.deepEqual(rows.map(row => row.goal).sort(), [...LEVERAGE_GOALS].sort());
      for (const row of rows) {
        assert.equal(row.gameId, game.id);
        assert.equal(row.week, game.week);
        assert.equal(row.atHome, teamId === game.home);
        assert.equal(row.opponentId, teamId === game.home ? game.away : game.home);
        assert.equal(row.winSamples, cache.iterationsPerBranch);
        assert.equal(row.loseSamples, cache.iterationsPerBranch);
        for (const [probability, interval, estimate] of [[row.ifWin, row.winInterval, row.winEstimate], [row.ifLose, row.loseInterval, row.loseEstimate]]) {
          assert.ok(probability >= 0 && probability <= 1);
          if (estimate.exact) {
            assert.equal(estimate.source, 'mathematical');
            assert.ok(probability === 0 || probability === 1);
            assert.equal(interval, null, 'a proof does not have Monte Carlo uncertainty');
            continue;
          }
          assert.equal(interval.samples, cache.iterationsPerBranch);
          assert.ok(interval.low >= 0 && interval.low <= probability + 1e-12);
          assert.ok(interval.high <= 1 && interval.high >= probability - 1e-12);
        }
        assert.ok(Math.abs(row.swing - (row.ifWin - row.ifLose)) < 1e-12);
        assert.ok(row.swingInterval.low <= row.swing && row.swingInterval.high >= row.swing);
      }
    }
  }
});

test('a saved game reproduces the browser engine’s direct forced win/loss calculation', () => {
  if (!cache.games.length) return;
  const entry = cache.games[0];
  const actual = createLeverageJob(data, { gameId: entry.gameId, seed: cache.seed }).run(cache.iterationsPerBranch);
  assert.deepEqual(projectLeverageResult(data, entry, { baseline: cache.baseline }).rows, actual.rows);
});
