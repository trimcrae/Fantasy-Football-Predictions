# NFL Playoff Lab

An independent, interactive NFL playoff simulator for this repository's existing GitHub Pages site:

**https://trimcrae.github.io/Fantasy-Football-Predictions/playoffs/**

Choose a team, pick the results of remaining games, and compare the resulting playoff, division, bye, and championship chances with the unmodified forecast. Shareable links preserve a scenario and its season. The interface is designed for a phone first, with large controls and three connected views:

- **Scenarios:** lock any combination of future wins, losses or ties; see standings, seed probabilities and the results worth rooting for.
- **Leverage:** compare each team's chances if it wins versus loses, grouped by playoffs, division and No. 1 seed. Browse a week or a team's remaining schedule, and download the chart as SVG or PNG.
- **Paths:** follow an expandable tree of a team's remaining games. Every branch shows its outcome probability; every node shows the cumulative path probability, the selected playoff objective, No. 1 seed odds, and the most likely final seed (including missing the playoffs).

## Samples stay useful after stacking upsets

Selected outcomes are imposed **before** simulating the rest of the season. A six-upset scenario gets the same number of valid simulations as an ordinary scenario; it does not filter a dwindling subset from a fixed pool.

The first estimate uses 20,000 seasons. **Auto** continues toward a nominal 95% sampling interval within 0.2 percentage points of the selected objective's estimate, up to 500,000 seasons. **High** targets 0.1 percentage points, up to 1,000,000. Rare estimated events receive additional samples; zero or all successes display finite probability bounds instead of claims of elimination or clinching. **Pause** preserves accumulated work, and **Run more** continues it, including beyond the automatic ceiling. Counts and sampling uncertainty remain visible. These intervals measure Monte Carlo noise under the model, not the model's real-world accuracy.

Leverage endpoints and tree nodes also run direct conditional simulations. Each gets at least 20,000 samples even when its path is very unlikely. Refinement adds work to that same conditional accumulator. The tree computes the paths you open, avoiding an exponentially large calculation before you can interact.

## Run locally

From the repository root:

```sh
python playoffs/build.py
node playoffs/build-leverage.mjs --samples 20000
python -m http.server 8000
```

Open `http://localhost:8000/playoffs/`. Use an HTTP server: browser modules, workers, and JSON fetching do not work consistently with `file://` URLs. The checked-in snapshot also makes the page usable without running a new data download.

The data builder uses Python's standard library. The browser code uses ES modules and Web Workers, with no npm build, backend, credentials in the browser, or paid service required. Kalshi is preferred for every remaining game with a usable quote, including future weeks. ESPN's public browser-readable feed supplies scores, game state, and fallback live win probabilities. If the repository already has `ODDS_API_KEY` configured, the snapshot refresh job can use it for additional current moneylines. Public nflverse lines and Inpredictable ratings cover games without usable Kalshi quotes.

## Model and data

**Kalshi is the first choice for every quoted remaining game, including future weeks.** The model uses valid bid/ask midpoints from its NFL game-winner contracts and accounts for their half-dollar payout on a tie. For games without a usable Kalshi market, two-sided sportsbook moneylines are normalized to remove the bookmaker margin; posted spreads and Inpredictable GPF differences with venue/rest supply the remaining gaps. Every game identifies its source and observation time. A retrieval timestamp is not represented as the time an order or betting quote originally changed.

Completed results stay fixed. Simulations apply division and conference tiebreakers through strength of victory and strength of schedule, followed by a seeded random fallback for the deeper score-based criteria. The page reports how often that fallback was needed. Future games can tie. The postseason uses the seven-team format, division champions in seeds 1–4, a first-round bye for seed 1, reseeding, and a neutral-field Super Bowl.

The probabilities are estimates under the published model, including its fixed current team ratings. They are not mathematical clinching proofs, and the model does not forecast future injuries or coaching decisions to rest starters. See [METHODOLOGY.md](METHODOLOGY.md) for formulas, calibration, primary references, and limitations.

## Live games

While the page is open, it reads the public Kalshi quote feed and ESPN's scoreboard. Fresh Kalshi prices take priority for scheduled games and games in progress. ESPN's play-based win probabilities fill live-game gaps. Active games update about every 30 seconds; idle checks are less frequent, and polling pauses when the page is hidden. Scores, game clock, source timestamps and delayed-feed status are shown separately from the underlying market snapshot.

Changed probabilities refresh the playoff forecast, leverage comparisons and outcome paths. Manually selected results remain fixed until an actual final is confirmed; confirmed finals supersede hypothetical picks. A feed failure preserves the last valid estimate with a stale indicator. Live games fall back to ESPN when fresh Kalshi prices are unavailable; a game without either live source explicitly retains older information. These are periodically refreshed forecasts, not a guaranteed real-time exchange or scoreboard feed.

Kalshi currently rejects cross-origin browser requests from the Pages domain. The anonymous public API is therefore read by `.github/workflows/kalshi-markets.yml`, which publishes `kalshi.json` on the separate **live-odds** branch. The page reads that public data through GitHub's browser-readable raw-file endpoint; no Kalshi account or key is required. The workflow requests a run every five minutes during the regular-season months. In game windows, one runner stays active for up to 5.5 hours and publishes about every 30 seconds, reducing gaps between scheduled jobs. GitHub and CDN delays are still possible. Live quotes older than two minutes fall back; scheduled quote publications have a 15-minute freshness target, with retained older prices clearly marked when refresh fails.

## Refresh and publication

`.github/workflows/playoffs.yml` tests the code and refreshes `playoffs/data/latest.json` together with `playoffs/data/leverage.json` on the `master` Pages branch. It precomputes full win/loss branches for every remaining game, making weekly and team charts available immediately without spending a phone's battery on the same baseline calculations. A key covering the simulation inputs prevents stale charts from being used with changed odds or results. Timestamp-only updates preserve useful calculations; scenarios with additional picks or changed live odds calculate their own conditional charts in the browser.

The workflow requests a market snapshot refresh every four hours, plus hourly runs in typical Sunday and prime-time game windows during the regular season. Browser live updates run separately from this schedule. GitHub scheduling and upstream feeds can lag; the page distinguishes their freshness. Manual snapshot refresh is available through **Actions → NFL playoff simulator → Run workflow**.

An invalid or incomplete download must fail without replacing the previous valid snapshot. No changes to the eliminator pools or their saved picks are required. The eliminator page generator includes a link to the simulator so it survives later site rebuilds.

## Tests

```sh
python -m unittest discover -s playoffs/tests -p 'test_*.py' -v
node --test playoffs/tests/*.test.mjs
```

The tests exercise NFL tie-breaking order, tie games, fixed results, reproducible scenarios, playoff field constraints, adaptive precision, conditional leverage, and lazy probability paths. Snapshot integration tests exercise the actual published data through the same engine used in the browser and verify that every cached chart endpoint retains its full sample. `playoffs/tests/mobile-preview.html` provides fixed-width phone frames for manual browser checks.

This project is not affiliated with the NFL, The New York Times, Inpredictable, or Ben Baldwin. Their work is credited as sources and inspiration; their branding and simulator code are not used.
