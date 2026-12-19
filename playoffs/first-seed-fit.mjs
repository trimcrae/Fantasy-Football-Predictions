/** Shared by the publisher and the scenario worker. Only publication builds full baseline rows. */
import { fitTitleSnapshot } from './title-fit.mjs?v=20261219-race';
import { firstSeedCurve, firstSeedDirection, createFirstSeedCounter, createSimulator } from './engine.mjs?v=20261219-race';
import { snapshotKey } from './simulation-inputs.mjs?v=20261219-race';
import { clinchedOutcomes } from './clinch.mjs?v=20261219-race';
import { FIRST_SEED_SAMPLES as SAMPLES, FIRST_SEED_VALIDATION_SAMPLES as CHECK_SAMPLES,
  FIRST_SEED_CALIBRATION_VERSION, firstSeedQuote, firstSeedGames, firstSeedCandidates, firstSeedValidation,
  firstSeedCalibrationKey, sourceFirstSeedSnapshot, validateFirstSeedBaseline } from './first-seed.mjs?v=20261219-race';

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
    const shift = training.shiftFor(k);
    shifts.push(shift);
    validationCounts.push(shift === null ? null : validation.countAt(shift));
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
  const gameIds = firstSeedGames(source, team).map(game => game.id);
  if (!gameIds.length) return finish('no-eligible-games');
  const direction = firstSeedDirection(source, { focusTeam: team, seed: numericSeed, gameIds });
  if (!Object.keys(direction).length) return finish('no-eligible-games');
  diagnostic.direction = direction;
  const candidates = firstSeedCandidates(source, team, direction);
  const target = quote.probability, count = Math.round(target * SAMPLES);
  const training = firstSeedCurve(source, { focusTeam: team, seed: numericSeed, samples: SAMPLES, direction });
  const shift = training.shiftFor(count);
  const sourceProbability = training.countAt(0) / SAMPLES;
  const probability = shift === null ? sourceProbability : training.countAt(shift) / SAMPLES;
  diagnostic.training = { seed: numericSeed, samples: SAMPLES, sourceProbability, probability,
    residual: probability - target, min: training.min / SAMPLES, max: training.max / SAMPLES };
  onProgress({ stage: 'training', samples: SAMPLES, logOddsShift: shift, probability, target });
  if (shift === null) return finish('infeasible');

  const candidate = candidates.at(shift);
  const validationSeed = (numericSeed ^ DEFAULT_SEED ^ VALIDATION_SEED) >>> 0;
  if (onResponse) {
    const validation = firstSeedCurve(source, { focusTeam: team, seed: validationSeed, samples: CHECK_SAMPLES, direction });
    diagnostic.validation = firstSeedValidation(target, validationSeed,
      validation.countAt(0) / CHECK_SAMPLES, validation.countAt(shift) / CHECK_SAMPLES);
    onResponse(publishedResponse(diagnostic.key, training, validation, count));
  } else {
    // A live refresh needs only the current price, not the whole response.
    const check = data => createFirstSeedCounter(data, { focusTeam: team, seed: validationSeed }).run(CHECK_SAMPLES);
    diagnostic.validation = firstSeedValidation(target, validationSeed, check(source), check(candidate.data));
  }
  onProgress({ stage: 'validation', ...diagnostic.validation, target });
  diagnostic.logOddsShift = shift;
  return finish(shift === 0 ? 'aligned' : 'accepted', candidate);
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
