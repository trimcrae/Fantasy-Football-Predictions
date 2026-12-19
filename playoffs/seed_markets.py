"""Independent observations of the same NFL conference first-seed outcome."""
from concurrent.futures import ThreadPoolExecutor
import datetime as dt

from kalshi import iso, timestamp
from seed_books import FLUTTER, fetch_books
from seed_polymarket import fetch_polymarket


def _fetch(season, conference, source, teams):
    names = {team["name"]: team["id"] for team in teams if team["conference"] == conference}
    if source == "Polymarket":
        book = fetch_polymarket(season, conference)
        field = "prices"
    else:
        books = [book for book in fetch_books(season, conference) if book.get("provider") in FLUTTER.values()]
        # A successful observation with no open prices withdraws this group's
        # earlier prices. An HTTP or parsing failure never advances its clock.
        if not books:
            return {"withdrawn": True, "observedAt": iso(dt.datetime.now(dt.timezone.utc))}
        book = max(books, key=lambda entry: len(entry["odds"]))
        field = "odds"
    if not names.keys() >= book[field].keys():
        raise ValueError("Unexpected team in conference first-seed market")
    return {**book, field: {names[name]: price for name, price in book[field].items()}}


def fetch_seed_markets(season, teams):
    """Fetch each source and conference independently, without touching Kalshi."""
    books = {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        jobs = {f"{conference}-{source}": pool.submit(_fetch, season, conference, source, teams)
                for conference in ("AFC", "NFC") for source in ("Polymarket", "Flutter")}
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
    """Keep the newest complete book per operator group. Never mix two fields."""
    books = {}
    for collection in (previous, incoming):
        if not isinstance(collection, dict) or collection.get("version") != 1 or collection.get("season") != season:
            continue
        if not isinstance(collection.get("books"), dict):
            continue
        for key, book in collection["books"].items():
            observed = _fresh_time(book, now)
            if not observed or (key in books and observed < timestamp(books[key]["observedAt"])):
                continue
            if book.get("provider") == "Polymarket":
                if not isinstance(book.get("prices"), dict):
                    continue
                prices = {team: quote for team, quote in book["prices"].items()
                          if (as_of := _fresh_time(quote, now)) and as_of <= observed}
                book = dict(book, prices=prices)
            elif ("provider" in book or "odds" in book) and book.get("provider") not in FLUTTER.values():
                # A previous publication can still contain a retired sportsbook.
                continue
            books[key] = book
    return {"version": 1, "season": season, "books": books} if books else None
