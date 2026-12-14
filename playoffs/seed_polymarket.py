"""Anonymous Polymarket Gamma quotes for the regular-season No. 1 seeds."""
from __future__ import annotations

import datetime as dt
import json
import urllib.request
from email.utils import parsedate_to_datetime

UTC = dt.timezone.utc
MAX_AGE = dt.timedelta(minutes=15)
MAX_BYTES = 1_000_000


def _iso(value: dt.datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def _observed(headers, now: dt.datetime) -> dt.datetime:
    # Age and Date can describe the same cache delay. Use the older observation
    # rather than subtracting the delay twice or stamping a cached book as new.
    age = int(headers.get("Age", "0"))
    if not 0 <= age <= MAX_AGE.total_seconds():
        raise ValueError("Invalid or stale Polymarket cache age")
    observed = now - dt.timedelta(seconds=age)
    if headers.get("Date"):
        origin = parsedate_to_datetime(headers["Date"])
        if origin.tzinfo is None or origin > now + dt.timedelta(seconds=60):
            raise ValueError("Invalid date on Polymarket response")
        observed = min(observed, origin)
    if now - observed > MAX_AGE:
        raise ValueError("Stale Polymarket response")
    return observed


def _prices(markets: list, season: int, conference: str, observed: dt.datetime, now: dt.datetime) -> dict:
    prices, seen = {}, set()
    for market in markets:
        if not isinstance(market, dict):
            continue
        name = market.get("groupItemTitle")
        if not isinstance(name, str) or not name.strip() or name == "Other":
            continue
        question = f"Will the {name} be the {conference} #1 seed for the {season + 1} NFL Playoffs?"
        if (market.get("question") != question or market.get("active") is not True
                or market.get("closed") is not False or market.get("archived") is not False
                or market.get("acceptingOrders") is not True):
            continue
        if name in seen:
            prices.pop(name, None)  # Ambiguous active contracts cannot supply a team quote.
            continue
        seen.add(name)
        bid, ask = market.get("bestBid"), market.get("bestAsk")
        if type(bid) not in (int, float) or type(ask) not in (int, float) or not 0 < bid <= ask < 1:
            continue
        updated_at = market.get("updatedAt")
        if not isinstance(updated_at, str):
            continue
        try:
            outcomes = market.get("outcomes")
            if isinstance(outcomes, str):
                outcomes = json.loads(outcomes)
            if outcomes != ["Yes", "No"]:
                continue
            updated = dt.datetime.fromisoformat(updated_at.replace("Z", "+00:00"))
        except ValueError:
            continue
        if updated.tzinfo is None or not -dt.timedelta(seconds=60) <= now - updated <= MAX_AGE:
            continue
        prices[name] = {"bid": bid, "ask": ask, "observedAt": _iso(min(observed, updated))}
    return prices


def fetch_polymarket(season: int, conference: str) -> dict:
    """Read one conference. An empty valid book is distinct from a failed fetch."""
    if type(season) is not int or not 2000 <= season <= 2100 or conference not in ("AFC", "NFC"):
        raise ValueError("Invalid NFL season or conference")
    years = f"{season}-{(season + 1) % 100:02d}"
    slug = f"pro-football-{years}-{conference.lower()}-1-seed"
    request = urllib.request.Request(f"https://gamma-api.polymarket.com/events/slug/{slug}",
                                     headers={"Accept": "application/json"})
    with urllib.request.urlopen(request, timeout=6) as response:
        if response.status != 200 or "json" not in response.headers.get("Content-Type", "").lower():
            raise ValueError("Unexpected Polymarket response")
        body = response.read(MAX_BYTES + 1)
        if len(body) > MAX_BYTES:
            raise ValueError("Oversized Polymarket response")
        now = dt.datetime.now(UTC)
        observed = _observed(response.headers, now)
    event = json.loads(body)
    if (not isinstance(event, dict) or event.get("slug") != slug
            or event.get("title") != f"Pro Football: {years} {conference} #1 Seed"
            or event.get("active") is not True or event.get("closed") is not False
            or event.get("archived") is not False or not isinstance(event.get("markets"), list)):
        raise ValueError("Expected active Polymarket NFL No. 1 seed event")
    return {"provider": "Polymarket", "url": f"https://polymarket.com/event/{slug}",
            "observedAt": _iso(observed),
            "prices": _prices(event["markets"], season, conference, observed, now)}
