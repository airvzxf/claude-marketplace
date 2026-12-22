#!/usr/bin/env bash
# First thing that runs inside the box: lay the links to what the host lends, then run the command.
set -eu
cp --remove-destination "$AGENT_BOX_FOLDER/claude.json" "$HOME/.claude.json"
while IFS=$'\t' read -r link real; do
  [ -n "$link" ] || continue
  mkdir -p "$(dirname "$link")"
  ln -sfT "$real" "$link"
done <<< "$AGENT_BOX_LINKS"
PATH=$HOME/.local/bin:$HOME/.cargo/bin:$PATH
[ -z "${AGENT_BOX_BIN:-}" ] || PATH=$AGENT_BOX_BIN:$PATH
export PATH
unset AGENT_BOX_LINKS
exec "$@"
