#!/usr/bin/env bash
# One-command first install from the ready-made images (BOS-3669): docs/35-install-from-images.md sections 1 to 3 in one script.
# It is the images route's twin of scripts/install.sh (the build-from-source route, BOS-1579). Every release publishes it, signed,
# beside docker-compose.images.yml and images.env, so nothing needs a checkout of the source:
#
#   curl -fsSL "https://github.com/<owner>/<repo>/releases/download/<newest tag>/install-images.sh" | bash
#   (the guide's command finds the newest tag itself; to give options, end it with: | bash -s -- --host <address>)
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
#     --dir      the folder to install in (default ~/boss-man)
#     --version  a release to install, like 0.1.0-beta.3 (default: the newest, pre-releases included)
#     --yes      never ask a question (without --host, listen on 127.0.0.1)
# Settings in the environment: BOSSMAN_DOCKER_SOCK (the Docker socket, when it is not /var/run/docker.sock; it is written into
# images.env), BOSSMAN_INSTALL_REPO (the GitHub repository to read releases from), BOSSMAN_INSTALL_WAIT (seconds to wait for the server).
# Test hooks: BOSSMAN_INSTALL_FILES (a folder holding docker-compose.images.yml and images.env, used instead of a download),
# BOSSMAN_INSTALL_TTY (the file the question is read from, default /dev/tty), BOSSMAN_INSTALL_COSIGN (the cosign command, default cosign).
set -euo pipefail

repo="${BOSSMAN_INSTALL_REPO:-Leonfinn/Boss_Man}"
sock="${BOSSMAN_DOCKER_SOCK:-/var/run/docker.sock}"
tty_file="${BOSSMAN_INSTALL_TTY:-/dev/tty}"
cosign="${BOSSMAN_INSTALL_COSIGN:-cosign}"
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
  --dir      the folder to install in (default ~/boss-man)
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
[ -n "$dir" ] || dir="${HOME:?HOME is not set; use --dir <folder>}/boss-man"

# Preflight: everything that is missing, at once, with what to do.
missing=()
for t in docker curl; do command -v "$t" >/dev/null 2>&1 || missing+=("$t"); done
[ "${#missing[@]}" -eq 0 ] || die "missing on this machine: ${missing[*]}. Install Docker first (https://github.com/$repo/blob/main/docs/35-install-from-images.md, \"Install Docker\"), then run this again."
docker compose version >/dev/null 2>&1 || die "'docker compose' (Compose v2) does not work. Install the Docker Compose plugin and run this again."
docker info >/dev/null 2>&1 || die "Docker does not answer for this user. Is Docker running? If it says 'permission denied', add yourself to the docker group (sudo usermod -aG docker \$USER), log out and in again, or run this with sudo."
[ -e "$sock" ] || die "no Docker socket at $sock. If Docker keeps it elsewhere, run this again with BOSSMAN_DOCKER_SOCK=<path>."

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
    die "there is no terminal to ask for the address on. Run this again and give it: add '-s -- --host <address>' after 'bash' (the address is this machine's address on your network, or 0.0.0.0 for every address, or 127.0.0.1 for this machine only). Nothing was made."
  fi
fi

mkdir -p "$dir"; dir="$(cd "$dir" && pwd)"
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
    local json
    json="$(curl -fsS "https://api.github.com/repos/$repo/releases")" \
      || die "GitHub did not answer the question for the newest release, often because it limits how often one address can ask. Wait a few minutes and run this again, or pick one with --version."
    # The same read as the guide's by-hand line: the API lists releases newest first, pre-releases included.
    tag="$(grep -m1 '"tag_name"' <<<"$json" | cut -d '"' -f 4 || true)"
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
  } >>images.env
  made+=("wrote the address ($host) into images.env")
else
  [ -z "$host$port" ] || say "ignoring --host and --port: images.env already exists, so its settings are kept. Edit BOSSMAN_BIND and BOSSMAN_HOST_PORT there."
  host="$(grep -s '^BOSSMAN_BIND=' images.env | tail -n 1 | cut -d= -f2- || true)"; host="${host:-127.0.0.1}"
  port="$(grep -s '^BOSSMAN_HOST_PORT=' images.env | tail -n 1 | cut -d= -f2- || true)"
fi
port="${port:-$(grep -s '^BOSSMAN_HOST_PORT=' images.env | tail -n 1 | cut -d= -f2- || true)}"; port="${port:-3100}"

# 4. The keys. The setup step never replaces a file that exists, and says which it made and which it kept.
say "making the keys (safe to repeat: it never replaces a key that exists)"
setup_log="$(mktemp "$dir/.install-setup.XXXXXX")"
trap 'rm -f "$setup_log"' EXIT
if ! dc run --rm setup >"$setup_log" 2>&1; then
  cat "$setup_log" >&2
  die "making the keys failed (see above). Nothing was started. If it says it cannot pull an image, check the internet access and run 'docker login', then run this again. The guide \"Install from ready-made images\" has more under \"If something goes wrong\"."
fi
if grep -q '^Created ' "$setup_log"; then made+=("made the keys: $(grep '^Created ' "$setup_log" | sed 's/^Created //' | paste -sd, - | sed 's/,/, /g')"); fi
if grep -q '^Kept ' "$setup_log"; then kept+=("the keys: $(grep '^Kept ' "$setup_log" | sed 's/^Kept \(.*\) (already.*$/\1/' | paste -sd, - | sed 's/,/, /g') (never replaced)"); fi

# 5. Start. Compose starts the database, its backup, the proxy and the updater; the updater makes the server and the launcher.
say "starting Boss Man (the first start downloads the images and takes a few minutes)"
dc up -d || die "the start command failed (see above). Running this again is safe."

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
