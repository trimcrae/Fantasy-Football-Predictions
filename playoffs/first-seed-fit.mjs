/** Shared by the publisher and the scenario worker. Only publication builds full baseline rows. */
import { fitTitleSnapshot } from './title-fit.mjs?v=20261219-title';
import { createFirstSeedCounter, createSimulator } from './engine.mjs?v=20261219-title';
import { snapshotKey } from './simulation-inputs.mjs?v=20261219-title';
import { clinchedOutcomes } from './clinch.mjs?v=20261219-title';
import { probabilityInterval } from './precision.mjs?v=20261205-scenario-audit';
import { FIRST_SEED_CALIBRATION_VERSION, FIRST_SEED_PROFILE_VERSION, firstSeedQuote, firstSeedCandidates, firstSeedResponseSpan,
  firstSeedCalibrationKey, sourceFirstSeedSnapshot, validateFirstSeedBaseline } from './first-seed.mjs?v=20261219-title';
const TRAINING_SAMPLES = 20000, VALIDATION_INITIAL = 30000, VALIDATION_MAX = 50000;
const TRAINING_TOLERANCE = .0015, VALIDATION_FLOOR = .002, MAX_OFFSET = 5, MAX_EVALUATIONS = 8;
const DEFAULT_SEED = 20261205, VALIDATION_SEED = 0x51f15e5d;
const seedValue = seed => (Number(seed) || 0) >>> 0;
const now = () => globalThis.performance?.now?.() ?? Date.now();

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
  const candidates = firstSeedCandidates(source, team);
  if (!candidates.games.length) return finish('no-eligible-games');

  const evaluations = new Map();
  const supplied = validateFirstSeedBaseline(source, baselineResult, { seed: numericSeed });
  const certified = supplied?.result.iterations === TRAINING_SAMPLES
    ? supplied.result.teams.find(row => row.id === team).bye : null;
  function evaluate(pointOffset) {
    if (evaluations.has(pointOffset)) return evaluations.get(pointOffset);
    const candidate = candidates.at(pointOffset);
    const p = pointOffset === 0 && certified !== null ? certified
      : createFirstSeedCounter(candidate.data, { seed: numericSeed, focusTeam: team }).run(TRAINING_SAMPLES);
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
  const validation = createFirstSeedCounter(best.data, { seed: validationSeed, focusTeam: team });
  let samples = VALIDATION_INITIAL, p = validation.run(samples);
  if (Math.abs(p - target) > VALIDATION_FLOOR) {
    p = validation.run(VALIDATION_MAX - samples);
    samples = VALIDATION_MAX;
  }
  const sourceProbability = best.pointOffset === 0 ? p
    : createFirstSeedCounter(source, { seed: validationSeed, focusTeam: team }).run(samples);
  const interval = probabilityInterval(p, samples);
  const tolerance = Math.max(VALIDATION_FLOOR, interval.radius);
  const passed = Math.abs(p - target) <= tolerance
    && (best.pointOffset === 0 || Math.abs(p - target) <= Math.abs(sourceProbability - target) + TRAINING_TOLERANCE);
  diagnostic.validation = { seed: validationSeed, samples, sourceProbability, probability: p,
    residual: p - target, tolerance, interval, passed };
  onProgress({ stage: 'validation', samples, probability: p, target, passed });
  if (!passed) return finish('validation-failed');
  diagnostic.pointOffset = best.pointOffset;
  return finish(best.pointOffset === 0 ? 'aligned' : 'accepted', best);
}

/** Publish a ready baseline and a narrow response window; all simulation is offline. */
export function buildFirstSeedProfile(data, { team = 'BUF', seed = DEFAULT_SEED, baselineResult, onProgress = () => {} } = {}) {
  const source = sourceFirstSeedSnapshot(data), numericSeed = seedValue(seed);
  const regular = fitFirstSeedSnapshot(source, { team, seed: numericSeed, baselineResult, onProgress });
  const effective = fitTitleSnapshot(regular, { team, seed: numericSeed });
  const calibration = effective.model.firstSeedCalibration, effectiveKey = snapshotKey(effective);
  const supplied = validateFirstSeedBaseline(effective, baselineResult, { seed: numericSeed });
  const result = supplied?.result.iterations === TRAINING_SAMPLES ? supplied.result
    : createSimulator(effective, { seed: numericSeed, focusTeam: team, trackImpacts: false }).run(TRAINING_SAMPLES);
  const baseline = { sourceKey: effectiveKey, seed: numericSeed, result };
  if (!validateFirstSeedBaseline(effective, baseline, { seed: numericSeed })) throw new Error('Invalid published first-seed baseline.');
  let response = null;
  if (['accepted', 'aligned'].includes(calibration.status) && calibration.validation?.passed) {
    const limits = firstSeedResponseSpan(source, team), center = calibration.pointOffset;
    const low = Math.max(-MAX_OFFSET, center - limits.span), high = Math.min(MAX_OFFSET, center + limits.span);
    const candidates = firstSeedCandidates(source, team);
    const points = new Map(calibration.training.points.filter(point => point.pointOffset >= low && point.pointOffset <= high)
      .map(point => [point.pointOffset, { ...point, samples: TRAINING_SAMPLES }]));
    for (const pointOffset of [low, high]) if (!points.has(pointOffset)) {
      const probability = createFirstSeedCounter(candidates.at(pointOffset).data,
        { seed: numericSeed, focusTeam: team }).run(TRAINING_SAMPLES);
      points.set(pointOffset, { pointOffset, probability, samples: TRAINING_SAMPLES });
      onProgress({ stage: 'response', pointOffset, probability, samples: TRAINING_SAMPLES });
    }
    const ordered = [...points.values()].sort((a, b) => a.pointOffset - b.pointOffset);
    if (limits.span > 0 && ordered.length > 1 && ordered.every((point, index) => Number.isFinite(point.probability)
      && (!index || point.probability >= ordered[index - 1].probability))) {
      response = { version: FIRST_SEED_PROFILE_VERSION, sourceKey: calibration.sourceKey, focusTeam: team, seed: numericSeed,
        anchorKey: calibration.key, points: ordered, maxOffsetSpan: limits.span,
        interpolationTolerance: limits.interpolationTolerance,
        validation: { method: 'Independent anchor validation; bounded interpolation curvature',
          anchor: calibration.validation, samplingUncertaintySeparate: true } };
    }
  }
  return { teamId: team, calibration, response, baseline, titleCalibration: effective.model.titleCalibration };
}
