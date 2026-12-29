import { playoffPrices } from './engine.mjs?v=20261229-bracket';

const conferences = ['AFC', 'NFC'];
// A new calibrated snapshot replaces the game model. Picks reuse its prices.
const prices = new WeakMap();

// A Super Bowl can designate either finalist as the home team. The bracket
// always lists the AFC first, so orient scores and prices to the displayed pair.
function matchup(round, home, away, schedule, price) {
  const game = schedule.find(g => g.round === round && (g.home === home && g.away === away
    || round === 'SB' && g.home === away && g.away === home));
  const reversed = game?.home === away;
  const scores = [game?.homeScore, game?.awayScore];
  const scored = scores.every(n => Number.isSafeInteger(n) && n >= 0);
  const final = game?.status === 'final' && scored && scores[0] !== scores[1];
  const live = game?.status === 'in_progress';
  const [homeScore, awayScore] = (final || live) && scored
    ? reversed ? scores.reverse() : scores : [null, null];
  const p = game?.homeWinProbability;
  const market = game?.status === 'scheduled' && Number.isFinite(p) && p >= 0 && p <= 1;
  return {
    id: [round, home, away].join('-'), locked: final,
    winner: final ? homeScore > awayScore ? home : away : null,
    status: final ? 'final' : live ? 'in_progress' : 'scheduled',
    homeScore, awayScore, kickoff: game?.kickoff ?? null,
    source: final ? 'final' : market ? 'market' : 'model',
    probabilitySource: market ? game.probabilitySource ?? null : null,
    homeWinProbability: final ? Number(homeScore > awayScore)
      : market ? (reversed ? 1 - p : p) : price(home, away, round === 'SB'),
  };
}

/**
 * Exact round and title chances for a single seeded field. A matchup can be
 * picked only when every remaining branch agrees on both participants.
 * Rebuilding from the first round drops picks invalidated by reseeding.
 */
export function buildBracket(data, fields, picks = {}, games = []) {
  const teams = new Map(data.teams.map(team => [team.id, team.conference]));
  const seeds = new Map();
  for (const conference of conferences) {
    const field = fields?.[conference];
    if (!Array.isArray(field) || field.length !== 7) throw new Error(`Expected seven ${conference} seeds.`);
    for (const [index, id] of field.entries()) {
      if (teams.get(id) !== conference || seeds.has(id)) throw new Error(`Invalid ${conference} seed ${index + 1}.`);
      seeds.set(id, index + 1);
    }
  }
  if (!prices.has(data)) prices.set(data, playoffPrices(data));
  const price = prices.get(data), slots = [], selected = {};
  const chances = Object.fromEntries([...seeds].map(([id, seed]) =>
    [id, { WC: Number(seed > 1), DIV: 0, CONF: 0, SB: 0, champion: 0 }]));

  function advance(paths, conference, round, nextRound) {
    const width = paths[0].alive.length, bye = width % 2;
    const known = position => {
      const id = paths[0].alive[position];
      return paths.every(path => path.alive[position] === id) ? id : null;
    };
    // Each field is ordered by seed. #1 sits out Wild Card weekend, then
    // the best remaining seed plays the lowest survivor at home.
    let branches = paths.map(({ alive, weight }) => ({ alive, weight, winners: alive.slice(0, bye) }));
    for (let index = 0; index < Math.floor(width / 2); index++) {
      const h = bye + index, a = width - 1 - index;
      const host = known(h), away = known(a);
      // A participant may be guaranteed a place before its venue is known.
      // For instance, a divisional winner could visit #1 or host #7.
      const pending = !host && !away && [paths[0].alive[h], paths[0].alive[a]].find(id =>
        paths.every(({ alive }) => alive[h] === id || alive[a] === id));
      const home = host || pending || null;
      const game = {
        conference, round, index, slot: conference ? [conference, round, index].join('-') : 'SB',
        home, away, venuePending: Boolean(pending),
        homeSeed: seeds.get(home) ?? null, awaySeed: seeds.get(away) ?? null,
        ...((home && away) ? matchup(round, home, away, games, price) : {
          id: null, winner: null, locked: false, status: 'scheduled', source: null, probabilitySource: null,
          homeScore: null, awayScore: null, kickoff: null, homeWinProbability: null,
        }),
      };
      if (game.id && !game.locked && [home, away].includes(picks[game.id])) {
        game.winner = selected[game.id] = picks[game.id];
      }
      slots.push(game);
      branches = branches.flatMap(({ alive, weight, winners }) => {
        if (game.winner) return [{ alive, weight, winners: [...winners, game.winner] }];
        const p = game.homeWinProbability ?? (games.length
          ? matchup(round, alive[h], alive[a], games, price).homeWinProbability
          : price(alive[h], alive[a], round === 'SB'));
        return [
          { alive, weight: weight * p, winners: [...winners, alive[h]] },
          { alive, weight: weight * (1 - p), winners: [...winners, alive[a]] },
        ];
      });
    }
    for (const { winners, weight } of branches) {
      for (const id of winners) chances[id][nextRound] += weight;
    }
    // Keep deterministic advancement exact despite floating point sums.
    for (const id of branches[0].winners) {
      if (branches.every(b => b.winners.includes(id))) chances[id][nextRound] = 1;
    }
    return branches.map(({ winners, weight }) => ({
      alive: winners.sort((a, b) => seeds.get(a) - seeds.get(b)), weight,
    }));
  }

  const [afc, nfc] = conferences.map(conference => {
    const field = [{ alive: fields[conference], weight: 1 }];
    const divisional = advance(field, conference, 'WC', 'DIV');
    const finals = advance(divisional, conference, 'DIV', 'CONF');
    const representatives = advance(finals, conference, 'CONF', 'SB');
    return [...new Set(representatives.map(path => path.alive[0]))];
  });
  // With fixed seeds, the two conference tournaments are independent.
  // Combine their finalist distributions for at most 49 neutral matchups.
  const superBowls = afc.flatMap(home => nfc.map(away => ({
    alive: [home, away], weight: chances[home].SB * chances[away].SB,
  })));
  advance(superBowls, null, 'SB', 'champion');
  return { games: slots, picks: selected, champion: slots.at(-1).winner, chances };
}
