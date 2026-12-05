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

SPEC = importlib.util.spec_from_file_location("futures_kalshi", Path(__file__).resolve().parents[1] / "kalshi.py")
kalshi = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(kalshi)
NOW = dt.datetime(2026, 12, 5, 18, 0, 28, tzinfo=dt.timezone.utc)


def market(metric="champion", team="BUF", **changes):
    """Representative public 2026-season rules; no network required."""
    label = kalshi.TEAM_LABELS[team]
    conference, division = kalshi.TEAM_ALIGNMENT[team]
    fields = {}
    if metric == "champion":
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
        metrics = ["champion", "playoff", "conference", "division", "seed1", "seed2", "seed7", "seedLe1", "seedLe2", "seedLe7"]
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
        ]
        for row in cases:
            with self.subTest(ticker=row["ticker"]), self.assertRaises(kalshi.KalshiError):
                quote(row)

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
            rows = [market()] if series == "KXSB" else [market("seedLe2")] if series == "KXNFLSEEDOU" else []
            age = 11 if series == "KXSB" else 3
            return {"markets": rows, "cursor": ""}, {"fetchedAt": kalshi.iso(NOW), "cacheAgeSeconds": age}
        result = kalshi.fetch_futures_snapshot(2026, fetcher=fetch)
        self.assertEqual(set(calls), set(kalshi.FUTURES_SERIES))
        self.assertEqual(len(result["quotes"]), 2)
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
