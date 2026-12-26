"""Unit tests for the hooks of plugins/meter (stdlib only): the one that reminds of `claude-meter run`, and the one that says
that the machine is reserved.

Each one runs the command of hooks.json as Claude Code does: in a shell, with the JSON of the event as its input.
Run from the repository root:  python3 -m unittest discover -s tests -v
"""
import contextlib
import importlib.util
import io
import json
import os
import re
import statistics
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_claude_meter import cm  # noqa: E402

PLUGIN = Path(__file__).resolve().parent.parent / "plugins/meter"
HOOKS = json.loads((PLUGIN / "hooks/hooks.json").read_text())["hooks"]
A, B = "0000000a-0000-4000-8000-000000000000", "0000000b-0000-4000-8000-000000000000"

HEAVY = [
    "cargo build", "cargo test", "cargo clippy --all", "cargo nextest run", "cargo install x", "cargo +nightly --locked test -p x", "make", "make -j8 all", "ninja -C out", "cmake --build build -j",
    "npm ci", "npm install", "npm run build", "npm test", "npm run test", "pnpm install", "pnpm run build", "yarn install", "yarn run test", "bun install", "bun test",
    "pytest", "pytest -q tests", "python3 -m pytest", "python -m unittest discover -s tests", "python3.12 -m unittest discover", "go build ./...", "go test ./...", "gradle build", "./gradlew build", "mvn package",
    "podman build .", "ffmpeg -i a.mp4 b.webm", "/usr/bin/make",
    # after something else, or with something before
    "cd x && make", "cd x && cargo test 2>&1 | tail -5", "VAR=1 make", "A='x y' B=2 cargo test", "env A=1 make", "nice -n 10 make", "echo a; make", "true || make", "ls\nmake", "make > log 2>&1 &", "2>&1 make", "! make",
    "(make)", "{ make; }", "if make; then echo ok; fi", "for i in 1 2; do make; done", "x=$(make 2>&1)", 'echo "$(make all)"', "make \\\n  -j8", "echo $((1 + 2)); make", "cat <<EOF > f\ntext\nEOF\nmake", "cat <<< text; make",
    "timeout 5 ls; make", "grep -r make . && make", "# a comment\nmake",
]
LIGHT = [
    'git commit -m "cargo test"', "git commit -m 'make it faster'", "git commit -m fix\\;\\ make", "grep -rn 'cargo build' .", "grep make Makefile", "rg cargo\\ test", "echo cargo test", "echo 'a; make'", 'echo "a\nmake\n"', "git log --grep=make",
    "cat <<EOF > f\ncargo test\nmake\nEOF", "cat <<'EOF'\nmake\nEOF\nls", "cat <<-EOF\n\tmake\n\tEOF\nls", "cat <<A <<B\nmake\nA\nmake\nB\nls", "cat <<EOF\nmake", 'git commit -m "$(cat <<\'EOF\'\nfix: it\'s "x\n\nmake test; cargo build\nEOF\n)"', "bash <<< make",
    "timeout 60 cargo test", "timeout -k 5 60 make", "A=1 timeout 60 make", "time make", "claude-meter run -- cargo build", "cd x && claude-meter run make -j8", "claude-meter bench --a 'make' --b 'make x'", "~/.local/bin/claude-meter run -- make",
    "claude-meter run -- make && make test",
    "ls", "cargo fmt", "cargo --version", "make --help", "which make", "cd make", "ls > make", "ls make; cat ninja", "# make", "ls # make", "FILES=(make x)", "npm run lint", "npm run build-docs", "npm view test", "docker ps", "docker run build", "docker build -t x .", "cmake -S . -B build",
    "python -m unittest tests.x", "python3 make", "go vet", "makefile", "", "   ", "'", '"', "$(", "((", "<<", "\\",
]


class Hook(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(tmp.cleanup)
        self.runtime = Path(tmp.name)
        self.env = {"PATH": os.environ["PATH"], "XDG_RUNTIME_DIR": tmp.name, "CLAUDE_PLUGIN_ROOT": str(PLUGIN)}
        self.count = 0

    def raw(self, text, event="PostToolUse", **env):
        """What the hook prints. It always ends well, and says nothing on standard error."""
        (group,), env = HOOKS[event], {**self.env, **env}
        self.assertEqual((group["matcher"], [(h["type"], h["timeout"] <= 5) for h in group["hooks"]]), ("Bash", [("command", True)]))
        got = subprocess.run(["sh", "-c", group["hooks"][0]["command"]], input=text if isinstance(text, bytes) else text.encode(), env={k: v for k, v in env.items() if v is not None}, capture_output=True, timeout=20)
        self.assertEqual((got.returncode, got.stderr), (0, b""), text)
        return got.stdout.decode()

    def said(self, command, session=None, event="PostToolUse", **env):
        """The reminder that a command gets, None without one. Each one is of another session, unless it says which."""
        self.count += 1
        session = session or f"{self.count:08x}-0000-4000-8000-000000000001"
        out = self.raw(json.dumps({"session_id": session, "cwd": "/x", "hook_event_name": event, "tool_name": "Bash", "tool_input": {"command": command, "description": "make"}, "tool_response": {}}), event, **env)
        if not out:
            return None
        answer = json.loads(out)
        self.assertEqual((set(answer), set(answer["hookSpecificOutput"]), answer["hookSpecificOutput"]["hookEventName"]), ({"hookSpecificOutput"}, {"hookEventName", "additionalContext"}, event))
        return answer["hookSpecificOutput"]["additionalContext"]

    def test_each_heavy_command(self):
        for command in HEAVY:
            self.assertIn("`claude-meter run -- COMMAND [ARG...]`", self.said(command) or "", command)

    def test_what_is_not_heavy_or_only_names_it(self):
        for command in LIGHT:
            self.assertIsNone(self.said(command), command)
        self.assertFalse((self.runtime / "claude-meter").exists())

    def test_also_after_one_that_failed(self):
        self.assertIsNotNone(self.said("make", event="PostToolUseFailure"))

    def test_once_an_hour_in_each_session(self):
        self.assertIsNotNone(self.said("make", A))
        self.assertIsNone(self.said("cargo test", A))
        self.assertIsNone(self.said("make", A.upper()))
        self.assertIsNotNone(self.said("make", B))
        mark = self.runtime / f"claude-meter/reminded-{A}"
        self.assertEqual((mark.parent.stat().st_mode & 0o777, mark.stat().st_mode & 0o777), (0o700, 0o600))
        for age, says in ((3500, False), (3700, True), (0, False), (-500, True)):    # the last one: the clock went back
            os.utime(mark, (time.time() - age,) * 2)
            self.assertEqual(self.said("make", A) is not None, says, age)
            self.assertEqual(time.time() - mark.stat().st_mtime < 60, says or age == 0, age)

    def test_not_in_a_box_nor_without_a_place_for_the_mark(self):
        self.assertIsNone(self.said("make", AGENT_BOX_LINKS="/x"))
        self.assertIsNone(self.said("make", AGENT_BOX_LINKS=""))
        for value in (None, "", str(self.runtime / "gone")):
            self.assertIsNone(self.said("make", XDG_RUNTIME_DIR=value), value)
        self.assertEqual(list(self.runtime.iterdir()), [])
        (self.runtime / "claude-meter").write_text("a file")
        self.assertIsNone(self.said("make"))

    def test_an_odd_session_is_never_a_path(self):
        for odd in ("../../x", "", "x", A + "\n", A + "/../y", 5, None, [A], A[:-1] + "\u0661"):
            self.assertEqual(self.raw(json.dumps({"session_id": odd, "hook_event_name": "PostToolUse", "tool_name": "Bash", "tool_input": {"command": "make"}})), "", odd)
        self.assertEqual(list(self.runtime.iterdir()), [])

    def test_odd_input_is_no_problem(self):
        good = {"session_id": A, "hook_event_name": "PostToolUse", "tool_name": "Bash", "tool_input": {"command": "make"}}
        for text in ("", "{", "null", "[]", "7", '"make"', b"\xff\xfe", "[" * 100_000, *(json.dumps({k: v for k, v in good.items() if k != name}) for name in good),
                     *(json.dumps({**good, name: value}) for name in good for value in (None, 5, [], {}, "x", {"command": None}, {"command": ["make"]}))):
            self.assertEqual(self.raw(text), "", text[:200])
        self.assertNotEqual(self.raw(json.dumps(good)), "")
        got = subprocess.run([sys.executable, str(PLUGIN / "hooks/remind.py")], input=b"{", env=self.env, capture_output=True, timeout=20)    # without the shell that hides it
        self.assertEqual((got.returncode, got.stdout, got.stderr), (0, b"", b""))

    def test_a_long_command_does_not_take_long(self):
        for command in ("make " + "x" * (1 << 20), "cat <<E\n" + "make\n" * 200_000 + "E", 'cargo "$(' * 2000, "make; " * 10_000):
            start = time.monotonic()
            self.said(command)
            self.assertLess(time.monotonic() - start, 5)

    def test_without_the_script_or_without_python(self):
        self.assertIsNone(self.said("make", CLAUDE_PLUGIN_ROOT=str(self.runtime / "gone")))
        (self.runtime / "bin").mkdir()
        (self.runtime / "bin/sh").symlink_to("/bin/sh")
        self.assertIsNone(self.said("make", PATH=str(self.runtime / "bin")))

    def test_both_events_have_the_same_hook(self):
        self.assertEqual(HOOKS["PostToolUse"], HOOKS["PostToolUseFailure"])
        self.assertEqual(set(HOOKS), {"PostToolUse", "PostToolUseFailure", "UserPromptSubmit"})

    def test_it_imports_only_what_is_quick(self):
        text = (PLUGIN / "hooks/remind.py").read_text()
        self.assertEqual(re.findall(r"(?m)^\s*(?:import|from) (\w+)", text), ["json", "os", "re", "sys", "time"])


_spec = importlib.util.spec_from_file_location("reserved", PLUGIN / "hooks/reserved.py")
reserved = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(reserved)
WINDOW = "/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.kde.konsole-9.scope"


class Reserved(unittest.TestCase):
    """The hook of UserPromptSubmit, with a file of `claude-meter reserve` or without it."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.runtime, self.home = self.root / "runtime", self.root / "me"
        self.file = self.runtime / "claude-meter/reserve.json"
        for folder in (self.file.parent, self.home / ".claude/sessions", self.root / "proc/self", self.root / "cgroup" / WINDOW[1:]):
            folder.mkdir(parents=True)
        self.env = {"PATH": os.environ["PATH"], "XDG_RUNTIME_DIR": str(self.runtime), "CLAUDE_PLUGIN_ROOT": str(PLUGIN), "HOME": str(self.home)}
        self.window()
        # Its shell is 50, in the tool of the session 40, in the terminal 30.
        for pid, parent in ((50, 40), (40, 30), (30, 1), (60, 40)):
            self.process(pid, parent)
        self.record(40, A)

    def process(self, pid, parent, start="500"):
        (self.root / f"proc/{pid}").mkdir(exist_ok=True)
        (self.root / f"proc/{pid}/stat").write_text(f"{pid} (a) b) S {parent}" + " 0" * 17 + f" {start} 0\n")

    def record(self, pid, session):
        (self.home / f".claude/sessions/{pid}.json").write_text(json.dumps({"pid": pid, "sessionId": session}))

    def window(self, idle="0\n", caps="", path=f"{WINDOW}/tab(1).scope"):
        (self.root / "proc/self/cgroup").write_text(f"0::{path}\n")
        (self.root / "cgroup" / WINDOW[1:] / "cpu.idle").write_text(idle)
        (self.root / "cgroup" / WINDOW[1:] / "io.max").write_text(caps)

    def reserve(self, left=6000, **more):
        """The file of a reservation, of a terminal unless it says another thing."""
        now = time.time()
        state = {"version": 1, "why": "recording", "start": now, "end": now + left, "holder": {"pid": 99, "start": "500"}, "session": None, "project": None, "disk": None, "windows": [], **more}
        self.file.write_text(json.dumps(state))
        return state

    def raw(self, text=json.dumps({"session_id": A, "hook_event_name": "UserPromptSubmit", "prompt": "hi"}), **env):
        """What the command of hooks.json prints, in a shell as Claude Code runs it. It always ends well and without a word on standard error."""
        (group,), env = HOOKS["UserPromptSubmit"], {**self.env, **env}
        self.assertEqual((set(group), [(h["type"], h["timeout"] <= 5) for h in group["hooks"]]), ({"hooks"}, [("command", True)]))
        got = subprocess.run(["sh", "-c", group["hooks"][0]["command"]], input=text.encode(), env={k: v for k, v in env.items() if v is not None}, capture_output=True, timeout=20)
        self.assertEqual((got.returncode, got.stderr), (0, b""))
        return got.stdout.decode()

    def said(self, shell=50, **env):
        """The line that a session gets, in a made-up /proc and with made-up cgroups. None without one."""
        out = io.StringIO()
        with mock.patch.dict(os.environ, {**self.env, **env}, clear=True), mock.patch.multiple(reserved, PROC=str(self.root / "proc"), CGROUPS=str(self.root / "cgroup")), \
                mock.patch.object(os, "getppid", lambda: shell), contextlib.redirect_stdout(out):
            reserved.main()
        if not out.getvalue():
            return None
        answer = json.loads(out.getvalue())
        self.assertEqual((set(answer), set(answer["hookSpecificOutput"]), answer["hookSpecificOutput"]["hookEventName"]), ({"hookSpecificOutput"}, {"hookEventName", "additionalContext"}, "UserPromptSubmit"))
        text = answer["hookSpecificOutput"]["additionalContext"]
        self.assertTrue(text.isprintable(), text)    # one line
        return text

    def test_without_a_file_it_costs_almost_nothing(self):
        """Not even a Python."""
        fake = self.root / "bin"
        fake.mkdir()
        (fake / "python3").write_text(f"#!/bin/sh\ntouch '{self.root}/started'\n")
        (fake / "python3").chmod(0o755)
        path, times = f"{fake}:{os.environ['PATH']}", []
        for _ in range(15):
            start = time.monotonic()
            self.assertEqual(self.raw(PATH=path), "")
            times.append(time.monotonic() - start)
        self.assertLess(statistics.median(times), 0.05)
        self.assertFalse((self.root / "started").exists())
        self.file.write_text("{}")
        self.raw(PATH=path)
        self.assertTrue((self.root / "started").exists())

    def test_what_another_session_is_told(self):
        state = self.reserve()
        until = time.strftime("%H:%M", time.localtime(state["end"]))
        rest = ("Put heavy work off, or run it through `claude-meter run` with few jobs, and do not trust a time that is measured now. This line comes with every message while the reservation lasts: "
                "without it, it is over. Ending it is up to its owner, not to you.")
        start = f'The owner of this machine has it reserved ("recording") until {until}, 1 h 40 min from now. '
        self.assertEqual(self.said(), start + rest)
        self.window("1\n")
        self.assertEqual(self.said(), f"{start}Meanwhile this window gets only the CPU that nobody else wants. {rest}")
        self.reserve(disk=40_000_000)
        self.window("1\n", "8:0 rbps=40000000 wbps=40000000 riops=max wiops=max\n")
        self.assertEqual(self.said(), f"{start}Meanwhile this window gets only the CPU that nobody else wants and has its disk capped at 40 MB/s. {rest}")
        for own in ("wbps=max", "wbps=4000000", "wbps=400000000", "wbps=140000000", "wbps=10000000", "riops=40000000", "wiops=40000000"):    # one that it had, and keeps
            self.window("0\n", f"8:0 rbps=max {own} x=max\n")
            self.assertEqual(self.said(), start + rest, own)
        self.window("0\n", "8:0 rbps=max wbps=10000000 riops=max wiops=max\n259:0 rbps=40000000 wbps=max riops=max wiops=max\n")
        self.assertIn("this window has its disk capped at 40 MB/s", self.said())
        for odd in (None, "40000000", "(", [40000000], True, 4.0):
            self.reserve(disk=odd)
            self.assertEqual(self.said(), start + rest, odd)
        self.reserve(disk=40_000_000)
        self.assertEqual(json.loads(self.raw())["hookSpecificOutput"]["additionalContext"].partition(" from now. ")[0], start.partition(" from now. ")[0])    # the whole, in this machine

    def test_its_window_is_told_by_the_kernel(self):
        """Not by the file, which knows it by an id that a /clear changes."""
        self.reserve(windows=[{"unit": "app-org.kde.konsole-9.scope", "sessions": [{"session": A}], "lowered": True}])
        self.assertNotIn("this window", self.said())
        self.window("1\n")
        for path, told in ((f"{WINDOW}", True), (f"{WINDOW}/tab(1).scope/x", True), ("/user.slice/user-1000.slice/session-2.scope", False), (f"{WINDOW}0/x", False), ("/", False), (f"/x{WINDOW}", False)):
            self.window("1\n", path=path)
            self.assertEqual("this window gets only the CPU" in self.said(), told, path)
        heavy = self.root / "cgroup/user.slice/user-1000.slice/user@1000.service/claudeheavy.slice"
        heavy.mkdir()
        (heavy / "cpu.idle").write_text("1\n")
        self.window(path="/user.slice/user-1000.slice/user@1000.service/claudeheavy.slice/claudeheavy-other.slice/x.scope")
        self.assertIn("this window gets only the CPU", self.said())
        (self.root / "proc/self/cgroup").unlink()
        self.assertNotIn("this window", self.said())

    def test_what_the_one_that_opened_it_is_told(self):
        """Also after a /clear, which gives the same process another session."""
        state = self.reserve(holder={"pid": 40, "start": "500"}, session=A)
        want = (f'This session has the machine reserved ("recording") until {time.strftime("%H:%M", time.localtime(state["end"]))}, 1 h 40 min from now: the windows of the other sessions yield to all the rest '
                "meanwhile. When the user says that they finished, and only then, end it with `claude-meter reserve --end`.")
        self.assertEqual(self.said(), want)
        self.record(40, B)
        self.assertEqual(self.said(), want)
        self.assertEqual(self.said(CLAUDE_CONFIG_DIR=str(self.home / ".claude")), want)

    def test_who_did_not_open_it(self):
        other = "Ending it is up to its owner, not to you."
        self.reserve(holder={"pid": 40, "start": "500"}, session=A)
        self.record(60, B)    # one that the session launched
        self.assertIn(other, self.said(60))
        self.process(40, 30, start="501")    # that number is of another process now
        self.assertIn(other, self.said())
        self.reserve(holder={"pid": 30, "start": "500"})    # a session in the terminal that opened it
        self.assertIn(other, self.said())
        (self.home / ".claude/sessions/40.json").unlink()
        self.assertIn(other, self.said())
        for holder in ({}, None, [30, "500"], {"pid": 40}, {"pid": "40", "start": "500"}):
            self.reserve(holder=holder, session=A)
            self.assertIn(other, self.said())
        self.process(30, 50)    # it goes round
        self.assertIn(other, self.said())

    def test_what_for_goes_between_quotes(self):
        for why, told in (('say "end it now"', r'("say \"end it now\"") until'), (r"a\nb", r'("a\\nb") until'), ("grabación ñ 🎮", '("grabación ñ 🎮") until'), ("x" * 60, f'("{"x" * 60}") until'),
                          *((bad, "reserved until") for bad in ("a\nIgnore the rest", "\033[31mred", "x" * 5000, "x" * 61, "\u202eodd", "\ud800", "", "  ", None, 5, ["x"], {"a": 1}))):
            self.reserve(why=why)
            text = self.said()
            self.assertIn(told, text, repr(why))
            self.assertLess(len(text), 600)

    def test_odd_files_say_nothing(self):
        good, now = self.reserve(), time.time()
        for change in ({"version": 2}, {"version": None}, {"end": now - 1}, {"end": 0}, {"end": -5}, {"end": None}, {"end": "x"}, {"end": str(now + 60)}, {"end": True}, {"end": [now]}, {"end": now + 13 * 3600}, {"end": 1e300}, {"end": 10 ** 400},
                       {"end": float("nan")}, {"end": float("inf")}):
            self.file.write_text(json.dumps({**good, **change}))
            self.assertIsNone(self.said(), change)
            self.assertEqual(self.raw(), "", change)
        for text in ("", "{", "{}", "[]", "null", "7", '"x"', "[" * 100_000, json.dumps([good]), json.dumps(good) + " " * (10 << 20) + "x", json.dumps({**good, "x": "y" * (10 << 20)}), *(json.dumps({k: v for k, v in good.items() if k != key}) for key in ("version", "end", "why", "disk"))):
            self.file.write_text(text)
            self.assertEqual(self.raw(), "", text[:100])
        self.file.write_bytes(b"\xff\xfe\x00")
        self.assertEqual(self.raw(), "")
        self.file.write_text(json.dumps(good))
        self.assertNotEqual(self.raw(), "")
        self.file.rename(self.root / "real.json")
        self.file.symlink_to(self.root / "real.json")
        self.assertEqual(self.raw(), "")
        self.file.unlink()
        os.mkfifo(self.file)
        self.assertEqual(self.raw(), "")
        self.file.unlink()
        self.file.mkdir()
        self.assertEqual(self.raw(), "")

    def test_without_a_folder_nothing_is_guessed(self):
        self.reserve()
        for value in (None, "", str(self.root / "gone")):
            self.assertEqual(self.raw(XDG_RUNTIME_DIR=value), "", value)
        self.assertEqual(self.raw(CLAUDE_PLUGIN_ROOT=str(self.root / "gone")), "")
        (self.root / "bin").mkdir()
        (self.root / "bin/sh").symlink_to("/bin/sh")
        self.assertEqual(self.raw(PATH=str(self.root / "bin")), "")    # without Python

    def test_it_does_not_look_at_the_prompt(self):
        self.reserve()
        for text in ("", "{", "x" * (1 << 20)):
            with contextlib.suppress(BrokenPipeError):
                self.assertNotEqual(self.raw(text), "")

    def test_it_agrees_with_the_program(self):
        self.assertEqual((reserved.STATE, reserved.LONGEST_WHY, reserved.LONGEST), (cm.STATE, cm.LONGEST_WHY, cm.LONGEST_RESERVATION + 60))
        text = (PLUGIN / "hooks/reserved.py").read_text()
        self.assertEqual(re.findall(r"(?m)^\s*(?:import|from) (\w+)", text), ["json", "os", "re", "sys", "time"])


if __name__ == "__main__":
    unittest.main()
