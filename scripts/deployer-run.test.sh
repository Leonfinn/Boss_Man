#!/usr/bin/env bash
# Checks scripts/deployer-run.sh (BOS-2884) in a throwaway deployer folder with stub deployer copies.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
D="$T/deployer"; mkdir -p "$D/outbox" "$D/state"; chmod 755 "$D"
cp "$here/deployer-run.sh" "$D/deployer-run.sh"; chmod 755 "$D/deployer-run.sh"
export BOSSMAN_DEPLOYER="$D"
# BOS-2976: the wrapper asks `docker info` before it restores. A stub docker first on PATH says whether the daemon answers
# (default: yes, so cases 1-8 judge the copy alone); a file "down" in the stub folder makes it fail.
mkdir -p "$T/bin"
printf '#!/usr/bin/env bash\n[[ ! -e "%s/bin/down" ]]\n' "$T" >"$T/bin/docker"; chmod 755 "$T/bin/docker"
export PATH="$T/bin:$PATH"
good() { printf '#!/usr/bin/env bash\necho ok >"%s/outbox/host.json"\n: >"%s/state/tick"\n' "$D" "$D" >"$D/host-deployer.sh"; chmod 755 "$D/host-deployer.sh"; }
# A healthy tick whose report failed: the heartbeat is touched, host.json is not (BOS-2890 moves reporting out of the deployer).
noreport() { printf '#!/usr/bin/env bash\n: >"%s/state/tick"\n' "$D" >"$D/host-deployer.sh"; chmod 755 "$D/host-deployer.sh"; }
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

# 3. A copy that exits 0 but never touches the heartbeat also counts.
silent; swap "$(date +%s)"; rm -f "$D/outbox/host.json" "$D/state/tick"
"$D/deployer-run.sh"; "$D/deployer-run.sh"
cmp -s "$D/host-deployer.sh" "$D/host-deployer.sh.prev" || fail "silent copy not restored"
grep -q "did not finish a tick" "$D/outbox/self-update.json" || fail "reason for a silent copy"

# 3b. A healthy copy whose report failed (no host.json, heartbeat fresh) is never restored.
noreport; swap "$(date +%s)"; rm -f "$D/outbox/host.json"
"$D/deployer-run.sh"; "$D/deployer-run.sh"; "$D/deployer-run.sh"
[[ ! -e $D/state/self-fails && ! -e $D/outbox/self-update.json ]] || fail "a failing report restored a healthy copy"
grep -q 'state/tick' "$D/host-deployer.sh" || fail "healthy copy replaced after a failed report"

# 3c. The wrapper tells the deployer it is what runs it.
# shellcheck disable=SC2016 # the stub copy expands the variable, not this test
printf '#!/usr/bin/env bash\necho "$BOSSMAN_RUN_WRAPPER" >"%s/wrapper-env"\n' "$D" >"$D/host-deployer.sh"; chmod 755 "$D/host-deployer.sh"
rm -f "$D/state/self-swap"; "$D/deployer-run.sh"
[[ $(cat "$D/wrapper-env") == 1 ]] || fail "BOSSMAN_RUN_WRAPPER not set"

# 4. A healthy copy clears the count and is never restored.
good; swap "$(date +%s)"; printf '1\n' >"$D/state/self-fails"
"$D/deployer-run.sh"; "$D/deployer-run.sh"
[[ ! -e $D/state/self-fails && ! -e $D/outbox/self-update.json ]] || fail "a healthy copy was touched"
grep -q 'echo ok' "$D/host-deployer.sh" || fail "healthy copy replaced"

# 5. Past the 24-hour idle window, idle failures are no longer counted (the host may be at fault); the record is kept for requests.
bad; swap "$(($(date +%s) - 100000))"
"$D/deployer-run.sh" || true; "$D/deployer-run.sh" || true
grep -q 'exit 3' "$D/host-deployer.sh" || fail "an idle failure past the window undid the copy"
[[ ! -e $D/state/self-fails ]] || fail "idle failure counted past the window"
[[ -e $D/state/self-swap ]] || fail "unproven record dropped"

# 6. A run that finds the lock taken (exit 0, no host.json) says nothing about the copy.
silent; swap "$(date +%s)"; rm -f "$D/outbox/host.json"
exec 7>"$D/lock"; flock -n 7
"$D/deployer-run.sh"; "$D/deployer-run.sh"; "$D/deployer-run.sh"
exec 7>&-
[[ ! -e $D/state/self-fails && ! -e $D/outbox/self-update.json ]] || fail "counted a run that found the lock taken"
# 7. BOS-2961: a copy that is fine idle but crashes on a request. Idle successes between do not clear the request tally, so the
# second request failure restores .prev; the failed copy's hash is kept so install-deployer.sh does not put it back.
mkdir -p "$D/inbox"
# shellcheck disable=SC2016 # the stub copy expands the variables, not this test
printf '#!/usr/bin/env bash\nshopt -s nullglob\nr=("%s"/inbox/*.json)\n((${#r[@]})) && exit 3\n: >"%s/state/tick"\n' "$D" "$D" >"$D/host-deployer.sh"; chmod 755 "$D/host-deployer.sh"
prev; swap "$(date +%s)"; rm -f "$D/state/self-req-fails" "$D/state/self-failed-hash"
want="$(sha256sum "$D/host-deployer.sh")"; want="${want%% *}"
"$D/deployer-run.sh"
printf '{}\n' >"$D/inbox/request.json"; "$D/deployer-run.sh" || true
[[ $(cat "$D/state/self-req-fails") == 1 ]] || fail "first request failure not counted"
rm -f "$D/inbox/request.json"; "$D/deployer-run.sh"
[[ $(cat "$D/state/self-req-fails") == 1 ]] || fail "an idle success cleared the request tally"
[[ ! -e $D/outbox/self-update.json ]] || fail "restored after one request failure"
printf '{}\n' >"$D/inbox/request.json"; "$D/deployer-run.sh" || true
cmp -s "$D/host-deployer.sh" "$D/host-deployer.sh.prev" || fail "request-only failure not restored"
grep -q "while handling a request" "$D/outbox/self-update.json" || fail "reason does not say request"
[[ $(cat "$D/state/self-failed-hash") == "$want" ]] || fail "failed copy's hash not kept"
[[ ! -e $D/state/self-req-fails && ! -e $D/state/self-swap ]] || fail "tallies kept after restore"
rm -f "$D/inbox/request.json"

# 7b. A request that succeeds clears the request tally.
good; swap "$(date +%s)"; printf '1\n' >"$D/state/self-req-fails"; printf '{}\n' >"$D/inbox/request.json"
"$D/deployer-run.sh"; [[ ! -e $D/state/self-req-fails ]] || fail "a good request kept the tally"
[[ ! -e $D/state/self-swap ]] || fail "the watch stayed open after a request was handled well"
rm -f "$D/inbox/request.json"

# 8. BOS-2982: hours after the swap (idle runs fine), the first request crashes twice: still restored. An idle success does
# not end the watch.
# shellcheck disable=SC2016 # the stub copy expands the variables, not this test
printf '#!/usr/bin/env bash\nshopt -s nullglob\nr=("%s"/inbox/*.json)\n((${#r[@]})) && exit 3\n: >"%s/state/tick"\n' "$D" "$D" >"$D/host-deployer.sh"; chmod 755 "$D/host-deployer.sh"
prev; swap "$(($(date +%s) - 200000))"; rm -f "$D/state/self-req-fails" "$D/state/self-failed-hash"
"$D/deployer-run.sh"; [[ -e $D/state/self-swap ]] || fail "an idle success ended the watch"
printf '{}\n' >"$D/inbox/request.json"; "$D/deployer-run.sh" || true; "$D/deployer-run.sh" || true
cmp -s "$D/host-deployer.sh" "$D/host-deployer.sh.prev" || fail "request crash days after the swap not restored"
grep -q "while handling a request" "$D/outbox/self-update.json" || fail "reason does not say request (late)"
rm -f "$D/inbox/request.json"

# 9. BOS-2976: the copy passes --self-check (exit 0) but its runs exit 3 while docker is down: the host's fault, not counted
# towards a restore, no flag, watch kept, tally back to 1.
# shellcheck disable=SC2016 # the stub copy expands the variable, not this test
printf '#!/usr/bin/env bash\n[[ ${1:-} == --self-check ]] && exit 0\nexit 3\n' >"$D/host-deployer.sh"; chmod 755 "$D/host-deployer.sh"
prev; swap "$(date +%s)"; rm -f "$D/state/self-req-fails" "$D/state/self-failed-hash"; : >"$T/bin/down"
"$D/deployer-run.sh" || true; "$D/deployer-run.sh" || true; "$D/deployer-run.sh" || true
grep -q 'exit 3' "$D/host-deployer.sh" || fail "a host failure (docker down) restored a healthy copy"
[[ ! -e $D/outbox/self-update.json && ! -e $D/state/self-failed-hash ]] || fail "a failed flag was raised for a host failure"
[[ -e $D/state/self-swap && $(cat "$D/state/self-fails") == 1 ]] || fail "watch not kept / tally not reset"
# 10. Docker answers again and the copy still fails: judged as before, two failures restore.
rm -f "$T/bin/down"
"$D/deployer-run.sh" || true
cmp -s "$D/host-deployer.sh" "$D/host-deployer.sh.prev" || fail "copy at fault with docker up not restored"
[[ -e $D/outbox/self-update.json ]] || fail "no flag for a copy at fault"
# 11. A copy that fails its own --self-check is restored even while docker is down.
printf '#!/usr/bin/env bash\nexit 3\n' >"$D/host-deployer.sh"; chmod 755 "$D/host-deployer.sh"
prev; swap "$(date +%s)"; : >"$T/bin/down"
"$D/deployer-run.sh" || true; "$D/deployer-run.sh" || true
cmp -s "$D/host-deployer.sh" "$D/host-deployer.sh.prev" || fail "a copy failing --self-check was kept because docker was down"
rm -f "$T/bin/down"
echo "deployer-run.test.sh: ok"
