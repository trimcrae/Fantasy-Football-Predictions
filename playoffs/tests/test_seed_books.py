"""Offline fixtures use the public NFL 1st Seed table format."""
import datetime as dt
import importlib.util
import json
import unittest
from pathlib import Path
from unittest import mock

SPEC = importlib.util.spec_from_file_location("seed_books", Path(__file__).resolve().parents[1] / "seed_books.py")
books = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(books)
NOW = dt.datetime(2026, 12, 14, 0, 10, 0, tzinfo=dt.timezone.utc)
PAGE = """
<script>oc.currentDateTime = "2026-12-14 00:09:55";</script>
<table data-component-tag="ODDS_GRID" data-ename="NFL" data-mname="1st Seed"
       data-time="2027-02-17 00:00:00" data-sname="AFC">
<tr data-bid="11" data-bname="Buffalo Bills" data-initial-odds-state="11_FB_8/13_1.62_0,11_SK_8/13_1.62_0"></tr>
<tr data-bid="12" data-bname="Denver Broncos" data-initial-odds-state="12_FB_2_3_0,12_SK_2_3_0"></tr>
<tr data-bid="13" data-bname="Jacksonville Jaguars" data-initial-odds-state="13_FB_12_13_0,13_SK_12_13_0"></tr>
<tr data-bid="14" data-bname="Cleveland Browns" data-initial-odds-state="14_FB_500_501_0,14_SK__0_1"></tr>
</table>
"""


def parse(page=PAGE, **headers):
    response = mock.MagicMock(status=200, headers={"Content-Type": "text/html", **headers})
    response.__enter__.return_value = response
    response.read.return_value = page.encode()
    with mock.patch.object(books.urllib.request, "urlopen", return_value=response) as request, \
            mock.patch.object(books.dt, "datetime", wraps=dt.datetime) as clock:
        clock.now.return_value = NOW
        result = books._fetch_page(2026, "AFC")
        assert request.call_args.args[0].full_url == "https://www.oddschecker.com/american-football/nfl/afc/1st-seed"
        return result


class SeedBookTests(unittest.TestCase):
    def test_one_operator_across_affiliates_uses_unrounded_price_and_widest_field(self):
        book, = parse()
        self.assertEqual(book["provider"], "Betfair Sportsbook")
        self.assertEqual(book["odds"]["Buffalo Bills"], 1 + 8/13)
        self.assertEqual(book["odds"]["Denver Broncos"], 3)
        self.assertEqual(len(book["odds"]), 4)
        self.assertEqual(book["observedAt"], "2026-12-14T00:09:55Z")

    def test_paddy_power_cannot_win_selection_or_disqualify_an_eligible_field(self):
        # The excluded book covers a fourth contender that Sky Bet does not.
        mixed = PAGE.replace("_FB_", "_PP_").replace("14_PP_500_501_0", "14_PP_19_20_0")
        book, = parse(mixed)
        self.assertEqual(book["provider"], "Sky Bet")
        self.assertNotIn("Cleveland Browns", book["odds"])
        self.assertEqual(parse(mixed.replace("_SK_", "_OTHER_")), [])
        self.assertEqual(parse(mixed.replace("11_PP_8/13_1.62_0", "11_PP_invalid")), [book])

    def test_suspended_cells_do_not_supply_old_prices_or_hide_missing_contenders(self):
        # Without Jacksonville the FB total still exceeds 100%, but another
        # book identifies it as an active contender so only Sky Bet is usable.
        page = PAGE.replace("13_FB_12_13_0", "13_FB_12_13_1").replace("12_FB_2_3_0", "12_FB_1_2_0")
        page = page.replace("14_FB_500_501_0", "14_FB__0_1")
        book, = parse(page)
        self.assertEqual(book["provider"], "Sky Bet")
        self.assertNotIn("Cleveland Browns", book["odds"])
        self.assertEqual(parse(PAGE.replace("_0,", "_1,").replace('_0"', '_1"')), [])
        self.assertEqual(parse(PAGE.replace("8/13_1.62", "9_10")), [])

    def test_wrong_event_truncated_grid_and_broken_prices_fail_closed(self):
        for page in [PAGE.replace("AFC", "NFC"), PAGE.replace("2027-", "2026-"),
                     PAGE.replace("1st Seed", "Winner"), PAGE.replace("NFL", "NCAA"), PAGE + PAGE,
                     PAGE.replace("</table>", ""), PAGE.replace("Denver Broncos", "Buffalo Bills"),
                     PAGE.replace("11_FB", "12_FB"), PAGE.replace("8/13", "8/0"),
                     PAGE.replace("1.62", "NaN"), PAGE.replace("1.62", "1.15")]:
            with self.subTest(page=page), self.assertRaises(ValueError):
                parse(page)

    def test_freshness_uses_oldest_grid_or_transport_clock(self):
        self.assertEqual(parse(Date="Mon, 14 Dec 2026 00:09:00 GMT", Age="60")[0]["observedAt"],
                         "2026-12-14T00:09:00Z")
        for params in [dict(Age="901"), dict(Date="Sun, 13 Dec 2026 23:00:00 GMT"),
                       dict(page=PAGE.replace("00:09:55", "00:12:00")),
                       dict(page=PAGE.replace("2026-12-14", "2026-12-13")),
                       dict(page=PAGE.replace("currentDateTime", "invalidClock"))]:
            with self.subTest(params=params), self.assertRaises(ValueError):
                parse(**params)

    def test_official_json_listing_is_a_whole_book_fallback(self):
        market_id = books.MARKET_IDS[2026, "AFC"]
        row = {"eventName": "NFL", "marketName": "AFC#1st Seed", "marketId": market_id,
               "subeventType": "OUTRIGHT", "subeventName": "AFC", "marketTypeName": "1st Seed",
               "subeventStartTime": "2027-02-17T00:00:00Z",
               "bets": [{"betId": i, "marketId": market_id, "betName": team}
                        for i, team in enumerate(["Buffalo Bills", "Denver Broncos", "Cleveland Browns"])],
               "odds": [{"betId": i, "bookmakerCode": "SK", "status": status, "oddsDecimal": odds,
                         "oddsFractional": frac}
                        for i, (status, odds, frac) in enumerate([("ACTIVE", 1.5, "1/2"),
                                                                 ("ACTIVE", 2.5, "3/2"),
                                                                 ("FAILED", 101, "100/1")])]}
        response = mock.MagicMock(status=200, headers={"Content-Type": "application/json",
                                  "Date": "Mon, 14 Dec 2026 00:09:55 GMT"})
        response.__enter__.return_value = response
        with mock.patch.object(books, "_fetch_page", side_effect=TimeoutError), \
                mock.patch.object(books.urllib.request, "urlopen", return_value=response), \
                mock.patch.object(books.dt, "datetime", wraps=dt.datetime) as clock:
            clock.now.return_value = NOW
            excluded = [dict(quote, bookmakerCode="PP") for quote in row["odds"]]
            response.read.return_value = json.dumps([dict(row, odds=excluded)]).encode()
            self.assertEqual(books.fetch_books(2026, "AFC"), [])
            response.read.return_value = json.dumps([dict(row, odds=excluded + row["odds"])]).encode()
            book, = books.fetch_books(2026, "AFC")
            self.assertEqual(book["provider"], "Sky Bet")
            self.assertEqual(book["odds"], {"Buffalo Bills": 1.5, "Denver Broncos": 2.5})
            self.assertEqual(book["observedAt"], "2026-12-14T00:09:55Z")
            for changes in [{"marketName": "AFC#Winner"}, {"subeventName": "NFC"}, {"marketId": 1},
                            {"subeventStartTime": "2026-02-02T00:00:00Z"}, {"odds": row["odds"] * 2}]:
                response.read.return_value = json.dumps([{**row, **changes}]).encode()
                with self.assertRaises(ValueError):
                    books.fetch_books(2026, "AFC")
            with self.assertRaises(TimeoutError):
                books.fetch_books(2027, "AFC")

    def test_valid_withdrawal_never_uses_an_alternate_listing(self):
        with mock.patch.object(books, "_fetch_page", return_value=[]), mock.patch.object(books, "_fetch_api") as api:
            self.assertEqual(books.fetch_books(2026, "AFC"), [])
            api.assert_not_called()
