#!/usr/bin/env bash
# Make this machine's Docker daemon pull Docker Hub images through a mirror (mirror.gcr.io) instead of straight from
# Docker Hub. For CI jobs on GitHub's runners (BOS-4344).
#
# Why: on 16 Dec 2026 every Docker Hub pull on GitHub's runners failed for over an hour (runs 49900998250,
# 49901682859, 49903252600: server, launcher and check-worker image builds, the Tailscale test and the Postgres service),
# while Docker Hub answered normally everywhere else and its status page showed no incident. A retry of 2.5 minutes
# (scripts/pull-buildkit.sh) cannot outlast a fault that long, so the pulls go to Google's public mirror of Docker Hub.
#
# What it does: adds the mirror to `registry-mirrors` in the daemon's config (keeping every other setting), restarts the
# daemon once, waits for it to answer and checks it lists the mirror. After that `docker pull`, `docker run`,
# `docker compose` and `docker build` base images ask the mirror first. The daemon falls back to Docker Hub itself
# when the mirror does not have an image or is down, so the pinned tags and digests do not change. The mirror serves
# the same content by digest; it never changes what an image is.
#
# Run it once, early in a job, before any container is started: restarting the daemon stops running containers (a job
# `services:` container is one, so those jobs name the image through mirror.gcr.io in the workflow instead).
# Idempotent: when the daemon already lists the mirror it does nothing. BuildKit in a `docker-container` builder
# (docker/setup-buildx-action) does not read the daemon's mirrors: those workflows pass the same mirror in
# `buildkitd-config-inline`.
#
# Settings (tests set them): DOCKER_MIRROR (default https://mirror.gcr.io), DOCKER_DAEMON_JSON (default
# /etc/docker/daemon.json), DOCKER_MIRROR_SUDO (default "sudo", or nothing when run as root),
# DOCKER_MIRROR_RESTART (default "systemctl restart docker"), DOCKER_MIRROR_WAIT (seconds to wait for the daemon, 60).
set -euo pipefail

mirror="${DOCKER_MIRROR:-https://mirror.gcr.io}"
conf="${DOCKER_DAEMON_JSON:-/etc/docker/daemon.json}"
wait_s="${DOCKER_MIRROR_WAIT:-60}"
default_priv="sudo"
[[ "$(id -u)" == 0 ]] && default_priv=""
read -r -a priv <<<"${DOCKER_MIRROR_SUDO-$default_priv}"
read -r -a restart <<<"${DOCKER_MIRROR_RESTART:-systemctl restart docker}"
host="${mirror#*://}"

command -v jq >/dev/null || { echo "use-docker-mirror.sh: jq is required" >&2; exit 69; }
command -v docker >/dev/null || { echo "use-docker-mirror.sh: docker is required" >&2; exit 69; }

# does the running daemon list the mirror? Docker prints it with a trailing slash.
active() {
  # Read first, then match: under pipefail, grep -q quitting early can SIGPIPE the docker call and fail the pipe.
  local out
  out="$(docker info --format '{{json .RegistryConfig.Mirrors}}' 2>/dev/null)" || return 1
  grep -qF "$host" <<<"$out"
}

if active; then
  echo "use-docker-mirror.sh: the daemon already pulls through ${mirror}"
  exit 0
fi

# Read the config with the same privilege it is written with (a root-only 0600 daemon.json is read, not mistaken for empty).
current='{}'
if "${priv[@]}" test -s "$conf"; then current="$("${priv[@]}" cat "$conf")"; fi
updated="$(jq --arg m "$mirror" '.["registry-mirrors"] = (if ((.["registry-mirrors"] // []) | index($m)) then .["registry-mirrors"] else [$m] + (.["registry-mirrors"] // []) end)' <<<"$current")" ||
  { echo "use-docker-mirror.sh: ${conf} is not valid JSON; leaving it alone" >&2; exit 1; }

"${priv[@]}" mkdir -p "$(dirname "$conf")"
printf '%s\n' "$updated" | "${priv[@]}" tee "$conf" >/dev/null
"${priv[@]}" "${restart[@]}"

# Wait for the daemon, with a deadline.
for ((i = 0; i < wait_s; i++)); do
  docker info >/dev/null 2>&1 && break
  sleep 1
done
active || { echo "use-docker-mirror.sh: the daemon does not list ${mirror} after the restart" >&2; docker info --format '{{json .RegistryConfig.Mirrors}}' >&2 || true; exit 1; }
echo "use-docker-mirror.sh: the daemon now pulls through ${mirror}, falling back to Docker Hub"
