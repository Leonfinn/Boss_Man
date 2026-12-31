#!/usr/bin/env bash
# A check of what this branch changed (median about 11 minutes, 1 in 10 take 23 or more, before any wait in the check
# line; the figures are in packages/shared/src/agent-howto.ts), for authors and reviewers. What runs at the merge gate depends on the
# ticket's risk (deepChecks in packages/shared/src/risk.ts): high and critical get the full scripts/check-all.sh after this
# script (BOSSMAN_FULL_CHECK_NEXT); trivial, low and medium get only this script, with BOSSMAN_MERGE_CHECK set, which adds the
# whole-repo tests of each touched package (BOS-1732) and never skips related tests. GitHub CI is the first full run for those.
# A shared-code change also runs the other packages' tests that use the names it changed (BOS-2334, see shared_consumer_tests).
# Prints one PASS/FAIL line per step (output of a failed step follows it) and exits 1 on any failure,
# or 75 when nothing failed but the heavy phase never got a check slot (check-all exit 75; the merge gate retries).
# BASE (default origin/main) is the branch to compare with. Tests stub the commands through PATH.
# Typecheck and vitest are heavy (1-1.5 GB, up to an hour), so they run only while holding the merge gate's one-slot check lock
# (scripts/check-all.sh does the waiting and prints "waiting for a free check slot (place N ...)"); the gate keeps priority.
# BOSSMAN_FULL_CHECK_NEXT (set by the merge gate when check-all.sh runs next): only the merge check, migration lint and script tests run.
# Never skipped in a merge-gate run (BOSSMAN_MERGE_CHECK set without BOSSMAN_PRE_REVIEW_CHECK, BOS-2977). A broad related-test list (over CHECK_QUICK_BROAD_FILES files, default 15, app.ts/main.ts/mcp.ts, or reaching over CHECK_QUICK_BROAD_TESTS tests through imports, default 100, BOS-3145) is skipped unless CHECK_QUICK_FORCE_RELATED=1; its nearest tests (at most CHECK_QUICK_NEAR_MAX, default 30) run instead. Queued pre-review checks (BOSSMAN_PRE_REVIEW_CHECK=1) also skip the blanket apps/web whole-repo browser sweep (BOS-4207) while still running non-browser whole-repo tests and any branch/selected browser tests after building apps/web; the merge gate and GitHub CI run the full browser suite. They also skip the blanket apps/server whole-repo sweep (BOS-4597), keeping the branch's own tests, those reading another changed package and those naming a changed file outside the packages.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
base="${BASE:-origin/main}"
# A runner older than the jobFenceFor fix (BOS-1095) starts a check job without creating its HOME, and tests that make temp files there fail with ENOENT.
# Only create the folder; never move HOME or the XDG folders (that hid Playwright's browser cache from the web tests).
[ -z "${HOME:-}" ] || [ -d "$HOME" ] || mkdir -p "$HOME" 2>/dev/null || true
# One CPU budget for every step, the web build outside the slot included (BOS-674; see scripts/check-threads.mjs and check-all.sh).
BOSSMAN_CHECK_THREADS="${BOSSMAN_CHECK_THREADS:-$(node scripts/check-threads.mjs 2>/dev/null || true)}"
[[ "$BOSSMAN_CHECK_THREADS" =~ ^[1-9][0-9]{0,3}$ ]] || BOSSMAN_CHECK_THREADS=2
export BOSSMAN_CHECK_THREADS GOMAXPROCS="${GOMAXPROCS:-$BOSSMAN_CHECK_THREADS}" RAYON_NUM_THREADS="${RAYON_NUM_THREADS:-$BOSSMAN_CHECK_THREADS}" TOKIO_WORKER_THREADS="${TOKIO_WORKER_THREADS:-$BOSSMAN_CHECK_THREADS}"
# BOS-3923: server test files that apps/server/test/process-sharing.ts calls safe share a process in a check, which cuts the per-file
# start-up CPU. BOSSMAN_TEST_SHARE_PROCESS=0 in the caller's environment gives every file its own process again, as before.
export BOSSMAN_TEST_SHARE_PROCESS="${BOSSMAN_TEST_SHARE_PROCESS:-1}"

# A ticket's kept scratch (BOSSMAN_SCRATCH, BOS-592, set by the runner): keep the whole output of this run there too,
# so a failed step can be read back after the runner restarted. Best effort, and for the outer run only: the heavy
# phase (CHECK_QUICK_PHASE=heavy) runs inside check-all.sh, which keeps its own log. scripts/sweep-tmp.sh never
# touches this folder, unlike /tmp.
SCRATCH_LOG="" SCRATCH_NAME=""
if [ -n "${BOSSMAN_SCRATCH:-}" ] && [ -d "${BOSSMAN_SCRATCH:-}" ] && [ "${CHECK_QUICK_PHASE:-}" != heavy ]; then
  SCRATCH_LOG="$BOSSMAN_SCRATCH/check-quick.log"
  # A fenced agent may not write the scratch folder: keep it under a name in /tmp the runner moves into the scratch.
  if [ ! -w "$BOSSMAN_SCRATCH" ] && [ -n "${BOSSMAN_TICKET:-}" ] && [ -d /tmp ] && [ -w /tmp ]; then
    SCRATCH_LOG="/tmp/bossman-scratch-$BOSSMAN_TICKET-quick.log"
  fi
fi
finish() { # finish <exit code>: put this run's whole output into the kept log, marked with how it ended
  local rc=$1 text
  [ -n "$SCRATCH_LOG" ] || exit "$rc"
  # The tee below is this run's only copy of its output: this finishes it (the one stream already drained, no second tee).
  text="$(dirname "$SCRATCH_LOG")/bossman-scratch-$(basename "$SCRATCH_LOG").$$.done"
  { printf 'check-quick: finished %s (exit %s)\n' "$(date -u +%FT%TZ)" "$rc"; cat "$SCRATCH_NAME" 2>/dev/null; } >"$text" 2>/dev/null || exit "$rc"
  [ ! -s "$SCRATCH_LOG" ] || mv -f "$SCRATCH_LOG" "$SCRATCH_LOG.previous" 2>/dev/null || true
  mv -f "$text" "$SCRATCH_LOG" 2>/dev/null || rm -f "$text" 2>/dev/null
  exit "$rc"
}

main() {
# BOS-3241: name this machine's awk in the log (the shell tests need GNU Awk; test-shell.sh stops with a machine-fault line when it
# is not). The heavy phase runs inside check-all.sh, which prints it itself.
if [ "${CHECK_QUICK_PHASE:-}" != heavy ]; then scripts/check-awk.sh || true; fi
changed="$(git diff --name-only "$base"...HEAD)" || { echo "FAIL  diff against $base"; return 1; }
if [ -z "$changed" ]; then echo "PASS  nothing changed against $base"; return 0; fi

# BOS-4943 / BOS-4949: on a real merge-queue commit (built by mergePhase("prepare") with HEAD^1 = merge-queue base and
# HEAD^2 = this ticket's branch), pick affected apps/web browser tests and package related tests (related_list) from this
# ticket's own change against BOSSMAN_MERGE_BASE rather than origin/main, so a ticket stacked behind a server, web or
# shared ticket does not repeat the tickets-ahead related or web-browser suites. Guards, ratchets, clean-merge checks,
# pkgs/typechecks, removed_pick, route_pick, non-browser whole_repo_tests, shell_tests, post-slot web_build and every
# fallback stay on $base (origin/main). Only narrow when BOSSMAN_MERGE_CHECK is set without BOSSMAN_PRE_REVIEW_CHECK,
# BASE was not explicitly set by the caller, BOSSMAN_MERGE_BASE is a valid 40- or 64-char hex SHA that resolves to HEAD^1,
# HEAD has a second parent (HEAD^2), and git diff against it succeeds; anything else falls back to $base.
# When this ticket's own queue_changed touches root config (package.json, pnpm-lock.yaml, pnpm-workspace.yaml,
# tsconfig*.json), related_changed falls back to $changed (origin/main) so dependency or compiler changes still run
# related tests over stacked changes ahead (matching web-browser-tests.mjs falling back to ALL on root config).
root_config_re='^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig[^/]*\.json)$'
queue_base="$base"
queue_changed="$changed"
queue_base_from_queue=0
if [ -n "${BOSSMAN_MERGE_CHECK:-}" ] && [ -z "${BOSSMAN_PRE_REVIEW_CHECK:-}" ] && [ -z "${BASE:-}" ] \
  && [[ "${BOSSMAN_MERGE_BASE:-}" =~ ^[0-9a-fA-F]{40}([0-9a-fA-F]{24})?$ ]]; then
  mb_commit="$(git rev-parse --verify -q "${BOSSMAN_MERGE_BASE}^{commit}" 2>/dev/null || true)"
  mb_p1="$(git rev-parse --verify -q 'HEAD^1^{commit}' 2>/dev/null || true)"
  mb_p2="$(git rev-parse --verify -q 'HEAD^2^{commit}' 2>/dev/null || true)"
  if [ -n "$mb_commit" ] && [ "$mb_p1" = "$mb_commit" ] && [ -n "$mb_p2" ] \
    && mb_changed="$(git diff --name-only "$mb_commit"...HEAD 2>/dev/null)"; then
    queue_base="$mb_commit"
    queue_changed="$mb_changed"
    queue_base_from_queue=1
  fi
fi
related_changed="$changed"
related_base_from_queue=0
if [ "$queue_base_from_queue" -eq 1 ] && ! grep -Eq "$root_config_re" <<<"$queue_changed"; then
  related_changed="$queue_changed"
  related_base_from_queue=1
fi

failed=0 skipped=0 partial=0
step_out=""

# Reuse (BOS-666): a pass is written to the slot log as a "quick-pass" line naming the git tree, the base commit and whether
# every related test ran (coverage=all) or a broad list was skipped (coverage=partial). A later hand run on a clean folder with
# the same tree and base reuses it instead of running again; any change to the files or to the base runs it again.
# A FORCE_RELATED run reuses only a coverage=all pass. The merge gate (BOSSMAN_MERGE_CHECK) never reuses, and
# CHECK_QUICK_RERUN=1 runs anyway. The slot log is shared and writable by every agent, so a reused pass is a convenience,
# not evidence: the merge gate's own run decides a merge.
slotlog=${CHECK_ALL_SLOT_LOG:-${CHECK_ALL_LOCK:-/tmp/bossman-check-all}.slotlog}
clean_tree() { [ -z "$(git status --porcelain 2>/dev/null)" ] && git rev-parse 'HEAD^{tree}' 2>/dev/null; }
tree="" base_commit=""
if [ "${CHECK_QUICK_PHASE:-}" != heavy ]; then
  tree=$(clean_tree) || tree=""
  base_commit=$(git rev-parse --verify -q "$base^{commit}") || base_commit=""
  [ -n "$base_commit" ] || tree=""
fi
quick_log() { # quick_log <event> <coverage>
  [ -n "$tree" ] || return 0
  printf '%s %s pid=%s kind=%s check=quick tree=%s base=%s coverage=%s folder=%s\n' "$(date -u +%FT%TZ)" "$1" "$$" \
    "$([ -n "${BOSSMAN_MERGE_CHECK:-}" ] && echo merge || echo hand)" "$tree" "$base_commit" "$2" "$PWD" >>"$slotlog" 2>/dev/null || true
}
if [ -n "$tree" ] && [ -z "${BOSSMAN_MERGE_CHECK:-}" ] && [ -z "${CHECK_QUICK_RERUN:-}" ] && [ -f "$slotlog" ]; then
  want=" coverage=(all|partial) "; [ -z "${CHECK_QUICK_FORCE_RELATED:-}" ] || want=" coverage=all "
  prev=$(grep -E "^[0-9TZ:-]+ quick-pass pid=[0-9]+ kind=[a-z]+ check=quick tree=$tree base=$base_commit$want" "$slotlog" 2>/dev/null | tail -n 1) || prev=""
  if [ -n "$prev" ]; then
    cov=${prev#* coverage=}; cov=${cov%% *}
    echo "PASS  reused: this exact tree ($tree) already passed check-quick against $base at ${prev%% *} (coverage=$cov); not running it again (CHECK_QUICK_RERUN=1 runs it anyway)"
    quick_log quick-reuse "$cov"
    echo "check-quick: all steps passed (the merge gate also runs the whole-repo tests of the packages you touched; high and critical tickets get the full check too)"
    return 0
  fi
fi

step() { # step <label> <command...>
  local label=$1 out rc=0 f pid began next took n naps=0 every; shift
  # BOS-2219: a step's output is held until it ends, so the server tests printed nothing for 14 to 16 minutes on a slow check
  # host, against the queue's 20-minute no-output limit (a slow run looked like a hang). While a step runs, a line every
  # CHECK_QUICK_PROGRESS_SECONDS (default 180) says it is still going, with the test files vitest has finished so far.
  # The command runs in the background with its output in a file, and this shell polls it with short sleeps it waits for:
  # a separate ticker process would outlive the step in its last sleep and keep the check slot's lock fd open.
  every="${CHECK_QUICK_PROGRESS_SECONDS:-180}"; [[ "$every" =~ ^[1-9][0-9]*$ ]] || every=180
  if ! f="$(mktemp 2>/dev/null)"; then out="$("$@" 2>&1)" || rc=$?
  else
    "$@" >"$f" 2>&1 </dev/null &
    pid=$! began=$SECONDS next=$every
    while kill -0 "$pid" 2>/dev/null; do
      # Quick steps (most of them) end within the first short naps; a long one is looked at once a second.
      if [ "$naps" -lt 20 ]; then naps=$((naps + 1)); sleep 0.1; else sleep 1; fi
      took=$((SECONDS - began))
      [ "$took" -ge "$next" ] || continue
      next=$((next + every))
      # vitest prints one " ✓ test/x.test.ts (n tests)" line per finished file (❯ or × when it failed, ↓ when skipped), with
      # an optional "|project| " tag on server runs split into vitest projects (BOSSMAN_TEST_SHARE_PROCESS=1).
      n=$(grep -cE '^ *(✓|×|❯|↓) (\|[^|]+\|[[:space:]]+)?[^ ]+\.(test|spec)\.' "$f" 2>/dev/null) || n=0
      echo "      $label: $([ "$took" -ge 60 ] && echo "$((took / 60))m" || echo "${took}s"), still running$([ "$n" -gt 0 ] && echo " ($n test files done)")"
    done
    wait "$pid" || rc=$?
    out="$(cat "$f")"; rm -f "$f"
  fi
  step_out="$out"
  # BOS-4296: a vitest step says how many test files it ran, in its own line just before PASS/FAIL (the runner's stage record
  # reads it into check_jobs, so a slower check shows whether it ran more files or slower ones). The count is vitest's own
  # "Test Files  N passed | M failed (T)" total T; a step that ran no vitest prints no line.
  n="$(printf '%s\n' "$out" | sed 's/\x1b\[[0-9;]*m//g' | grep -E '^ *Test Files ' | tail -n 1 | sed -n 's/.*(\([0-9][0-9]*\))[[:space:]]*$/\1/p')" || n=""
  [ -z "$n" ] || echo "check-quick: test files $n"
  step_rc=$rc
  if [ "$rc" -eq 0 ]; then echo "PASS  $label"; else echo "FAIL  $label (exit $rc)"; printf '%s\n' "$out" | tail -n 40 | sed 's/^/      /'; failed=1; fi
}
# BOS-4792: in a merge check, code that did not compile is not tested: the check fails anyway, and the tests held the slot 30+ min.
compile_stop=0 step_rc=0
test_step() { # test_step <label> <command...>: a step left out once a typecheck has failed in a merge check
  step_out=""
  if [ "$compile_stop" -eq 1 ]; then echo "SKIP  $1: a typecheck failed, so this merge check ends without it"; else step "$@"; fi
}
has() { grep -Eq "$1" <<<"$changed"; }

# BOS-1628: install_packages (retry on a machine fault, exit 75 plus the marker) is shared with check-all.sh.
# shellcheck source=scripts/install-packages.sh
. "$(dirname "${BASH_SOURCE[0]}")/install-packages.sh"
env_fault=0
# The list guards first (BOS-1727): four lists kept by hand (in-memory state notes, the owner's controls, wake classes, the screen
# inventory) failed 25 quick checks in 3 days, each only after 9 to 13 minutes. They run in the first minute, each only when a
# file it reads changed, and a failure names the file to edit and the line to add (scripts/check-guards.sh). Each still fails
# for a screen, control or wake reason changed without its record: only the order changed, nothing was loosened.
# Before review an author runs every guard at once with scripts/check-guards.sh all (BOS-3095): these list guards plus the
# test-lines ratchet and the R43/R60 wording lints, which this script runs later (the ratchet, and the wording test among the tests).
if [ "${CHECK_QUICK_PHASE:-}" != heavy ]; then
  # BOS-4158: a branch that moves the "Docs checked up to" line to a commit Release cannot use (no green push CI run, an
  # image not published for both architectures, or workflow files that differ from main's) is refused before it can merge.
  # It needs the network for GitHub and the registry; when they can't be read it says so and passes, so a flaky network
  # never blocks a code branch. Run only when this branch changed that line, so an ordinary code branch costs nothing.
  if has '^CHANGELOG\.md$' && scripts/docs-record-gate.sh record-line-changed "$base"; then
    step "guard: docs-checked commit can be released" scripts/docs-record-gate.sh check "$base"
  fi
  if has '^apps/server/src/|^scripts/check-in-memory-state'; then step "in-memory-state lint" node scripts/check-in-memory-state.mjs apps/server/src; fi
  g_wake=0 g_owner=0 g_screen=0 g_site=0
  # The full check that runs next (BOSSMAN_FULL_CHECK_NEXT) starts with these guards itself (check-all.sh), after its own install.
  [ -n "${BOSSMAN_FULL_CHECK_NEXT:-}" ] || {
  has '^apps/server/src/|^apps/server/test/wake-classes\.test\.ts$|^scripts/check-guards\.sh$' && g_wake=1
  # BOS-4539: the owner-controls test walks every .tsx under apps/web/src (App.tsx, hooks, a new folder), not only pages/ and
  # components/, and reads its scanner from the server's guard-scan.ts; a button added in any of them has to be on the list.
  has '^apps/web/src/.*\.tsx$|^apps/server/src/services/guard-scan\.ts$|^packages/shared/src/owner-controls\.ts$|^apps/server/test/owner-control-list\.test\.ts$|^scripts/check-guards\.sh$' && g_owner=1
  has '^apps/web/src/|^apps/web/test/screen-(inventory|scan)|^apps/web/test/live-signal-guard\.test\.ts$|^scripts/check-guards\.sh$' && g_screen=1
  # BOS-4539: the website's publish gate test reads the real README, docs/ install guides and the built site, so a guide fix that
  # empties a recorded placeholder line fails its ratchet as "stale" (BOS-4209 bounced at the merge check on it). No guide .md runs
  # a related test, and apps/site is not in the whole-repo package list, so nothing else picked it. About 3 s.
  has '^README\.md$|^docs/.*install.*\.md$|^apps/site/|^scripts/check-guards\.sh$' && g_site=1
  }
  if [ $((g_wake + g_owner + g_screen + g_site)) -gt 0 ] && [ ! -d node_modules ]; then
    # A fresh tree (the queued check job) has no packages yet; install them here, as the later install step would.
    before=$failed failed=0 irc=0
    iout="$(install_packages 2>&1)" || irc=$?
    if [ "$irc" -eq 0 ]; then echo "PASS  install packages (fresh tree, no node_modules)"
    else
      echo "FAIL  install packages (fresh tree, no node_modules) (exit $irc)"; printf '%s\n' "$iout" | tail -n 40 | sed 's/^/      /'; failed=1
      [ "$irc" -ne 75 ] || [ "$before" -ne 0 ] || env_fault=1
    fi
    install_failed=$failed failed=$((before | failed))
    install_tried=1 install_tried_failed=$install_failed
    [ "$install_failed" -eq 0 ] || { g_wake=0 g_owner=0 g_screen=0 g_site=0; echo "SKIP  list guards: the install failed"; }
  fi
  [ "$g_wake" -eq 0 ] || step "guard: wake classes (every wake reason has a class)" scripts/check-guards.sh wake-classes
  # BOS-2058: same trigger (any server source): every update wait has a rule, and no new file reads an update hold.
  [ "$g_wake" -eq 0 ] || step "guard: update waits (every wait has an end and words)" scripts/check-guards.sh update-waits
  # BOS-3390: same trigger: no run-usage query reads the agent's set account instead of the run's own.
  [ "$g_wake" -eq 0 ] || step "guard: served account (usage reads the run's account)" scripts/check-guards.sh served-account
  [ "$g_owner" -eq 0 ] || step "guard: owner controls (every button and field is listed)" scripts/check-guards.sh owner-controls
  [ "$g_screen" -eq 0 ] || step "guard: screen inventory (screen-inventory.txt is current)" scripts/check-guards.sh screen-inventory
  # BOS-3534 (DR-089): same trigger (any web source): pulse and working-now live marks stay inside LiveWorkMark and the CSS allowlist.
  [ "$g_screen" -eq 0 ] || step "guard: live signal (working-now pulse stays in LiveWorkMark)" scripts/check-guards.sh live-signal
  # BOS-4539: the website's publish gate over the real guides (see g_site above).
  [ "$g_site" -eq 0 ] || step "guard: commands gate (README, install guides and the built site; no stale recorded placeholder)" scripts/check-guards.sh commands-gate
fi

# Tests that find their source files by path (readFileSync, readdirSync) instead of importing them: vitest related can't
# see a change to those files, so only an entry here makes the test run for it (BOS-881). Add an entry when a test reads
# files by path; one line per test, its package and the path prefixes it reads:
#   "<package dir> <test file under that package> <path prefix> [<path prefix>...]"
#
# BOS-1732: the hand list that stood here (about 10 tests) is gone. At the merge gate every "whole-repo" test of each package
# the branch touches runs, found by what the test contains, so a new test of either kind is picked up with nothing to add:
#   - it reads repo files by path: a read call (readFileSync, readdirSync, ...) and a way to find the repo (import.meta.url,
#     __dirname, process.cwd(), or a read of a literal relative path, see below) in the same file: ratchets, inventories, lints;
#   - it renders the built app in a browser (apps/web only): the file uses real-page, playwright or chromium.
# Without that, main went red at our gate five times (BOS-1733) on tests that reach the code without importing it.
# A hand run does not run them (up to about 100 files); CHECK_QUICK_WHOLE_REPO=1 runs them anyway.
# BOS-4138: apps/site is not in the package list these loops use. Its one whole-repo test (the website's own publish gate)
# builds the site, so it runs only when a shared guide block changes, not on every site change beside the related tests.
whole_repo_read='readFileSync|readdirSync|readFile\(|readdir\(|statSync|existsSync|git ls-files'
# BOS-3360: vitest runs from the package folder, so a read of a literal relative path ("src", "./x", "../web/src") finds the repo
# too. The server's phone-approve-writers.test.ts (the decision-card writers guard) reads "src" that way and was never picked, so
# GitHub was the first to fail it, after approval (BOS-3245, BOS-3206). An absolute ("/proc/...") or built (`${p}.br`) path is
# not a repo read and stays out.
# shellcheck disable=SC2016  # the backtick is a literal quote character in the pattern
whole_repo_relread='(readFileSync|readdirSync|readFile|readdir|statSync|existsSync)\([[:space:]]*["'"'"'`](\.\.?/|[A-Za-z_])'
whole_repo_locate="import\\.meta\\.(url|dirname)|__dirname|process\\.cwd\\(\\)|$whole_repo_relread"
whole_repo_browser='real-page|playwright|chromium'
whole_repo_on() { [ -n "${BOSSMAN_MERGE_CHECK:-}" ] || [ -n "${CHECK_QUICK_WHOLE_REPO:-}" ]; }
# BOS-4207: queued pre-review checks set both BOSSMAN_MERGE_CHECK=1 and BOSSMAN_PRE_REVIEW_CHECK=1 (BOS-2977).
# Skip the blanket apps/web browser sweep on pre-review checks (unless CHECK_QUICK_WHOLE_REPO=1); real merge-gate
# checks and GitHub CI still run the full browser suite.
pre_review_skip_browser() { [ -n "${BOSSMAN_PRE_REVIEW_CHECK:-}" ] && [ -z "${CHECK_QUICK_WHOLE_REPO:-}" ]; }
# BOS-4597: the same for apps/server. Any server change ran every server whole-repo test (71 to 79 files), about 3.4 minutes
# and 30% of a pre-review check's slot time on 22 Dec; none of 17 pre-review failures in 31 hours came from it. The cost is per
# file (each one starts its own in-process Postgres and imports the server), so no subset of "cheap" files saves much.
# A pre-review check keeps only the files the change can be tied to; the merge check and GitHub CI run the whole set:
#   - the branch's own test files (added or changed);
#   - a test that reads another package the branch really changed (BOS-1789: owner-control-list.test.ts reads apps/web);
#   - a test that names a changed file outside the packages by path (BOS-2286: compose-memory-limits.test.ts).
# Known limit: a reason found only through a helper in test/ is missed (the server has none today); the merge check runs it.
pre_review_server_keep() { # pre_review_server_keep <files relative to apps/server>: the ones a pre-review check still runs
  local t p own
  own="$(related_files apps/server | { grep -E "$test_file_re" || true; })"
  for t in $1; do
    if [ -n "$own" ] && grep -qxF -- "$t" <<<"$own"; then echo "$t"; continue; fi
    for p in $(whole_repo_pkgs_in "apps/server/$t"); do
      [ "$p" != apps/server ] || continue
      if has "^$p/"; then echo "$t"; continue 2; fi
    done
    if [ -n "$wr_outside" ] && grep -qF -f <(printf '%s\n' "$wr_outside") "apps/server/$t" </dev/null 2>/dev/null; then echo "$t"; fi
  done
}
# BOS-1789: a whole-repo test also reads files of another package (the server's owner-control-list.test.ts reads apps/web, the
# runner tests read apps/runner/Dockerfile). Which packages a test reads is taken from the package paths its text names (and its
# helpers' text): "apps/web", "packages/shared", or the relative form "../../web/src". The gate then runs such a test when the
# branch changes that other package, not only its own. Known limit: a path built from pieces that never name the package is missed.
whole_repo_pkg_re='(apps|packages)/(launcher|runner|server|web|site|shared)([^A-Za-z0-9_-]|$)|\.\./(launcher|runner|server|web|site|shared)/'
whole_repo_pkgs_in() { # whole_repo_pkgs_in <file>...: the package dirs those files name by path, one per line
  { grep -ohE "$whole_repo_pkg_re" "$@" 2>/dev/null || true; } | sed -E 's#^(apps|packages)/([a-z]+).*#\1/\2#; s#^\.\./shared/#packages/shared#; s#^\.\./([a-z]+)/#apps/\1#' | sort -u
}
whole_repo_imports() { # whole_repo_imports <file> <helper>: the file imports the helper (relative, aliased, .js suffix, import() or require())
  local b
  b="$(basename "$2")"; b="${b%.*}"
  grep -qE "(from|import|require)[[:space:](]*[\"']([^\"']*[/#])?$b(\.(js|jsx|ts|tsx|mjs|mts))?[\"']" "$1" 2>/dev/null
}
whole_repo_closure() { # whole_repo_closure <file> <helper>...: the file and every helper it imports, directly or through other helpers
  local seen=" $1 " queue=$1 next f h
  shift
  while [ -n "$queue" ]; do
    next=""
    for f in $queue; do
      for h in "$@"; do
        case "$seen" in *" $h "*) continue ;; esac
        if whole_repo_imports "$f" "$h"; then seen="$seen$h "; next="$next $h"; fi
      done
    done
    queue=$next
  done
  echo "$seen"
}
# BOS-2286: a whole-repo test also runs when its text (or its helpers') names a changed file outside the packages by its repo
# path: web's check-worker-compose.test.ts reads "../../../deploy/check-worker/compose.yaml", and BOS-2161 changed that file
# with no web change, so the test did not run and GitHub failed on it. This is every changed file outside the five package
# folders (deploy/, docker-compose*.yml, docs/, scripts/, .github/ ...), one per line; a file inside a package already
# touches that package. Known limit: a path built from pieces ("deploy", file) never names the file and is missed.
wr_outside="$(grep -vE '^(apps/(launcher|runner|server|web)|packages/shared)/' <<<"$changed" || true)"
# BOS-4294 (BOS-4291 F1): the browser tests of apps/web (a file naming real-page, playwright or chromium) were 60 files on 30 Nov
# and 140 on 11 Dec, and every branch touching apps/web ran them all as whole-repo tests: that step went from 3.9 to 8.2 minutes.
# Now a browser test runs because apps/web is touched only when the change can reach it: it imports or renders a changed page,
# component or helper, names a changed file (styles.css), or mounts the whole app while a file under src/ changed
# (scripts/web-browser-tests.mjs has the rules). A change it cannot tie to files (root config, vite.config.ts, a setup file, shared
# code that is not source) runs them all, as before. A browser test that reads another package by path still runs when that
# package is touched. GitHub CI and the full check run every browser test. CHECK_QUICK_BROWSER_ALL=1 runs them all here too.
web_browser_narrow=0 web_browser_keep="" web_browser_why=""
web_browser_pick() { # sets web_browser_narrow (1 when only web_browser_keep may run on apps/web's own account), web_browser_keep and web_browser_why
  local out errf
  web_browser_narrow=0 web_browser_keep="" web_browser_why=""
  [ "${CHECK_QUICK_BROWSER_ALL:-}" != 1 ] || return 0
  [ -f scripts/web-browser-tests.mjs ] || return 0
  # The script's reasons (one line per test: "test/x.test.ts: imports a changed file ...", or "ALL: <why>") go to stderr: keep them
  # for the log (web_browser_info) instead of throwing them away.
  errf="$(mktemp 2>/dev/null)" || errf=/dev/null
  # shellcheck disable=SC2086  # one argument per file; paths have no spaces
  out="$(WEB_BROWSER_TESTS_EXPLAIN=1 WEB_SHARED_NAMES="${queue_shared_names:-}" node scripts/web-browser-tests.mjs $queue_changed 2>"$errf")" || { rm -f "$errf"; return 0; }
  [ "$errf" = /dev/null ] || { web_browser_why="$(cat "$errf" 2>/dev/null || true)"; rm -f "$errf"; }
  [ "$out" != ALL ] || return 0
  web_browser_narrow=1 web_browser_keep="$out"
}
web_browser_info() { # web_browser_info <files>: say how many of apps/web's browser tests the narrowing left out of this run, and why each ran
  local total ran first base_note=""
  web_browser_pick
  [ "$queue_base_from_queue" -eq 0 ] || base_note=" against merge-queue base ${queue_base:0:12}"
  if [ "$web_browser_narrow" -ne 1 ]; then
    # nothing narrowed: say why, when the script said (CHECK_QUICK_BROWSER_ALL=1 says nothing: the owner asked for them all)
    if [ -n "$web_browser_why" ]; then
      first="${web_browser_why%%$'\n'*}"
      echo "INFO  browser tests (apps/web): all of them run, because ${first#ALL: }${base_note} (BOS-4294)"
    fi
    return 0
  fi
  total="$(find apps/web -name node_modules -prune -o -type f \( -name '*.test.ts' -o -name '*.test.tsx' \) -exec grep -lE "$whole_repo_browser" {} + | grep -c . || true)"
  # shellcheck disable=SC2086  # one argument per file; paths have no spaces
  ran="$( (cd apps/web && grep -lE "$whole_repo_browser" $1 2>/dev/null) | grep -c . || true)"
  echo "INFO  browser tests (apps/web): $ran of $total run${base_note}; the change cannot reach the other $((total - ran)) (GitHub CI and the full check run them all; CHECK_QUICK_BROWSER_ALL=1 runs them here too; BOS-4294)"
  # which ones the pick chose, and why (at most 60 lines; the rest are counted)
  if [ -n "$web_browser_why" ]; then
    echo "INFO  browser tests (apps/web) the change can reach, and why:"
    sed -n '1,60s/^/INFO    /p' <<<"$web_browser_why"
    [ "$(grep -c . <<<"$web_browser_why")" -le 60 ] || echo "INFO    ... and $(( $(grep -c . <<<"$web_browser_why") - 60 )) more"
  fi
}
whole_repo_tests() { # whole_repo_tests <package dir> [<touched dir>...]: its whole-repo test files to run, relative to the package, sorted
  # A test runs when its package is touched, when a package it reads is, or when it names a changed file in $wr_outside.
  local d=$1 all cands helpers new f t h reads p want out="" closure
  shift
  local touched=("$@")
  all="$(find "$d" -name node_modules -prune -o -type f \( -name '*.test.ts' -o -name '*.test.tsx' \) -print 2>/dev/null)" || all=""
  [ -n "$all" ] || return 0
  # A test may read through a helper in its test folder, at any depth (screen-inventory.test.ts imports screen-scan.ts): the helper
  # counts too, and so does a helper that only imports a reading helper, until no new one turns up.
  cands="$(find "$d/test" -name node_modules -prune -o -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.mts' -o -name '*.js' -o -name '*.mjs' \) ! -name '*.test.*' -print 2>/dev/null)" || cands=""
  # BOS-4007: no helper files at all leaves $cands empty, and grep with no file reads stdin: in a terminal (a PTY) that never ends.
  # So the call is skipped on an empty list, and stdin is /dev/null in case a list turns up empty some other way.
  helpers=""
  # shellcheck disable=SC2086  # one argument per file; paths have no spaces
  [ -z "$cands" ] || helpers=" $({ grep -lE "$whole_repo_read" $cands </dev/null 2>/dev/null || true; } | { xargs -r grep -lE "$whole_repo_locate" 2>/dev/null || true; } | tr '\n' ' ')"
  while :; do
    new=""
    for f in $cands; do
      case "$helpers" in *" $f "*) continue ;; esac
      for h in $helpers; do
        if whole_repo_imports "$f" "$h"; then new="$new $f"; break; fi
      done
    done
    [ -n "$new" ] || break
    helpers="$helpers$new "
  done
  # shellcheck disable=SC2086
  want="$({
    { grep -lE "$whole_repo_read" $all </dev/null 2>/dev/null || true; } | xargs -r grep -lE "$whole_repo_locate" 2>/dev/null || true
    for t in $all; do
      for h in $helpers; do
        if whole_repo_imports "$t" "$h"; then echo "$t"; break; fi
      done
    done
    [ "$d" != apps/web ] || grep -lE "$whole_repo_browser" $all </dev/null 2>/dev/null || true
  } | sort -u)"
  web_browser_narrow=0
  [ "$d" != apps/web ] || web_browser_pick
  for t in $want; do
    # shellcheck disable=SC2086  # one argument per file; paths have no spaces
    closure="$(whole_repo_closure "$t" $helpers)"
    # shellcheck disable=SC2086
    reads="$d $(whole_repo_pkgs_in $closure)"
    for p in $reads; do
      case " ${touched[*]-} " in
        *" $p "*)
          # BOS-4294: apps/web touched is no reason for a browser test the change cannot reach; another package it reads still is.
          if [ "$p" = "$d" ] && [ "$web_browser_narrow" -eq 1 ] && grep -qE "$whole_repo_browser" "$t" && ! grep -qxF -- "${t#"$d"/}" <<<"$web_browser_keep"; then continue; fi
          out="$out$t"$'\n'
          continue 2
          ;;
      esac
    done
    # shellcheck disable=SC2086
    if [ -n "$wr_outside" ] && [ -n "$closure" ] && grep -qF -f <(printf '%s\n' "$wr_outside") $closure </dev/null 2>/dev/null; then out="$out$t"$'\n'; fi
  done
  printf '%s' "$out" | sed "s#^$d/##"
  return 0
}

# The changed-file status list, for a step that needs to know which kind of change a path is (BOS-4138: a guide's shared
# block, a doc). It is the same diff as $changed, with git's status letter (A, M, D, R...).
changed_status() { git diff --name-status "$base"...HEAD; }

# Packages with changed files; a change to the root config (lockfile, tsconfig, package.json) or to shared code touches all of them.
pkgs=()
for d in apps/launcher apps/runner apps/server apps/web packages/shared; do
  has "^$d/" && pkgs+=("$d")
done
if has "$root_config_re" || has '^packages/shared/'; then
  pkgs=(apps/launcher apps/runner apps/server apps/web packages/shared)
fi

  if [ "${CHECK_QUICK_PHASE:-}" != heavy ]; then
  # The merge gate renumbers a branch's new migration when migration bookkeeping is the only clash (BOS-690, DR-037), so
  # this step accepts that case the same way, using the same function (scripts/rebase-migrations.mjs). Real clashes still fail.
  # It notes the rebuilt tree in $rebuilt_tree_file, and the migration lint then runs on that tree.
  rebuilt_tree_file="$(mktemp)"; lint_dir=""
  # shellcheck disable=SC2317  # called through step below
  merge_clean() {
    local mout mrc=0 rout rrc=0
    mout="$(git merge-tree --write-tree "$base" HEAD 2>&1)" || mrc=$?
    if [ "$mrc" -ne 0 ] && [ "$mrc" -ne 1 ]; then printf '%s\n' "$mout"; return "$mrc"; fi
    # BOS-3007: keep the clean merge's tree for the test-lines ratchet (this runs in step's background shell, so in a file).
    [ "$mrc" -ne 0 ] || printf '%s\n' "${mout%%$'\n'*}" >"$rebuilt_tree_file.merged"
    if [ "$mrc" -eq 0 ] && ! has '^apps/server/drizzle/'; then return 0; fi
    # rebase-migrations.mjs loads tsx from the runner's packages, which a fresh tree (the queued check job) does not have yet
    # (BOS-1258). Install first, here in the light phase so it never holds a check slot; the later install step then sees
    # node_modules and skips. If the install fails, say so: that is not a migration clash.
    if [ ! -d node_modules ]; then
      echo "installing packages first: the migration renumber check needs them (fresh tree, no node_modules)"
      if ! pnpm install --frozen-lockfile --prefer-offline >"$rebuilt_tree_file.install" 2>&1; then
        tail -n 20 "$rebuilt_tree_file.install"
        echo "cannot tell whether the migration clash can be renumbered: the package install failed (not a clash; fix the install and run again)"
        return 1
      fi
    fi
    rout="$(node scripts/rebase-migrations.mjs HEAD "$base" 2>&1)" || rrc=$?
    if [ "$rrc" -eq 0 ] && [[ "$rout" == *"rebuilt tree: "* ]]; then
      printf '%s\n' "$rout" | sed -n 's/^rebuilt tree: //p' >"$rebuilt_tree_file"
      printf '%s\n' "$rout" | sed -n 's/^\([0-9][0-9]*\)_\([^ ]*\) -> \([0-9][0-9]*\)_.*$/migration \1 (\2) will be renumbered to \3 by the merge gate; do not renumber it by hand/p' >"$rebuilt_tree_file.notes"
      return 0
    fi
    # Nothing to renumber: a clean merge stays clean; a conflict stays a conflict, with the refusal reason when there is one.
    [ "$mrc" -eq 0 ] && return 0
    printf '%s\n' "$mout"
    [ "$rrc" -ne 0 ] && printf 'the merge gate cannot renumber it either: %s\n' "$rout"
    return 1
  }
  step "merge with $base is clean" merge_clean
  # step hides the output of a pass, so the renumbering notes were kept aside: show them.
  [ -s "$rebuilt_tree_file.notes" ] && sed 's/^/      /' "$rebuilt_tree_file.notes"
  rm -f "$rebuilt_tree_file.notes"
  merged_tree=""
  [ ! -s "$rebuilt_tree_file.merged" ] || merged_tree="$(tr -d '[:space:]' <"$rebuilt_tree_file.merged")"
  rm -f "$rebuilt_tree_file.merged"
  if [ -s "$rebuilt_tree_file" ]; then
    # The renumbered tree is the one the gate will build, so the ratchet reads that one too.
    merged_tree="$(tr -d '[:space:]' <"$rebuilt_tree_file")"
    tree_id="$(tr -d '[:space:]' <"$rebuilt_tree_file")"
    lint_dir="$(mktemp -d)"
    git archive "$tree_id" apps/server/drizzle | tar -x -C "$lint_dir" && lint_dir="$lint_dir/apps/server/drizzle"
  fi
  rm -f "$rebuilt_tree_file"
  if has '^apps/server/drizzle/|^scripts/lint-migrations'; then
    if [ -n "$lint_dir" ] && [ -d "$lint_dir" ]; then step "migration lint (on the tree the gate will build)" node scripts/lint-migrations.mjs "$lint_dir"; rm -rf "$lint_dir"
    else step "migration lint" node scripts/lint-migrations.mjs; fi
  fi
  # BOS-979: a hand run's early warning for the secret rules (it has no owner's list). Convenience only: the merge line's
  # scan is the runner's own installed copy, run before this script starts, and it does not depend on this step.
  if [ -f scripts/scan-added-lines.mjs ]; then
    step "secrets scan" node scripts/scan-added-lines.mjs "$base"
  fi
  # BOS-1549: two guides in docs/ must not share a number, counting pages main added since this branch left it. Runs on
  # every branch (it takes well under a second), since a clash can come from main even when the branch touched no doc.
  step "docs numbers are unique" node scripts/check-doc-numbers.mjs "$base"
  # BOS-4138: a copyable command in README, an install guide or a site guide must work as pasted. This builds the site and
  # reads the pages the branch changed, on the branch and at the merge base, and fails only a placeholder or dead address the
  # branch ADDED: main's pending guide placeholders (BOS-4137/4209 fix those) are not the branch's fault. So a guide page or
  # shared block runs no related test yet is still checked. Offline; the whole site, every address and release file, is checked
  # by the site tests and publish-site.sh before a publish.
  if has '^README\.md$|^docs/.*install.*\.md$|^apps/site/'; then
    gate_base="" gatedir=""
    if gate_base="$(git merge-base "$base" HEAD 2>/dev/null)" && [ -n "$gate_base" ]; then
      gatedir="$(mktemp -d 2>/dev/null)" || gatedir=""
      # Archive only what the gate reads (the site, its guides, the install docs and the changelog the build reads), not the
      # whole repo, and clean the folder on failure or if the check is interrupted, so a killed run leaves no temp copy behind.
      # The signal traps exit after cleaning (INT 130, TERM/HUP 143), as scripts/squeeze-test.sh does: without the exit a signal
      # would be swallowed and the rest of check-quick.sh would keep running. EXIT alone does not, so it is separate.
      if [ -n "$gatedir" ]; then
        # shellcheck disable=SC2064  # expand gatedir now: it names this run's own folder
        trap "rm -rf '$gatedir'" EXIT
        # shellcheck disable=SC2064
        trap "rm -rf '$gatedir'; exit 130" INT
        # shellcheck disable=SC2064
        trap "rm -rf '$gatedir'; exit 143" TERM HUP
        # BOS-4438: the site build reads the shared sentences (packages/shared/src/permission-words.mjs). The folder, not the
        # file, is archived: git archive fails on a path the base lacks, and a base from before that file must still build.
        if ! git archive "$gate_base" apps/site docs README.md CHANGELOG.md packages/shared/src 2>/dev/null | tar -x -C "$gatedir" 2>/dev/null; then
          rm -rf "$gatedir"; gatedir=""; trap - EXIT INT TERM HUP
        fi
      fi
    fi
    step "install commands have no placeholder" env GATE_BASE="$gatedir" node apps/site/scripts/commands.mjs "--changed=$(changed_status)"
    if [ -n "$gatedir" ]; then rm -rf "$gatedir"; trap - EXIT INT TERM HUP; fi
  fi
  # BOS-2732: the branch must not add proof files (core dumps, logs, scratch folders, screenshots and recordings outside docs/
  # and the shipped image folders). Files main already has are never flagged. Runs on every branch; it reads only added paths.
  step "no added proof files" node scripts/check-proof-files.mjs "$base"
  # BOS-1894: a secret file docker-compose.yml names must be created in step 3 of docs/00 (compose refuses to start without it).
  if has '^docker-compose\.yml$|^docs/00-first-time-install\.md$|^scripts/check-compose-secrets-docs'; then step "compose secrets are in the install guide" node scripts/check-compose-secrets-docs.mjs; fi
  # The in-memory-state lint (BOS-460, 492, 516, 702) now runs with the other list guards, first (BOS-1727).
  # BOS-1728: the ratchet for bare sleeps, elapsed-time limits, fresh Date.now() sums and fixed-length reads in test files (CLAUDE.md "Writing tests").
  # BOS-2794: a fifth shape, hidden stderr, and *.test.sh files are scanned too.
  if has '(^|/)test/|\.(test|spec)\.(ts|tsx|mjs|js)$|\.test\.sh$|^scripts/(check-test-lines|test-lines-baseline)'; then
    tl_before=$failed failed=0
    step "test-lines ratchet" node scripts/check-test-lines.mjs
    # BOS-3007: GitHub tests the branch merged with main. A branch that lowered a file's baseline while main added hits to the
    # same file merges cleanly as text but is over the baseline once merged (BOS-2890: 18 against 12), so the ratchet also reads
    # the merge step's tree. Only when the branch alone passed (a failure there is the branch's own), the merge was clean (a
    # conflict already failed above), and the merge differs from the branch (a branch up to date with main has nothing to add).
    if [ "$failed" -eq 0 ] && [ -n "$merged_tree" ] && [ "$merged_tree" != "$(git rev-parse 'HEAD^{tree}' 2>/dev/null)" ]; then
      t0=$(date +%s%N)
      step "test-lines ratchet (on your branch merged with $base)" node scripts/check-test-lines.mjs --tree "$merged_tree" --merged-with "$base"
      echo "      the merged-tree ratchet took $(( ($(date +%s%N) - t0) / 1000000 )) ms"
    fi
    failed=$((tl_before | failed))
  fi
  # BOS-4539: the test-clock guard (scripts/check-test-clock.mjs, BOS-3564) was only in check-guards.sh and the full check, so a
  # new test with a literal date near today passed here and bounced at the merge check (BOS-4342; BOS-4381 the same on main). It
  # scans every test file in about 0.3 s with plain node. Only a hit in a file THIS branch changed fails the step: one already on
  # main is main's fault (the full check and CI report it), not a branch's. A passing day adds no hit (BOS-4896), so what passes
  # here can't fail the same scan on main later.
  # shellcheck disable=SC2317  # called through step below
  test_clock_changed() {
    local hits mine f
    hits="$(node scripts/check-test-clock.mjs --list)" || return 1
    [ -n "$hits" ] || return 0
    mine=""
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      grep -qxF -- "${f%%:*}" <<<"$changed" && mine="$mine$f"$'\n'
    done <<<"$hits"
    if [ -n "$mine" ]; then
      printf '%s' "$mine" | sed 's/^/the literal date is today or still to come and the test reads the real clock: /'
      echo "Make the date relative to now (a server test imports daysFromToday from apps/server/test/helpers/today.ts) or pin the clock (vi.useFakeTimers + vi.setSystemTime); for a date that means never, use 2099-01-01; if the date cannot reach the clock, put test-clock-ok: <why> on its line or above it. Run it alone: scripts/check-guards.sh test-clock"
      return 1
    fi
    return 0 # (a step hides the output of a pass, so main's own hits are not printed here; check-guards.sh test-clock lists them)
  }
  if has '(^|/)test/|\.(test|spec)\.(ts|tsx|mjs|js)$|^scripts/check-test-clock' && [ -z "${BOSSMAN_FULL_CHECK_NEXT:-}" ] && [ -f scripts/check-test-clock.mjs ]; then
    step "guard: test clock (no new literal date still to come in a test)" test_clock_changed
  fi
# BOS-4867: a change to a file outside apps/ and packages/ (e.g. .github/workflows/ci.yml) can break a script test that
# reads it, but the script tests ran only when a scripts/*.mjs changed, so GitHub main failed on ci-no-bail.test.mjs first.
# When no script changed, run only the scripts/*.test.mjs files that name a changed file outside apps/ and packages/ by its
# repo path on a code line (the rule whole-repo package tests and shell tests follow). A ci.yml change picks
# ci-no-bail.test.mjs (well under a second); all 26 script test files took 38 s on the company runner, so the rest stay out.
# BOS-5000: also pick the script tests whose repo reads that rule cannot name: check-threads.test.mjs (any vitest.config.*
# or apps/*/package.json / packages/*/package.json), check-move-guide-port.test.mjs (docs/21-move-to-new-host.md, also
# written whole in that test), media-facts.test.mjs (docs/promo/boss-man-promo.mp4, written whole in that test) and
# screenshot.test.mjs (scripts/fixtures/*.json).
script_tests_for_changes() { # prints the scripts/*.test.mjs files to run, one per line (repo paths)
  local t code outside picked="" extra
  outside="$(grep -vE '^(apps|packages)/' <<<"$changed" || true)"
  if [ -n "$outside" ]; then
    for t in scripts/*.test.mjs; do
      [ -f "$t" ] || continue
      # Code lines only: a line whose first non-space characters start a JS comment (//, /* or * in a block comment) does not
      # count; a trailing comment after code still does, which can only pick a test too many.
      code="$(grep -vE '^[[:space:]]*(//|/\*|\*)' "$t" 2>/dev/null || true)"
      if [ -n "$code" ] && grep -qF -f <(printf '%s\n' "$outside") <<<"$code" 2>/dev/null; then picked="$picked$t"$'\n'; fi
    done
  fi
  extra=""
  if grep -Eq '(^|/)vitest\.config\.[cm]?[jt]s$|^(apps|packages)/[^/]+/package\.json$' <<<"$changed"; then
    extra="$extra scripts/check-threads.test.mjs"
  fi
  if grep -qxF 'docs/21-move-to-new-host.md' <<<"$changed"; then
    extra="$extra scripts/check-move-guide-port.test.mjs"
  fi
  if grep -Eq '^scripts/fixtures/[^/]+\.json$' <<<"$changed"; then
    extra="$extra scripts/screenshot.test.mjs"
  fi
  # shellcheck disable=SC2086  # one argument per file; script test paths have no spaces
  for t in $extra; do
    [ -f "$t" ] || continue
    grep -qxF "$t" <<<"$picked" || picked="$picked$t"$'\n'
  done
  { printf '%s' "$picked" | grep . || true; } | sort -u
}
if has '^scripts/.*\.mjs$'; then step "script tests" node --test scripts/*.test.mjs
else
  script_tests="$(script_tests_for_changes)"
  if [ -n "$script_tests" ]; then
    # shellcheck disable=SC2086  # one argument per file; script test paths have no spaces
    step "script tests ($(grep -c . <<<"$script_tests"): $(tr '\n' ' ' <<<"$script_tests" | sed 's/ $//'))" node --test $script_tests
  fi
fi
  # Compose files and CI workflows (BOS-1036): validated by the Docker CLI's compose plugin (no daemon, no socket) and actionlint.
  # A runner image built before they were added has neither tool: that is a SKIP naming the fix, not a failure.
  if has '^docker-compose[^/]*\.yml$|^deploy/.*\.ya?ml$|^\.github/workflows/|^scripts/check-compose\.sh$'; then
    rc=0; out="$(scripts/check-compose.sh 2>&1)" || rc=$?
    if [ "$rc" -eq 3 ]; then echo "SKIP  compose and workflow validation: ${out##*check-compose: } (a runner image from before BOS-1036; Build and update runners installs them)"
    elif [ "$rc" -eq 0 ]; then echo "PASS  compose files and CI workflows"
    else echo "FAIL  compose files and CI workflows (exit $rc)"; printf '%s\n' "$out" | tail -n 40 | sed 's/^/      /'; failed=1; fi
  fi
fi

# Related test files of a package: source or test files changed in it (vitest follows imports); an apps/site change runs its whole small suite.
related_files_in() { # related_files_in <dir> <changed file list>
  grep -E "^$1/.*\.(ts|tsx)$" <<<"$2" | grep -v '\.d\.ts$' | while IFS= read -r f; do [ -f "$f" ] && echo "${f#"$1"/}"; done || true
}
related_files() { # related_files <dir>
  related_files_in "$1" "$related_changed"
}
# BOS-2334: a change to shared code also runs the tests of the other packages that use what it changed. related_files above
# passes a package only its own changed files, so BOS-2327's change to packages/shared/src/owner-controls.ts never reached
# apps/server/test/owner-screens.test.ts (it imports src/services/owner-screens.ts, which uses OWNER_TABS from
# @boss-man/shared), and GitHub was the first to fail on it. Passing the shared file itself to the server's `vitest related`
# does not work: @boss-man/shared is one barrel (src/index.ts, export * of every file), so every test that reaches the
# barrel (most of the server, through app.ts) counts as related to any shared file: the whole suite on every shared change.
# So the tests are picked by the names the change exports:
#   1. the changed shared files (not tests, not index.ts, which only re-exports), and every shared file that imports one of
#      them, until no new one turns up;
#   2. the value names they export (function, const, let, class, enum, export { ... }); types are left out: the typecheck of
#      every package, which runs on any shared change, catches those;
#   3. in launcher, runner, server and web, the files that import @boss-man/shared and use one of those names as a word;
#   4. the test files among them, and the test files that import one of the others directly (by file name, as whole_repo_imports),
#      unless that file is a hub, imported by more than CHECK_QUICK_HUB_TESTS (default 50) test files.
# Known limit: a test that reaches the user only through a hub (test -> app.ts -> ... -> user, or a hub that uses the name
# itself) is not picked; those are what made the plain related run the whole suite. The full check (high and critical) and
# GitHub (the rest) still run them.
# A short name (plan, rank) picks extra tests: too many is safe, too few is the risk.
test_file_re='\.(test|spec)\.(ts|tsx|mts)$'
shared_names_for() { # shared_names_for <changed file list>: pipe-separated value names exported by changed shared source files (and shared files importing them)
  local src seen=" " queue="" all next f q
  src="$(grep -E '^packages/shared/src/.*\.(ts|tsx)$' <<<"$1" | grep -vE "$test_file_re|\.d\.ts$|^packages/shared/src/index\.ts$" || true)"
  [ -n "$src" ] || return 0
  for f in $src; do [ ! -f "$f" ] || { seen="$seen$f "; queue="$queue $f"; }; done
  [ -n "$queue" ] || return 0
  all="$(find packages/shared/src -type f \( -name '*.ts' -o -name '*.tsx' \) ! -name '*.test.*' ! -name '*.d.ts' ! -name index.ts -print 2>/dev/null | sort)" || all=""
  while [ -n "$queue" ]; do
    next=""
    for f in $all; do
      case "$seen" in *" $f "*) continue ;; esac
      for q in $queue; do
        if whole_repo_imports "$f" "$q"; then seen="$seen$f "; next="$next $f"; break; fi
      done
    done
    queue=$next
  done
  # shellcheck disable=SC2086  # one argument per file; paths have no spaces
  {
    sed -nE 's/^export +(declare +)?(async +)?(function\*?|const|let|var|class|abstract +class|enum|const +enum) +([A-Za-z_][A-Za-z0-9_]*).*/\4/p' $seen
    sed -nE 's/^export +\{([^}]*)\}.*/\1/p' $seen | tr ',' '\n' | sed -E 's/^[[:space:]]*(type[[:space:]]+)?//; s/.*[[:space:]]as[[:space:]]+//; s/[[:space:]]*$//'
  } 2>/dev/null | grep -E '^[A-Za-z_][A-Za-z0-9_]*$' | sort -u | tr '\n' '|' | sed 's/|$//' || true
}
related_shared_names="$(shared_names_for "$related_changed")"
queue_shared_names="$related_shared_names"
if [ "$queue_base_from_queue" -eq 1 ] && [ "$related_base_from_queue" -eq 0 ]; then
  queue_shared_names="$(shared_names_for "$queue_changed")"
fi
shared_consumer_tests_for() { # shared_consumer_tests_for <package dir> <pipe-separated shared names>: its test files that use what the shared change exports, relative to it
  local d=$1 names=$2 users mods tests="" all m b hits
  [ -n "$names" ] || return 0
  case "$d" in apps/launcher | apps/runner | apps/server | apps/web) ;; *) return 0 ;; esac
  users="$({ grep -rlE --include='*.ts' --include='*.tsx' --include='*.mts' "[\"']@boss-man/shared(/[^\"']*)?[\"']" "$d/src" "$d/test" 2>/dev/null || true; } \
    | { xargs -r grep -lwE "($names)" 2>/dev/null || true; })"
  [ -n "$users" ] || return 0
  tests="$(grep -E "$test_file_re" <<<"$users" || true)"
  mods="$(grep -vE "$test_file_re" <<<"$users" || true)"
  if [ -n "$mods" ]; then
    all="$(find "$d/src" "$d/test" -type f \( -name '*.test.ts' -o -name '*.test.tsx' -o -name '*.test.mts' -o -name '*.spec.ts' -o -name '*.spec.tsx' \) -print 2>/dev/null || true)"
    for m in $mods; do
      b="$(basename "$m")"; b="${b%.*}"; b="${b//./\\.}"
      # The import pattern of whole_repo_imports.
      hits="$({ xargs -r grep -lE "(from|import|require)[[:space:](]*[\"']([^\"']*[/#])?$b(\.(js|jsx|ts|tsx|mjs|mts))?[\"']" 2>/dev/null || true; } <<<"$all")"
      # A hub (the server's app.ts, mcp.ts and db/schema.ts, web's api.ts: each imported by 115 to 330 tests on 23 Nov, where
      # every other file has at most 37) is the known limit above: its tests are not picked through it, or a change to
      # risk.ts picked 362 server tests and 129 web tests (BOS-2334 measurements).
      [ "$(grep -c . <<<"$hits")" -gt "${CHECK_QUICK_HUB_TESTS:-50}" ] || tests="$tests"$'\n'"$hits"
    done
  fi
  { grep . <<<"$tests" || true; } | sed "s#^$d/##" | sort -u
}
shared_consumer_tests() { # shared_consumer_tests <package dir>
  shared_consumer_tests_for "$1" "$related_shared_names"
}
# The related-test list of a package: its own changed files (vitest follows their imports) and the tests above. A test file
# passed to vitest related runs itself, so this stays one run per package.
related_list() { # related_list <dir>
  { related_files "$1"; shared_consumer_tests "$1"; } | { grep . || true; } | sort -u
}
broad() { # broad <files> <package dir>: too many files, or ones that most of the suite imports
  # The merge gate runs this script as its check (BOSSMAN_MERGE_CHECK=1): it must never skip tests, or merges go in untested.
  # BOS-2977: the runner sets BOSSMAN_MERGE_CHECK on every queued check; a pre-review one also has BOSSMAN_PRE_REVIEW_CHECK=1
  # and skips like a hand run, since its pass never stands in for the merge job, which runs them (with 90 minutes, not 30).
  [ -z "${CHECK_QUICK_FORCE_RELATED:-}" ] || return 1
  [ -z "${BOSSMAN_MERGE_CHECK:-}" ] || [ -n "${BOSSMAN_PRE_REVIEW_CHECK:-}" ] || return 1
  [ "$(grep -c . <<<"$1")" -gt "${CHECK_QUICK_BROAD_FILES:-15}" ] || grep -Eq '(^|/)(app|main|mcp)\.ts$' <<<"$1" && return 0
  # BOS-3145: `vitest related` follows imports, so a short list can still run most of the suite: db/schema.ts reaches 587 of
  # the server's 655 test files, and nearly any service app.ts imports reaches 350 or more (13 to 21 minutes on a check
  # worker). Five pre-review checks of 2 to 9 files ran out of their 30 minutes in one day that way. So count what the list
  # really reaches. The script reads the package's import graph in about 0.1 s; if it fails the count is empty and the list
  # is judged as before.
  local n
  # shellcheck disable=SC2086  # one argument per file; paths have no spaces
  n="$(node scripts/related-tests-count.mjs "$2" $1 2>/dev/null)" || n=""
  [[ "$n" =~ ^[0-9]+$ ]] && [ "$n" -gt "${CHECK_QUICK_BROAD_TESTS:-100}" ]
}
near_tests() { # near_tests <files> <package dir>: what a broad list runs instead; prints "<count before the cap>" then the files
  # shellcheck disable=SC2086  # one argument per file; paths have no spaces
  node scripts/related-tests-count.mjs --near "$2" $1 2>/dev/null || true
}

# BOS-2386: tests in any package that still name a string the branch removed or renamed. BOS-2326 renamed the Ctrl+K box
# (aria-label "Search tickets, wiki and chats") and apps/web/test/keyboard-shortcuts.test.tsx, which imports neither changed
# file, still looked for the old name: only the merge found it. So:
#   1. the string literals ("...", '...', `...` with no ${}) and one-line JSX text (>...<) on the lines the diff removes,
#      of JS/TS source (not tests: shell and YAML quoting is mostly code), minus the ones the diff adds back (a line edited
#      around a kept string); at least CHECK_QUICK_REMOVED_MIN (default 8) characters with a letter, and a space, / or → in
#      it unless it has 12 or more (a label or path, not a key like "typecheck"); no import paths, no code (&&, ||, =>);
#   2. one grep -F of those over every tracked test file of every package (an untouched package too);
#   3. a string found in more than CHECK_QUICK_REMOVED_COMMON (default 10) test files is too common to mean anything: left out,
#      and the log says so; a test already in its package's related list is left out (it runs anyway);
#   4. at most CHECK_QUICK_REMOVED_MAX (default 15) files, the ones naming the most removed strings first; the log says when
#      the cap cut some. They run in the slot, one named vitest run per package, on a hand run and at the gate alike.
# Known limits: a string the test builds from pieces, a regex in the test (/Search tickets/), and an added label a test says
# must not exist (BOS-2327 added Notifications to the Settings tabs: BOS-2334's shared-name pick covers that one).
removed_test_pkgs="apps/launcher apps/runner apps/server apps/web apps/site packages/shared"
removed_lits() { # removed_lits: the string literals and JSX text in the code lines on stdin, one per line
  local min="${CHECK_QUICK_REMOVED_MIN:-8}"
  [[ "$min" =~ ^[1-9][0-9]?$ ]] || min=8
  { grep -oE "\"[^\"\\\\]{$min,200}\"|'[^'\\\\]{$min,200}'|\`[^\`\\\\\$]{$min,200}\`|>[^<>{}\"'\`]{$min,200}<" || true; } \
    | sed -E 's/^.(.*).$/\1/; s/^[[:space:]]+//; s/[[:space:]]+$//' \
    | { grep -E '[A-Za-z]' || true; } | { grep -vE '^(\.\.?/|@|node:|#!)|&&|\|\||=>' || true; } \
    | awk -v n="$min" 'length($0) >= n && (/[[:space:]\/→]/ || length($0) >= 12)' | sort -u
}
removed_pick() { # sets removed_tests ("<file>\t<string>" per line, repo paths) and removed_notes (lines for the log)
  local diff gone kept tests hits common grouped skip d rel total
  removed_tests="" removed_notes=""
  diff="$(git diff -U0 --no-color --no-ext-diff "$base"...HEAD -- . ':(exclude)pnpm-lock.yaml' ':(exclude)apps/server/drizzle' 2>/dev/null \
    | awk '/^diff --git /{ f = $3; sub(/^a\//, "", f); hunk = 0; skip = (f ~ /(^|\/)test\// || f ~ /\.(test|spec)\.[a-z]+$/ || f !~ /\.(ts|tsx|mts|js|jsx|mjs)$/); next }
      /^@@/ { hunk = 1; next }
      !hunk || skip { next }
      /^[-+]/ { print }')" || diff=""
  [ -n "$diff" ] || return 0
  gone="$(grep '^-' <<<"$diff" | cut -c2- | removed_lits)"
  [ -n "$gone" ] || return 0
  kept="$(grep '^+' <<<"$diff" | cut -c2- | removed_lits)"
  gone="$(comm -23 <(printf '%s\n' "$gone") <(printf '%s\n' "$kept") | { grep . || true; })"
  [ -n "$gone" ] || return 0
  # shellcheck disable=SC2086  # one argument per package dir
  tests="$(git ls-files -- $removed_test_pkgs 2>/dev/null | { grep -E "$test_file_re" || true; })"
  [ -n "$tests" ] || return 0
  # shellcheck disable=SC2086  # one argument per file; tracked test paths have no spaces
  hits="$({ grep -oHF -f <(printf '%s\n' "$gone") $tests 2>/dev/null || true; } | sort -u)"
  [ -n "$hits" ] || return 0
  common="$(cut -d: -f2- <<<"$hits" | sort | uniq -c | awk -v n="${CHECK_QUICK_REMOVED_COMMON:-10}" '$1 > n { c = $1; sub(/^ *[0-9]+ /, ""); print c "\t" $0 }')"
  if [ -n "$common" ]; then
    removed_notes="$removed_notes$(while IFS=$'\t' read -r n s; do printf 'left out as too common: "%s" (in %s test files)\n' "$s" "$n"; done <<<"$common")"$'\n'
    hits="$(awk -F'\t' 'NR == FNR { drop[$2] = 1; next } { s = substr($0, index($0, ":") + 1) } !(s in drop)' <(printf '%s\n' "$common") - <<<"$hits")"
  fi
  # The tests each package's related run already names.
  skip=""
  for d in $removed_test_pkgs; do
    rel="$(related_list "$d")"
    [ -n "$rel" ] || continue
    ! broad "$rel" "$d" || continue
    skip="$skip$d/${rel//$'\n'/$'\n'$d/}"$'\n'
  done
  # One line per file: how many removed strings it names, the file, the first of them; most first, then by path.
  grouped="$({ grep . <<<"$hits" || true; } | awk -F'\t' 'NR == FNR { if ($0 != "") have[$0] = 1; next }
      { f = substr($0, 1, index($0, ":") - 1); s = substr($0, index($0, ":") + 1); if (f in have) next
        n[f]++; if (!(f in first)) first[f] = s }
      END { for (f in n) printf "%d\t%s\t%s\n", n[f], f, first[f] }' <(printf '#\n%s' "$skip") - | sort -t$'\t' -k1,1nr -k2,2)"
  [ -n "$grouped" ] || return 0
  total="$(grep -c . <<<"$grouped")"
  removed_tests="$(head -n "${CHECK_QUICK_REMOVED_MAX:-15}" <<<"$grouped" | cut -f2-)"
  [ "$total" -le "${CHECK_QUICK_REMOVED_MAX:-15}" ] \
    || removed_notes="${removed_notes}cap hit: $total test files name a removed string, running the first ${CHECK_QUICK_REMOVED_MAX:-15} (CHECK_QUICK_REMOVED_MAX)"$'\n'
  return 0
}
removed_tests_in() { # removed_tests_in <package dir>: its picked files, relative to it
  { grep "^$1/" <<<"$removed_tests" || true; } | cut -f1 | sed "s#^$1/##"
}
removed_tests="" removed_notes=""
[ -n "${BOSSMAN_FULL_CHECK_NEXT:-}" ] || removed_pick

# BOS-3411: server tests that call a route the branch changes, by method and path. BOS-3335 added a confirm step to
# PATCH /api/agents/:id; dashboard.test.ts PATCHes an agent through app.ts (a hub, so no related or near run reaches it) and
# GitHub failed it after three approvals. scripts/route-tests.mjs says which routes changed (a handler the diff touches, or one
# calling a changed export of a service its file imports) and which server test files call them. A test already in the
# server's related run or the removed-string pick is left out (it runs anyway); at most CHECK_QUICK_ROUTE_MAX (default 40),
# the ones calling the most changed routes first, and the log says when the cap cut some. They run in the slot, on a hand run
# and at the gate alike. If the script fails, the log says so and nothing is picked (GitHub still runs every test).
route_pick() { # sets route_tests ("<file under apps/server>\t<route>\t<why>" per file) and route_notes (lines for the log)
  local out rel have total
  route_tests="" route_notes=""
  has '^apps/server/src/' || return 0
  out="$(node scripts/route-tests.mjs "$base" 2>&1)" || {
    route_notes="could not work out the routes the branch changes: $(tail -n 1 <<<"$out")"$'\n'
    return 0
  }
  [ -n "$out" ] || return 0
  have="$(removed_tests_in apps/server)"
  rel="$(related_list apps/server)"
  if [ -n "$rel" ] && ! broad "$rel" apps/server; then have="$have"$'\n'"$rel"; fi
  # One line per file: how many changed routes it calls, the file, the first route and why; most first, then by path.
  out="$(awk -F'\t' 'NR == FNR { if ($0 != "") have[$0] = 1; next }
      ($1 in have) { next }
      { n[$1]++; if (!($1 in first)) first[$1] = $2 "\t" $3 }
      END { for (f in n) printf "%d\t%s\t%s\n", n[f], f, first[f] }' <(printf '#\n%s\n' "$have") - <<<"$out" | sort -t$'\t' -k1,1nr -k2,2)"
  [ -n "$out" ] || return 0
  total="$(grep -c . <<<"$out")"
  route_tests="$(head -n "${CHECK_QUICK_ROUTE_MAX:-40}" <<<"$out" | cut -f2-)"
  [ "$total" -le "${CHECK_QUICK_ROUTE_MAX:-40}" ] \
    || route_notes="${route_notes}cap hit: $total server test files call a changed route, running the first ${CHECK_QUICK_ROUTE_MAX:-40} (CHECK_QUICK_ROUTE_MAX)"$'\n'
  return 0
}
route_tests="" route_notes=""
[ -n "${BOSSMAN_FULL_CHECK_NEXT:-}" ] || route_pick

# BOS-3878: a test file ran once per check, not once per step. At the gate a service change makes the related run reach 400 to
# 700 of the server's 778 test files, and the same check then ran its whole-repo, changed-route and removed-string files again
# (26 to 43 of the 68 whole-repo server files were already in the related run, 5 to 8% of a heavy check's CPU, BOS-3878's
# page). So a vitest run of this phase says which test files it actually ran ("<package dir>:<file>", one per line), and the
# later steps leave those out. BOS-5000: for the related step this comes from vitest's own per-file output lines, not from
# scripts/related-tests-count.mjs --list: that import graph follows type-only imports the compiler erases, so it named tests
# vitest never ran and the whole-repo step then left them out. An empty or unrecognised output notes nothing, so a later step
# runs those files again (never leaves one out). A browser test is never left out: it skips when the built app is missing, and
# the whole-repo step builds it first. CHECK_QUICK_DEDUPE=0 runs every step's own list again, as before.
related_ran=""
note_ran() { # note_ran <package dir> <file relative to it>...: those files were run by a vitest step of this check
  local d=$1
  shift
  [ "${CHECK_QUICK_DEDUPE:-1}" != 0 ] && [ "$compile_stop" -eq 0 ] || return 0
  [ "$#" -gt 0 ] || return 0
  related_ran="$related_ran$(printf '%s\n' "$@" | { grep . || true; } | sed "s#^#$d:#")"$'\n'
}
ran_tests() { # BOS-5000: the test files the last step's vitest output reports it ran, relative to the package
  # BOS-5000: server runs split into vitest projects (BOSSMAN_TEST_SHARE_PROCESS=1, the default) print a "|project| " tag
  # before the path: " ✓ |shared-11| test/x.test.ts (7 tests)". A skipped file (↓) did not run, so it is not noted.
  printf '%s\n' "$step_out" | sed 's/\x1b\[[0-9;]*m//g' \
    | sed -nE 's/^ (✓|×|❯) (\|[^|]+\|[[:space:]]+)?([A-Za-z0-9_.][A-Za-z0-9_./-]*\.(test|spec)\.[cm]?[jt]sx?)([[:space:]].*)?$/\3/p' | sort -u
}
without_ran() { # without_ran <package dir> <files>: sets kept (the files no earlier step ran) and left_out (how many it dropped)
  local d=$1 ran
  kept="$2" left_out=0
  ran="$(sed -n "s#^$d:##p" <<<"$related_ran" | { grep . || true; })"
  [ -n "$ran" ] || return 0
  # shellcheck disable=SC2086  # one argument per file; paths have no spaces
  ran="$( (cd "$d" && grep -LE "$whole_repo_browser" $ran 2>/dev/null); true)"
  [ -n "$ran" ] || return 0
  kept="$({ grep -vxFf <(printf '%s\n' "$ran") <<<"$2" || true; })"
  left_out=$(($(grep -c . <<<"$2" || true) - $(grep -c . <<<"$kept" || true)))
}
kept="" left_out=0
# BOS-4138: a shared guide block (a .md) runs no related test, so this is what puts the website's own gate test in the slot
# (set outside the phase check, so the heavy phase, in its own process, sees it).
site_block_guide=0
if has '^apps/site/src/guides/_shared/'; then site_block_guide=1; fi

if [ "${CHECK_QUICK_PHASE:-}" = heavy ]; then
  # Runs inside the check slot (started by check-all.sh below): exits non-zero when a step failed, with no summary line.
  export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=2048}"
  web_built_in_heavy=0
  # BOS-4207: build apps/web once before any browser test runs (related, near, removed-string or whole-repo) so it never
  # skips when apps/web/dist is missing, and mark the temp file so the outer run does not build apps/web a second time.
  build_web_for_browser() {
    [ "$web_built_in_heavy" -eq 0 ] && [ "$compile_stop" -eq 0 ] || return 0
    web_built_in_heavy=1
    step "build web (before the browser tests)" pnpm --filter @boss-man/web build
    [ -z "${CHECK_QUICK_WEB_BUILT_MARK:-}" ] || echo 1 >"$CHECK_QUICK_WEB_BUILT_MARK"
  }
  has_browser_file() { # has_browser_file <file relative to apps/web>...: true if any named file uses a browser
    [ "$#" -gt 0 ] || return 1
    (cd apps/web && grep -qlE "$whole_repo_browser" "$@" </dev/null 2>/dev/null)
  }
  typecheck_failed=0
  for d in "${pkgs[@]}"; do
    name="$(node -p "require('./$d/package.json').name")"
    step "typecheck $name" pnpm --filter "$name" typecheck
    [ "$step_rc" -eq 0 ] || typecheck_failed=1
  done
  # Every typecheck has run by now, so the author sees all the compile errors at once. A hand run still runs its tests.
  if [ "$typecheck_failed" -eq 1 ] && [ -n "${BOSSMAN_MERGE_CHECK:-}" ]; then
    compile_stop=1
    [ -z "${CHECK_QUICK_COMPILE_MARK:-}" ] || echo 1 >"$CHECK_QUICK_COMPILE_MARK"
  fi
  all_shared_names="" all_shared_names_set=0
  for d in "${pkgs[@]}" apps/site; do
    files="$(related_list "$d")"
    if [ -z "$files" ]; then
      if [ "$related_base_from_queue" -eq 1 ] && [ "$compile_stop" -eq 0 ]; then
        ahead_rel="$(related_files_in "$d" "$changed")"
        if [ -z "$ahead_rel" ]; then
          if [ "$all_shared_names_set" -eq 0 ]; then
            all_shared_names="$(shared_names_for "$changed")"
            all_shared_names_set=1
          fi
          ahead_rel="$(shared_consumer_tests_for "$d" "$all_shared_names")"
        fi
        if [ -n "$ahead_rel" ]; then
          name="$(node -p "require('./$d/package.json').name")"
          echo "INFO  tests related to $name changes: skipped against merge-queue base ${queue_base:0:12} (changed only by tickets ahead in the merge queue; BOS-4949)"
        fi
      fi
      continue
    fi
    name="$(node -p "require('./$d/package.json').name")"
    if broad "$files" "$d"; then
      # BOS-3145: a broad list still runs its nearest tests (the branch's own and the direct importers of what it changed),
      # so a pre-review pass means the change's own tests passed; the merge gate runs the whole list.
      near="$(near_tests "$files" "$d" | tail -n +2)"
      # shellcheck disable=SC2086  # one argument per file; paths have no spaces
      if [ -n "$near" ]; then
        [ "$d" != apps/web ] || ! has_browser_file $near || build_web_for_browser
        test_step "tests near $name changes ($(grep -c . <<<"$near") files)" pnpm --filter "$name" exec vitest run $near
        # shellcheck disable=SC2086
        note_ran "$d" $near
      fi
      continue
    fi
    if [ "$d" = apps/web ]; then
      # shellcheck disable=SC2086  # one argument per file; paths have no spaces
      listed="$(node scripts/related-tests-count.mjs --list "$d" $files 2>/dev/null || true)"
      web_rel_tests="$({ printf '%s\n' "$listed"; grep -E "$test_file_re" <<<"$files" || true; } | { grep . || true; } | sort -u)"
      # shellcheck disable=SC2086  # one argument per file; paths have no spaces
      [ -z "$web_rel_tests" ] || ! has_browser_file $web_rel_tests || build_web_for_browser
    fi
    # BOS-5000: ask for the default reporter so per-file lines print even where vitest would pick its quiet agent reporter.
    # shellcheck disable=SC2086  # one argument per file; paths have no spaces
    test_step "tests related to $name changes" pnpm --filter "$name" exec vitest related --run $files --reporter=default
    # BOS-5000: what vitest reports it ran, not --list (which counts type-only imports). Unknown/empty means run them again.
    # shellcheck disable=SC2046  # one argument per file; test paths have no spaces
    note_ran "$d" $(ran_tests)
  done
  # BOS-2386: the tests that name a string the branch removed (listed with their strings before the slot wait).
  for d in $removed_test_pkgs; do
    files="$(removed_tests_in "$d")"
    [ -n "$files" ] || continue
    without_ran "$d" "$files"
    files="$kept"
    [ "$left_out" -eq 0 ] || echo "INFO  $left_out test files left out of the removed-string step ($d): an earlier step of this check ran them (BOS-3878)"
    [ -n "$files" ] || continue
    name="$(node -p "require('./$d/package.json').name")"
    # shellcheck disable=SC2086  # one argument per file; paths have no spaces
    [ "$d" != apps/web ] || ! has_browser_file $files || build_web_for_browser
    # shellcheck disable=SC2086  # one argument per file; paths have no spaces
    test_step "tests naming a string the branch removed ($d, $(grep -c . <<<"$files") files)" pnpm --filter "$name" exec vitest run $files
    # shellcheck disable=SC2086
    note_ran "$d" $files
  done
  # BOS-3411: the server tests that call a route the branch changes (listed with their routes before the slot wait).
  if [ -n "$route_tests" ]; then
    without_ran apps/server "$(cut -f1 <<<"$route_tests")"
    files="$kept"
    [ "$left_out" -eq 0 ] || echo "INFO  $left_out test files left out of the changed-route step (apps/server): an earlier step of this check ran them (BOS-3878)"
    if [ -n "$files" ]; then
      # shellcheck disable=SC2086  # one argument per file; paths have no spaces
      test_step "server tests calling a changed route ($(grep -c . <<<"$files") files)" pnpm --filter @boss-man/server exec vitest run $files
      # shellcheck disable=SC2086
      note_ran apps/server $files
    fi
  fi
  # Whole-repo tests (BOS-1732) the related list can't reach: one vitest run per package, from its package folder (same slot,
  # its setup files apply). Named files, so vitest-guard accepts it inside the slot.
  if whole_repo_on; then
    # BOS-1789: every package is looked at, not only the touched ones: a test that reads a touched package runs too.
    # BOS-4138: apps/site only when a shared guide block changed (its .md runs no related test, and its own test builds the
    # real site, which would otherwise run on every site change three times over beside the related ones).
    for d in apps/launcher apps/runner apps/server apps/web packages/shared; do
      [ "${#pkgs[@]}" -gt 0 ] || [ -n "$wr_outside" ] || break
      files="$(whole_repo_tests "$d" "${pkgs[@]}")"
      [ -n "$files" ] || continue
      if [ "$d" = apps/web ] && pre_review_skip_browser && [[ " ${pkgs[*]-} " == *" apps/web "* ]]; then
        # BOS-4207: on a queued pre-review check touching apps/web or packages/shared, skip the blanket
        # whole_repo_browser sweep while keeping non-browser path-reading whole-repo tests and any browser
        # test added or changed by the branch that an earlier step did not already run.
        # shellcheck disable=SC2086  # one argument per file; paths have no spaces
        non_browser="$( (cd apps/web && grep -LE "$whole_repo_browser" $files </dev/null 2>/dev/null) || true)"
        # shellcheck disable=SC2086  # one argument per file; paths have no spaces
        browser_all="$( (cd apps/web && grep -lE "$whole_repo_browser" $files </dev/null 2>/dev/null) || true)"
        changed_web_browser=""
        if [ -n "$browser_all" ]; then
          ran_web="$(sed -n 's#^apps/web:##p' <<<"$related_ran" | { grep . || true; })"
          own_web_tests="$(related_files apps/web | { grep -E "$test_file_re" || true; })"
          if [ -n "$own_web_tests" ]; then
            changed_web_browser="$(grep -xFf <(printf '%s\n' "$own_web_tests") <<<"$browser_all" || true)"
            [ -z "$ran_web" ] || [ -z "$changed_web_browser" ] || changed_web_browser="$(grep -vxFf <(printf '%s\n' "$ran_web") <<<"$changed_web_browser" || true)"
          fi
          already_or_kept="$({ printf '%s\n' "$ran_web"; printf '%s\n' "$changed_web_browser"; } | { grep . || true; } | sort -u)"
          if [ -n "$already_or_kept" ]; then
            skipped_browser="$(grep -vxFf <(printf '%s\n' "$already_or_kept") <<<"$browser_all" || true)"
          else
            skipped_browser="$browser_all"
          fi
          skipped_browser_n="$(grep -c . <<<"$skipped_browser" || true)"
          if [ "$skipped_browser_n" -gt 0 ]; then
            echo "SKIP  whole-repo browser tests (apps/web, $skipped_browser_n files): skipped on a pre-review check, the merge gate and GitHub CI run them (CHECK_QUICK_WHOLE_REPO=1 runs them anyway)"
          fi
        fi
        files="$({ printf '%s\n' "$non_browser"; printf '%s\n' "$changed_web_browser"; } | { grep . || true; } | sort -u)"
        [ -n "$files" ] || continue
      fi
      if [ "$d" = apps/server ] && pre_review_skip_browser; then
        # BOS-4597: no blanket server sweep on a pre-review check (see pre_review_server_keep).
        wr_all_n="$(grep -c . <<<"$files")"
        files="$(pre_review_server_keep "$files")"
        wr_skip_n=$((wr_all_n - $(grep -c . <<<"$files" || true)))
        [ "$wr_skip_n" -eq 0 ] || echo "SKIP  whole-repo tests (apps/server, $wr_skip_n of $wr_all_n files): skipped on a pre-review check, the merge check and GitHub CI run them (CHECK_QUICK_WHOLE_REPO=1 runs them anyway)"
        [ -n "$files" ] || continue
      fi
      without_ran "$d" "$files"
      files="$kept"
      [ "$left_out" -eq 0 ] || echo "INFO  $left_out test files left out of the whole-repo step ($d): an earlier step of this check ran them (BOS-3878)"
      [ -n "$files" ] || continue
      # Not on a queued pre-review check that skipped the browser sweep: its SKIP line above is the whole story there, and a
      # "N of M run" or "all of them run" line would contradict it.
      if [ "$d" = apps/web ] && [ "$compile_stop" -eq 0 ] && ! { pre_review_skip_browser && [[ " ${pkgs[*]-} " == *" apps/web "* ]]; }; then web_browser_info "$files"; fi
      name="$(node -p "require('./$d/package.json').name")"
      # The browser tests of apps/web open the built app (apps/web/dist) and skip when it is missing: build it first, here in
      # the slot, so they really run. The build step after the slot wait is then left out (web_built_early). A browser test
      # picked only because it names a changed file outside the packages (BOS-2286) needs the build too.
      # BOS-4949: only build here when $files actually contains a browser test (every apps/web/test/* file reading dist/
      # matches whole_repo_browser), so a stacked non-web ticket running only non-browser whole-repo tests skips the early build.
      # shellcheck disable=SC2086  # one argument per file; paths have no spaces
      if [ "$d" = apps/web ] && has_browser_file $files; then build_web_for_browser; fi
      # shellcheck disable=SC2086  # one argument per file; paths have no spaces
      test_step "whole-repo tests ($d, $(grep -c . <<<"$files") files)" pnpm --filter "$name" exec vitest run $files
    done
  fi
  # BOS-4138: a shared guide block is a .md, so no related test picks it; the site's own gate test builds the real site and
  # fails when a block a page pulls in carries a command the reader would fill in. It also runs in a hand run (in the
  # slot): the step is the same and a hand edit of a shared block is where a broken command is most likely.
  if [ "$site_block_guide" -eq 1 ]; then test_step "the website's own publish gate (a shared guide block changed)" pnpm --filter @boss-man/site exec vitest run test/commands-site-gate.test.ts; fi
  return "$failed"
fi

if [ -n "${BOSSMAN_FULL_CHECK_NEXT:-}" ]; then
  # The merge gate runs the full check (check-all.sh) straight after this one on the same tree, for high and critical
  # tickets (BOS-665). It repeats everything below (typecheck, tests, ShellCheck, web build), so only the cheap steps above
  # run here, and a broken merge or migration still fails before the long check starts.
  echo "SKIP  typecheck, related tests, ShellCheck, web build: the full check runs next (BOSSMAN_FULL_CHECK_NEXT)"
  if [ "$failed" -ne 0 ]; then echo "check-quick: FAILED"; return 1; fi
  echo "check-quick: cheap steps passed; the full check runs the rest"
  return 0
fi

need_slot=0
[ "${#pkgs[@]}" -eq 0 ] || need_slot=1
for d in "${pkgs[@]}" apps/site; do
  files="$(related_list "$d")"
  [ -n "$files" ] || continue
  if broad "$files" "$d"; then
    echo "SKIP related tests: too broad for a hand run$([ -z "${BOSSMAN_PRE_REVIEW_CHECK:-}" ] || echo " or a pre-review check"), the merge gate runs them ($d; CHECK_QUICK_FORCE_RELATED=1 runs them anyway)"; partial=1
    near="$(near_tests "$files" "$d")"
    near_n="$(head -n 1 <<<"$near")" near="$(tail -n +2 <<<"$near")"
    if [ -n "$near" ]; then
      echo "INFO  the nearest tests run instead: $(grep -c . <<<"$near")$([ "${near_n:-0}" -le "$(grep -c . <<<"$near")" ] || echo " of $near_n (CHECK_QUICK_NEAR_MAX)") (the branch's own tests and those importing a changed file directly)"
      need_slot=1
    fi
  else need_slot=1; fi
done
# BOS-4138: a shared guide block (a .md) runs no related test, so this is what puts the website's own gate test in the slot.
[ "$site_block_guide" -eq 0 ] || need_slot=1
# BOS-2386: name each test picked for a removed string, and the string that picked it; they run in the slot.
if [ -n "$removed_tests" ] || [ -n "$removed_notes" ]; then
  echo "INFO  tests that name a string the branch removed or renamed: $(grep -c . <<<"$removed_tests") to run"
  [ -z "$removed_tests" ] || while IFS=$'\t' read -r f s; do printf '      %s  ("%s")\n' "$f" "$s"; done <<<"$removed_tests"
  [ -z "$removed_notes" ] || { grep . <<<"$removed_notes" | sed 's/^/      /'; }
  [ -z "$removed_tests" ] || need_slot=1
fi
# BOS-3411: name each server test picked for a changed route, the route and why it counts as changed; they run in the slot.
if [ -n "$route_tests" ] || [ -n "$route_notes" ]; then
  echo "INFO  server tests that call a route the branch changes: $(grep -c . <<<"$route_tests" || true) to run"
  [ -z "$route_tests" ] || while IFS=$'\t' read -r f r w; do printf '      apps/server/%s  (%s: %s)\n' "$f" "$r" "$w"; done <<<"$route_tests"
  [ -z "$route_notes" ] || { grep . <<<"$route_notes" | sed 's/^/      /'; }
  [ -z "$route_tests" ] || need_slot=1
fi
# BOS-2286: a change outside the packages only (a compose or deploy file) touches no package, but a whole-repo test that names
# the changed file must still run, in the slot like the others.
if [ "$need_slot" -eq 0 ] && [ -n "$wr_outside" ] && whole_repo_on; then
  for d in apps/launcher apps/runner apps/server apps/web packages/shared; do
    [ -z "$(whole_repo_tests "$d")" ] || { need_slot=1; break; }
  done
fi
# A fresh tree has no packages (BOS-952): the server-owned check queue runs this script in a new detached worktree, and
# typecheck, vitest and the web build then fail with "tsc: not found". Install them first, here before the slot wait so
# the install never holds a check slot. The queue job sets the shared pnpm store (BOS-655), so this is quick when warm.
# A tree that already has node_modules (an agent's checkout) is left as it is.
web_build=0; ! has '^apps/web/|^packages/shared/' || web_build=1
if { [ "$need_slot" -eq 1 ] || [ "$web_build" -eq 1 ]; } && [ -n "${install_tried:-}" ] && [ ! -d node_modules ]; then
  # The list guards above already tried the install on this tree: do not try (and retry) it a second time.
  if [ "$install_tried_failed" -ne 0 ]; then
    echo "SKIP  typecheck, related tests, web build: the install failed"; need_slot=0 web_build=0
  fi
elif { [ "$need_slot" -eq 1 ] || [ "$web_build" -eq 1 ]; } && [ ! -d node_modules ]; then
  before=$failed failed=0 irc=0
  iout="$(install_packages 2>&1)" || irc=$?
  if [ "$irc" -eq 0 ]; then echo "PASS  install packages (fresh tree, no node_modules)"
  else
    echo "FAIL  install packages (fresh tree, no node_modules) (exit $irc)"; printf '%s\n' "$iout" | tail -n 40 | sed 's/^/      /'; failed=1
    # A machine fault with nothing else wrong so far: say so, so the check is retried, not blamed on the branch.
    [ "$irc" -ne 75 ] || [ "$before" -ne 0 ] || env_fault=1
  fi
  install_failed=$failed failed=$((before | failed))
  # Without packages every later pnpm step fails too: don't take a check slot just to say so again.
  if [ "$install_failed" -ne 0 ]; then
    echo "SKIP  typecheck, related tests, web build: the install failed"; need_slot=0 web_build=0
  fi
fi
web_built_early=0
if [ "$need_slot" -eq 1 ]; then
  web_built_mark="$(mktemp 2>/dev/null || true)"
  compile_mark="$(mktemp 2>/dev/null || true)"
  # The slot wait streams through, so the agent sees "waiting for a free check slot (place N of M ...)".
  rc=0
  CHECK_QUICK_WEB_BUILT_MARK="$web_built_mark" CHECK_QUICK_COMPILE_MARK="$compile_mark" BOSSMAN_CHECK_CHILD=1 CHECK_ALL_CHECK_KIND=quick CHECK_ALL_SLOT_COMMAND="CHECK_QUICK_PHASE=heavy '$PWD/scripts/check-quick.sh'" "$PWD/scripts/check-all.sh" || rc=$?
  [ -z "$web_built_mark" ] || { [ ! -s "$web_built_mark" ] || web_built_early=1; rm -f "$web_built_mark"; }
  [ -z "$compile_mark" ] || { [ ! -s "$compile_mark" ] || compile_stop=1; rm -f "$compile_mark"; }
  # The heavy phase prints its own PASS/FAIL lines; two outcomes print none, so name them here. Exit 75 means nothing ran
  # (check-all gave up waiting for a slot): check-quick exits 75 too unless another step failed, so the merge gate
  # retries instead of sending an approved ticket back. check-all's own "gave up waiting" line streams through above.
  if [ "$rc" -eq 75 ]; then echo "SKIP  heavy phase (typecheck, related tests): gave up waiting for a check slot (nothing ran)"; skipped=1
  elif [ "$rc" -gt 128 ]; then echo "FAIL  heavy phase (typecheck, related tests): killed by signal $(kill -l "$((rc - 128))" 2>/dev/null || echo "$((rc - 128))") (exit $rc)"; failed=1
  elif [ "$rc" -ne 0 ]; then failed=1; fi
fi
if has '\.sh$'; then step "ShellCheck" scripts/check-shell.sh; fi
# BOS-2286: the shell tests (*.test.sh) whose subject changed. Before this only the full check and GitHub ran them, so a queued
# check passed where GitHub then failed (negated-redirect.test.sh, BOS-2176). Which tests count is scripts/shell-tests-for-changes.sh
# (BOS-2758: one rule, shared with the merge gate's re-run of a shell test GitHub CI failed).
# Through scripts/test-shell.sh, so each runs in the same scrubbed environment as in the full check and on GitHub. Only where
# the whole-repo tests run (queued checks and the gate; CHECK_QUICK_WHOLE_REPO=1 on a hand run). Not for BOSSMAN_FULL_CHECK_NEXT:
# that full check runs every shell test itself.
if whole_repo_on; then
  shell_tests="$(scripts/shell-tests-for-changes.sh <<<"$changed")"
  # shellcheck disable=SC2086  # one argument per file; tracked shell test paths have no spaces
  [ -z "$shell_tests" ] || test_step "shell tests ($(grep -c . <<<"$shell_tests"): $(tr '\n' ' ' <<<"$shell_tests" | sed 's/ $//'))" scripts/test-shell.sh $shell_tests
fi
# BOS-3008: GitHub runs the shell tests as root; no machine of ours can (the runner and the check-worker image run as uid 1000 with
# every capability dropped and no-new-privileges, and `unshare -r` is refused), so the root-only cases of the host deployer tests
# first run on GitHub (BOS-2890: a root-owned test checkout failed GitHub where both merge checks passed). Say so, so the author knows.
root_only_files="$(grep -E '^scripts/(host-deployer|host-report)(\.test)?\.sh$' <<<"$changed" || true)"
if [ -n "$root_only_files" ]; then
  echo "SKIP  root-only cases (first run is GitHub): $(tr '\n' ' ' <<<"$root_only_files" | sed 's/ $//')"
fi
# If the heavy phase already built apps/web before running browser tests (web_built_early), skip building it again.
if [ "$web_build" -eq 1 ] && [ "$web_built_early" -eq 0 ]; then test_step "build web" pnpm --filter @boss-man/web build; fi

# BOS-2484: the squeeze step. Each new or changed vitest file (web, server, shared, launcher, updater; not the runner, and
# not scripts/squeeze-skip.txt) runs on one slow, busy CPU (scripts/squeeze-test.sh). In BOS-1754 that showed 4 of 6 new tests
# that later failed only on GitHub and none of 23 good files. It runs here (after the local check-all slot was released on a
# hand run; on the server-owned check queue the whole check-quick run holds a runner/worker slot), only when every step above
# passed, for at most 3 files (the rest are counted). A finding is a SQUEEZE line and a closing note: it never changes the
# exit code (so a good test the squeeze wrongly fails can't hold up the line; the step is still counted, BOS-2506).
# BOS-3954: on a pre-review check a FAILED line is a must-fix before approval. The server reads the line off the passed job
# (check-hold writes it on the ticket, and the review tool shows it to each reviewer), so the wording of that line must stay
# one line ending in ": <file>". At the merge gate it stays report only. CHECK_QUICK_SQUEEZE=0 switches it off.
# BOS-4496: on queued pre-review checks (BOSSMAN_MERGE_CHECK + BOSSMAN_PRE_REVIEW_CHECK) the squeeze step holds a check slot,
# so it runs 1 pass per file (CHECK_QUICK_SQUEEZE_RUNS, default 1) within a total wall-clock cap across files
# (CHECK_QUICK_SQUEEZE_MAX_SECONDS, default 180 s), clamping each file's SQUEEZE_STOP_SECONDS and skipping remaining files
# once fewer than CHECK_QUICK_SQUEEZE_MIN_SECONDS (default 20 s) remain. Hand runs keep squeeze-test.sh's 2-run / 200 s default.
squeeze_note=""
squeeze_files() { # prints the added or changed test files to squeeze (added first), one per line
  local f skip="" kind
  [ ! -f scripts/squeeze-skip.txt ] || skip="$(sed -e 's/[[:space:]]*#.*//' -e '/^[[:space:]]*$/d' scripts/squeeze-skip.txt)"
  for kind in A M; do
    git diff --name-only --diff-filter="$kind" "$base"...HEAD | grep -E '^(apps/(web|server|launcher|updater)|packages/shared)/.*\.(test|spec)\.[cm]?[jt]sx?$' | while IFS= read -r f; do
      [ -f "$f" ] || continue
      grep -qxF -- "$f" <<<"$skip" || echo "$f"
    done
  done
}
if [ -n "${BOSSMAN_MERGE_CHECK:-}" ] && [ -z "${BOSSMAN_PRE_REVIEW_CHECK:-}" ] && [ "${CHECK_QUICK_SQUEEZE:-}" != 0 ] && [ "$failed" -eq 0 ] && [ "$skipped" -eq 0 ] && [ "$env_fault" -eq 0 ] && [ -x scripts/squeeze-test.sh ]; then
  # BOS-3913: at the merge gate (BOSSMAN_MERGE_CHECK without BOSSMAN_PRE_REVIEW_CHECK; BOS-2977) the ticket is already approved,
  # so a SQUEEZE line can't be acted on before merge and the step never fails the check; it took a median 237 s of a check slot.
  # Queued pre-review checks set both BOSSMAN_MERGE_CHECK and BOSSMAN_PRE_REVIEW_CHECK, so they (and hand runs) still squeeze.
  echo "SKIP  squeeze (report only): not run at the merge gate, the ticket is already approved; pre-review checks run it"
elif [ "${CHECK_QUICK_SQUEEZE:-}" != 0 ] && [ "$failed" -eq 0 ] && [ "$skipped" -eq 0 ] && [ "$env_fault" -eq 0 ] && [ -x scripts/squeeze-test.sh ]; then
  sq_all="$(squeeze_files | { grep . || true; })"
  if [ -n "$sq_all" ]; then
    sq_total=$(grep -c . <<<"$sq_all"); sq_run=0 sq_bad=0 sq_none=0 sq_err=0
    # BOS-2603: the report must never push a passing check past the job's time limit. The budget is the runner's real limit for
    # this job (BOSSMAN_CHECK_TIME_LIMIT_SECONDS), else CHECK_QUICK_BUDGET_SECONDS, else 1800 (a check job's default limit). It is
    # counted from the start of this script; a file is squeezed only when its own stop (SQUEEZE_STOP_SECONDS, default 200,
    # clamped to the pre-review cap below) plus CHECK_QUICK_SQUEEZE_MARGIN (default 300) still fits in what is left.
    sq_budget="${BOSSMAN_CHECK_TIME_LIMIT_SECONDS:-${CHECK_QUICK_BUDGET_SECONDS:-1800}}"; [[ "$sq_budget" =~ ^[0-9]+$ ]] || sq_budget=1800
    sq_margin="${CHECK_QUICK_SQUEEZE_MARGIN:-300}"; [[ "$sq_margin" =~ ^[0-9]+$ ]] || sq_margin=300
    sq_stop="${SQUEEZE_STOP_SECONDS:-200}"; [[ "$sq_stop" =~ ^[0-9]+$ ]] || sq_stop=200
    sq_pre_review=0
    [ -z "${BOSSMAN_MERGE_CHECK:-}" ] || [ -z "${BOSSMAN_PRE_REVIEW_CHECK:-}" ] || sq_pre_review=1
    sq_runs="${CHECK_QUICK_SQUEEZE_RUNS:-}"
    if [ -z "$sq_runs" ] && [ "$sq_pre_review" -eq 1 ]; then sq_runs=1; fi
    if [ -n "$sq_runs" ] && ! [[ "$sq_runs" =~ ^[1-9][0-9]*$ ]]; then
      if [ "$sq_pre_review" -eq 1 ]; then sq_runs=1; else sq_runs=""; fi
    fi
    sq_max="${CHECK_QUICK_SQUEEZE_MAX_SECONDS:-}"
    if [ -z "$sq_max" ] && [ "$sq_pre_review" -eq 1 ]; then sq_max=180; fi
    if [ -n "$sq_max" ] && ! [[ "$sq_max" =~ ^[0-9]+$ ]]; then
      if [ "$sq_pre_review" -eq 1 ]; then sq_max=180; else sq_max=""; fi
    fi
    sq_min="${CHECK_QUICK_SQUEEZE_MIN_SECONDS:-20}"; [[ "$sq_min" =~ ^[0-9]+$ ]] || sq_min=20
    if [ -n "$sq_max" ] && [ "$sq_max" -gt 0 ] && [ -z "${CHECK_QUICK_SQUEEZE_MIN_SECONDS:-}" ] && [ "$sq_min" -gt "$sq_max" ]; then
      sq_min=1
    fi
    sq_started=$SECONDS
    sq_skip=0 sq_skip_reason=""
    while IFS= read -r sq_f; do
      [ "$sq_run" -lt 3 ] || break
      sq_file_stop=$sq_stop
      if [ -n "$sq_max" ]; then
        sq_cap_left=$((sq_max - (SECONDS - sq_started)))
        if [ "$sq_cap_left" -le 0 ] || [ "$sq_cap_left" -lt "$sq_min" ]; then
          [ "$sq_cap_left" -ge 0 ] || sq_cap_left=0
          sq_skip=$(( (sq_total < 3 ? sq_total : 3) - sq_run ))
          sq_skip_reason="${sq_cap_left}s left of ${sq_max}s squeeze cap"
          break
        fi
        sq_eff_runs="${sq_runs:-2}"
        sq_run_cap=$((sq_cap_left / sq_eff_runs))
        [ "$sq_run_cap" -ge 1 ] || sq_run_cap=1
        if [ "$sq_file_stop" -gt "$sq_run_cap" ]; then sq_file_stop=$sq_run_cap; fi
      fi
      sq_left_s=$((sq_budget - SECONDS))
      if [ "$sq_left_s" -lt $((sq_file_stop + sq_margin)) ]; then
        sq_skip=$(( (sq_total < 3 ? sq_total : 3) - sq_run ))
        sq_skip_reason="${sq_left_s}s"
        break
      fi
      sq_run=$((sq_run + 1)); sq_rc=0
      if [ -n "$sq_runs" ]; then
        sq_out="$(SQUEEZE_STOP_SECONDS="$sq_file_stop" scripts/squeeze-test.sh "$sq_f" "" "$sq_runs" 2>&1 </dev/null)" || sq_rc=$?
      else
        sq_out="$(SQUEEZE_STOP_SECONDS="$sq_file_stop" scripts/squeeze-test.sh "$sq_f" 2>&1 </dev/null)" || sq_rc=$?
      fi
      case "$sq_rc" in
        0) echo "SQUEEZE  pass: $sq_f" ;;
        1) sq_bad=$((sq_bad + 1)); echo "SQUEEZE  FAILED on a slow, busy CPU (a must-fix before approval; at the merge gate it is report only): $sq_f"
           echo "      GitHub's machines are 2.5 to 5 times slower: look for a time limit or a short fixed sleep. Rerun: scripts/squeeze-test.sh $sq_f"
           # BOS-3954: the server reads the FAILED lines off the job's last 8 KB of output, so the shown lines are few and cut short,
           # and three long failures cannot push a FAILED line out of it.
           printf '%s\n' "$sq_out" | tail -n 8 | cut -c1-240 | sed 's/^/      /' ;;
        3) sq_none=$((sq_none + 1)); echo "SQUEEZE  no answer (stopped before it finished; neither pass nor fail): $sq_f" ;;
        *) sq_err=$((sq_err + 1)); echo "SQUEEZE  could not run (exit $sq_rc; not a finding): $sq_f"; printf '%s\n' "$sq_out" | tail -n 4 | sed 's/^/      /' ;;
      esac
    done <<<"$sq_all"
    if [ "$sq_skip" -gt 0 ]; then
      echo "SQUEEZE  skipped: $sq_skip files, not enough time left ($sq_skip_reason)"
    fi
    sq_left=$((sq_total - sq_run - sq_skip)); [ "$sq_left" -ge 0 ] || sq_left=0
    [ "$sq_left" -le 0 ] || [ "$sq_skip" -gt 0 ] || echo "SQUEEZE  $sq_left more changed test file(s) were not squeezed (at most 3 a check)"
    squeeze_note="squeeze (report only): $sq_run of $sq_total test files run on a slow CPU, $sq_bad failed, $sq_none no answer, $sq_err could not run, $sq_skip skipped for lack of time, $((sq_total - sq_run - sq_skip)) left out"
  else
    squeeze_note="squeeze (report only): no new or changed test file to run"
  fi
fi

if [ "$failed" -ne 0 ] && [ "$env_fault" -eq 1 ]; then echo "$ENV_FAULT_MARKER: nothing of the branch was checked (exit 75)"; return 75; fi
if [ "$failed" -ne 0 ]; then echo "check-quick: FAILED"; return 1; fi
if [ "$skipped" -eq 1 ]; then echo "check-quick: nothing failed, but typecheck and related tests did not run (no check slot); run it again (exit 75)"; return 75; fi
echo "check-quick: all steps passed (the merge gate also runs the whole-repo tests of the packages you touched; high and critical tickets get the full check too)"
[ -z "$squeeze_note" ] || echo "check-quick: $squeeze_note"
# Recorded only when the files are still exactly the tree the run started on (nothing edited while it ran)
# and related tests were not narrowed against a merge-queue base ahead of $base (BOS-4949), so a later hand run
# comparing against $base cannot reuse a narrowed merge-queue pass.
if [ -n "$tree" ] && [ "$(clean_tree)" = "$tree" ] && ! { [ "$related_base_from_queue" -eq 1 ] && [ "$queue_base" != "$base_commit" ]; }; then
  quick_log quick-pass "$([ "$partial" = 1 ] && echo partial || echo all)"
fi
return 0
}

# One tee for the whole outer run (which is what the kept log holds), or a plain run when there is nowhere to keep it.
# The exit code comes back through finish either way, so the skipped (75) and failed outcomes keep their codes.
if [ -n "$SCRATCH_LOG" ] && command -v tee >/dev/null; then
  SCRATCH_NAME="$(mktemp)"
  echo "check-quick: the full output of this run is kept in $SCRATCH_LOG"
  main 2>&1 | tee "$SCRATCH_NAME"
  finish "${PIPESTATUS[0]}"
else
  main
  exit $?
fi
