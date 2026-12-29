import { simulateBracket } from './bracket-simulation.mjs?v=20261229-bracket';
import { renderOddsBracket } from './bracket-odds.mjs?v=20261229-bracket';
import { buildBracket } from './bracket.mjs?v=20261229-bracket';
import { sampleSeedFields, seedFieldCount, summarizeSeedFields } from './seed-fields.mjs?v=20261229-bracket';
import { decodeBracket, encodeBracket } from './bracket-state.mjs?v=20261229-bracket';
import { renderBoard, renderSeeds, renderChances, ROUNDS } from './bracket-board.mjs?v=20261229-bracket';
import { fetchPostseason } from './postseason.mjs?v=20261229-bracket';
import { snapshotKey } from './simulation-inputs.mjs?v=20261224-range';
import { withoutTitleCalibration } from './title.mjs?v=20261224-range';
import { clinchedOutcomes } from './clinch.mjs?v=20261229-bracket';

const storageKey = season => `playoff-bracket:${season}`;
const empty = () => ({ locks: {}, picks: {}, fields: null });
const sameField = (first, second) => ['AFC','NFC'].every(conf => first[conf].join() === second[conf].join());

export function createBracketPicker(dialog, { getUrl, onSave }) {
  const body = dialog.querySelector('#bracket-body'), message = dialog.querySelector('.bp-message');
  const share = dialog.querySelector('#bracket-share'), copy = dialog.querySelector('.bp-copy');
  const state = { ...empty(), expanded: new Set(), tab: 'bracket', round: 'WC', post: null, delayed: false };
  let worker, generation = 0, key = '', active = false, poll, hideMessage, pendingLink = null, firstLoad = false;

  function notify(text) {
    clearTimeout(hideMessage);
    message.textContent = text;
    message.hidden = false;
    hideMessage = setTimeout(() => { message.hidden = true; }, 3800);
  }
  function persist() {
    const code = encodeBracket(state);
    try { localStorage.setItem(storageKey(state.data.season), code); } catch { /* Links also store the field. */ }
    pendingLink = code;
    copy.hidden = true;
    onSave(code);
  }
  function markTab() {
    for (const tab of dialog.querySelectorAll('[data-bp-tab]')) tab.setAttribute('aria-pressed', String(state.tab === tab.dataset.bpTab));
  }
  function paint(top = false) {
    markTab();
    if (!active || !state.bracket) return;
    const previous = dialog.ownerDocument.activeElement;
    const marker = previous && body.contains(previous) && previous.matches('button,select')
      ? ['gameKey','winner','seat','club','bp','bpRound','id','mixGame','mixWinner','mixSelect','showPool'].filter(k => previous.dataset[k] != null)
        .map(k => `[data-${k.replace(/[A-Z]/g, c => '-' + c.toLowerCase())}="${CSS.escape(previous.dataset[k])}"]`).join('') : '';
    const scroll = body.scrollTop;
    const content = { bracket: state.distributed ? renderOddsBracket : renderBoard, seeds: renderSeeds, chances: renderChances }[state.tab](state);
    const selected = Object.keys(state.regularPicks).length;
    const stamp = state.post?.fetchedAt || state.data.generatedAt;
    const time = new Date(stamp).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
      timeZone: 'America/New_York', timeZoneName: 'short' });
    body.innerHTML = `<div class="bp-page">${state.delayed ? '<p class="bp-warning">Playoff scores are unavailable. Showing the last available results and estimates. We’ll retry automatically.</p>' : ''}
      ${content}
      <div class="bp-foot"><span>${state.post?.fetchedAt ? 'ESPN playoffs' : 'Season snapshot'} · ${time}</span>
        <span>${selected ? selected + ' regular-season pick' + (selected === 1 ? '' : 's') + ' included · ' : ''}Playoff picks stay in this bracket.</span></div></div>`;
    share.disabled = false;
    body.scrollTop = top ? 0 : scroll;
    if (top && marker) body.focus({ preventScroll:true });
    else if (marker) (body.querySelector(marker) || body).focus({ preventScroll:true });
  }
  function loading() {
    markTab();
    share.disabled = true;
    body.innerHTML = '<div class="bp-wait" role="status"><span class="spinner" aria-hidden="true"></span>Building your playoff field…</div>';
  }
  function failure() {
    share.disabled = true;
    body.innerHTML = '<div class="bp-wait" role="alert">Couldn’t calculate the playoff field. <button class="bp-action" data-bp="retry">Try again</button></div>';
  }
  function resolve(picks = state.picks) {
    state.bracket = buildBracket(state.data, state.fields, picks, state.post?.games);
    state.picks = state.bracket.picks;
  }
  // Until the field is known, a pick belongs to a playoff slot. Resolve
  // every open slot within each draw so seeds and opponents remain joint.
  function simulate(locks, picks) {
    return simulateBracket(state.data, state.sample, { locks, picks, games: state.post?.games });
  }
  function applyOdds(locks, bracket) {
    state.distributed = true;
    state.fields = null;
    state.locks = locks;
    state.bracket = bracket;
    state.picks = bracket.picks;
    state.summary = { odds: bracket.odds, matches: bracket.matches, samples: bracket.samples, exact:false };
  }
  function restoreOdds(locks, picks) {
    let result = simulate(locks, picks);
    if (!result) {
      // New standings can invalidate an earlier selection. Retain compatible
      // choices and make any removals visible.
      const kept = {};
      result = simulate(locks, kept);
      for (const [slot, pick] of Object.entries(picks)) {
        const candidate = simulate(locks, { ...kept, [slot]: pick });
        if (candidate) { kept[slot] = pick; result = candidate; }
      }
      notify('Some picks no longer fit the remaining playoff scenarios and were cleared.');
    }
    applyOdds(locks, result);
  }
  function selectWinner(slot, winner) {
    const picks = { ...state.picks };
    if (!winner || picks[slot] === winner) delete picks[slot];
    else picks[slot] = winner;
    const result = simulate(state.locks, picks);
    if (!result) {
      notify('No matching seasons. Clear a conflicting winner or seed lock first.');
    } else {
      applyOdds(state.locks, result);
      persist();
    }
    paint();
  }
  function showField(preferred, { opening = false } = {}) {
    let locks = state.sample.exact ? {} : preferred.locks;
    let summary = summarizeSeedFields(state.sample, locks);
    if (!summary) {
      // Results can make older locks conflict. Keep each compatible lock
      // in the original selection order, then revalidate matchup picks.
      locks = {};
      for (const [id, seed] of Object.entries(preferred.locks)) {
        const candidate = { ...locks, [id]: seed };
        if (summarizeSeedFields(state.sample, candidate)) locks = candidate;
      }
      summary = summarizeSeedFields(state.sample, locks);
      notify('Removed seed locks that no longer fit your regular-season picks.');
    }
    const preserve = preferred.fields && seedFieldCount(state.sample, preferred.fields, locks);
    if (!state.sample.exact && !preserve) {
      if (preferred.fields) notify('Your previous field no longer fits. Showing all matching seasons.');
      restoreOdds(locks, preferred.fields ? {} : preferred.picks);
      if (opening) state.round = preferred.round || 'WC';
      persist(); paint(opening); return;
    }
    state.distributed = false;
    state.locks = locks;
    state.summary = summary;
    state.fields = preserve ? preferred.fields : summary.fields;
    resolve(preferred.distributed ? {} : preferred.picks);
    if (preferred.distributed) {
      // Convert slot selections into actual matchups once the seeds settle.
      for (const round of ROUNDS) {
        const picks = { ...state.picks };
        for (const game of state.bracket.games) {
          const choice = preferred.picks[game.slot];
          if (game.round === round && game.id && choice && !game.locked)
            picks[game.id] = ['home', 'away'].includes(choice) ? game[choice] : choice;
        }
        resolve(picks);
      }
    }
    if (preferred.fields && !preserve) notify('Updated the field to fit the current season. Picks for unchanged matchups still count.');
    if (opening) state.round = state.bracket.games.find(g => !g.winner && g.id)?.round || 'SB';
    persist();
    paint(opening);
  }
  function restore(data) {
    let code = pendingLink;
    if (!code) try { code = localStorage.getItem(storageKey(data.season)); } catch { /* Optional. */ }
    return decodeBracket(code, data) || empty();
  }

  async function refreshPlayoffs(token, opening) {
    if (!active || token !== generation) return;
    try {
      const post = await fetchPostseason(state.data, { previous: state.post });
      if (!active || token !== generation) return;
      state.post = post;
      state.delayed = false;
    } catch {
      if (!active || token !== generation) return;
      state.delayed = true;
    }
    try {
      state.sample = sampleSeedFields(state.data, { fields: state.post?.seeds });
      showField(restore(state.data), { opening });
    } catch { failure(); }
    const live = state.post?.games?.some(g => g.status === 'in_progress');
    poll = setTimeout(() => refreshPlayoffs(token, false), live || state.delayed ? 30000 : 300000);
  }
  function start(opening) {
    const token = ++generation;
    clearTimeout(poll);
    worker?.terminate();
    state.bracket = null;
    loading();
    if (state.data.games.every(g => g.status === 'final')) {
      refreshPlayoffs(token, opening);
      return;
    }
    state.post = null;
    state.delayed = false;
    const request = { type: 'sample', data: state.data, picks: state.regularPicks, seed: 20261205, requestId: token };
    const finish = sample => {
      if (!active || generation !== token) return;
      state.sample = sample;
      showField(restore(state.data), { opening });
    };
    const fallback = () => {
      if (!active || generation !== token) return;
      worker?.terminate();
      try { finish(sampleSeedFields(request.data, request)); } catch { failure(); }
    };
    try {
      worker = new Worker(new URL('./seed-worker.mjs?v=20261229-bracket', import.meta.url), { type:'module' });
      worker.onmessage = ({ data }) => {
        if (!active || data.requestId !== generation) return;
        worker.terminate();
        if (data.type === 'sampled') finish(data.sample);
        else failure();
      };
      worker.onerror = event => { event.preventDefault(); fallback(); };
      worker.postMessage(request);
    } catch { fallback(); }
  }
  function update(context, opening = false) {
    if (!active || !context) return;
    opening ||= firstLoad;
    firstLoad = false;
    const { data, team, picks, raw } = context;
    const next = snapshotKey(withoutTitleCalibration(data)) + JSON.stringify(Object.entries(picks).sort());
    const changed = key !== next;
    key = next;
    Object.assign(state, { data, team, teams: new Map(data.teams.map(t => [t.id,t])), regularPicks: picks,
      facts: clinchedOutcomes(data, picks), raw });
    if (changed || !state.sample || data.games.every(g => g.status === 'final') && opening) {
      state.sample = null;
      start(opening);
    } else if (opening) showField(restore(data), { opening });
    else if (state.bracket) {
      if (state.distributed) restoreOdds(state.locks, state.picks);
      else resolve();
      paint();
    }
  }
  function selectField(locks, random = false) {
    let summary = summarizeSeedFields(state.sample, locks, { random });
    if (!summary) { notify('No simulated season matches those seeds. Try releasing a lock.'); return; }
    if (state.distributed && !random) {
      const result = simulate(locks, state.picks);
      if (!result) { notify('This seed conflicts with your playoff picks. Clear a winner first.'); return; }
      applyOdds(locks, result);
      return;
    }
    if (random && state.distributed) {
      if (Object.keys(state.picks).length) { notify('Clear playoff winners before drawing a single field.'); return; }
      state.distributed = false;
      state.tab = 'bracket';
    } else if (random) {
      for (let i = 0; i < 5 && sameField(state.fields, summary.fields); i++)
        summary = summarizeSeedFields(state.sample, locks, { random:true });
      if (sameField(state.fields, summary.fields)) { notify('No different field drawn. Try releasing a lock.'); return; }
    }
    const previous = Object.keys(state.picks).length;
    state.locks = locks;
    state.summary = summary;
    state.fields = summary.fields;
    resolve();
    state.round = 'WC';
    if (previous > Object.keys(state.picks).length) notify('Cleared picks for matchups that changed.');
    else if (random) notify('Drew a new field from the matching seasons.');
  }
  function chooseWinners(action, target) {
    if (action === 'favorites') {
      for (const round of ROUNDS) {
        const picks = { ...state.picks };
        for (const game of state.bracket.games) {
          if (game.round === round && game.id && !game.winner)
            picks[game.id] = game.homeWinProbability >= .5 ? game.home : game.away;
        }
        resolve(picks);
      }
      state.round = 'SB';
    } else if (action === 'clear') {
      resolve({});
      state.round = state.bracket.games.find(g => !g.winner && g.id)?.round || 'SB';
    } else {
      const picks = { ...state.picks }, { gameKey, winner } = target.dataset;
      if (picks[gameKey] === winner) delete picks[gameKey];
      else picks[gameKey] = winner;
      const before = Object.keys(picks).length;
      resolve(picks);
      if (Object.keys(state.picks).length !== before) notify('Cleared later picks for matchups that changed.');
    }
  }
  dialog.addEventListener('change', event => {
    const slot = event.target.dataset.mixSelect;
    if (slot && state.distributed) selectWinner(slot, event.target.value);
  });
  dialog.addEventListener('click', event => {
    const target = event.target.closest('button');
    if (!target || target.disabled) return;
    const { bpTab, bpRound, bp, winner, seat, club, id, next } = target.dataset;
    if (bp === 'retry') { start(true); return; }
    if (bpTab || ['bracket','seeds','chances'].includes(bp)) {
      state.tab = bpTab || bp;
      paint(true); return;
    }
    if (!state.bracket) return;
    if (bpRound || next) { state.round = bpRound || next; persist(); paint(true); return; }
    if (bp === 'breakdown') { state.breakdown = !state.breakdown; paint(); return; }
    const { mixGame, mixWinner, showPool } = target.dataset;
    if (showPool) {
      if (state.expanded.has(showPool)) state.expanded.delete(showPool);
      else state.expanded.add(showPool);
      paint(); return;
    }
    if (mixGame) { selectWinner(mixGame, mixWinner); return; }
    if (bp === 'reset-odds' || bp === 'all-fields' || bp === 'clear-mix') {
      const locks = bp === 'reset-odds' ? {} : state.locks;
      applyOdds(locks, simulate(locks, {}));
      state.round = 'WC';
      persist(); paint(true); return;
    }
    if (winner || ['favorites','clear'].includes(bp)) chooseWinners(bp, target);
    else if (club || ['unlock','unlock-all','draw'].includes(bp)) {
      const locks = { ...state.locks };
      if (club && locks[club] !== Number(seat)) locks[club] = Number(seat);
      else delete locks[club || id];
      selectField(bp === 'unlock-all' ? {} : locks, bp === 'draw');
    } else return;
    persist();
    paint(bp === 'favorites' || bp === 'clear' || bp === 'draw');
  });
  share.addEventListener('click', async () => {
    const url = getUrl(encodeBracket(state));
    try {
      await navigator.clipboard.writeText(url);
      notify('Bracket link copied with your seeds and picks.');
    } catch {
      copy.hidden = false;
      const input = copy.querySelector('input');
      input.value = url; input.focus(); input.select();
    }
  });
  copy.querySelector('button').addEventListener('click', () => { copy.hidden = true; share.focus(); });
  return {
    open(context, code) {
      active = true; pendingLink = code; state.tab = 'bracket';
      firstLoad = true;
      if (context) update(context, true);
      else { state.bracket = null; loading(); }
    },
    close() {
      active = false; ++generation;
      clearTimeout(poll); worker?.terminate();
      clearTimeout(hideMessage);
      copy.hidden = true; message.hidden = true;
    },
    update,
    updateResult(raw) {
      if (!active) return;
      state.raw = raw;
      if (!state.distributed && state.tab === 'seeds') paint();
    },
    showSeeds() { state.tab = 'seeds'; paint(true); },
    code: () => pendingLink,
  };
}
