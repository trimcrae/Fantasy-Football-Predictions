#!/usr/bin/env node
/** Publish every team's No. 1 calibration and baseline before a phone opens the page. */
import { readFile, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { availableParallelism } from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createSimulator } from './engine.mjs';
import { snapshotKey } from './leverage.mjs';
import { sourceFirstSeedSnapshot, validateFirstSeedBaseline } from './first-seed.mjs';
import { buildFirstSeedProfile } from './first-seed-fit.mjs';

const SAMPLES = 20000;
const DEFAULT_SEED = 20261205;
const root = dirname(fileURLToPath(import.meta.url));
const compactBaseline = result => ({ iterations: result.iterations, teams: result.teams,
  impacts: [], deepTiebreakCount: result.deepTiebreakCount, deepTiebreakRate: result.deepTiebreakRate });

function sourceSnapshot(data) {
  const source = sourceFirstSeedSnapshot(data), model = { ...source.model };
  delete model.firstSeedProfiles;
  return { ...source, model };
}

/** Build one atomic, input-keyed collection. All expensive work runs offline. */
export async function buildFirstSeedProfiles(data, { seed = DEFAULT_SEED,
  workers = Math.min(4, availableParallelism()), generatedAt,
  baselineResult, onProgress = () => {} } = {}) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('Invalid first-seed seed.');
  if (!Number.isInteger(workers) || workers < 1 || workers > 16) throw new Error('Workers must be 1 through 16.');
  if (generatedAt !== undefined && !Number.isFinite(Date.parse(generatedAt)))
    throw new Error('A valid profile publication time is required.');
  const source = sourceSnapshot(data);
  if (!Array.isArray(source.teams) || !source.teams.length || !Array.isArray(source.games))
    throw new Error('Profiles need a valid team list and schedule.');
  const teamIds = source.teams.map(team => team.id).sort();
  if (new Set(teamIds).size !== teamIds.length || teamIds.some(id => typeof id !== 'string' || !id))
    throw new Error('Profiles require unique team IDs.');
  const sourceKey = snapshotKey(source);
  const supplied = validateFirstSeedBaseline(source, baselineResult, { seed });
  const baseline = { sourceKey, seed,
    result: compactBaseline(supplied?.result.iterations === SAMPLES ? supplied.result
      : createSimulator(source, { seed, trackImpacts: false }).run(SAMPLES)) };
  const teams = [], pool = [];
  let cursor = 0;
  const save = (teamId, entry) => {
    if (!entry || entry.teamId !== teamId || entry.calibration?.sourceKey !== sourceKey
        || entry.calibration?.focusTeam !== teamId || entry.calibration?.seed !== seed
        || !entry.baseline || entry.baseline.seed !== seed
        || entry.baseline.result?.iterations !== SAMPLES) throw new Error(`Invalid published profile for ${teamId}.`);
    // Profiles with unchanged game inputs can share the exact source baseline.
    if (entry.baseline.sourceKey === sourceKey)
      entry = { ...entry, baseline: { sourceKey, seed, shared: true } };
    teams.push(entry);
    onProgress({ completed: teams.length, total: teamIds.length, teamId,
      status: entry.calibration.status, responsePoints: entry.response?.points?.length || 0 });
  };
  if (workers === 1 || teamIds.length === 1) {
    for (const team of teamIds) save(team, await buildFirstSeedProfile(source, { team, seed, baselineResult: baseline }));
  } else {
    try {
      await Promise.all(Array.from({ length: Math.min(workers, teamIds.length) }, () => new Promise((resolveWorker, rejectWorker) => {
        const worker = new Worker(new URL(import.meta.url), {
          workerData: { firstSeedProfileBuilder: true, source, seed, baseline } });
        pool.push(worker);
        const next = () => {
          if (cursor >= teamIds.length) { resolveWorker(); return; }
          worker.postMessage({ team: teamIds[cursor++] });
        };
        worker.on('message', message => {
          if (message.error) { rejectWorker(new Error(message.error)); return; }
          try { save(message.team, message.entry); next(); } catch (error) { rejectWorker(error); }
        });
        worker.on('error', rejectWorker);
        worker.on('exit', code => {
          if (code !== 0 && teams.length < teamIds.length) rejectWorker(new Error(`Profile worker exited with ${code}.`));
        });
        next();
      })));
    } finally { await Promise.all(pool.map(worker => worker.terminate())); }
  }
  teams.sort((a, b) => a.teamId.localeCompare(b.teamId));
  if (teams.length !== teamIds.length || new Set(teams.map(team => team.teamId)).size !== teamIds.length)
    throw new Error('The first-seed profile collection is incomplete.');
  return { ...source, model: { ...source.model,
    firstSeedProfiles: { version: 1, sourceKey, seed,
      generatedAt: generatedAt || new Date().toISOString(), baseline, teams } } };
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
  let input = `${root}/data/latest.json`, output = null, workers = Math.min(4, availableParallelism()), seed = DEFAULT_SEED;
  for (let index = 0; index < args.length; index++) {
    const flag = args[index], value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}.`);
    if (flag === '--snapshot' || flag === '--input') input = value;
    else if (flag === '--output') output = value;
    else if (flag === '--workers') workers = Number(value);
    else if (flag === '--seed') seed = Number(value);
    else throw new Error(`Unknown profile-builder option ${flag}.`);
  }
  input = resolve(input); output = resolve(output || input);
  const originalText = await readFile(input, 'utf8'), data = JSON.parse(originalText);
  if (data.schemaVersion !== 1 || data.teams?.length !== 32 || data.games?.length !== 272)
    throw new Error('A complete published NFL snapshot is required.');
  const started = Date.now();
  let baselineResult = data.model?.firstSeedProfiles?.baseline;
  try {
    const saved = JSON.parse(await readFile(join(dirname(input), 'paths.json'), 'utf8'));
    if (saved.snapshotKey === snapshotKey(sourceFirstSeedSnapshot(data)) && saved.seed === seed)
      baselineResult = { sourceKey: saved.snapshotKey, seed, result: saved.baseline };
  } catch { /* An optional cache miss creates one fresh shared source baseline. */ }
  const prepared = await buildFirstSeedProfiles(data, { seed, workers, baselineResult, onProgress: progress =>
    process.stdout.write(`No. 1 profiles: ${progress.completed}/${progress.total} · ${progress.teamId} ${progress.status}\n`) });
  // Do not replace new scores, prices, or observation times captured during a build.
  if (await readFile(input, 'utf8') !== originalText)
    throw new Error('Snapshot changed during profile generation; the previous file was preserved.');
  await writeFirstSeedSnapshot(output, prepared);
  process.stdout.write(`Published ${prepared.model.firstSeedProfiles.teams.length} No. 1 profiles in ${((Date.now() - started) / 1000).toFixed(1)}s.\n`);
  return prepared;
}

if (!isMainThread && workerData?.firstSeedProfileBuilder) {
  parentPort.on('message', async ({ team }) => {
    try {
      const entry = await buildFirstSeedProfile(workerData.source, {
        team, seed: workerData.seed, baselineResult: workerData.baseline });
      parentPort.postMessage({ team, entry });
    } catch (error) { parentPort.postMessage({ team, error: error?.stack || String(error) }); }
  });
} else if (isMainThread && process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(`First-seed profile build failed: ${error.message}`); process.exitCode = 1; });
}
