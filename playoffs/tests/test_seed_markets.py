"""First-seed feed isolation and source clocks. No external calls."""
import datetime as dt
import sys
import unittest
from pathlib import Path
from unittest.mock import call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from kalshi import iso
import seed_markets as markets

NOW = dt.datetime(2026, 12, 14, 0, 10, 0, tzinfo=dt.timezone.utc)
TEAMS = [{"id": "BUF", "name": "Buffalo Bills", "conference": "AFC"},
         {"id": "DEN", "name": "Denver Broncos", "conference": "AFC"}]


def listing(age, team="BUF"):
    observed = iso(NOW - dt.timedelta(seconds=age))
    return {"provider": "Polymarket", "observedAt": observed,
            "prices": {team: {"bid": .4, "ask": .6, "observedAt": observed}}}


def data(afc=None, nfc=None):
    return {"version": 1, "season": 2026,
            "books": {key: book for key, book in (("AFC-Polymarket", afc), ("NFC-Polymarket", nfc))
                      if book is not None}}


class MarketTest(unittest.TestCase):
    def test_polymarket_outage_in_one_conference_keeps_the_other(self):
        def fetch(season, conference):
            if conference == "NFC":
                raise TimeoutError
            return listing(80, "Buffalo Bills")

        with patch.object(markets, "fetch_polymarket", side_effect=fetch) as fetch_market, patch("builtins.print"):
            collection = markets.fetch_seed_markets(2026, TEAMS)
        self.assertCountEqual(fetch_market.call_args_list, [call(2026, "AFC"), call(2026, "NFC")])
        self.assertEqual(collection, data(afc=listing(80)))

    def test_unexpected_team_and_provider_are_rejected(self):
        for book in (listing(0, "Seattle Seahawks"), dict(listing(0, "Buffalo Bills"), provider="Other")):
            with self.subTest(book=book), patch.object(markets, "fetch_polymarket", return_value=book):
                with self.assertRaises(ValueError):
                    markets._fetch(2026, "AFC", TEAMS)

    def test_only_polymarket_can_contribute_from_previous_or_incoming_publications(self):
        current = data(afc=listing(30))
        for provider in ("Paddy Power", "Sky Bet", "Betfair Sportsbook", "Other"):
            with self.subTest(provider=provider):
                old = data(afc=dict(listing(0), provider=provider))
                old["books"]["AFC-Flutter"] = {"provider": provider, "observedAt": iso(NOW), "odds": {"BUF": 1.6}}
                old["books"]["NFC-Other"] = listing(0)
                self.assertIsNone(markets.merge_seed_markets(old, None, 2026, NOW))
                self.assertEqual(markets.merge_seed_markets(old, current, 2026, NOW), current)
                self.assertEqual(markets.merge_seed_markets(current, old, 2026, NOW), current)

    def test_full_book_replacement_preserves_clocks_and_drops_stale_quotes(self):
        old = data(afc=listing(50), nfc=listing(500, "SEA"))
        new = data(afc=listing(200), nfc=listing(100, "SEA"))
        merged = markets.merge_seed_markets(old, new, 2026, NOW)
        self.assertEqual(merged, data(afc=listing(50), nfc=listing(100, "SEA")))
        self.assertEqual(markets.merge_seed_markets(merged, None, 2026, NOW), merged)
        self.assertIsNone(markets.merge_seed_markets(merged, None, 2027, NOW))
        self.assertIsNone(markets.merge_seed_markets(merged, None, 2026, NOW + dt.timedelta(minutes=15)))
        for withdrawal in ({"observedAt": iso(NOW), "withdrawn": True}, dict(listing(0), prices={})):
            withdrawn = data(afc=withdrawal, nfc=listing(100, "SEA"))
            self.assertEqual(markets.merge_seed_markets(merged, data(afc=withdrawal), 2026, NOW), withdrawn)
            self.assertEqual(markets.merge_seed_markets(withdrawn, merged, 2026, NOW), withdrawn)

    def test_team_quotes_expire_individually_even_with_a_recent_book(self):
        book = listing(0)
        book["prices"].update(DEN={"observedAt": iso(NOW - dt.timedelta(seconds=901))},
                              KC={"observedAt": "bad"}, NYJ={"observedAt": iso(NOW + dt.timedelta(seconds=10))})
        merged = markets.merge_seed_markets(data(afc=book), None, 2026, NOW)
        self.assertEqual(merged, data(afc=listing(0)))
        self.assertIn("DEN", book["prices"])
