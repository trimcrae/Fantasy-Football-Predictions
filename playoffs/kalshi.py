#!/usr/bin/env python3
"""Public Kalshi NFL quotes for a static site; no account, token, or Origin header.

Prices are expected contract payouts. These full-game contracts pay half a
dollar for a tied game, so a price q represents P(win) + P(tie)/2. The export
records when the public API was read, not when a resting quote last changed.
Kalshi's updated_time is explicitly a non-trading metadata timestamp.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from email.utils import parsedate_to_datetime
from pathlib import Path
from zoneinfo import ZoneInfo

UTC = dt.timezone.utc
ET = ZoneInfo("America/New_York")
API_BASE = "https://external-api.kalshi.com/trade-api/v2"
MARKETS_URL = API_BASE + "/markets"
SOURCE_URL = MARKETS_URL + "?series_ticker=KXNFLGAME&status=open&limit=1000"
DEFAULT_OUTPUT = Path(__file__).resolve().parent / "data" / "kalshi.json"
MAX_BODY_BYTES = 8_000_000
MAX_PAGES = 10
DEFAULT_TIE_PROBABILITY = 0.003357113
MONTHS = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split()
ALIASES = {"LA": "LAR", "JAX": "JAC", "WSH": "WAS", "JAC": "JAC", "LAR": "LAR"}
TEAM_LABELS = dict(zip(
    "ARI ATL BAL BUF CAR CHI CIN CLE DAL DEN DET GB HOU IND JAC KC LAC LAR LV MIA MIN NE NO NYG NYJ PHI PIT SEA SF TB TEN WAS".split(),
    ["Arizona", "Atlanta", "Baltimore", "Buffalo", "Carolina", "Chicago", "Cincinnati", "Cleveland",
     "Dallas", "Denver", "Detroit", "Green Bay", "Houston", "Indianapolis", "Jacksonville", "Kansas City",
     "Los Angeles C", "Los Angeles R", "Las Vegas", "Miami", "Minnesota", "New England", "New Orleans",
     "New York G", "New York J", "Philadelphia", "Pittsburgh", "Seattle", "San Francisco", "Tampa Bay",
     "Tennessee", "Washington"],
))
NICKNAMES = dict(zip(TEAM_LABELS,
    "cardinals falcons ravens bills panthers bears bengals browns cowboys broncos lions packers texans colts jaguars chiefs chargers rams raiders dolphins vikings patriots saints giants jets eagles steelers seahawks 49ers buccaneers titans commanders".split()))
MARKET_FIELDS = (
    "ticker", "event_ticker", "title", "yes_sub_title", "market_type", "status", "result",
    "yes_bid_dollars", "yes_ask_dollars", "no_bid_dollars", "no_ask_dollars",
    "yes_bid_size_fp", "yes_ask_size_fp", "last_price_dollars", "volume_fp", "volume_24h_fp",
    "open_interest_fp", "rules_primary", "rules_secondary", "custom_strike",
    "created_time", "updated_time", "open_time", "close_time", "expected_expiration_time",
    "latest_expiration_time", "occurrence_datetime", "can_close_early", "notional_value_dollars",
    "settlement_value_dollars", "settlement_ts", "settlement_bounds_type", "strike_type",
    "floor_strike", "cap_strike",
)
REQUIRED_STRINGS = ("ticker", "event_ticker", "market_type", "status", "yes_sub_title",
    "yes_bid_dollars", "yes_ask_dollars", "no_bid_dollars", "no_ask_dollars",
    "rules_primary", "rules_secondary", "open_time", "close_time", "updated_time")

# Most series use the championship year (-27 is NFL 2026); KXNFL1SEED uses
# the regular-season year after its conference (AFC26/NFC26 is NFL 2026).
FUTURES_SERIES = ("KXSB", "KXNFLPLAYOFF", "KXNFLAFCCHAMP", "KXNFLNFCCHAMP",
    "KXNFLAFCEAST", "KXNFLAFCNORTH", "KXNFLAFCSOUTH", "KXNFLAFCWEST",
    "KXNFLNFCEAST", "KXNFLNFCNORTH", "KXNFLNFCSOUTH", "KXNFLNFCWEST",
    "KXNFLSEED", "KXNFLSEEDOU", "KXNFL1SEED")
TEAM_ALIGNMENT = {
    team: (conference, division)
    for conference, divisions in {
        "AFC": {"East": "BUF MIA NE NYJ", "North": "BAL CIN CLE PIT",
                "South": "HOU IND JAC TEN", "West": "DEN KC LAC LV"},
        "NFC": {"East": "DAL NYG PHI WAS", "North": "CHI DET GB MIN",
                "South": "ATL CAR NO TB", "West": "ARI LAR SEA SF"},
    }.items() for division, teams in divisions.items() for team in teams.split()
}
FUTURE_METRICS = {"playoff", "division", "bye", "conference", "champion"} | {
    f"{prefix}{seed}" for prefix in ("seed", "seedLe") for seed in range(1, 8)
}
FUTURE_PRICE_BASES = {"bid_ask_midpoint", "bid_ask_midpoint_wide", "one_sided_boundary_midpoint"}


class KalshiError(ValueError):
    """A safe-to-display public data or validation error."""

    def __init__(self, message: str, *, retry_after: float | None = None):
        super().__init__(message)
        self.retry_after = retry_after


def retry_after_seconds(value: str | None, *, now: dt.datetime | None = None) -> float | None:
    """Preserve an upstream retry delay for the caller; never sleep in a request."""
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        delay = float(value)
    except ValueError:
        try:
            retry_at = parsedate_to_datetime(value)
            if retry_at.tzinfo is None:
                retry_at = retry_at.replace(tzinfo=UTC)
            delay = max(0, (retry_at - (now or dt.datetime.now(UTC))).total_seconds())
        except (TypeError, ValueError, OverflowError):
            return None
    return delay if math.isfinite(delay) and delay >= 0 else None


def iso(value: dt.datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def timestamp(value: str) -> dt.datetime:
    if not isinstance(value, str):
        raise KalshiError("A quote timestamp is missing or invalid")
    try:
        parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as error:
        raise KalshiError("A quote timestamp is missing or invalid") from error
    if parsed.tzinfo is None:
        raise KalshiError("Quote timestamps must include a timezone")
    return parsed.astimezone(UTC)


def current_season(now: dt.datetime | None = None) -> int:
    local = (now or dt.datetime.now(UTC)).astimezone(ET)
    return local.year - (local.month < 3)


def _finite(value) -> float:
    if isinstance(value, bool) or value is None or isinstance(value, str) and not value.strip():
        raise KalshiError("A market price or quantity is missing or invalid")
    try:
        result = float(value)
    except (TypeError, ValueError) as error:
        raise KalshiError("A market price or quantity is missing or invalid") from error
    if not math.isfinite(result):
        raise KalshiError("A market price or quantity is not finite")
    return result


def event_date(event_ticker: str) -> dt.date:
    match = re.fullmatch(r"KXNFLGAME-(\d{2})([A-Z]{3})(\d{2})([A-Z]+)", event_ticker or "")
    if not match or match[2] not in MONTHS:
        raise KalshiError("Unrecognized NFL full-game event ticker")
    try:
        return dt.date(2000 + int(match[1]), MONTHS.index(match[2]) + 1, int(match[3]))
    except ValueError as error:
        raise KalshiError("Invalid date in NFL market ticker") from error


def _team(value: str) -> str:
    result = ALIASES.get(value, value)
    if result not in TEAM_LABELS:
        raise KalshiError("Unknown team in NFL market mapping")
    return result


def expected_event_ticker(game: dict) -> str:
    """Match exact original Eastern game date and away/home identities."""
    # A TBD hour does not invalidate a known calendar date. The market date,
    # both team identities, and full-game rules are still matched exactly.
    start = timestamp(game.get("kickoff")).astimezone(ET)
    home, away = _team(game.get("home")), _team(game.get("away"))
    return f"KXNFLGAME-{start.year % 100:02d}{MONTHS[start.month - 1]}{start.day:02d}{away}{home}"


def market_url(game: dict, event_ticker: str | None = None) -> str:
    home, away = _team(game.get("home")), _team(game.get("away"))
    event = event_ticker or expected_event_ticker(game)
    return f"https://kalshi.com/markets/kxnflgame/{NICKNAMES[away]}-vs-{NICKNAMES[home]}/{event.lower()}"


def _strict_json(body: bytes) -> dict:
    def reject_constant(_value):
        raise KalshiError("Kalshi returned a non-finite JSON number")
    try:
        parsed = json.loads(body, parse_constant=reject_constant)
    except (json.JSONDecodeError, UnicodeDecodeError) as error:
        raise KalshiError("Kalshi returned invalid JSON") from error
    if not isinstance(parsed, dict):
        raise KalshiError("Kalshi returned a non-object response")
    return parsed


def fetch_json(url: str, *, timeout: float = 15, allow_plain_text: bool = False) -> tuple[dict, dict]:
    """One anonymous public request. Metadata time never substitutes for quote time."""
    def rate_headers(headers):
        result = {}
        for field in ("Limit", "Remaining", "Reset", "Cost"):
            try:
                value = float(headers.get("X-RateLimit-" + field, ""))
                if math.isfinite(value) and value >= 0:
                    result[field.lower()] = value
            except (TypeError, ValueError):
                pass
        return result

    def http_error(status, headers):
        headers = headers or {}
        limits = rate_headers(headers)
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
        endpoint = query.get("series_ticker", [urllib.parse.urlsplit(url).path])[-1]
        detail = ", ".join(f"{key}={value:g}" for key, value in limits.items())
        message = f"Kalshi returned HTTP {status} for {endpoint}"
        if detail:
            message += f" ({detail})"
        retry = retry_after_seconds(headers.get("Retry-After"))
        # Kalshi normally supplies Reset rather than Retry-After. Both are
        # delays in seconds; the outer polling loop owns waiting and retrying.
        if status == 429 and "reset" in limits:
            retry = max(retry or 0, limits["reset"])
        error = KalshiError(message, retry_after=retry)
        error.status_code, error.rate_limit = status, limits
        return error

    request = urllib.request.Request(url, headers={
        "Accept": "application/json",
        "User-Agent": "Fantasy-Football-Predictions/1.0 (+https://github.com/trimcrae/Fantasy-Football-Predictions)",
    })
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            if response.status != 200:
                raise http_error(response.status, response.headers)
            content_type = response.headers.get("Content-Type", "").lower()
            # GitHub's trusted raw-file transport labels JSON files text/plain.
            # Direct Kalshi API requests retain the default JSON-only check.
            if "json" not in content_type and not (allow_plain_text and content_type.startswith("text/plain")):
                raise KalshiError("Kalshi returned a non-JSON content type")
            body = response.read(MAX_BODY_BYTES + 1)
            if len(body) > MAX_BODY_BYTES:
                raise KalshiError("Kalshi response exceeded the size limit")
            fetched_at = iso(dt.datetime.now(UTC))
            try:
                age = max(0, int(response.headers.get("Age", "0")))
            except ValueError:
                age = 0
            metadata = {"fetchedAt": fetched_at, "cacheAgeSeconds": age}
            if limits := rate_headers(response.headers):
                metadata["rateLimit"] = limits
            return _strict_json(body), metadata
    except urllib.error.HTTPError as error:
        raise http_error(error.code, error.headers) from None
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        raise KalshiError(f"Kalshi request failed ({type(error).__name__})") from None


def _trim_market(row: dict) -> dict:
    if not isinstance(row, dict) or any(not isinstance(row.get(key), str) for key in REQUIRED_STRINGS):
        raise KalshiError("Kalshi returned an incomplete market row")
    event_date(row["event_ticker"])
    if not row["ticker"].startswith(row["event_ticker"] + "-"):
        raise KalshiError("Market ticker does not belong to its event")
    if row["market_type"] not in {"binary", "scalar"}:
        raise KalshiError("Kalshi returned an unknown market type")
    if row["status"] not in {"initialized", "inactive", "active", "closed", "determined", "disputed", "amended", "finalized"}:
        raise KalshiError("Kalshi returned an unknown market status")
    for field in ("open_time", "close_time", "updated_time"):
        timestamp(row[field])
    return {key: row[key] for key in MARKET_FIELDS if key in row}


def _fetch_game_snapshot(season: int, *, fetcher=None, allow_empty: bool = False,
                         deadline_seconds: float = 90) -> dict:
    """Fetch every page before producing a season-specific, reviewable snapshot."""
    if not isinstance(season, int) or not 2000 <= season <= 2100:
        raise KalshiError("Season must be a four-digit NFL season year")
    fetcher = fetcher or fetch_json
    deadline = time.monotonic() + deadline_seconds
    rows, metadata, seen_tickers, seen_cursors = [], [], set(), set()
    cursor = ""
    for _page in range(MAX_PAGES):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise KalshiError("Kalshi pagination exceeded the refresh deadline")
        params = {"series_ticker": "KXNFLGAME", "status": "open", "limit": "1000"}
        if cursor:
            params["cursor"] = cursor
        page, meta = fetcher(MARKETS_URL + "?" + urllib.parse.urlencode(params), timeout=min(15, remaining))
        if not isinstance(page, dict) or not isinstance(page.get("markets"), list) or not isinstance(page.get("cursor"), str):
            raise KalshiError("Kalshi returned an invalid markets page")
        if not isinstance(meta, dict):
            raise KalshiError("Kalshi fetch metadata is invalid")
        fetched_at = timestamp(meta.get("fetchedAt"))
        cache_age = max(0, int(_finite(meta.get("cacheAgeSeconds", 0))))
        metadata.append({"fetchedAt": iso(fetched_at), "cacheAgeSeconds": cache_age})
        for raw in page["markets"]:
            row = _trim_market(raw)
            if row["ticker"] in seen_tickers:
                raise KalshiError("Kalshi pagination repeated a market; refusing a partial snapshot")
            seen_tickers.add(row["ticker"])
            date = event_date(row["event_ticker"])
            if date.year - (date.month < 3) == season:
                rows.append(row)
        cursor = page["cursor"]
        if not cursor:
            break
        if cursor in seen_cursors:
            raise KalshiError("Kalshi pagination repeated a cursor")
        seen_cursors.add(cursor)
    else:
        raise KalshiError("Kalshi pagination exceeded the page limit")
    if not rows and not allow_empty:
        raise KalshiError("No NFL markets returned for this season; use --allow-empty only to intentionally clear the feed")
    times = [timestamp(item["fetchedAt"]) for item in metadata]
    warnings = ["No open NFL game markets were returned for this season."] if not rows else []
    return {"schemaVersion": 1, "season": season, "capturedAt": iso(min(times)),
        "markets": sorted(rows, key=lambda item: item["ticker"]),
        "source": {"name": "Kalshi", "url": SOURCE_URL, "fetchedAt": iso(max(times)),
                   "cacheAgeSeconds": max(int(item.get("cacheAgeSeconds", 0)) for item in metadata),
                   "quoteTimestampAvailable": False,
                   "detail": "capturedAt is the API retrieval time; updated_time is non-trading metadata, not quote age. Individual quote-change times are not supplied."},
        "warnings": warnings}


def _future_identity(ticker: str, event: str, season: int) -> tuple[str, str, str]:
    """Return (Kalshi team, metric, series) only for the exact season/event."""
    if not isinstance(ticker, str) or not isinstance(event, str):
        raise KalshiError("A futures market ticker is missing")
    series = ticker.split("-", 1)[0]
    if series not in FUTURES_SERIES:
        raise KalshiError("Unsupported NFL futures series")
    year = f"{(season + 1) % 100:02d}"
    if series == "KXNFL1SEED":
        match = re.fullmatch(rf"KXNFL1SEED-(AFC|NFC){season % 100:02d}-([A-Z]+)", ticker)
        if not match or event != ticker.rsplit("-", 1)[0]:
            raise KalshiError("First-seed market does not match this NFL season")
        team, metric = _team(match[2]), "bye"
        if TEAM_ALIGNMENT[team][0] != match[1]:
            raise KalshiError("First-seed market has the wrong conference for this team")
    elif series == "KXNFLSEED":
        match = re.fullmatch(rf"KXNFLSEED-{year}(AFC|NFC)([1-7])-([A-Z]+)", ticker)
        if not match or event != ticker.rsplit("-", 1)[0]:
            raise KalshiError("Exact-seed market does not match this NFL season")
        team, metric = _team(match[3]), "seed" + match[2]
        if TEAM_ALIGNMENT[team][0] != match[1]:
            raise KalshiError("Exact-seed market has the wrong conference for this team")
    elif series == "KXNFLSEEDOU":
        match = re.fullmatch(rf"KXNFLSEEDOU-{year}-([A-Z]+)([1-7])", ticker)
        if not match or event != f"{series}-{year}":
            raise KalshiError("Seed-threshold market does not match this NFL season")
        team, metric = _team(match[1]), "seedLe" + match[2]
    else:
        match = re.fullmatch(rf"{series}-{year}-([A-Z]+)", ticker)
        if not match or event != f"{series}-{year}":
            raise KalshiError("Futures market does not match this NFL season")
        team = _team(match[1])
        if series == "KXSB":
            metric = "champion"
        elif series == "KXNFLPLAYOFF":
            metric = "playoff"
        elif series.endswith("CHAMP"):
            metric = "conference"
            if TEAM_ALIGNMENT[team][0] != series[5:8]:
                raise KalshiError("Championship market has the wrong conference for this team")
        else:
            metric = "division"
            conference, division = TEAM_ALIGNMENT[team]
            if series != "KXNFL" + conference + division.upper():
                raise KalshiError("Division market has the wrong division for this team")
    return team, metric, series


def future_market_url(ticker: str, event: str, series: str) -> str:
    """Public market routes; exact seed/division pages use the series as slug."""
    slug = {"KXSB": "super-bowl", "KXNFLPLAYOFF": "pro-football-playoff-qualifiers",
        "KXNFLAFCCHAMP": "american-football-conference-champion",
        "KXNFLNFCCHAMP": "national-football-conference-champion"}.get(series, series.lower())
    if series == "KXNFL1SEED":
        slug = f"pro-football-{event.split('-')[1][:3].lower()}-1-seed"
    return f"https://kalshi.com/markets/{series.lower()}/{slug}/{event.lower()}?op_market_ticker={ticker}"


def quote_for_future(row: dict, season: int, *, quote_as_of: str,
                     now: dt.datetime | None = None) -> dict:
    """Normalize a binary NFL future, preserving its quoted range and identity.

    No cross-team normalization is performed here. Futures pay $1 for Yes, unlike
    the half-dollar tie settlement of individual NFL games. The quoted midpoint
    is an observation of the current book; last_price has no reliable trade time
    in this response and is retained for reference only.
    """
    if not isinstance(row, dict):
        raise KalshiError("A futures market must be an object")
    team, metric, series = _future_identity(row.get("ticker"), row.get("event_ticker"), season)
    now = (now or dt.datetime.now(UTC)).astimezone(UTC)
    if row.get("market_type") != "binary" or row.get("status") != "active" or row.get("result", ""):
        raise KalshiError("Futures contract is not an active undecided binary market")
    if _finite(row.get("notional_value_dollars", 1)) != 1 or row.get("settlement_bounds_type", "default") != "default":
        raise KalshiError("Unsupported futures payout or settlement bounds")
    if not timestamp(row.get("open_time")) <= now < timestamp(row.get("close_time")):
        raise KalshiError("Futures contract is outside its trading window")
    label = TEAM_LABELS[team]
    conference, division = TEAM_ALIGNMENT[team]
    season_label = f"{season}-{(season + 1) % 100:02d}"
    if series == "KXNFL1SEED":
        expected_label = label
        full_conference = "American" if conference == "AFC" else "National"
        expected_rule = f"If {label} is the #1 seed in the {full_conference} Football Conference at the conclusion of the {season}-{season + 1} Pro Football regular season, then the market resolves to Yes."
    elif metric.startswith("seedLe"):
        seed = int(metric[6:])
        expected_label = f"{label}: #{seed} seed or better"
        expected_rule = f"If the {label} Pro Football team is the #{seed} seed or better at the conclusion of the {season_label} Pro Football regular season, then the market resolves to Yes."
        if row.get("strike_type") != "less" or _finite(row.get("cap_strike")) != seed + .5:
            raise KalshiError("Futures seed threshold does not match its strike")
    elif metric.startswith("seed"):
        seed = int(metric[4:])
        # The NFC seed series uses city-only LA/NY labels; its conference and
        # ticker disambiguate them. AFC contracts retain the C/J team suffix.
        label = {"LAR": "Los Angeles", "NYG": "New York"}.get(team, label)
        expected_label = label
        full_conference = "American" if conference == "AFC" else "National"
        expected_rule = f"If {label} is the #{seed} seed in the {full_conference} Football Conference in the {season_label} Pro Football playoffs, then the market resolves to Yes."
    elif metric == "champion":
        expected_label = label
        expected_rule = f"If {label} wins the {season + 1} Pro Football Championship, then the market resolves to Yes."
    elif metric == "playoff":
        expected_label = label
        expected_rule = f"If {label} is one of the Pro Football playoff qualifiers, then the market resolves to Yes."
        if season_label not in row.get("title", ""):
            raise KalshiError("Playoff qualification title does not identify this season")
    elif metric == "conference":
        expected_label = label
        expected_rule = f"If {label} wins the Pro Football {conference} Championship, then the market resolves to Yes."
    else:
        expected_label = label
        expected_rule = f"If {label} wins the Pro Football {conference} {division} Division, then the market resolves to Yes."
    expected_rules = (expected_rule,)
    if series == "KXNFL1SEED":
        # The published NFC contracts include this extra space before the comma.
        expected_rules += (expected_rule.replace("regular season,", "regular season ,"),)
    if row.get("yes_sub_title") != expected_label or row.get("rules_primary") not in expected_rules:
        raise KalshiError("Futures team, objective, or settlement rules do not match the ticker")
    bid, ask = _finite(row.get("yes_bid_dollars")), _finite(row.get("yes_ask_dollars"))
    if not 0 <= bid <= ask <= 1:
        raise KalshiError("Futures book is crossed or outside the one-dollar payout range")
    boundary = False
    for field, price, edge in (("yes_bid_size_fp", bid, 0), ("yes_ask_size_fp", ask, 1)):
        if field not in row:
            continue
        size = _finite(row[field])
        if size < 0 or size == 0 and price != edge:
            raise KalshiError("Futures book contains a missing non-boundary quote")
        boundary |= size == 0
    if bid == 0 and ask == 1:
        raise KalshiError("An empty futures book supplies no probability information")
    spread = ask - bid
    price_basis = ("one_sided_boundary_midpoint" if boundary else
                   "bid_ask_midpoint_wide" if spread > .0200000001 else "bid_ask_midpoint")
    last_price = row.get("last_price_dollars")
    if last_price is not None:
        last_price = _finite(last_price)
        if not 0 <= last_price <= 1:
            raise KalshiError("Futures last trade price is outside its payout range")
    return {"teamId": {"JAC": "JAX", "LAR": "LA"}.get(team, team), "metric": metric,
        "probability": (bid + ask) / 2, "quoteAsOf": iso(timestamp(quote_as_of)),
        "marketUrl": future_market_url(row["ticker"], row["event_ticker"], series),
        "ticker": row["ticker"], "eventTicker": row["event_ticker"], "seriesTicker": series,
        "yesBid": bid, "yesAsk": ask, "lastPrice": last_price, "priceBasis": price_basis,
        "spread": spread, "status": "active", "conference": conference, "division": division,
        "quoteTimestampAvailable": False}


def _fetch_futures_series(series: str, season: int, fetcher, deadline: float) -> tuple[list, list, list]:
    quotes, sources, warnings, tickers, cursors = [], [], [], set(), set()
    cursor = ""
    for _page in range(MAX_PAGES):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise KalshiError("Kalshi futures exceeded the refresh deadline")
        params = {"series_ticker": series, "status": "open", "limit": "1000"}
        if cursor:
            params["cursor"] = cursor
        url = MARKETS_URL + "?" + urllib.parse.urlencode(params)
        page, metadata = fetcher(url, timeout=min(15, remaining))
        if not isinstance(page, dict) or not isinstance(page.get("markets"), list) or not isinstance(page.get("cursor"), str):
            raise KalshiError(f"Kalshi returned an invalid futures page for {series}")
        if not isinstance(metadata, dict):
            raise KalshiError("Kalshi futures fetch metadata is invalid")
        fetched_at = timestamp(metadata.get("fetchedAt"))
        age = max(0, int(_finite(metadata.get("cacheAgeSeconds", 0))))
        observed_at = fetched_at - dt.timedelta(seconds=age)
        sources.append({"seriesTicker": series, "url": url, "fetchedAt": iso(fetched_at),
                        "cacheAgeSeconds": age})
        for row in page["markets"]:
            if not isinstance(row, dict) or not isinstance(row.get("ticker"), str) or not isinstance(row.get("event_ticker"), str):
                raise KalshiError("Kalshi returned an incomplete futures market")
            if row["ticker"] in tickers:
                raise KalshiError("Kalshi futures pagination repeated a market")
            tickers.add(row["ticker"])
            year = re.match(rf"^{re.escape(series)}-" + (r"(?:AFC|NFC)(\d{2})$"
                            if series == "KXNFL1SEED" else r"(\d{2})"), row["event_ticker"])
            expected_year = season % 100 if series == "KXNFL1SEED" else (season + 1) % 100
            if not year or int(year[1]) != expected_year:
                continue
            try:
                quotes.append(quote_for_future(row, season, quote_as_of=iso(observed_at), now=fetched_at))
            except KalshiError as error:
                warnings.append(f"{row['ticker']}: {error}")
        cursor = page["cursor"]
        if not cursor:
            break
        if cursor in cursors:
            raise KalshiError("Kalshi futures pagination repeated a cursor")
        cursors.add(cursor)
    else:
        raise KalshiError("Kalshi futures pagination exceeded the page limit")
    return quotes, sources, warnings


def fetch_futures_snapshot(season: int, *, fetcher=None, deadline_seconds: float = 75,
                           allow_partial: bool = False, series=None) -> dict:
    """Fetch series sequentially; partial publication records explicit coverage."""
    if not isinstance(season, int) or isinstance(season, bool) or not 2000 <= season <= 2100:
        raise KalshiError("Season must be a four-digit NFL season year")
    requested = list(FUTURES_SERIES if series is None else series)
    if not requested or len(set(requested)) != len(requested) or any(item not in FUTURES_SERIES for item in requested):
        raise KalshiError("Unsupported futures series selection")
    # The directly quoted No. 1 seed market should not wait for every other
    # book. Production requests are paced, including pagination, without bursts.
    requested.sort(key=lambda item: item != "KXNFL1SEED")
    interval = .3 if fetcher is None else 0
    transport = fetcher or fetch_json
    deadline = time.monotonic() + deadline_seconds
    last_request = None

    def paced_fetch(url, *, timeout):
        nonlocal last_request
        now = time.monotonic()
        delay = max(0, (last_request + interval - now) if last_request is not None else 0)
        if now + delay >= deadline:
            raise KalshiError("Kalshi futures exceeded the refresh deadline")
        if delay:
            time.sleep(delay)
        last_request = time.monotonic()
        return transport(url, timeout=min(timeout, max(.001, deadline - last_request)))

    results, completed, failed, errors = [], [], [], []
    for index, name in enumerate(requested):
        try:
            result = _fetch_futures_series(name, season, paced_fetch, deadline)
            results.append(result)
            if not result[2]:
                completed.append(name)
            else:
                # A rejected contract is not evidence that its old book closed.
                failed.append(name)
        except KalshiError as error:
            if not allow_partial:
                raise
            failed.append(name)
            errors.append({"component": name, "message": str(error),
                "statusCode": getattr(error, "status_code", None),
                "retryAfterSeconds": error.retry_after,
                "rateLimit": getattr(error, "rate_limit", {})})
            if getattr(error, "status_code", None) == 429:
                # Respect upstream throttling: do not issue the rest of a batch.
                failed.extend(requested[index + 1:])
                break
    quotes = [quote for rows, _, _ in results for quote in rows]
    sources = [source for _, rows, _ in results for source in rows]
    warnings = [warning for _, _, rows in results for warning in rows]
    identities = [(quote["teamId"], quote["metric"]) for quote in quotes]
    if len(identities) != len(set(identities)):
        raise KalshiError("Duplicate team/objective futures markets make the feed ambiguous")
    if not quotes:
        warnings.append("No usable open NFL futures were returned for this season.")
    times = [timestamp(source["fetchedAt"]) for source in sources]
    # A failed attempt has no new observation clock. The publisher carries the
    # previous component instead of manufacturing one from this wall clock.
    snapshot = {"schemaVersion": 1, "season": season, "capturedAt": iso(min(times)) if times else None,
        "quotes": sorted(quotes, key=lambda quote: (quote["teamId"], quote["metric"])),
        "source": {"name": "Kalshi", "url": MARKETS_URL, "fetchedAt": iso(max(times)) if times else None,
            "quoteTimestampAvailable": False,
            "detail": "Current bid/ask midpoints, with a price-basis label for wide or one-sided boundary books. Quote observation times include HTTP cache age. Last trade prices are reference only; their age is unavailable."},
        "sources": sources, "warnings": warnings}
    if allow_partial:
        snapshot.update(completedSeries=completed, failedSeries=failed, refreshErrors=errors)
    return snapshot


def validate_futures(payload: dict, season: int, *, now: dt.datetime | None = None,
                     max_age_seconds: float = 900) -> dict:
    """Validate a normalized futures collection before build/browser integration.

    Invalid/stale individual contracts are omitted with a visible warning;
    malformed collection identity raises KalshiError. No market is normalized to
    make a league total add to 100%, and no missing #1-seed price is invented.
    """
    if not isinstance(payload, dict) or payload.get("schemaVersion") != 1 or payload.get("season") != season or not isinstance(payload.get("quotes"), list):
        raise KalshiError("Futures collection has an invalid schema or season")
    captured = timestamp(payload.get("capturedAt"))
    now = (now or dt.datetime.now(UTC)).astimezone(UTC)
    source = payload.get("source", {})
    if not isinstance(source, dict):
        raise KalshiError("Futures source metadata is invalid")
    fetched = timestamp(source.get("fetchedAt", payload["capturedAt"]))
    if captured > fetched or fetched > now + dt.timedelta(seconds=60):
        raise KalshiError("Futures capture time is inconsistent or in the future")
    warnings = [warning for warning in payload.get("warnings", []) if isinstance(warning, str)]
    quotes, seen = [], set()
    for row in payload["quotes"]:
        try:
            if not isinstance(row, dict):
                raise KalshiError("A normalized futures quote is not an object")
            team, metric, series = _future_identity(row.get("ticker"), row.get("eventTicker"), season)
            expected_team = {"JAC": "JAX", "LAR": "LA"}.get(team, team)
            if row.get("teamId") != expected_team or row.get("metric") != metric or row.get("seriesTicker") != series:
                raise KalshiError("Normalized futures identity does not match its contract")
            if row.get("status") != "active" or row.get("priceBasis") not in FUTURE_PRICE_BASES:
                raise KalshiError("Normalized futures quote has an unsupported status or price basis")
            bid, ask, probability, spread = (_finite(row.get(field)) for field in ("yesBid", "yesAsk", "probability", "spread"))
            if not 0 <= bid <= probability <= ask <= 1 or abs(probability - (bid + ask) / 2) > 1e-9 or abs(spread - (ask - bid)) > 1e-9 or (bid == 0 and ask == 1):
                raise KalshiError("Normalized futures midpoint or range is inconsistent")
            observed = timestamp(row.get("quoteAsOf"))
            if observed > fetched or observed > now + dt.timedelta(seconds=60) or (now - observed).total_seconds() > max_age_seconds:
                raise KalshiError("Futures quote observation is stale or in the future")
            identity = (expected_team, metric)
            if identity in seen:
                raise KalshiError("Duplicate normalized futures team/objective")
            seen.add(identity)
            clean = dict(row, quoteAsOf=iso(observed), probability=probability, yesBid=bid, yesAsk=ask, spread=spread,
                         marketUrl=future_market_url(row["ticker"], row["eventTicker"], series))
            quotes.append(clean)
        except KalshiError as error:
            name = row.get("ticker", "Unknown contract") if isinstance(row, dict) else "Unknown contract"
            warnings.append(f"{name}: {error}")
    return dict(payload, quotes=quotes, warnings=warnings)


def merge_futures_snapshots(previous: dict | None, incoming: dict, *,
                           now: dt.datetime | None = None, max_age_seconds: float = 900) -> dict | None:
    """Merge explicit series coverage without advancing carried quote clocks.

    Callers validate normalized quote identities/prices before this merge. Legacy
    complete collections retain their strict replacement semantics. Coverage of
    a partial collection is authoritative only with fresh, nonregressing source
    observations for that complete series, including an empty series.
    """
    if "completedSeries" not in incoming:
        return incoming
    completed = incoming["completedSeries"]
    if (not isinstance(completed, list) or any(not isinstance(item, str) or item not in FUTURES_SERIES for item in completed)
            or len(set(completed)) != len(completed)):
        raise KalshiError("Invalid completed futures series coverage")
    failed = incoming.get("failedSeries", [])
    if (not isinstance(failed, list) or any(not isinstance(item, str) or item not in FUTURES_SERIES for item in failed)
            or len(set(failed)) != len(failed) or set(failed) & set(completed)):
        raise KalshiError("Invalid failed futures series coverage")
    if previous and previous.get("season") != incoming.get("season"):
        previous = None
    now = (now or dt.datetime.now(UTC)).astimezone(UTC)

    def rows_by_ticker(collection):
        rows = collection.get("quotes", []) if collection else []
        if not isinstance(rows, list):
            raise KalshiError("Invalid futures quote collection")
        result = {}
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("ticker"), str) or row.get("seriesTicker") not in FUTURES_SERIES:
                raise KalshiError("Invalid futures quote identity during merge")
            if row["ticker"] in result:
                raise KalshiError("Repeated futures quote during merge")
            timestamp(row.get("quoteAsOf"))
            result[row["ticker"]] = dict(row)
        return result

    def series_sources(collection):
        values = collection.get("sources", []) if collection else []
        if not isinstance(values, list):
            raise KalshiError("Invalid futures series sources")
        result = {}
        for source in values:
            if not isinstance(source, dict) or source.get("seriesTicker") not in FUTURES_SERIES:
                raise KalshiError("Invalid futures series source")
            age = _finite(source.get("cacheAgeSeconds", 0))
            if not 0 <= age < 86400:
                raise KalshiError("Invalid futures source cache age")
            observed = timestamp(source.get("fetchedAt")) - dt.timedelta(seconds=age)
            result.setdefault(source["seriesTicker"], []).append((source, observed))
        return result

    old, new = rows_by_ticker(previous), rows_by_ticker(incoming)
    old_sources, new_sources = series_sources(previous), series_sources(incoming)

    def coverage_times(collection, sources):
        declared = collection.get("seriesAsOf", {}) if collection else {}
        if not isinstance(declared, dict) or any(name not in FUTURES_SERIES for name in declared):
            raise KalshiError("Invalid futures series coverage timestamps")
        result = {}
        for name, value in declared.items():
            observed = timestamp(value)
            source_times = [clock for _, clock in sources.get(name, [])]
            if observed > now + dt.timedelta(seconds=60):
                raise KalshiError("Futures series coverage is in the future")
            if source_times and observed <= min(source_times):
                result[name] = observed
        # Older complete publications did not store a persistent watermark.
        names = collection.get("completedSeries", list(sources)) if collection else []
        for name in names:
            source_times = [clock for _, clock in sources.get(name, [])]
            if source_times:
                observed = min(source_times)
                result[name] = max(observed, result.get(name, observed))
        return result

    prior_coverage = coverage_times(previous, old_sources)
    declared_coverage = coverage_times(incoming, new_sources)
    safe_completed, removal_coverage = [], set()
    coverage = dict(prior_coverage)
    for name, observed in declared_coverage.items():
        prior_times = [observed for _, observed in old_sources.get(name, [])]
        prior_times += [timestamp(row["quoteAsOf"]) for row in old.values() if row["seriesTicker"] == name]
        if name in prior_coverage:
            prior_times.append(prior_coverage[name])
        age = (now - observed).total_seconds()
        historical = name in incoming.get("seriesAsOf", {})
        if (-60 <= age and (age <= max_age_seconds or historical)
                and (not prior_times or observed >= max(prior_times))):
            if name in completed and age <= max_age_seconds:
                safe_completed.append(name)
            removal_coverage.add(name)
            coverage[name] = observed
    merged = {ticker: row for ticker, row in old.items()
              if row["seriesTicker"] not in removal_coverage or ticker in new}
    for ticker, row in new.items():
        observed = timestamp(row["quoteAsOf"])
        watermark = coverage.get(row["seriesTicker"])
        prior_watermark = prior_coverage.get(row["seriesTicker"])
        if ((watermark and observed < watermark) or
                (prior_watermark and ticker not in old and observed == prior_watermark)):
            continue  # A cached book cannot resurrect a contract already removed.
        if ticker not in merged or observed >= timestamp(merged[ticker]["quoteAsOf"]):
            merged[ticker] = row
    for row in merged.values():
        age = max(0, (now - timestamp(row["quoteAsOf"])).total_seconds())
        if age > max_age_seconds:
            row.update(stale=True, staleAgeSeconds=round(age))
    sources = dict(old_sources)
    for name, entries in new_sources.items():
        if name not in sources or min(observed for _, observed in entries) >= max(observed for _, observed in sources[name]):
            sources[name] = entries
    # An all-failed attempt cannot invent the time of a successful observation.
    base = previous
    if incoming.get("capturedAt") and incoming.get("source", {}).get("fetchedAt"):
        if (not previous or timestamp(incoming["source"]["fetchedAt"]) >=
                timestamp(previous.get("source", {}).get("fetchedAt", previous["capturedAt"]))):
            base = incoming
    if base is None:
        return None
    base = dict(base, source=dict(base.get("source", {})))
    # Overlapping page requests can move the min capture backwards even when
    # their max retrieval is newer. Neither aggregate clock may roll back.
    if previous and incoming.get("capturedAt") and incoming.get("source", {}).get("fetchedAt"):
        base["capturedAt"] = iso(max(timestamp(previous["capturedAt"]), timestamp(incoming["capturedAt"])))
        base["source"]["fetchedAt"] = iso(max(
            timestamp(previous.get("source", {}).get("fetchedAt", previous["capturedAt"])),
            timestamp(incoming["source"]["fetchedAt"])))
    return dict(base, quotes=sorted(merged.values(), key=lambda row: (row["teamId"], row["metric"])),
        completedSeries=safe_completed,
        seriesAsOf={name: iso(observed) for name, observed in coverage.items()},
        failedSeries=list(incoming.get("failedSeries", [])),
        refreshErrors=list(incoming.get("refreshErrors", [])),
        sources=[source for name in sorted(sources) for source, _ in sources[name]],
        warnings=list(incoming.get("warnings", [])))


def fetch_snapshot(season: int, *, fetcher=None, allow_empty: bool = False,
                   deadline_seconds: float = 90, include_futures: bool = True,
                   allow_partial: bool = False, futures_series=None) -> dict:
    """Strict exports by default; the publisher can request independent parts."""
    start = time.monotonic()
    errors = []
    try:
        snapshot = _fetch_game_snapshot(season, fetcher=fetcher, allow_empty=allow_empty,
                                       deadline_seconds=deadline_seconds)
    except KalshiError as error:
        if not allow_partial:
            raise
        snapshot = {"schemaVersion": 1, "season": season}
        errors.append({"component": "KXNFLGAME", "message": str(error),
            "statusCode": getattr(error, "status_code", None), "retryAfterSeconds": error.retry_after,
            "rateLimit": getattr(error, "rate_limit", {})})
        if getattr(error, "status_code", None) == 429:
            # A shared upstream rate limit applies to the whole batch.
            raise
    if include_futures:
        snapshot["futures"] = fetch_futures_snapshot(season, fetcher=fetcher,
            deadline_seconds=max(0, deadline_seconds - (time.monotonic() - start)),
            allow_partial=allow_partial, series=futures_series)
        errors.extend(snapshot["futures"].get("refreshErrors", []))
    if allow_partial:
        snapshot.update(partial=True, gamesComplete=isinstance(snapshot.get("markets"), list), refreshErrors=errors)
        if not snapshot["gamesComplete"] and not snapshot.get("futures", {}).get("sources"):
            error = KalshiError("No game or futures observation could be refreshed",
                retry_after=max((row.get("retryAfterSeconds") or 0 for row in errors), default=0))
            if any(row.get("statusCode") == 429 for row in errors):
                error.status_code = 429
            raise error
    return snapshot


def _validate_identity(row: dict, game: dict, event: str) -> str:
    home, away = _team(game.get("home")), _team(game.get("away"))
    if row.get("event_ticker") != event or not isinstance(row.get("ticker"), str):
        raise KalshiError("The market event does not match this game")
    suffix = row["ticker"].removeprefix(event + "-")
    if row["ticker"] != event + "-" + suffix or suffix not in {home, away}:
        raise KalshiError("An unsupported extra strike or team is present in this game market")
    if row.get("market_type") != "binary":
        raise KalshiError("Only binary full-game winner contracts are supported")
    if "notional_value_dollars" in row and _finite(row["notional_value_dollars"]) != 1:
        raise KalshiError("Only one-dollar game contracts are supported")
    if row.get("settlement_bounds_type", "default") != "default":
        raise KalshiError("A game contract has unsupported settlement bounds")
    if not isinstance(row.get("yes_sub_title"), str):
        raise KalshiError("The market team label is invalid")
    label = row["yes_sub_title"].strip().casefold()
    if label not in {TEAM_LABELS[suffix].casefold(), suffix.casefold(),
                     f"{TEAM_LABELS[suffix]} {NICKNAMES[suffix]}".casefold()}:
        raise KalshiError("The market team label conflicts with its ticker")
    day = event_date(event)
    expected = (f"if {TEAM_LABELS[suffix]} wins the {TEAM_LABELS[away]} vs {TEAM_LABELS[home]} "
                f"pro football game originally scheduled for {MONTHS[day.month - 1].title()} {day.day}, {day.year}").casefold()
    primary = " ".join(str(row.get("rules_primary", "")).casefold().split())
    secondary = " ".join(str(row.get("rules_secondary", "")).casefold().split())
    if expected not in primary:
        raise KalshiError("The market rules do not identify the matching full NFL game")
    if not re.search(r"tie.*resolve to \$0\.50 for each team", secondary):
        raise KalshiError("The expected half-dollar tie payout is not confirmed by the market rules")
    if re.search(r"(?:first|second) half|\bquarter\b|regulation only", primary):
        raise KalshiError("Partial-game markets cannot supply full-game win odds")
    return suffix


def _game_book(row: dict, now: dt.datetime) -> dict:
    if row.get("status") != "active" or row.get("result", ""):
        raise KalshiError("The market is not active and undecided")
    if timestamp(row.get("open_time")) > now or timestamp(row.get("close_time")) <= now:
        raise KalshiError("The market is outside its trading window")
    bid, ask = _finite(row.get("yes_bid_dollars")), _finite(row.get("yes_ask_dollars"))
    if not 0 <= bid <= ask <= 1:
        raise KalshiError("The market quote is invalid or crossed")
    for field in ("yes_bid_size_fp", "yes_ask_size_fp"):
        if field in row and _finite(row[field]) <= 0:
            raise KalshiError("The market has an empty bid or ask")
    if bid == 0 and ask == 1 and not all(field in row for field in ("yes_bid_size_fp", "yes_ask_size_fp")):
        raise KalshiError("An empty default quote does not identify a market probability")
    return {"bid": bid, "ask": ask, "midpoint": (bid + ask) / 2, "spread": ask - bid, "ticker": row["ticker"]}


def quote_for_game(markets: list[dict], game: dict, *, captured_at: str,
                   now: dt.datetime | None = None, default_tie_probability: float = DEFAULT_TIE_PROBABILITY) -> dict:
    """Validate one exact game; convert available team midpoint payouts to wins."""
    now = now or dt.datetime.now(UTC)
    event = expected_event_ticker(game)
    home, away = _team(game.get("home")), _team(game.get("away"))
    if not isinstance(markets, list) or not 1 <= len(markets) <= 2 or any(not isinstance(row, dict) for row in markets):
        raise KalshiError("A game must have one or two supported team contracts")
    valid, seen = {}, set()
    for row in markets:
        side = _validate_identity(row, game, event)
        if side in seen:
            raise KalshiError("Duplicate team contracts make this game ambiguous")
        seen.add(side)
        try:
            valid[side] = _game_book(row, now)
        except KalshiError:
            continue  # The other team's valid contract may supply its complement.
    if not valid:
        raise KalshiError("No valid two-sided quote is available for this game")
    if home in valid and away in valid:
        total = valid[home]["midpoint"] + valid[away]["midpoint"]
        if total <= 0:
            raise KalshiError("The paired market midpoints have no probability mass")
        q_home = valid[home]["midpoint"] / total
        method = "normalized paired team bid/ask midpoints"
    elif home in valid:
        q_home = valid[home]["midpoint"]
        method = "home-team bid/ask midpoint and its complement"
    else:
        q_home = 1 - valid[away]["midpoint"]
        method = "away-team bid/ask midpoint and its complement"
    assumed_tie = _finite(game.get("tieProbability", default_tie_probability))
    if not 0 <= assumed_tie <= 1:
        raise KalshiError("The modeled tie probability is invalid")
    tie = min(assumed_tie, 2 * q_home, 2 * (1 - q_home))
    conditional_home = (q_home - tie / 2) / (1 - tie) if tie < 1 else 0.5
    quoted_spread = max(value["spread"] for value in valid.values())
    return {"homeWinProbability": max(0.0, min(1.0, conditional_home)), "tieProbability": tie,
        "marketHomeProbability": q_home, "quoteAsOf": iso(timestamp(captured_at)),
        "marketUrl": market_url(game, event), "eventTicker": event,
        "marketTickers": sorted(value["ticker"] for value in valid.values()), "bidAskSpread": quoted_spread,
        "homeBook": valid.get(home), "awayBook": valid.get(away),
        "spread": quoted_spread, "singleContract": len(valid) == 1,
        "probabilityDetail": (f"Kalshi {method}; quotes checked {captured_at}. "
            f"Largest bid/ask spread {quoted_spread * 100:.3g} cents. A tied game pays $0.50 per team; "
            "the modeled tie chance is separated from expected contract payout. "
            "Quote-change timestamps are not supplied; metadata updated_time is not quote age.")}


def quotes_for_games(payload: dict, games: list[dict], *, now: dt.datetime | None = None,
                     max_age_seconds: float = 900, live_max_age_seconds: float = 120,
                     default_tie_probability: float = DEFAULT_TIE_PROBABILITY,
                     warnings: list[str] | None = None) -> dict[str, dict]:
    """Return usable quotes keyed by game id; unknown/stale/invalid games fall back."""
    now = now or dt.datetime.now(UTC)
    if (not isinstance(payload, dict) or payload.get("schemaVersion") != 1
            or not isinstance(payload.get("season"), int) or not isinstance(payload.get("markets"), list)):
        raise KalshiError("Invalid Kalshi snapshot schema")
    source = payload.get("source", {})
    if not isinstance(source, dict):
        raise KalshiError("Invalid Kalshi source metadata")
    captured = timestamp(payload.get("capturedAt"))
    fetched = timestamp(source.get("fetchedAt", payload["capturedAt"]))
    cache_age = max(0.0, _finite(source.get("cacheAgeSeconds", 0)))
    observed = min(captured, fetched) - dt.timedelta(seconds=cache_age)
    age = (now - observed).total_seconds()
    if age < -30:
        raise KalshiError("Kalshi snapshot timestamp is in the future")
    grouped = {}
    for row in payload["markets"]:
        if not isinstance(row, dict) or not isinstance(row.get("event_ticker"), str):
            raise KalshiError("Invalid row in Kalshi snapshot")
        grouped.setdefault(row["event_ticker"], []).append(row)
    result = {}
    for game in games:
        if game.get("status") == "final":
            continue
        maximum_age = min(max_age_seconds, live_max_age_seconds) if game.get("status") == "in_progress" else max_age_seconds
        if age > maximum_age:
            continue
        try:
            event = expected_event_ticker(game)
            date = event_date(event)
            if date.year - (date.month < 3) != payload["season"]:
                continue
            if event not in grouped:
                continue
            result[game["id"]] = quote_for_game(grouped[event], game, captured_at=iso(observed),
                now=now, default_tie_probability=default_tie_probability)
        except KalshiError as error:
            if warnings is not None:
                warnings.append(f"{game.get('id', 'NFL game')}: Kalshi quote skipped: {error}")
    return result


def atomic_write(path: Path | str, payload: dict) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(payload, ensure_ascii=False, allow_nan=False, indent=2) + "\n"
    temporary = None
    try:
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=path.parent,
                                         prefix=".kalshi-", suffix=".tmp", delete=False) as handle:
            temporary = Path(handle.name)
            handle.write(raw)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        if temporary and temporary.exists():
            temporary.unlink()


def main(argv=None, *, fetcher=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--season", type=int, default=current_season())
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--allow-empty", action="store_true", help="Explicitly permit a genuine empty season feed")
    args = parser.parse_args(argv)
    try:
        payload = fetch_snapshot(args.season, fetcher=fetcher, allow_empty=args.allow_empty)
        atomic_write(args.output, payload)
    except (KalshiError, OSError, ValueError) as error:
        print(f"Kalshi refresh failed; the previous file was preserved: {error}", file=sys.stderr)
        return 1
    print(f"Wrote {len(payload['markets'])} Kalshi NFL game contracts and {len(payload.get('futures', {}).get('quotes', []))} futures for {args.season}; captured {payload['capturedAt']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
