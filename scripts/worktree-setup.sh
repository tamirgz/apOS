#!/usr/bin/env bash
#
# Make a git worktree of apOS buildable: give it its own node_modules.
#
#   git worktree add ~/.aios/worktrees/<name> -b <branch> main
#   cd ~/.aios/worktrees/<name> && ./scripts/worktree-setup.sh
#
# A node_modules symlinked to the main checkout's does NOT work: Turbopack
# refuses it ("Symlink [project]/node_modules is invalid, it points out of the
# filesystem root") and `pnpm build` fails. pnpm hardlinks from its store, so a
# real install takes ~30s and little extra disk. No .env.local is needed — the
# build and typecheck never touch the DB.
#
set -euo pipefail
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"
# shellcheck source=ship-lib.sh
. "$ROOT/scripts/ship-lib.sh"
if aios_is_live_checkout; then
  echo "✗ this is the live checkout (the services run it) — worktree-setup is for worktrees" >&2
  exit 1
fi
if [ -L node_modules ]; then
  echo "▸ removing the node_modules symlink ($(readlink node_modules))"
  rm node_modules
fi
pnpm install --frozen-lockfile --prefer-offline
echo "✓ worktree ready — \`git push\` from here gates (typecheck + build) and never deploys"
