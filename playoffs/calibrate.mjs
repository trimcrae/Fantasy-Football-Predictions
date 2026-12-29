#!/usr/bin/env node
/**
 * Fit unpriced regular-season games and postseason strength to NFL futures.
 *
 * Uses RAW season simulations, never the display's futures probability anchors.
 * Quoted games and final results are immutable. The inverse problem is not
 * identifiable from these markets, so offsets have a zero mean, a hard bound,
 * and a ridge penalty around the original Inpredictable ratings.
 *
 * SPSA uses two common-random-number model evaluations per update, independent
 * of parameter count. Method: Spall (1998), Johns Hopkins APL:
 * https://www.jhuapl.edu/spsa/PDF-SPSA/Spall_Implementation_of_the_Simultaneous.PDF
 * https://www.jhuapl.edu/SPSA/PDF-SPSA/Spall_An_Overview.PDF
 */
import { applyGameBooks } from './game-books.mjs?v=20261224-books';
import { marketQuotes } from './seed-consensus.mjs?v=20261219-exchanges';
import { createSimulator, normalCDF, randomAt } from './engine.mjs?v=20261229-bracket';

export const CALIBRATION_DEFAULTS = Object.freeze({
  steps: 60, samples: 4000, validationSamples: 30000,
  seed: 20261205, validationSeed: 0x51f15e5d, perturbationSeed: 0x7c829a31,
  maxOffset: 5, regularization: 0.00015,
  initialGain: 500, perturbation: 0.7, maxStep: 0.4,
  alpha: 0.602, gamma: 0.101,
  minRelativeImprovement: 0.03, minAbsoluteImprovement: 0.00001,
  maxQuoteAgeSeconds: 900,
});
const SOURCE_NAME = 'NFL futures rating calibration';
const SOURCE_URL = 'https://external-api.kalshi.com/trade-api/v2/markets';
const METHOD_URL = 'https://www.jhuapl.edu/spsa/PDF-SPSA/Spall_Implementation_of_the_Simultaneous.PDF';
const INFERRED_SOURCES = new Set(['rating', 'market-calibrated-rating']);
const METRICS = new Set(['playoff', 'division', 'bye', 'conference', 'champion',
  ...Array.from({ length: 7 }, (_, index) => `seed${index + 1}`),
  ...Array.from({ length: 7 }, (_, index) => `seedLe${index + 1}`)]);
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const finite = value => typeof value === 'number' && Number.isFinite(value);

/** Euclidean projection onto a centered, bounded offset vector. */
export function projectOffsets(values, bound = CALIBRATION_DEFAULTS.maxOffset) {
  if (!Array.isArray(values) || !values.length || !values.every(finite) || !finite(bound) || bound <= 0) {
    throw new Error('Rating offsets need finite values and a positive bound.');
  }
  let low = Math.min(...values) - bound, high = Math.max(...values) + bound;
  for (let iteration = 0; iteration < 80; iteration++) {
    const shift = (low + high) / 2;
    const sum = values.reduce((total, value) => total + clamp(value - shift, -bound, bound), 0);
    if (sum > 0) low = shift;
    else high = shift;
  }
  const shift = (low + high) / 2;
  return values.map(value => clamp(value - shift, -bound, bound));
}

/** Direct current/pregame prices remain fixed, even if a source label is wrong. */
export function isInferredGame(game) {
  if (game.status === 'final' || !INFERRED_SOURCES.has(game.probabilitySource)) return false;
  if (['homeMoneyline', 'awayMoneyline', 'postedHomeMargin'].some(field => finite(game[field]))) return false;
  if (['kalshi', 'espn'].includes(game.live?.source) && game.live?.available) return false;
  if (game.live?.pregame?.probabilitySource && !INFERRED_SOURCES.has(game.live.pregame.probabilitySource)) return false;
  return true;
}

/** Recover immutable original inputs, avoiding cumulative adjustments on reruns. */
export function baseSnapshot(data) {
  if (!data || !Array.isArray(data.teams) || data.teams.length < 2 || !Array.isArray(data.games)) {
    throw new Error('Calibration needs a valid team list and schedule.');
  }
  const base = structuredClone(data);
  const ratings = new Map();
  base.teams.forEach(team => {
    const rating = team.baseRating ?? team.rating;
    if (!team.id || ratings.has(team.id) || !finite(rating)) throw new Error('Each calibration team needs a unique ID and finite base rating.');
    team.baseRating = rating;
    team.rating = rating;
    ratings.set(team.id, rating);
  });
  const sigma = base.model?.spreadSigma;
  if (!finite(sigma) || sigma <= 0) throw new Error('Calibration needs a positive spread standard deviation.');
  const homeField = base.model?.homeFieldPoints ?? 1.5;
  if (!finite(homeField)) throw new Error('Calibration needs finite home-field points.');
  for (const game of base.games) {
    if (!ratings.has(game.home) || !ratings.has(game.away)) throw new Error('Calibration game refers to an unknown team.');
    if (!isInferredGame(game)) continue;
    const margin = game.baseMargin ?? game.homeMargin ?? (ratings.get(game.home) - ratings.get(game.away) + (game.neutral ? 0 : homeField));
    const probability = game.baseHomeWinProbability ?? game.homeWinProbability ?? normalCDF(margin / sigma);
    if (!finite(margin) || !finite(probability) || probability < 0 || probability > 1) throw new Error('An inferred game has invalid original inputs.');
    game.baseMargin = margin;
    game.baseHomeWinProbability = probability;
    game.baseProbabilitySource ??= 'rating';
    game.baseProbabilityDetail ??= game.probabilityDetail ?? 'Original market-based team rating';
    game.baseProbabilityAsOf ??= game.probabilityAsOf ?? null;
    game.homeMargin = margin;
    game.homeWinProbability = probability;
    game.probabilitySource = game.baseProbabilitySource;
    game.probabilityDetail = game.baseProbabilityDetail;
    game.probabilityAsOf = game.baseProbabilityAsOf;
  }
  base.model = { ...base.model };
  delete base.model.futuresCalibration;
  delete base.model.ratingAdjustmentSource;
  base.sources = (base.sources || []).filter(source => source.name !== SOURCE_NAME && source.name !== 'Kalshi futures rating calibration');
  return base;
}

/** Apply one offset vector while preserving every quoted/final game object. */
export function applyRatingOffsets(base, offsets, { asOf = null, mark = true } = {}) {
  if (!Array.isArray(offsets) || offsets.length !== base.teams.length || !offsets.every(finite)) {
    throw new Error('The offset vector does not match the team list.');
  }
  const changes = new Map(base.teams.map((team, index) => [team.id, offsets[index]]));
  const any = offsets.some(value => Math.abs(value) > 1e-12);
  return { ...base,
    teams: base.teams.map((team, index) => ({ ...team, rating: team.baseRating + offsets[index] })),
    games: base.games.map(game => {
      if (!isInferredGame(game)) return game;
      const margin = game.baseMargin + changes.get(game.home) - changes.get(game.away);
      const difference = changes.get(game.home) - changes.get(game.away);
      return { ...game, homeMargin: margin,
        homeWinProbability: Math.abs(difference) < 1e-14 ? game.baseHomeWinProbability : normalCDF(margin / base.model.spreadSigma),
        probabilitySource: mark && any ? 'market-calibrated-rating' : game.baseProbabilitySource,
        probabilityDetail: mark && any
          ? 'Original market-based rating + bounded team offsets fitted to NFL futures; no direct game quote available'
          : game.baseProbabilityDetail,
        probabilityAsOf: mark && any ? asOf : game.baseProbabilityAsOf,
      };
    }),
  };
}

/** Collect usable source observations; duplicate/invalid/stale rows are visible. */
export function calibrationTargets(data, { now = new Date(), maxQuoteAgeSeconds = 900 } = {}) {
  const warnings = [], targets = [], seen = new Set();
  const futures = data.futures;
  if (!futures || futures.schemaVersion !== 1 || futures.season !== data.season || !Array.isArray(futures.quotes)) {
    return { targets, warnings: ['No matching normalized NFL futures collection is available.'] };
  }
  if (futures.stale || futures.status === 'stale' || futures.source?.status === 'stale') {
    return { targets, warnings: ['The retained futures collection is explicitly stale; original ratings are retained.'] };
  }
  const teams = new Set(data.teams.map(team => team.id));
  const nowMs = new Date(now).getTime();
  if (!finite(nowMs)) throw new Error('Calibration requires a valid reference time.');
  const capture = Date.parse(futures.source?.fetchedAt || futures.capturedAt);
  if (!finite(capture) || capture > nowMs + 60000) return { targets, warnings: ['Futures source retrieval time is missing or in the future.'] };
  for (const quote of marketQuotes(futures)) {
    const key = `${quote?.teamId}:${quote?.metric}`;
    const asOf = Date.parse(quote?.quoteAsOf);
    const bid = quote?.yesBid, ask = quote?.yesAsk;
    const invalid = !teams.has(quote?.teamId) || !METRICS.has(quote?.metric) || quote.status !== 'active'
      || !finite(bid) || !finite(ask) || bid < 0 || ask > 1 || bid > ask || (bid === 0 && ask === 1)
      || !finite(quote.probability) || Math.abs(quote.probability - (bid + ask) / 2) > 1e-8;
    if (invalid || !finite(asOf) || (!quote.marketSources && asOf > capture) || asOf > nowMs + 60000 || (nowMs - asOf) / 1000 > maxQuoteAgeSeconds || seen.has(key)) {
      warnings.push(`Ignored invalid, duplicate, or stale futures constraint ${key}.`);
      continue;
    }
    seen.add(key);
    const family = quote.metric.startsWith('seed') || quote.metric === 'bye' ? 'seeding' : quote.metric;
    const spread = ask - bid;
    targets.push({ teamId: quote.teamId, metric: quote.metric, family, bid, ask,
      weight: 1 / (1 + (spread / 0.04) ** 2), quoteAsOf: quote.quoteAsOf,
      ticker: quote.ticker || null, marketUrl: quote.marketSources ? null : quote.marketUrl || SOURCE_URL });
  }
  return { targets, warnings };
}

export function metricProbability(team, metric) {
  if (metric.startsWith('seedLe')) {
    const seed = Number(metric.slice(6));
    return team.seeds.slice(0, seed).reduce((sum, value) => sum + value, 0);
  }
  if (metric.startsWith('seed')) return team.seeds[Number(metric.slice(4)) - 1];
  return team[metric];
}

/** Equal family/club influence; six exact seeds cannot outweigh one playoff bet. */
export function calibrationLoss(result, targets, offsets, regularization = CALIBRATION_DEFAULTS.regularization) {
  const teams = new Map(result.teams.map(team => [team.id, team]));
  const groups = new Map();
  for (const target of targets) {
    const team = teams.get(target.teamId);
    const probability = team && metricProbability(team, target.metric);
    if (!finite(probability) || probability < 0 || probability > 1 + 1e-10) throw new Error('The raw simulator returned an invalid futures probability.');
    const distance = probability < target.bid ? target.bid - probability : probability > target.ask ? probability - target.ask : 0;
    const key = `${target.family}:${target.teamId}`;
    if (!groups.has(key)) groups.set(key, { family: target.family, loss: 0, count: 0 });
    const group = groups.get(key);
    group.loss += target.weight * distance ** 2;
    group.count++;
  }
  const families = new Map();
  for (const group of groups.values()) {
    if (!families.has(group.family)) families.set(group.family, []);
    families.get(group.family).push(group.loss / group.count);
  }
  const byFamily = Object.fromEntries([...families].map(([family, values]) =>
    [family, values.reduce((sum, value) => sum + value, 0) / values.length]));
  const market = families.size ? Object.values(byFamily).reduce((sum, value) => sum + value, 0) / families.size : 0;
  const ridge = regularization * offsets.reduce((sum, value) => sum + value ** 2, 0) / offsets.length;
  return { total: market + ridge, market, regularization: ridge, byFamily };
}

function optionsWithDefaults(options) {
  const settings = { ...CALIBRATION_DEFAULTS, ...options };
  for (const field of ['steps', 'samples', 'validationSamples']) {
    if (!Number.isInteger(settings[field]) || settings[field] < 1) throw new Error(`${field} must be a positive integer.`);
  }
  for (const field of ['maxOffset', 'initialGain', 'perturbation', 'maxStep', 'alpha', 'gamma', 'maxQuoteAgeSeconds']) {
    if (!finite(settings[field]) || settings[field] <= 0) throw new Error(`${field} must be positive and finite.`);
  }
  for (const field of ['regularization', 'minRelativeImprovement', 'minAbsoluteImprovement']) {
    if (!finite(settings[field]) || settings[field] < 0) throw new Error(`${field} must be nonnegative and finite.`);
  }
  for (const field of ['seed', 'validationSeed', 'perturbationSeed']) settings[field] = Number(settings[field]) >>> 0;
  if (settings.seed === settings.validationSeed) throw new Error('Validation must use a seed independent of optimization.');
  return settings;
}

function materiallyBetter(before, after, settings) {
  const reduction = before.total - after.total;
  return reduction > settings.minAbsoluteImprovement
    && reduction > before.total * settings.minRelativeImprovement
    && after.market < before.market;
}

/** Synchronous offline fit; onProgress runs between small model evaluations. */
export function calibrateSnapshot(data, options = {}) {
  const settings = optionsWithDefaults(options);
  const base = baseSnapshot(applyGameBooks(data, null, Date.parse(data.generatedAt)));
  const { targets, warnings } = calibrationTargets(base, settings);
  const zero = base.teams.map(() => 0);
  const inferredGames = base.games.filter(isInferredGame).length;
  const asOf = targets.length ? targets.map(target => target.quoteAsOf).sort()[0] : null;
  const diagnostics = {
    schemaVersion: 1, status: 'unavailable', method: 'SPSA with common random numbers and independent-seed validation',
    methodReference: METHOD_URL, quoteCount: targets.length,
    marketFamilies: [...new Set(targets.map(target => target.family))].sort(),
    optimizationSteps: 0, samples: { optimization: settings.samples, validation: settings.validationSamples },
    modelEvaluations: 0, totalSimulatedSeasons: 0,
    seeds: { optimization: settings.seed, validation: settings.validationSeed, perturbations: settings.perturbationSeed },
    maxOffsetPoints: settings.maxOffset, regularization: settings.regularization,
    optimizer: { initialGain: settings.initialGain, perturbation: settings.perturbation, maxStep: settings.maxStep,
      alpha: settings.alpha, gamma: settings.gamma },
    acceptanceThresholds: { relativeLossImprovement: settings.minRelativeImprovement,
      absoluteLossImprovement: settings.minAbsoluteImprovement },
    lossConvention: 'Squared distance outside the bid/ask range; wide-book downweight; averaged by team and family; ridge on mean squared rating offsets',
    inferredGames, lockedGames: base.games.length - inferredGames,
    finalGames: base.games.filter(game => game.status === 'final').length,
    lockedQuotedGames: base.games.filter(game => game.status !== 'final' && !isInferredGame(game)).length,
    quoteAsOf: asOf, offsets: Object.fromEntries(base.teams.map(team => [team.id, 0])), warnings,
    lossBefore: null, lossAfter: null,
  };
  function finish(offsets) {
    const output = applyRatingOffsets(base, offsets, { asOf, mark: diagnostics.status === 'accepted' });
    output.model = { ...base.model, futuresCalibration: diagnostics,
      remainingSourceCounts: output.games.filter(game => game.status !== 'final').reduce((counts, game) => {
        counts[game.probabilitySource] = (counts[game.probabilitySource] || 0) + 1;
        return counts;
      }, {}) };
    if (diagnostics.status === 'accepted') output.model.ratingAdjustmentSource = base.futures?.seedMarkets ? 'market-futures' : 'kalshi-futures';
    output.sources = [...base.sources, { name: SOURCE_NAME, url: SOURCE_URL,
      fetchedAt: base.futures?.source?.fetchedAt || base.futures?.capturedAt || null,
      asOf, status: diagnostics.status, quotesUsed: targets.length,
      detail: diagnostics.status === 'accepted'
        ? 'Bounded, centered offsets fitted to futures; direct game odds fixed; independent simulation seed improved regularized loss.'
        : 'Original ratings retained; no accepted independent-seed calibration improvement.' }];
    return output;
  }
  if (!targets.length) return finish(zero);
  const evaluate = (offsets, seed, count) => {
    const snapshot = applyRatingOffsets(base, offsets, { mark: false });
    const result = createSimulator(snapshot, { seed, picks: {}, trackImpacts: false }).run(count);
    diagnostics.modelEvaluations++;
    diagnostics.totalSimulatedSeasons += count;
    return calibrationLoss(result, targets, offsets, settings.regularization);
  };
  const before = evaluate(zero, settings.seed, settings.samples);
  diagnostics.trainingLossBefore = before;
  let bestLoss = before, bestOffsets = zero.slice(), current = zero.slice();
  const tail = zero.slice();
  let tailCount = 0;
  const stability = Math.max(1, settings.steps * 0.1);
  for (let step = 0; step < settings.steps; step++) {
    const c = settings.perturbation / (step + 1) ** settings.gamma;
    const delta = current.map((_, index) => randomAt(settings.perturbationSeed, step, index) < 0.5 ? -1 : 1);
    const plus = projectOffsets(current.map((value, index) => value + c * delta[index]), settings.maxOffset);
    const minus = projectOffsets(current.map((value, index) => value - c * delta[index]), settings.maxOffset);
    const positive = evaluate(plus, settings.seed, settings.samples);
    const negative = evaluate(minus, settings.seed, settings.samples);
    for (const [point, loss] of [[plus, positive], [minus, negative]]) {
      if (loss.total < bestLoss.total) { bestLoss = loss; bestOffsets = point.slice(); }
    }
    // The known ridge gradient is exact; only the simulator needs SPSA.
    const slope = (positive.market - negative.market) / (2 * c);
    const gain = settings.initialGain * ((stability + 1) / (stability + step + 1)) ** settings.alpha;
    current = projectOffsets(current.map((value, index) => value - clamp(gain
      * (slope * delta[index] + 2 * settings.regularization * value / current.length),
    -settings.maxStep, settings.maxStep)), settings.maxOffset);
    if (step >= Math.floor(settings.steps * 2 / 3)) {
      current.forEach((value, index) => { tail[index] += value; });
      tailCount++;
    }
    diagnostics.optimizationSteps = step + 1;
    settings.onProgress?.({ step: step + 1, steps: settings.steps, bestLoss: bestLoss.total, baselineLoss: before.total });
  }
  for (const point of [current, tail.map(value => value / tailCount)]) {
    const loss = evaluate(point, settings.seed, settings.samples);
    if (loss.total < bestLoss.total) { bestLoss = loss; bestOffsets = point.slice(); }
  }
  diagnostics.trainingLossAfter = bestLoss;
  const independentBefore = evaluate(zero, settings.validationSeed, settings.validationSamples);
  const independentAfter = evaluate(bestOffsets, settings.validationSeed, settings.validationSamples);
  diagnostics.validationLossBefore = independentBefore;
  diagnostics.validationLossAfter = independentAfter;
  diagnostics.lossBefore = independentBefore.total;
  diagnostics.lossAfter = independentBefore.total;
  diagnostics.candidateLossAfter = independentAfter.total;
  const accepted = materiallyBetter(before, bestLoss, settings) && materiallyBetter(independentBefore, independentAfter, settings);
  diagnostics.status = accepted ? 'accepted' : 'rejected';
  if (accepted) {
    diagnostics.offsets = Object.fromEntries(base.teams.map((team, index) => [team.id, bestOffsets[index]]));
    diagnostics.lossAfter = independentAfter.total;
  } else {
    diagnostics.warnings.push('The bounded fit did not materially improve both regularized training and independent-seed loss; original ratings were retained.');
  }
  return finish(accepted ? bestOffsets : zero);
}

export async function atomicWriteSnapshot(path, snapshot) {
  const { open, rename, unlink } = await import('node:fs/promises');
  const { dirname, basename, join } = await import('node:path');
  const temp = join(dirname(path), `.${basename(path)}-calibrate-${process.pid}-${Date.now()}`);
  try {
    const handle = await open(temp, 'wx');
    try { await handle.writeFile(JSON.stringify(snapshot, null, 2) + '\n'); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export async function main(args = process.argv.slice(2)) {
  const { readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  let input = fileURLToPath(new URL('./data/latest.json', import.meta.url)), output = null;
  const options = {};
  const flags = { '--steps': 'steps', '--samples': 'samples', '--validation-samples': 'validationSamples',
    '--seed': 'seed', '--validation-seed': 'validationSeed', '--max-offset': 'maxOffset' };
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--output') output = args[++index];
    else if (argument === '--snapshot') input = args[++index];
    else if (flags[argument]) options[flags[argument]] = Number(args[++index]);
    else if (!argument.startsWith('-') && index === 0) input = argument;
    else throw new Error(`Unknown calibration argument: ${argument}`);
  }
  const snapshot = JSON.parse(await readFile(input, 'utf8'));
  const result = calibrateSnapshot(snapshot, { ...options, onProgress: progress => {
    if (progress.step % 10 === 0) process.stderr.write(`Calibration ${progress.step}/${progress.steps}: loss ${progress.bestLoss.toPrecision(4)} (base ${progress.baselineLoss.toPrecision(4)})\n`);
  } });
  await atomicWriteSnapshot(output || input, result);
  const fit = result.model.futuresCalibration;
  process.stdout.write(`Futures calibration ${fit.status}: ${fit.quoteCount} quotes, ${fit.inferredGames} inferred games, ${fit.lockedQuotedGames} quoted games fixed.\n`);
  return result;
}

if (typeof process !== 'undefined' && process.argv[1]) {
  const { pathToFileURL } = await import('node:url');
  if (pathToFileURL(process.argv[1]).href === import.meta.url) {
    main().catch(error => { console.error(`Calibration failed; the snapshot was preserved: ${error.message}`); process.exitCode = 1; });
  }
}
