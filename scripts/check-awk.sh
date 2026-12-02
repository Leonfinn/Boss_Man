#!/usr/bin/env bash
# Which awk does this check machine run, and is it GNU Awk? (BOS-3241)
# The shell tests are written for GNU Awk, the awk on GitHub's ubuntu runners and on our runner image (BOS-2922). Under mawk
# (Debian's default awk) a regex such as {6,64} matches nothing, so a test fails on a machine whose image is stale
# (not rebuilt since gawk went in, or an image of a different make) and the failure looks like broken code on every branch.
# BOS-3230 hit exactly this: two checks failed host-report.test.sh on the check worker while the same test passed on the runner.
#
#   scripts/check-awk.sh          print "check machine: awk is <first line of --version> (<path>)" and exit 0
#   scripts/check-awk.sh --require  the same, then, when awk is not GNU Awk, print a MACHINE FAULT line to stderr and exit 3
#
# Generic: only looks at `awk` on PATH, so any Docker host or laptop gets the same answer. TEST_SHELL_ANY_AWK=1 (a person on
# a laptop with another awk, who accepts that some shell tests can then fail for that reason) turns --require into a warning.
set -uo pipefail

mode="${1:-}"
case "$mode" in
  ""|--require) ;;
  *) echo "usage: check-awk.sh [--require]" >&2; exit 2 ;;
esac

awk_path="$(command -v awk 2>/dev/null || true)"
if [ -z "$awk_path" ]; then
  echo "check machine: awk is not installed"
  if [ "$mode" = "--require" ]; then
    echo "check-awk: MACHINE FAULT: this check machine has no awk, so the shell tests cannot run; install gawk (rebuild the machine's image), this is not a code failure" >&2
    exit 3
  fi
  exit 0
fi

# GNU Awk answers --version; mawk 1.3.4 answers both; older mawk and busybox only -W version or print usage. Take the first
# line that names a version, keeping stderr (mawk 1.3.3 prints its refusal there), and never let head's SIGPIPE fail the script.
first="$(awk --version 2>&1 | head -n 1 || true)"
is_gnu=0
case "$first" in "GNU Awk"*) is_gnu=1 ;; esac
if [ "$is_gnu" -eq 0 ]; then
  alt="$(awk -W version 2>&1 | head -n 1 || true)"
  case "$alt" in
    "GNU Awk"*) is_gnu=1; first="$alt" ;;
    *[Aa]wk*[0-9]*) first="$alt" ;;
  esac
fi
[ -n "$first" ] || first="unknown (awk printed no version)"
real="$(readlink -f "$awk_path" 2>/dev/null || true)"
echo "check machine: awk is $first (${real:-$awk_path})"

if [ "$mode" = "--require" ] && [ "$is_gnu" -eq 0 ]; then
  if [ -n "${TEST_SHELL_ANY_AWK:-}" ]; then
    echo "check-awk: warning: awk is not GNU Awk; TEST_SHELL_ANY_AWK is set, so the shell tests run anyway and may fail for that reason" >&2
    exit 0
  fi
  echo "check-awk: MACHINE FAULT: this check machine's awk is not GNU Awk ($first); the shell tests need gawk, so a failure here says nothing about the code. Rebuild this machine's image (the runner or check-worker image installs gawk and points awk at it), then run the check again" >&2
  exit 3
fi
exit 0
