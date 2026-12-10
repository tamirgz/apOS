# shellcheck shell=bash
#
# Shared by the git hooks (.githooks/pre-push, .githooks/post-merge): which
# checkout is "live" — the one the launchd services (com.aios.web/.worker) run
# from. Only a change that lands there may migrate the DB and restart them; a
# push from any other checkout or worktree only gates (typecheck + build).
#
# The live dir is the web service's WorkingDirectory, read from its plist.
# AIOS_LIVE_DIR overrides it (the hook test uses that). No plist → no live
# checkout → every push gates only.

aios_live_dir() {
  if [ -n "${AIOS_LIVE_DIR:-}" ]; then
    (cd "$AIOS_LIVE_DIR" 2>/dev/null && pwd -P)
    return
  fi
  local plist="$HOME/Library/LaunchAgents/com.aios.web.plist" d
  [ -f "$plist" ] || return 0
  d="$(/usr/bin/plutil -extract WorkingDirectory raw "$plist" 2>/dev/null)" || return 0
  [ -n "$d" ] && (cd "$d" 2>/dev/null && pwd -P)
}

# True when this checkout's top level is the live dir (a linked worktree never
# is — its top level is its own folder).
aios_is_live_checkout() {
  local live here
  live="$(aios_live_dir)"
  here="$(cd "$(git rev-parse --show-toplevel)" 2>/dev/null && pwd -P)"
  [ -n "$live" ] && [ "$live" = "$here" ]
}

# True when tracked files differ from HEAD (a deploy would ship work that
# isn't in the commit).
aios_tree_dirty() {
  ! git diff --quiet HEAD -- 2>/dev/null
}

# ----------------------------- build slots ---------------------------------
# The live web server serves one of two build folders, .next-a or .next-b,
# named in .aios-live-dist. A deploy builds into the OTHER one, then flips the
# marker and restarts web: a build never overwrites the folder a running
# server reads (that broke every page mid-deploy with ChunkLoadError "Cannot
# find module .next/server/chunks/…"). Renaming a finished build into place
# does not work — Next writes the folder name into the build. No marker (a
# checkout from before slots) → .next.

AIOS_DIST_MARKER=".aios-live-dist"

aios_live_dist() {
  local d=""
  [ -f "$AIOS_DIST_MARKER" ] && d="$(tr -d '[:space:]' <"$AIOS_DIST_MARKER")"
  case "$d" in .next-a | .next-b) echo "$d" ;; *) echo ".next" ;; esac
}

# The slot to build into: whichever one isn't live.
aios_spare_dist() {
  [ "$(aios_live_dist)" = ".next-a" ] && echo ".next-b" || echo ".next-a"
}

# Make <dir> live — only a finished build (it has a BUILD_ID).
aios_set_live_dist() {
  [ -f "$1/BUILD_ID" ] || return 1
  printf '%s\n' "$1" >"$AIOS_DIST_MARKER.tmp" && mv -f "$AIOS_DIST_MARKER.tmp" "$AIOS_DIST_MARKER"
}
