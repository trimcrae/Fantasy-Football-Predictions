/**
 * Market priors for a small, coherent per-team outcome space.
 *
 * A cell is seed*3+stage: miss=seed0, then seeds1..7; stage0 means no
 * conference title, stage1 means a conference title only, stage2 a Super Bowl
 * title. Slots1/2 are impossible. Quotes describe the unpicked baseline.
 * Hypothetical scenarios retain the shared season distribution generated from
 * game odds, with futures-fitted ratings only where direct game quotes are absent.
 * Independent per-team terminal weights must not change other games implicitly
 * or break the requirement that each division has exactly one winner.
 */
import { firstSeedDiagnostic } from './first-seed.mjs?v=20261224-books';
import { titleMarketAnchor } from './title.mjs?v=20261224-range';
import { marketQuotes } from './seed-consensus.mjs?v=20261219-exchanges';
import { createSimulator } from './engine.mjs?v=20261229-bracket';
import { probabilityInterval, samplingPlan, samplingPolicy, Z95 } from './precision.mjs?v=20261205-scenario-audit';
import { clinchedOutcomes } from './clinch.mjs?v=20261229-bracket';

export const ANCHOR_VERSION = 2;
export const JOINT_SIZE = 24;
export const ANCHOR_METRICS = Object.freeze(['playoff', 'division', 'bye', 'conference', 'champion',
  ...Array.from({ length: 7 }, (_, i) => `seed${i + 1}`),
  ...Array.from({ length: 7 }, (_, i) => `seedLe${i + 1}`), 'out']);
// The No. 1 seed is a shared league outcome. Its market already informed the
// game inputs. Hosting depends on the finalists, outside the 24-cell space.
const FIRST_SEED_METRICS = Object.freeze(['bye', 'seed1', 'seedLe1']);
const MODEL_ONLY_METRICS = Object.freeze([...FIRST_SEED_METRICS, 'hostConference']);
const PROJECTED_METRICS = Object.freeze([...ANCHOR_METRICS, 'hostConference']);
const ROW_METRICS = Object.freeze(['playoff', 'division', 'bye', 'conference', 'champion', 'hostConference']);
const CELLS = Object.freeze([0, ...Array.from({ length: 21 }, (_, i) => i + 3)]);
const HALF = 0.5, EPSILON = 1e-14;
const finiteProbability = p => Number.isFinite(p) && p >= 0 && p <= 1;
const total = values => values.reduce((sum, value) => sum + value, 0);
const clamp = (value, low = 0, high = 1) => Math.max(low, Math.min(high, value));
const logit = value => Math.log(clamp(value, EPSILON, 1 - EPSILON) / (1 - clamp(value, EPSILON, 1 - EPSILON)));
const logistic = value => value >= 0 ? 1 / (1 + Math.exp(-value)) : Math.exp(value) / (1 + Math.exp(value));
const fitCache = new Map(), emptyCache = new WeakMap();
const referenceCache = new WeakMap();

export function jointMask(metric, divisionSlots = 4) {
  return Array.from({ length: JOINT_SIZE }, (_, cell) => {
    const seed = Math.floor(cell / 3), stage = cell % 3;
    if (!CELLS.includes(cell)) return 0;
    if (metric === 'playoff') return Number(seed > 0);
    if (metric === 'out') return Number(seed === 0);
    if (metric === 'division') return Number(seed > 0 && seed <= divisionSlots);
    if (metric === 'bye') return Number(seed === 1);
    if (metric === 'conference') return Number(seed > 0 && stage > 0);
    if (metric === 'champion') return Number(seed > 0 && stage === 2);
    const exact = /^seed([1-7])$/.exec(metric), cumulative = /^seedLe([1-7])$/.exec(metric);
    return exact ? Number(seed === Number(exact[1]))
      : cumulative ? Number(seed > 0 && seed <= Number(cumulative[1])) : 0;
  });
}

function eventMass(probabilities, mask) {
  return probabilities.reduce((sum, value, index) => sum + value * mask[index], 0);
}

function cleanQuotes(data) {
  const futures = data?.futures;
  if (futures?.schemaVersion !== 1 || futures.season !== data.season || !Array.isArray(futures.quotes)) return [];
  const teams = new Set(data.teams.map(team => team.id)), chosen = new Map();
  for (const quote of marketQuotes(futures)) {
    if (!quote || !teams.has(quote.teamId) || !ANCHOR_METRICS.includes(quote.metric)
      || quote.metric === 'out' || !finiteProbability(quote.probability)) continue;
    const key = `${quote.teamId}:${quote.metric}`, previous = chosen.get(key);
    if (!previous || String(quote.quoteAsOf || '') > String(previous.quoteAsOf || '')
      || quote.quoteAsOf === previous.quoteAsOf && String(quote.ticker || '') < String(previous.ticker || '')) chosen.set(key, quote);
  }
  return [...chosen.values()].sort((a, b) => `${a.teamId}:${a.metric}`.localeCompare(`${b.teamId}:${b.metric}`));
}

/** Numeric pricing identity only; newer metadata does not discard raw samples. */
export function futuresKey(data) {
  const text = JSON.stringify(cleanQuotes(data).map(q =>
    [q.teamId, q.metric, q.probability, q.yesBid ?? null, q.yesAsk ?? null, q.marketSources?.map(s => [s.name, s.probability, s.weight])]));
  let first = 0x811c9dc5, second = 0x9e3779b9;
  for (let index = 0; index < text.length; index++) {
    first = Math.imul(first ^ text.charCodeAt(index), 0x01000193);
    second = Math.imul(second ^ text.charCodeAt(index), 0x85ebca77); second ^= second >>> 13;
  }
  return `futures-v${ANCHOR_VERSION}:${(first >>> 0).toString(16)}${(second >>> 0).toString(16)}`;
}

export function hasEffectivePicks(data, picks = {}) {
  return data.games.some(game => game.status !== 'final'
    && [game.home, game.away, 'tie'].includes(picks?.[game.id]));
}

function smoothed(counts, support = CELLS) {
  if (!Array.isArray(counts) || counts.length !== JOINT_SIZE
    || counts.some(value => !Number.isSafeInteger(value) || value < 0)
    || counts[1] || counts[2]) return null;
  // A proven-impossible state must receive neither observations nor pseudo-counts.
  if (counts.some((count, cell) => count && !support.includes(cell))) return null;
  const samples = total(counts), denominator = samples + HALF * support.length;
  return { samples, probabilities: counts.map((count, cell) => support.includes(cell) ? (count + HALF) / denominator : 0),
    concentration: denominator };
}

function orthogonalConstraints(probabilities, constraints) {
  const basis = [];
  for (const constraint of constraints) {
    // With interval constraints only active bounds locally constrain the fit.
    if (constraint.lower !== constraint.upper && Math.abs(constraint.lambda || 0) < 1e-8) continue;
    const mean = eventMass(probabilities, constraint.mask);
    let vector = constraint.mask.map(value => value - mean);
    for (let pass = 0; pass < 2; pass++) for (const existing of basis) {
      const projection = probabilities.reduce((sum, p, cell) => sum + p * vector[cell] * existing[cell], 0);
      vector = vector.map((value, cell) => value - projection * existing[cell]);
    }
    const squared = probabilities.reduce((sum, p, cell) => sum + p * vector[cell] ** 2, 0);
    if (squared > 1e-13) basis.push(vector.map(value => value / Math.sqrt(squared)));
  }
  return basis;
}

/** Seed CDF difference constraints expose impossible books and implied zero cells. */
function feasibleSupport(constraints, divisionSlots) {
  const distances = Array.from({ length: 8 }, (_, a) => Array.from({ length: 8 }, (_, b) => a === b ? 0 : Infinity));
  const edge = (from, to, bound) => { distances[from][to] = Math.min(distances[from][to], bound); };
  for (let seed = 1; seed <= 7; seed++) { edge(0, seed, 1); edge(seed, 0, 0); edge(seed, seed - 1, 0); }
  let conferenceLow = 0, conferenceHigh = 1, championLow = 0, championHigh = 1;
  for (const c of constraints) {
    if (c.metric === 'conference') { conferenceLow = Math.max(conferenceLow, c.lower); conferenceHigh = Math.min(conferenceHigh, c.upper); continue; }
    if (c.metric === 'champion') { championLow = Math.max(championLow, c.lower); championHigh = Math.min(championHigh, c.upper); continue; }
    const exact = /^seed([1-7])$/.exec(c.metric), cumulative = /^seedLe([1-7])$/.exec(c.metric);
    const end = exact ? Number(exact[1]) : cumulative ? Number(cumulative[1])
      : c.metric === 'playoff' ? 7 : c.metric === 'division' ? divisionSlots : c.metric === 'bye' ? 1 : null;
    if (end === null) continue;
    const start = exact ? end - 1 : 0;
    edge(start, end, c.upper); edge(end, start, -c.lower);
  }
  conferenceLow = Math.max(conferenceLow, championLow);
  championHigh = Math.min(championHigh, conferenceHigh);
  if (conferenceLow > conferenceHigh + 1e-10 || championLow > championHigh + 1e-10) return null;
  edge(7, 0, -conferenceLow);
  for (let middle = 0; middle < 8; middle++) for (let from = 0; from < 8; from++) for (let to = 0; to < 8; to++) {
    distances[from][to] = Math.min(distances[from][to], distances[from][middle] + distances[middle][to]);
  }
  if (distances.some((row, index) => row[index] < -1e-10)) return null;
  const playoffLow = -distances[7][0], playoffHigh = distances[0][7];
  return CELLS.filter(cell => {
    const seed = Math.floor(cell / 3), stage = cell % 3;
    if (!seed) return 1 - playoffLow > 1e-11;
    if (distances[seed - 1][seed] <= 1e-11) return false;
    return (stage === 0 ? playoffHigh - conferenceLow : stage === 1 ? conferenceHigh - championLow : championHigh) > 1e-11;
  });
}

/** Dual coordinate minimization of KL(q || model), with linear event bounds. */
function fitBounds(base, quotes, divisionSlots, useSpreads) {
  const constraints = quotes.map(quote => {
    const hasBook = useSpreads && finiteProbability(quote.yesBid) && finiteProbability(quote.yesAsk)
      && quote.yesBid <= quote.probability && quote.probability <= quote.yesAsk;
    return { metric: quote.metric, mask: jointMask(quote.metric, divisionSlots),
      lower: hasBook ? quote.yesBid : quote.probability,
      upper: hasBook ? quote.yesAsk : quote.probability, lambda: 0 };
  });
  const support = feasibleSupport(constraints, divisionSlots);
  const allowed = support?.filter(cell => constraints.every(c => c.upper !== 0 || !c.mask[cell])
    && constraints.every(c => c.lower !== 1 || c.mask[cell]));
  if (!allowed?.length) return null;
  // Cheap feasibility checks avoid thousands of iterations for conflicting
  // aliases, nested events, or disjoint events with excessive total mass.
  for (const a of constraints) for (const b of constraints) {
    if (CELLS.every(cell => !a.mask[cell] || b.mask[cell]) && a.lower > b.upper + 1e-10) return null;
    if (CELLS.every(cell => !a.mask[cell] || !b.mask[cell]) && a.lower + b.lower > 1 + 1e-10) return null;
  }
  const allowedMass = allowed.reduce((sum, cell) => sum + base[cell], 0);
  let q = base.map((value, cell) => allowed.includes(cell) ? value / allowedMass : 0);
  let residual = Infinity, movement = Infinity;
  for (let iteration = 0; iteration < 1600; iteration++) {
    const previous = [...q];
    for (const constraint of constraints) {
      const current = eventMass(q, constraint.mask);
      if (current < EPSILON || current > 1 - EPSILON) {
        if (current < constraint.lower - 1e-10 || current > constraint.upper + 1e-10) return null;
        continue;
      }
      const cavity = logistic(logit(current) - constraint.lambda);
      const target = clamp(cavity, constraint.lower, constraint.upper);
      const change = logit(target) - logit(current);
      constraint.lambda += change;
      q = q.map((value, cell) => value * (constraint.mask[cell] ? target / current : (1 - target) / (1 - current)));
    }
    residual = Math.max(0, ...constraints.map(c => {
      const mass = eventMass(q, c.mask);
      return Math.max(c.lower - mass, mass - c.upper);
    }));
    movement = Math.max(...q.map((value, cell) => Math.abs(value - previous[cell])));
    if (residual < 1e-9 && movement < 1e-10) return { probabilities: q, constraints, residual, iterations: iteration + 1,
      basis: orthogonalConstraints(q, constraints) };
  }
  return residual < 1e-7 && movement < 1e-7
    ? { probabilities: q, constraints, residual, iterations: 1600, basis: orthogonalConstraints(q, constraints) } : null;
}

/** Exact midpoint fit first; coherent bid/ask intervals second; no silent clipping. */
export function fitMarketPrior(counts, quotes, { divisionSlots = 4 } = {}) {
  const base = smoothed(counts);
  if (!base?.samples) return { status: 'pending', warnings: ['A model reference sample is still being calculated.'] };
  const key = JSON.stringify([counts, divisionSlots, quotes.map(q => [q.metric, q.probability, q.yesBid, q.yesAsk])]);
  const cached = fitCache.get(key);
  if (cached) return cached;
  const exact = fitBounds(base.probabilities, quotes, divisionSlots, false);
  const fitted = exact || fitBounds(base.probabilities, quotes, divisionSlots, true);
  let result;
  if (!fitted) result = { status: 'inconsistent', base,
    warnings: ['A coherent joint fit could not be found within the quoted bid–ask ranges. Unquoted baseline estimates use the simulation model for this team.'] };
  else {
    const adjustments = quotes.map(quote => ({ metric: quote.metric, market: quote.probability,
      fitted: eventMass(fitted.probabilities, jointMask(quote.metric, divisionSlots)) }))
      .filter(item => Math.abs(item.fitted - item.market) > 1e-7);
    result = { ...fitted, base, status: exact ? 'exact' : 'spread-fit', adjustments,
      warnings: exact ? [] : ['The market midpoints are not jointly consistent. Unquoted baseline estimates use a coherent distribution within the quoted bid–ask ranges; direct quotes remain unchanged.'] };
  }
  fitCache.set(key, result);
  while (fitCache.size > 192) fitCache.delete(fitCache.keys().next().value);
  return result;
}

function divisionSlots(data, teamId) {
  const conference = data.teams.find(team => team.id === teamId)?.conference;
  return Math.min(7, new Set(data.teams.filter(team => team.conference === conference).map(team => team.division)).size || 4);
}

function directQuote(quotes, metric, slots) {
  if (!ANCHOR_METRICS.includes(metric)) return null;
  const exact = quotes.find(quote => quote.metric === metric);
  if (exact) return { quote: exact, probability: exact.probability };
  const mask = jointMask(metric, slots);
  for (const quote of quotes) {
    const other = jointMask(quote.metric, slots);
    if (CELLS.every(cell => mask[cell] === other[cell])) return { quote, probability: quote.probability };
    if (metric === 'out' && CELLS.every(cell => mask[cell] === 1 - other[cell])) return { quote, probability: 1 - quote.probability };
  }
  return null;
}

/** A market fitted into the game inputs, never a terminal probability multiplier. */
export function firstSeedMarketAnchor(data, team) {
  const fit = firstSeedDiagnostic(data, team);
  if (!fit || !['accepted', 'aligned'].includes(fit.status)) return null;
  const anchor = directQuote(cleanQuotes(data).filter(quote => quote.teamId === team), 'bye', divisionSlots(data, team));
  return anchor && Number.isFinite(fit.target) && Math.abs(anchor.probability - fit.target) < 1e-10 ? anchor.quote : null;
}

function rawProbability(row, metric) {
  if (!row) return null;
  if (metric === 'hostConference') return finiteProbability(row.hostConference) ? row.hostConference : null;
  if (metric === 'out') return finiteProbability(row.playoff) ? 1 - row.playoff : null;
  const seed = /^seed([1-7])$/.exec(metric), cumulative = /^seedLe([1-7])$/.exec(metric);
  if (seed) return row.seeds?.[Number(seed[1]) - 1] ?? null;
  if (cumulative) return Array.isArray(row.seeds) ? clamp(total(row.seeds.slice(0, Number(cumulative[1])))) : null;
  return row[metric] ?? null;
}

/** Recover the simulation estimate even when a displayed row has market prices. */
export function modelEstimateFor(row, metric, samples = 0, { divisionSlots: slots = 4 } = {}) {
  const counts = row?.jointCounts;
  const validCounts = Array.isArray(counts) && counts.length === JOINT_SIZE
    && counts.every(value => Number.isSafeInteger(value) && value >= 0) && !counts[1] && !counts[2];
  const observations = validCounts ? total(counts) : samples;
  let probability = null;
  if (observations) {
    if (metric === 'hostConference') {
      const hosts = row?.hostConferenceCount;
      probability = Number.isSafeInteger(hosts) && hosts >= 0 && hosts <= observations
        ? hosts / observations : rawProbability(row, metric);
    } else probability = validCounts && ANCHOR_METRICS.includes(metric)
      ? eventMass(counts, jointMask(metric, slots)) / observations : rawProbability(row, metric);
  }
  return { probability, source: 'model', interval: probabilityInterval(probability, observations),
    rawProbability: probability, samples: observations, baselineSamples: 0,
    effectiveSamples: observations, anchor: null, contributors: [], warnings: [] };
}

/** Read supplied calibrated uncertainty; never invent binomial counts from a quote. */
export function estimateFor(row, metric, samples = 0) {
  if (row?.estimates?.[metric]) return row.estimates[metric];
  if (MODEL_ONLY_METRICS.includes(metric)) return modelEstimateFor(row, metric, samples);
  const probability = samples ? rawProbability(row, metric) : null;
  return { probability, source: 'model', interval: probabilityInterval(probability, samples), rawProbability: probability,
    samples, baselineSamples: 0, effectiveSamples: samples, anchor: null, contributors: [], warnings: [] };
}

function dirichletVariance(probabilities, derivative, concentration) {
  const mean = probabilities.reduce((sum, p, cell) => sum + p * derivative[cell], 0);
  const second = probabilities.reduce((sum, p, cell) => sum + p * derivative[cell] ** 2, 0);
  return Math.max(0, second - mean * mean) / (concentration + 1);
}

function calibratedBaselineInterval(fit, scenario, mask) {
  const pb = fit.base.probabilities, q = fit.probabilities;
  const probability = clamp(eventMass(q, mask));
  const coefficients = fit.basis.map(vector => q.reduce((sum, p, cell) => sum + p * (mask[cell] - probability) * vector[cell], 0));
  const projection = cell => coefficients.reduce((sum, coefficient, index) => sum + coefficient * fit.basis[index][cell], 0);
  const baselineGradient = q.map((value, cell) => pb[cell] ? value / pb[cell]
    * (mask[cell] - probability - projection(cell)) : 0);
  const baselineVariance = dirichletVariance(pb, baselineGradient, fit.base.concentration);
  const standardError = Math.sqrt(baselineVariance);
  let low = probability, high = probability;
  if (probability > 0 && probability < 1 && standardError > 0) {
    const shift = Z95 * standardError / (probability * (1 - probability));
    low = logistic(logit(probability) - shift); high = logistic(logit(probability) + shift);
  }
  const varianceEffective = standardError > 0 ? probability * (1 - probability) / standardError ** 2 : scenario.samples;
  const effectiveSamples = clamp(varianceEffective, 0, scenario.samples);
  return { probability, effectiveSamples,
    interval: { estimate: probability, low, high, radius: Math.max(probability - low, high - probability),
      halfWidth: (high - low) / 2, samples: scenario.samples, baselineSamples: fit.base.samples,
      effectiveSamples, method: 'calibrated-delta', standardError } };
}

function projectTeam(data, row, reference, quotes, { samples, baselineSamples, conditional, metrics = PROJECTED_METRICS, certainties = {} }) {
  const slots = divisionSlots(data, row.id);
  if (conditional) {
    // All clubs describe the same simulated seasons. The market fits are
    // already in the game inputs, so attribution must preserve branch counts.
    const estimates = Object.fromEntries(metrics.map(metric => [metric,
      { ...modelEstimateFor(row, metric, samples, { divisionSlots: slots }), source: 'conditional-model' }]));
    const marketMetrics = [];
    for (const [anchor, aliases] of [
      [firstSeedMarketAnchor(data, row.id), FIRST_SEED_METRICS],
      [titleMarketAnchor(data, row.id), ['champion']],
    ]) {
      if (!anchor) continue;
      marketMetrics.push(aliases[0]);
      for (const metric of aliases) if (estimates[metric]) estimates[metric] = { ...estimates[metric],
        source: 'conditional-market-model', anchor, contributors: [anchor] };
    }
    const projected = { ...row, estimates, coherentEstimates: estimates,
      calibration: { status: 'conditional-model', warnings: [], adjustments: [],
        baselineSamples: 0, marketMetrics, method: 'fixed-game-probabilities' } };
    for (const metric of ROW_METRICS) {
      if (estimates[metric]) projected[metric] = estimates[metric].probability;
    }
    if (estimates.seed1 && estimates.seed7) {
      projected.seeds = Array.from({ length: 7 }, (_, index) => estimates[`seed${index + 1}`].probability);
      projected.coherentSeeds = projected.seeds;
    }
    if (estimates.seedLe1 && estimates.seedLe7) {
      projected.seedCdf = Array.from({ length: 7 }, (_, index) => estimates[`seedLe${index + 1}`].probability);
    }
    if (estimates.playoff) projected.coherentPlayoff = estimates.playoff.probability;
    return projected;
  }
  if (!quotes.length) return row;
  const facts = Object.entries(certainties).filter(([metric]) => metric !== 'out' && ANCHOR_METRICS.includes(metric));
  const support = CELLS.filter(cell => facts.every(([metric, fact]) => jointMask(metric, slots)[cell] === fact.probability));
  // Hold seed 1 at its simulated frequency when fitting the rest of the
  // distribution, so the seed chart and headline agree and still sum correctly.
  // A standings proof takes priority even before the first samples arrive.
  const firstSeed = modelEstimateFor(row, 'bye', samples);
  const otherQuotes = quotes.filter(quote => !FIRST_SEED_METRICS.includes(quote.metric));
  const fittingQuotes = [...otherQuotes.filter(quote => !certainties[quote.metric]),
    ...facts.map(([metric, fact]) => ({ metric, probability: fact.probability }))];
  if (!certainties.bye && finiteProbability(firstSeed.probability))
    fittingQuotes.push({ metric: 'bye', probability: firstSeed.probability });
  const fit = fitMarketPrior(reference?.jointCounts, fittingQuotes, { divisionSlots: slots });
  const scenario = smoothed(row.jointCounts, support);
  const usable = ['exact', 'spread-fit'].includes(fit.status) && scenario?.samples > 0;
  const estimates = {}, coherentEstimates = {};
  for (const metric of metrics) {
    if (MODEL_ONLY_METRICS.includes(metric)) {
      estimates[metric] = coherentEstimates[metric] = FIRST_SEED_METRICS.includes(metric)
        ? firstSeed : modelEstimateFor(row, metric, samples);
      continue;
    }
    const anchor = directQuote(otherQuotes, metric, slots);
    const raw = samples ? rawProbability(row, metric) : null;
    const metadata = { rawProbability: raw, samples, baselineSamples,
      anchor: anchor?.quote || null, contributors: otherQuotes, calibrationStatus: fit.status, warnings: [...fit.warnings] };
    if (usable) {
      const projected = calibratedBaselineInterval(fit, scenario, jointMask(metric, slots));
      coherentEstimates[metric] = { ...metadata, probability: projected.probability,
        source: 'market-calibrated', interval: projected.interval, effectiveSamples: projected.effectiveSamples };
    } else coherentEstimates[metric] = { ...metadata, probability: raw,
      source: fit.status === 'inconsistent' ? 'model-fallback' : 'model',
      interval: probabilityInterval(raw, samples), effectiveSamples: samples };
    estimates[metric] = anchor ? { ...metadata, probability: anchor.probability,
      source: 'market', interval: null, effectiveSamples: null } : coherentEstimates[metric];
  }
  const projected = { ...row, estimates, coherentEstimates, calibration: { status: fit.status, warnings: fit.warnings,
    adjustments: fit.adjustments || [], baselineSamples, marketMetrics: otherQuotes.map(quote => quote.metric) } };
  for (const metric of ROW_METRICS) if (estimates[metric]) projected[metric] = estimates[metric].probability;
  if (estimates.seed1 && estimates.seed7) {
    projected.seeds = Array.from({ length: 7 }, (_, index) => estimates[`seed${index + 1}`].probability);
    projected.coherentSeeds = Array.from({ length: 7 }, (_, seed) => coherentEstimates[`seed${seed + 1}`].probability);
  }
  if (estimates.seedLe1 && estimates.seedLe7) projected.seedCdf = Array.from({ length: 7 }, (_, index) => estimates[`seedLe${index + 1}`].probability);
  if (coherentEstimates.playoff) projected.coherentPlayoff = coherentEstimates.playoff.probability;
  return projected;
}

/** Certainty is evidence from standings, not a rounded Monte Carlo frequency. */
function certifyRow(row, facts = {}, samples = 0) {
  if (!Object.keys(facts).length) return row;
  const estimates = { ...row.estimates }, coherentEstimates = { ...row.coherentEstimates };
  for (const [metric, fact] of Object.entries(facts)) {
    const previous = estimateFor(row, metric, samples);
    estimates[metric] = { ...previous, ...fact, samples, interval: null, effectiveSamples: null };
    coherentEstimates[metric] = estimates[metric];
  }
  const next = { ...row, estimates, coherentEstimates, certainties: facts };
  for (const metric of ROW_METRICS) if (facts[metric]) next[metric] = facts[metric].probability;
  if (Array.isArray(row.seeds)) next.seeds = row.seeds.map((value, index) => facts[`seed${index + 1}`]?.probability ?? value);
  if (Array.isArray(row.coherentSeeds) || Array.isArray(next.seeds)) next.coherentSeeds = (row.coherentSeeds || next.seeds).map((value, index) => facts[`seed${index + 1}`]?.probability ?? value);
  if (Array.isArray(row.seedCdf)) next.seedCdf = row.seedCdf.map((value, index) => facts[`seedLe${index + 1}`]?.probability ?? value);
  if (facts.playoff) next.coherentPlayoff = facts.playoff.probability;
  return next;
}

function emptyResult(data) {
  if (!emptyCache.has(data)) emptyCache.set(data, createSimulator(data, { trackImpacts: false }).run(0));
  return emptyCache.get(data);
}

/** Share one raw, unpicked reference across many direct branches in this realm. */
export function createAnchorReference(data, { seed = 20261205 } = {}) {
  const numericSeed = (Number(seed) || 0) >>> 0;
  if (!referenceCache.has(data)) referenceCache.set(data, new Map());
  const references = referenceCache.get(data);
  if (!references.has(numericSeed)) {
    const simulator = createSimulator(data, { seed: numericSeed, trackImpacts: false });
    let result = simulator.run(0);
    references.set(numericSeed, { runTo(target) {
      if (!Number.isSafeInteger(target) || target < 0) throw new RangeError('Reference count must be a nonnegative integer.');
      if (target > result.iterations) result = simulator.run(target - result.iterations);
      return result;
    }, result: () => result });
  }
  return references.get(numericSeed);
}

/** Shared-season forecasts with direct unpicked prices for eligible futures. */
export function projectResult(data, rawResult, { baseline = rawResult, picks = {}, focusTeam } = {}) {
  const result = rawResult || emptyResult(data), reference = baseline || emptyResult(data);
  const quotes = cleanQuotes(data), certainties = clinchedOutcomes(data, picks);
  const conditional = hasEffectivePicks(data, picks);
  if (!quotes.length && !conditional) {
    const teams = result.teams.map(row => certifyRow(row, certainties[row.id], result.iterations));
    return teams.every((row, index) => row === result.teams[index]) ? result : { ...result, teams };
  }
  const byTeam = new Map(data.teams.map(team => [team.id, quotes.filter(quote => quote.teamId === team.id)]));
  const referenceTeams = new Map(reference.teams.map(row => [row.id, row]));
  const teams = result.teams.map(row => certifyRow(projectTeam(data, row, referenceTeams.get(row.id), byTeam.get(row.id) || [],
    { samples: result.iterations, baselineSamples: reference.iterations, conditional, certainties: certainties[row.id] }), certainties[row.id], result.iterations));
  let impacts = result.impacts || [];
  if (focusTeam && byTeam.get(focusTeam)?.length) impacts = impacts.map(impact => {
    const next = { ...impact }, game = data.games.find(candidate => candidate.id === impact.gameId);
    for (const side of ['home', 'away', 'tie']) {
      const samples = impact[`${side}Samples`] || 0;
      const row = { id: focusTeam, jointCounts: impact[`${side}JointCounts`], seeds: Array(7).fill(0),
        playoff: impact[`${side}Playoff`], division: impact[`${side}Division`],
        bye: impact[`${side}Bye`], champion: impact[`${side}Champion`] };
      if (samples && row.jointCounts) {
        row.seeds = Array.from({ length: 7 }, (_, seed) => total(row.jointCounts.slice((seed + 1) * 3, (seed + 2) * 3)) / samples);
        row.conference = row.jointCounts.reduce((sum, count, cell) => sum + (cell % 3 > 0 ? count : 0), 0) / samples;
      }
      const branchFacts = game ? clinchedOutcomes(data, { ...picks, [game.id]: side === 'tie' ? 'tie' : game[side] })[focusTeam] : {};
      const projected = certifyRow(projectTeam(data, row, referenceTeams.get(focusTeam), byTeam.get(focusTeam),
        { samples, baselineSamples: reference.iterations, conditional: true, metrics: ['playoff', 'division', 'bye', 'champion'], certainties: branchFacts }), branchFacts, samples);
      next[`${side}Estimates`] = projected.estimates;
      for (const metric of ['playoff', 'division', 'bye', 'champion']) next[`${side}${metric[0].toUpperCase()}${metric.slice(1)}`] = projected[metric];
    }
    return next;
  });
  return { ...result, teams, impacts, marketAnchoring: { version: ANCHOR_VERSION, conditional,
    futuresKey: futuresKey(data), quotedTeams: [...byTeam.values()].filter(group => group.length).length,
    warnings: [...new Set(teams.flatMap(row => row.calibration?.warnings || []))] } };
}

/** Unpicked fits use calibrated variance; forced scenarios use actual counts. */
export function anchoredSamplingPlan(data, rawResult, { baseline = rawResult, picks = {}, team,
  metric = 'playoff', mode = 'auto', minimum = 0 } = {}) {
  if (FIRST_SEED_METRICS.includes(metric)) metric = 'bye';
  const certainty = clinchedOutcomes(data, picks)[team]?.[metric];
  if (certainty) {
    const policy = samplingPolicy(mode), samples = rawResult?.iterations || 0;
    const floor = Math.max(policy.initial, Number.isSafeInteger(minimum) ? minimum : 0);
    return { done: samples >= floor, reason: samples >= floor ? 'mathematical' : 'initial',
      required: floor, target: floor, max: Math.max(policy.max, floor), interval: null,
      rare: false, precisionMet: true, policy, source: 'mathematical', exact: true };
  }
  const conditional = hasEffectivePicks(data, picks);
  if (conditional || MODEL_ONLY_METRICS.includes(metric)) return {
    ...samplingPlan(rawResult, { team, metric, mode, minimum }), source: conditional ? 'conditional-model' : 'model',
    effectiveSamples: rawResult?.iterations || 0,
  };
  const quotes = cleanQuotes(data).filter(quote => quote.teamId === team && !FIRST_SEED_METRICS.includes(quote.metric));
  if (!quotes.length) return samplingPlan(rawResult, { team, metric, mode, minimum });
  const policy = samplingPolicy(mode), samples = rawResult?.iterations || 0;
  const floor = Math.max(policy.initial, Number.isSafeInteger(minimum) ? minimum : 0);
  const max = Math.max(policy.max, floor);
  const anchor = directQuote(quotes, metric, divisionSlots(data, team));
  if (anchor) return { done: samples >= floor, reason: samples >= floor ? 'market' : 'initial',
    required: floor, target: floor, max, interval: null, rare: false, precisionMet: true, policy, source: 'market' };
  const row = rawResult?.teams.find(candidate => candidate.id === team);
  const reference = baseline?.teams.find(candidate => candidate.id === team);
  if (!row || !reference) return samplingPlan(rawResult, { team, metric, mode, minimum });
  const projected = projectTeam(data, row, reference, quotes, { samples, baselineSamples: baseline.iterations, conditional: false, metrics: [metric], certainties: clinchedOutcomes(data, picks)[team] });
  const estimate = estimateFor(projected, metric, samples);
  if (!estimate.source.includes('market') || !estimate.interval || estimate.source === 'model-fallback') {
    return samplingPlan(rawResult, { team, metric, mode, minimum });
  }
  const interval = estimate.interval, precisionMet = interval.radius <= policy.targetRadius;
  const required = Math.max(floor, Math.ceil(samples * (interval.radius / policy.targetRadius) ** 2));
  const done = samples >= floor && precisionMet || samples >= max;
  return { done, reason: done ? precisionMet ? 'complete' : 'limit' : samples < floor ? 'initial' : 'calibration',
    required, target: done ? samples : Math.min(max, Math.max(samples + 1, required)), max,
    interval, rare: Math.min(estimate.probability, 1 - estimate.probability) < policy.rareThreshold,
    precisionMet, policy, source: estimate.source, effectiveSamples: estimate.effectiveSamples };
}

/** Difference of supplied intervals, with no invented independence assumption. */
export function estimateDifference(first, second) {
  if (!first || !second || !finiteProbability(first.probability) || !finiteProbability(second.probability)) return null;
  const z = 2.241402727604947; // Two marginal97.5% intervals, by Bonferroni.
  const wider = estimate => {
    if (!estimate.interval) return { low: estimate.probability, high: estimate.probability };
    if (estimate.interval.low === 0 && estimate.interval.high === 1) return estimate.interval;
    if (estimate.interval.method === 'calibrated-delta') {
      const p = estimate.probability, se = estimate.interval.standardError;
      if (!(p > 0 && p < 1) || !(se > 0)) return estimate.interval;
      const shift = z * se / (p * (1 - p));
      return { low: logistic(logit(p) - shift), high: logistic(logit(p) + shift) };
    }
    return probabilityInterval(estimate.probability, estimate.samples, { z }) || estimate.interval;
  };
  const a = wider(first), b = wider(second);
  return { estimate: first.probability - second.probability, low: Math.max(-1, a.low - b.high),
    high: Math.min(1, a.high - b.low), firstSamples: first.samples, secondSamples: second.samples,
    matchedSamples: first.samples === second.samples, method: ['model', 'conditional-model', 'mathematical'].includes(first.source)
      && ['model', 'conditional-model', 'mathematical'].includes(second.source)
      ? 'conservative-marginal' : 'calibrated-marginal', nominalCoverage: .95 };
}
