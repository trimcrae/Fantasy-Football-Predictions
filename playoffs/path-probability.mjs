/** Conditional game-odds likelihoods for a tree whose row picks may be nonconsecutive. */
import { normalizeTreePicks, outcomeProbability } from './tree.mjs?v=20261224-model-seed';
import { largestImpactGoal, orderGoalsBySwing } from './goal-order.mjs?v=20261205-scenario-audit';

export const PATH_GOALS = Object.freeze(['playoff', 'division', 'bye']);
const SUFFIX = { playoff: 'Playoff', division: 'Division', bye: 'Bye' };
const probability = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
const own = (object, key) => Object.hasOwn(object, key);
const logOf = value => value === 0 ? -Infinity : Math.log(value);
const amount = logProbability => ({ probability: Math.exp(logProbability), logProbability,
  underflow: Number.isFinite(logProbability) && Math.exp(logProbability) === 0 });

function pathSteps(nodeOrPath) {
  const path = Array.isArray(nodeOrPath) ? nodeOrPath : nodeOrPath?.path;
  if (!Array.isArray(path)) throw new TypeError('A path must be a node or an array of game outcomes.');
  return path;
}

/** A later selected week does not make an earlier, still-open prefix incompatible. */
export function compatiblePath(nodeOrPath, picks = {}) {
  return pathSteps(nodeOrPath).every(step => !own(picks, step.gameId) || picks[step.gameId] === step.winner);
}

/**
 * Build once per render, then query each node. Probabilities are products of
 * unpicked outcome probabilities, never a division of tiny joint likelihoods.
 *
 * A matching pick contributes one even when the outcome was impossible in
 * the original model. A forced Week 18 result never changes earlier games.
 * For an open finale, the chance of resting starters depends on the results
 * leading into it, including picks elsewhere and earlier steps of this path.
 */
export function createPathProbabilities(model, { picks = model?.selectionPicks || model?.basePicks || {} } = {}) {
  if (!model?.data || !Array.isArray(model.games)) throw new TypeError('A tree model is required.');
  const selected = normalizeTreePicks(model.data, picks);
  const allGames = new Map(model.data.games.map(game => [game.id, game]));
  const treeGames = new Map(model.games.map(game => [game.id, game]));
  const outcomes = new Map();
  function raw(game, winner, prefix) {
    if (![game.home, game.away, 'tie'].includes(winner)) throw new Error(`Invalid branch outcome for ${game.id}.`);
    // Only the finale can vary between prefixes in a single render.
    const key = `${game.id}:${winner}` + (prefix ? JSON.stringify(prefix) : '');
    if (!outcomes.has(key)) {
      const picks = prefix ? { ...selected, ...prefix } : selected;
      const value = outcomeProbability(model.data, game, winner, picks);
      if (!probability(value)) throw new Error(`Invalid outcome probability for ${game.id}.`);
      outcomes.set(key, value);
    }
    return outcomes.get(key);
  }
  let conditionLogProbability = 0, binaryLogProbability = 0;
  const zeroProbabilityPicks = [];
  for (const [id, winner] of Object.entries(selected)) {
    const p = raw(allGames.get(id), winner);
    conditionLogProbability += logOf(p);
    if (p === 0) zeroProbabilityPicks.push(id);
  }
  for (const game of model.games) {
    if (own(selected, game.id)) {
      if (selected[game.id] === 'tie') binaryLogProbability = -Infinity;
    } else binaryLogProbability += Math.log1p(-raw(game, 'tie'));
  }
  const condition = amount(conditionLogProbability), binary = amount(binaryLogProbability);
  const forced = zeroProbabilityPicks.length > 0;

  function forOutcome(gameOrId, winner) {
    const game = treeGames.get(typeof gameOrId === 'string' ? gameOrId : gameOrId?.id);
    if (!game) throw new Error('A path outcome must belong to the current tree schedule.');
    const p = raw(game, winner); // Validate even if the game is already selected.
    return own(selected, game.id) ? Number(selected[game.id] === winner) : p;
  }
  function forNode(nodeOrPath) {
    const steps = pathSteps(nodeOrPath), prefix = Object.create(null);
    let logProbability = 0, compatible = true;
    for (const step of steps) {
      const game = treeGames.get(step?.gameId);
      if (!game || own(prefix, game.id)) throw new Error('A path must contain unique games from the current tree schedule.');
      const p = raw(game, step.winner, game.week === 18 ? prefix : null);
      prefix[game.id] = step.winner;
      if (own(selected, game.id)) {
        if (selected[game.id] !== step.winner) compatible = false;
      } else logProbability += logOf(p);
    }
    return { ...amount(compatible ? logProbability : -Infinity), compatible, forced };
  }
  return { forNode, forOutcome, picks: selected, forced, zeroProbabilityPicks,
    conditionProbability: condition.probability, conditionLogProbability, conditionUnderflow: condition.underflow,
    binaryMass: binary.probability, binaryLogProbability, binaryUnderflow: binary.underflow,
    omittedTieMass: Math.max(0, -Math.expm1(binaryLogProbability)) };
}

/** Convenience for occasional calls; use a context for a whole rendered tree. */
export function conditionalPathProbability(model, nodeOrPath, options) {
  return createPathProbabilities(model, options).forNode(nodeOrPath);
}

/** Open → followed-team win → followed-team loss → open. A prior tie clears. */
export function cycleRowPick(game, team, picks = {}) {
  if (!game?.id || game.status === 'final' || ![game.home, game.away].includes(team))
    throw new Error('Only an unfinished game for the followed team can be cycled.');
  if (!picks || typeof picks !== 'object' || Array.isArray(picks)) throw new TypeError('Picks must map games to outcomes.');
  const opponent = game.home === team ? game.away : game.home;
  const current = picks[game.id], result = { ...picks };
  if (current == null) result[game.id] = team;
  else if (current === team) result[game.id] = opponent;
  else if (current === opponent || current === 'tie') delete result[game.id];
  else throw new Error(`Invalid selected outcome for ${game.id}.`);
  return result;
}

function goalProbability(row, goal) {
  const value = row?.estimates?.[goal]?.probability ?? row?.metrics?.[goal] ?? row?.[goal];
  return probability(value) ? value : null;
}

/**
 * Reuse the existing impact ranking, restricted to the tree's three objectives.
 * Reliable current swings take priority; the main automatic goal is a fallback.
 * Direct market estimates need no simulation count to inform the outlook fallback.
 */
export function relevantPathGoal(result, { teamId, row = result?.teams?.find(team => team.id === teamId),
  picks = {}, automaticGoal = null, branchResults = [], minimumSamples = 100, minimumSwing = .003 } = {}) {
  const impacts = (result?.impacts || []).filter(impact => Number.isFinite(impact.homeSamples)
    && Number.isFinite(impact.awaySamples) && impact.homeSamples >= minimumSamples && impact.awaySamples >= minimumSamples)
    .map(impact => {
      const selected = { gameId: impact.gameId, homeSamples: impact.homeSamples, awaySamples: impact.awaySamples };
      for (const goal of PATH_GOALS) {
        const home = impact.homeEstimates?.[goal]?.probability ?? impact[`home${SUFFIX[goal]}`];
        const away = impact.awayEstimates?.[goal]?.probability ?? impact[`away${SUFFIX[goal]}`];
        if (probability(home) && probability(away)) {
          selected[`home${SUFFIX[goal]}`] = home; selected[`away${SUFFIX[goal]}`] = away;
        }
      }
      return selected;
    });
  const fromImpacts = largestImpactGoal({ impacts }, { picks, minimumSamples, minimumSwing });
  if (PATH_GOALS.includes(fromImpacts)) return fromImpacts;

  const swings = [];
  for (const goal of PATH_GOALS) {
    const values = branchResults.filter(branch => branch?.compatible !== false)
      .map(branch => goalProbability(branch?.result || branch, goal)).filter(value => value !== null);
    if (values.length > 1) swings.push({ goal, swing: Math.max(...values) - Math.min(...values) });
  }
  if (swings.some(value => value.swing >= minimumSwing)) return orderGoalsBySwing(swings, PATH_GOALS)[0];
  if (PATH_GOALS.includes(automaticGoal)) return automaticGoal;

  // Match the main simulator's outlook fallback, without adding a title goal.
  const playoff = goalProbability(row, 'playoff'), division = goalProbability(row, 'division'), bye = goalProbability(row, 'bye');
  if (playoff !== null && playoff < .995) return 'playoff';
  if (division !== null && division < .995) return 'division';
  if (bye !== null) return 'bye';
  if (playoff !== null) return 'playoff';
  if (division !== null) return 'division';
  return 'playoff';
}
