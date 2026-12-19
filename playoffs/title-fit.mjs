/** Fit a single postseason strength before applying any regular-season picks. */
import { titleThresholds } from './engine.mjs?v=20261219-title';
import { snapshotKey } from './simulation-inputs.mjs?v=20261219-title';
import { titleQuote, withoutTitleCalibration, titleTolerance, TITLE_VERSION, TITLE_SAMPLES,
  TITLE_OFFSET_LIMIT, TITLE_VALIDATION_SEED } from './title.mjs?v=20261219-title';

function atOffset(thresholds, offset) {
  let titles = 0;
  for (const threshold of thresholds) if (threshold <= offset) titles++;
  return titles / thresholds.length;
}

export function fitTitleSnapshot(data, { team = 'BUF', seed = 20261205 } = {}) {
  const source = withoutTitleCalibration(data), quote = titleQuote(source, team);
  if (!quote) return source;
  seed = seed >>> 0;
  const target = quote.probability, samples = TITLE_SAMPLES;
  const fit = { version: TITLE_VERSION, sourceKey: snapshotKey(source), focusTeam: team, seed,
    target, status: 'bounded', pointOffset: 0 };
  const result = { ...source, model: { ...source.model, titleCalibration: fit } };
  const training = titleThresholds(source, { focusTeam: team, seed, samples }).sort();
  const sourceProbability = atOffset(training, 0);
  // Each draw has one minimum rating shift for winning the whole bracket.
  // Select between adjacent thresholds so the normal simulator reproduces
  // the target count without editing any draws or reweighting outcomes.
  const count = Math.round(samples * target);
  const low = Math.max(-TITLE_OFFSET_LIMIT, training[count - 1] ?? -Infinity);
  const high = Math.min(TITLE_OFFSET_LIMIT, training[count] ?? Infinity);
  const offset = low <= 0 && high > 0 ? 0 : low < high ? (low + high) / 2
    : low > 0 ? TITLE_OFFSET_LIMIT : -TITLE_OFFSET_LIMIT;
  const probability = atOffset(training, offset);
  fit.training = { samples, sourceProbability, probability, attemptedOffset: offset };
  if (Math.abs(probability - target) > 1 / samples) return result;
  const independent = (seed ^ TITLE_VALIDATION_SEED) >>> 0;
  const validation = titleThresholds(source, { focusTeam: team, seed: independent, samples });
  const check = atOffset(validation, offset), tolerance = titleTolerance(target);
  fit.validation = { samples, seed: independent, sourceProbability: atOffset(validation, 0),
    probability: check, tolerance, passed: Math.abs(check - target) <= tolerance };
  if (!fit.validation.passed) {
    fit.status = 'validation-failed';
    return result;
  }
  fit.pointOffset = offset;
  fit.status = offset === 0 ? 'aligned' : 'accepted';
  return result;
}
