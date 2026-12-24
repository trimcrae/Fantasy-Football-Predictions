/** Saved complete conditional paths. Only raw samples are persisted; prices reproject on read. */
import { createTreeModel, summarizeSeeds, terminalPathInputKey, publishedPathStructureKey,
  TREE_INITIAL_SAMPLES, TREE_GOALS } from './tree.mjs?v=20261224-model-seed';
import { snapshotKey } from './leverage.mjs?v=20261224-model-seed';
import { projectResult, estimateFor, futuresKey } from './anchors.mjs?v=20261224-model-seed';
import { relevantPathGoal } from './path-probability.mjs?v=20261224-model-seed';
import { applyFirstSeedCalibration, sourceFirstSeedSnapshot } from './first-seed.mjs?v=20261224-books';

// New V2 publications share one fitted snapshot and baseline. Older V2 files
// can have different snapshot keys and must not borrow the root baseline.
export const PATH_CACHE_SCHEMA_VERSION = 2;
export const PATH_CACHE_MAX_GAMES = 8;
const finiteProbability = value => Number.isFinite(value) && value >= 0 && value <= 1;
const projectedCache = new WeakMap();

function chooseGoal(results, model, baselineRow) {
  const allBranches = terminalPathNodes(model).map(node => ({ node, result: results.get(node.key) }));
  const ordinaryGoal = relevantPathGoal(null, { teamId: model.team, row: baselineRow,
    branchResults: allBranches.map(branch => branch.result) });
  results.preferredGoal = relevantPathGoal(null, { teamId: model.team, row: baselineRow,
    automaticGoal: ordinaryGoal,
    branchResults: allBranches.map(({ node, result }) => ({ result, compatible: node.path.every(step =>
      !model.selectionPicks[step.gameId] || model.selectionPicks[step.gameId] === step.winner) })) });
  return results;
}

/** Enumerate complete W/L paths, never an incomplete boundary or a rare-event filter. */
export function terminalPathNodes(model, maxGames = PATH_CACHE_MAX_GAMES) {
  if (model.games.length > maxGames) return [];
  let nodes = [model.node()];
  for (let depth = 0; depth < model.games.length; depth++) nodes = nodes.flatMap(node => model.children(node));
  return nodes;
}

function validRow(row, teamId, samples) {
  if (!row || row.id !== teamId || !Number.isFinite(row.expectedWins)
    || !['playoff', 'division', 'bye', 'conference', 'champion'].every(goal => finiteProbability(row[goal]))
    || !Array.isArray(row.seeds) || row.seeds.length !== 7 || !row.seeds.every(finiteProbability)
    || row.seeds.reduce((sum, value) => sum + value, 0) > 1 + 1e-9
    || !Array.isArray(row.jointCounts) || row.jointCounts.length !== 24
    || row.jointCounts.some(value => !Number.isSafeInteger(value) || value < 0)
    || row.jointCounts[1] || row.jointCounts[2]
    || row.jointCounts.reduce((sum, value) => sum + value, 0) !== samples) return false;
  const seeds = Array.from({ length: 7 }, (_, index) => row.jointCounts.slice((index + 1) * 3, (index + 2) * 3)
    .reduce((sum, value) => sum + value, 0) / samples);
  return seeds.every((value, index) => Math.abs(value - row.seeds[index]) < 1e-9)
    && Math.abs(row.playoff - seeds.reduce((sum, value) => sum + value, 0)) < 1e-9
    && Math.abs(row.bye - seeds[0]) < 1e-9;
}

/**
 * Legacy entries without a terminal fingerprint are reusable only when
 * the selected team's forced games cover the entire No. 1 adjustment.
 * Verify the source fingerprint AND that restoring only these forced probability
 * inputs recovers that fingerprint, so a rating, score, tie, or other-game change
 * can never borrow this exception.
 */
function legacyFittedLeavesMatch(data, payload, model, seed) {
  const fit = data.model?.firstSeedCalibration;
  if (!fit || fit.sourceKey !== payload.snapshotKey || fit.seed !== ((Number(seed) || 0) >>> 0)) return false;
  const source = sourceFirstSeedSnapshot(data);
  const replay = applyFirstSeedCalibration(source, fit);
  if (!replay || snapshotKey(replay) !== snapshotKey(data)) return false;
  const sourceGames = new Map(source.games.map(game => [game.id, game]));
  const forced = new Set(model.games.map(game => game.id));
  let changed = false;
  const restored = { ...data, games: data.games.map(game => {
    const original = sourceGames.get(game.id);
    if (!original || (game.homeWinProbability === original.homeWinProbability
        && game.homeMargin === original.homeMargin)) return game;
    if (!forced.has(game.id) || game.status === 'final'
        || ![game.home, game.away].includes(model.team)) return game;
    changed = true;
    return { ...game, homeWinProbability: original.homeWinProbability, homeMargin: original.homeMargin };
  }) };
  return changed && snapshotKey(restored) === payload.snapshotKey;
}

/**
 * A Map keyed exactly like createTreeSampler results, or null if it cannot be used.
 * Own-team picks select already-forced paths; other-team picks change their samples.
 * Per-team fingerprints allow current own-game prices to change because every
 * complete leaf forces those outcomes. The old unpicked baseline is discarded.
 * Opt-in published previews also survive other unfinished game-price changes,
 * clearly dated and never presented as a newly calculated conditional forecast.
 */
export function projectPrecomputedPaths(data, payload, { team = 'BUF', picks = {}, seed = 20261205,
  metric = 'playoff', allowPublished = false } = {}) {
  try {
    if (!payload || ![1, PATH_CACHE_SCHEMA_VERSION].includes(payload.schemaVersion) || payload.season !== data?.season
      || payload.seed !== ((Number(seed) || 0) >>> 0)
      || !Number.isSafeInteger(payload.iterationsPerPath) || payload.iterationsPerPath < TREE_INITIAL_SAMPLES
      || !Number.isFinite(Date.parse(payload.generatedAt)) || !Array.isArray(payload.teams)) return null;
    const model = createTreeModel(data, { team, picks, seed, overview: true });
    if (Object.keys(model.basePicks).length || model.games.length > PATH_CACHE_MAX_GAMES) return null;
    const entry = payload.teams.find(candidate => candidate.teamId === team);
    if (!entry || !Array.isArray(entry.gameIds) || entry.gameIds.length !== model.games.length
      || entry.gameIds.some((id, index) => id !== model.games[index].id)
      || !Array.isArray(entry.paths) || entry.paths.length !== 2 ** model.games.length) return null;
    const legacy = payload.schemaVersion === 1;
    const sourceSnapshotKey = legacy ? payload.snapshotKey : entry.snapshotKey;
    if (typeof sourceSnapshotKey !== 'string' || (!legacy && typeof entry.terminalInputKey !== 'string')) return null;
    const baselineMatches = sourceSnapshotKey === snapshotKey(data);
    const leavesMatch = entry.terminalInputKey === terminalPathInputKey(data, team)
      || (legacy && !entry.terminalInputKey && (baselineMatches || legacyFittedLeavesMatch(data, payload, model, seed)));
    if (baselineMatches && !leavesMatch) return null;
    const publishedPreview = !leavesMatch && allowPublished === true
      && payload.structureKey === publishedPathStructureKey(data);
    if (!leavesMatch && !publishedPreview) return null;
    const freshness = publishedPreview ? 'published' : 'current';
    const asOf = Number.isFinite(Date.parse(payload.asOf)) ? payload.asOf : payload.generatedAt;
    const samples = payload.iterationsPerPath;
    const baseline = sourceSnapshotKey === payload.snapshotKey ? payload.baseline : entry.baseline;
    if (!baseline || baseline.iterations !== samples || !Array.isArray(baseline.teams)
      || !validRow(baseline.teams.find(row => row.id === team), team, samples)) return null;
    const nodes = terminalPathNodes(model), saved = new Map(entry.paths.map(path => [path.nodeId, path]));
    if (saved.size !== nodes.length || nodes.some(node => !validRow(saved.get(node.id)?.row, team, samples))) return null;
    const goal = TREE_GOALS.includes(metric) ? metric : 'playoff';
    const marketKey = futuresKey(data);
    const projectionKey = `${model.key}:${marketKey}:${goal}:${baselineMatches ? 'full' : freshness}`;
    let cachedProjections = projectedCache.get(payload);
    if (!cachedProjections) { cachedProjections = new Map(); projectedCache.set(payload, cachedProjections); }
    const known = cachedProjections.get(projectionKey);
    if (known) return chooseGoal(known.results, model, known.baselineRow);
    const results = new Map();
    // Saved samples describe their published game model. New quotes must not
    // attach current-market calibration claims to those older conditional rows.
    const projectionData = publishedPreview ? { ...data, futures: undefined,
      model: { ...data.model, firstSeedCalibration: undefined } } : data;
    for (const node of nodes) {
      const cached = saved.get(node.id);
      const raw = { iterations: samples, teams: [cached.row], impacts: [],
        deepTiebreakCount: cached.deepTiebreakCount || 0,
        deepTiebreakRate: (cached.deepTiebreakCount || 0) / samples };
      const row = projectResult(projectionData, raw, { baseline: baselineMatches ? baseline : null,
        picks: node.picks, focusTeam: team }).teams[0];
      if (publishedPreview && row.estimates) {
        row.estimates = Object.fromEntries(Object.entries(row.estimates).map(([name, estimate]) =>
          [name, estimate.exact ? estimate : { ...estimate, source: 'published-model' }]));
        if (row.coherentEstimates) row.coherentEstimates = row.estimates;
      }
      const estimates = Object.fromEntries(TREE_GOALS.map(name => [name, estimateFor(row, name, samples)]));
      if (publishedPreview) for (const estimate of Object.values(estimates)) {
        if (!estimate.exact) estimate.source = 'published-model';
      }
      const estimate = estimates[goal], seeds = row.coherentSeeds || row.seeds;
      results.set(node.key, { nodeId: node.id, nodeKey: node.key, iterations: samples,
        probability: estimate.probability, estimate, estimates, interval: estimate.interval,
        effectiveSamples: estimate.effectiveSamples, metric: goal,
        metrics: Object.fromEntries(TREE_GOALS.map(name => [name, estimates[name].probability])),
        seedSummary: { ...summarizeSeeds(seeds), source: row.coherentEstimates?.seed1?.source || 'model',
          estimates: row.coherentEstimates || null, warnings: row.calibration?.warnings || [] },
        calibration: row.calibration || null, expectedWins: row.expectedWins,
        deepTiebreakRate: raw.deepTiebreakRate,
        branchProbability: node.branchProbability, cumulativeProbability: node.cumulativeProbability,
        precomputed: true, publishedPreview, freshness, asOf,
        sourceSnapshotKey, generatedAt: payload.generatedAt, marketKey });
    }
    const baselineRow = baselineMatches ? projectResult(data, { ...baseline, teams: baseline.teams.filter(row => row.id === team) },
      { baseline, picks: {}, focusTeam: team }).teams[0] : null;
    // The unpicked reference includes ties and can be displayed immediately.
    // Partial own picks must still use a complete conditional calculation: this
    // W/L-only leaf set does not contain the missing future tie combinations.
    const baselineEstimates = baselineRow && Object.fromEntries(TREE_GOALS.map(name => [name, estimateFor(baselineRow, name, samples)]));
    results.baselineResult = baselineRow ? { nodeId: 'root', nodeKey: model.node().key, iterations: samples,
      estimates: baselineEstimates, estimate: baselineEstimates[goal], metric: goal,
      probability: baselineEstimates[goal].probability, interval: baselineEstimates[goal].interval,
      effectiveSamples: baselineEstimates[goal].effectiveSamples,
      metrics: Object.fromEntries(TREE_GOALS.map(name => [name, baselineEstimates[name].probability])),
      seedSummary: { ...summarizeSeeds(baselineRow.coherentSeeds || baselineRow.seeds),
        source: baselineRow.coherentEstimates?.seed1?.source || 'model',
        estimates: baselineRow.coherentEstimates || null, warnings: baselineRow.calibration?.warnings || [] },
      calibration: baselineRow.calibration || null, deepTiebreakRate: baseline.deepTiebreakRate,
      expectedWins: baselineRow.expectedWins, branchProbability: 1, cumulativeProbability: 1,
      precomputed: true, publishedPreview: false, freshness: 'current', asOf,
      sourceSnapshotKey, generatedAt: payload.generatedAt, marketKey } : null;
    results.generatedAt = payload.generatedAt;
    results.freshness = freshness;
    results.asOf = asOf;
    results.sourceSnapshotKey = sourceSnapshotKey;
    cachedProjections.set(projectionKey, { results, baselineRow });
    while (cachedProjections.size > 12) cachedProjections.delete(cachedProjections.keys().next().value);
    return chooseGoal(results, model, baselineRow);
  } catch { return null; }
}
