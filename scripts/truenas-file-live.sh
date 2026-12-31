#!/usr/bin/env bash
# The real install of a release's docker-compose.truenas.yml on a Docker host (BOS-4545), the way TrueNAS runs a pasted file:
#   scripts/truenas-file-live.sh <docker-compose.truenas.yml> [--update-to <version>] [--updater <image>]
#   --update-to  a published release newer than the file's: after steps 1 to 3 it updates to it as the page's button does, then does
#                TrueNAS's Redeploy and looks for one updater of that release, the same keys, row and owner account (BOS-4820).
#                It then removes the app with the commands of docs/35 and stops; step 4 is not run.
#   --updater    an updater image to put in the file instead of its own: a name on this machine (it is passed through a throwaway
#                registry, because an updater only replaces one that came by digest) or a full name@sha256:...
# TRUENAS_SOAK_SECONDS (900, as installed) is how long --update-to watches the new version.
# Called by .github/workflows/install-test.yml on an x86 and an arm64 runner, after install-images.test.sh has removed its own
# install (this one takes the same port 3100 and the project name ix-boss-man). Not a *.test.sh file: it needs a Docker daemon
# and the published images, so the merge check must not run it.
# What it proves, each with a line:
#   1 the file passes `docker compose config -q` alone, in an empty folder, with an empty environment (TrueNAS's own check);
#   2 `docker compose -p ix-boss-man -f <file> up -d`, with no setup step, no settings file and no shell edits, ends with
#     /api/health answering and the owner-account page served; the one-time setup code is in the key step's log (what TrueNAS's
#     View Logs shows), a sign-up without it is refused, and after step 3 that code makes the owner account;
#   3`up -d --force-recreate`, and TrueNAS's Redeploy (`down --remove-orphans`, then `up -d --force-recreate --remove-orphans`),
#     leave the master key and the database password byte for byte as they were (sha256 before and after) and the data intact
#     (a made-up row put in the database before comes back);
#   4 the TrueNAS backup copy, removal and restore commands of docs/35, read out of its code blocks and run as printed (`up -d`
#     stands in for Install via YAML), bring the made-up row and the saved master key back on a fresh install.
# At the end it removes what it made, as docs/35 "Start again from nothing" says, and fails if a container or volume remains.
# That removal takes the database and the keys, so run this only on a throw-away Docker host: it refuses, touching nothing,
# when the machine already has a container, volume or network of the project ix-boss-man, or when Docker cannot say.
# Exit 0 = all passed; 1 = a step failed (the line says which, with the logs of what did not start).
# SC2015: ok and bad only print and set a flag. SC2317: cleanup runs from the EXIT trap.
# shellcheck disable=SC2015,SC2317
set -uo pipefail
usage() { echo "usage: truenas-file-live.sh <docker-compose.truenas.yml> [--update-to <version>] [--updater <image>]"; exit 1; }
src="${1:-}" update_to="" updater="" soak="${TRUENAS_SOAK_SECONDS:-900}"
[ -n "$src" ] && [ -s "$src" ] || usage
shift
while [ "$#" -gt 0 ]; do
  [ "$#" -ge 2 ] || usage
  case "$1" in
    --update-to) update_to="${2#v}" ;;
    --updater) updater="$2" ;;
    *) usage ;;
  esac
  shift 2
done
for tool in docker jq curl; do command -v "$tool" >/dev/null 2>&1 || { echo "truenas-file-live: $tool is not installed"; exit 1; }; done
docker compose version >/dev/null 2>&1 || { echo "truenas-file-live: the Docker Compose plugin is not installed"; exit 1; }
unset COMPOSE_FILE COMPOSE_PROFILES COMPOSE_PROJECT_NAME COMPOSE_ENV_FILES

P=ix-boss-man
# This must stay above the clean-up trap. A stopped TrueNAS app has no containers or networks left, only its volumes.
there=""
for q in "ps -a --filter label=com.docker.compose.project=$P" "ps -a --filter label=com.bossman.install=$P" \
  "volume ls --filter name=^${P}_" "volume ls --filter label=com.docker.compose.project=$P" "volume ls --filter label=com.bossman.install=$P" \
  "network ls --filter name=^${P}_" "network ls --filter label=com.bossman.install=$P"; do
  # shellcheck disable=SC2086
  found="$(docker $q -q)" || { echo "truenas-file-live: Docker could not say what is already on this machine, so nothing was started or removed."; exit 1; }
  [ -z "$found" ] || there+="$found "
done
if [ -n "$there" ]; then
  echo "truenas-file-live: refusing to run. This machine already has a $P install or what is left of one, and this test removes everything of that name when it ends, the database and the keys included. Run it only on a throw-away Docker host. Nothing was started or removed."
  exit 1
fi
fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fail=1; }
guide="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/docs/35-install-from-images.md"
# The command lines in the code blocks under one "#### " heading of the guide, as written.
guide_cmds() { awk -v h="#### $1" '$0==h{s=1;next} /^###/{s=0} s&&/^```/{f=!f;next} s&&f' "$guide"; }
c_copy="$(guide_cmds "TrueNAS: copy the keys and database backups off")"
c_restore="$(guide_cmds "TrueNAS: restore onto a fresh install")"
c_remove="$(guide_cmds "TrueNAS: remove Boss Man completely")"
count() { printf '%s\n' "$1" | grep -c .; }
if [ "$(count "$c_copy") $(count "$c_restore") $(count "$c_remove")" != "2 10 6" ]; then
  echo "truenas-file-live: the guide's TrueNAS commands are not the ones this test runs (copy, restore, remove: want 2 10 6 lines, got $(count "$c_copy") $(count "$c_restore") $(count "$c_remove")). Nothing was started or removed."
  exit 1
fi
T="$(mktemp -d)"
cp "$src" "$T/app.yml"
cd "$T" || exit 1 # an empty folder: no settings file, no other compose file next to it
dc() { docker compose -p "$P" -f "$T/app.yml" "$@"; }

cleanup() {
  cd "$T" || true
  {
    docker ps -aq --filter "label=com.bossman.install=$P" | xargs -r docker rm -f -v
    dc down -v --remove-orphans
    docker volume ls -q --filter "label=com.bossman.install=$P" | xargs -r docker volume rm
    docker volume ls -q --filter "name=^${P}_" | xargs -r docker volume rm
    docker ps -aq --filter "label=com.bossman.install=$P-registry" | xargs -r docker rm -f -v
  } > "$T/removal.log" 2>&1
  left="$(docker ps -aq --filter "label=com.bossman.install=$P"; docker volume ls -q --filter "name=^${P}_")"
  if [ -n "$left" ]; then bad "the removal left something behind: $(echo "$left" | tr '\n' ' ') (removal log: $(tail -n 5 "$T/removal.log" | tr '\n' ';'))"; fi
  rm -rf "$T"
  [ "$fail" = 0 ] || echo "truenas-file-live: FAILED"
  exit "$fail"
}
trap cleanup EXIT

mask_code() { sed -E 's/(One-time setup code: ).*/\1XXXX-XXXX-XXXX-XXXX/'; } # CI logs are public
diag() { echo "--- containers: $(docker ps -a --format '{{.Names}} {{.Status}}' | tr '\n' ';')"; for c in "$P-updater" "$P-launcher" "$P-server-blue" "$P-setup-1" "$P-db-1"; do echo "--- $c"; docker logs --tail 15 "$c" 2>&1 | mask_code | cut -c1-260; done; }
# The code as the owner reads it: from the key step's log.
setup_code() { docker logs "$P-setup-1" 2>&1 | sed -nE 's/.*One-time setup code: ([A-Z0-9]{4}(-[A-Z0-9]{4}){3}).*/\1/p' | tail -n 1; }
sign_up() { # sign_up <extra JSON fields>: the HTTP status of a first-owner sign-up with made-up details; the body goes in on stdin
  curl -sS -o "$T/signup.log" -w '%{http_code}' -H 'content-type: application/json' --data-binary @- http://127.0.0.1:3100/api/setup <<< "{\"username\":\"ci\",\"password\":\"correct horse battery\"$1}" 2>&1
}
wait_health() { # wait_health <what>: /api/health with a deadline (a cold start pulls images and the updater makes the server)
  local deadline=$((SECONDS + ${INSTALL_WAIT_SECONDS:-420}))
  until curl -fs -o /dev/null http://127.0.0.1:3100/api/health; do
    if [ "$SECONDS" -ge "$deadline" ]; then diag; bad "$1: /api/health did not answer in time"; exit 1; fi
    sleep 3
  done
}
keys_sum() { # sha256 of both keys, read from their volumes with the database image (already on this machine)
  docker run --rm --entrypoint sh -v "${P}_config:/c:ro" -v "${P}_db-secret:/d:ro" "$(jq -r '.services.db.image' <<< "$cfg")" -c 'sha256sum /c/master.key /d/db_password'
}

if [ -n "$updater" ]; then
  if [[ "$updater" != *@sha256:* ]]; then
    docker run -d --name "$P-registry" --label "com.bossman.install=$P-registry" -p 127.0.0.1::5000 registry:2.8.3 > "$T/registry.log" 2>&1 \
      || { bad "could not start the throwaway registry: $(cat "$T/registry.log")"; exit 1; }
    reg="$(docker port "$P-registry" 5000/tcp | head -n 1)"
    curl -fsS --retry 30 --retry-delay 1 --retry-all-errors -o "$T/registry.txt" "http://$reg/v2/" || { bad "the throwaway registry does not answer"; exit 1; }
    { docker tag "$updater" "$reg/press/boss-man-updater:press" && docker push "$reg/press/boss-man-updater:press"; } > "$T/push.log" 2>&1 \
      || { bad "could not pass $updater through the throwaway registry: $(tail -n 5 "$T/push.log")"; exit 1; }
    updater="$(docker inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$reg/press/boss-man-updater:press" | grep -F "$reg/press/boss-man-updater@" | head -n 1)"
    [ -n "$updater" ] || { bad "the throwaway registry gave no digest"; exit 1; }
  fi
  sed -i "s|^    image: .*/boss-man-updater@.*|    image: $updater|" "$T/app.yml"
  grep -qF "image: $updater" "$T/app.yml" || { bad "could not put the updater under test into the file"; exit 1; }
  echo "     the updater under test is $updater"
fi
if [ -n "$update_to" ]; then
  sed -i "s|^      UPDATER_REPO: .*|&\n      UPDATER_SOAK_SECONDS: \"$soak\"|" "$T/app.yml"
  grep -q UPDATER_SOAK_SECONDS "$T/app.yml" || { bad "could not put the watch time into the file"; exit 1; }
fi

# 1. TrueNAS's own check, in an empty folder with an empty environment.
env -i PATH="$PATH" HOME="$T" docker compose -f "$T/app.yml" config -q 2> "$T/config.err" && ok "docker compose config -q passes alone in an empty folder" || { bad "config -q: $(cat "$T/config.err")"; exit 1; }
cfg="$(env -i PATH="$PATH" HOME="$T" docker compose -f "$T/app.yml" config --format json)"
[ "$(jq -r .name <<< "$cfg")" = "$P" ] && ok "the file names the project $P" || bad "project name is $(jq -r .name <<< "$cfg")"
if grep -qP '(?<!\$)\$\{' "$T/app.yml"; then bad "a \${...} is left in the file"; else ok "no \${...} left in the file"; fi
unpinned="$(jq -r '.services | to_entries[] | select(.value.image | test("@sha256:[0-9a-f]{64}$") | not) | .key' <<< "$cfg")"
[ -z "$unpinned" ] && ok "every Boss Man image is given by digest" || bad "not given by digest: $unpinned"

# 2. Start it the way TrueNAS does, with nothing else done first.
if ! dc up -d > "$T/up.log" 2>&1; then cat "$T/up.log"; diag; bad "up -d failed"; exit 1; fi
ok "up -d started the app with no setup step before it"
[ "$(docker inspect -f '{{.State.ExitCode}} {{.State.Status}}' "$P-setup-1" 2>/dev/null)" = "0 exited" ] && ok "the key step ran first and ended with exit code 0" || { diag; bad "the key step did not end exited with code 0"; }
wait_health "first start"
ok "the server answers /api/health"
page="$(curl -fsS http://127.0.0.1:3100/ 2>&1)" && grep -qi '<html' <<< "$page" && ok "the web page is served (the owner-account page, as nobody has signed up yet)" || bad "the web page is not served: ${page:0:200}"
code="$(setup_code)"
[ -n "$code" ] && ok "the key step's log gives the one-time setup code" || { diag; bad "the key step's log gives no setup code"; }
refused="$(sign_up '')"
[ "$refused" = 403 ] && ok "a sign-up without the setup code is refused" || bad "a sign-up without the setup code gave '$refused', wanted 403"
keys_before="$(keys_sum 2> "$T/keys.err")" &&[ -n "$keys_before" ] && ok "both keys exist: $(awk '{print substr($1,1,12)"…"}' <<< "$keys_before" | tr '\n' ' ')" || { bad "could not read the keys: $(cat "$T/keys.err")"; exit 1; }
dc exec -T db psql -U bossman -d bossman -v ON_ERROR_STOP=1 -q -c "CREATE TABLE truenas_file_marker (x int); INSERT INTO truenas_file_marker VALUES (42)" > "$T/marker.log" 2>&1 && ok "a made-up row is in the database" || { bad "could not write the made-up row: $(cat "$T/marker.log")"; exit 1; }

# 3. A second `up -d --force-recreate`, then TrueNAS's Redeploy. The keys and the row must survive both.
check_same() { # check_same <what>
  local now rows
  now="$(keys_sum 2> "$T/keys.err")"
  [ "$now" = "$keys_before" ] && ok "$1: the master key and the database password are unchanged (sha256 the same)" || bad "$1: the keys changed. before: $(echo "$keys_before" | tr '\n' ' ') after: $(echo "$now" | tr '\n' ' ')"
  rows="$(dc exec -T db psql -U bossman -d bossman -At -c "SELECT x FROM truenas_file_marker" 2>&1)"
  [ "$rows" = 42 ] && ok "$1: the data is intact (the made-up row is back)" || bad "$1: the made-up row is not back: $rows"
  [ "$(setup_code)" = "$code" ] && ok "$1: the key step's log gives the same setup code" || bad "$1: the key step's log does not give the same setup code"
}
if dc up -d --force-recreate > "$T/up2.log" 2>&1; then ok "up -d --force-recreate worked"; else cat "$T/up2.log"; diag; bad "up -d --force-recreate failed"; exit 1; fi
wait_health "after up -d --force-recreate"
ok "the server answers /api/health after up -d --force-recreate"
check_same "after up -d --force-recreate"
if dc down --remove-orphans > "$T/down.log" 2>&1 && dc up -d --force-recreate --remove-orphans > "$T/up3.log" 2>&1; then ok "Redeploy (down, then up --force-recreate --remove-orphans) worked"; else cat "$T/down.log" "$T/up3.log"; diag; bad "Redeploy failed"; exit 1; fi
wait_health "after Redeploy"
ok "the server answers /api/health after Redeploy"
check_same "after Redeploy"
made="$(sign_up ",\"setupCode\":\"$code\"")"
[ "$made" = 201 ] && ok "the code from that log makes the owner account" || bad "a sign-up with the code from the log gave '$made', wanted 201: $(head -c 200 "$T/signup.log")"

as_written() { # as_written <what> <command lines>
  local cmd
  while IFS= read -r cmd; do
    timeout 180 bash -o pipefail -c "$cmd" < /dev/null >> "$T/guide.log" 2>&1 || { diag; bad "$1: the guide's command failed: $cmd: $(tail -n 5 "$T/guide.log" | tr '\n' ';')"; exit 1; }
  done <<< "$2"
  ok "$1: the guide's commands work as written"
}
remove_completely() {
  local cmd left
  as_written "remove completely" "$(head -n 4 <<< "$c_remove")"
  while IFS= read -r cmd; do
    left="$(bash -c "$cmd" 2>&1)" && [ -z "$left" ] && ok "nothing is left: $cmd" || bad "after the removal '$cmd' printed: $left"
  done <<< "$(tail -n 2 <<< "$c_remove")"
}

# BOS-4820: an update as the page's button does it, then TrueNAS's Redeploy.
ask() { # <GET|POST> <path> [body]: asks the updater from inside the running server, as the button does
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
digest_of() { jq -r --arg n "boss-man-$1" '.images[] | select(.name == $n) | .digest' "$T/release.json"; }
updater_digest() { docker inspect -f '{{.Config.Image}}' "$P-updater" 2>&1 | sed 's/.*@//'; }
served() { curl -fsS --max-time 5 http://127.0.0.1:3100/api/ready 2> "$T/ready.err" | jq -r .version; }
moved() { [ "$(served)" = "$update_to" ] && [ "$(updater_digest)" = "$(digest_of updater)" ] \
  && [ -z "$(docker ps -q --filter "name=^$P-updater-old\$" --filter "name=^$P-updater-next\$")" ]; }
one_updater() { [ "$(docker ps -a --format '{{.Names}}' --filter "name=^$P-updater" | tr '\n' ' ')" = "$P-updater " ] \
  && [ -n "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$P-updater")" ]; }
wait_for() { # wait_for <seconds> <what> <command>
  local deadline=$((SECONDS + $1))
  until "$3" > "$T/wait.log" 2>&1; do
    [ "$SECONDS" -lt "$deadline" ] || { diag; bad "$2"; return 1; }
    sleep 3
  done
}
listing() { echo "     $1:"; docker ps -a --format '     | {{.Names}}  {{.Status}}' --filter "name=^$P-"; }
after_update() {
  local repo answer down_rc up_rc needs rows
  repo="$(jq -r '.services.updater.environment.UPDATER_REPO' <<< "$cfg")"
  curl -fsSL --retry 3 -o "$T/release.json" "https://github.com/$repo/releases/download/v$update_to/release.json" \
    || { bad "could not download release.json of $update_to"; return; }
  answer="$(ask POST /move "{\"version\":\"$update_to\",\"serverDigest\":\"$(digest_of server)\"}")"
  [[ "$answer" == 202\ * ]] && ok "the updater took the request to update to $update_to" || { bad "the updater refused the request: ${answer:0:400}"; return; }
  wait_for $((soak + 1800)) "the update to $update_to did not finish: $(ask GET /status | cut -c1-400)" moved || return
  ok "the update to $update_to finished"
  listing "containers before Redeploy"
  dc down --remove-orphans > "$T/down.log" 2>&1; down_rc=$?
  listing "containers left by down"
  dc up -d --force-recreate --remove-orphans > "$T/up3.log" 2>&1; up_rc=$?
  [ "$down_rc $up_rc" = "0 0" ] && ok "Redeploy after the update worked (down and up both exit 0)" \
    || { bad "Redeploy after the update: down exit $down_rc, up exit $up_rc: $(tail -n 3 "$T/down.log" "$T/up3.log" | tr '\n' ';' | cut -c1-600)"; return; }
  wait_for 900 "after Redeploy the install did not return to $update_to" moved || return
  # An updater without the BOS-4820 fix removes the stopped old one only when it next starts.
  if ! docker exec "$P-updater" grep -qF made-by-the-updater /app/dist/spec.js > "$T/fixed.log" 2>&1; then
    echo "     NOTE: release $update_to's updater has no BOS-4820 fix, so it is restarted to remove the stopped old updater"
    docker restart "$P-updater" > "$T/restart.log" 2>&1 || bad "the updater could not be restarted"
  fi
  wait_for 420 "there is not one updater that compose can see" one_updater || return
  listing "containers after Redeploy"
  needs="$(curl -fsS --max-time 10 http://127.0.0.1:3100/api/setup | jq -r .needsSetup)"
  rows="$(dc exec -T db psql -U bossman -d bossman -At -c "SELECT x FROM truenas_file_marker" 2>&1)"
  [ "$needs" = false ] && [ "$rows" = 42 ] && [ "$(keys_sum 2> "$T/keys.err")" = "$keys_before" ] \
    && ok "after the update and Redeploy: one updater of $update_to, and the keys, the made-up row and the owner account as before" \
    || bad "after the update and Redeploy the data is not as before (needsSetup $needs, row $rows)"
  remove_completely
}
if [ -n "$update_to" ]; then
  after_update
  [ "$fail" = 0 ] && echo "truenas-file-live: everything passed"
  exit "$fail"
fi

# 4. The guide's commands, each line run in this folder as printed; the first that fails stops the test.
# A fresh daily backup that holds the made-up row: the service dumps at once when it starts and finds none.
docker exec "$P-backup-1" bash -c 'rm -f -- /backups/daily-*' > "$T/backup.log" 2>&1 && docker restart "$P-backup-1" >> "$T/backup.log" 2>&1 || { bad "could not restart the backup service: $(cat "$T/backup.log")"; exit 1; }
deadline=$((SECONDS + 120))
until docker exec "$P-backup-1" bash -c 'ls /backups/daily-*.sql.gz' > "$T/backup.log" 2>&1; do
  [ "$SECONDS" -lt "$deadline" ] || { diag; bad "the backup service made no daily file within 2 minutes"; exit 1; }
  sleep 2
done
as_written "copy the keys and backups off" "$c_copy"
[ "$(stat -c %a "$T/boss-man-keys.tgz")" = 600 ] && ok "the keys archive is readable only by its owner" || bad "keys archive mode is $(stat -c %a "$T/boss-man-keys.tgz")"
remove_completely
if ! dc up -d > "$T/up4.log" 2>&1; then cat "$T/up4.log"; diag; bad "the fresh install for the restore failed"; exit 1; fi
wait_health "fresh install for the restore"
as_written "restore onto a fresh install" "$c_restore"
wait_health "after the restore"
rows="$(dc exec -T db psql -U bossman -d bossman -At -c "SELECT x FROM truenas_file_marker" 2>&1)"
[ "$rows" = 42 ] && ok "after the restore: the made-up row is back" || bad "after the restore: the made-up row is not back: $rows"
restored="$(keys_sum 2> "$T/keys.err")"
[ "$(head -n 1 <<< "$restored")" = "$(head -n 1 <<< "$keys_before")" ] && ok "after the restore: the saved master key is in place" || bad "after the restore: the master key is not the saved one"
[ "$fail" = 0 ] && echo "truenas-file-live: everything passed"
exit "$fail"
