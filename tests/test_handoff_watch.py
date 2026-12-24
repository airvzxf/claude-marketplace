"""Tests for tools/handoff-watch/handoff-watch (stdlib only; Linux, for /proc).

Each test builds the files Claude Code and the handoff plugin leave, in a
throwaway HOME, and runs the script on them.
Run from the repository root:  python3 -m unittest discover -s tests -v
"""
import json
import os
import re
import subprocess
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "tools/handoff-watch/handoff-watch"
RULE = "If the handoff says the work can continue alone, the plugin clears the session and resumes it by itself."
SID = "aaaaaaaa-0000-4000-8000-000000000001"
MIN = 60


class Case(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.now = time.time()
        self.cwd = self.home / "my project"
        self.slug = re.sub(r"[^A-Za-z0-9]", "-", str(self.cwd))
        self.folder = self.home / ".local/state/claude-handoffs" / self.slug
        self.projects = self.home / ".claude/projects" / self.slug
        self.bin = self.home / "bin"
        for d in (self.cwd, self.folder / "archive", self.projects, self.home / ".claude/sessions", self.bin):
            d.mkdir(parents=True)
        self.fake("notify-send", 'printf "%s\\n" "$@" >> "$HOME/sent"; echo END >> "$HOME/sent"')
        self.fake("systemctl", "exit 0")

    def fake(self, name, body):
        path = self.bin / name
        path.write_text(f"#!/bin/sh\n{body}\n")
        path.chmod(0o755)

    def entry(self, ago, **kw):
        stamp = datetime.fromtimestamp(self.now - ago, timezone.utc).isoformat().replace("+00:00", "Z")
        return {"isSidechain": False, "cwd": str(self.cwd), "timestamp": stamp, **kw}

    def person(self, ago, text="hola", **kw):
        return self.entry(ago, type="user", message={"role": "user", "content": text}, origin={"kind": "human"}, **kw)

    def rule(self, ago):
        return self.entry(ago, type="attachment", attachment={"type": "hook_additional_context", "content": [RULE]})

    def unattended(self, ago, folder=None):
        args = f"resume {folder or self.folder}/20261221-100000-bbbbbbbb.md unattended"
        text = (f"<command-message>handoff:handoff</command-message>\n<command-name>/handoff:handoff</command-name>\n"
                f"<command-args>{args}</command-args>")
        return self.entry(ago, type="user", message={"role": "user", "content": text},
                          origin={"kind": "plugin", "name": "handoff"})

    def said(self, ago, text):
        return self.entry(ago, type="system", subtype="informational", content=text)

    def api_error(self, ago, text):
        return self.entry(ago, type="assistant", isApiErrorMessage=True,
                          message={"content": [{"type": "text", "text": text}]})

    def transcript(self, *entries, ago=10 * MIN, sid=SID, folder=None):
        path = (folder or self.projects) / f"{sid}.jsonl"
        path.write_text("".join(json.dumps(e, separators=(",", ":")) + "\n" for e in entries))
        os.utime(path, (self.now - ago, self.now - ago))
        return path

    def live(self, status, ago, sid=SID, **kw):
        """A session record whose process is this test's own."""
        started = Path("/proc/self/stat").read_text().rpartition(")")[2].split()[19]
        (self.home / f".claude/sessions/{os.getpid()}.json").write_text(json.dumps({
            "pid": os.getpid(), "procStart": started, "sessionId": sid, "cwd": str(self.cwd), "name": "Demo",
            "status": status, "statusUpdatedAt": (self.now - ago) * 1000, **kw}))

    def handoff(self, alone, ago, name="20261221-110000-aaaaaaaa.md", folder=None):
        path = (folder or self.folder) / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"# Goal\n\n- Date: today\n- Continue alone: {alone}\n\n## Next step\nTask 2\n")
        os.utime(path, (self.now - ago, self.now - ago))
        return path

    def run_it(self, *args, code=0, **more):
        """A variable that is None is not set. This HOME may be in the real temporary folder, so the script gets another."""
        env = {"HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin", "LC_ALL": "C.UTF-8",
               "CLAUDE_CODE_TMPDIR": str(self.home / "tmp"), **more}
        r = subprocess.run(["python3", "-B", str(SCRIPT), *args], env={k: v for k, v in env.items() if v is not None},
                           capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, code, r.stderr)
        self.stderr = r.stderr
        return r.stdout

    def sent(self):
        path = self.home / "sent"
        return path.read_text().split("END\n")[:-1] if path.exists() else []

    def assertFault(self, *parts):
        out = self.run_it()
        self.assertTrue(out.startswith("✗ "), out)
        for part in parts:
            self.assertIn(part, out)

    def assertQuiet(self):
        self.run_it("--notify")
        self.assertEqual(self.sent(), [], self.run_it())


class Closed(Case):
    def test_closed_before_its_handoff_gives_the_resume_command(self):
        self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN))
        self.assertFault("closed before it wrote its handoff",
                         f"cd '{self.cwd}' && claude --resume {SID} 'Go on where you left off.'")

    def test_the_command_repeats_a_safe_permission_mode_only(self):
        for mode, flag in {"auto": " --permission-mode auto ", "bypassPermissions": f"{SID} 'Go"}.items():
            with self.subTest(mode):
                self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN),
                                {"type": "permission-mode", "permissionMode": mode, "sessionId": SID})
                self.assertFault(flag)

    def test_told_to_go_on_it_still_works_alone(self):
        self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN), self.person(15 * MIN, "Go on where you left off."))
        self.assertFault("closed before it wrote its handoff")

    def test_found_after_a_weekend_with_the_machine_off(self):
        self.transcript(self.rule(4000 * MIN), self.unattended(4000 * MIN), ago=3990 * MIN)
        self.assertFault("closed before it wrote its handoff (2 d)")

    def test_quiet_when_it_finished_or_a_person_was_there(self):
        start = [self.rule(20 * MIN), self.unattended(20 * MIN)]
        interrupted = self.entry(9 * MIN, type="user", message={"content": "[Request interrupted by user]"})
        for name, entries in {"person": [*start, self.person(15 * MIN)], "interrupted": [*start, interrupted],
                              "never alone": [self.rule(20 * MIN), self.person(20 * MIN)]}.items():
            with self.subTest(name):
                self.transcript(*entries)
                self.assertQuiet()
        self.transcript(*start)
        self.handoff("yes", 10 * MIN, "archive/20261221-110000-aaaaaaaa.claimed-cccccccc.md")
        self.assertQuiet()

    def test_quiet_when_a_clear_moved_its_terminal_on(self):
        self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN))
        other = "cccccccc-0000-4000-8000-000000000003"
        self.transcript({"type": "derived-from", "v": 1, "sessionId": other, "sessions": [{"id": SID, "via": "clear"}]},
                        self.person(5 * MIN), sid=other)
        self.assertQuiet()

    def test_a_record_of_a_dead_process_is_not_live(self):
        self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN))
        self.live("busy", 20 * MIN, procStart="1")
        self.assertFault("closed before it wrote its handoff")

    def test_its_handoff_is_looked_for_where_it_ran(self):
        other = self.home / "other state/claude-handoffs" / self.slug
        self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN, other))
        self.handoff("no (nothing left)", 10 * MIN, folder=other)
        self.assertQuiet()
        self.assertIn("stopped and waits for you: nothing left", self.run_it())


class NotResumed(Case):
    def test_a_live_session_that_did_not_go_on_says_why_and_how(self):
        self.transcript(self.rule(20 * MIN), self.person(20 * MIN),
                        self.said(5 * MIN, "handoff: Handoff ready, waiting for you: 1 background task(s) still running. /x/y.md"))
        path = self.handoff("yes", 6 * MIN)
        self.live("idle", 5 * MIN)
        self.assertFault("Demo · my project · aaaaaaaa", "did not go on: 1 background task(s) still running (5 min)",
                         f"/clear, and then: /handoff:handoff resume {path}",
                         f"cd '{self.cwd}' && claude '/handoff:handoff resume {path}'")

    def test_a_closed_one_only_offers_a_new_session(self):
        self.transcript(self.rule(20 * MIN), self.person(20 * MIN))
        self.handoff("yes", 6 * MIN)
        self.assertFault("its session closed first", "in a new terminal")
        self.assertNotIn("in its terminal", self.run_it())

    def test_a_background_command_gets_half_an_hour(self):
        self.transcript(self.rule(60 * MIN), self.person(60 * MIN))
        self.handoff("yes", 31 * MIN)
        self.live("shell", 31 * MIN)
        self.assertFault("left its next task ready, but did not go on")

    def held(self, ago, reset=None):
        """The line of the plugin when the next session waits for usage; `reset` in minutes from now."""
        when = "only if you change account in the next 12 h: the reset is further away. "
        if reset is not None:
            stamp = datetime.fromtimestamp(self.now + reset * MIN, timezone.utc).isoformat(timespec="milliseconds")
            when = f"when it resets, in 1 h 5 min ({stamp.replace('+00:00', 'Z')}), or when you change account. "
        return self.said(ago * MIN, f"handoff: Handoff ready. The 5-hour limit is 86% used: the next session starts by itself {when}"
                                    "Type anything to stay here, or /handoff resume --forced to go on now. /x/y.md")

    def test_one_that_waits_for_usage_gets_until_after_the_reset(self):
        self.handoff("yes", 800 * MIN)
        self.live("idle", 799 * MIN)
        start = [self.rule(900 * MIN), self.person(900 * MIN)]
        late = "left its next task ready, but did not go on: The 5-hour limit is 86% used"
        for name, line, is_late in (("to come", self.held(100, reset=60), False), ("just past", self.held(100, reset=-4), False),
                                    ("past", self.held(100, reset=-6), True), ("too far", self.held(719), False),
                                    ("too far, 12 h later", self.held(721), True), ("made up", self.held(799, reset=99999), True)):
            with self.subTest(name):
                self.transcript(*start, line)
                self.assertFault(late) if is_late else self.assertQuiet()

    def test_what_comes_after_a_wait_for_usage_ends_it(self):
        self.handoff("yes", 60 * MIN)
        self.live("idle", 59 * MIN)
        for name, entry, why in (("given up", self.said(9 * MIN, "handoff: Handoff ready, waiting for you: a dialog is open. /x/y.md"),
                                  "a dialog is open"), ("prompt", self.person(9 * MIN), "no reason was given")):
            with self.subTest(name):
                self.transcript(self.rule(90 * MIN), self.person(90 * MIN), self.held(50, reset=60), entry)
                self.assertFault(f"did not go on: {why}")

    def test_one_that_closed_while_it_waited_for_usage_is_told(self):
        self.transcript(self.rule(90 * MIN), self.person(90 * MIN), self.held(50, reset=60))
        self.handoff("yes", 60 * MIN)
        self.assertFault("left its next task ready, but did not go on", "in a new terminal")

    def test_a_reason_of_an_earlier_turn_is_not_repeated(self):
        self.transcript(self.rule(20 * MIN), self.said(15 * MIN, "handoff: Handoff ready, waiting for you: old. /x/y.md"),
                        self.person(10 * MIN))
        self.handoff("yes", 6 * MIN)
        self.live("idle", 5 * MIN)
        self.assertFault("did not go on: no reason was given")

    def test_quiet_while_it_may_still_go_on_or_was_not_to(self):
        self.transcript(self.rule(20 * MIN), self.person(20 * MIN))
        self.handoff("yes", 1 * MIN)
        self.live("idle", 1 * MIN)
        self.assertQuiet()                       # within the plugin's own pause
        self.handoff("yes", 6 * MIN)
        self.live("shell", 5 * MIN)
        self.assertQuiet()                       # the background command will wake it
        self.live("idle", 5 * MIN)
        for value in ("no (waits for Q1)", "yes | no (<why>)", ""):
            self.handoff(value, 6 * MIN)
            self.assertQuiet()
        self.transcript(self.person(20 * MIN))   # autoContinue was off
        self.handoff("yes", 6 * MIN)
        self.assertQuiet()


class Live(Case):
    def setUp(self):
        super().setUp()
        self.start = [self.rule(200 * MIN), self.unattended(200 * MIN)]
        self.transcript(*self.start)

    def test_waiting_for_a_permission(self):
        self.live("waiting", 1 * MIN)
        self.assertQuiet()
        self.live("waiting", 3 * MIN, waitingFor="permission prompt")
        self.assertFault("waits for your answer (permission prompt) (3 min)", "in its terminal")

    def test_ended_its_turn_with_an_error(self):
        self.transcript(*self.start, self.api_error(5 * MIN, "API Error: 500"))
        self.live("idle", 5 * MIN)
        self.assertFault("ended its turn without a handoff: API Error: 500", "Go on where you left off.")

    def test_a_usage_limit_that_goes_on_by_itself_is_not_a_fault(self):
        limit = [self.api_error(5 * MIN, "You've hit your 5-hour limit"),
                 self.said(5 * MIN, "Usage limit reached · set to continue automatically at 3pm")]
        self.live("idle", 5 * MIN)
        self.transcript(*self.start, *limit)
        self.assertQuiet()
        self.live("idle", 7 * 60 * MIN)
        self.assertFault("You've hit your 5-hour limit")
        self.live("idle", 5 * MIN)
        self.transcript(*self.start, limit[0])
        self.assertFault("You've hit your 5-hour limit")

    def test_silence_counts_from_the_last_news_of_it_or_its_agents(self):
        for status, limit in (("busy", 30), ("shell", 120)):
            with self.subTest(status):
                self.live(status, 190 * MIN)
                self.transcript(*self.start, ago=(limit - 5) * MIN)
                self.assertQuiet()
                self.transcript(*self.start, ago=(limit + 5) * MIN)
                self.assertFault("with no news", "press Esc", f"claude --resume {SID}")
        agent = self.projects / SID / "subagents/agent-1.jsonl"
        agent.parent.mkdir(parents=True)
        agent.write_text("{}\n")
        self.assertQuiet()

    def test_the_time_the_machine_slept_is_not_silence(self):
        self.live("busy", 190 * MIN)
        self.transcript(*self.start, ago=100 * MIN)
        state = self.home / ".local/state/handoff-watch/told.json"
        state.parent.mkdir(parents=True)
        state.write_text(json.dumps({"ran": self.now - 99 * MIN}))
        self.assertQuiet()
        state.write_text(json.dumps({"ran": self.now - 1 * MIN}))
        self.run_it("--notify")
        self.assertEqual(len(self.sent()), 1)

    def test_a_working_session_is_listed_as_fine(self):
        self.live("busy", 1 * MIN)
        self.transcript(*self.start, ago=1 * MIN)
        self.assertIn("works alone: busy (1 min)", self.run_it())


class Json(Case):
    """The same list, for other programs."""

    def setUp(self):
        super().setUp()
        self.start = [self.rule(20 * MIN), self.unattended(20 * MIN)]

    def listed(self, **env):
        return json.loads(self.run_it("--json", **env), parse_constant=self.fail)

    def assertOne(self, since, **fields):
        found = self.listed()
        self.assertAlmostEqual(found[0].pop("since"), self.now - since, delta=1)
        self.assertEqual(found, [{"session_id": SID, "title": "Demo · my project · aaaaaaaa", "cwd": str(self.cwd), **fields}])

    def test_one_with_a_problem_says_why_and_every_way_to_go_on(self):
        self.transcript(*self.start)
        path = self.handoff("yes", 6 * MIN)
        self.live("idle", 5 * MIN)
        self.assertOne(5 * MIN, raw_status="idle", needs_you=True, fault=True,
                       reason="left its next task ready, but did not go on: no reason was given",
                       how=[{"where": "in its terminal", "what": f"/clear, and then: /handoff:handoff resume {path}"},
                            {"where": "in a new terminal", "what": f"cd '{self.cwd}' && claude '/handoff:handoff resume {path}'"}])

    def test_one_that_stopped_where_it_should_is_not_a_fault(self):
        self.transcript(*self.start)
        path = self.handoff("no (waits for Q1)", 5 * MIN)
        self.live("idle", 6 * MIN)
        self.assertOne(5 * MIN, raw_status="idle", needs_you=True, fault=False, reason="stopped and waits for you: waits for Q1",
                       how=[{"where": "in a new terminal", "what": f"cd '{self.cwd}' && claude '/handoff:handoff resume {path}'"}])

    def test_one_that_is_fine_has_the_same_keys(self):
        self.transcript(*self.start, ago=1 * MIN)
        self.live("busy", 1 * MIN)
        self.assertOne(1 * MIN, raw_status="busy", needs_you=False, fault=False, reason=None, how=[])

    def test_nothing_but_the_list_even_with_the_timer_off(self):
        self.fake("systemctl", "exit 3")
        self.assertEqual(self.run_it("--json"), "[]\n")
        self.transcript(*self.start)
        self.assertEqual([(x["session_id"], x["raw_status"]) for x in self.listed()], [(SID, None)])

    def test_it_does_not_go_with_notify(self):
        self.transcript(*self.start)
        self.assertEqual(self.run_it("--json", "--notify", code=2), "")
        self.assertIn("not allowed with argument", self.stderr)
        self.assertEqual(self.sent(), [])
        self.assertFalse((self.home / ".local/state/handoff-watch").exists())

    def test_the_same_sessions_in_the_same_order_as_the_text(self):
        old, new, ready, fine, done, mine = (f"{n}0000000-0000-4000-8000-000000000006" for n in "531426")
        for sid, ago in ((old, 30), (new, 10), (ready, 20), (fine, 1), (done, 10)):
            self.transcript(*self.start, sid=sid, ago=ago * MIN)
        self.transcript(self.person(20 * MIN), sid=mine)
        self.handoff("no (done)", 5 * MIN, f"20261221-110000-{ready[:8]}.md")
        self.handoff("yes", 5 * MIN, f"archive/20261221-110000-{done[:8]}.claimed-cccccccc.md")
        self.live("busy", 1 * MIN, sid=mine)
        record = self.home / f".claude/sessions/{os.getpid()}.json"
        record.rename(record.with_name("1.json"))
        self.live("busy", 1 * MIN, sid=fine)
        found = self.listed()
        self.assertEqual([x["session_id"] for x in found], [new, old, ready, fine])
        self.assertEqual([x["title"] for x in found], re.findall(r"^[✗◆●] (.+)$", self.run_it(), re.M))

    def test_odd_characters_leave_it_clean_and_valid(self):
        self.cwd = self.home / "ñ\udcff\x1b[2J\n\u202eb"      # the second one is a byte that is not UTF-8
        self.cwd.mkdir()
        self.transcript({"type": "custom-title", "customTitle": "é\ud800\x9b\nx"},
                        self.rule(20 * MIN), self.unattended(20 * MIN))
        clean = f"{self.home}/ñ[2J b"
        found = self.listed(PYTHONIOENCODING="latin-1")[0]
        self.assertEqual((found["title"], found["cwd"]), ("é x · ñ[2J b · aaaaaaaa", clean))
        self.assertEqual(found["how"][0]["what"], f"cd '{clean}' && claude --resume {SID} 'Go on where you left off.'")
        self.live("bu\ud800\x1bsy", 1 * MIN)
        self.assertEqual(self.listed()[0]["raw_status"], "busy")


class Notify(Case):
    def setUp(self):
        super().setUp()
        self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN))

    def test_once_per_problem_and_again_if_it_comes_back(self):
        self.run_it("--notify")
        self.run_it("--notify")
        self.assertEqual(len(self.sent()), 1)
        self.assertIn(f"claude --resume {SID}", self.sent()[0])
        self.assertIn("&amp;&amp;", self.sent()[0])        # the body is markup
        self.handoff("no (done)", 10 * MIN)
        self.run_it("--notify")
        (self.folder / "20261221-110000-aaaaaaaa.md").unlink()
        self.run_it("--notify")
        self.assertEqual(len(self.sent()), 2)

    def test_one_that_could_not_be_shown_is_tried_again(self):
        self.fake("notify-send", "exit 1")
        self.run_it("--notify", code=1)
        self.fake("notify-send", 'echo END >> "$HOME/sent"')
        self.run_it("--notify")
        self.assertEqual(len(self.sent()), 1)

    def test_it_says_so_when_it_breaks_and_remembers_the_rest(self):
        self.run_it("--notify")
        (self.home / ".claude/sessions/1.json").write_text('{"sessionId": "x", "pid": "not a number"}')
        self.run_it("--notify", code=1)
        self.run_it("--notify", code=1)
        (self.home / ".claude/sessions/1.json").unlink()
        self.run_it("--notify")
        self.assertEqual(len(self.sent()), 2)
        self.assertIn("handoff-watch is broken", self.sent()[1])

    def test_says_when_the_timer_is_off(self):
        self.assertNotIn("The timer is off", self.run_it())
        self.fake("systemctl", "exit 3")
        self.assertIn("The timer is off", self.run_it())


class Temporary(Case):
    """The sessions in Claude Code's temporary folder are tests that nobody will resume."""

    def setUp(self):
        super().setUp()
        self.mine = f"claude-{os.getuid()}"
        self.temp = self.home / "tmp" / self.mine
        self.cwd = self.temp / "s/1/scratchpad/lab"
        self.cwd.mkdir(parents=True)
        self.start = [self.rule(20 * MIN), self.unattended(20 * MIN)]
        self.transcript(*self.start)

    def ids(self, *args, **env):
        return [x["session_id"] for x in json.loads(self.run_it("--json", *args, **env))]

    def assertLeftOut(self, is_out, **env):
        self.assertEqual(self.ids(**env), [] if is_out else [SID])
        self.assertEqual(self.ids("--all", **env), [SID])

    def everywhere(self, cwd):
        """Makes the whole disk the temporary folder, for a session that works in cwd."""
        if not self.temp.is_symlink():
            self.temp.rename(self.home / "before")
            self.temp.symlink_to("/")
        self.cwd = cwd
        self.start = [{**e, "cwd": str(cwd)} for e in self.start]

    def test_left_out_of_the_three_forms_unless_all(self):
        path = self.handoff("yes", 6 * MIN)
        for name, live, told in (("closed", None, "its session closed first"), ("live", "idle", "no reason was given"),
                                 ("waiting", "waiting", "waits for your answer"), ("fine", "busy", None)):
            with self.subTest(name):
                if live:
                    self.live(live, 5 * MIN)
                if live == "waiting":
                    path.unlink()
                self.assertLeftOut(True)
                self.assertNotIn(SID[:8], self.run_it())
                self.assertIn(told or "works alone: busy", self.run_it("--all"))
                self.assertQuiet()
                self.run_it("--notify", "--all")
                self.assertEqual([told in s for s in self.sent()], [True] if told else [])
                (self.home / "sent").unlink(missing_ok=True)

    def test_the_text_says_how_many_it_left_out(self):
        line = "{} more in Claude Code's temporary folder, left out: handoff-watch --all\n"
        self.assertEqual(self.run_it(), "No session works alone, and none needs you.\n" + line.format(1))
        self.assertNotIn("left out", self.run_it("--all"))
        person, done, fine, real = (f"{n}0000000-0000-4000-8000-000000000006" for n in "1234")
        self.transcript(self.person(20 * MIN), sid=person)           # the list would show neither this one nor the next
        self.transcript(*self.start, sid=done)
        self.handoff("yes", 5 * MIN, f"archive/20261221-110000-{done[:8]}.claimed-cccccccc.md")
        self.live("waiting", 5 * MIN, sid=person)
        self.assertIn(line.format(1), self.run_it())
        self.transcript(*self.start, sid=fine, ago=1 * MIN)
        self.live("busy", 1 * MIN, sid=fine)
        self.assertIn(line.format(2), self.run_it())
        self.cwd = self.home / "my project"
        self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN), sid=real)
        out = self.run_it()
        self.assertTrue(out.startswith(f"✗ my project · {real[:8]}\n") and out.endswith("\n\n" + line.format(2)), out)
        for path in self.projects.glob("*.jsonl"):
            if path.stem != real:
                path.unlink()
        (self.home / f".claude/sessions/{os.getpid()}.json").unlink()
        self.assertNotIn("left out", self.run_it())

    def test_where_that_folder_is(self):
        """The session is live, so its folder does not have to exist."""
        mine, unset = self.mine, {"CLAUDE_CODE_TMPDIR": None}
        for is_out, cwd, env in (
                (True, f"/tmp/{mine}/s/1/lab", unset), (True, f"/tmp/{mine}", unset), (True, f"/tmp/{mine}/a", {"CLAUDE_CODE_TMPDIR": ""}),
                (True, f"/no/{mine}/a", {**unset, "TMPDIR": "/no"}), (True, f"/tmp/{mine}/a", {**unset, "TMPDIR": "/no"}),
                (True, f"/tmp/{mine}/a", {**unset, "TMPDIR": ""}), (False, f"/no/{mine}/a", unset),
                (True, f"/no/{mine}/a", {"CLAUDE_CODE_TMPDIR": "/no", "TMPDIR": "/other"}),
                (False, f"/other/{mine}/a", {"CLAUDE_CODE_TMPDIR": "/no", "TMPDIR": "/other"}),
                (False, f"/tmp/{mine}/a", {"CLAUDE_CODE_TMPDIR": "/no"}),
                (False, f"/tmp/{mine}x/a", unset), (False, f"/tmp/{mine}1/a", unset), (False, "/tmp/a", unset),
                (False, f"/tmp/{mine}/../a", unset)):
            with self.subTest(cwd, **env):
                self.cwd = Path(cwd)
                self.live("waiting", 5 * MIN, cwd=cwd)
                self.assertLeftOut(is_out, **env)

    def test_a_link_to_it_is_followed_on_both_sides(self):
        (self.home / "link").symlink_to(self.temp)
        (self.home / "base").symlink_to(self.home / "tmp")
        self.cwd = self.home / "link/s/1/scratchpad/lab"
        self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN))
        self.assertLeftOut(True)
        self.assertLeftOut(True, CLAUDE_CODE_TMPDIR=str(self.home / "base"))

    def test_one_with_no_folder_is_told(self):
        for is_out, cwd in ((True, "/a"), (False, ""), (False, "/a\0b")):
            with self.subTest(cwd):
                self.everywhere(cwd)
                self.transcript(*self.start)
                self.live("waiting", 5 * MIN)
                self.assertLeftOut(is_out)

    def test_one_of_a_box_is_told(self):
        project = self.home / ".local/state/agent-box/github.com/me/demo"
        clone = project / "srt/demo"
        for d in (project / "mirror.git", clone):
            d.mkdir(parents=True)
        self.everywhere(clone)
        self.transcript(*self.start)
        self.assertLeftOut(True)                 # the same folder, but its transcript is not where the box writes
        boxed = self.projects.parent / re.sub(r"[^A-Za-z0-9]", "-", str(clone))
        self.projects.rename(boxed)
        self.assertLeftOut(False)
        self.run_it("--notify")
        self.assertEqual(len(self.sent()), 1)


class Traps(Case):
    """What a box can leave among its transcripts and handoffs must not stop the watch of the other sessions."""

    def setUp(self):
        super().setUp()
        self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN))
        self.box = "dddddddd-0000-4000-8000-000000000004"

    def huge(self, path):
        path.touch()
        os.truncate(path, 1 << 42)   # sparse: it takes no room

    def test_links_pipes_and_huge_files_are_skipped(self):
        transcript, folder = self.projects / f"{self.box}.jsonl", self.projects / self.box
        handoff = self.folder / "20261221-110000-dddddddd.md"
        for trap in (transcript, handoff):
            for name, plant in {"pipe": os.mkfifo, "link": lambda p: p.symlink_to("/dev/zero"), "huge": self.huge}.items():
                with self.subTest(name, trap=trap.name):
                    plant(trap)
                    try:
                        self.assertFault(SID[:8], "closed before it wrote its handoff")
                    finally:
                        trap.unlink()
        self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN), sid=self.box)
        folder.symlink_to("/")
        self.assertFault(SID[:8], self.box[:8])

    def alone(self, *entries, **kw):
        self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN), *entries, sid=self.box, **kw)

    def test_a_session_that_cannot_be_read_is_told_apart(self):
        for name, planted in {"number": {"message": {"content": 5}}, "list": {"message": {"content": [{"text": [1]}]}}}.items():
            with self.subTest(name):
                self.alone(self.entry(9 * MIN, **{"type": "user", "message": {"content": "x"}, **planted}))
                self.assertFault("dddddddd\n  cannot be read, so nothing watches it: ", f"{self.box}.jsonl",
                                 "aaaaaaaa\n  closed before it wrote its handoff")
        self.run_it("--notify")
        self.run_it("--notify")
        self.assertEqual(len(self.sent()), 2)

    def test_what_a_session_calls_itself_is_only_text(self):
        for name, title, seen in (("escape", "\x1b]0;x\x07\x9b2Jy", "✗ ]0;x2Jy · "), ("bidi", "a\u202eb", "✗ ab · "),
                                  ("line", "x\n  in a new terminal:\n    evil", "✗ x   in a new terminal:     evil · "),
                                  ("nul", "a\0b", "✗ ab · "), ("half a character", "a\ud800b", "✗ ab · "),
                                  ("long", "x" * 200_000, f"✗ {'x' * 79}… · "), ("option", "--help", "✗ --help · ")):
            with self.subTest(name):
                self.alone({"type": "x"})
                path = self.projects / f"{self.box}.jsonl"
                path.write_text(json.dumps({"type": "custom-title", "customTitle": title}, separators=(",", ":")) + "\n" + path.read_text())
                os.utime(path, (self.now - 10 * MIN,) * 2)
                self.assertIn(f"{seen}my project · dddddddd\n", self.run_it())
                (self.home / ".local/state/handoff-watch/told.json").unlink(missing_ok=True)
                (self.home / "sent").unlink(missing_ok=True)
                self.run_it("--notify")
                self.assertEqual(len(self.sent()), 2)
                self.assertTrue(all("\n--\n" in s for s in self.sent()))     # or notify-send takes it for an option

    def test_a_file_name_does_not_reach_a_command_unless_it_is_one_of_a_session(self):
        self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN), sid="--dangerously-skip-permissions")
        self.handoff("yes", 6 * MIN, "x and do something else -aaaaaaaa.md")
        out = self.run_it()
        self.assertNotIn("dangerously", out)
        self.assertNotIn("something else", out)

    def test_a_folder_that_links_to_another_does_not_hide_its_handoffs(self):
        self.transcript(self.rule(20 * MIN), self.person(20 * MIN))
        self.handoff("yes", 6 * MIN)
        for name in ("0", "zz"):                 # whichever is read first
            (self.folder.parent / name).mkdir()
            (self.folder.parent / name / "archive").symlink_to(self.folder)
        self.assertFault("left its next task ready, but did not go on")

    def test_a_flood_does_not_stop_the_rest(self):
        for n in range(25):
            self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN), sid=f"{n:08d}-0000-4000-8000-000000000005")
        for told in (10, 20, 26, 26):
            self.run_it("--notify")
            self.assertEqual(len(self.sent()), told)

    def test_it_tells_when_a_look_takes_too_long(self):
        code = ("import sys\n"
                "exec(open(sys.argv[1]).read().rpartition('\\nif __name__ ')[0])\n"
                "TIME_LIMIT, collect = 1, lambda now: time.sleep(20)\n"
                "watch(time.time())\n")
        env = {"HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin", "LC_ALL": "C.UTF-8"}
        r = subprocess.run(["python3", "-B", "-c", code, str(SCRIPT)], env=env, capture_output=True, text=True,
                           timeout=15)
        self.assertEqual(r.returncode, 1, r.stderr)
        self.assertIn("it took more than 1 s", self.sent()[0])


class Boxed(Case):
    """A session of a box of the agent-box plugin goes on inside that box."""

    def setUp(self):
        super().setUp()
        project = self.home / ".local/state/agent-box/github.com/me/demo"
        self.clone = project / "srt/demo"
        for d in (project / "mirror.git", self.clone):
            d.mkdir(parents=True)
        name = re.sub(r"[^A-Za-z0-9]", "-", str(self.clone))
        self.boxed, self.briefs = self.projects.parent / name, self.folder.parent / name
        self.boxed.mkdir()
        self.outside, self.cwd = self.cwd, self.clone
        self.where = "in a new terminal, from your own clone of github.com/me/demo:\n    agent-box open srt "

    def start(self, *entries):
        inside = self.home / ".local/state/agent-box/github.com/me/demo/srt/home/.local/state/claude-handoffs" / self.boxed.name
        self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN, inside), *entries, folder=self.boxed)

    def test_the_commands_open_the_box(self):
        self.start({"type": "permission-mode", "permissionMode": "auto", "sessionId": SID})
        self.assertFault("✗ demo (srt box) · aaaaaaaa\n", f"{self.where}--resume {SID} 'Go on where you left off.'\n")
        path = self.handoff("yes", 6 * MIN, folder=self.briefs)
        self.assertFault("its session closed first", f"{self.where}'/handoff:handoff resume {path}'\n")
        self.live("idle", 5 * MIN)
        self.assertFault(f"  in its terminal:\n    /clear, and then: /handoff:handoff resume {path}\n", f"  close it and {self.where}")
        self.handoff("no (waits for Q1)", 6 * MIN, folder=self.briefs)
        self.assertIn(f"waits for you: waits for Q1 (5 min)\n  close it and {self.where}", self.run_it())

    def test_its_transcript_does_not_say_where_it_is(self):
        self.cwd = self.outside
        self.start()
        self.assertFault(self.where)
        self.assertNotIn("cd ", self.run_it())

    def test_a_box_that_waits_is_told_even_when_a_person_started_it(self):
        self.transcript(self.person(20 * MIN), folder=self.boxed)
        for asks in ("permission prompt", "input needed"):
            with self.subTest(asks):
                self.live("waiting", 3 * MIN, waitingFor=asks)
                self.assertFault("Demo · demo (srt box) · aaaaaaaa\n", f"waits for your answer ({asks}) (3 min)\n  in its terminal:\n")
        for told, ago in ((1, 4), (1, 4), (2, 3)):       # once each time that it waits
            self.live("waiting", ago * MIN, waitingFor="permission prompt")
            self.run_it("--notify")
            self.assertEqual(len(self.sent()), told)

    def test_quiet_when_a_person_is_there_or_the_box_does_not_wait(self):
        self.transcript(self.person(200 * MIN), folder=self.boxed, ago=190 * MIN)
        for status, ago, more in (("waiting", 1, {"waitingFor": "permission prompt"}), ("waiting", 9, {"waitingFor": "dialog open"}),
                                  ("idle", 9, {}), ("busy", 190, {})):
            with self.subTest(status, **more):
                self.live(status, ago * MIN, **more)
                self.assertQuiet()
        self.cwd = self.outside
        self.transcript(self.person(20 * MIN))           # the same session, outside of a box
        (self.boxed / f"{SID}.jsonl").unlink()
        self.live("waiting", 9 * MIN, waitingFor="permission prompt")
        self.assertQuiet()

    def test_it_tells_how_to_see_the_tmux_of_the_box(self):
        self.transcript(self.person(20 * MIN), folder=self.boxed)
        for env, where in (({"TMUX": "/tmp/a, b/boxes,12,0", "TMUX_PANE": "%3"},
                            "in its terminal (to see it: tmux -S '/tmp/a, b/boxes' attach -t %3):\n"),
                           ({"TMUX": "", "TMUX_PANE": "%3"}, "in its terminal:\n"), ({}, "in its terminal:\n")):
            with self.subTest(env), subprocess.Popen(["sleep", "60"], env={"PATH": "/usr/bin:/bin", **env}) as agent_box:
                try:
                    self.live("waiting", 3 * MIN, waitingFor="permission prompt", name=f"x (box srt-1) (box podman-{agent_box.pid})")
                    self.assertFault(f"  {where}    answer the open question or permission\n")
                finally:
                    agent_box.kill()
        self.live("waiting", 3 * MIN, waitingFor="permission prompt", name="x (box srt-4194305)")    # no process has that pid
        self.assertFault("  in its terminal:\n")

    def test_quiet_when_the_box_is_gone(self):
        self.cwd = self.outside
        self.start()
        self.clone.rename(self.home / "trash")
        self.assertQuiet()
        (self.home / ".local/state/agent-box/github.com/me/demo").rename(self.home / "more trash")
        self.assertQuiet()

    def test_the_sessions_outside_are_told_first(self):
        for n in range(12):
            self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN), folder=self.boxed, sid=f"{n:08d}-0000-4000-8000-000000000005")
        self.cwd = self.outside
        self.transcript(self.rule(20 * MIN), self.unattended(20 * MIN))
        self.run_it("--notify")
        self.assertIn(f"claude --resume {SID}", self.sent()[0])


class Contract(unittest.TestCase):
    """The texts it looks for are still the ones the plugin writes."""

    def test_with_the_plugin(self):
        script = SCRIPT.read_text()
        guard, register = ((ROOT / "plugins/handoff/hooks" / n).read_text() for n in ("guard.ts", "register.ts"))
        rule = re.search(r'^ALONE_RULE = "(.+)"$', script, re.M)[1]
        self.assertIn(rule, guard)
        self.assertIn(rule, RULE)
        self.assertIn("Handoff ready, waiting for you: ${why.reason}. ${why.path}", register)
        self.assertIn("args: `resume ${path} unattended`", register)
        quota = (ROOT / "plugins/handoff/hooks/quota.ts").read_text()
        self.assertIn("`Handoff ready. The ${usedOf(quota)}: the next session starts by itself ` +", quota)
        self.assertIn("`when it resets, ${resetOf(quota)}, or when you change account. `", quota)
        self.assertIn("`in ${spell(resetsAt - at)} (${new Date(resetsAt).toISOString()})`", quota)
        self.assertEqual(re.search(r"^HOLD_MOST = (\d+) \* 3600", script, re.M)[1], re.search(r"HOLD_MS = (\d+) \* 60", quota)[1])

    def test_with_agent_box(self):
        script = (ROOT / "plugins/agent-box/bin/agent-box").read_text()
        for line in ("agent-box open srt|podman [claude arguments...", "MIRROR=$BOXES/$ID/mirror.git", "W=$BOXES/$ID/$KIND",
                     "REPO=$W/$NAME", "NAME=${ID##*/}", 'BOXES=$(readlink -f "$STATE/agent-box")'):
            self.assertIn(line, script)
        self.assertIn("BOX=$KIND-$$ ", script)
        self.assertIn("""(box {self.box})")""", (ROOT / "plugins/agent-box/lib/bridge.py").read_text())

    def test_version_is_where_the_release_reads_it(self):
        self.assertRegex(SCRIPT.read_text(), r'(?m)^VERSION="\d+\.\d+\.\d+"')


if __name__ == "__main__":
    unittest.main()
