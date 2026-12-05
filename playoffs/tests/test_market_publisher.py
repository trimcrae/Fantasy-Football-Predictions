"""Exercise publication against a local bare remote, without network or accounts."""
import datetime as dt
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

MODULE_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MODULE_DIR))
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

    def test_polling_window_uses_actual_schedule_including_non_sunday_games(self):
        now = dt.datetime(2026, 12, 3, 22, 0, tzinfo=dt.timezone.utc)
        game = {"status": "scheduled", "kickoff": "2026-12-04T01:15:00Z"}
        self.assertTrue(publisher.active_window({"games": [game]}, now))
        self.assertFalse(publisher.active_window({"games": [dict(game, status="final")]}, now))
        self.assertFalse(publisher.active_window({"games": [game]}, now - dt.timedelta(days=1)))
        self.assertFalse(publisher.active_window({"games": [game]}, now + dt.timedelta(days=1)))


if __name__ == "__main__":
    unittest.main()
