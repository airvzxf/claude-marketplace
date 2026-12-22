#!/usr/bin/env bash
# Ask one or more models from another vendor, on the owner's own subscriptions,
# for a short second opinion on a brief. No OpenRouter, no extra money.
#
# Usage: ask.sh BRIEF_FILE [MODEL...]
#   MODEL defaults to gemini-4-neon-high. Several models are asked in parallel
#   with the same brief, and each answer is printed under its model's name.
#   - A Gemini model goes through the agy CLI; the effort is the model name's
#     last word (gemini-4-neon-high, gemini-4-neon-xhigh): agy refuses --effort
#     for Gemini models. It runs from a fresh empty folder in plan mode, so it
#     sees only the brief and cannot read or change any project file.
#     (--disable-slash-commands would switch plan mode off; the prompt never
#     starts with a slash anyway.)
#   - A name starting with MiniMax- or DeepSeek- (the DeepSeek models MiniMax
#     serves, such as DeepSeek-Flash) goes to the Anthropic-compatible MiniMax
#     API, with the key from MINIMAX_API_KEY or from the mmx CLI's
#     ~/.mmx/config.json. Its last word, when it is an effort (low, medium,
#     high, xhigh, max), is sent as the effort: MiniMax-M4-medium asks
#     MiniMax-M4 at medium; MiniMax-M4 alone asks at high. The rest of the name
#     is the API's model id (DeepSeek-Flash-medium asks DeepSeek-Flash). The key
#     reaches curl on its standard input, never on a command line.
#     MINIMAX_BASE_URL changes the host (an account of the mainland China
#     region needs it).
#
# The exit code is the model's own with one model; with several, 0 when any of
# them answered, otherwise the first one's.
#
# Every model's answer appends one JSON line to
# ${XDG_STATE_HOME:-~/.local/state}/second-opinion/log.jsonl: date, folder,
# session id, model, effort, seconds, brief size, the path of a copy of the
# brief (under briefs/ next to the log; the models of one call share it), exit
# code and the answer.
#
# The last line names the file where the caller writes what it did with each
# point: points/ next to the log, under the same name as the copy of the brief.
set -euo pipefail

brief="${1:?usage: ask.sh BRIEF_FILE [MODEL...]}"
shift
models=("$@")
(( ${#models[@]} )) || models=(gemini-4-neon-high)
max_bytes=100000   # one command-line argument holds at most 128 KiB on Linux
log_dir="${XDG_STATE_HOME:-$HOME/.local/state}/second-opinion"
minimax_base="${MINIMAX_BASE_URL:-https://api.minimax.io/anthropic}"
minimax_url="${minimax_base%/}/v1/messages"

[[ -r "$brief" ]] || { echo "ask.sh: cannot read $brief" >&2; exit 2; }
size=$(wc -c < "$brief")
(( size > 0 )) || { echo "ask.sh: $brief is empty" >&2; exit 2; }
(( size <= max_bytes )) || { echo "ask.sh: brief is $size bytes; keep it under $max_bytes" >&2; exit 2; }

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

# Whether a model name goes to the MiniMax API: MiniMax's own models and the DeepSeek models it serves.
on_minimax () {
  [[ "$1" == MiniMax-* || "$1" == DeepSeek-* ]]
}

# The effort a model name asks for: its last word when that is an effort; the MiniMax API defaults to high.
effort_of () {
  local last="${1##*-}"
  case "$last" in
    low|medium|high|xhigh|max) echo "$last" ;;
    *) if on_minimax "$1"; then echo high; fi ;;
  esac
}

# These run in a `||` list, where errexit is off: every step checks its own failure.
ask_agy () {   # MODEL DIR
  command -v agy > /dev/null || { echo "ask.sh: agy (Antigravity CLI) not found"; return 3; }
  mkdir "$2/empty" || return
  (cd "$2/empty" && agy --print "$prompt" --model "$1" --mode plan --print-timeout 600s)
}

ask_minimax () {   # MODEL DIR
  local name="$1" dir="$2" effort key code message status=0
  if ! command -v curl > /dev/null || ! command -v jq > /dev/null; then
    echo "ask.sh: models on the MiniMax API need curl and jq"; return 3
  fi
  effort=$(effort_of "$name")
  if [[ "$name" == *-"$effort" ]]; then name="${name%-*}"; fi
  key="${MINIMAX_API_KEY:-}"
  [[ -n "$key" ]] || key=$(jq -r '.api_key // empty' "$HOME/.mmx/config.json" 2> /dev/null) || key=""
  [[ -n "$key" ]] || { echo "ask.sh: no MiniMax key: set MINIMAX_API_KEY or log in with the mmx CLI"; return 3; }
  printf '%s' "$prompt" | jq -Rs --arg model "$name" --arg effort "$effort" \
    '{model: $model, max_tokens: 64000, thinking: {type: "adaptive"}, output_config: {effort: $effort},
      messages: [{role: "user", content: .}]}' > "$dir/body" || return
  code=$(printf 'header = "Authorization: Bearer %s"\n' "$key" \
    | curl -sS --max-time 600 -K - -H 'content-type: application/json' -H 'anthropic-version: 2023-06-01' \
        --data-binary @"$dir/body" -o "$dir/response" -w '%{http_code}' "$minimax_url") || status=$?
  if (( status )); then echo "ask.sh: the MiniMax request failed (curl exit $status)"; return "$status"; fi
  if [[ "$code" != 200 ]]; then
    message=$(jq -r '.error.message // .base_resp.status_msg // empty' "$dir/response" 2> /dev/null) || message=""
    [[ -n "$message" ]] || message=$(head -c 300 "$dir/response" 2> /dev/null) || message=""
    echo "ask.sh: MiniMax answered HTTP $code: $message"
    return 1
  fi
  jq -r '[.content[]? | select(.type == "text") | .text] | join("\n")' "$dir/response" > "$dir/text" 2> /dev/null \
    || : > "$dir/text"
  if ! grep -q '[^[:space:]]' "$dir/text"; then
    message=$(jq -r '.error.message // .base_resp.status_msg // empty' "$dir/response" 2> /dev/null) || message=""
    echo "ask.sh: MiniMax sent no text (stop reason: $(jq -r '.stop_reason // "none"' "$dir/response" 2> /dev/null))${message:+: $message}"
    return 1
  fi
  cat "$dir/text"
}

# A cancelled call (Ctrl-C, the caller's timeout) stops every model it started, not only the subshells.
# shellcheck disable=SC2329  # called from the INT and TERM traps
kill_tree () {
  local child
  for child in $(pgrep -P "$1" 2> /dev/null); do kill_tree "$child"; done
  kill -TERM "$1" 2> /dev/null || true
}
# shellcheck disable=SC2329  # called from the INT and TERM traps
stop_models () {
  local job
  for job in $(jobs -p); do kill_tree "$job"; done
}

workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
trap 'stop_models; exit 130' INT
trap 'stop_models; exit 143' TERM
for i in "${!models[@]}"; do
  dir="$workdir/$i"
  mkdir "$dir"
  (
    start=$(date +%s)
    status=0
    if on_minimax "${models[$i]}"; then
      ask_minimax "${models[$i]}" "$dir" > "$dir/answer" 2>&1 || status=$?
    else
      ask_agy "${models[$i]}" "$dir" > "$dir/answer" 2>&1 || status=$?
    fi
    echo "$status $(( $(date +%s) - start ))" > "$dir/result"
  ) &
done
wait

# The log never stops the opinion from reaching the caller.
# A copy of the brief is kept next to the log, so a call can be replayed or
# judged later; the session id ties the call to its transcript.
session="${CLAUDE_CODE_SESSION_ID:-}"
copy=""
logging=0
name="$(date +%Y%m%d-%H%M%S)-${session:0:8}.md"
if command -v jq > /dev/null && mkdir -p "$log_dir/briefs" 2> /dev/null; then
  logging=1
  copy="$log_dir/briefs/$name"
  cp "$brief" "$copy" 2> /dev/null || copy=""
fi

several=$(( ${#models[@]} > 1 ))
exit_code=""
for i in "${!models[@]}"; do
  model="${models[$i]}"
  dir="$workdir/$i"
  # A model whose subshell died without a result counts as failed; the others still come through.
  read -r status seconds < "$dir/result" 2> /dev/null || { status=1; seconds=0; }
  [[ -s "$dir/answer" ]] || echo "ask.sh: no answer from $model" > "$dir/answer"
  if (( several )); then echo "== $model =="; fi
  cat "$dir/answer"
  echo
  echo "-- second-opinion: model $model, $seconds s, exit $status"
  if (( several )); then echo; fi
  if (( status == 0 )); then exit_code=0; elif [[ -z "$exit_code" ]]; then exit_code="f$status"; fi
  if (( logging )); then
    jq -cn --arg date "$(date -Iseconds)" --arg folder "$PWD" --arg session "$session" --arg model "$model" \
        --arg effort "$(effort_of "$model")" --argjson seconds "$seconds" --argjson brief_bytes "$size" \
        --arg brief "$copy" --argjson exit "$status" --rawfile answer "$dir/answer" \
        '{date: $date, folder: $folder, session: $session, model: $model, effort: $effort, seconds: $seconds,
          brief_bytes: $brief_bytes, brief: $brief, exit: $exit, answer: $answer}' \
        >> "$log_dir/log.jsonl" 2> /dev/null || true
  fi
done
if mkdir -p "$log_dir/points" 2> /dev/null; then
  echo "-- second-opinion: write what you did with each point to $log_dir/points/$name"
fi
exit "${exit_code#f}"
