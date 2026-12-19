import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildFirstSeedProfile, fitFirstSeedSnapshot } from '../first-seed-fit.mjs';
import { publishedFirstSeedSnapshot, applyFirstSeedCalibration, validateFirstSeedBaseline } from '../first-seed.mjs';
import { snapshotKey } from '../simulation-inputs.mjs';
import { snapshotKey as simulationKey } from '../leverage.mjs';

const seed = 20261205;
const source = { season: 2026,
  teams: [{ id: 'BUF', rating: 3, conference: 'AFC', division: 'East' },
    { id: 'MIA', rating: 1, conference: 'AFC', division: 'East' },
    { id: 'LA', rating: 2, conference: 'NFC', division: 'West' },
    { id: 'SF', rating: 4, conference: 'NFC', division: 'West' }],
  model: { homeFieldPoints: 0, spreadSigma: 13, tieProbability: 0 },
  games: [{ id: 'g1', week: 17, home: 'BUF', away: 'MIA', status: 'scheduled', homeWinProbability: .7, probabilitySource: 'rating' },
    { id: 'g2', week: 17, home: 'LA', away: 'SF', status: 'scheduled', homeWinProbability: .6, probabilitySource: 'rating' },
    { id: 'g3', week: 18, home: 'BUF', away: 'LA', status: 'scheduled', homeWinProbability: .55, probabilitySource: 'kalshi' },
    { id: 'g4', week: 18, home: 'MIA', away: 'SF', status: 'scheduled', homeWinProbability: .5, probabilitySource: 'rating' }],
  futures: { schemaVersion: 1, season: 2026, quotes: [{ teamId: 'BUF', metric: 'bye', probability: .6,
    yesBid: .59, yesAsk: .61, status: 'active', quoteAsOf: '2026-12-07T21:00:00Z' }] } };
let built;
function publication() {
  built ||= buildFirstSeedProfile(source, { team: 'BUF', seed });
  return { ...source, model: { ...source.model, firstSeedProfiles: { version: 1,
    sourceKey: snapshotKey(source), seed, generatedAt: '2026-12-07T21:10:00Z', teams: [built] } } };
}

test('browser replay has only pure dependencies and returns the validated published baseline immediately', () => {
  const module = fs.readFileSync(new URL('../first-seed.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(module, /createSimulator|clinchedOutcomes|probabilityInterval|fitFirstSeedSnapshot/);
  assert.doesNotMatch(module, /from ['"].*(engine|leverage|first-seed-fit|clinch|precision)/);
  const published = publication(), result = publishedFirstSeedSnapshot(published, { team: 'BUF', seed });
  assert.equal(built.calibration.status, 'accepted');
  assert.equal(snapshotKey(source), simulationKey(source));
  assert.equal(result.matched, true); assert.equal(result.reason, 'published');
  assert.equal(result.baseline.result.iterations, 20000);
  assert.equal(result.baseline.sourceKey, snapshotKey(result.data));
  assert.deepEqual(applyFirstSeedCalibration(published, result.data.model.firstSeedCalibration), result.data);
  assert.deepEqual(result.data.games.find(game => game.id === 'g3'), source.games.find(game => game.id === 'g3'));
});

test('a quote-only update uses a covered response instantly without pretending its old baseline still applies', () => {
  const published = publication(), latest = structuredClone(published);
  const target = .605017;
  latest.futures.quotes[0].probability = target;
  latest.futures.quotes[0].quoteAsOf = '2026-12-07T21:15:00Z';
  const result = publishedFirstSeedSnapshot(latest, { team: 'BUF', seed });
  assert.equal(result.matched, true); assert.equal(result.reason, 'published-quantile');
  assert.equal(result.data.model.firstSeedCalibration.target, target);
  assert.equal(result.data.model.firstSeedCalibration.method, 'published-quantile');
  const refit = fitFirstSeedSnapshot(latest, { team: 'BUF', seed });
  assert.deepEqual(result.data.games, refit.games);
  assert.deepEqual(result.data.model.firstSeedCalibration.validation, refit.model.firstSeedCalibration.validation);
  assert.equal(result.data.model.firstSeedCalibration.training.probability, Math.round(20000 * target) / 20000);
  assert.equal(result.baseline, null, 'no artificial raw sample counts are made for changed probabilities');
  assert.deepEqual(result.data.teams, source.teams);
  assert.deepEqual(result.data.games.find(game => game.id === 'g3'), source.games.find(game => game.id === 'g3'));
  assert.deepEqual(applyFirstSeedCalibration(latest, result.data.model.firstSeedCalibration), result.data);
});

test('out-of-window quotes, wrong teams, changed games and new direct quotes cannot reuse a published response', () => {
  const published = publication();
  const outside = structuredClone(published); outside.futures.quotes[0].probability = .99;
  const changed = structuredClone(published); changed.games[1].homeWinProbability = .61;
  const quoted = structuredClone(published); quoted.games[0].probabilitySource = 'kalshi';
  const malformed = structuredClone(published); malformed.model.firstSeedProfiles.teams[0].calibration.focusTeam = 'MIA';
  for (const data of [outside, changed, quoted, malformed]) {
    const result = publishedFirstSeedSnapshot(data, { team: 'BUF', seed });
    assert.equal(result.matched, false);
    assert.equal(result.baseline, null);
    assert.deepEqual(result.data.games, data.games);
  }
  assert.equal(publishedFirstSeedSnapshot(published, { team: 'MIA', seed }).matched, false);
});

test('raw baseline validation rejects wrong effective inputs, seeds and inconsistent counts', () => {
  const result = publishedFirstSeedSnapshot(publication(), { team: 'BUF', seed });
  assert.equal(validateFirstSeedBaseline(result.data, result.baseline, { seed }), result.baseline);
  assert.equal(validateFirstSeedBaseline(source, result.baseline, { seed }), null);
  assert.equal(validateFirstSeedBaseline(result.data, result.baseline, { seed: seed + 1 }), null);
  const broken = structuredClone(result.baseline); broken.result.teams[0].jointCounts[3]++;
  assert.equal(validateFirstSeedBaseline(result.data, broken, { seed }), null);
});

test('unchanged plans may use the shared published raw baseline without duplication', () => {
  const noOp = buildFirstSeedProfile(source, { team: 'MIA', seed });
  const published = { ...source, model: { ...source.model, firstSeedProfiles: { version: 1,
    sourceKey: snapshotKey(source), seed, generatedAt: '2026-12-07T21:10:00Z', baseline: noOp.baseline,
    teams: [{ ...noOp, baseline: { sourceKey: noOp.baseline.sourceKey, seed, shared: true } }] } } };
  const result = publishedFirstSeedSnapshot(published, { team: 'MIA', seed });
  assert.equal(result.matched, true); assert.equal(result.baseline, noOp.baseline);
  assert.deepEqual(result.data.games, source.games);
});
