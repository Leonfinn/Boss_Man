#!/usr/bin/env bash
# The shell scripts' own tests (none needs Docker). CI and scripts/check-all.sh both run this; every tracked *.test.sh runs.
# Each test runs in a scrubbed environment (DR-025): only PATH, HOME, TMPDIR and LANG, so a variable the merge gate
# sets (such as BOSSMAN_MERGE_CHECK) cannot change a test's result. Arguments replace the default test list (used by test-shell.test.sh).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# Every tracked *.test.sh runs (git ls-files); nothing needs adding to a list. Skip list: one "path  # reason" per entry.
skip=(
  # (empty: every tracked test runs)
)
tests=()
while IFS= read -r f; do
  for s in ${skip[@]+"${skip[@]}"}; do [ "$f" != "$s" ] || continue 2; done
  tests+=("$f")
done < <(git ls-files '*.test.sh')
[ "$#" -eq 0 ] || tests=("$@")
# BOS-3241: the tests are written for GNU Awk. On a machine whose awk is mawk (a stale check-worker or runner image) some
# fail for that reason alone, and it looks like broken code on every branch. Say which awk this is, and when it is not GNU
# Awk stop with a machine-fault line before any test runs (scripts/check-awk.sh). TEST_SHELL_ANY_AWK=1 lets a person run anyway.
if [ "${#tests[@]}" -gt 0 ]; then
  awk_rc=0
  scripts/check-awk.sh --require || awk_rc=$?
  if [ "$awk_rc" -eq 3 ]; then
    echo "test-shell: FAILED: machine fault, no shell test ran (see the line above); this is not a test failure" >&2
    exit 3
  fi
  [ "$awk_rc" -eq 0 ] || exit "$awk_rc"
fi
# BOS-2890: tests with root-only cases (the reporter's drop of privileges, the deploy lock and the fds). On GitHub, where
# the runner has password-free sudo, each of these runs a second time as root with SHELL_TEST_AS_ROOT=1; elsewhere (a
# laptop, our runners, the merge gate) only the ordinary run happens and those cases print "skipped: not root". The
# switch lives here, not in a workflow step, because GitHub's run before review uses main's workflows but this branch's
# scripts: a new step would first run on the merge copy, after sign-off. TEST_SHELL_ROOT_TESTS overrides the list for
# test-shell.test.sh.
read -r -a root_tests <<<"${TEST_SHELL_ROOT_TESTS:-scripts/host-deployer.test.sh scripts/host-deployer-sweep.test.sh scripts/host-deployer-backup-modes.test.sh}"
as_root=0
if [ -n "${GITHUB_ACTIONS:-}" ] && [ "$EUID" -ne 0 ] && [ -z "${SHELL_TEST_AS_ROOT:-}" ]; then
  for t in "${tests[@]}"; do
    for r in "${root_tests[@]}"; do [ "$t" != "$r" ] || as_root=1; done
  done
  # A root-only case that quietly skips on GitHub would prove nothing, so no sudo there is a failure, not a skip.
  if [ "$as_root" = 1 ] && ! sudo -n true; then
    echo "test-shell: FAILED: GitHub has no password-free sudo, so the root-only cases of ${root_tests[*]} cannot run" >&2
    exit 1
  fi
fi
for t in "${tests[@]}"; do
  # CADDY is the one named opt-in: caddy-edge.test.sh skips without it, and CI points it at the caddy binary.
  extra=()
  [ -z "${CADDY:-}" ] || extra+=("CADDY=$CADDY")
  # The real-install opt-ins of install-images.test.sh (BOS-974): without INSTALL_RELEASE_JSON it only reads the compose file.
  [ -z "${INSTALL_RELEASE_JSON:-}" ] || extra+=("INSTALL_RELEASE_JSON=$INSTALL_RELEASE_JSON")
  [ -z "${INSTALL_REGISTRY:-}" ] || extra+=("INSTALL_REGISTRY=$INSTALL_REGISTRY")
  # BOS-2528: also run the helper move (launcher recreated, failing guard check) on the live stack.
  [ -z "${INSTALL_HELPER_MOVE:-}" ] || extra+=("INSTALL_HELPER_MOVE=$INSTALL_HELPER_MOVE")
  # BOS-4285: also run the live blue/green swap, request-loop flip, spec parity and updater self-update on the live stack.
  [ -z "${INSTALL_UPDATER_LIVE:-}" ] || extra+=("INSTALL_UPDATER_LIVE=$INSTALL_UPDATER_LIVE")
  # BOS-4985: skip the password-reset check only for older releases made before dist/reset-password.js existed.
  [ -z "${INSTALL_BEFORE_RESET_PASSWORD:-}" ] || extra+=("INSTALL_BEFORE_RESET_PASSWORD=$INSTALL_BEFORE_RESET_PASSWORD")
  # BOS-4805: updater-fetch.test.sh downloads a real release in the updater's container only with the image to test named here.
  [ -z "${UPDATER_FETCH_IMAGE:-}" ] || extra+=("UPDATER_FETCH_IMAGE=$UPDATER_FETCH_IMAGE")
  # BOS-4711: move-guide-commands.test.sh uses a fake docker without this.
  [ -z "${MOVE_GUIDE_REAL:-}" ] || extra+=("MOVE_GUIDE_REAL=$MOVE_GUIDE_REAL")
  # BOS-2890: a caller already running as root (by hand: sudo with this set) passes the marker on.
  [ -z "${SHELL_TEST_AS_ROOT:-}" ] || extra+=("SHELL_TEST_AS_ROOT=$SHELL_TEST_AS_ROOT")
  began=$SECONDS; rc=0
  out=$(mktemp)
  env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" LANG=C.UTF-8 "${extra[@]}" "$t" >"$out" 2>&1 || rc=$?
  # The root run of a test with root-only cases, after its ordinary run passed, under the same name (see root_tests above).
  if [ "$rc" -eq 0 ] && [ "$as_root" = 1 ]; then
    for r in "${root_tests[@]}"; do
      [ "$t" = "$r" ] || continue
      # Same scrubbed environment as the ordinary run (env -i), so root sees no GITHUB_* or token either.
      echo "test-shell: $t again as root (SHELL_TEST_AS_ROOT=1)" >>"$out"
      # shellcheck disable=SC2024  # the log is this user's file on purpose: only the test runs as root
      sudo -n env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" LANG=C.UTF-8 "${extra[@]}" SHELL_TEST_AS_ROOT=1 "$t" >>"$out" 2>&1 || rc=$?
    done
  fi
  cat "$out"
  # BOSSMAN_SHELL_TIMES_FILE (set by check-all.sh): one "<script>\t<seconds>\t<exit>" line per test, for the result store (BOS-654).
  [ -z "${BOSSMAN_SHELL_TIMES_FILE:-}" ] || printf '%s\t%s\t%s\n' "$t" "$((SECONDS - began))" "$rc" >>"$BOSSMAN_SHELL_TIMES_FILE" 2>/dev/null || true
  # Name the failing test: GitHub keeps only "exit code 1" for the step, so the log line is how a failure is found (BOS-1641).
  if [ "$rc" -ne 0 ]; then
    echo "test-shell: FAILED $t (exit $rc)" >&2
    # On GitHub the step log needs a sign-in, but an annotation shows on the public job page: put the test name and the last lines there.
    # file= makes GitHub record the test as the annotation's path (BOS-2758): without it the path is ".github", the merge gate
    # reads the failure as naming no test file, and a one-off failure in a test the branch doesn't touch is never re-run.
    if [ -n "${GITHUB_ACTIONS:-}" ]; then
      tail_text=$(tail -n 15 "$out" | cut -c1-300 | sed -e 's/%/%25/g' -e ':a;N;$!ba;s/\n/%0A/g' -e 's/\r//g')
      echo "::error file=$t,title=test-shell FAILED $t (exit $rc)::$tail_text"
    fi
    exit "$rc"
  fi
  rm -f "$out"
done
