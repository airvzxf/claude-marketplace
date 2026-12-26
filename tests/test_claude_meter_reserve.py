"""Unit tests for `reserve` of plugins/meter/bin/claude-meter (stdlib only).

systemctl and systemd-run are scripts first in the PATH, which keep what each unit has in a file and run the service of a
reservation as systemd does: its main process and, after any end of it, its ExecStopPost. /proc, the cgroups and the records
are made up in a temporary folder, so nothing real is lowered, and the clock of most tests is made up too.
Run from the repository root:  python3 -m unittest discover -s tests -v
"""
import contextlib
import fcntl
import inspect
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_claude_meter import ROOT, SCRIPT, Case, Output, cm, sid  # noqa: E402
from test_claude_meter_resources import SDA, SDB, Machine  # noqa: E402

OUTER = cm.outer_slice()
APP = f"{OUTER.rpartition('/')[0]}/app.slice"
SERVICE = "claude-meter-reserve.service"
SHELL = os.getsid(0)
LIMITS = {"IOReadBandwidthMax": "rbps", "IOWriteBandwidthMax": "wbps", "IOReadIOPSMax": "riops", "IOWriteIOPSMax": "wiops"}
NAMES = {"/dev/sda": SDA, "/home": SDA, "/dev/sdb": SDB}    # of the disks, apart from /dev/block/<device>
NONE = {"CPUWeight": "[not set]", **{key: [] for key in LIMITS}}
IDLE = {**NONE, "CPUWeight": "idle"}


def konsole(n, tab=1):
    """The cgroup of a tab of Konsole."""
    return f"{APP}/app-org.kde.konsole-{n}.scope/tab({tab}).scope"


def unit(path):
    """The unit of the window that a cgroup is in."""
    return path[len(APP) + 1:].partition("/")[0]


def capped(rate, *devices):
    lines = sorted(f"/dev/block/{device} {rate}" for device in devices)
    return {"IOReadBandwidthMax": lines, "IOWriteBandwidthMax": lines}


def limit(disks, key, value):
    """What systemd does with a cap: it has an entry for each name of a disk, with four limits, and an empty value takes that
    limit from all of them and leaves the entries."""
    name, _, most = value.rpartition(" ")
    for entry in [disks.setdefault(name, {})] if value else disks.values():
        entry.pop(key, None)
        if value and most != "infinity":
            entry[key] = most


def io_max(disks):
    """What the kernel has then: each entry gives the four limits of its disk, and the newest name of a disk goes last."""
    kernel = {NAMES.get(name, name.rpartition("/")[2]): [f"{word}={entry.get(key, 'max')}" for key, word in LIMITS.items()] for name, entry in disks.items()}
    return "".join(f"{device} {' '.join(words)}\n" for device, words in kernel.items() if not all(word.endswith("=max") for word in words))


# What systemctl and systemd-run do here. `fail`: what goes wrong, each one as [a word of the call, how, how many times].
SYSTEMD = f"LIMITS, NAMES = {LIMITS!r}, {NAMES!r}\n{inspect.getsource(limit)}\n{inspect.getsource(io_max)}" + r"""
import fcntl, json, os, re, shlex, signal, subprocess, sys, time
home, runtime, name, argv = os.environ["FAKE"], os.environ["XDG_RUNTIME_DIR"], os.path.basename(sys.argv[0]), sys.argv[1:]
at = lambda x: f"{home}/{x}"
SERVICE = "claude-meter-reserve.service"

def end(code, text=""):
    if text:
        print(text, file=sys.stderr)
    sys.exit(code)

def service():
    try:
        return json.load(open(at("service")))
    except (OSError, ValueError):
        return {}

def tell(**x):
    with open(at("service.new"), "w") as f:
        json.dump(x, f)
    os.replace(at("service.new"), at("service"))

with open(at("lock"), "w") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    units, fail, script = json.load(open(at("units"))), json.load(open(at("fail"))), runtime + "/claude-meter/reserve-undo.sh"
    text = open(script).read() if os.path.exists(script) else ""
    how = None
    for rule in fail:
        if rule[2] and any(rule[0] == x for x in argv):
            rule[2] -= 1
            how = rule[1]
            break
    json.dump(fail, open(at("fail"), "w"))
    guarded = text.startswith("#!/bin/sh") and text.endswith("reserve-undo.sh\n") and any(line.startswith("back ") and shlex.split(line)[1] in argv for line in text.splitlines())
    with open(at("log"), "a") as log:
        log.write(json.dumps({"call": [name, *argv], "guarded": guarded, "how": how}) + "\n")
    if how == "no":
        end(1, "something before\nFailed to do it: no")
    if name == "systemctl" and how in (None, "late", "deaf") and argv[:3] == ["--user", "set-property", "--runtime"]:
        name_, values = argv[3], argv[4:]
        x = units.setdefault(name_, {"path": None}) if name_.endswith(".slice") else units.get(name_)
        if x is None:
            end(1, f"Failed to set unit properties on {name_}: Unit {name_} not found.")
        for value in values:
            key, _, value = value.partition("=")
            if not re.fullmatch(r"|idle|\d{1,5}" if key == "CPUWeight" else r"|yes|/\S+ (\d+|infinity)", value):
                end(1, f"Failed to parse {key}= parameter: {value}")
            if key == "CPUWeight":
                x[key] = value or "[not set]"
            elif key in LIMITS:
                limit(x.setdefault("disks", {}), key, value)
            elif key != "IOAccounting":
                end(1, "Unknown assignment: " + key)
        json.dump(units, open(at("units"), "w"))
        folder = at("cgroup") + str(x["path"])
        if x["path"] and os.path.isdir(folder) and how != "deaf":    # the kernel does not get it
            if how == "late" and os.fork():    # it gets it after the answer
                os._exit(0)
            if how == "late":
                fcntl.flock(lock, fcntl.LOCK_UN), os.close(1), os.close(2), time.sleep(0.3)
            open(folder + "/cpu.idle", "w").write("1\n" if x.get("CPUWeight") == "idle" else "0\n")
            open(folder + "/io.max", "w").write(io_max(x.get("disks", {})))
            if how == "late":
                os._exit(0)
if how in ("hang", "slow"):
    time.sleep(30 if how == "hang" else 1)
if how == "yes":    # and it does nothing
    end(0)
if name == "systemctl" and argv[:2] == ["--user", "show"]:
    wanted, unit = [b for a, b in zip(argv, argv[1:]) if a == "-p"], argv[-1]
    if unit == SERVICE:
        print("ActiveState=" + service().get("state", "inactive"))
        end(0)
    known = unit in units or unit.endswith(".slice")
    x = units.get(unit, {})
    for key in [x for x in ("CPUWeight", *LIMITS, "LoadState") if x in wanted]:    # in its own order
        if key in LIMITS:
            for disk, entry in x.get("disks", {}).items():
                if key in entry:
                    print(f"{key}={disk} {entry[key]}")
        else:
            print(f"{key}={x.get(key, '[not set]') if key == 'CPUWeight' else 'loaded' if known else 'not-found'}")
elif name == "systemctl" and argv == ["--user", "stop", SERVICE]:
    if not service():
        end(5, f"Failed to stop {SERVICE}: Unit {SERVICE} not loaded.")
    if service()["state"] == "active":
        os.kill(service()["pid"], signal.SIGTERM)
    while service():
        time.sleep(0.01)
elif name == "systemd-run":
    options, rest = [], list(argv)
    while rest[0].startswith("-"):
        options.append(rest.pop(0) if rest[0] != "-p" else (rest.pop(0), rest.pop(0))[1])
    try:
        os.close(os.open(at("service"), os.O_CREAT | os.O_EXCL))
    except FileExistsError:
        end(1, f"Failed to start transient service unit: Unit {SERVICE} was already loaded or has a fragment file.")
    after, = [shlex.split(x.partition("=")[2]) for x in options if x.startswith("ExecStopPost=")]
    expand = lambda x: re.sub(r"%\w", "", re.sub(r"\$(\$|\{?\w+\}?)", lambda m: "$" if m[1] == "$" else os.environ.get(m[1].strip("{}"), ""), x))
    if os.fork():
        while (service() or {"state": "activating"})["state"] == "activating" and os.path.exists(at("service")):
            time.sleep(0.005)
        os._exit(0)
    os.setsid()
    log = open(at("journal"), "a")
    env = {key: os.environ[key] for key in ("HOME", "PATH", "XDG_RUNTIME_DIR", "FAKE", "MAIN", "NUMBERS", "TZ", "PYTHONDONTWRITEBYTECODE")}
    os.dup2(log.fileno(), 1), os.dup2(log.fileno(), 2)
    main = subprocess.Popen([rest[0], "-c", os.environ["MAIN"], "service", *map(expand, rest)], env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
    tell(state="active", pid=main.pid)
    main.wait()
    tell(state="deactivating", pid=main.pid, code=main.returncode)
    done = subprocess.run(after, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
    open(at("ended"), "w").write(json.dumps([main.returncode, done.returncode]))
    os.unlink(at("service"))
"""
# The program in the made-up machine. As the service, its arguments are what systemd-run was given; as the command, only its own.
MAIN = """
import importlib.machinery, importlib.util, json, os, sys
how, words = sys.argv[1], sys.argv[2:]
if how == "service":
    assert words[1] == "-I" and words[3] == "reserve-keeper", words
path = words[2] if how == "service" else words[0]
l = importlib.machinery.SourceFileLoader('cm', path)
s = importlib.util.spec_from_loader('cm', l); cm = importlib.util.module_from_spec(s); l.exec_module(cm)
init, group = cm.Places.__init__, cm.cgroup_of
def fake(self):
    init(self)
    self.proc, self.cgroups, self.blocks = (f'{os.environ["FAKE"]}/{x}' for x in ('proc', 'cgroup', 'block'))
cm.Places.__init__ = fake
if how == "service":
    cm.cgroup_of = lambda places, pid: "/x/app.slice/claude-meter-reserve.service" if pid == "self" else group(places, pid)
for name, value in json.loads(os.environ["NUMBERS"]).items():
    setattr(cm, name, value)
sys.exit(cm.main(words[3:] if how == "service" else words[1:]))
"""


class Clock(cm.Clock):
    """A clock that only moves when the keeper waits. `then`: what happens in each wait, by its number."""

    def __init__(self):
        self.now, self.asleep, self.waits, self.then = 1000.0, 0.0, [], {}

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def steady(self):
        return self.now

    def boot(self):
        return self.now + self.asleep

    def wait(self, seconds):
        if not seconds:    # it only looks whether it was stopped
            return False
        self.waits.append(seconds)
        self.now += seconds
        return bool(self.then.get(len(self.waits), lambda: False)())


class Base(Case):
    """A made-up machine with a systemd, where this process is the command that opens. Its shell is 70, in a tab of its own."""

    def setUp(self):
        super().setUp()
        root = self.home.parent
        self.fake, self.bin, self.runtime = root / "fake", root / "bin", root / "runtime"
        self.m = Machine(self.fake, self.home / ".claude/sessions")
        for folder in (self.bin, self.runtime):
            folder.mkdir()
        for name in ("systemctl", "systemd-run"):
            (self.bin / name).write_text(f"#!{sys.executable} -IS\n{SYSTEMD}")
        (self.bin / "timeout").write_text('#!/bin/sh\n[ "$1" = 5 ] || exit 125\nshift\nexec /usr/bin/timeout 0.3 "$@"\n')
        for path in self.bin.iterdir():
            path.chmod(0o755)
        self.units({})
        self.breaks()
        self.numbers = {"AGAIN": 0.05, "SOON": 0.05, "TAKING": 0.1, "ASKING": 5, "READY": 10}
        for name, value in self.numbers.items():
            self.patch(cm, name, value)
        os.environ.update(PATH=f"{self.bin}:/usr/bin:/bin", XDG_RUNTIME_DIR=str(self.runtime), PYTHONDONTWRITEBYTECODE="1", FAKE=str(self.fake), MAIN=MAIN, NUMBERS=json.dumps(self.numbers))
        self.addCleanup(self.sweep)
        self.state, self.undo = (self.runtime / "claude-meter" / name for name in ("reserve.json", "reserve-undo.sh"))
        init = cm.Places.__init__
        fake = {"proc": self.m.proc, "cgroups": self.m.cgroups, "blocks": self.m.blocks}

        def places(self_):
            init(self_)
            for name, value in fake.items():
                setattr(self_, name, str(value))

        self.patch(cm.Places, "__init__", places)
        self.own = konsole(70)
        self.m.process(70, self.own, name="zsh")
        self.window(self.own)
        self.m.process(os.getpid(), self.own, parent=70, name="python3")
        self.in_window(self.own)
        self.patch(cm.os, "getppid", lambda: 70)
        self.patch(cm.os, "getsid", lambda _: 70)

    def patch(self, of, name, value):
        patch = mock.patch.object(of, name, value)
        patch.start()
        self.addCleanup(patch.stop)

    def sweep(self):
        """Stop the service that a test left."""
        with contextlib.suppress(OSError, ValueError):
            os.kill(json.loads((self.fake / "service").read_text())["pid"], signal.SIGKILL)
        self.wait_for(lambda: not (self.fake / "service").exists())

    def wait_for(self, what, seconds=10):
        until = time.monotonic() + seconds
        while not what():
            self.assertLess(time.monotonic(), until, self.journal())
            time.sleep(0.01)

    # ---- the machine

    def in_window(self, path):
        (self.m.proc / "self/cgroup").write_text(f"0::{path}\n")

    @contextlib.contextmanager
    def quiet(self):
        """While no call to systemd reads or writes."""
        with open(self.fake / "lock", "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield

    def known(self):
        with self.quiet():
            return json.loads((self.fake / "units").read_text())

    def units(self, units):
        with self.quiet():
            (self.fake / "units").write_text(json.dumps(units))

    def unit(self, name):
        """What systemd has of a unit."""
        x = self.known().get(name, {})
        return {"CPUWeight": x.get("CPUWeight", "[not set]"), **{key: sorted(f"{disk} {entry[key]}" for disk, entry in x.get("disks", {}).items() if key in entry) for key in LIMITS}}

    def kernel(self, name):
        """What the kernel has of a unit: its cpu.idle and its io.max."""
        folder = self.m.cgroups / self.known()[name]["path"][1:]
        return (folder / "cpu.idle").read_text().strip(), (folder / "io.max").read_text()

    def window(self, path, **has):
        """The unit of a window, with its cgroup, which systemd made."""
        name = unit(path) if path.startswith(APP) else path.rpartition("/")[2]
        top = f"{APP}/{name}" if path.startswith(APP) else path
        if top not in self.m.groups:
            self.m.cgroup(top)
        units = self.known()
        disks = {}
        for key in LIMITS:
            for line in has.get(key, []):
                limit(disks, key, line)
        units[name] = {"path": top, "CPUWeight": has.get("CPUWeight", "[not set]"), "disks": disks}
        self.units(units)
        (self.m.cgroups / top[1:] / "cpu.idle").write_text("1\n" if has.get("CPUWeight") == "idle" else "0\n")
        (self.m.cgroups / top[1:] / "io.max").write_text(io_max(disks))
        return name

    def session(self, n, pid, path=None, project="api", has=None, **more):
        """An open session, in a window of its own unless it says which. The unit of its window."""
        folder = self.home / "projects" / project
        folder.mkdir(parents=True, exist_ok=True)
        path = path or konsole(pid)
        self.m.session(sid(n), pid, path, cwd=str(folder), **more)
        units = self.known()
        return self.window(path, **(has or {})) if path.startswith(APP) and unit(path) not in units else unit(path)

    def close(self, name):
        """A window is gone, and its unit with it."""
        units = self.known()
        path = units.pop(name)["path"]
        shutil.rmtree(f"{self.m.cgroups}{path}")
        self.m.groups = {x: y for x, y in self.m.groups.items() if not cm.within(x, path)}
        self.units(units)

    def breaks(self, *rules):
        """What goes wrong from now on: [a word of the call, how, how many times]. How: `no`, `hang`, `slow`, `yes` (and nothing is
        done), `late` (the kernel gets it after the answer) or `deaf` (the kernel never does)."""
        with self.quiet():
            (self.fake / "fail").write_text(json.dumps([[*rule, 10 ** 6][:3] for rule in rules]))

    def calls(self, verb=None):
        """What systemd was asked for since the last time, without the --user of each one."""
        log = self.fake / "log"
        with self.quiet():
            lines = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
            log.unlink(missing_ok=True)
        for x in lines:    # nothing changes before it is on the disk how to undo it
            self.assertTrue(x["guarded"] or "set-property" not in x["call"], x)
            self.assertEqual(x["call"][1], "--user")
        return [[x["call"][0], *x["call"][2:]] for x in lines if verb in (None, *x["call"][:3])]

    def changed(self):
        """The units that something was set on since the last time."""
        return {call[3] for call in self.calls("set-property")}

    def journal(self):
        path = self.fake / "journal"
        return path.read_text() if path.exists() else ""

    # ---- the program

    def reserve(self, *argv, code=0):
        """What `reserve --json` answers. Without an answer, it is an error, in `stderr`."""
        out = self.run_it("reserve", *argv, "--json", code=code)
        self.assertEqual(bool(out), not self.stderr, self.stderr)
        return json.loads(out) if out else None

    def said(self):
        return json.loads(self.state.read_text())

    def order(self, **more):
        now = time.time()
        order = {"why": "recording", "start": now, "end": now + 3600, "until": 1000.0 + 3600, "holder": {"pid": 70, "start": "500"}, "session": None, "project": None, "disk": None,
                 "disks": [], "only": [], "spared": [f"{APP}/{unit(self.own)}"], "records": str(self.m.records), "runtime": str(self.runtime), **more}
        if order["disk"]:
            order["disks"] = [SDA, SDB]
        return order

    def keeper(self, **more):
        """The keeper, in this process and with a clock that is made up."""
        (self.runtime / "claude-meter").mkdir(exist_ok=True)
        self.clock = Clock()
        return cm.Keeper(cm.Places(), self.order(**more), self.clock)

    def looked(self, times=1, **more):
        """A keeper that looked so many times, and what it says."""
        self.kept = self.keeper(**more)
        self.kept.write_undo()
        for _ in range(times):
            self.kept.look()
        return self.said()

    def after(self, code=0):
        """What systemd does when the service ends: it runs the script."""
        done = subprocess.run(["/bin/sh", str(self.undo)], capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, code, done.stderr)
        self.assertEqual((self.state.exists(), self.undo.exists()), (code != 0,) * 2)
        return done.stderr


class Windows(Base):
    """Which units a reservation lowers, and never any other."""

    def lowered(self, state):
        return {w["unit"]: [s["pid"] for s in w["sessions"]] for w in state["windows"] if w["lowered"]}

    def alone(self, state):
        return {x["pid"]: x["why"] for x in state["left_alone"]}

    def test_the_window_of_konsole_and_not_its_tab(self):
        name = self.session(1, 200, konsole(68722, 68731))
        state = self.looked()
        self.assertEqual((name, self.lowered(state), self.alone(state)), ("app-org.kde.konsole-68722.scope", {name: [200]}, {}))
        self.assertEqual(self.calls(), [["systemctl", "show", "-p", "LoadState", "-p", "CPUWeight", name], ["systemctl", "set-property", "--runtime", name, "CPUWeight=idle"]])
        self.assertEqual(self.unit(name), IDLE)
        self.after()
        self.assertEqual((self.unit(name), self.changed()), (NONE, {name}))

    def test_the_slice_of_gnome_terminal(self):
        """Its windows are in one slice, beside a game: lowering one of them would only yield to the others."""
        path = f"{APP}/app-org.gnome.Terminal.slice/vte-spawn-0a1b.scope"
        name = self.session(1, 200, path)
        self.session(2, 201, path.replace("0a1b", "2c3d"))
        state = self.looked()
        self.assertEqual((self.lowered(state), self.changed()), ({"app-org.gnome.Terminal.slice": [200, 201]}, {name}))

    def test_from_gnome_terminal_none_of_its_windows_is_lowered(self):
        slice_ = f"{APP}/app-org.gnome.Terminal.slice"
        self.window(slice_)
        self.session(1, 200, f"{slice_}/vte-spawn-1.scope")
        state = self.looked(spared=[slice_])
        self.assertEqual((self.lowered(state), self.alone(state), self.changed()), ({}, {200: "same_terminal"}, set()))
        self.m.process(70, f"{slice_}/vte-spawn-2.scope")
        self.in_window(f"{slice_}/vte-spawn-2.scope")
        self.assertIn("api 00000001 (pid 200): in the terminal that opens it: all its windows are one for systemd", self.run_it("reserve", "--for", "1h", "--dry-run"))

    def test_what_is_in_no_window_or_yields_already(self):
        paths = {200: "/user.slice/user-1000.slice/session-3.scope", 201: f"{OUTER}/claudeheavy-other.slice/claudeheavy-run-1-0a.scope", 202: f"{OUTER.rpartition('/')[0]}/session.slice/x.service",
                 203: "/user.slice/user-99999.slice/user@99999.service/app.slice/app-x.scope", 204: "/", 205: APP, 206: f"{APP}/-odd.scope/x", 207: f"{APP}/not-a-unit/x", 208: f"{APP}/../a.scope"}
        for n, (pid, path) in enumerate(paths.items()):
            self.m.session(sid(n), pid, path)
        state = self.looked(2)
        self.assertEqual((state["windows"], self.alone(state)), ([], {pid: "yields_already" if pid == 201 else "no_window" for pid in paths}))
        self.assertEqual(self.calls(), [])
        self.after()

    def test_several_sessions_in_a_window(self):
        """It is lowered whole and once, also when one of them launched another."""
        name = self.session(1, 200, konsole(200, 1))
        self.session(2, 201, konsole(200, 2), project="web")
        self.session(3, 202, konsole(200, 2), parent=201)
        state = self.looked(3)
        self.assertEqual(self.lowered(state), {name: [200, 201, 202]})
        self.assertEqual([(s["session"], os.path.basename(s["project"])) for s in state["windows"][0]["sessions"]], [(sid(1), "api"), (sid(2), "web"), (sid(3), "api")])
        self.assertEqual(len(self.calls("set-property")), 1)

    def test_the_window_that_opens_it_is_never_lowered(self):
        """Not either when others are in it."""
        self.session(1, 200, konsole(70, 9))
        name = self.session(2, 201)
        state = self.looked()
        self.assertEqual((self.lowered(state), self.alone(state), self.changed()), ({name: [201]}, {200: "same_window"}, {name}))

    def test_an_opener_that_is_in_no_window(self):
        self.m.session(sid(1), 71, "/user.slice/user-1000.slice/session-3.scope")
        name = self.session(2, 201)
        state = self.looked(holder={"pid": 71, "start": "500"}, spared=[])
        self.assertEqual((self.lowered(state), self.alone(state)), ({name: [201]}, {71: "same_window"}))

    def test_odd_names_are_quoted(self):
        names = [r"app-a\x2db\x5cx2d.scope", "app-with a space.scope", "app-with'a quote\".scope", "app-$(touch x);`id`&*.scope"]
        for n, name in enumerate(names):
            self.session(n, 200 + n, f"{APP}/{name}/tab(1).scope", has={"CPUWeight": str(50 + n)})
        state = self.looked()
        self.assertEqual(self.lowered(state), {name: [200 + n] for n, name in enumerate(names)})
        self.assertEqual(self.changed(), set(names))
        self.after()
        self.assertEqual(([self.unit(name)["CPUWeight"] for name in names], self.changed()), ([str(50 + n) for n in range(4)], set(names)))

    def test_with_only_some(self):
        names = [self.session(n, 200 + n, project=project) for n, project in enumerate(("api", "web", "api", "docs"))]
        self.session(9, 209, konsole(200, 2), project="other")    # in the window of the first one
        for only, want in ((["api"], {names[0], names[2]}), (["201"], {names[1]}), ([sid(3)[:8]], {names[3]}), ([sid(3).upper(), "web"], {names[3], names[1]}), (["other"], {names[0]}), ([sid(3)[:7]], set())):
            state = self.looked(only=only)
            self.assertEqual(set(self.lowered(state)), want, only)
            self.assertEqual({pid for pid, why in self.alone(state).items() if why == "not_named"}, {200 + n for n in (0, 1, 2, 3, 9) if names[n % 9] not in want}, only)
            self.assertEqual(self.changed(), want)
            self.after()
            self.assertEqual(self.changed(), want)

    def test_a_name_that_systemd_does_not_know(self):
        """A cgroup that something else made there is not touched."""
        self.m.session(sid(1), 200, f"{APP}/app-x.scope")
        name = self.session(2, 201)
        state = self.looked(4)
        self.assertEqual((self.lowered(state), self.changed()), ({name: [201]}, {name}))
        self.assertEqual([(w["lowered"], w["why_not"]) for w in state["windows"]], [(False, "systemd knows no such unit"), (True, None)])


class Undo(Base):
    """The script gives back exactly what each unit had."""

    BEFORE = {"CPUWeight": "300", "IOReadBandwidthMax": [f"/dev/block/{SDB} 5000000"], "IOWriteBandwidthMax": [f"/dev/block/{SDA} 9000000", "/dev/block/259:0 7000000"]}

    def test_it_gives_back_what_each_one_had(self):
        """Also the second time, when systemd has already an entry for each disk."""
        has = [{}, {"CPUWeight": "300"}, {"CPUWeight": "idle"}]
        names = [self.session(n, 200 + n, has=x) for n, x in enumerate(has)]
        before = [(self.unit(name), self.kernel(name)) for name in names]
        for _ in range(2):
            state = self.looked(disk=40_000_000)
            self.assertEqual([self.unit(name) for name in names], [{**IDLE, **capped(40_000_000, SDA, SDB)}] * 3)
            self.assertEqual([self.kernel(name) for name in names], [("1", "".join(f"{disk} rbps=40000000 wbps=40000000 riops=max wiops=max\n" for disk in (SDA, SDB)))] * 3)
            self.assertEqual([w["disk_capped"] for w in state["windows"]], [True] * 3)
            self.after()
            self.assertEqual([(self.unit(name), self.kernel(name)) for name in names], before)

    OWN = ({"IOWriteBandwidthMax": ["/dev/sda 90000000"]}, {"IOReadBandwidthMax": ["/home 10000000"], "CPUWeight": "300"}, {"IOWriteBandwidthMax": [f"/dev/block/{SDA} 9000000"]}, {"IOWriteIOPSMax": ["/dev/sda 500"]},
           {"IOReadIOPSMax": ["/dev/sdb 70"], "CPUWeight": "idle"}, BEFORE)

    def test_a_window_with_a_cap_of_its_own_keeps_it(self):
        """systemd would say that it gave it back, and the kernel would have none: so only its CPU yields."""
        names = [self.session(n, 200 + n, has=has) for n, has in enumerate(self.OWN)]
        before = [(self.unit(name), self.kernel(name)) for name in names]
        state = self.looked(2, disk=40_000_000)
        during, script, calls = [self.kernel(name) for name in names], self.undo.read_text(), self.calls("set-property")
        self.after()
        self.assertEqual([(self.unit(name), self.kernel(name)) for name in names], before)
        self.assertEqual(during, [("1", io) for _, (_, io) in before])
        self.assertEqual([(w["unit"], w["lowered"], w["disk_capped"], w["before"]) for w in state["windows"]],
                         [(name, True, False, {"CPUWeight": has.get("CPUWeight", "[not set]")}) for name, has in zip(names, self.OWN)])
        self.assertEqual([call[3:] for call in calls[1:]], [[name, "CPUWeight=idle"] for name in names])
        self.assertEqual([line for line in script.splitlines() if line.startswith("back app")], [f"back {name} CPUWeight={has.get('CPUWeight', '')}" for name, has in zip(names, self.OWN)])

    def test_the_slice_of_run_with_a_cap_of_its_own_is_not_touched(self):
        for has in self.OWN:
            self.window(OUTER, **{**has, "CPUWeight": "idle"})
            before = self.unit("claudeheavy.slice"), self.kernel("claudeheavy.slice")
            name = self.session(1, 200)
            state = self.looked(disk=40_000_000)    # at the first look it is known
            for _ in range(2):
                self.kept.look()
            script = self.undo.read_text()
            during = self.unit("claudeheavy.slice"), self.kernel("claudeheavy.slice")
            self.after()
            self.assertEqual((self.unit("claudeheavy.slice"), self.kernel("claudeheavy.slice")), before)
            self.assertEqual(during, before)
            self.assertEqual((state["run"]["lowered"], state["run"]["disk_capped"], state["run"]["why_not"]), (False, False, "it keeps the cap that it had"))
            self.assertNotIn("claudeheavy.slice", script)
            calls = self.calls()
            self.assertEqual([call[1] for call in calls if "claudeheavy.slice" in call], ["show"])    # once
            self.assertEqual({call[3] for call in calls if call[1] == "set-property"}, {name})
            self.close(name)

    def test_the_exact_calls(self):
        """The ones that were tried on a real machine: what empties a list goes before what fills it."""
        name = self.session(1, 200, has={"CPUWeight": "300"})
        self.looked(disk=40_000_000)
        ask, four = ["systemctl", "show", "-p", "LoadState"], [x for key in ("IOReadBandwidthMax", "IOWriteBandwidthMax", "IOReadIOPSMax", "IOWriteIOPSMax") for x in ("-p", key)]
        caps = [f"{key}=/dev/block/{device} 40000000" for key in ("IOReadBandwidthMax", "IOWriteBandwidthMax") for device in (SDA, SDB)]
        both = ["IOReadBandwidthMax=", "IOWriteBandwidthMax="]
        self.assertEqual(self.calls(), [[*ask, *four, "claudeheavy.slice"], ["systemctl", "set-property", "--runtime", "claudeheavy.slice", *both, *caps],
                                        [*ask, "-p", "CPUWeight", *four, name], ["systemctl", "set-property", "--runtime", name, "CPUWeight=idle", *both, *caps]])
        self.after()
        self.assertEqual(self.calls(), [["systemctl", "set-property", "--runtime", "claudeheavy.slice", *both], ["systemctl", "set-property", "--runtime", name, "CPUWeight=300", *both]])

    def test_without_a_cap_the_disk_is_not_touched(self):
        name = self.session(1, 200, has=self.BEFORE)
        before = self.unit(name)
        state = self.looked()
        self.assertEqual((self.unit(name), state["windows"][0]["disk_capped"], state["run"]), ({**before, "CPUWeight": "idle"}, None, None))
        self.after()
        self.assertEqual([call[3:] for call in self.calls("set-property")], [[name, "CPUWeight=idle"], [name, "CPUWeight=300"]])

    def test_a_second_look_does_not_ask_again(self):
        """By then it would be told what the reservation gave it."""
        name = self.session(1, 200, has={"CPUWeight": "300"})
        self.looked(disk=1_000_000)
        script, _ = self.undo.read_text(), self.calls()
        for _ in range(3):
            self.kept.look()
        self.assertEqual((self.undo.read_text(), self.calls()), (script, []))
        other = self.session(2, 201)
        self.kept.look()
        self.assertEqual(self.changed(), {other})
        self.after()
        self.assertEqual([self.unit(x)["CPUWeight"] for x in (name, other)], ["300", "[not set]"])

    def test_not_even_when_it_did_not_take_it(self):
        name = self.session(1, 200, has={"CPUWeight": "300"})
        self.breaks([name, "yes", 0], ["set-property", "yes", 1])
        self.looked(2)
        self.assertEqual([call[1] for call in self.calls()], ["show", "set-property", "set-property"])
        self.after()
        self.assertEqual(self.unit(name)["CPUWeight"], "300")

    def test_it_goes_on_after_a_unit_that_is_gone(self):
        names = [self.session(n, 200 + n) for n in range(3)]
        self.looked()
        self.close(names[1])
        self.calls()
        self.after()
        self.assertEqual([call[1:4] for call in self.calls()], [["set-property", "--runtime", names[0]], ["set-property", "--runtime", names[1]], ["show", "-p", "LoadState"], ["set-property", "--runtime", names[2]]])
        self.assertEqual([self.unit(name) for name in names], [NONE] * 3)

    def test_a_slice_that_nobody_uses_now_is_given_back_too(self):
        """It is not gone: its weight would wait there for the next terminal."""
        name = self.session(1, 200, f"{APP}/app-org.gnome.Terminal.slice/vte-spawn-1.scope")
        self.looked()
        shutil.rmtree(f"{self.m.cgroups}{APP}/{name}")
        self.assertEqual(self.unit(name), IDLE)
        self.after()
        self.assertEqual(self.unit(name), NONE)

    def test_a_systemctl_that_fails_once(self):
        names = [self.session(n, 200 + n) for n in range(2)]
        for how in ("no", "hang"):
            self.looked()
            self.breaks(["set-property", how, 1])
            self.after()
            self.assertEqual([self.unit(name) for name in names], [NONE] * 2, how)

    def test_a_systemctl_that_always_fails(self):
        """Both files stay, and when it works again the same script does it."""
        names = [self.session(n, 200 + n) for n in range(3)]
        for how in ("no", "hang"):
            self.looked()
            self.breaks([names[1], how])
            self.assertEqual(self.after(1).splitlines()[-1], f"{names[1]} did not get back what it had")
            self.assertEqual([self.unit(name) for name in names], [NONE, IDLE, NONE], how)
            self.breaks()
            self.after()
            self.assertEqual([self.unit(name) for name in names], [NONE] * 3, how)

    def test_what_nobody_could_give_back_is_not_changed(self):
        for has in ({"CPUWeight": "x"}, {"CPUWeight": ""}, {"CPUWeight": "100\nCPUWeight=200"}, {"CPUWeight": "18446744073709551615"}):
            name = self.session(1, 200, has=has)
            state = self.looked(4, disk=1_000_000)
            self.assertEqual([(w["unit"], w["lowered"], w["disk_capped"]) for w in state["windows"]], [(name, False, None)], has)
            self.assertIn("nobody could give back what systemd says that it has: ", state["windows"][0]["why_not"])
            self.assertEqual(self.changed(), {"claudeheavy.slice"}, has)
            self.after()
            self.close(name)

    def test_the_script_is_plain_sh(self):
        for n, name in enumerate(("app-x.scope", r"app-a\x2db.scope", "app-a 'b'.scope")):
            self.session(n, 200 + n, f"{APP}/{name}/x", has=self.BEFORE)
        self.looked(disk=5_000_000)
        self.assertEqual((self.undo.stat().st_mode & 0o777, self.state.stat().st_mode & 0o777, sorted(x.name for x in self.undo.parent.iterdir())), (0o600, 0o600, ["reserve-undo.sh", "reserve.json"]))
        self.assertNotIn("python", self.undo.read_text())
        self.assertEqual(subprocess.run(["/bin/sh", "-n", str(self.undo)], capture_output=True, text=True).stderr, "")
        if shutil.which("shellcheck", path="/usr/bin:/bin"):
            done = subprocess.run(["shellcheck", str(self.undo)], capture_output=True, text=True)
            self.assertEqual(done.returncode, 0, done.stdout)


class Keeping(Base):
    """The keeper, look by look."""

    def run_keeper(self, then=None, **more):
        """Why it ended. `then`: what happens in each wait."""
        keeper = self.keeper(**more)
        self.clock.then = then or {}
        return keeper.run()

    def test_it_ends_at_its_time(self):
        name = self.session(1, 200)
        self.patch(cm, "AGAIN", 5)
        self.assertEqual(self.run_keeper(until=1000.0 + 62), "its time is over")
        self.assertEqual((self.clock.waits, self.clock.now), ([5] * 12 + [2], 1062))
        self.assertEqual(self.unit(name), IDLE)    # the script is what undoes it
        self.after()
        self.assertEqual(self.unit(name), NONE)

    def test_the_time_that_the_machine_sleeps_counts(self):
        self.patch(cm, "AGAIN", 5)
        self.assertEqual(self.run_keeper({3: lambda: setattr(self.clock, "asleep", 7200.0)}, until=1000.0 + 5400), "its time is over")
        self.assertEqual(len(self.clock.waits), 3)

    def test_it_ends_with_what_opened_it(self):
        def zombie():
            (self.m.proc / "70/stat").write_text("70 (zsh) Z 1 1 1 0 -1 4194304 141 0 0 0 0 0 0 0 16 -4 1 0 500 7143424 1024 5 6 7\n")

        for change in (lambda: self.m.end(70), lambda: self.m.process(70, self.own, start="501"), zombie):    # it ended, its number is of another one, or nobody reaped it
            self.m.process(70, self.own, name="zsh")
            self.assertEqual(self.run_keeper({2: change}), "what opened it is gone")
            self.assertEqual(len(self.clock.waits), 2)
            self.after()

    def test_a_clear_does_not_end_it(self):
        self.m.session(sid(1), 71, self.own)
        self.assertEqual(self.run_keeper({2: lambda: self.m.record(sid(9), 71, cwd="/x", procStart="500"), 5: lambda: True}, holder={"pid": 71, "start": "500"}, session=sid(1)), "it was stopped")
        self.assertEqual((self.said()["session"], [x["session"] for x in self.said()["left_alone"]]), (sid(1), [sid(9)]))

    def test_a_window_that_opens_later(self):
        """Also with --only, when that names it."""
        for only, want in (([], {"app-org.kde.konsole-201.scope", "app-org.kde.konsole-202.scope"}), (["web"], {"app-org.kde.konsole-202.scope"})):
            self.assertEqual(self.run_keeper({2: lambda: (self.session(1, 201), None)[1], 3: lambda: (self.session(2, 202, project="web"), None)[1], 5: lambda: True}, only=only), "it was stopped")
            self.assertEqual({w["unit"] for w in self.said()["windows"] if w["lowered"]}, want)
            self.assertEqual(self.changed(), want)
            self.after()
            self.calls()
            for pid in (201, 202):
                self.assertEqual(self.unit(f"app-org.kde.konsole-{pid}.scope"), NONE)
                self.m.end(pid)

    def test_a_window_stays_lowered_when_its_session_ends(self):
        name = self.session(1, 200)
        self.looked()
        self.m.end(200)
        self.kept.look()
        self.assertEqual([(w["unit"], w["sessions"], w["lowered"]) for w in self.said()["windows"]], [(name, [], True)])
        self.after()
        self.assertEqual(self.unit(name), NONE)

    def test_one_that_does_not_take_it_is_told(self):
        names = [self.session(n, 200 + n) for n in range(2)]
        self.breaks([names[0], "yes", 10 ** 6])
        self.window(konsole(200))
        self.patch(cm, "TAKING", 0.02)
        keeper = self.keeper()
        keeper.write_undo()
        keeper.units[f"{APP}/{names[0]}"] = held = cm.Held(f"{APP}/{names[0]}", keeper.wanted)
        held.before = {"CPUWeight": "[not set]"}
        for tries in (1, 2, 3, 3, 3):
            keeper.look()
            self.assertEqual([(w["lowered"], w["why_not"]) for w in self.said()["windows"]], [(None if tries < 3 else False, "systemd said yes, and its CPU does not yield"), (True, None)])
        self.assertEqual([call[3] for call in self.calls("set-property")], [names[0], names[1], names[0], names[0]])

    def test_a_disk_without_its_cap_is_told(self):
        name = self.session(1, 200)
        real = cm.Held.lacks
        for lost, says in ((f"{SDA} rbps=1000000 wbps=1000000\n", f"systemd said yes, and it has no cap of the disk {SDB}"), (f"{SDA} rbps=1000000 wbps=1000000\n{SDB} rbps=max wbps=1000000\n", f"it has no cap of the disk {SDB}"),
                           (f"{SDA} rbps=1000000 wbps=1000000\n{SDB} rbps=1000000 wbps=9000000\n", f"it has no cap of the disk {SDB}"), ("", f"it has no cap of the disk {SDA}")):
            def lacks(unit_, places, lost=lost):
                if unit_.name == name:
                    (self.m.cgroups / APP[1:] / name / "io.max").write_text(lost)
                return real(unit_, places)

            with mock.patch.object(cm.Held, "lacks", lacks):
                window, = self.looked(3, disk=1_000_000)["windows"]
            self.assertFalse(window["lowered"])
            self.assertIn(says, window["why_not"])
            self.after()
        with mock.patch.object(cm.Held, "lacks", lambda unit_, places: ((self.m.cgroups / APP[1:] / name / "io.max").write_text(f"{SDA} rbps=1000000 wbps=1000000\n"), real(unit_, places))[1]):
            shutil.rmtree(self.m.blocks / SDB)    # it was unplugged
            self.assertTrue(self.looked(disk=1_000_000)["windows"][0]["lowered"])

    def test_it_looks_again_soon_while_something_did_not_take_it(self):
        self.patch(cm, "AGAIN", 5)
        self.patch(cm, "SOON", 1)
        self.session(1, 200)
        self.breaks(["set-property", "no"])
        self.run_keeper({5: lambda: True})
        self.assertEqual(self.clock.waits, [1, 1, 5, 5, 5])
        self.assertEqual([(w["lowered"], w["why_not"]) for w in self.said()["windows"]], [(False, "systemctl: Failed to do it: no")])

    def test_a_systemctl_that_hangs(self):
        """The end does not wait for it, and it is not asked more than what a look can wait for."""
        names = [self.session(n, 200 + n) for n in range(4)]
        self.patch(cm, "ASKING", 0.2)
        self.breaks(["show", "hang"])
        clock = self.keeper().clock
        steady = time.monotonic
        with mock.patch.object(Clock, "steady", lambda _: steady()), mock.patch.object(cm, "AGAIN", 0.1):
            self.assertEqual(self.run_keeper({3: lambda: self.breaks(), 12: lambda: True}, until=steady() + 60), "it was stopped")
        self.assertIsNot(self.clock, clock)
        self.assertEqual([w["lowered"] for w in self.said()["windows"]], [False, True, True, True])
        self.assertEqual(self.said()["windows"][0]["why_not"], "systemctl did not answer in time")
        self.assertEqual(self.changed(), set(names[1:]))

    def test_the_slice_of_run(self):
        """Its cap is there from the start, also with --only and when nothing runs in it. Its weight and its accounting are of `run`."""
        for there in (False, True):
            if there:
                self.window(OUTER, CPUWeight="idle")
            before = self.unit("claudeheavy.slice")
            state = self.looked(2, disk=2_000_000, only=["nothing"])
            self.assertEqual((state["run"]["lowered"], state["run"]["unit"], state["windows"]), (True, "claudeheavy.slice", []))
            self.assertEqual(self.unit("claudeheavy.slice"), {**before, **capped(2_000_000, SDA, SDB)})
            self.after()
            self.assertEqual(self.unit("claudeheavy.slice"), before)
            self.assertEqual({word.partition("=")[0] for call in self.calls("set-property") for word in call[4:]}, {"IOReadBandwidthMax", "IOWriteBandwidthMax"})
        self.assertIsNone(self.looked()["run"])    # without a cap, nothing of it
        self.assertEqual(self.changed(), set())

    def test_a_record_that_is_half_written(self):
        name = self.session(1, 200)
        self.looked()
        (self.m.records / "200.json").write_text('{"pid": 2')
        self.kept.look()
        self.assertEqual([(w["unit"], len(w["sessions"])) for w in self.said()["windows"]], [(name, 1)])

    def test_when_it_cannot_write_nothing_changes(self):
        self.session(1, 200)
        keeper = self.keeper()
        with mock.patch.object(cm.os, "replace", side_effect=OSError(28, "No space left on device")), self.assertRaises(OSError):
            keeper.run()
        self.assertEqual(self.calls(), [])

    def test_what_is_not_its_service_never_holds_one(self):
        """Without systemd after it, nobody would undo what it does."""
        self.session(1, 200)
        for text in (json.dumps(self.order()), "{}", "[]", "x", json.dumps({"records": 1})):
            self.assertEqual(self.run_it("reserve-keeper", text, code=2), "")
            self.assertEqual(self.stderr, "claude-meter: only the service that `claude-meter reserve` starts runs this\n")
        self.in_window(f"{APP}/{SERVICE}")
        (self.runtime / "claude-meter").mkdir(exist_ok=True)
        self.undo.write_text("what an earlier one left")
        self.run_it("reserve-keeper", json.dumps(self.order()), code=1)
        self.assertEqual((self.undo.read_text(), self.calls()), ("what an earlier one left", []))


class Command(Base):
    """The whole of it, with the service in a process of its own."""

    def test_from_the_start_to_the_end(self):
        names = [self.session(1, 200, has={"CPUWeight": "300"}), self.session(2, 201, project="web")]
        (self.home / ".claude").rename(self.home / ".other")
        os.environ["CLAUDE_CONFIG_DIR"] = str(self.home / ".other")    # which the service does not see
        self.assertEqual(self.reserve()["reserved"], False)
        data = self.reserve("--for", "2h", "--why", "a $HOME game of $5, 100%d", "--disk", "40M")
        self.assertEqual((data["reserved"], data["dry_run"], data["why"], data["session"], data["project"], data["holder_pid"]), (True, False, "a $HOME game of $5, 100%d", None, None, 70))
        self.assertEqual((data["disk_bytes_per_second"], data["disks"], data["run_capped"]), (40_000_000, [SDA, SDB], True))
        self.assertAlmostEqual(data["end"]["epoch"] - data["start"]["epoch"], 7200, 2)
        self.assertAlmostEqual(data["left_seconds"], 7200, delta=5)
        self.assertEqual([(w["unit"], w["lowered"], w["why_not"]) for w in data["windows"]], [(name, True, None) for name in names])
        self.assertEqual([self.unit(name) for name in names], [{**IDLE, **capped(40_000_000, SDA, SDB)}] * 2)
        now = self.reserve()
        self.assertEqual({**now, "left_seconds": 0}, {**data, "left_seconds": 0})
        self.assertRegex(self.run_it("reserve"), r'\AReserved until [\d :-]+ \(2h left\), "a \$HOME game of \$5, 100%d", by a terminal \(pid 70\)\. It also ends if that terminal closes\.\n')
        ended = self.reserve("--end")
        self.assertEqual(ended, {"schema": 1, "version": cm.VERSION, "ended": True, "undone": True, "why_not": None, "units": [*names, "claudeheavy.slice"], "not_as_before": []})
        self.assertEqual([self.unit(name)["CPUWeight"] for name in (*names, "claudeheavy.slice")], ["300", "[not set]", "[not set]"])
        self.assertEqual((list((self.runtime / "claude-meter").iterdir()), (self.fake / "ended").read_text()), ([], "[0, 0]"))
        self.assertEqual(self.changed(), {*names, "claudeheavy.slice"})
        self.assertIn("claude-meter: the reservation ends: it was stopped", self.journal())

    def test_how_the_service_is_asked_for(self):
        self.reserve("--for", "90m")
        call, = self.calls("systemd-run")
        *options, python, isolated, program, mode, order = call
        self.assertEqual(options, ["systemd-run", "--collect", "--quiet", f"--unit={SERVICE}", "--description=The owner reserved the machine (claude-meter reserve)",
                                   "-p", f"ExecStopPost=/bin/sh {self.undo}", "-p", "TimeoutStopSec=5min"])
        self.assertEqual((python, isolated, program, mode), (sys.executable, "-I", str(SCRIPT), "reserve-keeper"))
        self.assertAlmostEqual(json.loads(order)["until"] - time.clock_gettime(time.CLOCK_BOOTTIME), 5400, delta=5)

    def test_from_a_session(self):
        """The nearest one above holds it, by its process, and not the terminal nor a session that launched it."""
        self.session(1, 60, konsole(60))
        self.session(2, 70, self.own, parent=60, project="web")
        other = self.session(3, 200)
        data = self.reserve("--for", "1h")
        self.assertEqual((data["session"], os.path.basename(data["project"]), data["holder_pid"]), (sid(2), "web", 70))
        self.assertEqual({w["unit"] for w in data["windows"]}, {unit(konsole(60)), other})
        self.assertIn("by the session 00000002 of web. It also ends if that session closes.", self.run_it("reserve"))
        self.m.end(70)
        self.wait_for(lambda: not (self.fake / "service").exists())
        self.assertIn("what opened it is gone", self.journal())
        self.assertEqual([self.unit(x) for x in (unit(konsole(60)), other)], [NONE] * 2)

    def test_the_answer_for_a_person(self):
        self.session(1, 200)
        self.session(2, 201, konsole(200, 2), project="web")
        self.session(3, 202, konsole(70, 5), project="docs")
        self.window(OUTER, CPUWeight="idle")
        self.m.session(sid(4), 203, f"{OUTER}/claudeheavy-other.slice/claudeheavy-run-1-0a.scope", cwd="/work/x")
        self.m.session(sid(5), 204, "/user.slice/user-1000.slice/session-3.scope", cwd="")
        bad = self.session(6, 205, project="bad")
        self.breaks([bad, "no"])
        dry = self.run_it("reserve", "--for", "2h", "--disk", "1G", "--dry-run").splitlines()
        self.assertRegex(dry[0], r'\ANothing is changed\. It would be reserved until [\d :-]+ \(2h\), "recording"\. It also ends if this terminal closes\.\Z')
        self.assertEqual(dry[1:5], ["To lower, to the CPU that nobody else wants and 1.0 GB/s of each disk, to read and to write:", "  ~/projects/api 00000001 (pid 200) + ~/projects/web 00000002 (pid 201), in one window",
                                    "  ~/projects/bad 00000006 (pid 205)", "Left alone:"])
        self.assertEqual({call[1] for call in self.calls()}, {"show"})
        self.assertEqual(sorted(self.runtime.iterdir()), [])
        lines = self.run_it("reserve", "--for", "2h", "--disk", "1G").splitlines()
        self.assertRegex(lines[0], r'\AReserved until [\d :-]+ \(2h\), "recording"\. It also ends if this terminal closes\.\Z')
        self.assertEqual(lines[1:], ["Lowered, to the CPU that nobody else wants and 1.0 GB/s of each disk, to read and to write:", dry[2], "Not lowered:",
                                     "  ~/projects/bad 00000006 (pid 205): systemctl: Failed to do it: no", "Left alone:", "  ~/projects/docs 00000003 (pid 202): in the window that opens it",
                                     "  /work/x 00000004 (pid 203): it yields already, inside `claude-meter run`",
                                     "  unknown 00000005 (pid 204): in no window of the desktop (a text login, ssh): it cannot be lowered",
                                     "What goes through `claude-meter run` has the same cap, all of it together.", "The sessions that open later yield too.", "To end it: claude-meter reserve --end"])
        for width in (40, 80):
            with mock.patch.dict(os.environ, {"COLUMNS": str(width)}):
                self.assertLessEqual(max(map(len, self.run_it("reserve").splitlines())), width)

    def test_a_disk_that_keeps_its_cap_is_told(self):
        """Before it opens, once it is open and to a program: and it is no failure."""
        self.window(OUTER, CPUWeight="idle", IOWriteIOPSMax=["/dev/sda 500"])
        names = [self.session(1, 200), self.session(2, 201, project="web", has={"IOWriteBandwidthMax": ["/dev/sda 90000000"]})]
        kept = "The disk of what goes through `claude-meter run` keeps the cap that it had."
        before = self.kernel(names[1])[1], self.kernel("claudeheavy.slice")
        for argv in (("--for", "1h", "--disk", "40M", "--dry-run"), ("--for", "1h", "--disk", "40M"), ()):
            with mock.patch.object(Output, "tty", True):
                text = self.run_it("reserve", *argv)
            self.assertNotIn("\033[33m", text)
            text = re.sub(r"\033\[\d*m", "", text)
            self.assertIn("  ~/projects/api 00000001 (pid 200)\n  ~/projects/web 00000002 (pid 201) (its disk keeps the cap that it had)\n", text, argv)
            self.assertIn(f"\n{kept}\n", text)
            data = self.reserve(*argv) if argv[-1:] != ("40M",) else self.reserve()
            self.assertEqual([w["disk_capped"] for w in data["windows"]], [True, False])
            self.assertEqual((data["run_capped"], data["run_why_not"]), (False, "it keeps the cap that it had"))
        self.assertEqual((self.kernel(names[1])[1], self.kernel("claudeheavy.slice")), before)
        data = self.reserve("--end")
        self.assertEqual((data["undone"], data["units"], self.kernel(names[1])[1], self.kernel("claudeheavy.slice")), (True, names, *before))

    def test_a_dry_run_asks_only_what_it_says(self):
        names = [self.session(n, 200 + n) for n in range(3)]
        self.breaks([names[1], "no"])
        data = self.reserve("--for", "1h", "--disk", "40M", "--dry-run")
        self.assertEqual(([w["disk_capped"] for w in data["windows"]], data["run_capped"], data["run_why_not"]), ([True, None, True], True, None))
        self.assertEqual([call[1] for call in self.calls()], ["show"] * 5)
        self.breaks(["claudeheavy.slice", "no"])
        self.close(names[0])
        data = self.reserve("--for", "1h", "--disk", "40M", "--dry-run")    # its record is still there, and its unit is not
        self.assertEqual(([w["disk_capped"] for w in data["windows"]], data["run_capped"]), ([None, True, True], None))
        self.assertIn("What goes through `claude-meter run` gets the same cap", self.run_it("reserve", "--for", "1h", "--disk", "40M", "--dry-run"))
        self.calls()
        data = self.reserve("--for", "1h", "--dry-run")
        self.assertEqual(([w["disk_capped"] for w in data["windows"]], data["run_capped"]), ([None] * 3, None))
        self.assertEqual(self.calls(), [["systemctl", "show", "-p", "ActiveState", SERVICE]])

    def test_with_no_window_to_lower(self):
        out = self.run_it("reserve", "--for", "1h")
        self.assertIn("No window to lower now.\nThe sessions that open later yield too.\n", out)
        name = self.session(1, 200)
        self.wait_for(lambda: self.unit(name) == IDLE)
        self.assertEqual(self.reserve("--end")["units"], [name])
        self.assertEqual(self.unit(name), NONE)

    # ---- one at a time

    def test_there_is_one_at_a_time(self):
        self.reserve("--for", "1h", "--why", "mine")
        files = [(path.read_text(), path.stat().st_mtime_ns, path.stat().st_ino) for path in (self.state, self.undo)]
        for more in ((), ("--dry-run",)):
            self.reserve("--for", "2h", "--why", "other", *more, code=1)
            self.assertRegex(self.stderr, r'\Aclaude-meter: nothing was reserved: the machine is already reserved until [\d :-]+, "mine", by a terminal \(pid 70\)\n\Z')
        self.assertEqual([(path.read_text(), path.stat().st_mtime_ns, path.stat().st_ino) for path in (self.state, self.undo)], files)
        self.assertEqual(len(self.calls("systemd-run")), 1)

    def test_two_that_open_at_once(self):
        """Both saw that nothing was reserved. The one that comes second changes no file, and says who has it."""
        self.session(1, 200)
        argv = [sys.executable, "-c", MAIN, "command", str(SCRIPT), "reserve", "--for"]
        self.m.process(SHELL, self.own)    # they are processes of their own, of the terminal of this test
        for _ in range(3):
            both = [subprocess.Popen([*argv, f"{hours}h", "--why", f"for {hours}", "--json"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for hours in (1, 2)]
            got = {p.args[7]: (*p.communicate(timeout=30), p.returncode) for p in both}
            won, lost = sorted(got.values(), key=lambda x: x[2])
            self.assertEqual((won[2], lost[2]), (0, 1), got)
            why = json.loads(won[0])["why"]
            self.assertRegex(lost[1], rf'\Aclaude-meter: nothing was reserved: the machine is already reserved until [\d :-]+, "{why}", by a terminal \(pid \d+\)\n\Z')
            self.assertEqual(self.said()["why"], why)
            self.reserve("--end")

    def test_the_second_one_waits_for_the_file_of_the_first(self):
        """It is systemd that says no, before the first one has a file."""
        (self.fake / "service").write_text(json.dumps({"state": "active", "pid": os.getpid()}))
        self.addCleanup((self.fake / "service").unlink)
        (self.runtime / "claude-meter").mkdir()
        other = threading.Timer(0.3, lambda: self.state.write_text(json.dumps({"version": 1, **self.order(why="first"), "windows": [], "run": None, "left_alone": []})))
        other.start()
        self.addCleanup(other.join)
        with mock.patch.object(cm, "service_ended", side_effect=[True, *[False] * 1000]):
            self.reserve("--for", "1h", code=1)
        self.assertIn('already reserved until', self.stderr)
        self.assertIn('"first"', self.stderr)
        self.assertEqual((self.said()["why"], self.undo.exists()), ("first", False))

    def test_one_that_starts_or_ends_and_has_no_file(self):
        self.patch(cm, "READY", 0.2)
        (self.fake / "service").write_text(json.dumps({"state": "deactivating", "pid": 1}))
        self.addCleanup((self.fake / "service").unlink)
        self.assertEqual(self.run_it("reserve"), "A reservation starts or ends now.\n")
        self.assertEqual((self.reserve()["reserved"], self.reserve()["start"]), (True, None))
        self.reserve("--for", "1h", code=1)
        self.assertEqual(self.stderr, "claude-meter: nothing was reserved: another reservation starts or ends now. Try again in a moment\n")

    def test_the_commands_take_turns(self):
        self.patch(cm, "TURN", 0.1)
        (self.runtime / "claude-meter").mkdir()
        folder = os.open(self.runtime / "claude-meter", os.O_RDONLY)
        self.addCleanup(os.close, folder)
        fcntl.flock(folder, fcntl.LOCK_EX)
        for argv in (("--for", "1h"), ("--end",)):
            self.reserve(*argv, code=1)
            self.assertEqual(self.stderr, "claude-meter: another `claude-meter reserve` is at it: try again in a moment\n")
        self.assertEqual(self.calls("systemd-run"), [])

    # ---- when it cannot be

    def test_without_systemd(self):
        """It says so, and never lowers with nice."""
        self.session(1, 200)
        nice = os.nice(0)
        for spoil, why in ((lambda: (self.bin / "systemctl").write_text("#!/bin/sh\necho 'Failed to connect to user scope bus: no' >&2\nexit 1\n"), "systemctl: Failed to connect to user scope bus: no"),
                           (lambda: (self.bin / "systemctl").write_text("#!/bin/sh\n"), "systemctl says nothing of use"),
                           (lambda: (os.environ.update(PATH="/nowhere"), (self.bin / "systemctl").unlink()), "systemctl: No such file or directory"), (lambda: os.environ.update(XDG_RUNTIME_DIR=""), "there is no XDG_RUNTIME_DIR"),
                           (lambda: os.environ.pop("XDG_RUNTIME_DIR"), "there is no XDG_RUNTIME_DIR")):
            spoil()
            for argv in ((), ("--for", "1h"), ("--for", "1h", "--dry-run"), ("--end",)):
                self.reserve(*argv, code=1)
                self.assertEqual(self.stderr, f"claude-meter: this needs the systemd of the user, and nothing was changed: {why}\n")
        self.assertEqual((os.nice(0), list(self.runtime.iterdir())), (nice, []))

    def test_a_keeper_that_never_is_ready(self):
        name = self.session(1, 200)
        self.patch(cm, "READY", 0.4)
        self.breaks([name, "slow", 1])
        self.reserve("--for", "1h", code=1)
        self.assertRegex(self.stderr, r"\Aclaude-meter: nothing was reserved, since its service did not say in time that it was ready \(.+\)\. All is as it was\.\n\Z")
        self.assertEqual((self.unit(name), (self.fake / "service").exists(), list((self.runtime / "claude-meter").iterdir())), (NONE, False, []))

    def test_what_it_does_after_it_was_told_to_end_is_undone_too(self):
        """It was asking systemd about a window, and then it lowers it."""
        name = self.session(1, 200)
        self.breaks([name, "slow", 1])
        with mock.patch.object(cm, "first_look", lambda *_: self.wait_for(lambda: f'"{name}"' in (self.fake / "log").read_text())):
            self.reserve("--for", "1h", code=1)
        self.assertEqual([call[4:] for call in self.calls("set-property")], [["CPUWeight=idle"], ["CPUWeight="]])
        self.assertEqual((self.unit(name), self.undo.exists()), (NONE, False))

    def test_a_keeper_that_ends_at_once(self):
        self.patch(cm, "READY", 60)
        os.environ["MAIN"] = "raise SystemExit('it broke')"
        start = time.monotonic()
        self.reserve("--for", "1h", code=1)
        self.assertLess(time.monotonic() - start, 20)
        self.assertIn("its service did not say in time that it was ready", self.stderr)
        self.assertFalse(self.state.exists())

    def test_a_systemd_run_that_fails(self):
        self.breaks(["--collect", "no"])
        self.reserve("--for", "1h", code=1)
        self.assertEqual(self.stderr, "claude-meter: nothing was reserved: systemd-run: Failed to do it: no\n")

    def test_when_no_window_takes_it_nothing_is_reserved(self):
        names = [self.session(n, 200 + n, has={"CPUWeight": "70"}) for n in range(2)]
        self.breaks([names[0], "no", 5], [names[1], "no", 5])
        self.reserve("--for", "1h", code=1)
        self.assertEqual(self.stderr, "claude-meter: nothing was reserved, since no window could be lowered: " + "; ".join(f"{name}, systemctl: Failed to do it: no" for name in names) + ". All is as it was.\n")
        self.assertEqual(([self.unit(name)["CPUWeight"] for name in names], (self.fake / "service").exists(), self.state.exists()), (["70"] * 2, False, False))

    def test_when_some_take_it_the_rest_are_named(self):
        names = [self.session(n, 200 + n) for n in range(3)]
        self.breaks([names[1], "no", 4])
        data = self.reserve("--for", "1h")
        self.assertEqual([(w["unit"], w["lowered"]) for w in data["windows"]], [(names[0], True), (names[1], False), (names[2], True)])
        self.reserve("--end")

    def test_bad_arguments(self):
        for argv, text in ((("--for", "0"), "is not a time"), (("--for", "0m"), "from 1 minute to 12 hours"), (("--for", "13h"), "from 1 minute to 12 hours"), (("--for", "721m"), "from 1 minute"), (("--for", "-1h"), "argument --for"),
                           (("--for=-1h",), "is not a time"), (("--for", "nan"), "is not a time"), (("--for", ""), "is not a time"), (("--for", "\u0661h"), "is not a time"), (("--why", "x"), "--why needs --for"),
                           (("--disk", "4M"), "--disk needs --for"), (("--only", "x"), "--only needs --for"), (("--dry-run",), "--dry-run needs --for"), (("--end", "--for", "1h"), "--end goes alone"), (("--end", "--why", "x"), "--end goes alone"),
                           (("--for", "1h", "--why", "a\nb"), "one line of 1 to 60 characters"), (("--for", "1h", "--why", "x" * 61), "one line"), (("--for", "1h", "--why", ""), "one line"), (("--for", "1h", "--why", "  "), "one line"),
                           (("--for", "1h", "--why", "\033[31m"), "one line"), (("--for", "1h", "--why", "\u202ex"), "one line"), (("--for", "1h", "--disk", "40"), "is not a rate"), (("--for", "1h", "--disk", "0M"), "is not a rate"),
                           (("--for", "1h", "--disk", "500K"), "is not a rate"), (("--for", "1h", "--disk", "-4M"), "argument --disk"), (("--for", "1h", "--only", ""), "it is empty"), (("x",), "unrecognized arguments")):
            self.reserve(*argv, code=2)
            self.assertIn(text, self.stderr, argv)
        self.assertEqual(self.calls(), [])
        self.assertEqual([cm.rate_of(x) for x in ("1M", "40M", "40m", "40MB", "40mb", "1G")], [10 ** 6, *[4 * 10 ** 7] * 4, 10 ** 9])
        self.assertEqual([cm.length_of(x) for x in ("1m", "60s", "90m", "12h")], [60, 60, 5400, 43200])

    def test_an_only_that_matches_nothing(self):
        self.session(1, 200)
        self.session(2, 201, konsole(70, 3), project="web")
        self.m.session(sid(3), 202, f"{OUTER}/x.scope", cwd="/work/busy")
        for which in ("nothing", sid(1)[:7], "9999", "projects", str(self.home / "projects/api")):
            self.reserve("--for", "1h", "--only", "api", "--only", which, code=2)
            self.assertEqual(self.stderr, f"claude-meter: --only {which!r}: no open session has that pid, that project folder, or an id that starts so (8 characters or more)\n")
        self.reserve("--for", "1h", "--only", "web", code=2)
        self.assertEqual(self.stderr, "claude-meter: --only 'web': only the window that opens the reservation has it, and that one is never lowered\n")
        self.reserve("--for", "1h", "--only", "busy", code=1)
        self.assertEqual(self.stderr, "claude-meter: nothing was reserved, since --only names no window that can be lowered: 00000003, it yields already, inside `claude-meter run`\n")
        self.assertEqual(self.calls("set-property") + self.calls("systemd-run"), [])
        self.assertEqual(len(self.reserve("--for", "1h", "--only", "api")["windows"]), 1)

    def test_a_disk_cap_without_a_disk(self):
        shutil.rmtree(self.m.blocks)
        self.reserve("--for", "1h", "--disk", "4M", code=1)
        self.assertEqual(self.stderr, "claude-meter: nothing was reserved: there is no real disk here for --disk to cap\n")

    def test_what_nothing_would_hold(self):
        for leader in (os.getpid(), 0, 99999):    # this same process, one that this machine does not see, and one that ended
            self.patch(cm.os, "getsid", lambda _, leader=leader: leader)
            self.reserve("--for", "1h", code=1)
            self.assertIn("nothing would hold the reservation", self.stderr)
        self.assertEqual(self.calls("systemd-run"), [])

    def test_the_window_of_the_command_is_spared_too(self):
        """Also when it is not the one of what holds it."""
        self.session(1, 200)
        self.in_window(konsole(200))
        data = self.reserve("--for", "1h")
        self.assertEqual((data["windows"], [(x["pid"], x["why"]) for x in data["left_alone"]]), ([], [(200, "same_window")]))

    def test_a_ctrl_c_while_it_opens_undoes_it(self):
        """With its file there, and before the service writes it."""
        name = self.session(1, 200)
        self.addCleanup(signal.signal, signal.SIGINT, signal.signal(signal.SIGINT, signal.default_int_handler))
        for ready in (lambda: self.unit(name) == IDLE and self.state.exists(), lambda: True):
            with mock.patch.object(cm, "first_look", lambda *_: (self.wait_for(ready), signal.raise_signal(signal.SIGINT))), self.assertRaises(KeyboardInterrupt):
                self.reserve("--for", "1h")
            self.assertEqual((self.unit(name), (self.fake / "service").exists()), (NONE, False))

    def test_a_ctrl_c_does_not_end_the_one_of_another(self):
        """It opened just before, and systemd had not said it yet."""
        name = self.session(1, 200)
        self.reserve("--for", "1h", "--why", "first")
        ask = cm.ask

        def interrupted(wait, *command):
            if command[0] == "systemd-run":
                raise KeyboardInterrupt
            return ask(wait, *command)

        with mock.patch.object(cm, "service_ended", side_effect=[True, False, False, False]), mock.patch.object(cm, "ask", interrupted), self.assertRaises(KeyboardInterrupt):
            self.reserve("--for", "2h", "--why", "second")
        self.assertEqual((self.unit(name), self.reserve()["why"], self.calls("stop")), (IDLE, "first", []))

    # ---- its end

    def crash(self):
        """A kill -9 of the keeper, and a systemd that cannot undo what it did."""
        self.breaks(["set-property", "no"])
        os.kill(json.loads((self.fake / "service").read_text())["pid"], signal.SIGKILL)
        self.wait_for(lambda: not (self.fake / "service").exists())
        self.assertEqual((self.state.exists(), self.undo.exists(), (self.fake / "ended").read_text()), (True, True, "[-9, 1]"))

    def test_a_keeper_that_is_killed_is_undone(self):
        name = self.session(1, 200)
        self.reserve("--for", "1h")
        os.kill(json.loads((self.fake / "service").read_text())["pid"], signal.SIGKILL)
        self.wait_for(lambda: not (self.fake / "service").exists())
        self.assertEqual((self.unit(name), list((self.runtime / "claude-meter").iterdir())), (NONE, []))

    def test_what_was_left_is_undone_before_the_next_one(self):
        name = self.session(1, 200, has={"CPUWeight": "300"})
        self.reserve("--for", "1h", "--why", "first")
        self.crash()
        self.assertEqual(self.run_it("reserve"), "Nothing is reserved. But not all that the last one changed was undone: `claude-meter reserve --end` tries again.\n")
        self.assertEqual((self.reserve()["reserved"], self.reserve()["not_undone"]), (False, True))
        script = self.undo.read_text()
        self.reserve("--for", "2h", "--why", "second", code=1)
        self.assertEqual(self.stderr, f"claude-meter: nothing was reserved: what an earlier reservation changed could not be undone (/bin/sh: {name} did not get back what it had)\n")
        self.assertEqual((self.undo.read_text(), self.said()["why"]), (script, "first"))
        self.breaks()
        self.assertIn("An earlier reservation left something changed: that would be undone first.", self.run_it("reserve", "--for", "2h", "--dry-run"))
        self.calls()
        self.reserve("--for", "2h", "--why", "second")
        self.assertEqual([call[3:] for call in self.calls("set-property")], [[name, "CPUWeight=300"], [name, "CPUWeight=idle"]])
        self.assertEqual(self.said()["windows"][0]["before"], {"CPUWeight": "300"})
        self.reserve("--end")
        self.assertEqual(self.unit(name)["CPUWeight"], "300")

    def test_the_end_without_the_service(self):
        name = self.session(1, 200)
        self.reserve("--for", "1h")
        self.crash()
        data = self.reserve("--end", code=1)
        self.assertEqual((data["ended"], data["undone"], data["why_not"], data["not_as_before"]),
                         (True, False, f"/bin/sh: {name} did not get back what it had", [{"unit": name, "why": "it has CPUWeight=idle, and it had CPUWeight="}]))
        text = self.run_it("reserve", "--end", code=1)
        self.assertEqual(text, f"The reservation is over, and not all is as it was: /bin/sh: {name} did not get back what it had.\n  {name}: it has CPUWeight=idle, and it had CPUWeight=\n`claude-meter reserve --end` tries again.\n")
        self.breaks()
        self.assertEqual(self.run_it("reserve", "--end"), f"The reservation is over. Each unit that it changed is as it was: {name}.\n")
        self.assertEqual((self.unit(name), self.calls("systemd-run")[1:]), (NONE, []))

    def test_the_end_of_nothing(self):
        self.assertEqual(self.run_it("reserve", "--end"), "Nothing is reserved.\n")
        self.assertEqual({key: self.reserve("--end")[key] for key in ("ended", "undone", "units")}, {"ended": False, "undone": True, "units": []})
        self.assertEqual(self.calls("stop") + self.calls("set-property"), [])
        self.state.write_text("what is left without its script is of nobody")
        self.reserve("--end")
        self.assertFalse(self.state.exists())

    def test_the_end_says_which_one_is_not_as_it_was(self):
        """The script believed systemd."""
        names = [self.session(n, 200 + n, has={"CPUWeight": "300"}) for n in range(3)]
        self.reserve("--for", "1h")
        self.breaks([names[1], "yes", 1])
        self.close(names[2])
        data = self.reserve("--end", code=1)
        self.assertEqual((data["undone"], data["units"], data["not_as_before"]), (False, names, [{"unit": names[1], "why": "it has CPUWeight=idle, and it had CPUWeight=300"}]))

    def test_the_end_looks_at_the_kernel_too(self):
        """systemd can say that it gave back what the kernel still has."""
        self.window(OUTER, CPUWeight="idle")
        names = [self.session(1, 200, has={"CPUWeight": "300"}), self.session(2, 201, has={"CPUWeight": "idle"}), self.session(3, 202, has={"IOReadBandwidthMax": ["/dev/sda 40000000"]})]
        cpu, disk = "systemd gave it back, and its CPU still yields", "systemd gave it back, and its disk still has the cap"
        for deaf, wrong in ((names[0], cpu), (names[1], disk), ("claudeheavy.slice", disk), (names[2], cpu), (None, None)):    # names[2] has a cap of its own, by chance the same
            self.reserve("--for", "1h", "--disk", "40M")
            self.breaks(*([[deaf, "deaf", 1]] if deaf else []))
            data = self.reserve("--end", code=1 if deaf else 0)
            self.assertEqual((data["undone"], data["not_as_before"]), (not deaf, [{"unit": deaf, "why": wrong}] if deaf else []))
            self.assertEqual([self.unit(name)["CPUWeight"] for name in names], ["300", "idle", "[not set]"])
            for path, name in ((konsole(200), names[0]), (konsole(201), names[1]), (konsole(202), names[2]), (OUTER, "claudeheavy.slice")):    # as it was, for the next one
                self.window(path, **self.unit(name))

    def test_the_end_gives_the_kernel_a_moment(self):
        """systemd answers before it does it."""
        name = self.session(1, 200)
        self.reserve("--for", "1h", "--disk", "40M")
        self.patch(cm, "TAKING", 10)
        self.breaks([name, "late", 1])
        start = time.monotonic()
        self.assertTrue(self.reserve("--end")["undone"])
        self.assertLess(time.monotonic() - start, 8)
        self.assertEqual(self.kernel(name), ("0", ""))

    def test_an_end_that_does_not_come(self):
        self.patch(cm, "STOPPING", 0.2)
        self.session(1, 200)
        self.reserve("--for", "1h")
        self.breaks(["stop", "hang", 1])
        self.assertEqual(self.reserve("--end", code=1)["why_not"], "systemctl did not answer in time")

    def test_the_fields_of_the_json_are_those_of_the_readme(self):
        self.session(1, 200)
        self.session(2, 201, konsole(70, 2))
        data, end = self.reserve("--for", "1h"), None
        end = self.reserve("--end")
        text = (ROOT / "README.md").read_text().partition("**`claude-meter reserve --json`**")[2].partition("\n## ")[0]
        parts = re.split(r"(?m)^\*\*(?=`windows|`sessions|`left_alone|`claude-meter reserve --end)", text)
        self.assertEqual([set(re.findall(r"(?m)^\| `(\w+)` \|", part)) for part in parts],
                         [set(data), set(data["windows"][0]), set(data["windows"][0]["sessions"][0]), set(data["left_alone"][0]), set(end)])
        self.assertEqual(set(re.findall(r"`(\w+)`", next(line for line in parts[3].splitlines() if line.startswith("| `why`")))) - {"why"}, set(cm.ALONE))

    def test_odd_files_of_a_reservation(self):
        """They are none: nothing of them is told, and none stops the end of one."""
        self.session(1, 200)
        self.reserve("--for", "1h")
        good, places = self.said(), cm.Places()
        self.assertEqual(cm.read_state(places), good)
        odd = [None, 5, "x", [], {}, True, -1, float("nan"), float("inf"), 10 ** 400]
        texts = ["", "{", "[]", "null", "[" * 100_000, "x" * (10 << 20), json.dumps(good) + " " * (10 << 20)]
        for key in cm.A_RESERVATION:
            texts += [json.dumps({**good, key: value}) for value in odd if type(value) not in cm.A_RESERVATION[key]] + [json.dumps({x: y for x, y in good.items() if x != key})]
        texts += [json.dumps({**good, "version": 2}), json.dumps({**good, "end": float("nan")}), json.dumps({**good, "end": 1e300}), json.dumps({**good, "start": -1}), json.dumps({**good, "holder": {}}), json.dumps({**good, "windows": [{}]}),
                  json.dumps({**good, "windows": [{**good["windows"][0], "sessions": [5]}]}), json.dumps({**good, "left_alone": [{"session": 5}]}), json.dumps({**good, "run": {}})]
        for text in texts:
            self.state.write_text(text)
            self.assertIsNone(cm.read_state(places), text[:200])
            self.assertIsNone(cm.reservation(places))
        self.assertEqual(self.run_it("reserve"), "A reservation starts or ends now.\n")
        self.state.unlink()
        self.state.symlink_to(self.home / "x")
        (self.home / "x").write_text(json.dumps(good))
        self.assertIsNone(cm.read_state(places))
        self.assertEqual(self.run_it("reserve", "--end"), "The reservation is over. It leaves nothing changed.\n")

    def test_the_words_of_a_reservation(self):
        (self.runtime / "claude-meter").mkdir()
        places, now = cm.Places(), time.time()
        noon = datetime.fromtimestamp(now).replace(hour=12, minute=30).timestamp()
        for end, why, said in ((now + 60, "x", True), (now - 1, "x", False), (now + 13 * 3600, "x", False), (now + 60, "x\ny", None), (now + 60, "x" * 61, None)):
            self.state.write_text(json.dumps({"version": 1, **self.order(why=why, start=1, end=end), "windows": [], "run": None, "left_alone": []}))
            got = cm.reservation(places)
            self.assertEqual(got, None if said is False else f"reserved until {cm.until_when(end)}" + (', "x"' if said else ""))
        self.assertEqual((cm.until_when(noon), cm.until_when(noon + 86400 * 2)[-6:], len(cm.until_when(noon + 86400 * 2))), ("12:30", " 12:30", 16))


if __name__ == "__main__":
    unittest.main()
