#!/usr/bin/env bash
# Checks check-quick.sh in a scratch repo with stub pnpm/node/shellcheck commands that log what they were asked to run.
# It builds fixtures that name real repo paths it never reads (apps/server/src/mcp.ts, styles.css, ...): the marker below keeps
# scripts/shell-tests-for-changes.sh from running this 5-minute test for a change to one of them (BOS-4516). It still runs when
# this file, check-quick.sh or a scripts/ helper named here changes.
# shell-tests-for-changes: fixture-paths-only
set -euo pipefail
# The merge gate runs this with BOSSMAN_MERGE_CHECK set; the cases below set it themselves where they need it.
unset BOSSMAN_MERGE_CHECK BOSSMAN_PRE_REVIEW_CHECK CHECK_QUICK_FORCE_RELATED CHECK_QUICK_SQUEEZE_MAX_SECONDS CHECK_QUICK_SQUEEZE_RUNS CHECK_QUICK_SQUEEZE_MIN_SECONDS VITEST_RAN VITEST_SKIPPED
# Test this branch's slot wait, not the runner's shared check-slot.sh (BOS-614).
unset BOSSMAN_CHECK_SLOT BOSSMAN_CHECK_SLOT_HELD CHECK_ALL_PRE_DONE
here="$(cd "$(dirname "$0")" && pwd)"
t="$(mktemp -d)"; holder=""; trap '[ -z "$holder" ] || kill "$holder" 2>/dev/null; rm -rf "$t"' EXIT
fail() { echo "FAIL: $*"; exit 1; }

repo="$t/repo"; mkdir -p "$repo/scripts" "$t/bin"
cp "$here/check-quick.sh" "$here/check-all.sh" "$here/check-slot.sh" "$here/check-guards.sh" "$here/install-packages.sh" "$here/test-shell.sh" "$here/check-awk.sh" "$here/shell-tests-for-changes.sh" "$here/related-tests-count.mjs" "$here/route-tests.mjs" "$here/web-browser-tests.mjs" "$repo/scripts/"
cat >"$repo/scripts/check-shell.sh" <<'S'
#!/usr/bin/env bash
echo "check-shell" >>"$LOG"
S
chmod +x "$repo/scripts/check-shell.sh"
# Stubs: pnpm and node log their arguments; FAIL_ON makes a matching call exit 1.
cat >"$t/bin/pnpm" <<'S'
#!/usr/bin/env bash
echo "pnpm $*" >>"$LOG"
echo "threads=${BOSSMAN_CHECK_THREADS:-} go=${GOMAXPROCS:-} rayon=${RAYON_NUM_THREADS:-} tokio=${TOKIO_WORKER_THREADS:-} for $*" >>"$LOG"
# FAIL_ONCE=<file>: the first matching call fails (and makes the file), later ones pass (BOS-1628).
if [ -n "${FAIL_ONCE:-}" ] && [[ "$*" == *install* ]] && [ ! -e "$FAIL_ONCE" ]; then : >"$FAIL_ONCE"; echo "${FAIL_MSG:-boom}"; exit 1; fi
if [ -n "${FAIL_ON:-}" ] && [[ "$*" == *"$FAIL_ON"* ]]; then echo "${FAIL_MSG:-boom}"; exit 1; fi
# SLOW_ON=<text> (BOS-2219): a matching call prints two finished vitest files, then stays running until check-quick's output
# ($SLOW_OUT) shows a progress line, so the line is proven to appear while the step still runs. No line in 30 s (SLOW_TRIES tenths): it fails.
# SUMMARY_ON=<text> (BOS-4296): a matching call prints vitest's closing summary lines (with colour codes), so the file count is proven to be read from it.
if [ -n "${SUMMARY_ON:-}" ] && [[ "$*" == *"$SUMMARY_ON"* ]]; then printf ' ✓ test/a.test.ts (2 tests) 5ms\n\033[2m      Test Files \033[22m \033[1m\033[32m3 passed\033[39m\033[22m | 1 skipped\033[90m (4)\033[39m\n      Tests  7 passed (7)\n'; exit 0; fi
if [ -n "${SLOW_ON:-}" ] && [[ "$*" == *"$SLOW_ON"* ]]; then
  printf ' ✓ test/a.test.ts (2 tests) 5ms\n ✓ test/b.test.ts (1 test) 3ms\n'
  for _ in $(seq "${SLOW_TRIES:-300}"); do grep -qF "still running (2 test files done)" "$SLOW_OUT" 2>/dev/null && exit 0; sleep 0.1; done
  echo "no progress line while the step ran"; exit 1
fi
# BOS-5000: VITEST_RAN=<files> makes a vitest related run print vitest's per-file finished lines for those files. check-quick
# reads "already ran" from these lines, so a case can say what the real run reported it ran. A file written |<project>|<path>
# prints the project tag a server run with BOSSMAN_TEST_SHARE_PROCESS=1 has (e.g. |shared-1|test/x.test.ts). VITEST_SKIPPED
# prints a skipped (↓) line, which means the file did not run.
if [[ "$*" == *"vitest related"* ]] && [ -n "${VITEST_RAN:-}" ]; then
  for f in $VITEST_RAN; do
    if [[ "$f" == \|*\|* ]]; then
      rest=${f#|}; printf ' ✓ |%s| %s (1 test) 1ms\n' "${rest%%|*}" "${rest#*|}"
    else printf ' ✓ %s (1 test) 1ms\n' "$f"; fi
  done
fi
if [[ "$*" == *"vitest related"* ]] && [ -n "${VITEST_SKIPPED:-}" ]; then
  for f in $VITEST_SKIPPED; do printf ' ↓ %s (0 tests)\n' "$f"; done
fi
S
cat >"$t/bin/node" <<'S'
#!/usr/bin/env bash
if [ "$1" = "-p" ]; then
  case "$2" in *apps/web*) echo @boss-man/web;; *apps/server*) echo @boss-man/server;; *apps/site*) echo @boss-man/site;; *packages/shared*) echo @boss-man/shared;; *) echo @boss-man/other;; esac
  exit 0
fi
# BOS-3145: broad() counts the related tests through the import graph; that script always runs for real, unlogged.
if [[ "${1:-}" == *related-tests-count.mjs ]]; then exec "$REAL_NODE" "$@"; fi
# BOS-3411: so does the route pick (route-tests.mjs).
if [[ "${1:-}" == *route-tests.mjs ]]; then exec "$REAL_NODE" "$@"; fi
# BOS-4294: and the web browser pick (web-browser-tests.mjs).
if [[ "${1:-}" == *web-browser-tests.mjs ]]; then exec "$REAL_NODE" "$@"; fi
echo "node $*" >>"$LOG"
# REAL_TEST_LINES=1 (BOS-3007): the ratchet runs for real, so its verdict on the merged tree is the script's own.
if [ -n "${REAL_TEST_LINES:-}" ] && [[ "$1" == *check-test-lines.mjs ]]; then exec "$REAL_NODE" "$@"; fi
# REAL_TEST_CLOCK=1 (BOS-4539): the test-clock scan runs for real, so a planted literal date is found by the script itself.
if [ -n "${REAL_TEST_CLOCK:-}" ] && [[ "$1" == *check-test-clock.mjs ]]; then exec "$REAL_NODE" "$@"; fi
# scripts/rebase-migrations.mjs: REBASE_OUT is what it prints, REBASE_RC its exit code (BOS-1048).
if [[ "$1" == *rebase-migrations.mjs ]]; then printf '%s\n' "${REBASE_OUT:-none: nothing to renumber.}"; exit "${REBASE_RC:-0}"; fi
if [ -n "${FAIL_ON:-}" ] && [[ "$*" == *"$FAIL_ON"* ]]; then echo "boom"; exit 1; fi
S
chmod +x "$t/bin/pnpm" "$t/bin/node"
unset BOSSMAN_MERGE_CHECK CHECK_QUICK_FORCE_RELATED CHECK_QUICK_BROAD_FILES CHECK_ALL_FORCE
unset CHECK_ALL_SLOT_LOG
REAL_NODE="$(command -v node)"; export REAL_NODE
# Most cases re-run one tree with different settings, so they switch off reuse; the reuse cases below set CHECK_QUICK_RERUN= .
export PATH="$t/bin:$PATH" LOG="$t/log" CHECK_ALL_LOCK="$t/lock" CHECK_ALL_PAIR_PROOF="$t/proof" CHECK_ALL_QUEUE_REPORT=1 CHECK_QUICK_RERUN=1

g() { git -C "$repo" -c user.name=t -c user.email=t@t "$@"; }
g init -q -b main; echo a >"$repo/README"; g add -A; g commit -q -m init
g update-ref refs/remotes/origin/main HEAD
g checkout -q -b feature

commit() { # commit <file>...: add or modify files
  local f; for f in "$@"; do mkdir -p "$repo/$(dirname "$f")"; echo "$RANDOM" >>"$repo/$f"; done
  g add -A; g commit -q -m change
}
# run <expected rc> <label> [env VAR=value ...]
run() {
  local want=$1 label=$2 rc=0; shift 2
  : >"$LOG"
  (cd "$repo" && env "$@" ./scripts/check-quick.sh >"$t/out" 2>&1) || rc=$?
  [ "$rc" -eq "$want" ] || fail "$label: rc $rc, want $want: $(cat "$t/out")"
}
logged() { grep -qF -- "$1" "$LOG" || fail "$2: expected '$1' in: $(cat "$LOG") / $(cat "$t/out")"; }
notlogged() { ! grep -qF -- "$1" "$LOG" || fail "$2: unexpected '$1' in: $(cat "$LOG")"; }

run 0 "no changes" env; grep -q "nothing changed" "$t/out" || fail "no changes message"

commit apps/web/src/a.ts
run 0 "web change" env
logged "pnpm --filter @boss-man/web typecheck" "web"
logged "pnpm --filter @boss-man/web exec vitest related --run src/a.ts" "web"
logged "pnpm --filter @boss-man/web build" "web"
notlogged "@boss-man/server" "web"
notlogged "check-shell" "web"
# BOS-3411: a web-only branch picks no server test for a changed route.
! grep -q "server tests that call a route" "$t/out" || fail "web-only branch got a route pick: $(cat "$t/out")"
# BOS-3241: the log names this machine's awk, so a stale check machine can be told from broken code.
grep -q "^check machine: awk is " "$t/out" || fail "awk header line: $(cat "$t/out")"
# BOS-2732: every branch checks its added proof files, and a failure names the step.
logged "node scripts/check-proof-files.mjs origin/main" "proof files step"
grep -q "^PASS  no added proof files" "$t/out" || fail "proof files PASS line: $(cat "$t/out")"
run 1 "proof files finding" env FAIL_ON=check-proof-files
grep -q "^FAIL  no added proof files" "$t/out" || fail "proof files FAIL line: $(cat "$t/out")"
# BOS-1727: the list guards run first, each only for the files it reads, and a failure names the file and the line to add.
logged "pnpm --filter @boss-man/web exec vitest run test/screen-inventory.test.ts" "guard: screen inventory for a web change"
notlogged "test/owner-control-list.test.ts" "guard: owner controls not for a change outside pages and components"
notlogged "test/wake-classes.test.ts" "guard: wake classes not for a web-only change"
[ "$(grep -n 'PASS  guard: screen inventory' "$t/out" | cut -d: -f1)" -lt "$(grep -n 'PASS  merge with' "$t/out" | cut -d: -f1)" ] || fail "guards must print before the merge step: $(cat "$t/out")"
# BOS-2219: a long step says it is still running (with the test files done so far) before it ends, not only when it ends.
run 0 "slow step prints progress" env SLOW_ON="vitest related" SLOW_OUT="$t/out" CHECK_QUICK_PROGRESS_SECONDS=1
grep -qE "^      tests related to @boss-man/web changes: [0-9]+s, still running \(2 test files done\)$" "$t/out" || fail "progress line: $(cat "$t/out")"
[ "$(grep -n -m 1 'web changes: .*still running' "$t/out" | cut -d: -f1)" -lt "$(grep -n 'PASS  tests related to @boss-man/web' "$t/out" | cut -d: -f1)" ] || fail "progress before the PASS line: $(cat "$t/out")"
run 1 "a quiet step that never prints progress fails the stub" env SLOW_ON="vitest related" SLOW_OUT="$t/out" CHECK_QUICK_PROGRESS_SECONDS=600 SLOW_TRIES=30
grep -q "no progress line while the step ran" "$t/out" || fail "stub must fail without a progress line: $(cat "$t/out")"
# BOS-4296: a vitest step prints its test-file total (vitest's own, here 4 with 1 skipped) in its own line just before PASS, for the
# runner's stage record; a step that ran no vitest (the merge step, typecheck) prints none.
run 0 "a vitest step names how many test files it ran" env SUMMARY_ON="vitest related"
grep -qxF "check-quick: test files 4" "$t/out" || fail "test files line: $(cat "$t/out")"
[ "$(grep -c '^check-quick: test files' "$t/out")" -eq 1 ] || fail "only the vitest step names a file count: $(cat "$t/out")"
[ "$(grep -n '^check-quick: test files 4$' "$t/out" | cut -d: -f1)" -eq "$(( $(grep -n 'PASS  tests related to @boss-man/web' "$t/out" | cut -d: -f1) - 1 ))" ] || fail "file count must be the line just before PASS: $(cat "$t/out")"
run 1 "screen inventory guard fails" env FAIL_ON=screen-inventory.test
grep -q "^FAIL  guard: screen inventory" "$t/out" || fail "guard FAIL line: $(cat "$t/out")"
grep -qF "screen-inventory.txt is out of date" "$t/out" || fail "guard hint names the file: $(cat "$t/out")"
grep -qF "vitest run test/screen-inventory.test.ts -u" "$t/out" || fail "guard hint gives the command: $(cat "$t/out")"
commit apps/web/src/pages/P.tsx
run 0 "a page change" env
logged "pnpm --filter @boss-man/server exec vitest run test/owner-control-list.test.ts" "guard: owner controls for a page change"
run 1 "owner controls guard fails" env FAIL_ON=owner-control-list.test
grep -qF "packages/shared/src/owner-controls.ts" "$t/out" || fail "owner-controls hint names the file: $(cat "$t/out")"
# BOS-979: the secrets scan runs only when the branch has the script, and a finding fails the check.
notlogged "scan-added-lines" "no scan script, no scan step"
mkdir -p "$repo/scripts"; echo "// stub" >"$repo/scripts/scan-added-lines.mjs"; g add -A; g commit -q -m "scan script"
run 0 "scan step" env
logged "node scripts/scan-added-lines.mjs origin/main" "scan step"
grep -q "^PASS  secrets scan" "$t/out" || fail "scan PASS line"
run 1 "scan finding" env FAIL_ON=scan-added-lines
grep -q "^FAIL  secrets scan" "$t/out" || fail "scan FAIL line"
# The owner's list is never handled here (the runner scans with its own copy): a stray variable is not turned into a file.
run 0 "scan list" env BOSSMAN_SCAN_DENYLIST="ip	192.0.2.77"
notlogged "scanenv" "no list handling in this script"
grep -q "^PASS  typecheck @boss-man/web" "$t/out" || fail "PASS line"
# One CPU budget (BOS-674) reaches every step, inside the slot and out: the stub node prints nothing, so the fallback 2 applies;
# BOSSMAN_CHECK_THREADS sets it.
logged "threads=2 go=2 rayon=2 tokio=2 for --filter @boss-man/web typecheck" "default budget in the slot"
logged "threads=2 go=2 rayon=2 tokio=2 for --filter @boss-man/web build" "default budget for the build"
run 0 "set budget" env BOSSMAN_CHECK_THREADS=3
logged "threads=3 go=3 rayon=3 tokio=3 for --filter @boss-man/web exec vitest related" "set budget in the slot"
logged "threads=3 go=3 rayon=3 tokio=3 for --filter @boss-man/web build" "set budget for the build"

commit apps/server/drizzle/0099_x.sql apps/server/src/b.ts
run 0 "server and migration change" env
logged "node scripts/lint-migrations.mjs" "migration"
logged "pnpm --filter @boss-man/server typecheck" "server"
logged "vitest related --run src/b.ts" "server"
logged "pnpm --filter @boss-man/server exec vitest run test/wake-classes.test.ts" "guard: wake classes for a server change"
run 1 "wake classes guard fails" env FAIL_ON=wake-classes.test
grep -qF "WAKE_CLASS in apps/server/src/services/wake-classes.ts" "$t/out" || fail "wake hint names the file: $(cat "$t/out")"
# BOS-2058: the update-waits guard runs on the same server change, and its failure names the table to edit.
run 0 "server change runs the update-waits guard" env
logged "pnpm --filter @boss-man/server exec vitest run test/update-waits-guard.test.ts" "guard: update waits for a server change"
run 1 "update waits guard fails" env FAIL_ON=update-waits-guard.test
grep -qF "WAIT_RULES" "$t/out" || fail "update-waits hint names the table: $(cat "$t/out")"
# BOS-3390: the served-account guard runs on the same server change, and its failure names the list to edit.
run 0 "server change runs the served-account guard" env
logged "pnpm --filter @boss-man/server exec vitest run test/served-account-guard.test.ts" "guard: served account for a server change"
run 1 "served account guard fails" env FAIL_ON=served-account-guard.test
grep -qF "ABOUT_THE_AGENT" "$t/out" || fail "served-account hint names the list: $(cat "$t/out")"

commit scripts/x.sh
run 0 "shell change" env
logged "check-shell" "shell"

commit packages/shared/src/c.ts
run 0 "shared change touches every package" env
logged "pnpm --filter @boss-man/server typecheck" "shared"
logged "pnpm --filter @boss-man/other typecheck" "shared"

# The full check runs next (merge gate, high/critical, BOS-665): only the cheap steps run, and they still fail the run.
commit apps/server/drizzle/0100_y.sql apps/web/src/d.ts scripts/y.sh scripts/z.mjs
run 0 "full check next" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_FULL_CHECK_NEXT=1
grep -q "^PASS  merge with origin/main is clean" "$t/out" || fail "full check next: no merge step: $(cat "$t/out")"
logged "node scripts/lint-migrations.mjs" "full check next keeps migration lint"
logged "node --test" "full check next keeps script tests"
for s in typecheck "vitest related" build check-shell; do notlogged "$s" "full check next"; done
grep -q "^SKIP  typecheck, related tests, ShellCheck, web build: the full check runs next" "$t/out" || fail "no SKIP line: $(cat "$t/out")"
run 1 "full check next, migration lint fails" env BOSSMAN_FULL_CHECK_NEXT=1 FAIL_ON=lint-migrations
grep -q "^FAIL  migration lint" "$t/out" || fail "lint failure not reported: $(cat "$t/out")"
grep -q "check-quick: FAILED" "$t/out" || fail "no FAILED summary: $(cat "$t/out")"
notlogged "typecheck" "full check next, failing"

run 1 "typecheck fails" env FAIL_ON=typecheck
grep -q "^FAIL  typecheck" "$t/out" || fail "FAIL line: $(cat "$t/out")"
grep -q boom "$t/out" || fail "failure output not shown"
logged "build" "later steps still run after a failure"

# The heavy steps wait for the check slot: hold it here, and check-quick must queue (and say so) instead of running.
# No fixed sleeps: on a loaded runner check-quick can take many seconds to reach the heavy phase (BOS-607 review).
if command -v flock >/dev/null; then
  # hold_slot: take the check slot and keep it until release_slot. The subshell execs into the sleep, so $holder is the
  # process that owns the lock; returns once the lock is really held.
  hold_slot() {
    (exec 8>"$t/lock.slot.1"; flock 8; exec sleep 600) & holder=$!
    local _; for _ in $(seq 1 600); do flock -n "$t/lock.slot.1" true || return 0; sleep 0.1; done
    fail "slot holder never took the lock"
  }
  release_slot() { kill "$holder" 2>/dev/null || true; wait "$holder" 2>/dev/null || true; holder=""; }
  # start_cq: run check-quick in the background ($cq). The output file is emptied here, in this shell, before the launch:
  # if the background subshell did the emptying, a loaded machine could run wait_for_slot_wait first and read the "waiting"
  # line left by an earlier case's run, then look for a check-all process that has not started yet (BOS-3655).
  start_cq() {
    : >"$t/out"
    (cd "$repo" && ./scripts/check-quick.sh >>"$t/out" 2>&1) & cq=$!
  }
  # wait_for_slot_wait: up to 60 s for the background check-quick ($cq) to say it is queued.
  wait_for_slot_wait() {
    local _; for _ in $(seq 1 600); do
      grep -q "waiting for a free check slot (place" "$t/out" && return 0
      kill -0 "$cq" 2>/dev/null || break; sleep 0.1
    done
    fail "$1: no 'waiting for a free check slot' line within 60 s: $(cat "$t/out")"
  }

  g checkout -q -B slot origin/main; commit apps/web/src/s.ts
  : >"$LOG"
  hold_slot
  start_cq
  wait_for_slot_wait "queued run"
  ! grep -q typecheck "$LOG" || fail "typecheck ran without the slot: $(cat "$LOG")"
  release_slot
  rc=0; wait "$cq" || rc=$?
  [ "$rc" -eq 0 ] || fail "queued run rc $rc: $(cat "$t/out")"
  logged "pnpm --filter @boss-man/web typecheck" "ran after the slot freed"
  grep -q "^PASS  typecheck @boss-man/web" "$t/out" || fail "queued PASS line: $(cat "$t/out")"

  # A lost slot wait (check-all exit 75, nothing ran) is not a failure: check-quick says so and exits 75, which the
  # merge gate retries, keeping check-all's "gave up waiting" line it matches on. A real failure elsewhere still wins (exit 1).
  hold_slot
  run 75 "lost slot wait" CHECK_ALL_LOCK_WAIT=2
  grep -q "^SKIP  heavy phase (typecheck, related tests): gave up waiting for a check slot (nothing ran)" "$t/out" || fail "no SKIP line: $(cat "$t/out")"
  grep -q "check-all: gave up waiting for the heavy-phase lock" "$t/out" || fail "gate wording lost: $(cat "$t/out")"
  ! grep -q "check-quick: FAILED" "$t/out" || fail "lost wait reported as FAILED: $(cat "$t/out")"
  notlogged "typecheck" "lost slot wait"
  logged "pnpm --filter @boss-man/web build" "steps after a lost wait still run"
  run 1 "lost slot wait plus a failed build" CHECK_ALL_LOCK_WAIT=2 FAIL_ON=build
  grep -q "^SKIP  heavy phase" "$t/out" || fail "no SKIP line with a failure: $(cat "$t/out")"
  grep -q "^FAIL  build web" "$t/out" || fail "build FAIL line: $(cat "$t/out")"
  grep -q "check-quick: FAILED" "$t/out" || fail "no FAILED summary: $(cat "$t/out")"
  release_slot

  # check-all killed by a signal while it waits: a FAIL line names the signal (it used to be a bare "check-quick: FAILED").
  hold_slot
  : >"$LOG"
  start_cq
  wait_for_slot_wait "signalled run"
  # The "waiting" line comes from the queued check-all, so it is up; still poll (up to 60 s) instead of reading the process
  # list once, and never signal an empty list.
  pids=()
  for _ in $(seq 1 600); do
    mapfile -t pids < <(pgrep -f "$repo/scripts/check-all.sh" || true)
    [ "${#pids[@]}" -eq 0 ] || break
    # test-lines-ok: kill -0 only asks whether check-quick is still running; its "No such process" is the answer, not a lost error
    kill -0 "$cq" 2>/dev/null || break
    sleep 0.1
  done
  [ "${#pids[@]}" -gt 0 ] || fail "no check-all process to signal within 60 s: $(cat "$t/out")"
  kill -TERM "${pids[@]}"
  rc=0; wait "$cq" || rc=$?
  release_slot
  [ "$rc" -eq 1 ] || fail "signalled run rc $rc: $(cat "$t/out")"
  grep -q "^FAIL  heavy phase (typecheck, related tests): killed by signal TERM (exit 143)" "$t/out" || fail "no signal FAIL line: $(cat "$t/out")"
  notlogged "typecheck" "signalled run"
fi

# Whole-repo tests (BOS-1732): at the merge gate every test of a touched package that reads repo files by path, or renders the
# built web app in a browser, runs; found by what the file contains, so new tests need no list. A hand run skips them.
# The test files live in the base commit (they are not what the branch changes), as in a real repo.
g checkout -q main
wr() { mkdir -p "$repo/$(dirname "$1")"; printf '%s\n' "$2" >"$repo/$1"; }
wr apps/server/test/ratchet.test.ts 'import { readFileSync } from "node:fs"; const root = new URL(".", import.meta.url); readFileSync(root);'
wr apps/server/test/plain.test.ts 'import { readFileSync } from "node:fs"; readFileSync("/tmp/fixture-made-by-the-test");'
wr apps/server/test/locate-only.test.ts 'const here = __dirname; it("x", () => here);'
# BOS-3360: vitest runs from the package folder, so a literal relative path is a repo read (the decision-card writers guard).
wr apps/server/test/writers.test.ts 'import { readFileSync } from "node:fs"; readFileSync("src/services/decisions.ts", "utf8");'
# shellcheck disable=SC2016  # the ${p} is TypeScript, written into the file as it stands
wr apps/server/test/built-path.test.ts 'import { readFileSync } from "node:fs"; const p = "/tmp/x"; readFileSync(`${p}.br`);'
wr apps/web/test/scan.ts 'import { readdirSync } from "node:fs"; export const SRC = new URL("..", import.meta.url); readdirSync(SRC);'
wr apps/web/test/inventory.test.ts 'import { SRC } from "./scan"; it("x", () => SRC);'
wr apps/web/test/shell-layout.test.ts 'import { launch } from "./real-page"; await launch();'
wr apps/web/test/pure.test.ts 'it("adds", () => 1 + 1);'
wr apps/runner/test/fence.test.ts '// mentions chromium only in a comment'
# BOS-1789: a server test that reads the web pages by path; a test that reaches a reading helper through an alias, two folders
# down and through a second helper; a runner test whose helper reads another package.
wr apps/server/test/reads-web.test.ts 'import { readFileSync } from "node:fs"; const WEB = new URL("../../web/src/", import.meta.url); readFileSync(WEB);'
wr apps/server/test/lib/deep/scan.ts 'import { readdirSync } from "node:fs"; export const ROOT = new URL("..", import.meta.url); readdirSync(ROOT);'
wr apps/server/test/lib/mid.ts 'import { ROOT } from "./deep/scan.js"; export const R = ROOT;'
wr apps/server/test/aliased.test.ts 'import { R } from "@/lib/mid"; it("x", () => R);'
wr apps/runner/test/helpers/read-root.ts 'import { readFileSync } from "node:fs"; export const D = readFileSync(process.cwd() + "/apps/web/Dockerfile");'
wr apps/runner/test/via-helper.test.ts 'const { D } = await import("~/helpers/read-root"); it("x", () => D);'
g add -A; g commit -q -m "test files"; g update-ref refs/remotes/origin/main HEAD
wrt() { grep -qF "$1" "$t/out" || fail "$2: expected '$1' in: $(cat "$t/out")"; }
# Not at the gate and not asked for: skipped.
g checkout -q -B wr1 origin/main; commit apps/server/src/other.ts
run 0 "a hand run leaves whole-repo tests out" env
notlogged "ratchet.test.ts" "hand run whole-repo"
# At the gate: the server's reading tests run, as one named-file run from the package; a test that reads only its own fixture
# and a test that only finds its folder do not.
run 0 "the gate runs the whole-repo tests of a touched package" env BOSSMAN_MERGE_CHECK=1
logged "pnpm --filter @boss-man/server exec vitest run test/aliased.test.ts test/ratchet.test.ts test/reads-web.test.ts test/writers.test.ts" "gate server"
notlogged "plain.test.ts" "gate server plain"
notlogged "built-path.test.ts" "gate server built path"
notlogged "locate-only.test.ts" "gate server locate-only"
notlogged "@boss-man/web exec vitest run" "gate untouched web package"
# BOS-1789 criterion 2: the test that imports a reading helper through an alias, two folders down and through a second helper is picked up.
logged "test/aliased.test.ts" "aliased nested helper"
# Criterion 1 (the other side): a server change does not run the runner test whose helper reads apps/web.
notlogged "via-helper.test.ts" "gate server change, runner test reads web"
wrt "PASS  whole-repo tests (apps/server, 4 files)" "gate PASS line"
# CHECK_QUICK_WHOLE_REPO=1 asks for them in a hand run.
run 0 "a hand run can ask for them" env CHECK_QUICK_WHOLE_REPO=1
logged "pnpm --filter @boss-man/server exec vitest run test/aliased.test.ts test/ratchet.test.ts test/reads-web.test.ts" "asked for"
# A web change runs the browser tests and the tests that read through a helper; a pure test stays out.
g checkout -q -B wr2 origin/main; commit apps/web/src/lib/format.ts
run 0 "a web change at the gate" env BOSSMAN_MERGE_CHECK=1
logged "pnpm --filter @boss-man/web exec vitest run test/inventory.test.ts test/shell-layout.test.ts" "gate web"
notlogged "pure.test.ts" "gate web pure"
# BOS-1789 criterion 1: a web-page-only change runs the server test that reads apps/web by path, and the runner test whose helper
# reads apps/web, but not the server tests that read only the server's own files.
logged "pnpm --filter @boss-man/server exec vitest run test/reads-web.test.ts" "web change runs the server test that reads the web pages"
notlogged "ratchet.test.ts" "web change, server test that reads only server files"
notlogged "aliased.test.ts" "web change, server test that reads only server files (helper)"
logged "exec vitest run test/via-helper.test.ts" "web change runs the runner test whose helper reads the web app"
wrt "PASS  whole-repo tests (apps/server, 1 files)" "web change server PASS line"
# A hand run of the same change leaves them out.
run 0 "a hand run of a web change skips cross-package tests" env
notlogged "reads-web.test.ts" "hand run web change"
run 0 "a web change at the gate (again, for the build)" env BOSSMAN_MERGE_CHECK=1
# The browser tests open apps/web/dist and skip without it: the build runs first, once, before the whole-repo run.
[ "$(grep -cF "pnpm --filter @boss-man/web build" "$LOG")" -eq 1 ] || fail "web built not exactly once: $(cat "$LOG")"
[ "$(grep -nF -m 1 "pnpm --filter @boss-man/web build" "$LOG" | cut -d: -f1)" -lt "$(grep -nF -m 1 "pnpm --filter @boss-man/web exec vitest run test/inventory" "$LOG" | cut -d: -f1)" ] || fail "web build after the browser tests: $(cat "$LOG")"
# A hand run (no whole-repo tests) still builds after the slot, as before.
run 0 "a hand run of a web change builds once" env
[ "$(grep -cF "pnpm --filter @boss-man/web build" "$LOG")" -eq 1 ] || fail "hand run: web built not exactly once: $(cat "$LOG")"
# BOS-4138: a site change runs the command gate over the changed files (a site .md runs no related test, so the step itself is
# what reads a guide page or a shared block); the website's own gate test is left to the merge gate on a hand run.
g checkout -q -B sitegate1 origin/main; commit apps/site/src/guides/install-on-linux.md
run 0 "a site change runs the command gate on the changed file" env
logged "node apps/site/scripts/commands.mjs --changed=A	apps/site/src/guides/install-on-linux.md" "site change gate step"
notlogged "test/commands-site-gate.test.ts" "hand run leaves the whole-repo gate test out"
# A change to a site guide's shared block (a .md, not a .ts, so no related test) still runs the site's publish-gate test at
# the gate: it reads the repo (build.mjs) and builds the site, so the gate runs it as a whole-repo test of apps/site.
g checkout -q -B sitegate2 origin/main; commit apps/site/src/guides/_shared/install/get-the-files.md
run 0 "a guide change at the gate runs the website's own publish-gate test" env BOSSMAN_MERGE_CHECK=1
logged "pnpm --filter @boss-man/site exec vitest run test/commands-site-gate.test.ts" "site gate test on a guide change"
notlogged "test/layout.test.ts" "site gate: an unrelated site test stays out"
# A site change that is not a shared guide block does not add the site's whole-repo test on top of its related ones.
g checkout -q -B sitegate3 origin/main; commit apps/site/src/pages/index.html
run 0 "plain site change at the gate" env BOSSMAN_MERGE_CHECK=1
notlogged "test/commands-site-gate.test.ts" "site gate test only for a shared guide block"
# Back to the web-change branch: the cases below expect its whole-repo tests.
g checkout -q wr2
# A failing whole-repo test fails the check.
run 1 "a failing whole-repo test fails the gate" env BOSSMAN_MERGE_CHECK=1 FAIL_ON=inventory.test
grep -q "^FAIL  whole-repo tests (apps/web" "$t/out" || fail "no FAIL line: $(cat "$t/out")"
# A shared change touches every package.
g checkout -q -B wr3 origin/main; commit packages/shared/src/other.ts
run 0 "a shared change at the gate" env BOSSMAN_MERGE_CHECK=1
logged "@boss-man/server exec vitest run test/aliased.test.ts test/ratchet.test.ts test/reads-web.test.ts" "gate shared server"
logged "@boss-man/web exec vitest run" "gate shared web"
# BOS-4792: when the typechecks pass, nothing is left out of a merge check.
logged "@boss-man/shared exec vitest related --run src/other.ts" "passing typechecks: related tests run"
! grep -q "a typecheck failed" "$t/out" || fail "passing typechecks left a step out: $(cat "$t/out")"

# BOS-4792: in a merge check a failed typecheck lets the other typechecks finish, then ends the check without the tests.
g checkout -q -B compile1 wr3; mkdir -p "$repo/scripts"; echo 'exit 0' >"$repo/scripts/compiled.test.sh"; commit apps/server/src/other.ts
run 1 "a typecheck fails in a merge check" env BOSSMAN_MERGE_CHECK=1 "FAIL_ON=server typecheck" "FAIL_MSG=src/a.ts(1,2): error TS2304: Cannot find name 'x'."
for p in server web shared other; do logged "pnpm --filter @boss-man/$p typecheck" "the other typechecks still run"; done
! sed -n '/^pnpm --filter .* typecheck$/,$p' "$LOG" | grep "exec vitest" >/dev/null || fail "a test step ran after a failed typecheck: $(cat "$LOG")"
wrt "FAIL  typecheck @boss-man/server (exit 1)" "compile failure named"
wrt "error TS2304: Cannot find name 'x'." "compile error shown"
for s in "tests related to @boss-man/shared changes" "tests related to @boss-man/server changes" "whole-repo tests (apps/server," "whole-repo tests (apps/web," "shell tests (1: scripts/compiled.test.sh)" "build web"; do
  grep -F "SKIP  $s" "$t/out" | grep -F ": a typecheck failed, so this merge check ends without it" >/dev/null || fail "no SKIP line with the reason for '$s': $(cat "$t/out")"
done
! grep -q "^PASS  shell tests" "$t/out" || fail "shell tests ran after a failed typecheck: $(cat "$t/out")"
wrt "check-quick: FAILED" "compile failure ends the check as failed"
# The same branch by hand still runs its tests.
run 1 "a typecheck fails in a hand run" env "FAIL_ON=server typecheck"
logged "@boss-man/shared exec vitest related --run" "hand run keeps its tests"
# A failing test step is handled as before: the steps after it still run.
run 1 "a failed test step stops nothing" env BOSSMAN_MERGE_CHECK=1 "FAIL_ON=vitest related"
logged "@boss-man/server exec vitest run" "whole-repo tests after a failed related run"
! grep -q "a typecheck failed" "$t/out" || fail "a failed test step left a step out: $(cat "$t/out")"

# BOS-3878: a test file runs once per check. The server's whole-repo test that also imports the changed file is already in the
# related run, so the whole-repo step leaves it out and says so; a browser test is never left out (it skips without the built
# app, and the whole-repo step builds it first). CHECK_QUICK_DEDUPE=0 gives the old lists.
g checkout -q main
wr apps/server/src/services/once-only.ts 'export const hub = 1;'
wr apps/server/test/zz-twice-reader.test.ts 'import { hub } from "../src/services/once-only.js"; import { readFileSync } from "node:fs"; readFileSync(new URL("..", import.meta.url)); it("x", () => hub);'
# BOS-5000: linked to once-only only through type-only imports, which vitest does not follow. The import-graph --list still
# names it, but the related run's own output does not, so the whole-repo step must run it.
wr apps/server/src/services/type-mid.ts 'import type { hub } from "./once-only.js"; export type Mid = typeof hub;'
wr apps/server/test/zz-type-only-reader.test.ts 'import type { Mid } from "../src/services/type-mid.js"; import { readFileSync } from "node:fs"; readFileSync(new URL("..", import.meta.url)); type X = Mid; it("x", () => true);'
wr apps/web/src/lib/once-only-web.ts 'export const w = 1;'
wr apps/web/test/zz-twice-browser.test.ts 'import { w } from "../src/lib/once-only-web"; import { launch } from "./real-page"; await launch(); it("x", () => w);'
g add -A; g commit -q -m "hub readers"; g update-ref refs/remotes/origin/main HEAD
g checkout -q -B dedupe1 origin/main; commit apps/server/src/services/once-only.ts
run 0 "a server change whose related run reaches a whole-repo test" env BOSSMAN_MERGE_CHECK=1 VITEST_RAN="test/zz-twice-reader.test.ts"
logged "pnpm --filter @boss-man/server exec vitest related --run src/services/once-only.ts --reporter=default" "dedupe: related run asks for per-file output"
logged "exec vitest run test/aliased.test.ts test/ratchet.test.ts test/reads-web.test.ts test/writers.test.ts test/zz-type-only-reader.test.ts" "dedupe: the other whole-repo tests still run"
notlogged "zz-twice-reader.test.ts" "dedupe: a whole-repo test the related run already ran"
logged "test/zz-type-only-reader.test.ts" "dedupe: a test linked only through a type-only import still runs (BOS-5000)"
wrt "INFO  1 test files left out of the whole-repo step (apps/server)" "dedupe: the log says what it left out"
wrt "PASS  whole-repo tests (apps/server, 5 files)" "dedupe: the step runs the rest"
run 0 "the old lists on request" env BOSSMAN_MERGE_CHECK=1 CHECK_QUICK_DEDUPE=0
logged "test/writers.test.ts test/zz-twice-reader.test.ts" "CHECK_QUICK_DEDUPE=0 runs it again"
# BOS-5000: an unknown report (the stub prints no per-file lines by default) means run the file again, never leave it out.
run 0 "a related run whose output names no file" env BOSSMAN_MERGE_CHECK=1
logged "test/writers.test.ts test/zz-twice-reader.test.ts" "empty report: the whole-repo step runs it again"
# BOS-5000: real server runs with BOSSMAN_TEST_SHARE_PROCESS=1 print the project tag before the path; both shared and
# isolated prefixed lines count as already run.
run 0 "a related run whose lines carry vitest project tags" env BOSSMAN_MERGE_CHECK=1 VITEST_RAN="|shared-1|test/zz-twice-reader.test.ts |isolated|test/zz-type-only-reader.test.ts"
logged "exec vitest run test/aliased.test.ts test/ratchet.test.ts test/reads-web.test.ts test/writers.test.ts" "project-prefixed report: the other whole-repo tests still run"
notlogged "zz-twice-reader.test.ts" "project-prefixed report: shared-project test left out"
notlogged "zz-type-only-reader.test.ts" "project-prefixed report: isolated-project test left out"
wrt "INFO  2 test files left out of the whole-repo step (apps/server)" "project-prefixed report: both counted"
# BOS-5000: a skipped file (↓) did not run, so the whole-repo step runs it again.
run 0 "a related run that only skipped a test file" env BOSSMAN_MERGE_CHECK=1 VITEST_SKIPPED="test/zz-twice-reader.test.ts"
logged "test/writers.test.ts test/zz-twice-reader.test.ts" "skipped report: the whole-repo step runs it again"
g checkout -q -B dedupe2 origin/main; commit apps/web/src/lib/once-only-web.ts
run 0 "a web change whose related run reaches a browser test" env BOSSMAN_MERGE_CHECK=1
logged "pnpm --filter @boss-man/web exec vitest related --run src/lib/once-only-web.ts" "dedupe: web related run"
logged "pnpm --filter @boss-man/web exec vitest run test/inventory.test.ts test/shell-layout.test.ts test/zz-twice-browser.test.ts" "dedupe: a browser test is never left out"

# BOS-4294 (BOS-4291 F1): a web change runs only the browser tests it can reach. A render test runs when it imports a changed file
# (or one that imports it), names a changed file by name (the style sheet it reads), or mounts the whole app (real-page) while a
# file under src/ changed. A browser test that reaches none of them stays out, and the log says how many. A change the pick cannot
# tie to files (vite.config.ts, a setup file under test/) runs all of them; CHECK_QUICK_BROWSER_ALL=1 does too.
g checkout -q main
wr apps/web/src/lib/render-a.ts 'export const a = 1;'
wr apps/web/src/lib/render-b.ts 'export const b = 1;'
wr apps/web/src/styles.css 'body { margin: 0; }'
wr apps/web/test/zz-render-a.test.ts 'import { a } from "../src/lib/render-a"; import { chromium } from "playwright"; it("x", () => [a, chromium]);'
wr apps/web/test/zz-render-b.test.ts 'import { b } from "../src/lib/render-b"; import { chromium } from "playwright"; it("x", () => [b, chromium]);'
wr apps/web/test/zz-render-css.test.ts 'import { readFileSync } from "node:fs"; import { chromium } from "playwright"; const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8"); it("x", () => [css, chromium]);'
wr apps/web/vitest.config.ts 'export default {};'
# a whole-app test that starts its own Vite server (board-wheel.test.ts and others): no real-page, no dist
wr apps/web/test/zz-vite.test.ts 'import { chromium } from "playwright"; const vite = await import("vite"); const server = await vite.createServer({}); it("x", () => [chromium, server]);'
g add -A; g commit -q -m "render tests"; g update-ref refs/remotes/origin/main HEAD
g checkout -q -B browser1 origin/main; commit apps/web/src/lib/render-a.ts
run 0 "a web change reaches one render test" env BOSSMAN_MERGE_CHECK=1
logged "pnpm --filter @boss-man/web exec vitest run test/inventory.test.ts test/shell-layout.test.ts test/zz-render-a.test.ts test/zz-twice-browser.test.ts test/zz-vite.test.ts" "browser pick: the importer and the whole-app tests run, the Vite-mounted one too"
notlogged "zz-render-b.test.ts" "browser pick: a render test of another file stays out"
notlogged "zz-render-css.test.ts" "browser pick: a style-sheet test stays out when no style sheet changed"
wrt "INFO  browser tests (apps/web): 4 of 6 run; the change cannot reach the other 2" "browser pick: the log says how many it left out"
# the log lists each test that ran and why (review of BOS-4294: it printed only the count)
wrt "INFO  browser tests (apps/web) the change can reach, and why:" "browser pick: the log lists the tests"
wrt "INFO    test/zz-render-a.test.ts: imports a changed file, or is one" "browser pick: the log says why the importer ran"
wrt "INFO    test/zz-vite.test.ts: mounts the whole app" "browser pick: the log says why the Vite-mounted test ran"
g checkout -q -B browser2 origin/main; commit apps/web/src/styles.css
run 0 "a style sheet change" env BOSSMAN_MERGE_CHECK=1
logged "test/shell-layout.test.ts test/zz-render-a.test.ts test/zz-render-b.test.ts test/zz-render-css.test.ts" "browser pick: a style sheet change runs every browser test"
wrt "INFO  browser tests (apps/web): all of them run, because apps/web/src/styles.css changed" "browser pick: the log says why a style sheet runs them all"
g checkout -q -B browser3 origin/main; commit apps/web/vitest.config.ts
run 0 "a web config change" env BOSSMAN_MERGE_CHECK=1
logged "test/zz-render-a.test.ts test/zz-render-b.test.ts test/zz-render-css.test.ts" "browser pick: a change it cannot tie to files runs every browser test"
! grep -q "browser tests (apps/web): [0-9]* of" "$t/out" || fail "browser pick: no narrowing line when everything runs: $(cat "$t/out")"
wrt "INFO  browser tests (apps/web): all of them run, because apps/web/vitest.config.ts changed" "browser pick: the log says why a config change runs them all"
g checkout -q -B browser4 origin/main; commit apps/web/src/lib/render-a.ts
run 0 "all browser tests on request" env BOSSMAN_MERGE_CHECK=1 CHECK_QUICK_BROWSER_ALL=1
logged "test/zz-render-a.test.ts test/zz-render-b.test.ts test/zz-render-css.test.ts" "browser pick: CHECK_QUICK_BROWSER_ALL=1 runs every browser test"
# A browser test is still run for a package it reads by path when that package changes: only apps/web's own change is narrowed.
g checkout -q main
wr apps/web/test/zz-reads-server.test.ts 'import { readFileSync } from "node:fs"; import { chromium } from "playwright"; readFileSync(new URL("../../server/src/app.ts", import.meta.url)); it("x", () => chromium);'
g add -A; g commit -q -m "browser test that reads the server"; g update-ref refs/remotes/origin/main HEAD
g checkout -q -B browser5 origin/main; commit apps/server/src/other.ts
run 0 "a server change at the gate" env BOSSMAN_MERGE_CHECK=1
logged "pnpm --filter @boss-man/web exec vitest run test/zz-reads-server.test.ts" "browser pick: a browser test that reads the changed package runs"
notlogged "zz-render-a.test.ts" "browser pick: a server change reaches no render test"
g checkout -q -B browser6 origin/main; commit apps/web/src/lib/render-b.ts
run 0 "a web change, the server-reading browser test" env BOSSMAN_MERGE_CHECK=1
notlogged "zz-reads-server.test.ts" "browser pick: a browser test is not run for a web change it cannot reach"

# BOS-2334: a shared change runs the other packages' tests that use the names it exports. BOS-2327 changed OWNER_TABS in
# packages/shared/src/owner-controls.ts; the server's owner-screens test reaches it through its owner-screens service,
# and only GitHub ran it. Types are left to the typecheck; a test that uses none of the names is not picked.
g checkout -q main
wr packages/shared/src/tabs.ts 'export const OWNER_TABS = ["a"];
export function tabLabel(t: string) { return t; }
export type TabKind = "x";
export interface TabShape { k: TabKind }'
wr packages/shared/src/tab-menu.ts 'import { OWNER_TABS } from "./tabs.js";
export const MENU_ROWS = OWNER_TABS.length;'
wr packages/shared/src/index.ts 'export * from "./tabs.js";
export * from "./tab-menu.js";'
wr apps/server/src/services/screens.ts 'import { OWNER_TABS } from "@boss-man/shared";
export const screens = () => OWNER_TABS;'
wr apps/server/test/screens.test.ts 'import { screens } from "../src/services/screens.js";
it("x", () => screens());'
wr apps/server/test/direct.test.ts 'import {
  tabLabel,
} from "@boss-man/shared";
it("x", () => tabLabel("a"));'
wr apps/server/test/kind-only.test.ts 'import type { TabKind } from "@boss-man/shared"; const k: TabKind = "x";'
wr apps/server/test/unrelated.test.ts 'import { screensOther } from "../src/services/other.js"; it("x", () => screensOther);'
wr apps/web/src/menu.ts 'import { MENU_ROWS } from "@boss-man/shared"; export const rows = MENU_ROWS;'
wr apps/web/test/menu.test.tsx 'import { rows } from "@/menu"; it("x", () => rows);'
g add -A; g commit -q -m "shared users"; g update-ref refs/remotes/origin/main HEAD
g checkout -q -B sc1 origin/main; commit packages/shared/src/tabs.ts
run 0 "a shared change at the gate runs the tests that use its names" env BOSSMAN_MERGE_CHECK=1
logged "pnpm --filter @boss-man/server exec vitest related --run test/direct.test.ts test/screens.test.ts" "server tests using the changed names"
# A shared file that imports the changed one (tab-menu.ts) is followed: web's test of a user of MENU_ROWS runs too.
logged "pnpm --filter @boss-man/web exec vitest related --run test/menu.test.tsx" "web test through a shared file that imports the changed one"
logged "pnpm --filter @boss-man/shared exec vitest related --run src/tabs.ts" "shared's own related run is unchanged"
notlogged "unrelated.test.ts" "a server test that uses none of the names"
notlogged "kind-only.test.ts" "a test that uses only a type of the changed file"
# A hand run picks them too.
run 0 "a hand run of a shared change" env
logged "pnpm --filter @boss-man/server exec vitest related --run test/direct.test.ts test/screens.test.ts" "hand run server"
# A user that many tests import (a hub, like the server's app.ts) is not followed: its tests are left to the full check and GitHub.
g checkout -q main
wr apps/server/src/hub.ts 'import { OWNER_TABS } from "@boss-man/shared"; export const app = OWNER_TABS;'
for i in 1 2 3; do wr "apps/server/test/via-hub$i.test.ts" 'import { app } from "../src/hub.js"; it("x", () => app);'; done
g add -A; g commit -q -m "hub"; g update-ref refs/remotes/origin/main HEAD
g checkout -q -B sc5 origin/main; commit packages/shared/src/tabs.ts
run 0 "a hub over the limit is not followed" env BOSSMAN_MERGE_CHECK=1 CHECK_QUICK_HUB_TESTS=2
logged "pnpm --filter @boss-man/server exec vitest related --run test/direct.test.ts test/screens.test.ts" "hub: the other picks stay"
notlogged "via-hub" "hub: tests through a hub"
run 0 "a file within the limit is followed" env BOSSMAN_MERGE_CHECK=1 CHECK_QUICK_HUB_TESTS=3
logged "test/via-hub1.test.ts test/via-hub2.test.ts test/via-hub3.test.ts" "within the limit"
# A change that only re-exports (index.ts) picks nothing extra; typecheck covers it.
g checkout -q -B sc2 origin/main; commit packages/shared/src/index.ts
run 0 "an index.ts change" env BOSSMAN_MERGE_CHECK=1
notlogged "@boss-man/server exec vitest related" "index.ts only"
# A type-only file picks nothing.
g checkout -q main
wr packages/shared/src/kinds.ts 'export type Kind = "a";
export interface Shape { k: Kind }'
wr apps/server/test/kinds.test.ts 'import type { Kind } from "@boss-man/shared"; const k: Kind = "a";'
g add -A; g commit -q -m "types"; g update-ref refs/remotes/origin/main HEAD
g checkout -q -B sc3 origin/main; commit packages/shared/src/kinds.ts
run 0 "a type-only shared change" env BOSSMAN_MERGE_CHECK=1
notlogged "@boss-man/server exec vitest related" "type-only"
logged "pnpm --filter @boss-man/server typecheck" "type-only change still typechecks the server"
# A broad pick (over 15 files) is skipped by a hand run, with the usual line, and run at the gate.
g checkout -q main
for i in $(seq 1 16); do wr "apps/server/test/use$i.test.ts" 'import { tabLabel } from "@boss-man/shared"; it("x", () => tabLabel("b"));'; done
g add -A; g commit -q -m "many users"; g update-ref refs/remotes/origin/main HEAD
g checkout -q -B sc4 origin/main; commit packages/shared/src/tabs.ts
run 0 "a broad shared pick, hand run" env
grep -qF "SKIP related tests: too broad for a hand run, the merge gate runs them (apps/server;" "$t/out" || fail "broad shared pick: no SKIP line: $(cat "$t/out")"
notlogged "@boss-man/server exec vitest related" "broad shared pick, hand run"
run 0 "a broad shared pick at the gate" env BOSSMAN_MERGE_CHECK=1
logged "test/use16.test.ts" "broad shared pick at the gate"
run 1 "a failing picked test fails the gate" env BOSSMAN_MERGE_CHECK=1 FAIL_ON=screens.test
grep -q "^FAIL  tests related to @boss-man/server changes" "$t/out" || fail "picked test failure: no FAIL line: $(cat "$t/out")"

# BOS-2286 gap 1: a change outside the packages (a compose file) touches no package, but a whole-repo test that names that file
# by its repo path runs, in the slot, at the gate and in a queued check; one that names another file does not (BOS-2161 changed
# deploy/check-worker/compose.yaml with no web change, and the web test that compares it ran first on GitHub, and failed).
g checkout -q main
# A compose change also runs the compose validator (BOS-1036, tested further down): a passing stub here.
printf '#!/usr/bin/env bash\nexit 0\n' >"$repo/scripts/check-compose.sh"; chmod +x "$repo/scripts/check-compose.sh"
wr apps/web/test/worker-compose.test.ts 'import { readFileSync } from "node:fs"; readFileSync(new URL("../../../deploy/check-worker/compose.yaml", import.meta.url));'
wr apps/server/test/ntfy-compose.test.ts 'import { readFileSync } from "node:fs"; readFileSync(new URL("../../../deploy/ntfy.yml", import.meta.url));'
wr apps/runner/test/helpers/compose.ts 'import { readFileSync } from "node:fs"; export const C = readFileSync(new URL("../../../../docker-compose.yml", import.meta.url));'
wr apps/runner/test/caps.test.ts 'import { C } from "./helpers/compose"; it("x", () => C);'
g add -A; g commit -q -m "compose readers"; g update-ref refs/remotes/origin/main HEAD
g checkout -q -B wr4 origin/main; commit deploy/check-worker/compose.yaml docker-compose.yml
run 0 "a compose-only change at the gate" env BOSSMAN_MERGE_CHECK=1
logged "pnpm --filter @boss-man/web exec vitest run test/worker-compose.test.ts" "the web test that names the changed compose file"
logged "exec vitest run test/caps.test.ts" "a test whose helper names the changed root compose file"
notlogged "ntfy-compose.test.ts" "a test that names an unchanged compose file"
notlogged "typecheck" "compose-only change: no package typecheck"
notlogged "pnpm --filter @boss-man/web build" "no browser test picked: no web build"
# A hand run leaves whole-repo tests out, as before; it takes no check slot for them.
run 0 "a compose-only hand run" env
notlogged "worker-compose.test.ts" "hand run, compose-only"
# A browser test picked only by the path it names gets the web build first, so it does not skip.
g checkout -q main
wr apps/web/test/worker-page.test.ts 'import { launch } from "./real-page"; import { readFileSync } from "node:fs"; readFileSync(new URL("../../../deploy/check-worker/compose.yaml", import.meta.url)); await launch();'
g add -A; g commit -q -m "browser reader"; g update-ref refs/remotes/origin/main HEAD
g checkout -q -B wr5 origin/main; commit deploy/check-worker/compose.yaml
run 0 "a compose-only change picks a browser test" env BOSSMAN_MERGE_CHECK=1
logged "pnpm --filter @boss-man/web exec vitest run test/worker-compose.test.ts test/worker-page.test.ts" "browser test picked by path"
[ "$(grep -nF -m 1 "pnpm --filter @boss-man/web build" "$LOG" | cut -d: -f1)" -lt "$(grep -nF -m 1 "test/worker-page.test.ts" "$LOG" | cut -d: -f1)" ] 2>/dev/null || fail "web build before a browser test picked by path: $(cat "$LOG")"
run 1 "a failing test picked by path fails the gate" env BOSSMAN_MERGE_CHECK=1 FAIL_ON=worker-compose.test
grep -q "^FAIL  whole-repo tests (apps/web" "$t/out" || fail "path-picked failure: no FAIL line: $(cat "$t/out")"

# BOS-2286 gap 2: the shell tests whose subject changed run in a queued check and at the gate, through scripts/test-shell.sh (the
# real one: these tests run for real). They leave a mark in $TMPDIR, the one variable test-shell.sh passes on besides PATH and HOME.
mkdir -p "$t/marks"
g checkout -q main
st() { # st <test path> <body>: a shell test that marks that it ran, then runs body
  mkdir -p "$repo/$(dirname "$1")"
  # shellcheck disable=SC2016  # $0, $here and $TMPDIR are for the test to expand when it runs
  printf '#!/usr/bin/env bash\nhere="$(cd "$(dirname "$0")" && pwd)"\n[ "${TMPDIR##*/}" != marks ] || : >"$TMPDIR/ran-%s"\n%s\n' "$(basename "$1")" "$2" >"$repo/$1"; chmod +x "$repo/$1"
}
printf '#!/usr/bin/env bash\nexit 0\n' >"$repo/scripts/subject.sh"; chmod +x "$repo/scripts/subject.sh"
# shellcheck disable=SC2016  # test bodies: expanded when the test runs
st scripts/subject.test.sh '"$here/subject.sh"'
st scripts/reads-ntfy.test.sh 'test -n "deploy/ntfy.yml"'
# shellcheck disable=SC2016
st scripts/whole.test.sh 'git -C "$here/.." ls-files >/dev/null'
# shellcheck disable=SC2016
st scripts/own-temp.test.sh 'T="$(mktemp -d)"; (cd "$T" && git ls-files >/dev/null 2>&1) || true'
st scripts/check-x.test.sh 'test -n "check-x.sh"'
# BOS-4539: a test that reads files by a glob (deploy-image-pins.test.sh loops deploy/*.yml) is picked by a changed file the glob matches,
# not only by a file it names; a glob only in a comment does not count.
st scripts/reads-glob.test.sh 'for f in deploy/*.yml; do :; done'
st scripts/comment-glob.test.sh '# for f in deploy/*.yml; do :; done'
# Only a code line counts as reading the repo: one in a quoted string (a fixture) or a comment does not.
st scripts/quoted.test.sh "echo 'git ls-files' # git ls-files"
# A changed file named only on a comment line does not pick the test (BOS-3012), by repo path (sh2) or by file name (sh3).
st scripts/comment-ntfy.test.sh '  # reads deploy/ntfy.yml'
st scripts/comment-x.test.sh '# runs x.sh'
# A test marked fixture-paths-only (BOS-4516) names real repo paths in fixtures it never reads: the repo-path rule skips it (sh2),
# but the file-name rule for its own folder still picks it when a script it names changes (sh3). test-lines-baseline.json in
# the same folder (scripts/test-lines-baseline.json, BOS-4564) does not pick it: the test only names it in a fixture. A data
# file the test really reads (scripts/squeeze-skip.txt) still picks it (sh5).
# shellcheck disable=SC2016
st scripts/fixture-only.test.sh '# shell-tests-for-changes: fixture-paths-only
: "deploy/ntfy.yml" "$here/x.sh" "$here/test-lines-baseline.json" "$here/squeeze-skip.txt"'
g add -A; g commit -q -m "shell tests"; g update-ref refs/remotes/origin/main HEAD
marks() { find "$t/marks" -maxdepth 1 -name 'ran-*' -printf '%f\n' | sed 's/^ran-//' | sort | tr '\n' ' '; }
g checkout -q -B sh1 origin/main; commit scripts/subject.sh
rm -f "$t/marks"/*; run 0 "a queued check runs the shell test of a changed script" env BOSSMAN_MERGE_CHECK=1 TMPDIR="$t/marks"
[ "$(marks)" = "subject.test.sh whole.test.sh " ] || fail "shell tests for a changed script: ran $(marks): $(cat "$t/out")"
grep -q "^PASS  shell tests (2: scripts/subject.test.sh scripts/whole.test.sh)" "$t/out" || fail "shell tests PASS line: $(cat "$t/out")"
# A hand run leaves them to the queued check, like the whole-repo tests.
rm -f "$t/marks"/*; run 0 "a hand run of a changed script" env TMPDIR="$t/marks"
[ -z "$(marks)" ] || fail "hand run ran shell tests: $(marks)"
# A planted failure in the subject fails the check, and names the test.
printf '#!/usr/bin/env bash\necho planted failure; exit 1\n' >"$repo/scripts/subject.sh"; g add -A; g commit -q -m "planted"
rm -f "$t/marks"/*; run 1 "a planted failure in a changed script's test" env BOSSMAN_MERGE_CHECK=1 TMPDIR="$t/marks"
grep -q "^FAIL  shell tests (2: scripts/subject.test.sh scripts/whole.test.sh)" "$t/out" || fail "planted: no FAIL line: $(cat "$t/out")"
grep -qF "test-shell: FAILED scripts/subject.test.sh" "$t/out" || fail "planted: failing test not named: $(cat "$t/out")"
# A changed compose file runs the shell test that names it by path, and a server change only the whole-repo one.
g checkout -q -B sh2 origin/main; commit deploy/ntfy.yml
rm -f "$t/marks"/*; run 0 "a queued check runs the shell test naming a changed compose file" env BOSSMAN_MERGE_CHECK=1 TMPDIR="$t/marks"
[ "$(marks)" = "reads-glob.test.sh reads-ntfy.test.sh whole.test.sh " ] || fail "shell tests for a compose change: ran $(marks)"
g checkout -q -B sh3 origin/main; commit apps/server/src/s.ts scripts/x.sh
rm -f "$t/marks"/*; run 0 "x.sh does not pick check-x.test.sh" env BOSSMAN_MERGE_CHECK=1 TMPDIR="$t/marks"
[ "$(marks)" = "fixture-only.test.sh whole.test.sh " ] || fail "shell tests for a server change and x.sh: ran $(marks)"
g checkout -q -B sh4 origin/main; commit scripts/test-lines-baseline.json
rm -f "$t/marks"/*; run 0 "a scripts data file does not pick a fixture-paths-only test" env BOSSMAN_MERGE_CHECK=1 TMPDIR="$t/marks"
[ "$(marks)" = "whole.test.sh " ] || fail "shell tests for a baseline data-file change: ran $(marks)"
g checkout -q -B sh5 origin/main; commit scripts/squeeze-skip.txt
rm -f "$t/marks"/*; run 0 "a data file the fixture-paths-only test reads still picks it" env BOSSMAN_MERGE_CHECK=1 TMPDIR="$t/marks"
[ "$(marks)" = "fixture-only.test.sh whole.test.sh " ] || fail "shell tests for a read data-file change: ran $(marks)"
# The full check that runs next runs every shell test itself: none here.
g checkout -q sh1
rm -f "$t/marks"/*; run 0 "full check next runs no shell tests" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_FULL_CHECK_NEXT=1 TMPDIR="$t/marks"
[ -z "$(marks)" ] || fail "full check next ran shell tests: $(marks)"
g checkout -q -B feature origin/main

# BOS-2386: a test in any package that names a string the branch removed or renamed runs, with the string in the log. BOS-2326
# renamed the Ctrl+K box's aria-label, and web's keyboard-shortcuts test (no import of the changed file) failed first at the merge.
g checkout -q main
wr apps/web/src/Box.tsx 'export const Box = () => <input aria-label="Search tickets, wiki and chats" title="Kept label here" />;
export const Help = () => <dd>Old help line text</dd>;'
wr apps/web/src/routes.ts 'export const NOTICES = "#/settings/old-path";
export const KEY = "x";'
wr apps/web/test/shortcuts.test.tsx 'it("x", () => screen.findByRole("combobox", { name: "Search tickets, wiki and chats" }));'
wr apps/web/test/help.test.tsx 'it("x", () => screen.getByText("Old help line text"));'
wr apps/server/test/screen-path.test.ts 'it("x", () => expect(r8("Open #/settings/old-path")).toEqual([]));'
wr apps/server/test/kept.test.ts 'it("x", () => expect("Kept label here").toBeTruthy());'
for i in 1 2 3; do wr "apps/launcher/test/common$i.test.ts" 'it("x", () => "Common label text");'; done
wr apps/web/src/common.ts 'export const C = "Common label text";'
g add -A; g commit -q -m "labels"; g update-ref refs/remotes/origin/main HEAD
g checkout -q -B rn1 origin/main
wr apps/web/src/Box.tsx 'export const Box = () => <input aria-label="Search tickets, wiki, chats and runs" title="Kept label here" />;
export const Help = () => <dd>New help line text</dd>;'
wr apps/web/src/routes.ts 'export const NOTICES = "#/settings/new-path";
export const KEY = "y";'
wr apps/web/src/common.ts 'export const C = "Other label text";'
g add -A; g commit -q -m rename
run 0 "a web rename runs the tests that name the old strings, in any package" env
grep -q "^INFO  tests that name a string the branch removed or renamed: 6 to run" "$t/out" || fail "removed strings: no INFO line: $(cat "$t/out")"
grep -qF 'apps/web/test/shortcuts.test.tsx  ("Search tickets, wiki and chats")' "$t/out" || fail "removed strings: string not named: $(cat "$t/out")"
grep -qF 'apps/server/test/screen-path.test.ts  ("#/settings/old-path")' "$t/out" || fail "removed strings: path not named: $(cat "$t/out")"
logged "pnpm --filter @boss-man/web exec vitest run test/help.test.tsx test/shortcuts.test.tsx" "web tests naming removed strings (JSX text too)"
# The server is untouched (no typecheck), but its test naming the old Settings path runs.
logged "pnpm --filter @boss-man/server exec vitest run test/screen-path.test.ts" "an untouched package's test"
notlogged "@boss-man/server typecheck" "server untouched"
notlogged "kept.test.ts" "a string the diff keeps on the edited line"
logged "exec vitest run test/common1.test.ts test/common2.test.ts test/common3.test.ts" "a string in 3 test files is under the default limit"
# A string in more test files than CHECK_QUICK_REMOVED_COMMON is left out, and the log says so.
run 0 "a common string" env CHECK_QUICK_REMOVED_COMMON=2
grep -qF 'left out as too common: "Common label text" (in 3 test files)' "$t/out" || fail "common string: no note: $(cat "$t/out")"
notlogged "common1.test.ts" "common string left out"
# The cap keeps the files naming the most strings first, then by path, and says it cut some.
run 0 "the cap" env CHECK_QUICK_REMOVED_COMMON=2 CHECK_QUICK_REMOVED_MAX=1
grep -qF "cap hit: 3 test files name a removed string, running the first 1 (CHECK_QUICK_REMOVED_MAX)" "$t/out" || fail "cap: no note: $(cat "$t/out")"
logged "pnpm --filter @boss-man/server exec vitest run test/screen-path.test.ts" "cap keeps the first by path"
notlogged "shortcuts.test.tsx" "cap cut the rest"
# A failing picked test fails the check, at the gate too.
run 1 "a failing test naming a removed string" env BOSSMAN_MERGE_CHECK=1 FAIL_ON=shortcuts.test
grep -q "^FAIL  tests naming a string the branch removed (apps/web, 2 files)" "$t/out" || fail "removed strings: no FAIL line: $(cat "$t/out")"
# A test the branch changes itself is already in the related run: not picked twice.
wr apps/web/test/shortcuts.test.tsx 'it("x", () => screen.findByRole("combobox", { name: "Search tickets, wiki and chats" })); // still old'
g add -A; g commit -q -m "touch test"
run 0 "a changed test is not picked twice" env VITEST_RAN="test/shortcuts.test.tsx"
logged "pnpm --filter @boss-man/web exec vitest run test/help.test.tsx" "the other web pick stays"
! grep -qF "exec vitest run test/help.test.tsx test/shortcuts.test.tsx" "$LOG" || fail "changed test picked twice: $(cat "$LOG")"
logged "vitest related --run src/Box.tsx src/common.ts src/routes.ts test/shortcuts.test.tsx" "the changed test runs in the related run"
# The full check that runs next runs everything: no pick, no line.
run 0 "full check next" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_FULL_CHECK_NEXT=1
! grep -q "^INFO  tests that name a string" "$t/out" || fail "full check next listed removed-string tests: $(cat "$t/out")"
g checkout -q -B feature origin/main

# BOS-3411: a server test that calls a route the branch changes runs, with the route and why in the log. BOS-3335 added a
# confirm step to PATCH /api/agents/:id, and dashboard.test.ts (it PATCHes through app.ts, so no related run reached it)
# failed first on GitHub. The fake test is named agent-pay.test.ts, not dashboard.test.ts: a real repo path named in a
# shell test must be on scripts/shell-tests-needed.sh's list.
g checkout -q main
wr apps/server/src/routes/agents.ts 'export function agentRoutes(owner) {
  owner.patch("/api/agents/:id", async (req) => {
    return save(req.body);
  });
  owner.get("/api/agents/:id/runs", async () => []);
}'
# shellcheck disable=SC2016  # test source: the ${id} is TypeScript, not shell
wr apps/server/test/agent-pay.test.ts 'it("x", () => c.req("PATCH", `/api/agents/${id}`, { pay: 1 }));'
# shellcheck disable=SC2016
wr apps/server/test/runs.test.ts 'it("x", () => app.inject({ url: `/api/agents/${id}/runs` }));'
g add -A; g commit -q -m "routes"; g update-ref refs/remotes/origin/main HEAD
g checkout -q -B rt1 origin/main
wr apps/server/src/routes/agents.ts 'export function agentRoutes(owner) {
  owner.patch("/api/agents/:id", async (req) => {
    return save(confirm(req.body));
  });
  owner.get("/api/agents/:id/runs", async () => []);
}'
g add -A; g commit -q -m confirm
run 0 "a changed handler runs the server tests calling its route" env
grep -q "^INFO  server tests that call a route the branch changes: 1 to run" "$t/out" || fail "route pick: no INFO line: $(cat "$t/out")"
grep -qF "apps/server/test/agent-pay.test.ts  (PATCH /api/agents/:id: its handler changed in apps/server/src/routes/agents.ts)" "$t/out" || fail "route pick: file not named with its route: $(cat "$t/out")"
logged "pnpm --filter @boss-man/server exec vitest run test/agent-pay.test.ts" "the route pick runs in the slot"
notlogged "runs.test.ts" "a test of an unchanged route"
run 1 "a failing route test fails the check" env BOSSMAN_MERGE_CHECK=1 FAIL_ON=agent-pay.test
grep -q "^FAIL  server tests calling a changed route (1 files)" "$t/out" || fail "route pick: no FAIL line: $(cat "$t/out")"
run 0 "the cap" env CHECK_QUICK_ROUTE_MAX=0
grep -qF "cap hit: 1 server test files call a changed route, running the first 0 (CHECK_QUICK_ROUTE_MAX)" "$t/out" || fail "route cap: no note: $(cat "$t/out")"
notlogged "agent-pay.test.ts" "route cap cut it"
run 0 "full check next: no route pick" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_FULL_CHECK_NEXT=1
! grep -q "^INFO  server tests that call a route" "$t/out" || fail "full check next listed route tests: $(cat "$t/out")"
g checkout -q -B feature origin/main

# A broad related-test list is skipped (exit 0), typecheck still runs; CHECK_QUICK_FORCE_RELATED=1 runs it.
g checkout -q -B broad origin/main; commit apps/server/src/mcp.ts
run 0 "mcp.ts is broad" env
grep -qF "SKIP related tests: too broad for a hand run, the merge gate runs them" "$t/out" || fail "no SKIP line: $(cat "$t/out")"
notlogged "vitest related" "broad skip"
logged "pnpm --filter @boss-man/server typecheck" "broad skip keeps typecheck"
run 0 "forced related" env CHECK_QUICK_FORCE_RELATED=1
logged "vitest related --run src/mcp.ts" "forced"
# The merge gate runs check-quick with BOSSMAN_MERGE_CHECK=1: it must still run the related tests for mcp.ts.
run 0 "merge check runs broad tests" env BOSSMAN_MERGE_CHECK=1
logged "vitest related --run src/mcp.ts" "merge check"
! grep -q "SKIP related" "$t/out" || fail "merge check skipped: $(cat "$t/out")"
# BOS-2977: a queued pre-review check has both marks: it skips the broad list like a hand run (the merge job runs it).
run 0 "pre-review check skips broad tests" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1
grep -qF "SKIP related tests: too broad for a hand run or a pre-review check, the merge gate runs them" "$t/out" || fail "pre-review: no SKIP line: $(cat "$t/out")"
notlogged "vitest related" "pre-review broad skip"
logged "pnpm --filter @boss-man/server typecheck" "pre-review broad skip keeps typecheck"
run 0 "pre-review check, forced" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1 CHECK_QUICK_FORCE_RELATED=1
logged "vitest related --run src/mcp.ts" "pre-review forced"
g checkout -q -B many origin/main
many=(); for i in $(seq 1 16); do many+=("apps/server/src/m$i.ts"); done; commit "${many[@]}"
run 0 "16 files is broad" env
notlogged "vitest related" "16 files"
g checkout -q -B few origin/main
many=(); for i in $(seq 1 15); do many+=("apps/server/src/m$i.ts"); done; commit "${many[@]}"
run 0 "15 files is not broad" env
logged "vitest related" "15 files"
# BOS-3145: a short list is broad when what it reaches through imports is over CHECK_QUICK_BROAD_TESTS tests (db/schema.ts
# reached 587 server tests, and five pre-review checks ran out of time on it). Its nearest tests run instead; the gate runs all.
g checkout -q -B fanout origin/main
wr apps/server/src/db/schema.ts 'export const t = 1;'
wr apps/server/src/svc.ts 'import { t } from "./db/schema.js"; export const s = t;'
for i in 1 2 3 4; do wr "apps/server/test/s$i.test.ts" 'import { t } from "../src/db/schema.js";'; done
wr apps/server/test/svc.test.ts 'import { s } from "../src/svc.js";'
g add -A; g commit -q -m base; g update-ref refs/remotes/origin/main HEAD
commit apps/server/src/db/schema.ts apps/server/src/svc.ts
run 0 "under the limit: not broad" env
logged "vitest related --run src/db/schema.ts src/svc.ts" "fan-out under the limit"
run 0 "fan-out over the limit, hand run" env CHECK_QUICK_BROAD_TESTS=4 CHECK_QUICK_HUB_TESTS=3
grep -qF "SKIP related tests: too broad for a hand run, the merge gate runs them (apps/server;" "$t/out" || fail "fan-out: no SKIP line: $(cat "$t/out")"
grep -qF "INFO  the nearest tests run instead: 1 (" "$t/out" || fail "fan-out: no near line: $(cat "$t/out")"
notlogged "vitest related" "fan-out over the limit"
logged "pnpm --filter @boss-man/server exec vitest run test/svc.test.ts" "near tests: schema.ts is a hub, svc.ts's direct test runs"
run 0 "fan-out, pre-review check" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1 CHECK_QUICK_BROAD_TESTS=4 CHECK_QUICK_HUB_TESTS=3
grep -q "^PASS  tests near @boss-man/server changes (1 files)" "$t/out" || fail "pre-review fan-out: no near step: $(cat "$t/out")"
notlogged "vitest related" "pre-review fan-out"
run 0 "fan-out, merge gate" env BOSSMAN_MERGE_CHECK=1 CHECK_QUICK_BROAD_TESTS=4
logged "vitest related --run src/db/schema.ts src/svc.ts" "merge gate runs the whole related list"
notlogged "exec vitest run test/svc.test.ts" "merge gate: no near run"
run 0 "fan-out, cap" env CHECK_QUICK_BROAD_TESTS=4 CHECK_QUICK_NEAR_MAX=2
grep -qF "INFO  the nearest tests run instead: 2 of 5 (CHECK_QUICK_NEAR_MAX)" "$t/out" || fail "fan-out cap: $(cat "$t/out")"
logged "exec vitest run test/s1.test.ts test/s2.test.ts" "cap keeps the first by path"

# A fresh tree with no node_modules (BOS-952: the server-owned check queue runs check-quick in a new worktree) installs the
# packages first, before typecheck, the related tests and the web build; a tree that has node_modules does not.
inst="pnpm install --frozen-lockfile --prefer-offline"
g checkout -q -B fresh origin/main; commit apps/web/src/f.ts
run 0 "fresh tree installs" env
logged "$inst" "fresh tree"
grep -q "^PASS  install packages (fresh tree, no node_modules)" "$t/out" || fail "fresh tree: no install PASS line: $(cat "$t/out")"
[ "$(grep -n -m 1 "^pnpm install" "$LOG" | cut -d: -f1)" -lt "$(grep -n "^pnpm --filter @boss-man/web typecheck" "$LOG" | cut -d: -f1)" ] \
  || fail "fresh tree: install did not come before typecheck: $(cat "$LOG")"
logged "pnpm --filter @boss-man/web build" "fresh tree still builds"
mkdir "$repo/node_modules"; echo node_modules >"$repo/.git/info/exclude"
run 0 "tree with node_modules does not install" env
notlogged "pnpm install" "node_modules present"
logged "pnpm --filter @boss-man/web typecheck" "node_modules present"
rm -rf "$repo/node_modules"
# The install failing is reported, and the steps that need packages are skipped rather than queued for a slot.
run 1 "failed install" env FAIL_ON=install
grep -q "^FAIL  install packages" "$t/out" || fail "failed install: no FAIL line: $(cat "$t/out")"
grep -q "^SKIP  typecheck, related tests, web build: the install failed" "$t/out" || fail "failed install: no SKIP line: $(cat "$t/out")"
for s in typecheck "vitest related" build; do notlogged "$s" "failed install"; done
grep -q "check-quick: FAILED" "$t/out" || fail "failed install: no FAILED summary: $(cat "$t/out")"
[ "$(grep -c "^pnpm install" "$LOG")" -eq 1 ] || fail "failed install (not a machine error) was retried: $(cat "$LOG")"
# BOS-1628: an install that dies of the machine (EAGAIN) is tried again with fewer files at once, and passes the second time.
eagain="ERR_PNPM_EAGAIN: resource temporarily unavailable, copyfile 'store/v10/files/ab' -> 'job/node_modules/.pnpm/ab'"
rm -f "$t/once"
run 0 "EAGAIN once" env CHECK_QUICK_INSTALL_PAUSE=0 FAIL_ONCE="$t/once" FAIL_MSG="$eagain"
grep -q "^PASS  install packages" "$t/out" || fail "EAGAIN once: no install PASS: $(cat "$t/out")"
logged "pnpm install --frozen-lockfile --prefer-offline --network-concurrency 2 --child-concurrency 1" "EAGAIN once: gentler retry"
logged "pnpm --filter @boss-man/web typecheck" "EAGAIN once: later steps still run"
# Still failing after three tries: exit 75 and the marker the server reads, never the plain FAILED line.
run 75 "EAGAIN always" env CHECK_QUICK_INSTALL_PAUSE=0 FAIL_ON=install FAIL_MSG="$eagain"
[ "$(grep -c "^pnpm install" "$LOG")" -eq 3 ] || fail "EAGAIN always: not three tries: $(cat "$LOG")"
grep -q "^check-quick: install stopped on a machine fault" "$t/out" || fail "EAGAIN always: no marker: $(cat "$t/out")"
! grep -q "check-quick: FAILED" "$t/out" || fail "EAGAIN always: said FAILED: $(cat "$t/out")"
# A change with no pnpm step (a shell script only) installs nothing.
g checkout -q -B freshsh origin/main; commit scripts/only.sh
run 0 "shell-only change does not install" env
notlogged "pnpm install" "shell only"
# The full check runs next (it installs itself): no install here.
g checkout -q fresh
run 0 "full check next does not install" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_FULL_CHECK_NEXT=1
notlogged "pnpm install" "full check next"
# The install runs before the slot wait, so it never holds a check slot.
if command -v flock >/dev/null; then
  : >"$LOG"
  hold_slot
  start_cq
  wait_for_slot_wait "install before the slot"
  logged "$inst" "install before the slot"
  notlogged "typecheck" "install before the slot"
  release_slot
  rc=0; wait "$cq" || rc=$?
  [ "$rc" -eq 0 ] || fail "install before the slot: rc $rc: $(cat "$t/out")"
fi

# Reuse (BOS-666): a pass on a clean tree is written to the slot log; the next run of the same tree and base reuses it.
sl="$t/lock.slotlog"; npass() { grep -c " quick-pass " "$sl" || true; }
g checkout -q -B reuse origin/main; commit apps/web/src/r.ts
rm -f "$sl"; tr1="$(g rev-parse 'HEAD^{tree}')"; b1="$(g rev-parse origin/main)"
run 0 "reuse: first run" CHECK_QUICK_RERUN=
logged "pnpm --filter @boss-man/web typecheck" "reuse: first run runs"
grep -Eq "^[0-9TZ:-]+ quick-pass pid=[0-9]+ kind=hand check=quick tree=$tr1 base=$b1 coverage=all folder=" "$sl" || fail "reuse: no quick-pass line: $(cat "$sl" 2>&1)"
if command -v flock >/dev/null; then
  grep -Eq " start pid=[0-9]+ kind=hand slot=1 check=quick tree=$tr1 folder=" "$sl" || fail "reuse: slot hold not named check=quick tree=: $(cat "$sl")"
fi
run 0 "reuse: same tree" CHECK_QUICK_RERUN=
notlogged "pnpm" "reuse: same tree ran again"
grep -q "^PASS  reused: this exact tree ($tr1) already passed" "$t/out" || fail "reuse: no reused line: $(cat "$t/out")"
grep -q "^check-quick: all steps passed" "$t/out" || fail "reuse: no summary: $(cat "$t/out")"
grep -Eq " quick-reuse pid=[0-9]+ kind=hand check=quick tree=$tr1 base=$b1 coverage=all " "$sl" || fail "reuse: not counted: $(cat "$sl")"
[ "$(npass)" = 1 ] || fail "reuse: a reuse wrote a second pass line: $(cat "$sl")"
# CHECK_QUICK_RERUN=1 runs anyway, and a failure records no pass.
run 1 "reuse: rerun" FAIL_ON=typecheck
[ "$(npass)" = 1 ] || fail "reuse: a failed run recorded a pass: $(cat "$sl")"
# The merge gate never reuses.
run 0 "reuse: merge gate" CHECK_QUICK_RERUN= BOSSMAN_MERGE_CHECK=1
logged "pnpm --filter @boss-man/web typecheck" "reuse: merge gate reused a pass"
# Another base commit runs again, even with the same files (here a second commit with origin/main's tree).
g update-ref refs/heads/base2 "$(g commit-tree -p origin/main -m same-files 'origin/main^{tree}')"
run 0 "reuse: other base" CHECK_QUICK_RERUN= BASE=base2
logged "pnpm --filter @boss-man/web typecheck" "reuse: other base reused"
# An uncommitted change runs again and records nothing; so does an untracked file.
echo x >>"$repo/apps/web/src/r.ts"; n0="$(npass)"
run 0 "reuse: dirty" CHECK_QUICK_RERUN=
logged "pnpm --filter @boss-man/web typecheck" "reuse: dirty tree reused"
[ "$(npass)" = "$n0" ] || fail "reuse: a dirty tree recorded a pass: $(cat "$sl")"
if command -v flock >/dev/null; then tail -n 1 "$sl" | grep " check=quick tree=$tr1-dirty folder=" >/dev/null || fail "reuse: dirty hold not marked: $(tail -n 2 "$sl")"; fi
g checkout -q -- apps/web/src/r.ts; echo y >"$repo/apps/web/src/new.ts"
run 0 "reuse: untracked" CHECK_QUICK_RERUN=
logged "pnpm --filter @boss-man/web typecheck" "reuse: untracked file reused"
rm -f "$repo/apps/web/src/new.ts"
# A new commit (any change to the tree) runs again.
commit apps/web/src/r.ts
run 0 "reuse: changed tree" CHECK_QUICK_RERUN=
logged "pnpm --filter @boss-man/web typecheck" "reuse: changed tree reused"
# A pass that skipped a broad test list (coverage=partial) is reused by a plain run, never by CHECK_QUICK_FORCE_RELATED=1.
g checkout -q -B reuse-broad origin/main; commit apps/server/src/mcp.ts
run 0 "reuse: broad first" CHECK_QUICK_RERUN=
grep -q " quick-pass .* tree=$(g rev-parse 'HEAD^{tree}') .* coverage=partial " "$sl" || fail "reuse: partial not recorded: $(cat "$sl")"
run 0 "reuse: broad again" CHECK_QUICK_RERUN=
notlogged "pnpm" "reuse: broad pass not reused"
run 0 "reuse: forced after partial" CHECK_QUICK_RERUN= CHECK_QUICK_FORCE_RELATED=1
logged "vitest related --run src/mcp.ts" "reuse: forced run reused a partial pass"
run 0 "reuse: plain after forced" CHECK_QUICK_RERUN=
notlogged "pnpm" "reuse: full pass not reused"
run 0 "reuse: forced after forced" CHECK_QUICK_RERUN= CHECK_QUICK_FORCE_RELATED=1
notlogged "pnpm" "reuse: forced run did not reuse a coverage=all pass"

# A branch that conflicts with the base
g checkout -q main; echo main >"$repo/README"; g add -A; g commit -q -m m; g update-ref refs/remotes/origin/main HEAD
g checkout -q feature; echo feature >"$repo/README"; g add -A; g commit -q -m f
run 1 "merge conflict" env
grep -q "^FAIL  merge with origin/main" "$t/out" || fail "conflict not reported: $(cat "$t/out")"

# A ticket's kept scratch (BOSSMAN_SCRATCH, BOS-592): the whole output of the run is kept there, marked with its exit,
# and the previous run is kept as .previous.
g checkout -q -B scratch origin/main; commit apps/web/src/q.ts
scratch="$t/scratch.own"; mkdir -p "$scratch"
run 0 "scratch: a passing run" env BOSSMAN_SCRATCH="$scratch"
[ -s "$scratch/check-quick.log" ] || fail "scratch: no log in the scratch: $(cat "$t/out")"
grep -q "PASS  typecheck @boss-man/web" "$scratch/check-quick.log" || fail "scratch: the log misses the run's output: $(cat "$scratch/check-quick.log")"
grep -q "check-quick: finished .* (exit 0)" "$scratch/check-quick.log" || fail "scratch: the log is not marked finished"
run 1 "scratch: a failing run" env BOSSMAN_SCRATCH="$scratch" FAIL_ON=typecheck
grep -q "(exit 1)" "$scratch/check-quick.log" || fail "scratch: a failure's log is not marked with its exit: $(cat "$scratch/check-quick.log")"
grep -q "PASS  typecheck @boss-man/web" "$scratch/check-quick.log.previous" || fail "scratch: the previous run's log is not kept: $(ls "$scratch")"

# Compose files and workflows (BOS-1036): scripts/check-compose.sh runs when one changed. Exit 3 = tools missing = SKIP, other = FAIL.
cat >"$repo/scripts/check-compose.sh" <<'S'
#!/usr/bin/env bash
echo "check-compose" >>"$LOG"
case "${COMPOSE_STUB:-}" in
  missing) echo "check-compose: docker CLI or compose plugin not installed"; exit 3;;
  bad) echo "FAIL  compose set [docker-compose.yml]"; echo "yaml: line 12: did not find expected key"; exit 1;;
esac
S
chmod +x "$repo/scripts/check-compose.sh"
# BOS-4867: script tests read changed files outside the packages too, so a branch that changes no scripts/*.mjs still runs
# the scripts/*.test.mjs files that name a changed file by its repo path on a code line: a comment-only mention or a file
# inside a package stays out, and a scripts/*.mjs change still runs them all. The real ci-no-bail test and workflow are here.
mkdir -p "$repo/.github/workflows"
cp "$here/../.github/workflows/ci.yml" "$repo/.github/workflows/ci.yml"
cp "$here/ci-no-bail.test.mjs" "$repo/scripts/"
printf '%s\n' '// .github/workflows/ci.yml only in a comment' >"$repo/scripts/comment-workflow.test.mjs"
printf '%s\n' 'import { readFileSync } from "node:fs"; readFileSync(new URL("../apps/server/src/q.ts", import.meta.url), "utf8");' >"$repo/scripts/reads-package.test.mjs"
# BOS-5000: fixtures for script tests that read repo files the full-path rule cannot name (names built from pieces, or under apps/packages).
printf '%s\n' 'import { test } from "node:test"; test("x", () => {});' >"$repo/scripts/check-threads.test.mjs"
printf '%s\n' 'import path from "node:path"; const guide = path.join(path.dirname("x"), "..", "docs", "21-move-to-new-host.md");' >"$repo/scripts/check-move-guide-port.test.mjs"
printf '%s\n' 'import path from "node:path"; const f = path.join("scripts", "fixtures", "ticket-page-review.json");' >"$repo/scripts/screenshot.test.mjs"
printf '%s\n' 'const f = new URL("../docs/promo/boss-man-promo.mp4", import.meta.url);' >"$repo/scripts/media-facts.test.mjs"
# The stub belongs to the base, as the real script does: commit it on main and move origin/main with it.
g checkout -q main; g add -A; g commit -q -m "stub check-compose and script tests"; g update-ref refs/remotes/origin/main HEAD
g checkout -q -B compose origin/main; commit docker-compose.yml
run 0 "compose: valid files" env
logged "check-compose" "compose: validator runs for docker-compose.yml"
grep -q "^PASS  compose files and CI workflows" "$t/out" || fail "compose: no PASS line: $(cat "$t/out")"
run 1 "compose: invalid file" env COMPOSE_STUB=bad
{ grep -q "^FAIL  compose files and CI workflows" "$t/out" && grep -q "yaml: line 12" "$t/out"; } || fail "compose: failure not shown with its line: $(cat "$t/out")"
run 0 "compose: tools missing" env COMPOSE_STUB=missing
grep -q "^SKIP  compose and workflow validation" "$t/out" || fail "compose: no SKIP line: $(cat "$t/out")"
g checkout -q -B wf origin/main; commit .github/workflows/ci.yml
run 0 "workflow" env; logged "check-compose" "workflow change runs the validator"
logged "node --test scripts/ci-no-bail.test.mjs" "a hand run runs the script test naming the changed workflow"
grep -q "^PASS  script tests (1: scripts/ci-no-bail.test.mjs)" "$t/out" || fail "workflow script test PASS line: $(cat "$t/out")"
notlogged "comment-workflow.test.mjs" "a script test naming the changed workflow only in a comment stays out"
notlogged "reads-package.test.mjs" "a script test naming a file inside a package stays out"
run 0 "workflow in a queued check" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1
logged "node --test scripts/ci-no-bail.test.mjs" "a queued check runs the script test naming the changed workflow"
g checkout -q -B scriptmjs origin/main; commit scripts/helper.mjs
run 0 "script mjs change" env
logged "node --test scripts/check-move-guide-port.test.mjs scripts/check-threads.test.mjs scripts/ci-no-bail.test.mjs scripts/comment-workflow.test.mjs scripts/media-facts.test.mjs scripts/reads-package.test.mjs scripts/screenshot.test.mjs" "a scripts/*.mjs change still runs every script test"
# BOS-5000 (BOS-4958): the script tests whose repo reads the full-path rule cannot name.
g checkout -q -B moveguide origin/main; commit docs/21-move-to-new-host.md
run 0 "a move guide change" env
logged "node --test scripts/check-move-guide-port.test.mjs" "a move guide change runs the port guard test"
notlogged "check-threads.test.mjs" "a move guide change runs no other script test"
g checkout -q -B vconfig origin/main; commit apps/web/vitest.config.ts
run 0 "a vitest config change under apps" env
logged "node --test scripts/check-threads.test.mjs" "a vitest config change runs the worker-cap test"
notlogged "check-move-guide-port.test.mjs" "a vitest config change runs no other script test"
g checkout -q -B apkg origin/main; commit apps/server/package.json
run 0 "a package.json change under apps" env
logged "node --test scripts/check-threads.test.mjs" "an apps package.json change runs the worker-cap test"
g checkout -q -B ppkg origin/main; commit packages/shared/package.json
run 0 "a package.json change under packages" env
logged "node --test scripts/check-threads.test.mjs" "a packages package.json change runs the worker-cap test"
g checkout -q -B shotfix origin/main; commit scripts/fixtures/ticket-page-review.json
run 0 "a screenshot fixture change" env
logged "node --test scripts/screenshot.test.mjs" "a checked-in screenshot fixture change runs its test"
g checkout -q -B promovideo origin/main; commit docs/promo/boss-man-promo.mp4
run 0 "a promo video change" env
logged "node --test scripts/media-facts.test.mjs" "a promo video change runs the media facts test"
g checkout -q -B ordinary origin/main; commit apps/server/src/q3.ts
run 0 "an ordinary source change under apps" env
notlogged "node --test" "an ordinary source change runs no script tests"
g checkout -q -B depl origin/main; commit deploy/truenas.yml
run 0 "deploy yml" env; logged "check-compose" "deploy/*.yml change runs the validator"
notlogged "node --test" "a change no script test names runs no script tests"
g checkout -q -B nocompose origin/main; commit apps/web/src/q2.ts
run 0 "no compose change" env; notlogged "check-compose" "unrelated change must not run the validator"

# A migration-only clash (BOS-1048): two branches both add migration 0141, so the journal conflicts. The step accepts it as the
# gate would and lints the rebuilt tree; a real conflict (a code file as well) still fails.
mig() { # mig <branch> <start> <name> <readme text>: add migration 0141_<name> and a journal line, on a new branch off <start>
  g checkout -q -B "$1" "$2"
  mkdir -p "$repo/apps/server/drizzle/meta"
  echo "-- $3" >"$repo/apps/server/drizzle/0141_$3.sql"
  echo "{\"tag\":\"0141_$3\"}" >>"$repo/apps/server/drizzle/meta/_journal.json"
  [ -z "$4" ] || echo "$4" >>"$repo/README"
  g add -A; g commit -q -m "migration $3"
}
start="$(g rev-parse origin/main)"
mig mainside "$start" other ""; g update-ref refs/remotes/origin/main HEAD
mig mine "$start" mine ""
tree="$(g rev-parse 'HEAD^{tree}')"
run 0 "journal-only clash" env REBASE_OUT="$(printf '0141_mine -> 0142_mine\nrebuilt tree: %s' "$tree")"
grep -q "^PASS  merge with origin/main is clean" "$t/out" || fail "clash: merge step not PASS: $(cat "$t/out")"
grep -q "migration 0141 (mine) will be renumbered to 0142 by the merge gate" "$t/out" || fail "clash: no renumber line: $(cat "$t/out")"
grep -q "^PASS  migration lint (on the tree the gate will build)" "$t/out" || fail "clash: lint not run on the rebuilt tree: $(cat "$t/out")"
# BOS-1258: this tree has no node_modules, and rebase-migrations.mjs needs tsx from it: the install must come first.
[ ! -d "$repo/node_modules" ] || fail "clash fixture has node_modules"
ilines="$(grep -n -m 1 '^pnpm install' "$LOG" | cut -d: -f1)"; nline="$(grep -n -m 1 '^node scripts/rebase-migrations.mjs' "$LOG" | cut -d: -f1)"
if ! { [ -n "$ilines" ] && [ -n "$nline" ] && [ "$ilines" -lt "$nline" ]; }; then fail "clash: install must run before rebase-migrations: $(cat "$LOG")"; fi
# A failed install is named as such, not counted as a migration clash.
run 1 "clash, install fails" env FAIL_ON=install REBASE_OUT="$(printf '0141_mine -> 0142_mine\nrebuilt tree: %s' "$tree")"
grep -q "package install failed (not a clash" "$t/out" || fail "clash: failed install not named: $(cat "$t/out")"
# the old plain merge-tree step failed on exactly this tree
g merge-tree --write-tree origin/main HEAD >/dev/null 2>&1 && fail "clash fixture is not a real conflict"
start="$(g rev-parse origin/main)"
mig mainside2 "$start" other2 "main line"; g update-ref refs/remotes/origin/main HEAD
mig mine2 "$start" mine2 "my line"
run 1 "real clash" env REBASE_RC=1 REBASE_OUT="refused: real code conflicts too: README"
grep -q "^FAIL  merge with origin/main is clean" "$t/out" || fail "real clash: merge step not FAIL: $(cat "$t/out")"
grep -q "refused: real code conflicts too" "$t/out" || fail "real clash: refusal reason not shown: $(cat "$t/out")"

# BOS-3007: the ratchet also reads the branch merged with main. Main adds hidden-stderr lines to x.test.sh under its old, higher
# baseline (a higher baseline passes); the branch removes two and lowers the baseline to 1. The text merges cleanly, the branch
# alone passes, and the merge has 3 hits against 1, as BOS-2890 had 18 against 12 on GitHub.
cp "$here/check-test-lines.mjs" "$repo/scripts/"
# test-lines-ok: fixture text written into the scratch repo's x.test.sh, never run
hs='2>/dev/null'
g checkout -q -B tlbase origin/main
printf '%s\n' "a $hs" "b $hs" "c $hs" >"$repo/scripts/x.test.sh"
# The earlier cases left test files with hits of their own: the real --update counts them, then x's entry is raised to 5.
g add -A; "$REAL_NODE" "$repo/scripts/check-test-lines.mjs" --root "$repo" --update >/dev/null
grep -q '"scripts/x.test.sh": 3' "$repo/scripts/test-lines-baseline.json" || fail "fixture baseline: $(cat "$repo/scripts/test-lines-baseline.json")"
sed -i 's#"scripts/x.test.sh": 3#"scripts/x.test.sh": 5#' "$repo/scripts/test-lines-baseline.json"
g add -A; g commit -q -m "x: 3 hits, baseline 5"; tl_base="$(g rev-parse HEAD)"
printf '%s\n' "a $hs" "b $hs" "c $hs" "" "" "d $hs" "e $hs" >"$repo/scripts/x.test.sh"
g commit -q -am "main: 5 hits"; g update-ref refs/remotes/origin/main HEAD
g checkout -q -B tlbranch "$tl_base"
printf '%s\n' a b "c $hs" >"$repo/scripts/x.test.sh"
sed -i 's#"scripts/x.test.sh": 5#"scripts/x.test.sh": 1#' "$repo/scripts/test-lines-baseline.json"
g commit -q -am "branch: 1 hit, baseline 1"
run 1 "ratchet on the merge" env REAL_TEST_LINES=1
grep -q "^PASS  test-lines ratchet$" "$t/out" || fail "merged ratchet: the branch alone should pass: $(cat "$t/out")"
grep -q "^FAIL  test-lines ratchet (on your branch merged with origin/main)" "$t/out" || fail "merged ratchet: no FAIL on the merge: $(cat "$t/out")"
grep -q "scripts/x.test.sh has 3 hidden-stderr line(s), the baseline allows 1" "$t/out" || fail "merged ratchet: counts not named: $(cat "$t/out")"
grep -q "on your branch merged with origin/main, which is what GitHub tests" "$t/out" || fail "merged ratchet: cause not named: $(cat "$t/out")"
grep -q "^      the merged-tree ratchet took [0-9]* ms" "$t/out" || fail "merged ratchet: no time line: $(cat "$t/out")"
# A branch whose own count fails gets only the branch's failure, not a second one from the merge.
printf '%s\n' "a $hs" b "c $hs" >"$repo/scripts/x.test.sh"; g commit -q -am "branch over its own baseline"
run 1 "own ratchet failure" env REAL_TEST_LINES=1
grep -q "^FAIL  test-lines ratchet (exit 1)" "$t/out" || fail "own ratchet failure not shown: $(cat "$t/out")"
! grep -q "ratchet (on your branch merged" "$t/out" || fail "merged ratchet ran after the branch's own failure: $(cat "$t/out")"
# No clash: a branch behind main that changes another test file passes both, with the time printed.
g checkout -q -B tlok "$tl_base"; commit apps/server/test/tl.test.ts
run 0 "ratchet on a clean merge" env REAL_TEST_LINES=1
grep -q "^PASS  test-lines ratchet (on your branch merged with origin/main)" "$t/out" || fail "clean merge: no PASS: $(cat "$t/out")"
grep -q "^      the merged-tree ratchet took [0-9]* ms" "$t/out" || fail "clean merge: no time line: $(cat "$t/out")"
# Up to date with main: the merge is the branch's own tree, so there is nothing more to read.
g checkout -q -B tlnew origin/main; commit apps/server/test/tl2.test.ts
run 0 "ratchet, up to date with main" env REAL_TEST_LINES=1
grep -q "^PASS  test-lines ratchet$" "$t/out" || fail "up to date: ratchet not run: $(cat "$t/out")"
! grep -q "ratchet (on your branch merged" "$t/out" || fail "up to date: merged ratchet ran on the same tree: $(cat "$t/out")"
# A conflict with main fails the merge step and the merged ratchet is not run.
g checkout -q -B tlclash "$tl_base"
printf '%s\n' "a $hs" "b $hs" "c $hs" "" "" zz >"$repo/scripts/x.test.sh"; g commit -q -am "clash with main"
run 1 "ratchet, merge conflict" env REAL_TEST_LINES=1
grep -q "^FAIL  merge with origin/main is clean" "$t/out" || fail "conflict: merge step not FAIL: $(cat "$t/out")"
! grep -q "ratchet (on your branch merged" "$t/out" || fail "conflict: merged ratchet ran: $(cat "$t/out")"

# BOS-4539: the test-clock guard runs when a test file changes, and fails only for a literal date in a file THIS branch changed:
# a date already on main is main's, not the branch's. Dates come from the clock now.
cp "$here/check-test-clock.mjs" "$repo/scripts/"
tc_main="$(g rev-parse origin/main)"
tc_soon="$(date -u -d '+10 days' +%F)"
g checkout -q -B tcbad origin/main
mkdir -p "$repo/apps/server/test"
printf 'const at = Date.now();\nconst until = "%sT09:00:00Z";\n' "$tc_soon" >"$repo/apps/server/test/clock-bomb.test.ts"
g add -A; g commit -q -m "a new test with a literal date 10 days ahead"
run 1 "test clock: a new test with a near date" env REAL_TEST_CLOCK=1
grep -q "^FAIL  guard: test clock" "$t/out" || fail "test clock: no FAIL line: $(cat "$t/out")"
grep -qF "apps/server/test/clock-bomb.test.ts:2" "$t/out" || fail "test clock: file and line not named: $(cat "$t/out")"
grep -qF "daysFromToday" "$t/out" || fail "test clock: no fix named: $(cat "$t/out")"
# The same file with the marker passes.
printf 'const at = Date.now();\n// test-clock-ok: rendered text only\nconst until = "%sT09:00:00Z";\n' "$tc_soon" >"$repo/apps/server/test/clock-bomb.test.ts"
g commit -q -am "marked"
run 0 "test clock: a marked date" env REAL_TEST_CLOCK=1
grep -q "^PASS  guard: test clock" "$t/out" || fail "test clock: marked date not a PASS: $(cat "$t/out")"
# A near date in a file main already has is not this branch's: another test file changed, the step passes.
g checkout -q -B tcmain origin/main
cp "$here/check-test-clock.mjs" "$repo/scripts/" # main has the guard (the branch above carried it)
printf 'const at = Date.now();\nconst until = "%sT09:00:00Z";\n' "$tc_soon" >"$repo/apps/server/test/clock-bomb.test.ts"
g add -A; g commit -q -m "main: a near date"; g update-ref refs/remotes/origin/main HEAD
commit apps/server/test/other.test.ts
run 0 "test clock: main's own near date" env REAL_TEST_CLOCK=1
grep -q "^PASS  guard: test clock" "$t/out" || fail "test clock: main's date blamed on the branch: $(cat "$t/out")"
# A branch that changes no test file does not run the scan at all.
g checkout -q -B tcnone origin/main; commit apps/server/src/s.ts
run 0 "test clock: no test file changed" env REAL_TEST_CLOCK=1
! grep -q "guard: test clock" "$t/out" || fail "test clock ran with no test file changed: $(cat "$t/out")"
g update-ref refs/remotes/origin/main "$tc_main"

# BOS-4539: the owner-controls guard runs for a .tsx outside pages/ and components/ (the test walks all of apps/web/src), and the
# commands gate for a changed README or install guide.
g checkout -q -B ocapp origin/main; commit apps/web/src/App.tsx
run 0 "owner controls: a .tsx outside pages and components" env
logged "pnpm --filter @boss-man/server exec vitest run test/owner-control-list.test.ts" "guard: owner controls for App.tsx"
g checkout -q -B cgdoc origin/main; commit docs/35-install-from-images.md
run 0 "commands gate: an install guide changed" env
logged "pnpm --filter @boss-man/site exec vitest run test/commands-gate.test.ts" "guard: commands gate for an install guide"
run 1 "commands gate guard fails" env FAIL_ON=commands-gate.test
grep -q "^FAIL  guard: commands gate" "$t/out" || fail "commands gate FAIL line: $(cat "$t/out")"
grep -qF "RECORDED_PLACEHOLDERS" "$t/out" || fail "commands gate hint names the list: $(cat "$t/out")"
g checkout -q -B cgnone origin/main; commit apps/server/src/s.ts
run 0 "commands gate: not for a server-only change" env
notlogged "commands-gate.test.ts" "guard: commands gate not for a server-only change"

# BOS-2484: the report-only squeeze. A fresh repo with a stub scripts/squeeze-test.sh that logs its file and answers by name.
repo="$t/sq"; mkdir -p "$repo/scripts"
cp "$here/check-quick.sh" "$here/check-all.sh" "$here/check-slot.sh" "$here/check-guards.sh" "$here/install-packages.sh" "$here/test-shell.sh" "$here/check-awk.sh" "$here/shell-tests-for-changes.sh" "$here/squeeze-skip.txt" "$repo/scripts/"
cp "$t/repo/scripts/check-shell.sh" "$repo/scripts/"
cat >"$repo/scripts/squeeze-test.sh" <<'S'
#!/usr/bin/env bash
echo "squeeze $1" >>"$LOG"
echo "squeeze-args argc=$# loops=${2-} runs=${3-} stop=${SQUEEZE_STOP_SECONDS:-} file=$1" >>"$LOG"
[ -z "${SQ_SLEEP:-}" ] || sleep "$SQ_SLEEP"
case "$1" in
  *fails*) echo "run 1/2: FAIL (exit 1, 3 s)"; echo "AssertionError: too slow"; exit 1 ;;
  *hangs*) echo "run 1/2: no answer (over 200 s)"; exit 3 ;;
  *errors*) echo "run 1/2: ERROR, every test was skipped"; exit 2 ;;
esac
exit 0
S
chmod +x "$repo/scripts/squeeze-test.sh"
g init -q -b main; echo a >"$repo/README"; g add -A; g commit -q -m init
g update-ref refs/remotes/origin/main HEAD
g checkout -q -b feature
# No test file changed: a note saying so, and no squeeze run.
commit apps/server/src/a.ts
run 0 "squeeze: no test file" env
grep -q "^check-quick: squeeze (report only): no new or changed test file to run" "$t/out" || fail "squeeze none: $(cat "$t/out")"
notlogged "squeeze " "squeeze none"
# Passing files; the runner's tests and the skip list's file are left out; a failing file is a report line, the run still exits 0.
skipped_file="$(sed -e 's/[[:space:]]*#.*//' -e '/^[[:space:]]*$/d' "$here/squeeze-skip.txt" | awk 'NR==1')"
[ -n "$skipped_file" ] || fail "squeeze-skip.txt lists no file"
commit apps/server/test/ok.test.ts apps/server/test/fails.test.ts apps/runner/test/r.test.ts "$skipped_file"
run 0 "squeeze: report only" env
logged "squeeze apps/server/test/ok.test.ts" "squeeze"
logged "squeeze apps/server/test/fails.test.ts" "squeeze"
notlogged "squeeze apps/runner/test/r.test.ts" "squeeze runner"
notlogged "squeeze $skipped_file" "squeeze skip list"
grep -q "^SQUEEZE  pass: apps/server/test/ok.test.ts" "$t/out" || fail "squeeze pass line: $(cat "$t/out")"
grep -q "^SQUEEZE  FAILED on a slow, busy CPU (a must-fix before approval; at the merge gate it is report only): apps/server/test/fails.test.ts" "$t/out" || fail "squeeze fail line: $(cat "$t/out")"
# BOS-3954: the server reads the finding off a passed job as the text after the last ": " of the FAILED line, so it must hold the path alone.
grep "^SQUEEZE  FAILED" "$t/out" | sed 's/.*: //' | grep -xF "apps/server/test/fails.test.ts" >/dev/null || fail "squeeze fail line does not end in the file path: $(cat "$t/out")"
grep -q "AssertionError: too slow" "$t/out" || fail "squeeze fail output not shown"
grep -q "^check-quick: all steps passed" "$t/out" || fail "squeeze fail changed the verdict"
grep -q "^check-quick: squeeze (report only): 2 of 2 test files run on a slow CPU, 1 failed, 0 no answer, 0 could not run, 0 skipped for lack of time, 0 left out" "$t/out" || fail "squeeze note: $(cat "$t/out")"
# No answer and a run that could not start are named as such, not as findings; more than 3 files: 3 run and the rest are counted.
commit apps/web/src/hangs.test.ts apps/web/src/errors.test.ts apps/launcher/test/l.test.ts
run 0 "squeeze: cap" env
[ "$(grep -c '^squeeze ' "$LOG")" -eq 3 ] || fail "squeeze cap: $(cat "$LOG")"
grep -q "^SQUEEZE  [0-9]* more changed test file(s) were not squeezed (at most 3 a check)" "$t/out" || fail "squeeze left-out line: $(cat "$t/out")"
grep -q "left out$" "$t/out" || fail "squeeze left-out count: $(cat "$t/out")"
# A failed step means no squeeze; CHECK_QUICK_SQUEEZE=0 switches it off.
run 1 "squeeze: failed step" env FAIL_ON=typecheck
notlogged "squeeze " "squeeze after a failed step"
run 0 "squeeze: off" env CHECK_QUICK_SQUEEZE=0
notlogged "squeeze " "squeeze off"
! grep -q "squeeze (report only)" "$t/out" || fail "squeeze note shown while off"
# BOS-3913: at the merge gate (BOSSMAN_MERGE_CHECK set without BOSSMAN_PRE_REVIEW_CHECK; BOS-2977) the ticket is approved and a
# SQUEEZE line can't be acted on, so the step is left out with one SKIP line and the verdict stays a pass.
run 0 "squeeze: merge gate" env BOSSMAN_MERGE_CHECK=1
notlogged "squeeze " "squeeze at the merge gate"
grep -q "^SKIP  squeeze (report only): not run at the merge gate" "$t/out" || fail "squeeze merge-gate skip line: $(cat "$t/out")"
! grep -q "^SQUEEZE " "$t/out" || fail "squeeze lines shown at the merge gate"
! grep -q "^check-quick: squeeze (report only)" "$t/out" || fail "squeeze summary shown at the merge gate"
grep -q "^check-quick: all steps passed" "$t/out" || fail "squeeze merge-gate skip changed the verdict"
# Queued pre-review checks also set BOSSMAN_MERGE_CHECK=1 plus BOSSMAN_PRE_REVIEW_CHECK=1: they must still squeeze,
# bounded to 1 run per file and CHECK_QUICK_SQUEEZE_MAX_SECONDS (default 180 s) total across files (BOS-4496).
run 0 "squeeze: pre-review check" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1
[ "$(grep -c '^squeeze ' "$LOG")" -eq 3 ] || fail "squeeze in pre-review check: $(cat "$LOG")"
[ "$(grep -c '^squeeze-args argc=3 loops= runs=1 ' "$LOG")" -eq 3 ] || fail "pre-review squeeze should default to 1 run: $(cat "$LOG")"
! grep -q '^squeeze-args .* stop=200 ' "$LOG" || fail "pre-review squeeze should clamp 200s stop to 180s cap: $(cat "$LOG")"
while IFS= read -r s; do
  if [ "$s" -lt 1 ] || [ "$s" -gt 180 ]; then fail "pre-review squeeze stop out of 1..180 range ('$s'): $(cat "$LOG")"; fi
done < <(sed -n 's/^squeeze-args .* stop=\([0-9]*\) .*/\1/p' "$LOG")
! grep -q "^SKIP  squeeze (report only)" "$t/out" || fail "squeeze skipped in pre-review check: $(cat "$t/out")"
grep -q "^SQUEEZE " "$t/out" || fail "squeeze lines missing in pre-review check: $(cat "$t/out")"
grep -q "^check-quick: squeeze (report only):" "$t/out" || fail "squeeze summary missing in pre-review check: $(cat "$t/out")"
# Hand runs keep squeeze-test.sh's own default (no runs override, 200 s stop).
run 0 "squeeze: hand run defaults" env
[ "$(grep -c '^squeeze-args argc=1 loops= runs= stop=200 ' "$LOG")" -eq 3 ] || fail "hand run squeeze should keep default args and 200s stop: $(cat "$LOG")"
# BOS-4496: spending the pre-review squeeze cap skips remaining files cleanly with a pass verdict and accurate summary.
run 0 "squeeze: pre-review cap exhausted" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1 CHECK_QUICK_SQUEEZE_MAX_SECONDS=3 CHECK_QUICK_SQUEEZE_MIN_SECONDS=2 SQ_SLEEP=2
[ "$(grep -c '^squeeze ' "$LOG")" -eq 1 ] || fail "squeeze cap should stop after 1 slow file: $(cat "$LOG")"
grep -Eq "^squeeze-args argc=3 loops= runs=1 stop=[23] " "$LOG" || fail "first file should clamp stop to <=3s cap: $(cat "$LOG")"
grep -Eq "^SQUEEZE  skipped: 2 files, not enough time left \([0-9]+s left of 3s squeeze cap\)$" "$t/out" || fail "squeeze cap skip line: $(cat "$t/out")"
grep -q "^check-quick: all steps passed" "$t/out" || fail "squeeze cap skip changed the verdict"
grep -q "1 of 5 test files run on a slow CPU, .* 2 skipped for lack of time, 2 left out" "$t/out" || fail "squeeze cap summary: $(cat "$t/out")"
# BOS-4496: CHECK_QUICK_SQUEEZE_MAX_SECONDS=0 skips all files without running squeeze-test.sh.
run 0 "squeeze: pre-review cap zero" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1 CHECK_QUICK_SQUEEZE_MAX_SECONDS=0
notlogged "squeeze " "squeeze with zero cap"
grep -q "^SQUEEZE  skipped: 3 files, not enough time left (0s left of 0s squeeze cap)$" "$t/out" || fail "squeeze zero-cap skip line: $(cat "$t/out")"
grep -q "^check-quick: all steps passed" "$t/out" || fail "squeeze zero-cap changed the verdict"
# BOS-4496: remaining squeeze cap clamps SQUEEZE_STOP_SECONDS downward for subsequent files.
run 0 "squeeze: pre-review remaining cap clamp" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1 CHECK_QUICK_SQUEEZE_MAX_SECONDS=50 CHECK_QUICK_SQUEEZE_MIN_SECONDS=10 SQUEEZE_STOP_SECONDS=200 SQ_SLEEP=2
[ "$(grep -c '^squeeze ' "$LOG")" -eq 3 ] || fail "squeeze clamp should run all 3 files: $(cat "$LOG")"
sq_stop1="$(sed -n 's/^squeeze-args .* stop=\([0-9]*\) .*/\1/p' "$LOG" | sed -n '1p')"
sq_stop2="$(sed -n 's/^squeeze-args .* stop=\([0-9]*\) .*/\1/p' "$LOG" | sed -n '2p')"
[ "$sq_stop1" -le 50 ] || fail "first file stop should clamp to <=50, got '$sq_stop1': $(cat "$LOG")"
[ "$sq_stop2" -lt "$sq_stop1" ] || fail "second file stop should clamp below first ('$sq_stop1'), got '$sq_stop2': $(cat "$LOG")"
# BOS-2603: with too little of the time budget left the squeeze is skipped, said so, and the verdict stays a pass.
run 0 "squeeze: no time left" env CHECK_QUICK_BUDGET_SECONDS=10
notlogged "squeeze " "squeeze with no time left"
grep -q "^SQUEEZE  skipped: 3 files, not enough time left (" "$t/out" || fail "squeeze skip line: $(cat "$t/out")"
grep -q "^check-quick: all steps passed" "$t/out" || fail "squeeze skip changed the verdict"
grep -q "3 skipped for lack of time, [0-9]* left out" "$t/out" || fail "squeeze skip note: $(cat "$t/out")"
# The runner's real limit (BOSSMAN_CHECK_TIME_LIMIT_SECONDS) wins over the script's own default and over CHECK_QUICK_BUDGET_SECONDS.
run 0 "squeeze: runner limit short" env BOSSMAN_CHECK_TIME_LIMIT_SECONDS=10 CHECK_QUICK_BUDGET_SECONDS=100000
notlogged "squeeze " "squeeze with the runner's limit short"
grep -q "^SQUEEZE  skipped: 3 files, not enough time left (" "$t/out" || fail "runner limit not used: $(cat "$t/out")"
grep -q "^check-quick: all steps passed" "$t/out" || fail "runner limit changed the verdict"
# A hang and an error are reported without failing (own run: only those two files).
g reset -q --hard origin/main
commit apps/web/src/hangs.test.ts apps/web/src/errors.test.ts
run 0 "squeeze: no answer and error" env
grep -q "^SQUEEZE  no answer (stopped before it finished; neither pass nor fail): apps/web/src/hangs.test.ts" "$t/out" || fail "squeeze no-answer line: $(cat "$t/out")"
grep -q "^SQUEEZE  could not run (exit 2; not a finding): apps/web/src/errors.test.ts" "$t/out" || fail "squeeze error line: $(cat "$t/out")"
grep -q "0 failed, 1 no answer, 1 could not run" "$t/out" || fail "squeeze counts: $(cat "$t/out")"

# BOS-3008: a change to the host deployer scripts or their tests says the root-only cases first run on GitHub; other changes don't.
g reset -q --hard origin/main
commit scripts/host-deployer.sh scripts/host-report.test.sh
run 0 "root-only skip line" env
grep -qxF "SKIP  root-only cases (first run is GitHub): scripts/host-deployer.sh scripts/host-report.test.sh" "$t/out" || fail "root-only SKIP line: $(cat "$t/out")"
g reset -q --hard origin/main
commit scripts/other.sh
run 0 "no root-only skip line" env
! grep -q "root-only cases" "$t/out" || fail "root-only SKIP line for an unrelated change: $(cat "$t/out")"

# BOS-4007: a package with test files but no helper file in its test folder left whole_repo_tests with an empty list, and grep
# with no file reads stdin. A CI run has /dev/null there and returns; a terminal (PTY) never gives end of file, so the check hung.
# Here stdin is a pipe that stays open and never ends, so a hang shows as exit 124 at the 120 s deadline (the run itself takes seconds).
# The call that hung is the light phase's look at every package when only a file outside the packages changed (a script, a doc):
# the heavy phase runs as a background job, whose stdin is /dev/null, so only the light phase can reach a terminal.
g checkout -q main
wr apps/launcher/test/reads-own.test.ts 'import { readFileSync } from "node:fs"; readFileSync(new URL(".", import.meta.url));'
g add -A; g commit -q -m "launcher test, no helper"; g update-ref refs/remotes/origin/main HEAD
g checkout -q -B nohelpers origin/main; commit docs/no-helper-note.md
[ -z "$(find "$repo/apps/launcher/test" -type f ! -name '*.test.*')" ] || fail "the case needs a package with no helper file"
mkfifo "$t/open-stdin"; exec 8<>"$t/open-stdin"
: >"$LOG"; rc=0
(cd "$repo" && env BOSSMAN_MERGE_CHECK=1 timeout 120 ./scripts/check-quick.sh <&8 >"$t/out" 2>&1) || rc=$?
exec 8<&-
[ "$rc" -ne 124 ] || fail "no helper file: the check hung on an open stdin: $(cat "$t/out")"
[ "$rc" -eq 0 ] || fail "no helper file: rc $rc: $(cat "$t/out")"
grep -q "^check-quick: all steps passed" "$t/out" || fail "no helper file: no pass line: $(cat "$t/out")"

# BOS-4207: queued pre-review checks (BOSSMAN_MERGE_CHECK=1 and BOSSMAN_PRE_REVIEW_CHECK=1) touching apps/web or
# packages/shared skip the blanket whole_repo_browser sweep (with a SKIP line naming the merge gate and GitHub CI),
# while still running non-browser path-reading whole-repo tests and any browser tests added/changed by the branch
# (or picked by related/near/removed-string steps) AFTER building apps/web once. Real merge-gate checks and explicit
# CHECK_QUICK_WHOLE_REPO=1 runs still run the full apps/web browser whole-repo set unchanged.
repo="$t/prb"; mkdir -p "$repo/scripts"
cp "$here/check-quick.sh" "$here/check-all.sh" "$here/check-slot.sh" "$here/check-guards.sh" "$here/install-packages.sh" "$here/test-shell.sh" "$here/check-awk.sh" "$here/shell-tests-for-changes.sh" "$here/related-tests-count.mjs" "$here/route-tests.mjs" "$repo/scripts/"
cp "$t/repo/scripts/check-shell.sh" "$repo/scripts/"
g init -q -b main; echo a >"$repo/README"
wr apps/web/src/lib/format.ts 'export const fmt = (x: string) => x;'
wr apps/web/src/lib/once-only-web.ts 'export const w = 1;'
wr apps/web/src/Box.tsx 'export const Box = () => <input aria-label="Old browser button label" />;'
wr apps/web/test/scan.ts 'import { readdirSync } from "node:fs"; export const SRC = new URL("..", import.meta.url); readdirSync(SRC);'
wr apps/web/test/inventory.test.ts 'import { SRC } from "./scan"; it("x", () => SRC);'
wr apps/web/test/shell-layout.test.ts 'import { launch } from "./real-page"; await launch();'
wr apps/web/test/css-render.test.tsx 'import { readFileSync } from "node:fs"; const css = readFileSync(new URL("../src/styles.css", import.meta.url)); // chromium'
wr apps/web/test/zz-twice-browser.test.ts 'import { w } from "../src/lib/once-only-web"; import { launch } from "./real-page"; await launch(); it("x", () => w);'
wr apps/web/test/removed-browser.test.tsx 'import { launch } from "./real-page"; await launch(); it("x", () => "Old browser button label");'
wr apps/server/test/reads-web.test.ts 'import { readFileSync } from "node:fs"; const WEB = new URL("../../web/src/", import.meta.url); readFileSync(WEB);'
wr packages/shared/src/other.ts 'export const other = 1;'
g add -A; g commit -q -m "pre-review browser fixtures"; g update-ref refs/remotes/origin/main HEAD

# 1. Pre-review check touching apps/web source (no browser test selected): skips all 4 blanket browser tests
#    (including css-render.test.tsx, which also matches whole_repo_read + whole_repo_locate), prints SKIP naming
#    the merge gate and GitHub CI, still runs non-browser inventory.test.ts and server's reads-web.test.ts, and builds web once.
g checkout -q -B prb-web origin/main; commit apps/web/src/lib/format.ts
run 0 "pre-review web change skips blanket browser sweep" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1
grep -qF "SKIP  whole-repo browser tests (apps/web, 4 files): skipped on a pre-review check, the merge gate and GitHub CI run them (CHECK_QUICK_WHOLE_REPO=1 runs them anyway)" "$t/out" \
  || fail "pre-review web: missing SKIP line: $(cat "$t/out")"
logged "pnpm --filter @boss-man/web exec vitest run test/inventory.test.ts" "pre-review web keeps non-browser whole-repo test"
logged "pnpm --filter @boss-man/server exec vitest run test/reads-web.test.ts" "pre-review web keeps cross-package server test"
notlogged "shell-layout.test.ts" "pre-review web skips real-page browser test"
notlogged "css-render.test.tsx" "pre-review web skips path-reading browser test"
notlogged "zz-twice-browser.test.ts" "pre-review web skips unrelated browser test"
notlogged "removed-browser.test.tsx" "pre-review web skips other unrelated browser test"
[ "$(grep -cF "pnpm --filter @boss-man/web build" "$LOG")" -eq 1 ] || fail "pre-review web: web built not exactly once: $(cat "$LOG")"

# 1b. (BOS-4294, infra review) With the browser-pick script present, a pre-review check that skipped the browser sweep prints the
#     SKIP line and no "N of M run" / "all of them run" line beside it (that would contradict it), while the merge gate, which runs the
#     sweep, does print one. The script is copied in only for these two runs, so the cases around them are unchanged.
cp "$here/web-browser-tests.mjs" "$repo/scripts/"
run 0 "pre-review web change with the browser pick present" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1
grep -q "^SKIP  whole-repo browser tests (apps/web" "$t/out" || fail "pre-review web (pick present): missing SKIP line: $(cat "$t/out")"
! grep -q "INFO  browser tests (apps/web)" "$t/out" || fail "pre-review web (pick present): an INFO line contradicts the SKIP line: $(cat "$t/out")"
run 0 "merge gate with the browser pick present" env BOSSMAN_MERGE_CHECK=1
grep -q "INFO  browser tests (apps/web): [0-9]* of [0-9]* run" "$t/out" || fail "merge gate (pick present): no browser-pick INFO line: $(cat "$t/out")"
rm "$repo/scripts/web-browser-tests.mjs"

# 2. Real merge-gate check (no BOSSMAN_PRE_REVIEW_CHECK) and explicit CHECK_QUICK_WHOLE_REPO=1 keep running all 4 browser tests.
run 0 "merge gate keeps full browser sweep" env BOSSMAN_MERGE_CHECK=1
! grep -q "SKIP  whole-repo browser tests" "$t/out" || fail "merge gate printed browser SKIP: $(cat "$t/out")"
logged "pnpm --filter @boss-man/web exec vitest run test/css-render.test.tsx test/inventory.test.ts test/removed-browser.test.tsx test/shell-layout.test.ts test/zz-twice-browser.test.ts" "merge gate runs full browser set"
[ "$(grep -cF "pnpm --filter @boss-man/web build" "$LOG")" -eq 1 ] || fail "merge gate: web built not exactly once: $(cat "$LOG")"
[ "$(grep -nF -m 1 "pnpm --filter @boss-man/web build" "$LOG" | cut -d: -f1)" -lt "$(grep -nF -m 1 "test/css-render.test.tsx" "$LOG" | cut -d: -f1)" ] \
  || fail "merge gate: web build must precede browser tests: $(cat "$LOG")"

run 0 "pre-review with CHECK_QUICK_WHOLE_REPO=1 runs full browser sweep" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1 CHECK_QUICK_WHOLE_REPO=1
! grep -q "SKIP  whole-repo browser tests" "$t/out" || fail "CHECK_QUICK_WHOLE_REPO=1 printed browser SKIP: $(cat "$t/out")"
logged "pnpm --filter @boss-man/web exec vitest run test/css-render.test.tsx test/inventory.test.ts test/removed-browser.test.tsx test/shell-layout.test.ts test/zz-twice-browser.test.ts" "CHECK_QUICK_WHOLE_REPO=1 runs full browser set"
[ "$(grep -cF "pnpm --filter @boss-man/web build" "$LOG")" -eq 1 ] || fail "CHECK_QUICK_WHOLE_REPO=1: web built not exactly once: $(cat "$LOG")"

run 0 "hand run with CHECK_QUICK_WHOLE_REPO=1 runs full browser sweep" env CHECK_QUICK_WHOLE_REPO=1
! grep -q "SKIP  whole-repo browser tests" "$t/out" || fail "hand CHECK_QUICK_WHOLE_REPO=1 printed browser SKIP: $(cat "$t/out")"
logged "pnpm --filter @boss-man/web exec vitest run test/css-render.test.tsx test/inventory.test.ts test/removed-browser.test.tsx test/shell-layout.test.ts test/zz-twice-browser.test.ts" "hand CHECK_QUICK_WHOLE_REPO=1 runs full browser set"

# 3. Pre-review check touching packages/shared skips the blanket apps/web browser sweep while keeping non-browser web tests.
g checkout -q -B prb-shared origin/main; commit packages/shared/src/other.ts
run 0 "pre-review shared change skips blanket browser sweep" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1
grep -qF "SKIP  whole-repo browser tests (apps/web, 4 files): skipped on a pre-review check, the merge gate and GitHub CI run them (CHECK_QUICK_WHOLE_REPO=1 runs them anyway)" "$t/out" \
  || fail "pre-review shared: missing SKIP line: $(cat "$t/out")"
logged "pnpm --filter @boss-man/web exec vitest run test/inventory.test.ts" "pre-review shared keeps non-browser web test"
notlogged "shell-layout.test.ts" "pre-review shared skips blanket browser tests"
[ "$(grep -cF "pnpm --filter @boss-man/web build" "$LOG")" -eq 1 ] || fail "pre-review shared: web built not exactly once: $(cat "$LOG")"

# 4. Pre-review check adding/changing a browser test file builds apps/web BEFORE running it (once total) and skips the other 4.
g checkout -q -B prb-own origin/main
wr apps/web/test/my-new-browser.test.ts 'import { existsSync } from "node:fs"; existsSync(new URL("../dist/index.html", import.meta.url)); // playwright'
g add -A; g commit -q -m "add browser test"
run 0 "pre-review runs branch browser test after build web" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1
logged "pnpm --filter @boss-man/web exec vitest related --run test/my-new-browser.test.ts" "branch browser test ran"
[ "$(grep -cF "pnpm --filter @boss-man/web build" "$LOG")" -eq 1 ] || fail "branch browser test: web built not exactly once: $(cat "$LOG")"
[ "$(grep -nF -m 1 "pnpm --filter @boss-man/web build" "$LOG" | cut -d: -f1)" -lt "$(grep -nF -m 1 "vitest related --run test/my-new-browser.test.ts" "$LOG" | cut -d: -f1)" ] \
  || fail "branch browser test: web build must precede vitest related: $(cat "$LOG")"
grep -qF "SKIP  whole-repo browser tests (apps/web, 4 files): skipped on a pre-review check, the merge gate and GitHub CI run them" "$t/out" \
  || fail "branch browser test: skipped count should exclude the branch's own test: $(cat "$t/out")"
logged "pnpm --filter @boss-man/web exec vitest run test/inventory.test.ts" "branch browser test keeps non-browser whole-repo test"
notlogged "shell-layout.test.ts" "branch browser test skips unrelated browser tests"

# 5. Pre-review check with a broad web change (>15 files) + added browser test builds apps/web BEFORE near_tests (and even when near_tests caps it out).
g checkout -q -B prb-broad origin/main
many=(); for i in $(seq 1 16); do many+=("apps/web/src/m$i.ts"); done; commit "${many[@]}"
wr apps/web/test/aaa-plain.test.ts 'it("x", () => 1);'
wr apps/web/test/zzz-own-browser.test.ts 'import { launch } from "./real-page"; await launch();'
g add -A; g commit -q -m "broad web + own browser test"
run 0 "pre-review broad web change builds before near browser test" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1
logged "pnpm --filter @boss-man/web exec vitest run test/aaa-plain.test.ts test/zzz-own-browser.test.ts" "broad near ran own browser test"
[ "$(grep -cF "pnpm --filter @boss-man/web build" "$LOG")" -eq 1 ] || fail "broad near: web built not exactly once: $(cat "$LOG")"
[ "$(grep -nF -m 1 "pnpm --filter @boss-man/web build" "$LOG" | cut -d: -f1)" -lt "$(grep -nF -m 1 "test/zzz-own-browser.test.ts" "$LOG" | cut -d: -f1)" ] \
  || fail "broad near: web build must precede near browser test: $(cat "$LOG")"
notlogged "shell-layout.test.ts" "broad near skips unrelated browser tests"

run 0 "pre-review broad web change still runs own browser test when near cap cuts it" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1 CHECK_QUICK_NEAR_MAX=1
logged "pnpm --filter @boss-man/web exec vitest run test/aaa-plain.test.ts" "near cap ran first test"
logged "pnpm --filter @boss-man/web exec vitest run test/inventory.test.ts test/zzz-own-browser.test.ts" "whole-repo step kept capped own browser test"
[ "$(grep -cF "pnpm --filter @boss-man/web build" "$LOG")" -eq 1 ] || fail "broad capped: web built not exactly once: $(cat "$LOG")"
[ "$(grep -nF -m 1 "pnpm --filter @boss-man/web build" "$LOG" | cut -d: -f1)" -lt "$(grep -nF -m 1 "test/zzz-own-browser.test.ts" "$LOG" | cut -d: -f1)" ] \
  || fail "broad capped: web build must precede capped own browser test: $(cat "$LOG")"
notlogged "shell-layout.test.ts" "broad capped still skips unrelated browser tests"

# 6. Pre-review check touching a web source file imported by a browser test builds web BEFORE vitest related, and does not count that test as skipped.
g checkout -q -B prb-rel origin/main; commit apps/web/src/lib/once-only-web.ts
run 0 "pre-review builds web before related browser test" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1 VITEST_RAN="test/zz-twice-browser.test.ts"
logged "pnpm --filter @boss-man/web exec vitest related --run src/lib/once-only-web.ts" "related browser test ran"
[ "$(grep -cF "pnpm --filter @boss-man/web build" "$LOG")" -eq 1 ] || fail "related browser test: web built not exactly once: $(cat "$LOG")"
[ "$(grep -nF -m 1 "pnpm --filter @boss-man/web build" "$LOG" | cut -d: -f1)" -lt "$(grep -nF -m 1 "vitest related --run src/lib/once-only-web.ts" "$LOG" | cut -d: -f1)" ] \
  || fail "related browser test: web build must precede vitest related: $(cat "$LOG")"
grep -qF "SKIP  whole-repo browser tests (apps/web, 3 files): skipped on a pre-review check, the merge gate and GitHub CI run them" "$t/out" \
  || fail "related browser test: skipped count should be 3 (excluding zz-twice-browser): $(cat "$t/out")"
notlogged "shell-layout.test.ts" "related browser test skips unrelated browser tests"

# 7. Pre-review check removing a string named in a browser test builds web BEFORE removed-string step.
g checkout -q -B prb-rem origin/main
wr apps/web/src/Box.tsx 'export const Box = () => <input aria-label="New browser button label" />;'
g add -A; g commit -q -m "rename browser label"
run 0 "pre-review builds web before removed-string browser test" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1
logged "pnpm --filter @boss-man/web exec vitest run test/removed-browser.test.tsx" "removed-string browser test ran"
[ "$(grep -cF "pnpm --filter @boss-man/web build" "$LOG")" -eq 1 ] || fail "removed-string browser test: web built not exactly once: $(cat "$LOG")"
[ "$(grep -nF -m 1 "pnpm --filter @boss-man/web build" "$LOG" | cut -d: -f1)" -lt "$(grep -nF -m 1 "test/removed-browser.test.tsx" "$LOG" | cut -d: -f1)" ] \
  || fail "removed-string browser test: web build must precede removed-string test: $(cat "$LOG")"
grep -qF "SKIP  whole-repo browser tests (apps/web, 3 files): skipped on a pre-review check, the merge gate and GitHub CI run them" "$t/out" \
  || fail "removed-string browser test: skipped count should be 3: $(cat "$t/out")"
notlogged "shell-layout.test.ts" "removed-string browser test skips unrelated browser tests"

# BOS-4597: a queued pre-review check skips the blanket apps/server whole-repo sweep. It keeps the branch's own tests, a test
# reading another package the branch changed (reads-web.test.ts, apps/web) and a test naming a changed file outside the
# packages (names-caddy.test.ts, deploy/Caddyfile, which starts no other step); a test that only reads the server itself (guard-a.test.ts) waits for
# the merge check. The merge check and CHECK_QUICK_WHOLE_REPO=1 still run all of them.
g checkout -q -B prb-server-base origin/main
wr apps/server/src/svc.ts 'export const svc = 1;'
wr apps/server/test/guard-a.test.ts 'import { readdirSync } from "node:fs"; readdirSync(new URL("../src/", import.meta.url));'
wr apps/server/test/names-caddy.test.ts 'import { readFileSync } from "node:fs"; readFileSync(new URL("../../../deploy/Caddyfile", import.meta.url));'
wr deploy/Caddyfile 'example.com {}'
g add -A; g commit -q -m "server whole-repo fixtures"; g update-ref refs/remotes/origin/main HEAD

# 8. Server change plus the branch's own whole-repo test: only that test is kept, the other 3 are skipped.
g checkout -q -B prb-server-own origin/main
wr apps/server/test/own-guard.test.ts 'import { existsSync } from "node:fs"; existsSync(new URL("../src/svc.ts", import.meta.url));'
g add -A; g commit -q -m "own server guard"; commit apps/server/src/svc.ts
run 0 "pre-review server change skips blanket server sweep" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1
grep -qF "SKIP  whole-repo tests (apps/server, 3 of 4 files): skipped on a pre-review check, the merge check and GitHub CI run them (CHECK_QUICK_WHOLE_REPO=1 runs them anyway)" "$t/out" \
  || fail "pre-review server: missing SKIP line: $(cat "$t/out")"
logged "own-guard.test.ts" "pre-review server runs the branch's own whole-repo test"
logged "pnpm --filter @boss-man/server exec vitest related --run" "pre-review server still runs the related tests"
grep -q "^PASS  merge with origin" "$t/out" || fail "pre-review server: the cheap steps did not run: $(cat "$t/out")"
notlogged "guard-a.test.ts" "pre-review server skips a test reading only the server"
notlogged "names-caddy.test.ts" "pre-review server skips a Caddyfile test when the Caddyfile did not change"
notlogged "reads-web.test.ts" "pre-review server skips a web-reading test when web did not change"

# 9. Server, web and Caddyfile changes: the web-reading and Caddyfile-naming tests are kept, guard-a.test.ts is skipped.
g checkout -q -B prb-server-cross origin/main; commit apps/server/src/svc.ts apps/web/src/lib/format.ts deploy/Caddyfile
run 0 "pre-review server change keeps tests tied to the change" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1
grep -qF "SKIP  whole-repo tests (apps/server, 1 of 3 files)" "$t/out" || fail "pre-review server cross: missing SKIP line: $(cat "$t/out")"
logged "pnpm --filter @boss-man/server exec vitest run test/names-caddy.test.ts test/reads-web.test.ts" "pre-review server keeps tied tests"
notlogged "guard-a.test.ts" "pre-review server cross skips guard-a"

# 10. The merge check, and a pre-review check with CHECK_QUICK_WHOLE_REPO=1, run the whole server set with no SKIP line.
run 0 "merge check runs the whole server sweep" env BOSSMAN_MERGE_CHECK=1
! grep -q "SKIP  whole-repo tests (apps/server" "$t/out" || fail "merge check printed server SKIP: $(cat "$t/out")"
logged "pnpm --filter @boss-man/server exec vitest run test/guard-a.test.ts test/names-caddy.test.ts test/reads-web.test.ts" "merge check runs all server whole-repo tests"
run 0 "pre-review with CHECK_QUICK_WHOLE_REPO=1 runs the whole server sweep" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1 CHECK_QUICK_WHOLE_REPO=1
! grep -q "SKIP  whole-repo tests (apps/server" "$t/out" || fail "CHECK_QUICK_WHOLE_REPO=1 printed server SKIP: $(cat "$t/out")"
logged "pnpm --filter @boss-man/server exec vitest run test/guard-a.test.ts test/names-caddy.test.ts test/reads-web.test.ts" "CHECK_QUICK_WHOLE_REPO=1 runs all server whole-repo tests"

# BOS-4943: on a real merge-queue commit (HEAD^1 = merge-queue base, HEAD^2 = this ticket's branch), pick apps/web browser
# tests from this ticket's own change against BOSSMAN_MERGE_BASE rather than origin/main, so a non-web ticket stacked behind
# a web-changing ticket does not repeat the web ticket's browser tests. Every fallback (hand run, pre-review check, lifted
# pre-review check, missing/mismatched/invalid BOSSMAN_MERGE_BASE, single-parent commit, explicit BASE) stays on origin/main.
g checkout -q -B mb-base origin/main
cp "$here/web-browser-tests.mjs" "$repo/scripts/"
wr apps/web/src/lib/render-a.ts 'export const a = 1;'
wr apps/web/src/lib/render-b.ts 'export const b = 1;'
wr apps/web/test/zz-render-a.test.ts 'import { a } from "../src/lib/render-a"; import { chromium } from "playwright"; it("x", () => [a, chromium]);'
wr apps/web/test/zz-render-b.test.ts 'import { b } from "../src/lib/render-b"; import { chromium } from "playwright"; it("x", () => [b, chromium]);'
wr apps/web/test/zz-render-css.test.ts 'import { readFileSync } from "node:fs"; import { chromium } from "playwright"; const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8"); it("x", () => [css, chromium]);'
wr apps/web/test/zz-vite.test.ts 'import { chromium } from "playwright"; const vite = await import("vite"); const server = await vite.createServer({}); it("x", () => [chromium, server]);'
wr apps/web/test/zz-reads-server.test.ts 'import { readFileSync } from "node:fs"; import { chromium } from "playwright"; readFileSync(new URL("../../server/src/svc.ts", import.meta.url)); it("x", () => chromium);'
wr packages/shared/src/tabs.ts 'export const OWNER_TABS = ["a"];'
wr packages/shared/src/other-shared.ts 'export const OTHER_SHARED = "ok";'
wr packages/shared/src/index.ts 'export * from "./tabs.js";
export * from "./other-shared.js";'
wr apps/web/test/zz-shared-tabs-browser.test.ts 'import { OWNER_TABS } from "@boss-man/shared"; import { chromium } from "playwright"; it("x", () => [OWNER_TABS, chromium]);'
wr apps/web/test/zz-shared-other-browser.test.ts 'import { OTHER_SHARED } from "@boss-man/shared"; import { chromium } from "playwright"; it("x", () => [OTHER_SHARED, chromium]);'
g add -A; g commit -q -m "BOS-4943 browser-base fixtures"; g update-ref refs/remotes/origin/main HEAD
mb_main="$(g rev-parse HEAD)"

# Helper: build a real merge-queue commit with parent 1 = base, parent 2 = branch, matching workspace.ts mergePhase("prepare").
make_queue_commit() {
  local base_sha=$1 branch_sha=$2 tree_sha
  tree_sha="$(g merge-tree --write-tree "$base_sha" "$branch_sha")"
  g commit-tree "$tree_sha" -p "$base_sha" -p "$branch_sha" -m "Merge ticket into queue"
}

# Ticket A (ahead in the merge queue) changes apps/web/src/styles.css (which would trigger ALL browser tests against origin/main).
g checkout -q -B mb-a "$mb_main"; commit apps/web/src/styles.css
mb_a="$(make_queue_commit "$mb_main" "$(g rev-parse HEAD)")"

# 1. Non-web Ticket B stacked on web-changing Ticket A: skips apps/web-own browser tests, keeps non-browser and cross-package tests.
g checkout -q -B mb-b-server "$mb_main"; commit apps/server/src/svc.ts
mb_b_server="$(make_queue_commit "$mb_a" "$(g rev-parse HEAD)")"
g checkout -q --detach "$mb_b_server"
run 0 "BOS-4943: non-web ticket stacked on styles.css ticket skips web-own browser tests" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb_a"
logged "pnpm --filter @boss-man/web exec vitest run test/inventory.test.ts test/zz-reads-server.test.ts" "stacked non-web: keeps non-browser and server-reading browser tests"
notlogged "zz-render-a.test.ts" "stacked non-web: skips render-a browser test"
notlogged "zz-render-b.test.ts" "stacked non-web: skips render-b browser test"
notlogged "zz-render-css.test.ts" "stacked non-web: skips styles.css browser test from ticket ahead"
notlogged "shell-layout.test.ts" "stacked non-web: skips whole-app shell-layout browser test"
wrt "INFO  browser tests (apps/web): 1 of " "stacked non-web: logs narrowed browser count"
wrt "against merge-queue base ${mb_a:0:12}" "stacked non-web: names merge-queue base short SHA"

# 2. Ticket B changing one web file (render-a.ts) stacked on styles.css Ticket A: runs only its own affected browser tests.
g checkout -q -B mb-b-web "$mb_main"; commit apps/web/src/lib/render-a.ts
mb_b_web="$(make_queue_commit "$mb_a" "$(g rev-parse HEAD)")"
g checkout -q --detach "$mb_b_web"
run 0 "BOS-4943: single-file web ticket stacked on styles.css ticket runs only its affected browser tests" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb_a"
logged "test/zz-render-a.test.ts" "stacked web: runs its own render-a browser test"
logged "test/zz-vite.test.ts" "stacked web: runs whole-app browser test"
notlogged "zz-render-b.test.ts" "stacked web: skips unrelated render-b browser test"
notlogged "zz-render-css.test.ts" "stacked web: skips styles.css browser test from ticket ahead"
wrt "against merge-queue base ${mb_a:0:12}" "stacked web: names merge-queue base short SHA"

# 3. Ticket B changing styles.css itself stacked on a non-web Ticket A: still runs ALL browser tests.
g checkout -q -B mb-a-server "$mb_main"; commit apps/server/src/svc.ts
mb_a_server="$(make_queue_commit "$mb_main" "$(g rev-parse HEAD)")"
g checkout -q -B mb-b-css "$mb_main"; commit apps/web/src/styles.css
mb_b_css="$(make_queue_commit "$mb_a_server" "$(g rev-parse HEAD)")"
g checkout -q --detach "$mb_b_css"
run 0 "BOS-4943: ticket changing styles.css itself still runs all browser tests" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb_a_server"
logged "test/zz-render-a.test.ts" "own styles.css: runs render-a"
logged "test/zz-render-b.test.ts" "own styles.css: runs render-b"
logged "test/zz-render-css.test.ts" "own styles.css: runs render-css"
wrt "INFO  browser tests (apps/web): all of them run, because apps/web/src/styles.css changed" "own styles.css: logs all browser tests"

# 4. Shared change stacked on a different shared change: WEB_SHARED_NAMES comes from browser_changed, not tickets ahead.
g checkout -q -B mb-a-tabs "$mb_main"; commit packages/shared/src/tabs.ts
mb_a_tabs="$(make_queue_commit "$mb_main" "$(g rev-parse HEAD)")"
g checkout -q -B mb-b-other "$mb_main"; commit packages/shared/src/other-shared.ts
mb_b_other="$(make_queue_commit "$mb_a_tabs" "$(g rev-parse HEAD)")"
g checkout -q --detach "$mb_b_other"
run 0 "BOS-4943: shared change behind another shared change uses only its own exported names for browser tests" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb_a_tabs"
logged "pnpm --filter @boss-man/web exec vitest run test/inventory.test.ts test/zz-reads-server.test.ts test/zz-shared-other-browser.test.ts" "stacked shared: whole-repo step runs only browser test for own shared export"
wrt "INFO    test/zz-shared-other-browser.test.ts: uses a name the shared change exports" "stacked shared: browser pick explains own shared export"
! grep -qF "INFO    test/zz-shared-tabs-browser.test.ts" "$t/out" || fail "stacked shared: browser pick must not inherit ticket ahead's shared export: $(cat "$t/out")"

# 5. Pre-review check and hand run on a branch whose latest commit is a merge of origin/main still compare with origin/main.
g checkout -q -B mb-branch "$mb_main"; commit apps/web/src/styles.css
mb_branch_p1="$(g rev-parse HEAD)"
g checkout -q -B mb-main2 "$mb_main"; commit apps/server/src/svc.ts
g update-ref refs/remotes/origin/main HEAD
g checkout -q mb-branch
g merge -q --no-ff -m "Merge origin/main into branch" origin/main
run 0 "BOS-4943: hand run on merge-of-main branch compares with origin/main even if BOSSMAN_MERGE_BASE is set" env CHECK_QUICK_WHOLE_REPO=1 BOSSMAN_MERGE_BASE="$mb_branch_p1"
logged "test/zz-render-css.test.ts" "hand run merge-of-main: runs styles.css browser test against origin/main"
! grep -q "against merge-queue base" "$t/out" || fail "hand run must not use merge-queue base: $(cat "$t/out")"
run 0 "BOS-4943: pre-review check on merge-of-main branch compares with origin/main even if BOSSMAN_MERGE_BASE is set" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1 CHECK_QUICK_WHOLE_REPO=1 BOSSMAN_MERGE_BASE="$mb_branch_p1"
logged "test/zz-render-css.test.ts" "pre-review merge-of-main: runs styles.css browser test against origin/main"
! grep -q "against merge-queue base" "$t/out" || fail "pre-review must not use merge-queue base: $(cat "$t/out")"
run 0 "BOS-4943: lifted pre-review merge check (no BOSSMAN_MERGE_BASE) on merge-of-main branch compares with origin/main" env BOSSMAN_MERGE_CHECK=1
logged "test/zz-render-css.test.ts" "lifted merge check: falls back to origin/main and runs styles.css browser test"
! grep -q "against merge-queue base" "$t/out" || fail "lifted merge check without BOSSMAN_MERGE_BASE must not use merge-queue base: $(cat "$t/out")"

# 6. Merge check fallbacks: missing, malformed, stale/mismatched BOSSMAN_MERGE_BASE, explicit BASE, or single-parent commit all fall back to origin/main.
g update-ref refs/remotes/origin/main "$mb_main"
g checkout -q --detach "$mb_b_server"
run 0 "BOS-4943: merge check without BOSSMAN_MERGE_BASE falls back to origin/main" env BOSSMAN_MERGE_CHECK=1
logged "test/zz-render-css.test.ts" "missing BOSSMAN_MERGE_BASE: falls back to origin/main"
run 0 "BOS-4943: merge check with malformed BOSSMAN_MERGE_BASE falls back to origin/main" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="HEAD^1"
logged "test/zz-render-css.test.ts" "malformed BOSSMAN_MERGE_BASE: falls back to origin/main"
run 0 "BOS-4943: merge check with stale/non-HEAD^1 BOSSMAN_MERGE_BASE falls back to origin/main" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb_main"
logged "test/zz-render-css.test.ts" "stale BOSSMAN_MERGE_BASE: falls back to origin/main"
run 0 "BOS-4943: merge check with explicit BASE ignores BOSSMAN_MERGE_BASE" env BOSSMAN_MERGE_CHECK=1 BASE=origin/main BOSSMAN_MERGE_BASE="$mb_a"
logged "test/zz-render-css.test.ts" "explicit BASE: ignores BOSSMAN_MERGE_BASE"
# Single-parent commit whose parent matches BOSSMAN_MERGE_BASE (not a merge commit): must fall back to origin/main.
g checkout -q -B mb-single "$mb_main"; commit apps/web/src/styles.css
mb_single_p1="$(g rev-parse HEAD)"
commit apps/server/src/svc.ts
run 0 "BOS-4943: merge check on single-parent commit falls back to origin/main" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb_single_p1"
logged "test/zz-render-css.test.ts" "single-parent commit: falls back to origin/main"
! grep -q "against merge-queue base" "$t/out" || fail "single-parent commit must not use merge-queue base: $(cat "$t/out")"

# BOS-4949: on a real merge-queue commit, narrow related_list (package related_files + shared_consumer_tests) to
# BOSSMAN_MERGE_BASE (unless this ticket itself changes root config), tighten heavy-phase build_web_for_browser to only
# run when whole-repo web files include a browser test, and never record a narrowed merge pass in slotlog.
g checkout -q -B mb49-base "$mb_main"
wr apps/server/src/own.ts 'export const own = 1;'
wr apps/server/test/shared-tabs-consumer.test.ts 'import { OWNER_TABS } from "@boss-man/shared"; it("x", () => OWNER_TABS);'
wr apps/server/test/shared-other-consumer.test.ts 'import { OTHER_SHARED } from "@boss-man/shared"; it("x", () => OTHER_SHARED);'
wr apps/web/test/shared-tabs-unit.test.ts 'import { OWNER_TABS } from "@boss-man/shared"; it("x", () => OWNER_TABS);'
wr apps/web/test/shared-other-unit.test.ts 'import { OTHER_SHARED } from "@boss-man/shared"; it("x", () => OTHER_SHARED);'
wr package.json '{"name":"boss-man-fixture","private":true}'
g add -A; g commit -q -m "BOS-4949 related-base fixtures"; g update-ref refs/remotes/origin/main HEAD
mb49_main="$(g rev-parse HEAD)"

# 1. Non-server (docs-only) ticket stacked behind a server ticket: skips @boss-man/server related tests, keeps typecheck and whole-repo tests.
g checkout -q -B mb49-a-srv "$mb49_main"; commit apps/server/src/svc.ts
mb49_a_srv="$(make_queue_commit "$mb49_main" "$(g rev-parse HEAD)")"
g checkout -q -B mb49-b-docs "$mb49_main"; commit docs/note.md
mb49_b_docs_on_srv="$(make_queue_commit "$mb49_a_srv" "$(g rev-parse HEAD)")"
g checkout -q --detach "$mb49_b_docs_on_srv"
run 0 "BOS-4949: docs ticket behind server ticket skips server related tests" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb49_a_srv"
notlogged "@boss-man/server exec vitest related" "docs behind server: skips server related tests"
logged "pnpm --filter @boss-man/server typecheck" "docs behind server: keeps server typecheck"
logged "pnpm --filter @boss-man/server exec vitest run" "docs behind server: keeps server whole-repo tests"
wrt "INFO  tests related to @boss-man/server changes: skipped against merge-queue base ${mb49_a_srv:0:12}" "docs behind server: logs skipped related tests with base SHA"

# 2. Non-server (docs-only) ticket stacked behind a packages/shared ticket: skips server, web and shared related tests.
g checkout -q -B mb49-a-shared "$mb49_main"; commit packages/shared/src/tabs.ts
mb49_a_shared="$(make_queue_commit "$mb49_main" "$(g rev-parse HEAD)")"
g checkout -q -B mb49-b-docs2 "$mb49_main"; commit docs/note2.md
mb49_b_docs_on_shared="$(make_queue_commit "$mb49_a_shared" "$(g rev-parse HEAD)")"
g checkout -q --detach "$mb49_b_docs_on_shared"
run 0 "BOS-4949: docs ticket behind shared ticket skips server, web and shared related tests" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb49_a_shared"
notlogged "@boss-man/server exec vitest related" "docs behind shared: skips server consumer related tests"
notlogged "@boss-man/web exec vitest related" "docs behind shared: skips web consumer related tests"
notlogged "@boss-man/shared exec vitest related" "docs behind shared: skips shared related tests"
wrt "INFO  tests related to @boss-man/server changes: skipped against merge-queue base ${mb49_a_shared:0:12}" "docs behind shared: logs skipped server related tests"
wrt "INFO  tests related to @boss-man/web changes: skipped against merge-queue base ${mb49_a_shared:0:12}" "docs behind shared: logs skipped web related tests"
wrt "INFO  tests related to @boss-man/shared changes: skipped against merge-queue base ${mb49_a_shared:0:12}" "docs behind shared: logs skipped shared related tests"

# 3. Non-web tickets stacked behind a web ticket whose changed source file is statically imported by a browser test (once-only-web.ts -> zz-twice-browser.test.ts):
#    3a. Docs-only ticket behind web ticket: skips web related tests AND skips heavy-phase build_web_for_browser (no browser tests run); post-slot build web still runs once after whole-repo tests.
g checkout -q -B mb49-a-web "$mb49_main"; commit apps/web/src/lib/once-only-web.ts
mb49_a_web="$(make_queue_commit "$mb49_main" "$(g rev-parse HEAD)")"
g checkout -q -B mb49-b-docs-web "$mb49_main"; commit docs/note3.md
mb49_b_docs_on_web="$(make_queue_commit "$mb49_a_web" "$(g rev-parse HEAD)")"
g checkout -q --detach "$mb49_b_docs_on_web"
run 0 "BOS-4949: docs ticket behind web ticket skips web related tests and heavy-phase web build" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb49_a_web"
notlogged "@boss-man/web exec vitest related" "docs behind web: skips web related tests"
notlogged "zz-twice-browser.test.ts" "docs behind web: skips web browser test imported by ticket ahead"
logged "pnpm --filter @boss-man/web exec vitest run test/inventory.test.ts" "docs behind web: keeps non-browser web whole-repo test"
wrt "INFO  tests related to @boss-man/web changes: skipped against merge-queue base ${mb49_a_web:0:12}" "docs behind web: logs skipped web related tests"
! grep -q "build web (before the browser tests)" "$t/out" || fail "docs behind web: must not build web inside heavy phase when no browser tests run: $(cat "$t/out")"
wrt "PASS  build web" "docs behind web: post-slot build web still runs"
[ "$(grep -cF "pnpm --filter @boss-man/web build" "$LOG")" -eq 1 ] || fail "docs behind web: web built not exactly once: $(cat "$LOG")"
[ "$(grep -nF -m 1 "pnpm --filter @boss-man/web exec vitest run test/inventory.test.ts" "$LOG" | cut -d: -f1)" -lt "$(grep -nF -m 1 "pnpm --filter @boss-man/web build" "$LOG" | cut -d: -f1)" ] \
  || fail "docs behind web: web build should run post-slot after non-browser whole-repo tests: $(cat "$LOG")"

#    3b. Server-only ticket behind web ticket: skips web related tests, runs its own server related tests, and DOES build web before cross-package browser test zz-reads-server.test.ts (once total).
g checkout -q -B mb49-b-srv-web "$mb49_main"; commit apps/server/src/own.ts
mb49_b_srv_on_web="$(make_queue_commit "$mb49_a_web" "$(g rev-parse HEAD)")"
g checkout -q --detach "$mb49_b_srv_on_web"
run 0 "BOS-4949: server ticket behind web ticket skips web related tests and builds web before cross-package browser test" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb49_a_web"
notlogged "@boss-man/web exec vitest related" "server behind web: skips web related tests"
logged "pnpm --filter @boss-man/server exec vitest related --run src/own.ts" "server behind web: runs its own server related tests"
logged "pnpm --filter @boss-man/web exec vitest run test/inventory.test.ts test/zz-reads-server.test.ts" "server behind web: keeps cross-package browser test"
wrt "PASS  build web (before the browser tests)" "server behind web: builds web before cross-package browser test"
[ "$(grep -cF "pnpm --filter @boss-man/web build" "$LOG")" -eq 1 ] || fail "server behind web: web built not exactly once: $(cat "$LOG")"
[ "$(grep -nF -m 1 "pnpm --filter @boss-man/web build" "$LOG" | cut -d: -f1)" -lt "$(grep -nF -m 1 "test/zz-reads-server.test.ts" "$LOG" | cut -d: -f1)" ] \
  || fail "server behind web: web build must precede cross-package browser test: $(cat "$LOG")"

# 4. Stacked ticket changing server, web or shared itself runs ONLY its own related tests and own shared consumers (not tickets ahead).
g checkout -q -B mb49-b-own-srv "$mb49_main"; commit apps/server/src/own.ts
mb49_b_own_srv="$(make_queue_commit "$mb49_a_srv" "$(g rev-parse HEAD)")"
g checkout -q --detach "$mb49_b_own_srv"
run 0 "BOS-4949: server ticket behind another server ticket runs only its own server related tests" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb49_a_srv"
logged "pnpm --filter @boss-man/server exec vitest related --run src/own.ts" "own server behind server: runs own related file"
notlogged "src/svc.ts" "own server behind server: does not include ticket ahead's server file"

g checkout -q -B mb49-b-own-web "$mb49_main"; commit apps/web/src/lib/render-a.ts
mb49_b_own_web="$(make_queue_commit "$mb49_a_web" "$(g rev-parse HEAD)")"
g checkout -q --detach "$mb49_b_own_web"
run 0 "BOS-4949: web ticket behind another web ticket runs only its own web related tests" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb49_a_web"
logged "pnpm --filter @boss-man/web exec vitest related --run src/lib/render-a.ts" "own web behind web: runs own related file"
notlogged "src/lib/once-only-web.ts" "own web behind web: does not include ticket ahead's web file"

g checkout -q -B mb49-b-own-shared "$mb49_main"; commit packages/shared/src/other-shared.ts
mb49_b_own_shared="$(make_queue_commit "$mb49_a_shared" "$(g rev-parse HEAD)")"
g checkout -q --detach "$mb49_b_own_shared"
run 0 "BOS-4949: shared ticket behind another shared ticket runs only its own shared and consumer related tests" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb49_a_shared"
logged "pnpm --filter @boss-man/shared exec vitest related --run src/other-shared.ts" "own shared behind shared: runs own shared file"
notlogged "src/tabs.ts" "own shared behind shared: does not include ticket ahead's shared file"
logged "pnpm --filter @boss-man/server exec vitest related --run test/shared-other-consumer.test.ts" "own shared behind shared: runs own server consumer test"
notlogged "shared-tabs-consumer.test.ts" "own shared behind shared: does not run ticket ahead's server consumer test"
logged "pnpm --filter @boss-man/web exec vitest related --run test/shared-other-unit.test.ts test/zz-shared-other-browser.test.ts" "own shared behind shared: runs own web consumer tests"
notlogged "shared-tabs-unit.test.ts" "own shared behind shared: does not run ticket ahead's web consumer test"

# 5. Root config change by this ticket falls back related_list to origin/main; root config change only by ticket ahead stays narrowed.
g checkout -q -B mb49-b-root "$mb49_main"; commit package.json
mb49_b_root="$(make_queue_commit "$mb49_a_srv" "$(g rev-parse HEAD)")"
g checkout -q --detach "$mb49_b_root"
run 0 "BOS-4949: ticket changing root config behind server ticket falls back related tests to origin/main" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb49_a_srv"
logged "pnpm --filter @boss-man/server exec vitest related --run src/svc.ts" "own root config: runs stacked server related tests against origin/main"
logged "pnpm --filter @boss-man/web typecheck" "own root config: typechecks all packages"
logged "test/zz-render-css.test.ts" "own root config: runs all browser tests"
! grep -q "skipped against merge-queue base" "$t/out" || fail "own root config: must not skip related tests: $(cat "$t/out")"

g checkout -q -B mb49-a-root "$mb49_main"; commit package.json apps/server/src/svc.ts
mb49_a_root="$(make_queue_commit "$mb49_main" "$(g rev-parse HEAD)")"
g checkout -q -B mb49-b-behind-root "$mb49_main"; commit docs/note4.md
mb49_b_behind_root="$(make_queue_commit "$mb49_a_root" "$(g rev-parse HEAD)")"
g checkout -q --detach "$mb49_b_behind_root"
run 0 "BOS-4949: docs ticket behind root-config+server ticket stays narrowed and skips server related tests" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb49_a_root"
notlogged "@boss-man/server exec vitest related" "behind root config: skips server related tests"
wrt "INFO  tests related to @boss-man/server changes: skipped against merge-queue base ${mb49_a_root:0:12}" "behind root config: logs skipped server related tests"

# 6. Pre-review checks, hand runs, lifted merge checks, missing/malformed/stale BOSSMAN_MERGE_BASE, explicit BASE and single-parent commits all compare related_list against origin/main.
g checkout -q --detach "$mb49_b_docs_on_srv"
run 0 "BOS-4949: hand run on stacked commit runs server related tests against origin/main even if BOSSMAN_MERGE_BASE is set" env BOSSMAN_MERGE_BASE="$mb49_a_srv"
logged "pnpm --filter @boss-man/server exec vitest related --run src/svc.ts" "hand run: compares related_list against origin/main"
run 0 "BOS-4949: pre-review check on stacked commit runs server related tests against origin/main even if BOSSMAN_MERGE_BASE is set" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_PRE_REVIEW_CHECK=1 BOSSMAN_MERGE_BASE="$mb49_a_srv"
logged "pnpm --filter @boss-man/server exec vitest related --run src/svc.ts" "pre-review: compares related_list against origin/main"
run 0 "BOS-4949: merge check without BOSSMAN_MERGE_BASE falls back related_list to origin/main" env BOSSMAN_MERGE_CHECK=1
logged "pnpm --filter @boss-man/server exec vitest related --run src/svc.ts" "missing BOSSMAN_MERGE_BASE: falls back to origin/main"
run 0 "BOS-4949: merge check with malformed BOSSMAN_MERGE_BASE falls back related_list to origin/main" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="HEAD^1"
logged "pnpm --filter @boss-man/server exec vitest related --run src/svc.ts" "malformed BOSSMAN_MERGE_BASE: falls back to origin/main"
run 0 "BOS-4949: merge check with stale BOSSMAN_MERGE_BASE falls back related_list to origin/main" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb49_main"
logged "pnpm --filter @boss-man/server exec vitest related --run src/svc.ts" "stale BOSSMAN_MERGE_BASE: falls back to origin/main"
run 0 "BOS-4949: merge check with explicit BASE ignores BOSSMAN_MERGE_BASE for related_list" env BOSSMAN_MERGE_CHECK=1 BASE=origin/main BOSSMAN_MERGE_BASE="$mb49_a_srv"
logged "pnpm --filter @boss-man/server exec vitest related --run src/svc.ts" "explicit BASE: compares related_list against origin/main"

g checkout -q -B mb49-single "$mb49_main"; commit apps/server/src/svc.ts
mb49_single_p1="$(g rev-parse HEAD)"
commit docs/note5.md
run 0 "BOS-4949: merge check on single-parent commit compares related_list against origin/main" env BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb49_single_p1"
logged "pnpm --filter @boss-man/server exec vitest related --run src/svc.ts" "single-parent commit: compares related_list against origin/main"

# 7. Narrowed merge check must not record quick-pass in slotlog, so a later hand run (or CHECK_QUICK_FORCE_RELATED=1) on the same tree against origin/main never reuses it.
g checkout -q --detach "$mb49_b_docs_on_srv"
rm -f "$sl"
mb49_tree="$(g rev-parse 'HEAD^{tree}')"
run 0 "BOS-4949: narrowed merge check does not write quick-pass to slotlog" env CHECK_QUICK_RERUN= BOSSMAN_MERGE_CHECK=1 BOSSMAN_MERGE_BASE="$mb49_a_srv"
notlogged "@boss-man/server exec vitest related" "slotlog test: merge check itself was narrowed"
if [ -f "$sl" ] && grep -q " quick-pass .* tree=$mb49_tree " "$sl"; then
  fail "narrowed merge check must not write quick-pass to slotlog: $(cat "$sl")"
fi
run 0 "BOS-4949: later hand run on same tree does not reuse narrowed merge pass" env CHECK_QUICK_RERUN=
! grep -q "^PASS  reused:" "$t/out" || fail "hand run falsely reused narrowed merge pass: $(cat "$t/out")"
logged "pnpm --filter @boss-man/server exec vitest related --run src/svc.ts" "hand run after narrowed merge check runs full related tests against origin/main"

echo "check-quick.test.sh: ok"
