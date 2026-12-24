"""Offline tests for exact market identity, payout math, freshness, and safe refresh."""
import contextlib
import datetime as dt
import importlib.util
import io
import json
import tempfile
import unittest
import urllib.parse
from pathlib import Path
from unittest import mock

SPEC = importlib.util.spec_from_file_location("playoffs_kalshi", Path(__file__).resolve().parents[1] / "kalshi.py")
kalshi = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(kalshi)
NOW = dt.datetime(2026, 12, 5, 17, 14, 58, tzinfo=dt.timezone.utc)
EVENT = "KXNFLGAME-26DEC06BUFNE"


def game(**changes):
    return {"id": "2026_13_BUF_NE", "home": "NE", "away": "BUF", "week": 13,
        "kickoff": "2026-12-06T21:25:00Z", "status": "scheduled", "tieProbability": 0.01, **changes}


def market(side="NE", **changes):
    """Fields and quote levels from the verified public Dec. 6 BUF@NE contracts."""
    team = "New England" if side == "NE" else "Buffalo"
    bid, ask = ("0.2000", "0.2100") if side == "NE" else ("0.7900", "0.8000")
    return {"ticker": f"{EVENT}-{side}", "event_ticker": EVENT,
        "title": f"{team} wins", "yes_sub_title": team, "market_type": "binary", "status": "active", "result": "",
        "yes_bid_dollars": bid, "yes_ask_dollars": ask,
        "no_bid_dollars": str(1 - float(ask)), "no_ask_dollars": str(1 - float(bid)),
        "yes_bid_size_fp": "100.00", "yes_ask_size_fp": "200.00", "last_price_dollars": ask,
        "notional_value_dollars": "1.0000", "settlement_bounds_type": "default",
        "open_time": "2026-11-30T23:35:00Z", "updated_time": "2026-11-30T23:35:54.246116Z",
        "close_time": "2026-12-08T21:25:00Z", "expected_expiration_time": "2026-12-07T00:25:00Z",
        "rules_primary": f"If {team} wins the Buffalo vs New England Pro Football game originally scheduled for Dec 6, 2026, then the market resolves to Yes.",
        "rules_secondary": "If the game ends in a tie, the market will resolve to $0.50 for each team.", **changes}


def payload(markets=None, captured=None, **changes):
    return {"schemaVersion": 1, "season": 2026, "capturedAt": captured or kalshi.iso(NOW),
        "markets": [market(), market("BUF")] if markets is None else markets,
        "source": {"name": "Kalshi", "fetchedAt": kalshi.iso(NOW), "cacheAgeSeconds": 0},
        "warnings": [], **changes}


def page_fetcher(pages):
    calls = []
    def fetch(url, **_kwargs):
        series = urllib.parse.parse_qs(urllib.parse.urlparse(url).query).get("series_ticker", [""])[0]
        if series != "KXNFLGAME":
            return {"markets": [], "cursor": ""}, {"fetchedAt": kalshi.iso(NOW), "cacheAgeSeconds": 0}
        calls.append(url)
        index = len(calls) - 1
        return pages[index], {"fetchedAt": kalshi.iso(NOW + dt.timedelta(seconds=index)), "cacheAgeSeconds": index}
    return fetch, calls


class KalshiQuoteTests(unittest.TestCase):
    def quote(self, rows=None, selected=None):
        return kalshi.quote_for_game(rows or [market(), market("BUF")], selected or game(),
            captured_at=kalshi.iso(NOW), now=NOW)

    def test_midpoint_payout_separates_half_tie_from_outright_win(self):
        quote = self.quote()
        self.assertAlmostEqual(quote["marketHomeProbability"], 0.205)
        self.assertAlmostEqual(quote["homeWinProbability"], 0.2 / 0.99)
        self.assertAlmostEqual(quote["homeWinProbability"] * (1 - quote["tieProbability"]) + quote["tieProbability"] / 2, 0.205)
        self.assertAlmostEqual(quote["bidAskSpread"], 0.01)
        self.assertEqual(quote["marketUrl"], "https://kalshi.com/markets/kxnflgame/bills-vs-patriots/kxnflgame-26dec06bufne")
        self.assertEqual(len(quote["marketTickers"]), 2)

    def test_snapshot_keeps_the_validated_bid_and_ask_of_each_game_contract(self):
        quote = self.quote([market(yes_bid_dollars="0.19", yes_ask_dollars="0.25"),
                            market("BUF", yes_bid_dollars="0.74", yes_ask_dollars="0.79")])
        for side, ticker, bid, ask in (("homeBook", "NE", .19, .25), ("awayBook", "BUF", .74, .79)):
            book = quote[side]
            self.assertEqual(book["ticker"], EVENT + "-" + ticker)
            self.assertEqual((book["bid"], book["ask"]), (bid, ask))
            self.assertAlmostEqual(book["midpoint"], (bid + ask) / 2)
            self.assertAlmostEqual(book["spread"], ask - bid)
        self.assertAlmostEqual(quote["marketHomeProbability"], .22 / (.22 + .765))
        self.assertIsNone(self.quote([market()])["awayBook"])

    def test_one_contract_supplies_complement_for_either_team(self):
        home = self.quote([market()])
        away = self.quote([market("BUF")])
        self.assertAlmostEqual(home["homeWinProbability"], away["homeWinProbability"])
        self.assertEqual(home["marketTickers"], [EVENT + "-NE"])

    def test_empty_counterpart_does_not_discard_an_available_valid_contract(self):
        quote = self.quote([market(), market("BUF", yes_ask_size_fp="0.00")])
        self.assertEqual(quote["marketTickers"], [EVENT + "-NE"])

    def test_wide_valid_quotes_are_allowed_and_the_spread_is_disclosed(self):
        quote = self.quote([market(yes_bid_dollars="0.1000", yes_ask_dollars="0.9000")])
        self.assertAlmostEqual(quote["marketHomeProbability"], 0.5)
        self.assertAlmostEqual(quote["bidAskSpread"], 0.8)
        self.assertIn("80 cents", quote["probabilityDetail"])

    def test_tie_assumption_is_bounded_to_make_the_half_payout_feasible(self):
        quote = self.quote([market(yes_bid_dollars="0.0010", yes_ask_dollars="0.0030")], game(tieProbability=0.03))
        self.assertAlmostEqual(quote["tieProbability"], 0.004)
        self.assertAlmostEqual(quote["homeWinProbability"], 0)
        all_tie = self.quote([market(yes_bid_dollars="0.49", yes_ask_dollars="0.51")], game(tieProbability=1))
        self.assertEqual(all_tie["tieProbability"], 1)
        self.assertEqual(all_tie["homeWinProbability"], 0.5)

    def test_unknown_extra_strike_or_duplicate_team_is_rejected(self):
        with self.assertRaises(kalshi.KalshiError):
            self.quote([market(), market("BUF"), market(ticker=EVENT + "-TIE", yes_sub_title="Tie")])
        with self.assertRaisesRegex(kalshi.KalshiError, "extra strike"):
            self.quote([market(ticker=EVENT + "-TIE", yes_sub_title="Tie")])
        with self.assertRaisesRegex(kalshi.KalshiError, "Duplicate"):
            self.quote([market(), market()])

    def test_market_must_describe_the_exact_full_game_team_and_settlement(self):
        cases = [
            market(yes_sub_title="Buffalo"),
            market(rules_primary="If New England wins the first half, the market resolves Yes."),
            market(rules_secondary="A tie resolves No."),
            market(event_ticker="KXNFLGAME-26DEC13BUFNE"),
            market(market_type="scalar"),
            market(notional_value_dollars="10.0000"),
            market(settlement_bounds_type="floor"),
        ]
        for row in cases:
            with self.subTest(row=row), self.assertRaises(kalshi.KalshiError):
                self.quote([row])

    def test_invalid_crossed_empty_or_inactive_quotes_never_supply_probabilities(self):
        cases = [
            market(yes_bid_dollars="0.5", yes_ask_dollars="0.4"),
            market(yes_bid_dollars="NaN"), market(yes_ask_dollars="2"),
            market(yes_bid_size_fp="0.00"), market(yes_ask_size_fp="-1"),
            market(status="inactive"), market(result="yes"),
            market(close_time="2026-12-05T17:00:00Z"),
        ]
        for row in cases:
            with self.subTest(row=row), self.assertRaisesRegex(kalshi.KalshiError, "No valid"):
                self.quote([row])

    def test_eastern_date_aliases_and_exact_home_away_mapping(self):
        selected = game(home="LA", away="JAX", kickoff="2026-12-08T01:15:00Z")
        self.assertEqual(kalshi.expected_event_ticker(selected), "KXNFLGAME-26DEC07JACLAR")
        self.assertNotEqual(kalshi.expected_event_ticker(game(home="BUF", away="NE")), EVENT)
        self.assertEqual(kalshi.expected_event_ticker(game(kickoffTbd=True)), EVENT)
        for value in (None, "", "not-a-date", "2026-13-40T18:00:00Z"):
            with self.subTest(kickoff=value), self.assertRaises(kalshi.KalshiError):
                kalshi.expected_event_ticker(game(kickoff=value, kickoffTbd=True))

    def test_stale_metadata_is_not_treated_as_stale_quotes(self):
        rows = [market(updated_time="2020-01-01T00:00:00Z")]
        quotes = kalshi.quotes_for_games(payload(rows), [game()], now=NOW)
        self.assertEqual(quotes[game()["id"]]["quoteAsOf"], kalshi.iso(NOW))

    def test_active_game_requires_fresher_quotes_than_future_game(self):
        old = payload(captured=kalshi.iso(NOW - dt.timedelta(minutes=3)))
        self.assertIn(game()["id"], kalshi.quotes_for_games(old, [game()], now=NOW))
        self.assertEqual(kalshi.quotes_for_games(old, [game(status="in_progress")], now=NOW), {})
        old["capturedAt"] = kalshi.iso(NOW - dt.timedelta(minutes=16))
        self.assertEqual(kalshi.quotes_for_games(old, [game()], now=NOW), {})

    def test_source_cache_age_and_earliest_observation_are_used(self):
        snapshot = payload()
        snapshot["source"]["fetchedAt"] = kalshi.iso(NOW - dt.timedelta(seconds=50))
        snapshot["source"]["cacheAgeSeconds"] = 20
        quotes = kalshi.quotes_for_games(snapshot, [game(status="in_progress")], now=NOW)
        self.assertEqual(quotes[game()["id"]]["quoteAsOf"], kalshi.iso(NOW - dt.timedelta(seconds=70)))
        snapshot["source"]["cacheAgeSeconds"] = 80
        self.assertEqual(kalshi.quotes_for_games(snapshot, [game(status="in_progress")], now=NOW), {})

    def test_wrong_season_and_final_results_do_not_get_overwritten(self):
        self.assertEqual(kalshi.quotes_for_games(payload(season=2025), [game()], now=NOW), {})
        self.assertEqual(kalshi.quotes_for_games(payload(), [game(status="final")], now=NOW), {})

    def test_tbd_hour_can_match_an_exact_known_date_but_never_a_different_date(self):
        warnings = []
        quotes = kalshi.quotes_for_games(payload(), [game(kickoffTbd=True)], now=NOW, warnings=warnings)
        self.assertIn(game()["id"], quotes)
        self.assertEqual(warnings, [])
        different_day = game(kickoffTbd=True, kickoff="2026-12-07T18:00:00Z")
        self.assertEqual(kalshi.quotes_for_games(payload(), [different_day], now=NOW), {})


class KalshiExporterTests(unittest.TestCase):
    def test_all_pages_are_fetched_and_earliest_capture_is_preserved(self):
        fetcher, calls = page_fetcher([{"markets": [market()], "cursor": "next+a/b"}, {"markets": [market("BUF")], "cursor": ""}])
        result = kalshi.fetch_snapshot(2026, fetcher=fetcher)
        self.assertEqual(len(result["markets"]), 2)
        self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlparse(calls[1]).query)["cursor"], ["next+a/b"])
        self.assertEqual(result["capturedAt"], kalshi.iso(NOW))
        self.assertEqual(result["source"]["fetchedAt"], kalshi.iso(NOW + dt.timedelta(seconds=1)))
        self.assertEqual(result["source"]["cacheAgeSeconds"], 1)
        self.assertFalse(result["source"]["quoteTimestampAvailable"])

    def test_january_of_next_calendar_year_belongs_to_the_same_season(self):
        january = market(ticker="KXNFLGAME-27JAN03BUFNE-NE", event_ticker="KXNFLGAME-27JAN03BUFNE")
        last_season = market(ticker="KXNFLGAME-26JAN04BUFNE-NE", event_ticker="KXNFLGAME-26JAN04BUFNE")
        fetcher, _ = page_fetcher([{"markets": [market(), january, last_season], "cursor": ""}])
        result = kalshi.fetch_snapshot(2026, fetcher=fetcher)
        self.assertEqual(len(result["markets"]), 2)
        self.assertIn(january["ticker"], [row["ticker"] for row in result["markets"]])
        self.assertNotIn(last_season["ticker"], [row["ticker"] for row in result["markets"]])

    def test_unknown_fields_are_not_republished(self):
        fetcher, _ = page_fetcher([{"markets": [market(unrelated_field={"private": "unnecessary"})], "cursor": ""}])
        result = kalshi.fetch_snapshot(2026, fetcher=fetcher)
        self.assertNotIn("unrelated_field", result["markets"][0])
        self.assertIn("rules_primary", result["markets"][0])
        self.assertIn("updated_time", result["markets"][0])

    def test_repeated_cursor_or_ticker_never_publishes_a_partial_feed(self):
        cases = [
            [{"markets": [market()], "cursor": "again"}, {"markets": [market("BUF")], "cursor": "again"}],
            [{"markets": [market()], "cursor": "again"}, {"markets": [market()], "cursor": ""}],
        ]
        for pages in cases:
            fetcher, _ = page_fetcher(pages)
            with self.assertRaises(kalshi.KalshiError):
                kalshi.fetch_snapshot(2026, fetcher=fetcher)

    def test_empty_response_requires_explicit_permission(self):
        fetcher, _ = page_fetcher([{"markets": [], "cursor": ""}])
        with self.assertRaisesRegex(kalshi.KalshiError, "allow-empty"):
            kalshi.fetch_snapshot(2026, fetcher=fetcher)
        fetcher, _ = page_fetcher([{"markets": [], "cursor": ""}])
        allowed = kalshi.fetch_snapshot(2026, fetcher=fetcher, allow_empty=True)
        self.assertEqual(allowed["markets"], [])
        self.assertTrue(allowed["warnings"])

    def test_malformed_response_and_unknown_status_are_rejected(self):
        for page in [{"error": "service unavailable"}, {"markets": [], "cursor": None},
                     {"markets": [market(status="unknown")], "cursor": ""}]:
            fetcher, _ = page_fetcher([page])
            with self.assertRaises(kalshi.KalshiError):
                kalshi.fetch_snapshot(2026, fetcher=fetcher)
        with self.assertRaises(kalshi.KalshiError):
            kalshi._strict_json(b'{"markets": [NaN]}')
        with self.assertRaises(kalshi.KalshiError):
            kalshi._strict_json(b'<html>temporary error</html>')

    def test_public_request_sends_no_origin_credentials_and_checks_response(self):
        body = json.dumps({"markets": [], "cursor": ""}).encode()
        response = mock.MagicMock()
        response.__enter__.return_value = response
        response.status = 200
        response.headers = {"Content-Type": "application/json", "Age": "3"}
        response.read.return_value = body
        with mock.patch.object(kalshi.urllib.request, "urlopen", return_value=response) as opened:
            data, meta = kalshi.fetch_json(kalshi.SOURCE_URL)
            headers = dict(opened.call_args.args[0].header_items())
        self.assertEqual(data["markets"], [])
        self.assertEqual(meta["cacheAgeSeconds"], 3)
        self.assertNotIn("Origin", headers)
        self.assertNotIn("Authorization", headers)
        response.status = 503
        with mock.patch.object(kalshi.urllib.request, "urlopen", return_value=response), self.assertRaises(kalshi.KalshiError):
            kalshi.fetch_json(kalshi.SOURCE_URL)

    def test_http_rate_limit_preserves_retry_after_without_retrying_inside_request(self):
        error = kalshi.urllib.error.HTTPError(kalshi.SOURCE_URL, 429, "Too many requests",
                                             {"Retry-After": "180"}, None)
        with mock.patch.object(kalshi.urllib.request, "urlopen", side_effect=error) as opened, \
                mock.patch.object(kalshi.time, "sleep") as sleeping, self.assertRaises(kalshi.KalshiError) as caught:
            kalshi.fetch_json(kalshi.SOURCE_URL)
        self.assertIn("Kalshi returned HTTP 429 for KXNFLGAME", str(caught.exception))
        self.assertEqual(caught.exception.retry_after, 180)
        self.assertEqual(opened.call_count, 1)
        sleeping.assert_not_called()

    def test_http_rate_limit_preserves_documented_bucket_headers(self):
        error = kalshi.urllib.error.HTTPError(kalshi.SOURCE_URL, 429, "Too many requests",
            {"X-RateLimit-Limit": "20", "X-RateLimit-Remaining": "0",
             "X-RateLimit-Reset": "1.5", "X-RateLimit-Cost": "10"}, None)
        with mock.patch.object(kalshi.urllib.request, "urlopen", side_effect=error), \
                self.assertRaises(kalshi.KalshiError) as caught:
            kalshi.fetch_json(kalshi.SOURCE_URL)
        self.assertEqual(caught.exception.status_code, 429)
        self.assertEqual(caught.exception.retry_after, 1.5)
        self.assertEqual(caught.exception.rate_limit["remaining"], 0)
        self.assertIn("reset=1.5", str(caught.exception))

    def test_retry_after_accepts_http_dates_and_ignores_invalid_values(self):
        self.assertEqual(kalshi.retry_after_seconds("Sat, 05 Dec 2026 17:17:58 GMT", now=NOW), 180)
        self.assertEqual(kalshi.retry_after_seconds("Sat, 05 Dec 2026 17:00:00 GMT", now=NOW), 0)
        for value in [None, "", "later", "-1", "NaN", "Infinity"]:
            with self.subTest(value=value):
                self.assertIsNone(kalshi.retry_after_seconds(value, now=NOW))

    def test_network_failure_and_failed_atomic_replace_preserve_previous_file(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "kalshi.json"
            original = '{"previous": "good snapshot"}\n'
            output.write_text(original)
            def failed(*_args, **_kwargs):
                raise kalshi.KalshiError("Temporary upstream failure")
            with contextlib.redirect_stderr(io.StringIO()):
                result = kalshi.main(["--season", "2026", "--output", str(output)], fetcher=failed)
            self.assertEqual(result, 1)
            self.assertEqual(output.read_text(), original)
            fetcher, _ = page_fetcher([{"markets": [market()], "cursor": ""}])
            with mock.patch.object(kalshi.os, "replace", side_effect=OSError("disk error")), contextlib.redirect_stderr(io.StringIO()):
                result = kalshi.main(["--season", "2026", "--output", str(output)], fetcher=fetcher)
            self.assertEqual(result, 1)
            self.assertEqual(output.read_text(), original)
            self.assertEqual(list(Path(directory).glob(".kalshi-*")), [])

    def test_successful_cli_writes_complete_schema(self):
        fetcher, _ = page_fetcher([{"markets": [market(), market("BUF")], "cursor": ""}])
        with tempfile.TemporaryDirectory() as directory, contextlib.redirect_stdout(io.StringIO()):
            output = Path(directory) / "kalshi.json"
            self.assertEqual(kalshi.main(["--season", "2026", "--output", str(output)], fetcher=fetcher), 0)
            result = json.loads(output.read_text())
            self.assertEqual(len(result["markets"]), 2)
            self.assertEqual(result["futures"]["season"], 2026)
            self.assertEqual(result["futures"]["quotes"], [])


if __name__ == "__main__":
    unittest.main()
