"""Supplement the Kalshi No. 1 seed contracts with Polymarket prices only."""
from concurrent.futures import ThreadPoolExecutor

from kalshi import timestamp
from seed_polymarket import fetch_polymarket

POLYMARKET_KEYS = {f"{conference}-Polymarket": conference for conference in ("AFC", "NFC")}


def _fetch(season, conference, teams):
    names = {team["name"]: team["id"] for team in teams if team["conference"] == conference}
    book = fetch_polymarket(season, conference)
    if book.get("provider") != "Polymarket" or not names.keys() >= book["prices"].keys():
        raise ValueError("Unexpected source or team in conference first-seed market")
    return {**book, "prices": {names[name]: price for name, price in book["prices"].items()}}


def fetch_seed_markets(season, teams):
    """An outage in one conference must not discard the other conference's quotes."""
    books = {}
    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = {key: pool.submit(_fetch, season, conference, teams)
                for key, conference in POLYMARKET_KEYS.items()}
        for key, job in jobs.items():
            try:
                books[key] = job.result()
            except Exception as error:
                code = getattr(error, "code", None)
                reason = f"HTTP {code}" if isinstance(code, int) else type(error).__name__
                print(f"First-seed odds unavailable for {key} ({reason})", flush=True)
    return {"version": 1, "season": season, "books": books}


def _fresh_time(record, now):
    if not isinstance(record, dict):
        return None
    try:
        observed = timestamp(record.get("observedAt"))
    except ValueError:
        return None
    return observed if -60 <= (now - observed).total_seconds() <= 900 else None


def merge_seed_markets(previous, incoming, season, now):
    """Only retain the most recent Polymarket observation for each conference."""
    books = {}
    for collection in (previous, incoming):
        if not isinstance(collection, dict) or collection.get("version") != 1 or collection.get("season") != season:
            continue
        if not isinstance(collection.get("books"), dict):
            continue
        # Ignore retired sources even when a cached sportsbook price is still fresh.
        for key in POLYMARKET_KEYS:
            book = collection["books"].get(key)
            observed = _fresh_time(book, now)
            if not observed or (key in books and observed < timestamp(books[key]["observedAt"])):
                continue
            if book.get("withdrawn") is True and book.get("provider") in (None, "Polymarket"):
                books[key] = {"withdrawn": True, "observedAt": book["observedAt"]}
                continue
            if book.get("provider") != "Polymarket" or not isinstance(book.get("prices"), dict):
                continue
            prices = {team: quote for team, quote in book["prices"].items()
                      if (as_of := _fresh_time(quote, now)) and as_of <= observed}
            books[key] = dict(book, prices=prices)
    return {"version": 1, "season": season, "books": books} if books else None
