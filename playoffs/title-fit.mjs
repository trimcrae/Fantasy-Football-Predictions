/** Fit one set of postseason strengths before applying any regular-season picks. */
import { countAt, shiftForCount } from './market-thresholds.mjs?v=20261219-seed';
import { createTitleBrackets, titleThresholds } from './engine.mjs?v=20261229-bracket';
import { snapshotKey } from './simulation-inputs.mjs?v=20261224-range';
import { titleMarkets, titleCalibrationKey, withoutTitleCalibration, titleTolerance, TITLE_VERSION, TITLE_SAMPLES,
  titleBounds, titleFitStatus, titleResidual, TITLE_VALIDATION_SEED } from './title.mjs?v=20261224-range';

// Parallel updates use the same seeded playoff fields for every candidate.
// The view's selected team is deliberately absent from this calculation.
export function fitTitleSnapshot(data, { seed = 20261205 } = {}) {
  const source = withoutTitleCalibration(data), quotes = titleMarkets(source);
  if (!quotes.length) return source;
  seed >>>= 0;
  if (quotes.length === 1) return fitOnlyQuote(source, quotes[0], seed);
  const markets = quotes.map(q => ({ id: q.teamId, index: source.teams.findIndex(t => t.id === q.teamId),
    target: q.probability, quote: q, ...titleBounds(q) }));
  const training = createTitleBrackets(source, { seed, samples: TITLE_SAMPLES });
  const original = training.champions({});
  const { offsets, counts } = fitJointRatings(markets, training, original);
  const independent = (seed ^ TITLE_VALIDATION_SEED) >>> 0;
  const validation = createTitleBrackets(source, { seed: independent, samples: TITLE_SAMPLES });
  const checked = validation.champions(offsets), prior = validation.champions({});
  const teams = {};
  for (const { id, index, target, ceiling, goal, quote } of markets) {
    const probability = counts[index] / TITLE_SAMPLES, check = checked[index] / TITLE_SAMPLES;
    const tolerance = titleTolerance(target), pointOffset = offsets[id];
    const status = goal == null ? 'infeasible' : titleFitStatus(quote, probability, pointOffset);
    const residual = titleResidual(quote, check);
    teams[id] = { target, status, pointOffset,
      training: { samples: TITLE_SAMPLES, sourceProbability: original[index] / TITLE_SAMPLES,
        probability, residual: probability - target, ceiling, goal, attemptedOffset: pointOffset },
      validation: { samples: TITLE_SAMPLES, seed: independent, sourceProbability: prior[index] / TITLE_SAMPLES,
        probability: check, residual, tolerance, passed: Math.abs(residual) <= tolerance } };
  }
  const status = Object.values(offsets).some(Boolean) ? 'accepted' : 'aligned';
  const titleCalibration = { version: TITLE_VERSION, sourceKey: snapshotKey(source),
    key: titleCalibrationKey(source), seed, status, offsets, teams };
  return { ...source, model: { ...source.model, titleCalibration } };
}

// Prefer the closest point in each wide book. If no set of targets fits
// one championship, project from the conflicting edges rather than from
// the midpoints. Leave room for teams with no tradable contract.
function jointGoals(markets, training, original) {
  for (const m of markets) {
    m.ceiling = training.qualified[m.index] / TITLE_SAMPLES;
    if (Math.round(m.lower * TITLE_SAMPLES) > training.qualified[m.index]) continue;
    m.upper = Math.min(m.upper, m.ceiling);
    m.goal = Math.max(m.lower, Math.min(m.upper, original[m.index] / TITLE_SAMPLES));
  }
  const active = markets.filter(m => m.goal != null);
  const total = field => active.reduce((sum, m) => sum + m[field], 0);
  const unpriced = training.qualified.some((n, i) => n && !active.some(m => m.index === i));
  if (total('goal') < 1 - 1e-12 && unpriced) return active;
  const available = active.reduce((sum, m) => sum + original[m.index], 0) / TITLE_SAMPLES;
  if (total('lower') <= available && available <= total('upper')) return active;
  const edge = total('lower') > available ? 'lower' : 'upper';
  const shifted = (m, shift) => Math.max(0, Math.min(m.ceiling, m[edge] + shift));
  let lo = -1, hi = 1;
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    if (active.reduce((sum, m) => sum + shifted(m, mid), 0) < available) lo = mid;
    else hi = mid;
  }
  for (const m of active) m.goal = m.lower = m.upper = shifted(m, (lo + hi) / 2);
  return active;
}

function fitJointRatings(markets, training, original) {
  const active = jointGoals(markets, training, original);
  const rate = (m, counts) => counts[m.index] / TITLE_SAMPLES;
  const goal = (m, counts) => Math.max(m.lower, Math.min(m.upper, rate(m, counts)));
  const loss = counts => active.reduce((sum, m) => sum + (rate(m, counts) - goal(m, counts)) ** 2, 0);
  const offsets = Object.fromEntries(markets.map(m => [m.id, 0]));
  let best = { counts: original, offsets: { ...offsets }, error: loss(original) };
  // A half-count keeps the correction finite when a rare winner has no
  // observations. All offsets change together before any bracket is replayed.
  const correction = (target, observed) => Math.log((target + .5) / (observed + .5));
  let step = training.spreadSigma / 4;
  for (let i = 0; i < 16 && best.error > 1e-20; i++) {
    // A wide quote already in range needs no adjustment. Its probability
    // can still move naturally as other teams' playoff strengths change.
    const moving = active.filter(m => m.lower === m.upper || goal(m, best.counts) !== rate(m, best.counts));
    const total = moving.reduce((sum, m) => sum + goal(m, best.counts), 0);
    const other = correction(Math.max(0, TITLE_SAMPLES * (1 - total)),
      TITLE_SAMPLES - moving.reduce((sum, m) => sum + best.counts[m.index], 0));
    Object.assign(offsets, best.offsets);
    for (const m of moving) {
      const change = correction(goal(m, best.counts) * TITLE_SAMPLES, best.counts[m.index]);
      offsets[m.id] += step * (change - other);
    }
    const counts = training.champions(offsets), error = loss(counts);
    if (error < best.error) best = { counts, offsets: { ...offsets }, error };
    else step /= 2;
  }
  return best;
}

// A single contract can be inverted exactly. Its team is set by the quote.
function fitOnlyQuote(source, quote, seed) {
  const team = quote.teamId;
  const target = quote.probability, samples = TITLE_SAMPLES;
  const fit = { version: TITLE_VERSION, key: titleCalibrationKey(source), sourceKey: snapshotKey(source), focusTeam: team, seed,
    target, status: 'infeasible', pointOffset: 0 };
  const result = { ...source, model: { ...source.model, titleCalibration: fit } };
  const training = titleThresholds(source, { focusTeam: team, seed, samples }).sort();
  const sourceProbability = countAt(training, 0) / samples;
  // Each draw has one minimum rating shift for winning the whole bracket.
  // Select between adjacent thresholds so the normal simulator reproduces
  // the target count without editing any draws or reweighting outcomes.
  const { lower, upper } = titleBounds(quote);
  const count = lower === upper ? Math.round(samples * target)
    : Math.max(Math.ceil(lower * samples - 1e-9), Math.min(Math.floor(upper * samples + 1e-9), countAt(training, 0)));
  const offset = shiftForCount(training, count);
  const probability = offset === null ? sourceProbability : countAt(training, offset) / samples;
  fit.training = { samples, sourceProbability, probability, residual: probability - target, attemptedOffset: offset };
  if (offset === null) return result;
  const independent = (seed ^ TITLE_VALIDATION_SEED) >>> 0;
  const validation = titleThresholds(source, { focusTeam: team, seed: independent, samples }).sort();
  const check = countAt(validation, offset) / samples, tolerance = titleTolerance(target);
  const residual = titleResidual(quote, check);
  fit.validation = { samples, seed: independent, sourceProbability: countAt(validation, 0) / samples,
    probability: check, residual, tolerance, passed: Math.abs(residual) <= tolerance };
  fit.marketStatus = titleFitStatus(quote, probability, offset);
  fit.pointOffset = offset;
  fit.status = offset === 0 ? 'aligned' : 'accepted';
  return result;
}
