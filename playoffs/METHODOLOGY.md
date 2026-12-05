# NFL playoff simulator: model and data notes

This is an independent market-based forecast and scenario explorer. Game picks are
conditions imposed on simulated seasons. They do not change the underlying estimate of
team strength. The forecast does not claim to reproduce the New York Times' model, Ben
Baldwin's fitted ratings, or Inpredictable's published playoff probabilities.

## Data used

| Input | Source | Use |
| --- | --- | --- |
| Preferred prices for all quoted remaining games | [Kalshi public NFL game markets](https://external-api.kalshi.com/trade-api/v2/markets?series_ticker=KXNFLGAME&status=open&limit=1000) | NFL game-winner bid/ask prices, including future weeks and in-progress games |
| Full schedule, posted moneylines, spreads, totals, neutral sites, rest | [nflverse games.csv](https://raw.githubusercontent.com/nflverse/nfldata/master/data/games.csv) | All 272 regular-season matchups; available market prices |
| Completion status and final scores | [ESPN public scoreboard](https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=2026&seasontype=2&limit=1000) | Require `status.type.completed === true` before a score is locked |
| In-progress win probability, score and clock | [ESPN game summary](https://site.api.espn.com/apis/site/v2/sports/football/nfl/summary?event=401873096) | Latest valid play-based probability for each live game |
| Current points-based team strength | [Inpredictable NFL betting-market rankings](https://stats.inpredictable.com/rankings/nfl.php) | Price future games without posted market odds |
| Optional recent sportsbook moneylines | [The Odds API](https://the-odds-api.com/) | Replace same-event probabilities when `ODDS_API_KEY` is configured |
| Existing model calibration | [eliminator/calibration.json](../eliminator/calibration.json) | Home field, spread-to-win scale, and rest effects |

The builder uses Python's standard library. The pregame model is a published JSON
snapshot with no browser credentials. Kalshi prices are also refreshed through a public
data branch. ESPN's cross-origin scoreboard and summary responses provide game state and
fallback live probabilities. These updates are additional feeds rather than a requirement
for loading the saved baseline.

### Freshness and validation

`generatedAt` / `asOf` identify when the snapshot was assembled. Each source also carries
its retrieval time, source-provided as-of date where available, and status. Retrieval time
is not a claim that every underlying betting quote changed at that time. In particular,
nflverse does not supply a timestamp for each individual moneyline/spread, so those games'
`probabilityAsOf` is `null` and their descriptions state that the quote time is unknown.
The [nflverse data schedule](https://nflreadr.nflverse.com/articles/nflverse_data_schedule.html)
documents its game/schedule refresh process.

The schedule must contain all 32 teams and exactly 272 unique regular-season games, with
17 games per team and no duplicate appearances within a week. Historical seasons before
the 17-game format are not accepted as the simulated season. Only confirmed final games
carry final scores; a live scoreboard's numeric score does not make a game final. A past
game without an available completion-status match aborts the refresh. A feed still showing
an unfinished game more than eight hours after scheduled kickoff produces a visible
warning, since postponement or a delayed feed are both possible.

Inpredictable's date is parsed from the page, checked against the requested season, and
must be no more than three calendar days old. All 32 teams must be present, and the page's
aggregate games played must be within 16 games of the verified schedule. This catches a
page that still shows the prior season despite having a newly retrieved response.

An unavailable or invalid schedule/status feed fails the build. A refresh that would
remove a previously confirmed final also fails. A complete snapshot is written to a
temporary file and atomically replaces `data/latest.json` only after validation; failure
keeps the last good artifact and its original timestamps. The site's age notice therefore
continues to age during an upstream outage.

`kickoffTbd` identifies unannounced kickoff times; the timestamp retained for sorting must
not be displayed as a confirmed kickoff in that case. Week 18 games outside the current
scoreboard calendar are conservatively marked TBD.

### Live updates in an open page

Kalshi quotes take priority for every supported game, including later weeks. The page
also checks the ESPN scoreboard and, for in-progress games, the game summary's
`winprobability` array. The latest valid row provides `homeWinPercentage`,
`tiePercentage` and `playId`; the probability fields are fractions, despite their names.
Matching plays in `drives.previous[].plays` or `drives.current.plays` provide the play's
clock and wall-clock timestamp. The scoreboard/header supplies the current score,
period and completion status. Opponents, season and event identity are checked before
an update can affect a game. ESPN event IDs are also retained in the published snapshot.

While visible, the page requests active-game updates about every 30 seconds and uses a
slower idle interval. It pauses polling when hidden and checks again when visible.
Requests are bounded and do not overlap indefinitely. The timestamp for retrieving the
feed is distinct from the timestamp of the probability's underlying play. A successful
HTTP response does not by itself prove that the upstream play data advanced.

For an ESPN row with home probability `h` and tie probability `t`, the engine receives:

```text
homeWinProbability = h / (1 - t)
tieProbability = t
P(home) = h; P(away) = 1 - h - t; P(tie) = t
```

This preserves ESPN's probability mass with the engine's conditional-on-no-tie
convention when a usable fresh Kalshi quote is unavailable. ESPN's live model is not a
live sportsbook quote or an update to Inpredictable team strength. User-picked results
still override sampled outcomes in the scenario. Kalshi's different tie-payout
conversion is described below.

ESPN's reported tie probabilities are a limitation: in the inspected 2025 Green Bay–Dallas
tie ([event 401772921](https://site.api.espn.com/apis/site/v2/sports/football/nfl/summary?event=401772921)),
the final probability row reported home 0.5 and tie 0, although the confirmed final score
was 40–40. A reported zero tie probability must not be interpreted as a calibrated claim
that a tie is impossible. The live model preserves the supplied mass rather than adding
an unrelated pregame tie rate. **Confirmed completion and scores always determine the
actual result**, including a tie; a probability of zero or one never marks a game final.

Changed game probabilities or confirmed results invalidate simulation accumulators and
cached scenario estimates. Clock-only or retrieval-time updates do not trigger needless
recalculation. Main picks survive live updates until a confirmed final supersedes them.
If the feed is unavailable, the last valid estimate remains visible with delayed/stale
status; a live game with no usable play probability explicitly retains a pregame estimate.
The market snapshot's assembly date remains separate from the live update date. This is
periodic best-effort polling, and source delays or public endpoint changes can limit it.

During development, the public scoreboard and summary endpoints returned
`Access-Control-Allow-Origin: *`, allowing the static Pages site to request them without
a proxy or a browser API key. Their short cache lifetime is suitable for polling; the
separate ESPN core probability endpoint had a much longer cache and is not used for live
updates. No live NFL game was in progress at the time of the initial transport check;
in-progress, stale-feed and final-result transitions are covered with explicit fixtures.

## Market probabilities

The builder uses the following priority for each game:

1. A matching Kalshi full-game winner contract with a valid bid and ask. This preference
   applies to every remaining week, not just games being played today.
2. A matching optional Odds API event, with complete two-sided moneylines dated within
   six hours of retrieval. Each bookmaker is normalized independently; the normalized
   probabilities are averaged across books. Opponents and kickoff must match, and the
   event must not have started. Old, one-sided, mismatched, or three-way markets are skipped.
3. Two-sided moneylines in the nflverse snapshot, normalized to remove the bookmaker margin.
4. The posted nflverse home margin, converted to a win probability.
5. Inpredictable team ratings plus venue and rest; if that feed is unavailable or stale,
   our explicitly labelled fit to nflverse market spreads supplies the ratings instead.

### Kalshi prices, ties and publication

The `KXNFLGAME` series supplies full-game winner contracts. Matching checks the Eastern
calendar date, away/home team abbreviations, contract type and rule wording. Team aliases
such as Rams `LA`/`LAR` and Jaguars `JAX`/`JAC` are normalized. Ambiguous events, unrelated
strikes, closed contracts, missing or crossed quotes and empty books are rejected. Valid
wide bid/ask spreads remain usable and are disclosed. A separate hypothetical tie strike
would change the settlement structure and requires a different adapter; it is not silently
interpreted as a supported two-team event.

Each valid team's expected-payout estimate is the midpoint of its YES bid and ask. If
both team contracts are quoted, their midpoints are normalized to sum to one. If only
one supported team contract has a usable quote, its complement supplies the opponent's
expected payout and that inference is identified. Old last-trade prices are not substituted
for missing current books.

Kalshi's [NFL game contract terms](https://assets.kalshi.com/contract_terms/FOOTBALLGAMEWIN.pdf)
and the inspected markets' own rules specify a $0.50 payout to each team contract when
the game ends tied. A price `q` therefore estimates `P(win) + 0.5 * P(tie)`, rather than
identifying an outright win probability by itself. The two quoted team prices cannot
identify tie probability separately. With the model's stated tie estimate `t`, conversion is:

```text
t = min(assumed_tie_probability, 2*q, 2*(1-q))
P(home win) = q - t/2
P(away win) = 1 - q - t/2
homeWinProbability = (q - t/2) / (1-t)
```

The cap keeps all outcome probabilities feasible near price boundaries. The assumed tie
mass comes from ESPN's live field when available, otherwise from the existing game/model
tie estimate. This is an explicit modeling assumption, especially given ESPN's zero-tie
limitation. Kalshi contract prices still contain bid/ask and market uncertainty; calling
them preferred inputs is not a claim of guaranteed forecasting accuracy.

The [official market schema](https://docs.kalshi.com/api-reference/market/get-market)
distinguishes `updated_time`, a non-trading metadata update, from quotes. Neither that
field nor a last-trade timestamp is used as the age of a resting order. The exported
`capturedAt` / `source.fetchedAt` identify when public books were observed. A reported
upstream cache age is subtracted conservatively. The page says **checked/observed**, not
that all quotes changed then.

In the inspected production endpoints, anonymous server requests succeeded while requests
carrying the Pages site's Origin returned 403. The application therefore uses a legitimate
server-side publisher through GitHub Actions; it neither exposes credentials nor spoofs
another site's Origin. The **live-odds** branch contains only public `kalshi.json` and its
README. Its commits do not rebuild Pages or alter the application branch. The publisher
appends commits without force-pushing, and refuses a pre-existing branch containing
unrelated files.

During regular-season months, a run is requested every five minutes. In schedule-based
game windows, one standard runner stays active for up to 5.5 hours and observes/publishes
books roughly every 30 seconds; outside those windows it publishes once. GitHub scheduling,
REST caching and CDN propagation can add delay. The browser polls the public raw file with
a time-bucket URL and checks the actual observation timestamp. Freshness limits are two
minutes for games in progress and 15 minutes for scheduled games. A missing or aged feed
retains a scheduled game's last known Kalshi estimate with a stale label; a fresh publication
confirming that its market is no longer usable can restore the saved pregame fallback.
Live games prefer fresh ESPN probabilities when Kalshi is unavailable. Actual final scores
remain authoritative regardless of market settlement or quoted probability.

The probability source and a readable description are included on every game. A total
from the same schedule is retained as `totalPoints`; when absent, this field is the mean
total from the preceding five completed seasons. It is not a claim that an unquoted game
has a sportsbook total, and the present simulator does not fabricate future scores from it.

For an American price `a`, the raw implied probability is:

```text
q(a) = -a / (100 - a), a < 0
q(a) = 100 / (100 + a), a > 0
p_home = q(home_moneyline) / (q(home_moneyline) + q(away_moneyline))
```

For example, home -150 / away +130 becomes approximately 57.98%, rather than taking the
home team's unadjusted 60% as its fair win chance. This is the same multiplicative
normalization already used by the repository's eliminator.

nflverse's `spread_line` is positive when the home team is favored, which is the opposite
sign from a sportsbook label such as “BUF -3.” The model uses `homeMargin` throughout to
avoid that sign ambiguity:

```text
home_margin = rating_home - rating_away
              + home_field_points * (not neutral_site)
              + rest_points_per_day * clamp(home_rest - away_rest, -7, 7)
p_home = normal_cdf(home_margin / spread_sigma)
```

The inherited calibration has `home_field_points = 1.6068027215`,
`rest_points_per_day = 0.1400035356`, and `spread_sigma = 11.5705282307`. These are the
repository's existing fitted values; this addition does not present them as a newly
validated playoff model. The scale is a smooth probability approximation and does not
explicitly model football's key point margins. For games with both a moneyline and a
spread, the moneyline sets the win probability and the posted spread is retained as
descriptive margin information.

### Inpredictable ratings and fallback

Inpredictable's [published methodology](https://www.inpredictable.com/p/methodology.html)
describes extracting team ratings from point spreads with linear regression, weighting
recent NFL lines by `1 / (weeks_ago + 0.4)`. Its GPF gives a team's points advantage over a
generic opponent. We use the visible GPF column, ignoring hidden sparkline data.

The current 32-team mean is subtracted for simulation and consistency with the existing
eliminator; the page's ratings table shows the original published GPF. This cannot change
a rating difference or any game probability. The source's
mean need not be exactly zero, for example after quarterback adjustments. Both values are
preserved: `teams[].sourceRating` is the published GPF;
`teams[].rating = sourceRating - model.ratingCenteringOffset`. The December 5, 2026
snapshot's offset was -1.1 points: Buffalo's published +5.8 becomes +6.9 relative to the
current league mean. This is recentering, not an extra Buffalo adjustment.

If Inpredictable cannot be used, the fallback minimizes:

```text
sum_game weight_game * (posted_home_margin
                       - home_field - rest_effect
                       - rating_home + rating_away)^2
  + 0.25 * sum_team rating_team^2

weight_game = 1 / (max(0, current_week - game_week) + 0.4)
```

The small ridge term shrinks otherwise weakly identified ratings toward average. The
solution is centered to zero. A fallback needs at least 32 priced games and coverage of
every team; otherwise the refresh fails instead of inventing league-average ratings.
Its line count, residual error, recency rule, and penalty are recorded in `model.marketFit`.
The source is called `market-fit`, never Inpredictable, and the reason for fallback is
included in the warnings. This is our fallback using their broad modeling idea, not a
reimplementation of all of their adjustments.

## What we took from Ben Baldwin's work

Ben Baldwin's [Twitter/X account](https://x.com/benbbaldwin) and current
[RBSDM site](https://rbsdm.com/) emphasize market-implied team strength, future schedule
strength, and the change in playoff probability conditional on a game's result. Those
are useful design choices: team strength should price unplayed matchups, and a scenario
explorer should show which external results actually matter to the team being followed.

The current RBSDM application was inspected on December 5, 2026. Its ratings explanation
says that team strength is calibrated to Kalshi markets and expressed as the probability
of defeating an average opponent on a neutral field. The public
[ratings response](https://rbsdm.com/api/playoff-sim/ratings) contains fitted and
market-implied season outcomes side by side; its
[simulator metadata](https://rbsdm.com/api/playoff-sim/meta) identifies the fitted Elo-scale
ratings and home advantage. These primary resources substantiate the approach beyond a
screenshot or reposted social chart. We did not inspect or reproduce his private fitting
code, and do not claim that GPF/game-moneyline projections are his Kalshi-calibrated model.

Our implementation starts from the sources already available in this repository:
direct prices for quoted games and Inpredictable for the remainder. Fitting all team
strengths jointly to playoff/division/title futures would be a separate model extension.
Futures are coupled by the schedule and seeding rules; substituting a sportsbook's
individual playoff percentages for a coherent game simulation would not supply valid
conditional scenario probabilities.

The [nflseedR market-ratings example](https://nflseedr.com/articles/nflsim2.html) is another
primary reference for the general workflow: provide market-informed strengths, retain
known results, simulate missing games, and aggregate season outcomes. Our browser engine
is independent JavaScript so GitHub Pages needs no running R or Python service.

## Simulation, ties, and interpretation

Each simulation retains confirmed results, applies the user's picks, and samples the
remaining games. Games use fixed snapshot probabilities; shared future injuries, latent
team-strength changes, and late-season decisions to rest starters are not sampled.
Current quoted prices can contain those expectations, but an unquoted future game does
not receive an invented injury or rest-of-starters adjustment. Selecting a hypothetical
win conditions the schedule and standings; it does not automatically upgrade that team's
rating for subsequent games.

Two-way football moneylines usually treat a tie as a push. Accordingly,
`homeWinProbability` is conditional on the game not ending tied. A separate constant
regular-season tie probability is estimated from completed 2017–2025 games in the
downloaded historical schedule (8 ties / 2,383 games in the initial snapshot, about 0.336%).
The sample starts with the shorter-overtime era and excludes the season being projected:

```text
P(tie)      = t
P(home win) = (1 - t) * homeWinProbability
P(away win) = (1 - t) * (1 - homeWinProbability)
```

This league-wide historical rate is an explicit approximation, not a calibrated function
of spread or current overtime rules. Users can also force a tie. Postseason games cannot
end tied.

Seeding follows [NFL criteria](https://www.nfl.com/standings/tie-breaking-procedures)
through strength of schedule; deeper unresolved ties use a reported, reproducible random
order. The implementation applies known scoring criteria when the entire relevant
season is final. It does not manufacture missing touchdown counts or use current point
differentials as if they were final future-season totals. `deepTiebreakRate` reports how
often the fallback occurred. This limitation matters when a scenario hinges on an unusual
deep tie, so the site does not call sampled 0% or 100% an official elimination or clinch.

The playoff bracket is simulated from each season's seeds, with the top seed's bye,
re-seeding, home-field advantage before the Super Bowl, and a neutral Super Bowl. Future
postseason matchups use the same snapshot team strengths; no nonexistent postseason
moneyline is labelled a market quote.

Simulation draws are seeded and aligned across scenario changes. That makes comparisons
stable and reproducible for the same data and settings. Regular-season games are sampled
independently at their snapshot probabilities. This assumption makes directly fixing
selected results and simulating every other game a valid conditional calculation within
this model. A path of unlikely upsets still receives the entire requested sample count.
No simulated seasons are discarded just because they failed to match that path.

### Adaptive precision and continued sampling

The main scenario starts with 20,000 simulated seasons. The worker yields between batches
and keeps the accumulator, so pausing and resuming does not repeat completed work. Auto
selects a relevant objective from the followed team's current scenario; users can select
playoffs, division, No. 1 seed, or championship themselves. Automatic sampling targets
the selected objective, not a guarantee that every displayed team or objective has the
same precision.

| Mode | Nominal 95% interval radius target | Automatic maximum | Rare-outcome target |
| --- | --- | --- | --- |
| Auto | 0.2 percentage points | 500,000 seasons | 100 observations of the less common outcome |
| High | 0.1 percentage points | 1,000,000 seasons | 400 observations of the less common outcome |

Intervals use the Wilson score method. Their maximum distance from the estimate,
including asymmetry near zero or one, is compared with the radius target. A probability
below 1% or above 99% also seeks the rare-outcome count. When there are zero minority
observations, Auto instead seeks a bound within 0.01 percentage points of the boundary;
High seeks 0.002 percentage points. Those finite stopping rules avoid trying forever to
prove that an event is impossible. The automatic maximum can be reached before every
target is met, which the interface reports. Run more increases the requested cumulative
sample count and can go beyond the automatic maximum.

Zero and all-success estimates are displayed using the interval's probability bound,
with enough digits to keep rare outcomes visible. A reported bound is still a statistical
estimate, not an exact elimination or clinching proof. The baseline is retained across
scenario changes, and baseline snapshots at matching sample counts support comparisons.
Difference intervals use each side's actual count and conservative joint marginal bounds,
without assuming that the aligned simulations are independent of each other.

These are **nominal sampling intervals**, not formal anytime-valid confidence sequences.
Adaptive stopping and examining many teams or branches can change their repeated-use
coverage. They quantify simulation noise under the fixed model; they do not quantify
uncertainty in ratings, future injuries, data quality or other model assumptions.

### Weekly and team leverage

For a game and objective, leverage is:

```text
P(objective | team wins, other selected results)
  - P(objective | team loses, other selected results)
```

The chart labels both endpoints and expresses their difference in percentage points.
Every endpoint is computed by forcing its result and running a separate full conditional
sample. Both branches use aligned random draws for the other games. The win/loss chart
does not treat a tie as a loss; ties remain part of the simulation of other unselected
games. In each forecast refresh, all remaining games receive 20,000 samples per winner
branch. The saved charts include each participating team's playoff, division, No. 1 seed
and championship estimates, interval bounds and sample counts.

The compact cache is keyed to the simulation inputs, effective selected outcomes,
random seed and model version. Team ratings and division assignments, ordered game
probabilities and final scores, venue and model parameters all affect the key. Display
metadata such as a fresh retrieval timestamp or the running game clock does not. The
browser uses it only for the matching unmodified forecast. Changing any selected results
or material live probabilities requests fresh conditional branches for the
displayed games. Refinement continues those accumulators. Weekly and team views can be
exported as SVG or PNG.

The separate rooting guide first groups the main scenario's samples by each other game's
winner. Those quick cohorts can be small for a very unlikely winner, so their actual
counts and intervals matter. Refine replaces them with full directly forced branches;
it does not keep filtering an inadequate cohort.

### Branching team paths

The tree follows the selected team's unfinished, unlocked games in schedule order. It
starts from the main scenario's selected results, which remain fixed. The root's path
probability is 100% **conditional on those starting assumptions**. Each new branch uses
the game's unconditional win/loss/tie probability above, including its tie mass. With
fixed independent game probabilities, a node's cumulative path probability is the product
of its branch probabilities. It describes how likely that sequence is under the model;
the playoff or seed probabilities inside the node describe what follows if it happens.

Every node gets its own complete conditional sample, even for a path with a tiny
probability. The bottom of each node reports the No. 1 seed probability and the most
likely overall seed outcome across seeds 1–7 and missing the playoffs. This is the mode
of the seed distribution, not an average seed. A path can be applied back to the main
scenario for a full league comparison.

The phone interface opens one part of the tree at a time, retaining visible ancestors
and computing new children on demand. This avoids materializing every possible sequence
of an early season's 17 remaining games. A bounded cache retains recent node accumulators;
if a node is evicted and later reopened, its sample count accurately starts again. If tie
branches are hidden, the interface identifies their omitted probability rather than
renormalizing wins and losses to sum to 100%.

For `N` independent simulated seasons, a displayed probability `p` has Monte Carlo
standard error approximately `sqrt(p * (1 - p) / N)`. At 20,000 seasons, the worst-case
standard error is about 0.35 percentage points (roughly ±0.69 percentage points for a
95% sampling interval). This quantifies simulation noise only; uncertainty in ratings,
data, injuries, and model assumptions can be larger.

## Reproduce and validate

```bash
python playoffs/build.py
node playoffs/build-leverage.mjs --samples 20000
python -m unittest discover -s playoffs/tests -p 'test_*.py' -v
node --test playoffs/tests/*.test.mjs
```

`--season` and `--output` allow explicit season/output selection. `ODDS_API_KEY` is optional
and must remain a GitHub Actions secret or local environment variable. Request errors are
redacted to avoid logging query strings containing that key. Default operation requires
no paid data subscription or browser account.
