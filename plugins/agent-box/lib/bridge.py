#!/usr/bin/env python3
"""bridge.py <box id> <box folder> <agy, or empty> [private folders...]: what a box needs from the host, and nothing else.

Runs on the host while the box is open:
1. Copies the Claude login into the box, and back when it is the box that renews it: only one of the same account.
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
import urllib.request
from contextlib import contextmanager
from pathlib import Path

HOME = Path.home()
LOGIN = HOME / ".claude/.credentials.json"
SESSIONS = HOME / ".claude/sessions"
MODEL = re.compile(r"gemini-[a-z0-9.-]{1,40}")
SID = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")
TEXTS = ("sessionId", "cwd", "version", "kind", "entrypoint", "name", "status", "waitingFor")
TIMES = ("startedAt", "updatedAt", "statusUpdatedAt", "promptedAt")
KEYS = {"accessToken": str, "refreshToken": str, "expiresAt": int}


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
    if not isinstance(login, dict) or not all(type(login.get(k)) is t and login[k] for k, t in KEYS.items()):
        raise ValueError("no login")
    return login


def account_of(token: str) -> str:
    """Whose login it is, asked to Anthropic: the box could have written one of somebody else."""
    request = urllib.request.Request("https://api.anthropic.com/api/oauth/profile", headers={
        "Authorization": f"Bearer {token}", "anthropic-beta": "oauth-2025-04-20", "User-Agent": "agent-box"})
    with urllib.request.urlopen(request, timeout=5) as reply:
        return json.loads(reply.read(1 << 20))["account"]["uuid"]


class Bridge:
    def __init__(self, box: str, folder: Path, agy: str, private: list):
        self.box, self.folder, self.agy, self.private = box, folder, agy, private
        self.mark = f"AGENT_BOX={box}".encode()
        self.given = None      # the login that both sides had the last time
        self.wait = 0.0        # until when a login of the box is not looked at, after one that was refused
        self.asking = threading.Semaphore(4)      # the box could ask without end
        self.over = False
        self.copied = {}       # host pid -> the record written for it

    # ------------------------------------------------------------ login

    def sync_login(self) -> None:
        whole = read_json(LOGIN, 1 << 20)
        host = login_of(whole)
        with opened(self.folder, "home", ".claude") as inside:
            if host != self.given:
                # The first time, or the host renewed it or changed account: the host's one always wins.
                write_json(LOGIN.name, {"claudeAiOauth": host}, inside)
                self.given = host
                return
            theirs = login_of(read_json(LOGIN.name, 65_536, inside))
        if theirs["expiresAt"] <= host["expiresAt"] or theirs["accessToken"] == host["accessToken"] or time.monotonic() < self.wait:
            return
        self.wait = time.monotonic() + 30
        mine = read_json(HOME / ".claude.json", 1 << 26)["oauthAccount"]["accountUuid"]
        if account_of(theirs["accessToken"]) != mine:
            raise ValueError("the login that the box left is not of this account")
        whole = read_json(LOGIN, 1 << 20)       # again: the question took a while
        if login_of(whole) != host:
            return
        renewed = host | {k: theirs[k] for k in KEYS}
        with opened(LOGIN.parent) as outside:
            write_json(LOGIN.name, whole | {"claudeAiOauth": renewed}, outside)
        self.given, self.wait = renewed, 0.0
        self.log("login renewed by the box")

    # ------------------------------------------------------------ agy

    def ask(self, prompt: str, model: str) -> tuple:
        if not self.agy or not MODEL.fullmatch(model) or not 0 < len(prompt.encode()) <= 120_000:
            return 2, "agy: the bridge refused the request"
        data = str(HOME / ".gemini")
        with tempfile.TemporaryDirectory() as empty:
            # The question comes from the box: the CLI that reads it sees no home, no project, no variable of the owner and,
            # of the session's sockets, only the bus, where its login is.
            run = f"/run/user/{os.getuid()}"
            jail = ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-pid", "--unshare-ipc"]
            for path in [*self.private, *(["/run/user"] if os.path.isdir("/run/user") else [])]:
                jail += ["--tmpfs", path]
            jail += ["--ro-bind-try", f"{run}/bus", f"{run}/bus", "--ro-bind", self.agy, self.agy, "--bind", data, data,
                     "--ro-bind-try", f"{data}/config", f"{data}/config", "--bind", empty, empty, "--chdir", empty,
                     "--die-with-parent", "--clearenv"]
            for name, value in {"HOME": str(HOME), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "XDG_RUNTIME_DIR": run,
                                "DBUS_SESSION_BUS_ADDRESS": f"unix:path={run}/bus"}.items():
                jail += ["--setenv", name, value]
            r = subprocess.run([*jail, self.agy, "--print", prompt, "--model", model, "--mode", "plan", "--print-timeout", "600s"],
                               stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace", timeout=615)
        return r.returncode, (r.stdout if r.returncode == 0 else r.stdout + r.stderr).strip()

    def answer(self, name: str) -> None:
        """`name` is the question's file, already out of the reach of the next round."""
        with opened(self.folder, "agy") as folder:
            try:
                question = read_json(name, 800_000, folder)
                os.unlink(name, dir_fd=folder)
                code, text = self.ask(str(question["prompt"]), str(question["model"]))
            except Exception as err:
                code, text = 1, f"agy: the bridge failed: {type(err).__name__}"
            write_json(name.removesuffix(".taken") + ".answer", {"exit": code, "text": text}, folder)
        self.asking.release()
        self.log(f"agy exit {code} {len(text)} characters")

    def take_questions(self) -> None:
        with opened(self.folder, "agy") as folder:
            for name in os.listdir(folder):
                if re.fullmatch(r"[0-9a-f]{32}\.ask", name) and self.asking.acquire(blocking=False):
                    taken = name.removesuffix(".ask") + ".taken"
                    os.rename(name, taken, src_dir_fd=folder, dst_dir_fd=folder)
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

    def finish(self) -> None:
        self.wait = 0.0
        self.step(self.sync_login)     # a login renewed in the last second
        for pid in list(self.copied):
            self.forget(pid)
        os._exit(0)

    def run(self) -> None:
        signal.signal(signal.SIGTERM, self.stop)
        signal.signal(signal.SIGHUP, self.stop)           # the terminal was closed
        signal.signal(signal.SIGINT, signal.SIG_IGN)      # Ctrl-C in the box's terminal reaches this process too
        self.step(self.sync_login)
        self.step(self.drop_old_records)
        print("ready", flush=True)
        while not self.over:
            for work in (self.sync_login, self.take_questions, self.copy_sessions):
                self.step(work)
            for _ in range(5):
                if not self.over:
                    time.sleep(0.1)
        self.finish()


if __name__ == "__main__":
    Bridge(sys.argv[1], Path(sys.argv[2]), sys.argv[3], sys.argv[4:]).run()
