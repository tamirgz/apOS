#!/usr/bin/env bash
#
# Release the agent tools (the MCP server and scripts/apos.sh).
#
# Run by deploy-local.sh after the build and the migrations passed. It copies
# the committed code of HEAD — never uncommitted edits — to
# ~/.aios/releases/<commit>, checks that the server starts from there and can
# read the database, and only then points this checkout's launchers at it
# (.aios-release). If the check fails, agents keep the previous release.
#
# Sessions already running keep the release they started with, so a release is
# removed only once it is both out of the last 5 and older than 14 days.
#
set -o pipefail
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
repo="$(cd "$(dirname "$0")/.." && pwd -P)" || exit 1
cd "$repo" || exit 1
base="${AIOS_RELEASES:-$HOME/.aios/releases}"
fail() { echo "agent tools: $* — agents keep the previous release" >&2; exit 1; }

sha="$(git rev-parse --short=12 HEAD)" || fail "no commit"
rel="$base/$sha"
lock="$(shasum -a 256 pnpm-lock.yaml | cut -c1-12)"
deps="$base/deps/$lock"
umask 077
mkdir -p "$base/deps" || fail "can't write $base"

# node_modules is copied once per lockfile, as a copy-on-write clone: seconds,
# and no extra disk. A plain copy where the disk can't clone.
if [ ! -f "$deps/node_modules/tsx/dist/cli.mjs" ]; then
  rm -rf "$deps" "$deps.tmp"
  mkdir -p "$deps.tmp"
  cp -cR node_modules "$deps.tmp/" 2>/dev/null || { rm -rf "$deps.tmp"; mkdir -p "$deps.tmp"; cp -R node_modules "$deps.tmp/"; } || fail "couldn't copy node_modules"
  mv "$deps.tmp" "$deps" || fail "couldn't store node_modules"
fi

if [ ! -d "$rel" ]; then
  rm -rf "$rel.tmp"
  mkdir -p "$rel.tmp"
  git archive HEAD src scripts package.json tsconfig.json | tar -x -C "$rel.tmp" || fail "couldn't copy the code"
  ln -s "$deps/node_modules" "$rel.tmp/node_modules"
  mv "$rel.tmp" "$rel" || fail "couldn't store the release"
fi

if ! said="$(APOS_RELEASE_DIR="$rel" node "$rel/node_modules/tsx/dist/cli.mjs" --tsconfig "$rel/tsconfig.json" "$rel/scripts/check-mcp.mts" "$repo/scripts/apos-mcp.sh" 2>&1)"; then
  # Nothing uses these yet unless an earlier release did: start clean next time.
  if [ "$(cat .aios-release 2>/dev/null)" != "$rel" ]; then
    rm -rf "$rel"
    grep -qsF "$deps/node_modules" <(for r in "$base"/*/node_modules; do readlink "$r"; done) || rm -rf "$deps"
  fi
  fail "$said"
fi

printf '%s\n' "$rel" >.aios-release.tmp && mv -f .aios-release.tmp .aios-release || fail "couldn't switch"
touch "$rel"
echo "$said"

# Old releases, then the node_modules no release uses any more.
n=0
for r in $(ls -1dt "$base"/*/ 2>/dev/null); do
  r="${r%/}"
  [ "$(basename "$r")" = deps ] && continue
  n=$((n + 1))
  [ "$n" -gt 5 ] && [ "$r" != "$rel" ] && [ -n "$(find "$r" -maxdepth 0 -mtime +14)" ] && rm -rf "$r"
done
for d in "$base"/deps/*/; do
  d="${d%/}"
  grep -qsF "$d/node_modules" <(for r in "$base"/*/node_modules; do readlink "$r"; done) || rm -rf "$d"
done
exit 0
