"""Read the NFL conference No. 1 seed sportsbook grid published by Oddschecker UK."""
from __future__ import annotations

import datetime as dt
from email.utils import parsedate_to_datetime
from fractions import Fraction
from html.parser import HTMLParser
import re
import urllib.request
from zoneinfo import ZoneInfo

UTC = dt.timezone.utc
URL = "https://www.oddschecker.com/american-football/nfl/{}/1st-seed"
# One parent, one vote. Prefer the widest field with this stable tie order.
FLUTTER = {"PP": "Paddy Power", "SK": "Sky Bet", "FB": "Betfair Sportsbook"}
MAX_BYTES = 3_000_000


class _SeedGrid(HTMLParser):
    def __init__(self, season, conference):
        super().__init__()
        self.season, self.conference = season, conference
        self.active = self.complete = False
        self.teams = set()
        self.books = {code: {} for code in FLUTTER}

    def handle_starttag(self, tag, attrs):
        if tag not in ("table", "tr"):
            return
        row = dict(attrs)
        if tag == "table":
            if self.active:
                raise ValueError("Unexpected nested odds table")
            if (row.get("data-component-tag") == "ODDS_GRID" and row.get("data-ename") == "NFL"
                    and row.get("data-mname") == "1st Seed" and row.get("data-sname") == self.conference):
                # Oddschecker dates the NFL outright event by championship year.
                event = dt.datetime.strptime(row.get("data-time", ""), "%Y-%m-%d %H:%M:%S")
                if self.complete or event.year != self.season + 1 or event.month not in (1, 2):
                    raise ValueError("Duplicate grid or incorrect NFL season")
                self.active = True
        elif self.active and ("data-bid" in row or "data-bname" in row):
            self._team(row)

    def handle_endtag(self, tag):
        if self.active and tag == "table":
            self.active, self.complete = False, True

    def _team(self, row):
        name = row.get("data-bname", "").strip()
        if not name or name in self.teams or not row.get("data-bid", "").isdigit() or row.get("data-hcap"):
            raise ValueError("Invalid or duplicated team in seed grid")
        self.teams.add(name)
        seen = set()
        # Suspended cells can retain their previous visible decimal value.
        # The row's state carries the active flag for each bookmaker.
        for price in row.get("data-initial-odds-state", "").split(","):
            bet, code, fractional, decimal, suspended = price.split("_")
            if code not in FLUTTER:
                continue
            if code in seen or bet != row["data-bid"] or suspended not in ("0", "1"):
                raise ValueError("Inconsistent seed price")
            seen.add(code)
            if suspended == "1":
                continue
            if not re.fullmatch(r"[0-9]{1,6}(?:/[1-9][0-9]{0,5})?", fractional):
                raise ValueError("Invalid fractional price")
            # Use the unrounded return, e.g. 8/13 gives 1.61538… rather than 1.62.
            odds = float(1 + Fraction(fractional))
            if not (odds > 1 and abs(float(decimal) - odds) <= .005001):
                raise ValueError("Inconsistent fractional and decimal prices")
            self.books[code][name] = odds

    def best_book(self):
        if not self.complete or not 2 <= len(self.teams) <= 16:
            raise ValueError("Missing or incomplete NFL seed grid")
        # Books can omit very long shots. Reject partial fields missing a
        # contender priced at 1% or more by a sibling, or implausible totals.
        contenders = {team for prices in self.books.values() for team, price in prices.items() if price <= 100}
        valid = [code for code, odds in self.books.items() if len(odds) >= 2 and contenders <= odds.keys()
                 and 1 <= sum(1 / value for value in odds.values()) <= 1.35]
        return max(valid, key=lambda code: len(self.books[code]), default=None)


def _observed_at(page, headers, now):
    """Time of the published page, not a claim about the book's last price change."""
    match = re.search(r'oc\.currentDateTime\s*=\s*"([0-9: -]+)"', page)
    if not match:
        raise ValueError("Missing sportsbook observation time")
    page_time = dt.datetime.strptime(match[1], "%Y-%m-%d %H:%M:%S").replace(tzinfo=ZoneInfo("Europe/London"))
    times = [page_time.astimezone(UTC)]
    if headers.get("Date"):
        origin = parsedate_to_datetime(headers["Date"])
        if origin.tzinfo is None:
            raise ValueError("Missing timezone on sportsbook response")
        times.append(origin.astimezone(UTC))
    age = int(headers.get("Age", "0"))
    if not 0 <= age <= 900 or max(times) > now + dt.timedelta(seconds=60):
        raise ValueError("Invalid sportsbook observation time")
    observed = min(min(times), now - dt.timedelta(seconds=age))
    if now - observed > dt.timedelta(minutes=15):
        raise ValueError("Stale sportsbook prices")
    return observed.isoformat(timespec="seconds").replace("+00:00", "Z")


def fetch_books(season: int, conference: str) -> list[dict]:
    """Return decimal odds before vig removal. An empty list means no usable book."""
    if type(season) is not int or not 2000 <= season <= 2100 or conference not in ("AFC", "NFC"):
        raise ValueError("Invalid NFL season or conference")
    url = URL.format(conference.lower())
    request = urllib.request.Request(url, headers={"User-Agent": "Playoff-Lab/1.0"})
    with urllib.request.urlopen(request, timeout=6) as response:
        if response.status != 200 or "text/html" not in response.headers.get("Content-Type", "").lower():
            raise ValueError("Unexpected sportsbook response")
        body = response.read(MAX_BYTES + 1)
        if len(body) > MAX_BYTES:
            raise ValueError("Oversized sportsbook listing")
        page = body.decode("utf-8")
        observed = _observed_at(page, response.headers, dt.datetime.now(UTC))
    grid = _SeedGrid(season, conference)
    grid.feed(page)
    grid.close()
    code = grid.best_book()
    if not code:
        return []
    return [{"provider": FLUTTER[code], "url": url, "observedAt": observed, "odds": grid.books[code]}]
