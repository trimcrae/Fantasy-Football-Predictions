/** Monte Carlo precision helpers shared by the worker and presentation layer.
 * These are nominal Wilson score intervals for sampling uncertainty under the
 * fixed model, not uncertainty in ratings or a formal anytime confidence bound.
 */
export const Z95 = 1.959963984540054;
const Z975 = 2.241402727604947;
const POLICIES = Object.freeze({
  auto: Object.freeze({ initial: 20000, targetRadius: 0.002, max: 500000,
    minRareEvents: 100, boundaryTarget: 0.0001, rareThreshold: 0.01, increment: 100000 }),
  high: Object.freeze({ initial: 20000, targetRadius: 0.001, max: 1000000,
    minRareEvents: 400, boundaryTarget: 0.00002, rareThreshold: 0.01, increment: 200000 }),
});

export function samplingPolicy(mode = 'auto') {
  const name = Object.hasOwn(POLICIES, mode) ? mode : 'auto';
  return { mode: name, ...POLICIES[name] };
}

export function precisionInterval(successes, samples, { z = Z95 } = {}) {
  if (!Number.isSafeInteger(samples) || samples < 0 || !Number.isSafeInteger(successes)
    || successes < 0 || successes > samples || !Number.isFinite(z) || z <= 0) {
    throw new RangeError('An interval needs integer counts with 0 ≤ successes ≤ samples.');
  }
  if (!samples) return { estimate: null, low: 0, high: 1, halfWidth: 0.5, radius: 1, samples, successes };
  const estimate = successes / samples;
  const zz = z * z;
  const denominator = 1 + zz / samples;
  const center = (estimate + zz / (2 * samples)) / denominator;
  const half = z * Math.sqrt(estimate * (1 - estimate) / samples + zz / (4 * samples * samples)) / denominator;
  const low = successes === 0 ? 0 : Math.max(0, center - half);
  const high = successes === samples ? 1 : Math.min(1, center + half);
  return { estimate, low, high, halfWidth: (high - low) / 2,
    radius: Math.max(estimate - low, high - estimate), samples, successes };
}

export function probabilityInterval(probability, samples = 0, options = {}) {
  if (!Number.isFinite(probability) || probability < 0 || probability > 1
    || !Number.isSafeInteger(samples) || samples < 0) return null;
  return precisionInterval(Math.round(probability * samples), samples, options);
}

function requiredForRadius(p, target) {
  // Search at the current estimated probability. Rounding to integer counts
  // makes this conservative by at most a handful of samples.
  let low = 1;
  let high = Math.max(1, Math.ceil(Z95 * Z95 / (4 * target * target) + Z95 * Z95 / target));
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const interval = precisionInterval(Math.round(p * middle), middle);
    if (interval.radius <= target) high = middle;
    else low = middle + 1;
  }
  return low;
}

/**
 * Decide the next cumulative sample target for one selected team/objective.
 * A minimum beyond the automatic cap is an explicit request to keep sampling.
 */
export function samplingPlan(result, { team, metric = 'playoff', mode = 'auto', minimum = 0 } = {}) {
  const policy = samplingPolicy(mode);
  const requestedMinimum = Number.isSafeInteger(minimum) && minimum > 0 ? minimum : 0;
  const max = Math.max(policy.max, requestedMinimum);
  const row = result?.teams?.find(candidate => candidate.id === team);
  const samples = Number.isSafeInteger(result?.iterations) && result.iterations >= 0 ? result.iterations : 0;
  const interval = row && samples ? probabilityInterval(row[metric], samples) : null;
  if (!interval) {
    return { done: false, reason: 'initial', required: Math.max(policy.initial, requestedMinimum),
      target: Math.min(max, Math.max(policy.initial, requestedMinimum)), max, interval: null,
      rare: false, precisionMet: false, policy };
  }
  const p = interval.estimate;
  const minorityEvents = Math.min(interval.successes, samples - interval.successes);
  const minorityRate = Math.min(p, 1 - p);
  const boundary = minorityEvents === 0;
  const rare = minorityRate < policy.rareThreshold;
  const absoluteRequired = requiredForRadius(p, policy.targetRadius);
  const rareRequired = boundary
    ? Math.ceil(Z95 * Z95 * (1 - policy.boundaryTarget) / policy.boundaryTarget)
    : rare ? Math.ceil(policy.minRareEvents / minorityRate) : 0;
  const required = Math.max(policy.initial, requestedMinimum, absoluteRequired, rareRequired);
  const target = Math.min(max, required);
  const absoluteMet = interval.radius <= policy.targetRadius;
  const rareMet = boundary ? interval.radius <= policy.boundaryTarget
    : !rare || minorityEvents >= policy.minRareEvents;
  const precisionMet = absoluteMet && rareMet;
  const floorMet = samples >= Math.max(policy.initial, requestedMinimum);
  const done = (floorMet && precisionMet) || samples >= max;
  let reason = 'complete';
  if (done && !precisionMet) reason = 'limit';
  else if (!floorMet) reason = samples < policy.initial ? 'initial' : 'requested';
  else if (boundary && !rareMet) reason = 'boundary';
  else if (rare && !rareMet) reason = 'rare-events';
  else if (!absoluteMet) reason = 'precision';
  return { done, reason, required, target: done ? samples : Math.max(samples + 1, target),
    max, interval, rare, boundary, minorityEvents, precisionMet, policy };
}

/** Conservative joint difference interval; no independence of paired draws is assumed. */
export function differenceInterval(first, firstSamples, second, secondSamples) {
  const a = probabilityInterval(first, firstSamples, { z: Z975 });
  const b = probabilityInterval(second, secondSamples, { z: Z975 });
  if (!a || !b || !firstSamples || !secondSamples) return null;
  return {
    estimate: a.estimate - b.estimate, low: Math.max(-1, a.low - b.high),
    high: Math.min(1, a.high - b.low), firstSamples, secondSamples,
    matchedSamples: firstSamples === secondSamples,
  };
}

function digitsForTail(tailPercent) {
  return Math.min(7, Math.max(1, -Math.floor(Math.log10(Math.max(tailPercent, 1e-8))) + 1));
}

function trim(value) {
  return value.replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1');
}

/** Zero/all observations display interval bounds, never an asserted 0%/100%. */
export function formatProbability(p, samples, { suffix = true } = {}) {
  const interval = probabilityInterval(p, samples);
  if (!interval || !samples) return '—';
  let text;
  if (interval.successes === 0 || interval.successes === samples) {
    const tail = interval.successes === 0 ? interval.high * 100 : (1 - interval.low) * 100;
    const digits = digitsForTail(tail);
    const scale = 10 ** digits;
    if (interval.successes === 0) text = `<${trim((Math.ceil(interval.high * 100 * scale - 1e-8) / scale).toFixed(digits))}`;
    else text = `>${trim((Math.floor(interval.low * 100 * scale + 1e-8) / scale).toFixed(digits))}`;
  } else {
    const percent = interval.estimate * 100;
    const tail = Math.min(percent, 100 - percent);
    const radiusPercent = interval.radius * 100;
    const digits = Math.min(7, Math.max(1, -Math.floor(Math.log10(Math.max(radiusPercent, 1e-8))),
      tail < 1 ? digitsForTail(tail) : 1));
    text = trim(percent.toFixed(digits));
  }
  return `${text}${suffix ? '%' : ''}`;
}

/** Identify when direct forced branches are preferable to sparse outcome cohorts. */
export function rootingRefinementPlan(impact, { metric = 'playoff', mode = 'auto' } = {}) {
  const field = metric.charAt(0).toUpperCase() + metric.slice(1);
  const homeSamples = impact?.homeSamples || 0;
  const awaySamples = impact?.awaySamples || 0;
  const home = probabilityInterval(impact?.[`home${field}`], homeSamples);
  const away = probabilityInterval(impact?.[`away${field}`], awaySamples);
  const policy = samplingPolicy(mode);
  const missing = !home || !away || !homeSamples || !awaySamples;
  const sparse = homeSamples < policy.initial || awaySamples < policy.initial;
  const imprecise = !missing && (home.radius > policy.targetRadius || away.radius > policy.targetRadius);
  return { needsRefinement: missing || sparse || imprecise,
    reason: missing ? 'missing-outcome' : sparse ? 'sparse-outcome' : imprecise ? 'precision' : 'complete',
    iterationsPerBranch: policy.initial, home, away,
    difference: differenceInterval(impact?.[`home${field}`], homeSamples, impact?.[`away${field}`], awaySamples) };
}
