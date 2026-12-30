#!/bin/sh
# Launcher for the apOS script CLI (see apos-cli.mts). Scripts call it from
# their own working directory, so file arguments (body=@note.md) are resolved
# there; the repo is found from the script's path. Which copy of the code runs:
# see apos-launch.sh.
here=$(pwd)
repo="$(cd "$(dirname "$0")/.." && pwd)" || exit 2
cd "$here" || exit 2
# projects.find without a path means "here", as it does over MCP. Always this
# call's folder: a value inherited from a parent process is somebody else's.
export APOS_CALLER_CWD="$here"
. "$repo/scripts/apos-launch.sh"
# A release answers from a process that stays up (see apos-client.mjs). A
# checkout's own code can change between two calls, so there each call starts
# its own; APOS_DAEMON=1 keeps one there too, APOS_DAEMON=0 never does.
daemon="${APOS_DAEMON:-}"
[ -z "$daemon" ] && [ "$APOS_VERSION" != live ] && daemon=1
if [ "$daemon" = 1 ] && [ -z "${APOS_DEBUG:-}" ] && [ -f "$root/scripts/apos-client.mjs" ]; then
  APOS_ROOT="$root" APOS_REPO="$repo" exec node "$root/scripts/apos-client.mjs" "$@"
fi
run_tool apos-cli.mts "$@"
