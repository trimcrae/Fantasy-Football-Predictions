import { createTreeModel, createTreeRunner, outcomeProbability, reconcileTreePath, summarizeSeeds, TREE_INITIAL_SAMPLES } from './tree.mjs?v=20261205-vertical-paths';
import { probabilityInterval, samplingPolicy } from './precision.mjs?v=20261205-vertical-paths';
import { formatPercent, formatPercentInterval, formatOneIn, formatLikelihood } from './format.mjs?v=20261205-vertical-paths';
import { futuresKey, estimateFor } from './anchors.mjs?v=20261205-vertical-paths';
import { teamPalette } from './palette.mjs?v=20261205-vertical-paths';
import { layoutTree, initialCamera, clampCamera, zoomAroundPoint, panCamera, hitTest } from './tree-layout.mjs?v=20261205-vertical-paths';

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
  const state = { model: null, metric: 'bye', precisionMode: 'auto', generation: 0,
    active: false, focusPath: [], includeTie: false, paused: false, queued: 0,
    worker: null, fallback: null, observer: null, destroyed: false, error: '', pathNotice: '',
    estimates: new Map(), statuses: new Map(), nodes: [], nodeMap: new Map(), paintTimer: null, layout: null,
    visible: typeof IntersectionObserver !== 'function', userPaused: false, view: 'selection', mainScenario: null,
    camera: null, viewport: null, fullViewport: false, picksOpen: false, detailsOpen: false,
    resizeObserver: null, pointers: new Map(), gesture: null, ignoreClickUntil: 0 };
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
    // Path likelihoods are exact products of game probabilities. Only terminal
    // seed outcomes need simulations, so put those ahead of unused prefixes.
    ordered.push(...state.nodes.filter(node => node.depth === state.layout?.maxDepth || node.depth === Math.min(8, state.model.games.length)));
    return [...new Map(ordered.map(node => [node.id, node])).values()].slice(0, 512);
  };
  function buildOverview() {
    const nodes = overviewNodes(state.model);
    state.nodes = nodes; state.nodeMap = new Map(nodes.map(node => [node.id, node]));
  }
  const GUTTER = 34;
  function leafResult(node) {
    const sampled = state.estimates.get(node.key), main = state.mainScenario;
    const matches = main?.modelKey === state.model.key && main?.marketKey === futuresKey(state.model.data)
      && state.model.data.games.filter(game => game.status !== 'final').every(game => (main.picks[game.id] || null) === (node.picks[game.id] || null));
    return matches && main.result?.iterations && main.result.iterations > (sampled?.iterations || 0) ? main.result : sampled;
  }
  function leafLabels(node) {
    const result = leafResult(node), estimate = result?.estimates?.bye;
    const bye = Number.isFinite(estimate?.probability)
      ? formatPercent(estimate.probability, { samples: estimate.source === 'market' ? 0 : result.iterations, interval: estimate.interval }) : '…';
    const modes = result?.seedSummary?.modes || [];
    const mode = !modes.length ? '…' : modes.length === 1 ? modes[0].seed ? `#${modes[0].seed}` : 'Out'
      : modes.map(item => item.seed ? `#${item.seed}` : 'Out').join('/');
    return { bye, mode, result };
  }
  function nodeLabel(node, leaf = false) {
    const path = node.id === 'root' ? 'Now' : node.id.split('').join(' ');
    const likelihood = formatPathProbability(node.cumulativeProbability);
    const end = leaf ? leafLabels(node) : null;
    return `${path}: ${likelihood} chance of this path${end ? `. No. 1 seed ${end.bye}; most likely seed ${end.mode}` : ''}`;
  }
  function geometry() {
    const plot = container.querySelector('[data-tree-overview]');
    const width = Math.max(1, (plot?.clientWidth || container.clientWidth || 390) - GUTTER);
    const height = Math.max(1, plot?.clientHeight || 570);
    const depth = Math.min(8, state.model.games.length);
    const rowGap = Math.max(64, Math.min(92, (height - 32 - 22 - 39) / Math.max(1, depth)));
    const previous = state.layout;
    const layout = layoutTree(state.nodes, { rowGap, nodeHeight: 44, leafHeight: 78 });
    const viewport = { width, height };
    if (!state.camera || !previous || previous.maxDepth !== layout.maxDepth) state.camera = initialCamera(layout, viewport);
    else {
      const shift = (previous.width - layout.width) / 2 * state.camera.scale
        + (viewport.width - (state.viewport?.width || viewport.width)) / 2;
      state.camera = clampCamera({ ...state.camera, x: state.camera.x + shift }, viewport, layout);
    }
    state.layout = layout; state.viewport = viewport;
    return { layout, viewport };
  }
  function overviewSvg() {
    const palette = teamPalette(state.model.data.teams.find(team => team.id === state.model.team));
    const { layout, viewport } = geometry();
    const focused = focusNode().id, selections = selectedOutcomeSummary(state.model);
    const camera = state.camera, totalWidth = viewport.width + GUTTER;
    let svg = `<svg viewBox="0 0 ${totalWidth} ${viewport.height}" width="${totalWidth}" height="${viewport.height}" class="path-overview-svg" role="group" tabindex="0" aria-label="Top-down outcome tree. Percentages inside the tree show the chance of reaching that path. No. 1 seed odds appear only at the end of complete branches. Drag or pinch to explore all ${2 ** layout.maxDepth} paths."><defs><clipPath id="tree-canvas-clip"><rect x="${GUTTER}" width="${viewport.width}" height="${viewport.height}"/></clipPath></defs><rect width="100%" height="100%" fill="#fff"/><g clip-path="url(#tree-canvas-clip)"><g data-tree-world transform="translate(${camera.x + GUTTER} ${camera.y}) scale(${camera.scale})">`;
    for (const edge of layout.edges) {
      const node = state.nodeMap.get(edge.childId);
      const active = state.view === 'selection' ? selections.games.length > 0 && selections.compatible(node)
        : focused !== 'root' && focused.startsWith(node.id);
      const incompatible = state.view === 'selection' && selections.games.length > 0 && !selections.compatible(node);
      const middle = (edge.y1 + edge.y2) / 2;
      svg += `<path data-tree-edge="${edge.childId}" d="M${edge.x1},${edge.y1} C${edge.x1},${middle} ${edge.x2},${middle} ${edge.x2},${edge.y2}" fill="none" stroke="${edge.outcome === 'W' ? palette.primary : palette.secondary}" stroke-width="${active ? 2.8 : 1.5}" opacity="${incompatible ? .15 : active ? .95 : .48}"/>`;
    }
    for (const descriptor of layout.nodes) {
      const { node, x, y, width, height, leaf } = descriptor;
      const selected = state.view === 'path' && node.id === focused;
      const incompatible = state.view === 'selection' && selections.games.length > 0 && !selections.compatible(node);
      const color = node.outcome === 'loss' ? palette.secondary : palette.primary;
      const textColor = node.outcome === 'loss' ? palette.secondaryText : palette.primaryText;
      const likelihood = formatPathProbability(node.cumulativeProbability);
      const pathName = node.id === 'root' ? 'NOW' : node.id;
      const top = y - height / 2;
      const end = leaf ? leafLabels(node) : null;
      svg += `<g data-tree-action="select" data-node="${node.id}" data-tree-point="${node.id}"${leaf ? ' data-tree-leaf' : ''} role="button" aria-label="${escape(nodeLabel(node, leaf))}" opacity="${incompatible ? .32 : 1}"><title>${escape(nodeLabel(node, leaf))}</title><rect x="${x - width / 2}" y="${top}" width="${width}" height="${height}" rx="7" fill="${selected ? palette.soft : '#fff'}" stroke="${selected ? palette.ink : color}" stroke-width="${selected ? 2.3 : 1.1}"/><path d="M${x - width / 2 + 7},${top} H${x + width / 2 - 7}" stroke="${color}" stroke-width="3"/><text x="${x}" y="${top + 13}" text-anchor="middle" font-size="12" font-weight="700" letter-spacing=".4" fill="${textColor}">${escape(pathName)}</text><text data-tree-path-chance x="${x}" y="${top + 33}" text-anchor="middle" font-size="18" font-weight="750" fill="${palette.ink}">${escape(likelihood)}</text>`;
      if (leaf) svg += `<path d="M${x - width / 2 + 7},${top + 40} H${x + width / 2 - 7}" stroke="${palette.line}"/><text x="${x}" y="${top + 55}" text-anchor="middle" font-size="12" fill="${palette.muted}">1 seed <tspan data-leaf-bye font-weight="750" fill="${palette.primaryText}">${escape(end.bye)}</tspan></text><text x="${x}" y="${top + 71}" text-anchor="middle" font-size="12" fill="${palette.muted}">Likely <tspan data-leaf-mode font-weight="700" fill="${palette.ink}">${escape(end.mode)}</tspan></text>`;
      svg += '</g>';
    }
    svg += '</g></g><g data-tree-week-labels aria-hidden="true">';
    const rows = [{ week: 'Now', opponent: '', depth: 0 }, ...state.model.games.slice(0, layout.maxDepth).map((game, index) => ({
      week: `W${game.week}`, opponent: game.home === state.model.team ? game.away : game.home, depth: index + 1 }))];
    for (const row of rows) {
      const y = (layout.top + row.depth * layout.rowGap) * camera.scale + camera.y;
      svg += `<g data-week-depth="${row.depth}" transform="translate(0 ${y})"><rect x="0" y="-18" width="${GUTTER - 2}" height="36" rx="3" fill="#fff"/><text x="${(GUTTER - 2) / 2}" y="${row.depth ? -3 : 4}" text-anchor="middle" font-size="12" font-weight="750" fill="${palette.ink}">${row.week}</text>${row.opponent ? `<text x="${(GUTTER - 2) / 2}" y="11" text-anchor="middle" font-size="12" fill="${palette.muted}">${escape(row.opponent)}</text>` : ''}</g>`;
    }
    return svg + '</g></svg>';
  }
  function updateCamera() {
    if (!state.camera || !state.layout) return;
    container.querySelector('[data-tree-world]')?.setAttribute('transform', `translate(${state.camera.x + GUTTER} ${state.camera.y}) scale(${state.camera.scale})`);
    container.querySelectorAll('[data-week-depth]').forEach(element => {
      const y = (state.layout.top + Number(element.dataset.weekDepth) * state.layout.rowGap) * state.camera.scale + state.camera.y;
      element.setAttribute('transform', `translate(0 ${y})`);
    });
    const label = container.querySelector('[data-tree-zoom-label]');
    if (label) label.textContent = `${Math.round(state.camera.scale * 100)}%`;
  }
  function paintLeafOdds() {
    container.querySelectorAll('[data-tree-leaf]').forEach(element => {
      const node = state.nodeMap.get(element.dataset.node);
      if (!node) return;
      const { bye, mode } = leafLabels(node);
      element.querySelector('[data-leaf-bye]').textContent = bye;
      element.querySelector('[data-leaf-mode]').textContent = mode;
      element.setAttribute('aria-label', nodeLabel(node, true));
      element.querySelector('title').textContent = nodeLabel(node, true);
    });
  }
  function queuePaint() {
    if (state.paintTimer || state.destroyed) return;
    state.paintTimer = setTimeout(() => {
      state.paintTimer = null;
      if (state.model) { paintLeafOdds(); paintNode(focusNode()); }
      paintStatus();
    }, 150);
  }
  function resize() {
    if (state.destroyed || !state.model) return;
    const plot = container.querySelector('[data-tree-overview]');
    if (!plot || !plot.clientWidth || !plot.clientHeight) return;
    plot.innerHTML = overviewSvg(); updateCamera();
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
      state.worker = new Worker(new URL('./tree-worker.mjs?v=20261205-vertical-paths', import.meta.url), { type: 'module', name: 'playoff-path-tree' });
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
    const label = selection ? ownSelections().length ? `${ownSelections().length} games picked` : 'All outcomes open'
      : node.id === 'root' ? 'Start' : node.id.split('').join(' · ');
    const likelihood = selection ? selectionLikelihood() : node.cumulativeProbability;
    const applied = selection || selectedOutcomeSummary(state.model).applied(node);
    return `<aside class="path-selected" data-tree-node="${selection ? 'selection' : node.id}"><div class="path-selected-heading"><strong>${escape(label)}</strong><span>${escape(formatPathProbability(likelihood))} chance${oneIn(likelihood) ? ` · ${escape(oneIn(likelihood))}` : ''}</span></div><div class="path-selected-actions">${!applied ? `<button type="button" class="path-tree-button path-tree-primary" data-tree-action="apply" data-node="${node.id}">Use path</button>` : ''}<button type="button" class="path-tree-button" data-tree-action="details" aria-expanded="${state.detailsOpen}">Details</button></div></aside>
      <div class="path-details" ${state.detailsOpen ? '' : 'hidden'}><div class="path-drawer-heading"><strong>Path details</strong><button type="button" class="path-tree-button" data-tree-action="details" aria-label="Close path details">Close</button></div><p>Percentages in the tree are the chance of reaching each path, based on game odds. No. 1 seed and most likely seed are conditional on all the results at that branch’s end.</p><p class="path-tree-interval" data-tree-value="interval"></p><p class="path-tree-samples" data-tree-value="samples"></p><p class="path-tree-node-error" data-tree-value="error" role="alert" hidden></p><div class="path-selected-actions"><button type="button" class="path-tree-button" data-tree-action="refine" data-node="${node.id}" disabled>Refine</button><button type="button" class="path-tree-button" data-tree-action="pause">${state.paused ? 'Resume' : 'Pause'}</button></div><span data-tree-status></span></div>`;
  }
  function paintNode(node) {
    if (!state.model || node.id !== focusNode().id) return;
    const selection = state.view === 'selection';
    const result = selection ? state.mainScenario?.result : state.estimates.get(node.key);
    const status = selection ? { state: state.mainScenario?.running ? 'running' : 'complete' } : state.statuses.get(node.key) || {};
    const set = (field, text) => { const target = container.querySelector(`[data-tree-value="${field}"]`); if (target) target.textContent = text; };
    const n = result?.iterations || 0;
    const estimate = result?.estimates?.bye;
    const source = ({ market: 'Kalshi quote', 'market-calibrated': 'Kalshi-calibrated model', 'conditional-market': 'Kalshi-calibrated scenario', model: 'Model estimate', 'model-fallback': 'Model fallback' })[estimate?.source] || 'Model estimate';
    const anchor = estimate?.anchor || estimate?.contributors?.[0];
    set('interval', `${source}${anchor?.stale || state.model.data.futures?.stale ? ' · last known quote' : ''}${anchor?.quoteAsOf ? ` · quote checked ${new Date(anchor.quoteAsOf).toLocaleString('en-US', { timeZone: 'America/New_York' })} ET` : ''}`);
    set('samples', n ? `${count(n)} seasons${['running', 'queued'].includes(status.state) ? ' · refining' : ''}` : 'Seed estimates are being calculated for the ends of each branch.');
    const error = container.querySelector('[data-tree-value="error"]');
    if (error) { error.hidden = !status.error; error.textContent = status.error || ''; }
    const button = container.querySelector('[data-tree-action="refine"]');
    const busy = ['running', 'queued'].includes(status.state);
    if (button) {
      button.disabled = Boolean(node.nextGame) || busy || !n && !status.error || n >= samplingPolicy(state.precisionMode).max;
      button.textContent = status.error ? 'Retry' : busy ? 'Sampling…' : n >= samplingPolicy(state.precisionMode).max ? 'At limit' : 'Refine';
    }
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
    container.innerHTML = `<header class="path-tree-heading"><h2>${escape(teamLabel())} paths</h2><span>${games.length} games · ${count(2 ** depth)} paths</span></header>
      <div class="path-tree-tools" aria-label="Tree view controls"><button type="button" class="path-tree-button path-zoom" data-tree-action="zoom-out" aria-label="Zoom out">−</button><button type="button" class="path-tree-button path-zoom" data-tree-action="zoom-in" aria-label="Zoom in">+</button><button type="button" class="path-tree-button" data-tree-action="center" title="Return to readable size">Reset</button><button type="button" class="path-tree-button" data-tree-action="fit" title="Overview of every branch">All</button><span class="path-tree-zoom-label" data-tree-zoom-label>100%</span><button type="button" class="path-tree-button path-picks-toggle" data-tree-action="picks" aria-expanded="${state.picksOpen}">Picks${ownSelections().length ? ` (${ownSelections().length})` : ''}</button></div>
      <div class="path-overview-legend"><span><i class="is-win"></i>W</span><span><i class="is-loss"></i>L</span><span class="path-chance-key">% = path chance</span><span class="path-gesture-hint">Drag / pinch</span></div>
      <div class="path-overview" data-tree-overview></div>
      ${depth < games.length ? `<p class="path-tree-density">First ${depth} games shown. All remaining games are in Picks.</p>` : ''}
      ${state.pathNotice ? `<p class="path-tree-density" role="status">${escape(state.pathNotice)}</p>` : ''}
      <div class="path-picks-drawer" ${state.picksOpen ? '' : 'hidden'}><div class="path-drawer-heading"><strong>Pick game outcomes</strong><button type="button" class="path-tree-button" data-tree-action="picks" aria-label="Close game picks">Done</button></div><div class="path-week-controls" aria-label="Edit remaining team outcomes">${controls || '<p>No remaining regular-season games.</p>'}</div><button type="button" class="path-tree-button" data-tree-action="clear-picks">Clear team picks</button></div>
      ${card(focusNode())}
      ${state.error ? `<p class="path-tree-error" role="alert">${escape(state.error)} <button type="button" class="path-tree-button" data-tree-action="retry">Retry</button></p>` : ''}`;
    resize();
    if (state.active) { paintNode(focusNode()); paintStatus(); }
    if (typeof ResizeObserver === 'function') {
      state.resizeObserver ||= new ResizeObserver(() => resize());
      state.resizeObserver.disconnect(); state.resizeObserver.observe(container.querySelector('[data-tree-overview]'));
    }
  }

  function navigate(path) {
    state.view = 'path';
    state.focusPath = state.model.node(path).path;
    state.error = ''; state.pathNotice = '';
    render(); requestVisible();
    container.querySelector('.path-overview-svg')?.focus({ preventScroll: true });
  }

  function selectPoint(point) {
    if (!state.layout || !state.camera) return;
    const descriptor = hitTest(state.layout, point, state.camera, { padding: 3 });
    if (!descriptor) return;
    if (state.camera.scale < .72) state.camera = clampCamera({ scale: 1,
      x: state.viewport.width / 2 - descriptor.x, y: Math.min(0, state.viewport.height - descriptor.y - descriptor.height / 2 - 16) }, state.viewport, state.layout);
    navigate(descriptor.node.path);
  }
  function onClick(event) {
    const svg = event.target.closest('.path-overview-svg');
    if (Date.now() < state.ignoreClickUntil && (svg || event.target === container)) return;
    if (svg && state.layout) {
      const box = svg.getBoundingClientRect();
      selectPoint({ x: event.clientX - box.left - GUTTER, y: event.clientY - box.top });
      return;
    }
    const button = event.target.closest('[data-tree-action]');
    if (!button || !container.contains(button) || button.disabled) return;
    const action = button.dataset.treeAction;
    if (action === 'zoom-in' || action === 'zoom-out') {
      const scale = Math.max(.04, Math.min(3, state.camera.scale * (action === 'zoom-in' ? 1.4 : 1 / 1.4)));
      state.camera = zoomAroundPoint(state.camera, scale, { x: state.viewport.width / 2, y: state.viewport.height / 2 }, state.viewport, state.layout);
      updateCamera();
    } else if (action === 'center') { state.camera = initialCamera(state.layout, state.viewport); updateCamera(); }
    else if (action === 'fit') {
      const scale = Math.min(state.viewport.width / state.layout.width, state.viewport.height / state.layout.height);
      state.camera = initialCamera(state.layout, state.viewport, { scale }); updateCamera();
    } else if (action === 'picks') { state.picksOpen = !state.picksOpen; state.detailsOpen = false; render(); }
    else if (action === 'details') { state.detailsOpen = !state.detailsOpen; state.picksOpen = false; render(); }
    else if (action === 'clear-picks') {
      const picks = { ...selectedPicks(state.model) };
      state.model.games.forEach(game => delete picks[game.id]);
      state.view = 'selection'; state.focusPath = [];
      onApplyPicks(picks, { keepPosition: true, quiet: true });
    } else if (action === 'start') activate();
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
        if (node.nextGame) return;
        if (state.view === 'selection') { state.view = 'path'; render(); }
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
    let next = null;
    if (event.key === 'ArrowDown' && children[0]) next = children[0];
    else if (event.key === 'ArrowUp' && focus.depth) next = state.model.node(focus.path.slice(0, -1));
    else if (['ArrowLeft', 'ArrowRight'].includes(event.key) && focus.depth) {
      const siblings = state.model.children(state.model.node(focus.path.slice(0, -1)));
      next = siblings[event.key === 'ArrowLeft' ? 0 : 1];
    } else if (event.key === 'Home') next = state.model.node();
    else if (event.key === 'Enter' || event.key === ' ') next = focus;
    else return;
    event.preventDefault();
    if (next) {
      const descriptor = state.layout?.byId.get(next.id);
      if (descriptor) state.camera = clampCamera({ ...state.camera,
        x: state.viewport.width / 2 - descriptor.x * state.camera.scale,
        y: Math.min(0, state.viewport.height / 2 - descriptor.y * state.camera.scale) }, state.viewport, state.layout);
      navigate(next.path);
    }
  }
  function pointerPoint(event) {
    const svg = container.querySelector('.path-overview-svg');
    const box = svg?.getBoundingClientRect();
    return box ? { x: event.clientX - box.left - GUTTER, y: event.clientY - box.top } : null;
  }
  function beginGesture(moved = false) {
    const points = [...state.pointers.values()];
    if (!points.length) { state.gesture = null; return; }
    const a = points[0], b = points[1];
    state.gesture = { camera: { ...state.camera }, moved: moved || Boolean(b),
      point: b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : a,
      distance: b ? Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) : null };
  }
  function onPointerDown(event) {
    if (!event.target.closest('.path-overview-svg') || !state.camera || event.pointerType === 'mouse' && event.button !== 0) return;
    const point = pointerPoint(event); if (!point) return;
    state.pointers.set(event.pointerId, point);
    container.setPointerCapture?.(event.pointerId);
    beginGesture();
  }
  function onPointerMove(event) {
    if (!state.pointers.has(event.pointerId) || !state.gesture) return;
    const point = pointerPoint(event); if (!point) return;
    state.pointers.set(event.pointerId, point);
    const points = [...state.pointers.values()], gesture = state.gesture;
    if (points.length > 1 && gesture.distance) {
      const [a, b] = points, center = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const scale = Math.max(.04, Math.min(3, gesture.camera.scale * Math.hypot(a.x - b.x, a.y - b.y) / gesture.distance));
      const zoomed = zoomAroundPoint(gesture.camera, scale, gesture.point, state.viewport, state.layout);
      state.camera = panCamera(zoomed, { x: center.x - gesture.point.x, y: center.y - gesture.point.y }, state.viewport, state.layout);
      gesture.moved = true;
    } else {
      const delta = { x: point.x - gesture.point.x, y: point.y - gesture.point.y };
      if (Math.hypot(delta.x, delta.y) > 5) gesture.moved = true;
      if (gesture.moved) state.camera = panCamera(gesture.camera, delta, state.viewport, state.layout);
    }
    if (gesture.moved) { event.preventDefault(); container.classList.add('is-panning'); updateCamera(); }
  }
  function onPointerUp(event) {
    if (!state.pointers.has(event.pointerId)) return;
    const point = pointerPoint(event), tap = state.pointers.size === 1 && !state.gesture?.moved && event.type !== 'pointercancel';
    state.pointers.delete(event.pointerId);
    if (container.hasPointerCapture?.(event.pointerId)) container.releasePointerCapture(event.pointerId);
    state.ignoreClickUntil = Date.now() + 350;
    if (state.pointers.size) beginGesture(true); else { state.gesture = null; container.classList.remove('is-panning'); }
    if (tap && point) selectPoint(point);
  }
  function onWheel(event) {
    if (!event.target.closest('.path-overview-svg') || !state.camera) return;
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      const scale = Math.max(.04, Math.min(3, state.camera.scale * Math.exp(-event.deltaY * .01)));
      state.camera = zoomAroundPoint(state.camera, scale, pointerPoint(event), state.viewport, state.layout);
    } else state.camera = panCamera(state.camera, { x: -(event.deltaX || (event.shiftKey ? event.deltaY : 0)),
      y: event.shiftKey ? 0 : -event.deltaY }, state.viewport, state.layout);
    updateCamera();
  }
  container.addEventListener('click', onClick);
  container.addEventListener('change', onChange);
  container.addEventListener('keydown', onKeyDown);
  container.addEventListener('pointerdown', onPointerDown);
  container.addEventListener('pointermove', onPointerMove);
  container.addEventListener('pointerup', onPointerUp);
  container.addEventListener('pointercancel', onPointerUp);
  container.addEventListener('wheel', onWheel, { passive: false });
  if (typeof IntersectionObserver === 'function') {
    state.observer = new IntersectionObserver(entries => {
      const visible = state.fullViewport || entries.some(entry => entry.isIntersecting);
      if (visible === state.visible) return;
      state.visible = visible;
      if (visible && state.model) { if (!state.active) activate(); else if (!state.userPaused) send({ type: 'resume' }); }
      else if (state.active) send({ type: 'pause' });
    }, { rootMargin: '40px 0px', threshold: 0.1 });
    state.observer.observe(container);
  }
  render();

  return {
    resize,
    setViewport(open) {
      state.fullViewport = Boolean(open);
      if (open) { state.visible = true; if (state.model && !state.active) activate(); else if (!state.userPaused) send({ type: 'resume' }); }
      resize();
    },
    update({ data, picks = {}, team = 'BUF', metric = 'playoff', precisionMode = 'auto' }) {
      if (state.destroyed) return;
      try {
        const model = createTreeModel(data, { picks, team, overview: true });
        const selectionChanged = JSON.stringify(selectedPicks(model)) !== JSON.stringify(state.model && selectedPicks(state.model));
        const changedFutures = futuresKey(data) !== futuresKey(state.model?.data);
        const changedFuturesMetadata = data.futures !== state.model?.data?.futures;
        const nextMetric = 'bye'; // Only terminal No. 1 seed estimates are displayed in this view.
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
        const changedTeam = state.model?.team !== model.team;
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
        if (changed) { state.statuses.clear(); if (changedTeam) state.camera = null; }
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
      state.mainScenario = { picks: { ...picks }, modelKey: state.model.key, marketKey: futuresKey(state.model.data),
        running, result: { iterations, estimates, metrics: row, seedSummary } };
      if (state.view === 'selection') paintNode(focusNode());
      queuePaint();
    },
    destroy() {
      state.destroyed = true; state.observer?.disconnect(); state.resizeObserver?.disconnect();
      clearTimeout(state.paintTimer);
      state.worker?.terminate(); state.fallback?.destroy();
      container.removeEventListener('click', onClick); container.removeEventListener('change', onChange);
      container.removeEventListener('keydown', onKeyDown);
      container.removeEventListener('pointerdown', onPointerDown); container.removeEventListener('pointermove', onPointerMove);
      container.removeEventListener('pointerup', onPointerUp); container.removeEventListener('pointercancel', onPointerUp);
      container.removeEventListener('wheel', onWheel);
      state.estimates.clear(); state.statuses.clear();
    },
  };
}
