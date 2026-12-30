#!/usr/bin/env bash
# The commit a Release can use now (BOS-4158, from RCA-013 class B): one command that says, for each of main's newest
# commits, whether Release could take it, and which of the three things it fails. It is what the "Docs checked up to"
# line may name: a line that names a commit which fails any of the three is refused before it can merge, and the weekly
# pick and the pressed Release both use it to decide the same way.
#
# The three rules, read with plain git plus reads of GitHub and the registry (no Docker, no cosign, no gh: curl with the
# token Boss Man already has, or gh when it is installed, so a private repository works too):
#   1. a green push CI run for the commit (the repository's CI workflow, ci.yml by default), in which every job's newest real
#      run, on that commit or before it on main, passed (BOS-4846: a push skips the jobs it does not touch, and GitHub calls
#      such a run a success). Push, nightly and by-hand runs on main count, pull requests never. An earlier push run that is
#      still going, any run being re-run, and one that ended before its tests ran, mean no;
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
#   release-candidate.sh ci <sha>              rule 1 alone: the weekly pick (release-pick.sh) and the pressed Release run it.
#                                              Exit 0 passed; 1 refused, naming each job, commit and run on stderr; 3 not yet:
#                                              nothing failed, but a CI run still going has to answer first; 75 GitHub or main's
#                                              history could not be read.
#
# Settings are read from the environment, never a repo file (so it works for any repo and any host):
#   GITHUB_REPOSITORY       owner/repo (also what GitHub's own context gives)
#   RELEASE_REF             what "main" means here: default origin/main, else main (a local copy with no origin)
#   RELEASE_IMAGES_PREFIX   where the images are published: default ghcr.io/<owner>. Override for another registry.
#   PUBLISH_IMAGES          the image names Release ships, default the same three as publish-images.sh
#   RELEASE_CI_WORKFLOW     the CI workflow's file, default ci.yml
#   RELEASE_CI_LOOKBACK     how many earlier CI runs on main to look through for a job the commit skipped, default 300
#   RELEASE_CANDIDATE_CACHE a folder to keep GitHub's answers in between calls of one run (default: a new one, then removed)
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
      # The tool's last line whole ("... returned error: 503"), so retry-external.sh can tell an outage from a refusal.
      echo "could not read $path from GitHub (${body##*$'\n'})" >&2
      return 1
    fi
  elif command -v gh >/dev/null 2>&1; then
    if ! body="$(gh api "repos/$(repo)$path" 2>&1)"; then
      echo "could not read $path from GitHub (${body##*$'\n'})" >&2
      return 1
    fi
  else
    echo "could not read $path from GitHub (no GH_TOKEN or GITHUB_TOKEN is set, and gh is not installed)" >&2
    return 1
  fi
  # A token pasted with trailing whitespace is a common mistake; never let it reach the log either.
  printf '%s' "$(printf '%s' "$body" | jq -c . 2>/dev/null || printf '%s' "$body")"
}

# A list of CI runs, kept in $CACHE/<name>: line 1 is "#<runs GitHub sent>", then one tab-separated line per run that counts:
# id, commit, event, status, conclusion, created, link, attempt (2 or more = a re-run). Only push, scheduled and by-hand runs on main count: a pull request
# from a fork whose branch is called main is listed as branch main too. "-" stands for an empty field.
runs_file() { # <name> <query>
  local f="$CACHE/$1" body
  [ ! -s "$f" ] || return 0
  body="$(api "/actions/workflows/${RELEASE_CI_WORKFLOW:-ci.yml}/runs?$2")" || return 1
  # An error body ({"message":"Not Found"} for a repository the token cannot see, a rate-limit note) has no workflow_runs
  # list: that is "could not read", never a guess of "no green run" (a wrong, plausible reason; BOS-4158).
  if ! printf '%s' "$body" | jq -r '
    if (.workflow_runs | type) != "array" then error("no workflow_runs") else . end
    | "#\(.workflow_runs | length)", (.workflow_runs[]
      | select(.head_branch == "main" and (.event | IN("push", "schedule", "workflow_dispatch")))
      | [.id, .head_sha, .event, .status, .conclusion // "-", .created_at // "-", .html_url // "-", .run_attempt // 1] | @tsv)' >"$f.part"; then
    rm -f "$f.part"
    echo "could not read the CI runs from GitHub (its answer holds no list of runs)" >&2
    return 1
  fi
  mv "$f.part" "$f"
}

# The jobs of one run (its newest attempt; "no result" while a job has not finished), kept in $CACHE/jobs-<id>: "<group><tab><job><tab><conclusion>" per job, skipped ones too.
# A group is the name before " (": the parts of a matrix job, a job split into numbered parts, and the image join are one.
jobs_file() { # <run id>
  local f="$CACHE/jobs-$1" body
  [ ! -e "$f" ] || return 0
  body="$(api "/actions/runs/$1/jobs?per_page=100")" || return 1
  if ! printf '%s' "$body" | jq -r '
    if (.jobs | type) != "array" or .total_count != (.jobs | length) then error("not the whole list") else . end
    | .jobs[] | [(.name | split(" (")[0]), .name, .conclusion // "no result"] | @tsv' >"$f.part"; then
    rm -f "$f.part"
    echo "could not read the jobs of CI run $1 from GitHub (its answer is not the whole list of jobs)" >&2
    return 1
  fi
  mv "$f.part" "$f"
}

join_with() { # <separator> <word>...
  local sep="$1" out="$2" w; shift 2
  for w in "$@"; do out="$out$sep$w"; done
  printf '%s' "$out"
}

# The parts of a job group that ended in anything but a pass, as one reason; nothing when there are none.
bad_parts() { # <run id> <group> <commit> <link> [a conclusion to leave out too]
  awk -F'\t' -v g="$2" -v at="$3" -v url="$4" -v but="${5:-}" '
    $1 == g && $3 != "skipped" && $3 != "success" && $3 != but { printf "%s%s ended in %s on %s (%s)", sep, $2, $3, at, url; sep = "; " }' "$CACHE/jobs-$1"
}

# One run's answer for the job groups in OPEN (those with no real run found yet). A group that really ran leaves OPEN, and
# a part that did not pass adds a reason to BAD. A run whose answer is still to come adds a reason to WAIT and ends the walk:
# an older pass must not stand in for it. Returns 1 only when GitHub can't be read.
judge_run() { # <id> <sha> <event> <status> <conclusion> <created> <link> <attempt>
  local id="$1" at="${2:0:12}" event="$3" status="$4" conclusion="$5" url="$7" attempt="$8" g left=() ran bad succeeded doing
  jobs_file "$id" || return 1
  if [ "$status" != completed ]; then
    # A job that has already failed counts at once, whatever the rest of the run does.
    for g in "${OPEN[@]}"; do
      bad="$(bad_parts "$id" "$g" "$at" "$url" "no result")"
      if [ -n "$bad" ]; then BAD+=("$bad"); else left+=("$g"); fi
    done
    OPEN=("${left[@]}")
    # A push run may yet fail a job it owes, and a commit that skips everything finishes long before it. A re-run replaces a
    # result GitHub no longer lists here, most often a failure. A first nightly or by-hand run is extra: the runs before it
    # still answer for what it has not failed.
    if [ "$attempt" -gt 1 ]; then doing="being re-run"; elif [ "$event" = push ]; then doing="still going"; else return 0; fi
    [ "${#OPEN[@]}" = 0 ] || WAIT+=("the CI run of $at is $doing, so there is no result yet for $(join_with ', ' "${OPEN[@]}") ($url)")
    OPEN=()
    return 0
  fi
  for g in "${OPEN[@]}"; do
    ran="$(awk -F'\t' -v g="$g" '$1 == g && $3 != "skipped" { n++ } END { print n + 0 }' "$CACHE/jobs-$id")"
    if [ "$ran" = 0 ]; then left+=("$g"); continue; fi
    bad="$(bad_parts "$id" "$g" "$at" "$url")"
    [ -z "$bad" ] || BAD+=("$bad")
  done
  OPEN=("${left[@]}")
  # A push run that stopped before its tests started lists them as skipped, or not at all. They were owed, not left out. So
  # were those of a re-run: it hides the result it was started to replace.
  if [ "${#OPEN[@]}" -gt 0 ] && { [ "$event" = push ] || [ "$attempt" -gt 1 ]; }; then
    succeeded="$(awk -F'\t' '$3 == "success" { ok++ } $3 != "success" && $3 != "skipped" { bad++ } END { print (ok ? "some" : "none") (bad ? "" : " and nothing failed") }' "$CACHE/jobs-$id")"
    case "$conclusion/$succeeded" in
      success/some*) ;;
      */none* | *"and nothing failed")
        BAD+=("the CI run of $at ended in $conclusion before $(join_with ', ' "${OPEN[@]}") ran ($url)")
        OPEN=() ;;
    esac
  fi
}

# The runs on main's commits before <sha>, nearest commit first and a commit's newest run first, into $CACHE/before-<sha>.
# GitHub's list is read 100 runs at a time until the look-back is full or the list ends (it gives at most 1,000).
history_file() { # <full sha>
  local sha="$1" f="$CACHE/before-$1" page pages=()
  if [ "$(git rev-parse --is-shallow-repository)" != false ]; then
    echo "could not read main's history: this copy of the repository is shallow" >&2
    return 1
  fi
  git rev-list --first-parent "$sha" >"$CACHE/commits-$sha" || return 1
  for page in 1 2 3 4 5 6 7 8 9 10; do
    runs_file "main-$page" "branch=main&per_page=100&page=$page" || return 1
    pages+=("$CACHE/main-$page")
    # New runs push older ones onto the next page while the pages are read, so a run can be listed twice.
    awk -F'\t' 'FNR == NR { pos[$1] = FNR - 1; next } !/^#/ && pos[$2] > 0 && !seen[$1]++ { print pos[$2] "\t" $0 }' \
      "$CACHE/commits-$sha" "${pages[@]}" | sort -t $'\t' -k1,1n -k7,7r >"$f.all"
    if [ "$(wc -l <"$f.all")" -ge "$LOOKBACK" ] || [ "$(head -n 1 "$CACHE/main-$page")" != "#100" ]; then break; fi
  done
  awk -v n="$LOOKBACK" 'NR <= n' "$f.all" >"$f"
}

# Rule 1 (BOS-4846): a push CI run of the commit ended in success, and the newest real run of each of its jobs, on the commit
# itself or before it on main, passed. CI on main skips the jobs a push does not touch, and GitHub calls a run with skipped
# jobs a success: b79a6b5f (25 Dec 2026) "succeeded" with every test skipped, right after a68a6a42 had failed them.
# The jobs are those GitHub lists for the commit's own run, so a new, split or renamed job needs no change here.
# Prints nothing and returns 0 when it passes; the reason and 1 when it does not; the reason and 3 when nothing failed and a
# CI run that is still going has yet to answer; "could not read ..." and 75 when GitHub or main's history can't be read.
ci_reason() {
  local sha own green id at event status conclusion created url attempt
  local OPEN=() BAD=() WAIT=()
  sha="$(git rev-parse --verify -q "$1^{commit}")" || sha="$1"
  own="$CACHE/own-$sha"
  if ! runs_file "own-$sha" "head_sha=$sha&branch=main&per_page=100"; then echo "could not read the CI runs"; return 75; fi
  green="$(awk -F'\t' '$3 == "push" && $4 == "completed" && $5 == "success" && !id { id = $1 } END { print id }' "$own")"
  if [ -z "$green" ]; then echo "no green CI run that ended in success"; return 1; fi
  if ! jobs_file "$green"; then echo "could not read the CI runs"; return 75; fi
  mapfile -t OPEN < <(cut -f 1 "$CACHE/jobs-$green" | sort -u)
  if [ "${#OPEN[@]}" = 0 ]; then
    echo "could not read the jobs of CI run $green from GitHub (it lists none)" >&2
    echo "could not read the CI runs"
    return 75
  fi
  # The commit's own runs first: its nightly may have run what its push skipped.
  while IFS=$'\t' read -r id at event status conclusion created url attempt; do
    [ "${#OPEN[@]}" -gt 0 ] || break
    judge_run "$id" "$at" "$event" "$status" "$conclusion" "$created" "$url" "$attempt" || { echo "could not read the CI runs"; return 75; }
  done < <(grep -v '^#' "$own" | sort -t $'\t' -k6,6r)
  if [ "${#OPEN[@]}" -gt 0 ]; then
    if ! history_file "$sha"; then echo "could not read the CI runs"; return 75; fi
    while IFS=$'\t' read -r _ id at event status conclusion created url attempt; do
      [ "${#OPEN[@]}" -gt 0 ] || break
      judge_run "$id" "$at" "$event" "$status" "$conclusion" "$created" "$url" "$attempt" || { echo "could not read the CI runs"; return 75; }
    done <"$CACHE/before-$sha"
    for id in "${OPEN[@]}"; do
      BAD+=("no real run of $id found in the $(wc -l <"$CACHE/before-$sha") CI runs on main before it")
    done
  fi
  [ "$((${#BAD[@]} + ${#WAIT[@]}))" -gt 0 ] || return 0
  echo "not every CI job has a real pass on it or before it: $(join_with '; ' "${BAD[@]}" "${WAIT[@]}")"
  [ "${#BAD[@]}" = 0 ] || return 1
  return 3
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

# Rule 1 on its own, for release-pick.sh and the pressed Release. The reason goes to stderr.
cmd_ci() {
  local sha why rc=0
  sha="$(git rev-parse --verify -q "${1:?commit}^{commit}")" || die "$1 is not a commit in this repository"
  why="$(ci_reason "$sha")" || rc=$?
  case "$rc" in
    0) echo "${sha:0:12}: every CI job's newest real run passed"; return 0 ;;
    3) echo "${sha:0:12}: $why. Nothing has failed: try again when that CI run has finished." >&2 ;;
    75) echo "${sha:0:12}: $why, so whether its tests passed is unknown" >&2 ;;
    *) echo "${sha:0:12}: $why. Wait for or re-run that CI run on GitHub, or release a later main commit whose jobs have all passed." >&2 ;;
  esac
  return "$rc"
}

# How many CI runs on main before the commit are looked at for a job it skipped (about 6 days of merges).
LOOKBACK="${RELEASE_CI_LOOKBACK:-300}"
[[ "$LOOKBACK" =~ ^[1-9][0-9]*$ ]] || die "RELEASE_CI_LOOKBACK must be a whole number of 1 or more"
# What GitHub answered, kept for this run so that judging many commits asks once. release-pick.sh shares one between calls.
CACHE="${RELEASE_CANDIDATE_CACHE:-}"
if [ -z "$CACHE" ]; then
  CACHE="$(mktemp -d "${TMPDIR:-/tmp}/rc-cache.XXXXXX")"
  trap 'rm -rf "$CACHE"' EXIT
fi

case "${1:-}" in
  ci) shift; cmd_ci "$@" ;;
  newest) shift; cmd_newest "$@" ;;
  explain) shift; cmd_explain "$@" ;;
  docs-record) shift; cmd_docs_record "$@" ;;
  *) sed -n '2,/^set -euo/{/^#/p}' "$0" >&2; exit 2 ;;
esac
