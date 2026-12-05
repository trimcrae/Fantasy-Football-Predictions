import { createSimulator } from './engine.mjs?v=20261205-conditional-odds';
import { differenceInterval } from './precision.mjs?v=20261205-conditional-odds';
import { projectResult, estimateFor, estimateDifference, createAnchorReference } from './anchors.mjs?v=20261205-conditional-odds';

export const LEVERAGE_SCHEMA_VERSION = 2;
export const LEVERAGE_GOALS = Object.freeze(['playoff', 'division', 'bye', 'champion']);
const SIMULATION_VERSION = '3';

function canonicalJSON(value) {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

function fingerprint(value) {
  const text = canonicalJSON(value);
  let first = 0x811c9dc5, second = 0x9e3779b9;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca77);
    second ^= second >>> 13;
  }
  return `${text.length.toString(36)}-${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`;
}

function normalizedSeed(seed) {
  return (Number(seed) || 0) >>> 0;
}

function cleanPicks(data, picks = {}) {
  const clean = Object.create(null);
  if (!picks || typeof picks !== 'object' || Array.isArray(picks)) throw new Error('Picks must be a game-to-outcome mapping.');
  const games = new Map(data.games.map(game => [game.id, game]));
  for (const id of Object.keys(picks).sort()) {
    const game = games.get(id);
    // Like the engine, obsolete and final-game picks never change real results.
    if (!game || game.status === 'final') continue;
    const value = picks[id];
    if (![game.home, game.away, 'tie'].includes(value)) throw new Error(`Invalid pick for ${id}.`);
    clean[id] = value;
  }
  return clean;
}

/** Simulation inputs only: clocks and fetch timestamps must not discard samples. */
export function snapshotKey(data) {
  const inputs = {
    version: SIMULATION_VERSION, season: data.season,
    model: { homeFieldPoints: data.model?.homeFieldPoints, spreadSigma: data.model?.spreadSigma,
      tieProbability: data.model?.tieProbability },
    teams: data.teams.map(team => ({ id: team.id, conference: team.conference,
      division: team.division, rating: team.rating })),
    games: data.games.map(game => ({ id: game.id, week: game.week, kickoff: game.kickoff,
      home: game.home, away: game.away, neutral: game.neutral, status: game.status,
      homeScore: game.homeScore, awayScore: game.awayScore,
      homeWinProbability: game.homeWinProbability, tieProbability: game.tieProbability,
      homeMargin: game.homeMargin,
      liveScore: game.status === 'in_progress' && game.live
        ? [game.live.homeScore, game.live.awayScore] : undefined,
    })),
  };
  return `snapshot-v3-${fingerprint(inputs)}`;
}

export function scenarioKey(data, picks = {}, seed = 20261205) {
  return `${snapshotKey(data)}:sim${SIMULATION_VERSION}:${fingerprint({ picks: cleanPicks(data, picks), seed: normalizedSeed(seed) })}`;
}

/** The target game's pick is omitted: both branches explicitly replace it. */
export function leverageKey(data, { picks = {}, gameId, seed = 20261205 } = {}) {
  const others = cleanPicks(data, picks);
  delete others[gameId];
  return `leverage-v2:${scenarioKey(data, others, seed)}:${encodeURIComponent(gameId)}`;
}

/** Decorate a saved conditional pair without changing its shared-season odds. */
export function projectLeverageResult(data, input, { baseline = input.raw?.baseline || input.baseline,
  picks = input.raw?.picks || input.picks || {} } = {}) {
  const raw = input.raw || input;
  const gameId = input.gameId || raw.gameId;
  const game = data.games.find(candidate => candidate.id === gameId);
  if (!game || !raw.homeResult || !raw.awayResult) throw new Error('A leverage projection needs its game and raw branch samples.');
  const homeResult = projectResult(data, raw.homeResult, { baseline, picks: { ...picks, [game.id]: game.home } });
  const awayResult = projectResult(data, raw.awayResult, { baseline, picks: { ...picks, [game.id]: game.away } });
  const iterationsPerBranch = raw.homeResult.iterations;
  const rows = [game.home, game.away].flatMap(teamId => {
    const atHome = teamId === game.home;
    const wins = (atHome ? homeResult : awayResult).teams.find(team => team.id === teamId);
    const losses = (atHome ? awayResult : homeResult).teams.find(team => team.id === teamId);
    return LEVERAGE_GOALS.map(goal => {
      const winEstimate = estimateFor(wins, goal, iterationsPerBranch), loseEstimate = estimateFor(losses, goal, iterationsPerBranch);
      const ifWin = iterationsPerBranch ? winEstimate.probability : null;
      const ifLose = iterationsPerBranch ? loseEstimate.probability : null;
      return { teamId, gameId: game.id, goal, week: game.week, atHome,
        opponentId: atHome ? game.away : game.home, ifWin, ifLose,
        swing: iterationsPerBranch ? ifWin - ifLose : null,
        winSamples: iterationsPerBranch, loseSamples: iterationsPerBranch,
        winEstimate, loseEstimate,
        winInterval: winEstimate.interval, loseInterval: loseEstimate.interval,
        swingInterval: winEstimate.source === 'model' && loseEstimate.source === 'model'
          ? differenceInterval(ifWin, iterationsPerBranch, ifLose, iterationsPerBranch)
          : estimateDifference(winEstimate, loseEstimate) };
    });
  });
  return { key: input.key || raw.key, gameId: game.id, home: game.home, away: game.away, week: game.week,
    iterationsPerBranch, homeResult, awayResult, rows, raw };
}

/**
 * Two direct conditional simulations. Both receive count NEW samples on every
 * run(count), even if a branch has a negligible unconditional market chance.
 * All other picks stay fixed. The same seed aligns all unforced game draws.
 *
 * Completed games are never mutable. A locked future game is rejected unless
 * allowOverride is explicit, which replaces only that game's pick in each
 * branch. The main scenario itself is never mutated.
 */
export function createLeverageJob(data, { picks = {}, gameId, seed = 20261205, allowOverride = false,
  baselineProvider = null } = {}) {
  const game = data.games.find(candidate => candidate.id === gameId);
  if (!game) throw new Error(`Unknown leverage game ${gameId}.`);
  if (game.status === 'final') throw new Error(`Completed game ${gameId} cannot be branched.`);
  const otherPicks = cleanPicks(data, picks);
  if (Object.hasOwn(otherPicks, gameId) && !allowOverride) throw new Error(`Game ${gameId} is locked; explicit allowOverride is required.`);
  delete otherPicks[gameId];
  const key = leverageKey(data, { picks: otherPicks, gameId, seed });
  const homeSimulator = createSimulator(data, { picks: { ...otherPicks, [gameId]: game.home },
    seed, focusTeam: game.home, trackImpacts: false });
  const awaySimulator = createSimulator(data, { picks: { ...otherPicks, [gameId]: game.away },
    seed, focusTeam: game.away, trackImpacts: false });
  const reference = createAnchorReference(data, { seed });
  let contextData = data;
  return {
    key,
    updateFutures(futures) { contextData = { ...contextData, futures }; },
    run(count) {
      if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('Branch sample count must be a nonnegative integer.');
      const homeResult = homeSimulator.run(count);
      const awayResult = awaySimulator.run(count);
      const iterationsPerBranch = homeResult.iterations;
      // Both branches force a result, so conditional estimates need no extra
      // baseline simulation. Offline builders may supply an already saved one.
      const baseline = baselineProvider ? baselineProvider(iterationsPerBranch) : reference.result();
      const raw = { key, gameId, home: game.home, away: game.away, week: game.week,
        iterationsPerBranch, homeResult, awayResult, baseline, picks: otherPicks };
      return projectLeverageResult(contextData, raw, { baseline, picks: otherPicks });
    },
  };
}
