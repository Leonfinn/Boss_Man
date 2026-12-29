#!/usr/bin/env bash
# One-command first install from the ready-made images (BOS-3669): docs/35-install-from-images.md sections 1 to 3 in one script.
# It is the images route's twin of scripts/install.sh (the build-from-source route, BOS-1579). Every release publishes it, signed,
# beside docker-compose.images.yml and images.env, so nothing needs a checkout of the source:
#
#   curl -fsSL "https://github.com/<owner>/<repo>/releases/download/<newest tag>/install-images.sh" | bash
#   (the guide's command finds the newest tag itself and passes it on: | bash -s -- --version <tag>, with any other options after it)
#
# It needs only Docker with the Compose plugin, curl and bash: no openssl, git, sudo or source code. It makes the folder, downloads
# the release's compose file and images.env (and checks their signatures when cosign is installed), asks for the address the web
# page listens on (or takes --host; with no terminal and no --host it stops before it makes anything), writes that into images.env, makes the keys (the "setup" step), starts the stack and waits until
# the server answers.
#
# Run it with --help for the options. Safe to run again (a week on, or after a half-finished run): it keeps images.env, the compose file, the keys and all data, says what
# it kept, and only runs the keys step (which never replaces a file) and the start command again. A release update is done by the
# Install button in Settings, never by running this again: an older images.env must not be put back over a running install.
#
#   install-images.sh [--host <address>] [--port <port>] [--dir <folder>] [--version <x.y.z>] [--yes]
#     --host     the address the web page listens on: this machine's address on your network (the first one `hostname -I` prints), or 0.0.0.0
#                for every address, or 127.0.0.1 for this machine only (default when not asked). Only used when images.env is new.
#     --port     the port in the browser (default 3100). Only used when images.env is new.
#     --dir      the folder to install in (default ~/boss-man; on TrueNAS there is no default: it is asked for, and must be on a pool, /mnt/<pool>/...)
#     --version  a release to install, like 0.1.0-beta.3 (default: the newest, pre-releases included)
#     --yes      never ask a question (without --host, listen on 127.0.0.1)
# Two kinds of machine are noticed (BOS-3691): a Proxmox LXC container (Docker needs Nesting and keyctl there; a refusal to start a
# container is explained in those words, and a new install sets BOSSMAN_NETGUARD=enforce so no agent runs without the network guard)
# and a TrueNAS SCALE shell (the folder is asked for; Docker answers only after a pool is chosen for apps).
# Settings in the environment: BOSSMAN_DOCKER_SOCK (the Docker socket, when it is not /var/run/docker.sock; it is written into
# images.env), BOSSMAN_INSTALL_REPO (the GitHub repository to read releases from), BOSSMAN_INSTALL_WAIT (seconds to wait for the server).
# Test hooks: BOSSMAN_INSTALL_HOST (lxc, truenas or plain, instead of looking), BOSSMAN_INSTALL_POOLS (the folder that holds the
# TrueNAS pools, default /mnt), BOSSMAN_INSTALL_FILES (a folder holding docker-compose.images.yml and images.env, used instead of a download),
# BOSSMAN_INSTALL_TTY (the file the question is read from, default /dev/tty), BOSSMAN_INSTALL_COSIGN (the cosign command, default cosign),
# BOSSMAN_INSTALL_MEMINFO (the memory file to read, default /proc/meminfo), BOSSMAN_INSTALL_CGROUP (the cgroup folder to read a container
# memory limit from, default /sys/fs/cgroup).
set -euo pipefail

repo="${BOSSMAN_INSTALL_REPO:-Leonfinn/Boss_Man}"
sock="${BOSSMAN_DOCKER_SOCK:-/var/run/docker.sock}"
tty_file="${BOSSMAN_INSTALL_TTY:-/dev/tty}"
cosign="${BOSSMAN_INSTALL_COSIGN:-cosign}"
meminfo="${BOSSMAN_INSTALL_MEMINFO:-/proc/meminfo}"
cgroup_dir="${BOSSMAN_INSTALL_CGROUP:-/sys/fs/cgroup}"
host="" port="" dir="" version="" yes=0
kept=() made=()

die() { echo "install-images: $*" >&2; exit 1; }
say() { echo "install-images: $*"; }
# Printed from here, not read from this file, so --help also works when the script is piped into bash.
usage() {
  cat <<'HELP'
install-images.sh [--host <address>] [--port <port>] [--dir <folder>] [--version <x.y.z>] [--yes]
  --host     the address the web page listens on: this machine's address on your network (the first one `hostname -I` prints), or 0.0.0.0
             for every address, or 127.0.0.1 for this machine only (default when not asked). Only used when images.env is new.
  --port     the port in the browser (default 3100). Only used when images.env is new.
  --dir      the folder to install in (default ~/boss-man; on TrueNAS it is asked for: a folder on a pool, /mnt/<pool>/boss-man)
  --version  a release to install, like 0.1.0-beta.3 (default: the newest, pre-releases included)
  --yes      never ask a question (without --host, listen on 127.0.0.1)
Safe to run again: it keeps images.env, the keys and all data, and says what it kept.
HELP
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --host) [ "$#" -ge 2 ] || die "--host needs an address"; host="$2"; shift 2 ;;
    --port) [ "$#" -ge 2 ] || die "--port needs a number"; port="$2"; shift 2 ;;
    --dir) [ "$#" -ge 2 ] || die "--dir needs a folder"; dir="$2"; shift 2 ;;
    --version) [ "$#" -ge 2 ] || die "--version needs a release, like 0.1.0-beta.3"; version="$2"; shift 2 ;;
    --yes|-y) yes=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option '$1' (see --help)" ;;
  esac
done

valid_host() { [[ $1 =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]]; }
valid_port() { [[ $1 =~ ^[0-9]+$ ]] && [ "$1" -ge 1 ] && [ "$1" -le 65535 ]; }
[ -z "$host" ] || valid_host "$host" || die "'$host' is not an address or host name."
[ -z "$port" ] || valid_port "$port" || die "'$port' is not a port number (1 to 65535)."
if [ -n "$version" ]; then
  version="${version#v}"
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || die "'$version' is not a release like 0.1.0-beta.3."
fi
# What kind of machine is this? Only two kinds need different words and one different setting (BOS-3691): a Proxmox LXC container
# (Docker needs Nesting there, and the network guard may not load) and a TrueNAS SCALE shell (the home folder is on the boot disk, so
# the folder must be asked for). Everything else is "plain". Not yet confirmed on a real LXC container or TrueNAS machine.
detect_host() {
  local v=""
  if [ -n "${BOSSMAN_INSTALL_HOST:-}" ]; then echo "$BOSSMAN_INSTALL_HOST"; return; fi
  if command -v systemd-detect-virt >/dev/null 2>&1; then v="$(systemd-detect-virt --container 2>/dev/null || true)"; fi
  case "$v" in lxc|lxc-libvirt) echo lxc; return ;; esac
  # Without systemd-detect-virt, PID 1's environment names an LXC container (readable by root only: a plain user falls through).
  # The group takes the 2>/dev/null: a failing < redirect is reported before a 2>/dev/null written after it takes effect.
  if { tr '\0' '\n' </proc/1/environ | grep -qx 'container=lxc'; } 2>/dev/null; then echo lxc; return; fi
  if command -v midclt >/dev/null 2>&1 || grep -qis truenas /etc/version 2>/dev/null; then echo truenas; return; fi
  echo plain
}
hostkind="$(detect_host)"
case "$hostkind" in lxc|truenas|plain) ;; *) die "BOSSMAN_INSTALL_HOST should be lxc, truenas or plain, not '$hostkind'." ;; esac
# The default folder is in the home folder, except on TrueNAS, where it is asked for (below, after the Docker checks).
if [ -z "$dir" ] && [ "$hostkind" != truenas ]; then dir="${HOME:?HOME is not set; use --dir <folder>}/boss-man"; fi

# BOS-4989: the machine's memory, as /proc/meminfo gives it, unless its own cgroup is held to a smaller limit (an LXC without lxcfs).
mem_total_kb() {
  local key val _rest
  { while read -r key val _rest || [ -n "$key" ]; do
      if [ "$key" = "MemTotal:" ] && [[ $val =~ ^[0-9]+$ ]]; then printf '%s' "$val"; return 0; fi
    done <"$meminfo"; } 2>/dev/null || true
}
cgroup_memory_max_bytes() {
  local f v
  for f in "$cgroup_dir/memory.max" "$cgroup_dir/memory/memory.limit_in_bytes"; do
    [ -r "$f" ] || continue
    v=""
    IFS= read -r v <"$f" 2>/dev/null || true
    v="${v//[[:space:]]/}"
    if [[ $v =~ ^[0-9]+$ ]]; then printf '%s' "$v"; return 0; fi
  done
  return 0
}
machine_memory_kb() {
  local kb limit
  kb="$(mem_total_kb)"
  [ -n "$kb" ] && [ "$kb" -gt 0 ] || return 0
  limit="$(cgroup_memory_max_bytes)"
  if [ -n "$limit" ] && [ "$limit" -gt 0 ] && [ "$limit" -lt $((kb * 1024)) ]; then kb=$((limit / 1024)); fi
  printf '%s' "$kb"
}
format_gb() { # kB to a short figure in GB, e.g. 3.8, 8, 0.5 or "less than 0.1"
  local tenths=$(($1 * 10 / 1048576))
  if [ "$tenths" -le 0 ]; then printf 'less than 0.1'
  elif [ $((tenths % 10)) -eq 0 ]; then printf '%s' $((tenths / 10))
  else printf '%s.%s' $((tenths / 10)) $((tenths % 10)); fi
}
warn_low_memory() {
  local kb="$1" gb
  [ -n "$kb" ] && [ "$kb" -gt 0 ] || return 0
  # Warn under 7.5 GB, not the 8 GB minimum: a machine sold as 8 GB reports a little less. BOS-5081 and BOS-4399 may change the figures.
  [ "$kb" -lt $((15 * 1048576 / 2)) ] || return 0
  gb="$(format_gb "$kb")"
  local size="What size to choose: https://bossman.website/guides/install-boss-man#what-machine-do-i-need"
  # Under 2 GB there is no room for even one agent beside the runner's own share.
  if [ "$kb" -lt $((2 * 1048576)) ]; then
    say "WARNING: this machine has ${gb} GB of memory, and we recommend at least 8 GB. Boss Man may be very slow or not start at all. The install carries on, but a bigger machine is the better choice. $size"
  else
    say "WARNING: this machine has ${gb} GB of memory, and we recommend at least 8 GB. An agent may be slow or stop part-way. The install carries on, and you can try one small task. $size"
  fi
}
warn_no_memory_limits() {
  say "NOTE: this machine's Docker can't limit how much memory Boss Man uses. If memory runs out, an agent or Boss Man itself may stop. You don't need to do anything now. Docker may print messages below that start \"Your kernel does not support memory\": they mean the same thing."
}

# Preflight: everything that is missing, at once, with what to do.
missing=()
for t in docker curl; do command -v "$t" >/dev/null 2>&1 || missing+=("$t"); done
if [ "${#missing[@]}" -gt 0 ] && [ "$hostkind" = truenas ] && [[ " ${missing[*]} " == *" docker "* ]]; then
  die "this TrueNAS has no docker command. Docker is part of TrueNAS SCALE 24.10 and newer: update TrueNAS, then run this again."
fi
[ "${#missing[@]}" -eq 0 ] || die "missing on this machine: ${missing[*]}. Install Docker first (https://github.com/$repo/blob/main/docs/35-install-from-images.md, \"Install Docker\"), then run this again."
docker compose version >/dev/null 2>&1 || die "'docker compose' (Compose v2) does not work. Install the Docker Compose plugin and run this again."
if ! docker_info="$(docker info 2>&1)"; then
  case "$hostkind" in
    truenas) die "Docker does not answer. On TrueNAS, Docker starts only after a storage pool is chosen for apps: open Apps → Configuration → Choose Pool, pick a pool, wait until Apps says it is deployed, then run this again. If it says 'permission denied' instead, run this as root (System → Shell is root) or with sudo." ;;
    lxc) die "Docker does not answer. In an LXC container Docker needs Nesting: in the Proxmox web page select this container, open Options → Features, tick Nesting and keyctl, then stop and start the container. Also check that Docker is running (systemctl status docker). If it says 'permission denied', add yourself to the docker group or run this with sudo." ;;
    *) die "Docker does not answer for this user. Is Docker running? If it says 'permission denied', add yourself to the docker group (sudo usermod -aG docker \$USER), log out and in again, or run this with sudo." ;;
  esac
fi
[ -e "$sock" ] || die "no Docker socket at $sock. If Docker keeps it elsewhere, run this again with BOSSMAN_DOCKER_SOCK=<path>."
warn_low_memory "$(machine_memory_kb)"
if grep -qi 'No memory limit support' <<<"$docker_info"; then warn_no_memory_limits; fi

# TrueNAS: the folder is on a storage pool (/mnt/<pool>/...), never the home folder or the boot disk, and never the apps' own hidden
# folder. Asked for like the address; with no terminal and no --dir it stops before it makes anything.
if [ "$hostkind" = truenas ]; then
  pools="${BOSSMAN_INSTALL_POOLS:-/mnt}"   # test hook: the folder that holds the pools
  if [ -z "$dir" ] && [ "$yes" = 1 ]; then
    die "--yes never asks a question, and on TrueNAS the folder has no default. Run this again and give it: add '--dir /mnt/<your pool>/boss-man'. Nothing was made."
  fi
  if [ -z "$dir" ]; then
    if { : <"$tty_file"; } 2>/dev/null; then
      pool_names="$(find "$pools" -mindepth 1 -maxdepth 1 -not -name '.*' -printf '%f\n' 2>/dev/null | sort | paste -sd' ' - || true)"
      echo
      echo "Which folder should Boss Man live in? It must be on one of your storage pools${pool_names:+ (in /mnt: $pool_names)}."
      echo "  Type a path like /mnt/<your pool>/boss-man. The folder is made if it is not there."
      printf 'Folder: '
      read -r dir <"$tty_file" || true
      [ -n "$dir" ] || die "no folder given. Nothing was made; run this again."
    else
      die "there is no terminal to ask for the folder on. Run this again and give it: in the command you pasted, type '--dir /mnt/<your pool>/boss-man' right after '--version \"\$V\"' (if you run the saved file, add it after the file's name). TrueNAS keeps your storage pools in /mnt; the home folder is on the boot disk, so it is not used. Nothing was made."
    fi
  fi
  case "$dir" in
    */..|*/../*) die "$dir has '..' in it. Give the folder's full path, like /mnt/<your pool>/boss-man. Nothing was made." ;;
    "$pools"/.ix-apps|"$pools"/.ix-apps/*) die "$dir is TrueNAS's own folder for apps. Choose a folder on a storage pool, like /mnt/<your pool>/boss-man. Nothing was made." ;;
    *//*) die "$dir has '//' in it. Give the folder's full path with single slashes, like /mnt/<your pool>/boss-man. Nothing was made." ;;
    "$pools"/.*) die "$dir is in a hidden folder of $pools, which is not a storage pool. Choose a folder like /mnt/<your pool>/boss-man. Nothing was made." ;;
    "$pools"/?*/?*)
      # The first part after /mnt must be a pool that exists: a typo or a skipped 'cd <your pool>' would otherwise make a new folder
      # in /mnt, which is on the boot disk, not on a pool.
      rel="${dir#"$pools"/}"; pool="${rel%%/*}"
      [ -d "$pools/$pool" ] || die "$pools/$pool is not a storage pool on this machine (the folders in $pools are listed by 'cd $pools && ls'). Check the pool's name and choose a folder like /mnt/<your pool>/boss-man. Nothing was made." ;;
    "$pools"/?*) die "$dir is the top of a pool, or a folder made straight in $pools (which is on the boot disk). Put Boss Man's folder inside a pool: /mnt/<your pool>/boss-man. Nothing was made." ;;
    *) die "$dir is not on a storage pool: TrueNAS keeps them in /mnt. Choose a folder like /mnt/<your pool>/boss-man (the home folder is on the boot disk). Nothing was made." ;;
  esac
fi

# Docker could not start a container. In an LXC container that is almost always a missing Proxmox setting, so say which one, but only
# when the log shows a runtime refusal and not a download problem (a pull that failed is the internet or a login, not the container).
lxc_runtime_refusal() {
  [ "$hostkind" = lxc ] || return 1
  if grep -qiE 'pull access denied|no such host|TLS handshake|manifest unknown|i/o timeout|toomanyrequests|temporary failure in name resolution|network is unreachable' "$1"; then return 1; fi
  grep -qiE 'OCI runtime|permission denied|keyctl|sysctl|error mounting|apparmor|operation not permitted|unable to apply|failed to create shim|cgroup' "$1"
}
die_lxc() { die "Docker could not start a container, and this machine is an LXC container. In the Proxmox web page select this container, open Options → Features, tick Nesting and keyctl, then stop and start the container and run this again (nothing is lost)."; }
# In an LXC container, try one throwaway container before anything is asked or made, so a missing setting stops the command with
# nothing written. Only a runtime refusal stops it: a failed download of the tiny test image (no internet, a pull limit) goes on to the
# real steps, whose own messages cover it, and which still explain a runtime refusal if one comes later.
if [ "$hostkind" = lxc ]; then
  say "checking that Docker can start a container in this LXC container"
  probe_log=""
  trap 'rm -f "$probe_log"' EXIT   # set before the file is made, so Ctrl-C during the probe leaves nothing behind
  probe_log="$(mktemp "${TMPDIR:-/tmp}/install-images-probe.XXXXXX")"
  if ! docker run --rm hello-world >"$probe_log" 2>&1 </dev/null; then
    if lxc_runtime_refusal "$probe_log"; then cat "$probe_log" >&2; rm -f "$probe_log"; die_lxc; fi
  fi
  rm -f "$probe_log"
fi

compose=docker-compose.images.yml
# Compose never reads our standard input. The guide's command is `curl ... | bash`, so bash reads this script from that pipe as it goes,
# and a program that also read the pipe (`docker compose run` passes stdin on to its container) would swallow the rest of the script.
dc() { docker compose --env-file images.env -f "$compose" "$@" </dev/null; }

# 1. Is this a new install? Both release files in the folder mean it is not: images.env holds the settings, and the update button
# moves the release. This is decided before anything is made or downloaded, so a refusal below leaves nothing half-written.
fresh=1
if [ -s "$dir/$compose" ] && [ -s "$dir/images.env" ]; then
  fresh=0
elif [ -e "$dir/$compose" ] || [ -e "$dir/images.env" ]; then
  die "$dir has only one of $compose and images.env. Move both aside (or fix the folder) and run this again: they must come from the same release."
fi

# 2. The address: the one question. Asked only for a new install (an existing images.env is the answer). With no --host, it is read
# from the terminal; with no terminal to ask on (a pipe from another program, a script) and no --host, the command stops here, before
# it makes the folder, so nothing is left half-installed. --yes says "this machine only" instead of asking.
loopback() { case "$1" in 127.*|localhost) return 0 ;; esac; return 1; }
is_ipv4() {
  local IFS=. a b c d
  [[ $1 =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
  read -r a b c d <<<"$1"
  [ "$a" -le 255 ] && [ "$b" -le 255 ] && [ "$c" -le 255 ] && [ "$d" -le 255 ]
}
# Private, loopback, link-local and Tailscale/CGNAT IPv4 ranges are not public internet addresses (BOS-4208).
is_private_ipv4() {
  local IFS=. a b c d
  is_ipv4 "$1" || return 1
  read -r a b c d <<<"$1"
  [ "$a" -eq 127 ] && return 0
  [ "$a" -eq 10 ] && return 0
  [ "$a" -eq 172 ] && [ "$b" -ge 16 ] && [ "$b" -le 31 ] && return 0
  [ "$a" -eq 192 ] && [ "$b" -eq 168 ] && return 0
  [ "$a" -eq 169 ] && [ "$b" -eq 254 ] && return 0
  [ "$a" -eq 100 ] && [ "$b" -ge 64 ] && [ "$b" -le 127 ] && return 0
  return 1
}
public_host_addrs() {
  local h="$1" ip addrs="" out=()
  [ "$h" = localhost ] && return 0
  if [ "$h" = 0.0.0.0 ]; then
    addrs="$(hostname -I 2>/dev/null || true)"
  elif is_ipv4 "$h"; then
    addrs="$h"
  else
    addrs="$(getent ahostsv4 "$h" 2>/dev/null | awk '{print $1}' | sort -u || true)"
    [ -n "$addrs" ] || addrs="$(getent hosts "$h" 2>/dev/null | awk '{print $1}' | sort -u || true)"
  fi
  for ip in $addrs; do
    if is_ipv4 "$ip" && ! is_private_ipv4 "$ip"; then out+=("$ip"); fi
  done
  [ "${#out[@]}" -eq 0 ] || printf '%s\n' "${out[*]}"
}
warn_public_host() {
  local h="$1" addrs="$2" p="${3:-3100}"
  say "WARNING: $h resolves to a public internet address ($addrs)."
  say "Boss Man will listen on plain HTTP on the internet. Anyone who can reach port $p can see the sign-in page and your login password in transit."
  say "Prefer a private network address, Tailscale (100.64.0.0/10), a firewall, or an HTTPS reverse proxy in front of Boss Man."
  say "A one-time setup code is still required to create the first owner account."
}
if [ "$fresh" = 1 ] && [ -z "$host" ]; then
  if [ "$yes" = 1 ]; then
    host=127.0.0.1
  elif { : <"$tty_file"; } 2>/dev/null; then
    echo
    echo "Which address should the Boss Man web page listen on?"
    hint="$(hostname -I 2>/dev/null || true)"; hint="${hint%% *}"
    if [ -n "$hint" ]; then
      echo "  This machine's address on your network ($hint is the first one it reports) lets other computers open it; 0.0.0.0 means every address."
    else
      echo "  This machine's address on your network (the first one 'hostname -I' prints) lets other computers open it; 0.0.0.0 means every address."
    fi
    echo "  Press Enter for 127.0.0.1: only a browser on this machine can open it."
    printf 'Address [127.0.0.1]: '
    read -r host <"$tty_file" || true
    host="${host:-127.0.0.1}"
    valid_host "$host" || die "'$host' is not an address or host name. Nothing was made; run this again."
  else
    die "there is no terminal to ask for the address on. Run this again and give it: in the command you pasted, type '--host <address>' right after '--version \"\$V\"' (if you run the saved file, add it after the file's name). The address is this machine's address on your network, or 0.0.0.0 for every address, or 127.0.0.1 for this machine only. Nothing was made."
  fi
fi

mkdir -p "$dir" || die "could not make the folder $dir (see above). Choose a folder you can write to with --dir <folder>."
dir="$(cd "$dir" && pwd)"
cd "$dir"
say "install folder: $dir"
if [ "$fresh" = 0 ]; then
  kept+=("$compose and images.env (the release you installed; update it with Settings → Server and runner → Updates, not by running this again)")
fi

fetch_release_files() {
  local tag base tmp
  if [ -n "${BOSSMAN_INSTALL_FILES:-}" ]; then
    tmp="$(mktemp -d "$dir/.install-files.XXXXXX")"
    cp "$BOSSMAN_INSTALL_FILES/$compose" "$BOSSMAN_INSTALL_FILES/images.env" "$tmp/" || { rm -rf "$tmp"; die "BOSSMAN_INSTALL_FILES does not hold $compose and images.env."; }
    mv "$tmp/$compose" "$tmp/images.env" "$dir/"; rmdir "$tmp"
    made+=("copied $compose and images.env from $BOSSMAN_INSTALL_FILES")
    return
  fi
  if [ -n "$version" ]; then
    tag="v$version"
  else
    say "looking for the newest release of $repo"
    local feed
    # The releases feed, not api.github.com: the API answers one address only 60 times an hour, shared by everyone behind it (BOS-4825).
    feed="$(curl -fsSL "https://github.com/$repo/releases.atom")" \
      || die "GitHub did not answer the question for the newest release. Wait a few minutes and run this again, or pick one with --version."
    # The same read as the guide's by-hand line: the feed lists releases newest first, pre-releases included.
    tag="$(grep -o 'releases/tag/v[0-9][0-9A-Za-z.-]*' <<<"$feed" | head -n 1 | cut -d / -f 3 || true)"
    [[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || die "could not read a release tag from GitHub's answer (got '${tag:0:40}'). Run this again with --version <x.y.z>."
  fi
  base="https://github.com/$repo/releases/download/$tag"
  say "downloading release $tag"
  tmp="$(mktemp -d "$dir/.install-files.XXXXXX")"
  local f
  for f in "$compose" images.env; do
    curl -fsSL -o "$tmp/$f" "$base/$f" || { rm -rf "$tmp"; die "could not download $base/$f. Does release $tag exist, and has it any image install files?"; }
  done
  if command -v "$cosign" >/dev/null 2>&1; then
    for f in "$compose" images.env; do
      curl -fsSL -o "$tmp/$f.sigstore.json" "$base/$f.sigstore.json" || { rm -rf "$tmp"; die "could not download the signature $base/$f.sigstore.json."; }
      if ! "$cosign" verify-blob --bundle "$tmp/$f.sigstore.json" --certificate-oidc-issuer https://token.actions.githubusercontent.com \
        --certificate-identity "https://github.com/$repo/.github/workflows/release.yml@refs/heads/main" "$tmp/$f" >"$tmp/cosign.log" 2>&1; then
        tail -n 5 "$tmp/cosign.log" >&2; rm -rf "$tmp"
        die "the signature of $f does not match the release. Nothing was installed."
      fi
    done
    made+=("checked the signatures of $compose and images.env with cosign")
  else
    made+=("did not check the signatures: cosign is not installed (it is optional; the guide shows the two commands to check them yourself)")
  fi
  mv "$tmp/$compose" "$tmp/images.env" "$dir/"; rm -rf "$tmp"
  made+=("downloaded release $tag: $compose and images.env")
}
[ "$fresh" = 0 ] || fetch_release_files

# 3. The address goes into images.env (new installs only).
if [ "$fresh" = 1 ]; then
  {
    echo
    echo "# Set by install-images.sh: where the web page listens. Change them here, then run the start command again."
    echo "BOSSMAN_BIND=$host"
    [ -z "$port" ] || echo "BOSSMAN_HOST_PORT=$port"
    # Login over plain http needs this; it is needed only when another computer opens the page.
    loopback "$host" || echo "BOSSMAN_INSECURE_COOKIES=1"
    [ -z "${BOSSMAN_DOCKER_SOCK:-}" ] || echo "BOSSMAN_DOCKER_SOCK=$sock"
    if [ "$hostkind" = lxc ]; then
      # BOS-3691: many LXC containers cannot load the firewall rules the network guard needs. "auto" would then start agents with no
      # guard, on your home network; "enforce" starts none. Change it to auto here only if you accept that, then run `docker rm -f <project>-launcher` (compose does not own the launcher, so
      # the start command alone leaves it on the old setting) and the start command again.
      echo "# Set by install-images.sh on an LXC container: no agent runs unless the network guard loads."
      echo "BOSSMAN_NETGUARD=enforce"
    fi
  } >>images.env
  made+=("wrote the address ($host) into images.env")
  [ "$hostkind" != lxc ] || made+=("set BOSSMAN_NETGUARD=enforce in images.env (this is an LXC container: no agent runs unless the network guard loads)")
else
  [ -z "$host$port" ] || say "ignoring --host and --port: images.env already exists, so its settings are kept. Edit BOSSMAN_BIND and BOSSMAN_HOST_PORT there."
  host="$(grep -s '^BOSSMAN_BIND=' images.env | tail -n 1 | cut -d= -f2- || true)"; host="${host:-127.0.0.1}"
  port="$(grep -s '^BOSSMAN_HOST_PORT=' images.env | tail -n 1 | cut -d= -f2- || true)"
fi
port="${port:-$(grep -s '^BOSSMAN_HOST_PORT=' images.env | tail -n 1 | cut -d= -f2- || true)}"; port="${port:-3100}"
public_addrs="$(public_host_addrs "$host" || true)"
if [ -n "$public_addrs" ]; then
  echo
  warn_public_host "$host" "$public_addrs" "$port"
fi

# 4. The keys. The setup step never replaces a file that exists, and says which it made and which it kept.
say "making the keys (safe to repeat: it never replaces a key that exists)"
setup_log="" up_log=""
trap 'rm -f "$setup_log" "$up_log" "${probe_log:-}"' EXIT
setup_log="$(mktemp "$dir/.install-setup.XXXXXX")"
up_log="$(mktemp "$dir/.install-up.XXXXXX")"
if ! dc run --rm setup >"$setup_log" 2>&1; then
  cat "$setup_log" >&2
  ! lxc_runtime_refusal "$setup_log" || die_lxc
  die "making the keys failed (see above). Nothing was started. If it says it cannot pull an image, check the internet access and run 'docker login', then run this again. The guide \"Install from ready-made images\" has more under \"If something goes wrong\"."
fi
if grep -q '^Created ' "$setup_log"; then made+=("made the keys: $(grep '^Created ' "$setup_log" | sed 's/^Created //' | paste -sd, - | sed 's/,/, /g')"); fi
if grep -q '^Kept ' "$setup_log"; then kept+=("the keys: $(grep '^Kept ' "$setup_log" | sed 's/^Kept \(.*\) (already.*$/\1/' | paste -sd, - | sed 's/,/, /g') (never replaced)"); fi
setup_code="$(grep -m1 '^One-time setup code: ' "$setup_log" | sed 's/^One-time setup code: //' || true)"

# 5. Start. Compose starts the database, its backup, the proxy and the updater; the updater makes the server and the launcher.
say "starting Boss Man (the first start downloads the images and takes a few minutes)"
if ! dc up -d 2>&1 | tee "$up_log"; then
  ! lxc_runtime_refusal "$up_log" || die_lxc
  die "the start command failed (see above). Running this again is safe."
fi

# 6. Wait for the server: a deadline, not a fixed sleep.
probe="$host"; [ "$host" != 0.0.0.0 ] || probe=127.0.0.1
url="http://$probe:$port/api/health"
wait_s="${BOSSMAN_INSTALL_WAIT:-900}"
deadline=$((SECONDS + wait_s)); next_note=$((SECONDS + 60))
until curl -fsS "$url" >/dev/null 2>&1; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    die "the server did not answer at $url within $((wait_s / 60)) minutes. See what the updater is waiting for: cd $dir && docker compose --env-file images.env -f $compose logs --tail 30 updater . Running this again is safe."
  fi
  if [ "$SECONDS" -ge "$next_note" ]; then say "still starting (Boss Man is downloading its own parts; the first start can take several minutes)"; next_note=$((SECONDS + 60)); fi
  sleep 3
done

# 7. What happened, and what to do next.
echo
if [ "${#made[@]}" -gt 0 ]; then say "done in this run:"; for m in "${made[@]}"; do echo "  - $m"; done; fi
if [ "${#kept[@]}" -gt 0 ]; then say "kept as it was:"; for k in "${kept[@]}"; do echo "  - $k"; done; fi
shown="$host"
echo
if [ "$host" = 0.0.0.0 ]; then
  # Every address of the machine: name the first one `hostname -I` prints, as the guide does (it does not exist on macOS).
  addrs="$(hostname -I 2>/dev/null || true)"
  first="${addrs%% *}"
  if [ -n "$first" ]; then
    say "Boss Man is running. Open http://$first:$port in a browser and make the owner account."
    say "This machine's addresses are: $addrs. The first is usually the one to use (192.168.x.x or 10.x.x.x); the 172.x.x.x ones belong to Docker."
  else
    say "Boss Man is running. Open http://<this machine's address>:$port in a browser and make the owner account."
  fi
else
  say "Boss Man is running. Open http://$shown:$port in a browser and make the owner account."
fi
if [ -n "$setup_code" ]; then
  say "One-time setup code: $setup_code"
  say 'Enter this code on the "Create owner account" page. If you already have an owner account, ignore it: it no longer works.'
fi
if [ -n "$public_addrs" ]; then
  echo
  warn_public_host "$host" "$public_addrs" "$port"
fi
if [ "$hostkind" = lxc ]; then
  echo
  say "This is an LXC container. Many cannot load the firewall rules of the network guard, which keeps agents off your home network."
  if [ "$(grep -s '^BOSSMAN_NETGUARD=' images.env | tail -n 1 | cut -d= -f2- || true)" = enforce ]; then
    say "Open Settings → Server and runner → Runner: it shows whether the guard is on. images.env says BOSSMAN_NETGUARD=enforce, so no agent runs until it is."
  else
    say "Open Settings → Server and runner → Runner: it shows whether the guard is on. images.env does not say BOSSMAN_NETGUARD=enforce, so agents may run without it."
  fi
fi
echo
if grep -q '^Created ' "$setup_log"; then
  say "Now copy the keys to another machine or an external disk. Without them, stored secrets cannot be read again:"
  sed -n '/^Setup is done/,$p' "$setup_log"
else
  # BOS-3669 (infra review): every run that ends well says this, not only the run that made the keys. A first run can die at the
  # health wait (a slow pull, Ctrl-C); the rerun then keeps the keys and must still put the one thing that cannot be recreated in front of the owner.
  say "The keys were already there. If you have not copied them to another machine or an external disk yet, do it now. Without them, stored secrets cannot be read again:"
  # The setup step's first line says the keys were just made; drop it, keep the volume names and the copy command.
  sed -n '/^Setup is done/,$p' "$setup_log" | tail -n +2
fi
