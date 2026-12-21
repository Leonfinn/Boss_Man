#!/usr/bin/env bash
# Tests for scripts/docs-record-gate.sh (BOS-4158) on a throw-away git repository: a branch that moves the "Docs checked
# up to" line to a commit Release cannot use is refused before it can merge, with the plain reason; a line that main
# already had is not re-judged; the 19979be94 case (release run #11, 10 Dec 2026) is replayed. No network: the commit is
# judged by a fake release-candidate.sh that says pass or fail for the commits this test names.
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GATE="$REPO_ROOT/scripts/docs-record-gate.sh"
S="$(mktemp -d)"; trap 'rm -rf "$S"' EXIT
fail() { echo "docs-record-gate.test.sh: FAIL: $*" >&2; exit 1; }
mkdir -p "$S/bin"

# A fake release-candidate.sh: docs-record <sha> passes for the commits in $S/ready and fails with a reason for the rest.
cat >"$S/bin/fake-candidate.sh" <<'EOF'
#!/usr/bin/env bash
[ "$1" = docs-record ] || { echo "fake: only docs-record" >&2; exit 99; }
sha="$2"
if [ -e "$READY/$sha" ]; then
  echo "${sha:0:12} can be released now, so the \"Docs checked up to\" line may name it."
  exit 0
fi
if [ -e "$BADCI/$sha" ]; then why="no green CI run"; else why="images missing"; fi
echo "The \"Docs checked up to\" line must not name ${sha:0:12}: $why. Record a commit the release-candidate check says can be released (scripts/release-candidate.sh newest)."
exit 1
EOF
chmod +x "$S/bin/fake-candidate.sh"
mkdir -p "$S/ready" "$S/badci"

G="$S/repo"; mkdir -p "$G/apps/server/src"
git -C "$G" init -q -b main
git -C "$G" config user.email t@example.com; git -C "$G" config user.name t
CL() { # $1 = checked sha (or empty), $2 = bullet lines
  { printf "# What's new\n\n"; [ -z "$1" ] || printf '<!-- Docs checked up to %s -->\n\n' "$1"; printf '## 8 January 2026\n\n%s\n\n## 1 January 2026\n\n- Old line.\n' "$2"; } >"$G/CHANGELOG.md"
}
commit() { git -C "$G" add -A; git -C "$G" commit -qm "$1"; git -C "$G" rev-parse HEAD; }

echo "code 1" >"$G/apps/server/src/a.ts"
CL "" "- A new thing you will notice."
PREV="$(commit "the last release")"
git -C "$G" update-ref refs/remotes/origin/main "$PREV"

# A branch moves the line to a commit the fake says can be released: the gate passes.
echo "code 2" >"$G/apps/server/src/a.ts"; GOOD="$(commit "code change")"; : >"$S/ready/$GOOD"
git -C "$G" checkout -q -b branch1
CL "$GOOD" "- A new thing you will notice."
commit "docs checked up to a good commit" >/dev/null

run() { (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" READY="$S/ready" BADCI="$S/badci" \
  RELEASE_CANDIDATE_SH="$S/bin/fake-candidate.sh" RELEASE_DOCS_BRANCH=origin/main "$GATE" "$@" 2>&1); }

out="$(run check)" || fail "a branch naming a good commit should pass: $out"
echo "$out" | grep -q "can be released now" || fail "the pass line should say so: $out"

# The 19979be94 case: a branch moves the line to a commit with no green CI run (and no images). Refused, before merge, with
# the plain reason, and the file is never silently accepted.
git -C "$G" checkout -q main
echo "code 3" >"$G/apps/server/src/a.ts"; BAD="$(commit "the commit run #11 named")"; : >"$S/badci/$BAD"
git -C "$G" checkout -q -b branch2
CL "$BAD" "- A new thing you will notice."
commit "docs checked up to a commit release cannot use" >/dev/null
out="$(run check)" && fail "a branch naming a commit with no green CI run must be refused: $out"
echo "$out" | grep -q "must not name ${BAD:0:12}: no green CI run" || fail "the refusal should give the real reason: $out"
echo "$out" | grep -q "docs-record-gate: this branch moves" || fail "the gate should say the branch is refused: $out"

# A line that main already had is not re-judged: only a line this branch changes is checked. A branch that leaves an old
# (now stale) line alone touches code and passes here; the weekly pick is what judges main's line later.
git -C "$G" checkout -q main
# main's line names PREV (a good commit for this test), and a branch changes only code.
: >"$S/ready/$PREV"
CL "$PREV" "- A new thing you will notice."
git -C "$G" add -A; git -C "$G" commit -qm "main records a check"; MAIN2="$(git -C "$G" rev-parse HEAD)"
git -C "$G" update-ref refs/remotes/origin/main "$MAIN2"
git -C "$G" checkout -q -b branch3
echo "code 4" >"$G/apps/server/src/a.ts"; commit "a code change only" >/dev/null
out="$(run check)" || fail "a branch that leaves main's line alone should pass: $out"
echo "$out" | grep -q "did not change" || fail "the pass should say the line did not change: $out"

# A branch that leaves a stale line where it was is fine, even if that line names a commit the fake now says is bad (main
# has moved on): the branch did not change it, so it is not this branch's problem.
git -C "$G" checkout -q main
git -C "$G" checkout -q -b branch4
echo "code 5" >"$G/apps/server/src/a.ts"; commit "another code change only" >/dev/null
out="$(run check)" || fail "an unchanged stale line must not refuse a code branch: $out"

# A branch that adds a second line is refused (the release gate refuses a file with two).
git -C "$G" checkout -q main
git -C "$G" checkout -q -b branch5
CL "$PREV" "- A new thing you will notice."
printf '\n<!-- Docs checked up to %s -->\n' "$(printf 'a%.0s' $(seq 1 40))" >>"$G/CHANGELOG.md"
commit "two docs-checked lines" >/dev/null
out="$(run check)" && fail "two lines must be refused: $out"
echo "$out" | grep -q "exactly one" || fail "the refusal should say a file has one line: $out"

# record: writing the line for a good commit replaces the one line (never adds a second), and refuses a bad commit.
git -C "$G" checkout -q main
: >"$S/ready/$GOOD"
echo "code 6" >"$G/apps/server/src/a.ts"; commit "before record" >/dev/null
rec() { (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" READY="$S/ready" BADCI="$S/badci" \
  RELEASE_CANDIDATE_SH="$S/bin/fake-candidate.sh" "$GATE" "$@" 2>&1); }
rec record "$GOOD" >/dev/null || fail "record should write a good commit's line"
[ "$(grep -c '^<!-- Docs checked up to ' "$G/CHANGELOG.md")" = 1 ] || fail "record must keep exactly one line"
grep -q "^<!-- Docs checked up to $GOOD -->$" "$G/CHANGELOG.md" || fail "record should name the good commit"
rec record "$BAD" >/dev/null && fail "record must refuse a commit the release cannot use"
[ "$(grep -c '^<!-- Docs checked up to ' "$G/CHANGELOG.md")" = 1 ] || fail "a refused record must not change the file"

# record --label: the line and this week's "In image <version>" labels are written in one step, on the same file (criterion
# 4), so a label cannot claim a version for work the recorded commit does not hold. The label command is the real
# scripts/changelog-label.sh, which the test points at with CHANGELOG_LABEL_SH.
git -C "$G" checkout -q main
: >"$S/ready/$GOOD"
printf "# What's new\n\n## 8 January 2026\n\n**Not in an image yet:** \n\n- A new thing you will notice.\n\n## 1 January 2026\n\n- Old line.\n" >"$G/CHANGELOG.md"
commit "before record --label" >/dev/null
rec2() { (cd "$G" && env -i PATH="$S/bin:$PATH" HOME="$S" TMPDIR="$S" READY="$S/ready" BADCI="$S/badci" \
  RELEASE_CANDIDATE_SH="$S/bin/fake-candidate.sh" CHANGELOG_LABEL_SH="$REPO_ROOT/scripts/changelog-label.sh" \
  "$GATE" "$@" 2>&1); }
out="$(rec2 record --label 0.1.0-beta.9 "$GOOD")" || fail "record --label should write the line and the labels: $out"
grep -q "^<!-- Docs checked up to $GOOD -->$" "$G/CHANGELOG.md" || fail "record --label should still write the line"
grep -q '^\*\*In image 0.1.0-beta.9\*\*$' "$G/CHANGELOG.md" || fail "record --label should write the In image label: $(cat "$G/CHANGELOG.md")"
echo "$out" | grep -q "commit both in one change" || fail "record --label should say to commit both together: $out"
# A bad version is refused by the label command, and the caller is told to fix it by hand in the same commit.
out="$(rec2 record --label not-a-version "$GOOD")" && fail "record --label should refuse a bad version: $out"
echo "$out" | grep -q "by hand in the same commit" || fail "a refused label should tell the caller to fix it by hand: $out"

echo "docs-record-gate.test.sh: ok"
