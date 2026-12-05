# Picked-game scenario audit — December 5, 2026

## What was checked

Specific remaining games were picked, then the displayed probability calculation
was compared with a separate calculation of what the remaining results must do.
The independent calculations include ties. They do not use the simulator's
standings implementation to decide the expected answer.

The frozen input is `playoffs/data/latest.json` at commit
`77e16094dbc68037c80da4ddc22b0f9f9c866841`, generated **2026-12-05T20:47:59Z**.
Holding this input fixed prevents changing market feeds from obscuring a logic
comparison. It has 180 completed games and 92 remaining games; 28 remaining
games use moneylines and 64 use ratings. These are checks of the calculation
under those inputs, not evidence that the inputs predict future games perfectly.

## Buffalo loses out: change the Patriots' results

Every row first picks Buffalo to lose all six remaining games: at New England,
at Green Bay, vs. Chicago, at Denver, at Miami, and vs. the Jets. Buffalo finishes
10–7. New England's selected win over Buffalo takes it to 7–5 and completes a
head-to-head sweep. The Jets and Dolphins cannot reach ten wins.

New England therefore wins the division with at least three wins from its final
five games, counting ties as half-wins. The exact threshold is
`2 * wins + ties >= 6`. Buffalo wins below that threshold.

| Additional picks | Independent BUF division chance | Simulator, 50,000 seasons | Correct display |
| --- | ---: | ---: | ---: |
| Leave all five Patriots games open | 75.3524% | 75.212% | 75% |
| NE beats Minnesota | 49.0267% | 48.900% | 49% |
| NE beats Minnesota and Kansas City | 12.0670% | 12.090% | 12% |
| NE loses to Minnesota and Kansas City | 91.9776% | 91.826% | 92% |
| NE beats Minnesota, Kansas City and the Jets | 0%, mathematically | 0% | 0% |
| NE loses to Minnesota, Kansas City and the Jets | 100%, mathematically | 100% | 100% |
| NE beats Minnesota/Kansas City, ties Jets/Denver, loses to Miami | 0%, mathematically | 0% | 0% |

The nontrivial differences are at most **0.152 percentage points**, within the
reported sampling intervals. Buffalo's and New England's simulated division
chances sum to 100% in every case.

The 12% figure is plausible **after also forcing the Patriots to beat both
Minnesota and Kansas City**. It is not plausible for Buffalo losing out alone
under these game inputs. That distinction reproduces the original smell test
with actual selected games.

For the last row, New England finishes 9–6–2, the same winning percentage as
Buffalo's 10–7. The head-to-head sweep gives New England the division. This
checks the half-win treatment of ties at the exact boundary.

### Independent calculation

For each unpicked New England game, assign probability to a loss (zero units),
tie (one unit), and win (two units). A selected result puts all probability on
its corresponding unit count. Convolve those five small distributions, then
sum counts below six units for Buffalo's division probability. The unpicked
New England win probabilities, including the small tie allowance, round to:

| Week | Patriots game | Win probability |
| --- | --- | ---: |
| 14 | vs. Minnesota | 29% |
| 15 | at Kansas City | 16% |
| 16 | at New York Jets | 38% |
| 17 | vs. Denver | 29% |
| 18 | vs. Miami | 73% |

## Buffalo wins: distinguish the division from the No. 1 seed

| Buffalo picks | Final record | Division | No. 1 seed | Independent reason |
| --- | --- | ---: | ---: | --- |
| Win all six games | 16–1 | 100% | 100% | Every other AFC club can reach at most 14 wins. |
| Lose any one game, win the other five | 15–2 | 100% | 100% | All six choices of the loss still finish above every AFC rival's maximum. |
| Beat NE and GB, lose CHI/DEN/MIA/NYJ | 12–5 | 100% | 1% estimated | NE can reach only 11 wins; other AFC divisions can still finish above Buffalo. |

The first two rows have exact certificates, not merely 100% of sampled seasons.
The third row's 20,000-season No. 1 seed estimate was 1.33%. A complete set of
results where Buffalo takes the No. 1 seed at 12–5 was found, as was one where
Jacksonville takes it at 14–3. Thus zero and 100% would both be wrong there; the
separate check establishes feasibility, not an independently exact 1.33% value.

## Chiefs–Broncos race: check a different division

First select three games:

- Week 15: Las Vegas beats Denver.
- Week 17: Kansas City beats the Chargers.
- Week 18: Kansas City beats Las Vegas.

Kansas City then has at least 11 wins and a final 5–1 division record. Las Vegas
and the Chargers cannot catch it. Denver can reach at most 4–2 in the division;
Kansas City and Denver have already split head-to-head. Kansas City therefore
wins any tie in final overall record. Denver must finish strictly above it.
There is no remaining KC–DEN game, so their remaining win/tie totals can be
convolved independently and compared directly.

| Additional Week 16 pick | Independent DEN division chance | Simulator, 30,000 seasons | Whole-percent display |
| --- | ---: | ---: | ---: |
| Leave Buffalo at Denver open | 6.1063% | 5.9567% | 6% |
| Denver beats Buffalo | 11.9739% | 11.6867% | 12% |
| Buffalo beats Denver | 1.2582% | 1.3033% | 1% |

The largest difference is **0.288 percentage points**, within its approximate
95% Monte Carlo margin. Kansas City receives the complementary probability;
Las Vegas and the Chargers are mathematically eliminated from the division.

## Bugs found and corrected

### A guaranteed division winner did not always eliminate its rivals

With Buffalo losing out and New England beating Minnesota, Kansas City and the
Jets, New England is guaranteed the division. Its worst finish is 10–7 with the
head-to-head sweep. The clinch layer correctly proved New England's division
win but did not propagate that fact to Buffalo: its elimination check required
a rival's strictly better record. Buffalo consequently displayed **<1%** from a
zero-success simulation instead of a mathematically certified **0%**.

The correction makes a proven division winner rule out every other club in that
division. It also certifies the affected top-four seeds and No. 1 seed as
impossible. The reverse scenario—New England losing those three games—continues
to show Buffalo mathematically clinched at 100%.

### A cached tree could retain the wrong objective after the picks changed

The saved unpicked Buffalo branches favor No. 1 seed as the relevant goal. After
six selected Buffalo losses, division is the relevant race. Loading the saved
branches previously locked their fallback goal before the current scenario's
game impacts could select division.

The cached goal is now provisional until the first completed current-scenario
sample. That sample selects the most relevant goal once per set of inputs;
later simulation progress or cache loading cannot make it jump around.

### A deeper tiebreak in one conference hid settled outcomes in the other

For a fully picked season, a single unresolved deep tiebreak prevented exact
standings certificates for both conferences. The engine now records which
conference actually used that fallback. Fully determined qualification and
seeds in the other conference can be certified. The affected conference stays
conservative because its unresolved division order can affect other seeds.

### A failed data refresh could discard scheduled Kalshi game quotes

The browser retained the last known scheduled Kalshi quote on an outage, but
the snapshot writer retained only futures. Replaying the observed failed
refresh found 28 scheduled Kalshi quotes replaced with fallback moneylines.

The writer now preserves matching scheduled-game quotes only when the Kalshi
game feed fails. It keeps the original observation times and marks them stale.
Season, game, team, event, date, status and probability checks prevent reuse for
a different matchup or a live/final game. Fresh quotes or a valid fresh
publication that withdraws the market still take precedence. The offline replay
retained all 28 original probabilities and timestamps without changing data files.

## Reproduce the Buffalo picks

These are small manual audit commands, independent of the full test suite:

```sh
git show 77e16094dbc68037c80da4ddc22b0f9f9c866841:playoffs/data/latest.json > /tmp/picked-game-snapshot.json
node playoffs/audit/picked-games.mjs /tmp/picked-game-snapshot.json > /tmp/buffalo-picked-game-audit.json
node playoffs/audit/afc-west-picks.mjs /tmp/picked-game-snapshot.json > /tmp/afc-west-picked-game-audit.json
```

The script emits every selected game, the exact convolution, the simulator
probability, the estimate's source and interval, and the actual percentage
formatter output. Full-precision audit numbers are retained here for repeatability;
the page continues to show whole percentages.

Before these concrete spot checks, broader checks found no contradiction in
15,744 cached comparisons of changing one own-team loss to a win, or in a
bounded exhaustive check of clinch certificates against 9,720 fully specified
late-season completions. Those checks supplement the explicit scenarios above;
they do not establish that every possible NFL scenario has been verified.

The [NFL tiebreaking procedures](https://www.nfl.com/standings/tie-breaking-procedures)
are the rule reference. The earlier
[Bills lose-out audit](2026-12-05-buf-loseout-audit.md) documents the separate
conditional market-reweighting bug that caused the original 12% screenshot.
