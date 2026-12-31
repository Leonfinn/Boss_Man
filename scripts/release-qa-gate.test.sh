#!/usr/bin/env bash
# Tests for scripts/release-qa-gate.sh (BOS-5090) on a throw-away git repository: no GitHub, no network. A release goes on
# only with QA's full pass for that exact version and commit; a failed or partly finished walk is not a pass.
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GATE="$REPO_ROOT/scripts/release-qa-gate.sh"
S="$(mktemp -d)"; trap 'rm -rf "$S"' EXIT
fail() { echo "release-qa-gate.test.sh: FAIL: $*" >&2; exit 1; }
# An agent's session names the author in the environment, which would override the repository's own settings below.
unset GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL

G="$S/repo"; mkdir -p "$G"
git -C "$G" init -q -b main
git -C "$G" config user.email t@example.com; git -C "$G" config user.name "Dev - Developer"
echo one >"$G/code"; git -C "$G" add -A; git -C "$G" commit -qm one
OLD="$(git -C "$G" rev-parse HEAD)"
echo two >"$G/code"; git -C "$G" commit -qam two
WALKED="$(git -C "$G" rev-parse HEAD)"
git -C "$G" update-ref refs/remotes/origin/main "$WALKED"

V=0.1.0-beta.9
gate() { (cd "$G" && "$GATE" "$@" 2>&1); }
# A filled-in record: the blank template with every step ticked.
full() { gate template "${1:-$V}" "${2:-$WALKED}" | sed 's/^- \[ \]/- [pass]/'; }
# Puts the text on main as the record of version $V, committed under the name $2.
record() {
  local text="$1" who="${2:-Quinn - QA}"
  git -C "$G" reset -q --hard "$WALKED"
  mkdir -p "$G/docs/qa-passes"; printf '%s\n' "$text" >"$G/docs/qa-passes/$V.md"
  git -C "$G" add -A; git -C "$G" commit -q --author="$who <qa@example.com>" -m record
  git -C "$G" update-ref refs/remotes/origin/main HEAD
}
refused() { # <what the last line must hold> [sha]
  local out rc=0 last
  out="$(gate check "$V" "${2:-$WALKED}")" || rc=$?
  [ "$rc" = 1 ] || fail "should refuse ($1), exit $rc: $out"
  last="$(echo "$out" | tail -n 1)"
  case "$last" in "Release blocked: "*"$1"*) ;; *) fail "the last line should say '$1', got: $out" ;; esac
  [ "${3:-}" = keeps-commit ] || ! gate commit "$V" >/dev/null || [ "${2:-$WALKED}" != "$WALKED" ] || fail "a record that is not a pass must name no commit ($1)"
}

# 1. No record at all.
refused "QA has not passed version $V"

# 2. The blank template, unfilled, is not a pass.
record "$(gate template "$V" "$WALKED")"
refused "not passed: - [ ] install"

# 3. A full pass: the release goes on, and says who recorded it.
record "$(full)"
out="$(gate check "$V" "$WALKED")" || fail "a full pass must go on: $out"
case "$out" in *"QA pass read for version $V at commit $WALKED, recorded by Quinn - QA"*) ;; *) fail "should say what it read: $out" ;; esac
[ "$(gate commit "$V")" = "$WALKED" ] || fail "commit should print the walked commit"
# 3b. The same with Windows line ends.
record "$(full | sed 's/$/\r/')"
gate check "$V" "$WALKED" >/dev/null || fail "CRLF must not matter"

# 4. The pass names another commit, older or newer than the one being released.
record "$(full)"
refused "QA passed commit $WALKED for $V, not $OLD" "$OLD"
case "$(gate check "$V" "$OLD" || true)" in *"Run Release with $WALKED in the commit box"*) ;; *) fail "should say which commit to release" ;; esac
# The commit that holds the record itself was not walked either.
refused "QA passed commit $WALKED" "$(git -C "$G" rev-parse origin/main)"

# 5. The pass is for another version.
record "$(full 0.1.0-beta.8)"
refused "is for version '0.1.0-beta.8', not $V"

# 6. A failed or partly finished walk.
record "$(full | sed 's/^- \[pass\] task/- [fail] task/')"
refused "not passed: - [fail] task"
record "$(full | sed 's/^- \[pass\] update/- [ ] update/')"
refused 'no "- [pass] update" line'
record "$(full | grep -v '^- \[pass\] screens')"
refused 'no "- [pass] screens" line'
record "$(full)
- [fail] backups: the backup did not restore"
refused "not passed: - [fail] backups"
record "$(full | grep -v '^Commit:')"
refused 'exactly one "Commit:" line'
record "$(full)
Commit: $OLD"
refused 'exactly one "Commit:" line'

# 7. Only QA gives the pass.
record "$(full)" "Rowan - Release Manager"
refused "last changed by 'Rowan - Release Manager', not by QA"
# Someone else editing QA's record takes the pass away.
record "$(full)"
echo "note" >>"$G/docs/qa-passes/$V.md"; git -C "$G" commit -qam edit; git -C "$G" update-ref refs/remotes/origin/main HEAD
refused "last changed by 'Dev - Developer'"
# 7b. A QA record merged into main by someone else's merge commit still counts as QA's.
git -C "$G" reset -q --hard "$WALKED"
git -C "$G" checkout -q -b qa-walk
mkdir -p "$G/docs/qa-passes"; full >"$G/docs/qa-passes/$V.md"
git -C "$G" add -A; git -C "$G" commit -q --author="Quinn - QA <qa@example.com>" -m record
git -C "$G" checkout -q main
git -C "$G" update-ref refs/remotes/origin/main "$WALKED"
# 8. A pass that is only on a branch is not on main.
refused "QA has not passed version $V"
git -C "$G" merge -q --no-ff -m "Merge the QA walk" qa-walk
git -C "$G" update-ref refs/remotes/origin/main HEAD
gate check "$V" "$WALKED" >/dev/null || fail "a merged QA record must count: $(gate check "$V" "$WALKED" || true)"

# 9. A version that is not a version never becomes a path.
rc=0; gate check ../../etc "$WALKED" >/dev/null || rc=$?
[ "$rc" = 2 ] || fail "a made-up version must be refused, exit $rc"

echo "release-qa-gate.test.sh: ok"
