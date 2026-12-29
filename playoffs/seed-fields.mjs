import { createSeedSampler } from './engine.mjs?v=20261229-bracket';

const CONFERENCES = ['AFC', 'NFC'];
const SEEDS = 7;

// One byte per team per draw. Each row encodes an entire regular season,
// including both conferences, with 0 for teams missing the playoffs.
function encodeField({ ids, conferences }, fields) {
  const row = new Uint8Array(ids.length);
  for (const conference of CONFERENCES) {
    const order = fields?.[conference];
    if (!Array.isArray(order) || order.length !== SEEDS) return null;
    for (let i = 0; i < SEEDS; i++) {
      const team = ids.indexOf(order[i]);
      if (team < 0 || conferences[team] !== conference || row[team]) return null;
      row[team] = i + 1;
    }
  }
  return row;
}

function decodeField({ ids, conferences, draws }, offset) {
  const fields = { AFC: [], NFC: [] };
  for (let i = 0; i < ids.length; i++) {
    const seed = draws[offset + i];
    if (seed) fields[conferences[i]][seed - 1] = ids[i];
  }
  return fields;
}

/** Generate a transferable sample once per regular-season scenario. */
export function sampleSeedFields(data, { picks = {}, seed = 20261205, samples = 20000, fields = null } = {}) {
  const ids = data.teams.map(team => team.id), conferences = data.teams.map(team => team.conference);
  if (fields) {
    const draws = encodeField({ ids, conferences }, fields);
    if (!draws) throw new Error('The playoff field needs seven different teams per conference.');
    return { ids, conferences, draws, samples: 1, exact: true };
  }
  if (!Number.isSafeInteger(samples) || samples < 1) throw new RangeError('Choose a positive number of seasons.');
  const sampler = createSeedSampler(data, { seed, picks });
  const first = sampler.draw(0);
  if (sampler.conferenceCount !== 2 || CONFERENCES.some(c => first.conferences.get(c)?.length !== SEEDS)) {
    throw new Error('The bracket needs seven playoff teams in both the AFC and NFC.');
  }
  // Even when all winners are picked, unobserved scoring tiebreaks can
  // still lead to multiple possible fields. Keep those draws separate.
  const exact = sampler.allDecided && !first.deepTiebreak;
  if (exact) samples = 1;
  const draws = new Uint8Array(ids.length * samples);
  for (let i = 0; i < samples; i++) {
    const ranking = i ? sampler.draw(i) : first;
    for (const ordered of ranking.conferences.values()) {
      for (let j = 0; j < SEEDS; j++) draws[i * ids.length + ordered[j]] = j + 1;
    }
  }
  return { ids, conferences, draws, samples, exact };
}

function constraints(ids, locks) {
  const pairs = Object.entries(locks).map(([id, seed]) => [ids.indexOf(id), seed]);
  return pairs.every(([i, seed]) => i >= 0 && Number.isInteger(seed) && seed >= 0 && seed <= SEEDS)
    ? pairs : null;
}

/** Validate a saved or shared field against current picks, seed locks and prices. */
export function seedFieldCount(sample, fields, locks = {}) {
  const row = encodeField(sample, fields), pairs = constraints(sample.ids, locks);
  if (!row || !pairs || pairs.some(([i, seed]) => row[i] !== seed)) return 0;
  let matches = 0;
  draws: for (let offset = 0; offset < sample.draws.length; offset += row.length) {
    for (let i = 0; i < row.length; i++) if (sample.draws[offset + i] !== row[i]) continue draws;
    matches++;
  }
  return matches;
}

/**
 * Locking a seed conditions both conferences on the same simulated seasons.
 * The default bracket is the observed field with the highest sum of marginal
 * probabilities over its 14 slots, maximizing the expected number correct.
 * A random field instead samples a compatible season with equal weight.
 */
export function summarizeSeedFields(sample, locks = {}, { random = false } = {}) {
  const { ids, draws, samples, exact } = sample, pairs = constraints(ids, locks);
  if (!pairs) return null;
  const counts = ids.map(() => Array(SEEDS + 1).fill(0));
  const offsets = [];
  rows: for (let offset = 0; offset < draws.length; offset += ids.length) {
    for (const [i, seed] of pairs) if (draws[offset + i] !== seed) continue rows;
    offsets.push(offset);
    for (let i = 0; i < ids.length; i++) counts[i][draws[offset + i]]++;
  }
  const matches = offsets.length;
  if (!matches) return null;
  let selected;
  if (random) selected = offsets[Math.floor(Math.random() * matches)];
  else {
    let best = -1;
    for (const offset of offsets) {
      let score = 0;
      for (let i = 0; i < ids.length; i++) {
        const seed = draws[offset + i];
        if (seed) score += counts[i][seed];
      }
      if (score > best) { selected = offset; best = score; }
    }
  }
  const odds = Object.fromEntries(ids.map((id, i) => [id, counts[i].map(count => count / matches)]));
  return { fields: decodeField(sample, selected), odds, matches, samples, exact };
}
