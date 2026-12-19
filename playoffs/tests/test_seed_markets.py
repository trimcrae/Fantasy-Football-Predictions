"""First-seed feed isolation and source clocks. No external calls."""
import datetime as dt
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import seed_markets as markets

NOW = dt.datetime(2026, 12, 14, 0, 10, 0, tzinfo=dt.timezone.utc)
TEAMS = [{"id": "BUF", "name": "Buffalo Bills", "conference": "AFC"},
         {"id": "DEN", "name": "Denver Broncos", "conference": "AFC"}]


def listing(age):
    return {"provider": "Sky Bet", "observedAt": markets.iso(NOW - dt.timedelta(seconds=age)),
            "odds": {"Buffalo Bills": 1.6, "Denver Broncos": 2.5}}


class MarketTest(unittest.TestCase):
    def test_one_outage_and_wrong_conference_leave_valid_book(self):
        with patch.object(markets, 'fetch_books', return_value=[listing(80)]), \
                patch.object(markets, 'fetch_polymarket', side_effect=TimeoutError), patch('builtins.print'):
            collection = markets.fetch_seed_markets(2026, TEAMS)
        self.assertEqual(list(collection['books']), ['AFC-Flutter'])
        afc = collection['books']['AFC-Flutter']
        self.assertEqual(afc['odds'], {'BUF': 1.6, 'DEN': 2.5})
        self.assertEqual(afc['observedAt'], listing(80)['observedAt'])

    def test_paddy_power_cannot_be_selected_or_reused_from_a_previous_publication(self):
        excluded = dict(listing(0), provider="Paddy Power")
        eligible = listing(30)
        with patch.object(markets, 'fetch_books', return_value=[excluded, eligible]):
            book = markets._fetch(2026, "AFC", "Flutter", TEAMS)
        self.assertEqual(book["provider"], "Sky Bet")
        with patch.object(markets, 'fetch_books', return_value=[excluded]):
            self.assertTrue(markets._fetch(2026, "AFC", "Flutter", TEAMS)["withdrawn"])
        old = {"version": 1, "season": 2026, "books": {"AFC-Flutter": excluded, "NFC-Flutter": excluded}}
        current = {"version": 1, "season": 2026, "books": {"AFC-Flutter": eligible}}
        self.assertIsNone(markets.merge_seed_markets(old, None, 2026, NOW))
        self.assertEqual(markets.merge_seed_markets(old, current, 2026, NOW), current)
        self.assertEqual(markets.merge_seed_markets(current, old, 2026, NOW), current)

    def test_full_book_replacement_preserves_clocks_and_drops_stale_quotes(self):
        def data(**books):
            return {"version": 1, "season": 2026, "books": books}

        old = data(afc=listing(50), nfc=listing(500))
        new = data(afc=listing(200), nfc=listing(100))
        merged = markets.merge_seed_markets(old, new, 2026, NOW)
        self.assertEqual(merged, data(afc=listing(50), nfc=listing(100)))
        self.assertEqual(markets.merge_seed_markets(merged, None, 2026, NOW), merged)
        self.assertIsNone(markets.merge_seed_markets(merged, None, 2027, NOW))
        self.assertIsNone(markets.merge_seed_markets(merged, None, 2026, NOW + dt.timedelta(minutes=15)))
        withdrawal = {"observedAt": markets.iso(NOW), "withdrawn": True}
        self.assertEqual(markets.merge_seed_markets(merged, data(afc=withdrawal), 2026, NOW),
                         data(afc=withdrawal, nfc=listing(100)))

    def test_team_quotes_expire_individually_even_with_a_recent_book(self):
        book = {"provider": "Polymarket", "observedAt": markets.iso(NOW),
                "prices": {"DEN": {"observedAt": markets.iso(NOW - dt.timedelta(seconds=901))},
                           "BUF": {"observedAt": markets.iso(NOW)}, "KC": {"observedAt": "bad"}}}
        data = {"version": 1, "season": 2026, "books": {"AFC-Polymarket": book, "NFC-Flutter": {}}}
        merged = markets.merge_seed_markets(data, None, 2026, NOW)
        self.assertEqual(list(merged["books"]), ["AFC-Polymarket"])
        self.assertEqual(list(merged["books"]["AFC-Polymarket"]["prices"]), ["BUF"])
        self.assertIn("DEN", book["prices"])
