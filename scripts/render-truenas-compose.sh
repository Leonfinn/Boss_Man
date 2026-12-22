#!/usr/bin/env bash
# Makes docker-compose.truenas.yml (BOS-4545): the image install as ONE file that TrueNAS SCALE's Apps screen (Install via YAML)
# accepts as pasted, with no shell step before it. TrueNAS runs `docker compose config` on what you paste, with no settings file, so
# every ${...} of docker-compose.images.yml must already be filled in. This does that, from a release's release.json:
#   scripts/render-truenas-compose.sh <release.json> [registry]    prints the file
# What it fills in: the registry and every image digest (scripts/render-image-env.sh), the project name ix-boss-man (TrueNAS names an
# app's Compose project "ix-<app name>", and every volume, network and container name of Boss Man comes from it, so the app must be
# called boss-man), BOSSMAN_BIND=0.0.0.0 (the page opens from another computer) and BOSSMAN_INSECURE_COOKIES=1 (sign-in works on a
# page that is not HTTPS; the guide says to remove it once HTTPS is set up). deploy/truenas-apps.yml adds the one-off key step.
# Needs jq and the Docker CLI with the Compose plugin (a daemon is not needed: `config` only reads). Run from anywhere.
# GITHUB_REPOSITORY (the repository whose workflow signed the release) must be set, as for render-image-env.sh, and
# BOSSMAN_DB_IMAGE (name:tag@sha256:...). No other setting of the caller's reaches the file: it is published.
# Exit 0 = printed; 1 = the release is not usable, or the file it made would not pass TrueNAS's own check.
set -euo pipefail

die() { echo "render-truenas-compose: $*" >&2; exit 1; }
cd "$(dirname "${BASH_SOURCE[0]}")/.."
rel="${1:-}" want="${2:-}"
if [ -z "$rel" ] || [ ! -f "$rel" ]; then die "usage: render-truenas-compose.sh <release.json> [registry]"; fi
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then die "the Docker CLI with the Compose plugin is not installed"; fi
[ -n "${GITHUB_REPOSITORY:-}" ] || die "GITHUB_REPOSITORY is not set: the updater needs the repository that signed the release"
db="${BOSSMAN_DB_IMAGE:-}"
[[ "$db" =~ ^[a-z0-9./:_-]+@sha256:[0-9a-f]{64}$ ]] || die "BOSSMAN_DB_IMAGE must name the database image by digest (name:tag@sha256:...)"

t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
scripts/render-image-env.sh "$rel" ${want:+"$want"} > "$t/images.env" || exit 1
printf 'COMPOSE_PROJECT_NAME=ix-boss-man\nBOSSMAN_BIND=0.0.0.0\nBOSSMAN_INSECURE_COOKIES=1\nBOSSMAN_DB_IMAGE=%s\n' "$db" >> "$t/images.env"

# Compose prefers the environment to the settings file, so an empty one: nothing but images.env fills the file in.
env -i PATH="$PATH" HOME="$HOME" ${DOCKER_CONFIG:+DOCKER_CONFIG="$DOCKER_CONFIG"} \
  docker compose --env-file "$t/images.env" -f docker-compose.images.yml -f deploy/truenas-apps.yml config > "$t/app.yml" 2> "$t/err" \
  || die "compose refused the files: $(tr '\n' ' ' < "$t/err")"

# The two checks TrueNAS makes itself, made here first. 1: nothing left to fill in (a single $ before a brace; $$ is a literal $ that
# compose prints doubled). 2: `docker compose config` accepts the file with an empty environment and no settings file next to it.
if grep -qP '(?<!\$)\$\{' "$t/app.yml"; then die "a \${...} setting is left in the file: $(grep -nP '(?<!\$)\$\{' "$t/app.yml" | head -n 3 | tr '\n' ' ')"; fi
mkdir "$t/empty"
(cd "$t/empty" && env -i PATH="$PATH" HOME="$t/empty" docker compose -f "$t/app.yml" config -q) 2> "$t/err2" \
  || die "the file does not pass docker compose config on its own: $(tr '\n' ' ' < "$t/err2")"
# 3: what the owner relies on is in it: the app's project name, the key step with no profile, and the database and updater waiting for it.
if ! docker compose -f "$t/app.yml" config --format json 2>/dev/null | jq -e '
    .name == "ix-boss-man"
    and (.services.setup | has("profiles") | not)
    and .services.setup.restart == "no"
    and .services.db.depends_on.setup.condition == "service_completed_successfully"
    and .services.updater.depends_on.setup.condition == "service_completed_successfully"' > /dev/null; then
  die "the file lacks the project name ix-boss-man or the key step that runs first"
fi
echo "# Boss Man $(jq -r '.version' "$rel") for TrueNAS SCALE: paste all of this into the Apps screen's Install via YAML, with the app name boss-man."
echo "# Made by the release from its signed release.json (scripts/render-truenas-compose.sh). Do not edit the image digests: they are what was signed."
echo "# Every start first runs the one-off 'setup' container, which makes the two keys once and never replaces a key that exists; it then shows as exited (0)."
cat "$t/app.yml"
