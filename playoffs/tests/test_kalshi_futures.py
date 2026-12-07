"""Exact NFL futures identity, source observations, and safe public export."""
import contextlib
import datetime as dt
import importlib.util
import io
import json
import tempfile
import time
import unittest
import urllib.parse
from pathlib import Path
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("futures_kalshi", Path(__file__).resolve().parents[1] / "kalshi.py")
kalshi = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(kalshi)
NOW = dt.datetime(2026, 12, 5, 18, 0, 28, tzinfo=dt.timezone.utc)


def market(metric="champion", team="BUF", **changes):
    """Representative public 2026-season rules; no network required."""
    label = kalshi.TEAM_LABELS[team]
    conference, division = kalshi.TEAM_ALIGNMENT[team]
    fields = {}
    if metric == "bye":
        series, event, suffix = "KXNFL1SEED", f"KXNFL1SEED-{conference}26", team
        full_conference = "American" if conference == "AFC" else "National"
        separator = " ," if conference == "NFC" else ","
        rule = f"If {label} is the #1 seed in the {full_conference} Football Conference at the conclusion of the 2026-2027 Pro Football regular season{separator} then the market resolves to Yes."
        title = f"Will {label} be the {conference} 1 Seed?"
    elif metric == "champion":
        series, event, suffix = "KXSB", "KXSB-27", team
        rule = f"If {label} wins the 2027 Pro Football Championship, then the market resolves to Yes."
        title = f"Will {label} win the 2027 Pro Football Championship?"
    elif metric == "playoff":
        series, event, suffix = "KXNFLPLAYOFF", "KXNFLPLAYOFF-27", team
        rule = f"If {label} is one of the Pro Football playoff qualifiers, then the market resolves to Yes."
        title = f"Will {label} be one of the 2026-27 Pro Football playoff qualifiers?"
    elif metric == "conference":
        series, suffix = f"KXNFL{conference}CHAMP", team
        event = series + "-27"
        rule = f"If {label} wins the Pro Football {conference} Championship, then the market resolves to Yes."
        title = f"Will {label} win the Pro Football {conference} Championship?"
    elif metric == "division":
        series, suffix = f"KXNFL{conference}{division.upper()}", team
        event = series + "-27"
        rule = f"If {label} wins the Pro Football {conference} {division} Division, then the market resolves to Yes."
        title = f"Will {label} win the Pro Football {conference} {division} Division?"
    elif metric.startswith("seedLe"):
        seed = int(metric[6:])
        series, event, suffix = "KXNFLSEEDOU", "KXNFLSEEDOU-27", team + str(seed)
        rule = f"If the {label} Pro Football team is the #{seed} seed or better at the conclusion of the 2026-27 Pro Football regular season, then the market resolves to Yes."
        title = label = f"{label}: #{seed} seed or better"
        fields.update(strike_type="less", cap_strike=seed + .5)
    else:
        seed = int(metric[4:])
        series, event, suffix = "KXNFLSEED", f"KXNFLSEED-27{conference}{seed}", team
        label = {"LAR": "Los Angeles", "NYG": "New York"}.get(team, label)
        full_conference = "American" if conference == "AFC" else "National"
        rule = f"If {label} is the #{seed} seed in the {full_conference} Football Conference in the 2026-27 Pro Football playoffs, then the market resolves to Yes."
        title = rule[3:-38]
    return {"ticker": event + "-" + suffix, "event_ticker": event, "title": title,
        "yes_sub_title": label, "market_type": "binary", "status": "active", "result": "",
        "yes_bid_dollars": "0.1600", "yes_ask_dollars": "0.1700", "last_price_dollars": "0.1800",
        "yes_bid_size_fp": "100.00", "yes_ask_size_fp": "200.00",
        "notional_value_dollars": "1.0000", "settlement_bounds_type": "default",
        "open_time": "2026-02-11T19:00:00Z", "close_time": "2029-02-13T23:30:00Z",
        "updated_time": "2026-02-11T19:00:00Z", "rules_primary": rule,
        "rules_secondary": "Outcome verified from the Governing League.", **fields, **changes}


def quote(row=None):
    return kalshi.quote_for_future(row or market(), 2026, quote_as_of=kalshi.iso(NOW), now=NOW)


def payload(rows=None):
    return {"schemaVersion": 1, "season": 2026, "capturedAt": kalshi.iso(NOW),
        "quotes": rows if rows is not None else [quote()],
        "source": {"name": "Kalshi", "fetchedAt": kalshi.iso(NOW)}, "warnings": []}


class PartialFuturesTests(unittest.TestCase):
    def source(self, series, observed=NOW):
        return {"seriesTicker": series, "fetchedAt": kalshi.iso(observed), "cacheAgeSeconds": 0}

    def test_production_series_requests_are_paced_without_parallel_bursts(self):
        clock, requested_at = [0.0], []
        def fetch(url, **_):
            requested_at.append(clock[0])
            return {"markets": [], "cursor": ""}, {"fetchedAt": kalshi.iso(NOW)}
        with patch.object(kalshi, "fetch_json", side_effect=fetch), \
                patch.object(kalshi.time, "monotonic", side_effect=lambda: clock[0]), \
                patch.object(kalshi.time, "sleep", side_effect=lambda delay: clock.__setitem__(0, clock[0] + delay)):
            kalshi.fetch_futures_snapshot(2026, allow_partial=True, series=("KXSB", "KXNFL1SEED"))
        self.assertEqual(requested_at, [0, .3])

    def test_first_seed_is_first_and_429_stops_the_remaining_batch(self):
        calls = []

        def fetch(url, **_):
            series = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)["series_ticker"][0]
            calls.append(series)
            if series == "KXSB":
                error = kalshi.KalshiError("Rate limited", retry_after=45)
                error.status_code = 429
                raise error
            return {"markets": [market("bye")], "cursor": ""}, {"fetchedAt": kalshi.iso(NOW)}

        result = kalshi.fetch_futures_snapshot(2026, fetcher=fetch, allow_partial=True,
            series=("KXSB", "KXNFLPLAYOFF", "KXNFL1SEED"))
        self.assertEqual(calls, ["KXNFL1SEED", "KXSB"])
        self.assertEqual(result["completedSeries"], ["KXNFL1SEED"])
        self.assertEqual(result["failedSeries"], ["KXSB", "KXNFLPLAYOFF"])
        self.assertEqual(result["quotes"][0]["metric"], "bye")
        self.assertEqual(result["refreshErrors"][0]["retryAfterSeconds"], 45)

    def test_rejected_contract_does_not_claim_its_series_was_completely_replaced(self):
        def fetch(url, **_):
            return {"markets": [market(rules_primary="Wrong event")], "cursor": ""}, {"fetchedAt": kalshi.iso(NOW)}
        result = kalshi.fetch_futures_snapshot(2026, fetcher=fetch, allow_partial=True, series=("KXSB",))
        self.assertEqual(result["completedSeries"], [])
        self.assertTrue(result["warnings"])

    def test_game_failure_does_not_discard_successful_futures(self):
        def fetch(url, **_):
            if "KXNFLGAME" in url:
                raise kalshi.KalshiError("Game endpoint unavailable")
            return {"markets": [market("bye")], "cursor": ""}, {"fetchedAt": kalshi.iso(NOW)}
        result = kalshi.fetch_snapshot(2026, fetcher=fetch, allow_partial=True, futures_series=("KXNFL1SEED",))
        self.assertFalse(result["gamesComplete"])
        self.assertEqual(result["futures"]["quotes"][0]["metric"], "bye")
        self.assertEqual(result["refreshErrors"][0]["component"], "KXNFLGAME")

    def test_fresh_series_advances_while_failed_series_keeps_its_original_clock(self):
        old_time = NOW - dt.timedelta(hours=1)
        old_quote = dict(quote(), quoteAsOf=kalshi.iso(old_time))
        previous = payload([old_quote])
        previous.update(capturedAt=kalshi.iso(old_time), source={"fetchedAt": kalshi.iso(old_time)},
                        sources=[self.source("KXSB", old_time)])
        incoming = payload([quote(market("bye"))])
        incoming.update(completedSeries=["KXNFL1SEED"], sources=[self.source("KXNFL1SEED")], failedSeries=["KXSB"])
        result = kalshi.merge_futures_snapshots(previous, incoming, now=NOW)
        by_metric = {row["metric"]: row for row in result["quotes"]}
        self.assertEqual(by_metric["champion"]["quoteAsOf"], kalshi.iso(old_time))
        self.assertTrue(by_metric["champion"]["stale"])
        self.assertEqual(by_metric["bye"]["quoteAsOf"], kalshi.iso(NOW))
        self.assertNotIn("stale", by_metric["bye"])

    def test_empty_series_requires_fresh_coverage_before_removing_old_contracts(self):
        previous = payload()
        previous["sources"] = [self.source("KXSB")]
        incoming = payload([])
        incoming.update(completedSeries=["KXSB"], sources=[])
        self.assertEqual(len(kalshi.merge_futures_snapshots(previous, incoming, now=NOW)["quotes"]), 1)
        incoming["sources"] = [self.source("KXSB", NOW - dt.timedelta(seconds=1))]
        self.assertEqual(len(kalshi.merge_futures_snapshots(previous, incoming, now=NOW)["quotes"]), 1)
        incoming["sources"] = [self.source("KXSB")]
        self.assertEqual(kalshi.merge_futures_snapshots(previous, incoming, now=NOW)["quotes"], [])

    def test_one_cached_series_cannot_regress_or_block_a_fresh_other_series(self):
        previous = payload()
        previous["sources"] = [self.source("KXSB")]
        old = NOW - dt.timedelta(seconds=30)
        incoming = payload([dict(quote(), quoteAsOf=kalshi.iso(old), probability=.1), quote(market("bye"))])
        incoming.update(completedSeries=["KXSB", "KXNFL1SEED"],
                        sources=[self.source("KXSB", old), self.source("KXNFL1SEED")])
        result = kalshi.merge_futures_snapshots(previous, incoming, now=NOW)
        self.assertEqual(result["completedSeries"], ["KXNFL1SEED"])
        self.assertEqual(next(row for row in result["quotes"] if row["metric"] == "champion")["probability"], .165)
        self.assertEqual(len(result["quotes"]), 2)

    def test_completed_closure_survives_unrelated_refresh_and_blocks_cached_resurrection(self):
        old = NOW - dt.timedelta(minutes=2)
        previous = payload([dict(quote(), quoteAsOf=kalshi.iso(old))])
        previous["sources"] = [self.source("KXSB", old)]
        closure = payload([])
        closure.update(completedSeries=["KXSB"], sources=[self.source("KXSB")])
        closed = kalshi.merge_futures_snapshots(previous, closure, now=NOW)
        unrelated = payload([quote(market("bye"))])
        unrelated.update(completedSeries=["KXNFL1SEED"], sources=[self.source("KXNFL1SEED")])
        refreshed = kalshi.merge_futures_snapshots(closed, unrelated, now=NOW)
        self.assertEqual(refreshed["seriesAsOf"]["KXSB"], kalshi.iso(NOW))
        cached = payload([dict(quote(), quoteAsOf=kalshi.iso(old))])
        cached.update(completedSeries=[], sources=[self.source("KXSB", old)])
        result = kalshi.merge_futures_snapshots(refreshed, cached, now=NOW)
        self.assertEqual([row["metric"] for row in result["quotes"]], ["bye"])

    def test_historical_coverage_can_remove_an_older_local_contract_without_new_observation(self):
        old = NOW - dt.timedelta(hours=2)
        closed_at = NOW - dt.timedelta(hours=1)
        previous = payload([dict(quote(), quoteAsOf=kalshi.iso(old))])
        previous["sources"] = [self.source("KXSB", old)]
        incoming = payload([])
        incoming.update(completedSeries=[], seriesAsOf={"KXSB": kalshi.iso(closed_at)},
                        sources=[self.source("KXSB", closed_at)])
        result = kalshi.merge_futures_snapshots(previous, incoming, now=NOW)
        self.assertEqual(result["quotes"], [])
        self.assertEqual(result["seriesAsOf"]["KXSB"], kalshi.iso(closed_at))
        self.assertEqual(result["completedSeries"], [])

    def test_failed_series_history_is_not_promoted_to_current_completed_coverage(self):
        previous = payload()
        previous["sources"] = [self.source("KXSB")]
        incoming = payload([quote(market("bye"))])
        incoming.update(completedSeries=["KXNFL1SEED"], failedSeries=["KXSB"],
                        sources=[self.source("KXNFL1SEED")])
        merged = kalshi.merge_futures_snapshots(previous, incoming, now=NOW)
        normalized = kalshi.merge_futures_snapshots(None, merged, now=NOW)
        self.assertEqual(normalized["completedSeries"], ["KXNFL1SEED"])
        self.assertEqual(normalized["failedSeries"], ["KXSB"])
        self.assertEqual(normalized["seriesAsOf"]["KXSB"], kalshi.iso(NOW))

    def test_overlapping_collection_times_cannot_regress_aggregate_capture(self):
        previous = payload()
        previous["sources"] = [self.source("KXSB")]
        incoming = payload([quote(market("bye"))])
        incoming.update(capturedAt=kalshi.iso(NOW - dt.timedelta(seconds=10)),
            source={"fetchedAt": kalshi.iso(NOW + dt.timedelta(seconds=10))},
            completedSeries=["KXNFL1SEED"], sources=[self.source("KXNFL1SEED")])
        result = kalshi.merge_futures_snapshots(previous, incoming, now=NOW)
        self.assertEqual(result["capturedAt"], kalshi.iso(NOW))
        self.assertEqual(result["source"]["fetchedAt"], kalshi.iso(NOW + dt.timedelta(seconds=10)))


class FuturesIdentityTests(unittest.TestCase):
    def test_bills_super_bowl_current_book_is_not_stale_last_trade_or_game_tie_math(self):
        result = quote()
        self.assertAlmostEqual(result["probability"], .165)
        self.assertEqual(result["lastPrice"], .18)
        self.assertEqual(result["metric"], "champion")
        self.assertEqual(result["priceBasis"], "bid_ask_midpoint")
        self.assertEqual(result["quoteAsOf"], kalshi.iso(NOW))
        self.assertFalse(result["quoteTimestampAvailable"])
        self.assertIn("kxsb-27", result["marketUrl"])

    def test_every_supported_metric_is_explicit_and_keeps_nflverse_team_ids(self):
        metrics = ["champion", "playoff", "conference", "division", "bye", "seed1", "seed2", "seed7", "seedLe1", "seedLe2", "seedLe7"]
        for team in ("BUF", "JAC", "LAR", "LAC", "NYG", "NYJ"):
            for metric in metrics:
                with self.subTest(team=team, metric=metric):
                    result = quote(market(metric, team))
                    self.assertEqual(result["metric"], metric)
                    self.assertEqual(result["teamId"], {"JAC": "JAX", "LAR": "LA"}.get(team, team))

    def test_wrong_championship_year_conference_division_or_team_are_rejected(self):
        cases = [
            market(ticker="KXSB-26-BUF", event_ticker="KXSB-26"),
            market(event_ticker="KXSB-28"),
            market(yes_sub_title="Baltimore"),
            market(rules_primary="If Buffalo wins the 2026 Pro Football Championship, then the market resolves to Yes."),
            market("conference", ticker="KXNFLNFCCHAMP-27-BUF", event_ticker="KXNFLNFCCHAMP-27"),
            market("division", ticker="KXNFLAFCWEST-27-BUF", event_ticker="KXNFLAFCWEST-27"),
            market("playoff", title="Will Buffalo be one of the 2025-26 Pro Football playoff qualifiers?"),
            market("seed2", ticker="KXNFLSEED-27NFC2-BUF", event_ticker="KXNFLSEED-27NFC2"),
            market("seedLe2", cap_strike=3.5),
            market("seedLe2", strike_type="greater"),
            market("conference", rules_primary="If Buffalo reaches the AFC Championship, then the market resolves to Yes."),
            market("bye", ticker="KXNFL1SEED-AFC27-BUF", event_ticker="KXNFL1SEED-AFC27"),
            market("bye", ticker="KXNFL1SEED-NFC26-BUF", event_ticker="KXNFL1SEED-NFC26"),
            market("bye", event_ticker="KXNFL1SEED-AFC25"),
            market("bye", rules_primary="If Buffalo wins the Pro Football AFC Championship, then the market resolves to Yes."),
            market("bye", rules_primary=market("bye")["rules_primary"].replace("2026-2027", "2025-2026")),
            market("bye", rules_primary=market("bye")["rules_primary"].replace("#1 seed", "#2 seed")),
        ]
        for row in cases:
            with self.subTest(ticker=row["ticker"]), self.assertRaises(kalshi.KalshiError):
                quote(row)

    def test_dedicated_first_seed_market_uses_live_book_and_regular_season_year(self):
        result = quote(market("bye", yes_bid_dollars="0.5700", yes_ask_dollars="0.5900",
                              last_price_dollars="0.5700"))
        self.assertEqual(result["ticker"], "KXNFL1SEED-AFC26-BUF")
        self.assertEqual(result["metric"], "bye")
        self.assertAlmostEqual(result["probability"], .58)
        self.assertEqual(result["marketUrl"], "https://kalshi.com/markets/kxnfl1seed/pro-football-afc-1-seed/kxnfl1seed-afc26?op_market_ticker=KXNFL1SEED-AFC26-BUF")
        nfc = quote(market("bye", "LAR"))
        self.assertEqual(nfc["teamId"], "LA")
        self.assertIn("/pro-football-nfc-1-seed/kxnfl1seed-nfc26", nfc["marketUrl"])

    def test_near_certain_or_impossible_boundary_books_preserve_quoted_bounds(self):
        high = quote(market("playoff", yes_bid_dollars="0.99", yes_ask_dollars="1.00", yes_ask_size_fp="0.00"))
        low = quote(market(yes_bid_dollars="0.00", yes_ask_dollars="0.01", yes_bid_size_fp="0.00"))
        self.assertAlmostEqual(high["probability"], .995)
        self.assertAlmostEqual(low["probability"], .005)
        self.assertEqual(high["priceBasis"], "one_sided_boundary_midpoint")
        self.assertEqual((high["yesBid"], high["yesAsk"]), (.99, 1))

    def test_wide_books_are_preserved_and_disclosed_not_replaced_by_stale_last_price(self):
        result = quote(market("seed2", yes_bid_dollars="0.11", yes_ask_dollars="0.17", last_price_dollars="0.21"))
        self.assertAlmostEqual(result["probability"], .14)
        self.assertAlmostEqual(result["spread"], .06)
        self.assertEqual(result["priceBasis"], "bid_ask_midpoint_wide")
        self.assertEqual(result["lastPrice"], .21)

    def test_empty_crossed_invalid_or_inactive_book_is_not_a_forecast(self):
        cases = [
            dict(yes_bid_dollars="0", yes_ask_dollars="1", yes_bid_size_fp="0", yes_ask_size_fp="0"),
            dict(yes_bid_dollars="0.5", yes_ask_dollars="0.4"),
            dict(yes_bid_dollars="NaN"), dict(yes_ask_size_fp="0"),
            dict(yes_bid_size_fp="-1"), dict(status="closed"), dict(result="yes"),
            dict(market_type="scalar"), dict(notional_value_dollars="10"),
            dict(close_time="2026-12-05T17:00:00Z"), dict(open_time="2026-12-06T17:00:00Z"),
        ]
        for changes in cases:
            with self.subTest(changes=changes), self.assertRaises(kalshi.KalshiError):
                quote(market(**changes))


class FuturesCollectionTests(unittest.TestCase):
    def test_futures_pagination_is_complete_and_repeated_pages_are_rejected(self):
        calls = []
        pages = [{"markets": [market()], "cursor": "next+a/b"},
                 {"markets": [market(team="KC")], "cursor": ""}]
        def fetch(url, **_kwargs):
            calls.append(url)
            return pages[len(calls) - 1], {"fetchedAt": kalshi.iso(NOW)}
        rows, _, warnings = kalshi._fetch_futures_series("KXSB", 2026, fetch, time.monotonic() + 10)
        self.assertEqual(len(rows), 2)
        self.assertEqual(warnings, [])
        self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlparse(calls[1]).query)["cursor"], ["next+a/b"])
        calls.clear()
        pages[1] = {"markets": [market()], "cursor": ""}
        with self.assertRaisesRegex(kalshi.KalshiError, "repeated a market"):
            kalshi._fetch_futures_series("KXSB", 2026, fetch, time.monotonic() + 10)

    def test_malformed_futures_response_and_expired_deadline_are_fatal(self):
        for page in ({"error": "temporary upstream failure"}, {"markets": [], "cursor": None},
                     {"markets": [None], "cursor": ""}):
            def fetch(_url, **_kwargs):
                return page, {"fetchedAt": kalshi.iso(NOW)}
            with self.subTest(page=page), self.assertRaises(kalshi.KalshiError):
                kalshi._fetch_futures_series("KXSB", 2026, fetch, time.monotonic() + 10)
        with self.assertRaisesRegex(kalshi.KalshiError, "deadline"):
            kalshi._fetch_futures_series("KXSB", 2026, fetch, time.monotonic() - 1)

    def test_public_export_fetches_each_family_and_uses_each_pages_actual_cache_age(self):
        calls = []
        def fetch(url, **_kwargs):
            params = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
            series = params["series_ticker"][0]
            calls.append(series)
            rows = [market()] if series == "KXSB" else [market("seedLe2")] if series == "KXNFLSEEDOU" else [market("bye")] if series == "KXNFL1SEED" else []
            age = 11 if series == "KXSB" else 3
            return {"markets": rows, "cursor": ""}, {"fetchedAt": kalshi.iso(NOW), "cacheAgeSeconds": age}
        result = kalshi.fetch_futures_snapshot(2026, fetcher=fetch)
        self.assertEqual(set(calls), set(kalshi.FUTURES_SERIES))
        self.assertEqual(len(result["quotes"]), 3)
        self.assertEqual(result["capturedAt"], kalshi.iso(NOW))
        champion = next(row for row in result["quotes"] if row["metric"] == "champion")
        threshold = next(row for row in result["quotes"] if row["metric"] == "seedLe2")
        self.assertEqual(champion["quoteAsOf"], kalshi.iso(NOW - dt.timedelta(seconds=11)))
        self.assertEqual(threshold["quoteAsOf"], kalshi.iso(NOW - dt.timedelta(seconds=3)))
        self.assertEqual(result["warnings"], [])

    def test_old_seasons_unsupported_rules_and_no_book_never_sneak_into_export(self):
        def fetch(url, **_kwargs):
            series = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)["series_ticker"][0]
            rows = [market(), market("champion", "KC", ticker="KXSB-26-KC", event_ticker="KXSB-26"),
                    market("champion", "MIA", rules_primary="Miami wins something else")] if series == "KXSB" else []
            return {"markets": rows, "cursor": ""}, {"fetchedAt": kalshi.iso(NOW)}
        result = kalshi.fetch_futures_snapshot(2026, fetcher=fetch)
        self.assertEqual([row["ticker"] for row in result["quotes"]], ["KXSB-27-BUF"])
        self.assertEqual(len(result["warnings"]), 1)

    def test_staleness_is_per_quote_and_metadata_update_never_refreshes_it(self):
        old = quote(market("playoff"))
        old["quoteAsOf"] = kalshi.iso(NOW - dt.timedelta(minutes=16))
        old["updated_time"] = kalshi.iso(NOW)
        result = kalshi.validate_futures(payload([quote(), old]), 2026, now=NOW)
        self.assertEqual(len(result["quotes"]), 1)
        self.assertIn("stale", result["warnings"][0])
        old["quoteAsOf"] = kalshi.iso(NOW - dt.timedelta(minutes=3))
        self.assertEqual(len(kalshi.validate_futures(payload([old]), 2026, now=NOW, max_age_seconds=120)["quotes"]), 0)

    def test_normalized_identity_price_bounds_and_time_are_rechecked(self):
        cases = [dict(teamId="KC"), dict(metric="playoff"), dict(seriesTicker="KXNFLPLAYOFF"),
                 dict(probability=.21), dict(spread=.9), dict(priceBasis="last_trade"),
                 dict(quoteAsOf=kalshi.iso(NOW + dt.timedelta(minutes=2)))]
        for changes in cases:
            with self.subTest(changes=changes):
                result = kalshi.validate_futures(payload([dict(quote(), **changes)]), 2026, now=NOW)
                self.assertEqual(result["quotes"], [])
                self.assertTrue(result["warnings"])
        with self.assertRaises(kalshi.KalshiError):
            kalshi.validate_futures(payload(), 2025, now=NOW)

    def test_quotes_are_never_normalized_to_force_an_invented_league_total(self):
        rows = [quote(market("champion", team)) for team in ("BUF", "KC")]
        result = kalshi.validate_futures(payload(rows), 2026, now=NOW)
        self.assertAlmostEqual(sum(row["probability"] for row in result["quotes"]), .33)
        self.assertFalse(any(row["metric"] == "bye" for row in result["quotes"]))

    def test_failed_futures_refresh_preserves_the_entire_previous_file(self):
        def fetch(url, **_kwargs):
            series = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)["series_ticker"][0]
            if series != "KXNFLGAME":
                raise kalshi.KalshiError("Temporary futures endpoint failure")
            return {"markets": [], "cursor": ""}, {"fetchedAt": kalshi.iso(NOW)}
        with tempfile.TemporaryDirectory() as directory, contextlib.redirect_stderr(io.StringIO()):
            output = Path(directory) / "kalshi.json"
            original = json.dumps({"previous": "complete snapshot"})
            output.write_text(original)
            self.assertEqual(kalshi.main(["--season", "2026", "--allow-empty", "--output", str(output)], fetcher=fetch), 1)
            self.assertEqual(output.read_text(), original)


if __name__ == "__main__":
    unittest.main()
