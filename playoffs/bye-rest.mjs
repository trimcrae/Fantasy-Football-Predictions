import { isInferredMatchup, normalCDF } from './simulation-inputs.mjs?v=20261222-league';

// Convert the effective win probability back to spread units once per game.
// The market fit may have changed that probability without changing homeMargin.
function normalQuantile(p) {
  let low = -40, high = 40;
  for (let i = 0; i < 50; i++) {
    const middle = (low + high) / 2;
    if (normalCDF(middle) < p) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

// Half-win units keep ties exact. Each team's 32-bit mask tracks opponents
// against whom it won every meeting. A single tie or loss clears that bit.
function record(units, sweeps, home, away, result) {
  units[home] += 1 + result;
  units[away] += 1 - result;
  if (result !== 1) sweeps[home] &= ~(1 << away);
  if (result !== -1) sweeps[away] &= ~(1 << home);
}

function markClinched(conference, units, sweeps, flags) {
  let leader = conference[0];
  for (let i = 1; i < conference.length; i++) {
    const id = conference[i];
    if (units[id] > units[leader]) leader = id;
  }
  for (let i = 0; i < conference.length; i++) {
    const id = conference[i];
    if (id === leader) continue;
    // Assume a loss for the leader and a win for every rival. Sweeping
    // every possible co-leader wins both division and conference tiebreaks
    // for any subset of them. Leave deeper tiebreaks unproved.
    const lead = units[leader] - units[id];
    if (lead < 2 || (lead === 2 && !(sweeps[leader] & (1 << id)))) return;
  }
  flags[leader] = 1;
}

/** Prepare a conservative pre-Week 18 bye proof. Each call to clinched()
 * reuses the previous result buffer, indexed in the original team order. */
export function createByeRest(data) {
  const points = data?.model?.byeRestPoints;
  if (!Number.isFinite(points) || points <= 0 || !Number.isInteger(data.season) || data.season < 2021
    || data.teams?.length !== 32 || data.games?.length !== 272) return null;
  const sigma = Number.isFinite(data.model.spreadSigma) ? Math.max(.1, data.model.spreadSigma) : 13.5;
  const penalty = points / sigma;
  const indexes = new Map(), conferences = new Map();
  for (const [index, team] of data.teams.entries()) {
    if (!team.id || !team.conference || indexes.has(team.id)) return null;
    indexes.set(team.id, index);
    if (!conferences.has(team.conference)) conferences.set(team.conference, []);
    conferences.get(team.conference).push(index);
  }
  const groups = [...conferences.values()];
  if (groups.length !== 2 || groups.some(group => group.length !== 16)) return null;

  const games = new Map(), ids = new Set(), open = [];
  const weeks = new Int32Array(32), counts = new Uint8Array(32), met = new Int32Array(32);
  const baseUnits = new Uint8Array(32), baseSweeps = new Int32Array(32).fill(-1);
  for (const [index, game] of data.games.entries()) {
    const home = indexes.get(game.home), away = indexes.get(game.away);
    const week = game.week;
    if (home === undefined || away === undefined || home === away || !game.id || ids.has(game.id)
      || !Number.isInteger(week) || week < 1 || week > 18 || ((weeks[home] | weeks[away]) & (1 << week))) return null;
    ids.add(game.id);
    weeks[home] |= 1 << week;
    weeks[away] |= 1 << week;
    if (week === 18) {
      // Only one side can have secured a bye in an NFL finale.
      if (data.teams[home].conference !== data.teams[away].conference) return null;
      // A loss to this opponent in Week 18 would break any previous sweep.
      // Ignore all Week 18 results, even those already in the final scores.
      baseSweeps[home] &= ~(1 << away);
      baseSweeps[away] &= ~(1 << home);
      if (isInferredMatchup(game)) {
        const z = normalQuantile(game.homeWinProbability);
        games.set(game.id, { index, home, away, homeRest: normalCDF(z - penalty), awayRest: normalCDF(z + penalty) });
      }
      continue;
    }
    counts[home]++;
    counts[away]++;
    met[home] |= 1 << away;
    met[away] |= 1 << home;
    if (game.status === 'final') {
      if (!Number.isFinite(game.homeScore) || !Number.isFinite(game.awayScore)
        || game.homeScore < 0 || game.awayScore < 0) return null;
      record(baseUnits, baseSweeps, home, away, Math.sign(game.homeScore - game.awayScore));
    } else open.push({ index, home, away });
  }
  if (!games.size) return null;
  for (let i = 0; i < 32; i++) {
    if (counts[i] !== 16 || !(weeks[i] & (1 << 18))) return null;
    baseSweeps[i] &= met[i];
  }
  const units = new Uint8Array(32), sweeps = new Int32Array(32), flags = new Uint8Array(32);
  function clinched(outcomes) {
    flags.fill(0);
    units.set(baseUnits);
    sweeps.set(baseSweeps);
    for (let i = 0; i < open.length; i++) {
      const { index, home, away } = open[i];
      record(units, sweeps, home, away, outcomes[index]);
    }
    markClinched(groups[0], units, sweeps, flags);
    markClinched(groups[1], units, sweeps, flags);
    return flags;
  }
  return { games, clinched };
}
