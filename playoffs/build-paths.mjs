#!/usr/bin/env node
/** Publish complete conditional paths so phones only need to select and display them. */
import { readFile, mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { availableParallelism } from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createSimulator } from './engine.mjs?v=20261219-race';
import { publishedFirstSeedSnapshot, sourceFirstSeedSnapshot, validateFirstSeedBaseline } from './first-seed.mjs';
import { withoutTitleCalibration } from './title.mjs';
import { createTreeModel, terminalPathInputKey, publishedPathStructureKey } from './tree.mjs?v=20261219-race';
import { snapshotKey } from './leverage.mjs?v=20261219-race';
import { terminalPathNodes, PATH_CACHE_SCHEMA_VERSION, PATH_CACHE_MAX_GAMES } from './path-cache.mjs';

const root = dirname(fileURLToPath(import.meta.url));

/** Paths shows regular-season goals. Replay the same team-specific game model
 * as the browser, including every fitted rival. Without a valid profile the
 * published snapshot remains a usable, independently identified fallback. */
export function buildTeamPaths(source, teamId, samples, seed) {
  const plan = publishedFirstSeedSnapshot(source, { team: teamId, seed });
  const data = withoutTitleCalibration(plan.data);
  const key = snapshotKey(data);
  const model = createTreeModel(data, { team: teamId, seed, overview: true });
  const nodes = terminalPathNodes(model);
  if (!nodes.length) return null;
  const paths = nodes.map(node => {
    const raw = createSimulator(data, { picks: node.picks, focusTeam: teamId, seed, trackImpacts: false }).run(samples);
    return { nodeId: node.id, row: raw.teams.find(row => row.id === teamId), deepTiebreakCount: raw.deepTiebreakCount };
  });
  // The source baseline remains shared. A changed regular season needs its
  // own unpicked row, including ties. Never average the forced W/L leaves.
  let baseline;
  if (key !== snapshotKey(source)) {
    const raw = plan.baseline?.sourceKey === key && plan.baseline.result.iterations === samples
      ? plan.baseline.result : createSimulator(data, { focusTeam: teamId, seed, trackImpacts: false }).run(samples);
    baseline = { iterations: samples, teams: raw.teams.filter(row => row.id === teamId),
      deepTiebreakCount: raw.deepTiebreakCount, deepTiebreakRate: raw.deepTiebreakRate };
  }
  return { teamId, snapshotKey: key, baseline, terminalInputKey: terminalPathInputKey(data, teamId),
    gameIds: model.games.map(game => game.id), paths };
}

if (!isMainThread && workerData?.pathBuilder) {
  parentPort.on('message', ({ teamId }) => {
    try { parentPort.postMessage({ teamId, result: buildTeamPaths(workerData.data, teamId, workerData.samples, workerData.seed) }); }
    catch (error) { parentPort.postMessage({ teamId, error: error?.stack || String(error) }); }
  });
} else if (isMainThread && process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const option = (name, fallback) => {
    const index = args.indexOf(name);
    if (index < 0) return fallback;
    if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`Missing value for ${name}`);
    return args[index + 1];
  };
  async function main() {
    const samples = Number(option('--samples', '20000')), seed = Number(option('--seed', '20261205'));
    const concurrency = Number(option('--workers', String(Math.min(4, availableParallelism()))));
    const chosen = option('--team', '').split(',').filter(Boolean);
    if (!Number.isInteger(samples) || samples < 20000 || samples > 1000000) throw new Error('--samples must be 20,000 through 1,000,000 per complete path.');
    if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('Invalid seed.');
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw new Error('--workers must be 1 through 16.');
    const input = resolve(option('--input', `${root}/data/latest.json`));
    const output = resolve(option('--output', `${root}/data/paths.json`));
    const originalText = await readFile(input, 'utf8');
    const data = sourceFirstSeedSnapshot(JSON.parse(originalText));
    if (data.schemaVersion !== 1 || data.teams.length !== 32 || data.games.length !== 272) throw new Error('A complete regular-season snapshot is required.');
    if (chosen.some(teamId => !data.teams.some(team => team.id === teamId))) throw new Error('Unknown --team identifier.');
    const teamIds = data.teams.filter(team => !chosen.length || chosen.includes(team.id))
      .filter(team => data.games.filter(game => game.status !== 'final' && [game.home, game.away].includes(team.id)).length <= PATH_CACHE_MAX_GAMES)
      .map(team => team.id);
    const started = Date.now(), identity = snapshotKey(data);
    const shared = validateFirstSeedBaseline(data, data.model?.firstSeedProfiles?.baseline, { seed });
    const baseline = shared?.result.iterations === samples ? shared.result
      : createSimulator(data, { seed, trackImpacts: false }).run(samples);
    const teams = [], workers = [];
    let cursor = 0;
    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, teamIds.length) }, () => new Promise((resolveWorker, rejectWorker) => {
        const worker = new Worker(new URL(import.meta.url), { workerData: { pathBuilder: true, data, samples, seed } });
        workers.push(worker);
        const next = () => {
          if (cursor >= teamIds.length) { resolveWorker(); return; }
          worker.postMessage({ teamId: teamIds[cursor++] });
        };
        worker.on('message', message => {
          if (message.error) { rejectWorker(new Error(message.error)); return; }
          if (message.result) teams.push(message.result);
          console.log(`Paths: ${teams.length}/${teamIds.length} teams; ${message.teamId} ${message.result?.paths.length || 0} paths; ${samples.toLocaleString()} samples each`);
          next();
        });
        worker.on('error', rejectWorker);
        worker.on('exit', code => { if (code !== 0 && teams.length < teamIds.length) rejectWorker(new Error(`Path worker exited with ${code}`)); });
        next();
      })));
    } finally { await Promise.all(workers.map(worker => worker.terminate())); }
    teams.sort((a, b) => a.teamId.localeCompare(b.teamId));
    const payload = { schemaVersion: PATH_CACHE_SCHEMA_VERSION, season: data.season,
      generatedAt: new Date().toISOString(), asOf: data.generatedAt, snapshotKey: identity,
      structureKey: publishedPathStructureKey(data),
      seed, iterationsPerPath: samples, samplingMethod: 'direct complete forced W/L paths',
      baseline: { iterations: samples, teams: baseline.teams, deepTiebreakCount: baseline.deepTiebreakCount,
        deepTiebreakRate: baseline.deepTiebreakRate }, teams };
    if (teams.length !== teamIds.length || teams.some(team => team.paths.length !== 2 ** team.gameIds.length)) throw new Error('Incomplete path cache; previous file preserved.');
    // The shared source key omits fitted profiles, which can also change during the build.
    if (await readFile(input, 'utf8') !== originalText) throw new Error('Snapshot changed while calculating paths; rerun with the new snapshot.');
    await mkdir(dirname(output), { recursive: true });
    const temporary = `${output}.${process.pid}.tmp`, content = JSON.stringify(payload) + '\n';
    try { await writeFile(temporary, content); await rename(temporary, output); }
    finally { await unlink(temporary).catch(() => {}); }
    console.log(`Saved ${teams.length} teams, ${teams.reduce((sum, team) => sum + team.paths.length, 0)} paths, ${(Buffer.byteLength(content) / 1024).toFixed(0)} KiB in ${((Date.now() - started) / 1000).toFixed(1)}s.`);
  }
  main().catch(error => { console.error(`Path build failed: ${error.message}`); process.exitCode = 1; });
}
