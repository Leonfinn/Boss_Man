#!/usr/bin/env bash
# BOS-4439: the shell OpenCode starts an agent's commands with takes the named logins out of the command's environment.
# Prints names only; the values here are dummies.
# shellcheck disable=SC2016  # the commands handed to the wrapper are written literally: the shell inside expands $SHELL and $1
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
wrapper="$here/../src/fence/strip-env-shell.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fail() { echo "strip-env-shell.test.sh: $1" >&2; exit 1; }

[ -x "$wrapper" ] || fail "the wrapper isn't executable"

run() { env -i PATH="$PATH" "$@" "$wrapper" -c 'env'; }
names() { sed 's/=.*//' | sort -u; }

# The named logins go; every other variable stays exactly as it was.
out="$(run BOSSMAN_REAL_SHELL=/bin/sh BOSSMAN_STRIP_NAMES="MODEL_LOGIN_A MODEL_LOGIN_B" MODEL_LOGIN_A=dummy-a MODEL_LOGIN_B=dummy-b OWNER_KEY=dummy-c | names)"
grep -qx MODEL_LOGIN_A <<<"$out" && fail "MODEL_LOGIN_A reached the command"
grep -qx MODEL_LOGIN_B <<<"$out" && fail "MODEL_LOGIN_B reached the command"
grep -qx OWNER_KEY <<<"$out" || fail "an unrelated variable was taken out"
if run BOSSMAN_REAL_SHELL=/bin/sh BOSSMAN_STRIP_NAMES="MODEL_LOGIN_A" MODEL_LOGIN_A=dummy-a | grep 'dummy-a' >/dev/null; then fail "a value of a stripped name reached the command"; fi

# A shell the command starts, and a child of that, inherit none of them (names only in the output).
nested="$(env -i PATH="$PATH" BOSSMAN_REAL_SHELL=/bin/sh BOSSMAN_STRIP_NAMES="MODEL_LOGIN_A" MODEL_LOGIN_A=dummy-a "$wrapper" -c 'sh -c "env | sed s/=.*//; nohup env | sed s/=.*//"' 2>"$tmp/nested.err" | sort -u)"
grep -qx MODEL_LOGIN_A <<<"$nested" && fail "a shell started by the command still had the login"
# Positive line: the inner shell did run and listed its environment, so the absence above is not vacuous.
grep -qx PATH <<<"$nested" || fail "the inner shell did not list its environment (the check above proved nothing)"

# The command's own $SHELL is the real shell, not the wrapper (a script that restarts "its shell" is not stripped twice or looped).
shell_seen="$(env -i PATH="$PATH" BOSSMAN_REAL_SHELL=/bin/sh BOSSMAN_STRIP_NAMES="X" "$wrapper" -c 'printf %s "$SHELL"')"
[ "$shell_seen" = "/bin/sh" ] || fail "SHELL inside the command is not the real shell"

# Arguments pass through unchanged, a quoted space included.
arg_out="$(env -i PATH="$PATH" BOSSMAN_REAL_SHELL=/bin/sh "$wrapper" -c 'printf %s "$1"' x "a b")"
[ "$arg_out" = "a b" ] || fail "arguments were changed"

# A name that isn't a plain variable name is skipped, never run as shell code.
env -i PATH="$PATH" BOSSMAN_REAL_SHELL=/bin/sh BOSSMAN_STRIP_NAMES="A;touch $tmp/ran \$(touch $tmp/ran2)" "$wrapper" -c 'true'
if [ -e "$tmp/ran" ] || [ -e "$tmp/ran2" ]; then fail "a strip name was run as code"; fi

# No usable real shell: the command is not started with the login still set (fail closed).
rc=0
env -i PATH="$PATH" BOSSMAN_STRIP_NAMES="MODEL_LOGIN_A" MODEL_LOGIN_A=dummy-a "$wrapper" -c "touch $tmp/started" 2>"$tmp/err" || rc=$?
[ "$rc" = 126 ] || fail "a missing real shell should stop with 126, got $rc"
[ ! -e "$tmp/started" ] || fail "the command started with no real shell"
rc=0
env -i PATH="$PATH" BOSSMAN_REAL_SHELL="$tmp/nonexistent" "$wrapper" -c "touch $tmp/started" 2>"$tmp/err" || rc=$?
if [ "$rc" != 126 ] || [ -e "$tmp/started" ]; then fail "a real shell that doesn't exist should stop the command"; fi
echo "strip-env-shell.test.sh: ok"
