#!/usr/bin/env bash
# The rules behind .github/workflows/publish.yml and release.yml (BOS-973, plan: BOS-935, DR-050). They live in
# one script so they can be tested without a registry (scripts/publish-images.test.sh) and so the two workflows agree.
#
#   publish-images.sh prefixes                 the registries and namespaces to publish under, one per line; the first is
#                                              pushed to, the others get a copy by digest. Fails loudly on a wrong setting.
#   publish-images.sh images                   the image names to publish, one per line
#   publish-images.sh dockerfile <name>        the Dockerfile of an image
#   publish-images.sh tag <commit>             the tag every merge gets: sha-<first 12 characters>
#   publish-images.sh copy <name> <tag> <digest>
#                                              copy the finished multi-arch image from the first prefix to the others
#                                              by digest, and fail if any copy has a different digest
#   publish-images.sh digest <reference>       the digest a reference points to, waiting about a minute for a new tag
#   publish-images.sh digest-if-any <reference>
#                                              the digest when the reference exists, nothing when the registry says it
#                                              does not; fails when the registry kept failing (an outage is not "none")
#   publish-images.sh verify <name> <digest>   in EVERY registry: the signature, the SBOM and the provenance exist
#   publish-images.sh release-json <version> <commit> <tag>
#                                              print release.json: each image's digest, and its digest per architecture
#   publish-images.sh resolve-commit <input> <default>
#                                              the commit to release: <default> when <input> is empty, else <input> if it is
#                                              a full 40-hex sha reachable from origin/main; otherwise fails
#   publish-images.sh version-commit <version>
#                                              the commit whose images already carry <version> (their revision label), or
#                                              nothing when no image has it; fails when the images disagree
#   publish-images.sh workflows-match <commit> fails when the commit's .github/workflows differ from origin/main's
#                                              (GitHub refuses a release there with the Actions token)
#
# Settings come from the environment (GitHub: repository variables and secrets), never from this file:
#   IMAGE_PREFIXES      space or comma separated <registry>/<namespace> list, e.g. "ghcr.io/me docker.io/me".
#                       Empty: ghcr.io/<GITHUB_REPOSITORY_OWNER>.
#   PUBLISH_IMAGES      image names, default boss-man-server boss-man-launcher boss-man-netguard. The runner image
#                       (boss-man-runner) is added only once it holds no Anthropic code (BOS-972); publish.yml runs
#                       `scripts/image-tests.sh no-anthropic` on it first, with the expected-fail marker off.
#   DOCKERHUB_PUBLISH   "true" turns Docker Hub on. Then a docker.io prefix must be listed and DOCKERHUB_USERNAME and
#                       DOCKERHUB_TOKEN (secrets of the 'publish' environment) must be set, or this fails. Off: docker.io entries are skipped.
#   COSIGN_IDENTITY_REGEXP  who may have signed (verify). Default: this repository's publish and release workflows.
#
# Every registry and Sigstore call goes through retry-external.sh beside this script (BOS-4141): a 429, 5xx, timeout or
# dropped connection is retried, a refusal (denied, not found, no signature) fails at once.
set -euo pipefail

RETRY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/retry-external.sh"

die() { echo "publish-images: $*" >&2; exit 1; }
# BOS-4448: exit 75 when retries run out on an outside outage, so a caller (release-pick.sh) can tell "unknown because the
# service kept failing" from a refusal such as "not signed" or "not found".
outage() { echo "publish-images: $*" >&2; exit 75; }

# Registries this repo knows how to log in to (the workflows have a login step for each).
host_of() { echo "${1%%/*}"; }
is_hub() { case "$(host_of "$1")" in docker.io | index.docker.io | registry-1.docker.io) return 0 ;; *) return 1 ;; esac; }

cmd_prefixes() {
  local raw="${IMAGE_PREFIXES:-}" p out=() hub_listed=0 hub_on=0
  [ -n "${raw//[[:space:],]/}" ] || raw="ghcr.io/${GITHUB_REPOSITORY_OWNER:-}"
  [ "${DOCKERHUB_PUBLISH:-}" = true ] && hub_on=1
  for p in ${raw//,/ }; do
    p="${p,,}"; p="${p%/}"
    case "$p" in */?*) ;; *) die "'$p' is not <registry>/<namespace> (for example ghcr.io/me). Set the IMAGE_PREFIXES variable." ;; esac
    case "$(host_of "$p")" in *.* | *:*) ;; *) die "'$p' names no registry. Write the registry first, e.g. docker.io/$p." ;; esac
    if is_hub "$p"; then
      hub_listed=1
      [ "$hub_on" = 1 ] || { echo "publish-images: Docker Hub is off (DOCKERHUB_PUBLISH is not true), skipping $p" >&2; continue; }
      p="docker.io/${p#*/}"
    else
      [ "$(host_of "$p")" = ghcr.io ] || die "'$p': only ghcr.io and docker.io have a login step in publish.yml. Add one before listing another registry."
    fi
    out+=("$p")
  done
  if [ "$hub_on" = 1 ]; then
    [ "$hub_listed" = 1 ] || die "DOCKERHUB_PUBLISH is true but IMAGE_PREFIXES lists no docker.io/<namespace>."
    [ -n "${DOCKERHUB_USERNAME:-}" ] || die "Docker Hub publishing is on but the DOCKERHUB_USERNAME secret is missing or empty. Add it as a secret of the 'publish' environment (Settings > Environments > publish), not under Secrets and variables > Actions, or set DOCKERHUB_PUBLISH to false."
    [ -n "${DOCKERHUB_TOKEN:-}" ] || die "Docker Hub publishing is on but the DOCKERHUB_TOKEN secret is missing or empty. Add it as a secret of the 'publish' environment (Settings > Environments > publish), not under Secrets and variables > Actions, or set DOCKERHUB_PUBLISH to false."
  fi
  [ "${#out[@]}" -gt 0 ] || die "no registry left to publish to."
  printf '%s\n' "${out[@]}"
}

cmd_images() {
  local n
  for n in ${PUBLISH_IMAGES:-boss-man-server boss-man-launcher boss-man-netguard}; do
    case "$n" in boss-man-server | boss-man-launcher | boss-man-netguard | boss-man-runner | boss-man-updater) echo "$n" ;; *) die "unknown image '$n'" ;; esac
  done
}

# BOS-2935: the runner image with the browser add-ons built in. It is never in PUBLISH_IMAGES (so a merge never builds it): the
# Release workflow builds it for the commit being released, and a release lists it only if that build succeeded.
ADDONS_IMAGE=boss-man-runner-addons

cmd_dockerfile() {
  case "${1:-}" in
    boss-man-server | boss-man-launcher | boss-man-netguard | boss-man-runner | boss-man-updater) echo "apps/${1#boss-man-}/Dockerfile" ;;
    "$ADDONS_IMAGE") echo "apps/runner/Dockerfile" ;;
    *) die "unknown image '${1:-}'" ;;
  esac
}

# <tag>: the images a release holds: every PUBLISH_IMAGES one, plus the add-ons image when RELEASE_ADDONS=1 (the Release workflow
# sets it only when the add-ons build and its checks all passed) and it exists for the tag in the first registry. A half-built one
# (tagged, then a signature check failed) is therefore never put in a release.
cmd_release_images() {
  local tag="${1:?tag}" first
  cmd_images
  [ "${RELEASE_ADDONS:-}" = 1 ] || return 0
  load_prefixes
  first="${prefixes[0]}"
  local rc=0
  "$RETRY" --label "read $first/$ADDONS_IMAGE:$tag" -- docker buildx imagetools inspect "$first/$ADDONS_IMAGE:$tag" --format '{{json .Manifest}}' >/dev/null 2>&1 || rc=$?
  # The registry kept failing: say so, never quietly leave a good add-ons image out of the release.
  [ "$rc" != 75 ] || die "$first/$ADDONS_IMAGE:$tag could not be read: the registry kept failing, so whether the add-ons image exists is unknown"
  if [ "$rc" = 0 ]; then echo "$ADDONS_IMAGE"; fi
}

cmd_tag() {
  [[ "${1:-}" =~ ^[0-9a-f]{12,40}$ ]] || die "tag needs a commit id"
  echo "sha-${1:0:12}"
}

# Read into arrays through a plain assignment, so a failing check stops the script (it would not inside < <(...)).
load_prefixes() { local out; out="$(cmd_prefixes)"; mapfile -t prefixes <<<"$out"; }
load_images() { local out; out="$(cmd_images)"; mapfile -t names <<<"$out"; }

# The digest a reference points to (the manifest list for a multi-arch image). A tag written a moment ago can read
# as "not found" for a few seconds (BOS-2768: ghcr.io, right after `imagetools create`; the same commit's next run
# passed), so a failed read is tried again, PUBLISH_READ_TRIES times PUBLISH_READ_STEP seconds apart (about a
# minute). A reference that never appears still fails, naming it.
#
# inspect_retry <reference> <format>: the same read for any `imagetools inspect --format`. The SBOM and provenance
# formats download attestation blobs from ghcr.io's blob host, which can fail on one request ("failed to copy:
# httpReadSeeker: failed open", BOS-3988: the Publish images run for e72e16aa, the same code passing the run before).
# BOS-4141: only a transient fault (retry-external.sh's list) is tried again, and "not found" only for a tag (a
# reference by digest that is not there will not appear); a refusal such as "denied" fails at once, naming it.
inspect_retry() {
  local out try=1 tries="${PUBLISH_READ_TRIES:-12}" step="${PUBLISH_READ_STEP:-5}" nf=() err
  case "$1" in *@*) ;; *) nf=(--allow-not-found) ;; esac
  err="$(mktemp)"
  until out="$(docker buildx imagetools inspect "$1" --format "$2" 2>"$err")"; do # retry-checked: each failure is classified below
    cat "$err" >&2
    if ! "$RETRY" --is-transient "${nf[@]}" "$err"; then
      rm -f "$err"
      die "$1 cannot be read, and not on a transient fault (HTTP 429/5xx, a timeout, a dropped connection); not retrying"
    fi
    [ "$try" -lt "$tries" ] || { rm -f "$err"; outage "$1 still cannot be read after $tries tries"; }
    echo "publish-images: $1 cannot be read yet (try $try of $tries), trying again in ${step}s" >&2
    sleep "$step"
    try=$((try + 1))
  done
  rm -f "$err"
  printf '%s\n' "$out"
}

digest_of() { inspect_retry "$1" '{{json .Manifest}}' | jq -r .digest; }

cmd_digest() { digest_of "${1:?image reference}"; }

# <reference>: its digest, or nothing when the registry answers that it is not there (or will not show it). A registry
# that kept failing on a transient fault is an error: release.yml must never take an outage for "no image" or "new version".
cmd_digest_if_any() {
  local ref="${1:?image reference}" out rc=0 err
  err="$(mktemp)"
  out="$("$RETRY" --label "read $ref" -- docker buildx imagetools inspect "$ref" --format '{{json .Manifest}}' 2>"$err")" || rc=$?
  if [ "$rc" = 75 ]; then
    cat "$err" >&2; rm -f "$err"
    die "$ref could not be read: the registry kept failing, so whether it exists is unknown"
  fi
  rm -f "$err"
  [ "$rc" = 0 ] || return 0
  echo "$out" | jq -r .digest
}

cmd_copy() {
  local name="${1:?image name}" tag="${2:?tag}" digest="${3:?digest}" first p got
  load_prefixes
  first="${prefixes[0]}"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "'$digest' is not a sha256 digest"
  got="$(digest_of "$first/$name:$tag")"
  [ "$got" = "$digest" ] || die "$first/$name:$tag is $got, expected $digest"
  for p in "${prefixes[@]:1}"; do
    "$RETRY" --label "copy to $p/$name:$tag" -- docker buildx imagetools create -t "$p/$name:$tag" "$first/$name@$digest"
    got="$(digest_of "$p/$name:$tag")"
    [ "$got" = "$digest" ] || die "$p/$name:$tag has digest $got but $first has $digest. One signed release.json can only cover identical images."
    echo "publish-images: $p/$name:$tag = $digest"
  done
}

cmd_verify() {
  local name="${1:?image name}" digest="${2:?digest}" p re arch what out rc
  re="${COSIGN_IDENTITY_REGEXP:-^https://github.com/${GITHUB_REPOSITORY:?GITHUB_REPOSITORY or COSIGN_IDENTITY_REGEXP}/\.github/workflows/(publish|release)\.yml@refs/heads/main\$}"
  load_prefixes
  for p in "${prefixes[@]}"; do
    [ "$(digest_of "$p/$name@$digest")" = "$digest" ] || die "$p/$name does not hold $digest"
    rc=0
    "$RETRY" --label "cosign verify $p/$name" -- cosign verify --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-identity-regexp "$re" "$p/$name@$digest" >/dev/null || rc=$?
    # BOS-4448: an exhausted Sigstore outage is exit 75 (unknown), not a missing signature.
    [ "$rc" != 75 ] || outage "$p/$name@$digest: Sigstore kept failing, so whether the signature is valid is unknown"
    [ "$rc" = 0 ] || die "$p/$name@$digest: the signature is missing or not from this repository's workflow"
    for what in SBOM Provenance; do
      out="$(inspect_retry "$p/$name@$digest" "{{json .$what}}")"
      for arch in linux/amd64 linux/arm64; do
        echo "$out" | jq -e --arg a "$arch" 'type == "object" and has($a) and (.[$a] != null)' >/dev/null \
          || die "$p/$name@$digest: no $what for $arch in this registry"
      done
    done
    echo "publish-images: $p/$name@$digest has a signature, SBOM and provenance for both architectures"
  done
}

cmd_resolve_commit() {
  # <input> <default>: the commit a release is for. Empty input = the default (main's head, $GITHUB_SHA). A typed commit
  # must be 40 hex and reachable from origin/main: the updater trusts release.json signed by release.yml on main, so a
  # commit that never merged must never be released. Needs a full-history checkout with origin/main.
  local input="${1:-}" default="${2:?default commit}" full
  if [ -z "$input" ]; then echo "$default"; return; fi
  [[ "$input" =~ ^[0-9a-f]{40}$ ]] || die "commit '$input' is not a full 40-character lower-case sha. Leave it blank for main's newest commit."
  git cat-file -e "$input^{commit}" 2>/dev/null || die "commit $input is not in this repository."
  full="$(git rev-parse "$input^{commit}")"
  git rev-parse --verify -q origin/main >/dev/null || die "origin/main is not available to check commit $input against."
  git merge-base --is-ancestor "$full" origin/main || die "commit $input is not on main. Only a commit that has merged to main can be released."
  echo "$full"
}

cmd_workflows_match() {
  # <commit>: fails, naming the files, when the commit's .github/workflows/ differ from origin/main's. GitHub's "Create a
  # release" refuses such a target with the Actions token (HTTP 403 "Resource not accessible by integration", REST docs:
  # the token must be allowed to modify workflows, and GITHUB_TOKEN never is). BOS-2602: runs #3/#4 tagged c94ebeb3's
  # images, then step 13 hit exactly that 403, leaving a version half-made. Checked before anything is tagged.
  local commit="${1:?commit}" files
  git rev-parse --verify -q origin/main >/dev/null || die "origin/main is not available to compare commit $commit's workflow files with."
  files="$(git diff --name-only "$commit" origin/main -- .github/workflows/)"
  [ -z "$files" ] || die "commit $commit has different workflow files from main ($(echo "$files" | tr '\n' ' ')). GitHub will not let this workflow create a release there (HTTP 403). Leave the commit box blank, or type a newer main commit whose workflow files match main's; if this version is already on that commit's images, pick a new version."
}

cmd_version_commit() {
  # <version>: the commit whose images already carry the version tag in the first registry, read from the
  # org.opencontainers.image.revision label publish.yml puts on every image. Prints nothing when no image has the tag
  # (a new version). Fails when the images name more than one commit, or one has the tag but no label. BOS-2602: a
  # Release that tagged the images and then failed before the GitHub release is resumed on that commit, not on main's
  # newest one (which would never match the tag, so the re-press was refused with nothing readable to say why).
  local version="${1:?version}" first name cfg revs found="" rc
  load_prefixes
  first="${prefixes[0]}"
  load_images
  for name in "${names[@]}"; do
    rc=0
    cfg="$("$RETRY" --label "read $first/$name:$version" -- docker buildx imagetools inspect "$first/$name:$version" --format '{{json .Image}}' 2>/dev/null)" || rc=$?
    # BOS-4141: a registry that kept failing is not "no image has this version" (that would start the version afresh).
    [ "$rc" != 75 ] || die "$first/$name:$version could not be read: the registry kept failing, so whether $version is already on an image is unknown. Run Release again in a few minutes."
    [ "$rc" = 0 ] || continue
    [ -n "$cfg" ] || continue
    # One platform: the config itself; several: a map of platform to config. Collect every revision label in either.
    revs="$(echo "$cfg" | jq -r '[.. | objects | .Labels? // empty | objects | .["org.opencontainers.image.revision"] // empty] | unique | .[]')"
    [ -n "$revs" ] || die "$first/$name:$version has no org.opencontainers.image.revision label, so its commit is unknown. Type the commit in the commit box, or pick a new version."
    [ "$(echo "$revs" | wc -l)" = 1 ] || die "$first/$name:$version names more than one commit ($(echo "$revs" | tr '\n' ' ')). Pick a new version."
    [ -z "$found" ] || [ "$found" = "$revs" ] || die "the $version images name different commits ($found and $revs on $name). Pick a new version."
    found="$revs"
  done
  [ -z "$found" ] || echo "$found"
}

# The Claude pack folder name for a commit: the first 24 hex characters of the sha256 of apps/runner/claude-pack/package-lock.json
# at that commit, the same rule as lockHash() in apps/runner/src/claude-pack.ts. The updater (BOS-941a) compares the folder its pack
# installer made with this signed value. Read from git at the released commit (main may have moved on since).
pack_hash() {
  local h
  h="$(git show "$1:apps/runner/claude-pack/package-lock.json" 2>/dev/null | sha256sum | cut -c1-24)" || true
  git cat-file -e "$1:apps/runner/claude-pack/package-lock.json" 2>/dev/null || die "commit $1 has no apps/runner/claude-pack/package-lock.json, so release.json cannot name the Claude pack hash"
  [[ "$h" =~ ^[0-9a-f]{24}$ ]] || die "could not hash the Claude pack lockfile at $1"
  echo "$h"
}

# The number of the colour-spec layout the updater's swap builds (941b). Bump it with a change to that layout or when older
# updaters must self-update before swapping (layout 2, BOS-4814). Keep aligned with apps/updater/src/spec.ts and config.ts.
INSTALL_LAYOUT=2

cmd_release_json() {
  local version="${1:?version}" commit="${2:?commit}" tag="${3:?tag}" first p name d got images=() prefixes_json packhash
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || die "version '$version' is not like 0.1.0 or 0.1.0-beta.1"
  packhash="$(pack_hash "$commit")"
  load_prefixes
  first="${prefixes[0]}"
  local out
  out="$(cmd_release_images "$tag")"
  mapfile -t names <<<"$out"
  for name in "${names[@]}"; do
    d="$(digest_of "$first/$name:$tag")"
    for p in "${prefixes[@]:1}"; do
      got="$(digest_of "$p/$name:$tag")"
      [ "$got" = "$d" ] || die "$name: $p has $got but $first has $d"
    done
    images+=("$("$RETRY" --label "read $first/$name@$d" -- docker buildx imagetools inspect "$first/$name@$d" --raw \
      | jq -c --arg n "$name" --arg d "$d" '{name: $n, digest: $d, platforms: ([.manifests[] | select(.platform.os == "linux" and .platform.architecture != "unknown") | {key: (.platform.os + "/" + .platform.architecture), value: .digest}] | from_entries)}')")
  done
  prefixes_json="$(printf '%s\n' "${prefixes[@]}" | jq -R . | jq -sc .)"
  # packHash and installLayout are additive: an updater reading an older release.json simply finds them absent.
  # The add-ons image goes in its own field "addonsImage", never in images[]: an updater from before it refuses an images[] name it
  # does not know, and would fail every update (BOS-2935 infra review). Old updaters ignore the field.
  printf '%s\n' "${images[@]}" | jq -s --arg v "$version" --arg c "$commit" --argjson p "$prefixes_json" --arg h "$packhash" --argjson l "$INSTALL_LAYOUT" --arg a "$ADDONS_IMAGE" \
    '{schema: 1, version: $v, commit: $c, registries: $p, images: [.[] | select(.name != $a)], packHash: $h, installLayout: $l} + ((map(select(.name == $a)) | first) as $x | if $x then {addonsImage: $x} else {} end)'
}

case "${1:-}" in
  prefixes) shift; cmd_prefixes "$@" ;;
  images) shift; cmd_images "$@" ;;
  release-images) shift; cmd_release_images "$@" ;;
  dockerfile) shift; cmd_dockerfile "$@" ;;
  tag) shift; cmd_tag "$@" ;;
  copy) shift; cmd_copy "$@" ;;
  digest) shift; cmd_digest "$@" ;;
  digest-if-any) shift; cmd_digest_if_any "$@" ;;
  verify) shift; cmd_verify "$@" ;;
  release-json) shift; cmd_release_json "$@" ;;
  resolve-commit) shift; cmd_resolve_commit "$@" ;;
  version-commit) shift; cmd_version_commit "$@" ;;
  workflows-match) shift; cmd_workflows_match "$@" ;;
  *) sed -n '2,35p' "$0" >&2; exit 2 ;;
esac
