import { probabilityInterval } from './precision.mjs?v=20261205-precomputed-paths';

const validProbability = value => Number.isFinite(value) && value >= 0 && value <= 1;
const withSuffix = (value, suffix, unit) => `${value}${suffix ? unit : ''}`;
const lowerWhole = value => Math.floor(value + 1e-10);
const upperWhole = value => Math.ceil(value - 1e-10);
const signedWhole = value => value < 0 ? `−${Math.abs(value)}` : value > 0 ? `+${value}` : '0';

/** Whole percentages; a finite simulation never establishes an exact 0 or 100. */
export function formatPercent(value, { samples = 0, interval = null, suffix = true, exact = false } = {}) {
  if (!validProbability(value)) return '—';
  let text;
  if (exact && (value === 0 || value === 1)) text = String(value * 100);
  else if ((interval || samples > 0) && (value === 0 || value === 1)) {
    const bounds = interval || probabilityInterval(value, samples);
    if (!bounds || !validProbability(bounds.low) || !validProbability(bounds.high)) return '—';
    text = value === 0 ? `<${Math.max(1, upperWhole(bounds.high * 100))}`
      : `>${Math.min(99, lowerWhole(bounds.low * 100))}`;
  } else if (value < .01) text = '<1';
  else if (value > .99) text = '>99';
  else text = String(Math.round(value * 100));
  return withSuffix(text, suffix, '%');
}

/** Round interval endpoints outward, so display rounding never narrows a range. */
export function formatPercentInterval(interval) {
  if (!interval || !validProbability(interval.low) || !validProbability(interval.high)
    || interval.low > interval.high) return '—';
  if (interval.high < .01) return '<1%';
  if (interval.low > .99) return '>99%';
  const low = lowerWhole(interval.low * 100), high = upperWhole(interval.high * 100);
  return low === high ? `about ${low}%` : `${low}–${high}%`;
}

/** Input is a probability difference, so .12 means twelve percentage points. */
export function formatPoints(value, { signed = true, suffix = true } = {}) {
  if (!Number.isFinite(value)) return '—';
  const magnitude = Math.abs(value * 100);
  const amount = magnitude > 0 && magnitude < 1 ? '<1' : String(Math.round(magnitude));
  const sign = value === 0 ? '' : value < 0 ? '−' : signed ? '+' : '';
  return withSuffix(`${sign}${amount}`, suffix, ' pp');
}

export function formatPointsInterval(interval) {
  if (!interval || !Number.isFinite(interval.low) || !Number.isFinite(interval.high)
    || interval.low > interval.high) return '—';
  const low = lowerWhole(interval.low * 100), high = upperWhole(interval.high * 100);
  return low === high ? `about ${signedWhole(low)} pp` : `${signedWhole(low)} to ${signedWhole(high)} pp`;
}

/** An integer denominator keeps tiny exact model likelihoods useful on phones. */
export function formatOneIn(value) {
  if (!(value > 0 && value < .01)) return '';
  const denominator = 1 / value;
  const label = Number.isFinite(denominator)
    ? new Intl.NumberFormat('en-US', { maximumSignificantDigits: 3, maximumFractionDigits: 0 }).format(denominator)
    : `10^${Math.ceil(-Math.log10(value))}`;
  return `About 1 in ${label}`;
}

export function formatLikelihood(value) {
  if (value === 0) return '0% in model';
  const percent = formatPercent(value, { exact: true });
  const odds = formatOneIn(value);
  return odds ? `${percent} (${odds.toLowerCase()})` : percent;
}

/** Provider descriptions can contain percentages even when the UI uses helpers. */
export function formatPercentText(text) {
  return String(text ?? '').replace(/([<>≤≥]\s*)?(\d+\.\d+)\s*%/g, (match, bound, number) => {
    const value = Number(number);
    if (value > 100) return match;
    if (bound) return `${bound.trim()}${/[<≤]/.test(bound) ? upperWhole(value) : lowerWhole(value)}%`;
    return formatPercent(value / 100);
  });
}
