#!/usr/bin/env bash
# Checks scripts/install-deployer.sh (BOS-1588) in a throwaway install folder: <install>/src (checkout) + <install>/deployer.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
mkdir -p "$T/src/scripts" "$T/deployer"
cp "$here/install-deployer.sh" "$T/src/scripts/"
SCR="$T/src/scripts/install-deployer.sh"
printf '#!/usr/bin/env bash\necho new\n' >"$T/src/scripts/host-deployer.sh"
unset BOSSMAN_DEPLOYER

# 1. No installed copy: nothing is created.
out="$("$SCR")"; [[ $out == *"nothing to refresh"* ]] || fail "no copy: $out"
[[ ! -e $T/deployer/host-deployer.sh ]] || fail "created a copy that was never installed"

# 2. A stale copy is replaced; its mode is kept and no temp file is left.
printf '#!/usr/bin/env bash\necho old\n' >"$T/deployer/host-deployer.sh"; chmod 750 "$T/deployer/host-deployer.sh"; chmod 755 "$T/deployer"
dry_out="$("$SCR" --dry-run)" || fail "dry run exited non-zero"
grep -q "would replace" <<<"$dry_out" || fail "dry run"
cmp -s "$T/src/scripts/host-deployer.sh" "$T/deployer/host-deployer.sh" && fail "dry run changed the copy"
"$SCR" >/dev/null
cmp -s "$T/src/scripts/host-deployer.sh" "$T/deployer/host-deployer.sh" || fail "copy not refreshed"
[[ $(stat -c %a "$T/deployer/host-deployer.sh") == 750 ]] || fail "mode not kept"
[[ -z $(find "$T/deployer" -name '.host-deployer.sh.*') ]] || fail "temp file left behind"

# 3. A run that has the old file open (as bash does while it reads a script) still reads the old text: the rename
# gives the new file a new inode, nothing is rewritten in place.
printf 'still-old\n' >"$T/deployer/host-deployer.sh"; chmod 750 "$T/deployer/host-deployer.sh"
exec 8<"$T/deployer/host-deployer.sh"
"$SCR" >/dev/null
read -r line <&8; exec 8<&-
[[ $line == still-old ]] || fail "a running copy was disturbed: $line"
cmp -s "$T/src/scripts/host-deployer.sh" "$T/deployer/host-deployer.sh" || fail "copy not refreshed (3)"

# 4. Already current: unchanged. A script that does not parse: the old copy stays and it exits 1.
out="$("$SCR")"; [[ $out == *"already current"* ]] || fail "current: $out"
printf 'if then\n' >"$T/src/scripts/host-deployer.sh"
if "$SCR" 2>/dev/null; then fail "a broken script was installed"; fi
cmp -s "$T/deployer/host-deployer.sh" "$T/src/scripts/host-deployer.sh" && fail "broken script copied"
printf '#!/usr/bin/env bash\necho new\n' >"$T/src/scripts/host-deployer.sh"

# 5. A folder others can write to is left alone.
printf '#!/usr/bin/env bash\necho newer\n' >"$T/src/scripts/host-deployer.sh"
chmod 777 "$T/deployer"
if "$SCR" 2>/dev/null; then fail "wrote into a world-writable folder"; fi
chmod 755 "$T/deployer"

# 6. The folder comes from BOSSMAN_DEPLOYER, then the checkout's .env.
mkdir "$T/other" "$T/viaenv"; chmod 755 "$T/other" "$T/viaenv"
printf 'x\n' >"$T/other/host-deployer.sh"; printf 'x\n' >"$T/viaenv/host-deployer.sh"
BOSSMAN_DEPLOYER="$T/other" "$SCR" >/dev/null; cmp -s "$T/other/host-deployer.sh" "$T/src/scripts/host-deployer.sh" || fail "env folder not used"
printf 'BOSSMAN_DEPLOYER="%s"  # note\n' "$T/viaenv" >"$T/src/.env"
"$SCR" >/dev/null; cmp -s "$T/viaenv/host-deployer.sh" "$T/src/scripts/host-deployer.sh" || fail ".env folder not used"

# 7. The schedule that setup-host-deployer.sh wrote is switched to the run wrapper (BOS-2884): the systemd service and the cron.d file,
# once, atomically, only when the line is still exactly what setup wrote; a schedule of the owner's own is left alone and named.
cp "$here/deployer-run.sh" "$T/src/scripts/deployer-run.sh"
S="$T/sched"; mkdir -p "$S/deployer" "$S/etc/systemd/system" "$S/etc/cron.d"; chmod 755 "$S/deployer"
printf '#!/usr/bin/env bash\necho old\n' >"$S/deployer/host-deployer.sh"; chmod 750 "$S/deployer/host-deployer.sh"
printf '[Service]\nType=oneshot\nExecStart=%s/host-deployer.sh\nStandardOutput=null\n' "$S/deployer" >"$S/etc/systemd/system/boss-man-deployer.service"
printf '* * * * * root %s/host-deployer.sh > /dev/null\n' "$S/deployer" >"$S/etc/cron.d/boss-man-deployer"
printf '#!/bin/sh\necho "$*" >>"%s/systemctl.log"\n' "$S" >"$S/systemctl"; chmod 755 "$S/systemctl"
sched() { BOSSMAN_DEPLOYER="$S/deployer" BOSSMAN_ETC="$S/etc" BOSSMAN_SYSTEMCTL="$S/systemctl" "$SCR" "$@"; }
sched --dry-run >/dev/null
grep -q 'host-deployer.sh' "$S/etc/cron.d/boss-man-deployer" || fail "dry run changed the cron file"
sched >"$T/sched.out"
grep -qF "ExecStart=$S/deployer/deployer-run.sh" "$S/etc/systemd/system/boss-man-deployer.service" || fail "service not switched"
grep -qF "* * * * * root $S/deployer/deployer-run.sh > /dev/null" "$S/etc/cron.d/boss-man-deployer" || fail "cron file not switched"
grep -q 'StandardOutput=null' "$S/etc/systemd/system/boss-man-deployer.service" || fail "other service lines lost"
grep -q 'daemon-reload' "$S/systemctl.log" || fail "no daemon-reload"
[[ -x $S/deployer/deployer-run.sh ]] || fail "wrapper missing"
sched >"$T/sched2.out"; [[ $(wc -l <"$S/systemctl.log") == 1 ]] || fail "second run reloaded again"
grep -qF "ExecStart=$S/deployer/deployer-run.sh" "$S/etc/systemd/system/boss-man-deployer.service" || fail "second run changed the service"
# An owner's own schedule (another command) is not rewritten; the owner is told what to change.
rm -f "$S/etc/systemd/system/boss-man-deployer.service" "$S/etc/cron.d/boss-man-deployer"
printf '* * * * * root /usr/local/bin/mine %s/host-deployer.sh\n' "$S/deployer" >"$S/etc/cron.d/boss-man-deployer"
sched >"$T/sched3.out"
grep -q 'mine' "$S/etc/cron.d/boss-man-deployer" || fail "the owner's own schedule was lost"
if grep -q 'deployer-run.sh' "$S/etc/cron.d/boss-man-deployer"; then fail "a schedule of the owner's own was rewritten"; fi
grep -q 'nothing was switched to' "$T/sched3.out" || fail "owner not told: $(cat "$T/sched3.out")"
grep -qF 'grep -rlF' "$T/sched3.out" || fail "owner not told how to find the schedule"
# BOS-3101: a schedule the owner made themselves is switched too when the deployer script is the command: a service with
# another name, another file in cron.d, and root's own crontab (a stand-in program holds it in a file).
rm -f "$S/etc/cron.d/boss-man-deployer"
printf '[Service]\nExecStart=%s/host-deployer.sh --verbose\n' "$S/deployer" >"$S/etc/systemd/system/my-deployer.service"
printf 'SHELL=/bin/sh\n# mine\n*/2 * * * * root %s/host-deployer.sh >> /var/log/mine.log\n' "$S/deployer" >"$S/etc/cron.d/mine"
printf '* * * * * %s/host-deployer.sh\n30 3 * * * /usr/local/bin/other %s/host-deployer.sh\n' "$S/deployer" "$S/deployer" >"$S/crontab.txt"
# shellcheck disable=SC2016 # the stand-in script must see its own $1
printf '#!/bin/sh\nif [ "$1" = "-l" ]; then cat "%s/crontab.txt"; else cat >"%s/crontab.txt"; fi\n' "$S" "$S" >"$S/crontab"; chmod 755 "$S/crontab"
: >"$S/systemctl.log"
BOSSMAN_CRONTAB="$S/crontab" sched --dry-run >"$T/sched4.out"
grep -q 'host-deployer.sh' "$S/etc/cron.d/mine" || fail "dry run changed another cron.d file"
grep -q 'dry-run' "$T/sched4.out" || fail "dry run said nothing"
BOSSMAN_CRONTAB="$S/crontab" sched >"$T/sched4.out"
grep -qF "ExecStart=$S/deployer/deployer-run.sh --verbose" "$S/etc/systemd/system/my-deployer.service" || fail "own service not switched"
grep -qF "*/2 * * * * root $S/deployer/deployer-run.sh >> /var/log/mine.log" "$S/etc/cron.d/mine" || fail "own cron.d file not switched"
grep -qF 'SHELL=/bin/sh' "$S/etc/cron.d/mine" || fail "cron.d environment line lost"
grep -qF "* * * * * $S/deployer/deployer-run.sh" "$S/crontab.txt" || fail "root crontab not switched"
grep -qF "other $S/deployer/host-deployer.sh" "$S/crontab.txt" || fail "an argument of another command was rewritten"
grep -q 'daemon-reload' "$S/systemctl.log" || fail "no daemon-reload for own service"
if grep -q 'nothing was switched' "$T/sched4.out"; then fail "said nothing was switched"; fi
cp "$S/crontab.txt" "$T/crontab.once"
BOSSMAN_CRONTAB="$S/crontab" sched >"$T/sched5.out"; cmp -s "$T/crontab.once" "$S/crontab.txt" || fail "second run changed the crontab"
[[ $(wc -l <"$S/systemctl.log") == 1 ]] || fail "second run reloaded again"
# 8. BOS-2961: a copy that failed and was restored is not swapped back in; a changed script is tried again.
R="$T/redo"; mkdir -p "$R/deployer/state"; chmod 755 "$R/deployer"
printf '#!/usr/bin/env bash\necho good\n' >"$R/deployer/host-deployer.sh"; chmod 750 "$R/deployer/host-deployer.sh"
printf '#!/usr/bin/env bash\necho broken\n' >"$T/src/scripts/host-deployer.sh"
bad_hash="$(sha256sum "$T/src/scripts/host-deployer.sh")"; printf '%s\n' "${bad_hash%% *}" >"$R/deployer/state/self-failed-hash"
out="$(BOSSMAN_DEPLOYER="$R/deployer" "$SCR")"; [[ $out == *"failed on its first runs and the old one was put back. It will not be tried again until it changes."* ]] || fail "failed copy not skipped: $out"
[[ $out != *"scripts/host-deployer.sh"* && $out != *"hash "* ]] || fail "the skip line still names a file or a hash: $out"
grep -q good "$R/deployer/host-deployer.sh" || fail "failed copy swapped back in"
[[ ! -e $R/deployer/state/self-swap ]] || fail "a skipped copy wrote a swap record"
out="$(BOSSMAN_DEPLOYER="$R/deployer" "$SCR")"; [[ $out == *"will not be tried again until it changes"* ]] || fail "second run did not skip: $out"
printf '#!/usr/bin/env bash\necho fixed\n' >"$T/src/scripts/host-deployer.sh"
BOSSMAN_DEPLOYER="$R/deployer" "$SCR" >/dev/null
grep -q fixed "$R/deployer/host-deployer.sh" || fail "a changed script was not installed"
[[ ! -e $R/deployer/state/self-failed-hash ]] || fail "failed-hash kept after a new swap"

# 9. BOS-2961/2982: a second swap while the running copy has not handled a request keeps the older .prev (however old the
# record); once the wrapper has deleted the record (a request went well), .prev moves on.
R="$T/twice"; mkdir -p "$R/deployer"; chmod 755 "$R/deployer"
printf '#!/usr/bin/env bash\necho v1\n' >"$R/deployer/host-deployer.sh"; chmod 750 "$R/deployer/host-deployer.sh"
twice() { printf '#!/usr/bin/env bash\necho %s\n' "$1" >"$T/src/scripts/host-deployer.sh"; BOSSMAN_DEPLOYER="$R/deployer" "$SCR" >/dev/null; }
twice v2; grep -q v1 "$R/deployer/host-deployer.sh.prev" || fail "first swap did not keep v1"
twice v3; grep -q v1 "$R/deployer/host-deployer.sh.prev" || fail "a second swap in the window overwrote .prev"
grep -q v3 "$R/deployer/host-deployer.sh" || fail "second swap not installed"
printf '%s abc\n' "$(($(date +%s) - 100000))" >"$R/deployer/state/self-swap"
twice v4; grep -q v1 "$R/deployer/host-deployer.sh.prev" || fail "an old unproven record let .prev move on"
rm -f "$R/deployer/state/self-swap"
twice v5; grep -q v4 "$R/deployer/host-deployer.sh.prev" || fail ".prev did not move on after a proven copy"

# 10. BOS-4053: the backup clean-up the deployer runs as root on its ticks is put beside it from the commit that is checked
# out, never from the working tree, which its owner can edit; it is refreshed when the commit's differs.
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
P="$T/pruner"; mkdir -p "$P/src/scripts" "$P/deployer" "$P/etc"; chmod 755 "$P/deployer"
cp "$here/install-deployer.sh" "$P/src/scripts/"
printf '#!/usr/bin/env bash\necho deployer\n' >"$P/src/scripts/host-deployer.sh"
cp "$P/src/scripts/host-deployer.sh" "$P/deployer/"; chmod 750 "$P/deployer/host-deployer.sh"
printf '#!/usr/bin/env bash\necho clean-up v1\n' >"$P/src/scripts/prune-backups.sh"
git init -q -b main "$P/src"; git -C "$P/src" add -A; git -C "$P/src" commit -qm v1
pin() { BOSSMAN_ETC="$P/etc" "$P/src/scripts/install-deployer.sh" "$@" >"$P/out" 2>&1; }
copy="$P/deployer/prune-backups.sh"
pin --dry-run || fail "dry run: $(cat "$P/out")"
[[ ! -e $copy ]] || fail "a dry run installed the clean-up"
echo 'touch edited-by-hand' >>"$P/src/scripts/prune-backups.sh"
pin || fail "install: $(cat "$P/out")"
grep -q "clean-up v1" "$copy" || fail "the clean-up was not installed: $(cat "$P/out")"
if grep -q edited-by-hand "$copy"; then fail "an uncommitted edit was installed as root's copy"; fi
m="$(stat -c %a "$copy")"; (((8#$m & 8#022) == 0)) || fail "others can write the clean-up: $m"
[[ -z $(find "$P/deployer" -name '.prune-backups.sh.*') ]] || fail "temp file left behind (10)"
before="$(stat -c '%i %Y' "$copy")"; pin || fail "second run: $(cat "$P/out")"
[[ $(stat -c '%i %Y' "$copy") == "$before" ]] || fail "an unchanged clean-up was written again"
printf '#!/usr/bin/env bash\necho clean-up v2\n' >"$P/src/scripts/prune-backups.sh"; git -C "$P/src" commit -qam v2
pin || fail "refresh: $(cat "$P/out")"; grep -q "clean-up v2" "$copy" || fail "the clean-up was not refreshed"
# Git cannot read the checkout: say so and keep the copy; never fall back to the files in the working tree.
echo 'touch edited-by-hand' >>"$P/src/scripts/prune-backups.sh"; echo broken >"$P/src/.git/HEAD"
pin || true
grep -q "clean-up v2" "$copy" || fail "the copy was lost when git could not read the checkout"
if grep -q edited-by-hand "$copy"; then fail "the working tree's file was installed when git could not read the checkout"; fi
grep -q "prune-backups.sh" "$P/out" || fail "nothing said about the clean-up: $(cat "$P/out")"
echo "install-deployer.test.sh: ok"
