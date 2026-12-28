"""Tests of tools/claude-account: no login is lost, whatever happens in the middle
(stdlib only; needs bash, jq and flock).

A login is a pair of tokens, and renewing it spends the old refresh token: only
the newest copy is good. Each World is a throwaway HOME with invented logins and
a fake server that knows which refresh token is the good one of each account.
PATH holds only wrappers of the external commands: `curl` answers from the fake
server, `sleep` does not sleep, and all of them can count their calls, so a test
can do something (kill the order, renew a login as an open session does...)
before or after the k-th one, for every k.

CLAUDE_ACCOUNT=<path> tests another copy of the script, such as an older version.
Run from the repository root:  python3 -m unittest tests.test_claude_account -v
"""
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ACCOUNT = Path(os.environ.get("CLAUDE_ACCOUNT") or ROOT / "tools/claude-account/claude-account")
USAGE = ROOT / "tools/claude-usage/claude-usage"

HOUR = 3600
NOW = int(time.time())
COMMANDS = ("awk basename cat chmod cp curl cut date flock grep id install jq mkdir "
            "mktemp mv pgrep rm sed sleep sync wc").split()

# One script under the name of each command. $W is the folder of the World.
WRAPPER = r"""#!/usr/bin/bash
me=${0##*/} now=""
if [[ -n ${K:-}${ON:-} ]]; then   # is this the call that the test chose?
  # Its number is that of its line: two that run at once, in a pipe, get two numbers.
  echo $$ >>"$W/calls"; mapfile -t calls <"$W/calls"
  n=${#calls[@]}; until [[ ${calls[n - 1]} == $$ ]]; do n=$((n - 1)); done
  if [[ -n ${K:-} && $n == "${K:-}" ]] \
      || [[ -n ${ON:-} && ( $me == "$ON" || "$me ${*: -1}" == "$ON" ) && ( -z ${ONCE:-} || ! -e $W/cut ) ]]; then
    now=1; echo "$me ${*: -1}" >"$W/cut"
  fi
fi
case $me in curl|sleep|pgrep|flock) ;; *) [[ -n $now ]] || exec "/usr/bin/$me" "$@" ;; esac

leaks() {   # what may take long must not hold a lock
  local fd lock
  for fd in /proc/$$/fd/*; do
    for lock in "$W/store/.lock" "$W"/usage/*/sandbox.lock; do
      [[ ! $fd -ef $lock ]] || echo "$me holds $lock" >>"$W/leaks"
    done
  done
}

fake_curl() {
  local token="" url="" status="" code=200 body who
  while (( $# )); do
    case $1 in
      -w) status=1; shift ;;
      -m) shift ;;
      -H) [[ $2 != Authorization:* ]] || token=${2##* }; shift ;;
      http*) url=$1 ;;
    esac
    shift
  done
  [[ $url == https://api.anthropic.com/api/oauth/* ]] || echo "asked for $url" >>"$W/leaks"
  [[ ! -e $W/server/offline ]] || { [[ -z $status ]] || printf '\n000'; return 6; }
  if [[ -e $W/server/status ]]; then
    read -r code <"$W/server/status"; body='{"error":{}}'
  elif [[ -f $W/server/access/$token ]]; then
    read -r who <"$W/server/access/$token"
    if [[ $url == */usage ]]; then body=$(<"$W/server/usage-$who")
    else body="{\"account\":{\"email\":\"$who@example.com\"}}"; fi
  else
    code=401; body='{"error":{}}'
  fi
  printf '%s' "$body"
  [[ -z $status ]] || printf '\n%s' "$code"
}

# What an open session does: it renews the login of $1, which spends the refresh
# token it had, and writes the new one in .credentials.json.
renew() {
  local n tmp
  read -r n <"$W/server/serial"; n=$((n + 1)); echo "$n" >"$W/server/serial"
  echo "$1" >"$W/server/access/at-$1-$n"
  echo "rt-$1-$n" >"$W/server/good-$1"
  tmp="$W/session.tmp"
  /usr/bin/jq --arg who "$1" --arg n "$n" '.claudeAiOauth = {accessToken: "at-\($who)-\($n)", refreshToken: "rt-\($who)-\($n)",
      expiresAt: ($now + 28800 + ($n | tonumber)) * 1000} + (if $ARGS.named.uuid == "" then {} else {accountUuid: "uuid-\($who)"} end)' \
    --arg uuid "$UUID" --argjson now "$NOW" "$W/home/.claude/.credentials.json" >"$tmp"
  /usr/bin/chmod 600 "$tmp"; /usr/bin/mv "$tmp" "$W/home/.claude/.credentials.json"
}

# An open session that still has the name of $1 writes ~/.claude.json, with a change of its own.
rename() {
  /usr/bin/jq --slurpfile a "$W/keys-$1.json" 'del(.groveConfigCache, .modelAccessCache) | .numStartups += 1 | . + $a[0]' "$W/home/.claude.json" >"$W/session.tmp"
  /usr/bin/chmod 600 "$W/session.tmp"; /usr/bin/mv "$W/session.tmp" "$W/home/.claude.json"
}

act() {
  case $ACT in
    kill) kill -9 0 ;;
    int) kill -INT 0 ;;
    renew:*) renew "${ACT#*:}" ;;
    rename:*) rename "${ACT#*:}" ;;
    login:*) renew "${ACT#*:}"; rename "${ACT#*:}" ;;
    garbage) echo '{"cut in the mid' >"$W/home/.claude.json" ;;
  esac
}

job() {
  case $me in
    curl) leaks; fake_curl "$@" ;;
    sleep) leaks ;;
    pgrep) return 1 ;;
    flock) if [[ -n ${LOCK_WAIT:-} && $1 == -w ]]; then /usr/bin/flock -w "$LOCK_WAIT" "$3"
           else /usr/bin/flock "$@"; fi ;;
    *) "/usr/bin/$me" "$@" ;;
  esac
}

if [[ -n $now ]]; then
  if [[ $ACT == fail ]]; then   # as with a full disk: a part of the output, and an error
    [[ $me != jq ]] || job "$@" 2>/dev/null | /usr/bin/head -c 9
    echo "$me: No space left on device" >&2
    exit 1
  fi
  [[ $WHEN == after ]] || act
fi
job "$@"; rc=$?
[[ -z $now || $WHEN != after ]] || act
exit "$rc"
"""

# In memory if it can be: the script waits for the disk at each write.
SHM = "/dev/shm" if os.access("/dev/shm", os.W_OK) else None
_bin = tempfile.TemporaryDirectory()
BIN = Path(_bin.name) / "all"         # all of them are wrappers
FAST = Path(_bin.name) / "fast"       # only those that do something else: nothing is counted


def setUpModule():
    wrapper = Path(_bin.name) / "wrapper"
    wrapper.write_text(WRAPPER)
    wrapper.chmod(0o755)
    for d in BIN, FAST:
        d.mkdir()
        for command in COMMANDS:
            real = d == FAST and command not in ("curl", "sleep", "pgrep", "flock")
            (d / command).symlink_to(f"/usr/bin/{command}" if real else wrapper)


def tearDownModule():
    _bin.cleanup()


def email(who):
    return f"{who}@example.com"


class World:
    """Saved logins `saved`, with `active` in use and renewed since it was saved."""

    OTHERS = {"projects": {"/x": {"n": 1}}, "theme": "dark", "tipsHistory": {"a": 3}}

    def __init__(self, saved="ab", active="a", uuid=True, renewed=True, usage=""):
        self.dir = Path(tempfile.mkdtemp(prefix="claude-account-test-", dir=SHM))
        self.uuid = uuid
        for d in ("home/.claude", "store", "server/access", "usage"):
            (self.dir / d).mkdir(parents=True)
        (self.dir / "server/serial").write_text("0\n")
        self.startups = 5
        self.killed = False
        for who in "abc":
            self.write(f"keys-{who}.json", self.keys(who))
            self.write(f"server/usage-{who}", {"five_hour": {"utilization": 50, "resets_at": "2027-01-01T00:00:00Z"},
                                               "seven_day": {"utilization": 1, "resets_at": "2027-01-01T00:00:00Z"}})
        for who in saved:
            self.store(who, self.renewed(who))
        if active in saved and renewed:
            self.expire_stored(active)
        for who in usage:
            (self.dir / "usage" / who).mkdir()
        if active in saved and not renewed:
            login = self.stored(active)
        else:
            login = self.renewed(active)
        self.write("home/.claude/.credentials.json", {"claudeAiOauth": login, "mcpOAuth": {"x": {"accessToken": "mcp"}}})
        self.name(active)

    # What there is in the files.
    def write(self, path, content):
        (self.dir / path).write_text(json.dumps(content, indent=2) + "\n")
        (self.dir / path).chmod(0o600)

    def read(self, path):
        return json.loads((self.dir / path).read_text())

    def keys(self, who):
        return {"oauthAccount": {"emailAddress": email(who), "accountUuid": f"uuid-{who}"},
                "cachedUsageUtilization": {"of": who}, ("groveConfigCache" if who == "b" else "modelAccessCache"): who}

    def name(self, who):
        self.write("home/.claude.json", {"numStartups": self.startups, **self.OTHERS, **self.keys(who)})

    def login(self, who):
        """What /login does: a new login in both files."""
        self.live(self.renewed(who))
        self.name(who)

    def live(self, login=None):
        creds = self.read("home/.claude/.credentials.json")
        if login:
            self.write("home/.claude/.credentials.json", {**creds, "claudeAiOauth": login})
        return login or creds["claudeAiOauth"]

    def store(self, who, login, folder=None):
        d = self.dir / "store" / (folder or who)
        d.mkdir(exist_ok=True)
        if not folder:
            self.write(f"store/{who}/account.json", self.keys(who))
        self.write(f"store/{folder or who}/oauth.json", login)
        (d / "saved-at").write_text("2026-01-01T00:00:00+00:00\n")

    def stored(self, who):
        return self.read(f"store/{who}/oauth.json")

    def named(self):
        return self.read("home/.claude.json").get("oauthAccount", {}).get("emailAddress")

    # The server.
    def renewed(self, who, hours=8):
        """A new login of `who`: the one it had is spent."""
        serial = self.dir / "server/serial"
        n = int(serial.read_text()) + 1
        serial.write_text(f"{n}\n")
        (self.dir / f"server/access/at-{who}-{n}").write_text(f"{who}\n")
        (self.dir / f"server/good-{who}").write_text(f"rt-{who}-{n}\n")
        login = {"accessToken": f"at-{who}-{n}", "refreshToken": f"rt-{who}-{n}",
                 "expiresAt": (NOW + hours * HOUR + n) * 1000, "scopes": ["user:profile"]}
        return {**login, "accountUuid": f"uuid-{who}"} if self.uuid else login

    def expire(self, login):
        (self.dir / "server/access" / login["accessToken"]).unlink()
        return {**login, "expiresAt": login["expiresAt"] - 10 * HOUR * 1000}

    def expire_live(self):
        self.live(self.expire(self.live()))
        return self

    def expire_stored(self, who):
        self.store(who, self.expire(self.stored(who)))
        return self

    def offline(self, on=True):
        flag = self.dir / "server/offline"
        flag.touch() if on else flag.unlink()
        return self

    def good(self, who):
        return (self.dir / f"server/good-{who}").read_text().strip()

    # Orders.
    def env(self, **extra):
        env = {"HOME": str(self.dir / "home"), "PATH": str(BIN if "K" in extra or "ON" in extra else FAST), "LC_ALL": "C", "W": str(self.dir),
                "CLAUDE_ACCOUNTS_DIR": str(self.dir / "store"), "CLAUDE_USAGE_DIR": str(self.dir / "usage"),
                "UUID": "yes" if self.uuid else "", "NOW": NOW, "ACT": "", "WHEN": "", **extra}
        return {k: str(v) for k, v in env.items()}

    def start(self, *args, **extra):
        (self.dir / "cut").unlink(missing_ok=True)
        (self.dir / "calls").unlink(missing_ok=True)
        return subprocess.Popen(["/usr/bin/bash", str(ACCOUNT), *args], env=self.env(**extra), text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)

    def run(self, *args, **extra):
        p = self.start(*args, **extra)
        try:
            out, err = p.communicate(timeout=60)
        except subprocess.TimeoutExpired:
            os.killpg(p.pid, signal.SIGKILL)
            raise
        self.killed = self.killed or p.returncode == -signal.SIGKILL
        return subprocess.CompletedProcess(args, p.returncode, out, err)

    def calls(self):
        return len((self.dir / "calls").read_text().splitlines())

    def cut(self):
        """The call that a test chose: 'command last-argument', or None if it did not happen."""
        f = self.dir / "cut"
        return f.read_text().strip() if f.exists() else None

    def copy(self):
        twin = object.__new__(World)
        twin.__dict__.update(self.__dict__)
        twin.dir = Path(tempfile.mkdtemp(prefix="claude-account-test-", dir=SHM))
        shutil.copytree(self.dir, twin.dir, dirs_exist_ok=True, symlinks=True)
        return twin

    def files(self):
        """All that an order can change, to see that it changed nothing."""
        return {str(p.relative_to(self.dir)): p.read_text() for d in ("home", "store")
                for p in (self.dir / d).rglob("*") if p.is_file() and p.name != ".lock"}

    def state(self):
        """The files of the World without what changes from one run to another."""
        files = {str(p.relative_to(self.dir)): p.read_text() for d in ("home", "store", "server")
                 for p in (self.dir / d).rglob("*") if p.is_file() and p.name != "saved-at"}
        return sorted((re.sub(r"(.ca-).{6}$", r"\1", name), text) for name, text in files.items())

    def close(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    # The checker.
    def problems(self, lost=False):
        """What is wrong whatever has happened. `lost`: the loss of a login is accepted."""
        bad = []
        try:
            live = self.read("home/.claude/.credentials.json")
            state = self.read("home/.claude.json")
        except ValueError as e:
            return [f"not valid JSON: {e}"]
        accounts = [p.name for p in sorted((self.dir / "store").iterdir()) if p.is_dir() and p.name in "abc"]
        used = live["claudeAiOauth"]["refreshToken"]
        for who in "abc":
            if not (self.dir / f"server/good-{who}").exists():
                continue
            mine = self.stored(who)["refreshToken"] if (self.dir / f"store/{who}/oauth.json").exists() else None
            if self.good(who) not in (used, mine) and not lost:
                bad.append(f"the login of {who} is lost: {self.good(who)}, not {used} (in use) or {mine} (saved)")
        for who in accounts:
            for name in ("oauth.json", "oauth.previous.json"):
                f = self.dir / "store" / who / name
                if name == "oauth.json" and f.exists() and not json.loads(f.read_text())["refreshToken"].startswith(f"rt-{who}-"):
                    bad.append(f"{who}/ has the tokens of another account")
        if live["mcpOAuth"] != {"x": {"accessToken": "mcp"}}:
            bad.append("mcpOAuth changed")
        if {k: v for k, v in state.items() if k in self.OTHERS} != self.OTHERS:
            bad.append("~/.claude.json lost keys that are not of the account")
        who = state["oauthAccount"]["emailAddress"][0]
        if {k: v for k, v in state.items() if k not in self.OTHERS and k != "numStartups"} != self.keys(who):
            bad.append(f"~/.claude.json does not have the keys of {who}")
        for p in [p for d in ("home", "store") for p in (self.dir / d).rglob("*") if p.is_file()]:
            if p.name not in ("saved-at",) and stat.S_IMODE(p.stat().st_mode) != 0o600:
                bad.append(f"{p.name} has mode {stat.S_IMODE(p.stat().st_mode):o}")
            known = {".credentials.json", ".claude.json", "credentials.json", "claude.json", "oauth.json",
                     "account.json", "oauth.previous.json", "saved-at", ".lock"}
            if p.name not in known and not self.killed:
                bad.append(f"{p.name} was left behind")
        if (self.dir / "leaks").exists():
            bad.append((self.dir / "leaks").read_text())
        return bad

    def is_on(self, who):
        """The tokens and the name are both of `who`."""
        return self.live()["refreshToken"].startswith(f"rt-{who}-") and self.named() == email(who)

    def agree(self):
        return any(self.is_on(who) for who in "abc")


class WorldCase(unittest.TestCase):
    def world(self, *args, **kw):
        w = World(*args, **kw)
        self.addCleanup(w.close)
        return w

    def fine(self, w, **kw):
        self.assertEqual(w.problems(**kw), [])

    def order(self, w, *args, code=0, says=None, **extra):
        r = w.run(*args, **extra)
        self.assertEqual(r.returncode, code, r.stdout + r.stderr)
        if says:
            for text in [says] if isinstance(says, str) else says:
                self.assertIn(text, r.stdout + r.stderr)
        return r

    def refused(self, w, *args, says=None, **extra):
        before = w.files()
        r = self.order(w, *args, code=1, says=says, **extra)
        self.assertEqual(w.files(), before)
        return r

    def each(self, scenario, items):
        """Run scenario(item) for all of them at once; each returns what went wrong."""
        with ThreadPoolExecutor(max_workers=(os.cpu_count() or 2) + 2) as pool:
            bad = [f"{item}: {wrong}" for item, all_ in zip(items, pool.map(scenario, items)) for wrong in all_]
        self.assertFalse(bad, f"{len(bad)} problems:\n" + "\n".join(bad[:15]))


class EveryPoint(WorldCase):
    """Something happens before or after the k-th external command, for each k."""

    def sweep(self, make, order, act, then, whens=("before", "after")):
        """`make` a World, do `order` with `act` at each point, and look at it with `then(world, result)`."""
        w = make()
        plain = w.run(*order, K=0)
        n = w.calls()
        w.close()
        self.assertGreater(n, 5, plain.stderr)
        self.seen = set()

        def one(point):
            k, when = point
            w = make()
            try:
                r = w.run(*order, K=k, WHEN=when, ACT=act)
                at = w.cut()
                if at is None:
                    return ["it was not reached"]
                return [f"[{at}] {p}\n    {r.stdout + r.stderr}" for p in then(w, r, at, when)]
            finally:
                w.close()
        points = [(k, when) for k in range(1, n + 1) for when in whens]
        self.each(one, points)

    def later(self, w, names="ab", lost=False):
        """The next `use` of each account, in a copy: it works, and all is well after it."""
        state = json.dumps([names, lost, w.state()])
        if state in self.seen:   # a cut or a session at another point left the same files
            return []
        self.seen.add(state)
        bad = []
        for who in names:
            twin = w.copy()
            try:
                r = twin.run("use", who)
                twin.killed = False   # nor does it leave what the killed one did
                said = f" after 'use {who}': {r.stdout + r.stderr}"
                bad += [p + said for p in twin.problems(lost)]
                if r.returncode == 0 and not twin.is_on(who):
                    bad.append(f"it is not on {who}" + said)
                if r.returncode != 0:
                    bad.append("it failed" + said)
            finally:
                twin.close()
        return bad

    def cuts(self, make, order=("use", "b"), again=False):
        def then(w, r, at, when):
            if r.returncode != -signal.SIGKILL:
                return ["it was not cut"]
            bad = w.problems()
            if again:
                r = w.run(*order)
                bad += [f"again: {r.stderr}"] if r.returncode else []
            return bad + self.later(w)
        self.sweep(make, order, "kill", then)

    def test_use_cut_at_every_point(self):
        self.cuts(World)

    def test_use_cut_at_every_point_offline(self):
        self.cuts(lambda: World().offline())

    def test_use_cut_at_every_point_with_expired_tokens(self):
        self.cuts(lambda: World().expire_live().expire_stored("b"))

    def test_use_cut_at_every_point_offline_without_account_uuid(self):
        # Only the refresh token says whose they are, because none was renewed since it was saved.
        self.cuts(lambda: World(uuid=False, renewed=False).offline())

    def test_repair_cut_at_every_point(self):
        def cut_switch():
            w = World(usage="ab")
            w.live(w.stored("b"))
            w.store("a", w.renewed("a"))
            return w
        self.cuts(cut_switch, ("use", "a"))

    def test_save_cut_at_every_point(self):
        def after_login():
            w = World()
            w.store("a", w.live())   # what 'save a' does before /login
            w.login("c")
            return w
        self.cuts(after_login, ("save", "c"), again=True)

    def test_a_session_renews_the_login_at_every_point(self):
        lost = []

        def then(w, r, at, when):
            # Between the last look at the file and the rename: the only loss that is accepted.
            window = when == "before" and at == f"mv {w.dir}/home/.claude/.credentials.json"
            if window and w.problems():
                lost.append(at)
            bad = w.problems(lost=window) + self.later(w, lost=window)
            return bad if r.returncode == 0 or "not made" in r.stderr else bad + ["it failed"]
        self.sweep(World, ("use", "b"), "renew:a", then)
        self.assertEqual(len(lost), 1)

    def test_a_session_writes_the_old_name_at_every_point(self):
        def then(w, r, at, when):
            window = when == "before" and at == f"mv {w.dir}/home/.claude.json"
            bad = w.problems() + self.later(w)
            if w.read("home/.claude.json")["numStartups"] != 6 and not window:
                bad.append("what the session wrote was lost")
            return bad if r.returncode == 0 else bad + ["it failed"]
        self.sweep(World, ("use", "b"), "rename:a", then)

    def test_ctrl_c_at_every_point(self):
        def then(w, r, at, when):
            return w.problems() + ([] if w.agree() else ["the files do not agree"])
        self.sweep(World, ("use", "b"), "int", then, whens=("before",))

    def test_a_command_that_fails_at_every_point(self):
        def then(w, r, at, when):
            bad = w.problems() + self.later(w, "b")
            if not w.agree():
                bad.append("the files do not agree")
            if r.returncode == 0 and not w.is_on("b"):
                bad.append("it says that all is well")
            return bad
        self.sweep(World, ("use", "b"), "fail", then, whens=("before",))


class AtOnce(WorldCase):
    """Two orders at the same time, or one while claude-usage renews a login."""

    def pair(self, first, second):
        def one(_):
            w = World(active="c", saved="abc")
            try:
                orders = [w.start("use", first), w.start("use", second)]
                out = ["".join(p.communicate(timeout=60)) for p in orders]
                bad = w.problems()
                if [p.returncode for p in orders] != [0, 0]:
                    bad.append("one failed")
                if not (w.is_on(first) or w.is_on(second)):
                    bad.append("the files do not agree")
                return [f"{b}\n{out}" for b in bad]
            finally:
                w.close()
        self.each(one, range(40))

    def test_two_to_the_same_account(self):
        self.pair("a", "a")

    def test_two_to_different_accounts(self):
        self.pair("a", "b")

    def renewal(self, w, who, seconds=0.4):
        """claude-usage: it holds the lock, renews the saved login in a container and stores it at the end."""
        new = w.renewed(who)
        w.write("new.json", new)
        p = subprocess.Popen(
            ["/usr/bin/bash", "-c", 'exec 8>"$1/usage/$2/sandbox.lock"; flock 8; echo held; sleep "$3";'
             ' mv "$1/new.json" "$1/store/$2/oauth.json"', "x", str(w.dir), who, str(seconds)],
            stdout=subprocess.PIPE, text=True, env={"PATH": "/usr/bin"})
        self.addCleanup(p.stdout.close)
        self.addCleanup(p.wait)
        self.assertEqual(p.stdout.readline(), "held\n")
        return new["refreshToken"]

    def test_use_waits_for_the_renewal_of_the_target(self):
        w = self.world(usage="ab")
        new = self.renewal(w, "b")
        r = self.order(w, "use", "b")
        self.assertEqual(r.stderr.count("claude-usage is renewing the login of 'b'"), 1, r.stderr)
        self.assertEqual(w.live()["refreshToken"], new)
        self.fine(w)

    def test_use_waits_for_the_renewal_of_the_login_in_use(self):
        # It is renewed as if it were not in use: the files did not agree.
        w = self.world(usage="ab")
        self.renewal(w, "a")
        self.order(w, "use", "b", says=["renewing the login of 'a'", "kept"])
        self.assertTrue(w.is_on("b"))
        self.fine(w)

    def test_a_third_account_is_not_waited_for(self):
        w = self.world(saved="abc", usage="abc")
        self.renewal(w, "c")
        r = self.order(w, "use", "b")
        self.assertNotIn("renewing", r.stderr)

    def test_the_login_changes_while_it_waits(self):
        w = self.world(usage="ab")
        hold = subprocess.Popen(["/usr/bin/flock", str(w.dir / "usage/a/sandbox.lock"), "/usr/bin/sleep", "0.6"])
        self.addCleanup(hold.wait)
        time.sleep(0.2)
        p = w.start("use", "a")   # it is the active one, until somebody uses /login
        self.assertIn("renewing the login of 'a'", p.stderr.readline())
        w.store("a", w.live())
        w.login("b")
        out, err = p.communicate(timeout=30)
        self.assertEqual(p.returncode, 0, out + err)
        self.assertTrue(w.is_on("a"), out + err)
        self.fine(w)

    def test_a_lock_that_is_never_free(self):
        w = self.world(usage="ab")
        self.renewal(w, "b", seconds=1.5)
        self.refused(w, "use", "b", LOCK_WAIT="0.1", says="nothing changed")
        hold = subprocess.Popen(["/usr/bin/flock", str(w.dir / "store/.lock"), "/usr/bin/sleep", "1"])
        self.addCleanup(hold.wait)
        time.sleep(0.2)
        self.refused(w, "save", "a", LOCK_WAIT="0.1", says=["another claude-account is running", "nothing changed"])

    def test_what_only_reads_does_not_wait(self):
        w = self.world(usage="ab")
        hold = subprocess.Popen(["/usr/bin/flock", str(w.dir / "store/.lock"), "/usr/bin/sleep", "1.5"])
        self.addCleanup(hold.wait)
        time.sleep(0.2)
        start = time.monotonic()
        for order in (["list"], ["whoami"], ["usage"]):
            self.order(w, *order)
        self.assertLess(time.monotonic() - start, 1)


class DamagedStates(WorldCase):
    """What claude-account 1.0.0 could leave."""

    def cut_switch(self, **kw):
        """The tokens of b with the name of a."""
        w = self.world(**kw)
        w.store("a", w.live())
        w.live(w.stored("b"))
        self.assertEqual(w.named(), email("a"))
        return w

    def test_the_tokens_of_b_with_the_name_of_a(self):
        for kw in ({}, {"uuid": False}, {"usage": "ab"}):
            for who in "ab":
                with self.subTest(who=who, **kw):
                    w = self.cut_switch(**kw)
                    self.order(w, "use", who, says=f"repaired: the login in use is 'b' ({email('b')})")
                    self.assertTrue(w.is_on(who))
                    self.fine(w)

    def test_the_files_repair_it_when_the_server_cannot_say(self):
        for change in (World.offline, World.expire_live):
            for who in "ab":
                with self.subTest(who=who, change=change.__name__):
                    w = self.cut_switch()
                    w.expire_stored("b")
                    w.live(w.renewed("b"))   # not the saved refresh token: only the account says it
                    change(w)
                    self.order(w, "use", who, says="repaired")
                    self.assertTrue(w.is_on(who))
                    self.fine(w)

    def test_save(self):
        w = self.cut_switch()
        w.live(w.renewed("b"))
        self.order(w, "save", "a", code=1, says=f"'a' holds {email('a')}, but the active login is {email('b')}")
        self.assertTrue(w.is_on("b"))
        self.order(w, "save", "b", says=f"saved 'b' ({email('b')})")
        self.fine(w)

    def test_auto_does_not_pick_with_a_mismatch(self):
        w = self.cut_switch()
        for who, used in ("a", 10), ("b", 90):
            w.write(f"server/usage-{who}", {"five_hour": {"utilization": used}, "seven_day": {"utilization": 0}})
        self.order(w, "use", "auto", says=["auto: 'a' at 10%", "auto: 'b' at 90%", "now using 'a'"])
        self.assertTrue(w.is_on("a"))
        self.fine(w)

    def test_a_new_login_during_the_repair(self):
        w = self.cut_switch(saved="abc")
        self.order(w, "use", "b", ON="curl", ONCE=1, WHEN="after", ACT="login:c")
        self.assertTrue(w.is_on("b"))
        self.fine(w)

    def test_an_owner_that_is_not_saved(self):
        w = self.world()
        w.live(w.renewed("c"))
        self.refused(w, "use", "b", says=[email("c"), "not saved", "/login"])
        w.login("c")
        self.refused(w, "use", "b", says=f"active login {email('c')} is not saved; run 'claude-account save <name>' first")

    def test_the_tokens_of_b_in_the_folder_of_a(self):
        says = [f"the login saved as 'a' belongs to {email('b')}", "nothing changed", "claude-account save b", "claude-account save a"]
        for kw in ({}, {"uuid": False}):
            for expired in (False, True):
                with self.subTest(expired=expired, **kw):
                    w = self.world(active="b", renewed=False, **kw)
                    if expired:
                        w.expire_live()
                    w.store("a", w.live(), folder="a")
                    self.refused(w, "use", "a", says=says if not expired or kw == {} else "cannot tell")
                    # A new login of a, and its folder has its own tokens again.
                    w.login("a")
                    self.order(w, "save", "a")
                    self.fine(w)

    def test_a_shared_token_does_not_condemn_its_owner(self):
        w = self.world(saved="abc", active="c")
        w.expire_stored("b")
        w.store("a", w.stored("b"), folder="a")
        self.refused(w, "use", "a", says=f"belongs to {email('b')}")
        self.order(w, "use", "b")
        self.assertTrue(w.is_on("b"))

    def test_the_saved_copy_is_the_newest(self):
        # claude-usage renewed b in its container, because ~/.claude.json said a: the one in use is spent.
        for who in "ab":
            with self.subTest(who=who):
                w = self.cut_switch()
                w.store("b", w.renewed("b", hours=9))
                self.order(w, "use", who, says="kept")
                self.assertTrue(w.is_on(who))
                self.assertEqual(w.stored("b")["refreshToken"], w.good("b"))
                self.fine(w)


class AfterTheSwitch(WorldCase):
    """An open session writes over the switch while it is being checked."""

    def test_all_is_well(self):
        w = self.world(usage="ab")
        r = self.order(w, "use", "b")
        self.assertEqual(r.stdout.splitlines(), [
            f"saved 'a' ({email('a')})", f"now using 'b' ({email('b')}); previous files in {w.dir}/store/.backup/",
            f"verify: server confirms {email('b')}"])
        self.assertEqual(r.stderr, "")
        self.assertTrue(w.is_on("b"))
        self.assertEqual(self.order(w, "use", "b").stdout, "'b' is already active\n")
        self.fine(w)

    def test_the_server_cannot_say(self):
        w = self.world()
        w.expire_stored("b")
        self.order(w, "use", "b", says="verify: token expired")
        self.assertTrue(w.is_on("b"))
        self.fine(w)

    def test_a_session_renews_a_and_the_name_goes_back_too(self):
        for act in ("renew:a", "rename:a", "login:a"):
            with self.subTest(act):
                w = self.world()
                # The first 'sleep' is the call after the last write.
                self.order(w, "use", "b", ON="sleep", ONCE=1, WHEN="after", ACT=act,
                           says=["writing 'b' again", "verify: server confirms"])
                self.assertTrue(w.is_on("b"))
                self.assertEqual(w.stored("a")["refreshToken"], w.good("a"))
                self.fine(w)

    def test_a_session_that_does_not_stop(self):
        for act, stays in ("renew:a", "a"), ("login:a", "a"), ("rename:a", "b"):
            with self.subTest(act):
                w = self.world()
                self.order(w, "use", "b", code=1, ON="sleep", WHEN="after", ACT=act,
                           says=["did not hold", f"the one in use is '{stays}' ({email(stays)})"])
                self.assertTrue(w.is_on(stays))
                self.fine(w)

    def test_no_network(self):
        w = self.world().offline()
        r = self.order(w, "use", "b", says="verify: the server can't confirm yet (no answer)")
        self.assertNotIn("expired", r.stdout)
        self.assertTrue(w.is_on("b"))

    def test_a_third_account(self):
        w = self.world(saved="abc")
        self.order(w, "use", "b", code=1, ON="sleep", WHEN="after", ACT="renew:c", says=["did not hold", "'c'"])
        self.assertTrue(w.is_on("c"))
        self.fine(w)


class Save(WorldCase):
    def after_login(self, **kw):
        w = self.world(**kw)
        w.store("a", w.live())
        w.login("c")
        return w

    def test_right_after_login(self):
        for uuid in (True, False):
            with self.subTest(uuid=uuid):
                w = self.after_login(uuid=uuid)
                self.assertEqual(self.order(w, "save", "c").stdout, f"saved 'c' ({email('c')})\n")
                self.assertEqual(w.stored("c"), w.live())
                self.assertEqual(w.read("store/c/account.json"), w.keys("c"))
                self.fine(w)

    def test_offline(self):
        w = self.after_login().offline()
        self.order(w, "save", "c", says=["saved 'c'", "the server could not confirm", "no answer"])
        self.assertEqual(w.stored("c"), w.live())
        self.fine(w)

    def test_offline_without_account_uuid(self):
        w = self.after_login(uuid=False).offline()
        self.refused(w, "save", "c", says=["cannot tell", "with network"])
        w.offline(False)
        self.order(w, "save", "c", says="saved 'c'")

    def test_expired_without_account_uuid(self):
        w = self.world(uuid=False).expire_live()
        for order in ("save", "a"), ("use", "b"):
            self.refused(w, *order, says=["cannot tell", "send any prompt in Claude Code"])

    def test_the_server_answers_something_else(self):
        w = self.world(uuid=False)
        w.write("server/status", 429)
        self.refused(w, "save", "a", says="HTTP 429")

    def test_evidence_that_disagrees(self):
        w = self.world(renewed=False).offline()
        w.live({**w.live(), "accountUuid": "uuid-b"})
        self.refused(w, "save", "a", says="cannot tell")

    def test_the_previous_one_stays_a_generation(self):
        w = self.world()
        old = w.stored("a")
        for _ in range(2):   # the second one has the same tokens
            self.order(w, "save", "a")
            self.assertEqual(w.read("store/a/oauth.previous.json"), old)
        self.fine(w)

    def test_not_logged_in(self):
        w = self.world()
        w.write("home/.claude/.credentials.json", {"mcpOAuth": {"x": {"accessToken": "mcp"}}})
        self.refused(w, "save", "a", says="not logged in")
        self.order(w, "use", "b")   # there is nothing to lose
        self.assertTrue(w.is_on("b"))

    def test_a_login_that_appears_in_the_middle(self):
        # Logged out, and /login of an account that is not saved while the order runs.
        w = self.world(renewed=False)
        w.write("home/.claude/.credentials.json", {"mcpOAuth": {"x": {"accessToken": "mcp"}}})
        self.order(w, "use", "b", code=1, says="not made", WHEN="after", ACT="login:c",
                   ON=f"mktemp {w.dir}/home/.claude/.credentials.json.ca-XXXXXX")
        self.assertTrue(w.is_on("c"))
        self.assertEqual({p.name for p in (w.dir / "store").iterdir()}, {"a", "b", ".backup", ".lock"})
        self.fine(w)

    def test_a_login_without_access_token(self):
        w = self.world()
        w.live({k: v for k, v in w.live().items() if k != "accessToken"})
        self.order(w, "save", "a", says="the server could not confirm")

    def test_a_renewal_while_the_server_answers(self):
        w = self.world()
        self.order(w, "save", "a", ON="curl", ONCE=1, WHEN="after", ACT="renew:a")
        self.assertEqual(w.stored("a")["refreshToken"], w.good("a"))

    def test_a_login_that_does_not_stop_changing(self):
        w = self.world()
        self.order(w, "save", "a", code=1, says="keep writing", ON="curl", WHEN="after", ACT="renew:a")
        self.fine(w)

    def test_names_that_are_not_a_folder_of_the_store(self):
        w = self.world()
        for name in ".", "..", ".backup", "-x", "a/b", "":
            with self.subTest(name):
                self.refused(w, "save", name, says="invalid name")

    def test_flock_is_needed_only_to_write(self):
        w = self.world()
        with tempfile.TemporaryDirectory() as d:
            for command in COMMANDS:
                if command != "flock":
                    (Path(d) / command).symlink_to(BIN / command)
            self.order(w, "list", PATH=d)
            self.order(w, "whoami", PATH=d)
            self.refused(w, "use", "b", PATH=d, says="missing command: flock")


class FailedWrites(WorldCase):
    def test_a_full_disk(self):
        # ~/.claude.json is larger than what can be written.
        w = self.world()
        w.write("home/.claude.json", {**w.read("home/.claude.json"), "projects": {str(n): "x" * 90 for n in range(400)}})
        before = w.files()
        r = subprocess.run(["/usr/bin/bash", "-c", 'ulimit -c 0 -f 16; exec /usr/bin/bash "$@"', "x", str(ACCOUNT), "use", "b"],
                           env=w.env(), capture_output=True, text=True, timeout=60, restore_signals=False)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("the switch was not made", r.stderr)
        after = w.files()
        for name in "home/.claude/.credentials.json", "home/.claude.json", "store/b/oauth.json":
            self.assertEqual(after[name], before[name])
        self.assertEqual({n.split("/")[-1] for n in after} - {n.split("/")[-1] for n in before} -
                         {"credentials.json", "claude.json", "oauth.previous.json"}, set())

    def test_the_name_cannot_be_written_after_the_tokens(self):
        w = self.world()
        good = w.live()
        self.order(w, "use", "b", code=1, ON=f"mv {w.dir}/home/.claude.json", ACT="fail",
                   says=["cannot write", "the login in use is 'a'"])
        self.assertEqual(w.live(), good)
        self.assertTrue(w.is_on("a"))
        self.fine(w)

    def test_a_file_that_is_not_json(self):
        w = self.world()
        good = w.live()
        self.order(w, "use", "b", code=1, ON=f"mv {w.dir}/home/.claude/.credentials.json", WHEN="after", ACT="garbage",
                   says=["cannot write", "the login in use is 'a'"])
        self.assertEqual(w.live(), good)
        self.refused(w, "use", "b", says=".claude.json is not valid JSON")
        w.name("a")
        self.order(w, "use", "b")
        self.fine(w)

    def test_a_damaged_target(self):
        for damage in "", json.dumps({"accessToken": "at-b-1", "refreshToken": ""}):
            w = self.world()
            (w.dir / "store/b/oauth.json").write_text(damage)
            self.refused(w, "use", "b", says="damaged")


class UsageRunsTheActiveLoginAsItIs(WorldCase):
    """claude-usage 2.1.1: an account that became the active one while its lock was waited for."""

    def ping(self, active_at_the_end):
        w = self.world(usage="ab")
        home = w.dir / "home"
        fakes = w.dir / "fakes"
        fakes.mkdir()
        lock = w.dir / "usage/b/sandbox.lock"
        for name in ("claude", "podman"):
            (fakes / name).write_text(f'#!/usr/bin/bash\nflock -n "{lock}" true && free=free || free=held\n'
                                      f'echo "{name} $free" >>"{w.dir}/ran"\necho "{{}}"\n')
            (fakes / name).chmod(0o755)
        # A 'claude-account use b' that has the lock now, and that ends with b as the active one.
        hold = subprocess.Popen(
            ["/usr/bin/bash", "-c", 'exec 8>"$1"; flock 8; echo held; sleep 0.4; [[ -z $2 ]] || cp "$2" "$3"', "x",
             str(lock), str(w.dir / "keys-b.json") if active_at_the_end else "", str(home / ".claude.json")],
            stdout=subprocess.PIPE, text=True, env={"PATH": "/usr/bin"})
        self.addCleanup(hold.stdout.close)
        self.addCleanup(hold.wait)
        self.assertEqual(hold.stdout.readline(), "held\n")
        env = {**w.env(), "PATH": f"{fakes}:/usr/bin"}
        r = subprocess.run(["/usr/bin/bash", "-c", f"source {USAGE}; select_account b claude; claude_exec -p ping"],
                           env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        return (w.dir / "ran").read_text().splitlines()

    def test_it_became_the_active_one(self):
        self.assertEqual(self.ping(True), ["claude free"])

    def test_it_did_not(self):
        self.assertEqual(self.ping(False), ["podman held"])


if __name__ == "__main__":
    unittest.main()
