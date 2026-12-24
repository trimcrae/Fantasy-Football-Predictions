#!/usr/bin/env python3
"""Refresh public Kalshi quotes on an isolated data branch for the Pages client.

The publisher never changes master or trades. It uses the checkout's ordinary
GitHub Actions git credentials solely to append data commits to live-odds.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
from pathlib import Path
import subprocess
import time

from game_books import fetch_game_books
from kalshi import KalshiError, fetch_snapshot, merge_futures_snapshots
from seed_markets import POLYMARKET_KEYS, fetch_seed_markets, merge_seed_markets

ROOT = Path(__file__).resolve().parents[1]
DATA_REF = "refs/heads/live-odds"
UTC = dt.timezone.utc
README = """# Public football market feed

This branch holds the public game and season quotes used by Playoff Lab on GitHub
Pages. It is maintained by `.github/workflows/kalshi-markets.yml` on master.

`kalshi.json` records separate observation times for Kalshi and Polymarket
No. 1 seed prices. The independent gameBooks field holds two-sided DraftKings
and FanDuel pregame moneylines. A retrieval timestamp records when we checked a price.
The browser checks freshness and labels the fallback when updates are delayed.

No account information, credentials, positions, or orders are stored here.
"""


def run_git(*arguments: str, input_text: str | None = None, environment: dict | None = None) -> str:
    try:
        completed = subprocess.run(["git", *arguments], cwd=ROOT, input=input_text,
                                   capture_output=True, text=True, env=environment, timeout=30)
    except subprocess.TimeoutExpired as error:
        raise RuntimeError(f"Git {arguments[0]} exceeded its 30-second limit") from error
    if completed.returncode:
        # The remote is the checkout's origin. Do not echo environment/auth headers.
        detail = completed.stderr.strip().splitlines()[-1:] or ["Git operation failed"]
        raise RuntimeError(detail[0][:350])
    return completed.stdout.strip()


def observation_time(payload: dict) -> dt.datetime:
    captured = dt.datetime.fromisoformat(payload["capturedAt"].replace("Z", "+00:00"))
    source = payload.get("source", {})
    fetched = dt.datetime.fromisoformat(source.get("fetchedAt", payload["capturedAt"]).replace("Z", "+00:00"))
    if captured.tzinfo is None or fetched.tzinfo is None:
        raise ValueError("Public quote observation times require a timezone")
    age = float(source.get("cacheAgeSeconds", 0))
    if not 0 <= age < 86400:
        raise ValueError("Invalid quote transport cache age")
    return min(captured, fetched) - dt.timedelta(seconds=age)


def publication_clocks(payload: dict) -> dict:
    """Keep games and futures on their own original observation clocks."""
    clocks = {"games": observation_time(payload)}
    if payload.get("gameBooks"):
        clocks["gameBooks"] = observation_time({"capturedAt": payload["gameBooks"]["observedAt"]})
    for group, book in payload.get("seedMarkets", {}).get("books", {}).items():
        clocks[("first-seed", group)] = observation_time({"capturedAt": book["observedAt"]})
    futures = payload.get("futures")
    if futures is None:
        return clocks  # Publications predating season-market support remain readable.
    if not isinstance(futures, dict) or not isinstance(futures.get("quotes"), list):
        raise ValueError("Invalid futures publication")
    clocks["futures"] = observation_time(futures)
    observed = []
    for quote in futures["quotes"]:
        if not isinstance(quote, dict) or not isinstance(quote.get("ticker"), str):
            raise ValueError("Invalid futures quote observation")
        key = ("future", quote["ticker"])
        if key in clocks:
            raise ValueError("Repeated futures quote observation")
        # quoteAsOf already includes the API cache age. Retrieval of the public
        # file must never advance it, and different series may have different ages.
        clocks[key] = observation_time({"capturedAt": quote["quoteAsOf"]})
        observed.append(clocks[key])
    clocks["futures-observed"] = min(observed + [clocks["futures"]])
    return clocks


def publication_advances(previous: dict, payload: dict) -> bool:
    """Accept a newer component only when no retained component goes backwards."""
    before, after = publication_clocks(previous), publication_clocks(payload)
    if "futures" in before and "futures" not in after:
        return False  # Missing is an outage; an explicitly empty list is allowed.
    # A newly discovered contract may have an older observation than existing
    # contracts. Compare each retained clock, not the changing collection's min.
    common = before.keys() & after.keys() - {"futures-observed"}
    if any(after[key] < before[key] for key in common):
        return False
    if any(key not in before or observed > before[key] for key, observed in after.items()):
        return True
    # At unchanged observation times, only retired sportsbook clocks may disappear.
    removed = before.keys() - after.keys()
    retired = previous.get("seedMarkets", {}).get("books", {}).keys() - POLYMARKET_KEYS.keys()
    return bool(removed) and removed <= {("first-seed", group) for group in retired}


def _merge_seed_prices(merged, previous, incoming):
    seed_markets = merge_seed_markets((previous or {}).get("seedMarkets"), incoming.get("seedMarkets"),
                                      incoming["season"], dt.datetime.now(UTC))
    if seed_markets:
        merged["seedMarkets"] = seed_markets
    else:
        merged.pop("seedMarkets", None)
    return merged


def merge_publication(previous: dict | None, incoming: dict) -> dict:
    """Merge independent successful components against the latest git parent."""
    if not incoming.get("partial"):
        # Complete exports replace the feed, including any prior seed markets.
        return _merge_seed_prices(dict(incoming), None, incoming) if "seedMarkets" in incoming else incoming
    if previous and previous.get("season") != incoming.get("season"):
        previous = None
    games_complete = incoming.get("gamesComplete") is True
    if games_complete and (not isinstance(incoming.get("markets"), list) or not incoming.get("capturedAt")):
        raise ValueError("A completed game collection is incomplete")
    use_games = games_complete and (not previous or observation_time(incoming) >= observation_time(previous))
    if not use_games and previous is None:
        raise ValueError("No previously observed game collection is available yet")
    merged = dict(incoming if use_games else previous)
    old_futures = previous.get("futures") if previous else None
    incoming_futures = incoming.get("futures")
    if incoming_futures is not None:
        futures = merge_futures_snapshots(old_futures, incoming_futures)
        if futures is not None:
            merged["futures"] = futures
        else:
            merged.pop("futures", None)
    elif old_futures is not None:
        merged["futures"] = old_futures
    # Game-only polls and failed board checks must not erase or re-date
    # sportsbook observations. An explicitly empty newer board withdraws them.
    boards = [item["gameBooks"] for item in (previous, incoming) if item and item.get("gameBooks")]
    if boards:
        merged["gameBooks"] = max(boards, key=lambda item: observation_time({"capturedAt": item["observedAt"]}))
    merged["refreshErrors"] = incoming.get("refreshErrors", [])
    merged.pop("partial", None)
    merged.pop("gamesComplete", None)
    return _merge_seed_prices(merged, previous, incoming)


def active_window(data: dict, now: dt.datetime) -> bool:
    """Keep checking during kickoff/game windows, including flexed weekdays."""
    for game in data.get("games", []):
        if game.get("status") == "final":
            continue
        try:
            kickoff = dt.datetime.fromisoformat(game["kickoff"].replace("Z", "+00:00"))
        except (KeyError, TypeError, ValueError):
            continue
        seconds = (kickoff - now).total_seconds()
        # Start before kickoff to absorb GitHub's sometimes delayed scheduling.
        if -6 * 3600 <= seconds <= 6 * 3600:
            return True
    return False


def publish(payload: dict) -> str:
    """Append a data-only commit, using a lease-free fast-forward push."""
    readme = run_git("hash-object", "-w", "--stdin", input_text=README)
    for attempt in range(3):
        remote = run_git("ls-remote", "--heads", "origin", DATA_REF)
        parent = remote.split()[0] if remote else None
        previous = None
        if parent:
            run_git("fetch", "--no-tags", "--depth=1", "origin", DATA_REF)
            parent = run_git("rev-parse", "FETCH_HEAD")
            existing_files = set(run_git("ls-tree", "--name-only", parent).splitlines())
            if not existing_files <= {"README.md", "kalshi.json"}:
                raise RuntimeError("live-odds contains unrelated files; refusing to replace that branch's tree")
            if "kalshi.json" in existing_files:
                previous = json.loads(run_git("show", f"{parent}:kalshi.json"))
        candidate = merge_publication(previous, payload)
        if previous and previous.get("season") == candidate.get("season") and not publication_advances(previous, candidate):
            return parent
        content = json.dumps(candidate, separators=(",", ":"), allow_nan=False) + "\n"
        blob = run_git("hash-object", "-w", "--stdin", input_text=content)
        tree = run_git("mktree", input_text=f"100644 blob {readme}\tREADME.md\n100644 blob {blob}\tkalshi.json\n")
        author = dict(os.environ, GIT_AUTHOR_NAME="github-actions[bot]",
                      GIT_AUTHOR_EMAIL="41898282+github-actions[bot]@users.noreply.github.com",
                      GIT_COMMITTER_NAME="github-actions[bot]",
                      GIT_COMMITTER_EMAIL="41898282+github-actions[bot]@users.noreply.github.com")
        arguments = ["commit-tree", tree]
        if parent:
            arguments += ["-p", parent]
        commit = run_git(*arguments, input_text=f"Refresh public Kalshi quotes {candidate['capturedAt']}\n", environment=author)
        try:
            run_git("push", "origin", f"{commit}:{DATA_REF}")
            return commit
        except RuntimeError:
            if attempt == 2:
                raise
            time.sleep(2)
    raise RuntimeError("Could not append the public market snapshot")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--snapshot", type=Path, default=ROOT / "playoffs/data/latest.json")
    parser.add_argument("--seconds", type=int, default=19800,
                        help="Maximum polling duration; 5.5 hours by default, or 0 for one attempt")
    parser.add_argument("--interval", type=int, default=30, help="Polling interval during game windows")
    parser.add_argument("--idle-interval", type=int, default=300, help="Polling interval outside game windows")
    parser.add_argument("--dry-run", action="store_true", help="Fetch and validate once without writing a git branch")
    arguments = parser.parse_args(argv)
    if (not 0 <= arguments.seconds <= 19800 or not 20 <= arguments.interval <= 60
            or not 60 <= arguments.idle_interval <= 900):
        parser.error("Use a duration of 0–19,800 seconds, a game interval of 20–60 seconds, and an idle interval of 60–900 seconds")
    schedule = json.loads(arguments.snapshot.read_text())
    if not isinstance(schedule.get("season"), int) or len(schedule.get("games", [])) != 272:
        parser.error("A complete published season snapshot is required")
    if all(game.get("status") == "final" for game in schedule["games"]):
        print("No remaining regular-season games; no market publication is required.")
        return 0
    deadline = time.monotonic() + arguments.seconds
    next_full_futures = 0
    successful, failures, consecutive_failures = 0, 0, 0
    while True:
        started = time.monotonic()
        retry_after = 0
        try:
            # A fully validated empty open-market response is meaningful: it
            # allows the client to distinguish unavailable books from an outage.
            # Bound each fetch by the runner's remaining time. Single-attempt
            # mode retains the exporter's ordinary request deadline.
            fetch_budget = min(90, max(0, deadline - started)) if arguments.seconds else 90
            full_futures = started >= next_full_futures
            try:
                payload = fetch_snapshot(schedule["season"], allow_empty=True, deadline_seconds=fetch_budget,
                    allow_partial=True, futures_series=None if full_futures else ("KXNFL1SEED",))
            except KalshiError as error:
                if not full_futures or not schedule.get("teams"):
                    raise
                # An exchange outage must not block the independent game boards.
                # The existing parent provides the last known Kalshi observations.
                payload = {"schemaVersion": 1, "season": schedule["season"], "partial": True,
                    "gamesComplete": False, "refreshErrors": [{"component": "Kalshi",
                        "message": str(error), "statusCode": getattr(error, "status_code", None),
                        "retryAfterSeconds": error.retry_after}]}
            if full_futures:
                if schedule.get("teams"):
                    books = fetch_game_books(schedule["games"])
                    if books is not None:
                        payload["gameBooks"] = books
                        print(f"DraftKings and FanDuel moneylines: {len(books['quotes'])}", flush=True)
                    payload["seedMarkets"] = fetch_seed_markets(schedule["season"], schedule["teams"])
                    active = [key for key, book in payload["seedMarkets"]["books"].items()
                              if book.get("prices")]
                    print("Additional first-seed markets: " + (", ".join(active) or "none"), flush=True)
                next_full_futures = started + arguments.idle_interval
            if payload.get("schemaVersion") != 1 or payload.get("season") != schedule["season"]:
                raise ValueError("Kalshi exporter returned a mismatched schema or season")
            if (not payload.get("partial") and
                    (not isinstance(payload.get("markets"), list) or not payload.get("capturedAt"))):
                raise ValueError("Kalshi exporter returned an incomplete payload")
            if arguments.dry_run:
                print(f"Validated {len(payload.get('markets', []))} game contracts and {len(payload.get('futures', {}).get('quotes', []))} futures; no branch changes.")
                return 1 if payload.get("refreshErrors") else 0
            commit = publish(payload)
            successful += 1
            errors = payload.get("refreshErrors", [])
            retry_after = max((row.get("retryAfterSeconds") or 0 for row in errors), default=0)
            if errors:
                failures += 1
                for row in errors:
                    print(f"::warning::{row['component']} refresh failed: {row['message'][:300]}. Its previous observations are retained.", flush=True)
            if any(row.get("statusCode") == 429 for row in errors) or retry_after:
                consecutive_failures += 1
            else:
                consecutive_failures = 0
            print(f"Observed {len(payload.get('markets', []))} game contracts and {len(payload.get('futures', {}).get('quotes', []))} futures; feed commit {commit[:8]}.", flush=True)
        except Exception as error:
            failures += 1
            consecutive_failures += 1
            retry_after = getattr(error, "retry_after", None) or 0
            print(f"::warning::Market refresh failed ({type(error).__name__}): {str(error)[:350]}. Previous public data is retained.", flush=True)
        if arguments.dry_run or arguments.seconds == 0:
            break
        # Keep the runner alive off hours too: scheduled Actions can arrive
        # late, and one failed request must not end automatic recovery.
        interval = arguments.interval if active_window(schedule, dt.datetime.now(UTC)) else arguments.idle_interval
        if consecutive_failures:
            backoff = min(900, interval * 2 ** min(consecutive_failures - 1, 8))
            delay = max(backoff, retry_after)
        else:
            delay = max(0, interval - (time.monotonic() - started))
        if time.monotonic() + delay + 15 > deadline:
            break
        if consecutive_failures:
            print(f"Next automatic market attempt in {delay:.0f} seconds.", flush=True)
        time.sleep(delay)
    print(f"Market publisher finished: {successful} snapshots, {failures} failed attempts.")
    return 0 if successful else 1


if __name__ == "__main__":
    raise SystemExit(main())
