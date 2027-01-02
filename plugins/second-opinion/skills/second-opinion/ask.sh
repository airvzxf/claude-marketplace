#!/usr/bin/env bash
# Ask one or more models from another vendor, on the owner's own subscriptions,
# for a short second opinion on a brief. No OpenRouter, no extra money.
#
# Usage: ask.sh BRIEF_FILE [MODEL...]
#        ask.sh --wait NAME
#   MODEL defaults to gemini-4-neon-high. Several models are asked in parallel
#   with the same brief, and each answer is printed under its model's name.
#   - A Gemini model goes through the agy CLI; the effort is the model name's
#     last word (gemini-4-neon-high, gemini-4-neon-xhigh): agy refuses --effort
#     for Gemini models. It runs from a fresh empty folder in plan mode: the
#     brief is all that it is given, and it cannot change anything. But agy can
#     read a file of this machine when the brief asks for it by its path, so a
#     brief must not hold text of strangers that gives orders.
#     (--disable-slash-commands would switch plan mode off; the prompt never
#     starts with a slash anyway.) agy cuts a prompt of more than about 187 KB
#     by itself, so a longer one than 180000 bytes is not sent to it.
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
#   - With the name of an mcode profile in SECOND_OPINION_MCODE_PROFILE, a
#     MiniMax- model goes through the mcode CLI from 23:00 to 09:00 of
#     Asia/Shanghai, when that costs half. mcode keeps some tools, so it runs in
#     a bwrap sandbox that holds the programs and settings of the system, mcode
#     itself and its profile, which it can change, and nothing else of the home
#     folder. It keeps the network there. Its answer counts when it has the
#     asked format. When it cannot run, or fails in its first 600 s, the same
#     call goes on through the API.
#
# A slow model is not lost. Each one runs in a process of its own, which outlives
# this command and stops after 1500 s. The command waits 570 s at most (Claude
# Code ends a shell command at 600 s), prints the answers it has, and for each
# model still thinking the command that reads its answer later: ask.sh --wait
# NAME. That one sends nothing to anybody: it waits 570 s at most, prints only
# the answers not printed yet, and can be repeated. Ctrl-C or TERM while the
# first command waits stops every model. Where the log's folder cannot be
# written, the command waits for every model to end, as there is no later.
#
# The exit code is the model's own with one model; with several, 0 when any of
# them answered, otherwise the first one's. A model still thinking is no failure;
# one that ends well with a blank answer is.
#
# Every model's answer appends one JSON line to
# ${XDG_STATE_HOME:-~/.local/state}/second-opinion/log.jsonl: date, folder,
# session id, model, effort, seconds, brief size, the path of a copy of the
# brief (under briefs/ next to the log; the models of one call share it), exit
# code, the answer, the way it was asked (via: agy, api or mcode) and, when mcode
# had to give way to the API, why (fallback). The model's own process writes it.
#
# The last line names the file where the caller writes what it did with each
# point: points/ next to the log, under the same name as the copy of the brief.
# That name without its .md is NAME, and the folder of running/ that holds the
# call until all its answers are read, or for a day.
#
# Internal, to shorten the times in the tests: SECOND_OPINION_WAIT_SECONDS (570),
# SECOND_OPINION_CAP_SECONDS (1500) and SECOND_OPINION_MCODE_RETRY_SECONDS (600,
# up to when a failure of mcode goes on through the API).
set -euo pipefail
umask 077

max_bytes=600000   # a safety net, far over any sensible brief
log_dir="${XDG_STATE_HOME:-$HOME/.local/state}/second-opinion"
running="$log_dir/running"
# What claim_run makes, and so the only names that are ever waited for or deleted.
name_pattern='^[0-9]{8}-[0-9]{6}-[A-Za-z0-9_-]{0,11}$'
wait_max="${SECOND_OPINION_WAIT_SECONDS:-570}"
cap="${SECOND_OPINION_CAP_SECONDS:-1500}"
retry_max="${SECOND_OPINION_MCODE_RETRY_SECONDS:-600}"
minimax_base="${MINIMAX_BASE_URL:-https://api.minimax.io/anthropic}"
minimax_url="${minimax_base%/}/v1/messages"
self="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/$(basename -- "${BASH_SOURCE[0]}")"
epoch=$(( $(date +%s) - SECONDS ))   # the date when SECONDS was 0
name=""   # of the call, when its folder is kept for --wait
run=""    # the folder of the call: prompt, started, and a folder per model (0, 1...)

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

# ---------------------------------------------------------------- one model, in its own process

# These run in a `||` list, where errexit is off: every step checks its own failure. They read the call's folder
# ($run), the model's ($dir) and its name ($model), and print the answer, or what went wrong.
ask_agy () {
  local bytes max=180000
  # The agy of an agent-box hands the question to the host, and takes it only as an argument of at most 120000 bytes.
  [[ -z "${AGENT_BOX_FOLDER:-}" ]] || max=120000
  bytes=$(( $(wc -c < "$run/prompt") ))
  if (( bytes > max )); then
    echo "ask.sh: $model was not asked: the prompt is $bytes bytes and agy takes $max at most; write a shorter brief"
    return 2
  fi
  command -v agy > /dev/null || { echo "ask.sh: agy (Antigravity CLI) not found"; return 3; }
  mkdir "$dir/empty" || return
  if [[ -n "${AGENT_BOX_FOLDER:-}" ]]; then
    (cd "$dir/empty" && agy --print "$(cat "$run/prompt")" --model "$model" --mode plan --print-timeout "${cap}s")
  else
    (cd "$dir/empty" && agy --input-format text --model "$model" --mode plan --print-timeout "${cap}s") < "$run/prompt"
  fi
}

# Makes a file that must not exist yet: of several that try at once, one makes it. The shell itself asks for that;
# mkdir is not enough, as the one of uutils (Ubuntu) can tell two processes that each made the same folder.
claim () {
  (set -C; : > "$1") 2> /dev/null
}

# Whether a file holds anything but blanks.
has_text () {
  grep -q '[^[:space:]]' "$1" 2> /dev/null
}

# Shows what came of an answer that failed, if anything did.
show_rest () {
  if has_text "$dir/text"; then echo "What arrived:"; cat "$dir/text"; fi
}

# The first 200 characters of a file, in one line.
one_line () {
  local text
  text=$(head -c 2000 "$1" 2> /dev/null | tr -s '[:space:]' ' ') || text=""
  text="${text:0:200}"
  echo "${text% }"
}

# Whether it is between 23:00 and 09:00 in Asia/Shanghai: always UTC+8, written so that it needs no time zone files.
half_price () {
  local hour
  hour=$(TZ=CST-8 date +%H) || return
  (( 10#$hour >= 23 || 10#$hour < 9 ))
}

# Fills `system` with what bwrap takes from this machine to run its programs: /usr, /etc, and /bin and its like as they
# are here (links in most distributions, folders in others); and the file of the DNS servers when it is in /run.
system=()
see_system () {   # ROOT: empty for this machine, a folder in the tests
  local root="$1" path target
  system=(--ro-bind "$root/usr" /usr --ro-bind "$root/etc" /etc)
  for path in /bin /sbin /lib /lib64; do
    if [[ -L "$root$path" ]]; then
      system+=(--symlink "$(readlink "$root$path")" "$path")
    elif [[ -d "$root$path" ]]; then
      system+=(--ro-bind "$root$path" "$path")
    fi
  done
  target=$(readlink -f "$root/etc/resolv.conf" 2> /dev/null) || target=""
  target=${target#"$root"}
  [[ "$target" != /run/* ]] || system+=(--ro-bind-try "$root$target" "$target")
}

# Leaves the answer in $dir/text. When it fails, the reason is in $dir/why, and $dir/text holds what arrived.
ask_mcode () {   # NAME EFFORT
  local profile="$SECOND_OPINION_MCODE_PROFILE" program="$HOME/.minimax-code" status=0 state
  local data="$HOME/.minimax-$profile"
  : > "$dir/text"
  [[ "$profile" =~ ^[A-Za-z0-9_-]+$ ]] \
    || { echo "SECOND_OPINION_MCODE_PROFILE is not the name of a profile" > "$dir/why"; return 1; }
  command -v bwrap > /dev/null || { echo "bwrap not found" > "$dir/why"; return 1; }
  [[ -x "$program/bin/mcode" ]] || { echo "$program/bin/mcode not found" > "$dir/why"; return 1; }
  [[ -d "$data" ]] || { echo "$data not found" > "$dir/why"; return 1; }
  see_system ""
  bwrap --unshare-all --share-net --die-with-parent --new-session "${system[@]}" --proc /proc --dev /dev \
    --tmpfs /tmp --dir /tmp/empty --tmpfs /home --dir "$HOME" \
    --ro-bind "$program" "$program" --tmpfs "$program/.mcode-active" \
    --bind "$data" "$data" --chdir /tmp/empty \
    --clearenv --setenv HOME "$HOME" --setenv PATH /usr/bin --setenv LANG C.UTF-8 \
    timeout -k 5 1300 "$program/bin/mcode" exec --profile "$profile" --model "minimax/$1" --effort "$2" \
    --mode lightweight --cwd /tmp/empty --timeout 20m --output-format json --input - \
    < "$run/prompt" > "$dir/mcode.out" 2> "$dir/mcode.err" || status=$?
  jq -r '.output | strings' "$dir/mcode.out" > "$dir/text" 2> /dev/null || cp "$dir/mcode.out" "$dir/text"
  if (( status )); then
    [[ -s "$dir/mcode.err" ]] || cp "$dir/mcode.out" "$dir/mcode.err"
    echo "mcode exit $status: $(one_line "$dir/mcode.err")" > "$dir/why"
    return 1
  fi
  state=$(jq -r '.status | strings' "$dir/mcode.out" 2> /dev/null) || state=""
  if [[ "$state" != succeeded ]]; then
    echo "mcode status ${state:-unknown}: $(one_line "$dir/mcode.out")" > "$dir/why"
    return 1
  fi
  has_text "$dir/text" || { echo "mcode sent no text" > "$dir/why"; return 1; }
  # A try at a tool comes as text in more than one form, and an answer may name any of them: what counts is what was asked.
  grep -qiE '\[(missing|risk|alternative|disagree)\]|nothing to add' "$dir/text" \
    || { echo "mcode did not answer in the asked format" > "$dir/why"; return 1; }
}

# The message of an error that came as one JSON body.
message_of () {
  jq -r '.error.message // .base_resp.status_msg // empty' "$1" 2> /dev/null || true
}

ask_api () {   # NAME EFFORT
  local key code message="" fault stop left status=0 text=0 max_tokens=128000
  key="${MINIMAX_API_KEY:-}"
  [[ -n "$key" ]] || key=$(jq -r '.api_key // empty' "$HOME/.mmx/config.json" 2> /dev/null) || key=""
  [[ -n "$key" ]] || { echo "ask.sh: no MiniMax key: set MINIMAX_API_KEY or log in with the mmx CLI"; return 3; }
  # Whole files, here and below, and never -R: with it, jq 1.8.1 spoils letters such as ñ in a long text.
  jq -n --rawfile prompt "$run/prompt" --arg model "$1" --arg effort "$2" --argjson max_tokens "$max_tokens" \
    '{model: $model, max_tokens: $max_tokens, stream: true, thinking: {type: "adaptive"}, output_config: {effort: $effort},
      messages: [{role: "user", content: $prompt}]}' > "$dir/body" || return
  : > "$dir/response" || return
  left=$(( cap - SECONDS ))   # mcode may have used some of it
  (( left > 0 )) || left=1
  code=$(printf 'header = "Authorization: Bearer %s"\n' "$key" \
    | curl -sS -N --max-time "$left" -K - -H 'content-type: application/json' -H 'anthropic-version: 2023-06-01' \
        --data-binary @"$dir/body" -o "$dir/response" -w '%{http_code}' "$minimax_url") || status=$?
  if [[ "$code" != 200 ]]; then
    if (( status )); then echo "ask.sh: the MiniMax request failed (curl exit $status)"; return "$status"; fi
    message=$(message_of "$dir/response")
    [[ -n "$message" ]] || message=$(head -c 300 "$dir/response" 2> /dev/null) || message=""
    echo "ask.sh: MiniMax answered HTTP $code: $message"
    return 1
  fi

  # A cut connection can leave half an event at the end: what does not parse is left out.
  jq -n --rawfile response "$dir/response" \
    '[$response | split("\n")[] | select(startswith("data:")) | .[5:] | fromjson? | objects
      | select(.type != "content_block_delta" or .delta.type == "text_delta")]' > "$dir/events" 2> /dev/null || echo '[]' > "$dir/events"
  jq -r 'map(select(.type == "content_block_delta")) | group_by(.index) | map(map(.delta.text // "") | join("")) | join("\n")' \
    "$dir/events" > "$dir/text" 2> /dev/null || : > "$dir/text"
  if has_text "$dir/text"; then text=1; fi
  fault=$(jq -r 'map(select(.type == "error" or .error != null or (.base_resp.status_code // 0) != 0)
                     | (.error | objects | .message // .type) // (.error | strings) // .base_resp.status_msg // "no message")
                 | first // empty' "$dir/events" 2> /dev/null) || fault=""
  stop=$(jq -r 'map(.delta.stop_reason? // empty) | last // "none"' "$dir/events" 2> /dev/null) || stop=none
  if jq -e 'length == 0' "$dir/events" > /dev/null 2>&1; then
    message=$(message_of "$dir/response")
    if jq -e 'type == "object"' "$dir/response" > /dev/null 2>&1; then
      stop=$(jq -r '.stop_reason // "none"' "$dir/response")
    else
      message=$(head -c 300 "$dir/response" 2> /dev/null) || message=""
    fi
  fi

  if [[ -n "$fault" ]]; then
    echo "ask.sh: MiniMax stopped with an error: $fault"
  elif (( ! text )); then
    if (( status )); then echo "ask.sh: the MiniMax request failed (curl exit $status)"; return "$status"; fi
    echo "ask.sh: MiniMax sent no text (stop reason: $stop)${message:+: $message}"
    return 1
  elif jq -e 'any(.[]; .type == "message_stop")' "$dir/events" > /dev/null 2>&1; then
    cat "$dir/text"
    if [[ "$stop" == max_tokens ]]; then
      echo "ask.sh: the answer ends here because it reached the limit of $max_tokens tokens"
    fi
    return
  else
    echo "ask.sh: the answer of MiniMax was cut before its end (curl exit $status)"
  fi
  show_rest
  return $(( status ? status : 1 ))
}

ask_minimax () {
  local base="$model" effort start="$SECONDS"
  if ! command -v curl > /dev/null || ! command -v jq > /dev/null; then
    echo "ask.sh: models on the MiniMax API need curl and jq"; return 3
  fi
  effort=$(effort_of "$model")
  if [[ "$base" == *-"$effort" ]]; then base="${base%-*}"; fi
  if [[ -n "${SECOND_OPINION_MCODE_PROFILE:-}" && "$base" == MiniMax-* ]] && half_price; then
    echo mcode > "$dir/via"
    if ask_mcode "$base" "$effort"; then cat "$dir/text"; return; fi
    if (( SECONDS - start >= retry_max )); then
      echo "ask.sh: mcode failed after $(( SECONDS - start )) s: $(cat "$dir/why")"
      show_rest
      return 1
    fi
    mv "$dir/why" "$dir/fallback"
    echo api > "$dir/via"
  fi
  ask_api "$base" "$effort"
}

ask_model () {
  if on_minimax "$model"; then ask_minimax; else ask_agy; fi
}

# A process and all below it.
tree_of () {
  local child
  echo "$1"
  for child in $(pgrep -P "$1" 2> /dev/null); do tree_of "$child"; done
}

# Adds a line to the log, one process at a time, so that two models that end together never mix their lines. After
# 10 s the one that holds the lock must have died, and its lock goes.
add_line () {   # FILE
  local lock="$log_dir/log.lock" try=0
  until claim "$lock" || (( ++try > 100 )); do sleep 0.1; done
  cat "$1" >> "$log_dir/log.jsonl" || true
  rm -f -- "$lock"
} 2> /dev/null

# Keeps how a model ended, and writes its line of the log, once: whoever makes `logged` writes it. The log never stops
# the opinion from reaching the caller.
finish () {   # DIR STATUS SECONDS
  local dir="$1" status="$2" seconds="$3"
  if ! has_text "$dir/answer"; then
    echo "ask.sh: no answer from $(cat "$dir/model")" > "$dir/answer"
    (( status )) || status=1   # agy ends with 0 when it asked for a permission that nobody gave
  fi
  if [[ -s "$dir/entry" ]] && claim "$dir/logged"; then
    [[ -e "$dir/fallback" ]] || : > "$dir/fallback"
    if jq -c --arg date "$(date -Iseconds)" --argjson seconds "$seconds" --argjson exit "$status" \
        --rawfile answer "$dir/answer" --rawfile via "$dir/via" --rawfile fallback "$dir/fallback" \
        '{date: $date, folder, session, model, effort, seconds: $seconds, brief_bytes, brief, exit: $exit, answer: $answer,
          via: ($via | rtrimstr("\n"))}
         + (if $fallback == "" then {} else {fallback: ($fallback | rtrimstr("\n"))} end)' \
        "$dir/entry" > "$dir/line" 2> /dev/null; then
      add_line "$dir/line"
    fi
  fi
  # Last, and whole from its first moment: whoever waits for the model looks for this file.
  echo "$status $seconds" > "$dir/result.new" && mv "$dir/result.new" "$dir/result"
}

# What a process started by launch runs: one model, its time limit, its result.
model_process () {   # RUN N
  local job guard limit=$(( cap + cap / 100 + 1 )) status=0   # curl and agy get to tell first that the time is over
  run="$1"; dir="$run/$2"
  model=$(cat "$dir/model")
  trap '' HUP
  { ask_model || exit; } > "$dir/answer" 2>&1 &
  job=$!
  {
    sleep "$limit"
    : > "$dir/stopped"
    # shellcheck disable=SC2046  # one word per process
    kill -TERM $(tree_of "$job")
  } &
  guard=$!
  wait "$job" || status=$?
  # shellcheck disable=SC2046  # one word per process
  kill -TERM $(tree_of "$guard") || true
  if [[ -e "$dir/stopped" ]]; then
    status=124
    echo "ask.sh: $model was stopped: no answer in $cap s" >> "$dir/answer"
  fi
  finish "$dir" "$status" "$SECONDS"
}

# ---------------------------------------------------------------- the call

# Deletes the folder of a call that --wait could read, and nothing else.
drop () {   # NAME
  [[ "$1" =~ $name_pattern && -d "$running/$1" && ! -L "$running/$1" ]] || return 0
  rm -rf -- "${running:?}/$1" || true
}

# Deletes this call's folder.
discard () {
  if [[ -n "$name" ]]; then drop "$name"; else rm -rf -- "${run:?}" || true; fi
}

# Deletes the calls of more than a day ago: no model of theirs is at work.
sweep () {
  local old
  while IFS= read -r -d '' old; do
    drop "${old##*/}"
  done < <(find "$running" -mindepth 1 -maxdepth 1 -type d -mmin +1440 -print0 2> /dev/null)
}

# Takes a name that no other call has or had: the copy of its brief holds it, and stays when the call was read.
take_name () {   # NAME
  [[ ! -e "$running/$1" ]] && claim "$log_dir/briefs/$1.md" && mkdir "$running/$1" 2> /dev/null
}

# Makes the call's folder in running/ and the copy of the brief, both under one name.
claim_run () {
  local session="${CLAUDE_CODE_SESSION_ID:-}" base try=1
  mkdir -p "$running" "$log_dir/briefs" "$log_dir/points" 2> /dev/null || return
  [[ -w "$running" && -w "$log_dir/briefs" ]] || return
  sweep
  session="${session:0:8}"
  base="$(date +%Y%m%d-%H%M%S)-${session//[^A-Za-z0-9_-]/}"
  name="$base"
  until take_name "$name"; do
    try=$(( try + 1 ))
    name="$base-$try"
    if (( try > 99 )); then name=""; return 1; fi
  done
  run="$running/$name"
  cat "$brief" > "$log_dir/briefs/$name.md" 2> /dev/null || { discard; name=""; return 1; }
}

# Starts a model in a process that outlives this command: in a session of its own or, without setsid (macOS), in a
# process group of its own, which is what job control gives.
launch () {   # N
  if command -v setsid > /dev/null; then
    setsid "$BASH" "$self" --model-process "$run" "$1" < /dev/null > /dev/null 2>&1 &
  else
    set -m
    "$BASH" "$self" --model-process "$run" "$1" < /dev/null > /dev/null 2>&1 &
    set +m
  fi
  echo "$!" > "$run/$1/pid"
}

# A cancelled call (Ctrl-C, the caller's timeout) stops every model it started, with all that hangs from it. All of it
# in one signal: a model's process that saw its curl die first would take that for an answer.
# shellcheck disable=SC2317,SC2329  # called from the traps
cancel () {
  local job
  trap '' INT TERM HUP
  for job in $(jobs -p); do
    # shellcheck disable=SC2046  # one word per process
    kill -TERM -- "-$job" $(tree_of "$job") 2> /dev/null || true
    wait "$job" 2> /dev/null || true
  done
  discard
}

# Whether the process of a model goes on. Long after its time limit, its number belongs to some other process.
alive () {   # DIR
  local pid="" started=0
  read -r pid < "$1/pid" && read -r started < "$run/started" || return 1
  [[ -n "$pid" ]] && (( epoch + SECONDS - started <= cap + 600 )) && kill -0 "$pid"
} 2> /dev/null

# Whether every model ended. One whose process died without a result counts as failed; the others still come through.
settled () {
  local i=0 dir left=0
  while [[ -d "$run/$i" ]]; do
    dir="$run/$i"
    if [[ ! -e "$dir/result" ]]; then
      if alive "$dir"; then left=1; elif [[ ! -e "$dir/result" ]]; then finish "$dir" 1 0; fi
    fi
    i=$(( i + 1 ))
  done
  (( ! left ))
}

await () {   # SECONDS
  local end=$(( SECONDS + $1 ))
  until settled || (( SECONDS >= end )); do sleep 0.2; done
}

# Prints the answers that nobody has read yet, and how to read later those that are not there; ends the command.
report () {
  local i=0 dir model status seconds several=0 waiting="" code="" order
  order="'$(printf '%s' "$self" | sed "s/'/'\\\\''/g")' --wait $name"
  if [[ -d "$run/1" ]]; then several=1; fi
  while [[ -d "$run/$i" ]]; do
    dir="$run/$i"
    i=$(( i + 1 ))
    model=$(cat "$dir/model")
    if ! read -r status seconds 2> /dev/null < "$dir/result"; then
      waiting="$waiting-- second-opinion: model $model is still thinking after $(( epoch + SECONDS - $(cat "$run/started") )) s, read its answer with: $order"$'\n'
      continue
    fi
    if (( status == 0 )); then code=0; elif [[ -z "$code" ]]; then code="f$status"; fi
    [[ ! -e "$dir/shown" ]] || continue
    if (( several )); then echo "== $model =="; fi
    cat "$dir/answer"
    echo
    echo "-- second-opinion: model $model, $seconds s, exit $status"
    if (( several )); then echo; fi
    : > "$dir/shown"
  done
  printf '%s' "$waiting"
  if [[ -n "$name" ]]; then
    echo "-- second-opinion: write what you did with each point to $log_dir/points/$name.md"
  fi
  if [[ -n "$waiting" ]]; then exit 0; fi
  discard
  exit "${code#f}"
}

read_later () {   # NAME
  name="${1:-}"
  (( $# == 1 )) || { echo "usage: ask.sh --wait NAME" >&2; exit 2; }
  name="${name%.md}"
  [[ "$name" =~ $name_pattern ]] || { echo "ask.sh: '$name' is not the name of a call" >&2; exit 2; }
  run="$running/$name"
  if [[ -d "$run" && ! -L "$run" ]]; then await "$wait_max"; fi
  [[ -d "$run/0" && ! -L "$run" ]] \
    || { echo "ask.sh: no call named $name waits to be read: all its answers were, or it is more than a day old" >&2; exit 2; }
  report
}

ask () {
  local models size copy="" i prompt
  brief="${1:?usage: ask.sh BRIEF_FILE [MODEL...]}"
  shift
  models=("$@")
  (( ${#models[@]} )) || models=(gemini-4-neon-high)
  [[ -r "$brief" ]] || { echo "ask.sh: cannot read $brief" >&2; exit 2; }
  size=$(( $(wc -c < "$brief") ))
  (( size > 0 )) || { echo "ask.sh: $brief is empty" >&2; exit 2; }
  (( size <= max_bytes )) || {
    echo "ask.sh: brief is $size bytes; keep it under $max_bytes, and under 178000 for a Gemini model" >&2; exit 2; }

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

  if claim_run; then
    copy="$log_dir/briefs/$name.md"
  else
    run=$(mktemp -d)
    wait_max=$(( cap + 900 ))
  fi
  trap 'cancel; exit 130' INT
  trap 'cancel; exit 143' TERM
  trap 'cancel; exit 129' HUP
  printf '%s' "$prompt" > "$run/prompt"
  echo "$(( epoch + SECONDS ))" > "$run/started"
  for i in "${!models[@]}"; do
    mkdir "$run/$i"
    echo "${models[$i]}" > "$run/$i/model"
    if on_minimax "${models[$i]}"; then echo api; else echo agy; fi > "$run/$i/via"
    # What the log says of the call; without it (no jq, nowhere to write) there is no log.
    if [[ -n "$name" ]] && command -v jq > /dev/null; then
      jq -cn --arg folder "$PWD" --arg session "${CLAUDE_CODE_SESSION_ID:-}" --arg model "${models[$i]}" \
        --arg effort "$(effort_of "${models[$i]}")" --argjson brief_bytes "$size" --arg brief "$copy" \
        '$ARGS.named' > "$run/$i/entry" 2> /dev/null || true
    fi
  done
  for i in "${!models[@]}"; do launch "$i"; done
  await "$wait_max"
  trap - INT TERM HUP   # from here on, the models that go on do so without this command
  report
}

case "${1:-}" in
  --wait) shift; read_later "$@" ;;
  --model-process) shift; model_process "$@"; exit ;;
  *) ask "$@" ;;
esac
