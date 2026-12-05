#!/usr/bin/env node
/**
 * Repeat the bounded real-season audit: every team wins out, every team loses
 * out, and every remaining game ties. This checks coherent season accounting;
 * it is not a claim that sampled zero/one probabilities prove a clinch.
 *
 * node playoffs/audit/engine-scenarios.mjs [snapshot.json] [samples-per-case]
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createSimulator, currentStandings } from '../engine.mjs';

export function auditEngineScenarios(data, { samples = 2000, seed = 20261205 } = {}) {
  if (data.teams?.length !== 32 || !Number.isSafeInteger(samples) || samples < 1) {
    throw new Error('This audit needs a 32-team NFL snapshot and a positive sample count.');
  }
  const records = new Map(currentStandings(data).standings.map(row => [row.id, row]));
  const future = data.games.filter(game => game.status !== 'final');
  const failures = [], scenarios = [];
  let invariantChecks = 0;
  const check = (passed, scenario, invariant, actual, expected) => {
    invariantChecks++;
    if (!passed) failures.push({ scenario, invariant, actual, expected });
  };
  const near = (actual, expected, scenario, invariant) =>
    check(Math.abs(actual - expected) < 1e-9, scenario, invariant, actual, expected);
  const totals = result => Object.fromEntries(['playoff', 'division', 'bye', 'conference', 'champion']
    .map(metric => [metric, result.teams.reduce((sum, row) => sum + row[metric], 0)]));
  const expectedTotals = { playoff: 14, division: 8, bye: 2, conference: 2, champion: 1 };
  for (const team of data.teams) {
    const own = future.filter(game => [game.home, game.away].includes(team.id));
    for (const mode of ['winout', 'loseout']) {
      const scenario = `${team.id}:${mode}`;
      const picks = Object.fromEntries(own.map(game => [game.id, mode === 'winout' ? team.id
        : game.home === team.id ? game.away : game.home]));
      const result = createSimulator(data, { picks, seed, focusTeam: team.id, trackImpacts: false }).run(samples);
      const followed = result.teams.find(row => row.id === team.id), sum = totals(result);
      for (const [metric, expected] of Object.entries(expectedTotals)) near(sum[metric], expected, scenario, `total:${metric}`);
      near(followed.expectedWins, records.get(team.id).wins + (mode === 'winout' ? own.length : 0), scenario, 'forced wins');
      for (const row of result.teams) {
        near(row.seeds.reduce((a, b) => a + b, 0), row.playoff, scenario, `${row.id}:seeds sum to playoff`);
        near(row.seeds.slice(0, 4).reduce((a, b) => a + b, 0), row.division, scenario, `${row.id}:top4 sum to division`);
        near(row.seeds[0], row.bye, scenario, `${row.id}:seed1 equals bye`);
        check(row.champion <= row.conference + 1e-12 && row.conference <= row.playoff + 1e-12,
          scenario, `${row.id}:postseason nesting`, [row.champion, row.conference, row.playoff], 'nondecreasing');
        near(row.jointCounts.reduce((a, b) => a + b, 0), result.iterations, scenario, `${row.id}:joint sample total`);
        near(row.jointCounts[1], 0, scenario, `${row.id}:no title without playoff seed (cell1)`);
        near(row.jointCounts[2], 0, scenario, `${row.id}:no title without playoff seed (cell2)`);
      }
      scenarios.push({ team: team.id, mode, playoff: followed.playoff, division: followed.division,
        bye: followed.bye, deepTiebreakRate: result.deepTiebreakRate });
    }
  }
  const tied = createSimulator(data, { picks: Object.fromEntries(future.map(game => [game.id, 'tie'])),
    seed, trackImpacts: false }).run(samples);
  const allTiesTotals = totals(tied);
  for (const [metric, expected] of Object.entries(expectedTotals)) near(allTiesTotals[metric], expected, 'all ties', `total:${metric}`);
  return { snapshotGeneratedAt: data.generatedAt, season: data.season, seed,
    scenarioCount: scenarios.length + 1, samplesPerScenario: samples,
    simulatedSeasons: (scenarios.length + 1) * samples, invariantChecks, failures,
    allTiesTotals, scenarios };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const data = JSON.parse(fs.readFileSync(process.argv[2] || new URL('../data/latest.json', import.meta.url), 'utf8'));
  const result = auditEngineScenarios(data, { samples: process.argv[3] ? Number(process.argv[3]) : 2000 });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.failures.length ? 1 : 0;
}
