#!/usr/bin/env node
/** Concrete December 5 Buffalo picks, checked by independent W/L/T convolution.
 * Usage: node playoffs/audit/picked-games.mjs [frozen-snapshot.json] > audit.json
 * This uses the 10–1 BUF / 6–5 NE snapshot described in the audit report.
 */
import fs from 'node:fs';
import {createSimulator} from '../engine.mjs';
import {projectResult,estimateFor} from '../anchors.mjs';
import {formatPercent} from '../format.mjs';
const data=JSON.parse(fs.readFileSync(process.argv[2] || new URL('../data/latest.json',import.meta.url)));
const records=Object.fromEntries(data.teams.map(t=>[t.id,{wins:0,losses:0,ties:0}]));
for(const g of data.games.filter(g=>g.status==='final')) {
 const margin=g.homeScore-g.awayScore;
 records[g.home][margin>0?'wins':margin<0?'losses':'ties']++;
 records[g.away][margin<0?'wins':margin>0?'losses':'ties']++;
}
if(data.season!==2026 || records.BUF.wins!==10 || records.BUF.losses!==1 || records.BUF.ties!==0
 || records.NE.wins!==6 || records.NE.losses!==5 || records.NE.ties!==0)
 throw new Error('Use the frozen December 5 snapshot specified in reports/2026-12-05-scenario-audit.md.');
const future=data.games.filter(g=>g.status!=='final');
const opp=(g,t)=>g.home===t?g.away:g.home;
const lossPicks=Object.fromEntries(future.filter(g=>[g.home,g.away].includes('BUF')).map(g=>[g.id,opp(g,'BUF')]));
const neGames=future.filter(g=>[g.home,g.away].includes('NE')&&!lossPicks[g.id]);
const scenarios=[
 ['BUF lose out',{}],
 ['BUF lose out; NE beats MIN',{'2026_14_MIN_NE':'NE'}],
 ['BUF lose out; NE beats MIN and KC',{'2026_14_MIN_NE':'NE','2026_15_NE_KC':'NE'}],
 ['BUF lose out; NE loses to MIN and KC',{'2026_14_MIN_NE':'MIN','2026_15_NE_KC':'KC'}],
 ['BUF lose out; NE beats MIN, KC and NYJ',{'2026_14_MIN_NE':'NE','2026_15_NE_KC':'NE','2026_16_NE_NYJ':'NE'}],
 ['BUF lose out; NE loses to MIN, KC and NYJ',{'2026_14_MIN_NE':'MIN','2026_15_NE_KC':'KC','2026_16_NE_NYJ':'NYJ'}],
 ['BUF lose out; NE beats MIN and KC, ties NYJ and DEN, loses MIA',{'2026_14_MIN_NE':'NE','2026_15_NE_KC':'NE','2026_16_NE_NYJ':'tie','2026_17_DEN_NE':'tie','2026_18_MIA_NE':'MIA'}],
];
const output={snapshotGeneratedAt:data.generatedAt,samplesPerScenario:50000,neGames:neGames.map(g=>({week:g.week,opponent:opp(g,'NE'),win:(g.home==='NE'?g.homeWinProbability:1-g.homeWinProbability)*(1-g.tieProbability),tie:g.tieProbability,source:g.probabilitySource})),scenarios:[]};
for(const [name,extra] of scenarios){
 const picks={...lossPicks,...extra};
 let mass=[1];
 for(const g of neGames){
  const p=g.home==='NE'?g.homeWinProbability:1-g.homeWinProbability,t=g.tieProbability;
  const forced=picks[g.id],probs=forced?[Number(forced===opp(g,'NE')),Number(forced==='tie'),Number(forced==='NE')]:[(1-p)*(1-t),t,p*(1-t)];
  const next=Array(mass.length+2).fill(0);
  mass.forEach((m,i)=>probs.forEach((q,j)=>next[i+j]+=m*q));mass=next;
 }
 const exact=mass.slice(0,6).reduce((a,b)=>a+b,0);
 const raw=createSimulator(data,{picks,seed:20261205,focusTeam:'BUF',trackImpacts:false}).run(output.samplesPerScenario);
 const projected=projectResult(data,raw,{picks,focusTeam:'BUF'});
 const buf=projected.teams.find(t=>t.id==='BUF'),ne=projected.teams.find(t=>t.id==='NE');
 const estimate=estimateFor(buf,'division',raw.iterations);
 const row={name,picks,exactBUFDivision:exact,simulatedBUFDivision:buf.division,displayedPercent:formatPercent(buf.division,{samples:raw.iterations,exact:estimate.exact,interval:estimate.interval}),divisionSource:estimateFor(buf,'division',raw.iterations).source,interval:estimateFor(buf,'division',raw.iterations).interval,neDivision:ne.division,bufPlayoff:buf.playoff,bufBye:buf.bye,differencePercentagePoints:100*(buf.division-exact)};
 output.scenarios.push(row);
}
console.log(JSON.stringify(output,null,2));
