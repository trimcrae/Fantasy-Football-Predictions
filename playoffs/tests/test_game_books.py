"""Exercise the public pregame boards without network access."""
import datetime as dt
import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import game_books as books

NOW = dt.datetime(2026, 12, 24, 14, tzinfo=dt.timezone.utc)
GAME = {"id": "2026_16_BUF_DEN", "week": 16, "home": "DEN", "away": "BUF",
        "status": "scheduled", "kickoff": "2026-12-25T21:30:00Z", "kickoffTbd": False}
WEEK16 = books.VEGASINSIDER_URL.format(season=2026, week=16)
WEEK17 = books.VEGASINSIDER_URL.format(season=2026, week=17)


def vegas(away="BUF", home="DEN", start=GAME["kickoff"]):
    def row(team, prices):
        cells = "".join(f'<td class="game-odds"><span class="data-moneyline"> {p} </span></td>' for p in prices)
        return (f'<tr><td class="game-team"><a data-abbr="{team}"></a></td>{cells}'
                '<td class="game-odds blank">&nbsp;</td></tr>')

    return ('<tbody id="odds-table-moneyline--0"><tr><td class="game-time">'
            f'<span data-role="localtime" data-value="{start}"></span></td>'
            '<th>Open</th><th><img alt="fanduel"></th><th><img alt="other"></th>'
            '<th><img alt="draftkings"></th><th><img alt="Consensus"></th></tr>'
            + row(away, [-125, -168, "", -180, -172]) + row(home, [105, 140, 155, 151, 145]) + '</tbody>')


def sportsline(status="SCHEDULED", **away_changes):
    lines = {}
    for book in ["DraftKings", "FanDuel"]:
        line = {side: {"enabled": True, "bookName": book, "type": "MONEY_LINE", "source": "MARKET",
                       "side": side.upper(), "outcomeOdds": price, "openingOutcomeOdds": "-110"}
                for side, price in (("home", "+148"), ("away", "-175"))}
        line["away"].update(away_changes)
        lines[book.lower()] = {"moneyline": line}
    state = {"home": {"abbr": "DEN"}, "away": {"abbr": "BUF"},
             "OddsCompetitionDTO:123": {"scheduledTime": GAME["kickoff"], "league": "NFL",
                                        "competitionStatus": status, "deleted": False, "sportsBookOdds": lines,
                                        "homeTeam": {"__ref": "home"}, "awayTeam": {"__ref": "away"}}}
    frame = "25:" + json.dumps(["$", "table", None, {"apolloState": state}])
    return "".join(f"<script>self.__next_f.push({json.dumps([1, chunk])})</script>"
                   for chunk in [frame[:100], frame[100:]])


def response(html, **headers):
    stream = io.BytesIO(html.encode())
    stream.status = 200
    stream.headers = {"Content-Type": "text/html", **headers}
    return stream


class GameBookTests(unittest.TestCase):
    def fetch(self, boards, games=(GAME,)):
        def read(url, timeout):
            if url not in boards:
                raise TimeoutError()
            return boards[url]
        with patch.object(books.urllib.request, "urlopen", side_effect=read) as fetch, patch("builtins.print"):
            result = books.fetch_game_books(games, NOW)
        self.urls = [call.args[0] for call in fetch.call_args_list]
        return result

    def test_matches_two_sides_by_column_and_skips_openers_and_other_markets(self):
        irrelevant = vegas().replace("moneyline--0", "moneyline--1")
        data = self.fetch({WEEK16: response(irrelevant + vegas())})
        self.assertEqual(self.urls, [WEEK16])
        self.assertEqual(data["quotes"], [
            {"gameId": GAME["id"], "away": "BUF", "home": "DEN", "kickoff": GAME["kickoff"],
             "book": book, "provider": "VegasInsider", "homeMoneyline": home, "awayMoneyline": away,
             "observedAt": "2026-12-24T14:00:00Z"}
            for book, home, away in [("DraftKings", 151, -180), ("FanDuel", 140, -168)]])

    def test_only_missing_book_falls_back_and_each_keeps_its_own_clock(self):
        partial = vegas().replace(" -168 ", " -- ")
        data = self.fetch({WEEK16: response(partial, Age="60", Date="Thu, 24 Dec 2026 13:58:30 GMT"),
                           books.SPORTSLINE_URL: response(sportsline(), Age="5")})
        self.assertEqual(data["observedAt"], "2026-12-24T13:59:55Z")
        self.assertEqual([(q["book"], q["provider"], q["awayMoneyline"], q["observedAt"]) for q in data["quotes"]],
                         [("DraftKings", "VegasInsider", -180, "2026-12-24T13:58:30Z"),
                          ("FanDuel", "SportsLine", -175, "2026-12-24T13:59:55Z")])

    def test_rejects_ambiguous_disabled_and_invalid_columns_independently(self):
        for page in (vegas().replace('alt="other"', 'alt="fanduel"'),
                     vegas().replace(" -168 ", " -73 "), vegas().replace(" -168 ", " +168 "),
                     vegas().replace(" 140 ", " -200 "), vegas().replace(" 140 ", " 0 "),
                     vegas().replace(" 140 ", " 140 </span><span class=\"data-moneyline\"> 125 ")):
            self.assertEqual([q["book"] for q in self.fetch({WEEK16: response(page)})["quotes"]], ["DraftKings"])
        missing_cell = vegas().replace('<td class="game-odds"><span class="data-moneyline">  </span></td>', '')
        self.assertEqual(self.fetch({WEEK16: response(missing_cell)})["quotes"], [])

    def test_schedule_identity_status_and_ambiguity(self):
        for page in (vegas(away="DEN", home="BUF"), vegas(start="2026-12-26T21:30:00Z"),
                     vegas().replace('data-role="localtime"', 'data-role="live"'),
                     vegas().replace('</tbody>', '') + vegas().split('>', 1)[1]):
            self.assertEqual(self.fetch({WEEK16: response(page)})["quotes"], [])
        self.assertEqual(self.fetch({WEEK16: response(vegas())}, [GAME, dict(GAME, id="other")])["quotes"], [])
        for patch_game in [dict(status="in_progress"), dict(status="final"), dict(kickoffTbd=True),
                           dict(kickoff="2026-12-24T14:00:00Z")]:
            self.assertEqual(self.fetch({}, [dict(GAME, **patch_game)])["quotes"], [])
            self.assertEqual(self.urls, [])

    def test_weekly_queries_match_flexed_kickoff_by_eastern_date_and_normalize_teams(self):
        start = "2027-01-04T01:20:00Z"
        games = [GAME, dict(GAME, id="17", week=17, home="JAX", away="LA", kickoff="2027-01-03T18:00:00Z"),
                 dict(GAME, id="18", week=18, kickoff="2027-01-10T18:00:00Z")]
        week18 = books.VEGASINSIDER_URL.format(season=2026, week=18)
        data = self.fetch({WEEK16: response(vegas()), WEEK17: response(vegas("LAR", "JAC", start)),
                           week18: response(vegas(start=games[2]["kickoff"]))}, games)
        self.assertCountEqual(self.urls, [WEEK16, WEEK17, week18])
        self.assertEqual(len(data["quotes"]), 6)
        self.assertEqual([(q["home"], q["away"], q["kickoff"]) for q in data["quotes"] if q["gameId"] == "17"],
                         [("JAX", "LA", start)] * 2)

    def test_fallback_is_only_enabled_pregame_market_moneylines(self):
        for changes in [dict(status="LIVE"), dict(type="SPREAD"), dict(side="HOME"), dict(enabled=False),
                        dict(source="CONSENSUS"), dict(bookName="Other"), dict(outcomeOdds=None)]:
            data = self.fetch({books.SPORTSLINE_URL: response(sportsline(**changes))})
            self.assertEqual(data["quotes"], [])

    def test_stale_or_unreadable_boards_are_outages(self):
        for headers in ({"Age": "901"}, {"Age": "-1"}, {"Date": "Thu, 24 Dec 2026 13:44:59 GMT"},
                        {"Date": "Thu, 24 Dec 2026 14:02:00 GMT"}):
            self.assertIsNone(self.fetch({WEEK16: response(vegas(), **headers)}))
        self.assertIsNone(self.fetch({WEEK16: response("Bad response"), books.SPORTSLINE_URL: response("")}))
        self.assertIsNone(self.fetch({}))
