import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { applyGameBooks } from '../game-books.mjs';
import { mergeSeasonSnapshot, simulationFingerprint, validateSeasonSnapshot } from '../snapshot-refresh.mjs';
import { createLiveFeed, IDLE_POLL_MS } from '../live.mjs';

const template = JSON.parse(fs.readFileSync(new URL('../data/latest.json', import.meta.url), 'utf8'));
const NOW = Date.parse(template.generatedAt) + 3600000;
const stamp = value => new Date(value).toISOString();
function fixture() {
  // Match app startup. At NOW the snapshot is an hour old and sportsbook prices have expired.
  const data = applyGameBooks(structuredClone(template), null, NOW);
  data.generatedAt = stamp(NOW - 600000);
  delete data.futures;
  // Refresh tests need an unquoted game even after Week 18 has finished.
  const open = data.games.at(-1);
  Object.assign(open, { status: 'scheduled', homeScore: null, awayScore: null,
    probabilitySource: 'rating', homeWinProbability: .5, tieProbability: .005 });
  delete open.live;
  delete open.gameConsensus;
  return data;
}
const newer = (data, at = NOW) => ({ ...structuredClone(data), generatedAt: stamp(at) });
function futures(at, probability = .58) {
  return { schemaVersion: 1, season: template.season, capturedAt: stamp(at), quotes: [{
    teamId: 'BUF', metric: 'bye', ticker: `KXNFL1SEED-AFC${String(template.season % 100).padStart(2, '0')}-BUF`,
    eventTicker: `KXNFL1SEED-AFC${String(template.season % 100).padStart(2, '0')}`, seriesTicker: 'KXNFL1SEED',
    probability, yesBid: probability - .01, yesAsk: probability + .01, spread: .02,
    quoteAsOf: stamp(at), status: 'active', priceBasis: 'bid_ask_midpoint',
  }] };
}

test('new snapshots catch up missed finals and adopt updated ratings and unquoted probabilities', () => {
  const current = fixture(), incoming = newer(current);
  const final = incoming.games.find(game => game.status === 'final');
  const overdue = current.games.find(game => game.id === final.id);
  overdue.status = 'scheduled'; overdue.homeScore = null; overdue.awayScore = null;
  overdue.homeWinProbability = .5; overdue.tieProbability = .005;
  const locked = current.games.find(game => game.status === 'final');
  incoming.games.find(game => game.id === locked.id).homeScore += 7;
  incoming.teams[0].rating += 1;
  const open = incoming.games.find(game => game.status !== 'final' && !['kalshi', 'kalshi-live', 'espn-live'].includes(game.probabilitySource));
  open.homeWinProbability = open.homeWinProbability === .65 ? .6 : .65;
  const result = mergeSeasonSnapshot(current, incoming, { now: NOW });
  assert.equal(result.snapshotChanged, true);
  assert.equal(result.data.games.find(game => game.id === overdue.id).status, 'final');
  assert.deepEqual(result.data.games.find(game => game.id === locked.id), locked);
  assert.equal(result.data.teams[0].rating, incoming.teams[0].rating);
  assert.equal(result.data.games.find(game => game.id === open.id).homeWinProbability, open.homeWinProbability);
  assert.notEqual(simulationFingerprint(result.data), simulationFingerprint(current));
});

test('base refresh preserves newer live scores, game quotes and exact first-seed prices', () => {
  const current = fixture(), incoming = newer(current);
  const game = current.games.find(game => game.status !== 'final');
  game.status = 'in_progress'; game.probabilitySource = 'espn-live'; game.homeWinProbability = .83;
  game.probabilityAsOf = stamp(NOW - 10000);
  game.live = { source: 'espn', available: true, stale: false, fetchedAt: stamp(NOW - 10000),
    probabilityAsOf: game.probabilityAsOf, homeWinProbability: .83, homeScore: 24, awayScore: 10, period: 3, clock: '2:00' };
  const priorGame = structuredClone(game);
  const next = incoming.games.find(row => row.id === game.id);
  next.probabilitySource = 'kalshi'; next.homeWinProbability = .4; next.probabilityAsOf = stamp(NOW - 120000);
  current.futures = futures(NOW - 10000, .58); incoming.futures = futures(NOW - 120000, .48);
  const result = mergeSeasonSnapshot(current, incoming, { now: NOW }).data;
  const selected = result.games.find(row => row.id === game.id);
  assert.equal(selected.status, 'in_progress');
  assert.equal(selected.homeWinProbability, .83);
  assert.equal(selected.probabilityAsOf, priorGame.probabilityAsOf);
  assert.equal(selected.live.homeScore, 24); assert.equal(selected.live.clock, '2:00');
  assert.equal(result.futures.quotes[0].probability, .58);
  assert.equal(result.futures.quotes[0].quoteAsOf, stamp(NOW - 10000));
});

test('metadata-only snapshots preserve the full simulation fingerprint and malformed snapshots are ignored', () => {
  const current = fixture(), incoming = newer(current);
  incoming.warnings = []; incoming.sources = [];
  let validated = 0;
  const result = mergeSeasonSnapshot(current, incoming, { now: NOW, validateSnapshot: () => validated++ });
  assert.equal(validated, 1); assert.equal(result.snapshotChanged, true);
  assert.equal(simulationFingerprint(result.data), simulationFingerprint(current));
  for (const change of [
    data => data.games.pop(), data => data.teams.pop(), data => { data.season++; },
    data => { data.model.spreadSigma = 0; }, data => { data.generatedAt = stamp(NOW + 120000); },
    data => { data.games[0].id += '-wrong'; }, data => { data.games[0].away = data.games[0].home; },
  ]) {
    const invalid = newer(current); change(invalid);
    const rejected = mergeSeasonSnapshot(current, invalid, { now: NOW });
    assert.equal(rejected.data, current); assert.equal(rejected.snapshotChanged, false); assert.ok(rejected.diagnostic);
  }
  assert.equal(mergeSeasonSnapshot(current, current, { now: NOW }).snapshotChanged, false);
});

test('new shared calibration arrives without changing source observation times', () => {
  const current = fixture(), incoming = structuredClone(current);
  delete current.model.firstSeedProfiles;
  incoming.model.firstSeedProfiles = { version: 2, seed: 20261205,
    sourceKey: simulationFingerprint(current), generatedAt: stamp(NOW) };
  const result = mergeSeasonSnapshot(current, incoming, { now: NOW });
  assert.equal(result.snapshotChanged, true);
  assert.equal(result.data.generatedAt, current.generatedAt);
  assert.equal(result.data.games, current.games);
  assert.equal(result.data.futures, current.futures);
  assert.equal(result.data.model.firstSeedProfiles, incoming.model.firstSeedProfiles);
  assert.equal(simulationFingerprint(result.data), simulationFingerprint(current));
  assert.equal(mergeSeasonSnapshot(result.data, incoming, { now: NOW }).snapshotChanged, false);
  for (const mutate of [
    data => { data.model.firstSeedProfiles.version = 1; },
    data => { data.model.firstSeedProfiles.sourceKey = 'wrong-inputs'; },
    data => { data.model.firstSeedProfiles.generatedAt = stamp(NOW + 120000); },
    data => { data.generatedAt = stamp(NOW - 1200000); },
    data => { data.teams[0].rating += 1; },
  ]) {
    const invalid = structuredClone(incoming); mutate(invalid);
    assert.equal(mergeSeasonSnapshot(current, invalid, { now: NOW }).snapshotChanged, false);
  }
});

function targets() {
  const listeners = new Map();
  return { hidden: false,
    addEventListener(type, listener) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(listener); },
    removeEventListener(type, listener) { listeners.get(type)?.delete(listener); },
    emit(type) { for (const listener of listeners.get(type) || []) listener(); },
  };
}
function timers() {
  let id = 0; const pending = new Map();
  return { set(fn, delay) { pending.set(++id, { fn, delay }); return id; }, clear(key) { pending.delete(key); } };
}

test('feed refreshes the base model every five minutes, on return and on reconnect without needless resampling', async () => {
  let current = fixture(), publication = newer(current), clock = NOW;
  const doc = targets(), win = targets(), timing = timers(), updates = [];
  let snapshots = 0;
  const feed = createLiveFeed({ getData: () => current, now: () => clock, documentRef: doc, windowRef: win,
    kalshiUrl: null, snapshotUrl: 'https://example.test/latest.json', validateSnapshot: validateSeasonSnapshot,
    setTimeoutImpl: timing.set, clearTimeoutImpl: timing.clear,
    onUpdate: update => { current = update.data; updates.push(update); },
    fetchImpl: async url => ({ ok: true, json: async () => {
      if (url.includes('latest.json')) { snapshots++; return structuredClone(publication); }
      return { events: [] };
    } }) });
  feed.start(); await feed.refresh();
  assert.equal(snapshots, 1);
  assert.equal(updates.at(-1).snapshotChanged, true);
  assert.equal(updates.at(-1).modelChanged, false);
  clock += 30000; await feed.refresh(); assert.equal(snapshots, 1);
  clock += IDLE_POLL_MS; publication = newer(current, clock); publication.teams[0].rating += 1;
  await feed.refresh();
  assert.equal(snapshots, 2); assert.equal(updates.at(-1).modelChanged, true);
  doc.hidden = true; doc.emit('visibilitychange');
  doc.hidden = false; doc.emit('visibilitychange'); await feed.refresh();
  assert.equal(snapshots, 3);
  win.emit('online'); await feed.refresh(); assert.equal(snapshots, 4);
  publication = newer(current, clock + 1); clock++;
  await feed.refresh({ snapshot: true });
  assert.equal(snapshots, 5); assert.equal(updates.at(-1).snapshotChanged, true);
  assert.equal(updates.at(-1).modelChanged, false);
  feed.stop();
});

test('a rejected season refresh cannot block fresh futures or overwrite current data', async () => {
  let current = fixture(), update; const statuses = [];
  const originalStamp = current.generatedAt;
  const feed = createLiveFeed({ getData: () => current, now: () => NOW, documentRef: null, windowRef: null,
    snapshotUrl: 'https://example.test/latest.json', onStatus: status => statuses.push(status),
    onUpdate: value => { update = value; current = value.data; },
    fetchImpl: async url => ({ ok: true, json: async () => url.includes('latest.json') ? { season: current.season, games: [] }
      : url.includes('kalshi.json') ? { schemaVersion: 1, season: current.season,
        capturedAt: stamp(NOW - 3600000), markets: [], futures: futures(NOW) } : { events: [] } }) });
  await feed.refresh(); feed.stop();
  assert.equal(current.generatedAt, originalStamp);
  assert.equal(update.snapshotChanged, false); assert.equal(update.futuresChanged, true);
  assert.equal(current.futures.quotes[0].probability, .58);
  assert.match(statuses.at(-1).diagnostic, /season is incomplete/);
  assert.doesNotMatch(statuses.at(-1).message, /incomplete/);
});
