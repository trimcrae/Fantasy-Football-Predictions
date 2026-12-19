/** Super Bowl price selection and replay. No simulations on the main thread. */
import { futureIdentity } from './futures.mjs?v=20261214-seed-consensus';
import { snapshotKey } from './simulation-inputs.mjs?v=20261219-title';

export const TITLE_VERSION = 1;
export const TITLE_OFFSET_LIMIT = 5;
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

export function withoutTitleCalibration(data) {
  if (!data.model?.titleCalibration) return data;
  const model = { ...data.model };
  delete model.titleCalibration;
  return { ...data, model };
}

export function titleMarketAnchor(data, team) {
  const fit = data?.model?.titleCalibration;
  if (!fit || fit.focusTeam !== team || !['accepted', 'aligned'].includes(fit.status)) return null;
  const quote = titleQuote(data, team);
  return quote && quote.probability === fit.target ? quote : null;
}

// Allow for Monte Carlo error in both the sample used to fit and the independent check.
export function titleTolerance(target) {
  return Math.max(.0015, 3 * Math.sqrt(2 * target * (1 - target) / TITLE_SAMPLES));
}

/** The source key includes the fitted regular season, before any postseason adjustment. */
export function applyTitleCalibration(data, fit, { team, seed }) {
  const source = withoutTitleCalibration(data), quote = titleQuote(source, team);
  if (!fit || !quote || fit.version !== TITLE_VERSION || fit.focusTeam !== team || fit.seed !== (seed >>> 0)
    || fit.sourceKey !== snapshotKey(source) || fit.target !== quote.probability
    || !Number.isFinite(fit.pointOffset) || Math.abs(fit.pointOffset) > TITLE_OFFSET_LIMIT) return null;
  if (fit.status !== 'accepted' && fit.pointOffset !== 0) return null;
  if (fit.status === 'accepted' || fit.status === 'aligned') {
    const { training, validation } = fit;
    if (training?.samples !== TITLE_SAMPLES || training.attemptedOffset !== fit.pointOffset
      || !Number.isFinite(training.probability)
      || Math.abs(training.probability - fit.target) > 1 / TITLE_SAMPLES
      || validation?.samples !== TITLE_SAMPLES || validation.seed !== ((fit.seed ^ TITLE_VALIDATION_SEED) >>> 0)
      || !validation.passed || !Number.isFinite(validation.probability)
      || Math.abs(validation.probability - fit.target) > titleTolerance(fit.target)) return null;
  } else if (!['bounded', 'validation-failed'].includes(fit.status)) return null;
  return { ...source, model: { ...source.model, titleCalibration: fit } };
}
