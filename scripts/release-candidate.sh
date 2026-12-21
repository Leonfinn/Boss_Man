#!/usr/bin/env bash
# The commit a Release can use now (BOS-4158, from RCA-013 class B): one command that says, for each of main's newest
# commits, whether Release could take it, and which of the three things it fails. It is what the "Docs checked up to"
# line may name: a line that names a commit which fails any of the three is refused before it can merge, and the weekly
# pick and the pressed Release both use it to decide the same way.
#
# The three rules, read with plain git plus reads of GitHub and the registry (no Docker, no cosign, no gh: curl with the
# token Boss Man already has, or gh when it is installed, so a private repository works too):
#   1. a green push CI run for the commit (the repository's CI workflow, ci.yml by default);
#   2. every published image for linux/amd64 AND linux/arm64 (PUBLISH_IMAGES, the same list publish.yml builds);
#   3. the commit's .github/workflows/ files equal main's (GitHub refuses a Release from a commit whose workflow files
#      differ, HTTP 403).
#
#   release-candidate.sh newest [n]            the newest commit on main that passes all three, or nothing and why.
#                                              n (default 30) is how many of main's first-parent commits to look at.
#   release-candidate.sh explain <sha> [...]   one line per commit, oldest first: "sha-12: ok" or "sha-12: <what it
#                                              fails>", so the run that refuses says the real reason for each candidate.
#   release-candidate.sh docs-record <sha>     may the "Docs checked up to" line name that commit? Exit 0 with one line
#                                              when it passes all three; exit 1 with the plain reason when it fails any. This
#                                              is what the docs-record gate (scripts/docs-record-gate.sh) runs on a branch.
#
# Settings are read from the environment, never a repo file (so it works for any repo and any host):
#   GITHUB_REPOSITORY       owner/repo (also what GitHub's own context gives)
#   RELEASE_REF             what "main" means here: default origin/main, else main (a local copy with no origin)
#   RELEASE_IMAGES_PREFIX   where the images are published: default ghcr.io/<owner>. Override for another registry.
#   PUBLISH_IMAGES          the image names Release ships, default the same three as publish-images.sh
#   RELEASE_CI_WORKFLOW     the CI workflow's file, default ci.yml
#   GITHUB_API_URL          the API base, default https://api.github.com; a GitHub Enterprise host sets its own
#   GH_TOKEN / GITHUB_TOKEN a token to read a private repo (falls back to a logged-in `gh` when there is one)
#
# A check that can't be read (no token, a network drop, a rate limit) is said so, never guessed green: a commit whose CI
# or images can't be read fails the rule with "could not read ..." rather than being offered as ready.
set -euo pipefail

# shellcheck disable=SC2034 # HERE documents where the sibling scripts live; kept for a reader closing the file.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die() { echo "release-candidate: $*" >&2; exit 2; }

repo() {
  [ -n "${GITHUB_REPOSITORY:-}" ] || die "GITHUB_REPOSITORY is not set (owner/repo)"
  printf '%s' "$GITHUB_REPOSITORY"
}

ref() {
  if [ -n "${RELEASE_REF:-}" ]; then printf '%s' "$RELEASE_REF"
  elif git rev-parse --verify -q 'origin/main^{commit}' >/dev/null; then printf 'origin/main'
  else printf 'main'; fi
}

prefix() { printf '%s' "${RELEASE_IMAGES_PREFIX:-ghcr.io/${GITHUB_REPOSITORY_OWNER:-${GITHUB_REPOSITORY%%/*}}}"; }

images() {
  # shellcheck disable=SC2086 # one image name per word; the names have no spaces in them
  printf '%s\n' ${PUBLISH_IMAGES:-boss-man-server boss-man-launcher boss-man-netguard}
}

# One GET to the GitHub API, printing the body; fails with a short reason on stderr when it can't be read. curl with the
# token is used so no `gh` is needed; `gh` is the fallback only for a local copy with no token at all (so a developer with
# a logged-in gh is not blocked). The token never goes on a command line: it is passed to curl through a config on stdin.
api() {
  local path="$1" url base token body
  base="${GITHUB_API_URL:-https://api.github.com}"
  url="$base/repos/$(repo)$path"
  token="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
  if [ -n "$token" ]; then
    if ! body="$(printf 'header = "Authorization: Bearer %s"\nheader = "Accept: application/vnd.github+json"\n' "$token" | curl -fsS --retry 3 --retry-delay 2 --retry-connrefused --max-time 30 -K - "$url" 2>&1)"; then
      echo "could not read $path from GitHub (${body##*: })" >&2
      return 1
    fi
  elif command -v gh >/dev/null 2>&1; then
    if ! body="$(GH_REPO="$(repo)" gh api "${path#/}" 2>&1)"; then
      echo "could not read $path from GitHub (${body##*: })" >&2
      return 1
    fi
  else
    echo "could not read $path from GitHub (no GH_TOKEN or GITHUB_TOKEN is set, and gh is not installed)" >&2
    return 1
  fi
  # A token pasted with trailing whitespace is a common mistake; never let it reach the log either.
  printf '%s' "$(printf '%s' "$body" | jq -c . 2>/dev/null || printf '%s' "$body")"
}

# Rule 1: a green push CI run for the commit. Prints nothing when it passes, the reason when it fails.
ci_reason() {
  local sha="$1" wf="${RELEASE_CI_WORKFLOW:-ci.yml}" n body
  if ! body="$(api "/actions/workflows/$wf/runs?head_sha=$sha&event=push&per_page=50")"; then
    echo "could not read the CI runs"
    return 1
  fi
  # An error body ({"message":"Not Found"} for a repository the token cannot see, a rate-limit note) has no workflow_runs
  # list: that is "could not read", never a guess of "no green run" (a wrong, plausible reason; BOS-4158).
  if ! n="$(printf '%s' "$body" | jq -er 'if type == "object" and (has("workflow_runs")) then [.workflow_runs[]? | select(.conclusion == "success")] | length else error("no workflow_runs") end' 2>/dev/null)"; then
    echo "could not read the CI runs"
    return 1
  fi
  if [ "${n:-0}" -gt 0 ]; then return 0; fi
  echo "no green CI run that ended in success"
}

# Rule 2: every image there for both architectures, as a digest per image. Prints nothing when it passes.
images_reason() {
  local sha="$1" tag first name arch fails=() unread=()
  tag="sha-$(printf '%s' "$sha" | cut -c1-12)"
  first="$(prefix)"
  for name in $(images); do
    # image_arches exits 0 with the platforms, 3 when the image really is not there (HTTP 404/401: not found, or a package
    # this token may not see), 4 when it could not be read at all (a network drop, a rate limit, no anonymous token). A
    # "could not read" is never reported as "images missing": the gate only skips on "could not read", and a false "missing"
    # would refuse a branch on a host that cannot reach the registry (BOS-4158).
    arch="$(image_arches "$first/$name:$tag")"; local rc=$?
    if [ "$rc" = 4 ]; then
      unread+=("$name")
      continue
    fi
    if [ "$rc" != 0 ]; then
      fails+=("no $name image")
      continue
    fi
    if ! printf '%s\n' "$arch" | grep -qx 'linux/amd64' || ! printf '%s\n' "$arch" | grep -qx 'linux/arm64'; then
      fails+=("$name lacks amd64 or arm64")
    fi
  done
  if [ "${#unread[@]}" -gt 0 ]; then
    local joined="" f
    for f in "${unread[@]}"; do joined="${joined:+$joined, }$f"; done
    echo "could not read the images ($joined)"
    return 1
  fi
  if [ "${#fails[@]}" -gt 0 ]; then
    local joined="" f
    for f in "${fails[@]}"; do joined="${joined:+$joined, }$f"; done
    echo "images missing ($joined)"
    return 1
  fi
}

# The platforms of a multi-arch image in a registry, one "os/arch" per line, read with curl and jq (no Docker). Accepts the
# registry's anonymous pull token for ghcr.io/docker.io; other registries are assumed to be pullable with no token.
# Exit 0 with the platforms; 3 when the image is not there (HTTP 404, or 401 for a package this credential may not see);
# 4 when it could not be read at all (a network drop, a rate limit, a timeout, no anonymous token). The caller must never
# report 4 as "the image is missing" (BOS-4158: the gate skips on "could not read", never on "missing").
image_arches() {
  local ref="$1" host path token apiurl accept tag
  # Split "<registry>/<namespace>/<name>:<tag>" into the registry host, the repository path and the tag.
  case "$ref" in
    *.*/* | *:*/*) host="${ref%%/*}"; path="${ref#*/}" ;;
    *) host=docker.io; path="$ref"; [ "${path%%/*}" = library ] || path="library/$path" ;;
  esac
  tag="${path##*:}"; path="${path%:*}"
  apiurl="https://$host/v2/"
  accept='Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'
  if [ "$host" = ghcr.io ] || [ "$host" = docker.io ] || [ "$host" = index.docker.io ]; then
    token="$(curl -fsS --max-time 20 "https://${host}/token?scope=repository:${path}:pull&service=${host}" 2>/dev/null | jq -r '.token // empty' 2>/dev/null)" || token=""
  fi
  # One HEAD request: -D writes the headers to a temp file, -w appends the status code, and a transport failure (no
  # connection, a timeout, a rate limit) exits 4 with no status to read.
  local hdr code digest ok=0
  hdr="$(mktemp "${TMPDIR:-/tmp}/rc-hdr.XXXXXX")" || return 4
  if [ -n "${token:-}" ]; then
    code="$(curl -sS -I --max-time 20 -D "$hdr" -o /dev/null -w '%{http_code}' -H "$accept" -H "Authorization: Bearer $token" "${apiurl}${path}/manifests/${tag}" 2>/dev/null)" || ok=$?
  else
    code="$(curl -sS -I --max-time 20 -D "$hdr" -o /dev/null -w '%{http_code}' -H "$accept" "${apiurl}${path}/manifests/${tag}" 2>/dev/null)" || ok=$?
  fi
  if [ "$ok" != 0 ]; then rm -f "$hdr"; return 4; fi
  case "${code: -3}" in
    200) ;;
    404 | 401) rm -f "$hdr"; return 3 ;;
    *) rm -f "$hdr"; return 4 ;;
  esac
  digest="$(tr -d '\r' <"$hdr" | sed -nE 's/^[Dd]ocker-[Cc]ontent-[Dd]igest:[[:space:]]*(sha256:[0-9a-f]+).*/\1/p' | head -n 1)"
  rm -f "$hdr"
  [ -n "$digest" ] || return 4
  local body
  if [ -n "${token:-}" ]; then
    body="$(curl -fsS --max-time 30 -H "$accept" -H "Authorization: Bearer $token" "${apiurl}${path}/manifests/${digest}" 2>/dev/null)" || return 4
  else
    body="$(curl -fsS --max-time 30 -H "$accept" "${apiurl}${path}/manifests/${digest}" 2>/dev/null)" || return 4
  fi
  # A multi-arch image is an index (manifests); a single-arch one is a manifest with no manifests list. Both are read.
  printf '%s' "$body" | jq -r '
    if (.manifests? // empty) then
      [.manifests[]? | select(.platform.os == "linux") | "linux/" + (.platform.architecture // "")]
    else ["linux/unknown"] end | .[]' 2>/dev/null || return 4
}

# Rule 3: the commit's workflow files equal main's. Prints nothing when it passes.
workflows_reason() {
  local sha="$1" r
  r="$(ref)"
  if ! git rev-parse --verify -q "$sha^{commit}" >/dev/null; then echo "the commit is not in this repository's history"; return 1; fi
  if ! git rev-parse --verify -q "$r^{commit}" >/dev/null; then echo "main ($r) is not available to compare workflow files"; return 1; fi
  if ! git diff --quiet "$sha" "$r" -- .github/workflows/; then
    echo "workflow files differ from main's"
    return 1
  fi
}

# Every rule's reason for one commit, one "reason" per line, in rule order. Empty when it passes all three.
reasons() {
  local sha="$1" rc=0
  # Each rule prints its reason on stdout (nothing when it passes) and exits non-zero when it fails. stderr is left for
  # people (a network note), so it never becomes a "reason" by accident.
  if ! ci_reason "$sha"; then rc=1; fi
  if ! images_reason "$sha"; then rc=1; fi
  if ! workflows_reason "$sha"; then rc=1; fi
  return "$rc"
}

# The newest first-parent commits of main, newest first, at most n (default 30).
candidates() {
  local n="${1:-30}"
  git rev-list --first-parent -n "$n" "$(ref)"
}

cmd_explain() {
  [ "$#" -gt 0 ] || die "explain needs at least one commit"
  local sha why ok=0
  # Oldest first, so the list reads like the history.
  for sha in $(printf '%s\n' "$@" | tac); do
    if why="$(reasons "$sha")" && [ -z "$why" ]; then
      echo "${sha:0:12}: ok"
      ok=1
    else
      echo "${sha:0:12}: $(printf '%s' "$why" | tr '\n' '; ' | sed 's/; $//')"
    fi
  done
  [ "$ok" = 1 ]
}

cmd_newest() {
  local n="${1:-30}" sha why list shas=()
  list="$(candidates "$n")" || die "could not list main's commits"
  [ -n "$list" ] || die "main has no commits"
  mapfile -t shas <<< "$list"
  for sha in "${shas[@]}"; do
    [ -n "$sha" ] || continue
    if why="$(reasons "$sha")" && [ -z "$why" ]; then
      echo "$sha"
      return 0
    fi
    echo "${sha:0:12}: $(printf '%s' "$why" | tr '\n' '; ' | sed 's/; $//')" >&2
  done
  echo "No commit in main's newest $n passes all three, so nothing can be released now." >&2
  return 1
}

cmd_docs_record() {
  local sha="${1:?commit}" why="" ok=1
  why="$(reasons "$sha")" || ok=0
  if [ "$ok" = 1 ] && [ -z "$why" ]; then
    echo "${sha:0:12} can be released now, so the \"Docs checked up to\" line may name it."
    return 0
  fi
  echo "The \"Docs checked up to\" line must not name ${sha:0:12}: $(printf '%s' "$why" | tr '\n' '; ' | sed 's/; $//'). Record a commit the release-candidate check says can be released (scripts/release-candidate.sh newest)."
  return 1
}

case "${1:-}" in
  newest) shift; cmd_newest "$@" ;;
  explain) shift; cmd_explain "$@" ;;
  docs-record) shift; cmd_docs_record "$@" ;;
  *) sed -n '2,33p' "$0" >&2; exit 2 ;;
esac
