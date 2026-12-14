"""Offline checks for Polymarket's public conference seed books."""
import datetime as dt
import importlib.util
import json
import unittest
from pathlib import Path
from unittest import mock

SPEC = importlib.util.spec_from_file_location("seed_polymarket", Path(__file__).resolve().parents[1] / "seed_polymarket.py")
poly = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(poly)
NOW = dt.datetime(2026, 12, 14, 0, 10, tzinfo=dt.timezone.utc)


def market(name="Buffalo Bills", conference="AFC", **changes):
    return {"groupItemTitle": name,
            "question": f"Will the {name} be the {conference} #1 seed for the 2027 NFL Playoffs?",
            "active": True, "closed": False, "archived": False, "acceptingOrders": True,
            "outcomes": '["Yes", "No"]', "updatedAt": "2026-12-14T00:05:50.570215Z",
            "bestBid": .38, "bestAsk": .66, "lastTradePrice": .73, **changes}


class PolymarketTests(unittest.TestCase):
    def fetch(self, markets, conference="AFC", headers=None, **changes):
        slug = f"pro-football-2026-27-{conference.lower()}-1-seed"
        event = {"slug": slug, "title": f"Pro Football: 2026-27 {conference} #1 Seed",
                 "active": True, "closed": False, "archived": False, "markets": markets, **changes}
        response = mock.MagicMock(status=200, headers={"Content-Type": "application/json", **(headers or {})})
        response.read.return_value = json.dumps(event).encode()
        with mock.patch.object(poly.urllib.request, "urlopen") as get, mock.patch.object(poly, "dt", wraps=dt) as clock:
            clock.datetime.now.return_value = NOW
            get.return_value.__enter__.return_value = response
            result = poly.fetch_polymarket(2026, conference)
            self.assertEqual(get.call_args.args[0].full_url, f"https://gamma-api.polymarket.com/events/slug/{slug}")
            self.assertLessEqual(get.call_args.kwargs["timeout"], 6)
            return result

    def test_live_book_shape_keeps_two_sided_prices_and_original_clocks(self):
        book = self.fetch([market(), market("Denver Broncos", updatedAt="2026-12-14T00:09:59Z")],
                          headers={"Age": "120", "Date": "Mon, 14 Dec 2026 00:06:50 GMT"})
        self.assertEqual(book["provider"], "Polymarket")
        self.assertEqual(book["url"], "https://polymarket.com/event/pro-football-2026-27-afc-1-seed")
        self.assertEqual(book["observedAt"], "2026-12-14T00:06:50Z")
        self.assertEqual(book["prices"]["Buffalo Bills"], {"bid": .38, "ask": .66, "observedAt": "2026-12-14T00:05:50Z"})
        self.assertEqual(book["prices"]["Denver Broncos"]["observedAt"], book["observedAt"])
        nfc = self.fetch([market("San Francisco 49ers", "NFC"), market()], "NFC", headers={"Age": "60"})
        self.assertEqual(list(nfc["prices"]), ["San Francisco 49ers"])
        self.assertEqual(nfc["observedAt"], "2026-12-14T00:09:00Z")

    def test_bad_event_and_stale_response_fail_instead_of_clearing_book(self):
        for changes in [{"slug": "nfl-afc-1-seed"}, {"title": "Pro Football: 2026-27 NFC #1 Seed"},
                        {"closed": True}, {"active": False}, {"archived": True},
                        {"headers": {"Age": "901"}}, {"headers": {"Date": "Sun, 13 Dec 2026 23:54:00 GMT"}}]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.fetch([market()], **changes)
        with self.assertRaises(ValueError):
            poly.fetch_polymarket(2026, "NFL")

    def test_ambiguous_or_unusable_rows_do_not_erase_other_teams(self):
        book = self.fetch([market(), market(bestBid=.36), market("Denver Broncos")])
        self.assertEqual(list(book["prices"]), ["Denver Broncos"])
        for changes in [{"question": "Will the Buffalo Bills be the AFC #1 seed for the 2026 NFL Playoffs?"},
                        {"groupItemTitle": "Denver Broncos"}, {"outcomes": '["No", "Yes"]'},
                        {"outcomes": "broken"}, {"active": False}, {"closed": True}, {"archived": True},
                        {"acceptingOrders": False}, {"updatedAt": "2026-12-13T23:54:59Z"},
                        {"updatedAt": None}, {"updatedAt": "2026-12-14T00:14:00Z"},
                        {"updatedAt": "2026-12-14T00:09:10"}, {"bestBid": 0}, {"bestAsk": 1},
                        {"bestAsk": True}, {"bestBid": None}, {"bestBid": .7}, {"bestBid": float("nan")}]:
            with self.subTest(changes=changes):
                self.assertEqual(self.fetch([market(**changes)])["prices"], {})
