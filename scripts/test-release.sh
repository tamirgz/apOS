#!/usr/bin/env bash
#
# Test the agent-tool releases (release-tools.sh, apos-launch.sh) in a
# throwaway checkout with its own releases folder. Needs a LOCAL database with
# the migrations applied; it only reads from it.
#
#   DATABASE_URL=postgres://… pnpm test:release
#
set -u
case "${DATABASE_URL:-}" in *@localhost:*|*@127.0.0.1:*) ;; *) echo "set DATABASE_URL to a local database"; exit 2 ;; esac
SRC="$(cd "$(dirname "$0")/.." && pwd -P)"
T="$(mktemp -d)"; T="$(cd "$T" && pwd -P)"
trap 'rm -rf "$T"' EXIT
export AIOS_RELEASES="$T/releases" GIT_CONFIG_GLOBAL=/dev/null
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
unset APOS_LIVE APOS_RELEASE_DIR APOS_DAEMON
# The CLI's kept-running process leaves soon after this test's last call.
export APOS_DAEMON_IDLE_MS=3000 APOS_CALL_LOG="$T/calls.jsonl"
R="$T/repo"; mkdir -p "$R"
cp -R "$SRC/src" "$SRC/scripts" "$SRC/package.json" "$SRC/tsconfig.json" "$SRC/pnpm-lock.yaml" "$SRC/.gitignore" "$R/"
cp -cR "$SRC/node_modules" "$R/" 2>/dev/null || cp -R "$SRC/node_modules" "$R/"
cd "$R" || exit 1
git init -qb main && git add -A && git commit -qm one || exit 1

pass=0; fail=0
is() { # is <name> <got> <wanted pattern>
  if printf '%s' "$2" | grep -qE -- "$3"; then pass=$((pass + 1)); printf '  ✓ %s\n' "$1"
  else fail=$((fail + 1)); printf '  ✗ %s\n      wanted %s, got: %s\n' "$1" "$3" "$2"; fi
}
# Which code answers the MCP client, as the server itself reports it.
who() { node "$SRC/node_modules/tsx/dist/cli.mjs" --tsconfig "$SRC/tsconfig.json" "$SRC/scripts/check-mcp.mts" "$R/scripts/apos-mcp.sh" 2>/dev/null || echo "does not start"; }
cli() { (cd / && "$R/scripts/apos.sh" --help 2>&1); }
# Which code answered a CLI call, and through which process, by its log line.
ran() { "$R/scripts/apos.sh" projects.list >/dev/null 2>&1; tail -1 "$APOS_CALL_LOG" | sed -E 's/.*"via":"([a-z]+)".*"version":"([^"]+)".*/\1 \2/'; }

is "without a release the checkout's own code runs" "$(who)" '\+live:'
is "a release is made and checked" "$(scripts/release-tools.sh 2>&1)" '[0-9]+ tools$'
one="$(git rev-parse --short=12 HEAD)"
is "agents get the release" "$(who)" "\+$one:"
is "...also through the CLI's kept-running process" "$(ran)" "^daemon $one\$"

echo 'this is not code (' >>src/modules/tasks/tools.ts
is "a half-finished edit does not reach the MCP server" "$(who)" "\+$one:"
is "...nor the CLI" "$(cli)" '^usage:'
export APOS_LIVE=1
is "APOS_LIVE=1 runs the edited files" "$(who)" 'does not start'
unset APOS_LIVE

git commit -qam broken
is "a commit that does not start is refused" "$(scripts/release-tools.sh 2>&1)" 'keep the previous release'
is "...and agents keep the previous release" "$(who)" "\+$one:"
is "...and nothing of it stays behind" "$(ls "$AIOS_RELEASES" | tr '\n' ' ')" "^($one deps|deps $one) \$"

git revert -n HEAD && git commit -qm fixed
for n in 1 2 3 4 5; do mkdir -p "$AIOS_RELEASES/old$n"; touch -t 202001010000 "$AIOS_RELEASES/old$n"; done
mkdir "$AIOS_RELEASES/recent"
scripts/release-tools.sh >/dev/null 2>&1
two="$(git rev-parse --short=12 HEAD)"
is "the next release replaces it" "$(who)" "\+$two:"
is "...at the CLI's next call" "$(ran)" "^daemon $two\$"
left="$(ls "$AIOS_RELEASES" | tr '\n' ' ')"
is "of 8 releases the 3 oldest go, and the shared packages stay" "$(echo "$left" | wc -w | tr -d ' ') $left" "^6 .*deps"
is "a recent release stays" "$left" "$one.*recent|recent.*$one"

printf '\n%s passed, %s failed\n' "$pass" "$fail"
[ "$fail" = 0 ]
