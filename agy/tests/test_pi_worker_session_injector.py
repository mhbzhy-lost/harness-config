"""pi-worker-session-injector.py --record-active-session 单测：python3 -m unittest agy/tests/test_pi_worker_session_injector.py"""

import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
HOOK = REPO_ROOT / "agy" / "hooks" / "pi-worker-session-injector.py"


class RecordActiveSessionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="pi-worker-active-session-test-"))
        self.path = self.tmp / "sub" / "last-active-session.json"
        self.env = {**os.environ, "PI_WORKER_ACTIVE_SESSION_PATH": str(self.path)}

    def run_hook(self, payload):
        proc = subprocess.run(
            [sys.executable, str(HOOK), "--record-active-session"],
            input=json.dumps(payload) if payload is not None else "",
            capture_output=True,
            text=True,
            env=self.env,
            timeout=10,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout or "{}")

    def test_records_conversation_cwd_and_truncated_title(self):
        title = "  请帮我把\n  这个   功能实现一下  " + "x" * 60
        out = self.run_hook({
            "conversationId": "conv-1",
            "cwd": "/work/project-a",
            "workspacePaths": ["/work/other"],
            "lastUserInput": title,
        })
        self.assertEqual(out, {})
        data = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(data["conversationId"], "conv-1")
        self.assertEqual(data["cwd"], "/work/project-a")
        self.assertEqual(len(data["title"]), 48)
        self.assertTrue(data["title"].startswith("请帮我把 这个 功能实现一下"))
        self.assertIsInstance(data["updatedAt"], float)
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.path.parent.stat().st_mode), 0o700)

    def test_cwd_falls_back_to_workspace_paths_and_title_optional(self):
        self.run_hook({"conversationId": "conv-2", "workspacePaths": ["/w/first", "/w/second"]})
        data = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(data["cwd"], "/w/first")
        self.assertIsNone(data["title"])

    def test_fail_open_on_missing_conversation_or_bad_input(self):
        self.assertEqual(self.run_hook({"prompt": "hi"}), {})
        self.assertFalse(self.path.exists())
        self.assertEqual(self.run_hook(None), {})
        self.assertEqual(self.run_hook([1, 2]), {})
        self.assertFalse(self.path.exists())

    def test_fail_open_when_target_unwritable(self):
        blocker = self.tmp / "sub"
        blocker.write_text("not a dir", encoding="utf-8")
        self.assertEqual(self.run_hook({"conversationId": "conv-3"}), {})

    def test_overwrites_atomically_without_leftover_tmp(self):
        self.run_hook({"conversationId": "conv-old"})
        self.run_hook({"conversationId": "conv-new"})
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8"))["conversationId"], "conv-new")
        self.assertEqual([p for p in self.path.parent.iterdir() if p.name != self.path.name], [])


if __name__ == "__main__":
    unittest.main()
