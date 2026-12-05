import { createTreeModel, createTreeRunner, outcomeProbability, reconcileTreePath, TREE_INITIAL_SAMPLES } from './tree.mjs';
import { formatProbability, probabilityInterval, samplingPolicy } from './precision.mjs';

const GOALS = { playoff: 'Make playoffs', division: 'Win division', bye: 'No. 1 seed', champion: 'Win Super Bowl' };
const OUTCOMES = { win: 'WIN', loss: 'LOSS', tie: 'TIE' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const count = value => Number(value || 0).toLocaleString();

/** Exact model likelihood, retaining useful digits for very unlikely paths. */
export function formatPathProbability(value) {
  if (value === 1) return '100%';
  if (value === 0) return '0% in model';
  if (!(value > 0 && value < 1)) return '—';
  if (value > 0.999) return '>99.9%';
  if (value < 0.00001) return `${(value * 100).toExponential(2)}%`;
  return `${new Intl.NumberFormat(undefined, { maximumSignificantDigits: 3 }).format(value * 100)}%`;
}

function oneIn(value) {
  if (!(value > 0 && value < 0.01)) return '';
  const denominator = 1 / value;
  return `About 1 in ${denominator >= 1e9 ? denominator.toExponential(2) : new Intl.NumberFormat(undefined, { maximumSignificantDigits: 3 }).format(denominator)}`;
}

function intervalText(interval) {
  if (!interval) return 'Calculating sampling interval…';
  const endpoint = value => value === 0 ? '0' : value === 1 ? '100'
    : new Intl.NumberFormat(undefined, { maximumSignificantDigits: 4 }).format(value * 100);
  return `${endpoint(interval.low)}–${endpoint(interval.high)}% · approx. 95% sampling interval`;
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

/** Mobile-first focused tree: one path and its next children, with cached ancestors. */
export function createTreeExplorer(container, { onApplyPicks = () => {} } = {}) {
  if (!container) throw new Error('A tree container is required.');
  const state = { model: null, metric: 'playoff', precisionMode: 'auto', generation: 0,
    active: false, focusPath: [], includeTie: false, paused: false, queued: 0,
    worker: null, fallback: null, observer: null, destroyed: false, error: '', pathNotice: '',
    estimates: new Map(), statuses: new Map() };
  container.classList.add('path-tree');

  const teamLabel = () => state.model.data.teams.find(team => team.id === state.model.team)?.shortName || state.model.team;
  const focusNode = () => state.model.node(state.focusPath);
  const visibleNodes = () => {
    if (!state.model) return [];
    const focus = focusNode();
    return [focus, ...state.model.children(focus, { includeTie: state.includeTie })];
  };
  const remember = (key, value) => {
    state.estimates.delete(key); state.estimates.set(key, value);
    while (state.estimates.size > 96) state.estimates.delete(state.estimates.keys().next().value);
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
      paused: state.paused });
  }

  function receive(message) {
    if (state.destroyed || message.generation !== state.generation || !state.model) return;
    if (message.type === 'node') {
      const key = `${state.model.key}:${message.nodeId}`;
      if (message.result?.nodeKey !== key) return;
      remember(key, message.result);
      state.statuses.set(key, { state: message.state, target: message.target, reason: message.reason });
      const node = visibleNodes().find(candidate => candidate.id === message.nodeId);
      if (node) paintNode(node);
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
      state.worker = new Worker(new URL('./tree-worker.mjs', import.meta.url), { type: 'module', name: 'playoff-path-tree' });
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
    state.observer?.disconnect();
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

  function card(node, current) {
    const game = node.lastGame;
    const opponent = game ? game.home === state.model.team ? game.away : game.home : null;
    const label = node.outcome ? `${OUTCOMES[node.outcome]} · ${state.model.team}` : 'Current scenario';
    const matchup = game ? `Week ${game.week} · ${state.model.team} ${game.home === state.model.team ? 'vs.' : 'at'} ${opponent}` : `${Object.keys(state.model.basePicks).length} main picks held fixed`;
    const edge = node.depth ? `<div><span>This branch</span><strong>${escape(formatPathProbability(node.branchProbability))}</strong></div>`
      : '<div><span>Given your main picks</span><strong>100%</strong></div>';
    return `<article class="path-tree-card ${node.outcome ? `is-${node.outcome}` : 'is-root'}${current ? ' is-focus' : ''}" data-tree-node="${node.id}">
      <div class="path-tree-card-head"><div><h4>${escape(label)}</h4><p>${escape(matchup)}</p></div><span class="path-tree-depth">${current ? 'Current path' : `Step ${node.depth}`}</span></div>
      <div class="path-tree-likelihoods">${edge}<div><span>Reach this path</span><strong>${escape(formatPathProbability(node.cumulativeProbability))}</strong>${oneIn(node.cumulativeProbability) ? `<small>${escape(oneIn(node.cumulativeProbability))}</small>` : ''}</div></div>
      ${branchSource(game)}
      <div class="path-tree-goal"><span>${escape(GOALS[state.metric])}</span><strong data-tree-value="goal">…</strong></div>
      <div class="path-tree-meter" aria-hidden="true"><span data-tree-value="bar"></span></div>
      <p class="path-tree-interval" data-tree-value="interval">Calculating sampling interval…</p>
      <p class="path-tree-samples" data-tree-value="samples">Waiting for ${count(TREE_INITIAL_SAMPLES)} full conditional seasons…</p>
      <div class="path-tree-seed-footer"><div><span>No. 1 seed chance</span><strong data-tree-value="bye">…</strong></div><div><span>Most likely</span><strong data-tree-value="mode">Calculating…</strong><small data-tree-value="mode-probability"></small></div></div>
      <p class="path-tree-node-error" data-tree-value="error" role="alert" hidden></p>
      <div class="path-tree-card-actions">
        ${!current && node.nextGame ? `<button type="button" class="path-tree-button path-tree-primary" data-tree-action="explore" data-node="${node.id}">Explore next game <span aria-hidden="true">→</span></button>` : ''}
        ${node.depth ? `<button type="button" class="path-tree-button${!node.nextGame && !current ? ' path-tree-primary' : ''}" data-tree-action="apply" data-node="${node.id}">Apply this path</button>` : ''}
        <button type="button" class="path-tree-button path-tree-refine" data-tree-action="refine" data-node="${node.id}" disabled>Calculating…</button>
      </div>
    </article>`;
  }

  function paintNode(node) {
    const element = container.querySelector(`[data-tree-node="${node.id}"]`);
    if (!element) return;
    const result = state.estimates.get(node.key);
    const status = state.statuses.get(node.key) || {};
    const set = (field, text) => { const target = element.querySelector(`[data-tree-value="${field}"]`); if (target) target.textContent = text; };
    const n = result?.iterations || 0;
    if (n) {
      const probability = result.metrics[state.metric];
      const interval = probabilityInterval(probability, n);
      set('goal', formatProbability(probability, n));
      set('interval', intervalText(interval));
      element.querySelector('[data-tree-value="bar"]').style.width = `${Math.max(0, Math.min(100, probability * 100))}%`;
      set('bye', formatProbability(result.metrics.bye, n));
      const modes = result.seedSummary.modes;
      set('mode', modes.length === 1 ? modes[0].label : modes.map(mode => mode.seed ? `No. ${mode.seed}` : 'Miss playoffs').join(' / '));
      set('mode-probability', `${formatProbability(result.seedSummary.mode.probability, n)}${modes.length > 1 ? ' each · tied modes' : ' of simulated seasons'}`);
      const running = status.state === 'running' || status.state === 'queued';
      set('samples', `${count(n)} full conditional seasons${running ? ` · ${state.paused ? 'paused' : 'building toward'} ${count(status.target || TREE_INITIAL_SAMPLES)}` : status.reason === 'limit' ? ' · sample limit reached' : ' · saved for this path'}`);
    }
    const error = element.querySelector('[data-tree-value="error"]');
    error.hidden = !status.error; error.textContent = status.error || '';
    const button = element.querySelector('[data-tree-action="refine"]');
    const busy = ['running', 'queued'].includes(status.state);
    button.disabled = busy || (!n && !status.error) || n >= samplingPolicy(state.precisionMode).max;
    button.textContent = status.error ? 'Retry estimate' : busy ? (n ? 'Sampling…' : 'Calculating…')
      : n >= samplingPolicy(state.precisionMode).max ? 'Sample limit reached' : 'Refine estimate';
    element.classList.toggle('is-sampling', busy && !state.paused);
  }

  function paintStatus() {
    const text = container.querySelector('[data-tree-status]');
    if (text) text.textContent = state.paused ? 'Sampling paused. Resume to calculate these paths with the latest odds.'
      : state.queued ? `Calculating ${state.queued} visible path${state.queued === 1 ? '' : 's'}…`
      : 'Every path gets its own full set of conditional seasons.';
    const button = container.querySelector('[data-tree-action="pause"]');
    if (button) { button.disabled = !state.queued && !state.paused; button.textContent = state.paused ? 'Resume' : 'Pause'; }
    visibleNodes().forEach(paintNode);
  }

  function render() {
    if (state.destroyed) return;
    if (!state.model) {
      container.innerHTML = state.error ? `<p class="path-tree-error" role="alert">${escape(state.error)}</p>`
        : '<p class="path-tree-intro">Loading the season for the path explorer…</p>';
      return;
    }
    const focus = focusNode();
    const children = state.model.children(focus, { includeTie: state.includeTie });
    const next = focus.nextGame;
    const nextOpponent = next ? next.home === state.model.team ? next.away : next.home : null;
    const tieChance = next ? outcomeProbability(state.model.data, next, 'tie') : 0;
    container.innerHTML = `<header class="path-tree-heading"><div><span class="path-tree-eyebrow">One result at a time</span><h2>${escape(teamLabel())} paths</h2></div><span class="path-tree-mode">${escape(GOALS[state.metric])}</span></header>
      <p class="path-tree-intro">See how each ${escape(teamLabel())} result changes the outlook. Branch and path likelihoods use the latest available game probabilities; goal and seed chances come from a separate full simulation of each path.</p>
      <p class="path-tree-source">Pregame ratings and odds snapshot: ${sourceTime(state.model.data.asOf || state.model.data.generatedAt)}.${state.model.data.liveAsOf ? ` Game inputs refreshed: ${sourceTime(state.model.data.liveAsOf)}. Scores and confirmed results: <a href="https://www.espn.com/nfl/scoreboard" target="_blank" rel="noopener">ESPN</a>.` : ''}${state.model.data.games.some(game => ['kalshi', 'kalshi-live'].includes(game.probabilitySource)) ? ' Market probabilities: Kalshi.' : ''}${state.model.data.games.some(game => game.probabilitySource === 'espn-live') ? ' ESPN provides fallback win probabilities for games without usable Kalshi quotes.' : ''}</p>
      ${state.pathNotice ? `<p class="path-tree-notice" role="status">${escape(state.pathNotice)}</p>` : ''}
      ${state.error ? `<p class="path-tree-error" role="alert">${escape(state.error)} <button type="button" class="path-tree-button" data-tree-action="retry">Retry</button></p>` : ''}
      ${!state.active ? `<div class="path-tree-start"><p>Starts when this section comes into view. Explore only the branches you want.</p><button type="button" class="path-tree-button path-tree-primary" data-tree-action="start">Explore paths</button></div>` : `
      <div class="path-tree-toolbar"><p data-tree-status>Every path gets its own full set of conditional seasons.</p><button type="button" class="path-tree-button" data-tree-action="pause" disabled>Pause</button></div>
      ${breadcrumbs()}
      <p class="path-tree-assumptions">Path likelihood is conditional on confirmed results and your ${Object.keys(state.model.basePicks).length} main picks. Those picks are assumptions, so the starting path is 100%.</p>
      <div class="path-tree-focus">${card(focus, true)}</div>
      ${next ? `<div class="path-tree-next"><h3>Then: Week ${next.week} · ${escape(state.model.team)} ${next.home === state.model.team ? 'vs.' : 'at'} ${escape(nextOpponent)}</h3>
      <label class="path-tree-tie-toggle"><input type="checkbox" data-tree-action="ties" ${state.includeTie ? 'checked' : ''}> Include a tie branch</label>
      <p>${state.includeTie ? 'Win, loss, and tie likelihoods include the full game outcome distribution.' : `Win and loss omit the ${escape(formatPathProbability(tieChance))} tie chance.`}</p></div>
      <div class="path-tree-branches">${children.map(node => card(node, false)).join('')}</div>` : `<p class="path-tree-finished">${focus.depth ? 'This path specifies every remaining unpicked game for your team.' : 'Your team has no unpicked games remaining.'} Other unfinished games and the playoff bracket are still simulated. ${state.model.lockedTeamGames.length ? 'Games already picked in the main simulator stay fixed.' : ''}</p>`}
      <p class="path-tree-note">Each node begins with ${count(TREE_INITIAL_SAMPLES)} conditional seasons, even for a very unlikely path. Refine an individual estimate for more samples. Sampling intervals describe simulation noise under the fixed model; ratings and future injuries add uncertainty. “Most likely” compares seeds 1–7 with missing the playoffs.</p>`}`;
    if (state.active) paintStatus();
  }

  function navigate(path) {
    state.focusPath = state.model.node(path).path;
    state.error = ''; state.pathNotice = '';
    render(); requestVisible();
    container.querySelector('.path-tree-crumb.is-current')?.focus({ preventScroll: true });
  }

  function onClick(event) {
    const button = event.target.closest('[data-tree-action]');
    if (!button || !container.contains(button) || button.disabled) return;
    const action = button.dataset.treeAction;
    if (action === 'start') activate();
    else if (action === 'ancestor') navigate(state.focusPath.slice(0, Number(button.dataset.depth)));
    else if (action === 'pause') send({ type: state.paused ? 'resume' : 'pause' });
    else if (action === 'retry') {
      state.error = ''; state.generation++; ensureRunner(); configure(); render(); requestVisible();
    } else if (['explore', 'apply', 'refine'].includes(action)) {
      const node = visibleNodes().find(candidate => candidate.id === button.dataset.node);
      if (!node) return;
      if (action === 'explore') navigate(node.path);
      else if (action === 'apply') {
        const verified = state.model.node(node.path);
        onApplyPicks({ ...verified.picks });
      } else {
        const result = state.estimates.get(node.key);
        state.statuses.set(node.key, { state: 'queued', target: (result?.iterations || 0) + (state.precisionMode === 'high' ? 100000 : 50000) });
        paintNode(node);
        send({ type: 'request', nodes: [{ path: node.path, refine: Boolean(result?.iterations) }] });
        if (state.paused) send({ type: 'resume' });
      }
    }
  }

  function onChange(event) {
    if (event.target.dataset.treeAction === 'ties') {
      state.includeTie = event.target.checked;
      render(); requestVisible();
    }
  }
  container.addEventListener('click', onClick);
  container.addEventListener('change', onChange);
  if (typeof IntersectionObserver === 'function') {
    state.observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting) && state.model) activate();
    }, { rootMargin: '40px 0px', threshold: 0.1 });
    state.observer.observe(container);
  }
  render();

  return {
    update({ data, picks = {}, team = 'BUF', metric = 'playoff', precisionMode = 'auto' }) {
      if (state.destroyed) return;
      try {
        const model = createTreeModel(data, { picks, team });
        const nextMetric = Object.hasOwn(GOALS, metric) ? metric : 'playoff';
        const nextMode = samplingPolicy(precisionMode).mode;
        // Main-simulator progress/resume can re-send the same props. Preserve this
        // explorer's independently paused/refining work in that case.
        if (model.key === state.model?.key && nextMetric === state.metric && nextMode === state.precisionMode) {
          // Scores, source attribution, and refresh age can change without
          // changing the probabilities. Refresh those captions without touching
          // the worker, samples, focused path, or independent pause state.
          state.model = model;
          render();
          return;
        }
        const changed = model.key !== state.model?.key;
        const pathUpdate = reconcileTreePath(state.model, model, state.focusPath);
        state.model = model;
        state.metric = nextMetric;
        state.precisionMode = nextMode;
        state.error = '';
        state.generation++;
        state.queued = 0;
        state.focusPath = pathUpdate.path;
        state.pathNotice = pathUpdate.notice || (pathUpdate.reason === 'preserved' ? state.pathNotice : '');
        if (changed) state.statuses.clear();
        render();
        if (state.active) { ensureRunner(); configure(); requestVisible(); }
        else if (state.observer) {
          // A hidden initial container can have entered view before data arrived.
          state.observer.unobserve(container); state.observer.observe(container);
        }
      } catch (error) {
        state.error = error instanceof Error ? error.message : String(error);
        render();
      }
    },
    destroy() {
      state.destroyed = true; state.observer?.disconnect();
      state.worker?.terminate(); state.fallback?.destroy();
      container.removeEventListener('click', onClick); container.removeEventListener('change', onChange);
      state.estimates.clear(); state.statuses.clear();
    },
  };
}
