#!/usr/bin/env bash
# Refresh the host's own COPY of the deployer script (BOS-1588, BOS-2884). deploy.sh and host-deployer.sh run it after a
# good deploy, so no one copies scripts/host-deployer.sh by hand; the installer (BOS-1580) can call it too.
#
#   scripts/install-deployer.sh                 swap in the deployer script of the deployed commit if the copy differs
#   scripts/install-deployer.sh --dry-run       say what would happen; change nothing
#   scripts/install-deployer.sh --commit <sha>  take the script from that commit (default: the checkout's HEAD, which is
#                                               the commit just deployed)
#   scripts/install-deployer.sh --wrapper       also replace deployer-run.sh (the fixed run wrapper). Without it the wrapper
#                                               is put in only when it is missing: the deployer never replaces it by itself.
#
# Where: the deployer folder is BOSSMAN_DEPLOYER (environment, then the checkout's .env), else <install folder>/deployer,
# the same rule rebuild-live.sh uses. Nothing is done unless that folder already holds a host-deployer.sh: an install
# without the host deployer is left alone.
# What is installed (BOS-2884): the text of scripts/host-deployer.sh AT THE COMMIT (git show <commit>:scripts/host-deployer.sh),
# never the working tree, so an edited or half-updated checkout cannot change what root runs. It is written beside the old
# one with the old one's owner and mode, checked with bash -n and with its own `--self-check` (reads the settings, writes
# nothing, exits 0), the old copy is kept as host-deployer.sh.prev, then the new one is renamed over (atomic). A deployer
# run in progress keeps reading the old file; the new one is used from the next run. deployer-run.sh (what cron or the
# systemd timer runs) restores .prev if the new copy fails its first two runs. state/self-swap records "<epoch> <commit>"
# for it. A checkout that is not a git checkout (a test folder) falls back to the file as it is. It never takes the
# deployer's lock, so it cannot hold up or deadlock a deploy (BOS-1037).
# Exit: 0 = copied or nothing to do (it says which); 1 = something is wrong (the message says what). Callers treat 1 as a warning.
set -euo pipefail

DRY=0 WRAPPER=0 REV=""
while (($#)); do
  case $1 in
    --dry-run) DRY=1 ;;
    --wrapper) WRAPPER=1 ;;
    --commit) [[ ${2:-} =~ ^[0-9a-f]{7,40}$ ]] || { echo "Usage: $0 [--dry-run] [--wrapper] [--commit <sha>]" >&2; exit 2; }; REV="$2"; shift ;;
    *) echo "Usage: $0 [--dry-run] [--wrapper] [--commit <sha>]" >&2; exit 2 ;;
  esac
  shift
done

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL_DIR="$(cd "$SRC_DIR/.." && pwd)"
D="${BOSSMAN_DEPLOYER:-}"
if [[ -z $D && -f $SRC_DIR/.env ]]; then
  D="$({ grep -E '^[[:space:]]*(export[[:space:]]+)?BOSSMAN_DEPLOYER[[:space:]]*=' "$SRC_DIR/.env" || true; } | tail -n 1 | sed -E 's/^[^=]*=[[:space:]]*//; s/[[:space:]]+#.*$//; s/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/')"
fi
D="${D:-$INSTALL_DIR/deployer}"
DEST="$D/host-deployer.sh"
WDEST="$D/deployer-run.sh"

# Git as root must not run hooks from a checkout that agents' commits land in.
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null GIT_TERMINAL_PROMPT=0
USE_GIT=0
# Only when SRC_DIR itself is the top of a checkout (not a folder that happens to sit inside some other repository).
if [[ $(git -C "$SRC_DIR" rev-parse --show-toplevel 2>/dev/null || true) == "$SRC_DIR" ]]; then USE_GIT=1; fi
COMMIT=""
if ((USE_GIT)); then
  COMMIT="$(git -C "$SRC_DIR" rev-parse --verify --quiet "${REV:-HEAD}^{commit}")" || { echo "install-deployer: commit ${REV:-HEAD} not found in $SRC_DIR." >&2; exit 1; }
fi

TMPS=()
cleanup() { if ((${#TMPS[@]})); then rm -f "${TMPS[@]}"; fi; }
trap cleanup EXIT

# fetch <repo path> <file to write>: the file as it is at the commit (or on disk when this is not a git checkout).
fetch() {
  if ((USE_GIT)); then git -C "$SRC_DIR" show "$COMMIT:$1" >"$2" || { echo "install-deployer: $1 is not in commit ${COMMIT:0:8}." >&2; return 1; }
  else [[ -f $SRC_DIR/$1 ]] || { echo "install-deployer: $SRC_DIR/$1 not found." >&2; return 1; }; cp "$SRC_DIR/$1" "$2"; fi
}

if [[ ! -d $D || ! -f $DEST ]]; then echo "install-deployer: no deployer copy at $DEST; nothing to refresh."; exit 0; fi
# A folder others can write to would let them swap what root runs; leave it for the owner to fix.
dmode="$(stat -c %a "$D")"
if (((8#$dmode) & 8#022)); then echo "install-deployer: $D is writable by others (mode $dmode); not touching it." >&2; exit 1; fi
if [[ $(id -u) != 0 && $(stat -c %u "$DEST") != "$(id -u)" ]]; then
  echo "install-deployer: $DEST belongs to another user; run this as root to refresh it." >&2; exit 1
fi
if [[ $(id -u) == 0 && ( $(stat -c %u "$D") != 0 || $(stat -c %u "$DEST") != 0 ) ]]; then
  echo "install-deployer: $D or $DEST is not owned by root; not touching it as root." >&2; exit 1
fi

# in_watch_window: true when state/self-swap holds an epoch within the last DEPLOYER_SWAP_WINDOW_SECONDS (default 86400),
# the same window deployer-run.sh watches (it deletes the record at the first request handled well, BOS-2982). Both fall back to 3600 for a value that is not a plain number.
MAX_AGE="${DEPLOYER_SWAP_WINDOW_SECONDS:-86400}"
[[ $MAX_AGE =~ ^[0-9]{1,6}$ ]] || MAX_AGE=86400
in_watch_window() {
  local swapped=""
  [[ -f $D/state/self-swap ]] && read -r swapped _ <"$D/state/self-swap"
  [[ $swapped =~ ^[0-9]+$ ]] && (($(date +%s) - swapped <= MAX_AGE))
}

# put <repo path> <dest> <label>: write the commit's file beside <dest> with the deployer script's owner and mode, check it, rename it over.
# keep_prev=1 keeps the old file as <dest>.prev (the deployer script only).
put() {
  local rel=$1 dest=$2 keep_prev=$3 tmp
  tmp="$(mktemp "$D/.$(basename "$dest").XXXXXX")"; TMPS+=("$tmp")
  fetch "$rel" "$tmp" || return 1
  bash -n "$tmp" || { echo "install-deployer: $rel does not parse; the old copy is kept." >&2; return 1; }
  if [[ $keep_prev == 1 ]]; then
    # The new copy must run its own --self-check (reads the settings, writes nothing, exits 0) with this host's settings.
    chmod 700 "$tmp"
    BOSSMAN_DEPLOYER="$D" bash "$tmp" --self-check >/dev/null || { echo "install-deployer: the new deployer script failed its --self-check; the old copy is kept." >&2; return 1; }
  fi
  chmod --reference="$DEST" "$tmp"
  if [[ $(id -u) == 0 ]]; then chown --reference="$DEST" "$tmp"; fi
  # BOS-2961: while the running copy is itself still in its watch window (state/self-swap is recent) it has not shown it is
  # good, so it must not replace .prev: the older .prev is the last copy known to work, and that is what a restore needs.
  if [[ $keep_prev == 1 ]] && ! in_watch_window; then
    cp -p "$dest" "$dest.prev.new"; TMPS+=("$dest.prev.new")
    mv -f "$dest.prev.new" "$dest.prev"
  elif [[ $keep_prev == 1 ]]; then
    echo "install-deployer: the running copy is still on watch (no request handled yet, under 24 hours); $dest.prev keeps the older copy."
  fi
  mv -f "$tmp" "$dest"
}

did=0
fresh="$(mktemp "$D/.host-deployer.sh.XXXXXX")"; TMPS+=("$fresh")
fetch scripts/host-deployer.sh "$fresh" || exit 1
failed="" freshhash=""
# BOS-2961: deployer-run.sh restored the old copy because this one failed. Do not swap the same text back in; a script
# whose text changed (different hash) is tried again.
[[ -f $D/state/self-failed-hash ]] && read -r failed <"$D/state/self-failed-hash"
freshhash="$(sha256sum "$fresh")"; freshhash="${freshhash%% *}"
if cmp -s "$fresh" "$DEST"; then
  echo "install-deployer: the deployer copy is already current."
elif [[ -n $failed && $failed == "$freshhash" ]]; then
  echo "install-deployer: scripts/host-deployer.sh${COMMIT:+ at ${COMMIT:0:8}} is the copy that failed and was put back (hash ${failed:0:12}); skipping it until it changes."
else
  bash -n "$fresh" || { echo "install-deployer: scripts/host-deployer.sh does not parse; the old copy is kept." >&2; exit 1; }
  if ((DRY)); then echo "[dry-run] would replace $DEST with scripts/host-deployer.sh${COMMIT:+ at ${COMMIT:0:8}} (old copy kept as $DEST.prev)"
  else
    put scripts/host-deployer.sh "$DEST" 1 || exit 1
    mkdir -p "$D/state"
    printf '%s %s\n' "$(date +%s)" "${COMMIT:-unknown}" >"$D/state/self-swap.tmp" && mv -f "$D/state/self-swap.tmp" "$D/state/self-swap"
    rm -f "$D/state/self-fails" "$D/state/self-req-fails" "$D/state/self-failed-hash" "$D/outbox/self-update.json"
    echo "install-deployer: the deployer copy at $DEST is updated${COMMIT:+ to ${COMMIT:0:8}}; it takes effect on the next run. The old copy is $DEST.prev."
    did=1
  fi
fi

# The fixed wrapper: put in when missing, replaced only by hand with --wrapper.
if [[ ! -f $WDEST || $WRAPPER == 1 ]]; then
  if ((DRY)); then echo "[dry-run] would put scripts/deployer-run.sh at $WDEST"
  elif ! { if ((USE_GIT)); then git -C "$SRC_DIR" cat-file -e "$COMMIT:scripts/deployer-run.sh" 2>/dev/null; else [[ -f $SRC_DIR/scripts/deployer-run.sh ]]; fi; }; then
    echo "install-deployer: this version has no scripts/deployer-run.sh; the run wrapper is not installed."
  else
    put scripts/deployer-run.sh "$WDEST" 0 || exit 1
    echo "install-deployer: the run wrapper is at $WDEST."
    did=1
  fi
fi

# BOS-2884: switch the schedule that setup-host-deployer.sh wrote (the systemd service, or the /etc/cron.d file) to the wrapper.
# Only a file that is still exactly what setup wrote (it runs this host's host-deployer.sh) is rewritten, beside it and renamed
# (atomic); a schedule the owner changed, or TrueNAS (cron lives in its own database), is left alone and the owner is told.
# Nothing is touched while the wrapper is missing. Safe to run twice: the second run finds nothing to change.
ETC="${BOSSMAN_ETC:-/etc}" SYSTEMCTL="${BOSSMAN_SYSTEMCTL:-systemctl}"
switch_schedule() { # file prefix-that-must-match-the-line
  local f=$1 line=$2 tmp
  [[ -f $f && ! -L $f ]] || return 1
  grep -qF -- "$line$DEST" "$f" || return 1
  if ((DRY)); then echo "[dry-run] would point $f at $WDEST"; return 0; fi
  tmp="$(mktemp "$f.XXXXXX")"; TMPS+=("$tmp")
  while IFS= read -r l || [[ -n $l ]]; do
    if [[ $l == "$line$DEST"* ]]; then printf '%s\n' "${l/"$line$DEST"/"$line$WDEST"}"; else printf '%s\n' "$l"; fi
  done <"$f" >"$tmp"
  chmod --reference="$f" "$tmp"; if [[ $(id -u) == 0 ]]; then chown --reference="$f" "$tmp"; fi
  mv -f "$tmp" "$f"
  echo "install-deployer: $f now runs the run wrapper ($WDEST)."
  SCHED_CHANGED=1
}
SCHED_CHANGED=0
if [[ -x $WDEST ]]; then
  unit_changed=0
  if switch_schedule "$ETC/systemd/system/boss-man-deployer.service" "ExecStart="; then unit_changed=1; fi
  switch_schedule "$ETC/cron.d/boss-man-deployer" "* * * * * root " || true
  if ((unit_changed)) && ! ((DRY)); then "$SYSTEMCTL" daemon-reload || echo "install-deployer: systemctl daemon-reload failed; run it by hand." >&2; fi
  if ((SCHED_CHANGED)); then did=1; fi
  if ! grep -qsF -- "$WDEST" "$ETC/systemd/system/boss-man-deployer.service" "$ETC/cron.d/boss-man-deployer"; then
    echo "install-deployer: no schedule written by setup-host-deployer.sh points at $WDEST. If the schedule is a TrueNAS cron job or your own, change its command to $WDEST (on TrueNAS: System > Advanced > Cron Jobs, edit the deployer job, Command; not yet confirmed on TrueNAS). Until then deployer script changes still go by hand."
  fi
fi
((did)) || true
