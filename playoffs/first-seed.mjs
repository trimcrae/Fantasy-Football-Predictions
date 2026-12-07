/**
 * Fit one shared season model to the followed team's actual No. 1 seed quote.
 * Only that team's unquoted regular-season games can change. Team ratings,
 * postseason strength, quoted games, results, and the general futures fit stay
 * intact. Every subsequent scenario uses the same fitted game probabilities.
 */
import { createSimulator, normalCDF } from './engine.mjs?v=20261207-first-seed-anchor';
import { snapshotKey } from './leverage.mjs?v=20261207-first-seed-anchor';
import { clinchedOutcomes } from './clinch.mjs?v=20261207-first-seed-anchor';
import { probabilityInterval } from './precision.mjs?v=20261207-first-seed-anchor';

export const FIRST_SEED_CALIBRATION_VERSION = 1;
const TRAINING_SAMPLES = 20000, VALIDATION_INITIAL = 30000, VALIDATION_MAX = 50000;
const TRAINING_TOLERANCE = .0015, VALIDATION_FLOOR = .002, MAX_OFFSET = 5, MAX_EVALUATIONS = 8;
const DEFAULT_SEED = 20261205, VALIDATION_SEED = 0x51f15e5d;
const INFERRED = new Set(['rating', 'market-calibrated-rating']);
const STATUSES = new Set(['accepted', 'aligned', 'no-quote', 'no-eligible-games', 'mathematical', 'bounded', 'validation-failed']);
const FIELDS = ['homeWinProbability', 'homeMargin'];
const finite = value => typeof value === 'number' && Number.isFinite(value);
const probability = value => finite(value) && value >= 0 && value <= 1;
const seedValue = seed => (Number(seed) || 0) >>> 0;
const now = () => globalThis.performance?.now?.() ?? Date.now();

function firstSeedQuote(data, team) {
  const futures = data?.futures;
  if (futures?.schemaVersion !== 1 || futures.season !== data.season || !Array.isArray(futures.quotes)) return null;
  const metrics = ['bye', 'seed1', 'seedLe1'];
  return futures.quotes.filter(quote => quote?.teamId === team && metrics.includes(quote.metric)
    && quote.status === 'active' && probability(quote.probability))
    .sort((a, b) => metrics.indexOf(a.metric) - metrics.indexOf(b.metric)
      || String(b.quoteAsOf || '').localeCompare(String(a.quoteAsOf || ''))
      || String(a.ticker || '').localeCompare(String(b.ticker || '')))[0] || null;
}

function eligible(game, team) {
  return game.status !== 'final' && [game.home, game.away].includes(team)
    && INFERRED.has(game.probabilitySource)
    && !['homeMoneyline', 'awayMoneyline', 'postedHomeMargin'].some(field => finite(game[field]))
    && !(['kalshi', 'espn'].includes(game.live?.source) && game.live?.available)
    && (!game.live?.pregame?.probabilitySource || INFERRED.has(game.live.pregame.probabilitySource))
    && probability(game.homeWinProbability);
}

function validAdjustment(entry) {
  return entry && typeof entry.gameId === 'string' && typeof entry.home === 'string' && typeof entry.away === 'string'
    && probability(entry.original?.homeWinProbability) && probability(entry.fitted?.homeWinProbability)
    && (!Object.hasOwn(entry.original, 'homeMargin') || entry.original.homeMargin == null || finite(entry.original.homeMargin))
    && finite(entry.fitted.homeMargin);
}

/** Remove only our still-identifiable numeric overlay, never a newer market/result. */
export function sourceFirstSeedSnapshot(data) {
  const calibration = data?.model?.firstSeedCalibration;
  if (!calibration) return data;
  const adjustments = new Map(calibration.version === FIRST_SEED_CALIBRATION_VERSION
    && Array.isArray(calibration.gameAdjustments)
    ? calibration.gameAdjustments.filter(validAdjustment).map(entry => [entry.gameId, entry]) : []);
  const games = data.games.map(game => {
    const entry = adjustments.get(game.id);
    if (!entry || game.home !== entry.home || game.away !== entry.away || !eligible(game, calibration.focusTeam)
      || FIELDS.some(field => game[field] !== entry.fitted[field])) return game;
    const restored = { ...game };
    for (const field of FIELDS) {
      if (Object.hasOwn(entry.original, field)) restored[field] = entry.original[field];
      else delete restored[field];
    }
    return restored;
  });
  const model = { ...data.model };
  delete model.firstSeedCalibration;
  return { ...data, model, games };
}

/** Numeric price/input identity: quote retrieval clocks do not trigger a fit. */
export function firstSeedCalibrationKey(data, { team = 'BUF', seed = DEFAULT_SEED } = {}) {
  const source = sourceFirstSeedSnapshot(data), quote = firstSeedQuote(source, team);
  const eligibleIds = source.games.filter(game => eligible(game, team)
    && game.homeWinProbability > 0 && game.homeWinProbability < 1).map(game => game.id).sort();
  return `first-seed-v${FIRST_SEED_CALIBRATION_VERSION}:${snapshotKey(source)}:${encodeURIComponent(team)}:${seedValue(seed)}:${quote?.probability ?? 'none'}:${JSON.stringify(eligibleIds)}`;
}

function impliedMargin(game, sigma) {
  if (finite(game.homeMargin) && Math.abs(normalCDF(game.homeMargin / sigma) - game.homeWinProbability) < 1e-8)
    return game.homeMargin;
  // Invert the engine's own CDF so a zero offset is exactly the current model,
  // including inferred games whose stored margin and probability differ.
  let low = -10, high = 10;
  for (let iteration = 0; iteration < 60; iteration++) {
    const middle = (low + high) / 2;
    if (normalCDF(middle) < game.homeWinProbability) low = middle; else high = middle;
  }
  return (low + high) / 2 * sigma;
}

function candidateFactory(source, team) {
  const sigma = Math.max(.1, source.model?.spreadSigma || 13.5);
  const games = source.games.filter(game => eligible(game, team) && game.homeWinProbability > 0 && game.homeWinProbability < 1);
  const margins = new Map(games.map(game => [game.id, impliedMargin(game, sigma)]));
  return { games, at(pointOffset) {
    if (pointOffset === 0) return { data: source, gameAdjustments: [] };
    const gameAdjustments = [];
    const changed = source.games.map(game => {
      if (!margins.has(game.id)) return game;
      const homeMargin = margins.get(game.id) + (game.home === team ? pointOffset : -pointOffset);
      const homeWinProbability = normalCDF(homeMargin / sigma);
      const original = Object.fromEntries(FIELDS.filter(field => Object.hasOwn(game, field)).map(field => [field, game[field]]));
      const fitted = { homeWinProbability, homeMargin };
      gameAdjustments.push({ gameId: game.id, home: game.home, away: game.away, original, fitted });
      return { ...game, ...fitted };
    });
    return { data: { ...source, games: changed }, gameAdjustments };
  } };
}

function sameAdjustments(left, right) {
  if (!Array.isArray(left) || left.length !== right.length || !left.every(validAdjustment)) return false;
  const expected = new Map(right.map(entry => [entry.gameId, entry]));
  return new Set(left.map(entry => entry.gameId)).size === left.length && left.every(entry => {
    const other = expected.get(entry.gameId);
    return other && entry.home === other.home && entry.away === other.away
      && ['original', 'fitted'].every(side => FIELDS.every(field =>
        Object.hasOwn(entry[side], field) === Object.hasOwn(other[side], field)
        && entry[side][field] === other[side][field]));
  });
}

/** Replay a valid plan exactly, keeping the latest source/quote metadata. */
export function applyFirstSeedCalibration(data, calibration) {
  const source = sourceFirstSeedSnapshot(data);
  if (!calibration || calibration.version !== FIRST_SEED_CALIBRATION_VERSION || !STATUSES.has(calibration.status)
      || !source.teams.some(team => team.id === calibration.focusTeam)
      || !Number.isInteger(calibration.seed) || calibration.seed < 0 || calibration.seed > 0xffffffff
      || calibration.sourceKey !== snapshotKey(source)
      || calibration.key !== firstSeedCalibrationKey(source, { team: calibration.focusTeam, seed: calibration.seed })
      || !finite(calibration.pointOffset) || Math.abs(calibration.pointOffset) > MAX_OFFSET) return null;
  const quote = firstSeedQuote(source, calibration.focusTeam);
  if (calibration.target !== (quote?.probability ?? null)) return null;
  const applied = calibration.status === 'accepted';
  if (!applied && calibration.pointOffset !== 0) return null;
  const candidate = candidateFactory(source, calibration.focusTeam).at(applied ? calibration.pointOffset : 0);
  if (!sameAdjustments(calibration.gameAdjustments, candidate.gameAdjustments)
    || !Array.isArray(calibration.changedGameIds)
    || JSON.stringify([...calibration.changedGameIds].sort()) !== JSON.stringify(candidate.gameAdjustments.map(entry => entry.gameId).sort())) return null;
  return { ...candidate.data, model: { ...source.model, firstSeedCalibration: {
    ...calibration, quote: quote ? { ...quote } : null,
  } } };
}

function rawBye(result, team) {
  const row = result?.teams?.find(candidate => candidate.id === team), counts = row?.jointCounts;
  if (!Number.isInteger(result?.iterations) || result.iterations <= 0 || !Array.isArray(counts) || counts.length !== 24
    || counts.some(value => !Number.isSafeInteger(value) || value < 0) || counts[1] || counts[2]
    || counts.reduce((sum, value) => sum + value, 0) !== result.iterations) return null;
  return (counts[3] + counts[4] + counts[5]) / result.iterations;
}

/**
 * Small monotone, common-random-number fit; never fit again to selected outcomes.
 * baselineResult may be {sourceKey, seed, result}; untagged or projected counts
 * are not trusted as a source-model reference. The optional result must contain
 * exactly 20,000 seasons.
 */
export function fitFirstSeedSnapshot(data, { team = 'BUF', seed = DEFAULT_SEED, baselineResult, onProgress = () => {} } = {}) {
  const started = now(), source = sourceFirstSeedSnapshot(data), numericSeed = seedValue(seed);
  if (!source.teams.some(candidate => candidate.id === team)) throw new Error(`Unknown first-seed team ${team}.`);
  const sourceKey = snapshotKey(source), quote = firstSeedQuote(source, team);
  const diagnostic = { version: FIRST_SEED_CALIBRATION_VERSION,
    key: firstSeedCalibrationKey(source, { team, seed: numericSeed }), sourceKey, focusTeam: team, seed: numericSeed,
    target: quote?.probability ?? null, quote: quote ? { ...quote } : null, pointOffset: 0, status: 'no-quote',
    training: null, validation: null, changedGameIds: [], gameAdjustments: [] };
  const finish = (status, candidate = { data: source, gameAdjustments: [] }) => {
    diagnostic.status = status; diagnostic.elapsedMilliseconds = Math.round(now() - started);
    diagnostic.gameAdjustments = candidate.gameAdjustments;
    diagnostic.changedGameIds = candidate.gameAdjustments.map(entry => entry.gameId);
    return { ...candidate.data, model: { ...source.model, firstSeedCalibration: diagnostic } };
  };
  const certainty = clinchedOutcomes(source, {})[team]?.bye;
  if (certainty?.exact) { diagnostic.mathematicalProbability = certainty.probability; return finish('mathematical'); }
  if (!quote) return finish('no-quote');
  const candidates = candidateFactory(source, team);
  if (!candidates.games.length) return finish('no-eligible-games');

  const evaluations = new Map();
  const certified = baselineResult?.sourceKey === sourceKey && baselineResult.seed === numericSeed
    && baselineResult.result?.iterations === TRAINING_SAMPLES ? rawBye(baselineResult.result, team) : null;
  function evaluate(pointOffset) {
    if (evaluations.has(pointOffset)) return evaluations.get(pointOffset);
    const candidate = candidates.at(pointOffset);
    const p = pointOffset === 0 && certified !== null ? certified
      : rawBye(createSimulator(candidate.data, { seed: numericSeed, focusTeam: team, trackImpacts: false }).run(TRAINING_SAMPLES), team);
    if (p === null) throw new Error('The first-seed fit requires valid raw season counts.');
    const result = { ...candidate, pointOffset, probability: p };
    evaluations.set(pointOffset, result);
    onProgress({ stage: 'training', evaluations: evaluations.size, maxEvaluations: MAX_EVALUATIONS,
      samples: TRAINING_SAMPLES, pointOffset, probability: p, target: quote.probability });
    return result;
  }
  const original = evaluate(0), target = quote.probability;
  let best = original;
  const error = candidate => Math.abs(candidate.probability - target);
  if (error(best) > TRAINING_TOLERANCE) {
    const direction = Math.sign(target - original.probability);
    let edge = original, amount = 1;
    while (evaluations.size < MAX_EVALUATIONS) {
      edge = evaluate(direction * amount);
      if (error(edge) < error(best)) best = edge;
      if ((original.probability - target) * (edge.probability - target) <= 0 || amount === MAX_OFFSET) break;
      amount = Math.min(MAX_OFFSET, amount * 2);
    }
    let low = original.probability <= edge.probability ? original : edge;
    let high = original.probability <= edge.probability ? edge : original;
    while (error(best) > TRAINING_TOLERANCE && evaluations.size < MAX_EVALUATIONS
      && low.probability <= target && high.probability >= target && high.probability > low.probability) {
      const fraction = Math.max(.05, Math.min(.95, (target - low.probability) / (high.probability - low.probability)));
      const pointOffset = low.pointOffset + fraction * (high.pointOffset - low.pointOffset);
      if (pointOffset === low.pointOffset || pointOffset === high.pointOffset) break;
      const next = evaluate(pointOffset);
      if (error(next) < error(best)) best = next;
      if (next.probability < target) low = next; else high = next;
    }
  }
  diagnostic.training = { seed: numericSeed, samples: TRAINING_SAMPLES, sourceProbability: original.probability,
    probability: best.probability, residual: best.probability - target, tolerance: TRAINING_TOLERANCE,
    evaluations: evaluations.size, usedProvidedBaseline: certified !== null,
    points: [...evaluations.values()].map(({ pointOffset, probability }) => ({ pointOffset, probability })) };
  diagnostic.attemptedPointOffset = best.pointOffset;
  if (error(best) > TRAINING_TOLERANCE) return finish('bounded');

  const validationSeed = (numericSeed ^ DEFAULT_SEED ^ VALIDATION_SEED) >>> 0;
  const validation = createSimulator(best.data, { seed: validationSeed, focusTeam: team, trackImpacts: false });
  let checked = validation.run(VALIDATION_INITIAL), p = rawBye(checked, team);
  if (Math.abs(p - target) > VALIDATION_FLOOR) { checked = validation.run(VALIDATION_MAX - VALIDATION_INITIAL); p = rawBye(checked, team); }
  const sourceValidation = best.pointOffset === 0 ? checked
    : createSimulator(source, { seed: validationSeed, focusTeam: team, trackImpacts: false }).run(checked.iterations);
  const sourceProbability = rawBye(sourceValidation, team), interval = probabilityInterval(p, checked.iterations);
  const tolerance = Math.max(VALIDATION_FLOOR, interval.radius);
  const passed = Math.abs(p - target) <= tolerance
    && (best.pointOffset === 0 || Math.abs(p - target) <= Math.abs(sourceProbability - target) + TRAINING_TOLERANCE);
  diagnostic.validation = { seed: validationSeed, samples: checked.iterations, sourceProbability, probability: p,
    residual: p - target, tolerance, interval, passed };
  onProgress({ stage: 'validation', samples: checked.iterations, probability: p, target, passed });
  if (!passed) return finish('validation-failed');
  diagnostic.pointOffset = best.pointOffset;
  return finish(best.pointOffset === 0 ? 'aligned' : 'accepted', best);
}
