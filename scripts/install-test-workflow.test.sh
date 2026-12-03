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
printf '%s\n' "$site" | grep -q "github.ref == 'refs/heads/main'" || fail "the site job must stay main-only"
printf '%s\n' "$site" | grep -q '^    environment: site$' || fail "the site job must keep the site environment"
printf '%s\n' "$site" | grep -q 'merge-base --is-ancestor' || fail "the provenance check (tag commit on main) is gone"
# shellcheck disable=SC2016 # the text searched for holds a literal ${{ }}
printf '%s\n' "$site" | grep -q 'ref: ${{ steps.source.outputs.commit }}' || fail "the checkout must take the verified commit"
# The Cloudflare secrets appear on one line each, both in the same last step.
n="$(grep -c 'secrets\.CLOUDFLARE_' "$wf")"
[ "$n" = 2 ] || fail "expected the two Cloudflare secrets once each, found $n uses"
last_step_start="$(grep -n '^      - name: Republish the site with this result' "$wf" | cut -d: -f1)"
while IFS=: read -r line _; do
  [ "$line" -gt "$last_step_start" ] || fail "a Cloudflare secret is used before the last step (line $line)"
done < <(grep -n 'secrets\.CLOUDFLARE_' "$wf")
tail -n +"$last_step_start" "$wf" | grep -q 'run: scripts/republish-site-after-install.sh' || fail "the Cloudflare secrets must be on the publish step, which must be last"

# 3. The default release-notes step: runs only without the opt-in, says Boss Man publishes the site.
printf '%s\n' "$record" | grep -q "vars.SITE_PUBLISH_IN_GITHUB != 'true'" || fail "the notes step must run only when the opt-in is off"
step="$(printf '%s\n' "$record" | awk '/^      - name: Say in the release notes that Boss Man publishes the website/ {on=1; next} on && /^      - / {exit} on {print}')"
[ -n "$step" ] || fail "no release-notes step for the Boss Man publish"
printf '%s\n' "$step" | grep -q 'continue-on-error: true' || fail "the notes step must never fail the run"
body="$(printf '%s\n' "$step" | awk '/^        run: \|$/ {on=1; next} on {sub(/^          /, ""); print}')"
printf '%s\n' "$body" | grep -q "Boss Man" || fail "the notes line must say Boss Man publishes the site"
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

echo "install-test-workflow: ok"
