import { normalCDF } from './simulation-inputs.mjs?v=20261219-title';
export { normalCDF } from './simulation-inputs.mjs?v=20261219-title';
/**
 * Seeded NFL season simulation for both the browser worker and Node.
 *
 * Record-based tiebreakers follow https://www.nfl.com/standings/tie-breaking-procedures
 * through strength of schedule. When every game is final, known scoring
 * criteria are also used. Future scores/touchdowns are not fabricated:
 * any remaining tie is resolved by a reproducible random order and reported.
 *
 * The NFL page's wild-card minimum of four common games is interpreted as
 * four games for EACH tied club, including repeat meetings with a common
 * opponent. Common opponents are intersected afresh whenever a tie narrows.
 * Some third-party implementations require four distinct opponents instead.
 */

const EPSILON = 1e-12;

function finite(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function probability(value, fallback) {
  return Math.max(0, Math.min(1, finite(value, fallback)));
}


/** Stateless draws keep each iteration/game aligned after a scenario changes. */
export function randomAt(seed, iteration, slot) {
  let x = (seed ^ Math.imul(iteration + 1, 0x9e3779b9)
    ^ Math.imul(slot + 1, 0x85ebca6b)) >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d);
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

function emptyState(n) {
  return {
    wins: new Uint16Array(n), losses: new Uint16Array(n), ties: new Uint16Array(n),
    games: new Uint16Array(n), units: new Uint16Array(n),
    divisionGames: new Uint16Array(n), divisionUnits: new Uint16Array(n),
    conferenceGames: new Uint16Array(n), conferenceUnits: new Uint16Array(n),
    counts: new Uint16Array(n * n), versus: new Uint16Array(n * n),
    victories: new Uint16Array(n * n),
    pointsFor: new Float64Array(n), pointsAgainst: new Float64Array(n),
    conferenceNetPoints: new Float64Array(n), netPointsVersus: new Float64Array(n * n),
    sov: new Float64Array(n).fill(NaN), sos: new Float64Array(n).fill(NaN),
  };
}

function cloneState(state) {
  const copy = Object.fromEntries(Object.entries(state).map(([key, value]) => [key, value.slice()]));
  // Opponents' final records change in each simulation, including records of
  // opponents beaten before today. Current-strength caches cannot be reused.
  copy.sov.fill(NaN);
  copy.sos.fill(NaN);
  return copy;
}

function applyResult(prepared, state, game, result) {
  const { home: h, away: a } = game;
  const n = prepared.n;
  const homeUnits = result === 1 ? 2 : result === 0 ? 1 : 0;
  const awayUnits = 2 - homeUnits;
  state.games[h]++;
  state.games[a]++;
  state.units[h] += homeUnits;
  state.units[a] += awayUnits;
  state.counts[h * n + a]++;
  state.counts[a * n + h]++;
  state.versus[h * n + a] += homeUnits;
  state.versus[a * n + h] += awayUnits;
  if (game.result !== null) {
    state.pointsFor[h] += game.homeScore;
    state.pointsAgainst[h] += game.awayScore;
    state.pointsFor[a] += game.awayScore;
    state.pointsAgainst[a] += game.homeScore;
    const margin = game.homeScore - game.awayScore;
    state.netPointsVersus[h * n + a] += margin;
    state.netPointsVersus[a * n + h] -= margin;
    if (prepared.teams[h].conference === prepared.teams[a].conference) {
      state.conferenceNetPoints[h] += margin;
      state.conferenceNetPoints[a] -= margin;
    }
  }
  if (result === 0) {
    state.ties[h]++;
    state.ties[a]++;
  } else {
    const winner = result === 1 ? h : a;
    const loser = result === 1 ? a : h;
    state.wins[winner]++;
    state.losses[loser]++;
    state.victories[winner * n + loser]++;
  }
  if (prepared.teams[h].conference === prepared.teams[a].conference) {
    state.conferenceGames[h]++;
    state.conferenceGames[a]++;
    state.conferenceUnits[h] += homeUnits;
    state.conferenceUnits[a] += awayUnits;
    if (prepared.teams[h].division === prepared.teams[a].division) {
      state.divisionGames[h]++;
      state.divisionGames[a]++;
      state.divisionUnits[h] += homeUnits;
      state.divisionUnits[a] += awayUnits;
    }
  }
}

function prepare(data) {
  if (!Array.isArray(data?.teams) || !data.teams.length || !Array.isArray(data.games)) {
    throw new Error('The simulator needs teams and a game schedule.');
  }
  const teams = data.teams.map(team => ({ ...team, rating: finite(team.rating, 0) }));
  const indexes = new Map();
  const divisions = new Map();
  const conferences = new Map();
  teams.forEach((team, index) => {
    if (!team.id || !team.conference || !team.division || indexes.has(team.id)) {
      throw new Error('Each team needs a unique ID, conference, and division.');
    }
    indexes.set(team.id, index);
    const division = `${team.conference} ${team.division}`;
    if (!divisions.has(division)) divisions.set(division, []);
    divisions.get(division).push(index);
    if (!conferences.has(team.conference)) conferences.set(team.conference, []);
    conferences.get(team.conference).push(index);
  });
  const homeField = finite(data.model?.homeFieldPoints, 1.5);
  const spreadSigma = Math.max(0.1, finite(data.model?.spreadSigma, 13.5));
  const tieProbability = probability(data.model?.tieProbability, 0.005);
  const gameIds = new Set();
  const games = data.games.map((game, index) => {
    const home = indexes.get(game.home);
    const away = indexes.get(game.away);
    if (!game.id || gameIds.has(game.id) || home === undefined || away === undefined || home === away) {
      throw new Error(`Invalid or duplicate game: ${game.id || index}.`);
    }
    gameIds.add(game.id);
    let result = null;
    if (game.status === 'final') {
      if (!Number.isFinite(game.homeScore) || !Number.isFinite(game.awayScore)
        || game.homeScore < 0 || game.awayScore < 0) {
        throw new Error(`Final game ${game.id} is missing valid scores.`);
      }
      result = Math.sign(game.homeScore - game.awayScore);
    }
    const margin = finite(game.homeMargin,
      teams[home].rating - teams[away].rating + (game.neutral ? 0 : homeField));
    return {
      id: game.id, index, home, away, result, homeScore: game.homeScore, awayScore: game.awayScore,
      homeProbability: probability(game.homeWinProbability, normalCDF(margin / spreadSigma)),
      tieProbability: probability(game.tieProbability, tieProbability),
    };
  });
  const prepared = { teams, n: teams.length, indexes, divisions, conferences, games,
    future: games.filter(game => game.result === null), homeField, spreadSigma };
  prepared.base = emptyState(prepared.n);
  games.forEach(game => {
    if (game.result !== null) applyResult(prepared, prepared.base, game, game.result);
  });
  prepared.postseason = new Float64Array(prepared.n * prepared.n);
  prepared.neutral = new Float64Array(prepared.n * prepared.n);
  // Apply the title fit only after every regular-season game has been priced.
  const title = data.model?.titleCalibration;
  const playoffRatings = teams.map(team => team.rating + (title?.status === 'accepted'
    && title.focusTeam === team.id ? finite(title.pointOffset, 0) : 0));
  for (let h = 0; h < prepared.n; h++) {
    for (let a = 0; a < prepared.n; a++) {
      const margin = playoffRatings[h] - playoffRatings[a];
      prepared.postseason[h * prepared.n + a] = normalCDF((margin + homeField) / spreadSigma);
      prepared.neutral[h * prepared.n + a] = normalCDF(margin / spreadSigma);
    }
  }
  return prepared;
}

function ratio(units, games) {
  return games ? units / (2 * games) : 0;
}

function best(ids, metric) {
  let maximum = -Infinity;
  let candidates = [];
  for (const id of ids) {
    const value = metric(id);
    // An unavailable comparison is skipped for the entire tied group.
    if (value === null || !Number.isFinite(value)) return ids;
    if (value > maximum + EPSILON) {
      maximum = value;
      candidates = [id];
    } else if (Math.abs(value - maximum) <= EPSILON) {
      candidates.push(id);
    }
  }
  return candidates;
}

function strength(prepared, state, id, victoryOnly) {
  const cache = victoryOnly ? state.sov : state.sos;
  if (!Number.isNaN(cache[id])) return cache[id];
  const counts = victoryOnly ? state.victories : state.counts;
  let units = 0;
  let games = 0;
  for (let other = 0; other < prepared.n; other++) {
    const meetings = counts[id * prepared.n + other];
    units += meetings * state.units[other];
    games += meetings * state.games[other];
  }
  cache[id] = ratio(units, games);
  return cache[id];
}

function commonRecords(prepared, state, ids, minimumGames) {
  const common = [];
  for (let opponent = 0; opponent < prepared.n; opponent++) {
    if (ids.every(id => state.counts[id * prepared.n + opponent] > 0)) common.push(opponent);
  }
  const values = new Map();
  for (const id of ids) {
    let games = 0;
    let units = 0;
    for (const opponent of common) {
      games += state.counts[id * prepared.n + opponent];
      units += state.versus[id * prepared.n + opponent];
    }
    if (!games || games < minimumGames) return null;
    values.set(id, ratio(units, games));
  }
  return values;
}

function headToHead(prepared, state, ids) {
  return best(ids, id => {
    let games = 0;
    let units = 0;
    for (const opponent of ids) {
      if (opponent !== id) {
        games += state.counts[id * prepared.n + opponent];
        units += state.versus[id * prepared.n + opponent];
      }
    }
    return games ? ratio(units, games) : null;
  });
}

function randomWinner(ids, context) {
  context.deepTiebreak = true;
  // A fallback in one conference does not make the other conference's fully
  // determined standings uncertain. Keep the global flag for existing callers.
  context.deepTiebreakConferences ??= new Set();
  for (const id of ids) context.deepTiebreakConferences.add(context.teams[id].conference);
  const priority = id => randomAt(context.seed ^ 0x6a09e667, context.iteration, id);
  return ids.reduce((winner, id) => priority(id) < priority(winner) ? id : winner);
}

function combinedScoringRank(prepared, state, id, conferenceOnly) {
  let rankSum = 2;
  for (let other = 0; other < prepared.n; other++) {
    if (conferenceOnly && prepared.teams[other].conference !== prepared.teams[id].conference) continue;
    if (state.pointsFor[other] > state.pointsFor[id]) rankSum++;
    if (state.pointsAgainst[other] < state.pointsAgainst[id]) rankSum++;
  }
  return -rankSum;
}

function scoringComparisons(prepared, state, ids, context, type) {
  if (!context.useScores) return [];
  return [
    () => best(ids, id => combinedScoringRank(prepared, state, id, true)),
    () => best(ids, id => combinedScoringRank(prepared, state, id, false)),
    () => best(ids, id => {
      if (type === 'conference') return state.conferenceNetPoints[id];
      let net = 0;
      for (let opponent = 0; opponent < prepared.n; opponent++) {
        if (ids.every(team => state.counts[team * prepared.n + opponent] > 0)) {
          net += state.netPointsVersus[id * prepared.n + opponent];
        }
      }
      return net;
    }),
    () => best(ids, id => state.pointsFor[id] - state.pointsAgainst[id]),
  ];
}

function divisionWinner(prepared, state, ids, context) {
  if (ids.length === 1) return ids[0];
  const common = commonRecords(prepared, state, ids, 0);
  const comparisons = [
    () => headToHead(prepared, state, ids),
    () => best(ids, id => state.divisionGames[id] ? ratio(state.divisionUnits[id], state.divisionGames[id]) : null),
    () => common ? best(ids, id => common.get(id)) : ids,
    () => best(ids, id => state.conferenceGames[id] ? ratio(state.conferenceUnits[id], state.conferenceGames[id]) : null),
    () => best(ids, id => strength(prepared, state, id, true)),
    () => best(ids, id => strength(prepared, state, id, false)),
    ...scoringComparisons(prepared, state, ids, context, 'division'),
  ];
  for (const compare of comparisons) {
    const next = compare();
    // Elimination restarts at head-to-head, including four-to-three ties.
    if (next.length < ids.length) return divisionWinner(prepared, state, next, context);
  }
  return randomWinner(ids, context);
}

function conferenceWinner(prepared, state, allIds, context) {
  if (allIds.length === 1) return allIds[0];
  // Division ordering is computed once and preserved between wild-card berths.
  const representatives = new Map();
  for (const id of allIds) {
    const division = prepared.teams[id].division;
    const previous = representatives.get(division);
    if (previous === undefined || context.divisionRanks[id] < context.divisionRanks[previous]) {
      representatives.set(division, id);
    }
  }
  const ids = [...representatives.values()];
  if (ids.length === 1) return ids[0];
  let head = ids;
  if (ids.length === 2) {
    head = headToHead(prepared, state, ids);
  } else {
    const sweeper = ids.find(id => ids.every(other => other === id
      || (state.counts[id * prepared.n + other] > 0
        && state.versus[id * prepared.n + other] === 2 * state.counts[id * prepared.n + other])));
    if (sweeper !== undefined) return sweeper;
    head = ids.filter(id => !ids.every(other => other === id
      || (state.counts[id * prepared.n + other] > 0 && state.versus[id * prepared.n + other] === 0)));
  }
  if (head.length < ids.length) return conferenceWinner(prepared, state, head, context);
  const common = commonRecords(prepared, state, ids, 4);
  const comparisons = [
    () => best(ids, id => state.conferenceGames[id] ? ratio(state.conferenceUnits[id], state.conferenceGames[id]) : null),
    () => common ? best(ids, id => common.get(id)) : ids,
    () => best(ids, id => strength(prepared, state, id, true)),
    () => best(ids, id => strength(prepared, state, id, false)),
    ...scoringComparisons(prepared, state, ids, context, 'conference'),
  ];
  for (const compare of comparisons) {
    const next = compare();
    if (next.length < ids.length) return conferenceWinner(prepared, state, next, context);
  }
  return randomWinner(ids, context);
}

function ordered(prepared, state, ids, context, type, limit = ids.length) {
  const remaining = [...ids];
  const order = [];
  while (remaining.length && order.length < limit) {
    const tied = best(remaining, id => ratio(state.units[id], state.games[id]));
    const winner = type === 'division'
      ? divisionWinner(prepared, state, tied, context)
      : conferenceWinner(prepared, state, tied, context);
    order.push(winner);
    remaining.splice(remaining.indexOf(winner), 1);
  }
  return order;
}

function rankingContext(prepared, seed, iteration) {
  return {
    teams: prepared.teams, divisionRanks: new Uint8Array(prepared.n), deepTiebreak: false,
    useScores: prepared.future.length === 0, seed, iteration,
  };
}

function rank(prepared, state, seed, iteration) {
  const context = rankingContext(prepared, seed, iteration);
  const divisions = new Map();
  for (const [name, ids] of prepared.divisions) {
    const order = ordered(prepared, state, ids, context, 'division');
    divisions.set(name, order);
    order.forEach((id, index) => { context.divisionRanks[id] = index + 1; });
  }
  const conferences = new Map();
  for (const [name, ids] of prepared.conferences) {
    const champions = ids.filter(id => context.divisionRanks[id] === 1);
    const winners = ordered(prepared, state, champions, context, 'conference');
    const wildcardPool = ids.filter(id => context.divisionRanks[id] !== 1);
    const wildcards = ordered(prepared, state, wildcardPool, context, 'conference', 3);
    conferences.set(name, winners.concat(wildcards));
  }
  return { divisions, conferences, context };
}

function pickedResult(prepared, game, value) {
  if (value === 'tie') return 0;
  if (value === prepared.teams[game.home].id) return 1;
  if (value === prepared.teams[game.away].id) return -1;
  throw new Error(`Pick for ${game.id} must be its home team, away team, or tie.`);
}

function records(prepared, state) {
  return prepared.teams.map((team, index) => ({
    id: team.id, wins: state.wins[index], losses: state.losses[index], ties: state.ties[index],
    winPercentage: ratio(state.units[index], state.games[index]),
    strengthOfVictory: strength(prepared, state, index, true),
    strengthOfSchedule: strength(prepared, state, index, false),
  }));
}

function describeRanking(prepared, state, ranking) {
  const standings = records(prepared, state);
  standings.forEach((row, index) => {
    row.divisionRank = ranking.context.divisionRanks[index];
    const seed = ranking.conferences.get(prepared.teams[index].conference).indexOf(index);
    row.seed = seed < 0 ? null : seed + 1;
  });
  const convert = map => Object.fromEntries([...map].map(([key, values]) => [key, values.map(id => prepared.teams[id].id)]));
  return {
    standings, divisions: convert(ranking.divisions), conferences: convert(ranking.conferences),
    deepTiebreak: ranking.context.deepTiebreak,
    deepTiebreakConferences: [...(ranking.context.deepTiebreakConferences || [])].sort(),
  };
}

/** Current records and provisional seeds, using only final games. */
export function currentStandings(data) {
  const prepared = prepare(data);
  return describeRanking(prepared, prepared.base, rank(prepared, prepared.base, 20261205, 0));
}

/** Rank a fully specified season; useful for reproducible scenario tests. */
export function rankSeason(data, picks = {}, { seed = 20261205 } = {}) {
  const prepared = prepare(data);
  const state = cloneState(prepared.base);
  for (const game of prepared.future) {
    if (picks[game.id] === undefined) throw new Error(`Missing result for ${game.id}.`);
    applyResult(prepared, state, game, pickedResult(prepared, game, picks[game.id]));
  }
  return describeRanking(prepared, state, rank(prepared, state, seed, 0));
}

/** Resolve a record-tied group from a completed fixture with NFL criteria. */
export function breakTie(data, teamIds, { type = 'conference', seed = 20261205 } = {}) {
  const prepared = prepare(data);
  if (prepared.future.length) throw new Error('Tiebreak fixtures must contain only final games.');
  const ids = teamIds.map(id => {
    if (!prepared.indexes.has(id)) throw new Error(`Unknown team ${id}.`);
    return prepared.indexes.get(id);
  });
  if (!ids.length) throw new Error('A tied group must contain a team.');
  const ranking = rank(prepared, prepared.base, seed, 0);
  const winner = type === 'division'
    ? divisionWinner(prepared, prepared.base, ids, ranking.context)
    : conferenceWinner(prepared, prepared.base, ids, ranking.context);
  return prepared.teams[winner].id;
}

function playoffWinner(prepared, home, away, draw, neutral, path) {
  if (!path || (home !== path.focus && away !== path.focus)) {
    const prices = neutral ? prepared.neutral : prepared.postseason;
    return draw < prices[home * prepared.n + away] ? home : away;
  }
  // For the fitting pass, follow the focus team's winning path. Until it
  // loses, all other games, opponents and venues on this path remain fixed.
  // Invert the exact engine CDF including its strict home-win comparison.
  let low = -9, high = 9;
  for (let step = 0; step < 44; step++) {
    const z = (low + high) / 2;
    if (draw < normalCDF(z)) high = z; else low = z;
  }
  const margin = prepared.teams[home].rating - prepared.teams[away].rating + (neutral ? 0 : prepared.homeField);
  const required = home === path.focus ? high * prepared.spreadSigma - margin : margin - low * prepared.spreadSigma;
  path.threshold = Math.max(path.threshold, required);
  return path.focus;
}

function superBowlWinner(prepared, home, away, seed, iteration, path) {
  return playoffWinner(prepared, home, away, randomAt(seed ^ 0x3c6ef372, iteration, 11000), true, path);
}

function conferencePlayoffs(prepared, seeds, seed, iteration, conferenceIndex, hostCounts, path) {
  const positions = new Map(seeds.map((id, index) => [id, index]));
  let slot = 10000 + conferenceIndex * 32;
  const play = (home, away) => playoffWinner(prepared, home, away,
    randomAt(seed ^ 0xbb67ae85, iteration, slot++), false, path);
  let alive;
  if (seeds.length === 7) {
    alive = [seeds[0], play(seeds[1], seeds[6]), play(seeds[2], seeds[5]), play(seeds[3], seeds[4])];
  } else {
    // Small synthetic leagues are useful to test probabilities and tiebreakers.
    alive = [...seeds];
  }
  while (alive.length > 1) {
    alive.sort((a, b) => positions.get(a) - positions.get(b));
    // Only the higher seed that actually reaches the conference championship
    // hosts it. Recording the final pairing consumes no additional random draw.
    // A one-team synthetic conference has no championship game to host.
    if (alive.length === 2 && hostCounts) hostCounts[alive[0]]++;
    const winners = alive.length % 2 ? [alive.shift()] : [];
    while (alive.length) winners.push(play(alive.shift(), alive.pop()));
    alive = winners;
  }
  return alive[0];
}

function sampleGame(game, seed, iteration) {
  const draw = randomAt(seed, iteration, game.index);
  return draw < game.tieProbability ? 0
    : draw < game.tieProbability + (1 - game.tieProbability) * game.homeProbability ? 1 : -1;
}

/**
 * The smallest playoff rating offset that wins each unpicked season. A team
 * must clear every game on its path, so the largest required offset decides
 * the title. A missed playoff berth is unreachable at any finite offset.
 */
export function titleThresholds(data, { focusTeam = 'BUF', seed = 20261205, samples = 20000 } = {}) {
  if (!Number.isSafeInteger(samples) || samples < 0) throw new Error('Invalid title sample count.');
  const prepared = prepare(data);
  const focus = prepared.indexes.get(focusTeam);
  if (focus === undefined) throw new Error(`Unknown team ${focusTeam}.`);
  const thresholds = new Float64Array(samples).fill(Infinity);
  if (prepared.conferences.size !== 2) return thresholds;
  const numericSeed = (Number(seed) || 0) >>> 0;
  const conference = prepared.teams[focus].conference;
  const state = emptyState(prepared.n), fields = Object.keys(state);
  const path = { focus, threshold: -Infinity };
  for (let iteration = 0; iteration < samples; iteration++) {
    for (const key of fields) state[key].set(prepared.base[key]);
    for (const game of prepared.future) applyResult(prepared, state, game, sampleGame(game, numericSeed, iteration));
    const { conferences } = rank(prepared, state, numericSeed, iteration);
    if (!conferences.get(conference).includes(focus)) continue;
    const [first, second] = conferences.values();
    path.threshold = -Infinity;
    const home = conferencePlayoffs(prepared, first, numericSeed, iteration, 0, null, path);
    const away = conferencePlayoffs(prepared, second, numericSeed, iteration, 1, null, path);
    superBowlWinner(prepared, home, away, numericSeed, iteration, path);
    thresholds[iteration] = path.threshold;
  }
  return thresholds;
}

// Only a tie for the conference's best record needs full tiebreak statistics.
// Both the counter and the inverse calculation resolve these ties identically.
function firstSeedEvaluator(data, focusTeam, seed) {
  const prepared = prepare(data);
  const { teams, base, future } = prepared;
  const focus = prepared.indexes.get(focusTeam);
  if (focus === undefined) throw new Error(`Unknown team ${focusTeam}.`);
  const conference = prepared.conferences.get(teams[focus].conference);
  const numericSeed = (Number(seed) || 0) >>> 0;
  const games = base.games.slice(), units = base.units.slice();
  for (const game of future) { games[game.home]++; games[game.away]++; }
  const outcomes = new Int8Array(prepared.games.length);
  const state = emptyState(prepared.n);
  const fields = Object.keys(state);

  function winsTiebreak(iteration) {
    // Replay all games, including the opposite conference, in the original order.
    for (const key of fields) state[key].set(base[key]);
    for (const game of future) applyResult(prepared, state, game, outcomes[game.index]);
    const context = rankingContext(prepared, numericSeed, iteration);
    const leaders = best(conference, id => ratio(units[id], games[id]));
    const divisions = new Map();
    for (const id of leaders) {
      const division = teams[id].division;
      if (!divisions.has(division)) divisions.set(division, []);
      divisions.get(division).push(id);
    }
    for (const ids of divisions.values()) {
      context.divisionRanks[divisionWinner(prepared, state, ids, context)] = 1;
    }
    const champions = leaders.filter(id => context.divisionRanks[id] === 1);
    return conferenceWinner(prepared, state, champions, context) === focus;
  }

  function draw(iteration) {
    units.set(base.units);
    for (const game of future) {
      const result = sampleGame(game, numericSeed, iteration);
      outcomes[game.index] = result;
      units[game.home] += 1 + result;
      units[game.away] += 1 - result;
    }
  }

  function replace(game, result) {
    const delta = result - outcomes[game.index];
    units[game.home] += delta;
    units[game.away] -= delta;
    outcomes[game.index] = result;
  }

  function winsBye(iteration) {
    const record = ratio(units[focus], games[focus]);
    let tied = false;
    for (const id of conference) {
      if (id === focus) continue;
      const other = ratio(units[id], games[id]);
      if (other > record + EPSILON) return false;
      if (Math.abs(other - record) <= EPSILON) tied = true;
    }
    return !tied || winsTiebreak(iteration);
  }
  return { draw, replace, winsBye, focus, future, outcomes, numericSeed };
}

/** Cumulative unpicked No. 1 frequency for the same draws as createSimulator. */
export function createFirstSeedCounter(data, { focusTeam = 'BUF', seed = 20261205 } = {}) {
  const { draw, winsBye } = firstSeedEvaluator(data, focusTeam, seed);
  let iterations = 0, successes = 0;
  return {
    run(count) {
      if (!Number.isInteger(count) || count < 0) throw new Error('Simulation count must be a nonnegative integer.');
      const target = iterations + count;
      for (; iterations < target; iterations++) {
        draw(iterations);
        if (winsBye(iterations)) successes++;
      }
      return successes / (iterations || 1);
    },
  };
}

/**
 * Minimum change in the team's log win odds for a bye in each unpicked season.
 * A loss becoming a win strictly improves its record and cannot improve any
 * rival's, so after it takes first place no later flip can cost it the bye.
 * -Infinity wins even with all losses. Infinity cannot win even with all wins.
 */
export function firstSeedThresholds(data, { focusTeam = 'BUF', seed = 20261205, samples = 20000, gameIds = [] } = {}) {
  if (!Number.isSafeInteger(samples) || samples < 0) throw new Error('Invalid first-seed sample count.');
  const { draw, replace, winsBye, focus, future, outcomes, numericSeed } = firstSeedEvaluator(data, focusTeam, seed);
  const ids = new Set(gameIds);
  const adjustable = future.filter(game => ids.has(game.id) && (game.home === focus || game.away === focus)
    && game.homeProbability > 0 && game.homeProbability < 1).map(game => ({
      game, win: game.home === focus ? 1 : -1,
      logOdds: Math.log(game.homeProbability / (1 - game.homeProbability)), threshold: 0,
    }));
  const thresholds = new Float64Array(samples).fill(Infinity);
  const flips = [];
  for (let i = 0; i < samples; i++) {
    draw(i);
    flips.length = 0;
    for (const entry of adjustable) {
      const { game, win, logOdds } = entry;
      const original = outcomes[game.index];
      if (!original) continue; // The tie draw never changes.
      const u = randomAt(numericSeed, i, game.index);
      // Invert u = tie + (1 - tie) * P(home wins | no tie).
      const required = win * (Math.log((u - game.tieProbability) / (1 - u)) - logOdds);
      // At a boundary the engine awards equality to the away team. Preserve
      // its exact unshifted result even if inversion rounded across zero.
      entry.threshold = original === win ? Math.min(0, required) : Math.max(Number.MIN_VALUE, required);
      replace(game, -win);
      flips.push(entry);
    }
    if (winsBye(i)) { thresholds[i] = -Infinity; continue; }
    flips.sort((a, b) => a.threshold - b.threshold);
    for (const { game, win, threshold } of flips) {
      replace(game, win);
      if (winsBye(i)) { thresholds[i] = threshold; break; }
    }
  }
  return thresholds;
}

/**
 * createSimulator(data, { picks, focusTeam, seed }).run(count)
 *
 * run(count) adds count simulations and returns cumulative probabilities.
 * Use modest batches in a Web Worker so a new scenario can cancel stale work.
 * Conditional game impacts come from the same simulations, never inverted odds.
 */
export function createSimulator(data, { picks = {}, focusTeam = 'BUF', seed = 20261205, trackImpacts = true } = {}) {
  const prepared = prepare(data);
  const focus = prepared.indexes.get(focusTeam);
  const numericSeed = (Number(seed) || 0) >>> 0;
  const forced = new Map();
  for (const game of prepared.future) {
    if (picks[game.id] !== undefined) forced.set(game.index, pickedResult(prepared, game, picks[game.id]));
  }
  const n = prepared.n;
  const counts = {
    playoff: new Uint32Array(n), division: new Uint32Array(n), bye: new Uint32Array(n),
    conference: new Uint32Array(n), champion: new Uint32Array(n), hostConference: new Uint32Array(n),
    seeds: new Uint32Array(n * 7), joint: new Uint32Array(n * 24), wins: new Float64Array(n),
  };
  const impactGames = trackImpacts ? prepared.future.filter(game => !forced.has(game.index)) : [];
  const impacts = impactGames.map(game => ({
    gameId: game.id, samples: [0, 0, 0], successes: [0, 0, 0],
    divisionSuccesses: [0, 0, 0], byeSuccesses: [0, 0, 0], championSuccesses: [0, 0, 0],
    joint: new Uint32Array(3 * 24),
  }));
  const futureResults = new Int8Array(prepared.games.length);
  const seasonSeeds = new Uint8Array(n), postseasonStages = new Uint8Array(n);
  const current = records(prepared, prepared.base);
  let iterations = 0;
  let deepTiebreakCount = 0;

  function result() {
    const denominator = iterations || 1;
    return {
      iterations,
      teams: prepared.teams.map((team, id) => ({
        id: team.id, wins: current[id].wins, losses: current[id].losses, ties: current[id].ties,
        expectedWins: counts.wins[id] / denominator,
        playoff: counts.playoff[id] / denominator, division: counts.division[id] / denominator,
        bye: counts.bye[id] / denominator, conference: counts.conference[id] / denominator,
        champion: counts.champion[id] / denominator,
        hostConference: counts.hostConference[id] / denominator,
        hostConferenceCount: counts.hostConference[id],
        seeds: Array.from(counts.seeds.subarray(id * 7, id * 7 + 7), count => count / denominator),
        // Index = seed * 3 + stage; seed0 means miss, stage0/1/2 means
        // no conference title / conference title only / Super Bowl champion.
        // Slots1 and2 are structurally impossible and always remain zero.
        jointCounts: Array.from(counts.joint.subarray(id * 24, id * 24 + 24)),
      })),
      impacts: impacts.map(impact => ({
        gameId: impact.gameId,
        homePlayoff: impact.samples[0] ? impact.successes[0] / impact.samples[0] : null,
        awayPlayoff: impact.samples[1] ? impact.successes[1] / impact.samples[1] : null,
        tiePlayoff: impact.samples[2] ? impact.successes[2] / impact.samples[2] : null,
        homeDivision: impact.samples[0] ? impact.divisionSuccesses[0] / impact.samples[0] : null,
        awayDivision: impact.samples[1] ? impact.divisionSuccesses[1] / impact.samples[1] : null,
        tieDivision: impact.samples[2] ? impact.divisionSuccesses[2] / impact.samples[2] : null,
        homeBye: impact.samples[0] ? impact.byeSuccesses[0] / impact.samples[0] : null,
        awayBye: impact.samples[1] ? impact.byeSuccesses[1] / impact.samples[1] : null,
        tieBye: impact.samples[2] ? impact.byeSuccesses[2] / impact.samples[2] : null,
        homeChampion: impact.samples[0] ? impact.championSuccesses[0] / impact.samples[0] : null,
        awayChampion: impact.samples[1] ? impact.championSuccesses[1] / impact.samples[1] : null,
        tieChampion: impact.samples[2] ? impact.championSuccesses[2] / impact.samples[2] : null,
        homeSamples: impact.samples[0], awaySamples: impact.samples[1], tieSamples: impact.samples[2],
        homeJointCounts: Array.from(impact.joint.subarray(0, 24)),
        awayJointCounts: Array.from(impact.joint.subarray(24, 48)),
        tieJointCounts: Array.from(impact.joint.subarray(48, 72)),
      })),
      deepTiebreakRate: deepTiebreakCount / denominator,
      deepTiebreakCount,
    };
  }

  return {
    run(count) {
      if (!Number.isInteger(count) || count < 0) throw new Error('Simulation count must be a nonnegative integer.');
      const target = iterations + count;
      for (; iterations < target; iterations++) {
        const state = cloneState(prepared.base);
        for (const game of prepared.future) {
          const outcome = forced.has(game.index) ? forced.get(game.index) : sampleGame(game, numericSeed, iterations);
          futureResults[game.index] = outcome;
          applyResult(prepared, state, game, outcome);
        }
        const ranking = rank(prepared, state, numericSeed, iterations);
        seasonSeeds.fill(0); postseasonStages.fill(0);
        if (ranking.context.deepTiebreak) deepTiebreakCount++;
        for (let id = 0; id < n; id++) counts.wins[id] += state.wins[id];
        let focusMadePlayoffs = false;
        const focusWonDivision = focus !== undefined && ranking.context.divisionRanks[focus] === 1;
        let focusWonBye = false;
        let focusWonChampionship = false;
        const conferenceWinners = [];
        let conferenceIndex = 0;
        for (const seeds of ranking.conferences.values()) {
          seeds.forEach((id, index) => {
            counts.playoff[id]++;
            if (index < 7) { counts.seeds[id * 7 + index]++; seasonSeeds[id] = index + 1; }
            if (ranking.context.divisionRanks[id] === 1) counts.division[id]++;
            if (index === 0) counts.bye[id]++;
            if (id === focus) {
              focusMadePlayoffs = true;
              focusWonBye = index === 0;
            }
          });
          const winner = conferencePlayoffs(prepared, seeds, numericSeed, iterations, conferenceIndex++, counts.hostConference);
          if (winner !== undefined) {
            counts.conference[winner]++;
            postseasonStages[winner] = 1;
            conferenceWinners.push(winner);
          }
        }
        if (conferenceWinners.length === 2) {
          const [home, away] = conferenceWinners;
          const winner = superBowlWinner(prepared, home, away, numericSeed, iterations);
          counts.champion[winner]++;
          postseasonStages[winner] = 2;
          focusWonChampionship = winner === focus;
        }
        for (let id = 0; id < n; id++) counts.joint[id * 24 + seasonSeeds[id] * 3 + postseasonStages[id]]++;
        impactGames.forEach((game, index) => {
          const outcome = futureResults[game.index];
          const bucket = outcome === 1 ? 0 : outcome === -1 ? 1 : 2;
          impacts[index].samples[bucket]++;
          if (focusMadePlayoffs) impacts[index].successes[bucket]++;
          if (focusWonDivision) impacts[index].divisionSuccesses[bucket]++;
          if (focusWonBye) impacts[index].byeSuccesses[bucket]++;
          if (focusWonChampionship) impacts[index].championSuccesses[bucket]++;
          if (focus !== undefined) impacts[index].joint[bucket * 24 + seasonSeeds[focus] * 3 + postseasonStages[focus]]++;
        });
      }
      return result();
    },
  };
}
