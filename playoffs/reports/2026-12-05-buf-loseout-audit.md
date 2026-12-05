# Bills lose-out division forecast audit

**Finding:** the game model gives Buffalo about **75%** to win the AFC East after
six selected losses. The displayed **12%** came from the subsequent market-prior
adjustment, not the engine's records or division tiebreaker.

## Inputs and independent check

Audited snapshot: `playoffs/data/latest.json`, generated **2026-12-05T20:18:30Z**,
at commit `5937555e5d0af1490b788cf5179498595b0db845`.

Buffalo is 10–1 and finishes 10–7 in this scenario. New England is 6–5; the selected
Week 13 Buffalo loss makes New England 7–5. The Patriots already won their Week 4
meeting 29–26, so they would sweep Buffalo. The Jets can reach at most nine wins and
Miami at most seven, leaving only Buffalo and New England in contention.

[NFL rules](https://www.nfl.com/standings/tie-breaking-procedures) count a tie as
half a win; head-to-head decides an otherwise tied two-team division race.

New England therefore wins the division if its last five games produce at least
three wins, or the equivalent with ties: `2 * wins + ties >= 6`.

| Remaining Patriots game | Win chance, excluding ties | Input |
| --- | ---: | --- |
| Week 14 vs. Minnesota | 28% | Kalshi |
| Week 15 at Kansas City | 16% | Futures-fitted ratings |
| Week 16 at New York Jets | 39% | Futures-fitted ratings |
| Week 17 vs. Denver | 30% | Futures-fitted ratings |
| Week 18 vs. Miami | 74% | Futures-fitted ratings |

Convolving these five W/L/T probabilities gives **75% Buffalo / 25% New England**.
Enumerating all **243** combinations through `rankSeason` agrees with the independent
threshold in every case. A separate **20,000-season** run gives the following raw
Buffalo results; rounding is for display only:

| Objective | Raw simulation |
| --- | ---: |
| Win division | 75% |
| Make playoffs | 99% |
| No. 1 seed | 0% sampled |
| Win Super Bowl | 8% |

The sampled zero alone is not a mathematical certificate.

The screenshot was then reproduced at **500,000 seasons** with the same frozen
snapshot and random seed. The old projection reported **12%** division odds; the
corrected calculation reported **75%** using the **exact same simulated seasons**.
The corrected AFC East division probabilities sum to 100%.

## Cause and correction

The previous conditional calculation reweighted each team's terminal seed/title cells
by its fitted market prior divided by its unpicked model distribution. A rare model
baseline tail could receive a large weight. This changed conditional season odds after
the game simulation without making the corresponding changes to game inputs. Because
the adjustment operated separately for each team, it also lost cross-team consistency:
the old 20,000-sample projected AFC East division probabilities summed to about **40.1%**,
although exactly one team must win it. The raw simulated total was 100%.

The strongest driver was Buffalo's No. 6 seed quote (bid 1%, ask 2%). That seed
occurred only four times in the 20,000-season unpicked reference. Forcing its fitted
baseline probability up to the bid floor then gave the corresponding lose-out seasons
roughly 33–37 times their original weight. Removing only that quote moved the old
conditional division forecast from about 15% to 76%, identifying the source of the
distortion. Removing individual quotes is not the fix: the independent per-team
adjustment itself must not be applied to hypothetical scenarios.

The corrected conditional forecast uses the raw game simulation, including accepted
futures-fitted ratings for unquoted matchups, with no terminal market-prior reweighting.
Current direct futures remain visible when no results are selected. Hypothetical
changes compare with the raw unpicked model baseline, so a difference between that
model and a direct quote is not attributed to a selected result.

This audit identifies incompatible marginal inputs and a conditional-model defect.
It does **not** establish that the underlying quotes were stale or illiquid.

## Reproduce

From the repository root, extract the audited snapshot and run this small check. It
does not require refreshing the feeds or running a test suite.

```sh
git show 5937555e5d0af1490b788cf5179498595b0db845:playoffs/data/latest.json > /tmp/buf-loseout-snapshot.json
node --input-type=module <<'JS'
import fs from 'node:fs';
import { createSimulator, rankSeason } from './playoffs/engine.mjs';

const data = JSON.parse(fs.readFileSync('/tmp/buf-loseout-snapshot.json'));
const future = data.games.filter(game => game.status !== 'final');
const involves = (game, team) => [game.home, game.away].includes(team);
const opponent = (game, team) => game.home === team ? game.away : game.home;
const picks = Object.fromEntries(future.filter(game => involves(game, 'BUF'))
  .map(game => [game.id, opponent(game, 'BUF')]));
const neGames = future.filter(game => involves(game, 'NE') && !picks[game.id]);

let units = [1];
for (const game of neGames) {
  const win = game.home === 'NE' ? game.homeWinProbability : 1 - game.homeWinProbability;
  const tie = game.tieProbability;
  const next = Array(units.length + 2).fill(0);
  units.forEach((mass, score) => {
    next[score] += mass * (1 - win) * (1 - tie);
    next[score + 1] += mass * tie;
    next[score + 2] += mass * win * (1 - tie);
  });
  units = next;
}
console.log('Exact BUF division', units.slice(0, 6).reduce((a, b) => a + b, 0));
console.log('Exact NE division', units.slice(6).reduce((a, b) => a + b, 0));

// Other games cannot affect this division result; fix them for enumeration.
const complete = Object.fromEntries(future.map(game => [game.id, game.home]));
Object.assign(complete, picks);
let mismatches = 0;
for (let mask = 0; mask < 3 ** neGames.length; mask++) {
  let code = mask, score = 0;
  for (const game of neGames) {
    const result = code % 3;
    code = Math.floor(code / 3);
    score += result;
    complete[game.id] = result === 2 ? 'NE'
      : result === 1 ? 'tie' : opponent(game, 'NE');
  }
  const actual = rankSeason(data, complete).divisions['AFC East'][0];
  if (actual !== (score >= 6 ? 'NE' : 'BUF')) mismatches++;
}
console.log('Enumerated cases / mismatches', 3 ** neGames.length, mismatches);

const raw = createSimulator(data, {
  picks, focusTeam: 'BUF', seed: 20261205, trackImpacts: false,
}).run(20000);
console.log('Raw BUF', raw.teams.find(team => team.id === 'BUF'));
JS
```

Numeric reference output, retained here for reproducibility:

```text
Exact BUF division probability: 0.7481678099107031  (74.8168%)
Exact NE division probability:  0.25183219008929714 (25.1832%)
Tie probability per unpicked game: 0.003357113
Enumerated cases: 243; mismatches: 0
Raw BUF, N=20000, seed=20261205:
  division=0.74535; playoff=0.9916; bye=0; champion=0.0833
Raw NE division=0.25465; MIA=0; NYJ=0

Same snapshot, N=500000, seed=20261205:
  old projected BUF division=0.12271248414919943
  corrected BUF division=0.74868
  old projected BUF playoff=0.9988257361442436
  corrected BUF playoff=0.992424
  old projected BUF seed6=0.8581689545919091
  corrected BUF seed6=0.12688
  corrected AFC East division total=1
```
