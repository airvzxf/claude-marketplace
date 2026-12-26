"""Unit tests for `bench` of plugins/meter/bin/claude-meter (stdlib only).

The clock, the lines and /proc/stat are made up, so nothing is waited for; only the tests of `Real` run real lines.
Run from the repository root:  python3 -m unittest discover -s tests -v
"""
import contextlib
import json
import os
import random
import re
import signal
import subprocess
import sys
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_claude_meter import ROOT, SCRIPT, Case, cm  # noqa: E402

HZ = os.sysconf("SC_CLK_TCK")


class Host(cm.Host):
    """A machine that a test says how it goes: `noise` gives the cores of the rest of it for each look at a quiet machine,
    and `lines` what each run of a line does: its seconds, the cores of the rest, and more."""

    def __init__(self, places, noise=None, lines=None):
        super().__init__(places)
        self.now, self.spent, self.own = 50.0, {"rest": 0.0, "lines": 0.0}, 0.0
        self.noise, self.lines, self.ran, self.looks = noise or (lambda: 0.1), lines or (lambda text: {}), [], 0
        self.write()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def write(self):
        """user and nice include those of a guest; idle and iowait are no use."""
        ticks = round(sum(self.spent.values()) * HZ)
        idle = round(self.now * HZ)
        Path(f"{self.places.proc}/stat").write_text(f"cpu  {ticks - 7 * (ticks // 10)} {ticks // 10} {ticks // 10} {idle * 5} {idle * 3} {ticks // 10} {ticks // 10} {3 * (ticks // 10)} {ticks // 20} {ticks // 20}\n"
                                                    "cpu0 1 2 3 4 5 6 7 8 9 10\nintr 1\n")

    def pass_(self, seconds, rest, line=0.0):
        self.now += seconds
        self.spent["rest"] += rest * seconds
        self.spent["lines"] += line * seconds
        self.write()

    def steady(self):
        return self.now

    def children(self):
        return self.own

    def pause(self, seconds):
        self.looks += 1
        noise = self.noise()
        if noise is None:
            raise cm.Stopped(signal.SIGINT)
        self.pass_(seconds, noise)

    @contextlib.contextmanager
    def line(self, text, look=None):
        """`parts`: the cores of the rest in each half a second; `cores`: those of the line itself."""
        self.ran.append(text)
        x = {"seconds": 1.0, "rest": 0.2, "cores": 1.0, "status": 0, "tail": b"", "parts": None, **self.lines(text)}
        parts, done = x["parts"] or [x["rest"]] * int(x["seconds"] / cm.LOOK), 0.0
        for rest in parts:
            self.pass_(cm.LOOK, rest, x["cores"])
            done += cm.LOOK
            if look:
                look(self.moment(done * x["cores"]))
        self.pass_(max(0.0, x["seconds"] - done), x["rest"], x["cores"])
        ran = cm.Ran(x["status"], self.now, cm.machine_cpu(self.places), x["tail"])
        yield ran
        self.own += x["cores"] * max(done, x["seconds"])

    def heat(self):
        return 3000 + len(self.ran), 60.5


class Bench(Case):
    def setUp(self):
        super().setUp()
        self.proc = self.home.parent / "proc"
        self.proc.mkdir()
        proc = str(self.proc)

        class Places(cm.Places):
            def __init__(self):
                super().__init__()
                self.proc = proc

        self.places = Places()

    def bench(self, *argv, noise=None, lines=None, code=0, seed=3):
        """The answer, as --json gives it, and the text."""
        out = []
        for more in (("--json",), ()):
            if isinstance(noise, list) or isinstance(lines, list):
                left, runs = iter(list(noise or [])), iter(list(lines or []))
                self.host = Host(self.places, (lambda left=left: next(left, 0.1)) if noise else None, (lambda text, runs=runs: next(runs, {})) if lines else None)
            else:
                self.host = Host(self.places, noise, lines)
            a = cm.arguments(["bench", *argv, *more])
            text, got = cm.bench(a, self.host, random.Random(seed))
            self.assertEqual(got, code, text)
            out.append(text)
        self.text = out[1]
        return json.loads(out[0])

    def of(self, data, *names):
        return [tuple(row[name] for name in names) for row in data["lines"]]

    # ---- one line

    def test_one_line(self):
        times = iter([9, 1.0, 1.1, 1.2, 1.3, 9, 1.0, 1.1, 1.2, 1.3])
        data = self.bench("--a", "./x", "--reps", "4", lines=lambda text: {"seconds": next(times)})
        row, = data["lines"]
        self.assertEqual((row["name"], row["line"], row["clean"], row["dirty"]), ("A", "./x", 4, 0))
        self.assertEqual([round(row[f"{x}_seconds"], 6) for x in ("median", "fastest", "slowest")], [1.15, 1, 1.3])    # the 9 is the warm-up
        self.assertAlmostEqual(row["variation_percent"], 11.226, 3)
        self.assertAlmostEqual(row["outside_cores"], 0.2, 1)
        self.assertEqual((data["enough"], data["why_not"], data["difference"], len(data["repetitions"]), self.host.looks), (True, None, None, 4, 8))
        self.assertRegex(self.text, r"(?m)^line    clean  dirty  median  fastest  slowest  variation  outside\nA  \./x      4      0  1\.15 s   1\.00 s   1\.30 s      11\.2%     0\.\d\d$")
        self.assertIn("The package, after each clean one: 60 to 60 °C.", self.text)

    def test_what_the_machine_uses_without_the_line_is_outside(self):
        """The line itself is not, nor idle, iowait or a guest twice."""
        for cores in (0, 1, 7.5):
            data = self.bench("--a", "x", "--reps", "2", "--max-outside", "9", lines=lambda text: {"seconds": 4.0, "cores": cores, "rest": 1.5})
            self.assertAlmostEqual(data["lines"][0]["outside_cores"], 1.5, 1, cores)
        self.assertGreaterEqual(cm.outside(cm.Moment(0, 10, 0), cm.Moment(1, 11, 3)), 0)

    def test_the_peak_is_of_half_a_second(self):
        data = self.bench("--a", "x", "--reps", "1", lines=lambda text: {"seconds": 5.0, "parts": [0, 0, 6, 0, 0, 0, 0, 0, 0, 0]})
        rep, = data["repetitions"]
        self.assertTrue(rep["clean"])    # the mean is what counts
        self.assertAlmostEqual(rep["outside_cores"], 0.6, 1)
        self.assertAlmostEqual(rep["peak_outside_cores"], 6, 1)
        self.assertRegex(self.text, r"up to (6\.0|5\.9)\d? in half a second\. The limit is for the average of the whole line: over 2, the repetition is dirty")

    def test_the_setup_goes_before_each_one_and_is_not_measured(self):
        data = self.bench("--a", "x", "--b", "y", "--setup", "prepare", "--reps", "2", "--warmup", "1", lines=lambda text: {"seconds": 100, "rest": 50, "cores": 8} if text == "prepare" else {})
        self.assertEqual(len(self.host.ran), 12)
        self.assertEqual(set(self.host.ran[::2]), {"prepare"})
        self.assertEqual(self.of(data, "clean", "dirty"), [(2, 0)] * 2)
        self.assertTrue(all(row["median_seconds"] < 1.01 and row["outside_cores"] < 1 for row in data["lines"]))

    # ---- dirty

    def test_a_dirty_one_is_kept_marked_and_done_again(self):
        data = self.bench("--a", "x", "--reps", "2", "--warmup", "0", lines=[{}, {"seconds": 3, "rest": 4}, {"seconds": 1.5}])
        self.assertEqual([(r["clean"], round(r["seconds"], 3)) for r in data["repetitions"]], [(True, 1), (False, 3), (True, 1.5)])
        self.assertEqual(self.of(data, "clean", "dirty", "slowest_seconds"), [(2, 1, 1.5)])
        self.assertEqual(self.host.looks, 6)    # it waits before that one too

    def test_a_dirty_one_of_a_pair_repeats_both(self):
        data = self.bench("--a", "x", "--b", "y", "--reps", "2", "--warmup", "0", lines=[{}, {"rest": 4}, {}, {}, {}, {}])
        reps = data["repetitions"]
        self.assertEqual([r["clean"] for r in reps], [False, False, True, True, True, True])
        self.assertEqual([{r["name"] for r in reps[i:i + 2]} for i in (0, 2, 4)], [{"A", "B"}] * 3)
        self.assertEqual(self.of(data, "clean", "dirty"), [(2, 1), (2, 1)])
        self.assertEqual((data["difference"]["pairs"], sum(r["outside_cores"] > 2 for r in reps)), (2, 1))

    def test_a_dirty_warm_up_does_not_matter(self):
        data = self.bench("--a", "x", "--reps", "1", lines=[{"rest": 9}, {}])
        self.assertEqual((data["enough"], len(data["repetitions"])), (True, 1))

    def test_when_the_retries_run_out(self):
        data = self.bench("--a", "x", "--reps", "2", "--warmup", "0", "--retries", "1", lines=[{"rest": 9}, {"rest": 9}, {}], code=3)
        self.assertEqual((data["enough"], self.of(data, "clean", "dirty")), (False, [(1, 2)]))
        self.assertEqual(self.text.splitlines()[0], "Not enough: 1 clean of the 2 asked for, some were still dirty after --retries 1.")
        data = self.bench("--a", "x", "--b", "y", "--reps", "2", "--retries", "0", lines=lambda text: {"rest": 9}, code=3)
        self.assertEqual(self.of(data, "clean", "dirty", "median_seconds", "variation_percent", "outside_cores"), [(0, 2, None, None, None)] * 2)
        self.assertIsNone(data["difference"])

    # ---- the wait for a quiet machine

    def test_it_waits_for_two_quiet_looks_in_a_row(self):
        self.bench("--a", "x", "--reps", "1", "--warmup", "0", noise=[0.1, 5, 1.9, 2.5, 1.9, 1.9, 9])
        self.assertEqual(self.host.looks, 6)

    def test_a_machine_that_is_never_quiet_ends_it(self):
        data = self.bench("--a", "x", "--reps", "5", "--wait", "1m", noise=lambda: 5, code=3)
        self.assertEqual((data["why_not"], self.host.looks, self.of(data, "clean")), ("the rest of the machine was too busy, for longer than --wait 60 seconds", 40, [(0,)]))
        self.assertTrue(self.text.startswith("Not enough: 0 clean of the 5 asked for, the rest of the machine was too busy"))

    def test_the_wait_is_for_all_of_them_together_and_quiet_looks_do_not_count(self):
        looks = [5] * 10 + [0.1] * 2 + [5] * 100    # 15 s, one repetition, and the rest
        data = self.bench("--a", "x", "--reps", "5", "--warmup", "0", "--wait", "30s", noise=looks, code=3)
        self.assertEqual((self.host.looks, self.of(data, "clean")), (22, [(1,)]))
        self.bench("--a", "x", "--reps", "50", "--wait", "0s")    # 150 s of looks, all of them quiet

    # ---- a machine that somebody reserved

    def reserve(self, there=True, end=3600, why="recording"):
        """Leave the file of a reservation, or take it away."""
        path = self.home.parent / "runtime/claude-meter/reserve.json"
        self.places.runtime = str(path.parent.parent)
        path.parent.mkdir(parents=True, exist_ok=True)
        now, _ = time.time(), path.unlink(missing_ok=True)
        if there:
            path.write_text(json.dumps({"version": 1, "why": why, "start": now, "end": now + end, "holder": {"pid": 1, "start": "1"}, "session": None, "project": None, "disk": None, "disks": [],
                                        "only": [], "windows": [], "run": None, "left_alone": []}))

    def test_it_waits_while_the_machine_is_reserved(self):
        """As it does for noise: that it is quiet is not enough."""
        def noise():
            if self.host.looks in (2, 6):    # it was already quiet for one look when it starts
                self.reserve(self.host.looks == 2)
            return 0.1

        self.bench("--a", "x", "--reps", "1", "--warmup", "0", noise=noise)
        self.assertEqual((self.host.looks, len(self.host.ran)), (7, 1))

    def test_a_repetition_that_overlaps_a_reservation_is_dirty(self):
        """At its start, in its middle, at its end or in a line too short for a look."""
        def spans(seconds, when):
            """Reserved from before one half a second until before another."""
            def parts():
                for i in range(int(seconds / cm.LOOK)):
                    if len(self.host.ran) == 1 and i in when:
                        self.reserve(i == when[0])
                    yield 0.1
                if len(self.host.ran) == 1 and int(seconds / cm.LOOK) in when:
                    self.reserve()

            return lambda text: {"seconds": seconds, "parts": parts()}

        def quiet():
            self.reserve(False)
            return 0.1

        for seconds, when in ((5, (0, 4)), (5, (4, 6)), (5, (8,)), (5, (10,)), (0.2, (0,))):
            data = self.bench("--a", "x", "--reps", "2", "--warmup", "0", lines=spans(seconds, when), noise=quiet)
            self.assertEqual([r["clean"] for r in data["repetitions"]], [False, True, True], when)
            self.assertLess(data["repetitions"][0]["outside_cores"], 1)

        def ends():    # one that started while the setup ran, and ends before the first look at the line
            self.reserve(False)
            yield 0.1

        def lines(text):
            if text == "prepare" and len(self.host.ran) == 1:
                self.reserve()
            return {} if text == "prepare" else {"seconds": 0.5, "parts": ends()}

        data = self.bench("--a", "x", "--setup", "prepare", "--reps", "2", "--warmup", "0", lines=lines)
        self.assertEqual([r["clean"] for r in data["repetitions"]], [False, True, True])
        self.assertEqual(set(data["repetitions"][0]), {"name", "clean", "seconds", "outside_cores", "peak_outside_cores", "mhz", "celsius"})

    def test_a_reservation_longer_than_the_wait_ends_it(self):
        self.reserve(end=7200)
        until = cm.until_when(time.time() + 7200)
        data = self.bench("--a", "x", "--reps", "5", "--wait", "1m", code=3)
        self.assertEqual((data["why_not"], self.host.looks, self.host.ran), (f'the machine is reserved until {until}, "recording", for longer than --wait 60 seconds', 40, ["x"]))
        self.assertTrue(self.text.startswith(f'Not enough: 0 clean of the 5 asked for, the machine is reserved until {until}, "recording", for longer'), self.text)
        for spoil in (lambda: self.reserve(end=-1), lambda: self.reserve(end=14 * 3600), lambda: Path(self.places.runtime, "claude-meter/reserve.json").write_text("[]"),
                      lambda: (self.reserve(), setattr(self.places, "runtime", ""))):
            spoil()    # and none of these is a reservation
            self.bench("--a", "x", "--reps", "1", "--warmup", "0")
            self.assertEqual(self.host.looks, 2)

    # ---- two lines

    def pairs(self, slower, noise, seed, reps=10):
        """Two lines whose times have a noise, where B takes so many times what A does."""
        def lines():
            chance = random.Random(seed)
            return lambda text: {"seconds": 2 * (slower if text == "b" else 1) * chance.gauss(1, noise)}
        return self.bench("--a", "a", "--b", "b", "--reps", str(reps), lines=lines(), seed=seed)["difference"]

    def test_the_same_program_twice_is_no_difference(self):
        got = self.pairs(1, 0.02, 7)
        self.assertLess(got["low_percent"], 0)
        self.assertGreater(got["high_percent"], 0)
        self.assertRegex(got["sentence"], r"\Ano difference that this can tell: it would have to be over about \d+(\.\d)?%\Z")
        self.assertIn("No difference that this can tell: it would have to be over about ", self.text)

    def test_how_often_it_says_a_difference_that_is_not_there(self):
        """At most in 5% of the experiments, and what chance explains: two standard deviations of so many of them."""
        chance, many = random.Random(1), 1500
        for pairs, real in ((6, 0.031), (7, 0.016), (10, 0.021)):    # real: 2 * P(Binomial(n, 1/2) < k)
            said = 0
            for _ in range(many):
                reps = [cm.Rep(name, chance.gauss(1, 0.03), 0, 0, None, None) for _ in range(pairs) for name in "AB"]
                said += "than" in cm.compared(reps)["sentence"]
            self.assertLessEqual(said / many, 0.05 + 2 * (0.05 * 0.95 / many) ** 0.5, pairs)
            self.assertAlmostEqual(said / many, real, delta=3 * (real * (1 - real) / many) ** 0.5, msg=str(pairs))

    def test_which_values_are_the_ends_of_the_interval(self):
        self.assertEqual({n: cm.edge(n) for n in (0, 1, 5, 6, 8, 9, 10, 11, 12, 15, 20, 30, 100)},
                         {0: 0, 1: 0, 5: 0, 6: 1, 8: 1, 9: 2, 10: 2, 11: 2, 12: 3, 15: 4, 20: 6, 30: 10, 100: 40})    # those of the tables of the sign test
        self.assertEqual([n for n in range(50) if cm.edge(n)][0], cm.PAIRS)
        for changes, low, high in ((range(1, 7), 1, 6), (range(1, 10), 2, 8), (range(1, 11), 2, 9), (range(1, 21), 6, 15), (range(1, 31), 10, 21), ([50, 3, 1, 2, 4, 5, 6, 7, 8, -40], 1, 8)):
            changes = random.Random(3).sample(list(changes), len(changes))    # in any order
            got = cm.compared([cm.Rep(name, 1 + (c / 100 if name == "B" else 0), 0, 0, None, None) for c in changes for name in "AB"])
            self.assertEqual((round(got["low_percent"], 6), round(got["high_percent"], 6), got["pairs"]), (low, high, len(changes)))

    def test_a_clear_difference(self):
        got = self.pairs(1.05, 0.01, 7)
        self.assertRegex(got["sentence"], r"\AB is \d\.\d% slower than A \(\d\.\d% to \d\.\d%\)\Z")
        self.assertTrue(0 < got["low_percent"] <= got["median_percent"] <= got["high_percent"])
        self.assertAlmostEqual(got["median_percent"], 5, delta=1.5)
        got = self.pairs(0.7, 0.01, 7)
        m = re.fullmatch(r"B is (\d+\.\d)% faster than A \((\d+\.\d)% to (\d+\.\d)%\)", got["sentence"])
        self.assertTrue(28 < float(m[2]) <= float(m[1]) <= float(m[3]) < 32, got)

    def test_an_interval_that_touches_zero_says_no_difference(self):
        for changes in ([0] * 10, [0, 0, 0, 0, 0, 0, 5, 5, 5, 5], [0] * 5 + [-9] * 5):
            reps = [cm.Rep(name, 1 + (c / 100 if name == "B" else 0), 0, 0, None, None) for c in changes for name in "AB"]
            self.assertIn("no difference", cm.compared(reps)["sentence"], changes)

    def test_with_few_pairs_there_is_no_sentence(self):
        got = self.pairs(2, 0.001, 7, reps=5)
        self.assertEqual((got["pairs"], got["low_percent"], got["high_percent"], got["sentence"]), (5, None, None, None))
        self.assertIn("In the middle of 5 pairs B took +", self.text)
        self.assertNotRegex(self.text, "slower|faster than|no difference")
        self.assertIsNotNone(self.pairs(2, 0.001, 7, reps=6)["sentence"])

    def test_they_go_in_pairs_and_in_any_order(self):
        self.bench("--a", "a", "--b", "b", "--reps", "20", "--warmup", "0")
        pairs = ["".join(self.host.ran[i:i + 2]) for i in range(0, 40, 2)]
        self.assertEqual(set(pairs), {"ab", "ba"})
        self.assertEqual(self.host.looks, 40)    # nothing is waited for between the two

    # ---- a line that fails, and an end before time

    def fails(self, *argv, lines):
        """As the program runs it: what it printed on standard error."""
        host = Host(self.places, lines=lines)
        with mock.patch.object(cm, "Host", lambda places: host):
            self.assertEqual(self.run_it("bench", *argv, code=1), "")
        return host

    def test_a_line_that_fails_ends_it_and_shows_the_end_of_its_output(self):
        output = "".join(f"line {i}\n" for i in range(100)).encode() + b"\x1b[31mbad \xff\n"
        host = self.fails("--a", "good", "--b", "wrong", lines=lambda text: {"status": 3, "tail": output} if text == "wrong" else {"tail": b"secret"})
        self.assertEqual(self.stderr.splitlines()[0], "line 81")
        self.assertEqual(self.stderr.splitlines()[-2:], ["[31mbad \ufffd", "claude-meter: B failed with exit status 3, and this is how its output ended: wrong"])
        self.assertNotIn("secret", self.stderr)
        self.assertEqual(host.ran, ["good", "wrong"])
        self.fails("--a", "wrong", "--json", lines=lambda text: {"status": 1})
        self.assertEqual(self.stderr, "claude-meter: A failed with exit status 1: wrong\n")

    def test_a_setup_that_fails(self):
        host = self.fails("--a", "x", "--setup", "wrong", lines=lambda text: {"status": 127 if text == "wrong" else 0})
        self.assertEqual((self.stderr, host.ran), ("claude-meter: the --setup of A failed with exit status 127: wrong\n", ["wrong"]))

    def test_a_ctrl_c_shows_what_there_is(self):
        data = self.bench("--a", "x", "--reps", "9", noise=[0.1] * 6 + [None], code=130)
        self.assertEqual((data["enough"], data["why_not"], self.of(data, "clean")), (False, "it was stopped", [(3,)]))
        self.assertIn("Not enough: 3 clean of the 9 asked for, it was stopped.", self.text)

    # ---- the command line

    def test_bad_options(self):
        for argv, text in (((), "--a"), (("--a", ""), "it is empty"), (("--a", "x", "--reps", "0"), "1 or more"), (("--a", "x", "--reps", "x"), "not a whole number"),
                           (("--a", "x", "--wait", "10"), "is not a time"), (("--a", "x", "--wait=-5m"), "is not a time"), (("--a", "x", "--max-outside", "nan"), "not a number of cores"), (("--a", "x", "y"), "unrecognized")):
            self.run_it("bench", *argv, code=2)
            self.assertIn(text, self.stderr)
        a = cm.arguments(["bench", "--a", "x"])
        self.assertEqual((a.reps, a.warmup, a.retries, a.max_outside, a.wait, a.b, a.setup), (10, 1, 3, 2, 600, None, None))
        self.assertEqual([cm.patience_of(x) for x in ("90s", "10m", "1h")], [90, 600, 3600])

    def test_the_help_says_what_it_does_not_see(self):
        text = " ".join(self.run_it("bench", "--help").split())
        for words in ("not the memory bandwidth, the cache or the disk", "What a line leaves running counts as outside", "with fewer than 6 clean pairs there is none", "an interval of 95% or more",
                      "used more, on average, is dirty", "What leaves its session (setsid, a daemon) is never stopped, not even by a Ctrl-C"):
            self.assertIn(words, text)

    def test_without_the_proc_of_linux(self):
        (self.proc / "stat").unlink(missing_ok=True)
        with self.assertRaisesRegex(cm.Problem, "this needs Linux"):
            cm.machine_cpu(self.places)

    def test_it_fits_the_terminal(self):
        line = "x \x1b]0;y\x07" * 40
        for width in (40, 80, 200):
            with mock.patch.dict(os.environ, {"COLUMNS": str(width)}):
                self.bench("--a", line, "--b", "y", "--reps", "6")
            self.assertLessEqual(max(map(len, self.text.splitlines())), width)
            self.assertNotIn("\x1b", self.text)

    def test_the_fields_of_the_json_are_those_of_the_readme(self):
        data = self.bench("--a", "x", "--b", "y", "--reps", "6")
        text = (ROOT / "README.md").read_text().partition("**`claude-meter bench --json`**")[2].partition("**`claude-meter reserve --json`**")[0]
        parts = re.split(r"(?m)^\*\*(?=`lines|`difference|`repetitions)", text)
        self.assertEqual([set(re.findall(r"(?m)^\| `(\w+)` \|", part)) for part in parts],
                         [set(data), set(data["lines"][0]), set(data["difference"]), set(data["repetitions"][0])])


class Real(Case):
    """With real lines, and real signals."""

    def setUp(self):
        super().setUp()
        self.mark = f"{random.randrange(10 ** 6, 10 ** 7)}"    # of the processes of this test: `sleep 300.<mark>`
        self.addCleanup(self.sweep)

    def sweep(self):
        """What a test that failed left."""
        for pid in self.alive():
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, signal.SIGKILL)

    def alive(self):
        found = []
        for pid in filter(str.isdigit, os.listdir("/proc")):
            with contextlib.suppress(OSError):
                if f"300.{self.mark}" in Path(f"/proc/{pid}/cmdline").read_text().split("\0"):
                    found.append(int(pid))
        return found

    def wait_for(self, what, seconds=15):
        until = time.monotonic() + seconds
        while not what():
            self.assertLess(time.monotonic(), until)
            time.sleep(0.02)

    def start(self, *argv):
        env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
        return subprocess.Popen([sys.executable, str(SCRIPT), "bench", "--max-outside", "1000", *argv], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def test_a_signal_leaves_no_child(self):
        """Also one that does not listen, one in the background, and what the setup left."""
        line = f"sleep 300.{self.mark} & (trap '' TERM; sleep 300.{self.mark}; sleep 300.{self.mark}) & sleep 300.{self.mark}"
        self.addCleanup(signal.signal, signal.SIGINT, signal.signal(signal.SIGINT, signal.default_int_handler))    # a shell's & leaves it ignored
        for number, code in ((signal.SIGINT, 130), (signal.SIGTERM, 143)):
            p = self.start("--a", line, "--setup", f"sleep 300.{self.mark} &", "--warmup", "0", "--reps", "2")
            self.addCleanup(p.kill)
            self.wait_for(lambda: len(self.alive()) == 4)
            p.send_signal(number)
            out, err = p.communicate(timeout=15)
            self.assertEqual((p.returncode, err, self.alive()), (code, "", []))
            self.assertTrue(out.startswith("Not enough: 0 clean of the 2 asked for, it was stopped."), out)

    def test_the_whole_program(self):
        before = sorted(self.home.parent.rglob("*"))
        p = self.start("--a", f"cat; echo printed; sleep 300.{self.mark} & umask", "--reps", "1", "--json")
        out, err = p.communicate(timeout=30)
        data = json.loads(out)
        self.assertEqual((p.returncode, err, data["enough"], self.alive()), (0, "", True, []))
        self.assertLess(data["lines"][0]["median_seconds"], 5)    # it did not wait for what the line left
        self.assertEqual(sorted(self.home.parent.rglob("*")), before)    # it writes no file

    def line(self, text, setup=None):
        with cm.Host(cm.Places()) as host, host.line(text) as ran:
            return ran

    def test_how_a_line_ends(self):
        for text, status, tail in (("echo out; echo err >&2; exit 3", 3, b"out\nerr\n"), ("kill -9 $$", 137, b""), ("umask 022; umask; cat", 0, b"0022\n"), ("no-such-command 2>/dev/null", 127, b"")):
            ran = self.line(text)
            self.assertEqual((ran.status, ran.tail), (status, tail), text)
        ran = self.line("i=0; while [ $i -lt 20000 ]; do echo line $i; i=$((i+1)); done")
        self.assertEqual((ran.status, len(ran.tail)), (0, cm.TAIL))
        self.assertTrue(ran.tail.endswith(b"line 19999\n"))

    def test_a_wake_up_without_output_does_not_end_the_reading(self):
        """The line writes more than its pipe holds: when nobody reads, it waits for good (here, until `timeout`)."""
        real, failed = os.read, []

        def read(file, size):
            if size == 1 << 16 and not failed:    # that of the output, and not the others of this process
                failed.append(file)
                raise BlockingIOError
            return real(file, size)

        with mock.patch.object(cm.os, "read", read):
            ran = self.line("timeout 5 head -c 1000000 /dev/zero && echo end")
        self.assertEqual((ran.status, ran.tail[-5:], len(failed)), (0, b"\0end\n", 1))

    def test_a_line_that_closes_its_output_goes_on(self):
        ran = self.line("exec >&- 2>&-; sleep 0.3; exit 4")
        self.assertEqual((ran.status, ran.tail), (4, b""))

    def test_its_times_and_its_cpu(self):
        with cm.Host(cm.Places()) as host:
            looks, start = [], host.moment()
            with host.line("i=0; while [ $i -lt 400000 ]; do i=$((i+1)); done; sleep 0.6", looks.append) as ran:
                pass
            wall = host.steady() - start.clock
            used = host.children() - start.own
        self.assertTrue(0.6 <= ran.clock - start.clock <= wall)
        self.assertGreater(used, 0.05)
        self.assertGreaterEqual(len(looks), 1)
        self.assertGreater(looks[-1].own - start.own, used / 3)    # it is seen before the line ends

    def test_what_the_setup_leaves_is_there_for_the_line(self):
        with cm.Host(cm.Places()) as host:
            rep = cm.repeat(host, "A", f"sleep 0.2; kill -0 $(cat {self.home}/pid)", f"sleep 300.{self.mark} & echo $! > {self.home}/pid")
            self.assertEqual((rep.name, self.alive()), ("A", []))
            self.assertRegex(json.dumps(rep[4:6]), r"\[(\d+|null), ([\d.]+|null)\]")

    def test_the_signals_are_as_they_were_afterwards(self):
        names = (signal.SIGCHLD, signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
        before = [signal.getsignal(x) for x in names]
        self.line("true")
        self.assertEqual([signal.getsignal(x) for x in names], before)
        self.assertEqual(signal.set_wakeup_fd(-1), -1)


if __name__ == "__main__":
    unittest.main()
