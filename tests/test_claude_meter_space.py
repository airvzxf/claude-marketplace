"""Unit tests for the space of plugins/meter/bin/claude-meter (stdlib only): `space` and `space --measure`.

The projects are real folders in a throwaway HOME; the mount points, the other file systems and the clocks are made up.
Run from the repository root:  python3 -m unittest discover -s tests -v
"""
import contextlib
import errno
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_claude_meter import PLUGIN, ROOT, START, Case, answer, cm, sid  # noqa: E402

DAY = 86400
NOW = START.timestamp()                # 2026-03-02 10:00 UTC
KB = 1000


def blocks(*paths):
    """What some files and folders take, each one alone."""
    return sum(os.lstat(path).st_blocks * 512 for path in paths)


def every(top, *without):
    """All the paths of a folder, without some of them and what they hold."""
    out = [top]
    for folder, names, files in os.walk(top):
        names[:] = [x for x in names if Path(folder, x) not in without]
        out += [Path(folder, x) for x in (*names, *files)]
    return out


class Monotonic:
    """The clock that measures how long the walk takes: `step` seconds more at each look."""

    def __init__(self, step=0.0):
        self.now, self.step, self.at = 100.0, step, {}    # at: look -> what happens then
        self.looks = 0

    def __call__(self):
        self.looks += 1
        self.now += self.step
        self.at.get(self.looks, lambda: None)()
        return self.now


class Base(Case):
    def setUp(self):
        super().setUp()
        self.time = NOW
        self.proc = self.home.parent / "proc"
        (self.proc / "self").mkdir(parents=True)
        self.mounted("/")
        self.temporary = self.home.parent / "temporary"
        case = self

        class Places(cm.Places):
            def __init__(self):
                super().__init__()
                self.proc, self.temporary = str(case.proc), [str(case.temporary)]    # these projects are all in the real /tmp

        self.patch(mock.patch.object(cm, "Places", Places))
        self.patch(mock.patch.object(cm.time, "time", lambda: self.time))
        self.sessions = 0

    def patch(self, patch):
        patch.start()
        self.addCleanup(patch.stop)

    def mounted(self, *points):
        """The mountinfo of a machine where all is in one disk, or a point with its own: (path, number)."""
        rows = [(x, "8:1") if isinstance(x, str) else x for x in points]
        (self.proc / "self/mountinfo").write_bytes(b"".join(
            b"%d 1 %s / %s rw,relatime shared:1 - ext4 /dev/sda1 rw\n" % (i, number.encode(), re.sub(rb"[ \t\n\\]", lambda m: b"\\%03o" % m[0][0], os.fsencode(path))) for i, (path, number) in enumerate(rows)))

    def project(self, name, *files, read=True, size=5 * KB):
        """A folder with some files, which a session worked in."""
        path = name if isinstance(name, Path) else self.home / name
        path.mkdir(parents=True, exist_ok=True)
        for file in files:
            (path / file).parent.mkdir(parents=True, exist_ok=True)
            (path / file).write_bytes(b"x" * size)
        self.sessions += 1
        self.write(self.sessions, answer(f"msg_{self.sessions}", sid(self.sessions), cwd=path))
        if read:
            self.ingest()
        return path

    def measure(self, days=0):
        """Some days later, measure."""
        self.time += days * DAY
        return self.run_it("space", "--measure")

    def ask(self, *argv):
        return json.loads(self.run_it("space", "--json", *argv))

    def space(self, value="own_bytes", *argv):
        return {row["project"].replace(f"{self.home}/", ""): row[value] for row in self.ask("--top", "0", *argv)["rows"]}


class Walk(Base):
    """What each folder takes."""

    def test_projects_one_in_another_count_once_each(self):
        a = self.project("a", "one", "sub/two")
        b = self.project("a/x/b", "three")
        c = self.project("a/x/b/c", "four", "five")
        self.measure()
        self.assertEqual(self.space(), {"a": blocks(*every(a, b)), "a/x/b": blocks(*every(b, c)), "a/x/b/c": blocks(*every(c))})
        self.assertEqual(self.space("files"), {"a": 2, "a/x/b": 1, "a/x/b/c": 2})
        self.assertEqual(self.space("projects_inside"), {"a": 2, "a/x/b": 1, "a/x/b/c": 0})
        self.assertEqual(self.space("inside_own_bytes"), {"a": blocks(*every(b)), "a/x/b": blocks(*every(c)), "a/x/b/c": 0})
        self.assertEqual(self.ask()["total"]["own_bytes"], blocks(*every(a)))

    def test_the_same_as_du(self):
        du = shutil.which("du")
        a = self.project("a", *("/".join([*"xyz"[:i % 4], f"file {i}"]) for i in range(40)))
        (a / "empty").mkdir()
        (a / "link").symlink_to(a / "file 0")
        os.link(a / "x/file 1", a / "x/again")
        with open(a / "sparse", "wb") as f:
            f.truncate(10 ** 9)
        os.mkfifo(a / "pipe")
        self.measure()
        got = self.space()["a"]
        self.assertLess(got, 10 ** 6)
        if not du or subprocess.run([du, "--version"], capture_output=True).returncode:
            self.skipTest("there is no du of GNU here")
        self.assertEqual(got, int(subprocess.run([du, "-sx", "-B1", a], capture_output=True, text=True, check=True).stdout.split()[0]))

    def test_a_folder_takes_something_too(self):
        """Not in every file system: here it could be 0."""
        a = self.project("a", "one", "sub/two")
        real, files = os.lstat, blocks(a / "one", a / "sub/two", a / "sub")
        with mock.patch.object(cm.os, "lstat", lambda path: mock.Mock(st_blocks=8, st_dev=real(path).st_dev)):
            self.assertEqual(cm.walk(str(a), {}, set(), lambda: None), (4096 + files, 2, 0))

    def test_links_are_not_followed(self):
        other = self.home / "other"
        other.mkdir()
        (other / "big").write_bytes(b"x" * 10 ** 6)
        a = self.project("a", "one")
        (a / "folder").symlink_to(other)
        (a / "loop").symlink_to(a)
        (a / "round").symlink_to("round")
        self.measure()
        self.assertEqual((self.space()["a"], self.space("files")["a"]), (blocks(a, a / "one", a / "folder", a / "loop", a / "round"), 4))

    def test_a_file_with_several_names_counts_once_in_the_first_project(self):
        a, b = self.project("a", "one"), self.project("b", "two")
        os.link(a / "one", a / "again")
        os.link(a / "one", b / "again")
        os.link(b / "two", self.home / "outside")
        self.measure()
        self.assertEqual((self.space(), self.space("files")), ({"a": blocks(a, a / "one"), "b": blocks(b, b / "two")}, {"a": 1, "b": 1}))

    def elsewhere(self, **changes):
        """Make up what the kernel says of what has some name: a number of its file system, or an error."""
        real = os.scandir

        class Entry:
            def __init__(self, e):
                self.e, self.name, self.is_dir = e, e.name, e.is_dir

            def stat(self, follow_symlinks):
                x, change = self.e.stat(follow_symlinks=follow_symlinks), changes.get(self.name)
                if isinstance(change, Exception):
                    raise change
                return x if change is None else mock.Mock(st_mode=x.st_mode, st_blocks=x.st_blocks, st_nlink=x.st_nlink, st_ino=x.st_ino, st_dev=change)

        @contextlib.contextmanager
        def scandir(fd):
            with real(fd) as found:
                yield map(Entry, found)

        return mock.patch.object(cm.os, "scandir", lambda x: scandir(x) if isinstance(x, int) else real(x))

    def test_another_file_system_is_not_entered(self):
        a = self.project("a", "one", "disk/big", "file")
        with self.elsewhere(disk=12345, file=12345):
            self.measure()
        self.assertEqual((self.space()["a"], self.space("files")["a"]), (blocks(a, a / "one"), 1))

    def test_a_mount_point_is_not_entered(self):
        """A bind mount has the same number as what is around it."""
        a = self.project("a", "one", "b nd\\/big", "deep/er/big", "deep/two", "single")
        self.mounted("/", str(a / "b nd\\"), str(a / "deep/er"), str(a / "single"), str(a.parent), str(self.home / "x"))
        self.measure()
        self.assertEqual((self.space()["a"], self.space("files")["a"]), (blocks(a, a / "one", a / "deep", a / "deep/two"), 2))

    def test_a_project_that_is_itself_a_mount_point(self):
        a = self.project("a", "one")
        self.mounted("/", (str(a), "8:2"))
        self.measure()
        self.assertEqual(self.space()["a"], blocks(a, a / "one"))

    @unittest.skipIf(os.geteuid() == 0, "root can read all")
    def test_a_folder_that_cannot_be_read_is_told_and_the_walk_goes_on(self):
        a = self.project("a", "one", "closed/big", "listed/big", "open/two")
        b = self.project("b", "one")
        for path, mode in ((a / "closed", 0), (a / "listed", 0o444), (b, 0)):
            path.chmod(mode)
            self.addCleanup(path.chmod, 0o755)
        self.measure()
        self.assertEqual(self.space(), {"a": blocks(a, a / "one", a / "closed", a / "listed", a / "open", a / "open/two"), "b": blocks(b)})
        self.assertEqual(self.space("unreadable_folders"), {"a": 2, "b": 1})
        total = self.ask()["total"]
        self.assertEqual((total["own_at_least"], total["boxes_at_least"]), (True, False))
        out = self.run_it("space")
        self.assertRegex(out, r"(?m)^~/a +≥ \d+ kB +0 B ")
        self.assertRegex(out, r"(?m)^total +≥ \d+ kB +0 B ")
        self.assertIn("≥: a part of it could not be read or measured, so it is that or more.", out)

    def test_what_goes_away_during_the_walk(self):
        a = self.project("a", "one", "gone/big", "file")
        real = os.open

        def slow(path, flags, *mode, **more):
            if path == "gone":
                shutil.rmtree(a / "gone")
            return real(path, flags, *mode, **more)

        with self.elsewhere(file=FileNotFoundError()), mock.patch.object(cm.os, "open", slow):
            self.measure()
        self.assertEqual((self.space("files")["a"], self.space("unreadable_folders")["a"]), (1, 0))
        with self.elsewhere(file=OSError(errno.EIO, "a bad disk")):
            self.measure()
        self.assertEqual((self.space("files")["a"], self.space("unreadable_folders")["a"]), (1, 1))

    def test_a_folder_that_becomes_a_link_is_not_followed(self):
        """A box can do it between the look and the step in."""
        a = self.project("a", "one", "folder/two")
        other = self.home / "other"
        other.mkdir()
        (other / "big").write_bytes(b"x")
        real = os.open

        def swap(path, flags, *mode, **more):
            if path == "folder" and not (a / "folder").is_symlink():
                shutil.rmtree(a / "folder")
                (a / "folder").symlink_to(other)
            return real(path, flags, *mode, **more)

        with mock.patch.object(cm.os, "open", swap):
            self.measure()
        self.assertEqual((self.space("files")["a"], self.space("unreadable_folders")["a"]), (1, 0))

    def test_a_project_that_goes_away_during_the_walk(self):
        a, b = self.project("a", "one"), self.project("b", "two")
        real = cm.walk

        def slow(top, *more):
            if top == str(b) and b.exists():
                shutil.rmtree(b)
            return real(top, *more)

        with mock.patch.object(cm, "walk", slow):
            self.measure()
        self.assertEqual((self.space(), self.ask()["not_reached"]), ({"a": blocks(*every(a))}, 0))

    def test_names_that_are_not_utf_8(self):
        a = self.project("a", "one")
        with open(os.fsencode(a) + b"/caf\xe9", "wb") as f:
            f.write(b"x" * 5000)
        odd = Path(os.fsdecode(os.fsencode(self.home) + b"/proyect\xf3 \\x41"))
        odd.mkdir()
        (odd / "two").write_bytes(b"x")
        self.write(9, answer("msg_9", sid(9), cwd=self.home))
        self.ingest()
        with contextlib.closing(sqlite3.connect(self.ledger)) as db, db:
            db.execute("INSERT INTO projects (name) VALUES (?)", (cm.storable(str(odd)),))
        self.measure()
        got = self.space("files")
        self.assertEqual(got, {"a": 2, "proyect\\xf3 \\x41": 1})
        self.assertIn("~/proyect\\xf3 \\x41", self.run_it("space"))
        shutil.rmtree(odd)
        self.measure(1)
        self.assertEqual(self.space("gone"), {"a": False, "proyect\\xf3 \\x41": True})

    def test_a_tree_deeper_than_any_path(self):
        a = self.project("a", "one")
        name, fd, size = "deep" * 10, os.open(a, os.O_RDONLY), blocks(a / "one")
        for _ in range(300):    # 12 000 characters
            os.mkdir(name, dir_fd=fd)
            fd, was = os.open(name, os.O_RDONLY, dir_fd=fd), fd
            size += os.fstat(was).st_blocks * 512
            os.close(was)
        os.close(os.open("file", os.O_CREAT | os.O_WRONLY, dir_fd=fd))
        size += os.fstat(fd).st_blocks * 512
        os.close(fd)
        self.measure()
        self.assertEqual((self.space()["a"], self.space("files")["a"], self.space("unreadable_folders")["a"]), (size, 2, 0))

    def test_a_tree_with_more_levels_than_files_can_be_open(self):
        a = self.project("a", "one", "/".join("x" * 60) + "/deep", "side/two")
        real, opened = os.open, []

        def few(path, flags, *mode, **more):
            if len(opened) > 40 and path == "x":
                raise OSError(errno.EMFILE, "Too many open files")
            opened.append(path)
            return real(path, flags, *mode, **more)

        with mock.patch.object(cm.os, "open", few):
            self.measure()
        self.assertEqual((self.space("unreadable_folders")["a"], self.space("files")["a"]), (1, 2))
        self.assertTrue(a.exists())

    def test_no_file_is_opened_and_none_stays_open(self):
        a = self.project("a", "one", "sub/two")
        os.mkfifo(a / "pipe")
        real, opened = os.open, []
        with mock.patch.object(cm.os, "open", lambda path, flags, *mode, **more: opened.append((path, flags)) or real(path, flags, *mode, **more)):
            before = len(os.listdir("/proc/self/fd")) if os.path.isdir("/proc/self/fd") else 0
            self.measure()
            if before:
                self.assertEqual(len(os.listdir("/proc/self/fd")), before)
        mine = [(path, flags) for path, flags in opened if path in (str(a), "one", "sub", "two", "pipe")]
        self.assertEqual([path for path, _ in mine], [str(a), "sub"])
        self.assertTrue(all(flags & os.O_DIRECTORY and flags & os.O_NOFOLLOW and not flags & (os.O_WRONLY | os.O_RDWR) for _, flags in mine))


class Projects(Base):
    """Which ones are measured."""

    def test_what_is_left_out_and_why(self):
        boxes = self.state / "agent-box"
        self.project("a", "one")
        self.project(self.home)
        self.project(self.temporary / "t")
        self.project(boxes / "somewhere")
        for name in ("missing", "file", "link", "under/one"):
            self.project(name)
        (self.home / "missing").rmdir()
        (self.home / "file").rmdir()
        (self.home / "file").write_text("x")
        (self.home / "link").rmdir()
        (self.home / "link").symlink_to(self.home / "a")
        (self.home / "under").rename(self.home / "moved")
        (self.home / "under").symlink_to(self.home / "moved")
        with contextlib.closing(sqlite3.connect(self.ledger)) as db, db:
            db.executemany("INSERT INTO projects (name) VALUES (?)", [("/",), (str(self.home.parent),), (str(self.home / "a/one/x"),), ("me/other",)])
        out = self.measure()
        self.assertEqual(self.space("gone"), {"a": False})
        self.assertEqual(self.ask()["left_out"], {"missing": 2, "no_folder": 3, "unreachable": 0, "home": 3, "temporary": 1, "in_boxes": 1})
        self.assertRegex(out, r"^1 projects \(\d+ kB\) and 0 folders of boxes \(0 B\) measured in \d+\.\d s; 10 projects left out\. `claude-meter space` says the rest\.\n$")

    def test_the_real_temporary_folders(self):
        with mock.patch.dict(os.environ, TMPDIR="/scratch"):
            self.assertEqual(cm.Places.__mro__[1]().temporary, ["/tmp", "/var/tmp", "/dev/shm", "/run", "/scratch"])
        self.assertEqual(cm.Places.__mro__[1]().temporary, ["/tmp", "/var/tmp", "/dev/shm", "/run"])
        places = cm.Places()
        a = self.project("a", "one")
        places.temporary = [str(self.home.parent)]    # one that holds the home would leave all of it out
        self.assertIsNone(cm.left_out(places, str(a)))
        (self.home / "link").symlink_to(a)
        places.temporary = [str(self.home / "link")]
        self.assertEqual(cm.left_out(places, str(a)), "temporary")

    def test_one_that_cannot_be_looked_at_is_not_gone(self):
        self.project("a", "one")
        self.project("b", "one")
        self.measure()
        real = os.lstat

        def no(path, *more, **others):
            if str(path) == str(self.home / "b"):
                raise PermissionError(errno.EACCES, "no")
            return real(path, *more, **others)

        with mock.patch.object(cm.os, "lstat", no):
            self.measure(1)
        self.assertEqual((self.space("gone"), self.ask()["left_out"]["unreachable"]), ({"a": False, "b": False}, 1))
        self.assertRegex(self.run_it("space"), r"(?m)^~/b .*\n  measured 2026-03-02 10:00$")

    def box(self, project="github.com/me/api", kind="srt", *files):    # noqa: D102, the one of Case makes no folder
        path = super().box(project, kind)
        for file in ("home/x", *files):
            (path / file).parent.mkdir(parents=True, exist_ok=True)
            (path / file).write_bytes(b"x" * 5000)
        return path

    def test_the_boxes_of_a_project_of_an_unknown_one_and_of_both_kinds(self):
        api = self.repository(self.home / "api", "git@github.com:Me/API.git")
        self.project(api, "one")
        top, mine = self.state / "agent-box/github.com/me", self.state / "agent-box/github.com/Me/Api"    # GitHub takes any case
        for kind in ("srt", "podman"):
            self.box("github.com/Me/Api", kind)
        (mine / "mirror.git").mkdir()
        self.box("github.com/me/other")
        (top / "only/mirror.git").mkdir(parents=True)    # one that was never opened
        (top / "nothing").mkdir()
        self.box("gitlab.com/group/sub/deep")
        self.box("gitlab.com/containers/podman")    # its name is that of a kind
        self.measure()
        self.assertEqual(self.space("boxes_bytes"), {"api": blocks(*every(mine)), "me/other": blocks(*every(top / "other")), "me/only": blocks(*every(top / "only")),
                                                     "group/sub/deep": blocks(*every(self.state / "agent-box/gitlab.com/group/sub/deep")),
                                                     "containers/podman": blocks(*every(self.state / "agent-box/gitlab.com/containers/podman"))})
        self.assertEqual((self.space()["api"], self.space()["me/other"], self.space("box_files")["api"]), (blocks(*every(api)), 0, 2))
        self.assertEqual({r["project"]: r["responses"] for r in self.report("--until", "2099-01-01")["rows"]}, {str(api): 1})    # the report does not change

    def test_the_boxes_of_a_project_that_is_not_measured(self):
        api = self.repository(self.temporary / "api", "https://github.com/me/api")
        self.project(api, "one")
        self.box()
        self.box("gitlab.com/me/api")    # another one with the same name is in the same row
        self.measure()
        boxes = self.state / "agent-box"
        self.assertEqual(self.space("boxes_bytes"), {"me/api": blocks(*every(boxes / "github.com/me/api"), *every(boxes / "gitlab.com/me/api"))})

    def test_the_boxes_whose_project_is_known_later_or_no_more(self):
        """They are never in two rows."""
        self.box()
        self.project("a", "one")
        self.measure()
        self.assertEqual({k: v for k, v in self.space("boxes_bytes").items() if v}.keys(), {"me/api"})
        api = self.repository(self.home / "api", "https://github.com/me/api")
        self.project(api, "one")
        self.measure(1)
        size = blocks(*every(self.state / "agent-box/github.com/me/api"))
        self.assertEqual((self.space("boxes_bytes", "--since", "1d"), self.space("gone")["me/api"]), ({"a": 0, "api": size, "me/api": 0}, True))
        shutil.rmtree(api)
        self.measure(1)
        self.assertEqual((self.space("boxes_bytes", "--since", "1d"), self.space("gone")), ({"a": 0, "api": 0, "me/api": size}, {"a": False, "api": True, "me/api": False}))
        self.assertEqual(self.ask()["total"]["boxes_bytes"], size)

    def test_the_boxes_of_a_project_that_cannot_be_looked_at_now(self):
        """Its row of before is still there, with them: another one would count them twice."""
        api = self.repository(self.home / "api", "https://github.com/me/api")
        self.project(api, "one")
        self.box()
        self.measure()
        before, real, walk = self.space("boxes_bytes"), os.lstat, cm.walk

        def no(path, *more, **others):
            if str(path) == str(api):
                raise PermissionError(errno.EACCES, "no")
            return real(path, *more, **others)

        for patch in (mock.patch.object(cm.os, "lstat", no), mock.patch.object(cm, "walk", lambda top, *more: None if top == str(api) else walk(top, *more))):
            with patch:
                self.measure(1)
            self.assertEqual((self.space("boxes_bytes"), self.space("gone")), (before, {"api": False}))
        self.assertGreater(before["api"], 0)

    def test_a_folder_of_boxes_that_cannot_be_opened(self):
        self.project("a", "one")
        self.box("github.com/me/other")
        real = cm.walk
        with mock.patch.object(cm, "walk", lambda top, *more: None if top.endswith("/me/other") else real(top, *more)):
            self.measure()
        self.assertEqual((self.space("unreadable_box_folders"), self.ask()["total"]["boxes_at_least"]), ({"a": 0, "me/other": 1}, True))

    def test_a_project_that_holds_the_folder_of_the_boxes(self):
        self.box("github.com/me/other")
        state = self.project(self.state, "one")
        self.measure()
        self.assertEqual(self.space()[".local/state"], blocks(state, state / "one"))

    def test_when_nobody_can_say_which_boxes_there_are(self):
        self.project("a", "one")
        self.box()
        self.measure()
        real = os.scandir
        no = mock.patch.object(cm.os, "scandir", lambda x: (_ for _ in ()).throw(PermissionError(errno.EACCES, "no")) if x == str(self.state / "agent-box") else real(x))
        with no:
            self.measure(1)
        self.assertEqual((self.space("gone"), self.space("boxes_bytes")["a"]), ({"a": False, "me/api": False}, None))
        shutil.rmtree(self.state / "agent-box")
        self.measure(1)
        self.assertEqual(self.space("gone"), {"a": False, "me/api": True})


class Time(Base):
    """The ten minutes, and the machine that is reserved."""

    def clock(self, step=0.0):
        clock = Monotonic(step)
        self.patch(mock.patch.object(cm.time, "monotonic", clock))
        return clock

    @contextlib.contextmanager
    def reach(self, *names):
        """The walk has time only for these."""
        real, clock = cm.walk, Monotonic()

        def walk(top, *more):
            if top.replace(f"{self.home}/", "") not in names:
                clock.now += cm.WALK
            return real(top, *more)

        with mock.patch.object(cm, "walk", walk), mock.patch.object(cm.time, "monotonic", clock):
            yield

    def rows(self):
        return self.query("SELECT name, day, at / 1000, own > 0, boxes FROM space JOIN projects ON n = project ORDER BY day, name")

    def test_what_was_not_reached_gets_no_row(self):
        for name in "abc":
            self.project(name, "one")
        with self.reach("a", "b"):
            out = self.measure()
        self.assertEqual([row[0] for row in self.rows()], [str(self.home / x) for x in "ab"])
        self.assertIn("The 10 minutes were over before 1 more: they keep what they had.", out)
        self.assertEqual((self.ask()["not_reached"], self.space("gone")), (1, {"a": False, "b": False}))
        self.assertIn("The last measure had no time for 1 projects or folders of boxes", self.run_it("space"))

    def test_a_measure_that_was_cut_short_never_spoils_a_complete_one(self):
        self.repository(self.home / "a", "https://github.com/me/a")
        for name in "abc":
            self.project(name, "one")
        box = self.box("github.com/me/a") / "home"
        box.mkdir(parents=True)
        (box / "x").write_bytes(b"x" * 5000)
        self.measure()
        before, whole = self.rows(), self.space("total_bytes")
        for name in "abc":
            (self.home / name / "more").write_bytes(b"x" * 50_000)
        self.time += 3600
        with self.reach("a", "b"):
            self.measure()
        after = self.rows()
        self.assertEqual([(row[0], row[2] - NOW) for row in after], [(str(self.home / "a"), 0), (str(self.home / "b"), 3600), (str(self.home / "c"), 0)])
        self.assertEqual((after[0], after[2]), (before[0], before[2]))    # of the first one, only its boxes were not reached
        now = self.space("total_bytes")
        self.assertEqual((now["a"], now["c"]), (whole["a"], whole["c"]))
        self.assertGreater(now["b"], whole["b"])
        self.assertEqual((self.ask()["measured"]["epoch"], self.ask()["not_reached"]), (NOW + 3600, 2))

    def test_the_boxes_that_were_not_reached_are_not_known(self):
        self.repository(self.home / "a", "https://github.com/me/a")
        for name in "ab":
            self.project(name, "one")
        for name in ("a", "other"):
            (self.box(f"github.com/me/{name}") / "home").mkdir(parents=True)
        self.measure()
        with self.reach("a", "b"):
            self.measure(1)
        rows = {row["project"].rpartition("/")[2]: row for row in self.ask("--since", "1d")["rows"]}
        self.assertEqual({name: (row["boxes_bytes"] is None, row["total_bytes"] is None, row["change_bytes"], row["measured"]["epoch"] - NOW, row["gone"]) for name, row in rows.items()},
                         {"a": (True, True, None, DAY, False), "b": (False, False, 0, DAY, False), "other": (False, False, 0, 0, False)})
        self.assertRegex(self.run_it("space"), r"(?m)^~/a +\d+ kB +- +-$")
        self.assertEqual([self.ask()["total"][f"{x}_at_least"] for x in ("own", "boxes")], [False, True])
        self.measure(1)
        self.assertEqual(self.space("change_bytes", "--since", "1d"), {"a": 0, "b": 0, "me/other": 0})    # with the last whole one before

    def test_two_boxes_with_the_same_name_and_time_for_one(self):
        self.project("a", "one")
        for host in ("github.com", "gitlab.com"):
            (self.box(f"{host}/me/x") / "home").mkdir(parents=True)
            (self.box(f"{host}/me/x") / "home/x").write_bytes(b"x" * 5000)
        self.measure()
        whole = self.space("boxes_bytes")["me/x"]
        self.assertEqual(whole, blocks(*(path for host in ("github.com", "gitlab.com") for path in every(self.state / f"agent-box/{host}/me/x"))))
        with self.reach("a", ".local/state/agent-box/github.com/me/x"):
            self.measure(1)
        self.assertEqual((self.space("boxes_bytes")["me/x"], self.space("gone")["me/x"], self.ask()["not_reached"]), (whole, False, 1))

    def test_a_long_folder_does_not_hold_it(self):
        """One with many files is looked at as it goes, and not only at its end."""
        a, looks = self.project("a", *map(str, range(2000)), size=1), []
        cm.walk(str(a), {}, set(), lambda: looks.append(1))
        self.assertGreater(len(looks), 2000 // 256)

    def reserved(self, why='reserved until 18:30, "recording"'):
        return mock.patch.object(cm, "reservation", why if callable(why) else lambda places: why)

    def test_nothing_while_the_machine_is_reserved(self):
        self.project("a", "one")
        with self.reserved(), mock.patch.object(cm, "walk", side_effect=AssertionError("it walked")):
            self.assertEqual(self.measure(), 'The machine is reserved until 18:30, "recording": the space was not measured.\n')
            self.assertEqual(self.run_it("space", "--measure", "--quiet"), "")
        self.assertEqual(self.query("SELECT count(*) FROM measures"), [(0,)])

    def test_a_reservation_that_opens_during_the_walk(self):
        for name in "abc":
            self.project(name, *map(str, range(300)))
        clock, looks = self.clock(0.4), []

        def later(places):
            looks.append(clock.now)
            return "reserved until 18:30" if len(looks) == 4 else None

        with self.reserved(later):
            self.assertIn("the space was not measured", self.measure())
        self.assertEqual((self.query("SELECT count(*) FROM measures"), self.rows()), ([(0,)], []))
        self.assertTrue(all(1 <= b - a < 1.5 for a, b in zip(looks[1:], looks[2:])), looks)    # once a second

    def test_the_file_of_a_real_reservation(self):
        self.project("a", "one")
        runtime = self.home / "runtime"
        (runtime / "claude-meter").mkdir(parents=True)
        state = {"version": cm.STATE, "why": "a game", "start": self.time - 60, "end": self.time + 60, "holder": {"pid": 1}, "session": None, "project": None, "disk": None, "disks": [], "only": [],
                 "windows": [], "run": None, "left_alone": []}
        (runtime / "claude-meter/reserve.json").write_text(json.dumps(state))
        with mock.patch.dict(os.environ, XDG_RUNTIME_DIR=str(runtime)):
            self.assertIn('"a game": the space was not measured.', self.measure())
            self.time += 61
            self.assertIn("1 projects", self.measure())

    def test_nothing_is_locked_during_the_walk(self):
        self.project("a", "one")
        real = cm.walk

        def walk(*args):
            with contextlib.closing(sqlite3.connect(self.ledger, timeout=0, isolation_level=None)) as db, contextlib.closing(cm.lock(cm.Places(), 0)) as turn:
                db.execute("BEGIN EXCLUSIVE")
                db.execute("INSERT INTO owners (key) VALUES ('the sampler')")
                db.execute("COMMIT")
                self.assertIsNotNone(turn)
            self.assertEqual(self.run_it("space", "--measure", code=1), "")
            self.assertIn("another `claude-meter space --measure` is at it", self.stderr)
            return real(*args)

        with mock.patch.object(cm, "walk", walk):
            self.measure()
        self.assertEqual((self.query("SELECT key FROM owners"), self.query("SELECT count(*) FROM space")), ([("the sampler",)], [(1,)]))

    def test_what_an_ingest_writes_is_left_to_it(self):
        api = self.repository(self.home / "api", "https://github.com/me/api")
        self.project(api, "one")
        before = self.query("SELECT origin FROM origins")
        self.repository(api, "https://github.com/me/other")
        self.measure()
        self.assertEqual(self.query("SELECT origin FROM origins"), before)

    def test_an_error_at_the_end_writes_nothing(self):
        self.project("a", "one")
        self.measure()
        before = self.rows()
        (self.home / "a/more").write_bytes(b"x")
        with contextlib.closing(sqlite3.connect(self.ledger)) as db, db:
            db.execute("DROP TABLE disks")
        self.time += DAY
        self.run_it("space", "--measure", code=1)
        self.assertEqual((self.rows(), self.query("SELECT count(*) FROM measures")), (before, [(1,)]))


class Answers(Base):
    """What `space` says."""

    def grow(self, name, size):
        with open(self.home / name / "one", "ab") as f:
            f.write(b"x" * size)

    def test_never_measured(self):
        for _ in range(2):    # without a ledger, and with one
            for argv in ((), ("--json",)):
                self.assertEqual(self.run_it("space", *argv, code=1), "")
                self.assertIn("the space was never measured: `claude-meter space --measure` does it, in less than a minute", self.stderr)
            self.project("a", "one")

    def test_the_change_since_a_measure_that_is_old_enough(self):
        self.project("a", "one")
        first = self.space_of(0)
        self.grow("a", 100_000)
        second = self.space_of(5)
        self.grow("a", 200_000)
        third = self.space_of(5)
        self.assertEqual([third - x for x in (first, second)], [blocks(self.home / "a/one") - 8192, third - second])
        for since, base, early in ((None, first, False), ("4d", second, False), ("5d", second, False), ("6d", first, False), ("30d", first, True), ("all", first, False), ("today", second, False)):
            data = self.ask(*(("--since", since) if since else ()))
            self.assertEqual((data["rows"][0]["change_bytes"], data["starts_before_data"], data["total"]["change_bytes"]), (third - base, early, third - base), since)
        self.assertEqual((data["compared_with"]["epoch"], data["measured"]["epoch"], data["stale"]), (NOW + 5 * DAY, NOW + 10 * DAY, False))
        out = self.run_it("space", "--since", "30d")
        self.assertIn("measured 2026-03-12 10:00 (just now) · change since 2026-03-02 10:00\n", out)
        self.assertIn("There is no measure as old as what was asked: the change is since the first one, 2026-03-02 10:00.", out)
        self.assertRegex(out, rf"(?m)^~/a +{cm.size(third)} +0 B +\+{cm.size(third - first)}$")
        self.assertNotIn("as old as", self.run_it("space"))

    def space_of(self, days):
        self.measure(days)
        return self.space()["a"]

    def test_the_only_measure(self):
        self.project("a", "one")
        self.measure()
        data = self.ask()
        self.assertEqual((data["rows"][0]["change_bytes"], data["rows"][0]["new"], data["starts_before_data"], data["compared_with"]), (0, False, True, data["measured"]))
        self.assertIn("There is no older measure to compare with: the change is since this one, 2026-03-02 10:00.", self.run_it("space"))

    def test_new_and_gone(self):
        self.project("a", "one")
        self.project("b", "one", size=90_000)
        self.measure()
        size = self.space()["b"]
        shutil.rmtree(self.home / "b")
        c = self.project("c", "one")
        d = self.project("d", "one")
        self.measure(8)
        shutil.rmtree(d)
        self.measure(1)
        data = self.ask()
        rows = {row["project"].rpartition("/")[2]: (row["new"], row["gone"], row["change_bytes"], row["own_bytes"], row["measured"]["epoch"] - NOW) for row in data["rows"]}
        came = blocks(c, c / "one")
        self.assertEqual(rows, {"a": (False, False, 0, came, 9 * DAY), "b": (False, True, -size, 0, 8 * DAY), "c": (True, False, None, came, 9 * DAY), "d": (True, True, -came, 0, 9 * DAY)})
        self.assertEqual({k: data["total"][k] for k in ("projects", "own_bytes", "change_bytes", "new_bytes")}, {"projects": 2, "own_bytes": 2 * came, "change_bytes": -size, "new_bytes": came})
        out = self.run_it("space")
        self.assertRegex(out, rf"(?m)^~/b +gone +-{cm.size(size)}\n  gone since 2026-03-10 10:00$")
        self.assertRegex(out, rf"(?m)^~/c +{cm.size(came)} +0 B +new$")
        self.assertIn(f"New: without a measure then. The {cm.size(came)} of all the new ones are not in the change of the total.", out)
        self.assertEqual(set(self.space("gone", "--since", "1d")), {"a", "c", "d"})    # the other one was gone before
        self.measure(8)
        self.assertEqual(self.query("SELECT count(*) FROM space WHERE gone"), [(2,)])    # once
        self.assertEqual(set(self.space()), {"a", "c"})

    def test_a_project_that_becomes_a_link_is_not_there_any_more(self):
        """What it had is where the link leads: it would count twice."""
        a = self.project("a", "one")
        self.project("x/b", "one")
        self.measure()
        a.rename(self.home / "moved")
        a.symlink_to(self.home / "moved")
        (self.home / "x").rename(self.home / "y")
        (self.home / "x").symlink_to(self.home / "y")
        self.project("moved")
        self.measure(1)
        self.assertEqual(self.space("gone"), {"a": True, "x/b": True, "moved": False})

    def test_one_that_comes_back(self):
        self.project("a", "one")
        a = self.home / "a"
        self.measure()
        a.rename(self.home / "hidden")
        self.measure(1)
        (self.home / "hidden").rename(a)
        self.measure(1)
        self.assertEqual(self.space("change_bytes", "--since", "1d"), {"a": blocks(a, a / "one")})
        self.assertEqual(self.space("change_bytes", "--since", "2d"), {"a": 0})

    def test_the_same_day_twice(self):
        self.project("a", "one")
        self.measure()
        self.grow("a", 100_000)
        self.measure(0.5)
        self.assertEqual(self.query("SELECT day, count(*), max(at) / 1000 FROM space GROUP BY day"), [(20260302, 1, NOW + DAY / 2)])
        self.assertEqual(self.query("SELECT day, at / 1000 FROM measures"), [(20260302, NOW + DAY / 2)])
        self.assertEqual(self.query("SELECT count(DISTINCT day), count(DISTINCT mount) = count(*) FROM disks"), [(1, 1)])
        shutil.rmtree(self.home / "a")
        self.measure(0.05)
        self.assertEqual(self.query("SELECT own, files, unread, boxes, box_files, box_unread, gone FROM space"), [(0, 0, 0, 0, 0, 0, 1)])

    def test_an_old_measure_is_told(self):
        self.project("a", "one")
        self.measure()
        for days, want in ((1.9, False), (0.2, True)):
            self.time += days * DAY
            self.assertEqual((self.ask()["stale"], "`claude-meter space --measure` makes another one" in " ".join(self.run_it("space").split())), (want, want))

    def test_one_filter_and_what_is_inside(self):
        self.project("a", "one")
        self.project("a/in", "one", "two")
        self.project("a/in/er", "one")
        self.project("b", "one")
        self.measure()
        note = "The projects inside another one have their own row, and are not in its size."
        self.assertIn(note, self.run_it("space"))
        inside = sum(v for k, v in self.space().items() if k.startswith("a/"))
        for value in ("a", str(self.home / "a")):
            data = self.ask("--project", value)
            self.assertEqual((data["filters"]["project"], [row["project"] for row in data["rows"]], data["total"]["projects"]), (str(self.home / "a"), [str(self.home / "a")], 1))
        self.assertIn(f"It has 2 projects inside, with their own row and not in its size: {cm.size(inside)} together.", self.run_it("space", "--project", "a"))
        self.assertNotIn("inside", self.run_it("space", "--project", "b"))
        self.assertIn("There is no measure of ~/none", self.run_it("space", "--project", self.home / "none"))
        self.assertEqual(self.ask("--project", self.home / "none")["rows"], [])
        self.run_it("space", "--project", "none", code=2)
        self.assertIn("no project 'none'", self.stderr)

    def test_the_order(self):
        for name, size in (("a", 50_000), ("b", 90_000), ("c", 10_000), ("gone", 200_000)):
            self.project(name, "one", size=size)
        self.measure()
        self.grow("a", 5_000_000)
        self.grow("c", 9_000_000)
        os.truncate(self.home / "b/one", 5000)
        shutil.rmtree(self.home / "gone")
        self.project("new", "one", size=6_000_000)
        self.measure(8)
        self.assertEqual("".join(name[0] for name in self.space()), "cnabg")
        self.assertEqual("".join(name[0] for name in self.space("gone", "--sort", "change")), "cnabg")
        os.truncate(self.home / "c/one", 5000)
        self.measure(0.1)
        self.assertEqual("".join(name[0] for name in self.space()), "nabcg")
        self.assertEqual("".join(name[0] for name in self.space("gone", "--sort", "change")), "nacbg")
        data = self.ask("--top", "2")
        self.assertEqual((len(data["rows"]), data["more"], data["total"]["projects"]), (2, 3, 4))
        self.assertIn("… and 3 more", self.run_it("space", "--top", "2"))

    def test_the_disks(self):
        self.project("a", "one")
        fs = {"size": 1000, "free": 500}
        self.patch(mock.patch.object(cm.os, "statvfs", lambda path: mock.Mock(f_frsize=1 if "/data" in str(path) else 10 ** 9, f_blocks=fs["size"], f_bfree=fs["free"], f_bavail=fs["free"] - 50)))
        self.mounted("/", ("/home", "8:1"), (str(self.home / "a"), "8:1"), (str(self.home / "data"), "9:9"), "/other")
        self.project("data/b", "one")
        self.measure()
        fs["free"] = 400
        self.measure(1)
        G = 10 ** 9
        self.assertEqual(self.ask()["disks"], [{"mount": "/", "size_bytes": 1000 * G, "used_bytes": 600 * G, "free_bytes": 350 * G, "change_bytes": 100 * G},
                                               {"mount": str(self.home / "data"), "size_bytes": 1000, "used_bytes": 600, "free_bytes": 350, "change_bytes": 100}])
        out = self.run_it("space")
        self.assertIn("\nDisk /: 600 GB used of 1.0 TB, 350 GB free, +100 GB since then.\nDisk ~/data: 600 B used of 1 kB, 350 B free, +100 B since then.\n", out)

    def test_a_system_without_mountinfo(self):
        (self.proc / "self/mountinfo").unlink()
        a = self.project("a", "one")
        self.measure()
        self.assertEqual((self.space(), len(self.ask()["disks"]) > 0), ({"a": blocks(a, a / "one")}, True))
        self.assertTrue(all(os.path.ismount(x["mount"]) for x in self.ask()["disks"]))

    def test_control_characters_never_reach_the_terminal(self):
        self.project("a\033[31m\nb", "one")
        self.measure()
        out = self.run_it("space")
        self.assertIn("~/a[31m b", out)
        self.assertEqual(re.findall(r"[\x00-\x09\x0b-\x1f\x7f-\x9f]", out), [])
        self.assertTrue(self.run_it("space", "--json").isascii())

    def test_it_fits_the_terminal(self):
        self.project("deep/" * 20 + "日本語の長いプロジェクト", "one")
        self.project("deep", "one")
        self.measure()
        for width in (30, 50, 80, 120):
            with mock.patch.dict(os.environ, COLUMNS=str(width)):
                for argv in ((), ("--project", "deep")):
                    self.assertLessEqual(max(map(cm.dwidth, self.run_it("space", *argv).splitlines())), width)

    def test_bad_options(self):
        for argv, text in ((("--measure", "--json"), "--measure goes alone"), (("--measure", "--top", "5"), "--measure goes alone"), (("--quiet",), "--quiet is for --measure"),
                           (("--sort", "cpu"), "invalid choice"), (("--since", "soon"), "is not a time"), (("--project", ""), "it is empty")):
            self.project("a")
            self.run_it("space", *argv, code=2)
            self.assertIn(text, self.stderr)

    def test_without_a_ledger_there_is_nothing_to_measure(self):
        self.run_it("space", "--measure", code=1)
        self.assertIn("there is no ledger yet", self.stderr)
        self.assertFalse(self.ledger.exists())

    def test_a_clock_that_was_wrong_once(self):
        self.project("a", "one")
        self.measure(1000)
        self.measure(-1000)
        self.assertEqual((self.ask()["measured"]["epoch"], self.space("new"), self.ask()["compared_with"]["epoch"]), (NOW, {"a": False}, NOW))


class Status(Base):
    def test_when_it_was_measured(self):
        self.project("a", "one")
        self.assertIsNone(json.loads(self.run_it("status", "--json"))["last_measure"])
        out = self.run_it("status")
        self.assertIn("\nSpace      never measured: `claude-meter space --measure` does it now\n", out)
        unit = "cp ~/.claude/plugins/marketplaces/airvzxf/plugins/meter/systemd/claude-meter.service ~/.config/systemd/user/ && systemctl --user daemon-reload"
        self.assertIn(unit, out)
        readme = (ROOT / "README.md").read_text()
        for line in unit.split(" && "):
            self.assertIn(line, readme)
        self.measure()
        self.time += 7200
        self.assertEqual(json.loads(self.run_it("status", "--json"))["last_measure"]["epoch"], NOW)
        self.assertIn("\nSpace      measured 2026-03-02 10:00 (2h ago)", self.run_it("status"))

    def test_the_unit(self):
        unit = (PLUGIN / "systemd/claude-meter.service").read_text()
        self.assertEqual(re.findall(r"(?m)^ExecStart=(.*)$", unit), ["%h/.local/bin/claude-meter ingest --quiet", "%h/.local/bin/claude-meter space --measure --quiet"])
        for line in ("Type=oneshot", "TimeoutStartSec=30min", "Nice=19", "CPUWeight=idle", "IOSchedulingClass=idle"):
            self.assertIn(f"\n{line}\n", unit)


class Contract(Base):
    def test_the_fields_of_the_json_are_those_of_the_readme(self):
        whole = {"schema", "version", "measured", "measure_seconds", "stale", "since", "compared_with", "starts_before_data", "filters", "sort", "rows", "more", "total", "disks", "not_reached",
                 "left_out"}
        row = {"project", "own_bytes", "files", "boxes_bytes", "box_files", "total_bytes", "change_bytes", "new", "gone", "unreadable_folders", "unreadable_box_folders", "measured",
               "projects_inside", "inside_own_bytes", "inside_boxes_bytes"}
        self.project("a", "one")
        self.project("b", "one")
        self.measure()
        shutil.rmtree(self.home / "b")
        self.measure(1)
        data = self.ask()
        self.assertEqual((set(data), [set(x) for x in data["rows"]]), (whole, [row, row]))
        self.assertEqual((set(data["total"]), set(data["disks"][0]), set(data["left_out"]), set(data["filters"])),
                         ({"projects", "own_bytes", "boxes_bytes", "change_bytes", "new_bytes", "own_at_least", "boxes_at_least"}, {"mount", "size_bytes", "used_bytes", "free_bytes", "change_bytes"},
                          {"missing", "no_folder", "unreachable", "home", "temporary", "in_boxes"}, {"project"}))
        text = (ROOT / "README.md").read_text().partition("**`claude-meter space --json`**")[2].partition("\n**`claude-meter status --json`**")[0]
        parts = re.split(r"(?m)^\*\*(?=A row)", text)
        self.assertEqual([set(re.findall(r"(?m)^\| `(\w+)` \|", part)) for part in parts], [whole, row])
        for name in (*data["total"], *data["disks"][0], *data["left_out"]):
            self.assertIn(f"`{name}`", text)


if __name__ == "__main__":
    unittest.main()
