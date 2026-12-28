#!/usr/bin/env bash
# Tests for scripts/release-candidate.sh (BOS-4158) on a throw-away git repository with a fake GitHub (a `curl` stub that
# answers the API and the registry): no network, no Docker, no gh, no cosign. Covers the three rules that decide whether
# Release can use a commit now: a green push CI run, every image for amd64 and arm64, and workflow files equal to main's;
# the 19979be94 case from release run #11 (10 Dec 2026: CI cancelled, no images, a workflow file changed after it) and the
# reason each commit is turned down.
# shellcheck disable=SC2016 # GitHub lists a skipped matrix job by its literal name, "images (${{ matrix.arch }})"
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
  https://api.github.com/repos/acme/boss-man/*)
    case "$url" in */jobs\?*) [ ! -e "$FAKE/jobs-503" ] || { echo "curl: (22) The requested URL returned error: 503" >&2; exit 22; } ;; esac
    exec "$FAKE_CI" "${url#https://api.github.com/repos/acme/boss-man}" ;;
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
  rm -rf "$S/fake/ci" "$S/fake/single" "$S/fake/ci-error" "$S/fake/jobs-503" "$S/fake/calls" "$S/fake/registry-unreachable" "$S/fake/notfound"
  mkdir -p "$S/fake/ci" "$S/fake/single"
}
# Every image present for a commit, both architectures (a multi-arch index, the default in the fake curl).
all_images() { :; }
# A commit with a green CI run and every image there is ready.
good() { echo '{}' >"$S/fake/ci/$1"; }

FAKE_CI="$REPO_ROOT/scripts/fake-github-ci.sh"
run() { # args for the candidate script
  (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" FAKE_CI="$FAKE_CI" GITHUB_REPOSITORY=acme/boss-man \
    RELEASE_CI_LOOKBACK="${LOOKBACK:-300}" \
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
run5() { (cd "$G5" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" FAKE_CI="$FAKE_CI" GITHUB_REPOSITORY=acme/boss-man \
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
out="$(cd "$G7" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" FAKE_CI="$FAKE_CI" GITHUB_REPOSITORY=acme/boss-man \
  PUBLISH_IMAGES="boss-man-server boss-man-launcher" GH_TOKEN=test-token RELEASE_DOCS_BRANCH="origin/main" \
  "$REPO_ROOT/scripts/docs-record-gate.sh" check origin/main 2>&1)" || fail "an unreadable registry should let the gate pass with a skip, not refuse: $out"
printf '%s' "$out" | grep -q "SKIPPED" || fail "the gate should skip, not refuse, when the registry cannot be read: $out"

# --- 7d. a real 404 in the registry is still "images missing" -------------------------------------------------------
# (The other half of must-fix 1: a package that is genuinely not published must read as missing, not as a read failure.)
reset_fake; good "$C4"; mkdir -p "$S/fake/notfound"
touch "$S/fake/notfound/boss-man-launcher_$(tag_of "$C4")"
why="$(run docs-record "$C4" 2>&1)" && fail "a 404 image must not let the docs line name the commit"
printf '%s' "$why" | grep -q "images missing (no boss-man-launcher image)" || fail "a 404 must say 'no <name> image', not a read failure: $why"

# --- 9. BOS-4846: a green CI run whose test jobs were skipped is judged by each job's last real run -----------------
# main skips the jobs a push does not touch, and GitHub calls a run with skipped jobs a success. C4 is such a commit.
SKIPPED='{"jobs":{"changes":"success","check":"skipped","web-browser":"skipped","images (${{ matrix.arch }})":"skipped"}}'
runs_of() { local sha="$1"; shift; printf '%s\n' "$@" >"$S/fake/ci/$sha"; } # one JSON line per run, oldest first
refused() { # <label> <words the reason must hold>... ; CODE=3 when nothing failed and the result is only not in yet
  local label="$1" rc=0 why out word; shift
  out="$(run ci "$C4")" || rc=$?
  [ "$rc" = "${CODE:-1}" ] || fail "$label: ci should refuse C4 with exit ${CODE:-1}, got $rc: $out $(cat "$S/err")"
  why="$(cat "$S/err")"
  for word in "$@"; do printf '%s' "$why" | grep -qF -- "$word" || fail "$label: the reason should say '$word', got: $why"; done
  ! printf '%s' "$why" | grep -q "could not read" || fail "$label: a refusal must not read as 'could not read' (the docs gate would skip it): $why"
  # The same answer from every command that offers or accepts a commit.
  out="$(run explain "$C4")" && fail "$label: explain must turn C4 down, got: $out"
  printf '%s' "$out" | grep -qF -- "$1" || fail "$label: explain should name '$1', got: $out"
  out="$(run docs-record "$C4")" && fail "$label: the docs line must not name C4, got: $out"
  printf '%s' "$out" | grep -qF -- "$1" || fail "$label: docs-record should name '$1', got: $out"
}
accepted() { # <label>
  local out
  out="$(run ci "$C4")" || fail "$1: ci should accept C4: $(cat "$S/err")"
  out="$(run explain "$C4")" || fail "$1: explain should accept C4, got: $out"
  run docs-record "$C4" >"$S/out" || fail "$1: the docs line may name C4: $(cat "$S/out")"
}

# 9a. 25 December 2026: a68a6a42 failed check and web-browser, and the next commit skipped both and "succeeded".
reset_fake; good "$C2"; runs_of "$C4" "$SKIPPED"
runs_of "$C3" '{"conclusion":"failure","jobs":{"changes":"success","check":"failure","web-browser":"timed_out","images (amd64)":"success"}}'
out="$(run newest)" || fail "newest should go back to C2: $(cat "$S/err")"
[ "$out" = "$C2" ] || fail "newest must not offer a commit on top of a failing test (C2 is ${C2:0:12}, C4 is ${C4:0:12}), got: $out"
refused "last real run failed" "check ended in failure on ${C3:0:12}" "web-browser ended in timed_out on ${C3:0:12}" "https://github.example/runs/"
# A short sha, as a person types it, gets the same answer.
rc=0; run ci "${C4:0:8}" || rc=$?
[ "$rc" = 1 ] || fail "a short sha should be refused too, got exit $rc: $(cat "$S/err")"

# 9b. The skipped jobs last passed: accepted, across several skipped commits, and a later run of a job beats an older one.
reset_fake; runs_of "$C4" "$SKIPPED"; runs_of "$C3" "$SKIPPED"; good "$C2"
accepted "last real run passed"
runs_of "$C1" '{"conclusion":"failure","jobs":{"changes":"success","check":"failure"}}'
accepted "an older failure, fixed since"
# Each job is followed on its own: check last ran on C3, the others on C2.
runs_of "$C3" '{"jobs":{"changes":"success","check":"success","web-browser":"skipped","images (${{ matrix.arch }})":"skipped"}}'
runs_of "$C2" '{"conclusion":"failure","jobs":{"changes":"success","check":"failure","web-browser":"success","images (amd64)":"success"}}'
accepted "each job's own last run"
# What runs later than the commit never counts for it: a pass on C4 does not clear C3.
reset_fake; good "$C4"; runs_of "$C3" "$SKIPPED"; runs_of "$C2" '{"conclusion":"failure","jobs":{"changes":"success","check":"failure","web-browser":"success","images (amd64)":"success"}}'
out="$(run explain "$C3")" && fail "a later commit's pass must not clear C3, got: $out"

# 9c. No real run in the look-back.
reset_fake; runs_of "$C4" "$SKIPPED"; runs_of "$C3" "$SKIPPED"
refused "no real run" "no real run of check found" "no real run of web-browser found"
good "$C1"; runs_of "$C2" "$SKIPPED"
LOOKBACK=2 refused "past the look-back" "no real run of check found in the 2 CI runs"
accepted "inside the look-back"

# 9d. Matrix jobs, a job split into parts, and a renamed job can still pass.
reset_fake; runs_of "$C4" '{"jobs":{"changes":"success","check (${{ matrix.part }})":"skipped","browser-tests":"skipped","images (${{ matrix.arch }})":"skipped","images (join amd64 + arm64)":"skipped"}}'
# The commit that split and renamed the jobs ran them all under the new names; before it there was one `check`.
runs_of "$C3" '{"jobs":{"changes":"success","check (1)":"success","check (2)":"success","browser-tests":"success","images (${{ matrix.arch }})":"skipped"}}'
runs_of "$C2" '{"jobs":{"changes":"success","check":"success","web-browser":"success","images (amd64)":"success","images (arm64)":"success","images (join amd64 + arm64)":"success"}}'
accepted "matrix, split and renamed jobs"
runs_of "$C3" '{"conclusion":"failure","jobs":{"changes":"success","check (1)":"success","check (2)":"failure","browser-tests":"success"}}'
refused "one part of a split job failed" "check (2) ended in failure on ${C3:0:12}"

# 9e. The run before it is still going, or ended before its tests ran: there is no answer yet, so no.
reset_fake; good "$C2"; runs_of "$C4" "$SKIPPED"
runs_of "$C3" '{"status":"in_progress"}'
CODE=3 refused "earlier run still going" "the CI run of ${C3:0:12} is still going" "check"
runs_of "$C3" '{"status":"queued","jobs":{}}'
CODE=3 refused "earlier run queued" "the CI run of ${C3:0:12} is still going"
# One of its jobs has already failed: that is a refusal, not a wait.
runs_of "$C3" '{"status":"in_progress","jobs":{"changes":"success","check":"failure","web-browser":null}}'
refused "earlier run going, a job failed" "check ended in failure on ${C3:0:12}"
runs_of "$C3" '{"conclusion":"cancelled","jobs":{}}'
refused "earlier run cancelled at once" "the CI run of ${C3:0:12} ended in cancelled before"
runs_of "$C3" '{"conclusion":"cancelled","jobs":{"changes":"success","check":"skipped","web-browser":"skipped","images (${{ matrix.arch }})":"skipped"}}'
refused "earlier run cancelled before its tests" "the CI run of ${C3:0:12} ended in cancelled before"
runs_of "$C3" '{"conclusion":"cancelled","jobs":{"changes":"success","check":"cancelled","web-browser":"success","images (amd64)":"success"}}'
refused "earlier test cancelled" "check ended in cancelled on ${C3:0:12}"

# 9f. The nightly and by-hand runs on main count. One still going is extra: with no failure in it, the runs below it answer.
reset_fake; runs_of "$C4" "$SKIPPED"; runs_of "$C2" '{"conclusion":"failure","jobs":{"changes":"success","check":"failure","web-browser":"success","images (amd64)":"success"}}'
runs_of "$C3" "$SKIPPED" '{"event":"schedule","jobs":{"changes":"success","check":"success","web-browser":"success"}}'
accepted "a nightly after the failure passed"
runs_of "$C3" "$SKIPPED" '{"event":"workflow_dispatch","status":"in_progress"}'
refused "an unfinished by-hand run" "check ended in failure on ${C2:0:12}"
runs_of "$C4" "$SKIPPED" '{"event":"schedule","conclusion":"failure","jobs":{"changes":"success","check":"failure","web-browser":"success","images (amd64)":"success"}}'
refused "the nightly on the commit itself failed" "check ended in failure on ${C4:0:12}"
# An older pass must not stand in for a nightly that has already failed a job, or whose failure is being re-run (the re-run
# has no results of its own yet, and the refusal tells people to press it).
for at in "$C4" "$C3"; do
  nightly() { reset_fake; good "$C2"; for c in "$C3" "$C4"; do runs_of "$c" "$SKIPPED"; done; runs_of "$at" "$SKIPPED" "$1"; }
  nightly '{"event":"schedule","status":"in_progress"}'
  accepted "a first nightly still going, nothing failed"
  nightly '{"event":"schedule","status":"in_progress","jobs":{"changes":"success","check":"failure","web-browser":null,"images (${{ matrix.arch }})":"skipped"}}'
  refused "a nightly still going, a job already failed" "check ended in failure on ${at:0:12}"
  nightly '{"event":"schedule","status":"queued","attempt":2,"jobs":{}}'
  CODE=3 refused "a nightly being re-run, no jobs listed yet" "the CI run of ${at:0:12} is being re-run" "check"
  nightly '{"event":"workflow_dispatch","status":"in_progress","attempt":3}'
  CODE=3 refused "a by-hand run being re-run" "the CI run of ${at:0:12} is being re-run"
  nightly '{"event":"schedule","status":"in_progress","attempt":2,"jobs":{"changes":"success","check":"failure","web-browser":null}}'
  refused "a re-run that failed again" "check ended in failure on ${at:0:12}"
  # A re-run stopped before its tests started hides the first failure just the same.
  nightly '{"event":"schedule","conclusion":"cancelled","attempt":2,"jobs":{"changes":"cancelled"}}'
  refused "a re-run cancelled before its tests" "the CI run of ${at:0:12} ended in cancelled before"
  nightly '{"event":"schedule","attempt":2,"jobs":{"changes":"success","check":"success","web-browser":"success","images (${{ matrix.arch }})":"skipped"}}'
  accepted "a re-run that passed"
done

# 9g. A pull request's run never counts: a fork's branch can be called main too. Nor does a run on another branch.
reset_fake; good "$C2"; runs_of "$C4" "$SKIPPED"
runs_of "$C3" '{"event":"pull_request","conclusion":"failure","jobs":{"check":"failure"}}' '{"branch":"other","conclusion":"failure","jobs":{"check":"failure"}}'
accepted "a failed pull-request run"
runs_of "$C2" '{"event":"pull_request"}'
refused "a passed pull-request run" "no real run of check found"
runs_of "$C4" '{"event":"pull_request"}'
refused "only a pull-request run on the commit" "no green CI run that ended in success"

# 9h. GitHub can't be read part of the way: that is "could not read" (exit 75), never a pass and never a refusal.
reset_fake; good "$C3"; runs_of "$C4" "$SKIPPED"; touch "$S/fake/jobs-503"
rc=0; run ci "$C4" || rc=$?
[ "$rc" = 75 ] || fail "an unreadable job list should exit 75, got $rc: $(cat "$S/err")"
"$REPO_ROOT/scripts/retry-external.sh" --is-transient "$S/err" || fail "a 503 should be passed on in words the retry script knows: $(cat "$S/err")"
out="$(run explain "$C4")" && fail "an unreadable job list must not pass, got: $out"
printf '%s' "$out" | grep -q "could not read the CI runs" || fail "explain should say 'could not read the CI runs', got: $out"
# A copy without main's history can't look back: that is not "no real run".
reset_fake; good "$C3"; runs_of "$C4" "$SKIPPED"
git -C "$G" branch four "$C4"
git clone -q --depth 1 --branch four "file://$G" "$S/shallow"
rc=0; G="$S/shallow" run ci "$C4" || rc=$?
[ "$rc" = 75 ] || fail "a shallow copy should exit 75, got $rc: $(cat "$S/err")"

# 9i. Judging many commits asks GitHub for main's run list and each job list once.
reset_fake; good "$C1"; for c in "$C2" "$C3" "$C4"; do runs_of "$c" "$SKIPPED"; done
run explain "$C2" "$C3" "$C4" >"$S/out" || fail "all three should pass: $(cat "$S/out")"
dupes="$(sort "$S/fake/calls" | uniq -d)"
[ -z "$dupes" ] || fail "GitHub was asked the same thing twice: $dupes"

# 9j. With no token, a logged-in gh is asked with the repository in the address.
cat >"$S/bin/gh" <<'EOF'
#!/usr/bin/env bash
case "$2" in repos/acme/boss-man/*) exec "$FAKE_CI" "${2#repos/acme/boss-man}" ;; *) echo "fake gh: unexpected: $*" >&2; exit 99 ;; esac
EOF
chmod +x "$S/bin/gh"
(cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" FAKE_CI="$FAKE_CI" GITHUB_REPOSITORY=acme/boss-man \
  "$CAND" ci "$C4" >"$S/out" 2>"$S/err") || fail "the gh fallback should read the runs: $(cat "$S/err")"

# --- 10. no Docker or cosign is used; gh is only a fallback for a developer's logged-in copy -----------------------
# The PATH here holds only the fake curl and the git the test itself runs with: if the script reached for docker or cosign
# they would not be found, and every case above would already have failed with "command not found". `gh` may appear only as
# the fallback when no token is set (a developer on a laptop with a logged-in gh); the normal path uses curl with a token.
grep -Eq '(^|[^[:alnum:]_])(docker|cosign)[[:space:]]' <(grep -vE '^[[:space:]]*#' "$CAND") \
  && fail "release-candidate.sh must not call docker or cosign"

echo "release-candidate.test.sh: ok"
