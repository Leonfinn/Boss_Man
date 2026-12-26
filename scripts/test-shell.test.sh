#!/usr/bin/env bash
# test-shell.sh runs each test in a scrubbed environment (DR-025): a variable set in the caller must not reach the test.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
fail() { echo "test-shell.test.sh: FAIL: $*" >&2; exit 1; }
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
# shellcheck disable=SC2016  # the fake test body is meant to be written unexpanded
printf '#!/usr/bin/env bash\n[ -z "${BOSSMAN_MERGE_CHECK:-}" ] || { echo "leaked BOSSMAN_MERGE_CHECK"; exit 1; }\n[ -z "${SOME_OTHER_VAR:-}" ] || exit 1\n' >"$t/fake.test.sh"
chmod +x "$t/fake.test.sh"
rc=0; out=$(env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" BOSSMAN_MERGE_CHECK=1 SOME_OTHER_VAR=x scripts/test-shell.sh "$t/fake.test.sh" 2>&1) || rc=$?
[ "$rc" = 0 ] || fail "the fake test saw the caller's variables (exit $rc): $out"
# The fake test really does fail when the variable is present, so the pass above means something.
rc=0; BOSSMAN_MERGE_CHECK=1 "$t/fake.test.sh" >/dev/null 2>&1 || rc=$?
[ "$rc" = 1 ] || fail "control: the fake test should exit 1 with BOSSMAN_MERGE_CHECK set, got $rc"
# A named opt-in does reach the test (BOS-4711): dropped, CI's real move-guide run would silently use the fake docker.
# shellcheck disable=SC2016  # the fake test body is meant to be written unexpanded
printf '#!/usr/bin/env bash\n[ "${MOVE_GUIDE_REAL:-}" = 1 ]\n' >"$t/optin.test.sh"; chmod +x "$t/optin.test.sh"
rc=0; out=$(MOVE_GUIDE_REAL=1 scripts/test-shell.sh "$t/optin.test.sh" 2>&1) || rc=$?
[ "$rc" = 0 ] || fail "MOVE_GUIDE_REAL did not reach the test (exit $rc): $out"
# A failing test is named in the output with its exit code (BOS-1641).
printf '#!/usr/bin/env bash\nexit 3\n' >"$t/bad.test.sh"; chmod +x "$t/bad.test.sh"
rc=0; out=$(scripts/test-shell.sh "$t/bad.test.sh" 2>&1) || rc=$?
[ "$rc" = 3 ] || fail "a failing test should pass its exit code on, got $rc"
case "$out" in *"test-shell: FAILED $t/bad.test.sh (exit 3)"*) ;; *) fail "the failing test is not named: $out" ;; esac
# On GitHub the failure also becomes an annotation with the test's last output lines, filed under the test's path (BOS-2758:
# the merge gate reads the path to tell a one-off in a test the branch doesn't touch from the branch's own failure).
printf '#!/usr/bin/env bash\necho "boom detail"\nexit 4\n' >"$t/ann.test.sh"; chmod +x "$t/ann.test.sh"
rc=0; out=$(GITHUB_ACTIONS=true scripts/test-shell.sh "$t/ann.test.sh" 2>&1) || rc=$?
[ "$rc" = 4 ] || fail "annotated failing test should exit 4, got $rc"
case "$out" in *"::error file=$t/ann.test.sh,title=test-shell FAILED $t/ann.test.sh (exit 4)::"*"boom detail"*) ;; *) fail "no annotation with the test's path and output: $out" ;; esac
# BOS-2890: on GitHub a test with root-only cases runs a second time through password-free sudo, with SHELL_TEST_AS_ROOT=1,
# from test-shell.sh itself (GitHub's run before review uses main's workflows, so a workflow step would first run after
# sign-off). A fake sudo on PATH stands in for root: it logs its arguments and runs the command (the "-n" dropped).
mkdir "$t/bin"
# shellcheck disable=SC2016  # the fake sudo is meant to be written unexpanded
printf '#!/usr/bin/env bash\necho "$*" >>"%s/sudo.log"\n[ "$1" = -n ] && shift\nexec "$@"\n' "$t" >"$t/bin/sudo"; chmod +x "$t/bin/sudo"
# shellcheck disable=SC2016  # the fake test body is meant to be written unexpanded
printf '#!/usr/bin/env bash\necho "run root=${SHELL_TEST_AS_ROOT:-no}" >>"%s/runs.log"\n' "$t" >"$t/rooty.test.sh"; chmod +x "$t/rooty.test.sh"
rc=0; out=$(PATH="$t/bin:$PATH" GITHUB_ACTIONS=true TEST_SHELL_ROOT_TESTS="$t/rooty.test.sh" scripts/test-shell.sh "$t/fake.test.sh" "$t/rooty.test.sh" 2>&1) || rc=$?
[ "$rc" = 0 ] || fail "root run on GitHub should pass (exit $rc): $out"
[ "$(cat "$t/runs.log")" = "$(printf 'run root=no\nrun root=1')" ] || fail "the root-only test should run once plainly, then once as root: $(cat "$t/runs.log")"
grep -q "SHELL_TEST_AS_ROOT=1 $t/rooty.test.sh" "$t/sudo.log" || fail "the root run should go through sudo: $(cat "$t/sudo.log")"
! grep -q "fake.test.sh" "$t/sudo.log" || fail "only the listed test runs as root: $(cat "$t/sudo.log")"
# Off GitHub (a laptop, our runners, the merge gate) nothing runs through sudo.
rm -f "$t/runs.log" "$t/sudo.log"
rc=0; out=$(env -u GITHUB_ACTIONS PATH="$t/bin:$PATH" TEST_SHELL_ROOT_TESTS="$t/rooty.test.sh" scripts/test-shell.sh "$t/rooty.test.sh" 2>&1) || rc=$?
[ "$rc" = 0 ] || fail "plain run should pass (exit $rc): $out"
[ "$(cat "$t/runs.log")" = "run root=no" ] || fail "off GitHub the test must run once, not as root: $(cat "$t/runs.log")"
[ ! -e "$t/sudo.log" ] || fail "off GitHub nothing may go through sudo: $(cat "$t/sudo.log")"
# On GitHub with no password-free sudo the run fails, naming why, instead of quietly skipping the root-only cases.
printf '#!/usr/bin/env bash\nexit 1\n' >"$t/bin/sudo"
rc=0; out=$(PATH="$t/bin:$PATH" GITHUB_ACTIONS=true TEST_SHELL_ROOT_TESTS="$t/rooty.test.sh" scripts/test-shell.sh "$t/rooty.test.sh" 2>&1) || rc=$?
[ "$rc" = 1 ] || fail "no sudo on GitHub should fail, got $rc: $out"
case "$out" in *"no password-free sudo"*) ;; *) fail "the missing sudo is not named: $out" ;; esac
echo "test-shell.test.sh: ok"
