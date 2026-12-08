/**
 * Conservative proofs, independent of prices and Monte Carlo samples.
 * NFL rules: https://www.nfl.com/standings/tie-breaking-procedures
 * A missing certificate means unknown, never evidence of elimination.
 */
import { rankSeason } from './engine.mjs?v=20261207-first-seed-precomputed';

export const CLINCH_VERSION = 3;
const cache = new WeakMap();
const less = (a, b) => a.units * b.games < b.units * a.games;
const equal = (a, b) => a.units * b.games === b.units * a.games;
const proof = (probability, reason) => Object.freeze({ probability, source: 'mathematical', exact: true,
  interval: null, effectiveSamples: null, reason, proofVersion: CLINCH_VERSION });

function prepare(data, picks) {
  // A missing schedule must not turn an apparently insurmountable lead into a
  // false clinch. The product is the modern 32-team, 17-game NFL regular season.
  if (!Array.isArray(data?.teams) || data.teams.length !== 32 || !Array.isArray(data.games)
    || !Number.isInteger(data.season) || data.season < 2021) return null;
  const teams = data.teams, byId = new Map(teams.map((team, index) => [team.id, index]));
  const divisions = new Map(), conferences = new Map(), ids = new Set();
  const schedule = teams.map(() => []), base = teams.map(() => ({ units: 0, games: 17, open: 0 }));
  const fixed = new Map(), games = [];
  for (let id = 0; id < teams.length; id++) {
    const team = teams[id], division = `${team.conference}:${team.division}`;
    if (!team.id || !team.conference || !team.division) return null;
    if (!divisions.has(division)) divisions.set(division, []);
    divisions.get(division).push(id);
    if (!conferences.has(team.conference)) conferences.set(team.conference, []);
    conferences.get(team.conference).push(id);
  }
  if (byId.size !== 32 || conferences.size !== 2 || divisions.size !== 8
    || [...conferences.values()].some(group => group.length !== 16)
    || [...divisions.values()].some(group => group.length !== 4)) return null;
  for (const source of data.games) {
    const home = byId.get(source.home), away = byId.get(source.away);
    if (!source.id || ids.has(source.id) || home === undefined || away === undefined || home === away) return null;
    ids.add(source.id);
    const game = { id: source.id, home, away };
    games.push(game); schedule[home].push(game); schedule[away].push(game);
    let outcome;
    if (source.status === 'final') {
      if (!Number.isFinite(source.homeScore) || !Number.isFinite(source.awayScore)
        || source.homeScore < 0 || source.awayScore < 0) return null;
      outcome = Math.sign(source.homeScore - source.awayScore);
    } else if (Object.hasOwn(picks, source.id)) {
      const pick = picks[source.id];
      if (![source.home, source.away, 'tie'].includes(pick)) return null;
      outcome = pick === 'tie' ? 0 : pick === source.home ? 1 : -1;
    }
    if (outcome === undefined) { base[home].open++; base[away].open++; }
    else {
      fixed.set(game.id, outcome);
      base[home].units += outcome + 1; base[away].units += 1 - outcome;
    }
  }
  if (schedule.some(games => games.length !== 17)) return null;
  return { teams, divisions, conferences, games, schedule, fixed, base,
    minimum: base.map(row => ({ units: row.units, games: row.games })),
    maximum: base.map(row => ({ units: row.units + 2 * row.open, games: row.games })) };
}

function tiedWinner(context, ids, outcomes, type) {
  // In the critical tie, the followed team loses every open game and each
  // rival wins every open game. Every participant's early tiebreak record is
  // therefore known, even while unrelated games remain unresolved.
  const { teams, schedule } = context;
  const record = (id, opponents) => {
    let units = 0, games = 0;
    for (const game of schedule[id]) {
      const other = game.home === id ? game.away : game.home;
      if (!opponents(other)) continue;
      const outcome = outcomes.get(game.id);
      if (outcome === undefined) return null;
      units += game.home === id ? outcome + 1 : 1 - outcome; games++;
    }
    return games ? { units, games } : null;
  };
  const best = (group, metric) => {
    const values = group.map(metric);
    if (values.some(value => !value)) return group;
    let maximum = values[0];
    for (const value of values) if (less(maximum, value)) maximum = value;
    return group.filter((_, index) => equal(values[index], maximum));
  };
  function winner(group) {
    if (group.length === 1) return group[0];
    let next = group;
    if (type === 'division' || group.length === 2) {
      next = best(group, id => record(id, other => group.includes(other)));
    } else {
      const sweeper = group.find(id => group.every(other => {
        if (other === id) return true;
        const result = record(id, opponent => opponent === other);
        return result && result.units === 2 * result.games;
      }));
      if (sweeper !== undefined) return sweeper;
      next = group.filter(id => !group.every(other => {
        if (other === id) return true;
        const result = record(id, opponent => opponent === other);
        return result && result.units === 0;
      }));
    }
    if (next.length < group.length) return winner(next);
    const common = new Set(schedule[group[0]].map(game => game.home === group[0] ? game.away : game.home));
    for (const id of group.slice(1)) for (const other of common)
      if (!schedule[id].some(game => (game.home === id ? game.away : game.home) === other)) common.delete(other);
    const division = id => record(id, other => teams[other].conference === teams[id].conference && teams[other].division === teams[id].division);
    const conference = id => record(id, other => teams[other].conference === teams[id].conference);
    const commonRecord = id => {
      const value = record(id, other => common.has(other));
      return value && (type === 'division' || value.games >= 4) ? value : null;
    };
    const criteria = type === 'division' ? [division, commonRecord, conference] : [conference, commonRecord];
    for (const metric of criteria) {
      next = best(group, metric);
      if (next.length < group.length) return winner(next);
    }
    // Strength of victory/schedule and future scoring can depend on unrelated
    // outcomes. Do not guess or call the simulator's deep-tiebreak fallback.
    return null;
  }
  return winner(ids);
}

function guaranteedTop(context, target, pool, type) {
  const floor = context.minimum[target];
  const threats = pool.filter(id => id !== target && !less(context.maximum[id], floor));
  if (!threats.length) return 'record-bound';
  if (threats.some(id => !equal(context.maximum[id], floor)) || threats.length > 10) return null;
  // Prove every potential co-tied subset. Extra infeasible subsets can only
  // make this conservative; direct conflicts between required wins are skipped.
  for (let mask = 1; mask < 2 ** threats.length; mask++) {
    const tied = threats.filter((_, index) => mask & 2 ** index);
    if (type === 'conference') {
      const divisions = tied.map(id => context.teams[id].division);
      if (new Set(divisions).size !== divisions.length) continue;
    }
    const outcomes = new Map(context.fixed);
    let possible = true;
    for (const id of [target, ...tied]) for (const game of context.schedule[id]) {
      if (context.fixed.has(game.id)) continue;
      const outcome = (game.home === id ? 1 : -1) * (id === target ? -1 : 1);
      if (outcomes.has(game.id) && outcomes.get(game.id) !== outcome) { possible = false; break; }
      outcomes.set(game.id, outcome);
    }
    if (possible && tiedWinner(context, [target, ...tied], outcomes, type) !== target) return null;
  }
  return 'record-and-tiebreak-bound';
}

function augment(row) {
  const add = (metric, probability, reason) => { row[metric] ||= proof(probability, reason); };
  if (row.bye?.probability === 1) { add('division', 1, row.bye.reason); add('playoff', 1, row.bye.reason); }
  if (row.division?.probability === 1) add('playoff', 1, row.division.reason);
  if (row.playoff?.probability === 0) {
    for (const metric of ['division', 'bye', 'conference', 'champion', 'hostConference']) add(metric, 0, row.playoff.reason);
  }
  if (row.division?.probability === 0) add('bye', 0, row.division.reason);
  if (row.playoff) add('out', 1 - row.playoff.probability, row.playoff.reason);
  for (const [metric, upperSeed] of [['bye', 1], ['division', 4], ['playoff', 7]]) if (row[metric]) {
    const { probability, reason } = row[metric];
    for (let seed = 1; seed <= 7; seed++) {
      if (probability === 0 && seed <= upperSeed || probability === 1 && seed > upperSeed) add(`seed${seed}`, 0, reason);
      if (probability === 0 && seed <= upperSeed || probability === 1 && seed >= upperSeed) add(`seedLe${seed}`, probability, reason);
    }
  }
  if (row.bye) add('seed1', row.bye.probability, row.bye.reason);
  // The lowest seed always visits the other finalist. A No. 1 seed still has
  // to win its divisional-round game, so seeding alone never proves hosting.
  if (row.seed7?.probability === 1) add('hostConference', 0, row.seed7.reason);
  return row;
}

/** Certified 0/1 outcomes for a complete modern NFL schedule and any legal picks. */
export function clinchedOutcomes(data, picks = {}) {
  if (!data || typeof data !== 'object' || !picks || typeof picks !== 'object') return {};
  const key = JSON.stringify(Object.entries(picks).sort(([a], [b]) => a.localeCompare(b)));
  if (!cache.has(data)) cache.set(data, new Map());
  const entries = cache.get(data);
  if (entries.has(key)) return entries.get(key);
  const context = prepare(data, picks), result = {};
  if (context) {
    const divisionProofs = context.teams.map((team, target) => guaranteedTop(context, target,
      context.divisions.get(`${team.conference}:${team.division}`), 'division'));
    for (let target = 0; target < context.teams.length; target++) {
      const team = context.teams[target], row = {};
      const division = context.divisions.get(`${team.conference}:${team.division}`);
      const conference = context.conferences.get(team.conference);
      const divisionProof = divisionProofs[target];
      if (divisionProof) row.division = proof(1, divisionProof);
      else if (division.some(id => less(context.maximum[target], context.minimum[id]))) row.division = proof(0, 'record-bound');
      else {
        // A guaranteed champion also rules out every rival. Its certificate
        // may depend on a head-to-head sweep at an equal record, so a strictly
        // higher record alone is not a sufficient elimination check.
        const winner = division.find(id => id !== target && divisionProofs[id]);
        if (winner !== undefined) row.division = proof(0, divisionProofs[winner]);
      }
      if (row.division?.probability === 1) {
        const pool = conference.filter(id => context.teams[id].division !== team.division || id === target);
        const byeProof = guaranteedTop(context, target, pool, 'conference');
        if (byeProof) row.bye = proof(1, byeProof);
      }
      if (!row.bye && conference.some(id => less(context.maximum[target], context.minimum[id]))) row.bye = proof(0, 'record-bound');
      // If the team is not its division champion, each division can remove
      // one potential threat as its champion; at most two wildcard threats
      // guarantees one of three wildcard berths. Tied records count as threats.
      let maximumWildcardThreats = 0, minimumWildcardThreats = 0;
      for (const rivals of context.divisions.values()) {
        if (context.teams[rivals[0]].conference !== team.conference) continue;
        const possible = rivals.filter(id => id !== target && !less(context.maximum[id], context.minimum[target])).length;
        const certain = rivals.filter(id => id !== target && less(context.maximum[target], context.minimum[id])).length;
        maximumWildcardThreats += Math.max(0, possible - 1);
        minimumWildcardThreats += Math.max(0, certain - 1);
      }
      if (maximumWildcardThreats < 3) row.playoff = proof(1, 'wildcard-record-bound');
      else if (row.division?.probability === 0 && minimumWildcardThreats >= 3) row.playoff = proof(0, 'wildcard-record-bound');
      result[team.id] = augment(row);
    }
    if (context.fixed.size === context.games.length) {
      const ranking = rankSeason(data, picks);
      // A fallback in the other conference cannot change these seeds. Keep
      // the whole affected conference conservative: an unresolved division
      // representative can also change another club's wildcard tiebreak.
      const uncertainConferences = new Set(ranking.deepTiebreakConferences || context.conferences.keys());
      for (const standing of ranking.standings) {
        const conference = context.teams.find(team => team.id === standing.id).conference;
        if (ranking.deepTiebreak && uncertainConferences.has(conference)) continue;
        const row = result[standing.id];
        for (const [metric, probability] of [['playoff', Number(standing.seed !== null)], ['division', Number(standing.divisionRank === 1)], ['bye', Number(standing.seed === 1)]]) row[metric] = proof(probability, 'fully-determined-standings');
        for (let seed = 1; seed <= 7; seed++) {
          row[`seed${seed}`] = proof(Number(standing.seed === seed), 'fully-determined-standings');
          row[`seedLe${seed}`] = proof(Number(standing.seed !== null && standing.seed <= seed), 'fully-determined-standings');
        }
        augment(row);
      }
    }
  }
  for (const row of Object.values(result)) Object.freeze(row);
  Object.freeze(result); entries.set(key, result);
  while (entries.size > 256) entries.delete(entries.keys().next().value);
  return result;
}
