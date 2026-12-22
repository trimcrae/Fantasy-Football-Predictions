import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFirstSeedProfiles, writeFirstSeedSnapshot } from '../build-first-seed.mjs';
import { publishedFirstSeedSnapshot } from '../first-seed.mjs';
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

test('offline publication covers all teams in one baseline and preserves source dates', async () => {
  const data = fixture(), original = structuredClone(data);
  const generatedAt = '2026-12-07T22:00:00Z', progress = [];
  const prepared = await buildFirstSeedProfiles(data, { seed: 42, generatedAt,
    onProgress: update => progress.push(update) });
  const profiles = prepared.model.firstSeedProfiles;
  assert.deepEqual(data, original, 'the builder does not mutate source inputs');
  assert.equal(prepared.generatedAt, data.generatedAt);
  assert.deepEqual(prepared.games, data.games, 'quote clocks and every game input remain unchanged');
  assert.equal(snapshotKey(prepared), snapshotKey(data));
  assert.equal(profiles.version, 2);
  assert.equal(profiles.generatedAt, generatedAt);
  assert.equal(profiles.sourceKey, snapshotKey(data));
  assert.equal(profiles.teams, undefined);
  assert.equal(profiles.baseline.result.iterations, 20000);
  assert.deepEqual(profiles.baseline.result.impacts, []);
  assert.deepEqual(profiles.baseline.result.teams.map(row => row.id).sort(), ['BUF', 'CHI', 'GB', 'NE']);
  assert.deepEqual(progress, [{ completed: 1, total: 1, teamCount: 4 }]);
});

test('one joint publication replays the same game and baseline for both teams and an unrelated viewer', async () => {
  const data = fixture(), seed = 42;
  data.futures = { schemaVersion: 1, season: data.season, quotes: [
    { teamId: 'BUF', metric: 'bye', status: 'active', probability: .7, yesBid: .69, yesAsk: .71 },
    { teamId: 'NE', metric: 'bye', status: 'active', probability: .3, yesBid: .29, yesAsk: .31 },
  ] };
  const prepared = JSON.parse(JSON.stringify(await buildFirstSeedProfiles(data, { seed })));
  const buffalo = publishedFirstSeedSnapshot(prepared, { team: 'BUF', seed });
  assert.ok(buffalo.matched);
  assert.ok(buffalo.data.games[0].homeWinProbability > .65);
  assert.equal(buffalo.baseline.sourceKey, snapshotKey(buffalo.data));
  const bye = id => buffalo.baseline.result.teams.find(row => row.id === id).bye;
  assert.equal(bye('NE') + bye('BUF'), 1);
  for (const team of ['NE', 'GB']) {
    const other = publishedFirstSeedSnapshot(prepared, { team, seed });
    assert.ok(other.matched);
    assert.deepEqual(other.data.games, buffalo.data.games);
    assert.equal(snapshotKey(other.data), snapshotKey(buffalo.data));
    assert.deepEqual(other.baseline.result.teams, buffalo.baseline.result.teams);
  }
  assert.ok(!publishedFirstSeedSnapshot(prepared, { seed: seed + 1 }).matched);
  Object.assign(prepared.futures.quotes[1], { probability: .4, yesBid: .39, yesAsk: .41 });
  const stale = publishedFirstSeedSnapshot(prepared, { team: 'BUF', seed });
  assert.ok(!stale.matched || !stale.baseline, 'a rival price change invalidates the old league baseline');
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
