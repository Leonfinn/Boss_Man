#!/usr/bin/env bash
# The last part of the Release workflow (.github/workflows/release.yml), in one script so the real run and the rehearsal
# (BOS-4148) run the same code and so it can be tested with a fake gh (scripts/release-publish.test.sh).
#
#   release-publish.sh prepare     write the release notes and name the files to upload (both runs)
#   release-publish.sh public      create the public release v$VERSION (the real run only; refuses in a rehearsal)
#   release-publish.sh rehearse    create a throwaway DRAFT release with the same files, delete it, and prove that no tag or
#                                  release of ours is left (the rehearsal only; refuses in a real run)
#   release-publish.sh sweep       delete draft releases of past rehearsals that were killed before they cleaned up
#
# Run it in the folder that holds the release files. Settings from the environment, as release.yml sets them:
#   VERSION, RELEASE_SHA, RELEASE_PREV_SHA   what is being released
#   REHEARSAL                                1 in a rehearsal (nothing public is written), anything else is a real run
#   GITHUB_REPOSITORY, GH_TOKEN, RUNNER_TEMP, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT   from GitHub
#
# The fixed names a rehearsal makes are "rehearsal-<run id>-<attempt>"; no real release is ever called that.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REHEARSAL="${REHEARSAL:-0}"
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
  [ "$REHEARSAL" != 1 ] || die "refusing to publish in a rehearsal (REHEARSAL=1)"
  create "v${VERSION:?VERSION}"
}

# The release named <tag> exists (a draft too), as gh sees it.
release_exists() { gh release view "$1" > /dev/null 2>&1; }
# The git tag exists in the repository.
tag_exists() { gh api "repos/${GITHUB_REPOSITORY:?GITHUB_REPOSITORY}/git/ref/tags/$1" > /dev/null 2>&1; }

cmd_sweep() {
  local list t
  # A killed rehearsal leaves its draft. Only drafts named rehearsal-* are touched, never a real release.
  list="$(gh release list --limit 100 --json tagName,isDraft --jq ".[] | select(.isDraft and (.tagName | startswith(\"$PREFIX\"))) | .tagName")" || die "could not list the releases"
  for t in $list; do
    echo "release-publish: deleting the draft $t that an earlier rehearsal left behind"
    gh release delete "$t" --yes --cleanup-tag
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
  cleanup() { if release_exists "$REHEARSAL_TAG"; then gh release delete "$REHEARSAL_TAG" --yes --cleanup-tag > /dev/null 2>&1 || true; fi; }
  trap cleanup EXIT
  # A DRAFT makes no git tag until it is published. It does take the same upload, notes, target commit and token rights as
  # the public release, which is where run #3 failed with a 403 (BOS-2601).
  create "$tag" --draft
  release_exists "$tag" || fail "Rehearsal: the draft is missing" "gh release create said it made $tag, but gh release view cannot see it."
  local want got
  want="$(wc -l < "$LIST" | tr -d ' ')"
  got="$(gh release view "$tag" --json assets --jq '.assets | length')" || die "could not read the draft's files"
  [ "$got" = "$want" ] || fail "Rehearsal: files did not upload" "The draft holds $got files, the release has $want."
  gh release delete "$tag" --yes --cleanup-tag
  # What the rehearsal must prove: nothing of it is left, and the real version's release and tag are as they were.
  release_exists "$tag" && fail "Rehearsal left a release" "$tag is still a release after it was deleted."
  tag_exists "$tag" && fail "Rehearsal left a tag" "git tag $tag exists after the draft was deleted."
  if [ "$had_release" = 0 ] && release_exists "$real"; then fail "Rehearsal made a release" "$real exists now and did not before."; fi
  if [ "$had_tag" = 0 ] && tag_exists "$real"; then fail "Rehearsal made a tag" "git tag $real exists now and did not before."; fi
  trap - EXIT
  echo "Rehearsal publish: a draft release with $want files was created and deleted; no tag or public release was made."
}

case "${1:-}" in
  prepare) cmd_prepare ;;
  public) cmd_public ;;
  rehearse) cmd_rehearse ;;
  sweep) cmd_sweep ;;
  *) sed -n '2,12p' "$0" >&2; exit 2 ;;
esac
