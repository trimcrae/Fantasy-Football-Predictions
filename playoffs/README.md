# NFL Playoff Lab

An independent, interactive NFL playoff simulator for this repository's existing GitHub Pages site:

**https://trimcrae.github.io/Fantasy-Football-Predictions/playoffs/**

Choose a team, pick the results of remaining games, and compare the resulting playoff, division, bye, and championship chances with the unmodified forecast. The rooting guide estimates which other results help the selected team. Shareable links preserve a scenario and its season.

## Run locally

From the repository root:

```sh
python playoffs/build.py
python -m http.server 8000
```

Open `http://localhost:8000/playoffs/`. Use an HTTP server: browser modules, workers, and JSON fetching do not work consistently with `file://` URLs. The checked-in snapshot also makes the page usable without running a new data download.

The data builder uses Python's standard library. The browser code uses ES modules and a Web Worker, with no npm build, backend, credentials in the browser, or paid service required. If the repository already has `ODDS_API_KEY` configured, the refresh job can use it for additional current moneylines. Public nflverse lines and Inpredictable ratings are the default sources.

## Model and data

For games with a two-sided moneyline, normalize the two implied probabilities to remove the bookmaker margin. Otherwise use a posted point spread, and then the difference in Inpredictable GPF ratings with home-field advantage. The data includes each game's probability source and the upstream timestamps that are available; a retrieval timestamp is not represented as an original quote timestamp.

Completed results stay fixed. Simulations apply division and conference tiebreakers through strength of victory and strength of schedule, followed by a seeded random fallback for the deeper score-based criteria. The page reports how often that fallback was needed. Future games can tie. The postseason uses the seven-team format, division champions in seeds 1–4, a first-round bye for seed 1, reseeding, and a neutral-field Super Bowl.

The probabilities are estimates under the published model, including its fixed current team ratings. They are not mathematical clinching proofs, and the model does not forecast future injuries or coaching decisions to rest starters. See [METHODOLOGY.md](METHODOLOGY.md) for formulas, calibration, primary references, and limitations.

## Refresh and publication

`.github/workflows/playoffs.yml` tests the code and refreshes `playoffs/data/latest.json` on the `master` Pages branch. It requests a refresh every four hours, plus hourly runs in typical Sunday and prime-time game windows during the regular season. GitHub scheduling and upstream feeds can lag; the page shows freshness rather than claiming to be a live scoreboard. Manual refresh is available through **Actions → NFL playoff simulator → Run workflow**.

An invalid or incomplete download must fail without replacing the previous valid snapshot. No changes to the eliminator pools or their saved picks are required. The eliminator page generator includes a link to the simulator so it survives later site rebuilds.

## Tests

```sh
python -m unittest discover -s playoffs/tests -p 'test_*.py' -v
node --test playoffs/tests/*.test.mjs
```

The engine tests exercise the NFL's tie-breaking order, tie games, fixed results, reproducible scenarios, and playoff field constraints. Snapshot integration tests exercise the actual published data through the same engine used in the browser.

This project is not affiliated with the NFL, The New York Times, Inpredictable, or Ben Baldwin. Their work is credited as sources and inspiration; their branding and simulator code are not used.
