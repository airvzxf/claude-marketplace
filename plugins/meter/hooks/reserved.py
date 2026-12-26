"""While the owner of the machine has it reserved (`claude-meter reserve`), says so to each session when a turn of it starts.

A hook of UserPromptSubmit. The line of hooks.json starts it only when the file of a reservation is there, so without one it
costs nothing. It answers with `additionalContext` or with nothing, and whatever goes wrong it ends well and without a word.
"""
import json
import os
import re
import sys
import time

PROC, CGROUPS = "/proc", "/sys/fs/cgroup"
STATE, LONGEST_WHY = 1, 60    # version of its file, and the most characters of what it is for: as in claude-meter
LONGEST = 12 * 3600 + 60      # seconds: no reservation is longer
MOST = 1 << 18                # characters of its file: a real one has some thousands


def read(path):
    """A small file. Never through a link, nor waiting for a pipe."""
    with open(path, encoding="utf-8", errors="replace", opener=lambda name, flags: os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK)) as f:
        text = f.read(MOST + 1)
    if len(text) > MOST:
        raise ValueError
    return text


def opened_by_this(state):
    """Whether this session opened it: the nearest process above with the record of a session is the one that holds it. Not by
    the id of the session, which a /clear changes."""
    records = (os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")) + "/sessions"
    pid = os.getppid()
    for _ in range(100):
        fields = read(f"{PROC}/{pid}/stat").rpartition(")")[2].split()
        if pid == state["holder"]["pid"]:
            return state["session"] is not None and fields[19] == state["holder"]["start"]    # or a terminal opened it
        if os.path.exists(f"{records}/{pid}.json"):
            break
        pid = int(fields[1])
    return False


def this_window(disk):
    """What the kernel says of the unit that this process is in, a window or the slice of `claude-meter run`: whether it only
    gets the CPU that nobody else wants, and whether its disk has that cap: a unit can have one of its own."""
    found = []
    for name, sign in (("cpu.idle", r"1\s*"), ("io.max", rf"(?s).*\b[rw]bps={disk}\b.*")):
        try:
            m = re.search(r"^0::(/user\.slice/user-\d+\.slice/user@\d+\.service/(?:app\.slice/[^/\n]+|claudeheavy\.slice))", read(f"{PROC}/self/cgroup"), re.M)
            found.append(bool(m and re.fullmatch(sign, read(f"{CGROUPS}{m.group(1)}/{name}"))))
        except OSError:    # it does not say
            found.append(False)
    return found


def line(state, now):
    """What a session is told, None when nothing is reserved."""
    end, why, disk = state["end"], state["why"], state["disk"]
    if state["version"] != STATE or type(end) not in (int, float) or not now < end <= now + LONGEST:
        return None
    hours, minutes = divmod(max(1, round((end - now) / 60)), 60)
    left = " ".join([f"{hours} h"] * (hours > 0) + [f"{minutes} min"] * (minutes > 0))
    good = type(why) is str and len(why) <= LONGEST_WHY and why.isprintable() and why.strip()    # as the command wants it
    until = (f" ({json.dumps(why, ensure_ascii=False)})" if good else "") + f" until {time.strftime('%H:%M', time.localtime(end))}, {left} from now"
    try:
        mine = opened_by_this(state)
    except Exception:    # a process that ended, or a file that is not as expected: then it is of nobody here
        mine = False
    if mine:
        return (f"This session has the machine reserved{until}: the windows of the other sessions yield to all the rest meanwhile. When the user says that they finished, "
                "and only then, end it with `claude-meter reserve --end`.")
    idle, capped = this_window(disk if type(disk) is int else 0)
    got = ["gets only the CPU that nobody else wants"] if idle else []
    if capped:
        got.append(f"has its disk capped at {disk / 1e6:g} MB/s")
    return (f"The owner of this machine has it reserved{until}. " + (f"Meanwhile this window {' and '.join(got)}. " if got else "")
            + "Put heavy work off, or run it through `claude-meter run` with few jobs, and do not trust a time that is measured now. "
            "This line comes with every message while the reservation lasts: without it, it is over. Ending it is up to its owner, not to you.")


def main():
    text = line(json.loads(read(os.environ["XDG_RUNTIME_DIR"] + "/claude-meter/reserve.json")), time.time())
    if text:
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": text}}))


if __name__ == "__main__":
    try:
        main()
    except Exception:    # nothing here is worth a word in the way of a prompt
        sys.exit(0)
