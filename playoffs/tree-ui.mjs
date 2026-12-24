import { createTreeModel, createTreeRunner, outcomeProbability, TREE_INITIAL_SAMPLES } from './tree.mjs?v=20261224-model-seed';
import { samplingPolicy } from './precision.mjs?v=20261205-scenario-audit';
import { formatPercent } from './format.mjs?v=20261205-scenario-audit';
import { futuresKey, estimateFor } from './anchors.mjs?v=20261224-model-seed';
import { firstSeedQuote } from './first-seed.mjs?v=20261224-books';
import { firstSeedDetails, quoteLabel, rangeLabel } from './market-labels.mjs?v=20261224-range';
import { createPathProbabilities, cycleRowPick, relevantPathGoal } from './path-probability.mjs?v=20261224-model-seed';
import { projectPrecomputedPaths } from './path-cache.mjs?v=20261224-model-seed';
import { clinchedOutcomes } from './clinch.mjs?v=20261224-range';
import { snapshotKey } from './leverage.mjs?v=20261224-model-seed';

const GOALS = { playoff: 'Playoffs', division: 'Division', bye: '#1 seed' };
const COLORS = { win: '#187b4c', loss: '#c83d49', gray: '#cbd1d7', ink: '#172637' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const count = value => Number(value || 0).toLocaleString();
const forecastTime = (value, full = false) => {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString([], {
    ...(full ? { month: 'short', day: 'numeric', timeZoneName: 'short' } : {}),
    hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York',
  }) : '';
};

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
  return { games, likelihood: games.reduce((p, game) => p * outcomeProbability(model.data, game, picks[game.id], picks), 1),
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

/** Full-screen branches with game controls above and conditional odds at each end. */
export function createTreeExplorer(container, { onApplyPicks = () => {} } = {}) {
  if (!container) throw new Error('A tree container is required.');
  const state = { model: null, metric: 'playoff', metricHint: null, precisionMode: 'auto', generation: 0,
    active: false, visible: typeof IntersectionObserver !== 'function', fullViewport: false,
    userPaused: false, paused: false, queued: 0, worker: null, fallback: null,
    observer: null, resizeObserver: null, destroyed: false, paintTimer: null,
    nodes: [], nodeMap: new Map(), leaves: [], estimates: new Map(), statuses: new Map(), proofs: new Map(), refining: new Set(),
    overall: new Map(), selectedProofs: {}, savedBaseline: null, modelBaseline: null, inputKey: '',
    conditional: null, layout: null, focused: null, mainScenario: null, goalContext: null, marketKey: '',
    error: '', detailsOpen: false, layoutMode: 'split', precomputed: null, precomputedMatch: false,
    forecastAsOf: null, forecastFreshness: null };
  container.classList.add('path-tree');
  const picks = () => state.model.selectionPicks || state.model.basePicks;
  const ownSelections = () => state.model.games.filter(game => picks()[game.id]);
  const contextKey = () => `${state.model.key}:${JSON.stringify(Object.entries(picks()).sort())}:${state.marketKey}`;
  const resultKey = node => `${node.key}:markets:${state.marketKey}`;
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
    state.selectedProofs = clinchedOutcomes(state.model.data, picks())[state.model.team] || {};
    if (state.focused && !state.nodeMap.has(state.focused)) state.focused = null;
    for (const node of state.leaves) if (!state.proofs.has(node.key)) {
      state.proofs.set(node.key, clinchedOutcomes(state.model.data, node.picks)[state.model.team] || {});
    }
    while (state.proofs.size > 512) state.proofs.delete(state.proofs.keys().next().value);
  }
  function leafResult(node) {
    return state.estimates.get(resultKey(node));
  }
  function goalEstimate(node) {
    return state.proofs.get(node.key)?.[state.metric] || leafResult(node)?.estimates?.[state.metric];
  }
  function ready(node) {
    const proof = state.proofs.get(node.key)?.[state.metric];
    return proof?.exact === true || (leafResult(node)?.iterations || 0) >= TREE_INITIAL_SAMPLES;
  }
  function seedPrecomputed() {
    state.precomputedMatch = false;
    state.savedBaseline = null;
    state.forecastAsOf = null;
    state.forecastFreshness = null;
    if (!state.precomputed) return;
    const results = projectPrecomputedPaths(state.model.data, state.precomputed, {
      team: state.model.team, picks: picks(), seed: state.model.seed, allowPublished: true,
    });
    if (!results) return;
    state.precomputedMatch = true;
    state.savedBaseline = results.baselineResult || null;
    state.forecastAsOf = results.asOf || results.generatedAt;
    state.forecastFreshness = results.freshness || 'current';
    for (const node of state.leaves) {
      const result = results.get(node.key), previous = leafResult(node);
      const newerPublication = previous?.precomputed && (Date.parse(result?.generatedAt) > Date.parse(previous.generatedAt)
        || previous.freshness === 'published' && result?.freshness === 'current');
      const preservesFreshness = !previous || previous.freshness === 'published' || result?.freshness !== 'published';
      if (preservesFreshness && result?.iterations >= TREE_INITIAL_SAMPLES
          && (!previous || newerPublication || result.iterations > previous.iterations)) {
        remember(resultKey(node), result);
        state.statuses.set(node.key, { state: 'complete' });
      }
    }
    // Saved branches provide an immediate fallback. The first completed main
    // scenario can still choose the goal from the games that matter under the
    // current picks, including other teams' games. Once chosen, keep it stable.
    if (GOALS[results.preferredGoal] && state.goalContext !== contextKey()) {
      state.metric = results.preferredGoal;
    }
  }
  function goalLabel(node) {
    const result = leafResult(node), estimate = goalEstimate(node);
    return Number.isFinite(estimate?.probability)
      ? formatPercent(estimate.probability, { samples: estimate.source === 'market' ? 0 : result?.iterations || 0,
        interval: estimate.interval, exact: estimate.exact === true }) : '…';
  }
  function matchingLeaf(selections = picks()) {
    if (state.model.games.some(game => ![game.home, game.away].includes(selections[game.id]))) return null;
    const id = state.model.games.map(game => selections[game.id] === state.model.team ? 'W' : 'L').join('') || 'root';
    const node = state.nodeMap.get(id);
    return node && !node.nextGame && state.model.data.games.filter(game => game.status !== 'final')
      .every(game => (selections[game.id] || null) === (node.picks[game.id] || null)) ? node : null;
  }
  function overallEstimate() {
    const proof = state.selectedProofs[state.metric];
    if (proof?.exact) return { estimate: proof, samples: 0 };
    // The main simulator can refine the shared baseline after the saved
    // paths load. Use that same estimate for both the headline and deltas.
    if (state.metric === 'bye' && !Object.keys(picks()).length) {
      const baseline = unpickedModelReference();
      if (baseline) return { estimate: baseline, samples: baseline.samples };
    }
    const complete = matchingLeaf();
    if (complete && goalEstimate(complete)) return { estimate: goalEstimate(complete), samples: leafResult(complete)?.iterations || 0,
      result: leafResult(complete) };
    const result = !Object.keys(picks()).length && state.precomputedMatch && state.savedBaseline
      ? state.savedBaseline : state.overall.get(contextKey());
    return { estimate: result?.estimates?.[state.metric], samples: result?.iterations || 0, result };
  }
  function overallLabel() {
    const { estimate, samples } = overallEstimate();
    return Number.isFinite(estimate?.probability) ? formatPercent(estimate.probability, {
      samples: estimate.source === 'market' ? 0 : samples, interval: estimate.interval, exact: estimate.exact === true,
    }) : '…';
  }
  function unpickedModelReference() {
    const baseline = state.modelBaseline, estimate = baseline?.estimates?.[state.metric];
    const current = estimate?.source === 'model' && Number.isFinite(estimate.probability)
      ? { ...estimate, samples: baseline.iterations } : null;
    if (state.metric === 'bye' && current) return current;
    const saved = state.savedBaseline?.estimates?.[state.metric];
    if (state.precomputedMatch && state.savedBaseline?.iterations >= TREE_INITIAL_SAMPLES
        && Number.isFinite(saved?.rawProbability)) {
      return { probability: saved.rawProbability, samples: state.savedBaseline.iterations };
    }
    return current;
  }
  function overallProvenance() {
    const { estimate, result } = overallEstimate();
    if (!Number.isFinite(estimate?.probability)) return { compact: '', description: '' };
    if (estimate.exact === true) return estimate.probability === 1
      ? { compact: 'Clinched', description: 'Mathematically clinched.' }
      : { compact: 'Eliminated', description: 'Mathematically eliminated.' };
    if (result?.freshness === 'published') return {
      compact: `Saved forecast · ${forecastTime(result.asOf || result.generatedAt)}`,
      description: `Latest published forecast as of ${forecastTime(result.asOf || result.generatedAt, true)}. Newer live game prices are shown in the game pies and path chances.`,
    };
    const selected = Object.keys(picks()).length > 0;
    if (state.metric === 'bye' && !selected) {
      const market = firstSeedQuote(state.model.data, state.model.team);
      const comparison = market ? `${quoteLabel(market)} ${formatPercent(market.probability)}` : '';
      const range = rangeLabel(market);
      return { compact: `Model estimate${comparison ? ` · ${comparison}` : ''}`,
        description: `Model estimate with no games picked.${comparison ? ` ${comparison} for comparison.` : ''}${range ? ` Market range ${range}.` : ''}` };
    }
    const source = estimate.source === 'market' ? quoteLabel(estimate.anchor) : selected ? 'Scenario model'
      : estimate.source === 'market-calibrated' ? 'Market-informed model' : 'Model estimate';
    const baseline = unpickedModelReference();
    const reference = baseline ? formatPercent(baseline.probability,
      { samples: baseline.samples, interval: baseline.interval }) : null;
    return { compact: `${source}${reference ? ` · Unpicked model ${reference}` : ''}`,
      description: `${source}${selected ? ', conditioned on your selected games' : ', with no games picked'}.${reference
        ? ` Unpicked model ${reference}, with all picks cleared. Market quotes and model estimates may differ.` : ''}` };
  }
  function paintOverall() {
    const label = container.querySelector('[data-overall-label]'), value = container.querySelector('[data-overall-value]');
    if (label) label.textContent = `Overall ${GOALS[state.metric]}`;
    if (value && value.textContent !== overallLabel()) value.textContent = overallLabel();
    const provenance = overallProvenance(), source = container.querySelector('[data-overall-source]');
    if (source) { source.textContent = provenance.compact; source.setAttribute('title', provenance.description); }
    const summary = container.querySelector('.path-overall');
    if (summary) summary.setAttribute('aria-label', `${GOALS[state.metric]} ${overallLabel()} given your picks. ${provenance.description}`.trim());
  }
  function combinationLabel(node) {
    const proof = goalEstimate(node);
    const certainty = proof?.exact ? proof.probability === 1 ? ' Mathematically clinched.' : ' Mathematically eliminated.' : '';
    const result = leafResult(node);
    const saved = !proof?.exact && result?.freshness === 'published'
      ? ` Saved forecast from ${forecastTime(result.asOf || result.generatedAt, true)}.` : '';
    return `${node.id === 'root' ? 'Final results' : node.id.split('').join(' ')}. ${chance(node)} chance given your picks. ${GOALS[state.metric]} ${goalLabel(node)} if this combination occurs.${certainty}${saved}${compatible(node) ? '' : ' This combination conflicts with your picks; its goal estimate describes the alternative results.'}`;
  }
  function branchIsFocused(id) { return state.focused && (id === 'root' || state.focused.startsWith(id)); }

  function branchGeometry(width, availableHeight) {
    const depth = Math.max(0, ...state.nodes.map(node => node.depth));
    const split = state.layoutMode === 'split' && depth > 0;
    const rows = 2 ** Math.max(0, depth - (split ? 1 : 0));
    const heading = 28, bottom = 6;
    const compact = 2 ** depth <= 64;
    const minPitch = split ? compact ? 12 : 16 : compact ? 8 : 10;
    const height = Math.max(availableHeight, heading + rows * minPitch + bottom);
    const pitch = (height - heading - bottom) / rows;
    const labels = split ? Math.min(78, Math.max(64, width * .2)) : Math.min(94, Math.max(78, width * .23));
    const nodes = state.nodes.map(node => {
      const rank = node.id === 'root' ? 0 : [...node.id].reduce((value, outcome) => value * 2 + Number(outcome === 'L'), 0);
      const terminal = !node.nextGame;
      let x, y, side = 'right';
      if (split) {
        if (!node.depth) { x = width / 2; y = heading + rows * pitch / 2; }
        else {
          side = node.id[0] === 'W' ? 'left' : 'right';
          const localDepth = node.depth - 1;
          const localRank = rank - (side === 'right' ? 2 ** localDepth : 0);
          const start = width / 2 + (side === 'left' ? -16 : 16);
          const end = side === 'left' ? labels + 12 : width - labels - 12;
          x = start + (end - start) * localDepth / Math.max(1, depth - 1);
          y = heading + (localRank + .5) * rows / 2 ** localDepth * pitch;
        }
      } else {
        x = 12 + node.depth / Math.max(1, depth) * (width - labels - 24);
        y = heading + (rank + .5) * rows / 2 ** node.depth * pitch;
      }
      return { node, id: node.id, depth: node.depth, rank, terminal, side, x, y };
    });
    const byId = new Map(nodes.map(node => [node.id, node]));
    const edges = nodes.filter(node => node.depth).map(node => ({
      parentId: node.depth === 1 ? 'root' : node.id.slice(0, -1), childId: node.id, outcome: node.id.at(-1),
    }));
    const numberSize = split ? pitch >= 16 ? 12 : 11
      : pitch >= 18 ? 13 : pitch >= 16 ? 12 : pitch >= 11 ? 11 : 10;
    return { width, height, depth, split, rows, pitch, numberSize, heading, labels, nodes, byId, edges,
      endpoints: nodes.filter(node => node.terminal) };
  }
  function treeSvg(layout) {
    let svg = `<svg viewBox="0 0 ${layout.width} ${layout.height}" width="${layout.width}" height="${layout.height}" class="path-overview-svg" role="img" aria-label="${layout.split ? 'A connected two-sided outcome tree. First-game wins flow left and losses flow right.' : 'An outcome tree flowing from left to right.'} Tap a game above to choose its outcome. Gray branches conflict with your picks.">`;
    for (const edge of layout.edges) {
      const node = state.nodeMap.get(edge.childId), active = compatible(node), focused = branchIsFocused(node.id);
      const parent = layout.byId.get(edge.parentId), child = layout.byId.get(edge.childId);
      const middle = (parent.x + child.x) / 2;
      svg += `<path data-tree-edge="${node.id}" data-compatible="${active}" d="M${parent.x} ${parent.y} C${middle} ${parent.y} ${middle} ${child.y} ${child.x} ${child.y}" fill="none" stroke="${active ? edge.outcome === 'W' ? COLORS.win : COLORS.loss : COLORS.gray}" stroke-width="${focused ? 2 : active ? 1.15 : .75}" opacity="${active ? state.focused && !focused ? .25 : .72 : .32}"/>`;
    }
    for (const endpoint of layout.endpoints) {
      const x = endpoint.side === 'left' ? layout.labels + 5 : layout.width - layout.labels - 5;
      svg += `<path d="M${endpoint.x} ${endpoint.y}H${x}" fill="none" stroke="${branchIsFocused(endpoint.id) ? COLORS.ink : '#dbe3e9'}" stroke-width=".7"/>`;
    }
    for (const descriptor of layout.nodes) {
      const active = compatible(descriptor.node), focused = branchIsFocused(descriptor.id);
      svg += `<circle data-tree-point="${descriptor.id}" data-compatible="${active}" cx="${descriptor.x}" cy="${descriptor.y}" r="${descriptor.id === 'root' ? 6 : descriptor.terminal ? 1 : focused ? 2 : 1.35}" fill="${active ? COLORS.ink : COLORS.gray}" opacity="${active ? state.focused && !focused ? .3 : 1 : .4}"/>`;
    }
    const root = layout.byId.get('root');
    if (root) svg += `<circle cx="${root.x}" cy="${root.y}" r="2.2" fill="#fff"/><text x="${root.x}" y="${root.y + 20}" text-anchor="middle" font-family="Inter,Arial,sans-serif" font-size="10" font-weight="750" fill="${COLORS.ink}">${escape(state.model.team)}</text>`;
    return svg + '</svg>';
  }
  function gamePie(game) {
    const pick = picks()[game.id], win = state.conditional.forOutcome(game, state.model.team);
    const loss = state.conditional.forOutcome(game, game.home === state.model.team ? game.away : game.home);
    const content = pick === state.model.team ? sector(0, 1, COLORS.win)
      : pick && pick !== 'tie' ? sector(0, 1, COLORS.loss)
      : pick === 'tie' ? '' : sector(0, win, COLORS.win) + sector(win, loss, COLORS.loss);
    return `<svg data-game-pie data-pick="${pick ? pick === 'tie' ? 'tie' : pick === state.model.team ? 'win' : 'loss' : 'open'}" viewBox="0 0 34 34" aria-hidden="true"><circle cx="17" cy="17" r="15" fill="${COLORS.gray}"/>${content}<circle cx="17" cy="17" r="15.5" fill="none" stroke="#fff" stroke-width="1"/></svg>`;
  }
  function gameRow(game) {
    const pick = picks()[game.id], selection = !pick ? 'Open' : pick === 'tie' ? 'Tie' : pick === state.model.team ? 'Win' : 'Loss';
    const next = selection === 'Open' ? 'win' : selection === 'Win' ? 'loss' : 'open';
    const opponent = game.home === state.model.team ? game.away : game.home;
    return `<button type="button" data-tree-row data-tree-action="cycle-row" data-game="${escape(game.id)}" data-selection="${selection.toLowerCase()}" class="path-game-row is-${selection.toLowerCase()}" aria-label="Week ${game.week}, ${state.model.team} ${game.home === state.model.team ? 'versus' : 'at'} ${opponent}: ${selection}. Tap to choose ${next}." title="Tap to cycle open, win, loss"><span class="path-game-label"><b>W${game.week}</b><span>${game.home === state.model.team ? 'vs' : '@'} ${escape(opponent)}</span></span><span class="path-game-control">${gamePie(game)}<span>${selection}</span></span></button>`;
  }
  function endpointButton(descriptor, layout) {
    const node = descriptor.node, active = compatible(node), selected = node.id === state.focused;
    const left = descriptor.side === 'left' ? 4 : layout.width - layout.labels - 4;
    return `<button type="button" data-combination="${node.id}" data-tree-action="combination" data-node="${node.id}" data-compatible="${active}" class="path-endpoint${descriptor.rank % 2 === 0 ? ' is-alternate' : ''}${active ? '' : ' is-incompatible'}${selected ? ' is-focused' : ''}" style="left:${left}px;top:${descriptor.y - layout.pitch / 2}px;width:${layout.labels}px;height:${layout.pitch}px" aria-pressed="${selected}" aria-label="${escape(combinationLabel(node))}" title="${escape(node.id === 'root' ? 'Final results' : node.id.split('').join(' · '))}"><strong data-combination-chance>${chance(node)}</strong><strong data-combination-goal>${goalLabel(node)}</strong><span data-combination-goal-label hidden>${GOALS[state.metric]}</span></button>`;
  }
  function resultHead(layout, side) {
    const left = side === 'left' ? 4 : layout.width - layout.labels - 4;
    return `<div class="path-result-head" style="left:${left}px;top:0;width:${layout.labels}px;height:${layout.heading}px"><span>Path</span><span data-path-goal>${GOALS[state.metric]}</span></div>`;
  }
  function resize() {
    if (state.destroyed || !state.model) return;
    const plot = container.querySelector('[data-tree-overview]');
    if (!plot || !(plot.clientWidth || container.clientWidth)) return;
    const width = plot.clientWidth || container.clientWidth;
    const height = plot.clientHeight || Math.max(320, (container.clientHeight || 720) - 126);
    const layout = state.layout = branchGeometry(width, height);
    let heads = resultHead(layout, 'right');
    if (layout.split) {
      heads = resultHead(layout, 'left') + heads;
      const game = state.model.games[0];
      heads += `<span class="path-wing-label is-win" style="left:${layout.labels + 10}px;top:0;width:${layout.width / 2 - layout.labels - 16}px;height:${layout.heading}px;text-align:right">W${game.week} WIN</span><span class="path-wing-label is-loss" style="left:${layout.width / 2 + 6}px;top:0;width:${layout.width / 2 - layout.labels - 16}px;height:${layout.heading}px;text-align:left">W${game.week} LOSS</span>`;
    }
    plot.innerHTML = `<div class="path-branch-canvas" data-layout="${state.layoutMode}" style="height:${layout.height}px;--path-number-size:${layout.numberSize}px">${treeSvg(layout)}${heads}${layout.endpoints.map(node => endpointButton(node, layout)).join('')}</div>`;
  }
  function focusSummary() {
    const node = state.nodeMap.get(state.focused), result = node && leafResult(node);
    return node ? `${node.id === 'root' ? 'Final' : node.id.split('').join(' · ')}${result?.iterations ? ` · ${count(result.iterations)} seasons` : ''}` : state.model.games.length > 8 ? 'First 8 games shown · complete outcomes pending' : 'Tap a game to pick · an endpoint to trace';
  }
  function details() {
    const market = firstSeedQuote(state.model.data, state.model.team);
    const sources = firstSeedDetails(market, escape);
    return `<div class="path-details" ${state.detailsOpen ? '' : 'hidden'}><div class="path-drawer-heading"><strong>How to read this tree</strong><button type="button" class="path-tree-button" data-tree-action="details">Close</button></div>${sources ? `<p>${sources}</p>` : ''}<p>Tap a game pie above the tree to cycle Open → Win → Loss → Open. Green is a win; red is a loss. A picked game becomes a solid circle. In Two sides, first-game wins flow left and losses flow right from the shared root.</p><p>Path is the chance of that complete combination given your picks. Picked games are assumed; only open games contribute to its remaining likelihood. Gray combinations conflict with your picks. Their goal estimates describe those alternative results.</p><p>The second percentage is the team’s chance at the displayed goal if that complete combination occurs. The goal is chosen from playoffs, division, and #1 seed using the biggest available game swings.</p><p>Overall #1 seed shows the share of simulated seasons in which the team earns the bye. Unpicked model shows the same forecast with all picks cleared. We fit both seed races together using available Kalshi and Polymarket prices. The model can differ from those prices, especially when bid–ask spreads are wide or game odds constrain the fit. Switching teams keeps the same game odds. Week 18 estimates account for teams that clinch the bye early and may rest starters. For playoffs and division, Overall shows a matching market price before picks when available.</p><p>Saved path forecasts load immediately. Game pies and path chances follow the latest odds. If other game prices move, the goal estimates keep the latest published forecast, with its time shown below, until a newer forecast arrives. Changed results, ratings, or other-team picks require a matching calculation. Refine selected updates just the chosen combination and keeps its saved value visible until the new result is ready. Mathematically clinched outcomes show 100%.</p><p>Ties remain possible in open games and are omitted from this win/loss tree. Ties selected on the Scenario page stay fixed; tap that game to reopen it.</p><p data-tree-focus>${escape(focusSummary())}</p><p data-tree-status></p><div class="path-details-actions"><button type="button" class="path-tree-button" data-tree-action="refine" ${state.focused ? '' : 'disabled'}>Refine selected</button><button type="button" class="path-tree-button" data-tree-action="pause">${state.paused ? 'Resume' : 'Pause'}</button></div></div>`;
  }
  function render({ resetScroll = false } = {}) {
    if (!state.model) { container.innerHTML = `<h2>Outcome paths</h2><p>${escape(state.error || 'Loading the schedule…')}</p>`; return; }
    const scroll = resetScroll ? 0 : container.querySelector('[data-combination-scroll]')?.scrollTop || 0;
    container.innerHTML = `<div class="path-tree-tools"><div class="path-layout-switch" role="group" aria-label="Tree layout"><button type="button" class="path-tree-button" data-tree-action="layout" data-layout="split" aria-pressed="${state.layoutMode === 'split'}">Two sides</button><button type="button" class="path-tree-button" data-tree-action="layout" data-layout="sideways" aria-pressed="${state.layoutMode === 'sideways'}">Left → right</button></div><button type="button" class="path-tree-button" data-tree-action="clear-picks" ${ownSelections().length ? '' : 'disabled'}>Reset</button><button type="button" class="path-tree-button" data-tree-action="details" aria-label="How to read the outcome tree" aria-expanded="${state.detailsOpen}">?</button></div><div class="path-game-strip" style="--path-game-count:${Math.min(6, Math.max(1, state.model.games.length))}" aria-label="Tap a game to cycle open, win, loss">${state.model.games.map(gameRow).join('') || '<span class="path-no-games">Regular season complete</span>'}</div><div class="path-overview" data-tree-overview data-combination-scroll></div><div class="path-tree-footer"><span class="path-overall" aria-label="${GOALS[state.metric]} ${overallLabel()} given your picks"><span class="path-overall-main"><span class="path-overall-label" data-overall-label>Overall ${GOALS[state.metric]}</span><strong class="path-overall-value" data-overall-value>${overallLabel()}</strong></span><span class="path-overall-source" data-overall-source></span></span><span data-tree-status role="status" aria-live="polite"></span></div>${details()}${state.error ? `<p class="path-tree-error" role="alert">${escape(state.error)} <button type="button" class="path-tree-button" data-tree-action="retry">Retry</button></p>` : ''}`;
    resize(); paintOverall();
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
      const goal = element.querySelector('[data-combination-goal]'), next = goalLabel(node);
      if (goal && goal.textContent !== next) goal.textContent = next;
      const label = element.querySelector('[data-combination-goal-label]'); if (label) label.textContent = GOALS[state.metric];
      element.setAttribute('aria-label', combinationLabel(node));
    });
    container.querySelectorAll('[data-path-goal]').forEach(element => { element.textContent = GOALS[state.metric]; });
    container.querySelectorAll('[data-tree-focus]').forEach(element => { element.textContent = focusSummary(); });
    paintOverall();
  }
  function paintStatus() {
    const complete = state.leaves.filter(ready).length;
    const saved = state.precomputedMatch && state.leaves.every(node => goalEstimate(node)?.exact || leafResult(node)?.precomputed);
    const published = state.leaves.some(node => !goalEstimate(node)?.exact && leafResult(node)?.freshness === 'published');
    const overallPending = !Number.isFinite(overallEstimate().estimate?.probability);
    const savedLabel = state.forecastFreshness === 'published' && state.forecastAsOf
      ? `Saved · ${forecastTime(state.forecastAsOf)}` : 'Saved forecasts';
    const text = state.refining.size ? 'Updating odds…' : complete === state.leaves.length && overallPending ? 'Updating overall…'
      : complete === state.leaves.length ? saved || published ? savedLabel : 'Ready'
      : state.paused ? 'Paused' : 'Updating odds…';
    container.querySelectorAll('[data-tree-status]').forEach(element => {
      element.textContent = text;
      element.setAttribute('title', published
        ? `Branch forecasts use the published snapshot from ${forecastTime(state.forecastAsOf, true)} and refresh with the next published forecast. Game pies and path chances use the latest available odds.` : '');
    });
    const node = state.nodeMap.get(state.focused), status = node && state.statuses.get(node.key);
    const refine = container.querySelector('[data-tree-action="refine"]');
    if (refine) refine.disabled = !node || Boolean(node.nextGame) || goalEstimate(node)?.exact === true || ['queued', 'running'].includes(status?.state);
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
    const pending = ordered.filter(node => !ready(node) || state.refining.has(resultKey(node)));
    if (pending.length && !state.worker && !state.fallback) { ensureRunner(); configure(); }
    send({ type: 'visible', nodeIds: pending.map(node => node.id) });
    send({ type: 'prioritize', nodeIds: pending.map(node => node.id) });
    pending.forEach(node => { if (!state.statuses.has(node.key)) state.statuses.set(node.key, { state: 'queued' }); });
    if (pending.length) send({ type: 'request', nodes: pending.map(node => ({ path: node.path })) });
    paintStatus();
  }
  function receive(message) {
    if (state.destroyed || message.generation !== state.generation || !state.model) return;
    if (message.type === 'node') {
      const key = `${state.model.key}:${message.nodeId}`;
      if (message.result?.nodeKey !== key) return;
      const storedKey = resultKey({ key });
      // A partial run is working state, not a new forecast to flash on screen.
      // Keep the completed value until an explicit refinement finishes.
      if (message.state === 'complete' && message.result.iterations >= TREE_INITIAL_SAMPLES
          && (!state.estimates.has(storedKey) || state.refining.has(storedKey))) {
        remember(storedKey, message.result);
        state.refining.delete(storedKey);
      }
      state.statuses.set(key, { state: message.state, error: null }); queuePaint();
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
      state.worker = new Worker(new URL('./tree-worker.mjs?v=20261224-model-seed', import.meta.url), { type: 'module', name: 'playoff-combinations' });
      state.worker.onmessage = event => receive(event.data);
      state.worker.onerror = event => { event.preventDefault(); if (!state.destroyed) { fallback(); state.generation++; configure(); requestLeaves(); } };
    } catch { fallback(); }
  }
  function activate() {
    if (state.destroyed || !state.model || state.active) return;
    state.active = true; requestLeaves();
  }
  function onClick(event) {
    const button = event.target.closest('[data-tree-action]');
    if (!button || !container.contains(button) || button.disabled || !state.model) return;
    const action = button.dataset.treeAction;
    if (action === 'layout') {
      const mode = button.dataset.layout;
      if (!['split', 'sideways'].includes(mode) || mode === state.layoutMode) return;
      state.layoutMode = mode; render({ resetScroll: true });
      container.querySelector(`[data-tree-action="layout"][data-layout="${mode}"]`)?.focus({ preventScroll: true });
    } else if (action === 'cycle-row') {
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
      if (!state.worker && !state.fallback) { ensureRunner(); configure(); }
      state.refining.add(resultKey(node));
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
    updatePrecomputed(payload) {
      state.precomputed = payload;
      if (!state.model || state.destroyed) return;
      seedPrecomputed(); paintCombinations(); requestLeaves(); paintStatus();
    },
    update({ data, picks: selections = {}, team = 'BUF', metric = 'playoff', precisionMode = 'auto', precomputed }) {
      if (state.destroyed) return;
      try {
        const model = createTreeModel(data, { picks: selections, team, overview: true });
        const previous = state.model, changed = model.key !== previous?.key;
        const nextMarketKey = futuresKey(data), changedFutures = nextMarketKey !== state.marketKey;
        const selectionChanged = JSON.stringify(model.selectionPicks) !== JSON.stringify(previous?.selectionPicks);
        const changedMetadata = data.futures !== previous?.data?.futures;
        const nextMode = samplingPolicy(precisionMode).mode, changedMode = nextMode !== state.precisionMode;
        if (precomputed !== undefined) state.precomputed = precomputed;
        // Five games fit in one 32-row tree. Preserve manual layout choices
        // through picks and quote refreshes until the team or game count changes.
        if (!previous || previous.team !== team || previous.games.length !== model.games.length)
          state.layoutMode = model.games.length <= 5 ? 'sideways' : 'split';
        const inputKey = snapshotKey(data);
        if (state.inputKey !== inputKey || previous?.team !== team) state.modelBaseline = null;
        state.model = model; state.inputKey = inputKey; state.marketKey = nextMarketKey; state.metricHint = metric; state.precisionMode = nextMode; state.error = '';
        if (previous?.team !== team || changed) { state.focused = null; state.goalContext = null; }
        const newContext = changed || changedFutures || changedMode;
        if (newContext) { state.generation++; state.queued = 0; state.statuses.clear(); state.refining.clear(); }
        buildOverview(); seedPrecomputed();
        if (changed || selectionChanged || newContext || !previous || (changedMetadata && state.detailsOpen)) render({ resetScroll: selectionChanged });
        else paintCombinations();
        if (newContext) {
          if (state.active) { if (state.worker || state.fallback) configure(); requestLeaves(); }
        } else if (state.active) {
          if (changedMetadata) send({ type: 'futures', futures: data.futures });
          requestLeaves();
        }
        if (!state.active && state.visible) activate();
        else if (!state.active && state.observer) { state.observer.unobserve(container); state.observer.observe(container); }
      } catch (error) { state.error = error instanceof Error ? error.message : String(error); render(); }
    },
    updateScenario({ row, result: projected, iterations = 0, picks: selections = {}, running = false, modelBaseline }) {
      if (!state.model || row?.id !== state.model.team || state.destroyed) return;
      if (modelBaseline?.modelKey === state.inputKey
          && modelBaseline.team === state.model.team && modelBaseline.iterations >= TREE_INITIAL_SAMPLES) {
        state.modelBaseline = modelBaseline;
      }
      const estimates = row.estimates || Object.fromEntries(Object.keys(GOALS).map(goal => [goal, estimateFor(row, goal, iterations)]));
      state.mainScenario = { picks: { ...selections }, modelKey: state.model.key, marketKey: state.marketKey,
        running, result: { iterations, estimates, metrics: row } };
      const sameSelections = state.model.data.games.filter(game => game.status !== 'final')
        .every(game => (selections[game.id] || null) === (picks()[game.id] || null));
      if (sameSelections) {
        const key = contextKey(), previous = state.overall.get(key), published = { ...(previous?.estimates || {}) };
        for (const [goal, estimate] of Object.entries(estimates)) {
          // Keep the initial estimate steady during sampling, then use the
          // same completed No. 1 forecast as the main scenario.
          if (published[goal] && !(goal === 'bye' && !running)) continue;
          if (GOALS[goal] && Number.isFinite(estimate?.probability)
              && (estimate.exact === true || estimate.source === 'market' || iterations >= TREE_INITIAL_SAMPLES)) published[goal] = estimate;
        }
        if (Object.keys(published).length) {
          state.overall.set(key, { iterations: Math.max(previous?.iterations || 0, iterations), estimates: published });
          while (state.overall.size > 32) state.overall.delete(state.overall.keys().next().value);
        }
      }
      if (iterations >= TREE_INITIAL_SAMPLES) {
        const complete = matchingLeaf(selections);
        const saved = complete && leafResult(complete);
        const refinedSeed = sameSelections && state.metric === 'bye' && !running && saved
          && iterations > saved.iterations && !state.refining.has(resultKey(complete));
        if (complete && (!saved || saved.freshness === 'published' || refinedSeed)) {
          remember(resultKey(complete), { ...state.mainScenario.result, nodeId: complete.id, nodeKey: complete.key });
          state.statuses.set(complete.key, { state: 'complete' });
        }
      }
      const key = contextKey();
      if (sameSelections && state.goalContext !== key && iterations >= TREE_INITIAL_SAMPLES) {
        // Shared baseline rows can arrive before impacts for the new team.
        // Keep its saved goal (or use its outlook) until those impacts arrive.
        const sharedBaseline = projected && !projected.impacts?.length && !Object.keys(selections).length;
        const goal = sharedBaseline && state.precomputedMatch ? state.metric
          : relevantPathGoal(projected, { teamId: state.model.team, row, picks: selections,
            automaticGoal: sharedBaseline ? null : state.metricHint });
        if (!sharedBaseline) state.goalContext = key;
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
      container.removeEventListener('click', onClick); state.estimates.clear(); state.statuses.clear(); state.proofs.clear(); state.refining.clear(); state.overall.clear();
    },
  };
}
