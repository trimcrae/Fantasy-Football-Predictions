// Each simulated season achieves the goal at or above its threshold.
export function countAt(sorted, shift) {
  let lo = 0, hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] <= shift) lo = mid + 1; else hi = mid;
  }
  return lo;
}

// Select a point between the two adjacent thresholds that give the requested
// number of successes. Infinite thresholds mean the outcome is already determined
// by the fixed game inputs and sampled results.
export function shiftForCount(sorted, count) {
  const lower = sorted[count - 1] ?? -Infinity, upper = sorted[count] ?? Infinity;
  if (lower <= 0 && upper > 0) return 0;
  if (lower >= upper) return null;
  // At the edge of the reachable range, take the nearest finite threshold
  // with enough separation to survive floating point inversion.
  if (lower === -Infinity) return upper - 1e-8;
  if (upper === Infinity) return lower + 1e-8;
  return (lower + upper) / 2;
}
