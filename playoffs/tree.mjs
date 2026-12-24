import { createSimulator, normalCDF, week18Forecast } from './engine.mjs?v=20261224-range';
import { scenarioKey, snapshotKey } from './leverage.mjs?v=20261224-model-seed';
import { samplingPolicy } from './precision.mjs?v=20261205-scenario-audit';
import { projectResult, estimateFor, anchoredSamplingPlan, createAnchorReference } from './anchors.mjs?v=20261224-model-seed';

export const TREE_INITIAL_SAMPLES = 20000;
export const TREE_GOALS = Object.freeze(['playoff', 'division', 'bye', 'champion']);

/** Complete own-team leaves force these outcomes, so their game odds cancel. */
export function terminalPathInputKey(data, team) {
  const games = data.games.map(game => game.status !== 'final' && [game.home, game.away].includes(team)
    ? { ...game, homeWinProbability: null, homeMargin: null, tieProbability: null } : game);
  return `terminal-path-v1:${encodeURIComponent(team)}:${snapshotKey({ ...data, games })}`;
}

/**
 * Saved forecasts can remain visible after prices move, with their original date.
 * This key permits only unfinished win-odds/margin changes. Ratings, fixtures,
 * statuses, scores, live score state, and all tie probabilities still must match.
 */
export function publishedPathStructureKey(data) {
  const games = data.games.map(game => game.status !== 'final'
    ? { ...game, homeWinProbability: null, homeMargin: null } : game);
  return `published-path-v1:${snapshotKey({ ...data, games })}`;
}

function safeProbability(value, fallback) {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;
}

function finalOutcome(game) {
  if (!Number.isFinite(game.homeScore) || !Number.isFinite(game.awayScore)) {
    throw new Error(`Final game ${game.id} has no valid score.`);
  }
  return game.homeScore === game.awayScore ? 'tie' : game.homeScore > game.awayScore ? game.home : game.away;
}

/** Strict inputs: old matching final picks are redundant; conflicting ones are never applied. */
export function normalizeTreePicks(data, picks = {}) {
  if (!picks || typeof picks !== 'object' || Array.isArray(picks)) throw new Error('Tree picks must map games to outcomes.');
  const games = new Map(data.games.map(game => [game.id, game]));
  const clean = {};
  for (const [id, winner] of Object.entries(picks).sort(([a], [b]) => a.localeCompare(b))) {
    const game = games.get(id);
    if (!game) throw new Error(`Unknown picked game ${id}.`);
    if (![game.home, game.away, 'tie'].includes(winner)) throw new Error(`Invalid pick for ${id}.`);
    if (game.status === 'final') {
      if (winner !== finalOutcome(game)) throw new Error(`Final result for ${id} cannot be changed.`);
      continue;
    }
    clean[id] = winner;
  }
  return clean;
}

/** Branch likelihoods include the separate tie mass, unlike a two-way moneyline. */
export function outcomeProbability(data, game, winner, picks = {}) {
  if (![game.home, game.away, 'tie'].includes(winner)) throw new Error(`Invalid branch outcome for ${game.id}.`);
  const tie = safeProbability(game.tieProbability, safeProbability(data.model?.tieProbability, 0.005));
  if (winner === 'tie') return tie;
  const forecast = game.week === 18 ? week18Forecast(data, game, picks) : null;
  let p = safeProbability(forecast?.homeWinProbability ?? game.homeWinProbability, null);
  if (p === null) {
    const ratings = new Map(data.teams.map(team => [team.id, team.rating || 0]));
    const hfa = Number.isFinite(data.model?.homeFieldPoints) ? data.model.homeFieldPoints : 1.5;
    const sigma = Math.max(0.1, data.model?.spreadSigma || 13.5);
    const margin = Number.isFinite(game.homeMargin) ? game.homeMargin
      : ratings.get(game.home) - ratings.get(game.away) + (game.neutral ? 0 : hfa);
    p = normalCDF(margin / sigma);
  }
  return (1 - tie) * (winner === game.home ? p : 1 - p);
}

/**
 * A path is a prefix of the selected team's unfinished games. The ordinary
 * view skips locked games; overview uses one external-picks-only root and keeps
 * own picks as controls. Children are created on request, with no eager2^17 tree.
 */
export function createTreeModel(data, { picks = {}, team = 'BUF', seed = 20261205, overview = false } = {}) {
  if (!Array.isArray(data?.teams) || !Array.isArray(data.games)) throw new Error('A tree needs a season snapshot.');
  if (!data.teams.some(candidate => candidate.id === team)) throw new Error(`Unknown tree team ${team}.`);
  const selectionPicks = normalizeTreePicks(data, picks);
  const allGames = new Map(data.games.map(game => [game.id, game]));
  const ownPicks = Object.fromEntries(Object.entries(selectionPicks)
    .filter(([id]) => [allGames.get(id).home, allGames.get(id).away].includes(team)));
  // The overview compares every own-team path from ONE shared root. Own main
  // picks are control/selection state, not contradictory root assumptions.
  const basePicks = overview ? Object.fromEntries(Object.entries(selectionPicks)
    .filter(([id]) => !Object.hasOwn(ownPicks, id))) : selectionPicks;
  const games = data.games.filter(game => game.status !== 'final'
    && [game.home, game.away].includes(team) && (overview || !Object.hasOwn(basePicks, game.id)))
    .sort((a, b) => (a.week - b.week) || String(a.kickoff || '').localeCompare(String(b.kickoff || '')) || a.id.localeCompare(b.id));
  const key = `tree-v2:${scenarioKey(data, basePicks, seed)}:${team}:${overview ? 'all' : 'open'}`;

  function node(path = []) {
    if (!Array.isArray(path) || path.length > games.length) throw new Error('Tree path exceeds the remaining schedule.');
    const merged = { ...basePicks };
    const normalizedPath = [];
    let cumulativeProbability = 1;
    let branchProbability = 1;
    let letters = '';
    for (let index = 0; index < path.length; index++) {
      const step = path[index];
      const game = allGames.get(step?.gameId);
      if (!game) throw new Error('Tree path contains an unknown game.');
      if (game.status === 'final') throw new Error(`Final game ${game.id} cannot be branched.`);
      if (!overview && Object.hasOwn(basePicks, game.id)) throw new Error(`Game ${game.id} is already locked by the main scenario.`);
      if (game.id !== games[index]?.id) throw new Error('A tree path must follow the remaining games in order.');
      if (![game.home, game.away, 'tie'].includes(step.winner)) throw new Error(`Invalid winner for ${game.id}.`);
      const outcome = step.winner === 'tie' ? 'tie' : step.winner === team ? 'win' : 'loss';
      branchProbability = outcomeProbability(data, game, step.winner, merged);
      cumulativeProbability *= branchProbability;
      letters += outcome === 'win' ? 'W' : outcome === 'loss' ? 'L' : 'T';
      normalizedPath.push({ gameId: game.id, winner: step.winner, outcome });
      merged[game.id] = step.winner;
    }
    const id = letters || 'root';
    return { id, key: `${key}:${id}`, path: normalizedPath, depth: path.length, picks: merged,
      branchProbability, cumulativeProbability, lastGame: games[path.length - 1] || null,
      nextGame: games[path.length] || null, outcome: normalizedPath.at(-1)?.outcome || null };
  }

  function children(parent, { includeTie = false } = {}) {
    const verified = node(parent.path);
    if (!verified.nextGame) return [];
    const game = verified.nextGame;
    const winners = [team, game.home === team ? game.away : game.home];
    if (includeTie && outcomeProbability(data, game, 'tie') > 0) winners.push('tie');
    return winners.map(winner => node([...verified.path, { gameId: game.id, winner }]));
  }

  return { key, data, team, seed, overview, basePicks, selectionPicks, ownPicks, games, node, children,
    lockedTeamGames: data.games.filter(game => [game.home, game.away].includes(team) && Object.hasOwn(selectionPicks, game.id)) };
}

/** Keep an explored path through odds refreshes, reconciling actual final results. */
export function reconcileTreePath(previousModel, nextModel, path = []) {
  const reset = (notice, reason = 'reset') => ({ path: [], notice, reason, removed: 0 });
  if (!previousModel) return reset('', 'initial');
  if (previousModel.team !== nextModel.team) return reset('', 'team');
  if (previousModel.data.season !== nextModel.data.season) {
    return reset('The season changed. Start a new path from the current schedule.', 'season');
  }
  const allGames = new Map(nextModel.data.games.map(game => [game.id, game]));
  const previousPicks = {};
  let changedFinalPick = false;
  for (const [id, winner] of Object.entries(previousModel.basePicks)) {
    const game = allGames.get(id);
    if (!game) return reset('The schedule changed, so this path was reset. Choose a new path from Start.', 'schedule');
    if (game.status === 'final') {
      if (finalOutcome(game) !== winner) changedFinalPick = true;
    } else previousPicks[id] = winner;
  }
  const nextPicks = nextModel.basePicks;
  if (Object.keys(previousPicks).length !== Object.keys(nextPicks).length
      || Object.entries(previousPicks).some(([id, winner]) => nextPicks[id] !== winner)) {
    return reset(path.length ? 'Your main picks changed. The tree starts again with those assumptions held fixed.' : '', 'picks');
  }
  const remaining = [];
  let removed = 0;
  for (const step of path) {
    const game = allGames.get(step.gameId);
    if (!game) return reset('The schedule changed, so this path was reset. Choose a new path from Start.', 'schedule');
    if (game.status === 'final') {
      const winner = finalOutcome(game);
      if (winner !== step.winner) {
        const outcome = winner === 'tie' ? 'a tie' : `a ${winner} win`;
        return reset(`Week ${game.week} finished with ${outcome}, which conflicts with this path. The tree returned to Start with the confirmed result.`, 'conflict');
      }
      removed++;
    } else remaining.push(step);
  }
  try {
    const validPath = nextModel.node(remaining).path;
    const notices = [];
    if (removed) notices.push(`${removed === 1 ? 'A matching path result is' : `${removed} matching path results are`} now final. ${validPath.length ? 'Your remaining path is preserved.' : 'All explored results are now confirmed.'} Path likelihood now starts from those confirmed results.`);
    if (changedFinalPick) notices.push('A confirmed final replaced a different main pick. This path now uses the actual result.');
    return { path: validPath, notice: notices.join(' '), reason: removed ? 'finals' : 'preserved', removed };
  } catch {
    return reset('The remaining game order changed, so this path was reset. Choose a new path from Start.', 'schedule');
  }
}

/** Modal overall state, with missing the playoffs treated as one of eight states. */
export function summarizeSeeds(seeds) {
  if (!Array.isArray(seeds) || seeds.length !== 7 || seeds.some(p => !Number.isFinite(p) || p < 0 || p > 1)) {
    throw new Error('Seed probabilities must have seven valid values.');
  }
  if (seeds.reduce((sum, value) => sum + value, 0) > 1 + 1e-9) throw new Error('Playoff seed probabilities exceed one.');
  const miss = Math.max(0, Math.min(1, 1 - seeds.reduce((sum, value) => sum + value, 0)));
  const states = seeds.map((probability, index) => ({ seed: index + 1, label: `No. ${index + 1} seed`, probability }));
  states.push({ seed: null, label: 'Miss playoffs', probability: miss });
  const maximum = Math.max(...states.map(state => state.probability));
  const modes = states.filter(state => Math.abs(state.probability - maximum) < 1e-12);
  return { seeds: [...seeds], miss, mode: modes[0], modes };
}

/** A full, directly conditioned simulation accumulator for exactly one path. */
export function createTreeSampler(model, path = []) {
  const node = model.node(path);
  const conditional = Object.keys(node.picks).length > 0;
  const simulator = createSimulator(model.data, {
    picks: node.picks, focusTeam: model.team, seed: model.seed, trackImpacts: false,
  });
  let result = simulator.run(0);
  const reference = createAnchorReference(model.data, { seed: model.seed });
  let projected = null, lastRaw = null, lastFutures = null, lastBaselineCount = -1;
  function displayedRow() {
    const raw = result.teams.find(candidate => candidate.id === model.team);
    // Forced paths use the joint season model directly; no separate unpicked
    // reference simulation is needed to reweight their terminal outcomes.
    const baseline = !conditional && model.data.futures?.quotes?.length && result.iterations
      ? reference.runTo(Math.max(TREE_INITIAL_SAMPLES, result.iterations)) : reference.result();
    if (lastRaw !== result || lastFutures !== model.data.futures || lastBaselineCount !== baseline.iterations) {
      projected = projectResult(model.data, { ...result, teams: [raw], impacts: [] },
        { baseline, picks: node.picks, focusTeam: model.team }).teams[0];
      lastRaw = result; lastFutures = model.data.futures; lastBaselineCount = baseline.iterations;
    }
    return projected;
  }
  function summary(metric = 'playoff') {
    if (!TREE_GOALS.includes(metric)) throw new Error(`Unknown tree goal ${metric}.`);
    const row = displayedRow();
    const iterations = result.iterations;
    const estimate = estimateFor(row, metric, iterations);
    const seeds = row.coherentSeeds || row.seeds;
    return { nodeId: node.id, nodeKey: node.key, iterations,
      probability: estimate.probability, estimate, estimates: row.estimates
        || Object.fromEntries(TREE_GOALS.map(goal => [goal, estimateFor(row, goal, iterations)])),
      interval: estimate.interval, effectiveSamples: estimate.effectiveSamples,
      metric, metrics: { playoff: row.playoff, division: row.division, bye: row.bye, champion: row.champion },
      seedSummary: iterations ? { ...summarizeSeeds(seeds), source: row.coherentEstimates?.seed1?.source || 'model',
        estimates: row.coherentEstimates || null, warnings: row.calibration?.warnings || [] } : null,
      calibration: row.calibration || null,
      expectedWins: row.expectedWins, deepTiebreakRate: result.deepTiebreakRate,
      branchProbability: node.branchProbability, cumulativeProbability: node.cumulativeProbability };
  }
  return { key: node.key, node, run(count, metric) { result = simulator.run(count); return summary(metric); },
    summary, result: () => result, baseline: () => reference.result(),
    updateFutures(futures) { model.data = { ...model.data, futures }; },
    get iterations() { return result.iterations; } };
}

/** Bounded LRU; evicted nodes restart honestly rather than pretending to retain N. */
export function createTreeCache(limit = 48) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Tree cache size must be positive.');
  const entries = new Map();
  return {
    get(key, create) {
      if (entries.has(key)) {
        const item = entries.get(key);
        entries.delete(key); entries.set(key, item);
        return item;
      }
      if (!create) return undefined;
      const item = create();
      entries.set(key, item);
      while (entries.size > limit) entries.delete(entries.keys().next().value);
      return item;
    },
    clear() { entries.clear(); }, values() { return entries.values(); }, get size() { return entries.size; },
  };
}

/**
 * Shared worker/compatibility runner. Only visible paths are queued, batches yield
 * for cancellation, and context generations prevent old estimates replacing new ones.
 */
export function createTreeRunner(post, { initialSamples = TREE_INITIAL_SAMPLES, batchSize = 500,
  maxQueue = 512, cacheLimit = 512, yieldTask = () => new Promise(resolve => setTimeout(resolve, 0)) } = {}) {
  if ([initialSamples, batchSize, maxQueue].some(value => !Number.isSafeInteger(value) || value < 1)) {
    throw new Error('Tree sample sizes and queue limit must be positive integers.');
  }
  const cache = createTreeCache(cacheLimit);
  const queue = new Map();
  let model = null, generation = -1, metric = 'playoff', mode = 'auto';
  let paused = false, running = false, destroyed = false;
  const send = message => { if (!destroyed) post({ generation, ...message }); };
  const status = () => send({ type: 'state', paused, queued: queue.size });

  async function pump() {
    if (running || destroyed) return;
    running = true;
    try {
      while (!destroyed && !paused && queue.size) {
        const [id, job] = queue.entries().next().value;
        if (job.generation !== generation) { queue.delete(id); continue; }
        try {
          // Active jobs retain their accumulator even if their LRU entry is evicted.
          const sampler = job.sampler || cache.get(job.node.key, () => createTreeSampler(model, job.node.path));
          sampler.updateFutures(model.data.futures);
          job.sampler = sampler;
          cache.get(job.node.key, () => sampler);
          let target = job.minimum;
          if (job.adaptive && sampler.iterations >= initialSamples) {
            const plan = anchoredSamplingPlan(model.data, sampler.result(), { baseline: sampler.baseline(), picks: job.node.picks,
              team: model.team, metric, mode, minimum: job.minimum });
            target = Math.min(samplingPolicy(mode).max, plan.target);
          }
          const count = Math.min(batchSize, Math.max(0, target - sampler.iterations));
          if (count) sampler.run(count, metric);
          let done = sampler.iterations >= target;
          let reason = done ? 'preview' : 'sampling';
          if (job.adaptive) {
            const plan = anchoredSamplingPlan(model.data, sampler.result(), { baseline: sampler.baseline(), picks: job.node.picks,
              team: model.team, metric, mode, minimum: job.minimum });
            done = plan.done || sampler.iterations >= samplingPolicy(mode).max;
            target = Math.min(samplingPolicy(mode).max, plan.target);
            reason = plan.reason;
          }
          send({ type: 'node', nodeId: id, result: sampler.summary(metric), target,
            state: done ? 'complete' : 'running', reason });
          queue.delete(id);
          if (!done) queue.set(id, job); // round-robin keeps sibling branches responsive
        } catch (error) {
          queue.delete(id);
          send({ type: 'error', nodeId: id, message: error instanceof Error ? error.message : String(error) });
        }
        status();
        await yieldTask();
      }
    } finally {
      running = false;
      if (!destroyed) status();
    }
  }

  function handle(message) {
    if (destroyed) return;
    try {
      if (message.type === 'configure') {
        generation = message.generation;
        queue.clear();
        model = createTreeModel(message.data, { picks: message.picks, team: message.team, seed: message.seed, overview: message.overview });
        metric = TREE_GOALS.includes(message.metric) ? message.metric : 'playoff';
        mode = samplingPolicy(message.precisionMode).mode;
        paused = Boolean(message.paused);
        send({ type: 'ready', key: model.key });
        return;
      }
      if (message.generation !== generation || !model) return;
      if (message.type === 'futures') {
        model.data = { ...model.data, futures: message.futures };
        for (const sampler of cache.values()) if (sampler.key.startsWith(`${model.key}:`)) {
          sampler.updateFutures(message.futures);
          send({ type: 'node', nodeId: sampler.node.id, result: sampler.summary(metric), target: sampler.iterations,
            state: queue.has(sampler.node.id) ? 'running' : 'complete', reason: 'prices-updated' });
        }
      } else if (message.type === 'visible') {
        const visible = new Set(message.nodeIds || []);
        for (const id of queue.keys()) if (!visible.has(id)) queue.delete(id);
      } else if (message.type === 'prioritize') {
        // Reorder the same jobs. Their samples, adaptive goals, and minimum
        // targets survive focus/selection changes and source-only refreshes.
        const ordered = new Map();
        for (const id of message.nodeIds || []) if (queue.has(id)) ordered.set(id, queue.get(id));
        for (const [id, job] of queue) if (!ordered.has(id)) ordered.set(id, job);
        queue.clear();
        for (const [id, job] of ordered) queue.set(id, job);
      } else if (message.type === 'pause') paused = true;
      else if (message.type === 'resume') paused = false;
      else if (message.type === 'request') {
        for (const requested of message.nodes || []) {
          const node = model.node(requested.path);
          const queued = queue.get(node.id);
          const existing = queued?.sampler || cache.get(node.key);
          existing?.updateFutures(model.data.futures);
          // An ordinary visibility request must not replace an active Refine
          // job with the initial preview, or report it complete at its current N.
          if (queued && !requested.refine) continue;
          const count = existing?.iterations || 0;
          const policy = samplingPolicy(mode);
          const minimum = requested.refine
            ? Math.min(policy.max, Math.max(initialSamples, count + (mode === 'high' ? 100000 : 50000)))
            : initialSamples;
          if (!requested.refine && count >= minimum) {
            send({ type: 'node', nodeId: node.id, result: existing.summary(metric), target: count, state: 'complete', reason: 'cached' });
            continue;
          }
          if (!queue.has(node.id) && queue.size >= maxQueue) {
            send({ type: 'error', nodeId: node.id, message: 'Tree queue is full. Let the visible paths finish, then retry.' });
            continue;
          }
          queue.set(node.id, { node, minimum: Math.max(minimum, queued?.minimum || 0),
            adaptive: Boolean(requested.refine || queued?.adaptive), generation, sampler: existing });
        }
      }
      status();
      void pump();
    } catch (error) {
      send({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }

  return { handle, destroy() { destroyed = true; queue.clear(); cache.clear(); },
    state: () => ({ generation, paused, queued: queue.size, cached: cache.size }) };
}
