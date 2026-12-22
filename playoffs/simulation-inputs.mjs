/** Pure numeric helpers shared by simulation and instant published-plan replay. */
export const SIMULATION_VERSION = '3';

// A posted line or live update takes priority even when the numeric price has not changed.
export function isInferredMatchup(game) {
  const inferred = source => source === 'rating' || source === 'market-calibrated-rating';
  return (game.status === 'scheduled' || game.status == null) && inferred(game.probabilitySource)
    && game.homeWinProbability > 0 && game.homeWinProbability < 1 && Number.isFinite(game.homeWinProbability)
    && !['homeMoneyline', 'awayMoneyline', 'postedHomeMargin'].some(field => Number.isFinite(game[field]))
    && !game.live?.available && !['kalshi', 'espn'].includes(game.live?.source)
    && (!game.live?.pregame?.probabilitySource || inferred(game.live.pregame.probabilitySource));
}

function canonicalJSON(value) {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

export function fingerprint(value) {
  const text = canonicalJSON(value);
  let first = 0x811c9dc5, second = 0x9e3779b9;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca77);
    second ^= second >>> 13;
  }
  return `${text.length.toString(36)}-${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`;
}


/** Simulation inputs only: clocks and fetch timestamps must not discard samples. */
export function snapshotKey(data) {
  const title = data.model?.titleCalibration;
  const inputs = {
    postseasonOffsets: title?.status === 'accepted' ? title.offsets : undefined,
    postseasonOffset: title?.status === 'accepted' && title.pointOffset
      ? [title.focusTeam, title.pointOffset] : undefined,
    version: SIMULATION_VERSION, season: data.season,
    model: { homeFieldPoints: data.model?.homeFieldPoints, spreadSigma: data.model?.spreadSigma,
      tieProbability: data.model?.tieProbability,
      byeRestPoints: data.model?.byeRestPoints || undefined },
    teams: data.teams.map(team => ({ id: team.id, conference: team.conference,
      division: team.division, rating: team.rating })),
    games: data.games.map(game => ({ id: game.id, week: game.week, kickoff: game.kickoff,
      home: game.home, away: game.away, neutral: game.neutral, status: game.status,
      homeScore: game.homeScore, awayScore: game.awayScore,
      homeWinProbability: game.homeWinProbability, tieProbability: game.tieProbability,
      homeMargin: game.homeMargin,
      restEligible: data.model?.byeRestPoints && game.week === 18 && isInferredMatchup(game) ? true : undefined,
      liveScore: game.status === 'in_progress' && game.live
        ? [game.live.homeScore, game.live.awayScore] : undefined,
    })),
  };
  return `snapshot-v3-${fingerprint(inputs)}`;
}


/** Normal CDF; maximum absolute approximation error is below 8e-8. */
export function normalCDF(value) {
  if (value === Infinity) return 1;
  if (value === -Infinity) return 0;
  const x = Math.abs(value);
  const t = 1 / (1 + 0.2316419 * x);
  const tail = Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI) * t
    * (0.319381530 + t * (-0.356563782 + t * (1.781477937
      + t * (-1.821255978 + t * 1.330274429))));
  return value >= 0 ? 1 - tail : tail;
}

