import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createSimulator } from '../engine.mjs';
import { projectResult } from '../anchors.mjs';

// Run the actual browser worker module behind a small Node message adapter.
const entry = new URL('../worker.mjs', import.meta.url).href;
const bootstrap = `import { parentPort } from 'node:worker_threads';
globalThis.self = { postMessage: value => parentPort.postMessage(value) };
await import(${JSON.stringify(entry)});
parentPort.on('message', data => self.onmessage({ data }));`;

function syntheticData() {
  return {
    model: { tieProbability: 0, spreadSigma: 13.5, homeFieldPoints: 1.5 },
    teams: [
      { id: 'BUF', conference: 'AFC', division: 'East', rating: 0 },
      { id: 'A', conference: 'AFC', division: 'West', rating: 0 },
      { id: 'B', conference: 'NFC', division: 'East', rating: 0 },
      { id: 'C', conference: 'NFC', division: 'West', rating: 0 },
    ],
    games: [
      { id: 'g1', home: 'BUF', away: 'A' },
      { id: 'g2', home: 'B', away: 'C' },
      { id: 'g3', home: 'BUF', away: 'B' },
      { id: 'g4', home: 'A', away: 'C' },
    ].map(game => ({ ...game, status: 'scheduled', homeWinProbability: 0.5, tieProbability: 0 }))
      .concat({ id: 'finished', home: 'B', away: 'C', status: 'final', homeScore: 17, awayScore: 10 }),
  };
}

function harness(t) {
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`), { type: 'module' });
  const messages = [], pending = new Set();
  let failure = null;
  worker.on('message', message => {
    messages.push(message);
    for (const waiter of [...pending]) if (waiter.matches(message)) {
      pending.delete(waiter); clearTimeout(waiter.timer); waiter.resolve(message);
    }
  });
  worker.on('error', error => {
    failure = error;
    for (const waiter of pending) { clearTimeout(waiter.timer); waiter.reject(error); }
    pending.clear();
  });
  const wait = (matches, after = messages.length) => {
    if (failure) return Promise.reject(failure);
    const existing = messages.slice(after).find(matches);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = { matches, resolve, reject };
      waiter.timer = setTimeout(() => { pending.delete(waiter); reject(new Error('Worker response timed out.')); }, 10000);
      pending.add(waiter);
    });
  };
  t.after(async () => {
    for (const waiter of pending) clearTimeout(waiter.timer);
    pending.clear();
    await worker.terminate();
  });
  return { messages, post: message => worker.postMessage(message), wait,
    send(message, matches) { const response = wait(matches); worker.postMessage(message); return response; } };
}

test('automatic goal is chosen after the full initial sample and survives unchanged controls', async t => {
  const h = harness(t), data = syntheticData();
  await h.send({ type: 'init', data, seed: 42 }, message => message.type === 'ready');
  const initial = await h.send({ type: 'scenario', runId: 70, picks: {}, focusTeam: 'BUF', mode: 'high', metric: null },
    message => message.type === 'progress' && message.runId === 70);
  assert.ok(initial.result.iterations < 20000);
  assert.equal(initial.metric, null);
  const chosen = await h.wait(message => message.runId === 70 && message.result?.iterations >= 20000 && message.metric, 0);
  assert.ok(['playoff', 'division', 'bye', 'champion'].includes(chosen.metric));
  const paused = await h.send({ type: 'pause', runId: 70 }, message => message.type === 'paused' && message.runId === 70);
  const resumed = await h.send({ type: 'configure', runId: 70, mode: 'high', metric: null },
    message => message.runId === 70 && message.result?.iterations > paused.result.iterations);
  assert.equal(resumed.metric, chosen.metric);
});

test('persistent worker counts, continuation, cancellation, and error isolation', async t => {
  const h = harness(t), data = syntheticData(), picks = { g3: 'BUF' };
  await h.send({ type: 'init', data, seed: 0 }, message => message.type === 'ready');
  let paused;

  await t.test('scenario/baseline counts match and seed zero is honored', async () => {
    const first = await h.send({ type: 'scenario', runId: 1, picks, focusTeam: 'BUF', mode: 'high', metric: 'bye' },
      message => message.type === 'progress' && message.runId === 1);
    assert.equal(first.result.iterations, first.baseline.iterations);
    assert.deepEqual(first.result.teams, createSimulator(data, { picks, seed: 0 }).run(first.result.iterations).teams);
    paused = await h.send({ type: 'pause', runId: 1 }, message => message.type === 'paused' && message.runId === 1);
  });

  await t.test('pause/resume continues the same accumulator and random sequence', async () => {
    const previous = paused.result.iterations;
    const resumed = await h.send({ type: 'resume', runId: 1 },
      message => message.type === 'progress' && message.runId === 1 && message.result.iterations > previous);
    assert.ok(resumed.result.iterations > previous);
    assert.deepEqual(resumed.result.teams, createSimulator(data, { picks, seed: 0 }).run(resumed.result.iterations).teams);
    assert.equal(resumed.baseline.iterations, resumed.result.iterations);
    paused = await h.send({ type: 'pause', runId: 1 }, message => message.type === 'paused' && message.runId === 1);
  });

  await t.test('a new scenario suppresses stale work and ignores old run controls', async () => {
    await h.send({ type: 'scenario', runId: 2, picks: { g4: 'A' }, focusTeam: 'BUF', mode: 'high', metric: 'bye' },
      message => message.type === 'progress' && message.runId === 2);
    const current = await h.send({ type: 'scenario', runId: 3, picks: { g4: 'C' }, focusTeam: 'BUF', mode: 'high', metric: 'bye' },
      message => message.type === 'progress' && message.runId === 3);
    const after = h.messages.length;
    h.post({ type: 'pause', runId: 2 });
    await h.wait(message => message.type === 'progress' && message.runId === 3 && message.result.iterations > current.result.iterations, after);
    assert.equal(h.messages.slice(after).some(message => message.runId === 2), false);
    paused = await h.send({ type: 'pause', runId: 3 }, message => message.type === 'paused' && message.runId === 3);
  });

  await t.test('a rejected branch request does not stop the main scenario', async () => {
    const running = await h.send({ type: 'resume', runId: 3 },
      message => message.type === 'progress' && message.runId === 3 && message.result.iterations > paused.result.iterations);
    const after = h.messages.length;
    const error = await h.send({ type: 'leverage', requestId: 'bad-final', games: ['finished'], picks: {}, iterations: 20000 },
      message => message.type === 'error' && message.requestId === 'bad-final');
    assert.match(error.message, /open, unpicked game/);
    const continued = await h.wait(message => message.type === 'progress' && message.runId === 3
      && message.result.iterations > running.result.iterations, after);
    assert.equal(continued.result.iterations, continued.baseline.iterations);
    await h.send({ type: 'pause', runId: 3 }, message => message.type === 'paused' && message.runId === 3);
  });
});

test('quoted baseline completes at20k and futures refreshes preserve baseline and paused scenario samples', async t => {
  const h = harness(t), data = syntheticData();
  data.season = 2026;
  const quote = { teamId: 'BUF', metric: 'champion', probability: .165,
    yesBid: .16, yesAsk: .17, quoteAsOf: '2026-12-05T18:00:00Z', status: 'active' };
  data.futures = { schemaVersion: 1, season: 2026, quotes: [quote] };
  await h.send({ type: 'init', data, seed: 0 }, message => message.type === 'ready');
  const complete = await h.send({ type: 'scenario', runId: 20, picks: {}, focusTeam: 'BUF', mode: 'high', metric: 'champion' },
    message => message.type === 'complete' && message.runId === 20);
  assert.equal(complete.result.iterations, 20000);
  assert.equal(complete.baseline.iterations, 20000);
  assert.equal(complete.plan.reason, 'market'); assert.equal(complete.plan.interval, null);

  const repriced = { ...data.futures, quotes: [{ ...quote, probability: .225, yesBid: .22, yesAsk: .23 }] };
  const refreshed = await h.send({ type: 'futures', futures: repriced },
    message => message.type === 'complete' && message.runId === 20);
  assert.deepEqual(refreshed.result, complete.result);
  assert.deepEqual(refreshed.baseline, complete.baseline);
  const displayed = projectResult({ ...data, futures: repriced }, refreshed.result, { baseline: refreshed.baseline });
  const row = displayed.teams.find(team => team.id === 'BUF');
  assert.equal(row.champion, .225); assert.equal(row.estimates.champion.source, 'market');
  assert.equal(row.estimates.champion.interval, null);

  await h.send({ type: 'scenario', runId: 21, picks: { g3: 'BUF' }, focusTeam: 'BUF', mode: 'high', metric: 'champion' },
    message => message.type === 'progress' && message.runId === 21);
  const paused = await h.send({ type: 'pause', runId: 21 }, message => message.type === 'paused' && message.runId === 21);
  const nextFutures = { ...repriced, quotes: [{ ...quote, probability: .305, yesBid: .30, yesAsk: .31 }] };
  const preserved = await h.send({ type: 'futures', futures: nextFutures },
    message => message.type === 'paused' && message.runId === 21);
  assert.equal(preserved.paused, true);
  assert.deepEqual(preserved.result, paused.result);
  assert.deepEqual(preserved.baseline, paused.baseline);
  for (const team of preserved.result.teams) {
    assert.equal(team.jointCounts.reduce((sum, count) => sum + count, 0), preserved.result.iterations);
  }
});
