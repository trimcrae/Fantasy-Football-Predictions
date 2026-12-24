"""Exercise publication against a local bare remote, without network or accounts."""
import copy
import contextlib
import datetime as dt
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

MODULE_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MODULE_DIR))
from kalshi import KalshiError

SPEC = importlib.util.spec_from_file_location("market_publisher", MODULE_DIR / "publish-markets.py")
publisher = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(publisher)


class PublisherTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.repository = self.root / "repository"
        self.remote = self.root / "remote.git"
        subprocess.run(["git", "init", "--bare", str(self.remote)], check=True, capture_output=True)
        subprocess.run(["git", "init", "-b", "master", str(self.repository)], check=True, capture_output=True)
        self.git("config", "user.name", "Publisher Test")
        self.git("config", "user.email", "publisher-test@example.invalid")
        (self.repository / "existing-site.txt").write_text("Existing Pages site remains intact.\n")
        self.git("add", "existing-site.txt")
        self.git("commit", "-m", "Existing site")
        self.git("remote", "add", "origin", str(self.remote))
        self.git("push", "origin", "master")
        self.original = self.git("rev-parse", "master")

    def git(self, *arguments):
        return subprocess.run(["git", *arguments], cwd=self.repository,
            capture_output=True, text=True, check=True).stdout.strip()

    def test_data_publication_is_append_only_and_does_not_modify_pages_branch(self):
        payload = {"schemaVersion": 1, "season": 2026, "capturedAt": "2026-12-05T17:00:00Z", "markets": []}
        with patch.object(publisher, "ROOT", self.repository):
            first = publisher.publish(payload)
            second_payload = dict(payload, capturedAt="2026-12-05T17:00:30Z")
            second = publisher.publish(second_payload)
        self.assertEqual(self.git("rev-parse", "master"), self.original)
        self.assertEqual(self.git("ls-remote", "origin", "refs/heads/master").split()[0], self.original)
        self.assertEqual(self.git("rev-parse", f"{second}^"), first)
        self.assertEqual(set(self.git("ls-tree", "--name-only", second).splitlines()), {"README.md", "kalshi.json"})
        self.assertEqual(json.loads(self.git("show", f"{second}:kalshi.json")), second_payload)
        self.assertEqual(self.git("status", "--porcelain"), "")

    def test_existing_unrelated_branch_is_not_replaced(self):
        self.git("push", "origin", "master:refs/heads/live-odds")
        payload = {"schemaVersion": 1, "season": 2026, "capturedAt": "2026-12-05T17:00:00Z", "markets": []}
        with patch.object(publisher, "ROOT", self.repository), self.assertRaisesRegex(RuntimeError, "unrelated files"):
            publisher.publish(payload)
        self.assertEqual(self.git("ls-remote", "origin", "refs/heads/live-odds").split()[0], self.original)

    def test_a_newer_published_observation_cannot_be_regressed_by_cached_data(self):
        payload = {"schemaVersion": 1, "season": 2026, "capturedAt": "2026-12-05T17:00:30Z", "markets": []}
        older = dict(payload, capturedAt="2026-12-05T17:01:00Z",
            source={"fetchedAt": "2026-12-05T17:01:00Z", "cacheAgeSeconds": 90})
        with patch.object(publisher, "ROOT", self.repository):
            first = publisher.publish(payload)
            retained = publisher.publish(older)
        self.assertEqual(retained, first)
        self.assertEqual(self.git("ls-remote", "origin", "refs/heads/live-odds").split()[0], first)

    def test_futures_can_advance_while_games_remain_cached_without_regressing_either_component(self):
        payload = {"schemaVersion": 1, "season": 2026, "capturedAt": "2026-12-05T17:00:30Z", "markets": [],
            "futures": {"schemaVersion": 1, "season": 2026, "capturedAt": "2026-12-05T17:00:30Z",
                "quotes": [{"ticker": "KXSB-27-BUF", "quoteAsOf": "2026-12-05T17:00:30Z", "probability": .165}]}}
        newer_futures = copy.deepcopy(payload)
        newer_futures["futures"]["capturedAt"] = "2026-12-05T17:01:00Z"
        newer_futures["futures"]["quotes"][0].update(quoteAsOf="2026-12-05T17:01:00Z", probability=.175)
        with patch.object(publisher, "ROOT", self.repository):
            first = publisher.publish(payload)
            second = publisher.publish(newer_futures)
            self.assertNotEqual(first, second)
            self.assertEqual(self.git("rev-parse", f"{second}^"), first)
            self.assertEqual(json.loads(self.git("show", f"{second}:kalshi.json")), newer_futures)
            self.assertEqual(publisher.publish(newer_futures), second)

            newer_games_old_futures = copy.deepcopy(payload)
            newer_games_old_futures["capturedAt"] = "2026-12-05T17:01:30Z"
            old_games_newer_futures = copy.deepcopy(newer_futures)
            old_games_newer_futures["capturedAt"] = "2026-12-05T17:00:00Z"
            old_games_newer_futures["futures"]["capturedAt"] = "2026-12-05T17:01:30Z"
            old_games_newer_futures["futures"]["quotes"][0]["quoteAsOf"] = "2026-12-05T17:01:30Z"
            newer_games_missing_futures = dict(newer_futures, capturedAt="2026-12-05T17:01:30Z")
            del newer_games_missing_futures["futures"]
            for stale in (newer_games_old_futures, old_games_newer_futures, newer_games_missing_futures):
                with self.subTest(payload=stale):
                    self.assertEqual(publisher.publish(stale), second)
            self.assertEqual(self.git("ls-remote", "origin", "refs/heads/live-odds").split()[0], second)

    def test_individual_futures_cache_regression_cannot_hide_behind_newer_collection_times(self):
        previous = {"capturedAt": "2026-12-05T17:00:30Z", "futures": {
            "capturedAt": "2026-12-05T17:00:30Z", "quotes": [
                {"ticker": "KXSB-27-BUF", "quoteAsOf": "2026-12-05T17:00:30Z"},
                {"ticker": "KXNFLPLAYOFF-27-BUF", "quoteAsOf": "2026-12-05T17:00:00Z"}]}}
        cached = copy.deepcopy(previous)
        cached["capturedAt"] = cached["futures"]["capturedAt"] = "2026-12-05T17:01:00Z"
        cached["futures"]["quotes"][0]["quoteAsOf"] = "2026-12-05T17:00:20Z"
        cached["futures"]["quotes"][1]["quoteAsOf"] = "2026-12-05T17:01:00Z"
        self.assertFalse(publisher.publication_advances(previous, cached))
        # A genuinely fresh, explicit empty collection can report closed books.
        empty = copy.deepcopy(cached)
        empty["futures"]["quotes"] = []
        self.assertTrue(publisher.publication_advances(previous, empty))

    def test_first_seed_prices_survive_game_only_polls_and_advance_independently(self):
        now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        older = (now - dt.timedelta(minutes=1)).isoformat()
        prior = {"schemaVersion": 1, "season": 2026, "capturedAt": older, "markets": [],
                 "seedMarkets": {"version": 1, "season": 2026,
                                 "books": {"AFC-Polymarket": {"provider": "Polymarket",
                                                             "observedAt": older, "prices": {}}}}}
        poll = {"season": 2026, "partial": True, "gamesComplete": True,
                "capturedAt": older, "markets": []}
        kept = publisher.merge_publication(prior, poll)
        self.assertEqual(kept["seedMarkets"], prior["seedMarkets"])
        self.assertFalse(publisher.publication_advances(prior, kept))
        poll["seedMarkets"] = {"version": 1, "season": 2026,
                               "books": {"AFC-Polymarket": {"provider": "Polymarket",
                                                           "observedAt": now.isoformat(), "prices": {}}}}
        newer = publisher.merge_publication(prior, poll)
        self.assertTrue(publisher.publication_advances(prior, newer))
        self.assertEqual(newer["capturedAt"], older)
        self.assertFalse(publisher.publication_advances(newer, prior))

    def test_game_books_survive_fast_polls_and_advance_when_kalshi_fails(self):
        old, new = "2026-12-24T14:00:00Z", "2026-12-24T14:05:00Z"
        previous = {"schemaVersion": 1, "season": 2026, "capturedAt": old, "markets": [],
                    "gameBooks": {"observedAt": old, "quotes": [{"book": "DraftKings"}]}}
        fast = {"schemaVersion": 1, "season": 2026, "partial": True,
                "gamesComplete": True, "capturedAt": new, "markets": []}
        kept = publisher.merge_publication(previous, fast)
        self.assertEqual(kept["gameBooks"], previous["gameBooks"])
        only_books = dict(fast, gamesComplete=False, gameBooks={"observedAt": new, "quotes": []})
        withdrawn = publisher.merge_publication(previous, only_books)
        self.assertEqual(withdrawn["gameBooks"], only_books["gameBooks"])
        self.assertEqual(withdrawn["capturedAt"], old)
        self.assertTrue(publisher.publication_advances(previous, withdrawn))
        self.assertFalse(publisher.publication_advances(withdrawn, previous))
        self.assertEqual(publisher.merge_publication(withdrawn,
            dict(fast, gameBooks=previous["gameBooks"]))["gameBooks"], only_books["gameBooks"])

    def test_legacy_sportsbook_removed_during_game_only_and_complete_publications(self):
        now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat()
        poly = {"provider": "Polymarket", "observedAt": now, "prices": {}}
        retired = {"provider": "Sky Bet", "observedAt": now, "odds": {"BUF": 1.6}}
        prior = {"schemaVersion": 1, "season": 2026, "capturedAt": now, "markets": [],
                 "seedMarkets": {"version": 1, "season": 2026,
                                 "books": {"AFC-Polymarket": poly, "AFC-Flutter": retired}}}
        poll = {"season": 2026, "partial": True, "gamesComplete": True, "capturedAt": now, "markets": []}
        for merged in (publisher.merge_publication(prior, poll), publisher.merge_publication(None, prior)):
            self.assertEqual(merged["seedMarkets"]["books"], {"AFC-Polymarket": poly})
            self.assertTrue(publisher.publication_advances(prior, merged))
            self.assertFalse(publisher.publication_advances(merged, merged))
        missing_poly = dict(prior)
        del missing_poly["seedMarkets"]
        self.assertFalse(publisher.publication_advances(prior, missing_poly))

    def test_polling_window_uses_actual_schedule_including_non_sunday_games(self):
        now = dt.datetime(2026, 12, 3, 22, 0, tzinfo=dt.timezone.utc)
        game = {"status": "scheduled", "kickoff": "2026-12-04T01:15:00Z"}
        self.assertTrue(publisher.active_window({"games": [game]}, now))
        self.assertFalse(publisher.active_window({"games": [dict(game, status="final")]}, now))
        self.assertFalse(publisher.active_window({"games": [game]}, now - dt.timedelta(days=1)))
        self.assertFalse(publisher.active_window({"games": [game]}, now + dt.timedelta(days=1)))

    def test_partial_publication_updates_futures_despite_failed_or_cached_games(self):
        now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        old_time = (now - dt.timedelta(minutes=1)).isoformat().replace("+00:00", "Z")
        fresh_time = now.isoformat().replace("+00:00", "Z")
        first_quote = {"ticker": "KXSB-27-BUF", "teamId": "BUF", "metric": "champion",
                       "seriesTicker": "KXSB", "quoteAsOf": old_time, "probability": .17}
        previous = {"schemaVersion": 1, "season": 2026, "capturedAt": old_time, "markets": [],
            "futures": {"schemaVersion": 1, "season": 2026, "capturedAt": old_time,
                "source": {"fetchedAt": old_time}, "quotes": [first_quote],
                "sources": [{"seriesTicker": "KXSB", "fetchedAt": old_time}]}}
        incoming = {"schemaVersion": 1, "season": 2026, "partial": True, "gamesComplete": False,
            "futures": {"schemaVersion": 1, "season": 2026, "capturedAt": fresh_time,
                "source": {"fetchedAt": fresh_time}, "completedSeries": ["KXNFL1SEED"],
                "sources": [{"seriesTicker": "KXNFL1SEED", "fetchedAt": fresh_time}],
                "quotes": [{"ticker": "KXNFL1SEED-AFC26-BUF", "teamId": "BUF", "metric": "bye",
                    "seriesTicker": "KXNFL1SEED", "quoteAsOf": fresh_time, "probability": .58}]}}
        with patch.object(publisher, "ROOT", self.repository):
            first = publisher.publish(previous)
            second = publisher.publish(incoming)
        self.assertNotEqual(first, second)
        stored = json.loads(self.git("show", f"{second}:kalshi.json"))
        self.assertEqual(stored["capturedAt"], old_time)
        self.assertEqual(stored["futures"]["capturedAt"], fresh_time)
        rows = {row["metric"]: row for row in stored["futures"]["quotes"]}
        self.assertEqual(rows["champion"]["quoteAsOf"], old_time)
        self.assertEqual(rows["bye"]["probability"], .58)
        self.assertEqual(self.git("rev-parse", "master"), self.original)


class PublisherLoopTests(unittest.TestCase):
    """Use a virtual clock: no requests, git pushes, or real sleeping."""

    payload = {"schemaVersion": 1, "season": 2026, "capturedAt": "2026-12-05T17:00:00Z", "markets": []}

    def run_loop(self, *, seconds, active=False, effects=None):
        clock, delays = [0.0], []

        def sleep(delay):
            delays.append(delay)
            clock[0] += delay

        fetcher = Mock(side_effect=effects, return_value=self.payload)
        publication = Mock(return_value="12345678")
        with tempfile.TemporaryDirectory() as directory:
            snapshot = Path(directory) / "snapshot.json"
            snapshot.write_text(json.dumps({"season": 2026, "games": [{"status": "scheduled"}] * 272}))
            with patch.object(publisher, "fetch_snapshot", fetcher), patch.object(publisher, "publish", publication), \
                    patch.object(publisher, "active_window", return_value=active), \
                    patch.object(publisher.time, "monotonic", side_effect=lambda: clock[0]), \
                    patch.object(publisher.time, "sleep", side_effect=sleep), contextlib.redirect_stdout(io.StringIO()):
                result = publisher.main(["--snapshot", str(snapshot), "--seconds", str(seconds)])
        return result, delays, fetcher, publication

    def test_polls_between_games_and_uses_the_faster_game_window_cadence(self):
        for active, seconds, expected in [(False, 620, [300, 300]), (True, 80, [30, 30])]:
            with self.subTest(active=active):
                result, delays, fetched, published = self.run_loop(seconds=seconds, active=active)
                self.assertEqual(result, 0)
                self.assertEqual(delays, expected)
                self.assertEqual(fetched.call_count, 3)
                self.assertEqual(published.call_count, 3)
                self.assertEqual(fetched.call_args.kwargs["deadline_seconds"], 20)
                self.assertTrue(all(call.args[0] is self.payload for call in published.call_args_list),
                                "Polling must not rewrite the source observation timestamp")

    def test_off_hours_rate_limit_recovers_in_the_same_runner(self):
        failure = KalshiError("Kalshi returned HTTP 429")
        result, delays, fetched, published = self.run_loop(seconds=400, effects=[failure, self.payload])
        self.assertEqual(result, 0)
        self.assertEqual(delays, [300])
        self.assertEqual(fetched.call_count, 2)
        published.assert_called_once_with(self.payload)

    def test_consecutive_failures_back_off_before_publishing_the_next_good_snapshot(self):
        failures = [RuntimeError("Temporary upstream failure") for _ in range(3)]
        result, delays, fetched, published = self.run_loop(seconds=235, active=True, effects=[*failures, self.payload])
        self.assertEqual(result, 0)
        self.assertEqual(delays, [30, 60, 120])
        self.assertEqual(fetched.call_count, 4)
        published.assert_called_once_with(self.payload)

    def test_retry_after_is_a_minimum_and_never_overruns_the_runner_deadline(self):
        for retry_after, seconds, expected_delays, expected_calls in [(180, 220, [180], 2), (3600, 120, [], 1)]:
            with self.subTest(retry_after=retry_after):
                failure = KalshiError("Kalshi returned HTTP 429", retry_after=retry_after)
                result, delays, fetched, published = self.run_loop(seconds=seconds, active=True,
                    effects=[failure, self.payload])
                self.assertEqual(delays, expected_delays)
                self.assertEqual(fetched.call_count, expected_calls)
                self.assertEqual(published.call_count, expected_calls - 1)
                self.assertEqual(result, 0 if published.called else 1)

    def test_zero_duration_remains_a_single_attempt(self):
        result, delays, fetched, published = self.run_loop(seconds=0, effects=[RuntimeError("Temporary failure")])
        self.assertEqual(result, 1)
        self.assertEqual(delays, [])
        self.assertEqual(fetched.call_count, 1)
        published.assert_not_called()

    def test_full_futures_are_slower_but_first_seed_joins_every_game_poll(self):
        result, _, fetched, _ = self.run_loop(seconds=320, active=True)
        self.assertEqual(result, 0)
        selections = [call.kwargs["futures_series"] for call in fetched.call_args_list]
        self.assertIsNone(selections[0])
        self.assertTrue(all(item == ("KXNFL1SEED",) for item in selections[1:10]))
        self.assertIsNone(selections[10])

    def test_partial_success_still_backs_off_after_upstream_rate_limit(self):
        partial = dict(self.payload, refreshErrors=[{"component": "KXSB", "message": "HTTP 429",
            "statusCode": 429, "retryAfterSeconds": 120}])
        result, delays, fetched, published = self.run_loop(seconds=140, active=True, effects=[partial, self.payload])
        self.assertEqual(result, 0)
        self.assertEqual(delays, [120])
        self.assertEqual(fetched.call_count, 2)
        self.assertEqual(published.call_count, 2)


if __name__ == "__main__":
    unittest.main()
