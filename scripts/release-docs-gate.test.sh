#!/usr/bin/env bash
# Tests for scripts/release-docs-gate.sh (BOS-2666) on a throw-away git repository with a fake gh: no GitHub, no network.
# One passing release and one fixture for each way the gate refuses: an older stage word, empty What's new, a stale or
# missing "Docs checked up to" line; plus the About text, the stage helper and the previous-release lookup.
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GATE="$REPO_ROOT/scripts/release-docs-gate.sh"
S="$(mktemp -d)"; trap 'rm -rf "$S"' EXIT
fail() { echo "release-docs-gate.test.sh: FAIL: $*" >&2; exit 1; }
mkdir -p "$S/bin" "$S/fake"

cat >"$S/bin/gh" <<'EOF'
#!/usr/bin/env bash
if [ -n "${FAKE_GH_COUNT:-}" ]; then
  n=0; [ -f "$FAKE_GH_COUNT" ] && n="$(cat "$FAKE_GH_COUNT")"
  n=$((n + 1)); printf '%s\n' "$n" >"$FAKE_GH_COUNT"
  if [ -n "${FAKE_GH_403:-}" ]; then echo "gh: HTTP 403: Resource not accessible by integration" >&2; exit 1; fi
  if [ -n "${FAKE_GH_503:-}" ] && (( n <= FAKE_GH_503 )); then echo "gh: HTTP 503: Service Unavailable" >&2; exit 1; fi
fi
case "$1 $2" in
  "release list")
    q='.'; case " $* " in *" --exclude-drafts "*) q='map(select(.isDraft != true))' ;; esac
    jq -r "$q | if length > 0 then .[0].tagName else \"\" end" "$FAKE/releases.json" ;;
  "api repos/acme/boss-man/releases/tags/rehearsal-"*) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;; # GitHub finds no draft by tag
  "api repos/acme/boss-man")
    if [ -e "$FAKE/about-fail" ]; then echo "gh: HTTP 401: Bad credentials" >&2; exit 1; fi
    cat "$FAKE/about" ;;
  "api repos/acme/boss-man/releases/tags/"*) cat "$FAKE/target" ;;
  *) echo "fake gh: unexpected: $*" >&2; exit 99 ;;
esac
EOF
chmod +x "$S/bin/gh"

# Fake gh answers --jq itself above; the real flag handling is not needed. "release list" prints the newest tag.
echo '[{"tagName":"v0.1.0-beta.2"}]' >"$S/fake/releases.json"
echo "A tool for running a company of agents" >"$S/fake/about"

G="$S/repo"; mkdir -p "$G/docs" "$G/apps/site/src" "$G/apps/server/src"
git -C "$G" init -q -b main
git -C "$G" config user.email t@example.com; git -C "$G" config user.name t
changelog() { # $1 = checked sha line (or empty), $2 = bullet lines
  { printf "# What's new\n\n"; [ -z "$1" ] || printf '<!-- Docs checked up to %s -->\n\n' "$1"; printf '## 8 January 2026\n\n%s\n\n## 1 January 2026\n\n- Old line.\n' "$2"; } >"$G/CHANGELOG.md"
}
commit() { git -C "$G" add -A; git -C "$G" commit -qm "$1"; git -C "$G" rev-parse HEAD; }

echo "Status: beta. Old docs once said an earlier stage." >"$G/README.md"
echo "Install guide." >"$G/docs/01-install.md"
echo "Welcome." >"$G/apps/site/src/index.html"
echo '{"name":"x","description":"A tool","version":"1.0.0-alpha.1"}' >"$G/package.json"
echo "code 1" >"$G/apps/server/src/a.ts"
mkdir -p "$G/apps/site/src/guides"
known_issues() { # $1 = checked date (or empty), $2 = full file text when given
  if [ -n "${2:-}" ]; then printf '%s' "$2" >"$G/apps/site/src/guides/known-issues.md"; return; fi
  {
    printf -- '---\ntitle: Known issues\npath: /known-issues\n'
    [ -z "${1:-}" ] || printf 'checked: %s\n' "$1"
    printf -- '---\n\nChecked against Boss Man'\''s code.\n'
  } >"$G/apps/site/src/guides/known-issues.md"
}
known_issues "$(date -u +%F)"
changelog "" ""
PREV="$(commit "release 2: the last release")"
echo "$PREV" >"$S/fake/target"

# A code change after the last release, then Brian checks the docs against it and writes the line, then a docs commit.
echo "code 2" >"$G/apps/server/src/a.ts"; CODE="$(commit "code change")"
changelog "$CODE" "- A new thing you will notice."
GOOD="$(commit "docs: changelog, docs checked up to the code change")"

run() { # version sha [prev]
  # TMPDIR: the label check the gate calls (BOS-3203) makes a temp file; keep it in the test's own folder.
  (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" GITHUB_REPOSITORY=acme/boss-man "$GATE" check "$@" 2>&1)
}

# --- stage helper ---------------------------------------------------------------------------------------------------
for pair in "0.1.0-alpha.3:alpha" "0.1.0-beta.1:beta" "0.2.0-rc.2:rc" "1.0.0:stable" "0.1.0-beta:beta"; do
  [ "$("$GATE" stage-of "${pair%%:*}")" = "${pair##*:}" ] || fail "stage-of ${pair%%:*} should be ${pair##*:}"
done
"$GATE" stage-of 1.0.0-nightly.1 >/dev/null 2>&1 && fail "an unknown stage must not be guessed"
"$GATE" stage-of banana >/dev/null 2>&1 && fail "a non-version must fail"

# --- 1. a passing release -------------------------------------------------------------------------------------------
out="$(run 0.1.0-beta.3 "$GOOD" "$PREV")" || fail "a clean release should pass: $out"
grep -q "ok for 0.1.0-beta.3 (beta)" <<<"$out" || fail "pass line: $out"
# The recorded sha may be an abbreviation too, and the release commit may be the checked commit itself.
(cd "$G" && "$GATE" covered "$GOOD") || fail "covered should pass for the good commit"

# --- 2. old stage word ----------------------------------------------------------------------------------------------
echo "Status: alpha. Expect rough edges." >"$G/README.md"
changelog "$CODE" "- A new thing you will notice."
echo "A line about Alpha builds." >>"$G/docs/01-install.md"
echo "This one is a deliberate mention. release-docs-ok alpha" >>"$G/docs/01-install.md"
BAD1="$(commit "docs still say alpha")"
out="$(run 0.1.0-beta.3 "$BAD1" "$PREV")" && fail "an old stage word must fail"
grep -q "^README.md:1: still says an older stage" <<<"$out" || fail "README line should be named: $out"
grep -q "^docs/01-install.md:2:" <<<"$out" || fail "the docs line should be named: $out"
grep -q "01-install.md:3" <<<"$out" && fail "a release-docs-ok line must be left alone"
tail -n 1 <<<"$out" | grep "^Release blocked: stage wording" >/dev/null || fail "one-line reason last: $out"
# The same wording is fine when releasing an alpha (it is not an older stage).
run 0.1.0-alpha.9 "$BAD1" "$PREV" >/dev/null || fail "alpha wording is not wrong for an alpha release"
# A package.json description is read; a version string in it is not.
echo '{"name":"x","description":"An alpha tool","version":"1.0.0-alpha.1"}' >"$G/package.json"
echo "Status: beta." >"$G/README.md"
printf "Install guide.\n" >"$G/docs/01-install.md"
CODE="$(commit "package description says alpha")"   # package.json is not a docs file: the docs check is recorded again
changelog "$CODE" "- A new thing you will notice."
BAD1B="$(commit "docs checked again")"
out="$(run 0.1.0-beta.3 "$BAD1B" "$PREV")" && fail "a package.json description with an old stage must fail"
grep -q "^package.json:1:" <<<"$out" || fail "package.json should be named: $out"
# The allow list excuses a named line, with a reason.
printf 'package.json | An alpha tool | the product is described in historical terms (test)\n' >"$S/allow.txt"
(cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" GITHUB_REPOSITORY=acme/boss-man RELEASE_DOCS_ALLOW="$S/allow.txt" "$GATE" check 0.1.0-beta.3 "$BAD1B" "$PREV") >"$S/allow.out" 2>&1 \
  || fail "an allow-listed mention should pass: $(cat "$S/allow.out")"
echo '{"name":"x","description":"A tool","version":"1.0.0-alpha.1"}' >"$G/package.json"
CODE="$(commit "wording fixed")"
changelog "$CODE" "- A new thing you will notice."
FIXED="$(commit "docs checked again")"
run 0.1.0-beta.3 "$FIXED" "$PREV" >/dev/null || fail "after the fix the gate passes"

# --- 3. the GitHub About text ---------------------------------------------------------------------------------------
echo "An alpha tool for running a company of agents" >"$S/fake/about"
out="$(run 0.1.0-beta.3 "$FIXED" "$PREV")" && fail "an About text with an old stage must fail"
grep -q "Only the owner can change it" <<<"$out" || fail "About failure must say only the owner can change it: $out"
echo "A tool for running a company of agents" >"$S/fake/about"
# An About text that can't be read (no token, bad token) is skipped, and the line says so, why, and that nothing was checked.
touch "$S/fake/about-fail"
out="$(run 0.1.0-beta.3 "$FIXED" "$PREV")" || fail "an unreadable About text must skip that check, not fail the gate: $out"
grep -q "SKIPPED the GitHub About check" <<<"$out" || fail "the skip line must say the About check was skipped: $out"
grep -q "Bad credentials" <<<"$out" || fail "the skip line must carry gh's reason: $out"
grep -q "no GH_TOKEN or GITHUB_TOKEN is set" <<<"$out" || fail "the skip line must say the token is missing: $out"
grep -q "was NOT checked" <<<"$out" || fail "the skip line must say the About text was not checked: $out"
rm -f "$S/fake/about-fail"

# --- 4. empty What's new --------------------------------------------------------------------------------------------
changelog "$CODE" ""
EMPTY="$(commit "no new entries")"
out="$(run 0.1.0-beta.3 "$EMPTY" "$PREV")" && fail "empty What's new must fail"
tail -n 1 <<<"$out" | grep "What's new is empty" >/dev/null || fail "reason should say What's new is empty: $out"
# Without a previous release the whole file counts: it has the old line, so it is not empty.
run 0.1.0-beta.1 "$EMPTY" "" >/dev/null || fail "a first release with entries in the file passes"

# --- 5. a stale or missing docs-checked line ------------------------------------------------------------------------
changelog "$PREV" "- A new thing you will notice."   # checked only up to the old release: the code change since is unchecked
STALE="$(commit "stale docs line")"
out="$(run 0.1.0-beta.3 "$STALE" "$PREV")" && fail "a stale docs line must fail"
tail -n 1 <<<"$out" | grep "docs check not recorded" >/dev/null || fail "reason should say the docs check is not recorded: $out"
grep -q "a later commit changed .* which is not a docs file" <<<"$out" || fail "the offending code file should be named: $out"
changelog "" "- A new thing you will notice."
NOLINE="$(commit "no docs line")"
out="$(run 0.1.0-beta.3 "$NOLINE" "$PREV")" && fail "a missing docs line must fail"
grep -q "no line" <<<"$out" || fail "should say the line is missing: $out"
changelog "0123456789abcdef0123456789abcdef01234567" "- A new thing you will notice."
UNKNOWN="$(commit "docs line names a commit that is not in history")"
out="$(run 0.1.0-beta.3 "$UNKNOWN" "$PREV")" && fail "an unknown checked sha must fail"
grep -q "not in this repository's history" <<<"$out" || fail "should say the sha is unknown: $out"
# A docs-only change after the checked commit is fine (that is Brian's own commit), a code change is not.
changelog "$CODE" "- A new thing you will notice."
echo "more docs" >>"$G/docs/01-install.md"; echo "<p>hi</p>" >>"$G/apps/site/src/index.html"
DOCSONLY="$(commit "more docs after the check")"
(cd "$G" && "$GATE" covered "$DOCSONLY") || fail "docs-only commits after the checked sha are covered"
echo "code 3" >"$G/apps/server/src/a.ts"; CODE3="$(commit "a later code change")"
(cd "$G" && "$GATE" covered "$CODE3") 2>/dev/null && fail "a code commit after the checked sha is not covered"

# --- 6. several problems: one line lists them all -------------------------------------------------------------------
echo "alpha status" >"$G/README.md"; changelog "" ""
ALL="$(commit "everything wrong")"
out="$(run 0.1.0-beta.3 "$ALL" "$PREV")" && fail "should fail"
last="$(echo "$out" | tail -n 1)"
for w in "stage wording" "What's new is empty" "docs check not recorded"; do
  grep -q "$w" <<<"$last" || fail "the one-line reason should list '$w': $last"
done
[ "$(echo "$last" | wc -l)" = 1 ] || fail "the reason is one line"

# --- 7. the previous release's commit -------------------------------------------------------------------------------
[ "$(cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" GITHUB_REPOSITORY=acme/boss-man "$GATE" prev)" = "$PREV" ] \
  || fail "prev should print the newest release's commit"
# BOS-4141: a GitHub 503 on `prev` is retried and succeeds; a 403 refusal fails on the first try.
rm -f "$S/gh.count"
got="$(cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" FAKE_GH_COUNT="$S/gh.count" FAKE_GH_503=1 RETRY_PAUSE=0 GITHUB_REPOSITORY=acme/boss-man "$GATE" prev 2>"$S/prev.err")" \
  || fail "prev should retry a 503: $(cat "$S/prev.err")"
[ "$got" = "$PREV" ] || fail "prev after 503 retry should print $PREV, got: $got"
[ "$(cat "$S/gh.count")" = 3 ] || fail "prev after one 503 on release list should make 3 gh calls (list, list, api), got $(cat "$S/gh.count")"
rm -f "$S/gh.count"
if (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" FAKE_GH_COUNT="$S/gh.count" FAKE_GH_403=1 RETRY_PAUSE=0 GITHUB_REPOSITORY=acme/boss-man "$GATE" prev) >"$S/prev.out" 2>"$S/prev.err"; then
  fail "prev must fail on a 403 refusal"
fi
[ "$(cat "$S/gh.count")" = 1 ] || fail "prev must not retry a 403 refusal, got $(cat "$S/gh.count") calls"
# BOS-4148: a rehearsal's draft, newest in the list, is not the previous release.
echo '[{"tagName":"rehearsal-555-1","isDraft":true},{"tagName":"v0.1.0-beta.2"}]' >"$S/fake/releases.json"
got="$(cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" GITHUB_REPOSITORY=acme/boss-man "$GATE" prev 2>"$S/prev.err")" \
  || fail "prev stopped on a rehearsal draft: $(cat "$S/prev.err")"
[ "$got" = "$PREV" ] || fail "prev should skip a rehearsal draft, got: $got"
echo '[]' >"$S/fake/releases.json"
[ -z "$(cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" FAKE="$S/fake" GITHUB_REPOSITORY=acme/boss-man "$GATE" prev)" ] || fail "no release gives an empty prev"

# --- 8. release-notes uses the stage word ---------------------------------------------------------------------------
notes="$(cd "$G" && RELEASE_VERSION=0.2.0-rc.1 "$REPO_ROOT/scripts/release-notes.sh" "$PREV" "$DOCSONLY")"
grep -q "What's new in this rc" <<<"$notes" || fail "notes heading should use the rc stage: $notes"

# --- 9. release #8 (BOS-3203): the docs line is read from main, not from the commit being released ---------------------
# Run #8 (1 Dec 2026, version 0.1.0-beta.4, commit box blank) released main's newest commit, a test-only merge. The line
# "Docs checked up to X" had reached main in commit L, but code had merged between X and L, so no commit holding the line was
# covered and the gate refused. Re-recording on a busy main races the same way. Here: the Release Manager checks the docs at
# X2 (which holds the What's new entries), code merges while his line waits in the merge line, his line lands (L2), then a
# test-only commit lands (the run #8 head; run #8's file was the shared wrapTextWords test, given here a
# made-up name so scripts/shell-tests-needed.test.sh doesn't take it for a repo file this test reads).
echo '[{"tagName":"v0.1.0-beta.2"}]' >"$S/fake/releases.json"
echo "Status: beta." >"$G/README.md"
LABELLED=$'**In image 0.1.0-beta.4**\n\n- A new thing you will notice.'
changelog "$CODE" "$LABELLED"
X2="$(commit "what's new for the release, labels")"
echo "code 4" >"$G/apps/server/src/a.ts"; commit "code merged while the docs line waited" >/dev/null
changelog "$X2" "$LABELLED"
L2="$(commit "docs checked up to X2")"
mkdir -p "$G/packages/shared/test"; echo "test" >"$G/packages/shared/test/run8-test-only.test.ts"
HEAD8="$(commit "a test-only merge: run #8's head")"
git -C "$G" update-ref refs/remotes/origin/main "$HEAD8"
# The press on main's head is still refused (code after X2), and now says what to press instead.
out="$(run 0.1.0-beta.4 "$HEAD8" "$PREV")" && fail "main's head has unchecked code after X2 and must still be refused: $out"
tail -n 1 <<<"$out" | grep "docs check not recorded for this commit: docs were last checked up to ${X2:0:12}, and a later commit changed packages/shared/test/run8-test-only.test.ts, which is not a docs file" >/dev/null \
  || fail "run #8's refusal names the checked commit and the unchecked file: $out"
tail -n 1 <<<"$out" | grep "run Release again with the commit box blank; it takes ${X2:0:12}" >/dev/null \
  || fail "the refusal must say to leave the commit box blank and which commit that releases: $out"
# The checked commit is not labelled for another version: blank would be refused by the label gate, so the refusal must
# not say "leave the box blank"; it says the Release Manager records a check on a commit that holds the labels (1 Dec 2026:
# the recorded commit, 7f5e287a, came before the beta.4 labels).
out="$(run 0.1.0-beta.5 "$HEAD8" "$PREV")" && fail "should be refused"
tail -n 1 <<<"$out" | grep "${X2:0:12}, does not hold the \"In image 0.1.0-beta.5\" labels" >/dev/null || fail "should say the checked commit lacks the labels: $out"
tail -n 1 <<<"$out" | grep "commit box blank; it takes" >/dev/null && fail "must not send the owner to a press the label gate refuses: $out"
tail -n 1 <<<"$out" | grep "Record it on a commit that holds the labels" >/dev/null || fail "should say where to record the check: $out"
# A blank box takes the newest covered commit, and that commit passes the whole gate.
got="$(cd "$G" && "$GATE" newest-covered)" || fail "newest-covered must find X2 once the line is read from main"
[ "$got" = "$X2" ] || fail "newest-covered should be X2 ($X2), got $got"
run 0.1.0-beta.4 "$X2" "$PREV" >/dev/null || fail "X2 must pass the whole gate: $(run 0.1.0-beta.4 "$X2" "$PREV")"
# The line's own commit and later commits are not covered (code merged before them), and that is correct.
out="$(cd "$G" && "$GATE" covered "$L2" 2>&1)" && fail "L2 follows unchecked code and must not be covered"
grep -q "a later commit changed apps/server/src/a.ts" <<<"$out" || fail "L2's reason should name the unchecked code: $out"
# PREV is older than the newest check but was itself recorded as checked in case 5, so it stays covered (BOS-5090). A
# commit older than every recorded check is refused: section 11.
out="$(cd "$G" && "$GATE" covered "$PREV^{commit}" 2>&1)" || fail "PREV was recorded as checked once, so it is covered: $out"
# RCA-012 G3: the check still counts when far more than 30 commits have merged after it (main merges 30 in about 9 hours;
# the 30 Nov check was 58 merges back by the 1 Dec weekly run). Before, only main's newest 30 were looked at.
for i in $(seq 1 35); do echo "code 4.$i" >"$G/apps/server/src/a.ts"; commit "code merge $i after the check" >/dev/null; done
git -C "$G" update-ref refs/remotes/origin/main "$(git -C "$G" rev-parse HEAD)"
got="$(cd "$G" && "$GATE" newest-covered 2>&1)" || fail "a check 37 merges back must still be found: $got"
[ "$got" = "$X2" ] || fail "newest-covered 37 merges on should still be X2 ($X2), got $got"
out="$(run 0.1.0-beta.4 "$(git -C "$G" rev-parse HEAD)" "$PREV")" && fail "main's head is unchecked: $out"
tail -n 1 <<<"$out" | grep "commit box blank; it takes ${X2:0:12}" >/dev/null || fail "the refusal 37 merges on should still offer X2: $out"
# A workflow file changes on main after X2: X2 can no longer be released (GitHub's 403, BOS-2602), so a blank box must not
# take it (RCA-012 H3); the reason says so.
mkdir -p "$G/.github/workflows"; echo "on: push" >"$G/.github/workflows/release.yml"; WF="$(commit "a workflow change")"
git -C "$G" update-ref refs/remotes/origin/main "$WF"
out="$(cd "$G" && "$GATE" newest-covered 2>&1)" && fail "a checked commit older than a workflow change must not be offered: $out"
grep -q "main's workflow files changed after it" <<<"$out" || fail "should say the workflow files changed: $out"
# A check recorded after the workflow change: the newest covered commit is the docs-only line commit after it, never the
# code commit on main's head.
echo "code 5" >"$G/apps/server/src/a.ts"; C5="$(commit "code")"
changelog "$C5" "- A new thing you will notice."; L5="$(commit "docs checked up to C5")"
echo "code 6" >"$G/apps/server/src/a.ts"; HEAD9="$(commit "more code")"
git -C "$G" update-ref refs/remotes/origin/main "$HEAD9"
got="$(cd "$G" && "$GATE" newest-covered 2>&1)" || fail "C5 and its docs-only line commit are covered: $got"
[ "$got" = "$L5" ] || fail "newest-covered should be the docs-only line commit L5 ($L5), not the code head, got $got"
# No usable record at all (the line names a commit that isn't in the history): plain words, what to do.
changelog 0123456789abcdef0123456789abcdef01234567 "- A new thing you will notice."; HEAD10="$(commit "a line naming an unknown commit")"
git -C "$G" update-ref refs/remotes/origin/main "$HEAD10"
out="$(cd "$G" && "$GATE" newest-covered 2>&1)" && fail "a record naming an unknown commit covers nothing: $out"
grep -q "is not in this repository's history" <<<"$out" || fail "should say the recorded commit is unknown: $out"
grep -q "the Release Manager must compare the docs with a newer main commit" <<<"$out" || fail "should say who acts: $out"
grep -q "press Release again with the commit box blank" <<<"$out" || fail "should say what to press after: $out"
# The ref is read from RELEASE_DOCS_RECORD_REF; a missing ref falls back to the released commit's own tree (the old rule).
out="$(cd "$G" && RELEASE_DOCS_RECORD_REF=refs/remotes/origin/nothing "$GATE" covered "$X2" 2>&1)" \
  && fail "with no record ref, X2's own tree has no line for X2 and must not be covered"
grep -q "docs were last checked up to ${CODE:0:12}" <<<"$out" || fail "the fallback reads X2's own line (checked up to CODE): $out"
git -C "$G" update-ref -d refs/remotes/origin/main

# --- 10. the public known issues list (rule 4) -----------------------------------------------------------------------
echo "Status: beta." >"$G/README.md"
# A list checked before the previous release is refused, naming both dates and what to do.
known_issues "2020-01-01"
KI_STALE="$(commit "known issues last checked long ago")"
changelog "$KI_STALE" "- A new thing you will notice."
STALE_KI="$(commit "docs checked on a stale known issues list")"
out="$(run 0.1.0-beta.3 "$STALE_KI" "$PREV")" && fail "a known issues list older than the previous release must fail: $out"
tail -n 1 <<<"$out" | grep "known issues list is older than the previous release (2020-01-01 before " >/dev/null || fail "the one-line reason should name both dates: $out"
grep -q "re-check every entry, update \"checked:\" in apps/site/src/guides/known-issues.md" <<<"$out" || fail "the refusal should say what to do: $out"
# Checked on the previous release's commit date is not older than it, so it passes.
PREV_DATE="$(git -C "$G" show -s --format=%cs "$PREV")"
known_issues "$PREV_DATE"
KI_FRESH="$(commit "known issues re-checked on the previous release date")"
changelog "$KI_FRESH" "- A new thing you will notice."
FRESH_KI="$(commit "docs checked on a fresh known issues list")"
out="$(run 0.1.0-beta.3 "$FRESH_KI" "$PREV")" || fail "a known issues list checked on the previous release date should pass: $out"
grep -q "ok for 0.1.0-beta.3 (beta)" <<<"$out" || fail "pass line: $out"
# A first release has no previous release to compare with, but the page still needs a valid checked date.
out="$(run 0.1.0-beta.1 "$FRESH_KI" "")" || fail "a first release with a valid known issues date should pass: $out"
# Missing or impossible dates are refused even on a first release.
known_issues ""
KI_NODATE="$(commit "known issues with no checked date")"
changelog "$KI_NODATE" "- A new thing you will notice."
NODATE_KI="$(commit "docs checked with no known issues date")"
out="$(run 0.1.0-beta.3 "$NODATE_KI" "$PREV")" && fail "a known issues page with no checked date must fail: $out"
grep -q 'has no "checked: YYYY-MM-DD" line in its front matter' <<<"$out" || fail "should say the checked date line is missing: $out"
known_issues "2026-02-30"
KI_BADDATE="$(commit "known issues with an impossible checked date")"
changelog "$KI_BADDATE" "- A new thing you will notice."
BADDATE_KI="$(commit "docs checked with an impossible known issues date")"
out="$(run 0.1.0-beta.3 "$BADDATE_KI" "$PREV")" && fail "a known issues page with an impossible checked date must fail: $out"
grep -q 'which is not a real date' <<<"$out" || fail "should say the checked date is not a real date: $out"
rm "$G/apps/site/src/guides/known-issues.md"
KI_MISSING="$(commit "known issues page deleted")"
changelog "$KI_MISSING" "- A new thing you will notice."
MISSING_KI="$(commit "docs checked with no known issues page")"
out="$(run 0.1.0-beta.3 "$MISSING_KI" "$PREV")" && fail "a release with no known issues page must fail: $out"
grep -q 'apps/site/src/guides/known-issues.md is missing' <<<"$out" || fail "should say the known issues page is missing: $out"
known_issues "$(date -u +%F)"
# BOS-4397: rule 4 reads known-issues.md from main (record_ref), not from the released commit. The Monday docs-vs-code
# check lands the refreshed list on main after the commit Tuesday's release picks, so a stale list at the released commit
# with a fresh list on main passes; a stale list on main is still refused.
git -C "$G" update-ref -d refs/remotes/origin/main 2>/dev/null || true
echo "Status: beta." >"$G/README.md"
known_issues "2020-01-01"
changelog "" "- A new thing you will notice."
X_KI="$(commit "code with last week's known issues list")"
changelog "$X_KI" "- A new thing you will notice."
known_issues "$(date -u +%F)"
Y_KI="$(commit "Monday docs check: refreshed known issues list on main")"
git -C "$G" update-ref refs/remotes/origin/main "$Y_KI"
out="$(run 0.1.0-beta.3 "$X_KI" "$PREV")" || fail "a stale list at the released commit with a fresh list on main must pass: $out"
grep -q "ok for 0.1.0-beta.3 (beta)" <<<"$out" || fail "pass line: $out"
known_issues "2020-01-01"
Z_KI="$(commit "a stale known issues list on main")"
git -C "$G" update-ref refs/remotes/origin/main "$Z_KI"
out="$(run 0.1.0-beta.3 "$X_KI" "$PREV")" && fail "a stale known issues list on main must fail: $out"
tail -n 1 <<<"$out" | grep "known issues list is older than the previous release (2020-01-01 before " >/dev/null || fail "the stale main refusal should name both dates: $out"

# --- 11. BOS-5090: a check recorded after QA walked a commit does not take that commit away -----------------------------
G="$S/repo11"; mkdir -p "$G/apps/server/src" "$G/apps/site/src/guides" "$G/docs/qa-passes"
git -C "$G" init -q -b main
git -C "$G" config user.email t@example.com; git -C "$G" config user.name t
echo "Status: beta." >"$G/README.md"; known_issues "$(date -u +%F)"; echo "code 1" >"$G/apps/server/src/a.ts"
changelog "" ""; P11="$(commit "the last release")"; echo "$P11" >"$S/fake/target"
echo "code 2" >"$G/apps/server/src/a.ts"; C11="$(commit "code")"
changelog "$C11" "- A new thing you will notice."; W="$(commit "docs checked: the commit QA walks")"
echo "code 3" >"$G/apps/server/src/a.ts"; C12="$(commit "code after the walk")"
git -C "$G" update-ref refs/remotes/origin/main "$C12"
out="$(cd "$G" && "$GATE" covered "$C12" 2>&1)" && fail "code after the check is still not covered: $out"
# The newer check lands through a merge commit, as the merge queue lands it.
git -C "$G" checkout -q -b docs-check
changelog "$C12" "- A new thing you will notice."; commit "a newer docs check" >/dev/null
git -C "$G" checkout -q main
git -C "$G" merge -q --no-ff -m "merge the docs check" docs-check
git -C "$G" update-ref refs/remotes/origin/main "$(git -C "$G" rev-parse HEAD)"
out="$(cd "$G" && "$GATE" covered "$W" 2>&1)" || fail "the walked commit stays covered after a newer check: $out"
out="$(run 0.1.0-beta.3 "$W" "$P11")" || fail "the walked commit still passes the whole gate: $out"
# P11 holds none of the commits ever recorded as checked, so no earlier check may stand in for it.
out="$(cd "$G" && "$GATE" covered "$P11" 2>&1)" && fail "a commit older than every recorded check is refused: $out"
grep -q "newer than ${P11:0:12}" <<<"$out" || fail "should say the check is newer than the commit: $out"
# A walked commit that no check ever covered: the refusal asks for a check of that commit, never offers a newer one.
for step in install first-run add-subscription task update screens; do echo "- [pass] $step"; done >"$S/steps"
{ printf 'Version: 0.1.0-beta.3\nCommit: %s\n\n' "$C12"; cat "$S/steps"; } >"$G/docs/qa-passes/0.1.0-beta.3.md"
echo "code 4" >"$G/apps/server/src/a.ts"; changelog "$C11" "- A new thing you will notice."
git -C "$G" add -A; git -C "$G" commit -qm "QA's pass" --author="Test - QA <t@example.com>"
git -C "$G" update-ref refs/remotes/origin/main "$(git -C "$G" rev-parse HEAD)"
out="$(run 0.1.0-beta.3 "$C12" "$P11")" && fail "an unchecked walked commit is refused: $out"
tail -n 1 <<<"$out" | grep "compare the docs with ${C12:0:12} itself" >/dev/null || fail "should ask for a check of the walked commit: $out"
tail -n 1 <<<"$out" | grep "newer main commit" >/dev/null && fail "must not ask for a check of a newer commit: $out"
out="$(run 0.1.0-beta.3 "$(git -C "$G" rev-parse HEAD)" "$P11")" && fail "main's head is refused: $out"
tail -n 1 <<<"$out" | grep "QA passed ${C12:0:12} for 0.1.0-beta.3" >/dev/null || fail "should point at the walked commit: $out"

echo "release-docs-gate.test.sh: ok"
