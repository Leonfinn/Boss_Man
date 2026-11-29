#!/usr/bin/env bash
# BOS-2924, BOS-3054: trims Docker build cache so it stops growing for ever (a host reached 91 GB, later 50 GB).
# Called after a successful image build by deploy.sh, rebuild-live.sh, host-deployer.sh and update-runner.sh. Works on any
# Docker host: it names no path and asks Docker itself. It only touches build cache; images, containers and volumes are
# never touched. Two steps, each safe to run twice (a second run finds nothing left to remove):
#   1. by age: cache not used in the last N hours goes, so the next build is still quick.
#   2. by size: whatever is left is trimmed to a cap, oldest-used first. This catches a busy host whose cache is all
#      younger than the age (50 GB of it, built within the week).
#
#   BOSSMAN_BUILD_CACHE_KEEP_HOURS   age to keep, in hours (default 168 = 7 days); 0 or "off" switches the age step off
#   BOSSMAN_BUILD_CACHE_MAX_GB       size cap, in whole GB (default 20); 0 or "off" switches the size step off
#
# Never fails the caller: a prune is housekeeping, and a deploy must not stop because of it. Always exits 0.
hours="${BOSSMAN_BUILD_CACHE_KEEP_HOURS:-168}"
maxgb="${BOSSMAN_BUILD_CACHE_MAX_GB:-20}"
command -v docker >/dev/null 2>&1 || { echo "build cache prune: skipped, no docker command"; exit 0; }

case "$hours" in
  0 | off | OFF | no) echo "build cache prune: age step off (BOSSMAN_BUILD_CACHE_KEEP_HOURS=$hours)" ;;
  '' | *[!0-9]*) echo "build cache prune: age step skipped, BOSSMAN_BUILD_CACHE_KEEP_HOURS must be a whole number of hours (got '$hours')" >&2 ;;
  *)
    if out="$(docker builder prune --force --filter "until=${hours}h" 2>&1)"; then
      echo "build cache prune: removed cache older than ${hours}h. $(printf '%s\n' "$out" | tail -n 1)"
    else
      echo "build cache prune: failed (ignored): $(printf '%s\n' "$out" | tail -n 1)" >&2
    fi
    ;;
esac

case "$maxgb" in
  0 | off | OFF | no) echo "build cache prune: size step off (BOSSMAN_BUILD_CACHE_MAX_GB=$maxgb)" ;;
  '' | *[!0-9]*) echo "build cache prune: size step skipped, BOSSMAN_BUILD_CACHE_MAX_GB must be a whole number of GB (got '$maxgb')" >&2 ;;
  *)
    if out="$(docker builder prune --force --keep-storage "${maxgb}GB" 2>&1)"; then
      echo "build cache prune: trimmed cache to ${maxgb}GB. $(printf '%s\n' "$out" | tail -n 1)"
    else
      echo "build cache prune: size trim failed (ignored): $(printf '%s\n' "$out" | tail -n 1)" >&2
    fi
    ;;
esac
exit 0
