#!/usr/bin/env bash
# Log in to a container registry, retrying a transient failure so one network blip does not fail the whole run.
#   DOCKER_LOGIN_REGISTRY   registry host, e.g. ghcr.io or docker.io (empty for Docker Hub's default index)
#   DOCKER_LOGIN_USERNAME   account to log in as
#   DOCKER_LOGIN_PASSWORD   the token; passed to docker on stdin, never as an argument (so it does not show in ps)
#
# Replaces docker/login-action@v3, whose single token fetch failed with an EOF from ghcr.io on 2 Dec 2026 (BOS-3366) and
# failed the whole "Publish images" run on a commit that changed nothing. Docker's login reads the token from the registry's
# token service, so a bad minute there is retried here instead of ending the job. A genuine refusal (bad credentials, a
# token without access: 401/403, "unauthorized", "denied") fails on the first try with docker's own error (BOS-4141):
# retrying it only delayed the failure by minutes. Transient means the one shared list in retry-external.sh (HTTP 429
# or 5xx, a timeout, an EOF or dropped connection, ghcr.io's authzd/circuit breaker).
#
# Up to 5 tries, 5 s apart, then a longer round: 30 then 60 s pauses, 6 tries each. DOCKER_LOGIN_DELAY is the short pause
# between tries in a burst; DOCKER_LOGIN_PAUSE scales the long pauses (tests set both to 0). Idempotent; safe to run twice
# for the same registry.
set -euo pipefail

registry="${DOCKER_LOGIN_REGISTRY:-}"
username="${DOCKER_LOGIN_USERNAME:?DOCKER_LOGIN_USERNAME is required}"
password="${DOCKER_LOGIN_PASSWORD:?DOCKER_LOGIN_PASSWORD is required}"

errlog="$(mktemp)"
trap 'rm -f "$errlog"' EXIT

# One login; docker's error goes to $errlog (and is shown after), never the token, which only goes over stdin.
attempt() {
  local rc=0
  if [[ -n $registry ]]; then
    docker login "$registry" --username "$username" --password-stdin <<<"$password" 2>"$errlog" || rc=$?
  else
    docker login --username "$username" --password-stdin <<<"$password" 2>"$errlog" || rc=$?
  fi
  cat "$errlog" >&2
  return "$rc"
}

# try_burst <tries> <seconds between>: return 0 on the first success, 1 when a transient fault outlasts the tries,
# 2 when the registry refused the login (it will not heal).
try_burst() {
  local tries="$1" delay="$2" i
  for ((i = 1; i <= tries; i++)); do
    attempt && return 0
    if ! "$(dirname "${BASH_SOURCE[0]}")/retry-external.sh" --is-transient "$errlog"; then
      echo "docker-login.sh: login to ${registry:-Docker Hub} was refused, not a transient fault; not retrying" >&2
      return 2
    fi
    echo "docker-login.sh: login to ${registry:-Docker Hub} failed (try $i/$tries); waiting ${delay}s" >&2
    sleep "$delay"
  done
  return 1
}

delay="${DOCKER_LOGIN_DELAY:-5}"
pause="${DOCKER_LOGIN_PAUSE:-30}"
rc=0
try_burst 5 "$delay" || rc=$?
[[ $rc == 0 ]] && { echo "docker-login.sh: logged in to ${registry:-Docker Hub}"; exit 0; }
[[ $rc == 2 ]] && exit 1
sleep $((pause))
rc=0
try_burst 6 "$delay" || rc=$?
[[ $rc == 0 ]] && { echo "docker-login.sh: logged in to ${registry:-Docker Hub}"; exit 0; }
[[ $rc == 2 ]] && exit 1
sleep $((pause * 2))
rc=0
try_burst 6 "$delay" || rc=$?
[[ $rc == 0 ]] && { echo "docker-login.sh: logged in to ${registry:-Docker Hub}"; exit 0; }
[[ $rc == 2 ]] && exit 1
echo "docker-login.sh: could not log in to ${registry:-Docker Hub} after every retry" >&2
exit 1
