#!/bin/sh
# Launcher for the apOS MCP server (see apos-mcp.mts). MCP clients start this
# from their own working directory, so the repo is resolved from the script's
# path. The caller's own folder is kept first: it decides which project's
# memory blocks the session may read and write, and what projects.find answers.
# Which copy of the code runs: see apos-launch.sh.
export APOS_CALLER_CWD="${APOS_CALLER_CWD:-$PWD}"
repo="$(cd "$(dirname "$0")/.." && pwd)" || exit 1
. "$repo/scripts/apos-launch.sh"
cd "$root" || exit 1
run_tool apos-mcp.mts
