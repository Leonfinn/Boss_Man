#!/usr/bin/env bash
# The "This host" report (BOS-2890): writes the deployer's outbox/host.json, which Boss Man reads to know what this
# host really looks like (its name, how its folders are owned, the repo's access, the add-ons, the containers, memory).
# It used to be written by scripts/host-deployer.sh itself, which runs as root, so every fix to this report changed a
# script that runs as root and made about three updates in four say "this changes scripts that run as administrator".
# Now the report is an ordinary script: it never runs as root and is deployed and updated like any other app file.
#
#   host-report.sh            write outbox/host.json once
#   host-report.sh --dry-run  say what would be written; change nothing
#
# Settings, in this order: the environment, then the deployer folder's host.conf (BOSSMAN_DEPLOYER), then the
# checkout's .env (REPO, BOSSMAN_BACKUP_DIR, BOSSMAN_DATA). Those are the same files the deployer reads, so the
# report reads the same folders a deploy uses. Nothing here reads a key, token or the contents of .env.
# host.conf is root-owned (mode 600), so the deployer's own run as the checkout's owner cannot read it: that is
# passed over with one warning line, never an error, and the settings the report needs arrive in the environment
# the deployer hands over instead. The report always gets written.
#
# BOS-2890: the deployer runs this as the checkout's owner (never as root) with a short environment: PATH,
# BOSSMAN_DEPLOYER, BOSSMAN_REPORT_LOG (its log, where one warning line goes), BOSSMAN_REPORT_STATE, BOSSMAN_REPORT_OUTBOX,
# BOSSMAN_REPORT_DEPLOYER_SHA (the sha of the deployer copy that runs, which this reports as deployer.scriptSha) and
# BOSSMAN_REPORT_ENV: one NUL-separated block of KEY=value holding the rest (REPO, the backup/data folders, the ports,
# and the facts root read for it). The reporter WRITES NOTHING except the one report: root opened its stdout, so it
# prints the report there to the file named by BOSSMAN_REPORT_OUT when that is set (the reporter's own private work
# folder, which root reads back), and writes outbox/host.json directly only when run by hand with no deployer.
#   - The repo probe and the docker reads need root (the state folder is root 700, the docker socket is root's), so
#     root does them and hands over `BOSSMAN_REPORT_PROBE` (ok|failed), `BOSSMAN_REPORT_PROBE_AT` and
#     `BOSSMAN_REPORT_DOCKER_DIR` (a root 700 folder of the exact text each `docker` call printed). With none of them
#     (run by hand) this probes and reads docker itself, as it always did, into its own temporary folder that it
#     removes; it never opens the deployer's state folder.
#   - On a checkout root owns, this runs as `nobody` and cannot open a private .env (BOS-3347), so root also hands over the
#     network guard's allow lines as `BOSSMAN_REPORT_NETGUARD_ENV` (found) and `BOSSMAN_REPORT_NETGUARD_LINES` (one
#     `BOSSMAN_NETGUARD_ALLOW=...` line per line in the file). They go through the same host:port filter as a file read here.
#   - It asks for no privilege and runs no deploy, build or check script.
# Run it by hand with:
#   bash scripts/host-report.sh
# By hand the sha is the checkout's host-deployer.sh when the user can read it (what that host would run), and the
# reporter's own file when not; empty only when neither can be read, which the server reads as "unknown", not "behind".
# A failure writes nothing and exits non-zero (the deployer logs it and goes on; a deploy is never held by it).
set -euo pipefail

DRY=0
for a in "$@"; do case $a in --dry-run) DRY=1 ;; *) echo "Usage: $0 [--dry-run]" >&2; exit 2 ;; esac; done

# The same git as the deployer uses: no hooks from a checkout agents' commits land in, and never a prompt.
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin # cron's PATH is minimal
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null GIT_TERMINAL_PROMPT=0

# The settings the deployer hands over: one NUL-separated block of KEY=value, so a value with a space or `:` in it (a
# COMPOSE_FILE list) round-trips. Only the keys it names are set, and the environment already had wins for none of
# them: the deployer built the block from what a deploy uses.
_report_env_keys=""
if [[ -n ${BOSSMAN_REPORT_ENV:-} ]]; then
  while IFS= read -r -d '' _kv; do
    case ${_kv%%=*} in
      REPO | BOSSMAN_BACKUP_DIR | BOSSMAN_DATA | DOCKER_HOST | NTFY_BASE_URL | REPO_PROBE_SECONDS | COMPOSE_FILE | \
        BOSSMAN_BIND | BOSSMAN_HOST_PORT | BOSSMAN_PORTAL_BIND | BOSSMAN_PORTAL_HOST_PORT | PENPOT_BIND | PENPOT_HOST_PORT | \
        NTFY_BIND | NTFY_HOST_PORT | BOSSMAN_REPORT_DOCKER_DIR | BOSSMAN_REPORT_PROBE | BOSSMAN_REPORT_PROBE_AT | \
        BOSSMAN_REPORT_PROBE_ENC | BOSSMAN_REPORT_HOLD_SIZE | BOSSMAN_REPORT_NETGUARD_ENV | BOSSMAN_REPORT_NETGUARD_LINES | \
        BOSSMAN_REPORT_BLUEGREEN | BOSSMAN_REPORT_LIVE_COLOUR | BOSSMAN_REPORT_LOG_SIZES | BOSSMAN_REPORT_PROJECT | BOSSMAN_REPORT_STACK | BOSSMAN_REPORT_PENPOT_CONFIGURED | BOSSMAN_REPORT_BACKUPS)
        export "${_kv%%=*}=${_kv#*=}"; _report_env_keys+=" ${_kv%%=*}" ;;
    esac
  done < <(printf '%s' "$BOSSMAN_REPORT_ENV" | base64 -d 2>/dev/null || true)
  unset BOSSMAN_REPORT_ENV
fi

# The deployer folder: BOSSMAN_DEPLOYER, else beside the install folder this copy sits in (a real install has the
# checkout in <install>/src and the deployer in <install>/deployer), the same rule as install-deployer.sh.
_here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
D="${BOSSMAN_DEPLOYER:-$_here/../../deployer}"
D="$(cd "$D" 2>/dev/null && pwd)" || { echo "host-report: no deployer folder at ${BOSSMAN_DEPLOYER:-$_here/../../deployer}." >&2; exit 1; }
REPO="${REPO:-$_here/..}" REPO="$(cd "$REPO" && pwd)"
# REPORT state/ folder: BOS-2890, the reporter no longer opens it. Root keeps the probe cache there and hands its
# result over as BOSSMAN_REPORT_PROBE; nothing here hands it a state folder, so there is no STATE of its own.
OUTBOX="${BOSSMAN_REPORT_OUTBOX:-$D/outbox}"
[[ -d $OUTBOX ]] || { echo "host-report: no outbox folder at $OUTBOX." >&2; exit 1; }
# BOS-2890: where the report goes. Outbox is root-owned (docs/09) and the deployer runs this as the checkout's owner,
# so it cannot write outbox/host.json there. The deployer names `-` and root opens the reporter's stdout to a file it
# owns, so the reporter writes no file of its own and root never reads a path this user controls; by hand, or with no
# deployer, the report goes to outbox/host.json. A path with a folder that isn't there is refused, so the report is
# never silently dropped.
REPORT_OUT="${BOSSMAN_REPORT_OUT:-$OUTBOX/host.json}"
if [[ $REPORT_OUT != - ]]; then [[ -d ${REPORT_OUT%/*} ]] || { echo "host-report: the folder for $REPORT_OUT does not exist." >&2; exit 1; }; fi
LOG="${BOSSMAN_REPORT_LOG:-$OUTBOX/host-report.log}"
CONF="$D/host.conf"
if [[ -e $CONF ]]; then
  # BOS-2890 review: host.conf is root-owned (docs/09), so the deployer's run as the checkout's owner cannot read it.
  # A file this user cannot read, or one that is not a plain file, is passed over with one warning line: its settings
  # are the deployer's, and it hands the reporter everything a report needs. Never an error, or a host with a
  # host.conf (a webhook, SOAK_SECONDS, STAGING_DIR) would lose its report after the first update.
  if [[ ! -L $CONF && -f $CONF && -r $CONF ]]; then
    # shellcheck disable=SC1090
    source "$CONF"
  else
    echo "host-report: $CONF is not a plain file this user can read; using the settings it was given." >&2
  fi
fi
if [[ -f "$REPO/.env" ]]; then
  # The keys this report is allowed to take from .env (never the rest: no secret is ever read here). A key the
  # deployer already handed over in BOSSMAN_REPORT_ENV is not read from .env: it is what a deploy uses.
  while IFS= read -r _l; do
    _k="${_l%%=*}"; _v="${_l#*=}"
    _k="${_k#"${_k%%[![:space:]]*}"}"; _k="${_k%"${_k##*[![:space:]]}"}"
    _k="${_k#export }"
    case $_k in REPO | BOSSMAN_BACKUP_DIR | BOSSMAN_DATA) [[ -n ${!_k:-} ]] || export "$_k=$_v" ;; esac
  done < <(grep -sE '^[[:space:]]*(export[[:space:]]+)?(REPO|BOSSMAN_BACKUP_DIR|BOSSMAN_DATA)[[:space:]]*=' "$REPO/.env" || true) # -s: a private .env (root-owned checkout, run as nobody) is not an error
fi
REPO="${REPO:-$_here/..}" REPO="$(cd "$REPO" 2>/dev/null && pwd)" || { echo "host-report: no checkout at $REPO." >&2; exit 1; }
# BOS-2890: this reporter never makes a folder of its own under the deployer's state folder (root 700, and the whole
# point is that it writes nothing). When run by hand with no docker facts handed over, the docker reads and the probe
# cache need a folder: one it makes and removes, under its own temporary area. Root's run passes its own.
_own_tmp=""
_report_cleanup() { [[ -z $_own_tmp ]] || rm -rf "$_own_tmp" 2>/dev/null || true; }
trap _report_cleanup EXIT
# BOS-2890: a by-hand run (nothing handed over) makes one private temporary folder for its probe cache and docker read
# files, under TMPDIR or /tmp, and removes it at the end. The deployer's run is handed every fact it needs and writes
# nothing but the report, so it makes none.
REPORT_NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
if [[ -z ${BOSSMAN_REPORT_DOCKER_DIR:-} || -z ${BOSSMAN_REPORT_PROBE:-} ]] && ! ((DRY)); then
  _own_tmp="$(mktemp -d "${TMPDIR:-/tmp}/host-report.XXXXXX" 2>/dev/null)" || _own_tmp=""
  [[ -n $_own_tmp ]] || { echo "host-report: could not make a temporary folder for the probe and docker facts." >&2; exit 1; }
fi
# BOS-990, BOS-2890: the deployer's sha goes in the facts, handed over by the deployer (the copy root runs, which may
# differ from the checkout's); this only stands in when it is run by hand, so there is a real value to compare.
[[ -n ${BOSSMAN_REPORT_DEPLOYER_SHA:-} ]] || BOSSMAN_REPORT_DEPLOYER_SHA="$(sha256sum "$REPO/scripts/host-deployer.sh" 2>/dev/null | cut -d' ' -f1)" || BOSSMAN_REPORT_DEPLOYER_SHA=""
[[ $BOSSMAN_REPORT_DEPLOYER_SHA =~ ^[0-9a-f]{64}$ ]] || BOSSMAN_REPORT_DEPLOYER_SHA="$(sha256sum "${BASH_SOURCE[0]}" 2>/dev/null | cut -d' ' -f1)" || BOSSMAN_REPORT_DEPLOYER_SHA=""
[[ $BOSSMAN_REPORT_DEPLOYER_SHA =~ ^[0-9a-f]{64}$ ]] || BOSSMAN_REPORT_DEPLOYER_SHA=""
export BOSSMAN_REPORT_DEPLOYER_SHA
# The report's own temporary files are made with this umask, so a run as another user still gives the moved host.json
# a readable mode (the chmod below sets 644), and never one only its writer could read.
umask 022

# The deployer hands over the repo probe's result (BOSSMAN_REPORT_PROBE) when it runs this as root. On a checkout root
# owns, root runs this as an unprivileged account that does not own it, and git refuses such a repo ("dubious
# ownership"), so the one read this makes of it (`remote get-url`, to say how origin is reached) would show "no origin".
# In that one case, and only then, name the checkout as safe: nothing here runs what the checkout's config names (the
# ssh command is used only when no probe was handed over, below), and a by-hand run never takes this branch.
if [[ -n ${BOSSMAN_REPORT_PROBE:-} ]]; then
  g() { (umask 022; git -c safe.directory="$REPO" -C "$REPO" "$@"); }
else
  g() { (umask 022; git -C "$REPO" "$@"); }
fi
jstr() {
  local s=$1
  s=${s//\\/\\\\}; s=${s//\"/\\\"}; s=${s//$'\n'/\\n}; s=${s//$'\r'/\\r}; s=${s//$'\t'/\\t}
  s=${s//[[:cntrl:]]/}
  printf '"%s"' "$s"
}
# The value of a top-level string, number or boolean field of a flat JSON text on stdin; empty when absent.
jfield() { # field
  local line
  line="$(LC_ALL=C tr -d '\n\r' | LC_ALL=C grep -oE "\"$1\"[[:space:]]*:[[:space:]]*(\"[^\"\\\\]*\"|true|false|-?[0-9]+)" | head -n 1)" || true
  line="${line#*:}"; line="${line#"${line%%[![:space:]]*}"}"
  case $line in true) echo True ;; false) echo False ;; \"*) line="${line#\"}"; printf '%s' "${line%\"}" ;; *) printf '%s' "$line" ;; esac
}
# Blue/green is on when COMPOSE_FILE (environment or .env) names the blue/green overlay; the live colour is what the
# proxy's include sends traffic to. Read only; anything unreadable means "not blue/green".
#
# BOS-3364: the deployer (root) hands over what it reads itself, `BOSSMAN_REPORT_BLUEGREEN=yes` and
# `BOSSMAN_REPORT_LIVE_COLOUR=blue|green`. A reporter that runs as `nobody` on a root-owned checkout cannot open a private
# .env, so without them it saw "not blue/green" and counted the idle colour (stopped by the swap) as a stopped container.
# Handed over, they are what the deployer uses; by hand (nothing handed over) the report reads the files as before.
bluegreen_enabled() {
  [[ ${BOSSMAN_REPORT_BLUEGREEN:-} == yes ]] && return 0
  local cf="${COMPOSE_FILE:-}"
  [[ -n $cf ]] || cf="$(grep -s '^COMPOSE_FILE=' "$REPO/.env" | tail -1 | cut -d= -f2- || true)"
  case $cf in *truenas-bluegreen* | *tailscale-bluegreen*) return 0 ;; esac
  return 1
}
live_colour() {
  if [[ ${BOSSMAN_REPORT_BLUEGREEN:-} == yes ]]; then
    case ${BOSSMAN_REPORT_LIVE_COLOUR:-} in blue | green) printf '%s\n' "$BOSSMAN_REPORT_LIVE_COLOUR"; return 0 ;; esac
  fi
  local f="$D/proxy/active.caddy"
  [[ -r $f ]] || return 0
  grep -oE 'server-(blue|green)' "$f" 2>/dev/null | head -n 1 | sed 's/^server-//' || true
}

# ---------------------------------------------------------------------------------------------------
# The facts (BOS-427, BOS-541, BOS-419). This file is the ONLY place they are built (BOS-2890): the deployer keeps
# none of this code, so a fix to what the report says changes an app file and never a script that runs as root. The
# one thing shared with the deployer is the docker reads: root makes them (report_docker_facts) and records each under
# dk_key of its arguments, and docker_read below looks them up by the same key. scripts/host-report.test.sh checks
# that every read this file asks for is one root records, so a new read added here and not there fails the test.
# BOS-419 (DR-008, DR-023, DR-024): more allowlisted host facts, as a JSON fragment that starts with ", " so it can be
# appended to host.json. The report reads the same facts whether it runs for a tick or by hand. Every section is optional and a section that fails is left
# out, so an older server (which ignores unknown fields) and a host with no docker both still get a record. Nothing
# here reads a key, token, auth file or the contents of .env: only the keys on the PORT_KEYS list below, and only
# values that look like an address or a port. Everything it runs is fixed in this file; nothing comes from a
# request or from the server (BOS-2890: that is why it can run without root).
# $STATE is the deployer's state folder (given by the reporter as BOSSMAN_REPORT_STATE); $REPORT_NOW is the time
# the report is stamped with.
PORT_KEYS="BOSSMAN_BIND BOSSMAN_HOST_PORT BOSSMAN_PORTAL_BIND BOSSMAN_PORTAL_HOST_PORT PENPOT_BIND PENPOT_HOST_PORT NTFY_BIND NTFY_HOST_PORT"
REPO_PROBE_SECONDS="${REPO_PROBE_SECONDS:-3600}"
ADDON_SERVICES="tailscale:tailscale ntfy:ntfy penpot:penpot-frontend" # add-on name:Compose service label
have_docker() { command -v docker >/dev/null 2>&1; }
# BOS-2890: the docker reads are root's, done once per tick into files (report_docker_facts) and handed over as
# BOSSMAN_REPORT_DOCKER_DIR; this block only reads them back. Run by hand with none handed over, it does the reads
# itself. `docker_read` prints a handed-over read's text (empty when it failed or was not made).
# BOS-2890: the reporter cannot read the docker socket (it runs as the checkout's owner), so root runs each read the
# block makes and writes its output to a file named by the read's own arguments, and this prints that file back when it
# was handed over. By hand (no folder handed over) it runs docker, as this block always did.
docker_read() { # docker args...
  local key
  key="docker.$(printf '%s\0' "$@" | sha256sum | cut -c1-24)"
  if [[ -n ${BOSSMAN_REPORT_DOCKER_DIR:-} ]]; then
    [[ -f $BOSSMAN_REPORT_DOCKER_DIR/$key.txt ]] || return 0
    cat "$BOSSMAN_REPORT_DOCKER_DIR/$key.txt" 2>/dev/null || true
    return 0
  fi
  timeout 10 docker "$@" 2>/dev/null || true
}
# BOS-4485 review: like docker_read, but returns non-zero when the read failed, timed out or was never made. A
# successful empty read still returns 0 (root's dkr writes an empty file for it), so callers can tell "no containers"
# from "could not ask Docker". Use this where an empty answer must not be mistaken for a fact.
docker_read_ok() { # docker args...
  local key
  key="docker.$(printf '%s\0' "$@" | sha256sum | cut -c1-24)"
  if [[ -n ${BOSSMAN_REPORT_DOCKER_DIR:-} ]]; then
    [[ -f $BOSSMAN_REPORT_DOCKER_DIR/$key.txt ]] || return 1
    cat "$BOSSMAN_REPORT_DOCKER_DIR/$key.txt" 2>/dev/null || return 1
    return 0
  fi
  timeout 10 docker "$@" 2>/dev/null
}
dk_key() { printf 'docker.%s' "$(printf '%s\0' "$@" | sha256sum | cut -c1-24)"; }
# BOS-2919: docker reports sizes as text ("40.5GB", "512MB", "1.2kB", "12B"; reclaimable also carries "(38%)").
# Turn one such figure into whole bytes (each unit is 1024 of the one below, docker's own decimal-ish steps), or empty
# when it isn't a figure. Trailing " (38%)" is dropped. Used for `docker system df`'s Size and Reclaimable columns.
docker_size_bytes() { # "40.5GB (38%)" -> bytes
  local s=$1 unit num mult
  s="${s%% (*}"                                   # drop a trailing " (38%)"
  s="${s//[[:space:]]/}"
  [[ $s =~ ^([0-9]+([.][0-9]+)?)([A-Za-z]*)$ ]] || return 0
  num="${BASH_REMATCH[1]}" unit="${BASH_REMATCH[3]}"
  case $unit in
    "" | B) mult=1 ;;
    kB | KB | K) mult=1000 ;;
    KiB) mult=1024 ;;
    MB | M) mult=1000000 ;;
    MiB) mult=1048576 ;;
    GB | G) mult=1000000000 ;;
    GiB) mult=1073741824 ;;
    TB | T) mult=1000000000000 ;;
    TiB) mult=1099511627776 ;;
    *) return 0 ;;
  esac
  awk -v n="$num" -v m="$mult" 'BEGIN { printf "%.0f", n * m }'
}
# BOS-4108: docker's own memory and size figures ("72.3MiB / 7.9GiB", "10m", "1g") as whole bytes, with the same 1024
# steps docker_size_bytes uses, or empty when it isn't one. A docker log size word ("10m", "50m", "1g") has no byte
# suffix and means 1024 of the one below, like MiB/GiB, so it is read the same way.
docker_bytes() { # "72.3MiB" -> bytes
  local s=$1
  [[ $s =~ ^[0-9]+([.][0-9]+)?[mkgi]?$ ]] || { docker_size_bytes "$s"; return 0; }
  case $s in
    *k | *K) s="${s%?}KiB" ;;
    *m | *M) s="${s%?}MiB" ;;
    *g | *G) s="${s%?}GiB" ;;
    *i | *I) s="${s%?}iB" ;;
  esac
  docker_size_bytes "$s"
}
# BOS-4108: this install's own Compose project and stack, so the server can group its containers by part without
# mistaking another project's (Penpot, staging, an unrelated app) for this install's server or database. Root hands
# the live project over in BOSSMAN_REPORT_PROJECT (and the stack in BOSSMAN_REPORT_STACK); by hand this reads the
# checkout's .env and compose file, with the default stack's name as the last resort.
own_compose_project() {
  local p="${BOSSMAN_REPORT_PROJECT:-}"
  if [[ -z $p && -r $REPO/.env ]]; then p="$(grep -s '^COMPOSE_PROJECT_NAME=' "$REPO/.env" | tail -1 | cut -d= -f2- || true)"; fi
  if [[ -z $p && -r $REPO/docker-compose.yml ]]; then p="$(grep -sE '^name:[[:space:]]*[A-Za-z0-9_.-]+' "$REPO/docker-compose.yml" | head -n1 | sed -E 's/^name:[[:space:]]*//' || true)"; fi
  p="${p//\"/}"; p="${p//\'/}"; p="${p//[[:space:]]/}"
  [[ $p =~ ^[a-z0-9][a-z0-9_-]{0,63}$ ]] || p="boss-man"
  printf '%s' "$p"
}
own_compose_stack() {
  local s="${BOSSMAN_REPORT_STACK:-${BOSSMAN_STACK:-}}"
  if [[ -z $s && -r $REPO/.env ]]; then s="$(grep -s '^BOSSMAN_STACK=' "$REPO/.env" | tail -1 | cut -d= -f2- || true)"; fi
  s="${s//\"/}"; s="${s//\'/}"; s="${s//[[:space:]]/}"
  [[ $s =~ ^[a-z0-9][a-z0-9]{0,15}$ ]] || s=""
  printf '%s' "$s"
}
# BOS-4108: the per-container memory and log readings, so "what is using the memory" needs no owner card. One
# `docker stats --no-stream` (memory in use, for every container that is up), then a `docker inspect` per container for
# its configured memory limit, its log driver's own file and its configured size, the labels that say which project
# it belongs to, and root's size of that file (BOSSMAN_REPORT_LOG_SIZES), which the reporter may not open itself. Sets
# CONTAINER_READINGS (a JSON object of name -> {memoryBytes, memoryLimitBytes, logBytes, logLimitBytes, ...labels}).
# Every read goes through docker_read, so root records the same calls (report_docker_facts) and the reporter reads
# root's copy back; by hand it runs docker. A failed or timed-out stats read leaves the section out entirely rather
# than reporting every container as 0 bytes in use; when stats succeeds but one running container's figure is
# unreadable, that container's memoryBytes is left out (never shown as 0). Only a container known to be stopped reads 0.
container_facts() {
  CONTAINER_READINGS=""
  [[ -n ${BOSSMAN_REPORT_DOCKER_DIR:-} ]] || have_docker || return 0
  # Every container on the host, not only Compose services, launcher containers or install-labelled ones: a network
  # guard, a launcher helper and a container started outside Compose are listed too, so "Other containers" and the
  # total include them (BOS-4108 review). The labels come from this listing, so a failed inspect does not move this
  # install's own container into "Other containers". The listing is deduplicated by container name.
  local fmt_c='{{.ID}}\t{{.Names}}\t{{.State}}\t{{or (.Label "com.docker.compose.project") "-"}}\t{{or (.Label "com.docker.compose.service") "-"}}\t{{or (.Label "boss-man.stack") "-"}}\t{{or (.Label "boss-man.launcher") "-"}}\t{{or (.Label "com.bossman.install") "-"}}'
  local stats
  stats="$(docker_read ps -a --format "$fmt_c")" || stats=""
  local -a cids=() cnames=() cstates=() cprojects=() cservices=() cstacks=() claunchers=() cinstalls=()
  local cid cname cstate cproject cservice cstack clauncher cinstall seen=""
  while IFS=$'\t' read -r cid cname cstate cproject cservice cstack clauncher cinstall; do
    [[ $cid =~ ^[0-9a-f]+$ && ${#cid} -ge 6 && ${#cid} -le 64 ]] || continue
    [[ $cname =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || continue
    [[ " $seen " == *" $cname "* ]] && continue
    seen+=" $cname"
    cstate="${cstate//<no value>/}"; [[ $cstate =~ ^[a-z]+$ ]] || cstate=""
    cproject="${cproject//<no value>/}"; [[ $cproject == - ]] && cproject=""
    cservice="${cservice//<no value>/}"; [[ $cservice == - ]] && cservice=""
    cstack="${cstack//<no value>/}"; [[ $cstack == - ]] && cstack=""
    clauncher="${clauncher//<no value>/}"; [[ $clauncher == - ]] && clauncher=""
    cinstall="${cinstall//<no value>/}"; [[ $cinstall == - ]] && cinstall=""
    [[ $cproject =~ ^[a-z0-9][a-z0-9_.-]{0,100}$ ]] || cproject=""
    [[ $cservice =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$ ]] || cservice=""
    [[ $cstack =~ ^[a-z0-9][a-z0-9]{0,15}$ ]] || cstack=""
    [[ $cinstall =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$ ]] || cinstall=""
    [[ $clauncher == 1 ]] || clauncher=""
    cids+=("$cid"); cnames+=("$cname"); cstates+=("$cstate")
    cprojects+=("$cproject"); cservices+=("$cservice"); cstacks+=("$cstack")
    claunchers+=("$clauncher"); cinstalls+=("$cinstall")
  done < <(printf '%s\n' "$stats")
  ((${#cids[@]})) || return 0
  # `docker stats --no-stream` with one explicit --format (Jane's BOS-2890 condition). Only containers that are up are
  # in it; a stopped one holds no memory, so it reads as 0 in use (below). docker_read_ok tells a failed or timed-out
  # read from a successful one: with no stats reading at all, memory in use is unknown, so the whole section is left out.
  local -A mem_use=()
  if ! stats="$(docker_read_ok stats --no-stream --format '{{.ID}}\t{{.Name}}\t{{.MemUsage}}' "${cids[@]}")"; then return 0; fi
  local use i sid sname bytes
  while IFS=$'\t' read -r sid sname use; do
    [[ -n $sid && -n $use ]] || continue
    # "72.3MiB / 7.9GiB": memory in use, then the limit docker shows (the machine's total when none is configured, so the
    # real limit comes from inspect below). An unreadable figure ("-- / --") yields no bytes and is left out below.
    use="${use%%/*}"; use="${use//[[:space:]]/}"
    # The stats id may be short; match it back to the listing's full id.
    for i in "${!cids[@]}"; do
      [[ ${cids[$i]} == "$sid"* || $sid == "${cids[$i]}"* || ${cnames[$i]} == "$sname" ]] && { sid="${cids[$i]}"; break; }
    done
    bytes="$(docker_bytes "$use")"
    [[ $bytes =~ ^[0-9]+$ ]] && mem_use[$sid]="$bytes"
  done < <(printf '%s\n' "$stats")
  local out="" sep=""
  # The container's fields: its log file and driver, its configured memory limit, and the labels that place it in this
  # install or another project. The labels are checked below before they reach JSON.
  # shellcheck disable=SC2016 # Go template for docker, not shell expansion
  local inspect_fmt='{{.LogPath}}|{{.HostConfig.LogConfig.Type}}|{{index .HostConfig.LogConfig.Config "max-size"}}|{{.HostConfig.Memory}}|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{index .Config.Labels "boss-man.stack"}}|{{index .Config.Labels "boss-man.launcher"}}|{{index .Config.Labels "com.bossman.install"}}'
  local loginfo path _driver lsize log_bytes limit_bytes mem_raw rest mem_value mem_shown fsep
  for i in "${!cids[@]}"; do
    cid="${cids[$i]}" cname="${cnames[$i]}" cstate="${cstates[$i]}"
    cproject="${cprojects[$i]}" cservice="${cservices[$i]}" cstack="${cstacks[$i]}"
    clauncher="${claunchers[$i]}" cinstall="${cinstalls[$i]}"
    use="${mem_use[$cid]:-}"
    if [[ $use =~ ^[0-9]+$ ]]; then mem_value="$use" mem_shown=1
    elif [[ $cstate == exited || $cstate == created || $cstate == dead ]]; then mem_value=0 mem_shown=1
    else mem_value="" mem_shown=0
    fi
    # The container's configured memory limit, its log driver's own file and that driver's configured max-size (empty when
    # none is set), and the labels that place it. A driver with no LogPath (journald, syslog) keeps no file here, so its
    # log size is left out, never guessed at; HostConfig.Memory is 0 when no limit is configured (stats then shows the
    # host's total instead).
    loginfo="$(docker_read inspect -f "$inspect_fmt" "$cid")" || loginfo=""
    IFS='|' read -r path _driver lsize mem_raw rest <<<"$loginfo"
    [[ $path == '<no value>' ]] && path=""
    [[ $lsize == '<no value>' ]] && lsize=""
    [[ $mem_raw == '<no value>' ]] && mem_raw=""
    log_bytes=""
    if [[ -n $path && $path =~ ^/[A-Za-z0-9_./@+-]{1,400}$ ]]; then
      # Root stats the file and hands over one "<id> <bytes>" per line (the reporter may not open a root-owned path).
      log_bytes="$(printf '%s\n' "${BOSSMAN_REPORT_LOG_SIZES:-}" | sed -n "s/^$cid \([0-9][0-9]*\)$/\1/p" | head -n1)"
    fi
    [[ $log_bytes =~ ^[0-9]+$ ]] || log_bytes=""
    limit_bytes=""
    [[ -n $lsize ]] && limit_bytes="$(docker_bytes "$lsize")"
    [[ $limit_bytes =~ ^[0-9]+$ ]] || limit_bytes=""
    out+="$sep$(jstr "$cname"): {"
    fsep=""
    if [[ $mem_shown == 1 ]]; then out+="\"memoryBytes\": $mem_value"; fsep=", "; fi
    # No configured limit (0) is left out, so the panel can say "no limit" rather than a share of the host's total.
    [[ $mem_raw =~ ^[0-9]+$ && $mem_raw -gt 0 ]] && { out+="$fsep\"memoryLimitBytes\": $mem_raw"; fsep=", "; }
    [[ -n $log_bytes ]] && { out+="$fsep\"logBytes\": $log_bytes"; fsep=", "; }
    [[ -n $limit_bytes ]] && { out+="$fsep\"logLimitBytes\": $limit_bytes"; fsep=", "; }
    [[ -n $cproject ]] && { out+="$fsep\"project\": $(jstr "$cproject")"; fsep=", "; }
    [[ -n $cservice ]] && { out+="$fsep\"service\": $(jstr "$cservice")"; fsep=", "; }
    [[ -n $cstack ]] && { out+="$fsep\"stack\": $(jstr "$cstack")"; fsep=", "; }
    [[ -n $cinstall ]] && { out+="$fsep\"install\": $(jstr "$cinstall")"; fsep=", "; }
    [[ -n $clauncher ]] && { out+="$fsep\"launcher\": true"; fsep=", "; }
    out+="}"; sep=", "
  done
  CONTAINER_READINGS="{$out}"
  return 0
}
env_value() { # key: the value of KEY in the checkout's .env (environment first); only called for keys on PORT_KEYS
  local v="${!1:-}"
  [[ -n $v ]] || v="$(grep -s "^$1=" "$REPO/.env" | tail -1 | cut -d= -f2- || true)"
  v="${v%\"}"; v="${v#\"}"
  printf '%s' "$v"
}
# The sha256 of one file as 64 hex characters, or empty when it can't be read (BOS-990).
file_sha256() {
  local s
  [[ -r $1 ]] && s="$(sha256sum "$1" 2>/dev/null | cut -d' ' -f1)" || s=""
  [[ $s =~ ^[0-9a-f]{64}$ ]] && printf '%s' "$s"
  return 0
}
host_extra_facts() {
  local out="" sep=", "
  # --- repo access: how origin is reached and whether a read works. The URL itself is never reported (it can carry a token).
  local url kind="none" ohost="" creds=false probe="skipped" probed=""
  url="$(g remote get-url origin 2>/dev/null)" || url=""
  case $url in
    https://*) kind=https ;;
    http://*) kind=http ;;
    ssh://* | *@*:*) kind=ssh ;;
    "") kind=none ;;
    *) kind=other ;;
  esac
  if [[ $kind != none && $kind != other ]]; then
    ohost="${url#*://}"; [[ $url == *://* ]] || ohost="$url"
    [[ $ohost == *@* && ${ohost%%@*} != *[/]* ]] && { [[ $kind == https || $kind == http ]] && creds=true; ohost="${ohost#*@}"; }
    ohost="${ohost%%[/:]*}"
    [[ $ohost =~ ^[A-Za-z0-9_.-]{1,255}$ ]] || ohost=""
  fi
  local why=""
  if [[ -n ${BOSSMAN_REPORT_PROBE:-} ]]; then
    # BOS-2890: root read origin for us (state/ is root 700, so we cannot reach the cache) and handed over what it
    # found and, when it failed, why, already one secret-free line. Never re-probe here.
    probe="${BOSSMAN_REPORT_PROBE}" probed="${BOSSMAN_REPORT_PROBE_AT:-}" why="$(printf '%s' "${BOSSMAN_REPORT_PROBE_ENC:-}" | base64 -d 2>/dev/null || true)"
  elif [[ $kind != none && $kind != other ]]; then
    # A read over whatever origin uses: anonymous for https (no credential helper, no prompt), the host's own key for ssh
      # (BatchMode: never asks). Only ok/failed, when, and one redacted error line are kept (BOS-986).
      # BOS-986: ask for the ref a deploy actually needs (`refs/heads/main`), not `HEAD`. A read-only deploy key on
      # GitHub can refuse the `HEAD` symref while `refs/heads/main` reads fine, which made the probe say "failed" on a
      # host whose deploys all work. `HEAD` is kept as a fallback for a repo whose default branch is not main (the
      # deployer reads main itself, so a failed main read is only a probe failure when HEAD fails too).
      local errf rc=0 ok=0
      if [[ -n $_own_tmp ]]; then errf="$_own_tmp/repo-probe.err"; else errf="/dev/null"; fi
      : >"$errf" 2>/dev/null || true
      # BOS-1584: the probe must reach origin exactly as a deploy's `g fetch` does. Git ranks GIT_SSH_COMMAND above the
      # checkout's `core.sshCommand` (where the docs put the deploy key, `-i key -o IdentitiesOnly=yes`), so setting
      # GIT_SSH_COMMAND to a bare `ssh` dropped the key and said "Permission denied (publickey)" on a host whose
      # deploys work. Start from the command a deploy would use (the environment's, else the checkout's setting, else
      # `ssh`) and only add the no-prompt options; ssh keeps the first value of an option, so the key stays.
      local sshbase="${GIT_SSH_COMMAND:-}"
      [[ -n $sshbase ]] || sshbase="$(g config --get core.sshCommand 2>/dev/null || true)"
      [[ -n $sshbase ]] || sshbase="ssh"
      local probe_ssh="$sshbase -o BatchMode=yes -o ConnectTimeout=10"
      if (GIT_SSH_COMMAND="$probe_ssh" timeout 20 git -C "$REPO" ls-remote origin refs/heads/main >/dev/null 2>"$errf"); then ok=1; else rc=$?; fi
      if ((!ok)) && (GIT_SSH_COMMAND="$probe_ssh" timeout 20 git -C "$REPO" ls-remote origin HEAD >/dev/null 2>"$errf"); then ok=1; else ((ok)) || rc=$?; fi
      if ((ok)); then probe=ok; else probe=failed; fi
      probed="$REPORT_NOW" # BOS-2890: the reporter's clock (the same text the deployer's now() prints)
      # One short line saying which part failed, secret-free: drop anything that looks like a URL or a credential,
      # cut every token to 80 characters, and keep 200 characters in all.
      if [[ $probe == failed ]]; then
        local -a lines=()
        if [[ -s $errf ]]; then mapfile -t lines <"$errf"; fi
        ((${#lines[@]})) || lines=("git ls-remote exited with status $rc")
        # "ssh: Could not resolve hostname <host>: Name or service not known": the host is replaced, so a VPN-only
        # name can't leak, and the message after it stays (it says what to do).
        # Only substitute the host when there is one: an empty $ohost (a local-path origin) would make the sed
        # expression an empty regex, which GNU sed refuses.
        local sedh=""; [[ -n $ohost ]] && sedh="s#$ohost#<code host>#g; "
        why="$(printf '%s\n' "${lines[@]}" | grep -v '^[[:space:]]*$' | grep -v '^Warning:' | head -n 1 | cut -c1-200 \
          | sed -E "${sedh}s#[A-Za-z][A-Za-z0-9+.-]*://[^[:space:]]+#<address>#g; s/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/<user>@<host>/g; s/[A-Za-z0-9_-]{20,}/<key>/g" || true)"
        [[ -n $why ]] || why="git ls-remote exited with status $rc"
      fi
      # A by-hand run caches its own probe for the hour in the temporary folder it made; removed with it.
      if [[ -n $_own_tmp ]]; then
        printf '%s %s %s\n' "$probe" "$probed" "$(printf '%s' "$why" | base64 -w0 2>/dev/null || printf '%s' "$why" | base64 | tr -d '\n')" >"$_own_tmp/repo-probe" 2>/dev/null || true
      fi
    [[ $probe =~ ^(ok|failed)$ ]] || probe=failed
    [[ $probe == ok ]] && why=""
  fi
  out+="$sep\"repo\": {\"origin\": $(jstr "$kind"), \"originHost\": $(jstr "$ohost"), \"embeddedCredentials\": $creds, \"probe\": $(jstr "$probe"), \"probedAt\": $(jstr "$probed"), \"probeWhy\": $(jstr "$why")}"
  # --- folders and the compose setup
  local srcdir deployerdir installdir cf cfl="" cfsep="" cflseen="" f bg=false colour=""
  srcdir="$(cd "$REPO" 2>/dev/null && pwd)" || srcdir=""
  deployerdir="$(cd "$D" 2>/dev/null && pwd)" || deployerdir=""
  installdir="$(cd "$D/.." 2>/dev/null && pwd)" || installdir=""
  cf="${COMPOSE_FILE:-}"; [[ -n $cf ]] || cf="$(grep -s '^COMPOSE_FILE=' "$REPO/.env" | tail -1 | cut -d= -f2- || true)"
  cf="${cf%\"}"; cf="${cf#\"}"
  for f in ${cf//[:,]/ }; do
    [[ $f =~ ^[A-Za-z0-9_./-]{1,200}$ ]] || continue
    # BOS-986: one entry per file, in the order the owner wrote them. A file named twice (or the same file under
    # two spellings, e.g. deploy/tailscale.yml and ./deploy/tailscale.yml) would mount it twice; Compose errors on
    # that, so the panel showed duplicates on Docker01.
    f="${f#./}"; f="${f//\/.\//\/}"
    [[ " $cflseen " == *" $f "* ]] && continue
    cflseen+=" $f"; cfl+="$cfsep$(jstr "$f")"; cfsep=", "
  done
  if bluegreen_enabled; then bg=true; colour="$(live_colour 2>/dev/null)" || colour=""; fi
  out+="$sep\"paths\": {\"install\": $(jstr "$installdir"), \"src\": $(jstr "$srcdir"), \"deployer\": $(jstr "$deployerdir")}"
  out+="$sep\"compose\": {\"files\": [$cfl], \"bluegreen\": $bg, \"liveColour\": $(jstr "$colour"), \"project\": $(jstr "$(own_compose_project)"), \"stack\": $(jstr "$(own_compose_stack)")}"
  # --- DR-052: the .env file the stack starts with, so an owner card can name it ({{host.env.file}}) instead of
  # saying ".env". This deployer runs every compose command from $REPO with no --env-file, so Compose reads the .env
  # there; that file is reported only when it exists. The server never works it out from the src folder itself.
  local envfile=""
  [[ -n $srcdir && -f $srcdir/.env ]] && envfile="$srcdir/.env"
  [[ $envfile =~ ^/[A-Za-z0-9_./-]{1,300}$ ]] && out+="$sep\"env\": {\"file\": $(jstr "$envfile")}"
  # --- BOS-990: the fingerprint (sha256) of the script this deployer is running from, and of the copy in the checkout
  # (the version that is live). The server compares them: different means the host's copy needs the owner's copy step.
  # BOS-2890: scriptSha is the DEPLOYER's sha, handed over by it as BOSSMAN_REPORT_DEPLOYER_SHA (this block runs as
  # the reporter now, so it is never the reporter's own sha). Run by hand with no deployer, there is nothing to
  # compare with: empty, which the server reads as "unknown", not as "behind".
  out+="$sep\"deployer\": {\"scriptSha\": $(jstr "${BOSSMAN_REPORT_DEPLOYER_SHA:-}"), \"repoSha\": $(jstr "$(file_sha256 "$REPO/scripts/host-deployer.sh")")}"
  # --- BOS-4512: the commit the running launcher image was built from. The image carries it as the label
  # org.opencontainers.image.revision (set at build from BOSSMAN_COMMIT, and by the publish workflow), and a container made from
  # an image carries its labels. Only the boss-man project's launcher counts (the one update-runner.sh rebuilds), so a second
  # install's never does, nor the staging stack's (label boss-man.stack). Empty when no launcher is running or its image has no
  # label: the server then leaves a by-hand update's launcher step to the owner.
  local lstack lrev lcommit=""
  while read -r lstack lrev; do
    if [[ $lstack == - && $lrev =~ ^[0-9a-f]{40}$ ]]; then lcommit=$lrev; break; fi
  done <<<"$(docker_read ps --filter label=com.docker.compose.project=boss-man --filter label=com.docker.compose.service=launcher --format '{{or (.Label "boss-man.stack") "-"}} {{or (.Label "org.opencontainers.image.revision") "-"}}')"
  out+="$sep\"launcher\": {\"imageCommit\": $(jstr "$lcommit")}"
  # --- addresses and ports
  local addrs="" asep="" a n=0 ports="" psep="" k v
  while IFS= read -r a; do
    [[ $a =~ ^[0-9a-fA-F:.]{3,45}$ && $a != 127.* && $a != ::1 && $a != fe80:* ]] || continue
    ((n < 16)) || break; addrs+="$asep$(jstr "$a")"; asep=", "; n=$((n + 1))
  done < <(if command -v ip >/dev/null 2>&1; then ip -o addr show scope global 2>/dev/null | awk '{ sub("/.*", "", $4); print $4 }'; else hostname -I 2>/dev/null | tr ' ' '\n'; fi || true)
  for k in $PORT_KEYS; do
    v="$(env_value "$k")"; [[ $v =~ ^[A-Za-z0-9_.:-]{1,64}$ ]] || continue
    ports+="$psep$(jstr "$k"): $(jstr "$v")"; psep=", "
  done
  out+="$sep\"network\": {\"addresses\": [$addrs], \"ports\": {$ports}}"
  # --- the ntfy add-on's own address (NTFY_BASE_URL in .env): what the phone app must be pointed at. Only a plain https
  # address is reported (no login part, query or #), so nothing secret can ride along.
  local nbase
  nbase="$(env_value NTFY_BASE_URL)"; nbase="${nbase%/}"
  # The ntfy container's name (found by its Compose service label) is reported too, so the phone page can print a
  # `docker exec` command that fits this host. Only a plain container name is kept.
  local nparts="" ncont=""
  [[ $nbase =~ ^https://[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]{0,100})?$ ]] && nparts="\"baseUrl\": $(jstr "$nbase")"
  if [[ -n ${BOSSMAN_REPORT_DOCKER_DIR:-} ]] || have_docker; then
    ncont="$(docker_read ps --filter "label=com.docker.compose.service=ntfy" --format '{{.Names}}' | head -n1)" || ncont=""
    [[ $ncont =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || ncont=""
  fi
  [[ -n $ncont ]] && nparts+="${nparts:+, }\"container\": $(jstr "$ncont")"
  # Does the running ntfy container share a Docker network with a running Boss Man server container? The server
  # publishes to the name "ntfy", which only resolves on a shared network (under blue/green that needs
  # deploy/ntfy-bluegreen.yml). "running" alone does not prove the server can reach it. Reported only when both are
  # found; names of networks never leave this function.
  if [[ -n $ncont ]]; then
    local sids="" sid snets nnets reach=false n svcname
    # shellcheck disable=SC2016 # the braces are a Go template for docker, not shell expansion
    nnets="$(docker_read inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$ncont")" || nnets=""
    for svcname in server server-blue server-green; do # label filters are ANDed, so one call each
      sids+="$(docker_read ps --filter "label=com.docker.compose.service=$svcname" --format '{{.ID}}' || true) "
    done
    if [[ -n $nnets && -n $sids ]]; then
      for sid in $sids; do
        # shellcheck disable=SC2016 # Go template for docker
        snets="$(docker_read inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$sid")" || snets=""
        for n in $snets; do
          [[ " $nnets " == *" $n "* ]] && reach=true
        done
      done
      nparts+="${nparts:+, }\"serverReach\": $reach"
    fi
  fi
  # BOS-1589: after an ntfy restart a phone that does not reconnect gets no push. Two host facts make that visible:
  # when this ntfy container last started, and how many subscribers (open phone connections) it has right now.
  # Subscribers come from ntfy's own metrics, served on an in-container-only port (deploy/ntfy.yml), read with
  # `docker exec`; nothing is published. A count of 0 shortly after startedAt is a silent phone. Left out when unreadable.
  if [[ -n $ncont ]]; then
    local nstart nsubs
    # shellcheck disable=SC2016 # Go template for docker
    nstart="$(docker_read inspect -f '{{.State.StartedAt}}' "$ncont")" || nstart=""
    [[ $nstart =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$ ]] && nparts+="${nparts:+, }\"startedAt\": $(jstr "$nstart")"
    nsubs="$(docker_read exec "$ncont" wget -qO- http://localhost:9090/metrics </dev/null | sed -n 's/^ntfy_subscribers_total \([0-9][0-9]*\).*/\1/p' | head -n1)" || nsubs=""
    [[ $nsubs =~ ^[0-9]{1,9}$ ]] && nparts+="${nparts:+, }\"subscribers\": $nsubs"
  fi
  [[ -n $nparts ]] && out+="$sep\"ntfy\": {$nparts}"
  # --- BOS-1004: can this host seal a phone-login password? (openssl is what "Create phone login" needs)
  if command -v openssl >/dev/null 2>&1; then out+="$sep\"phoneLogin\": {\"openssl\": true}"; else out+="$sep\"phoneLogin\": {\"openssl\": false}"; fi
  # --- BOS-770: each BOSSMAN_NETGUARD_ALLOW line in .env, in file order, as its host:port entries only. Compose uses
  # only the last line, so two or more means an earlier list is silently ignored. Nothing else on the line is kept
  # (any token that isn't host:port is dropped), and no other key is read.
  local nlines="" nlsep="" nl tok toks tsep nc=0 envfound=false
  local -a ntoks
  # BOS-3347: on a checkout root owns this runs as `nobody`, which cannot open a private .env. Root then read the file itself
  # and handed over only the allow lines (BOSSMAN_REPORT_NETGUARD_ENV=found, BOSSMAN_REPORT_NETGUARD_LINES: one
  # `BOSSMAN_NETGUARD_ALLOW=...` line per line in the file); they go through the same host:port filter below, so the file and
  # every other key stay root's. With nothing handed over (an ordinary owner, or a by-hand run) the file is read here.
  if [[ ${BOSSMAN_REPORT_NETGUARD_ENV:-} == found ]]; then
    envfound=true
    netguard_source() { printf '%s\n' "${BOSSMAN_REPORT_NETGUARD_LINES:-}" | grep -E '^BOSSMAN_NETGUARD_ALLOW=' || true; }
  else
    [[ -r $REPO/.env ]] && envfound=true
    netguard_source() { grep -sE '^[[:space:]]*(export[[:space:]]+)?BOSSMAN_NETGUARD_ALLOW[[:space:]]*=' "$REPO/.env" || true; }
  fi
  while IFS= read -r nl; do
    ((nc < 16)) || break
    nl="${nl#*=}"; nl="${nl%%[[:space:]]#*}"; nl="${nl//[\"\']/}"
    IFS=$', \t' read -r -a ntoks <<<"$nl" || true
    toks="" tsep=""
    for tok in "${ntoks[@]}"; do [[ $tok =~ ^[A-Za-z0-9.-]{1,253}:[0-9]{1,5}$ ]] && { toks+="$tsep$(jstr "$tok")"; tsep=", "; }; done
    nlines+="${nlsep}[$toks]"; nlsep=", "; nc=$((nc + 1))
  done < <(netguard_source)
  out+="$sep\"netguardEnv\": {\"envFound\": $envfound, \"lines\": [$nlines]}"
  # --- memory, in kB, from /proc/meminfo
  local mt ma
  mt="$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo 2>/dev/null)" || mt=""
  ma="$(awk '/^MemAvailable:/ { print $2 }' /proc/meminfo 2>/dev/null)" || ma=""
  if [[ $mt =~ ^[0-9]+$ && $ma =~ ^[0-9]+$ ]]; then out+="$sep\"memory\": {\"totalKb\": $mt, \"availableKb\": $ma}"; fi
  # --- add-ons (DR-023): found by their Compose service label; only not_set_up | taken_down | stopped | needs_login | running
  # BOS-4485: `taken_down` is the deliberate case: Penpot was set up and then stopped on purpose (`docker compose down`,
  # keeping its volumes and settings), so no containers exist but any of its settings or Compose volumes remain. It is
  # not a warning. `stopped` stays the warning state for containers that exist (or a Tailscale login) but are not running,
  # such as a crashed, exited or killed add-on. `not_set_up` only when neither settings nor volumes exist (never installed).
  penpot_configured() {
    # Root reads the checkout's .env (which the reporter may not be able to open) and hands over only this yes/no fact.
    if [[ -n ${BOSSMAN_REPORT_PENPOT_CONFIGURED:-} ]]; then
      [[ $BOSSMAN_REPORT_PENPOT_CONFIGURED == yes ]] && return 0
      return 1
    fi
    [[ -n ${PENPOT_SECRET_KEY:-} || -n ${PENPOT_DB_PASSWORD:-} || -n ${PENPOT_BIND:-} || -n ${PENPOT_PUBLIC_URI:-} ]] && return 0
    [[ -r $REPO/.env ]] || return 1
    local l v
    while IFS= read -r l || [[ -n $l ]]; do
      if [[ $l =~ ^[[:space:]]*(export[[:space:]]+)?PENPOT_(SECRET_KEY|DB_PASSWORD|BIND|PUBLIC_URI)[[:space:]]*=(.*)$ ]]; then
        v="${BASH_REMATCH[3]}"
        v="${v#"${v%%[![:space:]]*}"}"; v="${v%"${v##*[![:space:]]}"}"
        v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"
        [[ -n $v ]] && return 0
      fi
    done <"$REPO/.env"
    return 1
  }
  penpot_volume_remains() {
    local v
    for v in penpot_postgres_v15 penpot_assets; do
      [[ -n "$(docker_read volume ls --filter "label=com.docker.compose.volume=$v" --format '{{.Name}}')" ]] && return 0
    done
    return 1
  }
  local pair name svc state ids ts ps_ok adds="" adsep=""
  for pair in $ADDON_SERVICES; do
    name="${pair%%:*}" svc="${pair#*:}" state=not_set_up
    if have_docker || [[ -n ${BOSSMAN_REPORT_DOCKER_DIR:-} ]]; then
      if ids="$(docker_read_ok ps -a --filter "label=com.docker.compose.service=$svc" --format '{{.ID}} {{.State}}')"; then ps_ok=true; else ps_ok=false; ids=""; fi
      if [[ -n $ids ]]; then
        if grep -q ' running$' <<<"$ids"; then state=running; else state=stopped; fi
      elif [[ $ps_ok == true && $name == penpot ]] && { penpot_configured || penpot_volume_remains; }; then
        # Only a successful empty read means no containers: a failed read stays not_set_up (a warning), never taken_down.
        state=taken_down
      fi
    fi
    if [[ $name == tailscale ]]; then
      ts=""
      if command -v tailscale >/dev/null 2>&1; then ts="$(timeout 10 tailscale status --json 2>/dev/null | jfield BackendState)" || ts=""
      elif [[ $state == running ]]; then
        ts="$(docker_read exec "$(head -n1 <<<"$ids" | cut -d' ' -f1)" tailscale status --json | jfield BackendState)" || ts=""
      fi
      case $ts in
        Running) state=running ;;
        NeedsLogin | NeedsMachineAuth) state=needs_login ;;
        Stopped | Starting) state=stopped ;;
      esac
    fi
    adds+="$adsep$(jstr "$name"): $(jstr "$state")"; adsep=", "
  done
  out+="$sep\"addons\": {$adds}"
  # --- BOS-2919: Docker's disk use from `docker system df`, so the disk-trend warning can name what grew (images,
  # build cache, local volumes, containers), not just Boss Man's workspaces. One read with an explicit --format (Jane's
  # BOS-2890 condition): one row per type, three tab-separated columns, so the text is the same on every Docker version.
  # Each figure is turned into bytes here. A failed or unreadable read leaves the section out and records why, like
  # repo.probeWhy; the rest of the report is untouched. Docker CLI only: no host paths, addresses or app names.
  local df dfwhy="" dftype dfsize dfrecl img_s="" img_r="" bc_s="" bc_r="" vol_s="" vol_r="" con_s="" con_r=""
  if [[ -n ${BOSSMAN_REPORT_DOCKER_DIR:-} ]] || have_docker; then
    df="$(docker_read system df --format '{{.Type}}\t{{.Size}}\t{{.Reclaimable}}')" || df=""
    while IFS=$'\t' read -r dftype dfsize dfrecl; do
      [[ -n $dftype ]] || continue
      local sb rb
      sb="$(docker_size_bytes "${dfsize:-0}")" rb="$(docker_size_bytes "${dfrecl:-0}")"
      [[ $sb =~ ^[0-9]+$ ]] || sb="" ; [[ $rb =~ ^[0-9]+$ ]] || rb=""
      [[ -n $sb ]] || continue
      case $dftype in
        Images) img_s=$sb img_r="${rb:-0}" ;;
        "Build Cache" | Build*) bc_s=$sb bc_r="${rb:-0}" ;;
        "Local Volumes" | Local*) vol_s=$sb vol_r="${rb:-0}" ;;
        Containers) con_s=$sb con_r="${rb:-0}" ;;
      esac
    done < <(printf '%s\n' "$df")
    [[ -n $img_s || -n $bc_s || -n $vol_s || -n $con_s ]] || dfwhy="docker system df reported nothing this report can read"
  else
    dfwhy="docker is not installed, so its disk use is not known"
  fi
  if [[ -n $dfwhy ]]; then
    out+="$sep\"docker\": {\"probeWhy\": $(jstr "$dfwhy")}"
  else
    local dparts=""
    [[ -n $img_s ]] && dparts+="\"images\": {\"size\": $img_s, \"reclaimable\": ${img_r:-0}}"
    [[ -n $bc_s ]] && dparts+="${dparts:+, }\"buildCache\": {\"size\": $bc_s, \"reclaimable\": ${bc_r:-0}}"
    [[ -n $vol_s ]] && dparts+="${dparts:+, }\"volumes\": {\"size\": $vol_s, \"reclaimable\": ${vol_r:-0}}"
    [[ -n $con_s ]] && dparts+="${dparts:+, }\"containers\": {\"size\": $con_s, \"reclaimable\": ${con_r:-0}}"
    out+="$sep\"docker\": {$dparts}"
  fi
  # --- BOS-4108: memory in use, memory limit, log size and log limit for each container (server, database, each runner,
  # anything else), so "what is using the memory" needs no owner card. The names are the host's own container names,
  # which the server shows and never puts on a card without its own wording. Left out when docker reports nothing.
  CONTAINER_READINGS=""
  container_facts || true
  [[ -n $CONTAINER_READINGS ]] && out+="$sep\"containers\": $CONTAINER_READINGS"
  # --- BOS-4053: database backup folder sizes (bossman-*, rebuild-* and daily/daily-*) and the size limit in use (0 = off),
  # as prune-backups.sh --facts prints them: seven integers. Root hands them over in BOSSMAN_REPORT_BACKUPS so even a private
  # backup folder reports when the reporter runs as nobody ("none": it had no figures, so leave them out); only by hand is the
  # checkout's own script asked. Both look for the folders where the clean-up does. Bytes and file counts only (no paths or file names).
  local bk="${BOSSMAN_REPORT_BACKUPS:-}" bk_dir="${BOSSMAN_BACKUP_DIR:-$D/..}"
  [[ $bk_dir == /* ]] || bk_dir="$REPO/$bk_dir" # a relative path in .env starts at the checkout, as Compose reads it
  if [[ -z $bk && -d $bk_dir && -r $bk_dir && -f $REPO/scripts/prune-backups.sh ]]; then
    bk="$(BOSSMAN_CHECKOUT="$REPO" BOSSMAN_BACKUP_DIR="$bk_dir" bash "$REPO/scripts/prune-backups.sh" --facts 2>/dev/null </dev/null)" || bk=""
  fi
  if [[ $bk =~ ^([0-9]+):([0-9]+):([0-9]+):([0-9]+):([0-9]+):([0-9]+):([0-9]+)$ ]]; then
    out+="$sep\"backups\": {\"totalBytes\": $((BASH_REMATCH[1] + BASH_REMATCH[3] + BASH_REMATCH[5])), \"limitBytes\": ${BASH_REMATCH[7]}, \"bossman\": {\"bytes\": ${BASH_REMATCH[1]}, \"files\": ${BASH_REMATCH[2]}}, \"rebuild\": {\"bytes\": ${BASH_REMATCH[3]}, \"files\": ${BASH_REMATCH[4]}}, \"daily\": {\"bytes\": ${BASH_REMATCH[5]}, \"files\": ${BASH_REMATCH[6]}}}"
  fi
  # --- read-only checks (DR-024), chosen by name from this fixed list
  # BOS-986: container_status counts only containers that are not running AND are meant to be. A one-shot setup or
  # init container that finished (exit 0, restart policy "no") is not a fault, and neither is the blue/green standby
  # (its window is over). Anything else stopped is named with its exit code and since when, so the panel can say
  # which. A running container that is failing its health check counts as unhealthy too.
  # Only fields `docker ps` really has are asked for here (`ExitCode` is not one of them, so it comes from inspect).
  local checks="" csep="" total=0 notrun=0 unhealthy=0 maxrestart=0 line r
  local stg_unhealthy=0 stg_names="" stg_sep="" stg_stopped=0 stg_stopped_names="" stg_stopped_sep=""
  local stopping="" ssep2="" seen_ids="" unh_names="" unh_sep="" unh_why="" why_sep="" unh_where="" where_sep=""
  # BOS-2481: a container that is still inside its health-check start period (a runner just swapped onto a new image)
  # is settling, not unhealthy. Docker's own "(health: starting)" already covers the normal case; this also covers a
  # failing probe reported inside the window. Reads StartedAt and the configured StartPeriod (nanoseconds); anything
  # unreadable (no health check, inspect denied) means "not in a start period", so a real fault is never hidden.
  in_start_period() { # cid
    local out started period start_s now_s
    out="$(docker_read inspect -f '{{.State.StartedAt}}|{{if .Config.Healthcheck}}{{.Config.Healthcheck.StartPeriod}}{{end}}' "$1" || true)"
    started="${out%%|*}"; period="${out#*|}"
    [[ $out == *"|"* && $period =~ ^[0-9]+$ && $period -gt 0 && -n $started ]] || return 1
    start_s="$(date -d "$started" +%s 2>/dev/null)" || return 1
    now_s="$(date +%s)"
    ((now_s - start_s < period / 1000000000))
  }
  # BOS-2680: why Docker marked a container unhealthy, from its last health probe: the exit code, the failing streak
  # and the first line of the probe's output, with anything that looks like a path replaced, so the panel can say
  # why and not only which. Empty when inspect is denied or the container has no health log.
  probe_reason() { # cid
    local out last code streak text
    out="$(docker_read inspect -f '{{.State.Health.FailingStreak}}{{range .State.Health.Log}}{{"\n"}}{{.ExitCode}} {{json .Output}}{{end}}' "$1" || true)"
    last="$(printf '%s\n' "$out" | tail -n 1)"
    streak="$(printf '%s\n' "$out" | head -n 1)"
    [[ $last =~ ^(-?[0-9]+)\ (.*)$ ]] || return 0
    code="${BASH_REMATCH[1]}"; text="${BASH_REMATCH[2]}"
    text="${text#\"}"; text="${text%\"}"
    text="${text%%\\n*}"                                  # first line only (JSON-escaped newline)
    text="$(printf '%s' "$text" | sed -E 's#(^|[[:space:]])[^[:space:]]*/[^[:space:]]*#\1<path>#g; s#\\"#"#g' | tr -d '\000-\037' | cut -c1-200)"
    [[ $streak =~ ^[0-9]+$ ]] || streak=""
    printf 'exit %s%s%s' "$code" "${streak:+, $streak failed in a row}" "${text:+: $text}"
  }
  # BOS-2680: an unhealthy container is reported by its own container name, never by its compose service label: an
  # image built by Compose hands that label on to every container made from it (the launcher's staging runners
  # showed up as the service they were built from). Where it lives is the compose project and the boss-man.stack and
  # boss-man.company labels, each only when set. `-` stands in for an empty label in the listing (a tab-separated
  # empty field would be swallowed by `read`).
  note_unhealthy() { # cid name project stack company
    local where="" probe
    [[ $3 && $3 != - ]] && where+="project $3"
    [[ $4 && $4 != - ]] && where+="${where:+, }stack $4"
    [[ $5 && $5 != - ]] && where+="${where:+, }company $5"
    # BOS-2712: a container of the staging stack (label boss-man.stack=staging) is a separate lane with its own smoke
    # checks. Its runner waits for a staging server that is often stopped or reset, so it is listed apart and never
    # counted as a fault of this host. Production runners and the host's own stack carry no such label.
    if [[ $4 == staging ]]; then
      stg_unhealthy=$((stg_unhealthy + 1))
      stg_names+="$stg_sep$2"; stg_sep="; "
      return 0
    fi
    unhealthy=$((unhealthy + 1))
    unh_names+="$unh_sep$2"; unh_sep="; "
    unh_where+="$where_sep$2${where:+ ($where)}"; where_sep="; "
    [[ $6 == restarting ]] && return 0
    probe="$(probe_reason "$1")"
    [[ -n $probe ]] && { unh_why+="$why_sep$2 ($probe)"; why_sep="; "; }
    return 0
  }
  if [[ -n ${BOSSMAN_REPORT_DOCKER_DIR:-} ]] || have_docker; then
    local cid cname cstate_str cstatus csince csvc cproj cstack ccompany
    local -A exit_code=()
    # BOS-2890: every docker read in this block goes through docker_read, which reads back what root recorded when a
    # folder was handed over and runs docker itself by hand. The exit codes are read per id (the ids are only known
    # after the listing), `docker ps` has no exit code of its own, so they come from `docker inspect`.
    local listing=""
    # BOS-2890: the two reads are joined with a newline, so the last Compose row does not run into the first
    # launcher row (a handed-over read has no trailing newline).
    listing="$(printf '%s\n' "$(docker_read ps -a --filter label=com.docker.compose.project --format '{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Status}}\t{{.RunningFor}}\t{{or (.Label "com.docker.compose.project") "-"}}\t{{or (.Label "com.docker.compose.service") "-"}}\t{{or (.Label "boss-man.stack") "-"}}\t{{or (.Label "boss-man.company") "-"}}')" "$(docker_read ps -a --filter label=boss-man.launcher=1 --format '{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Status}}\t{{.RunningFor}}\t{{or (.Label "com.docker.compose.project") "-"}}\t{{or (.Label "com.docker.compose.service") "-"}}\t{{or (.Label "boss-man.stack") "-"}}\t{{or (.Label "boss-man.company") "-"}}')")"
    local ids_nonrunning=""
    while IFS=$'\t' read -r cid _ cstate_str _; do
      [[ -n $cid && $cstate_str != running ]] && ids_nonrunning+=" $cid"
    done < <(printf '%s\n' "$listing")
    if [[ -n ${ids_nonrunning// /} ]]; then
      local -a idsarr=()
      read -r -a idsarr <<<"${ids_nonrunning# }"
      local c
      for c in "${idsarr[@]}"; do exit_code["$c"]="$(docker_read inspect -f '{{.State.ExitCode}}' "$c")"; done
    fi
    # Is the live colour's server container running? (BOS-1584: the standby filter below needs it.)
    local live_up=false
    if [[ -n $colour ]]; then
      while IFS=$'\t' read -r _ _ cstate_str _ _ _ csvc _; do
        [[ $csvc == "server-$colour" && $cstate_str == running ]] && live_up=true
      done < <(printf '%s\n' "$listing")
    fi
    while IFS=$'\t' read -r cid cname cstate_str cstatus csince cproj csvc cstack ccompany; do
      [[ -n $cstate_str ]] || continue
      [[ $csvc == - ]] && csvc=""
      # One entry per container name: a stack run twice on one host (BOS-986's duplicate compose-file entry on
      # Docker01) holds two containers with the same name. Replicas have their own index (bm-worker-1 and
      # bm-worker-2), so a stopped replica beside a running one is still counted and named.
      if [[ -n $cname ]]; then
        [[ " $seen_ids " == *" $cname "* ]] && continue
        seen_ids+=" $cname"
      fi
      total=$((total + 1))
      if [[ $cstate_str == running ]]; then
        # A container that is up but failing its health check ("Up 2 minutes (unhealthy)") is a problem too.
        if [[ $cstatus == *unhealthy* ]] && ! in_start_period "$cid"; then
          note_unhealthy "$cid" "$cname" "$cproj" "$cstack" "$ccompany" running
        fi
        continue
      fi
      if [[ $cstate_str == restarting ]]; then
        note_unhealthy "$cid" "$cname" "$cproj" "$cstack" "$ccompany" restarting
      fi
      local cexit="${exit_code[$cid]:-}"
      # Meant to stop: a one-shot whose job is done. That means a migrate/netguard helper, or any service Compose
      # starts with `restart: "no"`, and only when it exited 0. A cleanly stopped server or database has a restart
      # policy of "unless-stopped", so it still counts.
      local one_shot=false
      if [[ $cname == *-migrate-* || $cname == *-netguard-* || $csvc == migrate || $csvc == netguard ]]; then one_shot=true; fi
      local rp
      rp="$(docker_read inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$cid" || true)"
      [[ $rp == no ]] && one_shot=true
      [[ $one_shot == true && $cexit == 0 ]] && continue
      # The blue/green standby: a server colour that is stopped (exit 0) is the colour the proxy isn't sending traffic
      # to. The deployer leaves it running for SOAK_SECONDS after a swap; this report cannot tell a failed swap from a
      # finished window, so a stopped colour is never counted as "not running" (a colour that crashed exits non-zero
      # and is counted below).
      if [[ $cexit == 0 && $csvc =~ ^server-(blue|green)$ ]]; then continue; fi
      # BOS-1584: the standby after a swap is stopped with `docker stop`, which ends in exit 137 when the server does not
      # quit within the grace time. So when the live colour is known and its container is up, the other colour is meant
      # to be stopped whatever its exit code. A crashed live colour is never hidden: it is the one that is not up.
      if [[ -n $colour && $csvc =~ ^server-(blue|green)$ && $csvc != "server-$colour" && $live_up == true ]]; then continue; fi
      # BOS-2781: a stopped container of the staging stack (the same label rule as BOS-2712) is listed apart, never counted
      # as not running on this host. A restarting one is already in the staging unhealthy list above, so it isn't named twice.
      if [[ $cstack == staging ]]; then
        if [[ $cstate_str != restarting ]]; then
          stg_stopped=$((stg_stopped + 1))
          stg_stopped_names+="$stg_stopped_sep$cname"; stg_stopped_sep="; "
        fi
        continue
      fi
      notrun=$((notrun + 1))
      # `exit` is a string, never bare: if instead of a number inspect returns nothing (the container was removed
      # between ps and inspect, or inspect was denied), a bare value would leave `"exit": ,` and break the whole
      # host.json. The server accepts a string and the flatten step skips an empty one.
      local cexit_s="${cexit//[^0-9-]/}"
      stopping+="$ssep2{\"name\": $(jstr "$cname"), \"status\": $(jstr "$cstate_str"), \"exit\": $(jstr "$cexit_s"), \"since\": $(jstr "$csince")}"; ssep2=", "
    done < <(printf '%s\n' "$listing")
    checks+="$csep\"container_status\": {\"total\": $total, \"notRunning\": $notrun, \"unhealthy\": $unhealthy, \"unhealthyNames\": $(jstr "${unh_names:0:450}"), \"unhealthyWhere\": $(jstr "${unh_where:0:450}"), \"unhealthyReason\": $(jstr "${unh_why:0:450}"), \"stagingUnhealthy\": $stg_unhealthy, \"stagingUnhealthyNames\": $(jstr "${stg_names:0:450}"), \"stagingStopped\": $stg_stopped, \"stagingStoppedNames\": $(jstr "${stg_stopped_names:0:450}"), \"stopped\": [$stopping]}"; csep=", "
    maxrestart=0
    local rids
    rids="$(docker_read ps -aq --filter label=com.docker.compose.project)"
    # shellcheck disable=SC2086 # docker's own ids, one per line, are meant to split
    while read -r r; do [[ $r =~ ^[0-9]+$ ]] && ((r > maxrestart)) && maxrestart=$r; done < <(docker_read inspect -f '{{.RestartCount}}' $rids)
    checks+="$csep\"restart_counts\": {\"max\": $maxrestart}"; csep=", "
  fi
  local sizes="" ssep="" sf sz
  # BOS-2890: the reporter no longer opens the deployer's `state/` (root 700) for anything, so it does not stat
  # `state/hold` either; root hands over its size when there is one.
  for sf in "$OUTBOX/history.jsonl" "$LOG"; do
    sz="$(stat -c %s "$sf" 2>/dev/null)" || continue
    sizes+="$ssep$(jstr "$(basename "$sf")"): $sz"; ssep=", "
  done
  if [[ -n ${BOSSMAN_REPORT_HOLD_SIZE:-} && $BOSSMAN_REPORT_HOLD_SIZE =~ ^[0-9]{1,15}$ ]]; then
    sizes+="$ssep\"hold\": $BOSSMAN_REPORT_HOLD_SIZE"; ssep=", "
  fi
  checks+="$csep\"state_file_sizes\": {$sizes}"
  out+="$sep\"checks\": {$checks}"
  printf '%s' "$out"
}
# The machine's own name and, for the folders it knows, their owner, group, mode and role, read with `stat` only
# (never their contents). The role is what the folder IS on this host, not what its name looks like: the install
# folder holds the database backups by default, so it carries the "backups" role too. Every folder is optional: one
# that isn't there is skipped, and a stat that fails is skipped too, so a host on another layout still gets a
# record. The file is written mode 644 (no secrets in it) and only replaced when it changed (BOS-427, BOS-541).
ownership_facts() { # sets OWNERSHIP_ROWS
  OWNERSHIP_ROWS="" sep=""
  local p d o g m r
  # The install folder (the deployer's parent), the deployer folder, backups, data and the checkout's secrets.
  # One folder can have more than one role (the install folder holds the backups by default), so paths repeat.
  local -a folders=("$D/..:install" "${BOSSMAN_BACKUP_DIR:-$D/..}:backups" "$D:deployer" "${BOSSMAN_DATA:-/srv/boss-man/data}:data" "$REPO/secrets:secrets")
  # Roles by path, in a fixed order (private ones first), so the same host always gets the same row.
  local -A roles=()
  for p in "${folders[@]}"; do
    r="${p##*:}" d="${p%:*}"
    [[ -n $d && -d $d ]] || continue
    d="$(cd "$d" 2>/dev/null && pwd)" || continue
    [[ -n $d ]] || continue
    case " ${roles[$d]:-} " in *" $r "*) continue ;; esac
    case $r in
      backups | data | secrets) roles[$d]="$r${roles[$d]:+ ${roles[$d]}}" ;;
      *) roles[$d]="${roles[$d]:+${roles[$d]} }$r" ;;
    esac
  done
  while IFS= read -r p; do
    [[ -n $p ]] || continue
    o="$(stat -c %U "$p" 2>/dev/null || stat -c %u "$p" 2>/dev/null)" || continue
    g="$(stat -c %G "$p" 2>/dev/null || stat -c %g "$p" 2>/dev/null)" || continue
    m="$(stat -c %a "$p" 2>/dev/null)" || continue
    [[ $m =~ ^[0-7]{3,4}$ ]] || continue
    local rl="" rlsep=""
    for r in ${roles[$p]}; do rl+="$rlsep$(jstr "$r")"; rlsep=", "; done
    OWNERSHIP_ROWS+="$sep{\"path\": $(jstr "$p"), \"owner\": $(jstr "$o"), \"group\": $(jstr "$g"), \"mode\": \"$m\", \"roles\": [$rl]}"; sep=", "
  done < <(printf '%s\n' "${!roles[@]}" | LC_ALL=C sort)
}

main() {
  local f="$REPORT_OUT"
  if ((DRY)); then echo "[dry-run] would write $f from $REPO"; exit 0; fi
  local name; name="$(hostname 2>/dev/null || cat /etc/hostname 2>/dev/null || echo localhost)"
  name="${name%%[[:space:]]*}"
  [[ $name =~ ^[A-Za-z0-9_.-]{1,64}$ ]] || name="localhost"
  ownership_facts
  local extra; extra="$(host_extra_facts 2>/dev/null)" || extra=""
  local report
  report="$(printf '{"version": 1, "name": %s, "writtenAt": %s, "ownership": [%s]%s}\n' "$(jstr "$name")" "$(jstr "$REPORT_NOW")" "$OWNERSHIP_ROWS" "$extra")"
  # BOS-2890: a deployer run names `-`, and the report goes to STDOUT, which root opened to a file it owns: the
  # reporter writes no file at all, so root never reads a path the checkout's owner controls (Jane's blocking 2). A
  # by-hand run (outbox/host.json) is written beside and renamed over, so whoever reads it always sees a whole report
  # and never a half-written one.
  if [[ $f == - ]]; then
    printf '%s\n' "$report"
    return 0
  fi
  printf '%s\n' "$report" >"$f.tmp"
  chmod 644 "$f.tmp" 2>/dev/null || true
  mv "$f.tmp" "$f"
}

main
