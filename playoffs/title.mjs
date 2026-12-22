/** Super Bowl price selection and replay. No simulations on the main thread. */
import { futureIdentity } from './futures.mjs?v=20261219-exchanges';
import { snapshotKey } from './simulation-inputs.mjs?v=20261222-league';

export const TITLE_VERSION = 3;
export const TITLE_SAMPLES = 20000;
export const TITLE_VALIDATION_SEED = 0x43d77e93;

/** Freshness is assigned per contract by the snapshot builder or applyFuturesQuotes. */
export function titleQuote(data, team) {
  const futures = data?.futures;
  if (futures?.schemaVersion !== 1 || futures.season !== data.season || !Array.isArray(futures.quotes)) return null;
  const quotes = futures.quotes.filter(q => q?.teamId === team && q.metric === 'champion');
  if (quotes.length !== 1) return null;
  const q = quotes[0], id = futureIdentity(q.ticker, q.eventTicker, data.season);
  if (!id || id.teamId !== team || id.seriesTicker !== 'KXSB'
    || (q.seriesTicker != null && q.seriesTicker !== id.seriesTicker) || q.status !== 'active' || q.stale
    || ![q.yesBid, q.yesAsk, q.probability].every(Number.isFinite)
    || q.yesBid <= 0 || q.yesAsk >= 1 || q.yesAsk < q.yesBid
    || Math.abs(q.probability - (q.yesBid + q.yesAsk) / 2) > 1e-9) return null;
  return q;
}

/** All eligible midpoints in stable team order, independent of the current view. */
export function titleMarkets(data) {
  return (data?.teams ?? []).map(t => titleQuote(data, t.id)).filter(Boolean)
    .sort((a, b) => a.teamId.localeCompare(b.teamId));
}

export function titleCalibrationKey(data) {
  const markets = titleMarkets(data);
  return markets.length ? JSON.stringify(markets.map(q => [q.teamId, q.probability])) : 'none';
}

export function titleDiagnostic(data, team) {
  const fit = data?.model?.titleCalibration;
  return fit?.teams?.[team] ?? (fit?.focusTeam === team ? fit : null);
}

export function withoutTitleCalibration(data) {
  if (!data.model?.titleCalibration) return data;
  const model = { ...data.model };
  delete model.titleCalibration;
  return { ...data, model };
}

export function titleMarketAnchor(data, team) {
  const fit = titleDiagnostic(data, team);
  if (!fit || !['accepted', 'aligned'].includes(fit.status)) return null;
  const key = data.model.titleCalibration.key;
  if (key && key !== titleCalibrationKey(data)) return null;
  const quote = titleQuote(data, team);
  return quote && quote.probability === fit.target ? quote : null;
}

// Allow for Monte Carlo error in both the sample used to fit and the independent check.
export function titleTolerance(target) {
  return Math.max(.0015, 3 * Math.sqrt(2 * target * (1 - target) / TITLE_SAMPLES));
}

const probability = p => Number.isFinite(p) && p >= 0 && p <= 1;

function validObservation(row, seed) {
  const { training, validation, target, pointOffset } = row;
  if (!Number.isFinite(pointOffset) || training?.samples !== TITLE_SAMPLES
    || training.attemptedOffset !== pointOffset || !probability(training.sourceProbability)
    || !probability(training.probability) || training.residual !== training.probability - target
    || validation?.samples !== TITLE_SAMPLES || validation.seed !== ((seed ^ TITLE_VALIDATION_SEED) >>> 0)
    || !probability(validation.sourceProbability) || !probability(validation.probability)
    || validation.residual !== validation.probability - target
    || validation.passed !== (Math.abs(validation.probability - target) <= titleTolerance(target))) return false;
  if (row.status === 'infeasible') return pointOffset === 0 && training.goal == null;
  if (training.probability !== Math.round(target * TITLE_SAMPLES) / TITLE_SAMPLES) {
    return row.status === 'approximate';
  }
  return row.status === (pointOffset ? 'accepted' : 'aligned');
}

/** The source key includes the fitted regular season, before any postseason adjustment. */
export function applyTitleCalibration(data, fit, { seed = 20261205 } = {}) {
  const source = withoutTitleCalibration(data), markets = titleMarkets(source);
  if (!fit || !markets.length || fit.version !== TITLE_VERSION || fit.seed !== (seed >>> 0)
    || fit.sourceKey !== snapshotKey(source) || fit.key !== titleCalibrationKey(source)) return null;
  if (markets.length === 1) {
    const quote = markets[0];
    if (fit.focusTeam !== quote.teamId || fit.target !== quote.probability || fit.offsets || fit.teams) return null;
    if (fit.status === 'infeasible') {
      if (fit.pointOffset !== 0 || fit.training?.attemptedOffset !== null) return null;
    } else if (!['accepted', 'aligned'].includes(fit.status) || !validObservation(fit, fit.seed)) return null;
  } else {
    if (!fit.offsets || !fit.teams || fit.focusTeam || Object.keys(fit.offsets).length !== markets.length
      || Object.keys(fit.teams).length !== markets.length
      || fit.status !== (Object.values(fit.offsets).some(Boolean) ? 'accepted' : 'aligned')) return null;
    for (const { teamId, probability: target } of markets) {
      const row = fit.teams[teamId];
      if (row?.target !== target || row.pointOffset !== fit.offsets[teamId]
        || !validObservation(row, fit.seed) || !probability(row.training.ceiling)
        || (row.status === 'infeasible' ? row.training.ceiling >= target
          : !Number.isFinite(row.training.goal) || row.training.goal < 0 || row.training.goal > row.training.ceiling + .5 / TITLE_SAMPLES)) return null;
    }
  }
  return { ...source, model: { ...source.model, titleCalibration: fit } };
}
