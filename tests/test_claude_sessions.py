"""Unit tests for plugins/sessions/bin/claude-sessions (stdlib only).

Run from the repository root:  python3 -m unittest discover -s tests -v
"""
import importlib.machinery
import importlib.util
import io
import json
import os
import pty
import re
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time
import unicodedata
import unittest
from pathlib import Path
from unittest import mock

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

    def test_a_part_of_a_version_with_too_many_digits_counts_as_0(self):
        for digits in (101, 5000):
            self.assertEqual(cs.vkey("9" * digits + ".2-3"), (0, 2, 3))
        self.assertEqual(cs.vkey("20261225103000." + "9" * 40), (20261225103000, 10 ** 40 - 1))    # a date, a commit id

    def test_a_field_added_later_has_no_control_character(self):
        every = "".join(map(chr, range(0x100)))
        left = "".join(c for c in every if unicodedata.category(c) != "Cc")
        self.assertEqual(cs.clean({"new\x9b": [{"x": every, "n": 5, "none": None}], "pair": (every, 1), "session_id": every, "plugins": {every: every},
                                   "plugins_held": {every: [every]}}),
                         {"new": [{"x": "\t\n" + left, "n": 5, "none": None}], "pair": ["\t\n" + left, 1], "session_id": left, "plugins": {left: left},
                          "plugins_held": {left: [left]}})

    def test_clip_keeps_display_width(self):
        self.assertEqual(cs.clip("abcdef", 4), "abc…")
        self.assertEqual(cs.dwidth(cs.clip("日本語テキスト", 6)), 5)   # no half wide char
        self.assertEqual(cs.clip_left("/a/b/project", 8), "…project")


def session(**kw):
    base = {"status": "busy", "raw_status": "busy", "waiting_for": None,
            "current": False, "name": "MiniMax M4", "name_source": "user", "session_id": "2685810d-aaaa",
            "pid": 4057214, "status_since": 100.0, "title": "MiniMax M4", "project": "minimax-m4",
            "model": "claude-opus-5-5", "effort": "xhigh", "mode": "default",
            "account": "work", "email": None, "owner_mismatch": False,
            "version": "2.1.346", "restart_needed": False, "entrypoint": "cli",
            "kind": "interactive", "foreground": 0, "background": 0,
            "agents": 0, "agents_running": 0, "pr": None, "cwd": "/tmp/p",
            "summary": None, "last_prompt": None, "plugins": {}, "plugins_held": {}}
    base.update(kw)
    return base


class Render(unittest.TestCase):
    def setUp(self):
        self.addCleanup(setattr, cs.C, "on", cs.C.on)

    # Each thing pending: what the session has then, its sign without color, and its color.
    OLD_CLAUDE = {"restart_needed": True}
    OLD_PLUGIN = {"plugins": {"handoff@m": "0.5.0"}}
    HELD_PLUGIN = {"plugins": {"handoff@m": "0.7.0"}, "plugins_held": {"handoff@m": ["0.5.0"]}}
    OTHER_ACCOUNT = {"owner_mismatch": True}
    PENDING = ((OLD_CLAUDE, "⟳v", "1;33"), (OLD_PLUGIN, "⟳p", "1;38;5;141"), (HELD_PLUGIN, "⟳p*", "38;5;97"),
               (OTHER_ACCOUNT, "⚠", "1;31"))

    def lines(self, *sessions, color=False, short=False, width=120, long=False):
        cs.C.on = color
        data = {"generated": 103.0, "sessions": sessions, "active_account": None,
                "newest_installed": None, "update_available": False, "plugins": {"handoff@m": "0.7.0"}}
        return cs.render(data, long=long, width=width, short=short).splitlines()

    def first_row(self, x, short=False, **kw):
        return self.lines(x, short=short, **kw)[-1 if short else -2]    # a narrow terminal gives the header more than one

    def test_the_rows_follow_the_header_in_every_form(self):
        for form in ({}, {"long": True}, {"short": True}):
            self.assertTrue(self.lines(session(), **form)[1].startswith("  ● minimax-m4 · "), form)

    def test_folder_then_name_then_status(self):
        line = self.first_row(session())
        self.assertTrue(line.startswith("  ● minimax-m4 · MiniMax M4 busy "), line)
        self.assertTrue(line.endswith("4057214 2685810d   3s"), line)
        self.assertEqual(cs.dwidth(line), 119)

    def test_short_row_is_folder_name_and_age(self):
        line = self.first_row(session(), short=True)
        self.assertRegex(line, r"^  ● minimax-m4 · MiniMax M4 +3s$")
        self.assertEqual(cs.dwidth(line), 119)
        self.assertIn("\033[38;5;250mminimax-m4\033[0m · \033[1mMiniMax M4\033[0m",
                      self.first_row(session(), color=True, short=True))

    def test_ages_line_up_whatever_the_pid(self):
        self.assertEqual({cs.dwidth(self.first_row(session(pid=pid))) for pid in (7, 86401, 4057214)}, {119})

    def test_the_name_is_yours_then_the_title_then_the_alias(self):
        alias = {"name": "minimax-m4-3f", "name_source": "derived"}
        for x, name in ((session(title="Old title"), "MiniMax M4"), (session(**alias, title="A title"), "A title"),
                        (session(**alias, title=None), "minimax-m4-3f"), (session(name=None, title=" "), "2685810d"),
                        (session(name="minimax-m4-3f", name_source=None, title="A title"), "A title"),
                        (session(name="minimax-m4 (box srt-12)", name_source="user", title="A title"), "minimax-m4 (box srt-12)"),
                        (session(name="minimax-m4"), "minimax-m4")):
            self.assertIn(f"minimax-m4 · {name} ", self.first_row(x, short=True))

    def test_a_narrow_terminal_keeps_a_part_of_both(self):
        x = session(project="assembly-from-the-ground-up-x86-64", name="Assembly 64 bits")
        for short, cut in ((True, "assembly-from-the-ground-up-x86-64 · Assembly 64 b… "), (False, "assembly-fro… · Assembly 64… busy ")):
            line = self.first_row(x, short=short, width=60)
            self.assertIn(f"● {cut}", line)
            self.assertLessEqual(cs.dwidth(line), 60)

    def test_waiting_detail_follows_the_status(self):
        x = session(status="waiting", raw_status="waiting", waiting_for="input needed")
        self.assertIn("◆ minimax-m4 · MiniMax M4 waiting (input needed) ", self.first_row(x))

    def test_dot_and_status_share_the_status_color(self):
        line = self.first_row(session(), color=True)
        self.assertIn("\033[1;32m●\033[0m \033[36mminimax-m4\033[0m "
                      "\033[1mMiniMax M4\033[0m \033[1;32mbusy\033[0m", line)

    def test_a_long_name_is_cut_before_the_status(self):
        line = self.first_row(session(name="x" * 200))
        self.assertIn("x… busy ", line)
        self.assertEqual(cs.dwidth(line), 119)    # the ages stay in one column

    def test_a_sign_after_the_dot_for_each_thing_pending(self):
        for why, sign, code in self.PENDING:
            with self.subTest(why):
                line = self.first_row(session(**why), short=True)
                self.assertRegex(line, rf"^  ● {re.escape(sign)} minimax-m4 · MiniMax M4 +3s$")
                self.assertEqual(cs.dwidth(line), 119)
                for short, folder in ((True, "38;5;250"), (False, "36")):    # the same in every form with a row per session
                    self.assertIn(f"\033[1;32m●\033[0m \033[{code}m{sign[0]}\033[0m \033[{folder}mminimax-m4\033[0m",
                                  self.first_row(session(**why), color=True, short=short))

    def test_signs_keep_one_order_and_none_hides_another(self):
        x = session(**self.OLD_CLAUDE, **self.HELD_PLUGIN, **self.OTHER_ACCOUNT)
        for short in (True, False):
            self.assertIn("  ● ⟳v ⟳p* ⚠ minimax-m4 · ", self.first_row(x, short=short))
            self.assertIn("\033[1;33m⟳\033[0m \033[38;5;97m⟳\033[0m \033[1;31m⚠\033[0m ", self.first_row(x, color=True, short=short))
        # Of two plugins, one that still runs its old version wins over one reloaded.
        both = {"plugins": {"handoff@m": "0.6.0"}, "plugins_held": {"handoff@m": ["0.5.0"]}}
        self.assertIn("\033[1;38;5;141m⟳\033[0m ", self.first_row(session(**both), color=True, short=True))

    def test_a_row_with_nothing_pending_has_no_sign_nor_its_blank(self):
        x = session(plugins={"handoff@m": "0.7.0"})
        self.assertRegex(self.first_row(x, short=True), r"^  ● minimax-m4 · MiniMax M4 +3s$")
        self.assertIn("\033[1;32m●\033[0m \033[38;5;250mminimax-m4\033[0m · ", self.first_row(x, color=True, short=True))

    def test_the_signs_take_their_room_from_the_names(self):
        everything = ({**self.OLD_CLAUDE, **self.OLD_PLUGIN, **self.OTHER_ACCOUNT}, "⟳v ⟳p ⚠")
        for project, name in (("minimax-m4", "x" * 200), ("p" * 200, "MiniMax M4"), ("p" * 200, "日本語" * 40)):
            for why, sign in (*(p[:2] for p in self.PENDING), everything):
                for width in range(40, 121):
                    with self.subTest(project=project[:10], name=name[:10], why=why, width=width):
                        line = self.first_row(session(project=project, name=name, **why), short=True, width=width)
                        self.assertTrue(line.startswith(f"  ● {sign} ") and line.endswith("  3s"), line)
                        self.assertIn("…", line)
                        self.assertEqual(cs.dwidth(line), width - 1)

    def test_the_header_counts_each_sign_in_every_form(self):
        now, claude, plugin, held, other = (session(**why) for why in ({}, *(p[0] for p in self.PENDING)))
        for ss, notes in (((now, claude, plugin, held, other), [("1;33", "⟳ 1 version restart"), ("1;38;5;141", "⟳ 2 plugin restarts"),
                                                                ("1;31", "⚠ 1 started on another account")]),
                          ((claude, claude, held), [("1;33", "⟳ 2 version restarts"), ("38;5;97", "⟳ 1 plugin restart")]),
                          ((other, now, other), [("1;31", "⚠ 2 started on another account")]), ((now, now), [])):
            for form in ({}, {"long": True}, {"short": True}):
                with self.subTest(notes=notes, **form):
                    self.assertEqual(self.lines(*ss, color=True, **form)[0].split(" · ")[3:],
                                     [f"\033[{code}m{note}\033[0m" for code, note in notes])
        self.assertIn(" · ⟳v 1 version restart · ⟳p 2 plugin restarts · ⚠ 1 started on another account", self.lines(claude, plugin, held, other)[0])

    def test_a_header_that_does_not_fit_puts_the_notes_below(self):
        ss = [session(**why) for why, *_ in self.PENDING]
        self.assertEqual(self.lines(*ss, short=True, width=90)[:2], [
            "Claude sessions · 4 open · 4 busy",
            "  ⟳v 1 version restart · ⟳p 2 plugin restarts · ⚠ 1 started on another account"])
        for width in range(40, 121):
            head = self.lines(*ss, width=width)[:-2 * len(ss)]
            self.assertLessEqual(max(map(cs.dwidth, head)), width)
            self.assertEqual(" · ".join(x.strip() for x in head), self.lines(*ss)[0])

    def test_the_second_line_tells_what_each_sign_is_about(self):
        for why, code, detail in ((self.OLD_CLAUDE, "1;33", "⟳ 2.1.346"), (self.OLD_PLUGIN, "1;38;5;141", "⟳ 1 plugin"),
                                  (self.HELD_PLUGIN, "38;5;97", "⟳ 1 plugin"), (self.OTHER_ACCOUNT, "1;31", "⚠ work"),
                                  ({"plugins": {"handoff@m": "0.5.0", "gone@m": "1.0.0"}}, "1;38;5;141", "⟳ 2 plugins")):
            for long in (False, True):
                self.assertIn(f" · \033[{code}m{detail}\033[0m", self.lines(session(**why), color=True, long=long)[2])
                self.assertIn(f" · {detail}", self.lines(session(**why), long=long)[2])
        self.assertTrue(self.lines(session(plugins={"handoff@m": "0.7.0"}))[2].endswith(" · work · 2.1.346"))

    # How the list and -s draw a folder and a name: of a session in a box, and of any other.
    BOX = {False: "\033[38;5;94m{}\033[0m \033[38;5;137m{}\033[0m",
           True: "\033[38;5;94m{}\033[0m\033[38;5;94m · \033[0m\033[38;5;137m{}\033[0m"}
    MAIN = {False: "\033[36m{}\033[0m \033[1m{}\033[0m", True: "\033[38;5;250m{}\033[0m · \033[1m{}\033[0m"}

    def test_the_first_row_of_a_box_is_brown(self):
        for name in ("Fix it (box srt-3883992)", "Fix it (box podman-123)"):
            for short, status, right in ((False, " \033[1;32mbusy\033[0m", "\033[90m4057214 2685810d   3s\033[0m"),
                                         (True, "", "\033[90m 3s\033[0m")):
                with self.subTest(name, short=short):
                    left = "  \033[1;32m●\033[0m " + self.BOX[short].format("minimax-m4", name) + status
                    self.assertEqual(self.first_row(session(name=name), color=True, short=short),
                                     left + " " * (119 - cs.dwidth(left + right)) + right)

    def test_the_second_line_of_a_box_is_brown_but_for_what_has_a_color(self):
        x = session(name="Fix it (box srt-12)", mode="plan", entrypoint="sdk-cli", foreground=1, agents=2, pr=7, summary="All of it")
        dot = "\033[38;5;137m · \033[0m"
        line = "    \033[38;5;94m/tmp/p\033[0m" + dot + dot.join((
            "\033[38;5;137mOpus 5.5 xhigh\033[0m", "\033[38;5;137mplan\033[0m", "\033[38;5;137mwork\033[0m",
            "\033[38;5;137m2.1.346\033[0m", "\033[38;5;137mheadless\033[0m", "\033[32mrunning cmd\033[0m",
            "\033[38;5;137magents 2\033[0m", "\033[35mPR #7\033[0m"))
        self.assertEqual(self.lines(x, color=True)[2:], [line])
        self.assertEqual(self.lines(x, color=True, long=True)[2:], [line, "    \033[90mAll of it\033[0m"])
        self.assertIn(" · \033[35mheadless\033[0m · ", self.lines({**x, "name": "Fix it"}, color=True)[2])    # not of a box

    def test_a_box_whose_row_shows_the_title_is_brown_too(self):
        for source in ("derived", None):
            x = session(name="minimax-m4-3f (box srt-12)", name_source=source, title="A title")
            for short, brown in self.BOX.items():
                with self.subTest(source, short=short):
                    self.assertIn(brown.format("minimax-m4", "A title"), self.first_row(x, color=True, short=short))

    def test_what_has_a_color_keeps_it_in_a_box(self):
        box = {"name": "Fix it (box srt-12)", "current": True}
        for why, _, code in self.PENDING:
            for short, brown in self.BOX.items():
                with self.subTest(why, short=short):
                    self.assertIn(f"\033[1;35m▶\033[0m \033[1;32m●\033[0m \033[{code}m{'⚠' if code == '1;31' else '⟳'}\033[0m "
                                  + brown.format("minimax-m4", box["name"]), self.first_row(session(**box, **why), color=True, short=short))
            self.assertIn(f"\033[38;5;137m · \033[0m\033[{code}m", self.lines(session(**box, **why), color=True)[2])
        x = session(**box, status="waiting", raw_status="waiting", waiting_for="input needed")
        self.assertIn("\033[1;33m◆\033[0m " + self.BOX[False].format("minimax-m4", box["name"])
                      + " \033[1;33mwaiting (input needed)\033[0m ", self.first_row(x, color=True))

    def test_only_the_end_of_the_name_tells_a_box(self):
        for name in ("x (box srt-12) y", "box srt-12", "x (box srt-)", None):
            x = session(name=name, title="A title")
            for short, normal in self.MAIN.items():
                with self.subTest(name, short=short):
                    self.assertIn(normal.format("minimax-m4", name or "A title"), self.first_row(x, color=True, short=short))
            self.assertEqual(self.lines(x, color=True)[2], "    \033[38;5;250m/tmp/p\033[0m · Opus 5.5 xhigh · work · 2.1.346")

    def test_without_color_a_box_is_as_any_other(self):
        x = session(name="Fix it (box srt-12)", foreground=1)
        self.assertRegex(self.first_row(x, short=True), r"^  ● minimax-m4 · Fix it \(box srt-12\) +3s$")
        self.assertRegex(self.first_row(x), r"^  ● minimax-m4 · Fix it \(box srt-12\) busy +4057214 2685810d   3s$")
        self.assertEqual(self.lines(x)[2], "    /tmp/p · Opus 5.5 xhigh · work · 2.1.346 · running cmd")
        for width in range(30, 121):    # nor does the color move a cut
            plain, brown = (self.first_row(x, short=True, width=width, color=color) for color in (False, True))
            self.assertEqual(cs.ANSI_RE.sub("", brown), plain)
        for width in range(60, 121):    # in the list, the color takes the place of the dot between the two
            for name in (x["name"], "Fix it", "y" * 99 + x["name"]):
                self.assertEqual(cs.dwidth(self.first_row(session(name=name), width=width, color=True)), width - 1, (name, width))


class UsageLine(unittest.TestCase):
    """The same words, rounding and rules as plugins/usage-line/hooks/format.ts."""
    NOW = 1_800_000_000.0

    def line(self, five=None, seven=None, age=None, color=False, width=120, account="work"):
        """five and seven: the percentage of a window, and how long until its reset."""
        self.addCleanup(setattr, cs.C, "on", cs.C.on)
        cs.C.on = color
        windows = {kind: {"percent": w[0], "resets_at": None if w[1] is None else self.NOW + w[1]}
                   for kind, w in (("five_hour", five), ("seven_day", seven)) if w}
        usage = {"read_at": None if age is None else self.NOW - age, "windows": windows} if windows else None
        return cs.draw({"generated": self.NOW, "active_account": account, "usage": usage}, "usage", width)

    def test_both_windows_and_the_age(self):
        both = {"five": (64, 1249), "seven": (92, 360_300), "age": 401}
        self.assertEqual(self.line(**both), "Claude sessions · work · Usage: H 64% (20m 49s) | W 92% (4d 4h) | 6m 41s ago")
        self.assertEqual(self.line(**both, width=60), "Claude sessions · work\n  Usage: H 64% (20m 49s) | W 92% (4d 4h) | 6m 41s ago")
        bar = "\033[38;5;248m | \033[0m"
        self.assertEqual(self.line(**both, color=True), (
            "\033[1mClaude sessions\033[0m · \033[1;36mwork\033[0m · Usage: "
            f"\033[38;5;138mH\033[0m \033[38;5;180m64%\033[0m \033[38;5;248m(20m 49s)\033[0m{bar}"
            f"\033[38;5;138mW\033[0m \033[38;5;167m92%\033[0m \033[38;5;248m(4d 4h)\033[0m{bar}"
            "\033[97m6m 41s\033[0m\033[38;5;138m ago\033[0m"))

    def test_it_breaks_at_the_same_width_whatever_the_times(self):
        short, widest = ({"five": (64, t), "seven": (92, t), "age": t} for t in (9, 3599))
        fits = cs.dwidth(self.line(**widest))
        for width in range(30, fits + 9):
            self.assertEqual(*(self.line(**x, width=width).count("\n") for x in (short, widest)), width)
        self.assertEqual(self.line(**short, width=fits), "Claude sessions · work · Usage: H 64% (9s) | W 92% (9s) | 9s ago")
        self.assertEqual(self.line(**short, width=fits - 1), "Claude sessions · work\n  Usage: H 64% (9s) | W 92% (9s) | 9s ago")

    def test_the_color_of_each_threshold(self):
        for percent, code, shown in ((49, 97, 49), (49.5, 97, 50), (50, "38;5;180", 50), (75, "38;5;173", 75),
                                     (89.5, "38;5;173", 90), (90, "38;5;167", 90)):
            self.assertIn(f" \033[{code}m{shown}%\033[0m ", self.line((percent, 60), color=True))

    def test_what_is_not_known_or_not_open(self):
        for windows, shown in ((((64, 0), (92, 59)), "H N/A | W 92% (59s)"),    # past its reset
                               (((0, None), (12, None)), "H N/A | W 12%"),        # no reset: open only when used
                               ((None, (0, 86_400)), "W 0% (1d 0h)"), (((66.5, 32_340),), "H 67% (8h 59m)"), ((), "unknown")):
            self.assertEqual(self.line(*windows), f"Claude sessions · work · Usage: {shown}")
        self.assertEqual(self.line(account=None), "Claude sessions · Usage: unknown")
        self.assertIn("H\033[0m \033[38;5;248mN/A\033[0m", self.line((64, -1), color=True))


class UsageSources(unittest.TestCase):
    AT, RESET = 1_798_134_076, "2026-12-24T17:50:00.000Z"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.store = self.home / ".claude/plugins/store"
        self.store.mkdir(parents=True)
        (self.home / ".claude/sessions").mkdir()

    def kept(self, percent, at=AT, market="m", account="a-1"):
        """What usage-line keeps."""
        limits = [{"kind": "five_hour", "percentUsed": percent, "resetsAt": self.RESET, "readAt": 5}]
        (self.store / f"usage-line_{market}-0a1b.json").write_text(json.dumps({f"usage:{account}": {"limits": limits, "readAt": at * 1000}}))

    def cached(self, percent, at=AT, account="a-1"):
        """What Claude Code keeps."""
        return {"cachedUsageUtilization": {"accountUuid": account, "fetchedAtMs": at * 1000, "utilization": {
            "five_hour": {"utilization": percent, "resets_at": "2026-12-24T17:50:00+00:00"}, "seven_day_opus": None}}}

    def usage(self, state=None, account="a-1"):
        with mock.patch.object(cs, "PLUGINS_DIR", self.store.parent):
            return cs.account_usage(state or {}, account)

    def percent(self, *args):
        return (self.usage(*args) or {"windows": {"five_hour": {"percent": None}}})["windows"]["five_hour"]["percent"]

    def test_the_newest_reading_of_this_account(self):
        self.assertIsNone(self.usage())
        same = {"read_at": self.AT, "windows": {"five_hour": {"percent": 77, "resets_at": 1_798_134_600}}}
        self.assertEqual(self.usage(self.cached(77)), same)                # without usage-line
        self.assertIsNone(self.usage(self.cached(77, account="b-2")))
        self.kept(12, account="b-2")
        self.kept(99, at=self.AT + 9, market="inline")                     # a copy under test
        self.assertEqual(self.percent(self.cached(77)), 77)
        self.kept(77)
        self.assertEqual(self.usage(), same)
        self.assertEqual(self.percent(self.cached(50, at=self.AT - 9)), 77)
        self.assertEqual(self.percent(self.cached(50, at=self.AT + 9)), 50)
        self.kept(88, at=self.AT + 5, market="other")
        self.assertEqual(self.percent(), 88)
        undated = self.cached(50)
        del undated["cachedUsageUtilization"]["fetchedAtMs"]
        self.assertEqual(self.percent(undated), 88)
        self.assertIsNone(self.usage(self.cached(50), None))               # nobody signed in

    def test_what_is_of_another_kind_counts_as_missing(self):
        f = self.store / "usage-line_m-0a1b.json"
        odd = (None, True, 5, "x", [], [5], {}, {"a": 1}, float("nan"), 10 ** 400)
        for x in odd:
            with self.subTest(str(x)[:9]):
                for value in (x, {"usage:a-1": x}, {"usage:a-1": {"limits": x, "readAt": 5}}, {"usage:a-1": {"limits": [x, {"kind": x}]}}):
                    f.write_text(json.dumps(value))
                    self.assertIsNone(self.usage({"cachedUsageUtilization": x}))
                    self.assertIsNone(self.usage({"cachedUsageUtilization": {"accountUuid": "a-1", "utilization": x}}))
                f.write_text(json.dumps({"usage:a-1": {"readAt": None if x == 5 else x, "limits": [
                    {"kind": "five_hour", "percentUsed": 66, "resetsAt": x}, {"kind": "seven_day", "percentUsed": None if x == 5 else x}]}}))
                self.assertEqual(self.usage(), {"read_at": None, "windows": {"five_hour": {"percent": 66, "resets_at": None}}})
        for date in ("2026-13-45T00:00:00Z", "0001-01-01T00:00:00", "9999-12-31T23:59:59-23:59", ""):
            self.assertIn(type(cs.epoch(date)), (float, type(None)))
        f.write_text("{")
        self.assertIsNone(self.usage())

    def test_the_option(self):
        def run(*args):
            r = subprocess.run(["python3", "-B", str(SCRIPT), "--offline", *args], capture_output=True, text=True, timeout=15,
                               env={"HOME": str(self.home), "PATH": "/usr/bin:/bin", "LC_ALL": "C.UTF-8"})
            return r.stdout if r.returncode == 0 else r.returncode

        (self.home / ".claude.json").write_text(json.dumps({"oauthAccount": {"accountUuid": "a-1", "displayName": "work"}}))
        self.assertEqual(run("-u"), "Claude sessions · work · Usage: unknown\n")
        self.assertIsNone(json.loads(run("--json"))["usage"])
        self.kept(66.5, at=int(time.time()) - 7300)
        line = run("--usage")
        self.assertRegex(line, r"^Claude sessions · work · Usage: H (67% \(.+\)|N/A) \| 2h 1m ago\n$")
        self.assertEqual(json.loads(run("-u", "--json"))["usage"]["windows"], {"five_hour": {"percent": 66.5, "resets_at": 1_798_134_600}})
        self.assertIn("─\nClaude sessions · work · Usage: H ", run("--views", "list,usage"))
        for other in (["-s"], ["-l"], ["-p"], ["-o"], ["--views", "list"]):
            self.assertEqual(run("-u", *other), 2, other)


class PluginsTable(unittest.TestCase):
    INSTALLED = {"agent-box@m": "0.3.0", "handoff@m": "0.7.0", "usage-line@m": "0.6.1"}

    def setUp(self):
        self.addCleanup(setattr, cs.C, "on", cs.C.on)
        cs.C.on = False

    def rows(self, *versions, installed=INSTALLED, width=120, only_pending=False):
        """The table of a session per tuple: a version with a * is one that runs since a reload.
        Without the column of Claude Code, which has its own test."""
        ss = [session(project=p, name=p.title(), plugins={k: x.rstrip("*") for k, x in zip(installed, v)},
                      plugins_held={k: ["0.0.9"] for k, x in zip(installed, v) if x.endswith("*")})
              for p, v in zip(("ubithings", "ferrumland", "quiztractor"), versions)]
        return cs.render_plugins({"sessions": ss, "plugins": installed, "newest_installed": "2.1.346"}, width, only_pending).splitlines()

    def test_a_row_per_session_and_a_column_per_plugin(self):
        self.assertEqual(self.rows(("0.3.0", "0.7.0", "0.6.1"), ("0.3.0", "0.5.0", "0.6.1"), ("0.2.1", "0.0.1")), [
            "| Session                   | claude  | agent-box | handoff | usage-line |",
            "| ------------------------- | ------- | --------- | ------- | ---------- |",
            "|                           | 2.1.346 | 0.3.0     | 0.7.0   | 0.6.1      |",
            "| ubithings · Ubithings     | 2.1.346 | 0.3.0     | 0.7.0   | 0.6.1      |",
            "| ferrumland · Ferrumland   | 2.1.346 | 0.3.0     | 0.5.0 ⟳ | 0.6.1      |",
            "| quiztractor · Quiztractor | 2.1.346 | 0.2.1 ⟳   | 0.0.1 ⟳ | -          |"])

    def test_the_column_of_claude_code(self):
        now, old = session(name="Now", version="2.1.347"), session(name="Old", restart_needed=True, version=None)
        data = {"sessions": [now, old], "plugins": {"handoff@m": "0.7.0"}, "newest_installed": "2.1.347"}
        self.assertEqual(cs.render_plugins(data, 120).splitlines()[2:], [
            "|                  | 2.1.347 | 0.7.0   |", "| minimax-m4 · Now | 2.1.347 | -       |", "| minimax-m4 · Old | - ⟳     | -       |"])
        old["version"] = "2.1.346"      # an older Claude Code is enough for -o, with no column of a plugin
        self.assertEqual(cs.draw(data, "outdated", 120).splitlines(), [
            "| Session          | claude    |", "| ---------------- | --------- |", "|                  | 2.1.347   |", "| minimax-m4 · Old | 2.1.346 ⟳ |"])
        self.assertEqual([cs.outdated(x, data["plugins"]) for x in (now, old)], [False, True])    # what -o --json keeps
        cs.C.on = True
        self.assertIn("\033[1;33m2.1.346\033[0m", cs.draw(data, "outdated", 120).splitlines()[-1])
        self.assertIn("\033[90m2.1.347\033[0m", cs.draw(data, "plugins", 120).splitlines()[3])

    def test_a_star_and_a_legend_for_a_session_to_restart(self):
        self.assertEqual(self.rows(("0.3.0*", "0.7.0", "0.6.1"), ("0.3.0", "0.5.0*", "0.6.0")), [
            "| Session                 | claude  | agent-box | handoff   | usage-line |",
            "| ----------------------- | ------- | --------- | --------- | ---------- |",
            "|                         | 2.1.346 | 0.3.0     | 0.7.0     | 0.6.1      |",
            "| ubithings · Ubithings   | 2.1.346 | 0.3.0 *   | 0.7.0     | 0.6.1      |",
            "| ferrumland · Ferrumland | 2.1.346 | 0.3.0     | 0.5.0 * ⟳ | 0.6.0 ⟳    |",
            "",
            "(*) reloaded, not restarted: restart the session to drop the previous version"])

    def test_only_the_pending_columns(self):
        def titles(*versions, **kw):
            rows = self.rows(*versions, only_pending=True, **kw)
            return re.split(r" +\| ?", rows[0])[1:-1]

        now = ("0.3.0", "0.7.0", "0.6.1")
        self.assertEqual(self.rows(now, ("0.3.0", "0.5.0", "0.6.1"), only_pending=True), [
            "| Session                 | handoff |",
            "| ----------------------- | ------- |",
            "|                         | 0.7.0   |",
            "| ubithings · Ubithings   | 0.7.0   |",
            "| ferrumland · Ferrumland | 0.5.0 ⟳ |"])
        self.assertEqual(titles(("0.3.0*", "0.7.0", "0.6.1")), ["agent-box"])
        self.assertEqual(titles(("0.3.0", "0.7.0", "0.6.0"), ("0.3.0*", "0.7.0")), ["agent-box", "usage-line"])
        # Two of one name: the one that is left still tells its marketplace.
        self.assertEqual(titles(("1.0.0", "1.0.0"), installed={"a@x": "1.0.0", "a@y": "2.0.0"}), ["a@y"])

    def test_bright_violet_for_another_version_and_dim_for_a_star_alone(self):
        cs.C.on = True
        head, _, versions, line = self.rows(("0.3.0", "0.5.0", "0.6.1"))
        self.assertIn("\033[38;5;250mubithings\033[0m · \033[1mUbithings\033[0m", line)
        for cell in ("\033[90m0.3.0\033[0m", "\033[1;38;5;141m0.5.0\033[0m", "\033[90m0.6.1\033[0m"):
            self.assertIn(cell, line)
        self.assertIn(" 0.7.0 ", versions)
        self.assertEqual(len({cs.dwidth(x) for x in (head, versions, line)}), 1)
        *_, line, blank, legend = self.rows(("0.3.0*", "0.5.0*", "0.6.1"))
        for cell in ("\033[38;5;97m0.3.0 *\033[0m", "\033[1;38;5;141m0.5.0 *\033[0m", "\033[90m0.6.1\033[0m"):
            self.assertIn(cell, line)
        self.assertEqual((blank, legend), ("", f"\033[90m{cs.HELD}\033[0m"))

    def test_a_narrow_terminal_cuts_names_but_no_version(self):
        for width, title in ((78, "handoff"), (70, "handoff"), (62, "hando…")):
            rows = self.rows(("0.3.0", "0.7.0", "0.6.1"), width=width)
            self.assertEqual({cs.dwidth(x) for x in rows}, {cs.dwidth(rows[0])})
            self.assertLessEqual(cs.dwidth(rows[0]), width)
            self.assertIn(title, rows[0])
            self.assertRegex(rows[3], r"0\.3\.0 .*0\.7\.0 .*0\.6\.1 ")

    def test_columns_that_do_not_fit_go_below(self):
        installed = {f"plugin-{i}@m": "10.0.0" for i in range(7)}
        old = ("9.0.0",) * 7
        for width in (40, 60, 74, 80, 98, 120):
            with self.subTest(width):
                out = self.rows(old, old, installed=installed, width=width)
                self.assertLessEqual(max(map(cs.dwidth, out)), width)
                self.assertEqual(sum(x.count("9.0.0 ⟳") for x in out), 14)
                self.assertEqual(out.count(""), sum(x.startswith("| Session") for x in out) - 1)
        self.assertNotIn("", out)              # 120: one table

    def test_stars_fit_every_width(self):
        for version in ("9.0.0", "10.10.10"):
            row = (version + "*", "1.0.0") * 3
            for only_pending, columns in ((False, 6), (True, 3)):
                for width in range(40, 121):
                    with self.subTest(version, width=width, only_pending=only_pending):
                        out = self.rows(row, row, installed={f"plugin-{i}@m": "1.0.0" for i in range(6)},
                                        width=width, only_pending=only_pending)
                        self.assertLessEqual(max(map(cs.dwidth, out)), width)
                        self.assertEqual(sum(x.count(f" {version} * ⟳ |") for x in out), 6)
                        *tables, legend = "\n".join(out).split("\n\n")
                        self.assertEqual(legend.replace("\n", " "), cs.HELD)    # once, below every table
                        self.assertEqual(sum(x.count("| plug") for x in tables), columns)

    def test_a_plugin_removed_since_and_two_of_one_name(self):
        rows = cs.render_plugins({"newest_installed": None, "plugins": {"a-b@x": "4.0.0", "a@x": "1.0.0", "a@y": "2.0.0"}, "sessions": [
            session(plugins={"a@x": "1.0.0", "gone@x": "3.0.0"})]}, 120).splitlines()
        self.assertEqual([re.split(r" +\| ?", x)[1:-1] for x in (rows[0], rows[2], rows[3])],
                         [["claude", "a@x", "a@y", "a-b", "gone"], ["-", "1.0.0", "2.0.0", "4.0.0", "-"], ["2.1.346", "1.0.0", "-", "-", "3.0.0 ⟳"]])

    def test_nothing_open_or_installed(self):
        self.assertEqual(self.rows()[0], "| Session | claude  | agent-box | handoff | usage-line |")
        self.assertEqual(self.rows(installed={})[0], "| Session | claude  |")


class PluginVersions(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(setattr, cs, "PLUGINS_DIR", cs.PLUGINS_DIR)
        cs.PLUGINS_DIR = Path(tmp.name)
        self.table = {7: (1, "claude", "100"), 8: (1, "claude", "200")}

    def mark(self, version, pid, start, at, plugin="handoff"):
        d = cs.PLUGINS_DIR / "cache/m" / plugin / version / ".in_use"
        d.mkdir(parents=True, exist_ok=True)
        (d / str(pid)).write_text(json.dumps({"pid": pid, "procStart": start}))
        os.utime(d / str(pid), (at, at))

    def test_the_newest_mark_of_a_live_session_tells(self):
        self.mark("0.5.0", 7, "100", 10)
        self.mark("0.10.0", 7, "100", 20)      # /reload-plugins left both
        for at, version in enumerate(("0.9.0", "0.10.0", "0.2.0")):    # two reloads, the last one back to an older one
            self.mark(version, 7, "100", at, plugin="back")
        self.mark("0.5.0", 8, "200", 10)
        self.mark("0.10.0", 8, "199", 20)      # another process had this pid
        self.mark("0.5.0", 9, "300", 10)       # gone
        self.mark("0.5.0", "x", "100", 10)
        self.mark("1.0.0", 8, "200", 10, plugin="lsp")
        self.assertEqual(cs.loaded_plugins(self.table),
                         {7: {"handoff@m": ["0.5.0", "0.10.0"], "back@m": ["0.9.0", "0.10.0", "0.2.0"]},
                          8: {"handoff@m": ["0.5.0"], "lsp@m": ["1.0.0"]}})

    def test_only_the_outdated_sessions(self):
        home = cs.PLUGINS_DIR
        cs.PLUGINS_DIR = home / ".claude/plugins"
        (home / ".claude/sessions").mkdir(parents=True)
        table = cs.proc_table()
        for pid, name, version in ((os.getpid(), "Old one", "0.5.0"), (os.getppid(), "New one", "0.7.0")):
            (home / f".claude/sessions/{pid}.json").write_text(json.dumps(
                {"pid": pid, "sessionId": name, "cwd": "/x/api", "name": name, "nameSource": "user"}))
            self.mark(version, pid, table[pid][2], 10)
            self.mark("1.0.0", pid, table[pid][2], 10, plugin="lsp")

        def run(installed, *args):
            (cs.PLUGINS_DIR / "installed_plugins.json").write_text(json.dumps(
                {"plugins": {"handoff@m": [{"version": installed}], "lsp@m": [{"version": "1.0.0"}]}}))
            return subprocess.run(["python3", "-B", str(SCRIPT), "--offline", *args], capture_output=True, text=True, timeout=15,
                                  env={"HOME": str(home), "PATH": "/usr/bin:/bin", "LC_ALL": "C.UTF-8"})

        both, old = run("0.7.0", "-p").stdout, run("0.7.0", "-o").stdout
        self.assertEqual(["Old one" in both, "New one" in both, "Old one" in old, "New one" in old], [True, True, True, False])
        self.assertIn("| Session       | claude | handoff | lsp   |", both)
        self.assertEqual(old.splitlines()[::3], ["| Session       | handoff |", "| api · Old one | 0.5.0 ⟳ |"])
        self.assertEqual(run("0.7.0", "-p", "-o").stdout, old)
        self.assertEqual([x["name"] for x in json.loads(run("0.7.0", "-o", "--json").stdout)["sessions"]], ["Old one"])

        parent = (os.getppid(), table[os.getppid()][2])
        self.mark("0.6.0", *parent, 5)         # up to date since /reload-plugins
        self.mark("0.9.0", *parent, 4, plugin="lsp")
        old = run("0.7.0", "-o").stdout
        self.assertIn("| api · New one | 0.7.0 * | 1.0.0 * |", old)
        self.assertEqual(old.count(cs.HELD), 1)
        head, *rows = run("0.7.0", "-s").stdout.splitlines()    # one outdated, one reloaded
        self.assertIn(" · ⟳p 2 plugin restarts", head)
        self.assertEqual(sorted(re.findall(r"[●○] (⟳p\*? api · \w+ one) ", "\n".join(rows))), ["⟳p api · Old one", "⟳p* api · New one"])
        self.assertEqual(run("0.7.0", "-p", "-o").stdout, old)
        data = json.loads(run("0.7.0", "-o", "--json").stdout)
        self.assertEqual(data["plugins"], {"handoff@m": "0.7.0", "lsp@m": "1.0.0"})
        self.assertEqual({x["name"]: (x["plugins"]["handoff@m"], x["plugins_held"]) for x in data["sessions"]},
                         {"Old one": ("0.5.0", {}), "New one": ("0.7.0", {"handoff@m": ["0.6.0"], "lsp@m": ["0.9.0"]})})

        (home / f".claude/sessions/{os.getpid()}.json").unlink()
        self.assertIn("New one", run("0.7.0", "-o").stdout)
        for held in ("handoff/0.6.0", "lsp/0.9.0"):    # what /restart does
            (cs.PLUGINS_DIR / f"cache/m/{held}/.in_use/{parent[0]}").unlink()
        self.assertEqual(run("0.7.0", "-o").stdout, "No session has a version or plugin restart pending.\n")
        self.assertEqual(run("0.7.0", "-o", "-s").returncode, 2)

    def test_the_newest_installed_of_every_scope(self):
        def installed(value):
            (cs.PLUGINS_DIR / "installed_plugins.json").write_text(json.dumps(value))
            return cs.installed_plugins()

        self.assertEqual(cs.installed_plugins(), {})    # no file
        self.assertEqual(installed({"plugins": {
            "a@m": [{"version": "0.9.0", "lastUpdated": "2026-12-02"}, {"version": "0.10.0", "lastUpdated": "2026-12-01"}],
            "b@m": [{"version": "fe12ab"}, {"version": "ab12fe", "lastUpdated": "2026-12-02"}],
            "c@m": [{"version": 5}, 5], "d@m": 5}}), {"a@m": "0.10.0", "b@m": "ab12fe"})
        for odd in ([], 5, {"plugins": []}):
            self.assertEqual(installed(odd), {})

    def test_a_version_of_too_many_digits(self):
        (cs.PLUGINS_DIR / "installed_plugins.json").write_text(json.dumps(
            {"plugins": {"a@m": [{"version": "9" * 5000}, {"version": "0.1.0"}], "b@m": [{"version": "1.0.0"}]}}))
        self.assertEqual(cs.installed_plugins(), {"a@m": "0.1.0", "b@m": "1.0.0"})


class ProjectName(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.addCleanup(setattr, cs, "HOME", cs.HOME)
        cs.HOME = self.root / "home"

    def folder(self, path, git=None):
        d = self.root / path
        d.mkdir(parents=True, exist_ok=True)
        if git == "dir":
            (d / ".git").mkdir()
        elif git:
            (d / ".git").write_text(git)
        return str(d)

    def test_outside_a_repository_it_is_the_folder(self):
        self.assertEqual(cs.project_name(self.folder("home/notes/flow")), "flow")
        self.assertEqual([cs.project_name(p) for p in ("/", "")], ["/", "/"])

    def test_inside_a_repository_it_is_its_top(self):
        self.folder("home/api", "dir")
        self.assertEqual(cs.project_name(self.folder("home/api/docs/en")), "api")
        self.assertEqual(cs.project_name(str(self.root / "home/api/gone")), "api")

    def test_a_worktree_is_its_main_repository(self):
        self.folder("home/api", "dir")
        for git in (f"gitdir: {self.root}/home/api/.git/worktrees/fix\n", "gitdir: ../../.git/worktrees/fix\n"):
            self.assertEqual(cs.project_name(self.folder("home/api/.worktree/fix", git)), "api")
        self.assertEqual(cs.project_name(self.folder("home/api-fix/src")), "src")
        self.folder("home/api-fix", f"gitdir: {self.root}/home/api/.git/worktrees/api-fix\n")
        self.assertEqual(cs.project_name(str(self.root / "home/api-fix/src")), "api")

    def test_a_worktree_of_a_bare_repository(self):
        for i, bare in enumerate(("api/.bare", "api.git")):
            self.assertEqual(cs.project_name(self.folder(f"home/w{i}", f"gitdir: {self.root}/home/{bare}/worktrees/w{i}\n")), "api")

    def test_a_relative_folder_is_not_looked_up(self):
        self.folder("home/fix", f"gitdir: {self.root}/home/api/.git/worktrees/fix\n")
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(self.root / "home/fix")
        self.assertEqual([cs.project_name(p) for p in ("", "src")], ["/", "src"])

    def test_a_submodule_is_its_own_folder(self):
        self.folder("home/api", "dir")
        self.assertEqual(cs.project_name(self.folder("home/api/lib", "gitdir: ../.git/modules/lib\n")), "lib")

    def test_a_repository_of_the_whole_home_is_not_a_project(self):
        self.folder("home", "dir")
        self.folder("", "dir")
        self.assertEqual(cs.project_name(self.folder("home/notes")), "notes")
        self.assertEqual(cs.project_name(str(self.root / "home")), "home")

    def test_a_planted_git_file_neither_hangs_nor_drives_the_terminal(self):
        d = self.folder("home/box")
        os.mkfifo(d + "/.git")
        self.assertEqual(cs.project_name(d), "box")
        os.unlink(d + "/.git")
        os.symlink("/dev/zero", d + "/.git")
        self.assertEqual(cs.project_name(d), "box")
        os.unlink(d + "/.git")
        self.folder("home/box", "gitdir: /x/a\x1b[2Jb/.git/worktrees/w\n")
        self.assertEqual(cs.project_name(d), "a[2Jb")
        self.folder("home/box", "gitdir: //worktrees/w\n")
        self.assertEqual(cs.project_name(d), "/")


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


class AccountFiles(unittest.TestCase):
    """~/.claude.json and the saved accounts: what is of another kind there counts as no account.
    And the records of the sessions, where it counts as missing."""
    SAVED = ".local/share/claude-accounts/{}/account.json"
    ODD = (5, True, ["a"], {"a": 1})
    SHAPES = (5, True, "x", ["a"], *({"oauthAccount": x} for x in (5, True, "x", ["a"])),
              *({"oauthAccount": {"accountUuid": x}} for x in ODD))

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        for sid in ("told", "untold"):    # the transcript of the first one tells its account
            self.write(f".claude/sessions/{sid}.json", {"pid": os.getpid(), "sessionId": sid, "cwd": "/x/api"})
        self.write(".claude/projects/-x-api/told.jsonl", {"type": "session-owner", "accountUuid": "a-1"})
        self.write(self.SAVED.format("work"), {"oauthAccount": {"accountUuid": "a-1", "emailAddress": "a@x"}})

    def write(self, path, content):
        path = self.home / path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(content, separators=(",", ":")))

    def shown(self):
        """Every view, and the JSON."""
        def run(*args):
            r = subprocess.run(["python3", "-B", str(SCRIPT), "--offline", *args], capture_output=True, text=True, timeout=15,
                               env={"HOME": str(self.home), "PATH": "/usr/bin:/bin", "LC_ALL": "C.UTF-8"})
            self.assertEqual(r.returncode, 0, r.stderr)
            return r.stdout

        data = json.loads(run("--json"))
        del data["generated"]
        return run("--views", ",".join(cs.VIEWS)), data

    def check(self, path, odd, same):
        """Each odd content of a file shows the same as another one, which it returns."""
        self.write(path, same)
        expected = self.shown()
        for content in odd:
            with self.subTest(path=path, content=content):
                self.write(path, content)
                self.assertEqual(self.shown(), expected)
        return expected[0], expected[1]["active_account"], {x["session_id"]: (x["account"], x["email"]) for x in expected[1]["sessions"]}

    def test_the_account_signed_in(self):
        text, active, found = self.check(".claude.json", self.SHAPES, {})
        self.assertEqual((active, found), (None, {"told": ("work", "a@x"), "untold": (None, None)}))
        self.assertIn("/x/api · - · work · -\n", text)

        ids = {"accountUuid": "b-2"}
        _, active, found = self.check(".claude.json", [{"oauthAccount": {**ids, "emailAddress": x, "displayName": x}} for x in self.ODD],
                                      {"oauthAccount": ids})
        self.assertEqual((active, found["untold"]), (None, (None, None)))

    def test_a_saved_account(self):
        self.write(".claude.json", {"oauthAccount": {"accountUuid": "a-1", "displayName": "Ann"}})
        text, active, found = self.check(self.SAVED.format("bad"), self.SHAPES, {})    # read before "work"
        self.assertEqual((active, found), ("work", dict.fromkeys(("told", "untold"), ("work", "a@x"))))
        self.assertIn(" · account work · ", text)

    def test_the_address_of_a_saved_account(self):
        ids = {"accountUuid": "a-1"}
        _, _, found = self.check(self.SAVED.format("work"), [{"oauthAccount": {**ids, "emailAddress": x}} for x in self.ODD],
                                 {"oauthAccount": ids})
        self.assertEqual(found["told"], ("work", None))

    def test_the_record_of_a_session(self):
        pid = os.getpid()
        wide = "".join(chr(0xFF10 + int(c)) for c in str(pid))    # int() takes these digits too

        def shown(records):
            """With a session for each record, all at once."""
            for i, fields in enumerate(records):
                record = {"pid": pid, "sessionId": f"odd-{i}", "cwd": "/x/api", **fields}
                self.write(f".claude/sessions/odd-{i}.json", {k: v for k, v in record.items() if v is not None})
            return self.shown()

        for fields, odd, shows in (
                (["sessionId"], (7, True, [1], {}, {"a": 1}, "\0", "\x1b\n\x9b"), False),
                (["pid"], ("abc", True, 1.5, float(pid), f" {pid} ", f"+{pid}", f"{pid}\n", wide, [pid], {}, {"a": 1}, "9" * 5000), False),
                (["cwd"], (5, True, 1.5, ["/x/api"], {"a": 1}), True),
                (["statusUpdatedAt", "startedAt"], ("x", "1766600000000", True, [1], {"a": 1}, float("nan"), float("inf"), 10 ** 400), True)):
            with self.subTest(fields):
                expected = shown([dict.fromkeys(fields)] * len(odd))
                self.assertEqual(shown(dict.fromkeys(fields, x) for x in odd), expected)
                self.assertEqual({x["session_id"] for x in expected[1]["sessions"]},
                                 {"told", "untold", *(f"odd-{i}" for i in range(len(odd)) if shows)})
                for f in (self.home / ".claude/sessions").glob("odd-*"):
                    f.unlink()

    def test_the_release_and_the_plugins_installed(self):
        (self.home / ".local/share/claude/versions/1.0.0").mkdir(parents=True)
        path, huge = ".cache/claude-sessions/release.json", "9" * 5000
        cache = {"checked": time.time(), "channel": "latest", "version": "9.9.9"}
        text, *_ = self.check(path, [{**cache, "checked": x} for x in ("x", None, True, [1], {}, float("nan"), 10 ** 400)], cache)
        self.assertEqual(text.count(" · ↑ 9.9.9 available"), 3)
        text, *_ = self.check(path, [[1], "x", 7, True, *({**cache, "version": x} for x in (
            5, [1], {}, "9.9.9\x1b[2J", "9.9.9\n", "9.9", huge + ".9.9"))], {})
        self.assertNotIn("available", text)
        self.check(".claude/plugins/installed_plugins.json", [{"plugins": {"a@m": [{"version": huge}, {"version": "0.1.0"}]}}],
                   {"plugins": {"a@m": [{"version": "0.1.0"}]}})

    def test_only_the_control_characters_of_an_account_go(self):
        saved = self.home / self.SAVED.format("work").removesuffix("/work/account.json")
        folder = saved / "work"
        family = "Zoë  de la Cruz \U0001f468\u200d\U0001f469\u200d\U0001f467"
        for raw, shown in ((family, family), ("A\r\nB\tC", "A B C"), ("A\v\f\x85B  C", "A B  C"), ("\x1b[31mA\x7f\x9b2J\1", "[31mA2J"),
                           ("\1\x9b", None), (" \n ", None)):
            with self.subTest(raw):
                folder = folder.rename(saved / raw)
                texts = {"emailAddress": raw, "displayName": raw}
                self.write(folder / "account.json", {"oauthAccount": {"accountUuid": "a-1", **texts}})
                self.write(".claude.json", {"oauthAccount": {"accountUuid": "b-2", **texts}})
                text, data = self.shown()
                self.assertEqual(data["active_account"], shown)
                self.assertEqual({x["session_id"]: (x["account"], x["email"]) for x in data["sessions"]}, {"told": (shown, shown), "untold": (None, shown)})
                self.assertEqual(text.count(f" · account {shown} · "), 3 if shown else 0)
                self.assertEqual(len(re.findall(f" · (?:⚠ )?{re.escape(shown or '-')} · -\n", text)), 4)    # each session, in two views
                self.write(".claude.json", {"oauthAccount": {"accountUuid": "a-1", "displayName": "Ann"}})
                self.assertEqual(self.shown()[1]["active_account"], shown or "Ann")


class OddText(unittest.TestCase):
    """JSON and the names of folders bring characters that no encoding can write: a "?" at most, and the rest is shown."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.session("told")    # the transcript of this one tells its account
        self.write(".claude/projects/-x-api/told.jsonl", {"type": "session-owner", "accountUuid": "b-2"})

    def write(self, path, content):
        path = self.home / path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content if isinstance(content, str) else json.dumps(content, separators=(",", ":")))

    def session(self, sid, **fields):
        self.write(f".claude/sessions/{sid}.json", {"pid": os.getpid(), "sessionId": sid, "cwd": "/x/api", **fields})

    def run_it(self, *args, encoding="utf-8"):
        r = subprocess.run(["python3", "-B", str(SCRIPT), "--offline", *args], capture_output=True, timeout=15,
                           env={"HOME": str(self.home), "PATH": "/usr/bin:/bin", "LC_ALL": "C.UTF-8", "PYTHONIOENCODING": encoding})
        self.assertEqual(r.returncode, 0, r.stderr.decode())
        return r.stdout.decode(encoding)

    def test_what_is_printed(self):
        self.session("untold")
        self.write(".claude.json", {"oauthAccount": {"accountUuid": "a-1", "displayName": "An\ud800n", "emailAddress": "a\udfff@x"}})
        saved = self.home / ".local/share/claude-accounts"
        self.write(saved / "work/account.json", {"oauthAccount": {"accountUuid": "b-2"}})
        os.rename(saved / "work", os.fsencode(saved / "wo") + b"\xffrk")
        self.write(".claude/plugins/installed_plugins.json", {"plugins": {"pl\ud800ug@m": [{"version": "1.\ud8002"}]}})
        with open("/proc/self/stat") as f:
            start = f.read().rsplit(")", 1)[1].split()[19]
        self.write(f".claude/plugins/cache/m/other/0.9/.in_use/{os.getpid()}", {"procStart": start})
        cache = self.home / ".claude/plugins/cache/m/other"
        os.rename(cache / "0.9", os.fsencode(cache / "0.") + b"\xff9")
        (self.home / ".local/share/claude/versions/1.0.0").mkdir(parents=True)
        self.write(".cache/claude-sessions/release.json", {"checked": time.time(), "channel": "latest", "version": "9.9.9"})

        header, rows, table = ("account An?n", "9.9.9 available"), ("wo?rk", "a?@x"), ("other", "0.?9")
        for encoding in ("utf-8", "ascii"):
            for args, texts in {(): header + rows, ("-l",): header + rows, ("-s",): header, ("-p",): ("pl?ug", "1.?2", *table), ("-o",): table,
                                ("-u",): ("An?n",), ("--views", ",".join(cs.VIEWS)): (*header, *rows, "pl?ug", "1.?2", *table)}.items():
                with self.subTest(args=args, encoding=encoding):
                    out = self.run_it(*args, encoding=encoding)
                    for text in texts:
                        self.assertIn(text, out)
                    if args in (("-p",), ("-o",)):    # one column for each "?"
                        self.assertEqual(len({cs.dwidth(line) for line in out.splitlines()}), 1, out)
            with self.subTest(args="--json", encoding=encoding):
                data = json.loads(self.run_it("--json", encoding=encoding))
                self.assertEqual((data["active_account"], data["released"], data["plugins"]), ("An?n", "9.9.9", {"pl?ug@m": "1.?2"}))
                self.assertEqual({(x["account"], x["email"], x["plugins"]["other@m"]) for x in data["sessions"]},
                                 {("wo?rk", None, "0.?9"), (None, "a?@x", "0.?9")})

    # In a color that the program does not use, so it is never taken for one of its own.
    BAD, LEFT = "\x1b[99m\x07\x7f\x9b2J", "[99m2J"

    def controls(self, out):
        """The control characters of an output, but for the colors and the line breaks of the program."""
        return [c for c in re.sub(r"\033\[(?!99m)[0-9;]+m", "", out) if c != "\n" and unicodedata.category(c) == "Cc"]

    def test_no_control_character_is_printed(self):
        bad, left = self.BAD, self.LEFT
        sid, cwd = f"{bad}\r\n\tid", f"/x/a{bad}\n\tpi"
        self.session("odd", sessionId=sid, cwd=cwd)
        self.write(f".claude/projects/{re.sub('[^A-Za-z0-9]', '-', cwd)}/{sid}.jsonl", '{"type":"ai-title","aiTitle":"Found"}\n')
        self.write(".claude/projects/-x-api/told.jsonl", "".join(json.dumps(x, separators=(",", ":")) + "\n" for x in (
            {"type": "session-owner", "accountUuid": "b-2"}, {"type": "ai-title", "aiTitle": f"T\0{bad}\n\tt"},
            {"type": "last-prompt", "lastPrompt": f"P\0{bad}\n\tp"}, {"type": "system", "subtype": "away_summary", "content": f"S\0{bad}\n\ts"})))
        self.write(".claude.json", {"oauthAccount": {"accountUuid": "a-1", "displayName": f"An\0{bad}n", "emailAddress": f"a\0{bad}@x"}})
        self.write(f".local/share/claude-accounts/wo{bad}rk/account.json", {"oauthAccount": {"accountUuid": "b-2"}})
        plugin, version = f"pl{bad}\n\tug", f"1.{bad}\n\t2"
        self.write(".claude/plugins/installed_plugins.json", {"plugins": {    # two names that become the same one
            f"pl\0{bad}ug@m": [{"version": "0"}], f"{plugin}@m": [{"version": version}]}})
        self.write(f".claude/plugins/cache/m/{plugin}/{version}/.in_use/{os.getpid()}", {"procStart": cs.proc_table()[os.getpid()][2]})
        for name in ("1.0.0", "9.9.9\n"):
            (self.home / ".local/share/claude/versions" / name).mkdir(parents=True)
        self.write(".cache/claude-sessions/release.json", {"checked": time.time(), "channel": "latest", "version": f"9.9.9{bad}"})

        for color in ("never", "always"):
            out = self.run_it("--color", color, "--views", ",".join(cs.VIEWS))
            self.assertEqual(self.controls(out), [], color)
            for shown in (f"{left}id", f"An{left}n", f"a{left}@x", f"wo{left}rk", f"/x/a{left} pi", f"pl{left}ug", f"1.{left}2", "v1.0.0", f"S{left} s"):
                self.assertIn(shown, out, color)
            self.assertNotIn("9.9.9", out)
            self.assertIn("No session has a version or plugin restart pending.", out)    # both sides are cleaned
        out = self.run_it("--json")
        data = json.loads(out)
        self.assertEqual((self.controls(out), re.findall(r"\\[^nt]", out)), ([], []))
        self.assertEqual([data[k] for k in ("newest_installed", "released", "active_account", "plugins")],
                         ["1.0.0", None, f"An{left}n", {f"pl{left}ug@m": f"1.{left}2"}])
        self.assertEqual({x["session_id"]: [x[k] for k in ("cwd", "title", "last_prompt", "summary", "account", "email", "plugins")] for x in data["sessions"]}, {
            "told": ["/x/api", f"T{left}\n\tt", f"P{left}\n\tp", f"S{left}\n\ts", f"wo{left}rk", None, data["plugins"]],
            f"{left}id": [f"/x/a{left}\n\tpi", "Found", None, None, None, f"a{left}@x", data["plugins"]]})

    def test_a_valid_session_shows_as_always(self):
        p = subprocess.Popen(["sleep", "60"])
        self.addCleanup(p.wait)
        self.addCleanup(p.kill)
        at, usual = int(time.time()) - 7300, {"procStart": cs.proc_table()[p.pid][2], "sessionId": "2685810d-aaaa", "cwd": "/x/api/a\tb\nc"}
        self.write(".claude/projects/-x-api-a-b-c/2685810d-aaaa.jsonl", '{"type":"ai-title","aiTitle":"One\\ntwo"}\n'
                   '{"type":"api-request","params":{"model":"claude-opus-5-6","output_config":{"effort":"high"}}}\n')
        self.write(".claude/projects/-x-api-a-b-c/2685810d-aaaa/subagents/agent-1.meta.json", {"description": "Looks\nat it"})
        for name in ("2.1.99", "2.1.347"):
            (self.home / ".local/share/claude/versions" / name).mkdir(parents=True)
        self.write(".cache/claude-sessions/release.json", {"checked": at, "channel": "latest", "version": "2.1.1000"})
        for pid in (p.pid, str(p.pid)):
            self.session("valid", **{**usual, "pid": pid}, name="Fix  it", nameSource="user", kind="interactive", entrypoint="cli", status="busy",
                         statusUpdatedAt=at * 1000 + 500, startedAt=at * 1000, version="2.1.346")
            self.assertEqual(self.run_it().splitlines()[:4], [
                "Claude sessions · 2 open · 1 busy · 1 background · v2.1.347 · offline · ↑ 2.1.1000 available · claude update",
                "  ⟳v 1 version restart",
                f"{'  ● ⟳v a b c · Fix it busy':98}{p.pid:>7} 2685810d   2h",
                "    /x/api/a b c · Opus 5.6 high · - · ⟳ 2.1.346 · agents 1/1 running"])
            data = json.loads(self.run_it("--json"))
            self.assertEqual(next(x for x in data["sessions"] if x["session_id"] != "told"), {
                "pid": p.pid, "session_id": "2685810d-aaaa", "name": "Fix it", "name_source": "user", "title": "One\ntwo", "project": "a b c",
                "cwd": "/x/api/a\tb\nc", "kind": "interactive", "entrypoint": "cli", "status": "busy", "raw_status": "busy", "waiting_for": None,
                "status_since": at + 0.5, "started": at, "version": "2.1.346", "restart_needed": True, "plugins": {}, "plugins_held": {},
                "model": "claude-opus-5-6", "effort": "high", "mode": None, "account": None, "email": None, "owner_mismatch": False, "pr": None,
                "pr_url": None, "summary": None, "last_prompt": None, "background": 0, "background_ids": [], "foreground": 0, "helpers": [],
                "agents": 1, "agents_running": 1, "agents_active": ["Looks\nat it"], "current": False})
            del data["generated"], data["sessions"]
            self.assertEqual(data, {"newest_installed": "2.1.347", "released": "2.1.1000", "channel": "latest", "update_available": True,
                                    "active_account": None, "usage": None, "offline": True, "plugins": {}})

    def test_a_name_too_long_for_a_file(self):
        for field, odd in (("cwd", "/x/" + "a" * 300), ("sessionId", "a" * 300)):
            with self.subTest(field):
                self.session("odd", **{field: odd})
                self.assertIn(odd, [x[{"sessionId": "session_id"}.get(field, field)] for x in json.loads(self.run_it("--json"))["sessions"]])

    def test_a_path_that_no_file_can_have(self):
        for bad in ("\ud800", "\0"):
            for field, odd, same in (("cwd", f"/x/a{bad}pi", {"cwd": "/x/api", "project": "api"}), ("sessionId", f"o{bad}dd", {"title": None})):
                with self.subTest(field=field, bad=bad):
                    self.session("odd", **{field: odd})
                    self.assertEqual(len(self.run_it("-s").splitlines()), 3)
                    x = next(x for x in json.loads(self.run_it("--json"))["sessions"] if x["session_id"] != "told")
                    self.assertEqual({k: x[k] for k in same}, same)

    def test_a_file_nested_too_deep_counts_as_missing(self):
        def shown():
            data = json.loads(self.run_it("--json"))
            del data["generated"]
            return self.run_it(), data

        expected = shown()
        self.assertEqual([x["session_id"] for x in expected[1]["sessions"]], ["told"])
        for path in (".claude/sessions/deep.json", ".claude.json", ".local/share/claude-accounts/work/account.json"):
            with self.subTest(path):
                self.write(path, "[" * 300_000)
                self.assertEqual(shown(), expected)
                (self.home / path).unlink()


class Views(unittest.TestCase):
    def test_in_order_with_a_rule_between_and_every_session_in_each(self):
        self.addCleanup(setattr, cs.C, "on", cs.C.on)
        cs.C.on = False
        x, y = session(name="One", plugins={"a@m": "1"}), session(name="Two", plugins={"a@m": "2"})
        data = {"generated": 103.0, "sessions": [x, y], "active_account": None, "newest_installed": None,
                "update_available": False, "plugins": {"a@m": "2"}}
        old, short, table = cs.draw_all(data, ["outdated", "short", "plugins"], 60).split("\n" + "─" * 60 + "\n")
        self.assertEqual([[n in part for n in ("One", "Two")] for part in (old, short, table)],
                         [[True, False], [True, True], [True, True]])
        self.assertEqual(short, cs.draw(data, "short", 60))
        self.assertEqual(cs.draw({**data, "sessions": [y]}, "outdated", 60),
                         "No session has a version or plugin restart pending.")

    def test_only_known_names(self):
        self.assertEqual(cs.view_list("short, list"), ["short", "list"])
        for wrong in ("", "short,", "json"):
            with self.assertRaises(cs.argparse.ArgumentTypeError):
                cs.view_list(wrong)


class Repaint(unittest.TestCase):
    def test_only_the_lines_that_changed(self):
        out, shown = cs.repaint("a\nb\nc", [], 10)
        self.assertEqual(re.findall(r"\033\[(\d);1H\033\[2K(\w)", out), [("1", "a"), ("2", "b"), ("3", "c")])
        self.assertEqual(cs.repaint("a\nb\nc", shown, 10), ("", shown))
        self.assertEqual(cs.repaint("a\nX", shown, 10), ("\033[2;1H\033[2KX\033[3;1H\033[2K", ["a", "X"]))

    def test_what_does_not_fit_is_counted(self):
        for rows, lines in ((4, ["1", "2", "3", "4"]), (3, ["1", "2", "… 2 more lines"]), (1, ["… 4 more lines"])):
            self.assertEqual(cs.repaint("1\n2\n3\n4", [], rows)[1], lines)


class Notices(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)

    def test_the_files_that_tell(self):
        fd = cs.watch_files(self.dir, self.dir / "missing")
        self.addCleanup(os.close, fd)
        self.assertFalse(cs.news(fd))
        f = self.dir / "1.json"
        half = open(f, "w")
        half.write("{")
        half.flush()
        self.assertFalse(cs.news(fd))              # still being written
        half.close()
        self.assertTrue(cs.news(fd))
        (self.dir / "1.key").write_text("x")
        (self.dir / "2.tmp").write_text("x")
        self.assertFalse(cs.news(fd))
        (self.dir / "2.tmp").replace(f)
        self.assertTrue(cs.news(fd))
        f.unlink()
        self.assertTrue(cs.news(fd))

    def test_a_full_queue_tells_too(self):
        r, w = os.pipe()
        self.addCleanup(os.close, r)
        os.write(w, struct.pack("iIII", -1, cs.IN_Q_OVERFLOW, 0, 0))
        os.close(w)
        self.assertTrue(cs.news(r))

    def test_no_folder_or_no_inotify(self):
        self.assertIsNone(cs.watch_files(self.dir / "missing"))
        with mock.patch("ctypes.CDLL", return_value=None):    # as where the C library has no inotify
            self.assertIsNone(cs.watch_files(self.dir))


class AutoRefresh(unittest.TestCase):
    """The program in a terminal of its own, with two sessions that are sleeping processes."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.sessions = self.home / ".claude/sessions"
        self.sessions.mkdir(parents=True)
        self.pids = []
        for name in ("One", "Two"):
            p = subprocess.Popen(["sleep", "60"])
            self.addCleanup(p.wait)
            self.addCleanup(p.kill)
            self.pids.append(p.pid)
            self.write(p.pid, name, "idle")

    def write(self, pid, name, status, in_place=False, ago=7200):
        f = self.sessions / f"{pid}.json"
        new = f if in_place else f.with_suffix(".tmp")
        new.write_text(json.dumps({"pid": pid, "sessionId": name, "cwd": "/x/api", "name": name, "nameSource": "user",
                                   "status": status, "statusUpdatedAt": (time.time() - ago) * 1000}))
        new.replace(f)

    def start(self, *args, setup="", rows=20, cols=80):
        """setup: what to change in the script, as `cs`, before it runs."""
        self.tty, side = pty.openpty()
        self.addCleanup(os.close, self.tty)
        self.addCleanup(os.close, side)
        self.side, self.raw = side, b""
        termios.tcsetwinsize(side, (rows, cols))
        self.modes = termios.tcgetattr(side)
        code = ("import importlib.machinery, importlib.util, sys\n"
                "loader = importlib.machinery.SourceFileLoader('cs', sys.argv[1])\n"
                "cs = importlib.util.module_from_spec(importlib.util.spec_from_loader('cs', loader))\n"
                f"loader.exec_module(cs)\n{setup}\nsys.argv[:2] = ['claude-sessions']\ncs.main()\n")
        self.proc = subprocess.Popen(["python3", "-B", "-c", code, str(SCRIPT), "--offline", "--color", "never", *args],
                                     stdin=side, stdout=side, stderr=side, start_new_session=True,
                                     env={"HOME": str(self.home), "PATH": "/usr/bin:/bin", "LC_ALL": "C.UTF-8"})
        self.addCleanup(self.proc.wait)
        self.addCleanup(self.proc.kill)

    def read(self, wait):
        if select.select([self.tty], [], [], wait)[0]:
            self.raw += os.read(self.tty, 1 << 16)

    def screen(self):
        lines = {}
        for clear, n, line in re.findall(r"(\033\[2J)|\033\[(\d+);1H\033\[2K([^\033]*)", self.raw.decode(errors="replace")):
            if clear:
                lines = {}
            else:
                lines[int(n)] = line
        return "\n".join(lines.get(n, "") for n in range(1, max(lines, default=0) + 1))

    def until(self, pattern, limit=10):
        end = time.monotonic() + limit
        while not re.search(pattern, self.screen()):
            if time.monotonic() > end:
                self.fail(f"no {pattern!r} in:\n{self.screen()}\n{self.raw[-500:]!r}")
            self.read(0.1)

    def test_a_change_shows_with_no_sweep(self):
        self.start("-a", "--views", "short,list", setup="cs.SWEEP = 1000")
        self.until("○ api · One .*2h\n(.*\n)*─{80}\n(.*\n)*.*One idle")
        for status, dot, in_place in (("busy", "●", False), ("waiting", "◆", True)):
            self.write(self.pids[0], "One", status, in_place)
            self.until(f"{dot} api · One .*2h\n(.*\n)*─{{80}}\n(.*\n)*.*One {status}")
        (self.sessions / f"{self.pids[0]}.json").unlink()
        self.until("· 1 open ·")
        self.assertNotIn("One", self.screen())

    def test_a_new_reading_of_the_usage_shows_with_no_sweep(self):
        store = self.home / ".claude/plugins/store"
        store.mkdir(parents=True)
        (self.home / ".claude.json").write_text('{"oauthAccount": {"accountUuid": "a-1", "displayName": "work"}}')

        def read(percent):
            new, now = store / "new.tmp", time.time()
            new.write_text(json.dumps({"usage:a-1": {"readAt": now * 1000, "limits": [
                {"kind": "seven_day", "percentUsed": percent, "resetsAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now + 90_000))}]}}))
            new.replace(store / "usage-line_m-0a1b.json")

        read(40)
        self.start("-a", "--views", "short,usage", setup="cs.SWEEP = 1000")
        self.until("─{80}\nClaude sessions · work · Usage: W 40% .1d 0h. . \\d+s ago")
        first = int(re.search(r"(\d+)s ago", self.screen())[1])
        self.until(f" ({first + 2}|{first + 3})s ago")    # the age moves on with nothing read
        read(41)
        self.until("Usage: W 41% .1d ")

    def test_a_text_that_no_encoding_can_write(self):
        (self.home / ".claude.json").write_text('{"oauthAccount": {"accountUuid": "a-1", "displayName": "An\\ud800n"}}')
        self.start("-a", "-s")
        self.until("account An[?]n(.*\n)+.*One")
        self.start("--watch", "9", "-s")
        end = time.monotonic() + 10
        while not re.search(rb"account An[?]n(.*\n)+.*One", self.raw) and time.monotonic() < end:
            self.read(0.1)
        self.assertRegex(self.raw, rb"account An[?]n(.*\n)+.*One")

    def test_the_ages_move_on_with_nothing_read(self):
        self.write(self.pids[0], "One", "idle", ago=10)
        self.start("-a", "-s", setup="cs.SWEEP = 1000")
        self.until("One +1\\ds")
        first = int(re.search(r"One +(\d+)s", self.screen())[1])
        self.until(f"One +({first + 2}|{first + 3})s")

    def test_what_no_notice_tells_comes_with_the_sweep(self):
        folder = self.home / ".claude/projects/-x-api"
        folder.mkdir(parents=True)
        transcript = folder / "One.jsonl"
        for setup in ("cs.SWEEP = 0.3", "import ctypes; ctypes.CDLL = lambda *a, **k: None"):    # the second, without inotify
            transcript.write_text("")
            self.start("-a", setup=setup)
            self.until("One idle")
            for model in ("5-6", "5-7"):       # the second, in a file read before
                with open(transcript, "a") as f:
                    f.write('{"type":"api-request","params":{"model":"claude-opus-%s"}}\n' % model)
                self.until("Opus " + model.replace("-", "[.]"))

    def test_another_size_draws_it_again(self):
        self.start("-a", "-s", rows=2, setup="cs.SWEEP = 1000")
        self.until("^Claude sessions .*\n… 2 more lines$")
        termios.tcsetwinsize(self.side, (10, 60))
        self.until("One .*\n.*Two|Two .*\n.*One")
        self.assertEqual({len(line) for line in self.screen().splitlines()[1:]}, {59})

    def test_it_leaves_the_terminal_as_it_was(self):
        for sig, code in ((signal.SIGINT, 0), (signal.SIGTERM, 143), (signal.SIGQUIT, 131)):
            self.start("-a")
            self.until("One idle")
            self.assertFalse(termios.tcgetattr(self.side)[3] & termios.ECHO)
            self.proc.send_signal(sig)
            self.assertEqual(self.proc.wait(10), code)
            self.read(1)
            self.assertEqual(termios.tcgetattr(self.side), self.modes)
            self.assertTrue(self.raw.endswith(b"\033[?7h\033[?25h\033[?1049l"), self.raw[-300:])

    def test_what_it_does_not_go_with(self):
        def run(*args):
            r = subprocess.run(["python3", "-B", str(SCRIPT), "--offline", *args], capture_output=True, text=True, timeout=15,
                               env={"HOME": str(self.home), "PATH": "/usr/bin:/bin", "LC_ALL": "C.UTF-8"})
            return r.returncode, r.stderr.splitlines()[-1:]

        self.assertEqual(run("-a"), (1, ["claude-sessions: --auto-refresh needs a terminal"]))
        for args in (["-a", "--json"], ["-a", "--watch", "2"], ["-a", "--watch", "0"], ["--views", "list", "-s"], ["--views", "list", "--json"], ["--views", "x"]):
            self.assertEqual(run(*args)[0], 2, args)
        self.assertEqual(run("--views", "list,outdated"), (0, []))

    def test_a_closed_standard_output(self):
        def start(*args):
            p = subprocess.Popen(["sh", "-c", 'exec python3 -B "$@" >&-', "sh", str(SCRIPT), "--offline", *args], stderr=subprocess.PIPE, text=True,
                                 env={"HOME": str(self.home), "PATH": "/usr/bin:/bin", "LC_ALL": "C.UTF-8"})
            self.addCleanup(p.wait)
            self.addCleanup(p.kill)
            return p

        def end(p):
            return p.communicate(timeout=15)[1], p.returncode

        for args in ([], ["--json"], ["-u"], ["-p", "--color", "always"], ["-V"], ["-h"]):    # the same as with > /dev/null
            with self.subTest(args):
                self.assertEqual(end(start(*args)), ("", 0))
        with self.subTest("-a"):
            self.assertEqual(end(start("-a")), ("claude-sessions: --auto-refresh needs a terminal\n", 1))
        for color in ("auto", "always", "never"):
            with self.subTest("--watch", color=color):
                p = start("--watch", "0.5", "--color", color)
                with self.assertRaises(subprocess.TimeoutExpired):
                    p.wait(1.5)
                p.terminate()
                self.assertEqual(end(p), ("", -signal.SIGTERM))


class Release(unittest.TestCase):
    def test_a_process_that_stays_open_asks_once_a_minute(self):
        self.addCleanup(signal.signal, signal.SIGCHLD, signal.getsignal(signal.SIGCHLD))
        with tempfile.TemporaryDirectory() as d, mock.patch.multiple(cs, CACHE_DIR=Path(d), release_asked=float("-inf")), \
                mock.patch("os.fork", return_value=1) as fork, mock.patch("time.monotonic") as clock:
            for now, asked in ((5, 1), (6, 1), (64, 1), (66, 2)):
                clock.return_value = now
                cs.released_version(False)
                self.assertEqual(fork.call_count, asked, now)
            clock.return_value = 500
            cs.released_version(True)
            self.assertEqual(fork.call_count, 2)

    def test_a_cache_of_another_kind(self):
        good, now = {"channel": "latest", "version": "9.9.9"}, time.time()
        caches = (    # the version that each one shows, and whether the server is asked again
            *((x, None, True) for x in ([1], "x", 7, True, None, {})),
            *(({**good, "checked": x}, "9.9.9", True) for x in ("x", None, True, [1], {"a": 1}, float("nan"), 10 ** 400, now - 7 * 3600)),
            *(({**good, "checked": now, "version": x}, None, False) for x in (
                5, [1], {}, "", "9.9", "v9.9.9", "9.9.9\x1b[2J", "9.9.9\n", "٩.٩.٩", "9" * 5000 + ".9.9")),
            ({**good, "checked": now}, "9.9.9", False), ({**good, "checked": now, "channel": "stable"}, None, True))
        self.addCleanup(signal.signal, signal.SIGCHLD, signal.getsignal(signal.SIGCHLD))
        with tempfile.TemporaryDirectory() as d, mock.patch.multiple(cs, CACHE_DIR=Path(d), update_channel=lambda: "latest"), \
                mock.patch("os.fork", return_value=1) as fork, mock.patch("urllib.request.urlopen") as ask:
            for cache, version, asks in caches:
                with self.subTest(str(cache)[:80]):
                    file = Path(d) / "release.json"
                    file.write_text(json.dumps(cache))
                    fork.reset_mock()
                    with mock.patch.object(cs, "release_asked", float("-inf")):
                        self.assertEqual((cs.released_version(False), fork.called), (version, asks))
                    for answer, kept in ((OSError(), version), ([io.BytesIO(b"9.9.9\x1b[2J")], version), ([io.BytesIO(b"9.9.10\n")], "9.9.10")):
                        ask.side_effect = answer
                        file.write_text(json.dumps(cache))
                        cs.refresh_release("latest")
                        new = json.loads(file.read_text())
                        self.assertEqual((new["version"], new["ok"], new["channel"]), (kept, kept == "9.9.10", "latest"))
                        self.assertGreaterEqual(new["checked"], now)

    def test_a_folder_that_is_no_version(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(cs, "VERSIONS_DIR", Path(d)):
            for name in ("9.9.9\n", "9.9.9.tmp", "٩.٩.٩"):
                (Path(d) / name).mkdir()
            self.assertIsNone(cs.newest_installed())
            for name in ("2.1.99", "2.1.347"):
                (Path(d) / name).mkdir()
            self.assertEqual(cs.newest_installed(), "2.1.347")


class Version(unittest.TestCase):
    def test_script_version_matches_plugin_manifest(self):
        manifest = json.loads((ROOT / "plugins/sessions/.claude-plugin/plugin.json").read_text())
        self.assertEqual(cs.VERSION, manifest["version"])


if __name__ == "__main__":
    unittest.main()
