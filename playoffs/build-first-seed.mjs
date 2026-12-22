#!/usr/bin/env node
/** Publish one fitted league and baseline for all views before a phone opens the page. */
import { readFile, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { snapshotKey } from './leverage.mjs';
import { FIRST_SEED_PROFILE_VERSION, FIRST_SEED_SAMPLES, publishedFirstSeedSnapshot,
  sourceFirstSeedSnapshot } from './first-seed.mjs';
import { buildFirstSeedProfile } from './first-seed-fit.mjs';

const DEFAULT_SEED = 20261205;
const root = dirname(fileURLToPath(import.meta.url));
function sourceSnapshot(data) {
  const source = sourceFirstSeedSnapshot(data), model = { ...source.model };
  delete model.firstSeedProfiles;
  return { ...source, model };
}

/** Fit once, then validate the same saved plan and baseline a browser will replay. */
export async function buildFirstSeedProfiles(data, { seed = DEFAULT_SEED,
  generatedAt, baselineResult, onProgress = () => {} } = {}) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('Invalid first-seed seed.');
  if (generatedAt !== undefined && !Number.isFinite(Date.parse(generatedAt)))
    throw new Error('A valid profile publication time is required.');
  const source = sourceSnapshot(data);
  if (!Array.isArray(source.teams) || !source.teams.length || !Array.isArray(source.games))
    throw new Error('Profiles need a valid team list and schedule.');
  const teamIds = source.teams.map(team => team.id).sort();
  if (new Set(teamIds).size !== teamIds.length || teamIds.some(id => typeof id !== 'string' || !id))
    throw new Error('Profiles require unique team IDs.');
  const profile = await buildFirstSeedProfile(source, { seed, baselineResult });
  const { calibration, response, baseline, titleCalibration } = profile;
  const firstSeedProfiles = { version: FIRST_SEED_PROFILE_VERSION, sourceKey: snapshotKey(source),
    seed, generatedAt: generatedAt || new Date().toISOString(), calibration, response, baseline, titleCalibration };
  const prepared = { ...source, model: { ...source.model, firstSeedProfiles } };
  const replay = publishedFirstSeedSnapshot(prepared, { seed });
  if (!replay.matched || replay.baseline?.result.iterations !== FIRST_SEED_SAMPLES)
    throw new Error('The shared league fit failed baseline replay.');
  onProgress({ completed: 1, total: 1, teamCount: teamIds.length });
  return prepared;
}

export async function writeFirstSeedSnapshot(path, data) {
  const temporary = join(dirname(path), `.${basename(path)}-first-seed-${process.pid}-${Date.now()}`);
  try {
    const handle = await open(temporary, 'wx');
    try { await handle.writeFile(JSON.stringify(data, null, 2) + '\n'); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

export async function main(args = process.argv.slice(2)) {
  let input = `${root}/data/latest.json`, output = null, seed = DEFAULT_SEED;
  for (let index = 0; index < args.length; index++) {
    const flag = args[index], value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}.`);
    if (flag === '--snapshot' || flag === '--input') input = value;
    else if (flag === '--output') output = value;
    else if (flag === '--workers') {
      // Older scripts may supply a pool size. A shared fit has only one job.
      if (!Number.isInteger(Number(value)) || Number(value) < 1 || Number(value) > 16)
        throw new Error('Workers must be 1 through 16.');
    } else if (flag === '--seed') seed = Number(value);
    else throw new Error(`Unknown profile-builder option ${flag}.`);
  }
  input = resolve(input); output = resolve(output || input);
  const originalText = await readFile(input, 'utf8'), data = JSON.parse(originalText);
  if (data.schemaVersion !== 1 || data.teams?.length !== 32 || data.games?.length !== 272)
    throw new Error('A complete published NFL snapshot is required.');
  const started = Date.now();
  const saved = data.model?.firstSeedProfiles;
  const baselineResult = saved?.version === FIRST_SEED_PROFILE_VERSION ? saved.baseline : null;
  const prepared = await buildFirstSeedProfiles(data, { seed, baselineResult });
  // Do not replace new scores, prices, or observation times captured during a build.
  if (await readFile(input, 'utf8') !== originalText)
    throw new Error('Snapshot changed during profile generation; the previous file was preserved.');
  await writeFirstSeedSnapshot(output, prepared);
  process.stdout.write(`Published one league fit for ${prepared.teams.length} teams in ${((Date.now() - started) / 1000).toFixed(1)}s.\n`);
  return prepared;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(`First-seed profile build failed: ${error.message}`); process.exitCode = 1; });
}
