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
)
REQUIRED_STRINGS = ("ticker", "event_ticker", "market_type", "status", "yes_sub_title",
    "yes_bid_dollars", "yes_ask_dollars", "no_bid_dollars", "no_ask_dollars",
    "rules_primary", "rules_secondary", "open_time", "close_time", "updated_time")


class KalshiError(ValueError):
    """A safe-to-display public data or validation error."""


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


def fetch_json(url: str, *, timeout: float = 15) -> tuple[dict, dict]:
    """One anonymous public request. Metadata time never substitutes for quote time."""
    request = urllib.request.Request(url, headers={
        "Accept": "application/json",
        "User-Agent": "Fantasy-Football-Predictions/1.0 (+https://github.com/trimcrae/Fantasy-Football-Predictions)",
    })
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            if response.status != 200:
                raise KalshiError(f"Kalshi returned HTTP {response.status}")
            if "json" not in response.headers.get("Content-Type", "").lower():
                raise KalshiError("Kalshi returned a non-JSON content type")
            body = response.read(MAX_BODY_BYTES + 1)
            if len(body) > MAX_BODY_BYTES:
                raise KalshiError("Kalshi response exceeded the size limit")
            fetched_at = iso(dt.datetime.now(UTC))
            try:
                age = max(0, int(response.headers.get("Age", "0")))
            except ValueError:
                age = 0
            return _strict_json(body), {"fetchedAt": fetched_at, "cacheAgeSeconds": age}
    except urllib.error.HTTPError as error:
        raise KalshiError(f"Kalshi returned HTTP {error.code}") from None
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


def fetch_snapshot(season: int, *, fetcher=None, allow_empty: bool = False,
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


def _midpoint(row: dict, now: dt.datetime) -> tuple[float, float]:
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
    return (bid + ask) / 2, ask - bid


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
            midpoint, spread = _midpoint(row, now)
        except KalshiError:
            continue  # The other team's valid contract may supply its complement.
        valid[side] = (midpoint, spread, row["ticker"])
    if not valid:
        raise KalshiError("No valid two-sided quote is available for this game")
    if home in valid and away in valid:
        total = valid[home][0] + valid[away][0]
        if total <= 0:
            raise KalshiError("The paired market midpoints have no probability mass")
        q_home = valid[home][0] / total
        method = "normalized paired team bid/ask midpoints"
    elif home in valid:
        q_home = valid[home][0]
        method = "home-team bid/ask midpoint and its complement"
    else:
        q_home = 1 - valid[away][0]
        method = "away-team bid/ask midpoint and its complement"
    assumed_tie = _finite(game.get("tieProbability", default_tie_probability))
    if not 0 <= assumed_tie <= 1:
        raise KalshiError("The modeled tie probability is invalid")
    tie = min(assumed_tie, 2 * q_home, 2 * (1 - q_home))
    conditional_home = (q_home - tie / 2) / (1 - tie) if tie < 1 else 0.5
    quoted_spread = max(value[1] for value in valid.values())
    return {"homeWinProbability": max(0.0, min(1.0, conditional_home)), "tieProbability": tie,
        "marketHomeProbability": q_home, "quoteAsOf": iso(timestamp(captured_at)),
        "marketUrl": market_url(game, event), "eventTicker": event,
        "marketTickers": sorted(value[2] for value in valid.values()), "bidAskSpread": quoted_spread,
        "spread": quoted_spread, "singleContract": len(valid) == 1,
        "probabilityDetail": (f"Kalshi {method}; quotes checked {captured_at}. "
            f"Largest bid/ask spread {quoted_spread * 100:.3g} cents. A tied game pays $0.50 per team; "
            f"a modeled {tie * 100:.5g}% tie chance is separated from expected contract payout. "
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
    print(f"Wrote {len(payload['markets'])} Kalshi NFL markets for {args.season}; captured {payload['capturedAt']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
