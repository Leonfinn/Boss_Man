#!/usr/bin/env bash
# Lists, and with --yes removes, Docker's orphaned ANONYMOUS volumes (BOS-2926): the ones no container uses, whose name is
# the 64-character hex id Docker gives an unnamed volume. Named volumes (the database, the Claude pack, company data) never
# match, and a volume any container (running or stopped) still uses is never listed, so this can't take data a stack needs.
# Safe to run twice. Works on any Docker host.
#   scripts/prune-orphan-volumes.sh         list what would go, with the count; removes nothing
#   scripts/prune-orphan-volumes.sh --yes   remove them
set -euo pipefail

mode=list
case "${1:-}" in
  "") ;;
  --yes) mode=remove ;;
  *) echo "Usage: $0 [--yes]" >&2; exit 2 ;;
esac
command -v docker >/dev/null 2>&1 || { echo "prune-orphan-volumes: docker is not installed here" >&2; exit 3; }

# dangling=true: no container (even a stopped one) uses it. The name test keeps named volumes out.
unused="$(docker volume ls -q -f dangling=true)" || { echo "prune-orphan-volumes: could not list volumes (is the Docker daemon reachable?)" >&2; exit 3; }
mapfile -t orphans < <(printf '%s\n' "$unused" | grep -E '^[0-9a-f]{64}$' || true)
echo "prune-orphan-volumes: ${#orphans[@]} unused anonymous volume(s)"
[ "${#orphans[@]}" -gt 0 ] || exit 0

if [ "$mode" = list ]; then
  echo "Nothing was removed. To remove them: $0 --yes"
  exit 0
fi

removed=0
for v in "${orphans[@]}"; do
  # A volume taken since the listing makes docker refuse; that is the safe outcome, so skip it.
  if docker volume rm "$v" >/dev/null 2>&1; then removed=$((removed + 1)); fi
done
echo "prune-orphan-volumes: removed $removed of ${#orphans[@]}"
