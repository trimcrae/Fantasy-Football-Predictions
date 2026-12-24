/** Refresh the base season model without rolling back browser observations. */
import { applyFuturesQuotes } from './futures.mjs?v=20261219-exchanges';
import { FIRST_SEED_PROFILE_VERSION } from './first-seed.mjs?v=20261224-books';
import { snapshotKey } from './leverage.mjs?v=20261224-model-seed';

export const simulationFingerprint = snapshotKey;
const time = value => typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const probability = value => finite(value) && value >= 0 && value <= 1;
const market = game => ['kalshi', 'kalshi-live', 'espn-live'].includes(game.probabilitySource);
const probabilityFields = ['homeWinProbability', 'tieProbability', 'probabilitySource', 'probabilityAsOf', 'probabilityDetail'];
const scoreFields = ['eventId', 'homeScore', 'awayScore', 'period', 'clock', 'statusDetail', 'fetchedAt'];
const pickFields = (value, fields) => Object.fromEntries(fields.filter(field => value?.[field] !== undefined).map(field => [field, value[field]]));
const observed = game => time(game.probabilityAsOf || game.live?.probabilityAsOf || game.live?.quoteAsOf);

/** The refresh path must never accept a truncated or differently identified season. */
export function validateSeasonSnapshot(data) {
  if (data?.schemaVersion !== 1 || !Number.isInteger(data.season)
    || !Array.isArray(data.teams) || data.teams.length !== 32
    || !Array.isArray(data.games) || data.games.length !== 272) throw new Error('The refreshed season is incomplete.');
  const ids = new Set(), divisions = new Map();
  for (const team of data.teams) {
    if (typeof team.id !== 'string' || ids.has(team.id) || !['AFC', 'NFC'].includes(team.conference)
      || !['East', 'North', 'South', 'West'].includes(team.division) || !finite(team.rating)) throw new Error('The refreshed team model is invalid.');
    ids.add(team.id);
    const key = `${team.conference}:${team.division}`;
    divisions.set(key, (divisions.get(key) || 0) + 1);
  }
  if (divisions.size !== 8 || [...divisions.values()].some(count => count !== 4)
    || !finite(data.model?.homeFieldPoints) || !finite(data.model?.spreadSigma) || data.model.spreadSigma <= 0
    || !probability(data.model?.tieProbability)) throw new Error('The refreshed probability model is invalid.');
  const seen = new Set(), weeks = new Set(), totals = new Map([...ids].map(id => [id, 0]));
  for (const game of data.games) {
    if (!game.id || seen.has(game.id) || !ids.has(game.home) || !ids.has(game.away) || game.home === game.away
      || !Number.isInteger(game.week) || game.week < 1 || game.week > 18
      || !['final', 'scheduled', 'in_progress'].includes(game.status)) throw new Error('The refreshed schedule is invalid.');
    seen.add(game.id);
    for (const id of [game.home, game.away]) {
      const key = `${id}:${game.week}`;
      if (weeks.has(key)) throw new Error('The refreshed schedule repeats a team in one week.');
      weeks.add(key); totals.set(id, totals.get(id) + 1);
    }
    if (game.status === 'final' ? ![game.homeScore, game.awayScore].every(score => Number.isInteger(score) && score >= 0)
      : !probability(game.homeWinProbability) || !probability(game.tieProbability)) throw new Error('The refreshed game data is invalid.');
  }
  if ([...totals.values()].some(count => count !== 17)) throw new Error('The refreshed season does not contain every team’s 17 games.');
}

function mergeGame(previous, next) {
  if (previous.status === 'final') return previous;
  if (next.status === 'final') return next;
  const keepPrice = market(previous) && (!market(next)
    || (observed(previous) ?? -Infinity) > (observed(next) ?? -Infinity));
  let merged = { ...next, ...(keepPrice ? pickFields(previous, probabilityFields) : {}) };
  if (previous.live || next.live) {
    const currentScore = time(previous.live?.fetchedAt) ?? -Infinity;
    const nextScore = time(next.live?.fetchedAt) ?? -Infinity;
    const scores = previous.status === 'in_progress' && (next.status !== 'in_progress' || currentScore > nextScore)
      ? previous.live : next.live;
    merged.live = { ...previous.live, ...next.live, ...(keepPrice ? previous.live : {}),
      ...pickFields(scores, scoreFields) };
    // Save the updated fallback model even when a newer market quote wins.
    if (keepPrice) merged.live.pregame = next.live?.pregame || (!market(next)
      ? pickFields(next, probabilityFields) : previous.live?.pregame);
  }
  if (previous.status === 'in_progress') merged.status = 'in_progress';
  return merged;
}

/** A newer snapshot may improve the model; it cannot undo confirmed results. */
export function mergeSeasonSnapshot(current, incoming, { now = Date.now(), validateSnapshot } = {}) {
  const unchanged = diagnostic => ({ data: current, snapshotChanged: false, diagnostic: diagnostic || null });
  if (!incoming) return unchanged();
  try {
    validateSeasonSnapshot(incoming);
    validateSnapshot?.(incoming);
    if (incoming.season !== current.season) throw new Error('The refreshed snapshot belongs to another season.');
    const generated = time(incoming.generatedAt), previous = time(current.generatedAt);
    if (generated === null || generated > now + 60000) throw new Error('The refreshed snapshot timestamp is invalid.');
    if (previous !== null && generated <= previous) {
      // A build can publish saved calibration for this exact snapshot without
      // pretending its schedule or market observations were fetched again.
      const profiles = incoming.model?.firstSeedProfiles;
      const published = time(profiles?.generatedAt);
      const oldPublication = time(current.model?.firstSeedProfiles?.generatedAt);
      const newerProfiles = generated === previous && profiles?.version === FIRST_SEED_PROFILE_VERSION && published !== null
        && published <= now + 60000 && published > (oldPublication ?? -Infinity)
        && profiles.sourceKey === snapshotKey(incoming)
        && profiles.sourceKey === snapshotKey(current);
      if (!newerProfiles) return unchanged();
      return { data: { ...current, model: { ...current.model, firstSeedProfiles: profiles } },
        snapshotChanged: true, diagnostic: null };
    }
    const teams = new Map(incoming.teams.map(team => [team.id, team]));
    const games = new Map(incoming.games.map(game => [game.id, game]));
    if (current.teams.some(team => !teams.has(team.id)) || current.games.some(game => {
      const next = games.get(game.id);
      return !next || next.home !== game.home || next.away !== game.away;
    })) throw new Error('The refreshed schedule does not match this season’s game identities.');
    const updated = { ...incoming,
      teams: current.teams.map(team => teams.get(team.id)),
      games: current.games.map(game => mergeGame(game, games.get(game.id))),
      futures: current.futures,
      ...(current.liveAsOf ? { liveAsOf: current.liveAsOf } : {}) };
    const merged = applyFuturesQuotes(updated, { futures: incoming.futures }, { now, allowStaleIncoming: true }).data;
    return { data: merged, snapshotChanged: true, diagnostic: null };
  } catch (error) {
    return unchanged(error instanceof Error ? error.message : String(error));
  }
}
