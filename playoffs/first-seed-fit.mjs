/** Shared by the publisher and the scenario worker. Only publication builds full baseline rows. */
import { gameRange } from './game-range.mjs?v=20261224-books';
import { quoteResidual } from './quote-range.mjs?v=20261224-range';
import { fitTitleSnapshot } from './title-fit.mjs?v=20261229-bracket';
import { firstSeedCurve, firstSeedDirection, createFirstSeedCounter, createSimulator, sampleFirstSeeds } from './engine.mjs?v=20261229-bracket';
import { snapshotKey } from './simulation-inputs.mjs?v=20261224-range';
import { clinchedOutcomes } from './clinch.mjs?v=20261229-bracket';
import { FIRST_SEED_SAMPLES as SAMPLES, FIRST_SEED_VALIDATION_SAMPLES as CHECK_SAMPLES,
  FIRST_SEED_CALIBRATION_VERSION, firstSeedMarkets, firstSeedUncertainty, matchupEvidence, needsJointFit, applySeedShifts, firstSeedGames, firstSeedCandidates, firstSeedValidation,
  firstSeedCalibrationKey, sourceFirstSeedSnapshot, validateFirstSeedBaseline } from './first-seed.mjs?v=20261224-books';

const DEFAULT_SEED = 20261205, VALIDATION_SEED = 0x51f15e5d;
const seedValue = seed => (Number(seed) || 0) >>> 0;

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

const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);

// Solve in market space (at most 32 rows), even early in the season with
// hundreds of open games. The positive diagonal keeps redundant prices stable.
function jointStep(quotes, sample, current, evidence) {
  // An in-range price contributes no pull, including when a second team
  // moves the shared schedule. Score the complete proposal against all books.
  const gap = q => quoteResidual(q, sample[q.teamId].probability);
  quotes = quotes.filter(q => Math.abs(gap(q)) > 1e-12);
  const rows = quotes.map(q => sample[q.teamId].gradient);
  const rhs = quotes.map((q, i) => -gap(q) + dot(rows[i], current));
  // Iteratively reweighted least squares for the same pseudo-Huber loss
  // used to score each trial. A narrow futures spread does not measure
  // how precisely we know a particular matchup's full-strength odds.
  const diagonal = quotes.map(q => {
    const width = firstSeedUncertainty(q);
    const residual = gap(q) / width;
    return evidence ? (width / evidence.scale) ** 2 * Math.hypot(1, residual) : width ** 2;
  });
  const system = rows.map((row, i) => rows.map((other, j) =>
    dot(row, other) + (i === j ? diagonal[i] : 0)));
  // Cholesky factorization and triangular solves for (J J' + D²) y = rhs.
  for (let i = 0; i < rows.length; i++) {
    for (let j = 0; j <= i; j++) {
      let entry = system[i][j];
      for (let k = 0; k < j; k++) entry -= system[i][k] * system[j][k];
      system[i][j] = i === j ? Math.sqrt(entry) : entry / system[j][j];
    }
    for (let j = 0; j < i; j++) rhs[i] -= system[i][j] * rhs[j];
    rhs[i] /= system[i][i];
  }
  for (let i = rows.length - 1; i >= 0; i--) {
    for (let j = i + 1; j < rows.length; j++) rhs[i] -= system[j][i] * rhs[j];
    rhs[i] /= system[i][i];
  }
  return current.map((_, j) => rows.reduce((sum, row, i) => sum + row[j] * rhs[i], 0));
}

// Shared regular season: weight discrepancies in half-spreads and penalize
// squared changes in game log odds. All candidates start from the same inputs.
function fitLeague(source, quotes, seed, onProgress, evidence) {
  const proofs = clinchedOutcomes(source, {});
  const markets = quotes.filter(q => !proofs[q.teamId]?.bye?.exact);
  const eligible = new Set(markets.flatMap(q => firstSeedGames(source, q.teamId)));
  const games = source.games.filter(g => eligible.has(g));
  const gameIds = games.map(g => g.id);
  const logit = p => Math.log(p / (1 - p));
  const limits = games.map(g => {
    const range = gameRange(g);
    if (!range) return null;
    const initial = logit(g.homeWinProbability);
    return { lower: logit(range.lower) - initial, upper: logit(range.upper) - initial };
  });
  const options = { seed, samples: SAMPLES, gameIds, pilot: Math.min(2048, Math.floor(65536 / (gameIds.length || 1))) };
  function evaluate(x) {
    const shifts = Object.fromEntries(gameIds.flatMap((id, j) => x[j] === 0 ? [] : [[id, x[j]]]));
    const candidate = applySeedShifts(source, shifts);
    const sample = sampleFirstSeeds(candidate.data, options);
    const error = markets.reduce((sum, q) => {
      const residual = quoteResidual(q, sample[q.teamId].probability) / firstSeedUncertainty(q);
      return sum + (evidence ? 2 * (Math.hypot(1, residual) - 1) : residual ** 2);
    }, 0);
    const movement = dot(x, x) / (evidence?.scale ?? 1) ** 2;
    return { x, shifts, sample, candidate, loss: error + movement };
  }
  const initial = evaluate(gameIds.map(() => 0));
  let best = initial;
  for (let round = 0; round < 5 && gameIds.length; round++) {
    const proposal = jointStep(markets, best.sample, best.x, evidence).map((v, j) =>
      limits[j] ? Math.max(limits[j].lower, Math.min(limits[j].upper, v)) : v);
    if (proposal.every((v, j) => Math.abs(best.x[j] - v) < 1e-6)) break;
    let next = evaluate(proposal);
    if (next.loss >= best.loss) next = evaluate(proposal.map((v, j) => (best.x[j] + v) / 2));
    if (next.loss >= best.loss) break;
    best = next;
  }
  onProgress({ stage: 'training', samples: SAMPLES, loss: best.loss });
  const check = { seed: (seed ^ DEFAULT_SEED ^ VALIDATION_SEED) >>> 0, samples: CHECK_SAMPLES };
  const before = sampleFirstSeeds(source, check);
  const after = best === initial ? before : sampleFirstSeeds(best.candidate.data, check);
  const byTeam = {};
  for (const quote of quotes) {
    const id = quote.teamId, target = quote.probability, probability = best.sample[id].probability;
    const exact = probability === Math.round(target * SAMPLES) / SAMPLES;
    const proof = proofs[id]?.bye;
    const rangeResidual = quoteResidual(quote, probability);
    const status = proof?.exact ? 'mathematical' : exact ? (best === initial ? 'aligned' : 'accepted')
      : Math.abs(rangeResidual) <= 1e-12 ? 'in-range'
      : firstSeedGames(source, id).length ? 'compromise' : 'no-eligible-games';
    byTeam[id] = { target, quote: { ...quote }, status,
      ...(proof?.exact ? { mathematicalProbability: proof.probability } : {}),
      training: { seed, samples: SAMPLES, sourceProbability: initial.sample[id].probability,
        probability, residual: probability - target, rangeResidual },
      validation: firstSeedValidation(probability, check.seed, before[id].probability, after[id].probability) };
  }
  onProgress({ stage: 'validation', samples: CHECK_SAMPLES });
  const { data, gameAdjustments } = best.candidate;
  const calibration = { version: FIRST_SEED_CALIBRATION_VERSION, status: 'joint', focusTeam: null,
    key: firstSeedCalibrationKey(source, { seed }), seed, sourceKey: snapshotKey(source), effectiveKey: snapshotKey(data),
    byTeam, matchupEvidence: evidence, shifts: best.shifts, loss: best.loss, originalLoss: initial.loss,
    gameAdjustments, changedGameIds: gameAdjustments.map(row => row.gameId) };
  return { ...data, model: { ...source.model, firstSeedCalibration: calibration } };
}

/** A thin market must not switch off the rating prior. Exact inversion is
 * only appropriate for one price without independent matchup evidence. */
export function fitFirstSeedSnapshot(data, { seed = DEFAULT_SEED, onProgress = () => {}, onResponse } = {}) {
  const source = sourceFirstSeedSnapshot(data), numericSeed = seedValue(seed);
  const markets = firstSeedMarkets(source);
  const evidence = markets.length ? matchupEvidence(source) : null;
  if (needsJointFit(source, markets, evidence)) return fitLeague(source, markets, numericSeed, onProgress, evidence);
  const quote = markets[0], team = quote?.teamId ?? null, sourceKey = snapshotKey(source);
  const diagnostic = { version: FIRST_SEED_CALIBRATION_VERSION,
    key: firstSeedCalibrationKey(source, { team, seed: numericSeed }), sourceKey, focusTeam: team, seed: numericSeed,
    target: quote?.probability ?? null, quote: quote ? { ...quote } : null, logOddsShift: 0, status: 'no-quote',
    training: null, validation: null, changedGameIds: [], gameAdjustments: [] };
  const finish = (status, candidate = { data: source, gameAdjustments: [] }) => {
    diagnostic.status = status;
    diagnostic.gameAdjustments = candidate.gameAdjustments;
    diagnostic.changedGameIds = candidate.gameAdjustments.map(entry => entry.gameId);
    return { ...candidate.data, model: { ...source.model, firstSeedCalibration: diagnostic } };
  };
  if (!quote) return finish('no-quote');
  const certainty = clinchedOutcomes(source, {})[team]?.bye;
  if (certainty?.exact) { diagnostic.mathematicalProbability = certainty.probability; return finish('mathematical'); }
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
export function buildFirstSeedProfile(data, { seed = DEFAULT_SEED, baselineResult, onProgress = () => {} } = {}) {
  const source = sourceFirstSeedSnapshot(data), numericSeed = seedValue(seed);
  let response = null;
  const regular = fitFirstSeedSnapshot(source, { seed: numericSeed, onProgress, onResponse: value => { response = value; } });
  const effective = fitTitleSnapshot(regular, { seed: numericSeed });
  const calibration = effective.model.firstSeedCalibration, effectiveKey = snapshotKey(effective);
  const supplied = validateFirstSeedBaseline(effective, baselineResult, { seed: numericSeed });
  const result = supplied?.result.iterations === SAMPLES ? supplied.result
    : createSimulator(effective, { seed: numericSeed, trackImpacts: false }).run(SAMPLES);
  const baseline = { sourceKey: effectiveKey, seed: numericSeed, result };
  if (!validateFirstSeedBaseline(effective, baseline, { seed: numericSeed })) throw new Error('Invalid published first-seed baseline.');
  return { calibration, response, baseline, titleCalibration: effective.model.titleCalibration };
}
