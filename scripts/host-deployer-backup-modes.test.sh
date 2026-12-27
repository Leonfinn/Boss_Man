#!/usr/bin/env bash
# BOS-4367: manual pre-switch/rebuild/restore/Penpot dump commands write mode 600 under umask 022,
# and host-deployer.sh tightens existing world- or group-readable backup dumps to 600 on its next
# tick (without following symlinks, recursing, touching unrelated files, or acting in a folder
# another user can write).
# Run: scripts/host-deployer-backup-modes.test.sh
set -Eeuo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/.." && pwd)"
T="$(mktemp -d)"
last_err=""; failed_loud=""
trap '[[ $BASHPID != "$$" ]] || last_err="line $LINENO: $BASH_COMMAND"' ERR
on_exit() {
  local rc=$?
  if ((rc != 0)) && [[ -z $failed_loud && -n $last_err ]]; then
    echo "FAIL: the suite stopped (exit $rc) on $last_err"
  fi
  rm -rf "$T"
}
trap on_exit EXIT
fail() { failed_loud=1; echo "FAIL: $*"; [[ ! -f $T/out ]] || cat "$T/out"; exit 1; }

# ---------------------------------------------------------------------------
# Part A: Every manual backup command in deploy.sh and docs/ creates mode 600
# under a default umask 022.
# ---------------------------------------------------------------------------
mkdir -p "$T/bin" "$T/manual/src" "$T/manual/src2" "$T/manual/penpot"
cat >"$T/bin/docker" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  *pg_dump*) printf '%s\n' '-- fake sql dump' ;;
  *"tar -C /assets -czf - ."*)
    # Emit a valid small gzipped tar archive to stdout.
    d="$(mktemp -d)"
    printf 'asset\n' >"$d/a.txt"
    tar -C "$d" -czf - .
    rm -rf "$d"
    ;;
  *"tar -C /assets -czf /out/"*)
    # Old insecure form: writes directly inside the mounted folder under default umask 022.
    out_dir=""
    prev=""
    for arg in "$@"; do
      if [[ $prev == -v && $arg == *:/out ]]; then out_dir="${arg%:/out}"; fi
      prev="$arg"
    done
    d="$(mktemp -d)"
    printf 'asset\n' >"$d/a.txt"
    (umask 022; tar -C "$d" -czf "$out_dir/penpot-assets.tar.gz" .)
    rm -rf "$d"
    ;;
  *) echo "unexpected docker args: $*" >&2; exit 1 ;;
esac
STUB
chmod +x "$T/bin/docker"

check_mode_600() { # path label
  local f="$1" label="$2" m
  [[ -f $f && -s $f ]] || fail "$label did not write a non-empty file ($f)"
  gzip -t "$f" || fail "$label wrote damaged gzip ($f)"
  m="$(stat -c %a "$f")"
  [[ $m == 600 ]] || fail "$label wrote mode $m, expected 600 ($f)"
}

# 1. docs/06-install-truenas.md: before-bluegreen.sql.gz
cmd_bg="$(grep -m1 'pg_dump.*before-bluegreen\.sql\.gz' "$root/docs/06-install-truenas.md" || true)"
[[ -n $cmd_bg ]] || fail "docs/06-install-truenas.md lacks before-bluegreen.sql.gz pg_dump line"
cmd_bg="${cmd_bg//\/mnt\/tank\/apps\/boss-man/$T/manual}"
(cd "$T/manual/src" && umask 022 && PATH="$T/bin:$PATH" sh -c "$cmd_bg" >"$T/out" 2>&1) || fail "before-bluegreen command failed"
check_mode_600 "$T/manual/before-bluegreen.sql.gz" "docs/06-install-truenas.md before-bluegreen"

# 2. docs/06-install-truenas.md: before-rebuild.sql.gz
cmd_rb="$(grep -m1 'pg_dump.*before-rebuild\.sql\.gz' "$root/docs/06-install-truenas.md" || true)"
[[ -n $cmd_rb ]] || fail "docs/06-install-truenas.md lacks before-rebuild.sql.gz pg_dump line"
cmd_rb="${cmd_rb//\/mnt\/tank\/apps\/boss-man/$T/manual}"
(cd "$T/manual/src" && umask 022 && PATH="$T/bin:$PATH" sh -c "$cmd_rb" >"$T/out" 2>&1) || fail "before-rebuild command failed"
check_mode_600 "$T/manual/before-rebuild.sql.gz" "docs/06-install-truenas.md before-rebuild"

# 3. docs/23-updating.md: before-restore-*.sql.gz
cmd_upd="$(grep -m1 'pg_dump.*before-restore-' "$root/docs/23-updating.md" || true)"
[[ -n $cmd_upd ]] || fail "docs/23-updating.md lacks before-restore- pg_dump line"
(cd "$T/manual/src" && umask 022 && PATH="$T/bin:$PATH" sh -c "$cmd_upd" >"$T/out" 2>&1) || fail "docs/23-updating.md before-restore command failed"
f_upd="$(find "$T/manual" -maxdepth 1 -type f -name 'before-restore-*.sql.gz' -print -quit)"
check_mode_600 "$f_upd" "docs/23-updating.md before-restore"

# 4. scripts/deploy.sh: print_rollback_help() before-restore- line
raw_dep="$(grep -m1 'pg_dump.*before-restore-' "$here/deploy.sh" || true)"
[[ -n $raw_dep ]] || fail "scripts/deploy.sh lacks before-restore- pg_dump line"
cmd_dep="$(sed -E 's/^[[:space:]]*say[[:space:]]+"[[:space:]]*//; s/"[[:space:]]*$//; s/\\\$/$/g' <<<"$raw_dep")"
mkdir -p "$T/manual/dep/src"
(cd "$T/manual/dep/src" && umask 022 && PATH="$T/bin:$PATH" sh -c "$cmd_dep" >"$T/out" 2>&1) || fail "scripts/deploy.sh before-restore command failed"
f_dep="$(find "$T/manual/dep" -maxdepth 1 -type f -name 'before-restore-*.sql.gz' -print -quit)"
check_mode_600 "$f_dep" "scripts/deploy.sh rollback help before-restore"

# 5. docs/15-penpot.md: manual penpot-db.sql.gz and penpot-assets.tar.gz
cmd_pdb="$(grep -m1 'pg_dump.*penpot-db\.sql\.gz' "$root/docs/15-penpot.md" || true)"
[[ -n $cmd_pdb ]] || fail "docs/15-penpot.md lacks penpot-db.sql.gz pg_dump line"
(cd "$T/manual/penpot" && umask 022 && PATH="$T/bin:$PATH" sh -c "$cmd_pdb" >"$T/out" 2>&1) || fail "docs/15-penpot.md penpot-db command failed"
check_mode_600 "$T/manual/penpot/penpot-db.sql.gz" "docs/15-penpot.md penpot-db"

cmd_pa="$(grep -m1 'busybox tar.*penpot-assets\.tar\.gz' "$root/docs/15-penpot.md" || true)"
[[ -n $cmd_pa ]] || fail "docs/15-penpot.md lacks penpot-assets.tar.gz tar line"
(cd "$T/manual/penpot" && umask 022 && PATH="$T/bin:$PATH" sh -c "$cmd_pa" >"$T/out" 2>&1) || fail "docs/15-penpot.md penpot-assets command failed"
check_mode_600 "$T/manual/penpot/penpot-assets.tar.gz" "docs/15-penpot.md penpot-assets"

# 6. docs/29-tune-and-troubleshoot.md: lock-down find commands cover before-*, db-backup-before-* and opencode-data-backup-*
for pat in "before-*.sql.gz" "db-backup-before-*.sql.gz" "opencode-data-backup-*.tar.gz"; do
  [[ $(grep -cF -- "$pat" "$root/docs/29-tune-and-troubleshoot.md") -ge 2 ]] || fail "docs/29-tune-and-troubleshoot.md lock-down find lacks $pat"
done

# ---------------------------------------------------------------------------
# Part B: host-deployer.sh tightens existing world-/group-readable backups
# on its next tick (default layout, custom BOSSMAN_BACKUP_DIR, safety guards).
# ---------------------------------------------------------------------------
INSTALL="$T/install"
D="$INSTALL/deployer"
export BOSSMAN_DEPLOYER="$D"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
mkdir -p "$D/inbox" "$D/outbox" "$INSTALL/sub" "$T/outside"
chmod 755 "$INSTALL"
git init -q -b main "$INSTALL/src"
mkdir -p "$INSTALL/src/scripts"
cp "$here/host-report.sh" "$INSTALL/src/scripts/host-report.sh"
chmod +x "$INSTALL/src/scripts/host-report.sh"
git -C "$INSTALL/src" add scripts/host-report.sh
git -C "$INSTALL/src" commit -q -m base
printf 'REPO=%s\nAVAILABLE_REFRESH_SECONDS=0\nWATCH_ENABLED=0\n' "$INSTALL/src" >"$D/host.conf"
chmod 600 "$D/host.conf"

tick() { "$here/host-deployer.sh" "$@" >"$T/out" 2>&1 || fail "host-deployer $* exited non-zero"; }
has() { grep -qF -- "$2" "$1" || fail "$1 lacks: $2"; }
hasnt() { ! grep -qF -- "$2" "$1" || fail "$1 should not have: $2"; }
mode_of() { stat -c %a "$1"; }

# Seed world- and group-readable backup dumps that must be tightened.
loose_644=(
  before-bluegreen.sql.gz
  before-rebuild.sql.gz
  before-blue-rebuild.sql.gz
  db-backup-before-abcd1234.sql.gz
  bossman-2026-10-01-0000.sql.gz
  rebuild-2026-10-01-0000.sql.gz
  restore-test-2026-10-01-000000.sql.gz
  opencode-data-backup-2026-10-21-1038.tar.gz
)
for n in "${loose_644[@]}"; do
  printf 'dump\n' >"$INSTALL/$n"
  chmod 644 "$INSTALL/$n"
done
printf 'dump\n' >"$INSTALL/before-restore-2026-12-17-1200.sql.gz"
chmod 640 "$INSTALL/before-restore-2026-12-17-1200.sql.gz"

# Boundary fixtures that must NOT be changed.
printf 'private\n' >"$INSTALL/before-already-private.sql.gz"; chmod 600 "$INSTALL/before-already-private.sql.gz"
printf '{}\n' >"$INSTALL/deploy-status.json"; chmod 644 "$INSTALL/deploy-status.json"
printf 'keep\n' >"$INSTALL/notes.txt"; chmod 644 "$INSTALL/notes.txt"
printf 'outside\n' >"$T/outside/target.sql.gz"; chmod 644 "$T/outside/target.sql.gz"
ln -s "$T/outside/target.sql.gz" "$INSTALL/before-link.sql.gz"
printf 'nested\n' >"$INSTALL/sub/before-nested.sql.gz"; chmod 644 "$INSTALL/sub/before-nested.sql.gz"
if ((EUID == 0)); then
  # This checkout is root-owned, so the deployer runs its reporter as "nobody". Like a real install's
  # layout, the temporary parent, deployer folder and reporter path must be traversable/readable by
  # that account (mktemp defaults to 700).
  chmod 755 "$T" "$D" "$D/outbox" "$INSTALL/src" "$INSTALL/src/scripts" "$INSTALL/src/scripts/host-report.sh"
  printf 'foreign\n' >"$INSTALL/before-other-owner.sql.gz"
  chown "${BOSSMAN_TEST_OWNER:-nobody}" "$INSTALL/before-other-owner.sql.gz"
  chmod 644 "$INSTALL/before-other-owner.sql.gz"
else
  echo "skipped: not root (the foreign-owner backup test runs on GitHub)"
fi

# 1. --dry-run reports what it would tighten and changes nothing.
tick --dry-run
for n in "${loose_644[@]}"; do
  has "$T/out" "[dry-run] would tighten backup file $n from mode 644 to 600"
  [[ $(mode_of "$INSTALL/$n") == 644 ]] || fail "dry run changed mode of $n"
done
has "$T/out" "[dry-run] would tighten backup file before-restore-2026-12-17-1200.sql.gz from mode 640 to 600"
[[ $(mode_of "$INSTALL/before-restore-2026-12-17-1200.sql.gz") == 640 ]] || fail "dry run changed 640 file"
hasnt "$T/out" "before-already-private.sql.gz"
hasnt "$T/out" "before-link.sql.gz"
[[ ! -e $D/deployer.log ]] || hasnt "$D/deployer.log" "Tightened backup file"

# 2. --report is read-only and does not tighten backups.
tick --report
[[ $(mode_of "$INSTALL/before-bluegreen.sql.gz") == 644 ]] || fail "--report tightened backups"

# 3. A tick that does not hold $D/lock tightens nothing.
exec 8>"$D/lock"
flock -n 8 || fail "could not take the lock for the test"
tick
[[ $(mode_of "$INSTALL/before-bluegreen.sql.gz") == 644 ]] || fail "a tick without the lock tightened backups"
exec 8>&-

# 4. Real tick tightens all matching loose files to 600 and leaves everything else alone.
tick
for n in "${loose_644[@]}"; do
  [[ $(mode_of "$INSTALL/$n") == 600 ]] || fail "$n was not tightened to 600 (got $(mode_of "$INSTALL/$n"))"
  has "$T/out" "Tightened backup file $n from mode 644 to 600"
  has "$D/deployer.log" "Tightened backup file $n from mode 644 to 600"
done
[[ $(mode_of "$INSTALL/before-restore-2026-12-17-1200.sql.gz") == 600 ]] || fail "640 file was not tightened"
has "$T/out" "Tightened backup file before-restore-2026-12-17-1200.sql.gz from mode 640 to 600"
hasnt "$T/out" "before-already-private.sql.gz"
[[ $(mode_of "$INSTALL/before-already-private.sql.gz") == 600 ]] || fail "already-private file mode changed"
[[ $(mode_of "$INSTALL/deploy-status.json") == 644 ]] || fail "unrelated deploy-status.json was touched"
[[ $(mode_of "$INSTALL/notes.txt") == 644 ]] || fail "unrelated notes.txt was touched"
[[ -L $INSTALL/before-link.sql.gz ]] || fail "symlink was removed"
[[ $(mode_of "$T/outside/target.sql.gz") == 644 ]] || fail "followed symlink and tightened target"
[[ $(mode_of "$INSTALL/sub/before-nested.sql.gz") == 644 ]] || fail "recursed into subdirectory"
if ((EUID == 0)); then
  [[ $(mode_of "$INSTALL/before-other-owner.sql.gz") == 644 ]] || fail "root tightened a file owned by another user"
fi
[[ -f $D/state/tick ]] || fail "tick did not complete (no heartbeat)"

# 5. Second tick is a quiet no-op.
tick
hasnt "$T/out" "Tightened backup file"

# 6. Explicit BOSSMAN_BACKUP_DIR works too.
mkdir -p "$T/custom-backups"; chmod 755 "$T/custom-backups"
printf 'dump\n' >"$T/custom-backups/before-custom.sql.gz"; chmod 644 "$T/custom-backups/before-custom.sql.gz"
BOSSMAN_BACKUP_DIR="$T/custom-backups" "$here/host-deployer.sh" >"$T/out" 2>&1 || fail "custom backup dir tick failed"
[[ $(mode_of "$T/custom-backups/before-custom.sql.gz") == 600 ]] || fail "custom BOSSMAN_BACKUP_DIR file was not tightened"
has "$T/out" "Tightened backup file before-custom.sql.gz from mode 644 to 600"

# 7. Group- or world-writable backup folder is skipped (prevents symlink races) and does not break the tick.
mkdir -p "$T/unsafe-backups"; chmod 775 "$T/unsafe-backups"
printf 'dump\n' >"$T/unsafe-backups/before-unsafe.sql.gz"; chmod 644 "$T/unsafe-backups/before-unsafe.sql.gz"
rm -f "$D/state/tick"
BOSSMAN_BACKUP_DIR="$T/unsafe-backups" "$here/host-deployer.sh" >"$T/out" 2>&1 || fail "unsafe backup dir tick failed"
[[ $(mode_of "$T/unsafe-backups/before-unsafe.sql.gz") == 644 ]] || fail "tightened file inside group-writable directory"
[[ -f $D/state/tick ]] || fail "tick failed when skipping group-writable backup dir"

echo "host-deployer-backup-modes.test.sh: ok"
