#!/usr/bin/env bash
# Checks scripts/deployer-run.sh (BOS-2884) in a throwaway deployer folder with stub deployer copies.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
D="$T/deployer"; mkdir -p "$D/outbox" "$D/state"; chmod 755 "$D"
cp "$here/deployer-run.sh" "$D/deployer-run.sh"; chmod 755 "$D/deployer-run.sh"
export BOSSMAN_DEPLOYER="$D"
good() { printf '#!/usr/bin/env bash\necho ok >"%s/outbox/host.json"\n' "$D" >"$D/host-deployer.sh"; chmod 755 "$D/host-deployer.sh"; }
bad() { printf '#!/usr/bin/env bash\nexit 3\n' >"$D/host-deployer.sh"; chmod 755 "$D/host-deployer.sh"; }
silent() { printf '#!/usr/bin/env bash\nexit 0\n' >"$D/host-deployer.sh"; chmod 755 "$D/host-deployer.sh"; }
swap() { printf '%s %s\n' "$1" "abc1234def" >"$D/state/self-swap"; rm -f "$D/state/self-fails" "$D/outbox/self-update.json"; }
prev() { printf '#!/usr/bin/env bash\necho prev >"%s/outbox/host.json"\n' "$D" >"$D/host-deployer.sh.prev"; chmod 755 "$D/host-deployer.sh.prev"; }

# 1. No recent swap: the run is passed through, its exit code too, and nothing is written.
bad; prev; rm -f "$D/state/self-swap"
if "$D/deployer-run.sh"; then fail "exit code lost"; fi
[[ ! -e $D/state/self-fails && ! -e $D/outbox/self-update.json ]] || fail "wrote state without a swap"

# 2. A swapped-in copy that exits non-zero: the first failure is only counted, the second restores .prev.
swap "$(date +%s)"
"$D/deployer-run.sh" || true
[[ -e $D/state/self-fails && ! -e $D/outbox/self-update.json ]] || fail "first failure restored too early"
"$D/deployer-run.sh" || true
cmp -s "$D/host-deployer.sh" "$D/host-deployer.sh.prev" || fail ".prev not restored"
grep -q '"failedCommit": "abc1234def"' "$D/outbox/self-update.json" || fail "status does not name the failed commit"
grep -q '"result": "restored"' "$D/outbox/self-update.json" || fail "status result"
[[ ! -e $D/state/self-swap ]] || fail "swap record kept after restore"

# 3. A copy that exits 0 but writes no fresh host.json also counts.
silent; swap "$(date +%s)"; rm -f "$D/outbox/host.json"
"$D/deployer-run.sh"; "$D/deployer-run.sh"
cmp -s "$D/host-deployer.sh" "$D/host-deployer.sh.prev" || fail "silent copy not restored"
grep -q "no fresh host.json" "$D/outbox/self-update.json" || fail "reason for a silent copy"

# 4. A healthy copy clears the count and is never restored.
good; swap "$(date +%s)"; printf '1\n' >"$D/state/self-fails"
"$D/deployer-run.sh"; "$D/deployer-run.sh"
[[ ! -e $D/state/self-fails && ! -e $D/outbox/self-update.json ]] || fail "a healthy copy was touched"
grep -q 'echo ok' "$D/host-deployer.sh" || fail "healthy copy replaced"

# 5. A swap older than an hour is no longer watched.
bad; swap "$(($(date +%s) - 4000))"
"$D/deployer-run.sh" || true; "$D/deployer-run.sh" || true
grep -q 'exit 3' "$D/host-deployer.sh" || fail "an old swap was undone"
[[ ! -e $D/state/self-swap ]] || fail "old swap record kept"

# 6. A run that finds the lock taken (exit 0, no host.json) says nothing about the copy.
silent; swap "$(date +%s)"; rm -f "$D/outbox/host.json"
exec 7>"$D/lock"; flock -n 7
"$D/deployer-run.sh"; "$D/deployer-run.sh"; "$D/deployer-run.sh"
exec 7>&-
[[ ! -e $D/state/self-fails && ! -e $D/outbox/self-update.json ]] || fail "counted a run that found the lock taken"
echo "deployer-run.test.sh: ok"
