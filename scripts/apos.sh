#!/bin/sh
# Launcher for the apOS script CLI (see apos-cli.mts). Scripts call it from
# their own working directory, so file arguments (body=@note.md) are resolved
# there; the repo is found from the script's path. Which copy of the code runs:
# see apos-launch.sh.
here=$(pwd)
repo="$(cd "$(dirname "$0")/.." && pwd)" || exit 2
cd "$here" || exit 2
. "$repo/scripts/apos-launch.sh"
run_tool apos-cli.mts "$@"
