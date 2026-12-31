#!/usr/bin/env bash
# Tests for scripts/release-pick.sh and scripts/release-notes.sh (BOS-2662) with a fake gh, docker and cosign and a
# throw-away git repository: no GitHub, no registry, no network. Covers the three cases the weekly release must get
# right: a commit whose CI is red, a commit with a missing or unsigned image, and nothing new since the last release.
# For the notes, it checks the added lines, the closing signed-files sentence, and the "What's new" pointer line taken
# from SITE_URL (BOS-2903).
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
S="$(mktemp -d)"; trap 'rm -rf "$S"' EXIT
fail() { echo "release-pick.test.sh: FAIL: $*" >&2; exit 1; }
mkdir -p "$S/bin" "$S/fake/ci" "$S/fake/img" "$S/fake/noarm" "$S/fake/unsigned"

# --- fakes ------------------------------------------------------------------------------------------------------------
cat >"$S/bin/gh" <<'EOF'
#!/usr/bin/env bash
if [ -n "${FAKE_GH_COUNT:-}" ] && [ "$1 $2" = "release list" ]; then
  n=0; [ -f "$FAKE_GH_COUNT" ] && n="$(cat "$FAKE_GH_COUNT")"
  n=$((n + 1)); printf '%s\n' "$n" >"$FAKE_GH_COUNT"
  if [ -n "${FAKE_GH_403:-}" ]; then echo "gh: HTTP 403: Resource not accessible by integration" >&2; exit 1; fi
  if [ -n "${FAKE_GH_503:-}" ] && (( n <= FAKE_GH_503 )); then echo "gh: HTTP 503: Service Unavailable" >&2; exit 1; fi
fi
case "$1 $2" in
  "release list") cat "$FAKE/releases.json" ;;
  "api repos/acme/boss-man/releases/tags/"*) cat "$FAKE/target" ;;
  "api repos/acme/boss-man/actions/"*)
    if [ -n "${FAKE_CI_503:-}" ]; then echo "gh: HTTP 503: Service Unavailable" >&2; exit 1; fi
    if [ "${3:-}" = --jq ]; then fake-github-ci.sh "${2#repos/acme/boss-man}" | jq -r "$4"; else fake-github-ci.sh "${2#repos/acme/boss-man}"; fi ;;
  *) echo "fake gh: unexpected: $*" >&2; exit 99 ;;
esac
EOF
# The digest of an image is a hash of its tag, so a test can mark one image's digest as lacking arm64 or a signature.
cat >"$S/bin/docker" <<'EOF'
#!/usr/bin/env bash
[ "$1 $2" = "buildx imagetools" ] && [ "$3" = inspect ] || exit 99
ref="$4"; fmt="${5:-}"
if [ -n "${FAKE_DOCKER_503:-}" ]; then echo "ERROR: unexpected status from GET request to https://ghcr.io/v2/x: 503 Service Unavailable" >&2; exit 1; fi
dig() { echo "sha256:$(printf '%s' "$1" | sha256sum | cut -c1-64)"; }
case "$ref" in
  *@*) d="${ref#*@}" ;;
  *) tag="${ref##*:}"; name="${ref%:*}"; name="${name##*/}"
     [ -e "$FAKE/img/${name}_$tag" ] || { echo "not found" >&2; exit 1; }
     d="$(dig "$name:$tag")" ;;
esac
case "$fmt" in
  --raw)
    if [ -e "$FAKE/noarm/$d" ]; then
      echo '{"manifests":[{"platform":{"os":"linux","architecture":"amd64"}}]}'
    else
      echo '{"manifests":[{"platform":{"os":"linux","architecture":"amd64"}},{"platform":{"os":"linux","architecture":"arm64"}}]}'
    fi ;;
  --format) case "$6" in
    '{{json .Manifest}}') printf '{"digest":"%s"}\n' "$d" ;;
    *) echo '{"linux/amd64":{"x":1},"linux/arm64":{"x":1}}' ;;
    esac ;;
  *) exit 97 ;;
esac
EOF
cat >"$S/bin/cosign" <<'EOF'
#!/usr/bin/env bash
last="${*: -1}"
if [ -e "$FAKE/sigstore_outage" ]; then
  echo 'Error: signing digest: Post "https://rekor.sigstore.dev/api/v1/log/entries": POST https://rekor.sigstore.dev/api/v1/log/entries giving up after 4 attempt(s)' >&2
  exit 1
fi
[ ! -e "$FAKE/unsigned/${last##*@}" ]
EOF
chmod +x "$S/bin/gh" "$S/bin/docker" "$S/bin/cosign"
ln -s "$REPO_ROOT/scripts/fake-github-ci.sh" "$S/bin/fake-github-ci.sh" # GitHub's CI runs, from $FAKE/ci (BOS-4846)
# BOS-2666: the docs rule has its own tests (release-docs-gate.test.sh). Here a fake gate says "covered" unless the commit
# is marked in fake/uncovered, so the pick's handling of an uncovered commit is tested on its own.
mkdir -p "$S/fake/uncovered"
cat >"$S/bin/fake-gate" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = candidates ]; then git rev-list --first-parent -n "${2:-30}" origin/main; exit; fi
[ "$1" = covered ] || exit 99
if [ -e "$FAKE/uncovered/$2" ]; then echo "docs were last checked up to 0123456789ab, and a later commit changed x" >&2; exit 1; fi
EOF
chmod +x "$S/bin/fake-gate"

# --- a throw-away repository: c1 (the last release) .. c4 (main's head) ------------------------------------------------
G="$S/repo"; mkdir -p "$G"
git -C "$G" init -q -b main
git -C "$G" config user.email t@example.com; git -C "$G" config user.name t
printf "# What's new\n\n## 1 January 2026\n\n- Old line.\n" >"$G/CHANGELOG.md"
git -C "$G" add -A; git -C "$G" commit -qm c1
printf "# What's new\n\n## 8 January 2026\n\n- New line one.\n\n## 1 January 2026\n\n- Old line.\n" >"$G/CHANGELOG.md"
git -C "$G" commit -qam c2
echo x >"$G/x"; git -C "$G" add -A; git -C "$G" commit -qm c3
printf "# What's new\n\n## 8 January 2026\n\n- New line one.\n- New line two.\n\n## 1 January 2026\n\n- Old line.\n" >"$G/CHANGELOG.md"
git -C "$G" commit -qam c4
C1="$(git -C "$G" rev-parse HEAD~3)"; C2="$(git -C "$G" rev-parse HEAD~2)"; C3="$(git -C "$G" rev-parse HEAD~1)"; C4="$(git -C "$G" rev-parse HEAD)"
git -C "$G" update-ref refs/remotes/origin/main "$C4"

tagof() { echo "sha-${1:0:12}"; }
dig() { echo "sha256:$(printf '%s' "$1" | sha256sum | cut -c1-64)"; }
reset() {
  rm -f "$S/fake/uncovered/"* "$S/fake/ci/"* "$S/fake/img/"* "$S/fake/noarm/"* "$S/fake/unsigned/"* "$S/fake/sigstore_outage"
  echo '[{"tagName":"v0.1.0-beta.1"},{"tagName":"v0.1.0-beta.3"},{"tagName":"v0.1.0-beta.10"},{"tagName":"v0.1.0-rc"}]' >"$S/fake/releases.json"
  echo "$C1" >"$S/fake/target"
}
green() { echo '{}' >"$S/fake/ci/$1"; } # CI ran every job on it and passed
published() { touch "$S/fake/img/boss-man-server_$(tagof "$1")" "$S/fake/img/boss-man-launcher_$(tagof "$1")"; }
# A commit that is fully good: CI passed, both images published.
good() { green "$1"; published "$1"; }
pick() { (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" RELEASE_DOCS_GATE_SH="$S/bin/fake-gate" GITHUB_REPOSITORY=acme/boss-man GITHUB_REPOSITORY_OWNER=acme REHEARSAL="${REHEARSAL:-0}" \
  PUBLISH_IMAGES="boss-man-server boss-man-launcher" "$REPO_ROOT/scripts/release-pick.sh" pick 2>"$S/err"); }
field() { echo "$1" | sed -n "s/^$2=//p"; }

# 1. Everything good: the newest commit, the next beta by number (beta.10 -> beta.11, not by date or text order).
reset; good "$C4"
out="$(pick)"
[ "$(field "$out" sha)" = "$C4" ] || fail "should pick the newest good commit, got: $out"
[ "$(field "$out" version)" = "0.1.0-beta.11" ] || fail "version should be 0.1.0-beta.11, got: $out"
[ "$(field "$out" tag)" = "$(tagof "$C4")" ] || fail "tag"
[ "$(field "$out" prev_sha)" = "$C1" ] || fail "prev_sha should be the last release's commit"

# 2. Red commit: CI has not passed on the head, so an older good commit is chosen; the head is never released.
reset; good "$C3"; touch "$S/fake/img/boss-man-server_$(tagof "$C4")" "$S/fake/img/boss-man-launcher_$(tagof "$C4")"
out="$(pick)"
[ "$(field "$out" sha)" = "$C3" ] || fail "a commit without a passed CI must be skipped, got: $out"
grep -q "main CI has not passed" "$S/err" || fail "the reason for skipping the red commit should be printed"

# 3. A missing image (launcher) on the head: skipped.
reset; good "$C3"; green "$C4"; touch "$S/fake/img/boss-man-server_$(tagof "$C4")"
out="$(pick)"
[ "$(field "$out" sha)" = "$C3" ] || fail "a commit with a missing image must be skipped, got: $out"
grep -q "no boss-man-launcher image" "$S/err" || fail "the missing image should be named"

# 3b. An image without arm64 is partly published: skipped.
reset; good "$C3"; good "$C4"; touch "$S/fake/noarm/$(dig "boss-man-server:$(tagof "$C4")")"
out="$(pick)"
[ "$(field "$out" sha)" = "$C3" ] || fail "an image missing arm64 must be skipped, got: $out"

# 3c. An unsigned image is skipped.
reset; good "$C3"; good "$C4"; touch "$S/fake/unsigned/$(dig "boss-man-launcher:$(tagof "$C4")")"
out="$(pick)"
[ "$(field "$out" sha)" = "$C3" ] || fail "an unsigned image must be skipped, got: $out"

# 3d. BOS-4448: a Sigstore outage that outlasts verify's retries stops the pick as an outage, never an older commit.
reset; good "$C3"; good "$C4"; touch "$S/fake/sigstore_outage"
rc=0
out="$( (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" RETRY_TRIES=1 RETRY_PAUSE=0 \
  RELEASE_DOCS_GATE_SH="$S/bin/fake-gate" GITHUB_REPOSITORY=acme/boss-man GITHUB_REPOSITORY_OWNER=acme \
  PUBLISH_IMAGES="boss-man-server boss-man-launcher" "$REPO_ROOT/scripts/release-pick.sh" pick 2>"$S/err") )" || rc=$?
[ "$rc" != 0 ] || fail "a verify outage must stop the pick, got: $out"
grep -q "kept failing" "$S/err" || fail "a verify outage must be explained: $(cat "$S/err")"
[ -z "$(field "$out" sha)" ] || fail "a verify outage must not choose an older commit, got: $out"

# 4. No commit qualifies: one skip line, no sha, so no release.
reset; green "$C4"
out="$(pick)"
[ "$(echo "$out" | wc -l)" = 1 ] || fail "a skip is exactly one line, got: $out"
case "$out" in skip=Weekly\ release\ skipped:*) ;; *) fail "should skip with a reason, got: $out" ;; esac
[ -z "$(field "$out" sha)" ] || fail "a skip must name no commit"

# 5. Nothing new: the best commit is the last release's own commit (or older than it).
reset; good "$C1"; good "$C2"; echo "$C2" >"$S/fake/target"
out="$(pick)"
case "$out" in skip=*"nothing new"*"v0.1.0-beta.10"*) ;; *) fail "should skip with nothing new, got: $out" ;; esac
[ -z "$(field "$out" sha)" ] || fail "nothing new must name no commit"
echo "$C3" >"$S/fake/target"   # released from a newer commit than the best good one
out="$(pick)"
case "$out" in skip=*"nothing new"*) ;; *) fail "an older commit than the last release is nothing new, got: $out" ;; esac

# 6. No release yet: starts at 0.1.0-beta.1 with no previous commit.
reset; good "$C4"; echo '[]' >"$S/fake/releases.json"
out="$(pick)"
[ "$(field "$out" version)" = "0.1.0-beta.1" ] || fail "first beta should be 0.1.0-beta.1, got: $out"
[ -z "$(field "$out" prev_sha)" ] || fail "no previous commit"

# 7. The depth limit: only the newest RELEASE_PICK_DEPTH commits are looked at (the walk the gate's `candidates` gives
# when there is no usable docs record; with one, case 11 shows the walk reaching back to it).
reset; good "$C2"
out="$( (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" RELEASE_DOCS_GATE_SH="$S/bin/fake-gate" GITHUB_REPOSITORY=acme/boss-man GITHUB_REPOSITORY_OWNER=acme \
  PUBLISH_IMAGES="boss-man-server boss-man-launcher" RELEASE_PICK_DEPTH=1 "$REPO_ROOT/scripts/release-pick.sh" pick 2>"$S/err") )"
case "$out" in skip=*) ;; *) fail "depth 1 looks only at the head, got: $out" ;; esac

# 8. BOS-2666 docs rule. The head is green with images but has no recorded docs check: the newest covered commit is released.
reset; good "$C3"; good "$C4"; touch "$S/fake/uncovered/$C4"
out="$(pick)"
[ "$(field "$out" sha)" = "$C3" ] || fail "an uncovered head must give way to the newest covered commit, got: $out"
grep -q "docs were last checked" "$S/err" || fail "the docs reason should be printed"
# 8b. Nothing is covered and the newest green commit is new since the last release: a refusal (the run fails), not a skip.
reset; good "$C3"; good "$C4"; touch "$S/fake/uncovered/$C3" "$S/fake/uncovered/$C4"
out="$(pick)"
case "$out" in refuse=*"docs check"*) ;; *) fail "uncovered green commits must be refused, got: $out" ;; esac
[ "$(echo "$out" | wc -l)" = 1 ] || fail "a refusal is exactly one line, got: $out"
[ -z "$(field "$out" sha)" ] || fail "a refusal must name no commit"
# 8c. The only uncovered commit is the last release's own (nothing new anyway): a quiet skip, not a refusal.
reset; good "$C1"; touch "$S/fake/uncovered/$C1"
out="$(pick)"
case "$out" in skip=*) ;; *) fail "nothing new since the release is a skip, got: $out" ;; esac

# 9. BOS-3203, release #8's shape with the real docs gate. The Release Manager checked the docs at X (which holds the What's
# new lines); code merged while his "Docs checked up to X" line waited in the merge line; the line landed (L); a test-only
# commit is main's head. Before BOS-3203 the gate read the line from the commit being released, so no commit was covered
# and the weekly run refused. Now the line is read from main: X is covered and picked.
G9="$S/repo9"; mkdir -p "$G9/apps/server/src" "$G9/packages/shared/test"
git -C "$G9" init -q -b main
git -C "$G9" config user.email t@example.com; git -C "$G9" config user.name t
c9() { git -C "$G9" add -A; git -C "$G9" commit -qm "$1"; git -C "$G9" rev-parse HEAD; }
echo one >"$G9/apps/server/src/a.ts"; printf "# What's new\n\n## 1 January 2026\n\n- Old line.\n" >"$G9/CHANGELOG.md"
R9="$(c9 "the last release")"
printf "# What's new\n\n## 8 January 2026\n\n- New line.\n\n## 1 January 2026\n\n- Old line.\n" >"$G9/CHANGELOG.md"
X9="$(c9 "what's new for the release")"
echo two >"$G9/apps/server/src/a.ts"; c9 "code merged meanwhile" >/dev/null
printf "# What's new\n\n<!-- Docs checked up to %s -->\n\n## 8 January 2026\n\n- New line.\n\n## 1 January 2026\n\n- Old line.\n" "$X9" >"$G9/CHANGELOG.md"
L9="$(c9 "docs checked up to X")"
echo t >"$G9/packages/shared/test/w.test.ts"; H9="$(c9 "test-only head")"
git -C "$G9" update-ref refs/remotes/origin/main "$H9"
reset; echo "$R9" >"$S/fake/target"; for c in "$X9" "$L9" "$H9"; do good "$c"; done
out="$( (cd "$G9" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" GITHUB_REPOSITORY=acme/boss-man GITHUB_REPOSITORY_OWNER=acme \
  PUBLISH_IMAGES="boss-man-server boss-man-launcher" "$REPO_ROOT/scripts/release-pick.sh" pick 2>"$S/err") )"
[ "$(field "$out" sha)" = "$X9" ] || fail "release #8's shape: the weekly pick should release the checked commit X, got: $out ($(cat "$S/err"))"

# 10. BOS-3203 (RCA-012 G1): a workflow change merges after the checked commit X. GitHub refuses a release from a commit
# whose workflow files differ from main's, so X is no longer picked: a refusal saying the docs check must name a commit from
# after the workflow change (before, X was picked and resolve's workflows-match failed the run later).
mkdir -p "$G9/.github/workflows"; echo "on: push" >"$G9/.github/workflows/release.yml"; W10="$(c9 "workflow change")"
git -C "$G9" update-ref refs/remotes/origin/main "$W10"
good "$W10"
out="$( (cd "$G9" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" GITHUB_REPOSITORY=acme/boss-man GITHUB_REPOSITORY_OWNER=acme \
  PUBLISH_IMAGES="boss-man-server boss-man-launcher" "$REPO_ROOT/scripts/release-pick.sh" pick 2>"$S/err") )"
case "$out" in refuse=*"workflow files changed after it"*) ;; *) fail "a checked commit older than a workflow change must be refused, got: $out" ;; esac
[ -z "$(field "$out" sha)" ] || fail "a commit older than a workflow change must never be picked"
# 10b. BOS-4158: the probe (release-candidate.sh) can read GitHub here and reports a per-commit reason. The workflow-change
# cause is the specific, actionable one and must still be named first, not replaced by a probe line (this is what failed
# GitHub's CI: an unauthenticated read gave a garbled reason that hid "workflow files changed after it").
cat >"$S/bin/fake-candidate-10b" <<'EOF'
#!/usr/bin/env bash
[ "$1" != ci ] || exit 0 # every commit's CI passed
[ "$1" = explain ] || exit 99; shift
for sha in "$@"; do echo "${sha:0:12}: images missing (no boss-man-server image)"; done
exit 0
EOF
chmod +x "$S/bin/fake-candidate-10b"
out="$( (cd "$G9" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" RELEASE_CANDIDATE_SH="$S/bin/fake-candidate-10b" \
  GITHUB_REPOSITORY=acme/boss-man GITHUB_REPOSITORY_OWNER=acme PUBLISH_IMAGES="boss-man-server boss-man-launcher" \
  "$REPO_ROOT/scripts/release-pick.sh" pick 2>"$S/err") )"
case "$out" in refuse=*"workflow files changed after it"*) ;; *) fail "the workflow-change cause must lead even with a probe reason, got: $out" ;; esac
grep -q "images missing" <<<"$out" || fail "the probe's per-commit reason should still be shown as detail: $out"
# The Release Manager records a check of the workflow-change commit: it is picked.
printf "# What's new\n\n<!-- Docs checked up to %s -->\n\n## 8 January 2026\n\n- New line.\n\n## 1 January 2026\n\n- Old line.\n" "$W10" >"$G9/CHANGELOG.md"
L10="$(c9 "docs checked up to the workflow change")"
git -C "$G9" update-ref refs/remotes/origin/main "$L10"
good "$L10"
out="$( (cd "$G9" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" GITHUB_REPOSITORY=acme/boss-man GITHUB_REPOSITORY_OWNER=acme \
  PUBLISH_IMAGES="boss-man-server boss-man-launcher" "$REPO_ROOT/scripts/release-pick.sh" pick 2>"$S/err") )"
[ "$(field "$out" sha)" = "$L10" ] || fail "with a check recorded after the workflow change, the newest covered commit is picked, got: $out ($(cat "$S/err"))"

# 11. BOS-3203 (RCA-012 G3): 35 green code merges land after the check (main merges 30 in about 9 hours; the 30 Nov check
# was 58 merges back at the 1 Dec weekly run). The pick still reaches back to the checked commits and releases L10; before,
# it looked only at the newest 30 and refused.
for i in $(seq 1 35); do echo "code $i" >"$G9/apps/server/src/a.ts"; good "$(c9 "code merge $i after the check")"; done
git -C "$G9" update-ref refs/remotes/origin/main "$(git -C "$G9" rev-parse HEAD)"
out="$( (cd "$G9" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" GITHUB_REPOSITORY=acme/boss-man GITHUB_REPOSITORY_OWNER=acme \
  PUBLISH_IMAGES="boss-man-server boss-man-launcher" "$REPO_ROOT/scripts/release-pick.sh" pick 2>"$S/err") )"
[ "$(field "$out" sha)" = "$L10" ] || fail "a check 36 merges back must still be picked, got: $out ($(tail -n 3 "$S/err"))"

# BOS-3203: a pressed run with a blank commit box takes the newest checked commit (release-docs-gate.sh newest-covered), and
# it does so before resolve-commit checks the commit, so main's newest commit is never released unchecked.
awk '/release-docs-gate.sh newest-covered/{if(!n)n=NR} /publish-images.sh resolve-commit/{if(!r)r=NR} END{exit !(n && r && n < r)}' "$REPO_ROOT/.github/workflows/release.yml" \
  || fail "release.yml's pressed path must take a blank commit box from newest-covered, before resolve-commit"
# RCA-012 L2: the release job checks the workflow files again (the add-ons build can take an hour), before any version tag.
awk '/^  [a-z][a-z-]*:$/{job=$1} job=="release:" && /workflows-match "\$SHA"/{if(!w)w=NR} job=="release:" && /imagetools create .*-t /{if(!c)c=NR} END{exit !(w && c && w < c)}' "$REPO_ROOT/.github/workflows/release.yml" \
  || fail "release.yml's release job must check workflows-match again before it tags anything"
# RCA-012 L3: every run (not only the weekly one) signs the compose files of the commit it releases, which a blank box now
# often makes older than main's head.
# shellcheck disable=SC2016 # the workflow's own literal $RELEASE_SHA is matched, not expanded
grep -qE '^          git checkout "\$RELEASE_SHA" -- docker-compose.images.yml ' "$REPO_ROOT/.github/workflows/release.yml" \
  || fail "release.yml must take the signed compose files from the released commit on every run"

# 12. BOS-4006: GitHub started this repo's scheduled runs hours late and dropped some (the Release schedule never fired
# once), so the schedule has several lines in a week and only the first run that gets through releases. A run within the
# wait (default 120 hours) of the newest beta skips; an older beta, or a release with no date, does not hold it back.
reset; good "$C4"
recent="$(date -u -d '2 hours ago' +%Y-%m-%dT%H:%M:%SZ)"; old="$(date -u -d '130 hours ago' +%Y-%m-%dT%H:%M:%SZ)"
echo '[{"tagName":"v0.1.0-beta.3","publishedAt":"2026-01-01T00:00:00Z"},{"tagName":"v0.1.0-beta.10","publishedAt":"'"$recent"'"}]' >"$S/fake/releases.json"
out="$(pick)"
case "$out" in skip=*"v0.1.0-beta.10 was released 2 hours ago"*"waits 120 hours"*) ;; *) fail "a run 2 hours after the newest beta must skip, got: $out" ;; esac
[ "$(echo "$out" | wc -l)" = 1 ] || fail "the wait is exactly one skip line, got: $out"
[ -z "$(field "$out" sha)" ] || fail "the wait must name no commit"
echo '[{"tagName":"v0.1.0-beta.10","publishedAt":"'"$old"'"}]' >"$S/fake/releases.json"
out="$(pick)"
[ "$(field "$out" version)" = "0.1.0-beta.11" ] || fail "a beta 130 hours old must not hold a weekly run back, got: $out"
# The newest beta by number sets the wait, not the newest date: an old-numbered beta published just now does not count.
echo '[{"tagName":"v0.1.0-beta.3","publishedAt":"'"$recent"'"},{"tagName":"v0.1.0-beta.10","publishedAt":"'"$old"'"}]' >"$S/fake/releases.json"
out="$(pick)"
[ "$(field "$out" version)" = "0.1.0-beta.11" ] || fail "the wait follows the newest beta by number, got: $out"
# BOS-4148: a rehearsal (REHEARSAL=1) rehearses the next release whenever it runs, so it ignores the wait after the newest beta...
echo '[{"tagName":"v0.1.0-beta.10","publishedAt":"'"$recent"'"}]' >"$S/fake/releases.json"
out="$(REHEARSAL=1 pick)"
{ [ "$(field "$out" version)" = "0.1.0-beta.11" ] && [ "$(field "$out" sha)" = "$C4" ]; } || fail "a rehearsal must not wait after the newest beta, got: $out"
# ...and "nothing new": the commit is still picked, under the next beta number. A real weekly run still skips there.
reset; good "$C1"; good "$C2"; echo "$C2" >"$S/fake/target"
out="$(REHEARSAL=1 pick)"
{ [ "$(field "$out" sha)" = "$C2" ] && [ "$(field "$out" version)" = "0.1.0-beta.11" ]; } || fail "a rehearsal must rehearse a commit with nothing new, got: $out"
case "$(pick)" in skip=*"nothing new"*) ;; *) fail "a real weekly run must still skip when nothing is new" ;; esac
# With no checked commit (code merged since the docs check) a rehearsal still takes the newest green one with images, where a
# real run refuses; release.yml's docs gate then says it is not ready.
reset; good "$C3"; good "$C4"; touch "$S/fake/uncovered/$C3" "$S/fake/uncovered/$C4"
out="$(REHEARSAL=1 pick)"
[ "$(field "$out" sha)" = "$C4" ] || fail "a rehearsal with no checked commit must rehearse the newest green one, got: $out"
case "$(pick)" in refuse=*) ;; *) fail "a real run must still refuse with no checked commit" ;; esac
# A checked commit is still preferred to a newer unchecked one.
reset; good "$C3"; good "$C4"; touch "$S/fake/uncovered/$C4"
[ "$(field "$(REHEARSAL=1 pick)" sha)" = "$C3" ] || fail "a rehearsal must prefer the checked commit a press would take"
# With no green commit that has its images there is nothing to rehearse: a skip or refuse line (release.yml says "not run").
reset
out="$(REHEARSAL=1 pick)"
case "$out" in skip=*|refuse=*) ;; *) fail "a rehearsal with no good commit must still say skip or refuse, got: $out" ;; esac
# The workflow carries more than one weekly line, each off :00 and :30 (BOS-3198) and in the same Tuesday-to-Friday week.
crons="$(sed -n 's/^ *- cron: "\(.*\)"$/\1/p' "$REPO_ROOT/.github/workflows/release.yml")"
# BOS-4148: the one daily line starts a rehearsal, not a release (its minute is off :00 and :30 as well); the rest are weekly.
grep -qx '17 5 \* \* \*' <<<"$crons" || fail "release.yml must keep the daily rehearsal line, got: $crons"
crons="$(echo "$crons" | grep -vx '17 5 \* \* \*')"
[ "$(echo "$crons" | wc -l)" -ge 2 ] || fail "release.yml must have more than one schedule line, got: $crons"
while read -r min hour dom mon dow; do
  case "$min" in 0|30) fail "a schedule line must not start at :00 or :30, got: $min $hour $dom $mon $dow" ;; esac
  [[ "$dow" =~ ^[2-5](,[2-5])*$ ]] || fail "a schedule line must run Tuesday to Friday, got: $dow"
done <<< "$crons"

# --- notes -------------------------------------------------------------------------------------------------------------
N="$REPO_ROOT/scripts/release-notes.sh"
notes="$(cd "$G" && "$N" "$C1" "$C4")"
grep -qx -- "- New line one." <<<"$notes" || fail "notes should hold the first added line: $notes"
grep -qx -- "- New line two." <<<"$notes" || fail "notes should hold the second added line: $notes"
grep -q "Old line" <<<"$notes" && fail "notes must not repeat lines the last release already had"
grep -q "release.json.sigstore.json" <<<"$notes" || fail "notes should keep the signed-files sentence"
# Only lines added after the previous release: c2 -> c4 gives line two only.
notes="$(cd "$G" && "$N" "$C2" "$C4")"
grep -qx -- "- New line two." <<<"$notes" || fail "c2..c4 should hold line two"
grep -q "New line one" <<<"$notes" && fail "c2..c4 must not hold line one"
# No change to the file, an empty previous commit and an unknown commit all give the plain sentence, never a failure.
notes="$(cd "$G" && "$N" "$C3" "$C3")"; grep -q "No changes you will notice" <<<"$notes" || fail "no new lines should say so"
notes="$(cd "$G" && "$N" "" "$C4")"; grep -q "No changes you will notice" <<<"$notes" || fail "no previous commit should say so"
notes="$(cd "$G" && "$N" "0123456789abcdef0123456789abcdef01234567" "$C4")"; grep -q "No changes you will notice" <<<"$notes" || fail "an unknown previous commit should not fail the release"

# BOS-2903: one "What's new" pointer line at the end, from the configured site address (SITE_URL), never a host in the repo.
grep -Eq "https://[a-z0-9]" "$N" && fail "release-notes.sh must not hardcode a site address, it comes from SITE_URL"
notes="$(cd "$G" && SITE_URL=https://example.test "$N" "$C1" "$C4")"
tail -n1 <<<"$notes" | grep -x "Built from source? You get each change as soon as it is added. Update your server to pick it up. What's new shows which image has each change: https://example.test/whats-new" >/dev/null \
  || fail "the last line should be the What's new pointer, got: $notes"
# The words match the website's "Built from source" explainer box (apps/site/scripts/build.mjs), so the two never drift.
box="$(grep -o 'Built from source</h3><p>You get each change as soon as it is added[^<]*' "$REPO_ROOT/apps/site/scripts/build.mjs" | sed 's/.*<p>//')"
if [ -z "$box" ]; then fail "could not read the Built from source explainer box from build.mjs"; fi
grep -qF "$box" <<<"$notes" || fail "the pointer should keep the explainer box's words: $box"
# A trailing slash on the address is trimmed, so the link is never ...//whats-new.
notes="$(cd "$G" && SITE_URL=https://example.test/ "$N" "$C1" "$C4")"
grep -q "https://example.test/whats-new$" <<<"$notes" || fail "a trailing slash should be trimmed: $notes"
# An address that is not https does not go into the notes: the line is left out rather than ship a link that cannot work.
notes="$(cd "$G" && SITE_URL=http://example.test "$N" "$C1" "$C4")"
grep -q "What's new shows" <<<"$notes" && fail "an address that is not https must not be linked: $notes"
# No address (a fork has no website): no pointer line, and the notes still print.
notes="$(cd "$G" && env -u SITE_URL "$N" "$C1" "$C4")"
grep -q "What's new shows" <<<"$notes" && fail "with no SITE_URL there should be no pointer: $notes"
grep -qx -- "- New line one." <<<"$notes" || fail "with no SITE_URL the notes should still print: $notes"

# BOS-2903: the release job must pass SITE_URL to the notes step, or the pointer above never appears in a real release.
# The job runs in the `publish` environment, so it can only read a variable as ${{ vars.SITE_URL }} from the repository or
# that environment; a secret, or the `site` environment's copy the website publish uses, would never reach it.
wf="$REPO_ROOT/.github/workflows/release.yml"
grep -Eq '^      SITE_URL: \$\{\{ vars\.SITE_URL \}\}$' "$wf" \
  || fail "release.yml must pass SITE_URL from a variable (vars.SITE_URL) to the release step that writes the notes"
awk '/^  [a-z][a-z-]*:$/{job=$1} job=="release:" && /^    environment:/{print; exit}' "$wf" | grep -x '    environment: publish' >/dev/null \
  || fail "release.yml's release job should still run in the publish environment"

# 13. BOS-4158: release run #11 (10 Dec 2026) refused because the "Docs checked up to" line named 19979be94 (its CI was
# cancelled, it had no images, and a workflow file changed after it). The refusal used to say "no commit has a recorded docs
# check", which hid the real reasons. Now it names the reason for each of the newest commits the walk turned down, from
# release-candidate.sh explain, and never the misleading blanket line for this case. A fake release-candidate.sh prints the
# reasons; every candidate in the walk is uncovered so the pick reaches the refusal.
cat >"$S/bin/fake-candidate" <<'EOF'
#!/usr/bin/env bash
[ "$1" != ci ] || exit 0 # every commit's CI passed
[ "$1" = explain ] || { echo "fake-candidate: only ci and explain" >&2; exit 99; }
shift
first=1
for sha in "$@"; do
  if [ "$first" = 1 ]; then echo "${sha:0:12}: no green CI run that ended in success"; else echo "${sha:0:12}: images missing"; fi
  first=0
done
exit 0
EOF
chmod +x "$S/bin/fake-candidate"
reset; good "$C4"; touch "$S/fake/uncovered/$C4"
out="$( (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" RELEASE_DOCS_GATE_SH="$S/bin/fake-gate" \
  RELEASE_CANDIDATE_SH="$S/bin/fake-candidate" GITHUB_REPOSITORY=acme/boss-man GITHUB_REPOSITORY_OWNER=acme \
  PUBLISH_IMAGES="boss-man-server boss-man-launcher" "$REPO_ROOT/scripts/release-pick.sh" pick 2>"$S/err") )"
case "$out" in refuse=*) ;; *) fail "run #11's shape should be a refusal, got: $out" ;; esac
grep -q "no commit has a recorded docs check" <<<"$out" && fail "the refusal must not hide the real reason: $out"
grep -q "no green CI run" <<<"$out" || fail "the refusal should name a real reason (no green CI run): $out"

# 14. BOS-4141: transient 503 on GitHub is retried; a 403 refusal fails at once; a persistent registry 503 fails loudly
# rather than silently skipping a good commit.
reset; good "$C4"
rm -f "$S/gh.count"
out="$( (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" FAKE_GH_COUNT="$S/gh.count" FAKE_GH_503=1 RETRY_PAUSE=0 \
  RELEASE_DOCS_GATE_SH="$S/bin/fake-gate" GITHUB_REPOSITORY=acme/boss-man GITHUB_REPOSITORY_OWNER=acme \
  PUBLISH_IMAGES="boss-man-server boss-man-launcher" "$REPO_ROOT/scripts/release-pick.sh" pick 2>"$S/err") )" \
  || fail "a transient 503 on gh release list should be retried: $(cat "$S/err")"
[ "$(field "$out" sha)" = "$C4" ] || fail "pick after 503 retry should pick $C4, got: $out"
[ "$(cat "$S/gh.count")" = 2 ] || fail "expected 2 gh release list calls after one 503, got $(cat "$S/gh.count")"
rm -f "$S/gh.count"
if (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" FAKE_GH_COUNT="$S/gh.count" FAKE_GH_403=1 RETRY_PAUSE=0 \
  RELEASE_DOCS_GATE_SH="$S/bin/fake-gate" GITHUB_REPOSITORY=acme/boss-man GITHUB_REPOSITORY_OWNER=acme \
  PUBLISH_IMAGES="boss-man-server boss-man-launcher" "$REPO_ROOT/scripts/release-pick.sh" pick) >"$S/out" 2>"$S/err"; then
  fail "a 403 refusal on gh release list must fail"
fi
[ "$(cat "$S/gh.count")" = 1 ] || fail "a 403 refusal must not be retried, got $(cat "$S/gh.count") calls"
if (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" FAKE_DOCKER_503=1 RETRY_PAUSE=0 RETRY_TRIES=2 \
  RELEASE_DOCS_GATE_SH="$S/bin/fake-gate" GITHUB_REPOSITORY=acme/boss-man GITHUB_REPOSITORY_OWNER=acme \
  PUBLISH_IMAGES="boss-man-server boss-man-launcher" "$REPO_ROOT/scripts/release-pick.sh" pick) >"$S/out" 2>"$S/err"; then
  fail "a persistent registry 503 must fail loudly, not skip"
fi
grep -q "the registry kept failing" "$S/err" || fail "persistent registry 503 must explain the outage: $(cat "$S/err")"

# 15. BOS-4846: 25 December 2026. A commit fails check and web-browser; the next one touches nothing they test, so its CI run
# skips them and ends "success". It must not be released on the strength of that run. C2 is the last release here.
# shellcheck disable=SC2016 # GitHub lists a skipped matrix job by its literal name
skipped='{"jobs":{"changes":"success","check":"skipped","web-browser":"skipped","images (${{ matrix.arch }})":"skipped"}}'
broken='{"conclusion":"failure","jobs":{"changes":"success","check":"failure","web-browser":"failure","images (amd64)":"success"}}'
broken_main() { reset; good "$C2"; echo "$C2" >"$S/fake/target"; published "$C3"; published "$C4"; echo "$broken" >"$S/fake/ci/$C3"; echo "$skipped" >"$S/fake/ci/$C4"; }
broken_main; echo "$C1" >"$S/fake/target"
out="$(pick)"
[ "$(field "$out" sha)" = "$C2" ] || fail "a commit whose skipped tests last failed must be passed over, got: $out"
grep -q "main CI has not passed on it.*check ended in failure on ${C3:0:12}.*web-browser ended in failure" "$S/err" || fail "the failing jobs should be named: $(cat "$S/err")"
# Nothing else to release: a refusal (the run fails, so the CEO hears), naming the jobs, and not a quiet "nothing new".
broken_main
out="$(pick)"
case "$out" in refuse=*"${C4:0:12}"*"check ended in failure on ${C3:0:12}"*) ;; *) fail "a checked commit on top of a failing test must be refused with the job named, got: $out" ;; esac
[ "$(echo "$out" | wc -l)" = 1 ] || fail "the refusal is exactly one line, got: $out"
# The same when an older green commit has no docs check: the failing test is the reason given, not the missing docs check.
echo "$C1" >"$S/fake/target"; touch "$S/fake/uncovered/$C2"
case "$(pick)" in refuse=*"check ended in failure"*) ;; *) fail "the failing test must be the reason given" ;; esac
# A rehearsal passes it over too.
broken_main
[ "$(field "$(REHEARSAL=1 pick)" sha)" = "$C2" ] || fail "a rehearsal must pass the commit over as well"
# The skipped tests last passed: the commit is released.
broken_main; good "$C3"
out="$(pick)"
[ "$(field "$out" sha)" = "$C4" ] || fail "a commit whose skipped tests last passed should be released, got: $out ($(cat "$S/err"))"
# No real run of the tests anywhere: refused, saying so.
broken_main; for c in "$C1" "$C2" "$C3"; do echo "$skipped" >"$S/fake/ci/$c"; done
out="$(pick)"
case "$out" in refuse=*"no real run of check found"*) ;; *) fail "with no real run of the tests the commit must be refused, got: $out" ;; esac
# The nightly on the commit is still going and has already failed check: an older pass must not release it.
broken_main; good "$C3"; echo '{"event":"schedule","status":"in_progress","jobs":{"changes":"success","check":"failure","web-browser":null}}' >>"$S/fake/ci/$C4"
out="$(pick)"
[ "$(field "$out" sha)" != "$C4" ] || fail "a commit whose nightly has already failed a test must not be released, got: $out"
# The run before it is merely still going, and nothing failed: a skip that says what it waits for (a green run), not a refusal.
waits() { # <label>
  out="$(pick)"
  case "$out" in skip=*"${C4:0:12}"*"the CI run of ${C3:0:12} is"*) ;; *) fail "$1: should skip and name the run it waits for, got: $out" ;; esac
  [ "$(echo "$out" | wc -l)" = 1 ] || fail "$1: the skip is exactly one line, got: $out"
}
broken_main; echo '{"status":"in_progress"}' >"$S/fake/ci/$C3"
waits "earlier run still going"
# The same with a newer green commit whose docs are not checked: a missing docs check is not what holds the release.
reset; echo '{"status":"in_progress"}' >"$S/fake/ci/$C2"; echo "$skipped" >"$S/fake/ci/$C3"; published "$C3"; good "$C4"; touch "$S/fake/uncovered/$C4"
out="$(pick)"
case "$out" in skip=*"${C3:0:12}"*"the CI run of ${C2:0:12} is"*) ;; *) fail "a newer unchecked commit must not turn the wait into a refusal, got: $out" ;; esac
# The same with an older failure the unfinished run may clear, and with a failed nightly being re-run.
broken_main; echo '{"status":"in_progress"}' >"$S/fake/ci/$C3"; echo "$broken" >"$S/fake/ci/$C2"; echo "$C1" >"$S/fake/target"
waits "an older commit failed"
broken_main; echo "$skipped" >"$S/fake/ci/$C3"; echo '{"event":"schedule","status":"queued","attempt":2,"jobs":{}}' >>"$S/fake/ci/$C3"
waits "the failed nightly is being re-run"
# Something else can go meanwhile: it goes.
broken_main; echo '{"status":"in_progress"}' >"$S/fake/ci/$C3"; echo "$C1" >"$S/fake/target"
[ "$(field "$(pick)" sha)" = "$C2" ] || fail "an older checked commit that passed should still go while a newer one waits"
# GitHub's CI list can't be read: the run stops as an outage and never chooses an older commit.
broken_main
if (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" FAKE_CI_503=1 RETRY_PAUSE=0 RETRY_TRIES=2 \
  RELEASE_DOCS_GATE_SH="$S/bin/fake-gate" GITHUB_REPOSITORY=acme/boss-man GITHUB_REPOSITORY_OWNER=acme \
  PUBLISH_IMAGES="boss-man-server boss-man-launcher" "$REPO_ROOT/scripts/release-pick.sh" pick) >"$S/out" 2>"$S/err"; then
  fail "an unreadable CI list must stop the pick, got: $(cat "$S/out")"
fi
grep -q "could not read the CI runs of $C4" "$S/err" || fail "the outage should be explained: $(cat "$S/err")"
grep -q "try 1/2" "$S/err" || fail "a 503 on the CI list should be retried: $(cat "$S/err")"

# 16. BOS-5090 / BOS-5160: QA walked C3 and its record (or a docs-only commit) landed after it (C4 here). Both a real
# run and an unpressed rehearsal pick C3 when C3 can be released, even though C4 is covered and has images. When C3
# cannot be released, a real run refuses and never substitutes another commit, while a rehearsal falls back as usual.
reset; good "$C3"; good "$C4"
# shellcheck disable=SC2016 # "$1 $2" is for the fake script to expand
printf '#!/usr/bin/env bash\n[ "$1 $2" = "commit 0.1.0-beta.11" ] && echo %s\n' "$C3" >"$S/bin/fake-qa"; chmod +x "$S/bin/fake-qa"
qa_pick() { (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" RELEASE_DOCS_GATE_SH="$S/bin/fake-gate" RELEASE_QA_GATE_SH="$S/bin/fake-qa" \
  GITHUB_REPOSITORY=acme/boss-man GITHUB_REPOSITORY_OWNER=acme REHEARSAL="$1" PUBLISH_IMAGES="boss-man-server boss-man-launcher" "$REPO_ROOT/scripts/release-pick.sh" pick 2>"$S/err"); }
out="$(qa_pick 0)"
[ "$(field "$out" sha)" = "$C3" ] || fail "a real run should take the commit QA passed, got: $out"
out="$(qa_pick 1)"
[ "$(field "$out" sha)" = "$C3" ] || fail "a rehearsal should take the commit QA passed when it can be released, got: $out"
# A passed commit that lacks an image: a real run refuses (never swaps), while a rehearsal falls back to C4.
rm "$S/fake/img/boss-man-server_$(tagof "$C3")"
out="$(qa_pick 0)"
[ -z "$(field "$out" sha)" ] || fail "no other commit may stand in for the one QA passed, got: $out"
case "$out" in refuse=*"QA passed ${C3:0:12}"*"images are not all published"*) ;; *) fail "a passed commit that cannot go fails the run and says why, got: $out" ;; esac
out="$(qa_pick 1)"
[ "$(field "$out" sha)" = "$C4" ] || fail "a rehearsal should fall back to C4 when the passed commit lacks images, got: $out"
# A passed commit whose CI failed: a rehearsal falls back to C4, while a real run still refuses.
reset; good "$C4"; published "$C3"; echo "$broken" >"$S/fake/ci/$C3"
out="$(qa_pick 1)"
[ "$(field "$out" sha)" = "$C4" ] || fail "a rehearsal should fall back to C4 when the passed commit failed CI, got: $out"
case "$(qa_pick 0)" in refuse=*"QA passed ${C3:0:12}"*"main CI has not passed"*) ;; *) fail "a real run must still refuse a passed commit with failed CI" ;; esac
# A registry outage while checking the passed commit still stops a rehearsal loudly rather than silently falling back.
reset; good "$C3"; good "$C4"
if (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" FAKE_DOCKER_503=1 RETRY_PAUSE=0 RETRY_TRIES=2 \
  RELEASE_DOCS_GATE_SH="$S/bin/fake-gate" RELEASE_QA_GATE_SH="$S/bin/fake-qa" GITHUB_REPOSITORY=acme/boss-man GITHUB_REPOSITORY_OWNER=acme \
  REHEARSAL=1 PUBLISH_IMAGES="boss-man-server boss-man-launcher" "$REPO_ROOT/scripts/release-pick.sh" pick) >"$S/out" 2>"$S/err"; then
  fail "a registry outage on the passed commit must stop a rehearsal loudly"
fi
grep -q "the registry kept failing" "$S/err" || fail "registry outage on passed commit should explain the outage: $(cat "$S/err")"
# A passed commit with no docs check covering it: a rehearsal falls back to C4 (covered, or uncovered if nothing is).
reset; good "$C3"; good "$C4"; touch "$S/fake/uncovered/$C3"
out="$(qa_pick 1)"
[ "$(field "$out" sha)" = "$C4" ] || fail "a rehearsal should fall back to C4 when no docs check covers the passed commit, got: $out"
touch "$S/fake/uncovered/$C4"
out="$(qa_pick 1)"
[ "$(field "$out" sha)" = "$C4" ] || fail "a rehearsal should still fall back to the newest uncovered commit, got: $out"
# Nothing can be rehearsed at all: a rehearsal skips as usual rather than emitting a QA-pass refusal.
reset; touch "$S/fake/uncovered/$C3"
out="$(qa_pick 1)"
case "$out" in skip=*) ;; *) fail "a rehearsal with no releasable commit should skip as usual, got: $out" ;; esac
# No QA pass for this version: both rehearsal and real run pick the newest covered commit as today.
reset; good "$C3"; good "$C4"
# shellcheck disable=SC2016 # "$1 $2" is for the fake script to expand
printf '#!/usr/bin/env bash\n[ "$1 $2" = "commit 0.1.0-beta.10" ] && echo %s\n' "$C3" >"$S/bin/fake-qa"; chmod +x "$S/bin/fake-qa"
[ "$(field "$(qa_pick 1)" sha)" = "$C4" ] || fail "with no QA pass for this version a rehearsal should pick the newest commit"
[ "$(field "$(qa_pick 0)" sha)" = "$C4" ] || fail "with no QA pass for this version a real run should pick the newest commit"

# 17. BOS-5090 / BOS-5160, with the real docs and QA gates: QA walks X17, its pass lands, then a newer docs check is
# recorded. Both the weekly run and an unpressed rehearsal still pick X17. When the walked commit cannot be released
# (uncovered, or behind a workflow change), a real run refuses with advice about it while a rehearsal falls back.
G17="$S/repo17"; mkdir -p "$G17/apps/server/src" "$G17/docs/qa-passes"
git -C "$G17" init -q -b main
git -C "$G17" config user.email t@example.com; git -C "$G17" config user.name t
c17() { git -C "$G17" add -A; git -C "$G17" commit -qm "$@"; git -C "$G17" rev-parse HEAD; }
log17() { printf "# What's new\n\n<!-- Docs checked up to %s -->\n\n## 8 January 2026\n\n- New line.\n\n## 1 January 2026\n\n- Old line.\n" "$1" >"$G17/CHANGELOG.md"; }
pass17() { { printf 'Version: 0.1.0-beta.11\nCommit: %s\n\n' "$1"; for step in install first-run add-subscription task update screens; do echo "- [pass] $step"; done; } >"$G17/docs/qa-passes/0.1.0-beta.11.md"; }
pick17() { (cd "$G17" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" GITHUB_REPOSITORY=acme/boss-man GITHUB_REPOSITORY_OWNER=acme \
  REHEARSAL="${1:-0}" PUBLISH_IMAGES="boss-man-server boss-man-launcher" "$REPO_ROOT/scripts/release-pick.sh" pick 2>"$S/err"); }
echo one >"$G17/apps/server/src/a.ts"; printf "# What's new\n\n## 1 January 2026\n\n- Old line.\n" >"$G17/CHANGELOG.md"
R17="$(c17 "the last release")"
echo two >"$G17/apps/server/src/a.ts"; C17="$(c17 "code")"
log17 "$C17"; X17="$(c17 "docs checked: the commit QA walks")"
pass17 "$X17"; P17="$(c17 "QA's pass" --author="Test - QA <t@example.com>")"
echo three >"$G17/apps/server/src/a.ts"; D17="$(c17 "code after the walk")"
log17 "$D17"; L17="$(c17 "a newer docs check")"
git -C "$G17" update-ref refs/remotes/origin/main "$L17"
reset; echo "$R17" >"$S/fake/target"; for c in "$X17" "$P17" "$D17" "$L17"; do good "$c"; done
out="$(pick17 0)"
[ "$(field "$out" sha)" = "$X17" ] || fail "a newer docs check must not take the walked commit away, got: $out ($(cat "$S/err"))"
out="$(pick17 1)"
[ "$(field "$out" sha)" = "$X17" ] || fail "a rehearsal must also pick the walked commit over a newer covered commit, got: $out ($(cat "$S/err"))"
# QA walked the code commit after the walk instead, and the line on main names neither it nor anything it holds after C17.
log17 "$C17"; pass17 "$D17"; L18="$(c17 "QA's pass for an unchecked commit" --author="Test - QA <t@example.com>")"
git -C "$G17" update-ref refs/remotes/origin/main "$L18"
out="$(pick17 0)"
case "$out" in refuse=*"QA passed ${D17:0:12}"*"compare the docs with that commit itself"*) ;; *) fail "an unchecked walked commit needs its own check, got: $out ($(cat "$S/err"))" ;; esac
[ "$(echo "$out" | wc -l)" = 1 ] || fail "the refusal is exactly one line, got: $out"
out="$(pick17 1)"
[ "$(field "$out" sha)" = "$P17" ] || fail "a rehearsal should fall back to the newest covered commit when QA's commit is uncovered, got: $out ($(cat "$S/err"))"
mkdir -p "$G17/.github/workflows"; echo "on: push" >"$G17/.github/workflows/release.yml"; W17="$(c17 "workflow change")"
git -C "$G17" update-ref refs/remotes/origin/main "$W17"
good "$W17"
out="$(pick17 0)"
case "$out" in refuse=*"workflow files changed after it"*"QA must walk a newer commit"*) ;; *) fail "a walked commit behind a workflow change needs a new walk, got: $out" ;; esac
out="$(pick17 1)"
[ "$(field "$out" sha)" = "$W17" ] || fail "a rehearsal should fall back to W17 when QA's commit is behind a workflow change, got: $out ($(cat "$S/err"))"
# Even when the passed commit IS covered by its earlier docs check (X17), a workflow change after it makes a rehearsal fall back.
pass17 "$X17"; P18="$(c17 "QA's pass for covered commit behind workflow change" --author="Test - QA <t@example.com>")"
git -C "$G17" update-ref refs/remotes/origin/main "$P18"
out="$(pick17 1)"
[ "$(field "$out" sha)" = "$W17" ] || fail "a rehearsal should fall back to W17 when a covered passed commit is behind a workflow change, got: $out ($(cat "$S/err"))"
grep -q "workflow files changed after it" "$S/err" || fail "the workflow-change fallback reason should be logged: $(cat "$S/err")"

echo "release-pick.test.sh: ok"
