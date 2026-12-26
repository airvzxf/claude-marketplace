"""Unit tests for `run` of plugins/meter/bin/claude-meter (stdlib only).

The program is a real process, which becomes the command. systemctl and busctl are scripts first in the PATH, and what the
kernel says of the cgroups is made up in a temporary folder, so no systemd is asked for anything.
Run from the repository root:  python3 -m unittest discover -s tests -v
"""
import fcntl
import json
import os
import shutil
import signal
import subprocess
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_claude_meter import SCRIPT, Case, cm, sid  # noqa: E402

OUTER = cm.outer_slice()
# What every fake does first: its name and its arguments go to the log, in one line, and whether the lock is free.
LOG = """#!/bin/sh
{ printf %s "${0##*/}"; printf '\\037%s' "$@"; echo; } >> "$FAKE/log"
flock -nx "$XDG_RUNTIME_DIR/claude-meter/slices.lock" echo free >> "$FAKE/log"
"""
SYSTEMCTL = LOG + """
case "$FAIL:$4" in
hang:*) exec sleep 30 ;;
outer:claudeheavy.slice | inner:claudeheavy-*) echo 'something before' >&2; echo 'Failed to set unit properties: no' >&2; exit 1 ;;
esac
mkdir -p "$FAKE/cgroup$OUTER"
case $4 in
claudeheavy.slice) [ "$FAIL" = idle ] || echo 1 > "$FAKE/cgroup$OUTER/cpu.idle" ;;
*) mkdir -p "$FAKE/cgroup$OUTER/$4"; : > "$FAKE/cgroup$OUTER/$4/io.stat" ;;
esac
"""
BUSCTL = LOG + """
echo 'o "/org/freedesktop/systemd1/job/7"'
[ "$FAIL" != bus ] || exit 1
[ "$FAIL" != never ] || exit 0
{ sleep 0.05; echo "0::$OUTER/${17}/$8" > "$FAKE/proc/self/cgroup"; } > /dev/null 2>&1 &
"""
MAIN = ("import importlib.machinery, importlib.util, os, sys\nl = importlib.machinery.SourceFileLoader('cm', sys.argv[1])\n"
        "s = importlib.util.spec_from_loader('cm', l); cm = importlib.util.module_from_spec(s); l.exec_module(cm)\ninit = cm.Places.__init__\n"
        "def fake(self):\n    init(self); self.proc, self.cgroups = (f'{sys.argv[2]}/{x}' for x in ('proc', 'cgroup'))\n"
        "cm.Places.__init__ = fake\ncm.ASKING, cm.MOVING = map(float, sys.argv[3].split(','))\nsys.exit(cm.main(sys.argv[4:]))\n")
SEEN = "import json, os, sys; print(json.dumps([sys.argv[1:], os.nice(0), sys.stdin.read()]))"


class Run(Case):
    waits = "10,10"

    def setUp(self):
        super().setUp()
        self.fake, self.bin, self.runtime = (self.home.parent / x for x in ("fake", "bin", "runtime"))
        for folder in (self.fake / "proc/self", self.fake / "cgroup", self.bin, self.runtime):
            folder.mkdir(parents=True)
        self.now("/user.slice/tab(1).scope")
        for name, text in (("systemctl", SYSTEMCTL), ("busctl", BUSCTL)):
            (self.bin / name).write_text(text)
            (self.bin / name).chmod(0o755)
        os.environ.update(PATH=f"{self.bin}:/usr/bin:/bin", XDG_RUNTIME_DIR=str(self.runtime), PYTHONDONTWRITEBYTECODE="1", CLAUDE_CODE_SESSION_ID=sid(1),
                          FAKE=str(self.fake), OUTER=OUTER, FAIL="")

    def now(self, path):
        (self.fake / "proc/self/cgroup").write_text(f"0::{path}\n")

    def start(self, *words, **more):
        return subprocess.Popen([sys.executable, "-c", MAIN, str(SCRIPT), str(self.fake), self.waits, "run", *words], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, **more)

    def command(self, *words, given="", code=0, **more):
        """What a command printed, once `run` became it."""
        p = self.start(*words, **more)
        out, self.stderr = p.communicate(given, timeout=30)
        self.assertEqual(p.returncode, code, self.stderr)
        self.pid = p.pid
        return out

    def seen(self, *args, **more):
        """The arguments, the nice and the standard input that a command gets."""
        return json.loads(self.command("--", sys.executable, "-c", SEEN, *args, **more))

    def calls(self):
        log = self.fake / "log"
        text = log.read_text() if log.exists() else ""
        log.unlink(missing_ok=True)
        return [line.split("\x1f") for line in text.splitlines()]

    def slices(self):
        """The slice that each call to busctl asked for."""
        return [call[17] for call in self.calls() if call[0] == "busctl"]

    def nicer(self):
        return min(19, os.nice(0) + 19)

    def assert_note(self, why):
        self.assertRegex(self.stderr, rf"\Aclaude-meter: the command could not yield fully, and runs with nice {self.nicer()}: {why}\n\Z")

    # ---- with systemd

    def test_the_exact_calls(self):
        inner = f"claudeheavy-{sid(1).replace('-', '')}.slice"
        self.assertEqual((self.seen(), self.stderr), ([[], os.nice(0), ""], ""))
        *properties, bus = self.calls()    # `free` is in none: the lock was held in all of them
        self.assertEqual(properties, [["systemctl", "--user", "set-property", "--runtime", "claudeheavy.slice", "CPUWeight=idle", "IOAccounting=yes"],
                                      ["systemctl", "--user", "set-property", "--runtime", inner, "IOAccounting=yes", "CPUWeight=100"]])
        scope = bus.pop(8)
        self.assertRegex(scope, rf"\Aclaudeheavy-run-{self.pid}-[0-9a-f]{{8}}\.scope\Z")
        self.assertEqual(bus, ["busctl", "--user", "call", "org.freedesktop.systemd1", "/org/freedesktop/systemd1", "org.freedesktop.systemd1.Manager", "StartTransientUnit",
                               "ssa(sv)a(sa(sv))", "fail", "4", "PIDs", "au", "1", str(self.pid), "Slice", "s", inner, "CollectMode", "s", "inactive-or-failed",
                               "IOAccounting", "b", "true", "0"])

    def test_what_is_ready_is_not_asked_again(self):
        self.seen()
        self.calls()
        self.now("/user.slice/tab(1).scope")
        self.seen()
        self.assertEqual([call[0] for call in self.calls()], ["busctl"])
        os.environ["CLAUDE_CODE_SESSION_ID"] = sid(2)
        self.now("/user.slice/tab(1).scope")
        self.seen()
        self.assertEqual([call[:5] for call in self.calls()][0], ["systemctl", "--user", "set-property", "--runtime", f"claudeheavy-{sid(2).replace('-', '')}.slice"])

    def test_what_is_already_inside_runs_directly(self):
        self.now(f"{OUTER}/claudeheavy-other.slice/claudeheavy-run-1-0a.scope")
        self.assertEqual((self.seen(), self.stderr, self.calls()), ([[], os.nice(0), ""], "", []))
        self.now("/user.slice/claudeheavy.slice.d/xclaudeheavy.slice")    # and these are not inside
        self.seen()
        self.assertEqual(len(self.calls()), 3)

    def test_the_lock_is_free_for_the_command(self):
        path = self.runtime / "claude-meter/slices.lock"
        self.assertEqual(self.command("flock", "-nx", str(path), "echo", "free"), "free\n")
        self.assertEqual(path.parent.stat().st_mode & 0o777, 0o700)

    def test_two_at_once_do_not_wait_for_each_other(self):
        path = self.runtime / "claude-meter/slices.lock"
        path.parent.mkdir(mode=0o700)
        with open(path, "w") as f:
            fcntl.flock(f, fcntl.LOCK_SH)
            self.seen()
        self.assertEqual(self.stderr, "")

    # ---- the session

    def test_an_odd_session_never_reaches_the_name_of_a_unit(self):
        for odd in ("../../x", "a/b", "..", sid(1) + "\n", "\n" + sid(1), sid(1) + "/x", "x" * 5000, sid(1)[:-1], "", sid(1).replace("-", ""), sid(1)[:-1] + "\u0661", "$(id)"):
            os.environ["CLAUDE_CODE_SESSION_ID"] = odd
            self.now("/user.slice/tab(1).scope")
            self.seen()
            self.assertEqual({word for call in self.calls() for word in call if word.endswith(".slice")} - {"claudeheavy.slice"}, {"claudeheavy-other.slice"}, repr(odd))
            shutil.rmtree(self.fake / "cgroup")
        os.environ["CLAUDE_CODE_SESSION_ID"] = sid(0xABCDEF).upper()
        self.now("/user.slice/tab(1).scope")
        self.seen()
        self.assertEqual(self.slices(), [f"claudeheavy-{sid(0xABCDEF).replace('-', '')}.slice"])

    def test_without_the_variable_it_is_the_nearest_process_above_with_a_record(self):
        del os.environ["CLAUDE_CODE_SESSION_ID"]
        records = self.home / ".claude/sessions"
        records.mkdir(parents=True)
        for pid, parent in ((os.getpid(), 71), (71, 72), (72, 73), (73, 1), (80, 1)):    # this test is the shell that calls it
            (self.fake / f"proc/{pid}").mkdir()
            (self.fake / f"proc/{pid}/stat").write_text(f"{pid} (x) S {parent}" + " 0" * 17 + " 500 0\n")
        for pid, id_ in ((72, sid(7)), (73, sid(8)), (80, sid(9)), (71, "../odd")):
            (records / f"{pid}.json").write_text(json.dumps({"pid": pid, "sessionId": id_, "procStart": "500", "cwd": "/x"}))
        self.seen()
        self.assertEqual(self.slices(), [f"claudeheavy-{sid(7).replace('-', '')}.slice"])
        (self.fake / "proc/72/stat").write_text("72 (x) S 72" + " 0" * 17 + " 500 0\n")    # it goes round, and it tells nothing
        (records / "72.json").unlink()
        self.now("/user.slice/tab(1).scope")
        self.seen()
        self.assertEqual(self.slices(), ["claudeheavy-other.slice"])

    # ---- the command

    def test_arguments_and_standard_input_arrive_as_they_are(self):
        args = ["a b", "'", '"$HOME"', "-x", "--", "--help", "", "a\nb", "*", "\\", "ñ"]
        self.assertEqual(self.seen(*args, given="some\ninput"), [args, os.nice(0), "some\ninput"])
        self.assertEqual(self.command("printf", "%s|", "-V", "--version", "run"), "-V|--version|run|")    # without the --
        (self.bin / "-odd").write_text("#!/bin/sh\necho odd $1\n")
        (self.bin / "-odd").chmod(0o755)
        self.assertEqual(self.command("--", "-odd", "-x"), "odd -x\n")

    def test_the_exit_status_is_that_of_the_command(self):
        for code in (0, 1, 5, 255):
            self.command("sh", "-c", f"exit {code}", code=code)
        self.command("sh", "-c", "kill -9 $$", code=-9)

    def test_what_cannot_run_gives_what_a_shell_does(self):
        (self.home / "text").write_text("x")
        for word, code, why in (("no-such-command", 127, "No such file or directory"), (str(self.home / "gone"), 127, "No such file or directory"),
                                (str(self.home / "text"), 126, "Permission denied"), (str(self.home), 126, "Permission denied"), (str(self.home / "text/x"), 126, "Not a directory")):
            self.assertEqual((self.command(word, code=code), self.stderr), ("", f"claude-meter: {word}: {why}\n"))

    def test_a_script_without_its_first_line_runs_as_in_a_shell(self):
        (self.bin / "plain-script").write_text('echo "$1 $#"\nexit 4\n')
        (self.bin / "plain-script").chmod(0o755)
        self.assertEqual(self.command("plain-script", "a b", "c", code=4), "a b 2\n")

    def test_the_command_gets_what_it_would_have_without_it(self):
        """Its variables, its umask and its signals."""
        os.environ.update(LANG="C", CLAUDE_CODE_SESSION_ID=sid(1))
        for name in ("LC_ALL", "LC_CTYPE"):
            os.environ.pop(name, None)
        show = "import os, re, signal; os.environ.pop('LC_CTYPE') if '\\0LC_CTYPE=' not in '\\0' + open('/proc/self/environ').read() else 0; m = os.umask(0); " \
               "print(sorted(os.environ.items()), m, re.findall('SigBlk.*|ShdPnd.*', open('/proc/self/status').read()))"
        direct = subprocess.run([sys.executable, "-c", show], capture_output=True, text=True, check=True).stdout
        self.assertEqual(self.command(sys.executable, "-c", show), direct)
        self.assertEqual(self.command("env"), subprocess.run(["env"], capture_output=True, text=True, check=True).stdout)
        ignored = int(self.command("grep", "SigIgn", "/proc/self/status").split()[1], 16)
        self.assertEqual([x.name for x in (signal.SIGPIPE, signal.SIGXFSZ) if ignored >> x - 1 & 1], [])    # Python ignores these
        self.assertEqual(bool(ignored >> signal.SIGINT - 1 & 1), signal.getsignal(signal.SIGINT) == signal.SIG_IGN)    # as in this test: a shell's & leaves it ignored

    # ---- without systemd, or with one that does not do it

    def once(self, why, **more):
        """The command ran once, with its input and its exit status, and a note says why it did not yield."""
        ran = self.home / "ran"
        ran.write_text("")
        got = self.command("sh", "-c", f'echo x >> "{ran}"; cat; nice; exit 7', given="in\n", code=7, **more)
        self.assertEqual((got, ran.read_text()), (f"in\n{self.nicer()}\n", "x\n"))
        self.assert_note(why)

    def test_without_systemd_it_runs_once_with_a_note(self):
        (self.bin / "systemctl").unlink()
        for name in ("sh", "cat", "nice"):
            (self.bin / name).symlink_to(shutil.which(name))
        os.environ["PATH"] = str(self.bin)
        self.once("systemctl: No such file or directory")
        (self.bin / "systemctl").write_text(SYSTEMCTL)    # and it cannot be run
        self.once("systemctl: Permission denied")

    def test_without_the_folder_of_the_user_nothing_is_asked(self):
        for value in (None, "", str(self.home / "gone")):
            os.environ.pop("XDG_RUNTIME_DIR")
            if value is not None:
                os.environ["XDG_RUNTIME_DIR"] = value
            self.once("there is no XDG_RUNTIME_DIR, so no systemd of the user" if not value else "its lock is taken")
            self.assertEqual(self.calls(), [])
            os.environ["XDG_RUNTIME_DIR"] = ""

    def test_a_systemd_that_fails(self):
        for fail, why, calls in (("outer", "systemctl: Failed to set unit properties: no", 1), ("inner", "systemctl: Failed to set unit properties: no", 2), ("bus", "busctl: exit status 1", 3)):
            shutil.rmtree(self.fake / "cgroup", ignore_errors=True)
            os.environ["FAIL"] = fail
            self.once(why)
            self.assertEqual(len(self.calls()), calls, fail)

    def test_a_systemd_that_does_not_answer(self):
        self.waits, os.environ["FAIL"] = "0.3,10", "hang"
        start = time.monotonic()
        self.once("systemctl did not answer in time")
        self.assertLess(time.monotonic() - start, 15)

    def test_a_systemd_that_says_yes_and_does_nothing(self):
        self.waits, os.environ["FAIL"] = "10,0.2", "never"
        self.once(r"systemd said yes, and did not move it in 0\.2 seconds")
        self.now("/user.slice/tab(1).scope")
        self.waits, os.environ["FAIL"] = "10,10", "idle"    # it moves it, but to a slice like any other
        shutil.rmtree(self.fake / "cgroup")
        self.once("claudeheavy.slice has no idle priority")

    def test_with_the_lock_taken(self):
        self.waits = "0.2,10"
        path = self.runtime / "claude-meter/slices.lock"
        path.parent.mkdir(mode=0o700)
        with open(path, "w") as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            self.once("its lock is taken")
        self.assertEqual(self.calls(), [])

    def test_whatever_goes_wrong_the_command_runs(self):
        (self.fake / "proc/self/cgroup").unlink()    # as on macOS
        os.environ["FAIL"] = "never"
        self.waits = "10,0.1"
        self.once("systemd said yes, and did not move it in 0.1 seconds")
        for spoil in (lambda: (self.runtime / "claude-meter").write_text("a file"), lambda: self.runtime.chmod(0o500)):
            shutil.rmtree(self.runtime)
            self.runtime.mkdir()
            spoil()
            self.once(".*")
        self.runtime.chmod(0o700)

    def test_a_note_that_nobody_can_read_does_not_stop_it(self):
        os.environ["XDG_RUNTIME_DIR"] = ""
        got = subprocess.run(["sh", "-c", '"$0" "$@" 2>&-', sys.executable, "-c", MAIN, str(SCRIPT), str(self.fake), self.waits, "run", "echo", "ran"], capture_output=True, text=True, timeout=30)
        self.assertEqual((got.stdout, got.returncode), ("ran\n", 0))

    # ---- the command line, and the first lines of the file

    def test_what_is_no_command(self):
        for argv, text in (((), "it needs a command"), (("--nice", "make"), "unrecognized arguments"), (("-c", "make"), "unrecognized arguments")):
            self.assertEqual(self.command(*argv, code=2), "")
            self.assertIn(text, self.stderr)
        for argv in (("--help",), ("-h", "make")):
            out = self.command(*argv)
            self.assertIn("claude-meter run -- bash -c 'make && make test'", out)
            self.assertTrue(out.startswith("usage: claude-meter run [--] COMMAND [ARG...]\n"), out)
        self.assertEqual(self.calls(), [])

    def test_the_file_starts_by_itself(self):
        """Through a link, as from ~/.local/bin, and in a folder with files that Python could take for its own."""
        real, there = self.home / "plugin/bin", self.home / "links"
        for folder in (real, there):
            folder.mkdir(parents=True)
        shutil.copy2(SCRIPT, real / "claude-meter")
        (there / "claude-meter").symlink_to(real / "claude-meter")
        for name in ("json", "os", "importlib", "argparse"):
            (self.home / f"{name}.py").write_text("raise SystemExit('the wrong one')\n")
        os.environ["XDG_RUNTIME_DIR"] = ""
        for argv, code, out in ((("run", "sh", "-c", 'echo "$1"; exit 6', "x", "a  b"), 6, "a  b\n"), (("--version",), 0, f"claude-meter {cm.VERSION}\n"), (("run", "no-such"), 127, "")) * 2:
            got = subprocess.run([str(there / "claude-meter"), *argv], cwd=self.home, capture_output=True, text=True, timeout=30)
            self.assertEqual((got.returncode, got.stdout), (code, out), got.stderr)
        self.assertEqual([x.name for x in there.iterdir()], ["claude-meter"])
        self.assertEqual(len(list((real / "__pycache__").iterdir())), 1)    # what makes the next start quick
        text = (real / "claude-meter").read_text()
        (real / "claude-meter").write_text(text.replace(f'VERSION = "{cm.VERSION}"', 'VERSION = "9.9.9"').replace('h.error("it needs a command")', "h.error(VERSION)"))
        got = subprocess.run([str(there / "claude-meter"), "run"], capture_output=True, text=True, timeout=30)
        self.assertIn("9.9.9", got.stderr)    # a new version of the file is seen


if __name__ == "__main__":
    unittest.main()
