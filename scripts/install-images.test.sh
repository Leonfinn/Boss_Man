#!/usr/bin/env bash
# Install test for docker-compose.images.yml (BOS-974).
#
# Without INSTALL_RELEASE_JSON (the merge check, scripts/test-shell.sh): the compose file is read, never started. It checks what makes
# the install "pull only": every image named by digest, nothing built, no host folder bound but the Docker socket, nothing
# on the host (openssl, chown, sudo) mentioned in the steps. Needs the docker CLI and compose plugin; skips with a message without them.
# The UPDATER_SPEC_ENV check (BOS-2921) runs before that skip: it reads the compose file and the updater's settings parser alone,
# with Node 22.6+ (node --experimental-strip-types) and no installed package, so it needs neither the docker CLI nor a pnpm install.
#
# With INSTALL_RELEASE_JSON=<release.json> (CI, on x86 and arm64 runners, and by hand on a host with Docker): the real install.
# It pulls the published images by digest, runs setup twice (the second run must change nothing), starts the stack under its own
# project name, waits for the server to answer, then asks the launcher to start a runner from the published runner image.
#   INSTALL_RELEASE_JSON=release.json INSTALL_REGISTRY=ghcr.io/<owner> scripts/install-images.test.sh
# At the end it removes the install the way docs/35-install-from-images.md "Start again from nothing" says (BOS-2803) and fails if any
# container labelled for its project, any runner or guard, or any <project>_ or pack volume remains. The runners and guards are found
# by the install label (BOS-2851), so the removal leaves another install's runners and guards alone.
# BOS-2804: after the runner check it starts a second install (project "<project>b", own ports, front subnet and network) beside the
# first, checks both answer and share no container name or pack volume, removes the second by its install label, and checks the first
# and its runner are untouched.
# BOS-4100: before the restore drill it runs the guide's one-off log-limit command for an install made before the limit (read out of
# the guide's "Container log limit" section) on the first install, after giving db, backup and proxy a different cap to stand in for an
# older install, and checks they take the 30 MB cap, the updater is not touched and /api/health still answers.
# BOS-3838: last of all it runs the guide's backup and restore commands as written (the restore drill, read out of the guide's own code
# blocks): made-up rows, a fresh backup, the keys archive, the copied backups, then steps 1 to 5 on a fresh third install, and checks the
# rows, the keys and /api/health. Each command prints works or fails with its seconds; the ::notice line at the end has them all.
# SC2015: ok and bad only print and set a flag, so "test && ok || bad" cannot run both. SC2317: cleanup runs from the EXIT trap.
# SC2119/SC2120: inst passes its arguments on to the install script, and is called with none (the defaults) and with some.
# shellcheck disable=SC2015,SC2317,SC2119,SC2120
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
fail=0
ok() { echo "ok   $1"; }
fails=""
bad() { echo "FAIL $1"; fail=1; fails="${fails}FAIL ${1:0:300}"$'\n'; }

command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 || { echo "skip: no docker CLI with the compose plugin"; exit 0; }
command -v jq >/dev/null 2>&1 || { echo "skip: no jq"; exit 0; }
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
unset COMPOSE_FILE COMPOSE_PROFILES COMPOSE_PROJECT_NAME

D="sha256:$(printf 'a%.0s' {1..64})"
cat > "$T/images.env" <<EOF
BOSSMAN_REGISTRY=registry.invalid/me
BOSSMAN_SERVER_DIGEST=$D
BOSSMAN_LAUNCHER_DIGEST=$D
BOSSMAN_NETGUARD_DIGEST=$D
BOSSMAN_RUNNER_DIGEST=$D
BOSSMAN_UPDATER_DIGEST=$D
BOSSMAN_UPDATER_REPO=example/boss-man
EOF

# ---- Static checks: always run ----
cfg="$(docker compose --env-file "$T/images.env" --profile '*' -f docker-compose.images.yml config --format json 2>&1)" || { echo "$cfg"; bad "compose file is valid"; exit 1; }
# Every service made by Boss Man is a digest; the one outside image (the database) is a pinned tag.
unpinned="$(echo "$cfg" | jq -r '.services | to_entries[] | select(.key != "db" and .key != "backup") | select(.value.image | test("@sha256:[0-9a-f]{64}$") | not) | .key')"
[ -z "$unpinned" ] && ok "every Boss Man image is pulled by digest" || bad "not pinned by digest: $unpinned"
echo "$cfg" | jq -e '.services.db.image | test(":[0-9]")' >/dev/null && ok "the database image is pinned to a version" || bad "database image not pinned"
echo "$cfg" | jq -e '[.services[] | has("build")] | any | not' >/dev/null && ok "nothing is built" || bad "a service has a build section"
# The only folder from the host is the Docker socket; everything else is a named volume.
hostbinds="$(echo "$cfg" | jq -r '.services[].volumes[]? | select(.type == "bind") | .source' | sort -u)"
[ "$hostbinds" = "/var/run/docker.sock" ] && ok "the only host path is the Docker socket" || bad "host paths bound: $hostbinds"
sock="$(BOSSMAN_DOCKER_SOCK=/run/user/1000/docker.sock docker compose --env-file "$T/images.env" -f docker-compose.images.yml config --format json | jq -r '.services.updater.volumes[] | select(.target == "/var/run/docker.sock") | .source')"
[ "$sock" = "/run/user/1000/docker.sock" ] && ok "BOSSMAN_DOCKER_SOCK picks the socket" || bad "socket setting: $sock"
# BOS-4492: a removal by the install label must reach every container compose makes, the backup and setup ones too.
unlab="$(echo "$cfg" | jq -r '.services | to_entries[] | select((.value.labels["com.bossman.install"] // "") == "") | .key' | tr '\n' ' ')"
[ -z "$unlab" ] && ok "every compose service carries the install label" || bad "compose services without the install label: $unlab"
echo "$cfg" | jq -e '.services.setup.network_mode == "none" and (.services.setup.cap_add == ["CHOWN"])' >/dev/null && ok "setup has no network and one capability" || bad "setup is not locked down"
echo "$cfg" | jq -e '[.services.setup.volumes[] | select(.target == "/updater-key")] | length == 1' >/dev/null && ok "setup makes the updater's key" || bad "setup does not mount the updater key volume"
echo "$cfg" | jq -e '.services.updater.cap_add == ["SETGID","SETUID"] or .services.updater.cap_add == ["SETUID","SETGID"]' >/dev/null && ok "the updater keeps only SETUID and SETGID" || bad "updater capabilities"
# BOS-4805: the Update button needs an updater that can reach GitHub and write a temporary file, on a disk that is otherwise
# read-only. beta.6 had no way out and beta.7 no temporary folder, so every button update failed on both. Prints one line per
# problem; the two published files below prove it sees each of them.
updater_problems() {
  jq -r '. as $c | .services.updater as $u
    | (if [$u.networks // {} | keys[] | select($c.networks[.].internal != true)] | length > 0 then empty else "no way out to the internet" end),
      (if [$u.tmpfs // [] | .[] | select(test("^/tmp:(.*,)?size=[0-9]+[kmKM](,|$)"))] | length == 1 then empty else "no temporary folder with a size limit" end),
      (if ($u.tmpfs // []) | length <= 1 then empty else "more than one writable folder in memory" end),
      (if $u.read_only == true then empty else "its disk is not read-only" end)'
}
# Always a failure, with one exception: a release made before the fix does install, only its Update button cannot work, so a hand-started
# Install test of it must not mark it "install test FAILED". .github/workflows/install-test.yml sets INSTALL_BEFORE_UPDATER_FIX=1 for
# exactly those (it looks at the release's own commit); nothing else sets it, so this branch's own file is always held to the rule.
updater_verdict() { # <problems> <1 when the release was made before the fix>: ok, note or fail
  if [ -z "$1" ]; then echo ok; elif [ "$2" = 1 ]; then echo note; else echo fail; fi
}
probs="$(echo "$cfg" | updater_problems)"
case "$(updater_verdict "$probs" "${INSTALL_BEFORE_UPDATER_FIX:-}")" in
  ok) ok "the updater has a way out, one temporary folder with a size limit and a read-only disk" ;;
  note) echo "NOTE the updater: $(echo "$probs" | tr '\n' ';' | sed 's/;$//; s/;/; /g'). This release was made before the fix (BOS-4805): it installs, but its Update button cannot work" ;;
  *) bad "the updater: $probs" ;;
esac
for f in "beta6|no way out to the internet
no temporary folder with a size limit" "beta7|no temporary folder with a size limit"; do
  old="$(docker compose --env-file "$T/images.env" -f "scripts/fixtures/images-updater-${f%%|*}.yml" config --format json 2>&1 | updater_problems 2>&1)"
  [ "$old" = "${f#*|}" ] && ok "that check fails on the ${f%%|*} updater ($(echo "$old" | tr '\n' ';' | sed 's/;$//; s/;/; /g'))" || bad "the updater check on ${f%%|*} says: $old"
  [ "$(updater_verdict "$old" "") $(updater_verdict "$old" 1)" = "fail note" ] && ok "the ${f%%|*} updater is a failure, and only a note when the Install test says the release was made before the fix" \
    || bad "the ${f%%|*} updater is judged '$(updater_verdict "$old" "")', and '$(updater_verdict "$old" 1)' for a release made before the fix"
done
# BOS-1227 (941c): compose owns the database, the proxy, the updater and setup, and nothing else. A server or launcher service here
# would let `docker compose up` bring an old one back beside the updater's, which is the fight the design rules out.
svcs="$(echo "$cfg" | jq -r '.services | keys | join(" ")')"
[ "$svcs" = "backup db proxy setup updater" ] && ok "compose runs only the database, its backup, the proxy, the updater and setup" || bad "services in compose: $svcs"
echo "$cfg" | jq -e '(.services.proxy.ports | length) == 2 and (.services.proxy.networks.front.ipv4_address != null)' >/dev/null && ok "the proxy owns the ports" || bad "proxy ports"
# The updater builds the first server colour and the launcher from its own settings: they must name the release's digests, and the
# runner and guard images must not be in the launcher's environment list (the updater sets them from the release).
fd="$(echo "$cfg" | jq -r '.services.updater.environment | [.UPDATER_FIRST_SERVER_DIGEST, .UPDATER_FIRST_LAUNCHER_DIGEST, .UPDATER_FIRST_RUNNER_DIGEST, .UPDATER_FIRST_NETGUARD_DIGEST] | unique | join(" ")')"
[ "$fd" = "$D" ] && ok "the updater's first-start digests are the images.env digests" || bad "first-start digests: $fd"
echo "$cfg" | jq -r '.services.updater.environment.UPDATER_LAUNCHER_ENV' | grep -E '^BOSSMAN_(RUNNER|NETGUARD)_IMAGE=' >/dev/null && bad "UPDATER_LAUNCHER_ENV sets a runner or guard image" || ok "the launcher's runner and guard images come from the release, not the environment list"
echo "$cfg" | jq -r '.services.updater.environment.UPDATER_LAUNCHER_MOUNTS' | grep ':/run/release:ro$' >/dev/null && ok "the launcher sees release-current read-only" || bad "launcher release mount"
echo "$cfg" | jq -r '.services.updater.environment.UPDATER_SELF_MOUNTS' | grep 'launcher-key:/run/launcher:ro$' >/dev/null && ok "the next updater keeps the launcher key (read-only)" || bad "self mounts miss the launcher key"
# BOS-2804: the updater and everything it makes are named after the compose project, so two installs on one Docker host never share a
# container name. The default project keeps the same rule (boss-man-updater), not a bare name.
echo "$cfg" | jq -e '.services.updater.container_name == "boss-man-updater" and .services.updater.environment.UPDATER_NAME_PROJECT == "boss-man" and .services.updater.environment.UPDATER_SELF_NAME == "boss-man-updater"' >/dev/null && ok "the default project names the updater boss-man-updater and tells the updater its project" || bad "updater name under the default project"
cfg2="$(COMPOSE_PROJECT_NAME=acme docker compose --env-file "$T/images.env" -f docker-compose.images.yml config --format json)"
echo "$cfg2" | jq -e '.services.updater.container_name == "acme-updater" and .services.updater.environment.UPDATER_NAME_PROJECT == "acme" and .services.updater.environment.UPDATER_SELF_NAME == "acme-updater"' >/dev/null && ok "another project names the updater acme-updater" || bad "updater name under project acme"
echo "$cfg2" | jq -r '.services.updater.environment.UPDATER_LAUNCHER_ENV' | grep '^BOSSMAN_RUNNER_NETWORK=acme_default$' >/dev/null && ok "runners join the project's own network by default" || bad "runner network under project acme"
echo "$cfg2" | jq -r '.services.updater.environment.UPDATER_LAUNCHER_ENV' | grep -E '^BOSSMAN_CLAUDE_PACK_VOLUME=' >/dev/null && bad "UPDATER_LAUNCHER_ENV sets the pack volume (the updater sets it)" || ok "the pack volume is the updater's to set"
# No host tools in the compose file's own steps (comments excluded).
if grep -v '^[[:space:]]*#' docker-compose.images.yml | grep -E '\b(openssl|sudo|chown|stat -c)\b' >/dev/null; then bad "compose file uses host tools"; else ok "no host openssl, chown, stat or sudo"; fi
# BOS-2817: the image install runs its own daily backup (the server's "backup overdue" card needs it), into the backups volume, and writes
# the settings rows the server reads. The loop is inline: the install has no scripts folder.
echo "$cfg" | jq -e '.services.backup.volumes | map(.source) | contains(["backups"])' >/dev/null && ok "the backup service writes to the backups volume" || bad "backup service volume"
echo "$cfg" | jq -r '.services.backup.command[0]' | grep 'daily_backup_last' >/dev/null && ok "the backup service records daily_backup_last" || bad "backup service does not record daily_backup_last"
echo "$cfg" | jq -r '.services.backup.command[0]' | sed 's/\$\$/$/g' | bash -n && ok "the backup loop is valid shell" || bad "backup loop has a shell syntax error"
# BOS-3794: when the dump fails, the failure row says what to check and that Boss Man tries again in 15 minutes (the same words as
# scripts/daily-backup.sh). Run the real loop once with a pg_dump that fails, a psql that logs the SQL, and a sleep that ends the
# loop (it kills its parent, the loop's shell), so the check waits for nothing.
bk="$T/backup-fail"; mkdir -p "$bk/bin" "$bk/data"
# shellcheck disable=SC2016 # the fake commands are written out as text, so their variables must not expand here
printf '#!/bin/sh\necho boom >&2\nexit 1\n' > "$bk/bin/pg_dump"
# shellcheck disable=SC2016 # same reason
printf '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -c ] && { echo "$2" >> "$BK_SQL"; break; }; shift; done\n' > "$bk/bin/psql"
# shellcheck disable=SC2016 # same reason
printf '#!/bin/sh\nkill -TERM "$PPID"\n' > "$bk/bin/sleep"
chmod +x "$bk/bin/pg_dump" "$bk/bin/psql" "$bk/bin/sleep"
: > "$bk/sql"
echo "$cfg" | jq -r '.services.backup.command[0]' | sed -e 's/\$\$/$/g' -e "s#D=/backups#D=$bk/data#" > "$bk/loop.sh"
BK_SQL="$bk/sql" PATH="$bk/bin:$PATH" BOSSMAN_BACKUP_KEEP=3 PGHOST=x bash "$bk/loop.sh" > "$bk/out" 2>&1 || true
want='"message":"The database dump failed or was empty. Check that the database is running and that the disk has free space. Boss Man tries again in 15 minutes."'
if grep -qF -- "$want" "$bk/sql" && grep -qF 'FAILED: The database dump failed or was empty. Check that the database is running' "$bk/out"; then ok "a failed dump says to check the database and the disk, and that Boss Man tries again in 15 minutes"; else bad "a failed dump gives no next step: $(tr '\n' ' ' < "$bk/out") / $(tr '\n' ' ' < "$bk/sql")"; fi
[ -f docs/35-install-from-images.md ] && ok "the install guide exists" || bad "docs/35-install-from-images.md is missing"
# BOS-2803: the guide's removal steps, in order (the real half's cleanup runs the same commands for its own project).
# BOS-2851: the runners and guards are found by the install label; for older unlabelled ones (made before BOS-2803) the guide lists
# them by inspecting each container's install label, because Docker has no "no label" filter — `--filter label=com.bossman.install`
# (with no value) would match every labelled container, including a second install's. Checked in both guides: the docs and the website's.
guide_cmds=('--filter label=com.bossman.install=boss-man | xargs -r docker rm -f -v' '--filter label=com.bossman.install=boss-man --filter label=boss-man.launcher=1 | xargs -r docker rm -f -v' '--filter label=com.bossman.install=boss-man --filter label=boss-man.netguard=1 | xargs -r docker rm -f -v' 'docker ps -aq --filter label=boss-man.launcher=1 | xargs -r docker inspect -f' 'docker ps -aq --filter label=boss-man.netguard=1 | xargs -r docker inspect -f' 'down -v --remove-orphans' 'docker volume ls -q --filter label=com.bossman.install=boss-man' 'docker volume ls -q --filter name=boss-man-claude-pack' 'docker volume ls -q --filter name=^boss-man_ | xargs')
# BOS-3067: the website's removal steps are one shared block, put into each host page.
for guide in docs/35-install-from-images.md apps/site/src/guides/_shared/install/after-the-install.md; do
  [ -f "$guide" ] || { bad "$guide is missing"; continue; }
  prev=0; order_ok=1
  for c in "${guide_cmds[@]}"; do
    n="$(grep -nF -m 1 -- "$c" "$guide" | cut -d: -f1)"
    { [ -n "$n" ] && [ "$n" -gt "$prev" ]; } && prev="$n" || { order_ok=0; echo "$guide: step missing or out of order: $c"; }
  done
  [ "$order_ok" = 1 ] && ok "$guide removes this install's containers, runners and guards by the install label, then lists unlabelled ones, then down -v, then the pack volume" || bad "$guide: the removal steps are missing or out of order"
  # BOS-2851: no label-without-value filter. `--filter label=com.bossman.install` matches every labelled container (any value), so it
  # cannot single out unlabelled ones; it would remove a second install's runners and guards. The guide must label-inspect instead.
  if grep -qF -- '--filter label=com.bossman.install ' "$guide" || grep -qE -- '--filter label=com\.bossman\.install([^=]|$)' "$guide"; then bad "$guide uses a label-exists filter (label=com.bossman.install with no value), which matches every labelled container"; else ok "$guide never uses a label-without-value install filter"; fi
  # BOS-2851: the "remove from a host that runs only this install" caveat is gone; another install on the host is untouched.
  if grep -qF 'runs only this install' "$guide" || grep -qF 'runs just this install' "$guide"; then bad "$guide still says to remove only from a host that runs only this install"; else ok "$guide drops the 'runs only this install' caveat"; fi
done
# BOS-4492: both guides (docs/35 and the website's shared block, which every host page is built from) also remove containers and
# networks by Compose's own project label, drop unnamed volumes (-v), and check for leftovers of both kinds.
for guide in docs/35-install-from-images.md apps/site/src/guides/_shared/install/after-the-install.md; do
  for c in 'docker ps -aq --filter label=com.docker.compose.project=boss-man | xargs -r docker rm -f -v' 'docker network ls -q --filter label=com.docker.compose.project=boss-man | xargs -r docker network rm' "docker ps -a --format '{{.Names}}' --filter label=com.docker.compose.project=boss-man" 'docker network ls -q --filter label=com.docker.compose.project=boss-man'; do
    grep -qF -- "$c" "$guide" && ok "$guide has the removal command: $c" || bad "$guide lacks the removal command: $c"
  done
done
# BOS-4492: every removal `docker rm -f` in docs/35 and the website install guides must pass `-v` so unnamed volumes
# (such as the backup container's unused Postgres data folder) are removed with their container.
removal_rm_without_v() {
  awk -v start="$2" -v stop="$3" '
    $0 ~ start { in_sec = 1; next }
    in_sec && $0 ~ stop { in_sec = 0 }
    in_sec {
      line = $0
      while (match(line, /docker rm -f/)) {
        rest = substr(line, RSTART + RLENGTH)
        if (rest !~ /^( -v|v)([^[:alnum:]_-]|$)/) {
          print NR ":" $0
          break
        }
        line = rest
      }
    }
  ' "$1"
}
for spec in \
  'docs/35-install-from-images.md|^## Start again from nothing$|^## ' \
  'docs/35-install-from-images.md|^#### TrueNAS: remove Boss Man completely$|^#### ' \
  'apps/site/src/guides/_shared/install/after-the-install.md|^### Start again from nothing$|^##+ ' \
  'apps/site/src/guides/install-on-truenas.md|^## Remove Boss Man completely$|^## '; do
  IFS='|' read -r rfile rstart rstop <<< "$spec"
  rm_miss="$(removal_rm_without_v "$rfile" "$rstart" "$rstop")"
  [ -z "$rm_miss" ] && ok "$rfile ($rstart): every removal docker rm -f passes -v" || bad "$rfile ($rstart) has removal docker rm -f without -v: ${rm_miss//$'\n'/; }"
done
# Self-test: dropping -v from a removal command must make the check catch it.
sed '0,/docker rm -f -v/s/docker rm -f -v/docker rm -f/' apps/site/src/guides/_shared/install/after-the-install.md > "$T/after-no-v.md"
[ -n "$(removal_rm_without_v "$T/after-no-v.md" '^### Start again from nothing$' '^##+ ')" ] \
  && ok "the removal -v check catches a removal docker rm -f without -v" \
  || bad "the removal -v check missed a removal docker rm -f without -v"
echo "$cfg" | jq -r '.services.updater.environment.UPDATER_LAUNCHER_ENV' | grep '^BOSSMAN_INSTALL_LABEL=com.bossman.install=' >/dev/null && ok "the launcher gets the install label to stamp on runners, guards and the pack volume" || bad "UPDATER_LAUNCHER_ENV lacks BOSSMAN_INSTALL_LABEL"
# BOS-2788: docker-compose.images.yml is not a default Compose file name, so every guide step that runs compose with images.env must
# pass -f docker-compose.images.yml, as this test does. Both guides are read; a step with --env-file images.env and no -f fails.
# BOS-3067: the website's image-install commands are in the shared blocks (every host page is built from them).
for guide in docs/35-install-from-images.md apps/site/src/guides/_shared/install/*.md; do
  [ -f "$guide" ] || { bad "$guide is missing"; continue; }
  nof="$(grep -n 'docker compose .*--env-file images\.env' "$guide" | grep -v -- '-f docker-compose\.images\.yml' || true)"
  [ -z "$nof" ] && ok "$guide: every image-install compose command names -f docker-compose.images.yml" || bad "$guide: compose command without -f docker-compose.images.yml: $nof"
done

# BOS-2796: the compose file's own usage comment and the launcher's guard-missing message show the same command.
for f in docker-compose.images.yml apps/launcher/src/launcher.ts; do
  nof="$(grep -n 'docker compose .*--env-file images\.env' "$f" | grep -v -- '-f docker-compose\.images\.yml' || true)"
  [ -z "$nof" ] && ok "$f: every image-install compose command names -f docker-compose.images.yml" || bad "$f: compose command without -f docker-compose.images.yml: $nof"
done

# BOS-2388: the real install half below only runs with a Docker daemon and INSTALL_RELEASE_JSON, so a workflow that builds its
# test release.json by hand can drift from what the install needs and only GitHub notices. Check the contract here, with no daemon:
#  1. every image scripts/render-image-env.sh requires is in the list the .github/workflows/ci.yml install step puts in release.json;
#  2. a release.json built from that list renders through scripts/render-image-env.sh, in the environment test-shell.sh gives the
#     real half (no GITHUB_REPOSITORY), and docker-compose.images.yml accepts the result (a required variable left unset fails here).
# The images the workflow lists are read from its "for pair in name:boss-man-name:tag ..." loop; the ones the script requires from
# its "for image in ...; do" loop. Decision (BOS-2388): publish.yml and release.yml are not checked this way. Their image list is
# the owner's PUBLISH_IMAGES variable (default in scripts/publish-images.sh is smaller than the install needs, on purpose), which a
# static check cannot read; render-image-env.sh already refuses such a release by name and says to add the image to PUBLISH_IMAGES.
# Either one not found is a failure, not a pass: the check must not go quiet when a file is reshaped.
need="$(sed -n 's/^for image in \(.*\); do$/\1/p' scripts/render-image-env.sh | tr ' ' '\n' | grep -E '^[a-z]+$' | sort -u)"
have="$(grep -E 'for pair in .*boss-man-' .github/workflows/ci.yml | tr ' ' '\n' | grep -oE '^[a-z]+:boss-man-[a-z]+:' | cut -d: -f1 | sort -u)"
if [ -z "$need" ] || [ -z "$have" ]; then
  bad "could not read the image lists (scripts/render-image-env.sh 'for image in ...; do' gave '${need//$'\n'/ }', .github/workflows/ci.yml 'for pair in ...' gave '${have//$'\n'/ }')"
else
  missing="$(comm -23 <(echo "$need") <(echo "$have") | sed 's/^/boss-man-/' | tr '\n' ' ')"
  [ -z "$missing" ] && ok "the CI install step's release.json lists every image render-image-env.sh requires" \
    || bad "the CI install step (.github/workflows/ci.yml) builds release.json without: ${missing% } (scripts/render-image-env.sh requires them)"
  imgs=""
  for n in $have; do imgs="$imgs${imgs:+,}{\"name\":\"boss-man-$n\",\"digest\":\"$D\"}"; done
  echo "{\"schema\":1,\"version\":\"ci\",\"registries\":[\"registry.invalid/ci\"],\"images\":[$imgs]}" > "$T/ci-release.json"
  # BOS-1227: the updater's compose needs BOSSMAN_UPDATER_REPO, which render-image-env.sh writes only from GITHUB_REPOSITORY (set on
  # GitHub's runners and by the real half below, which defaults it the same way), so the render gets a made-up one here.
  if env -u GITHUB_REPOSITORY_OWNER GITHUB_REPOSITORY=example/boss-man scripts/render-image-env.sh "$T/ci-release.json" > "$T/ci-images.env" 2> "$T/ci-render.err"; then
    if env -u GITHUB_REPOSITORY -u GITHUB_REPOSITORY_OWNER docker compose --env-file "$T/ci-images.env" --profile '*' -f docker-compose.images.yml config -q 2> "$T/ci-compose.err"; then
      ok "a release.json built like the CI install step renders and docker-compose.images.yml accepts it"
    else
      bad "docker-compose.images.yml refuses the images.env rendered from the CI install step's release.json: $(tr '\n' ' ' < "$T/ci-compose.err")"
    fi
  else
    bad "scripts/render-image-env.sh refuses a release.json built like the CI install step: $(tr '\n' ' ' < "$T/ci-render.err")"
  fi
fi

# BOS-5082: the images job tags a local boss-man-runner:current, which hid a launcher asking for that name (a real image install has
# none). The workflow takes the tag away before the real half: this script can't, test-shell.sh scrubs GITHUB_ACTIONS.
if awk '/^ *docker rmi boss-man-runner:current/ { gone = 1 } /INSTALL_RELEASE_JSON=.* scripts\/install-images\.test\.sh/ { ran = gone } END { exit !ran }' .github/workflows/ci.yml; then
  ok "CI takes the local boss-man-runner:current tag away before the real install"
else
  bad ".github/workflows/ci.yml runs the real install with a local boss-man-runner:current tag in place, which hides an installer that uses it"
fi

# BOS-2921: the compose file's UPDATER_SPEC_ENV block is a contract with the updater, which refuses some keys there because it sets
# them for each colour from the release. BOS-2817 added BOSSMAN_IMAGE_INSTALL to the block; the updater then refused to start, and
# only the real-install half (a Docker daemon) noticed, so GitHub run 46003749123 was the first to see it. Checked here, with no
# daemon or Docker CLI, by running the updater's real config parser (apps/updater/src/config.ts) on the block: no second copy of the
# refused keys can drift. apps/updater/scripts/spec-env-refused.mjs does that; this only runs it on the compose file and a broken copy.
# It needs no installed package (BOS-2921's own GitHub red: the images job has no node_modules, so the updater's tsx was missing):
# Node 22.6+ loads config.ts itself with --experimental-strip-types. A Node older than that says so and the check says it could not run.
# GitHub CI runs this test's no-daemon half on every branch; that is what the fix asks for, and the full check runs the tip's copy.
spec_env() { node --experimental-strip-types apps/updater/scripts/spec-env-refused.mjs "$@"; }
# A code line naming the parser also makes a config.ts change run this test (scripts/shell-tests-for-changes.sh reads code lines only).
[ -f apps/updater/src/config.ts ] || bad "apps/updater/src/config.ts is missing: the UPDATER_SPEC_ENV check runs the updater's parser from it"
if [ -x "$(command -v node)" ]; then
  rrc=0; rout="$(spec_env docker-compose.images.yml 2>&1)" || rrc=$?
  if [ "$rrc" -eq 0 ]; then ok "the updater accepts docker-compose.images.yml's UPDATER_SPEC_ENV block"
  elif [ "$rrc" -eq 1 ]; then bad "the updater refuses docker-compose.images.yml's UPDATER_SPEC_ENV block: ${rout#REFUSED }"
  else bad "could not check docker-compose.images.yml's UPDATER_SPEC_ENV block against the updater: $rout"; fi
  # The check must catch a refused key; a copy that has one more line it must refuse proves it does, not just says ok.
  awk '/^[[:space:]]*UPDATER_SPEC_ENV: *\|/ { print; print "        BOSSMAN_IMAGE_INSTALL=1"; next } { print }' \
    docker-compose.images.yml > "$T/spec-env-bad.yml"
  rrc=0; rout="$(spec_env "$T/spec-env-bad.yml" 2>&1)" || rrc=$?
  if [ "$rrc" -eq 1 ] && [[ "$rout" == *BOSSMAN_IMAGE_INSTALL* ]]; then ok "the UPDATER_SPEC_ENV check names BOSSMAN_IMAGE_INSTALL on a copy with it set"
  else bad "the UPDATER_SPEC_ENV check missed BOSSMAN_IMAGE_INSTALL on a copy with it set (exit $rrc): $rout"; fi
else bad "no node to check docker-compose.images.yml's UPDATER_SPEC_ENV block against the updater"; fi

# BOS-3838 / BOS-4858: the guide's backup and restore commands, read out of its own code blocks. The merge check runs this part (no Docker needed), so a
# guide edit that adds, drops or rewords one of the eight commands (including the pg_isready -h 127.0.0.1 wait between steps 3 and 4) fails here and not only in the real half's restore drill at the end.
guide=docs/35-install-from-images.md
drill_cmds="$(awk '/^### Daily database backup, copy-off and restore/{s=1;next} /^### /{s=0} s&&/^[[:space:]]*```/{f=!f;next} s&&f{sub(/^[[:space:]]+/,"");print}' "$guide")"
pick() { local n; n="$(printf '%s\n' "$drill_cmds" | grep -cE -- "$1")"; [ "$n" = 1 ] || { echo "FAIL restore drill: the guide has $n commands matching '$1', this test expects exactly 1 (the guide's backup and restore steps changed: update the drill)" >&2; return 1; }; printf '%s\n' "$drill_cmds" | grep -E -- "$1"; }
c_keys="$(pick 'tar czf -')" && c_cp="$(pick 'docker compose .* cp backup:/backups')" && c_setup="$(pick 'run --rm setup$')" \
  && c_untar="$(pick 'tar xzpf')" && c_dbup="$(pick 'up -d db$')" && c_wait="$(pick 'pg_isready -h 127\.0\.0\.1')" \
  && c_load="$(pick '^gunzip -c .*exec -T db psql')" && c_up="$(pick 'docker compose .* up -d$')" \
  || { bad "restore drill: could not find all eight backup and restore commands in the guide"; exit 1; }
[ "$(printf '%s\n' "$drill_cmds" | grep -c .)" = 8 ] && ok "the guide's backup and restore section has the 8 commands the restore drill runs, each found once" || { bad "the guide's backup and restore section has $(printf '%s\n' "$drill_cmds" | grep -c .) commands, not 8 (a new command needs a place in the restore drill)"; exit 1; }

# BOS-4858: "Going back after an update" stops updater, launcher, the install-labelled containers, and boss-man-backup-1 (which had no install label on beta.7 or earlier).
goback_cmds="$(awk '/^\*\*Going back after an update\.\*\*/{s=1;next} /^\*\*The updater updates itself/{s=0} s&&/^[[:space:]]*```/{f=!f;next} s&&f{sub(/^[[:space:]]+/,"");print}' "$guide")"
goback_order=('^docker stop boss-man-updater$' '^docker stop boss-man-launcher$' '--filter label=com[.]bossman[.]install=boss-man .*docker stop' '^docker stop boss-man-backup-1$')
gb_prev=0; gb_ok=1
for pat in "${goback_order[@]}"; do
  gb_n="$(awk -v p="$pat" '$0 ~ p { print NR; exit }' <<<"$goback_cmds")"
  { [ -n "$gb_n" ] && [ "$gb_n" -gt "$gb_prev" ]; } && gb_prev="$gb_n" || { gb_ok=0; echo "$guide: going-back stop command missing or out of order: $pat"; }
done
[ "$gb_ok" = 1 ] && [ "$(printf '%s\n' "$goback_cmds" | grep -c .)" = 4 ] \
  && ok "the guide's going-back section stops updater, launcher, install-labelled containers, and boss-man-backup-1 in order" \
  || bad "the guide's going-back section stop commands are missing, extra or out of order"

# BOS-4100: the guide's one-off command for an install made before the container log limit, read out of its own code block. It is part of
# the no-Docker half too, so a guide edit that drops or rewords it fails the merge check and not only the real half below. It must be the
# one command naming db, backup and proxy (never the updater, which a bare "up -d" could start again from an older image).
log_cmds="$(awk '/^#### Container log limit/{s=1;next} /^##/{s=0} s&&/^[[:space:]]*```/{f=!f;next} s&&f{sub(/^[[:space:]]+/,"");print}' "$guide")"
[ "$(printf '%s\n' "$log_cmds" | grep -c .)" = 1 ] && grep -qE '^docker compose --env-file images\.env -f docker-compose\.images\.yml up -d db backup proxy$' <<<"$log_cmds" \
  && ok "the guide's container log limit section has one command: up -d db backup proxy" \
  || { bad "the guide's 'Container log limit' section has $(printf '%s\n' "$log_cmds" | grep -c .) commands (want exactly 1: docker compose --env-file images.env -f docker-compose.images.yml up -d db backup proxy)"; exit 1; }

# BOS-4985: the guide's forgotten-password reset commands (default and TrueNAS), read out of their code blocks.
reset_cmd="$(awk '/^### Reset a forgotten owner password/{s=1;next} /^### /{s=0} s&&/^[[:space:]]*```/{f=!f;next} s&&f{sub(/^[[:space:]]+/,"");print}' "$guide")"
truenas_reset_cmd="$(awk '/^#### TrueNAS: reset a forgotten owner password/{s=1;next} /^#### /{s=0} s&&/^[[:space:]]*```/{f=!f;next} s&&f{sub(/^[[:space:]]+/,"");print}' "$guide")"
[ "$(printf '%s\n' "$reset_cmd" | grep -c .)" = 1 ] \
  && grep -qF 'label=com.bossman.install=boss-man' <<<"$reset_cmd" \
  && grep -qF 'label=com.bossman.colour' <<<"$reset_cmd" \
  && grep -qF 'node dist/reset-password.js' <<<"$reset_cmd" \
  && ok "the guide's password-reset section has one label-filtered command for boss-man" \
  || { bad "the guide's password-reset section is missing or invalid: $reset_cmd"; exit 1; }
[ "$(printf '%s\n' "$truenas_reset_cmd" | grep -c .)" = 1 ] \
  && grep -qF 'label=com.bossman.install=ix-boss-man' <<<"$truenas_reset_cmd" \
  && grep -qF 'label=com.bossman.colour' <<<"$truenas_reset_cmd" \
  && grep -qF 'node dist/reset-password.js' <<<"$truenas_reset_cmd" \
  && ok "the guide's TrueNAS password-reset section has one label-filtered command for ix-boss-man" \
  || { bad "the guide's TrueNAS password-reset section is missing or invalid: $truenas_reset_cmd"; exit 1; }
# BOS-4985: a release made before the host password-reset tool has no dist/reset-password.js. install-test.yml sets
# INSTALL_BEFORE_RESET_PASSWORD=1 only when the release's tag lacks apps/server/src/reset-password.ts. Skip only when
# BOTH the live container lacks dist/reset-password.js AND INSTALL_BEFORE_RESET_PASSWORD=1, so a later release that loses
# dist/reset-password.js still fails.
reset_password_verdict() { # <1 when live container has dist/reset-password.js, 0 otherwise> <1 when release predates the tool>: run, skip or fail
  if [ "$1" = 1 ]; then echo run; elif [ "$2" = 1 ]; then echo skip; else echo fail; fi
}
[ "$(reset_password_verdict 1 "") $(reset_password_verdict 1 1) $(reset_password_verdict 0 "") $(reset_password_verdict 0 1)" = "run run fail skip" ] \
  && ok "the password-reset check skips only when the container lacks dist/reset-password.js and the release predates the tool" \
  || bad "unexpected reset_password_verdict table: $(reset_password_verdict 1 "") $(reset_password_verdict 1 1) $(reset_password_verdict 0 "") $(reset_password_verdict 0 1)"

# BOS-2904: names can carry a hash, so a project's runner and guard are found by label, never by a built name.
find_name() { docker ps -a --filter "label=com.bossman.install=$1" --filter "label=boss-man.company=smoke" --filter "label=$2" --format '{{.Names}}' | awk 'NR==1'; }

# BOS-4354 / BOS-5242: wait until a launcher has no runner work in flight. Either install's live server can trigger a
# size-setting drain that recreates its smoke runner and guard under the same names (for example when the second install's
# containers narrow the shared-host memory cap and push the first runner's current limit over budget); while that locked
# job runs, the old container is absent and the new one may not be started yet.
wait_launcher_idle() {
  local fn="$1" label="$2" deadline=$((SECONDS + 30)) busy_out
  while :; do
    if busy_out="$("$fn" GET /busy 2>&1)"; then
      case "$busy_out" in *'"busy":false'*) return 0 ;; esac
    fi
    [ "$SECONDS" -lt "$deadline" ] || { echo "note: the $label launcher was still busy after 30s: $busy_out"; return 1; }
    sleep 2
  done
}

# BOS-5242: read one install's smoke runner label and mounts (one docker inspect), guard running state and launcher listing
# while its launcher is idle. A size-setting drain recreate can begin right after wait_launcher_idle returns busy:false,
# leaving $rname/$gname briefly absent (Error: No such object) or the listing momentarily empty. Re-read at most once, and
# only on a transient absence/not-running condition when the launcher is busy now or both containers are already back running.
# Wrong labels, extra runners (>1 listed) or missing/stopped containers on an idle launcher are never masked.
read_smoke_state() {
  local fn="$1" label="$2" proj="$3" rname="$4" gname="$5" attempt r_info r_rc g_rc slugs busy_now r_now g_now tab=$'\t'
  smoke_r_name="$rname"; smoke_g_name="$gname"; smoke_attempts=0
  for attempt in 1 2; do
    smoke_attempts="$attempt"
    wait_launcher_idle "$fn" "$label" || true
    [ -n "$smoke_r_name" ] || smoke_r_name="$(find_name "$proj" boss-man.launcher=1)"
    [ -n "$smoke_g_name" ] || smoke_g_name="$(find_name "$proj" boss-man.netguard=1)"
    r_rc=0; g_rc=0; smoke_label=""; smoke_mounts=""; smoke_guard_run=""
    if [ -n "$smoke_r_name" ]; then
      r_info="$(docker inspect --format '{{index .Config.Labels "com.bossman.install"}}{{"\t"}}{{range .Mounts}}{{.Name}} {{end}}' "$smoke_r_name" 2>&1)" || r_rc=$?
      if [ "$r_rc" -eq 0 ]; then
        smoke_label="${r_info%%"$tab"*}"
        smoke_mounts="${r_info#*"$tab"}"
      else
        smoke_label="$r_info"
      fi
    else
      r_rc=1; smoke_label="missing runner"
    fi
    if [ -n "$smoke_g_name" ]; then
      smoke_guard_run="$(docker inspect --format '{{.State.Running}}' "$smoke_g_name" 2>&1)" || g_rc=$?
    else
      g_rc=1; smoke_guard_run="missing guard"
    fi
    smoke_list="$("$fn" GET /runners 2>&1)"
    slugs="$( (printf '%s\n' "$smoke_list" | grep -o '"slug"' || true) | wc -l | tr -d ' ')"
    if [ "$r_rc" -eq 0 ] && [ "$g_rc" -eq 0 ] && [ "$smoke_guard_run" = true ] && [ "$slugs" -ge 1 ]; then
      return 0
    fi
    [ "$attempt" -eq 1 ] || return 0
    busy_now="$("$fn" GET /busy 2>&1 || true)"
    case "$busy_now" in *'"busy":true'*) continue ;; esac
    [ -n "$smoke_r_name" ] || smoke_r_name="$(find_name "$proj" boss-man.launcher=1)"
    [ -n "$smoke_g_name" ] || smoke_g_name="$(find_name "$proj" boss-man.netguard=1)"
    if [ -n "$smoke_r_name" ] && [ -n "$smoke_g_name" ]; then
      r_now="$(docker inspect --format '{{.State.Running}}' "$smoke_r_name" 2>&1 || true)"
      g_now="$(docker inspect --format '{{.State.Running}}' "$smoke_g_name" 2>&1 || true)"
      if [ "$r_now" = true ] && [ "$g_now" = true ]; then continue; fi
    fi
    return 0
  done
}

# BOS-5242 self-test (no Docker daemon): prove read_smoke_state rides out a mid-recreate gap without masking real faults.
smoke_state_selftest() {
  local mode="$1" st="$T/smoke-state-$1"
  mkdir -p "$st/bin"; printf '0\n' > "$st/n"; printf '0\n' > "$st/b"
  printf '#!/bin/sh\nexit 0\n' > "$st/bin/sleep"
  # shellcheck disable=SC2016 # written out as a fake docker script; variables expand when it runs
  cat > "$st/bin/docker" <<'EOF'
#!/bin/sh
shift
fmt="" target=""
if [ "$1" = --format ]; then fmt="$2"; target="$3"; fi
case "$fmt" in
  *'Config.Labels'*)
    nc=$(( $(cat "$SMOKE_ST/n") + 1 )); printf '%s\n' "$nc" > "$SMOKE_ST/n"
    case "$SMOKE_MODE:$nc" in
      ok:*|leak:*) printf 'p1\tp1_claude-pack \n' ;;
      wrong_label:*) printf 'p2\tp1_claude-pack \n' ;;
      busy_recreate:1|fast_recreate:1|removed:*) echo "Error: No such object: $target" >&2; exit 1 ;;
      busy_recreate:*|fast_recreate:*) printf 'p1\tp1_claude-pack \n' ;;
    esac ;;
  *'State.Running'*)
    case "$SMOKE_MODE" in
      removed) echo "Error: No such object: $target" >&2; exit 1 ;;
      *) echo true ;;
    esac ;;
esac
EOF
  chmod +x "$st/bin/sleep" "$st/bin/docker"
  (
    export PATH="$st/bin:$PATH" SMOKE_MODE="$mode" SMOKE_ST="$st"
    fake_call() {
      local bc
      if [ "$2" = /busy ]; then
        bc=$(( $(cat "$st/b") + 1 )); printf '%s\n' "$bc" > "$st/b"
        if [ "$mode" = busy_recreate ] && [ "$bc" -eq 2 ]; then echo '200 {"busy":true,"jobs":1}'; else echo '200 {"busy":false,"jobs":0}'; fi
      else
        case "$mode" in
          leak) echo '200 [{"slug":"smoke"},{"slug":"other"}]' ;;
          busy_recreate) [ "$(cat "$st/n")" -le 1 ] && echo '200 []' || echo '200 [{"slug":"smoke"}]' ;;
          *) echo '200 [{"slug":"smoke"}]' ;;
        esac
      fi
    }
    read_smoke_state fake_call test p1 r1 g1
    printf '%s|%s|%s|%s|%s\n' "$smoke_attempts" "$smoke_label" "$smoke_mounts" "$smoke_guard_run" "$( (printf '%s\n' "$smoke_list" | grep -o '"slug"' || true) | wc -l | tr -d ' ')"
  )
}
[ "$(smoke_state_selftest ok)" = "1|p1|p1_claude-pack |true|1" ] \
  && [ "$(smoke_state_selftest busy_recreate)" = "2|p1|p1_claude-pack |true|1" ] \
  && [ "$(smoke_state_selftest fast_recreate)" = "2|p1|p1_claude-pack |true|1" ] \
  && [ "$(smoke_state_selftest removed)" = "1|Error: No such object: r1||Error: No such object: g1|1" ] \
  && [ "$(smoke_state_selftest wrong_label)" = "1|p2|p1_claude-pack |true|1" ] \
  && [ "$(smoke_state_selftest leak)" = "1|p1|p1_claude-pack |true|2" ] \
  && ok "read_smoke_state retries once on a mid-recreate gap and never masks a missing runner, wrong label or extra runner" \
  || bad "read_smoke_state self-test failed: ok=$(smoke_state_selftest ok) busy=$(smoke_state_selftest busy_recreate) fast=$(smoke_state_selftest fast_recreate) removed=$(smoke_state_selftest removed) label=$(smoke_state_selftest wrong_label) leak=$(smoke_state_selftest leak)"

# ---- The real install ----
if [ -z "${INSTALL_RELEASE_JSON:-}" ]; then
  echo "skip: real install (set INSTALL_RELEASE_JSON to run it)"
  exit "$fail"
fi
docker info >/dev/null 2>&1 || { bad "INSTALL_RELEASE_JSON is set but there is no Docker daemon"; exit 1; }
# test-shell.sh scrubs the environment, so GITHUB_REPOSITORY is not set here; the updater's compose needs BOSSMAN_UPDATER_REPO.
GITHUB_REPOSITORY="${GITHUB_REPOSITORY:-example/boss-man}" scripts/render-image-env.sh "$INSTALL_RELEASE_JSON" ${INSTALL_REGISTRY:+"$INSTALL_REGISTRY"} > "$T/real.env" || { bad "images.env from release.json"; exit 1; }
P="bminstall$$"
P2="${P}b"
# BOS-3838: a third install, the restore drill's fresh machine (see the drill block at the end).
P3="${P}c"
second_up=0
third_up=0
{
  cat "$T/real.env"
  # The updater only starts on a release number like 0.1.0 or 0.1.0-beta.1; the CI release.json says "ci". Later lines win.
  echo "BOSSMAN_VERSION=0.0.0-install"
  echo "BOSSMAN_HOST_PORT=${INSTALL_HOST_PORT:-31100}"
  echo "BOSSMAN_PORTAL_HOST_PORT=${INSTALL_PORTAL_PORT:-31101}"
  echo "BOSSMAN_RUNNER_NETWORK=${P}_default"
} > "$T/run.env"
dc() { docker compose -p "$P" --env-file "$T/run.env" -f docker-compose.images.yml --profile images "$@"; }
# BOS-2804: the updater makes the server colours and the launcher (not compose) under names that follow the project, so a second
# install on this Docker host cannot share a name; removal stays by label.
NL="${P}-launcher"
# BOS-2803: removal follows the guide's "Start again from nothing" (docs/35-install-from-images.md) step for step, then checks nothing is
# left. The updater and the launcher made containers compose does not know; they hold the volumes, so they go before `down -v`.
# BOS-2851: runners and guards are found by this project's install label, so another install on the host is left alone. For older
# unlabelled ones (made before BOS-2803), Docker has no "no label" filter — `--filter label=com.bossman.install` matches every labelled
# container, a second install's too — so the guide lists them by inspecting each one's install label and the test helps only with the
# id listing below. The test still refuses to start where unlabelled runners or guards exist (INSTALL_ALLOW_SHARED_HOST=1 overrides,
# and then it accepts that a shared host's unlabelled ones may be removed, since nothing labels them to tell them apart).
# unlabelled_ids <launcher|netguard label>: ids of containers with that label whose install label is empty, as the guide's inspect shows.
unlabelled_ids() { docker ps -aq --filter "label=$1" | xargs -r docker inspect -f '{{if not (index .Config.Labels "com.bossman.install")}}{{.Id}}{{end}}'; }
if [ -z "${INSTALL_ALLOW_SHARED_HOST:-}" ] && [ -n "$(unlabelled_ids boss-man.launcher=1; unlabelled_ids boss-man.netguard=1)" ]; then
  bad "this host already has unlabelled Boss Man runners or guards (made before the install label), and the guide's removal lists them as this install's (set INSTALL_ALLOW_SHARED_HOST=1 to allow)"; exit 1
fi
# BOS-4492: Docker gives a container an unnamed (64-hex) volume for each VOLUME its image declares when nothing is mounted there
# (the backup service gets one from Postgres's image). No name ties it to the project after the container goes, so record them
# while the containers still exist and fail if any survive removal.
project_unnamed_volumes() {
  local proj="$1" ids
  ids="$({
    docker ps -aq --filter "label=com.bossman.install=$proj"
    docker ps -aq --filter "label=com.docker.compose.project=$proj"
  } | sort -u)"
  [ -n "$ids" ] || return 0
  printf '%s\n' "$ids" \
    | xargs -r docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}' \
    | grep -xE '[0-9a-f]{64}' | sort -u || true
}
unnamed_volumes_left() {
  local f="$1"
  [ -s "$f" ] || return 0
  docker volume ls -q > "$T/all-volumes.txt" || return 0
  grep -xF -f "$f" "$T/all-volumes.txt" || true
}
# A second install's runner survives this install's removal, and removing this install's container with -v drops its unnamed volume:
# make two fake labelled containers (ours with an unnamed volume), remove only this project's with the guide's filter and -v, and
# check the other container survives while our unnamed volume is gone. Output is logged, not hidden, so a failure says what docker said.
if docker image inspect busybox >"$T/second.log" 2>&1 || docker pull -q busybox >>"$T/second.log" 2>&1; then
  other="${P}_other"
  mine_anon=""
  if docker run -d --name "${P}_keep" --label com.bossman.install="$other" --label boss-man.launcher=1 busybox sleep 60 >>"$T/second.log" 2>&1 \
    && docker run -d -v /anon --name "${P}_mine" --label com.bossman.install="$P" --label boss-man.launcher=1 busybox sleep 60 >>"$T/second.log" 2>&1; then
    mine_anon="$(docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}' "${P}_mine" | grep -xE '[0-9a-f]{64}' || true)"
    docker ps -aq --filter "label=com.bossman.install=$P" --filter label=boss-man.launcher=1 | xargs -r docker rm -f -v >>"$T/second.log" 2>&1
  fi
  keep="$(docker ps -aq --filter name="${P}_keep")"
  mine="$(docker ps -aq --filter name="${P}_mine")"
  if [ -n "$keep" ] && [ -z "$mine" ]; then
    ok "removal by the install label leaves a second install's runner and removes only this install's"
  else bad "removal by the install label did not leave a second install's runner alone"; fi
  if [ -n "$mine_anon" ]; then
    printf '%s\n' "$mine_anon" > "$T/mine-anon.txt"
    left_anon="$(unnamed_volumes_left "$T/mine-anon.txt")"
    if [ -z "$left_anon" ]; then
      ok "removal with docker rm -f -v drops a container's unnamed volume"
    else
      bad "removal left the container's unnamed volume behind: ${left_anon//$'\n'/ }"
      printf '%s\n' "$left_anon" | xargs -r docker volume rm >>"$T/second.log" 2>&1 || true
    fi
  else bad "second-install survival container did not create an unnamed volume to test -v"; fi
  docker rm -f -v "${P}_keep" "${P}_mine" >>"$T/second.log" 2>&1 || true
else ok "second-install survival test skipped (no busybox image and could not pull one)"; fi
guide_removal() {
  # Output goes to a log file, not away: the listings after this step are what fail the test, and the log says why.
  {
    docker ps -aq --filter "label=com.bossman.install=$P" | xargs -r docker rm -f -v
    docker ps -aq --filter "label=com.bossman.install=$P" --filter label=boss-man.launcher=1 | xargs -r docker rm -f -v
    docker ps -aq --filter "label=com.bossman.install=$P" --filter label=boss-man.netguard=1 | xargs -r docker rm -f -v
    # BOS-4492: the guide's second container command, by Compose's own project label (catches a backup container made before it had the install label).
    docker ps -aq --filter "label=com.docker.compose.project=$P" | xargs -r docker rm -f -v
    # The guide's handling of older unlabelled runners and guards: list them by inspecting each one's install label, then the operator
    # removes the ones that are this install's. Here every unlabelled one on the host is this install's (the guard above refused to start
    # otherwise, unless INSTALL_ALLOW_SHARED_HOST was set), so the test removes the unlabelled ones it listed.
    unlabelled_ids boss-man.launcher=1 | xargs -r docker rm -f -v
    unlabelled_ids boss-man.netguard=1 | xargs -r docker rm -f -v
  } >> "$T/removal.log" 2>&1
  dc down -v --remove-orphans > "$T/down.log" 2>&1
  {
    docker volume ls -q --filter "label=com.bossman.install=$P" | xargs -r docker volume rm
    docker volume ls -q --filter name=boss-man-claude-pack | xargs -r docker volume rm
    # Compose left config and data behind in CI (nothing mounted them); the guide's last removal takes what is named for the project.
    docker volume ls -q --filter "name=^${P}_" | xargs -r docker volume rm
    # BOS-4492: the guide's network command, for when down could not read the compose files.
    docker network ls -q --filter "label=com.docker.compose.project=$P" | xargs -r docker network rm
  } >> "$T/removal.log" 2>&1
}
# Remove the second install by its label, then its compose project and volumes (the same order as the guide, scoped to one install).
# Defined before the exit trap and before second_up is set, so an early stop in the second install's setup can still clean it up.
remove_second() {
  project_unnamed_volumes "$P2" > "$T/unnamed2.txt"
  # The updater and the launcher go first, in that order: they make containers (the launcher re-makes a runner's guard when it is
  # removed), so removing everything at once lets a live launcher bring back a guard after the sweep. Then everything left by label,
  # then a second sweep for anything made while the first ran.
  {
    docker rm -f -v "${P2}-updater" "${P2}-launcher"
    docker ps -aq --filter "label=com.bossman.install=$P2" | xargs -r docker rm -f -v
    docker ps -aq --filter "label=com.bossman.install=$P2" | xargs -r docker rm -f -v
    docker ps -aq --filter "label=com.docker.compose.project=$P2" | xargs -r docker rm -f -v
  } >> "$T/removal2.log" 2>&1 || true
  dc2 down -v --remove-orphans > "$T/down2.log" 2>&1
  {
    docker volume ls -q --filter "label=com.bossman.install=$P2" | xargs -r docker volume rm
    docker volume ls -q --filter "name=^${P2}_" | xargs -r docker volume rm
    docker network ls -q --filter "label=com.docker.compose.project=$P2" | xargs -r docker network rm
  } >> "$T/removal2.log" 2>&1
  second_up=0
}
# BOS-3838: the restore drill's install, removed the same way as the second (updater and launcher first, then the rest by label).
remove_third() {
  project_unnamed_volumes "$P3" > "$T/unnamed3.txt"
  {
    docker rm -f -v "${P3}-updater" "${P3}-launcher"
    docker ps -aq --filter "label=com.bossman.install=$P3" | xargs -r docker rm -f -v
    docker ps -aq --filter "label=com.bossman.install=$P3" | xargs -r docker rm -f -v
    docker ps -aq --filter "label=com.docker.compose.project=$P3" | xargs -r docker rm -f -v
  } >> "$T/removal3.log" 2>&1 || true
  dc3 down -v --remove-orphans > "$T/down3.log" 2>&1
  {
    docker volume ls -q --filter "label=com.bossman.install=$P3" | xargs -r docker volume rm
    docker volume ls -q --filter "name=^${P3}_" | xargs -r docker volume rm
    docker network ls -q --filter "label=com.docker.compose.project=$P3" | xargs -r docker network rm
  } >> "$T/removal3.log" 2>&1
  third_up=0
}
cleanup() {
  rc=$?
  # A second or third install that was started and not yet removed (the test stopped early) goes first, by its own label.
  [ "$second_up" = 1 ] && remove_second
  [ "$third_up" = 1 ] && remove_third
  project_unnamed_volumes "$P" > "$T/unnamed1.txt"
  guide_removal
  # The guide's two look-only listings, plus this install's runners and guards (by its label), plus any unlabelled one: all must be empty.
  # The second install (BOS-2804) is counted by its own label too.
  left_c="$(docker ps -a --format '{{.Names}}' --filter "label=com.bossman.install=$P"; docker ps -a --format '{{.Names}}' --filter "label=com.bossman.install=$P2"; docker ps -a --format '{{.Names}}' --filter "label=com.bossman.install=$P3"; docker ps -a --format '{{.Names}}' --filter label=boss-man.launcher=1 --filter "label=com.bossman.install=$P"; unlabelled_ids boss-man.launcher=1; docker ps -a --format '{{.Names}}' --filter label=boss-man.netguard=1 --filter "label=com.bossman.install=$P"; unlabelled_ids boss-man.netguard=1)"
  left_v="$(docker volume ls -q --filter "name=${P}_"; docker volume ls -q --filter "label=com.bossman.install=$P2"; docker volume ls -q --filter "name=^${P3}_"; docker volume ls -q --filter "label=com.bossman.install=$P"; docker volume ls -q --filter name=boss-man-claude-pack)"
  # BOS-4492: any unnamed (64-hex) volume that survived removal of P, P2 or P3 is a failure too.
  # Exception for P when BOS-4100 recreated backup with `compose up -d`: Compose carries the backup container's old anonymous volume
  # forward as a named bind (seen in BOS-4805), so `docker rm -f -v` cannot delete that one volume; clean it up explicitly below and
  # fail if it still survives. P2 and P3 never run that recreate, so their unnamed-volume checks strictly verify `docker rm -f -v`.
  if [ -s "$T/logcap-carried.txt" ]; then
    grep -vxF -f "$T/logcap-carried.txt" "$T/unnamed1.txt" > "$T/unnamed1-strict.txt" || true
  else
    cp "$T/unnamed1.txt" "$T/unnamed1-strict.txt"
  fi
  left_uv="$(unnamed_volumes_left "$T/unnamed1-strict.txt"; unnamed_volumes_left "$T/unnamed2.txt"; unnamed_volumes_left "$T/unnamed3.txt")"
  if [ -s "$T/logcap-carried.txt" ]; then
    carried_left="$(unnamed_volumes_left "$T/logcap-carried.txt")"
    if [ -n "$carried_left" ]; then
      printf '%s\n' "$carried_left" | xargs -r docker volume rm >> "$T/removal.log" 2>&1 || true
      carried_still="$(unnamed_volumes_left "$T/logcap-carried.txt")"
      [ -z "$carried_still" ] || left_uv="${left_uv}${left_uv:+$'\n'}${carried_still}"
    fi
  fi
  [ -z "$left_uv" ] || left_v="${left_v}${left_v:+$'\n'}${left_uv}"
  # BOS-4492: the project's networks too, and any container Compose started for the project that carries no install label.
  left_n="$(docker network ls -q --filter "label=com.docker.compose.project=$P")"
  left_pc="$(docker ps -a --format '{{.Names}}' --filter "label=com.docker.compose.project=$P")"
  [ -z "$left_pc" ] || left_c="$left_c $left_pc"
  if [ -n "$left_c$left_v$left_n" ]; then
    bad "removal left behind (containers: ${left_c//$'\n'/ }; volumes: ${left_v//$'\n'/ }; networks: ${left_n//$'\n'/ })"
    # Say why: the output of down, every container left on the host with its labels, and who still mounts each leftover volume.
    echo "--- down -v said: $(tail -n 12 "$T/down.log" 2>&1 | tr '\n' ';' | cut -c1-600)"
    echo "--- containers left: $(docker ps -a --format '{{.Names}} {{.Status}} {{.Label "com.bossman.install"}}' | tr '\n' ';' | cut -c1-600)"
    for v in $left_v; do echo "--- volume $v used by: $(docker ps -a --filter "volume=$v" --format '{{.Names}}' | tr '\n' ' ')"; done
  else ok "the guide's removal left no container, volume or network behind"; fi
  rm -rf "$T"
  # CI shows only the last 15 lines of a failed test, so repeat every failure here, last (BOS-2804).
  [ -z "$fails" ] || { echo "--- failures, repeated so they show last:"; printf '%s' "$fails"; }
  [ "$rc" -eq 0 ] || exit "$rc"
  exit "$fail"
}
trap cleanup EXIT

dc pull -q || { bad "pull by digest"; exit 1; }
ok "images pulled by digest ($(uname -m))"
# BOS-3669: the install is the one script the guide's pasted command runs (scripts/install-images.sh), not the manual steps. The two
# release files come from a folder instead of a download (BOSSMAN_INSTALL_FILES: this test's release.json has no GitHub release);
# the script makes the keys, adds the address, starts the stack and waits for /api/health itself, with a deadline (a cold
# pull-and-migrate can take minutes on a slow runner). The compose project is the test's own (COMPOSE_PROJECT_NAME).
mkdir -p "$T/files" "$T/install"
cp docker-compose.images.yml "$T/files/docker-compose.images.yml"
cp "$T/run.env" "$T/files/images.env"
inst() { COMPOSE_PROJECT_NAME="$P" BOSSMAN_INSTALL_FILES="$T/files" BOSSMAN_INSTALL_WAIT="${INSTALL_WAIT_SECONDS:-300}" bash scripts/install-images.sh --dir "$T/install" --host 127.0.0.1 "$@"; }
if ! inst > "$T/inst1.log" 2>&1; then
  cat "$T/inst1.log"
  docker ps -a --format '{{.Names}} {{.Status}}' | tr '\n' ';'; echo
  for c in "${P}-updater" "$NL" "${P}-server-blue"; do echo "--- $c"; docker logs --tail 12 "$c" 2>&1 | cut -c1-260; done
  bad "install-images.sh, first run"; exit 1
fi
ok "install-images.sh installed and the server answers /api/health"
grep -q 'made the keys' "$T/inst1.log" && ok "the script made the keys" || bad "the script did not say it made the keys: $(tr '\n' ';' < "$T/inst1.log" | cut -c1-500)"
grep -Eq 'One-time setup code: [23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}(-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}){3}' "$T/inst1.log" && ok "the script printed the one-time setup code" || bad "the script did not print the one-time setup code: $(tr '\n' ';' < "$T/inst1.log" | cut -c1-500)"
# BOS-4208: the really started server refuses a sign-up without the code (no account is made), and the guides' "print it again"
# command, exactly as pasted, prints the same code. Its output is shown with the code masked.
setup_refused="$(curl -sS -o "$T/setup-403.log" -w '%{http_code}' -H 'content-type: application/json' -d '{"username":"ci","password":"correct horse battery"}' "http://127.0.0.1:${INSTALL_HOST_PORT:-31100}/api/setup" 2>&1)"
[ "$setup_refused" = 403 ] && ok "the server refuses a sign-up without the setup code" || bad "a sign-up without the setup code gave '$setup_refused', wanted 403"
(cd "$T/install" && COMPOSE_PROJECT_NAME="$P" && export COMPOSE_PROJECT_NAME && docker compose --env-file images.env -f docker-compose.images.yml run --rm setup) > "$T/setup-again.log" 2>&1 || bad "running setup again"
echo "--- setup run again (code masked):"; sed -E 's/(One-time setup code: ).*/\1XXXX-XXXX-XXXX-XXXX/' "$T/setup-again.log"
code_line() { grep -oE 'One-time setup code: [A-Z0-9-]+' "$1" | tail -n 1; }
[ -n "$(code_line "$T/setup-again.log")" ] && [ "$(code_line "$T/setup-again.log")" = "$(code_line "$T/inst1.log")" ] && ok "setup run again prints the same setup code" || bad "setup run again did not print the same setup code"
grep -qxF 'BOSSMAN_BIND=127.0.0.1' "$T/install/images.env" && ok "the script wrote the address into images.env" || bad "images.env lacks BOSSMAN_BIND"
# Read the files as uid 1000, the server's user (root without capabilities cannot read them), and compare only a hash.
limg="$(grep '^BOSSMAN_REGISTRY=' "$T/run.env" | cut -d= -f2)/boss-man-launcher@$(grep '^BOSSMAN_LAUNCHER_DIGEST=' "$T/run.env" | cut -d= -f2)"
sums() { docker run --rm --network none --user 1000:1000 -v "${P}_config:/c:ro" -v "${P}_db-secret:/d:ro" --entrypoint sh "$limg" -c 'cat /c/master.key /d/db_password' | sha256sum; }
sum1="$(sums)"
[ "$sum1" != "$(printf '' | sha256sum)" ] && ok "uid 1000 can read both key files" || bad "uid 1000 cannot read the key files"
# A second run on the live install changes nothing and says what it kept (the old second `setup` run).
cp "$T/install/images.env" "$T/images.env.before"
inst > "$T/inst2.log" 2>&1 || { cat "$T/inst2.log"; bad "install-images.sh, second run"; exit 1; }
sum2="$(sums)"
grep -q 'made the keys' "$T/inst2.log" && bad "the second run made keys" || ok "the second run made no keys"
grep -q 'kept as it was' "$T/inst2.log" && ok "the second run said what it kept" || bad "the second run did not say what it kept: $(tr '\n' ';' < "$T/inst2.log" | cut -c1-500)"
cmp -s "$T/images.env.before" "$T/install/images.env" && ok "images.env is the same after the second run" || bad "images.env changed on the second run"
[ "$sum1" = "$sum2" ] && ok "key files are identical after the second run" || bad "key files changed"
curl -fsS "http://127.0.0.1:${INSTALL_HOST_PORT:-31100}/api/health" >/dev/null && ok "the server answers /api/health" || bad "the server stopped answering after the second run"
# BOS-1488: the time from this script's first command (SECONDS counts from its start) to /api/health answering. The Install
# test workflow reads it for the release's result; nothing else needs it.
[ -z "${INSTALL_SECONDS_FILE:-}" ] || echo "$SECONDS" > "$INSTALL_SECONDS_FILE"

launcher_log="$(docker logs "$NL" 2>&1)"
# The first server can answer while the launcher is missing (the updater makes the launcher first, and logs why it could not): show that.
docker inspect "$NL" >/dev/null 2>&1 || { echo "--- the launcher does not exist; updater log:"; docker logs --tail 15 "${P}-updater" 2>&1 | cut -c1-400; }
# BOS-2804: every container the install made carries its project's name and its label; nothing is left under a fixed name another install could share.
names="$(docker ps -a --filter "label=com.bossman.install=$P" --format '{{.Names}}' | sort | tr '\n' ' ')"
for want in "${P}-updater" "$NL" "${P}-server-blue"; do case " $names" in *" $want "*) ok "$want exists and carries the install's label" ;; *) bad "$want is missing or has no install label (found: $names)" ;; esac; done
# The pack volume is made only when a runner's pack installer first mounts it, so it is checked later, after a runner has started
# (the "each install has its own pack volume" check below), not here.
grep -q 'dropped to uid 1000' <<<"$launcher_log" && ok "the launcher dropped to uid 1000 with the socket's group" || bad "launcher privileges: $launcher_log"
grep -q '"msg":"data folder"' <<<"$launcher_log" && ok "the launcher found its data volume on the host" || bad "launcher data folder"
grep -q 'launcher listening' <<<"$launcher_log" && ok "the launcher is up and can reach Docker" || bad "launcher not listening"

# Ask the launcher, from inside its container, to start a runner from the published runner image (it will not get a real token, so it cannot connect; starting is the point).
tok="bmr_$(printf 'x%.0s' {1..43})"
call() { docker exec --user 1000:1000 "$NL" node -e '
const fs=require("fs");const [m,p,b]=process.argv.slice(1);
fetch("http://127.0.0.1:3105"+p,{method:m,headers:{authorization:"Bearer "+fs.readFileSync("/run/launcher/key","utf8").trim(),"content-type":"application/json"},body:b||undefined})
 .then(async r=>{console.log(r.status+" "+await r.text());process.exit(r.status<300?0:1)}).catch(e=>{console.log(String(e));process.exit(1)})' "$@"; }
out="$(call PUT /runners/smoke "{\"token\":\"$tok\"}" 2>&1)" && ok "the launcher started a runner from the published image" || bad "runner start: $out"
img="$(docker inspect --format '{{.Config.Image}}' "$(find_name "$P" boss-man.launcher=1)" 2>/dev/null)"
want="$(grep '^BOSSMAN_REGISTRY=' "$T/run.env" | cut -d= -f2)/boss-man-runner@$(grep '^BOSSMAN_RUNNER_DIGEST=' "$T/run.env" | cut -d= -f2)"
[ "$img" = "$want" ] && ok "the runner runs the digest from release.json" || bad "runner image is '$img', wanted '$want'"
# BOS-5082: the launcher installs Claude Code with a one-shot container before the runner starts, and a failed install still starts
# the runner. So run Claude Code inside the runner, from the folder its own lockfile names (the runner's rule for "ready"), and read
# the launcher's list. Releases made before the Update fix (BOS-4805) all have this fault too, so for them it is only a note.
# shellcheck disable=SC2016 # expanded inside the runner
pack_probe='d="/opt/bossman-claude/$(sha256sum /opt/bossman-claude-pack/package-lock.json | cut -c1-24)"; [ -f "$d/READY" ] || { echo "no ready Claude Code folder at $d"; exit 1; }; "$d/node_modules/.bin/claude" --version'
pack_there=1
claude="$(docker exec --user 1000:1000 "$(find_name "$P" boss-man.launcher=1)" sh -c "$pack_probe" 2>&1)" || pack_there=0
runners="$(call GET /runners 2>&1)"
case "$runners" in *'"packFault"'*) pack_there=0 ;; *'"slug":"smoke"'*) ;; *) pack_there=0 ;; esac
if [ "$pack_there" = 1 ]; then ok "Claude Code is on the runner and runs: $claude"
else
  why="Claude Code isn't on the runner: $claude | launcher's list: $runners | $(docker logs "$NL" 2>&1 | grep -i 'claude pack' | tail -1 | cut -c1-400)"
  if [ "${INSTALL_BEFORE_UPDATER_FIX:-}" = 1 ]; then echo "NOTE $why. This release was made before the fix (BOS-5082)"; else bad "$why"; fi
fi # BOS-5082
# BOS-2528 (BOS-1227 criterion 4): with INSTALL_HELPER_MOVE=1 the live stack is used once more, before the runner is removed: the updater's
# helper move recreates the launcher while this runner lives, then a move whose guard fails its check changes nothing. Needs a registry
# that takes pushes (CI's local one); see scripts/helper-move-live.sh.
#   Default: on when the registry is a local one (localhost or 127.0.0.1, which CI's is, and which takes pushes). It is on by default so the
#   proof also runs on GitHub's pre-review run, which uses main's workflow file with this branch's scripts. INSTALL_HELPER_MOVE=0 turns it
#   off; INSTALL_HELPER_MOVE=1 forces it for another registry that takes pushes.
reg_host="$(grep '^BOSSMAN_REGISTRY=' "$T/run.env" | cut -d= -f2)"
case "${INSTALL_HELPER_MOVE:-auto}:$reg_host" in
  0:*) run_move=0 ;;
  auto:localhost:*|auto:127.0.0.1:*|auto:localhost/*|auto:127.0.0.1/*) run_move=1 ;;
  auto:*) run_move=0 ;;
  *) run_move=1 ;;
esac
if [ "$run_move" = 1 ]; then
  echo "--- helper move on the live stack (BOS-1227 criterion 4)"
  scripts/helper-move-live.sh "$P" "$T/run.env" || bad "helper move on the live stack"
fi

# BOS-2804 criterion 3: a second install, under another project name, runs beside the first on this Docker host. It has its own ports,
# its own front subnet and its own runner network. Both answer; no container name, install label or pack volume is shared; and removing
# the second by its install label leaves the first (and the runner it started) running and untouched.
echo "--- second install beside the first (BOS-2804)"
base_port="${INSTALL_HOST_PORT:-31100}"; base_portal="${INSTALL_PORTAL_PORT:-31101}"
{
  cat "$T/run.env"
  echo "BOSSMAN_HOST_PORT=$((base_port + 10))"
  echo "BOSSMAN_PORTAL_HOST_PORT=$((base_portal + 10))"
  echo "BOSSMAN_RUNNER_NETWORK=${P2}_default"
  echo "BOSSMAN_FRONT_SUBNET=172.30.1.16/28"
  echo "BOSSMAN_FRONT_RANGE=172.30.1.24/29"
  echo "BOSSMAN_FRONT_PROXY_IP=172.30.1.18"
} > "$T/run2.env"
dc2() { docker compose -p "$P2" --env-file "$T/run2.env" -f docker-compose.images.yml --profile images "$@"; }
wait_first_idle() { wait_launcher_idle call first; }
wait_first_idle || true
R1="$(find_name "$P" boss-man.launcher=1)"; G1="$(find_name "$P" boss-man.netguard=1)"
p_before_pairs="$(docker ps -a --filter "label=com.bossman.install=$P" --format '{{.ID}} {{.Names}}' | sort)"
p_before="$(printf '%s\n' "$p_before_pairs" | cut -d' ' -f1 | tr '\n' ' ')"
second_since="$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)"
second_up=1
dc2 run --rm setup > "$T/setup-b.log" 2>&1 || { cat "$T/setup-b.log"; bad "setup of the second install"; exit 1; }
dc2 up -d || { dc2 logs --tail 40; bad "up of the second install"; exit 1; }
deadline=$((SECONDS + ${INSTALL_WAIT_SECONDS:-300}))
until curl -fs -o /dev/null "http://127.0.0.1:$((base_port + 10))/api/health"; do
  [ "$SECONDS" -lt "$deadline" ] || { docker ps -a --format '{{.Names}} {{.Status}}' | tr '\n' ';'; echo; for c in "${P2}-updater" "${P2}-launcher" "${P2}-server-blue"; do echo "--- $c"; docker logs --tail 12 "$c" 2>&1 | cut -c1-260; done; bad "the second install did not answer /api/health in time"; exit 1; }
  sleep 3
done
ok "the second install answers /api/health beside the first"
curl -fs -o /dev/null "http://127.0.0.1:${base_port}/api/health" && ok "the first install still answers" || bad "the first install stopped answering after the second started"
names2="$(docker ps -a --filter "label=com.bossman.install=$P2" --format '{{.Names}}' | sort | tr '\n' ' ')"
for want in "${P2}-updater" "${P2}-launcher" "${P2}-server-blue"; do case " $names2" in *" $want "*) ok "$want exists and carries the second install's label" ;; *) bad "$want is missing or has no label of the second install (found: $names2)" ;; esac; done
shared="$(comm -12 <(docker ps -a --filter "label=com.bossman.install=$P" --format '{{.Names}}' | sort) <(docker ps -a --filter "label=com.bossman.install=$P2" --format '{{.Names}}' | sort))"
[ -z "$shared" ] && ok "the two installs share no container name" || bad "container names in both installs: $shared"
# The pack volume is made when something first mounts it: the launcher's pack installer, when a runner is asked for. So a second install
# that has not started a runner has no pack volume yet, which is not a fault. Ask the second launcher for a runner of the SAME company
# name as the first install's ("smoke"; runner names carry the project since BOS-2904, so they do not clash) and read which volume each
# runner mounts: that proves one pack volume per install, and does not depend on a boss-man-claude-pack another step of the same job
# (the launcher smoke test) may have left behind.
call2() { docker exec --user 1000:1000 "${P2}-launcher" node -e '
const fs=require("fs");const [m,p,b]=process.argv.slice(1);
fetch("http://127.0.0.1:3105"+p,{method:m,headers:{authorization:"Bearer "+fs.readFileSync("/run/launcher/key","utf8").trim(),"content-type":"application/json"},body:b||undefined})
 .then(async r=>{console.log(r.status+" "+await r.text());process.exit(r.status<300?0:1)}).catch(e=>{console.log(String(e));process.exit(1)})' "$@"; }
out2="$(call2 PUT /runners/smoke "{\"token\":\"$tok\"}" 2>&1)" && ok "the second launcher started a runner with the same company name as the first install's" || bad "second install runner start: $out2"
# BOS-2904 criterion 1 & BOS-5242: same company, two installs, two runners and two guards, each stamped with its own install
# label, each launcher listing only its own; stopping and removing the second's leaves the first's alone (checked again after
# remove_second below). Read each install's state while its launcher is idle so a live settings-drain recreate cannot leave a
# container momentarily absent between two docker inspects.
read_smoke_state call first "$P" "$R1" "$G1"
r1_label="$smoke_label"; mounts1="$smoke_mounts"; g1_run="$smoke_guard_run"; l1="$smoke_list"
read_smoke_state call2 second "$P2" "" ""
R2="$smoke_r_name"; G2="$smoke_g_name"; r2_label="$smoke_label"; mounts2="$smoke_mounts"; g2_run="$smoke_guard_run"; l2="$smoke_list"
[ -n "$R1" ] && [ "$R1" != "$R2" ] && [ "$r1_label" = "$P" ] && [ "$r2_label" = "$P2" ] && ok "same company in both installs: two runners, each with its own install label" || bad "runner names or labels: $R1 ($r1_label) / $R2 ($r2_label)"
[ -n "$G1" ] && [ "$G1" != "$G2" ] && [ "$g1_run $g2_run" = "true true" ] && ok "each runner has its own running guard" || bad "the two guards ($g1_run / $g2_run): $(docker ps -a --format '{{.Names}} {{.Status}}' --filter label=boss-man.netguard=1 | tr '\n' ';')"
{ [ "$( (printf '%s\n' "$l1" | grep -o '"slug"' || true) | wc -l | tr -d ' ')" = 1 ] && [ "$( (printf '%s\n' "$l2" | grep -o '"slug"' || true) | wc -l | tr -d ' ')" = 1 ]; } && ok "each launcher lists exactly one runner (its own)" || bad "launcher listings: first [$l1] second [$l2]"
case " $mounts1" in *" ${P}_claude-pack "*) ok "the first install's runner mounts ${P}_claude-pack" ;; *) bad "the first install's runner mounts: $mounts1" ;; esac
case " $mounts2" in *" ${P2}_claude-pack "*) ok "the second install's runner mounts ${P2}_claude-pack" ;; *) bad "the second install's runner mounts: $mounts2 (launcher env: $(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "${P2}-launcher" | grep -E '^BOSSMAN_(CLAUDE_PACK_VOLUME|INSTALL_LABEL|STACK)=' | tr '\n' ' '))" ;; esac
case "$mounts1$mounts2" in *"boss-man-claude-pack"*) bad "a runner mounts the shared boss-man-claude-pack (first: $mounts1; second: $mounts2)" ;; *) ok "no runner mounts a shared boss-man-claude-pack" ;; esac
[ -n "$(docker volume ls -q --filter "name=^${P}_claude-pack\$")" ] && [ -n "$(docker volume ls -q --filter "name=^${P2}_claude-pack\$")" ] && ok "each install has its own pack volume" || bad "pack volumes: ${P}_claude-pack and ${P2}_claude-pack must both exist (volumes now: $(docker volume ls -q | grep -i pack | tr '\n' ' '))"
remove_second
left2="$(docker ps -a --format '{{.Names}}' --filter "label=com.bossman.install=$P2"; docker volume ls -q --filter "name=^${P2}_"; docker volume ls -q --filter "label=com.bossman.install=$P2"; unnamed_volumes_left "$T/unnamed2.txt")"
[ -z "$left2" ] && ok "removing the second install left nothing of it behind (including unnamed volumes)" || bad "second install left: ${left2//$'\n'/ }"
# The first install is live the whole time: its own updater may start a container of its own (a check or standby container) between the two
# reads (BOS-2979), and its own server may recreate its runner and guard once its size settings reach the launcher (BOS-4354, BOS-5242). So a
# container that only appears is listed, with its name, but is not a fault of the second's removal. Only the runner and guard may be
# replaced under the same name (the settings drain recreates those two); any other first-install container whose id changed, or whose
# id and name are both gone, was removed. When the runner or guard was replaced, the launcher's log must show no self-heal or guard
# reconcile since before the second install, which would mean it was re-made after being removed instead of recreated by the drain.
# A queued drain step can also begin recreating $R1/$G1 right after wait_first_idle returns; re-snapshot at most once only if every
# missing container is $R1/$G1 (never a core container) and the launcher is busy or $R1/$G1 are already back running.
for after_attempt in 1 2; do
  wait_first_idle || true
  p_after_pairs="$(docker ps -a --filter "label=com.bossman.install=$P" --format '{{.ID}} {{.Names}}' | sort)"
  p_after="$(printf '%s\n' "$p_after_pairs" | cut -d' ' -f1 | tr '\n' ' ')"
  p_after_names="$(printf '%s\n' "$p_after_pairs" | cut -d' ' -f2 | tr '\n' ' ')"
  p_lost=""
  p_lost_core=""
  p_replaced=""
  while read -r id name; do
    [ -n "$id" ] || continue
    case " $p_after" in *" $id "*) continue ;; esac
    case " $p_after_names" in
      *" $name "*)
        case " $R1 $G1 " in
          *" $name "*) p_replaced="$p_replaced $name" ;;
          *) p_lost="$p_lost $id"; p_lost_core="$p_lost_core $name" ;;
        esac ;;
      *)
        p_lost="$p_lost $id"
        case " $R1 $G1 " in *" $name "*) ;; *) p_lost_core="$p_lost_core $name" ;; esac ;;
    esac
  done <<< "$p_before_pairs"
  r1_after_run="$(docker inspect --format '{{.State.Running}}' "$R1" 2>&1 || true)"
  if [ -z "$p_lost" ] && [ "$r1_after_run" = true ]; then break; fi
  [ "$after_attempt" -eq 1 ] && [ -z "$p_lost_core" ] || break
  after_busy="$(call GET /busy 2>&1 || true)"
  case "$after_busy" in *'"busy":true'*) continue ;; esac
  if [ "$(docker inspect --format '{{.State.Running}}' "$R1" 2>&1 || true)" = true ] && [ "$(docker inspect --format '{{.State.Running}}' "$G1" 2>&1 || true)" = true ]; then continue; fi
  break
done
p_new=""
for id in $p_after; do case " $p_before" in *" $id "*) ;; *) p_new="$p_new $id" ;; esac; done
if [ -n "$p_new" ]; then
  p_new_text="new container(s) of the first install since before the second: $(for id in $p_new; do docker ps -a --filter "id=$id" --format '{{.ID}} {{.Names}} {{.Image}} {{.Status}} {{.Labels}}'; done | tr '\n' ';')"
  echo "note: $p_new_text"
  # A GitHub annotation, so the name can be read from the run's summary page without logging in to read the raw log (BOS-2980).
  echo "::notice title=install-images: extra first-install container::$p_new_text"
fi
if [ -n "$p_replaced" ]; then
  p_replaced_text="first-install container(s) replaced by the install itself since before the second:$p_replaced"
  echo "note: $p_replaced_text"
  echo "::notice title=install-images: recreated first-install container::$p_replaced_text"
  # A settings drain recreates the runner and guard inside the launcher's locked job, so it emits neither message below. These two
  # come only from the launcher's self-heal and guard reconcile, which means a container was re-made after it was removed.
  nl_log="$(docker logs --since "$second_since" "$NL" 2>&1)"
  case "$nl_log" in
    *"runner made again after it was removed"*|*"network guard started again"*)
      bad "the first install's launcher re-made a container after it was removed: $(printf '%s\n' "$nl_log" | grep -E 'runner made again after it was removed|network guard started again' | tail -n 5 | cut -c1-400 | tr '\n' ';')" ;;
  esac
fi
[ -z "$p_lost" ] && ok "none of the first install's containers disappeared when the second was removed" || bad "the first install lost containers: [$p_lost ] before [$p_before] after [$p_after]"
[ "$r1_after_run" = true ] && ok "the first install's runner still runs" || bad "the first install's runner stopped when the second was removed ($r1_after_run)"
curl -fs -o /dev/null "http://127.0.0.1:${base_port}/api/health" && ok "the first install still answers after the second was removed" || bad "the first install stopped answering after the second was removed"
[ -n "$(docker volume ls -q --filter "name=^${P}_claude-pack\$")" ] && ok "the first install's pack volume is untouched" || bad "the first install's pack volume is gone"

# BOS-4100: the guide's one-off command for an install made before the container log limit, run as written (read out of the guide, in the
# install's own folder and project, the way the owner runs it). The first install already has the cap, so the older state is made first:
# db, backup and proxy are recreated with a different cap (50m x 5, through the environment, which beats images.env), which stands in for
# an install whose containers were made before the limit existed. Then the guide's command runs unchanged and must give all three
# json-file 10m x 3, leave the updater's container alone (same id, still running) and leave /api/health answering. The 30 MB ceiling itself
# is Docker's: this proves the owner's command reaches the three compose services, and that it does not recreate the updater.
echo "--- container log limit: the guide's command for an install made before it (BOS-4100)"
log_of() { docker inspect --format '{{.HostConfig.LogConfig.Type}} {{index .HostConfig.LogConfig.Config "max-size"}} {{index .HostConfig.LogConfig.Config "max-file"}}' "$1" 2>&1; }
logs_of_three() { local s id out=""; for s in db backup proxy; do id="$(dc ps -q "$s")"; out="${out}${s}=$(log_of "${id:-none}"); "; done; echo "$out"; }
updater_id_before="$(docker inspect --format '{{.Id}}' "${P}-updater")"
# BOS-4492: recreating backup via `compose up -d` makes Compose carry its anonymous 64-hex volume forward by name (BOS-4805).
backup_id_before="$(dc ps -q backup)"
[ -z "$backup_id_before" ] || docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}' "$backup_id_before" | grep -xE '[0-9a-f]{64}' | sort -u > "$T/logcap-carried.txt" || true
( cd "$T/install" && COMPOSE_PROJECT_NAME="$P" BOSSMAN_LOG_MAX_SIZE=50m BOSSMAN_LOG_MAX_FILE=5 docker compose --env-file images.env -f docker-compose.images.yml up -d db backup proxy ) > "$T/logcap-old.log" 2>&1 \
  || { cat "$T/logcap-old.log"; bad "log limit: could not give db, backup and proxy the older cap"; exit 1; }
older="$(logs_of_three)"
case "$older" in "db=json-file 50m 5; backup=json-file 50m 5; proxy=json-file 50m 5; ") ok "log limit: db, backup and proxy now stand in for an older install (50m x 5)" ;; *) bad "log limit: the older cap was not applied: $older"; exit 1 ;; esac
logcap_t0=$SECONDS
( cd "$T/install" && COMPOSE_PROJECT_NAME="$P" bash -o pipefail -c "$log_cmds" ) > "$T/logcap-run.log" 2>&1; logcap_rc=$?
logcap_secs=$((SECONDS - logcap_t0))
cat "$T/logcap-run.log"
[ "$logcap_rc" = 0 ] && ok "log limit: the guide's command works as written (${logcap_secs}s)" || { bad "log limit: the guide's command failed, exit $logcap_rc: $(tail -n 8 "$T/logcap-run.log" | tr '\n' ' ' | cut -c1-400)"; exit 1; }
newer="$(logs_of_three)"
[ "$newer" = "db=json-file 10m 3; backup=json-file 10m 3; proxy=json-file 10m 3; " ] && ok "log limit: db, backup and proxy now keep 3 files of 10 MB (30 MB): $newer" || bad "log limit: after the command: $newer"
[ "$(docker inspect --format '{{.Id}}' "${P}-updater")" = "$updater_id_before" ] && ok "log limit: the updater's container was not recreated" || bad "log limit: the guide's command recreated the updater"
[ "$(docker inspect --format '{{.State.Running}}' "${P}-updater")" = true ] && ok "log limit: the updater is still running" || bad "log limit: the updater is not running after the command"
deadline=$((SECONDS + 120))
until curl -fs -o /dev/null "http://127.0.0.1:${base_port}/api/health"; do
  [ "$SECONDS" -lt "$deadline" ] || { dc logs --tail 15 db; bad "log limit: /api/health did not answer within 2 minutes of the command"; exit 1; }
  sleep 2
done
ok "log limit: the server answers /api/health after the command"
echo "::notice title=container log limit (BOS-4100)::the guide's command, as written, took db, backup and proxy from 50m x 5 to json-file 10m x 3 in ${logcap_secs}s; updater untouched; /api/health answers; $(uname -m)"

# BOS-3838 / BOS-4858: the restore drill. docs/35-install-from-images.md, "Daily database backup, copy-off and restore", gives copy-and-paste Docker
# commands; this runs each one AS WRITTEN (read out of the guide's own code blocks, so a change to the guide changes what is run), with
# made-up data only. Three changes to the text, all named: the volume prefix "boss-man_" becomes this test's project, the database
# container name "boss-man-db-1" becomes "${P3}-db-1", and the example backup file name becomes the real one. The steps are the guide's,
# in its order:
#   backup side, on the first install (made-up rows, a fresh backup of them by the real backup service): keys archive, copy backups;
#   restore side, on a fresh third install in its own folder: run --rm setup, tar xzpf over the keys, up -d db, the guide's own
#   pg_isready -h 127.0.0.1 wait (no hidden test-only wait), gunzip | exec -T db psql, up -d. Then the made-up rows must be back,
#   the keys must be the saved ones and the restored server must answer /api/health.
# Each step prints works or fails and its seconds, the last line is one ::notice annotation with all of them (read it on the run's summary
# page), and a failure fails this test.
echo "--- restore drill: the guide's backup and restore commands, as written (BOS-3838)"
drill_steps=""
# drill_run <name> <folder> <project> <command>: runs one guide command in its folder under its project, logs it, prints works or fails.
drill_run() {
  local name="$1" dir="$2" proj="$3" cmd="$4" t0=$SECONDS rc=0 log
  log="$T/drill-${name// /-}.log"
  ( cd "$dir" && COMPOSE_PROJECT_NAME="$proj" bash -o pipefail -c "$cmd" ) > "$log" 2>&1 || rc=$?
  local secs=$((SECONDS - t0))
  if [ "$rc" = 0 ]; then ok "restore drill, $name: works as written (${secs}s)"; drill_steps="${drill_steps}${name}: works ${secs}s; "
  else bad "restore drill, $name: fails, exit $rc: $(tail -n 8 "$log" | tr '\n' ' ' | cut -c1-500)"; drill_steps="${drill_steps}${name}: FAILS; "; fi
  return "$rc"
}
# psql_in <dc function> <sql>: one value from that install's database, no headers.
psql_in() { "$1" exec -T db psql -U bossman -d bossman -v ON_ERROR_STOP=1 -tA -c "$2"; }
# Made-up rows, then a fresh backup of them by the real backup service: remove the day's file and restart it, and it dumps at once.
dc exec -T db psql -U bossman -d bossman -v ON_ERROR_STOP=1 -c "create table restore_drill_marker (id int primary key, note text); insert into restore_drill_marker select g, 'made-up row ' || g from generate_series(1,3) g;" > "$T/drill-seed.log" 2>&1 || { cat "$T/drill-seed.log"; bad "restore drill: could not make the made-up rows"; exit 1; }
count_tables="select count(*) from information_schema.tables where table_schema = 'public'"
marker_sum="select md5(string_agg(id || note, ',' order by id)) from restore_drill_marker"
tables_before="$(psql_in dc "$count_tables" | tr -d '[:space:]')"
marker_before="$(psql_in dc "$marker_sum" | tr -d '[:space:]')"
{ [ -n "$tables_before" ] && [ -n "$marker_before" ]; } && ok "restore drill: made-up rows in the first install's database ($tables_before tables)" || bad "restore drill: could not read the first install's counts"
dc exec -T backup bash -c 'rm -f -- /backups/daily-*' > "$T/drill-backup.log" 2>&1 && dc restart backup >> "$T/drill-backup.log" 2>&1 || { cat "$T/drill-backup.log"; bad "restore drill: could not restart the backup service"; exit 1; }
deadline=$((SECONDS + 120))
while ! dc exec -T backup bash -c 'ls -1 /backups/daily-*.sql.gz' > "$T/drill-backup.log" 2>&1; do
  [ "$SECONDS" -lt "$deadline" ] || { dc logs --tail 20 backup; bad "restore drill: the backup service made no daily file within 2 minutes"; exit 1; }
  sleep 2
done
ok "restore drill: the backup service made a fresh daily backup of them"
# Backup side, in the first install's folder (the one the install script made), under the first install's project.
drill_run "keys archive" "$T/install" "$P" "$(printf '%s' "$c_keys" | sed "s/boss-man_/${P}_/g")" || exit 1
[ "$(stat -c %a "$T/install/boss-man-keys.tgz")" = 600 ] && ok "restore drill: the keys archive is readable only by its owner (mode 600)" || bad "restore drill: keys archive mode is $(stat -c %a "$T/install/boss-man-keys.tgz")"
keys_list="$(tar tzf "$T/install/boss-man-keys.tgz")"
{ grep -q 'config/master.key' <<<"$keys_list" && grep -q 'db-secret/db_password' <<<"$keys_list"; } && ok "restore drill: the keys archive holds the master key and the database password" || bad "restore drill: keys archive holds: $(echo "$keys_list" | tr '\n' ' ')"
drill_run "copy backups" "$T/install" "$P" "$c_cp" || exit 1
bk_file="$(find "$T/install/boss-man-backups" -maxdepth 1 -name 'daily-*.sql.gz' | sort | tail -n1)"
[ -n "$bk_file" ] && [ "$(gunzip -c "$bk_file" | grep -c restore_drill_marker)" -gt 0 ] && ok "restore drill: the copied backup holds the made-up rows ($(wc -c < "$bk_file") bytes)" || { bad "restore drill: the copied backup is missing or lacks the made-up rows ($bk_file)"; exit 1; }
bk_name="$(basename "$bk_file")"
c_load="$(printf '%s' "$c_load" | sed "s#boss-man-backups/daily-[0-9-]*\.sql\.gz#boss-man-backups/$bk_name#")"
case "$c_load" in *"boss-man-backups/$bk_name"*) ;; *) bad "restore drill: the guide's restore line names no boss-man-backups/daily-... file to replace"; exit 1 ;; esac
# Restore side: a fresh machine is a new folder with the two release files and the two copies, under a new project.
mkdir -p "$T/restore"
cp docker-compose.images.yml "$T/restore/docker-compose.images.yml"
{
  cat "$T/run.env"
  echo "BOSSMAN_HOST_PORT=$((base_port + 20))"
  echo "BOSSMAN_PORTAL_HOST_PORT=$((base_portal + 20))"
  echo "BOSSMAN_RUNNER_NETWORK=${P3}_default"
  echo "BOSSMAN_FRONT_SUBNET=172.30.1.32/28"
  echo "BOSSMAN_FRONT_RANGE=172.30.1.40/29"
  echo "BOSSMAN_FRONT_PROXY_IP=172.30.1.34"
} > "$T/restore/images.env"
cp "$T/install/boss-man-keys.tgz" "$T/restore/boss-man-keys.tgz"
cp -a "$T/install/boss-man-backups" "$T/restore/boss-man-backups"
dc3() { docker compose -p "$P3" --env-file "$T/restore/images.env" -f docker-compose.images.yml --profile images "$@"; }
sums3() { docker run --rm --network none --user 1000:1000 -v "${P3}_config:/c:ro" -v "${P3}_db-secret:/d:ro" --entrypoint sh "$limg" -c 'cat /c/master.key /d/db_password' | sha256sum; }
restore_t0=$SECONDS
third_up=1
drill_run "restore 1 make the volumes" "$T/restore" "$P3" "$(printf '%s' "$c_setup" | sed "s/boss-man_/${P3}_/g")" || exit 1
new_sum="$(sums3)"
drill_run "restore 2 put the saved keys back" "$T/restore" "$P3" "$(printf '%s' "$c_untar" | sed "s/boss-man_/${P3}_/g")" || exit 1
saved_sum="$(sums3)"
{ [ "$saved_sum" = "$sum1" ] && [ "$new_sum" != "$saved_sum" ]; } && ok "restore drill: the new key was replaced by the saved one (the key files match the first install's)" || bad "restore drill: key files after step 2 do not match the first install's (or setup made no new key)"
drill_run "restore 3 start the database" "$T/restore" "$P3" "$c_dbup" || exit 1
# BOS-4858: run the guide's own database wait command as written (no hidden test-only wait, which previously masked a missing wait in docs/35).
db_t0=$SECONDS
drill_run "restore 3b wait for the database" "$T/restore" "$P3" "$(printf '%s' "$c_wait" | sed "s/boss-man-db-1/${P3}-db-1/g")" || exit 1
grep -q 'accepting connections' "$T/drill-restore-3b-wait-for-the-database.log" \
  || { dc3 logs --tail 20 db; bad "restore drill: the guide's database wait finished without printing 'accepting connections'"; exit 1; }
db_wait=$((SECONDS - db_t0))
ok "restore drill: the guide's database wait printed 'accepting connections' after ${db_wait}s"
load_t0=$SECONDS
drill_run "restore 4 load the backup" "$T/restore" "$P3" "$c_load" || exit 1
load_s=$((SECONDS - load_t0))
[ "$(grep -c 'ERROR' "$T/drill-restore-4-load-the-backup.log")" = 0 ] && ok "restore drill: step 4 printed no error lines" || bad "restore drill: step 4 printed errors: $(grep -m 3 'ERROR' "$T/drill-restore-4-load-the-backup.log" | tr '\n' ' ' | cut -c1-400)"
tables_after="$(psql_in dc3 "$count_tables" | tr -d '[:space:]')"
marker_after="$(psql_in dc3 "$marker_sum" | tr -d '[:space:]')"
{ [ "$tables_after" = "$tables_before" ] && [ "$marker_after" = "$marker_before" ]; } && ok "restore drill: after step 4 the restored database has the same $tables_after tables and the same made-up rows" || bad "restore drill: after step 4 tables $tables_after (was $tables_before), made-up rows $marker_after (was $marker_before)"
drill_run "restore 5 start everything" "$T/restore" "$P3" "$c_up" || exit 1
deadline=$((SECONDS + ${INSTALL_WAIT_SECONDS:-300}))
while ! curl -fs -o /dev/null "http://127.0.0.1:$((base_port + 20))/api/health"; do
  [ "$SECONDS" -lt "$deadline" ] || { docker ps -a --format '{{.Names}} {{.Status}}' | tr '\n' ';'; echo; for c in "${P3}-updater" "${P3}-launcher" "${P3}-server-blue"; do echo "--- $c"; docker logs --tail 12 "$c" 2>&1 | cut -c1-260; done; bad "restore drill: the restored server did not answer /api/health in time"; exit 1; }
  sleep 3
done
restore_s=$((SECONDS - restore_t0))
ok "restore drill: the server made by step 5 answers /api/health on the restored data (all five steps ${restore_s}s, step 4 alone ${load_s}s)"
marker_final="$(psql_in dc3 "$marker_sum" | tr -d '[:space:]')"
[ "$marker_final" = "$marker_before" ] && ok "restore drill: the made-up rows are still there after the server started and migrated" || bad "restore drill: made-up rows after step 5: $marker_final (was $marker_before)"
[ "$(sums3)" = "$sum1" ] && ok "restore drill: the restored install runs on the saved keys" || bad "restore drill: the restored install's key files differ from the saved ones"
echo "restore drill: ${drill_steps}"
echo "::notice title=restore drill (BOS-3838)::${drill_steps}backup file $(wc -c < "$bk_file") bytes; database ready ${db_wait}s after step 3; step 4 ${load_s}s; steps 1 to 5 plus wait ${restore_s}s; $(uname -m)"
remove_third
left3="$(docker ps -a --format '{{.Names}}' --filter "label=com.bossman.install=$P3"; docker volume ls -q --filter "name=^${P3}_"; unnamed_volumes_left "$T/unnamed3.txt")"
[ -z "$left3" ] && ok "restore drill: the third install was removed, nothing of it left (including unnamed volumes)" || bad "restore drill: the third install left something behind: ${left3//$'\n'/ }"

call DELETE /runners/smoke >/dev/null 2>&1 || true

# BOS-4985: end-to-end host-only password reset on the live image install (blue live before update, then green live after swap).
# Uses the exact guide command extracted from docs/35-install-from-images.md, with only the test project name ($P) and --stdin (no PTY in CI).
# Releases predating the tool (INSTALL_BEFORE_RESET_PASSWORD=1 from install-test.yml) that lack dist/reset-password.js skip both blocks;
# any newer release that loses dist/reset-password.js fails here.
reset_live_cid="$(docker ps -q --filter "label=com.bossman.install=$P" --filter label=com.bossman.colour | awk 'NR==1')"
reset_has_tool=0
if [ -n "$reset_live_cid" ] && docker exec "$reset_live_cid" test -f dist/reset-password.js; then reset_has_tool=1; fi
run_reset_check=0
case "$(reset_password_verdict "$reset_has_tool" "${INSTALL_BEFORE_RESET_PASSWORD:-}")" in
  run) run_reset_check=1 ;;
  skip) echo "skip: BOS-4985 password-reset check (live container has no dist/reset-password.js and this release predates the reset tool)" ;;
  *) bad "BOS-4985: live server container (${reset_live_cid:-none}) is missing dist/reset-password.js" ;;
esac
reset_blue_ok=0 reset_green_ok=0
if [ "$run_reset_check" = 1 ]; then
  fails_before="$fails"
  echo "--- forgotten owner password reset on live install (BOS-4985, blue before swap)"
  base_url="http://127.0.0.1:${base_port}"
  extract_cookie() { awk 'tolower($0) ~ /^set-cookie:[[:space:]]*bm_session=/{sub(/^[^=]+=/,""); sub(/;.*/,""); gsub(/\r/,""); print; exit}' "$1"; }
  # Only the reset command's own lines go into the public notice, never docker or shell output.
  reset_messages() { grep -E '^(Password |Ended |Open Boss Man|Check that Boss Man|No owner account)' <<<"$1" | tr '\n' ' '; }
  setup_code="$(grep -oE 'One-time setup code: [A-Z0-9-]+' "$T/inst1.log" | tail -n 1 | awk '{print $4}')"
  reset_pw1="initial-ci-password-123"
  reset_pw2="reset-on-blue-password-456"
  reset_pw3="reset-on-green-password-789"
  # shellcheck disable=SC2016 # $C is literal text in the guide command being rewritten for --stdin
  reset_cmd_ci="$(printf '%s' "$reset_cmd" | sed -e "s/label=com\.bossman\.install=boss-man/label=com.bossman.install=${P}/" -e 's#docker exec -it "\$C" node dist/reset-password\.js#docker exec -i "$C" node dist/reset-password.js --stdin#')"

  setup_rc="$(curl -sS -D "$T/reset-s1.hdr" -o "$T/reset-s1.body" -w '%{http_code}' -H 'content-type: application/json' -d "{\"username\":\"ci-owner\",\"password\":\"$reset_pw1\",\"setupCode\":\"$setup_code\"}" "$base_url/api/setup")"
  s1_tok="$(extract_cookie "$T/reset-s1.hdr")"
  [ "$setup_rc" = 201 ] && [ -n "$s1_tok" ] && ok "BOS-4985: created owner account with setup code" || { bad "BOS-4985: setup failed ($setup_rc): $(cat "$T/reset-s1.body")"; exit 1; }

  login2_rc="$(curl -sS -D "$T/reset-s2.hdr" -o "$T/reset-s2.body" -w '%{http_code}' -H 'content-type: application/json' -d "{\"username\":\"ci-owner\",\"password\":\"$reset_pw1\"}" "$base_url/api/login")"
  s2_tok="$(extract_cookie "$T/reset-s2.hdr")"
  [ "$login2_rc" = 200 ] && [ -n "$s2_tok" ] && ok "BOS-4985: opened second browser session before reset" || { bad "BOS-4985: second login failed ($login2_rc)"; exit 1; }

  co_rc="$(curl -sS -o "$T/reset-co.body" -w '%{http_code}' -H "cookie: bm_session=$s1_tok" -H 'content-type: application/json' -d '{"name":"Reset Keep Co","mission":"Keep work across password reset"}' "$base_url/api/companies")"
  co_id="$(jq -r '.company.id // ""' "$T/reset-co.body")"
  [ "$co_rc" = 201 ] && [ -n "$co_id" ] && ok "BOS-4985: created company before reset" || { bad "BOS-4985: create company failed ($co_rc): $(cat "$T/reset-co.body")"; exit 1; }

  proj_rc="$(curl -sS -o "$T/reset-proj.body" -w '%{http_code}' -H "cookie: bm_session=$s1_tok" -H 'content-type: application/json' -d '{"name":"Keep Repo"}' "$base_url/api/companies/$co_id/projects")"
  proj_id="$(jq -r '.id // ""' "$T/reset-proj.body")"
  [ "$proj_rc" = 201 ] && [ -n "$proj_id" ] && ok "BOS-4985: created project before reset" || { bad "BOS-4985: create project failed ($proj_rc): $(cat "$T/reset-proj.body")"; exit 1; }

  tkt_rc="$(curl -sS -o "$T/reset-tkt.body" -w '%{http_code}' -H "cookie: bm_session=$s1_tok" -H 'content-type: application/json' -d '{"title":"Keep Me","body":"Must stay intact after password reset."}' "$base_url/api/projects/$proj_id/tickets")"
  tkt_id="$(jq -r '.id // ""' "$T/reset-tkt.body")"
  [ "$tkt_rc" = 201 ] && [ -n "$tkt_id" ] && ok "BOS-4985: created ticket before reset" || { bad "BOS-4985: create ticket failed ($tkt_rc): $(cat "$T/reset-tkt.body")"; exit 1; }

  reset_blue_out="$(printf '%s\n' "$reset_pw2" | bash -c "$reset_cmd_ci" 2>&1)" && reset_blue_rc=0 || reset_blue_rc=$?
  echo "--- reset on blue output:"; echo "$reset_blue_out"
  if [ "$reset_blue_rc" = 0 ] && grep -qF 'Password updated for owner "ci-owner".' <<<"$reset_blue_out" && grep -qF 'Ended 2 existing sign-in sessions.' <<<"$reset_blue_out"; then
    ok "BOS-4985: guide reset command updated password on blue and ended both sessions"
  else
    bad "BOS-4985: guide reset command on blue failed (rc=$reset_blue_rc): $reset_blue_out"
  fi
  me1_rc="$(curl -sS -o /dev/null -w '%{http_code}' -H "cookie: bm_session=$s1_tok" "$base_url/api/me")"
  me2_rc="$(curl -sS -o /dev/null -w '%{http_code}' -H "cookie: bm_session=$s2_tok" "$base_url/api/me")"
  [ "$me1_rc" = 401 ] && [ "$me2_rc" = 401 ] \
    && ok "BOS-4985: both old sessions immediately return 401 after reset on blue" \
    || bad "BOS-4985: an old session stayed valid after reset on blue"
  old1_rc="$(curl -sS -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -d "{\"username\":\"ci-owner\",\"password\":\"$reset_pw1\"}" "$base_url/api/login")"
  [ "$old1_rc" = 401 ] \
    && ok "BOS-4985: old password refused (401) after reset on blue" \
    || bad "BOS-4985: old password still accepted after reset on blue"
  login3_rc="$(curl -sS -D "$T/reset-s3.hdr" -o "$T/reset-s3.body" -w '%{http_code}' -H 'content-type: application/json' -d "{\"username\":\"ci-owner\",\"password\":\"$reset_pw2\"}" "$base_url/api/login")"
  s3_tok="$(extract_cookie "$T/reset-s3.hdr")"
  [ "$login3_rc" = 200 ] && [ -n "$s3_tok" ] && ok "BOS-4985: new password signs in (200) after reset on blue" || bad "BOS-4985: new password login failed ($login3_rc)"
  if curl -fsS -H "cookie: bm_session=$s3_tok" "$base_url/api/companies" | jq -e --arg id "$co_id" 'any(.[]; .id == $id and .name == "Reset Keep Co")' >/dev/null \
    && curl -fsS -H "cookie: bm_session=$s3_tok" "$base_url/api/projects/$proj_id/board" | jq -e --arg tid "$tkt_id" '[.columns[].tickets[]] | any(.[]; .id == $tid and .title == "Keep Me")' >/dev/null; then
    ok "BOS-4985: company and ticket intact after reset on blue"
  else
    bad "BOS-4985: company or ticket missing after reset on blue"
  fi
  [ "$fails" = "$fails_before" ] && reset_blue_ok=1
  call DELETE /runners/reset-keep-co >"$T/reset-co-del.log" 2>&1 || true
fi

# BOS-4285 (BOS-1225 criterion 7, BOS-1226 criteria 15-17): real blue/green swap under a request loop, blue/green spec parity
# with compose, and real updater self-update against the local registry. Same opt-in rule as INSTALL_HELPER_MOVE above: on by
# default for a local registry (so GitHub's pre-review run exercises it on both amd64 and arm64), INSTALL_UPDATER_LIVE=0 opts out,
# INSTALL_UPDATER_LIVE=1 forces it for another pushable registry. Runs last before cleanup so guide_removal also proves clean removal
# after a swap and updater self-update.
case "${INSTALL_UPDATER_LIVE:-auto}:$reg_host" in
  0:*) run_updater_live=0 ;;
  auto:localhost:*|auto:127.0.0.1:*|auto:localhost/*|auto:127.0.0.1/*) run_updater_live=1 ;;
  auto:*) run_updater_live=0 ;;
  *) run_updater_live=1 ;;
esac
if [ "$run_updater_live" = 1 ]; then
  echo "--- updater live swap and self-update (BOS-4285: BOS-1225#7, BOS-1226#15-17)"
  scripts/updater-live.sh "$P" "$T/run.env" || bad "updater live swap and self-update"

  # BOS-4985 post-update check: green (standby) is now in charge and blue is stopped. Run the exact same guide command again.
  if [ "$run_reset_check" = 1 ]; then
    fails_before="$fails"
    echo "--- forgotten owner password reset after in-app update swap (BOS-4985, green in charge)"
    live_cid="$(docker ps -q --filter "label=com.bossman.install=$P" --filter label=com.bossman.colour | awk 'NR==1')"
    live_name=""
    if [ -n "$live_cid" ]; then
      live_name="$(docker inspect --format '{{.Name}}' "$live_cid" | sed 's#^/##')"
    fi
    [ "$live_name" = "${P}-server-green" ] \
      && ok "BOS-4985: label filter resolves to standby server ${P}-server-green after swap" \
      || bad "BOS-4985: expected ${P}-server-green after swap, got '${live_name:-none}'"
    reset_green_out="$(printf '%s\n' "$reset_pw3" | bash -c "$reset_cmd_ci" 2>&1)" && reset_green_rc=0 || reset_green_rc=$?
    echo "--- reset on green output:"; echo "$reset_green_out"
    if [ "$reset_green_rc" = 0 ] && grep -qF 'Password updated for owner "ci-owner".' <<<"$reset_green_out" && grep -qF 'Ended 1 existing sign-in session.' <<<"$reset_green_out"; then
      ok "BOS-4985: guide reset command updated password on green after swap and ended previous session"
    else
      bad "BOS-4985: guide reset command on green failed (rc=$reset_green_rc): $reset_green_out"
    fi
    me3_rc="$(curl -sS -o /dev/null -w '%{http_code}' -H "cookie: bm_session=$s3_tok" "$base_url/api/me")"
    [ "$me3_rc" = 401 ] \
      && ok "BOS-4985: previous session returns 401 after reset on green" \
      || bad "BOS-4985: previous session stayed valid after reset on green"
    old2_rc="$(curl -sS -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -d "{\"username\":\"ci-owner\",\"password\":\"$reset_pw2\"}" "$base_url/api/login")"
    [ "$old2_rc" = 401 ] \
      && ok "BOS-4985: previous password refused (401) after reset on green" \
      || bad "BOS-4985: previous password still accepted after reset on green"
    login4_rc="$(curl -sS -D "$T/reset-s4.hdr" -o "$T/reset-s4.body" -w '%{http_code}' -H 'content-type: application/json' -d "{\"username\":\"ci-owner\",\"password\":\"$reset_pw3\"}" "$base_url/api/login")"
    s4_tok="$(extract_cookie "$T/reset-s4.hdr")"
    [ "$login4_rc" = 200 ] && [ -n "$s4_tok" ] && ok "BOS-4985: new password signs in (200) after reset on green" || bad "BOS-4985: new password login failed on green ($login4_rc)"
    if curl -fsS -H "cookie: bm_session=$s4_tok" "$base_url/api/companies" | jq -e --arg id "$co_id" 'any(.[]; .id == $id and .name == "Reset Keep Co")' >/dev/null \
      && curl -fsS -H "cookie: bm_session=$s4_tok" "$base_url/api/projects/$proj_id/board" | jq -e --arg tid "$tkt_id" '[.columns[].tickets[]] | any(.[]; .id == $tid and .title == "Keep Me")' >/dev/null; then
      ok "BOS-4985: company and ticket intact after post-update reset on green"
    else
      bad "BOS-4985: company or ticket missing after post-update reset on green"
    fi
    [ "$fails" = "$fails_before" ] && reset_green_ok=1
  else
    echo "skip: BOS-4985 post-update password-reset check (release predates the reset tool or dist/reset-password.js missing)"
  fi
fi

# BOS-5047: annotations are readable on the run's public summary page; the raw job log needs a GitHub sign-in.
# Only a full pass, before and after the swap, is published.
if [ "$reset_blue_ok" = 1 ] && [ "$reset_green_ok" = 1 ]; then
  reset_note="blue: command exit $reset_blue_rc: $(reset_messages "$reset_blue_out")| old sessions $me1_rc and $me2_rc, old password $old1_rc, new password $login3_rc, company and ticket still there"
  reset_note="${reset_note}%0Agreen: command exit $reset_green_rc: $(reset_messages "$reset_green_out")| old session $me3_rc, old password $old2_rc, new password $login4_rc, company and ticket still there"
  reset_leak=0
  for secret in "$reset_pw1" "$reset_pw2" "$reset_pw3" "$s1_tok" "$s2_tok" "$s3_tok" "$s4_tok" "$setup_code"; do
    [ -n "$secret" ] && grep -qF -- "$secret" <<<"$reset_note" && reset_leak=1
  done
  if [ "$reset_leak" = 0 ]; then
    echo "::notice title=forgotten-password reset on $(uname -m) (BOS-4985)::${reset_note}"
  else
    bad "BOS-5047: the reset notice held a password, session or setup code, so it was not printed"
  fi
fi

exit "$fail"
