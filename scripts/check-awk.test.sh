#!/usr/bin/env bash
# BOS-3241: a check machine whose awk is not GNU Awk is reported as a machine fault, not as a failing test.
# Uses fake awks put first on PATH, so the answer does not depend on which awk this machine really has.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/.." && pwd)"
fail() { echo "FAIL: $*"; exit 1; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fake_awk() { # fake_awk <dir> <script body>: a program named awk in <dir>
  mkdir -p "$1"
  printf '#!/usr/bin/env bash\n%s\n' "$2" >"$1/awk"
  chmod +x "$1/awk"
}
# GNU Awk 5: answers --version on its first line.
fake_awk "$tmp/gawk" 'case "${1:-}" in --version) echo "GNU Awk 5.2.1, API 3.2, PMA Avon 8-g1" ;; *) exit 0 ;; esac'
# mawk 1.3.4 (Debian's default awk): answers --version without the GNU words.
fake_awk "$tmp/mawk4" 'case "${1:-}" in --version) echo "mawk 1.3.4 20200120"; echo "Copyright 2008-2019,2020, Thomas E. Dickey" ;; *) exit 0 ;; esac'
# mawk 1.3.3 (older Debian): refuses --version and only answers -W version.
fake_awk "$tmp/mawk3" 'case "${1:-}" in --version) echo "mawk: not an option: --version" >&2; exit 2 ;; -W) echo "mawk 1.3.3 Nov 1996, Copyright (C) Michael D. Brennan" ;; *) exit 0 ;; esac'
# busybox-like awk: prints usage for anything it does not know and no version.
fake_awk "$tmp/odd" 'echo "usage: awk [-F sep] program" >&2; exit 1'

run() { # run <path dir> <args...>: prints "<exit>|<output with stderr>", with the fake awk first on PATH
  local dir=$1 rc=0 out; shift
  out="$(PATH="$dir:$PATH" "$here/check-awk.sh" "$@" 2>&1)" || rc=$?
  printf '%s|%s' "$rc" "$out"
}

r="$(run "$tmp/gawk" --require)"
[ "${r%%|*}" = 0 ] || fail "GNU Awk must pass --require: $r"
grep -q 'GNU Awk 5.2.1' <<<"$r" || fail "the GNU Awk version must be printed: $r"

r="$(run "$tmp/gawk")"
[ "${r%%|*}" = 0 ] || fail "without --require the script only reports: $r"

r="$(run "$tmp/mawk4")"
[ "${r%%|*}" = 0 ] || fail "without --require mawk is only reported, never refused: $r"
grep -q 'check machine: awk is mawk 1.3.4' <<<"$r" || fail "the mawk version must be printed: $r"

r="$(run "$tmp/mawk4" --require)"
[ "${r%%|*}" = 3 ] || fail "mawk 1.3.4 must be a machine fault (exit 3): $r"
grep -q 'MACHINE FAULT' <<<"$r" || fail "the fault line must say MACHINE FAULT: $r"
grep -q 'mawk 1.3.4' <<<"$r" || fail "the fault line must name the awk: $r"
grep -qi 'rebuild' <<<"$r" || fail "the fault line must say what to do: $r"

r="$(run "$tmp/mawk3" --require)"
[ "${r%%|*}" = 3 ] || fail "mawk 1.3.3 must be a machine fault: $r"
grep -q 'mawk 1.3.3' <<<"$r" || fail "an awk that only answers -W version must still be named: $r"

r="$(run "$tmp/odd" --require)"
[ "${r%%|*}" = 3 ] || fail "an awk that is not GNU Awk and names no version is still a machine fault: $r"

# A person on a laptop can accept another awk.
r="$(TEST_SHELL_ANY_AWK=1 run "$tmp/mawk4" --require)"
[ "${r%%|*}" = 0 ] || fail "TEST_SHELL_ANY_AWK=1 must let it through: $r"
grep -q 'warning' <<<"$r" || fail "the override must still warn: $r"

# No awk at all: PATH holds only bash's own helpers, so awk is not found.
mkdir -p "$tmp/bare"
for t in head readlink; do ln -s "$(command -v "$t")" "$tmp/bare/$t"; done
rc=0
out="$(PATH="$tmp/bare" "$(command -v bash)" "$here/check-awk.sh" --require 2>&1)" || rc=$?
[ "$rc" = 3 ] || fail "no awk must be a machine fault (exit 3): $rc $out"
grep -q 'no awk' <<<"$out" || fail "no awk must be named: $out"

# test-shell.sh: under mawk no test runs and the exit is 3, with the fault line; under GNU Awk the test runs.
printf '#!/usr/bin/env bash\ntouch "%s/ran"\n' "$tmp" >"$tmp/marker.test.sh"
chmod +x "$tmp/marker.test.sh"
rc=0
out="$(cd "$root" && PATH="$tmp/mawk4:$PATH" scripts/test-shell.sh "$tmp/marker.test.sh" 2>&1)" || rc=$?
[ "$rc" = 3 ] || fail "test-shell.sh under mawk must exit 3, got $rc: $out"
grep -q 'MACHINE FAULT' <<<"$out" || fail "test-shell.sh under mawk must print the machine-fault line: $out"
grep -q 'not a test failure' <<<"$out" || fail "test-shell.sh must say this is not a test failure: $out"
[ ! -e "$tmp/ran" ] || fail "no shell test may run under mawk"

rc=0
out="$(cd "$root" && PATH="$tmp/gawk:$PATH" scripts/test-shell.sh "$tmp/marker.test.sh" 2>&1)" || rc=$?
[ "$rc" = 0 ] || fail "test-shell.sh under GNU Awk must run the test, got $rc: $out"
[ -e "$tmp/ran" ] || fail "the shell test did not run under GNU Awk"
grep -q 'GNU Awk' <<<"$out" || fail "test-shell.sh must print which awk it ran under: $out"

# The two check scripts print the awk in their header.
grep -q 'scripts/check-awk.sh' "$root/scripts/check-quick.sh" || fail "check-quick.sh must print the awk"
grep -q 'check-awk.sh' "$root/scripts/check-all.sh" || fail "check-all.sh must print the awk"

echo "check-awk: ok"
