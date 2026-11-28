#!/usr/bin/env bash
# BOS-2925: removes old dangling Docker images (untagged leftovers of earlier builds) after an update or runner rebuild has
# finished, so they stop piling up (a host held about 130 of them, 14.6 GB). Called after the swap by deploy.sh,
# rebuild-live.sh, host-deployer.sh and update-runner.sh. Works on any Docker host: it names no path and asks Docker itself.
#
# What stays, by Docker's own rules for `docker image prune` without --all:
#   - every tagged image, so boss-man-runner:current and :previous (and the netguard pair), and the images of other stacks;
#   - every image a container uses, running or stopped, so the colour the host deployer keeps as a standby keeps its image;
#   - any untagged image younger than the keep age, so a build finished a moment ago is never touched.
# Shared host: there is no label filter, so old untagged images that no container uses are removed whoever built them, other
# stacks' included. They are unused leftovers, so nothing running is affected; set BOSSMAN_IMAGE_KEEP_HOURS=off to opt out.
# Image installs (apps/updater) prune through the Docker API instead, after a finished swap (same rules, same 72 h).
# Containers, volumes, networks and build cache are never touched (build cache has its own script, prune-build-cache.sh).
#
#   BOSSMAN_IMAGE_KEEP_HOURS   age to keep, in hours (default 72 = 3 days); 0 or "off" switches pruning off
#
# Never fails the caller: a prune is housekeeping, and a deploy must not stop because of it. Always exits 0.
hours="${BOSSMAN_IMAGE_KEEP_HOURS:-72}"
case "$hours" in
  0 | off | OFF | no) echo "image prune: off (BOSSMAN_IMAGE_KEEP_HOURS=$hours)"; exit 0 ;;
  '' | *[!0-9]*) echo "image prune: skipped, BOSSMAN_IMAGE_KEEP_HOURS must be a whole number of hours (got '$hours')" >&2; exit 0 ;;
esac
command -v docker >/dev/null 2>&1 || { echo "image prune: skipped, no docker command"; exit 0; }
if out="$(docker image prune --force --filter "until=${hours}h" 2>&1)"; then
  echo "image prune: removed untagged images older than ${hours}h. $(printf '%s\n' "$out" | tail -n 1)"
else
  echo "image prune: failed (ignored): $(printf '%s\n' "$out" | tail -n 1)" >&2
fi
exit 0
