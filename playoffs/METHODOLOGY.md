# NFL playoff simulator: model and data notes

This is an independent market-based forecast and scenario explorer. Game picks are
conditions imposed on simulated seasons. They do not change the underlying estimate of
team strength. The forecast does not claim to reproduce the New York Times' model, Ben
Baldwin's fitted ratings, or Inpredictable's published playoff probabilities.

## Data used

| Input | Source | Use |
| --- | --- | --- |
| Full schedule, posted moneylines, spreads, totals, neutral sites, rest | [nflverse games.csv](https://raw.githubusercontent.com/nflverse/nfldata/master/data/games.csv) | All 272 regular-season matchups; available market prices |
| Completion status and final scores | [ESPN public scoreboard](https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=2026&seasontype=2&limit=1000) | Require `status.type.completed === true` before a score is locked |
| Current points-based team strength | [Inpredictable NFL betting-market rankings](https://stats.inpredictable.com/rankings/nfl.php) | Price future games without posted market odds |
| Optional recent sportsbook moneylines | [The Odds API](https://the-odds-api.com/) | Replace same-event probabilities when `ODDS_API_KEY` is configured |
| Existing model calibration | [eliminator/calibration.json](../eliminator/calibration.json) | Home field, spread-to-win scale, and rest effects |

The builder uses Python's standard library. It publishes one JSON snapshot, so the browser
does not expose an API key or depend on third-party cross-origin requests.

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

## Market probabilities

The builder uses the following priority for each game:

1. A matching optional Odds API event, with complete two-sided moneylines dated within
   six hours of retrieval. Each bookmaker is normalized independently; the normalized
   probabilities are averaged across books. Opponents and kickoff must match, and the
   event must not have started. Old, one-sided, mismatched, or three-way markets are skipped.
2. Two-sided moneylines in the nflverse snapshot, normalized to remove the bookmaker margin.
3. The posted nflverse home margin, converted to a win probability.
4. Inpredictable team ratings plus venue and rest; if that feed is unavailable or stale,
   our explicitly labelled fit to nflverse market spreads supplies the ratings instead.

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
stable and reproducible for the same data and settings. The game-impact panel estimates
the followed team's chance of its selected goal (playoffs, division, top seed, or title)
among simulations where either side wins. It is
an estimate conditional on that outcome, not a separate prediction of the game's winner.
Rare branches have fewer observations and consequently more sampling noise.

For `N` independent simulated seasons, a displayed probability `p` has Monte Carlo
standard error approximately `sqrt(p * (1 - p) / N)`. At 20,000 seasons, the worst-case
standard error is about 0.35 percentage points (roughly ±0.69 percentage points for a
95% sampling interval). This quantifies simulation noise only; uncertainty in ratings,
data, injuries, and model assumptions can be larger.

## Reproduce and validate

```bash
python playoffs/build.py
python -m unittest discover -s playoffs/tests -p 'test_*.py' -v
node --test playoffs/tests/*.test.mjs
```

`--season` and `--output` allow explicit season/output selection. `ODDS_API_KEY` is optional
and must remain a GitHub Actions secret or local environment variable. Request errors are
redacted to avoid logging query strings containing that key. Default operation requires
no paid data subscription or browser account.
