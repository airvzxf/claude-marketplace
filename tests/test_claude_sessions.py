"""Unit tests for plugins/sessions/bin/claude-sessions (stdlib only).

Run from the repository root:  python3 -m unittest discover -s tests -v
"""
import importlib.machinery
import importlib.util
import json
import os
import re
import subprocess
import tempfile
import unicodedata
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "plugins/sessions/bin/claude-sessions"

_loader = importlib.machinery.SourceFileLoader("claude_sessions", str(SCRIPT))
_spec = importlib.util.spec_from_loader("claude_sessions", _loader)
cs = importlib.util.module_from_spec(_spec)
_loader.exec_module(cs)

# PIDs no real process has, so the /proc lookups find nothing.
P = 4_000_000_000


def row(**kw):
    base = {"status": "idle", "current": False, "status_since": 100.0,
            "background": 0, "agents_running": 0, "foreground": 0}
    base.update(kw)
    return base


class ShownStatus(unittest.TestCase):
    def test_known_statuses_pass_through(self):
        for st in ("waiting", "busy", "idle"):
            self.assertEqual(cs.shown_status(row(status=st), 0), st)

    def test_unknown_status_is_background(self):
        self.assertEqual(cs.shown_status(row(status="shell"), 0), "background")

    def test_idle_with_work_is_background(self):
        for key in ("background", "agents_running", "foreground"):
            self.assertEqual(cs.shown_status(row(**{key: 1}), 0), "background", key)

    def test_own_command_makes_current_session_idle(self):
        x = row(status="busy", current=True, status_since=99.0)
        self.assertEqual(cs.shown_status(x, 100.0), "idle")   # within the 2 s slack

    def test_busy_before_the_command_stays_busy(self):
        x = row(status="busy", current=True, status_since=90.0)
        self.assertEqual(cs.shown_status(x, 100.0), "busy")

    def test_other_sessions_and_plain_runs_stay_busy(self):
        self.assertEqual(cs.shown_status(row(status="busy", status_since=100.0), 100.0), "busy")
        self.assertEqual(cs.shown_status(row(status="busy", current=True), 0), "busy")

    def test_self_idle_with_background_work_is_background(self):
        x = row(status="busy", current=True, status_since=100.0, background=1)
        self.assertEqual(cs.shown_status(x, 100.0), "background")


class ProcSummary(unittest.TestCase):
    def setUp(self):
        self.claude = P
        self.table = {
            P: (1, "claude", "0"),
            P + 1: (P, "zsh", "0"),        # a Bash call
            P + 2: (P, "node", "0"),       # a helper (MCP server, LSP, ...)
            P + 3: (P + 1, "sleep", "0"),  # grandchild: not counted on its own
        }
        cs.OWN_CHAIN.clear()

    def tearDown(self):
        cs.OWN_CHAIN.clear()

    def test_busy_shell_is_foreground(self):
        w = cs.proc_summary(self.table, self.claude, set(), busy=True)
        self.assertEqual((w["foreground"], w["background"]), (1, 0))
        self.assertEqual(w["helpers"], ["node"])

    def test_shell_outliving_the_turn_is_background(self):
        w = cs.proc_summary(self.table, self.claude, set(), busy=False)
        self.assertEqual((w["foreground"], w["background"]), (0, 1))
        self.assertEqual(w["background_ids"], [str(P + 1)])

    def test_own_chain_is_skipped(self):
        cs.OWN_CHAIN.add(P + 1)
        w = cs.proc_summary(self.table, self.claude, set(), busy=True)
        self.assertEqual((w["foreground"], w["background"]), (0, 0))

    def test_finished_agent_with_live_task_is_running(self):
        agents = [{"description": "done", "finished": True, "bg_ids": set()},
                  {"description": "waits", "finished": True, "bg_ids": {str(P + 1)}},
                  {"description": "works", "finished": False, "bg_ids": set()}]
        w = cs.work_summary(self.table, self.claude, set(), agents, busy=False)
        self.assertEqual((w["agents"], w["agents_running"]), (3, 2))
        self.assertEqual(w["agents_active"], ["waits", "works"])


class Parsing(unittest.TestCase):
    def test_bg_ids_from_main_and_subagent_transcripts(self):
        data = (b'{"backgroundTaskId":"abc123"}\n'
                b'Command running in background with ID: def456\n')
        self.assertEqual(cs.bg_ids_in(data), {"abc123", "def456"})

    def test_pretty_model(self):
        self.assertEqual(cs.pretty_model("claude-opus-5-5"), "Opus 5.5")
        self.assertEqual(cs.pretty_model("claude-sonnet-5-5[1m]"), "Sonnet 5.5 1M")
        self.assertEqual(cs.pretty_model("claude-haiku-5-5-20260101"), "Haiku 5.5")
        self.assertEqual(cs.pretty_model(None), "-")
        self.assertEqual(cs.pretty_model("other"), "other")

    def test_clip_keeps_display_width(self):
        self.assertEqual(cs.clip("abcdef", 4), "abc…")
        self.assertEqual(cs.dwidth(cs.clip("日本語テキスト", 6)), 5)   # no half wide char
        self.assertEqual(cs.clip_left("/a/b/project", 8), "…project")


def session(**kw):
    base = {"status": "busy", "raw_status": "busy", "waiting_for": None,
            "current": False, "name": "MiniMax M4", "session_id": "2685810d-aaaa",
            "pid": 4057214, "status_since": 100.0, "title": "MiniMax M4",
            "model": "claude-opus-5-5", "effort": "xhigh", "mode": "default",
            "account": "work", "email": None, "owner_mismatch": False,
            "version": "2.1.346", "restart_needed": False, "entrypoint": "cli",
            "kind": "interactive", "foreground": 0, "background": 0,
            "agents": 0, "agents_running": 0, "pr": None, "cwd": "/tmp/p",
            "summary": None, "last_prompt": None}
    base.update(kw)
    return base


class Render(unittest.TestCase):
    def setUp(self):
        self.addCleanup(setattr, cs.C, "on", cs.C.on)

    def first_row(self, x, color=False):
        cs.C.on = color
        data = {"generated": 103.0, "sessions": [x], "active_account": None,
                "newest_installed": None, "update_available": False}
        return cs.render(data, long=False, width=120).splitlines()[2]

    def test_status_comes_after_name_and_title(self):
        line = self.first_row(session())
        self.assertTrue(line.startswith("  ● MiniMax M4 MiniMax M4 busy "), line)
        self.assertTrue(line.endswith("4057214 2685810d   3s"), line)
        self.assertLessEqual(cs.dwidth(line), 120)

    def test_waiting_detail_follows_the_status(self):
        x = session(status="waiting", raw_status="waiting", waiting_for="input needed")
        self.assertIn("◆ MiniMax M4 MiniMax M4 waiting (input needed) ", self.first_row(x))

    def test_dot_and_status_share_the_status_color(self):
        line = self.first_row(session(), color=True)
        self.assertIn("\033[1;32m●\033[0m \033[1mMiniMax M4\033[0m "
                      "\033[36mMiniMax M4\033[0m \033[1;32mbusy\033[0m", line)

    def test_a_long_title_is_cut_before_the_status(self):
        line = self.first_row(session(title="x" * 200))
        self.assertIn("x… busy ", line)
        self.assertLessEqual(cs.dwidth(line), 120)


class Traps(unittest.TestCase):
    """What a box (the agent-box plugin) can leave among its transcripts must not hang the list."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.projects = self.home / ".claude/projects" / re.sub(r"[^A-Za-z0-9]", "-", tmp.name)
        self.agents = self.projects / "box/subagents"
        records = self.home / ".claude/sessions"
        for d in (self.agents, records):
            d.mkdir(parents=True)
        self.record = {"pid": os.getpid(), "sessionId": "box", "cwd": tmp.name}
        self.record_file = records / "1.json"
        self.record_file.write_text(json.dumps(self.record))
        self.transcript, self.meta = self.projects / "box.jsonl", self.agents / "agent-1.meta.json"

    def run_it(self, *args):
        r = subprocess.run(["python3", "-B", str(SCRIPT), "--offline", *args], capture_output=True, text=True,
                           timeout=15, env={"HOME": str(self.home), "PATH": "/usr/bin:/bin", "LC_ALL": "C.UTF-8"})
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout

    def listed(self):
        return json.loads(self.run_it("--json"))["sessions"][0]

    def write(self, **records):
        self.transcript.write_text("".join(json.dumps({"type": k.replace("_", "-"), **v}, separators=(",", ":")) + "\n"
                                           for k, v in records.items()))

    def test_plain_files_are_read(self):
        self.transcript.write_text('{"type":"custom-title","customTitle":"Demo"}\n')
        self.meta.write_text('{"description": "looks"}')
        (self.agents / "agent-1.jsonl").write_text("{}\n")
        x = self.listed()
        self.assertEqual((x["title"], x["agents_active"]), ("Demo", ["looks"]))

    def test_links_pipes_and_huge_files_are_skipped(self):
        def huge(path):
            path.touch()
            os.truncate(path, 1 << 42)   # sparse: it takes no room

        for trap in (self.transcript, self.meta, self.agents / "agent-1.jsonl"):
            for name, plant in {"pipe": os.mkfifo, "link": lambda p: p.symlink_to("/dev/zero"), "huge": huge}.items():
                with self.subTest(name, trap=trap.name):
                    if trap.suffix == ".jsonl" and trap != self.transcript:
                        self.meta.write_text("{}")
                    plant(trap)
                    try:
                        self.assertIsNone(self.listed()["title"])
                    finally:
                        trap.unlink()


    def test_fields_of_another_kind_count_as_missing(self):
        (self.agents / "agent-1.meta.json").write_text('{"description": 5, "model": {}}')
        for odd in (5, [1], {"a": 1}, True):
            with self.subTest(odd):
                self.write(custom_title={"customTitle": odd}, last_prompt={"lastPrompt": odd}, api_request={"params": odd},
                           session_owner={"accountUuid": odd}, permission_mode={"permissionMode": odd}, pr_link={"prNumber": str(odd)})
                x = self.listed()
                self.assertEqual([x[k] for k in ("title", "last_prompt", "model", "mode", "pr")], [None] * 5)
                self.run_it("--long")
        self.write(api_request={"params": {"model": odd, "output_config": 5}})
        self.assertIsNone(self.listed()["model"])
        self.transcript.write_text('{"type":"custom-title","customTitle":' + "[" * 100_000 + "\n")
        self.assertIsNone(self.listed()["title"])

    def test_nothing_it_shows_can_drive_the_terminal(self):
        bad = "a\x1b]0;x\x07\x9b2J\u202eb\nc\ud800"
        self.record_file.write_text(json.dumps({**self.record, "cwd": "/x/y\n  z"}))
        for form in ("--long", "--short"):
            self.assertIn("y z", self.run_it(form))
        self.write(api_request={"params": {"model": "x" * 100_000}})
        self.record_file.write_text(json.dumps(self.record))
        self.assertLess(len(self.run_it()), 2000)
        self.write(custom_title={"customTitle": bad}, last_prompt={"lastPrompt": bad}, permission_mode={"permissionMode": bad},
                   api_request={"params": {"model": bad, "output_config": {"effort": bad}}})
        self.record_file.write_text(json.dumps({**self.record, **dict.fromkeys(
            ("name", "status", "waitingFor", "kind", "entrypoint"), bad), "version": "2.²." + bad}))
        clean = "a]0;x2Jb c"
        for args in (["--long"], ["--short"]):
            out = self.run_it(*args)
            self.assertIn(clean, out)
            self.assertEqual([c for c in out if c != "\n" and unicodedata.category(c) in ("Cc", "Cf", "Cs")], [])
            self.assertNotIn("\nc", out)
        self.assertEqual(self.listed()["name"], clean)


class Version(unittest.TestCase):
    def test_script_version_matches_plugin_manifest(self):
        manifest = json.loads((ROOT / "plugins/sessions/.claude-plugin/plugin.json").read_text())
        self.assertEqual(cs.VERSION, manifest["version"])


if __name__ == "__main__":
    unittest.main()
