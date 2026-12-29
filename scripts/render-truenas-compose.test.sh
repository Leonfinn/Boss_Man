#!/usr/bin/env bash
# Tests scripts/render-truenas-compose.sh (BOS-4545): no network and no Docker daemon (compose `config` only reads files).
# ok/bad only print a line and set a flag, so A && ok || bad cannot run both.
# shellcheck disable=SC2015
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
S=scripts/render-truenas-compose.sh
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fail=1; }
dg() { printf "sha256:%064d" "$1"; }

if ! command -v docker > "$t/probe.out" 2>&1 || ! docker compose version >> "$t/probe.out" 2>&1; then
  echo "skip render-truenas-compose (no docker compose)"; exit 0
fi

mk() { # mk <file> <images...>
  local file="$1"; shift
  local imgs="" n
  for n in "$@"; do imgs="$imgs${imgs:+,}{\"name\":\"boss-man-$n\",\"digest\":\"$(dg ${#n})\",\"platforms\":{}}"; done
  echo "{\"schema\":1,\"version\":\"0.1.0-beta.9\",\"commit\":\"abc\",\"registries\":[\"docker.io/me\",\"ghcr.io/me\"],\"images\":[$imgs]}" > "$file"
}
mk "$t/all.json" server launcher netguard runner updater
mk "$t/norunner.json" server launcher netguard updater
export GITHUB_REPOSITORY=example/boss-man
dbd="$(dg 9)"
export BOSSMAN_DB_IMAGE="pgvector/pgvector:0.8.7-pg17-bookworm@$dbd"

if ! "$S" "$t/all.json" > "$t/app.yml" 2> "$t/err"; then bad "renders a full release: $(cat "$t/err")"; echo "check-all: render-truenas-compose failed"; exit 1; fi
ok "renders a full release"

# What TrueNAS does with the pasted file: docker compose config, no settings file, nothing in the environment.
mkdir "$t/empty"
(cd "$t/empty" && env -i PATH="$PATH" HOME="$t/empty" docker compose -f "$t/app.yml" config -q) 2> "$t/err" && ok "passes docker compose config with an empty environment" || bad "empty-environment config: $(cat "$t/err")"
grep -qP '(?<!\$)\$\{' "$t/app.yml" && bad "a \${...} is left in the file" || ok "no \${...} left to fill in"
head -n 1 "$t/app.yml" | grep '^# Boss Man 0.1.0-beta.9 for TrueNAS SCALE' >/dev/null && ok "starts with a comment naming the version" || bad "header comment"

cfg="$(docker compose -f "$t/app.yml" config --format json 2>&1)"
jq_ok() { echo "$cfg" | jq -e "$2" > "$t/jq.out" 2>&1 && ok "$1" || bad "$1: $(cat "$t/jq.out")"; }
jq_ok "project name is ix-boss-man (TrueNAS's name for an app called boss-man)" '.name == "ix-boss-man"'
jq_ok "the registry defaults to ghcr.io (listed second)" '.services.updater.image == "ghcr.io/me/boss-man-updater@'"$(dg 7)"'"'
jq_ok "the key step has no profile, so the app starts it" '.services.setup | has("profiles") | not'
jq_ok "the key step is the launcher image by digest" '.services.setup.image == "ghcr.io/me/boss-man-launcher@'"$(dg 8)"'"'
jq_ok "the key step is one-off (restart no)" '.services.setup.restart == "no"'
jq_ok "the database waits for the key step to finish" '.services.db.depends_on.setup.condition == "service_completed_successfully"'
jq_ok "the updater waits for the key step to finish and for the database" '.services.updater.depends_on.setup.condition == "service_completed_successfully" and .services.updater.depends_on.db.condition == "service_healthy"'
jq_ok "the page opens from another computer on port 3100" '.services.proxy.ports | map(select(.target == 3100 and .host_ip == "0.0.0.0" and .published == "3100")) | length == 1'
jq_ok "sign-in works on a page that is not HTTPS" '.services.updater.environment.UPDATER_SPEC_ENV | test("BOSSMAN_INSECURE_COOKIES=1")'
jq_ok "the updater names the signing repository" '.services.updater.environment.UPDATER_REPO == "example/boss-man"'
jq_ok "the updater finds its project by the ix- name" '.services.updater.environment.UPDATER_INSTALL_LABEL == "com.bossman.install=ix-boss-man" and .services.updater.container_name == "ix-boss-man-updater"'
# The updater's first-start digests: the same four images the release names.
for pair in "SERVER:6" "LAUNCHER:8" "RUNNER:6" "NETGUARD:8"; do
  IFS=: read -r k len <<<"$pair"
  jq_ok "first-start $k digest" ".services.updater.environment.UPDATER_FIRST_${k}_DIGEST == \"$(dg "$len")\""
done

# The base file is untouched: still no key step without the profile (a plain image install runs setup by hand, as the guide says).
scripts/render-image-env.sh "$t/all.json" > "$t/images.env"
docker compose --env-file "$t/images.env" -f docker-compose.images.yml config --format json 2> "$t/err" | jq -e '.services | has("setup")' > "$t/jq.out" 2>&1 \
  && bad "the base file starts the key step without its profile" || ok "the base file keeps the key step behind its profile"

# The release workflow gives the database image by digest too (BOSSMAN_DB_IMAGE), so every image in the file is by digest.
unpinned="$(echo "$cfg" | jq -r '.services | to_entries[] | select(.value.image | test("@sha256:[0-9a-f]{64}$") | not) | .key')"
[ -z "$unpinned" ] && ok "every image in the file is given by digest" || bad "not by digest: $unpinned"
for db in "" "pgvector/pgvector:0.8.7-pg17-bookworm" "pgvector/pgvector@sha256:abc"; do
  if BOSSMAN_DB_IMAGE="$db" "$S" "$t/all.json" > "$t/refuse.out" 2>&1; then bad "refused the database image '$db'"
  else grep -q 'by digest' "$t/refuse.out" && ok "refuses the database image '$db'" || bad "database image '$db': $(cat "$t/refuse.out")"; fi
done

# The file is published: a setting in the caller's environment that the compose files read must not end up in it.
if HEARTBEAT_URL=https://dummy.example.com/from-the-caller BOSSMAN_BIND=192.0.2.7 BOSSMAN_PORT=4999 "$S" "$t/all.json" > "$t/env.yml" 2> "$t/err"; then
  cmp -s "$t/env.yml" "$t/app.yml" && ok "nothing from the caller's environment reaches the file" || bad "the caller's environment changed the file: $(diff "$t/app.yml" "$t/env.yml" | awk 'NR<=6' | tr '\n' ' ')"
else bad "render with caller settings: $(cat "$t/err")"; fi

# Another listed registry is used for every image.
"$S" "$t/all.json" docker.io/me > "$t/hub.yml" 2> "$t/err" && grep -q 'image: docker.io/me/boss-man-updater@' "$t/hub.yml" && ok "a chosen registry is used" || bad "registry choice: $(cat "$t/err")"
if "$S" "$t/all.json" evil.io/x > "$t/refuse.out" 2>&1; then bad "refused an unlisted registry"; else ok "refuses an unlisted registry"; fi
if err="$("$S" "$t/norunner.json" 2>&1)"; then bad "refused a release with no runner image"; else grep -q 'boss-man-runner' <<<"$err" && ok "refuses a release with no runner image, by name" || bad "no-runner message: $err"; fi
if "$S" "$t/missing.json" > "$t/refuse.out" 2>&1; then bad "refused a missing file"; else ok "refuses a missing file"; fi
if env -u GITHUB_REPOSITORY "$S" "$t/all.json" > "$t/refuse.out" 2>&1; then bad "refused a run with no signing repository"; else ok "refuses a run with no signing repository"; fi

exit "$fail"
