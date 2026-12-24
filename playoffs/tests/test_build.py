"""Offline tests for data integrity, market conversion, and safe refresh behavior."""
import copy
import contextlib
import csv
import datetime as dt
import importlib.util
import io
import json
import math
import tempfile
import unittest
from unittest.mock import patch, MagicMock
import urllib.error
from pathlib import Path

SPEC = importlib.util.spec_from_file_location("playoffs_build", Path(__file__).resolve().parents[1] / "build.py")
build = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(build)
import kalshi  # noqa: E402; build installs the repository-local module path.
NOW = dt.datetime(2026, 12, 5, 16, 0, tzinfo=dt.timezone.utc)


def ratings_html(date="December 05, 2026", omit=None):
    rows = []
    for index, team in enumerate(build.TEAMS):
        if team == omit:
            continue
        # Live Inpredictable has hidden sparklines and some unclosed table cells.
        rows.append(f"<tr><td>{index+1}</td><td><img src='x'>&nbsp;{team}</td>"
                    f"<td>2</td><td><span>8.0,3.1,4.0</span></td><td>{index / 10:.1f}</td>"
                    f"<td>1.1,2.2,3.3</td><td>1.0</td><td><span>4</td>"
                    f"<td>6-5</td><td>91.0%</td></tr>")
    return f"<table><tr><th>As of {date}</th></tr>{''.join(rows)}</table>"


def fixture():
    """A complete 32-team, 17-game schedule with a shared bye (no network needed)."""
    teams, rows, events = list(build.TEAMS), [], []
    for round_index in range(17):
        week = round_index + 1 + (round_index >= 8)
        date = dt.datetime(2026, 9, 13, 17, tzinfo=dt.timezone.utc) + dt.timedelta(weeks=week - 1)
        for index in range(16):
            home, away = teams[index], teams[-1-index]
            finished = date < NOW
            game_id = f"2026_{week:02d}_{away}_{home}"
            row = {
                "game_id": game_id, "season": 2026, "game_type": "REG", "week": week,
                "gameday": date.date().isoformat(), "gametime": "13:00", "home_team": home,
                "away_team": away, "home_score": 24 if finished else "", "away_score": 17 if finished else "",
                "result": 7 if finished else "", "location": "Home", "spread_line": 3.5,
                "home_moneyline": -150, "away_moneyline": 130, "total_line": 43.5,
                "home_rest": 7, "away_rest": 7,
            }
            rows.append(row)
            events.append({
                "id": game_id, "date": build.iso(date), "season": {"year": 2026, "type": 2},
                "week": {"number": week}, "status": {"type": {"state": "post" if finished else "pre", "completed": finished}},
                "competitions": [{"competitors": [
                    {"homeAway": "home", "team": {"abbreviation": home}, "score": "24" if finished else "0"},
                    {"homeAway": "away", "team": {"abbreviation": away}, "score": "17" if finished else "0"},
                ]}],
            })
        teams = [teams[0], teams[-1], *teams[1:-1]]
    history = []
    for index in range(600):
        record = dict(rows[0], season=2025, home_score=21, away_score=21 if index < 3 else 14,
                      result=0 if index < 3 else 7, game_id=f"history-{index}")
        history.append(record)
    return rows, history, {"events": events}


def csv_text(rows, history):
    output = io.StringIO()
    writer = csv.DictWriter(output, fieldnames=list(rows[0]))
    writer.writeheader()
    writer.writerows(history + rows)
    return output.getvalue()


def published_feed(game, observed=None):
    observed = observed or NOW - dt.timedelta(seconds=30)
    stamp = build.iso(observed)
    home, away = kalshi._team(game["home"]), kalshi._team(game["away"])
    event = kalshi.expected_event_ticker(game)
    day = kalshi.event_date(event)
    label = kalshi.TEAM_LABELS[home]
    market = {"ticker": event + "-" + home, "event_ticker": event, "title": label + " wins",
        "yes_sub_title": label, "market_type": "binary", "status": "active", "result": "",
        "yes_bid_dollars": "0.7000", "yes_ask_dollars": "0.7100",
        "no_bid_dollars": "0.2900", "no_ask_dollars": "0.3000",
        "yes_bid_size_fp": "100.00", "yes_ask_size_fp": "200.00",
        "open_time": "2026-11-30T00:00:00Z", "close_time": "2027-02-01T00:00:00Z",
        "updated_time": "2026-11-30T00:00:00Z",
        "rules_primary": f"If {label} wins the {kalshi.TEAM_LABELS[away]} vs {label} Pro Football game originally scheduled for {kalshi.MONTHS[day.month - 1].title()} {day.day}, {day.year}, then the market resolves to Yes.",
        "rules_secondary": "If the game ends in a tie, the market will resolve to $0.50 for each team."}
    future = {"teamId": "BUF", "metric": "champion", "probability": .165,
        "quoteAsOf": stamp, "ticker": "KXSB-27-BUF", "eventTicker": "KXSB-27",
        "seriesTicker": "KXSB", "yesBid": .16, "yesAsk": .17, "spread": .01,
        "status": "active", "priceBasis": "bid_ask_midpoint"}
    return {"schemaVersion": 1, "season": 2026, "capturedAt": stamp, "markets": [market],
        "source": {"name": "Kalshi", "fetchedAt": stamp, "cacheAgeSeconds": 0}, "warnings": [],
        "futures": {"schemaVersion": 1, "season": 2026, "capturedAt": stamp,
            "source": {"name": "Kalshi", "fetchedAt": stamp}, "quotes": [future], "warnings": []}}


def partial_futures(game, observed=NOW, *, carried=(), completed=("KXNFL1SEED",), first_seed=True):
    feed = published_feed(game, observed)
    stamp = build.iso(observed)
    first = {"teamId": "BUF", "metric": "bye", "probability": .58,
        "quoteAsOf": stamp, "ticker": "KXNFL1SEED-AFC26-BUF", "eventTicker": "KXNFL1SEED-AFC26",
        "seriesTicker": "KXNFL1SEED", "yesBid": .57, "yesAsk": .59, "spread": .02,
        "status": "active", "priceBasis": "bid_ask_midpoint"}
    feed["futures"].update(quotes=[*carried, *([first] if first_seed else [])],
        completedSeries=list(completed), failedSeries=["KXSB"] if "KXSB" not in completed else [],
        sources=[{"seriesTicker": series, "fetchedAt": stamp, "cacheAgeSeconds": 0} for series in completed])
    return feed


class MarketConversionTests(unittest.TestCase):
    def test_no_vig_uses_both_prices(self):
        self.assertAlmostEqual(build.no_vig_probability(-150, 130), 0.6 / (0.6 + 100 / 230))
        self.assertAlmostEqual(build.no_vig_probability(-110, -110), 0.5)
        self.assertAlmostEqual(build.no_vig_probability(-150, 130) + build.no_vig_probability(130, -150), 1)

    def test_incomplete_or_invalid_moneyline_is_not_used(self):
        for home, away in ((None, 130), (-150, ""), (0, 0), (math.nan, -150), (-75, 150)):
            self.assertIsNone(build.no_vig_probability(home, away))

    def test_optional_odds_require_fresh_same_event_two_sided_quotes(self):
        game = {"id": "future", "home": "BUF", "away": "NE", "kickoff": "2026-12-06T18:00:00Z", "status": "scheduled"}
        event = {"home_team": "Buffalo Bills", "away_team": "New England Patriots", "commence_time": game["kickoff"],
                 "bookmakers": [{"last_update": "2026-12-05T15:00:00Z", "markets": [{"key": "h2h", "outcomes": [
                     {"name": "Buffalo Bills", "price": -150}, {"name": "New England Patriots", "price": 130}]}]}]}
        result = build.odds_overrides([event], [game], NOW)
        self.assertAlmostEqual(result["future"]["probability"], build.no_vig_probability(-150, 130))
        event["bookmakers"][0]["last_update"] = "2026-12-04T15:00:00Z"
        self.assertEqual(build.odds_overrides([event], [game], NOW), {})
        event["bookmakers"][0]["last_update"] = "2026-12-05T15:00:00Z"
        event["commence_time"] = "2026-12-20T18:00:00Z"
        self.assertEqual(build.odds_overrides([event], [game], NOW), {})


class RatingsTests(unittest.TestCase):
    def test_hidden_sparklines_and_unclosed_cells_do_not_corrupt_gpf(self):
        ratings, date, offset = build.parse_ratings(ratings_html(), NOW, 2026, 176)
        self.assertEqual(len(ratings), 32)
        self.assertAlmostEqual(sum(ratings.values()), 0)
        self.assertAlmostEqual(ratings["BUF"] - ratings["ARI"], 0.3)
        self.assertEqual(date, "2026-12-05T05:00:00Z")
        self.assertAlmostEqual(offset, 1.55)

    def test_stale_or_incomplete_rankings_are_rejected(self):
        for html in (ratings_html("November 30, 2026"), ratings_html(omit="BUF"), ratings_html("December 06, 2026")):
            with self.assertRaises(build.BuildError):
                build.parse_ratings(html, NOW, 2026, 176)

    def test_wrong_season_records_are_rejected(self):
        with self.assertRaises(build.BuildError):
            build.parse_ratings(ratings_html().replace("6-5", "13-4"), NOW, 2026, 176)

    def test_market_fit_recovers_known_neutral_strengths(self):
        truth = {team: (index - 15.5) / 3 for index, team in enumerate(build.TEAMS)}
        rows, _, _ = fixture()
        for row in rows:
            row["home"], row["away"] = row["home_team"], row["away_team"]
            row["location"] = "Neutral"
            row["spread_line"] = truth[row["home"]] - truth[row["away"]]
        ratings, detail = build.fit_market_ratings(rows, 1, 1.6, 0)
        self.assertEqual(detail["lines"], 272)
        self.assertLess(max(abs(ratings[t] - truth[t]) for t in build.TEAMS), 0.04)
        self.assertAlmostEqual(sum(ratings.values()), 0, places=5)


class SnapshotTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rows, cls.history, cls.scoreboard = fixture()
        cls.csv = csv_text(cls.rows, cls.history)
        cls.payload = build.build_snapshot(cls.csv, ratings_html(), cls.scoreboard, now=NOW)

    def test_snapshot_counts_source_priority_and_tie_convention(self):
        payload = self.payload
        self.assertEqual(len(payload["teams"]), 32)
        self.assertEqual(len(payload["games"]), 272)
        self.assertEqual(sum(g["status"] == "final" for g in payload["games"]), 176)
        self.assertEqual(payload["currentWeek"], 13)
        game = payload["games"][-1]
        self.assertEqual(game["probabilitySource"], "moneyline")
        self.assertIsNone(game["probabilityAsOf"])
        self.assertAlmostEqual(game["tieProbability"], 3 / 600)
        p, tie = game["homeWinProbability"], game["tieProbability"]
        self.assertAlmostEqual((1-tie)*p + (1-tie)*(1-p) + tie, 1)
        self.assertTrue(all(len(t["color"]) == 7 for t in payload["teams"]))

    def test_spread_and_rating_fallback_signs_and_neutral_sites(self):
        rows = copy.deepcopy(self.rows)
        selected = rows[-3:]
        for row in selected:
            row["home_moneyline"], row["away_moneyline"] = "", ""
        selected[0]["spread_line"] = -7
        selected[1]["spread_line"] = ""
        selected[1]["location"] = "Neutral"
        selected[2]["spread_line"] = ""
        payload = build.build_snapshot(csv_text(rows, self.history), ratings_html(), self.scoreboard, now=NOW)
        by_id = {g["id"]: g for g in payload["games"]}
        spread, neutral, home = [by_id[r["game_id"]] for r in selected]
        self.assertEqual(spread["probabilitySource"], "spread")
        self.assertLess(spread["homeWinProbability"], 0.5)
        ratings = {t["id"]: t["rating"] for t in payload["teams"]}
        self.assertAlmostEqual(neutral["homeMargin"], ratings[neutral["home"]] - ratings[neutral["away"]], places=5)
        self.assertAlmostEqual(home["homeMargin"] - ratings[home["home"]] + ratings[home["away"]], payload["model"]["homeFieldPoints"], places=5)

    def test_a_confirmed_january_flex_replaces_the_placeholder_and_tbd_stays_unpriced(self):
        rows, _ = build.parse_schedule(self.csv, 2026)
        board = copy.deepcopy(self.scoreboard)
        target = next(row for row in rows if row["week"] == 17)
        target["gametime"] = ""
        event = next(e for e in board["events"] if e["id"] == target["game_id"])
        event["date"] = "2027-01-04T01:20:00Z"
        event["competitions"][0]["timeValid"] = True
        game = next(g for g in build.confirmed_games(rows, board, 2026, NOW, []) if g["id"] == target["game_id"])
        self.assertEqual(game["kickoff"], event["date"])
        self.assertFalse(game["kickoffTbd"])
        event["competitions"][0]["timeValid"] = False
        game = next(g for g in build.confirmed_games(rows, board, 2026, NOW, []) if g["id"] == target["game_id"])
        self.assertTrue(game["kickoffTbd"])

    def test_kalshi_priority_covers_future_weeks_and_retains_the_saved_fallback(self):
        original = self.payload["games"][-1]
        quote = {"homeWinProbability": .73, "tieProbability": .005,
            "marketHomeProbability": .73 * .995 + .0025, "quoteAsOf": build.iso(NOW),
            "marketUrl": "https://kalshi.com/markets/kxnflgame", "eventTicker": "fixture-event",
            "marketTickers": ["fixture-home", "fixture-away"], "bidAskSpread": .02,
            "probabilityDetail": "Validated public Kalshi book midpoint"}
        feed = {"schemaVersion": 1, "season": 2026, "capturedAt": build.iso(NOW), "markets": []}
        with patch.object(build, "quotes_for_games", return_value={original["id"]: quote}):
            payload = build.build_snapshot(self.csv, ratings_html(), self.scoreboard, now=NOW, kalshi_payload=feed)
        game = next(g for g in payload["games"] if g["id"] == original["id"])
        self.assertEqual(game["week"], 18)
        self.assertEqual(game["probabilitySource"], "kalshi")
        self.assertEqual(game["homeWinProbability"], .73)
        self.assertEqual(game["live"]["pregame"]["homeWinProbability"], original["homeWinProbability"])
        self.assertEqual(game["live"]["pregame"]["probabilitySource"], "moneyline")
        self.assertEqual(game["live"]["kalshiQuote"]["quoteAsOf"], build.iso(NOW))
        self.assertAlmostEqual(game["live"]["homeWinProbability"] + game["tieProbability"] / 2,
                               game["live"]["marketHomeProbability"])
        self.assertEqual(payload["model"]["remainingSourceCounts"]["kalshi"], 1)

    def test_invalid_kalshi_feed_keeps_other_market_inputs_and_reports_fallback(self):
        payload = build.build_snapshot(self.csv, ratings_html(), self.scoreboard, now=NOW,
            kalshi_payload={"schemaVersion": 1, "season": 2025, "markets": []})
        self.assertEqual(payload["games"][-1]["homeWinProbability"], self.payload["games"][-1]["homeWinProbability"])
        self.assertTrue(any("Kalshi snapshot unavailable" in warning for warning in payload["warnings"]))

    def test_failed_game_market_refresh_retains_matching_scheduled_quotes_without_redating(self):
        game = self.payload["games"][-1]
        previous = build.build_snapshot(self.csv, ratings_html(), self.scoreboard, now=NOW,
            kalshi_payload=published_feed(game))
        saved = next(row for row in previous["games"] if row["id"] == game["id"])
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "latest.json"
            build.write_snapshot(previous, path)
            for minutes in (30, 60):
                outage = build.build_snapshot(self.csv, ratings_html(), self.scoreboard,
                    now=NOW + dt.timedelta(minutes=minutes), kalshi_error="Kalshi returned HTTP 429")
                fallback = next(row for row in outage["games"] if row["id"] == game["id"])
                fallback["homeWinProbability"] = .41 + minutes / 1000
                expected_fallback = fallback["homeWinProbability"]
                build.write_snapshot(outage, path)
                payload = json.loads(path.read_text())
                retained = next(row for row in payload["games"] if row["id"] == game["id"])
                self.assertEqual(retained["probabilitySource"], "kalshi")
                self.assertEqual(retained["homeWinProbability"], saved["homeWinProbability"])
                self.assertEqual(retained["tieProbability"], saved["tieProbability"])
                self.assertEqual(retained["probabilityAsOf"], saved["probabilityAsOf"])
                self.assertEqual(retained["live"]["kalshiQuote"], saved["live"]["kalshiQuote"])
                self.assertEqual(retained["live"]["fetchedAt"], saved["live"]["fetchedAt"])
                self.assertTrue(retained["live"]["stale"])
                self.assertEqual(retained["live"]["pregame"]["homeWinProbability"], expected_fallback)
                source = next(row for row in payload["sources"] if row["name"] == "Kalshi NFL game markets")
                self.assertEqual(source["status"], "stale")
                self.assertEqual(source["asOf"], saved["probabilityAsOf"])
                self.assertEqual(source["gamesPriced"], 1)
                self.assertEqual(payload["model"]["remainingSourceCounts"].get("kalshi"), 1)

    def test_kalshi_outage_does_not_mislabel_a_saved_sportsbook_average_as_the_exchange(self):
        game = self.payload["games"][-1]
        previous = build.build_snapshot(self.csv, ratings_html(), self.scoreboard, now=NOW,
            kalshi_payload=published_feed(game))
        old = next(g for g in previous["games"] if g["id"] == game["id"])
        raw = {key: old[key] for key in ("probabilitySource", "homeWinProbability", "probabilityAsOf")}
        old.update(probabilitySource="game-consensus", homeWinProbability=.51,
                   probabilityAsOf=build.iso(NOW), gameConsensus={"base": raw})
        outage = build.build_snapshot(self.csv, ratings_html(), self.scoreboard,
            now=NOW + dt.timedelta(minutes=30), kalshi_error="HTTP 429")
        build.retain_scheduled_kalshi_quotes(outage, previous)
        retained = next(g for g in outage["games"] if g["id"] == game["id"])
        self.assertTrue(retained["live"]["stale"])
        for key in raw:
            self.assertEqual(retained[key], raw[key])

    def test_fresh_game_publication_replaces_or_withdraws_the_previous_quote(self):
        game = self.payload["games"][-1]
        previous = build.build_snapshot(self.csv, ratings_html(), self.scoreboard, now=NOW,
            kalshi_payload=published_feed(game))
        later = NOW + dt.timedelta(minutes=30)
        for empty, error in ((True, None), (False, None), (False, "Other request failed")):
            with self.subTest(empty=empty, error=error), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "latest.json"
                build.write_snapshot(copy.deepcopy(previous), path)
                feed = published_feed(game, later)
                if empty:
                    feed["markets"] = []
                else:
                    feed["markets"][0].update(yes_bid_dollars="0.2000", yes_ask_dollars="0.2200",
                                              no_bid_dollars="0.7800", no_ask_dollars="0.8000")
                current = build.build_snapshot(self.csv, ratings_html(), self.scoreboard, now=later,
                    kalshi_payload=feed, kalshi_error=error)
                expected = copy.deepcopy(next(row for row in current["games"] if row["id"] == game["id"]))
                build.write_snapshot(current, path)
                selected = next(row for row in json.loads(path.read_text())["games"] if row["id"] == game["id"])
                self.assertEqual(selected, expected)
                self.assertEqual(selected["probabilitySource"], "moneyline" if empty else "kalshi")
                if not empty:
                    self.assertEqual(selected["probabilityAsOf"], build.iso(later))
                    self.assertFalse(selected["live"]["stale"])

    def test_game_quote_retention_rejects_live_final_mismatched_or_invalid_prior_inputs(self):
        game = self.payload["games"][-1]
        original = build.build_snapshot(self.csv, ratings_html(), self.scoreboard, now=NOW,
            kalshi_payload=published_feed(game))
        outage = build.build_snapshot(self.csv, ratings_html(), self.scoreboard,
            now=NOW + dt.timedelta(minutes=30), kalshi_error="Kalshi returned HTTP 429")
        for case in ("live", "final", "prior_live", "teams", "date", "event", "quote_game", "quote_time",
                     "quote_probability", "season", "unrelated_failure"):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as directory:
                previous, current = copy.deepcopy(original), copy.deepcopy(outage)
                old = next(row for row in previous["games"] if row["id"] == game["id"])
                new = next(row for row in current["games"] if row["id"] == game["id"])
                if case == "live":
                    new["status"] = "in_progress"
                elif case == "final":
                    new.update(status="final", homeScore=21, awayScore=17)
                elif case == "prior_live":
                    old.update(status="in_progress", probabilitySource="kalshi-live")
                elif case == "teams":
                    new["home"], new["away"] = new["away"], new["home"]
                elif case == "date":
                    new["kickoff"] = build.iso(build.timestamp(new["kickoff"]) + dt.timedelta(days=1))
                elif case == "event":
                    old["live"]["kalshiEventTicker"] += "OTHER"
                elif case == "quote_game":
                    old["live"]["kalshiQuote"]["gameId"] += "OTHER"
                elif case == "quote_time":
                    old["live"]["kalshiQuote"]["quoteAsOf"] = "not-a-timestamp"
                elif case == "quote_probability":
                    old["live"]["kalshiQuote"]["homeWinProbability"] = .2
                elif case == "season":
                    previous["season"] -= 1
                elif case == "unrelated_failure":
                    current["sources"] = [row for row in current["sources"] if row["name"] != "Kalshi NFL game markets"]
                path = Path(directory) / "latest.json"
                build.write_snapshot(previous, path)
                build.write_snapshot(current, path)
                selected = next(row for row in json.loads(path.read_text())["games"] if row["id"] == game["id"])
                self.assertEqual(selected["probabilitySource"], "moneyline")

    def test_futures_baseline_prices_are_embedded_without_normalization(self):
        future = {"teamId": "BUF", "metric": "champion", "probability": .165,
            "quoteAsOf": build.iso(NOW), "ticker": "KXSB-27-BUF",
            "eventTicker": "KXSB-27", "seriesTicker": "KXSB", "yesBid": .16,
            "yesAsk": .17, "spread": .01, "status": "active", "priceBasis": "bid_ask_midpoint"}
        futures = {"schemaVersion": 1, "season": 2026, "capturedAt": build.iso(NOW),
            "quotes": [future], "warnings": []}
        feed = {"schemaVersion": 1, "season": 2026, "capturedAt": build.iso(NOW),
            "markets": [], "futures": futures}
        payload = build.build_snapshot(self.csv, ratings_html(), self.scoreboard, now=NOW, kalshi_payload=feed)
        self.assertEqual(payload["futures"]["quotes"][0]["probability"], .165)
        self.assertEqual(payload["futures"]["quotes"][0]["quoteAsOf"], build.iso(NOW))
        self.assertTrue(any(source.get("contracts") == 1 for source in payload["sources"]))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "latest.json"
            build.write_snapshot(payload, path)
            outage = copy.deepcopy(self.payload)
            build.write_snapshot(outage, path)
            retained = json.loads(path.read_text())
            self.assertEqual(retained["futures"]["quotes"][0]["probability"], .165)
            self.assertTrue(retained["futures"]["quotes"][0]["stale"])
            self.assertEqual(retained["futures"]["capturedAt"], build.iso(NOW))
            # A partially malformed normalized feed must not erase old anchors.
            partial = copy.deepcopy(feed)
            partial["futures"]["quotes"][0].update(yesBid=.18, yesAsk=.19, probability=.185)
            partial["futures"]["quotes"].append(dict(future, teamId="LA",
                ticker="KXSB-27-LAR", probability=.8))
            invalid = build.build_snapshot(self.csv, ratings_html(), self.scoreboard,
                now=NOW, kalshi_payload=partial)
            self.assertNotIn("futures", invalid)
            build.write_snapshot(invalid, path)
            self.assertEqual(json.loads(path.read_text())["futures"]["quotes"][0]["probability"], .165)
            # A valid empty publication is distinct from a failed request.
            empty = copy.deepcopy(self.payload)
            empty["futures"] = dict(futures, quotes=[])
            build.write_snapshot(empty, path)
            self.assertEqual(json.loads(path.read_text())["futures"]["quotes"], [])

    def test_live_scores_are_not_final(self):
        scoreboard = copy.deepcopy(self.scoreboard)
        event = next(e for e in scoreboard["events"] if e["week"]["number"] == 13)
        event["status"]["type"] = {"state": "in", "completed": False}
        event["date"] = build.iso(NOW - dt.timedelta(hours=1))
        event["competitions"][0]["competitors"][0]["score"] = "28"
        event["competitions"][0]["competitors"][1]["score"] = "17"
        payload = build.build_snapshot(self.csv, ratings_html(), scoreboard, now=NOW)
        game = next(g for g in payload["games"] if g["id"] == event["id"])
        self.assertEqual(game["status"], "in_progress")
        self.assertEqual(game["espnEventId"], event["id"])
        self.assertEqual(game["live"]["homeScore"], 28)
        self.assertEqual(game["live"]["awayScore"], 17)
        self.assertFalse(game["live"]["available"])
        self.assertIsNone(game["homeScore"])
        self.assertIsNone(game["awayScore"])
        self.assertTrue(any("pregame" in warning for warning in payload["warnings"]))

    def test_cannot_lock_results_without_completed_status(self):
        scoreboard = copy.deepcopy(self.scoreboard)
        scoreboard["events"][0]["status"]["type"] = {"state": "in", "completed": False}
        payload = build.build_snapshot(self.csv, ratings_html(), scoreboard, now=NOW)
        self.assertEqual(next(g for g in payload["games"] if g["id"] == scoreboard["events"][0]["id"])["status"], "in_progress")
        scoreboard["events"] = scoreboard["events"][1:]
        with self.assertRaises(build.BuildError):
            build.build_snapshot(self.csv, ratings_html(), scoreboard, now=NOW)

    def test_partial_schedule_is_rejected(self):
        with self.assertRaises(build.BuildError):
            build.build_snapshot(csv_text(self.rows[:-1], self.history), ratings_html(), self.scoreboard, now=NOW)

    def test_stale_ratings_have_explicit_market_fit_provenance(self):
        payload = build.build_snapshot(self.csv, ratings_html("November 01, 2026"), self.scoreboard, now=NOW)
        self.assertEqual(payload["model"]["ratingSource"], "market-fit")
        self.assertIsNone(payload["model"]["ratingAsOf"])
        self.assertEqual(payload["sources"][2]["status"], "fallback")
        self.assertIsNone(payload["sources"][2]["asOf"])
        self.assertTrue(any("2026-11-01" in value for value in payload["warnings"]))

    def test_failed_refresh_preserves_last_good_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "latest.json"
            build.write_snapshot(self.payload, path)
            before = path.read_bytes()
            stale = copy.deepcopy(self.payload)
            first = next(g for g in stale["games"] if g["status"] == "final")
            first.update(status="scheduled", homeScore=None, awayScore=None)
            with self.assertRaises(build.BuildError):
                build.write_snapshot(stale, path)
            self.assertEqual(path.read_bytes(), before)
            self.assertEqual([p.name for p in path.parent.iterdir()], ["latest.json"])

    def test_exception_redaction_does_not_leak_api_keys(self):
        exc = urllib.error.HTTPError("https://example.com/?apiKey=secret-value", 401, "Unauthorized", {}, None)
        self.assertEqual(build.safe_error(exc), "HTTP 401")
        self.assertNotIn("secret", build.safe_error(ValueError("url?apiKey=secret-value")))

    def test_january_belongs_to_previous_nfl_season(self):
        self.assertEqual(build.current_season(dt.datetime(2027, 1, 10, tzinfo=dt.timezone.utc)), 2026)

    def test_delayed_result_warning_and_unannounced_time(self):
        scoreboard = copy.deepcopy(self.scoreboard)
        event = next(e for e in scoreboard["events"] if e["week"]["number"] == 13)
        event["date"] = build.iso(NOW - dt.timedelta(hours=9))
        event["competitions"][0]["timeValid"] = False
        payload = build.build_snapshot(self.csv, ratings_html(), scoreboard, now=NOW)
        game = next(g for g in payload["games"] if g["id"] == event["id"])
        self.assertEqual(game["status"], "scheduled")
        self.assertTrue(game["kickoffTbd"])
        self.assertTrue(any("eight hours" in w for w in payload["warnings"]))


class PublishedMarketFallbackTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rows, cls.history, cls.scoreboard = fixture()
        cls.csv = csv_text(cls.rows, cls.history)
        cls.base = build.build_snapshot(cls.csv, ratings_html(), cls.scoreboard, now=NOW)
        cls.game = next(game for game in cls.base["games"] if game["status"] == "scheduled")

    def run_main(self, output, feed):
        class FrozenDateTime(dt.datetime):
            @classmethod
            def now(cls, tz=None):
                return NOW.astimezone(tz) if tz else NOW.replace(tzinfo=None)

        def fetch(url):
            if url == build.SCHEDULE_URL:
                return self.csv, {"fetchedAt": build.iso(NOW)}
            if url == build.RATINGS_URL:
                return ratings_html(), {"fetchedAt": build.iso(NOW)}
            if url.startswith(build.ESPN_URL):
                return json.dumps(self.scoreboard), {"fetchedAt": build.iso(NOW)}
            raise AssertionError("Unexpected source URL")

        messages = io.StringIO()
        with patch.object(build.dt, "datetime", FrozenDateTime), patch.object(build, "fetch", side_effect=fetch), \
                patch.object(build, "fetch_seed_markets", return_value=None), \
                patch.object(build, "fetch_game_books", return_value=None), \
                patch.object(build, "fetch_kalshi_snapshot", side_effect=build.KalshiError("Kalshi returned HTTP 403")), \
                patch.object(build, "fetch_kalshi_json", return_value=(feed, {"fetchedAt": build.iso(NOW)})) as downloaded, \
                patch.dict(build.os.environ, {}, clear=True), contextlib.redirect_stdout(messages):
            status = build.main(["--season", "2026", "--output", str(output)])
        return status, messages.getvalue(), downloaded

    def test_main_primary_failure_uses_fresh_published_game_and_futures_without_timestamp_laundering(self):
        feed = published_feed(self.game)
        original_stamp = feed["capturedAt"]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "latest.json"
            status, messages, downloaded = self.run_main(path, feed)
            self.assertEqual(status, 0)
            payload = json.loads(path.read_text())
        selected = next(game for game in payload["games"] if game["id"] == self.game["id"])
        self.assertEqual(selected["probabilitySource"], "kalshi")
        self.assertEqual(selected["probabilityAsOf"], original_stamp)
        self.assertEqual(payload["futures"]["quotes"][0]["probability"], .165)
        self.assertEqual(payload["futures"]["capturedAt"], original_stamp)
        self.assertEqual(payload["futures"]["quotes"][0]["quoteAsOf"], original_stamp)
        self.assertFalse(payload["futures"].get("stale", False))
        source = next(source for source in payload["sources"] if source["name"] == "Kalshi NFL season markets")
        self.assertEqual(source["status"], "fresh")
        self.assertEqual(source["publicationRetrievedAt"], build.iso(NOW))
        self.assertEqual(source["fetchedAt"], original_stamp)
        self.assertIn("HTTP 403", messages)
        self.assertIn("validated public market publication", messages)
        requested = downloaded.call_args.args[0]
        self.assertEqual(requested, f"{build.KALSHI_PUBLISHED_URL}?v={int(NOW.timestamp()) // 30}")
        self.assertTrue(downloaded.call_args.kwargs["allow_plain_text"])

    def test_stale_publication_is_rejected_and_only_explicitly_stale_original_futures_survive(self):
        feed = published_feed(self.game, NOW - dt.timedelta(minutes=16))
        previous = copy.deepcopy(self.base)
        previous["futures"] = published_feed(self.game, NOW - dt.timedelta(minutes=30))["futures"]
        stamp = previous["futures"]["capturedAt"]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "latest.json"
            build.write_snapshot(previous, path)
            status, messages, _ = self.run_main(path, feed)
            self.assertEqual(status, 0)
            payload = json.loads(path.read_text())
        self.assertTrue(payload["futures"]["stale"])
        self.assertEqual(payload["futures"]["capturedAt"], stamp)
        self.assertEqual(payload["model"]["remainingSourceCounts"].get("kalshi", 0), 0)
        self.assertIn("HTTP 403", messages)
        self.assertIn("stale", messages)

    def test_fresh_completed_first_seed_survives_old_games_and_carried_futures(self):
        old_time = NOW - dt.timedelta(minutes=30)
        old_feed = published_feed(self.game, old_time)
        carried = old_feed["futures"]["quotes"][0]
        feed = partial_futures(self.game, carried=[carried])
        feed.update(capturedAt=old_feed["capturedAt"], source=old_feed["source"])
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "latest.json"
            status, messages, _ = self.run_main(path, feed)
            self.assertEqual(status, 0)
            payload = json.loads(path.read_text())
        quotes = {row["metric"]: row for row in payload["futures"]["quotes"]}
        self.assertEqual(quotes["bye"]["probability"], .58)
        self.assertEqual(quotes["bye"]["quoteAsOf"], build.iso(NOW))
        self.assertFalse(quotes["bye"]["stale"])
        self.assertEqual(quotes["champion"]["quoteAsOf"], build.iso(old_time))
        self.assertTrue(quotes["champion"]["stale"])
        self.assertTrue(payload["futures"]["stale"], "the existing fitter must skip a mixed stale collection")
        self.assertIn("Futures fitting is skipped", messages)
        self.assertEqual(payload["model"]["remainingSourceCounts"].get("kalshi", 0), 0)
        source = next(row for row in payload["sources"] if row["name"] == "Kalshi NFL season markets")
        self.assertEqual((source["freshContracts"], source["staleContracts"]), (1, 1))

    def test_snapshot_write_merges_failed_families_and_prunes_only_fresh_completed_series(self):
        previous = copy.deepcopy(self.base)
        old_stamp = NOW - dt.timedelta(minutes=30)
        previous["futures"] = published_feed(self.game, old_stamp)["futures"]
        fresh = build.build_snapshot(self.csv, ratings_html(), self.scoreboard, now=NOW,
            kalshi_payload=partial_futures(self.game))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "latest.json"
            build.write_snapshot(previous, path)
            build.write_snapshot(fresh, path)
            quotes = {row["metric"]: row for row in json.loads(path.read_text())["futures"]["quotes"]}
            self.assertEqual(quotes["bye"]["probability"], .58)
            self.assertEqual(quotes["champion"]["quoteAsOf"], build.iso(old_stamp))
            later = NOW + dt.timedelta(minutes=1)
            empty = build.build_snapshot(self.csv, ratings_html(), self.scoreboard, now=later,
                kalshi_payload=partial_futures(self.game, later, completed=["KXSB"], first_seed=False))
            build.write_snapshot(empty, path)
            kept = json.loads(path.read_text())["futures"]["quotes"]
            self.assertEqual([row["metric"] for row in kept], ["bye"])
            self.assertEqual(kept[0]["quoteAsOf"], build.iso(NOW))
            regression = partial_futures(self.game, NOW - dt.timedelta(seconds=30))
            regression["futures"]["quotes"][0].update(yesBid=.59, yesAsk=.61, probability=.60)
            replay = build.build_snapshot(self.csv, ratings_html(), self.scoreboard, now=later,
                kalshi_payload=regression)
            build.write_snapshot(replay, path)
            self.assertEqual(json.loads(path.read_text())["futures"]["quotes"][0]["probability"], .58)

    def test_partial_protocol_still_rejects_invalid_contracts_and_unobserved_completion(self):
        wrong = partial_futures(self.game)
        wrong["futures"]["quotes"][0]["metric"] = "conference"
        with self.assertRaises(build.KalshiError):
            build.validate_published_kalshi(wrong, 2026, now=NOW)
        unknown = partial_futures(self.game, completed=["UNKNOWN"])
        with self.assertRaises(build.KalshiError):
            build.validate_published_kalshi(unknown, 2026, now=NOW)
        unobserved = partial_futures(self.game, NOW - dt.timedelta(minutes=30))
        with self.assertRaises(build.KalshiError):
            build.validate_published_kalshi(unobserved, 2026, now=NOW)

    def test_partial_wrong_season_empty_or_future_dated_publications_cannot_replace_valid_quotes(self):
        cases = []
        feed = published_feed(self.game)
        cases.append(dict(feed, season=2025))
        cases.append(dict(feed, markets=[]))
        partial = copy.deepcopy(feed)
        partial["futures"]["quotes"].append(dict(partial["futures"]["quotes"][0], teamId="KC"))
        cases.append(partial)
        stale_future = copy.deepcopy(feed)
        stale_future["futures"]["quotes"][0]["quoteAsOf"] = build.iso(NOW - dt.timedelta(minutes=16))
        cases.append(stale_future)
        future_source = copy.deepcopy(feed)
        future_source["source"]["fetchedAt"] = build.iso(NOW + dt.timedelta(hours=1))
        cases.append(future_source)
        empty_future = copy.deepcopy(feed)
        empty_future["futures"]["quotes"] = []
        cases.append(empty_future)
        bad_row = copy.deepcopy(feed)
        bad_row["markets"][0].pop("rules_primary")
        cases.append(bad_row)
        for payload in cases:
            with self.subTest(payload=payload), self.assertRaises(build.KalshiError):
                build.validate_published_kalshi(payload, 2026, now=NOW)

    def test_published_game_age_keeps_the_stricter_live_quote_limit(self):
        feed = published_feed(self.game, NOW - dt.timedelta(minutes=3))
        accepted = build.validate_published_kalshi(feed, 2026, now=NOW)
        self.assertIn(self.game["id"], build.quotes_for_games(accepted, [self.game], now=NOW))
        active = dict(self.game, status="in_progress")
        self.assertEqual(build.quotes_for_games(accepted, [active], now=NOW), {})

    def test_raw_github_plain_text_json_is_allowed_only_with_explicit_transport_opt_in(self):
        response = MagicMock()
        response.__enter__.return_value = response
        response.status = 200
        response.headers = {"Content-Type": "text/plain; charset=utf-8", "Age": "4"}
        response.read.return_value = json.dumps(published_feed(self.game)).encode()
        with patch.object(kalshi.urllib.request, "urlopen", return_value=response):
            with self.assertRaisesRegex(build.KalshiError, "non-JSON"):
                build.fetch_kalshi_json(build.KALSHI_PUBLISHED_URL)
            payload, _ = build.fetch_kalshi_json(build.KALSHI_PUBLISHED_URL, allow_plain_text=True)
            self.assertEqual(len(payload["futures"]["quotes"]), 1)
            response.read.return_value = b'{"markets": [NaN]}'
            with self.assertRaises(build.KalshiError):
                build.fetch_kalshi_json(build.KALSHI_PUBLISHED_URL, allow_plain_text=True)


if __name__ == "__main__":
    unittest.main()
