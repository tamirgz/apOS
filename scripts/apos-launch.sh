# shellcheck shell=sh
# Sourced by apos-mcp.sh and apos.sh, with $repo set to this checkout.
#
# Agents run these tools all day, so in the live checkout they run the last
# RELEASE — a copy of the code made after a deploy that passed (see
# release-tools.sh) — not whatever is half-edited in the folder. The marker
# .aios-release names it. A checkout without the marker (every worktree) runs
# its own code. APOS_LIVE=1 forces that here too.
root="$repo"
APOS_VERSION=live
if [ -z "${APOS_LIVE:-}" ]; then
  rel="${APOS_RELEASE_DIR:-$(cat "$repo/.aios-release" 2>/dev/null)}"
  if [ -n "$rel" ] && [ -f "$rel/scripts/apos-mcp.mts" ] && [ -f "$rel/node_modules/tsx/dist/cli.mjs" ]; then
    root="$rel"
    APOS_VERSION="$(basename "$rel")"
  fi
fi
export APOS_VERSION
# Settings always come from the checkout. Not tsx's bin shim: it carries the
# absolute paths of the node_modules it was installed in.
run_tool() {
  script="$1"
  shift
  [ -f "$repo/.env.local" ] && set -- --env-file="$repo/.env.local" "$root/scripts/$script" "$@" || set -- "$root/scripts/$script" "$@"
  exec node "$root/node_modules/tsx/dist/cli.mjs" --tsconfig "$root/tsconfig.json" "$@"
}
