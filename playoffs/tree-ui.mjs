import { createTreeModel, createTreeRunner, outcomeProbability, reconcileTreePath, summarizeSeeds, TREE_INITIAL_SAMPLES } from './tree.mjs?v=20261205-market-tree';
import { probabilityInterval, samplingPolicy } from './precision.mjs?v=20261205-market-tree';
import { formatPercent, formatPercentInterval, formatOneIn, formatLikelihood } from './format.mjs?v=20261205-market-tree';
import { futuresKey, estimateFor } from './anchors.mjs?v=20261205-market-tree';
import { teamPalette } from './palette.mjs?v=20261205-market-tree';

const GOALS = { playoff: 'Make playoffs', division: 'Win division', bye: 'No. 1 seed', champion: 'Win Super Bowl' };
const OUTCOMES = { win: 'WIN', loss: 'LOSS', tie: 'TIE' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const count = value => Number(value || 0).toLocaleString();

/** Whole model likelihood, with one-in-N detail rendered separately for rare paths. */
export function formatPathProbability(value) {
  if (value === 0) return '0% in model';
  return formatPercent(value, { exact: true });
}

const oneIn = formatOneIn;

/** Materialize every current-season prefix; cap dense preseason overviews explicitly. */
export function overviewNodes(model, depthLimit = 8) {
  const maxDepth = Math.min(depthLimit, model.games.length), nodes = [model.node()];
  for (let index = 0; index < nodes.length; index++) if (nodes[index].depth < maxDepth)
    nodes.push(...model.children(nodes[index]));
  return nodes;
}

export function selectedOutcomeSummary(model) {
  const picks = model.selectionPicks || model.basePicks;
  const games = model.games.filter(game => picks[game.id]);
  return { games, likelihood: games.reduce((value, game) => value * outcomeProbability(model.data, game, picks[game.id]), 1),
    compatible: node => node.path.every(step => !picks[step.gameId] || picks[step.gameId] === step.winner),
    applied: node => model.games.every(game => picks[game.id] === node.picks[game.id]) };
}

function intervalText(interval) {
  if (!interval) return 'Calculating sampling interval…';
  return `${formatPercentInterval(interval)} · approx. 95% sampling interval`;
}

function sourceTime(value) {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.getTime())) return 'time unavailable';
  const label = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' }).format(date);
  return `<time datetime="${escape(date.toISOString())}">${escape(label)}</time>`;
}

function branchSource(game) {
  if (!game) return '';
  if (['kalshi', 'kalshi-live'].includes(game.probabilitySource)) {
    const live = game.live || {};
    let url = 'https://kalshi.com/';
    try {
      const candidate = new URL(live.marketUrl || live.url);
      if (candidate.protocol === 'https:' && ['kalshi.com', 'www.kalshi.com'].includes(candidate.hostname)) url = candidate.href;
    } catch { /* A source credit remains available even without a market link. */ }
    return `<p class="path-tree-source"><a href="${escape(url)}" target="_blank" rel="noopener">Kalshi market win probability</a>${live.stale ? ' · last known; refresh delayed' : ''}. Quote checked: ${sourceTime(live.quoteAsOf || live.probabilityAsOf || game.probabilityAsOf)}.</p>`;
  }
  if (game.probabilitySource === 'espn-live') {
    const live = game.live || {};
    const eventId = String(live.eventId || game.espnEventId || '');
    const url = /^\d+$/.test(eventId) ? `https://www.espn.com/nfl/game/_/gameId/${eventId}` : 'https://www.espn.com/nfl/scoreboard';
    return `<p class="path-tree-source"><a href="${url}" target="_blank" rel="noopener">ESPN live win probability</a>${live.stale ? ' · last known; refresh delayed' : ''}. Source play: ${sourceTime(live.probabilityAsOf)}.</p>`;
  }
  if (game.status === 'in_progress') return '<p class="path-tree-source">Live win probability unavailable; this branch uses pregame odds.</p>';
  return '';
}

/** A complete compact W/L overview, with direct simulations prioritized by selection. */
export function createTreeExplorer(container, { onApplyPicks = () => {}, onRefineScenario = () => {} } = {}) {
  if (!container) throw new Error('A tree container is required.');
  const state = { model: null, metric: 'playoff', precisionMode: 'auto', generation: 0,
    active: false, focusPath: [], includeTie: false, paused: false, queued: 0,
    worker: null, fallback: null, observer: null, destroyed: false, error: '', pathNotice: '',
    estimates: new Map(), statuses: new Map(), nodes: [], nodeMap: new Map(), paintTimer: null, layout: null,
    visible: typeof IntersectionObserver !== 'function', userPaused: false, view: 'selection', mainScenario: null };
  container.classList.add('path-tree');

  const teamLabel = () => state.model.data.teams.find(team => team.id === state.model.team)?.shortName || state.model.team;
  const focusNode = () => state.model.node(state.focusPath);
  const selectedPicks = model => model.selectionPicks || model.basePicks;
  const ownSelections = () => selectedOutcomeSummary(state.model).games;
  const selectionLikelihood = () => selectedOutcomeSummary(state.model).likelihood;
  function selectedPrefix(model) {
    const path = [], picks = selectedPicks(model);
    for (const game of model.games) {
      if (![game.home, game.away].includes(picks[game.id])) break;
      path.push({ gameId: game.id, winner: picks[game.id] });
    }
    return model.node(path).path;
  }
  const visibleNodes = () => {
    if (!state.model) return [];
    const focus = focusNode(), ordered = [focus, state.model.node()];
    for (let depth = 1; depth < focus.depth; depth++) ordered.push(state.model.node(focus.path.slice(0, depth)));
    ordered.push(...state.nodes);
    return [...new Map(ordered.map(node => [node.id, node])).values()].slice(0, 512);
  };
  function buildOverview() {
    const nodes = overviewNodes(state.model);
    state.nodes = nodes; state.nodeMap = new Map(nodes.map(node => [node.id, node]));
  }
  function overviewSvg() {
    const palette = teamPalette(state.model.data.teams.find(team => team.id === state.model.team));
    const depth = Math.min(8, state.model.games.length), width = Math.max(240, container.clientWidth - 28);
    const height = Math.max(220, Math.min(300, (globalThis.innerHeight || 800) * .32));
    const top = 43, plotHeight = height - top - 12, left = 16, right = width - 17;
    const position = node => {
      const rank = [...(node.id === 'root' ? '' : node.id)].reduce((value, letter) => value * 2 + Number(letter === 'L'), 0);
      return { x: left + node.depth / Math.max(1, depth) * (right - left), y: top + (rank + .5) / 2 ** node.depth * plotHeight };
    };
    const focused = focusNode().id;
    const selections = selectedOutcomeSummary(state.model);
    state.layout = { width, height, depth, left, right, positions: new Map(state.nodes.map(node => [node.id, position(node)])) };
    let svg = `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" class="path-overview-svg" role="img" tabindex="0" aria-label="All ${2 ** depth} win and loss paths through ${depth} remaining games. Tap a node to inspect a path; use the week controls to change picks."><rect width="100%" height="100%" fill="#fff"/>`;
    svg += `<text x="${left}" y="17" text-anchor="start" font-size="12" fill="${palette.muted}">Now</text>`;
    state.model.games.slice(0, depth).forEach((game, index) => {
      const x = left + (index + 1) / Math.max(1, depth) * (right - left);
      const opponent = game.home === state.model.team ? game.away : game.home;
      svg += `<text x="${x}" y="15" text-anchor="middle" font-size="12" font-weight="700" fill="${palette.ink}">W${game.week}</text><text x="${x}" y="30" text-anchor="middle" font-size="12" fill="${palette.muted}">${escape(opponent)}</text>`;
    });
    for (const node of state.nodes) {
      if (!node.depth) continue;
      const parent = state.nodeMap.get(node.id.length === 1 ? 'root' : node.id.slice(0, -1));
      const a = position(parent), b = position(node);
      const active = state.view === 'selection' ? selections.games.length > 0 && selections.compatible(node)
        : focused !== 'root' && focused.startsWith(node.id);
      svg += `<path d="M${a.x},${a.y} L${b.x},${b.y}" fill="none" stroke="${node.outcome === 'win' ? palette.primary : palette.secondary}" stroke-width="${active ? 2.8 : .8}" opacity="${active ? 1 : .36}"/>`;
    }
    for (const node of state.nodes) {
      const { x, y } = position(node), selected = state.view === 'path' && node.id === focused;
      const estimate = state.estimates.get(node.key)?.estimates?.[state.metric];
      const value = estimate?.probability;
      const ready = Number.isFinite(value), color = node.outcome === 'loss' ? palette.secondary : palette.primary;
      const label = ready ? formatPercent(value, { samples: estimate.samples, interval: estimate.interval }) : '…';
      const pathName = node.id === 'root' ? 'Start, other picks held' : node.id.split('').join(' ');
      const r = selected ? 4.7 : Math.max(1.4, Math.min(3.2, plotHeight / 2 ** node.depth / 3));
      svg += `<g data-tree-action="select" data-node="${node.id}" data-tree-point="${node.id}" role="button" aria-label="${escape(`${pathName}: ${GOALS[state.metric]} ${label}`)}"><title>${escape(`${pathName} · game-odds path likelihood ${formatLikelihood(node.cumulativeProbability)} · ${GOALS[state.metric]} ${label}`)}</title><circle cx="${x}" cy="${y}" r="${Math.max(r, 7)}" fill="transparent"/><circle cx="${x}" cy="${y}" r="${r}" fill="${ready ? color : palette.line}" stroke="${selected ? palette.ink : '#fff'}" stroke-width="${selected ? 1.8 : .7}"/>`;
      if (node.depth <= Math.min(3, depth)) svg += `<text x="${x + (node.depth === depth ? -6 : 6)}" y="${y - 5}" text-anchor="${node.depth === depth ? 'end' : 'start'}" font-size="12" font-weight="600" fill="${palette.ink}">${escape(label)}</text>`;
      svg += '</g>';
    }
    return svg + '</svg>';
  }
  function queuePaint() {
    if (state.paintTimer || state.destroyed) return;
    state.paintTimer = setTimeout(() => {
      state.paintTimer = null;
      const plot = container.querySelector('[data-tree-overview]');
      const focused = plot?.contains(document.activeElement);
      if (plot && state.model) { plot.innerHTML = overviewSvg(); if (focused) plot.querySelector('svg')?.focus({ preventScroll: true }); }
      if (state.model) paintNode(focusNode());
      paintStatus();
    }, 120);
  }
  const remember = (key, value) => {
    state.estimates.delete(key); state.estimates.set(key, value);
    while (state.estimates.size > 512) state.estimates.delete(state.estimates.keys().next().value);
  };

  function send(message) {
    if (state.destroyed) return;
    const payload = { generation: state.generation, ...message };
    if (state.worker) state.worker.postMessage(payload);
    else if (state.fallback) state.fallback.handle(payload);
  }

  function configure() {
    send({ type: 'configure', data: state.model.data, picks: state.model.basePicks,
      team: state.model.team, seed: state.model.seed, metric: state.metric, precisionMode: state.precisionMode,
      paused: state.userPaused || !state.visible, overview: true });
  }

  function receive(message) {
    if (state.destroyed || message.generation !== state.generation || !state.model) return;
    if (message.type === 'node') {
      const key = `${state.model.key}:${message.nodeId}`;
      if (message.result?.nodeKey !== key) return;
      remember(key, message.result);
      state.statuses.set(key, { state: message.state, target: message.target, reason: message.reason });
      queuePaint();
    } else if (message.type === 'state') {
      state.paused = message.paused; state.queued = message.queued;
      paintStatus();
    } else if (message.type === 'error') {
      if (message.nodeId) {
        const key = `${state.model.key}:${message.nodeId}`;
        state.statuses.set(key, { state: 'error', error: message.message });
        const node = visibleNodes().find(candidate => candidate.id === message.nodeId);
        if (node) paintNode(node);
      } else {
        state.error = message.message || 'This path could not be calculated.';
        render();
      }
    }
  }

  function compatibilityRunner() {
    state.worker?.terminate(); state.worker = null;
    state.fallback?.destroy();
    state.fallback = createTreeRunner(receive, { batchSize: 200 });
    state.generation++;
    configure();
    requestVisible();
  }

  function ensureRunner() {
    if (state.worker || state.fallback) return;
    try {
      if (typeof Worker !== 'function') throw new Error('Worker unavailable');
      state.worker = new Worker(new URL('./tree-worker.mjs?v=20261205-market-tree', import.meta.url), { type: 'module', name: 'playoff-path-tree' });
      state.worker.onmessage = event => receive(event.data);
      state.worker.onerror = event => {
        event.preventDefault();
        if (!state.destroyed) compatibilityRunner();
      };
    } catch {
      state.fallback = createTreeRunner(receive, { batchSize: 200 });
    }
  }

  function requestVisible() {
    if (!state.active || !state.model) return;
    const nodes = visibleNodes();
    send({ type: 'visible', nodeIds: nodes.map(node => node.id) });
    nodes.forEach(node => {
      if (!state.estimates.has(node.key)) state.statuses.set(node.key, { state: 'queued', target: TREE_INITIAL_SAMPLES });
    });
    send({ type: 'request', nodes: nodes.map(node => ({ path: node.path })) });
    nodes.forEach(paintNode);
  }

  function activate() {
    if (state.destroyed || !state.model || state.active) return;
    state.active = true;
    ensureRunner();
    render();
    configure();
    requestVisible();
  }

  function breadcrumbs() {
    return `<nav class="path-tree-crumbs" aria-label="Current decision-tree path">${Array.from({ length: state.focusPath.length + 1 }, (_, depth) => {
      const step = state.focusPath[depth - 1];
      const game = depth ? state.model.games[depth - 1] : null;
      const label = depth ? `W${game.week}: ${step.winner === 'tie' ? 'T' : step.winner === state.model.team ? 'W' : 'L'}` : 'Start';
      const current = depth === state.focusPath.length;
      return `<button type="button" class="path-tree-crumb${current ? ' is-current' : ''}" data-tree-action="ancestor" data-depth="${depth}" ${current ? 'aria-current="step"' : ''}>${escape(label)}</button>`;
    }).join('')}</nav>`;
  }

  function card(node) {
    const selection = state.view === 'selection';
    const label = selection ? ownSelections().length ? 'Selected outcomes' : 'Current outlook' : node.id === 'root' ? 'Start' : node.id.split('').join(' · ');
    const likelihood = selection ? selectionLikelihood() : node.cumulativeProbability;
    const metric = state.metric === 'bye' ? 'playoff' : state.metric;
    const applied = selection || selectedOutcomeSummary(state.model).applied(node);
    return `<article class="path-selected" data-tree-node="${selection ? 'selection' : node.id}">
      <div class="path-selected-heading"><strong>${escape(label)}</strong><span title="Game-odds likelihood of only the selected outcomes; unselected weeks remain open.">${escape(formatPathProbability(likelihood))} path${oneIn(likelihood) ? `<small>${escape(oneIn(likelihood))}</small>` : ''}</span></div>
      <div class="path-selected-metrics"><div><span>${escape(GOALS[metric])}</span><strong data-tree-value="goal">…</strong></div><div><span>No. 1 seed</span><strong data-tree-value="bye">…</strong></div><div><span>Most likely</span><strong data-tree-value="mode">…</strong><small data-tree-value="mode-probability"></small></div></div>
      <p class="path-tree-interval" data-tree-value="interval">Calculating…</p><p class="path-tree-samples" data-tree-value="samples"></p>
      <p class="path-tree-node-error" data-tree-value="error" role="alert" hidden></p>
      <div class="path-selected-actions"><button type="button" class="path-tree-button path-tree-primary" data-tree-action="apply" data-node="${node.id}" ${applied ? 'disabled' : ''}>${applied ? 'Applied' : 'Apply path'}</button><button type="button" class="path-tree-button" data-tree-action="refine" data-node="${node.id}" disabled>Refine</button><button type="button" class="path-tree-button" data-tree-action="pause">${state.paused ? 'Resume' : 'Pause'}</button></div>
    </article>`;
  }

  function paintNode(node) {
    if (node.id !== focusNode().id) return;
    const selection = state.view === 'selection';
    const element = container.querySelector(`[data-tree-node="${selection ? 'selection' : node.id}"]`);
    if (!element) return;
    const result = selection ? state.mainScenario?.result : state.estimates.get(node.key);
    const status = selection ? { state: state.mainScenario?.running ? 'running' : 'complete' } : state.statuses.get(node.key) || {};
    const set = (field, text) => { const target = element.querySelector(`[data-tree-value="${field}"]`); if (target) target.textContent = text; };
    const n = result?.iterations || 0, metric = state.metric === 'bye' ? 'playoff' : state.metric;
    if (result) {
      const estimate = result.estimates?.[metric] || result.estimate;
      const bye = result.estimates?.bye;
      const label = value => formatPercent(value?.probability, { samples: value?.source === 'market' ? 0 : n, interval: value?.interval });
      set('goal', label(estimate)); set('bye', label(bye));
      const modes = result.seedSummary?.modes || [];
      set('mode', !modes.length ? '…' : modes.length === 1 ? modes[0].seed ? `No. ${modes[0].seed}` : 'Out' : modes.map(mode => mode.seed || 'Out').join(' / '));
      const mode = result.seedSummary?.mode;
      const modeEstimate = result.seedSummary?.estimates?.[mode?.seed ? `seed${mode.seed}` : 'out'];
      set('mode-probability', mode ? formatPercent(mode.probability, { samples: n, interval: modeEstimate?.interval }) : '');
      const source = ({ market: 'Kalshi quote', 'market-calibrated': 'Kalshi-calibrated model', 'conditional-market': 'Kalshi-calibrated scenario', model: 'Model estimate', 'model-fallback': 'Model fallback' })[estimate?.source] || 'Model estimate';
      let sourceHtml = escape(source);
      const anchor = estimate?.anchor || estimate?.contributors?.[0];
      if (anchor?.marketUrl) {
        try { const url = new URL(anchor.marketUrl); if (url.protocol === 'https:' && (url.hostname === 'kalshi.com' || url.hostname.endsWith('.kalshi.com'))) sourceHtml = `<a href="${escape(url.href)}" target="_blank" rel="noopener">${sourceHtml}</a>`; } catch {}
      }
      const range = estimate?.interval ? ` · 95% ${formatPercentInterval(estimate.interval)}` : '';
      const interval = element.querySelector('[data-tree-value="interval"]');
      interval.innerHTML = sourceHtml + escape(range) + (anchor?.stale || state.model.data.futures?.stale ? ' · stale quote' : '');
      const timestamp = anchor?.quoteAsOf;
      interval.title = [timestamp ? `Quote checked ${new Date(timestamp).toLocaleString('en-US', { timeZone: 'America/New_York' })} ET.` : '', ...(estimate?.warnings || [])].join(' ');
      const effective = Number.isFinite(estimate?.effectiveSamples) && estimate.source?.includes('market') ? ` · ${Math.max(1, Math.round(estimate.effectiveSamples)).toLocaleString()} effective` : '';
      const running = ['running', 'queued'].includes(status.state);
      set('samples', n ? `${count(n)} seasons${effective}${running ? ' · refining' : ''}` : 'Preparing conditional scenarios…');
    }
    const error = element.querySelector('[data-tree-value="error"]');
    error.hidden = !status.error; error.textContent = status.error || '';
    const button = element.querySelector('[data-tree-action="refine"]');
    const busy = ['running', 'queued'].includes(status.state);
    button.disabled = busy || !n && !status.error || n >= samplingPolicy(state.precisionMode).max;
    button.textContent = status.error ? 'Retry' : busy ? 'Sampling…' : n >= samplingPolicy(state.precisionMode).max ? 'At limit' : 'Refine';
  }

  function paintStatus() {
    const text = container.querySelector('[data-tree-status]');
    if (text) text.textContent = state.paused ? 'Paused · samples saved'
      : state.queued ? `${state.queued} path${state.queued === 1 ? '' : 's'} refining · selected path first`
      : 'Path estimates ready · tap a branch to inspect';
    const button = container.querySelector('[data-tree-action="pause"]');
    if (button) { button.disabled = !state.queued && !state.paused; button.textContent = state.paused ? 'Resume' : 'Pause'; }
    visibleNodes().forEach(paintNode);
  }

  function render() {
    if (!state.model) {
      container.innerHTML = `<h2>Outcome paths</h2><p>${escape(state.error || 'Loading the schedule…')}</p>`;
      return;
    }
    const model = state.model, games = model.games, depth = Math.min(8, games.length);
    const controls = games.map(game => {
      const opponent = game.home === model.team ? game.away : game.home;
      const pick = selectedPicks(model)[game.id], loss = opponent;
      return `<div class="path-week"><span><b>W${game.week}</b> ${game.home === model.team ? 'vs' : '@'} ${escape(opponent)}</span><div><button type="button" data-tree-action="week-pick" data-game="${escape(game.id)}" data-winner="${escape(model.team)}" class="${pick === model.team ? 'is-picked is-win' : ''}" aria-pressed="${pick === model.team}" aria-label="Week ${game.week}: ${escape(model.team)} wins against ${escape(opponent)}, ${escape(formatPercent(outcomeProbability(model.data, game, model.team)))} chance"><span>W</span><small>${escape(formatPercent(outcomeProbability(model.data, game, model.team)))}</small></button><button type="button" data-tree-action="week-pick" data-game="${escape(game.id)}" data-winner="${escape(loss)}" class="${pick === loss ? 'is-picked is-loss' : ''}" aria-pressed="${pick === loss}" aria-label="Week ${game.week}: ${escape(model.team)} loses to ${escape(opponent)}, ${escape(formatPercent(outcomeProbability(model.data, game, loss)))} chance"><span>L</span><small>${escape(formatPercent(outcomeProbability(model.data, game, loss)))}</small></button></div></div>`;
    }).join('');
    container.innerHTML = `<header class="path-tree-heading"><h2>${escape(teamLabel())} paths</h2><span>${games.length} games · ${count(2 ** depth)} W/L paths${depth < games.length ? ' shown' : ''}</span></header>
      <div class="path-overview-legend"><span><i class="is-win"></i>Win · upper branch</span><span><i class="is-loss"></i>Loss · lower branch</span></div>
      <div class="path-overview" data-tree-overview>${overviewSvg()}</div>
      ${depth < games.length ? `<p class="path-tree-density">Overview shows the first ${depth} games. Every remaining game is editable below.</p>` : ''}
      ${state.pathNotice ? `<p class="path-tree-density" role="status">${escape(state.pathNotice)}</p>` : ''}
      <div class="path-week-controls" aria-label="Edit remaining team outcomes">${controls || '<p>No remaining regular-season games.</p>'}</div>
      ${card(focusNode())}
      <div class="path-tree-status-line"><span data-tree-status>Preparing path odds…</span>${!state.active ? '<button type="button" class="path-tree-button" data-tree-action="start">Calculate</button>' : ''}</div>
      ${state.error ? `<p class="path-tree-error" role="alert">${escape(state.error)} <button type="button" class="path-tree-button" data-tree-action="retry">Retry</button></p>` : ''}`;
    if (state.active) { paintNode(focusNode()); paintStatus(); }
  }

  function navigate(path) {
    state.view = 'path';
    state.focusPath = state.model.node(path).path;
    state.error = ''; state.pathNotice = '';
    render(); requestVisible();
    container.querySelector('.path-overview-svg')?.focus({ preventScroll: true });
  }

  function onClick(event) {
    const svg = event.target.closest('.path-overview-svg');
    if (svg && state.layout) {
      const box = svg.getBoundingClientRect(), layout = state.layout;
      const x = (event.clientX - box.left) / box.width * layout.width;
      const y = (event.clientY - box.top) / box.height * layout.height;
      if (y < 40) return;
      const depth = Math.max(0, Math.min(layout.depth, Math.round((x - layout.left) / (layout.right - layout.left) * layout.depth)));
      const candidates = state.nodes.filter(node => node.depth === depth);
      candidates.sort((a, b) => Math.abs(layout.positions.get(a.id).y - y) - Math.abs(layout.positions.get(b.id).y - y));
      if (candidates[0]) navigate(candidates[0].path);
      return;
    }
    const button = event.target.closest('[data-tree-action]');
    if (!button || !container.contains(button) || button.disabled) return;
    const action = button.dataset.treeAction;
    if (action === 'start') activate();
    else if (action === 'ancestor') navigate(state.focusPath.slice(0, Number(button.dataset.depth)));
    else if (action === 'week-pick') {
      const picks = { ...selectedPicks(state.model) }, { game: gameId, winner } = button.dataset;
      if (picks[gameId] === winner) delete picks[gameId]; else picks[gameId] = winner;
      state.focusPath = [];
      state.view = 'selection';
      onApplyPicks(picks, { keepPosition: true, quiet: true });
      container.querySelector(`[data-game="${gameId}"][data-winner="${winner}"]`)?.focus({ preventScroll: true });
    } else if (action === 'pause') {
      state.userPaused = !state.userPaused;
      send({ type: state.userPaused ? 'pause' : 'resume' });
    }
    else if (action === 'retry') {
      state.error = ''; state.generation++; ensureRunner(); configure(); render(); requestVisible();
    } else if (['explore', 'apply', 'refine'].includes(action)) {
      const node = visibleNodes().find(candidate => candidate.id === button.dataset.node);
      if (!node) return;
      if (action === 'explore') navigate(node.path);
      else if (action === 'apply') {
        const verified = state.model.node(node.path);
        onApplyPicks({ ...verified.picks }, { keepPosition: true });
      } else {
        if (state.view === 'selection') { onRefineScenario(); return; }
        const result = state.estimates.get(node.key);
        state.statuses.set(node.key, { state: 'queued', target: (result?.iterations || 0) + (state.precisionMode === 'high' ? 100000 : 50000) });
        paintNode(node);
        send({ type: 'request', nodes: [{ path: node.path, refine: Boolean(result?.iterations) }] });
        if (state.paused) { state.userPaused = false; send({ type: 'resume' }); }
      }
    }
  }

  function onChange(event) {
    if (event.target.dataset.treeAction === 'ties') {
      state.includeTie = event.target.checked;
      render(); requestVisible();
    }
  }
  function onKeyDown(event) {
    if (!event.target.closest('.path-overview-svg') || !state.model) return;
    const focus = focusNode(), children = state.model.children(focus);
    if (event.key === 'ArrowRight' && children[0]) navigate(children[0].path);
    else if (event.key === 'ArrowLeft' && focus.depth) navigate(focus.path.slice(0, -1));
    else if (['ArrowUp', 'ArrowDown'].includes(event.key) && focus.depth) {
      const siblings = state.model.children(state.model.node(focus.path.slice(0, -1)));
      navigate(siblings[event.key === 'ArrowUp' ? 0 : 1].path);
    } else if (event.key === 'Home') navigate([]);
    else if (event.key === 'Enter' || event.key === ' ') navigate(focus.path);
    else return;
    event.preventDefault();
  }
  container.addEventListener('click', onClick);
  container.addEventListener('change', onChange);
  container.addEventListener('keydown', onKeyDown);
  if (typeof IntersectionObserver === 'function') {
    state.observer = new IntersectionObserver(entries => {
      const visible = entries.some(entry => entry.isIntersecting);
      if (visible === state.visible) return;
      state.visible = visible;
      if (visible && state.model) { if (!state.active) activate(); else if (!state.userPaused) send({ type: 'resume' }); }
      else if (state.active) send({ type: 'pause' });
    }, { rootMargin: '40px 0px', threshold: 0.1 });
    state.observer.observe(container);
  }
  render();

  return {
    update({ data, picks = {}, team = 'BUF', metric = 'playoff', precisionMode = 'auto' }) {
      if (state.destroyed) return;
      try {
        const model = createTreeModel(data, { picks, team, overview: true });
        const selectionChanged = JSON.stringify(selectedPicks(model)) !== JSON.stringify(state.model && selectedPicks(state.model));
        const changedFutures = futuresKey(data) !== futuresKey(state.model?.data);
        const changedFuturesMetadata = data.futures !== state.model?.data?.futures;
        const nextMetric = Object.hasOwn(GOALS, metric) ? metric : 'playoff';
        const nextMode = samplingPolicy(precisionMode).mode;
        // Main-simulator progress/resume can re-send the same props. Preserve this
        // explorer's independently paused/refining work in that case.
        if (model.key === state.model?.key && nextMetric === state.metric && nextMode === state.precisionMode) {
          // Scores, source attribution, and refresh age can change without
          // changing the probabilities. Refresh those captions without touching
          // the worker, samples, focused path, or independent pause state.
          state.model = model;
          if (selectionChanged) { state.focusPath = selectedPrefix(model); state.view = 'selection'; }
          buildOverview();
          if (state.active && (changedFutures || changedFuturesMetadata)) send({ type: 'futures', futures: data.futures });
          render();
          if (selectionChanged && state.active) requestVisible();
          return;
        }
        const changed = model.key !== state.model?.key;
        let pathUpdate = reconcileTreePath(state.model, model, state.focusPath);
        if (pathUpdate.reason === 'picks' && state.model?.team === model.team
          && state.model.games.map(game => game.id).join() === model.games.map(game => game.id).join()) {
          pathUpdate = { path: model.node(state.focusPath).path, notice: '', reason: 'preserved' };
        }
        state.model = model;
        state.metric = nextMetric;
        state.precisionMode = nextMode;
        state.error = '';
        state.generation++;
        state.queued = 0;
        state.focusPath = selectionChanged ? selectedPrefix(model) : pathUpdate.path;
        if (selectionChanged) state.view = 'selection';
        state.pathNotice = pathUpdate.notice || (pathUpdate.reason === 'preserved' ? state.pathNotice : '');
        if (changed) state.statuses.clear();
        buildOverview();
        render();
        if (state.active) { ensureRunner(); configure(); requestVisible(); }
        else if (state.visible) activate();
        else if (state.observer) {
          // A hidden initial container can have entered view before data arrived.
          state.observer.unobserve(container); state.observer.observe(container);
        } else activate();
      } catch (error) {
        state.error = error instanceof Error ? error.message : String(error);
        render();
      }
    },
    updateScenario({ row, iterations = 0, picks = {}, running = false }) {
      if (!state.model || row?.id !== state.model.team || state.destroyed) return;
      const estimates = row.estimates || Object.fromEntries(Object.keys(GOALS).map(goal => [goal, estimateFor(row, goal, iterations)]));
      const seeds = row.coherentSeeds || row.seeds;
      const seedSummary = iterations && seeds?.every(Number.isFinite) ? { ...summarizeSeeds(seeds), estimates: row.coherentEstimates || null } : null;
      state.mainScenario = { picks, running, result: { iterations, estimates, metrics: row, seedSummary } };
      if (state.view === 'selection') paintNode(focusNode());
    },
    destroy() {
      state.destroyed = true; state.observer?.disconnect();
      clearTimeout(state.paintTimer);
      state.worker?.terminate(); state.fallback?.destroy();
      container.removeEventListener('click', onClick); container.removeEventListener('change', onChange);
      container.removeEventListener('keydown', onKeyDown);
      state.estimates.clear(); state.statuses.clear();
    },
  };
}
