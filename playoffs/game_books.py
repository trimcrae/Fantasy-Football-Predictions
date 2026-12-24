"""Two-sided pregame NFL moneylines from public, full-board listings.

Check weekly boards for the next two weeks with confirmed games. Each
observation includes any transport cache age and dates the board check.
"""
from __future__ import annotations

import datetime as dt
import json
import re
import urllib.request
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from email.utils import parsedate_to_datetime

from kalshi import ALIASES, ET, UTC, iso, timestamp

SPORTSLINE_URL = "https://www.sportsline.com/nfl/odds/"
VEGASINSIDER_URL = "https://www.vegasinsider.com/nfl/odds/las-vegas/?week={season}-reg-{week}"
BOOKS = {"draftkings": "DraftKings", "fanduel": "FanDuel"}
MAX_BYTES = 4_000_000
MAX_AGE = dt.timedelta(minutes=15)


def _read(url, now):
    with urllib.request.urlopen(url, timeout=8) as response:
        if response.status != 200 or "text/html" not in response.headers.get("Content-Type", "").lower():
            raise ValueError("Unexpected odds board response")
        body = response.read(MAX_BYTES + 1)
        if len(body) > MAX_BYTES:
            raise ValueError("Oversized odds board")
        checked = now or dt.datetime.now(UTC)
        age = int(response.headers.get("Age", "0"))
        if not 0 <= age <= MAX_AGE.total_seconds():
            raise ValueError("Invalid odds board cache age")
        observed = checked - dt.timedelta(seconds=age)
        if response.headers.get("Date"):
            origin = parsedate_to_datetime(response.headers["Date"])
            if origin.tzinfo is None or origin > checked + dt.timedelta(minutes=1):
                raise ValueError("Invalid odds board date")
            observed = min(observed, origin)
        if checked - observed > MAX_AGE:
            raise ValueError("Stale odds board")
        return body.decode("utf-8"), observed


def _sportsline(html):
    # Reassemble the JSON text frames before reading the normalized game and team records.
    frames = re.findall(r"<script[^>]*>self\.__next_f\.push\((.*?)\)</script>", html, re.S)
    text = "".join(frame[1] for frame in map(json.loads, frames)
                   if len(frame) == 2 and frame[0] == 1 and isinstance(frame[1], str))
    found = False
    for frame in text.splitlines():
        if '"apolloState":' not in frame or '"OddsCompetitionDTO:' not in frame:
            continue
        state = json.loads(frame.split(":", 1)[1])[3]["apolloState"]
        found = True
        for key, event in state.items():
            if not key.startswith("OddsCompetitionDTO:") or not isinstance(event, dict):
                continue
            if (event.get("league") != "NFL" or event.get("deleted") is not False
                    or event.get("competitionStatus") != "SCHEDULED"):
                continue
            try:
                home = state[event["homeTeam"]["__ref"]]["abbr"]
                away = state[event["awayTeam"]["__ref"]]["abbr"]
                kickoff = event["scheduledTime"]
                books = event["sportsBookOdds"]
            except (KeyError, TypeError):
                continue
            if not isinstance(books, dict):
                continue
            for name, book in BOOKS.items():
                item = books.get(name)
                line = item.get("moneyline") if isinstance(item, dict) else None
                if not isinstance(line, dict) or set(line) != {"home", "away"}:
                    continue
                if all(isinstance(row, dict) and row.get("enabled") is True
                       and row.get("source") == "MARKET" and row.get("bookName") == book
                       and row.get("type") == "MONEY_LINE" and row.get("side") == side.upper()
                       for side, row in line.items()):
                    yield home, away, kickoff, book, line["home"].get("outcomeOdds"), line["away"].get("outcomeOdds")
    if not found:
        raise ValueError("Missing SportsLine game board")


def _team_row(row, width):
    # Keep unavailable cells in place. An extra spacer may follow the consensus column.
    cells = re.findall(r'<td class="([^"]+)"[^>]*>(.*?)</td>', row, re.S)
    if cells and cells[-1][0] == "game-odds blank":
        cells.pop()
    if (len(cells) != width + 1 or cells[0][0] != "game-team" or "colspan" in row
            or any(cls != "game-odds" for cls, _ in cells[1:])):
        return None
    teams = re.findall(r'data-abbr="([A-Z]{2,3})"', cells[0][1])
    if len(teams) != 1:
        return None
    prices = []
    for _, cell in cells[1:]:
        values = re.findall(r'<span class="data-moneyline">\s*([^<]+?)\s*</span>', cell)
        active = not re.search(r"disabled|suspended", cell, re.I)
        prices.append(values[0] if active and len(values) == 1 else None)
    return teams[0], prices


def _vegas_insider(html):
    # --0 is the full-game market. The header varies by matchup and includes
    # both an opener and a consensus. Only named, unique book columns count.
    tables = re.findall(r'<tbody id="odds-table-moneyline--0"[^>]*>(.*?)</tbody>', html, re.S)
    if len(tables) != 1:
        raise ValueError("Expected a single full-game moneyline table")
    rows = re.findall(r'<tr\b[^>]*>(.*?)</tr>', tables[0], re.S)
    for i, header in enumerate(rows[:-2]):
        time = re.search(r'<td class="game-time"[^>]*>\s*<span data-role="localtime" data-value="([^"]+)"'
                         r'[^>]*></span>\s*</td>', header)
        if not time:  # Live and final scores replace the pregame time.
            continue
        columns = []
        for cell in re.findall(r'<th\b[^>]*>(.*?)</th>', header, re.S):
            labels = re.findall(r'<img\b[^>]*\balt="([^"]+)"', cell)
            columns.append(labels[0].lower() if len(labels) == 1 else None)
        away = _team_row(rows[i + 1], len(columns))
        home = _team_row(rows[i + 2], len(columns))
        if not home or not away or (i + 3 < len(rows) and 'class="game-team"' in rows[i + 3]):
            continue
        for name, book in BOOKS.items():
            if columns.count(name) == 1:
                index = columns.index(name)
                yield home[0], away[0], time[1], book, home[1][index], away[1][index]


def _key(home, away, start):
    return ALIASES.get(home, home), ALIASES.get(away, away), start.astimezone(ET).date()


def _price(raw):
    if str(raw).lower() == "even":
        return 100
    if not re.fullmatch(r"[+-]?[0-9]{3,6}", str(raw)) or not 100 <= abs(int(raw)) <= 100_000:
        raise ValueError("Invalid moneyline")
    return int(raw)


def _implied(price):
    return 100 / (100 + price) if price > 0 else price / (price - 100)


def _collect(provider, url, parse, schedule, now):
    body, observed = _read(url, now)
    checked = now or dt.datetime.now(UTC)
    prices = defaultdict(list)
    for home, away, kickoff, book, raw_home, raw_away in parse(body):
        try:
            start = timestamp(kickoff)
            game = schedule.get(_key(home, away, start))
            if not game or min(start, timestamp(game["kickoff"])) <= checked:
                continue
            ph, pa = _price(raw_home), _price(raw_away)
        except (TypeError, ValueError):
            continue
        if not 1 - 1e-10 <= _implied(ph) + _implied(pa) <= 1.15:
            continue
        prices[game["id"], book].append({
            "gameId": game["id"], "home": game["home"], "away": game["away"], "kickoff": iso(start),
            "book": book, "provider": provider, "homeMoneyline": ph, "awayMoneyline": pa,
            "observedAt": iso(observed),
        })
    return observed, {key: values[0] for key, values in prices.items() if len(values) == 1}


def fetch_game_books(games, now=None):
    """One quote per game and book. A complete outage is distinct from an empty board."""
    upcoming = defaultdict(dict)
    checked = now or dt.datetime.now(UTC)
    for game in games:
        week = game.get("week")
        if (game.get("status") != "scheduled" or game.get("kickoffTbd")
                or not isinstance(week, int) or not 1 <= week <= 18):
            continue
        try:
            kickoff = timestamp(game["kickoff"])
            key = _key(game["home"], game["away"], kickoff)
        except (KeyError, TypeError, ValueError):
            continue
        if kickoff > checked:
            day = key[2]
            season = day.year - (day.month < 3)
            schedule = upcoming[season, week]
            schedule[key] = None if key in schedule else game  # Ambiguous pairings cannot be priced.
    if not upcoming:
        return {"observedAt": iso(checked), "quotes": []}

    quotes, observations = {}, []

    def merge(provider, job):
        try:
            observed, rows = job.result()
        except Exception as error:
            print(f"Game odds unavailable from {provider} ({type(error).__name__})", flush=True)
            return
        observations.append(observed)
        for key, quote in rows.items():
            quotes.setdefault(key, quote)

    with ThreadPoolExecutor(max_workers=2) as pool:
        weeks = sorted(upcoming)
        jobs = [pool.submit(_collect, "VegasInsider", VEGASINSIDER_URL.format(season=s, week=w),
                            _vegas_insider, upcoming[s, w], now) for s, w in weeks]
        for job in jobs:
            merge("VegasInsider", job)
        missing = {key: game for week in weeks for key, game in upcoming[week].items()
                   if game and any((game["id"], book) not in quotes for book in BOOKS.values())}
        if missing:
            merge("SportsLine", pool.submit(_collect, "SportsLine", SPORTSLINE_URL, _sportsline, missing, now))
    if not observations:
        return None
    return {"observedAt": iso(max(observations)), "quotes": [quotes[key] for key in sorted(quotes)]}
