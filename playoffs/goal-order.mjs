/** Rank objectives by the biggest visible win/loss effect, with stable tie order. */
export function orderGoalsBySwing(rows, goals = ['playoff', 'division', 'bye', 'champion']) {
  const maximum = new Map(goals.map(goal => [goal, 0]));
  for (const row of rows || []) if (maximum.has(row.goal) && Number.isFinite(row.swing))
    maximum.set(row.goal, Math.max(maximum.get(row.goal), Math.abs(row.swing)));
  return [...goals].sort((a, b) => maximum.get(b) - maximum.get(a) || goals.indexOf(a) - goals.indexOf(b));
}

/** Use full initial cohorts, then leave the selected automatic goal stable. */
export function largestImpactGoal(result, { picks = {}, minimumSamples = 100, minimumSwing = .003 } = {}) {
  const rows = [];
  for (const impact of result?.impacts || []) {
    if (picks[impact.gameId] || impact.homeSamples < minimumSamples || impact.awaySamples < minimumSamples) continue;
    for (const [goal, suffix] of [['playoff', 'Playoff'], ['division', 'Division'], ['bye', 'Bye'], ['champion', 'Champion']]) {
      const home = impact[`home${suffix}`], away = impact[`away${suffix}`];
      if (Number.isFinite(home) && Number.isFinite(away)) rows.push({ goal, swing: home - away });
    }
  }
  if (!rows.some(row => Math.abs(row.swing) >= minimumSwing)) return null;
  return orderGoalsBySwing(rows)[0];
}
