#!/usr/bin/env bash
# BOS-2989: the sweep of old report folders at the start of a deployer tick. A tick killed in the middle of a host
# report (SIGKILL, power loss) leaves $D/.report-run.XXXXXX behind; the next tick that holds the lock removes the ones
# last changed more than 10 minutes ago, and nothing else. Root-free: it runs the deployer from the repo against a
# temporary deployer folder (BOSSMAN_DEPLOYER), so no host, docker or network is touched.
# Run: scripts/host-deployer-sweep.test.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*"; [[ ! -f $T/out ]] || cat "$T/out"; exit 1; }
D="$T/deployer"
export BOSSMAN_DEPLOYER="$D"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
mkdir -p "$D/inbox" "$D/outbox"
# The checkout the deployer looks at (beside the deployer folder). It has no origin and nothing in the inbox, so a tick
# has nothing to do: the sweep is the only thing under test.
git init -q -b main "$T/src"
git -C "$T/src" commit -q --allow-empty -m base
printf 'REPO=%s\nAVAILABLE_REFRESH_SECONDS=0\n' "$T/src" >"$D/host.conf"; chmod 600 "$D/host.conf"

tick() { "$here/host-deployer.sh" "$@" >"$T/out" 2>&1 || fail "host-deployer $* exited non-zero"; }
has() { grep -qF -- "$2" "$1" || fail "$1 lacks: $2"; }
hasnt() { ! grep -qF -- "$2" "$1" || fail "$1 should not have: $2"; }
old() { mkdir -p "$D/$1"; echo data >"$D/$1/stdout"; mkdir "$D/$1/copy"; echo sh >"$D/$1/copy/host-report.sh"; touch -d '30 minutes ago' "$D/$1/stdout" "$D/$1/copy/host-report.sh" "$D/$1/copy" "$D/$1"; }

# 1. A folder older than 10 minutes (with files and a subfolder in it) is removed, and the tick says so.
old .report-run.aB3dE9
# Run as root (GitHub's second run, SHELL_TEST_AS_ROOT=1; scripts/test-shell.sh): the way a real host does it, root removes
# a folder whose files belong to another account and whose own mode would stop anyone else.
if ((EUID == 0)); then
  chown -R "${BOSSMAN_TEST_OWNER:-nobody}" "$D/.report-run.aB3dE9" && chmod 500 "$D/.report-run.aB3dE9" "$D/.report-run.aB3dE9/copy"
else
  echo "skipped: not root (the root-only part of the sweep test runs on GitHub)"
fi
# 2. A folder younger than 10 minutes is kept: a tick that does not hold the lock could be using it.
mkdir "$D/.report-run.young1"; touch -d '5 minutes ago' "$D/.report-run.young1"
# 3. Things that look similar but are not the report's folder are never touched.
echo keep >"$D/.report-run.file01"; touch -d '30 minutes ago' "$D/.report-run.file01" # a plain file
mkdir "$D/.other-run.aB3dE9" "$D/report-run.aB3dE9" "$D/.report-run.toolong1" "$D/.report-run.short"
touch -d '30 minutes ago' "$D/.other-run.aB3dE9" "$D/report-run.aB3dE9" "$D/.report-run.toolong1" "$D/.report-run.short"
mkdir "$T/outside"; echo precious >"$T/outside/data"; touch -d '30 minutes ago' "$T/outside"
ln -s "$T/outside" "$D/.report-run.link01" # an old link to a folder outside: removed by name, never followed
touch -h -d '30 minutes ago' "$D/.report-run.link01"
ln -s "$T/outside" "$D/.report-run.link02" # a young link: left alone like any young entry
mkdir "$D/.report-run.nest001"; mkdir "$D/.report-run.nest001/.report-run.inner1"
touch -d '30 minutes ago' "$D/.report-run.nest001/.report-run.inner1"; touch -d '5 minutes ago' "$D/.report-run.nest001"

# Dry run: names the folder it would remove and removes nothing, and writes nothing to the log.
tick --dry-run
has "$T/out" "[dry-run] would remove the old report folder .report-run.aB3dE9"
[[ -d $D/.report-run.aB3dE9 ]] || fail "dry run removed the old folder"
[[ ! -e $D/deployer.log ]] || hasnt "$D/deployer.log" "Removed the old report folder"

# A tick that does not get the lock exits without touching anything (the sweep runs only under the lock).
exec 8>"$D/lock"
flock -n 8 || fail "could not take the lock for the test"
# The deployer opens the lock file itself (a different open file description), so its flock -n fails and it exits 0
# before the sweep.
tick
[[ -d $D/.report-run.aB3dE9 ]] || fail "a tick that did not hold the lock swept"
hasnt "$T/out" "Removed the old report folder"
exec 8>&-

# The real tick, with the lock free.
tick
[[ ! -e $D/.report-run.aB3dE9 ]] || fail "the old report folder was not removed"
has "$T/out" "Removed the old report folder .report-run.aB3dE9 ("
has "$D/deployer.log" "Removed the old report folder .report-run.aB3dE9"
[[ -d $D/.report-run.young1 ]] || fail "a folder younger than 10 minutes was removed"
[[ -f $D/.report-run.file01 ]] || fail "a plain file was removed"
for n in .other-run.aB3dE9 report-run.aB3dE9 .report-run.toolong1 .report-run.short; do [[ -d $D/$n ]] || fail "$n was removed"; done
[[ ! -e $D/.report-run.link01 && ! -L $D/.report-run.link01 ]] || fail "the old link was not removed by name"
has "$T/out" "Removed the old link .report-run.link01"
[[ -L $D/.report-run.link02 ]] || fail "a young link was removed"
[[ -f $T/outside/data ]] || fail "the sweep followed a link and removed what it points to"
[[ -d $D/.report-run.nest001/.report-run.inner1 ]] || fail "the sweep went into a folder (only the top level of the deployer folder is swept)"
[[ -f $D/state/tick ]] || fail "the tick did not finish (no heartbeat), so the sweep may have failed it"

# A second tick has nothing left to remove: it says nothing about a sweep and changes nothing.
tick
hasnt "$T/out" "report folder"
[[ -d $D/.report-run.young1 ]] || fail "the second tick removed the young folder"

# A folder that cannot be removed is logged and left, and the tick still ends well (heartbeat written).
old .report-run.zZ9yY8
chmod 555 "$D/.report-run.zZ9yY8" # a root test run can still remove it; then there is nothing to check here
rm -f "$D/state/tick"
tick
[[ -f $D/state/tick ]] || fail "a folder that could not be removed stopped the tick"
if [[ -d $D/.report-run.zZ9yY8 ]]; then has "$T/out" "Could not remove the old report folder .report-run.zZ9yY8"; chmod 755 "$D/.report-run.zZ9yY8"; else echo "note: removed it anyway (running as root)"; fi

echo "host-deployer-sweep.test.sh: ok"
