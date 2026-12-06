from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest


class PublishTests(unittest.TestCase):
    def test_replaces_only_the_data_head_and_preserves_unchanged_blobs(self):
        with TemporaryDirectory() as scratch:
            root = Path(scratch)
            remote, data = root / "bare.git", root / "data"
            data.mkdir()
            (data / "episodes").mkdir()
            (data / "episodes" / "2026-12-06.jsonl.gz").write_bytes(b"daily archive")
            for file in ("meta", "scorecard", "levels_latest"):
                (data / f"{file}.json").write_text("{}")
            (data / "must-not-publish.db").write_bytes(b"private fixture")
            def git(*args):
                return subprocess.check_output(["git", *args], text=True, stderr=subprocess.DEVNULL).strip()
            git("init", "--bare", str(remote))
            script = Path(__file__).resolve().parents[1] / "publish.sh"
            cmd = [str(script), str(data), str(remote), "data"]
            subprocess.run(cmd, check=True, capture_output=True)
            path = "data:episodes/2026-12-06.jsonl.gz"
            old_blob = git("--git-dir", str(remote), "rev-parse", path)
            (data / "meta.json").write_text('{"updated":true}')
            subprocess.run(cmd, check=True, capture_output=True)
            self.assertEqual(git("--git-dir", str(remote), "rev-list", "--count", "data"), "1")
            self.assertEqual(git("--git-dir", str(remote), "rev-parse", path), old_blob)
            self.assertNotIn("private", git("--git-dir", str(remote), "ls-tree", "-r", "data"))
            self.assertEqual(git("--git-dir", str(remote), "show", "data:meta.json"), '{"updated":true}')
