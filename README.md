# Public football market feed

This branch holds the public game and season quotes used by Playoff Lab on GitHub
Pages. It is maintained by `.github/workflows/kalshi-markets.yml` on master.

`kalshi.json` records separate observation times for Kalshi and Polymarket
No. 1 seed prices. The independent gameBooks field holds two-sided DraftKings
and FanDuel pregame moneylines. A retrieval timestamp records when we checked a price.
The browser checks freshness and labels the fallback when updates are delayed.

No account information, credentials, positions, or orders are stored here.
