import { createSimulator } from './engine.mjs?v=20261224-range';
import { fitTitleSnapshot } from './title-fit.mjs?v=20261224-range';
import { fitFirstSeedSnapshot } from './first-seed-fit.mjs?v=20261224-books';
import { samplingPolicy } from './precision.mjs?v=20261205-scenario-audit';
import { createLeverageJob, leverageKey, snapshotKey } from './leverage.mjs?v=20261224-model-seed';
import { projectResult, anchoredSamplingPlan } from './anchors.mjs?v=20261224-model-seed';
import { largestImpactGoal } from './goal-order.mjs?v=20261205-scenario-audit';
import { scenarioCalibrationKey, publishedFirstSeedSnapshot, validateFirstSeedBaseline } from './first-seed.mjs?v=20261224-books';

// Keep accumulators alive. A scenario generation cancels obsolete work without
// throwing away the shared, deterministic baseline or a paused scenario's samples.
const BATCH = 2000;
let data = null, seed = 20261205, baseline = null, baselineResult = null;
let baselineFocus = 'BUF', publishedBaseline = null;
let main = null, scheduled = false, tickNumber = 0, pumpTimer = null;
const baselineSnapshots = new Map();
const branchJobs = new Map();
const branchRequests = new Map();
const now = () => typeof performance !== 'undefined' ? performance.now() : Date.now();
const compactBaseline = result => ({ iterations: result.iterations, teams: result.teams,
  deepTiebreakRate: result.deepTiebreakRate, deepTiebreakCount: result.deepTiebreakCount });
const teamRow = (result, team) => result?.teams?.find(row => row.id === team);
const chooseGoal = row => !row || row.playoff < .995 ? 'playoff'
  : row.division < .995 ? 'division' : row.bye < .995 ? 'bye' : 'champion';

function clearWork() {
  if (pumpTimer !== null) clearTimeout(pumpTimer);
  pumpTimer = null; scheduled = false; tickNumber = 0;
  data = null; baseline = null; baselineResult = null; main = null;
  publishedBaseline = null; baselineFocus = 'BUF';
  baselineSnapshots.clear(); branchJobs.clear(); branchRequests.clear();
}

function initialize(snapshot, nextSeed, { focusTeam = 'BUF', savedBaseline = null } = {}) {
  // Construct first, so malformed data can never leave a usable old simulator.
  const nextBaseline = createSimulator(snapshot, { picks: {}, focusTeam, seed: nextSeed });
  data = snapshot; seed = nextSeed; baseline = nextBaseline;
  baselineFocus = focusTeam;
  // Published team rows are reusable across all views. An impact vector from
  // a legacy saved result describes only the team followed when it was made.
  publishedBaseline = savedBaseline?.impacts?.length ? { ...savedBaseline, impacts: [] } : savedBaseline;
  // Saved results are available immediately, but do not hydrate the engine's
  // accumulator. Conditional runs/Run more create actual draws only as needed.
  if (publishedBaseline) baselineSnapshots.set(publishedBaseline.iterations, compactBaseline(publishedBaseline));
}

function prepareSnapshot(message) {
  // Preparation is the model boundary. Old scenario/branch timers must stop even
  // when validation fails; the caller explicitly submits the next run.
  clearWork();
  const source = message.data, focusTeam = message.focusTeam, nextSeed = message.seed ?? 20261205;
  if (!source || !Array.isArray(source.teams) || !Array.isArray(source.games)
      || !source.teams.some(team => team.id === focusTeam)) {
    throw new Error('Preparing scenarios needs a season snapshot and a team in that snapshot.');
  }
  const sourceKey = snapshotKey(source);
  const options = { seed: nextSeed };
  const calibrationKey = scenarioCalibrationKey(source, options);
  // Reuse a published plan or a nearby solved price first. A live change can
  // invalidate both. Fit the new unpicked inputs once, before any scenario,
  // path or leverage worker can use them. Never carry over a previous offset.
  const published = publishedFirstSeedSnapshot(source, options);
  // A team with no quote still plays in the same fitted league as every other team.
  const regular = published.matched ? published.data : fitFirstSeedSnapshot(published.data, options);
  const effective = regular.model?.titleCalibration ? regular : fitTitleSnapshot(regular, options);
  const saved = validateFirstSeedBaseline(effective, message.baseline, options)
    || validateFirstSeedBaseline(effective, published.baseline, options);
  initialize(effective, nextSeed, { focusTeam, savedBaseline: saved?.result || null });
  self.postMessage({ type: 'prepared', generation: message.generation, focusTeam, sourceKey,
    calibrationKey, data: effective, baseline: publishedBaseline,
    published: published.matched, reason: published.reason });
}

function runBaselineTo(target) {
  while ((baselineResult?.iterations || 0) < target) {
    baselineResult = baseline.run(Math.min(BATCH, target - (baselineResult?.iterations || 0)));
    baselineSnapshots.set(baselineResult.iterations, compactBaseline(baselineResult));
  }
}
function currentPlan() {
  if (!main) return null;
  const matched = baselineSnapshots.get(main.result?.iterations) || baselineResult;
  if (!main.metric && !main.resolvedMetric && (main.result?.iterations || 0) >= 20000) {
    const projected = projectResult(data, main.result, { baseline: matched, picks: main.picks, focusTeam: main.focusTeam });
    main.resolvedMetric = largestImpactGoal(projected, { picks: main.picks }) || chooseGoal(teamRow(projected, main.focusTeam));
  }
  return anchoredSamplingPlan(data, main.result, { baseline: matched, picks: main.picks, team: main.focusTeam,
    metric: main.metric || main.resolvedMetric || 'playoff', mode: main.mode, minimum: main.minimum });
}
function publishMain(type = 'progress', force = false) {
  if (!main?.result) return;
  if (!force && now() - main.lastPosted < 140 && main.result.iterations !== 20000) return;
  main.lastPosted = now();
  const matched = baselineSnapshots.get(main.result.iterations)
    || (baselineResult?.iterations === main.result.iterations ? compactBaseline(baselineResult) : null);
  self.postMessage({ type, runId: main.runId, result: main.result,
    baseline: matched || compactBaseline(baselineResult), plan: currentPlan(),
    metric: main.metric || main.resolvedMetric || null,
    mode: main.mode, paused: main.paused });
}
function ensurePump() {
  if (scheduled) return;
  if (!main?.running && !branchRequests.size) return;
  scheduled = true;
  pumpTimer = setTimeout(tick, 0);
}
function mainStep() {
  if (!main?.running) return;
  let plan = currentPlan();
  if (plan.done) {
    main.running = false; main.paused = false;
    publishMain('complete', true); return;
  }
  const current = main.result?.iterations || 0;
  const target = Math.min(current + BATCH, plan.max);
  runBaselineTo(target);
  if (main.isBaseline) main.result = baselineResult;
  else main.result = main.simulator.run(target - current);
  plan = currentPlan();
  if (plan.done) { main.running = false; main.paused = false; publishMain('complete', true); }
  else publishMain('progress', current === 0);
}
function branchStep() {
  const entry = branchRequests.entries().next().value;
  if (!entry) return;
  const [requestId, request] = entry;
  // Round robin requests, so one explicit refinement can run alongside a chart.
  branchRequests.delete(requestId);
  let pending = null;
  for (let offset = 0; offset < request.games.length; offset++) {
    const index = ((request.cursor || 0) + offset) % request.games.length;
    const id = request.games[index];
    if ((branchJobs.get(request.keys.get(id))?.result?.iterationsPerBranch || 0) < request.iterations) {
      pending = id; request.cursor = (index + 1) % request.games.length; break;
    }
  }
  if (!pending) {
    self.postMessage({ type: 'leverageComplete', requestId, completedGames: request.games.length,
      totalGames: request.games.length });
    return;
  }
  const key = request.keys.get(pending);
  let cached = branchJobs.get(key);
  if (!cached) {
    cached = { job: createLeverageJob(data, { picks: request.picks, gameId: pending, seed }), result: null, lastPosted: 0 };
    branchJobs.set(key, cached);
    if (branchJobs.size > 96) {
      const active = new Set([...request.keys.values()]);
      for (const queued of branchRequests.values()) for (const activeKey of queued.keys.values()) active.add(activeKey);
      for (const oldKey of branchJobs.keys()) { if (branchJobs.size <= 96) break; if (!active.has(oldKey)) branchJobs.delete(oldKey); }
    }
  }
  const current = cached.result?.iterationsPerBranch || 0;
  cached.result = cached.job.run(Math.min(BATCH, request.iterations - current));
  const completedGames = request.games.filter(id => {
    const otherKey = request.keys.get(id);
    return (branchJobs.get(otherKey)?.result?.iterationsPerBranch || 0) >= request.iterations;
  }).length;
  if (current === 0 || now() - cached.lastPosted > 160 || cached.result.iterationsPerBranch >= request.iterations) {
    cached.lastPosted = now();
    self.postMessage({ type: 'leverageProgress', requestId, gameId: pending, result: cached.result,
      completedGames, totalGames: request.games.length, target: request.iterations });
  }
  if (completedGames === request.games.length) {
    self.postMessage({ type: 'leverageComplete', requestId, completedGames, totalGames: request.games.length });
  } else branchRequests.set(requestId, request);
}
function tick() {
  scheduled = false; pumpTimer = null;
  try {
    // First estimate gets priority; thereafter alternate to keep both tools moving.
    if (main?.running && ((main.result?.iterations || 0) < 20000 || !branchRequests.size || tickNumber++ % 2 === 0)) mainStep();
    else if (branchRequests.size) {
      const requestId = branchRequests.keys().next().value;
      try { branchStep(); } catch (error) {
        branchRequests.delete(requestId);
        self.postMessage({ type: 'error', requestId, message: error instanceof Error ? error.message : String(error) });
      }
    }
  } catch (error) {
    if (main) main.running = false;
    branchRequests.clear();
    self.postMessage({ type: 'error', runId: main?.runId, message: error instanceof Error ? error.message : String(error) });
  }
  ensurePump();
}
function accept(message) {
  if (!message || typeof message !== 'object') throw new Error('The worker needs a message object.');
  if (message.type === 'prepare') { prepareSnapshot(message); return; }
  if (message.type === 'init') {
    clearWork();
    const nextSeed = message.seed ?? 20261205;
    const saved = validateFirstSeedBaseline(message.data, message.baseline, { seed: nextSeed });
    initialize(message.data, nextSeed, { focusTeam: message.focusTeam || 'BUF', savedBaseline: saved?.result || null });
    self.postMessage({ type: 'ready', baseline: publishedBaseline }); return;
  }
  if (!data) throw new Error('The worker needs a season snapshot before it can calculate.');
  if (message.type === 'futures') {
    data = { ...data, futures: message.futures };
    for (const cached of branchJobs.values()) {
      cached.job.updateFutures(message.futures);
      cached.result = cached.job.run(0); cached.lastPosted = 0;
    }
    for (const [requestId, request] of branchRequests) {
      for (const gameId of request.games) {
        const cached = branchJobs.get(request.keys.get(gameId));
        if (cached?.result) self.postMessage({ type: 'leverageProgress', requestId, gameId,
          result: cached.result, completedGames: 0, totalGames: request.games.length, target: request.iterations });
      }
    }
    if (main) {
      main.resolvedMetric = null;
      if (!main.paused) main.running = !currentPlan().done;
      publishMain(main.paused ? 'paused' : main.running ? 'progress' : 'complete', true);
    }
  } else if (message.type === 'scenario') {
    const picks = message.picks || {};
    // Follow the latest selection if the user switched during prepare. Once
    // draws exist, keep that accumulator and simulate other teams' impacts
    // separately. Only the team rows are shared across different focuses.
    if (!baselineResult && message.focusTeam !== baselineFocus) {
      baselineFocus = message.focusTeam;
      baseline = createSimulator(data, { picks: {}, focusTeam: baselineFocus, seed });
    }
    const isBaseline = Object.keys(picks).length === 0 && message.focusTeam === baselineFocus;
    const saved = (baselineResult?.iterations || 0) >= (publishedBaseline?.iterations || 0)
      ? baselineResult : publishedBaseline;
    main = { runId: message.runId, picks, focusTeam: message.focusTeam,
      mode: samplingPolicy(message.mode).mode, metric: message.metric || null,
      resolvedMetric: null, minimum: 0, running: true, paused: false, lastPosted: 0,
      isBaseline, simulator: isBaseline ? baseline : createSimulator(data, { picks, focusTeam: message.focusTeam, seed }),
      result: isBaseline ? saved : null };
    branchRequests.clear();
    if (main.result) {
      if (currentPlan().done) { main.running = false; publishMain('complete', true); }
      else publishMain('progress', true);
    }
  } else if (message.type === 'pause' && main?.runId === message.runId) {
    main.running = false; main.paused = true; publishMain('paused', true);
  } else if (['resume', 'configure', 'more'].includes(message.type) && main?.runId === message.runId) {
    if (message.mode) main.mode = samplingPolicy(message.mode).mode;
    if (message.metric !== undefined && (message.metric || null) !== main.metric) {
      main.metric = message.metric || null; main.resolvedMetric = null;
    }
    if (message.type === 'more') main.minimum = Math.max(main.minimum,
      (main.result?.iterations || 0) + samplingPolicy(main.mode).increment);
    main.running = true; main.paused = false;
  } else if (message.type === 'leverageCancel') {
    branchRequests.delete(message.requestId);
  } else if (message.type === 'leverage') {
    const games = [...new Set(message.games || [])];
    for (const gameId of games) {
      const game = data.games.find(candidate => candidate.id === gameId);
      if (!game || game.status === 'final' || message.picks?.[gameId]) throw new Error('A comparison needs an open, unpicked game.');
    }
    const iterations = Number.isSafeInteger(message.iterations) && message.iterations >= 20000
      ? Math.min(2000000, message.iterations) : 20000;
    const request = { games, picks: message.picks || {}, iterations, keys: new Map() };
    for (const gameId of games) {
      const key = leverageKey(data, { picks: request.picks, gameId, seed });
      request.keys.set(gameId, key);
      const cached = branchJobs.get(key);
      if (cached?.result) self.postMessage({ type: 'leverageProgress', requestId: message.requestId,
        gameId, result: cached.result, completedGames: 0, totalGames: games.length, target: iterations });
    }
    branchRequests.set(message.requestId, request);
  }
  ensurePump();
}
self.onmessage = ({ data: message }) => {
  try { accept(message); }
  catch (error) { self.postMessage({ type: 'error', runId: message?.runId ?? main?.runId,
    requestId: message?.requestId, generation: message?.generation,
    message: error instanceof Error ? error.message : String(error) }); }
};
