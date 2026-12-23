#!/usr/bin/env bash
# Create the GitHub release that carries release.json and the signed install files (release.yml, "Publish release.json"),
# retrying a brief GitHub fault (BOS-4141) without leaving a half-made release or making a second one.
#   scripts/release-create.sh <tag> <target sha> <title> <notes file> <prerelease: yes|no> <asset>...
#
# `gh release create` with files makes a draft, uploads each file, then publishes it, so a 429, 5xx or timeout part way
# can leave a draft, or a release without all its files. So:
#   - The first try is a plain create. A refusal (401/403, 422 "already exists", a missing file, a bad flag) fails at
#     once with gh's own words: a retry cannot heal it.
#   - After a transient fault (the shared list in retry-external.sh), it looks the release up by tag. Found (the earlier
#     try made it): every file is uploaded again with --clobber, which replaces any half-uploaded one, and the release is
#     published. Not found: create is tried again. Release's `resolve` job proved no release had this tag before the run,
#     so a release found here is this run's own.
# Up to RELEASE_CREATE_TRIES (default 4) tries; pauses RETRY_PAUSE (default 20) seconds, doubled each time. Every gh call
# after the first create goes through retry-external.sh. Safe to run twice for the same tag only while that release is
# unfinished; a finished one is refused by gh (422), as before.
set -euo pipefail

usage() { echo "usage: scripts/release-create.sh <tag> <target sha> <title> <notes file> <prerelease: yes|no> <asset>..." >&2; exit 2; }
(($# >= 6)) || usage
tag="$1" target="$2" title="$3" notes="$4" pre="$5"
shift 5
case "$pre" in
  yes) flags=(--prerelease) ;;
  no) flags=() ;;
  *) usage ;;
esac
# BOS-4148: RELEASE_CREATE_DRAFT=1 (the Release rehearsal) makes a DRAFT, which makes no git tag and is never published here:
# the same create, retry and upload code as the real run, with nothing public. The caller deletes the draft.
draft="${RELEASE_CREATE_DRAFT:-0}"
[ "$draft" != 1 ] || flags+=(--draft)
RETRY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/retry-external.sh"
tries="${RELEASE_CREATE_TRIES:-4}" pause="${RETRY_PAUSE:-20}"
[[ "$tries" =~ ^[1-9][0-9]*$ ]] || usage
err="$(mktemp)"
trap 'rm -f "$err"' EXIT

# finish_if_made <asset>...: when an earlier try made the release (as a draft, or published without every file), upload
# every file again (--clobber) and publish it, then exit 0. Returns 1 when GitHub says there is no such release.
# BOS-4448: `gh release view <tag>` finds a draft by its pending tag name as well as a published release. gh's
# FetchRelease (pkg/cmd/release/shared/fetch.go) asks GraphQL repository.release(tagName:) for a draft, then reads
# repos/{owner}/{repo}/releases/{id} because REST cannot find a draft by tag. Confirmed in cli/cli v2.106.0, the GitHub CLI
# on the ubuntu-24.04 runner image 20261129 (actions/runner-images Ubuntu2404-Readme.md).
finish_if_made() {
  local rc=0
  "$RETRY" --label "gh release view $tag" -- gh release view "$tag" --json tagName >/dev/null 2>"$err" || rc=$?
  if [ "$rc" = 0 ]; then
    # Explicit exits: errexit is off inside a function called from "|| true".
    "$RETRY" --label "gh release upload $tag" -- gh release upload "$tag" "$@" --clobber || exit 1
    if [ "$draft" = 1 ]; then
      echo "release-create: draft $tag was made by an earlier try; every file uploaded again (--clobber), left as a draft"
      exit 0
    fi
    "$RETRY" --label "gh release edit $tag" -- gh release edit "$tag" --draft=false >/dev/null || exit 1
    echo "release-create: $tag was made by an earlier try; every file uploaded again (--clobber) and the release published"
    exit 0
  fi
  if ! grep -qi 'release not found' "$err"; then
    cat "$err" >&2
    echo "release-create: could not tell whether an earlier try made $tag; stopping rather than risk a second release" >&2
    exit 1
  fi
  return 1
}

for ((i = 1; i <= tries; i++)); do
  if ((i > 1)); then finish_if_made "$@" || true; fi
  rc=0
  gh release create "$tag" "$@" "${flags[@]}" --target "$target" --title "$title" --notes-file "$notes" 2>"$err" || rc=$? # retry-checked: classified below
  [ "$rc" != 0 ] || exit 0
  cat "$err" >&2
  if ! "$RETRY" --is-transient "$err"; then
    echo "release-create: gh release create was refused, not a transient fault; not retrying" >&2 # retry-checked: log line
    exit "$rc"
  fi
  if ((i < tries)); then
    wait_s=$((pause * (1 << (i - 1))))
    echo "release-create: gh release create failed on a transient fault (try $i/$tries); checking for a half-made release in ${wait_s}s" >&2 # retry-checked: log line
    sleep "$wait_s"
  fi
done
# The last try may have made a draft before it failed: finish it rather than leave it (a draft would make the next press
# of Release refuse the version as "already released").
finish_if_made "$@" || true
echo "release-create: $tag still could not be created after $tries tries; GitHub kept failing" >&2
exit 1
