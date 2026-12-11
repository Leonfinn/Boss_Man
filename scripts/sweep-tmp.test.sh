#!/usr/bin/env bash
# Tests for scripts/sweep-tmp.sh, in a throwaway folder.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
T=$(mktemp -d); HOLD=
trap '[ -z "$HOLD" ] || kill "$HOLD" 2>/dev/null || true; rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
old() { touch -d '2 days ago' "$@"; }
mkdir -p "$T/bm-old/sub" "$T/bm-new" "$T/mig-old-held" "$T/mig-old-with-dash" "$T/other-old" "$T/bossman-check-all.queue" "$T/scratch-ticket"
: >"$T/bm-old/sub/f"; : >"$T/mig-old-held/f"; : >"$T/bossman-pglite-template-1.tar"; : >"$T/other-old/f"
# A run's half-written kept log (BOS-592) is cleared; a ticket's kept scratch folder is never here, and its log is kept.
: >"$T/bossman-scratch-11111111-1111-4111-8111-111111111111.tmp"; : >"$T/scratch-ticket/check-all.log"
old "$T/bm-old/sub/f" "$T/bm-old/sub" "$T/bm-old" "$T/mig-old-held/f" "$T/mig-old-held" "$T/mig-old-with-dash" "$T/bossman-pglite-template-1.tar" "$T/other-old/f" "$T/other-old" "$T/bossman-scratch-11111111-1111-4111-8111-111111111111.tmp" "$T/scratch-ticket/check-all.log" "$T/scratch-ticket"
# A process holding a folder as its working folder.
(cd "$T/mig-old-held" && exec sleep 300) & HOLD=$!
sleep 0.3
SWEEP_TMP_DIR=$T SWEEP_TMP_HOURS=6 SWEEP_TMP_DRY_RUN=1 scripts/sweep-tmp.sh >"$T.out"
[ -e "$T/bm-old" ] || fail "dry run removed something"
grep -q "would remove $T/bm-old" "$T.out" || fail "dry run did not list bm-old"
SWEEP_TMP_DIR=$T SWEEP_TMP_HOURS=6 scripts/sweep-tmp.sh >"$T.out"; rm -f "$T.out"
[ ! -e "$T/bm-old" ] || fail "old scratch kept"
[ ! -e "$T/mig-old-with-dash" ] || fail "old dashed name kept"
[ ! -e "$T/bossman-pglite-template-1.tar" ] || fail "old template tar kept"
[ -e "$T/bm-new" ] || fail "recent scratch removed"
[ -e "$T/mig-old-held/f" ] || fail "held folder removed"
[ -e "$T/other-old/f" ] || fail "unlisted name removed"
[ -e "$T/bossman-check-all.queue" ] || fail "check queue removed"
[ ! -e "$T/bossman-scratch-11111111-1111-4111-8111-111111111111.tmp" ] || fail "old half-written kept log kept"
[ -e "$T/scratch-ticket/check-all.log" ] || fail "a kept scratch's log removed"

# A nearly full disk drops the age bar (BOS-568): two hours old goes at once, twenty minutes old still stays.
mkdir -p "$T/bm-2h" "$T/bm-20m"
: >"$T/bm-2h/f"; old "$T/bm-2h/f"; touch -d '2 hours ago' "$T/bm-2h"
: >"$T/bm-20m/f"
SWEEP_TMP_DIR=$T SWEEP_TMP_HOURS=6 SWEEP_TMP_DRY_RUN=1 scripts/sweep-tmp.sh >"$T.out"
grep -q "would remove $T/bm-2h" "$T.out" && fail "young scratch listed with plenty of disk"
SWEEP_TMP_DIR=$T SWEEP_TMP_HOURS=6 SWEEP_TMP_MIN_FREE_PERCENT=99 scripts/sweep-tmp.sh >"$T.out"
[ ! -e "$T/bm-2h" ] || fail "two-hour scratch kept on a full disk"
[ -e "$T/bm-20m" ] || fail "20-minute scratch removed on a full disk"
grep -q "disk low" "$T.out" || fail "the low-disk sweep did not say so"
rm -f "$T.out"

# BOS-4101: a fenced run's fallback check logs in /tmp are cleared after a day (not 6 hours: the runner moves them into the ticket's
# scratch at its next start), and a newer one stays. On the old code none of them matched a pattern, so they stayed for ever.
tid=22222222-2222-4222-8222-222222222222
: >"$T/bossman-scratch-$tid.log"; : >"$T/bossman-scratch-$tid-quick.log"; : >"$T/bossman-scratch-$tid-quick.log.previous"
: >"$T/bossman-scratch-check-quick.log.123.done"; : >"$T/bossman-scratch-$tid.4242.log"
old "$T/bossman-scratch-$tid.log" "$T/bossman-scratch-$tid-quick.log" "$T/bossman-scratch-$tid-quick.log.previous" "$T/bossman-scratch-check-quick.log.123.done"
: >"$T/bossman-scratch-33333333-3333-4333-8333-333333333333.log"; touch -d '10 hours ago' "$T/bossman-scratch-33333333-3333-4333-8333-333333333333.log"
touch -d '30 hours ago' "$T/bossman-scratch-$tid.4242.log"
SWEEP_TMP_DIR=$T SWEEP_TMP_HOURS=6 scripts/sweep-tmp.sh >"$T.out"; rm -f "$T.out"
for gone in "bossman-scratch-$tid.log" "bossman-scratch-$tid-quick.log" "bossman-scratch-$tid-quick.log.previous" "bossman-scratch-check-quick.log.123.done" "bossman-scratch-$tid.4242.log"; do
  [ ! -e "$T/$gone" ] || fail "BOS-4101: the fallback log $gone, over a day old, was kept"
done
[ -e "$T/bossman-scratch-33333333-3333-4333-8333-333333333333.log" ] || fail "BOS-4101: a fallback log 10 hours old was removed (the bar is a day)"
[ -e "$T/scratch-ticket/check-all.log" ] || fail "BOS-4101: a kept scratch's log removed"

SWEEP_TMP_DIR=$T SWEEP_TMP_HOURS=x scripts/sweep-tmp.sh 2>/dev/null && fail "bad hours accepted"
SWEEP_TMP_DIR=$T SWEEP_TMP_LOG_HOURS=x scripts/sweep-tmp.sh 2>"$T.err" && fail "bad log hours accepted"
grep -q "SWEEP_TMP_LOG_HOURS must be a whole number" "$T.err" || fail "the bad log hours were refused for another reason: $(cat "$T.err")"; rm -f "$T.err"
SWEEP_TMP_DIR=$T SWEEP_TMP_MIN_FREE_PERCENT=x scripts/sweep-tmp.sh 2>/dev/null && fail "bad free-space mark accepted"
SWEEP_TMP_DIR=$T SWEEP_TMP_EMERGENCY_HOURS=x scripts/sweep-tmp.sh 2>/dev/null && fail "bad emergency hours accepted"
SWEEP_TMP_DIR=/ scripts/sweep-tmp.sh 2>/dev/null && fail "swept /"
echo "sweep-tmp.test: ok"
