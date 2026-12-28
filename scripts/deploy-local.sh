#!/usr/bin/env bash
#
# apOS local CI + deploy.
#
# Run by the git hooks (see docs/RUNTIME.md, "Shipping a change"), and by hand
# any time: `./scripts/deploy-local.sh` (gate + deploy) or
# `./scripts/deploy-local.sh --gate-only`.
#
#   GATE   (blocks the push if it fails): typecheck, build.
#   DEPLOY (best-effort, never blocks):   migrate DB, restart worker + web,
#                                         health-check — so the running app on
#                                         this Mac matches what you just shipped.
#
# Neither mode builds into the folder the live web server serves: --gate-only
# builds into .next-gate; a deploy builds into the spare slot (.next-a/.next-b,
# see ship-lib.sh) and makes it live only after the build succeeds.
#
set -o pipefail
# Append, never prepend: a caller's PATH wins (the hook test stubs launchctl/pnpm).
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

GATE_ONLY=0
[ "${1:-}" = "--gate-only" ] && GATE_ONLY=1

ROOT="$(git rev-parse --show-toplevel)" || exit 1
cd "$ROOT" || exit 1
UID_NUM="$(id -u)"
# shellcheck source=ship-lib.sh
. "$ROOT/scripts/ship-lib.sh"

step() { printf "\n\033[1;36m▸ %s\033[0m\n" "$*"; }
ok()   { printf "\033[1;32m  ✓ %s\033[0m\n" "$*"; }
warn() { printf "\033[1;33m  ! %s\033[0m\n" "$*"; }
die()  { printf "\n\033[1;31m✗ %s — push aborted\033[0m\n" "$*"; exit 1; }

# ----------------------------- GATE (blocking) -----------------------------
# A worktree needs its own node_modules: Turbopack refuses a node_modules
# symlinked out of the project ("points out of the filesystem root").
if [ -L node_modules ] || [ ! -d node_modules ]; then
  die "this checkout has no node_modules of its own — run ./scripts/worktree-setup.sh"
fi

step "Typecheck"
npx tsc --noEmit || die "typecheck failed"
ok "types clean"

step "Build"
if [ "$GATE_ONLY" = 1 ]; then
  AIOS_BUILD_DIR=.next-gate pnpm build || die "build failed"
  ok "build succeeded (.next-gate)"
  printf "\n\033[1;32m✓ Gate passed — nothing deployed (the live app is unchanged)\033[0m\n"
  exit 0
fi
SLOT="$(aios_spare_dist)"
AIOS_BUILD_DIR="$SLOT" pnpm build || die "build failed (the live build is unchanged)"
aios_set_live_dist "$SLOT" || die "build left no $SLOT/BUILD_ID (the live build is unchanged)"
ok "build succeeded ($SLOT is live from the next web start)"

# --------------------------- DEPLOY (best-effort) --------------------------
step "Apply DB migrations"
migrated=""
if [ -f .env.local ]; then
  DBURL="$(grep -m1 '^DATABASE_URL' .env.local | cut -d= -f2- | tr -d '"')"
  if DATABASE_URL="$DBURL" pnpm db:migrate; then ok "migrations applied"; migrated=1
  else warn "migrate failed (is OrbStack/Postgres up?) — the app may need it"; fi
else
  warn ".env.local not found — skipped migrations"
fi

# Agents run a copy of the committed code, not this folder (see release-tools.sh).
# After the migrations: the new code may need them, and is checked against them.
step "Release the agent tools (MCP server and scripts/apos.sh)"
if [ -z "$migrated" ]; then warn "skipped, because the migrations did not run — agents keep the previous release"
elif said="$(scripts/release-tools.sh 2>&1)"; then ok "$said"
else warn "$said"; fi

step "Restart services"
launchctl kickstart -k "gui/$UID_NUM/com.aios.worker" >/dev/null 2>&1 && ok "worker restarted" || warn "worker restart failed"
launchctl kickstart -k "gui/$UID_NUM/com.aios.web"    >/dev/null 2>&1 && ok "web restarted"    || warn "web restart failed"

step "Health check"
up=""
for _ in $(seq 1 60); do
  if curl -sf -o /dev/null http://localhost:3777/; then up=1; break; fi
  sleep 0.5
done
[ -n "$up" ] && ok "web serving on http://localhost:3777" \
             || warn "web not responding yet — see ~/Library/Logs/aios-web.log"

if tail -n 40 ~/Library/Logs/aios-worker.log 2>/dev/null | grep -q "ready —"; then
  ok "worker ready"
else
  warn "worker 'ready' not seen yet — see ~/Library/Logs/aios-worker.log"
fi

printf "\n\033[1;32m✓ Local deploy complete — http://localhost:3777\033[0m\n"
