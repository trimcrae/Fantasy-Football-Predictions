# NFL Playoff Lab

An independent, interactive NFL playoff simulator for this repository's existing GitHub Pages site:

**https://trimcrae.github.io/Fantasy-Football-Predictions/playoffs/**

Choose a team, pick the results of remaining games, and compare the resulting playoff, division, bye, and championship chances with the unmodified forecast. Game odds and season futures, including conference and seed markets, both inform the forecast. Shareable links preserve a scenario and its season. The phone-friendly interface uses the selected team's colors across four connected views.

- **Scenarios:** lock any combination of future wins, losses or ties; see standings, seed probabilities and the results worth rooting for.
- **Leverage:** compare each team's chances if it wins versus loses, grouped by playoffs, division and No. 1 seed. Browse a week or a team's remaining schedule, and download the chart as SVG or PNG.
- **Paths:** open a full-screen tree that defaults to **Left → right** with five or fewer games remaining, starting at the left edge and branching toward one column of results. With six or more games, **Two sides** spreads the first game's win and loss branches outward from a shared center. Either layout can be selected manually. A compact strip holds one probability pie per game. Tap a game to cycle Open → Win → Loss → Open; selected pies become solid green or red and incompatible branches turn gray. Each branch ends in two whole percentages: its chance given your picks, and the most relevant playoff, division, or No. 1 seed chance if that combination occurs. Back returns to the main page with picks intact.
- **[Bracket](https://trimcrae.github.io/Fantasy-Football-Predictions/playoffs/#bracket)** lets you explore every team's seed odds and pick winners through the Super Bowl, even with unknown matchups.

Percentages use whole numbers. Mathematically clinched outcomes show **100%** and proved impossibilities show **0%**. Simulation-only near-certainties retain **<1%** or **>99%**; an all-successful Monte Carlo sample does not prove a clinch. Rounded display values do not change the underlying calculations.

**No. 1 seed** shows how often the team finishes first in its conference across simulated seasons. Kalshi and Polymarket prices help calibrate the games and appear alongside the forecast for comparison. Each simulation awards exactly one bye per conference. When you pick games, the change in your team's chance is measured from the same model with all picks cleared.

Paths loads saved complete W/L forecasts for all eligible teams from `data/paths.json`. Each combination has 20,000 conditional simulations generated during the snapshot refresh. Selecting the followed team's games reuses these results immediately. Updated futures prices can change market comparisons while the game inputs stay fixed. Changed game inputs or other-team picks require a matching new calculation. The selected No. 1 seed forecast updates when a longer matching simulation finishes. Other paths stay steady until inputs change or an explicit refinement completes.

The footer shows the overall chance at the current goal given the selected games. With no picks, it uses the saved baseline and prefers the latest matching simulation for the No. 1 seed. When every own-team game is picked, the footer uses the matching path. Partial picks use a completed main simulation that includes ties. Mathematical certificates apply immediately.

Impact sections lead with the largest win/loss swing in the selected team or week view. The main automatic goal uses the largest eligible computed impact after its first full sample; a manually selected goal remains selected. Chart downloads use the same ordering.

## Playoff bracket picker

Open **Bracket** (`#bracket`) with your regular-season picks in place. **Seed odds** shows all 32 teams’ chances at seeds 1–7 and **Out**. Like the Scenario seed chart, it uses the modeled distribution. Tap an available percentage to lock that outcome. Both conferences update together. Tap again to unlock.

While seeds are open, a team’s percentage beside a slot is its chance of **playing there**. Several teams can share a slot across different seasons. If Buffalo can finish second, for example, the Wild Card round offers three choices.

- Tap Buffalo under **#2 seed** to fix its seed and leave the winner open.
- Choose **#2 wins** to advance whoever earns that seed.
- Choose Buffalo under **Winner** to keep seasons where it plays in that game and give it the win.

In later rounds, tap a team to pick it to win. **Title odds** shows each team’s chances of reaching each round and winning the Super Bowl. The picker starts with 20,000 seasons. Rare combinations may have few or no matches. Undo a pick or release a lock to broaden the sample.

To play one complete field, clear playoff winners and choose **Seed odds → Draw one field**. The matchup percentages now show win chances before your pick. **Return to all fields** clears those winners and keeps your seed locks.

Once every regular-season game is final, the picker uses ESPN’s final seeds and playoff scores when available. Confirmed winners stay locked. **Share** copies your regular-season picks, seed locks, playoff picks and any selected field. Odds refresh when the link opens. Bracket choices stay separate from Scenario. See [how the picker calculates odds](METHODOLOGY.md#playoff-bracket-picker).

## Conference championship hosting

The main summary includes **Host the AFC/NFC title game**. Each simulated postseason credits the higher seed of the two conference finalists, after the divisional round. The value includes both reaching that game and earning home field, so clinching the No. 1 seed alone does not make it 100%. It updates with selected regular-season outcomes and uses the same market-informed game model as other conditional forecasts.

This is a simulation estimate: the currently supported Kalshi contracts do not price this exact hosting event. Conference-winner, round-qualifier, and any-playoff-game hosting prices describe different events. Eliminated teams and teams mathematically locked into the No. 7 seed have a certified 0% hosting chance.

## Samples stay useful after stacking upsets

Selected regular-season results are imposed **before** simulating the rest of the season. A six-upset scenario gets the same number of valid simulations as an ordinary scenario. The bracket then filters those simulated seasons to honor seed locks and required playoff participants.

The first estimate uses 20,000 seasons. For a simulated objective, **Auto** adapts to internal sampling checks up to 500,000 seasons. **More samples** tightens those checks and allows up to 1,000,000. Rare estimated events receive additional attention; finite sample bounds do not prove elimination or clinching. **Pause** preserves accumulated work, and **Run more** continues it, including beyond the automatic ceiling. When the selected value is a direct market price or a mathematically settled outcome, automatic sampling stops after the initial run. A No. 1 seed forecast remains eligible for refinement until mathematically settled.

Conditional forecasts use the actual unweighted simulations. Sampling intervals remain internal to refinement and formatting; cards, tooltips, and exported charts do not display them. They measure calculation noise under fixed model and market assumptions, so showing them as forecast confidence would omit important uncertainty from ratings, market inputs, and future events.

Leverage endpoints and terminal combinations use direct conditional simulations. The publishing workflow saves 20,000-sample forecasts for every complete W/L combination of teams with eight or fewer games left, including very unlikely paths. Opening a matching tree loads all saved endpoints without starting branch workers. Own-team picks reuse those alternatives immediately. Game pies and path likelihoods follow the latest odds directly. An unrelated unfinished game's price change retains the last published goal forecasts with a **Saved** timestamp; it does not trigger another full tree calculation on the phone. A newer publication replaces those forecasts even when its sample count is unchanged. Changed results, ratings, or other-team picks require matching calculations; **Refine selected** explicitly updates one combination.

For phone safety, the canvas draws up to eight games (511 prefixes); every remaining week stays editable, but final combinations appear only when the complete remaining schedule fits that bound. Five games produce 32 complete combinations in one column; six games retain all 127 prefixes and 64 combinations, with 32 outcomes on each side. Both defaults fill the available phone height. Longer schedules may scroll vertically; neither layout requires horizontal scrolling.

The simulator fits the AFC and NFC No. 1 seed races together, then fits one set of postseason strengths to all eligible Kalshi Super Bowl prices. Every team view uses the same schedule and strengths. Narrow game prices, in-game estimates and results stay fixed. Scenario and Leverage use both fits. Paths uses the regular-season fit because it covers only regular-season goals. "Unpicked" means all picks cleared.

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

The data builder uses Python's standard library. Calibration and chart generation use Node; the browser uses ES modules and Web Workers. No npm build, always-running server, browser credentials, or paid service is required. Pregame odds average available Kalshi, DraftKings and FanDuel probabilities. Kalshi is preferred during games. ESPN supplies scores, game state, and fallback live win probabilities. If the repository already has `ODDS_API_KEY` configured, refreshes can use additional current moneylines. Public nflverse lines and Inpredictable ratings provide the starting estimates for uncovered games.

## Model and data

The simulator uses separate markets for individual games and season outcomes.

1. **Game inputs.** Before kickoff, we remove each bookmaker’s margin using both teams’ moneylines and adjust Kalshi for its half-dollar tie payout. Each available source counts once. [Game cards](index.html) show the individual implied chances. Other published moneylines, spreads and ratings cover gaps.
2. **Team-strength fit.** A bounded, centered adjustment fits those unquoted games and postseason strength to playoff, division, conference, championship and seed futures. Direct game odds and confirmed results stay fixed. The December 5 development snapshot had 28 quoted remaining games and 64 unquoted gaps. Original ratings and margins are preserved, so repeating the fit cannot compound adjustments.
3. **Baseline prices and conditional forecasts.** Before applying picks, the simulator fits all available No. 1 seed markets together and all eligible Super Bowl prices together. It uses the simulated No. 1 seed frequency throughout the seed distribution. Other futures show direct quotes when available before picks. Missing prices may be inferred from a team's distribution of seed and title outcomes. Each simulated season counts equally.

The offline fit defaults to 60 SPSA updates using 4,000 seasons per evaluation, followed by a 30,000-season check with a different random seed. Offsets are capped at five points and penalized toward zero. It accepts only a material reduction in both training and independent-seed regularized loss. That second seed checks sensitivity to Monte Carlo noise; it is not a historical test of predictive accuracy. `model.futuresCalibration` records inputs, offsets, settings, losses and acceptance or fallback reasons.

Markets need not be perfectly consistent with each other. The unpicked seed/title fit first attempts exact midpoints, then a fit within bid/ask ranges, and falls back to the model when neither is feasible. Independently quoted baseline prices need not sum exactly, but all hypothetical forecasts retain the engine's shared league outcomes: one champion per division, seven playoff teams per conference, and one Super Bowl winner. The [Bills lose-out audit](reports/2026-12-05-buf-loseout-audit.md) documents why conditional terminal reweighting was removed.

Every game and futures quote identifies its source and observation time. A retrieval timestamp is not represented as the time an order or betting quote originally changed. Current books are used; an old last trade is not silently substituted. See the complete formulas, price conventions and limitations in [METHODOLOGY.md](METHODOLOGY.md).

The AFC and NFC No. 1 seed market averages use only Kalshi and Polymarket. Wider bid–ask spreads receive less weight. Only matching, fresh prices enter the average. A single source is labelled by name. Open **?** in Paths or expand the main page's sources for contributing prices, weights, links and observation times. See the [weighting rules](METHODOLOGY.md#combining-no-1-seed-prices).

The publisher saves one plan for all 32 teams in `build-first-seed.mjs`. The browser reuses the 20,000-season baseline when inputs match. A different team's price can trigger a fresh fit in the background worker. Switching teams, changing picks or refreshing timestamps alone leaves the fit in place.

The [No. 1 seed fit](METHODOLOGY.md#dedicated-no-1-seed-starting-point) uses the observed differences between ratings and posted lines to gauge how far an unpriced matchup can reasonably move. The [Super Bowl fit](METHODOLOGY.md#super-bowl-starting-point) then adjusts playoff strengths. Both fits accept any price within a futures spread wider than 2¢. A scheduled Kalshi game can move only inside an overlap wider than 2¢ supported by both teams’ contracts. The original prices remain visible. In-game probabilities, tie chances and final scores stay fixed.

Competing market midpoints can conflict with one another or with posted game prices. The summary keeps the original quote visible alongside the unpicked simulation when they differ. Mathematical certainties take priority. Saved win/loss paths still apply when they fix every adjusted game and the other inputs match.

Completed results stay fixed. Simulations apply division and conference tiebreakers through strength of victory and strength of schedule, followed by a seeded random fallback for the deeper score-based criteria. The page reports how often that fallback was needed. Future games can tie. The postseason uses the seven-team format, division champions in seeds 1–4, a first-round bye for seed 1, reseeding, and a neutral-field Super Bowl.

Sampled probabilities remain estimates under the published model and observed markets; mathematical certificates are identified separately. In unpriced Week 18 games, a team that has already clinched the bye in a simulated season receives the [historical rest adjustment](METHODOLOGY.md#rest-after-clinching-a-first-round-bye). Earlier picks change the chance of that happening. The model does not predict specific lineups or injuries.

## Live games

While the page is open, it reads the public game and futures feed and ESPN's scoreboard. DraftKings and FanDuel moneylines refresh about every five minutes from the public data branch. The simulator excludes observations older than 15 minutes from the pregame average. In play, fresh Kalshi prices take priority. Updated futures refresh unpicked market estimates. A later accepted offline rating fit carries futures changes into unquoted-game and postseason probabilities. ESPN's play-based win probabilities fill live-game gaps. Active games update about every 30 seconds; idle checks run every five minutes. Polling pauses when the page is hidden, then checks immediately when it becomes visible or the browser reports a restored connection. Scores, game clock, source timestamps and delayed-feed status are shown separately from the underlying snapshot.

An open tab also checks for a newer complete season snapshot every five minutes and when you return or reconnect. It adopts updated results, ratings and uncovered-game estimates while preserving newer local observations and confirmed finals. Material simulation-input changes restart the forecast; a newer timestamp alone does not discard samples. Updated saved Paths forecasts are loaded independently, and selected outcomes remain selected unless the game has finished.

Changed probabilities refresh the playoff forecast, leverage comparisons and outcome paths. Manually selected results remain fixed until an actual final is confirmed; confirmed finals supersede hypothetical picks. A feed failure preserves the last valid estimate with its original quote time. The main page shows a compact saved-odds status and the next automatic check; dated snapshot diagnostics stay inside the expandable source details. Live games fall back to ESPN when fresh Kalshi prices are unavailable; a game without either live source explicitly retains older information. These are periodically refreshed forecasts, not a guaranteed real-time exchange or scoreboard feed.

Kalshi currently rejects cross-origin browser requests from the Pages domain. The anonymous public API is therefore read by `.github/workflows/kalshi-markets.yml`, which publishes `kalshi.json` on the separate **live-odds** branch. The page reads that public data through GitHub's browser-readable raw-file endpoint; no Kalshi account or key is required. One runner stays active for up to 5.5 hours, then explicitly requests its successor while season games remain. The five-minute regular-season schedule remains a fallback, and deploying publisher changes replaces the old running version promptly. GitHub and CDN delays are still possible.

Kalshi game and dedicated No. 1 seed markets refresh about every 30 seconds in game windows and every five minutes otherwise. Polymarket refreshes with the full futures collection every five minutes. Kalshi requests run sequentially with a short delay between them, starting with the No. 1 seed family. A rate-limit response stops the rest of that batch and applies increasing retry delays, including upstream retry hints. Successful components still publish. `completedSeries` identifies the futures families completely refreshed; only those families can remove absent contracts. Other families retain their original observations, and an older response cannot overwrite a newer quote. Live game quotes older than two minutes fall back; scheduled-game and futures observations have a 15-minute freshness target, with retained older prices marked when refresh fails.

## Refresh and publication

`.github/workflows/playoffs.yml` tests the code, builds the snapshot, fits team-strength offsets, publishes a shared league calibration profile, then refreshes `playoffs/data/leverage.json` and `playoffs/data/paths.json` on the `master` Pages branch. The profile has its own publication timestamp. Creating it preserves all underlying observation times. The workflow also precomputes game win/loss branches for the charts and complete W/L combinations for eligible teams. The caches retain raw outcome counts and a model reference. Futures-only changes can refresh the unpicked baseline while conditional branches stay tied to their game inputs. Material changes to game odds, team ratings or final results require matching new raw simulations and a calibration profile. Timestamp-only updates preserve useful work; scenarios with additional picks calculate their own conditional branches in the browser.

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
