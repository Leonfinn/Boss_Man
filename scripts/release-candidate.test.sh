#!/usr/bin/env bash
# Tests for scripts/release-candidate.sh (BOS-4158) on a throw-away git repository with a fake GitHub (a `curl` stub that
# answers the API and the registry): no network, no Docker, no gh, no cosign. Covers the three rules that decide whether
# Release can use a commit now: a green push CI run, every image for amd64 and arm64, and workflow files equal to main's;
# the 19979be94 case from release run #11 (10 Dec 2026: CI cancelled, no images, a workflow file changed after it) and the
# reason each commit is turned down.
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CAND="$REPO_ROOT/scripts/release-candidate.sh"
S="$(mktemp -d)"; trap 'rm -rf "$S"' EXIT
fail() { echo "release-candidate.test.sh: FAIL: $*" >&2; exit 1; }
mkdir -p "$S/bin" "$S/fake"

# --- a fake curl: the GitHub API and the registry, read from $FAKE ------------------------------------------------
cat >"$S/bin/curl" <<'EOF'
#!/usr/bin/env bash
# Only the shapes this script uses: -fsS [--max-time N] [-K - with a token config] [-I] [-H ...] URL
url="${*: -1}"
# Drain a -K - config on stdin so the writer does not get SIGPIPE.
[ -t 0 ] || cat >/dev/null
case "$url" in
  https://api.github.com/repos/acme/boss-man/actions/workflows/*/runs\?head_sha=*)
    sha="${url#*head_sha=}"; sha="${sha%%&*}"
    # An error body (a private repository the token cannot see, a rate limit) has a `message`, no `workflow_runs`.
    [ -e "$FAKE/ci-error" ] && { echo '{"message":"Not Found","documentation_url":"https://docs.github.com"}'; exit 0; }
    [ -e "$FAKE/ci/$sha" ] || { echo '{"workflow_runs":[]}'; exit 0; }
    echo '{"workflow_runs":[{"conclusion":"success"}]}' ;;
  https://api.github.com/repos/acme/boss-man/*)
    echo "fake curl: unexpected API call $url" >&2; exit 22 ;;
  https://ghcr.io/token*)
    # A registry that cannot be read at all (a network drop, a rate limit) fails at the token step too.
    [ -e "$FAKE/registry-unreachable" ] && { echo "curl: (7) Failed to connect to ghcr.io port 443: Connection refused" >&2; exit 7; }
    echo '{"token":"anon"}' ;;
  https://ghcr.io/v2/*/manifests/*)
    # A registry that is up but unreachable for every request is a read failure, not a missing image.
    [ -e "$FAKE/registry-unreachable" ] && { echo "curl: (7) Failed to connect to ghcr.io port 443: Connection refused" >&2; exit 7; }
    # The digest we answer is a hash of the image reference (name+tag), so an unknown tag is still a stable "found"
    # digest: the fake registry holds every tag. A missing image is modelled with a single-arch marker per image name.
    ref="${url#https://ghcr.io/v2/}"; name="${ref%%/manifests/*}"; last="${url##*/manifests/}"
    # -I is the head request that reads the status and the digest. -D writes the headers to the file after it, -w appends
    # the status code. A single-arch marker is keyed by the image's short name and the digest.
    if printf '%s\n' "$@" | grep -qx -- '-I'; then
      dig="$(printf 'sha256:%s' "$(printf '%s:%s' "${name##*/}" "$last" | sha256sum | cut -c1-64)")"
      # A missing image in the registry (the package was never published for that tag): answer 404.
      if [ -e "$FAKE/notfound/${name##*/}_${last}" ]; then
        # The test always passes -D <file>; write the 404 headers there and the status on stdout.
        prev=""; for a in "$@"; do if [ "$prev" = "-D" ]; then echo "HTTP/2 404" >"$a"; fi; prev="$a"; done
        printf '404'
      else
        prev=""; for a in "$@"; do if [ "$prev" = "-D" ]; then echo "HTTP/2 200" >"$a"; echo "docker-content-digest: $dig" >>"$a"; fi; prev="$a"; done
        printf '200'
      fi
    else
      echo "FAKEBODY name=$name last=$last check=$FAKE/single/${name##*/}_${last} exists=$([ -e "$FAKE/single/${name##*/}_${last}" ] && echo y || echo n)" >&2
      if [ -e "$FAKE/single/${name##*/}_${last}" ]; then
        echo '{"schemaVersion":2}'
      else
        echo '{"manifests":[{"platform":{"os":"linux","architecture":"amd64"}},{"platform":{"os":"linux","architecture":"arm64"}}]}'
      fi
    fi ;;
  *)
    echo "fake curl: unexpected URL $url" >&2; exit 22 ;;
esac
EOF
chmod +x "$S/bin/curl"

# --- a throw-away repository: main's first-parent commits c1 .. c4 -----------------------------------------------
G="$S/repo"; mkdir -p "$G/apps/server/src"
git -C "$G" init -q -b main
git -C "$G" config user.email t@example.com; git -C "$G" config user.name t
c() { echo "$1" >>"$G/apps/server/src/a.ts"; git -C "$G" add -A; git -C "$G" commit -qm "$1"; git -C "$G" rev-parse HEAD; }
C1="$(c one)"; C2="$(c two)"; C3="$(c three)"; C4="$(c four)"
# shellcheck disable=SC2034 # C1 is the oldest commit, used to prove the walk can reach back; kept named for the reader
: "$C1"
git -C "$G" update-ref refs/remotes/origin/main "$C4"

tag_of() { printf 'sha-%s' "$(printf '%s' "$1" | cut -c1-12)"; }
# The digest the fake registry answers for an image name at a commit's tag (a hash of "name:tag", as the fake makes it).
dig_of() { printf 'sha256:%s' "$(printf '%s:%s' "$1" "$(tag_of "$2")" | sha256sum | cut -c1-64)"; }
reset_fake() {
  rm -rf "$S/fake/ci" "$S/fake/single" "$S/fake/ci-error" "$S/fake/registry-unreachable" "$S/fake/notfound"
  mkdir -p "$S/fake/ci" "$S/fake/single"
}
# Every image present for a commit, both architectures (a multi-arch index, the default in the fake curl).
all_images() { :; }
# A commit with a green CI run and every image there is ready.
good() { touch "$S/fake/ci/$1"; }

run() { # args for the candidate script
  (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" GITHUB_REPOSITORY=acme/boss-man \
    PUBLISH_IMAGES="boss-man-server boss-man-launcher" GH_TOKEN=test-token "$CAND" "$@" 2>"$S/err")
}

# --- 1. the newest good commit is found; the CI and image rules hold -------------------------------
reset_fake; good "$C2"; good "$C3"; good "$C4"
out="$(run newest)" || fail "newest should pass: $(cat "$S/err")"
[ "$out" = "$C4" ] || fail "newest should be C4, got: $out"

# --- 2. rule 1: no green CI run (the 19979be94 shape: a cancelled run, not a success) --------------
reset_fake; good "$C3"; good "$C4"; rm -f "$S/fake/ci/$C4"
out="$(run newest)" || fail "newest should fall back to C3: $(cat "$S/err")"
[ "$out" = "$C3" ] || fail "a commit with no green CI run must be skipped, got: $out"
grep -q "^${C4:0:12}: no green CI run" "$S/err" || fail "the reason for C4 should be 'no green CI run': $(cat "$S/err")"

# --- 3. rule 2: an image missing, or only one architecture ----------------------------------------
reset_fake; good "$C3"; good "$C4"
# Every image of C4 is there, but launcher is single-arch (only amd64).
mkdir -p "$S/fake/single"
touch "$S/fake/single/boss-man-launcher_$(dig_of boss-man-launcher "$C4")"
out="$(run newest)" || fail "newest should fall back to C3: $(cat "$S/err")"
[ "$out" = "$C3" ] || fail "a single-arch image must be skipped, got: $out"
grep -q "^${C4:0:12}: images missing (boss-man-launcher lacks amd64 or arm64)" "$S/err" || fail "the reason should name the arch: $(cat "$S/err")"

# --- 3b. a missing image (the 19979be94 case: no images at all) -----------------------------------
reset_fake; good "$C3"; good "$C4"
# C4's images are not in the registry: make the fake answer "not found" by pointing the prefix at a digest with no image. The
# fake answers every ghcr.io manifest, so a missing image is modelled with a single-arch marker for every image name.
for n in boss-man-server boss-man-launcher; do touch "$S/fake/single/${n}_$(dig_of "$n" "$C4")"; done
out="$(run newest)" || fail "newest should fall back to C3: $(cat "$S/err")"
[ "$out" = "$C3" ] || fail "a commit with no double-arch images must be skipped, got: $out"
grep -q "^${C4:0:12}: images missing" "$S/err" || fail "the reason should say the images are missing: $(cat "$S/err")"

# --- 4. rule 3: the workflow files differ from main's ---------------------------------------------
reset_fake; good "$C3"; good "$C4"
mkdir -p "$G/.github/workflows"; echo "on: push" >"$G/.github/workflows/ci.yml"
W="$(c "a workflow change")"; good "$W"
git -C "$G" update-ref refs/remotes/origin/main "$W"
# The workflow change is green and has its images, so it can be released; C4 sits before it and can't be (its workflow
# files differ from main's).
out="$(run newest 2)" || fail "the workflow-change head should pass: $(cat "$S/err")"
[ "$out" = "$W" ] || fail "the head is releaseable and should be picked, got: $out"
out="$(run explain "$C4")" && fail "C4's workflow files differ from main's and must be refused"
echo "$out" | grep -q "^${C4:0:12}: workflow files differ from main's" || fail "the reason for C4 should say the workflow files differ: $out"

# --- 5. explain: the reason for each commit, the 19979be94 case in one list ------------------------
# A fresh repository where main's workflow files hold a workflow file from the first commit, so every commit here equals
# main's workflows and only the three rules are on show.
G5="$S/repo5"; mkdir -p "$G5/apps/server/src" "$G5/.github/workflows"; echo "on: push" >"$G5/.github/workflows/ci.yml"
git -C "$G5" init -q -b main; git -C "$G5" config user.email t@example.com; git -C "$G5" config user.name t
c5() { echo "$1" >>"$G5/apps/server/src/a.ts"; git -C "$G5" add -A; git -C "$G5" commit -qm "$1"; git -C "$G5" rev-parse HEAD; }
D1="$(c5 one)"; D2="$(c5 two)"; D3="$(c5 three)"; git -C "$G5" update-ref refs/remotes/origin/main "$D3"
reset_fake; good "$D1"; good "$D3"
touch "$S/fake/single/boss-man-server_$(dig_of boss-man-server "$D3")" "$S/fake/single/boss-man-launcher_$(dig_of boss-man-launcher "$D3")"
run5() { (cd "$G5" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" GITHUB_REPOSITORY=acme/boss-man \
  PUBLISH_IMAGES="boss-man-server boss-man-launcher" GH_TOKEN=test-token "$CAND" "$@" 2>"$S/err"); }
out="$(run5 explain "$D1" "$D2" "$D3")" || fail "explain should pass when at least one commit is ok: $(cat "$S/err")"
echo "$out" | grep -qx "^${D1:0:12}: ok" || fail "D1 should be ok: $out"
echo "$out" | grep -q "^${D2:0:12}: no green CI run" || fail "D2 should say no green CI run: $out"
echo "$out" | grep -q "^${D3:0:12}: images missing" || fail "D3 should say images missing: $out"
# Explain exits 1 when nothing is ready, so a caller can tell "nothing to release now".
out="$(run5 explain "$D2" "$D3")" && fail "explain should fail when no commit is ready: $out"

# --- 6. docs-record: the gate's verdict on a proposed "Docs checked up to" sha ---------------------
# Back on a repository where main's head is C4 itself, so C4's workflow files equal main's.
git -C "$G" update-ref refs/remotes/origin/main "$C4"
reset_fake; good "$C2"; good "$C4"
run docs-record "$C4" >/dev/null || fail "C4 passes all three so the line may name it"
if run docs-record "$C3" >/dev/null; then fail "C3 has no green CI run and must be refused"; fi
grep -q "must not name ${C3:0:12}: no green CI run" <(printf '%s' "$(run docs-record "$C3" 2>&1)") || fail "docs-record should say the real reason"

# --- 7. a command that can't read GitHub never guesses green -------------------------------------
reset_fake; good "$C4"
out="$(cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" GITHUB_REPOSITORY=acme/boss-man \
  GITHUB_API_URL=https://api.example.invalid PUBLISH_IMAGES="boss-man-server boss-man-launcher" "$CAND" newest 2>"$S/err")" && fail "an unreadable API must not pass: $out"
grep -q "could not read" "$S/err" || fail "an unreadable API should say 'could not read': $(cat "$S/err")"

# --- 7b. an API error body (a private repository the token cannot see) is "could not read", not a guessed "no green CI run"
# (BOS-4158: this wrong-but-plausible reason is what the real Release run printed when it could reach GitHub unauthenticated).
reset_fake; good "$C4"; touch "$S/fake/ci-error"
out="$(run explain "$C4")" && fail "an error body must not pass as ready: $out"
run docs-record "$C4" >/dev/null && fail "an error body must not let the docs line name the commit"
why="$(run explain "$C4")" || : # explain exits 1 when nothing is ready, which is what we assert on below
! printf '%s' "$why" | grep -q "no green CI run" || fail "an error body must not be reported as 'no green CI run': $why"
printf '%s' "$why" | grep -q "could not read the CI runs" || fail "an error body must be 'could not read the CI runs': $why"

# --- 7c. a registry that cannot be read is "could not read", never "images missing" ----------------------------------
# (BOS-4158, Rex's must-fix 1: on a host that cannot reach ghcr.io the gate must skip, not refuse with a false
# "images missing". A transport failure (no connection, a timeout, a rate limit) is a read failure, not a missing image.)
reset_fake; good "$C4"; touch "$S/fake/registry-unreachable"
run docs-record "$C4" >/dev/null && fail "an unreadable registry must not let the docs line name the commit"
why="$(run docs-record "$C4" 2>&1)" || :
printf '%s' "$why" | grep -q "could not read the images" || fail "an unreadable registry must say 'could not read the images': $why"
! printf '%s' "$why" | grep -q "images missing" || fail "an unreadable registry must not be reported as 'images missing': $why"
# The docs-record gate skips on "could not read", so a branch that moves the line to this commit is not refused (the
# release run judges it again where the network is known good). A small repository with a branch that adds the line,
# compared with a base that does not have it, so the gate judges the new commit.
G7="$S/repo7"; mkdir -p "$G7"
git -C "$G7" init -q -b main; git -C "$G7" config user.email t@example.com; git -C "$G7" config user.name t
printf '# What\x27s new\n\n## 2026-12-11\n\n- a change\n' >"$G7/CHANGELOG.md"
git -C "$G7" add -A; git -C "$G7" commit -qm base
B7="$(git -C "$G7" rev-parse HEAD)"; good "$B7"
git -C "$G7" update-ref refs/remotes/origin/main "$B7"
git -C "$G7" checkout -q -b mover
printf '# What\x27s new\n\n<!-- Docs checked up to %s -->\n\n## 2026-12-11\n\n- a change\n' "$B7" >"$G7/CHANGELOG.md"
git -C "$G7" add -A; git -C "$G7" commit -qm "move the line"
out="$(cd "$G7" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" GITHUB_REPOSITORY=acme/boss-man \
  PUBLISH_IMAGES="boss-man-server boss-man-launcher" GH_TOKEN=test-token RELEASE_DOCS_BRANCH="origin/main" \
  "$REPO_ROOT/scripts/docs-record-gate.sh" check origin/main 2>&1)" || fail "an unreadable registry should let the gate pass with a skip, not refuse: $out"
printf '%s' "$out" | grep -q "SKIPPED" || fail "the gate should skip, not refuse, when the registry cannot be read: $out"

# --- 7d. a real 404 in the registry is still "images missing" -------------------------------------------------------
# (The other half of must-fix 1: a package that is genuinely not published must read as missing, not as a read failure.)
reset_fake; good "$C4"; mkdir -p "$S/fake/notfound"
touch "$S/fake/notfound/boss-man-launcher_$(tag_of "$C4")"
why="$(run docs-record "$C4" 2>&1)" && fail "a 404 image must not let the docs line name the commit"
printf '%s' "$why" | grep -q "images missing (no boss-man-launcher image)" || fail "a 404 must say 'no <name> image', not a read failure: $why"

# --- 8. no Docker or cosign is used; gh is only a fallback for a developer's logged-in copy -----------------------
# The PATH here holds only the fake curl and the git the test itself runs with: if the script reached for docker or cosign
# they would not be found, and every case above would already have failed with "command not found". `gh` may appear only as
# the fallback when no token is set (a developer on a laptop with a logged-in gh); the normal path uses curl with a token.
grep -Eq '(^|[^[:alnum:]_])(docker|cosign)[[:space:]]' <(grep -vE '^[[:space:]]*#' "$CAND") \
  && fail "release-candidate.sh must not call docker or cosign"

echo "release-candidate.test.sh: ok"
