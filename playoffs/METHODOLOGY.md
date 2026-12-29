# NFL playoff simulator: model and data notes

This is an independent market-based forecast and scenario explorer. Direct game prices,
season futures, and market-based team ratings inform the same forecast. An offline fit
adjusts unquoted games and postseason strength. The simulator then fits the two
No. 1 seed races together and fits one set of postseason strengths for the whole
league. Every team view uses these same probabilities. The No. 1 seed forecast uses
the share of simulations in which the team earns the bye, both before and after picks.
Other futures show available prices before picks, with a per-team joint fit for missing prices. User picks
condition the game simulation without terminal outcome reweighting and do not
automatically change team strength. The forecast does not claim to
reproduce the New York Times' model, Ben Baldwin's private fitting code, or Inpredictable's
published playoff probabilities.

## Data used

| Input | Source | Use |
| --- | --- | --- |
| Pregame moneylines | [VegasInsider](https://www.vegasinsider.com/nfl/odds/las-vegas/) and [SportsLine](https://www.sportsline.com/nfl/odds/) | DraftKings and FanDuel full-game winner prices |
| Exchange prices for regular-season games | [Kalshi public NFL game markets](https://external-api.kalshi.com/trade-api/v2/markets?series_ticker=KXNFLGAME&status=open&limit=1000) | NFL game-winner bid/ask prices, including future weeks and in-progress games |
| Season outcomes and seeding | [Kalshi public futures markets](https://external-api.kalshi.com/trade-api/v2/markets?series_ticker=KXSB&status=open&limit=1000) | Super Bowl, conference, division, playoff qualification, exact seeds and seed thresholds |
| Additional AFC and NFC No. 1 seed prices | [Polymarket](https://polymarket.com/event/pro-football-2026-27-afc-1-seed) | Exchange bid/ask prices for each conference's top regular-season seed |
| Full schedule, posted moneylines, spreads, totals, neutral sites, rest | [nflverse games.csv](https://raw.githubusercontent.com/nflverse/nfldata/master/data/games.csv) | All 272 regular-season matchups; available market prices |
| Completion status and final scores | [ESPN public scoreboard](https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=2026&seasontype=2&limit=1000) | Require `status.type.completed === true` before a score is locked |
| Regular-season in-progress win probability, score and clock | [ESPN game summary](https://site.api.espn.com/apis/site/v2/sports/football/nfl/summary?event=401873096) | Latest valid play-based probability for each live game |
| Postseason field and games | ESPN [standings](https://site.api.espn.com/apis/v2/sports/football/nfl/standings) and [scoreboard](https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard) | Final seeds, playoff scores and available DraftKings and FanDuel pregame moneylines for the bracket picker |
| Current points-based team strength | [Inpredictable NFL betting-market rankings](https://stats.inpredictable.com/rankings/nfl.php) | Price future games without posted market odds |
| Optional recent sportsbook moneylines | [The Odds API](https://the-odds-api.com/) | Replace same-event probabilities when `ODDS_API_KEY` is configured |
| Existing model calibration | [eliminator/calibration.json](../eliminator/calibration.json) | Home field, spread-to-win scale, and rest effects |

The builder uses Python's standard library; the offline rating fit and chart generation
use Node. The pregame model is a published JSON snapshot with no browser credentials.
Kalshi prices are also refreshed through a public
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

The page combines pregame exchange and sportsbook lines. Kalshi takes priority once a game is in progress. The page
also checks the ESPN scoreboard and, for in-progress games, the game summary's
`winprobability` array. The latest valid row provides `homeWinPercentage`,
`tiePercentage` and `playId`; the probability fields are fractions, despite their names.
Matching plays in `drives.previous[].plays` or `drives.current.plays` provide the play's
clock and wall-clock timestamp. The scoreboard/header supplies the current score,
period and completion status. Opponents, season and event identity are checked before
an update can affect a game. ESPN event IDs are also retained in the published snapshot.

While visible, the page requests active-game updates about every 30 seconds and checks
every five minutes otherwise. It pauses polling when hidden and checks again when visible
or when the browser reports that its network connection has returned.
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

Both the baseline build and the browser use [the same calculation](game-books.mjs).

1. Before kickoff, average the available win probabilities from Kalshi, DraftKings
   and FanDuel with one vote per source. Each probability excludes ties. Kalshi’s
   half-payout adjustment and the two-sided moneyline formula are described below.
   Once play starts, only the in-game sources above apply.
2. A matching optional Odds API event, with complete two-sided moneylines dated within
   six hours of retrieval. Each bookmaker is normalized independently; the normalized
   probabilities are averaged across books. Opponents and kickoff must match, and the
   event must not have started. Old, one-sided, mismatched, or three-way markets are skipped.
3. Two-sided moneylines in the nflverse snapshot, normalized to remove the bookmaker margin.
4. The posted nflverse home margin, converted to a win probability.
5. Inpredictable team ratings plus venue and rest; if that feed is unavailable or stale,
   our explicitly labelled fit to nflverse market spreads supplies the starting ratings.
   The later futures calibration can adjust only these unquoted rating-based games and
   postseason strengths. It never changes a direct moneyline/spread input or a final result.

### Sportsbook game prices

The [collector](game_books.py) checks the full-game moneyline board for every
remaining week with confirmed kickoffs. SportsLine fills missing DraftKings
or FanDuel quotes on VegasInsider. Both sides must come from one book and
match the scheduled teams and Eastern date. We reject duplicates, invalid prices,
unconfirmed kickoffs, games already underway and pairs whose implied probabilities
sum outside 100–115%. The upper bound is a data quality check.

The public feed refreshes the boards about every five minutes. Each quote expires
after 15 minutes. The timestamp reflects the board observation adjusted for reported
cache age. The books do not supply a last-change time here. A refresh replaces
the earlier prices and recomputes the average from its components. The two
sportsbooks contribute only to games. No. 1 seed markets remain limited to
Kalshi and Polymarket. Pregame prices describe the matchup before earlier games
are decided. They do not establish separate odds for every lineup scenario.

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

During regular-season months, a run is requested every five minutes. One standard runner
stays active for up to 5.5 hours, then explicitly dispatches its successor while season
games remain; cron is a fallback rather than the only handoff. A deployment replaces the
running collector with the new version. Kalshi game and dedicated No. 1 seed books refresh
roughly every 30 seconds in schedule-based game windows and every five minutes otherwise.
The full futures collection, including the other No. 1 seed sources, refreshes every five minutes. Kalshi requests are sequential and
paced, with the No. 1 seed family first. A rate-limit response stops the remaining batch.
Failure delays increase exponentially up to 15 minutes and honor longer upstream retry
hints. Independently successful game/futures observations still publish. GitHub scheduling,
REST caching and CDN propagation can add delay. The browser polls the public raw file with
a time-bucket URL and checks the actual observation timestamp. Freshness limits are two
minutes for games in progress and 15 minutes for scheduled games. A missing or aged feed
retains a scheduled game's last known Kalshi estimate with a stale label; a fresh publication
confirming that its market is no longer usable can restore the saved pregame fallback.
Live games prefer fresh ESPN probabilities when Kalshi is unavailable. Futures observations
have a 15-minute freshness target; retained older futures carry an explicit stale label
and do not trigger a new offline rating fit. Actual final scores
remain authoritative regardless of market settlement or quoted probability.

Partial futures publications identify successfully completed families in `completedSeries`,
with each family's source observation clock. Missing contracts can be removed only by a
complete fresh observation of their family. Failed or unrequested families retain their
previous quotes and timestamps. An older collection or contract cannot roll a newer quote
back. The browser also periodically reconciles newer complete season snapshots, including
ratings and overdue final results, without replacing newer local observations or removing
valid hypothetical picks. Timestamp-only changes preserve accumulated simulation samples.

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

For example, home -150 / away +130 becomes approximately 58%, while the home team's
unadjusted implied chance is 60%. This is the same multiplicative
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

The current 32-team mean is subtracted for the initial simulation ratings and consistency
with the existing eliminator. This centering alone cannot change a rating difference or
any game probability. The source's
mean need not be exactly zero, for example after quarterback adjustments. Both values are
preserved: `teams[].sourceRating` is the published GPF and, after the futures fitting pass,
`teams[].baseRating = sourceRating - model.ratingCenteringOffset`.
The simulation uses `teams[].rating = baseRating + fitted_offset`; an unaccepted fit has
zero offsets. The December 5, 2026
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

## Hosting the conference championship

For each simulated conference bracket, `hostConferenceCount` increments for the higher
seed of the two surviving teams after the divisional round. Dividing by the number of
valid seasons gives `hostConference`. The hosting counter consumes no random draw and
does not change any existing simulated result. The site reports this percentage on the
main summary, including conditional scenarios.

The event requires reaching the conference title game and hosting it. The No. 1 seed
first has to win its divisional-round game. A lower seed can host if it advances and
higher seeds lose; the No. 7 seed cannot host. This follows the NFL’s championship
[site-priority rule](https://static.clubs.nfl.com/image/upload/patriots/fvc6qgwyqlztq1muztpi.pdf#page=11).

Hosting is not encoded in the existing seed × conference-winner × Super Bowl-winner
joint cells. It is kept as a separate model estimate with a Wilson sampling interval,
using the market-informed game inputs. The currently ingested Kalshi contracts have no
exact conference-hosting event, so no conference-winner, seed, or other hosting quote
is substituted. A missing hosting field in an older raw cache is unavailable rather
than zero; the main worker supplies the new count in fresh simulations. Playoff
elimination or a mathematically fixed No. 7 seed certifies hosting at exactly zero.

## Season futures and conditional forecasts

### Contract coverage and price convention

The importer validates the team's identity, season, conference/division where applicable,
binary payout, trading window, rule wording, and book. Most futures use the championship
year: an event ending in `-27` describes the **2026 season**, whose title game occurs in
2027. The dedicated `KXNFL1SEED` family instead uses the regular-season year after the
conference: `AFC26` and `NFC26`. Long administrative close dates are not used to infer the season.

| Series | Event/strike convention | Objective |
| --- | --- | --- |
| `KXSB` | `KXSB-27-BUF` | Buffalo wins the Super Bowl |
| `KXNFLPLAYOFF` | `KXNFLPLAYOFF-27-BUF` | Buffalo qualifies for the playoffs |
| `KXNFLAFCCHAMP`, `KXNFLNFCCHAMP` | Conference event, team strike | Wins the conference championship |
| `KXNFLAFCEAST` and the other seven division series | Division event, team strike | Wins the division |
| `KXNFL1SEED` | `KXNFL1SEED-AFC26-BUF` | Buffalo is the AFC No. 1 seed |
| `KXNFLSEED` | `KXNFLSEED-27AFC2-BUF` | Buffalo is exactly the AFC No. 2 seed |
| `KXNFLSEEDOU` | `KXNFLSEEDOU-27-BUF2` | Buffalo is the No. 2 seed or better |

The [dedicated No. 1 seed market](https://kalshi.com/markets/kxnfl1seed/pro-football-afc-1-seed/kxnfl1seed-afc26)
supplies Kalshi's contribution to the first-round-bye market average. It is a separate family from `KXNFLSEED`,
so querying only the numbered-seed series would miss it. The simulator uses the
average to fit game probabilities and shows it for comparison. Other seed and
threshold markets can supply direct prices or help infer missing estimates.

Kalshi futures use binary one-dollar Yes payouts, so their prices do not receive the individual
game's half-tie-payout conversion. The forecast uses the current YES bid/ask midpoint and
retains both ends of the range. Kalshi's own
[Super Bowl odds explanation](https://kalshi.com/nfl/super-bowl-odds) describes midpoint
prices for tight books and sometimes last trades for wide books. This implementation
consistently uses the available book: the market response's last price lacks a reliable
trade timestamp, and stale trades must not be presented as a current quote. A wide book
is labelled rather than silently replaced by its last trade.

Near-boundary one-sided books can still supply useful bounds. A 99-cent bid with no ask
below the one-dollar payout gives a range from 99 cents to one dollar; a zero bid with a
one-cent ask gives a range from zero to one cent. Their midpoint is explicitly labelled
`one_sided_boundary_midpoint`. A completely empty zero/one-dollar book is rejected, as
are crossed prices or missing non-boundary quotes. The raw last price is retained only
as reference data. Each normalized quote carries its own page observation time minus
that page's HTTP cache age; non-trading metadata never refreshes it.

**Direct baseline prices are not normalized across teams.** For example, the inspected
Buffalo championship book was 16/17 cents, giving a midpoint that displays as 17%.
At that observation the 32 championship midpoints summed to 105%. Renormalizing them
would change the price a user sees for Buffalo. The quote remains the quote; consistency
for conditional forecasts is handled separately below. A direct baseline quote has no
Monte Carlo sampling interval. Its book range, source, age and stale status are relevant
uncertainties, and they are not simulated successes and failures.

### Fitting team strength and unpriced games

[`calibrate.mjs`](calibrate.mjs) runs after `build.py` and before chart precomputation.
It fits centered team-rating offsets to the futures using **raw** season simulations.
The raw simulator does not overwrite outcomes with market quotes, so the fitter cannot
mistakenly optimize an already overwritten probability.

All confirmed final game objects and direct game quotes remain fixed. The fitter adjusts
only unquoted games labelled `rating` (or a previous `market-calibrated-rating` result)
and the team ratings used for hypothetical postseason matchups. Defensive checks also
lock retained moneyline/spread fields and direct pregame/live quotes. In the development
snapshot this meant 180 fixed finals, 28 fixed quoted games, and 64 inferred games.

Original inputs are preserved in `baseRating`, `baseMargin`, `baseHomeWinProbability`
and source metadata. Each run starts from those originals, not the previous fitted
values. For an unquoted game:

```text
new_home_margin = base_home_margin + offset_home - offset_away
new_home_win_probability = normal_cdf(new_home_margin / spread_sigma)
```

The base margin already includes venue and rest. Tie probability stays unchanged, and
the probability remains conditional on no tie. Original published GPF is retained
separately in `sourceRating`. Accepted inferred games identify their source as
`market-calibrated-rating`.

The inverse problem is underdetermined: several strength vectors can imply similar
season outcomes, and prices can conflict or describe expectations absent from a fixed
rating model. Offsets therefore sum to zero, are bounded within five points, and receive
a ridge penalty toward zero. The loss is:

```text
quote_loss = book_weight * distance(model_probability, [yes_bid, yes_ask])^2
book_weight = 1 / (1 + (bid_ask_spread / 0.04)^2)
market_loss = mean_family(mean_team(mean_quote(quote_loss)))
total_loss = market_loss + 0.00015 * mean_team(offset^2)
```

The quote distance is zero inside the bid/ask range. Wide books have less influence,
without an arbitrary exclusion threshold. Exact seed, cumulative seed and bye constraints
share one seeding family, so many overlapping seed contracts cannot overwhelm a team's
single playoff or title market. Missing families contribute no fabricated targets.

Optimization uses **simultaneous perturbation stochastic approximation (SPSA)**, following
[Spall's primary implementation paper](https://www.jhuapl.edu/spsa/PDF-SPSA/Spall_Implementation_of_the_Simultaneous.PDF)
and the [Johns Hopkins APL overview](https://www.jhuapl.edu/SPSA/PDF-SPSA/Spall_An_Overview.PDF).
Each update needs two raw model evaluations, independent of the number of teams.
Both perturbations use the same seeded random draws; training evaluations reuse that
reference draw set. The ridge gradient is calculated directly. Centering and bounds are
reapplied after every update, and a late-iteration average is considered alongside the
best evaluated candidate.

| Default setting | Value |
| --- | --- |
| SPSA updates | 60 |
| Seasons per training evaluation | 4,000 |
| Independent check, per candidate | 30,000 |
| Maximum absolute offset | 5 points |
| Maximum coordinate step | 0.4 points |
| Initial perturbation / gain | 0.7 points / 500 |
| Gain / perturbation decay exponents | 0.602 / 0.101 |
| Ridge coefficient on mean squared offsets | 0.00015 |
| Required regularized loss reduction | More than 3% and more than 0.00001, in both checks |

The independent check compares the original and candidate models with a second seed,
again using aligned draws for that pair. It checks that an apparent improvement survives
**Monte Carlo noise**, not that the forecast has been validated on future or historical
games. A failed materiality check, unavailable fresh futures, or explicitly stale retained
collection leaves the original ratings in place. A malformed input or file error cannot
partially replace the snapshot. `model.futuresCalibration` records settings, seeds,
per-family and total losses, offsets, quote counts, locked/inferred games, evaluation work,
and acceptance/fallback warnings. Repeated model evaluations reuse random draws; their
total work count is not the number of independent observations behind a forecast interval.

The bounded fit improves a shared model; it does not promise an exact match to every
market. Some individual families can worsen while the regularized combined loss improves.
Unpicked direct prices and inferred baseline estimates are handled separately below.

### Unpicked prices and inferred seed/title estimates

For each team, the raw simulator counts a small joint outcome space: missing the playoffs,
or seeds 1–7 crossed with three postseason stages (no conference title, conference title
without a Super Bowl win, Super Bowl champion). There are **22 valid cells stored in
24 slots**. The two slots for a non-playoff team winning a conference or Super Bowl are
structurally impossible and remain zero.

A half-count is added to each valid cell before fitting. This regularization prevents
zero finite-sample counts from erasing outcomes that the sample simply did not observe;
it is not a claim that every outcome is possible under every forced scenario. Let `b_j`
be this smoothed unpicked model distribution. The calibrated prior `q_j` minimizes
`KL(q || b)` subject to the following constraints.

The bye, exact No. 1 seed and No. 1 seed or better all describe the same event.
The fit holds that event at its raw simulated frequency, before smoothing, even
when the market quotes a different price. A mathematical proof takes precedence.
This keeps the first bar in the seed distribution aligned with the team summary
and conference standings.

The solver first attempts the other quoted midpoints exactly. If they conflict, it attempts
constraints within the bid/ask ranges. A range fit is labelled and records its deviations
from the midpoints; direct baseline quote readouts remain unchanged. If the ranges are
also infeasible or the solver cannot find a stable coherent fit, the affected team's
missing-price baseline estimates use the raw simulation model with a warning. The page
does not silently clip mutually inconsistent objectives into plausible-looking numbers.

Within the fitted distribution, seeds sum to playoff probability, division probability
is the sum of seeds 1–4, the bye is seed 1, and a Super Bowl winner is also a conference
champion and playoff qualifier. Separately displayed raw market prices may not satisfy all these
identities. **The displayed No. 1 seed probabilities sum to one per conference before
rounding.** Other estimates fitted separately for each team can differ in aggregate
from the league totals of 14 playoff berths, eight divisions, two conference titles
and one championship. The underlying raw NFL simulation enforces those totals.

The Scenario seed chart uses the modeled frequency of **each** seed and the
complement of the simulated playoff probability for Out. A mathematical certificate
takes precedence. This keeps every seed tied to the same league outcomes, even when
an unpicked playoff price in the summary differs from the sum of seeds 1–7.

### Hypothetical outcomes preserve the game model

Every scenario is simulated directly with its selected outcomes fixed. Remaining games
retain their input probabilities, including direct Kalshi quotes and the accepted
futures-fitted ratings for unquoted games. The resulting season outcomes are **not**
reweighted afterward to match unconditional season futures. Leverage endpoints, rooting
cohorts and path combinations use this same rule. It preserves the engine's league-wide
constraints and does not silently change opponents' remaining game odds.

This replaces the earlier per-team likelihood-ratio transport of a market prior. The
[December 5 Bills lose-out audit](reports/2026-12-05-buf-loseout-audit.md) found that it
turned a roughly 75% raw division forecast into roughly 12%, despite unchanged opponent
game inputs, and made independently projected division probabilities fail to sum to one.
Inconsistent marginal inputs and a rare baseline tail made that adjustment unstable;
additional simulations could not repair the underlying conditional model.

A market price and the unpicked game model can differ. No. 1 seed changes always
compare the scenario with the same model before picks, even if the original fit
matched the price exactly. Super Bowl changes use the market price for matched
fits. Otherwise the summary shows the unpicked model probability alongside the
direct quote and uses the model for the comparison.

### Combining No. 1 seed prices

[The market collector](seed_markets.py) matches the regular season, conference and
team. Winning the conference championship is a different event. Only the price
for finishing first in the conference enters this average.

Only Kalshi and [Polymarket](seed_polymarket.py) contribute prices. Each
exchange contributes the midpoint of its Yes bid and ask. [The averaging
code](seed-consensus.mjs) gives spreads up to 10¢ a weight of 1. A wider
spread gets 10¢ divided by its width, so a 20¢ spread gets half weight.
Spreads over 30¢ and one-sided quotes are excluded from the average.

The weighted sum divided by the total weight sets that team's target in the
league fit. The general futures fit combines the bid and ask bounds with the same
weights. If only one exchange qualifies, its price gets the full weight.

Each observation has a 15-minute lifetime in the average. A failed check preserves
the original clock, and a new book replaces the entire previous field. If only one
source qualifies, the UI names it. With no supplemental prices, the original
Kalshi fallback rules still apply, including labels for stale observations.
The Paths help panel and main source details show each contributor and its normalized weight.

### Dedicated No. 1 seed starting point

[The fitter](first-seed-fit.mjs) uses one target per quoted team across both
conferences. We use [spread width](quote-range.mjs) as a proxy for liquidity.
Both exchanges supply bid and ask prices, while comparable order sizes and
trading volumes are not always available. A spread over 2¢ leaves more than
one percentage point on either side of the midpoint. For those books, every
probability from bid through ask has zero error. Outside that interval, we
measure the gap to the nearest edge. Narrow books keep their midpoint target.
For a two-exchange average, the same weights apply to bids, asks and midpoints.
The resulting range is a model input, not a tradable two-exchange quote.

The fit can move inferred games and certain scheduled Kalshi games. A
[game with two valid contracts](game-range.mjs) must have more than 2¢ of
overlap between the home bid–ask interval and the complement of the away
interval. Both must contain the normalized starting price. The fit converts
the overlap to win chances excluding ties using the same half-payout as the
original quote. Every change must stay within both books, including on replay.
When a game also has sportsbook quotes, only the exchange component can move.
For a three-source average, the allowed range is one third as wide.
The game card labels such a change and shows the original midpoint. All other
direct prices, in-game estimates, team ratings, spreads, tie probabilities
and results stay fixed. Mathematical clinches and eliminations take priority.

[The engine](engine.mjs) counts one bye per conference in each of 20,000
simulated seasons. In a subset of up to 2,048 seasons it reverses each
adjustable game's winner while holding the other draws fixed. It records
who gains and loses each bye, including changes decided by tiebreakers.
An interconference game can affect both races. Tied games contribute zero.
The subset size decreases for large schedules to limit the number of reversals.

For a game with home win probability `p` excluding ties, the average signed
change in each team's bye indicator times `p × (1 − p)` approximates the
sensitivity to the home team's log odds. We use these sensitivities to solve
a regularized problem for all the games at once. We simulate 20,000 seasons
again to score each proposal. For the rated NFL schedule the score is

```
r = signed error to the accepted price or interval / max(half-spread, 0.005)
score = sum over markets of 2 × (sqrt(1 + r²) − 1)
      + sum over games of (change in home win log odds / rating error scale)²
```

The first term is a pseudo-Huber loss. It is approximately quadratic for
small gaps and grows linearly for large ones. This reduces the influence of
a conflicting futures quote when only a few games remain adjustable. The
second term measures how far each proposed game price moves compared with
typical disagreements between ratings and posted lines. The model estimates
that scale from games, independently of the No. 1 seed target.

[The scale calculation](first-seed.mjs) compares each fresh, directly priced
scheduled game before Week 18 with a simple rating prediction using home
field and the model's spread scale. It excludes Week 18 prices because those
can already reflect starter rest. We pool the squared log-odds differences
with 44 historical observations at a root mean square of 0.145, then take
the square root of the pooled mean. This keeps a reference when there are
few remaining lines. The historical sample is the last available fresh
pregame Kalshi price per game in Weeks 13–15 in the 2026 snapshots through
December 24 with Inpredictable ratings. The rating prediction is the normal
CDF of `(home rating − away rating + home field) / spread scale`,
with no home-field term at neutral venues. These observations estimate
disagreement between prices and ratings, not predictive accuracy.

We try up to five updates and try a half step if a full update fails to
improve the score. We keep the best result evaluated. There is no hard point
limit on changes to unquoted games.

Separate midpoints can sum to more than 100% in a conference. Even when they
sum to 100%, fixed game prices can prevent an exact match. Every simulated season
counts equally. For example, if Buffalo earns the bye in 15,165 of 20,000 seasons,
the forecast is 75.825%, displayed as 76%. A 71% market average would appear
alongside it. Scenario changes use the unrounded model estimate.

An independent 50,000-season run checks the fitted frequencies for sampling
noise. For a fitted probability `p` it flags differences larger than the
greater of 0.15 percentage points and
`3 × sqrt(p × (1 − p) × (1/20000 + 1/50000))` in probability units.
The gap to the original price is recorded separately.

The regularized NFL fit runs even when only one team has a price. For
inputs without an independent rating source or starter-rest model, the
fallback uses squared error and a unit log-odds scale. With one narrow seed
price and no flexible game lines, that fallback solves along the measured
sensitivity direction. The quoted team's own games share a common shift from
its perspective. The fitter checks the changes in bye counts when game draws
flip, choosing the smallest shift that achieves the target count when possible.
The only quote determines the team for this calculation in every view.

[The publisher](build-first-seed.mjs) saves one league plan and baseline in
`model.firstSeedProfiles`. [The browser](first-seed.mjs) verifies game inputs,
market targets, spreads used in the fit, and the simulation seed before reuse.
A change to a rival's quote can trigger a new fit in [the worker](worker.mjs).
For the single-price fallback the publisher also saves exact solutions within one
percentage point of the target to speed up small updates. Switching teams,
making picks or refreshing timestamps alone preserves the fitted inputs.
Earlier picks can still affect the chance of resting starters in Week 18.

### Super Bowl starting point

After fitting the regular season, [the title fitter](title-fit.mjs) collects
all fresh active two-sided Kalshi `KXSB` prices for the championship year.
It uses the same rule for spreads over 2¢. A team inside the range needs no
direct adjustment and can still move when rivals change strength.
It uses the same 20,000 regular-season draws for everyone and saves the playoff
fields. Each proposed set of postseason rating changes replays those brackets,
including reseeding and the neutral-site Super Bowl. Each season has exactly
one champion. This step leaves regular-season odds and seeding unchanged.

A team cannot win more often than it qualifies. The fitter flags higher targets
as infeasible. If the remaining prices exhaust the championship probability
or every possible winner is quoted, it projects the targets onto the quoted
teams' original combined share by least squares, respecting qualification
limits. This leaves room for teams without prices. The displayed market
midpoints stay unchanged.

The fitter updates all quoted playoff strengths together using the log ratio
of desired to observed title counts, with a half-count correction for rare
outcomes. It tries up to 16 updates, reducing the step size when the squared
error fails to improve. With only one quote it solves directly for the smallest
postseason rating change that produces the target number of titles when possible.
There is no hard point limit.

A second 20,000-season sample checks distances to each accepted interval or
midpoint against a tolerance based on the midpoint `p`. This tolerance is
the greater of 0.15 percentage points and `3 × sqrt(2 × p × (1 − p) / 20000)`
in probability units. The check is diagnostic. Every view uses the same
postseason strengths across all picks until the underlying inputs change.

### Sampling uncertainty

Conditional probabilities and the unpicked No. 1 seed forecast are unweighted sample
frequencies and use Wilson intervals with their actual sample counts. Direct baseline
prices have no Monte Carlo interval.
Missing-price baseline estimates inferred through the joint fit retain a
multinomial/Dirichlet delta approximation and separately reported effective information.
Difference intervals use conservative marginal bounds; they do not assume that aligned
baseline and scenario draws are independent.

These intervals describe calculation noise under fixed game inputs and model assumptions.
They exclude book uncertainty, future strength changes and model misspecification, and
are not anytime-valid confidence sequences. More samples cannot make an observed market
quote more precise.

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

Our implementation starts from direct prices for quoted games and Inpredictable for the
remainder, then fits bounded strength offsets to the available futures. Futures are
coupled by the schedule and seeding rules; their marginal prices alone do not identify
conditional scenario odds. The raw season engine supplies hypothetical forecasts, while
unpicked direct prices remain visible. This is our documented fit and approximation,
not a reproduction of Baldwin's private implementation.

The [nflseedR market-ratings example](https://nflseedr.com/articles/nflsim2.html) is another
primary reference for the general workflow: provide market-informed strengths, retain
known results, simulate missing games, and aggregate season outcomes. Our browser engine
is independent JavaScript so GitHub Pages needs no running R or Python service.

## Simulation, ties, and interpretation

Each simulation retains confirmed results, applies the user's picks, and samples the
remaining games. Picks never change the underlying team ratings. The model
does not simulate injuries or coaching decisions.

### Rest after clinching a first-round bye

For each unpriced Week 18 game, [the model](bye-rest.mjs) checks the standings
through Week 17 in that simulated season. A team qualifies if it would finish
first even with a loss and every rival winning. For a possible tie, the check
requires a head-to-head sweep over every possible co-leader. It conservatively
leaves more complex tiebreaks unresolved. It never looks ahead at a Week 18
pick or result to decide whether a team has clinched.

The [historical calibration](../eliminator/calibration.json) estimates that
teams with a bye secured closed 9.6 points below their ordinary rating in
the final regular-season week over 2011–2025. We convert the fitted win
probability to a margin with the inverse normal CDF and the model's spread
scale, deduct this average effect from the clinched team's margin, and
convert back to a win probability. This is a market-based proxy for reduced
starter usage. It does not predict a particular lineup. The team has already
secured the bye in these draws, so resting cannot lower its chance of earning
the bye. The rest adjustment never applies to posted game lines or changes tie chances.

The game card and Paths use 4,096 shared draws of earlier results to estimate
how often each side enters Week 18 with the bye secured, including earlier
choices on that path. They mix the two win probabilities using those
frequencies. The full simulator applies the adjustment separately within each
draw. A picked Week 18 result overrides the draw without changing earlier odds.

Two-way football moneylines usually treat a tie as a push. Accordingly,
`homeWinProbability` is conditional on the game not ending tied. A separate constant
regular-season tie probability is estimated from completed 2017–2025 games in the
downloaded historical schedule (8 ties / 2,383 games in the initial snapshot, less than 1%).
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
postseason matchups use the snapshot team strengths, including accepted futures-fitted
offsets; no nonexistent postseason moneyline is labelled a direct market quote.

Simulation draws are seeded and aligned across scenario changes. That makes comparisons
stable and reproducible for the same data and settings. The simulator draws regular-season results independently
until the final week, when a clinched bye can affect an unpriced matchup.
Picks impose results directly on the simulated schedule. A path of unlikely upsets still receives the entire requested sample count.
No simulated seasons are discarded just because they failed to match that path, and
terminal outcomes receive no additional market-prior weights.

### Playoff bracket picker

With seeds still open, [the picker](seed-fields.mjs) draws 20,000 full seasons
using the main simulator’s game inputs, random seed and forced regular-season
results. Each draw records both conferences together. A seed or Out lock retains
only draws satisfying every lock. [Postseason simulation](bracket-simulation.mjs)
then plays one bracket per draw using its original random numbers and reseeding
after each round.

- A side pick forces that side to win, whoever occupies it.
- A named winner keeps only draws in which the team reaches that game on
  either side, then forces its win regardless of the original result. Picking
  a later winner can therefore narrow earlier seed and matchup possibilities.

Every matching draw has equal weight. A team’s share of a slot counts appearances
on that side divided by all matching draws. Its chance of winning the game counts
wins over the same denominator. Each side’s occupancy sums to one before rounding.
Title odds include every matching field. The picker warns below 100 matches and
rejects an edit with zero matches. A missing combination may simply be rare.
The main simulator’s adaptive refinement does not expand this pool, so its seed
percentages can differ slightly even before any bracket picks.

**Draw one field** samples a matching season uniformly. For a drawn or settled
field, [the fixed bracket](bracket.mjs) enumerates the remaining conference
outcomes, weighting each open branch by its matchup probability. It combines
the two finalist distributions for the neutral Super Bowl. Picks and finals
advance winners with probability one. Changing an earlier winner clears picks
for matchups that no longer hold.

After all 272 regular-season games are final, [the ESPN reader](postseason.mjs)
validates 17-game records and seed order in both conferences. The simulator’s
ranking supplies a fallback. Playoff scores stay separate from regular-season
records. Confirmed finals override picks. For a scheduled matchup, the picker
removes the margin from each available pair of DraftKings or FanDuel moneylines
and averages the probabilities. Unpriced and in-progress games use the fitted pregame model.
Live scores do not adjust those chances.

The `#bracket` shortcut opens the picker. [Shared links](bracket-state.mjs)
preserve the scenario and bracket choices, including a drawn field. Opening a
link rechecks those choices against current results and recalculates the odds.

### Adaptive precision and continued sampling

The main scenario starts with 20,000 simulated seasons. Automatic sampling stops there
if the selected objective displays a direct market price or has a mathematical proof.
The No. 1 seed uses adaptive sampling even when a market price is available, unless
standings already settle the outcome. The worker yields between batches
and keeps the accumulator, so pausing and resuming does not repeat completed work. Auto
selects a relevant objective from the followed team's current scenario; users can select
playoffs, division, No. 1 seed, or championship themselves. Automatic sampling targets
the selected objective, not a guarantee that every displayed team or objective has the
same precision.

| Mode | Nominal 95% interval radius target | Automatic maximum | Rare-outcome target |
| --- | --- | --- | --- |
| Auto | 1/5 percentage point | 500,000 seasons | 100 observations of the less common outcome |
| More samples (`high`) | 1/10 percentage point | 1,000,000 seasons | 400 observations of the less common outcome |

Conditional model intervals use the Wilson score method. Their maximum distance from the estimate,
including asymmetry near zero or one, is compared with the radius target. A probability
below 1% or above 99% also seeks the rare-outcome count. When there are zero minority
observations, Auto instead seeks a bound within 1/100 of a percentage point of the boundary;
More samples seeks 1/500. Those finite stopping rules avoid trying forever to
prove that an event is impossible. The automatic maximum can be reached before every
target is met, which the interface reports. Run more increases the requested cumulative
sample count and can go beyond the automatic maximum.

Unpicked estimates inferred from the joint market fit use their supplied delta-method
interval and effective information, not the raw Wilson or minority-count rule. Automatic
refinement compares that interval with the selected mode's target and respects the same
maximum count.

Displayed percentages are whole numbers. Sampling intervals and their numerical targets
are not displayed in forecast cards, controls, tooltips, or chart exports. They remain
internal checks on simulation noise, not a measure of full forecast uncertainty. Small finite tails use
`<1%` / `>99%`; rare path likelihoods additionally use an approximate `1 in N` expression.
Full numeric precision is retained internally. These display choices are not exact
elimination or clinching proofs. The baseline is retained across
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
branch. The saved raw counts support each participating team's playoff, division, No. 1
seed and championship estimates, with Wilson intervals using the branch's actual sample
count. No unconditional market prior changes these hypothetical outcomes.

Version 2 of the compact cache stores raw joint counts for the branch outcomes and a
raw unpicked reference. It is keyed to the simulation inputs, effective selected outcomes,
random seed and model version. Team ratings and division assignments, ordered game
probabilities and final scores, venue and model parameters all affect the key. Display
metadata such as a fresh retrieval timestamp or the running game clock does not. A
change in any team's No. 1 or Super Bowl fit can change the simulation inputs.
Affected accumulators then restart. Accepted rating changes from a new offline fit
do change the raw simulation key. The browser uses the saved cache only for the
matching unmodified scenario. Changing any selected results
or material live probabilities requests fresh conditional branches for the
displayed games. Refinement continues those accumulators. Weekly and team views can be
exported as SVG or PNG.

The separate rooting guide first groups the main scenario's samples by each other game's
winner. Those quick cohorts can be small for a very unlikely winner, so their actual
counts and intervals matter. Refine replaces them with full directly forced branches;
it does not keep filtering an inadequate cohort.

### Branching team paths

Paths opens a full-screen tree that fits the phone width. With five or fewer games,
it starts at the left edge and branches right toward one column of results. With
six or more, Two sides spreads the first game's win and loss branches outward from
one center. Either layout can be chosen manually; picks and quote refreshes retain
that choice until the team or remaining-game count changes. One win/loss probability
pie per game sits in a compact strip. Tapping a game cycles Open → Win → Loss → Open.
A selected game becomes a solid green or red pie. Conflicting branches and complete
combinations remain visible in gray. Back preserves picks and restores the main page.

Only the complete branch endpoints display numerical percentages: their conditional
path chance and the chance at one consistent objective: playoffs,
division, or No. 1 seed. The objective uses the largest reliable current game swings
among those three goals, excluding championship odds. Available market estimates
inform the initial fallback before full simulation results arrive. A chosen goal
remains stable until the picks, model inputs, or numeric futures prices change.

The overall footer identifies the probability source. With no picks the No. 1 seed
footer uses the latest matching model estimate or a matching saved baseline. It
shows the market average or single exchange price alongside the forecast when
available. With picks it shows the scenario estimate and the model's chance
with all picks cleared.
The December 7 Bills–Packers audit motivated this fit: previously the market starting
number was about 58% but the game model started around 61%, producing about 71% after
a win and 48% after a loss. Fitting the unpriced games to the market changed the
conditional model itself, producing about 68% after a win and 44% after a loss in
the checked snapshot. The Packers game's quoted odds were unchanged.

Every complete combination is simulated with the same picks for **other teams'
games** held fixed, then all of the followed team's outcomes in that combination
imposed. Own-team row selections do not change the combination's conditional goal
estimate; they determine its compatibility and conditional path chance. Consequently,
game changes preserve accumulated branch samples. Incompatible endpoints show a zero path
chance and retain their goal estimates in gray as alternative scenarios. Tapping a
result traces its branch without changing picks; its estimate can be refined in Details.

For a compatible complete combination, the displayed **path chance given picks** is
the product of its **unpicked** game-outcome probabilities. Picked outcomes contribute
one. A conflict contributes zero. This handles nonconsecutive selections, such as
picking only Week 18, without filling in earlier weeks. With every game picked, the
one matching complete combination has conditional path probability one.

The calculation never divides by the probability of the selected sequence, so rare
or underflowing combinations of picks do not reduce precision. Log probabilities
preserve positive unpicked paths that underflow numerically. Selecting an outcome
with zero input probability is treated as an explicitly forced hypothetical scenario,
not as ordinary conditioning on an event of positive model probability. The helper
records those zero-probability picks separately.

Both path likelihood and simulated playoff outcomes use the same game inputs,
including any Week 18 adjustment based on earlier results. The latter also applies standings, tiebreakers and the postseason.
Marginal futures prices do not identify a global probability for each sequence. The
same external-game assumptions apply across all branches.

The binary tree omits ties. An open game's win and loss mass is not renormalized to
conceal the separate tie mass, so complete W/L combinations can sum to less than one.
Ties selected on the Scenario page remain selected and make all complete binary
combinations incompatible; tapping that row clears the tie. Ties are still sampled
for unforced games when calculating playoff outcomes.

Only complete terminal combinations need branch simulations; row pies and path
likelihoods are computed directly from game inputs. Every calculated combination
receives a full initial 20,000-sample conditional run, even when the sequence is very
unlikely. Compatible combinations and a selected card are queued first. Rendering
is capped at eight games (511 prefixes), with an explicit notice for longer schedules;
every remaining game stays editable, and incomplete boundaries are never presented
as complete final combinations. The six-game example retains all 127 prefixes and
64 terminal results. Layout changes preserve selections and accumulated estimates.
Five games use 32 endpoint rows in a single left-to-right tree. Two sides uses
32 endpoint rows on each side for six games; longer schedules can
scroll vertically while keeping the entire diagram within the phone width.
The work queue and accumulator cache are bounded. If an accumulator
is evicted, its count restarts honestly. Confirmed final results remain immutable,
and changed inputs refresh the view without replacing saved selections arbitrarily.

The snapshot workflow publishes raw results for every complete W/L path of teams
with eight or fewer remaining games. The browser validates their simulation-input
fingerprints, then reads the saved conditional frequencies and mathematical certificates
without starting branch workers. Own-team picks reuse the existing conditional paths.
Each team's terminal fingerprint excludes probability inputs for its unfinished games:
every complete leaf forces those outcomes, so changing their prices or tie probabilities
does not change its conditional forecast. A change in an unforced rival game can invalidate those samples.
The publisher uses the same fitted regular-season inputs for every team. The unpicked baseline still requires the full fingerprint and is discarded
when any simulation input changes.

A separate structural fingerprint permits saved forecasts to remain visible when only
unfinished game win probabilities or margins have changed elsewhere in the league.
These are explicitly marked as published forecasts with their original input timestamp;
they are not labeled as newly calculated estimates at the current prices. Game pies and
path likelihoods use the latest odds. No full set of branch simulations is started merely
to replace this dated preview. Changed results, ratings, live score state, tie probabilities,
or other-team picks do not qualify for this fallback. A newer publication replaces an
older preview even when both contain the same number of samples.

Displayed values are published after a complete initial run and remain steady during
unrelated background refinement. When a longer matching main simulation finishes,
the No. 1 seed footer and selected endpoint pick up the refined estimate.
Explicit refinement replaces the selected combination's
old value only when it finishes. The footer's overall probability includes ties:
it uses the saved baseline, a fully selected leaf, or a completed matching main
calculation. It does not approximate partial selections by averaging binary leaves
that omit future ties.

### Mathematical certainty

`clinch.mjs` uses completed results and forced selections independently of odds or
sample frequencies. It requires a complete 32-team, 17-game schedule and proves
outcomes using record bounds, wildcard bounds, and critical ties through the early
NFL head-to-head, division, common-game and conference criteria. Unresolved strength
or scoring tiebreaks remain unknown. Complete-season rankings supply certificates
only when no random deep-tiebreak fallback was required.

Proven outcomes have `source: mathematical` and `exact: true`; they display 100% or 0%
without a sampling interval. A finite all-success or all-failure simulation retains
its uncertainty. Hypothetical forecasts use raw counts without pseudocounts or market
reweighting. Mathematical certificates also take priority over baseline market
inference. A guaranteed No. 1 seed keeps seed 1 at exactly one and every other seed
at zero.

For an unweighted model estimate from `N` independent simulated seasons, standard error
is approximately `sqrt(p * (1 - p) / N)`. The worst-case standard error at 20,000 seasons
is roughly one-third of a percentage point. Unpicked baseline estimates inferred from
the market fit use the separate delta-method uncertainty described above. Model, data
and market uncertainty can be larger than either.

## Reproduce and validate

```bash
python playoffs/build.py
node playoffs/calibrate.mjs --snapshot playoffs/data/latest.json
node playoffs/build-first-seed.mjs --snapshot playoffs/data/latest.json
node playoffs/build-leverage.mjs --samples 20000
node playoffs/build-paths.mjs --samples 20000
python -m unittest discover -s playoffs/tests -p 'test_*.py' -v
node --test playoffs/tests/*.test.mjs
```

The builder's `--season` and `--output` allow explicit season/output selection. The fitter
accepts `--snapshot` and optional `--output`, `--steps`, `--samples`,
`--validation-samples`, `--seed`, `--validation-seed`, and `--max-offset`. The workflow
orders the general fit and shared league profile publication before chart generation.
The profile builder accepts `--snapshot`, optional `--output` and `--seed`. It ignores
the legacy `--workers` setting because there is one fit. It checks that the input file did not change during generation and replaces the output
atomically. The standalone `python playoffs/kalshi.py --season 2026`
exports both game and futures books. `ODDS_API_KEY` is optional
and must remain a GitHub Actions secret or local environment variable. Request errors are
redacted to avoid logging query strings containing that key. Default operation requires
no paid data subscription or browser account.
