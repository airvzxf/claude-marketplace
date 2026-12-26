"""Unit tests for the hook of plugins/meter that reminds of `claude-meter run` (stdlib only).

Each one runs the command of hooks.json as Claude Code does: in a shell, with the JSON of the event as its input.
Run from the repository root:  python3 -m unittest discover -s tests -v
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

PLUGIN = Path(__file__).resolve().parent.parent / "plugins/meter"
HOOKS = json.loads((PLUGIN / "hooks/hooks.json").read_text())["hooks"]
A, B = "0000000a-0000-4000-8000-000000000000", "0000000b-0000-4000-8000-000000000000"

HEAVY = [
    "cargo build", "cargo test", "cargo clippy --all", "cargo nextest run", "cargo install x", "cargo +nightly --locked test -p x", "make", "make -j8 all", "ninja -C out", "cmake --build build -j",
    "npm ci", "npm install", "npm run build", "npm test", "npm run test", "pnpm install", "pnpm run build", "yarn install", "yarn run test", "bun install", "bun test",
    "pytest", "pytest -q tests", "python3 -m pytest", "python -m unittest discover -s tests", "python3.12 -m unittest discover", "go build ./...", "go test ./...", "gradle build", "./gradlew build", "mvn package",
    "podman build .", "docker build -t x .", "ffmpeg -i a.mp4 b.webm", "/usr/bin/make",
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
    "ls", "cargo fmt", "cargo --version", "make --help", "which make", "cd make", "ls > make", "ls make; cat ninja", "# make", "ls # make", "FILES=(make x)", "npm run lint", "npm run build-docs", "npm view test", "docker ps", "docker run build", "cmake -S . -B build",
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
        self.assertEqual(set(HOOKS), {"PostToolUse", "PostToolUseFailure"})

    def test_it_imports_only_what_is_quick(self):
        text = (PLUGIN / "hooks/remind.py").read_text()
        self.assertEqual(re.findall(r"(?m)^\s*(?:import|from) (\w+)", text), ["json", "os", "re", "sys", "time"])


if __name__ == "__main__":
    unittest.main()
