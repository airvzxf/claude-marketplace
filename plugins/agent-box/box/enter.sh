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

# The host clones a project with Git LFS without its files, which come from the mirror the first time the box opens. Only
# then, because it would also bring back a file that the box deleted. The mark says `new` until it goes well. There is none
# in a clone of an earlier version, or of before the project used Git LFS, and that one gets a single try.
if [ -n "${AGENT_BOX_LFS:-}" ]; then
  if ! command -v git-lfs >/dev/null; then
    case $AGENT_BOX in
      podman-*) echo "agent-box: the project uses Git LFS and its image has no git-lfs: add it to the Containerfile, then agent-box build" >&2;;
      *) echo "agent-box: the project uses Git LFS and the box cannot see git-lfs: install the package of the system, or lend it in srt.read" >&2;;
    esac
    exit 1
  fi
  mark=.git/lfs/agent-box
  state=$(cat "$mark" 2>/dev/null) || state=''
  if [ "$state" != "done" ]; then
    # The input is that of the task, and the output that of its answer. `-c` also wins over the settings of the clone.
    if ! git -c "lfs.url=$AGENT_BOX_LFS" lfs pull < /dev/null >&2; then
      if [ "$state" = new ]; then
        echo "agent-box: the Git LFS files of the project did not come from the mirror: open the box again" >&2
        exit 1
      fi   # the branch that it is on can be older than what the mirror has
      echo "agent-box: some Git LFS files did not come from the mirror, and stay as pointers in the clone of the box: to try again from inside, git lfs pull" >&2
    fi
    mkdir -p .git/lfs
    echo "done" > "$mark"
  fi
fi
exec "$@"
