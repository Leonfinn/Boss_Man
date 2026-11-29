#!/usr/bin/env bash
# The fixed run wrapper (BOS-2884). Cron or the systemd timer runs THIS, not host-deployer.sh. The deployer never replaces
# this file by itself (only `scripts/install-deployer.sh --wrapper`, by hand), so a bad deployer copy cannot take the way
# back with it.
#
#   deployer-run.sh [host-deployer.sh arguments]   run the deployer once, as it would be run directly
#
# What it adds: while a deployer copy swapped in by scripts/install-deployer.sh is on watch (state/self-swap holds
# "<epoch> <commit>"; the watch ends only when the copy handles a request successfully; idle runs are judged for the first
# 24 hours only, DEPLOYER_SWAP_WINDOW_SECONDS changes that), a run of that copy that exits non-zero, or leaves no fresh state/tick heartbeat, counts as a failure
# (state/self-fails). The second failure puts host-deployer.sh.prev back (written beside, then renamed: atomic), removes the
# swap record and writes outbox/self-update.json {"result":"restored","failedCommit":...,"reason":...,"restoredAt":...}
# for Boss Man, which turns it into a card. BOS-2976: not when the new copy passes its own --self-check and the docker daemon
# does not answer `docker info`: that is the host's fault more likely than the copy's, so the failure is not counted towards a
# restore (tally back to 1, watch kept). A tick that finds another run holding the deployer lock changes nothing.
# Every folder comes from this host's own settings: BOSSMAN_DEPLOYER (environment), else the folder this file is in.
set -uo pipefail

D="${BOSSMAN_DEPLOYER:-$(cd "$(dirname "$0")" && pwd)}"
MAX_AGE="${DEPLOYER_SWAP_WINDOW_SECONDS:-86400}"
[[ $MAX_AGE =~ ^[0-9]{1,6}$ ]] || MAX_AGE=86400
SWAP="$D/state/self-swap" FAILS="$D/state/self-fails" TICK="$D/state/tick"
# BOS-2961: a run that found a request waiting (inbox/*.json or inbox/check) counts in its own tally. An idle run's success
# clears FAILS only, so a copy that is fine idle but crashes on requests is still restored after two request failures in
# a row. state/self-failed-hash holds the sha256 of the copy that was restored, so install-deployer.sh does not swap it back.
RFAILS="$D/state/self-req-fails" BADHASH="$D/state/self-failed-hash"
# BOSSMAN_RUN_WRAPPER tells the deployer the way back exists: only then does ROOT_SCRIPTS=approve take effect.
export BOSSMAN_RUN_WRAPPER=1

# Marked before the run: the deployer's heartbeat (state/tick, written only by the deployer when a tick that got the lock
# ends without an error; reporting such as host.json is not part of it) must be touched after this moment.
mark="$(mktemp "$D/.run-mark.XXXXXX")" || { exec "$D/host-deployer.sh" "$@"; }
trap 'rm -f "$mark"' EXIT

req=0
for f in "$D"/inbox/*.json "$D"/inbox/check; do [[ -f $f ]] && req=1; done

rc=0
"$D/host-deployer.sh" "$@" || rc=$?

# Nothing to watch: no recent swap (or arguments like --rollback, which are by hand).
[[ $# -eq 0 && -f $SWAP ]] || exit "$rc"
read -r swapped commit <"$SWAP" || exit "$rc"
now="$(date +%s)"
if [[ ! $swapped =~ ^[0-9]+$ ]]; then rm -f "$SWAP" "$FAILS" "$RFAILS"; exit "$rc"; fi
# BOS-2982: past the idle window only a request can still prove or condemn the copy; an idle failure then is the host's
# doing as likely as the copy's, so it is not counted. The record stays until a request is handled well.
if ((now - swapped > MAX_AGE)) && ((!req)); then exit "$rc"; fi

# A run that found the lock taken did nothing; it says nothing about the new copy.
exec 8>"$D/lock" 2>/dev/null || exit "$rc"
if ((rc == 0)) && ! flock -n 8; then exit 0; fi
flock -u 8 2>/dev/null || true

fresh=0
# Whole seconds: a copy that touches the heartbeat inside the second the run began still counts as fresh.
if [[ -f $TICK ]] && (($(stat -c %Y "$TICK") >= $(stat -c %Y "$mark"))); then fresh=1; fi
if ((rc == 0 && fresh)); then
  rm -f "$FAILS"
  # BOS-2982: the watch stays open through idle successes and ends here, at the first request the new copy handled well
  # (or when the window runs out). The next swap then keeps this copy as .prev.
  ((req)) && rm -f "$RFAILS" "$SWAP"
  exit 0
fi

# An idle failure and a request failure are counted apart: each tally is cleared only by a success of its own kind.
cf="$FAILS"; ((req)) && cf="$RFAILS"
n=0
[[ -f $cf ]] && read -r n <"$cf"
[[ $n =~ ^[0-9]+$ ]] || n=0
n=$((n + 1))
printf '%s\n' "$n" >"$cf"
((n >= 2)) || exit "$rc"

# BOS-2976: before putting .prev back, tell a bad copy from a bad host. A copy that still passes its own --self-check (reads the
# settings, writes nothing) while the docker daemon does not answer is not shown to be at fault: the failures are probably the
# host's (the deployer's unguarded docker calls stop it under `set -e`), so nothing is restored and no failed flag is raised.
# The tally goes back to 1 and the watch stays open: once docker answers, two more failures restore as before. Without docker
# or timeout on PATH there is no way to tell, and the run is judged as before.
if BOSSMAN_DEPLOYER="$D" "$D/host-deployer.sh" --self-check >/dev/null 2>&1 &&
  command -v docker >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1 && ! timeout 15 docker info >/dev/null 2>&1; then
  printf '1\n' >"$cf"
  exit "$rc"
fi

if [[ -f $D/host-deployer.sh.prev ]]; then
  reason="the new copy exited with $rc"; ((rc != 0)) || reason="the new copy did not finish a tick"
  ((req)) && reason="$reason while handling a request"
  tmp="$(mktemp "$D/.host-deployer.sh.XXXXXX")" || exit "$rc"
  bad="$(sha256sum "$D/host-deployer.sh" 2>/dev/null)"; bad="${bad%% *}"
  if ! { cp -p "$D/host-deployer.sh.prev" "$tmp" && mv -f "$tmp" "$D/host-deployer.sh"; }; then rm -f "$tmp"; exit "$rc"; fi
  [[ $bad =~ ^[0-9a-f]{64}$ ]] && { printf '%s\n' "$bad" >"$BADHASH.tmp" && mv -f "$BADHASH.tmp" "$BADHASH"; }
  rm -f "$SWAP" "$FAILS" "$RFAILS"
  esc() { printf '%s' "$1" | tr -c 'A-Za-z0-9 ._,:-' '?'; }
  printf '{"result": "restored", "failedCommit": "%s", "reason": "%s", "restoredAt": "%s"}\n' "$(esc "$commit")" "$(esc "$reason")" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$D/outbox/self-update.json.tmp" \
    && mv -f "$D/outbox/self-update.json.tmp" "$D/outbox/self-update.json"
fi
exit "$rc"
