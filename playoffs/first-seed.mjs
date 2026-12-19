/** Instant published No. 1 plans: no simulation, fitting or clinch search runs here. */
import { titleQuote, applyTitleCalibration, withoutTitleCalibration } from './title.mjs?v=20261219-title';
import { marketQuotes } from './seed-consensus.mjs?v=20261214-seed-consensus';
import { snapshotKey, normalCDF } from './simulation-inputs.mjs?v=20261219-title';

export const FIRST_SEED_CALIBRATION_VERSION = 1;
export const FIRST_SEED_PROFILE_VERSION = 1;
const MAX_OFFSET = 5;
const DEFAULT_SEED = 20261205;
const INFERRED = new Set(['rating', 'market-calibrated-rating']);
const STATUSES = new Set(['accepted', 'aligned', 'no-quote', 'no-eligible-games', 'mathematical', 'bounded', 'validation-failed']);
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
    && finite(entry.fitted.homeMargin);
}

/** Remove only our still-identifiable numeric overlay, never a newer market/result. */
export function sourceFirstSeedSnapshot(data) {
  data = withoutTitleCalibration(data);
  const calibration = data?.model?.firstSeedCalibration;
  if (!calibration) return data;
  const adjustments = new Map(calibration.version === FIRST_SEED_CALIBRATION_VERSION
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

function impliedMargin(game, sigma) {
  if (finite(game.homeMargin) && Math.abs(normalCDF(game.homeMargin / sigma) - game.homeWinProbability) < 1e-8)
    return game.homeMargin;
  // Invert the engine's own CDF so a zero offset is exactly the current model,
  // including inferred games whose stored margin and probability differ.
  let low = -10, high = 10;
  for (let iteration = 0; iteration < 60; iteration++) {
    const middle = (low + high) / 2;
    if (normalCDF(middle) < game.homeWinProbability) low = middle; else high = middle;
  }
  return (low + high) / 2 * sigma;
}

export function firstSeedCandidates(source, team) {
  const sigma = Math.max(.1, source.model?.spreadSigma || 13.5);
  const games = source.games.filter(game => eligible(game, team) && game.homeWinProbability > 0 && game.homeWinProbability < 1);
  const margins = new Map(games.map(game => [game.id, impliedMargin(game, sigma)]));
  return { games, at(pointOffset) {
    if (pointOffset === 0) return { data: source, gameAdjustments: [] };
    const gameAdjustments = [];
    const changed = source.games.map(game => {
      if (!margins.has(game.id)) return game;
      const homeMargin = margins.get(game.id) + (game.home === team ? pointOffset : -pointOffset);
      const homeWinProbability = normalCDF(homeMargin / sigma);
      const original = Object.fromEntries(FIELDS.filter(field => Object.hasOwn(game, field)).map(field => [field, game[field]]));
      const fitted = { homeWinProbability, homeMargin };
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
      || !finite(calibration.pointOffset) || Math.abs(calibration.pointOffset) > MAX_OFFSET) return null;
  const quote = firstSeedQuote(source, calibration.focusTeam);
  if (calibration.target !== (quote?.probability ?? null)) return null;
  const applied = calibration.status === 'accepted';
  if (!applied && calibration.pointOffset !== 0) return null;
  const candidate = firstSeedCandidates(source, calibration.focusTeam).at(applied ? calibration.pointOffset : 0);
  if (!sameAdjustments(calibration.gameAdjustments, candidate.gameAdjustments)
    || !Array.isArray(calibration.changedGameIds)
    || JSON.stringify([...calibration.changedGameIds].sort()) !== JSON.stringify(candidate.gameAdjustments.map(entry => entry.gameId).sort())) return null;
  return { ...candidate.data, model: { ...source.model, firstSeedCalibration: {
    ...calibration, quote: quote ? { ...quote } : null,
  } } };
}

/** Validate actual raw samples, never synthesize counts from an interpolated forecast. */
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

/** A conservative linear-interpolation bound, separate from Monte Carlo uncertainty. */
export function firstSeedResponseSpan(data, team) {
  const count = data.games.filter(game => eligible(game, team) && game.homeWinProbability > 0 && game.homeWinProbability < 1).length;
  const sigma = Math.max(.1, data.model?.spreadSigma || 13.5);
  // For any bounded outcome of independent games: |dP/dp_i|<=1 and
  // |d²P/dp_i dp_j|<=2. Gaussian derivatives are bounded by.4/sigma
  // and.25/sigma². Linear interpolation adds at most max|f''| h²/8.
  const curvature = (.25 * count + .32 * count * Math.max(0, count - 1)) / sigma ** 2;
  return { span: curvature ? Math.min(1, Math.sqrt(8 * .0015 / curvature)) : 0,
    curvature, interpolationTolerance: .0015 };
}

function responseCalibration(source, profile, team, seed) {
  const previous = profile.calibration, response = profile.response, quote = firstSeedQuote(source, team);
  if (!quote || !['accepted', 'aligned'].includes(previous?.status) || !previous.validation?.passed
    || response?.version !== FIRST_SEED_PROFILE_VERSION || response.sourceKey !== snapshotKey(source)
    || response.focusTeam !== team || response.seed !== seed || response.anchorKey !== previous.key
    || !Array.isArray(response.points) || response.points.length < 2 || response.points.length > 12) return null;
  // Reconstruct the original quote identity to verify eligibility as well as
  // probabilities. A newly posted direct quote must never inherit an old fit.
  const priorQuoteSource = { ...source, futures: { ...source.futures, seedMarkets: undefined,
    quotes: source.futures.quotes.filter(row => row.teamId !== team || !['bye', 'seed1', 'seedLe1'].includes(row.metric))
      .concat(previous.quote ? [previous.quote] : []) } };
  if (!applyFirstSeedCalibration(priorQuoteSource, previous)) return null;
  const limits = firstSeedResponseSpan(source, team), points = response.points;
  if (points.some((point, index) => !finite(point.pointOffset) || Math.abs(point.pointOffset) > MAX_OFFSET
    || !probability(point.probability) || point.samples !== 20000
    || index && (point.pointOffset <= points[index - 1].pointOffset || point.probability < points[index - 1].probability
      || point.pointOffset - points[index - 1].pointOffset > limits.span + 1e-9))) return null;
  const target = quote.probability;
  if (target < points[0].probability || target > points.at(-1).probability) return null;
  const upperIndex = points.findIndex(point => point.probability >= target);
  const upper = points[upperIndex], lower = points[Math.max(0, upperIndex - 1)];
  const fraction = upper.probability === lower.probability ? 0 : (target - lower.probability) / (upper.probability - lower.probability);
  const pointOffset = lower.pointOffset + fraction * (upper.pointOffset - lower.pointOffset);
  const candidate = firstSeedCandidates(source, team).at(pointOffset);
  return { ...previous, key: firstSeedCalibrationKey(source, { team, seed }), target, quote: { ...quote },
    pointOffset, status: pointOffset === 0 ? 'aligned' : 'accepted', method: 'published-interpolation',
    training: null, validation: null,
    publishedValidation: previous.validation,
    responseInterpolation: { lower, upper, interpolationTolerance: limits.interpolationTolerance,
      samplingMethod: 'Published common-random-number response; no new simulation validation.' },
    gameAdjustments: candidate.gameAdjustments, changedGameIds: candidate.gameAdjustments.map(entry => entry.gameId) };
}

/** Instant exact-plan replay or interpolation strictly within a published curve. */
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
    effective = applyFirstSeedCalibration(source, calibration); reason = 'interpolated';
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
