# NFL Playoff Lab

An independent, interactive NFL playoff simulator for this repository's existing GitHub Pages site:

**https://trimcrae.github.io/Fantasy-Football-Predictions/playoffs/**

Choose a team, pick the results of remaining games, and compare the resulting playoff, division, bye, and championship chances with the unmodified forecast. Game odds and season futures, including conference and seed markets, both inform the forecast. Shareable links preserve a scenario and its season. The interface is designed for a phone first, uses the selected team's colors, and has three connected views:

- **Scenarios:** lock any combination of future wins, losses or ties; see standings, seed probabilities and the results worth rooting for.
- **Leverage:** compare each team's chances if it wins versus loses, grouped by playoffs, division and No. 1 seed. Browse a week or a team's remaining schedule, and download the chart as SVG or PNG.
- **Paths:** open a full-screen tree that defaults to **Left → right** with five or fewer games remaining, starting at the left edge and branching toward one column of results. With six or more games, **Two sides** spreads the first game's win and loss branches outward from a shared center. Either layout can be selected manually. A compact strip holds one probability pie per game. Tap a game to cycle Open → Win → Loss → Open; selected pies become solid green or red and incompatible branches turn gray. Each branch ends in two whole percentages: its chance given your picks, and the most relevant playoff, division, or No. 1 seed chance if that combination occurs. Back returns to the main page with picks intact.

Percentages use whole numbers. Mathematically clinched outcomes show **100%** and proved impossibilities show **0%**. Simulation-only near-certainties retain **<1%** or **>99%**; an all-successful Monte Carlo sample does not prove a clinch. Rounded display values do not change the underlying calculations.

Paths loads saved complete W/L forecasts for all eligible teams from `data/paths.json`. Each combination has 20,000 conditional simulations generated during the snapshot refresh. Selecting the followed team's games reuses these results immediately. Futures-only updates can refresh the unpicked market baseline without changing saved conditional forecasts; changed game inputs or other-team picks require a matching new calculation. A finished displayed value stays steady until inputs change or an explicit refinement completes.

The footer shows the overall chance at the current goal given the selected games. It uses the saved baseline with no picks, the matching path when every own-team game is picked, and a completed conditional main calculation for partial picks. Mathematical certificates apply immediately. Partial picks use a matching calculation that includes ties, rather than averaging binary W/L leaves.

Impact sections lead with the largest win/loss swing in the selected team or week view. The main automatic goal uses the largest eligible computed impact after its first full sample; a manually selected goal remains selected. Chart downloads use the same ordering.

## Conference championship hosting

The main summary includes **Host the AFC/NFC title game**. Each simulated postseason credits the higher seed of the two conference finalists, after the divisional round. The value includes both reaching that game and earning home field, so clinching the No. 1 seed alone does not make it 100%. It updates with selected regular-season outcomes and uses the same market-informed game model as other conditional forecasts.

This is a simulation estimate: the currently supported Kalshi contracts do not price this exact hosting event. Conference-winner, round-qualifier, and any-playoff-game hosting prices describe different events. Eliminated teams and teams mathematically locked into the No. 7 seed have a certified 0% hosting chance.

## Samples stay useful after stacking upsets

Selected outcomes are imposed **before** simulating the rest of the season. A six-upset scenario gets the same number of valid simulations as an ordinary scenario; it does not filter a dwindling subset from a fixed pool.

The first estimate uses 20,000 seasons. For a simulated objective, **Auto** adapts to internal sampling checks up to 500,000 seasons. **More samples** tightens those checks and allows up to 1,000,000. Rare estimated events receive additional attention; finite sample bounds do not prove elimination or clinching. **Pause** preserves accumulated work, and **Run more** continues it, including beyond the automatic ceiling. A directly quoted or mathematically settled objective stops after the initial sample because more simulations cannot improve that evidence.

Conditional forecasts use the actual unweighted simulations. Sampling intervals remain internal to refinement and formatting; cards, tooltips, and exported charts do not display them. They measure calculation noise under fixed model and market assumptions, so showing them as forecast confidence would omit important uncertainty from ratings, market inputs, and future events.

Leverage endpoints and terminal combinations use direct conditional simulations. The publishing workflow saves 20,000-sample forecasts for every complete W/L combination of teams with eight or fewer games left, including very unlikely paths. Opening a matching tree loads all saved endpoints without starting branch workers. Own-team picks reuse those alternatives immediately. Game pies and path likelihoods follow the latest odds directly. An unrelated unfinished game's price change retains the last published goal forecasts with a **Saved** timestamp; it does not trigger another full tree calculation on the phone. A newer publication replaces those forecasts even when its sample count is unchanged. Changed results, ratings, or other-team picks require matching calculations; **Refine selected** explicitly updates one combination.

For phone safety, the canvas draws up to eight games (511 prefixes); every remaining week stays editable, but final combinations appear only when the complete remaining schedule fits that bound. Five games produce 32 complete combinations in one column; six games retain all 127 prefixes and 64 combinations, with 32 outcomes on each side. Both defaults fill the available phone height. Longer schedules may scroll vertically; neither layout requires horizontal scrolling.

The simulator first fits the selected team's No. 1 seed probability to the current market average using its unpriced regular-season games. It then fits the team's playoff strength to its Kalshi Super Bowl price. Neither step changes a posted game price or a final score. The main page and Leverage use both adjustments. Paths covers only regular-season goals, so its forecasts depend only on the first adjustment. "Unpicked" means all picks cleared.

Every simulated combination starts with the same picks for **other teams' games** held fixed, then imposes all of the followed team's results along that path. Changing the followed team's game selections preserves these existing samples. Branches keep their positions, and alternatives stay visible in gray. Tapping an endpoint traces its branch without changing the game picks. Switching layouts preserves picks and accumulated estimates.

Game controls support nonconsecutive choices, such as picking only Week 18. A compatible combination's path chance multiplies only its **unpicked** game probabilities; selected outcomes contribute one. Picking every game therefore leaves one combination with a 100% path chance and incompatible combinations at 0%. Their goal estimates remain visible as alternatives. Unpicked ties retain their separate probability mass, so binary win/loss combinations are not silently renormalized. The goal is consistent across the tree and is chosen from the largest reliable game swings among playoffs, division, and No. 1 seed.

## Run locally

From the repository root:

```sh
python playoffs/build.py
node playoffs/calibrate.mjs --snapshot playoffs/data/latest.json
node playoffs/build-first-seed.mjs --snapshot playoffs/data/latest.json
node playoffs/build-leverage.mjs --samples 20000
node playoffs/build-paths.mjs --samples 20000
python -m http.server 8000
```

Open `http://localhost:8000/playoffs/`. Use an HTTP server: browser modules, workers, and JSON fetching do not work consistently with `file://` URLs. The checked-in snapshot also makes the page usable without running a new data download.

The data builder uses Python's standard library. Calibration and chart generation use Node; the browser uses ES modules and Web Workers. No npm build, always-running server, browser credentials, or paid service is required. Kalshi is preferred for every quoted remaining game and supported season objective. ESPN supplies scores, game state, and fallback live win probabilities. If the repository already has `ODDS_API_KEY` configured, refreshes can use additional current moneylines. Public nflverse lines and Inpredictable ratings provide the starting estimates for uncovered games.

## Model and data

**Kalshi is the first choice for every quoted remaining game and most season futures. No. 1 seed forecasts combine matching prices from multiple markets.** The forecast combines three steps:

1. **Game inputs.** Full-game winner contracts supply bid/ask midpoint prices, adjusted for their half-dollar payout on a tie. Available sportsbook moneylines and spreads fill uncovered games; Inpredictable GPF, venue and rest provide the initial remaining estimates.
2. **Team-strength fit.** A bounded, centered adjustment fits those unquoted games and postseason strength to playoff, division, conference, championship and seed futures. Direct game odds and confirmed results stay fixed. The December 5 development snapshot had 28 quoted remaining games and 64 unquoted gaps. Original ratings and margins are preserved, so repeating the fit cannot compound adjustments.
3. **Baseline prices and conditional forecasts.** Other than the No. 1 seed, an unpicked objective with a direct futures quote displays that market midpoint, without normalizing all teams' prices to a league total. Missing baseline prices may be inferred from a coherent per-team seed/title fit. Before applying picks, the simulator fits the selected team's No. 1 seed and Super Bowl starting probabilities separately. Accepted fits use their market baselines for comparison. Other scenarios compare with the unpicked model. Each simulated season counts equally.

The offline fit defaults to 60 SPSA updates using 4,000 seasons per evaluation, followed by a 30,000-season check with a different random seed. Offsets are capped at five points and penalized toward zero. It accepts only a material reduction in both training and independent-seed regularized loss. That second seed checks sensitivity to Monte Carlo noise; it is not a historical test of predictive accuracy. `model.futuresCalibration` records inputs, offsets, settings, losses and acceptance or fallback reasons.

Markets need not be perfectly consistent with each other. The unpicked seed/title fit first attempts exact midpoints, then a fit within bid/ask ranges, and falls back to the model when neither is feasible. Independently quoted baseline prices need not sum exactly, but all hypothetical forecasts retain the engine's shared league outcomes: one champion per division, seven playoff teams per conference, and one Super Bowl winner. The [Bills lose-out audit](reports/2026-12-05-buf-loseout-audit.md) documents why conditional terminal reweighting was removed.

Every game and futures quote identifies its source and observation time. A retrieval timestamp is not represented as the time an order or betting quote originally changed. Current books are used; an old last trade is not silently substituted. See the complete formulas, price conventions and limitations in [METHODOLOGY.md](METHODOLOGY.md).

The AFC and NFC No. 1 seed baselines use Kalshi, Polymarket and one sportsbook from the Flutter group via Oddschecker. The calculation removes the sportsbook's margin and gives less weight to exchanges with wide bid–ask spreads. Only matching, fresh prices enter the average. A single source is labelled by name. Open **?** in Paths or expand the main page's sources for contributing prices, weights, links and observation times. See the [weighting rules](METHODOLOGY.md#combining-no-1-seed-prices).

The publisher prepares No. 1 seed and Super Bowl fits for every team in `build-first-seed.mjs`. The browser uses the saved fit and its 20,000-season baseline when inputs match. A No. 1 seed price change inside the saved response range can be handled immediately by interpolation. When a price moves outside that range or game inputs change, a background worker fits the selected team to its current quote before applying any picks. Both paths use the same bounded fit with 20,000 seasons per evaluation and an independent 30,000–50,000-season check. Changing picks or refreshing timestamps does not repeat the fit.

The No. 1 seed adjustment is limited to five spread points in the selected team's unpriced games. If there are no adjustable games, the target is unreachable, or validation fails, scenarios keep the original game probabilities and compare against the unpicked model. Mathematical certainties take priority. Saved complete win/loss paths can still be used when they fix all adjusted games and other inputs match. Changed game probabilities invalidate the old unpicked baseline.

The [Super Bowl fit](METHODOLOGY.md#super-bowl-starting-point) requires an active, fresh, two-sided Kalshi quote. It adjusts the selected team's postseason rating by up to five points. A separate 20,000-season sample checks the fit. If the price is unavailable or the fit fails, scenarios keep the original playoff ratings. The summary shows the unpicked model alongside a direct quote that could not be matched.

Completed results stay fixed. Simulations apply division and conference tiebreakers through strength of victory and strength of schedule, followed by a seeded random fallback for the deeper score-based criteria. The page reports how often that fallback was needed. Future games can tie. The postseason uses the seven-team format, division champions in seeds 1–4, a first-round bye for seed 1, reseeding, and a neutral-field Super Bowl.

Sampled probabilities remain estimates under the published model and observed markets; mathematical certificates are identified separately. The model does not forecast future injuries or coaching decisions to rest starters. A hypothetical win changes the scenario; it does not automatically improve the team's strength rating.

## Live games

While the page is open, it reads the public game and futures feed and ESPN's scoreboard. Fresh Kalshi prices take priority for scheduled games and games in progress; updated futures refresh unpicked market estimates. A later accepted offline rating fit carries futures changes into unquoted-game and postseason probabilities. ESPN's play-based win probabilities fill live-game gaps. Active games update about every 30 seconds; idle checks run every five minutes. Polling pauses when the page is hidden, then checks immediately when it becomes visible or the browser reports a restored connection. Scores, game clock, source timestamps and delayed-feed status are shown separately from the underlying snapshot.

An open tab also checks for a newer complete season snapshot every five minutes and when you return or reconnect. It adopts updated results, ratings and uncovered-game estimates while preserving newer local observations and confirmed finals. Material simulation-input changes restart the forecast; a newer timestamp alone does not discard samples. Updated saved Paths forecasts are loaded independently, and selected outcomes remain selected unless the game has finished.

Changed probabilities refresh the playoff forecast, leverage comparisons and outcome paths. Manually selected results remain fixed until an actual final is confirmed; confirmed finals supersede hypothetical picks. A feed failure preserves the last valid estimate with its original quote time. The main page shows a compact saved-odds status and the next automatic check; dated snapshot diagnostics stay inside the expandable source details. Live games fall back to ESPN when fresh Kalshi prices are unavailable; a game without either live source explicitly retains older information. These are periodically refreshed forecasts, not a guaranteed real-time exchange or scoreboard feed.

Kalshi currently rejects cross-origin browser requests from the Pages domain. The anonymous public API is therefore read by `.github/workflows/kalshi-markets.yml`, which publishes `kalshi.json` on the separate **live-odds** branch. The page reads that public data through GitHub's browser-readable raw-file endpoint; no Kalshi account or key is required. One runner stays active for up to 5.5 hours, then explicitly requests its successor while season games remain. The five-minute regular-season schedule remains a fallback, and deploying publisher changes replaces the old running version promptly. GitHub and CDN delays are still possible.

Kalshi game and dedicated No. 1 seed markets refresh about every 30 seconds in game windows and every five minutes otherwise. Polymarket and Oddschecker refresh with the full futures collection every five minutes. Kalshi requests run sequentially with a short delay between them, starting with the No. 1 seed family. A rate-limit response stops the rest of that batch and applies increasing retry delays, including upstream retry hints. Successful components still publish. `completedSeries` identifies the futures families completely refreshed; only those families can remove absent contracts. Other families retain their original observations, and an older response cannot overwrite a newer quote. Live game quotes older than two minutes fall back; scheduled-game and futures observations have a 15-minute freshness target, with retained older prices marked when refresh fails.

## Refresh and publication

`.github/workflows/playoffs.yml` tests the code, builds the snapshot, fits team-strength offsets, publishes every team's No. 1 calibration profile, then refreshes `playoffs/data/leverage.json` and `playoffs/data/paths.json` on the `master` Pages branch. The profiles share one certified source baseline and reuse identical unchanged baselines to limit download size. They have their own publication timestamp; creating a profile never makes an underlying game quote or futures observation newer. The workflow also precomputes game win/loss branches for the charts and complete W/L combinations for eligible teams. The caches retain raw outcome counts and a model reference. Futures-only changes can refresh the unpicked baseline while conditional branches stay tied to their game inputs. Material changes to game odds, team ratings or final results require matching new raw simulations and calibration profiles. Timestamp-only updates preserve useful work; scenarios with additional picks calculate their own conditional branches in the browser.

If a direct Kalshi request fails during the rebuild, the builder can use the same published `live-odds` feed as the page. It validates the season, contracts and original observation times. Explicit partial publications can update a fresh futures family even when another family or the game feed is delayed. Older retained prices stay labelled stale; reading a published file never makes its quotes newer. A mixed stale collection does not trigger a new offline rating fit. Legacy publications without partial-refresh metadata retain the stricter complete-collection freshness check.

The workflow requests a market snapshot refresh every four hours, plus hourly runs in typical Sunday and prime-time game windows during the regular season. Browser live updates run separately from this schedule. GitHub scheduling and upstream feeds can lag; the page distinguishes their freshness. Manual snapshot refresh is available through **Actions → NFL playoff simulator → Run workflow**.

An invalid or incomplete download must fail without replacing the previous valid snapshot. No changes to the eliminator pools or their saved picks are required. The eliminator page generator includes a link to the simulator so it survives later site rebuilds.

## Tests

For concrete game picks checked against separate probability calculations, see
the [December 5 scenario audit](reports/2026-12-05-scenario-audit.md). It includes
Buffalo/Patriots and Chiefs/Broncos examples, exact clinches, and repeatable
commands using a frozen input snapshot.

```sh
python -m unittest discover -s playoffs/tests -p 'test_*.py' -v
node --test playoffs/tests/*.test.mjs
```

The tests exercise NFL tie-breaking order, tie games, fixed results and quotes, reproducible scenarios, playoff field constraints, adaptive precision, futures identity and price conversion, market baseline inference, conditional forecast consistency, leverage and probability paths. Fitter tests include a planted market signal, independent-seed improvement, bounds, safe rejection and idempotent reruns. Snapshot tests use the same engine as the browser and verify full samples in cached branches. `playoffs/tests/mobile-preview.html` provides phone-width frames for manual browser checks.

This project is not affiliated with the NFL, The New York Times, Inpredictable, or Ben Baldwin. Their work is credited as sources and inspiration; their branding and simulator code are not used.
