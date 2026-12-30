#!/usr/bin/env bash
# Checks the website-publish part of .github/workflows/install-test.yml (BOS-3288) as text, and runs the one release-notes
# step with a fake gh. Nothing is published and no network is used.
#   - The GitHub "site" job is opt-in: it needs the repository variable SITE_PUBLISH_IN_GITHUB to be "true".
#   - Without the opt-in the release notes get one plain line saying Boss Man publishes the site, and no "NOT republished"
#     or "missing" wording.
#   - The opt-in job keeps its safety rules: main-only, the `site` environment, the provenance check, and the Cloudflare
#     secrets on the last step only.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
wf="$here/../.github/workflows/install-test.yml"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
fail() { echo "FAIL: $*"; exit 1; }

# The text of one job: from "  <name>:" at two spaces to the next job at two spaces (or the end).
job() { awk -v n="$1" '$0 ~ "^  " n ":$" {on=1; next} on && /^  [a-z][a-z-]*:$/ {exit} on {print}' "$wf"; }
site="$(job site)"
record="$(job record)"
[ -n "$site" ] || fail "no site job found"
[ -n "$record" ] || fail "no record job found"

# 1. Opt-in: the site job's `if` names the variable, and it is a condition that must hold (joined with &&).
printf '%s\n' "$site" | grep -E "^    if: .*always\(\) && vars\.SITE_PUBLISH_IN_GITHUB == 'true' && " > /dev/null \
  || fail "the site job must run only when vars.SITE_PUBLISH_IN_GITHUB == 'true'"

# 2. The opt-in job keeps its safety rules.
grep -q "github.ref == 'refs/heads/main'" <<<"$site" || fail "the site job must stay main-only"
grep -q '^    environment: site$' <<<"$site" || fail "the site job must keep the site environment"
grep -q 'merge-base --is-ancestor' <<<"$site" || fail "the provenance check (tag commit on main) is gone"
# shellcheck disable=SC2016 # the text searched for holds a literal ${{ }}
grep -q 'ref: ${{ steps.source.outputs.commit }}' <<<"$site" || fail "the checkout must take the verified commit"
# The Cloudflare secrets appear on one line each, both in the same last step.
n="$(grep -c 'secrets\.CLOUDFLARE_' "$wf")"
[ "$n" = 2 ] || fail "expected the two Cloudflare secrets once each, found $n uses"
last_step_start="$(grep -n '^      - name: Republish the site with this result' "$wf" | cut -d: -f1)"
while IFS=: read -r line _; do
  [ "$line" -gt "$last_step_start" ] || fail "a Cloudflare secret is used before the last step (line $line)"
done < <(grep -n 'secrets\.CLOUDFLARE_' "$wf")
tail -n +"$last_step_start" "$wf" | grep 'run: scripts/republish-site-after-install.sh' >/dev/null || fail "the Cloudflare secrets must be on the publish step, which must be last"

# 3. The default release-notes step: runs only without the opt-in, says Boss Man publishes the site.
grep -q "vars.SITE_PUBLISH_IN_GITHUB != 'true'" <<<"$record" || fail "the notes step must run only when the opt-in is off"
step="$(awk '/^      - name: Say in the release notes that Boss Man publishes the website/ {on=1; next} on && /^      - / {exit} on {print}' <<<"$record")"
[ -n "$step" ] || fail "no release-notes step for the Boss Man publish"
grep -q 'continue-on-error: true' <<<"$step" || fail "the notes step must never fail the run"
body="$(awk '/^        run: \|$/ {on=1; next} on {sub(/^          /, ""); print}' <<<"$step")"
grep -q "Boss Man" <<<"$body" || fail "the notes line must say Boss Man publishes the site"
if printf '%s\n' "$body" | grep -i -E 'NOT republished|missing|secret|environment'; then fail "the default notes line must carry no warning or secrets wording"; fi

# 4. Run that step's script with a fake gh: it must write the one line and drop an old "Website ..." line.
cat > "$t/gh" <<'EOF'
#!/usr/bin/env bash
if [ "$2" = view ]; then printf 'Install test passed on 2026-12-01.\nWebsite NOT republished after the install test: old line.\n'; exit 0; fi
printf '%s\n' "$*" >> "$FAKE_LOG"
EOF
chmod +x "$t/gh"
printf '%s\n' "$body" > "$t/step.sh"
: > "$t/log"
env -i PATH="$t:$PATH" FAKE_LOG="$t/log" GITHUB_REPOSITORY=o/r VERSION_FROM_JOIN=0.1.0-beta.4 bash "$t/step.sh" || fail "the notes step failed"
grep -q 'release edit v0.1.0-beta.4' "$t/log" || fail "the step did not edit the release"
grep -q "Website: publishes from this release's commit once its install test finishes (Boss Man), not from GitHub." "$t/log" || fail "the one-line note is missing"
grep -q 'NOT republished' "$t/log" && fail "a stale NOT republished line was kept"
grep -q 'Install test passed' "$t/log" || fail "the other release notes were dropped"

# 5. BOS-4006: a Release run that made no release (its `release` job skipped, a weekly run inside the 120-hour wait) must
# not boot the install machines or fail red. The gate job reads the Release run's jobs; install and record wait on it.
gate="$(job gate)"
install="$(job install)"
[ -n "$gate" ] || fail "no gate job found"
grep -q 'actions: read' <<<"$gate" || fail "the gate job must have actions: read (private forks)"
grep -q 'timeout-minutes:' <<<"$gate" || fail "the gate job must have a timeout"
grep -q '^    needs: gate$' <<<"$install" || fail "install must wait on the gate job"
grep -q "needs.gate.outputs.release_skipped != 'true'" <<<"$install" || fail "install must skip when the release job was skipped"
grep -q "needs.gate.outputs.release_skipped != 'true'" <<<"$record" || fail "record must skip when the release job was skipped"
grep -q '^    needs: \[gate, install\]$' <<<"$record" || fail "record must wait on gate and install"
# The red failure stays: a Release run whose release job succeeded but made no release still fails the version step.
grep -q 'The Release run succeeded but no release made since' "$wf" || fail "the red failure for a successful Release run with no release is gone"

gate_step="$(printf '%s\n' "$gate" | awk '/^        run: \|$/ {on=1; next} on {sub(/^          /, ""); print}')"
[ -n "$gate_step" ] || fail "no gate script found"
printf '%s\n' "$gate_step" > "$t/gate.sh"
# A fake gh: answers the jobs query with a jobs list in which the job named release has the conclusion in FAKE_CONCLUSION
# ("none" = no such job), and applies the workflow's own --jq filter to it with the real jq; fails when FAKE_FAIL is set.
cat > "$t/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_LOG"
[ -z "${FAKE_FAIL:-}" ] || exit 1
filter=""
while [ $# -gt 0 ]; do if [ "$1" = --jq ]; then filter="$2"; fi; shift; done
jq -n -r --arg c "$FAKE_CONCLUSION" '{jobs: ([{name: "resolve", conclusion: "success"}, {name: "addons / publish", conclusion: "skipped"}]
  + (if $c == "none" then [] else [{name: "release", conclusion: $c}] end))}' | jq -r "$filter"
EOF
chmod +x "$t/gh"
run_gate() { # event conclusion [fail] -> prints the release_skipped value; the log holds the notices
  : > "$t/log"; : > "$t/out"
  env -i PATH="$t:$PATH" FAKE_LOG="$t/log" FAKE_CONCLUSION="$2" FAKE_FAIL="${3:-}" GATE_RETRY_SLEEP=0 \
    GITHUB_REPOSITORY=o/r GITHUB_OUTPUT="$t/out" EVENT_NAME="$1" RELEASE_RUN_ID=12345 bash "$t/gate.sh" > "$t/stdout" \
    || fail "the gate step failed (event $1, release job $2)"
  sed -n 's/^release_skipped=//p' "$t/out"
}
[ "$(run_gate workflow_run skipped)" = true ] || fail "a skipped release job must set release_skipped=true"
grep -q '::notice::.*made no release' "$t/stdout" || fail "a skipped release job must say so in a notice"
grep -q 'repos/o/r/actions/runs/12345/jobs' "$t/log" || fail "the gate must read the Release run's jobs"
[ "$(run_gate workflow_run success)" = false ] || fail "a release job that succeeded must still be tested"
[ "$(run_gate workflow_run none)" = false ] || fail "no release job in the list must still be tested"
[ "$(run_gate workflow_run failure)" = false ] || fail "a failed release job must still go on to the test"
[ "$(run_gate workflow_run x fail)" = false ] || fail "an unreadable job list must fall through to the test, not hide a failure"
grep -q '::warning::' "$t/stdout" || fail "an unreadable job list must warn"
[ "$(grep -c . "$t/log")" = 3 ] || fail "an unreadable job list must be tried 3 times"
[ "$(run_gate workflow_dispatch skipped)" = false ] || fail "a hand-started run is always tested"
[ ! -s "$t/log" ] || fail "a hand-started run must not read any Release run"

# 6. BOS-4145: Install test fails when a beta.5+ (or automatic) release lacks install-images.sh, runs the command text
# extracted from the built guide page, and keeps the legacy path only for manual runs of 0.1.0-beta.4 and older.
# BOS-2300: skip reading the edited install-test.yml only when GitHub pre-review CI swapped in main's workflow files.
head_subj=""
if [ -e "$here/../.git" ]; then head_subj="$(git -C "$here/.." log -1 --format=%s)"; fi
if [ "$head_subj" != "GitHub CI before review (workflows from main)" ]; then
  dl_step="$(awk '/^      - name: Download the release files and check their signature/ {on=1; next} on && /^      - / {exit} on {print}' <<<"$install")"
  dl_body="$(awk '/^        run: \|$/ {on=1; next} on {sub(/^          /, ""); print}' <<<"$dl_step")"
  [ -n "$dl_body" ] || fail "no download step script found in install-test.yml"
  printf '%s\n' "$dl_body" > "$t/dl.sh"
  mkdir -p "$t/dlbin"
  cat > "$t/dlbin/gh" <<'EOF'
#!/usr/bin/env bash
dir=""
# BOS-4545: `gh api repos/<r>/contents/scripts/render-truenas-compose.sh?ref=<commit>` answers 0 only when that commit has the
# generator, "Not Found (HTTP 404)" when it does not, and FAKE_API_FAIL's words when GitHub itself is at fault.
if [ "$1" = api ]; then
  [ -z "${FAKE_API_FAIL:-}" ] || { echo "gh: $FAKE_API_FAIL" >&2; exit 1; }
  [ -n "${FAKE_GENERATOR:-}" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
  exit 0
fi
while [ $# -gt 0 ]; do if [ "$1" = --dir ]; then dir="$2"; shift 2; else shift; fi; done
for f in release.json images.env docker-compose.images.yml; do
  echo "data" > "$dir/$f"; echo "sig" > "$dir/$f.sigstore.json"
done
echo '{"commit":"0123abc"}' > "$dir/release.json"
if [ -n "${FAKE_HAS_TRUENAS:-}" ]; then
  echo "name: ix-boss-man" > "$dir/docker-compose.truenas.yml"
  echo "sig" > "$dir/docker-compose.truenas.yml.sigstore.json"
fi
if [ -n "${FAKE_HAS_SCRIPT:-}" ]; then
  echo "#!/bin/sh" > "$dir/install-images.sh"
  echo "sig" > "$dir/install-images.sh.sigstore.json"
fi
EOF
  cat > "$t/dlbin/cosign" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_COSIGN_LOG"
EOF
  chmod +x "$t/dlbin/gh" "$t/dlbin/cosign"
  run_dl() {
    local ev="$1" ver="$2" has="$3"
    local rt="$t/rt-$ev-$ver-$has"
    rm -rf "$rt"; mkdir -p "$rt"; : > "$t/cosign.log"; : > "$t/genv"
    (cd "$here/.." && env -i PATH="$t/dlbin:$PATH" RUNNER_TEMP="$rt" GITHUB_ENV="$t/genv" \
      GITHUB_EVENT_NAME="$ev" GITHUB_REPOSITORY=example/boss-man VERSION="$ver" \
      FAKE_HAS_SCRIPT="$has" FAKE_HAS_TRUENAS="${4:-}" FAKE_GENERATOR="${5:-}" FAKE_API_FAIL="${6:-}" FAKE_COSIGN_LOG="$t/cosign.log" \
      GITHUB_WORKSPACE="$PWD" RETRY_PAUSE=0 TMPDIR="$rt" bash "$t/dl.sh")
  }
  if run_dl workflow_run 0.1.0-beta.5 "" >"$t/dl.out" 2>&1; then
    fail "install-test.yml must fail for 0.1.0-beta.5 when release lacks install-images.sh"
  fi
  if run_dl workflow_dispatch 0.1.0-beta.5 "" >"$t/dl.out" 2>&1; then
    fail "install-test.yml must fail for manual 0.1.0-beta.5 when release lacks install-images.sh"
  fi
  run_dl workflow_dispatch 0.1.0-beta.4 "" >"$t/dl.out" 2>&1 \
    || fail "install-test.yml must keep the legacy path for manual 0.1.0-beta.4 without install-images.sh: $(cat "$t/dl.out")"
  grep -qx 'LEGACY_PRE_SCRIPT=yes' "$t/genv" || fail "manual 0.1.0-beta.4 without script must set LEGACY_PRE_SCRIPT=yes"
  run_dl workflow_run 0.1.0-beta.5 1 >"$t/dl.out" 2>&1 \
    || fail "install-test.yml must pass for 0.1.0-beta.5 with install-images.sh: $(cat "$t/dl.out")"
  grep -qx 'LEGACY_PRE_SCRIPT=no' "$t/genv" || fail "beta.5 with script must set LEGACY_PRE_SCRIPT=no"
  grep -q 'install-images.sh$' "$t/cosign.log" || fail "beta.5 download step must cosign-verify install-images.sh"
  # BOS-4545: the TrueNAS Apps file is verified and tested when the release has it; a release made from a commit that has the
  # generator but carries no file fails; an older release (no generator at its commit) skips the TrueNAS step with a notice.
  grep -qx 'TRUENAS_FILE=no' "$t/genv" || fail "a release from before the generator must set TRUENAS_FILE=no (got: $(cat "$t/genv"))"
  run_dl workflow_run 0.1.0-beta.9 1 1 "" >"$t/dl.out" 2>&1 \
    || fail "a release with docker-compose.truenas.yml must pass: $(cat "$t/dl.out")"
  grep -qx 'TRUENAS_FILE=yes' "$t/genv" || fail "a release with the TrueNAS file must set TRUENAS_FILE=yes"
  grep -q 'docker-compose.truenas.yml$' "$t/cosign.log" || fail "the download step must cosign-verify docker-compose.truenas.yml"
  if run_dl workflow_run 0.1.0-beta.9 1 "" 1 >"$t/dl.out" 2>&1; then
    fail "a release made from a commit with the generator but no docker-compose.truenas.yml must fail"
  fi
  grep -q 'carries no docker-compose.truenas.yml' "$t/dl.out" || fail "that failure must say the file is missing (got: $(cat "$t/dl.out"))"
  for fault in "HTTP 503: Service Unavailable" "HTTP 403: Resource not accessible by integration"; do
    if run_dl workflow_run 0.1.0-beta.9 1 "" "" "$fault" >"$t/dl.out" 2>&1; then
      fail "with GitHub answering '$fault' the download step must fail, not skip the TrueNAS test"
    fi
    grep -q 'could not say whether' "$t/dl.out" || fail "that failure must say GitHub did not answer (got: $(cat "$t/dl.out"))"
    grep -q '^TRUENAS_FILE=' "$t/genv" && fail "with GitHub answering '$fault' TRUENAS_FILE must not be set"
  done
  tn="$(awk '/^      - name: Install the TrueNAS Apps file/ {on=1; next} on && /^      - / {exit} on {print}' <<<"$install")"
  grep -q "env.TRUENAS_FILE == 'yes'" <<<"$tn" || fail "the TrueNAS install step must run only when the release has the file"
  grep -q 'scripts/truenas-file-live.sh' <<<"$tn" || fail "the TrueNAS install step must run scripts/truenas-file-live.sh"

  guide_step="$(awk '/^      - name: Install with the guide'\''s pasted command/ {on=1; next} on && /^      - / {exit} on {print}' <<<"$install")"
  [ -n "$guide_step" ] || fail "install-test.yml lacks the built-guide-command install step"
  grep -q "env.LEGACY_PRE_SCRIPT != 'yes'" <<<"$guide_step" || fail "built-guide-command step must skip only on LEGACY_PRE_SCRIPT=yes"
  grep -q 'node apps/site/scripts/build.mjs' <<<"$guide_step" || fail "built-guide-command step must build the site"
  grep -q 'scripts/release-install-script.sh run-guide-command' <<<"$guide_step" || fail "built-guide-command step must run the extracted guide command"
  guide_body="$(awk '/^        run: \|$/ {on=1; next} on {sub(/^          /, ""); print}' <<<"$guide_step")"
  [ -n "$guide_body" ] || fail "no built-guide-command step script found in install-test.yml"
  printf '%s\n' "$guide_body" > "$t/guide.sh"
  mkdir -p "$t/guide-repo/scripts" "$t/guide-bin"
  cat > "$t/guide-bin/node" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
  cat > "$t/guide-repo/scripts/release-install-script.sh" <<'EOF'
#!/usr/bin/env bash
printf 'EXPECT_VERSION=%s ARGS=%s\n' "${EXPECT_VERSION:-}" "$*" > "$FAKE_GUIDE_OUT"
EOF
  chmod +x "$t/guide-bin/node" "$t/guide-repo/scripts/release-install-script.sh"
  (cd "$t/guide-repo" && env -i PATH="$t/guide-bin:$PATH" RUNNER_TEMP="$t/grt" \
    GITHUB_EVENT_NAME=workflow_run VERSION=0.1.0-beta.5 FAKE_GUIDE_OUT="$t/guide-wr.out" bash "$t/guide.sh") \
    || fail "built-guide-command step failed on workflow_run"
  grep -q '^EXPECT_VERSION=0.1.0-beta.5 ' "$t/guide-wr.out" \
    || fail "workflow_run must pass EXPECT_VERSION=\$VERSION to run-guide-command (got: $(cat "$t/guide-wr.out"))"
  (cd "$t/guide-repo" && env -i PATH="$t/guide-bin:$PATH" RUNNER_TEMP="$t/grt" \
    GITHUB_EVENT_NAME=workflow_dispatch VERSION=0.1.0-beta.5 FAKE_GUIDE_OUT="$t/guide-wd.out" bash "$t/guide.sh") \
    || fail "built-guide-command step failed on workflow_dispatch"
  grep -q '^EXPECT_VERSION= ' "$t/guide-wd.out" \
    || fail "workflow_dispatch must leave EXPECT_VERSION empty (got: $(cat "$t/guide-wd.out"))"

  # BOS-4805: a release made before the Update fix (no scripts/updater-press.sh at its tag) is only noted, not failed, by the updater
  # check, and Update is not pressed on it. Any other answer keeps the strict rule, so a GitHub fault can't hide a broken updater.
  a_step() { awk -v n="      - name: $1" 'index($0, n) == 1 {on=1; next} on && /^      (- |# )/ {exit} on {print}' <<<"$install"; }
  a_step 'Was this release made before the Update fix?' | awk '/^        run: \|$/ {on=1; next} on {sub(/^          /, ""); print}' > "$t/fix.sh"
  [ -s "$t/fix.sh" ] || fail "install-test.yml lacks the step that tells whether the release was made before the Update fix"
  mkdir -p "$t/fixbin"
  cat > "$t/fixbin/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_LOG"
[ -n "$FAKE_ERROR" ] || { echo scripts/updater-press.sh; exit 0; }
echo "gh: $FAKE_ERROR" >&2
exit 1
EOF
  chmod +x "$t/fixbin/gh"
  run_fix() { # <what gh answers, empty when the file is there> -> prints what the step passes on
    : > "$t/log"; : > "$t/genv"
    env -i PATH="$t/fixbin:$PATH" FAKE_LOG="$t/log" FAKE_ERROR="$1" FIX_RETRY_SLEEP=0 RUNNER_TEMP="$t" GITHUB_ENV="$t/genv" \
      GITHUB_REPOSITORY=example/boss-man VERSION=0.1.0-beta.7 bash "$t/fix.sh" > "$t/stdout" || fail "the Update-fix step failed on: $1"
    cat "$t/genv"
  }
  [ "$(run_fix 'Not Found (HTTP 404)')" = BEFORE_UPDATER_FIX=yes ] || fail "a release without scripts/updater-press.sh was made before the fix"
  grep -q '^::notice::v0.1.0-beta.7 was made before the Update fix' "$t/stdout" || fail "a release made before the fix must say so in a notice"
  grep -qF 'contents/scripts/updater-press.sh?ref=v0.1.0-beta.7' "$t/log" || fail "the step must look at the release's own tag"
  [ "$(run_fix '')" = BEFORE_UPDATER_FIX=no ] || fail "a release with scripts/updater-press.sh has the fix"
  ! grep -q '^::' "$t/stdout" || fail "a release with the fix needs no notice"
  for err in 'Server Error (HTTP 502)' 'API rate limit exceeded (HTTP 403)' 'No commit found for the ref v0.1.0-beta.7 (HTTP 404)'; do
    [ "$(run_fix "$err")" = BEFORE_UPDATER_FIX=no ] || fail "an unclear answer must keep the strict rule: $err"
    [ "$(grep -c . "$t/log")" = 3 ] || fail "an unclear answer must be tried 3 times: $err"
    grep -q '^::warning::' "$t/stdout" || fail "an unclear answer must warn: $err"
  done
  # shellcheck disable=SC2016 # the text searched for holds a literal ${{ }}
  a_step 'Install from the images' | grep -F 'INSTALL_BEFORE_UPDATER_FIX: ${{ env.BEFORE_UPDATER_FIX == '"'yes' && '1' || ''"' }}' >/dev/null \
    || fail "the install step must tell the test when the release was made before the fix"
  a_step 'Press Update from the release before this one' | grep '^        if: ' | grep -F "env.BEFORE_UPDATER_FIX != 'yes'" >/dev/null \
    || fail "Update must not be pressed on a release made before the fix"

  # BOS-4985: a release made before the host password-reset tool (no apps/server/src/reset-password.ts at its tag) skips the
  # password-reset checks in install-images.test.sh. Any unclear answer keeps the strict rule so a later release that drops
  # dist/reset-password.js still fails.
  a_step 'Was this release made before the password-reset tool?' | awk '/^        run: \|$/ {on=1; next} on {sub(/^          /, ""); print}' > "$t/reset.sh"
  [ -s "$t/reset.sh" ] || fail "install-test.yml lacks the step that tells whether the release was made before the password-reset tool"
  mkdir -p "$t/resetbin"
  cat > "$t/resetbin/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_LOG"
[ -n "$FAKE_ERROR" ] || { echo apps/server/src/reset-password.ts; exit 0; }
echo "gh: $FAKE_ERROR" >&2
exit 1
EOF
  chmod +x "$t/resetbin/gh"
  run_reset_flag() {
    : > "$t/log"; : > "$t/genv"
    env -i PATH="$t/resetbin:$PATH" FAKE_LOG="$t/log" FAKE_ERROR="$1" RESET_RETRY_SLEEP=0 RUNNER_TEMP="$t" GITHUB_ENV="$t/genv" \
      GITHUB_REPOSITORY=example/boss-man VERSION=0.1.0-beta.7 bash "$t/reset.sh" > "$t/stdout" || fail "the password-reset-flag step failed on: $1"
    cat "$t/genv"
  }
  [ "$(run_reset_flag 'Not Found (HTTP 404)')" = BEFORE_RESET_PASSWORD=yes ] || fail "a release without apps/server/src/reset-password.ts predates the reset tool"
  grep -q '^::notice::v0.1.0-beta.7 was made before the host password-reset tool' "$t/stdout" || fail "a release made before the reset tool must say so in a notice"
  grep -qF 'contents/apps/server/src/reset-password.ts?ref=v0.1.0-beta.7' "$t/log" || fail "the step must look at the release's own tag"
  [ "$(run_reset_flag '')" = BEFORE_RESET_PASSWORD=no ] || fail "a release with apps/server/src/reset-password.ts has the reset tool"
  ! grep -q '^::' "$t/stdout" || fail "a release with the reset tool needs no notice"
  for err in 'Server Error (HTTP 502)' 'API rate limit exceeded (HTTP 403)' 'No commit found for the ref v0.1.0-beta.7 (HTTP 404)'; do
    [ "$(run_reset_flag "$err")" = BEFORE_RESET_PASSWORD=no ] || fail "an unclear answer must keep the strict rule: $err"
    [ "$(grep -c . "$t/log")" = 3 ] || fail "an unclear answer must be tried 3 times: $err"
    grep -q '^::warning::' "$t/stdout" || fail "an unclear answer must warn: $err"
  done
  # shellcheck disable=SC2016 # the text searched for holds a literal ${{ }}
  a_step 'Install from the images' | grep -F 'INSTALL_BEFORE_RESET_PASSWORD: ${{ env.BEFORE_RESET_PASSWORD == '"'yes' && '1' || ''"' }}' >/dev/null \
    || fail "the install step must tell the test when the release was made before the password-reset tool"

  # BOS-4820: the step skips only when there is truly no earlier release with an updater; GitHub not answering fails it.
  a_step 'Press Update from the release before this one' | awk '/^        run: \|$/ {on=1; next} on {sub(/^          /, ""); print}' > "$t/press.sh"
  [ -s "$t/press.sh" ] || fail "no Press Update step script found"
  mkdir -p "$t/press-repo/scripts" "$t/pressbin"
  cat > "$t/pressbin/gh" <<'EOF'
#!/usr/bin/env bash
if [ "$2" = list ]; then
  printf '[{"tagName":"v0.1.0-beta.7","publishedAt":"2000-01-02T00:00:00Z","isDraft":false}'
  [ -z "$FAKE_EARLIER" ] || printf ',{"tagName":"v0.1.0-beta.6","publishedAt":"2000-01-01T00:00:00Z","isDraft":false}'
  printf ']\n'
  exit 0
fi
[ -z "$FAKE_VIEW_FAIL" ] || { echo "gh: HTTP 503" >&2; exit 1; }
printf '%s\n' $FAKE_ASSETS
EOF
  cat > "$t/press-repo/scripts/updater-press.sh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" > "$FAKE_PRESS_OUT"
EOF
  chmod +x "$t/pressbin/gh" "$t/press-repo/scripts/updater-press.sh"
  run_press() { # <earlier release: 1 or empty> <its assets> <view fails: 1 or empty>
    rm -f "$t/press.out"
    (cd "$t/press-repo" && env -i PATH="$t/pressbin:$PATH" FAKE_EARLIER="$1" FAKE_ASSETS="$2" FAKE_VIEW_FAIL="$3" \
      FAKE_PRESS_OUT="$t/press.out" GITHUB_REPOSITORY=o/r VERSION=0.1.0-beta.7 bash "$t/press.sh") > "$t/stdout" 2>&1
  }
  run_press "" "" "" || fail "no earlier release must skip, not fail: $(cat "$t/stdout")"
  grep -q '^::notice::No release before' "$t/stdout" || fail "no earlier release must say so"
  [ ! -e "$t/press.out" ] || fail "with no earlier release nothing is pressed"
  run_press 1 "release.json images.env" "" || fail "an earlier release without an updater must skip: $(cat "$t/stdout")"
  grep -q '^::notice::No release before' "$t/stdout" || fail "an earlier release without an updater must say so"
  [ ! -e "$t/press.out" ] || fail "without an updater nothing is pressed"
  run_press 1 "release.json install-images.sh install-images.sh.sigstore.json" "" || fail "the press step failed: $(cat "$t/stdout")"
  grep -q -- '^--from 0.1.0-beta.6 --to 0.1.0-beta.7 ' "$t/press.out" || fail "Update must be pressed from the earlier release"
  if run_press 1 "install-images.sh" 1; then fail "GitHub not answering must fail the step, not skip it: $(cat "$t/stdout")"; fi
  if grep -q '^::notice::' "$t/stdout"; then fail "a failed lookup must not claim there is no earlier release"; fi
fi

# 7. BOS-4350: the install job (one run per architecture, from the matrix) routes Docker Hub pulls through the mirror before
# anything pulls: the mirror step is there, only for an installable release, and comes before the registry login and
# before the step that installs from the images (the first pulls of pgvector and caddy).
inst="$(job install)"
[ -n "$inst" ] || fail "no install job found"
mirror_line="$(printf '%s\n' "$inst" | grep -n 'run: scripts/use-docker-mirror.sh$' | cut -d: -f1 || true)"
[ -n "$mirror_line" ] || fail "the install job must run scripts/use-docker-mirror.sh (BOS-4350)"
[ "$(printf '%s\n' "$mirror_line" | wc -l)" = 1 ] || fail "the install job must run the mirror script once"
login_line="$(printf '%s\n' "$inst" | grep -n 'run: scripts/docker-login.sh$' | cut -d: -f1)"
pull_line="$(grep -n -m 1 'scripts/install-images.test.sh' <<<"$inst" | cut -d: -f1)"
[ -n "$login_line" ] || fail "the install job lost its registry login"
[ -n "$pull_line" ] || fail "the install job lost its install step"
[ "$mirror_line" -lt "$login_line" ] || fail "the mirror step must come before the registry login"
[ "$mirror_line" -lt "$pull_line" ] || fail "the mirror step must come before the install from the images"
grep -B3 'run: scripts/use-docker-mirror.sh$' <<<"$inst" | grep -F "env.INSTALLABLE == 'yes'" >/dev/null \
  || fail "the mirror step must run only when the release can be installed"
grep -qx '          - arch: amd64' <<<"$inst" || fail "the install job lost its amd64 run"
grep -qx '          - arch: arm64' <<<"$inst" || fail "the install job lost its arm64 run"

echo "install-test-workflow: ok"
