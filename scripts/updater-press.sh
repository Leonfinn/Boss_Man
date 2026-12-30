#!/usr/bin/env bash
# BOS-4805: presses Update for real. Installs one published release from its ready-made images, sends the updater the same request the
# Update button sends, waits for the whole update, and checks what a person would find afterwards: the server, the launcher and the
# updater are the new release's, the owner account made before the update is still there, and the *new* updater (the one the old one
# made to replace itself) can download and check a signed release too, so the button also works next time. Then it types the plain start
# command again, as an owner does (BOS-4820).
#
#   scripts/updater-press.sh --from 0.1.0-beta.6 --to 0.1.0-beta.7 --compose docker-compose.images.yml --updater boss-man-updater:press
#   --from, --to     two published releases, older and newer
#   --compose        an install file to use instead of the older release's own
#   --updater        an updater image to start with instead of the older release's own: a name on this machine (it is passed through a
#                    throwaway registry, because an updater only replaces one that came by digest) or a full name@sha256:...
#   --soak           seconds the new version is watched before the old one is stopped (default 900, as installed)
#   --wait           seconds to wait for the whole update on top of that (default 1800)
#   --by-hand        update the way the guide tells the owner of an install whose button cannot work: install the older release exactly
#                    as published, then paste the guide's own block (taken from the guide, unchanged). The new updater then moves the
#                    server by itself. Only what the block downloads is supplied here: --to's files, with --compose and --updater.
#                    The block is pasted twice: the first time the copy of the old files fails halfway, as on a full disk.
#   --print-block    print the guide's block and stop (scripts/update-by-hand-guide.test.sh runs it without Docker)
# Without --compose and --updater, a release whose own updater has no temporary folder (0.1.0-beta.7 and older: its button cannot
# work) is started with the newer release's install file and updater, and the output says so.
#
# Settings: PRESS_HOST_PORT and PRESS_PORTAL_PORT (31200, 31201, on 127.0.0.1 only), PRESS_SUBNET (172.30.1: three numbers of a free
# private network), PRESS_REPO (the GitHub repository), BOSSMAN_DOCKER_SOCK, PRESS_START_CHECKS=1 (test the start command after the
# update even when neither release has the fix for it and no --updater is given: it then fails, which shows the fault).
# Needs docker with compose, jq and curl; checks the downloads with cosign when it is there. It uses its own compose project
# (bmpress<number>) and removes that project's containers, networks and volumes at the end, so it is safe beside a real install.
# Downloaded images (several GB) stay on the machine. Prints no key, password or environment.
# SC2015: ok and bad only print and set a flag. SC2317: remove runs from the EXIT trap.
# shellcheck disable=SC2015,SC2317
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

die() { echo "updater-press: $*" >&2; exit 2; }
GUIDE=apps/site/src/guides/updates-and-backups.md
guide_block() { # the one command block under "Updating when the Install button fails"
  awk '/^### /{ in_part = ($0 == "### Updating when the Install button fails") } in_part && /^```/{ if (inside) exit; inside = 1; next } inside' "$GUIDE"
}
[ "${1:-}" != --print-block ] || { guide_block; exit 0; }
from="" to="" compose="" updater="" soak=900 wait_s=1800 by_hand=0
while [ "$#" -gt 0 ]; do
  if [ "$1" = --by-hand ]; then by_hand=1; shift; continue; fi
  [ "$#" -ge 2 ] || die "$1 needs a value (see the top of this file)"
  case "$1" in
    --from) from="${2#v}" ;;
    --to) to="${2#v}" ;;
    --compose) compose="$2" ;;
    --updater) updater="$2" ;;
    --soak) soak="$2" ;;
    --wait) wait_s="$2" ;;
    *) die "unknown option '$1' (see the top of this file)" ;;
  esac
  shift 2
done
asked_updater="$updater" # $updater is also filled in below, for a release whose own button cannot work
VERSION_RE='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$'
[[ "$from" =~ $VERSION_RE ]] && [[ "$to" =~ $VERSION_RE ]] || die "--from and --to each need a release like 0.1.0-beta.7"
[[ "$soak" =~ ^[0-9]+$ ]] && [[ "$wait_s" =~ ^[0-9]+$ ]] || die "--soak and --wait are whole seconds"
[ -z "$compose" ] || [ -s "$compose" ] || die "there is no install file at $compose"
for t in docker jq curl; do command -v "$t" >/dev/null || die "$t is missing on this machine"; done
docker info --format 'Docker {{.ServerVersion}} on {{.Architecture}}' || die "Docker does not answer"

repo="${PRESS_REPO:-Leonfinn/Boss_Man}"
net="${PRESS_SUBNET:-172.30.1}"
port="${PRESS_HOST_PORT:-31200}"
P="bmpress$$"
UP="$P-updater"
T="$(mktemp -d)"
fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fail=1; }
say() { echo "     $1"; }
unset COMPOSE_FILE COMPOSE_PROFILES COMPOSE_PROJECT_NAME
files=()
dc() { docker compose -p "$P" --env-file "$T/images.env" "${files[@]}" "$@" </dev/null; }

remove() {
  # On a failure, what the updater said comes first: it is gone after this.
  if [ "$fail" -ne 0 ]; then
    docker ps -a --filter "label=com.bossman.install=$P" --format '{{.Names}}  {{.Status}}' | sed 's/^/     | /'
    for c in "$UP" "$UP-old" "$UP-next"; do
      [ -n "$(docker ps -aq --filter "name=^$c\$")" ] || continue
      echo "     | --- $c"; docker logs --tail 40 "$c" 2>&1 | cut -c1-300 | sed 's/^/     | /'
    done
  fi
  # Docker gives a container an unnamed volume for each folder its image declares and nothing is mounted on (the backup service has one:
  # Postgres's data folder, which it never uses). No name shows whose they are, so they are listed while the containers still exist.
  # -v below takes most of them away with their container, but not one that compose passed on to a remade container, as the guide's
  # block does to the backup service: Docker then takes it for a volume with a name and keeps it. Those are removed by name.
  local left end=$((SECONDS + 60))
  mine '{{.ID}}' | xargs -r docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}' \
    | grep -xE '[0-9a-f]{64}' | sort -u >"$T/unnamed.txt"
  {
    # The updater and the launcher first (they make containers), then everything of this install twice, then compose's own.
    docker rm -f -v "$UP" "$UP-next" "$P-launcher"
    mine '{{.ID}}' | xargs -r docker rm -f -v
    mine '{{.ID}}' | xargs -r docker rm -f -v
    [ "${#files[@]}" -eq 0 ] || dc down -v --remove-orphans
  } >"$T/remove.log" 2>&1
  # Tried again for up to a minute: a container that is still being removed keeps its volumes and networks in use.
  while :; do
    { volumes_left | xargs -r docker volume rm; docker network ls -q --filter "name=^${P}_" | xargs -r docker network rm; } >>"$T/remove.log" 2>&1
    left="$(left_behind)"
    [ -n "$left" ] && [ "$SECONDS" -lt "$end" ] || break
    sleep 2
  done
  [ -z "$left" ] || { cat "$T/remove.log"; echo "FAIL this test left these containers, volumes or networks of $P behind:"; echo "     | ${left//$'\n'/$'\n     | '}"; fail=1; }
  rm -rf "$T"
}
# mine <format>: this test's containers. Two labels, because the backup service has only compose's own in 0.1.0-beta.7 and older.
mine() {
  local f
  for f in "label=com.bossman.install=$P" "label=com.docker.compose.project=$P" "name=^$P-registry\$"; do docker ps -a --filter "$f" --format "$1"; done | sort -u
}
volumes_left() { # the names of this test's volumes that still exist
  docker volume ls -q >"$T/volumes.log" || return
  grep "^${P}_" "$T/volumes.log"
  grep -xF -f "$T/unnamed.txt" "$T/volumes.log"
}
left_behind() { # everything of this test that still exists, one a line
  docker volume ls -q >"$T/volumes.log" || { echo "not known: Docker does not answer"; return; }
  mine 'container {{.Names}}'
  volumes_left | sed 's/^/volume /'
  docker network ls --filter "name=^${P}_" --format 'network {{.Name}}'
}
finish() {
  local rc=$?
  trap - EXIT
  [ "$rc" -eq 0 ] || fail=1
  remove
  [ "$fail" -eq 0 ] && echo "updater-press: everything passed" || echo "updater-press: FAILED (see the FAIL lines above)"
  exit "$fail"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# download <version> <folder> <file>...: a release's files, each checked against its signature when cosign is here.
download() {
  local v="$1" d="$2" f base; shift 2
  base="https://github.com/$repo/releases/download/v$v"
  mkdir -p "$d"
  for f in "$@"; do
    curl -fsSL --retry 3 -o "$d/$f" "$base/$f" || { bad "could not download $f of release $v"; exit 1; }
    command -v cosign >/dev/null || continue
    curl -fsSL --retry 3 -o "$d/$f.sigstore.json" "$base/$f.sigstore.json" || { bad "could not download the signature of $f of release $v"; exit 1; }
    cosign verify-blob --bundle "$d/$f.sigstore.json" --certificate-oidc-issuer https://token.actions.githubusercontent.com \
      --certificate-identity "https://github.com/$repo/.github/workflows/release.yml@refs/heads/main" "$d/$f" >"$T/cosign.log" 2>&1 \
      || { cat "$T/cosign.log"; bad "the signature of $f of release $v does not match"; exit 1; }
  done
}
download "$from" "$T/from" docker-compose.images.yml images.env
download "$to" "$T/to" docker-compose.images.yml images.env release.json
digest_of() { jq -r --arg n "boss-man-$1" '.images[] | select(.name == $n) | .digest' "$T/to/release.json"; }

settings() { # <folder of a release's files>: its images.env with this test's own lines, as an owner adds theirs
  cat "$1/images.env"
  echo
  echo "BOSSMAN_BIND=127.0.0.1"
  echo "BOSSMAN_HOST_PORT=$port"
  echo "BOSSMAN_PORTAL_HOST_PORT=${PRESS_PORTAL_PORT:-31201}"
  echo "BOSSMAN_FRONT_SUBNET=$net.64/28"
  echo "BOSSMAN_FRONT_RANGE=$net.72/29"
  echo "BOSSMAN_FRONT_PROXY_IP=$net.66"
  [ -z "${BOSSMAN_DOCKER_SOCK:-}" ] || echo "BOSSMAN_DOCKER_SOCK=$BOSSMAN_DOCKER_SOCK"
  # The guide's block is run without -p, so it reads the project's name here, as on an install with a name of its own.
  [ "$by_hand" = 0 ] || echo "COMPOSE_PROJECT_NAME=$P"
}
settings "$T/from" >"$T/images.env"

# Which install file and which updater does it start with?
docker compose --env-file "$T/images.env" -f "$T/from/docker-compose.images.yml" config --format json >"$T/from.json" || { bad "the install file of release $from cannot be read"; exit 1; }
if [ "$by_hand" = 1 ]; then compose="${compose:-$T/to/docker-compose.images.yml}"
elif [ -z "$compose$updater" ] && jq -e '(.services.updater.tmpfs // []) | length == 0' "$T/from.json" >"$T/temp.log"; then
  say "NOTE: release $from's own Update button cannot work (its updater has nowhere to write a temporary file), so this test starts with"
  say "      the server of $from and the install file and updater of $to. It therefore does not show the updater replacing itself."
  compose="$T/to/docker-compose.images.yml"
  updater="$(sed -n 's/^BOSSMAN_REGISTRY=//p' "$T/to/images.env" | tail -n 1)/boss-man-updater@$(digest_of updater)"
fi
compose="${compose:-$T/from/docker-compose.images.yml}"
if [ -n "$updater" ] && [[ "$updater" != *@sha256:* ]]; then
  docker run -d --name "$P-registry" --label "com.bossman.install=$P-registry" -p 127.0.0.1::5000 registry:2.8.3 >"$T/registry.log" 2>&1 \
    || { cat "$T/registry.log"; bad "could not start the throwaway registry"; exit 1; }
  reg="$(docker port "$P-registry" 5000/tcp | head -n 1)"
  curl -fsS --retry 30 --retry-delay 1 --retry-all-errors -o "$T/registry.txt" "http://$reg/v2/" || { bad "the throwaway registry does not answer"; exit 1; }
  { docker tag "$updater" "$reg/press/boss-man-updater:press" && docker push "$reg/press/boss-man-updater:press"; } >"$T/push.log" 2>&1 \
    || { cat "$T/push.log"; bad "could not pass $updater through the throwaway registry"; exit 1; }
  pushed="$(docker inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$reg/press/boss-man-updater:press" | grep -F "$reg/press/boss-man-updater@" | head -n 1)"
  docker rmi "$reg/press/boss-man-updater:press" >"$T/untag.log" 2>&1 || cat "$T/untag.log"
  [ -n "$pushed" ] || { bad "the throwaway registry gave no digest for $updater"; exit 1; }
  say "the updater under test is $updater, as $pushed"
  updater="$pushed"
fi
use_files() { # <install file> <updater image, or empty for the install file's own>
  cp "$1" "$T/docker-compose.images.yml"
  {
    echo "services:"
    echo "  updater:"
    [ -z "$2" ] || echo "    image: $2"
    echo "    environment:"
    echo "      UPDATER_SOAK_SECONDS: \"$soak\""
  } >"$T/press.yml"
  files=(-f "$T/docker-compose.images.yml" -f "$T/press.yml")
}
if [ "$by_hand" = 1 ]; then use_files "$T/from/docker-compose.images.yml" ""; else use_files "$compose" "$updater"; fi

health() { curl -fsS --max-time 5 "http://127.0.0.1:$port/api/ready" 2>"$T/health.err"; }
# wait_for <seconds> <what> <command...>: polls until the command succeeds.
wait_for() {
  local end=$((SECONDS + $1)) what="$2"; shift 2
  until "$@" >"$T/wait.log" 2>&1; do
    if [ "$SECONDS" -ge "$end" ]; then tail -n 5 "$T/wait.log" | cut -c1-300; bad "$what"; return 1; fi
    sleep 3
  done
}

echo "--- Installing release $from"
dc run --rm setup >"$T/setup.log" 2>&1 || { tail -n 20 "$T/setup.log" | grep -vi 'code' | cut -c1-300; bad "the setup step failed"; exit 1; }
dc up -d >"$T/up.log" 2>&1 || { tail -n 20 "$T/up.log" | cut -c1-300; bad "the start command failed"; exit 1; }
wait_for "$wait_s" "release $from did not answer in $wait_s seconds" health || exit 1
at_start="$(health | jq -r .version)"
[ "$at_start" = "$from" ] && ok "release $from is installed and answers" || { bad "the installed server says it is '$at_start', not $from"; exit 1; }
launcher_runs() { [ "$(docker inspect -f '{{.State.Running}}' "$P-launcher")" = true ]; }
wait_for 300 "the launcher of $from did not start" launcher_runs || exit 1

# Something of the owner's to look for afterwards: the owner account. The password is made here, used once and never shown.
code="$(sed -n 's/^One-time setup code: //p' "$T/setup.log" | head -n 1)"
pass="$(head -c 30 /dev/urandom | base64 | tr -d '/+=\n')"
printf '{"username":"press-test","password":"%s"%s}' "$pass" "${code:+,\"setupCode\":\"$code\"}" \
  | curl -sS -o "$T/owner.json" -w '%{http_code}' -H 'content-type: application/json' --data-binary @- "http://127.0.0.1:$port/api/setup" >"$T/owner.code"
unset pass code
needs_setup() { curl -fsS --max-time 10 "http://127.0.0.1:$port/api/setup" | jq -r .needsSetup; }
[ "$(cat "$T/owner.code")" = 201 ] && [ "$(needs_setup)" = false ] && ok "made an owner account on $from" \
  || { bad "could not make an owner account: $(cat "$T/owner.code") $(cut -c1-300 "$T/owner.json")"; exit 1; }

# The updater, asked the way the button does: from inside the running server, with the address and the key file the server uses.
ask() { # <GET|POST> <path> [body]
  local c out="no server is running"
  for c in blue green; do
    [ "$(docker inspect -f '{{.State.Running}}' "$P-server-$c" 2>&1)" = true ] || continue
    out="$(docker exec "$P-server-$c" node -e '
const fs = require("fs"); const [m, p, b] = process.argv.slice(1);
const key = fs.readFileSync(process.env.BOSSMAN_UPDATER_KEY_FILE, "utf8").trim();
fetch(process.env.BOSSMAN_UPDATER_URL + p, { method: m, headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: b || undefined, signal: AbortSignal.timeout(10000) })
  .then(async (r) => { console.log(r.status + " " + (await r.text())); process.exit(0); })
  .catch((e) => { console.log("no answer: " + (e.cause?.code ?? e.name)); process.exit(1); });' "$@" 2>&1)" && break
  done
  echo "$out"
}
updater_digest() { docker inspect -f '{{.Config.Image}}' "$UP" 2>&1 | sed 's/.*@//'; }
launcher_digest() { docker inspect -f '{{.Config.Image}}' "$P-launcher" 2>&1 | sed 's/.*@//'; }

if [ "$by_hand" = 1 ]; then
  echo "--- Pasting the guide's block, and waiting for the server to move to $to by itself"
  mkdir -p "$T/served" "$T/bin"
  guide_block >"$T/block.sh"
  grep -q 'docker compose .* up -d' "$T/block.sh" || { bad "the guide's block was not found in $GUIDE"; exit 1; }
  cp "$T/to/images.env" "$T/served/images.env"
  # The install file as released, with this test's shorter watch and, when given, the updater under test.
  sed -e "s|^      UPDATER_REPO: .*|&\n      UPDATER_SOAK_SECONDS: \"$soak\"|" ${updater:+-e "s|^    image: .*/boss-man-updater@.*|    image: $updater|"} \
    "$compose" >"$T/served/docker-compose.images.yml"
  grep -q 'UPDATER_SOAK_SECONDS' "$T/served/docker-compose.images.yml" && { [ -z "$updater" ] || grep -qF "image: $updater" "$T/served/docker-compose.images.yml"; } \
    || { bad "could not put this test's settings into the install file"; exit 1; }
  # Stands in for curl while the block runs: the newest release is --to, and its files are the ones above.
  cat >"$T/bin/curl" <<EOF
#!/usr/bin/env bash
out="" url=""
while [ "\$#" -gt 0 ]; do case "\$1" in -o) out="\$2"; shift ;; -*) ;; *) url="\$1" ;; esac; shift; done
case "\$url" in
  https://github.com/$repo/releases.atom) echo 'releases/tag/v$to' ;;
  https://github.com/$repo/releases/download/v$to/images.env) cp "$T/served/images.env" "\$out" ;;
  https://github.com/$repo/releases/download/v$to/docker-compose.images.yml) cp "$T/served/docker-compose.images.yml" "\$out" ;;
  *) echo "updater-press: the guide's block asked for \$url" >&2; exit 22 ;;
esac
EOF
  chmod +x "$T/bin/curl"
  # First a paste whose copy of the old files fails halfway: one file is copied, then the disk is "full". It must stop there with
  # nothing changed, and must not leave a half copy that the next paste takes for a whole one (it would then replace the only originals).
  mkdir -p "$T/full-disk"
  cat >"$T/full-disk/cp" <<EOF
#!/usr/bin/env bash
case "\${*: -1}" in
  files-before-update*) "$(command -v cp)" "\$1" "\${*: -1}"; echo "cp: No space left on device (made up by this test)" >&2; exit 1 ;;
esac
exec "$(command -v cp)" "\$@"
EOF
  chmod +x "$T/full-disk/cp"
  cp "$T/images.env" "$T/images.env.first"
  updater_before="$(docker inspect -f '{{.Id}} {{.State.StartedAt}}' "$UP")"
  if (cd "$T" && PATH="$T/full-disk:$T/bin:$PATH" bash block.sh </dev/null) >"$T/block.log" 2>&1; then bad "the guide's block went on after the copy of the old files failed"; exit 1; fi
  grep -q 'made up by this test' "$T/block.log" || { tail -n 20 "$T/block.log" | cut -c1-300; bad "the guide's block failed before it copied the old files"; exit 1; }
  [ ! -e "$T/files-before-update" ] && cmp -s "$T/images.env.first" "$T/images.env" && cmp -s "$T/from/docker-compose.images.yml" "$T/docker-compose.images.yml" \
    && [ "$(docker inspect -f '{{.Id}} {{.State.StartedAt}}' "$UP")" = "$updater_before" ] \
    && ok "when the copy of the old files fails halfway, the block stops, and the files and the updater are as they were" \
    || { bad "a failed copy of the old files left a half copy, or changed the files or the updater"; exit 1; }
  # Then the same paste again, with nothing in its way.
  (cd "$T" && PATH="$T/bin:$PATH" bash block.sh </dev/null) >"$T/block.log" 2>&1 || { tail -n 20 "$T/block.log" | cut -c1-300; bad "the guide's block failed"; exit 1; }
  say "it ended with: $(tail -n 1 "$T/block.log" | cut -c1-300)"
  files=(-f "$T/docker-compose.images.yml")
  grep -qxF "BOSSMAN_HOST_PORT=$port" "$T/images.env" && grep -qxF "BOSSMAN_VERSION=$to" "$T/images.env" && ok "the guide's block works, and it carried the owner's own settings across" \
    || { bad "the guide's block lost the owner's settings or did not bring the new release's"; exit 1; }
  cmp -s "$T/from/docker-compose.images.yml" "$T/files-before-update/docker-compose.images.yml" && cmp -s "$T/images.env.first" "$T/files-before-update/images.env" \
    && ok "it kept a whole copy of both old files" || bad "it kept no whole copy of the old files"
  first_updater="$(docker inspect -f '{{.Id}}' "$UP")"
  began_with="$(updater_digest)"
else
  echo "--- Pressing Update to $to"
  first_updater="$(docker inspect -f '{{.Id}}' "$UP")"
  began_with="$(updater_digest)"
  answer="$(ask POST /move "{\"version\":\"$to\",\"serverDigest\":\"$(digest_of server)\"}")"
  [[ "$answer" == 202\ * ]] && ok "the updater took the request" || { bad "the updater refused the request: ${answer:0:400}"; exit 1; }
fi
end=$((SECONDS + soak + wait_s)) said="" pressed=0 body="{}"
while [ "$SECONDS" -lt "$end" ]; do
  st="$(ask GET /status)"
  if [[ "$st" == 200\ * ]]; then
    body="${st#200 }"
    stage="$(jq -r .stage <<<"$body")"
    [ "$stage" = "$said" ] || { say "$(date -u +%H:%M:%S) UTC  $stage"; said="$stage"; }
    case "$stage" in
      failed|rolled-back) break ;;
      done|idle)
        if jq -e '(.report.text // "") | contains("Updater update failed")' <<<"$body" >"$T/report.log"; then break; fi
        if [ "$(jq -r .currentVersion <<<"$body")" = "$to" ] && [ "$(updater_digest)" = "$(digest_of updater)" ]; then
          # The updater can already be $to's from the start (a release before this one whose own updater cannot work starts
          # with $to's, see above), so its digest does not say the launcher and guard have moved too: "done" is set when the
          # server swap ends, and they move after that. Wait for the launcher too, or for the problem report a failed move
          # records, which the checks below then fail on.
          if [ "$(launcher_digest)" = "$(digest_of launcher)" ] || jq -e '.report.level == "problem"' <<<"$body" >/dev/null; then pressed=1; break; fi
        fi ;;
    esac
  fi
  sleep 5
done
said_last="$(jq -c '{stage, version, currentVersion, error, report: .report.text}' <<<"$body")"
[ "$pressed" = 1 ] && ok "the update finished: $said_last" || { bad "the update did not finish: $said_last"; exit 1; }

# BOS-4820: does $to's updater carry the fix? Asked of the image itself, as older releases are tested with this script too.
fixed=0
if docker exec "$UP" grep -qF made-by-the-updater /app/dist/spec.js >"$T/fixed.log" 2>&1; then fixed=1; fi
updaters() { docker ps -a --format '{{.Names}}' --filter "name=^$UP" | tr '\n' ' '; }
one_updater() { # one updater container, running $to's image, with the label compose needs to see it
  [ "$(updaters)" = "$UP " ] && [ "$(docker inspect -f '{{.State.Running}}' "$UP")" = true ] && [ "$(updater_digest)" = "$(digest_of updater)" ] \
    && [ -n "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$UP")" ]
}
# When an older updater made it, a release with the fix makes itself once more, at the latest on its next 5-minute check, so this is
# waited for before anything looks at it.
if [ "$fixed" = 1 ]; then wait_for 420 "the old updater was not removed, or compose cannot see the new one" one_updater || say "updaters: $(updaters)"; fi

echo "--- After the update"
now="$(health)"
[ "$(jq -r .version <<<"$now")" = "$to" ] && [ "$(jq -r .role <<<"$now")" = leader ] && ok "the page is served by $to" || bad "the page is not served by $to: $now"
launcher="$(launcher_digest)"
[ "$launcher" = "$(digest_of launcher)" ] && ok "the launcher is $to's" || bad "the launcher is not $to's: $launcher"
if [ "$began_with" = "$(digest_of updater)" ]; then say "NOTE: the updater was already $to's, so it had no reason to replace itself"
elif [ "$(docker inspect -f '{{.Id}}' "$UP")" != "$first_updater" ]; then ok "the updater replaced itself with $to's"
else bad "the updater is still the first one"; fi
[ "$(needs_setup)" = false ] && ok "the owner account made before the update is still there" || bad "the owner account is gone"

# Criterion 2: the updater running now has its way out and its temporary folder, and uses both.
docker inspect "$UP" >"$T/updater.json"
jq -e '.[0].HostConfig | .ReadonlyRootfs == true and .Tmpfs == {"/tmp": "size=16m,mode=1777"}' "$T/updater.json" >"$T/shape.log" \
  && ok "the updater's disk is read-only, with a 16 MB temporary folder" || bad "the updater's disk: $(jq -c '.[0].HostConfig | {ReadonlyRootfs, Tmpfs}' "$T/updater.json")"
jq -e --arg n "${P}_egress" '.[0].NetworkSettings.Networks | has($n)' "$T/updater.json" >"$T/shape.log" \
  && ok "the updater has its way out (${P}_egress)" || bad "the updater's networks: $(jq -c '.[0].NetworkSettings.Networks | keys' "$T/updater.json")"
verifies() { # the updater running now downloads and verifies --to's signed release; its last answer is left in $again
  local try
  for try in 1 2 3; do
    again="$(docker exec -i --user 1000:1000 -e PROBE_VERSION="$to" "$UP" node --input-type=module - <scripts/updater-probe.mjs 2>&1 | tail -n 1)"
    jq -e '.result == "verified"' <<<"$again" >"$T/again.log" 2>&1 && return 0
    say "try $try: ${again:0:400}"
  done
  return 1
}
verifies && ok "the updater running now downloads and verifies a release too, so the next press works: $again" \
  || bad "the updater running now cannot verify a release: ${again:0:400}"

# BOS-4820: the plain start command works after an update, with no name clash, one updater and the same data. Compose makes the updater
# again from the install file, and that one moves itself back to $to's.
if [ "$fixed" = 0 ] && [ -z "$asked_updater" ] && [ "${PRESS_START_CHECKS:-}" != 1 ]; then
  say "NOTE: release $to's updater has no BOS-4820 fix, so the start command after the update is not tested (PRESS_START_CHECKS=1 tests it)"
  exit "$fail"
fi
moved_forward() { [ "$(updater_digest)" = "$(digest_of updater)" ] && [ -z "$(docker ps -q --filter "name=^$UP-old\$" --filter "name=^$UP-next\$")" ]; }
# An updater without the fix removes the stopped old one only when it next starts. Compose run while both are there removes the
# new one and keeps the old, so this waits until the old one is gone.
no_old_updater() { [ -z "$(docker ps -aq --filter "name=^$UP-old\$")" ]; }
restart_unfixed() {
  [ "$fixed" = 0 ] || return 0
  say "NOTE: release $to's updater has no BOS-4820 fix, so it is restarted to remove the stopped old updater"
  docker restart "$UP" >"$T/restart.log" 2>&1 || bad "the updater could not be restarted: $(cut -c1-300 "$T/restart.log")"
  wait_for 120 "the restarted updater did not remove the stopped old updater" no_old_updater
}
start_again() { # <which time>
  dc up -d >"$T/up2.log" 2>&1 || { bad "the start command ($1) failed: $(tail -n 1 "$T/up2.log" | cut -c1-300)"; return; }
  wait_for 300 "the updater did not return to $to's after the start command ($1)" moved_forward || return
  restart_unfixed
  wait_for 420 "there is not one updater that compose can see after the start command ($1)" one_updater || { say "updaters: $(updaters)"; return; }
  wait_for 120 "the page did not answer after the start command ($1)" health || return
  [ "$(health | jq -r .version)" = "$to" ] && [ "$(needs_setup)" = false ] \
    || { bad "after the start command ($1) the page or the owner account is not as before"; return; }
  verifies || { bad "after the start command ($1) the updater cannot verify a release: ${again:0:400}"; return; }
  ok "the start command works ($1): one updater of $to, which verifies a release, and the page and the owner account as before"
}
restart_unfixed
start_again "first time"
start_again "second time"
docker restart "$UP" >"$T/restart.log" 2>&1 || bad "the updater could not be restarted: $(cut -c1-300 "$T/restart.log")"
start_again "after a restart of the updater"
exit "$fail"
