/** Spreads are available on both exchanges, unlike comparable order depth.
 * A spread over two cents leaves more than a penny either side of the midpoint. */
export function quoteRange(quote) {
  const { yesBid: lower, yesAsk: upper, probability } = quote;
  return Number.isFinite(lower) && Number.isFinite(upper) && lower >= 0 && upper <= 1
    && upper - lower > .02 + 1e-10 && Math.abs(probability - (lower + upper) / 2) < 1e-9
    ? { lower, upper } : null;
}

/** Signed error to the nearest acceptable price. Never round to display precision. */
export function quoteResidual(quote, p) {
  const range = quoteRange(quote);
  return range ? p - Math.max(range.lower, Math.min(range.upper, p)) : p - quote.probability;
}
