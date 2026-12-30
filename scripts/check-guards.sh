#!/usr/bin/env bash
# The "list guards" (BOS-1727): tests that fail when a screen, control, wake reason or in-memory state was added or changed
# without its record. They caused 25 failed quick checks in 3 days (BOS-1720), each found 9 to 13 minutes in, so check-quick.sh
# and check-all.sh run them first.
# BOS-3095 adds the three cheap repo-wide guards that bounced five tickets in one week at the quick check or the merge, after
# their authors had run the typecheck and their own test files: the test-lines ratchet, the owner-figures wording list (R43)
# and the "someone is on it" wording lint (R60). `all` runs every guard (under a minute), so an author runs it before review.
# BOS-3243 adds settled-facts: one guard per owner ruling on wording in packages/shared/src/settled-facts.ts.
# BOS-3390 adds served-account: no run-usage query reads the agent's set account (it must read the run's own, services/served-account.ts).
# BOS-3564 adds test-clock: no test holds a literal date, today or still to come, that it compares with the real clock, which
# passes today and fails on the day the date passes (scripts/check-test-clock.mjs).
# BOS-3472 adds totals-cards: a page showing a total and its parts draws them through <Breakdown> or is in TOTALS_CARDS.
# BOS-3534 (DR-089) adds live-signal: every pulsing or green "working now" mark in apps/web renders through LiveWorkMark, and every CSS pulse/.working selector is listed with its live record.
# BOS-3711 adds stage-words: one shared function turns a ticket's state into the owner's words; a second state-to-words
# table anywhere else fails (packages/shared/test/stage-words-guard.test.ts).
# BOS-4539 adds commands-gate: the website's publish gate over the real README, install guides and built pages, whose ratchet fails
# "stale" the day a guide fixes a recorded placeholder (BOS-4209 bounced at the merge check on it). About 3 s.
# BOS-4836 adds pipefail-pipe: no shell test (*.test.sh) with pipefail pipes into grep -q, grep -m or head (SIGPIPE 141 flakes).
# Usage: scripts/check-guards.sh <all|wake-classes|owner-controls|screen-inventory|update-waits|served-account|test-lines|owner-figures|claim-wording|settled-facts|test-clock|totals-cards|live-signal|commands-gate|pipefail-pipe|stage-words>
# On failure it prints the file to edit and what to add, after the test's own output (whose "add to ..." lines are the exact edits).
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
guards="wake-classes owner-controls screen-inventory update-waits served-account test-lines owner-figures claim-wording settled-facts test-clock totals-cards live-signal commands-gate pipefail-pipe stage-words"
guard="${1:-}"
if [ "$guard" = all ]; then
  # Every guard runs even after one fails, so one pass shows every list to fix; the exit is 1 if any failed.
  failed=""
  for g in $guards; do
    echo "== check-guards: $g"
    "${BASH_SOURCE[0]}" "$g" || failed="$failed $g"
  done
  if [ -n "$failed" ]; then echo "check-guards all: FAILED:$failed (each one's fix is printed under its == line above)" >&2; exit 1; fi
  echo "check-guards all: every guard passed"
  exit 0
fi
# The two wording guards share one test file; -t picks the guard's own describe block, so each fails with its own hint.
filter=""
case "$guard" in
  wake-classes) pkg=@boss-man/server file=test/wake-classes.test.ts ;;
  owner-controls) pkg=@boss-man/server file=test/owner-control-list.test.ts ;;
  screen-inventory) pkg=@boss-man/web file=test/screen-inventory.test.ts ;;
  update-waits) pkg=@boss-man/server file=test/update-waits-guard.test.ts ;;
  served-account) pkg=@boss-man/server file=test/served-account-guard.test.ts ;;
  test-lines) pkg="" file="" ;;
  owner-figures) pkg=@boss-man/shared file=test/owner-figures-wording.test.ts filter="(R43, BOS-2583)" ;;
  claim-wording) pkg=@boss-man/shared file=test/owner-figures-wording.test.ts filter="(R60, BOS-2737)" ;;
  settled-facts) pkg=@boss-man/shared file=test/settled-facts.test.ts ;;
  test-clock) pkg="" file="" ;;
  totals-cards) pkg=@boss-man/web file=test/totals-cards-guard.test.ts ;;
  live-signal) pkg=@boss-man/web file=test/live-signal-guard.test.ts ;;
  stage-words) pkg=@boss-man/shared file=test/stage-words-guard.test.ts ;;
  commands-gate) pkg=@boss-man/site file=test/commands-gate.test.ts ;;
  pipefail-pipe) pkg="" file="" ;;
  *) echo "usage: scripts/check-guards.sh all|${guards// /|}" >&2; exit 2 ;;
esac
rc=0
if [ "$guard" = test-lines ]; then
  node scripts/check-test-lines.mjs || rc=$?
elif [ "$guard" = test-clock ]; then
  node scripts/check-test-clock.mjs || rc=$?
elif [ "$guard" = pipefail-pipe ]; then
  node scripts/check-pipefail-pipe.mjs || rc=$?
elif [ -n "$filter" ]; then
  pnpm --filter "$pkg" exec vitest run "$file" -t "$filter" || rc=$?
else
  pnpm --filter "$pkg" exec vitest run "$file" || rc=$?
fi
[ "$rc" -eq 0 ] && exit 0
# Without installed packages pnpm prints only 'Command "vitest" not found', and the hint below would send the author to edit a
# list that is fine: say what is wrong instead, with exit 2 (not run), as for a bad name. Keyed on pnpm's own exit code for
# "command not found" (254; a failing vitest exits 1) and a missing vitest file, so check-quick.test.sh's stub pnpm, which has
# no node_modules, still runs the guard and gets its hint.
dir="${pkg#@boss-man/}"
case "$dir" in shared) dir=packages/shared ;; ?*) dir="apps/$dir" ;; esac
if [ "$rc" -eq 254 ] && [ -n "$pkg" ] && [ ! -e "$dir/node_modules/.bin/vitest" ] && [ ! -e node_modules/.bin/vitest ]; then
  echo "check-guards: $guard not run: packages are not installed (no vitest in node_modules/.bin or $dir/node_modules/.bin). Run pnpm install --frozen-lockfile --prefer-offline from the repo root first." >&2
  exit 2
fi
case "$guard" in
  wake-classes)
    echo "guard: a wake reason in apps/server/src has no class. Add one line per reason to WAKE_CLASS in apps/server/src/services/wake-classes.ts" >&2
    echo "       (the failure above prints the lines, with the class left for you to choose from the table's header)." >&2
    echo "       A string that is not a wake's reason goes in NOT_WAKE_REASONS in apps/server/test/wake-classes.test.ts instead." >&2
    echo "       Every reason also needs a kind of work: the failure above prints the line for WAKE_REASON_KIND in packages/shared/src/work-kinds.ts (BOS-3536)." >&2 ;;
  owner-controls)
    echo "guard: a button, field or section heading in apps/web/src is not on the owner's list (or the list names one the app lost)." >&2
    echo "       The \"add to ...\" and \"remove from ...\" lines above are the exact edits, in packages/shared/src/owner-controls.ts;" >&2
    echo "       \"add X to FILE_SCREEN / PAGE_SCREEN / SITE_SCREEN\" means the same-named table in apps/server/test/owner-control-list.test.ts." >&2 ;;
  screen-inventory)
    echo "guard: a page's sections or API reads changed, so apps/web/test/screen-inventory.txt is out of date. If you meant the change, refresh and commit it:" >&2
    echo "       pnpm --filter @boss-man/web exec vitest run test/screen-inventory.test.ts -u" >&2
    echo "       then read the diff of screen-inventory.txt: a removed line is a dropped section or read. A new redirect in settingsRedirect" >&2
    echo "       (apps/web/src/pages/Settings.tsx) also needs a line in REDIRECTS in apps/web/test/screen-inventory.test.ts." >&2 ;;
  update-waits)
    echo "guard: an update wait has no rule, or a new file reads an update hold (BOS-2058). Every wait needs a kind in WAIT_RULES" >&2
    echo "       (apps/server/src/services/update-waits.ts) with its own end, CEO wake and screen words; the failure above names the file." >&2
    echo "       Only then add that file to READERS in apps/server/test/update-waits-guard.test.ts." >&2 ;;
  served-account)
    echo "guard: a server file reads the agent's set account (agents.fundingSourceId) (BOS-3390). If the query adds up or labels runs by account," >&2
    echo "       read the run's own account through apps/server/src/services/served-account.ts (servedBy, servedByKind, servedAccounts);" >&2
    echo "       if it is about where the agent's NEXT run goes, add the file with why to ABOUT_THE_AGENT in apps/server/test/served-account-guard.test.ts." >&2 ;;
  test-lines)
    echo "guard: the test-lines ratchet (scripts/check-test-lines.mjs) found a new slow-machine shape at the file and line above." >&2
    echo "       Change that test line as its \"Fix:\" says, or, if it is safe, put // test-lines-ok: <why> on or above it." >&2
    echo "       Never raise scripts/test-lines-baseline.json." >&2 ;;
  owner-figures)
    echo "guard: an owner-led count (\"waiting on you\", \"you owe\", \"answers owed\") is worded inline at the file and line above (R43)." >&2
    echo "       Name the figure in packages/shared/src/owner-figures.ts and show it with figureText; if it is plain prose, not a count," >&2
    echo "       add it to ALLOWED in packages/shared/test/owner-figures-wording.test.ts with why. A stale ALLOWED entry above: remove it." >&2 ;;
  claim-wording)
    echo "guard: a fixed \"someone is on it\" claim (\"looked into\", \"has been told\", \"is handling\", \"on it\") is at the file and line above (R60)." >&2
    echo "       Word it with actionClaim (packages/shared/src/action-claim.ts), or add it to CLAIM_ALLOWED in" >&2
    echo "       packages/shared/test/owner-figures-wording.test.ts with why. The lint reads line by line: the second line of a /* */ comment is read as code." >&2 ;;
  settled-facts)
    echo "guard: a screen, card text or guide uses wording the owner has ruled out (the failing block names the settled fact and quotes the ruling)." >&2
    echo "       Word the line with the function the failure names; if the line does not carry the banned meaning, add it to that fact's" >&2
    echo "       allowed list in packages/shared/src/settled-facts.ts with why. A stale allowed entry above: remove it." >&2 ;;
  totals-cards)
    echo "guard: a page shows a total and its parts without <Breakdown>/<LeftoverLine> and is not in TOTALS_CARDS (BOS-3472)." >&2
    echo "       The failure above prints the line to add to TOTALS_CARDS in packages/shared/src/totals-cards.ts, or, for figures" >&2
    echo "       shown side by side, to NOT_A_TOTALS_CARD in apps/web/test/totals-cards-guard.test.ts with why." >&2 ;;
  test-clock)
    echo "guard: a test holds a literal date still to come that it compares with the real clock (BOS-3564): it passes today" >&2
    echo "       and fails on the day the date passes, for every branch at once. Make it relative to now (a server test imports" >&2
    echo "       daysFromToday from apps/server/test/helpers/today.ts) or pin the clock (vi.useFakeTimers + vi.setSystemTime, or the" >&2
    echo "       test's own now/setNow). If the date cannot reach the clock, put \`test-clock-ok: <why>\` on its line or above it." >&2 ;;
  live-signal)
    echo "guard: a web file uses pulse or working-now live styling outside apps/web/src/components/LiveWorkMark.tsx, or adds an unlisted" >&2
    echo "       CSS pulse/.working selector (BOS-3534, DR-089). Use <LiveWorkMark /> fed by the server's live-run figure; for a new" >&2
    echo "       CSS selector backed by a live record, add it to ALLOWED_CSS_SELECTORS in apps/web/test/live-signal-guard.test.ts." >&2 ;;
  stage-words)
    echo "guard: a state-to-words table outside packages/shared/src/stage-words.ts (BOS-3711). Read stateWords()/ticketStage() there" >&2
    echo "       for the owner's word for a ticket's state instead of adding a table (the file and line above show the table to replace)." >&2 ;;
  commands-gate)
    echo "guard: a copyable command in README.md, a docs/ install guide or a site guide fails the publish gate (BOS-4138), or a recorded" >&2
    echo "       pending placeholder is stale. A stale entry: delete its line from RECORDED_PLACEHOLDERS in apps/site/scripts/commands.mjs." >&2
    echo "       A placeholder or dead address in a command: write the command so it works exactly as pasted (docs/35-install-from-images.md)." >&2 ;;
  pipefail-pipe)
    echo "guard: a shell test (*.test.sh) with pipefail pipes into grep -q, grep -m or head (BOS-4836), which causes random 141 (SIGPIPE) failures." >&2
    echo "       Use \`grep -q ... <<<\"\$var\"\` for a variable, \`producer | grep ... >/dev/null\` (no -q) for a piped producer, or" >&2
    echo "       \`grep -m 1 ... \"\$file\"\` / \`find ... -print -quit\` / \`awk 'NR==1'\` for a first match." >&2 ;;
esac
exit "$rc"
