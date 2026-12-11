#!/usr/bin/env bash
# Ask Gemini, through the owner's own subscription (agy CLI), for a short
# second opinion on a brief. No OpenRouter, no extra money.
#
# Usage: ask.sh BRIEF_FILE [MODEL]
#   MODEL defaults to gemini-4-neon-high; gemini-4-neon-xhigh is deeper and slower.
#   The effort is the model name's last word (high, xhigh): agy refuses --effort
#   for Gemini models.
#
# Gemini runs from a fresh empty folder in plan mode, so it sees only the
# brief and cannot read or change any project file. (--disable-slash-commands
# would switch plan mode off; the prompt never starts with a slash anyway.)
#
# Every call appends one JSON line to
# ${XDG_STATE_HOME:-~/.local/state}/second-opinion/log.jsonl: date, folder,
# session id, model, effort, seconds, brief size, the path of a copy of the
# brief (under briefs/ next to the log), exit code and the answer.
set -euo pipefail

brief="${1:?usage: ask.sh BRIEF_FILE [MODEL]}"
model="${2:-gemini-4-neon-high}"
max_bytes=100000   # one command-line argument holds at most 128 KiB on Linux
log_dir="${XDG_STATE_HOME:-$HOME/.local/state}/second-opinion"

[[ -r "$brief" ]] || { echo "ask.sh: cannot read $brief" >&2; exit 2; }
size=$(wc -c < "$brief")
(( size > 0 )) || { echo "ask.sh: $brief is empty" >&2; exit 2; }
(( size <= max_bytes )) || { echo "ask.sh: brief is $size bytes; keep it under $max_bytes" >&2; exit 2; }
command -v agy > /dev/null || { echo "ask.sh: agy (Antigravity CLI) not found" >&2; exit 3; }

prompt="You are a second opinion for another AI assistant that is helping its owner decide something. The brief below is all you get: you cannot see files, run anything or ask questions.

Reply with at most 10 lines, one point per line, each under 40 words, most important first. Start each line with one tag:
[missing] a decision, question or requirement the brief does not address
[risk] something likely to go wrong with the current direction
[alternative] an option clearly better than the one the brief leans toward
[disagree] a claim or choice in the brief that you think is wrong, and why

Do not repeat or praise what the brief already covers. No preamble, no summary, no headings. If you have nothing substantive to add, reply only: Nothing to add.
Write in the language of the brief.

--- BRIEF ---
$(cat "$brief")"

workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
start=$(date +%s)
status=0
(cd "$workdir" && agy --print "$prompt" --model "$model" --mode plan \
    --print-timeout 600s) 2>&1 | tee "$workdir/answer" || status=${PIPESTATUS[0]}
seconds=$(( $(date +%s) - start ))
echo
echo "-- second-opinion: model $model, $seconds s, exit $status"

# The log never stops the opinion from reaching the caller.
# A copy of the brief is kept next to the log, so a call can be replayed or
# judged later; the session id ties the call to its transcript.
if command -v jq > /dev/null && mkdir -p "$log_dir/briefs" 2> /dev/null; then
  session="${CLAUDE_CODE_SESSION_ID:-}"
  copy="$log_dir/briefs/$(date +%Y%m%d-%H%M%S)-${session:0:8}.md"
  cp "$brief" "$copy" 2> /dev/null || copy=""
  jq -cn --arg date "$(date -Iseconds)" --arg folder "$PWD" --arg session "$session" --arg model "$model" \
      --arg effort "${model##*-}" --argjson seconds "$seconds" --argjson brief_bytes "$size" \
      --arg brief "$copy" --argjson exit "$status" --rawfile answer "$workdir/answer" \
      '{date: $date, folder: $folder, session: $session, model: $model, effort: $effort, seconds: $seconds,
        brief_bytes: $brief_bytes, brief: $brief, exit: $exit, answer: $answer}' \
      >> "$log_dir/log.jsonl" 2> /dev/null || true
fi
exit "$status"
