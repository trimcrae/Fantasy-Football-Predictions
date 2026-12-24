/** Instant published No. 1 plans: no simulation, fitting or clinch search runs here. */
import { gameRange } from './game-range.mjs?v=20261224-books';
import { quoteRange, quoteResidual } from './quote-range.mjs?v=20261224-range';
import { titleCalibrationKey, applyTitleCalibration, withoutTitleCalibration } from './title.mjs?v=20261224-range';
import { marketQuotes } from './seed-consensus.mjs?v=20261219-exchanges';
import { snapshotKey, isInferredMatchup, normalCDF } from './simulation-inputs.mjs?v=20261224-range';

export const FIRST_SEED_CALIBRATION_VERSION = 5;
export const FIRST_SEED_PROFILE_VERSION = 2;
export const FIRST_SEED_SAMPLES = 20000;
export const FIRST_SEED_VALIDATION_SAMPLES = 50000;
const DEFAULT_SEED = 20261205;
const STATUSES = new Set(['accepted', 'aligned', 'no-quote', 'no-eligible-games', 'mathematical', 'infeasible']);
const FIELDS = ['homeWinProbability', 'homeMargin'];
const finite = value => typeof value === 'number' && Number.isFinite(value);
const probability = value => finite(value) && value >= 0 && value <= 1;
const seedValue = seed => (Number(seed) || 0) >>> 0;

export function firstSeedQuote(data, team) {
  const futures = data?.futures;
  if (futures?.schemaVersion !== 1 || futures.season !== data.season || !Array.isArray(futures.quotes)) return null;
  return chooseSeedQuote(marketQuotes(futures), team);
}

function chooseSeedQuote(quotes, team) {
  const metrics = ['bye', 'seed1', 'seedLe1'];
  return quotes.filter(quote => quote?.teamId === team && metrics.includes(quote.metric)
    && quote.status === 'active' && probability(quote.probability))
    .sort((a, b) => metrics.indexOf(a.metric) - metrics.indexOf(b.metric)
      || String(b.quoteAsOf || '').localeCompare(String(a.quoteAsOf || ''))
      || String(a.ticker || '').localeCompare(String(b.ticker || '')))[0] || null;
}

export function firstSeedGames(data, team) {
  const conference = data.teams.find(t => t.id === team)?.conference;
  const members = new Set(data.teams.filter(t => t.conference === conference).map(t => t.id));
  return data.games.filter(game => (members.has(game.home) || members.has(game.away)) && (isInferredMatchup(game) || gameRange(game)));
}

function validAdjustment(entry) {
  return entry && typeof entry.gameId === 'string' && typeof entry.home === 'string' && typeof entry.away === 'string'
    && probability(entry.original?.homeWinProbability) && probability(entry.fitted?.homeWinProbability)
    && (!Object.hasOwn(entry.original, 'homeMargin') || entry.original.homeMargin == null || finite(entry.original.homeMargin))
    && (entry.fitted.homeMargin == null || finite(entry.fitted.homeMargin));
}

function restorableGame(game, entry) {
  const original = { ...game, ...entry.original };
  // A new book can narrow or turn stale without changing its midpoint.
  // Remove our adjustment even if the game is no longer allowed to move.
  if (original.status === 'scheduled' && original.probabilitySource === 'game-consensus') {
    const prices = original.gameConsensus?.prices;
    return prices?.[0]?.book === 'Kalshi'
      && prices.reduce((sum, p) => sum + p.homeWinProbability, 0) / prices.length === original.homeWinProbability;
  }
  const quote = original.live?.kalshiQuote;
  return isInferredMatchup(original) || (original.status === 'scheduled'
    && original.probabilitySource === 'kalshi' && quote?.gameId === game.id
    && quote.homeWinProbability === original.homeWinProbability);
}

/** Remove only our still-identifiable numeric overlay, never a newer market/result. */
export function sourceFirstSeedSnapshot(data) {
  data = withoutTitleCalibration(data);
  const calibration = data?.model?.firstSeedCalibration;
  if (!calibration) return data;
  // Older overlays can be restored, never reused for a new fit.
  const adjustments = new Map([1, 2, 3, 4, FIRST_SEED_CALIBRATION_VERSION].includes(calibration.version)
    && Array.isArray(calibration.gameAdjustments)
    ? calibration.gameAdjustments.filter(validAdjustment).map(entry => [entry.gameId, entry]) : []);
  const games = data.games.map(game => {
    const entry = adjustments.get(game.id);
    if (!entry || game.home !== entry.home || game.away !== entry.away || !restorableGame(game, entry)
      || FIELDS.some(field => game[field] !== entry.fitted[field])) return game;
    const restored = { ...game };
    for (const field of FIELDS) {
      if (Object.hasOwn(entry.original, field)) restored[field] = entry.original[field];
      else delete restored[field];
    }
    return restored;
  });
  const model = { ...data.model };
  delete model.firstSeedCalibration;
  return { ...data, model, games };
}

// Every fitted price and every adjustable game is an input, regardless of
// which row is selected. Quote timestamps alone must not discard a fit.
export function firstSeedMarkets(data) {
  const futures = data.futures;
  if (futures?.schemaVersion !== 1 || futures.season !== data.season || !Array.isArray(futures.quotes)) return [];
  const quotes = marketQuotes(futures);
  return data.teams.map(t => chooseSeedQuote(quotes, t.id)).filter(Boolean)
    .sort((a, b) => a.teamId.localeCompare(b.teamId));
}

export function firstSeedDiagnostic(data, team) {
  const fit = data?.model?.firstSeedCalibration;
  return fit?.byTeam?.[team] ?? (fit?.focusTeam === team ? fit : null);
}

export function firstSeedUncertainty(quote) {
  const width = quote.yesAsk - quote.yesBid;
  return Number.isFinite(width) && width > 0 ? Math.max(.005, width / 2) : .005;
}

// Typical disagreement between a rating and a posted pregame line. Pool
// today's comparisons with 44 pre-kickoff observations from Weeks 13–15
// (see METHODOLOGY.md), so the scale remains usable as games go final.
// Week 18 lines can already price starter rest. Never use them to estimate
// the reliability of a full-strength rating.
const priorGames = 44, priorRms = .145;
const directSources = new Set(['kalshi', 'moneyline', 'odds-api', 'spread', 'game-consensus']);
const logit = p => Math.log(p / (1 - p));

export function matchupEvidence(source) {
  const model = source.model;
  if (!model?.ratingSource && !(model?.byeRestPoints > 0)) return null;
  const ratings = new Map(source.teams.map(t => [t.id, t.rating]));
  let count = 0, sum = 0;
  for (const game of source.games) {
    const p = game.homeWinProbability;
    if (game.status !== 'scheduled' || !(game.week >= 1 && game.week < 18)
        || !directSources.has(game.probabilitySource) || (game.live?.stale && !game.gameConsensus)
        || !finite(p) || p <= 0 || p >= 1) continue;
    const margin = ratings.get(game.home) - ratings.get(game.away) + (game.neutral ? 0 : model.homeFieldPoints);
    if (!finite(margin) || !(model.spreadSigma > 0)) continue;
    const predicted = normalCDF(margin / model.spreadSigma);
    if (!(predicted > 0 && predicted < 1)) continue;
    sum += (logit(p) - logit(predicted)) ** 2;
    count++;
  }
  const scale = Math.sqrt((priorGames * priorRms ** 2 + sum) / (priorGames + count));
  // This value is also part of the browser replay key. Avoid libm roundoff
  // differences across browser and publisher platforms.
  return { count, scale: Number(scale.toFixed(9)) };
}

export function firstSeedCalibrationKey(data, { seed = DEFAULT_SEED } = {}) {
  const source = sourceFirstSeedSnapshot(data), markets = firstSeedMarkets(source);
  const evidence = markets.length ? matchupEvidence(source) : null;
  const prices = markets.map(q => [q.teamId, q.probability, firstSeedUncertainty(q), quoteRange(q)]);
  const games = source.games.flatMap(game => {
    if (isInferredMatchup(game)) return [game.id];
    const range = gameRange(game);
    return range ? [[game.id, range.lower, range.upper]] : [];
  });
  return `first-seed-v${FIRST_SEED_CALIBRATION_VERSION}:${snapshotKey(source)}:${seedValue(seed)}:${JSON.stringify([prices, games, evidence])}`;
}

export function scenarioCalibrationKey(data, { seed = DEFAULT_SEED } = {}) {
  const key = firstSeedCalibrationKey(data, { seed }), titles = titleCalibrationKey(data);
  return titles === 'none' ? key : key + ':title:' + titles;
}

/** Replay only when all league inputs still match, refreshing the quote metadata. */
export function replayScenarioModel(data, model, { team, seed = DEFAULT_SEED } = {}) {
  const seedFit = model?.firstSeedCalibration;
  if (seedFit && seedFit.seed !== seedValue(seed)) return null;
  const regular = seedFit ? applyFirstSeedCalibration(data, seedFit) : sourceFirstSeedSnapshot(data);
  if (!regular) return null;
  if (model?.titleCalibration) return applyTitleCalibration(regular, model.titleCalibration, { team, seed });
  return titleCalibrationKey(regular) === 'none' ? regular : null;
}

// Exact inversion is unsafe with a flexible game line or an interval objective.
export function needsJointFit(source, markets, evidence) {
  return markets.length > 1 || (markets.length === 1
    && Boolean(evidence || quoteRange(markets[0]) || source.games.some(gameRange)));
}

/** Replay changes only inside the original bounds, independently of the optimizer. */
export function applySeedShifts(source, shifts) {
  if (!shifts || typeof shifts !== 'object' || Array.isArray(shifts)) return null;
  const gameAdjustments = [];
  const games = source.games.map(game => {
    if (!Object.hasOwn(shifts, game.id) || !finite(shifts[game.id])) return game;
    const range = gameRange(game);
    if (!range && !isInferredMatchup(game)) return game;
    const p = game.homeWinProbability;
    let homeWinProbability = 1 / (1 + (1 - p) / p * Math.exp(-shifts[game.id]));
    if (range) {
      if (homeWinProbability < range.lower - 1e-12 || homeWinProbability > range.upper + 1e-12) return game;
      homeWinProbability = Math.max(range.lower, Math.min(range.upper, homeWinProbability));
    }
    const original = Object.fromEntries(FIELDS.filter(field => Object.hasOwn(game, field)).map(field => [field, game[field]]));
    const fitted = { ...original, homeWinProbability };
    gameAdjustments.push({ gameId: game.id, home: game.home, away: game.away, original, fitted });
    return { ...game, ...fitted };
  });
  if (gameAdjustments.length !== Object.keys(shifts).length) return null;
  return { data: gameAdjustments.length ? { ...source, games } : source, gameAdjustments };
}

/** Reuse the measured direction without rerunning the pilot in the UI. */
export function firstSeedCandidates(source, team, direction) {
  const eligible = firstSeedGames(source, team);
  const weights = direction ?? Object.fromEntries(eligible.filter(g => [g.home, g.away].includes(team))
    .map(g => [g.id, g.home === team ? 1 : -1]));
  const games = eligible.filter(g => Object.hasOwn(weights, g.id));
  if (games.length !== Object.keys(weights).length || games.some(g => {
    const w = weights[g.id];
    return !finite(w) || !w || Math.abs(w) > 1 || (g.home === team && w < 0) || (g.away === team && w > 0);
  })) return null;
  return { games, at(logOddsShift) {
    return applySeedShifts(source, logOddsShift === 0 ? {} :
      Object.fromEntries(games.map(game => [game.id, weights[game.id] * logOddsShift])));
  } };
}

function sameAdjustments(left, right) {
  if (!Array.isArray(left) || left.length !== right.length || !left.every(validAdjustment)) return false;
  const expected = new Map(right.map(entry => [entry.gameId, entry]));
  return new Set(left.map(entry => entry.gameId)).size === left.length && left.every(entry => {
    const other = expected.get(entry.gameId);
    return other && entry.home === other.home && entry.away === other.away
      && ['original', 'fitted'].every(side => FIELDS.every(field =>
        Object.hasOwn(entry[side], field) === Object.hasOwn(other[side], field)
        && entry[side][field] === other[side][field]));
  });
}

function replayJoint(source, fit, markets) {
  const evidence = matchupEvidence(source);
  if (fit.focusTeam !== null || !needsJointFit(source, markets, evidence) || !fit.byTeam
    || fit.matchupEvidence?.scale !== evidence?.scale || fit.matchupEvidence?.count !== evidence?.count
    || Object.keys(fit.byTeam).length !== markets.length) return null;
  const candidate = applySeedShifts(source, fit.shifts);
  if (!candidate || !sameAdjustments(fit.gameAdjustments, candidate.gameAdjustments)
    || JSON.stringify(fit.changedGameIds) !== JSON.stringify(candidate.gameAdjustments.map(entry => entry.gameId))
    || snapshotKey(candidate.data) !== fit.effectiveKey) return null;
  const byTeam = {};
  for (const quote of markets) {
    const row = fit.byTeam[quote.teamId], training = row?.training;
    if (!row || row.target !== quote.probability || !['accepted', 'aligned', 'in-range', 'compromise', 'mathematical', 'no-eligible-games'].includes(row.status)
        || training?.seed !== fit.seed || training.samples !== FIRST_SEED_SAMPLES || !probability(training.probability)
        || (row.status === 'in-range' && (!quoteRange(quote) || Math.abs(quoteResidual(quote, training.probability)) > 1e-12))
        || !probability(row.validation?.probability) || row.validation.samples !== FIRST_SEED_VALIDATION_SAMPLES
        || (['accepted', 'aligned'].includes(row.status) && training.probability !== Math.round(row.target * FIRST_SEED_SAMPLES) / FIRST_SEED_SAMPLES)) return null;
    byTeam[quote.teamId] = { ...row, quote: { ...quote } };
  }
  return { ...candidate.data, model: { ...source.model, firstSeedCalibration: { ...fit, byTeam } } };
}

/** Replay a valid plan exactly, keeping the latest source/quote metadata. */
export function applyFirstSeedCalibration(data, calibration) {
  const source = sourceFirstSeedSnapshot(data);
  if (!calibration || calibration.version !== FIRST_SEED_CALIBRATION_VERSION
      || !Number.isInteger(calibration.seed) || calibration.seed < 0 || calibration.seed > 0xffffffff
      || calibration.sourceKey !== snapshotKey(source)
      || calibration.key !== firstSeedCalibrationKey(source, { seed: calibration.seed })) return null;
  const markets = firstSeedMarkets(source);
  if (calibration.status === 'joint') return replayJoint(source, calibration, markets);
  const quote = markets[0] ?? null;
  if (!STATUSES.has(calibration.status) || needsJointFit(source, markets, matchupEvidence(source))
      || (quote?.teamId ?? null) !== calibration.focusTeam
      || !finite(calibration.logOddsShift) || (!quote && calibration.status !== 'no-quote')) return null;
  if (calibration.target !== (quote?.probability ?? null)) return null;
  if ((calibration.status === 'accepted') !== (calibration.logOddsShift !== 0)) return null;
  if (['accepted', 'aligned'].includes(calibration.status) &&
      (!quote || calibration.training?.samples !== FIRST_SEED_SAMPLES
        || calibration.training.seed !== calibration.seed
        || calibration.training.probability !== Math.round(quote.probability * FIRST_SEED_SAMPLES) / FIRST_SEED_SAMPLES)) return null;
  const candidate = firstSeedCandidates(source, calibration.focusTeam, calibration.direction)?.at(calibration.logOddsShift);
  if (!candidate || !sameAdjustments(calibration.gameAdjustments, candidate.gameAdjustments)
    || !Array.isArray(calibration.changedGameIds)
    || JSON.stringify([...calibration.changedGameIds].sort()) !== JSON.stringify(candidate.gameAdjustments.map(entry => entry.gameId).sort())) return null;
  return { ...candidate.data, model: { ...source.model, firstSeedCalibration: {
    ...calibration, quote: quote ? { ...quote } : null,
  } } };
}

/** Validate actual raw samples, never synthesize counts from a market quote. */
export function validateFirstSeedBaseline(data, baseline, { seed = DEFAULT_SEED } = {}) {
  const result = baseline?.result, samples = result?.iterations;
  if (baseline?.sourceKey !== snapshotKey(data) || baseline.seed !== seedValue(seed)
    || !Number.isSafeInteger(samples) || samples < 20000 || !Array.isArray(result?.teams)
    || result.teams.length !== data.teams.length) return null;
  const known = new Map(data.teams.map(team => [team.id, team])), seen = new Set();
  for (const row of result.teams) {
    const team = known.get(row?.id), counts = row?.jointCounts;
    if (!team || seen.has(row.id) || !Array.isArray(counts) || counts.length !== 24
      || counts.some(value => !Number.isSafeInteger(value) || value < 0) || counts[1] || counts[2]
      || counts.reduce((sum, value) => sum + value, 0) !== samples
      || !Array.isArray(row.seeds) || row.seeds.length !== 7 || !row.seeds.every(probability)
      || !finite(row.expectedWins)) return null;
    seen.add(row.id);
    const seeds = Array.from({ length: 7 }, (_, index) => counts.slice((index + 1) * 3, (index + 2) * 3).reduce((sum, value) => sum + value, 0) / samples);
    const divisions = new Set(data.teams.filter(other => other.conference === team.conference).map(other => other.division)).size;
    const expected = { bye: seeds[0], playoff: seeds.reduce((sum, value) => sum + value, 0),
      division: seeds.slice(0, divisions).reduce((sum, value) => sum + value, 0),
      conference: counts.reduce((sum, value, cell) => sum + (cell % 3 > 0 ? value : 0), 0) / samples,
      champion: counts.reduce((sum, value, cell) => sum + (cell % 3 === 2 ? value : 0), 0) / samples };
    if (seeds.some((value, index) => Math.abs(value - row.seeds[index]) > 1e-9)
      || Object.entries(expected).some(([metric, value]) => !probability(row[metric]) || Math.abs(row[metric] - value) > 1e-9)) return null;
    if (row.hostConference !== undefined && (!probability(row.hostConference)
      || !Number.isSafeInteger(row.hostConferenceCount) || row.hostConferenceCount < 0 || row.hostConferenceCount > samples
      || Math.abs(row.hostConference - row.hostConferenceCount / samples) > 1e-9)) return null;
  }
  return baseline;
}

/** The independent sample checks Monte Carlo precision. It cannot replace
 * a reachable market target with an unrelated uncalibrated probability. */
export function firstSeedValidation(target, seed, sourceProbability, frequency) {
  const samples = FIRST_SEED_VALIDATION_SAMPLES;
  const tolerance = Math.max(.0015, 3 * Math.sqrt(target * (1 - target) * (1 / FIRST_SEED_SAMPLES + 1 / samples)));
  return { seed, samples, sourceProbability, probability: frequency, residual: frequency - target,
    tolerance, passed: Math.abs(frequency - target) <= tolerance };
}

/** Look up a previously solved count. Never interpolate the old probabilities. */
function responseCalibration(source, profile, team, seed) {
  const previous = profile.calibration, response = profile.response, quote = firstSeedQuote(source, team);
  if (firstSeedMarkets(source).length !== 1 || previous?.focusTeam !== team) return null;
  if (!quote || previous?.version !== FIRST_SEED_CALIBRATION_VERSION
    || !['accepted', 'aligned'].includes(previous.status) || !previous.validation
    || response?.anchorKey !== previous.key || !Number.isInteger(response.firstCount)
    || !Array.isArray(response.shifts) || !Array.isArray(response.validationCounts)
    || response.shifts.length !== response.validationCounts.length) return null;
  // A game with a newly posted price is no longer eligible, even if the price
  // equals its prior estimate and the numeric snapshot key has not changed.
  const priorQuoteSource = { ...source, futures: { ...source.futures, seedMarkets: undefined,
    quotes: source.futures.quotes.filter(row => row.teamId !== team || !['bye', 'seed1', 'seedLe1'].includes(row.metric))
      .concat(previous.quote ? [previous.quote] : []) } };
  if (!applyFirstSeedCalibration(priorQuoteSource, previous)) return null;
  const target = quote.probability, count = Math.round(target * FIRST_SEED_SAMPLES);
  const index = count - response.firstCount;
  const logOddsShift = response.shifts[index], successes = response.validationCounts[index];
  if (!finite(logOddsShift) || !Number.isInteger(successes) || successes < 0 || successes > FIRST_SEED_VALIDATION_SAMPLES) return null;
  const candidate = firstSeedCandidates(source, team, previous.direction).at(logOddsShift);
  const frequency = count / FIRST_SEED_SAMPLES;
  return { ...previous, key: firstSeedCalibrationKey(source, { team, seed }), target, quote: { ...quote },
    logOddsShift, status: logOddsShift === 0 ? 'aligned' : 'accepted', method: 'published-quantile',
    training: { ...previous.training, probability: frequency, residual: frequency - target },
    validation: firstSeedValidation(target, previous.validation.seed, previous.validation.sourceProbability,
      successes / FIRST_SEED_VALIDATION_SAMPLES),
    gameAdjustments: candidate.gameAdjustments, changedGameIds: candidate.gameAdjustments.map(entry => entry.gameId) };
}

/** Instant replay of an exact published plan or a nearby solved probability. */
export function publishedFirstSeedSnapshot(data, { team, seed = DEFAULT_SEED } = {}) {
  const source = sourceFirstSeedSnapshot(data), numericSeed = seedValue(seed), collection = source.model?.firstSeedProfiles;
  const unavailable = reason => ({ data: source, baseline: null, matched: false, reason });
  if (!collection || collection.version !== FIRST_SEED_PROFILE_VERSION || collection.seed !== numericSeed
    || !collection.calibration) return unavailable('missing-profile');
  if (collection.sourceKey !== snapshotKey(source)) return unavailable('source-changed');
  const profile = collection;
  if (profile.calibration.seed !== numericSeed || profile.calibration.sourceKey !== collection.sourceKey)
    return unavailable('invalid-profile');
  let effective = applyFirstSeedCalibration(source, profile.calibration), reason = 'published';
  if (!effective) {
    const calibration = responseCalibration(source, profile, profile.calibration.focusTeam, numericSeed);
    if (!calibration) return unavailable('outside-published-response');
    effective = applyFirstSeedCalibration(source, calibration); reason = 'published-quantile';
  }
  if (!effective) return unavailable('invalid-profile');
  // A new title price invalidates only the postseason plan. An updated bye
  // adjustment may also change which postseason brackets have to be priced.
  if (profile.titleCalibration) {
    effective = applyTitleCalibration(effective, profile.titleCalibration, { team, seed: numericSeed }) || effective;
  }
  const baseline = validateFirstSeedBaseline(effective, profile.baseline, { seed: numericSeed });
  return { data: effective, baseline, matched: true, reason };
}
