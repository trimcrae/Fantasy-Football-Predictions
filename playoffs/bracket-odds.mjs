import { ROUNDS } from './bracket-board.mjs?v=20261229-bracket';
import { formatPercent } from './format.mjs?v=20261205-scenario-audit';

const rounds = { WC:'Wild Card', DIV:'Divisional', CONF:'Conference', SB:'Super Bowl' };
const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
const rank = pool => Object.entries(pool).filter(([,p]) => p > 0).sort(([a,p],[b,q]) => q-p || a.localeCompare(b));
const pct = (p, exact = false) => escape(formatPercent(p, { exact }));
function sidePercent(p, away, picked) {
  // Complement the rounded favorite so a half-point split still adds to 100.
  if (p >= .01 && p <= .99) return (away ? 100 - Math.round(p*100) : Math.round(p*100)) + '%';
  return pct(away ? 1-p : p, picked);
}

function participants(state, pool, key, label, { seed, game, side } = {}) {
  const rows = rank(pool);
  const expanded = state.expanded.has(key);
  const named = game && state.picks[game.slot];
  const visible = expanded || rows.length <= 3 ? rows : rows.slice(0,3);
  const caption = game ? 'Pick to win' : 'Lock seed';
  return `<section class="mix-slot"><h5>${label}</h5>
    ${visible.map(([id,p]) => {
      const team = state.teams.get(id), locked = game ? named === id : state.locks[id] === seed;
      const role = game ? `data-mix-game="${game.slot}" data-mix-winner="${id}"` : `data-club="${id}" data-seat="${seed}"`;
      const action = locked ? 'Undo pick' : caption;
      const exact = locked || Boolean(seed && state.facts[id]?.['seed' + seed]) || Boolean(game && game.locked);
      const breakdown = game && state.breakdown ? game.bySeed[side][id]
        .map((chance,s) => chance > 0 ? `#${s} ${formatPercent(chance, { exact })}` : '').filter(Boolean).join(' · ') : '';
      const text = [team.name, label, formatPercent(p, { exact }), breakdown, action].filter(Boolean).join(' · ');
      return `<button type="button" class="mix-team" ${role} style="--weight:${100*p}%" aria-pressed="${locked}" aria-label="${escape(text)}" title="${escape(text)}">
        <img src="../picks/logos/${encodeURIComponent(id)}.png" alt="" width="24" height="24"><span>${escape(id)}</span>
        <span class="mix-team-name">${escape(team.shortName)}</span><span class="mix-chance">${locked ? '✓ ' : ''}${pct(p, exact)}</span>
        ${breakdown ? `<span class="mix-breakdown">${escape(breakdown)}</span>` : ''}</button>`;
    }).join('')}
    ${rows.length > 3 ? `<button type="button" class="mix-show" aria-expanded="${expanded}" data-show-pool="${key}">${expanded ? 'Show less' : '+ ' + (rows.length - 3) + ' more'}</button>` : ''}
    </section>`;
}

function matchup(state, game) {
  const { round, index, slot, conference, home, away, homeWinProbability: p } = game;
  const wild = round === 'WC', sb = round === 'SB';
  const slots = wild ? [`#${index+2} seed`,`#${7-index} seed`]
    : sb ? ['AFC champion','NFC champion'] : round === 'DIV' && index === 0 ? ['#1 seed', 'Lowest seed left'] : ['Higher seed','Lower seed'];
  const side = wild ? [`#${index+2}`, `#${7-index}`] : sb ? ['AFC','NFC'] : ['Host','Visitor'];
  const pick = state.picks[slot];
  const gameTitle = sb ? 'Super Bowl' : `${conference} ${rounds[round]} ${index + 1}`;
  const option = (value, title) => `<option value="${value}" ${pick === value ? 'selected' : ''}>${escape(title)}</option>`;
  // Even a low-probability participant with no sampled wins can be picked.
  const candidates = [...new Set([...Object.keys(home), ...Object.keys(away)])]
    .map(id => [id, game.winners[id] || 0]).sort(([a,x],[b,y]) => y-x || a.localeCompare(b));
  return `<article class="mix-pair${pick ? ' has-winner' : ''}" data-slot="${slot}" aria-label="${gameTitle}">
    <div class="mix-pools">${[home,away].map((pool,i) => participants(state,pool,slot + '-' + i,slots[i],
      wild ? {seed:i ? 7-index : 2+index} : {game, side:i ? 'away' : 'home'})).join('')}</div>
    <div class="mix-win">${['home','away'].map((key,i) => {
      return `<button type="button" data-mix-game="${slot}" data-mix-winner="${key}" aria-pressed="${pick===key}" aria-label="Pick ${slots[i]} to win ${gameTitle}">${pick===key ? '✓ ' : ''}${side[i]} wins <b>${sidePercent(p,i,Boolean(pick) || game.locked)}</b></button>`;
    }).join('')}</div>
    <div class="mix-select"><label>Winner<select aria-label="${gameTitle} winner" data-mix-select="${slot}">
      ${option('', 'Leave open')}${option('home',slots[0])}${option('away',slots[1])}
      <optgroup label="Pick a team">${candidates.map(([id,chance]) => option(id,state.teams.get(id).name + (pick || !chance ? '' : ' · ' + formatPercent(chance)))).join('')}</optgroup>
    </select></label>${pick ? `<button type="button" data-mix-game="${slot}" data-mix-winner="" aria-label="Clear ${gameTitle} winner">Undo</button>` : ''}</div></article>`;
}

export function renderOddsBracket(state) {
  const { round, summary, bracket, locks, picks } = state;
  const hasPicks = Object.keys(picks).length || Object.keys(locks).length;
  const locked = Object.keys(locks).length, decided = Object.keys(picks).length;
  const games = bracket.games.filter(g => g.round === round);
  const wild = round === 'WC';
  const champion = round === 'SB' && state.teams.get(bracket.champion);
  const next = ROUNDS[ROUNDS.indexOf(round)+1];
  const count = summary.matches.toLocaleString();
  const nextKey = next ? `data-bp-round="${next}"` : 'data-bp="chances"';
  return `<div class="bp-top"><div><p class="bp-kicker">${state.data.season} postseason · ${count} matching seasons</p>
    <h3>${wild ? 'Who gets each seed?' : round==='SB' ? 'Who wins the Super Bowl?' : 'Who makes the ' + (round==='DIV' ? 'divisional round?' : 'conference finals?')}</h3></div>
    ${hasPicks ? `<div class="bp-actions">${locked ? `<button class="bp-action" data-bp="unlock-all">Clear ${locked} seed lock${locked === 1 ? '' : 's'}</button>` : ''}
    <button class="bp-action" data-bp="reset-odds">Reset bracket</button></div>` : ''}</div>
    <nav class="mix-nav" aria-label="Playoff round">${ROUNDS.map(key => `<button type="button" data-bp-round="${key}" aria-pressed="${key===round}">${rounds[key]}${bracket.games.filter(g=>g.round===key).every(g=>picks[g.slot]) ? ' ✓' : ''}</button>`).join('')}</nav>
    <div class="mix-guide"><p class="bp-explain">${wild ? 'Teams can appear in several seeds. Tap a team to lock its seed, or pick a winning seed to keep all possible teams in play.'
      : 'Percentages show the chance of reaching each slot. Tap a team to pick it to win, or choose a side to keep the teams open.'}</p>
      ${wild ? '' : `<button type="button" class="bp-action" data-bp="breakdown" aria-pressed="${!!state.breakdown}">${state.breakdown ? 'Hide' : 'Show'} seed breakdown</button>`}</div>
    ${champion ? `<div class="mix-champion"><img width="44" height="44" src="../picks/logos/${encodeURIComponent(champion.id)}.png" alt=""><div><p class="bp-kicker">Super Bowl champion</p><strong>${escape(champion.name)}</strong></div></div>` : ''}
    ${summary.matches < 100 ? '<p class="bp-warning">Few simulations match these picks. Release a lock or undo a winner for a larger sample.</p>' : ''}
    <div class="mix-board${round==='SB' ? ' mix-neutral' : ''}">${(round === 'SB' ? [null] : ['AFC','NFC']).map(conf => {
      const bye = Object.fromEntries(Object.entries(summary.odds).filter(([id]) => state.teams.get(id).conference === conf).map(([id,odds])=>[id,odds[1]]));
      return `<section class="mix-group bp-${conf || 'NFL'}"><h4>${conf || 'Super Bowl · Neutral site'}</h4>
        ${wild ? `<article class="mix-bye">${participants(state,bye,conf+'-bye','#1 seed · First-round bye',{seed:1})}</article>` : ''}
        ${games.filter(g=>g.conference===conf).map(g=>matchup(state,g)).join('')}</section>`;
    }).join('')}</div>
    <div class="mix-bottom"><span>${decided} of 13 winners picked</span><button type="button" class="bp-action" ${nextKey} data-primary>${next ? rounds[next] : 'View title odds'} →</button></div>
    <div class="bp-rules"><p><strong>Pick a side</strong> · A seed or side wins regardless of which team gets there. Picking a team as the winner keeps only scenarios where it reaches that game.</p>
    <p><strong>Reseeding</strong> · The No. 1 seed hosts the lowest surviving seed. The higher seed hosts each conference playoff game. The seed breakdown shows how much each seed contributes to a team’s chance of reaching a slot.</p></div>`;
}
