#!/usr/bin/env bash
# The verdict rules of agy-real-check.sh, with stand-ins for the network, the packages and the test run.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT
ref=0123456789012345678901234567890123456789

mkdir -p "$t/bin" "$t/src/top/apps/runner/src" "$t/src/top/node_modules/.bin" "$t/agy"
printf '#!/bin/sh\necho 9.9.9\n' >"$t/agy/antigravity"
chmod +x "$t/agy/antigravity"
tar -czf "$t/agy.tgz" -C "$t/agy" antigravity
sha=$(sha512sum "$t/agy.tgz" | cut -d' ' -f1)

cat >"$t/src/top/node_modules/.bin/vitest" <<'EOF'
#!/usr/bin/env bash
for a in "$@"; do case "$a" in --outputFile.json=*) printf '%s' "$STUB_JSON" >"${a#*=}" ;; esac; done
coloured=0
if [ "${STUB_ANSI:-}" = always ]; then coloured=1
elif [ "${STUB_ANSI:-}" = respect ]; then
  coloured=1
  [ "${NO_COLOR:-}" = 1 ] && coloured=0
  [ "${FORCE_COLOR:-}" = 0 ] && coloured=0
  [ -z "${FORCE_COLOR:-}" ] && coloured=0
fi
line="fence: full; the run's agy had the server token: yes"
if [ "$coloured" = 1 ]; then printf '\033[36m%s\033[0m\n' "$line"; else printf '%s\n' "$line"; fi
exit "$STUB_RC"
EOF
chmod +x "$t/src/top/node_modules/.bin/vitest"

repo() { # <sha the pin claims>
  cat >"$t/src/top/apps/runner/src/agy-pin.ts" <<EOF
const p: { url: string; sha512: string } = { url: "https://example.com/agy.tgz", sha512: "$1" };
export const AGY_PIN = { version: "9.9.9", platforms: { "linux-x64": p, "linux-arm64": p } };
EOF
  tar -czf "$t/repo.tgz" -C "$t/src" top
}

cat >"$t/bin/curl" <<'EOF'
#!/usr/bin/env bash
out="" url=""
while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift ;; http*) url=$1 ;; esac; shift; done
echo "$url" >>"$STUB_DIR/urls"
case "$url" in *codeload*) cp "$STUB_DIR/repo.tgz" "$out" ;; *) cp "$STUB_DIR/agy.tgz" "$out" ;; esac
EOF
cat >"$t/bin/uname" <<'EOF'
#!/bin/sh
case "$1" in -r) echo 6.0.0 ;; *) echo aarch64 ;; esac
EOF
printf '#!/bin/sh\necho 1000\n' >"$t/bin/id"
printf '#!/bin/sh\nexit 0\n' >"$t/bin/npx"
chmod +x "$t"/bin/*

fails=0
check() { # <name> <expected exit> <expected line> <arch> <json> <vitest exit>
  local rc=0 out
  : >"$t/urls"
  out=$(PATH="$t/bin:$PATH" STUB_DIR="$t" STUB_JSON="$5" STUB_RC="$6" bash "$here/agy-real-check.sh" "$4" "$ref" 2>&1) || rc=$?
  if [ "$rc" = "$2" ] && grep -qF -- "$3" <<<"$out"; then
    echo "ok   $1"
  else
    echo "FAIL $1 (exit $rc, wanted $2 and '$3')"
    echo "$out"
    fails=1
  fi
}
json() { # <total> <passed> <failed> <skipped> <assertions>
  printf '{"numTotalTests":%s,"numPassedTests":%s,"numFailedTests":%s,"numPendingTests":%s,"numTodoTests":0,"testResults":[{"message":"","assertionResults":[%s]}]}' "$1" "$2" "$3" "$4" "$5"
}
check_env() { # <name> <expected exit> <expected line> <env>...
  local rc=0 out name=$1 want=$2 line=$3
  shift 3
  : >"$t/urls"
  out=$(env "$@" PATH="$t/bin:$PATH" STUB_DIR="$t" STUB_JSON="$(json 5 5 0 0 '')" STUB_RC=0 bash "$here/agy-real-check.sh" arm64 "$ref" 2>&1) || rc=$?
  local block
  block=$(sed -n '/PASTE BACK FROM HERE/,/TO HERE/p' <<<"$out")
  if [ "$rc" = "$want" ] && grep -qxF -- "$line" <<<"$block"; then
    echo "ok   $name"
  else
    echo "FAIL $name (exit $rc, wanted $want and '$line')"
    echo "$out"
    fails=1
  fi
}

repo "$sha"
check "all tests pass" 0 "result: PASS" arm64 "$(json 5 5 0 0 '')" 0
check "the pass names the agy version" 0 "agy: 9.9.9 (pin 9.9.9)" arm64 "$(json 5 5 0 0 '')" 0
check_env "colour forced on still reports the fence line" 0 "fence: full; the run's agy had the server token: yes" FORCE_COLOR=1 STUB_ANSI=respect
check_env "colour codes in the log are stripped" 0 "fence: full; the run's agy had the server token: yes" STUB_ANSI=always
check "skipped tests are not a pass" 2 "result: NOT RUN" arm64 "$(json 5 0 0 5 '')" 0
check "one skipped test is not a pass" 2 "tests: 4 passed, 0 failed, 1 not run, of 5" arm64 "$(json 5 4 0 1 '')" 0
check "no tests is not a pass" 2 "result: NOT RUN" arm64 "$(json 0 0 0 0 '')" 0
check "a failed test is named" 1 "failed: refuses: expected 200 to be 401" arm64 \
  "$(json 5 4 1 0 '{"status":"failed","title":"refuses","failureMessages":["expected 200 to be 401\n at x"]}')" 1
check "an error outside the tests fails" 1 "result: FAIL" arm64 "$(json 5 5 0 0 '')" 1
check "no results file is not a pass" 2 "stopped while: reading the test results" arm64 "" 1

check "the wrong machine type stops" 2 "this machine is aarch64, and this check is for x64" x64 "" 0
if [ -s "$t/urls" ]; then echo "FAIL the wrong machine type downloaded something"; fails=1; fi

repo 0000
check "a download that does not match the pin stops" 2 "sha512: DOES NOT match the pin" arm64 "$(json 5 5 0 0 '')" 0

exit "$fails"
