import { formatPercent } from './format.mjs?v=20261205-scenario-audit';

export const ROUNDS = ['WC', 'DIV', 'CONF', 'SB'];
const roundName = { WC: 'Wild Card', DIV: 'Divisional', CONF: 'Conference', SB: 'Super Bowl' };
const conferences = ['AFC', 'NFC'];
const escape = text => String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const logo = id => `<img width="26" height="26" alt="" src="../picks/logos/${encodeURIComponent(id)}.png">`;
const icon = '<svg viewBox="0 0 48 58" fill="none" aria-hidden="true" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.2"><path d="M11 6h26v11c0 9-6 16-13 16S11 26 11 17zM11 10H4c0 11 4 16 11 16m22-16h7c0 11-4 16-11 16M21 33v9l-6 5h18l-6-5v-9M12 47h24v6H12z"/><path d="m24 11 1.8 4 4.2.5-3.2 3 .9 4.5-3.7-2.3-3.7 2.3.9-4.5-3.2-3 4.2-.5z" fill="currentColor" stroke="none"/></svg>';
const button = (action, label, extra = '') => `<button type="button" class="bp-action" data-bp="${action}" ${extra}>${label}</button>`;
const gameTime = date => new Date(date).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric',
  hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }).replace(':00 ', ' ') + ' ET';
const teamName = (team, full = true) => `<span class="bp-name">${logo(team.id)}<span class="bp-code">${escape(team.id)}</span>${full ? `<span class="bp-nick">${escape(team.shortName || team.id)}</span>` : ''}</span>`;
const teamSeat = (fields, team) => fields ? fields[team.conference].indexOf(team.id) + 1 : 0;

function gameCard(game, teams) {
  const { id, home, away, winner, locked, round } = game;
  const forecast = game.source === 'market' ? escape(game.probabilitySource || 'Market') : 'Model';
  const details = locked ? 'Final' : game.status === 'in_progress' ? 'In progress · pregame estimate'
    : game.kickoff ? `${gameTime(game.kickoff)} · ${forecast}` : '';
  function side(which) {
    const code = game[which], team = teams.get(code), seat = game[which + 'Seed'];
    if (!code) {
      const placeholder = round === 'SB' ? `${which === 'home' ? 'AFC' : 'NFC'} winner`
        : round === 'DIV' ? game.index === 0 ? 'Lowest seed left' : 'Wild Card winner' : 'Divisional winner';
      return `<div class="bp-side bp-empty">${placeholder}</div>`;
    }
    const selected = winner === code, muted = winner && !selected;
    const p = id && (which === 'home' ? game.homeWinProbability : 1 - game.homeWinProbability);
    const score = game[which + 'Score'];
    const pct = id && !locked ? formatPercent(p) : '';
    const label = [roundName[round], 'No. ' + seat, team.name, pct && pct + ' win chance',
      score != null && score + ' points', selected && (locked ? 'won' : 'picked'), !id && 'opponent pending'].filter(Boolean).join(', ');
    return `<button type="button" class="bp-side${selected ? ' is-picked' : ''}${muted ? ' is-loser' : ''}" ${id && !locked
      ? `data-game-key="${id}" data-winner="${code}" aria-pressed="${selected}"` : 'disabled'} aria-label="${escape(label)}">
      <span class="bp-seat">${seat}</span>${teamName(team)}
      <span class="bp-pct">${selected ? '<span aria-hidden="true" class="bp-check">✓</span>' : ''}${score != null ? `<b>${score}</b>` : ''}${pct}</span></button>`;
  }
  return `<div class="bp-match${!id ? ' is-pending' : ''}" data-slot="${game.slot}" role="group" aria-label="${game.conference || ''} ${roundName[round]}${home && away ? ' · ' + away + (round === 'SB' ? ' vs. ' : ' at ') + home : ''}">
    ${side('home')}${side('away')}${details ? `<div class="bp-fixture">${details}</div>` : ''}</div>`;
}

function roundColumn(state, conf, round) {
  const { bracket, fields, teams } = state;
  const games = bracket.games.filter(g => g.round === round && g.conference === conf);
  const bye = round === 'WC' ? `<div class="bp-bye"><span class="bp-seat">1</span>${teamName(teams.get(fields[conf][0]))}<span>Bye</span></div>` : '';
  return `<section class="bp-column bp-${round} bp-${conf}" data-round="${round}" aria-label="${conf} ${roundName[round]}">
    <h4><span>${conf}</span> ${roundName[round]}</h4>
    <div class="bp-games">${bye}${games.map(g => gameCard(g, teams)).join('')}</div></section>`;
}

function superBowl({ bracket, teams }) {
  const champion = teams.get(bracket.champion);
  return `<section class="bp-column bp-SB" data-round="SB" aria-label="Super Bowl"><h4>Super Bowl</h4>
    <div class="bp-games"><div class="bp-prize${champion ? ' won' : ''}">${icon}
      <span>${champion ? 'Champion' : 'Neutral site'}</span>
      ${champion ? `<strong>${escape(champion.shortName)}</strong>` : ''}</div>
    ${gameCard(bracket.games.find(g => g.round === 'SB'), teams)}
    <div class="bp-final-note">${champion ? `<strong>${escape(champion.name)}</strong>` : 'AFC vs. NFC'}</div></div></section>`;
}

export function renderBoard(state) {
  const { bracket, round, summary } = state;
  const complete = bracket.games.filter(g => g.winner).length;
  const roundDone = key => bracket.games.filter(g => g.round === key).every(g => g.winner);
  const firstOpen = ROUNDS.find(key => !roundDone(key));
  const next = ROUNDS[ROUNDS.indexOf(round) + 1];
  const target = roundDone(round) && next ? next : firstOpen;
  const field = state.post?.seeds ? 'Official seeds' : summary.exact ? 'Fixed seeds' : 'Projected seeds';
  const caption = bracket.champion ? `${escape(state.teams.get(bracket.champion).name)} win the Super Bowl` : 'Pick a winner in each matchup';
  return `<div class="bp-top"><div><p class="bp-kicker">${state.data.season} postseason · ${complete} of 13 decided</p>
    <h3>${caption}</h3></div><div class="bp-actions">${button('favorites', 'Pick favorites', complete === 13 ? 'disabled' : '')}
    ${button('clear', 'Clear winners', Object.keys(bracket.picks).length ? '' : 'disabled')}</div></div>
    <div class="bp-context"><div><strong>${field}</strong> · ${state.post?.seeds ? 'Final results are locked.' : summary.exact ? 'All regular-season games decided.' : 'One sampled field. Returning to all fields clears these winners.'}
    ${Object.keys(state.locks).length ? ` ${Object.keys(state.locks).length} seed locks.` : ''}</div>
    ${!summary.exact ? button('all-fields','Return to all fields') : ''}
    ${button('seeds', summary.exact ? 'View seeds' : 'Edit seeds <span aria-hidden="true">→</span>')}</div>
    <nav class="bp-rounds" aria-label="Playoff round">${ROUNDS.map(key => `<button type="button" data-bp-round="${key}" aria-pressed="${key === round}">${roundName[key]}${roundDone(key) ? '<span aria-label="decided"> ✓</span>' : ''}</button>`).join('')}</nav>
    <div class="bp-board" data-active="${round}">
      ${ROUNDS.slice(0, 3).map(key => roundColumn(state, 'AFC', key)).join('')}
      ${superBowl(state)}
      ${ROUNDS.slice(0, 3).reverse().map(key => roundColumn(state, 'NFC', key)).join('')}
    </div>
    <div class="bp-advance">${!firstOpen ? button('chances', 'View title odds →') : target !== round
      ? button('next', `${target === next ? 'Next' : 'Finish'} · ${roundName[target]} →`, `data-next="${target}"`)
      : `<span>Pick the ${roundName[round]} winner${round === 'SB' ? '' : 's'} above.</span>`}</div>
    <div class="bp-rules"><p><strong>Reseeding</strong> · The No. 1 seed gets a bye, then hosts the lowest remaining seed. The higher seed hosts each conference playoff game.</p>
      <p><strong>Win odds</strong> · Percentages show each matchup before your pick. We use posted moneylines when available and team ratings otherwise. Tap a pick again to undo it.</p></div>`;
}

function seedGrid(state, conf, odds, samples) {
  const { fields, locks, teams, summary, facts } = state;
  const columns = [1,2,3,4,5,6,7,0];
  const expected = id => odds[id].reduce((sum,p,i) => sum + p * (i || 8), 0);
  const rows = [...teams.values()].filter(t => t.conference === conf).sort((a, b) =>
    (teamSeat(fields, a) || 8) - (teamSeat(fields, b) || 8) || expected(a.id) - expected(b.id) || a.id.localeCompare(b.id));
  return `<div class="bp-grid-wrap bp-${conf}"><h4>${conf}</h4><table class="bp-grid" aria-label="${conf} chances by seed">
    <thead><tr><th scope="col">Team</th>${columns.map(s => `<th scope="col">${s ? '#' + s : 'Out'}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(team => {
      const id = team.id, seat = teamSeat(fields, team);
      return `<tr${state.team === id ? ' class="bp-my-team"' : ''}><th scope="row" title="${escape(team.name)}">${teamName(team, false)}</th>${columns.map(s => {
        const p = odds[id][s], chosen = seat === s && s !== 0;
        const locked = locks[id] === s, exact = summary.exact || locked || Boolean(facts[id]?.[s ? 'seed' + s : 'out']);
        const label = s ? 'No. ' + s + ' seed' : 'out of the playoffs';
        const value = p === 0 ? '—' : formatPercent(p, { exact, samples });
        const text = `${team.name}, ${label}, ${p === 0 ? 'no observations' : value}${locked ? ', unlock' : ''}`;
        const disabled = summary.exact || (!locked && (!summary.odds[id][s] || !p || exact));
        return `<td><button type="button" data-seat="${s}" data-club="${id}" aria-pressed="${locked}" aria-label="${escape(text)}" title="${escape(text)}"
          ${disabled ? 'disabled' : ''} class="bp-cell${chosen ? ' bp-in-field' : ''}${locked ? ' bp-locked' : ''}${s ? '' : ' bp-out'}" style="--heat:${p.toFixed(3)}">${escape(value)}</button></td>`;
      }).join('')}</tr>`;
    }).join('')}</tbody></table></div>`;
}

export function renderSeeds(state) {
  const { summary, locks, raw, teams } = state;
  const entries = Object.entries(locks), odds = { ...summary.odds };
  // Match the main simulation after adaptive refinement. A lock conditions
  // both conferences on the same smaller set of complete season draws.
  const refined = !state.distributed && !summary.exact && !entries.length && raw?.iterations >= summary.samples;
  if (refined) for (const row of raw.teams) odds[row.id] = [1 - row.playoff, ...row.seeds];
  const samples = refined ? raw.iterations : summary.matches;
  const fixed = summary.exact;
  const detail = fixed ? state.post?.seeds ? 'Official playoff seeds' : 'All regular-season results set'
    : entries.length || state.distributed && Object.keys(state.picks).length ? `${summary.matches.toLocaleString()} of ${summary.samples.toLocaleString()} seasons match your picks` : `${samples.toLocaleString()} simulated seasons`;
  return `<div class="bp-top"><div><p class="bp-kicker">${detail}</p><h3>Chances by seed</h3></div>
    <div class="bp-actions">${!fixed ? state.distributed && Object.keys(state.picks).length ? button('clear-mix','Clear winners') : button('draw',state.distributed ? 'Draw one field' : 'Draw another field',summary.matches < 2 ? 'disabled' : '') : ''}
    ${button('bracket','View bracket →','data-primary')}</div></div>
    <p class="bp-explain">${fixed ? 'The bracket uses the seeds below.' : 'Tap a percentage to lock a team into that seed or out of the playoffs. Both conferences update together.' + (state.distributed ? ' Teams can appear in several columns until you make a choice.' : ' The outlined cells show your bracket.')}</p>
    ${entries.length ? `<div class="bp-locks">${entries.map(([id, s]) => button('unlock', `${escape(teams.get(id).shortName)} ${s ? '#' + s : 'out'} ×`, `data-id="${id}"`)).join('')}${button('unlock-all','Clear locks')}</div>` : ''}
    ${!fixed && summary.matches < 100 ? '<p class="bp-warning">Few seasons match these picks. Treat the remaining percentages as rough estimates.</p>' : ''}
    <div class="bp-grids">${conferences.map(c => seedGrid(state, c, odds, samples)).join('')}</div>
    <p class="bp-explain">A dash means ${fixed ? 'the team is not in that position' : 'no matching simulations'}. ${fixed ? '' : 'The picker uses 20,000 full seasons to find fields that fit your locks. Rare combinations may be missing.'}</p>`;
}

export function renderChances(state) {
  const { teams, fields, bracket } = state;
  const metrics = ['DIV','CONF','SB','champion'];
  // A pick guarantees the named winner reached every earlier round. A
  // different team's pick cannot prove a 100% chance in a small sample.
  const guaranteed = new Map();
  if (state.distributed) for (const game of bracket.games) {
    if (!teams.has(game.pick)) continue;
    guaranteed.set(game.pick, Math.max(guaranteed.get(game.pick) ?? -1, ROUNDS.indexOf(game.round)));
  }
  const rows = Object.keys(bracket.chances).sort((a,b) => bracket.chances[b].champion - bracket.chances[a].champion
    || bracket.chances[b].SB - bracket.chances[a].SB || a.localeCompare(b));
  return `<div class="bp-top"><div><p class="bp-kicker">Your bracket · ${state.distributed ? state.summary.matches.toLocaleString() + ' seasons' : '14 teams'}</p><h3>Who wins it all?</h3></div>
    ${button('bracket','Back to bracket','data-primary')}</div>
    <p class="bp-explain">Chances of reaching each round and winning the Super Bowl ${state.distributed ? "across all remaining seed possibilities" : "with these seeds and picks fixed"}. Every open game counts toward the forecast.</p>
    ${state.distributed && state.summary.matches < 100 ? '<p class="bp-warning">Few seasons match your picks. Treat these percentages as rough estimates.</p>' : ''}
    <div class="bp-title-wrapper"><table class="bp-title-table" aria-label="Round and championship chances for your bracket">
    <thead><tr><th scope="col">Team</th><th scope="col">Divisional</th><th scope="col">Conf.<br>title game</th><th scope="col">Super<br>Bowl</th><th scope="col">Win it all</th></tr></thead><tbody>
    ${rows.map(id => {
      const team = teams.get(id);
      return `<tr><th scope="row">${fields ? `<span class="bp-seat">${teamSeat(fields,team)}</span>` : ''}${teamName(team)}</th>
        ${metrics.map((key, index) => {
          const p = bracket.chances[id][key];
          const exact = !state.distributed || guaranteed.get(id) >= index
            || key === 'DIV' && (state.locks[id] === 1 || state.facts[id]?.seed1?.probability === 1);
          const label = state.distributed && !p ? '—' : formatPercent(p, { exact });
          return `<td${key === 'champion' ? ` style="--chance:${100*p}%"` : ''}>${escape(label)}</td>`;
        }).join('')}</tr>`;
    }).join('')}</tbody></table></div>
    <p class="bp-explain">${state.distributed ? 'A dash means no matching season reached that outcome. Rare outcomes may be missing from the sample.' : 'This table covers the field you selected. The Scenario view includes all possible seeds.'}</p>`;
}
