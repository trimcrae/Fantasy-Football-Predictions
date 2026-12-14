# Public football market feed

This branch holds the public game and season quotes used by Playoff Lab on GitHub
Pages. It is maintained by `.github/workflows/kalshi-markets.yml` on master.

`kalshi.json` records separate observation times for Kalshi and the additional
first-seed markets from Polymarket and sportsbooks via Oddschecker. A
retrieval time is not the time when a resting order was originally placed.
The browser checks freshness and labels the fallback when updates are delayed.

No account information, credentials, positions, or orders are stored here.
