#!/usr/bin/env python3
"""Build the static NFL playoff-simulator snapshot (Python standard library only).

The browser never needs credentials. Live public market and score updates are an
additional feed. Required-feed errors leave the last published snapshot intact; stale ratings have an explicitly
labelled, independently fitted market fallback. See METHODOLOGY.md for assumptions.
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import io
import json
import math
import os
import re
import statistics
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from html.parser import HTMLParser
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(ROOT / "eliminator"))
from eliminator.teams import TEAMS, TEAM_NAMES, display_name, normalize  # noqa: E402
from game_books import fetch_game_books  # noqa: E402
from seed_markets import fetch_seed_markets, merge_seed_markets  # noqa: E402
from kalshi import (fetch_snapshot as fetch_kalshi_snapshot, quotes_for_games,
                    fetch_json as fetch_kalshi_json, validate_futures, merge_futures_snapshots, KalshiError,
                    timestamp as kalshi_timestamp, event_date as kalshi_event_date,
                    expected_event_ticker as kalshi_event_ticker,
                    _trim_market as validate_kalshi_market_row,
                    SOURCE_URL as KALSHI_URL)  # noqa: E402

UTC = dt.timezone.utc
ET = ZoneInfo("America/New_York")
SCHEDULE_URL = "https://raw.githubusercontent.com/nflverse/nfldata/master/data/games.csv"
RATINGS_URL = "https://stats.inpredictable.com/rankings/nfl.php"
ESPN_URL = "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard"
ODDS_URL = "https://api.the-odds-api.com/v4/sports/americanfootball_nfl/odds"
KALSHI_PUBLISHED_URL = "https://raw.githubusercontent.com/trimcrae/Fantasy-Football-Predictions/live-odds/kalshi.json"
NORMAL = statistics.NormalDist()
DIVISIONS = {
    "AFC East": "BUF MIA NE NYJ", "AFC North": "BAL CIN CLE PIT",
    "AFC South": "HOU IND JAX TEN", "AFC West": "DEN KC LAC LV",
    "NFC East": "DAL NYG PHI WAS", "NFC North": "CHI DET GB MIN",
    "NFC South": "ATL CAR NO TB", "NFC West": "ARI LA SF SEA",
}
# Explicit values avoid depending on a third party's changing logo service.
COLORS = {
    "ARI": "97233F", "ATL": "A71930", "BAL": "241773", "BUF": "00338D",
    "CAR": "0085CA", "CHI": "0B162A", "CIN": "FB4F14", "CLE": "311D00",
    "DAL": "003594", "DEN": "FB4F14", "DET": "0076B6", "GB": "203731",
    "HOU": "03202F", "IND": "002C5F", "JAX": "006778", "KC": "E31837",
    "LA": "003594", "LAC": "0080C6", "LV": "000000", "MIA": "008E97",
    "MIN": "4F2683", "NE": "002244", "NO": "D3BC8D", "NYG": "0B2265",
    "NYJ": "125740", "PHI": "004C54", "PIT": "FFB612", "SEA": "002244",
    "SF": "AA0000", "TB": "D50A0A", "TEN": "0C2340", "WAS": "5A1414",
}


class BuildError(ValueError):
    """A validation error that is safe to print (never includes credential URLs)."""


def iso(value: dt.datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def timestamp(value: str) -> dt.datetime:
    return dt.datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(UTC)


def number(value) -> float | None:
    try:
        result = float(value)
        return result if math.isfinite(result) else None
    except (TypeError, ValueError):
        return None


def current_season(now: dt.datetime) -> int:
    local = now.astimezone(ET)
    return local.year - (local.month < 3)


def american_probability(price: float) -> float:
    value = number(price)
    if value is None or abs(value) < 100:
        raise BuildError("Invalid American moneyline")
    return -value / (100 - value) if value < 0 else 100 / (100 + value)


def no_vig_probability(home, away) -> float | None:
    if number(home) is None or number(away) is None:
        return None
    try:
        ph, pa = american_probability(home), american_probability(away)
    except BuildError:
        return None
    return ph / (ph + pa)


class TableRows(HTMLParser):
    """Extract cells, including Inpredictable's deliberately unclosed td tags."""
    def __init__(self):
        super().__init__()
        self.rows, self.row, self.cell = [], None, None

    def close_cell(self):
        if self.cell is not None and self.row is not None:
            self.row.append(re.sub(r"\s+", " ", "".join(self.cell)).strip())
        self.cell = None

    def close_row(self):
        self.close_cell()
        if self.row:
            self.rows.append(self.row)
        self.row = None

    def handle_starttag(self, tag, attrs):
        if tag == "tr":
            self.close_row()
            self.row = []
        elif tag in ("td", "th") and self.row is not None:
            self.close_cell()
            self.cell = []

    def handle_endtag(self, tag):
        if tag in ("td", "th"):
            self.close_cell()
        elif tag == "tr":
            self.close_row()

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)


def parse_ratings(html: str, now: dt.datetime, season: int, completed: int) -> tuple[dict, str, float]:
    match = re.search(r"As of\s+([A-Za-z]+\s+\d{1,2},\s+\d{4})", html)
    if not match:
        raise BuildError("Inpredictable does not provide a recognizable as-of date")
    dated = dt.datetime.strptime(match.group(1), "%B %d, %Y").replace(tzinfo=ET)
    age = (now.astimezone(ET).date() - dated.date()).days
    if age < 0 or age > 3:
        raise BuildError(f"Inpredictable ratings date {dated.date()} is outside the three-day freshness limit")
    if current_season(dated) != season:
        raise BuildError("Inpredictable ratings belong to a different season")
    parser = TableRows()
    parser.feed(html)
    parser.close_row()
    ratings, records = {}, []
    for row in parser.rows:
        if len(row) < 5 or not re.fullmatch(r"\d{1,2}", row[0]):
            continue
        try:
            team = normalize(row[1].strip().replace("\xa0", " ").strip())
        except KeyError:
            continue
        # Sparklines are comma-separated; ranks are integers. The first scalar decimal
        # after the team is visible GPF, not the first point of the hidden sparkline.
        scalars = [float(v) for v in row[2:] if re.fullmatch(r"[-+]?\d+\.\d+", v)]
        if not scalars or abs(scalars[0]) > 35 or team in ratings:
            raise BuildError("Inpredictable rating table contains invalid or duplicate rows")
        ratings[team] = scalars[0]
        record = next((re.fullmatch(r"(\d+)-(\d+)(?:-(\d+))?", v) for v in row[2:]
                       if re.fullmatch(r"(\d+)-(\d+)(?:-(\d+))?", v)), None)
        if record:
            records.append(sum(int(v or 0) for v in record.groups()))
    if set(ratings) != set(TEAMS):
        raise BuildError("Inpredictable rating table must contain all 32 teams")
    if len(records) != 32 or abs(sum(records) / 2 - completed) > 16:
        raise BuildError("Inpredictable team records do not match this season's completed games")
    mean = statistics.mean(ratings.values())
    return {t: round(r - mean, 6) for t, r in ratings.items()}, iso(dated), round(mean, 6)


def parse_schedule(text: str, season: int) -> tuple[list[dict], list[dict]]:
    all_rows = list(csv.DictReader(io.StringIO(text)))
    required = {"game_id", "season", "game_type", "week", "gameday", "gametime",
                "home_team", "away_team", "home_score", "away_score", "result", "spread_line"}
    if not all_rows or not required <= set(all_rows[0]):
        raise BuildError("nflverse schedule is missing required columns")
    rows = [dict(r) for r in all_rows if r["season"] == str(season) and r["game_type"] == "REG"]
    if season < 2021:
        raise BuildError("This simulator supports the 17-game regular-season format (2021 onward)")
    if len(rows) != 272 or len({r["game_id"] for r in rows}) != 272:
        raise BuildError(f"Expected 272 unique regular-season games for {season}; received {len(rows)}")
    counts, weeks = Counter(), set()
    for row in rows:
        try:
            row["home"], row["away"] = normalize(row["home_team"]), normalize(row["away_team"])
            row["week"] = int(row["week"])
        except (KeyError, ValueError) as exc:
            raise BuildError("Invalid team or week in nflverse schedule") from exc
        if row["home"] == row["away"] or not 1 <= row["week"] <= 18:
            raise BuildError("Invalid matchup or week in nflverse schedule")
        for team in (row["home"], row["away"]):
            counts[team] += 1
            key = (team, row["week"])
            if key in weeks:
                raise BuildError("A team appears twice in the same regular-season week")
            weeks.add(key)
    if set(counts) != set(TEAMS) or set(counts.values()) != {17}:
        raise BuildError("Each of the 32 teams must have exactly 17 games")
    return rows, all_rows


def kickoff(row: dict) -> dt.datetime:
    time = row.get("gametime") or "13:00"
    try:
        day = dt.date.fromisoformat(row["gameday"])
        hh, mm = map(int, time.split(":")[:2])
        return dt.datetime(day.year, day.month, day.day, hh, mm, tzinfo=ET).astimezone(UTC)
    except (KeyError, ValueError) as exc:
        raise BuildError("Invalid kickoff date in nflverse schedule") from exc


def scoreboard_index(scoreboard: dict, season: int) -> dict:
    result = {}
    for event in scoreboard.get("events", []):
        if event.get("season", {}).get("year") != season or event.get("season", {}).get("type") != 2:
            continue
        competition = (event.get("competitions") or [{}])[0]
        teams = {c.get("homeAway"): c for c in competition.get("competitors", [])}
        if set(teams) != {"home", "away"}:
            raise BuildError("ESPN event lacks home and away competitors")
        try:
            home = normalize(teams["home"]["team"]["abbreviation"])
            away = normalize(teams["away"]["team"]["abbreviation"])
            key = (int(event["week"]["number"]), home, away)
        except (KeyError, ValueError) as exc:
            raise BuildError("ESPN event has an unrecognized team or week") from exc
        result[key] = {"event": event, "competition": competition, "teams": teams}
    if not result:
        raise BuildError("ESPN returned no regular-season events for the requested season")
    return result


def confirmed_games(rows: list[dict], scoreboard: dict, season: int, now: dt.datetime,
                    warnings: list[str]) -> list[dict]:
    events = scoreboard_index(scoreboard, season)
    games = []
    for row in rows:
        key = (row["week"], row["home"], row["away"])
        item, start = events.get(key), kickoff(row)
        status, home_score, away_score = "scheduled", None, None
        time_tbd = not row.get("gametime") or (row["week"] == 18 and not item)
        if item:
            event, competition = item["event"], item["competition"]
            state = event.get("status", competition.get("status", {})).get("type", {})
            if competition.get("timeValid") is True and event.get("date"):
                time_tbd = False
            time_tbd = time_tbd or competition.get("timeValid") is False or "TBD" in state.get("shortDetail", "")
            if event.get("date"):
                start = timestamp(event["date"])
            if state.get("completed") is True:
                home_score = number(item["teams"]["home"].get("score"))
                away_score = number(item["teams"]["away"].get("score"))
                if any(v is None or v < 0 or int(v) != v for v in (home_score, away_score)) or start > now:
                    raise BuildError("ESPN completed event has invalid scores or a future kickoff")
                home_score, away_score, status = int(home_score), int(away_score), "final"
                old = (number(row.get("home_score")), number(row.get("away_score")))
                if old != (home_score, away_score):
                    warnings.append(f"{row['game_id']}: ESPN's confirmed final supersedes the nflverse result.")
            elif state.get("state") == "in":
                status = "in_progress"
            elif number(row.get("result")) is not None:
                raise BuildError("nflverse and ESPN disagree on whether a scored game is complete")
        elif start <= now or number(row.get("result")) is not None:
            raise BuildError(f"Cannot corroborate completion status for {row['game_id']}; preserving the last snapshot")
        if status != "final" and start < now - dt.timedelta(hours=8):
            warnings.append(f"{row['game_id']}: more than eight hours past scheduled kickoff without a confirmed final. "
                            "The game may be postponed or the result feed delayed; its result remains uncertain.")
        # Future January games need not occur in ESPN's current-calendar-year response.
        games.append({
            "id": row["game_id"], "week": row["week"], "kickoff": iso(start), "kickoffTbd": bool(time_tbd),
            "home": row["home"], "away": row["away"],
            "espnEventId": str(item["event"]["id"]) if item and item["event"].get("id") else None,
            "neutral": str(row.get("location", "Home")).lower() != "home",
            "homeScore": home_score, "awayScore": away_score, "status": status,
        })
        if status == "in_progress":
            progress = item["event"].get("status", item["competition"].get("status", {}))
            games[-1]["live"] = {
                "eventId": games[-1]["espnEventId"],
                "homeScore": number(item["teams"]["home"].get("score")),
                "awayScore": number(item["teams"]["away"].get("score")),
                "period": progress.get("period"), "clock": progress.get("displayClock"),
                "statusDetail": progress.get("type", {}).get("shortDetail"),
                "fetchedAt": iso(now), "probabilityAsOf": None,
                "available": False, "stale": False,
            }
    return sorted(games, key=lambda g: (g["week"], g["kickoff"], g["id"]))


def solve(matrix: list[list[float]], vector: list[float]) -> list[float]:
    """Pivoted elimination for the small positive-definite ridge normal equations."""
    a = [list(row) + [value] for row, value in zip(matrix, vector)]
    n = len(vector)
    for i in range(n):
        pivot = max(range(i, n), key=lambda j: abs(a[j][i]))
        a[i], a[pivot] = a[pivot], a[i]
        if abs(a[i][i]) < 1e-12:
            raise BuildError("Insufficient independent market lines to fit team ratings")
        scale = a[i][i]
        a[i] = [v / scale for v in a[i]]
        for j in range(n):
            if i == j:
                continue
            scale = a[j][i]
            for k in range(i, n + 1):
                a[j][k] -= scale * a[i][k]
    return [row[-1] for row in a]


def fit_market_ratings(rows: list[dict], week: int, hfa: float, rest_per_day: float) -> tuple[dict, dict]:
    indexed = {team: index for index, team in enumerate(TEAMS)}
    n, ridge = len(TEAMS), 0.25
    matrix = [[ridge if i == j else 0.0 for j in range(n)] for i in range(n)]
    vector, used, covered = [0.0] * n, [], set()
    for row in rows:
        spread = number(row.get("spread_line"))
        if spread is None:
            continue
        h, a = indexed[row["home"]], indexed[row["away"]]
        rest = max(-7.0, min(7.0, (number(row.get("home_rest")) or 7) - (number(row.get("away_rest")) or 7)))
        neutral = str(row.get("location", "Home")).lower() != "home"
        y = spread - (0 if neutral else hfa) - rest_per_day * rest
        weight = 1 / (max(0, week - row["week"]) + 0.4)
        matrix[h][h] += weight
        matrix[a][a] += weight
        matrix[h][a] -= weight
        matrix[a][h] -= weight
        vector[h] += weight * y
        vector[a] -= weight * y
        covered.update((row["home"], row["away"]))
        used.append((h, a, y, weight))
    if len(used) < 32 or covered != set(TEAMS):
        raise BuildError("Inpredictable unavailable and market fallback lacks enough lines covering all 32 teams")
    values = solve(matrix, vector)
    mean = statistics.mean(values)
    residual = math.sqrt(sum(w * (values[h] - values[a] - y) ** 2 for h, a, y, w in used) /
                         sum(row[3] for row in used))
    return dict(zip(TEAMS, [round(v - mean, 6) for v in values])), {
        "lines": len(used), "ridgePenalty": ridge, "weightedResidualPoints": round(residual, 4),
        "recencyWeight": "1 / (max(0, currentWeek - gameWeek) + 0.4)",
    }


def historical_parameters(all_rows: list[dict], season: int) -> dict:
    # 2017 is the beginning of the shorter regular-season overtime era. Do not include
    # the season currently being projected; this is a deliberately simple historical rate.
    sample = [r for r in all_rows if r.get("game_type") == "REG" and
              2017 <= int(r.get("season", 0)) < season and number(r.get("result")) is not None]
    if len(sample) < 500:
        raise BuildError("Insufficient historical games to estimate the regular-season tie rate")
    ties = sum(number(r["result"]) == 0 for r in sample)
    recent = [r for r in sample if int(r["season"]) >= season - 5]
    totals = [number(r.get("home_score")) + number(r.get("away_score")) for r in recent
              if number(r.get("home_score")) is not None and number(r.get("away_score")) is not None]
    return {"tieProbability": ties / len(sample), "tieSampleGames": len(sample), "tieSampleTies": ties,
            "tieSampleSeasons": [2017, season - 1], "defaultTotalPoints": statistics.mean(totals)}


def odds_overrides(events: list[dict], games: list[dict], now: dt.datetime) -> dict:
    """No-vig each complete book separately, then average same-event probabilities."""
    from eliminator.teams import resolve
    overrides = {}
    for event in events:
        home, away = resolve(event.get("home_team")), resolve(event.get("away_team"))
        try:
            start = timestamp(event["commence_time"])
        except (KeyError, TypeError, ValueError):
            continue
        matched = [g for g in games if g["home"] == home and g["away"] == away and
                   g["status"] == "scheduled" and start > now and
                   abs((timestamp(g["kickoff"]) - start).total_seconds()) < 6 * 3600]
        if len(matched) != 1:
            continue
        probabilities, dates = [], []
        for book in event.get("bookmakers", []):
            for market in book.get("markets", []):
                if market.get("key") != "h2h":
                    continue
                outcomes = market.get("outcomes", [])
                if len(outcomes) != 2:
                    continue
                prices = {resolve(o.get("name")): o.get("price") for o in outcomes}
                probability = no_vig_probability(prices.get(home), prices.get(away))
                dated = market.get("last_update") or book.get("last_update")
                try:
                    age = (now - timestamp(dated)).total_seconds()
                except (TypeError, ValueError):
                    continue
                if probability is not None and -300 <= age <= 6 * 3600:
                    probabilities.append(probability)
                    dates.append(dated)
        if probabilities:
            overrides[matched[0]["id"]] = {"probability": statistics.mean(probabilities),
                                             "books": len(probabilities), "asOf": min(dates)}
    return overrides


def build_snapshot(schedule_csv: str, ratings_html: str | None, scoreboard: dict, *,
                   now: dt.datetime, season: int | None = None, metadata: dict | None = None,
                   odds_events: list[dict] | None = None, ratings_error: str | None = None,
                   odds_error: str | None = None, kalshi_payload: dict | None = None,
                   kalshi_error: str | None = None) -> dict:
    season, metadata = season or current_season(now), metadata or {}
    rows, all_rows = parse_schedule(schedule_csv, season)
    warnings: list[str] = []
    games = confirmed_games(rows, scoreboard, season, now, warnings)
    completed = sum(g["status"] == "final" for g in games)
    week = min((g["week"] for g in games if g["status"] != "final"), default=18)
    calibration = json.loads((ROOT / "eliminator" / "calibration.json").read_text())["model"]
    hfa, sigma, rest_effect = calibration["hfa"], calibration["sigma"], calibration["rest_per_day"]
    history = historical_parameters(all_rows, season)
    fallback_detail, ratings_date, centering_offset = None, None, None
    try:
        if not ratings_html:
            raise BuildError(ratings_error or "Inpredictable feed unavailable")
        ratings, ratings_date, centering_offset = parse_ratings(ratings_html, now, season, completed)
        rating_source = "inpredictable"
    except (BuildError, ValueError) as exc:
        warnings.append(f"{exc}. Using our fitted market ratings.")
        ratings, fallback_detail = fit_market_ratings(rows, week, hfa, rest_effect)
        rating_source = "market-fit"
    live = odds_overrides(odds_events or [], games, now)
    if odds_error:
        warnings.append("Optional Odds API refresh unavailable; using the nflverse market snapshot.")
    rows_by_id = {r["game_id"]: r for r in rows}
    source_counts = Counter()
    for game in games:
        row = rows_by_id[game["id"]]
        spread, total = number(row.get("spread_line")), number(row.get("total_line"))
        ml_home, ml_away = number(row.get("home_moneyline")), number(row.get("away_moneyline"))
        rest = max(-7.0, min(7.0, (number(row.get("home_rest")) or 7) - (number(row.get("away_rest")) or 7)))
        margin = ratings[game["home"]] - ratings[game["away"]] + (0 if game["neutral"] else hfa) + rest_effect * rest
        probability = no_vig_probability(ml_home, ml_away)
        quote_time = None
        if game["id"] in live:
            override = live[game["id"]]
            probability, quote_time = override["probability"], override["asOf"]
            margin = sigma * NORMAL.inv_cdf(probability)
            source, detail = "odds-api", f"No-vig consensus from {override['books']} sportsbook quotes"
        elif probability is not None:
            margin = spread if spread is not None else sigma * NORMAL.inv_cdf(probability)
            source, detail = "moneyline", "nflverse two-sided moneyline, normalized to remove the bookmaker margin; quote time not supplied"
        elif spread is not None:
            margin, probability = spread, NORMAL.cdf(spread / sigma)
            source, detail = "spread", "nflverse posted spread, converted with the repository's calibrated normal model; quote time not supplied"
        else:
            probability = NORMAL.cdf(margin / sigma)
            source, detail = "rating", f"{'Inpredictable GPF' if rating_source == 'inpredictable' else 'Our fitted market ratings'} + home field + rest adjustment"
            quote_time = ratings_date
        game.update({
            "homeWinProbability": round(probability, 9), "tieProbability": round(history["tieProbability"], 9),
            "homeMargin": round(margin, 6), "totalPoints": round(total if total is not None else history["defaultTotalPoints"], 4),
            "probabilitySource": source, "probabilityDetail": detail, "probabilityAsOf": quote_time,
            "homeMoneyline": ml_home, "awayMoneyline": ml_away, "postedHomeMargin": spread,
        })
        if game["status"] != "final":
            source_counts[source] += 1
    kalshi_quotes = {}
    if kalshi_payload is not None:
        try:
            if kalshi_payload.get("season") != season:
                raise KalshiError("Kalshi feed is for another season")
            kalshi_quotes = quotes_for_games(kalshi_payload, games, now=now,
                default_tie_probability=history["tieProbability"], warnings=warnings)
        except KalshiError as error:
            kalshi_error = str(error)
    if kalshi_error:
        warnings.append(f"Kalshi snapshot unavailable ({kalshi_error}); the page will retry the public market feed. Matching last known scheduled-game quotes are retained when available; other market odds and ratings supply the remaining fallback.")
    transport = kalshi_payload.get("transport", {}) if kalshi_payload else {}
    if transport.get("primaryError"):
        warnings.append(f"Direct Kalshi refresh failed ({transport['primaryError']}); using the validated public market publication with its original observation times.")
    futures = None
    if kalshi_payload is not None and "futures" in kalshi_payload:
        try:
            futures = validate_snapshot_futures(kalshi_payload["futures"], season, now=now)
        except KalshiError:
            futures = None
            warnings.append("Kalshi futures refresh unavailable; last known season markets will be retained with their observation times.")
    for game in games:
        quote = kalshi_quotes.get(game["id"])
        if not quote:
            continue
        pregame = {field: game[field] for field in ("homeWinProbability", "tieProbability",
                    "probabilitySource", "probabilityAsOf", "probabilityDetail")}
        raw_home = max(0.0, quote["marketHomeProbability"] - quote["tieProbability"] / 2)
        single = len(quote["marketTickers"]) == 1
        browser_quote = dict(quote, gameId=game["id"], rawHome=raw_home,
            spread=quote["bidAskSpread"], singleContract=single)
        game.update({"homeWinProbability": quote["homeWinProbability"],
            "tieProbability": quote["tieProbability"],
            "probabilitySource": "kalshi-live" if game["status"] == "in_progress" else "kalshi",
            "probabilityAsOf": quote["quoteAsOf"], "probabilityDetail": quote["probabilityDetail"]})
        game["live"] = dict(game.get("live", {}), source="kalshi", available=True, stale=False,
            pregame=pregame, fetchedAt=kalshi_payload["capturedAt"],
            quoteAsOf=quote["quoteAsOf"], probabilityAsOf=quote["quoteAsOf"],
            homeWinProbability=raw_home, tieProbability=quote["tieProbability"],
            marketHomeProbability=quote["marketHomeProbability"], spread=quote["bidAskSpread"],
            singleContract=single, marketUrl=quote["marketUrl"], url=quote["marketUrl"],
            kalshiEventTicker=quote["eventTicker"], kalshiQuote=browser_quote)
    source_counts = Counter(g["probabilitySource"] for g in games if g["status"] != "final")
    if any(g["status"] == "in_progress" and g["probabilitySource"] != "kalshi-live" for g in games):
        warnings.append("Games in progress use the snapshot's pregame odds until the page retrieves Kalshi quotes or ESPN win probabilities. A final result is fixed only after completion is confirmed.")
    sources = []
    for key, name, url in (("schedule", "nflverse schedule, results and market lines", SCHEDULE_URL),
                           ("scoreboard", "ESPN completion-status verification", ESPN_URL),
                           ("ratings", "Inpredictable betting-market rankings", RATINGS_URL)):
        meta = metadata.get(key, {})
        sources.append({"name": name, "url": meta.get("url", url),
                        "fetchedAt": meta.get("fetchedAt", iso(now) if key != "ratings" or ratings_html else None),
                        "asOf": ratings_date if key == "ratings" else meta.get("asOf"),
                        "status": "fresh" if key != "ratings" or rating_source == "inpredictable" else "fallback",
                        "detail": ("Date published on the rankings page" if key == "ratings" and ratings_date else
                                   "Per-quote timestamps are not supplied; fetchedAt is retrieval time" if key == "schedule" else
                                   "Only completed=true events are locked as final" if key == "scoreboard" else
                                   "Unavailable or stale; our market fit supplies team ratings")})
    if kalshi_payload is not None or kalshi_error:
        sources.insert(0, {"name": "Kalshi NFL game markets", "url": KALSHI_URL,
            "fetchedAt": kalshi_payload.get("capturedAt") if kalshi_payload else None,
            "asOf": min((q["quoteAsOf"] for q in kalshi_quotes.values()), default=None),
            "status": "fallback" if kalshi_error else "fresh", "gamesPriced": len(kalshi_quotes),
            "detail": "Pregame averages include available DraftKings and FanDuel lines. Kalshi takes priority in play. A tie pays half. Observation time is not order-change time."})
        if transport.get("url"):
            sources[0].update(publicationUrl=transport["url"], publicationRetrievedAt=transport.get("fetchedAt"))
    if odds_events is not None or odds_error:
        sources.append({"name": "The Odds API (optional)", "url": "https://the-odds-api.com/",
                        "fetchedAt": metadata.get("odds", {}).get("fetchedAt", None if odds_error else iso(now)),
                        "asOf": min((v["asOf"] for v in live.values()), default=None),
                        "status": "fallback" if odds_error else "fresh", "gamesPriced": len(live)})
    if futures is not None:
        sources.insert(1, {"name": "Kalshi NFL season markets",
            "url": "https://kalshi.com/nfl/playoff-bracket",
            "fetchedAt": futures.get("source", {}).get("fetchedAt", futures["capturedAt"]),
            "asOf": min((quote["quoteAsOf"] for quote in futures["quotes"]), default=None),
            "status": "partial" if futures.get("stale") else "fresh", "contracts": len(futures["quotes"]),
            "detail": "Quoted playoff, division, conference, Super Bowl and seed markets anchor the baseline. Prices are unnormalized bid/ask midpoints; book ranges constrain inferred probabilities."})
        if transport.get("url"):
            sources[1].update(publicationUrl=transport["url"], publicationRetrievedAt=transport.get("fetchedAt"))
    teams = []
    for team in TEAMS:
        group = next(group for group, members in DIVISIONS.items() if team in members.split())
        conference, division = group.split()
        teams.append({"id": team, "name": display_name(team), "shortName": TEAM_NAMES[team][1],
                      "conference": conference, "division": division, "rating": ratings[team],
                      "sourceRating": round(ratings[team] + centering_offset, 6) if centering_offset is not None else None,
                      "color": "#" + COLORS[team]})
    payload = {
        "schemaVersion": 1, "season": season, "generatedAt": iso(now), "asOf": iso(now),
        "currentWeek": week, "sources": sources,
        "model": {"ratingSource": rating_source, "homeFieldPoints": hfa, "spreadSigma": sigma,
                  "byeRestPoints": calibration["week18_rest"]["bye"],
                  "restPointsPerDay": rest_effect, "ratingAsOf": ratings_date, **history,
                  "ratingCenteringOffset": centering_offset,
                  "calibration": "../eliminator/calibration.json", "marketFit": fallback_detail,
                  "probabilityConvention": "homeWinProbability is conditional on no tie; P(home)=(1-tieProbability)*homeWinProbability",
                  "remainingSourceCounts": dict(source_counts)},
        "teams": teams, "games": games, "warnings": warnings,
    }
    if futures is not None:
        payload["futures"] = futures
        annotate_futures_freshness(payload)
    validate_snapshot(payload)
    return payload


def validate_snapshot(payload: dict, previous: dict | None = None):
    if len(payload["teams"]) != 32 or len(payload["games"]) != 272:
        raise BuildError("Snapshot is missing teams or games")
    for game in payload["games"]:
        if not 0 <= game["homeWinProbability"] <= 1 or not 0 <= game["tieProbability"] <= 1:
            raise BuildError("Snapshot contains invalid game probabilities")
        if game["status"] != "final" and (game["homeScore"] is not None or game["awayScore"] is not None):
            raise BuildError("Unfinished games must not carry final scores")
    if previous and previous.get("season") == payload["season"]:
        finals = {g["id"] for g in payload["games"] if g["status"] == "final"}
        old_finals = {g["id"] for g in previous.get("games", []) if g.get("status") == "final"}
        if not old_finals <= finals:
            raise BuildError("Refresh would remove previously confirmed finals; preserving the last snapshot")
    json.dumps(payload, allow_nan=False)


def retain_scheduled_kalshi_quotes(payload: dict, previous: dict | None):
    """A failed feed does not withdraw a scheduled market; match the browser policy."""
    source = next((row for row in payload.get("sources", [])
                   if row.get("name") == "Kalshi NFL game markets" and row.get("status") == "fallback"), None)
    if not source or not previous or previous.get("season") != payload["season"]:
        return
    now = kalshi_timestamp(payload["generatedAt"])
    old_games = {game["id"]: game for game in previous.get("games", [])}
    retained = []
    for game in payload["games"]:
        old = old_games.get(game["id"], {})
        # Retain only the identifiable exchange quote behind a saved average.
        # Expired sportsbook prices never become a last-known Kalshi price.
        if old.get("probabilitySource") == "game-consensus":
            overlay = old.get("gameConsensus")
            raw = overlay.get("base") if isinstance(overlay, dict) else None
            if not isinstance(raw, dict):
                continue
            old = {**old, **{key: raw.get(key) for key in
                ("probabilitySource", "homeWinProbability", "probabilityAsOf")}}
        if (game["status"] != "scheduled" or old.get("status") != "scheduled"
                or old.get("probabilitySource") != "kalshi"
                or game.get("probabilitySource") in ("kalshi", "kalshi-live")
                or any(old.get(field) != game.get(field) for field in ("home", "away", "week", "espnEventId"))):
            continue
        live = old.get("live", {})
        if not isinstance(live, dict):
            continue
        quote = live.get("kalshiQuote")
        if not isinstance(quote, dict):
            continue
        try:
            event = kalshi_event_ticker(game)
            stamp = kalshi_timestamp(quote.get("quoteAsOf"))
            values = [quote.get(field) for field in ("homeWinProbability", "tieProbability", "marketHomeProbability")]
            if (kalshi_event_ticker(old) != event or quote.get("eventTicker") != event
                    or live.get("kalshiEventTicker") != event or quote.get("gameId") != game["id"]
                    or stamp > now + dt.timedelta(seconds=30)
                    or old.get("probabilityAsOf") != quote["quoteAsOf"]
                    or live.get("quoteAsOf") != quote["quoteAsOf"]
                    or any(isinstance(value, bool) or not isinstance(value, (int, float))
                           or not math.isfinite(value) or not 0 <= value <= 1 for value in values)):
                continue
            home, tie, market = values
            if (old.get("homeWinProbability") != home or old.get("tieProbability") != tie
                    or not math.isclose(market, (1 - tie) * home + tie / 2, abs_tol=1e-9)):
                continue
        except KalshiError:
            continue
        pregame = {field: game[field] for field in ("homeWinProbability", "tieProbability",
                   "probabilitySource", "probabilityAsOf", "probabilityDetail")}
        game.update(homeWinProbability=home, tieProbability=tie, probabilitySource="kalshi",
                    probabilityAsOf=quote["quoteAsOf"],
                    probabilityDetail="Last known Kalshi pregame probability; the current market feed is unavailable or delayed.")
        game["live"] = dict(live, pregame=pregame, source="kalshi", available=True, stale=True)
        retained.append(game)
    if not retained:
        return
    quoted = [game for game in payload["games"] if game["status"] != "final"
              and game.get("probabilitySource") in ("kalshi", "kalshi-live")]
    source.update(status="stale", gamesPriced=len(quoted), retainedGames=len(retained),
                  asOf=min(game["probabilityAsOf"] for game in quoted),
                  detail="Last known scheduled-game quotes retained after a failed refresh; original observation times are unchanged. The page retries the public feed.")
    payload["model"]["remainingSourceCounts"] = dict(Counter(
        game["probabilitySource"] for game in payload["games"] if game["status"] != "final"))
    payload["warnings"].append(f"Game market refresh unavailable. {len(retained)} matching scheduled-game Kalshi quotes are retained as stale; their original observation times are unchanged.")


def validate_snapshot_futures(original: dict, season: int, *, now: dt.datetime) -> dict:
    """Independent refreshes may carry old valid rows; corruption remains fatal."""
    partial = isinstance(original, dict) and "completedSeries" in original
    clean = validate_futures(original, season, now=now,
        max_age_seconds=float("inf") if partial else 900)
    if len(clean["quotes"]) != len(original.get("quotes", [])):
        raise KalshiError("Some futures observations are stale or invalid; preserving the prior collection")
    if partial:
        # The shared publisher merge validates per-family completion clocks.
        # An old carried row must not suppress a newly observed first-seed quote.
        clean = merge_futures_snapshots(None, clean, now=now)
        if clean is None:
            raise KalshiError("The partial futures collection has no successful observation")
        clean["quotes"] = [dict(row, stale=bool(row.get("stale"))
            or (now - kalshi_timestamp(row["quoteAsOf"])).total_seconds() > 900) for row in clean["quotes"]]
        clean["stale"] = any(row["stale"] for row in clean["quotes"])
    return clean


def annotate_futures_freshness(payload: dict):
    """Expose mixed observation ages and make the fitter's stale skip explicit."""
    futures = payload.get("futures")
    if not futures or "completedSeries" not in futures:
        return
    now = kalshi_timestamp(payload["generatedAt"])
    futures["quotes"] = [dict(row, stale=bool(row.get("stale"))
        or (now - kalshi_timestamp(row["quoteAsOf"])).total_seconds() > 900) for row in futures["quotes"]]
    stale_count = sum(bool(row["stale"]) for row in futures["quotes"])
    futures["stale"] = stale_count > 0
    source = next((row for row in payload["sources"] if row.get("name") == "Kalshi NFL season markets"), None)
    if source is None:
        source = {"name": "Kalshi NFL season markets", "url": "https://kalshi.com/nfl/playoff-bracket"}
        payload["sources"].append(source)
    source.update(fetchedAt=futures.get("source", {}).get("fetchedAt", futures["capturedAt"]),
        asOf=min((row["quoteAsOf"] for row in futures["quotes"]), default=None),
        status="stale" if stale_count == len(futures["quotes"]) and stale_count else "partial" if stale_count else "fresh",
        contracts=len(futures["quotes"]), freshContracts=len(futures["quotes"]) - stale_count,
        staleContracts=stale_count)
    if stale_count:
        warning = "Some season markets retain older observations at their original times. Futures fitting is skipped while the collection contains stale quotes."
        if warning not in payload["warnings"]:
            payload["warnings"].append(warning)


def write_snapshot(payload: dict, destination: Path):
    previous = json.loads(destination.read_text()) if destination.exists() else None
    retain_scheduled_kalshi_quotes(payload, previous)
    if isinstance(payload.get("futures"), dict) and "completedSeries" in payload["futures"]:
        prior_futures = None
        if previous and previous.get("season") == payload["season"] and previous.get("futures"):
            try:
                prior_futures = validate_futures(previous["futures"], payload["season"],
                    now=kalshi_timestamp(payload["generatedAt"]), max_age_seconds=float("inf"))
                if len(prior_futures["quotes"]) != len(previous["futures"].get("quotes", [])):
                    prior_futures = None
            except KalshiError:
                pass
        payload["futures"] = merge_futures_snapshots(prior_futures, payload["futures"],
            now=kalshi_timestamp(payload["generatedAt"]))
        annotate_futures_freshness(payload)
    if ("futures" not in payload and previous and previous.get("season") == payload["season"]
            and previous.get("futures")):
        try:
            retained = validate_futures(previous["futures"], payload["season"],
                now=dt.datetime.fromisoformat(payload["generatedAt"].replace("Z", "+00:00")),
                max_age_seconds=float("inf"))
            retained["stale"] = True
            retained["quotes"] = [dict(quote, stale=True) for quote in retained["quotes"]]
            payload["futures"] = retained
            payload["warnings"].append("Season market refresh unavailable. Last known Kalshi futures are retained; their original observation times are unchanged.")
            payload["sources"].append({"name": "Kalshi NFL season markets",
                "url": "https://kalshi.com/nfl/playoff-bracket",
                "fetchedAt": retained.get("source", {}).get("fetchedAt", retained["capturedAt"]),
                "asOf": min((quote["quoteAsOf"] for quote in retained["quotes"]), default=None),
                "status": "stale", "contracts": len(retained["quotes"]),
                "detail": "Last known futures quotes; the refresh failed. The page retries the public feed."})
        except KalshiError:
            pass  # A corrupt/wrong-season old collection must not contaminate a refresh.
    seed_markets = merge_seed_markets((previous or {}).get("futures", {}).get("seedMarkets"),
                                      payload.pop("seedMarkets", None), payload["season"],
                                      kalshi_timestamp(payload["generatedAt"]))
    if seed_markets:
        futures = payload.setdefault("futures", {"schemaVersion": 1, "season": payload["season"],
                                                 "capturedAt": payload["generatedAt"], "quotes": []})
        futures["seedMarkets"] = seed_markets
    elif payload.get("futures"):
        payload["futures"].pop("seedMarkets", None)
    validate_snapshot(payload, previous)
    destination.parent.mkdir(parents=True, exist_ok=True)
    name = None
    try:
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=destination.parent,
                                         prefix=".snapshot-", suffix=".tmp", delete=False) as handle:
            name = handle.name
            json.dump(payload, handle, indent=2, allow_nan=False)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(name, destination)
    finally:
        if name and os.path.exists(name):
            os.unlink(name)


def fetch(url: str) -> tuple[str, dict]:
    request = urllib.request.Request(url, headers={"User-Agent": "PlayoffLab/1.0 (+https://github.com/trimcrae/Fantasy-Football-Predictions)",
                                                   "Accept": "application/json,text/csv,text/html;q=0.9,*/*;q=0.8"})
    with urllib.request.urlopen(request, timeout=40) as response:
        data = response.read().decode("utf-8-sig")
    # Retrieval time is intentionally NOT claimed to be the underlying quote's time.
    return data, {"fetchedAt": iso(dt.datetime.now(UTC)), "asOf": None}


def safe_error(exc: Exception) -> str:
    if isinstance(exc, (BuildError, KalshiError)):
        return str(exc)
    if isinstance(exc, urllib.error.HTTPError):
        return f"HTTP {exc.code}"
    return type(exc).__name__  # request errors can contain a secret-bearing URL


def validate_published_kalshi(payload: dict, season: int, *, now: dt.datetime) -> dict:
    """Accept independent fresh observations without refreshing carried clocks.

    This is an alternate transport for the same anonymous Kalshi export, not a
    second price source. Game-specific matching and the stricter two-minute live
    cutoff are still applied by quotes_for_games once the schedule is available.
    """
    if (not isinstance(payload, dict) or payload.get("schemaVersion") != 1
            or payload.get("season") != season or not isinstance(payload.get("markets"), list)):
        raise KalshiError("Published Kalshi feed has an invalid schema or season")
    original_futures = payload.get("futures")
    partial = isinstance(original_futures, dict) and "completedSeries" in original_futures
    if not partial and (not isinstance(original_futures, dict) or original_futures.get("stale")
            or original_futures.get("status") == "stale"
            or (isinstance(original_futures.get("source"), dict)
                and original_futures["source"].get("status") == "stale")
            or not isinstance(original_futures.get("quotes"), list) or not original_futures["quotes"]
            or any(not isinstance(row, dict) or row.get("stale") for row in original_futures["quotes"])):
        raise KalshiError("Published Kalshi futures are missing, empty, malformed, or explicitly stale")
    futures = validate_snapshot_futures(original_futures, season, now=now)
    fresh_futures = partial and bool(futures.get("completedSeries"))
    if not payload["markets"] and not fresh_futures:
        raise KalshiError("Published Kalshi feed has no game markets or independently refreshed futures")
    source = payload.get("source")
    if not isinstance(source, dict):
        raise KalshiError("Published Kalshi source metadata is missing")
    captured = kalshi_timestamp(payload.get("capturedAt"))
    fetched = kalshi_timestamp(source.get("fetchedAt"))
    raw_age = source.get("cacheAgeSeconds", 0)
    if isinstance(raw_age, bool):
        raise KalshiError("Published Kalshi cache age is invalid")
    try:
        cache_age = float(raw_age)
    except (TypeError, ValueError):
        raise KalshiError("Published Kalshi cache age is invalid") from None
    if not math.isfinite(cache_age) or cache_age < 0:
        raise KalshiError("Published Kalshi cache age is invalid")
    observed = min(captured, fetched) - dt.timedelta(seconds=cache_age)
    age = (now - observed).total_seconds()
    if (captured > fetched or captured > now + dt.timedelta(seconds=30)
            or fetched > now + dt.timedelta(seconds=30) or age < -30
            or age > 900 and not fresh_futures):
        raise KalshiError("Published Kalshi game observations are stale or have inconsistent timestamps")
    rows, tickers = [], set()
    for raw in payload["markets"]:
        row = validate_kalshi_market_row(raw)
        if row["ticker"] in tickers:
            raise KalshiError("Published Kalshi feed repeats a game contract")
        tickers.add(row["ticker"])
        day = kalshi_event_date(row["event_ticker"])
        if day.year - (day.month < 3) != season:
            raise KalshiError("Published Kalshi game contract belongs to another season")
        rows.append(row)
    return dict(payload, markets=rows, futures=futures)


def fetch_kalshi_with_fallback(season: int) -> dict:
    """Use the existing public publication if this runner's direct request fails."""
    try:
        return fetch_kalshi_snapshot(season)
    except Exception as primary:
        primary_error = safe_error(primary)
    try:
        bucket = int(dt.datetime.now(UTC).timestamp()) // 30
        published, metadata = fetch_kalshi_json(f"{KALSHI_PUBLISHED_URL}?v={bucket}",
            timeout=20, allow_plain_text=True)
        payload = validate_published_kalshi(published, season, now=dt.datetime.now(UTC))
    except Exception as fallback:
        raise BuildError(f"Direct Kalshi request failed: {primary_error}; public publication failed: {safe_error(fallback)}") from None
    # Publication retrieval is transport provenance only. Never replace the
    # original API capture/source/individual quote observation timestamps.
    payload["transport"] = {"url": KALSHI_PUBLISHED_URL,
        "fetchedAt": metadata.get("fetchedAt"), "primaryError": primary_error}
    return payload


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--season", type=int)
    parser.add_argument("--output", type=Path, default=Path(__file__).parent / "data" / "latest.json")
    args = parser.parse_args(argv)
    now = dt.datetime.now(UTC)
    season = args.season or current_season(now)
    # ESPN partitions by calendar year. January flexes matter in December,
    # including games moved to another day and their market identities.
    years = (season, season + 1)
    scoreboard_urls = [ESPN_URL + f"?dates={year}&seasontype=2&limit=1000" for year in years]
    try:
        with ThreadPoolExecutor(max_workers=6) as pool:
            schedule_job = pool.submit(fetch, SCHEDULE_URL)
            ratings_job = pool.submit(fetch, RATINGS_URL)
            kalshi_job = pool.submit(fetch_kalshi_with_fallback, season)
            status_jobs = [pool.submit(fetch, url) for url in scoreboard_urls]
            key = os.environ.get("ODDS_API_KEY")
            odds_job = pool.submit(fetch, ODDS_URL + "?" + urllib.parse.urlencode({
                "apiKey": key, "regions": "us", "markets": "h2h", "oddsFormat": "american"})) if key else None
            schedule, schedule_meta = schedule_job.result()
            scoreboard, scoreboard_times = {"events": []}, []
            for job in status_jobs:
                body, meta = job.result()
                scoreboard["events"].extend(json.loads(body).get("events", []))
                scoreboard_times.append(meta["fetchedAt"])
            ratings, ratings_meta, ratings_error = None, {}, None
            try:
                ratings, ratings_meta = ratings_job.result()
            except Exception as exc:
                ratings_error = f"Inpredictable refresh unavailable ({safe_error(exc)})"
            odds_events, odds_meta, odds_error = None, {}, None
            if odds_job:
                try:
                    body, odds_meta = odds_job.result()
                    odds_events = json.loads(body)
                    if not isinstance(odds_events, list):
                        raise BuildError("Unexpected odds feed response")
                except Exception as exc:
                    odds_error = safe_error(exc)
            kalshi_payload, kalshi_error = None, None
            try:
                kalshi_payload = kalshi_job.result()
            except Exception as exc:
                kalshi_error = safe_error(exc)
            payload = build_snapshot(schedule, ratings, scoreboard, now=dt.datetime.now(UTC), season=season,
                                     metadata={"schedule": schedule_meta, "ratings": ratings_meta, "odds": odds_meta,
                                               "scoreboard": {"fetchedAt": min(scoreboard_times), "url": scoreboard_urls[-1]}},
                                     odds_events=odds_events, ratings_error=ratings_error, odds_error=odds_error,
                                     kalshi_payload=kalshi_payload, kalshi_error=kalshi_error)
            books_job = pool.submit(fetch_game_books, payload["games"])
            payload["seedMarkets"] = fetch_seed_markets(season, payload["teams"])
            books = books_job.result()
            if books is not None:
                payload["gameBooks"] = books
                print(f"Collected {len(books['quotes'])} two-sided DraftKings and FanDuel moneylines.")
            payload["generatedAt"] = payload["asOf"] = iso(dt.datetime.now(UTC))
            write_snapshot(payload, args.output)
        completed = sum(g["status"] == "final" for g in payload["games"])
        print(f"Built {season} playoff snapshot: {completed} final, {272 - completed} remaining; "
              f"ratings={payload['model']['ratingSource']}; sources={payload['model']['remainingSourceCounts']}")
        for warning in payload["warnings"]:
            print(f"WARNING: {warning}")
        return 0
    except Exception as exc:
        print(f"Playoff data refresh failed; existing snapshot preserved: {safe_error(exc)}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
