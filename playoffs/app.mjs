import { createBracketPicker } from './bracket-ui.mjs?v=20261229-bracket';
import { bracketRequested } from './bracket-state.mjs?v=20261229-bracket';
import { week18Forecast } from './engine.mjs?v=20261229-bracket';
import { samplingPolicy } from './precision.mjs?v=20261205-scenario-audit';
import { formatPercent, formatPoints, formatPercentText } from './format.mjs?v=20261205-scenario-audit';
import { projectResult, estimateFor, modelEstimateFor, firstSeedMarketAnchor, estimateDifference as calibratedDifference } from './anchors.mjs?v=20261229-bracket';
import { applyFuturesQuotes } from './futures.mjs?v=20261219-exchanges';
import { applyTeamPalette } from './palette.mjs?v=20261205-scenario-audit';
import { createLeverageExplorer } from './leverage-ui.mjs?v=20261229-bracket';
import { createTreeExplorer } from './tree-ui.mjs?v=20261229-bracket';
import { applyGameBooks } from './game-books.mjs?v=20261224-books';
import { createLiveFeed } from './live.mjs?v=20261229-bracket';
import { createPathsViewport, pathsRequested, scenarioLocation, selectionSignature } from './paths-view.mjs?v=20261229-bracket';
import { selectableWeeks, selectedWeek } from './week-selection.mjs?v=20261210-current-week';
import { snapshotKey } from './leverage.mjs?v=20261229-bracket';
import { titleDiagnostic, titleMarketAnchor, titleQuote, withoutTitleCalibration } from './title.mjs?v=20261224-range';
import { firstSeedDiagnostic, firstSeedQuote, scenarioCalibrationKey, replayScenarioModel } from './first-seed.mjs?v=20261224-books';
import { anchorLabel, firstSeedDetails, marketName, marketUrl, quoteLabel, rangeLabel } from './market-labels.mjs?v=20261224-range';
const ITERATIONS = 20000;
const SEED = 20261205;
const isLiveProbability = game => ['kalshi-live', 'espn-live'].includes(game.probabilitySource);
const liveProvider = game => ['kalshi', 'kalshi-live'].includes(game.probabilitySource)
  || game.gameConsensus?.prices.some(p => p.book === 'Kalshi') ? 'Kalshi'
  : game.probabilitySource === 'espn-live' ? 'ESPN' : 'Pregame';
const liveQuoteTime = game => game.live?.quoteAsOf || game.live?.probabilityAsOf || null;
const $ = id => document.getElementById(id);
const state = {
  data: null, sourceData: null, teams: new Map(), games: new Map(), records: new Map(),
  team: 'BUF', week: null, conference: 'AFC', filter: 'all', sort: 'playoff',
  rootingMetric: 'playoff', rootingManual: false, picks: Object.create(null), baseline: null, result: null,
  rawResult: null, rawBaseline: null,
  worker: null, runId: 0, running: false, paused: false, plan: null, precisionMode: 'auto', toastTimer: null,
  preparing: false, preparationGeneration: 0, pendingModelKey: null, preparedModelKey: null,
  liveFeed: null, liveStatus: null, leverageExplorer: null, treeExplorer: null, precomputedPaths: null, refined: new Map(), refining: new Map(), branchRequests: new Map(), branchSerial: 0,
  pathsViewport: null, bracket: null, bracketViewport: null,
};
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const validNumber = value => typeof value === 'number' && Number.isFinite(value);
const teamName = id => state.teams.get(id)?.shortName || id;
const fullName = id => state.teams.get(id)?.name || id;
const teamLogo = id => `../picks/logos/${encodeURIComponent(id)}.png`;
const probability = p => Math.min(1, Math.max(0, Number(p) || 0));
const hasPicks = () => Object.keys(state.picks).length > 0;
const getRow = (result, team = state.team) => result?.teams?.find(row => row.id === team);

function displayPercent(estimate, { suffix = true } = {}) {
  if (!estimate) return '—';
  return formatPercent(estimate.probability, { suffix,
    samples: estimate.source === 'market' ? 0 : estimate.samples || 0,
    interval: estimate.interval, exact: estimate.exact === true });
}
function estimateLabel(estimate) {
  if (estimate?.source === 'mathematical') return estimate.probability === 1 ? 'Mathematically clinched' : 'Mathematically ruled out';
  return ({ market: quoteLabel(estimate?.anchor), 'market-calibrated': 'Market-calibrated model', 'conditional-market': 'Market-calibrated scenario',
    'conditional-market-model': `${anchorLabel(estimate?.anchor)} scenario`,
    'conditional-model': 'Scenario estimate', model: 'Model estimate', 'model-fallback': 'Model fallback' })[estimate?.source] || 'Calculating';
}
function effectiveSamplesLabel(estimate) {
  if (!['conditional-market', 'market-calibrated'].includes(estimate?.source) || !validNumber(estimate.effectiveSamples)) return '';
  const effective = Math.max(estimate.effectiveSamples > 0 ? 1 : 0, Math.round(estimate.effectiveSamples));
  return `${effective.toLocaleString()} effective samples`;
}
function estimateCaption(estimate, comparison = null) {
  if (!estimate || !validNumber(estimate.probability)) return 'Calculating…';
  if (estimate.source === 'mathematical') return escapeHtml(estimateLabel(estimate));
  const anchor = comparison || estimate.anchor;
  let label = escapeHtml(comparison
    ? `${quoteLabel(comparison)} ${formatPercent(comparison.probability)}`
    : estimateLabel(estimate));
  const sources = anchor?.marketSources || [];
  const url = anchor && marketUrl(sources.length === 1 ? sources[0].url : anchor.marketUrl);
  if (url) label = `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  const pieces = [label];
  const range = rangeLabel(anchor);
  if (range && ['bye', 'seed1', 'seedLe1', 'champion'].includes(anchor.metric))
    pieces.push(`${sources.length > 1 ? 'Weighted range' : 'Bid–ask range'} ${range}`);
  if (sources.length > 1) pieces.push(sources.map(source => `${escapeHtml(source.name)} ${escapeHtml(formatPercent(source.probability))}`).join(' · '));
  if ((anchor ? [anchor] : estimate.contributors || []).some(quote => quote?.stale)) pieces.push('Last known quote · refresh delayed');
  const asOf = anchor?.quoteAsOf;
  if (asOf) pieces.push(`${sources.length > 1 ? 'Oldest quote' : 'Quote checked'} ${escapeHtml(dateLabel(asOf))}`);
  const effective = effectiveSamplesLabel(estimate);
  if (effective) pieces.push(escapeHtml(effective));
  const warnings = (estimate.warnings || []).map(warning => typeof warning === 'string' ? warning : warning.message || '').filter(Boolean);
  if (warnings.length && estimate.source === 'model-fallback') pieces.push(escapeHtml(formatPercentText(warnings.join(' '))));
  return pieces.join('<br>');
}
function estimateDifference(current, baseline) {
  if (!validNumber(current?.probability) || !validNumber(baseline?.probability)) return null;
  if (current.source === 'market' && baseline.source === 'market') return null;
  return calibratedDifference(current, baseline);
}
// A scenario's change must use the same game model on both sides. Comparing a
// modeled scenario with a different market midpoint can make a loss look helpful.
function scenarioAnchor(metric, team = state.team) {
  return metric === 'champion' ? titleMarketAnchor(state.data, team) : null;
}
function comparisonBaseline(metric, team = state.team) {
  const samples = state.rawBaseline?.iterations || 0;
  if (hasPicks() && metric !== 'bye' && !scenarioAnchor(metric, team))
    return modelEstimateFor(getRow(state.rawBaseline, team), metric, samples);
  return estimateFor(getRow(state.baseline, team), metric, samples);
}
function treeModelBaseline() {
  const iterations = state.rawBaseline?.iterations || 0, row = getRow(state.rawBaseline);
  if (!row || iterations < ITERATIONS) return null;
  return { modelKey: snapshotKey(withoutTitleCalibration(state.data)), team: state.team, iterations,
    estimates: Object.fromEntries(['playoff', 'division', 'bye'].map(goal =>
      [goal, modelEstimateFor(row, goal, iterations)])) };
}
function reprojectResults() {
  if (!state.data) return;
  state.baseline = projectResult(state.data, state.rawBaseline, { baseline: state.rawBaseline, picks: {}, focusTeam: state.team });
  state.result = projectResult(state.data, state.rawResult, { baseline: state.rawBaseline, picks: { ...state.picks }, focusTeam: state.team });
}

function percent(p, { sign = true, samples = 0 } = {}) {
  return formatPercent(p, { suffix: sign, samples });
}
function delta(p, baseline, { compact = false, reference = 'baseline' } = {}) {
  if (!validNumber(p) || !validNumber(baseline)) return '';
  if (p === baseline) return compact ? '' : `No change from ${reference}`;
  return `${formatPoints(p - baseline)}${compact ? '' : ` vs. ${reference}`}`;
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
  // Earlier season files predate the Week 18 parameter published by build.py.
  data.model.byeRestPoints ??= 9.6;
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
    state.week = selectedWeek(state.data);
    showToast('This link is for another season. Showing the current season without its picks.');
    return;
  }
  if (state.teams.has(saved.team)) state.team = saved.team;
  state.week = selectedWeek(state.data, saved.week);
  state.picks = validPicks(saved.picks);
  const discarded = Object.keys(saved.picks || {}).length - Object.keys(state.picks).length;
  if (discarded > 0) showToast('Outdated or completed-game picks were removed from this scenario.');
}
function currentView() {
  if (state.bracketViewport?.isOpen() || bracketRequested(location.hash)) return 'bracket';
  return state.pathsViewport?.isOpen() || pathsRequested(location.hash) ? 'paths' : null;
}
function linkedBracket() {
  const params = new URLSearchParams(location.hash.slice(1));
  return Number(params.get('s')) === state.data.season ? params.get('b') : null;
}
function scenarioUrl(view = currentView(), bracket = state.bracketViewport?.isOpen() ? state.bracket.code() : linkedBracket()) {
  return scenarioLocation(location.href, { season: state.data.season, team: state.team,
    week: state.week, picks: state.picks, view, bracket });
}
function saveSelections({ updateUrl = true } = {}) {
  try { localStorage.setItem(`playoff-lab:${state.data.season}`, JSON.stringify({ season: state.data.season, team: state.team, week: state.week, picks: state.picks })); } catch { /* Saving is optional; simulations still work. */ }
  if (updateUrl) try { history.replaceState(history.state, '', scenarioUrl()); } catch { /* Some embedded contexts restrict history. */ }
}

function renderIdentity() {
  const team = state.teams.get(state.team);
  $('team-select').value = state.team;
  $('paths-team-select').value = state.team;
  $('team-select').title = team.name;
  $('selected-logo').src = teamLogo(state.team);
  $('selected-logo').style.visibility = 'visible';
  const palette = applyTeamPalette(team);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', palette.primary);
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
  const weeks = selectableWeeks(state.data);
  $('week-tabs').innerHTML = weeks.map(week => `<button type="button" data-week="${week}" class="${week === state.week ? 'active' : ''}" aria-pressed="${week === state.week}">Week ${week}</button>`).join('');
}
function sourcePresentation(game) {
  const source = game.probabilitySource || 'rating';
  if (source === 'game-consensus') {
    const prices = game.gameConsensus.prices;
    const adjusted = state.data.model?.firstSeedCalibration?.changedGameIds?.includes(game.id);
    return { label: adjusted ? 'Market range' : prices.length > 1 ? 'Market average' : prices[0].book,
      rating: false, adjusted, title: adjusted ? 'Only the Kalshi part of the average moves within its bid–ask range.' : game.probabilityDetail };
  }
  if (source === 'kalshi' && state.data.model?.firstSeedCalibration?.changedGameIds?.includes(game.id)) {
    return { label: 'Kalshi range', rating: false, adjusted: true,
      title: 'The model uses a price inside both team contracts’ bid–ask ranges.' };
  }
  if (isLiveProbability(game) || source === 'kalshi') {
    const provider = liveProvider(game), timestamp = liveQuoteTime(game);
    return { label: game.live?.stale ? `${provider} stale` : provider === 'Kalshi' ? source === 'kalshi' ? 'Kalshi odds' : 'Kalshi live' : 'ESPN fallback', rating: false,
      title: `${provider === 'Kalshi' ? 'Kalshi game-winner market estimate' : 'ESPN in-game win probability, used when a usable Kalshi market is unavailable'}${timestamp ? ` observed ${dateLabel(timestamp, { long: true })}` : ''}${validNumber(game.live?.spread) ? `; bid–ask quote spread ${formatPoints(game.live.spread, { signed: false })}` : ''}${game.live?.singleContract ? '; one quoted outcome, with the opposing side inferred' : ''}${game.live?.stale ? '; last-known estimate, not a fresh live quote' : ''}` };
  }
  if (game.status === 'in_progress') return { label: source === 'rating' ? 'Pregame model' : 'Pregame odds', rating: source === 'rating',
    title: 'No fresh live win probability is available. This estimate still uses the pregame snapshot.' };
  if (source === 'moneyline') return { label: 'Moneyline', rating: false, title: 'Two-sided moneyline, with bookmaker margin removed' };
  if (source === 'odds-api') return { label: 'Book odds', rating: false, title: 'Moneyline consensus at the published snapshot time' };
  if (source === 'spread') return { label: 'Spread', rating: false, title: 'Posted point spread converted to win probability' };
  if (state.data.model?.firstSeedCalibration?.changedGameIds?.includes(game.id))
    return { label: 'Market-fitted model', rating: true, adjusted: true,
      title: 'The league model estimates this game from ratings and all available #1 seed prices. Switching teams keeps these odds.' };
  if (source === 'market-calibrated-rating') return { label: 'Market-fitted model', rating: true,
    title: 'An inferred game probability from ratings fitted to available game and futures markets; not a direct game quote' };
  return { label: 'Ratings', rating: true, title: 'Team-strength estimate; no posted market price for this game' };
}
function restDetails(game, forecast) {
  if (!forecast) return '';
  return ['home', 'away'].map(side => {
    const clinch = forecast[`${side}Clinch`];
    if (!(clinch > 0)) return '';
    const win = home => escapeHtml(percent(side === 'home' ? home : 1 - home));
    const team = escapeHtml(game[side]);
    return `<p class="game-quote-time"><strong>${team} win estimates</strong><br>${win(game.homeWinProbability)} if starters play<br>${win(forecast[`${side}Rest`])} if starters rest<br>${escapeHtml(percent(clinch))} chance ${team} clinches #1 before Week 18.</p>`;
  }).join('');
}
function bookDetails(game, adjusted) {
  const prices = game.gameConsensus?.prices;
  if (!prices || game.status !== 'scheduled') return '';
  const home = game.homeWinProbability >= .5;
  const rows = prices.map(price => {
    const chance = home ? price.homeWinProbability : 1 - price.homeWinProbability;
    const line = home ? price.homeMoneyline : price.awayMoneyline;
    const extra = price.book === 'Kalshi' ? 'Bid–ask spread ' + formatPoints(game.live.spread, { signed: false })
      : price.provider + ' · ' + (line > 0 ? '+' : '') + line;
    const title = extra + ' · ' + dateLabel(price.observedAt, { long: true });
    return `<span title="${escapeHtml(title)}">${escapeHtml(price.book)} ${(100 * chance).toFixed(1)}%</span>`;
  });
  return `<p class="game-quote-time"><strong>${escapeHtml(home ? game.home : game.away)} win odds</strong><br>${rows.join('<br>')}${adjusted ? '<br>Kalshi range applied' : ''}<br>Checked ${escapeHtml(dateLabel(game.probabilityAsOf))}</p>`;
}
function gameCard(game) {
  const final = game.status === 'final', pick = state.picks[game.id], inProgress = game.status === 'in_progress';
  const source = sourcePresentation(game);
  const kickoff = game.kickoffTbd ? 'Time TBD' : kickoffLabel(game.kickoff);
  const when = state.filter === 'team' ? `W${game.week} · ${kickoff}` : kickoff;
  const forecast = game.week === 18 ? week18Forecast(state.data, game, state.picks) : null;
  const homeP = probability(forecast?.homeWinProbability ?? game.homeWinProbability), awayP = 1 - homeP;
  const observed = liveQuoteTime(game);
  const rangeNote = source.adjusted && game.probabilitySource === 'kalshi'
    ? `<br>${escapeHtml(game.home)} midpoint ${escapeHtml(percent(game.live.kalshiQuote.homeWinProbability))}` : '';
  const note = final ? 'Final result' : pick ? `${pick === 'tie' ? 'Tie' : teamName(pick)} locked` : inProgress ? `${source.label}${observed ? ` · ${dateLabel(observed)}` : ''}` : game.neutral ? 'Neutral site' : `${game.away} at ${game.home}`;
  const teamButton = (id, isHome) => {
    const score = isHome ? game.homeScore : game.awayScore;
    const otherScore = isHome ? game.awayScore : game.homeScore;
    const liveScore = isHome ? game.live?.homeScore : game.live?.awayScore;
    const isChosen = pick === id;
    const title = final ? `${fullName(id)}: ${score}` : `${fullName(id)} win, ${percent(isHome ? homeP : awayP)} chance excluding ties. ${isChosen ? 'Click to clear this pick.' : 'Click to lock this result.'}`;
    return `<button type="button" class="team-pick${isChosen ? ' chosen' : ''}${final && score > otherScore ? ' won' : ''}" data-game="${escapeHtml(game.id)}" data-pick="${escapeHtml(id)}" aria-label="${escapeHtml(title)}" aria-pressed="${isChosen}" ${final ? 'disabled' : ''}><img src="${teamLogo(id)}" alt="" loading="lazy" width="29" height="25"><span class="team-code">${escapeHtml(id)}</span>${inProgress && validNumber(liveScore) ? `<span class="live-score" aria-label="Current score ${liveScore}">${liveScore}</span>` : ''}<span class="team-percentage">${escapeHtml(final ? score : percent(isHome ? homeP : awayP))}</span></button>`;
  };
  const clock = game.live?.statusDetail || [game.live?.period ? `Q${game.live.period}` : '', game.live?.clock || ''].filter(Boolean).join(' · ') || 'In progress';
  const liveHeader = inProgress ? `<span class="game-live-header"><strong>${isLiveProbability(game) && !game.live?.stale ? 'LIVE' : 'IN PROGRESS'}</strong><span>${escapeHtml(clock)}</span></span>` : `<time datetime="${escapeHtml(game.kickoff)}" title="${escapeHtml(dateLabel(game.kickoff, { long: true }))}">${escapeHtml(when)}</time>`;
  return `<article class="game-card${pick ? ' has-pick' : ''}${final ? ' final' : ''}${inProgress ? ' in-progress' : ''}" aria-label="${escapeHtml(`${fullName(game.away)} at ${fullName(game.home)}, week ${game.week}`)}"><div class="game-meta">${liveHeader}${final ? '<span>FINAL</span>' : `<span class="game-source${source.rating ? ' ratings' : ''}" title="${escapeHtml(formatPercentText(inProgress || source.adjusted ? source.title : game.probabilityDetail || source.title))}"><i class="legend-marker ${source.rating ? 'ratings' : 'market'}"></i>${source.label}</span>`}</div><div class="game-teams">${teamButton(game.away, false)}${teamButton(game.home, true)}</div><div class="game-pick-footer"><span class="game-note" title="${escapeHtml(note)}">${escapeHtml(note)}</span>${final ? '' : `<button type="button" class="tie-pick${pick === 'tie' ? ' chosen' : ''}" data-game="${escapeHtml(game.id)}" data-pick="tie" aria-pressed="${pick === 'tie'}" aria-label="Pick a tie between ${escapeHtml(fullName(game.away))} and ${escapeHtml(fullName(game.home))}">Tie</button>`}</div>${(inProgress || game.probabilitySource === 'kalshi') && observed ? `<p class="game-quote-time">${escapeHtml(liveProvider(game))} as of ${escapeHtml(dateLabel(observed))}${validNumber(game.live?.spread) ? `<br>Bid–ask spread ${escapeHtml(formatPoints(game.live.spread, { signed: false }))}` : ''}${rangeNote}${game.live?.singleContract ? '<br>One quoted outcome' : ''}</p>` : ''}${bookDetails(game, source.adjusted)}${restDetails(game, forecast)}</article>`;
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
  const conference = state.teams.get(state.team)?.conference || 'conference';
  const labels = [['playoff', 'Make the playoffs'], ['division', 'Win the division'], ['bye', '#1 seed'], ['champion', 'Win the Super Bowl'],
    ['hostConference', `Host the ${conference} title game`]];
  $('summary-cards').innerHTML = labels.map(([key, label]) => {
    const samples = state.rawResult?.iterations || 0;
    const estimate = estimateFor(row, key, samples), baseEstimate = comparisonBaseline(key);
    const value = estimate?.probability, ready = validNumber(value);
    const marketBase = scenarioAnchor(key);
    const comparison = key === 'bye' && !hasPicks() && !estimate.exact ? firstSeedQuote(state.data, state.team) : null;
    const raw = getRow(state.rawBaseline)?.[key];
    const showModel = key === 'champion' && !marketBase && baseline?.estimates?.champion?.source === 'market'
      && validNumber(raw) && state.rawBaseline.iterations >= ITERATIONS;
    const modelLabel = showModel ? `Unpicked model ${formatPercent(raw, { samples: state.rawBaseline.iterations })}` : '';
    const reference = marketBase ? `${marketName(marketBase)} ${formatPercent(marketBase.probability)}`
      : key === 'bye' && validNumber(baseEstimate?.probability) ? `unpicked model ${displayPercent(baseEstimate)}`
      : modelLabel.toLowerCase() || 'model baseline';
    const difference = hasPicks() ? delta(value, baseEstimate?.probability, { reference })
      : comparison ? 'Model estimate' : modelLabel || 'Unpicked baseline';
    const comparisonTitle = ready && hasPicks() ? marketBase
      ? `${quoteLabel(marketBase)} of ${formatPercent(marketBase.probability)} used to fit the Super Bowl model before your picks.`
      : 'Compared with the same game-odds model before your picks.' : '';
    return `<div class="summary-card" data-metric="${key}"><div class="summary-label">${label}</div><div class="summary-value${!ready ? ' pending-value' : ''}">${escapeHtml(displayPercent(estimate, { suffix: false }))}${ready ? '<span class="percent-sign">%</span>' : ''}</div><div class="summary-detail ${hasPicks() ? deltaClass(value, baseEstimate?.probability) : ''}" title="${escapeHtml(comparisonTitle)}">${ready ? escapeHtml(difference || 'Comparing with baseline…') : 'Calculating…'}</div><div class="summary-uncertainty">${estimateCaption(estimate, comparison)}</div></div>`;
  }).join('');
  $('expected-wins').textContent = state.rawResult?.iterations > 0 && row && validNumber(row.expectedWins) ? `Projected wins: ${row.expectedWins.toFixed(1)}${hasPicks() && validNumber(baseline?.expectedWins) ? ` · baseline ${baseline.expectedWins.toFixed(1)}` : ''}` : '';
}

function renderStandings() {
  const resultMap = new Map((state.result?.teams || []).map(row => [row.id, row]));
  const teams = state.data.teams.filter(team => team.conference === state.conference).sort((a, b) => (resultMap.get(b.id)?.[state.sort] ?? b.rating) - (resultMap.get(a.id)?.[state.sort] ?? a.rating) || a.id.localeCompare(b.id));
  $('standings-body').innerHTML = teams.map(team => {
    const row = resultMap.get(team.id);
    const cells = ['playoff', 'division', 'bye', 'champion'].map(key => {
      const estimate = estimateFor(row, key, state.rawResult?.iterations || 0);
      const source = estimate?.source === 'mathematical' ? estimate.probability === 1 ? 'Clinched' : 'Ruled out'
        : ({ market: marketName(estimate?.anchor), 'market-calibrated': 'Calibrated', 'conditional-market': 'Calibrated', 'conditional-market-model': 'Anchored', 'conditional-model': 'Scenario', model: 'Model', 'model-fallback': 'Fallback' })[estimate?.source] || '';
      const base = comparisonBaseline(key, team.id);
      return `<td title="${escapeHtml(estimateLabel(estimate))}"><span class="table-chance">${escapeHtml(displayPercent(estimate))}</span>${key === 'playoff' && hasPicks() ? `<span class="table-delta ${deltaClass(estimate.probability, base.probability)}" title="Change from the model baseline">${escapeHtml(delta(estimate.probability, base.probability, { compact: true }) || '—')}</span>` : `<span class="table-delta">${escapeHtml(source)}</span>`}</td>`;
    }).join('');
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
  if (!row || !Array.isArray(row.seeds) || !(state.rawResult?.iterations > 0)) {
    $('seed-chart').innerHTML = Array.from({ length: 8 }, (_, i) => `<div class="seed-column skeleton"><span class="seed-value">—</span><div class="seed-bar-track"><div class="seed-bar" style="height:0"></div></div><span class="seed-label">${i < 7 ? i + 1 : 'Out'}</span></div>`).join('');
    $('seed-chart').setAttribute('aria-label', 'Seed probabilities are being calculated');
    return;
  }
  const raw = getRow(state.rawResult);
  const values = [...raw.seeds, 1 - raw.playoff];
  const estimates = values.map((_, i) => {
    const metric = i < 7 ? `seed${i + 1}` : 'out';
    return row.certainties?.[metric] || modelEstimateFor(raw, metric, state.rawResult.iterations);
  });
  const labels = values.map((p, i) => `${i < 7 ? `Seed ${i + 1}` : 'Miss playoffs'}: ${displayPercent(estimates[i])}. ${estimateLabel(estimates[i])}`);
  $('seed-chart').setAttribute('aria-label', `${fullName(state.team)}. ${labels.join('. ')}`);
  $('seed-chart').innerHTML = values.map((p, i) => `<div class="seed-column" title="${escapeHtml(labels[i])}"><span class="seed-value">${escapeHtml(displayPercent(estimates[i]))}</span><div class="seed-bar-track"><div class="seed-bar" style="height:${Math.max(p > 0 ? 1.5 : 0, probability(p) * 100)}%"></div></div><span class="seed-label">${i < 7 ? i + 1 : 'Out'}</span></div>`).join('');
}
function renderRooting() {
  const goal = {
    playoff: { suffix: 'Playoff', label: 'making the playoffs' },
    division: { suffix: 'Division', label: 'winning the division' },
    bye: { suffix: 'Bye', label: 'earning the #1 seed' },
    champion: { suffix: 'Champion', label: 'winning the Super Bowl' },
  }[state.rootingMetric];
  $('rooting-metric').value = state.rootingMetric;
  $('precision-goal').value = state.rootingMetric;
  $('rooting-description').textContent = `Other open games that most affect the ${teamName(state.team)}’ chance of ${goal.label}.`;
  if (!state.result) {
    $('rooting-guide').innerHTML = '<div class="empty-state">Finding the games that move the needle…</div>';
    return;
  }
  const impacts = (state.result.impacts || []).map(impact => {
    const refined = state.refined.get(impact.gameId);
    const home = refined ? getRow(refined.homeResult) : null, away = refined ? getRow(refined.awayResult) : null;
    const homeSamples = refined ? refined.iterationsPerBranch : impact.homeSamples;
    const awaySamples = refined ? refined.iterationsPerBranch : impact.awaySamples;
    const homeEstimate = home ? estimateFor(home, state.rootingMetric, homeSamples) : impact.homeEstimates?.[state.rootingMetric]
      || estimateFor({ [state.rootingMetric]: impact[`home${goal.suffix}`] }, state.rootingMetric, homeSamples);
    const awayEstimate = away ? estimateFor(away, state.rootingMetric, awaySamples) : impact.awayEstimates?.[state.rootingMetric]
      || estimateFor({ [state.rootingMetric]: impact[`away${goal.suffix}`] }, state.rootingMetric, awaySamples);
    return { ...impact, game: state.games.get(impact.gameId), direct: !!refined,
      homeChance: homeEstimate.probability, awayChance: awayEstimate.probability,
      homeSamples, awaySamples, homeEstimate, awayEstimate };
  }).filter(impact => impact.game && impact.game.status !== 'final'
    && !state.picks[impact.gameId] && ![impact.game.home, impact.game.away].includes(state.team)
    && validNumber(impact.homeChance) && validNumber(impact.awayChance)
    && impact.homeSamples >= 100 && impact.awaySamples >= 100
  ).map(impact => ({
    ...impact, swing: Math.abs(impact.homeChance - impact.awayChance),
    difference: estimateDifference(impact.homeEstimate, impact.awayEstimate),
  })).sort((a, b) => b.swing - a.swing)
    .filter(impact => impact.swing >= .003 && impact.difference && (impact.difference.low > 0 || impact.difference.high < 0)).slice(0, 4);
  if (!impacts.length) {
    $('rooting-guide').innerHTML = '<div class="empty-state"><strong>No clear outside swing yet.</strong>Other open results have little effect on this goal, or their estimated effect is too small to separate from sampling noise. Try a different goal above.</div>';
    return;
  }
  $('rooting-guide').innerHTML = impacts.map(impact => {
    const homeHelps = impact.homeChance > impact.awayChance;
    const winner = homeHelps ? impact.game.home : impact.game.away;
    const other = homeHelps ? impact.game.away : impact.game.home;
    const withWin = homeHelps ? impact.homeEstimate : impact.awayEstimate;
    const withLoss = homeHelps ? impact.awayEstimate : impact.homeEstimate;
    const samples = `${impact.homeSamples.toLocaleString()} home wins and ${impact.awaySamples.toLocaleString()} away wins sampled. ${estimateLabel(impact.homeEstimate)}. ${effectiveSamplesLabel(impact.homeEstimate)}.`;
    return `<div class="rooting-item" title="${escapeHtml(samples)}"><img src="${teamLogo(winner)}" alt="" width="30" height="30" loading="lazy"><div class="rooting-item-main"><div class="rooting-team">Root for ${escapeHtml(teamName(winner))}</div><div class="rooting-matchup">${escapeHtml(impact.game.away)} at ${escapeHtml(impact.game.home)} · Week ${impact.game.week}</div><div class="rooting-detail">${escapeHtml(displayPercent(withWin))} with a ${escapeHtml(winner)} win · ${escapeHtml(displayPercent(withLoss))} with ${escapeHtml(other)}</div><div class="rooting-refinement"><span>${impact.direct ? `${impact.homeSamples.toLocaleString()} direct samples per winner` : `${Math.min(impact.homeSamples, impact.awaySamples).toLocaleString()}+ samples per winner`}</span><button type="button" data-refine-game="${escapeHtml(impact.gameId)}" ${state.refining.has(impact.gameId) ? 'disabled' : ''}>${state.refining.has(impact.gameId) ? 'Refining…' : impact.direct ? 'Refine more' : 'Refine'}</button></div></div><div class="rooting-swing">${escapeHtml(formatPoints(impact.swing, { signed: false, suffix: false }))}<small>pp swing</small></div></div>`;
  }).join('');
}
function renderDiagnostics() {
  const result = state.result;
  if (!result) return;
  const fallback = validNumber(result.deepTiebreakRate) ? formatPercent(result.deepTiebreakRate, { exact: true }) : 'an unreported share';
  const policy = samplingPolicy(state.precisionMode);
  const market = firstSeedQuote(state.data, state.team);
  const model = getRow(state.rawBaseline)?.bye;
  let comparison = '';
  const pct = value => (100 * value).toFixed(2) + '%';
  if (market && validNumber(model) && state.rawBaseline.iterations >= ITERATIONS) {
    const fit = firstSeedDiagnostic(state.data, state.team);
    const count = state.data.model?.firstSeedCalibration?.changedGameIds?.length;
    const reason = {
      mathematical: 'The standings already decide this outcome.',
      'no-eligible-games': 'No eligible unpriced games can move this forecast.',
      infeasible: 'The model could not match this price by adjusting unpriced games.',
      'in-range': 'The simulation is inside the bid–ask range.',
      compromise: 'The shared model balances all teams’ #1 seed prices with their matchup strength.',
    }[fit?.status] || 'No matching market fit is available.';
    comparison = ` ${state.team} #1 seed before picks · simulation ${pct(model)} · ${quoteLabel(market)} ${pct(market.probability)}. ${firstSeedMarketAnchor(state.data, state.team)
      ? count ? `The league model adjusted ${count} ${count === 1 ? 'game' : 'games'}. Tight game prices stayed fixed.`
        : 'The initial simulation matched the market.'
      : reason} Scenario changes use the unpicked model.`;
    if (fit?.validation?.passed === false) comparison += ' The independent simulation showed more variation than expected.';
  }
  const title = titleQuote(state.data, state.team);
  const baseTitle = getRow(state.rawBaseline)?.champion;
  if (title && validNumber(baseTitle) && state.rawBaseline.iterations >= ITERATIONS) {
    const fit = titleDiagnostic(state.data, state.team);
    comparison += ` ${state.team} Super Bowl before picks · Kalshi ${pct(title.probability)} · model ${pct(baseTitle)}. ${titleMarketAnchor(state.data, state.team)
      ? 'The shared playoff model matched this Kalshi price in the initial simulation.'
      : fit?.status === 'in-range' ? 'The simulation is inside the bid–ask range. Scenario changes use the unpicked model.'
      : fit?.status === 'approximate' ? 'The shared playoff model fits all teams’ prices together and differs from this quote. Scenario changes use the unpicked model.'
      : 'The playoff bracket could not reproduce this price. Scenario changes use the unpicked model.'}`;
    if (fit?.validation?.passed === false)
      comparison += ' The independent simulation differed from the Kalshi price.';
  }
  $('simulation-details').textContent = `${(state.rawResult?.iterations || 0).toLocaleString()} valid simulated seasons, with every selected outcome forced in every season.${comparison} Adaptive sampling limits simulation noise internally, with up to ${policy.max.toLocaleString()} automatic samples in this mode. Pause and Run more preserve accumulated samples. A deeper-tiebreak approximation was used in ${fallback} of simulations.`;
}

function renderResults() {
  renderSummary(); renderStandings(); renderSeeds(); renderRooting(); renderDiagnostics();
  if (state.preparing) return;
  state.leverageExplorer?.updateBaseline(state.team, comparisonBaseline('bye'));
  state.treeExplorer?.updateScenario({ row: getRow(state.result), result: state.result, iterations: state.rawResult?.iterations || 0,
    picks: { ...state.picks }, running: state.running, modelBaseline: treeModelBaseline() });
}
function renderSources() {
  const data = state.data;
  $('season-label').textContent = `${data.season} NFL PLAYOFF SIMULATOR`;
  $('snapshot-label').textContent = `Snapshot ${dateLabel(data.generatedAt || data.asOf)}`;
  let warnings = Array.isArray(data.warnings) ? data.warnings.map(w => typeof w === 'string' ? w : w.message || String(w)) : [];
  warnings.push(...(data.futures?.warnings || []).map(w => typeof w === 'string' ? w : w.message || String(w)));
  const inProgress = data.games.filter(g => g.status === 'in_progress');
  warnings = warnings.filter(w => !data.games.some(g => g.status === 'final' && w.startsWith(`${g.id}: more than eight hours`)));
  if (inProgress.length && inProgress.every(g => isLiveProbability(g) && !g.live?.stale)) warnings = warnings.filter(w => !w.startsWith('Games in progress use the snapshot'));
  else if (inProgress.some(g => isLiveProbability(g))) warnings = warnings.map(w => w.startsWith('Games in progress use the snapshot') ? 'Some in-progress probabilities are stale or still use pregame estimates. Each game identifies its source.' : w);
  if (!inProgress.length) warnings = warnings.filter(w => !w.startsWith('Games in progress use the snapshot'));
  const timestamp = new Date(data.asOf || data.generatedAt).getTime();
  const oldSnapshot = Number.isFinite(timestamp) && Date.now() - timestamp > 36 * 3600000;
  $('notice').textContent = oldSnapshot ? `Season snapshot: ${dateLabel(data.asOf || data.generatedAt)}. Some ratings or results may be out of date.` : '';
  $('notice').hidden = !oldSnapshot;
  // Build-time failures describe the saved snapshot, not the current live feed.
  // Keep their details under the hood even after a browser refresh recovers.
  $('snapshot-notes').innerHTML = [...new Set(warnings)].map(warning => `<li>${escapeHtml(formatPercentText(warning))}</li>`).join('');
  $('snapshot-notes-heading').textContent = `Snapshot notes · ${dateLabel(data.generatedAt || data.asOf)}`;
  $('snapshot-notes-section').hidden = warnings.length === 0;
  const seedDetails = firstSeedDetails(firstSeedQuote(data, state.team), escapeHtml);
  $('first-seed-source').innerHTML = seedDetails;
  $('first-seed-source').hidden = !seedDetails;
  const sources = Array.isArray(data.sources) ? [...data.sources] : [];
  if (data.futures?.quotes?.length) {
    const quotes = data.futures.quotes, times = quotes.map(quote => quote.quoteAsOf).filter(Boolean).sort();
    sources.push({ name: 'Kalshi playoff, seeding and title futures', url: 'https://kalshi.com/sports/football',
      asOf: times[0] || null, fetchedAt: data.futures.capturedAt,
      status: data.futures.stale || quotes.some(quote => quote.stale) ? 'stale / last-known quotes' : 'available',
      detail: `${quotes.length} Kalshi quotes. The #1 seed forecast counts simulated seasons. We fit all teams’ #1 seed prices together and allow for wide bid–ask spreads. Other matching futures show Kalshi prices before picks. Changing teams keeps the same game odds.` });
  }
  for (const [provider, url] of [['VegasInsider', 'https://www.vegasinsider.com/nfl/odds/las-vegas/'],
    ['SportsLine', 'https://www.sportsline.com/nfl/odds/']]) {
    const prices = data.games.flatMap(g => g.gameConsensus?.prices || []).filter(p => p.provider === provider);
    if (!prices.length) continue;
    const counts = ['DraftKings', 'FanDuel'].map(book => {
      const count = prices.filter(p => p.book === book).length;
      return count && book + ' (' + count + ' games)';
    }).filter(Boolean);
    sources.push({ name: provider + ' NFL moneylines', url, asOf: prices.map(p => p.observedAt).sort()[0],
      detail: counts.join(' · ') + '. Each book counts once per game after removing its margin. Times show when we checked the lines.' });
  }
  for (const provider of ['Kalshi', 'ESPN']) {
    const selected = data.games.filter(g => g.status !== 'final' && liveProvider(g) === provider);
    if (!selected.length) continue;
    const timestamps = selected.map(liveQuoteTime).filter(Boolean).sort();
    sources.push({ name: provider === 'Kalshi' ? 'Kalshi game-winner markets' : 'ESPN live win probability fallback',
      url: provider === 'Kalshi' ? selected.find(g => g.live?.marketUrl)?.live.marketUrl || 'https://kalshi.com/sports/football' : 'https://www.espn.com/nfl/scoreboard',
      asOf: timestamps[0] || null, fetchedAt: state.liveStatus?.checkedAt || null,
      status: selected.some(g => g.live?.stale) ? 'stale / last-known quote' : 'available',
      detail: `${provider === 'Kalshi' ? 'Kalshi contributes to pregame averages and takes priority in play.' : 'ESPN probabilities fill gaps when no usable matching Kalshi quote is available.'} Each game labels its source and quote time; the timestamp here is the oldest selected quote from this provider.` });
  }
  $('source-list').innerHTML = sources.map(source => {
    let url = '#methodology';
    try { const candidate = new URL(source.url); if (candidate.protocol === 'https:' || candidate.protocol === 'http:') url = candidate.href; } catch { /* Keep invalid source URLs inert. */ }
    const label = source.asOf ? `As of ${dateLabel(source.asOf, { long: true })}` : `Fetched ${dateLabel(source.fetchedAt || data.generatedAt, { long: true })}`;
    const status = source.status && !['ok', 'current', 'fresh', 'available'].includes(source.status) ? ` · ${source.status}` : '';
    return `<div class="source-row"><div class="source-main"><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(source.name || 'Data source')}</a>${source.detail ? `<span class="source-detail">${escapeHtml(formatPercentText(source.detail))}</span>` : ''}</div><span>${escapeHtml(label + status)}</span></div>`;
  }).join('');
  $('ratings-body').innerHTML = [...data.teams].sort((a, b) => b.rating - a.rating || a.id.localeCompare(b.id)).map((team, index) => { const rating = team.rating; return `<tr><td>${index + 1}</td><td><img src="${teamLogo(team.id)}" alt="" width="22" height="22" loading="lazy">${escapeHtml(team.name)}</td><td>${rating > 0 ? '+' : ''}${rating.toFixed(1)}</td></tr>`; }).join('');
  const model = data.model || {};
  const open = data.games.filter(g => g.status !== 'final');
  const priced = open.filter(g => ['moneyline', 'spread', 'odds-api', 'kalshi', 'kalshi-live', 'game-consensus'].includes(g.probabilitySource)).length;
  $('model-description').textContent = `${priced} of ${open.length} remaining games have posted market prices in this snapshot. Rating source: ${model.ratingSource || 'Inpredictable / betting markets'}. Home field: ${Number(model.homeFieldPoints || 0).toFixed(2)} points; spread-to-win scale: ${Number(model.spreadSigma || 0).toFixed(2)} points. The baseline tie probability is ${formatPercent(Number(model.tieProbability || 0), { exact: true })}; selected ties are always honored.`;
}

function setRunning(running) {
  state.running = running;
  $('status-dot').classList.toggle('running', running);
  $('pause-simulation').textContent = running ? 'Pause' : state.paused ? 'Resume' : 'Complete';
  $('pause-simulation').disabled = !running && !state.paused;
  $('more-simulations').disabled = !(state.rawResult?.iterations > 0);
}
function goalLabel() {
  return { playoff: 'playoffs', division: 'division title', bye: '#1 seed', champion: 'Super Bowl title' }[state.rootingMetric];
}
function renderSampling() {
  $('precision-mode').value = state.precisionMode;
  $('precision-goal').value = state.rootingMetric;
  const samples = state.rawResult?.iterations || 0, plan = state.plan;
  const estimate = estimateFor(getRow(state.result), state.rootingMetric, samples);
  if (!samples) {
    $('simulation-status').textContent = state.paused ? 'Paused · resume to calculate the current inputs'
      : estimate.source === 'market' ? `${quoteLabel(estimate.anchor)} loaded · preparing scenarios…` : 'Calculating a first estimate…';
    $('sampling-detail').textContent = estimate.source === 'market' ? 'The market sets the unpicked baseline. Simulations calculate selected scenarios and fill unquoted outcomes.' : 'Every simulated season honors all of your locked picks.';
    $('progress-bar').style.width = '0%'; return;
  }
  const status = state.running ? `refining ${goalLabel()}` : state.paused ? 'paused; samples saved'
    : plan?.reason === 'mathematical' ? 'outcome mathematically settled' : plan?.reason === 'market' ? 'market baseline ready' : plan?.reason === 'limit' ? 'automatic sample limit reached' : 'sampling complete';
  $('simulation-status').textContent = `${samples.toLocaleString()} valid ${hasPicks() ? 'conditional ' : ''}seasons · ${status}`;
  const baseline = getRow(state.baseline);
  let detail = `${goalLabel()} · ${estimateLabel(estimate)}. ${hasPicks() ? `All ${Object.keys(state.picks).length} picks hold in every season.` : estimate.source === 'market' ? 'The market sets the unpicked baseline.' : 'Every season counts toward the estimate.'}`;
  const effective = effectiveSamplesLabel(estimate);
  if (effective) detail += ` ${effective} after calibration; all ${samples.toLocaleString()} raw seasons are retained.`;
  if (hasPicks() && baseline) {
    detail += ` Baseline model: ${(state.rawBaseline?.iterations || 0).toLocaleString()} samples.`;
  }
  $('sampling-detail').textContent = detail;
  const target = Math.max(samples, plan?.target || ITERATIONS);
  $('progress-bar').style.width = `${state.running ? Math.min(99, samples / target * 100) : 100}%`;
}
function bracketContext() {
  return state.preparing || !state.preparedModelKey ? null : {
    data: state.data, picks: { ...state.picks }, team: state.team, raw: state.rawResult,
  };
}
function updateExplorers() {
  if (state.preparing) return;
  if (!state.data) return;
  const context = { data: state.data, picks: { ...state.picks }, team: state.team,
    metric: state.rootingMetric, precisionMode: state.precisionMode, precomputed: state.precomputedPaths };
  if (state.bracketViewport?.isOpen()) state.bracket.update(bracketContext());
  state.leverageExplorer?.update({ ...context, firstSeedBaseline: comparisonBaseline('bye') });
  // Paths displays regular-season goals only. Its cached seed counts are
  // unchanged by postseason game prices, even when the live KXSB quote moves.
  state.treeExplorer?.update({ ...context, data: withoutTitleCalibration(context.data) });
  state.treeExplorer?.updateScenario({ row: getRow(state.result), result: state.result, iterations: state.rawResult?.iterations || 0,
    picks: { ...state.picks }, running: state.running, modelBaseline: treeModelBaseline() });
}
function applyPathPicks(picks, { keepPosition = false, quiet = false } = {}) {
  state.picks = validPicks(picks);
  saveSelections(); renderIdentity(); renderGames(); startSimulation();
  if (!keepPosition) $('simulator').scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (!quiet) showToast('Outcome path applied to your main scenario.');
}
function setupExplorers() {
  if (!state.bracket) {
    const dialog = $('bracket-dialog');
    state.bracket = createBracketPicker(dialog, {
      getUrl: code => scenarioUrl('bracket', code),
      onSave: code => {
        try { history.replaceState(history.state, '', scenarioUrl('bracket', code)); } catch { /* Local picks remain usable. */ }
      },
    });
    state.bracketViewport = createPathsViewport({
      dialog, closeButton: $('bracket-back'), view: 'bracket', requested: bracketRequested,
      getUrl: view => scenarioUrl(view),
      onViewport: open => open ? state.bracket.open(bracketContext(), linkedBracket()) : state.bracket.close(),
    });
  }
  if (!state.leverageExplorer) state.leverageExplorer = createLeverageExplorer($('leverage-explorer'), {
    onRequest: message => { if (!state.preparing && state.preparedModelKey) state.worker?.postMessage(message); },
    onCancel: requestId => state.worker?.postMessage({ type: 'leverageCancel', requestId }),
    onSelectTeam: selectTeam,
  });
  if (!state.treeExplorer) state.treeExplorer = createTreeExplorer($('tree-explorer'), {
    onApplyPicks: applyPathPicks,
  });
  if (!state.pathsViewport) state.pathsViewport = createPathsViewport({
    dialog: $('paths-dialog'), stage: $('paths-stage'), tree: $('tree-explorer'), closeButton: $('paths-close'),
    getUrl: view => scenarioUrl(view), onViewport: active => state.treeExplorer?.setViewport?.(active),
    onResize: () => state.treeExplorer?.resize?.(),
  });
}
// While a live fit runs, the explorers still hold the previous games and picks.
// Keep the schedule usable and submit its latest selections once the fit arrives.
function setPreparing(pending) {
  if (state.preparing === pending) return;
  state.preparing = pending;
  for (const id of ['tree-explorer', 'leverage-explorer']) {
    $(id).inert = pending;
    $(id).setAttribute('aria-busy', String(pending));
  }
}
function handleWorkerMessage(message) {
  if (message.type === 'prepared') {
    // A team switch while the shared fit is pending changes only the next scenario.
    if (!state.preparing || message.generation !== state.preparationGeneration || message.calibrationKey !== state.pendingModelKey
        || message.sourceKey !== snapshotKey(state.sourceData)
        || message.calibrationKey !== scenarioCalibrationKey(state.sourceData, { seed: SEED })) return;
    // Replay against current metadata, including identical-price refreshes
    // that arrived while the worker was fitting live game inputs.
    const effective = replayScenarioModel(state.sourceData, message.data?.model, { seed: SEED });
    if (!effective) {
      setPreparing(false); state.pendingModelKey = null; state.preparedModelKey = null;
      startSimulation({ paused: state.paused }); return;
    }
    state.data = effective;
    state.preparedModelKey = message.calibrationKey; state.pendingModelKey = null;
    state.teams = new Map(state.data.teams.map(team => [team.id, team]));
    state.games = new Map(state.data.games.map(game => [game.id, game]));
    state.rawBaseline = message.baseline || null;
    if (!hasPicks() && message.baseline) state.rawResult = message.baseline;
    renderSources(); renderGames(); reprojectResults(); renderResults();
    setPreparing(false);
    state.worker?.postMessage({ type: 'futures', futures: state.data.futures });
    submitScenario(); updateExplorers(); renderSampling();
    return;
  }
  if (message.type === 'error' && message.generation !== undefined) {
    if (message.generation !== state.preparationGeneration) return;
    setPreparing(false); state.pendingModelKey = null;
    showError(`Could not prepare the scenario model: ${message.message}`); return;
  }
  if (message.type.startsWith('leverage') || message.requestId) {
    state.leverageExplorer?.receive(message);
    const gameId = state.branchRequests.get(message.requestId);
    if (gameId) {
      if (message.type === 'leverageProgress' && message.result) {
        const previous = state.refined.get(gameId);
        if (!previous || message.result.iterationsPerBranch >= previous.iterationsPerBranch) state.refined.set(gameId, message.result);
        renderRooting();
      } else if (message.type === 'leverageComplete' || message.type === 'error') {
        state.refining.delete(gameId); state.branchRequests.delete(message.requestId); renderRooting();
        if (message.type === 'error') showToast(`Could not refine this game: ${message.message}`);
      }
    }
    if (message.type !== 'error' || message.requestId) return;
  }
  if (message.type === 'ready') return;
  if (message.runId !== state.runId) return;
  if (message.type === 'error') { showError(`Calculation failed: ${message.message}`); return; }
  if (!['progress', 'complete', 'paused'].includes(message.type)) return;
  if (!message.result || !Array.isArray(message.result.teams)) { showError('The simulator returned an invalid result.'); return; }
  state.rawResult = message.result;
  if (message.baseline) state.rawBaseline = message.baseline;
  reprojectResults();
  state.plan = message.plan; state.paused = message.type === 'paused';
  const previousGoal = state.rootingMetric;
  if (!state.rootingManual && message.metric) state.rootingMetric = message.metric;
  setRunning(message.type === 'progress');
  if (!state.running) state.bracket?.updateResult(state.rawResult);
  renderResults(); renderSampling();
  // A policy-selected goal is a genuine context change; avoid updating explorers on each batch.
  if (state.rootingMetric !== previousGoal) updateExplorers();
}
function ensureWorker() {
  if (state.worker) return state.worker;
  try {
    const worker = new Worker(new URL('./worker.mjs?v=20261229-bracket', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => { if (state.worker === worker) handleWorkerMessage(data); };
    worker.onerror = event => {
      event.preventDefault(); worker.terminate(); if (state.worker !== worker) return;
      state.worker = null; setPreparing(false); state.pendingModelKey = null; state.preparedModelKey = null;
      showError('Background calculations could not start. Reload the page, or open this page directly in Safari or another current browser. Your picks are saved.');
    };
    state.preparedModelKey = null; setPreparing(false); state.pendingModelKey = null;
    state.worker = worker; return worker;
  } catch (error) { showError(`Background calculation is unavailable: ${error.message || error}`); return null; }
}
function submitScenario() {
  const worker = ensureWorker(); if (!worker || state.preparing) return;
  worker.postMessage({ type: 'scenario', runId: state.runId, picks: { ...state.picks },
    focusTeam: state.team, mode: state.precisionMode, metric: state.rootingManual ? state.rootingMetric : null });
  if (state.paused) worker.postMessage({ type: 'pause', runId: state.runId });
}
function startSimulation({ paused = false } = {}) {
  if (!state.data) return;
  ++state.runId;
  state.rawResult = null; state.plan = null; state.paused = paused;
  state.refined.clear(); state.refining.clear(); state.branchRequests.clear();
  $('error-panel').hidden = true;
  const worker = ensureWorker();
  if (!worker) return;
  const key = scenarioCalibrationKey(state.sourceData, { seed: SEED });
  if (state.preparedModelKey !== key) {
    setPreparing(true);
    state.rawBaseline = null;
  } else if (!hasPicks()) {
    // Baseline team rows are shared. Rooting impacts are specific to a view.
    state.rawResult = state.rawBaseline;
  }
  reprojectResults(); renderResults(); setRunning(!paused); renderSampling();
  if (!state.preparing) {
    submitScenario(); updateExplorers(); return;
  }
  if (state.pendingModelKey === key) return;
  state.pendingModelKey = key; state.preparedModelKey = null;
  const sourceKey = snapshotKey(state.sourceData);
  const saved = state.precomputedPaths;
  const baseline = saved?.snapshotKey === sourceKey && saved.seed === SEED
    ? { sourceKey, seed: SEED, result: saved.baseline } : undefined;
  worker.postMessage({ type: 'prepare', generation: ++state.preparationGeneration,
    data: state.sourceData, focusTeam: state.team, seed: SEED, baseline });
}
function configureSampling({ more = false, resume = false } = {}) {
  const worker = ensureWorker(); if (!worker) return;
  state.paused = false; setRunning(true); renderSampling();
  if (state.preparing) return;
  if (!state.preparedModelKey) { startSimulation(); return; }
  worker.postMessage({ type: more ? 'more' : resume ? 'resume' : 'configure', runId: state.runId,
    mode: state.precisionMode, metric: state.rootingManual ? state.rootingMetric : null });
  if (!more && !resume) updateExplorers();
}
function selectGoal(metric) {
  if (!['playoff', 'division', 'bye', 'champion'].includes(metric)) return;
  state.rootingMetric = metric; state.rootingManual = true;
  renderRooting(); configureSampling();
}
function refineGame(gameId) {
  if (state.preparing || !state.preparedModelKey) return;
  const game = state.games.get(gameId);
  if (!game || game.status === 'final' || state.picks[gameId] || state.refining.has(gameId)) return;
  const target = (state.refined.get(gameId)?.iterationsPerBranch || 0) + 20000;
  const requestId = `root-${state.runId}-${++state.branchSerial}`;
  state.refining.set(gameId, target); state.branchRequests.set(requestId, gameId); renderRooting();
  ensureWorker()?.postMessage({ type: 'leverage', requestId, games: [gameId], picks: { ...state.picks }, iterations: target });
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
  saveSelections(); renderSources(); renderIdentity(); renderGames(); startSimulation();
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
function marketAgeLabel() {
  const data = state.data;
  if (!data) return '';
  const times = [
    ...data.games.filter(game => game.status !== 'final' && liveProvider(game) === 'Kalshi').map(liveQuoteTime),
    ...data.games.filter(game => game.gameConsensus).map(game => game.probabilityAsOf),
    ...(data.futures?.quotes || []).map(quote => quote.quoteAsOf),
    ...(firstSeedQuote(data, state.team)?.marketSources || []).map(source => source.quoteAsOf),
  ].map(value => Date.parse(value)).filter(value => Number.isFinite(value) && value <= Date.now() + 60000);
  if (!times.length) return '';
  const age = Math.max(0, Date.now() - Math.min(...times));
  if (age < 60000) return 'Quotes just updated';
  if (age < 3600000) return `Quotes up to ${Math.ceil(age / 60000)}m old`;
  if (age < 86400000) return `Quotes up to ${Math.ceil(age / 3600000)}h old`;
  return `Quotes up to ${Math.ceil(age / 86400000)}d old`;
}
function renderLiveStatus(status) {
  state.liveStatus = status;
  $('live-feed-status').textContent = status.message || ({ live: 'Live odds · updating automatically', idle: 'Odds update automatically', refreshing: 'Checking odds…', stale: 'Using saved odds · refreshing automatically', offline: 'Using saved odds · retrying automatically', paused: 'Updates resume when you return' }[status.state] || 'Automatic odds updates');
  $('live-feed-dot').className = `feed-dot ${status.state || 'idle'}`;
  const next = Date.parse(status.nextPollAt);
  const cadence = Number.isFinite(next) ? `Next check ${new Date(next).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
    : status.state === 'refreshing' ? 'Checking now' : status.state === 'paused' ? ''
      : status.liveGames ? 'Checks every 30 seconds' : 'Checks every 5 minutes';
  $('live-feed-checked').textContent = [marketAgeLabel(), cadence].filter(Boolean).join(' · ');
  $('live-refresh-diagnostic').textContent = status.diagnostic ? `Latest refresh: ${status.diagnostic}` : '';
  $('live-refresh-diagnostic').hidden = !status.diagnostic;
  $('refresh-live').disabled = status.state === 'refreshing';
}
function applyLiveUpdate(update) {
  if (!update?.data || !state.sourceData) return;
  try { validateData(update.data); } catch (error) { renderLiveStatus({ state: 'offline', message: 'Using saved odds · retrying automatically', diagnostic: `A live update was rejected: ${error.message}` }); return; }
  const wasPaused = state.paused;
  const publishedChanged = state.sourceData.model?.firstSeedProfiles?.generatedAt
    !== update.data.model?.firstSeedProfiles?.generatedAt;
  state.sourceData = update.data;
  const nextKey = scenarioCalibrationKey(state.sourceData, { seed: SEED });
  const unchanged = !update.modelChanged && !publishedChanged
    && nextKey === (state.pendingModelKey || state.preparedModelKey);
  const replay = unchanged && (state.preparing ? state.sourceData
    : replayScenarioModel(state.sourceData, state.data?.model, { seed: SEED }));
  const requiresModel = !replay;
  state.data = replay || state.sourceData;
  state.teams = new Map(state.data.teams.map(team => [team.id, team]));
  state.games = new Map(state.data.games.map(game => [game.id, game]));
  const nextWeek = selectedWeek(state.data, state.week), weekChanged = nextWeek !== state.week;
  state.week = nextWeek;
  if (requiresModel) {
    if (publishedChanged || unchanged) {
      setPreparing(false); state.pendingModelKey = null; state.preparedModelKey = null;
    }
    state.picks = validPicks(state.picks); calculateRecords(); saveSelections();
    state.rawBaseline = null; state.rawResult = null;
    state.baseline = null; state.result = null; state.plan = null;
    renderSources(); renderIdentity(); renderGames(); startSimulation({ paused: wasPaused });
    if (update.finalizedGameIds?.length) showToast(`${update.finalizedGameIds.length} ${update.finalizedGameIds.length === 1 ? 'final score' : 'final scores'} confirmed. Standings and scenarios updated.`);
  } else if (update.futuresChanged) {
    state.worker?.postMessage({ type: 'futures', futures: state.data.futures });
    state.refined.clear();
    reprojectResults(); renderResults(); renderSampling();
    renderGames(); renderSources(); updateExplorers();
  } else if (update.displayChanged || weekChanged) {
    reprojectResults(); renderResults(); renderSampling();
    renderGames(); renderSources(); updateExplorers();
  }
  if (weekChanged && !requiresModel) saveSelections();
  if (update.snapshotChanged) {
    const generation = state.data.generatedAt;
    fetch(new URL('./data/paths.json', import.meta.url), { cache: 'no-cache' })
      .then(response => response.ok ? response.json() : null)
      .then(paths => {
        if (!paths || state.data.generatedAt !== generation) return;
        state.precomputedPaths = paths;
        state.treeExplorer?.updatePrecomputed(paths);
      }).catch(() => { /* Keep usable saved paths if this independent download fails. */ });
  }
}
function setupLiveFeed() {
  if (state.liveFeed) return;
  state.liveFeed = createLiveFeed({ getData: () => state.sourceData, onUpdate: applyLiveUpdate, onStatus: renderLiveStatus,
    snapshotUrl: new URL('./data/latest.json', import.meta.url), validateSnapshot: validateData });
  state.liveFeed.start();
}
function installEvents() {
  $('refresh-live').addEventListener('click', () => state.liveFeed?.refresh({ snapshot: true }));
  $('team-select').addEventListener('change', event => selectTeam(event.target.value));
  $('paths-team-select').addEventListener('change', event => selectTeam(event.target.value));
  document.querySelectorAll('[data-open-bracket]').forEach(link => link.addEventListener('click', event => {
    if (!state.bracketViewport || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault(); state.bracketViewport.open(link);
    if (link.hasAttribute('data-show-seeds')) state.bracket.showSeeds();
  }));
  document.querySelectorAll('[data-open-paths]').forEach(link => link.addEventListener('click', event => {
    if (!state.pathsViewport || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault(); state.pathsViewport.open(link);
  }));
  $('game-board').addEventListener('click', event => { const button = event.target.closest('[data-game][data-pick]'); if (button) pickGame(button.dataset.game, button.dataset.pick); });
  $('week-tabs').addEventListener('click', event => { const button = event.target.closest('[data-week]'); if (!button) return; state.week = selectedWeek(state.data, Number(button.dataset.week)); saveSelections(); renderGames(); });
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
  $('rooting-metric').addEventListener('change', event => selectGoal(event.target.value));
  $('precision-goal').addEventListener('change', event => selectGoal(event.target.value));
  $('precision-mode').addEventListener('change', event => { state.precisionMode = event.target.value === 'high' ? 'high' : 'auto'; configureSampling(); });
  $('pause-simulation').addEventListener('click', () => {
    if (state.running) { state.worker?.postMessage({ type: 'pause', runId: state.runId }); state.paused = true; setRunning(false); renderSampling(); }
    else configureSampling({ resume: true });
  });
  $('more-simulations').addEventListener('click', () => configureSampling({ more: true }));
  $('rooting-guide').addEventListener('click', event => { const button = event.target.closest('[data-refine-game]'); if (button) refineGame(button.dataset.refineGame); });
  $('retry-button').addEventListener('click', () => state.data ? startSimulation() : init());
  const locationChanged = () => {
    if (!state.data) return;
    const entering = bracketRequested(location.hash);
    const code = entering && linkedBracket();
    const before = selectionSignature(state);
    if (!entering) state.bracketViewport?.sync();
    state.pathsViewport?.sync();
    if (decodeHash()) {
      restoreSelections(); state.conference = state.teams.get(state.team).conference;
      if (selectionSignature(state) !== before) {
        renderSources(); renderIdentity(); renderGames(); startSimulation();
      }
      if (!entering) saveSelections();
    }
    if (entering) {
      if (state.bracketViewport?.isOpen() && code !== state.bracket.code()) state.bracket.open(bracketContext(), code);
      else state.bracketViewport?.sync();
    }
  };
  window.addEventListener('hashchange', locationChanged);
  window.addEventListener('popstate', locationChanged);
  document.addEventListener('error', event => { if (event.target instanceof HTMLImageElement) event.target.style.visibility = 'hidden'; }, true);
}
async function init() {
  $('error-panel').hidden = true;
  $('loading-panel').hidden = false;
  try {
    // Fetch alongside the snapshot so Paths has its finished forecasts before
    // its worker can start duplicating that work on the phone.
    const savedPaths = fetch(new URL('./data/paths.json', import.meta.url), { cache: 'no-cache' })
      .then(response => response.ok ? response.json() : null).catch(() => null);
    const response = await fetch(new URL('./data/latest.json', import.meta.url), { cache: 'no-cache' });
    if (!response.ok) throw new Error(`The published season snapshot could not be retrieved (HTTP ${response.status}). Please try again shortly.`);
    const data = applyGameBooks(applyFuturesQuotes(await response.json(), null).data);
    validateData(data);
    state.sourceData = data; state.data = data;
    state.precomputedPaths = await savedPaths;
    state.teams = new Map(data.teams.map(team => [team.id, team]));
    state.games = new Map(data.games.map(game => [game.id, game]));
    calculateRecords();
    state.week = selectedWeek(data);
    restoreSelections();
    saveSelections({ updateUrl: !location.hash || Boolean(decodeHash()) || pathsRequested(location.hash) });
    state.conference = state.teams.get(state.team).conference;
    $('team-select').innerHTML = [...data.teams].sort((a, b) => a.name.localeCompare(b.name)).map(team => `<option value="${escapeHtml(team.id)}">${escapeHtml(team.name)}</option>`).join('');
    $('paths-team-select').innerHTML = $('team-select').innerHTML;
    renderSources(); renderIdentity(); renderGames(); renderResults();
    $('loading-panel').hidden = true;
    $('simulator').hidden = false;
    setupExplorers();
    startSimulation();
    state.pathsViewport.sync();
    state.bracketViewport.sync();
    setupLiveFeed();
  } catch (error) { showError(error.message || String(error), { fatal: true }); }
}
installEvents();
init();
