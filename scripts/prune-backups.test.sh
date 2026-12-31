#!/usr/bin/env bash
# BOS-4053: checks scripts/prune-backups.sh across all rules:
#   - rebuild-*.sql.gz older than 7 days is removed when a newer dump exists;
#   - the newest dump of each kind (bossman, rebuild, daily) is never removed;
#   - nothing is removed when the newest daily dump is missing or over 24 hours old;
#   - count cap (14 per kind) and byte ceiling (balancing bossman and daily while dropping old rebuild first);
#   - --daily-only touches only daily-*.sql.gz; --dry-run changes nothing; idempotent on a second run;
#   - non-backup files and symlinks are never touched;
#   - surviving newest dump remains valid gzip SQL and passes scripts/restore-test.sh.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

make_gz() { # path bytes [touch_date]
  local p=$1 sz=$2 dt="${3:-}"
  mkdir -p "$(dirname "$p")"
  # Write valid gzip SQL padded with SQL comments to reach roughly the requested size.
  {
    printf 'CREATE TABLE IF NOT EXISTS check_restore (id int); INSERT INTO check_restore VALUES (1);\n'
    if ((sz > 0)); then
      # Non-compressible-ish deterministic padding via repeating comment lines so compressed size scales cleanly.
      awk -v n="$sz" 'BEGIN { s = "-- "; for (i = 1; i <= n; i++) printf "-- row %08d %08d\n", i, (i * 2654435761) % 100000000 }'
    fi
  } | gzip -1 >"$p"
  [[ -z $dt ]] || touch -d "$dt" "$p"
}

# ---------------------------------------------------------------------------
# 1. Safety guard: missing daily OR newest daily > 24h old -> NOTHING removed.
# ---------------------------------------------------------------------------
B1="$T/case1"; mkdir -p "$B1/daily"
make_gz "$B1/rebuild-2026-01-01-0000.sql.gz" 10 "20 days ago"
make_gz "$B1/rebuild-2026-01-02-0000.sql.gz" 10 "10 days ago"
for i in $(seq 1 16); do
  make_gz "$B1/bossman-2026-01-$(printf %02d "$i")-0000.sql.gz" 10 "$((20 - i)) days ago"
done
# 1a. No daily dump at all -> nothing deleted, even with a tiny byte ceiling.
before1="$(find "$B1" -type f | sort)"
# The exit code says it was skipped, so the deployer tries again the same day instead of counting the day as done.
rc=0; out="$(BOSSMAN_BACKUP_DIR="$B1" BOSSMAN_BACKUP_MAX_BYTES=1 bash "$here/prune-backups.sh")" || rc=$?
[[ $rc == 3 ]] || fail "1a: a skipped run ended with $rc, not 3"
[[ "$(find "$B1" -type f | sort)" == "$before1" ]] || fail "1a: deleted files when no daily dump exists"
[[ $out == *"skipped"* && $out == *"total"* ]] || fail "1a: missing skip/total log: $out"

# 1b. Newest daily dump is 25 hours old (> 24h) -> STILL nothing deleted.
make_gz "$B1/daily/daily-2026-01-19-0000.sql.gz" 10 "25 hours ago"
before1b="$(find "$B1" -type f | sort)"
rc=0; out="$(BOSSMAN_BACKUP_DIR="$B1" BOSSMAN_BACKUP_MAX_BYTES=1 bash "$here/prune-backups.sh")" || rc=$?
[[ $rc == 3 ]] || fail "1b: a skipped run ended with $rc, not 3"
[[ "$(find "$B1" -type f | sort)" == "$before1b" ]] || fail "1b: deleted files when newest daily dump is > 24h old"
[[ $out == *"older than 24h"* ]] || fail "1b: missing 24h guard log: $out"

# ---------------------------------------------------------------------------
# 2. rebuild-*.sql.gz older than 7 days removed when a newer dump exists,
#    while the newest rebuild-* is NEVER removed and recent rebuild-* stay.
# ---------------------------------------------------------------------------
B2="$T/case2"; mkdir -p "$B2/daily"
make_gz "$B2/daily/daily-fresh.sql.gz" 5 "2 hours ago"
make_gz "$B2/bossman-fresh.sql.gz" 5 "1 hour ago"
make_gz "$B2/rebuild-old-1.sql.gz" 5 "14 days ago"
make_gz "$B2/rebuild-old-2.sql.gz" 5 "10 days ago"
make_gz "$B2/rebuild-recent.sql.gz" 5 "3 days ago"
# Non-backup files and symlinks must never be touched.
printf 'keep\n' >"$B2/restore-test-1.sql.gz"
printf 'keep\n' >"$B2/before-restore-1.sql.gz"
printf 'keep\n' >"$B2/penpot-1.tar"
ln -s "$B2/restore-test-1.sql.gz" "$B2/rebuild-link.sql.gz"

# Dry run removes nothing.
out="$(BOSSMAN_BACKUP_DIR="$B2" BOSSMAN_BACKUP_MAX_GB=off bash "$here/prune-backups.sh" --dry-run)"
[[ -e $B2/rebuild-old-1.sql.gz && -e $B2/rebuild-old-2.sql.gz ]] || fail "2: --dry-run deleted files"
[[ $out == *"would remove"* ]] || fail "2: --dry-run did not report removals: $out"

# Real run: removes rebuild-old-1 and rebuild-old-2 (>7d), keeps rebuild-recent (3d), bossman-fresh, daily-fresh, and non-backups.
out="$(BOSSMAN_BACKUP_DIR="$B2" BOSSMAN_BACKUP_MAX_GB=off bash "$here/prune-backups.sh")"
[[ ! -e $B2/rebuild-old-1.sql.gz && ! -e $B2/rebuild-old-2.sql.gz ]] || fail "2: rebuild-* older than 7 days was not removed"
[[ -e $B2/rebuild-recent.sql.gz ]] || fail "2: rebuild-* younger than 7 days was removed"
[[ -e $B2/bossman-fresh.sql.gz && -e $B2/daily/daily-fresh.sql.gz ]] || fail "2: newest bossman/daily was removed"
for keep in restore-test-1.sql.gz before-restore-1.sql.gz penpot-1.tar; do
  [[ -e $B2/$keep ]] || fail "2: deleted non-backup file $keep"
done
[[ -L $B2/rebuild-link.sql.gz ]] || fail "2: touched symlink"

# 2b. When ALL rebuild-* are older than 7 days, the older ones go and the newest rebuild-* STILL stays.
B2b="$T/case2b"; mkdir -p "$B2b/daily"
make_gz "$B2b/daily/daily-fresh.sql.gz" 5 "1 hour ago"
make_gz "$B2b/rebuild-older.sql.gz" 5 "14 days ago"
make_gz "$B2b/rebuild-newest-but-old.sql.gz" 5 "9 days ago"
BOSSMAN_BACKUP_DIR="$B2b" BOSSMAN_BACKUP_MAX_GB=off bash "$here/prune-backups.sh" >/dev/null
[[ ! -e $B2b/rebuild-older.sql.gz ]] || fail "2b: older rebuild-* not removed"
[[ -e $B2b/rebuild-newest-but-old.sql.gz ]] || fail "2b: newest rebuild-* was removed"

# ---------------------------------------------------------------------------
# 3. Newest dump of each kind is NEVER removed, even under a 1-byte ceiling.
# ---------------------------------------------------------------------------
B3="$T/case3"; mkdir -p "$B3/daily"
make_gz "$B3/daily/daily-1.sql.gz" 20 "3 days ago"
make_gz "$B3/daily/daily-2.sql.gz" 20 "1 hour ago"
make_gz "$B3/bossman-1.sql.gz" 20 "3 days ago"
make_gz "$B3/bossman-2.sql.gz" 20 "1 hour ago"
make_gz "$B3/rebuild-1.sql.gz" 20 "2 days ago"
make_gz "$B3/rebuild-2.sql.gz" 20 "1 hour ago"
out="$(BOSSMAN_BACKUP_DIR="$B3" BOSSMAN_BACKUP_MAX_BYTES=1 bash "$here/prune-backups.sh")"
[[ -e $B3/daily/daily-2.sql.gz && ! -e $B3/daily/daily-1.sql.gz ]] || fail "3: daily newest not kept / older not trimmed"
[[ -e $B3/bossman-2.sql.gz && ! -e $B3/bossman-1.sql.gz ]] || fail "3: bossman newest not kept / older not trimmed"
[[ -e $B3/rebuild-2.sql.gz && ! -e $B3/rebuild-1.sql.gz ]] || fail "3: rebuild newest not kept / older not trimmed"
[[ $out == *"keeping newest of each kind"* ]] || fail "3: expected ceiling warning when newest alone exceeds cap: $out"

# ---------------------------------------------------------------------------
# 4. Count cap (14 per kind) when byte ceiling is high/off.
# ---------------------------------------------------------------------------
B4="$T/case4"; mkdir -p "$B4/daily"
for i in $(seq 1 16); do
  make_gz "$B4/bossman-$(printf %02d "$i").sql.gz" 2 "$((17 - i)) hours ago"
  make_gz "$B4/daily/daily-$(printf %02d "$i").sql.gz" 2 "$((17 - i)) hours ago"
done
BOSSMAN_BACKUP_DIR="$B4" BOSSMAN_BACKUP_MAX_GB=off bash "$here/prune-backups.sh" >/dev/null
[[ $(find "$B4" -maxdepth 1 -name 'bossman-*.sql.gz' | wc -l) -eq 14 ]] || fail "4: bossman count not capped at 14"
[[ $(find "$B4/daily" -maxdepth 1 -name 'daily-*.sql.gz' | wc -l) -eq 14 ]] || fail "4: daily count not capped at 14"
[[ -e $B4/bossman-16.sql.gz && ! -e $B4/bossman-01.sql.gz ]] || fail "4: wrong bossman files pruned"
[[ -e $B4/daily/daily-16.sql.gz && ! -e $B4/daily/daily-01.sql.gz ]] || fail "4: wrong daily files pruned"

# ---------------------------------------------------------------------------
# 5. Byte ceiling trims rebuild first, then balances bossman and daily so
#    frequent deploys do not wipe out daily history.
# ---------------------------------------------------------------------------
B5="$T/case5"; mkdir -p "$B5/daily"
# 6 bossman dumps (~10 KiB each), 6 daily dumps (~10 KiB each), 2 recent rebuild dumps (~10 KiB each).
for i in $(seq 1 6); do
  make_gz "$B5/bossman-$(printf %02d "$i").sql.gz" 800 "$((7 - i)) hours ago"
  make_gz "$B5/daily/daily-$(printf %02d "$i").sql.gz" 800 "$(( (6 - i) * 24 + 1 )) hours ago"
done
make_gz "$B5/rebuild-01.sql.gz" 800 "2 days ago"
make_gz "$B5/rebuild-02.sql.gz" 800 "1 day ago"
one_sz="$(stat -c %s "$B5/bossman-06.sql.gz")"
# Cap at ~7 files' worth: should keep 1 rebuild + ~3 bossman + ~3 daily (total <= cap).
cap=$((one_sz * 7))
BOSSMAN_BACKUP_DIR="$B5" BOSSMAN_BACKUP_MAX_BYTES="$cap" bash "$here/prune-backups.sh" >/dev/null
tot="$(find "$B5" -type f -name '*.sql.gz' -printf '%s\n' | awk '{ s += $1 } END { printf "%.0f", s + 0 }')"
((tot <= cap)) || fail "5: total $tot exceeded byte ceiling $cap"
rb_c="$(find "$B5" -maxdepth 1 -name 'rebuild-*.sql.gz' | wc -l)"
bm_c="$(find "$B5" -maxdepth 1 -name 'bossman-*.sql.gz' | wc -l)"
dy_c="$(find "$B5/daily" -maxdepth 1 -name 'daily-*.sql.gz' | wc -l)"
[[ $rb_c -eq 1 ]] || fail "5: expected 1 rebuild kept, got $rb_c"
((bm_c >= 2 && dy_c >= 2)) || fail "5: byte ceiling did not balance bossman ($bm_c) and daily ($dy_c)"
# Idempotent: a second run deletes nothing.
out2="$(BOSSMAN_BACKUP_DIR="$B5" BOSSMAN_BACKUP_MAX_BYTES="$cap" bash "$here/prune-backups.sh")"
[[ $out2 != *"removing"* ]] || fail "5: second run was not idempotent: $out2"
# It trims to under the ceiling with room for one more daily backup: the next one does not put the total over it (which
# would raise the alert every day until the next prune).
make_gz "$B5/daily/daily-07.sql.gz" 800 "1 minute ago"
tot="$(find "$B5" -type f -name '*.sql.gz' -printf '%s\n' | awk '{ s += $1 } END { printf "%.0f", s + 0 }')"
((tot <= cap)) || fail "5: the next daily backup put the total ($tot) over the ceiling ($cap)"
rm "$B5/daily/daily-07.sql.gz"

# ---------------------------------------------------------------------------
# 6. --daily-only touches ONLY daily-*.sql.gz (leaves bossman-*, rebuild-* alone).
# ---------------------------------------------------------------------------
B6="$T/case6"; mkdir -p "$B6"
for i in $(seq 1 5); do
  make_gz "$B6/daily-$(printf %02d "$i").sql.gz" 5 "$((6 - i)) hours ago"
done
make_gz "$B6/bossman-old.sql.gz" 5 "20 days ago"
make_gz "$B6/rebuild-old.sql.gz" 5 "20 days ago"
BOSSMAN_BACKUP_DIR="$B6" BOSSMAN_BACKUP_KEEP=3 BOSSMAN_BACKUP_MAX_GB=off bash "$here/prune-backups.sh" --daily-only >/dev/null
[[ $(find "$B6" -maxdepth 1 -name 'daily-*.sql.gz' | wc -l) -eq 3 ]] || fail "6: --daily-only did not prune daily to 3"
[[ -e $B6/bossman-old.sql.gz && -e $B6/rebuild-old.sql.gz ]] || fail "6: --daily-only touched non-daily files"

# ---------------------------------------------------------------------------
# 6b. Settings kept only in the checkout's .env count too. The daily service gets BOSSMAN_BACKUP_KEEP from there
#     through Compose, so an update that read only its own environment would cut the same daily folder to 14.
# ---------------------------------------------------------------------------
C6="$T/case6b"; mkdir -p "$C6/src/scripts"
cp "$here/prune-backups.sh" "$C6/src/scripts/"
make_daily16() { # folder
  rm -rf "$1"
  for i in $(seq 1 16); do make_gz "$1/daily-$(printf %02d "$i").sql.gz" 2 "$((17 - i)) hours ago"; done
}
count_daily() { find "$1" -maxdepth 1 -name 'daily-*.sql.gz' | wc -l; }
prune6() { env -u BOSSMAN_BACKUP_KEEP -u BOSSMAN_BACKUP_MAX_GB -u BOSSMAN_BACKUP_DIR "$@" bash "$C6/src/scripts/prune-backups.sh"; }
# The last KEEP line counts, with quotes, "export" and a comment accepted; the file is read, never run.
# shellcheck disable=SC2016 # the $( ) is text for the file on purpose
printf 'BOSSMAN_BACKUP_KEEP=3\nexport BOSSMAN_BACKUP_KEEP="15" # more history\nX=$(touch %s/ran)\n' "$C6" >"$C6/src/.env"
make_daily16 "$C6/daily"
prune6 >/dev/null
[[ $(count_daily "$C6/daily") -eq 15 ]] || fail "6b: BOSSMAN_BACKUP_KEEP=15 in .env kept $(count_daily "$C6/daily") daily backups, not 15"
[[ ! -e $C6/ran ]] || fail "6b: .env was run"
# A value in the environment wins over the file; a value that is no number falls back to 14.
prune6 BOSSMAN_BACKUP_KEEP=5 >/dev/null
[[ $(count_daily "$C6/daily") -eq 5 ]] || fail "6b: the environment did not win over .env"
echo 'BOSSMAN_BACKUP_KEEP=lots' >"$C6/src/.env"; make_daily16 "$C6/daily"
prune6 >/dev/null
[[ $(count_daily "$C6/daily") -eq 14 ]] || fail "6b: a bad BOSSMAN_BACKUP_KEEP did not fall back to 14"
# The size limit is read the same way.
echo 'BOSSMAN_BACKUP_MAX_GB=60' >"$C6/src/.env"
out="$(prune6)"; [[ $out == *"ceiling 60.00 GiB"* ]] || fail "6b: BOSSMAN_BACKUP_MAX_GB in .env was not used: $out"
# BOSSMAN_BACKUP_DIR only in .env: Compose puts daily/ there while a script run by hand uses the install folder. The daily
# backups are found where they are (also with a path relative to the checkout), so the prune still works.
for d in "$C6/elsewhere" ../elsewhere; do
  echo "BOSSMAN_BACKUP_DIR=$d" >"$C6/src/.env"; rm -rf "$C6/daily"; mkdir "$C6/daily"
  make_daily16 "$C6/elsewhere/daily"
  prune6 BOSSMAN_BACKUP_DIR="$C6" >/dev/null
  [[ $(count_daily "$C6/elsewhere/daily") -eq 14 ]] || fail "6b: daily backups in the .env folder ($d) were not found"
done

# 6c. --daily-only sees one folder of three, so it has no size limit of its own: 30 daily backups kept on purpose stay,
#     however big. The script names the limit it works with, so the test reads that instead of making 60 GiB of files.
B6c="$T/case6c"; mkdir -p "$B6c"
for i in $(seq 1 30); do make_gz "$B6c/daily-$(printf %02d "$i").sql.gz" 2 "$((31 - i)) hours ago"; done
daily6() { env -u BOSSMAN_BACKUP_MAX_GB BOSSMAN_BACKUP_DIR="$B6c" BOSSMAN_BACKUP_KEEP=30 "$@" bash "$here/prune-backups.sh" --daily-only; }
out="$(daily6)"
[[ $(count_daily "$B6c") -eq 30 && $out == *"ceiling off"* ]] || fail "6c: 30 daily backups asked for, $(count_daily "$B6c") kept: $out"
out="$(daily6 BOSSMAN_DAILY_BACKUP_MAX_GB=17)"; [[ $out == *"ceiling 17.00 GiB"* ]] || fail "6c: a limit set for the folder alone was not used: $out"

# 6d. A copy of the script outside the checkout (the host deployer's, owned by root) reads the .env of BOSSMAN_CHECKOUT.
# --facts prints sizes, counts and the limit in use from the same folders, and removes nothing, daily backup or not.
mkdir -p "$T/copy"; cp "$here/prune-backups.sh" "$T/copy/"
F6="$T/case6d"; mkdir -p "$F6/src" "$F6/else/daily"
printf '1234567890' >"$F6/bossman-1.sql.gz"; printf '12345' >"$F6/bossman-2.sql.gz"; printf '1234567' >"$F6/rebuild-1.sql.gz"
printf '12345678901234567890' >"$F6/else/daily/daily-1.sql.gz"; touch -d "9 days ago" "$F6/else/daily/daily-1.sql.gz"
facts6() { env -u BOSSMAN_BACKUP_KEEP -u BOSSMAN_BACKUP_MAX_GB BOSSMAN_CHECKOUT="$F6/src" BOSSMAN_BACKUP_DIR="$F6" "$@" bash "$T/copy/prune-backups.sh" --facts; }
got="$(facts6)"; [[ $got == "15:2:7:1:0:0:37580963840" ]] || fail "6d: facts with no .env: $got"
printf 'BOSSMAN_BACKUP_DIR=%s\nBOSSMAN_BACKUP_MAX_GB=60\n' "$F6/else" >"$F6/src/.env"
got="$(facts6)"; [[ $got == "15:2:7:1:20:1:64424509440" ]] || fail "6d: facts with the folder and a 60 GiB limit in .env: $got"
got="$(facts6 BOSSMAN_BACKUP_MAX_GB=off)"; [[ $got == "15:2:7:1:20:1:0" ]] || fail "6d: facts with the limit off: $got"
got="$(facts6 BOSSMAN_BACKUP_MAX_GB=08)"; [[ $got == "15:2:7:1:20:1:8589934592" ]] || fail "6d: 08 is 8 GiB: $got"
[[ $(find "$F6" -name '*.sql.gz' | wc -l) -eq 4 ]] || fail "6d: --facts removed something"

# 6e. The backup folder was moved in .env after daily backups had been made: old ones stay behind in the default folder and
#     the fresh ones land in the new one. The fresh one counts for rule 1, both folders count in the sizes, and the ones left
#     behind age out like any other daily backup.
F7="$T/case6e"; mkdir -p "$F7/src" "$F7/new"
echo "BOSSMAN_BACKUP_DIR=$F7/new" >"$F7/src/.env"
moved() { env -u BOSSMAN_BACKUP_KEEP -u BOSSMAN_BACKUP_MAX_GB BOSSMAN_CHECKOUT="$F7/src" BOSSMAN_BACKUP_DIR="$F7" "$@"; }
for i in $(seq 1 3); do make_gz "$F7/daily/daily-old-$i.sql.gz" 2 "$((33 - i)) days ago"; done
for i in $(seq 1 13); do make_gz "$F7/new/daily/daily-new-$(printf %02d "$i").sql.gz" 2 "$((14 - i)) hours ago"; done
for i in $(seq 1 20); do make_gz "$F7/bossman-$(printf %02d "$i").sql.gz" 2 "$((21 - i)) hours ago"; done
make_gz "$F7/rebuild-1.sql.gz" 2 "20 days ago"; make_gz "$F7/rebuild-2.sql.gz" 2 "9 days ago"
got="$(moved bash "$here/prune-backups.sh" --facts | cut -d: -f6)"
[[ $got == 16 ]] || fail "6e: the report counts $got daily backups, not the 16 in both folders"
rc=0; out="$(moved bash "$here/prune-backups.sh")" || rc=$?
[[ $rc == 0 ]] || fail "6e: the clean-up ended with $rc after the backup folder was moved: $out"
[[ $(find "$F7" -maxdepth 1 -name 'bossman-*' | wc -l) -eq 14 && ! -e $F7/rebuild-1.sql.gz ]] || fail "6e: update backups were not cleaned up after the move"
[[ $(count_daily "$F7/new/daily") -eq 13 ]] || fail "6e: a fresh daily backup went while an older one was kept"
[[ $(count_daily "$F7/daily") -eq 1 && -e $F7/daily/daily-old-3.sql.gz ]] || fail "6e: the daily backups left behind did not age out"
# The same folder reached twice (here daily/ is a link to the new disk) is counted once, and a link is followed.
rm -r "$F7/daily"; ln -s "$F7/new/daily" "$F7/daily"
for env in "BOSSMAN_BACKUP_DIR=$F7/new" ""; do
  echo "$env" >"$F7/src/.env"
  got="$(moved bash "$here/prune-backups.sh" --facts | cut -d: -f6)"
  [[ $got == 13 ]] || fail "6e: daily/ as a link (.env: '$env') counts $got daily backups, not 13"
done

# 6f. A file name cannot run a command or name another file. The clean-up runs as root, and whoever can write to the backup
#     folder chooses the names: with a line break in one, the text after it used to be read as a record of its own, its
#     "size" went into bash arithmetic (which runs a command inside an array index) and its path went on the removal list.
E6="$T/case6f"; mkdir -p "$E6/src" "$E6/run/daily"
for kind in bossman rebuild daily/daily; do
  for i in $(seq 1 3); do make_gz "$E6/$kind-$i.sql.gz" 5 "$((4 - i)) hours ago"; done
  # shellcheck disable=SC2016 # the $( ) is text for the name on purpose; no "/" can be in a name
  : >"$E6/$kind-"$'x\n1 BASH_SOURCE[$(touch${IFS}ran-by-a-name)] victim-'"${kind##*/}.sql.gz"
  : >"$E6/$kind-"$'y\n1 5 victim-'"${kind##*/}.sql.gz"
  : >"$E6/run/victim-${kind##*/}.sql.gz"
done
prune6f() { (cd "$E6/run" && env -u BOSSMAN_BACKUP_KEEP BOSSMAN_CHECKOUT="$E6/src" BOSSMAN_BACKUP_DIR="$E6" BOSSMAN_BACKUP_MAX_BYTES="$1" bash "$here/prune-backups.sh"); }
rc=0; out="$(prune6f 1000000 2>&1)" || rc=$?
[[ -z $(find "$E6" -name 'ran-by-a-name') ]] || fail "6f: a file name ran a command"
[[ $rc == 0 ]] || fail "6f: a crafted file name stopped the clean-up ($rc): $out"
out="$(prune6f 1 2>&1)" || fail "6f: a crafted file name stopped the clean-up: $out"
[[ -z $(find "$E6" -name 'ran-by-a-name') ]] || fail "6f: a file name ran a command"
for kind in bossman rebuild daily/daily; do
  [[ -e $E6/run/victim-${kind##*/}.sql.gz ]] || fail "6f: a file name took a file outside the backup folders with it"
  [[ -e $E6/$kind-3.sql.gz && ! -e $E6/$kind-1.sql.gz && ! -e $E6/$kind-2.sql.gz ]] || fail "6f: normal clean-up of $kind- files did not go on"
done

# 6g. A long list does not stop the clean-up. The newest file was read with "printf list | head -n 1": head may leave before
#     printf is done, and under pipefail the script then ended with 141 and removed nothing. With a list far longer than a
#     pipe holds (64 KiB) that happens every time, with a short one now and then. Each kind has a folder of its own, so the
#     one read first cannot hide the others.
long="$(printf 'x%.0s' $(seq 1 150))"
for kind in daily/daily bossman rebuild; do
  G6="$T/case6g-${kind##*/}"; mkdir -p "$G6/src" "$G6/daily"
  (cd "$G6" && seq -f "$kind-$long-%04g.sql.gz" 1 2000 | xargs touch -d "2 hours ago")
  : >"$G6/daily/daily-fresh.sql.gz"
  rc=0; out="$(env -u BOSSMAN_BACKUP_KEEP -u BOSSMAN_BACKUP_MAX_GB BOSSMAN_CHECKOUT="$G6/src" BOSSMAN_BACKUP_DIR="$G6" bash "$here/prune-backups.sh" --dry-run)" || rc=$?
  [[ $rc == 0 ]] || fail "6g: the clean-up ended with $rc on 2000 $kind- files"
  want=1986; [[ $kind != daily/daily ]] || want=1987 # all but 14; the fresh daily backup is one of the 14
  got="$(grep -c 'would remove' <<<"$out")" || true
  [[ $got == "$want" ]] || fail "6g: $got of 2000 $kind- files would go, not $want"
done

# ---------------------------------------------------------------------------
# 7. Post-prune restore drill: surviving newest dump passes gzip -t and
#    scripts/restore-test.sh (Criterion 3).
# ---------------------------------------------------------------------------
R7="$T/restore7"; mkdir -p "$R7/bin"
cat >"$R7/bin/docker" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  *"df -Pk"*) printf "Filesystem 1024-blocks Used Available Capacity Mounted\nx 100 1 1000000 1%% /\n" ;;
  *"SELECT pg_database_size"*) echo 1000000 ;;
  *"LEFT JOIN"*) echo 0 ;;
  *"-c SELECT count"*) echo 5 ;;
  *"__drizzle_migrations"*) echo 48 ;;
  *"pg_size_pretty"*) echo 10MB ;;
  *"-d bossman_restore_test"*) grep -q "CREATE TABLE IF NOT EXISTS check_restore" || exit 1 ;;
esac
FAKE
chmod +x "$R7/bin/docker"
touch "$R7/docker-compose.yml"
gzip -t "$B5/bossman-06.sql.gz" || fail "7: surviving newest bossman dump failed gzip -t"
gzip -t "$B5/daily/daily-06.sql.gz" || fail "7: surviving newest daily dump failed gzip -t"
(cd "$R7" && PATH="$R7/bin:$PATH" BOSSMAN_BACKUP_DIR="$B5" "$here/restore-test.sh" >"$R7/out") || fail "7: restore-test.sh failed on post-prune backup folder"
grep -q "^OK:" "$R7/out" || fail "7: restore-test.sh did not print OK: $(cat "$R7/out")"

echo "prune-backups.test.sh: ok"
