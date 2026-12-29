import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { createSimulator, rankSeason } from '../engine.mjs';
import { sampleSeedFields, seedFieldCount, summarizeSeedFields } from '../seed-fields.mjs';

const conferences = ['NFC', 'AFC'];
function fixture() {
  // Distinct records in each conference, 7–0 through 0–7. The final
  // wild-card game can also be reopened to test a picked change of seeds.
  const teams = [], games = [];
  for (const conference of conferences) {
    for (let i = 1; i <= 8; i++) {
      const home = conference[0] + i;
      teams.push({ id: home, conference, division: 'D' + (i % 4), rating: 0 });
      for (let j = i + 1; j <= 8; j++) {
        const away = conference[0] + j;
        games.push({ id: home + away, week: 18, home, away, homeScore: 27, awayScore: 17, status: 'final' });
      }
    }
  }
  return { season: 2026, teams, games };
}

function verifyTotals(data, odds) {
  const close = (x, y) => assert.ok(Math.abs(x - y) < 1e-10, `${x} != ${y}`);
  for (const team of data.teams) close(odds[team.id].reduce((a, b) => a + b), 1);
  for (const conference of conferences) {
    const teams = data.teams.filter(t => t.conference === conference);
    for (let seed = 0; seed <= 7; seed++) {
      close(teams.reduce((sum, t) => sum + odds[t.id][seed], 0), seed ? 1 : teams.length - 7);
    }
  }
}

test('seed odds match the simulator across the whole league, including regular-season picks', () => {
  const data = JSON.parse(readFileSync(new URL('../data/latest.json', import.meta.url)));
  const open = data.games.filter(g => g.status !== 'final');
  const picks = Object.fromEntries(open.slice(0, 3).map((g, i) => [g.id, [g.home, 'tie', g.away][i]]));
  for (const options of [{}, { picks, seed: 0 }]) {
    const samples = 512;
    const sample = sampleSeedFields(data, { ...options, samples });
    const summary = summarizeSeedFields(sample);
    const model = createSimulator(data, { ...options, trackImpacts: false }).run(samples);
    for (const team of model.teams) assert.deepEqual(summary.odds[team.id].slice(1), team.seeds);
    verifyTotals(data, summary.odds);
    assert.equal(summary.matches, summary.samples);
    assert.ok(seedFieldCount(sample, summary.fields) > 0);
    assert.deepEqual(sample, sampleSeedFields(data, { ...options, samples }));
  }
});

test('completed scores and fully determined picks are exact, including the last wild-card slot', () => {
  const data = fixture();
  const sample = sampleSeedFields(data, { picks: { A7A8: 'A8' } });
  assert.equal(sample.samples, 1);
  assert.equal(sample.exact, true);
  const { fields, odds } = summarizeSeedFields(sample);
  assert.deepEqual(fields, rankSeason(data).conferences);
  assert.equal(fields.AFC[6], 'A7');
  assert.equal(odds.A8[0], 1);
  assert.equal(odds.A7[7], 1);
  data.games.at(-1).status = 'scheduled';
  const picks = { A7A8: 'A8' };
  const changed = sampleSeedFields(data, { picks });
  assert.equal(changed.exact, true);
  assert.deepEqual(summarizeSeedFields(changed).fields, rankSeason(data, picks).conferences);
  assert.equal(summarizeSeedFields(changed).odds.A8[7], 1);
  assert.equal(seedFieldCount(changed, fields), 0, 'a conflicting share must be invalidated');
  assert.throws(() => sampleSeedFields(data, { picks: { A7A8: 'N7' } }), /Pick for A7A8/);
});

test('an unresolved deep tiebreak retains its sampling uncertainty', () => {
  const data = { ...fixture(), games: [] };
  const sample = sampleSeedFields(data, { samples: 150 });
  assert.equal(sample.exact, false);
  assert.equal(sample.samples, 150);
  const result = summarizeSeedFields(sample);
  assert.ok(result.odds.A1[1] > 0 && result.odds.A1[1] < 1);
  verifyTotals(data, result.odds);
});

test('official AFC and NFC order bypasses simulations, with invalid fields rejected', () => {
  const data = fixture(), fields = rankSeason(data).conferences;
  fields.AFC.reverse();
  const exact = sampleSeedFields(data, { fields });
  assert.equal(exact.exact, true);
  assert.deepEqual(summarizeSeedFields(exact).fields, fields);
  assert.equal(seedFieldCount(exact, fields), 1);
  assert.equal(seedFieldCount(exact, fields, { A7: 1 }), 1);
  assert.equal(seedFieldCount(exact, fields, { A7: 0 }), 0);
  for (const AFC of [fields.AFC.slice(1), fields.NFC, Array(7).fill('A2'), ['X', ...fields.AFC.slice(1)]]) {
    assert.equal(seedFieldCount(exact, { ...fields, AFC }), 0);
    assert.throws(() => sampleSeedFields(data, { fields: { ...fields, AFC } }), /seven different/);
  }
  assert.throws(() => sampleSeedFields(data, { samples: -1 }), /positive/);
  assert.throws(() => sampleSeedFields({ teams: data.teams.slice(0, 8), games: [] }), /seven playoff teams/);
});

test('locks preserve relationships across both conferences and select a feasible representative field', () => {
  const data = fixture(), first = rankSeason(data).conferences;
  const second = { AFC: [...first.AFC.slice(0, 6), 'A8'], NFC: [...first.NFC.slice(0, 6), 'N8'] };
  const a = sampleSeedFields(data, { fields: first }), b = sampleSeedFields(data, { fields: second });
  // No simulated season puts A7 and N8 together. The first sample is the
  // less common field, ensuring the default selection uses all draws.
  const sample = { ...a, samples: 3, exact: false, draws: new Uint8Array([...a.draws, ...b.draws, ...b.draws]) };
  const base = summarizeSeedFields(sample);
  assert.deepEqual(base.fields, second);
  assert.equal(base.odds.A7[0], 2 / 3);
  assert.equal(base.odds.N8[7], 2 / 3);
  assert.equal(seedFieldCount(sample, first), 1);
  assert.equal(seedFieldCount(sample, second), 2);
  assert.equal(seedFieldCount(sample, { ...first, NFC: second.NFC }), 0);
  for (const locks of [{ A8: 0 }, { A7: 7 }, { N7: 7, A8: 0 }]) {
    const locked = summarizeSeedFields(sample, locks, { random: true });
    assert.deepEqual(locked.fields, first);
    assert.equal(locked.matches, 1);
    assert.equal(locked.exact, false, 'a single matching draw is not a mathematical proof');
    assert.equal(locked.odds.N8[0], 1);
    assert.equal(locked.odds.N7[7], 1);
    verifyTotals(data, locked.odds);
  }
  for (const locks of [{ A7: 7, N8: 7 }, { A7: 7, A8: 7 }, { A7: 8 }, { A1: '1' }, { unknown: 0 }]) {
    assert.equal(summarizeSeedFields(sample, locks), null);
    assert.equal(seedFieldCount(sample, first, locks), 0);
  }
  assert.deepEqual(summarizeSeedFields(sample), base, 'unlocking restores every draw');
});

test('the browser worker transfers a compact sample and returns request IDs on success and failure', async t => {
  const entry = new URL('../seed-worker.mjs', import.meta.url).href;
  const bootstrap = `import { parentPort } from 'node:worker_threads';
    globalThis.self = { postMessage: (message, transfer) => parentPort.postMessage(message, transfer) };
    await import(${JSON.stringify(entry)});
    parentPort.on('message', data => self.onmessage({ data }));`;
  const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(bootstrap)), { type: 'module' });
  t.after(() => worker.terminate());
  const send = request => new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.postMessage({ type: 'sample', ...request });
  });
  const data = fixture();
  data.games.at(-1).status = 'scheduled';
  const request = { data, requestId: 42, samples: 100, seed: 0 };
  const result = await send(request);
  assert.equal(result.requestId, 42);
  assert.equal(result.type, 'sampled');
  assert.deepEqual(result.sample, sampleSeedFields(data, request));
  assert.equal(result.sample.draws.byteLength, request.samples * data.teams.length);
  const error = await send({ ...request, requestId: 43, samples: 0 });
  assert.equal(error.requestId, 43);
  assert.equal(error.type, 'error');
  assert.match(error.message, /positive/);
});
