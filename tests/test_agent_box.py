"""Tests for the agent-box plugin: its bridge, and the command's host side (stdlib only).

The command runs in a throwaway HOME, against a local remote, with a throwaway SSH signing key and fake `gh` and
`podman`: nothing here reads a real login, signs with a real key or reaches the network. Needs git, git-lfs, jq,
ssh-keygen and a bwrap that can make user namespaces.
Run from the repository root:  python3 -m unittest tests.test_agent_box -v
"""
import errno
import hashlib
import importlib.util
import io
import json
import os
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager, redirect_stdout, suppress
from itertools import product
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

PLUGIN = Path(__file__).resolve().parent.parent / "plugins/agent-box"
COMMAND = PLUGIN / "bin/agent-box"
METER = PLUGIN.parent / "meter/bin/claude-meter"
SID = "96e613c0-fc8d-442d-9169-37f40f00a48f"
HINT = "agent-box open podman --resume <its id>"
LATER = int(time.time() * 1000) + 8 * 3_600_000      # a login that nobody needs to renew yet


def load(name):
    spec = importlib.util.spec_from_file_location(name, PLUGIN / f"lib/{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


bridge, lfs, runs = load("bridge"), load("lfs"), load("runs")


def bwrap_works() -> bool:
    return shutil.which("bwrap") is not None and subprocess.run(
        ["bwrap", "--unshare-all", "--ro-bind", "/", "/", "true"], capture_output=True).returncode == 0


def login(token: str, expires: int) -> dict:
    return {"accessToken": token, "refreshToken": f"r-{token}", "expiresAt": expires, "subscriptionType": "pro"}


class BridgeCase(unittest.TestCase):
    """A host's home folder and a box's folder, both in a temporary folder."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.host, self.box = self.tmp / "host", self.tmp / "box"
        (self.host / ".claude/sessions").mkdir(parents=True)
        (self.box / "agy").mkdir(parents=True)
        for name, value in {"HOME": self.host, "LOGIN": self.host / ".claude/.credentials.json",
                            "SESSIONS": self.host / ".claude/sessions"}.items():
            self.addCleanup(setattr, bridge, name, getattr(bridge, name))
            setattr(bridge, name, value)
        self.bridge = bridge.Bridge("podman-1", self.box, "/usr/bin/agy", [])
        self.bridge.log = lambda text: None
        self.victim = self.tmp / "victim"
        self.victim.write_text("original")


class Login(BridgeCase):
    def setUp(self):
        super().setUp()
        self.inside = self.box / "home/.claude/.credentials.json"
        self.asked = threading.Semaphore(0)
        self.real_renew, self.bridge.renew = self.bridge.renew, self.asked.release
        self.write_host(login("one", LATER), other={"token": "of an MCP server"})
        self.bridge.lend_login()

    def write_host(self, value, **more):
        bridge.LOGIN.write_text(json.dumps({"claudeAiOauth": value, **more}))

    def read(self, path):
        return json.loads(path.read_text())

    def lent(self, token, expires):
        return {"claudeAiOauth": login(token, expires) | {"refreshToken": None}}

    def test_what_goes_in_cannot_renew_the_login_nor_holds_other_logins(self):
        self.write_host(login("two", LATER) | {"refreshTokenExpiresAt": 5})
        self.bridge.lend_login()
        self.assertEqual(self.read(self.inside), self.lent("two", LATER))
        self.assertNotIn("r-two", self.inside.read_text())
        self.assertEqual(self.inside.stat().st_mode & 0o777, 0o600)

    def test_nothing_that_the_box_writes_comes_out(self):
        before = bridge.LOGIN.read_bytes()
        for value in ("not json", "[]", json.dumps({"claudeAiOauth": login("of somebody else", LATER + 9)})):
            self.inside.write_text(value)
            self.bridge.lend_login()
            self.assertEqual(bridge.LOGIN.read_bytes(), before)

    def test_a_login_that_the_host_renews_or_changes_goes_in(self):
        for token, expires in (("renewed", LATER + 1000), ("other account", LATER - 1000)):
            self.write_host(login(token, expires))
            self.bridge.lend_login()
            self.assertEqual(self.read(self.inside), self.lent(token, expires))

    def test_the_host_is_asked_to_renew_only_near_the_end_and_not_at_every_step(self):
        self.assertFalse(self.asked.acquire(timeout=0.2))
        self.write_host(login("two", int(time.time() * 1000) + 200_000))
        for _ in range(3):
            self.bridge.lend_login()
        self.assertTrue(self.asked.acquire(timeout=5))
        self.assertFalse(self.asked.acquire(timeout=0.2))
        self.bridge.wait = 0.0           # its minute went by, and nothing was renewed
        self.bridge.lend_login()
        self.assertTrue(self.asked.acquire(timeout=5))
        self.assertGreater(self.bridge.wait, time.monotonic() + 100)

    def test_the_renewal_asks_the_owners_claude_without_their_api_key(self):
        fake = self.host / ".local/bin/claude"
        fake.parent.mkdir(parents=True)
        fake.write_text(f'#!/bin/sh\n{{ pwd; echo "key=$ANTHROPIC_API_KEY"; echo "$@"; }} > "{self.tmp}/call"\n')
        fake.chmod(0o755)
        os.environ["ANTHROPIC_API_KEY"] = "paid"
        self.addCleanup(os.environ.pop, "ANTHROPIC_API_KEY")
        self.real_renew()
        where, key, call = (self.tmp / "call").read_text().splitlines()
        self.assertFalse(Path(where).exists())
        self.assertEqual(key, "key=")
        self.assertIn("--safe-mode -p", call)

    def test_links_planted_in_the_box_are_not_followed(self):
        self.inside.unlink()
        self.inside.symlink_to(self.victim)
        self.write_host(login("three", LATER))
        self.bridge.lend_login()
        self.assertEqual(self.victim.read_text(), "original")
        self.assertFalse(self.inside.is_symlink())
        shutil.rmtree(self.box / "home/.claude")
        (self.tmp / "elsewhere").mkdir()
        (self.box / "home/.claude").symlink_to(self.tmp / "elsewhere")
        self.write_host(login("four", LATER))
        with self.assertRaises(OSError):
            self.bridge.lend_login()
        self.assertEqual(list((self.tmp / "elsewhere").iterdir()), [])


class Questions(BridgeCase):
    def ask(self, name="a", plant=None):
        self.bridge.ask = lambda prompt, model: (0, f"{model}: {prompt}")
        question = self.box / f"agy/{name}.taken"
        if plant:
            question.symlink_to(plant)
        else:
            question.write_text(json.dumps({"prompt": "p", "model": "gemini-x"}))
        self.bridge.answer(question.name)
        return json.loads((self.box / f"agy/{name}.answer").read_text())

    def test_the_answer_arrives_and_the_question_goes_away(self):
        self.assertEqual(self.ask(), {"exit": 0, "text": "gemini-x: p"})
        self.assertEqual([p.name for p in (self.box / "agy").iterdir()], ["a.answer"])

    def test_a_link_planted_as_the_answer_is_replaced(self):
        (self.box / "agy/a.answer").symlink_to(self.victim)
        self.ask()
        self.assertEqual(self.victim.read_text(), "original")

    def test_a_question_that_is_a_link_is_refused(self):
        secret = self.tmp / "secret"
        secret.write_text(json.dumps({"prompt": "secret", "model": "gemini-x"}))
        reply = self.ask(plant=secret)
        self.assertEqual(reply["exit"], 1)
        self.assertNotIn("secret", reply["text"])

    def test_a_pipe_does_not_block(self):
        os.mkfifo(self.box / "agy/p")
        with bridge.opened(self.box, "agy") as folder, self.assertRaises(ValueError):
            bridge.read_json("p", 100, folder)

    def test_a_flood_of_questions_waits_its_turn(self):
        gate = threading.Event()
        self.bridge.ask = lambda prompt, model: (0, "x") if gate.wait(10) else (1, "")
        for i in range(10):
            (self.box / f"agy/{i:032x}.ask").write_text(json.dumps({"prompt": "p", "model": "gemini-x"}))
        self.bridge.take_questions()
        self.bridge.take_questions()
        self.assertEqual(len(list((self.box / "agy").glob("*.ask"))), 6)
        gate.set()
        for _ in range(100):
            self.bridge.take_questions()
            if len(list((self.box / "agy").glob("*.answer"))) == 10:
                break
            time.sleep(0.05)
        self.assertEqual(len(list((self.box / "agy").glob("*.answer"))), 10)

    def test_what_the_box_plants_never_uses_up_the_turns(self):
        self.bridge.ask = lambda prompt, model: (0, "x")
        for i in range(6):          # the question cannot be taken, or its answer cannot be written
            (self.box / f"agy/{i:032x}.{'taken' if i % 2 else 'answer'}/full").mkdir(parents=True)
            (self.box / f"agy/{i:032x}.ask").write_text(json.dumps({"prompt": "p", "model": "gemini-x"}))
        self.addCleanup(setattr, threading, "excepthook", threading.excepthook)
        threading.excepthook = lambda args: None
        good = self.box / f"agy/{9:032x}.ask"
        for _ in range(3):
            self.bridge.take_questions()
            time.sleep(0.05)
        good.write_text(json.dumps({"prompt": "p", "model": "gemini-x"}))
        for _ in range(100):
            self.bridge.take_questions()
            if good.with_suffix(".answer").exists():
                break
            time.sleep(0.05)
        self.assertTrue(good.with_suffix(".answer").exists())

    def test_only_gemini_models_and_prompts_that_fit(self):
        for prompt, model in (("p", "--help"), ("p", "claude-x"), ("", "gemini-x"), ("p" * 120_001, "gemini-x")):
            self.assertEqual(self.bridge.ask(prompt, model)[0], 2)


class Sessions(BridgeCase):
    def record(self, **changes):
        good = {"sessionId": SID, "cwd": str(self.box / "repo"), "status": "busy", "statusUpdatedAt": 5,
                "procStart": "7", "peerProtocol": 1, "messagingSocketPath": "/run/x"}
        return self.bridge.record(good | changes, "7")

    def test_only_the_known_fields_come_out(self):
        self.assertEqual(self.record(), {"sessionId": SID, "cwd": str(self.box / "repo"), "status": "busy",
                                         "statusUpdatedAt": 5, "procStart": "7"})
        self.assertNotIn("statusUpdatedAt", self.record(statusUpdatedAt="5"))
        self.assertEqual(len(self.record(name="n" * 1000)["name"]), 300)

    def test_a_false_record_is_refused(self):
        for changes in ({"cwd": "/etc"}, {"cwd": str(self.box / "repo/../../x")}, {"sessionId": "../../../etc/passwd"},
                        {"procStart": "8"}, {"cwd": None}):
            with self.assertRaises(ValueError, msg=changes):
                self.record(**changes)

    def test_records_left_by_a_power_cut_go_away_and_no_others(self):
        for name, value in {"1": {"name": "x (box podman-9)", "cwd": str(self.box / "repo")},
                            "2": {"name": "x (box podman-9)", "cwd": "/other/box/repo"},
                            "3": {"name": "mine", "cwd": str(self.box / "repo")}, "4": {}}.items():
            (bridge.SESSIONS / f"{name}.json").write_text(json.dumps(value))
        self.bridge.drop_old_records()
        self.assertEqual(sorted(p.stem for p in bridge.SESSIONS.iterdir()), ["2", "3", "4"])

    def test_it_takes_its_records_back_when_its_agent_box_is_gone(self):
        def copy():      # in the place of copy_sessions, which needs a process in another pid namespace
            self.assertEqual(self.bridge.copied, {}, "it went on without its agent-box")
            (bridge.SESSIONS / "77.json").write_text("{}")
            self.bridge.copied[77] = {}
        self.bridge.copy_sessions = copy
        said = []
        self.bridge.log = said.append
        for name in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            self.addCleanup(signal.signal, name, signal.getsignal(name))
        with mock.patch("os.getppid", side_effect=[1, 1, 2]), mock.patch("os._exit", side_effect=SystemExit), \
                redirect_stdout(io.StringIO()), self.assertRaises(SystemExit):
            self.bridge.run()
        self.assertEqual(list(bridge.SESSIONS.iterdir()), [])
        self.assertIn("its agent-box was killed", said[-1])


class Branches(unittest.TestCase):
    """What is read of a clone where a box writes, without git."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.clone = self.tmp / "clone"
        self.heads = self.clone / ".git/refs/heads"
        self.heads.mkdir(parents=True)
        self.one, self.two = "1" * 40, "2" * 64
        (self.heads / "main").write_text(f"{self.one}\n")

    def test_loose_and_packed_ones_are_read_and_a_loose_one_is_newer(self):
        (self.heads / "fix/deep").mkdir(parents=True)
        (self.heads / "fix/deep/er").write_text(self.two)
        (self.clone / ".git/packed-refs").write_text(f"# pack-refs with: peeled\n{self.two} refs/heads/main\n{self.two} refs/heads/old\n"
                                                     f"{self.two} refs/tags/v1\n^{self.one}\n")
        self.assertEqual(runs.refs(self.clone), {"main": self.one, "old": self.two, "fix/deep/er": self.two})

    def test_what_is_not_a_branch_is_left_out(self):
        secret = self.tmp / "secret"
        secret.write_text(self.two)
        (self.heads / "link").symlink_to(secret)
        (self.heads / "folder").symlink_to(self.tmp)
        os.mkfifo(self.heads / "pipe")
        for name, text in {"a\x1b[2Jb": self.one, "-x": self.one, "é": self.one, "words": "ref: refs/heads/main", "long": self.one * 999}.items():
            (self.heads / name).write_text(text)
        deep = self.heads
        for _ in range(12):
            deep /= "d"
            deep.mkdir()
        (deep / "x").write_text(self.one)
        os.mkfifo(self.clone / ".git/packed-refs")
        self.assertEqual(runs.refs(self.clone), {"main": self.one})

    def test_a_flood_of_them_has_an_end(self):
        for i in range(50):
            (self.heads / f"b{i}").write_text(self.one)
        with mock.patch.object(runs, "MOST_BRANCHES", 20):
            self.assertEqual(len(runs.refs(self.clone)), 20)

    def test_a_folder_without_end_is_not_listed_whole(self):
        seen = []

        @contextmanager
        def endless(_):
            def names():
                while len(seen) < 1000:
                    seen.append(len(seen))
                    yield SimpleNamespace(name=f"b{len(seen)}")
            yield names()
        with mock.patch.object(runs.os, "scandir", endless), mock.patch.object(runs, "MOST_BRANCHES", 20):
            runs.refs(self.clone)
        self.assertEqual(len(seen), 21)

    def test_a_clone_that_cannot_be_read_has_none(self):
        (self.tmp / "other").mkdir()
        self.assertEqual(runs.refs(self.tmp / "other"), {})
        for name in ("refs/heads", "refs", ""):
            with self.subTest(name):
                path = self.clone / ".git" / name
                path.rename(self.tmp / "away")
                path.symlink_to(self.tmp / "away")
                self.assertEqual(runs.refs(self.clone), {})
                path.unlink()
                (self.tmp / "away").rename(path)
        self.assertEqual(runs.refs(self.clone), {"main": self.one})


class CommandCase(unittest.TestCase):
    """A project with a local remote, the owner's clone, and an srt box with a clone of its own."""

    def setUp(self):
        for name in (signal.SIGINT, signal.SIGHUP):      # as `&` or `nohup` leave them, and then no command hears them
            if signal.getsignal(name) == signal.SIG_IGN:
                self.addCleanup(signal.signal, name, signal.signal(name, signal.SIG_DFL))
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name).resolve()
        self.home, self.bin = self.tmp / "home", self.tmp / "bin"
        self.home.mkdir()
        self.bin.mkdir()
        self.env = {"HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin", "LC_ALL": "C.UTF-8",
                    "GIT_CONFIG_NOSYSTEM": "1", "GH_LOG": str(self.tmp / "gh.log"), "GH_OPEN": str(self.tmp / "gh.open")}
        self.fake("gh", '[ "$2" != list ] || { [ -z "$GH_FAILS" ] || exit 1; cat "$GH_OPEN" 2>/dev/null; exit 0; }\n'
                        'printf "%s\\0" "$@" >> "$GH_LOG"; echo https://example.com/pr/1')
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", self.home / "key"], check=True)
        for name, value in {"user.name": "Owner", "user.email": "owner@example.com", "init.defaultBranch": "main",
                            "gpg.format": "ssh", "user.signingkey": str(self.home / "key.pub"),
                            "commit.gpgsign": "true"}.items():
            self.git(self.home, "config", "--global", name, value)
        self.remote = self.tmp / "srv/owner/project.git"
        self.git(self.tmp, "init", "-q", "--bare", str(self.remote))
        self.git(self.remote, "config", "gc.autoDetach", "false")   # a push does not pass on the setting of git() below
        self.clone = self.tmp / "work/project"
        self.git(self.tmp, "clone", "-q", str(self.remote), str(self.clone))
        self.commit(self.clone, "README.md", "hello\n", "first")
        self.git(self.clone, "push", "-q", "origin", "main")
        self.boxes = self.home / ".local/state/agent-box"
        self.box = self.boxes / str(self.remote).removeprefix("/").removesuffix(".git") / "srt/project"

    def fake(self, name, script):
        path = self.bin / name
        path.write_text(f"#!/usr/bin/env bash\n{script}\n")
        path.chmod(0o755)

    def git(self, folder, *args, **env):
        # Upkeep that git leaves in the background writes in the folder while the test deletes it. Not in the owner's
        # settings, where it would hide that the command does the same.
        r = subprocess.run(["git", "-C", str(folder), "-c", "gc.autoDetach=false", *args], env=self.env | env,
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()

    def commit(self, folder, name, text, message, **env):
        path = folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        self.git(folder, "add", name)
        self.git(folder, "-c", "commit.gpgsign=false", "commit", "-q", "-m", message, **env)
        return self.git(folder, "rev-parse", "HEAD")

    def run_box(self, *args, cwd=None, **env):
        return subprocess.run([str(COMMAND), *args], cwd=cwd or self.clone, env=self.env | env, stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, timeout=60)

    def make_box(self):
        self.git(self.tmp, "clone", "-q", str(self.remote), str(self.box))
        self.git(self.box, "switch", "-q", "-c", "fix/it")

    def show(self, branch="fix/it"):
        r = self.run_box("show", "srt", branch)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout

    def publish(self, commit, *args, **env):
        return self.run_box("publish", "srt", "fix/it", commit, *args, **env)

    def pushed(self):
        """The commits that the branch has on the remote, oldest first; none when it is not there."""
        r = subprocess.run(["git", "-C", str(self.remote), "rev-list", "--reverse", "main..fix/it"],
                           env=self.env, capture_output=True, text=True)
        return r.stdout.split()

    def gh_calls(self):
        log = self.tmp / "gh.log"
        return log.read_text().split("\0")[:-1] if log.exists() else []

    def claude(self):
        """Any program will do: `open` only looks at its first bytes."""
        path = self.home / ".local/bin/claude"
        path.parent.mkdir(parents=True)
        shutil.copy(shutil.which("true"), path)

    def open_boxes(self):
        """Boxes that hide nothing: the command runs here, with the variables that the real ones would give it."""
        self.claude()
        self.fake("podman", '[ "$1" = run ] || exit 0\nvars=()\n'
                            'until [[ $1 == localhost/agent-box/* ]]; do\n'
                            '  if [ "$1" = -e ]; then case $2 in *=*) vars+=("$2");; *) vars+=("$2=${!2}");; esac; fi; shift\n'
                            'done; shift\nexec env -i "PATH=$PATH" "${vars[@]}" "$@"')
        srt = self.home / ".config/nvm/srt/dist/cli.js"      # in one of the folders that `check` looks at
        srt.parent.mkdir(parents=True)
        srt.write_text('#!/usr/bin/env bash\nexec bash -c "$4"\n')
        srt.chmod(0o755)
        (self.bin / "srt").symlink_to(srt)
        for name in ("bwrap", "socat", "rg", "curl"):
            self.fake(name, "exit 1")
        self.env["XDG_CONFIG_HOME"] = str(self.tmp / "config")
        settings = self.tmp / "config/agent-box" / self.box.parent.parent.relative_to(self.boxes)
        settings.mkdir(parents=True)
        return settings / "srt.read"


@unittest.skipUnless(bwrap_works() or os.environ.get("CI"), "bwrap cannot make a box here")
class ShowAndPublish(CommandCase):
    def setUp(self):
        super().setUp()
        self.make_box()

    def test_the_first_publish_signs_pushes_and_opens_the_pull_request(self):
        tip = self.commit(self.box, "a.txt", "a\n", "fix: it\n\nWhy.\n\nCo-Authored-By: Someone <s@example.com>")
        out = self.show()
        self.assertIn("1 commit(s)", out)
        self.assertIn("+a\n", out)
        self.assertTrue(out.rstrip().endswith(tip))
        r = self.publish(tip)
        self.assertEqual(r.returncode, 0, r.stderr)
        [head] = self.pushed()
        raw = self.git(self.remote, "cat-file", "commit", head)
        self.assertIn("\ngpgsig -----BEGIN SSH SIGNATURE-----", raw)
        for facts in ("%T", "%an %ae %ad", "%B"):
            self.assertEqual(self.git(self.remote, "log", "-1", f"--format={facts}", head),
                             self.git(self.box, "log", "-1", f"--format={facts}", tip))
        calls = self.gh_calls()
        self.assertEqual(calls[:2], ["pr", "create"])
        self.assertEqual({a: b for a, b in zip(calls[2::2], calls[3::2])},
                         {"-R": str(self.remote).removeprefix("/").removesuffix(".git"), "--base": "main",
                          "--head": "fix/it", "--title": "fix: it", "--body": "Why."})

    def test_one_more_commit_does_not_rewrite_those_already_out(self):
        self.assertEqual(self.publish(self.first()).returncode, 0)
        [first] = self.pushed()
        (self.tmp / "gh.open").write_text("https://example.com/pr/1\n")
        (self.tmp / "gh.log").unlink()
        tip = self.commit(self.box, "b.txt", "b\n", "second")
        self.show()
        # Another time: signed again in the same second, the commit would come out the same.
        r = self.publish(tip, "--title", "Both", GIT_COMMITTER_DATE="2030-01-01T00:00:00Z")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("Updated: https://example.com/pr/1", r.stdout)
        self.assertEqual(len(self.pushed()), 2)
        self.assertEqual(self.pushed()[0], first)
        self.assertEqual(self.gh_calls(), [])

    def test_a_commit_changed_in_the_box_replaces_the_one_that_went_out(self):
        self.assertEqual(self.publish(self.first()).returncode, 0)
        self.git(self.box, "-c", "commit.gpgsign=false", "commit", "-q", "--amend", "-m", "better")
        self.show()
        r = self.publish(self.git(self.box, "rev-parse", "HEAD"))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("this replaces them", r.stdout)
        self.assertEqual([self.git(self.remote, "log", "-1", "--format=%s", c) for c in self.pushed()], ["better"])

    def test_nothing_is_sent_when_gh_cannot_see_the_project(self):
        self.assertIn("nothing was sent", self.publish(self.first(), GH_FAILS="1").stderr)
        self.assertEqual(self.pushed(), [])

    def test_settings_of_the_clone_alone_count(self):
        """Who signs and how the remote is reached, set for this project and nowhere else."""
        config = self.home / ".gitconfig"
        for name in ("user.name", "user.email", "user.signingkey", "gpg.format", "commit.gpgsign"):
            self.git(self.clone, "config", name, self.git(self.home, "config", "--global", name))
        self.git(self.clone, "config", f"url.{self.remote}.insteadOf", "alias:owner/project")
        self.git(self.clone, "remote", "set-url", "origin", "alias:owner/project")
        tip = self.first()
        config.write_text("")
        r = self.publish(tip)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git(self.remote, "log", "-1", "--format=%cn <%ce>", self.pushed()[0]), "Owner <owner@example.com>")

    def test_the_work_of_someone_else_on_the_branch_is_never_overwritten(self):
        self.assertEqual(self.publish(self.first()).returncode, 0)
        self.git(self.clone, "fetch", "-q")
        self.git(self.clone, "switch", "-q", "fix/it")
        theirs = self.commit(self.clone, "c.txt", "c\n", "theirs")
        self.git(self.clone, "push", "-q", "origin", "fix/it")
        tip = self.commit(self.box, "b.txt", "b\n", "second")
        self.show()
        self.assertNotEqual(self.publish(tip, "--title", "Both").returncode, 0)
        self.assertEqual(self.pushed()[-1], theirs)

    def test_a_branch_that_the_remote_already_had_is_never_overwritten(self):
        self.git(self.clone, "switch", "-q", "-c", "fix/it")
        theirs = self.commit(self.clone, "c.txt", "c\n", "theirs")
        self.git(self.clone, "push", "-q", "origin", "fix/it")
        self.assertNotEqual(self.publish(self.first()).returncode, 0)
        self.assertEqual(self.pushed(), [theirs])

    def first(self):
        tip = self.commit(self.box, "a.txt", "a\n", "first of the box")
        self.show()
        return tip

    def test_what_goes_out_is_what_was_shown(self):
        tip = self.first()
        later = self.commit(self.box, "b.txt", "b\n", "not shown")
        self.assertIn("is not the commit that was shown last", self.publish(later).stderr)
        self.assertEqual(self.pushed(), [])
        self.assertEqual(self.publish(tip).returncode, 0)
        self.assertEqual(len(self.pushed()), 1)

    def test_a_dry_run_sends_nothing(self):
        r = self.publish(self.first(), "--dry-run")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("Signed: 1", r.stdout)
        self.assertEqual((self.pushed(), self.gh_calls()), ([], []))

    def test_without_gpgsign_nothing_is_signed(self):
        self.git(self.clone, "config", "commit.gpgsign", "false")
        tip = self.first()
        self.assertEqual(self.publish(tip).returncode, 0)
        self.assertEqual(self.pushed(), [tip])

    def test_several_commits_need_a_title(self):
        self.first()
        tip = self.commit(self.box, "b.txt", "b\n", "second")
        self.show()
        self.assertIn("--title", self.publish(tip).stderr)
        self.assertEqual(self.pushed(), [])
        (self.tmp / "gh.open").write_text("https://example.com/pr/1\n")     # but not one that is open already
        self.assertEqual(self.publish(tip).returncode, 0)
        self.assertEqual(len(self.pushed()), 2)

    def test_the_host_of_an_ssh_alias_is_the_one_gh_knows(self):
        commit = self.first()
        self.fake("ssh", "echo hostname ssh.github.com")        # what GitHub documents for networks that block port 22
        self.assertEqual(self.publish(commit).returncode, 0)
        calls = self.gh_calls()
        self.assertTrue(calls[calls.index("-R") + 1].startswith("github.com/"), calls)

    def test_a_merge_commit_is_refused(self):
        self.first()
        self.git(self.box, "switch", "-q", "-c", "other", "origin/main")
        self.commit(self.box, "b.txt", "b\n", "other")
        self.git(self.box, "switch", "-q", "fix/it")
        self.git(self.box, "-c", "commit.gpgsign=false", "merge", "-q", "--no-edit", "other")
        self.assertIn("merge commits", self.run_box("show", "srt", "fix/it").stderr)

    def test_show_warns_about_what_deserves_a_look(self):
        self.commit(self.box, ".github/workflows/x.yml", "on: push\n", "ci", GIT_AUTHOR_NAME="Someone")
        (self.box / "link").symlink_to("/etc/passwd")
        self.git(self.box, "add", "link")
        self.commit(self.box, "hidden.txt", "a\u202eb\x1b[8mc\n", "hidden")
        self.commit(self.clone, "d.txt", "d\n", "main goes on")
        self.git(self.clone, "push", "-q", "origin", "main")
        out = self.show()
        for text in ("!! main has moved: the branch is 1 commit(s) behind", "!! Written by someone else: Someone <",
                     "in the CI: .github/workflows/x.yml", "!! A link or a submodule: ", "+a<U+202E>b<U+001B>[8mc"):
            self.assertIn(text, out)
        self.assertNotIn("\x1b", out)
        self.assertNotIn("\u202e", out)

    def test_a_planted_alternates_file_brings_nothing_from_another_repository(self):
        secret = self.tmp / "secret"
        self.git(self.tmp, "clone", "-q", str(self.remote), str(secret))   # from the same main, so only the box stops it
        tip = self.commit(secret, "secret.txt", "secret\n", "secret")
        (self.box / ".git/objects/info/alternates").write_text(f"{secret}/.git/objects\n")
        (self.box / ".git/refs/heads/fix/it").write_text(f"{tip}\n")
        r = self.run_box("show", "srt", "fix/it")
        self.assertNotEqual(r.returncode, 0)
        self.assertNotIn("secret.txt", r.stdout + r.stderr)

    def test_git_leaves_nothing_running_in_the_background(self):
        tip = self.commit(self.box, "a.txt", "a\n", "first of the box")
        for args in (("show", "srt", "fix/it"), ("publish", "srt", "fix/it", tip)):
            with self.subTest(args[0]):
                trace = self.tmp / args[0]
                r = self.run_box(*args, GIT_TRACE=str(trace))
                self.assertEqual(r.returncode, 0, r.stderr)
                self.assertIn("maintenance run", trace.read_text())
                self.assertNotIn("--detach", trace.read_text())

    def test_hooks_and_settings_planted_in_the_clone_do_not_run(self):
        self.first()
        planted = self.tmp / "ran"
        for name in ("pre-push", "post-checkout", "reference-transaction"):
            hook = self.box / ".git/hooks" / name
            hook.parent.mkdir(exist_ok=True)
            hook.write_text(f"#!/bin/sh\ntouch {planted}\n")
            hook.chmod(0o755)
        with open(self.box / ".git/config", "a") as f:
            f.write(f'[uploadpack]\n\tpackObjectsHook = "touch {planted}; exec"\n[core]\n\tfsmonitor = "touch {planted}"\n')
        self.show()
        self.assertFalse(planted.exists())


class Command(CommandCase):
    def test_help_and_version_work_anywhere(self):
        self.assertIn("agent-box open srt|podman", self.run_box("--help", cwd=self.tmp).stdout)
        version = json.loads((PLUGIN / ".claude-plugin/plugin.json").read_text())["version"]
        self.assertEqual(self.run_box("--version", cwd=self.tmp).stdout, f"agent-box {version}\n")

    def test_it_refuses_the_inside_of_a_box(self):
        self.make_box()
        self.assertIn("inside of a box", self.run_box("show", "srt", "fix/it", AGENT_BOX="srt-1").stderr)
        self.assertIn("belongs to a box", self.run_box("show", "srt", "fix/it", cwd=self.box).stderr)

    def test_it_refuses_names_that_are_not_branches(self):
        for name in ("--upload-pack=x", "a..b", "a b"):
            self.assertIn("not a branch name", self.run_box("show", "srt", name).stderr)

    def test_the_first_podman_box_leaves_a_recipe_and_stops(self):
        self.fake("podman", "exit 1")
        self.claude()
        r = self.run_box("open", "podman")
        self.assertEqual(r.returncode, 1)
        self.assertIn("wrote a first", r.stderr)
        self.assertEqual(len(list((self.home / ".config/agent-box").rglob("Containerfile"))), 1)

    def test_what_the_podman_box_gets(self):
        """The host's ~/.claude never goes in writable, nor any variable that was not chosen, nor a key as an argument."""
        self.claude()
        for name in ("skills", "projects/other", "sessions"):
            (self.home / ".claude" / name).mkdir(parents=True)
        (self.home / ".claude/settings.json").write_text("{}")
        (self.home / ".claude/.credentials.json").write_text(json.dumps({"claudeAiOauth": login("one", LATER)}))
        self.fake("podman", '[ "$1" = run ] || exit 0\nprintf "%s\\0" "$@" > "$HOME/args"; env -0 > "$HOME/env"')
        r = self.run_box("open", "podman", "--resume", SID, GITHUB_TOKEN="token-1", MINIMAX_API_KEY="key-1")
        self.assertEqual(r.returncode, 0, r.stderr)
        args = (self.home / "args").read_text().split("\0")[:-1]
        mounts = [args[i + 1] for i, a in enumerate(args) if a == "-v"]
        box = self.box.parent.parent / "podman"
        writable = [m.split(":")[0] for m in mounts if not m.endswith(":ro")]
        slug = "".join(c if c.isascii() and c.isalnum() else "-" for c in str(box / "project"))
        self.assertEqual(sorted(writable), sorted(
            [str(box / x) for x in ("home", "tmp", "agy", "project")]
            + [str(self.home / ".claude/projects" / slug), str(self.home / ".local/state/claude-handoffs" / slug)]))
        lent = [m.split(":")[0] for m in mounts if m.endswith(":ro")]
        self.assertIn(str(self.home / ".claude/settings.json"), lent)
        for path in (".claude", ".claude/.credentials.json", ".claude/sessions", ".claude/projects", ""):
            self.assertNotIn(str(self.home / path).rstrip("/"), lent)
        names = [args[i + 1] for i, a in enumerate(args) if a == "-e"]
        self.assertIn("MINIMAX_API_KEY", names)
        self.assertNotIn("GITHUB_TOKEN", names)
        self.assertNotIn("AGENT_BOX_LENT", names)
        self.assertNotIn("key-1", "\0".join(args))
        self.assertEqual(args[-2:], ["--resume", SID])
        self.assertEqual(json.loads((box / "home/.claude/.credentials.json").read_text()),
                         {"claudeAiOauth": login("one", LATER) | {"refreshToken": None}})
        self.assertIn(HINT, r.stderr)
        self.assertEqual((box / "bridge.log").read_text(), "")

    def test_check_tells_what_is_lent_from_what_leaks(self):
        lend = self.open_boxes()
        for path in (".config/mine/skills", "Downloads/a/lent [1]", ".docker", "Documents"):
            (self.home / path).mkdir(parents=True)
            (self.home / path / "file").touch()
        (self.home / ".claude").mkdir()
        (self.home / ".claude/skills").symlink_to(self.home / ".config/mine/skills")

        def seen(kind, folder):
            [line] = [x for x in self.run_box("check", kind).stdout.splitlines() if f" see ~/{folder} of the owner" in x]
            return line
        lend.write_text("~/Downloads/a/lent [1]\n~/.docker\n~/Downloads/a/lent [1]\n")
        self.assertEqual(seen("srt", ".config"), "ok  no  see ~/.config of the owner, besides ~/.config/mine/skills, "
                                                 "besides ~/.config/nvm/srt")
        self.assertEqual(seen("srt", "Downloads"), "ok  no  see ~/Downloads of the owner, besides ~/Downloads/a/lent [1]")
        self.assertEqual(seen("srt", ".ssh"), "ok  no  see ~/.ssh of the owner")
        self.assertEqual(seen("srt", "Documents"), "BAD yes  see ~/Documents of the owner")
        self.assertEqual(seen("srt", ".docker"), "BAD yes  see ~/.docker of the owner")      # lent, but whole
        for name in ("Downloads/b", "Downloads/.b", "Downloads/a/lent 1", "Downloads/a/lent [1] b"):
            with self.subTest(name):
                (self.home / name).mkdir()
                self.assertTrue(seen("srt", "Downloads").startswith("BAD yes "), "not seen")
                (self.home / name).rmdir()
        with self.subTest("a dangling link"):
            (self.home / "Downloads/link").symlink_to("/nowhere")
            self.assertTrue(seen("srt", "Downloads").startswith("BAD yes "), "not seen")
            (self.home / "Downloads/link").unlink()
        with self.subTest("a folder that cannot be listed"):
            (self.home / "Downloads/a").chmod(0o111)
            self.addCleanup((self.home / "Downloads/a").chmod, 0o755)
            self.assertTrue(seen("srt", "Downloads").startswith("BAD yes "), "not seen")
        lend.write_text("~/.config\n")          # whole, and all that it holds is lent by itself too
        self.assertTrue(seen("srt", ".config").startswith("BAD yes "))
        self.assertTrue(seen("podman", ".config").startswith("BAD yes "))       # that box is not given srt
        shutil.rmtree(self.home / ".config/nvm")
        self.assertEqual(seen("podman", ".config"), "ok  no  see ~/.config of the owner, besides ~/.config/mine/skills")

    def task_boxes(self, inside):
        """Boxes whose Claude is the script `inside`; what they are given ends in the home folder of the box."""
        self.open_boxes()
        self.fake("inside", 'printf "%s\\0" "$@" > "$HOME/args"; cat > "$HOME/task"\n' + inside)
        run = f'exec env -i "PATH=$PATH" "${{vars[@]}}" "{self.bin}/inside" "${{@:4}}"'     # after `bash enter.sh claude`
        srt = (self.bin / "srt").resolve()
        srt.write_text(f'#!/usr/bin/env bash\nvars=("HOME=$HOME"); eval "set -- $4"\n{run}\n')
        podman = self.bin / "podman"
        podman.write_text(podman.read_text().replace('"${vars[@]}" "$@"', f'"${{vars[@]}}" "{self.bin}/inside" "${{@:4}}"')
                          .replace("vars=()", 'printf "%s\\0" "$@" > "$FLAGS"; vars=()'))
        self.env["FLAGS"] = str(self.tmp / "flags")
        self.task = self.tmp / "a task.md"
        self.task.write_text("/fix the 'loop'\n")

    def given(self, kind):
        home = self.box.parent.parent / kind / "home"
        return (home / "args").read_text().split("\0")[:-1], (home / "task").read_text()

    def test_a_task_goes_in_and_its_report_comes_out(self):
        answer = {"type": "result", "is_error": False, "result": "Done: fix/it.\n== Nothing to check\n\x1b[2Jbye",
                  "permission_denials": [{"tool_name": "Bash", "tool_input": {"command": "a\nb" + "x" * 900}}, 7]}
        self.task_boxes(f"echo 'a warning' >&2; cat <<'X'\n{json.dumps(answer)}\nX")
        for kind in ("srt", "podman"):
            with self.subTest(kind):
                r = self.run_box("run", kind, str(self.task), "--minutes", "5", "--model", "haiku")
                self.assertEqual(r.returncode, 0, r.stderr)
                self.assertEqual(r.stderr, "    a warning\n")
                args, task = self.given(kind)
                sid = args[args.index("--session-id") + 1]
                self.assertIn("-p", args)
                self.assertLess(args.index("--model"), args.index("--settings"))
                self.assertEqual(set(json.loads(args[args.index("--settings") + 1])["enabledPlugins"].values()), {False})
                self.assertTrue(task.startswith("Nobody is at the other end"))
                self.assertTrue(task.endswith("The task:\n/fix the 'loop'\n"))
                lines = r.stdout.splitlines()
                self.assertEqual(lines[0], f"== Session {sid}, in the {kind} box, at most 5 min")
                self.assertRegex(lines[1], r"^== Run (\d{8}-\d{6}-[0-9a-f]{6}): .* agent-box wait \1$")
                self.assertEqual(lines[3:6], ["    Done: fix/it.", "    == Nothing to check", "    <U+001B>[2Jbye"])
                self.assertTrue(lines[6].startswith('!! Denied, nobody could allow it: ["Bash",{"command":"a\\nbxxx'))
                self.assertLess(len(lines[6]), 400)
                self.assertIn(f"agent-box run {kind} <task file> --resume {sid}", lines[-1])
        flags = (self.tmp / "flags").read_text().split("\0")
        self.assertIn("-i", flags)

    def test_a_task_goes_on_with_its_session(self):
        self.task_boxes("""echo '{"result": "ok", "is_error": false}'""")
        r = self.run_box("run", "srt", str(self.task), "--resume", SID)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(f"== Session {SID}, in the srt box, at most 60 min\n", r.stdout)
        args, _ = self.given("srt")
        self.assertEqual(args[args.index("--resume") + 1], SID)
        self.assertNotIn("--session-id", args)

    def test_a_task_that_did_not_end_well_is_an_error(self):
        answer = self.tmp / "answer"
        self.task_boxes(f'. "{answer}"')
        for script, said in {
            """echo '{"result": "You have hit your limit", "is_error": true}'; exit 1""": "ended with an error (1)",
            """echo '{"result": "no", "is_error": true}'""": "did not answer the task",
            """echo '{"result": "", "is_error": false}'""": "did not answer the task",
            """echo '{"result": ["no"], "is_error": false}'""": "did not answer the task",
            """echo '{"result": "cut'""": "did not answer the task",
            """echo '{"result": "what is an error?"}'""": "did not answer the task",
            """echo '{"result": "forged", "is_error": false}'; echo '{"result": "no", "is_error": true}'""": "did not answer the task",
            """echo '{"result": "", "permission_denials": [{"tool_name": "Limit"}]}'""": "did not answer the task",
            "exit 0": "did not answer the task",
        }.items():
            with self.subTest(script):
                answer.write_text(script)
                r = self.run_box("run", "srt", str(self.task))
                self.assertEqual(r.returncode, 1)
                self.assertIn(said, r.stderr)
                self.assertIn("--resume", r.stdout)
                self.assertEqual("    You have hit your limit\n" in r.stdout, "limit" in script)
                self.assertNotIn("forged", r.stdout)
                self.assertEqual('!! Denied, nobody could allow it: ["Limit",null]\n' in r.stdout, "denials" in script)
        answer.write_text("""echo '[{"type": "system"}, {"result": "with --verbose", "is_error": false}]'""")
        self.assertIn("    with --verbose\n", self.run_box("run", "srt", str(self.task)).stdout)

    def test_a_task_has_a_time(self):
        self.task_boxes("exec sleep 50")
        self.fake("timeout", f'echo "$*" > "{self.tmp}/limit"; shift 3; exec /usr/bin/timeout -k 1 1 "$@"')
        for yields, kind in product((False, True), ("srt", "podman")):
            with self.subTest(kind, yields=yields):
                self.meter(yields)
                r = self.run_box("run", kind, str(self.task), "--minutes", "7")
                self.assertEqual(r.returncode, 1)
                self.assertIn("its 7 minutes were over", r.stderr)
                self.assertTrue((self.tmp / "limit").read_text().startswith("-k 15 7m "))
                self.assertEqual(len(self.meter_calls()), 2 * yields)
        self.fake("inside", "trap '' TERM; sleep 50")
        self.assertIn("maybe because its 7 minutes were over", self.run_box("run", "srt", str(self.task), "--minutes", "7").stderr)

    def test_a_stopped_task_leaves_no_box(self):
        self.task_boxes('trap "" TERM; touch "$HOME/open"; exec sleep 50')     # it does not end when it is told to
        self.fake("timeout", 'shift 3; exec /usr/bin/timeout -k 1 50 "$@"')
        podman = self.bin / "podman"
        podman.write_text(podman.read_text().replace("\n", '\necho "$*" >> "$FLAGS.all"\n', 1))
        calls = self.tmp / "flags.all"
        for yields, kind in product((False, True), ("srt", "podman")):
            with self.subTest(kind, yields=yields):
                self.meter(yields)
                started = self.box.parent.parent / kind / "home/open"
                started.unlink(missing_ok=True)
                calls.write_text("")
                p = subprocess.Popen([str(COMMAND), "run", kind, str(self.task)], cwd=self.clone, env=self.env,
                                     stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                self.assertTrue(self.wait_for(started.exists, 30), "it did not start")
                p.send_signal(signal.SIGINT)
                time.sleep(0.3)
                p.send_signal(signal.SIGINT)      # while it cleans up
                out, err = p.communicate(timeout=30)
                self.assertEqual(p.returncode, 143)
                sid = out.split()[2].rstrip(",")
                self.assertIn(f"agent-box run {kind} <task file> --resume {sid}", err)
                lock = self.box.parent.parent / kind / "lock"
                self.assertEqual(subprocess.run(["flock", "-n", lock, "true"]).returncode, 0, "the box goes on")
                self.assertTrue(self.wait_for(lambda: not self.running("/lib/bridge.py")), "the bridge goes on")
                self.assertEqual(self.running("/bin/inside"), [])
                self.assertEqual(len(self.meter_calls()), 2 * yields)
                removed = re.findall(r"(?m)^rm --force --time 0 --ignore agent-box-podman-\d+$", calls.read_text())
                self.assertEqual(len(removed), kind == "podman")

    # ---------------------------------------------------------------- the record of a task, and what carries its box

    GOES_ON = ('touch "$HOME/open"; for _ in {1..1200}; do [ ! -e "$HOME/close" ] || break; sleep 0.05; done\n'
               """echo 'a warning' >&2; echo '{"result": "Done.", "is_error": false}'""")

    @contextmanager
    def another(self, *what):
        """A project of its own for each case, with its boxes, and nothing of it left."""
        case = type(self)(self._testMethodName)
        with self.subTest(*what):
            case.setUp()
            try:
                yield case
            finally:
                case.doCleanups()

    def records(self):
        return [json.loads(path.read_text()) for path in sorted((self.boxes / "runs").glob("*.json"))]

    def listed(self, *args, cwd=None):
        r = self.run_box("runs", "--json", *args, cwd=cwd)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    def started(self, *command, kind="srt", inside=GOES_ON, **popen):
        """A box that goes on until `close`, whoever waits for it, and its record. Nothing of it is left after the test."""
        self.task_boxes(inside)
        self.addCleanup(self.end_all)
        self.env["XDG_RUNTIME_DIR"] = str(self.tmp / "run")      # where a box that is killed leaves a folder
        (self.tmp / "run").mkdir()
        popen = {"stdin": subprocess.DEVNULL, "stdout": subprocess.PIPE, "stderr": subprocess.PIPE} | popen
        waiter = subprocess.Popen(command or [str(COMMAND), "run", kind, str(self.task)], cwd=self.clone, env=self.env, **popen)
        self.addCleanup(lambda: [pipe.close() for pipe in (waiter.stdout, waiter.stderr) if pipe])
        self.addCleanup(waiter.wait)
        self.addCleanup(waiter.kill)
        self.at = self.box.parent.parent / kind / "home"
        self.assertTrue(self.wait_for((self.at / "open").exists, 30), "the box did not open")
        [record] = self.records()
        return waiter, record

    def end_all(self):
        for _ in range(100):
            pids = self.running("")
            for pid in pids:
                with suppress(ProcessLookupError):
                    os.kill(pid, 9)
            if not pids:
                return
            time.sleep(0.05)

    def close_box(self):
        (self.at / "close").touch()

    def is_free(self, kind="srt"):
        lock = self.box.parent.parent / kind / "lock"
        return subprocess.run(["flock", "-n", lock, "true"]).returncode == 0

    @staticmethod
    def below(pid):
        """The process and those below it, as a program that ends a tree finds them."""
        found, parents = [pid], {}
        for proc in Path("/proc").glob("[0-9]*"):
            with suppress(OSError):
                parents[int(proc.name)] = int((proc / "stat").read_text().rpartition(")")[2].split()[1])
        for one in found:
            found += [child for child, parent in parents.items() if parent == one]
        return found

    def test_a_run_leaves_a_record(self):
        for kind in ("srt", "podman"):
            with self.another(kind) as case:
                _, record = case.started(kind=kind, inside='grep SigIgn /proc/$$/status > "$HOME/ignored"\n' + self.GOES_ON)
                [shown] = case.listed()
                self.assertEqual(shown["state"], "running")
                self.assertNotIn("ended", record)
                self.assertEqual(record["version"], 1)
                self.assertEqual([record[x] for x in ("kind", "folder", "task", "minutes")], [kind, str(case.clone), str(case.task), 60])
                self.assertEqual(record["project"], str(case.box.parent.parent.relative_to(case.boxes)))
                self.assertEqual(record["boot"], Path("/proc/sys/kernel/random/boot_id").read_text().strip())
                self.assertLess(abs(time.time() - record["started"]), 120)
                args, _ = case.given(kind)
                self.assertEqual(args[args.index("--session-id") + 1], record["session"])
                carrier = Path(f"/proc/{record['pid']}")
                self.assertEqual((carrier / "stat").read_text().rpartition(")")[2].split()[19], record["procStart"])
                self.assertIn(f"carry\0{kind}\0{record['id']}\0", (carrier / "cmdline").read_text())
                self.assertEqual(int((case.at / "ignored").read_text().split()[1], 16) & 1, 0, "the box ignores SIGHUP")
                case.close_box()
                r = case.run_box("wait", record["id"])
                self.assertEqual(r.returncode, 0, r.stderr)
                [ended] = case.records()
                self.assertEqual({x: ended[x] for x in record}, record)
                self.assertEqual([ended[x] for x in ("how", "status", "box")], ["well", 0, 0])
                self.assertLessEqual(ended["seconds"], ended["ended"] - ended["started"] + 1)
                report = Path(ended["report"])
                self.assertEqual(report.parent, case.boxes / "runs")
                said = report.read_text()      # all of it, in the order in which a terminal shows it
                self.assertRegex(said, rf"(?s)^== Session {record['session']}, .*\n== Run {record['id']}: .*\n    a warning\n== What .*\n"
                                       rf"    Done\.\n== 0 min .*--resume {record['session']}\n$")
                self.assertEqual(sorted(said.splitlines()), sorted((r.stdout + r.stderr).splitlines()))
                self.assertEqual({path.stat().st_mode & 0o777 for path in report.parent.iterdir()}, {0o600})
                self.assertEqual(sorted(path.suffix for path in report.parent.iterdir()), [".json", ".txt"])

    def test_a_box_outlives_whoever_started_it(self):
        """By group, by tree or by session, as a program ends what it left in the background; and as a terminal that is closed."""
        def group(shell, _):
            os.killpg(shell.pid, signal.SIGKILL)

        def session(shell, _):
            for proc in Path("/proc").glob("[0-9]*"):
                with suppress(ProcessLookupError):
                    if os.getsid(int(proc.name)) == shell.pid:
                        os.kill(int(proc.name), signal.SIGKILL)

        def tree(shell, _):
            pids = self.below(shell.pid)
            self.assertGreater(len(pids), 1)
            for name in (signal.SIGTERM, signal.SIGKILL):
                for pid in pids:
                    with suppress(ProcessLookupError):
                        os.kill(pid, name)

        def terminal(_, ends):
            for end in ends:
                os.close(end)

        def told(shell, _):
            for pid in self.below(shell.pid)[1:]:      # `agent-box run` alone
                os.kill(pid, signal.SIGTERM)

        for how in (group, session, tree, terminal, told):
            with self.another(how.__name__) as case:
                script = [str(COMMAND), "run", "srt", str(case.tmp / "a task.md")]
                shell, ends, popen = ["bash", "-c", '"$@"; exit', "bash", *script], (), {"start_new_session": True}
                if how is terminal:
                    ends = os.openpty()
                    shell, popen = ["setsid", "--ctty", "--wait", *shell], dict.fromkeys(("stdin", "stdout", "stderr"), ends[1])
                waiter, record = case.started(*shell, **popen)
                how(waiter, ends)
                out, err = waiter.communicate(timeout=30)
                self.assertTrue(case.wait_for(lambda: not case.running("lib/runs.py"), 30), "somebody still waits")
                if how is not terminal:
                    self.assertIn(f"agent-box wait {record['id']}\n", out.decode())
                if how is told:
                    self.assertEqual(waiter.returncode, 143)
                    self.assertIn(f"the box goes on without this command. To wait for it again: agent-box wait {record['id']}", err.decode())
                self.assertEqual(case.listed()[0]["state"], "running")
                self.assertFalse(case.is_free())
                self.assertTrue(case.running("/lib/bridge.py"))
                # The next one waits, and hears the same as the first would have.
                after = subprocess.Popen([str(COMMAND), "wait", record["id"]], cwd=case.tmp, env=case.env, stdin=subprocess.DEVNULL,
                                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                self.assertIn(record["session"], after.stdout.readline())
                self.assertIsNone(after.poll())
                case.close_box()
                out, err = after.communicate(timeout=30)
                self.assertEqual((after.returncode, err), (0, "    a warning\n"))
                self.assertIn("\n    Done.\n", out)
                self.assertTrue(case.is_free())
                self.assertEqual(case.running(""), [])

    def test_a_wait_that_is_cut_leaves_the_box_as_it_is(self):
        _, record = self.started()
        for name in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            with self.subTest(name):
                other = subprocess.Popen([str(COMMAND), "wait", record["id"]], cwd=self.tmp, env=self.env, stdin=subprocess.DEVNULL,
                                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                self.assertIn(record["session"], other.stdout.readline())
                other.send_signal(name)
                self.assertIn(f"agent-box wait {record['id']}", other.communicate(timeout=30)[1])
                self.assertEqual(other.returncode, 128 + name)
                self.assertEqual(self.listed()[0]["state"], "running")
        with self.subTest("nohup"):
            other = subprocess.Popen(["nohup", str(COMMAND), "wait", record["id"]], cwd=self.tmp, env=self.env, stdin=subprocess.DEVNULL,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            other.stdout.readline()
            other.send_signal(signal.SIGHUP)
            self.close_box()
            self.assertIn("    Done.\n", other.communicate(timeout=30)[0])

    def test_ctrl_c_at_the_terminal_stops_the_box(self):
        ends = os.openpty()
        self.addCleanup(lambda: [os.close(end) for end in ends])
        waiter, record = self.started("setsid", "--ctty", "--wait", str(COMMAND), "run", "srt", str(self.tmp / "a task.md"),
                                      stdin=ends[1], stdout=ends[1], stderr=ends[1])
        os.write(ends[0], b"\x03")
        waiter.wait(30)
        self.assertEqual(waiter.returncode, 143)
        self.assertIn(f"agent-box run srt <task file> --resume {record['session']}", os.read(ends[0], 100_000).decode())
        self.assertEqual([self.listed()[0][x] for x in ("state", "how", "status")], ["stopped", "stopped", 143])
        self.assertEqual(self.running(""), [])

    def test_a_run_is_stopped_from_another_place(self):
        for kind in ("srt", "podman"):
            with self.another(kind) as case:
                waiter, record = case.started(kind=kind)
                r = case.run_box("stop", record["id"], cwd=case.tmp)
                self.assertEqual(r.returncode, 0, r.stderr)
                self.assertIn(f"agent-box run {kind} <task file> --resume {record['session']}", r.stdout)
                out, err = waiter.communicate(timeout=30)
                self.assertEqual(waiter.returncode, 143)
                self.assertEqual(case.running(""), [])
                self.assertTrue(case.is_free(kind))
                self.assertEqual(case.listed()[0]["state"], "stopped")
                later = case.run_box("wait", record["id"])
                self.assertEqual((later.returncode, later.stdout, later.stderr), (143, out.decode(), err.decode()))
                r = case.run_box("stop", record["id"])
                self.assertEqual((r.returncode, r.stdout), (1, ""))
                self.assertIn("does not go on: stopped", r.stderr)

    def test_a_box_that_is_still_opening_can_be_stopped(self):
        """Bash hears nothing while it waits for a git that does not answer."""
        self.fake("reach", 'touch "$HOME/reached"; for _ in {1..1200}; do sleep 0.05; done')
        self.git(self.clone, "config", "core.sshCommand", "reach")
        self.git(self.clone, "config", "ssh.variant", "simple")
        self.git(self.clone, "remote", "set-url", "origin", "host:owner/project.git")
        self.task_boxes("exit 0")
        self.addCleanup(self.end_all)
        waiter = subprocess.Popen([str(COMMAND), "run", "srt", str(self.task)], cwd=self.clone, env=self.env, stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(waiter.wait)
        self.addCleanup(waiter.kill)
        self.assertTrue(self.wait_for((self.home / "reached").exists, 30))
        [record] = self.records()
        r = self.run_box("stop", record["id"])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(waiter.wait(30), 143)
        self.assertEqual(self.running(""), [])

    def test_a_run_told_to_stop_in_its_first_instants_ends_as_stopped(self):
        """Before the process that carries it can hear a signal, and write its end."""
        for how in ("stop", "ctrl-c"):
            with self.another(how) as case:
                case.task_boxes("exit 0")
                case.addCleanup(case.end_all)
                case.fake("uname", f'if grep -qzx carry /proc/$PPID/cmdline; then touch "{case.tmp}/reached"\n'
                                   'for _ in {1..1200}; do sleep 0.05; done; fi; echo Linux')
                waiter = subprocess.Popen([str(COMMAND), "run", "srt", str(case.task)], cwd=case.clone, env=case.env, stdin=subprocess.DEVNULL,
                                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                case.addCleanup(waiter.kill)
                self.assertTrue(case.wait_for((case.tmp / "reached").exists, 30))
                [record] = case.records()
                if how == "stop":
                    r = case.run_box("stop", record["id"])
                    self.assertEqual(r.returncode, 0, r.stderr)
                else:
                    self.assertIn(record["session"], waiter.stdout.readline())      # it hears Ctrl-C by now
                    waiter.send_signal(signal.SIGINT)
                self.assertEqual((waiter.communicate(timeout=30)[1], waiter.returncode), ("", 143))
                self.assertEqual([case.listed()[0][x] for x in ("state", "how", "status")], ["stopped", "stopped", 143])
                self.assertEqual(case.run_box("wait", record["id"]).returncode, 143)
                self.assertEqual(sorted(path.suffix for path in (case.boxes / "runs").iterdir()), [".json", ".txt"])
                self.assertEqual(case.running(""), [])

    def test_ctrl_c_is_heard_from_the_moment_in_which_there_is_a_box(self):
        """As it starts, and right before somebody waits for it."""
        self.fake("carrier", "for _ in {1..400}; do sleep 0.05; done")
        self.addCleanup(self.end_all)
        for moment in ("start", "wait"):
            with self.subTest(moment):
                folder = self.tmp / moment
                script = (f"import importlib.util, os, signal, sys\nspec = importlib.util.spec_from_file_location('runs', {str(PLUGIN / 'lib/runs.py')!r})\n"
                          "runs = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(runs)\nreal = runs." + moment + "\n"
                          "def pressed(*args):\n    os.kill(os.getpid(), signal.SIGINT)\n    return real(*args)\n"
                          f"runs.{moment} = pressed\nsys.exit(runs.main('run', *sys.argv[1:]))")
                r = subprocess.run(["python3", "-c", script, str(folder), "srt", "a/b/c", "/a", "/t", SID, "60", str(self.bin / "carrier")],
                                   env=self.env, capture_output=True, text=True, timeout=60)
                self.assertEqual((r.returncode, r.stderr), (143, ""))
                [record] = [json.loads(path.read_text()) for path in folder.glob("*.json")]
                self.assertEqual(record["how"], "stopped")
                self.assertEqual(self.running("/bin/carrier"), [])

    def test_a_signal_for_the_group_never_reaches_the_bridge(self):
        """It may be renewing the login, which one cut in the middle would lose."""
        _, record = self.started()
        [bridge_pid] = self.running("/lib/bridge.py")
        self.assertEqual(os.getpgid(record["pid"]), record["pid"])
        self.assertNotEqual(os.getpgid(bridge_pid), record["pid"])

    def test_a_process_that_is_not_the_one_of_the_record_is_left_alone(self):
        waiter, record = self.started()
        path = self.boxes / "runs" / f"{record['id']}.json"
        for changes in ({"procStart": "1"}, {"boot": "another"}):
            with self.subTest(changes):
                path.write_text(json.dumps(record | changes))
                self.assertEqual(self.listed()[0]["state"], "died")
                r = self.run_box("stop", record["id"])
                self.assertEqual(r.returncode, 1)
                self.assertIn("does not go on: died", r.stderr)
                r = self.run_box("wait", record["id"])
                self.assertEqual(r.returncode, 1)
                self.assertIn("the machine was restarted" if "boot" in changes else "its process was killed", r.stderr)
                self.assertTrue(self.running("/bin/inside"))
        path.write_text(json.dumps(record))
        self.close_box()
        self.assertEqual(waiter.wait(30), 0)

    def test_a_run_whose_process_was_killed_died(self):
        waiter, record = self.started()
        os.kill(record["pid"], signal.SIGKILL)
        out, err = waiter.communicate(timeout=30)
        self.assertEqual(waiter.returncode, 1)
        self.assertIn(f"the run {record['id']} died (its process was killed)", err.decode())
        self.assertIn(f"agent-box run srt <task file> --resume {record['session']}", err.decode())
        [shown] = self.listed()
        self.assertEqual((shown["state"], "seconds" in shown), ("died", False))
        r = self.run_box("wait", record["id"])
        self.assertEqual((r.returncode, r.stdout, r.stderr), (1, out.decode(), err.decode()))

    def test_waiting_for_a_run_that_is_over_says_the_same(self):
        answer = self.tmp / "answer"
        self.task_boxes(f'. "{answer}"')
        self.fake("timeout", 'shift 3; exec /usr/bin/timeout -k 1 1 "$@"')
        for script, state, how, status in (
                ("""echo no >&2; echo '{"result": "ok", "is_error": false}'""", "ended", "well", 0),
                ("""echo '{"result": "You have hit your limit", "is_error": true}'; exit 3""", "failed", "error", 1),
                ("exit 0", "failed", "silent", 1), ("sleep 5", "failed", "time", 1), ("trap '' TERM; sleep 5", "failed", "killed", 1)):
            with self.subTest(script):
                answer.write_text(script)
                first = self.run_box("run", "srt", str(self.task))
                [record, *_] = self.listed()
                self.assertEqual([record[x] for x in ("state", "how", "status")], [state, how, status])
                self.assertEqual(first.returncode, status)
                for _ in range(2):
                    r = self.run_box("wait", record["id"], cwd=self.tmp)
                    self.assertEqual((r.returncode, r.stdout, r.stderr), (first.returncode, first.stdout, first.stderr))
                if status:      # what it ended with comes last, also in the file
                    self.assertEqual(Path(record["report"]).read_text().splitlines()[-1], first.stderr.splitlines()[-1])
        with self.subTest("one that could not open"):
            (self.bin / "rg").unlink()
            self.env["PATH"] = str(self.bin)
            for name in ("bash", "env", "cat", "dirname", "readlink", "uname", "mkdir", "git", "python3", "timeout", "setsid", "jq", "flock", "head", "tail"):
                with suppress(FileExistsError):
                    (self.bin / name).symlink_to(shutil.which(name))
            first = self.run_box("run", "srt", str(self.task))
            self.assertEqual((first.returncode, self.listed()[0]["how"]), (1, "error"))
            self.assertIn("needs rg, which is not installed", first.stderr)
            self.assertNotIn("branches", self.listed()[0])
            self.assertEqual(self.run_box("wait", self.listed()[0]["id"]).stderr, first.stderr)

    def test_a_record_names_the_branches_that_the_run_made_or_moved(self):
        answer = self.tmp / "answer"
        self.task_boxes(f'. "{answer}"; ' + """echo '{"result": "ok", "is_error": false}'""")
        commit = ('git -c user.name=C -c user.email=c@example.com commit -q --allow-empty -m x >&2')
        made = []
        for script, branches in ((f"git switch -q -c fix/one; {commit}", ["fix/one"]), ("git branch -q two; git pack-refs --all", ["two"]),
                                 (f"git switch -q fix/one; {commit}; git pack-refs --all; {commit}", ["fix/one"]), ("true", [])):
            answer.write_text(script)
            r = self.run_box("run", "srt", str(self.task))
            self.assertEqual(r.returncode, 0, r.stderr)
            made.append(self.listed()[0]["branches"])
            self.assertEqual(sorted(made[-1]), branches)
        self.assertEqual(made[2]["fix/one"], self.git(self.box, "rev-parse", "fix/one"))

    def test_an_id_is_checked_before_it_is_a_path(self):
        folder = self.boxes / "runs"
        folder.mkdir(parents=True)
        for path in (folder.parent / "x.json", folder / "x.json"):
            path.write_text("{}")
        for verb, run in product(("wait", "stop"), ("../x", "x", "", "20270101-000000-abcdef\n", "20270101-000000-ABCDEF", "-h")):
            with self.subTest(verb, run=run):
                r = self.run_box(verb, run, cwd=self.tmp)
                self.assertEqual((r.returncode, r.stdout), (1, ""))
                self.assertIn("is not the id of a run", r.stderr)
        self.assertIn("there is no run 20270101-000000-abcdef", self.run_box("wait", "20270101-000000-abcdef").stderr)
        self.assertIn("which run?", self.run_box("wait").stderr)
        self.assertIn("does not know --every", self.run_box("runs", "--every").stderr)

    def write_record(self, run, days=0, **changes):
        """A run that is over, of another project, unless the changes say otherwise."""
        record = {"version": 1, "id": run, "kind": "srt", "project": "host/a/b", "folder": "/a", "task": "/t", "session": SID, "minutes": 60,
                  "started": time.time() - days * 86400, "pid": 4_000_000, "procStart": "1", "boot": "b", "ended": 1, "seconds": 65, "how": "well",
                  "status": 0, "box": 0, "report": "r", "streams": []} | changes
        folder = self.boxes / "runs"
        folder.mkdir(parents=True, exist_ok=True)
        (folder / f"{run}.json").write_text(json.dumps({k: v for k, v in record.items() if v is not None}))
        (folder / f"{run}.txt").write_text("report")
        return record

    def test_runs_are_listed_the_newest_first_and_those_of_all_the_projects_apart(self):
        self.assertIn("no runs of ", self.run_box("runs").stdout)
        self.assertEqual(self.listed("--all"), [])
        here = str(self.box.parent.parent.relative_to(self.boxes))
        self.write_record("20270101-000000-000001", 2, project=here, task="/a\x1b[2Jb")
        self.write_record("20270101-000000-000002", 1, how="time", status=1)
        self.write_record("20270101-000000-000003", 3, project=here, ended=None)
        for run, text in {"4": "{", "5": "[]", "6": "", "7": json.dumps({"version": 2, "id": "20270101-000000-000007"}), "8": "[" * 100_000}.items():
            (self.boxes / f"runs/20270101-000000-00000{run}.json").write_text(text)
        self.assertEqual([(x["id"][-1], x["state"]) for x in self.listed()], [("1", "ended"), ("3", "died")])
        self.assertEqual([(x["id"][-1], x["state"]) for x in self.listed("--all", cwd=self.tmp)], [("2", "failed"), ("1", "ended"), ("3", "died")])
        lines = self.run_box("runs").stdout.splitlines()
        self.assertEqual([line.split()[0] for line in lines], ["RUN", "20270101-000000-000001", "20270101-000000-000003"])
        for word in ("srt", "ended", "1 min 5 s", SID, "/a<U+001B>[2Jb"):
            self.assertIn(word, lines[1])
        self.assertIn("host/a/b", self.run_box("runs", "--all").stdout)
        self.assertIn("another version", self.run_box("wait", "20270101-000000-000007").stderr)

    def test_a_new_run_takes_the_old_ones_away_and_never_one_that_goes_on(self):
        self.task_boxes("""echo '{"result": "ok", "is_error": false}'""")
        folder = self.boxes / "runs"
        me = {"pid": os.getpid(), "procStart": Path("/proc/self/stat").read_text().rpartition(")")[2].split()[19],
              "boot": Path("/proc/sys/kernel/random/boot_id").read_text().strip(), "ended": None}
        self.write_record("20260101-000000-00000a", 31)
        self.write_record("20260101-000000-00000b", 31, ended=None)
        self.write_record("20260101-000000-00000c", 40, **me)
        self.write_record("20260101-000000-00000d", 29)
        self.write_record("20260101-000000-00000e", 400, version=2)
        (folder / "20260101-000000-00000f.json").write_text("{")
        for name, days in (("20260101-000000-0000aa.out", 31), (".20260101-000000-0000ab.json.1234", 31), ("20260101-000000-0000ac.out", 1), ("notes", 99)):
            (folder / name).touch()
            os.utime(folder / name, (time.time() - days * 86400,) * 2)
        self.assertEqual(self.run_box("run", "srt", str(self.task)).returncode, 0)
        new = self.listed()[0]["id"]
        left = {f"20260101-000000-00000{x}.{end}" for x in "cde" for end in ("json", "txt")} | {f"{new}.json", f"{new}.txt"}
        self.assertEqual({path.name for path in folder.iterdir()}, left | {"20260101-000000-00000f.json", "20260101-000000-0000ac.out", "notes"})
        for i in range(210):
            self.write_record(f"20270101-000000-{i:06x}", 1 + i / 1000)
        self.assertEqual(self.run_box("run", "srt", str(self.task)).returncode, 0)
        left = [x["id"] for x in self.listed("--all")]
        self.assertEqual(len(left), 202)      # the 200 newest that there were, the new one, and the one that goes on
        self.assertIn("20260101-000000-00000c", left)
        self.assertNotIn(f"20270101-000000-{209:06x}", left)

    def test_no_box_can_write_where_the_records_are(self):
        self.task_boxes("""echo '{"result": "ok", "is_error": false}'""")
        for kind in ("srt", "podman"):
            self.assertEqual(self.run_box("run", kind, str(self.task)).returncode, 0)
        settings = json.loads((self.box.parent / "srt.json").read_text())["filesystem"]
        flags = (self.tmp / "flags").read_text().split("\0")
        mounts = [flags[i + 1] for i, flag in enumerate(flags) if flag == "-v"]
        writable = [x["path"] for x in settings["allowWrite"]] + [x.split(":")[0] for x in mounts if not x.endswith(":ro")]
        self.assertEqual(len(writable), 12)
        [folder] = {Path(x["report"]).resolve().parent for x in self.listed()}
        for path in map(Path, writable):
            self.assertFalse(folder.is_relative_to(path.resolve()) or path.resolve().is_relative_to(folder), path)

    def test_an_update_of_the_plugin_does_not_touch_a_run_that_goes_on(self):
        copy = self.tmp / "plugin"
        shutil.copytree(PLUGIN, copy)
        waiter, record = self.started(str(copy / "bin/agent-box"), "run", "srt", str(self.tmp / "a task.md"))
        shutil.rmtree(copy)
        self.close_box()
        out, err = waiter.communicate(timeout=30)
        self.assertEqual((waiter.returncode, err), (0, b"    a warning\n"))
        self.assertEqual(self.run_box("wait", record["id"]).stdout, out.decode())

    def meter(self, there=True, old=False):
        """A `claude-meter` that writes down its calls and becomes the command. It starts in a shell, as the real one,
        and gives the help of that one. An old one has no `run`: it shows the help of `report`, without an error."""
        path = self.bin / "claude-meter"
        path.unlink(missing_ok=True)
        (self.tmp / "meter").unlink(missing_ok=True)
        if there:
            path.write_text(f"""#!/bin/sh
''':'
exec python3 "$0" "$@"
'''
import json, os, sys
with open({str(self.tmp / "meter")!r}, "a") as f:
    print(json.dumps([sys.argv[1:], dict(os.environ), os.getpid()]), file=f)
if "--help" in sys.argv[:4]:
    os.execv({str(METER)!r}, ["claude-meter", {"report" if old else "run"!r}, "--help"])
if {old} or sys.argv[1:3] != ["run", "--"]:
    sys.exit("claude-meter: error: unrecognized arguments")
os.execvp(sys.argv[3], sys.argv[3:])
""")
            path.chmod(0o755)

    def meter_calls(self):
        """The arguments, the variables and the pid of each call."""
        log = self.tmp / "meter"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def yielding_boxes(self):
        """Boxes with a task, whose program writes down its arguments, its variables as the kernel has them, its pid and
        the name of its parent; and what a session has in its environment, with two keys."""
        self.task_boxes("""echo '{"result": "ok", "is_error": false}'""")
        note = (f'printf "%s\\0" "$@" > "{self.tmp}/got.args"; cat "/proc/$$/environ" > "{self.tmp}/got.env"; '
                f'echo "$$ $(cat "/proc/$PPID/comm")" > "{self.tmp}/got.process"\n')
        for name, first in (("srt", ""), ("podman", '[ "$1" = run ] || exit 0\n')):
            path = (self.bin / name).resolve()
            path.write_text(path.read_text().replace("\n", f"\n{first}{note}", 1))
        runtime = self.tmp / "runtime"
        runtime.mkdir()
        self.host = {"XDG_RUNTIME_DIR": str(runtime), "DBUS_SESSION_BUS_ADDRESS": f"unix:path={runtime}/bus",
                     "CLAUDE_CODE_SESSION_ID": SID}
        self.env |= self.host | {"MINIMAX_API_KEY": "key-1", "GITHUB_TOKEN": "token-1"}

    def got(self, kind):
        """Run a task: the arguments and the variables that the program of the box got, without what changes every time,
        and what `agent-box` said."""
        r = self.run_box("run", kind, str(self.task), "--resume", SID)
        self.assertEqual(r.returncode, 0, r.stderr)
        changes = rf"\b{kind}-\d+|\bagent-box\.\w{{6}}\b"
        args, env = (re.sub(changes, "...", (self.tmp / f"got.{x}").read_text()).split("\0")[:-1] for x in ("args", "env"))
        return args, dict(x.split("=", 1) for x in env), r.stderr

    def test_a_task_yields_the_cpu_and_its_box_does_not_notice(self):
        """`claude-meter run` needs, of the host, what the srt box never gets. Podman gets the variables of the host."""
        self.yielding_boxes()
        for kind in ("srt", "podman"):
            with self.subTest(kind):
                self.meter(False)
                before = self.got(kind)
                self.meter()
                args, env, said = self.got(kind)
                self.assertEqual((args, env, said), before)
                self.assertEqual(said, "")
                _, (words, given, pid) = self.meter_calls()
                self.assertEqual(words[:2], ["run", "--"])
                self.assertEqual({x: given.get(x) for x in ("HOME", *self.host)}, {"HOME": str(self.home), **self.host})
                # It became the box, below a `timeout` that does not yield.
                self.assertEqual((self.tmp / "got.process").read_text(), f"{pid} timeout\n")
                self.assertEqual([x for x in words if "key-1" in x or "token-1" in x], [])
                if kind == "srt":
                    self.assertEqual(env["HOME"], str(self.box.parent / "home"))
                    self.assertEqual([x for x in (*self.host, "GITHUB_TOKEN") if x in env], [])
                    self.assertEqual(set(given) - set(env) - {"PWD"}, set(self.host))

    def test_the_claude_meter_of_this_repository_leaves_no_trace_in_the_box(self):
        """It cannot reach a systemd here: the box starts all the same."""
        self.yielding_boxes()
        for kind in ("srt", "podman"):
            with self.subTest(kind):
                (self.bin / "claude-meter").unlink(missing_ok=True)
                before = self.got(kind)
                (self.bin / "claude-meter").symlink_to(METER)
                self.assertEqual(self.got(kind)[:2], before[:2])

    def test_without_a_claude_meter_that_has_run_a_task_is_as_always(self):
        self.yielding_boxes()
        self.meter(False)
        before = self.got("srt")
        with self.subTest("an old one"):
            self.meter(old=True)
            self.assertEqual(self.got("srt"), before)
            self.assertEqual([words for words, _, _ in self.meter_calls()], [["run", "--help"]])
        with self.subTest("one that fails"):
            self.fake("claude-meter", "echo 'usage: claude-meter run [--] COMMAND [ARG...]'; exit 1")
            self.assertEqual(self.got("srt"), before)
        with self.subTest("one of the current folder, which is later the clone of the box"):
            self.meter()
            (self.bin / "claude-meter").rename(self.clone / "claude-meter")
            self.env["PATH"] += ":."
            self.assertEqual((self.got("srt")[0], self.meter_calls()), (before[0], []))

    def test_only_a_task_yields_the_cpu(self):
        self.open_boxes()
        self.meter()
        for kind in ("srt", "podman"):
            with self.subTest(kind):
                self.assertEqual(self.run_box("open", kind, "--", "true").returncode, 0)
                self.assertIn("see ~/.ssh of the owner", self.run_box("check", kind).stdout)
        self.assertEqual(self.meter_calls(), [])

    def test_a_task_needs_what_it_needs(self):
        self.claude()
        self.fake("podman", "exit 1")
        task, empty = self.tmp / "task", self.tmp / "empty"
        task.write_text("do it")
        empty.touch()
        for args, said in {(): "which task?", ("--resume", SID): "which task?", (empty,): "not a file with a task",
                           (self.tmp,): "not a file with a task", (task, "--minutes", "0"): "a whole number",
                           (task, "--minutes", "1h"): "a whole number", (task, "--resume", "../x"): "not the id",
                           (task,): "no image yet: agent-box build"}.items():
            with self.subTest(args):
                r = self.run_box("run", "podman", *map(str, args))
                self.assertEqual(r.returncode, 1)
                self.assertIn(said, r.stderr)
        self.assertFalse((self.home / ".config/agent-box").exists())

    def lend(self, *entries, status=0):
        """Open the srt box with this `srt.read`: what it says, and the home folder of the box."""
        self.settings.write_text("".join(f"{entry}\n" for entry in entries))
        r = self.run_box("open", "srt", "--", "true")
        self.assertEqual(r.returncode, status, r.stderr)
        return r.stderr, self.box.parent / "home"

    def lent_folder(self):
        """~/a, with b and c in it, read-only as it is in a real box."""
        self.settings = self.open_boxes()
        folder = self.home / "a"
        for name in ("b", "c"):
            (folder / name).mkdir(parents=True)
            (folder / name / "file").write_text(name)
        folder.chmod(0o555)
        self.addCleanup(folder.chmod, 0o755)
        return folder

    def test_a_folder_and_something_in_it_can_both_be_lent(self):
        """In any order, and when the list changes from one time to the next: the home folder of the box stays."""
        folder = self.lent_folder()
        for entries in (["~/a", "~/a/b"], ["~/a/b"], ["~/a/b", "~/a"], ["~/a/b", "~/a/c/file"], ["~/a/"], ["~/a/b", "~/a/b/file"]):
            with self.subTest(entries):
                said, home = self.lend(*entries)
                self.assertNotIn("of its own", said)
                self.assertEqual((home / "a/b").resolve(), folder / "b")
                self.assertEqual((home / "a/b/file").read_text(), "b")
                whole = {"~/a", "~/a/"} & set(entries)
                self.assertEqual((home / "a").is_symlink(), bool(whole))
                self.assertEqual((home / "a/c/file").exists(), bool(whole) or "~/a/c/file" in entries)
        self.assertEqual(sorted(str(x.relative_to(folder)) for x in folder.rglob("*")), ["b", "b/file", "c", "c/file"])

    def test_a_folder_where_the_box_wrote_stays(self):
        folder = self.lent_folder()
        _, home = self.lend("~/a/b")
        for mine in ("a/mine", "a/empty/", "a/link", "a/broken"):
            with self.subTest(mine):
                path = home / mine
                if mine.endswith("/"):
                    path.mkdir()
                elif mine == "a/link":
                    path.symlink_to(home / ".claude")
                elif mine == "a/broken":
                    path.symlink_to("not yet")
                else:
                    path.write_text("mine")
                said, _ = self.lend("~/a", "~/a/b")
                self.assertIn(f"the box has something of its own at ~/a, so what you lend is only at {folder}\n", said)
                self.assertTrue(path.exists() or path.is_symlink())
                self.assertEqual((home / "a/b/file").read_text(), "b")
                path.rmdir() if mine.endswith("/") else path.unlink()
        with self.subTest("a folder that cannot be read"):
            (home / "a/c").mkdir()
            (home / "a/c").chmod(0o311)
            (home / "a/c/mine").write_text("mine")
            self.assertIn("at ~/a, so", self.lend("~/a")[0])
            self.assertTrue((home / "a/b").is_symlink())
            (home / "a/c/mine").unlink()
            (home / "a/c").rmdir()
        with self.subTest("a folder that cannot be written"):
            (home / "a/b").unlink()
            (home / "a").chmod(0o555)
            (folder / "b").chmod(0o555)
            self.addCleanup((folder / "b").chmod, 0o755)
            self.assertIn("at ~/a/b, so", self.lend("~/a/b")[0])
            (home / "a").chmod(0o755)
        with self.subTest("a link of before that leads nowhere now"):
            (home / "a/gone").symlink_to(folder / "gone")
            self.lend("~/a")
            self.assertTrue((home / "a").is_symlink())
        with self.subTest("nothing left"):
            self.lend("~/a")
            self.assertTrue((home / "a").is_symlink())
        with self.subTest("a link of the box to another folder of its own"):
            (home / "a").unlink()
            (home / "elsewhere").mkdir()
            (home / "a").symlink_to("elsewhere")
            self.lend("~/a/b")
            self.assertEqual((home / "elsewhere/b/file").read_text(), "b")
        with self.subTest("a file on the way"):
            (home / "a").unlink()
            (home / "a").write_text("mine")
            self.assertIn("at ~/a/b, so", self.lend("~/a/b")[0])
            self.assertEqual((home / "a").read_text(), "mine")

    def test_the_box_keeps_the_folders_that_it_needs(self):
        """Lending what holds them does not take from the box its own ~/.local, where its programs write."""
        self.settings = self.open_boxes()
        self.lend()
        (self.home / ".local").chmod(0o555)
        self.addCleanup((self.home / ".local").chmod, 0o755)
        said, home = self.lend("~/.local")
        self.assertIn("at ~/.local, so", said)
        self.assertFalse((home / ".local").is_symlink())
        with self.subTest("what it writes for the host"):
            [link] = (home / ".claude/projects").iterdir()
            link.unlink()
            link.mkdir()
            (link / "transcript").touch()
            self.assertIn(f"move it away from {link} ", self.lend(status=1)[0])
            self.assertTrue((link / "transcript").exists())

    def test_a_link_of_before_to_nothing_goes_away(self):
        """As the one to a toolchain that the owner deleted. What leads nowhere inside the folder of the box is its own."""
        folder = self.lent_folder()
        folder.chmod(0o755)
        (folder / "old one").mkdir()
        _, home = self.lend("~/a/*")
        (folder / "old one").rmdir()
        gone = {"line\nbreak 1": "/nowhere", " space ": "/nowhere/x y", "deep/er/up": "../" * 40 + "nowhere", "chain": " space "}
        stay = {"later": "not yet", "deep/later": "../not yet", "absolute": home / "not\nyet", "loop": "loop",
                "tmp": home.parent / "tmp/x", "good": folder / "b", "a/c": folder / "c"}
        (home / "deep/er").mkdir(parents=True)
        for name, target in (gone | stay).items():
            if name != "a/c":
                (home / name).symlink_to(target)
        for name in ("line", "break 1", "space"):       # what a name read in pieces would take away
            (home / name).touch()
        closed = home / "closed"
        closed.mkdir()
        (closed / "link").symlink_to("/nowhere")
        for mode in (0o000, 0o555):
            closed.chmod(mode)
            self.addCleanup(closed.chmod, 0o755)
            self.lend("~/a/b")
        self.assertEqual([x for x in ("a/old one", *gone) if (home / x).is_symlink()], [])
        self.assertEqual([x for x in stay if not (home / x).is_symlink()], [])
        self.assertEqual([x for x in ("line", "break 1", "space") if not (home / x).exists()], [])
        self.assertEqual(sorted(x.name for x in folder.iterdir()), ["b", "c"])

    def test_the_login_cannot_be_lent(self):
        self.settings = self.open_boxes()
        (self.home / ".claude").mkdir()
        (self.home / ".claude/.credentials.json").write_text(json.dumps({"claudeAiOauth": login("one", LATER)}))
        (self.home / "other").symlink_to(".claude")
        for entry in ("~/.claude", "~/.claude/", "~/other", "~/.claude/.credentials.json"):
            with self.subTest(entry):
                self.assertIn(f"{entry} would show your login", self.lend(entry, status=1)[0])
        for entry in ("~/", "/", "~/../"):
            with self.subTest(entry):
                self.assertIn(f"{entry} would show your whole home folder", self.lend(entry, status=1)[0])

    def settings_boxes(self):
        """The `srt.read` of the project and the one for all the projects, neither written yet."""
        self.project = self.open_boxes()
        self.general = self.tmp / "config/agent-box/srt.read"
        self.settings = self.general

    def paths(self, *names):
        for name in names:
            (self.home / name).mkdir(parents=True)
            (self.home / name / "file").touch()

    def told(self):
        """What the last box could read of ~/a, as srt was told, and the domains that are not always there.
        Each path has to be told as a name: srt takes a wildcard in a plain text for a pattern."""
        told = json.loads((self.box.parent / "srt.json").read_text())
        for kind in ("denyRead", "allowRead", "allowWrite"):
            for x in told["filesystem"][kind]:
                path = x.get("path") if isinstance(x, dict) else x
                self.assertIsInstance(path, str, kind)
                self.assertEqual(x, {"path": path, "literal": True}, kind)
        read = [x["path"].removeprefix(f"{self.home}/") for x in told["filesystem"]["allowRead"]]
        return (sorted(x for x in read if x == "a" or x.startswith("a/")),
                sorted(x for x in told["network"]["allowedDomains"] if x.endswith(".example")))

    def links(self):
        """The links in ~/a of the box, and where they lead."""
        home = self.box.parent / "home"
        return {str(x.relative_to(home)): os.readlink(x).removeprefix(f"{self.home}/")
                for x in (home / "a").rglob("*") if x.is_symlink()}

    def lent(self, *entries):
        """Open a new box with this `srt.read`: what it says. What it lends has to be in ~/a, at the same place."""
        shutil.rmtree(self.box.parent, ignore_errors=True)
        said, _ = self.lend(*entries)
        read, _ = self.told()
        self.assertEqual(self.links(), {x: x for x in read})
        return said, read

    def refused(self, *entries):
        """What an error says. srt is told nothing."""
        (self.box.parent / "srt.json").unlink(missing_ok=True)
        said, _ = self.lend(*entries, status=1)
        self.assertFalse((self.box.parent / "srt.json").exists())
        return said

    def test_a_file_of_the_project_replaces_the_general_one_of_its_name(self):
        self.settings_boxes()
        self.paths("a/general", "a/project")
        domains = self.general.with_name("srt.domains")
        self.assertEqual(self.lent(), ("", []))
        self.assertEqual(self.lent("# all", "~/a/general  # and more", ""), ("", ["a/general"]))
        domains.write_text("general.example\n")
        self.assertEqual(self.lent("~/a/general"), ("", ["a/general"]))
        self.assertEqual(self.told()[1], ["general.example"])
        self.settings = self.project
        for entries, read in ((["~/a/project"], ["a/project"]), ([], []), (["# nothing", "", "  "], [])):
            with self.subTest(entries):
                self.assertEqual(self.lent(*entries), ("", read))
                self.assertEqual(self.told()[1], ["general.example"])
        self.project.with_name("srt.domains").write_text("project.example\n")
        self.project.unlink()
        self.settings = self.general
        self.assertEqual(self.lent("~/a/general"), ("", ["a/general"]))
        self.assertEqual(self.told()[1], ["project.example"])
        self.project.with_name("srt.domains").write_text("# none\n")
        self.lent("~/a/general")
        self.assertEqual(self.told()[1], [])

    def test_a_settings_file_that_cannot_be_read_is_an_error(self):
        """Never as if it was not there, nor as if it was empty."""
        self.settings_boxes()
        self.paths("a/general")
        self.lent("~/a/general")
        hidden = self.tmp / "hidden"
        hidden.write_text("~/a/general\n")
        hidden.chmod(0)
        for name in ("srt.read", "srt.domains"):
            for path in (self.project.with_name(name), self.general.with_name(name)):
                for what, make in {"a dangling link": lambda: path.symlink_to("/nowhere"), "a folder": path.mkdir,
                                   "no permission": lambda: path.symlink_to(hidden)}.items():
                    with self.subTest(what, path=path):
                        self.general.write_text("~/a/general\n")
                        path.unlink(missing_ok=True)
                        make()
                        (self.box.parent / "srt.json").unlink(missing_ok=True)
                        r = self.run_box("open", "srt", "--", "true")
                        self.assertEqual(r.returncode, 1)
                        self.assertIn(f"{path} is not a file that can be read\n", r.stderr)
                        self.assertFalse((self.box.parent / "srt.json").exists())
                        path.rmdir() if what == "a folder" else path.unlink()
        folder = self.project.parent
        with self.subTest("a folder on the way without permission"):
            folder.chmod(0o600)
            self.addCleanup(lambda: folder.exists() and folder.chmod(0o755))
            self.assertIn(f"cannot look for {folder}/srt.", self.refused("~/a/general"))
            folder.chmod(0o755)
        with self.subTest("a folder on the way that is a dangling link"):
            folder.rmdir()
            folder.symlink_to("/nowhere")
            self.assertIn(f"cannot look for {folder}/srt.", self.refused("~/a/general"))
        with self.subTest("a folder above all the settings without permission"):
            folder.unlink()
            config = self.tmp / "config"
            config.chmod(0o600)
            self.addCleanup(config.chmod, 0o755)
            r = self.run_box("open", "srt", "--", "true")
            self.assertEqual(r.returncode, 1)
            self.assertIn(f"cannot look for {folder}/srt.domains: {config} is not a folder that can be entered\n", r.stderr)

    def test_a_relative_folder_of_settings_follows_the_same_rules(self):
        self.settings_boxes()
        self.lent()
        self.env["XDG_CONFIG_HOME"] = "relative/config"
        self.assertEqual(self.run_box("open", "srt", "--", "true").returncode, 0)
        folder = self.box / "relative"
        folder.mkdir(mode=0o600)
        self.addCleanup(folder.chmod, 0o755)
        r = self.run_box("open", "srt", "--", "true")
        self.assertEqual(r.returncode, 1)
        self.assertIn("srt.domains: relative is not a folder that can be entered\n", r.stderr)

    def test_a_comment_starts_at_the_start_or_after_a_space(self):
        """Cut at any other `#`, an entry would lend the folder above what it names."""
        self.settings_boxes()
        self.paths("a/#one", "a/b#two", "a/b", "a/c")
        self.general.with_name("srt.domains").write_text("one.example # why\n#two.example\n")
        self.assertEqual(self.lent("~/a/#one", "~/a/b#two", "#~/a/b", " # ~/a/b"), ("", ["a/#one", "a/b#two"]))
        self.assertEqual(self.told()[1], ["one.example"])
        self.assertEqual(self.lent("~/a/b # why", "~/a/c\t#why # not"), ("", ["a/b", "a/c"]))
        said, read = self.lent("~/a/#gone")
        self.assertEqual(read, [])
        self.assertIn("there is no ~/a/#gone: ", said)

    def test_a_pattern_lends_each_of_its_matches(self):
        self.settings_boxes()
        self.paths("a/tools/one", "a/tools/one more", "a/tools/two", "a/tools/.hidden", "a/tools/.hid", "a/one/deep/x", "a/two/deep/x")
        (self.home / "a/tools/other").touch()
        tools = [f"a/tools/{x}" for x in ("one", "one more", "other", "two")]
        for entry, read in {
            "~/a/tools/*": tools, f"{self.home}/a/tools/*": tools, "~/a//tools/../tools/*": tools, "~/a/tools/**": tools,
            "~/a/tools/one*": tools[:2], "~/a/tools/one ?ore": tools[1:2], "~/a/tools/[no]*": tools[:3],
            "~/a/tools/*/": [x for x in tools if x != "a/tools/other"],        # folders only
            "~/a/tools/.h*": ["a/tools/.hid", "a/tools/.hidden"], "~/a/tools/.*": ["a/tools/.hid", "a/tools/.hidden"],
            "~/a/*/deep/x": ["a/one/deep/x", "a/two/deep/x"],
        }.items():
            with self.subTest(entry):
                self.assertEqual(self.lent(entry), ("", read))
        with self.subTest("whatever the shell of the owner exports"):
            self.env |= {"BASHOPTS": "dotglob:extglob:failglob:globstar:nocaseglob", "GLOBIGNORE": "*two", "SHELLOPTS": "noglob"}
            self.assertEqual(self.lent("~/a/tools/*"), ("", tools))
            for entry in ("~/a/**/x", "~/a/tools/@(one|two)*", "~/a/tools/{one,two}*", "~/a/tools/ONE*"):
                said, read = self.lent(entry)
                self.assertEqual(read, [])
                self.assertIn(f"there is no {entry}: the box opens without it\n", said)

    def test_a_name_with_brackets_is_taken_as_written(self):
        self.settings_boxes()
        self.paths("a/lent [1]", "a/lent 1", "a/*", "a/b")
        (self.home / "a/dead [1]").symlink_to("/nowhere")
        self.paths("a/dead 1")
        self.assertEqual(self.lent("~/a/lent [1]"), ("", ["a/lent [1]"]))
        self.assertEqual(self.lent("~/a/*"), ("", ["a/*"]))
        said, read = self.lent("~/a/dead [1]")
        self.assertEqual(read, [])
        self.assertIn("there is no ~/a/dead [1]: the box opens without it\n", said)
        shutil.rmtree(self.home / "a/lent [1]")
        self.assertEqual(self.lent("~/a/lent [1]"), ("", ["a/lent 1"]))

    def test_what_is_missing_is_an_error_in_the_project_and_a_warning_in_general(self):
        self.settings_boxes()
        self.paths("a/b", "a/dead")
        (self.home / "a/dead/file").unlink()
        (self.home / "a/dead/link").symlink_to("/nowhere")
        for entry in ("~/a/nowhere", "/nowhere/at all", "~/a/x*", "~/nowhere/*", "~/a/b[", "~/a/dead/*", "~/a/dead/link"):
            with self.subTest(entry):
                self.settings = self.general
                said, read = self.lent(entry, "~/a/b")
                self.assertIn(f"agent-box: {self.general}: there is no {entry}: the box opens without it\n", said)
                self.assertEqual(read, ["a/b"])
                self.settings = self.project
                said = self.refused("~/a/b", entry)
                self.assertIn(f"agent-box: {self.project}: there is no {entry}\n", said)
                self.assertEqual("/a/dead/link' is left out: a link to nothing\n" in said, entry == "~/a/dead/*")
                self.assertNotIn("the box opens", said)
                self.project.unlink()

    def test_a_match_that_cannot_be_lent_is_left_out_with_a_warning(self):
        self.settings_boxes()
        self.paths("a/b", "a/c", "a/line\nbreak", "a/c\n", "a/t\tab", "x/y", "x/y\n", "x/y\nz")
        for name, target in {"link": "/nowhere", "end": "x/y\n", "middle": "x/y\nz", "its\tname": "x/y"}.items():
            (self.home / "a" / name).symlink_to(self.home / target)
        for self.settings in (self.general, self.project):
            with self.subTest(self.settings):
                said, read = self.lent("~/a/*")
                self.assertEqual(read, ["a/b", "a/c"])
                self.assertNotIn(f"{self.home}/x", (self.box.parent / "srt.json").read_text())
                self.assertIn(f"agent-box: {self.settings}: ~/a/*: '{self.home}/a/link' is left out: a link to nothing\n", said)
                for name in ("$'{}/a/line\\nbreak'", "$'{}/a/c\\n'", "$'{}/a/t\\tab'", "$'{}/a/its\\tname'", "'{}/a/end'", "'{}/a/middle'"):
                    self.assertIn(f"~/a/*: {name.format(self.home)} is left out: a tab or a line break in its name", said)
                self.assertEqual(len(said.splitlines()), 7)
                for entry in ("~/a/t\tab", "~/a/its\tname", "~/a/end", "~/a/middle"):
                    self.assertIn(f"agent-box: {self.settings}: {entry} cannot be lent: a tab or a line break in its name",
                                  self.refused("~/a/b", entry))

    def test_a_pattern_cannot_show_the_home_folder_nor_the_login(self):
        self.settings_boxes()
        self.paths("a/b", ".claude", "links", "up", "top")
        (self.home / ".claude/.credentials.json").write_text(json.dumps({"claudeAiOauth": login("one", LATER)}))
        (self.home / "links/claude").symlink_to(self.home / ".claude")
        (self.home / "up/home").symlink_to(self.home)
        (self.home / "top/root").symlink_to("/")
        top = "has a wildcard right in your home folder, or above it"
        entries = {
            "~/links/*": f"({self.home}/links/claude) would show your login",
            "~/up/*": f"({self.home}/up/home) would show your whole home folder", "~/*": top, "/*": top,
            "~/.claude/.c*": f"({self.home}/.claude/.credentials.json) would show your login",
            "~/top/r*": f"({self.home}/top/root) would show your whole home folder",
            "~/*/": top, "~/*/.": top, "~/a/../*": top, "~/.no*": top, "~/up/home/*": top, "~/up/*/a*": top,
            f"{self.tmp}/*": top, f"{self.tmp}/ho*/a": top, f"{self.tmp}/*/a/b": top, "/*/x": top, "~/*/b": top, "~/*/*": top,
            "~/.*/*": top, "~/?/b/fil*": top, "~/*/no/such": top, "~/up/*/a": top,
        }
        for self.settings, tried in ((self.general, entries), (self.project, list(entries)[:4])):
            for entry in tried:
                with self.subTest(entry, file=self.settings):
                    self.assertIn(f"agent-box: {self.settings}: {entry} {entries[entry]}", self.refused("~/a/b", entry))

    def test_an_entry_starts_at_the_root_or_at_the_home_folder(self):
        self.settings_boxes()
        self.paths("a/b")
        entries = ("a/b", "*", "./a", "../a", "README.md", "~", "~owner/a", "$HOME/a", '"~/a/b"')
        for self.settings, tried in ((self.general, entries), (self.project, entries[:2])):
            for entry in tried:
                with self.subTest(entry, file=self.settings):
                    self.assertIn(f"agent-box: {self.settings}: {entry} has to start with / or ~/\n", self.refused("~/a/b", entry))

    def test_nothing_that_an_entry_says_runs(self):
        self.settings_boxes()
        names = ["a/$(touch ran)", "a/`touch ran`", "a/$HOME", "a/;touch ran;", "a/$((1+1))"]
        self.paths(*names)
        self.assertEqual(self.lent(*[f"~/{x}" for x in names]), ("", sorted(names)))
        self.assertEqual(self.lent(*[f"~/{x}*" for x in names]), ("", sorted(names)))
        self.assertEqual(self.lent(*[f"~/{x[:-1]}?" for x in names]), ("", sorted(names)))
        said, read = self.lent("~/a/*$(touch ran)*`touch ran`*", "~/$(touch ran)")
        self.assertEqual((read, said.count("there is no ")), ([], 2))
        self.assertEqual(list(self.tmp.rglob("ran")), [])

    def test_the_current_folder_does_not_change_what_is_lent(self):
        self.settings_boxes()
        self.paths("a/one", "a/two")
        self.assertEqual(self.lent("~/a/*"), ("", ["a/one", "a/two"]))
        elsewhere = self.clone / "sub"
        for name in ("a/three", "~/a/four"):
            (elsewhere / name).mkdir(parents=True)
        r = self.run_box("open", "srt", "--", "true", cwd=elsewhere)
        self.assertEqual((r.returncode, r.stderr), (0, ""))
        self.assertEqual(self.told()[0], ["a/one", "a/two"])

    def test_the_hint_to_resume_needs_a_box_that_started(self):
        lend = self.open_boxes()
        self.fake("claude", "exit 0")
        r = self.run_box("open", "srt")
        self.assertIn(HINT.replace("podman", "srt"), r.stderr)
        lend.write_text("~/nowhere\n")
        r = self.run_box("open", "srt")
        self.assertEqual(r.returncode, 1)
        self.assertIn("there is no ~/nowhere", r.stderr)
        self.assertNotIn("--resume", r.stderr)

    def test_a_box_is_open_once(self):
        self.claude()
        self.fake("podman", '[ "$1" = run ] || exit 0\ntouch "$HOME/open"\n'
                            'for _ in {1..400}; do [ ! -e "$HOME/close" ] || exit 0; sleep 0.05; done')
        first = subprocess.Popen([str(COMMAND), "open", "podman"], cwd=self.clone, env=self.env, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(200):
                if (self.home / "open").exists():
                    break
                try:
                    first.wait(0.05)
                except subprocess.TimeoutExpired:
                    pass
            self.assertIn("already open", self.run_box("open", "podman").stderr)
        finally:
            (self.home / "close").touch()
            first.wait(10)

    def test_what_git_leaves_running_does_not_keep_the_locks(self):
        """As the daemon of `credential.helper=cache` does: it goes on for minutes after git has ended."""
        self.claude()
        self.fake("podman", "exit 0")
        self.fake("linger", 'sleep 60 < /dev/null > /dev/null 2>&1 &\necho "$!" >> "$HOME/lingering"')
        lingering = self.home / "lingering"
        lingering.touch()
        self.addCleanup(lambda: [os.kill(int(pid), 9) for pid in lingering.read_text().split()])
        self.fake("reach", 'linger; cd "$HOME/../srv"; exec bash -c "$2"')     # instead of ssh: for `ls-remote` and `fetch`
        hooks = self.home / "hooks"
        hooks.mkdir()
        (hooks / "post-checkout").symlink_to(self.bin / "linger")              # for `clone`
        self.git(self.home, "config", "--global", "core.hooksPath", str(hooks))
        self.git(self.clone, "config", "core.sshCommand", "reach")
        self.git(self.clone, "config", "ssh.variant", "simple")
        self.git(self.clone, "remote", "set-url", "origin", "host:owner/project.git")
        r = self.run_box("open", "podman")
        self.assertEqual(r.returncode, 0, r.stderr)
        pids = [int(pid) for pid in lingering.read_text().split()]
        self.assertEqual(len(pids), 3)
        for pid in pids:
            os.kill(pid, 0)      # still there: otherwise the locks would be free anyway
        for lock in ("mirror.lock", "podman/lock"):
            with self.subTest(lock):
                [lock] = self.boxes.rglob(lock)
                self.assertEqual(subprocess.run(["flock", "-n", lock, "true"]).returncode, 0, "still held")

    def running(self, name):
        """The processes of this test with `name` in their command line."""
        found = []
        for proc in Path("/proc").glob("[0-9]*"):
            with suppress(OSError):      # it ended meanwhile
                line = os.fsdecode((proc / "cmdline").read_bytes())
                if name in line and str(self.tmp) in line:
                    found.append(int(proc.name))
        return found

    def kill_leftovers(self):
        def left():
            return self.running("/lib/bridge.py") + self.running("/bin/podman")
        for pid in left():
            with suppress(ProcessLookupError):
                os.kill(pid, 9)
        self.wait_for(lambda: not left())

    def wait_for(self, done, seconds=5):
        """Whether it is so within that time."""
        end = time.monotonic() + seconds
        while not done() and time.monotonic() < end:
            time.sleep(0.05)
        return done()

    def test_a_killed_command_leaves_the_box_open_only_while_it_lives(self):
        """After a `kill -9` no trap runs: what is left of the box keeps the lock, and the bridge is not part of it."""
        self.claude()
        self.fake("podman", '[ "$1" = run ] || exit 0\ntouch "$HOME/open"\n'
                            'for _ in {1..400}; do [ ! -e "$HOME/close" ] || exit 0; sleep 0.05; done')
        self.addCleanup(self.kill_leftovers)
        first = subprocess.Popen([str(COMMAND), "open", "podman"], cwd=self.clone, env=self.env, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(first.wait)
        self.addCleanup(first.kill)
        self.assertTrue(self.wait_for((self.home / "open").exists), "the box did not open")
        self.assertTrue(self.running("/lib/bridge.py"))
        first.kill()
        first.wait()
        ended = self.wait_for(lambda: not self.running("/lib/bridge.py"))     # first: it would hold the lock for the box
        with self.subTest("while the box lives"):
            self.assertTrue(self.running("/bin/podman"))
            self.assertIn("already open", self.run_box("open", "podman").stderr)
        (self.home / "close").touch()
        self.assertTrue(self.wait_for(lambda: not self.running("/bin/podman")), "the box did not close")
        with self.subTest("once it has ended"):
            r = self.run_box("open", "podman")
            self.assertEqual(r.returncode, 0, r.stderr)
        with self.subTest("the bridge"):
            self.assertTrue(ended, "still running")
            [log] = self.boxes.rglob("bridge.log")
            self.assertEqual(log.read_text().count("its agent-box was killed"), 1)

    def test_a_command_killed_before_its_bridge_looks_does_not_leave_it_running(self):
        """By then the bridge has another parent already, so the one it finds when it starts tells it nothing."""
        self.claude()
        self.fake("podman", "exit 0")
        self.addCleanup(self.kill_leftovers)
        # Its output goes to a file: writing to a pipe that nobody reads would end it too.
        self.fake("python3", 'kill -9 "$PPID"; export PATH=${PATH#*:}; exec python3 "$@" > "$HOME/out"')
        self.assertEqual(self.run_box("open", "podman").returncode, -9)
        self.assertTrue(self.wait_for(lambda: not self.running("/lib/bridge.py")), "still running")
        [log] = self.boxes.rglob("bridge.log")
        self.assertIn("not started by its agent-box", log.read_text())

    def test_a_box_never_opens_with_a_bridge_that_is_about_to_end(self):
        """With a `python3` that is a wrapper without `exec`, the parent of the bridge is the wrapper."""
        self.claude()
        self.fake("podman", '[ "$1" = run ] || exit 0\ntouch "$HOME/open"')
        self.addCleanup(self.kill_leftovers)
        self.fake("python3", 'export PATH=${PATH#*:}; python3 "$@"; exit')
        r = self.run_box("open", "podman")
        self.assertEqual(r.returncode, 1)
        self.assertIn("the bridge did not start: see ", r.stderr)
        self.assertNotIn("--resume", r.stderr)
        [log] = self.boxes.rglob("bridge.log")
        self.assertIn("not started by its agent-box", log.read_text())
        self.assertFalse((self.home / "open").exists())


@unittest.skipUnless(shutil.which("git-lfs") or os.environ.get("CI"), "needs git-lfs")
class LfsCase(CommandCase):
    """A project that keeps `*.bin` in Git LFS, and boxes that hide nothing. git-lfs is the real one, and it never needs
    the network: the remote is a folder."""

    RULES = "*.bin filter=lfs diff=lfs merge=lfs -text\n"

    def setUp(self):
        super().setUp()
        self.open_boxes()
        # Instead of the jail where `show` reads the clone, which other tests try: these are not skipped without it.
        self.fake("bwrap", 'until [ "$1" = git-upload-pack ]; do shift; done; exec "$@"')
        self.git(self.home, "lfs", "install", "--skip-repo")
        self.commit(self.clone, ".gitattributes", self.RULES, "rules")
        self.put(self.clone, "img/a.bin", b"first a", "a")
        self.put(self.clone, "img/a.bin", b"a\0a", "another a")
        self.put(self.clone, "img/b.bin", b"b\0b", "b")
        self.send()
        self.mirror = self.box.parent.parent / "mirror.git"

    def send(self):
        self.git(self.clone, "lfs", "push", "origin", "main")
        self.git(self.clone, "push", "-q", "origin", "main")

    def put(self, folder, name, data, message, **env):
        """Commit a file with what git is told in `env`: by default, as the owner."""
        path = folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        self.git(folder, "add", "--", name, **env)
        self.git(folder, "-c", "commit.gpgsign=false", "commit", "-q", "-m", message, **env)
        return self.git(folder, "rev-parse", "HEAD")

    def work(self, name, data, message="work"):
        """Commit a file in the box, as its Claude would."""
        return self.put(self.box, name, data, message, GIT_CONFIG_GLOBAL=str(self.box.parent / "gitconfig"))

    def inside(self, *args):
        return self.git(self.box, *args, GIT_CONFIG_GLOBAL=str(self.box.parent / "gitconfig"))

    def branch(self, name="fix/it"):
        """A new branch of the box, from main."""
        self.inside("switch", "-q", "-f", "-C", name, "origin/main")
        self.inside("clean", "-qfdx")

    @staticmethod
    def pointer(data):
        return b"version https://git-lfs.github.com/spec/v1\noid sha256:%s\nsize %d\n" % (
            hashlib.sha256(data).hexdigest().encode(), len(data))

    @staticmethod
    def stored(folder, data):
        """Where a clone, the mirror or the remote keeps the object with this content."""
        oid = hashlib.sha256(data).hexdigest()
        return (folder / ".git" if (folder / ".git").exists() else folder) / "lfs/objects" / oid[:2] / oid[2:4] / oid

    def open(self, *command, kind="srt", status=0, **env):
        r = self.run_box("open", kind, "--", *(command or ["true"]), **env)
        self.assertEqual(r.returncode, status, r.stderr)
        return r

    def broken_pull(self):
        """A git-lfs that cannot bring files to the box, until the test deletes it."""
        self.fake("git-lfs", f'[ "$1" != pull ] || exit 2\nexec {shutil.which("git-lfs")} "$@"')
        return self.bin / "git-lfs"

    def mark(self):
        path = self.box / ".git/lfs/agent-box"
        return path.read_text().strip() if path.exists() else None


class LfsOpen(LfsCase):
    def test_the_clone_of_the_host_takes_no_object(self):
        """Its git-lfs would link those of the mirror, and the box writes in its clone."""
        self.broken_pull()
        self.open(status=1)
        self.assertEqual((self.box / "img/a.bin").read_bytes(), self.pointer(b"a\0a"))
        self.assertEqual([p for p in (self.box / ".git/lfs").rglob("*") if p.is_file()], [self.box / ".git/lfs/agent-box"])

    @unittest.skipUnless(bwrap_works() or os.environ.get("CI"), "bwrap cannot make a box here")
    def test_a_box_shares_no_object_with_the_mirror(self):
        """In a real box the mirror is another mount, so git-lfs cannot link its objects either."""
        srt = (self.bin / "srt").resolve()
        srt.write_text(f'#!/usr/bin/env bash\nexec {shutil.which("bwrap")} --dev-bind / / --ro-bind "{self.mirror}" "{self.mirror}" bash -c "$4"\n')
        self.open()
        for data in (b"a\0a", b"b\0b"):
            self.assertEqual(self.stored(self.box, data).stat().st_nlink, 1)
            self.assertNotEqual(self.stored(self.box, data).stat().st_ino, self.stored(self.mirror, data).stat().st_ino)

    def test_the_box_has_the_files_and_commits_pointers(self):
        for kind in ("srt", "podman"):
            with self.subTest(kind):
                self.box = self.box.parent.parent / kind / "project"
                self.open(kind=kind)
                self.assertEqual((self.box / "img/a.bin").read_bytes(), b"a\0a")
                self.assertEqual((self.box / "img/b.bin").read_bytes(), b"b\0b")
                self.assertEqual(self.inside("status", "--porcelain"), "")
                self.assertEqual(self.mark(), "done")
        with self.subTest("a change goes into git as a pointer"):
            self.work("img/a.bin", b"new\0")
            self.assertEqual(self.inside("show", "HEAD:img/a.bin").encode() + b"\n", self.pointer(b"new\0"))
        with self.subTest("a file that the box deleted does not come back"):
            (self.box / "img/b.bin").unlink()
            self.open(kind="podman")
            self.assertFalse((self.box / "img/b.bin").exists())
        with self.subTest("a commit whose object the mirror never had"):
            self.inside("switch", "-q", "-f", "--detach", "origin/main~2")
            self.assertEqual((self.box / "img/a.bin").read_bytes(), self.pointer(b"first a"))

    def test_the_mirror_is_filled_from_the_clone_and_only_with_what_main_has(self):
        self.open()
        kept = sorted(p.name for p in (self.mirror / "lfs/objects").rglob("*") if p.is_file())
        self.assertEqual(kept, sorted(hashlib.sha256(x).hexdigest() for x in (b"a\0a", b"b\0b")))
        self.assertEqual(self.stored(self.mirror, b"a\0a").stat().st_ino, self.stored(self.clone, b"a\0a").stat().st_ino)
        self.assertEqual(list((self.mirror / "lfs/tmp").glob("agent-box-*")), [])

    def test_a_clone_on_another_disk_gives_a_copy(self):
        given = self.tmp / "given"
        with mock.patch("os.link", side_effect=OSError(errno.EXDEV, "another disk")):
            lfs.keep(given / "objects", hashlib.sha256(b"a\0a").hexdigest(),
                     lambda draft: lfs.link(self.stored(self.clone, b"a\0a"), draft))
        [copy] = [p for p in (given / "objects").rglob("*") if p.is_file()]
        self.assertEqual((copy.read_bytes(), copy.stat().st_nlink), (b"a\0a", 1))

    def test_an_object_that_the_owner_lacks_stops_before_the_clone(self):
        mine = self.stored(self.clone, b"a\0a")
        mine.chmod(0o644)
        for what, spoil, said in (("lost", mine.unlink, "such as that of img/a.bin\n"),
                                  ("damaged", lambda: mine.write_bytes(b"a\0b"), f"delete its damaged object first: {mine}")):
            with self.subTest(what):
                spoil()
                r = self.open(status=1)
                self.assertIn("your clone lacks 1 Git LFS object(s) of main", r.stderr)
                self.assertIn(said, r.stderr)
                self.assertIn("git fetch origin && git lfs fetch -I '' -X '' origin origin/main\n", r.stderr)
                self.assertFalse(self.box.exists())
                self.assertFalse(self.stored(self.mirror, b"a\0a").exists())
                self.assertEqual(list((self.mirror / "lfs").glob("tmp/agent-box-*")), [])
        mine.unlink()
        with self.subTest("the command brings also what the settings of the owner leave out"):
            self.git(self.clone, "config", "lfs.fetchexclude", "img")
            self.git(self.clone, "config", "lfs.fetchinclude", "docs")
            command = self.open(status=1).stderr.strip().split("open the box again: ")[1]
            subprocess.run(["bash", "-c", command], cwd=self.clone, env=self.env, capture_output=True, check=True)
            self.open()
            self.assertEqual((self.box / "img/a.bin").read_bytes(), b"a\0a")

    def test_an_object_that_is_also_text_is_still_needed(self):
        """The list has the path that is text first."""
        self.put(self.clone, "docs/pointer.txt", self.pointer(b"b\0b"), "a fixture")
        self.git(self.clone, "push", "-q", "--no-verify", "origin", "main")
        self.stored(self.clone, b"b\0b").unlink()
        self.assertIn("lacks 1 Git LFS object(s) of main, such as that of img/b.bin\n", self.open(status=1).stderr)
        self.assertFalse(self.box.exists())

    def test_a_list_of_files_that_fails_stops_before_the_clone(self):
        self.fake("git-lfs", f'[ "$1" != ls-files ] || exit 2\nexec {shutil.which("git-lfs")} "$@"')
        self.assertIn("git lfs cannot list the files of main", self.open(status=1).stderr)
        self.assertFalse(self.box.exists())

    def test_a_clone_that_is_not_whole_is_made_again(self):
        def aside():
            return {p for p in self.box.parent.iterdir() if p.name.startswith("project.old.")}
        self.box.mkdir(parents=True)
        self.assertEqual(self.open().stderr.count("was not whole"), 0)       # an empty folder is just used
        with self.subTest("a clone that failed in an earlier version"):
            (self.box / ".git/index").unlink()
            (self.box / "notes").write_text("mine")
            r = self.open()
            [old] = aside()
            self.assertIn(f"what was there is now in {old}\n", r.stderr)
            self.assertEqual((old / "notes").read_text(), "mine")
            self.assertEqual((self.box / "img/a.bin").read_bytes(), b"a\0a")
        with self.subTest("a box that lost its .git"):
            shutil.rmtree(self.box / ".git")
            (self.box / "notes").write_text("more")
            self.open()
            [new] = aside() - {old}
            self.assertEqual(((new / "notes").read_text(), (old / "notes").read_text()), ("more", "mine"))
        with self.subTest("a clone that was cut"):
            shutil.rmtree(self.box)
            (self.box.parent / "project.new/.git").mkdir(parents=True)
            self.open()
            self.assertEqual((self.box / "img/a.bin").read_bytes(), b"a\0a")
            self.assertFalse((self.box.parent / "project.new").exists())
        with self.subTest("a good one stays, on any branch"):
            self.work("c.txt", b"c")
            self.inside("switch", "-q", "--orphan", "other")
            before = aside()
            self.assertEqual(self.open().stderr, "")
            self.assertEqual(aside(), before)
            self.assertEqual(self.inside("branch", "--show-current"), "other")

    def test_a_pull_that_fails(self):
        broken = self.broken_pull()
        with self.subTest("in a new clone"):
            for _ in range(2):
                self.assertIn("did not come from the mirror", self.open("touch", "ran", status=1).stderr)
                self.assertEqual(self.mark(), "new")
                self.assertFalse((self.box / "ran").exists())
        with self.subTest("in a clone of an earlier version"):
            (self.box / ".git/lfs/agent-box").unlink()
            r = self.open("touch", "ran")
            self.assertIn("stay as pointers in the clone of the box: to try again from inside, git lfs pull\n", r.stderr)
            self.assertTrue((self.box / "ran").exists())
            self.assertEqual((self.box / "img/a.bin").read_bytes(), self.pointer(b"a\0a"))
        broken.unlink()
        with self.subTest("which is not tried again: it would bring back what the box deleted"):
            (self.box / "img/b.bin").unlink()
            self.assertEqual(self.open().stderr, "")
            self.assertFalse((self.box / "img/b.bin").exists())
        with self.subTest("but from inside"):
            self.open("git", "lfs", "pull")
            self.assertEqual((self.box / "img/a.bin").read_bytes(), b"a\0a")

    def test_a_new_clone_whose_pull_failed_tries_again(self):
        broken = self.broken_pull()
        self.open(status=1)
        broken.unlink()
        self.open()
        self.assertEqual((self.mark(), (self.box / "img/a.bin").read_bytes()), ("done", b"a\0a"))

    def test_git_reads_a_rule_up_to_a_nul(self):
        self.commit(self.clone, ".gitattributes", "*.bin filter=lfs\0x\n", "rules")
        self.git(self.clone, "push", "-q", "--no-verify", "origin", "main")
        self.open()
        self.assertEqual((self.box / "img/a.bin").read_bytes(), b"a\0a")

    def test_a_rule_can_have_any_byte(self):
        """In a UTF-8 locale, as that of these tests, the line is not text for a pattern."""
        self.assertEqual(self.env["LC_ALL"], "C.UTF-8")
        self.put(self.clone, ".gitattributes", b"\xff*.bin filter=lfs\n", "rules")
        self.put(self.clone, os.fsdecode(b"\xff.bin"), b"x\0x", "a name that is not UTF-8")
        self.send()
        self.open()
        self.assertEqual(self.mark(), "done")
        self.assertEqual((self.box / os.fsdecode(b"\xff.bin")).read_bytes(), b"x\0x")

    def test_the_task_and_its_answer_do_not_mix_with_the_files(self):
        self.fake("git-lfs", f'[ "$1" != pull ] || {{ cat; echo "Downloading"; }}\nexec {shutil.which("git-lfs")} "$@"')
        r = subprocess.run([str(COMMAND), "open", "srt", "--", "cat"], cwd=self.clone, env=self.env, input="the task\n",
                           capture_output=True, text=True, timeout=60)
        self.assertEqual((r.returncode, r.stdout), (0, "the task\n"), r.stderr)
        self.assertEqual((self.box / "img/a.bin").read_bytes(), b"a\0a")

    def test_the_mirror_wins_over_the_settings_of_the_project(self):
        """And its address holds what a URL has to encode."""
        self.env["XDG_STATE_HOME"] = str(self.tmp / "a b%20#c")
        self.box = self.tmp / "a b%20#c/agent-box" / self.box.relative_to(self.boxes)
        self.commit(self.clone, ".lfsconfig", "[lfs]\n\turl = https://lfs.invalid/x\n", "another server")
        self.git(self.clone, "push", "-q", "--no-verify", "origin", "main")
        self.open()
        self.assertEqual((self.box / "img/a.bin").read_bytes(), b"a\0a")
        url = self.inside("config", "lfs.url")
        self.assertEqual(url, (self.box.parent.parent / "mirror.git").as_uri())
        self.put(self.clone, "img/c.bin", b"c\0c", "c")      # later files come by themselves
        self.git(self.clone, "push", "-q", "--no-verify", "origin", "main")
        self.open()
        self.inside("fetch", "-q")
        self.inside("switch", "-q", "-c", "fix/it", "origin/main")
        self.assertEqual((self.box / "img/c.bin").read_bytes(), b"c\0c")

    def test_a_box_without_git_lfs_says_what_to_do(self):
        self.open()
        tools = self.tmp / "tools"
        tools.mkdir()
        for name in ("bash", "cat", "cp", "find", "git", "ln", "mkdir", "readlink", "rm", "xargs"):
            (tools / name).symlink_to(shutil.which(name))
        for box, said in (("podman-1", "add it to the Containerfile, then agent-box build"), ("srt-1", "lend it in srt.read")):
            with self.subTest(box):
                r = subprocess.run([shutil.which("bash"), str(PLUGIN / "box/enter.sh"), "echo", "ran"], cwd=self.box, text=True,
                                   env={"PATH": str(tools), "HOME": str(self.box.parent / "home"), "AGENT_BOX": box, "AGENT_BOX_LINKS": "",
                                        "AGENT_BOX_FOLDER": str(self.box.parent), "AGENT_BOX_LFS": "file:///x"}, capture_output=True)
                self.assertEqual((r.returncode, r.stdout), (1, ""))
                self.assertIn(said, r.stderr)

    def test_the_claude_inside_is_told_and_check_looks_at_the_mirror(self):
        srt = (self.bin / "srt").resolve()
        real = srt.read_text()
        srt.write_text(f'#!/usr/bin/env bash\nprintf %s "$4" > "{self.tmp}/line"\n')
        self.run_box("open", "srt")
        self.assertIn("Git", (self.tmp / "line").read_text())
        self.assertIn("LFS", (self.tmp / "line").read_text())
        srt.write_text(real)
        self.assertIn("ok  yes  Git LFS files from the mirror\n", self.run_box("check", "srt").stdout)

    def test_git_has_to_know_the_attributes_of_a_commit(self):
        self.fake("git", f'[ "$1" != version ] || {{ echo "git version 2.39.5"; exit; }}\nexec {shutil.which("git")} "$@"')
        self.assertIn("needs git 2.40 or newer", self.open(status=1).stderr)


class LfsShow(LfsCase):
    def setUp(self):
        super().setUp()
        self.open()
        self.branch()

    def lines(self, **env):
        """What `show` says of Git LFS: the lines of the list, and the `!!`."""
        r = self.run_box("show", "srt", "fix/it", **env)
        self.assertEqual(r.returncode, 0, r.stderr)
        out = r.stdout.split("== Diff\n")[0].splitlines()
        start = next((i for i, x in enumerate(out) if x.startswith("== Git LFS")), len(out))
        return ([x for x in out[start:] if not x.startswith("!!")], [x for x in out if x.startswith("!! Git LFS")])

    def test_new_and_changed_files_are_listed_and_their_objects_taken(self):
        self.work("img/a.bin", b"on the way")
        self.work("img/a.bin", b"last" * 512)
        self.work("img/c\nd.bin", b"c" * 1500)
        self.work("img/copy.bin", b"b\0b")       # what main has already in another place
        self.work("img/empty.bin", b"")
        self.work("notes.txt", b"not of Git LFS")
        listed, marked = self.lines()
        self.assertEqual(marked, [])
        self.assertEqual(listed, ["== Git LFS: 3 object(s) to send, 3.5 KiB",
                                  "changed       10 B  img/a.bin (not in the last commit)",
                                  "changed    2.0 KiB  img/a.bin",
                                  "new        1.5 KiB  img/c?d.bin",
                                  "new            3 B  img/copy.bin (its object is out already)"])
        for data in (b"on the way", b"last" * 512, b"c" * 1500):
            taken = self.stored(self.mirror, data)
            self.assertEqual((taken.read_bytes(), taken.stat().st_nlink), (data, 1))
        self.assertEqual(self.lines(), (listed, []))      # again, with the objects there

    def test_a_branch_without_such_files_says_nothing(self):
        self.work("notes.txt", b"not of Git LFS")
        self.assertEqual(self.lines(), ([], []))

    def test_a_file_that_is_not_a_pointer(self):
        """The box can change the rules, or skip the filter."""
        bare = {"GIT_CONFIG_GLOBAL": "/dev/null", "GIT_AUTHOR_NAME": "x", "GIT_AUTHOR_EMAIL": "x@x", "GIT_COMMITTER_NAME": "x",
                "GIT_COMMITTER_EMAIL": "x@x"}      # git without any filter
        pointer = self.pointer(b"x").decode()
        cases = {
            "without the filter": lambda: self.put(self.box, "img/a.bin", b"raw\0", "raw", **bare),
            "the rules changed": lambda: (self.work(".gitattributes", b"*.bin -filter\n"), self.work("img/a.bin", b"raw\0")),
            "the rules deleted": lambda: (self.inside("rm", "-q", ".gitattributes"), self.work("img/a.bin", b"raw\0")),
            "a README there": lambda: self.put(self.box, "img/a.bin", (self.box / "README.md").read_bytes(), "copy", **bare),
            "a pointer that git-lfs does not write": lambda: self.put(self.box, "img/a.bin", f"{pointer}x".encode(), "long", **bare),
            "a rule in one commit alone": lambda: (
                self.put(self.box, "sub/.gitattributes", b"*.raw filter=lfs\n", "rule", **bare),
                self.put(self.box, "sub/x.raw", b"raw\0", "raw", **bare), self.inside("rm", "-q", "-rf", "sub"),
                self.inside("-c", "commit.gpgsign=false", "commit", "-q", "-m", "back")),
        }
        for what, make in cases.items():
            with self.subTest(what):
                self.branch()
                make()
                _, marked = self.lines()
                path = "sub/x.raw" if "alone" in what else "img/a.bin"
                self.assertRegex(marked[-1], rf"^!! Git LFS, and publish will refuse it: {path} is not a pointer in [0-9a-f]{{9}}: ")

    def test_a_file_that_went_in_whole_before_its_rule(self):
        self.work("pic.jpg", b"raw\0")
        self.work("empty.jpg", b"")
        tip = self.work(".gitattributes", (self.RULES + "*.jpg filter=lfs\n").encode())
        _, marked = self.lines()
        self.assertEqual(len(marked), 1)
        self.assertRegex(marked[0], "^!! Git LFS, and publish will refuse it: pic.jpg is not a pointer in [0-9a-f]{9}: ")
        self.assertEqual(self.publish(tip).returncode, 1)
        with self.subTest("until a later commit makes it a pointer"):
            self.inside("add", "--renormalize", "pic.jpg")
            self.inside("-c", "commit.gpgsign=false", "commit", "-q", "-m", "pointer")
            self.assertEqual(self.lines(), (["== Git LFS: 1 object(s) to send, 4 B", "new            4 B  pic.jpg"], []))
            self.assertEqual(self.publish(self.inside("rev-parse", "HEAD"), "--title", "Pictures").returncode, 0)

    def test_a_pointer_that_is_text_in_main_is_not_out(self):
        self.put(self.clone, "docs/pointer.txt", self.pointer(b"new\0"), "a fixture")
        self.git(self.clone, "push", "-q", "--no-verify", "origin", "main")
        self.assertEqual(self.open().stderr, "")      # and nobody has its object
        self.inside("fetch", "-q")
        self.branch()
        self.assertEqual((self.box / "docs/pointer.txt").read_bytes(), self.pointer(b"new\0"))
        tip = self.work("img/c.bin", b"new\0")
        self.assertEqual(self.lines(), (["== Git LFS: 1 object(s) to send, 4 B", "new            4 B  img/c.bin"], []))
        self.assertEqual(self.publish(tip).returncode, 0)
        self.assertEqual(self.stored(self.remote, b"new\0").read_bytes(), b"new\0")

    def test_an_object_that_cannot_be_taken(self):
        data = b"new\0"
        secret = self.tmp / "secret"
        secret.write_bytes(data)
        folders = [self.box / ".git/lfs", self.box / ".git/lfs/objects", self.stored(self.box, data).parent.parent,
                   self.stored(self.box, data).parent]

        def linked(folder):
            folder.rename(self.tmp / "moved")
            folder.symlink_to(self.tmp / "moved")
        cases = {
            "absent": (lambda mine: mine.unlink(), "its object is not in the box"),
            "of another size": (lambda mine: mine.write_bytes(data * 2), "its object has 8 bytes, and the pointer says 4"),
            "with another content": (lambda mine: mine.write_bytes(b"wen\0"), "its object has another content"),
            "a link": (lambda mine: (mine.unlink(), mine.symlink_to(secret)), "its object is behind a link"),
            "a pipe": (lambda mine: (mine.unlink(), os.mkfifo(mine)), "its object is not a normal file"),
            "a folder": (lambda mine: (mine.unlink(), mine.mkdir()), "its object is not a normal file"),
            **{f"behind a link, {i}": (lambda mine, folder=folder: linked(folder), "its object is behind a link")
               for i, folder in enumerate(folders)},
        }
        self.work("img/a.bin", data)
        self.stored(self.box, data).chmod(0o644)
        shutil.copytree(self.box / ".git/lfs", self.tmp / "good")
        for what, (spoil, said) in cases.items():
            with self.subTest(what):
                spoil(self.stored(self.box, data))
                why = lfs.take(str(self.box.parent), "project", self.mirror / "lfs/objects", hashlib.sha256(data).hexdigest(), len(data))
                self.assertTrue(why.startswith(said), why)
                self.assertFalse(self.stored(self.mirror, data).exists())
                self.assertEqual(list((self.mirror / "lfs/tmp").glob("agent-box-*")), [])
                path = self.box / ".git/lfs"
                path.unlink() if path.is_symlink() else shutil.rmtree(path)
                shutil.rmtree(self.tmp / "moved", ignore_errors=True)
                shutil.copytree(self.tmp / "good", path)
        self.stored(self.box, data).write_bytes(b"wen\0")
        self.assertEqual(self.lines()[1], ["!! Git LFS, and publish will refuse it: img/a.bin: its object has another content"])

    def test_a_limit_stops_the_copy(self):
        self.work("img/c.bin", b"c" * (1 << 20))
        self.work("img/d.bin", b"d")
        self.work("img/e.bin", b"d")       # the same object, which counts once
        for env, stopped in (({"AGENT_BOX_LFS_FILES": "1"}, True), ({"AGENT_BOX_LFS_MIB": "1"}, True),
                             ({"AGENT_BOX_LFS_FILES": "2", "AGENT_BOX_LFS_MIB": "2"}, False)):
            with self.subTest(env):
                _, marked = self.lines(**env)
                self.assertEqual(["object(s), 1.0 MiB, are more than" in x for x in marked], [True] * stopped)
                self.assertEqual(self.stored(self.mirror, b"d").exists(), not stopped)

    def test_a_limit_is_a_whole_number(self):
        for value in ("", "-1", "1.5", "many", "1\n"):
            with self.subTest(value), mock.patch.dict(os.environ, LIMIT=value), self.assertRaises(lfs.Refused):
                lfs.limit("LIMIT")
        self.work("img/c.bin", b"c")
        for name in ("AGENT_BOX_LFS_FILES", "AGENT_BOX_LFS_MIB"):
            with self.subTest(name):
                r = self.run_box("show", "srt", "fix/it", **{name: "1.5"})
                self.assertEqual((r.returncode, r.stdout), (1, ""))
                self.assertIn(f"{name} has to be a whole number\n", r.stderr)

    def test_a_link_in_a_path_of_git_lfs_is_not_an_error(self):
        (self.box / "img/link.bin").symlink_to("a.bin")
        self.inside("add", "img/link.bin")
        self.work("img/c.bin", b"c")
        listed, marked = self.lines()
        self.assertEqual((len(listed), marked), (2, []))

    def test_what_changes_where_git_lfs_goes_deserves_a_look(self):
        self.work(".lfsconfig", b"[lfs]\n\turl = https://example.com/\n")
        self.assertIn("in the CI: .lfsconfig\n", self.show())

    def test_a_pointer_that_no_rule_gives_to_git_lfs(self):
        self.work("docs/pointer.txt", self.pointer(b"x"))
        listed, marked = self.lines()
        self.assertEqual(listed, [])
        self.assertEqual(len(marked), 1)
        self.assertIn("!! Git LFS: docs/pointer.txt is a pointer in ", marked[0])
        with self.subTest("until a later commit gives it"):
            self.work(".gitattributes", (self.RULES + "*.txt filter=lfs\n").encode())
            _, marked = self.lines()
            self.assertIn("docs/pointer.txt: its object is not in the box", marked[-1])

    def test_new_rules_reach_the_files_that_were_there(self):
        self.work(".gitattributes", b"*.md filter=lfs\nimg/b.bin filter=lfs\n")
        _, marked = self.lines()
        self.assertEqual(marked, [
            "!! Git LFS: by the .gitattributes of the branch, 1 file(s) are now of Git LFS, and are not pointers, such as README.md",
            "!! Git LFS: by the .gitattributes of the branch, 1 file(s) are not of Git LFS any more, and are pointers: "
            "they will be seen as text, such as img/a.bin"])


class LfsPublish(LfsCase):
    def setUp(self):
        super().setUp()
        self.open()
        self.branch()
        hook = self.remote / "hooks/pre-receive"      # as GitHub does: every object has to be there before its branch
        hook.write_text('#!/bin/bash\nwhile read -r _ new _; do for c in $(git rev-list "$new" --not --all); do\n'
                        '  for x in $(git grep -h "^oid sha256:" "$c" | cut -d: -f2); do\n'
                        '    [ -f "lfs/objects/${x:0:2}/${x:2:2}/$x" ] || { echo "no object $x"; exit 1; }\n'
                        'done; done; done\n')
        hook.chmod(0o755)

    def nothing_sent(self, *datas):
        self.assertEqual((self.pushed(), self.gh_calls()), ([], []))
        for data in datas:
            self.assertFalse(self.stored(self.remote, data).exists(), "sent")
            self.assertFalse(self.stored(self.clone, data).exists(), "copied")

    def test_the_objects_go_out_before_the_branch(self):
        self.work("img/a.bin", b"on the way")
        tip = self.work("img/a.bin", b"last\0")
        self.show()
        shutil.rmtree(self.box / ".git/lfs")      # it is not read any more
        with self.subTest("a dry run"):
            r = self.publish(tip, "--dry-run")
            self.assertEqual(r.returncode, 0, r.stderr)
            self.nothing_sent(b"on the way", b"last\0")
        with self.subTest("nothing goes when gh cannot see the project"):
            self.assertNotEqual(self.publish(tip, "--title", "Both", GH_FAILS="1").returncode, 0)
            self.nothing_sent(b"on the way", b"last\0")
        spoiled = self.stored(self.clone, b"last\0")
        spoiled.parent.mkdir(parents=True)
        spoiled.write_bytes(b"tsal\0")
        r = self.publish(tip, "--title", "Both")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("== Git LFS: 2 object(s) sent", r.stdout)
        self.assertEqual(len(self.pushed()), 2)
        for data in (b"on the way", b"last\0"):
            self.assertEqual(self.stored(self.remote, data).read_bytes(), data)
            self.assertEqual(self.stored(self.clone, data).read_bytes(), data)

    def test_a_push_of_objects_that_fails_stops_the_branch(self):
        tip = self.work("img/a.bin", b"new\0")
        self.show()
        self.fake("git-lfs", f'[ "$1" != push ] || exit 2\nexec {shutil.which("git-lfs")} "$@"')
        r = self.publish(tip)
        self.assertEqual(r.returncode, 1)
        self.assertIn("so the branch was not sent either", r.stderr)
        self.assertEqual((self.pushed(), self.gh_calls()), ([], []))

    def test_nothing_goes_out_with_what_show_marked(self):
        data = b"new\0"

        def spoiled():
            path = self.stored(self.mirror, data)
            path.chmod(0o644)
            path.write_bytes(b"wen\0")
        cases = {
            "not a pointer": (lambda: self.put(self.box, "img/a.bin", b"raw\0", "raw", GIT_CONFIG_GLOBAL="/dev/null", GIT_AUTHOR_NAME="x",
                                               GIT_AUTHOR_EMAIL="x@x", GIT_COMMITTER_NAME="x", GIT_COMMITTER_EMAIL="x@x"),
                              lambda: None, {}, "img/a.bin is not a pointer"),
            "no object": (lambda: self.work("img/a.bin", data), lambda: self.stored(self.mirror, data).unlink(), {}, "img/a.bin: show could not"),
            "a damaged object": (lambda: self.work("img/a.bin", data), spoiled, {}, "img/a.bin: show could not take its object"),
            "too many": (lambda: self.work("img/a.bin", data), lambda: None, {"AGENT_BOX_LFS_FILES": "0"}, "1 object(s), 4 B, are more than 0"),
        }
        for what, (make, spoil, env, said) in cases.items():
            self.branch()
            tip = make()
            self.show()
            spoil()
            for more in ((), ("--dry-run",)):
                with self.subTest(what, more=more):
                    r = self.publish(tip, *more, **env)
                    self.assertEqual((r.returncode, r.stdout), (1, ""))
                    self.assertIn(f"!! Git LFS: {said}", r.stderr)
                    self.nothing_sent(data)
        with self.subTest("and show takes a damaged object again"):
            spoiled()
            self.show()
            self.assertEqual(self.publish(tip).returncode, 0)
            self.assertEqual(self.stored(self.remote, data).read_bytes(), data)


class WithoutLfs(CommandCase):
    def test_nothing_changes(self):
        """Nor is git-lfs needed, nor a git that knows more. A comment that names the filter is not a rule, nor is a filter
        whose name only starts like it."""
        self.commit(self.clone, ".gitattributes", "# *.bin filter=lfs\n  # *.raw filter=lfs\n*.txt text\n"
                    "*.a filter=lfs/\n*.b filter=lfs,foo\n*.c filter=lfs+\n", "rules")
        self.git(self.clone, "push", "-q", "origin", "main")
        self.open_boxes()
        self.fake("bwrap", 'until [ "$1" = git-upload-pack ]; do shift; done; exec "$@"')
        self.fake("git-lfs", 'touch "$HOME/used"; exit 1')
        self.fake("git", f'[ "$1" != version ] || {{ echo "git version 2.30.0"; exit; }}\nexec {shutil.which("git")} "$@"')
        r = self.run_box("open", "srt", "--", "env")
        self.assertEqual((r.returncode, r.stderr), (0, ""))
        self.assertNotIn("LFS", r.stdout)
        self.assertEqual((self.box.parent / "gitconfig").read_text(),
                         "[user]\n\tname = Owner\n\temail = owner@example.com\n[init]\n\tdefaultBranch = main\n[branch]\n\tautoSetupMerge = false\n")
        self.assertFalse((self.box / ".git/lfs").exists())
        self.assertNotIn("LFS", self.run_box("check", "srt").stdout)
        self.git(self.box, "switch", "-q", "-c", "fix/it")
        tip = self.commit(self.box, "a.txt", "a\n", "a")
        self.assertNotIn("LFS", self.show())
        self.assertEqual(self.publish(tip).returncode, 0)
        self.assertEqual(len(self.pushed()), 1)
        self.assertEqual(list(self.tmp.rglob("used")), [])
        self.assertFalse(any((self.box.parent.parent / "mirror.git").glob("lfs")))

    @unittest.skipUnless(shutil.which("git-lfs") or os.environ.get("CI"), "needs git-lfs")
    def test_a_branch_can_bring_git_lfs(self):
        """Its rules are only in the branch, and the box has no filter until they are in main."""
        self.make_box()
        self.fake("bwrap", 'until [ "$1" = git-upload-pack ]; do shift; done; exec "$@"')
        self.commit(self.box, ".gitattributes", "*.bin filter=lfs\n", "rules")
        tip = self.commit(self.box, "a.bin", "raw", "raw")
        self.assertIn("!! Git LFS, and publish will refuse it: a.bin is not a pointer in ", self.show())
        self.assertIn("cannot go out: nothing was sent", self.publish(tip, "--title", "Both").stderr)
        self.assertEqual(self.pushed(), [])
        self.git(self.home, "lfs", "install", "--skip-repo")
        self.git(self.box, "reset", "-q", "--hard", "HEAD~1")
        tip = self.commit(self.box, "a.bin", "raw", "pointer")
        self.assertIn("new            3 B  a.bin\n", self.show())
        self.assertEqual(self.publish(tip, "--title", "Both").returncode, 0)
        self.assertEqual([p.read_text() for p in (self.remote / "lfs/objects").rglob("*") if p.is_file()], ["raw"])

    def test_a_clone_is_made_again_only_without_its_git_folder(self):
        self.open_boxes()
        self.assertEqual(self.run_box("open", "srt", "--", "true").returncode, 0)
        with self.subTest("one that lost its index is left alone"):
            self.git(self.box, "switch", "-q", "-c", "fix/it")
            tip = self.commit(self.box, "a.txt", "a\n", "a")
            (self.box / ".git/index").unlink()
            r = self.run_box("open", "srt", "--", "git", "rev-parse", "fix/it")
            self.assertEqual((r.returncode, r.stdout, r.stderr), (0, f"{tip}\n", ""))
            self.assertEqual(list(self.box.parent.glob("project.old.*")), [])
        with self.subTest("one that lost its .git"):
            shutil.rmtree(self.box / ".git")
            r = self.run_box("open", "srt", "--", "cat", "README.md")
            self.assertEqual((r.returncode, r.stdout), (0, "hello\n"), r.stderr)
            [old] = self.box.parent.glob("project.old.*")
            self.assertEqual((old / "a.txt").read_text(), "a\n")


if __name__ == "__main__":
    unittest.main()
