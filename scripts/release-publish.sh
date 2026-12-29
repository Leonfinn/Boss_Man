#!/usr/bin/env bash
# The last part of the Release workflow (.github/workflows/release.yml), in one script so the real run and the rehearsal
# (BOS-4148) run the same code and so it can be tested with a fake gh (scripts/release-publish.test.sh).
#
#   release-publish.sh prepare     write the release notes and name the files to upload (both runs)
#   release-publish.sh public      create the public release v$VERSION (the real run only; refuses in a rehearsal)
#   release-publish.sh rehearse    create a throwaway DRAFT release with the same files, delete it, and prove that no tag or
#                                  release of ours is left (the rehearsal only; refuses in a real run)
#   release-publish.sh sweep       delete draft releases of rehearsals that ended (killed) before they cleaned up
#   release-publish.sh candidate   push the prepared files as an image tagged candidate-<version>-<commit>, for QA to
#                                  install before the release is published (the rehearsal only)
#
# Run it in the folder that holds the release files. Settings from the environment, as release.yml sets them:
#   VERSION, RELEASE_SHA, RELEASE_PREV_SHA   what is being released
#   REHEARSAL                                1 in a rehearsal (nothing public is written), 0 in a real run; `public` and
#                                            `rehearse` each refuse anything else
#   GITHUB_REPOSITORY, GH_TOKEN, RUNNER_TEMP, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT   from GitHub
#
# The fixed names a rehearsal makes are "rehearsal-<run id>-<attempt>"; no real release is ever called that.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REHEARSAL="${REHEARSAL:-}"
RETRY="$HERE/retry-external.sh"
TMP="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
NOTES="$TMP/notes.md"
LIST="$TMP/release-assets.txt"
PREFIX=rehearsal-

die() { echo "release-publish: $*" >&2; exit 1; }
# Every refusal is an annotation too: annotations are readable without the job log (BOS-2601).
fail() { echo "::error title=$1::$(printf '%s' "$2" | tr '\n' ' ' | cut -c1-400)"; echo "release-publish: $2" >&2; exit 1; }

cmd_prepare() {
  : "${VERSION:?VERSION}" "${RELEASE_SHA:?RELEASE_SHA}"
  # The body is the CHANGELOG lines added since the last release (scripts/release-notes.sh), the same lines the website's
  # "What's new" page shows, for a pressed run as well since BOS-2666 (the docs gate refused an empty list).
  RELEASE_VERSION="$VERSION" "$HERE/release-notes.sh" "${RELEASE_PREV_SHA:-}" "$RELEASE_SHA" > "$NOTES"
  [ -s "$NOTES" ] || fail "Release notes are empty" "scripts/release-notes.sh wrote no notes for $VERSION."
  local assets=(release.json release.json.sigstore.json) f
  if [ -f images.env ]; then assets+=(images.env images.env.sigstore.json docker-compose.images.yml docker-compose.images.yml.sigstore.json docker-compose.ntfy.images.yml docker-compose.ntfy.images.yml.sigstore.json docker-compose.cloudflared.images.yml docker-compose.cloudflared.images.yml.sigstore.json penpot.yml penpot.yml.sigstore.json); fi
  # BOS-4545: the TrueNAS Apps file and its signature, when this release made one.
  if [ -f docker-compose.truenas.yml ]; then assets+=(docker-compose.truenas.yml docker-compose.truenas.yml.sigstore.json); fi
  # BOS-4145: from 0.1.0-beta.5 on (and any non-manual run), an installable release must attach install-images.sh and its
  # signature; manual runs for 0.1.0-beta.4 and older keep the old path (attach only when present).
  if [ -f images.env ] && ! "$HERE/release-install-script.sh" is-legacy-manual "${GITHUB_EVENT_NAME:-unknown}" "$VERSION"; then
    assets+=(install-images.sh install-images.sh.sigstore.json)
  elif [ -f install-images.sh ]; then
    assets+=(install-images.sh install-images.sh.sigstore.json)
  fi
  # BOS-2601: this step failed in 1 s on release #3 and the job log is not readable by agents. Name any missing file.
  for f in "${assets[@]}"; do
    [ -s "$f" ] || fail "Release file missing" "$f is missing or empty, nothing was published. Files here: $(printf '%s ' *)"
  done
  printf '%s\n' "${assets[@]}" > "$LIST"
  echo "Release files (${#assets[@]}): ${assets[*]}"
}

# create <tag> [--draft]: one scripts/release-create.sh run with the prepared notes and files. Prints GitHub's answer.
create() {
  local tag="$1" out pre=yes assets
  shift
  { [ -s "$LIST" ] && [ -s "$NOTES" ]; } || die "run 'prepare' first ($LIST and $NOTES are missing)"
  [ "$("$HERE/release-docs-gate.sh" stage-of "$VERSION")" != stable ] || pre=no
  mapfile -t assets < "$LIST"
  # BOS-4141: scripts/release-create.sh retries a GitHub 429/5xx or timeout without leaving a half-made release; a refusal
  # (401/403, 422) fails at once. The rehearsal goes through it too (RELEASE_CREATE_DRAFT=1 makes a draft), so a fault in
  # that path shows in the rehearsal first.
  local draft=0
  [ "${1:-}" != --draft ] || draft=1
  if ! out="$(RELEASE_CREATE_DRAFT="$draft" "$HERE/release-create.sh" "$tag" "$RELEASE_SHA" "Boss Man $VERSION" "$NOTES" "$pre" "${assets[@]}" 2>&1)"; then
    echo "$out"
    echo "::error title=gh release create failed::$(echo "$out" | tr '\n' ' ' | cut -c1-400)"
    return 1
  fi
  echo "$out"
}

cmd_public() {
  [ "$REHEARSAL" = 0 ] || die "refusing to publish in a rehearsal: a real run sets REHEARSAL to 0, it is '$REHEARSAL'"
  create "v${VERSION:?VERSION}"
}

# lookup <what GitHub says when it is not there> <command...>: 0 it is there, 1 GitHub says it is not. Anything else (an
# outage that outlasts the retries, a refusal) stops the run: it is never read as "not there".
lookup() {
  local absent="$1" err rc=0
  shift
  err="$(mktemp)"
  "$RETRY" --label "$1 $2 ${*: -1}" -- "$@" > /dev/null 2> "$err" || rc=$?
  if [ "$rc" != 0 ] && ! grep -qi "$absent" "$err"; then
    cat "$err" >&2
    fail "Could not read GitHub" "$1 $2 ${*: -1}: $(cat "$err")"
  fi
  rm -f "$err"
  [ "$rc" = 0 ]
}
# The release named <tag> exists (a draft too), as gh sees it.
release_exists() { lookup 'release not found' gh release view "$1"; } # retry-checked: lookup retries it
# The git tag exists in the repository.
tag_exists() { lookup 'HTTP 404' gh api "repos/${GITHUB_REPOSITORY:?GITHUB_REPOSITORY}/git/ref/tags/$1"; } # retry-checked: lookup retries it

# A draft makes no git tag, and `gh release delete --cleanup-tag` then deletes the release and fails on the missing tag
# (GitHub answers 422), so the flag is passed only when there is a tag.
delete_draft() {
  local flags=(--yes) rc=0
  if tag_exists "$1"; then flags+=(--cleanup-tag); fi
  "$RETRY" --label "gh release delete $1" -- gh release delete "$1" "${flags[@]}" || rc=$?
  # A retry after a delete whose answer was lost finds nothing: the draft is gone, which is what was asked.
  if [ "$rc" != 0 ] && release_exists "$1"; then return "$rc"; fi
}

# Rehearsals can overlap (BOS-4571), so another run's draft is left over only once GitHub says that run has ended. A name
# with no run number, a deleted run and an earlier attempt of this run are all over. When GitHub cannot say, the draft
# stays for a later run to take.
run_over() {
  local run="${1#"$PREFIX"}" err status rc=0
  run="${run%%-*}"
  [[ "$run" =~ ^[0-9]+$ ]] && [ "$run" != "${GITHUB_RUN_ID:-}" ] || return 0
  err="$(mktemp)"
  status="$("$RETRY" --label "read run $run" -- gh api "repos/${GITHUB_REPOSITORY:?GITHUB_REPOSITORY}/actions/runs/$run" --jq .status 2> "$err")" || rc=$?
  if [ "$rc" != 0 ]; then
    status=unknown
    if grep -qi 'HTTP 404' "$err"; then status=completed; fi
  fi
  rm -f "$err"
  [ "$status" = completed ]
}

cmd_sweep() {
  local list t
  # A killed rehearsal leaves its draft. Only drafts named rehearsal-* are touched, never a real release.
  list="$("$RETRY" --label "gh release list" -- gh release list --limit 100 --json tagName,isDraft --jq ".[] | select(.isDraft and (.tagName | startswith(\"$PREFIX\"))) | .tagName")" || die "could not list the releases"
  for t in $list; do
    if ! run_over "$t"; then
      echo "release-publish: leaving the draft $t: its run has not ended, or GitHub did not say"
      continue
    fi
    echo "release-publish: deleting the draft $t that an earlier rehearsal left behind"
    delete_draft "$t"
  done
}

cmd_rehearse() {
  [ "$REHEARSAL" = 1 ] || die "refusing to rehearse in a real run (REHEARSAL is not 1)"
  : "${VERSION:?VERSION}" "${GITHUB_RUN_ID:?GITHUB_RUN_ID}"
  local tag="${PREFIX}${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT:-1}" real="v$VERSION" had_release=0 had_tag=0
  cmd_sweep
  release_exists "$real" && had_release=1
  tag_exists "$real" && had_tag=1
  # Always clean up, also when the create fails halfway or the run is cancelled (the sweep above is the net for a kill).
  # The name is a global: the trap can run after this function has returned (a failed create under errexit), when a local is gone.
  REHEARSAL_TAG="$tag"
  cleanup() { (delete_draft "$REHEARSAL_TAG") > /dev/null 2>&1 || true; }
  trap cleanup EXIT
  # A DRAFT makes no git tag until it is published. It does take the same upload, notes, target commit and token rights as
  # the public release, which is where run #3 failed with a 403 (BOS-2601).
  create "$tag" --draft
  release_exists "$tag" || fail "Rehearsal: the draft is missing" "gh release create said it made $tag, but gh release view cannot see it." # retry-checked: message
  local want got
  want="$(wc -l < "$LIST" | tr -d ' ')"
  got="$("$RETRY" --label "gh release view $tag" -- gh release view "$tag" --json assets --jq '.assets | length')" || die "could not read the draft's files"
  [ "$got" = "$want" ] || fail "Rehearsal: files did not upload" "The draft holds $got files, the release has $want."
  delete_draft "$tag" || fail "Rehearsal: the draft was not deleted" "gh release delete $tag failed and the draft is still there." # retry-checked: message
  # What the rehearsal must prove: nothing of it is left, and the real version's release and tag are as they were.
  release_exists "$tag" && fail "Rehearsal left a release" "$tag is still a release after it was deleted."
  tag_exists "$tag" && fail "Rehearsal left a tag" "git tag $tag exists after the draft was deleted."
  if [ "$had_release" = 0 ] && release_exists "$real"; then fail "Rehearsal made a release" "$real exists now and did not before."; fi
  if [ "$had_tag" = 0 ] && tag_exists "$real"; then fail "Rehearsal made a tag" "git tag $real exists now and did not before."; fi
  trap - EXIT
  echo "Rehearsal publish: a draft release with $want files was created and deleted; no tag or public release was made."
}

# BOS-5090: QA installs a release before it is published, so a rehearsal keeps its signed files as a small image (a folder
# /files and nothing to run) beside the updater's, which anyone who can pull the images can fetch with Docker alone. Not
# `sha-`, version or `beta` tags, so no install or update ever takes it for a release.
cmd_candidate() {
  [ "$REHEARSAL" = 1 ] || die "the candidate files are kept in a rehearsal only"
  : "${VERSION:?VERSION}" "${RELEASE_SHA:?RELEASE_SHA}"
  [ -s "$LIST" ] || die "run 'prepare' first ($LIST is missing)"
  if [ ! -f images.env ]; then
    echo "::warning title=No candidate files for QA::This rehearsal made no images.env, so there is nothing to install."
    return 0
  fi
  local ref dir f
  ref="$("$HERE/publish-images.sh" prefixes | head -n 1)/boss-man-updater:candidate-$VERSION-${RELEASE_SHA:0:12}"
  dir="$(mktemp -d "$TMP/candidate.XXXXXX")"
  mkdir "$dir/files"
  while IFS= read -r f; do cp "$f" "$dir/files/"; done < "$LIST"
  printf 'FROM scratch\nCOPY files /files/\n' > "$dir/Dockerfile"
  "$RETRY" --label "push $ref" -- docker buildx build --push --platform linux/amd64,linux/arm64 --provenance=false -t "$ref" "$dir"
  rm -rf "$dir"
  echo "::notice title=Candidate $VERSION for QA::Its signed files are in $ref, folder /files (commit $RELEASE_SHA). How to install it: docs/25-published-images.md."
}

case "${1:-}" in
  prepare) cmd_prepare ;;
  candidate) cmd_candidate ;;
  public) cmd_public ;;
  rehearse) cmd_rehearse ;;
  sweep) cmd_sweep ;;
  *) sed -n '2,12p' "$0" >&2; exit 2 ;;
esac
