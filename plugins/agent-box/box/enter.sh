#!/usr/bin/env bash
# First thing that runs inside the box: lay the links to what the host lends, then run the command.
set -eu
shopt -s dotglob nullglob
cp --remove-destination "$AGENT_BOX_FOLDER/claude.json" "$HOME/.claude.json"

# The home folder of the box stays from one time to the next, and what is lent changes. Links of before give way, and so
# does a file where a link goes, but never a folder where the box wrote something.
laid=$'\n'   # the links of this time

# Whether the link $1 leads out of the folder of the box: a link of before. What the box wrote through it did not stay.
# One that leads to itself is not: GNU `readlink` prints it, and that of uutils fails.
of_before() { local to; to=$(readlink -m "$1") && [[ $to != "$(readlink -m "$AGENT_BOX_FOLDER")"/* ]]; }

# Make the folders on the way to $1. Fails if one of them is a file, or a link of this time.
way() {
  local p=$HOME rest=${1#"$HOME"/}
  while [[ $rest == */* ]]; do
    p+=/${rest%%/*} rest=${rest#*/}
    [[ $laid != *$'\n'"$p"$'\n'* ]] || return 1
    if [ -L "$p" ] && of_before "$p"; then rm "$p"; fi
    [ -d "$p" ] || mkdir "$p" 2>/dev/null || return 1
  done
}

# Whether the folder $1 of the box has nothing but links to what $2 shows at the same place, and the folders on the way.
only_links() {
  local x y
  [ -r "$1" ] || return 1
  for x in "$1"/*; do
    y=$2/${x##*/}
    if [ -L "$x" ]; then [ "$x" -ef "$y" ] || { [ ! -e "$x" ] && of_before "$x"; } || return 1
    else [ -d "$x" ] && [ -d "$y" ] && only_links "$x" "$y" || return 1; fi
  done
}

# Make place for a link at $1 to $2.
place() {
  way "$1" || return 1
  [ -d "$1" ] && [ ! -L "$1" ] || return 0
  [[ $laid != *$'\n'"$1"/* ]] && only_links "$1" "$2" || return 1
  find "$1" -depth \( -type l -o -type d \) -delete
}

while IFS=$'\t' read -r link real; do
  [ -n "$link" ] || continue
  if place "$link" "$real" && ln -sfT "$real" "$link"; then
    laid+=$link$'\n'
  elif [ ! "$link" -ef "$real" ]; then   # it is not seen through the link to a folder above it either
    echo "agent-box: the box has something of its own at ${link/#"$HOME"/\~}, so what you lend is only at $real" >&2
    # What the box writes for the host has to be at its place, or the host would never get it.
    [ ! -w "$real" ] || { echo "agent-box: move it away from $link and open the box again" >&2; exit 1; }
  fi
done <<< "$AGENT_BOX_LINKS"

# A link of before to what is gone, or is not lent any more, would keep a name that the box may need: rustup lists the
# toolchain and cannot install it. A link that leads nowhere inside the folder of the box is the box's own.
find "$HOME" -type l -xtype l -print0 2>/dev/null | while IFS='' read -r -d '' link; do
  ! of_before "$link" || printf '%s\0' "$link"
done | xargs -0r rm -f -- || true

PATH=$HOME/.local/bin:$HOME/.cargo/bin:$PATH
[ -z "${AGENT_BOX_BIN:-}" ] || PATH=$AGENT_BOX_BIN:$PATH
export PATH
unset AGENT_BOX_LINKS
exec "$@"
