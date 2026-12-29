/** Only user choices and the selected field travel in a link. Recalculate
 * probabilities from the current schedule and reconcile completed games. */
const pairList = object => Object.entries(object || {}).map(pair => pair.join('.')).join(',');
export function encodeBracket({ distributed, fields, locks, picks, round }) {
  if (distributed) return ['odds', round || 'WC', pairList(locks), pairList(picks)].join('~');
  if (!fields) return '';
  return [fields.AFC.join('.'), fields.NFC.join('.'), pairList(locks), pairList(picks)].join('~');
}

export function decodeBracket(value, data) {
  if (typeof value !== 'string' || !value || value.length > 1000) return null;
  const parts = value.split('~');
  if (parts.length !== 4) return null;
  const teams = new Map(data.teams.map(team => [team.id, team]));
  const distributed = parts[0] === 'odds' && ['WC','DIV','CONF','SB'].includes(parts[1]);
  const fields = { AFC: parts[0].split('.'), NFC: parts[1].split('.') };
  if (!distributed) for (const [conference, ids] of Object.entries(fields)) {
    if (ids.length !== 7 || new Set(ids).size !== 7 || ids.some(id => teams.get(id)?.conference !== conference)) return null;
  }
  const locks = {}, picks = {};
  for (const pair of parts[2].split(',').filter(Boolean)) {
    const [id, seat, extra] = pair.split('.');
    if (extra !== undefined || !teams.has(id) || !/^[0-7]$/.test(seat || '')) return null;
    if (!distributed && fields[teams.get(id).conference].indexOf(id) + 1 !== Number(seat)) return null;
    locks[id] = Number(seat);
  }
  for (const pair of parts[3].split(',').filter(Boolean)) {
    const [key, id, extra] = pair.split('.');
    if (distributed) {
      if (extra !== undefined || !/^(SB|(AFC|NFC)-(WC-[012]|DIV-[01]|CONF-0))$/.test(key)
          || !teams.has(id) && !['home','away'].includes(id)) return null;
      picks[key] = id;
      continue;
    }
    if (extra !== undefined || !/^(WC|DIV|CONF|SB)-[A-Z]{2,3}-[A-Z]{2,3}$/.test(key)
        || !teams.has(id) || !key.split('-').slice(1).includes(id)) return null;
    picks[key] = id;
  }
  return distributed ? { distributed, round: parts[1], locks, picks } : { fields, locks, picks };
}

export function bracketRequested(hash) {
  return hash === '#bracket' || new URLSearchParams(hash.slice(1)).get('view') === 'bracket';
}
