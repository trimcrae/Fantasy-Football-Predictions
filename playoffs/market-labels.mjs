import { quoteRange } from './quote-range.mjs?v=20261224-range';

/** Source attribution for a direct quote or a weighted No. 1 seed market. */
export function marketName(quote) {
  const sources = quote?.marketSources;
  return sources?.length > 1 ? 'Market average' : sources?.[0]?.name || 'Kalshi';
}

export function quoteLabel(quote) {
  if (quote?.marketSources?.length > 1) return 'Market average';
  return `${marketName(quote)} quote`;
}

export function anchorLabel(quote) {
  return quote?.marketSources?.length > 1 ? 'Market-anchored' : `${marketName(quote)}-anchored`;
}

const domains = new Set(['kalshi.com', 'www.kalshi.com', 'polymarket.com', 'www.polymarket.com']);
export function marketUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && domains.has(url.hostname) && !url.port && !url.username && !url.password) return url.href;
  } catch { /* A missing or malformed link leaves the price visible. */ }
  return null;
}

const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 });
const timestamp = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric',
  minute: '2-digit', timeZone: 'America/New_York', timeZoneName: 'short' });
const cents = value => Number((100 * value).toFixed(2));

export function rangeLabel(quote) {
  const range = quote && quoteRange(quote);
  return range ? `${cents(range.lower)}–${cents(range.upper)}%` : '';
}

/** Shared by the Paths help drawer and the simulator's source list. */
export function firstSeedDetails(quote, escape) {
  if (!quote?.marketSources?.length) return '';
  const heading = `${quote.teamId} #1 seed · ${quoteLabel(quote)} ${percent.format(quote.probability)}`;
  const range = rangeLabel(quote);
  const rows = quote.marketSources.map(source => {
    const href = marketUrl(source.url), name = escape(source.name);
    const label = href ? `<a href="${escape(href)}" target="_blank" rel="noopener noreferrer">${name}</a>` : name;
    const price = Number.isFinite(source.bid) && Number.isFinite(source.ask)
      ? ` · ${cents(source.bid)}–${cents(source.ask)}¢ bid–ask`
      : '';
    const time = Date.parse(source.quoteAsOf);
    return `${label} ${percent.format(source.probability)} · ${percent.format(source.weight)} weight${price}${Number.isFinite(time) ? ` · ${timestamp.format(time)}` : ''}`;
  });
  return `<strong>${escape(heading)}</strong>${range ? ` · Range ${range}` : ''}<br>${rows.join('<br>')}`;
}
