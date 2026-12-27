#!/usr/bin/env bash
# Tests for scripts/release-publish.sh (BOS-4148) with a fake gh in a throw-away folder: no GitHub, no network. The
# rehearsal must create a throwaway draft with the same files as the real release and leave nothing behind; the real run
# must still publish; each refuses in the other's mode; a killed rehearsal's draft is swept; a failed create fails loudly.
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
S="$(mktemp -d)"; trap 'rm -rf "$S"' EXIT
fail() { echo "release-publish.test.sh: FAIL: $*" >&2; exit 1; }
mkdir -p "$S/bin" "$S/scripts" "$S/fake/releases" "$S/fake/tags" "$S/work"

# The script under test, next to fake helpers it calls by its own folder.
cp "$REPO_ROOT/scripts/release-publish.sh" "$S/scripts/release-publish.sh"
# The real helpers it calls (BOS-4141 create-and-retry, BOS-4145 install-script rule), so the test covers the same path as the run.
cp "$REPO_ROOT/scripts/release-create.sh" "$REPO_ROOT/scripts/retry-external.sh" "$REPO_ROOT/scripts/release-install-script.sh" "$S/scripts/"
cat >"$S/scripts/release-notes.sh" <<'EOF'
#!/usr/bin/env bash
echo "notes for $RELEASE_VERSION since ${1:-none} at $2"
EOF
cat >"$S/scripts/release-docs-gate.sh" <<'EOF'
#!/usr/bin/env bash
[ "$1" = stage-of ] && { case "$2" in *-beta.*) echo beta ;; *) echo stable ;; esac; exit 0; }
exit 99
EOF
chmod +x "$S/scripts/"*.sh

# fake gh: a release is a file in fake/releases (first line: draft or public, then its file count); a tag is a file in fake/tags.
cat >"$S/bin/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE/log"
case "$1 $2" in
  "release create")
    tag="$3"; shift 3; n=0
    while [ $# -gt 0 ] && [ "${1#--}" = "$1" ]; do n=$((n + 1)); shift; done
    [ -z "${FAKE_FAIL_CREATE:-}" ] || { echo "HTTP 403: Resource not accessible by integration"; exit 1; }
    kind=public; case " $* " in *" --draft "*) kind=draft ;; esac
    printf '%s %s\n' "$kind" "$n" > "$FAKE/releases/$tag"
    if [ "$kind" = public ] || [ -n "${FAKE_DRAFT_MAKES_TAG:-}" ]; then : > "$FAKE/tags/$tag"; fi
    echo "https://github.com/acme/boss-man/releases/$tag" ;;
  "release view")
    [ -e "$FAKE/releases/$3" ] || { echo "release not found" >&2; exit 1; }
    case "$*" in *--json*) cut -d' ' -f2 "$FAKE/releases/$3" ;; esac ;;
  "release delete")
    [ -z "${FAKE_KEEP_ON_DELETE:-}" ] || exit 0
    [ -e "$FAKE/releases/$3" ] || { echo "release not found" >&2; exit 1; }
    rm -f "$FAKE/releases/$3"
    # As gh does: --cleanup-tag on a release with no tag deletes the release, then fails on the missing ref.
    case "$*" in *--cleanup-tag*)
      [ -e "$FAKE/tags/$3" ] || { echo "HTTP 422: Reference does not exist" >&2; exit 1; }
      rm -f "$FAKE/tags/$3" ;;
    esac ;;
  "release list")
    for f in "$FAKE/releases/"*; do [ -e "$f" ] || continue
      [ "$(cut -d' ' -f1 "$f")" = draft ] && case "$(basename "$f")" in rehearsal-*) basename "$f" ;; esac
    done; true ;;
  "api repos/acme/boss-man/actions/runs/"*)
    [ -z "${FAKE_RUNS_503:-}" ] || { echo "gh: HTTP 503: Service Unavailable" >&2; exit 1; }
    [ -e "$FAKE/runs/${2##*/}" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
    cat "$FAKE/runs/${2##*/}" ;;
  "api repos/acme/boss-man/git/ref/tags/"*)
    [ -z "${FAKE_API_503:-}" ] || { echo "gh: HTTP 503: Service Unavailable" >&2; exit 1; }
    [ -e "$FAKE/tags/${2##*/}" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; } ;;
  *) echo "fake gh: unexpected: $*" >&2; exit 99 ;;
esac
EOF
chmod +x "$S/bin/gh"

export FAKE="$S/fake"
base_env=(env -i PATH="$S/bin:$PATH" FAKE="$S/fake" GITHUB_REPOSITORY=acme/boss-man RUNNER_TEMP="$S/work" VERSION=0.1.0-beta.5
  RELEASE_SHA=7ca006ec00000000000000000000000000000000 RELEASE_PREV_SHA=1111111111111111111111111111111111111111
  GITHUB_RUN_ID=555 GITHUB_RUN_ATTEMPT=1 GITHUB_EVENT_NAME=schedule RETRY_PAUSE=0
  TMPDIR="$S/work")
extra=() # extra fake settings for the next run, as NAME=value (env -i drops anything not passed here)
run() { local mode="$1"; shift; (cd "$S/work" && "${base_env[@]}" "${extra[@]}" REHEARSAL="$mode" "$S/scripts/release-publish.sh" "$@"); }
reset() { rm -f "$S/fake/releases/"* "$S/fake/tags/"* "$S/fake/log" "$S/work/"*; : > "$S/fake/log"; }
left() { find "$S/fake/releases" "$S/fake/tags" -type f; }
files() { local f; for f in "$@"; do echo "x" > "$S/work/$f"; done; }
all_files=(release.json release.json.sigstore.json images.env images.env.sigstore.json docker-compose.images.yml docker-compose.images.yml.sigstore.json
  docker-compose.ntfy.images.yml docker-compose.ntfy.images.yml.sigstore.json docker-compose.cloudflared.images.yml docker-compose.cloudflared.images.yml.sigstore.json
  penpot.yml penpot.yml.sigstore.json install-images.sh install-images.sh.sigstore.json)

# 1. The rehearsal: a draft with all 14 files is created, deleted, and nothing of it stays; the real version is untouched.
reset; files "${all_files[@]}"
run 1 prepare >/dev/null || fail "prepare failed"
[ "$(wc -l < "$S/work/release-assets.txt" | tr -d ' ')" = 14 ] || fail "expected 14 release files in the list"
out="$(run 1 rehearse)" || fail "rehearse failed: $out"
grep -q 'release create rehearsal-555-1 .*--draft' "$S/fake/log" || fail "the draft was not created under the rehearsal name"
grep -qx 'release delete rehearsal-555-1 --yes' "$S/fake/log" || fail "the draft, which has no tag, was not deleted without --cleanup-tag"
[ -z "$(left)" ] || fail "the rehearsal left a release or a tag: $(left)"
grep -q 'release create v0.1.0-beta.5' "$S/fake/log" && fail "the rehearsal created the real release"
echo "$out" | grep -q "14 files" || fail "the result line does not say how many files: $out"

# 2. Each mode refuses the other's command.
reset; files "${all_files[@]}"; run 1 prepare >/dev/null
out="$(run 1 public 2>&1)" && fail "public ran in a rehearsal"
echo "$out" | grep -q "refusing to publish in a rehearsal" || fail "public's refusal does not say why: $out"
out="$(run 0 rehearse 2>&1)" && fail "rehearse ran in a real run"
echo "$out" | grep -q "refusing to rehearse in a real run" || fail "rehearse's refusal does not say why: $out"
# Publishing fails closed: an empty or odd setting is not a real run.
for mode in "" true; do
  out="$(run "$mode" public 2>&1)" && fail "public ran with REHEARSAL='$mode'"
done
[ -z "$(left)" ] || fail "a refused command still made something"

# 3. The real run: one public pre-release v0.1.0-beta.5 with the same files, no draft flag.
reset; files "${all_files[@]}"
run 0 prepare >/dev/null; run 0 public >/dev/null || fail "public failed"
grep -q '^public 14$' "$S/fake/releases/v0.1.0-beta.5" || fail "the real release does not hold the 14 files: $(cat "$S/fake/releases/v0.1.0-beta.5")"
grep 'release create' "$S/fake/log" | grep -q -- '--draft' && fail "the real release was made as a draft"
grep 'release create' "$S/fake/log" | grep -q -- '--prerelease' || fail "a beta must be a pre-release"

# 4. An older release without the install script or images.env: 2 files only, and a missing file is named.
reset; files release.json release.json.sigstore.json
run 1 prepare >/dev/null || fail "prepare of a two-file release failed"
[ "$(wc -l < "$S/work/release-assets.txt" | tr -d ' ')" = 2 ] || fail "expected 2 release files"
reset; files release.json release.json.sigstore.json images.env
out="$(run 0 prepare 2>&1)" && fail "prepare passed with images.env but none of its signed companions"
echo "$out" | grep -q "images.env.sigstore.json is missing or empty" || fail "the missing file is not named: $out"

# 5. A draft left by a killed rehearsal is swept; a real release and a similar name are not.
reset; files "${all_files[@]}"
echo "draft 14" > "$S/fake/releases/rehearsal-111-1"; : > "$S/fake/tags/rehearsal-111-1"
echo "public 14" > "$S/fake/releases/v0.1.0-beta.4"; : > "$S/fake/tags/v0.1.0-beta.4"
echo "public 14" > "$S/fake/releases/rehearsal-notes-public"
run 1 prepare >/dev/null; run 1 rehearse >/dev/null || fail "rehearse with a leftover failed"
[ ! -e "$S/fake/releases/rehearsal-111-1" ] || fail "the old draft was not swept"
{ [ -e "$S/fake/releases/v0.1.0-beta.4" ] && [ -e "$S/fake/tags/v0.1.0-beta.4" ]; } || fail "a real release was touched"
[ -e "$S/fake/releases/rehearsal-notes-public" ] || fail "a public release with a rehearsal- name was deleted (only drafts may be)"

# 5b. Rehearsals can overlap (BOS-4571): the draft of a run that has not ended stays; an ended run's, a deleted run's and
# an earlier attempt of this run's are swept.
reset; files "${all_files[@]}"
for t in 222-1 333-1 444-1 555-1; do echo "draft 14" > "$S/fake/releases/rehearsal-$t"; done
mkdir -p "$S/fake/runs"; echo in_progress > "$S/fake/runs/222"; echo completed > "$S/fake/runs/333"
run 1 prepare >/dev/null
extra=(GITHUB_RUN_ATTEMPT=2)
out="$(run 1 rehearse)" || fail "rehearse beside a running rehearsal failed: $out"
extra=()
[ -e "$S/fake/releases/rehearsal-222-1" ] || fail "the draft of a run still going was deleted"
echo "$out" | grep -q "leaving the draft rehearsal-222-1" || fail "the kept draft is not named: $out"
for t in 333-1 444-1 555-1; do [ ! -e "$S/fake/releases/rehearsal-$t" ] || fail "the leftover draft rehearsal-$t was not swept"; done
# When GitHub cannot say whether a run has ended, its draft stays and the rehearsal goes on.
reset; files "${all_files[@]}"; echo "draft 14" > "$S/fake/releases/rehearsal-333-1"; run 1 prepare >/dev/null
extra=(FAKE_RUNS_503=1)
out="$(run 1 rehearse 2>&1)" || fail "rehearse failed because another run's state could not be read: $out"
extra=()
[ -e "$S/fake/releases/rehearsal-333-1" ] || fail "a draft was deleted while GitHub could not say its run had ended"
rm -rf "$S/fake/runs"

# 6. GitHub refuses the create (the 403 of release #3): the rehearsal fails with the reason, and leaves nothing.
reset; files "${all_files[@]}"; run 1 prepare >/dev/null
extra=(FAKE_FAIL_CREATE=1)
out="$(run 1 rehearse 2>&1)" && fail "rehearse passed although GitHub refused the draft"
extra=()
echo "$out" | grep -q "403" || fail "the 403 is not in the output: $out"
echo "$out" | grep -q '::error title=gh release create failed::' || fail "no annotation for the refusal"
[ -z "$(find "$S/fake/releases" -type f)" ] || fail "something is left after a refused create"

# 7. A delete that does not delete, or a draft that makes a tag, is caught.
reset; files "${all_files[@]}"; run 1 prepare >/dev/null
extra=(FAKE_KEEP_ON_DELETE=1)
out="$(run 1 rehearse 2>&1)" && fail "rehearse passed with the draft still there"
extra=()
echo "$out" | grep -q "Rehearsal left a release" || fail "no 'left a release' error: $out"
reset; files "${all_files[@]}"; run 1 prepare >/dev/null
extra=(FAKE_DRAFT_MAKES_TAG=1)
out="$(run 1 rehearse 2>&1)" || fail "a draft that made a tag, then deleted with its tag, must pass: $out"
extra=()
[ -z "$(find "$S/fake/tags" -type f)" ] || fail "the tag the draft made is still there"
grep -qx 'release delete rehearsal-555-1 --yes --cleanup-tag' "$S/fake/log" || fail "a draft with a tag was not deleted with it"

# A release that made the TrueNAS file (BOS-4545) publishes it with its signature, and refuses it without one.
reset; files "${all_files[@]}" docker-compose.truenas.yml docker-compose.truenas.yml.sigstore.json
run 0 prepare >/dev/null; run 0 public >/dev/null || fail "public with the TrueNAS file failed"
grep -q '^public 16$' "$S/fake/releases/v0.1.0-beta.5" || fail "the release does not hold the TrueNAS file and its signature"
reset; files "${all_files[@]}" docker-compose.truenas.yml
out="$(run 0 prepare 2>&1)" && fail "prepare passed with the TrueNAS file but no signature"
echo "$out" | grep -q "docker-compose.truenas.yml.sigstore.json is missing or empty" || fail "the missing signature is not named: $out"

# GitHub not answering is never read as "there is no tag".
reset; files "${all_files[@]}"; run 1 prepare >/dev/null
extra=(FAKE_API_503=1)
out="$(run 1 rehearse 2>&1)" && fail "rehearse passed while GitHub answered 503"
extra=()
echo "$out" | grep -q "Could not read GitHub" || fail "the outage is not named: $out"

# 8. A rehearsal never creates the real version's release even when its tag already existed: the state is unchanged.
reset; files "${all_files[@]}"; : > "$S/fake/tags/v0.1.0-beta.5"; run 1 prepare >/dev/null
run 1 rehearse >/dev/null || fail "rehearse failed with a pre-existing tag"
[ -e "$S/fake/tags/v0.1.0-beta.5" ] || fail "the existing tag was removed"

echo "release-publish.test.sh: ok"
