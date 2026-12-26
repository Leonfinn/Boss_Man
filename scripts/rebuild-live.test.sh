#!/usr/bin/env bash
# rebuild-live.sh against a fake docker: it rebuilds the colour the proxy names, signals it, and waits
# until it leads at the checkout's commit; a failed build stops before anything restarts; a server
# that stays on standby is asked again and the script fails loudly. Run: scripts/rebuild-live.test.sh
umask 022 # a default host umask: the script must tighten backups itself
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*"; cat "$T/out" 2>/dev/null; exit 1; }
# BOS-3774: what the owner reads has no "colour", "standby" or "leader" (blue and green stay: they are the names the
# commands take). Run after each run whose output is checked.
plain_out() {
  local bad
  bad="$(grep -nE '[Cc]olour|[Ss]tandby|[Ll]eader|[Ll]eads at|trial window|/api/ready' "$T/out" || true)"
  [[ -z $bad ]] || fail "$1: the output has words the owner shouldn't read: $bad"
}
mkdir -p "$T/bin" "$T/repo/scripts" "$T/deployer/proxy" "$T/backups"
cat >"$T/bin/docker" <<'FAKE'
#!/usr/bin/env bash
echo "docker $*" >>"$FAKE_LOG"
case "$*" in
  *"pg_dump"*) echo "-- dump" ;;
  *"compose build"*) exit "${BUILD_RC:-0}" ;;
  *"builder prune"*) echo "Total: 1GB"; exit "${PRUNE_RC:-0}" ;;
  *"image prune"*) echo "Total reclaimed space: 1GB"; exit "${IMAGE_PRUNE_RC:-0}" ;;
  *"compose logs"*"server-"*) echo "Error: EACCES: permission denied, open /app/host-facts.ts" ;;
  *"sh -c kill -USR2 1"*) echo "$(($(cat "$FAKE_DIR/signals" 2>/dev/null || echo 0) + 1))" >"$FAKE_DIR/signals" ;;
  *"exec -T server-"*"api/ready"*)
    # Prints what the in-container probe prints: "ok role commit", or nothing while the server isn't listening yet.
    n=$(($(cat "$FAKE_DIR/polls" 2>/dev/null || echo 0) + 1)); echo "$n" >"$FAKE_DIR/polls"
    sig=$(cat "$FAKE_DIR/signals" 2>/dev/null || echo 0)
    if ((n <= ${SILENT_POLLS:-0})); then :
    elif ((n >= ${LEADER_AFTER:-1} && sig >= ${SIGNALS_NEEDED:-1})); then echo "true leader $(cat "$FAKE_DIR/commit")"
    else echo "true standby old"; fi ;;
esac
FAKE
chmod +x "$T/bin/docker"
# The host has no node (TrueNAS): a node on the PATH would hide a script that parses on the host.
printf '#!/bin/sh\necho "node: command not found" >&2\nexit 127\n' >"$T/bin/node"; chmod +x "$T/bin/node"
# Backups are named by the minute, and the retention checks below count files over several rebuilds: on the real clock a
# minute that turned between two of them made one file more (BOS-4887). Every rebuild here gets the same minute; any other
# use of date is the real one.
real_date="$(command -v date)"; stamp="$(date +%F-%H%M)"
cat >"$T/bin/date" <<FAKE
#!/usr/bin/env bash
if [[ "\$*" == "+%F-%H%M" ]]; then echo "$stamp"; else exec "$real_date" "\$@"; fi
FAKE
chmod +x "$T/bin/date"
cp "$here/rebuild-live.sh" "$here/prune-build-cache.sh" "$here/prune-images.sh" "$here/prune-backups.sh" "$T/repo/scripts/"
(cd "$T/repo" && git init -q && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m x)
git -C "$T/repo" rev-parse HEAD >"$T/commit"
printf '(active) {\n\treverse_proxy server-green:{args[0]} {\n\t}\n}\n' >"$T/deployer/proxy/active.caddy"
export PATH="$T/bin:$PATH" FAKE_LOG="$T/docker.log" FAKE_DIR="$T" BOSSMAN_DEPLOYER="$T/deployer" BOSSMAN_BACKUP_DIR="$T/backups" REBUILD_POLL_SECONDS=0
run() { : >"$FAKE_LOG"; rm -f "$T/polls" "$T/signals"; (cd "$T/repo" && scripts/rebuild-live.sh "$@") >"$T/out" 2>&1; }
logged() { grep -qF -- "$1" "$FAKE_LOG"; }

# The proxy's colour: backed up, built at the commit, migrated, recreated, signalled, and confirmed leading.
run || fail "a good rebuild failed"
logged "compose build server-green" || fail "didn't build the live colour"
logged "compose run --rm --no-deps migrate" || fail "didn't migrate without --no-deps"
logged "compose up -d --no-deps --force-recreate server-green" || fail "didn't recreate the live colour"
# BOS-2924: the build cache is pruned once, after the build finished and before the migration starts.
[[ $(grep -c "builder prune --force --filter until=168h" "$FAKE_LOG") == 1 ]] || fail "didn't prune the build cache once"
b=$(grep -n "compose build server-green" "$FAKE_LOG" | head -1 | cut -d: -f1); p=$(grep -n "builder prune" "$FAKE_LOG" | head -1 | cut -d: -f1); m=$(grep -n "compose run --rm --no-deps migrate" "$FAKE_LOG" | head -1 | cut -d: -f1)
((b < p && p < m)) || fail "the prune was not between the build and the migration ($b, $p, $m)"
# BOS-2925: old untagged images are pruned once, only after the new colour leads (the signal comes first), never with --all.
[[ $(grep -c "image prune --force --filter until=72h" "$FAKE_LOG") == 1 ]] || fail "didn't prune images once"
! grep -Eq "image prune.* (-a|--all)( |$)" "$FAKE_LOG" || fail "the image prune removes tagged images"
s=$(grep -n "kill -USR2 1" "$FAKE_LOG" | head -1 | cut -d: -f1); i=$(grep -n "image prune" "$FAKE_LOG" | head -1 | cut -d: -f1)
((s < i)) || fail "the image prune ran before the hand-over ($s, $i)"
# Every logged compose up/run must carry --no-deps, so a rebuild can never recreate the database.
! grep -E "compose (up|run) " "$FAKE_LOG" | grep -v -- "--no-deps" | grep -q . || fail "a compose up/run without --no-deps"
logged "compose exec -T server-green sh -c kill -USR2 1" || fail "didn't tell it to take charge"
plain_out "good rebuild"
grep -q "server-green is in charge at" "$T/out" || fail "didn't confirm the new server is in charge"
grep -q "Rebuilding the live copy of the server, green," "$T/out" || fail "didn't say which copy it rebuilds"
[[ $(find "$T/backups" -name 'rebuild-*.sql.gz' | wc -l) == 1 ]] || fail "no backup kept"
[[ -e $T/backups/rebuild-$stamp.sql.gz ]] || fail "the backup is not named by the test's fixed minute, so the counts below depend on the clock"
[[ $(stat -c %a "$(find "$T/backups" -name 'rebuild-*.sql.gz')") == 600 ]] || fail "the backup is not owner-only"
# Retention (BOS-4053): without a fresh daily backup (<24h), nothing is deleted; with one, rebuild-* older than 7d
# are removed when a newer dump exists, recent rebuild-* are capped at 14, and bossman-keep stays.
for i in $(seq 1 20); do touch -d "2020-01-$(printf %02d "$i")" "$T/backups/rebuild-old-$i.sql.gz"; done
touch "$T/backups/bossman-keep.sql.gz"
run || fail "a rebuild with old backups (no daily) failed"
[[ $(find "$T/backups" -maxdepth 1 -name 'rebuild-*.sql.gz' | wc -l) == 21 ]] || fail "deleted backups with no fresh daily backup"
mkdir -p "$T/backups/daily"
touch -d '1 hour ago' "$T/backups/daily/daily-fresh.sql.gz"
run || fail "a rebuild with old backups and fresh daily failed"
[[ $(find "$T/backups" -maxdepth 1 -name 'rebuild-*.sql.gz' | wc -l) == 1 ]] || fail "old rebuild-* backups (>7d) were not pruned"
[[ -e $T/backups/bossman-keep.sql.gz ]] || fail "pruned the newest bossman backup"
# Recent rebuild-* (within 7d) are capped at 14.
for i in $(seq 1 16); do touch -d "$((i + 1)) hours ago" "$T/backups/rebuild-recent-$(printf %02d "$i").sql.gz"; done
run || fail "a rebuild with recent backups failed"
[[ $(find "$T/backups" -maxdepth 1 -name 'rebuild-*.sql.gz' | wc -l) == 14 ]] || fail "recent rebuild-* backups were not capped at 14"

# A failed build stops before anything restarts.
BUILD_RC=1 run && fail "a failed build reported success"
logged "force-recreate" && fail "restarted after a failed build"
grep -q "the build failed" "$T/out" || fail "didn't say the build failed"
logged "builder prune" && fail "pruned the build cache after a failed build (BOS-2924)"
logged "image prune" && fail "pruned images after a failed build (BOS-2925)"
# BOS-2925: an image prune that fails changes nothing about the result.
IMAGE_PRUNE_RC=1 run || fail "a failing image prune failed the rebuild"
logged "image prune" || fail "the failing image prune was not tried"
grep -q "server-green is in charge at" "$T/out" || fail "no confirmation after a failing image prune"
# BOS-2924: a prune that fails changes nothing about the result: the rebuild still migrates, recreates and confirms the leader.
PRUNE_RC=1 run || fail "a failing build cache prune failed the rebuild"
logged "builder prune" || fail "the failing prune was not tried"
logged "force-recreate server-green" || fail "didn't recreate after a failing prune"
grep -q "server-green is in charge at" "$T/out" || fail "no confirmation after a failing prune"

# A server that stays on standby fails loudly instead of leaving Boss Man without a leader unnoticed.
LEADER_AFTER=999 REBUILD_WAIT_SECONDS=1 run && fail "a standby server reported success"
plain_out "a server that never takes charge"
grep -q "didn't take charge at" "$T/out" || fail "didn't say it isn't in charge"

# A server that isn't listening yet gets no signal (it would be lost); once it answers as a standby it is signalled,
# and asked again after 30 s while it is still a standby (here it needs two signals).
SILENT_POLLS=3 SIGNALS_NEEDED=2 REBUILD_POLL_SECONDS=1 REBUILD_WAIT_SECONDS=90 run || fail "a server needing two signals never led"
plain_out "a server needing two signals"
grep -q "server-green is waiting; telling it to take charge." "$T/out" || fail "didn't say it was telling the waiting server to take charge"
grep -q "server-green is in charge at" "$T/out" || fail "didn't confirm the new server is in charge after resending"
[[ $(cat "$T/signals") == 2 ]] || fail "expected exactly two signals, got $(cat "$T/signals")"
first_kill=$(grep -n 'kill -USR2 1' "$FAKE_LOG" | head -1 | cut -d: -f1)
fourth_poll=$(grep -n 'api/ready' "$FAKE_LOG" | sed -n 4p | cut -d: -f1)
((first_kill > fourth_poll)) || fail "signalled before the server answered"

# On timeout it says the last role and the command to recover by hand.
LEADER_AFTER=999 REBUILD_WAIT_SECONDS=1 run && fail "a standby server reported success"
plain_out "a timeout"
grep -q "Last state seen: waiting" "$T/out" || fail "didn't print the last state in plain words"
grep -q "Last answer from the server's readiness check: ready: true, state: waiting, commit: old" "$T/out" || fail "didn't print the last answer in plain words"
grep -q "docker compose exec -T server-green sh -c 'kill -USR2 1'" "$T/out" || fail "didn't print the recovery command"

# The front-network form of the include names the same colour.
printf '(active) {\n\treverse_proxy server-blue-front:{args[0]} {\n\t\theader_up X-Forwarded-For {client_ip}\n\t}\n}\n' >"$T/deployer/proxy/active.caddy"
run || fail "front-form include failed"
logged "compose build server-blue" || fail "front-form include: didn't build blue"

# Naming the colour skips the include; a missing include without a name refuses.
run blue || fail "naming blue failed"
logged "compose build server-blue" || fail "didn't build the named colour"
rm "$T/deployer/proxy/active.caddy"
run && fail "ran without knowing the live colour"
plain_out "a missing include"
grep -q "can't find which copy of the server is live" "$T/out" || fail "didn't explain the missing include"
grep -q "scripts/rebuild-live.sh blue (or scripts/rebuild-live.sh green)" "$T/out" || fail "didn't give the command in full for each copy"
run purple && fail "accepted a copy that is not blue or green"
grep -q "must be named blue or green, not 'purple'" "$T/out" || fail "didn't say the copy must be blue or green"
# The failure message ends with the last lines of that colour's log, so the cause is not hidden.
LEADER_AFTER=999 REBUILD_WAIT_SECONDS=1 run green && fail "a standby server reported success"
grep -q "Last 20 lines of the server-green log" "$T/out" || fail "no log header"
grep -q "EACCES: permission denied" "$T/out" || fail "didn't show the container log"
logged "compose logs --no-color --tail 20 server-green" || fail "didn't ask for 20 log lines"

# BOS-562: tracked files or folders the server (user node) can't read stop the rebuild before the backup, changing nothing.
(cd "$T/repo" && echo a >tracked.txt && mkdir -p dir && echo b >dir/x && git add tracked.txt dir && git -c user.email=t@t -c user.name=t commit -q -m files && chmod 600 tracked.txt && chmod 700 dir)
ls "$T/backups" >"$T/before"
run green && fail "rebuilt with unreadable files"
grep -q "^  tracked.txt$" "$T/out" || fail "tracked.txt not listed"
grep -q "^  dir$" "$T/out" || fail "didn't list the unreadable paths"
grep -q "chmod go+r" "$T/out" || fail "didn't print the fix"
# S23: the message names the fix, without the "umask 077" aside.
! grep -q "umask" "$T/out" || fail "the unreadable-files message still mentions umask"
[[ ! -s $FAKE_LOG ]] || fail "touched docker despite unreadable files"
[[ "$(ls "$T/backups")" == "$(cat "$T/before")" ]] || fail "made a backup despite unreadable files"
# More than 10 are cut to 10 paths.
(cd "$T/repo" && mkdir many && for i in $(seq 1 15); do echo "$i" >"many/f$i"; done && git add many && git -c user.email=t@t -c user.name=t commit -q -m many && chmod 600 many/*)
run green && fail "rebuilt with many unreadable files"
[[ $(grep -c "^  many/f" "$T/out") == 10 ]] || fail "expected 10 listed paths, got $(grep -c "^  many/f" "$T/out")"
grep -q "STOPPED: 17 file(s)" "$T/out" || fail "didn't count all of them"
# Untracked private files: .env at 600 and secrets/ at 700 are not counted, and the printed fix leaves them private.
(cd "$T/repo" && echo SECRET=x >.env && chmod 600 .env && mkdir -p secrets && echo k >secrets/key && chmod 600 secrets/key && chmod 700 secrets)
run green && fail "rebuilt with many unreadable files"
grep -q "STOPPED: 17 file(s)" "$T/out" || fail "counted untracked private files"
grep -Eq "^  (\.env|secrets)" "$T/out" && fail "listed an untracked private file"
# The printed fix works.
eval "$(sed -n 's/^  cd /cd /p' "$T/out")"
[[ $(stat -c %a "$T/repo/.env") == 600 && $(stat -c %a "$T/repo/secrets") == 700 && $(stat -c %a "$T/repo/secrets/key") == 600 ]] || fail "the printed fix opened up .env or secrets/"
git -C "$T/repo" rev-parse HEAD >"$T/commit" # the repo has new commits now
run green || fail "the printed fix did not make the rebuild go through with a private .env and secrets/"
logged "compose build server-green" || fail "didn't build with a private .env and secrets/"
# DR-020 G: the deployer's lock. A held lock makes the rebuild wait, then refuse before touching anything;
# one freed while it waits lets it go on; and while it runs, the deployer's own non-blocking take fails.
command -v flock >/dev/null || fail "flock is needed for the lock test"
holder() { # seconds: hold $T/deployer/lock for that long, in the background
  (exec 8>"$T/deployer/lock"; flock 8; sleep "$1") &
  hold_pid=$!; sleep 0.5
}
holder 30
before="$(ls "$T/backups")"
REBUILD_LOCK_WAIT_SECONDS=1 run green && fail "rebuilt while the deployer held its lock"
grep -q "STOPPED: the host deployer still holds $T/deployer/lock after 1s" "$T/out" || fail "didn't say what holds the lock"
grep -q "run this again" "$T/out" || fail "didn't say what to do"
[[ ! -s $FAKE_LOG ]] || fail "touched docker while the lock was held"
[[ "$(ls "$T/backups")" == "$before" ]] || fail "made a backup while the lock was held"
kill "$hold_pid" 2>/dev/null || true; wait "$hold_pid" 2>/dev/null || true
holder 2
REBUILD_LOCK_WAIT_SECONDS=20 run green || fail "didn't go on once the lock was freed"
grep -q "Waiting up to 20s" "$T/out" || fail "didn't say it was waiting"
logged "compose build server-green" || fail "didn't build after the lock was freed"
wait "$hold_pid" 2>/dev/null || true
# A running trial window (state/soak) is refused with the lock held: nothing is touched; once the file is gone it goes ahead.
mkdir -p "$T/deployer/state"
h40="$(printf 'a%.0s' $(seq 1 40))"
printf 'old=blue new=green deadline=%s commit=%s prev=%s\n' "$(($(date +%s) + 900))" "$h40" "$h40" >"$T/deployer/state/soak"
before="$(ls "$T/backups")"
run green && fail "rebuilt during a trial window"
plain_out "a running trial"
grep -q "STOPPED: an update is still in its trial period, until" "$T/out" || fail "didn't say an update is in its trial period"
grep -q "Nothing was changed" "$T/out" || fail "didn't say nothing was changed"
grep -Eq "about 1[45] min" "$T/out" || fail "didn't say how long to wait"
[[ ! -s $FAKE_LOG ]] || fail "touched docker during a trial window"
[[ "$(ls "$T/backups")" == "$before" ]] || fail "made a backup during a trial window"
rm -f "$T/deployer/state/soak"
run green || fail "didn't go ahead once the trial window was gone"
logged "compose build server-green" || fail "didn't build after the trial window ended"
# While the script runs it holds the lock: a build that blocks lets us try the deployer's own flock -n.
cat >"$T/bin/docker" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  *"pg_dump"*) echo "-- dump" ;;
  *"compose build"*) if (exec 8>"$BOSSMAN_DEPLOYER/lock"; flock -n 8); then echo free >"$FAKE_DIR/lockstate"; else echo held >"$FAKE_DIR/lockstate"; fi; exit 1 ;;
esac
FAKE
run green && fail "the lock probe build should have failed"
[[ "$(cat "$T/lockstate")" == held ]] || fail "the lock was not held while the rebuild ran"
# And it is released when the script exits.
(exec 8>"$T/deployer/lock"; flock -n 8) || fail "the lock was still held after the script exited"
# A missing deployer folder is refused with its name.
BOSSMAN_DEPLOYER="$T/nowhere" run green && fail "ran without a deployer folder"
grep -q "STOPPED: the deployer folder $T/nowhere doesn't exist" "$T/out" || fail "didn't name the missing deployer folder"
echo "rebuild-live.sh: all checks passed"
