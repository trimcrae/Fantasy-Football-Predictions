import { snapshotKey, scenarioKey, projectLeverageResult } from './leverage.mjs?v=20261224-model-seed';
import { futuresKey } from './anchors.mjs?v=20261224-model-seed';
import { firstSeedQuote } from './first-seed.mjs?v=20261224-books';
import { anchorLabel, quoteLabel } from './market-labels.mjs?v=20261224-range';
import { formatPercent, formatPoints } from './format.mjs?v=20261205-scenario-audit';
import { teamPalette } from './palette.mjs?v=20261205-scenario-audit';
import { orderGoalsBySwing } from './goal-order.mjs?v=20261205-scenario-audit';
import { selectableWeeks, selectedWeek } from './week-selection.mjs?v=20261210-current-week';

const GOALS = { playoff: 'Make the playoffs', division: 'Win the division', bye: '#1 seed' };
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clamp = value => Math.min(1, Math.max(0, Number(value) || 0));
const pp = value => formatPoints(value, { suffix: false });
function wrapText(text, fontSize, width) {
  const capacity = Math.max(12, Math.floor(width / (fontSize * .56)));
  const words = String(text).split(/\s+/).flatMap(word => word.length > capacity
    ? Array.from({ length: Math.ceil(word.length / capacity) }, (_, i) => word.slice(i * capacity, (i + 1) * capacity)) : [word]);
  const lines = []; let line = '';
  for (const word of words) { if (line && line.length + word.length + 1 > capacity) { lines.push(line); line = word; } else line += (line ? ' ' : '') + word; }
  if (line) lines.push(line);
  return lines;
}

/** All chart endpoints come from two forced branches, never filtered parent runs. */
export function createLeverageExplorer(container, { onRequest, onCancel, onSelectTeam } = {}) {
  let context = null, contextKey = '', scenarioContextKey = '', requestId = '', serial = 0, initialized = false;
  let baselinePromise = null, baselineData = null, results = new Map();
  let view = 'week', week = null, conference = 'AFC', minimum = 10, goal = 'all';
  let target = 20000, completed = 0, total = 0, busy = false, lastSvg = '';
  let displayedGames = [], statusMessage = '', destroyed = false;
  let visible = typeof IntersectionObserver !== 'function';
  container.innerHTML = `<section class="panel leverage-panel" aria-labelledby="leverage-title">
    <div class="panel-heading"><div><p class="section-number">GAME-BY-GAME LEVERAGE</p><h2 id="leverage-title">What’s riding on a win?</h2></div></div>
    <p class="panel-description">Compare the odds if a team loses or wins. Every endpoint gets its own full set of simulations, with your other picks held fixed.</p>
    <div class="leverage-toolbar"><div class="segmented leverage-view" role="group" aria-label="Leverage chart view"><button type="button" data-view="week" class="active" aria-pressed="true">By week</button><button type="button" data-view="team" aria-pressed="false">By team</button></div>
    <label class="leverage-control" data-week-control>Week<select data-week></select></label><label class="leverage-control" data-conference-control>Conference<select data-conference><option value="AFC">AFC</option><option value="NFC">NFC</option><option value="all">Both</option></select></label>
    <label class="leverage-control" data-team-control hidden>Team<select data-team></select></label></div>
    <div class="leverage-options"><label class="leverage-control">Show<select data-goal><option value="all">All three goals</option><option value="playoff">Playoffs</option><option value="division">Division</option><option value="bye">#1 seed</option></select></label><label class="leverage-control">Minimum swing<select data-minimum><option value="10">10 pp</option><option value="5">5 pp</option><option value="0">All swings</option></select></label></div>
    <div class="leverage-progress" data-progress role="status" aria-live="polite">Loading matchup comparisons…</div>
    <div class="leverage-chart" data-chart></div>
    <div class="leverage-actions"><button type="button" class="button button-light" data-refine>Refine chart</button><button type="button" class="button button-light" data-svg>Download SVG</button><button type="button" class="button" data-png>Save image</button></div>
    <p class="panel-footnote leverage-footnote">A swing is the change in the displayed goal’s probability, in percentage points. Picked games are held fixed and omitted. Percentages and swings are rounded to whole numbers; chances below 1% or above 99% retain bounds. No observed successes are shown as upper bounds; uncertainty is sampling error, not uncertainty in the ratings.</p>
  </section>`;
  const find = selector => container.querySelector(selector);
  const team = id => context.data.teams.find(t => t.id === id);
  const game = id => context.data.games.find(g => g.id === id);
  function relevantGames() {
    if (!context) return [];
    return context.data.games.filter(g => g.status !== 'final' && !context.picks[g.id]
      && (view === 'team' ? [g.home, g.away].includes(context.team)
        : g.week === week && (conference === 'all' || [team(g.home)?.conference, team(g.away)?.conference].includes(conference))))
      .sort((a, b) => a.week - b.week || String(a.kickoff).localeCompare(String(b.kickoff)) || a.id.localeCompare(b.id));
  }
  function visibleRows() {
    const rows = [];
    for (const g of displayedGames) {
      const result = results.get(g.id);
      if (!result) continue;
      for (const row of result.rows || []) {
        if (!GOALS[row.goal] || goal !== 'all' && row.goal !== goal) continue;
        if (view === 'team' && row.teamId !== context.team) continue;
        if (view === 'week' && conference !== 'all' && team(row.teamId)?.conference !== conference) continue;
        if (Math.abs(row.swing) * 100 + 1e-9 < minimum) continue;
        rows.push({ ...row, game: g, samples: result.iterationsPerBranch });
      }
    }
    const order = orderGoalsBySwing(rows, Object.keys(GOALS));
    return rows.sort((a, b) => order.indexOf(a.goal) - order.indexOf(b.goal)
      || Math.abs(b.swing) - Math.abs(a.swing) || a.week - b.week
      || a.teamId.localeCompare(b.teamId));
  }
  function draw() {
    if (!context || destroyed) return;
    const palette = teamPalette(team(context.team));
    const rows = visibleRows();
    const loaded = displayedGames.filter(g => results.has(g.id)).length;
    const ready = displayedGames.filter(g => (results.get(g.id)?.iterationsPerBranch || 0) >= target).length;
    const counts = displayedGames.map(g => results.get(g.id)?.iterationsPerBranch || 0).filter(Boolean);
    find('[data-progress]').textContent = statusMessage || (busy
      ? `${ready} / ${displayedGames.length} games ready · calculating ${target.toLocaleString()} valid seasons for each winner`
      : ready === displayedGames.length ? `${displayedGames.length} open ${displayedGames.length === 1 ? 'game' : 'games'} analyzed · ${counts.length ? Math.min(...counts).toLocaleString() : '0'}+ simulations per outcome`
      : `${loaded} / ${displayedGames.length} games sampled · ${counts.length ? Math.min(...counts).toLocaleString() : '0'}+ simulations per outcome`);
    find('[data-refine]').disabled = !displayedGames.length || busy;
    find('[data-refine]').textContent = busy ? 'Calculating…' : 'Refine chart';
    if (!rows.length) {
      lastSvg = '';
      find('[data-chart]').innerHTML = `<div class="empty-state"><strong>${!displayedGames.length ? 'No open games in this view.' : busy && !loaded ? 'Calculating both sides of every matchup…' : 'No swings above this threshold.'}</strong>${!displayedGames.length ? 'Choose another week or clear a game pick to compare its outcomes.' : 'Try “All swings” to include smaller changes, or change the week, conference, or team.'}</div>`;
      find('[data-svg]').disabled = true; find('[data-png]').disabled = true; return;
    }
    const mobile = container.clientWidth < 900;
    const width = mobile ? Math.max(250, Math.min(900, Math.floor(find('[data-chart]').clientWidth || container.clientWidth || 390))) : 1000;
    const rowHeight = mobile ? 83 : 43;
    const groups = orderGoalsBySwing(rows, Object.keys(GOALS)).map(key => ({ key, title: GOALS[key], rows: rows.filter(r => r.goal === key) })).filter(g => g.rows.length);
    const groupHeader = mobile ? 39 : 36;
    const left = mobile ? 23 : 355, right = mobile ? width - 23 : 795, span = right - left;
    const plotX = p => left + clamp(p) * span;
    const title = view === 'team' ? `${team(context.team)?.shortName || context.team}: win leverage` : `Week ${week}: win leverage`;
    const subtitle = `${view === 'week' ? conference === 'all' ? 'AFC + NFC' : conference : team(context.team)?.conference || ''} · ${Object.keys(context.picks).length ? `${Object.keys(context.picks).length} other picks held fixed` : 'Unpicked baseline'}${minimum ? ` · swings ≥${minimum} pp` : ''}`;
    const formatDate = value => new Date(value).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York', timeZoneName: 'short' });
    const snapshotDate = formatDate(context.data.generatedAt);
    const liveInputs = context.data.games.filter(g => g.status !== 'final' && ['kalshi', 'kalshi-live', 'espn-live'].includes(g.probabilitySource));
    const liveDate = liveInputs.map(g => g.live?.quoteAsOf || g.live?.probabilityAsOf).filter(Boolean).sort().at(-1) || context.data.liveAsOf;
    const liveCaption = liveInputs.length ? `${liveInputs.some(g => g.live?.stale) ? 'Includes stale inputs; newest observation' : liveInputs.some(g => g.status === 'in_progress') ? 'Latest live / market observation' : 'Latest Kalshi market quote'}${liveDate ? `: ${formatDate(liveDate)}` : ''}` : '';
    const providers = [...new Set(liveInputs.map(g => ['kalshi', 'kalshi-live'].includes(g.probabilitySource) ? 'Kalshi' : 'ESPN fallback'))].join(' / ');
    const hasFutures = context.data.futures?.quotes?.length > 0;
    const futureTimes = (context.data.futures?.quotes || []).map(quote => quote.quoteAsOf).filter(Boolean).sort();
    const seed = firstSeedQuote(context.data, context.team), baseline = baselineLabel(context.firstSeedBaseline);
    const comparison = seed && !context.firstSeedBaseline?.exact
      ? ` · ${quoteLabel(seed)} ${formatPercent(seed.probability)}${seed.stale ? ' · last known' : ''}${seed.quoteAsOf ? ` · ${formatDate(seed.quoteAsOf)}` : ''}` : '';
    const futuresCaption = baseline ? `${context.team} #1 seed · Unpicked model ${baseline}${comparison}`
      : hasFutures ? `Futures · Shared league model${context.data.futures.stale ? ' · last known quotes' : ''}${futureTimes[0] ? ` · ${formatDate(futureTimes[0])}` : ''}` : 'Futures · Model estimates';
    const sourceCaption = liveInputs.length ? `Games: ${providers} / fitted model` : 'Games: market-fitted model / Inpredictable';
    const minSamples = Math.min(...rows.map(r => r.samples));
    const titleLines = mobile ? wrapText(title, 20, width - 46) : [title];
    const subtitleLines = mobile ? wrapText(subtitle, 12, width - 46) : [subtitle];
    const subtitleY = 59 + (titleLines.length - 1) * 25 + 24;
    const legendY = subtitleY + (subtitleLines.length - 1) * 17 + 26;
    const header = mobile ? legendY + 27 : 128;
    const footerLines = mobile ? [
      `${minSamples.toLocaleString()}+ simulations per outcome`, `${liveInputs.length ? 'Base snapshot' : 'Snapshot'} ${snapshotDate}`,
      ...(liveCaption ? [liveCaption] : []), futuresCaption, `Other picks held fixed · ${sourceCaption}`, 'Playoff Lab · independent estimates',
    ].flatMap(text => wrapText(text, 12, width - 46)) : [];
    const footer = mobile ? 24 + footerLines.length * 18 : liveInputs.length ? 92 : 70;
    const height = header + groups.length * groupHeader + rows.length * rowHeight + footer;
    let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}. Lose and win probabilities for ${rows.length} team and goal combinations."><rect width="100%" height="100%" fill="#ffffff"/><g font-family="Arial, Helvetica, sans-serif" fill="${palette.ink}"><text x="${mobile ? 23 : 30}" y="29" font-size="${mobile ? 10 : 11}" font-weight="700" letter-spacing="${mobile ? .8 : 1.6}" fill="${palette.primary}">PLAYOFF LAB / NFL FUTURES</text>`;
    titleLines.forEach((line, index) => { svg += `<text x="${mobile ? 23 : 30}" y="${mobile ? 59 + index * 25 : 64}" font-size="${mobile ? 20 : 30}" font-weight="700">${esc(line)}</text>`; });
    subtitleLines.forEach((line, index) => { svg += `<text x="${mobile ? 23 : 30}" y="${mobile ? subtitleY + index * 17 : 88}" font-size="${mobile ? 12 : 14}" fill="${palette.muted}">${esc(line)}</text>`; });
    if (mobile) svg += `<circle cx="28" cy="${legendY - 4}" r="4" fill="${palette.secondary}"/><text x="39" y="${legendY}" font-size="12" fill="${palette.muted}">If lose</text><circle cx="100" cy="${legendY - 4}" r="4" fill="${palette.primary}"/><text x="111" y="${legendY}" font-size="12" fill="${palette.muted}">If win</text><text x="${right}" y="${legendY}" text-anchor="end" font-size="12" fill="${palette.muted}">0–100%</text>`;
    else svg += `<text x="30" y="116" font-size="11" fill="${palette.muted}">TEAM / MATCHUP</text><text x="300" y="116" font-size="11" text-anchor="end" fill="${palette.muted}">IF LOSE</text><text x="850" y="116" font-size="11" text-anchor="end" fill="${palette.muted}">IF WIN</text><text x="967" y="116" font-size="11" text-anchor="end" fill="${palette.muted}">SWING (pp)</text>`;
    let y = header;
    for (const group of groups) {
      svg += `<rect x="${mobile ? 14 : 20}" y="${y}" width="${width - (mobile ? 28 : 40)}" height="${groupHeader - 8}" rx="3" fill="${palette.soft}"/><text x="${mobile ? 23 : 30}" y="${y + 20}" font-size="${mobile ? 13 : 14}" font-weight="700">${esc(group.title)}</text>`;
      if (!mobile) for (const tick of [0, 25, 50, 75, 100]) svg += `<text x="${plotX(tick / 100)}" y="${y + 20}" text-anchor="middle" font-size="10" fill="${palette.muted}">${tick}%</text>`;
      y += groupHeader;
      for (const row of group.rows) {
        const nickname = team(row.teamId)?.shortName || row.teamId;
        const matchup = `${row.teamId} ${row.atHome ? 'vs' : '@'} ${row.opponentId}`;
        const lose = formatPercent(row.ifLose, { samples: row.loseSamples || row.samples, interval: row.loseEstimate?.interval, exact: row.loseEstimate?.exact === true });
        const win = formatPercent(row.ifWin, { samples: row.winSamples || row.samples, interval: row.winEstimate?.interval, exact: row.winEstimate?.exact === true });
        const loX = plotX(row.ifLose), hiX = plotX(row.ifWin);
        const lineY = y + (mobile ? 37 : 22);
        const estimateSource = row.winEstimate?.source === 'model-fallback' || row.loseEstimate?.source === 'model-fallback' ? 'Model fallback.'
          : row.winEstimate?.source === 'conditional-market-model' ? `${anchorLabel(row.winEstimate.anchor)} scenario.` : 'Model estimate.';
        const effective = Number.isFinite(row.winEstimate?.effectiveSamples) && Number.isFinite(row.loseEstimate?.effectiveSamples)
          ? ` ${Math.round(row.loseEstimate.effectiveSamples).toLocaleString()} effective samples if lose; ${Math.round(row.winEstimate.effectiveSamples).toLocaleString()} if win.` : '';
        svg += `<g><title>${esc(`${nickname}, week ${row.week}, ${group.title}. If lose ${lose}; if win ${win}; swing ${pp(row.swing)} pp. ${row.samples.toLocaleString()} simulations per outcome. ${estimateSource}${effective}`)}</title>`;
        if (mobile) {
          svg += `<text x="23" y="${y + 15}" font-size="14" font-weight="700">${esc(matchup)}<tspan font-size="12" font-weight="400" fill="${palette.muted}"> · W${row.week}</tspan></text><text x="${right}" y="${y + 15}" text-anchor="end" font-size="14" font-weight="700" fill="${row.swing < 0 ? palette.secondaryText : palette.primaryText}">${esc(pp(row.swing))} pp</text>`;
        } else {
          svg += `<text x="30" y="${y + 19}" font-size="14" font-weight="700">${esc(row.teamId)} <tspan font-size="13" font-weight="400">${esc(nickname)}</tspan></text><text x="30" y="${y + 35}" font-size="11" fill="${palette.muted}">${esc(matchup)} · Week ${row.week}</text><text x="300" y="${y + 26}" text-anchor="end" font-size="14" fill="${palette.muted}">${esc(lose)}</text><text x="850" y="${y + 26}" text-anchor="end" font-size="14" font-weight="700">${esc(win)}</text><text x="967" y="${y + 26}" text-anchor="end" font-size="16" font-weight="700" fill="${row.swing < 0 ? palette.secondaryText : palette.primaryText}">${esc(pp(row.swing))}</text>`;
        }
        svg += `<line x1="${left}" x2="${right}" y1="${lineY}" y2="${lineY}" stroke="${palette.line}" stroke-width="2"/>`;
        for (const tick of [0, 25, 50, 75, 100]) svg += `<line x1="${plotX(tick / 100)}" x2="${plotX(tick / 100)}" y1="${lineY - 5}" y2="${lineY + 5}" stroke="${palette.line}" stroke-width="1"/>`;
        svg += `<line x1="${loX}" x2="${hiX}" y1="${lineY}" y2="${lineY}" stroke="${palette.primary}" stroke-width="7" stroke-linecap="round" opacity=".7"/><circle cx="${loX}" cy="${lineY}" r="5" fill="${palette.secondary}" stroke="#fff" stroke-width="1.5"/><circle cx="${hiX}" cy="${lineY}" r="5" fill="${palette.primary}" stroke="#fff" stroke-width="1.5"/>`;
        if (mobile) svg += `<text x="23" y="${y + 62}" font-size="12" fill="${palette.muted}">LOSE ${esc(lose)}</text><text x="${right}" y="${y + 62}" text-anchor="end" font-size="12" font-weight="700" fill="${palette.primaryText}">WIN ${esc(win)}</text>`;
        svg += `</g><line x1="${mobile ? 23 : 30}" x2="${mobile ? right : 970}" y1="${y + rowHeight - 3}" y2="${y + rowHeight - 3}" stroke="${palette.line}"/>`;
        y += rowHeight;
      }
    }
    if (mobile) footerLines.forEach((line, index) => { svg += `<text x="23" y="${y + 25 + index * 18}" font-size="12" fill="${palette.muted}">${esc(line)}</text>`; });
    else { svg += `<text x="30" y="${y + 25}" font-size="12" fill="${palette.muted}">${minSamples.toLocaleString()}+ simulations per outcome · ${liveInputs.length ? 'base snapshot' : 'snapshot'} ${esc(snapshotDate)}</text>`;
      if (liveCaption) svg += `<text x="30" y="${y + 46}" font-size="12" fill="${palette.muted}">${esc(liveCaption)}</text>`;
      svg += `<text x="30" y="${y + (liveInputs.length ? 67 : 46)}" font-size="12" fill="${palette.muted}">${esc(futuresCaption)} · ${esc(sourceCaption)} · Playoff Lab</text>`; }
    svg += '</g></svg>';
    lastSvg = svg; find('[data-chart]').innerHTML = svg;
    find('[data-svg]').disabled = false; find('[data-png]').disabled = false;
  }
  function baselineLabel(estimate) {
    return Number.isFinite(estimate?.probability) ? formatPercent(estimate.probability, estimate) : '';
  }
  function requestComparisons(nextTarget = 20000) {
    if (!context) return;
    if (requestId) onCancel?.(requestId);
    target = nextTarget; displayedGames = relevantGames(); statusMessage = ''; completed = 0;
    if (baselineData?.snapshotKey === snapshotKey(context.data)) seedCachedResults(baselineData);
    const pending = displayedGames.filter(g => (results.get(g.id)?.iterationsPerBranch || 0) < target);
    total = pending.length; busy = pending.length > 0 && visible;
    if (pending.length && !visible) statusMessage = 'Updated matchup calculations start when this section is visible.';
    requestId = `chart-${++serial}`;
    draw();
    if (pending.length && visible) onRequest?.({ type: 'leverage', requestId,
      games: pending.map(g => g.id), picks: { ...context.picks }, iterations: target });
  }
  function syncControls() {
    find('[data-week]').value = String(week); find('[data-conference]').value = conference;
    find('[data-team]').value = context.team;
    find('[data-week-control]').hidden = view !== 'week'; find('[data-conference-control]').hidden = view !== 'week';
    find('[data-team-control]').hidden = view !== 'team';
    container.querySelectorAll('[data-view]').forEach(button => {
      button.classList.toggle('active', button.dataset.view === view); button.setAttribute('aria-pressed', String(button.dataset.view === view));
    });
  }
  function seedCachedResults(payload) {
    if (!payload || Object.keys(context.picks).length) return;
    const wanted = new Set(relevantGames().map(game => game.id));
    for (const result of payload.games || []) {
      if (!wanted.has(result.gameId) || (results.get(result.gameId)?.iterationsPerBranch || 0) >= result.iterationsPerBranch) continue;
      const projected = result.raw && payload.baseline
        ? projectLeverageResult(context.data, result, { baseline: payload.baseline, picks: {} }) : result;
      results.set(result.gameId, projected);
    }
  }
  async function loadBaseline(key) {
    if (!baselinePromise) baselinePromise = fetch(new URL('./data/leverage.json', import.meta.url), { cache: 'no-cache' }).then(r => r.ok ? r.json() : null).catch(() => null);
    const payload = await baselinePromise;
    if (!context || destroyed) return;
    const compatibleSchema = payload?.schemaVersion === 2 && payload.baseline
      || payload?.schemaVersion === 1 && !context.data.futures?.quotes?.length;
    if (compatibleSchema && payload.snapshotKey === snapshotKey(context.data) && payload.scenarioKey === scenarioKey(context.data, {}, 20261205)) {
      baselineData = payload;
      seedCachedResults(payload);
    }
    if (key !== contextKey) return;
    requestComparisons();
  }
  function downloadBlob(blob, extension) {
    const href = URL.createObjectURL(blob), link = document.createElement('a');
    link.href = href; link.download = `playoff-lab-${context.data.season}-${view === 'team' ? context.team : `week-${week}-${conference}`}.${extension}`;
    document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(href), 10000);
  }
  async function savePng() {
    if (!lastSvg) return;
    const button = find('[data-png]'); button.disabled = true; button.textContent = 'Preparing image…';
    const href = URL.createObjectURL(new Blob([lastSvg], { type: 'image/svg+xml;charset=utf-8' }));
    try {
      const img = new Image();
      await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = href; });
      const scale = Math.min(2, 8192 / img.height);
      const canvas = document.createElement('canvas'); canvas.width = Math.round(img.width * scale); canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext('2d'); ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('PNG encoding failed'); downloadBlob(blob, 'png');
    } catch { statusMessage = 'Image export was unavailable in this browser. Download SVG for the same chart.'; draw(); }
    finally { URL.revokeObjectURL(href); button.disabled = false; button.textContent = 'Save image'; }
  }
  container.addEventListener('click', event => {
    const button = event.target.closest('button'); if (!button) return;
    if (button.dataset.view) { view = button.dataset.view; minimum = view === 'team' ? 0 : 10; find('[data-minimum]').value = String(minimum); syncControls(); requestComparisons(); }
    else if (button.hasAttribute('data-refine')) {
      const existing = displayedGames.map(g => results.get(g.id)?.iterationsPerBranch || 0);
      requestComparisons(Math.max(20000, ...existing) + 20000);
    } else if (button.hasAttribute('data-svg') && lastSvg) downloadBlob(new Blob([lastSvg], { type: 'image/svg+xml;charset=utf-8' }), 'svg');
    else if (button.hasAttribute('data-png')) savePng();
  });
  container.addEventListener('change', event => {
    if (event.target.hasAttribute('data-week')) week = selectedWeek(context.data, Number(event.target.value));
    else if (event.target.hasAttribute('data-conference')) conference = event.target.value;
    else if (event.target.hasAttribute('data-team')) { onSelectTeam?.(event.target.value); return; }
    else if (event.target.hasAttribute('data-goal')) goal = event.target.value;
    else if (event.target.hasAttribute('data-minimum')) minimum = Number(event.target.value);
    syncControls(); requestComparisons();
  });
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => draw()) : null;
  resize?.observe(container);
  const visibility = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
    const next = entries.some(entry => entry.isIntersecting);
    if (next === visible || destroyed) return;
    visible = next;
    if (visible && context) requestComparisons(target);
    else if (!visible && busy) { onCancel?.(requestId); busy = false; statusMessage = 'Chart sampling paused while this section is off screen; existing samples are saved.'; draw(); }
  }, { rootMargin: '150px 0px', threshold: 0 }) : null;
  visibility?.observe(container);
  return {
    update(next) {
      if (destroyed) return;
      const nextScenarioKey = scenarioKey(next.data, next.picks || {}, 20261205);
      const key = `${nextScenarioKey}:${futuresKey(next.data)}`;
      const changed = key !== contextKey;
      const onlyFuturesChanged = changed && nextScenarioKey === scenarioContextKey;
      const previousTeam = context?.team;
      context = { ...next, picks: { ...(next.picks || {}) } };
      week = selectedWeek(next.data, week);
      find('[data-week]').innerHTML = selectableWeeks(next.data).map(w => `<option value="${w}">Week ${w}</option>`).join('');
      if (!initialized) {
        initialized = true;
        conference = team(next.team)?.conference || 'AFC';
        find('[data-team]').innerHTML = [...next.data.teams].sort((a, b) => a.name.localeCompare(b.name)).map(t => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('');
      }
      syncControls();
      if (!changed && previousTeam === context.team) { draw(); return; }
      if (changed) {
        contextKey = key; scenarioContextKey = nextScenarioKey; results = new Map();
        if (!Object.keys(context.picks).length && baselineData?.snapshotKey === snapshotKey(context.data)) {
          seedCachedResults(baselineData);
        }
        if (!Object.keys(context.picks).length && !baselineData && !baselinePromise) { displayedGames = relevantGames(); busy = true; draw(); loadBaseline(key); return; }
      }
      requestComparisons(onlyFuturesChanged ? target : 20000);
    },
    updateBaseline(team, estimate) {
      if (destroyed || team !== context?.team || baselineLabel(context.firstSeedBaseline) === baselineLabel(estimate)) return;
      context.firstSeedBaseline = estimate;
      draw();
    },
    receive(message) {
      if (message.requestId !== requestId || destroyed) return;
      if (message.type === 'leverageProgress' && message.result) {
        const existing = results.get(message.gameId);
        if (!existing || message.result.iterationsPerBranch >= existing.iterationsPerBranch) results.set(message.gameId, message.result);
        completed = message.completedGames; total = message.totalGames; draw();
      } else if (message.type === 'leverageComplete') { busy = false; draw(); }
      else if (message.type === 'error') { busy = false; statusMessage = `Could not calculate this chart: ${message.message}`; draw(); }
    },
    destroy() { destroyed = true; if (requestId) onCancel?.(requestId); resize?.disconnect(); visibility?.disconnect(); container.innerHTML = ''; },
  };
}
