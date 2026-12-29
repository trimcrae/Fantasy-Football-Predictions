import test from 'node:test';
import assert from 'node:assert/strict';
import { bracketRequested, decodeBracket, encodeBracket } from '../bracket-state.mjs';
import { buildBracket } from '../bracket.mjs';
import { renderBoard, renderSeeds } from '../bracket-board.mjs';
import { createBracketPicker } from '../bracket-ui.mjs';
import { sampleSeedFields, summarizeSeedFields } from '../seed-fields.mjs';
import { scenarioLocation } from '../paths-view.mjs';

const fields = {
  AFC: ['BUF', 'DEN', 'BAL', 'HOU', 'KC', 'PIT', 'NE'],
  NFC: ['SF', 'CHI', 'PHI', 'CAR', 'GB', 'DET', 'SEA'],
};
const alternate = { AFC: [...fields.AFC.slice(0, 6), 'MIA'], NFC: [...fields.NFC.slice(0, 6), 'LA'] };
function fixture() {
  const clubs = {
    AFC: [...fields.AFC, 'MIA', 'NYJ', 'LV', 'LAC', 'CIN', 'CLE', 'TEN', 'IND', 'JAX'],
    NFC: [...fields.NFC, 'LA', 'ARI', 'MIN', 'NYG', 'WAS', 'DAL', 'ATL', 'NO', 'TB'],
  };
  const teams = Object.entries(clubs).flatMap(([conference, ids]) => ids.map((id, i) =>
    ({ id, conference, name: id + ' club', shortName: id, division: ['East','West','North','South'][i % 4], rating: 0 })));
  return { season: 2026, generatedAt: '2026-12-29T12:00:00Z', teams, model: { homeFieldPoints: 2 },
    games: [{ id: 'g', home: 'NE', away: 'MIA', status: 'scheduled', week: 18, homeWinProbability: .6 }] };
}

// Six of ten joint draws put NE and SEA at #7. The other four have MIA and LA.
function sample(data) {
  const a = sampleSeedFields(data, { fields }), b = sampleSeedFields(data, { fields: alternate });
  const draws = new Uint8Array(10 * a.ids.length);
  for (let i = 0; i < 10; i++) draws.set(i < 6 ? a.draws : b.draws, i * a.ids.length);
  return { ...a, samples: 10, draws, exact: false };
}

test('share links carry both conferences, Out locks and matchup picks without embedding forecasts', () => {
  const data = fixture();
  const state = { fields, locks: { BUF: 1, NE: 7, LA: 0 }, picks: { 'WC-DEN-NE': 'NE', 'DIV-BUF-NE': 'NE' } };
  const encoded = encodeBracket({ ...state, chances: { BUF: .2 } });
  const scenario = { season: 2026, team: 'BUF', week: 18, picks: { g: 'NE' }, bracket: encoded };
  const url = new URL(scenarioLocation('https://example.test/playoffs/', { ...scenario, view: 'bracket' }));
  const params = new URLSearchParams(url.hash.slice(1));
  assert.equal(bracketRequested('#bracket'), true);
  assert.equal(bracketRequested(url.hash), true);
  assert.equal(params.get('p'), 'g:NE');
  assert.deepEqual(decodeBracket(params.get('b'), data), state);
  for (const view of ['paths', null]) {
    const next = new URL(scenarioLocation(url, { ...scenario, view }));
    assert.equal(bracketRequested(next.hash), false);
    assert.equal(new URLSearchParams(next.hash.slice(1)).has('b'), false);
  }
  assert.equal(encodeBracket({ fields: null }), '');
  for (const invalid of ['', 'x'.repeat(1001), encoded + '~', encoded.replace('BUF.DEN', 'BUF.BUF'),
    encoded.replace('BUF.DEN', 'SF.DEN'), encoded.replace('LA.0', 'LA.7'), encoded.replace('NE.7', 'NE.8'),
    encoded.replace('DEN-NE.NE', 'DEN-NE.KC'), encoded.replace('WC-DEN', 'XYZ-DEN')]) {
    assert.equal(decodeBracket(invalid, data), null);
  }
});

test('official fields show all 32 teams, lock seeds and score finals without offering a pick', () => {
  const data = fixture(), teams = new Map(data.teams.map(t => [t.id, t]));
  const post = { seeds: fields, games: [
    { round: 'WC', home: 'DEN', away: 'NE', status: 'final', homeScore: 13, awayScore: 17 },
  ] };
  const bracket = buildBracket(data, fields, {}, post.games);
  const summary = summarizeSeedFields(sampleSeedFields(data, { fields }));
  const state = { data, teams, bracket, post, summary, fields, locks: {}, round: 'WC' };
  const board = renderBoard(state), seeds = renderSeeds(state);
  assert.equal(board.match(/data-slot=/g).length, 13);
  assert.equal(board.match(/class="bp-bye"/g).length, 2);
  assert.doesNotMatch(board, /data-game-key="WC-DEN-NE"/);
  assert.match(board, /<b>13<\/b>/);
  assert.match(board, /<b>17<\/b>/);
  assert.match(board, /data-game-key="DIV-BUF-NE"/);
  const cells = seeds.match(/<button[^>]*data-seat="\d"[^>]*>/g);
  assert.equal(cells.length, 32 * 8);
  assert.ok(cells.every(cell => cell.includes('disabled')));
  assert.match(seeds, /BUF club, No\. 1 seed, 100%/);
  assert.match(seeds, /MIA club, out of the playoffs, 100%/);
});

// Exercise the real picker with a controllable seed worker. Only the dialog's
// event surface is needed, since all three views render into the same body.
function picker(t, data) {
  const jobs = [], saved = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  globalThis.Worker = class {
    postMessage(request) {
      jobs.push({ request, deliver: sample => this.onmessage({ data: { type: 'sampled', requestId: request.requestId, sample } }) });
    }
    terminate() {}
  };
  const body = { innerHTML: '', scrollTop: 0 }, message = {}, share = { addEventListener() {} };
  const copy = { querySelector: () => share };
  const elements = { '#bracket-body': body, '.bp-message': message, '#bracket-share': share, '.bp-copy': copy };
  const dialog = { ownerDocument: { activeElement: null }, querySelector: name => elements[name], querySelectorAll: () => [],
    addEventListener(name, listener) { this[name] = listener; } };
  const controller = createBracketPicker(dialog, { onSave: value => saved.push(value) });
  t.after(() => {
    controller.close();
    if (previous) Object.defineProperty(globalThis, 'Worker', previous);
    else delete globalThis.Worker;
  });
  const click = dataset => dialog.click({ target: { dataset, closest() { return this; } } });
  return { controller, jobs, body, click, saved, state: () => decodeBracket(controller.code(), data) };
}

test('locking one seed updates both fields, retains compatible winners and carries picks through the title game', t => {
  const data = fixture(), context = { team: 'BUF', data, picks: {} };
  const { controller, jobs, body, click, state } = picker(t, data);
  const picks = { 'WC-DEN-NE': 'NE', 'WC-CHI-SEA': 'SEA', 'WC-PHI-DET': 'DET' };
  controller.open(context, encodeBracket({ fields, locks: {}, picks }));
  jobs[0].deliver(sample(data));
  click({ bpTab: 'seeds' });
  assert.match(body.innerHTML, /MIA club, No\. 7 seed, 40%/);
  assert.match(body.innerHTML, /SEA club, No\. 7 seed, 60%/);
  controller.updateResult({ iterations: 100, teams: [{ id: 'MIA', playoff: .41, seeds: [0,0,0,0,0,0,.41] }] });
  assert.match(body.innerHTML, /MIA club, No\. 7 seed, 41%/);
  click({ club: 'MIA', seat: '7' });
  assert.deepEqual(state(), { fields: alternate, locks: { MIA: 7 }, picks: { 'WC-PHI-DET': 'DET' } });
  assert.match(body.innerHTML, /MIA club, No\. 7 seed, 100%/);
  assert.match(body.innerHTML, /SEA club, No\. 7 seed, no observations/);
  click({ bp: 'bracket' });
  assert.match(body.innerHTML, /data-game-key="WC-CHI-LA"/);
  click({ bp: 'favorites' });
  const full = state();
  assert.equal(Object.keys(full.picks).length, 13);
  assert.equal(full.picks['WC-PHI-DET'], 'DET', 'fill preserves a manually picked upset');
  assert.match(body.innerHTML, /13 of 13 decided/);
  const champion = buildBracket(data, full.fields, full.picks).champion;
  click({ bp: 'chances' });
  assert.match(body.innerHTML, /Round and championship chances/);
  assert.equal(body.innerHTML.match(/--chance:100%/g).length, 1);
  assert.ok(body.innerHTML.includes(champion));
  const link = controller.code();
  controller.close();
  controller.open(context, link);
  assert.deepEqual(state(), full);
  click({ bp: 'clear' });
  assert.deepEqual(state(), { fields: alternate, locks: { MIA: 7 }, picks: {} });
  assert.deepEqual(context.picks, {}, 'postseason selections are separate from regular picks');
  assert.equal(jobs.length, 1, 'postseason selections reuse the same regular-season draws');
});

test('a new regular-season pick invalidates stale seed work and a closed picker ignores results', t => {
  const data = fixture(), context = { team: 'BUF', data, picks: {} };
  const { controller, jobs, saved, state } = picker(t, data);
  controller.open(context, encodeBracket({ fields, picks: { 'WC-DEN-NE': 'DEN' }, locks: { NE: 7 } }));
  controller.update({ ...context, picks: { g: 'MIA' } });
  assert.equal(jobs.length, 2);
  assert.deepEqual(jobs[1].request.picks, { g: 'MIA' });
  jobs[0].deliver(sample(data));
  assert.equal(saved.length, 0);
  jobs[1].deliver(sampleSeedFields(data, { fields: alternate }));
  assert.deepEqual(state(), { fields: alternate, locks: {}, picks: {} });
  controller.update(context);
  controller.close();
  jobs[2].deliver(sample(data));
  assert.equal(saved.length, 1);
});

test('the default bracket leaves every seed open across rounds, locks, picks and share links', t => {
  const data = fixture(), context = { team: 'BUF', data, picks: {} };
  const { controller, jobs, body, click, state } = picker(t, data);
  controller.open(context, '');
  click({ bpTab: 'seeds' });
  jobs[0].deliver(sample(data));
  assert.match(body.innerHTML, /NE club, No\. 7 seed, 60%/);
  assert.match(body.innerHTML, /MIA club, No\. 7 seed, 40%/);
  assert.equal(state().distributed, true);
  assert.equal(state().fields, undefined);
  click({ bpTab: 'bracket' });
  assert.match(body.innerHTML, /NE club · #7 seed · 60%/);
  assert.match(body.innerHTML, /MIA club · #7 seed · 40%/);
  click({ mixGame: 'AFC-WC-0', mixWinner: 'away' });
  click({ bpRound: 'DIV' });
  click({ bp: 'breakdown' });
  assert.match(body.innerHTML, /NE club · Lowest seed left · 60% · #7 60%/);
  assert.match(body.innerHTML, /MIA club · Lowest seed left · 40% · #7 40%/);
  assert.match(body.innerHTML, /10 matching seasons/);
  const href = controller.code();
  controller.close();
  controller.open(context, href);
  assert.deepEqual(state(), { distributed: true, round: 'DIV', locks: {}, picks: { 'AFC-WC-0': 'away' } });
  click({ mixGame: 'AFC-DIV-0', mixWinner: 'MIA' });
  assert.match(body.innerHTML, /4 matching seasons/);
  click({ bpTab: 'seeds' });
  assert.match(body.innerHTML, /SEA club, No\. 7 seed, no observations/);
  click({ bp: 'clear-mix' });
  click({ club: 'NE', seat: '7' });
  assert.match(body.innerHTML, /NE club, No\. 7 seed, 100%, unlock/);
  assert.deepEqual(state().locks, { NE: 7 });
  click({ bp: 'bracket' });
  click({ bp: 'reset-odds' });
  assert.equal(controller.code(), 'odds~WC~~');
  assert.equal(jobs.length, 1);
  assert.deepEqual(context.picks, {});
});

test('a shared draw made impossible by regular games returns to all matching fields', t => {
  const data = fixture(), context = { team: 'BUF', data, picks: {} };
  const { controller, jobs, state } = picker(t, data);
  const unavailable = { AFC: ['DEN', 'BUF', ...fields.AFC.slice(2)], NFC: fields.NFC };
  controller.open(context, encodeBracket({ fields: unavailable, picks: { 'WC-BUF-NE': 'BUF' } }));
  jobs[0].deliver(sample(data));
  assert.deepEqual(state(), { distributed: true, round: 'WC', locks: {}, picks: {} });
});

test('only forced advancement is certain when a single simulated season matches', t => {
  const data = fixture(), { controller, jobs, body, click } = picker(t, data);
  controller.open({ team: 'BUF', data, picks: {} }, '');
  const single = sampleSeedFields(data, { fields });
  jobs[0].deliver({ ...single, exact: false });
  click({ mixGame: 'AFC-WC-0', mixWinner: 'NE' });
  click({ bpTab: 'chances' });
  assert.equal(body.innerHTML.match(/>100%<\/td>/g).length, 1);
  assert.match(body.innerHTML, /&gt;99%/);
  assert.match(body.innerHTML, /Few seasons match/);
  click({ bpTab: 'bracket' });
  for (const mixGame of ['AFC-DIV-0','AFC-CONF-0','SB']) click({ mixGame, mixWinner: 'NE' });
  click({ bpTab: 'chances' });
  assert.equal(body.innerHTML.match(/>100%<\/td>/g).length, 4);
  assert.match(body.innerHTML, /--chance:100%">100%/);
});
