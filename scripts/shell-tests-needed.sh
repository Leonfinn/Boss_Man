#!/usr/bin/env bash
# Does this full merge check need ShellCheck and the shell tests (BOS-1939)? Exit 0 = yes, run them; exit 1 = no, skip them.
# The reason goes to stdout, one line. Only a merge check on a branch whose changed files can be listed and touch nothing the
# shell tests read skips them; anything else (a hand run, main, CHECK_ALL_FORCE, an empty or failed diff) runs them as before.
# GitHub CI runs scripts/test-shell.sh on every branch and on main, so a skip here loses no coverage before main.
# BASE (default origin/main) is the branch to compare with, as in scripts/check-quick.sh. Tests stub nothing: they use a temp repo.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || { echo "run: cannot enter the repo"; exit 0; }

# What the shell tests and ShellCheck read. Found by reading every tracked *.test.sh (scripts/, apps/netguard/, skills/penpot/):
# each runs the script beside it, and the real repo paths it reads are deploy/*.yml and deploy/caddy, .github/workflows/*,
# docker-compose*.yml, Dockerfiles, apps/netguard, skills/penpot and scripts/. Most other "apps/..." and "packages/..." names in them
# are fixtures built in a temp repo. check-all.test.sh fails when a path a test names is not covered here. The list is generous on
# purpose: a wrong inclusion costs about 6 minutes, a wrong exclusion hides a failure until GitHub CI. ShellCheck runs on every
# tracked *.sh, so any *.sh anywhere is in the list too.
needed_path() {
  case "$1" in
    *.sh) return 0 ;;
    scripts/* | deploy/* | apps/runner/* | apps/updater/* | apps/netguard/* | skills/penpot/* | .github/workflows/*) return 0 ;;
    docker-compose*.yml | */docker-compose*.yml) return 0 ;;
    Dockerfile* | */Dockerfile*) return 0 ;;
    .dockerignore) return 0 ;; # scripts/host-deployer.test.sh checks it IS a hand-apply path and excludes .env
    package.json | pnpm-lock.yaml | pnpm-workspace.yaml) return 0 ;;
    docs/35-install-from-images.md) return 0 ;; # scripts/install-images.test.sh checks the guide exists
    docs/31-phone-notifications.md | docs/33-public-portal-cloudflare.md) return 0 ;; # scripts/install-images-script.test.sh runs their release lookup (BOS-4825)
    docs/00-first-time-install.md) return 0 ;; # scripts/install-images-script.test.sh checks it has no placeholder on an install-images.sh line (BOS-4137)
    docs/32-proxmox.md) return 0 ;; # scripts/install-images-script.test.sh checks it names the Nesting setting (BOS-3691)
    docs/06-install-truenas.md | docs/15-penpot.md | docs/23-updating.md | docs/29-tune-and-troubleshoot.md) return 0 ;; # scripts/host-deployer-backup-modes.test.sh checks their manual backup and lock-down commands (BOS-4367)
    apps/site/src/guides/install-on-*.md) return 0 ;; # scripts/install-images-script.test.sh checks the Linux, Proxmox and TrueNAS guides (BOS-3691)
    apps/site/src/guides/_shared/install/*) return 0 ;; # scripts/install-images.test.sh checks their compose commands and removal steps (BOS-3067)
    apps/site/src/guides/updates-and-backups.md) return 0 ;; # scripts/update-by-hand-guide.test.sh runs its update-by-hand block (BOS-4805)
    apps/site/scripts/build.mjs) return 0 ;; # scripts/release-pick.test.sh checks the notes match its "Built from source" box
    apps/launcher/src/launcher.ts) return 0 ;; # scripts/install-images.test.sh checks its guard-missing compose command
    CHANGELOG.md) return 0 ;; # scripts/changelog-label.test.sh reads the real changelog's label rules
    docs/21-move-to-new-host.md | apps/server/src/services/moved-away.ts) return 0 ;; # scripts/move-guide-commands.test.sh runs the guide's commands and checks the key the server reads
    apps/site/src/guides/install-boss-man.md | apps/site/src/guides/troubleshooting.md | apps/web/src/pages/Auth.tsx | apps/server/src/reset-password.ts) return 0 ;; # scripts/reset-password-command.test.sh & install-test-workflow.test.sh (BOS-4985)
  esac
  return 1
}

if [ "${1:-}" = "--path" ]; then needed_path "${2:-}"; exit; fi

if [ -n "${CHECK_ALL_FORCE:-}" ]; then echo "run: CHECK_ALL_FORCE is set"; exit 0; fi
if [ -z "${BOSSMAN_MERGE_CHECK:-}" ]; then echo "run: not a merge check run"; exit 0; fi
branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" || { echo "run: cannot read the branch"; exit 0; }
case "$branch" in main | master) echo "run: this is $branch"; exit 0 ;; esac
base="${BASE:-origin/main}"
changed="$(git diff --name-only "$base"...HEAD 2>/dev/null)" || { echo "run: cannot list the changed files against $base"; exit 0; }
[ -n "$changed" ] || { echo "run: no changed files against $base"; exit 0; }
while IFS= read -r f; do
  if needed_path "$f"; then echo "run: $f changed"; exit 0; fi
done <<<"$changed"
echo "skip: no file the shell tests read changed"
exit 1
