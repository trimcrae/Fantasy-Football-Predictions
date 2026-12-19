/** Fit a single postseason strength before applying any regular-season picks. */
import { countAt, shiftForCount } from './market-thresholds.mjs?v=20261219-seed';
import { titleThresholds } from './engine.mjs?v=20261219-seed';
import { snapshotKey } from './simulation-inputs.mjs?v=20261219-title';
import { titleQuote, withoutTitleCalibration, titleTolerance, TITLE_VERSION, TITLE_SAMPLES,
  TITLE_VALIDATION_SEED } from './title.mjs?v=20261219-exchanges';

export function fitTitleSnapshot(data, { team = 'BUF', seed = 20261205 } = {}) {
  const source = withoutTitleCalibration(data), quote = titleQuote(source, team);
  if (!quote) return source;
  seed = seed >>> 0;
  const target = quote.probability, samples = TITLE_SAMPLES;
  const fit = { version: TITLE_VERSION, sourceKey: snapshotKey(source), focusTeam: team, seed,
    target, status: 'infeasible', pointOffset: 0 };
  const result = { ...source, model: { ...source.model, titleCalibration: fit } };
  const training = titleThresholds(source, { focusTeam: team, seed, samples }).sort();
  const sourceProbability = countAt(training, 0) / samples;
  // Each draw has one minimum rating shift for winning the whole bracket.
  // Select between adjacent thresholds so the normal simulator reproduces
  // the target count without editing any draws or reweighting outcomes.
  const count = Math.round(samples * target);
  const offset = shiftForCount(training, count);
  const probability = offset === null ? sourceProbability : countAt(training, offset) / samples;
  fit.training = { samples, sourceProbability, probability, attemptedOffset: offset };
  if (offset === null) return result;
  const independent = (seed ^ TITLE_VALIDATION_SEED) >>> 0;
  const validation = titleThresholds(source, { focusTeam: team, seed: independent, samples }).sort();
  const check = countAt(validation, offset) / samples, tolerance = titleTolerance(target);
  fit.validation = { samples, seed: independent, sourceProbability: countAt(validation, 0) / samples,
    probability: check, tolerance, passed: Math.abs(check - target) <= tolerance };
  fit.pointOffset = offset;
  fit.status = offset === 0 ? 'aligned' : 'accepted';
  return result;
}
