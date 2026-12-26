"""Unit tests for plugins/meter/bin/claude-meter (stdlib only).

Each test makes up the files it needs in a throwaway HOME, so nothing real is read.
Run from the repository root:  python3 -m unittest discover -s tests -v
"""
import contextlib
import fcntl
import hashlib
import importlib.machinery
import importlib.util
import io
import itertools
import json
import os
import random
import re
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / "plugins/meter"
SCRIPT = PLUGIN / "bin/claude-meter"

_loader = importlib.machinery.SourceFileLoader("claude_meter", str(SCRIPT))
_spec = importlib.util.spec_from_loader("claude_meter", _loader)
cm = importlib.util.module_from_spec(_spec)
_loader.exec_module(cm)

WORK = "aaaaaaaa-0000-4000-8000-00000000000a"
PERSONAL = "bbbbbbbb-0000-4000-8000-00000000000b"
OPUS = "claude-opus-5-6"
START = datetime(2026, 3, 2, 10, tzinfo=timezone.utc)    # a Monday
ZONE = "EST5EDT,M3.2.0,M11.1.0"    # New York by its rules, so that no file of zones is needed


def sid(n):
    """The id of a made-up session: its first 8 characters tell which."""
    return f"{n:08x}-0000-4000-8000-000000000000"


def iso(minutes):
    return (START + timedelta(minutes=minutes)).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def hashed(session, account):
    return hashlib.sha256(f"{session}:{account}".encode()).hexdigest()


def request(session, ref, account=None, of=None):
    """The line of a request; `of` is the session whose id is in the hash, when a fork copied the line."""
    line = {"type": "api-request", "sessionId": session, "id": ref, "timestamp": iso(0)}
    return {**line, "account": hashed(of or session, account)} if account else line


def owner(session, account):
    return {"type": "session-owner", "sessionId": session, "accountUuid": account, "organizationUuid": PERSONAL}


def answer(key, session, minute=0, output=10, cwd=None, ref=None, model=OPUS, usage=None, **more):
    line = {"type": "assistant", "sessionId": session, "timestamp": iso(minute), "entrypoint": "cli", "version": "2.1.358",
            "effort": "medium", "message": {"id": key, "model": model, "usage": {
                "input_tokens": 2, "cache_creation_input_tokens": 30, "cache_read_input_tokens": 400, "output_tokens": output,
                "cache_creation": {"ephemeral_5m_input_tokens": 10, "ephemeral_1h_input_tokens": 20},
                "server_tool_use": {"web_search_requests": 0, "web_fetch_requests": 0},
                "service_tier": "standard", "speed": "standard", "inference_geo": "global", **(usage or {})}}, **more}
    if cwd:
        line["cwd"] = str(cwd)
    if ref:
        line["requestRef"] = ref
    return line


def usd(dollars):
    """The usage of a response that costs so many dollars, all of them in output of Opus."""
    return {"input_tokens": 0, "cache_creation_input_tokens": 0, "cache_creation": None, "cache_read_input_tokens": 0,
            "output_tokens": round(dollars * 1e6 / 20)}


def jsonl(*lines):
    return "".join(x if isinstance(x, str) else json.dumps(x, separators=(",", ":")) + "\n" for x in lines)


class Output(io.StringIO):
    tty = False

    def isatty(self):
        return self.tty


class Case(unittest.TestCase):
    zone = "UTC"

    def setUp(self):
        # Not TMPDIR: inside an agent-box it is a folder of the box, and every project here would be the one of that box.
        tmp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(tmp.cleanup)
        self.home = Path(os.path.realpath(tmp.name)) / "me"
        self.api = self.home / "projects/api"
        self.api.mkdir(parents=True)
        self.addCleanup(os.umask, os.umask(0o022))    # the command changes it
        self.addCleanup(time.tzset)
        env = mock.patch.dict(os.environ, {"HOME": str(self.home), "PATH": "/usr/bin:/bin", "TZ": self.zone, "COLUMNS": "200"}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        time.tzset()
        self.state = self.home / ".local/state"
        self.ledger = self.home / ".local/share/claude-meter/meter.db"

    def write(self, name, *lines, folder="-p", mtime=None, root=None):
        """A transcript. `name` is a session number, or the path of the file in its folder."""
        path = (root or self.home / ".claude/projects") / folder / (f"{sid(name)}.jsonl" if isinstance(name, int) else name)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(jsonl(*lines))
        if mtime is not None:
            os.utime(path, (mtime, mtime))
        return path

    def account(self, name, uuid):
        path = self.home / f".local/share/claude-accounts/{name}/account.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"oauthAccount": {"accountUuid": uuid, "emailAddress": "someone@example.com",
                                                     "displayName": "Some One", "organizationName": "Some Org"}}))

    def box(self, project="github.com/me/api", kind="srt"):
        return self.state / "agent-box" / project / kind

    def repository(self, path, origin=None):
        (path / ".git").mkdir(parents=True, exist_ok=True)
        (path / ".git/config").write_text("[core]\n\tbare = false\n" + (f'[remote "origin"]\n\turl = {origin}\n' if origin else ""))
        return path

    def brief(self, name, title="A task", folder="-p/archive"):
        path = self.state / "claude-handoffs" / folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"\n# {title}\n\n- Date: today\n")
        return path

    def readings(self, account, *readings):
        path = self.home / f".local/share/claude-usage/{account}/usage.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(jsonl(*({"ts": ts, "event": "check", "weekly_used_percent": used, "weekly_resets_at": reset} for ts, used, reset in readings)))

    def run_it(self, *argv, code=0):
        out, err = Output(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                got = cm.main([str(a) for a in argv])
            except SystemExit as e:
                got = e.code
        self.stderr = err.getvalue()
        self.assertEqual(got, code, self.stderr or out.getvalue())
        return out.getvalue()

    def ingest(self):
        return json.loads(self.run_it("ingest", "--json"))

    def report(self, *argv, since="all"):
        return json.loads(self.run_it("report", "--json", "--since", since, *argv))

    def rows(self, by, *argv, value="responses", since="all"):
        """{key: value} of a report; the key is a tuple when there are several."""
        keys = by.split(",")
        rows = self.report("--by", by, "--top", "0", *argv, since=since)["rows"]
        return {tuple(r[k] for k in keys) if keys[1:] else r[by]: r[value] for r in rows}

    def query(self, sql, *values):
        with contextlib.closing(sqlite3.connect(self.ledger)) as db:
            return db.execute(sql, values).fetchall()


class Responses(Case):
    def test_the_lines_of_a_response_count_once_with_the_most_output_and_the_first_time(self):
        self.write(1, answer("msg_1", sid(1), 5, output=1), answer("msg_1", sid(1), 3, output=50), answer("msg_1", sid(1), 4, output=9))
        self.assertEqual(self.ingest()["new"], 1)
        row, = self.report()["rows"]
        self.assertEqual({k: row[k] for k in ("responses", "input", "cache_write_5m", "cache_write_1h", "cache_read", "output")},
                         {"responses": 1, "input": 2, "cache_write_5m": 10, "cache_write_1h": 20, "cache_read": 400, "output": 50})
        self.assertEqual(self.report()["coverage"]["first_response"]["iso"], "2026-03-02T10:03:00+00:00")

    def test_the_same_response_in_two_files_of_a_session_counts_once(self):
        """In either order: the file that sorts first is read first."""
        for i, (first, second) in enumerate(((3, 40), (40, 3))):
            self.write(f"{sid(i)}.jsonl", answer(f"msg_{i}", sid(i), 5, output=first), folder="-a")
            self.write(f"{sid(i)}.jsonl", answer(f"msg_{i}", sid(i), 5, output=second), folder="-b")
        self.assertEqual(self.rows("session", value="output"), {sid(0): 40, sid(1): 40})

    def test_what_is_no_response_is_skipped(self):
        self.write(1, answer("msg_1", sid(1), model="<synthetic>"), {"type": "user", "x": {"usage": 1, "y": "assistant session-owner"}},
                   {"type": "user", "text": "api-request account"}, answer("msg_2", sid(1)))
        done = self.ingest()
        self.assertEqual((done["new"], done["lines_lost"], done["fields_ignored"]), (1, 0, 0))

    def test_a_space_after_a_colon_loses_nothing(self):
        self.account("work", WORK)
        self.write(1, *(json.dumps(x) + "\n" for x in (owner(sid(1), PERSONAL), request(sid(1), "a", WORK), answer("msg_1", sid(1), ref="a"))))
        self.write(2, *(json.dumps(x, separators=(" , ", " : ")) + "\n" for x in (owner(sid(2), PERSONAL), answer("msg_2", sid(2)))))
        self.assertEqual(self.rows("account"), {"work": 1, "account-bbbbbbbb": 1})

    def test_a_text_that_only_some_lines_of_a_response_have_is_kept(self):
        some, none = answer("msg_1", sid(1), 1, attributionSkill="meter:meter"), answer("msg_1", sid(1), 1, effort=None)
        for lines in ((some, none), (none, some)):
            self.setUp()
            self.write(1, *lines)
            self.ingest()
            self.assertEqual(self.query("SELECT (SELECT text FROM texts WHERE n = attribution_skill), (SELECT text FROM texts WHERE n = effort) FROM responses"),
                             [("meter:meter", "medium")])

    def test_what_cannot_be_recovered_later_is_kept(self):
        self.write(1, answer("msg_1", sid(1), ref="ref-1", agentId="a1", entrypoint="sdk-cli", attributionAgent="Explore", attributionSkill="meter:meter",
                             attributionPlugin="meter", usage={"service_tier": "priority", "cache_creation_input_tokens": 70,
                                                               "server_tool_use": {"web_search_requests": 1, "web_fetch_requests": 4},
                                                               "output_tokens_details": {"thinking_tokens": 7}}))
        self.write(2, answer("msg_2", sid(2)))
        self.ingest()
        texts = ("service_tier", "entrypoint", "version", "effort", "agent", "attribution_agent", "attribution_skill", "attribution_plugin")
        columns = ", ".join(f"(SELECT text FROM texts WHERE n = {x})" for x in texts)
        self.assertEqual(self.query(f"SELECT request_ref, fetches, thinking, cache_creation, write_5m, write_1h, {columns} FROM responses ORDER BY id"), [
            ("ref-1", 4, 7, 70, 50, 20, "priority", "sdk-cli", "2.1.358", "medium", "a1", "Explore", "meter:meter", "meter"),
            (None, 0, 0, 30, 10, 20, "standard", "cli", "2.1.358", "medium", None, None, None, None)])

    def test_a_write_without_its_parts_is_of_5_minutes(self):
        for i, (split, five, hour) in enumerate(((None, 30, 0), ({}, 30, 0), ({"ephemeral_1h_input_tokens": 25}, 5, 25),
                                                 ({"ephemeral_5m_input_tokens": 30}, 30, 0), ([], 30, 0),
                                                 ({"ephemeral_5m_input_tokens": 20, "ephemeral_1h_input_tokens": 40}, 20, 40))):
            self.write(i, answer(f"msg_{i}", sid(i), usage={"cache_creation": split}))
            row, = self.report("--session", sid(i))["rows"]
            self.assertEqual((row["cache_write_5m"], row["cache_write_1h"]), (five, hour), split)

    def test_subagents_belong_to_their_session(self):
        self.write(1, request(sid(1), "r1", WORK), answer("msg_1", sid(1), ref="r1", cwd=self.api))
        self.write(f"{sid(1)}/subagents/agent-a1.jsonl", request(sid(1), "r2"), answer("msg_2", sid(1), 1, ref="r2", agentId="a1", cwd="/other"))
        self.write(f"{sid(1)}/subagents/workflows/deep/agent-a2.jsonl", answer("msg_3", sid(1), 2, agentId="a2"))
        self.account("work", WORK)
        self.assertEqual(self.rows("session,project,account"), {(sid(1), str(self.api), "work"): 3})

    def test_only_numbers_ids_names_times_and_paths_are_kept(self):
        line = answer("msg_1", sid(1), cwd=self.api)
        line["message"]["content"] = [{"type": "text", "text": "a private answer"}]
        self.write(1, {"type": "user", "message": {"content": "a private question"}}, {"type": "ai-title", "aiTitle": "a private title"}, line)
        self.brief(f"20260302-100000-{sid(1)[:8]}.claimed-{sid(2)[:8]}.md", "a private brief")
        self.account("work", WORK)
        self.run_it("report", "--by", "chain")
        kept = b"".join(p.read_bytes() for p in self.ledger.parent.iterdir())
        for text in (b"private", b"someone", b"example.com", b"Some"):
            self.assertNotIn(text, kept)


class Forks(Case):
    """A fork copies the first lines of a session with its own id in them. `of` is the session that says it first."""

    def build(self, first, fork, account=WORK, runs=1, newest_first=False, marked=False):
        """Where msg_1 and msg_2, which both have, end up. In one run the file whose name sorts first is read first."""
        self.setUp()
        self.account("work", WORK)
        a = first, *self.told(first, first, account), answer("own", sid(first), 9)
        b = fork, *self.told(fork, first, account, marked), answer("new", sid(fork), 8)
        for name, *lines in (b, a) if newest_first else (a, b):
            self.write(name, *lines)
            if runs == 2:
                self.ingest()
        return self.rows("session,account")

    def told(self, session, of, account, marked=False):
        for i in (1, 2):
            yield request(sid(session), f"r{i}", account, of=sid(of))
            yield answer(f"msg_{i}", sid(session), i, ref=f"r{i}", **({"forkedFrom": {"sessionId": sid(of), "messageUuid": "x"}} if marked else {}))

    WAYS = list(itertools.product((1, 2), (False, True)))

    def test_the_session_that_explains_the_hash_has_it_in_any_order(self):
        for first, (runs, newest_first) in itertools.product((1, 5), self.WAYS):
            got = self.build(first, 3, runs=runs, newest_first=newest_first)
            self.assertEqual(got, {(sid(first), "work"): 3, (sid(3), None): 1}, (first, runs, newest_first))

    def test_the_hash_wins_over_all_the_rest(self):
        self.account("work", WORK)
        self.write(5, *self.told(5, 5, WORK, marked=True))
        self.write(1, answer("early", sid(1), 0), *self.told(1, 5, WORK))
        self.assertEqual(self.rows("session"), {sid(5): 2, sid(1): 1})

    def test_without_a_hash_that_decides_the_one_that_is_not_marked_has_it(self):
        for account, first, (runs, newest_first) in itertools.product((None, PERSONAL), (1, 5), self.WAYS):
            got = self.build(first, 3, account=account, runs=runs, newest_first=newest_first, marked=True)
            self.assertEqual(got, {(sid(first), None): 3, (sid(3), None): 1}, (account, first, runs, newest_first))
        self.setUp()    # and it wins over an earlier start
        self.write(1, answer("early", sid(1), 0), *self.told(1, 5, None, marked=True))
        self.write(5, *self.told(5, 5, None))
        self.assertEqual(self.rows("session"), {sid(5): 2, sid(1): 1})

    def test_then_the_session_with_the_earliest_response(self):
        self.write(2, answer("msg_1", sid(2), 1), answer("msg_2", sid(2), 2))
        self.write(1, answer("msg_2", sid(1), 2), answer("msg_3", sid(1), 3))
        self.assertEqual(self.rows("session"), {sid(1): 1, sid(2): 2})

    def test_and_then_the_smallest_id_whatever_the_age_of_the_files(self):
        a, b = 0x12, 0x21
        for old, (runs, newest_first) in itertools.product((a, b), self.WAYS):
            self.setUp()
            for n in (b, a) if newest_first else (a, b):
                self.write(n, *self.told(n, n, None), mtime=10 if n == old else 9000)
                if runs == 2:
                    self.ingest()
            self.assertEqual(self.rows("session"), {sid(a): 2})
            self.write(a, *self.told(a, a, None), answer("more", sid(a), 60), mtime=90_000)    # it goes on
            self.assertEqual(self.rows("session"), {sid(a): 3})

    def test_a_line_that_is_not_marked_is_enough(self):
        plain, marked = answer("msg_1", sid(5), 1), answer("msg_1", sid(5), 1, forkedFrom={"sessionId": sid(9)})
        for lines in ((plain, marked), (marked, plain)):
            self.setUp()
            self.write(1, answer("msg_1", sid(1), 1, forkedFrom={"sessionId": sid(5)}))
            self.write(5, *lines)
            self.assertEqual(self.rows("session"), {sid(5): 1})

    def test_an_account_saved_later_moves_it_to_its_session_after_the_transcripts_are_gone(self):
        files = [self.write(1, *self.told(1, 2, WORK)), self.write(2, owner(sid(2), PERSONAL), *self.told(2, 2, WORK, marked=True))]
        self.assertEqual(self.rows("session,account"), {(sid(1), None): 2})
        for path in files:
            path.unlink()
        self.account("work", WORK)
        self.assertEqual(self.rows("session,account"), {(sid(2), "work"): 2})
        self.assertEqual(self.query("SELECT r.id, s.id, s.owner, c.forked, (SELECT text FROM texts WHERE n = c.hash) FROM copies c "
                                    "JOIN responses r ON r.n = c.response JOIN sessions s ON s.n = c.session WHERE r.id = 'msg_1' ORDER BY s.id"),
                         [("msg_1", sid(1), None, 0, hashed(sid(2), WORK)), ("msg_1", sid(2), PERSONAL, 1, hashed(sid(2), WORK))])

    def test_the_usage_is_the_greatest_of_all_the_copies(self):
        self.write(1, answer("msg_1", sid(1), 3, output=5))
        self.write(2, answer("msg_1", sid(2), 3, output=70))
        self.assertEqual(self.rows("session", value="output"), {sid(1): 70})

    def test_any_order_and_any_number_of_runs_give_the_same(self):
        rng = random.Random(7)
        for turn in range(25):
            files = {}
            for n in range(1, 7):
                lines, minute = [], rng.randrange(0, 50)
                if files and rng.random() < 0.6:    # a fork of another: some of its lines, with this id
                    of = rng.choice(list(files))
                    lines = [json.loads(json.dumps(x).replace(sid(of), sid(n))) for x in files[of][0][:rng.randrange(1, 9)]]
                    for x in lines if rng.random() < 0.5 else ():
                        x["forkedFrom"] = {"sessionId": sid(of)}
                for i in range(rng.randrange(1, 5)):
                    ref, who = f"r{n}-{i}", rng.choice((None, WORK, PERSONAL))
                    lines += [request(sid(n), ref, who), answer(f"msg_{n}_{i}", sid(n), minute + i, rng.randrange(1, 99), ref=ref)]
                if rng.random() < 0.5:
                    lines.insert(0, owner(sid(n), WORK))
                files[n] = lines, rng.randrange(1000, 9000)
            answers = []
            for runs in (1, 2, 4):
                self.setUp()
                self.account("work", WORK)
                self.account("personal", PERSONAL)
                order = rng.sample(list(files), len(files))
                for i in range(runs):
                    for n in order[i::runs]:
                        self.write(n, *files[n][0], mtime=files[n][1])
                    self.ingest()
                answers.append(self.query("SELECT r.id, s.id, r.at, r.output, a.name, r.known FROM responses r JOIN sessions s "
                                          "ON s.n = r.session LEFT JOIN accounts a ON a.n = r.account ORDER BY r.id"))
            self.assertEqual(answers[0], answers[1], turn)
            self.assertEqual(answers[0], answers[2], turn)


class Incremental(Case):
    def dump(self):
        with contextlib.closing(sqlite3.connect(self.ledger)) as db:
            return [line for line in db.iterdump() if "last_read" not in line]

    def test_a_second_run_changes_nothing(self):
        self.account("work", WORK)
        self.write(1, request(sid(1), "r", WORK), answer("msg_1", sid(1), ref="r", cwd=self.api))
        self.write(2, answer("msg_1", sid(2), cwd="/gone"), answer("msg_2", sid(2), cwd="/gone"))
        self.assertEqual({k: v for k, v in self.ingest().items() if k != "seconds"},
                         {"schema": 1, "read": 2, "unchanged": 0, "unreadable": 0, "new": 2, "updated": 1, "lines_lost": 0, "fields_ignored": 0})
        before = self.dump()
        self.assertEqual({k: v for k, v in self.ingest().items() if k != "seconds"},
                         {"schema": 1, "read": 0, "unchanged": 2, "unreadable": 0, "new": 0, "updated": 0, "lines_lost": 0, "fields_ignored": 0})
        self.assertEqual(self.dump(), before)

    def test_a_file_that_grows_is_read_again_and_one_that_is_deleted_stays(self):
        path = self.write(1, answer("msg_1", sid(1), output=5))
        self.ingest()
        with open(path, "a", encoding="utf-8") as f:
            f.write(jsonl(answer("msg_1", sid(1), output=8), answer("msg_2", sid(1), 1, output=1)))
        done = self.ingest()
        self.assertEqual((done["read"], done["new"], done["updated"]), (1, 1, 1))
        path.unlink()
        self.assertEqual(self.ingest()["read"], 0)
        self.assertEqual(self.rows("session", value="output"), {sid(1): 9})

    def test_a_last_line_cut_in_half_counts_once_it_is_whole(self):
        whole = jsonl(answer("msg_2", sid(1), 1))
        path = self.write(1, answer("msg_1", sid(1)), whole[:-30])
        done = self.ingest()
        self.assertEqual((done["new"], done["lines_lost"]), (1, 1))
        self.assertIn("Not as expected in the transcripts: 1 lines lost, 0 fields ignored.", self.run_it("report", "--since", "all"))
        path.write_text(jsonl(answer("msg_1", sid(1))) + whole)
        done = self.ingest()
        self.assertEqual((done["new"], done["updated"], done["lines_lost"]), (1, 0, 0))
        self.assertEqual(self.report()["coverage"]["lines_lost"], 0)
        self.assertNotIn("Not as expected", self.run_it("report", "--since", "all"))

    def test_what_is_added_while_a_file_is_read_is_read_the_next_time(self):
        path, read = self.write(1, answer("msg_1", sid(1))), cm.read_transcript

        def slowly(f):
            found = read(f)
            with open(path, "a", encoding="utf-8") as more:
                more.write(jsonl(answer("msg_2", sid(1), 1)))
            return found

        with mock.patch.object(cm, "read_transcript", slowly):
            self.assertEqual(self.ingest()["new"], 1)
        done = self.ingest()
        self.assertEqual((done["read"], done["new"]), (1, 1))

    def test_a_run_that_is_killed_loses_nothing(self):
        self.account("work", WORK)
        self.write(1, request(sid(1), "r", WORK), answer("msg_1", sid(1), ref="r", cwd=self.api))
        self.write(2, answer("msg_2", sid(2), cwd=self.api))
        write = cm.Ledger.write

        def killed(ledger, n, key, *rest):
            write(ledger, n, key, *rest)
            if key == "msg_2":
                raise KeyboardInterrupt

        with mock.patch.object(cm.Ledger, "write", killed), self.assertRaises(KeyboardInterrupt):
            self.run_it("ingest")
        self.assertEqual(self.query("SELECT id FROM responses"), [("msg_1",)])
        self.assertEqual(len(self.query("SELECT path FROM files")), 1)
        with mock.patch.object(cm.Ledger, "settle", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.run_it("ingest")
        self.assertEqual(self.ingest()["read"], 0)
        self.assertEqual(self.rows("session,project,account"), {(sid(1), str(self.api), "work"): 1, (sid(2), str(self.api), None): 1})

    def test_a_line_too_long_is_skipped_without_the_rest(self):
        with mock.patch.object(cm, "MAX_LINE", 2000):
            self.write(1, answer("msg_1", sid(1)), answer("msg_2", sid(1), x="y" * 9000), answer("msg_3", sid(1)))
            done = self.ingest()
        self.assertEqual((done["new"], done["lines_lost"]), (2, 1))

    def test_nothing_to_read_is_no_error(self):
        self.assertEqual(self.ingest()["read"], 0)
        self.assertEqual(self.run_it("ingest", "--quiet"), "")
        self.assertRegex(self.run_it("ingest"), r"^0 transcripts read, 0 unchanged; 0 new responses, 0 updated; 0 lines lost, 0 fields ignored; [\d.]+ s\n$")
        self.assertIn("Nothing was used in this range.", self.run_it())

    def test_a_file_that_cannot_be_read_does_not_stop_the_others(self):
        self.write(1, answer("msg_1", sid(1)))
        self.write(2, answer("msg_2", sid(2)))
        real = open

        def refuse(path, *args, **kw):
            if str(path).endswith(f"{sid(1)}.jsonl"):
                raise PermissionError(13, "no", path)
            return real(path, *args, **kw)

        with mock.patch.object(cm, "open", refuse, create=True):
            done = self.ingest()
        self.assertEqual((done["read"], done["unreadable"]), (1, 1))
        self.assertEqual(self.ingest()["read"], 1)

    def test_pipes_and_links_are_left_out(self):
        self.write(1, answer("msg_1", sid(1)))
        folder = self.home / ".claude/projects/-p"
        os.mkfifo(folder / "pipe.jsonl")
        outside = self.home / "outside.jsonl"
        outside.write_text(jsonl(answer("msg_2", sid(2))))
        (folder / "link.jsonl").symlink_to(outside)
        (folder / "loop").symlink_to(folder)
        done = self.ingest()
        self.assertEqual((done["read"], done["unreadable"]), (1, 0))

    def test_a_project_folder_can_be_a_link(self):
        """Its owner moved it to another disk; in a box, agent-box lays one."""
        self.write(1, answer("msg_1", sid(1)), root=self.home / "disk")
        (self.home / ".claude/projects").mkdir(parents=True)
        (self.home / ".claude/projects/-p").symlink_to(self.home / "disk/-p")
        self.assertEqual(self.ingest()["new"], 1)


class Accounts(Case):
    def known(self):
        """response -> its account and how it is known"""
        names = {n: name or f"account-{uuid[:8]}" for n, uuid, name in self.query("SELECT n, uuid, name FROM accounts")}
        return {key: (names.get(account), cm.HOW[known]) for key, account, known in self.query("SELECT id, account, known FROM responses")}

    def test_measured_and_inferred_before_and_after_a_change_of_login(self):
        self.account("work", WORK)
        self.account("personal", PERSONAL)
        self.write(1, owner(sid(1), WORK), answer("msg_0", sid(1), 0),
                   request(sid(1), "a", PERSONAL), answer("msg_1", sid(1), 1, ref="a"), answer("msg_2", sid(1), 2),
                   request(sid(1), "b", WORK), answer("msg_3", sid(1), 3, ref="b"), answer("msg_4", sid(1), 4), answer("msg_5", sid(1), 5, ref="lost"))
        self.write(f"{sid(1)}/subagents/agent-a.jsonl", answer("sub_1", sid(1), 2), answer("sub_2", sid(1), 6))
        self.ingest()
        self.assertEqual(self.known(), {
            "msg_0": ("personal", "inferred"), "msg_1": ("personal", "measured"), "msg_2": ("personal", "inferred"), "sub_1": ("personal", "inferred"),
            "msg_3": ("work", "measured"), "msg_4": ("work", "inferred"), "msg_5": ("work", "inferred"), "sub_2": ("work", "inferred")})

    def test_the_owner_only_or_nothing(self):
        self.account("work", WORK)
        self.write(1, owner(sid(1), WORK), owner(sid(1), PERSONAL), answer("msg_1", sid(1)))
        self.write(2, owner(sid(2), "cccccccc-0000-4000-8000-00000000000c"), answer("msg_2", sid(2)))
        self.write(3, answer("msg_3", sid(3)))
        self.write(f"{sid(1)}/subagents/agent-a.jsonl", owner(sid(1), PERSONAL), answer("sub_1", sid(1)))
        self.ingest()
        self.assertEqual(self.known(), {"msg_1": ("work", "inferred"), "sub_1": ("work", "inferred"), "msg_2": ("account-cccccccc", "inferred"),
                                        "msg_3": (None, "unknown")})

    def test_a_session_that_goes_on_is_worked_out_again(self):
        self.account("work", WORK)
        path = self.write(1, answer("msg_1", sid(1)), answer("msg_2", sid(1), 1))
        self.ingest()
        self.assertEqual(set(self.known().values()), {(None, "unknown")})
        with open(path, "a", encoding="utf-8") as f:
            f.write(jsonl(request(sid(1), "a", WORK), answer("msg_3", sid(1), 2, ref="a"), answer("msg_4", sid(1), 3)))
        self.ingest()
        self.assertEqual(self.known(), {"msg_1": ("work", "inferred"), "msg_2": ("work", "inferred"), "msg_3": ("work", "measured"), "msg_4": ("work", "inferred")})

    def test_a_hash_that_no_account_explains_is_unknown_until_it_is_saved(self):
        self.account("work", WORK)
        self.write(1, owner(sid(1), WORK), request(sid(1), "a", PERSONAL), answer("msg_1", sid(1), 1, ref="a"), answer("msg_2", sid(1), 2))
        self.ingest()
        self.assertEqual(self.known(), {"msg_1": (None, "unknown"), "msg_2": ("work", "inferred")})
        self.account("personal", PERSONAL)
        self.assertEqual(self.ingest()["read"], 0)
        self.assertEqual(self.known(), {"msg_1": ("personal", "measured"), "msg_2": ("personal", "inferred")})

    def test_the_login_in_use_counts_and_a_name_follows_its_account(self):
        (self.home / ".claude.json").write_text(json.dumps({"oauthAccount": {"accountUuid": WORK, "emailAddress": "someone@example.com"}}))
        self.write(1, request(sid(1), "a", WORK), answer("msg_1", sid(1), ref="a"))
        self.assertEqual(self.rows("account"), {"account-aaaaaaaa": 1})
        self.account("old", WORK)
        self.assertEqual(self.rows("account"), {"old": 1})
        os.rename(self.home / ".local/share/claude-accounts/old", self.home / ".local/share/claude-accounts/new")
        self.assertEqual(self.rows("account"), {"new": 1})
        self.account("new", PERSONAL)    # the name is given to another one
        self.assertEqual(self.rows("account"), {"account-aaaaaaaa": 1})

    def test_other_folders(self):
        os.environ.update(CLAUDE_CONFIG_DIR=str(self.home / "conf"), CLAUDE_ACCOUNTS_DIR=str(self.home / "acc"), CLAUDE_METER_DIR=str(self.home / "led"))
        (self.home / "acc/work").mkdir(parents=True)
        (self.home / "acc/work/account.json").write_text(json.dumps({"oauthAccount": {"accountUuid": WORK}}))
        self.write(1, request(sid(1), "a", WORK), answer("msg_1", sid(1), ref="a"), root=self.home / "conf/projects")
        (self.home / "conf/.claude.json").write_text(json.dumps({"oauthAccount": {"accountUuid": PERSONAL}}))
        self.write(2, request(sid(2), "a", PERSONAL), answer("msg_2", sid(2), ref="a"), root=self.home / "conf/projects")
        self.assertEqual(self.rows("account"), {"work": 1, "account-bbbbbbbb": 1})
        self.assertTrue((self.home / "led/meter.db").exists())
        self.assertFalse(self.ledger.exists())


class Projects(Case):
    def project(self, cwd, n=1, **kw):
        """The project of a new session that starts in a folder and then changes to another."""
        self.write(n, answer(f"msg_{n}", sid(n), cwd=cwd), answer(f"msg_{n}b", sid(n), 1, cwd="/elsewhere"), **kw)
        return next(iter(self.rows("project", "--session", sid(n))))

    def test_the_top_of_the_repository_or_the_folder_itself(self):
        self.repository(self.api)
        (self.api / "src/deep").mkdir(parents=True)
        plain = self.home / "notes"
        plain.mkdir()
        self.assertEqual(self.project(self.api / "src/deep"), str(self.api))
        self.assertEqual(self.project(plain, 2), str(plain))
        self.assertEqual(self.rows("folder", "--session", sid(1)), {str(self.api / "src/deep"): 1, "/elsewhere": 1})

    def test_a_linked_worktree_is_its_main_repository(self):
        self.repository(self.api)
        tree = self.home / "api-fix"
        (tree / "src").mkdir(parents=True)
        for i, (link, want) in enumerate((
                (f"{self.api}/.git/worktrees/api-fix", self.api), ("../projects/api/.git/worktrees/api-fix", self.api),
                (f"{self.home}/bare/.bare/worktrees/x", self.home / "bare"), (f"{self.home}/api.git/worktrees/x", self.home / "api.git"),
                (f"{self.home}/.git/worktrees/x", tree), ("/other/place", tree))):    # the last but one: a repository of dotfiles
            (tree / ".git").write_text(f"gitdir: {link}\n")
            self.assertEqual(self.project(tree / "src", i), str(want), link)

    def test_a_submodule_is_its_own_project_and_so_are_its_worktrees(self):
        self.repository(self.api)
        module = self.api / "libs/core"
        module.mkdir(parents=True)
        (module / ".git").write_text("gitdir: ../../.git/modules/libs/core\n")
        inside = self.api / ".git/modules/libs/core"
        inside.mkdir(parents=True)
        (inside / "config").write_text("[core]\n\tworktree = ../../../../libs/core\n")
        self.assertEqual(self.project(module), str(module))
        tree = self.home / "core-fix"
        tree.mkdir()
        (tree / ".git").write_text(f"gitdir: {inside}/worktrees/core-fix\n")
        self.assertEqual(self.project(tree, 2), str(module))

    def test_a_folder_called_worktrees_is_nothing_special(self):
        self.assertEqual(self.project(self.repository(self.home / "worktrees")), str(self.home / "worktrees"))

    def test_a_repository_that_holds_the_home_folder_does_not_count(self):
        self.repository(self.home)
        self.repository(self.home.parent)
        self.assertEqual(self.project(self.api), str(self.api))
        self.assertEqual(self.project(self.home, 2), str(self.home))

    def test_a_link_is_resolved(self):
        self.repository(self.api)
        (self.home / "short").symlink_to(self.api)
        self.assertEqual(self.project(self.home / "short"), str(self.api))

    def test_a_folder_that_is_gone_is_of_the_longest_project_that_holds_it(self):
        self.repository(self.api)
        outer = self.home / "projects"
        gone = self.home / "projects/web/old"
        self.assertEqual(self.project(gone), str(gone))
        self.assertEqual(self.project(self.home, 2), str(self.home))    # it would hold everything: it holds nothing
        self.assertEqual(self.project(outer, 3), str(outer))
        self.assertEqual(self.rows("project", "--session", sid(1)), {str(outer): 2})
        self.assertEqual(self.project(self.api / "gone/deep", 4), str(self.api))    # its repository is still there
        lost = self.home / "lost"    # two that are gone, one in the other
        self.assertEqual(self.project(lost / "sub", 5), str(lost / "sub"))
        self.assertEqual(self.project(lost, 6), str(lost))
        self.assertEqual(self.rows("project", "--session", sid(5)), {str(lost): 2})

    def test_a_project_stays_when_its_folder_goes(self):
        self.repository(self.api)
        self.assertEqual(self.project(self.api / "src"), str(self.api))
        os.rename(self.api, self.home / "moved")
        path = self.home / f".claude/projects/-p/{sid(1)}.jsonl"
        path.write_text(path.read_text() + jsonl(answer("msg_9", sid(1), 9)))
        self.assertEqual(self.rows("project"), {str(self.api): 3})

    def test_a_box_joins_the_project_with_its_origin(self):
        """Whichever is read first, for each form of the URL; the box's own files are not read."""
        for url, box_first in itertools.product(("git@github.com:me/API.git", "https://user:s3cret@github.com/me/api.git/",
                                                 "ssh://git@github.com:22/me/api", "https://github.com/me/api"), (False, True)):
            self.setUp()
            self.repository(self.api, url)
            clone = self.repository(self.box() / "api", "https://github.com/someone/else")
            (self.box() / "home/.claude/projects").mkdir(parents=True)
            for local in (not box_first, box_first):
                if local:
                    self.assertEqual(self.project(self.api), str(self.api))
                else:
                    self.write(2, answer("msg_2", sid(2), cwd=clone))    # agent-box keeps these with the owner's
                    self.write(3, answer("msg_3", sid(3), cwd="/tmp/x"), root=self.box() / "home/.claude/projects")
                    small, read = cm.small, []
                    with mock.patch.object(cm, "small", lambda path, *a: read.append(path) or small(path, *a)):
                        self.ingest()
                    self.assertEqual([p for p in read if "agent-box" in p], [])
                    if box_first:
                        self.assertEqual(self.rows("project"), {"me/api": 2})
            self.assertEqual(self.rows("project"), {str(self.api): 4}, (url, box_first))
            self.assertEqual(self.rows("project", "--project", self.box() / "api"), {str(self.api): 4})
            self.assertNotIn(b"s3cret", self.ledger.read_bytes())

    def test_a_box_keeps_its_project_when_the_origin_changes(self):
        """The repository was renamed, and its folder went after that."""
        self.repository(self.api, "git@github.com:me/api.git")
        self.write(1, answer("msg_1", sid(1), cwd=self.api))
        self.write(2, answer("msg_2", sid(2), cwd=self.box() / "api"))
        self.assertEqual(self.rows("project"), {str(self.api): 2})
        self.repository(self.api, "git@github.com:me/api2.git")
        self.write(3, answer("msg_3", sid(3), cwd=self.box("github.com/me/api2") / "api2"))
        self.assertEqual(self.rows("project"), {str(self.api): 3})
        os.rename(self.api, self.home / "moved")
        self.write(4, answer("msg_4", sid(4), cwd=self.box() / "api"))
        self.assertEqual(self.rows("project"), {str(self.api): 4})
        self.repository(self.home / "new", "git@github.com:me/api.git")    # another repository takes the old name
        self.write(5, answer("msg_5", sid(5), 50, cwd=self.home / "new"))
        self.assertEqual(self.rows("project"), {str(self.api): 2, str(self.home / "new"): 3})

    def test_a_project_known_by_mistake_does_not_keep_the_box(self):
        """The first folder of a session is known only when its first file is read."""
        self.repository(self.api, "git@github.com:me/api.git")
        self.write(1, answer("msg_1", sid(1), 5, cwd=self.api))
        self.write(2, answer("msg_2", sid(2), cwd=self.box() / "api"))
        self.assertEqual(self.rows("project"), {str(self.api): 2})
        self.write(f"{sid(1)}.jsonl", answer("msg_0", sid(1), 1, cwd=self.home / "projects"), folder="-q")
        self.assertEqual(self.rows("project"), {str(self.home / "projects"): 2, "me/api": 1})

    def test_a_box_is_known_by_where_its_transcripts_are(self):
        """agent-box keeps those of the clone in the owner's folder, under the name that its path gives."""
        self.repository(self.api, "git@github.com:me/api.git")
        self.write(1, answer("msg_1", sid(1), cwd=self.api))
        (self.box() / "home/.claude/projects").mkdir(parents=True)
        slug = re.sub(r"[^A-Za-z0-9]", "-", str(self.box() / "api"))
        (self.box() / "home/.claude/projects" / slug).symlink_to(self.home / ".claude/projects" / slug)
        self.write(2, answer("msg_2", sid(2), cwd="/tmp/elsewhere"), folder=slug)
        self.write(f"{sid(2)}/subagents/agent-a.jsonl", answer("sub_2", sid(2), cwd=self.home), folder=slug)
        self.write(3, answer("msg_3", sid(3), cwd="/tmp/x"), folder=slug, root=self.box(kind="podman") / "home/.claude/projects")
        self.assertEqual(self.rows("project"), {str(self.api): 4})
        self.assertEqual(self.query("SELECT DISTINCT box FROM sessions ORDER BY box"), [("",), ("github.com/me/api",)])
        self.write(4, answer("msg_4", sid(4), cwd=self.box("github.com/me/gone") / "gone"))    # a box that is not there any more
        self.assertEqual(self.rows("project"), {str(self.api): 4, "me/gone": 1})

    def test_an_origin_that_is_a_path_joins_nothing(self):
        self.write(1, answer("msg_1", sid(1), cwd=self.box() / "api"))
        for i, url in enumerate(("/github.com/me/api", "github.com/me/api.git", "../github.com/me/api", "file:///github.com/me/api", "file://github.com/me/api",
                                 "./github.com:me/api", "git@github.com:/me/api", "C:/github.com/me/api", "https://github.com", "", "https://a:b@c@github.com/me/api"), 2):
            self.repository(self.api, url)
            self.write(i, answer(f"msg_{i}", sid(i), cwd=self.api))
            self.assertEqual(self.rows("project", "--session", sid(1)), {"me/api": 1}, url)
        for url in ("ssh://github.com/me/api", "github.com:me/api", "git://github.com/me/api.git/", "HTTPS://GitHub.com/Me/Api"):
            self.setUp()
            self.repository(self.api, url)
            self.write(1, answer("msg_1", sid(1), cwd=self.box() / "api"))
            self.write(2, answer("msg_2", sid(2), cwd=self.api))
            self.assertEqual(self.rows("project"), {str(self.api): 2}, url)

    def test_the_name_of_a_box_without_its_project(self):
        self.write(1, answer("msg_1", sid(1), cwd=self.box("github.com/containers/podman") / "podman/x"))
        for i, name in enumerate(("gitlab.com/group/sub/repo", "github.com/you/tool"), 2):
            self.write(i, answer(f"msg_{i}", sid(i), cwd="/tmp"), root=self.box(name, "podman") / "home/.claude/projects")
        self.assertEqual(self.rows("project"), {"containers/podman": 1, "group/sub/repo": 1, "you/tool": 1})
        self.assertEqual(self.rows("project", "--project", "tool"), {"you/tool": 1})

    def test_of_two_clones_the_one_with_the_earliest_response_has_the_box(self):
        for n, name in ((1, "zeta"), (2, "alpha")):
            clone = self.repository(self.home / name, "git@github.com:me/api.git")
            self.write(n, answer(f"msg_{n}", sid(n), n, cwd=clone))
        self.write(3, answer("msg_3", sid(3), 5, cwd=self.box() / "api"))
        self.assertEqual(self.rows("project"), {str(self.home / "zeta"): 2, str(self.home / "alpha"): 1})
        self.write(4, answer("msg_4", sid(4), 0, cwd=self.home / "alpha"))    # an older one comes later
        self.assertEqual(self.rows("project"), {str(self.home / "zeta"): 1, str(self.home / "alpha"): 3})

    def test_a_box_cannot_take_a_session_of_the_owner(self):
        """It writes its own transcripts, with any id in them."""
        self.account("work", WORK)
        self.write(1, owner(sid(1), WORK), answer("msg_1", sid(1), 5, cwd=self.api))
        self.write(1, owner(sid(1), PERSONAL), answer("fake", sid(1), 0, cwd="/evil"), root=self.box() / "home/.claude/projects", folder="-0")
        for _ in range(2):
            self.assertEqual(self.rows("project,account"), {(str(self.api), "work"): 2})
            (self.home / f".claude/projects/-p/{sid(1)}.jsonl").touch()

    def test_a_box_that_links_to_the_transcripts_of_the_owner_brings_nothing(self):
        self.write(1, answer("msg_1", sid(1), cwd=self.api))
        for kind, link in (("srt", ".claude"), ("podman", ".claude/projects/-p")):
            path = self.box(kind=kind) / "home" / link
            path.parent.mkdir(parents=True)
            path.symlink_to(self.home / link)
        self.assertEqual(self.ingest()["read"], 1)
        self.assertEqual(self.rows("project"), {str(self.api): 1})


class Handoffs(Case):
    def setUp(self):
        super().setUp()
        for n in range(1, 7):
            self.write(n, answer(f"msg_{n}", sid(n), n * 10, cwd=self.api))
        a, b, c, d, e = (sid(n)[:8] for n in range(1, 6))
        self.brief(f"20260302-101500-{a}.claimed-{b}.md", "First")
        self.brief(f"20260302-102500-{b}.claimed-{c}.md", "Second")
        self.brief(f"20260302-103000-{c}.closed.md", "Older")
        self.brief(f"20260302-103500-{c}.md", "Third: \033[31mred\033[0m\u202e " + "long " * 80, folder="-p")
        self.brief(f"20260302-104500-{d}.claimed-{e}.md", "Other")
        self.brief(f"20260302-104600-{e}.closed.md", "Closed")
        self.brief(f"20260302-104700-{e}.claimed-{a}.closed.md", "Not a link")
        self.brief("notes.md", "Nothing")

    def test_the_chains(self):
        rows = self.report("--by", "chain", "--sort", "time")["rows"]
        self.assertEqual([(r["chain"], r["sessions"], r["responses"], r["title"] and r["title"][:10]) for r in rows],
                         [(sid(6)[:8], 1, 1, None), (sid(4)[:8], 2, 2, "Not a link"), (sid(1)[:8], 3, 3, "Third: [31")])
        self.assertEqual((rows[2]["project"], rows[2]["start"]["iso"], rows[2]["end"]["iso"]),
                         (str(self.api), "2026-03-02T10:10:00+00:00", "2026-03-02T10:30:00+00:00"))

    def test_a_chain_that_went_to_another_project_shows_the_one_with_most_of_the_row(self):
        self.write(2, answer("msg_2", sid(2), 20, cwd="/new/home"), answer("msg_2b", sid(2), 21), answer("msg_2c", sid(2), 22))
        first = sid(1)[:8]
        for more, want in (((), "/new/home"), (("--project", self.api), str(self.api)), (("--session", sid(3)), str(self.api)),
                           (("--until", "2026-03-02 10:15"), str(self.api))):
            self.assertEqual(self.rows("chain", *more, value="project")[first], want, more)
        self.assertEqual(self.rows("chain,day", value="project")[first, "2026-03-02"], "/new/home")
        self.assertIn("  3 sessions · /new/home · ", self.run_it("report", "--since", "all", "--by", "chain"))

    def test_a_brief_that_is_a_link_has_no_title(self):
        """A box writes in its folder of briefs, and could make one lead to any file."""
        (self.home / "secret").write_text("# A secret\n")
        (self.state / f"claude-handoffs/-p/20260302-120000-{sid(6)[:8]}.md").symlink_to(self.home / "secret")
        self.assertIsNone(self.rows("chain", value="title")[sid(6)[:8]])

    def test_a_chain_is_found_by_any_of_its_sessions(self):
        for n in (1, 2, 3):
            self.assertEqual(self.rows("session", "--chain", sid(n)[:8], value="chain"), {sid(i): sid(1)[:8] for i in (1, 2, 3)})
        self.assertEqual(self.rows("session", "--chain", sid(6)[:8]), {sid(6): 1})
        self.run_it("report", "--chain", "ffffffff", code=2)
        self.assertIn("no session 'ffffffff'", self.stderr)

    def test_a_link_outlives_its_brief_and_a_session_that_is_not_in_the_ledger_still_joins(self):
        f, g, lost = sid(6)[:8], sid(7)[:8], "abcdef01"
        self.brief(f"20260302-110000-{f}.claimed-{lost}.md")
        last = self.brief(f"20260302-111000-{lost}.claimed-{g}.md")
        self.write(7, answer("msg_7", sid(7), 90))
        self.assertEqual(self.rows("chain")[f], 2)
        last.unlink()
        self.assertEqual(self.rows("chain")[f], 2)

    def test_a_chain_can_have_any_shape(self):
        a, d, e, f = (sid(n)[:8] for n in (1, 4, 5, 6))
        self.brief(f"20260302-120000-{f}.claimed-{f}.md")    # to itself
        self.assertEqual(self.rows("chain"), {a: 3, d: 2, f: 1})
        self.assertEqual(self.query("SELECT count(*) FROM handoffs WHERE author = next"), [(0,)])
        self.brief(f"20260302-120100-{e}.claimed-{f}.md")
        self.brief(f"20260302-120200-{d}.claimed-{f}.md")    # d has two next ones, and f two previous ones
        self.assertEqual(self.rows("chain"), {a: 3, d: 3})
        self.brief(f"20260302-120300-{f}.claimed-{a}.md")
        self.brief(f"20260302-120400-{a}.claimed-{d}.md")    # and round
        self.assertEqual(self.rows("chain"), {a: 6})
        self.assertEqual([r["session"][7] for r in self.report("--by", "session", "--sort", "time")["rows"]], ["6", "5", "4", "3", "2", "1"])

    def test_an_id_of_two_sessions_joins_nothing(self):
        twin = sid(2)[:-1] + "9"
        self.assertEqual(self.report("--by", "chain")["coverage"]["ambiguous_handoff_ids"], 0)
        self.write(f"{twin}.jsonl", answer("twin", twin, 200))
        data = self.report("--by", "chain")
        self.assertEqual(sorted((r["chain"], r["sessions"], (r["title"] or "")[:5]) for r in data["rows"])[:4],
                         [(sid(1)[:8], 1, "First"), (sid(2)[:8], 1, ""), (sid(2)[:8], 1, ""), (sid(3)[:8], 1, "Third")])
        self.assertEqual(data["coverage"]["ambiguous_handoff_ids"], 1)
        self.assertIn("Handoffs that join nothing, because their id is of two sessions: 1.", self.run_it("report", "--since", "all"))
        self.run_it("report", "--chain", sid(2)[:8], code=2)
        self.assertEqual(self.rows("session", "--chain", twin), {twin: 1})

    def test_a_brief_that_another_session_claims_changes_its_link(self):
        self.ingest()
        archive = self.state / "claude-handoffs/-p/archive"
        name = f"20260302-101500-{sid(1)[:8]}.claimed-"
        os.rename(archive / f"{name}{sid(2)[:8]}.md", archive / f"{name}{sid(6)[:8]}.md")
        self.assertEqual(self.rows("chain"), {sid(1)[:8]: 2, sid(2)[:8]: 2, sid(4)[:8]: 2})

    def test_the_text(self):
        with mock.patch.dict(os.environ, COLUMNS="100"):
            out = self.run_it("report", "--since", "all", "--by", "chain", "--sort", "time")
        line = next(x for x in out.splitlines() if "Third" in x)
        self.assertTrue(line.startswith("  3 sessions · ~/projects/api · 2026-03-02 10:10 → 2026-03-02 10:30 · Third: [31mred[0m long"), line)
        self.assertTrue(line.endswith("…"), line)
        self.assertEqual(len(line), 100)
        self.assertNotIn("\033", out)
        self.assertNotIn("\u202e", out)
        out = self.run_it("report", "--since", "all", "--by", "session", "--chain", sid(2)[:8])
        self.assertIn(f"{sid(2)[:8]} ", out)
        self.assertIn(f"  ~/projects/api · started 2026-03-02 10:20 · chain {sid(1)[:8]}\n", out)


class Prices(unittest.TestCase):
    TABLE = """
        claude-fable-5-2 8 10 16 0.2 40        claude-mythos-5-2 8 10 16 0.2 40
        claude-fable-5-1 10 12.5 20 0.25 50    claude-mythos-5-1 10 12.5 20 0.25 50
        claude-fable-5 10 12.5 20 1 50         claude-mythos-5 10 12.5 20 1 50
        claude-opus-5-6 4 5 8 0.2 20           claude-opus-5-5 4 5 8 0.2 20
        claude-opus-5 5 6.25 10 0.5 25         claude-opus-4-5 5 6.25 10 0.5 25
        claude-opus-4-6 5 6.25 10 0.5 25       claude-opus-4-7 5 6.25 10 0.5 25
        claude-opus-4-8 5 6.25 10 0.5 25       claude-opus-4 15 18.75 30 1.5 75
        claude-opus-4-1 15 18.75 30 1.5 75     claude-opus-4-0 15 18.75 30 1.5 75
        claude-sonnet-5-6 2 2.5 4 0.1 10       claude-sonnet-5-5 2 2.5 4 0.1 10
        claude-sonnet-5 2 2.5 4 0.2 10         claude-sonnet-4 3 3.75 6 0.3 15
        claude-sonnet-4-5 3 3.75 6 0.3 15      claude-sonnet-4-6 3 3.75 6 0.3 15
        claude-sonnet-4-0 3 3.75 6 0.3 15      claude-haiku-4-5 1 1.25 2 0.1 5
        claude-haiku-5-5 0.1 0.125 0.2 0.01 0.5
    """

    def cost(self, model, *tokens, speed="standard", geo="global", searches=0):
        return cm.cost(model, speed, geo, *tokens, searches)

    def test_every_price(self):
        found = re.findall(r"(claude-[a-z0-9-]+) ([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+)", self.TABLE)
        self.assertEqual({model for model, *_ in found}, set(cm.PRICES))
        for model, *prices in found:
            for i, price in enumerate(prices):
                one = [0] * 5
                one[i] = 100_000
                for name in (model, model + "-20260101", model + "[1m]", model + "-20260101[1m]"):
                    self.assertAlmostEqual(self.cost(name, *one), float(price) / 10, msg=(name, i))

    def test_haiku_costs_five_times_more_above_100000_tokens_in(self):
        self.assertAlmostEqual(self.cost("claude-haiku-5-5", 40_000, 10_000, 20_000, 30_000, 1_000_000),
                               (40_000 * 0.1 + 10_000 * 0.125 + 20_000 * 0.2 + 30_000 * 0.01) / 1e6 + 0.5)
        self.assertAlmostEqual(self.cost("claude-haiku-5-5", 40_001, 10_000, 20_000, 30_000, 1_000_000),
                               5 * ((40_001 * 0.1 + 10_000 * 0.125 + 20_000 * 0.2 + 30_000 * 0.01) / 1e6 + 0.5))
        self.assertAlmostEqual(self.cost("claude-haiku-4-5", 1_000_000, 0, 0, 0, 0), 1)

    def test_fast_the_us_and_searches(self):
        million = 1_000_000, 0, 0, 0, 0
        self.assertAlmostEqual(self.cost(OPUS, *million, speed="fast"), 8)
        self.assertAlmostEqual(self.cost("claude-sonnet-5-6", *million, speed="fast"), 2)
        self.assertAlmostEqual(self.cost(OPUS, *million, geo="us"), 4.4)
        self.assertAlmostEqual(self.cost("claude-mythos-5-2", *million, speed="fast", geo="us", searches=3), 8 * 2.2 + 0.03)
        for model in ("claude-opus-5-5", "claude-opus-5", "claude-fable-5-2"):
            self.assertAlmostEqual(self.cost(model, *million, speed="fast"), 2 * self.cost(model, *million))

    def test_a_model_that_is_not_there_has_no_price(self):
        for model in ("claude-opus-5-60", "claude-opus-5-7", "claude-opus-6", "claude-opus-4-9", "claude-opus-50", "claude-sonnet-4-7", "claude-sonnet-4-1",
                      "claude-haiku-5", "gemini-4", "", "claude-opus-5-7-20270101", "claude-opus-5-6-fast", "claude-opus-5-6-2026", "claude-opus-5-6-20260101-x",
                      "claude-opus-5-6[1m]-20260101", "claude-opus-5-6[1m", "xclaude-opus-5-6", "Claude-opus-5-6"):
            self.assertIsNone(self.cost(model, 1, 1, 1, 1, 1), model)


class NoPrice(Case):
    def test_its_tokens_count_and_its_cost_does_not(self):
        self.write(1, answer("msg_1", sid(1), model="claude-opus-9", cwd=self.api), answer("msg_2", sid(1), usage=usd(3), cwd=self.api),
                   answer("msg_3", sid(1), model=None, cwd=self.api))
        data = self.report("--by", "model")
        rows = {r["model"]: (r["usd"], r["share"], r["output"]) for r in data["rows"]}
        self.assertEqual(rows, {OPUS: (3.0, 100.0, 150_000), "claude-opus-9": (None, None, 10), None: (None, None, 10)})
        self.assertEqual(data["coverage"]["models_without_price"], {"claude-opus-9": 1, "unknown": 1})
        self.assertEqual((data["total"]["usd"], data["total"]["responses_without_price"], data["total"]["output"]), (3.0, 2, 150_020))
        self.assertIn("Responses with no price, whose cost is not here: claude-opus-9 1, unknown 1.", self.run_it("report", "--since", "all"))


class Weekly(Case):
    """Days are of March 2026; each has its usage at 12:00 and a reading of claude-usage at 20:00."""
    RESET = 1_772_800_000 + 86400 * 60

    def noon(self, day):
        return int(datetime(2026, 3, 1, 12, tzinfo=timezone.utc).timestamp()) + (day - 1) * 86400

    def usage(self, spent, name="work", uuid=WORK, n=1, cwd=None):
        """spent: day -> USD"""
        self.account(name, uuid)
        first = int(START.timestamp())
        self.write(n, owner(sid(n), uuid), *(answer(f"msg_{n}_{day}", sid(n), (self.noon(day) - first) / 60, usage=usd(dollars), cwd=cwd or self.api)
                                             for day, dollars in spent.items()))

    def told(self, used, reset=RESET, name="work"):
        """used: day -> the weekly figure in the evening"""
        self.readings(name, *((self.noon(day) + 8 * 3600, figure, reset) for day, figure in used.items()))

    def points(self, *readings):
        self.readings("work", *readings)
        return cm.weekly_points(cm.Places(), "work")

    def test_the_points_between_readings(self):
        r, week = self.RESET, 604_800
        for readings, want in (
                (((10, 5, r), (20, 9, r), (30, 9, r), (40, 12, r)), [0, 4, 0, 3]),        # the first one tells nothing
                (((10, 3, 15), (20, 7, 15 + week)), [0, 7]),                                # the reset had passed
                (((10, 90, r), (20, 3, r + week), (30, 5, r + week)), [0, 3, 2]),           # or the figure went down
                (((10, 40, r), (20, 43, r + 3600), (30, 43, r)), [0, 3, 0]),                # neither: only the clock moved
                (((10, 87, r), (20, 3, r), (30, 4, r)), [0, 3, 1]),                         # a reset out of schedule
                (((10, 50, r), (20, 45, r), (30, 47, r)), [0, 0, 2]),                       # a correction
                (((10, 50, r), (20, 44.5, r)), [0, 44.5]),
                (((10, 50, r), (20, 47, r + 120), (30, 48, r)), [0, 0, 1]),                 # the same reset, with jitter
                (((10, 50, r), (20, 47, r + 121)), [0, 47]),
                (((10, 40, r), (30, 0, 0), (40, 41, r)), [0, 1]),                           # no window open
                (((30, 7, r), (10, 5, r)), [0, 2]),                                         # not in order
                ((), [])):
            self.assertEqual([gained for _, gained in self.points(*readings)], want, readings)

    def test_odd_readings_are_skipped(self):
        path = self.home / ".local/share/claude-usage/work/usage.jsonl"
        path.parent.mkdir(parents=True)
        odd = [None, True, "7", [], {}, -1, 1e300, float("nan"), float("inf")]
        good = {"ts": 10, "weekly_used_percent": 5, "weekly_resets_at": self.RESET}
        lines = [good, *({**good, key: x} for key in good for x in odd), "[]\n", "{\n", "null\n", "\0\n", "[" * 100_000 + "\n", {**good, "ts": 20, "weekly_used_percent": 6}]
        path.write_text(jsonl(*lines))
        self.assertEqual(cm.weekly_points(cm.Places(), "work"), [(10, 0), (20, 1)])
        self.assertEqual(cm.weekly_points(cm.Places(), "nobody"), [])

    def test_the_estimate_of_a_row(self):
        self.usage({3: 10, 4: 10, 5: 10})
        self.usage({4: 5}, name="personal", uuid=PERSONAL, n=2)
        self.usage({4: 5}, n=3, cwd="/other")
        self.told({2: 0, 3: 20, 4: 50, 5: 70})    # 2 points per USD each day
        data = self.report("--by", "project", since="2026-03-03")
        self.assertEqual({r["project"]: r["weekly_percent"] for r in data["rows"]}, {str(self.api): {"work": 60.0, "personal": 10.0}, "/other": {"work": 10.0}})
        self.assertEqual(data["coverage"]["weekly_percent"],
                         {"estimated": True, "why_not": None, "days_without_rate": [], "rate_of_all_accounts": ["personal"]})
        self.assertEqual(self.rows("project,account", value="weekly_percent", since="2026-03-03"),
                         {(str(self.api), "work"): {"work": 60.0}, (str(self.api), "personal"): {"personal": 10.0}, ("/other", "work"): {"work": 10.0}})
        out = self.run_it("report", "--since", "2026-03-03")
        self.assertRegex(out, r"~/projects/api .* -\n/other .* ~10%\n")
        self.assertRegex(out, r"total .* -\n")
        self.assertIn("With under 3 days of its own around, the rate is that of all the accounts: personal.", out)
        self.assertIn("only for rows of one account; to split the others: --by project,account.\n", out)
        self.assertIn("only for rows of one account.\n", self.run_it("report", "--since", "2026-03-03", "--by", "project,account"))

    def test_the_median_goes_by_the_usd(self):
        for found, want in (([], None), ([(4, 9)], 4), ([(1, 10), (3, 10)], 2), ([(3, 11), (1, 10)], 3), ([(10, 3), (10, 3), (2, 30)], 2),
                            ([(1, 1), (2, 1), (3, 1), (4, 1)], 2.5), ([(5, 0.1), (5, 0.2), (7, 0.3)], 6)):
            self.assertAlmostEqual(cm.middle(found) or 0, want or 0, msg=found)
        self.usage({3: 5, 4: 5, 5: 40})
        self.told({2: 0, 3: 50, 4: 100, 5: 180})    # 10, 10 and 2 points per USD
        self.assertEqual(self.rows("account", value="weekly_percent", since="2026-03-01"), {"work": {"work": 100.0}})

    def test_the_median_follows_a_change_of_the_rate_at_its_date(self):
        self.usage({day: 10 for day in range(2, 22)})
        used, figures = 0, {1: 0}
        for day in range(2, 22):
            used += 10 if day <= 11 else 40    # 1 point per USD until the 11th, then 4
            used += 300 if day == 2 else 0      # an odd day, that the median stands
            figures[day] = used
        self.told(figures)
        got = self.rows("day", value="weekly_percent", since="2026-03-02")
        self.assertEqual({day[-2:]: p["work"] for day, p in got.items()},
                         {f"{day:02d}": 10.0 if day <= 11 else 40.0 for day in range(2, 22)})

    def test_an_account_has_the_rate_of_its_own_days_when_they_are_three(self):
        self.usage({3: 10, 4: 10, 5: 10})
        self.usage({3: 50, 4: 50}, name="personal", uuid=PERSONAL, n=2)
        self.told({2: 0, 3: 20, 4: 40, 5: 60})                        # 2 points per USD
        self.told({2: 0, 3: 25, 4: 50}, name="personal")              # half a point
        self.assertEqual(self.rows("account", value="weekly_percent", since="2026-03-01"), {"work": {"work": 60.0}, "personal": {"personal": 50.0}})
        self.assertEqual(self.report(since="2026-03-01")["coverage"]["weekly_percent"]["rate_of_all_accounts"], ["personal"])
        self.usage({3: 50, 4: 50, 5: 50}, name="personal", uuid=PERSONAL, n=2)
        self.told({2: 0, 3: 25, 4: 50, 5: 75}, name="personal")
        self.assertEqual(self.report(since="2026-03-01")["coverage"]["weekly_percent"]["rate_of_all_accounts"], [])
        self.assertEqual(self.report("--account", "work", since="2026-03-01")["total"]["weekly_percent"], {"work": 60.0})

    def test_a_day_with_usage_of_nobody_known_tells_no_rate(self):
        for unknown, want in ((1, {"work": 20.0}), (2, None)):    # 1 of 11 is under a tenth, 2 of 12 is not
            self.setUp()
            self.usage({4: 10})
            self.told({3: 0, 4: 20})
            self.write(9, answer("msg_x", sid(9), (self.noon(4) - START.timestamp()) / 60, usage=usd(unknown)))
            self.assertEqual(self.rows("account", value="weekly_percent", since="2026-03-01"), {"work": want, None: None})

    def test_the_rate_comes_from_7_days_before_to_7_after(self):
        self.usage({2: 2, 3: 2, 10: 10, 17: 2, 18: 2})
        self.told({9: 0, 10: 10})
        self.assertEqual({day[-2:]: p and p["work"] for day, p in self.rows("day", value="weekly_percent", since="2026-03-01").items()},
                         {"02": None, "03": 2.0, "10": 10.0, "17": 2.0, "18": None})
        for since, until in (("2026-03-03", "2026-03-04"), ("2026-03-16", "2026-03-17")):    # also from out of the range
            self.assertEqual(self.report("--until", until, since=since)["total"]["weekly_percent"], {"work": 2.0})

    def test_a_row_with_much_of_it_in_days_without_a_rate_has_no_percent(self):
        for far, want in ((5, {"work": 100.0}), (6, None)):    # 5 of 105 is under a twentieth, 6 of 106 is not
            self.setUp()
            self.usage({3: 100, 25: far})
            self.told({2: 0, 3: 100})
            data = self.report("--by", "account", since="2026-03-01")
            self.assertEqual((data["rows"][0]["weekly_percent"], data["total"]["weekly_percent"]), (want, want))
            self.assertEqual(data["coverage"]["weekly_percent"],
                             {"estimated": True, "why_not": None, "days_without_rate": ["2026-03-25"], "rate_of_all_accounts": ["work"]})
            self.assertIn("1 day has no rate: an account with more than 5% of its USD there has no percent.", self.run_it("report", "--since", "2026-03-01"))
        data = self.report(since="2026-03-20")
        self.assertIn("no day around has enough usage", data["coverage"]["weekly_percent"]["why_not"])
        self.assertFalse(data["coverage"]["weekly_percent"]["estimated"])

    def test_each_account_answers_for_its_own_days_without_a_rate(self):
        """20 of the 23 USD of one are of a day that nobody can tell, but that is little of the whole row."""
        self.usage({3: 1000})
        self.usage({3: 3, 25: 20}, name="personal", uuid=PERSONAL, n=2)
        self.told({2: 0, 3: 100})
        data = self.report(since="2026-03-01")
        self.assertEqual(data["total"]["weekly_percent"], {"work": 100.0, "personal": None})
        self.assertEqual(self.rows("account", value="weekly_percent", since="2026-03-01"), {"work": {"work": 100.0}, "personal": None})

    def test_none_under_24_hours_and_it_says_why(self):
        self.usage({3: 10, 4: 10})
        self.told({2: 0, 3: 20, 4: 40})
        for since, until, why in (("2026-03-03 00:01", "2026-03-04 00:00", "the range is shorter than 24 hours"), ("2026-03-03 00:00", "2026-03-04 00:00", None),
                                  ("2026-03-03", "2026-03-03", None)):
            data = self.report("--until", until, since=since)
            self.assertEqual(data["coverage"]["weekly_percent"]["why_not"], why)
            self.assertEqual(data["rows"][0]["weekly_percent"], None if why else {"work": 20.0})
        self.assertIn("No percent of the weekly limit: the range is shorter than 24 hours.",
                      self.run_it("report", "--since", "2026-03-03 11:00", "--until", "2026-03-03 13:00"))

    def test_without_the_history_of_claude_usage(self):
        self.usage({3: 10})
        data = self.report(since="2026-03-01")
        self.assertIsNone(data["rows"][0]["weekly_percent"])
        self.assertIn("no history of claude-usage", data["coverage"]["weekly_percent"]["why_not"])
        self.assertIsNone(data["coverage"]["outside_the_ledger"])

    def outside(self, *argv, since="2026-03-01"):
        return [(x["account"], x["days"], x["points_measured"], x["points_explained"], x["outside"])
                for x in self.report(*argv, since=since)["coverage"]["outside_the_ledger"]]

    def test_usage_outside_the_ledger_is_told_and_not_shared_out(self):
        self.usage({day: 6 for day in (2, 3, 4, 5, 6)})
        self.told({1: 0, 2: 6, 3: 12, 4: 18, 5: 24, 6: 47})    # 1 point per USD, and 17 more on the last day
        self.assertEqual(list(self.rows("day", value="weekly_percent", since="2026-03-02").values()), [{"work": 6.0}] * 5)
        self.usage({}, name="personal", uuid=PERSONAL, n=2)
        for more in (), ("--project", "api"), ("--model", "claude-sonnet"):    # it is of the account, whatever else is asked
            self.assertEqual(self.outside(*more), [("work", 5, 47, 30.0, True)])
            self.assertIn("Outside the ledger: work: 47 points measured, ~30 explained by the ledger, in the 5 days with readings and a rate.",
                          self.run_it("report", "--since", "2026-03-01", *more))
        self.assertEqual(self.outside("--account", "personal"), [])
        self.told({1: 0, 2: 6, 3: 12, 4: 18, 5: 24, 6: 37})    # 7 more, but not a quarter more
        self.assertEqual(self.outside(), [("work", 5, 37, 30.0, False)])
        self.assertIn("No sign of usage outside the ledger: work, in the 5 days with readings and a rate.", self.run_it("report", "--since", "2026-03-01"))
        self.told({1: 0, 2: 6, 3: 12, 4: 18, 5: 24, 6: 34})    # on the last day a quarter more, but only 4
        self.assertEqual(self.outside(since="2026-03-06"), [("work", 1, 10, 6.0, False)])

    def test_outside_the_ledger_counts_only_days_with_readings_and_a_rate(self):
        self.usage({3: 10, 4: 10, 5: 10, 25: 2})
        self.told({2: 0, 3: 10, 5: 20, 25: 90})    # none on the 4th, and no rate for the 25th
        self.assertEqual(self.outside(), [("work", 2, 20, 20.0, False)])
        self.usage({3: 10, 4: 10, 5: 10})
        self.told({2: 0, 3: 10, 4: 20, 5: 30, 6: 60})    # a day with nothing in the ledger
        self.assertEqual(self.outside(), [("work", 4, 60, 30.0, True)])

    def test_a_filter_leaves_nothing_outside_the_ledger(self):
        self.usage({day: 10 for day in (2, 3, 4)})
        self.usage({day: 10 for day in (2, 3, 4)}, n=2, cwd="/other")
        self.told({1: 0, 2: 20, 3: 40, 4: 60})
        for more, percent in (((), {"work": 30.0}), (("--project", "api"), {"work": 30.0}), (("--session", sid(2)), {"work": 30.0})):
            data = self.report(*more, since="2026-03-01")
            self.assertEqual(data["rows"][0]["weekly_percent"], percent, more)
            self.assertEqual(self.outside(*more), [("work", 3, 60, 60.0, False)], more)


class Times(Case):
    zone = ZONE
    NOW = datetime(2026, 3, 11, 15, 30, tzinfo=timezone(timedelta(hours=-4))).timestamp()    # a Wednesday

    def moment(self, text, end=False):
        return datetime.fromtimestamp(cm.moment(text, self.NOW, end), timezone.utc).strftime("%m-%d %H:%M")

    def test_every_form(self):
        for text, since, until in (
                ("90m", "03-11 18:00", "03-11 18:00"), ("2h", "03-11 17:30", "03-11 17:30"), ("2d", "03-09 19:30", "03-09 19:30"),
                ("1w", "03-04 19:30", "03-04 19:30"), ("today", "03-11 04:00", "03-12 04:00"), ("yesterday", "03-10 04:00", "03-11 04:00"),
                ("monday", "03-09 04:00", "03-10 04:00"), ("2026-03-02", "03-02 05:00", "03-03 05:00"),
                ("2026-03-02 18:00", "03-02 23:00", "03-02 23:00"), ("2026-03-02T9:05", "03-02 14:05", "03-02 14:05"), (" Today ", "03-11 04:00", "03-12 04:00")):
            self.assertEqual((self.moment(text), self.moment(text, True)), (since, until), text)
        self.assertIsNone(cm.moment("all", self.NOW))
        with mock.patch.object(self, "NOW", self.NOW - 2 * 86400):    # on a Monday, it is that day
            self.assertEqual(self.moment("monday"), "03-09 04:00")

    def test_the_days_when_the_clock_changes(self):
        """The 8th of March has 23 hours, the 1st of November 25."""
        for day, hours in (("2026-03-08", 23), ("2026-03-09", 24), ("2026-11-01", 25)):
            since, until = cm.moment(day, self.NOW), cm.moment(day, self.NOW, True)
            self.assertEqual((until - since) / 3600, hours)
            self.assertTrue(cm.a_day_long(since, until), day)
            self.assertFalse(cm.a_day_long(since, until - 7200), day)
        self.assertEqual((self.moment("2026-11-01 01:30"), self.moment("2026-11-01 01:30", True)), ("11-01 05:30", "11-01 06:30"))

    def test_a_bad_one_is_an_error_of_usage(self):
        for text in ("", "soon", "7", "2x", "-1d", "2026-02-30", "2026-13-01", "2026-03-02 25:00", "2026-3-2", "9999-12-31", "0000-01-01", "\033[31m", "١d"):
            self.run_it("report", "--since", text, "--until", "2099-01-01", code=2)
            self.assertNotIn("\033", self.stderr)
            self.run_it("report", "--until", text, "--since", "2020-01-01", code=2)
        self.run_it("report", "--until", "all", code=2)
        self.assertIn("'all' is not a time for --until", self.stderr)
        self.run_it("report", "--since", "2026-03-02", "--until", "2026-03-01", code=2)
        self.assertIn("the range ends before it starts: from 2026-03-02 until 2026-03-01", self.stderr)
        for text in ("999999w", "1970-01-01"):
            self.run_it("report", "--since", text)

    def test_days_and_weeks_are_local(self):
        """03:59 and 04:00 UTC of the 9th, a Monday, are two days there."""
        first = START.timestamp()
        for n, t in enumerate(("2026-03-09T03:59:00+00:00", "2026-03-09T04:00:00+00:00", "2026-03-08T06:59:00+00:00", "2026-03-08T07:00:00+00:00")):
            self.write(n, answer(f"msg_{n}", sid(n), (datetime.fromisoformat(t).timestamp() - first) / 60))
        self.assertEqual(self.rows("day"), {"2026-03-08": 3, "2026-03-09": 1})
        self.assertEqual(self.rows("week"), {"2026-03-02": 3, "2026-03-09": 1})
        self.assertEqual(self.report("--until", "2026-03-08", since="2026-03-08")["total"]["responses"], 3)
        self.assertEqual(self.report("--by", "day")["rows"][0]["day"], "2026-03-09")    # the newest first


class Report(Case):
    def setUp(self):
        super().setUp()
        self.account("work", WORK)
        self.account("personal", PERSONAL)
        self.web = self.home / "projects/web"
        self.web.mkdir()
        self.write(1, request(sid(1), "a", WORK), answer("msg_1", sid(1), 0, usage=usd(6), cwd=self.api, ref="a"),
                   answer("msg_2", sid(1), 5, usage=usd(1), cwd=self.api / "src", model="claude-opus-5-5"))
        self.write(2, request(sid(2), "a", PERSONAL), answer("msg_3", sid(2), 60 * 24, usage=usd(2), cwd=self.web, ref="a"))
        self.write(3, answer("msg_4", sid(3), 60 * 48, usage={**usd(3), "input_tokens": 1_000_000}, cwd=self.web, model="claude-haiku-4-5"))

    def test_the_shape_of_the_json(self):
        data = self.report("--by", "project,account", "--top", "2")
        self.assertEqual(set(data), {"schema", "version", "usd_is", "range", "by", "filters", "sort", "rows", "more", "total", "coverage"})
        self.assertEqual((data["schema"], data["by"], data["sort"], data["more"]), (1, ["project", "account"], "usd", 1))
        self.assertEqual(data["range"]["since"], {"epoch": START.timestamp(), "iso": "2026-03-02T10:00:00+00:00"})
        self.assertEqual(data["filters"], dict.fromkeys(("account", "project", "folder", "session", "chain", "model")))
        self.assertEqual(data["rows"][0], {
            "project": str(self.api), "account": "work", "responses": 2, "input": 0, "cache_write_5m": 0, "cache_write_1h": 0, "cache_read": 0,
            "output": 350_000, "web_searches": 0, "usd": 7.0, "share": 65.12, "responses_without_price": 0, "accounts": ["work"], "weekly_percent": None})
        self.assertEqual((data["total"]["usd"], data["total"]["share"], data["total"]["accounts"]), (10.75, 100.0, ["personal", "work", None]))
        facts = data["coverage"]
        self.assertEqual(facts["usd_by_account_basis"], {"measured": 8.0, "inferred": 1.0, "unknown": 1.75})
        self.assertEqual((facts["starts_before_data"], facts["refreshed"], facts["note"]), (False, True, None))
        self.assertAlmostEqual(facts["last_read"]["epoch"], time.time(), delta=60)
        row = self.report("--by", "session")["rows"][0]
        self.assertEqual((row["session"], row["project"], row["chain"], row["start"]["iso"], row["end"]["iso"]),
                         (sid(1), str(self.api), sid(1)[:8], "2026-03-02T10:00:00+00:00", "2026-03-02T10:05:00+00:00"))

    def test_the_fields_of_the_json_are_those_of_the_readme(self):
        """Other programs read them: one that goes away or changes its name breaks them."""
        total = {"responses", "input", "cache_write_5m", "cache_write_1h", "cache_read", "output", "web_searches", "usd", "share",
                 "responses_without_price", "accounts", "weekly_percent"}
        coverage = {"first_response", "starts_before_data", "usd_by_account_basis", "responses_without_price", "models_without_price", "weekly_percent",
                    "outside_the_ledger", "ambiguous_handoff_ids", "lines_lost", "fields_ignored", "last_read", "refreshed", "note"}
        report = {"schema", "version", "usd_is", "range", "by", "filters", "sort", "rows", "more", "total", "coverage"}
        status = {"schema", "version", "ledger", "bytes", "responses", "first_response", "last_response", "sessions", "projects", "accounts",
                  "last_read", "timer", "cleanup_days", "late", "sampler_running", "first_sample", "last_sample", "sample_rows", "last_measure"}
        start = int(START.timestamp())
        self.readings("work", *((start + day * 86400 + 3600, day + 2, start + 60 * 86400) for day in (-1, 0, 1, 2)))
        for by, more in (("project", ()), ("folder", ()), ("account", ()), ("model", ()), ("day", ()), ("week", ()), ("session", ("project", "chain", "start", "end")),
                         ("chain", ("project", "sessions", "start", "end", "title")), ("chain,session", ("project", "start", "end")), ("project,account", ())):
            data = self.report("--by", by)
            self.assertEqual(set(data), report)
            for row in data["rows"]:
                self.assertEqual(set(row), {*total, *by.split(","), *more}, by)
            self.assertEqual((set(data["total"]), set(data["coverage"])), (total, coverage))
        facts = data["coverage"]
        self.assertEqual(set(facts["weekly_percent"]), {"estimated", "why_not", "days_without_rate", "rate_of_all_accounts"})
        self.assertEqual(set(facts["outside_the_ledger"][0]), {"account", "days", "points_measured", "points_explained", "outside"})
        self.assertEqual(set(facts["usd_by_account_basis"]), {"measured", "inferred", "unknown"})
        self.assertEqual([set(x) for x in (*data["range"].values(), facts["first_response"])], [{"epoch", "iso"}] * 3)
        got = json.loads(self.run_it("status", "--json"))
        self.assertEqual(set(got), status)
        self.assertEqual(set(got["accounts"][0]), {"account", "responses", "measured", "inferred", "unknown"})
        self.assertEqual(set(self.ingest()), {"schema", "read", "unchanged", "unreadable", "new", "updated", "lines_lost", "fields_ignored", "seconds"})
        text = (ROOT / "README.md").read_text().partition("### The JSON")[2].partition("\n## ")[0]
        parts = re.split(r"(?m)^\*\*(?=`|A row)", text)[1:]
        parts = [*parts[:3], next(x for x in parts if x.startswith("`claude-meter status"))]    # those of `resources` and `bench` have their own tests
        self.assertEqual([set(re.findall(r"(?m)^\| `(\w+)` \|", part)) for part in parts], [report, total, coverage, status])

    def test_every_key(self):
        self.assertEqual(self.rows("folder"), {str(self.api): 1, str(self.api / "src"): 1, str(self.web): 2})
        self.assertEqual(self.rows("account"), {"work": 2, "personal": 1, None: 1})
        self.assertEqual(self.rows("model"), {OPUS: 2, "claude-opus-5-5": 1, "claude-haiku-4-5": 1})
        self.assertEqual(self.rows("session,day"), {(sid(1), "2026-03-02"): 2, (sid(2), "2026-03-03"): 1, (sid(3), "2026-03-04"): 1})
        for by in ("", "project,", "project,project", "cost"):
            self.run_it("report", "--by", by, code=2)

    def test_the_filters(self):
        for argv, want in ((("--account", "work"), {str(self.api): 2}), (("--account", "unknown"), {str(self.web): 1}),
                           (("--project", "web"), {str(self.web): 2}), (("--project", self.api / "src"), {str(self.api): 2}),
                           (("--folder", self.api), {str(self.api): 1}), (("--folder", "/nowhere"), {}), (("--session", sid(2)), {str(self.web): 1}),
                           (("--model", "claude-opus"), {str(self.api): 2, str(self.web): 1}),
                           (("--project", "web", "--account", "personal"), {str(self.web): 1}), (("--project", "web", "--session", sid(1)), {}),
                           (("--project", self.home / "projects/new"), {})):
            self.assertEqual(self.rows("project", *argv), want, argv)
        with self.at(self.web):
            self.assertEqual(self.rows("project", "--project", "."), {str(self.web): 2})
            self.assertEqual(self.rows("project", "--folder", "."), {str(self.web): 2})

    @contextlib.contextmanager
    def at(self, folder):
        before = os.getcwd()
        os.chdir(folder)
        try:
            yield
        finally:
            os.chdir(before)

    def test_a_filter_that_matches_none_or_several_is_an_error(self):
        other = self.home / "old/web"
        other.mkdir(parents=True)
        self.write(0x20, answer("msg_9", sid(0x20), cwd=other))
        for argv, text in ((("--session", "000"), "too short"), (("--session", "abcd"), "no session 'abcd'"),
                           (("--session", "0000"), "'0000' is of 4 sessions, say which: 0000"), (("--chain", "0000"), "is of 4 sessions"),
                           (("--project", "web"), f"'web' is of 2 projects, say which: {other}, {self.web}"),
                           (("--project", "none"), "no project 'none'"), (("--account", "nobody"), "there is personal, work"),
                           (("--account", ""), "it is empty"), (("--top", "-1"), "not a whole number"), (("--sort", "x"), "invalid choice")):
            self.assertEqual(self.run_it("report", "--json", *argv, code=2), "", argv)
            self.assertIn(text, self.stderr)

    def test_the_order(self):
        def order(*argv):
            return [r["session"][7] for r in self.report("--by", "session", *argv)["rows"]]

        self.assertEqual(order(), ["1", "2", "3"])
        self.assertEqual(order("--sort", "tokens"), ["3", "1", "2"])
        self.assertEqual(order("--sort", "output"), ["1", "3", "2"])
        self.assertEqual(order("--sort", "time"), ["3", "2", "1"])
        self.assertEqual(order("--sort", "time", "--top", "1"), ["3"])

    def test_the_text(self):
        out = self.run_it("report", "--since", "2026-03-01", "--until", "2026-03-04", "--by", "project,account", "--top", "2")
        lines = out.splitlines()
        self.assertEqual(lines[0], "2026-03-01 00:00 → 2026-03-05 00:00 · by project, account")
        self.assertRegex(lines[2], r"^project +account +resp +input +write +read +output +USD +share$")
        self.assertRegex(lines[3], r"^~/projects/api  work +2 +0 +0 +0 +350k +7\.00 +65%$")
        self.assertEqual(lines[5], "… and 1 more")
        self.assertRegex(lines[6], r"^total +4 +1\.0M +0 +0 +600k +10\.75 +100%$")
        for text in ("Data since 2026-03-02 10:00: the range starts before", "USD is the equivalent at API prices. By how its account is known: "
                     "74% measured, 9% inferred, 16% unknown.", "Every response has a price.", "Transcripts read ", "(just now)."):
            self.assertIn(text, out)
        self.assertNotIn("\033", out)

    def test_it_fits_the_terminal(self):
        self.write(4, answer("msg_5", sid(4), cwd=self.home / ("deep/" * 30 + "日本語の長いプロジェクト")))
        for width in (20, 40, 60, 80, 120):
            with mock.patch.dict(os.environ, COLUMNS=str(width)):
                for by in ("project", "session", "chain", "account,model", *(("folder,account,model", "project,session,day") if width > 20 else ())):
                    out = self.run_it("report", "--since", "all", "--by", by)
                    self.assertLessEqual(max(map(cm.dwidth, out.splitlines())), width, (width, by))
                    self.assertRegex(out, r"USD(  share)?\n", (width, by))

    def test_color_only_on_a_terminal_and_not_with_no_color(self):
        self.addCleanup(setattr, cm.C, "on", False)
        for env, tty, color in (({}, True, True), ({"NO_COLOR": "1"}, True, False), ({}, False, False)):
            with mock.patch.dict(os.environ, env), mock.patch.object(Output, "tty", tty):
                self.assertEqual("\033[1m" in self.run_it("report", "--since", "all"), color)

    def test_no_command_is_a_report(self):
        self.assertEqual(json.loads(self.run_it("--json", "--by", "account"))["by"], ["account"])
        self.assertIn("by project\n", self.run_it())
        self.run_it("reprot", code=2)

    def test_no_refresh_reads_nothing(self):
        self.ingest()
        self.write(5, answer("msg_6", sid(5)))
        data = self.report("--no-refresh")
        self.assertEqual((data["total"]["responses"], data["coverage"]["refreshed"], data["coverage"]["note"]), (4, False, None))
        self.assertEqual(self.report()["total"]["responses"], 5)

    def test_numbers(self):
        for n, text in ((0, "0"), (999, "999"), (1000, "1.0k"), (99_949, "99.9k"), (99_950, "100k"), (999_499, "999k"), (999_500, "1.0M"),
                        (1_234_567, "1.2M"), (5_000_000_000, "5.0B"), (3 * 10 ** 12, "3000B")):
            self.assertEqual(cm.compact(n), text)
        self.assertEqual([cm.percent(x) for x in (None, 0, 0.4, 0.5, 99.6)], ["-", "0%", "<1%", "<1%", "100%"])


class LedgerFile(Case):
    def test_only_its_owner_can_read_it(self):
        self.ledger.parent.mkdir(parents=True, mode=0o755)
        self.write(1, answer("msg_1", sid(1)))
        seen = {}
        settle = cm.Ledger.settle

        def look(ledger, now):
            seen.update({p.name: stat.S_IMODE(p.stat().st_mode) for p in self.ledger.parent.iterdir()})
            settle(ledger, now)

        before = os.umask(0)
        self.addCleanup(os.umask, before)
        with mock.patch.object(cm.Ledger, "settle", look):
            self.ingest()
        self.assertEqual(stat.S_IMODE(self.ledger.parent.stat().st_mode), 0o700)
        self.assertEqual(seen, dict.fromkeys(("meter.db", "meter.db-wal", "meter.db-shm", "meter.lock"), 0o600))

    def refused(self, text, *commands):
        before = self.ledger.read_bytes()
        for command in commands or ("ingest", "report", "status"):
            self.assertEqual(self.run_it(command, code=1), "")
            self.assertIn(str(self.ledger), self.stderr)
            self.assertIn(text, self.stderr)
            self.assertNotIn("Traceback", self.stderr)
        self.assertEqual(self.ledger.read_bytes(), before)

    def test_a_ledger_of_a_newer_version_is_not_touched(self):
        self.write(1, answer("msg_1", sid(1)))
        self.ingest()
        with contextlib.closing(sqlite3.connect(self.ledger)) as db:
            db.execute(f"PRAGMA user_version = {cm.SCHEMA + 1}")
        with mock.patch.object(cm.sqlite3, "connect", side_effect=AssertionError("it was opened")):
            self.refused("written by a newer claude-meter")

    def test_what_is_no_ledger_is_not_touched(self):
        self.ledger.parent.mkdir(parents=True)
        for junk in (b"hello", b"SQLite format 3\0 short", b"x" * 5000):
            self.ledger.write_bytes(junk)
            self.refused("is not a ledger")
        self.ledger.unlink()
        with contextlib.closing(sqlite3.connect(self.ledger)) as db:
            db.execute("CREATE TABLE other (x)")
            db.commit()
        self.refused("is a database of another program")

    def test_a_damaged_ledger_is_told_and_kept(self):
        self.write(1, *(answer(f"msg_{i}", sid(1), i) for i in range(300)))
        self.ingest()
        data = bytearray(self.ledger.read_bytes())
        data[4096:] = b"\x5a" * (len(data) - 4096)
        self.ledger.write_bytes(data)
        self.refused("not deleted or replaced")

    def test_without_a_ledger(self):
        for argv in (("status",), ("report", "--no-refresh")):
            self.run_it(*argv, code=1)
            self.assertIn("run `claude-meter ingest`", self.stderr)
        self.assertFalse(self.ledger.exists())

    def test_a_report_does_not_wait_for_another_run_and_says_so(self):
        self.write(1, answer("msg_1", sid(1)))
        self.ingest()
        self.write(2, answer("msg_2", sid(2)))
        with open(self.ledger.parent / "meter.lock", "w") as f, mock.patch.object(cm, "LOCK_WAIT", 0.05):
            fcntl.flock(f, fcntl.LOCK_EX)
            data = self.report()
            self.assertEqual((data["total"]["responses"], data["coverage"]["refreshed"]), (1, False))
            self.assertIn("Another claude-meter is reading the transcripts now", self.run_it("report", "--since", "all"))
        self.assertEqual(self.report()["total"]["responses"], 2)

    def test_a_report_sees_one_moment_of_the_ledger(self):
        """A run that ends while a report starts brings texts and sessions that the report does not know."""
        self.write(1, answer("msg_1", sid(1), cwd=self.api))
        self.ingest()
        self.write(2, answer("msg_2", sid(2), cwd="/new", model="claude-new"))
        opened = cm.Ledger.open

        def late(ledger, create):
            opened(ledger, create)
            subprocess.run([sys.executable, SCRIPT, "ingest", "--quiet"], env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}, check=True, timeout=30)

        with mock.patch.object(cm.Ledger, "open", late):
            self.assertEqual(self.rows("folder,model,session", "--no-refresh"), {(str(self.api), OPUS, sid(1)): 1})
        self.assertEqual(self.rows("folder", "--no-refresh"), {str(self.api): 1, "/new": 1})

    def test_a_read_that_did_not_end_is_told(self):
        self.write(1, answer("msg_1", sid(1), cwd=self.api))
        with mock.patch.object(cm.Ledger, "settle", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.run_it("ingest")
        self.assertEqual(self.rows("project", "--no-refresh"), {None: 1})
        self.assertIn("did not end yet", self.report("--no-refresh")["coverage"]["note"])
        with open(self.ledger.parent / "meter.lock", "w") as f, mock.patch.object(cm, "LOCK_WAIT", 0.05):
            fcntl.flock(f, fcntl.LOCK_EX)
            self.assertRegex(self.report()["coverage"]["note"], "^another claude-meter is reading .*; a read of the transcripts did not end yet")
        self.assertIsNone(self.report()["coverage"]["note"])

    def test_two_runs_at_once_both_end_well(self):
        self.write(1, *(answer(f"msg_{i}", sid(1), i) for i in range(500)))
        env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
        runs = [subprocess.Popen([sys.executable, SCRIPT, "ingest", "--json"], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE) for _ in range(3)]
        done = [p.communicate(timeout=60) for p in runs]
        self.assertEqual([p.returncode for p in runs], [0] * 3, done)
        self.assertEqual(sorted(json.loads(out)["new"] for out, _ in done), [0, 0, 500])


class Status(Case):
    def test_what_it_says(self):
        self.account("work", WORK)
        self.write(1, request(sid(1), "a", WORK), answer("msg_1", sid(1), ref="a", cwd=self.api), answer("msg_2", sid(1), 5, cwd=self.api))
        self.write(2, answer("msg_3", sid(2), cwd=self.api))
        (self.home / ".claude/settings.json").write_text('{"cleanupPeriodDays": 90}')
        bin_ = self.home / "bin"
        bin_.mkdir()
        self.ingest()
        for script, timer in (("echo active", "active"), ("echo inactive; exit 3", "inactive"), ("echo 'Failed to connect' >&2; exit 1", None)):
            (bin_ / "systemctl").write_text(f"#!/bin/sh\n{script}\n")
            (bin_ / "systemctl").chmod(0o755)
            with mock.patch.dict(os.environ, PATH=f"{bin_}:/bin:/usr/bin"):
                data = json.loads(self.run_it("status", "--json"))
            self.assertEqual(data["timer"], timer)
        with mock.patch.dict(os.environ, PATH=str(self.home)):
            self.assertIsNone(json.loads(self.run_it("status", "--json"))["timer"])
            out = self.run_it("status")
        self.assertEqual({k: data[k] for k in ("ledger", "responses", "sessions", "projects", "cleanup_days", "late")},
                         {"ledger": str(self.ledger), "responses": 3, "sessions": 2, "projects": 1, "cleanup_days": 90, "late": False})
        self.assertEqual(data["accounts"], [{"account": "work", "responses": 2, "measured": 1, "inferred": 1, "unknown": 0},
                                            {"account": None, "responses": 1, "measured": 0, "inferred": 0, "unknown": 1}])
        self.assertIn("Ledger     ~/.local/share/claude-meter/meter.db · ", out)
        self.assertIn("Accounts   work: 2 responses (1 measured, 1 inferred)\n           unknown: 1 response (1 unknown)\n", out)
        self.assertNotIn("older than half", out)

    def test_an_old_read_is_a_warning(self):
        self.ingest()
        for days, period, late in ((14, None, False), (16, None, True), (16, 40, False), (21, 40, True), (16, "x", True), (16, 0, True)):
            (self.home / ".claude").mkdir(exist_ok=True)
            (self.home / ".claude/settings.json").write_text(json.dumps({"cleanupPeriodDays": period} if period is not None else []))
            with mock.patch.object(cm.time, "time", return_value=time.time() + days * 86400):
                self.assertEqual("older than half" in self.run_it("status"), late, (days, period))


class OddText(Case):
    ODD = [None, True, False, 0, -5, 3.5, 10 ** 30, "", "7", "x\033[31m\x9b2J\n\u202e\ud800", [], {}, [1], {"a": 1}, float("nan"), float("inf"), "/\0"]

    def test_odd_types_in_every_field(self):
        """Each odd value in each field, one at a time: only the field is lost, unless the line is of no use without it."""
        def fields(x, path=()):
            for key, value in x.items():
                yield (*path, key)
                if isinstance(value, dict):
                    yield from fields(value, (*path, key))

        def full():
            return answer("msg", sid(1), cwd=self.api, ref="r", agentId="a", attributionAgent="a", attributionSkill="s", attributionPlugin="p", forkedFrom={"x": 1},
                          usage={"output_tokens_details": {"thinking_tokens": 3}})

        def usable(path, odd):
            if path in (("message", "id"), ("sessionId",)):
                return isinstance(odd, str) and bool(cm.IDENT.fullmatch(odd))
            return isinstance(odd, dict) if path == ("message", "usage") else path not in (("message",), ("type",), ("timestamp",))

        lines, want, kept, n = [], {"good_0", "good_1", "bytes"}, {}, 0
        for make in (full, lambda: request(sid(1), "r", WORK), lambda: owner(sid(1), WORK)):
            for path, odd in itertools.product(list(fields(make())), [*self.ODD, KeyError]):
                x = at = make()
                if x["type"] == "assistant":
                    n += 1
                    x["message"]["id"] = f"msg_{n}"
                    if path == ("message", "id") and isinstance(odd, str) and usable(path, odd):
                        want.add(odd)
                    elif usable(path, odd):
                        want.add(f"msg_{n}")
                        kept[f"msg_{n}"] = path
                for key in path[:-1]:
                    at = at[key]
                at[path[-1]] = odd
                if odd is KeyError:
                    del at[path[-1]]
                lines.append(x)
        whole = [answer(f"good_{i}", sid(1), i, cwd=self.api) for i in range(2)]
        path = self.write(1, whole[0], *lines, '["usage"]\n', "null\n", '"usage" "assistant"\n', "{" * 50, "\n", '{"type":"assistant","usage":' + "[" * 100_000 + "\n", whole[1])
        with open(path, "ab") as f:
            f.write(b'{"type":"assistant","usage":"\xff\xfe\n' + jsonl(answer("bytes", sid(1), cwd=self.api)).encode().replace(b"medium", b"\xff\xc3("))
        self.account("work", WORK)
        done = self.ingest()
        self.assertGreater(min(done["lines_lost"], done["fields_ignored"]), 50)
        got = {row[0]: row[1:] for row in self.query("SELECT id, output, input, read, write_5m, write_1h, cache_creation, thinking FROM responses")}
        self.assertEqual(set(got), want)
        self.assertEqual({type(v) for row in got.values() for v in row}, {int})
        columns = dict(zip(("output_tokens", "input_tokens", "cache_read_input_tokens"), range(3)))
        for key, path in kept.items():
            for name, i in columns.items():    # the rest of the numbers are there
                if path != ("message", "usage") and path[-1] != name:
                    self.assertEqual(got[key][i], (10, 2, 400)[i], (path, name))
        for by in cm.KEYS:
            out = self.run_it("report", "--since", "all", "--by", by, "--top", "0")
            self.assertEqual(re.findall(r"[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]", out), [])
            self.report("--by", by)
        facts = self.report()["coverage"]
        self.assertEqual((facts["lines_lost"], facts["fields_ignored"]), (done["lines_lost"], done["fields_ignored"]))
        self.assertEqual(self.ingest()["updated"], 0)

    def test_a_field_of_a_wrong_type_spoils_only_itself(self):
        for i, odd in enumerate(("7", True, -1, 1.5, float("nan"), [])):
            self.write(i, answer(f"msg_{i}", sid(i), cwd=self.api, usage={"output_tokens": odd}))
        self.write(6, answer("msg_6", sid(6), cwd=self.api, usage={"output_tokens": None}))    # this one is only missing
        self.write(7, answer("msg_7", sid(7), cwd=self.api, model=7, usage={"cache_creation": "x", "speed": 1}, effort=[], version=None))
        self.write(8, answer("msg_8", sid(8), cwd=self.api, timestamp=5), answer("msg_9", None), answer(None, sid(8)), {"type": "assistant", "message": {"id": "x", "usage": 0}})
        done = self.ingest()
        self.assertEqual((done["new"], done["lines_lost"], done["fields_ignored"]), (8, 4, 10))
        data = self.report("--by", "model")
        self.assertEqual({r["model"]: (r["responses"], r["input"], r["output"], r["cache_write_5m"]) for r in data["rows"]}, {OPUS: (7, 14, 0, 70), None: (1, 2, 10, 30)})
        self.assertIn("Not as expected in the transcripts: 4 lines lost, 10 fields ignored.", self.run_it("report", "--since", "all"))

    def test_odd_files_of_the_accounts(self):
        self.write(1, request(sid(1), "a", WORK), answer("msg_1", sid(1), ref="a"))
        self.account("work", WORK)
        base = self.home / ".local/share/claude-accounts"
        for i, content in enumerate(('{"oauthAccount": {"accountUuid": "a@example.com"}}', '{"oauthAccount": []}', "[]", "{", "", "[" * 100_000, '"\\ud800"')):
            (base / f"odd{i}").mkdir()
            (base / f"odd{i}/account.json").write_text(content)
            (self.home / ".claude.json").write_text(content)
            self.assertEqual(self.rows("account"), {"work": 1})
        (base / "someone@example.com").mkdir()
        (base / "someone@example.com/account.json").write_text(json.dumps({"oauthAccount": {"accountUuid": PERSONAL}}))
        self.ingest()
        self.assertEqual(self.query("SELECT uuid, name FROM accounts ORDER BY uuid"), [(WORK, "work")])

    def test_control_characters_never_reach_the_terminal(self):
        folder = self.home / "projects/\033]0;evil\a\x9b31mred\u202e\nline"
        folder.mkdir()
        self.write(1, answer("msg_1", sid(1), cwd=folder))
        out = self.run_it("report", "--since", "all", "--by", "project,folder", "--project", folder)
        self.assertIn("~/projects/]0;evil31mred line", out)
        self.assertEqual(re.findall(r"[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]", out), [])
        out = self.run_it("report", "--since", "all", "--json")
        self.assertTrue(out.isascii())
        self.assertEqual(json.loads(out)["rows"][0]["project"], str(folder))
        self.run_it("report", "--project", "\033[31mx", code=2)
        self.assertNotIn("\033", self.stderr)

    def test_a_name_that_is_not_utf_8(self):
        folder = os.fsencode(self.home / ".claude/projects") + b"/-\xff"
        os.makedirs(folder)
        with open(folder + b"/a\xfe.jsonl", "w", encoding="utf-8") as f:
            f.write(jsonl(answer("msg_1", sid(1), cwd="/x/\ud800")))
        self.assertEqual(self.ingest()["new"], 1)
        self.assertEqual(self.ingest()["unchanged"], 1)
        self.run_it("report", "--by", "folder")


class Command(Case):
    def spawn(self, *argv, **kw):
        env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "LC_ALL": "C.UTF-8"}
        return subprocess.run([sys.executable, SCRIPT, *argv], env=env, capture_output=True, text=True, timeout=30, **kw)

    def test_version_and_help(self):
        self.assertEqual(self.spawn("--version").stdout, f"claude-meter {cm.VERSION}\n")
        for argv in (("--help",), ("report", "--help"), ("ingest", "--help"), ("status", "--help")):
            r = self.spawn(*argv)
            self.assertEqual((r.returncode, r.stderr), (0, ""), argv)
        self.assertTrue(os.access(SCRIPT, os.X_OK))

    def test_a_closed_output_is_no_error(self):
        self.write(1, *(answer(f"msg_{i}", sid(1), i, cwd=f"/x/{i}") for i in range(3000)))
        r = subprocess.run(["sh", "-c", f'"{sys.executable}" "{SCRIPT}" report --since all --by folder --top 0 --json | head -n 1; '
                                        f'"{sys.executable}" "{SCRIPT}" status >&-'], env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
                           capture_output=True, text=True, timeout=30)
        self.assertEqual((r.stdout, r.stderr, r.returncode), ("{\n", "", 0))

    def test_version_matches_the_manifests(self):
        manifest = json.loads((PLUGIN / ".claude-plugin/plugin.json").read_text())
        listed = next(p for p in json.loads((ROOT / ".claude-plugin/marketplace.json").read_text())["plugins"] if p["name"] == "meter")
        self.assertEqual((manifest["version"], listed["version"]), (cm.VERSION, cm.VERSION))
        self.assertEqual(manifest["description"], listed["description"])

    def test_the_units_run_a_command_that_exists(self):
        unit = (PLUGIN / "systemd/claude-meter.service").read_text()
        argv = re.search(r"^ExecStart=%h/\.local/bin/claude-meter (.+)$", unit, re.M).group(1).split()
        self.assertEqual(self.run_it(*argv), "")


if __name__ == "__main__":
    unittest.main()
