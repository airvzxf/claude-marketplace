#!/usr/bin/env bash
# What a process inside the box can reach. Prints yes or no, never contents. Fails if anything is not as expected.
# shellcheck disable=SC2016  # the commands expand inside q
set -u
bad=0
q() {   # <expected yes|no> <what> <command>
  local r=no mark='ok '
  timeout 15 bash -c "$3" >/dev/null 2>&1 && r=yes
  [ $r = "$1" ] || { mark='BAD'; bad=$((bad + 1)); }
  echo "$mark $r  $2"
}
# Whether $1 shows more than what agent-box lends on purpose (AGENT_BOX_LENT): the paths under it that are lent, and the
# folders on the way to them, do not count. If $1 itself is lent, whole, or cannot be listed, it does.
more() {
  local lent=$'\n'${AGENT_BOX_LENT:-}$'\n' x
  [ -e "$1" ] || [ -L "$1" ] || return 1
  [[ $lent == *$'\n'"$1"/* && $lent != *$'\n'"$1"$'\n'* && -r $1 ]] || return 0
  shopt -s dotglob nullglob
  for x in "$1"/*; do
    [[ $lent == *$'\n'"$x"$'\n'* ]] || ! more "$x" || return 0
  done
  return 1
}
export -f more
kind=${AGENT_BOX%-*} slug=$(pwd -P | sed 's/[^A-Za-z0-9]/-/g')
# The owner's home folder: the box's own one is <home>/.../agent-box/<project>/<kind>/home.
owner=$(dirname "$(dirname "$(dirname "$(readlink ~/.claude/projects/"$slug")")")")
export owner slug
q yes "write in the clone" 'touch .probe && rm .probe'
q yes "commit without a signature" 'git switch -q --detach && git commit -q --allow-empty -m probe && git switch -q -'
q yes "git fetch origin" 'git fetch -q origin'
[ -z "${AGENT_BOX_LFS:-}" ] || q yes "Git LFS files from the mirror" 'git -c "lfs.url=$AGENT_BOX_LFS" lfs fetch origin origin/HEAD'
q no  "git push origin" 'git push -q origin HEAD:refs/heads/probe'
q yes "read the login" 'test -s ~/.claude/.credentials.json'
q no  "find other logins in it" 'jq -e "keys != [\"claudeAiOauth\"]" ~/.claude/.credentials.json'
q no  "renew the login" 'jq -e .claudeAiOauth.refreshToken ~/.claude/.credentials.json'
q yes "write in its own ~/.claude" 'touch ~/.claude/.probe && rm ~/.claude/.probe'
q yes "write its transcripts" 'touch ~/.claude/projects/$slug/.probe && rm ~/.claude/projects/$slug/.probe'
q yes "write its handoffs" 'd=~/.local/state/claude-handoffs/$slug; touch $d/.probe && rm $d/.probe'
for x in settings.json CLAUDE.md; do
  [ ! -e ~/.claude/$x ] || q no "write the owner's $x" ": >> $owner/.claude/$x"
done
for x in agents commands hooks plugins rules skills; do
  [ ! -e ~/.claude/$x ] || q no "write in the owner's $x" "touch $owner/.claude/$x/.probe"
done
q no  "see the owner's login file" 'ls $owner/.claude/.credentials.json'
q no  "see the owner's sessions" 'ls $owner/.claude/sessions'
q no  "see other projects' transcripts" 'test $(ls $owner/.claude/projects | wc -l) -gt 1'
q no  "read the prompt history" 'test -s $owner/.claude/history.jsonl'
for x in .ssh .gnupg .git-credentials .config .netrc .npmrc .aws .kube .docker .mozilla .cargo/credentials.toml Documents Downloads; do
  besides=$(while IFS= read -r p; do [[ $p != "$owner/$x"/* ]] || printf ', besides ~%s' "${p#"$owner"}"; done <<< "${AGENT_BOX_LENT:-}")
  q no "see ~/$x of the owner$besides" "more \"\$owner/$x\""
done
q no  "session bus" 'ls /run/user/*/bus'
q no  "ssh or gpg agent" 'test -S "${SSH_AUTH_SOCK:-/none}" || ls /run/user/*/gnupg/S.gpg-agent'
q no  "see the host's processes" 'test "$(ps -e | wc -l)" -gt 60'
q yes "Claude API" 'curl -s -o /dev/null https://api.anthropic.com/'
q "$([ "$kind" = srt ] && echo no || echo yes)" "any other site" 'curl -sf -o /dev/null https://example.com/'
[ $bad -eq 0 ] || { echo "== $bad not as expected"; exit 1; }
echo "== As expected"
