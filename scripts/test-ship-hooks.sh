#!/usr/bin/env bash
#
# Test the ship paths — which git action gates, which deploys (DB-free, and it
# never deploys: launchctl, pnpm, npx and curl are stubs that only log).
#
#   pnpm test:ship              # the hooks in this checkout
#   scripts/test-ship-hooks.sh <dir>   # the hooks in another tree (e.g. main's)
#
# Builds a throwaway remote + "live" clone (the services' checkout, named by
# AIOS_LIVE_DIR) + a worktree, installs the hooks under test there, then:
#   1 feature branch pushed from the live checkout → gate only, no restart
#   2 main pushed from the live checkout           → gate + restart, building
#     into the spare slot (.next-a/.next-b) and making it live; a failed build
#     leaves the live slot as it was
#   3 main pushed from the live checkout while on another branch → no restart
#   4 main pushed from a worktree                  → gate only, no restart
#   5 tracked edits left uncommitted, main pushed  → no restart
#   5b a worktree whose node_modules is a symlink → refused, names the fix
#   6 a branch deletion                            → runs nothing
#   7 a pull on main in the live checkout          → deploys
#   8 a pull into another branch, or in a worktree → deploys nothing
#
set -u
SRC="$(cd "${1:-$(dirname "$0")/..}" && pwd -P)"
T="$(mktemp -d)"; T="$(cd "$T" && pwd -P)"
trap 'rm -rf "$T"' EXIT
LOG="$T/calls.log"; : >"$LOG"
STUBS="$T/stubs"; mkdir -p "$STUBS"
for c in launchctl pnpm npx curl; do
  cat >"$STUBS/$c" <<EOF
#!/bin/sh
echo "$c \$* [dist=\${AIOS_BUILD_DIR:-.next}] [cwd=\$(pwd -P)]" >>"$LOG"
exit 0
EOF
  chmod +x "$STUBS/$c"
done
# pnpm also leaves a BUILD_ID in the dist dir a build targets, as the real
# build does — unless FAIL_BUILD is set.
cat >"$STUBS/pnpm" <<EOF
#!/bin/sh
echo "pnpm \$* [dist=\${AIOS_BUILD_DIR:-.next}] [cwd=\$(pwd -P)]" >>"$LOG"
[ "\$1" = build ] || exit 0
[ -n "\${FAIL_BUILD:-}" ] && exit 1
mkdir -p "\${AIOS_BUILD_DIR:-.next}" && date >"\${AIOS_BUILD_DIR:-.next}/BUILD_ID"
EOF
export PATH="$STUBS:/usr/bin:/bin:/usr/sbin:/sbin"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t

pass=0; fail=0
# Git runs a hook only if it is executable — and a checkout takes the mode git
# tracks, not the copy's. (The post-merge hook first shipped as 100644 and was
# silently ignored on the first real pull.)
if git -C "$SRC" rev-parse -q --git-dir >/dev/null 2>&1; then
  bad=$(git -C "$SRC" ls-files -s .githooks scripts/deploy-local.sh scripts/worktree-setup.sh | awk '$1 != "100755" {print $4}')
  if [ -n "$bad" ]; then echo "✗ not tracked as executable (git would skip/refuse them): $bad"; exit 1; fi
  echo "  ✓ hooks and ship scripts are tracked executable"
fi
check() { # check <name> <expect: yes|no> <pattern>
  if grep -q -- "$3" "$LOG"; then got=yes; else got=no; fi
  if [ "$got" = "$2" ]; then pass=$((pass + 1)); printf '  ✓ %s\n' "$1"
  else fail=$((fail + 1)); printf '  ✗ %s (wanted %s "%s")\n' "$1" "$2" "$3"; sed 's/^/      /' "$LOG"; fi
}
empty() {
  if [ ! -s "$LOG" ]; then pass=$((pass + 1)); printf '  ✓ %s\n' "$1"
  else fail=$((fail + 1)); printf '  ✗ %s (ran:)\n' "$1"; sed 's/^/      /' "$LOG"; fi
}
reset() { : >"$LOG"; }
live_dist() { # live_dist <name> <expected marker content>
  got="$(cat "$LIVE/.aios-live-dist" 2>/dev/null)"
  if [ "$got" = "$2" ]; then pass=$((pass + 1)); printf '  ✓ %s\n' "$1"
  else fail=$((fail + 1)); printf '  ✗ %s (live dist "%s", wanted "%s")\n' "$1" "$got" "$2"; fi
}
commit() { echo "$RANDOM" >>"$1/f.txt"; git -C "$1" add f.txt && git -C "$1" commit -qm "c$RANDOM"; }

git init -q --bare -b main "$T/remote.git"
git clone -q "$T/remote.git" "$T/live" 2>/dev/null
LIVE="$T/live"
mkdir -p "$LIVE/.githooks" "$LIVE/scripts"
cp "$SRC"/.githooks/* "$LIVE/.githooks/"
for f in deploy-local.sh ship-lib.sh; do [ -f "$SRC/scripts/$f" ] && cp "$SRC/scripts/$f" "$LIVE/scripts/"; done
chmod +x "$LIVE"/.githooks/* "$LIVE"/scripts/*.sh
# Safety: the stubs must win over any real launchctl/pnpm. A script that puts
# system dirs AHEAD of PATH would reach the real launchctl → refuse to run.
if grep -qE '^export PATH="/' "$LIVE"/scripts/*.sh "$LIVE"/.githooks/*; then
  echo "✗ a script prepends system dirs to PATH — stubs would be bypassed; not running"; exit 2
fi
mkdir -p "$LIVE/node_modules"   # the gate refuses a checkout without its own
echo x >"$LIVE/f.txt"; git -C "$LIVE" add -A && git -C "$LIVE" commit -qm init
git -C "$LIVE" config core.hooksPath .githooks
git -C "$LIVE" push -q --no-verify origin main 2>/dev/null
export AIOS_LIVE_DIR="$LIVE"

echo "pre-push"
reset; git -C "$LIVE" checkout -qb feat; commit "$LIVE"
git -C "$LIVE" push -q origin feat >/dev/null 2>&1
check "1 feature push gates (typecheck)" yes "^npx tsc"
check "1 feature push builds outside the live .next" yes "^pnpm build .*dist=.next-gate"
check "1 feature push restarts nothing" no "^launchctl"

reset; git -C "$LIVE" checkout -q main; commit "$LIVE"
git -C "$LIVE" push -q origin main >/dev/null 2>&1
check "2 main push from the live checkout builds a spare slot, not .next" yes "^pnpm build .*dist=.next-a\]"
live_dist "2 ...and makes it live after the build" .next-a
check "2 main push from the live checkout restarts web" yes "^launchctl kickstart -k gui/.*/com.aios.web"
check "2 main push from the live checkout restarts worker" yes "^launchctl kickstart -k gui/.*/com.aios.worker"
reset; commit "$LIVE"; git -C "$LIVE" push -q origin main >/dev/null 2>&1
check "2 the next deploy builds the other slot (never the live one)" yes "^pnpm build .*dist=.next-b\]"
live_dist "2 ...and flips to it" .next-b
reset; commit "$LIVE"; FAIL_BUILD=1 git -C "$LIVE" push -q origin main >/dev/null 2>&1
check "2 a failed build restarts nothing" no "^launchctl"
live_dist "2 ...and leaves the live slot as it was" .next-b

reset; commit "$LIVE"; git -C "$LIVE" checkout -q feat
git -C "$LIVE" push -q origin main >/dev/null 2>&1
check "3 main pushed while another branch is checked out restarts nothing" no "^launchctl"
git -C "$LIVE" checkout -q main

git -C "$LIVE" worktree add -q -b wtb "$T/wt" main 2>/dev/null
mkdir -p "$T/wt/node_modules"
reset; commit "$T/wt"
git -C "$T/wt" push -q origin HEAD:main >/dev/null 2>&1
check "4 main pushed from a worktree gates there" yes "^npx tsc .*cwd=$T/wt\]"
check "4 main pushed from a worktree restarts nothing" no "^launchctl"
git -C "$LIVE" pull -q --no-verify origin main >/dev/null 2>&1 || true

reset; commit "$LIVE"; echo dirty >>"$LIVE/f.txt"
git -C "$LIVE" push -q origin main >/dev/null 2>&1
check "5 main pushed with uncommitted tracked edits restarts nothing" no "^launchctl"
git -C "$LIVE" checkout -q -- f.txt

git -C "$LIVE" worktree add -q -b wt2 "$T/wt2" main 2>/dev/null
ln -s "$LIVE/node_modules" "$T/wt2/node_modules"; commit "$T/wt2"
reset; out="$(git -C "$T/wt2" push origin wt2 2>&1)"; rc=$?
if [ "$rc" -ne 0 ] && grep -q "worktree-setup.sh" <<<"$out"; then pass=$((pass + 1)); echo "  ✓ 5b a worktree with a symlinked node_modules is refused, naming worktree-setup.sh"
else fail=$((fail + 1)); echo "  ✗ 5b symlinked node_modules was not refused (rc=$rc)"; fi
check "5b ...and it builds nothing" no "^pnpm build"

reset; git -C "$LIVE" push -q origin --delete feat >/dev/null 2>&1
empty "6 a branch deletion runs nothing"

echo "post-merge"
git clone -q "$T/remote.git" "$T/other" 2>/dev/null
commit "$T/other"; git -C "$T/other" push -q --no-verify origin main 2>/dev/null
reset; git -C "$LIVE" pull -q --ff-only origin main >/dev/null 2>&1
check "7 a pull on main in the live checkout restarts web" yes "^launchctl kickstart -k gui/.*/com.aios.web"

commit "$T/other"; git -C "$T/other" push -q --no-verify origin main 2>/dev/null
reset; git -C "$LIVE" checkout -q feat 2>/dev/null || git -C "$LIVE" checkout -qb feat
git -C "$LIVE" pull -q --no-rebase --no-edit origin main >/dev/null 2>&1
check "8 a pull into another branch restarts nothing" no "^launchctl"
reset; git -C "$T/wt" pull -q --no-rebase --no-edit origin main >/dev/null 2>&1
check "8 a pull in a worktree restarts nothing" no "^launchctl"

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
