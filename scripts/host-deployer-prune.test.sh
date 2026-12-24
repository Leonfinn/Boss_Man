#!/usr/bin/env bash
# BOS-4053: the host deployer's unattended backup clean-up. On a real host it runs as root with nobody approving anything, so:
#   - it runs the copy beside the deployer, never the checkout's scripts/prune-backups.sh, however that was edited;
#   - a copy that is a link, or that others can write to, is not run;
#   - the copy gets no inherited file (fd 9 is the deploy lock), no stdin and only the settings it reads;
#   - the day counts as done only when the clean-up ran: a skipped run is tried again the next hour;
#   - the host report gets the sizes and the limit from that same copy, also when the folder is set only in .env.
# Local git "origin", stand-in scripts; nothing touches docker or the network.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*"; exit 1; }
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export BOSSMAN_MEMINFO="$T/meminfo" BOSSMAN_CGROUP_DIR="$T/cgroup"; mkdir -p "$T/cgroup"
printf 'MemTotal: 33554432 kB\nMemFree: 100000 kB\nMemAvailable: 30000000 kB\nSwapTotal: 2097152 kB\nSwapFree: 2097152 kB\n' >"$T/meminfo"
unset COMPOSE_FILE BOSSMAN_BACKUP_DIR BOSSMAN_BACKUP_KEEP BOSSMAN_BACKUP_MAX_GB

git init -q --bare -b main "$T/origin.git"
git init -q -b main "$T/src"; git -C "$T/src" remote add origin "$T/origin.git"
mkdir -p "$T/src/scripts"
cp "$here/prune-backups.sh" "$here/install-deployer.sh" "$here/host-deployer.sh" "$here/host-report.sh" "$T/src/scripts/"
echo .env >"$T/src/.gitignore"
git -C "$T/src" add -A; git -C "$T/src" commit -qm base
git -C "$T/src" push -q origin HEAD:main 2>"$T/push.err" || fail "push: $(cat "$T/push.err")"
D="$T/deployer"; mkdir -p "$D/inbox" "$D/outbox"; chmod 755 "$D"
cp "$here/host-deployer.sh" "$D/"; chmod 750 "$D/host-deployer.sh"
printf 'REPO=%s\nWATCH_ENABLED=0\n' "$T/src" >"$D/host.conf"; chmod 600 "$D/host.conf"
export BOSSMAN_DEPLOYER="$D"
LOG="$D/deployer.log" DAY="$D/state/prune-backups.day"
tick() { "$D/host-deployer.sh" >"$T/out" 2>&1 || { cat "$T/out"; fail "the deployer exited non-zero"; }; }
today() { date -u +%Y-%m-%d; }
backup() { printf 'dump' >"$1"; touch -d "$2" "$1"; }

# Backups: the update backups in the install folder, the daily ones where .env says (Compose reads it there; the tick has no
# such setting in its own environment).
backup "$T/bossman-1.sql.gz" "1 hour ago"
backup "$T/rebuild-old.sql.gz" "20 days ago"; backup "$T/rebuild-new.sql.gz" "9 days ago"
mkdir -p "$T/else/daily"; printf 'BOSSMAN_BACKUP_DIR=%s\nBOSSMAN_BACKUP_MAX_GB=60\n' "$T/else" >"$T/src/.env"

# 1. The checkout's file is edited, not committed: a tick does not run it, with no copy installed and with one.
printf '#!/usr/bin/env bash\ntouch "%s/ran-from-checkout"\n' "$T" >"$T/src/scripts/prune-backups.sh"
tick
[[ ! -e $T/ran-from-checkout ]] || fail "1: a tick ran the checkout's edited prune-backups.sh (no copy installed)"
[[ -e $T/rebuild-old.sql.gz ]] || fail "1: a backup went with no clean-up installed"
grep -q "prune-backups.sh is missing" "$LOG" || fail "1: the log does not say the clean-up is missing"
BOSSMAN_ETC="$T/etc" "$T/src/scripts/install-deployer.sh" >"$T/inst.out" 2>&1 || { cat "$T/inst.out"; fail "1: install-deployer.sh"; }
cmp -s "$here/prune-backups.sh" "$D/prune-backups.sh" || fail "1: the installed copy is not the commit's file"

# 2. No fresh daily backup: nothing is removed and the day is not used up; the same hour does not try again.
rm -f "$DAY"; tick
[[ -e $T/rebuild-old.sql.gz && ! -e $T/ran-from-checkout ]] || fail "2: removed a backup with no fresh daily one, or ran the checkout's file"
[[ $(cat "$DAY") == "$(today)T"* ]] || fail "2: a skipped run was stamped '$(cat "$DAY")', not with the hour"
n="$(grep -c "backup prune: skipped" "$LOG")"; tick
if [[ $(cat "$DAY") == "$(date -u +%Y-%m-%dT%H)" ]]; then # the hour did not turn meanwhile
  [[ $(grep -c "backup prune: skipped" "$LOG") == "$n" ]] || fail "2: a skipped run was tried again on the next tick"
fi

# 3. The daily backup lands: the next hour's try runs, and the day is done.
backup "$T/else/daily/daily-1.sql.gz" "5 minutes ago"
printf '%sT00-before\n' "$(today)" >"$DAY"; tick
[[ ! -e $T/rebuild-old.sql.gz && -e $T/rebuild-new.sql.gz && -e $T/bossman-1.sql.gz ]] || fail "3: the clean-up did not run once the daily backup was there: $(tail -5 "$LOG")"
[[ $(cat "$DAY") == "$(today)" ]] || fail "3: the day was not stamped: $(cat "$DAY")"
[[ ! -e $T/ran-from-checkout ]] || fail "3: the checkout's edited prune-backups.sh ran"

# 3b. The day's file left empty by a full disk or a power cut (or without its line end, or full of zeros) never stops the
# deployer: the tick goes on to the host report, runs the clean-up and writes the day again.
for bad in '' '2020-01-01' '\0\0\0\0'; do
  # shellcheck disable=SC2059 # the \0 are for printf to turn into zero bytes
  printf "$bad" >"$DAY"
  backup "$T/rebuild-old.sql.gz" "20 days ago"; rm -f "$D/outbox/host.json"; tick
  [[ -s $D/outbox/host.json ]] || fail "3b: no host report with the day's file holding '$bad'"
  [[ ! -e $T/rebuild-old.sql.gz && $(cat "$DAY") == "$(today)" ]] || fail "3b: with the day's file holding '$bad' the clean-up did not run or the day was not written again"
done
[[ -z $(find "$D/state" -name 'prune-backups.day?*') ]] || fail "3b: a temporary copy of the day's file was left behind"
# The new day goes in by a rename, so a write that fails leaves the old file whole. A folder in the temporary file's place
# makes that write fail (also for root, which a read-only folder would not).
echo 2020-01-01 >"$DAY"; mkdir "$DAY.new"; tick
[[ $(cat "$DAY") == 2020-01-01 ]] || fail "3b: a failed write left the day's file holding '$(cat "$DAY")'"
rmdir "$DAY.new"; tick
[[ $(cat "$DAY") == "$(today)" ]] || fail "3b: the day was not written once it could be"

# 4. The report carries the folder set only in .env (the daily file: 4 bytes) and the limit in use, 60 GiB.
grep -qF '"backups": {"totalBytes": 12, "limitBytes": 64424509440, "bossman": {"bytes": 4, "files": 1}, "rebuild": {"bytes": 4, "files": 1}, "daily": {"bytes": 4, "files": 1}}' "$D/outbox/host.json" || fail "4: the report's backups: $(grep -o '"backups.*' "$D/outbox/host.json")"

# 5. What the copy is started with: no file but 0, 1 and 2 (the tick holds the lock on fd 9, and 10 is open here too), an
# empty stdin, and no setting it does not read.
cp "$D/prune-backups.sh" "$T/good-copy"
# shellcheck disable=SC2016 # the stand-in's own variables
printf '#!/usr/bin/env bash\n[[ ${1:-} == --facts ]] && exit 0\nfds="$(find /proc/$$/fd -type l -printf "%%f %%l\\n")"\necho "$fds" >"%s/fds"\nenv >"%s/env"\ncat >"%s/stdin"\n' "$T" "$T" "$T" >"$D/prune-backups.sh"
rm -f "$DAY"
echo typed | env BOSSMAN_BACKUP_KEEP=15 SOME_TOKEN=not-for-the-clean-up "$D/host-deployer.sh" 10<"$T/meminfo" >"$T/out" 2>&1 || { cat "$T/out"; fail "5: the deployer exited non-zero"; }
[[ -s $T/fds ]] || fail "5: the copy did not run"
# Its own beside those three: the script bash reads, and the pipe the listing came through.
extra="$(grep -vE "^[012] | pipe:|^[0-9]+ $D/prune-backups\.sh$" "$T/fds" || true)"
[[ -z $extra ]] || fail "5: the clean-up inherited: $extra"
[[ ! -s $T/stdin ]] || fail "5: the clean-up could read the tick's stdin"
if grep -q SOME_TOKEN "$T/env"; then fail "5: the clean-up got the tick's whole environment"; fi
grep -qx "BOSSMAN_BACKUP_KEEP=15" "$T/env" || fail "5: a setting it reads was not passed on"
grep -qx "BOSSMAN_CHECKOUT=$T/src" "$T/env" || fail "5: it was not told where .env is"

# 6. A copy others can write to, or a link, is not run.
rm -f "$T/fds" "$DAY"; chmod 775 "$D/prune-backups.sh"; tick
[[ ! -e $T/fds ]] || fail "6: ran a copy its group can write"
mv "$D/prune-backups.sh" "$T/elsewhere.sh"; chmod 755 "$T/elsewhere.sh"; ln -s "$T/elsewhere.sh" "$D/prune-backups.sh"
rm -f "$DAY"; tick
[[ ! -e $T/fds ]] || fail "6: ran a link"
rm "$D/prune-backups.sh"; cp "$T/good-copy" "$D/prune-backups.sh"

# 7. A dry run leaves the backups and the day alone.
backup "$T/rebuild-old.sql.gz" "20 days ago"; rm -f "$DAY"
"$D/host-deployer.sh" --dry-run >"$T/out" 2>&1 || { cat "$T/out"; fail "7: dry run"; }
[[ -e $T/rebuild-old.sql.gz && ! -e $DAY ]] || fail "7: a dry run pruned"
echo "host-deployer-prune.test.sh: ok"
