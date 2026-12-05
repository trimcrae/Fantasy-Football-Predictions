#!/usr/bin/env node
/** Independent AFC West picked-game audit; see reports/2026-12-05-scenario-audit.md. */
import fs from 'node:fs';
import { createSimulator } from '../engine.mjs';
import { projectResult } from '../anchors.mjs';

const data = JSON.parse(fs.readFileSync(process.argv[2] || new URL('../data/latest.json', import.meta.url)));
if (data.generatedAt !== '2026-12-05T20:47:59Z') throw new Error('Use the frozen snapshot specified in reports/2026-12-05-scenario-audit.md.');
const samples = 30000;
const base = { '2026_17_KC_LAC': 'KC', '2026_18_LV_KC': 'KC', '2026_15_DEN_LV': 'LV' };
const scenarios = [
  { name: 'Chiefs beat Chargers and Raiders; Raiders beat Broncos', picks: { ...base } },
  { name: 'Same three picks, plus Broncos beat Bills', picks: { ...base, '2026_16_BUF_DEN': 'DEN' } },
  { name: 'Same three picks, plus Bills beat Broncos', picks: { ...base, '2026_16_BUF_DEN': 'BUF' } },
];
const teamById = new Map(data.teams.map(t => [t.id, t]));
const ownGames = team => data.games.filter(g => g.home === team || g.away === team);
const winner = g => g.homeScore === g.awayScore ? 'tie' : g.homeScore > g.awayScore ? g.home : g.away;
const units = (team, result) => result === 'tie' ? 1 : result === team ? 2 : 0;
const isDivision = (team, g) => {
  const a = teamById.get(team), b = teamById.get(g.home === team ? g.away : g.home);
  return a.conference === b.conference && a.division === b.division;
};
function record(team, filter = () => true) {
  const games = ownGames(team).filter(g => g.status === 'final' && filter(g));
  return { wins: games.filter(g => winner(g) === team).length,
    losses: games.filter(g => winner(g) !== team && winner(g) !== 'tie').length,
    ties: games.filter(g => winner(g) === 'tie').length };
}
function finalUnits(team, picks) {
  // Exact polynomial convolution: one coefficient for every possible half-win total.
  // P(W)=(1-t)*p, P(T)=t, P(L)=(1-t)*(1-p); forced results have mass 1.
  let distribution = new Map([[0, 1]]);
  for (const g of ownGames(team)) {
    const result = g.status === 'final' ? winner(g) : picks[g.id];
    const tie = g.tieProbability ?? data.model.tieProbability;
    const p = g.home === team ? g.homeWinProbability : 1 - g.homeWinProbability;
    const branches = result ? [[units(team, result), 1]] : [[2, (1-tie)*p], [1, tie], [0, (1-tie)*(1-p)]];
    const next = new Map();
    for (const [total, weight] of distribution) for (const [u, probability] of branches) {
      next.set(total + u, (next.get(total + u) || 0) + weight * probability);
    }
    distribution = next;
  }
  return [...distribution].sort((a, b) => a[0] - b[0]);
}
const results = [];
for (const scenario of scenarios) {
  // KC and DEN split head-to-head. The three common picks fix KC at 5-1 in
  // the division while DEN can finish no better than 4-2. KC therefore wins
  // every equal final record. KC has >=11 wins; LV can reach only 9, LAC only 6.
  // No future KC-DEN game remains, so these two distributions are independent.
  const denDistribution = finalUnits('DEN', scenario.picks), kcDistribution = finalUnits('KC', scenario.picks);
  const exactDen = denDistribution.reduce((p, [denUnits, weight]) => p + weight * kcDistribution.reduce((q, [kcUnits, w]) => q + (denUnits > kcUnits ? w : 0), 0), 0);
  const raw = createSimulator(data, { picks: scenario.picks, seed: 20261205, focusTeam: 'DEN', trackImpacts: false }).run(samples);
  const projected = projectResult(data, raw, { picks: scenario.picks, baseline: raw, focusTeam: 'DEN' });
  const comparisons = ['DEN', 'KC', 'LV', 'LAC'].map(id => {
    const exact = id === 'DEN' ? exactDen : id === 'KC' ? 1-exactDen : 0;
    const r = raw.teams.find(t => t.id === id), p = projected.teams.find(t => t.id === id);
    return { team: id, exact, simulated: r.division, displayed: p.division,
      errorPercentagePoints: (r.division-exact)*100,
      approximate95PercentMonteCarloMargin: 1.96*Math.sqrt(exact*(1-exact)/samples)*100,
      source: p.estimates?.division?.source };
  });
  const row = { ...scenario, pickedGames: Object.entries(scenario.picks).map(([id, result]) => {
    const g = data.games.find(g => g.id === id);
    return { week: g.week, matchup: `${g.away} at ${g.home}`, winner: result };
  }), samples, exactFormula: 'P(DEN division) = sum P(DEN final half-win units=d) * P(KC final half-win units=k), over d>k',
    denDistribution, kcDistribution, comparisons };
  results.push(row);
}
const report = { snapshot: data.generatedAt, records: Object.fromEntries(['KC','DEN','LV','LAC'].map(id => [id, record(id)])),
  initialDivisionRecords: Object.fromEntries(['KC','DEN'].map(id => [id, record(id, g => isDivision(id, g))])),
  rationale: 'KC and DEN split head-to-head. Background picks fix KC 5-1 in division; DEN at most 4-2. KC wins all equal final records. LV and LAC cannot catch KC. Independent game probability convolution includes ties.', results };
console.log(JSON.stringify(report, null, 2));
