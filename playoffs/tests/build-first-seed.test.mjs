import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFirstSeedProfiles, writeFirstSeedSnapshot } from '../build-first-seed.mjs';
import { snapshotKey } from '../leverage.mjs';

function fixture() {
  return { schemaVersion: 1, season: 2026, generatedAt: '2026-12-07T12:00:00Z',
    model: { homeFieldPoints: 1.5, spreadSigma: 13.5, tieProbability: 0 },
    teams: [
      { id: 'BUF', conference: 'AFC', division: 'East', rating: 1 },
      { id: 'NE', conference: 'AFC', division: 'East', rating: 0 },
      { id: 'GB', conference: 'NFC', division: 'North', rating: 1 },
      { id: 'CHI', conference: 'NFC', division: 'North', rating: 0 },
    ],
    games: [
      { id: 'a', week: 14, home: 'BUF', away: 'NE', status: 'scheduled', homeWinProbability: .6,
        probabilitySource: 'rating', probabilityAsOf: '2026-12-07T11:55:00Z' },
      { id: 'n', week: 14, home: 'GB', away: 'CHI', status: 'scheduled', homeWinProbability: .6,
        probabilitySource: 'rating', probabilityAsOf: '2026-12-07T11:55:00Z' },
    ] };
}

test('offline publication covers every team, shares unchanged baselines, and preserves source dates', async () => {
  const data = fixture(), original = structuredClone(data);
  const generatedAt = '2026-12-07T22:00:00Z', progress = [];
  const prepared = await buildFirstSeedProfiles(data, { workers: 1, seed: 42, generatedAt,
    onProgress: update => progress.push(update) });
  const profiles = prepared.model.firstSeedProfiles;
  assert.deepEqual(data, original, 'the builder does not mutate source inputs');
  assert.equal(prepared.generatedAt, data.generatedAt);
  assert.deepEqual(prepared.games, data.games, 'quote clocks and every game input remain unchanged');
  assert.equal(snapshotKey(prepared), snapshotKey(data));
  assert.equal(profiles.version, 1);
  assert.equal(profiles.generatedAt, generatedAt);
  assert.equal(profiles.sourceKey, snapshotKey(data));
  assert.deepEqual(profiles.teams.map(entry => entry.teamId), ['BUF', 'CHI', 'GB', 'NE']);
  assert.equal(profiles.baseline.result.iterations, 20000);
  assert.deepEqual(profiles.baseline.result.impacts, []);
  for (const entry of profiles.teams) {
    assert.equal(entry.calibration.focusTeam, entry.teamId);
    assert.equal(entry.calibration.sourceKey, profiles.sourceKey);
    assert.equal(entry.calibration.seed, 42);
    assert.deepEqual(entry.baseline, { sourceKey: profiles.sourceKey, seed: 42, shared: true });
  }
  assert.deepEqual(progress.map(update => update.completed), [1, 2, 3, 4]);
  assert.ok(progress.every(update => update.total === 4));
});

test('the bounded worker pool builds the same complete collection', async () => {
  const data = fixture();
  const prepared = await buildFirstSeedProfiles(data, { workers: 2, seed: 42 });
  const profiles = prepared.model.firstSeedProfiles;
  assert.equal(profiles.teams.length, data.teams.length);
  assert.equal(new Set(profiles.teams.map(entry => entry.teamId)).size, data.teams.length);
  assert.ok(profiles.teams.every(entry => entry.baseline.shared && entry.calibration.sourceKey === snapshotKey(data)));
  assert.equal(profiles.baseline.result.iterations, 20000);
});

test('failed serialization never replaces a published snapshot or leaves a temporary file', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'playoffs-first-seed-build-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'latest.json'), old = '{"published":true}\n';
  await writeFile(path, old);
  const invalid = {}; invalid.loop = invalid;
  await assert.rejects(writeFirstSeedSnapshot(path, invalid), /circular/i);
  assert.equal(await readFile(path, 'utf8'), old);
  assert.deepEqual(await readdir(directory), ['latest.json']);
  await writeFirstSeedSnapshot(path, { published: 'new' });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { published: 'new' });
});
