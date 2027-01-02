#!/usr/bin/env python3
"""runs.py <command> <folder of the records> ...: a record of each `agent-box run`, and the process that carries its box.

  run <kind> <project> <its folder> <task file> <session> <minutes> <agent-box> [claude arguments...]
        Start the process that carries the box, apart from whoever asked for it, wait for it and print what it says
  wait <run>            Wait for a run, print what it says, and end as it ended
  stop <run>            Stop a run that goes on
  list <project, or empty for all> <json, or empty>
  end <run> <how> <exit status> <that of the box> <seconds> <last words> <clone, or empty>     stdin: what `refs` said
        Of the process that carries the box, as the last thing it does: write how it ended
  refs <clone>          The branches of a box's clone, with their commits

Of each run the folder has:
  <run>.json            its record. It gets its end once: without one, the process says whether it goes on or died
  <run>.txt             once it has ended, all that it said
  <run>.out, <run>.err  until then, what the process that carries it prints
  <run>.stop            somebody asked to stop it

No box can write in this folder. What comes from one (its words, the names of its branches) is cleaned before it gets here.
"""
from __future__ import annotations

import json
import os
import re
import secrets
import signal
import stat
import sys
import time
import unicodedata
from pathlib import Path

VERSION = 1             # a record of another one is skipped
RUN = re.compile(r"[0-9]{8}-[0-9]{6}-[0-9a-f]{6}")
KEEP_DAYS, KEEP_RUNS = 30, 200      # of the runs that are over
LOOK = 0.2              # seconds between two looks at a process
CLOSING = 60            # seconds that a box gets to close: `timeout` kills it after 15
TEXTS = ("id", "kind", "project", "folder", "task", "session", "procStart", "boot")
NUMBERS = ("minutes", "started", "pid")
COMMIT = re.compile(rb"[0-9a-f]{40}(?:[0-9a-f]{24})?")
BRANCH = re.compile(rb"[A-Za-z0-9][A-Za-z0-9._/+@=#-]{0,199}")
MOST_BRANCHES = 10_000


class Refused(Exception):
    pass


# ---------------------------------------------------------------- the records

def write(path: Path, data: bytes) -> None:
    """Whole, or not at all: whoever reads it finds what was there before, or this."""
    draft = path.with_name(f".{path.name}.{secrets.token_hex(4)}")
    with open(os.open(draft, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.rename(draft, path)


def save(folder: Path, record: dict) -> None:
    write(folder / f"{record['id']}.json", (json.dumps(record, indent=1) + "\n").encode())


def load(folder: Path, run: str) -> dict | None:
    """The record of a run; None when it is not there, is not whole, or is of another version."""
    try:
        record = json.loads((folder / f"{run}.json").read_bytes())
    except (OSError, ValueError, RecursionError):
        return None
    if not isinstance(record, dict) or record.get("version") != VERSION or record.get("id") != run:
        return None
    if not all(isinstance(record.get(x), str) for x in TEXTS) or not all(type(record.get(x)) in (int, float) for x in NUMBERS):
        return None
    if type(record["pid"]) is not int or record["pid"] < 2:
        return None
    if "ended" in record and not (type(record.get("status")) is int and isinstance(record.get("streams"), list)):
        return None
    return record


def named(folder: Path, run: str) -> dict:
    """The record of a run that somebody typed."""
    if not RUN.fullmatch(run):
        raise Refused(f"{shown(run)} is not the id of a run")
    record = load(folder, run)
    if not record:
        there = (folder / f"{run}.json").exists()
        raise Refused(f"the record of the run {run} cannot be read, or is of another version" if there else f"there is no run {run}")
    return record


def boot() -> str:
    return Path("/proc/sys/kernel/random/boot_id").read_text().strip()


def begun(pid: int) -> str | None:
    """When a process started, in ticks since the boot, which tells it from a later one with its pid; None once it is over."""
    try:
        fields = Path(f"/proc/{pid}/stat").read_bytes().rpartition(b")")[2].split()
    except OSError:
        return None
    return None if fields[0] in (b"Z", b"X") else fields[19].decode()


def lives(record: dict) -> bool:
    """Whether the process that carries the run is there: that one, and not another with its pid."""
    return record["boot"] == boot() and begun(record["pid"]) == record["procStart"]


def state(folder: Path, record: dict) -> tuple[str, dict]:
    """How a run is, and its record as it is now."""
    if "ended" not in record and not lives(record):
        record = load(folder, record["id"]) or record      # it may have ended between the two looks
        mark = folder / f"{record['id']}.stop"
        if "ended" not in record and mark.exists():       # told to stop in its first instants, before it could write its end
            end(folder, record["id"], "killed", "143", "0", str(int(max(0, mark.stat().st_mtime - record["started"]))), "", "", {})
            record = load(folder, record["id"]) or record
        if "ended" not in record:
            return "died", record
    if "ended" not in record:
        return "running", record
    return {"well": "ended", "stopped": "stopped"}.get(record.get("how"), "failed"), record


def clean(folder: Path) -> None:
    """Take away the old runs that are over. One that goes on stays, and so does a record that this version cannot read."""
    old = time.time() - KEEP_DAYS * 86400
    runs = [x for x in (load(folder, path.stem) for path in folder.glob("*.json")) if x]
    runs.sort(key=lambda x: x["started"], reverse=True)
    for i, record in enumerate(runs):
        if (i >= KEEP_RUNS or record["started"] < old) and state(folder, record)[0] != "running":
            for end in ("json", "txt", "out", "err", "stop"):      # the record first: without it, the rest is a leftover
                (folder / f"{record['id']}.{end}").unlink(missing_ok=True)
    for path in folder.iterdir():
        run = RUN.match(path.name.removeprefix("."))
        try:
            if run and not (folder / f"{run[0]}.json").exists() and path.lstat().st_mtime < old:
                path.unlink()
        except FileNotFoundError:       # another run cleans too
            continue


# ---------------------------------------------------------------- what is said

def shown(text: str) -> str:
    """Without what a terminal obeys, or hides."""
    return "".join(c if unicodedata.category(c)[0] != "C" else f"<U+{ord(c):04X}>" for c in text)


def spell(seconds: float) -> str:
    minutes, rest = divmod(max(0, int(seconds)), 60)
    return f"{minutes // 60} h {minutes % 60} min" if minutes >= 60 else f"{minutes} min {rest} s"


def head(record: dict) -> str:
    return (f"== Session {record['session']}, in the {record['kind']} box, at most {record['minutes']} min\n"
            f"== Run {record['id']}: if this command is cut, the box goes on. To wait for it again: agent-box wait {record['id']}\n")


def again(record: dict) -> str:
    return f"agent-box run {record['kind']} <task file> --resume {record['session']}"


def put(stream: int, data: bytes) -> None:
    while data:
        data = data[os.write(stream, data):]


def warn(text: str) -> None:
    try:
        put(2, f"agent-box: {text}\n".encode())
    except OSError:       # the terminal is gone
        pass


# ---------------------------------------------------------------- the process that carries a box

def carry(folder: Path, record: dict, command: list, failed: int) -> None:
    """Become the process that carries the box, in a session of its own and without a parent: neither the end of the group or of
    the tree of whoever asked for the box, nor that of their terminal, reaches it. Never returns."""
    try:
        os.setsid()
        if os.fork():
            os._exit(0)
        os.setpgid(0, 0)       # of its own, for `ask_to_stop`
        save(folder, record | {"pid": os.getpid(), "procStart": begun(os.getpid()), "boot": boot()})
        ends = [os.open("/dev/null", os.O_RDONLY)]
        ends += [os.open(folder / f"{record['id']}.{x}", os.O_WRONLY | os.O_APPEND) for x in ("out", "err")]
        for i, end in enumerate(ends):
            os.dup2(end, i)
        for end in map(int, os.listdir("/proc/self/fd")):     # a pipe of the caller would stay open until the box ends
            if end > 2 and end != failed:
                try:
                    os.close(end)
                except OSError:       # the one that listed them
                    pass
        for name in (signal.SIGINT, signal.SIGQUIT, signal.SIGHUP, signal.SIGTERM, signal.SIGPIPE):
            signal.signal(name, signal.SIG_DFL)       # bash cannot trap what it finds ignored
        os.execv(command[0], command)      # and with that `failed` is closed
    except BaseException as err:
        os.write(failed, str(err).encode())
    finally:
        os._exit(1)


def start(folder: Path, kind: str, project: str, root: str, task: str, session: str, minutes: str, command: str, more: list) -> dict:
    """Start a box, and answer its record once it is there."""
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        clean(folder)
    except OSError as err:       # no reason not to start
        warn(f"the old runs could not be taken away: {err}")
    run = f"{time.strftime('%Y%m%d-%H%M%S')}-{secrets.token_hex(3)}"
    for end in ("out", "err"):
        os.close(os.open(folder / f"{run}.{end}", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
    record = {"version": VERSION, "id": run, "kind": kind, "project": project, "folder": root, "task": task, "session": session,
              "minutes": int(minutes), "started": round(time.time(), 3)}
    reads, failed = os.pipe()
    child = os.fork()
    if child == 0:
        carry(folder, record, [command, "carry", kind, run, task, session, minutes, *more], failed)
    os.close(failed)
    with open(reads, "rb") as f:
        error = f.read()       # nothing, once it is the command
    os.waitpid(child, 0)
    found = load(folder, run)
    if error or not found:
        raise Refused(f"the box could not start: {error.decode(errors='replace') or 'its process ended at once'}")
    return found


def ask_to_stop(folder: Path, record: dict) -> None:
    """Have the process that carries the run close its box. The whole group, as bash hears nothing while it waits for a git that is
    slow to answer; the box and the bridge have groups of their own, and that process ends them in order."""
    if lives(record):
        (folder / f"{record['id']}.stop").touch(mode=0o600)
        try:
            os.killpg(record["pid"], signal.SIGTERM)
        except ProcessLookupError:       # it has just ended
            pass


# ---------------------------------------------------------------- the commands

def wait(folder: Path, record: dict, is_owner: bool, pressed=()) -> int:
    """Print what a run says, the same each time, and answer its exit status. Ctrl-C of its owner stops it, also when it was
    `pressed` while the box started."""
    def cut(number, _):
        warn(f"the box goes on without this command. To wait for it again: agent-box wait {record['id']}")
        os._exit(128 + number)

    def stop(*_):
        signal.signal(signal.SIGINT, signal.SIG_IGN)       # a second one would leave nobody to tell how it closed
        ask_to_stop(folder, record)

    for name, what in {signal.SIGTERM: cut, signal.SIGHUP: cut, signal.SIGINT: stop if is_owner else cut}.items():
        if signal.getsignal(name) != signal.SIG_IGN:       # as `nohup` leaves it
            signal.signal(name, what)
    if pressed:
        stop()
    put(1, head(record).encode())
    while lives(record):       # also after its end is written: until then it has the lock of the box
        time.sleep(LOOK)
    how, record = state(folder, record)
    if how == "died":
        put(2, read(folder / f"{record['id']}.err"))
        why = "its process was killed" if record["boot"] == boot() else "the machine was restarted"
        warn(f"the run {record['id']} died ({why}), so it has no report. What it committed is in the box. To go on with its session: "
             f"{again(record)}")
        return 1
    data, at = read(folder / f"{record['id']}.txt"), 0
    for i, (stream, size) in enumerate(record["streams"]):
        if i:       # the first one is the head
            put(stream, data[at:at + size])
        at += size
    return record["status"]


def read(path: Path) -> bytes:
    try:
        return path.read_bytes()
    except OSError:
        return b""


def stop(folder: Path, record: dict) -> int:
    how, record = state(folder, record)
    if how != "running":
        warn(f"the run {record['id']} does not go on: {how}. What it said: agent-box wait {record['id']}")
        return 1
    ask_to_stop(folder, record)
    until = time.monotonic() + CLOSING
    while lives(record):
        if time.monotonic() > until:
            warn(f"the run {record['id']} was told to stop, and it is still closing: agent-box runs")
            return 1
        time.sleep(LOOK)
    how, record = state(folder, record)
    if how != "stopped":
        warn(f"the run {record['id']} ended before it was stopped: {how}. What it said: agent-box wait {record['id']}")
        return 1
    print(f"== Stopped: the run {record['id']}. What it committed is in the box. To go on with its session: {again(record)}")
    return 0


def show(folder: Path, project: str, as_json: bool) -> int:
    """The runs of a project, or all of them, the newest first."""
    runs = [load(folder, path.stem) for path in folder.glob("*.json")]
    runs = [x for x in runs if x and (not project or x["project"] == project)]
    runs.sort(key=lambda x: (x["started"], x["id"]), reverse=True)
    rows = []
    for record in runs:
        how, record = state(folder, record)
        took = record.get("seconds") if "ended" in record else time.time() - record["started"] if how == "running" else None
        rows.append((how, took, record))
    if as_json:
        print(json.dumps([record | {"state": how} | ({} if took is None else {"seconds": int(took)}) for how, took, record in rows], indent=1))
        return 0
    if not rows:
        print(f"no runs of {project}" if project else "no runs")
        return 0
    lines = [("RUN", "BOX", "STATE", "STARTED", "TIME", "SESSION", *([] if project else ["PROJECT"]), "TASK")]
    for how, took, x in rows:
        at = time.strftime("%Y-%m-%d %H:%M", time.localtime(x["started"]))
        lines.append((x["id"], x["kind"], how, at, "-" if took is None else spell(took), x["session"], *([] if project else [x["project"]]), x["task"]))
    lines = [[shown(text) for text in line] for line in lines]
    wide = [max(map(len, column)) for column in zip(*lines)]
    for line in lines:
        print("  ".join(text.ljust(size) for text, size in zip(line, wide)).rstrip())
    return 0


def end(folder: Path, run: str, how: str, status: str, box: str, seconds: str, words: str, clone: str, before: dict) -> int:
    record = named(folder, run)
    if "ended" in record:
        return 0
    if how == "killed" and (folder / f"{run}.stop").exists():
        how = "stopped"
    parts = [(1, head(record).encode()), (2, read(folder / f"{run}.err")), (1, read(folder / f"{run}.out")),
             (2, f"agent-box: {words}\n".encode() if words else b"")]
    write(folder / f"{run}.txt", b"".join(data for _, data in parts))
    record |= {"ended": round(time.time(), 3), "seconds": int(seconds), "how": how, "status": int(status), "box": int(box),
               "report": str(folder / f"{run}.txt"), "streams": [[stream, len(data)] for stream, data in parts]}
    now = refs(Path(clone)) if clone else {}
    if now:
        record["branches"] = {name: commit for name, commit in now.items() if before.get(name) != commit}
    save(folder, record)
    for x in ("out", "err", "stop"):
        (folder / f"{run}.{x}").unlink(missing_ok=True)
    return 0


# ---------------------------------------------------------------- the branches of a clone

def refs(clone: Path) -> dict:
    """The branches of a box's clone and their commits, without git, which would do what the settings of the clone say. The box
    writes there: no link is followed, nothing but plain files is read, and a name that is not plain is left out. Empty when
    they cannot be known, as in a clone that keeps them in another format."""
    found, left = {}, MOST_BRANCHES

    def opened(name, folder=None) -> int:
        return os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=folder)

    def content(name: str, folder: int, most: int) -> bytes:
        file = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
        with open(file, "rb") as f:
            return f.read(most) if stat.S_ISREG(os.fstat(file).st_mode) else b""

    def add(name: bytes, commit: bytes) -> None:
        if BRANCH.fullmatch(name) and COMMIT.fullmatch(commit):
            found[name.decode()] = commit.decode()

    def walk(folder: int, above: str, depth: int) -> None:
        nonlocal left
        with os.scandir(folder) as entries:       # one by one: there can be millions
            for name in (entry.name for entry in entries):
                left -= 1
                if left < 0:
                    return
                try:
                    inner = opened(name, folder) if depth else None
                except OSError:
                    try:
                        add(os.fsencode(above + name), content(name, folder, 100).strip())
                    except OSError:
                        pass
                    continue
                if inner is not None:
                    try:
                        walk(inner, f"{above}{name}/", depth - 1)
                    finally:
                        os.close(inner)

    held = []
    try:
        for name in (clone, ".git"):
            held.append(opened(name, held[-1] if held else None))
        try:
            for line in content("packed-refs", held[-1], 5_000_000).splitlines()[:MOST_BRANCHES]:
                commit, _, name = line.partition(b" ")
                if name.startswith(b"refs/heads/"):
                    add(name.removeprefix(b"refs/heads/"), commit)
        except OSError:       # none is packed
            pass
        for name in ("refs", "heads"):
            held.append(opened(name, held[-1]))
        walk(held[-1], "", 10)       # after the packed ones: a loose one is newer
    except OSError:
        return {}
    finally:
        for folder in held:
            os.close(folder)
    return found


def main(command: str, *args: str) -> int:
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
    if command == "refs":
        print(json.dumps(refs(Path(args[0]))))
        return 0
    folder, args = Path(args[0]), args[1:]
    if command == "run":
        pressed: list = []       # Ctrl-C, until there is a run to stop
        if signal.getsignal(signal.SIGINT) != signal.SIG_IGN:
            signal.signal(signal.SIGINT, lambda *_: pressed.append(True))
        return wait(folder, start(folder, *args[:7], list(args[7:])), True, pressed)
    if command == "wait":
        return wait(folder, named(folder, args[0]), False)
    if command == "stop":
        return stop(folder, named(folder, args[0]))
    if command == "list":
        return show(folder, args[0], bool(args[1]))
    if command == "end":
        return end(folder, *args, json.loads(sys.stdin.read().strip() or "{}"))
    raise Refused(f"what is {command}?")


if __name__ == "__main__":
    try:
        sys.exit(main(*sys.argv[1:]))
    except (Refused, OSError) as err:
        warn(str(err))
        sys.exit(1)
    except KeyboardInterrupt:       # in `stop`, or before there was a run to stop
        sys.exit(130)
