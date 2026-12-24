#!/usr/bin/env node
/** Precompute full conditional win/loss samples for every remaining matchup. */
import { readFile, mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLeverageJob, snapshotKey, scenarioKey, LEVERAGE_SCHEMA_VERSION } from './leverage.mjs?v=20261224-model-seed';
import { publishedFirstSeedSnapshot } from './first-seed.mjs';
import { createAnchorReference } from './anchors.mjs?v=20261224-model-seed';

const root = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
function option(name, fallback) {
  const at = args.indexOf(name);
  if (at < 0) return fallback;
  if (!args[at + 1] || args[at + 1].startsWith('--')) throw new Error(`Missing value for ${name}`);
  return args[at + 1];
}

async function main() {
  const samples = Number(option('--samples', '20000'));
  const seed = Number(option('--seed', '20261205'));
  if (!Number.isInteger(samples) || samples < 1000 || samples > 1000000) {
    throw new Error('--samples must be an integer from 1,000 through 1,000,000 per branch.');
  }
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('Invalid seed.');
  const input = resolve(option('--input', `${root}/data/latest.json`));
  const output = resolve(option('--output', `${root}/data/leverage.json`));
  const originalText = await readFile(input, 'utf8');
  const source = JSON.parse(originalText);
  if (source.schemaVersion !== 1 || source.teams.length !== 32 || source.games.length !== 272) {
    throw new Error('A complete, validated regular-season snapshot is required.');
  }
  const { data, baseline: saved } = publishedFirstSeedSnapshot(source, { seed });
  const remaining = data.games.filter(game => game.status !== 'final');
  const started = Date.now();
  const baseline = saved?.result.iterations === samples ? saved.result
    : createAnchorReference(data, { seed }).runTo(samples);
  const games = [];
  for (const game of remaining) {
    const result = createLeverageJob(data, { gameId: game.id, seed, baselineProvider: () => baseline }).run(samples);
    // The live API also returns all teams' outcomes for external rooting analysis.
    // The saved chart cache only needs the two participants and their four goals.
    const participants = new Set([game.home, game.away]);
    const compact = raw => ({ iterations: raw.iterations, teams: raw.teams.filter(team => participants.has(team.id)) });
    games.push({ key: result.key, gameId: result.gameId, home: game.home, away: game.away,
      week: game.week, iterationsPerBranch: result.iterationsPerBranch,
      raw: { homeResult: compact(result.raw.homeResult), awayResult: compact(result.raw.awayResult), picks: {} } });
    if (games.length % 10 === 0 || games.length === remaining.length) {
      console.log(`Leverage: ${games.length}/${remaining.length} games; ${samples.toLocaleString()} valid samples per winner branch`);
    }
  }
  const payload = {
    schemaVersion: LEVERAGE_SCHEMA_VERSION, season: data.season,
    generatedAt: new Date().toISOString(), asOf: data.generatedAt,
    snapshotKey: snapshotKey(data), scenarioKey: scenarioKey(data, {}, seed),
    seed, iterationsPerBranch: samples, samplingMethod: 'direct forced win/loss branches',
    baseline: { iterations: baseline.iterations, teams: baseline.teams,
      deepTiebreakRate: baseline.deepTiebreakRate, deepTiebreakCount: baseline.deepTiebreakCount }, games,
  };
  if (games.length !== remaining.length || games.some(game => game.iterationsPerBranch !== samples
    || game.raw.homeResult.teams.length !== 2 || game.raw.awayResult.teams.length !== 2)) {
    throw new Error('Incomplete leverage output; preserving the previous cache.');
  }
  // If another process refreshed the input while we calculated, do not publish
  // old charts beside the new snapshot. Browser checks the same content key.
  if (await readFile(input, 'utf8') !== originalText) {
    throw new Error('The snapshot changed during leverage calculation; rerun against the new snapshot.');
  }
  await mkdir(dirname(output), { recursive: true });
  const temporary = `${output}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(payload) + '\n');
    await rename(temporary, output);
  } finally {
    await unlink(temporary).catch(() => {});
  }
  console.log(`Saved ${games.length} paired game forecasts in ${((Date.now() - started) / 1000).toFixed(1)}s.`);
}

main().catch(error => { console.error(`Leverage build failed: ${error.message}`); process.exitCode = 1; });
