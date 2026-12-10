/** Confirmed results determine rollover; saved selections and snapshot labels can lag. */
export function selectableWeeks(data) {
  const weeks = [...new Set(data.games.map(game => game.week))].sort((a, b) => a - b);
  const unfinished = data.games.filter(game => game.status !== 'final').map(game => game.week);
  const current = unfinished.length ? Math.min(...unfinished) : weeks.at(-1) ?? data.currentWeek ?? 18;
  return weeks.length ? weeks.filter(week => week >= current) : [current];
}

/** Keep deliberate future selections, but never restore a completed past week. */
export function selectedWeek(data, requested) {
  const weeks = selectableWeeks(data);
  return weeks.includes(requested) ? requested : weeks[0];
}
