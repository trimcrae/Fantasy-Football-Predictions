/** Instant published No. 1 plans: no simulation, fitting or clinch search runs here. */
import { titleQuote, applyTitleCalibration, withoutTitleCalibration } from './title.mjs?v=20261219-seed';
import { marketQuotes } from './seed-consensus.mjs?v=20261214-seed-consensus';
import { snapshotKey } from './simulation-inputs.mjs?v=20261219-title';

export const FIRST_SEED_CALIBRATION_VERSION = 2;
export const FIRST_SEED_PROFILE_VERSION = 1;
export const FIRST_SEED_SAMPLES = 20000;
export const FIRST_SEED_VALIDATION_SAMPLES = 50000;
const DEFAULT_SEED = 20261205;
const INFERRED = new Set(['rating', 'market-calibrated-rating']);
const STATUSES = new Set(['accepted', 'aligned', 'no-quote', 'no-eligible-games', 'mathematical', 'infeasible']);
const FIELDS = ['homeWinProbability', 'homeMargin'];
const finite = value => typeof value === 'number' && Number.isFinite(value);
const probability = value => finite(value) && value >= 0 && value <= 1;
const seedValue = seed => (Number(seed) || 0) >>> 0;

export function firstSeedQuote(data, team) {
  const futures = data?.futures;
  if (futures?.schemaVersion !== 1 || futures.season !== data.season || !Array.isArray(futures.quotes)) return null;
  const metrics = ['bye', 'seed1', 'seedLe1'];
  return marketQuotes(futures).filter(quote => quote?.teamId === team && metrics.includes(quote.metric)
    && quote.status === 'active' && probability(quote.probability))
    .sort((a, b) => metrics.indexOf(a.metric) - metrics.indexOf(b.metric)
      || String(b.quoteAsOf || '').localeCompare(String(a.quoteAsOf || ''))
      || String(a.ticker || '').localeCompare(String(b.ticker || '')))[0] || null;
}

function eligible(game, team) {
  return game.status !== 'final' && [game.home, game.away].includes(team)
    && INFERRED.has(game.probabilitySource)
    && !['homeMoneyline', 'awayMoneyline', 'postedHomeMargin'].some(field => finite(game[field]))
    && !(['kalshi', 'espn'].includes(game.live?.source) && game.live?.available)
    && (!game.live?.pregame?.probabilitySource || INFERRED.has(game.live.pregame.probabilitySource))
    && probability(game.homeWinProbability);
}

function validAdjustment(entry) {
  return entry && typeof entry.gameId === 'string' && typeof entry.home === 'string' && typeof entry.away === 'string'
    && probability(entry.original?.homeWinProbability) && probability(entry.fitted?.homeWinProbability)
    && (!Object.hasOwn(entry.original, 'homeMargin') || entry.original.homeMargin == null || finite(entry.original.homeMargin))
    && (entry.fitted.homeMargin == null || finite(entry.fitted.homeMargin));
}

/** Remove only our still-identifiable numeric overlay, never a newer market/result. */
export function sourceFirstSeedSnapshot(data) {
  data = withoutTitleCalibration(data);
  const calibration = data?.model?.firstSeedCalibration;
  if (!calibration) return data;
  // A previously fitted v1 snapshot can still be restored, never reused as a v2 plan.
  const adjustments = new Map([1, FIRST_SEED_CALIBRATION_VERSION].includes(calibration.version)
    && Array.isArray(calibration.gameAdjustments)
    ? calibration.gameAdjustments.filter(validAdjustment).map(entry => [entry.gameId, entry]) : []);
  const games = data.games.map(game => {
    const entry = adjustments.get(game.id);
    if (!entry || game.home !== entry.home || game.away !== entry.away || !eligible(game, calibration.focusTeam)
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

/** Numeric price/input identity: quote retrieval clocks do not trigger a fit. */
export function firstSeedCalibrationKey(data, { team = 'BUF', seed = DEFAULT_SEED } = {}) {
  const source = sourceFirstSeedSnapshot(data), quote = firstSeedQuote(source, team);
  const eligibleIds = source.games.filter(game => eligible(game, team)
    && game.homeWinProbability > 0 && game.homeWinProbability < 1).map(game => game.id).sort();
  return `first-seed-v${FIRST_SEED_CALIBRATION_VERSION}:${snapshotKey(source)}:${encodeURIComponent(team)}:${seedValue(seed)}:${quote?.probability ?? 'none'}:${JSON.stringify(eligibleIds)}`;
}

/** Only numerical changes to either target require preparing a new scenario model. */
export function scenarioCalibrationKey(data, { team = 'BUF', seed = DEFAULT_SEED } = {}) {
  const key = firstSeedCalibrationKey(data, { team, seed }), quote = titleQuote(data, team);
  return quote ? key + ':title:' + quote.probability : key;
}

/** Reapply the two independent plans in order to current games and quote metadata. */
export function replayScenarioModel(data, model, { team, seed }) {
  const seedFit = model?.firstSeedCalibration;
  if (seedFit && (seedFit.focusTeam !== team || seedFit.seed !== seedValue(seed))) return null;
  const regular = seedFit ? applyFirstSeedCalibration(data, seedFit) : sourceFirstSeedSnapshot(data);
  if (!regular) return null;
  return model?.titleCalibration ? applyTitleCalibration(regular, model.titleCalibration, { team, seed }) : regular;
}

/** Only adjust inferred win probabilities. The posted prices, margins, ratings,
 * results and tie chances are immutable. A common multiplier on the selected
 * team's win odds preserves the ordering of its unpriced matchups. */
export function firstSeedCandidates(source, team) {
  const games = source.games.filter(game => eligible(game, team) && game.homeWinProbability > 0 && game.homeWinProbability < 1);
  const adjustable = new Set(games);
  return { games, at(logOddsShift) {
    if (logOddsShift === 0) return { data: source, gameAdjustments: [] };
    const gameAdjustments = [];
    const changed = source.games.map(game => {
      if (!adjustable.has(game)) return game;
      const p = game.homeWinProbability;
      const homeWinProbability = 1 / (1 + (1 - p) / p * Math.exp(game.home === team ? -logOddsShift : logOddsShift));
      const original = Object.fromEntries(FIELDS.filter(field => Object.hasOwn(game, field)).map(field => [field, game[field]]));
      const fitted = { ...original, homeWinProbability };
      gameAdjustments.push({ gameId: game.id, home: game.home, away: game.away, original, fitted });
      return { ...game, ...fitted };
    });
    return { data: { ...source, games: changed }, gameAdjustments };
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

/** Replay a valid plan exactly, keeping the latest source/quote metadata. */
export function applyFirstSeedCalibration(data, calibration) {
  const source = sourceFirstSeedSnapshot(data);
  if (!calibration || calibration.version !== FIRST_SEED_CALIBRATION_VERSION || !STATUSES.has(calibration.status)
      || !source.teams.some(team => team.id === calibration.focusTeam)
      || !Number.isInteger(calibration.seed) || calibration.seed < 0 || calibration.seed > 0xffffffff
      || calibration.sourceKey !== snapshotKey(source)
      || calibration.key !== firstSeedCalibrationKey(source, { team: calibration.focusTeam, seed: calibration.seed })
      || !finite(calibration.logOddsShift)) return null;
  const quote = firstSeedQuote(source, calibration.focusTeam);
  if (calibration.target !== (quote?.probability ?? null)) return null;
  if ((calibration.status === 'accepted') !== (calibration.logOddsShift !== 0)) return null;
  if (['accepted', 'aligned'].includes(calibration.status) &&
      (!quote || calibration.training?.samples !== FIRST_SEED_SAMPLES
        || calibration.training.seed !== calibration.seed
        || calibration.training.probability !== Math.round(quote.probability * FIRST_SEED_SAMPLES) / FIRST_SEED_SAMPLES)) return null;
  const candidate = firstSeedCandidates(source, calibration.focusTeam).at(calibration.logOddsShift);
  if (!sameAdjustments(calibration.gameAdjustments, candidate.gameAdjustments)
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
  const candidate = firstSeedCandidates(source, team).at(logOddsShift);
  const frequency = count / FIRST_SEED_SAMPLES;
  return { ...previous, key: firstSeedCalibrationKey(source, { team, seed }), target, quote: { ...quote },
    logOddsShift, status: logOddsShift === 0 ? 'aligned' : 'accepted', method: 'published-quantile',
    training: { ...previous.training, probability: frequency, residual: frequency - target },
    validation: firstSeedValidation(target, previous.validation.seed, previous.validation.sourceProbability,
      successes / FIRST_SEED_VALIDATION_SAMPLES),
    gameAdjustments: candidate.gameAdjustments, changedGameIds: candidate.gameAdjustments.map(entry => entry.gameId) };
}

/** Instant replay of an exact published plan or a nearby solved probability. */
export function publishedFirstSeedSnapshot(data, { team = 'BUF', seed = DEFAULT_SEED } = {}) {
  const source = sourceFirstSeedSnapshot(data), numericSeed = seedValue(seed), collection = source.model?.firstSeedProfiles;
  const unavailable = reason => ({ data: source, baseline: null, matched: false, reason });
  if (!collection || collection.version !== FIRST_SEED_PROFILE_VERSION || collection.seed !== numericSeed
    || !Array.isArray(collection.teams)) return unavailable('missing-profile');
  if (collection.sourceKey !== snapshotKey(source)) return unavailable('source-changed');
  const profiles = collection.teams.filter(entry => entry?.teamId === team);
  if (profiles.length !== 1) return unavailable('missing-profile');
  const profile = profiles[0];
  if (profile.calibration?.focusTeam !== team || profile.calibration.seed !== numericSeed
    || profile.calibration.sourceKey !== collection.sourceKey) return unavailable('invalid-profile');
  let effective = applyFirstSeedCalibration(source, profile.calibration), reason = 'published';
  if (!effective) {
    const calibration = responseCalibration(source, profile, team, numericSeed);
    if (!calibration) return unavailable('outside-published-response');
    effective = applyFirstSeedCalibration(source, calibration); reason = 'published-quantile';
  }
  if (!effective) return unavailable('invalid-profile');
  // A new title price invalidates only the postseason plan. An updated bye
  // adjustment may also change which postseason brackets have to be priced.
  if (profile.titleCalibration) {
    effective = applyTitleCalibration(effective, profile.titleCalibration, { team, seed: numericSeed }) || effective;
  }
  let wrapper = profile.baseline;
  if (wrapper?.shared === true) wrapper = wrapper.sourceKey === collection.baseline?.sourceKey
    && wrapper.seed === collection.baseline?.seed ? collection.baseline : null;
  const baseline = validateFirstSeedBaseline(effective, wrapper, { seed: numericSeed });
  return { data: effective, baseline, matched: true, reason };
}
