/** Shared by the publisher and the scenario worker. Only publication builds full baseline rows. */
import { countAt, shiftForCount } from './market-thresholds.mjs?v=20261219-seed';
import { fitTitleSnapshot } from './title-fit.mjs?v=20261219-exchanges';
import { firstSeedThresholds, createSimulator } from './engine.mjs?v=20261219-seed';
import { snapshotKey } from './simulation-inputs.mjs?v=20261219-title';
import { clinchedOutcomes } from './clinch.mjs?v=20261219-title';
import { FIRST_SEED_SAMPLES as SAMPLES, FIRST_SEED_VALIDATION_SAMPLES as CHECK_SAMPLES,
  FIRST_SEED_CALIBRATION_VERSION, firstSeedQuote, firstSeedCandidates, firstSeedValidation,
  firstSeedCalibrationKey, sourceFirstSeedSnapshot, validateFirstSeedBaseline } from './first-seed.mjs?v=20261219-exchanges';

const DEFAULT_SEED = 20261205, VALIDATION_SEED = 0x51f15e5d;
const seedValue = seed => (Number(seed) || 0) >>> 0;
const now = () => globalThis.performance?.now?.() ?? Date.now();

/** Save one percentage point on either side for instant quote-only updates.
 * This is a cache window, never a limit on prices the worker can fit. */
function publishedResponse(key, training, validation, count) {
  const window = Math.round(SAMPLES / 100);
  const firstCount = Math.max(0, count - window), lastCount = Math.min(SAMPLES, count + window);
  const shifts = [], validationCounts = [];
  for (let k = firstCount; k <= lastCount; k++) {
    const shift = shiftForCount(training, k);
    shifts.push(shift);
    validationCounts.push(shift === null ? null : countAt(validation, shift));
  }
  return { anchorKey: key, firstCount, shifts, validationCounts };
}

export function fitFirstSeedSnapshot(data, { team = 'BUF', seed = DEFAULT_SEED,
  onProgress = () => {}, onResponse } = {}) {
  const started = now(), source = sourceFirstSeedSnapshot(data), numericSeed = seedValue(seed);
  if (!source.teams.some(candidate => candidate.id === team)) throw new Error(`Unknown first-seed team ${team}.`);
  const sourceKey = snapshotKey(source), quote = firstSeedQuote(source, team);
  const diagnostic = { version: FIRST_SEED_CALIBRATION_VERSION,
    key: firstSeedCalibrationKey(source, { team, seed: numericSeed }), sourceKey, focusTeam: team, seed: numericSeed,
    target: quote?.probability ?? null, quote: quote ? { ...quote } : null, logOddsShift: 0, status: 'no-quote',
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

  const gameIds = candidates.games.map(game => game.id);
  const thresholds = (seed, samples) => firstSeedThresholds(source, { focusTeam: team, seed, samples, gameIds }).sort();
  const target = quote.probability, count = Math.round(target * SAMPLES);
  const training = thresholds(numericSeed, SAMPLES);
  const shift = shiftForCount(training, count);
  const sourceProbability = countAt(training, 0) / SAMPLES;
  const probability = shift === null ? sourceProbability : countAt(training, shift) / SAMPLES;
  diagnostic.training = { seed: numericSeed, samples: SAMPLES, sourceProbability, probability,
    residual: probability - target, min: countAt(training, -Infinity) / SAMPLES,
    max: countAt(training, Number.MAX_VALUE) / SAMPLES };
  onProgress({ stage: 'training', samples: SAMPLES, logOddsShift: shift, probability, target });
  if (shift === null) return finish('infeasible');

  const validationSeed = (numericSeed ^ DEFAULT_SEED ^ VALIDATION_SEED) >>> 0;
  const validation = thresholds(validationSeed, CHECK_SAMPLES);
  diagnostic.validation = firstSeedValidation(target, validationSeed,
    countAt(validation, 0) / CHECK_SAMPLES, countAt(validation, shift) / CHECK_SAMPLES);
  onProgress({ stage: 'validation', ...diagnostic.validation, target });
  if (onResponse) onResponse(publishedResponse(diagnostic.key, training, validation, count));
  diagnostic.logOddsShift = shift;
  return finish(shift === 0 ? 'aligned' : 'accepted', candidates.at(shift));
}

/** Publish a ready baseline and nearby exact solutions for quote changes. */
export function buildFirstSeedProfile(data, { team = 'BUF', seed = DEFAULT_SEED, baselineResult, onProgress = () => {} } = {}) {
  const source = sourceFirstSeedSnapshot(data), numericSeed = seedValue(seed);
  let response = null;
  const regular = fitFirstSeedSnapshot(source, { team, seed: numericSeed, onProgress, onResponse: value => { response = value; } });
  const effective = fitTitleSnapshot(regular, { team, seed: numericSeed });
  const calibration = effective.model.firstSeedCalibration, effectiveKey = snapshotKey(effective);
  const supplied = validateFirstSeedBaseline(effective, baselineResult, { seed: numericSeed });
  const result = supplied?.result.iterations === SAMPLES ? supplied.result
    : createSimulator(effective, { seed: numericSeed, focusTeam: team, trackImpacts: false }).run(SAMPLES);
  const baseline = { sourceKey: effectiveKey, seed: numericSeed, result };
  if (!validateFirstSeedBaseline(effective, baseline, { seed: numericSeed })) throw new Error('Invalid published first-seed baseline.');
  return { teamId: team, calibration, response, baseline, titleCalibration: effective.model.titleCalibration };
}
