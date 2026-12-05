const ITERATIONS = 20000;
const SEED = 20261205;
const $ = id => document.getElementById(id);
const state = {
  data: null, teams: new Map(), games: new Map(), records: new Map(),
  team: 'BUF', week: null, conference: 'AFC', filter: 'all', sort: 'playoff',
  rootingMetric: 'playoff', rootingManual: false, picks: Object.create(null), baseline: null, baselineFocus: null, result: null,
  worker: null, runId: 0, running: false, toastTimer: null,
};
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const validNumber = value => typeof value === 'number' && Number.isFinite(value);
const teamName = id => state.teams.get(id)?.shortName || id;
const fullName = id => state.teams.get(id)?.name || id;
const teamLogo = id => `../picks/logos/${encodeURIComponent(id)}.png`;
const probability = p => Math.min(1, Math.max(0, Number(p) || 0));
const hasPicks = () => Object.keys(state.picks).length > 0;
const getRow = (result, team = state.team) => result?.teams?.find(row => row.id === team);

function percent(p, { sign = true } = {}) {
  if (!validNumber(p)) return '—';
  const n = probability(p) * 100;
  const value = n < 0.05 ? '<0.1' : n >= 99.95 ? '>99.9' : n.toFixed(1);
  return `${value}${sign ? '%' : ''}`;
}
function delta(p, baseline, { compact = false } = {}) {
  if (!validNumber(p) || !validNumber(baseline)) return '';
  const pp = (p - baseline) * 100;
  if (Math.abs(pp) < 0.05) return compact ? '' : 'No change from baseline';
  return `${pp > 0 ? '+' : '−'}${Math.abs(pp).toFixed(1)} pp${compact ? '' : ' vs. baseline'}`;
}
function deltaClass(p, baseline) {
  if (!validNumber(p) || !validNumber(baseline) || Math.abs(p - baseline) < .0005) return '';
  return p > baseline ? 'positive' : 'negative';
}
function dateLabel(value, { long = false } = {}) {
  if (!value) return 'Not reported';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('en-US', {
    month: 'short', day: 'numeric', ...(long ? { year: 'numeric' } : {}),
    hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York', timeZoneName: 'short',
  }).format(date);
}
function kickoffLabel(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Time TBD';
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }).format(date).replace(':00', '').replace(' AM', 'a').replace(' PM', 'p') + ' ET';
}
function recordLabel(record) {
  if (!record) return '—';
  return `${record.wins}–${record.losses}${record.ties ? `–${record.ties}` : ''}`;
}
function showToast(text) {
  clearTimeout(state.toastTimer);
  $('toast').textContent = text;
  $('toast').hidden = false;
  state.toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3300);
}
function showError(message, { fatal = false } = {}) {
  $('loading-panel').hidden = true;
  $('error-panel').hidden = false;
  $('error-message').textContent = message;
  if (fatal) $('simulator').hidden = true;
  state.running = false;
  $('status-dot').classList.remove('running');
  $('simulation-status').textContent = 'Simulation paused. Retry to calculate this scenario.';
}

function validateData(data) {
  if (!data || data.schemaVersion !== 1 || !Number.isInteger(data.season)) throw new Error('The published data has an unsupported format. Please try again after the next refresh.');
  if (!Array.isArray(data.teams) || data.teams.length !== 32 || !Array.isArray(data.games) || data.games.length !== 272) throw new Error('The season snapshot is incomplete. All 32 teams and 272 regular-season games are required before we can simulate it.');
  const ids = new Set(data.teams.map(team => team.id));
  const divisions = ['East', 'North', 'South', 'West'];
  if (ids.size !== 32 || data.teams.some(t => typeof t.id !== 'string' || !['AFC', 'NFC'].includes(t.conference) || !divisions.includes(t.division) || !validNumber(t.rating))) throw new Error('The team ratings or conference assignments are incomplete.');
  for (const conference of ['AFC', 'NFC']) for (const division of divisions) {
    if (data.teams.filter(t => t.conference === conference && t.division === division).length !== 4) throw new Error('The season snapshot has invalid division assignments.');
  }
  if (!validNumber(data.model?.homeFieldPoints) || !validNumber(data.model?.spreadSigma) || data.model.spreadSigma <= 0) throw new Error('The published probability model is incomplete.');
  const gameIds = new Set(), teamWeeks = new Set();
  const teamGames = new Map(data.teams.map(t => [t.id, 0]));
  for (const game of data.games) {
    if (!game.id || gameIds.has(game.id) || !ids.has(game.home) || !ids.has(game.away) || game.home === game.away) throw new Error('The season snapshot contains an invalid or duplicated game.');
    gameIds.add(game.id);
    if (!Number.isInteger(game.week) || game.week < 1 || game.week > 18 || !['final', 'scheduled', 'in_progress'].includes(game.status)) throw new Error('The season snapshot contains an invalid game week or status.');
    for (const team of [game.home, game.away]) {
      const key = `${team}:${game.week}`;
      if (teamWeeks.has(key)) throw new Error('A team appears more than once in the same week.');
      teamWeeks.add(key); teamGames.set(team, teamGames.get(team) + 1);
    }
    if (game.status === 'final') {
      if (!Number.isInteger(game.homeScore) || !Number.isInteger(game.awayScore) || game.homeScore < 0 || game.awayScore < 0) throw new Error('A completed game is missing its final score.');
    } else if (!validNumber(game.homeWinProbability) || game.homeWinProbability < 0 || game.homeWinProbability > 1 || !validNumber(game.tieProbability) || game.tieProbability < 0 || game.tieProbability > 1) {
      throw new Error('A remaining game is missing valid probabilities.');
    }
  }
  if ([...teamGames.values()].some(count => count !== 17)) throw new Error('Every team must have exactly 17 regular-season games.');
}
function calculateRecords() {
  state.records = new Map(state.data.teams.map(t => [t.id, { wins: 0, losses: 0, ties: 0 }]));
  for (const game of state.data.games) {
    if (game.status !== 'final') continue;
    const home = state.records.get(game.home), away = state.records.get(game.away);
    if (game.homeScore === game.awayScore) { home.ties++; away.ties++; }
    else if (game.homeScore > game.awayScore) { home.wins++; away.losses++; }
    else { away.wins++; home.losses++; }
  }
}
function validPicks(picks) {
  const clean = Object.create(null);
  if (!picks || typeof picks !== 'object' || Array.isArray(picks)) return clean;
  for (const [id, pick] of Object.entries(picks).slice(0, 272)) {
    const game = state.games.get(id);
    if (game && game.status !== 'final' && [game.home, game.away, 'tie'].includes(pick)) clean[id] = pick;
  }
  return clean;
}
function decodeHash() {
  if (location.hash.length > 24000) return null;
  const params = new URLSearchParams(location.hash.slice(1));
  if (!params.has('s')) return null;
  const picks = Object.create(null);
  const entries = (params.get('p') || '').split(',').slice(0, 272);
  for (const entry of entries) {
    const sep = entry.lastIndexOf(':');
    if (sep > 0) picks[entry.slice(0, sep)] = entry.slice(sep + 1);
  }
  return { season: Number(params.get('s')), team: params.get('t'), week: Number(params.get('w')), picks };
}
function restoreSelections() {
  let saved = decodeHash();
  if (!saved) {
    try { saved = JSON.parse(localStorage.getItem(`playoff-lab:${state.data.season}`) || 'null'); } catch { /* Private browsing can block local storage. */ }
  }
  if (!saved) return;
  if (saved.season !== state.data.season) {
    state.picks = Object.create(null);
    const pendingWeeks = state.data.games.filter(g => g.status !== 'final').map(g => g.week);
    state.week = pendingWeeks.length ? Math.min(...pendingWeeks) : state.data.currentWeek || 18;
    showToast('This link is for another season. Showing the current season without its picks.');
    return;
  }
  if (state.teams.has(saved.team)) state.team = saved.team;
  if (state.data.games.some(g => g.week === saved.week)) state.week = saved.week;
  state.picks = validPicks(saved.picks);
  const discarded = Object.keys(saved.picks || {}).length - Object.keys(state.picks).length;
  if (discarded > 0) showToast('Outdated or completed-game picks were removed from this scenario.');
}
function scenarioUrl() {
  const params = new URLSearchParams({ s: String(state.data.season), t: state.team, w: String(state.week) });
  const picks = Object.entries(state.picks).sort(([a], [b]) => a.localeCompare(b)).map(([id, pick]) => `${id}:${pick}`).join(',');
  if (picks) params.set('p', picks);
  const url = new URL(location.href);
  url.hash = params.toString();
  return url.href;
}
function saveSelections() {
  try { localStorage.setItem(`playoff-lab:${state.data.season}`, JSON.stringify({ season: state.data.season, team: state.team, week: state.week, picks: state.picks })); } catch { /* Saving is optional; simulations still work. */ }
  try { history.replaceState(null, '', scenarioUrl()); } catch { /* Some embedded contexts restrict history. */ }
}

function renderIdentity() {
  const team = state.teams.get(state.team);
  $('team-select').value = state.team;
  $('selected-logo').src = teamLogo(state.team);
  $('selected-logo').style.visibility = 'visible';
  const color = typeof team.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(team.color) ? team.color : '#245a78';
  document.documentElement.style.setProperty('--team-color', color);
  $('team-record').textContent = `${recordLabel(state.records.get(team.id))} · ${team.conference} ${team.division}`;
  $('team-games-button').textContent = `${team.shortName || team.id} games`;
  $('win-out-button').title = `Pick ${team.name} to win every remaining game`;
  $('lose-out-button').title = `Pick ${team.name} to lose every remaining game`;
  $('seeds-team').textContent = team.shortName || team.id;
  $('rooting-description').textContent = `Other open games that could help ${team.shortName || team.id}.`;
  const count = Object.keys(state.picks).length;
  $('pick-count').textContent = count ? `${count} ${count === 1 ? 'pick' : 'picks'} locked` : 'No picks locked';
  $('pick-count').classList.toggle('has-picks', count > 0);
  $('reset-button').disabled = count === 0;
  document.querySelectorAll('[data-conference]').forEach(button => {
    const active = button.dataset.conference === state.conference;
    button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active));
  });
}
function renderWeekTabs() {
  $('all-games-button').classList.toggle('active', state.filter === 'all');
  $('team-games-button').classList.toggle('active', state.filter === 'team');
  $('all-games-button').setAttribute('aria-pressed', String(state.filter === 'all'));
  $('team-games-button').setAttribute('aria-pressed', String(state.filter === 'team'));
  if (state.filter === 'team') {
    $('week-tabs').innerHTML = '<span class="all-weeks-label">All remaining weeks · your team’s run-in</span>';
    return;
  }
  const earliest = Math.min(...state.data.games.filter(g => g.status !== 'final').map(g => g.week));
  const weeks = [...new Set(state.data.games.map(g => g.week))].filter(w => w >= (Number.isFinite(earliest) ? earliest : 18) || w === state.week).sort((a, b) => a - b);
  $('week-tabs').innerHTML = weeks.map(week => `<button type="button" data-week="${week}" class="${week === state.week ? 'active' : ''}" aria-pressed="${week === state.week}">Week ${week}</button>`).join('');
}
function sourcePresentation(game) {
  const source = game.probabilitySource || 'rating';
  if (source === 'moneyline') return { label: 'Moneyline', rating: false, title: 'Two-sided moneyline, with bookmaker margin removed' };
  if (source === 'odds-api') return { label: 'Book odds', rating: false, title: 'Moneyline consensus at the published snapshot time' };
  if (source === 'spread') return { label: 'Spread', rating: false, title: 'Posted point spread converted to win probability' };
  return { label: 'Ratings', rating: true, title: 'Team-strength estimate; no posted market price for this game' };
}
function gameCard(game) {
  const final = game.status === 'final', pick = state.picks[game.id];
  const source = sourcePresentation(game);
  const kickoff = game.kickoffTbd ? 'Time TBD' : kickoffLabel(game.kickoff);
  const when = state.filter === 'team' ? `W${game.week} · ${kickoff}` : kickoff;
  const homeP = probability(game.homeWinProbability), awayP = 1 - homeP;
  const note = final ? 'Final result' : pick ? `${pick === 'tie' ? 'Tie' : teamName(pick)} locked` : game.status === 'in_progress' ? 'In progress · pregame odds' : game.neutral ? 'Neutral site' : `${game.away} at ${game.home}`;
  const teamButton = (id, isHome) => {
    const score = isHome ? game.homeScore : game.awayScore;
    const otherScore = isHome ? game.awayScore : game.homeScore;
    const isChosen = pick === id;
    const title = final ? `${fullName(id)}: ${score}` : `${fullName(id)} win, ${percent(isHome ? homeP : awayP)} chance excluding ties. ${isChosen ? 'Click to clear this pick.' : 'Click to lock this result.'}`;
    return `<button type="button" class="team-pick${isChosen ? ' chosen' : ''}${final && score > otherScore ? ' won' : ''}" data-game="${escapeHtml(game.id)}" data-pick="${escapeHtml(id)}" aria-label="${escapeHtml(title)}" aria-pressed="${isChosen}" ${final ? 'disabled' : ''}><img src="${teamLogo(id)}" alt="" loading="lazy" width="29" height="25"><span class="team-code">${escapeHtml(id)}${isHome && !game.neutral ? ' <span aria-label="home" title="Home team">⌂</span>' : ''}</span><span class="team-percentage">${escapeHtml(final ? score : percent(isHome ? homeP : awayP))}</span></button>`;
  };
  return `<article class="game-card${pick ? ' has-pick' : ''}${final ? ' final' : ''}" aria-label="${escapeHtml(`${fullName(game.away)} at ${fullName(game.home)}, week ${game.week}`)}"><div class="game-meta"><time datetime="${escapeHtml(game.kickoff)}" title="${escapeHtml(dateLabel(game.kickoff, { long: true }))}">${escapeHtml(when)}</time>${final ? '<span>FINAL</span>' : `<span class="game-source${source.rating ? ' ratings' : ''}" title="${escapeHtml(game.probabilityDetail || source.title)}"><i class="legend-marker ${source.rating ? 'ratings' : 'market'}"></i>${source.label}</span>`}</div><div class="game-teams">${teamButton(game.away, false)}${teamButton(game.home, true)}</div><div class="game-pick-footer"><span class="game-note" title="${escapeHtml(note)}">${escapeHtml(note)}</span>${final ? '' : `<button type="button" class="tie-pick${pick === 'tie' ? ' chosen' : ''}" data-game="${escapeHtml(game.id)}" data-pick="tie" aria-pressed="${pick === 'tie'}" aria-label="Pick a tie between ${escapeHtml(fullName(game.away))} and ${escapeHtml(fullName(game.home))}">Tie</button>`}</div></article>`;
}
function renderGames() {
  renderWeekTabs();
  let games = state.filter === 'team'
    ? state.data.games.filter(g => g.status !== 'final' && [g.home, g.away].includes(state.team))
    : state.data.games.filter(g => g.week === state.week);
  games = [...games].sort((a, b) => a.week - b.week || new Date(a.kickoff) - new Date(b.kickoff) || a.id.localeCompare(b.id));
  const open = games.filter(g => g.status !== 'final').length;
  $('games-count').textContent = `${open} ${open === 1 ? 'game' : 'games'} to decide`;
  $('game-board').innerHTML = games.length ? games.map(gameCard).join('') : '<div class="empty-state"><strong>No games left to pick.</strong>Every regular-season result for this view is already final.</div>';
}
function renderSummary() {
  const row = getRow(state.result), baseline = getRow(state.baseline);
  const labels = [['playoff', 'Make the playoffs'], ['division', 'Win the division'], ['bye', 'First-round bye'], ['champion', 'Win the Super Bowl']];
  $('summary-cards').innerHTML = labels.map(([key, label]) => {
    const value = row?.[key];
    const difference = hasPicks() ? delta(value, baseline?.[key]) : 'Unpicked baseline';
    return `<div class="summary-card" data-metric="${key}"><div class="summary-label">${label}</div><div class="summary-value${!row ? ' pending-value' : ''}">${escapeHtml(percent(value, { sign: false }))}${row ? '<span class="percent-sign">%</span>' : ''}</div><div class="summary-detail ${hasPicks() ? deltaClass(value, baseline?.[key]) : ''}">${row ? escapeHtml(difference || 'Comparing with baseline…') : 'Calculating…'}</div></div>`;
  }).join('');
  $('expected-wins').textContent = row && validNumber(row.expectedWins) ? `Projected wins: ${row.expectedWins.toFixed(1)}${hasPicks() && validNumber(baseline?.expectedWins) ? ` · baseline ${baseline.expectedWins.toFixed(1)}` : ''}` : '';
}
function renderStandings() {
  const resultMap = new Map((state.result?.teams || []).map(row => [row.id, row]));
  const baselineMap = new Map((state.baseline?.teams || []).map(row => [row.id, row]));
  const teams = state.data.teams.filter(team => team.conference === state.conference).sort((a, b) => (resultMap.get(b.id)?.[state.sort] ?? b.rating) - (resultMap.get(a.id)?.[state.sort] ?? a.rating) || a.id.localeCompare(b.id));
  $('standings-body').innerHTML = teams.map(team => {
    const row = resultMap.get(team.id), base = baselineMap.get(team.id);
    const cells = ['playoff', 'division', 'bye', 'champion'].map(key => `<td><span class="table-chance">${escapeHtml(percent(row?.[key]))}</span>${key === 'playoff' && hasPicks() ? `<span class="table-delta ${deltaClass(row?.[key], base?.[key])}">${escapeHtml(delta(row?.[key], base?.[key], { compact: true }) || '—')}</span>` : ''}</td>`).join('');
    return `<tr class="${team.id === state.team ? 'selected' : ''}"><td><button type="button" class="table-team" data-team="${escapeHtml(team.id)}" aria-label="Explore ${escapeHtml(team.name)}"><img src="${teamLogo(team.id)}" alt="" width="22" height="22" loading="lazy"><span>${escapeHtml(team.id)}<span class="division-label">${escapeHtml(team.division)}</span></span></button></td><td class="table-record">${recordLabel(state.records.get(team.id))}</td>${cells}</tr>`;
  }).join('');
  document.querySelectorAll('[data-sort]').forEach(button => {
    const active = button.dataset.sort === state.sort;
    button.classList.toggle('sort-active', active);
    button.parentElement.setAttribute('aria-sort', active ? 'descending' : 'none');
  });
}
function renderSeeds() {
  const row = getRow(state.result);
  if (!row) {
    $('seed-chart').innerHTML = Array.from({ length: 8 }, (_, i) => `<div class="seed-column skeleton"><span class="seed-value">—</span><div class="seed-bar-track"><div class="seed-bar" style="height:0"></div></div><span class="seed-label">${i < 7 ? i + 1 : 'Out'}</span></div>`).join('');
    $('seed-chart').setAttribute('aria-label', 'Seed probabilities are being calculated');
    return;
  }
  const values = [...(row.seeds || Array(7).fill(0)).slice(0, 7), 1 - probability(row.playoff)];
  const labels = values.map((p, i) => `${i < 7 ? `Seed ${i + 1}` : 'Miss playoffs'}: ${percent(p)}`);
  $('seed-chart').setAttribute('aria-label', `${fullName(state.team)}. ${labels.join('. ')}`);
  $('seed-chart').innerHTML = values.map((p, i) => `<div class="seed-column" title="${escapeHtml(labels[i])}"><span class="seed-value">${escapeHtml(percent(p))}</span><div class="seed-bar-track"><div class="seed-bar" style="height:${Math.max(p > 0 ? 1.5 : 0, probability(p) * 100)}%"></div></div><span class="seed-label">${i < 7 ? i + 1 : 'Out'}</span></div>`).join('');
}
function renderRooting() {
  const selected = getRow(state.baseline) || getRow(state.result);
  if (!state.rootingManual && selected) {
    state.rootingMetric = selected.playoff < .995 ? 'playoff'
      : selected.division < .995 ? 'division'
      : selected.bye < .995 ? 'bye' : 'champion';
  }
  const goal = {
    playoff: { suffix: 'Playoff', label: 'making the playoffs' },
    division: { suffix: 'Division', label: 'winning the division' },
    bye: { suffix: 'Bye', label: 'earning the No. 1 seed' },
    champion: { suffix: 'Champion', label: 'winning the Super Bowl' },
  }[state.rootingMetric];
  $('rooting-metric').value = state.rootingMetric;
  $('rooting-description').textContent = `Other open games that most affect the ${teamName(state.team)}’ chance of ${goal.label}.`;
  if (!state.result) {
    $('rooting-guide').innerHTML = '<div class="empty-state">Finding the games that move the needle…</div>';
    return;
  }
  const impacts = (state.result.impacts || []).map(impact => ({
    ...impact, game: state.games.get(impact.gameId),
    homeChance: impact[`home${goal.suffix}`], awayChance: impact[`away${goal.suffix}`],
  })).filter(impact => impact.game && impact.game.status !== 'final'
    && !state.picks[impact.gameId] && ![impact.game.home, impact.game.away].includes(state.team)
    && validNumber(impact.homeChance) && validNumber(impact.awayChance)
    && impact.homeSamples >= 100 && impact.awaySamples >= 100
  ).map(impact => ({
    ...impact, swing: Math.abs(impact.homeChance - impact.awayChance),
    samplingError: 1.96 * Math.sqrt(impact.homeChance * (1 - impact.homeChance) / impact.homeSamples
      + impact.awayChance * (1 - impact.awayChance) / impact.awaySamples),
  })).sort((a, b) => b.swing - a.swing)
    .filter(impact => impact.swing >= Math.max(.003, impact.samplingError)).slice(0, 4);
  if (!impacts.length) {
    $('rooting-guide').innerHTML = '<div class="empty-state"><strong>No clear outside swing yet.</strong>Other open results have little effect on this goal, or their estimated effect is too small to separate from sampling noise. Try a different goal above.</div>';
    return;
  }
  $('rooting-guide').innerHTML = impacts.map(impact => {
    const homeHelps = impact.homeChance > impact.awayChance;
    const winner = homeHelps ? impact.game.home : impact.game.away;
    const other = homeHelps ? impact.game.away : impact.game.home;
    const withWin = homeHelps ? impact.homeChance : impact.awayChance;
    const withLoss = homeHelps ? impact.awayChance : impact.homeChance;
    const samples = `${impact.homeSamples.toLocaleString()} home wins and ${impact.awaySamples.toLocaleString()} away wins sampled. Approximate 95% sampling error on the difference: ±${(impact.samplingError * 100).toFixed(1)} pp.`;
    return `<div class="rooting-item" title="${escapeHtml(samples)}"><img src="${teamLogo(winner)}" alt="" width="30" height="30" loading="lazy"><div class="rooting-item-main"><div class="rooting-team">Root for ${escapeHtml(teamName(winner))}</div><div class="rooting-matchup">${escapeHtml(impact.game.away)} at ${escapeHtml(impact.game.home)} · Week ${impact.game.week}</div><div class="rooting-detail">${escapeHtml(percent(withWin))} with a ${escapeHtml(winner)} win · ${escapeHtml(percent(withLoss))} with ${escapeHtml(other)}</div></div><div class="rooting-swing">${(impact.swing * 100).toFixed(1)}<small>pp swing</small></div></div>`;
  }).join('');
}
function renderDiagnostics() {
  const result = state.result;
  if (!result) return;
  const uncertainty = 1.96 * .5 / Math.sqrt(result.iterations) * 100;
  const fallback = validNumber(result.deepTiebreakRate) ? `${(result.deepTiebreakRate * 100).toFixed(2)}%` : 'an unreported share';
  $('simulation-details').textContent = `${result.iterations.toLocaleString()} simulated seasons for this scenario. With that sample, a 50% estimate has about ±${uncertainty.toFixed(1)} percentage points of Monte Carlo sampling error at 95% confidence; model uncertainty is additional. A deeper-tiebreak approximation was needed in ${fallback} of simulations.`;
}
function renderResults() {
  renderSummary(); renderStandings(); renderSeeds(); renderRooting(); renderDiagnostics();
}
function renderSources() {
  const data = state.data;
  $('season-label').textContent = `${data.season} NFL PLAYOFF SIMULATOR`;
  $('snapshot-label').textContent = `Snapshot ${dateLabel(data.generatedAt || data.asOf)}`;
  const warnings = Array.isArray(data.warnings) ? data.warnings.map(w => typeof w === 'string' ? w : w.message || String(w)) : [];
  const timestamp = new Date(data.asOf || data.generatedAt).getTime();
  if (Number.isFinite(timestamp) && Date.now() - timestamp > 36 * 3600000) warnings.unshift(`This snapshot is more than 36 hours old (${dateLabel(data.asOf || data.generatedAt, { long: true })}). Games and prices may have changed.`);
  $('notice').textContent = [...new Set(warnings)].join(' ');
  $('notice').hidden = warnings.length === 0;
  const sources = Array.isArray(data.sources) ? data.sources : [];
  $('source-list').innerHTML = sources.map(source => {
    let url = '#methodology';
    try { const candidate = new URL(source.url); if (candidate.protocol === 'https:' || candidate.protocol === 'http:') url = candidate.href; } catch { /* Keep invalid source URLs inert. */ }
    const label = source.asOf ? `As of ${dateLabel(source.asOf, { long: true })}` : `Fetched ${dateLabel(source.fetchedAt || data.generatedAt, { long: true })}`;
    const status = source.status && !['ok', 'current', 'fresh', 'available'].includes(source.status) ? ` · ${source.status}` : '';
    return `<div class="source-row"><div class="source-main"><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(source.name || 'Data source')} ↗</a>${source.detail ? `<span class="source-detail">${escapeHtml(source.detail)}</span>` : ''}</div><span>${escapeHtml(label + status)}</span></div>`;
  }).join('');
  $('ratings-body').innerHTML = [...data.teams].sort((a, b) => b.rating - a.rating || a.id.localeCompare(b.id)).map((team, index) => { const rating = validNumber(team.sourceRating) ? team.sourceRating : team.rating; return `<tr><td>${index + 1}</td><td><img src="${teamLogo(team.id)}" alt="" width="22" height="22" loading="lazy">${escapeHtml(team.name)}</td><td>${rating > 0 ? '+' : ''}${rating.toFixed(1)}</td></tr>`; }).join('');
  const model = data.model || {};
  const open = data.games.filter(g => g.status !== 'final');
  const priced = open.filter(g => ['moneyline', 'spread', 'odds-api'].includes(g.probabilitySource)).length;
  $('model-description').textContent = `${priced} of ${open.length} remaining games have posted market prices in this snapshot. Rating source: ${model.ratingSource || 'Inpredictable / betting markets'}. Home field: ${Number(model.homeFieldPoints || 0).toFixed(2)} points; spread-to-win scale: ${Number(model.spreadSigma || 0).toFixed(2)} points. The baseline tie probability is ${(Number(model.tieProbability || 0) * 100).toFixed(2)}%; selected ties are always honored.`;
}

function setRunning(running) {
  state.running = running;
  $('status-dot').classList.toggle('running', running);
}
function receiveProgress(message, runId, runFocus, runHasPicks, twoPhases) {
  if (runId !== state.runId) return;
  if (!message.result || !Array.isArray(message.result.teams)) throw new Error('The simulator returned an invalid result.');
  if (message.stage === 'baseline') {
    state.baseline = message.result;
    if (message.completed === message.total) state.baselineFocus = runFocus;
  } else {
    state.result = message.result;
    if (!runHasPicks) {
      state.baseline = message.result;
      if (message.completed === message.total) state.baselineFocus = runFocus;
    }
  }
  const stageName = message.stage === 'baseline' ? 'Computing unpicked baseline' : 'Simulating your scenario';
  $('simulation-status').textContent = `${stageName} · ${message.completed.toLocaleString()} / ${message.total.toLocaleString()} seasons`;
  const fraction = message.completed / message.total;
  const progress = twoPhases ? (message.stage === 'baseline' ? fraction / 2 : .5 + fraction / 2) : fraction;
  $('progress-bar').style.width = `${progress * 100}%`;
  renderResults();
}
function finishSimulation(runId) {
  if (runId !== state.runId) return;
  setRunning(false);
  $('progress-bar').style.width = '100%';
  $('simulation-status').textContent = `${(state.result?.iterations || ITERATIONS).toLocaleString()} simulated seasons · ${hasPicks() ? 'your picks applied' : 'market-based baseline'}`;
}
async function runOnMainThread(payload, runId, twoPhases) {
  // Module workers can be blocked by embedded browsers. Chunked main-thread work is slower
  // but keeps the page usable without inventing a substitute result.
  const { createSimulator } = await import('./engine.mjs');
  const runPhase = async (stage, picks) => {
    const simulator = createSimulator(payload.data, { picks, focusTeam: payload.focusTeam, seed: payload.seed });
    for (let completed = 0; completed < payload.iterations;) {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (runId !== state.runId) return false;
      const count = Math.min(200, payload.iterations - completed);
      const result = simulator.run(count);
      completed += count;
      // Redraw at the same cadence as the worker, while yielding more often.
      if (completed % 1000 === 0 || completed === payload.iterations) receiveProgress({ stage, result, completed, total: payload.iterations }, runId, payload.focusTeam, Object.keys(payload.picks).length > 0, twoPhases);
    }
    return true;
  };
  if (twoPhases && !await runPhase('baseline', {})) return;
  if (!await runPhase('scenario', payload.picks)) return;
  finishSimulation(runId);
}
function startSimulation() {
  if (!state.data) return;
  state.worker?.terminate(); state.worker = null;
  const runId = ++state.runId;
  const runFocus = state.team, runHasPicks = hasPicks();
  const baselineNeeded = !state.baseline || state.baseline.iterations < ITERATIONS;
  const twoPhases = baselineNeeded && runHasPicks;
  $('error-panel').hidden = true;
  if (!runHasPicks && state.baseline?.iterations === ITERATIONS && state.baselineFocus === state.team) {
    state.result = state.baseline; renderResults(); finishSimulation(runId); return;
  }
  state.result = null;
  renderResults();
  setRunning(true);
  $('simulation-status').textContent = twoPhases ? 'Computing the unpicked baseline…' : 'Simulating your scenario…';
  $('progress-bar').style.width = '0%';
  const payload = { data: state.data, picks: { ...state.picks }, focusTeam: runFocus, iterations: ITERATIONS, seed: SEED, baselineNeeded };
  let fallbackStarted = false;
  const fallback = async () => {
    if (fallbackStarted || runId !== state.runId) return;
    fallbackStarted = true;
    state.worker?.terminate(); state.worker = null;
    $('simulation-status').textContent = 'Calculating in browser compatibility mode…';
    try { await runOnMainThread(payload, runId, twoPhases); }
    catch (error) { if (runId === state.runId) showError(`Calculation failed: ${error.message || error}`); }
  };
  try {
    const worker = new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' });
    state.worker = worker;
    worker.onmessage = ({ data: message }) => {
      if (runId !== state.runId) return;
      try {
        if (message.type === 'progress') receiveProgress(message, runId, runFocus, runHasPicks, twoPhases);
        else if (message.type === 'complete') { finishSimulation(runId); worker.terminate(); state.worker = null; }
        else if (message.type === 'error') { worker.terminate(); state.worker = null; showError(`Calculation failed: ${message.message}`); }
      } catch (error) { worker.terminate(); state.worker = null; showError(error.message || String(error)); }
    };
    worker.onerror = event => { event.preventDefault(); fallback(); };
    worker.postMessage(payload);
  } catch { fallback(); }
}
function pickGame(id, pick) {
  const game = state.games.get(id);
  if (!game || game.status === 'final' || ![game.home, game.away, 'tie'].includes(pick)) return;
  if (state.picks[id] === pick) delete state.picks[id];
  else state.picks[id] = pick;
  saveSelections(); renderIdentity(); renderGames(); startSimulation();
  // Restore keyboard focus to the corresponding newly-rendered outcome button.
  const buttons = $('game-board').querySelectorAll('[data-game][data-pick]');
  for (const button of buttons) if (button.dataset.game === id && button.dataset.pick === pick) { button.focus({ preventScroll: true }); break; }
}
function selectTeam(id) {
  if (!state.teams.has(id) || state.team === id) return;
  state.team = id; state.conference = state.teams.get(id).conference; state.rootingManual = false;
  saveSelections(); renderIdentity(); renderGames(); startSimulation();
}
function teamRun(wins) {
  let count = 0;
  for (const game of state.data.games) {
    if (game.status === 'final' || ![game.home, game.away].includes(state.team)) continue;
    state.picks[game.id] = wins ? state.team : game.home === state.team ? game.away : game.home;
    count++;
  }
  if (!count) { showToast('This team has no remaining regular-season games.'); return; }
  saveSelections(); renderIdentity(); renderGames(); startSimulation();
  showToast(`${teamName(state.team)} picked to ${wins ? 'win' : 'lose'} all ${count} remaining games.`);
}
async function shareScenario() {
  const url = scenarioUrl();
  saveSelections();
  try {
    if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
    await navigator.clipboard.writeText(url);
    showToast('Scenario link copied. It includes your team and every locked pick.');
  } catch {
    $('share-fallback').hidden = false;
    $('share-url').value = url;
    $('share-url').focus(); $('share-url').select();
  }
}
function installEvents() {
  $('team-select').addEventListener('change', event => selectTeam(event.target.value));
  $('game-board').addEventListener('click', event => { const button = event.target.closest('[data-game][data-pick]'); if (button) pickGame(button.dataset.game, button.dataset.pick); });
  $('week-tabs').addEventListener('click', event => { const button = event.target.closest('[data-week]'); if (!button) return; state.week = Number(button.dataset.week); saveSelections(); renderGames(); });
  $('all-games-button').addEventListener('click', () => { state.filter = 'all'; renderGames(); });
  $('team-games-button').addEventListener('click', () => { state.filter = 'team'; renderGames(); });
  $('win-out-button').addEventListener('click', () => teamRun(true));
  $('lose-out-button').addEventListener('click', () => teamRun(false));
  $('reset-button').addEventListener('click', () => { state.picks = Object.create(null); saveSelections(); renderIdentity(); renderGames(); startSimulation(); showToast('All picks cleared. Showing the baseline.'); });
  $('share-button').addEventListener('click', shareScenario);
  $('close-share-button').addEventListener('click', () => { $('share-fallback').hidden = true; $('share-button').focus(); });
  $('standings-body').addEventListener('click', event => { const button = event.target.closest('[data-team]'); if (button) selectTeam(button.dataset.team); });
  document.querySelectorAll('[data-conference]').forEach(button => button.addEventListener('click', () => { state.conference = button.dataset.conference; renderIdentity(); renderStandings(); }));
  document.querySelectorAll('[data-sort]').forEach(button => button.addEventListener('click', () => { state.sort = button.dataset.sort; renderStandings(); }));
  $('rooting-metric').addEventListener('change', event => { state.rootingMetric = event.target.value; state.rootingManual = true; renderRooting(); });
  $('retry-button').addEventListener('click', () => state.data ? startSimulation() : init());
  window.addEventListener('hashchange', () => {
    if (!state.data || !decodeHash()) return;
    restoreSelections(); state.conference = state.teams.get(state.team).conference;
    renderIdentity(); renderGames(); startSimulation();
  });
  document.addEventListener('error', event => { if (event.target instanceof HTMLImageElement) event.target.style.visibility = 'hidden'; }, true);
}
async function init() {
  $('error-panel').hidden = true;
  $('loading-panel').hidden = false;
  try {
    const response = await fetch(new URL('./data/latest.json', import.meta.url), { cache: 'no-cache' });
    if (!response.ok) throw new Error(`The published season snapshot could not be retrieved (HTTP ${response.status}). Please try again shortly.`);
    const data = await response.json();
    validateData(data);
    state.data = data;
    state.teams = new Map(data.teams.map(team => [team.id, team]));
    state.games = new Map(data.games.map(game => [game.id, game]));
    calculateRecords();
    const remainingWeeks = data.games.filter(game => game.status !== 'final').map(game => game.week);
    state.week = remainingWeeks.length ? Math.min(...remainingWeeks) : data.currentWeek || 18;
    restoreSelections();
    state.conference = state.teams.get(state.team).conference;
    $('team-select').innerHTML = [...data.teams].sort((a, b) => a.name.localeCompare(b.name)).map(team => `<option value="${escapeHtml(team.id)}">${escapeHtml(team.name)}</option>`).join('');
    renderSources(); renderIdentity(); renderGames(); renderResults();
    $('loading-panel').hidden = true;
    $('simulator').hidden = false;
    startSimulation();
  } catch (error) { showError(error.message || String(error), { fatal: true }); }
}
installEvents();
init();
