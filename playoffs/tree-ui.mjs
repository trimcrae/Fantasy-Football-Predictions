import { createTreeModel, createTreeRunner, outcomeProbability, TREE_INITIAL_SAMPLES } from './tree.mjs?v=20261205-pie-paths';
import { samplingPolicy } from './precision.mjs?v=20261205-pie-paths';
import { formatPercent } from './format.mjs?v=20261205-pie-paths';
import { futuresKey, estimateFor } from './anchors.mjs?v=20261205-pie-paths';
import { layoutPieTree } from './pie-tree-layout.mjs?v=20261205-pie-paths';
import { createPathProbabilities, cycleRowPick, relevantPathGoal } from './path-probability.mjs?v=20261205-pie-paths';

const GOALS = { playoff: 'Playoffs', division: 'Division', bye: 'No. 1 seed' };
const COLORS = { win: '#187b4c', loss: '#c83d49', gray: '#cbd1d7', ink: '#172637' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const count = value => Number(value || 0).toLocaleString();

export function formatPathProbability(value) {
  if (value === 0) return '0% in model';
  return formatPercent(value, { exact: true });
}

/** Retain every current-season prefix, with an explicit early-season size bound. */
export function overviewNodes(model, depthLimit = 8) {
  const depth = Math.min(depthLimit, model.games.length), nodes = [model.node()];
  for (let index = 0; index < nodes.length; index++) if (nodes[index].depth < depth)
    nodes.push(...model.children(nodes[index]));
  return nodes;
}

export function selectedOutcomeSummary(model) {
  const picks = model.selectionPicks || model.basePicks;
  const games = model.games.filter(game => picks[game.id]);
  return { games, likelihood: games.reduce((p, game) => p * outcomeProbability(model.data, game, picks[game.id]), 1),
    compatible: node => node.path.every(step => !picks[step.gameId] || picks[step.gameId] === step.winner),
    applied: node => model.games.every(game => picks[game.id] === node.picks[game.id]) };
}

function sector(start, fraction, color) {
  if (!(fraction > 0)) return '';
  if (fraction >= 1 - 1e-12) return `<circle cx="17" cy="17" r="15" fill="${color}"/>`;
  const a = start * Math.PI * 2 - Math.PI / 2, b = a + fraction * Math.PI * 2;
  const x1 = 17 + 15 * Math.cos(a), y1 = 17 + 15 * Math.sin(a);
  const x2 = 17 + 15 * Math.cos(b), y2 = 17 + 15 * Math.sin(b);
  return `<path d="M17 17 L${x1} ${y1} A15 15 0 ${fraction > .5 ? 1 : 0} 1 ${x2} ${y2} Z" fill="${color}"/>`;
}

/** One game pie per row; every combination fits the width and keeps its own samples. */
export function createTreeExplorer(container, { onApplyPicks = () => {} } = {}) {
  if (!container) throw new Error('A tree container is required.');
  const state = { model: null, metric: 'playoff', metricHint: null, precisionMode: 'auto', generation: 0,
    active: false, visible: typeof IntersectionObserver !== 'function', fullViewport: false,
    userPaused: false, paused: false, queued: 0, worker: null, fallback: null,
    observer: null, resizeObserver: null, destroyed: false, paintTimer: null,
    nodes: [], nodeMap: new Map(), leaves: [], estimates: new Map(), statuses: new Map(),
    conditional: null, layout: null, focused: null, mainScenario: null, goalContext: null, marketKey: '',
    error: '', detailsOpen: false };
  container.classList.add('path-tree');
  const picks = () => state.model.selectionPicks || state.model.basePicks;
  const ownSelections = () => state.model.games.filter(game => picks()[game.id]);
  const contextKey = () => `${state.model.key}:${JSON.stringify(Object.entries(picks()).sort())}:${state.marketKey}`;
  const compatible = node => state.conditional.forNode(node).compatible;
  const chance = node => {
    const value = state.conditional.forNode(node);
    return value.underflow ? '<1%' : formatPercent(value.probability, { exact: true });
  };

  function buildOverview() {
    state.nodes = overviewNodes(state.model);
    state.nodeMap = new Map(state.nodes.map(node => [node.id, node]));
    state.leaves = state.nodes.filter(node => !node.nextGame);
    state.conditional = createPathProbabilities(state.model);
    if (state.focused && !state.nodeMap.has(state.focused)) state.focused = null;
  }
  function leafResult(node) {
    const sampled = state.estimates.get(node.key), main = state.mainScenario;
    if (!main?.result?.iterations || main.result.iterations <= (sampled?.iterations || 0)) return sampled;
    const matches = main.modelKey === state.model.key && main.marketKey === state.marketKey
      && state.model.data.games.filter(game => game.status !== 'final').every(game => (main.picks[game.id] || null) === (node.picks[game.id] || null));
    return matches && main.result?.iterations && main.result.iterations > (sampled?.iterations || 0) ? main.result : sampled;
  }
  function goalLabel(node) {
    const result = leafResult(node), estimate = result?.estimates?.[state.metric];
    return Number.isFinite(estimate?.probability)
      ? formatPercent(estimate.probability, { samples: estimate.source === 'market' ? 0 : result.iterations, interval: estimate.interval }) : '…';
  }
  function combinationLabel(node) {
    return `${node.id === 'root' ? 'Final results' : node.id.split('').join(' ')}. ${chance(node)} chance given your picks. ${GOALS[state.metric]} ${goalLabel(node)} if this combination occurs.${compatible(node) ? '' : ' This combination conflicts with your picks; its goal estimate describes the alternative results.'}`;
  }
  function branchIsFocused(id) { return state.focused && (id === 'root' || state.focused.startsWith(id)); }

  function treeSvg(layout, gutter) {
    const totalWidth = layout.width + gutter;
    let svg = `<svg viewBox="0 0 ${totalWidth} ${layout.height}" width="${totalWidth}" height="${layout.height}" class="path-overview-svg" role="img" aria-label="All remaining win and loss branches. Tap a game row to choose its outcome. Gray branches conflict with your picks."><g transform="translate(${gutter} 0)">`;
    for (const edge of layout.edges) {
      const node = state.nodeMap.get(edge.childId), active = compatible(node), focused = branchIsFocused(node.id);
      const parent = layout.byId.get(edge.parentId), child = layout.byId.get(edge.childId);
      const middle = (parent.y + child.y) / 2;
      svg += `<path data-tree-edge="${node.id}" data-compatible="${active}" d="M${parent.x} ${parent.y} C${parent.x} ${middle} ${child.x} ${middle} ${child.x} ${child.y}" fill="none" stroke="${active ? edge.outcome === 'W' ? COLORS.win : COLORS.loss : COLORS.gray}" stroke-width="${focused ? 2 : active ? 1.25 : .75}" opacity="${active ? state.focused && !focused ? .25 : .8 : .36}"/>`;
    }
    for (const descriptor of layout.nodes) {
      const active = compatible(descriptor.node), focused = branchIsFocused(descriptor.id);
      svg += `<circle data-tree-point="${descriptor.id}" data-compatible="${active}" cx="${descriptor.x}" cy="${descriptor.y}" r="${descriptor.terminal ? .9 : focused ? 2.4 : 1.7}" fill="${active ? COLORS.ink : COLORS.gray}" opacity="${active ? state.focused && !focused ? .3 : 1 : .4}"/>`;
    }
    return svg + '</g></svg>';
  }
  function gamePie(game) {
    const pick = picks()[game.id], win = outcomeProbability(state.model.data, game, state.model.team);
    const loss = outcomeProbability(state.model.data, game, game.home === state.model.team ? game.away : game.home);
    const content = pick === state.model.team ? sector(0, 1, COLORS.win)
      : pick && pick !== 'tie' ? sector(0, 1, COLORS.loss)
      : pick === 'tie' ? '' : sector(0, win, COLORS.win) + sector(win, loss, COLORS.loss);
    return `<svg data-game-pie data-pick="${pick ? pick === 'tie' ? 'tie' : pick === state.model.team ? 'win' : 'loss' : 'open'}" viewBox="0 0 34 34" aria-hidden="true"><circle cx="17" cy="17" r="15" fill="${COLORS.gray}"/>${content}<circle cx="17" cy="17" r="15.5" fill="none" stroke="#fff" stroke-width="1"/></svg>`;
  }
  function gameRow(game, index, rowGap) {
    const pick = picks()[game.id], selection = !pick ? 'Open' : pick === 'tie' ? 'Tie' : pick === state.model.team ? 'Win' : 'Loss';
    const next = selection === 'Open' ? 'win' : selection === 'Win' ? 'loss' : 'open';
    const opponent = game.home === state.model.team ? game.away : game.home;
    return `<button type="button" data-tree-row data-tree-action="cycle-row" data-game="${escape(game.id)}" data-selection="${selection.toLowerCase()}" class="path-game-row is-${selection.toLowerCase()}" style="top:${index * rowGap}px;height:${rowGap}px" aria-label="Week ${game.week}, ${state.model.team} ${game.home === state.model.team ? 'versus' : 'at'} ${opponent}: ${selection}. Tap to choose ${next}." title="Tap to cycle open, win, loss"><span class="path-game-label"><b>W${game.week}</b><span>${game.home === state.model.team ? 'vs' : '@'} ${escape(opponent)}</span></span><span class="path-game-control">${gamePie(game)}<span>${selection}</span></span></button>`;
  }
  function resize() {
    if (state.destroyed || !state.model) return;
    const plot = container.querySelector('[data-tree-overview]');
    if (!plot || !(plot.clientWidth || container.clientWidth)) return;
    const width = plot.clientWidth || container.clientWidth, gutter = width < 350 ? 92 : 100;
    const games = Math.min(8, state.model.games.length);
    const rowGap = Math.max(44, Math.min(60, Math.floor(((container.clientHeight || 720) - 270) / Math.max(1, games))));
    state.layout = layoutPieTree(state.nodes, { width: Math.max(40, width - gutter), padding: 5,
      top: rowGap / 2, rowGap, maxRadius: 2, leafGap: rowGap / 2 + 10, bottom: 5 });
    plot.style.height = `${state.layout.height}px`;
    plot.innerHTML = treeSvg(state.layout, gutter) + state.model.games.slice(0, games).map((game, index) => gameRow(game, index, rowGap)).join('');
  }
  function combinationCard(node) {
    const active = compatible(node), selected = node.id === state.focused;
    const pattern = node.id === 'root' ? '<span>Final</span>' : node.id.split('').map(letter => `<span class="is-${letter === 'W' ? 'win' : 'loss'}">${letter}</span>`).join('');
    return `<button type="button" data-combination="${node.id}" data-tree-action="combination" data-node="${node.id}" data-compatible="${active}" class="path-combination${active ? '' : ' is-incompatible'}${selected ? ' is-focused' : ''}" aria-pressed="${selected}" aria-label="${escape(combinationLabel(node))}"><span class="path-combination-pattern" aria-hidden="true">${pattern}</span><span class="path-combination-number"><strong data-combination-chance>${chance(node)}</strong><span>Path</span></span><span class="path-combination-number"><strong data-combination-goal>${goalLabel(node)}</strong><span data-combination-goal-label>${GOALS[state.metric]}</span></span></button>`;
  }
  function focusSummary() {
    const node = state.nodeMap.get(state.focused), result = node && leafResult(node);
    return node ? `${node.id === 'root' ? 'Final' : node.id.split('').join(' · ')}${result?.iterations ? ` · ${count(result.iterations)} seasons` : ''}` : 'Tap a combination to trace its branch';
  }
  function details() {
    return `<div class="path-details" ${state.detailsOpen ? '' : 'hidden'}><div class="path-drawer-heading"><strong>How to read this tree</strong><button type="button" class="path-tree-button" data-tree-action="details">Close</button></div><p>Each pie shows that game’s win and loss odds. Tap its row to cycle Open → Win → Loss → Open. A picked game becomes a solid green or red circle.</p><p>Path is the chance of that complete combination given your picks. Picked games are assumed; only open games contribute to its remaining likelihood. Gray combinations conflict with your picks. Their goal estimates describe those alternative results.</p><p>The second percentage is the team’s chance at the displayed goal if that complete combination occurs. The goal is chosen from playoffs, division, and No. 1 seed using the biggest available game swings.</p><p>Ties remain possible in open games and are omitted from this win/loss tree. Ties selected on the Scenario page stay fixed; tap that row to reopen it.</p><p data-tree-focus>${escape(focusSummary())}</p><p data-tree-status></p><div class="path-details-actions"><button type="button" class="path-tree-button" data-tree-action="refine" ${state.focused ? '' : 'disabled'}>Refine selected</button><button type="button" class="path-tree-button" data-tree-action="pause">${state.paused ? 'Resume' : 'Pause'}</button></div></div>`;
  }
  function render({ resetScroll = false } = {}) {
    if (!state.model) { container.innerHTML = `<h2>Outcome paths</h2><p>${escape(state.error || 'Loading the schedule…')}</p>`; return; }
    const scroll = resetScroll ? 0 : container.querySelector('[data-combination-scroll]')?.scrollTop || 0;
    const compatibleCount = state.leaves.filter(compatible).length;
    const ordered = [...state.leaves].sort((a, b) => Number(compatible(b)) - Number(compatible(a)) || b.id.localeCompare(a.id));
    container.innerHTML = `<div class="path-tree-tools"><span class="path-cycle-hint">Tap a row: Open → Win → Loss</span><button type="button" class="path-tree-button" data-tree-action="clear-picks" ${ownSelections().length ? '' : 'disabled'}>Reset</button><button type="button" class="path-tree-button" data-tree-action="details" aria-label="How to read the outcome tree" aria-expanded="${state.detailsOpen}">?</button></div><div class="path-overview-legend"><span><i class="is-win"></i>Win</span><span><i class="is-loss"></i>Loss</span><span><i class="is-gray"></i>Ruled out by picks</span></div><div class="path-overview" data-tree-overview></div><div class="path-combinations-heading"><div><strong>Combinations</strong><span>${compatibleCount} open · ${state.leaves.length} total</span></div><span data-path-goal>${GOALS[state.metric]}</span></div><div class="path-combination-scroll" data-combination-scroll><div class="path-combinations">${ordered.map(combinationCard).join('')}</div>${state.leaves.length ? '<p class="path-tie-note">Path chances assume your picks. Unpicked ties remain possible.</p>' : '<p class="path-tie-note">The first eight games are shown. Complete combinations will appear when eight or fewer games remain.</p>'}${state.model.games.length > 8 ? `<div class="path-extra-games">${state.model.games.slice(8).map((game, index) => gameRow(game, index, 52)).join('')}</div>` : ''}</div><div class="path-tree-footer"><span data-tree-focus>${escape(focusSummary())}</span><span data-tree-status role="status" aria-live="polite"></span></div>${details()}${state.error ? `<p class="path-tree-error" role="alert">${escape(state.error)} <button type="button" class="path-tree-button" data-tree-action="retry">Retry</button></p>` : ''}`;
    resize();
    const area = container.querySelector('[data-combination-scroll]');
    if (area) area.scrollTop = scroll;
    paintStatus();
    if (typeof ResizeObserver === 'function') {
      state.resizeObserver ||= new ResizeObserver(() => resize());
      state.resizeObserver.disconnect(); state.resizeObserver.observe(container);
    }
  }
  function paintCombinations() {
    container.querySelectorAll('[data-combination]').forEach(element => {
      const node = state.nodeMap.get(element.dataset.combination);
      if (!node) return;
      const goal = element.querySelector('[data-combination-goal]'); if (goal) goal.textContent = goalLabel(node);
      const label = element.querySelector('[data-combination-goal-label]'); if (label) label.textContent = GOALS[state.metric];
      element.setAttribute('aria-label', combinationLabel(node));
    });
    container.querySelectorAll('[data-path-goal]').forEach(element => { element.textContent = GOALS[state.metric]; });
    container.querySelectorAll('[data-tree-focus]').forEach(element => { element.textContent = focusSummary(); });
  }
  function paintStatus() {
    const ready = state.leaves.filter(node => leafResult(node)?.iterations >= TREE_INITIAL_SAMPLES).length;
    const text = state.paused ? 'Paused' : ready < state.leaves.length ? `${ready}/${state.leaves.length} ready` : 'Updated';
    container.querySelectorAll('[data-tree-status]').forEach(element => { element.textContent = text; });
    const node = state.nodeMap.get(state.focused), status = node && state.statuses.get(node.key);
    const refine = container.querySelector('[data-tree-action="refine"]');
    if (refine) refine.disabled = !node || Boolean(node.nextGame) || ['queued', 'running'].includes(status?.state);
    const pause = container.querySelector('[data-tree-action="pause"]');
    if (pause) { pause.disabled = !state.queued && !state.paused; pause.textContent = state.paused ? 'Resume' : 'Pause'; }
  }
  function queuePaint() {
    if (state.paintTimer || state.destroyed) return;
    state.paintTimer = setTimeout(() => { state.paintTimer = null; if (state.model) { paintCombinations(); paintStatus(); } }, 120);
  }
  function remember(key, result) {
    state.estimates.delete(key); state.estimates.set(key, result);
    while (state.estimates.size > 512) state.estimates.delete(state.estimates.keys().next().value);
  }
  function send(message) {
    const payload = { generation: state.generation, ...message };
    if (state.destroyed) return;
    if (state.worker) state.worker.postMessage(payload); else state.fallback?.handle(payload);
  }
  function configure() {
    send({ type: 'configure', data: state.model.data, picks: state.model.basePicks, team: state.model.team,
      seed: state.model.seed, metric: state.metric, precisionMode: state.precisionMode,
      paused: state.userPaused || !state.visible, overview: true });
  }
  function requestLeaves() {
    if (!state.active || !state.model) return;
    const ordered = [...state.leaves].sort((a, b) => Number(b.id === state.focused) - Number(a.id === state.focused)
      || Number(compatible(b)) - Number(compatible(a)) || b.cumulativeProbability - a.cumulativeProbability);
    send({ type: 'visible', nodeIds: ordered.map(node => node.id) });
    send({ type: 'prioritize', nodeIds: ordered.map(node => node.id) });
    ordered.forEach(node => { if (!state.estimates.has(node.key)) state.statuses.set(node.key, { state: 'queued' }); });
    send({ type: 'request', nodes: ordered.map(node => ({ path: node.path })) });
    paintStatus();
  }
  function receive(message) {
    if (state.destroyed || message.generation !== state.generation || !state.model) return;
    if (message.type === 'node') {
      const key = `${state.model.key}:${message.nodeId}`;
      if (message.result?.nodeKey !== key) return;
      remember(key, message.result); state.statuses.set(key, { state: message.state, error: null }); queuePaint();
    } else if (message.type === 'state') {
      state.paused = message.paused; state.queued = message.queued; queuePaint();
    } else if (message.type === 'error') {
      if (message.nodeId) state.statuses.set(`${state.model.key}:${message.nodeId}`, { state: 'error', error: message.message });
      state.error = message.message || 'A combination could not be calculated.'; render();
    }
  }
  function ensureRunner() {
    if (state.worker || state.fallback) return;
    const fallback = () => {
      state.worker?.terminate(); state.worker = null;
      state.fallback?.destroy(); state.fallback = createTreeRunner(receive, { batchSize: 200 });
    };
    try {
      if (typeof Worker !== 'function') throw new Error('Worker unavailable');
      state.worker = new Worker(new URL('./tree-worker.mjs?v=20261205-pie-paths', import.meta.url), { type: 'module', name: 'playoff-combinations' });
      state.worker.onmessage = event => receive(event.data);
      state.worker.onerror = event => { event.preventDefault(); if (!state.destroyed) { fallback(); state.generation++; configure(); requestLeaves(); } };
    } catch { fallback(); }
  }
  function activate() {
    if (state.destroyed || !state.model || state.active) return;
    state.active = true; ensureRunner(); configure(); requestLeaves();
  }
  function onClick(event) {
    const button = event.target.closest('[data-tree-action]');
    if (!button || !container.contains(button) || button.disabled || !state.model) return;
    const action = button.dataset.treeAction;
    if (action === 'cycle-row') {
      const game = state.model.games.find(candidate => candidate.id === button.dataset.game);
      if (!game) return;
      state.focused = null;
      onApplyPicks(cycleRowPick(game, state.model.team, picks()), { keepPosition: true, quiet: true });
      container.querySelector(`[data-tree-row][data-game="${game.id}"]`)?.focus({ preventScroll: true });
    } else if (action === 'clear-picks') {
      const next = { ...picks() }; state.model.games.forEach(game => delete next[game.id]); state.focused = null;
      onApplyPicks(next, { keepPosition: true, quiet: true });
    } else if (action === 'combination') {
      state.focused = state.focused === button.dataset.node ? null : button.dataset.node;
      render(); requestLeaves();
      container.querySelector(`[data-combination="${button.dataset.node}"]`)?.focus({ preventScroll: true });
    } else if (action === 'details') { state.detailsOpen = !state.detailsOpen; render(); }
    else if (action === 'pause') { state.userPaused = !state.userPaused; send({ type: state.userPaused ? 'pause' : 'resume' }); }
    else if (action === 'retry') { state.error = ''; state.generation++; ensureRunner(); configure(); render(); requestLeaves(); }
    else if (action === 'refine') {
      const node = state.nodeMap.get(state.focused); if (!node || node.nextGame) return;
      state.statuses.set(node.key, { state: 'queued' });
      send({ type: 'request', nodes: [{ path: node.path, refine: true }] });
      if (state.paused) { state.userPaused = false; send({ type: 'resume' }); }
      paintStatus();
    }
  }
  container.addEventListener('click', onClick);
  if (typeof IntersectionObserver === 'function') {
    state.observer = new IntersectionObserver(entries => {
      const visible = state.fullViewport || entries.some(entry => entry.isIntersecting);
      if (visible === state.visible) return;
      state.visible = visible;
      if (visible && state.model) { if (!state.active) activate(); else if (!state.userPaused) send({ type: 'resume' }); }
      else if (state.active) send({ type: 'pause' });
    }, { rootMargin: '40px 0px', threshold: .1 });
    state.observer.observe(container);
  }
  render();
  return {
    resize,
    setViewport(open) {
      state.fullViewport = Boolean(open);
      if (open) { state.visible = true; if (!state.active) activate(); else if (!state.userPaused) send({ type: 'resume' }); }
      resize();
    },
    update({ data, picks: selections = {}, team = 'BUF', metric = 'playoff', precisionMode = 'auto' }) {
      if (state.destroyed) return;
      try {
        const model = createTreeModel(data, { picks: selections, team, overview: true });
        const previous = state.model, changed = model.key !== previous?.key;
        const nextMarketKey = futuresKey(data), changedFutures = nextMarketKey !== state.marketKey;
        const selectionChanged = JSON.stringify(model.selectionPicks) !== JSON.stringify(previous?.selectionPicks);
        const changedMetadata = data.futures !== previous?.data?.futures;
        const nextMode = samplingPolicy(precisionMode).mode, changedMode = nextMode !== state.precisionMode;
        state.model = model; state.marketKey = nextMarketKey; state.metricHint = metric; state.precisionMode = nextMode; state.error = '';
        if (previous?.team !== team || changed) { state.focused = null; state.goalContext = null; }
        buildOverview(); render({ resetScroll: selectionChanged });
        if (changed || changedMode) {
          state.generation++; state.queued = 0; state.statuses.clear();
          if (state.active) { ensureRunner(); configure(); requestLeaves(); }
        } else if (state.active) {
          if (changedFutures || changedMetadata) send({ type: 'futures', futures: data.futures });
          requestLeaves();
        }
        if (!state.active && state.visible) activate();
        else if (!state.active && state.observer) { state.observer.unobserve(container); state.observer.observe(container); }
      } catch (error) { state.error = error instanceof Error ? error.message : String(error); render(); }
    },
    updateScenario({ row, result: projected, iterations = 0, picks: selections = {}, running = false }) {
      if (!state.model || row?.id !== state.model.team || state.destroyed) return;
      const estimates = row.estimates || Object.fromEntries(Object.keys(GOALS).map(goal => [goal, estimateFor(row, goal, iterations)]));
      state.mainScenario = { picks: { ...selections }, modelKey: state.model.key, marketKey: state.marketKey,
        running, result: { iterations, estimates, metrics: row } };
      const key = contextKey();
      if (state.goalContext !== key && (iterations >= TREE_INITIAL_SAMPLES || !state.goalContext)) {
        const goal = relevantPathGoal(projected, { teamId: state.model.team, row, picks: selections,
          automaticGoal: iterations >= TREE_INITIAL_SAMPLES ? state.metricHint : null });
        if (iterations >= TREE_INITIAL_SAMPLES) state.goalContext = key;
        if (goal !== state.metric) {
          state.metric = goal;
          if (state.active) { state.generation++; configure(); requestLeaves(); }
        }
      }
      queuePaint();
    },
    destroy() {
      state.destroyed = true; state.observer?.disconnect(); state.resizeObserver?.disconnect();
      clearTimeout(state.paintTimer); state.worker?.terminate(); state.fallback?.destroy();
      container.removeEventListener('click', onClick); state.estimates.clear(); state.statuses.clear();
    },
  };
}
