import { playoffPrices, randomAt } from './engine.mjs?v=20261229-bracket';

const rounds = ['WC', 'DIV', 'CONF', 'SB'];
const slots = ['AFC', 'NFC'].flatMap(conference =>
  [['WC', 0], ['WC', 1], ['WC', 2], ['DIV', 0], ['DIV', 1], ['CONF', 0]]
    .map(([round, index]) => ({ conference, round, index, slot: [conference, round, index].join('-') })));
slots.push({ conference: null, round: 'SB', index: 0, slot: 'SB' });
const OPEN = -1, HOME = -2, AWAY = -3;
const allSlots = (1 << slots.length) - 1;

// Key by round and both teams, so a line for a posted game can never change
// an unrelated matchup in another season draw.
function matchupTables(data, ids, games, nfcFirst) {
  const n = ids.length, area = n * n;
  const price = playoffPrices(data);
  const prices = new Float64Array(4 * area);
  const finals = new Int16Array(prices.length).fill(OPEN);
  for (let h = 0; h < n; h++) for (let a = 0; a < n; a++) {
    if (h === a) continue;
    const pair = h * n + a;
    prices[pair] = prices[area + pair] = prices[2 * area + pair] = price(ids[h], ids[a]);
    // The board lists the AFC first. The league simulator samples the first
    // conference in the team list as the Super Bowl's nominal home team.
    prices[3 * area + pair] = nfcFirst ? price(ids[a], ids[h], true) : price(ids[h], ids[a], true);
  }
  for (const game of games) {
    const round = rounds.indexOf(game.round), h = ids.indexOf(game.home), a = ids.indexOf(game.away);
    if (round < 0 || h < 0 || a < 0 || h === a) continue;
    const final = game.status === 'final' && game.homeScore !== game.awayScore
      && [game.homeScore, game.awayScore].every(score => Number.isSafeInteger(score) && score >= 0);
    const p = game.homeWinProbability;
    const market = game.status === 'scheduled' && Number.isFinite(p) && p >= 0 && p <= 1;
    // Either conference can be the designated host at a neutral venue.
    for (const reverse of round === 3 ? [false, true] : [false]) {
      const cell = round * area + (reverse ? a * n + h : h * n + a);
      if (final) finals[cell] = game.homeScore > game.awayScore ? h : a;
      if (market) prices[cell] = reverse !== (round === 3 && nfcFirst) ? 1 - p : p;
    }
  }
  return { prices, finals };
}

/**
 * Replay one postseason for each joint regular-season draw. A team pick
 * requires that team to reach the given slot, then awards it the win. A side
 * pick awards the win to whoever occupies that side, without filtering seeds.
 * Keep the original draw index even when filtering, so unchanged games use
 * the same random numbers as the main simulator.
 */
export function simulateBracket(data, sample, { locks = {}, picks = {}, games = [], seed = 20261205 } = {}) {
  const { ids, conferences, draws } = sample;
  const n = ids.length, area = n * n;
  const exact = sample.exact && sample.samples === 1;
  const samples = exact ? 20000 : sample.samples;
  const constraints = Object.entries(locks).map(([id, value]) => [ids.indexOf(id), value]);
  if (constraints.some(([t, s]) => t < 0 || !Number.isInteger(s) || s < 0 || s > 7)) return null;
  const choices = new Int16Array(slots.length).fill(OPEN);
  for (const [slot, pick] of Object.entries(picks)) {
    const i = slots.findIndex(g => g.slot === slot);
    const value = pick === 'home' ? HOME : pick === 'away' ? AWAY : ids.indexOf(pick);
    if (i < 0 || value === OPEN) return null;
    choices[i] = value;
  }

  const firstConference = data.teams[0].conference;
  const nfcFirst = firstConference === 'NFC';
  const { prices, finals } = matchupTables(data, ids, games, nfcFirst);
  const cells = slots.map(g => rounds.indexOf(g.round) * area);
  const streams = slots.map((g, i) => 10000 + (g.conference === firstConference ? 0 : 32) + i % 6);
  const bases = conferences.map(c => c === 'AFC' ? 0 : 7);
  const field = new Int16Array(14), home = new Int16Array(13), away = new Int16Array(13), won = new Int16Array(13);
  let offset, iteration, locked, checkFinals = false;

  function play(i, h, a) {
    const cell = cells[i] + h * n + a;
    const pick = choices[i];
    let winner = finals[cell];
    if (winner !== OPEN) {
      locked |= 1 << i;
      if (!checkFinals && pick !== OPEN && (pick === HOME ? h : pick === AWAY ? a : pick) !== winner) return -1;
    } else if (pick !== OPEN) {
      winner = pick === HOME ? h : pick === AWAY ? a : pick;
      if (winner !== h && winner !== a) return -1;
    } else {
      const draw = i === 12 ? randomAt(seed ^ 0x3c6ef372, iteration, 11000)
        : randomAt(seed ^ 0xbb67ae85, iteration, streams[i]);
      winner = (draw < prices[cell]) !== (i === 12 && nfcFirst) ? h : a;
    }
    home[i] = h;
    away[i] = a;
    won[i] = winner;
    return winner;
  }

  function conference(base, slot) {
    let a = play(slot, field[base + 1], field[base + 6]);
    let b = play(slot + 1, field[base + 2], field[base + 5]);
    let c = play(slot + 2, field[base + 3], field[base + 4]);
    if (a < 0 || b < 0 || c < 0) return -1;
    // Order the three survivors by seed, without allocating a new array for
    // every conference in the sample. The worst survivor visits the #1 seed.
    if (draws[offset + a] > draws[offset + b]) { const t = a; a = b; b = t; }
    if (draws[offset + b] > draws[offset + c]) { const t = c; c = b; b = t; }
    if (draws[offset + a] > draws[offset + b]) { const t = a; a = b; b = t; }
    const first = play(slot + 3, field[base], c), second = play(slot + 4, a, b);
    if (first < 0 || second < 0) return -1;
    return draws[offset + first] < draws[offset + second]
      ? play(slot + 5, first, second) : play(slot + 5, second, first);
  }

  function simulate() {
    offset = exact ? 0 : iteration * n;
    for (let i = 0; i < constraints.length; i++) {
      if (draws[offset + constraints[i][0]] !== constraints[i][1]) return false;
    }
    for (let t = 0; t < n; t++) {
      const position = draws[offset + t];
      if (position) field[bases[t] + position - 1] = t;
    }
    locked = 0;
    const afc = conference(0, 0);
    if (afc < 0) return false;
    const nfc = conference(7, 6);
    return nfc >= 0 && play(12, afc, nfc) >= 0;
  }

  // Discard stale picks only for games which have already finished in every
  // compatible draw. Mixed slots must still satisfy the pick on final games.
  if (finals.some(value => value !== OPEN) && choices.some(value => value !== OPEN)) {
    let settled = allSlots, valid = false;
    checkFinals = true;
    for (iteration = 0; iteration < samples && settled; iteration++) {
      if (simulate()) { settled &= locked; valid = true; }
    }
    if (!valid) return null;
    checkFinals = false;
    for (let i = 0; i < slots.length; i++) if (settled & (1 << i)) choices[i] = OPEN;
  }

  const seeds = new Uint32Array(n * 8);
  const counts = slots.map(() => ({
    home: new Uint32Array(n * 8), away: new Uint32Array(n * 8), wins: new Uint32Array(n), homeWins: 0,
  }));
  let matches = 0, settled = allSlots;
  for (iteration = 0; iteration < samples; iteration++) {
    if (!simulate()) continue;
    matches++;
    settled &= locked;
    for (let t = 0; t < n; t++) seeds[t * 8 + draws[offset + t]]++;
    for (let i = 0; i < slots.length; i++) {
      const row = counts[i], h = home[i], a = away[i];
      row.home[h * 8 + draws[offset + h]]++;
      row.away[a * 8 + draws[offset + a]]++;
      row.wins[won[i]]++;
      if (won[i] === h) row.homeWins++;
    }
  }
  if (!matches) return null;

  const odds = {}, chances = {}, selected = {};
  for (let t = 0; t < n; t++) {
    odds[ids[t]] = Array.from(seeds.subarray(t * 8, t * 8 + 8), count => count / matches);
    chances[ids[t]] = { WC: 0, DIV: 0, CONF: 0, SB: 0, champion: counts[12].wins[t] };
  }
  const board = slots.map((game, i) => {
    const row = counts[i];
    const locked = Boolean(settled & (1 << i));
    const pick = !locked && choices[i] !== OPEN ? picks[game.slot] : null;
    if (pick) selected[game.slot] = pick;
    const winners = {}, bySeed = { home: {}, away: {} };
    const result = { ...game, id: game.slot, pick, locked, winners, bySeed, homeWinProbability: row.homeWins / matches };
    for (const side of ['home', 'away']) {
      const participants = result[side] = {};
      const totals = Array(8).fill(0);
      for (let t = 0; t < n; t++) {
        const id = ids[t];
        const values = row[side].subarray(t * 8, t * 8 + 8);
        let count = 0;
        for (let s = 1; s <= 7; s++) {
          count += values[s];
          totals[s] += values[s];
        }
        if (!count) continue;
        participants[id] = count / matches;
        bySeed[side][id] = Array.from(values, value => value / matches);
        chances[id][game.round] += count;
      }
      result[side + 'Seeds'] = totals.map(value => value / matches);
    }
    for (let t = 0; t < n; t++) if (row.wins[t]) winners[ids[t]] = row.wins[t] / matches;
    const teams = Object.keys(winners);
    result.winner = (locked || pick) && teams.length === 1 ? teams[0] : null;
    return result;
  });
  for (const row of Object.values(chances)) for (const key of Object.keys(row)) row[key] /= matches;
  return { samples, matches, odds, games: board, chances, picks: selected, champion: board[12].winner };
}
