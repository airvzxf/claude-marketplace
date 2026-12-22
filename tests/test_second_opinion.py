"""Tests for the second-opinion plugin's ask.sh (stdlib only; needs bash and jq).

Each test runs ask.sh in a throwaway HOME with a fake agy and a fake curl on
PATH, so no real model is asked and no real key is read.
Run from the repository root:  python3 -m unittest discover -s tests -v
"""
import json
import os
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

# agy: prints its model and whether its folder is empty; fails for a model named *-broken.
FAKE_AGY = """#!/bin/bash
model=""
while (( $# )); do [[ "$1" == --model ]] && model="$2"; shift; done
[[ "$model" == *-broken ]] && { echo "agy: quota exhausted"; exit 5; }
[[ "$model" == *-slow ]] && { echo $$ > "$FAKE_DIR/agy-pid"; sleep 30; }
echo "[risk] from $model, folder holds $(ls -A | wc -l) files"
"""

# curl: keeps its arguments, its standard input and the request body, and answers
# with $FAKE_DIR/response and the HTTP code in $FAKE_DIR/code.
FAKE_CURL = """#!/bin/bash
printf '%s\\n' "$@" > "$FAKE_DIR/curl-args"
cat > "$FAKE_DIR/curl-stdin"
out=""
while (( $# )); do
  case "$1" in
    -o) out="$2"; shift ;;
    --data-binary) cp "${2#@}" "$FAKE_DIR/body" ;;
  esac
  shift
done
cp "$FAKE_DIR/response" "$out"
cat "$FAKE_DIR/code"
"""

ANSWER = {"content": [{"type": "thinking", "thinking": "hidden"},
                      {"type": "text", "text": "[missing] the rollback plan"}],
          "stop_reason": "end_turn"}


class AskCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.fake = self.home / "fake"
        self.fake.mkdir()
        bin_dir = self.home / "bin"
        bin_dir.mkdir()
        for name, text in (("agy", FAKE_AGY), ("curl", FAKE_CURL)):
            path = bin_dir / name
            path.write_text(text)
            path.chmod(path.stat().st_mode | stat.S_IXUSR)
        self.env = {"HOME": str(self.home), "PATH": f"{bin_dir}:/usr/bin:/bin", "LC_ALL": "C",
                    "FAKE_DIR": str(self.fake), "CLAUDE_CODE_SESSION_ID": "abcdef12-0000"}
        self.brief = self.home / "brief.md"
        self.brief.write_text("Decide between A and B.\n")
        self.respond(200, ANSWER)

    def respond(self, code, body):
        (self.fake / "code").write_text(str(code))
        (self.fake / "response").write_text(json.dumps(body))

    def ask(self, *models, key=KEY, **extra):
        env = dict(self.env, **extra)
        if key:
            env["MINIMAX_API_KEY"] = key
        return subprocess.run(["bash", str(ASK), str(self.brief), *models], env=env,
                              capture_output=True, text=True, timeout=30)

    def log(self):
        path = self.home / ".local/state/second-opinion/log.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()]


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

    def test_a_failing_model_keeps_its_exit_code(self):
        run = self.ask("gemini-4-neon-broken")
        self.assertEqual(run.returncode, 5)
        self.assertIn("agy: quota exhausted", run.stdout)
        self.assertEqual(self.log()[0]["exit"], 5)

    def test_minimax_gets_the_effort_from_the_last_word(self):
        run = self.ask("MiniMax-M4-medium")
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertIn("[missing] the rollback plan", run.stdout)
        self.assertNotIn("hidden", run.stdout)
        body = json.loads((self.fake / "body").read_text())
        self.assertEqual(body["model"], "MiniMax-M4")
        self.assertEqual(body["output_config"], {"effort": "medium"})
        self.assertEqual(body["thinking"], {"type": "adaptive"})
        self.assertIn("--- BRIEF ---\nDecide between A and B.", body["messages"][0]["content"])
        self.assertEqual(self.log()[0]["effort"], "medium")

    def test_minimax_without_an_effort_asks_at_high(self):
        self.ask("MiniMax-M4")
        body = json.loads((self.fake / "body").read_text())
        self.assertEqual((body["model"], body["output_config"]["effort"]), ("MiniMax-M4", "high"))

    def test_deepseek_goes_to_the_minimax_api_with_its_effort(self):
        run = self.ask("DeepSeek-Flash-medium")
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertIn("[missing] the rollback plan", run.stdout)
        self.assertNotIn("[risk] from", run.stdout)
        body = json.loads((self.fake / "body").read_text())
        self.assertEqual((body["model"], body["output_config"]), ("DeepSeek-Flash", {"effort": "medium"}))
        args = (self.fake / "curl-args").read_text().splitlines()
        self.assertEqual(args[-1], "https://api.minimax.io/anthropic/v1/messages")
        self.assertEqual(self.log()[0]["effort"], "medium")

    def test_deepseek_without_an_effort_asks_at_high(self):
        self.ask("DeepSeek-Flash")
        body = json.loads((self.fake / "body").read_text())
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

    def test_an_answer_without_text_is_an_error(self):
        self.respond(200, {"content": [{"type": "thinking", "thinking": "..."}], "stop_reason": "max_tokens"})
        run = self.ask("MiniMax-M4-medium")
        self.assertEqual(run.returncode, 1)
        self.assertIn("MiniMax sent no text (stop reason: max_tokens)", run.stdout)

    def test_an_error_inside_a_200_answer_is_shown(self):
        self.respond(200, {"base_resp": {"status_code": 1008, "status_msg": "insufficient balance"}})
        run = self.ask("MiniMax-M4-medium")
        self.assertEqual(run.returncode, 1)
        self.assertIn("MiniMax sent no text (stop reason: none): insufficient balance", run.stdout)

    def test_a_trailing_slash_in_the_base_url_is_dropped(self):
        self.ask("MiniMax-M4-medium", MINIMAX_BASE_URL="https://api.example.test/anthropic/")
        args = (self.fake / "curl-args").read_text().splitlines()
        self.assertEqual(args[-1], "https://api.example.test/anthropic/v1/messages")

    def test_a_bad_brief_is_refused_before_any_model(self):
        self.brief.write_text("")
        run = self.ask("MiniMax-M4-medium")
        self.assertEqual(run.returncode, 2)
        self.assertFalse((self.fake / "curl-args").exists())


class SeveralModels(AskCase):
    def test_each_answer_comes_under_its_model_and_shares_the_brief_copy(self):
        run = self.ask("MiniMax-M4-medium", "gemini-4-neon-high")
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        first, second = run.stdout.index("== MiniMax-M4-medium =="), run.stdout.index("== gemini-4-neon-high ==")
        self.assertLess(first, second)
        self.assertIn("[missing] the rollback plan", run.stdout[first:second])
        self.assertIn("[risk] from gemini-4-neon-high", run.stdout[second:])
        log = self.log()
        self.assertEqual([entry["model"] for entry in log], ["MiniMax-M4-medium", "gemini-4-neon-high"])
        self.assertEqual(log[0]["brief"], log[1]["brief"])

    def test_one_answer_is_enough_for_success(self):
        run = self.ask("gemini-4-neon-broken", "MiniMax-M4-medium")
        self.assertEqual(run.returncode, 0)
        self.assertIn("model gemini-4-neon-broken, ", run.stdout)
        self.assertIn("exit 5", run.stdout)

    def test_a_cancelled_call_stops_every_model_it_started(self):
        env = dict(self.env, MINIMAX_API_KEY=KEY)
        proc = subprocess.Popen(["bash", str(ASK), str(self.brief), "gemini-4-neon-slow", "MiniMax-M4-medium"],
                                env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        pid_file = self.fake / "agy-pid"
        for _ in range(100):
            if pid_file.exists() and pid_file.read_text().strip():
                break
            time.sleep(0.05)
        proc.send_signal(signal.SIGTERM)
        self.assertEqual(proc.wait(timeout=10), 143)
        agy = int(pid_file.read_text())
        for _ in range(40):
            try:
                os.kill(agy, 0)
            except ProcessLookupError:
                break
            time.sleep(0.05)
        else:
            os.kill(agy, signal.SIGKILL)
            self.fail("the fake agy outlived the cancelled ask.sh")

    def test_when_all_fail_the_first_exit_code_wins(self):
        run = self.ask("gemini-4-neon-broken", "MiniMax-M4-medium", key=None)
        self.assertEqual(run.returncode, 5)


if __name__ == "__main__":
    unittest.main()
