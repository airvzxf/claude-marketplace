"""Tests for the second-opinion plugin's ask.sh (stdlib only; needs bash and jq).

Each test runs ask.sh in a throwaway HOME with a fake agy and a fake curl on
PATH, so no real model is asked and no real key is read.
Run from the repository root:  python3 -m unittest discover -s tests -v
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
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ASK = ROOT / "plugins/second-opinion/skills/second-opinion/ask.sh"
KEY = "sk-test-key-123"

# agy: keeps its arguments and its standard input, prints its model and whether its folder is empty. By the model's
# last word: -broken fails, -silent and -blank say nothing and end well, -slow never ends by itself, -later ends once
# $FAKE_DIR/go exists.
FAKE_AGY = """#!/bin/bash
printf '%s\\n' "$@" > "$FAKE_DIR/agy-args"
cat > "$FAKE_DIR/agy-stdin"
model=""
while (( $# )); do [[ "$1" == --model ]] && model="$2"; shift; done
echo $$ > "$FAKE_DIR/agy-pid"
case "$model" in
  *-broken) echo "agy: quota exhausted"; exit 5 ;;
  *-silent) exit 0 ;;
  *-blank) printf ' \\n\\n'; exit 0 ;;
  *-slow) sleep 30 ;;
  *-later) for (( i = 0; i < 600; i++ )); do [[ -e "$FAKE_DIR/go" ]] && break; sleep 0.05; done ;;
esac
echo "[risk] from $model, folder holds $(ls -A | wc -l) files"
"""

# curl: keeps its arguments, its standard input and the request body, and answers with $FAKE_DIR/response, the HTTP
# code in $FAKE_DIR/code and the exit code in $FAKE_DIR/exit.
FAKE_CURL = """#!/bin/bash
printf '%s\\n' "$@" > "$FAKE_DIR/curl-args"
cat > "$FAKE_DIR/curl-stdin"
out=""
while (( $# )); do
  case "$1" in
    -o) out="$2"; shift ;;
    --data-binary) cat "${2#@}" > "$FAKE_DIR/body" ;;   # not cp, which fails when another curl makes the file first
  esac
  shift
done
cp "$FAKE_DIR/response" "$out"
cat "$FAKE_DIR/code"
exit "$(cat "$FAKE_DIR/exit")"
"""

# bwrap: keeps its arguments, its environment's key and its standard input, and answers with $FAKE_DIR/mcode.
FAKE_BWRAP = """#!/bin/bash
printf '%s\\n' "$@" > "$FAKE_DIR/bwrap-args"
cat > "$FAKE_DIR/bwrap-stdin"
cat "$FAKE_DIR/mcode"
exit "$(cat "$FAKE_DIR/mcode-exit")"
"""

# date: the hour of Shanghai is the one in $FAKE_DIR/hour; anything else is the real date.
FAKE_DATE = """#!/bin/bash
[[ "$TZ" == CST-8 && "$*" == +%H ]] && exec cat "$FAKE_DIR/hour"
exec /usr/bin/date "$@"
"""


def delta(text, index=1, kind="text"):
    return {"type": "content_block_delta", "index": index, "delta": {"type": f"{kind}_delta", kind: text}}


def ending(reason="end_turn"):
    return {"type": "message_delta", "delta": {"stop_reason": reason}, "usage": {"output_tokens": 9}}


STOP = {"type": "message_stop"}
ANSWER = [{"type": "message_start", "message": {"id": "m", "content": []}},
          {"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": ""}},
          delta("hidden", 0, "thinking"), {"type": "content_block_stop", "index": 0}, {"type": "ping"},
          {"type": "content_block_start", "index": 1, "content_block": {"type": "text", "text": ""}},
          delta("[missing] the roll"), delta("back plan"), {"type": "content_block_stop", "index": 1}, ending(), STOP]


def stream(events):
    return "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events)


class AskCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.fake = self.home / "fake"
        self.fake.mkdir()
        self.bin = self.home / "bin"
        self.bin.mkdir()
        for name, text in (("agy", FAKE_AGY), ("curl", FAKE_CURL)):
            self.program(self.bin / name, text)
        self.env = {"HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin", "LC_ALL": "C",
                    "FAKE_DIR": str(self.fake), "CLAUDE_CODE_SESSION_ID": "abcdef12-0000"}
        self.state = self.home / ".local/state/second-opinion"
        self.addCleanup(self.stop_models)
        self.brief = self.home / "brief.md"
        self.brief.write_text("Decide between A and B.\n")
        self.respond(200, ANSWER)

    def stop_models(self):
        """A test that ends before its models leaves none of them at work."""
        for path in self.state.glob("running/*/*/pid"):
            try:
                os.killpg(int(path.read_text()), signal.SIGKILL)
            except (OSError, ValueError):
                pass

    def program(self, path, text):
        path.write_text(text)
        path.chmod(path.stat().st_mode | stat.S_IXUSR)

    def respond(self, code, body, exit=0):
        """What the fake curl answers: a list is a stream of events, a dict one JSON body, a string itself."""
        text = body if isinstance(body, str) else stream(body) if isinstance(body, list) else json.dumps(body)
        for name, value in (("code", code), ("response", text), ("exit", exit)):
            (self.fake / name).write_text(str(value))

    def inside(self, code, *args):
        """What `code` prints when it runs after the functions of ask.sh, in the place of its command."""
        functions, command, _ = ASK.read_text().rpartition('\ncase "${1:-}" in\n')
        self.assertTrue(command)
        script = self.home / "inside.sh"
        script.write_text(f"{functions}\n{code}\n")
        run = subprocess.run(["bash", str(script), *args], env=self.env, capture_output=True, text=True, timeout=30)
        self.assertEqual(run.stderr, "")
        return run.stdout.splitlines()

    def environment(self, key=KEY, **extra):
        env = dict(self.env, **extra)
        if key:
            env["MINIMAX_API_KEY"] = key
        return env

    def run_ask(self, *args, key=KEY, **extra):
        return subprocess.run(["bash", str(ASK), *args], env=self.environment(key, **extra), capture_output=True, text=True,
                              timeout=30)

    def ask(self, *models, key=KEY, **extra):
        return self.run_ask(str(self.brief), *models, key=key, **extra)

    def log(self):
        return [json.loads(line) for line in (self.state / "log.jsonl").read_text().splitlines()]

    def calls(self):
        return sorted(path.name for path in (self.state / "running").iterdir())

    def until(self, condition, what):
        for _ in range(200):
            if condition():
                return
            time.sleep(0.05)
        self.fail(f"timed out: {what}")

    def body(self):
        return json.loads((self.fake / "body").read_text())

    def assertEnds(self, pid):
        def ended():
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return True
        self.addCleanup(lambda: ended() or os.kill(pid, signal.SIGKILL))
        self.until(ended, f"process {pid} goes on")


class OneModel(AskCase):
    def test_gemini_by_default_from_an_empty_folder(self):
        run = self.ask()
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertIn("[risk] from gemini-4-neon-high, folder holds 0 files", run.stdout)
        self.assertRegex(run.stdout, r"-- second-opinion: model gemini-4-neon-high, \d+ s, exit 0\n")
        self.assertNotIn("==", run.stdout)
        [entry] = self.log()
        self.assertEqual((entry["model"], entry["effort"], entry["exit"]), ("gemini-4-neon-high", "high", 0))
        self.assertEqual(Path(entry["brief"]).read_text(), "Decide between A and B.\n")
        # The last line names the file for what became of each point: beside the brief's copy, under the same name.
        points = Path(run.stdout.splitlines()[-1].split("what you did with each point to ")[1])
        self.assertEqual(points, Path(entry["brief"]).parents[1] / "points" / Path(entry["brief"]).name)
        self.assertTrue(points.parent.is_dir())

    def test_gemini_reads_the_prompt_on_its_standard_input(self):
        self.brief.write_text("á" * 75_000)       # as an argument it would not fit
        run = self.ask()
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertTrue((self.fake / "agy-stdin").read_text().endswith("--- BRIEF ---\n" + "á" * 75_000))
        args = (self.fake / "agy-args").read_text().split("\n")
        self.assertNotIn("--print", args)
        self.assertEqual(args[:-1], ["--input-format", "text", "--model", "gemini-4-neon-high", "--mode", "plan",
                                     "--print-timeout", "1500s"])

    def test_inside_an_agent_box_gemini_gets_the_prompt_as_an_argument(self):
        run = self.ask(AGENT_BOX_FOLDER="/box")
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        args = (self.fake / "agy-args").read_text()
        self.assertTrue(args.startswith("--print\nYou are a second opinion"))
        self.assertIn("--- BRIEF ---\nDecide between A and B.\n--model\ngemini-4-neon-high\n", args)
        self.brief.write_text("x" * 119_500)
        run = self.ask(AGENT_BOX_FOLDER="/box")
        self.assertEqual(run.returncode, 2)
        self.assertRegex(run.stdout, r"the prompt is 120\d{3} bytes and agy takes 120000 at most")

    def test_a_brief_too_long_for_gemini_alone_asks_for_a_shorter_one(self):
        self.brief.write_text("x" * 179_500)
        run = self.ask()
        self.assertEqual(run.returncode, 2)
        self.assertRegex(run.stdout, r"gemini-4-neon-high was not asked: the prompt is 180\d{3} bytes and agy takes 180000 at "
                                     r"most; write a shorter brief")
        self.assertFalse((self.fake / "agy-args").exists())
        self.assertEqual([(entry["model"], entry["exit"]) for entry in self.log()], [("gemini-4-neon-high", 2)])

    def test_a_failing_model_keeps_its_exit_code(self):
        run = self.ask("gemini-4-neon-broken")
        self.assertEqual(run.returncode, 5)
        self.assertIn("agy: quota exhausted", run.stdout)
        self.assertEqual(self.log()[0]["exit"], 5)

    def test_a_blank_answer_is_a_failure_though_the_model_ended_well(self):
        for model in ("gemini-4-neon-silent", "gemini-4-neon-blank"):
            run = self.ask(model)
            self.assertEqual(run.returncode, 1, run.stdout)
            self.assertRegex(run.stdout, rf"^ask\.sh: no answer from {model}\n\n-- second-opinion: model {model}, \d+ s, exit 1\n")
            self.assertEqual((self.log()[-1]["exit"], self.log()[-1]["answer"]), (1, f"ask.sh: no answer from {model}\n"))

    def test_minimax_gets_the_effort_from_the_last_word(self):
        run = self.ask("MiniMax-M4-medium")
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertIn("[missing] the rollback plan\n", run.stdout)
        self.assertNotIn("hidden", run.stdout)
        body = self.body()
        self.assertEqual(body["model"], "MiniMax-M4")
        self.assertEqual(body["output_config"], {"effort": "medium"})
        self.assertEqual(body["thinking"], {"type": "adaptive"})
        self.assertIn("--- BRIEF ---\nDecide between A and B.", body["messages"][0]["content"])
        self.assertEqual(self.log()[0]["effort"], "medium")

    def test_minimax_without_an_effort_asks_at_high(self):
        self.ask("MiniMax-M4")
        body = self.body()
        self.assertEqual((body["model"], body["output_config"]["effort"]), ("MiniMax-M4", "high"))

    def test_deepseek_goes_to_the_minimax_api_with_its_effort(self):
        run = self.ask("DeepSeek-Flash-medium")
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertIn("[missing] the rollback plan", run.stdout)
        self.assertNotIn("[risk] from", run.stdout)
        body = self.body()
        self.assertEqual((body["model"], body["output_config"]), ("DeepSeek-Flash", {"effort": "medium"}))
        args = (self.fake / "curl-args").read_text().splitlines()
        self.assertEqual(args[-1], "https://api.minimax.io/anthropic/v1/messages")
        self.assertEqual(self.log()[0]["effort"], "medium")

    def test_deepseek_without_an_effort_asks_at_high(self):
        self.ask("DeepSeek-Flash")
        body = self.body()
        self.assertEqual((body["model"], body["output_config"]["effort"]), ("DeepSeek-Flash", "high"))
        self.assertEqual(self.log()[0]["effort"], "high")

    def test_the_key_goes_on_standard_input_never_on_the_command_line(self):
        self.ask("MiniMax-M4-medium")
        self.assertNotIn(KEY, (self.fake / "curl-args").read_text())
        self.assertIn(f'header = "Authorization: Bearer {KEY}"', (self.fake / "curl-stdin").read_text())
        self.assertNotIn(KEY, json.dumps(self.log()))

    def test_the_key_comes_from_the_mmx_config_when_the_environment_has_none(self):
        (self.home / ".mmx").mkdir()
        (self.home / ".mmx/config.json").write_text(json.dumps({"api_key": "sk-from-mmx"}))
        run = self.ask("MiniMax-M4-medium", key=None)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertIn("Bearer sk-from-mmx", (self.fake / "curl-stdin").read_text())

    def test_no_key_is_an_error_that_names_the_fix(self):
        run = self.ask("MiniMax-M4-medium", key=None)
        self.assertEqual(run.returncode, 3)
        self.assertIn("set MINIMAX_API_KEY or log in with the mmx CLI", run.stdout)

    def test_an_http_error_shows_the_api_message(self):
        self.respond(429, {"error": {"type": "rate_limit_error", "message": "usage limit reached"}})
        run = self.ask("MiniMax-M4-medium")
        self.assertEqual(run.returncode, 1)
        self.assertIn("MiniMax answered HTTP 429: usage limit reached", run.stdout)

    def test_a_trailing_slash_in_the_base_url_is_dropped(self):
        self.ask("MiniMax-M4-medium", MINIMAX_BASE_URL="https://api.example.test/anthropic/")
        args = (self.fake / "curl-args").read_text().splitlines()
        self.assertEqual(args[-1], "https://api.example.test/anthropic/v1/messages")

    def test_a_bad_brief_is_refused_before_any_model(self):
        for text in ("", "x" * 600_001):
            self.brief.write_text(text)
            run = self.ask("MiniMax-M4-medium")
            self.assertEqual(run.returncode, 2)
            self.assertFalse((self.fake / "curl-args").exists())
        self.assertIn("brief is 600001 bytes; keep it under 600000", run.stderr)

    def test_the_log_says_how_the_model_was_asked(self):
        self.ask("gemini-4-neon-high")
        self.ask("DeepSeek-Flash-high")
        self.assertEqual([entry["via"] for entry in self.log()], ["agy", "api"])
        self.assertEqual(list(self.log()[0]), ["date", "folder", "session", "model", "effort", "seconds", "brief_bytes",
                                               "brief", "exit", "answer", "via"])


class Stream(AskCase):
    """What the MiniMax API answers, event by event."""

    def fails(self, *expected, status=1):
        run = self.ask("DeepSeek-Flash-high")
        self.assertEqual(run.returncode, status, run.stdout + run.stderr)
        for text in expected:
            self.assertIn(text, run.stdout)
        self.assertEqual(self.log()[-1]["exit"], status)
        return run.stdout

    def test_the_request_asks_for_a_stream_with_room_to_think(self):
        self.ask("DeepSeek-Flash-high")
        self.assertEqual((self.body()["stream"], self.body()["max_tokens"]), (True, 128000))
        args = (self.fake / "curl-args").read_text().splitlines()
        self.assertIn("-N", args)
        self.assertIn(args[args.index("--max-time") + 1], ("1499", "1500"))

    def test_a_brief_of_500_kb_reaches_the_api_whole(self):
        self.brief.write_text("ñ" * 250_000)
        self.assertEqual(self.ask("DeepSeek-Flash-high").returncode, 0)
        self.assertTrue(self.body()["messages"][0]["content"].endswith("--- BRIEF ---\n" + "ñ" * 250_000))

    def test_two_blocks_of_text_come_in_two_lines(self):
        self.respond(200, [delta("[risk] a", 1), delta("[risk] ñ\n[risk] c", 3), ending(), STOP])
        self.assertIn("[risk] a\n[risk] ñ\n[risk] c\n", self.ask("DeepSeek-Flash-high").stdout)

    def test_windows_line_ends_and_no_space_after_the_colon(self):
        self.respond(200, stream(ANSWER).replace("data: ", "data:").replace("\n", "\r\n"))
        self.assertIn("[missing] the rollback plan\n", self.ask("DeepSeek-Flash-high").stdout)

    def test_an_answer_without_text_is_an_error(self):
        self.respond(200, [delta("...", 0, "thinking"), ending("max_tokens"), STOP])
        self.fails("MiniMax sent no text (stop reason: max_tokens)\n")

    def test_a_text_cut_at_the_limit_of_tokens_is_an_answer_that_says_so(self):
        self.respond(200, [delta("[risk] one\n[risk] tw"), ending("max_tokens"), STOP])
        run = self.ask("DeepSeek-Flash-high")
        self.assertEqual(run.returncode, 0, run.stdout)
        self.assertEqual(self.log()[0]["answer"], "[risk] one\n[risk] tw\nask.sh: the answer ends here because it reached the "
                                                  "limit of 128000 tokens\n")
        self.assertIn("limit of 128000 tokens\n\n-- second-opinion", run.stdout)
        self.respond(200, ANSWER)
        self.assertNotIn("limit", self.ask("DeepSeek-Flash-high").stdout)

    def test_an_error_event_is_an_error_that_shows_what_arrived(self):
        error = {"type": "error", "error": {"type": "overloaded_error", "message": "overloaded, try later"}}
        self.respond(200, [error])
        self.assertNotIn("What arrived", self.fails("MiniMax stopped with an error: overloaded, try later\n"))
        self.respond(200, [delta("[risk] half of"), error])
        self.fails("MiniMax stopped with an error: overloaded, try later\nWhat arrived:\n[risk] half of\n")

    def test_a_json_body_without_events_is_an_error_with_its_message(self):
        self.respond(200, {"base_resp": {"status_code": 1008, "status_msg": "insufficient balance"}})
        self.fails("MiniMax sent no text (stop reason: none): insufficient balance")
        self.respond(200, {"error": {"type": "api_error", "message": "no such model"}})
        self.fails("MiniMax sent no text (stop reason: none): no such model")
        self.respond(200, "<html>gateway</html>")
        self.fails("MiniMax sent no text (stop reason: none): <html>gateway</html>")

    def test_an_answer_cut_half_way_is_an_error_that_shows_what_arrived(self):
        cut = stream([delta("[risk] one\n[ri"), delta("sk] tw")]) + 'event: content_block_delta\ndata: {"type":"content_b'
        self.respond(200, cut, exit=18)
        self.fails("the answer of MiniMax was cut before its end (curl exit 18)\nWhat arrived:\n[risk] one\n[risk] tw\n", status=18)
        self.respond(200, cut)
        self.fails("the answer of MiniMax was cut before its end (curl exit 0)\nWhat arrived:\n[risk] one\n", status=1)

    def test_a_connection_that_ends_badly_after_the_last_event_lost_nothing(self):
        self.respond(200, ANSWER, exit=56)
        run = self.ask("DeepSeek-Flash-high")
        self.assertEqual(run.returncode, 0, run.stdout)
        self.assertNotIn("curl", run.stdout)

    def test_a_request_that_fails_shows_the_exit_code_of_curl(self):
        self.respond("000", "", exit=6)
        self.fails("the MiniMax request failed (curl exit 6)", status=6)
        self.respond(200, [delta("...", 0, "thinking")], exit=28)
        self.fails("the MiniMax request failed (curl exit 28)", status=28)


class SeveralModels(AskCase):
    def test_each_answer_comes_under_its_model_and_shares_the_brief_copy(self):
        run = self.ask("MiniMax-M4-medium", "gemini-4-neon-high")
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        first, second = run.stdout.index("== MiniMax-M4-medium =="), run.stdout.index("== gemini-4-neon-high ==")
        self.assertLess(first, second)
        self.assertIn("[missing] the rollback plan", run.stdout[first:second])
        self.assertIn("[risk] from gemini-4-neon-high", run.stdout[second:])
        log = self.log()        # in the order in which they ended
        self.assertEqual(sorted(entry["model"] for entry in log), ["MiniMax-M4-medium", "gemini-4-neon-high"])
        self.assertEqual(log[0]["brief"], log[1]["brief"])

    def test_one_answer_is_enough_for_success(self):
        run = self.ask("gemini-4-neon-broken", "MiniMax-M4-medium")
        self.assertEqual(run.returncode, 0)
        self.assertIn("model gemini-4-neon-broken, ", run.stdout)
        self.assertIn("exit 5", run.stdout)

    def test_a_brief_too_long_for_gemini_still_reaches_the_others(self):
        self.brief.write_text("x" * 200_000)
        run = self.ask("gemini-4-neon-high", "DeepSeek-Flash-high")
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        gemini, other = run.stdout.split("== DeepSeek-Flash-high ==")
        self.assertRegex(gemini, r"was not asked: the prompt is 20\d{4} bytes and agy takes 180000 at most")
        self.assertIn("[missing] the rollback plan", other)
        self.assertFalse((self.fake / "agy-args").exists())

    def test_a_cancelled_call_stops_every_model_it_started(self):
        for sent, code in ((signal.SIGTERM, 143), (signal.SIGINT, 130), (signal.SIGHUP, 129)):
            pid_file = self.fake / "agy-pid"
            pid_file.unlink(missing_ok=True)
            proc = subprocess.Popen(["bash", str(ASK), str(self.brief), "gemini-4-neon-slow", "MiniMax-M4-medium"],
                                    env=self.environment(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                    # A suite started with `&` ignores Ctrl-C, and so would all that it starts.
                                    preexec_fn=lambda: signal.signal(signal.SIGINT, signal.SIG_DFL))
            self.until(lambda: pid_file.exists() and pid_file.read_text().strip(), "agy never started")
            proc.send_signal(sent)
            self.assertEqual(proc.wait(timeout=10), code)
            self.assertEnds(int(pid_file.read_text()))
            # Nothing waits for a later command, and the model that was stopped has no line in the log.
            self.assertEqual(self.calls(), [])
            self.assertNotIn("gemini-4-neon-slow", (self.state / "log.jsonl").read_text() if (self.state / "log.jsonl").exists() else "")

    def test_when_all_fail_the_first_exit_code_wins(self):
        run = self.ask("gemini-4-neon-broken", "MiniMax-M4-medium", key=None)
        self.assertEqual(run.returncode, 5)

    def test_models_that_end_together_do_not_mix_their_lines_in_the_log(self):
        long = "[risk] " + "x" * 300_000
        self.respond(200, [delta(long), ending(), STOP])
        self.ask(*["DeepSeek-Flash-high"] * 6)
        self.assertEqual([entry["answer"].strip() for entry in self.log()], [long] * 6)


class SlowModels(AskCase):
    """A model that takes longer than the command goes on, and its answer is read later."""

    def start(self, *models, **extra):
        # bash counts whole seconds, so a wait of 1 can be over at once: enough only when no model has to end in it.
        run = self.ask(*models, SECOND_OPINION_WAIT_SECONDS="1" if len(models) == 1 else "4", **extra)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        [name] = self.calls()
        return run, name

    def wait(self, name, seconds="1", **extra):
        return self.run_ask("--wait", name, SECOND_OPINION_WAIT_SECONDS=seconds, **extra)

    def go(self):
        (self.fake / "go").touch()

    def test_the_answer_of_a_slow_model_is_read_later_and_only_once(self):
        run, name = self.start("gemini-4-neon-later", "MiniMax-M4-medium")
        self.assertIn("[missing] the rollback plan", run.stdout)
        self.assertNotIn("== gemini-4-neon-later ==", run.stdout)
        order = re.search(r"^-- second-opinion: model gemini-4-neon-later is still thinking after \d+ s, read its answer with: "
                          r"(.+)$", run.stdout, re.M)[1]
        self.assertEqual(order, f"'{ASK}' --wait {name}")
        self.assertTrue(run.stdout.splitlines()[-1].endswith(f"/points/{name}.md"))
        self.assertEqual([entry["model"] for entry in self.log()], ["MiniMax-M4-medium"])

        # Still thinking: it says so again, and repeats nothing.
        again = subprocess.run(order, shell=True, env=self.environment(SECOND_OPINION_WAIT_SECONDS="0"), capture_output=True,
                               text=True, timeout=30)
        self.assertEqual(again.returncode, 0, again.stdout + again.stderr)
        self.assertIn("gemini-4-neon-later is still thinking after", again.stdout)
        self.assertNotIn("rollback", again.stdout)

        self.go()
        last = self.wait(name, "20")
        self.assertEqual(last.returncode, 0, last.stdout + last.stderr)
        self.assertIn("== gemini-4-neon-later ==\n[risk] from gemini-4-neon-later", last.stdout)
        self.assertNotIn("rollback", last.stdout)
        self.assertNotIn("still thinking", last.stdout)
        self.assertTrue(last.stdout.splitlines()[-1].endswith(f"/points/{name}.md"))
        self.assertEqual(self.calls(), [])
        self.assertEqual([entry["model"] for entry in self.log()], ["MiniMax-M4-medium", "gemini-4-neon-later"])
        self.assertEqual(self.wait(name).returncode, 2)

    def test_the_log_gets_its_line_though_nobody_reads_the_answer(self):
        _, name = self.start("gemini-4-neon-later")
        self.assertFalse((self.state / "log.jsonl").exists())
        self.go()
        self.until(lambda: (self.state / f"running/{name}/0/result").exists(), "the model's process never ended")
        [entry] = self.log()
        self.assertEqual((entry["model"], entry["exit"], entry["via"]), ("gemini-4-neon-later", 0, "agy"))
        self.assertIn("[risk] from gemini-4-neon-later", entry["answer"])
        self.assertIn("[risk] from gemini-4-neon-later", self.wait(f"{name}.md").stdout)
        self.assertEqual(len(self.log()), 1)

    def test_the_exit_code_looks_at_the_whole_call(self):
        _, name = self.start("gemini-4-neon-broken", "gemini-4-neon-later")
        pid = int((self.state / f"running/{name}/1/pid").read_text())
        os.killpg(pid, signal.SIGKILL)                     # the last one fails as well: the first one's code wins
        run = self.wait(name)
        self.assertEqual(run.returncode, 5, run.stdout)
        self.assertIn("no answer from gemini-4-neon-later", run.stdout)
        self.assertNotIn("quota exhausted", run.stdout)
        self.assertEqual([(entry["model"], entry["exit"]) for entry in self.log()],
                         [("gemini-4-neon-broken", 5), ("gemini-4-neon-later", 1)])

    def test_a_model_that_died_after_its_line_of_the_log_gets_no_second_one(self):
        _, name = self.start("gemini-4-neon-later")
        call = self.state / f"running/{name}/0"
        (call / "logged").mkdir()
        os.killpg(int((call / "pid").read_text()), signal.SIGKILL)
        run = self.wait(name)
        self.assertEqual(run.returncode, 1)
        self.assertIn("no answer from gemini-4-neon-later", run.stdout)
        self.assertFalse((self.state / "log.jsonl").exists())

    def test_a_failure_read_later_does_not_undo_an_answer(self):
        _, name = self.start("MiniMax-M4-medium", "gemini-4-neon-later")
        os.killpg(int((self.state / f"running/{name}/1/pid").read_text()), signal.SIGKILL)
        self.assertEqual(self.wait(name).returncode, 0)

    def test_stopping_the_second_command_leaves_the_model_at_work(self):
        _, name = self.start("gemini-4-neon-later")
        proc = subprocess.Popen(["bash", str(ASK), "--wait", name], env=self.environment(), stdout=subprocess.PIPE, text=True)
        time.sleep(0.5)
        proc.terminate()
        proc.communicate(timeout=10)
        self.go()
        self.assertIn("[risk] from gemini-4-neon-later", self.wait(name, "20").stdout)

    def test_the_time_limit_stops_a_model(self):
        run = self.ask("gemini-4-neon-slow", SECOND_OPINION_CAP_SECONDS="1")
        self.assertEqual(run.returncode, 124, run.stdout + run.stderr)
        self.assertIn("gemini-4-neon-slow was stopped: no answer in 1 s", run.stdout)
        self.assertEqual(self.log()[0]["exit"], 124)
        self.assertEnds(int((self.fake / "agy-pid").read_text()))

    def test_it_works_without_setsid(self):
        tools = self.home / "tools"
        tools.mkdir()
        for folder in ("/bin", "/usr/bin"):
            for path in Path(folder).iterdir():
                if path.name not in ("setsid", "timeout") and not (tools / path.name).is_symlink():
                    (tools / path.name).symlink_to(path)
        self.env["PATH"] = f"{self.bin}:{tools}"
        self.assertIsNone(shutil.which("setsid", path=self.env["PATH"]))
        _, name = self.start("gemini-4-neon-later")
        pid = int((self.state / f"running/{name}/0/pid").read_text())
        self.assertEqual(os.getpgid(pid), pid)
        self.go()
        self.assertIn("[risk] from gemini-4-neon-later", self.wait(name, "20").stdout)
        # Cancelling works there too.
        (self.fake / "agy-pid").unlink()
        proc = subprocess.Popen(["bash", str(ASK), str(self.brief), "gemini-4-neon-slow"], env=self.environment(),
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.until(lambda: (self.fake / "agy-pid").exists() and (self.fake / "agy-pid").read_text().strip(), "agy never started")
        proc.terminate()
        self.assertEqual(proc.wait(timeout=10), 143)
        self.assertEnds(int((self.fake / "agy-pid").read_text()))

    def test_two_calls_of_the_same_second_keep_apart(self):
        self.program(self.bin / "date", '#!/bin/bash\n[[ "$*" == +%Y%m%d-%H%M%S ]] && echo 20270102-030405 && exit\n'
                                        'exec /usr/bin/date "$@"\n')
        first, second = [subprocess.Popen(["bash", str(ASK), str(self.brief), "gemini-4-neon-later"], stdout=subprocess.PIPE,
                                          env=self.environment(SECOND_OPINION_WAIT_SECONDS="1"), text=True) for _ in range(2)]
        outputs = [proc.communicate(timeout=20)[0] for proc in (first, second)]
        names = ["20270102-030405-abcdef12", "20270102-030405-abcdef12-2"]
        self.assertEqual(self.calls(), names)
        self.assertEqual(sorted(output.splitlines()[-1].rpartition("/")[2] for output in outputs), sorted(f"{name}.md" for name in names))
        self.go()
        for name in names:
            self.assertEqual(self.wait(name, "20").returncode, 0)
        # Nor does a call take the name of one that was read and deleted, as its brief and its points are still there, or
        # of one that has just begun and has no brief yet.
        (self.state / "running/20270102-030405-abcdef12-3").mkdir()
        self.assertTrue(self.ask().stdout.rstrip().endswith("/points/20270102-030405-abcdef12-4.md"))

    def test_a_name_that_is_not_one_of_a_call_is_refused(self):
        (self.state / "running").mkdir(parents=True)
        (self.home / "other/0").mkdir(parents=True)
        (self.state / "running/20270102-030405-link").symlink_to(self.home / "other")
        for name in ("20270102-030405-nobody", "20270102-030405-link"):
            run = self.wait(name)
            self.assertEqual((run.returncode, run.stdout), (2, ""))
            self.assertIn(f"no call named {name} waits to be read", run.stderr)
        for name in ("", "..", "../running", "a/b", "/etc", "20270102-030405-a/..", "20270102-030405-a\n"):
            run = self.wait(name)
            self.assertEqual((run.returncode, run.stdout), (2, ""))
            self.assertIn("is not the name of a call", run.stderr)
        for args in ((), ("20270102-030405-a", str(self.brief))):
            run = self.run_ask("--wait", *args)
            self.assertEqual((run.returncode, run.stderr), (2, "usage: ask.sh --wait NAME\n"))
        self.assertFalse((self.fake / "agy-args").exists())

    def test_calls_of_more_than_a_day_ago_are_deleted_and_nothing_else_is(self):
        running = self.state / "running"
        keep = self.home / "keep"
        (keep / "0").mkdir(parents=True)
        for name in ("20261230-010101-abcdef12", "20261230-010101-", "20261230-010102-abcdef12-2", "mine", "20261230", "recent"):
            (running / name / "0").mkdir(parents=True)
        (running / "20261230-010103-link").symlink_to(keep)
        (running / "20261230-010101-abcdef12/0/inner").symlink_to(keep)
        recent = running / "20270101-230000-abcdef12"
        (running / "recent").rename(recent)
        old = time.time() - 25 * 3600
        for path in running.iterdir():
            if path != recent:
                os.utime(path, (old, old), follow_symlinks=False)
        os.utime(keep, (old, old))
        self.assertEqual(self.ask().returncode, 0)
        self.assertEqual(self.calls(), ["20261230", "20261230-010103-link", recent.name, "mine"])
        self.assertTrue((keep / "0").is_dir())

    def test_nothing_of_a_call_is_open_to_others_and_the_key_is_not_there(self):
        self.respond(200, ANSWER)
        _, name = self.start("gemini-4-neon-later", "MiniMax-M4-medium")
        call = self.state / "running" / name
        found = [call.parent, call, *call.rglob("*")]
        self.assertGreater(len(found), 10)
        for path in found:
            self.assertEqual(oct(path.stat().st_mode & 0o777), oct(0o700 if path.is_dir() else 0o600), path)
            if path.is_file():
                self.assertNotIn(KEY.encode(), path.read_bytes())
        for path in (self.state / "log.jsonl", self.state / f"briefs/{name}.md"):
            self.assertEqual(oct(path.stat().st_mode & 0o777), oct(0o600))

    def test_where_nothing_can_be_kept_the_command_waits_to_the_end(self):
        (self.home / "file").write_text("")
        proc = subprocess.Popen(["bash", str(ASK), str(self.brief), "gemini-4-neon-later"], stdout=subprocess.PIPE, text=True,
                                env=self.environment(XDG_STATE_HOME=str(self.home / "file"), TMPDIR=str(self.fake),
                                                     SECOND_OPINION_WAIT_SECONDS="0"))
        time.sleep(1)
        self.assertIsNone(proc.poll())
        self.go()
        output = proc.communicate(timeout=20)[0]
        self.assertEqual(proc.returncode, 0)
        self.assertIn("[risk] from gemini-4-neon-later", output)
        self.assertNotIn("/points/", output)
        self.assertEqual([path for path in self.fake.iterdir() if path.is_dir()], [])


class Mcode(AskCase):
    """MiniMax's own models through the mcode CLI, at the hours when it costs half."""

    def setUp(self):
        super().setUp()
        self.program(self.bin / "bwrap", FAKE_BWRAP)
        self.program(self.bin / "date", FAKE_DATE)
        (self.home / ".minimax-code/bin").mkdir(parents=True)
        self.program(self.home / ".minimax-code/bin/mcode", "#!/bin/sh\n")
        (self.home / ".minimax-review_1").mkdir()
        self.env["SECOND_OPINION_MCODE_PROFILE"] = "review_1"
        self.hour("23")
        self.mcode({"status": "succeeded", "output": "[risk] from mcode"})

    def hour(self, hour):
        (self.fake / "hour").write_text(f"{hour}\n")

    def mcode(self, output, exit=0):
        (self.fake / "mcode").write_text(output if isinstance(output, str) else json.dumps(output))
        (self.fake / "mcode-exit").write_text(str(exit))

    def asked(self, model="MiniMax-M4-medium", **extra):
        """Who answered, as the log tells it, and why it was not mcode."""
        run = self.ask(model, **extra)
        entry = self.log()[-1]
        self.assertEqual(run.returncode, entry["exit"], run.stdout + run.stderr)
        self.assertEqual("[risk] from mcode" in run.stdout, entry["via"] == "mcode" and entry["exit"] == 0)
        return entry["via"], entry.get("fallback")

    def test_the_question_goes_through_mcode_in_its_sandbox(self):
        self.assertEqual(self.asked(), ("mcode", None))
        self.assertFalse((self.fake / "curl-args").exists())
        self.assertIn("--- BRIEF ---\nDecide between A and B.", (self.fake / "bwrap-stdin").read_text())
        args = (self.fake / "bwrap-args").read_text().splitlines()
        self.assertIn("--clearenv", args)
        self.assertNotIn(KEY, args)
        home = str(self.home)
        writable = [args[i + 1] for i, arg in enumerate(args) if arg == "--bind"]
        self.assertEqual(writable, [f"{home}/.minimax-review_1"])
        # Its empty folder is in the memory of the sandbox, made once /tmp is there.
        line = " ".join(args)
        self.assertLess(line.index("--tmpfs /tmp "), line.index("--dir /tmp/empty "))
        self.assertIn("--chdir /tmp/empty ", line)
        system = self.inside('see_system ""; printf "%s\\n" "${system[@]}"')
        self.assertIn("/usr", system)
        self.assertIn(" ".join(system), line)
        self.assertEqual(" ".join(args[args.index("timeout"):]),
                         f"timeout -k 5 1300 {home}/.minimax-code/bin/mcode exec --profile review_1 --model minimax/MiniMax-M4 "
                         "--effort medium --mode lightweight --cwd /tmp/empty --timeout 20m --output-format json --input -")

    def test_the_sandbox_has_the_folders_of_the_system_as_the_machine_has_them(self):
        root = (self.home / "root").resolve()
        for folder in ("usr/bin", "usr/lib64", "etc", "lib", "run/net", "run/other"):
            (root / folder).mkdir(parents=True)
        (root / "bin").symlink_to("usr/bin")
        (root / "sbin").symlink_to("/usr/sbin")         # a link stays the same link, wherever it goes
        (root / "run/net/resolv.conf").write_text("nameserver 192.0.2.1\n")
        (root / "etc/hop").symlink_to("../run/net/resolv.conf")
        (root / "etc/resolv.conf").symlink_to("hop")
        base = ["--ro-bind", f"{root}/usr", "/usr", "--ro-bind", f"{root}/etc", "/etc", "--symlink", "usr/bin", "/bin",
                "--symlink", "/usr/sbin", "/sbin", "--ro-bind", f"{root}/lib", "/lib"]
        dns = ["--ro-bind-try", f"{root}/run/net/resolv.conf", "/run/net/resolv.conf"]
        see = 'see_system "$1"; printf "%s\\n" "${system[@]}"'
        self.assertEqual(self.inside(see, str(root)), base + dns)                 # there is no lib64 at all
        (root / "lib64").symlink_to("usr/lib64")
        base += ["--symlink", "usr/lib64", "/lib64"]
        self.assertEqual(self.inside(see, str(root)), base + dns)
        # A file of /etc comes with /etc, and there may be none.
        (root / "etc/resolv.conf").unlink()
        self.assertEqual(self.inside(see, str(root)), base)
        (root / "etc/resolv.conf").write_text("nameserver 192.0.2.1\n")
        self.assertEqual(self.inside(see, str(root)), base)

    def test_only_at_half_price(self):
        for hour, via in (("22", "api"), ("23", "mcode"), ("00", "mcode"), ("08", "mcode"), ("09", "api"), ("15", "api")):
            self.hour(hour)
            self.assertEqual((hour, *self.asked()), (hour, via, None))

    def test_only_with_a_profile_and_only_the_models_of_minimax(self):
        self.assertEqual(self.asked("DeepSeek-Flash-high"), ("api", None))
        self.assertEqual(self.asked(SECOND_OPINION_MCODE_PROFILE=""), ("api", None))
        self.assertFalse((self.fake / "bwrap-args").exists())

    def test_what_is_missing_sends_the_question_to_the_api_and_the_log_says_it(self):
        for profile in ("../x", "a b", "ñ;"):
            self.assertEqual(self.asked(SECOND_OPINION_MCODE_PROFILE=profile),
                             ("api", "SECOND_OPINION_MCODE_PROFILE is not the name of a profile"))
        self.assertEqual(self.asked(SECOND_OPINION_MCODE_PROFILE="other"), ("api", f"{self.home}/.minimax-other not found"))
        (self.home / ".minimax-code/bin/mcode").unlink()
        self.assertEqual(self.asked(), ("api", f"{self.home}/.minimax-code/bin/mcode not found"))
        self.assertFalse((self.fake / "bwrap-args").exists())

    def test_an_early_failure_goes_on_through_the_api(self):
        for output, exit, reason in (
                ("no credits\nleft", 1, "mcode exit 1: no credits left"),
                ({"status": "failed", "output": "x"}, 0, 'mcode status failed: {"status": "failed", "output": "x"}'),
                ("not json", 0, "mcode status unknown: not json"),
                ({"status": "succeeded", "output": " \n"}, 0, "mcode sent no text"),
                ({"status": "succeeded", "output": None}, 0, "mcode sent no text"),
                ({"status": "succeeded", "output": "I will read <tool_call>{}"}, 0, "mcode did not answer in the asked format"),
                ({"status": "succeeded", "output": 'run_code\n{"code": "ls"}'}, 0, "mcode did not answer in the asked format")):
            self.mcode(output, exit)
            self.assertEqual(self.asked(), ("api", reason))
            self.assertEqual(self.log()[-1]["answer"], "[missing] the rollback plan\n")

    def test_an_answer_in_the_asked_format_counts_whatever_it_talks_about(self):
        for answer in ("[missing] what a <tool_call> in the text means", "[risk] a", "- [alternative] b", "[disagree] c",
                       "Nothing to add.", "nothing to add"):
            self.mcode({"status": "succeeded", "output": answer})
            self.assertEqual(self.ask("MiniMax-M4-medium").returncode, 0)
            entry = self.log()[-1]
            self.assertEqual((entry["via"], entry["answer"]), ("mcode", f"{answer}\n"))
        self.assertFalse((self.fake / "curl-args").exists())

    def test_a_failure_of_mcode_goes_on_through_the_api_for_ten_minutes(self):
        code = """
            half_price () { true; }
            ask_mcode () { echo reason > "$dir/why"; SECONDS=$(( SECONDS + took )); return 1; }
            ask_api () { echo "api, $(( (cap - SECONDS) / 100 )) hundred s left"; }
            dir="$HOME"; model=MiniMax-M4-medium; took="$1"
            ask_minimax || echo "exit $?"
        """
        self.assertEqual(self.inside(code, "590"), ["api, 9 hundred s left"])
        failed, code_line = self.inside(code, "600")
        self.assertRegex(failed, r"^ask\.sh: mcode failed after 60\d s: reason$")
        self.assertEqual(code_line, "exit 1")

    def test_a_late_failure_shows_what_arrived(self):
        for output, exit, why, arrived in (
                ({"status": "succeeded", "output": "run_code\n{}"}, 0, "mcode did not answer in the asked format", "run_code\n{}\n"),
                ({"status": "failed", "output": "[risk] half"}, 0, "mcode status failed: .*", "[risk] half\n"),
                ({"status": "failed", "output": "[risk] half"}, 3, "mcode exit 3: .*", "[risk] half\n"),
                ("plain\ntext", 124, "mcode exit 124: plain text", "plain\ntext")):
            self.mcode(output, exit)
            self.assertEqual(self.asked(SECOND_OPINION_MCODE_RETRY_SECONDS="0"), ("mcode", None))
            first, _, rest = self.log()[-1]["answer"].partition("\nWhat arrived:\n")
            self.assertRegex(first, rf"^ask\.sh: mcode failed after \d+ s: {why}$")
            self.assertEqual(rest, arrived)

    def test_a_late_failure_is_a_failure(self):
        self.mcode("", 124)
        self.assertEqual(self.asked(SECOND_OPINION_MCODE_RETRY_SECONDS="0"), ("mcode", None))
        self.assertEqual(self.log()[-1]["exit"], 1)
        self.assertRegex(self.log()[-1]["answer"], r"^ask\.sh: mcode failed after \d+ s: mcode exit 124:\s*$")
        self.assertFalse((self.fake / "curl-args").exists())


if __name__ == "__main__":
    unittest.main()
