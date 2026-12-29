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
run_tool apos-cli.mts "$@"
