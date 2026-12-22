#!/usr/bin/env python3
"""bridge.py <box id> <box folder> <agy, or empty> [private folders...]: what a box needs from the host, and nothing else.

Runs on the host while the box is open, and never longer than the `agent-box` that started it:
1. Lends the Claude login to the box, without the token that renews it, and has the host renew it in time.
2. Answers the questions that the box's `agy` leaves: only the text and the model's name come through.
3. Copies the box's session records to ~/.claude/sessions with the host's pid, so other tools can see them.

The box writes the files read here, and it could leave a link in their place: no step of a path in its folder is
ever followed when it is a link.
"""
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path

HOME = Path.home()
LOGIN = HOME / ".claude/.credentials.json"
SESSIONS = HOME / ".claude/sessions"
MODEL = re.compile(r"gemini-[a-z0-9.-]{1,40}")
SID = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")
TEXTS = ("sessionId", "cwd", "version", "kind", "entrypoint", "name", "status", "waitingFor")
TIMES = ("startedAt", "updatedAt", "statusUpdatedAt", "promptedAt")


def read_json(name, limit: int, folder=None) -> dict:
    with open(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder), "rb") as f:
        value = json.loads(f.read(limit))
    if not isinstance(value, dict):
        raise ValueError("not an object")
    return value


def write_json(name: str, value: dict, folder: int) -> None:
    """Put a new file in the place of `name`, whatever is there now."""
    draft = f".{name}.{os.urandom(8).hex()}"
    with open(os.open(draft, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=folder), "w") as f:
        json.dump(value, f)
    os.rename(draft, name, src_dir_fd=folder, dst_dir_fd=folder)


@contextmanager
def opened(root: Path, *parts: str):
    """A folder below `root`, made if it is missing."""
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in parts:
            try:
                os.mkdir(part, 0o700, dir_fd=fd)
            except FileExistsError:
                pass
            inner = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = inner
        yield fd
    finally:
        os.close(fd)


def login_of(value: dict) -> dict:
    login = value.get("claudeAiOauth")
    if not isinstance(login, dict) or type(login.get("accessToken")) is not str or type(login.get("expiresAt")) is not int:
        raise ValueError("no login")
    return login


@contextmanager
def keyring_bus():
    """The session's bus with the keyring alone: on the whole one, anybody can have systemd run a command on the host."""
    ready, writes = os.pipe()
    with tempfile.TemporaryDirectory() as folder:
        proxy = subprocess.Popen(["xdg-dbus-proxy", f"--fd={writes}", f"unix:path=/run/user/{os.getuid()}/bus", f"{folder}/bus",
                                  "--filter", "--talk=org.freedesktop.secrets"], pass_fds=[writes], stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        os.close(writes)
        try:
            os.read(ready, 1)       # it is listening, or it ended
            yield f"{folder}/bus"
        finally:
            proxy.kill()
            proxy.wait()
            os.close(ready)


class Bridge:
    def __init__(self, box: str, folder: Path, agy: str, private: list):
        self.box, self.folder, self.agy, self.private = box, folder, agy, private
        self.mark = f"AGENT_BOX={box}".encode()
        self.given = None      # the host's login that the box has
        self.wait, self.pause = 0.0, 60      # when to ask for a renewal again, and how long to wait after that
        self.asking = threading.Semaphore(4)      # the box could ask without end
        self.over = False
        self.copied = {}       # host pid -> the record written for it

    # ------------------------------------------------------------ login

    def lend_login(self) -> None:
        """The box gets the token that works for some hours, never the one that renews it, and nothing comes back: a
        hostile box could keep the login for weeks, or leave in the host the login of somebody else."""
        host = login_of(read_json(LOGIN, 1 << 20))
        if host != self.given:
            lent = {k: v for k, v in host.items() if not k.startswith("refreshToken")} | {"refreshToken": None}
            with opened(self.folder, "home", ".claude") as inside:
                write_json(LOGIN.name, {"claudeAiOauth": lent}, inside)
            self.given, self.wait, self.pause = host, 0.0, 60
        # Any session of the host renews it, a few minutes before its end. With only the box in use, nobody would.
        if host["expiresAt"] / 1000 - time.time() < 240 and time.monotonic() >= self.wait:
            self.wait = time.monotonic() + self.pause
            self.pause = min(self.pause * 2, 900)
            threading.Thread(target=self.renew, daemon=True).start()

    def renew(self) -> None:
        """The shortest question to the host's own Claude Code, which renews the login on its way."""
        env = {k: v for k, v in os.environ.items() if not k.startswith(("ANTHROPIC_", "CLAUDE"))}
        env["PATH"] = f"{HOME}/.local/bin:{env.get('PATH', '/usr/bin:/bin')}"
        with tempfile.TemporaryDirectory() as empty:
            try:
                code = subprocess.run(["claude", "--safe-mode", "-p", "--model", "haiku", "--tools", "", "--no-session-persistence",
                                       "Reply with the word OK"], cwd=empty, env=env, stdin=subprocess.DEVNULL,
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60).returncode
            except (OSError, subprocess.SubprocessError) as err:
                code = type(err).__name__
        self.log(f"asked the host's Claude Code to renew the login: exit {code}")

    # ------------------------------------------------------------ agy

    def ask(self, prompt: str, model: str) -> tuple:
        if not self.agy or not MODEL.fullmatch(model) or not 0 < len(prompt.encode()) <= 120_000:
            return 2, "agy: the bridge refused the request"
        data = str(HOME / ".gemini")
        with tempfile.TemporaryDirectory() as empty, keyring_bus() as bus:
            # The question comes from the box: the CLI that reads it sees no home, no project, no variable of the owner and,
            # of the sockets of the host, only the keyring, where its login is.
            run = f"/run/user/{os.getuid()}"
            dns = os.path.dirname(os.path.realpath("/etc/resolv.conf"))
            jail = ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-pid", "--unshare-ipc"]
            for path in ["/run", *self.private]:
                jail += ["--tmpfs", path]
            if dns.startswith("/run/"):
                jail += ["--ro-bind-try", dns, dns]
            jail += ["--ro-bind", bus, f"{run}/bus", "--ro-bind", self.agy, self.agy, "--bind", data, data,
                     "--ro-bind-try", f"{data}/config", f"{data}/config", "--bind", empty, empty, "--chdir", empty,
                     "--die-with-parent", "--clearenv"]
            for name, value in {"HOME": str(HOME), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "XDG_RUNTIME_DIR": run,
                                "DBUS_SESSION_BUS_ADDRESS": f"unix:path={run}/bus"}.items():
                jail += ["--setenv", name, value]
            r = subprocess.run([*jail, self.agy, "--print", prompt, "--model", model, "--mode", "plan", "--no-server",
                                "--print-timeout", "600s"],
                               stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace", timeout=615)
        return r.returncode, (r.stdout if r.returncode == 0 else r.stdout + r.stderr).strip()

    def answer(self, name: str) -> None:
        """`name` is the question's file, already out of the reach of the next round."""
        try:
            with opened(self.folder, "agy") as folder:
                try:
                    question = read_json(name, 800_000, folder)
                    os.unlink(name, dir_fd=folder)
                    code, text = self.ask(str(question["prompt"]), str(question["model"]))
                except Exception as err:
                    code, text = 1, f"agy: the bridge failed: {type(err).__name__}"
                write_json(name.removesuffix(".taken") + ".answer", {"exit": code, "text": text}, folder)
        finally:
            self.asking.release()
        self.log(f"agy exit {code} {len(text)} characters")

    def take_questions(self) -> None:
        with opened(self.folder, "agy") as folder:
            for name in os.listdir(folder):
                if re.fullmatch(r"[0-9a-f]{32}\.ask", name) and self.asking.acquire(blocking=False):
                    taken = name.removesuffix(".ask") + ".taken"
                    try:
                        os.rename(name, taken, src_dir_fd=folder, dst_dir_fd=folder)
                    except OSError:       # the box took it away, or left a folder with that name
                        self.asking.release()
                        continue
                    threading.Thread(target=self.answer, args=(taken,), daemon=True).start()

    # ------------------------------------------------------------ sessions

    def record(self, raw: dict, start: str) -> dict:
        """Only the fields that say what the session is doing, each of the kind it should be."""
        record = {k: raw[k][:300] for k in TEXTS if isinstance(raw.get(k), str)}
        record |= {k: raw[k] for k in TIMES if type(raw.get(k)) is int and 0 < raw[k] < 10**14}
        if str(raw.get("procStart") or start) != start or not SID.fullmatch(record.get("sessionId", "")) \
                or self.folder not in Path(os.path.normpath(record.get("cwd", ""))).parents:
            raise ValueError("not a record of this box")
        return record | {"procStart": start}

    def copy_sessions(self) -> None:
        seen = set()
        for proc in Path("/proc").glob("[0-9]*"):
            try:
                if self.mark not in (proc / "environ").read_bytes().split(b"\0"):
                    continue
                inner = re.search(r"^NSpid:.*\s(\d+)$", (proc / "status").read_text(), re.M)[1]
                start = (proc / "stat").read_text().rpartition(")")[2].split()[19]
                if inner == proc.name:
                    continue
                with opened(self.folder, "home", ".claude", "sessions") as folder:
                    record = self.record(read_json(f"{inner}.json", 65_536, folder), start)
            except (OSError, ValueError, TypeError):
                continue
            pid = int(proc.name)
            seen.add(pid)
            record.update(pid=pid, name=f"{record.get('name') or 'unnamed'} (box {self.box})")
            if self.copied.get(pid) != record:
                with opened(HOME, ".claude", "sessions") as folder:
                    write_json(f"{pid}.json", record, folder)
                self.copied[pid] = record
        for pid in set(self.copied) - seen:
            self.forget(pid)

    def drop_old_records(self) -> None:
        """Those of an earlier run that could not clean up (a power cut): this box is open once, so none of them is alive."""
        for path in SESSIONS.glob("*.json"):
            try:
                old = read_json(path, 65_536)
                if re.search(r" \(box [a-z]+-\d+\)$", old["name"]) and self.folder in Path(old["cwd"]).parents:
                    path.unlink()
            except (OSError, ValueError, KeyError, TypeError):
                continue

    def forget(self, pid: int) -> None:
        (SESSIONS / f"{pid}.json").unlink(missing_ok=True)
        self.copied.pop(pid, None)

    # ------------------------------------------------------------ the loop

    def log(self, text: str) -> None:
        print(time.strftime("%F %T"), self.box, text, file=sys.stderr, flush=True)

    def step(self, work) -> None:
        try:
            work()
        except (OSError, ValueError, KeyError, TypeError) as err:
            if getattr(self, "last", None) != (work.__name__, repr(err)):   # once, not every second
                self.last = (work.__name__, repr(err))
                self.log(f"{work.__name__}: {err if type(err) is ValueError else type(err).__name__}")

    def stop(self, *_) -> None:
        self.over = True

    def orphan(self) -> bool:
        """A `kill -9` of agent-box runs no trap, and this process would hold the box's lock for ever. The box's id ends in
        the pid of its agent-box: the parent seen from here could already be the one that takes in the orphans."""
        return os.getppid() != int(self.box.rpartition("-")[2])

    def finish(self) -> None:
        for pid in list(self.copied):
            self.forget(pid)
        os._exit(0)

    def run(self) -> None:
        signal.signal(signal.SIGTERM, self.stop)
        signal.signal(signal.SIGHUP, self.stop)           # the terminal was closed
        signal.signal(signal.SIGINT, signal.SIG_IGN)      # Ctrl-C in the box's terminal reaches this process too
        if self.orphan():       # before `ready`, so that a box never opens with a bridge that is about to end
            self.log("not started by its agent-box: that one was killed, or `python3` is a wrapper that does not `exec`")
            self.finish()
        self.step(self.lend_login)
        self.step(self.drop_old_records)
        print("ready", flush=True)
        while not (self.over or self.orphan()):
            for work in (self.lend_login, self.take_questions, self.copy_sessions):
                self.step(work)
            for _ in range(5):
                if not self.over:
                    time.sleep(0.1)
        if not self.over:
            self.log("its agent-box was killed: the bridge ends, and what is left of the box goes on without it")
        self.finish()


if __name__ == "__main__":
    Bridge(sys.argv[1], Path(sys.argv[2]), sys.argv[3], sys.argv[4:]).run()
