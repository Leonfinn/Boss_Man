#!/usr/bin/env bash
# Runs apps/runner/test/agy-server-real.test.ts against the pinned agy, for a machine our CI has no run on (BOS-4654: ARM64).
# Usage: agy-real-check.sh <arm64|x64> <40-character commit>
# Meant for a throwaway node:22-bookworm-slim container: as root it adds the runner image's tools and drops to the node user.
# A non-root user with Node 22 can also run it directly. Dummy values only, no Google sign-in. agy comes from Google into a
# temporary folder that is removed at the end; don't publish it (Google's terms).
# Exit: 0 PASS, 1 FAIL, 2 NOT RUN.
set -euo pipefail

want=${1:-}
ref=${2:-}
result="NOT RUN"
stage="reading the arguments"
reason=""
machine="not reached"
agy_line="not reached"
sha_line="not checked"
tests_line="none ran"
sandbox_line="fence: not reached"
failures=""
work=""

finish() {
  printf '\n===== PASTE BACK FROM HERE =====\n'
  printf 'result: %s\n' "$result"
  if [ "$result" = "NOT RUN" ]; then printf 'stopped while: %s%s\n' "$stage" "${reason:+ ($reason)}"; fi
  printf 'machine: %s\ncode: %s\nagy: %s\nsha512: %s\ntests: %s\n%s\n' "$machine" "$ref" "$agy_line" "$sha_line" "$tests_line" "$sandbox_line"
  if [ -n "$failures" ]; then printf '%s\n' "$failures"; fi
  printf '===== TO HERE =====\n'
  if [ -n "$work" ]; then rm -rf "$work"; fi
  case "$result" in PASS) exit 0 ;; FAIL) exit 1 ;; *) exit 2 ;; esac
}
trap finish EXIT

stop() {
  reason=$1
  echo "STOP: $reason" >&2
  exit 2
}

[ "$want" = arm64 ] || [ "$want" = x64 ] || stop "the first argument must be arm64 or x64"
[[ "$ref" =~ ^[0-9a-f]{40}$ ]] || stop "the second argument must be a 40-character commit"

stage="checking the machine type"
machine="$(uname -m), kernel $(uname -r)"
case "$(uname -m)" in
  aarch64 | arm64) have=arm64 ;;
  x86_64) have=x64 ;;
  *) have=other ;;
esac
[ "$have" = "$want" ] || stop "this machine is $(uname -m), and this check is for $want"

if [ "$(id -u)" = 0 ]; then
  stage="adding tools to the container"
  [ -f /.dockerenv ] || [ -f /run/.containerenv ] || stop "as root this only runs inside a throwaway container"
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends git openssh-client ca-certificates ripgrep curl jq gawk >/dev/null
  exec runuser -u node -- env HOME=/home/node bash "$0" "$@"
fi

stage="making a temporary folder"
work=$(mktemp -d)
mkdir "$work/repo" "$work/agy" "$work/home"

stage="downloading Boss Man's code"
curl -fsSL --retry 3 -o "$work/repo.tgz" "https://codeload.github.com/Leonfinn/Boss_Man/tar.gz/$ref"
tar -xzf "$work/repo.tgz" -C "$work/repo" --strip-components=1

stage="reading the pinned agy version"
pin=$(node --experimental-strip-types --no-warnings --input-type=module -e \
  'const { AGY_PIN } = await import(process.argv[1]); const p = AGY_PIN.platforms["linux-" + process.argv[2]]; console.log(AGY_PIN.version, p.url, p.sha512)' \
  "$work/repo/apps/runner/src/agy-pin.ts" "$want")
read -r version url sha <<<"$pin"

stage="downloading agy from Google"
curl -fsSL --retry 3 -o "$work/agy.tgz" "$url"

stage="checking the download's SHA-512"
if [ "$(sha512sum "$work/agy.tgz" | cut -d' ' -f1)" != "$sha" ]; then
  sha_line="DOES NOT match the pin"
  stop "the download is not the pinned file, so it was not opened"
fi
sha_line="matches the pin"
tar -xzf "$work/agy.tgz" -C "$work/agy" antigravity
agy="$work/agy/antigravity"
chmod 0755 "$agy"
said=$(env -i PATH="$PATH" HOME="$work/home" AGY_CLI_DISABLE_AUTO_UPDATE=true timeout 30 "$agy" --version | head -n 1) || said="no version answer"
agy_line="$said (pin $version)"

stage="installing the project's packages"
cd "$work/repo"
npm_config_cache="$work/npm" npx -y pnpm@10.28.0 install --frozen-lockfile --filter '@boss-man/runner...' --filter boss-man --store-dir "$work/store"

stage="running the test"
cd apps/runner
rc=0
BOSSMAN_TEST_AGY="$agy" NO_COLOR=1 FORCE_COLOR=0 ../../node_modules/.bin/vitest run test/agy-server-real.test.ts \
  --reporter=default --reporter=json --outputFile.json="$work/result.json" 2>&1 | tee "$work/test.log" || rc=$?

stage="reading the test results"
sandbox_line=$(sed -E $'s/\x1b\\[[0-9;?]*[A-Za-z]//g' "$work/test.log" | awk '/^fence: / && !seen { print; seen = 1 }') || sandbox_line=""
sandbox_line=${sandbox_line:-fence: not reported}
counts=$(node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(r.numTotalTests, r.numPassedTests, r.numFailedTests, r.numPendingTests + r.numTodoTests)' "$work/result.json")
read -r total passed failed skipped <<<"$counts"
tests_line="$passed passed, $failed failed, $skipped not run, of $total"
failures=$(node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const line = (name, message) => ("failed: " + name + ": " + String(message).split("\n")[0]).slice(0, 300);
  const out = r.testResults.flatMap((f) => [
    ...(f.message ? [line("test file", f.message)] : []),
    ...f.assertionResults.filter((a) => a.status === "failed").map((a) => line(a.title, a.failureMessages[0])),
  ]);
  console.log(out.slice(0, 8).join("\n"));
' "$work/result.json")

# A test that did not run is never a pass.
if [ "$failed" -gt 0 ]; then
  result=FAIL
elif [ "$total" -eq 0 ] || [ "$passed" -ne "$total" ]; then
  reason="not every test ran"
elif [ "$rc" -ne 0 ]; then
  result=FAIL
  failures="failed: the test run ended with exit code $rc"
else
  result=PASS
fi
