#!/usr/bin/env bash
# Host deployer (self-deploy phase 1, docs/09-self-deploy.md). Run as root by a TrueNAS cron job
# every minute. Install a COPY of this file in the deployer folder; never run it from the git
# checkout, so a merged change cannot alter what root runs (docs/06-install-truenas.md).
#
#   host-deployer.sh              handle one request, if there is one
#   host-deployer.sh --dry-run    run every check and say what would happen; changes nothing
#   host-deployer.sh --report     write outbox/host.json once, the way a tick does, and stop (BOS-986, BOS-2890)
#                                 (--facts is its old name)
#   host-deployer.sh --self-check read the settings and exit 0; writes nothing (BOS-2884: the old copy runs it on a new copy before the swap)
#   host-deployer.sh --rollback   blue/green only, by hand on the host, as root: go back to the other colour (the
#                                 previous release), also after the 15-minute window. With --dry-run it only checks.
#   host-deployer.sh --pause-watch [MINUTES]   pause the host watchman during deliberate maintenance (default 60 min, max 1440)
#   host-deployer.sh --resume-watch            resume the host watchman immediately after maintenance
#
# BOS-2890: the "This host" report (outbox/host.json) is written by scripts/host-report.sh, a small script that
# runs without root and updates like any app file, so a fix to that report no longer changes what root runs. Each
# tick hands it the settings and log the deployer has; run it by hand with --report (or --facts, its old name).
#
# It reads one small request file the server wrote, treats it as data only, checks it, and runs
# one of three fixed actions: scripts/deploy.sh (target "server"), scripts/update-runner.sh
# (target "runner"), or a restart of the server at the commit that already runs (target "restart",
# BOS-647: a blue/green swap to a fresh copy, or deploy.sh --force on a single server; it never
# fetches or moves the checkout). Nothing from the request is ever executed or put on a command line unchecked.
#
# Settings: environment, then the optional config file $BOSSMAN_DEPLOYER/host.conf (shell
# KEY=value lines; must be owned by the user running this and not writable by anyone else):
#   BOSSMAN_DEPLOYER   the deployer folder       (the folder this copy is in)
#   REPO               the git checkout          ($BOSSMAN_DEPLOYER/../src)
#   WEBHOOK_URL        POSTed on failure; empty = off
#   ROOT_SCRIPTS       approve (default) = a change to the scripts root runs (deploy.sh, rebuild-live.sh, update-runner.sh,
#                      host-deployer.sh, install-deployer.sh, daily-backup.sh, prune-backups.sh) is deployed after Approve, and this copy replaces
#                      itself from the deployed commit (BOS-2884); hand = the owner applies those by hand, as before.
#                      approve only takes effect when deployer-run.sh started this run (BOSSMAN_RUN_WRAPPER=1): that is the way back.
#   WEBHOOK_ON_SUCCESS 1 = also POST on success  (0)
#   RATE_LIMIT_SECONDS min gap between two runs of the same target (600)
#   AVAILABLE_REFRESH_SECONDS  how often to look for a new commit on main (300); sooner when the server
#                              leaves inbox/check ("Deploy latest" found nothing new; only its existence is read)
#   SOAK_SECONDS       blue/green: how long the old colour stays up as a standby after a good swap (900); also
#                      published in available.json, so Boss Man's runner-update trial uses the same length
#   SOAK_CHECK_SECONDS blue/green: how long a failing check during that window is retried before the automatic switch-back (60)
#   DEPLOY_MIN_FREE_MB     memory (MB) that must be free before an update request is taken; empty = worked out (BOS-420):
#                          the build allowance + 1024, and on blue/green also room for a second server: a freshly started
#                          one (DEPLOY_NEW_SERVER_MB), or BOSSMAN_SERVER_MEMORY when that cap is smaller. Never what the live
#                          server uses now: a leaking server would hold back the update that replaces it. Published in
#                          outbox/headroom.json, with the live server's own use (liveServerMb) beside it.
#   DEPLOY_BUILD_MEMORY_MB what an image build needs (3072); the deployer logs the lowest free memory of each update to tune it
#   DEPLOY_NEW_SERVER_MB   blue/green: what a freshly started server colour needs (4096)
#   STAGING_DIR            the staging install folder (its own checkout, docs/22-staging.md). Empty = the staging lane is off.
#                          With it set, inbox/staging-request.json (the same five-field format, target "staging") deploys a
#                          commit that is on main to staging with scripts/deploy-staging.sh, runs scripts/smoke-staging.sh, and
#                          writes outbox/staging-status.json and outbox/staging-lane.json. Never touches production's files.
#   STAGING_RATE_LIMIT_SECONDS  min gap between two staging deploys (300)
#   STAGING_TIMEOUT_SECONDS     longest a staging deploy may run before it is stopped (1800). The lane shares the deployer's one lock, so
#                               a production request that arrives meanwhile waits for it (at most this long, and an urgent one too).
#   STAGING_IDLE_SECONDS        seconds to keep staging up after a deploy and smoke check before stopping it to free host memory (BOS-4484):
#                               0 (default) = stop immediately after the smoke check; 1-86400 = stop after that many idle seconds; off = keep running.
#   STAGING_MANUAL_IDLE_SECONDS grace window (seconds, default 1800, 0-86400) before auto-stopping a staging stack started by hand outside the deployer.
#   WATCH_ENABLED               1 = always-on liveness watchman (DR-020 Part H, default 1); 0 = off
#   WATCH_DOWN_TICKS            consecutive 1-minute misses before evidence capture, recovery or alert (default 3, 1-30)
#   WATCH_RECOVERY_WAIT_SECONDS seconds to wait for /api/ready after a recovery action (default 45, 5-300)
#   WATCH_MAX_ATTEMPTS          max automatic recovery tries per outage before alerting only (default 2, 0-10)
#   WATCH_MAX_DAILY             max automatic recovery tries in any rolling 24-hour window (default 3, 0-50)
#   WATCH_DEPLOY_STUCK_SECONDS  seconds a deploy may stay "running" before one stuck-deploy alert (default BG_BUILD_SECONDS+1800 = 4200s)
#   WATCH_CMD_TIMEOUT_SECONDS   optional timeout (seconds, 1-600) for recovery compose commands; empty = 60s for up/exec, BG_STOP_SECONDS+60 for restart
#   WATCH_NOTIFY_ON_RECOVERY    1 = also send a priority-3 phone/webhook notice when auto-recovery succeeds (default 0)
#   WATCH_NTFY                  auto (default) = cache local bundled ntfy publish route; off = disable local ntfy caching
#   WATCH_NTFY_PORT             port on the local bundled ntfy container IP (default 80)
#   NTFY_ALERT_URL              optional explicit ntfy server or topic URL (host.conf mode 600); empty = use local cache
#   NTFY_ALERT_TOPIC            optional explicit ntfy topic when NTFY_ALERT_URL is a base server URL
#   NTFY_ALERT_TOKEN            optional bearer token for NTFY_ALERT_URL
#   HEARTBEAT_URL               optional dead-man-switch URL pinged on healthy ticks only (DR-020 Part H); empty = off
# The smoke checks sign in with an optional smoke account: a file $BOSSMAN_DEPLOYER/smoke-credentials (same rules as host.conf:
# plain file, owned by the user running this, mode 600) holding smoke_username=<name> and smoke_password=<password>. Without it those checks are skipped.
#
# Blue/green (docs/09-self-deploy.md, "Phase 3, part 2"): when COMPOSE_FILE (environment or the checkout's .env)
# names deploy/truenas-bluegreen.yml, target "server" does a zero-downtime colour swap instead of deploy.sh.
# Without that, nothing under the "Blue/green" heading runs.
set -euo pipefail

DRY=0 ROLLBACK=0 ACK=0 FACTS=0 SELFCHECK=0 PAUSE_WATCH=0 PAUSE_MINUTES=60 RESUME_WATCH=0
while (($#)); do
  case "$1" in
    --dry-run) DRY=1 ;;
    --rollback) ROLLBACK=1 ;;
    --ack-health) ACK=1 ;;
    --facts | --report) FACTS=1 ;;
    --self-check) SELFCHECK=1 ;;
    --pause-watch)
      PAUSE_WATCH=1
      if [[ ${2:-} =~ ^[0-9]+$ ]]; then PAUSE_MINUTES=$2; shift; fi
      ;;
    --resume-watch) RESUME_WATCH=1 ;;
    *) echo "Usage: $0 [--dry-run] | --rollback [--dry-run] | --ack-health | --report | --self-check | --pause-watch [MINUTES] | --resume-watch" >&2; exit 2 ;;
  esac
  shift
done

export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin # cron's PATH is minimal
# The copy lives in the deployer folder, which sits beside the checkout (src) in the install folder.
D="${BOSSMAN_DEPLOYER:-$(cd "$(dirname "$0")" && pwd)}"
REPO="$D/../src"
# BOS-990, BOS-2890: the sha256 of the script this run is, worked out from the path it was started by. The reporter
# writes it as host.json's deployer.scriptSha: the server compares that with the checkout's copy to know whether this
# host runs the live deployer, so it must be THIS file's sha, never the reporter's own. It is worked out when the
# report runs, from $0, which is this file's path: the file that runs is the one that is read.
deployer_sha() {
  local s=""
  if [[ -r $0 ]]; then s="$(sha256sum "$0" 2>/dev/null | cut -d' ' -f1)" || s=""; fi
  [[ $s =~ ^[0-9a-f]{64}$ ]] || s=""
  printf '%s' "$s"
}
WEBHOOK_URL="" WEBHOOK_ON_SUCCESS=0 RATE_LIMIT_SECONDS=600 AVAILABLE_REFRESH_SECONDS=300
ROOT_SCRIPTS=approve # BOS-2884: approve = a change to the root-run scripts goes in with Approve; hand = the owner applies it (as before)
STAGING_DIR="" STAGING_RATE_LIMIT_SECONDS=300 STAGING_TIMEOUT_SECONDS=1800 STAGING_IDLE_SECONDS=0 STAGING_MANUAL_IDLE_SECONDS=1800 # the staging lane (BOS-1472, BOS-4484); off while STAGING_DIR is empty
BG_STOP_SECONDS="${BG_STOP_SECONDS:-60}" # a planned stop's grace before Docker sends SIGKILL (BOS-794); the server's shutdown drains work
[[ $BG_STOP_SECONDS =~ ^[0-9]{1,4}$ ]] || BG_STOP_SECONDS=60
# BOS-2058 (rule b): the idle colour's build has an end of its own. A build that hangs is stopped here, the update fails
# and the live colour stays; the server's "server-build" wait ends at 45 min, so this stays inside it.
BG_BUILD_SECONDS="${BG_BUILD_SECONDS:-2400}"
[[ $BG_BUILD_SECONDS =~ ^[0-9]{1,5}$ ]] || BG_BUILD_SECONDS=2400
BG_POLL_SECONDS="${BG_POLL_SECONDS:-2}" BG_READY_SECONDS="${BG_READY_SECONDS:-120}" BG_HANDOVER_SECONDS="${BG_HANDOVER_SECONDS:-30}" SOAK_SECONDS="${SOAK_SECONDS:-900}" SOAK_CHECK_SECONDS="${SOAK_CHECK_SECONDS:-60}"
DEPLOY_MIN_FREE_MB="${DEPLOY_MIN_FREE_MB:-}" DEPLOY_BUILD_MEMORY_MB="${DEPLOY_BUILD_MEMORY_MB:-3072}" DEPLOY_NEW_SERVER_MB="${DEPLOY_NEW_SERVER_MB:-4096}"
WATCH_ENABLED="${WATCH_ENABLED:-1}" WATCH_DOWN_TICKS="${WATCH_DOWN_TICKS:-3}" WATCH_RECOVERY_WAIT_SECONDS="${WATCH_RECOVERY_WAIT_SECONDS:-45}"
WATCH_MAX_ATTEMPTS="${WATCH_MAX_ATTEMPTS:-2}" WATCH_MAX_DAILY="${WATCH_MAX_DAILY:-3}" WATCH_DEPLOY_STUCK_SECONDS="${WATCH_DEPLOY_STUCK_SECONDS:-}"
WATCH_CMD_TIMEOUT_SECONDS="${WATCH_CMD_TIMEOUT_SECONDS:-}"
WATCH_NOTIFY_ON_RECOVERY="${WATCH_NOTIFY_ON_RECOVERY:-0}" WATCH_NTFY="${WATCH_NTFY:-auto}" WATCH_NTFY_PORT="${WATCH_NTFY_PORT:-80}"
NTFY_ALERT_URL="${NTFY_ALERT_URL:-}" NTFY_ALERT_TOPIC="${NTFY_ALERT_TOPIC:-}" NTFY_ALERT_TOKEN="${NTFY_ALERT_TOKEN:-}" HEARTBEAT_URL="${HEARTBEAT_URL:-}"
# Where memory is read from (the tests point these at files of their own).
MEMINFO="${BOSSMAN_MEMINFO:-/proc/meminfo}" CGROUP_DIR="${BOSSMAN_CGROUP_DIR:-/sys/fs/cgroup}"
CONF="$D/host.conf"
if [[ -e $CONF ]]; then
  [[ ! -L $CONF && $(stat -c %u "$CONF") == "$(id -u)" && $(stat -c %a "$CONF") =~ ^[0-7]00$ ]] || { echo "ERROR: $CONF must be a plain file, owned by $(id -un), mode 600." >&2; exit 1; }
  # shellcheck disable=SC1090
  source "$CONF"
fi
INBOX="$D/inbox" OUTBOX="$D/outbox" STATE="$D/state" LOG="$D/deployer.log"
# Files that change how Boss Man runs or deploys. Build-only scripts (make-app-icons, check-*, test-*, lint-migrations, backups) and the "This host" report
# (host-report.sh, BOS-2890: it runs without root and updates like an app file) are not on it (BOS-269);
# docs/09-self-deploy.md lists the same files. scripts/host-deployer.sh stays on the list (BOS-1588, security review): it is
# what root runs, so a change to it is applied by the owner on the hand-apply card; that hand deploy then refreshes the copy
# itself with scripts/install-deployer.sh (also on the list, as it runs as root).
#
# BOS-2885: INFRA is only what is hand-only whatever the host's settings say: the deploy scripts, .env*, and the files under
# deploy/ that are not Compose files (the Caddyfile, the Tailscale serve file: mounted into a container, so a change to them is
# invisible in the rendered settings). Compose files and deploy/*.yml/yaml (COMPOSE_FILES) are hand only when this host's
# rendered settings change in a way the swap can't apply (compose_hand_reason). Dockerfiles and .npmrc are build inputs of the
# images the deploy builds itself, so they are not on the list (but a changed "# syntax=" line is hand-only, BOS-2910). .dockerignore stays on it (BOS-2908): it keeps the host's .env
# out of every image, so a merged change to it is applied by the owner's hand. So does any *.dockerignore in a folder, such as
# apps/runner/Dockerfile.dockerignore: Docker lets it replace the top-level one for that build.
INFRA='^(scripts/(deploy|rebuild-live|update-runner|host-deployer|install-deployer|daily-backup|prune-backups)\.sh$|([^/]*/)*[^/]*\.dockerignore$|\.env|deploy/)' # deploy/ files that are Compose files are taken out again in needs_hand (COMPOSE_FILES)
COMPOSE_FILES='^(docker-compose[^/]*\.ya?ml$|deploy/([^/]+/)*[^/]*\.ya?ml$)'
# Under deploy/ but never used by Boss Man's own containers: the Penpot add-on is its own Compose project (docs/15).
NOT_INFRA='^deploy/(penpot|ntfy|ntfy-bluegreen)\.yml$'
# BOS-2884: the scripts root runs. With ROOT_SCRIPTS=approve (the default; host.conf) they are no longer "by hand": Approve takes
# them in, and the deployer then swaps its own copy from the deployed commit (self_update). ROOT_RE is also what the card names.
ROOT_RE='^scripts/(deploy|rebuild-live|update-runner|host-deployer|install-deployer|daily-backup|prune-backups)\.sh$'
ROOT_REASON=""
case $ROOT_SCRIPTS in approve | hand) ;; *) echo "ERROR: ROOT_SCRIPTS in host.conf must be approve or hand." >&2; exit 1 ;; esac
# The way back (deployer-run.sh) is what makes approve safe: it puts the old copy back when a new one fails. A tick that
# deployer-run.sh did not start (it sets BOSSMAN_RUN_WRAPPER=1) has no way back, so it treats approve as hand and says why.
if [[ $ROOT_SCRIPTS == approve && ${BOSSMAN_RUN_WRAPPER:-0} != 1 ]]; then
  ROOT_SCRIPTS=hand ROOT_REASON="the run wrapper (deployer-run.sh) is not what the schedule runs yet, so a bad new deployer copy would have no way back"
fi
[[ $ROOT_SCRIPTS != approve ]] || NOT_INFRA="$NOT_INFRA|$ROOT_RE"
# Watchman settings validation (checked on every run and by --self-check before a swap).
case $WATCH_ENABLED in 0 | 1) ;; *) echo "ERROR: WATCH_ENABLED in host.conf must be 0 or 1." >&2; exit 1 ;; esac
if ! { [[ $WATCH_DOWN_TICKS =~ ^[0-9]{1,2}$ ]] && ((10#$WATCH_DOWN_TICKS >= 1 && 10#$WATCH_DOWN_TICKS <= 30)); }; then
  echo "ERROR: WATCH_DOWN_TICKS in host.conf must be a whole number from 1 to 30." >&2; exit 1
fi
WATCH_DOWN_TICKS=$((10#$WATCH_DOWN_TICKS))
if ! { [[ $WATCH_RECOVERY_WAIT_SECONDS =~ ^[0-9]{1,3}$ ]] && ((10#$WATCH_RECOVERY_WAIT_SECONDS >= 5 && 10#$WATCH_RECOVERY_WAIT_SECONDS <= 300)); }; then
  echo "ERROR: WATCH_RECOVERY_WAIT_SECONDS in host.conf must be a whole number from 5 to 300." >&2; exit 1
fi
WATCH_RECOVERY_WAIT_SECONDS=$((10#$WATCH_RECOVERY_WAIT_SECONDS))
if ! { [[ $WATCH_MAX_ATTEMPTS =~ ^[0-9]{1,2}$ ]] && ((10#$WATCH_MAX_ATTEMPTS >= 0 && 10#$WATCH_MAX_ATTEMPTS <= 10)); }; then
  echo "ERROR: WATCH_MAX_ATTEMPTS in host.conf must be a whole number from 0 to 10." >&2; exit 1
fi
WATCH_MAX_ATTEMPTS=$((10#$WATCH_MAX_ATTEMPTS))
if ! { [[ $WATCH_MAX_DAILY =~ ^[0-9]{1,2}$ ]] && ((10#$WATCH_MAX_DAILY >= 0 && 10#$WATCH_MAX_DAILY <= 50)); }; then
  echo "ERROR: WATCH_MAX_DAILY in host.conf must be a whole number from 0 to 50." >&2; exit 1
fi
WATCH_MAX_DAILY=$((10#$WATCH_MAX_DAILY))
[[ $BG_BUILD_SECONDS =~ ^[0-9]{1,5}$ ]] || BG_BUILD_SECONDS=2400
[[ -n $WATCH_DEPLOY_STUCK_SECONDS ]] || WATCH_DEPLOY_STUCK_SECONDS=$((BG_BUILD_SECONDS + 1800))
if ! { [[ $WATCH_DEPLOY_STUCK_SECONDS =~ ^[0-9]{1,5}$ ]] && ((10#$WATCH_DEPLOY_STUCK_SECONDS >= 60 && 10#$WATCH_DEPLOY_STUCK_SECONDS <= 86400)); }; then
  echo "ERROR: WATCH_DEPLOY_STUCK_SECONDS in host.conf must be a whole number from 60 to 86400." >&2; exit 1
fi
WATCH_DEPLOY_STUCK_SECONDS=$((10#$WATCH_DEPLOY_STUCK_SECONDS))
if [[ -n $WATCH_CMD_TIMEOUT_SECONDS ]]; then
  if ! { [[ $WATCH_CMD_TIMEOUT_SECONDS =~ ^[0-9]{1,3}$ ]] && ((10#$WATCH_CMD_TIMEOUT_SECONDS >= 1 && 10#$WATCH_CMD_TIMEOUT_SECONDS <= 600)); }; then
    echo "ERROR: WATCH_CMD_TIMEOUT_SECONDS in host.conf must be a whole number from 1 to 600." >&2; exit 1
  fi
  WATCH_CMD_TIMEOUT_SECONDS=$((10#$WATCH_CMD_TIMEOUT_SECONDS))
fi
case $WATCH_NOTIFY_ON_RECOVERY in 0 | 1) ;; *) echo "ERROR: WATCH_NOTIFY_ON_RECOVERY in host.conf must be 0 or 1." >&2; exit 1 ;; esac
case $WATCH_NTFY in auto | off) ;; *) echo "ERROR: WATCH_NTFY in host.conf must be auto or off." >&2; exit 1 ;; esac
if ! { [[ $WATCH_NTFY_PORT =~ ^[0-9]{1,5}$ ]] && ((10#$WATCH_NTFY_PORT >= 1 && 10#$WATCH_NTFY_PORT <= 65535)); }; then
  echo "ERROR: WATCH_NTFY_PORT in host.conf must be a whole number from 1 to 65535." >&2; exit 1
fi
WATCH_NTFY_PORT=$((10#$WATCH_NTFY_PORT))
if [[ -n $NTFY_ALERT_URL ]]; then
  [[ $NTFY_ALERT_URL =~ ^https?://[^[:space:]\"\'\\]+$ ]] || { echo "ERROR: NTFY_ALERT_URL in host.conf must be an http:// or https:// URL without spaces or quotes." >&2; exit 1; }
  if [[ -z $NTFY_ALERT_TOPIC && ! $NTFY_ALERT_URL =~ ^https?://[^/[:space:]\"\'\\]+/.+$ ]]; then
    echo "ERROR: NTFY_ALERT_URL in host.conf must include a topic path or set NTFY_ALERT_TOPIC." >&2; exit 1
  fi
fi
if [[ -n $NTFY_ALERT_TOPIC ]]; then
  [[ $NTFY_ALERT_TOPIC =~ ^[A-Za-z0-9_-]{1,64}$ ]] || { echo "ERROR: NTFY_ALERT_TOPIC in host.conf may only contain letters, digits, - and _ (1 to 64)." >&2; exit 1; }
fi
if [[ -n $NTFY_ALERT_TOKEN ]]; then
  [[ $NTFY_ALERT_TOKEN != *$'\n'* && $NTFY_ALERT_TOKEN != *$'\r'* && $NTFY_ALERT_TOKEN != *'"'* && $NTFY_ALERT_TOKEN != *\\* ]] || { echo "ERROR: NTFY_ALERT_TOKEN in host.conf contains disallowed characters." >&2; exit 1; }
fi
if [[ -n $HEARTBEAT_URL ]]; then
  [[ $HEARTBEAT_URL =~ ^https?://[^[:space:]\"\'\\]+$ ]] || { echo "ERROR: HEARTBEAT_URL in host.conf must be an http:// or https:// URL without spaces or quotes." >&2; exit 1; }
fi
# Staging idle-stop settings (BOS-4484): validated on every run and by --self-check before a swap.
if [[ $STAGING_IDLE_SECONDS != off ]]; then
  if ! { [[ $STAGING_IDLE_SECONDS =~ ^[0-9]{1,5}$ ]] && ((10#$STAGING_IDLE_SECONDS >= 0 && 10#$STAGING_IDLE_SECONDS <= 86400)); }; then
    echo "ERROR: STAGING_IDLE_SECONDS in host.conf must be off or a whole number from 0 to 86400." >&2; exit 1
  fi
  STAGING_IDLE_SECONDS=$((10#$STAGING_IDLE_SECONDS))
fi
if ! { [[ $STAGING_MANUAL_IDLE_SECONDS =~ ^[0-9]{1,5}$ ]] && ((10#$STAGING_MANUAL_IDLE_SECONDS >= 0 && 10#$STAGING_MANUAL_IDLE_SECONDS <= 86400)); }; then
  echo "ERROR: STAGING_MANUAL_IDLE_SECONDS in host.conf must be a whole number from 0 to 86400." >&2; exit 1
fi
STAGING_MANUAL_IDLE_SECONDS=$((10#$STAGING_MANUAL_IDLE_SECONDS))
# BOS-2884: --self-check reads the settings above (a bad host.conf or ROOT_SCRIPTS already stopped us) and writes nothing.
# self_update runs the new copy with it before swapping it in.
if ((SELFCHECK)); then echo "host-deployer: self-check ok (ROOT_SCRIPTS=$ROOT_SCRIPTS)"; exit 0; fi
# Same rule as needs_runner in scripts/deploy.sh (scripts/host-deployer.test.sh keeps them equal) and RUNNER_CODE_PATHS in
# packages/shared/src/go-live.ts: what the runner, launcher and netguard images COPY in, read from their Dockerfiles (BOS-1648).
RUNNER_PATHS='^(apps/runner/Dockerfile$|apps/runner/package\.json$|apps/runner/src/|apps/runner/claude-pack/|apps/runner/managed-policy/claude-managed-settings\.json$|apps/runner/managed-policy/codex-requirements\.toml$|apps/launcher/Dockerfile$|apps/launcher/package\.json$|apps/launcher/tsconfig\.json$|apps/launcher/tsconfig\.build\.json$|apps/launcher/src/|apps/netguard/Dockerfile$|apps/netguard/netguard\.sh$|packages/shared/package\.json$|packages/shared/src/|packages/shared/src/secret-rules\.mjs$|scripts/check-slot\.sh$|scripts/scan-added-lines\.mjs$|scripts/scan-allow\.txt$|package\.json$|pnpm-workspace\.yaml$|pnpm-lock\.yaml$|tsconfig\.base\.json$|NOTICE$)'

# Git as root must not run hooks from a checkout that agents' commits land in; deploy.sh inherits this.
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null GIT_TERMINAL_PROMPT=0
# Every git command that can write the checkout runs under umask 022: from a root shell or cron with umask 077 it would leave files the server (user node) cannot read (BOS-562).
# BOS-3194: git starts the ssh the checkout names (core.sshCommand, ProxyCommand), and anything that ssh leaves running in the
# background would inherit the deploy lock (fd 9) and keep it after git is killed: every later tick would then stop at
# `flock -n 9`. So every inherited fd above 2 is closed on the git command, as git_owner (the repo probe) and the reporter do.
# close_inherited_fds is defined further down; g is only called after it exists.
g() { (umask 022; close_inherited_fds; git -C "$REPO" "$@"); }
# BEGIN readable-check (the same text is in rebuild-live.sh, host-deployer.sh and deploy.sh; deploy.test.sh keeps them equal)
# BOS-562: the server image copies file modes as they are on disk and the server runs as user node, so a git-tracked
# file that others can't read (or a folder they can't read and search) makes it crash at start. Reads modes only and
# changes nothing. Only tracked paths count: .env, secrets/ and the data folder must stay private.
unreadable_tracked() { # checkout folder: the tracked files and folders others can't use, one path per line
  (
    cd "$1" || exit 0
    {
      git ls-files -z | xargs -0 -r stat -c 'f %a %n' --
      { echo .; git -c core.quotepath=off ls-files | awk '{ while (sub("/[^/]*$", "")) print }'; } | sort -u | tr '\n' '\0' | xargs -0 -r stat -c 'd %a %n' --
    } 2>/dev/null | while read -r kind mode path; do
      m=$((8#$mode))
      if [[ $kind == f ]]; then ((m & 4)) || printf '%s\n' "$path"; else (((m & 5) == 5)) || printf '%s\n' "$path"; fi
    done
  ) || true
}
readable_problem() { # checkout folder: prints nothing when all is readable, else the message with the fix
  local dir bad n
  dir="$(cd "$1" && pwd)" || return 0
  bad="$(unreadable_tracked "$dir")"
  [[ -n $bad ]] || return 0
  n="$(grep -c '' <<<"$bad")"
  printf "%s file(s) or folder(s) in %s can't be read by the server, which runs as user node and gets the permissions the files have on disk, so it would crash when it starts. First %s:\n%s\nFix, then run this again:\n  cd %q && git ls-files -z | xargs -0 chmod go+r && git ls-files | awk '{ while (sub(\"/[^/]*\$\", \"\")) print }' | sort -u | xargs -d '\\\\n' chmod go+rx && chmod go+rx ." \
    "$n" "$dir" "$((n < 10 ? n : 10))" "$(head -n 10 <<<"$bad" | sed 's/^/  /')" "$dir"
}
# END readable-check

# BOS-3200: bash's own clock (the same UTC text `date -u` printed), so no program is started per call.
now() { TZ=UTC printf '%(%Y-%m-%dT%H:%M:%SZ)T\n' -1; }
log() { ((DRY)) || printf '%s %s\n' "$(now)" "$*" >>"$LOG"; printf '%s\n' "$*"; }
# BOS-4101: a size limit for the files this deployer only ever added to (history.jsonl, staging-history.jsonl, state/phone-login.log).
# Past BOSSMAN_HISTORY_MAX_BYTES (default 5 MB, about 10,000 updates) the file is cut to its newest half, from a whole line, and the cut is
# logged. A size limit and not an age one: the replay checks below ("this request was already handled") read these files, so the newest
# entries must stay however old they are. Best effort: a failed cut leaves the file as it was and never stops the run.
cap_file() { # file
  local f=$1 max=${BOSSMAN_HISTORY_MAX_BYTES:-5242880} size
  ((DRY)) && return 0
  [[ $max =~ ^[0-9]{1,12}$ ]] || max=5242880
  size="$(stat -c %s "$f" 2>/dev/null)" || return 0
  [[ $size =~ ^[0-9]+$ ]] && ((size > max)) || return 0
  if tail -c "$((max / 2))" "$f" | tail -n +2 >"$f.tmp" && chmod --reference="$f" "$f.tmp" && mv "$f.tmp" "$f"; then
    # Into the log only, not the screen: callers may be reading this script's output.
    printf '%s %s\n' "$(now)" "$(basename "$f") passed its limit of $max bytes ($size bytes): kept its newest $(stat -c %s "$f") bytes." >>"$LOG"
  else
    rm -f "$f.tmp"
  fi
}
# BOS-3200: the value of KEY in the checkout's .env, as `grep -s '^KEY=' | tail -n 1 | cut -d= -f2-` gave it (the last
# such line, everything after its first "="), read in bash so a tick starts no program for it. Empty when absent.
env_file_value() { # key
  local line v=""
  if [[ -r $REPO/.env ]]; then
    while IFS= read -r line || [[ -n $line ]]; do
      if [[ $line == "$1="* ]]; then v=${line#*=}; fi
    done <"$REPO/.env" 2>/dev/null || true
  fi
  printf '%s' "$v"
}
# JSON string literal for a value: escapes \ and ", writes newline/CR/tab as escapes and drops other control characters.
jstrv() { # BOS-3200: the same literal, set in JV so a loop that builds a list does not fork a $(jstr ...) per item
  local s=$1
  s=${s//\\/\\\\}; s=${s//\"/\\\"}; s=${s//$'\n'/\\n}; s=${s//$'\r'/\\r}; s=${s//$'\t'/\\t}
  s=${s//[[:cntrl:]]/}
  printf -v JV '"%s"' "$s"
}
jstr() { jstrv "$1"; printf '%s' "$JV"; }
json() { # key=value ...: a flat object of strings, written as {"k": "v", ...} and a newline
  local a out="" sep=""
  for a in "$@"; do jstrv "${a%%=*}"; out+="$sep$JV: "; jstrv "${a#*=}"; out+="$JV"; sep=", "; done
  printf '{%s}\n' "$out"
}
# The value of a top-level string, number or boolean field of a flat JSON text on stdin; empty when absent or not simple.
# Booleans print True/False because callers compare against "True". Only reads; nothing from the text is executed.
jfield() { # field
  local line
  line="$(LC_ALL=C tr -d '\n\r' | LC_ALL=C grep -oE "\"$1\"[[:space:]]*:[[:space:]]*(\"[^\"\\\\]*\"|true|false|-?[0-9]+)" | head -n 1)" || true
  line="${line#*:}"; line="${line#"${line%%[![:space:]]*}"}"
  case $line in true) echo True ;; false) echo False ;; \"*) line="${line#\"}"; printf '%s' "${line%\"}" ;; *) printf '%s' "$line" ;; esac
}

[[ -d $INBOX && -d $OUTBOX ]] || { echo "ERROR: $INBOX and $OUTBOX must exist (docs/06-install-truenas.md, Install the host deployer)." >&2; exit 1; }
mkdir -p "$STATE"
if ((PAUSE_WATCH || RESUME_WATCH)); then
  if ((PAUSE_WATCH && RESUME_WATCH)); then echo "ERROR: use either --pause-watch or --resume-watch, not both." >&2; exit 2; fi
  if ((RESUME_WATCH)); then
    if ((DRY)); then echo "[dry-run] would remove $STATE/watch-maintenance"; exit 0; fi
    rm -f "$STATE/watch-maintenance"
    echo "Host watchman resumed."
    exit 0
  fi
  if ! { [[ $PAUSE_MINUTES =~ ^[0-9]{1,4}$ ]] && ((10#$PAUSE_MINUTES >= 1 && 10#$PAUSE_MINUTES <= 1440)); }; then
    echo "ERROR: --pause-watch minutes must be a whole number from 1 to 1440." >&2; exit 2
  fi
  PAUSE_MINUTES=$((10#$PAUSE_MINUTES))
  pause_until=$(($(date -u +%s) + PAUSE_MINUTES * 60))
  pause_iso="$(TZ=UTC printf '%(%Y-%m-%dT%H:%M:%SZ)T' "$pause_until")"
  if ((DRY)); then echo "[dry-run] would pause host watchman until $pause_iso"; exit 0; fi
  (
    umask 077
    printf 'until=%s\nreason=manual\n' "$pause_until" >"$STATE/watch-maintenance.tmp"
    chmod 600 "$STATE/watch-maintenance.tmp"
    mv -f "$STATE/watch-maintenance.tmp" "$STATE/watch-maintenance"
  )
  echo "Host watchman paused for ${PAUSE_MINUTES} minutes (until $pause_iso). Run '$0 --resume-watch' to resume early."
  exit 0
fi
# BOS-2884: the heartbeat. A tick that got the lock and ended without an error touches state/tick on its way out. Only the
# deployer writes it, and it is separate from reporting (host.json), so deployer-run.sh judges a new copy by this file and a
# failing report never counts against it. MINE is the request file a tick took, removed on the way out as before.
MINE=""
# shellcheck disable=SC2317 # run by the EXIT trap below
on_exit() {
  local rc=$?
  [[ -z $MINE ]] || rm -f "$MINE"
  if ((rc == 0 && !DRY)); then : >"$STATE/tick.tmp" && mv -f "$STATE/tick.tmp" "$STATE/tick"; fi
  return 0
}

# BOS-2989: a tick that was killed (SIGKILL, power loss) in the middle of a host report leaves its report folder behind
# (BOS-2890: $D/.report-run.XXXXXX, a copy of the reporter plus the docker facts, tens of KB), and nothing else removes
# it. This runs once per tick, right after the lock is taken, so the report that made a folder is never still running:
# only one tick holds the lock at a time (a tick that did not get it exited above and never reaches this line), and a tick
# removes its own folder before it ends. What is left is old. It removes only what is all of these: directly inside $D,
# named exactly as the report names its folder (.report-run. and six letters or digits), a folder or a link (a link is
# unlinked by name, never followed), and last changed more than 10 minutes ago. rm gets the one path, never a glob, and stays on one filesystem. A folder
# that cannot be removed is logged and left: the sweep never fails the tick, so it cannot touch the heartbeat.
sweep_stale_report_runs() {
  local p name now_s mt
  [[ -n ${D:-} && $D != / && -d $D ]] || return 0
  now_s="$(date +%s)"
  while IFS= read -r -d '' p; do
    name="${p##*/}"
    [[ $p == "$D/$name" && $name =~ ^\.report-run\.[A-Za-z0-9]{6}$ ]] || continue
    mt="$(stat -c %Y "$p" 2>/dev/null)" || mt="" # stat without -L: a link's own time, never its target's
    [[ $mt =~ ^[0-9]+$ ]] || mt="$now_s"
    if ((DRY)); then
      log "[dry-run] would remove the old report folder $name ($(((now_s - mt) / 60)) minutes old)"
    elif [[ -L $p ]]; then
      # A link with that name is removed by name (rm -f unlinks it and never follows it); what it points to is untouched.
      if rm -f -- "$p" 2>/dev/null && [[ ! -L $p ]]; then log "Removed the old link $name ($(((now_s - mt) / 60)) minutes old); what it pointed to was not touched."
      else log "Could not remove the old link $name; the next tick tries again."; fi
    elif [[ -d $p ]] && rm -rf --one-file-system -- "$p" 2>/dev/null && [[ ! -e $p ]]; then
      log "Removed the old report folder $name ($(((now_s - mt) / 60)) minutes old): a tick that was stopped partway left it."
    else
      log "Could not remove the old report folder $name; the next tick tries again."
    fi
  done < <(find "$D" -mindepth 1 -maxdepth 1 \( -type d -o -type l \) -name '.report-run.*' -mmin +10 -print0 2>/dev/null)
  return 0
}

# BOS-4367: tighten any world- or group-readable backup dumps in the backup folder to mode 600.
# Older manual commands (docs/06-install-truenas.md before-bluegreen.sql.gz / before-rebuild.sql.gz,
# docs/23-updating.md before-restore-*.sql.gz, or ad-hoc dumps such as opencode-data-backup-*.tar.gz)
# could leave mode 644 files beside the 600 dated dumps. Runs non-recursively under $D/lock on each
# normal tick, never follows symlinks, only touches plain files owned by our own UID, and skips any
# backup folder not owned by our UID or writable by group/others (so root never races a symlink swap
# in a folder another account can write). Quiet no-op once everything is 600; never fails a tick.
tighten_backup_modes() {
  local dir="${BOSSMAN_BACKUP_DIR:-$D/..}" uid dstat p name mode
  while [[ $dir == */ && $dir != / ]]; do dir="${dir%/}"; done
  [[ -n $dir && $dir != / && -d $dir && ! -L $dir ]] || return 0
  uid="$(id -u)"
  dstat="$(stat -c '%u %a' "$dir" 2>/dev/null)" || return 0
  [[ $dstat =~ ^([0-9]+)\ ([0-7]{3,4})$ ]] || return 0
  [[ ${BASH_REMATCH[1]} == "$uid" ]] || return 0
  (((8#${BASH_REMATCH[2]} & 8#022) == 0)) || return 0
  while IFS= read -r -d '' p; do
    name="${p##*/}"
    [[ $p == "$dir/$name" && ! -L $p && -f $p ]] || continue
    [[ $(stat -c %u "$p" 2>/dev/null) == "$uid" ]] || continue
    mode="$(stat -c %a "$p" 2>/dev/null)" || continue
    [[ $mode =~ ^[0-7]{3,4}$ ]] || continue
    (((8#$mode & 8#077) != 0)) || continue
    if ((DRY)); then
      log "[dry-run] would tighten backup file $name from mode $mode to 600"
    elif chmod 600 -- "$p" 2>/dev/null; then
      log "Tightened backup file $name from mode $mode to 600"
    else
      log "Could not tighten backup file $name; the next tick tries again."
    fi
  done < <(find "$dir" -mindepth 1 -maxdepth 1 -type f -perm /077 \( \
    -name 'before-*.sql.gz' -o \
    -name 'db-backup-before-*.sql.gz' -o \
    -name 'bossman-*.sql.gz' -o \
    -name 'rebuild-*.sql.gz' -o \
    -name 'restore-test-*.sql.gz' -o \
    -name 'opencode-data-backup-*.tar.gz' \
  \) -print0 2>/dev/null)
  return 0
}

REQ_ID="" TARGET="" COMMIT="" STARTED="" FROM=""
REFUSAL=0 # 1 while a rate-limit refusal is recorded: write_status then leaves status.json alone (BOS-1469)
REPLAYED=0 # 1 while a replay refusal is recorded (BOS-5101): write_status writes replayed.json, leaving status.json and refused.json alone
RESTART=0 # 1 while a "restart" request runs the blue/green swap: same commit, different messages, no rollback record
HEALTH_KV=() # the latest whole-stack checklist as key=value pairs (stack, check_*), merged into the status file
REQ_KV=()    # what the request asked for when it differs from what runs (BOS-753): requested_commit, runner_changed
PICK_NOTE="" # why the commit that runs is not the one the owner approved (BOS-753), added to every message after the pick

write_status() { # result message [backup]
  ((DRY)) && { log "[dry-run] status: $1: $2"; return 0; }
  local ended=""
  [[ $1 == running ]] || ended="$(now)"
  local soak=0 # the standby window this host really uses (BOS-401): the server holds the runner update for it
  if bluegreen_enabled; then soak="$SOAK_SECONDS"; fi
  # BOS-1469: a rate-limit refusal goes to refused.json, never over status.json, so it can't replace the result of the run that really happened.
  # BOS-5101: a replay refusal has its own file too, so it can't replace a rate-limit refusal's countdown or the last real run.
  local out=status.json
  ((REFUSAL)) && out=refused.json
  ((REPLAYED)) && out=replayed.json
  json id="$REQ_ID" target="$TARGET" result="$1" message="$2" from_commit="$FROM" to_commit="$COMMIT" started="$STARTED" ended="$ended" at="${ended:-$STARTED}" backup="${3:-}" soak_seconds="$soak" ${REQ_KV[@]+"${REQ_KV[@]}"} ${HEALTH_KV[@]+"${HEALTH_KV[@]}"} >"$OUTBOX/$out.tmp"
  chmod 644 "$OUTBOX/$out.tmp"
  mv "$OUTBOX/$out.tmp" "$OUTBOX/$out"
  [[ $1 == running ]] || { cat "$OUTBOX/$out" >>"$OUTBOX/history.jsonl"; cap_file "$OUTBOX/history.jsonl"; }
}

post_webhook() { # result message
  [[ -n $WEBHOOK_URL ]] || return 0
  case $1 in deployed | nothing_new) [[ $WEBHOOK_ON_SUCCESS == 1 ]] || return 0 ;; esac
  if ((DRY)); then log "[dry-run] would POST $1 to the webhook"; return 0; fi
  json result="$1" message="$2" from_commit="$FROM" to_commit="$COMMIT" at="$(now)" |
    curl -fsS --max-time 15 -X POST -H 'Content-Type: application/json' --data-binary @- -K <(printf 'url = "%s"\n' "$WEBHOOK_URL") >/dev/null 2>>"$LOG" || log "The webhook POST failed."
}

finish() { # result message [backup]: record the outcome, tell the owner, stop
  local msg="$2${PICK_NOTE:+ $PICK_NOTE}"
  log "$1: $msg"
  write_status "$1" "$msg" "${3:-}"
  # BOS-5101: a replay refusal is not a failed update, so it must not tell the owner's webhook that one failed.
  if ((!REPLAYED)); then post_webhook "$1" "$msg"; fi
  exit 0
}

# The newest commit on main as the remote says it, read over whatever origin uses (https for a public repo, or an SSH remote with a read-only deploy key for a private one; docs/00 step 2). Empty if unreachable.
remote_tip() { g ls-remote origin refs/heads/main 2>/dev/null | awk '$2 == "refs/heads/main" { print $1 }' || true; }

# The merge commits Boss Man's merge gate checked (BOS-753), one full hash per line, written by the server into
# inbox/checked beside each request. Untrusted like the request: only a plain file under 256 KB is read, and only
# lines that are exactly a 40-character hash are kept. It can only narrow the choice below: every commit picked
# from it must still be on main, a fast-forward of what runs, and free of deployment files.
checked_list() {
  local f="$INBOX/checked"
  [[ -f $f && ! -L $f && $(stat -c %s "$f") -le 262144 ]] || return 0
  LC_ALL=C grep -xE '[0-9a-f]{40}' "$f" 2>/dev/null || true
}

# BOS-753: the owner approved COMMIT, but main has moved on to tip since the offer was written. An approval means
# "deploy the newest checked version", so walk main's own history (first parents: the merges themselves, never a
# branch's commits) from the tip back to the approved commit, and take the newest one that the merge gate checked
# and that needs no hand-apply. None: the approved commit itself, which is still on main and is what was approved.
# Sets COMMIT and PICK_NOTE. Every later check (fast-forward, deployment files, rate limit) still runs on the result.
pick_newest_checked() { # head approved tip
  local head=$1 approved=$2 tip=$3 c checked unchecked=0 hand=0 why=""
  checked="$(checked_list)"
  # Newest first; never a commit the running version already contains, so whatever is picked is a fast-forward of it.
  while IFS= read -r c; do
    [[ -n $c ]] || continue
    if ! grep -qxF "$c" <<<"$checked"; then unchecked=$((unchecked + 1)); continue; fi
    if needs_hand "$head" "$c"; then hand=$((hand + 1)); continue; fi
    # BOS-2884: with approve the root-run scripts are not "by hand", but the owner's card named only what the approved
    # range changes. A newer commit that changes a root-run script after it was never shown to the owner: skip it.
    if [[ $ROOT_SCRIPTS == approve && $c != "$approved" ]] && g diff --name-only "$approved" "$c" | grep -qE "$ROOT_RE"; then hand=$((hand + 1)); continue; fi
    COMMIT=$c
    break
  done < <(g rev-list --first-parent "$tip" "^$approved" "^$head" 2>/dev/null || true)
  if [[ $COMMIT != "$approved" ]]; then
    if [[ $COMMIT == "$tip" ]]; then
      why="main had moved on to ${tip:0:8} by the time the deployer ran, so the deployer took that newest checked version instead."
    elif ((unchecked)); then
      why="main had moved on to ${tip:0:8} by the time the deployer ran, but the newest $unchecked commit(s) have not passed their merge check yet. ${COMMIT:0:8} is the newest one that has, so the deployer took it instead; the rest come in the next update."
    else
      why="main had moved on to ${tip:0:8} by the time the deployer ran, but the newer commits change deployment files and have to be applied by hand. ${COMMIT:0:8} is the newest checked one without them, so the deployer took it instead; the rest come in the next update."
    fi
    PICK_NOTE="You approved ${approved:0:8}; $why It includes everything you approved."
    return 0
  fi
  if [[ -z $checked ]]; then why="Boss Man did not say which newer commits passed their merge check"
  elif ((hand && !unchecked)); then why="the newer commits change deployment files and have to be applied by hand"
  else why="none of the newer commits has passed its merge check yet"; fi
  # The approved commit is already in what runs (a newer version went live since the card was raised): nothing to add.
  if g merge-base --is-ancestor "$approved" "$head" 2>/dev/null; then COMMIT=$head; fi
  PICK_NOTE="Main has moved on to ${tip:0:8} since you approved ${approved:0:8}, but $why, so the deployer kept to ${COMMIT:0:8}; the newer commits come in the next update."
}

# ---------------------------------------------------------------------------------------------------
# Which services an update changes (BOS-487, DR-020 B and C). Read from the rendered compose settings of each service,
# never from file paths: a comment-only edit changes nothing, a changed memory limit changes the database. The server
# deploy still rolls only the server colours (do_deploy_bluegreen and deploy.sh never start db or proxy); a changed
# db/proxy is reported here so Boss Man can raise its own owner step with a backup. SERVICE_COMPARE=0 (host.conf) turns
# this off; any failure to render is logged and reported as "not checked", and never blocks an update.
# ---------------------------------------------------------------------------------------------------
SERVICE_COMPARE="${SERVICE_COMPARE:-1}"
# The services whose settings only the owner's own step applies (the server deploy never touches them).
OWNER_SERVICES="db proxy"
RENDER_DIR="$STATE/render"

# stdin: `docker compose config`; prints "service hash" per service. For a Compose without `config --hash`.
hash_block() { # name block
  printf '%s %s\n' "$1" "$(printf '%s' "$2" | sha256sum | cut -d' ' -f1)"
}
split_hash() {
  local line name="" blk="" ins=0
  while IFS= read -r line; do
    if [[ $line == services:* ]]; then ins=1; continue; fi
    if [[ $line =~ ^[^[:space:]] ]]; then
      [[ -z $name ]] || hash_block "$name" "$blk"
      name="" blk="" ins=0; continue
    fi
    ((ins)) || continue
    if [[ $line =~ ^\ \ ([A-Za-z0-9_.-]+):[[:space:]]*$ ]]; then
      [[ -z $name ]] || hash_block "$name" "$blk"
      name="${BASH_REMATCH[1]}" blk=""
    fi
    blk+="$line"$'\n'
  done
  [[ -z $name ]] || hash_block "$name" "$blk"
}

# The compose project this host runs, taken from the live stack's own label; else COMPOSE_PROJECT_NAME; else the
# checkout folder's name the way Compose normalises it. Empty if nothing can be told (the render then fails).
compose_project() {
  local cid p=""
  cid="$(service_container db)" || cid=""
  if [[ -n $cid ]]; then p="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$cid" 2>/dev/null)" || p=""; fi
  [[ -n $p ]] || p="${COMPOSE_PROJECT_NAME:-}"
  if [[ -z $p ]]; then p="$(env_file_value COMPOSE_PROJECT_NAME)"; p="${p//[\'\"]/}"; fi
  [[ -n $p ]] || p="$(basename "$(cd "$REPO" 2>/dev/null && pwd)" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')"
  printf '%s' "$p"
}

# "service hash" lines for a commit, on stdout. The commit is unpacked into one fixed folder (the same path for every
# commit, so relative bind mounts render the same and don't look like a change), with the checkout's own .env, and
# rendered under the live project's name and a pinned BOSSMAN_COMMIT, so nothing differs but the settings themselves.
# Nothing in the checkout is touched. Returns non-zero (and logs why) when it can't render.
unpack_commit() { (set -o pipefail; g archive "$1" | tar -x -C "$RENDER_DIR"); } # commit: into $RENDER_DIR
prepare_render() { # commit project: unpack into $RENDER_DIR with the host's .env; non-zero (logged) when it can't
  local commit=$1 project=$2
  [[ -n $project ]] || { log "Service compare: could not tell the compose project name."; return 1; }
  rm -rf "$RENDER_DIR"; mkdir -p "$RENDER_DIR"
  # A function and not `if ! ( … ) 2>>"$LOG"`: bash does not apply the `!` when a group's or subshell's own redirect
  # fails, so that form would carry on unpacked (BOS-1689). scripts/negated-redirect.test.sh guards the pattern.
  if ! unpack_commit "$commit" 2>>"$LOG"; then
    log "Service compare: could not unpack ${commit:0:8}."; rm -rf "$RENDER_DIR"; return 1
  fi
  # The commit may carry its own .env or secrets (even a link to another file): remove them first, so the copy below
  # can never write through a link to some other file. This folder holds a copy of the host's .env (secrets): it lives
  # in $STATE, which is root-only, and is removed straight after the render (a run killed in between leaves it until
  # the next refresh, which starts by removing it).
  rm -rf "$RENDER_DIR/.env" "$RENDER_DIR/secrets"
  [[ ! -f $REPO/.env ]] || cp "$REPO/.env" "$RENDER_DIR/.env"
  [[ ! -d $REPO/secrets ]] || ln -s "$REPO/secrets" "$RENDER_DIR/secrets"
}
render_hashes() { # commit project
  local commit=$1 project=$2 out="" rc=0
  prepare_render "$commit" "$project" || return 1
  out="$(cd "$RENDER_DIR" && BOSSMAN_DEPLOYER="$D" BOSSMAN_COMMIT=compare timeout 120 docker compose --project-name "$project" config --hash '*' 2>>"$LOG")" || rc=$?
  if ((rc != 0)) || ! hash_lines "$out"; then
    # An older Compose has no --hash: hash each service's block of the rendered file instead.
    out="$(cd "$RENDER_DIR" && BOSSMAN_DEPLOYER="$D" BOSSMAN_COMMIT=compare timeout 120 docker compose --project-name "$project" config 2>>"$LOG" | split_hash)" || out=""
  fi
  rm -rf "$RENDER_DIR"
  hash_lines "$out" || { log "Service compare: the compose settings of ${commit:0:8} could not be rendered (see above); not comparing."; return 1; }
  printf '%s' "$HASH_LINES"
}
# BOS-3200: the "service hash" lines of a text (what `grep -E` of this pattern kept), read in bash. Sets HASH_LINES, one
# line each with its newline; returns 1 when there is none.
HASH_LINE_RE='^[A-Za-z0-9_.-]+ [0-9a-f]{8,}$'
hash_lines() { # text
  local l; HASH_LINES=""
  while IFS= read -r l || [[ -n $l ]]; do
    if [[ $l =~ $HASH_LINE_RE ]]; then HASH_LINES+="$l"$'\n'; fi
  done <<<"$1"
  [[ -n $HASH_LINES ]]
}

# Names whose hash differs between two "service hash" lists, including services that were added or removed.
changed_between() { # old-file new-file
  LC_ALL=C join -a1 -a2 -e MISSING -o 0,1.2,2.2 <(LC_ALL=C sort "$1") <(LC_ALL=C sort "$2") | awk '$2 != $3 { print $1 }'
}

# ---------------------------------------------------------------------------------------------------
# BOS-2885: is a change to Compose files hand-only on THIS host? Decided from the rendered settings of the live commit and of
# the candidate, never from file names. Hand when: either render fails; a service other than the server colours changes (db,
# proxy and the rest keep their own owner card); a top-level volume, network or secret changes (a volume can bind a host
# folder); or a server service gains host reach: a bind mount from the host, privileged, cap_add, devices, host network_mode,
# pid, ipc or userns_mode, or security_opt. No change at all, or ordinary server settings, is automatic.
# needs_hand sets HAND_FILES (newline-separated paths) and HAND_REASON (plain words, empty for a deploy-script verdict).
# ---------------------------------------------------------------------------------------------------
SERVER_SERVICES='^server(-blue|-green)?$'
declare -A CFG_CACHE=() HAND_CACHE=()
RCFG="" HAND_FILES="" HAND_REASON=""

# stdin: rendered config. One "service|kind|detail" line per host-reach setting of every service, sorted.
reach_facts() {
  LC_ALL=C awk '
    function emit(k, v) { print svc "|" k "|" v }
    function flush(   src) {
      if (key == "volumes" && item != "") {
        if (item ~ /(^|\n) *(- )?type: bind/) { src = item; sub(/^.*source: /, "", src); sub(/\n.*$/, "", src); emit("bind", src) }
        else if (item ~ /^      - [\/.~]/) { src = item; sub(/^      - /, "", src); emit("bind", src) }
      }
      item = ""
    }
    /^[^ ]/ { flush(); key = ""; svc = ""; ins = ($0 ~ /^services:/); next }
    !ins { next }
    /^  [A-Za-z0-9_.-]+:[ ]*$/ { flush(); key = ""; svc = $1; sub(/:$/, "", svc); next }
    /^    [A-Za-z_]+:/ {
      flush(); key = $1; sub(/:$/, "", key); v = $0; sub(/^    [A-Za-z_]+:[ ]*/, "", v); gsub(/["\047]/, "", v)
      if (key == "privileged" && v == "true") emit("privileged", "true")
      if ((key == "network_mode" || key == "pid" || key == "ipc" || key == "userns_mode") && v == "host") emit(key, "host")
      next
    }
    key == "volumes" { if ($0 ~ /^      - /) { flush(); item = $0 } else if (item != "") item = item "\n" $0; next }
    (key == "cap_add" || key == "devices" || key == "security_opt") && /^      - / {
      v = $0; sub(/^      - /, "", v)
      if (v !~ /^no-new-privileges[:=]true$/) emit(key, v) # that one takes reach away
    }
    END { flush() }
  ' | LC_ALL=C sort -u
}
# Allow-list (BOS-2885 security review): the only keys of a server service that may change on the automatic path. Any other
# key added, changed or removed (volumes_from, group_add, build, env_file, cgroup, uts, user, ports, a key Compose adds later...)
# goes by hand. volumes stays on the list because ordinary volume changes are common; reach_facts still refuses a host bind.
SERVER_KEYS_OK='^(environment|image|labels|healthcheck|deploy|command|entrypoint|restart|stop_grace_period|stop_signal|mem_limit|mem_reservation|cpus|pids_limit|expose|depends_on|volumes|networks)$'
# stdin: rendered config. One "service|key|block" line per top-level key of every service (block's newlines turned into "~"), sorted.
server_key_blocks() {
  LC_ALL=C awk '
    function flush() { if (svc != "" && key != "") print svc "|" key "|" blk; key = ""; blk = "" }
    /^[^ ]/ { flush(); svc = ""; ins = ($0 ~ /^services:/); next }
    !ins { next }
    /^  [A-Za-z0-9_.-]+:[ ]*$/ { flush(); svc = $1; sub(/:$/, "", svc); next }
    /^    [A-Za-z_0-9.-]+:/ { flush(); key = $1; sub(/:$/, "", key); blk = $0; next }
    { if (key != "") blk = blk "~" $0 }
    END { flush() }
  ' | LC_ALL=C sort
}
# stdin: rendered config. Everything that is not under services: (top-level volumes, networks, secrets).
non_service_text() { awk '/^[^ ]/ { ins = ($0 ~ /^services:/) } !ins { print }'; }

render_config() { # commit project: sets RCFG to the rendered config of a commit, cached by commit (a failure is cached too)
  local commit=$1 project=$2 out="" rc=0
  RCFG=""
  [[ -z ${CFG_CACHE[$commit]+x} ]] || { [[ ${CFG_CACHE[$commit]} != FAIL ]] || return 1; RCFG=${CFG_CACHE[$commit]}; return 0; }
  if prepare_render "$commit" "$project"; then
    out="$(cd "$RENDER_DIR" && BOSSMAN_DEPLOYER="$D" BOSSMAN_COMMIT=compare timeout 120 docker compose --project-name "$project" config 2>>"$LOG")" || rc=$?
  else
    rc=1
  fi
  rm -rf "$RENDER_DIR"
  if ((rc != 0)) || ! grep -q '^services:' <<<"$out"; then
    log "Could not render the compose settings of ${commit:0:8}."; CFG_CACHE[$commit]=FAIL; return 1
  fi
  CFG_CACHE[$commit]=$out RCFG=$out
}

# Sets HAND_REASON; returns 0 when the change has to be applied by hand, 1 when the swap can apply it.
compose_hand_reason() { # head commit
  local head=$1 commit=$2 project old new f1 f2 n gained odd
  HAND_REASON=""
  project="$(compose_project)"
  if render_config "$head" "$project"; then old=$RCFG; else old=""; fi
  if [[ -z $old ]] || ! render_config "$commit" "$project"; then
    HAND_REASON="the host could not compare this update's Compose settings with the running ones"; return 0
  fi
  new=$RCFG
  [[ $old != "$new" ]] || return 1
  f1="$STATE/hand.old" f2="$STATE/hand.new"
  split_hash <<<"$old" >"$f1"; split_hash <<<"$new" >"$f2"
  for n in $(changed_between "$f1" "$f2"); do
    if [[ ! $n =~ $SERVER_SERVICES ]]; then rm -f "$f1" "$f2"; HAND_REASON="it changes the $n service"; return 0; fi
  done
  rm -f "$f1" "$f2"
  if [[ $(non_service_text <<<"$old") != "$(non_service_text <<<"$new")" ]]; then
    HAND_REASON="it changes the volumes, networks or secrets"; return 0
  fi
  odd="$(LC_ALL=C comm -3 <(server_key_blocks <<<"$old") <(server_key_blocks <<<"$new") | tr -d '\t' | awk -F'|' -v ok="$SERVER_KEYS_OK" '$1 ~ /^server(-blue|-green)?$/ && $2 !~ ok { print $2 }' | sort -u | head -3 | tr '\n' ',')"
  gained="$(LC_ALL=C comm -13 <(reach_facts <<<"$old") <(reach_facts <<<"$new") | { grep -E '^server(-blue|-green)?\|' || true; } | head -3 | tr '\n' ';')"
  if [[ -n $gained ]]; then HAND_REASON="the server gains access to the host (${gained%;})"; return 0; fi
  if [[ -n $odd ]]; then HAND_REASON="it changes the server's ${odd%,} setting, which the host does not apply by itself"; return 0; fi
  return 1
}

# BOS-2910: the "# syntax=" line of a Dockerfile names the image BuildKit runs as the build frontend; that image reads the
# build context, the host's .env included. So a change to that line (added, removed or edited, in any Dockerfile) is hand-only.
# Case and spaces are ignored on purpose (the directive is case-insensitive); a wider match only sends more to the hand path.
# BuildKit also accepts a leading UTF-8 BOM and a "//syntax=" form, and keeps the first directive it sees, so the match is
# any line with the word "syntax" in it, whatever precedes it (BOS-2910 round 2). Any file whose name has "dockerfile" or
# "containerfile" in it counts (case-insensitive), as compose can point build.dockerfile at any name. Paths are read with
# -z and --no-renames so non-ASCII names are not quoted and a rename shows both names.
SYNTAX_LINE='syntax'
syntax_lines() { # commit path: the lines mentioning "syntax" in that file at that commit, empty if the file is absent
  g show "$1:$2" 2>/dev/null | { grep -aiE "$SYNTAX_LINE" || true; }
}
syntax_changed_files() { # head commit: Dockerfiles whose syntax lines differ, one path per line
  local p
  while IFS= read -r -d '' p; do
    [[ ${p,,} =~ (dockerfile|containerfile)[^/]*$ && ! $p =~ \.dockerignore$ ]] || continue
    if [[ $(syntax_lines "$1" "$p") != "$(syntax_lines "$2" "$p")" ]]; then printf '%s\n' "$p"; fi
  done < <(g -c core.quotepath=off diff --no-renames --name-only -z "$1" "$2")
  syntax_symlinks "$1" "$2"
  changed_symlinks "$1" "$2"
}
# BOS-2946 (Jane, BOS-2910 round 2): a symlink could point at a file whose name has no "dockerfile" in it, or at another
# symlink, so the name check above is not enough. Any changed path that is a symlink (mode 120000) at either commit goes by
# hand, whatever it is called. The repo has no symlinks today, so this costs nothing in normal use.
changed_symlinks() { # head commit: changed paths that are a symlink at either commit, one path per line
  local meta modes p
  while IFS= read -r -d '' meta; do
    IFS= read -r -d '' p || break
    modes="${meta%% *}"; modes="${modes#:}"
    meta="${meta#* }"
    if [[ $modes == 120000 || ${meta%% *} == 120000 ]]; then printf '%s\n' "$p"; fi
  done < <(g -c core.quotepath=off diff --raw -z --no-renames "$1" "$2")
}
# Round 3 (Freddy): "git show" of a symlink prints the link's target text, not the file it points at, so a Dockerfile that
# becomes a symlink to a file holding a syntax line would look unchanged. Any Dockerfile-named symlink (mode 120000) in
# either commit goes by hand: a wider match only sends more to the hand path, and the repo has none today.
syntax_symlinks() { # head commit: Dockerfile-named symlinks at either commit, one path per line
  local c ent p
  for c in "$1" "$2"; do
    # BOS-3200: `read -d ''` from a pipe reads one byte per system call, so looping over every path of the tree (about 3000
    # today, twice a check) cost 0.2 s each time. grep keeps only the symlink records (same NUL-separated lines, mode first),
    # so the loop sees a handful. grep exits 1 when there is none, which is the normal case.
    while IFS= read -r -d '' ent; do
      [[ $ent == 120000\ * ]] || continue
      p="${ent#*$'\t'}"
      if [[ ${p,,} =~ (dockerfile|containerfile)[^/]*$ && ! $p =~ \.dockerignore$ ]]; then printf '%s\n' "$p"; fi
    done < <(g ls-tree -r -z "$c" | { grep -az '^120000 ' || true; })
  done | sort -u
}

# BOS-2974: with ROOT_SCRIPTS=approve, a root-run script in the range that bash cannot parse is not taken in. Only the deployer
# script has a copy to put back; the others run from the checkout, so a broken deploy.sh would sit there and be the first thing
# the fixing deploy runs. Refusing the range before the checkout moves is the way back. Read-only; same parser the script runs under.
root_unparsable_files() { # head commit [names]: changed root-run scripts (at commit) that fail bash -n, one path per line
  [[ $ROOT_SCRIPTS == approve ]] || return 0
  local p names="${3-}" # BOS-3200: needs_hand passes the `git diff --name-only` it already ran, so it is not run twice
  [[ $# -ge 3 ]] || names="$(g diff --name-only "$1" "$2")"
  while IFS= read -r p; do
    [[ $p =~ $ROOT_RE ]] || continue
    [[ $p == scripts/host-deployer.sh ]] && continue # install-deployer.sh parses it and keeps the old copy
    g cat-file -e "$2:$p" 2>/dev/null || continue # deleted in the range: nothing to parse
    g show "$2:$p" 2>/dev/null | bash -n 2>/dev/null || printf '%s\n' "$p"
  done <<<"$names"
}

# BOS-3200: `grep -E` (keep) or `grep -Ev` (drop) of a regex over a text, in bash so no program is started: sets LINES_OUT,
# the kept lines without the final newline (what a command substitution of the grep gave).
filter_lines() { # keep|drop regex text
  local l; LINES_OUT=""
  [[ -n $3 ]] || return 0
  while IFS= read -r l || [[ -n $l ]]; do
    if [[ $l =~ $2 ]]; then
      if [[ $1 == keep ]]; then LINES_OUT+="${LINES_OUT:+$'\n'}$l"; fi
    elif [[ $1 == drop ]]; then
      LINES_OUT+="${LINES_OUT:+$'\n'}$l"
    fi
  done <<<"$3"
}

needs_hand() { # head commit
  local head=$1 commit=$2 allpaths paths cand syn bad key="$1 $2"
  if [[ -n ${HAND_CACHE[$key]+x} ]]; then
    HAND_FILES="${HAND_CACHE[$key]%%$'\x01'*}" HAND_REASON="${HAND_CACHE[$key]#*$'\x01'}"
    [[ -n $HAND_FILES ]]; return
  fi
  allpaths="$(g diff --name-only "$head" "$commit")"
  filter_lines drop "$NOT_INFRA" "$allpaths"; paths=$LINES_OUT
  filter_lines keep "$INFRA" "$paths"; filter_lines drop "$COMPOSE_FILES" "$LINES_OUT"
  HAND_FILES=$LINES_OUT HAND_REASON=""
  syn="$(syntax_changed_files "$head" "$commit")"
  if [[ -n $syn ]]; then syn="$(sort -u <<<"$syn")"; HAND_FILES+="${HAND_FILES:+$'\n'}$syn"; fi
  filter_lines keep "$COMPOSE_FILES" "$paths"; cand=$LINES_OUT
  if [[ -n $cand ]] && compose_hand_reason "$head" "$commit"; then
    HAND_FILES+="${HAND_FILES:+$'\n'}$cand"
  else
    HAND_REASON=""
  fi
  bad="$(root_unparsable_files "$head" "$commit" "$allpaths")"
  if [[ -n $bad ]]; then
    HAND_FILES+="${HAND_FILES:+$'\n'}$bad"
    HAND_REASON+="${HAND_REASON:+; }$(paste -sd, - <<<"$bad") does not parse (bash -n fails), so it was not taken in; no way back is needed because nothing moved"
  fi
  HAND_CACHE[$key]="$HAND_FILES"$'\x01'"$HAND_REASON"
  [[ -n $HAND_FILES ]]
}

service_container() { # service: its container id (the first line), empty if none; no `head` started (BOS-3200)
  local o
  o="$(compose ps -q "$1" 2>/dev/null)" || true
  printf '%s\n' "${o%%$'\n'*}"
}

# BOS-3038: the commit the live server really runs, from its own container: the server image bakes BOSSMAN_COMMIT in as an
# environment variable (the Dockerfile's ARG -> ENV), the value /api/health answers. The checkout's HEAD is not that: a
# by-hand card pins the checkout first and rebuilds later, so for a while the checkout is ahead of what runs. Blue/green
# reads the colour the proxy sends traffic to (never the standby); a single server reads the `server` service.
# Read-only. Prints one 40-character lowercase commit, or nothing for any failure (no docker, no container, a `dev`
# build, a value that is not a full commit); it never fails, so the caller falls back to the checkout.
running_commit() {
  local cid="" c line sha=""
  if bluegreen_enabled; then
    c="$(live_colour 2>/dev/null)" || return 0
    cid="$(service_container "server-$c")"
  else
    cid="$(service_container server)"
  fi
  [[ -n $cid ]] || return 0
  while IFS= read -r line; do
    if [[ $line == BOSSMAN_COMMIT=* ]]; then sha="${line#BOSSMAN_COMMIT=}"; fi
  done < <(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$cid" 2>/dev/null || true)
  if [[ $sha =~ ^[0-9a-f]{40}$ ]]; then printf '%s\n' "$sha"; fi
  return 0
}

# A service is "pending" when the live checkout's settings for it differ from what it last ran with and it has not been
# recreated since: the container id is the proof (a recreate gives a new one, a plain restart or reboot keeps it). The
# first look records the present state as applied. Reads state; writes only $STATE/applied-services.
pending_services() { # live-hashes-file: prints the pending service names
  local f="$STATE/applied-services" svc hash cid sh0 scid new="" line
  for svc in $OWNER_SERVICES; do
    hash="$(awk -v s="$svc" '$1 == s { print $2 }' "$1")"
    [[ -n $hash ]] || continue # the live stack has no such service
    cid="$(service_container "$svc")"
    [[ -n $cid ]] || { line="$(grep -E "^$svc " "$f" 2>/dev/null || true)"; [[ -z $line ]] || new+="$line"$'\n'; continue; } # not running: no verdict, keep what we knew
    line="$(grep -E "^$svc " "$f" 2>/dev/null || true)"
    if [[ -z $line ]]; then new+="$svc $hash $cid"$'\n'; continue; fi
    read -r _ sh0 scid <<<"$line"
    if [[ $sh0 == "$hash" ]]; then new+="$svc $hash $cid"$'\n'
    elif [[ $scid != "$cid" ]]; then new+="$svc $hash $cid"$'\n' # recreated since: applied
    else new+="$line"$'\n'; echo "$svc"; fi
  done
  printf '%s' "$new" >"$f.tmp" && mv "$f.tmp" "$f"
}

# Sets SVC_CHANGED (space-separated names), SVC_CHECKED (true/false), SVC_PENDING, DB_STARTED and DB_CID for available.json.
service_report() { # live-commit tip-commit [from-commit] (tip empty or equal to live: nothing to compare)
  # BOS-3038: "changed services" count from what runs (the optional third argument, the running server's commit) when it
  # is given; "pending" always reads the checkout's settings (the first argument), because it asks whether the live
  # checkout's db/proxy settings were applied, and a checkout that is ahead of the running server is exactly the case.
  SVC_CHANGED="" SVC_CHECKED=false SVC_PENDING="" DB_STARTED="" DB_CID=""
  [[ $SERVICE_COMPARE == 1 ]] || { log "Service compare is off (SERVICE_COMPARE in host.conf)."; return 0; }
  local project live="$STATE/svc.live" next="$STATE/svc.tip" from="${3:-$1}" base="$STATE/svc.base"
  project="$(compose_project)"
  render_hashes "$1" "$project" >"$live" || { rm -f "$live"; return 0; }
  if [[ -n $2 && $2 != "$from" ]]; then
    render_hashes "$2" "$project" >"$next" || { rm -f "$live" "$next"; return 0; }
    if [[ $from != "$1" ]]; then
      render_hashes "$from" "$project" >"$base" || { rm -f "$live" "$next" "$base"; return 0; }
      SVC_CHANGED="$(changed_between "$base" "$next" | tr '\n' ' ')"
    else
      SVC_CHANGED="$(changed_between "$live" "$next" | tr '\n' ' ')"
    fi
  fi
  SVC_CHECKED=true
  SVC_PENDING="$(pending_services "$live" | tr '\n' ' ')"
  DB_CID="$(service_container db)"
  if [[ -n $DB_CID ]]; then DB_STARTED="$(docker inspect -f '{{.State.StartedAt}}' "$DB_CID" 2>/dev/null || true)"; fi
  rm -f "$live" "$next" "$base"
}
json_names() { # space-separated names: a JSON array of strings
  local n out="" sep=""
  for n in $1; do jstrv "$n"; out+="$sep$JV"; sep=", "; done
  printf '[%s]' "$out"
}

# Tells the server what is waiting (when main is ahead of what runs), so it can raise the decision.
refresh_available() {
  local f="$OUTBOX/available.json" asked=0
  # rm -f removes a symlink itself, never what it points at.
  if [[ -e $INBOX/check || -L $INBOX/check ]]; then asked=1; ((DRY)) || rm -f "$INBOX/check"; fi
  if ((!asked)) && [[ -e $f && -z $(find "$f" -mmin +$((AVAILABLE_REFRESH_SECONDS / 60)) 2>/dev/null) ]]; then return 0; fi
  ((DRY)) && { log "[dry-run] would refresh $f"; return 0; }
  local head tip running base note commits="$STATE/avail.commits" paths="$STATE/avail.paths"
  head="$(g rev-parse HEAD)"; tip="$(remote_tip)"
  [[ -n $tip ]] || { log "Could not read main from origin; will try again."; return 0; }
  local heldtip=""; if [[ -r $STATE/hold ]]; then heldtip="$(<"$STATE/hold")" || heldtip=""; fi
  [[ $tip != "$heldtip" ]] || tip="$head" # held after a manual rollback until main moves on
  # BOS-3038: the range of what is waiting starts at the commit the live server runs, not at the checkout. A by-hand card's
  # first step pins the checkout ahead of what runs; counting from the checkout then hid every file in between (28 Nov:
  # docker-compose.yml, this script, launcher and runner files), so a card could offer a phone Approve that needed hands.
  # `running` is published as it is read; it becomes the range start (`base`) only when it is a commit this checkout has,
  # is an ancestor of the tip, and is not the tip itself. Anything else keeps the checkout: today's behaviour. When the
  # checkout is already at the tip nothing is offered, as before (the server's own hand-card logic covers that case).
  running="$(running_commit)"; base="$head"
  : >"$commits"; : >"$paths"
  if [[ $tip != "$head" ]]; then
    g fetch --quiet origin main || { log "git fetch failed; will try again."; return 0; }
    if [[ -n $running && $running != "$head" && $running != "$tip" ]] \
      && g cat-file -e "$running^{commit}" 2>/dev/null && g merge-base --is-ancestor "$running" "$tip" 2>/dev/null; then
      base="$running"
      rm -f "$STATE/avail.running.note"
    elif [[ $running != "$head" && $running != "$tip" ]]; then
      # One line, once per reason (this refresh runs often): why the card counts from the checkout.
      note="the running server's commit could not be read"
      [[ -z $running ]] || note="the running server's commit ${running:0:12} is not an ancestor of main in this checkout"
      if [[ $(cat "$STATE/avail.running.note" 2>/dev/null) != "$note" ]]; then
        printf '%s\n' "$note" >"$STATE/avail.running.note"
        log "Counting the next update from the checkout: $note."
      fi
    fi
    if g merge-base --is-ancestor "$head" "$tip"; then
      # The whole range, never a page of it: the card's change count, its ticket list and the "urgent fix" heading are all
      # read from this list. Until BOS-1826 it stopped at the newest 30 (-n 30), so a long gap between deploys showed
      # "30 changes" and dropped older merges, live fixes among them. A line is ~120 bytes, so even 1,000 commits is small.
      g log --format='%H %s' "$base..$tip" >"$commits"
      g diff --name-only "$base" "$tip" >"$paths"
    else
      tip="" # main is not a fast-forward of what runs: nothing can be offered
    fi
  fi
  local out="" sep="" line sha p
  while IFS= read -r line; do
    [[ -n ${line//[[:space:]]/} ]] || continue
    sha="${line%% *}"; jstrv "$sha"; out+="$sep{\"sha\": $JV, \"subject\": "; jstrv "${line#* }"; out+="$JV}"; sep=", "
  done <"$commits"
  local clist="[$out]" plist="" ilist="" rlist="" runner=false
  sep="" out=""
  # Every changed path, uncapped (BOS-1826): the card counts files and migrations from this list and looks in it for
  # scripts/host-deployer.sh, which git lists late (paths are sorted), so the old 300-path cap could hide the copy step.
  while IFS= read -r p; do
    [[ -n ${p//[[:space:]]/} ]] || continue
    jstrv "$p"; plist+="$sep$JV"; sep=", "
    if [[ $p =~ $ROOT_RE ]]; then rlist+="${rlist:+, }$JV"; fi # BOS-2884: the root-run scripts this range changes
    if [[ $p =~ $RUNNER_PATHS ]]; then runner=true; fi
  done <"$paths"
  # Only what really sends the update to the hand path (BOS-2885): the same verdict as the refusal and pick_newest_checked.
  local hreason="" phone="" phonepaths="" pplist=""
  if [[ $tip != "$head" ]] && needs_hand "$base" "$tip"; then
    while IFS= read -r p; do
      [[ -n $p ]] || continue
      jstrv "$p"; ilist+="${ilist:+, }$JV"
    done <<<"$HAND_FILES"
    [[ -z $HAND_REASON ]] || hreason=", \"handReason\": $(jstr "$HAND_REASON")"
    # BOS-2901: the update needs hands, but the commits before the first hand change may not. Walk main's own history
    # (first parents) from the tip back, newest first, and publish the newest one whose net change from what runs needs no
    # hand: the server then offers a phone Deploy card for it and a hand card for the rest. The same needs_hand verdict as
    # above (no second copy of the rule); the tip's own HAND_FILES/HAND_REASON are put back so they still publish.
    local keep_files="$HAND_FILES" keep_reason="$HAND_REASON" c
    while IFS= read -r c; do
      [[ -n $c && $c != "$tip" ]] || continue
      grep -q "^$c " "$commits" || continue # only commits the card lists
      if needs_hand "$base" "$c"; then continue; fi
      phone="$c"; break
    done < <(g rev-list --first-parent "$tip" "^$base" 2>/dev/null || true)
    HAND_FILES="$keep_files" HAND_REASON="$keep_reason"
    if [[ -n $phone ]]; then
      phonepaths="$(g diff --name-only "$base" "$phone" 2>/dev/null | while IFS= read -r p; do [[ -n $p ]] && printf '%s\n' "$p"; done || true)"
      local pr=false prlist=""
      while IFS= read -r p; do
        [[ -n $p ]] || continue
        jstrv "$p"; pplist+="${pplist:+, }$JV"
        if [[ $p =~ $RUNNER_PATHS ]]; then pr=true; fi
        # BOS-2975: the root-run scripts the phone deploy takes (head..phone), not the whole waiting range up to the tip.
        if [[ $p =~ $ROOT_RE ]]; then prlist+="${prlist:+, }$JV"; fi
      done <<<"$phonepaths"
      hreason+=", \"phoneTip\": $(jstr "$phone"), \"phonePaths\": [$pplist], \"phoneRootPaths\": [$prlist], \"phoneRunnerChanged\": $pr"
    fi
  fi
  # What this install really looks like, so the owner's hand-apply steps never guess a folder (BOS-269).
  local srcdir deployerdir bg=false colour="" soak=""
  srcdir="$(cd "$REPO" 2>/dev/null && pwd)" || srcdir=""
  deployerdir="$(cd "$D" 2>/dev/null && pwd)" || deployerdir=""
  if bluegreen_enabled; then bg=true; colour="$(live_colour 2>/dev/null)" || colour=""; fi
  # The standby window as this host really runs it (host.conf's SOAK_SECONDS), so the server's trial wording matches it.
  # A fragment with its own separator and quoting, so the JSON stays valid whatever the setting; absent = not blue/green.
  if [[ $bg == true ]]; then
    if [[ $SOAK_SECONDS =~ ^[0-9]{1,6}$ ]]; then soak=", \"soakSeconds\": $SOAK_SECONDS"; else log "SOAK_SECONDS is not a whole number of seconds; not reporting the trial length."; fi
  fi
  # Which services the update changes, and which of db/proxy still run with older settings than the live checkout (BOS-487).
  service_report "$head" "$tip" "$base"
  local svc
  svc=", \"changedServices\": $(json_names "$SVC_CHANGED"), \"servicesChecked\": $SVC_CHECKED, \"pendingServices\": $(json_names "$SVC_PENDING")"
  if [[ -n $DB_CID ]]; then svc+=", \"dbContainerId\": $(jstr "$DB_CID"), \"dbStartedAt\": $(jstr "$DB_STARTED")"; fi
  svc+="$hreason"
  # BOS-3038: the live server's own commit (empty when it could not be read); `deployed` stays the checkout's HEAD.
  svc+=", \"running\": $(jstr "$running")"
  printf '{"version": 1, "checkedAt": %s, "deployed": %s, "tip": %s, "commits": %s, "paths": [%s], "infraPaths": [%s], "rootScripts": %s, "rootReason": %s, "rootPaths": [%s], "runnerChanged": %s, "srcDir": %s, "deployerDir": %s, "bluegreen": %s, "liveColour": %s%s%s}' \
    "$(jstr "$(now)")" "$(jstr "$head")" "$(jstr "$tip")" "$clist" "$plist" "$ilist" "$(jstr "$ROOT_SCRIPTS")" "$(jstr "$ROOT_REASON")" "$rlist" "$runner" "$(jstr "$srcdir")" "$(jstr "$deployerdir")" "$bg" "$(jstr "$colour")" "$soak" "$svc" >"$f.tmp"
  chmod 644 "$f.tmp"; mv "$f.tmp" "$f"
}

# ---------------------------------------------------------------------------------------------------
# The "This host" report (BOS-427, BOS-541; moved out of this script by BOS-2890).
# scripts/host-report.sh reads the machine's own name and, for the folders it knows, their owner, group, mode and
# role, with `stat` only (never their contents), plus the allowlisted facts (its host_extra_facts; no copy here). The server's
# owner-card lint (R6) uses the folder rows to refuse a step that would run as the owner's login and hit a folder
# that login can't read, or would open a backup, data or secrets folder to everyone. It is a separate script so a
# fix to that report changes an app file, which the server deploys itself, and not what root runs: before, about
# three updates in four said "this changes scripts that run as administrator" for report fixes alone.
# This script still hands it the settings and log it has (the report must read the same folders a deploy uses), and
# runs it every tick; a host whose checkout does not have it yet keeps reporting nothing until the next update.
# The reporter runs WITHOUT root (BOS-2890 review): this script runs as root, and the reporter is an app file the
# server updates by itself, so a change to it must not become code that runs as root unvetted. When this run is root,
# root reads the only two facts that need it (the repo probe and the docker chain, below), then runs the reporter as
# the checkout's owner on the facts it hands over. That reporter is a fresh copy root makes each tick in a folder root
# owns. The reporter prints the report to stdout, which root itself opened to a file root names; root then takes one
# capped copy of that file, checks and publishes that copy, and the report never passes through a file the user can
# still swap: the reporter holds nothing of root's (plan §1).
#   - New files matter: outbox is root:root 755 and state is root:root 700 (docs/09), so that user can write neither.
#     The run gets one folder under the deployer folder (root:root 755), mode 711 so the owner can reach in but not list
#     it; it cannot sit under state/ (700), or the owner could not open its own copy of the reporter. The reporter's
#     stdout and stderr go to root-open `stdout`/`stderr` files (mode 644) in that folder, through no pipe and no folder
#     the user can swap.
#   - The deploy lock (fd 9) and every other inherited fd are closed before the drop, so a process the reporter leaves
#     behind can neither keep the lock (which would stop every later tick and the rollback) nor write into the next
#     report (Jane's blocking 1). Root never waits for the reporter's output to end: it reads the files after the run.
#   - The run is its own session and is killed as a whole at the limit (`setsid` + `kill -- -pgid`), so a child left
#     behind holds nothing of root's; it may only survive as the checkout's owner. The files are capped at 2 MiB each
#     while they are written (`prlimit --fsize`) and stderr is read at most 64 KiB.
#   - If root OWNS the checkout, the reporter is never run as root (it would be a way to run merged code as root); BOS-3336:
#     it runs as the host's `nobody` account instead, by number, and the repo probe stays root's own git (see
#     write_host_facts). With no usable `nobody` account it is not run and root logs one line. A docker-group owner is not refused: the run drops supplementary groups (`--clear-groups`), so
#     it never has the docker group and cannot reach the docker socket (BOS-2890, Dougal and Freddy round 5).
# The reporter is given a short environment, not this script's whole one (root's cron may have filled it with secrets):
# PATH, the settings it reads, and the facts root read for it (BOSSMAN_REPORT_ENV). Its one warning line goes to this
# script's log. Exit 0 when a report was published; 1 with one line on stderr when there was none (the caller logs it
# and goes on).
report_script() { printf '%s/scripts/host-report.sh' "$REPO"; }
# BOS-3064 (Freddy): close every inherited file descriptor above 2 in THIS shell, for a subshell that is about to exec
# code the checkout's owner controls. A fixed list (3 to 9) leaves a descriptor such as fd 10, which a launcher or service
# wrapper may have opened, readable and writable by that code. The list comes from /proc/self/fd (the shell's own, read
# into a glob first so the directory handle is already closed); with no /proc it falls back to 3 to 255.
close_inherited_fds() {
  local f fd
  if [[ -d /proc/self/fd ]]; then
    for f in /proc/self/fd/*; do
      fd=${f##*/}
      [[ $fd =~ ^[0-9]+$ ]] && ((fd > 2)) && { eval "exec $fd>&-" 2>/dev/null || true; }
    done
  else
    for ((fd = 3; fd <= 255; fd++)); do eval "exec $fd>&-" 2>/dev/null || true; done
  fi
  return 0
}
# BOS-2890: the facts the reporter cannot read for itself. The probe cache (`state/`) and the docker socket are root's,
# so root does the one `git ls-remote` and the docker reads the reporter used to do, into files the reporter reads.
report_probe() { # cache seconds [uid gid]: sets REPORT_PROBE (ok|failed), REPORT_PROBE_AT and REPORT_PROBE_ENC (the
                # reason, base64) and writes the cache file. As root (uid/gid given) every git read of the checkout runs
                # as that owner (setpriv), never as root, so the checkout's .git and deploy key are read with its rights.
  local cache=$1 seconds=${2:-3600} uid=${3:-} gid=${4:-} errf="$STATE/repo-probe.err" rc=0 ok=0 now_s url ohost="" sshbase probe_ssh why=""
  REPORT_PROBE=failed REPORT_PROBE_AT="" REPORT_PROBE_ENC=""
  # Run git as the checkout's owner when asked (root), else as the current user. HOME is neutralised to the owner's own
  # (or /nonexistent) so root's HOME never reaches it; the deploy key's UserKnownHostsFile is named in core.sshCommand.
  local home_dir=""
  if [[ -n $uid && $uid =~ ^[0-9]{1,10}$ && $gid =~ ^[0-9]{1,10}$ ]]; then
    home_dir="$(getent passwd "$uid" 2>/dev/null | cut -d: -f6)"
    [[ -n $home_dir && -d $home_dir ]] || home_dir=/nonexistent
  fi
  # BOS-3064: what git runs here can be the owner's own code (core.sshCommand is the checkout's setting), so as root it gets
  # what the reporter's run gets: every fd above 2 closed (fd 9 is the deploy lock: a child that outlived the tick would keep it
  # and stop every later tick and --rollback), stdin from /dev/null, a session of its own that `timeout` stops at the limit,
  # and `env -i` with only PATH, HOME and the one GIT_SSH_COMMAND the probe sets (root's cron may have filled the rest with
  # secrets). Unprivileged, it is the same user as the deployer: the fds are closed and the lock cannot be held by a child.
  git_owner() { # timeout_secs git-args: run git as the owner when uid is set (root), else as the current user; $REPO is the checkout
    local tmo=$1
    shift
    # BOS-3084: git starts the ssh the checkout names (core.sshCommand, or the owner's ProxyCommand), and that ssh and
    # anything it starts in the background would inherit the deploy lock (fd 9) and keep it after `timeout` kills git:
    # every later tick then stops at `flock -n 9`. So the inherited fds are closed on the git command, as the
    # reporter run closes them. As root the owner's git also gets a short environment (root's cron environment may hold
    # secrets): HOME, a fixed PATH, and the ssh command the caller set for this one call.
    if [[ -n $uid && $uid =~ ^[0-9]{1,10}$ && $gid =~ ^[0-9]{1,10}$ ]]; then
      # BOS-3064 on top of BOS-3084: every fd above 2 closed (not a fixed 3 to 9), stdin from /dev/null, a session of its own
      # that `timeout -k` stops at the limit, and BOS-3084's short environment with its fixed PATH.
      local -a genv=()
      [[ -z ${GIT_SSH_COMMAND:-} ]] || genv=(GIT_SSH_COMMAND="$GIT_SSH_COMMAND")
      (umask 022; close_inherited_fds; env -i HOME="$home_dir" PATH=/usr/local/bin:/usr/bin:/bin ${genv[@]+"${genv[@]}"} \
        setsid timeout -k 5 "$tmo" setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs -- git -C "$REPO" "$@" \
        </dev/null)
    else
      (umask 022; close_inherited_fds; setsid timeout -k 5 "$tmo" git -C "$REPO" "$@" </dev/null)
    fi
  }
  url="$(git_owner 20 remote get-url origin 2>/dev/null)" || url=""
  case $url in
    https://* | http://* | ssh://* | *@*:*) ;;
    *) return 0 ;; # no origin, or one we don't probe: leave it "failed" and let the reporter's own case say so
  esac
  now_s="$(date +%s)"
  if [[ -f $cache && $(stat -c %Y "$cache" 2>/dev/null || echo 0) -gt $((now_s - seconds)) ]]; then
    read -r REPORT_PROBE REPORT_PROBE_AT REPORT_PROBE_ENC <"$cache" || true
    [[ $REPORT_PROBE =~ ^(ok|failed)$ ]] || REPORT_PROBE=failed
    return 0
  fi
  # BOS-1584: the probe must reach origin exactly as a deploy's `g fetch` does (the checkout's core.sshCommand holds
  # the deploy key), so start from it and add only the no-prompt options; ssh keeps the first value of an option.
  sshbase="$(git_owner 10 config --get core.sshCommand 2>/dev/null || true)"
  [[ -n $sshbase ]] || sshbase="ssh"
  probe_ssh="$sshbase -o BatchMode=yes -o ConnectTimeout=10"
  : >"$errf" 2>/dev/null || true
  if (GIT_SSH_COMMAND="$probe_ssh" git_owner 20 ls-remote origin refs/heads/main >/dev/null 2>"$errf"); then ok=1; else rc=$?; fi
  if ((!ok)) && (GIT_SSH_COMMAND="$probe_ssh" git_owner 20 ls-remote origin HEAD >/dev/null 2>"$errf"); then ok=1; else ((ok)) || rc=$?; fi
  ((ok)) && REPORT_PROBE=ok
  REPORT_PROBE_AT="$(now)"
  # The reason, secret-free, exactly as the reporter's block made it: the host is replaced, tokens are cut, one line.
  if [[ -n $url ]]; then ohost="${url#*://}"; [[ $url == *://* ]] || ohost="$url"; ohost="${ohost#*@}"; ohost="${ohost%%[/:]*}"; fi
  [[ $ohost =~ ^[A-Za-z0-9_.-]{1,255}$ ]] || ohost=""
  if [[ $REPORT_PROBE == failed ]]; then
    local -a lines=()
    if [[ -s $errf ]]; then mapfile -t lines <"$errf"; fi
    ((${#lines[@]})) || lines=("git ls-remote exited with status $rc")
    local sedh=""; [[ -n $ohost ]] && sedh="s#$ohost#<code host>#g; "
    why="$(printf '%s\n' "${lines[@]}" | grep -v '^[[:space:]]*$' | grep -v '^Warning:' | head -n 1 | cut -c1-200 \
      | sed -E "${sedh}s#[A-Za-z][A-Za-z0-9+.-]*://[^[:space:]]+#<address>#g; s/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/<user>@<host>/g; s/[A-Za-z0-9_-]{20,}/<key>/g" || true)"
    [[ -n $why ]] || why="git ls-remote exited with status $rc"
  fi
  rm -f "$errf" 2>/dev/null || true
  REPORT_PROBE_ENC="$(printf '%s' "$why" | base64 -w0 2>/dev/null || printf '%s' "$why" | base64 | tr -d '\n')"
  printf '%s %s %s\n' "$REPORT_PROBE" "$REPORT_PROBE_AT" "$REPORT_PROBE_ENC" >"$cache" 2>/dev/null || true
}
# BOS-2890: the docker reads the reporter's facts block needs, done by root in the same order and with the same fixed
# `--format` strings as the block (Jane's condition: docker facts only from fixed fields). Each file holds exactly what
# one `dk …` call printed, so the block's own parsing does not change: ps-compose, ps-launcher, ps-ntfy, and the same
# inspect reads for the containers those listings name. A failed read leaves a short line beginning "error", which the
# block's regexes already drop, so a failure means fewer facts and never a stalled tick. Nothing here reads a request.
# These reads are the one thing this script shares with the reporter (Rod, round 7): each is recorded under dk_key of
# its arguments, which the reporter's docker_read looks up by the same key. scripts/host-report.test.sh fails when the
# reporter asks for a read this function does not record. The add-on list is the reporter's own; keep both the same.
ADDON_SERVICES="tailscale:tailscale ntfy:ntfy penpot:penpot-frontend" # add-on name:Compose service label
have_docker() { command -v docker >/dev/null 2>&1; }
# shellcheck disable=SC2317 # BOS-3200: report_docker_facts now makes the same key with its own dk_k (hashed once per read); scripts/host-report.test.sh checks the keys it records equal the reporter's
dk_key() { printf 'docker.%s' "$(printf '%s\0' "$@" | sha256sum | cut -c1-24)"; }
report_docker_facts() { # dir
  local dir=$1 ids_nonrunning="" cid cstate_str fmt ncont sids sid svcname pair name
  have_docker || return 0
  local fmt_ps='{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Status}}\t{{.RunningFor}}\t{{or (.Label "com.docker.compose.project") "-"}}\t{{or (.Label "com.docker.compose.service") "-"}}\t{{or (.Label "boss-man.stack") "-"}}\t{{or (.Label "boss-man.company") "-"}}'
  fmt="$fmt_ps"
  # Every read here is the same call the reporter's block makes through docker_read, recorded under the same name
  # (dk_key), so the reporter reads exactly what root saw. Order and fixed --format strings match the block.
  # BOS-3200: the key (dk_key's text, from the same hash) is worked out once per distinct read and kept, where it was
  # worked out again to read each file back, and the files are read back by bash (`$(<file)`), not `cat` and `head`.
  local -A keys=()
  local DK_K="" DK_OUT=""
  dk_k() { # docker args: sets DK_K to dk_key of them
    local ck h
    printf -v ck '%s\x1f' "$@"
    if [[ -z ${keys[$ck]+x} ]]; then h="$(printf '%s\0' "$@" | sha256sum)"; keys[$ck]="docker.${h:0:24}"; fi
    DK_K=${keys[$ck]}
  }
  dk_read() { # docker args: sets DK_OUT to what dkr recorded for that read (empty when it recorded nothing)
    DK_OUT=""; dk_k "$@"
    if [[ -r $dir/$DK_K.txt ]]; then DK_OUT="$(<"$dir/$DK_K.txt")" || DK_OUT=""; fi
  }
  dkr() { # docker args: one read, recorded under its key (a failed read records nothing)
    local out
    dk_k "$@"; out="$(timeout 10 docker "$@" 2>/dev/null)" || return 0
    printf '%s' "$out" >"$dir/$DK_K.txt" 2>/dev/null || true
  }
  dkr ps -a --filter label=com.docker.compose.project --format "$fmt"
  dkr ps -a --filter label=boss-man.launcher=1 --format "$fmt"
  local listing
  # BOS-2890: a newline between the two reads. Each recorded file has no trailing newline, so gluing them would run
  # the last Compose row into the first launcher row and drop the first launcher runner out of the counts.
  local lst_a lst_b
  dk_read ps -a --filter label=com.docker.compose.project --format "$fmt"; lst_a=$DK_OUT
  dk_read ps -a --filter label=boss-man.launcher=1 --format "$fmt"; lst_b=$DK_OUT
  listing="$lst_a"$'\n'"$lst_b"
  while [[ $listing == *$'\n' ]]; do listing=${listing%$'\n'}; done # as the `$(printf …)` it was dropped trailing newlines
  while IFS=$'\t' read -r cid _ cstate_str _; do
    [[ $cid =~ ^[0-9a-f]{6,64}$ && $cstate_str != running ]] && ids_nonrunning+=" $cid"
  done <<<"$listing"
  # The exit code, the restart policy and the health start period, per id the listing names. Health reads are made for
  # every id (a running container can be unhealthy); the rest only for the stopped ones.
  # shellcheck disable=SC2016 # the braces are a Go template for docker, not shell expansion
  local allids
  # BOS-3230: no {6,64} in the awk regex. mawk 1.3.4 (Debian bookworm's default awk) has no interval braces, so it
  # matched nothing and root recorded no per-container read; the length test means the same under every awk.
  allids="$(awk -F'\t' '$1 ~ /^[0-9a-f]+$/ && length($1) >= 6 && length($1) <= 64 { print $1 }' <<<"$listing" | sort -u)"
  for cid in $allids; do
    dkr inspect -f '{{.State.StartedAt}}|{{if .Config.Healthcheck}}{{.Config.Healthcheck.StartPeriod}}{{end}}' "$cid"
    dkr inspect -f '{{.State.Health.FailingStreak}}{{range .State.Health.Log}}{{"\n"}}{{.ExitCode}} {{json .Output}}{{end}}' "$cid"
  done
  for cid in $ids_nonrunning; do
    dkr inspect -f '{{.State.ExitCode}}' "$cid"
    dkr inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$cid"
  done
  # Restart counts (max), for every container of a compose project.
  dkr ps -aq --filter label=com.docker.compose.project
  local ids
  dk_read ps -aq --filter label=com.docker.compose.project; ids=$DK_OUT
  if [[ -n ${ids//[[:space:]]/} ]]; then
    # shellcheck disable=SC2086 # docker's own ids, one per line
    dkr inspect -f '{{.RestartCount}}' $ids
  fi
  # BOS-4108: memory in use per container (one `docker stats --no-stream`), then each container's memory limit, log
  # path, driver and configured size. Root makes the same reads the reporter makes (container_facts in host-report.sh),
  # over every container on the host (one unfiltered listing, with state and labels, so network guards, helpers and
  # containers outside Compose are included and a failed inspect still leaves the labels known).
  # Root also stats the log file itself, which the reporter (the checkout's owner) may not open, and hands its size
  # over as BOSSMAN_REPORT_LOG_SIZES: one "<id> <bytes>" line per container whose log has a file.
  local fmt_c='{{.ID}}\t{{.Names}}\t{{.State}}\t{{or (.Label "com.docker.compose.project") "-"}}\t{{or (.Label "com.docker.compose.service") "-"}}\t{{or (.Label "boss-man.stack") "-"}}\t{{or (.Label "boss-man.launcher") "-"}}\t{{or (.Label "com.bossman.install") "-"}}'
  dkr ps -a --format "$fmt_c"
  local c_lst
  dk_read ps -a --format "$fmt_c"; c_lst=$DK_OUT
  local -a cids=()
  local seen_c="" ccid ccname
  while IFS=$'\t' read -r ccid ccname _; do
    [[ $ccid =~ ^[0-9a-f]+$ && ${#ccid} -ge 6 && ${#ccid} -le 64 ]] || continue
    [[ $ccname =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || continue
    [[ " $seen_c " == *" $ccname "* ]] && continue
    seen_c+=" $ccname"; cids+=("$ccid")
  done < <(printf '%s\n' "$c_lst")
  local state_dir="${STATE:-$dir}"
  # Reset every tick, so log sizes from containers that are gone are never handed over as today's.
  : >"$state_dir/report-log-sizes.txt" 2>/dev/null || true
  if ((${#cids[@]})); then
    dkr stats --no-stream --format '{{.ID}}\t{{.Name}}\t{{.MemUsage}}' "${cids[@]}"
    local inspect_fmt='{{.LogPath}}|{{.HostConfig.LogConfig.Type}}|{{index .HostConfig.LogConfig.Config "max-size"}}|{{.HostConfig.Memory}}|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{index .Config.Labels "boss-man.stack"}}|{{index .Config.Labels "boss-man.launcher"}}|{{index .Config.Labels "com.bossman.install"}}'
    local loginfo logpath logsize
    for ccid in "${cids[@]}"; do
      dkr inspect -f "$inspect_fmt" "$ccid"
      dk_read inspect -f "$inspect_fmt" "$ccid"; loginfo=$DK_OUT
      logpath="${loginfo%%|*}"
      if [[ -n $logpath && $logpath != "<no value>" ]]; then
        logsize="$(stat -c %s "$logpath" 2>/dev/null)" || logsize=""
        [[ $logsize =~ ^[0-9]+$ ]] && printf '%s %s\n' "$ccid" "$logsize"
      fi
    done >"$state_dir/report-log-sizes.txt" 2>/dev/null || true
  fi
  # The ntfy add-on: its name, its networks and start time, its subscriber count, and whether a server shares a network.
  dkr ps --filter label=com.docker.compose.service=ntfy --format '{{.Names}}'
  dk_read ps --filter label=com.docker.compose.service=ntfy --format '{{.Names}}'; ncont=${DK_OUT%%$'\n'*} # the first line
  if [[ $ncont =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]]; then
    # shellcheck disable=SC2016 # Go template
    dkr inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$ncont"
    # shellcheck disable=SC2016 # Go template
    dkr inspect -f '{{.State.StartedAt}}' "$ncont"
    dkr exec "$ncont" wget -qO- http://localhost:9090/metrics
  fi
  for svcname in server server-blue server-green; do # label filters are ANDed, so one call each
    dkr ps --filter "label=com.docker.compose.service=$svcname" --format '{{.ID}}'
  done
  # BOS-4512: the commit the running launcher image was built from (its label), for a by-hand update's launcher step.
  dkr ps --filter label=com.docker.compose.project=boss-man --filter label=com.docker.compose.service=launcher --format '{{or (.Label "boss-man.stack") "-"}} {{or (.Label "org.opencontainers.image.revision") "-"}}'
  sids=""
  for svcname in server server-blue server-green; do
    dk_read ps --filter "label=com.docker.compose.service=$svcname" --format '{{.ID}}'; sids+="$DK_OUT "
  done
  for sid in $sids; do
    # shellcheck disable=SC2016 # Go template
    dkr inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$sid"
  done
  # The add-ons (tailscale, ntfy, penpot): each service's ids and state, and tailscale's own status.
  for pair in $ADDON_SERVICES; do
    name="${pair%%:*}" svc="${pair#*:}"
    dkr ps -a --filter "label=com.docker.compose.service=$svc" --format '{{.ID}} {{.State}}'
    # BOS-4485: Penpot's Compose volumes, so a deliberate stop (containers gone, volumes kept) is reported as stopped
    # rather than not set up. Filtered by the volume label deploy/penpot.yml gives them, never by project or host name.
    if [[ $name == penpot ]]; then
      dkr volume ls --filter label=com.docker.compose.volume=penpot_postgres_v15 --format '{{.Name}}'
      dkr volume ls --filter label=com.docker.compose.volume=penpot_assets --format '{{.Name}}'
    fi
    if [[ $name == tailscale ]] && ! command -v tailscale >/dev/null 2>&1; then
      local tids tre=$' running(\n|$)' tfirst # a line ending in " running" (it was a grep, a head and a cut)
      dk_read ps -a --filter "label=com.docker.compose.service=$svc" --format '{{.ID}} {{.State}}'; tids=$DK_OUT
      if [[ $tids =~ $tre ]]; then
        tfirst=${tids%%$'\n'*}
        dkr exec "${tfirst%% *}" tailscale status --json
      fi
    fi
  done
  # The ntfy reach check compares the networks above; nothing more to read there.
  # BOS-2919: Docker's disk use from `docker system df`, for the disk-trend warning. It is a heavy read on a big host,
  # so it is made at most once a day: the result is kept in state/ (root 700) with the day it was taken, and every tick
  # copies that day's text under the same dk_key the reporter looks up. The format is fixed and explicit (Jane's
  # BOS-2890 condition), so the text is the same across Docker versions and the reporter can parse it.
  # Dougal's infra review: a failure is stamped too, so it does not retry every tick (an attempt at most hourly); the
  # cache is copied only when it is today's, so yesterday's figures are never published as today's (with no read this
  # day, the reporter finds no key and writes docker.probeWhy, which is what "records why" asks for). The timeout is
  # longer than the other reads because on a big host `system df` is slow.
  local dfday dfcache dfstamp dfattempt dfnow dfcache_key dfout
  dfcache="${STATE:-$dir}/report-docker-df.txt" dfstamp="${STATE:-$dir}/report-docker-df.day" dfattempt="${STATE:-$dir}/report-docker-df.attempt"
  dfnow="$(date -u +%Y-%m-%d)"
  dfday="$(cat "$dfstamp" 2>/dev/null)" || dfday=""
  # No read yet today, and the last attempt is at least an hour old (or there is none): try once.
  local dfnow_s dfattempt_s
  dfnow_s="$(date -u +%s)"
  dfattempt_s="$(cat "$dfattempt" 2>/dev/null)" || dfattempt_s=""
  [[ $dfattempt_s =~ ^[0-9]+$ ]] || dfattempt_s=0
  if [[ $dfday != "$dfnow" ]] && ((dfnow_s - dfattempt_s >= 3600)); then
    printf '%s' "$dfnow_s" >"$dfattempt" 2>/dev/null || true
    if dfout="$(timeout 45 docker system df --format '{{.Type}}\t{{.Size}}\t{{.Reclaimable}}' 2>/dev/null)" && [[ -n $dfout ]]; then
      printf '%s' "$dfout" >"$dfcache" 2>/dev/null || true
      printf '%s' "$dfnow" >"$dfstamp" 2>/dev/null || true
      dfday="$dfnow"
    fi
  fi
  # Only today's read is published; a cache from another day is left alone and the reporter reports nothing for Docker.
  if [[ $dfday == "$dfnow" ]] && [[ -s $dfcache ]]; then
    dfcache_key="$(dk_key system df --format '{{.Type}}\t{{.Size}}\t{{.Reclaimable}}')"
    cp -f "$dfcache" "$dir/$dfcache_key.txt" 2>/dev/null || true
  fi
  return 0
}
# The reporter's environment as one base64 block of NUL-separated KEY=value (base64 because a command substitution
# cannot carry NUL bytes), decoded by the reporter with `base64 -d` and `read -d ''`.
report_env_block() {
  local k
  {
    for k in REPO BOSSMAN_BACKUP_DIR BOSSMAN_DATA DOCKER_HOST NTFY_BASE_URL REPO_PROBE_SECONDS COMPOSE_FILE \
      BOSSMAN_BIND BOSSMAN_HOST_PORT BOSSMAN_PORTAL_BIND BOSSMAN_PORTAL_HOST_PORT PENPOT_BIND PENPOT_HOST_PORT NTFY_BIND NTFY_HOST_PORT \
      BOSSMAN_REPORT_DOCKER_DIR BOSSMAN_REPORT_PROBE BOSSMAN_REPORT_PROBE_AT BOSSMAN_REPORT_PROBE_ENC \
      BOSSMAN_REPORT_HOLD_SIZE BOSSMAN_REPORT_NETGUARD_ENV BOSSMAN_REPORT_NETGUARD_LINES \
      BOSSMAN_REPORT_BLUEGREEN BOSSMAN_REPORT_LIVE_COLOUR BOSSMAN_REPORT_LOG_SIZES BOSSMAN_REPORT_PROJECT BOSSMAN_REPORT_STACK BOSSMAN_REPORT_PENPOT_CONFIGURED BOSSMAN_REPORT_BACKUPS; do
      [[ -n ${!k:-} ]] && printf '%s=%s\0' "$k" "${!k}"
    done
  } | base64 -w0 2>/dev/null || true
}
# BOS-4485: whether Penpot's settings exist, read by root and handed to the reporter as one yes/no value
# (BOSSMAN_REPORT_PENPOT_CONFIGURED=yes, empty otherwise), never the file or any secret. The reporter of a root-owned
# checkout runs as `nobody` and cannot open a private .env, so without this a Penpot whose settings remain would only be
# found by its volumes (and would read not_set_up if its volumes were removed). Root opens the file ONCE and checks the
# open file, not the path, exactly as report_netguard_facts does: it must be a plain file root itself owns and no one
# else can write. Only the presence of a non-empty PENPOT_SECRET_KEY, PENPOT_DB_PASSWORD, PENPOT_BIND or
# PENPOT_PUBLIC_URI line is recorded. Sets the variable (empty when nothing is handed over); never fails.
report_penpot_facts() {
  # shellcheck disable=SC2034 # handed to the reporter by name: report_env_block reads it with ${!k}
  BOSSMAN_REPORT_PENPOT_CONFIGURED=""
  if [[ -n ${PENPOT_SECRET_KEY:-} || -n ${PENPOT_DB_PASSWORD:-} || -n ${PENPOT_BIND:-} || -n ${PENPOT_PUBLIC_URI:-} ]]; then
    # shellcheck disable=SC2034 # as above
    BOSSMAN_REPORT_PENPOT_CONFIGURED=yes
    return 0
  fi
  local st mode nl v
  {
    st="$(stat -L -c '%F %u %a' /dev/stdin 2>/dev/null)" || return 0
    [[ $st =~ ^regular\ (empty\ )?file\ 0\ ([0-7]{3,4})$ ]] || return 0
    mode="${BASH_REMATCH[2]}"
    (((8#$mode & 8#022) == 0)) || return 0
    while IFS= read -r nl || [[ -n $nl ]]; do
      if [[ $nl =~ ^[[:space:]]*(export[[:space:]]+)?PENPOT_(SECRET_KEY|DB_PASSWORD|BIND|PUBLIC_URI)[[:space:]]*=(.*)$ ]]; then
        v="${BASH_REMATCH[3]}"
        v="${v#"${v%%[![:space:]]*}"}"; v="${v%"${v##*[![:space:]]}"}"
        v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"
        if [[ -n $v ]]; then
          # shellcheck disable=SC2034 # as above
          BOSSMAN_REPORT_PENPOT_CONFIGURED=yes
          break
        fi
      fi
    done
  } 2>/dev/null <"$REPO/.env" || true
  return 0
}
# BOS-3347: the network guard's allow lines, read by root and handed to the reporter as facts. The reporter of a root-owned
# checkout runs as `nobody` (BOS-3336) and cannot open a private `.env`, so without this the panel said the `.env` was not
# readable and the allow-line comparison was skipped for good. Root reads only what it must hand over: the
# BOSSMAN_NETGUARD_ALLOW lines, each cut down to its host:port entries (the same filter the reporter applies, so a token that
# is not host:port, a comment and every other key never leave root). The reporter gets two values, never the file:
#   BOSSMAN_REPORT_NETGUARD_ENV=found          the .env was read (the line list may still be empty)
#   BOSSMAN_REPORT_NETGUARD_LINES=<text>       one `BOSSMAN_NETGUARD_ALLOW=host:port host:port` line per line in the file, in order
# Root opens the file ONCE and checks the open file, not the path, so a link planted in the checkout (a folder another account
# can write) cannot make root read some other file: it must be a plain file that root itself owns and that no one else can
# write. A `.env` the checkout's owner owns is skipped here: the reporter runs as that owner and reads it with its own rights.
# Anything else (no file, a link, not root's, writable by others, unreadable) hands over nothing, and the reporter says what it
# can see, as it did before. Sets both variables (empty when nothing is handed over); never fails.
report_netguard_facts() {
  # shellcheck disable=SC2034 # handed to the reporter by name: report_env_block reads each with ${!k}
  BOSSMAN_REPORT_NETGUARD_ENV="" BOSSMAN_REPORT_NETGUARD_LINES=""
  local st mode nl tok out="" sep="" n=0 toks tsep
  local -a ntoks
  {
    st="$(stat -L -c '%F %u %a' /dev/stdin 2>/dev/null)" || return 0
    [[ $st =~ ^regular\ (empty\ )?file\ 0\ ([0-7]{3,4})$ ]] || return 0
    mode="${BASH_REMATCH[2]}"
    (((8#$mode & 8#022) == 0)) || return 0
    while IFS= read -r nl; do
      ((n < 16)) || break
      nl="${nl#*=}"; nl="${nl%%[[:space:]]#*}"; nl="${nl//[\"\']/}"
      IFS=$', \t' read -r -a ntoks <<<"$nl" || true
      toks="" tsep=""
      for tok in ${ntoks[@]+"${ntoks[@]}"}; do [[ $tok =~ ^[A-Za-z0-9.-]{1,253}:[0-9]{1,5}$ ]] && { toks+="$tsep$tok"; tsep=" "; }; done
      out+="${sep}BOSSMAN_NETGUARD_ALLOW=$toks"; sep=$'\n'; n=$((n + 1))
    done < <(grep -E '^[[:space:]]*(export[[:space:]]+)?BOSSMAN_NETGUARD_ALLOW[[:space:]]*=' || true)
    BOSSMAN_REPORT_NETGUARD_ENV=found BOSSMAN_REPORT_NETGUARD_LINES="$out"
  } 2>/dev/null <"$REPO/.env" || true
  return 0
}
# BOS-3364: whether this host runs blue/green and which colour leads, as the deployer itself reads them (COMPOSE_FILE from
# its environment or the checkout's .env, and the proxy include it wrote). The reporter of a root-owned checkout runs as
# `nobody` and cannot open a private .env, so it saw "not blue/green", had no live colour, and counted the idle colour
# (stopped by the swap, exit 137) as a stopped container: a host warning for a normal state. Root hands over two values:
#   BOSSMAN_REPORT_BLUEGREEN=yes       the compose files name the blue/green overlay (empty otherwise)
#   BOSSMAN_REPORT_LIVE_COLOUR=<c>     blue or green, or empty when the include names none
# Sets both (never fails).
report_bluegreen_facts() {
  # shellcheck disable=SC2034 # handed to the reporter by name: report_env_block reads each with ${!k}
  BOSSMAN_REPORT_BLUEGREEN="" BOSSMAN_REPORT_LIVE_COLOUR=""
  if bluegreen_enabled; then
    # shellcheck disable=SC2034 # as above
    BOSSMAN_REPORT_BLUEGREEN=yes
    # shellcheck disable=SC2034 # as above
    BOSSMAN_REPORT_LIVE_COLOUR="$(live_colour 2>/dev/null || true)"
  fi
  return 0
}
# BOS-4053: database backup folder sizes and the size limit in use (numbers only — never paths or file names), read by root
# and handed to host-report.sh so even a private backup folder reports its sizes when the reporter runs as nobody. The
# clean-up itself is asked (--facts), so the report always counts the folders and names the limit the clean-up works with.
# With no root-owned copy of it nothing is handed over, and the reporter reads what it can by itself.
report_backup_facts() {
  # shellcheck disable=SC2034 # handed to the reporter by name: report_env_block reads each with ${!k}
  BOSSMAN_REPORT_BACKUPS="none" # not empty: empty means "run by hand", and the reporter would then ask the checkout's script
  local facts
  facts="$(run_pruner "${BOSSMAN_BACKUP_DIR:-$D/..}" --facts 2>/dev/null)" || return 0
  [[ $facts =~ ^[0-9]+(:[0-9]+){6}$ ]] || return 0
  # shellcheck disable=SC2034 # as above
  BOSSMAN_REPORT_BACKUPS="$facts"
  return 0
}
report_env() { # $@ = a command; runs it with the reporter's short environment: PATH, the settings it reads, the facts' block
  env -i PATH="$PATH" BOSSMAN_DEPLOYER="$D" BOSSMAN_REPORT_LOG="$LOG" BOSSMAN_REPORT_STATE="$STATE" \
    BOSSMAN_REPORT_OUTBOX="$OUTBOX" BOSSMAN_REPORT_DEPLOYER_SHA="$(deployer_sha)" \
    BOSSMAN_REPORT_ENV="$(report_env_block)" "$@"
}
# One line saying the report is not being refreshed, in the panel's own file, so a stuck report is seen and said.
report_stale() { # reason
  ((DRY)) && return 0
  local tmp="$OUTBOX/.host.json.stale.$$"
  if printf '%s %s\n' "$(now)" "$1" >"$tmp" 2>/dev/null; then
    chmod 644 "$tmp" 2>/dev/null
    mv -f "$tmp" "$OUTBOX/host.json.stale" 2>/dev/null || rm -f "$tmp" 2>/dev/null
  fi
  return 0
}
# A JSON syntax check in plain awk (any host has awk; jq, python and node are not promised), so root publishes only
# what the server's JSON.parse will read (Freddy, round 8: a braced but malformed report used to replace the good one,
# and the panel then lost its facts and its "Not updating" tag). It accepts one JSON object, per RFC 8259's grammar,
# whose top-level "version" is exactly the number 1, and exits 1 on anything else. One pass, one character at a time
# (no per-token copies), so a 2 MB report is a linear scan; the caller still bounds it with `timeout`. JSON keeps raw
# newlines out of strings and numbers, so a token never spans two lines and each line is scanned on its own.
# shellcheck disable=SC2016 # awk code: its $0 is awk's, not the shell's
REPORT_JSON_AWK='
function fail() { bad = 1; exit 1 }
function done_value() { s = (d == 0) ? "E" : "C" }
function open_c(t) { if (d == 0 && t != "o") fail(); if (++d > 512) fail(); st[d] = t; s = (t == "o") ? "K" : "A" }
function close_c() { d--; done_value() }
function str(i,    j, c, e) {
  for (j = i + 1; j <= n; ) {
    c = substr($0, j, 1)
    if (c == "\"") { tok = substr($0, i + 1, j - i - 1); return j + 1 }
    if (c == "\\") {
      e = substr($0, j + 1, 1)
      if (e == "u") { if (substr($0, j + 2, 4) !~ /^[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]$/) fail(); j += 6; continue }
      if (e == "" || index("\"\\/bfnrt", e) == 0) fail()
      j += 2; continue
    }
    if (index(ctl, c)) fail()
    j++
  }
  fail()
}
BEGIN { for (k = 1; k < 32; k++) ctl = ctl sprintf("%c", k); s = "V"; d = 0; ver = 0; bad = 0; key = "" }
{
  n = length($0)
  for (i = 1; i <= n; ) {
    c = substr($0, i, 1)
    if (c == " " || c == "\t" || c == "\r") { i++; continue }
    if (s == "E") fail()
    if (s == "K" || s == "k") {
      if (c == "}" && s == "K") { close_c(); i++; continue }
      if (c != "\"") fail()
      i = str(i); key = tok; s = ":"
      if (d == 1 && index(key, "\\")) fail()
      continue
    }
    if (s == ":") { if (c != ":") fail(); s = "V"; i++; continue }
    if (s == "C") {
      if (c == ",") { s = (st[d] == "o") ? "k" : "V"; i++; continue }
      if ((c == "}" && st[d] == "o") || (c == "]" && st[d] == "a")) { close_c(); i++; continue }
      fail()
    }
    if (c == "]" && s == "A") { close_c(); i++; continue }
    isver = (d == 1 && key == "version")
    if (c == "{" || c == "[") { if (isver) fail(); open_c(c == "{" ? "o" : "a"); i++; continue }
    if (d == 0) fail()
    if (c == "\"") { if (isver) fail(); i = str(i); done_value(); continue }
    if (substr($0, i, 4) == "true" || substr($0, i, 4) == "null") { if (isver) fail(); i += 4; done_value(); continue }
    if (substr($0, i, 5) == "false") { if (isver) fail(); i += 5; done_value(); continue }
    for (j = i; j <= n && index("+-.0123456789eE", substr($0, j, 1)); ) j++
    if (j == i) fail()
    t = substr($0, i, j - i)
    if (t !~ /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/) fail()
    if (isver) { if (t != "1") fail(); ver = 1 }
    i = j; done_value()
  }
}
END { if (bad || s != "E" || !ver) exit 1 }
'
# A whole report, checked once on a copy root capped and owns (the size the reporter's prlimit allowed; the server's
# own reader also caps it). Empty, too big, holding a NUL byte, not valid JSON, not one object, or a "version" other
# than 1 means "not a report": the caller keeps the last one and says why.
report_check() { # file
  local f=$1 size
  size="$(stat -c %s "$f" 2>/dev/null)" || return 1
  [[ $size =~ ^[0-9]{1,8}$ ]] && ((size > 0 && size <= 2097152)) || return 1
  # awk cannot be trusted with a NUL byte (each awk treats it differently) and JSON never carries one raw.
  [[ $(LC_ALL=C tr -d '\000' <"$f" | wc -c) -eq $size ]] || return 1
  LC_ALL=C timeout 30 awk "$REPORT_JSON_AWK" "$f" </dev/null >/dev/null 2>&1
}
# The report is either published (and the stale line is gone) or is not; this publishes it and only then clears the
# stale line, so the panel never says "not updating" while a fresh report is on disk.
report_publish() { # a whole report file
  local from=$1 tmp="$OUTBOX/.host.json.$$"
  if cp "$from" "$tmp" && chmod 644 "$tmp" && mv -f "$tmp" "$OUTBOX/host.json"; then
    rm -f "$OUTBOX/host.json.stale" 2>/dev/null || true
    return 0
  fi
  rm -f "$tmp" 2>/dev/null || true
  return 1
}
# The reporter as root's own copy: taken from the checkout (which root just deployed) each tick into a fresh folder
# ROOT owns, files root 755, so that user only reads and runs them and nothing root writes passes through a folder the
# user could change, and a folder they could have swapped is never used. Returns its path; empty with a line on error.
report_make_copy() { # uid gid base: writes <base>/copy/host-report.sh (root 755), traversable to the run's owner
  local uid=$1 gid=$2 base=$3 src stage dst rc=0
  src="$(report_script)"
  # CEO/Jane (round 6): root never opens, stats-then-uses or copies a path inside the checkout. Everything below that
  # touches the source runs as the checkout's owner (`setpriv`), so a symlink, a hardlink or a check-then-use race can
  # only ever yield what that owner can already read, never a root-only file. The read is `cat` into a file root opened
  # itself (root 755); security rests on that, not on any check-then-use by root.
  as_owner() { setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs -- "$@"; }
  # The existence test is the owner's too, only to choose the message: if it is not there yet, say so (the next update
  # brings it); if it is a symlink, say so for the log line. Neither decides what is copied — the `cat` below does.
  as_owner test -e "$src" 2>/dev/null || { printf 'host reporting skipped: %s is not in the checkout yet (the next server update brings it).\n' "$src" >&2; return 1; }
  if as_owner test -L "$src" 2>/dev/null; then
    printf 'host reporting skipped: %s is a symlink; only a plain file is read (as the checkout owner).\n' "$src" >&2
    report_stale "the reporter in the checkout is a symlink"; return 1
  fi
  stage="$base/copy"
  dst="$stage/host-report.sh"
  if ! mkdir "$stage" 2>/dev/null || ! : >"$dst" || ! chmod 755 "$stage" 2>/dev/null || ! chmod 755 "$dst" 2>/dev/null; then
    rm -rf "$stage"; printf 'host reporting skipped: could not open %s.\n' "$dst" >&2; return 1
  fi
  as_owner cat -- "$src" >"$dst" 2>/dev/null || rc=$?
  # Cannot read it as the owner (perm removed, a link to a root-only file, a folder): root lets go and says why; nothing
  # is run and the destination stays empty, so the caller pokes the stale line and keeps the last good report.
  if ((rc != 0)) || [[ ! -s $dst ]]; then
    rm -rf "$stage"; printf 'host reporting skipped: root could not read %s as the checkout owner (exit %s).\n' "$src" "$rc" >&2
    report_stale "root could not read the reporter as the checkout owner"; return 1
  fi
  if ! chown -R 0:0 "$stage" 2>/dev/null; then rm -rf "$stage"; printf 'host reporting skipped: could not own %s.\n' "$stage" >&2; return 1; fi
  printf '%s' "$stage"
}
write_host_facts() { # BOS-986: writes outbox/host.json exactly as a tick does; used by --report/--facts
  local src s rc=0 uid="" gid="" probe_uid="" probe_gid="" root_owned=0 warn="" stage="" out_file="" pgid="" run="" so_file="" se_file=""
  if ((DRY)); then log "[dry-run] would write $OUTBOX/host.json with $(report_script)"; return 0; fi
  src="$(report_script)" s="$src"
  # CEO/Jane (round 6): root never opens a path inside the checkout as root. The reporter is read as the checkout's
  # owner (report_make_copy), and the repo probe's git runs as that owner too (report_probe), so the checkout's .git and
  # its deploy key are only ever read with the owner's own rights, exactly as that user's `git fetch` would. Read the
  # owner by number first, and refuse uid 0 and any root or docker PRIMARY group before anything runs (below).
  if ((EUID == 0)); then
    uid="$(stat -c %u "$REPO" 2>/dev/null)" || uid=""
    gid="$(stat -c %g "$REPO" 2>/dev/null)" || gid=""
    [[ $uid =~ ^[0-9]{1,10}$ && $gid =~ ^[0-9]{1,10}$ ]] || { printf 'host reporting skipped: the checkout %s has no owner this script can read by number.\n' "$REPO" >&2; report_stale "the checkout's owner could not be read"; return 1; }
    probe_uid=$uid probe_gid=$gid
    if ((uid == 0)); then
      # BOS-3336: a checkout root owns (an install cloned as root, which docs/09 never forbade) used to be refused for good, so
      # the panel said "Not updating" from the first update that carried the reporter. Running the reporter AS root stays
      # refused (merged code would run as root). It runs instead as the host's `nobody` account, by number: not uid 0, no
      # supplementary groups, no new privileges, and only what that account can read (the reporter and the checkout's
      # world-readable files, read below as that account, never as root). Both ids come from the passwd entry by name
      # and are refused if missing, 0 or not numbers; the group checks below then apply to that gid like any other.
      # The repo probe is the one read that needs the checkout's own rights (its .git and deploy key are root's), so it
      # stays root's own git (probe_uid=0), exactly as the tick's fetch reads that checkout: nobody but root could have
      # written to a root-owned .git, so no unprivileged code is run as root by this.
      local nb="" nuid="" ngid=""
      nb="$(getent passwd nobody 2>/dev/null)" || nb=""
      IFS=: read -r _ _ nuid ngid _ <<<"$nb"
      if ! [[ $nuid =~ ^[0-9]{1,10}$ && $ngid =~ ^[0-9]{1,10}$ ]] || ((nuid == 0 || ngid == 0)); then
        printf 'host reporting skipped: the checkout %s is owned by root, and this host has no usable "nobody" account to run the report as instead.\n' "$REPO" >&2
        report_stale "the checkout is owned by root and there is no nobody account to run the report as"; return 1
      fi
      probe_uid=0 probe_gid=0 root_owned=1
      uid=$nuid gid=$ngid
    fi
    # BOS-2987 (Jane's round 6): the run drops to the checkout's owner by uid AND gid, and `--clear-groups` only sheds
    # SUPPLEMENTARY groups. The primary group (`--regid`) survives, so a checkout whose group is root or the docker group
    # would start the reporter with that group: read/write on group-root files, or read on the Docker socket (root on the
    # host). Refuse both here, as the root owner above is refused, so nothing runs and the panel says "Not updating".
    if ((gid == 0)); then
      printf 'host reporting skipped: the checkout %s has group root (gid 0) as its group, and a report run with that as its primary group could touch root-only files.\n' "$REPO" >&2
      report_stale "the checkout's group is root; the report is not run with group root"; return 1
    fi
    # The docker group's gid is looked up by NAME, never a fixed number: TrueNAS, a Proxmox VM or LXC and plain Linux
    # put it at whatever gid that host chose. Only a CONFIRMED absence of the group ("no such group", getent exit 2)
    # lets an ordinary checkout report; any other outcome fails closed (Freddy's round 1). A lookup that errors
    # (NSS/LDAP down, exit 1) or prints something that is not `<name>:...:<gid>:` must refuse, because its empty
    # result is otherwise indistinguishable from "no docker group" and would let a docker-gid checkout through.
    local dgid="" dgrc=0
    if dgout="$(getent group docker 2>/dev/null)"; then dgrc=0; else dgrc=$?; fi
    if ((dgrc == 2)); then
      : # no such group: the host has no docker group, so there is no docker gid to refuse
    elif ((dgrc == 0)) && [[ $dgout =~ ^docker:[^:]*:([0-9]{1,10}): ]]; then
      dgid="${BASH_REMATCH[1]}"
    else
      printf 'host reporting skipped: could not find the docker group to check the checkout %s (exit %s), so it cannot be shown safe to start with that group.\n' "$REPO" "$dgrc" >&2
      report_stale "the docker group could not be looked at; the host facts are skipped"; return 1
    fi
    if [[ -n $dgid ]] && ((gid == dgid)); then
      printf 'host reporting skipped: the checkout %s has the docker group (gid %s) as its group, and a report started with it as its primary group could reach the Docker socket.\n' "$REPO" "$dgid" >&2
      report_stale "the checkout's group is the docker group; the report is not started with access to Docker"; return 1
    fi
  fi
  # The facts root reads for it: the repo probe (the same hour-long cache, in state/) and the docker chain (under the
  # state folder, root 700). Both are handed over by name, so the reporter never has to open `state/`.
  mkdir -p "$STATE/report-docker" 2>/dev/null || true
  chmod 700 "$STATE/report-docker" 2>/dev/null || true
  rm -f "$STATE/report-docker"/*.txt 2>/dev/null || true
  REPORT_PROBE="" REPORT_PROBE_AT="" REPORT_PROBE_ENC=""
  report_probe "$STATE/repo-probe" "${REPO_PROBE_SECONDS:-3600}" "$probe_uid" "$probe_gid"
  [[ -e $STATE/repo-probe ]] || printf '%s %s %s\n' "$REPORT_PROBE" "$REPORT_PROBE_AT" "$REPORT_PROBE_ENC" >"$STATE/repo-probe" 2>/dev/null || true
  report_docker_facts "$STATE/report-docker"
  # Rod (round 5): `state/hold` is root 700, so the reporter cannot stat it; root reads its size (it is root's own file,
  # never the owner's) and hands it over, so the panel keeps the "hold" size when a release is held after a rollback.
  BOSSMAN_REPORT_HOLD_SIZE="$(stat -c %s "$STATE/hold" 2>/dev/null)" || BOSSMAN_REPORT_HOLD_SIZE=""
  [[ $BOSSMAN_REPORT_HOLD_SIZE =~ ^[0-9]{1,15}$ ]] || BOSSMAN_REPORT_HOLD_SIZE=""
  # BOS-4108: the containers' log files' sizes root read from report_docker_facts (the reporter may not open them).
  if [[ -r "$STATE/report-log-sizes.txt" ]]; then
    # shellcheck disable=SC2034 # read by name in report_env_block
    BOSSMAN_REPORT_LOG_SIZES="$(cat "$STATE/report-log-sizes.txt" 2>/dev/null)" || BOSSMAN_REPORT_LOG_SIZES=""
  else
    # shellcheck disable=SC2034 # read by name in report_env_block
    BOSSMAN_REPORT_LOG_SIZES=""
  fi
  # BOS-4108: this install's live Compose project and stack, so the report labels only its own server/database/runners.
  # shellcheck disable=SC2034 # read by name in report_env_block
  BOSSMAN_REPORT_PROJECT="$(compose_project 2>/dev/null || true)"
  # shellcheck disable=SC2034 # read by name in report_env_block
  BOSSMAN_REPORT_STACK="${BOSSMAN_STACK:-$(env_file_value BOSSMAN_STACK)}"
  BOSSMAN_REPORT_STACK="${BOSSMAN_REPORT_STACK//[\'\"]/}"
  # BOS-3347: root hands over the network guard's allow lines, but only for a checkout root owns: there the reporter runs as
  # `nobody` and cannot open a private .env, and only root could have put a link or another file at that path. An ordinary owner's
  # reporter runs as that owner and reads its own .env; a by-hand run is the file's reader already.
  # shellcheck disable=SC2034 # handed to the reporter by name: report_env_block reads each with ${!k}
  BOSSMAN_REPORT_NETGUARD_ENV="" BOSSMAN_REPORT_NETGUARD_LINES=""
  ((root_owned == 0)) || report_netguard_facts # sets both (empty when nothing is handed over)
  report_bluegreen_facts # BOS-3364: root's own reading of blue/green and the live colour, whoever the reporter runs as
  report_penpot_facts # BOS-4485: whether Penpot's settings exist, handed over as yes/no (never the .env or a secret)
  report_backup_facts # BOS-4053: database backup folder sizes (integers only), so a private backup folder still reports
  # shellcheck disable=SC2034 # handed to the reporter by name: report_env_block reads each with ${!k}
  BOSSMAN_REPORT_DOCKER_DIR="$STATE/report-docker" BOSSMAN_REPORT_PROBE="$REPORT_PROBE" BOSSMAN_REPORT_PROBE_AT="$REPORT_PROBE_AT" BOSSMAN_REPORT_PROBE_ENC="$REPORT_PROBE_ENC"
  if ((EUID == 0)); then
    # As root: run it as the checkout's owner, by NUMBER. A root-owned checkout runs it as `nobody` instead (BOS-3336), since
    # root itself would run merged code as root. A checkout whose PRIMARY group is root or the docker group is refused (BOS-2987).
    # A docker-group OWNER is still NOT refused: the reporter is started with `--clear-groups`, so it never carries the
    # owner's supplementary docker group and cannot reach the docker socket (BOS-2890, Dougal and Freddy round 5).
    # Refusing that owner broke the documented install, where the checkout's owner is in the docker group; the primary
    # group is the case `--clear-groups` cannot touch.
    # One folder for this run under the deployer folder (root:root 755 on every host), mode 711 so the checkout's owner
    # can reach in but not list it. It cannot sit under state/: that is root:root 700 by docs/09, so a run dropped to the
    # owner could not even open its own copy of the reporter. Removed after the run.
    run="$(mktemp -d "$D/.report-run.XXXXXX" 2>/dev/null)" || { report_stale "root could not make a report folder in $D"; return 1; }
    chmod 711 "$run" 2>/dev/null || true
    stage="$(report_make_copy "$uid" "$gid" "$run")" || { rm -rf "$run"; report_stale "root could not make its copy of the reporter"; return 1; }
    s="$stage/host-report.sh"
    # The docker reads root made live in the root-700 state/report-docker, which the reporter (run as the checkout's
    # owner) could not open; hand their text over in a folder root owns inside $run (root 711), readable to the owner
    # but not writable and not replaceable by it, so the report still carries the containers without the reporter
    # reaching state/. Root makes and fills it whole before the drop, and the owner never gets write on anything root
    # puts there (Jane's blocking: a planted work/docker link let root's cp -f and chmod -R run on the owner's word).
    # Only root's recorded text goes across.
    if [[ -d $STATE/report-docker ]] &&
      mkdir "$run/docker" 2>/dev/null && cp -f "$STATE/report-docker"/*.txt "$run/docker/" 2>/dev/null &&
      chmod 644 "$run/docker"/*.txt 2>/dev/null && chmod 755 "$run/docker" 2>/dev/null; then
      # shellcheck disable=SC2034 # read by name in report_env_block
      BOSSMAN_REPORT_DOCKER_DIR="$run/docker"
    fi
    # The reporter prints the report to STDOUT (BOSSMAN_REPORT_OUT=-) and writes no file of its own; root opened that
    # stdout to $so_file, a file root names, and reads one capped copy of it. Its stderr likewise goes to root's own
    # $se_file, through no pipe and no folder the user can swap.
    so_file="$run/stdout" se_file="$run/stderr"
    if ! : >"$so_file" || ! : >"$se_file" || ! chmod 644 "$so_file" "$se_file"; then
      rm -rf "$run"; printf 'host reporting skipped: could not open %s.\n' "$so_file" >&2
      report_stale "root could not open the report's files"; return 1
    fi
    # The run is a session and process group of its own (`setsid`), with a hard 300-second limit (`timeout -k 5 300`,
    # no --foreground: it signals its own group). After it, `kill -- -pgid` stops whatever it left behind; a child that
    # calls setsid itself leaves the group and survives, but as the checkout's owner with nothing of root's and no
    # deploy lock (fd 9 was closed before the drop), so it cannot block anything. The run drops to the checkout's
    # owner by uid and gid (plain `--clear-groups`, no supplementary group, so no docker group even if the passwd
    # entry names one), with `--no-new-privs`. fd 9 (the deploy lock) and every other inherited fd are closed before
    # the drop (Jane's blocking 1). HOME and GIT_SSH_COMMAND are not passed (Jane's condition 4): the facts root read.
    rc=0
    # Build the command here with NO `bash -c` wrapper and no shell function passed through it: the parent's own
    # redirects (stdout/stderr to the root-opened files, stdin from /dev/null, and every fd above 2 closed) apply to the
    # child before it execs (Jane's blocking 1 and Freddy's blocker). Passing a function name or the file paths as
    # words to `bash -c` puts them in the wrong place, so the reporter never ran. `env -i` keeps root's own
    # environment (and secrets) out of the run, as report_env did: only the fixed settings and the facts' block reach it.
    # BOS-3064 (Freddy): every inherited fd above 2 is closed by `close_inherited_fds` in a subshell that then execs the
    # command, so the exec'd process keeps the same pid (`$!`, the session leader the kill below needs).
    (
      close_inherited_fds
      exec /usr/bin/env -i PATH="$PATH" BOSSMAN_DEPLOYER="$D" BOSSMAN_REPORT_LOG="$LOG" BOSSMAN_REPORT_STATE="$STATE" \
        BOSSMAN_REPORT_OUTBOX="$OUTBOX" BOSSMAN_REPORT_DEPLOYER_SHA="$(deployer_sha)" \
        BOSSMAN_REPORT_ENV="$(report_env_block)" \
        /usr/bin/setsid /usr/bin/timeout -k 5 300 /usr/bin/prlimit --fsize=2097152 -- \
        /usr/bin/setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs -- /usr/bin/env -u HOME -u GIT_SSH_COMMAND \
        BOSSMAN_REPORT_OUT=- /usr/bin/env bash "$s"
    ) 1>"$so_file" 2>"$se_file" </dev/null &
    pgid=$!
    wait "$pgid" || rc=$?
    # Whatever the reporter left behind in its session is stopped now, so nothing of it outlives the tick.
    kill -- -"$pgid" 2>/dev/null || true
    # The reporter prints its report to STDOUT, and root opened that to $so_file itself, so root reads its OWN file and
    # never a path the checkout's owner controls (Jane's blocking 2): no FIFO to block on and no symlink to follow.
    # Take ONE capped copy of it into a file root names, and check and publish that copy, so what is read is what is
    # published (Jane's condition 2).
    out_file="$run/report.json"
    timeout 10 head -c 2097153 "$so_file" >"$out_file" 2>/dev/null || : >"$out_file"
    chmod 644 "$out_file" 2>/dev/null || true
    warn="$(timeout 10 head -c 65536 "$se_file" 2>/dev/null || true)"
    [[ -z $warn ]] || log "Host report: $warn"
    # Read the report ONCE, with a size cap, and check and publish that same copy (Jane's condition 2): a file that is
    # not a whole report keeps the last one and says why. Never the user's file by name: root's own copy of it.
    if ! report_check "$out_file"; then
      rm -rf "$run" 2>/dev/null || true
      printf 'host reporting failed (exit %s): no usable report was written.\n' "$rc" >&2
      report_stale "the report run wrote no usable report (exit $rc)"; return 1
    fi
    if ! report_publish "$out_file"; then
      rm -rf "$run" 2>/dev/null || true
      printf 'host reporting failed: could not publish the report into %s.\n' "$OUTBOX" >&2
      report_stale "root could not publish the report"; return 1
    fi
    rm -rf "$run" 2>/dev/null || true
    return 0
  fi
  # Not root (a by-hand run): the checkout's own reporter as this user, writing outbox/host.json directly.
  [[ -f $s ]] || { printf 'host reporting skipped: %s is not in the checkout yet (the next server update brings it).\n' "$s" >&2; return 1; }
  warn="$(report_env timeout 300 bash "$s" 2>&1 >/dev/null)" || rc=$?
  [[ -z $warn ]] || log "Host report: $warn"
  if ((rc != 0)); then printf 'host reporting failed (exit %s).\n' "$rc" >&2; return 1; fi
}

# ---------------------------------------------------------------------------------------------------
# Memory headroom (BOS-420). On 3 Nov an update started on a full host, built an image and ran a second server
# beside the live one, and the host ran out of memory. So: every tick the deployer publishes how much memory is
# free and how much an update needs (outbox/headroom.json, its own file beside host.json), the server waits for
# a quiet host before it sends a request, and a request that still arrives while memory is short stays in the
# inbox (the floor) unless the owner chose "Update now anyway" ("quiet":"override" in the request). Each update's
# lowest free memory and highest swap use are logged, so the allowance can be set from real numbers.
# Works on any Linux host: /proc/meminfo, plus a container memory limit it doesn't show (an LXC without lxcfs).
# ---------------------------------------------------------------------------------------------------
MEM_TOTAL="" MEM_AVAIL="" SWAP_TOTAL="" SWAP_USED="" NEED_MB="" NEED_FROM="" NEW_SERVER_MB="" LIVE_SERVER_MB="" HOLDING=""
# BOS-3200: these three read in bash what `head -c 64` and `awk '$1 == key { print $2; exit }'` read, so a tick starts no
# program for the memory figures. An unreadable or missing file gives nothing, as before.
num_file() { # file: the first 64 characters of it, white space dropped, when they are only digits
  local v=""
  IFS= read -r -d '' -n 64 v 2>/dev/null <"$1" || true
  v="${v//[[:space:]]/}"; if [[ $v =~ ^[0-9]{1,20}$ ]]; then printf '%s' "$v"; fi
}
second_field() { # file key: the second field of the first line whose first field is key; nothing when absent or unreadable
  local k v _
  { while read -r k v _ || [[ -n $k ]]; do
      if [[ $k == "$2" ]]; then printf '%s' "$v"; return 0; fi
    done <"$1"; } 2>/dev/null || true
}
meminfo_kb() { local v; v="$(second_field "$MEMINFO" "$1:")"; if [[ $v =~ ^[0-9]{1,15}$ ]]; then printf '%s' "$v"; fi; }

read_memory() { # sets MEM_TOTAL, MEM_AVAIL, SWAP_TOTAL, SWAP_USED in MB; left empty when this host can't say
  local t a f b c max cur st sf
  MEM_TOTAL="" MEM_AVAIL="" SWAP_TOTAL="" SWAP_USED=""
  t="$(meminfo_kb MemTotal)"; a="$(meminfo_kb MemAvailable)"
  [[ -n $t ]] || return 0
  if [[ -z $a ]]; then # kernels before 3.14
    f="$(meminfo_kb MemFree)" b="$(meminfo_kb Buffers)" c="$(meminfo_kb Cached)"
    [[ -n $f ]] || return 0
    a=$((f + ${b:-0} + ${c:-0}))
  fi
  MEM_TOTAL=$((t / 1024)) MEM_AVAIL=$((a / 1024))
  # A limit on this machine's own cgroup that /proc/meminfo doesn't reflect: cgroup v2, else v1. A "limit" bigger
  # than the RAM (v1 says unlimited with a huge number) is no limit.
  # Use counts page cache the kernel can drop, so the inactive part of it is taken off (the working set, as
  # Docker and Kubernetes count it).
  local stat="$CGROUP_DIR/memory.stat" key=inactive_file inact
  max="$(num_file "$CGROUP_DIR/memory.max")" cur="$(num_file "$CGROUP_DIR/memory.current")"
  if [[ -z $max ]]; then
    max="$(num_file "$CGROUP_DIR/memory/memory.limit_in_bytes")" cur="$(num_file "$CGROUP_DIR/memory/memory.usage_in_bytes")"
    stat="$CGROUP_DIR/memory/memory.stat" key=total_inactive_file
  fi
  inact="$(second_field "$stat" "$key")"
  if [[ -n $cur && $inact =~ ^[0-9]{1,20}$ ]] && ((inact < cur)); then cur=$((cur - inact)); fi
  if [[ -n $max && -n $cur ]] && ((max / 1048576 < MEM_TOTAL)); then
    MEM_TOTAL=$((max / 1048576))
    if ((max > cur)); then c=$(((max - cur) / 1048576)); else c=0; fi
    ((c >= MEM_AVAIL)) || MEM_AVAIL=$c
  fi
  st="$(meminfo_kb SwapTotal)" sf="$(meminfo_kb SwapFree)"
  if [[ -n $st && -n $sf ]]; then SWAP_TOTAL=$((st / 1024)) SWAP_USED=$(((st > sf ? st - sf : 0) / 1024)); fi
}

to_mb() { # a Compose memory size (bytes, or a number with b, k, m or g): prints MB; nothing when it isn't one
  local v="${1,,}"
  v="${v//[\"\' ]/}"
  [[ $v =~ ^([0-9]{1,13})([bkmg]?)b?$ ]] || return 0
  local n=$((10#${BASH_REMATCH[1]}))
  case ${BASH_REMATCH[2]} in g) echo $((n * 1024)) ;; m) echo "$n" ;; k) echo $((n / 1024)) ;; *) echo $((n / 1048576)) ;; esac
}

live_server_mb() { # what the live server container uses now, in MB; nothing when Docker can't say
  local colour id u
  colour="$(live_colour 2>/dev/null)" || return 0
  id="$(cd "$REPO" && BOSSMAN_DEPLOYER="$D" timeout 20 docker compose ps -q "server-$colour" 2>/dev/null | head -n 1)" || return 0
  [[ $id =~ ^[0-9A-Za-z]{1,64}$ ]] || return 0
  u="$(timeout 20 docker stats --no-stream --format '{{.MemUsage}}' "$id" 2>/dev/null | head -n 1)" || return 0
  awk '{ v = $1; if (!match(v, /^[0-9]+(\.[0-9]+)?/)) exit; n = substr(v, 1, RLENGTH); u = substr(v, RLENGTH + 1)
         if (u ~ /^[Gg]/) n *= 1024; else if (u ~ /^[Kk]/) n /= 1024; else if (u !~ /^[Mm]/) n /= 1048576
         printf "%d\n", n }' <<<"$u"
}

need_memory() { # sets NEED_MB (free memory an update needs) and NEED_FROM (where the number came from); on blue/green also
  # NEW_SERVER_MB (the room a second, freshly started colour gets) and LIVE_SERVER_MB (what the live colour uses now).
  local build=$DEPLOY_BUILD_MEMORY_MB server=0 lim="" cap fresh=$DEPLOY_NEW_SERVER_MB
  NEED_MB="" NEED_FROM="" NEW_SERVER_MB="" LIVE_SERVER_MB=""
  if bluegreen_enabled; then
    # Reported, never used for the need: a leaking live server (17.5 GB on 7 Nov) would hold back the update that replaces it.
    LIVE_SERVER_MB="$(live_server_mb || true)"
    [[ $LIVE_SERVER_MB =~ ^[0-9]{1,9}$ ]] || LIVE_SERVER_MB=""
  fi
  if [[ -n $DEPLOY_MIN_FREE_MB ]]; then
    if [[ $DEPLOY_MIN_FREE_MB =~ ^[0-9]{1,7}$ ]]; then NEED_MB=$((10#$DEPLOY_MIN_FREE_MB)) NEED_FROM=setting; return 0; fi
    log "DEPLOY_MIN_FREE_MB is not a whole number of MB; working the need out instead."
  fi
  [[ $build =~ ^[0-9]{1,7}$ ]] || build=3072
  NEED_FROM=build
  if bluegreen_enabled; then # the new colour runs beside the live one until the window ends: room for a second server
    [[ $fresh =~ ^[0-9]{1,7}$ ]] || fresh=4096
    server=$((10#$fresh)) NEED_FROM=fresh
    lim="${BOSSMAN_SERVER_MEMORY:-$(env_file_value BOSSMAN_SERVER_MEMORY)}"
    cap="$(to_mb "$lim")"
    if [[ -n $cap ]] && ((cap > 0 && cap < server)); then server=$cap NEED_FROM=limit; fi # the cap is all it can ever take
    NEW_SERVER_MB=$server
  fi
  NEED_MB=$((10#$build + server + 1024))
}

# The floor: true when this request must stay in the inbox for now. Only a fixed string is looked for here; the
# request is checked properly once it is taken. A host that can't read its memory never holds. Only a server update
# is held: Boss Man waits for a quiet host, asks the owner after 30 minutes and can send "Update now" only for those.
# A runner update has none of that (it drains runs itself), so holding it here would leave it stuck with no card.
held_for_memory() { # request file
  local body
  [[ -f $1 && ! -L $1 && -n $MEM_AVAIL && -n $NEED_MB ]] || return 1
  ((MEM_AVAIL < NEED_MB)) || return 1
  body="$(head -c 4096 "$1" | LC_ALL=C tr -d ' \t\r\n')"
  [[ $body == *'"target":"server"'* ]] || return 1
  if [[ $body == *'"quiet":"override"'* ]]; then
    log "Only $MEM_AVAIL MB free and an update needs $NEED_MB MB, but the owner chose to update now: taking the request."
    return 1
  fi
  if ((DRY)); then log "[dry-run] would hold the request: $MEM_AVAIL MB free, an update needs $NEED_MB MB ($NEED_FROM)"; return 0; fi
  # Logged once per hold, not every minute.
  [[ -e $STATE/holding ]] || log "Holding the update request: $MEM_AVAIL MB free, an update needs $NEED_MB MB ($NEED_FROM). It is taken when memory frees up, or when the owner chooses Update now."
  : >"$STATE/holding"
  return 0
}

write_headroom() {
  local f="$OUTBOX/headroom.json" out="" c="" low="" step="" swap=""
  ((DRY)) && { log "[dry-run] would write $f"; return 0; }
  if [[ -n $MEM_TOTAL ]]; then out+=", \"totalMb\": $MEM_TOTAL, \"availableMb\": $MEM_AVAIL"; fi
  if [[ -n $SWAP_TOTAL ]]; then out+=", \"swapTotalMb\": $SWAP_TOTAL, \"swapUsedMb\": $SWAP_USED"; fi
  if [[ -n $NEED_MB ]]; then out+=", \"needMb\": $NEED_MB, \"needFrom\": $(jstr "$NEED_FROM")"; fi
  if [[ -n $NEW_SERVER_MB ]]; then out+=", \"newServerMb\": $NEW_SERVER_MB"; fi
  if [[ -n $LIVE_SERVER_MB ]]; then out+=", \"liveServerMb\": $LIVE_SERVER_MB"; fi
  if [[ -n $HOLDING ]]; then out+=", \"holding\": $(jstr "$HOLDING")"; fi
  if [[ -f $STATE/last-update ]]; then read -r c low step swap <"$STATE/last-update" || true; fi
  if [[ $c =~ ^[0-9a-f]{40}$ && $low =~ ^[0-9]{1,9}$ && $step =~ ^[a-z-]{1,32}$ && $swap =~ ^[0-9]{1,9}$ ]]; then
    out+=", \"lastUpdate\": {\"commit\": $(jstr "$c"), \"lowMb\": $low, \"lowAt\": $(jstr "$step"), \"swapPeakMb\": $swap}"
  fi
  printf '{"version": 1, "writtenAt": %s%s}\n' "$(jstr "$(now)")" "$out" >"$f.tmp"
  chmod 644 "$f.tmp"; mv "$f.tmp" "$f"
}

# During an update: keep the lowest free memory (and the step it was seen at) and the highest swap use.
mem_sample() { # step
  ((DRY)) && return 0
  local f="$STATE/mem-low" low="" step="" swap="" c=""
  read_memory
  [[ -n $MEM_AVAIL ]] || return 0
  if [[ -f $f ]]; then read -r low step swap c <"$f" || true; fi
  [[ $low =~ ^[0-9]{1,9}$ ]] || low=""
  [[ $swap =~ ^[0-9]{1,9}$ ]] || swap=0
  if [[ -z $low ]] || ((MEM_AVAIL < low)); then low=$MEM_AVAIL step=$1; fi
  if ((${SWAP_USED:-0} > swap)); then swap=$SWAP_USED; fi
  printf '%s %s %s %s\n' "$low" "$step" "$swap" "${c:-$COMMIT}" >"$f"
}
mem_start() { ((DRY)) || rm -f "$STATE/mem-low"; mem_sample "$1"; }
mem_report() { # once the update is over: one log line, kept for headroom.json's lastUpdate
  local f="$STATE/mem-low" low="" step="" swap="" c=""
  [[ -f $f ]] || return 0
  read -r low step swap c <"$f" || true
  rm -f "$f"
  [[ $low =~ ^[0-9]{1,9}$ && $step =~ ^[a-z-]{1,32}$ && $swap =~ ^[0-9]{1,9}$ && $c =~ ^[0-9a-f]{40}$ ]] || return 0
  log "Memory during the update to ${c:0:8}: lowest free $low MB (at $step), swap use peaked at $swap MB."
  printf '%s %s %s %s\n' "$c" "$low" "$step" "$swap" >"$STATE/last-update"
}


# One function per action, so a later phase can change what "deploy the server" means in one place.
do_deploy_server() { (cd "$REPO" && BOSSMAN_DEPLOYER="$D" scripts/deploy.sh --yes --no-runner --commit "$COMMIT"); }
# A restart on a single server (BOS-647): --force rebuilds and recreates what is checked out; --commit pins it to the
# commit the request named, which main() has already checked is HEAD, so nothing new can come in.
do_restart_server() { (cd "$REPO" && BOSSMAN_DEPLOYER="$D" scripts/deploy.sh --yes --no-runner --force --commit "$COMMIT"); }
# No --now: update-runner.sh builds and checks the image, then asks Boss Man to drain (inbox/drain.json) and returns,
# so this lock is not held while runs finish. The swap itself is reported by the server.
do_update_runner() { (cd "$REPO" && BOSSMAN_DEPLOYER="$D" scripts/update-runner.sh); }

# ---------------------------------------------------------------------------------------------------
# Blue/green (opt-in). Two server colours behind a Caddy proxy; one leads, the other is a standby.
# A swap builds and checks the idle colour, hands the lead over with signals (leader.ts), flips the
# proxy's include file, checks through the proxy, and keeps the old colour as a standby for SOAK_SECONDS
# so it can switch back by itself. The live colour is whatever $D/proxy/active.caddy names: that file is
# the truth, and only this script writes it (root-owned folder, outside the checkout, mounted read-only).
# ---------------------------------------------------------------------------------------------------
bluegreen_enabled() {
  local cf="${COMPOSE_FILE:-}"
  [[ -n $cf ]] || cf="$(env_file_value COMPOSE_FILE)"
  [[ $cf == *truenas-bluegreen.yml* ]]
}
# BOSSMAN_DEPLOYER is exported so the compose file mounts the very folder this script writes to.
compose() { (cd "$REPO" && BOSSMAN_DEPLOYER="$D" docker compose "$@"); }
other_colour() { if [[ $1 == blue ]]; then echo green; else echo blue; fi; }
INCLUDE="$D/proxy/active.caddy"

# The colour the proxy sends traffic to, read from the include. Fails if it is missing or unreadable.
live_colour() {
  local c="" line
  [[ -f $INCLUDE && ! -L $INCLUDE ]] || return 1
  # BOS-3200: the first line "reverse_proxy server-blue|green[-front]:…", read in bash (it was a sed and a head).
  while IFS= read -r line || [[ -n $line ]]; do
    if [[ $line =~ ^[[:space:]]*reverse_proxy\ server-(blue|green)(-front)?: ]]; then c=${BASH_REMATCH[1]}; break; fi
  done <"$INCLUDE" 2>/dev/null || true
  [[ -n $c ]] && echo "$c"
}

# True when the proxy can reach the colour by its name on the private "front" network (the compose file has it).
# A real request, not a name lookup: it proves the route the include is about to use.
front_ready() { # colour
  compose exec -T proxy wget -q -T 3 -O /dev/null "http://server-$1-front:3100/api/ready" >>"$LOG" 2>&1
}

# True when the compose files declare the front network for this colour (its -front name is in the resolved config).
front_declared() { # colour
  compose config 2>>"$LOG" | grep -q "server-$1-front"
}

# Sets INCLUDE_FORM (front or old) for a colour. The check is retried, because one failed exec or wget is not proof the
# network is missing. If the compose files declare the front network but the check still fails, the include keeps the
# form it has now (never a silent downgrade); the reason goes to the log and to a note beside the status file.
FRONT_TRIES="${FRONT_TRIES:-4}" FRONT_WAIT="${FRONT_WAIT:-3}"
INCLUDE_FORM=old
choose_include_form() { # colour
  local i cur=old
  for ((i = 1; i <= FRONT_TRIES; i++)); do
    if front_ready "$1"; then INCLUDE_FORM=front; return 0; fi
    if ((i < FRONT_TRIES)); then sleep "$FRONT_WAIT"; fi
  done
  if grep -qs "reverse_proxy server-[a-z]*-front:" "$INCLUDE"; then cur=front; fi
  INCLUDE_FORM=$cur
  if front_declared "$1"; then
    log "WARNING: the front network check for $1 failed $FRONT_TRIES times but the compose files declare it; keeping the $cur include form."
    if ! ((DRY)); then printf '%s: the front network check for %s failed %s times though the compose files declare it; the proxy include keeps the %s form.\n' "$(now)" "$1" "$FRONT_TRIES" "$cur" >"$OUTBOX/proxy-include-note.txt"; fi
  else
    INCLUDE_FORM=old
    log "The compose files have no front network for $1; writing the old include form."
  fi
}

# Rewrites the include for a colour: made in the root-only state folder, then renamed over the old one.
write_include() { # colour
  local dir="$D/proxy" tmp
  [[ $1 == blue || $1 == green ]] || return 1
  # Root's file must never be written through a folder a container can write to.
  if ! [[ -d $dir && ! -L $dir && $(stat -c %u "$dir") == "$(id -u)" && $(stat -c %a "$dir") =~ ^[0-7][0145][0145]$ ]]; then
    log "ERROR: $dir must be a real folder owned by $(id -un) that nobody else can write to."; return 1
  fi
  [[ $(stat -c %d "$STATE") == "$(stat -c %d "$dir")" ]] || { log "ERROR: $STATE and $dir are on different filesystems; the rename would not be atomic."; return 1; }
  tmp="$(mktemp "$STATE/active.XXXXXX")"
  # With the private "front" network (deploy/truenas-bluegreen.yml) the proxy reaches the colour at server-<colour>-front and
  # tells it the one client address Caddy resolved. Without it (compose files not updated yet) the old form is written,
  # so a new copy of this script can never break a swap or a rollback on a host that has not moved yet.
  choose_include_form "$1"
  if [[ $INCLUDE_FORM == front ]]; then
    cat >"$tmp" <<INC
# Written by host-deployer.sh. Do not edit. Live colour: $1
(active) {
	reverse_proxy server-$1-front:{args[0]} {
		header_up X-Forwarded-For {client_ip}
		health_uri {args[1]}
		health_interval 2s
		health_timeout 5s
		health_fails 3
		lb_try_duration 15s
	}
}
INC
  else
    cat >"$tmp" <<INC
# Written by host-deployer.sh. Do not edit. Live colour: $1
(active) {
	reverse_proxy server-$1:{args[0]} {
		health_uri {args[1]}
		health_interval 2s
		health_timeout 5s
		health_fails 3
		lb_try_duration 15s
	}
}
INC
  fi
  chmod 644 "$tmp"
  mv -fT "$tmp" "$INCLUDE"
}

# Points the proxy at a colour: rewrite, validate, reload (the admin API stays inside the container). A bad file is put back.
flip_proxy() { # colour
  local was
  was="$(live_colour || true)"
  write_include "$1" || return 1
  if compose exec -T proxy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >>"$LOG" 2>&1 &&
    compose exec -T proxy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile >>"$LOG" 2>&1; then
    return 0
  fi
  log "The proxy refused the new include; putting ${was:-the old one} back."
  if [[ -n $was ]] && write_include "$was"; then compose exec -T proxy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile >>"$LOG" 2>&1 || true; fi
  return 1
}

# GET a path from inside a container (the colours have node, the proxy has busybox wget); prints the body.
probe() { # service port path
  if [[ $1 == proxy ]]; then compose exec -T proxy wget -q -T 5 -O - "http://127.0.0.1:$2$3"
  else compose exec -T "$1" node -e "fetch('http://127.0.0.1:$2$3').then(async r=>{console.log(await r.text());process.exit(r.ok?0:1)}).catch(()=>process.exit(1))"; fi
}

# Polls /api/ready of a service until it is ok, has this role and (when given) this commit.
wait_ready() { # service role commit seconds
  local end=$((SECONDS + $4)) body
  while :; do
    if body="$(probe "$1" 3100 /api/ready 2>/dev/null)" && [[ $(jfield ok <<<"$body") == True && $(jfield role <<<"$body") == "$2" ]] &&
      { [[ -z $3 ]] || [[ $(jfield commit <<<"$body") == "$3" ]]; }; then return 0; fi
    ((SECONDS < end)) || return 1
    sleep "$BG_POLL_SECONDS"
  done
}

# BOS-4053: runs the shared backup clean-up. This happens on ordinary ticks, with nobody approving anything, so it is root's
# own copy beside this script ($D/prune-backups.sh, written from the deployed commit by install-deployer.sh), never the
# checkout's file, which the checkout's owner can edit. The child gets no inherited file (fd 9 is the deploy lock), no
# stdin, and only the settings it reads. Returns the clean-up's own exit code; 4 when there is no copy it may run.
run_pruner() { # dir [flags]
  local copy="$D/prune-backups.sh" dir=$1 st k
  shift
  [[ -f $copy && ! -L $copy ]] || return 4
  st="$(stat -c '%u %a' "$copy" 2>/dev/null)" || return 4
  [[ $st =~ ^([0-9]+)\ ([0-7]{3,4})$ && ${BASH_REMATCH[1]} == "$EUID" ]] || return 4
  (((8#${BASH_REMATCH[2]} & 8#022) == 0)) || return 4
  local -a vars=(PATH="$PATH" BOSSMAN_CHECKOUT="$REPO" BOSSMAN_BACKUP_DIR="$dir")
  for k in BOSSMAN_DAILY_DIR BOSSMAN_BACKUP_KEEP BOSSMAN_BACKUP_MAX_GB BOSSMAN_BACKUP_MAX_BYTES BOSSMAN_REBUILD_MAX_DAYS BOSSMAN_DAILY_MAX_HOURS; do
    [[ -z ${!k:-} ]] || vars+=("$k=${!k}")
  done
  (close_inherited_fds; cd "$REPO" && exec env -i "${vars[@]}" timeout 120 bash "$copy" "$@" </dev/null)
}
prune_backups() { # [dir]: 0 when the clean-up ran, else its exit code (3: it kept everything, there is no fresh daily backup)
  local rc=0
  run_pruner "${1:-${BOSSMAN_BACKUP_DIR:-$D/..}}" >>"$LOG" 2>&1 || rc=$?
  ((rc != 4)) || log "Note: no old backups were removed: $D/prune-backups.sh is missing, or is not a file only this user can write. Run scripts/install-deployer.sh as root to put it in."
  return "$rc"
}

# BOS-4053: run the clean-up once per UTC day on a normal tick so old rebuild-* dumps and over-ceiling backups clear even
# when no server deploy runs for days. The day counts as done only when it ran: a run that kept everything (no fresh daily
# backup yet), or failed, is tried again the next hour. Never runs on --dry-run or --rollback; never fails the tick.
daily_prune_backups() {
  ((!DRY && !ROLLBACK && !ACK)) || return 0
  local today hour stamp="$STATE/prune-backups.day" last=""
  today="$(date -u +%Y-%m-%d)" hour="$(date -u +%Y-%m-%dT%H)"
  # `read` fails on an empty file, which would end every tick here. Anything but today or this hour means "not done yet".
  if [[ -f $stamp ]]; then read -r last <"$stamp" || true; fi
  [[ $last != "$today" && $last != "$hour" ]] || return 0
  mkdir -p "$STATE" 2>/dev/null || return 0
  if prune_backups; then last="$today"; else last="$hour"; fi
  # Written beside it and renamed, so a full disk leaves the old file, never an empty one.
  { printf '%s\n' "$last" >"$stamp.new" && mv -fT "$stamp.new" "$stamp"; } 2>/dev/null || rm -f "$stamp.new" 2>/dev/null || true
}

backup_database() {
  local dir="${BOSSMAN_BACKUP_DIR:-$D/..}"
  mkdir -p "$dir"
  BG_BACKUP="$dir/bossman-$(date +%F-%H%M).sql.gz"
  (set -o pipefail; umask 077; compose exec -T db pg_dump -U bossman bossman | gzip >"$BG_BACKUP.partial") || { rm -f "$BG_BACKUP.partial"; return 1; }
  { [[ -s $BG_BACKUP.partial ]] && gzip -t "$BG_BACKUP.partial"; } || { rm -f "$BG_BACKUP.partial"; return 1; }
  mv "$BG_BACKUP.partial" "$BG_BACKUP"
  # BOS-4053: unified retention and byte-ceiling prune across bossman-*, rebuild-* and daily/*.
  prune_backups "$dir" || true
  ensure_daily_backup
}

# The daily backup service (BOS-2176). Swaps name the services they start and use --no-deps, so an install made before
# that service existed would never start it: every swap and rollback starts it here, right after its own backup. A no-op
# when it already runs; a failure (an older Compose file without the service, a Docker hiccup) never stops the swap.
ensure_daily_backup() {
  # The service sees only a `daily` folder inside the backup folder. Make it here, with the backup folder's owner, so the
  # files in it stay readable by the host user; Docker would make it root-owned. Best effort: never stops a swap.
  local bdir="${BOSSMAN_BACKUP_DIR:-$D/..}"
  if mkdir -p "$bdir/daily" 2>>"$LOG"; then
    chown --reference="$bdir" "$bdir/daily" 2>/dev/null || true
  else
    log "Note: could not make the daily backup folder $bdir/daily."
  fi
  compose up -d --no-deps backup >>"$LOG" 2>&1 || log "Note: the daily backup service did not start (docker compose up -d backup); the swap goes on."
  return 0
}

BG_RESULT="" BG_MSG="" BG_BACKUP="" BG_LIVE="" BG_IDLE="" BG_PREV=""
bg_fail() { BG_RESULT=$1; BG_MSG=$2; return 1; }
# BOS-3773: the words a status message uses reach Settings → Updates, so they are plain: "the new version" and "the old
# version", never a colour (blue, green), "standby", "leader" or "migration", and no "smoke test". The container names
# appear only in the numbered host steps of recovery_hint and health_degraded, where a person types them.
span_words() { # seconds: "5 minutes", "1 minute" or "40 seconds"
  local s=$1
  if ((s >= 60 && s % 60 == 0)); then
    if ((s == 60)); then echo "1 minute"; else echo "$((s / 60)) minutes"; fi
  elif ((s == 1)); then echo "1 second"
  else echo "$s seconds"; fi
}
target_words() { case ${TARGET:-} in restart) echo restart ;; runner) echo "runner update" ;; *) echo update ;; esac; }
# What the status says about the backup taken before a swap: a sentence, not a path (the path is in the status file's backup field).
backup_words() { [[ -z ${BG_BACKUP:-} ]] || printf ' A backup of your data was saved first.'; }
# One request the host refused, in words (BOS-3773). The exact check that failed goes to the host log (BOS-2213), never to the page.
refuse_request() { # check-that-failed
  log "Request refused: $1."
  finish rejected "Rejected: the request file was damaged, so the host refused it and changed nothing. Press the update button again."
}
# The last 20 lines of a colour's container log, for a message that says it never came up (BOS-562); short lines, one block.
colour_log_tail() { # colour
  local t
  t="$(compose logs --no-color --tail 20 "server-$1" 2>&1 | cut -c1-200 | head -c 2500 || true)"
  # BOS-3773: the lines go to the host log, not the status the page shows; the message only says where they are.
  # (Written to the log file directly: log also prints, and this runs inside $(...), where the print would join the message.)
  [[ -z $t ]] || { ((DRY)) || printf '%s Last 20 lines of the server-%s log:\n%s\n' "$(now)" "$1" "$t" >>"$LOG"; printf " The last lines of its own log are in the host's update log (%s)." "$LOG"; }
}

# Reverses a hand-over: demote the new colour, promote the old, point the proxy back, check, stop the new one.
switch_back() {
  local ok=1
  log "Switching back from $BG_IDLE to $BG_LIVE."
  # Never roll back to nothing: with the old colour not running there is nothing to go back to, so the new one is left alone.
  # A host restart during the trial can leave it stopped (BOS-4810).
  [[ -n $(compose ps -q "server-$BG_LIVE" 2>/dev/null) ]] || compose start "server-$BG_LIVE" >>"$LOG" 2>&1 || true
  [[ -n $(compose ps -q "server-$BG_LIVE" 2>/dev/null) ]] || { log "server-$BG_LIVE is not running; leaving server-$BG_IDLE as it is."; return 1; }
  tell_server "$BG_IDLE" USR1 || true
  take_charge "$BG_LIVE" "$BG_IDLE" || ok=0
  if ((ok)); then flip_proxy "$BG_LIVE" || ok=0; fi
  if ((ok)); then wait_ready proxy leader "" "$BG_HANDOVER_SECONDS" || ok=0; fi
  if ((ok)); then
    stop_colour "$BG_IDLE" || true
    g reset --quiet --hard "$BG_PREV" || true
  else
    # The old colour did not take over: put the new one back in charge and keep it running (the checkout stays on what runs).
    log "The switch-back to $BG_LIVE failed; keeping server-$BG_IDLE running."
    flip_proxy "$BG_IDLE" >>"$LOG" 2>&1 || true
    tell_server "$BG_IDLE" USR2 || true
  fi
  ((ok))
}

# What to type on the host when both automatic paths failed (generic: the configured checkout, no fixed paths or names).
recovery_hint() {
  # BOS-3773: plain sentences, then numbered steps; the container names are only in the steps.
  printf 'Going back to the old version also failed, so Boss Man is down. Open the host and run these steps in order:\n1. In %s run: docker compose ps\n2. Start the old version: docker compose up -d --no-deps server-%s\n3. Tell it to take over: docker compose exec -T server-%s sh -c "kill -USR2 1"\n4. If server-%s is already running, skip steps 2 and 3 and run this instead: docker compose exec -T server-%s sh -c "kill -USR2 1"\nThe host log is %s.' \
    "$REPO" "$BG_LIVE" "$BG_LIVE" "$BG_IDLE" "$BG_IDLE" "$LOG"
}

# After the swap: the proxy answers as the new leader at the new commit, and the portal answers.
verify_live() { # commit seconds: on failure VERIFY_WHY says which check failed and what it saw
  local body=""
  VERIFY_WHY=""
  # BOS-3773: the raw answer goes to the host log; the message is one plain sentence.
  wait_ready proxy leader "$1" "$2" || { log "The server's last answer through the proxy: $(probe proxy 3100 /api/ready 2>&1 | head -c 300 || true)"; VERIFY_WHY="the server did not answer at ${1:0:8} through the proxy within $(span_words "$2")"; return 1; }
  local end=$((SECONDS + $2))
  until body="$(probe proxy 3101 /portal.html 2>&1 >/dev/null)"; do
    if ((SECONDS >= end)); then log "The portal page's last answer through the proxy: ${body:0:300}"; VERIFY_WHY="the portal page did not load through the proxy within $(span_words "$2")"; return 1; fi
    sleep "$BG_POLL_SECONDS"
  done
}

# ---------------------------------------------------------------------------------------------------
# The whole-stack checklist (DR-020 D, BOS-488). "Healthy" is not "the proxy answers": it is five items, each pass or fail,
# recorded in outbox/health.json and in the status file: the live colour, the other colour in its planned state, exactly one
# leader, the database untouched, and no restarts or OOM kills. Container names come from the compose project; nothing is
# hardcoded beyond the service names the rest of this script already uses.
# ---------------------------------------------------------------------------------------------------
HC_NAMES=(live other leader db restarts)
# shellcheck disable=SC2034 # set and read through printf -v / indirect expansion
HC_live="" HC_other="" HC_leader="" HC_db="" HC_restarts="" HD_live="" HD_other="" HD_leader="" HD_db="" HD_restarts=""
HEALTH_FAILS="" HEALTH_DETAIL=""
hc_set() { printf -v "HC_$1" '%s' "$2"; printf -v "HD_$1" '%s' "$3"; } # item pass|fail detail

# "id startedAt restartCount oomKilled running exitCode" of a service's container (stopped ones too), or "none".
cstate() { # service
  local id
  id="$(compose ps -aq "$1" 2>/dev/null | head -1 || true)"
  [[ $id =~ ^[0-9a-z]{4,64}$ ]] || { echo none; return 0; }
  docker inspect -f '{{.Id}} {{.State.StartedAt}} {{.RestartCount}} {{.State.OOMKilled}} {{.State.Running}} {{.State.ExitCode}}' "$id" 2>/dev/null || echo none
}
running_of() { awk '{ print ($1 == "none") ? "absent" : $5 }' <<<"$1"; } # a cstate line: true, false or absent
colour_role() { jfield role <<<"$(probe "server-$1" 3100 /api/ready 2>/dev/null || true)"; } # colour

# A copy is told from inside its container (BOS-4814): Docker counts `compose kill` as a manual stop and then no longer
# restarts that container, after a crash or a host restart. state/told-inside lists the containers that carry no such mark.
note_told() { # colour
  local id f="$STATE/told-inside"
  id="$(compose ps -q "server-$1" 2>/dev/null | head -n 1 || true)"
  [[ -n $id ]] && ! grep -qxs "$id" "$f" || return 0
  { tail -n 19 "$f" 2>/dev/null || true; printf '%s\n' "$id"; } >"$f.tmp"; mv "$f.tmp" "$f"
}
tell_server() { # colour USR1|USR2
  compose exec -T "server-$1" sh -c "kill -$2 1" >>"$LOG" 2>&1 || return 1
  note_told "$1"
}
# A host restart part-way through an update can leave the served copy stopped or waiting (BOS-4810): start it and say again
# who does what. Only a copy that answers is told: a signal sent before the server listens for it is lost.
take_charge() { # served other
  local end=$((SECONDS + BG_READY_SECONDS)) role answered=0
  [[ -n $(compose ps -q "server-$1" 2>/dev/null) ]] || compose start "server-$1" >>"$LOG" 2>&1 || return 1
  while :; do
    role="$(colour_role "$1")"
    [[ $role != leader ]] || return 0
    if [[ -n $role ]]; then
      # It has the boot time to answer, then the ordinary hand-over time to take charge.
      if ((!answered)); then
        answered=1
        end=$((SECONDS + BG_HANDOVER_SECONDS))
      fi
    fi
    # Checked before telling, so every telling is followed by another look.
    ((SECONDS < end)) || return 1
    if [[ -n $role ]]; then
      [[ -z $(colour_role "$2") ]] || tell_server "$2" USR1 || true
      tell_server "$1" USR2 || true
    fi
    sleep "$BG_POLL_SECONDS"
  done
}
# The first update to this script is driven by the one before it, whose `compose kill` left that mark on the new copy: one
# restart during the trial clears it.
clear_stop_mark() { # colour
  local id
  id="$(compose ps -q "server-$1" 2>/dev/null | head -n 1 || true)"
  [[ -n $id ]] && ! grep -qxs "$id" "$STATE/told-inside" || return 0
  note_told "$1"
  log "Restarting server-$1 once, so that Docker starts it again after a crash or a host restart."
  compose restart -t "$BG_STOP_SECONDS" "server-$1" >>"$LOG" 2>&1 || log "Could not restart server-$1." # clear-stop-mark
}
# A hung database must not hold the deployer's lock: the connect and the whole call are time-limited, and no answer counts as a failed db item.
pg_start() { (cd "$REPO" && BOSSMAN_DEPLOYER="$D" timeout 15 docker compose exec -T db psql -U bossman -d 'dbname=bossman connect_timeout=5' -Atc 'select pg_postmaster_start_time()' 2>/dev/null | head -1 | tr ' ' '_') || true; }

# What the containers looked like before the deploy: "service id startedAt restarts" lines and one "pg <time>" line.
# The state folder is root-only; the file is only read with awk, never sourced.
baseline_line() { awk -v s="$1" '$1 == s { print; exit }' "$STATE/baseline" 2>/dev/null || true; } # service
baseline_set() { # service: record its container as it is now (also used for a colour the deploy recreated on purpose)
  local st id started restarts f="$STATE/baseline"
  st="$(cstate "$1")"; [[ $st != none ]] || return 0
  read -r id started restarts _ <<<"$st"
  { grep -v "^$1 " "$f" 2>/dev/null || true; } >"$f.tmp"
  printf '%s %s %s %s\n' "$1" "$id" "${started// /_}" "$restarts" >>"$f.tmp"; mv "$f.tmp" "$f"
}
baseline_set_pg() {
  local p f="$STATE/baseline"
  p="$(pg_start)"; [[ -n $p ]] || return 0
  { grep -v '^pg ' "$f" 2>/dev/null || true; } >"$f.tmp"
  printf 'pg %s\n' "$p" >>"$f.tmp"; mv "$f.tmp" "$f"
}
take_baseline() {
  local s
  if ((DRY)); then return 0; fi
  : >"$STATE/baseline"
  for s in server-blue server-green db proxy; do baseline_set "$s" || true; done
  baseline_set_pg || true
}
# Colours the deployer stopped on purpose (soak over, rollback, undone deploy): a stop that is not on this list is a crash.
plan_stopped() { grep -qxs "$1" "$STATE/stopped-by-plan" || printf '%s\n' "$1" >>"$STATE/stopped-by-plan"; } # colour
unplan_stopped() { { grep -vx "$1" "$STATE/stopped-by-plan" 2>/dev/null || true; } >"$STATE/stopped-by-plan.tmp"; mv "$STATE/stopped-by-plan.tmp" "$STATE/stopped-by-plan"; rm -f "$STATE/stop-took.$1"; } # colour
# A planned stop of a colour (BOS-794): an explicit grace longer than the server's SIGTERM shutdown, and the time it took is
# logged and kept (state/stop-took.<colour>), so a slow shutdown that still ended in SIGKILL (exit 137) stays visible.
stop_colour() { # colour
  local t0=$SECONDS
  if compose stop -t "$BG_STOP_SECONDS" "server-$1" >>"$LOG" 2>&1; then
    plan_stopped "$1"; printf '%s\n' "$((SECONDS - t0))" >"$STATE/stop-took.$1"
    log "Stopped server-$1 in $((SECONDS - t0))s (grace ${BG_STOP_SECONDS}s)."
    return 0
  fi
  log "Could not stop server-$1."; return 1
}

# Writes outbox/health.json and keeps the same fields for the status file (HEALTH_KV, read by write_status).
hc_record() { # phase commit
  local i v d kv=() stack=healthy det=()
  HEALTH_FAILS="" HEALTH_DETAIL=""
  for i in "${HC_NAMES[@]}"; do
    v="HC_$i" d="HD_$i"
    kv+=("check_$i=${!v}"); det+=("detail_$i=${!d}")
    if [[ ${!v} != pass ]]; then stack=degraded; HEALTH_FAILS+=" $i"; HEALTH_DETAIL+="${HEALTH_DETAIL:+ }[$i] ${!d}."; fi
  done
  HEALTH_KV=("stack=$stack" "${kv[@]}" "check_detail=$HEALTH_DETAIL")
  if ((DRY)); then return 0; fi
  json at="$(now)" phase="$1" commit="$2" "${HEALTH_KV[@]}" "${det[@]}" >"$OUTBOX/health.json.tmp"
  chmod 644 "$OUTBOX/health.json.tmp"; mv "$OUTBOX/health.json.tmp" "$OUTBOX/health.json"
}

# Runs the checklist. plan = what the other colour should be doing: standby (during the trial) or stopped (after it).
# Returns 1 if any item fails; VERIFY_WHY then says which and what was seen (the live colour's own message first).
stack_check() { # commit seconds phase plan
  local commit=$1 secs=$2 phase=$3 plan=$4 live other st line s sw why="" bad="" n leaders=0 rolelist="" id started restarts oom running code bid bst bn p bp took note=""
  if [[ ! -s $STATE/baseline ]] && ! ((DRY)); then take_baseline; note=" (no baseline from before the deploy; taken now)"; fi
  # 1. The live colour, through the proxy.
  if verify_live "$commit" "$secs"; then
    live="$(live_colour || true)"; st="$(cstate "server-${live:-none}")"
    if [[ $(running_of "$st") == true ]]; then hc_set live pass "server-$live is running and leads at ${commit:0:8} through the proxy"
    else hc_set live fail "the server answers through the proxy but its own container is not running"; fi
  else
    why="$VERIFY_WHY"; live="$(live_colour || true)"; hc_set live fail "$VERIFY_WHY"
  fi
  # 2. The other colour in its planned state.
  if [[ -z $live ]]; then hc_set other fail "the proxy does not say which copy of the server is live"
  else
    other="$(other_colour "$live")"; st="$(cstate "server-$other")"; running=absent code=""
    oom=false
    if [[ $st != none ]]; then read -r _ _ _ oom running code <<<"$st"; fi
    if [[ $plan == standby ]]; then
      if [[ $running != true ]]; then hc_set other fail "the other copy of the server should be running, ready to take over, but is $([[ $running == absent ]] && echo missing || echo "stopped (exit code $code)")"
      elif [[ $(colour_role "$other") != standby ]]; then log "server-$other is running with the role '$(colour_role "$other")', not as a standby."; hc_set other fail "the other copy of the server is running but not ready to take over"
      else hc_set other pass "server-$other is running as a standby"; fi
    else
      if [[ $running == true ]]; then hc_set other fail "the other copy of the server is running but should have been stopped"
      elif [[ $running == absent ]]; then hc_set other pass "server-$other has no container (nothing to run)"
      # The plan first (BOS-794): a planned stop that outlived its grace ends in SIGKILL (137) and is still a planned stop.
      # Both colours are restart: unless-stopped, so a crash or OOM kill alone would have been restarted, not left stopped.
      elif ! grep -qxs "$other" "$STATE/stopped-by-plan"; then
        if [[ $code != 0 ]]; then hc_set other fail "the other copy of the server stopped with exit code $code, so it crashed or was killed"
        else hc_set other fail "the other copy of the server is stopped, but the host did not stop it"; fi
      elif [[ $oom == true ]]; then hc_set other fail "the other copy of the server was killed for running out of memory (exit code $code)"
      else
        took="$(cat "$STATE/stop-took.$other" 2>/dev/null || true)"; [[ $took =~ ^[0-9]+$ ]] || took=""
        case $code in
          0) hc_set other pass "server-$other was stopped by plan (exit code 0)" ;;
          143) hc_set other pass "server-$other was stopped by plan (exit code 143, SIGTERM)" ;;
          137) hc_set other pass "server-$other was stopped by plan; it did not shut down in time and needed SIGKILL${took:+ after ${took}s} (exit code 137)" ;;
          *) hc_set other fail "the other copy of the server was stopped on purpose but exited with code $code" ;;
        esac
      fi
    fi
  fi
  # 3. Exactly one leader across both colours.
  for s in blue green; do
    st="$(cstate "server-$s")"
    if [[ $(running_of "$st") == true ]]; then n="$(colour_role "$s")"; rolelist+="$s=${n:-unknown} "; [[ $n != leader ]] || leaders=$((leaders + 1)); else rolelist+="$s=not running "; fi
  done
  if ((leaders == 1)); then hc_set leader pass "one leader (${rolelist% })"; else log "Roles seen: ${rolelist% }."; hc_set leader fail "$leaders copies of the server are in charge where exactly one is needed"; fi
  # 4. The database was neither recreated nor restarted. A planned database step drops state/planned-db to re-baseline once.
  if [[ -f $STATE/planned-db && ! -L $STATE/planned-db ]] && ! ((DRY)); then baseline_set db || true; baseline_set_pg || true; rm -f "$STATE/planned-db"; note=" (a planned database step: baseline renewed)"; fi
  st="$(cstate db)"; line="$(baseline_line db)"; bp="$(awk '$1 == "pg" { print $2; exit }' "$STATE/baseline" 2>/dev/null || true)"
  if [[ $(running_of "$st") != true ]]; then hc_set db fail "the database container is not running"
  elif [[ -z $line ]]; then hc_set db fail "no record of the database from before the deploy, so a restart could not be ruled out"
  else
    read -r id started _ <<<"$st"; read -r _ bid bst _ <<<"$line"; p="$(pg_start)"
    if [[ $id != "$bid" || ${started// /_} != "$bst" ]]; then hc_set db fail "the database container was recreated or restarted (its ID or start time changed)"
    elif [[ -z $p ]]; then hc_set db fail "could not read the database's start time"
    elif [[ -n $bp && $p != "$bp" ]]; then hc_set db fail "the database server process restarted (start time was ${bp//_/ }, now ${p//_/ })"
    else hc_set db pass "same container and start time as before the deploy; Postgres up since ${p//_/ }$note"; fi
  fi
  # 5. No restarts, recreations or OOM kills in the window.
  for s in server-blue server-green db proxy; do
    st="$(cstate "$s")"; [[ $st != none ]] || continue
    read -r id _ restarts oom _ <<<"$st"; line="$(baseline_line "$s")"
    [[ -n $line ]] || { baseline_set "$s" || true; continue; } # a container that did not exist at the start
    read -r _ bid _ bn <<<"$line"
    # BOS-3773: the message says "the live copy of the server" or "the other copy", the container name goes to the host log.
    case $s in
      "server-$live") sw="the live copy of the server" ;;
      server-*) sw="the other copy of the server" ;;
      db) sw="the database" ;;
      *) sw="the $s" ;;
    esac
    [[ $oom != true ]] || { log "$s was killed for running out of memory."; bad+=" $sw was killed for running out of memory."; }
    [[ $restarts -le $bn ]] || { log "$s restarted $((restarts - bn)) time(s)."; bad+=" $sw restarted $((restarts - bn)) time(s)."; }
    [[ $id == "$bid" ]] || { log "$s was recreated."; bad+=" $sw was recreated."; }
  done
  if [[ -z $bad ]]; then hc_set restarts pass "no restarts, recreations or OOM kills of either colour, the database or the proxy"; else hc_set restarts fail "${bad# }"; fi
  hc_record "$phase" "$commit"
  [[ -z $HEALTH_FAILS ]] && return 0
  if [[ $HC_live == pass ]]; then VERIFY_WHY="the whole-stack check found:$HEALTH_DETAIL"; else VERIFY_WHY="$why"; fi
  return 1
}

# The stack is degraded but the live colour still serves: switching to the other colour could make it worse, so nothing is
# switched. One page per distinct problem (state/last-health-alert), not one per tick.
health_degraded() { # commit prev
  local sig="$HEALTH_FAILS $1"
  if [[ -f $STATE/last-health-alert && $(cat "$STATE/last-health-alert") == "$sig" ]]; then log "Still degraded (${HEALTH_FAILS# }); already reported."; return 0; fi
  printf '%s\n' "$sig" >"$STATE/last-health-alert"
  REQ_ID="health-$(date +%s)" TARGET=server STARTED="$(now)" FROM="$2" COMMIT="$1"
  finish partial "Boss Man is answering, but the check after the update to ${1:0:8} found a problem:$HEALTH_DETAIL Nothing was switched back by itself. Steps for whoever looks after the host:"$'\n'"1. In $REPO run: docker compose ps (it shows which container is not as it should be), then docker compose logs <that container's name>."$'\n'"2. When you have looked and the current state is acceptable, accept it by running this as root (it records the containers as they are now and checks again): $D/host-deployer.sh --ack-health"$'\n'"The host log is $LOG."
}

pre_fail() { # message: undo what happened before the hand-over; the live colour was never touched
  stop_colour "$BG_IDLE" || true
  g reset --quiet --hard "$BG_PREV" || true
  bg_fail failed "$1 The version that was running was not touched and nothing was switched.$(backup_words)"
}

do_deploy_bluegreen() {
  local c why="" problem
  BG_PREV="$FROM"
  BG_LIVE="$(live_colour)" || { log "No usable $INCLUDE."; bg_fail failed "This host is not set up yet to switch between two copies of the server, so nothing was changed. Set it up by hand first: see the TrueNAS install guide, section 9d."; return 1; }
  BG_IDLE="$(other_colour "$BG_LIVE")"
  for c in proxy "server-$BG_LIVE"; do
    [[ -n $(compose ps -q "$c" 2>/dev/null) ]] || { log "The $c container is not running."; bg_fail failed "$([[ $c == proxy ]] && echo "The proxy" || echo "The running server") is not running, so nothing was changed."; return 1; }
  done
  # Files the server (user node) cannot read would crash the new colour at start (BOS-562): stop before the backup and build.
  problem="$(readable_problem "$REPO")"
  [[ -z $problem ]] || { bg_fail failed "$problem"$'\n'"Nothing was changed."; return 1; }
  rm -f "$STATE/soak" "$STATE/last-health-alert" # a swap while the last one is soaking ends that soak: its standby is about to be rebuilt
  unplan_stopped "$BG_IDLE" # it is about to be rebuilt and started on purpose
  take_baseline # the containers as they are before this deploy touches anything (DR-020 D)

  if ((RESTART)); then log "Blue/green restart: $BG_LIVE is live; building a fresh $BG_IDLE at the same commit (${COMMIT:0:8})."
  else log "Blue/green: $BG_LIVE is live; building $BG_IDLE at ${COMMIT:0:8}."; fi
  mem_start before-build
  backup_database || { bg_fail failed "The backup failed. Nothing was changed."; return 1; }
  g merge --ff-only --quiet "$COMMIT" || { bg_fail failed "The host could not switch its copy of the code to ${COMMIT:0:8}, so nothing was changed."; return 1; }
  local brc=0 bout bneterr="" bpause="${BG_BUILD_RETRY_PAUSE:-20}"
  [[ $bpause =~ ^[0-9]{1,3}$ ]] || bpause=20
  bout="$(mktemp "${TMPDIR:-/tmp}/bg-build.XXXXXX")"
  bg_build() { : >"$bout"; brc=0; (cd "$REPO" && BOSSMAN_DEPLOYER="$D" BOSSMAN_COMMIT="$COMMIT" timeout -k 30 "$BG_BUILD_SECONDS" docker compose build "server-$BG_IDLE") >"$bout" 2>&1 || brc=$?; cat "$bout" >>"$LOG"; }
  bg_build
  # BOS-2552: one retry when the build only failed to reach a registry (a one-off network fault, BOS-2550). Never after a
  # timeout (124, 137) or a real build error; the first error is kept and shown in the report.
  if ((brc != 0 && brc != 124 && brc != 137)) && grep -qiE 'network is unreachable|failed to fetch anonymous token|TLS handshake timeout|i/o timeout|connection reset by peer|no such host|temporary failure in name resolution' "$bout"; then
    bneterr="$(grep -iE 'network is unreachable|failed to fetch anonymous token|TLS handshake timeout|i/o timeout|connection reset by peer|no such host|temporary failure in name resolution' "$bout" | head -1 | cut -c1-300)"
    log "Building $BG_IDLE failed on a registry or network error ($bneterr). Trying once more in ${bpause}s."
    sleep "$bpause"
    bg_build
  fi
  rm -f "$bout"
  if ((brc == 124 || brc == 137)); then pre_fail "Building the new version did not finish within $(span_words "$BG_BUILD_SECONDS"), so it was stopped."; return 1; fi
  ((brc == 0)) || { pre_fail "Building the new version failed.${bneterr:+ The first attempt failed on a network error and the second failed too (the error is in the update log on the host).}"; return 1; }
  # BOS-2924: drop build cache older than the keep age (never fails the deploy; skipped if the checkout has no script).
  [[ ! -f $REPO/scripts/prune-build-cache.sh ]] || (cd "$REPO" && timeout 300 bash scripts/prune-build-cache.sh) >>"$LOG" 2>&1 || true
  mem_sample after-build
  # Expand-only migrations: the live colour keeps working on the new schema.
  BOSSMAN_MIGRATE_TAG="$BG_IDLE" compose run --rm --no-deps migrate >>"$LOG" 2>&1 || { pre_fail "The database update failed and was undone, so your data is unchanged."; return 1; }
  compose up -d --no-deps --force-recreate "server-$BG_IDLE" >>"$LOG" 2>&1 || { pre_fail "The new version could not be started."; return 1; }
  baseline_set "server-$BG_IDLE" || true # recreated on purpose: its new container is the baseline
  # It is a standby because the live colour holds the leader lock; seeing that also shows the lock works.
  wait_ready "server-$BG_IDLE" standby "$COMMIT" "$BG_READY_SECONDS" || { pre_fail "The new version (${COMMIT:0:8}) didn't start within $(span_words "$BG_READY_SECONDS").$(colour_log_tail "$BG_IDLE")"; return 1; }
  # A login-free read straight from the idle colour (not through the proxy).
  [[ $(probe "server-$BG_IDLE" 3100 /api/setup 2>/dev/null | jfield needsSetup) == False ]] || { pre_fail "The new version started, but its first check failed (the setup page didn't answer)."; return 1; }
  mem_sample standby-up

  log "The first check passed. Handing over: demote $BG_LIVE, promote $BG_IDLE."
  tell_server "$BG_LIVE" USR1 || { pre_fail "The hand-over could not be started."; return 1; }
  # From here the old colour may have let go, so any failure is undone with switch_back.
  wait_ready "server-$BG_LIVE" standby "" "$BG_HANDOVER_SECONDS" || why="The running version did not step aside."
  [[ -n $why ]] || tell_server "$BG_IDLE" USR2 || why="The new version could not be told to take over."
  [[ -n $why ]] || wait_ready "server-$BG_IDLE" leader "$COMMIT" "$BG_HANDOVER_SECONDS" || why="The new version did not take over."
  [[ -n $why ]] || flip_proxy "$BG_IDLE" || why="The proxy did not switch to the new version."
  [[ -n $why ]] || stack_check "$COMMIT" "$BG_READY_SECONDS" swap standby || why="${VERIFY_WHY:-The checks through the proxy failed.}"
  if [[ -n $why ]]; then
    # Keep state/soak marked rolling_back=1 across switch_back (BOS-4810): a reboot between take_charge and flip_proxy keeps
    # the watch standing aside and lets soak_tick finish going back instead of promoting the rejected copy.
    printf 'old=%s new=%s deadline=0 commit=%s prev=%s rolling_back=1\n' "$BG_LIVE" "$BG_IDLE" "$COMMIT" "$BG_PREV" >"$STATE/soak.tmp"
    mv "$STATE/soak.tmp" "$STATE/soak"
    if switch_back; then rm -f "$STATE/soak"; bg_fail rolled_back "$why Boss Man switched back to the old version automatically and is running normally on it.$(backup_words)"
    else rm -f "$STATE/soak"; bg_fail failed "$why $(recovery_hint)$(backup_words)"; fi
    return 1
  fi
  mem_sample after-handover
  # BOS-2925: the swap is finished and the old colour stays up as the standby (its image is in use, so it stays). Drop old
  # untagged images; never fails the deploy.
  [[ ! -f $REPO/scripts/prune-images.sh ]] || (cd "$REPO" && timeout 300 bash scripts/prune-images.sh) >>"$LOG" 2>&1 || true

  printf 'old=%s new=%s deadline=%s commit=%s prev=%s\n' "$BG_LIVE" "$BG_IDLE" "$(($(date +%s) + SOAK_SECONDS))" "$COMMIT" "$BG_PREV" >"$STATE/soak"
  BG_RESULT=deployed
  if ((RESTART)); then
    # The colour just rebuilt held the release before this one, so no stopped colour holds it any more: without the
    # record, --rollback refuses with its own clear message instead of "going back" to the code that runs now.
    # The hold (a release rejected by a rollback) stays: main has not moved, so it must still not be offered.
    rm -f "$STATE/previous"
    BG_MSG="Restarted at ${COMMIT:0:8}: a fresh copy of the server is running. The copy that ran before stays ready for $(span_words "$SOAK_SECONDS") (the trial) and Boss Man switches back to it by itself if the checks fail. Going back one step to the release before this one is no longer possible."
    return 0
  fi
  # Kept after the soak ends: the only release a manual --rollback may go back to (colour, commit).
  printf '%s %s\n' "$BG_LIVE" "$BG_PREV" >"$STATE/previous"
  rm -f "$STATE/hold"
  BG_MSG="Updated from ${BG_PREV:0:8} to ${COMMIT:0:8}. The old version stays ready for $(span_words "$SOAK_SECONDS") (the trial) and Boss Man switches back by itself if its checks fail."
}

soak_end() { # old commit prev soakfile: time is up and the live colour is fine
  log "Soak over: stopping the old colour ($1)."
  stop_colour "$1" || true
  rm -f "$4"
  mem_report
  # The end of the window: the same checklist with the old colour now planned to be stopped.
  if ! stack_check "$2" "$SOAK_CHECK_SECONDS" end stopped; then log "End-of-window check: $VERIFY_WHY"; health_degraded "$2" "$3"; fi
}

# Runs every tick, before any request: while an old colour soaks, re-check the live one and switch back if it fails;
# stop the old colour once the time is up.
soak_tick() {
  local f="$STATE/soak" old="" new="" deadline="" commit="" prev="" rolling_back=""
  [[ -f $f && ! -L $f ]] || return 0
  # The file is ours, but it is parsed strictly anyway: only this exact shape is accepted.
  eval "$(sed -En 's/^old=(blue|green) new=(blue|green) deadline=([0-9]{1,12}) commit=([0-9a-f]{40}) prev=([0-9a-f]{40})( rolling_back=1)?$/old=\1 new=\2 deadline=\3 commit=\4 prev=\5\6/p' "$f" | head -1)"
  [[ -n $commit && $old != "$new" ]] || { log "Ignoring a malformed $f."; ((DRY)) || rm -f "$f"; return 0; }
  if ((DRY)); then log "[dry-run] a soak is running: $new live, $old standby until $deadline"; return 0; fi
  if [[ $rolling_back == 1 ]]; then
    log "Resuming an interrupted switch-back from $new to $old."
    BG_LIVE="$old" BG_IDLE="$new" BG_PREV="$prev"
    REQ_ID="auto-rollback-$(date +%s)" TARGET=server STARTED="$(now)" FROM="$prev" COMMIT="$commit"
    VERIFY_WHY="the earlier switch-back was interrupted before it finished"
    if [[ $commit == "$prev" ]]; then
      TARGET=restart
      if switch_back; then rm -f "$f"; finish rolled_back "The fresh copy started by the restart was switched back: $VERIFY_WHY. Boss Man went back to the copy it ran before (same version, ${commit:0:8}) automatically and is running normally on it."
      else rm -f "$f"; finish failed "The checks on the restarted copy failed: $VERIFY_WHY. $(recovery_hint)"; fi
    fi
    if switch_back; then rm -f "$f"; finish rolled_back "The update to ${commit:0:8} was switched back: $VERIFY_WHY. Boss Man went back to the previous version (${prev:0:8}) automatically and is running normally on it."
    else rm -f "$f"; finish failed "The checks on the new version failed: $VERIFY_WHY. $(recovery_hint)"; fi
  fi
  [[ $(live_colour || true) == "$new" ]] || { log "The proxy no longer points at $new; ending the soak."; rm -f "$f"; return 0; }
  mem_sample window
  clear_stop_mark "$new"
  take_charge "$new" "$old" || true # what it could not fix, the check below finds
  if stack_check "$commit" "$SOAK_CHECK_SECONDS" soak standby; then
    rm -f "$STATE/last-health-alert"
    if (($(date +%s) >= deadline)); then soak_end "$old" "$commit" "$prev" "$f"; fi
    return 0
  fi
  log "Check failed on $new at ${commit:0:8}: $VERIFY_WHY"
  # The live colour still answers: something else is wrong, and a switch could make it worse. Report it once. The window
  # still ends on time (a failed item the person has to look at must not keep a second server running for ever).
  if [[ $HC_live == pass ]]; then
    # (health_degraded records and exits, so the end of the window comes first: its own end check pages if the problem remains.)
    # If control comes back from soak_end its end check passed (stopping the old colour fixed it): nothing to page.
    if (($(date +%s) >= deadline)); then soak_end "$old" "$commit" "$prev" "$f"; return 0; fi
    health_degraded "$commit" "$prev"; return 0
  fi
  mem_report
  BG_LIVE="$old" BG_IDLE="$new" BG_PREV="$prev"
  # The record names the commit that failed (to_commit), as a swap-time rollback does, and the one we are back on (from_commit).
  REQ_ID="auto-rollback-$(date +%s)" TARGET=server STARTED="$(now)" FROM="$prev" COMMIT="$commit"
  # Mark rolling_back=1 and keep state/soak until switch_back finishes (BOS-4810): a reboot mid-switch-back keeps the watch
  # standing aside and resumes going back on the next tick instead of promoting the rejected copy.
  printf 'old=%s new=%s deadline=%s commit=%s prev=%s rolling_back=1\n' "$old" "$new" "$deadline" "$commit" "$prev" >"$f.tmp"
  mv "$f.tmp" "$f"
  # A restart's window (BOS-647) has the same commit on both sides: the old copy runs the same version.
  if [[ $commit == "$prev" ]]; then
    TARGET=restart
    if switch_back; then rm -f "$f"; finish rolled_back "The fresh copy started by the restart was switched back: right after it went live, $VERIFY_WHY. Boss Man went back to the copy it ran before (same version, ${commit:0:8}) automatically and is running normally on it."
    else rm -f "$f"; finish failed "The checks on the restarted copy failed: $VERIFY_WHY. $(recovery_hint)"; fi
  fi
  if switch_back; then rm -f "$f"; finish rolled_back "The update to ${commit:0:8} was switched back: right after it went live, $VERIFY_WHY. Boss Man went back to the previous version (${prev:0:8}) automatically and is running normally on it."
  else rm -f "$f"; finish failed "The checks on the new version failed: $VERIFY_WHY. $(recovery_hint)"; fi
}

# By hand, any time (also after the soak window): go back to the other colour, i.e. the previous release.
# That colour's container is stopped but its image stays until the next swap rebuilds it. Same hand-over as a swap
# and the same automatic reversal if the checks fail. The database is never touched: the previous release runs on
# the newer schema only while migrations are expand-only (docs/10-migrations.md).
do_rollback_bluegreen() {
  local c why="" body ocommit
  BG_LIVE="$(live_colour)" || { log "No usable $INCLUDE."; bg_fail failed "This host is not set up to switch between two copies of the server, so nothing was changed."; return 1; }
  BG_IDLE="$(other_colour "$BG_LIVE")"
  BG_PREV="$(g rev-parse HEAD)"
  for c in proxy "server-$BG_LIVE"; do
    [[ -n $(compose ps -q "$c" 2>/dev/null) ]] || { log "The $c container is not running."; bg_fail failed "$([[ $c == proxy ]] && echo "The proxy" || echo "The running server") is not running, so nothing was changed."; return 1; }
  done
  docker image inspect "boss-man-server:$BG_IDLE" >/dev/null 2>&1 || { log "There is no image boss-man-server:$BG_IDLE."; bg_fail failed "The earlier version is no longer on this host, so there is nothing to go back to. Nothing was changed."; return 1; }
  if ((DRY)); then
    [[ $(cut -d" " -f1 "$STATE/previous" 2>/dev/null) == "$BG_IDLE" ]] || { log "No record that $BG_IDLE holds the previous release (state/previous)."; bg_fail failed "There is no record of an earlier version to go back to, so a rollback would be refused. Nothing was changed."; return 1; }
    log "[dry-run] would back up, start $BG_IDLE as a standby, hand over from $BG_LIVE, flip the proxy, verify, stop $BG_LIVE"; return 0
  fi
  log "Rollback: $BG_LIVE is live; going back to $BG_IDLE."
  backup_database || { bg_fail failed "The backup failed. Nothing was changed."; return 1; }
  # Not recreated: the stopped container keeps its old image.
  unplan_stopped "$BG_IDLE"
  take_baseline
  compose up -d --no-deps "server-$BG_IDLE" >>"$LOG" 2>&1 || { pre_fail "The earlier version could not be started."; return 1; }
  wait_ready "server-$BG_IDLE" standby "" "$BG_READY_SECONDS" || { pre_fail "The earlier version didn't start within $(span_words "$BG_READY_SECONDS")."; return 1; }
  body="$(probe "server-$BG_IDLE" 3100 /api/ready 2>/dev/null)" || body=""
  ocommit="$(jfield commit <<<"$body")"
  [[ $ocommit =~ ^[0-9a-f]{40}$ ]] || ocommit=""
  # The stopped colour holds the previous release only if the last swap that went live said so. A deploy that failed
  # after its build leaves a rejected build in that image, and going "back" to it would be going forward to it.
  [[ -n $ocommit && $(cat "$STATE/previous" 2>/dev/null) == "$BG_IDLE $ocommit" ]] || { log "server-$BG_IDLE reports '${ocommit:0:8}', which is not the version recorded at the last successful swap."; pre_fail "The copy that should hold the previous version holds something else (it reports '${ocommit:0:8}'). Nothing was changed."; return 1; }
  rm -f "$STATE/soak" # only now: a refusal above keeps the automatic switch-back for the rest of the window
  [[ $(probe "server-$BG_IDLE" 3100 /api/setup 2>/dev/null | jfield needsSetup) == False ]] || { pre_fail "The earlier version started, but its first check failed (the setup page didn't answer)."; return 1; }
  log "The first check passed. Handing over: demote $BG_LIVE, promote $BG_IDLE (code ${ocommit:0:8})."
  tell_server "$BG_LIVE" USR1 || { pre_fail "The hand-over could not be started."; return 1; }
  wait_ready "server-$BG_LIVE" standby "" "$BG_HANDOVER_SECONDS" || why="The running version did not step aside."
  [[ -n $why ]] || tell_server "$BG_IDLE" USR2 || why="The earlier version could not be told to take over."
  [[ -n $why ]] || wait_ready "server-$BG_IDLE" leader "$ocommit" "$BG_HANDOVER_SECONDS" || why="The earlier version did not take over."
  [[ -n $why ]] || flip_proxy "$BG_IDLE" || why="The proxy did not switch to the earlier version."
  [[ -n $why ]] || stack_check "$ocommit" "$BG_READY_SECONDS" rollback standby || why="${VERIFY_WHY:-The checks through the proxy failed.}"
  if [[ -n $why ]]; then
    if switch_back; then bg_fail rolled_back "Going back failed ($why). The version that was running before is running again.$(backup_words)"
    else bg_fail failed "Going back failed ($why). $(recovery_hint)$(backup_words)"; fi
    return 1
  fi
  # The bad release stays stopped (not removed); the checkout follows what runs.
  stop_colour "$BG_LIVE" || true
  printf '%s\n' "$BG_PREV" >"$STATE/hold" # the release just rejected: refresh_available must not offer it again
  rm -f "$STATE/previous"
  if [[ -n $ocommit ]] && g cat-file -e "$ocommit^{commit}" 2>/dev/null; then g reset --quiet --hard "$ocommit" || log "Could not move the checkout to ${ocommit:0:8}."; fi
  BG_RESULT=rolled_back
  BG_MSG="Rolled back to ${ocommit:0:8}. The earlier version is running again and the one you went back from is stopped. Your data was not changed.$(backup_words)"
  # The end of the rollback: the bad colour is now planned to be stopped; anything else out of place is said in the result.
  if ! stack_check "${ocommit:-$(g rev-parse HEAD)}" 10 end stopped; then BG_MSG+=" WARNING, the whole-stack check afterwards found:$HEALTH_DETAIL"; fi
}

# Reads a field of scripts/deploy.sh's own status file.
# Booleans print True/False because callers compare against "True".
deploy_status_field() { jfield "$1" <"${BOSSMAN_DEPLOY_STATUS:-${BOSSMAN_BACKUP_DIR:-$D/..}/deploy-status.json}" 2>/dev/null || true; }

# A run that was cut off (killed, host restart) leaves status.json saying "running" for ever, the checkout ahead of what
# runs and maybe a soak file for a release that never went live. We hold the lock here, so no run is active: say so
# (the server refuses new deploys while the status is "running"), and make the checkout and soak match what really answers.
# Only files and git are touched; never a container.
recover_interrupted() {
  local sf="$OUTBOX/status.json" st live="" head reset="" sc=""
  [[ -f $sf && ! -L $sf ]] || return 0
  st="$(cat "$sf")"
  [[ $(jfield result <<<"$st") == running ]] || return 0
  ((DRY)) && { log "[dry-run] the last run was cut off (status still 'running'); a real tick would mark it failed"; return 0; }
  REQ_ID="$(jfield id <<<"$st")" TARGET="$(jfield target <<<"$st")" STARTED="$(jfield started <<<"$st")" FROM="$(jfield from_commit <<<"$st")" COMMIT="$(jfield to_commit <<<"$st")"
  head="$(g rev-parse HEAD 2>/dev/null || true)"
  if [[ $TARGET == server || $TARGET == restart ]] && bluegreen_enabled; then
    live="$(jfield commit <<<"$(probe proxy 3100 /api/ready 2>/dev/null || true)")"
    if [[ $live =~ ^[0-9a-f]{40}$ && $live != "$head" ]] && g cat-file -e "$live^{commit}" 2>/dev/null; then
      g reset --quiet --hard "$live" && reset=" The checkout was put back on ${live:0:8}, which is what answers."
    fi
    if [[ -f $STATE/soak && -n $live ]] && ! grep -q ' rolling_back=1$' "$STATE/soak"; then
      sc="$(sed -n 's/.* commit=\([0-9a-f]\{40\}\) .*/\1/p' "$STATE/soak" | head -1)"
      if [[ $sc != "$live" ]]; then rm -f "$STATE/soak"; reset+=" A trial window for ${sc:0:8} was dropped because that version is not the one running."; fi
    fi
  fi
  [[ -z $REQ_ID ]] && REQ_ID="interrupted-$(date +%s)"
  finish failed "The ${TARGET:-deploy} run for ${COMMIT:0:8} was cut off before it finished (the deployer was stopped part-way).$reset Check what runs before deploying again."
}

# ---- The staging lane (BOS-1472, docs/22-staging.md) ----
# Staging has its own request, status and history files, so it never shares a slot with production's. It runs under the
# same lock as everything else (one deployer run at a time), and only when no production request is waiting. It deploys
# commits that are on main, with the staging checkout's own scripts/deploy-staging.sh, then the smoke checks. Nothing from
# the request reaches a command line unchecked: the commit is 40 hex characters and must be an ancestor of origin/main.
S_ID="" S_COMMIT="" S_STARTED="" S_KV=()
write_staging_status() { # result message
  ((DRY)) && { log "[dry-run] staging status: $1: $2"; return 0; }
  local ended="" out=staging-status.json
  case $1 in running | held) ;; *) ended="$(now)" ;; esac
  # BOS-2592: a refused request (rate limit, replay, not on main, ...) goes to staging-refused.json, never over staging-status.json,
  # so the last real deploy (and the log_tail of a failure) stays readable until a real deploy replaces it (production: BOS-1469).
  [[ $1 == rejected ]] && out=staging-refused.json
  json id="$S_ID" target=staging result="$1" message="$2" to_commit="$S_COMMIT" started="$S_STARTED" ended="$ended" at="${ended:-$S_STARTED}" ${S_KV[@]+"${S_KV[@]}"} >"$OUTBOX/$out.tmp"
  chmod 644 "$OUTBOX/$out.tmp"
  mv "$OUTBOX/$out.tmp" "$OUTBOX/$out"
  [[ -z $ended ]] || { cat "$OUTBOX/$out" >>"$OUTBOX/staging-history.jsonl"; cap_file "$OUTBOX/staging-history.jsonl"; }
}
# The last 30 lines this staging run added to the deployer log (from byte offset $1), short lines, secrets blanked, at most
# 2500 characters, so a failed run's reason is readable from the staging record without opening the host.
staging_log_tail() { # offset
  [[ -f $LOG ]] || return 0
  tail -c +"$(($1 + 1))" "$LOG" 2>/dev/null | tail -n 30 | cut -c1-200 \
    | sed -E 's/(authorization[=: ]+)(bearer|basic)[ ]+[^ ]+/\1[redacted]/Ig; s/(bearer[ ]+)[^ ]+/\1[redacted]/Ig; s/((token|secret|password|passwd|api[_-]?key|authorization|bearer|credential)[A-Za-z0-9_-]*[=: ]+)[^ ]+/\1[redacted]/Ig; s/(ghp_|github_pat_|sk-|xox[bp]-)[A-Za-z0-9_-]+/[redacted]/g; s#(https?://)[^/@ ]+@#\1[redacted]@#g' \
    | tail -c 2500 || true
}
staging_done() { log "staging $1: $2"; write_staging_status "$1" "$2"; return 0; } # result message: record the outcome; the tick goes on
staging_lane_file() { # tells the server whether the lane is on, so it only offers a staging target when it can be used
  ((DRY)) && return 0
  local on=false origin=""; [[ -z $STAGING_DIR ]] || on=true
  # Which repository the staging checkout follows (credentials, if any, dropped). The server offers the staging target only to a
  # company whose project is this repository, so another company's fork can never ask this host to deploy (BOS-1472 review).
  if [[ $on == true ]]; then origin="$(staging_git remote get-url origin 2>/dev/null | sed -E 's#//[^@/]*@#//#' | head -n 1 || true)"; fi
  json configured="$on" origin="$origin" >"$OUTBOX/staging-lane.json.tmp"
  chmod 644 "$OUTBOX/staging-lane.json.tmp"; mv "$OUTBOX/staging-lane.json.tmp" "$OUTBOX/staging-lane.json"
}
staging_git() { (umask 022; git -c safe.directory="$STAGING_DIR" -C "$STAGING_DIR" "$@"); }
# BOS-4484: read-only .env reader for the staging checkout (never sources .env), matching deploy-staging.sh.
staging_env_get() { # key
  local f="$STAGING_DIR/.env" line v
  [[ -f $f && ! -L $f ]] || return 0
  line="$({ grep -E "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=" "$f" || true; } | tail -n 1)"
  [[ -n $line ]] || return 0
  v="${line#*=}"; v="${v#"${v%%[![:space:]]*}"}"
  if [[ $v == \"* ]]; then v="${v#\"}"; v="${v%%\"*}"
  elif [[ $v == \'* ]]; then v="${v#\'}"; v="${v%%\'*}"
  else v="${v%%[[:space:]]#*}"; v="${v%"${v##*[![:space:]]}"}"; fi
  printf '%s\n' "$v"
}
staging_project() {
  local p; p="$(staging_env_get COMPOSE_PROJECT_NAME)"; p="${p:-boss-man-staging}"
  [[ $p =~ ^[a-z0-9][a-z0-9_-]*$ && $p != boss-man ]] || return 1
  printf '%s\n' "$p"
}
staging_stack() {
  local s; s="$(staging_env_get BOSSMAN_STACK)"; s="${s:-staging}"
  [[ $s =~ ^[a-z0-9][a-z0-9]{0,15}$ && $s != runner && $s != netguard ]] || return 1
  printf '%s\n' "$s"
}
# Running container IDs belonging to the staging compose project or staging launcher stack (deduplicated).
staging_running_ids() {
  have_docker || return 1
  [[ -d $STAGING_DIR ]] || return 1
  local proj stack cid
  proj="$(staging_project)" || return 1
  stack="$(staging_stack)" || return 1
  local -a ids=()
  while IFS= read -r cid; do
    [[ -n $cid ]] || continue
    [[ " ${ids[*]:-} " == *" $cid "* ]] || ids+=("$cid")
  done < <(
    docker ps -q --filter "label=com.docker.compose.project=$proj" 2>/dev/null || true
    docker ps -q --filter "label=boss-man.stack=$stack" 2>/dev/null || true
  )
  ((${#ids[@]} > 0)) || return 1
  printf '%s\n' "${ids[@]}"
}
staging_newest_started_epoch() { # cid...
  local cid ts ep max=""
  for cid in "$@"; do
    ts="$(docker inspect -f '{{.State.StartedAt}}' "$cid" 2>/dev/null || true)"
    [[ -n $ts ]] || continue
    ep="$(date -d "$ts" +%s 2>/dev/null || true)"
    [[ $ep =~ ^[0-9]+$ ]] || continue
    if [[ -z $max ]] || ((ep > max)); then max=$ep; fi
  done
  [[ -n $max ]] && printf '%s\n' "$max"
}
# Fallback for Day 1 when STAGING_DIR is still checked out at a commit older than deploy-staging.sh --stop (BOS-4484):
# delegates to the production checkout's deploy-staging.sh --stop with BOSSMAN_STAGING_DIR so host-deployer never runs
# docker compose stop/down directly.
staging_stop_fallback() {
  [[ -x $REPO/scripts/deploy-staging.sh ]] || return 1
  (cd "$STAGING_DIR" && BOSSMAN_STAGING_DIR="$STAGING_DIR" BOSSMAN_PRODUCTION_DIRS="$REPO" timeout 180 "$REPO/scripts/deploy-staging.sh" --stop) >>"$LOG" 2>&1
}
# Stops staging containers without removing volumes, data or built images (BOS-4484). Never touches production.
staging_stop() {
  if ((DRY)); then log "[dry-run] would stop staging stack in $STAGING_DIR"; return 0; fi
  [[ -d $STAGING_DIR ]] || return 1
  if [[ -x $STAGING_DIR/scripts/deploy-staging.sh ]]; then
    local out="" rc=0
    out="$(cd "$STAGING_DIR" && BOSSMAN_PRODUCTION_DIRS="$REPO" timeout 180 scripts/deploy-staging.sh --stop 2>&1)" || rc=$?
    [[ -z $out ]] || printf '%s\n' "$out" >>"$LOG"
    if ((rc == 0)); then return 0; fi
    # Older staging checkout from before --stop existed: stop it with the same isolated compose + stack-label steps.
    if [[ $out == *"Unknown option: --stop"* ]]; then
      log "Staging checkout predates --stop; stopping staging stack with fallback."
      staging_stop_fallback
      return $?
    fi
    return "$rc"
  fi
  staging_stop_fallback
}
# BOS-4484: stops an idle staging stack on any deployer tick when no deploy request is waiting, freeing ~6 GB for
# production's runner. Handles Day-1 already-running staging, delayed STAGING_IDLE_SECONDS windows, interrupted deploys,
# and forgotten manual runs (after STAGING_MANUAL_IDLE_SECONDS grace).
staging_idle_tick() {
  [[ -n $STAGING_DIR && $STAGING_IDLE_SECONDS != off ]] || return 0
  have_docker || return 0
  local -a ids=()
  local cid
  while IFS= read -r cid; do [[ -n $cid ]] && ids+=("$cid"); done < <(staging_running_ids || true)
  if ((${#ids[@]} == 0)); then
    ((DRY)) || rm -f "$STATE/staging-stop-after"
    return 0
  fi
  local now_s due=0 why="" deadline=""
  now_s="$(date +%s)"
  if [[ -f $STATE/staging-stop-after && ! -L $STATE/staging-stop-after ]]; then
    deadline="$(cat "$STATE/staging-stop-after" 2>/dev/null || true)"
    if [[ $deadline =~ ^[0-9]+$ ]] && ((now_s >= deadline)); then
      due=1 why="idle window elapsed"
    fi
  else
    local newest="" ended="" ended_s="" grace
    newest="$(staging_newest_started_epoch "${ids[@]}" || true)"
    if [[ -f $OUTBOX/staging-status.json && ! -L $OUTBOX/staging-status.json ]]; then
      ended="$(jfield ended <"$OUTBOX/staging-status.json" 2>/dev/null || true)"
      [[ -n $ended ]] && ended_s="$(date -d "$ended" +%s 2>/dev/null || true)"
      [[ $ended_s =~ ^[0-9]+$ ]] || ended_s=""
    fi
    if [[ -n $newest && -n $ended_s ]] && ((newest <= ended_s + 60)); then
      if ((now_s >= ended_s + STAGING_IDLE_SECONDS)); then
        due=1 why="idle after last staging deploy"
      fi
    elif [[ -n $newest ]]; then
      grace=$((STAGING_IDLE_SECONDS > STAGING_MANUAL_IDLE_SECONDS ? STAGING_IDLE_SECONDS : STAGING_MANUAL_IDLE_SECONDS))
      if ((now_s >= newest + grace)); then
        due=1 why="idle after manual start (${grace}s grace)"
      fi
    fi
  fi
  ((due)) || return 0
  if ((DRY)); then log "[dry-run] staging idle ($why): would stop staging stack to free host memory."; return 0; fi
  log "Stopping idle staging stack ($why) to free host memory."
  if staging_stop; then
    rm -f "$STATE/staging-stop-after"
    log "Staging stack stopped to free host memory."
  else
    log "Warning: could not stop idle staging stack; will retry on the next tick."
  fi
}
smoke_credentials_ok() { # the smoke account file: a plain file of ours, mode 600
  local f="$D/smoke-credentials"
  [[ -f $f && ! -L $f && $(stat -c %u "$f") == "$(id -u)" && $(stat -c %a "$f") =~ ^[0-7]00$ ]]
}
# A staging deploy that was cut off (host restart, killed deployer, out of memory) leaves staging-status.json at "running" for
# ever, and the server then refuses every later staging request. Same rule as recover_interrupted: we hold the lock here, so
# nothing is running; say so. Files only; no container is touched here (staging_idle_tick stops any running staging stack).
recover_staging_interrupted() {
  local sf="$OUTBOX/staging-status.json" st
  [[ -f $sf && ! -L $sf ]] || return 0
  st="$(cat "$sf")"
  [[ $(jfield result <<<"$st") == running ]] || return 0
  ((DRY)) && { log "[dry-run] the last staging run was cut off (status still 'running'); a real tick would mark it failed"; return 0; }
  S_ID="$(jfield id <<<"$st")" S_COMMIT="$(jfield to_commit <<<"$st")" S_STARTED="$(jfield started <<<"$st")" S_KV=(smoke=skipped)
  [[ -z $S_ID ]] && S_ID="interrupted-$(date +%s)"
  staging_done failed "The staging deploy of ${S_COMMIT:0:8} was cut off before it finished (the deployer was stopped part-way). Check what staging runs, then ask again; scripts/deploy-staging.sh --rollback in the staging folder puts the last good commit back."
  # BOS-4484: if containers were left running by the interrupted deploy, let staging_idle_tick stop them on this tick.
  if [[ -n $STAGING_DIR && $STAGING_IDLE_SECONDS != off ]]; then printf '0\n' >"$STATE/staging-stop-after"; fi
}
staging_tick() {
  local sreq="$INBOX/staging-request.json"
  staging_lane_file
  if [[ ! -e $sreq && ! -L $sreq ]]; then
    staging_idle_tick || log "Warning: staging idle check stopped with an error; production is unaffected."
    return 0
  fi
  if [[ -z $STAGING_DIR ]]; then
    # Lane off: answer once so the requester isn't left waiting, and drop the file.
    S_ID="" S_COMMIT="" S_STARTED="$(now)"
    # Read the id only from a plain file (a symlink could point at a file the server can't read) and only if it looks like a UUID.
    if [[ -f $sreq && ! -L $sreq ]]; then S_ID="$(jfield id <"$sreq" 2>/dev/null || true)"; fi
    [[ $S_ID =~ ^[0-9a-fA-F-]{36}$ ]] || S_ID=""
    ((DRY)) || rm -f "$sreq"
    staging_done rejected "Rejected: staging is not configured on this host (STAGING_DIR in host.conf is empty)."; return 0
  fi
  [[ $STAGING_RATE_LIMIT_SECONDS =~ ^[0-9]{1,6}$ && $STAGING_TIMEOUT_SECONDS =~ ^[0-9]{1,6}$ ]] || { log "STAGING_RATE_LIMIT_SECONDS and STAGING_TIMEOUT_SECONDS must be whole numbers; the staging lane is skipped."; return 0; }
  # Staging must not starve production: held while an update would not have the memory it needs (BOS-420's numbers).
  if [[ -n ${MEM_AVAIL:-} && -n ${NEED_MB:-} ]] && ((MEM_AVAIL < NEED_MB)); then
    S_ID="" S_COMMIT="" S_STARTED="$(now)"; S_KV=()
    if [[ -f $sreq && ! -L $sreq ]]; then S_ID="$(jfield id <"$sreq" 2>/dev/null || true)"; fi
    [[ -z $S_ID || ! $S_ID =~ ^[0-9a-fA-F-]{36}$ ]] && S_ID=""
    write_staging_status held "Held: only $MEM_AVAIL MB of memory is free and an update needs $NEED_MB MB. The staging deploy runs when memory frees up."
    return 0
  fi
  local mine="$STATE/staging-request.$$.json"
  if ((DRY)); then cp -P "$sreq" "$mine"; else mv -T "$sreq" "$mine"; fi
  S_STARTED="$(now)" S_ID="" S_COMMIT="" S_KV=()
  local flat id commit target at by k
  if [[ ! -f $mine || -L $mine ]] || (($(stat -c %s "$mine") > 4096)) || [[ $(LC_ALL=C tr -d '\0' <"$mine" | wc -c) -ne $(stat -c %s "$mine") ]]; then
    rm -f "$mine"; staging_done rejected "Rejected: the request file is not a plain file under 4 KB."; return 0
  fi
  flat="$(LC_ALL=C tr -d ' \t\r\n' <"$mine")"; rm -f "$mine"
  local pair='"[A-Za-z]{1,32}":"[A-Za-z0-9_.:+-]{0,64}"'
  local ok=1
  [[ $flat =~ ^\{$pair(,$pair)*\}$ ]] || ok=0
  if ((ok)); then for k in id target commit requestedAt approvedBy; do
    [[ $(grep -oE "\"$k\":" <<<"${flat//,/$'\n'}" | wc -l) -eq 1 ]] || ok=0
  done; fi
  id="$(jfield id <<<"$flat")" target="$(jfield target <<<"$flat")" commit="$(jfield commit <<<"$flat")"
  at="$(jfield requestedAt <<<"$flat")" by="$(jfield approvedBy <<<"$flat")"
  [[ $id =~ ^[0-9a-fA-F-]{36}$ && $target == staging && $commit =~ ^[0-9a-f]{40}$ && $by =~ ^[A-Za-z0-9_.-]{1,64}$ && $at =~ ^[0-9T:.+Z-]{10,40}$ ]] || ok=0
  if ((!ok)); then staging_done rejected "Rejected: the staging request file does not match the expected format."; return 0; fi
  S_ID=$id S_COMMIT=$commit
  if [[ -s $OUTBOX/staging-history.jsonl ]] && grep -qE "\"id\":[[:space:]]*\"$id\"" "$OUTBOX/staging-history.jsonl"; then
    staging_done rejected "Rejected: this staging request was already handled."; return 0
  fi
  [[ -d $STAGING_DIR/.git || -f $STAGING_DIR/.git ]] || { staging_done failed "The staging folder (STAGING_DIR) is not a git checkout."; return 0; }
  [[ -x $STAGING_DIR/scripts/deploy-staging.sh ]] || { staging_done failed "The staging checkout has no scripts/deploy-staging.sh to run."; return 0; }
  # Only merged work: staging's launcher holds the host's Docker socket, so a commit nobody reviewed must not go there unasked.
  staging_git fetch --quiet origin main || { staging_done rejected "Rejected: git fetch from GitHub failed in the staging checkout."; return 0; }
  if ! staging_git cat-file -e "$commit^{commit}" 2>/dev/null || ! staging_git merge-base --is-ancestor "$commit" origin/main; then
    staging_done rejected "Rejected: ${commit:0:8} is not on main. Staging only takes merged commits, because its launcher holds the host's Docker socket."; return 0
  fi
  # A commit from before the lane existed has no smoke script: it can't be checked, so it isn't deployed.
  if ! staging_git cat-file -e "$commit:scripts/smoke-staging.sh" 2>/dev/null; then
    staging_done rejected "Rejected: ${commit:0:8} is older than the staging lane (it has no scripts/smoke-staging.sh), so it can't be checked. Ask for a newer commit on main."; return 0
  fi
  local last wait
  last="$(cat "$STATE/last-staging" 2>/dev/null || echo 0)"
  wait=$((last + STAGING_RATE_LIMIT_SECONDS - $(date +%s)))
  if ((wait > 0)); then staging_done rejected "Rejected: only one staging deploy every $((STAGING_RATE_LIMIT_SECONDS / 60)) minutes. Try again in $(((wait + 59) / 60)) minute(s)."; return 0; fi
  if ((DRY)); then log "[dry-run] staging checks passed: would run scripts/deploy-staging.sh ${commit:0:8} in the staging folder, then the smoke checks"; return 0; fi

  printf '%s\n' "$(date +%s)" >"$STATE/last-staging"
  rm -f "$STATE/staging-stop-after"
  write_staging_status running "Running: staging ${commit:0:8}"
  log "Running the staging deploy for ${commit:0:8} (request $id)."
  local before="" rc=0 log_from=0
  log_from="$(stat -c %s "$LOG" 2>/dev/null || echo 0)"
  have_docker && before="$(docker ps -q --filter "label=com.docker.compose.project=${SMOKE_PRODUCTION_PROJECT:-boss-man}" 2>/dev/null | sort | paste -sd, - || true)"
  # BOSSMAN_PRODUCTION_DIRS: staging's isolation checks compare against production's folder, wherever it is.
  (cd "$STAGING_DIR" && BOSSMAN_PRODUCTION_DIRS="$REPO" timeout "$STAGING_TIMEOUT_SECONDS" scripts/deploy-staging.sh "$commit") >>"$LOG" 2>&1 || rc=$?
  if ((rc != 0)); then
    S_KV=(smoke=skipped)
    local tail_text
    tail_text="$(staging_log_tail "$log_from")"
    [[ -z $tail_text ]] || S_KV+=("log_tail=$tail_text")
    # BOS-4484: do not leave a half-started failed staging stack holding host memory when auto-stop is on.
    if [[ $STAGING_IDLE_SECONDS == 0 ]]; then
      if staging_stop; then
        S_KV+=(staging_stopped=true)
      else
        log "Warning: could not stop staging stack after failed deploy; will retry on the next tick."
        S_KV+=(staging_stopped=false)
        printf '0\n' >"$STATE/staging-stop-after"
      fi
    elif [[ $STAGING_IDLE_SECONDS != off ]]; then
      printf '%s\n' "$(($(date +%s) + STAGING_IDLE_SECONDS))" >"$STATE/staging-stop-after"
    fi
    staging_done failed "The staging deploy of ${commit:0:8} stopped with an error (exit $rc). The last lines of its log are in the staging record (log_tail); the deployer log on the host has the rest. Staging was not rolled back: scripts/deploy-staging.sh --rollback in the staging folder does that."; return 0
  fi
  # The smoke checks, from the checkout just deployed (merged code, like the deploy script itself).
  local sm="$STAGING_DIR/scripts/smoke-staging.sh" out="" src=0 name res why img="" failed=""
  if [[ -x $sm ]]; then
    if smoke_credentials_ok; then export SMOKE_CREDENTIALS="$D/smoke-credentials"; else unset SMOKE_CREDENTIALS; fi
    out="$(SMOKE_PRODUCTION_BEFORE="$before" timeout 300 "$sm" "$STAGING_DIR" "$commit" 2>>"$LOG")" || src=$?
    while IFS=$'\t' read -r name res why; do
      [[ $name =~ ^[a-z_]{1,32}$ && $res =~ ^(pass|fail|skipped)$ ]] || continue
      S_KV+=("check_$name=$res" "why_$name=${why:0:200}")
      [[ $res != fail ]] || failed+="${failed:+, }$name"
      if [[ $name == runner && $why =~ image\ ([A-Za-z0-9._-]{1,64})$ ]]; then img="${BASH_REMATCH[1]}"; fi
    done <<<"$out"
    if [[ -n $failed ]]; then S_KV=(smoke=failed failed_checks="$failed" "${S_KV[@]}")
    elif ((src != 0)); then S_KV=(smoke=failed failed_checks=smoke-script "${S_KV[@]}")
    else S_KV=(smoke=passed "${S_KV[@]}"); fi
  else
    S_KV=(smoke=skipped)
  fi
  [[ -z $img ]] || S_KV+=(runner_image="$img")
  # BOS-4484: stop staging right after smoke checks (default STAGING_IDLE_SECONDS=0) while staging-status.json is still
  # "running", so host memory is freed before the final status lands and production's runner reconciler never churns.
  if [[ $STAGING_IDLE_SECONDS == 0 ]]; then
    log "Stopping staging stack after smoke checks to free host memory."
    if staging_stop; then
      S_KV+=(staging_stopped=true)
      rm -f "$STATE/staging-stop-after"
      staging_done deployed "Staging tested ${commit:0:8} and stopped to free host memory.${failed:+ Smoke checks failed: $failed.}"
    else
      log "Warning: could not stop staging stack after smoke checks; will retry on the next tick."
      S_KV+=(staging_stopped=false)
      printf '0\n' >"$STATE/staging-stop-after"
      staging_done deployed "Staging runs ${commit:0:8}.${failed:+ Smoke checks failed: $failed.}"
    fi
  elif [[ $STAGING_IDLE_SECONDS != off ]]; then
    printf '%s\n' "$(($(date +%s) + STAGING_IDLE_SECONDS))" >"$STATE/staging-stop-after"
    S_KV+=(staging_stopped=false)
    staging_done deployed "Staging runs ${commit:0:8}.${failed:+ Smoke checks failed: $failed.}"
  else
    rm -f "$STATE/staging-stop-after"
    staging_done deployed "Staging runs ${commit:0:8}.${failed:+ Smoke checks failed: $failed.}"
  fi
}

# BOS-1004: "Create phone login". The server asks (inbox/phone-login.json) for the phone's read-only ntfy user; this
# makes it inside the ntfy container and hands the password back sealed (RSA-OAEP) to a public key that only the
# server's memory holds the private half of. The password is never written anywhere in the clear: not the inbox, the
# outbox, the history, the log or the webhook, and never on a command line (it reaches ntfy through the environment).
# The request is data only. Every field is checked against its own pattern, and the only commands that run inside the
# container are these fixed ones: ntfy user list | user add | user change-pass | access <user> <topic> read-only.
PHONE_USER='phone-read' # the only account this request may make or reset: the server is not trusted to pick another (an owner's admin login would be one reset away)
# BOS-1581: action "setup" makes (or finds) the one account Boss Man itself publishes with, write-only on the topic, and
# one access token for it. Same rules: the user is fixed here, and the token goes back sealed like the password does.
PUBLISH_USER='bossman-publish'
PHONE_SEAL_OPTS=(-pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -pkeyopt rsa_mgf1_md:sha256)
PL_USER=""
phone_result() { # id result message [sealed]: the answer the server polls for. Only the sealed (encrypted) password is ever in it.
  json id="$1" result="$2" message="$3" sealed="${4:-}" at="$(now)" >"$OUTBOX/phone-login.json.tmp"
  chmod 644 "$OUTBOX/phone-login.json.tmp"; mv "$OUTBOX/phone-login.json.tmp" "$OUTBOX/phone-login.json"
  printf '%s %s %s %s\n' "$(now)" "$1" "$2" "${PL_USER:--}" >>"$STATE/phone-login.log" # history: no secret
  cap_file "$STATE/phone-login.log"
  log "Phone login $2 (request $1, user ${PL_USER:--})."
}
ntfy_exec() { # container-id args...: a fixed ntfy command in the container; a NTFY_PASSWORD set by the caller is passed on through the environment
  local cid=$1; shift
  timeout 30 docker exec -e NTFY_PASSWORD "$cid" ntfy "$@" </dev/null 2>&1
}
phone_setup_run() { # id user topic workdir cid: BOS-1581. Make or find the publish user, its write-only access and its token; seal the token.
  local id=$1 user=$2 topic=$3 td=$4 cid=$5 out pw tok made=0
  # Only fixed commands: ntfy user list | user add | access <user> <topic> write-only | token list <user> | token add <user>.
  # Running it again finds all three and adds nothing. The token is only ever in the sealed answer.
  if ! out="$(ntfy_exec "$cid" user list)"; then phone_result "$id" failed "Failed: ntfy could not list its users: $(head -n 1 <<<"$out" | cut -c1-160)"; return 0; fi
  if ! grep -qE "^user $user( |$)" <<<"$out"; then
    # The account needs a password to exist; nobody is ever shown it (Boss Man signs in with the token), so it is thrown away.
    pw="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom 2>/dev/null | head -c 24)" || true
    [[ ${#pw} -eq 24 ]] || { phone_result "$id" failed "Failed: could not make a password."; return 0; }
    out="$(NTFY_PASSWORD="$pw" ntfy_exec "$cid" user add --role=user "$user")" || { phone_result "$id" failed "Failed: ntfy could not add the user: $(head -n 1 <<<"${out//$pw/***}" | cut -c1-160)"; return 0; }
    made=1
  fi
  out="$(ntfy_exec "$cid" access "$user" "$topic" write-only)" || { phone_result "$id" failed "Failed: ntfy refused the write-only access on topic $topic: $(head -n 1 <<<"$out" | cut -c1-160). Press the button again to retry."; return 0; }
  out="$(ntfy_exec "$cid" token list "$user")" || { phone_result "$id" failed "Failed: ntfy could not list the tokens of $user: $(head -n 1 <<<"$out" | cut -c1-160)"; return 0; }
  tok="$(grep -oE 'tk_[a-z0-9]{29}' <<<"$out" | head -n 1 || true)"
  if [[ -z $tok ]]; then
    out="$(ntfy_exec "$cid" token add "$user")" || { phone_result "$id" failed "Failed: ntfy could not make a token for $user: $(head -n 1 <<<"$out" | cut -c1-160)"; return 0; }
    tok="$(grep -oE 'tk_[a-z0-9]{29}' <<<"$out" | head -n 1 || true)"
    made=1
  fi
  [[ $tok =~ ^tk_[a-z0-9]{29}$ ]] || { phone_result "$id" failed "Failed: ntfy answered in a form this deployer did not expect, so no token was read."; return 0; }
  local sealed
  sealed="$(printf '%s' "$tok" | openssl pkeyutl -encrypt -pubin -keyform DER -inkey "$td/pub.der" "${PHONE_SEAL_OPTS[@]}" 2>/dev/null | base64 -w0)" || sealed=""
  [[ $sealed =~ ^[A-Za-z0-9+/]{100,}={0,2}$ ]] || { phone_result "$id" failed "Failed: could not seal the token."; return 0; }
  if ((made)); then phone_result "$id" setup "Made the publish user $user with write-only access to topic $topic and a token." "$sealed"
  else phone_result "$id" setup "The publish user $user, its write-only access to topic $topic and its token were already there. Nothing was changed." "$sealed"; fi
}
phone_login_run() { # file: handle one request; never exits the deployer
  local f=$1 flat k id action user topic pubkey now_s last
  PL_USER=""
  [[ -f $f && ! -L $f && $(stat -c %s "$f") -le 2048 ]] || { log "Phone login request ignored: not a plain file under 2 KB."; return 0; }
  [[ $(LC_ALL=C tr -d '\0' <"$f" | wc -c) -eq $(stat -c %s "$f") ]] || { log "Phone login request ignored: unexpected format."; return 0; }
  flat="$(LC_ALL=C tr -d ' \t\r\n' <"$f")"
  local pair='"[A-Za-z]{1,32}":"[A-Za-z0-9+/=_.:-]{0,1024}"'
  [[ $flat =~ ^\{$pair(,$pair)*\}$ ]] || { log "Phone login request ignored: unexpected format."; return 0; }
  [[ $(tr ',' '\n' <<<"$flat" | wc -l) -eq 5 ]] || { log "Phone login request ignored: unexpected fields."; return 0; }
  for k in id action user topic pubkey; do
    [[ $(grep -oE "\"$k\":" <<<"${flat//,/$'\n'}" | wc -l) -eq 1 ]] || { log "Phone login request ignored: unexpected fields."; return 0; }
  done
  id="$(jfield id <<<"$flat")" action="$(jfield action <<<"$flat")" user="$(jfield user <<<"$flat")"
  topic="$(jfield topic <<<"$flat")" pubkey="$(jfield pubkey <<<"$flat")"
  [[ $id =~ ^[0-9a-fA-F-]{36}$ ]] || { log "Phone login request ignored: bad id."; return 0; }
  if grep -qs " $id " "$STATE/phone-login.log"; then log "Phone login request $id ignored: already handled."; return 0; fi
  PL_USER=$user
  [[ $action =~ ^(create|reset|setup)$ ]] || { PL_USER=-; phone_result "$id" rejected "Rejected: the action must be create, reset or setup."; return 0; }
  if [[ $action == setup ]]; then
    if [[ $user != "$PUBLISH_USER" ]]; then PL_USER=-; phone_result "$id" rejected "Rejected: the ntfy setup can only be made for the user $PUBLISH_USER."; return 0; fi
  elif [[ $user != "$PHONE_USER" ]]; then PL_USER=-; phone_result "$id" rejected "Rejected: a phone login can only be made for the user $PHONE_USER."; return 0; fi
  [[ $topic =~ ^[A-Za-z0-9_-]{1,64}$ ]] || { phone_result "$id" rejected "Rejected: the topic may only have letters, digits, - and _ (1 to 64)."; return 0; }
  [[ $pubkey =~ ^[A-Za-z0-9+/]{100,900}={0,2}$ ]] || { phone_result "$id" rejected "Rejected: the sealing key is not valid."; return 0; }
  now_s="$(date +%s)"; last="$(cat "$STATE/last-phone-login" 2>/dev/null || echo 0)"
  [[ $last =~ ^[0-9]+$ ]] || last=0
  if ((last + 30 > now_s)); then phone_result "$id" rejected "Rejected: one phone login every 30 seconds. Try again in a moment."; return 0; fi
  printf '%s\n' "$now_s" >"$STATE/last-phone-login"
  command -v openssl >/dev/null 2>&1 || { phone_result "$id" failed "Failed: openssl is not installed on the host, which is needed to seal the password."; return 0; }
  have_docker || { phone_result "$id" unavailable "The ntfy add-on is not installed here (this host has no Docker)."; return 0; }
  local td; td="$(umask 077; mktemp -d "$STATE/pl.XXXXXX")" || { phone_result "$id" failed "Failed: could not make a private work folder."; return 0; }
  # The public key must parse as a 2048-bit or larger RSA key before anything in ntfy is touched.
  local keytext bits
  printf '%s' "$pubkey" | base64 -d >"$td/pub.der" 2>/dev/null || true
  keytext="$(openssl pkey -pubin -inform DER -in "$td/pub.der" -noout -text 2>/dev/null)" || keytext=""
  bits="$(sed -n 's/^.*Public-Key: (\([0-9]*\) bit).*$/\1/p' <<<"$keytext" | head -n 1)"
  if ! grep -q '^Modulus' <<<"$keytext" || [[ ! $bits =~ ^[0-9]+$ ]] || ((bits < 2048)); then
    rm -rf "$td"; phone_result "$id" rejected "Rejected: the sealing key is not an RSA key of 2048 bits or more."; return 0
  fi
  local cids ncids cid
  cids="$(timeout 10 docker ps --filter "label=com.docker.compose.service=ntfy" --format '{{.ID}}' 2>/dev/null)" || cids=""
  ncids="$(grep -c . <<<"$cids" || true)"
  if [[ $ncids != 1 ]]; then
    rm -rf "$td"
    if [[ $ncids == 0 ]]; then phone_result "$id" unavailable "The ntfy add-on is not set up or not running on this host."
    else phone_result "$id" failed "Failed: more than one running container is labelled as ntfy, so it is not clear which to change."; fi
    return 0
  fi
  cid="$cids"
  [[ $cid =~ ^[0-9a-f]{12,64}$ ]] || { rm -rf "$td"; phone_result "$id" failed "Failed: docker named the ntfy container in a form that was not expected."; return 0; }
  if [[ $action == setup ]]; then phone_setup_run "$id" "$user" "$topic" "$td" "$cid"; rm -rf "$td"; return 0; fi
  # The password is made and sealed before anything changes, so a failure here leaves ntfy as it was.
  local pw sealed out exists=0
  pw="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom 2>/dev/null | head -c 24)" || true
  if [[ ${#pw} -ne 24 ]]; then rm -rf "$td"; phone_result "$id" failed "Failed: could not make a password."; return 0; fi
  sealed="$(printf '%s' "$pw" | openssl pkeyutl -encrypt -pubin -keyform DER -inkey "$td/pub.der" "${PHONE_SEAL_OPTS[@]}" 2>/dev/null | base64 -w0)" || sealed=""
  rm -rf "$td"
  [[ $sealed =~ ^[A-Za-z0-9+/]{100,}={0,2}$ ]] || { phone_result "$id" failed "Failed: could not seal the password."; return 0; }
  if ! out="$(ntfy_exec "$cid" user list)"; then phone_result "$id" failed "Failed: ntfy could not list its users: $(head -n 1 <<<"${out//$pw/***}" | cut -c1-160)"; return 0; fi
  grep -qE "^user $user( |$)" <<<"$out" && exists=1
  if [[ $action == create && $exists == 1 ]]; then phone_result "$id" exists "The user $user already exists. Reset its password to get a new one."; return 0; fi
  if [[ $action == reset && $exists == 0 ]]; then phone_result "$id" missing "The user $user does not exist yet. Create it first."; return 0; fi
  if [[ $action == create ]]; then
    out="$(NTFY_PASSWORD="$pw" ntfy_exec "$cid" user add --role=user "$user")" || { phone_result "$id" failed "Failed: ntfy could not add the user: $(head -n 1 <<<"${out//$pw/***}" | cut -c1-160)"; return 0; }
  else
    out="$(NTFY_PASSWORD="$pw" ntfy_exec "$cid" user change-pass "$user")" || { phone_result "$id" failed "Failed: ntfy could not change the password: $(head -n 1 <<<"${out//$pw/***}" | cut -c1-160)"; return 0; }
  fi
  # Always (re)applied: a repeat fixes drift. Read-only on this one topic, never more.
  out="$(ntfy_exec "$cid" access "$user" "$topic" read-only)" || { phone_result "$id" failed "Failed: the user $user was set up but ntfy refused its read-only access: $(head -n 1 <<<"$out" | cut -c1-160). Use Reset password to try again."; return 0; }
  if [[ $action == create ]]; then phone_result "$id" created "Created the read-only user $user for topic $topic." "$sealed"
  else phone_result "$id" reset "Changed the password of $user and re-applied read-only access to topic $topic." "$sealed"; fi
}
handle_phone_login() {
  local req="$INBOX/phone-login.json"
  [[ -e $req || -L $req ]] || return 0
  if ((DRY)); then log "[dry-run] a phone-login request is waiting; a real tick would handle it"; return 0; fi
  local mine="$STATE/phone-login.$$.json"
  mv -T "$req" "$mine" 2>/dev/null || return 0
  phone_login_run "$mine" || true
  rm -f "$mine"
}

main() {
  local req="$INBOX/request.json"
  # BOS-4053: once a day, prune old rebuild-* dumps and enforce the backup byte ceiling before the host report reads them.
  daily_prune_backups
  # What this host says about itself (BOS-427), refreshed every tick, so an owner card's steps can be
  # checked against the real folders before they reach the owner. BOS-2890: the report itself is
  # scripts/host-report.sh, which runs without root; this hands it the settings and log. A failure here
  # (or a checkout that has no reporter yet) never stops a deploy.
  write_host_facts || log "This tick went on without a fresh This host report."
  if ((!ROLLBACK && !ACK)); then tighten_backup_modes || true; fi
  # Free memory against what an update needs (BOS-420), and whether a waiting request is held for it. A failure
  # here never stops a deploy: with no numbers, nothing is held.
  if ((!ROLLBACK)); then
    { read_memory && need_memory; } || true
    if [[ -e $req || -L $req ]] && held_for_memory "$req"; then HOLDING="low memory"; else ((DRY)) || rm -f "$STATE/holding"; fi
    write_headroom || true
  fi
  if ((ROLLBACK)); then
    bluegreen_enabled || { echo "ERROR: this install does not use blue/green; use scripts/deploy.sh --rollback." >&2; exit 1; }
    local rrc=0
    REQ_ID="rollback-$(date +%s)" TARGET=server STARTED="$(now)" FROM="$(g rev-parse HEAD)" COMMIT="$FROM"
    do_rollback_bluegreen || rrc=$?
    ((!DRY)) || exit "$rrc"
    COMMIT="$(g rev-parse HEAD)"
    log "${BG_RESULT:-failed}: ${BG_MSG:-Rollback stopped with an error.}"
    write_status "${BG_RESULT:-failed}" "${BG_MSG:-Rollback stopped with an error. See $LOG on the host.}" "$BG_BACKUP"
    post_webhook "${BG_RESULT:-failed}" "${BG_MSG:-Rollback failed.}"
    exit "$rrc"
  fi
  if ((ACK)); then
    bluegreen_enabled || { echo "ERROR: this install does not use blue/green." >&2; exit 1; }
    ((!DRY)) || { echo "[dry-run] --ack-health would record every container as it is now and re-run the checklist."; exit 0; }
    local ap=stopped
    [[ -f $STATE/soak && ! -L $STATE/soak ]] && ap=standby
    take_baseline; rm -f "$STATE/last-health-alert" "$STATE/planned-db"
    local head sf="$OUTBOX/status.json" st=""
    head="$(g rev-parse HEAD)"
    if stack_check "$head" "$SOAK_CHECK_SECONDS" ack "$ap"; then
      # The ack must clear what it was asked to clear (BOS-794): the "partial" page health_degraded left in the status
      # file keeps the server saying "degraded" until another result replaces it. Only that page is replaced, and with
      # nothing_new, not deployed: deployed would start a new standby window and runner hold on the server for a swap that never ran.
      [[ -f $sf && ! -L $sf ]] && st="$(cat "$sf")"
      if [[ $(jfield result <<<"$st") == partial && $(jfield target <<<"$st") == server ]]; then
        REQ_ID="ack-$(date +%s)" TARGET=server STARTED="$(now)" FROM="$head" COMMIT="$head"
        finish nothing_new "Health accepted on the host: the whole-stack check passes at ${head:0:8}, so the earlier warning is cleared. Nothing was deployed or changed."
      fi
      log "Health accepted: baseline renewed; the checklist passes."; exit 0
    fi
    log "Baseline renewed, but the checklist still fails: $VERIFY_WHY"; exit 1
  fi
  handle_phone_login
  recover_interrupted
  recover_staging_interrupted
  if bluegreen_enabled; then soak_tick; fi
  if [[ ! -e $req && ! -L $req ]]; then staging_tick || log "The staging lane stopped with an error; production is unaffected."; refresh_available; exit 0; fi
  # The floor: left in the inbox, so the next minute looks again.
  [[ -z $HOLDING ]] || exit 0

  # Take the file by renaming it: the server can then no longer change it, and a symlink is
  # moved as a symlink rather than followed.
  local mine="$STATE/request.$$.json"
  if ((DRY)); then cp -P "$req" "$mine"; else mv -T "$req" "$mine"; fi
  MINE=$mine
  STARTED="$(now)"; FROM="$(g rev-parse HEAD 2>/dev/null || true)"

  [[ -f $mine && ! -L $mine && $(stat -c %s "$mine") -le 4096 ]] || refuse_request "the request file is not a plain file under 4 KB"
  # The request is untrusted: it must be one flat object whose five fields are plain strings of safe characters.
  # Whitespace is dropped first, so the shape check below is one strict pattern; nothing is evaluated or sourced.
  local k flat id target commit at by
  # BOS-2213: each refusal below names which check failed (a fixed word, never the request's own text), so the host
  # log shows whether the file was empty, damaged or had a bad id or commit. BOS-3773: the status the page shows says
  # only that the request was damaged (refuse_request); the check that failed is in the host log. No check is looser than before.
  local fmt="the request file does not match the expected format"
  [[ $(LC_ALL=C tr -d '\0' <"$mine" | wc -c) -eq $(stat -c %s "$mine") ]] || refuse_request "$fmt (it holds a NUL byte)"
  flat="$(LC_ALL=C tr -d ' \t\r\n' <"$mine")"
  local pair='"[A-Za-z]{1,32}":"[A-Za-z0-9_.:+-]{0,64}"'
  [[ -n $flat ]] || refuse_request "$fmt (the file is empty)"
  [[ $flat =~ ^\{$pair(,$pair)*\}$ ]] || refuse_request "$fmt (it is not one flat object of short plain strings)"
  for k in id target commit requestedAt approvedBy; do
    [[ $(grep -oE "\"$k\":" <<<"${flat//,/$'\n'}" | wc -l) -eq 1 ]] || refuse_request "$fmt (the field $k is missing or repeated)"
  done
  id="$(jfield id <<<"$flat")" target="$(jfield target <<<"$flat")" commit="$(jfield commit <<<"$flat")"
  at="$(jfield requestedAt <<<"$flat")" by="$(jfield approvedBy <<<"$flat")"
  [[ $id =~ ^[0-9a-fA-F-]{36}$ ]] || refuse_request "$fmt (the id is not a 36-character id)"
  [[ $target =~ ^(server|runner|restart)$ ]] || refuse_request "$fmt (the target is not server, runner or restart)"
  [[ $commit =~ ^[0-9a-f]{40}$ ]] || refuse_request "$fmt (the commit is not one 40-character hash)"
  [[ $by =~ ^[A-Za-z0-9_.-]{1,64}$ ]] || refuse_request "$fmt (approvedBy is not a plain name)"
  [[ $at =~ ^[0-9T:.+Z-]{10,40}$ ]] || refuse_request "$fmt (requestedAt is not a timestamp)"
  REQ_ID=$id TARGET=$target COMMIT=$commit

  # Accept both spacings: history lines written by older versions may be compact.
  # BOS-5101: a refused replay is a refusal, not a real run: it goes to its own replayed.json and never overwrites the last result or a rate-limit refusal.
  if [[ -s $OUTBOX/history.jsonl ]] && grep -qE "\"id\":[[:space:]]*\"$REQ_ID\"" "$OUTBOX/history.jsonl"; then
    REPLAYED=1
    REQ_KV=(replayed="true")
    finish rejected "Rejected: this request was already handled."
  fi

  local head tip last wait problem
  head="$FROM"
  [[ -n $head ]] || finish failed "The checkout at $REPO is not a git repository."
  if [[ $TARGET == server ]]; then
    tip="$(remote_tip)"
    [[ -n $tip ]] || finish rejected "Rejected: GitHub could not be reached, so nothing changed. Try again in a few minutes."
    # BOS-753: main moved on after the offer was written (a merge between the card and the press, or before this
    # tick). The approval still stands: it deploys the newest checked commit on main, never one off main.
    if [[ $COMMIT != "$tip" ]]; then
      local approved=$COMMIT
      g fetch --quiet origin main || finish rejected "Rejected: GitHub could not be reached, so nothing changed. Try again in a few minutes."
      if ! g cat-file -e "$COMMIT^{commit}" 2>/dev/null || ! g merge-base --is-ancestor "$COMMIT" "$tip"; then
        # Main was rewritten under the offer: drop it, so the next minute writes one for the real tip.
        rm -f "$OUTBOX/available.json"
        finish rejected "Rejected: ${COMMIT:0:8} is not on main any more (main is at ${tip:0:8}), so it can't be deployed. A new update question for main follows within a few minutes."
      fi
      pick_newest_checked "$head" "$COMMIT" "$tip"
      REQ_KV=(requested_commit="$approved")
      # The offer no longer says what goes out: the next minute writes a fresh one.
      rm -f "$OUTBOX/available.json"
    fi
  elif [[ $TARGET == restart ]]; then
    # A restart only ever runs what is checked out: never a fetch, a merge or a move of the checkout (BOS-647).
    [[ $COMMIT == "$head" ]] || finish rejected "Rejected: nothing was restarted. The version running changed since you asked (it is ${head:0:8} now, the request named ${COMMIT:0:8}), so an update probably ran in between. If the server still needs it, press Restart the server again."
    # The old colour soaking as a standby is the automatic switch-back for the last update; a restart would rebuild it.
    if bluegreen_enabled && [[ -e $STATE/soak || -L $STATE/soak ]]; then
      finish rejected "Rejected: nothing was restarted. The last update is still in its $((SOAK_SECONDS / 60))-minute trial, and a restart now would replace the copy it switches back to. Try again when the trial is over."
    fi
  else
    # Runners are built from what is checked out, which is what the server deploy put there.
    # BOS-947: the server may have moved past the card's commit (a newer checked commit was deployed). When the card's
    # commit is part of what the server runs now, build from the running version: it has everything the card asked for.
    if [[ $COMMIT != "$head" ]]; then
      if g cat-file -e "$COMMIT^{commit}" 2>/dev/null && g merge-base --is-ancestor "$COMMIT" "$head"; then
        REQ_KV=(requested_commit="$COMMIT")
        ASKED_SHORT=${COMMIT:0:8}
        COMMIT=$head
      else
        finish rejected "The runners were not updated. They can only be rebuilt from the version the server runs, which is ${head:0:8}, and the update you approved (${COMMIT:0:8}) is not part of it (the server was probably switched back, or its update is still running). Nothing is broken. Open Settings → Server and runner → Updates and press Build and update runners there: it builds from the version the server runs now."
      fi
    fi
  fi

  # A restart shares the server's limit, so it can't come right on top of an update (or another restart).
  local slot=$TARGET
  [[ $TARGET != restart ]] || slot=server
  last="$(cat "$STATE/last-$slot" 2>/dev/null || echo 0)"
  wait=$((last + RATE_LIMIT_SECONDS - $(date +%s)))
  if ((wait > 0)); then
    REFUSAL=1
    [[ $TARGET != restart ]] || finish rejected "Rejected: nothing was restarted. The server was updated or restarted less than $((RATE_LIMIT_SECONDS / 60)) minutes ago. Try again in $(((wait + 59) / 60)) minute(s)."
    finish rejected "Rejected: only one $TARGET deploy every $((RATE_LIMIT_SECONDS / 60)) minutes. Try again in $(((wait + 59) / 60)) minute(s)."
  fi

  if [[ $TARGET == server ]]; then
    [[ $head != "$COMMIT" ]] || finish nothing_new "Nothing new: ${head:0:8} is already deployed."
    g fetch --quiet origin main || finish rejected "Rejected: GitHub could not be reached, so nothing changed. Try again in a few minutes."
    g cat-file -e "$COMMIT^{commit}" 2>/dev/null || finish rejected "Rejected: the update ${COMMIT:0:8} could not be found on this host after fetching, so nothing changed. Try again in a few minutes."
    g merge-base --is-ancestor "$head" "$COMMIT" || finish rejected "Rejected: the update ${COMMIT:0:8} doesn't build on the version running now (${head:0:8}), so it was refused and nothing changed. If a newer update is ready, Boss Man asks about it within a few minutes."
    if needs_hand "$head" "$COMMIT"; then
      local infra
      infra="$(head -5 <<<"$HAND_FILES" | paste -sd, - || true)"
      log "This update needs the host by hand: files ${infra:-none listed}${HAND_REASON:+; $HAND_REASON}."
      finish rejected "Rejected: this update changes the files that run Boss Man itself${HAND_REASON:+ ($HAND_REASON)}, so it can't go in by the button. Apply it by hand. Steps for whoever looks after the host:"$'\n'"1. Open a shell in $REPO."$'\n'"2. Run: scripts/deploy.sh"
    fi
    # Whether the runners need rebuilding for what really goes out (BOS-753): the card only knew its own range.
    if ((${#REQ_KV[@]})); then
      local rp
      rp="$(g diff --name-only "$head" "$COMMIT" | grep -E "$RUNNER_PATHS" || true)"
      if [[ -n $rp ]]; then REQ_KV+=(runner_changed=true); else REQ_KV+=(runner_changed=false); fi
    fi
  fi

  if ((DRY)); then
    if [[ $TARGET != runner ]]; then problem="$(readable_problem "$REPO")"; [[ -z $problem ]] || log "[dry-run] the real run would stop: $problem"; fi
    log "[dry-run] checks passed: would run: $(if [[ $TARGET == runner ]]; then echo "scripts/update-runner.sh"; elif [[ $TARGET == restart ]] && bluegreen_enabled; then echo "a blue/green restart (fresh copy) at ${COMMIT:0:8}"; elif [[ $TARGET == restart ]]; then echo "scripts/deploy.sh --yes --no-runner --force --commit ${COMMIT:0:8}"; elif bluegreen_enabled; then echo "a blue/green swap to ${COMMIT:0:8}"; else echo "scripts/deploy.sh --yes --no-runner --commit ${COMMIT:0:8}"; fi)"
    exit 0
  fi

  printf '%s\n' "$(date +%s)" >"$STATE/last-$slot"
  if [[ -f $LOG && $(stat -c %s "$LOG") -gt 1000000 ]]; then tail -n 2000 "$LOG" >"$LOG.tmp" && mv "$LOG.tmp" "$LOG"; fi
  case $TARGET in
    server) write_status running "Updating the server to ${COMMIT:0:8}..." ;;
    restart) write_status running "Restarting the server at ${COMMIT:0:8}..." ;;
    *) write_status running "Updating the runners to ${COMMIT:0:8}..." ;;
  esac
  log "Running the $TARGET action for ${COMMIT:0:8} (request $REQ_ID)."
  local rc=0 result msg
  [[ $TARGET != restart ]] || RESTART=1
  if [[ $TARGET != runner ]] && bluegreen_enabled; then
    do_deploy_bluegreen >>"$LOG" 2>&1 || rc=$?
    # A good swap keeps measuring through the standby window (soak_tick); anything else ends here.
    # BOS-1588: a good swap also refreshes this deployer's own copy (it takes effect on the next run); a failure only warns.
    if [[ $BG_RESULT == deployed && -x $REPO/scripts/install-deployer.sh ]]; then BOSSMAN_DEPLOYER="$D" "$REPO/scripts/install-deployer.sh" --commit "$COMMIT" >>"$LOG" 2>&1 || log "Warning: the deployer copy was not refreshed."; fi
    # BOS-3773: a swap that stopped with no message of its own says so in plain words; the exit code goes to the host log.
    [[ $BG_RESULT == deployed ]] || { mem_report; ((rc == 0)) || log "The $(target_words) stopped with exit code $rc."; BG_MSG="${BG_MSG:-The $(target_words) stopped with an error.} The details are in the host's update log ($LOG)."; }
    finish "${BG_RESULT:-failed}" "$BG_MSG" "$BG_BACKUP"
  fi
  case $TARGET in
    server) mem_start before-build; do_deploy_server >>"$LOG" 2>&1 || rc=$?; mem_sample after-deploy; mem_report ;;
    restart) mem_start before-build; do_restart_server >>"$LOG" 2>&1 || rc=$?; mem_sample after-deploy; mem_report ;;
    *) do_update_runner >>"$LOG" 2>&1 || rc=$? ;;
  esac
  if [[ $TARGET != runner ]]; then
    result="$(deploy_status_field result)"; msg="$(deploy_status_field message)"
    [[ $(deploy_status_field to_commit) == "$COMMIT" ]] || { result=""; msg=""; }
  else
    result=""; msg=""
  fi
  if ((rc == 0)); then
    [[ $result == nothing_new ]] || result=deployed
    # BOS-2884: a single-server deploy swaps the deployer's own copy here too (deploy.sh does the same; the second call finds it current).
    if [[ $TARGET == server && $result == deployed && -x $REPO/scripts/install-deployer.sh ]]; then BOSSMAN_DEPLOYER="$D" "$REPO/scripts/install-deployer.sh" --commit "$COMMIT" >>"$LOG" 2>&1 || log "Warning: the deployer copy was not refreshed."; fi
    if [[ $TARGET == restart ]]; then msg="Restarted at ${COMMIT:0:8}: the server was rebuilt from what is checked out and is healthy again."
    elif [[ $TARGET == server ]]; then msg="Deployed ${head:0:8} to ${COMMIT:0:8}."; else msg="New runner image ready (commit ${COMMIT:0:8}${REQ_KV[0]:+, built from the version the server runs now; the update you approved (${ASKED_SHORT}) is part of it}); Boss Man is waiting for runs to finish, then swaps the runners and reports the result."; fi
  else
    case $result in partial | rolled_back) ;; *) result=failed ;; esac
    log "The $TARGET action stopped with exit code $rc."
    msg="${msg:-The $(target_words) stopped with an error.} The details are in the host's update log ($LOG)."
    # BOS-3022: a root-run script other than this one runs from the checkout and has no automatic way back (docs/09). When the
    # failed range changed one, name it and the one command that puts the checkout back on the version that was running.
    if [[ $TARGET != runner && $head =~ ^[0-9a-f]{7,64}$ ]]; then
      local rs
      rs="$(g diff --name-only "$head" "$COMMIT" 2>/dev/null | grep -E "$ROOT_RE" | grep -vx 'scripts/host-deployer.sh' | sed 's|^scripts/||' | paste -sd, - | sed 's/,/, /g')" || rs=""
      [[ -z $rs ]] || { log "The failed range changed these host scripts: ${rs}."; msg+=" This update also changed the host's own scripts, which can't go back by themselves. If they are the cause, put them back by running: cd $REPO && git reset --hard $head"; }
    fi
  fi
  finish "$result" "$msg" "$(deploy_status_field backup)"
}

# ---------------------------------------------------------------------------------------------------
# Always-on out-of-band watchman (DR-020 Part H): runs every 1-minute tick BEFORE $D/lock inside its
# own root-only mode-600 $D/watch.lock subshell, so a long or hung deploy never silences outage
# detection or phone alerting. Probes /api/ready outside Docker first, captures pre-recovery evidence
# (strictly under 512 KiB across 2 rotated files), performs bounded recovery while respecting deploys,
# soak trials, database health and Docker health, and alerts via NTFY_ALERT_URL / cached local ntfy
# bridge IP (surviving a wedged dockerd) / WEBHOOK_URL with zero secrets in argv, logs, or outbox.
# ---------------------------------------------------------------------------------------------------
WATCH_STATE_FILE="$STATE/watch-state"
WATCH_NTFY_FILE="$STATE/watch-ntfy"
WATCH_RESTARTS_FILE="$STATE/watch-restarts"
WATCH_EVIDENCE_FILE="$STATE/watch-evidence.log"
WATCH_EVIDENCE_PREV="$STATE/watch-evidence.prev.log"
WATCH_MAINT_FILE="$STATE/watch-maintenance"
WATCH_MAINT_DEPLOY_FILE="$STATE/watch-maintenance.deploy"

watch_compose() { (cd "$REPO" && BOSSMAN_DEPLOYER="$D" timeout 10 docker compose "$@"); }
watch_compose_timeout() { local secs=$1; shift; (cd "$REPO" && BOSSMAN_DEPLOYER="$D" timeout -k 10 "$secs" docker compose "$@"); }

watch_redact() {
  sed -E 's/(authorization[=: ]+)(bearer|basic)[ ]+[^ ]+/\1[redacted]/Ig; s/(bearer[ ]+)[^ ]+/\1[redacted]/Ig; s/((token|secret|password|passwd|api[_-]?key|authorization|bearer|credential)[A-Za-z0-9_-]*[=: ]+)[^ ]+/\1[redacted]/Ig; s/(tk_[a-z0-9]{29}|ghp_|github_pat_|sk-|xox[bp]-)[A-Za-z0-9_-]*/[redacted]/g; s#(https?://)[^/@ ]+@#\1[redacted]@#g'
}

watch_ready_url() {
  local bind port
  bind="${BOSSMAN_BIND:-$(env_file_value BOSSMAN_BIND)}"
  bind="${bind//[\"\'[:space:]]/}"
  case $bind in "" | 0.0.0.0 | "*" | "::" | "[::]") bind=127.0.0.1 ;; esac
  if [[ $bind == *:* && $bind != \[*\] ]]; then bind="[$bind]"; fi
  [[ $bind =~ ^[A-Za-z0-9._:\[\]-]{1,255}$ ]] || bind=127.0.0.1
  port="${BOSSMAN_HOST_PORT:-$(env_file_value BOSSMAN_HOST_PORT)}"
  port="${port//[\"\'[:space:]]/}"
  if [[ ! $port =~ ^[0-9]{1,5}$ ]] || ((10#$port < 1 || 10#$port > 65535)); then port=3100; else port=$((10#$port)); fi
  printf 'http://%s:%s/api/ready' "$bind" "$port"
}

WATCH_HELD=0
WATCH_HELD_WORDS="This copy was moved away and is held on purpose: the watch does not restart it, send alerts or ping the heartbeat until the mark is cleared."

# A moved-away copy (BOS-4041): standby with a reason. Standby with a null, missing or empty one is still a failure.
watch_body_held() { # body
  local flat
  flat="$(LC_ALL=C tr -d '\n\r' <<<"$1")"
  [[ $flat == \{*\} && $(jfield ok <<<"$flat") == True && $(jfield role <<<"$flat") == standby ]] || return 1
  # The reason may hold escaped quotes, which jfield does not read.
  LC_ALL=C grep -qE '"standbyReason"[[:space:]]*:[[:space:]]*"([^"\\]|\\.)+"' <<<"$flat"
}

watch_check_ready_body() { # body: sets WATCH_PROBE_WHY and WATCH_HELD; 0 if healthy leader
  local body=$1 ok role
  ok="$(jfield ok <<<"$body")"
  role="$(jfield role <<<"$body")"
  if watch_body_held "$body"; then
    WATCH_HELD=1 WATCH_PROBE_WHY="this copy was moved away and is held on purpose"
    return 1
  fi
  if bluegreen_enabled; then
    if [[ $ok == True && $role == leader ]]; then return 0; fi
    if [[ $ok == True && $role == standby ]]; then WATCH_PROBE_WHY="server answered in standby mode instead of leader"; return 1; fi
    WATCH_PROBE_WHY="ready endpoint returned ok=${ok:-empty} role=${role:-unknown}"
    return 1
  else
    if [[ $ok == True && ($role == single || $role == leader) ]]; then return 0; fi
    if [[ $ok == True && $role == standby ]]; then WATCH_PROBE_WHY="server answered in standby mode instead of leader"; return 1; fi
    WATCH_PROBE_WHY="ready endpoint returned ok=${ok:-empty} role=${role:-unknown}"
    return 1
  fi
}

watch_probe() { # Docker-free host probe first; Docker exec fallback only if host port unreachable and Docker responds
  WATCH_PROBE_WHY="" WATCH_HELD=0
  local url out code body
  url="$(watch_ready_url)"
  out="$(curl -sS --max-time 5 -w '\n%{http_code}' "$url" 2>/dev/null)" || true
  code="${out##*$'\n'}"
  if [[ $out == *$'\n'* ]]; then body="${out%$'\n'*}"; else body=""; fi
  if [[ $code == 200 ]]; then
    watch_check_ready_body "$body"
    return $?
  fi
  if [[ $code =~ ^[45][0-9][0-9]$ ]]; then
    WATCH_PROBE_WHY="HTTP $code from /api/ready"
    return 1
  fi
  # Host port not published/reachable (curl code 000): fall back to Docker exec only if Docker answers.
  if have_docker && timeout 10 docker info >/dev/null 2>&1; then
    if bluegreen_enabled; then
      body="$(watch_compose exec -T proxy wget -q -T 5 -O - http://127.0.0.1:3100/api/ready 2>/dev/null || true)"
    else
      body="$(watch_compose exec -T server node -e "fetch('http://127.0.0.1:3100/api/ready').then(async r=>{console.log(await r.text());process.exit(r.ok?0:1)}).catch(()=>process.exit(1))" 2>/dev/null || true)"
    fi
    if [[ -n $body ]]; then
      watch_check_ready_body "$body"
      return $?
    fi
  fi
  WATCH_PROBE_WHY="no response from /api/ready"
  return 1
}

watch_deploy_lock_held() {
  (
    _u="$(umask)"; umask 077
    exec 9>"$D/lock" 2>/dev/null || exit 1
    umask "$_u"
    chmod 600 "$D/lock" 2>/dev/null || true
    ! flock -n 9
  )
}

watch_cstate() { # service: timeout-bounded cstate
  local id
  id="$(watch_compose ps -aq "$1" 2>/dev/null | head -n 1 || true)"
  [[ $id =~ ^[0-9a-zA-Z]{4,64}$ ]] || { echo none; return 0; }
  timeout 10 docker inspect -f '{{.Id}} {{.State.StartedAt}} {{.RestartCount}} {{.State.OOMKilled}} {{.State.Running}} {{.State.ExitCode}}' "$id" 2>/dev/null || echo none
}

watch_service_role() { # service: timeout-bounded probe of a server container; "held" for a moved-away copy
  local body
  body="$(watch_compose exec -T "$1" node -e "fetch('http://127.0.0.1:3100/api/ready').then(async r=>{console.log(await r.text());process.exit(r.ok?0:1)}).catch(()=>process.exit(1))" 2>/dev/null || true)"
  [[ -n $body ]] || return 0
  if watch_body_held "$body"; then echo held; return 0; fi
  jfield role <<<"$body"
}

watch_colour_role() { watch_service_role "server-$1"; } # colour

watch_live_server_held() {
  local live
  if ! bluegreen_enabled; then
    [[ $(watch_service_role server) == held ]]
    return
  fi
  live="$(live_colour 2>/dev/null || true)"
  [[ -n $live && $(watch_colour_role "$live") == held ]]
}

watch_db_healthy() {
  local id st run health
  id="$(watch_compose ps -aq db 2>/dev/null | head -n 1 || true)"
  [[ $id =~ ^[0-9a-zA-Z]{4,64}$ ]] || return 1
  # shellcheck disable=SC2016 # Go template
  st="$(timeout 10 docker inspect -f '{{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id" 2>/dev/null || true)"
  read -r run health <<<"$st"
  [[ $run == true && $health != unhealthy ]]
}

watch_ntfy_read_cache() { # populates WN_CID WN_IP WN_TOPIC WN_TOKEN; returns 0 if usable
  WN_CID="" WN_IP="" WN_TOPIC="" WN_TOKEN=""
  [[ -f $WATCH_NTFY_FILE && ! -L $WATCH_NTFY_FILE ]] || return 1
  [[ $(stat -c %u "$WATCH_NTFY_FILE" 2>/dev/null) == "$(id -u)" && $(stat -c %a "$WATCH_NTFY_FILE" 2>/dev/null) =~ ^[0-7]00$ ]] || return 1
  local k v
  while IFS='=' read -r k v; do
    case $k in
      cid) WN_CID=$v ;;
      ip) WN_IP=$v ;;
      topic) WN_TOPIC=$v ;;
      token) WN_TOKEN=$v ;;
    esac
  done <"$WATCH_NTFY_FILE"
  [[ $WN_CID =~ ^[0-9a-f]{12,64}$ ]] || WN_CID=""
  if [[ -n $WN_IP && ! $WN_IP =~ ^[0-9a-fA-F.:]{3,45}$ ]]; then WN_IP=""; fi
  [[ $WN_TOPIC =~ ^[A-Za-z0-9_-]{1,64}$ && $WN_TOKEN =~ ^tk_[a-z0-9]{29}$ ]]
}

watch_ntfy_refresh() { # [force=0|1]: cache local ntfy bridge IP, topic and token when cid changes (or forced after a failed send)
  local force=${1:-0}
  if [[ $WATCH_NTFY != auto ]]; then
    ((DRY)) || rm -f "$WATCH_NTFY_FILE" 2>/dev/null || true
    return 0
  fi
  ((!DRY)) || return 0
  have_docker || return 0
  local cids ncids cid ips ip ulist topic tlist tok in_pub=0 line
  cids="$(timeout 10 docker ps --filter "label=com.docker.compose.service=ntfy" --format '{{.ID}}' 2>/dev/null || true)"
  ncids="$(grep -c . <<<"$cids" || true)"
  [[ $ncids == 1 ]] || return 0
  cid="${cids%%$'\n'*}"
  [[ $cid =~ ^[0-9a-f]{12,64}$ ]] || return 0
  if ((!force)) && watch_ntfy_read_cache && [[ $WN_CID == "$cid" ]]; then return 0; fi
  # shellcheck disable=SC2016 # Go template
  ips="$(timeout 10 docker inspect -f '{{range .NetworkSettings.Networks}}{{if .IPAddress}}{{.IPAddress}} {{end}}{{end}}' "$cid" 2>/dev/null || true)"
  ip=""
  for line in $ips; do
    if [[ $line =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then ip="$line"; break; fi
  done
  if [[ -z $ip ]]; then
    for line in $ips; do
      if [[ $line =~ ^[0-9a-fA-F:]+$ ]]; then ip="$line"; break; fi
    done
  fi
  ulist="$(timeout 10 docker exec "$cid" ntfy user list </dev/null 2>/dev/null || true)"
  topic=""
  while IFS= read -r line; do
    if [[ $line =~ ^user\ +([^[:space:]]+) ]]; then
      if [[ ${BASH_REMATCH[1]} == "$PUBLISH_USER" ]]; then in_pub=1; else in_pub=0; fi
      continue
    fi
    if ((in_pub)) && [[ $line =~ (write-only|read-write)[[:space:]]+access[[:space:]]+to[[:space:]]+topic[[:space:]]+([A-Za-z0-9_-]{1,64}) ]]; then
      topic="${BASH_REMATCH[2]}"
      break
    fi
  done <<<"$ulist"
  [[ $topic =~ ^[A-Za-z0-9_-]{1,64}$ ]] || return 0
  tlist="$(timeout 10 docker exec "$cid" ntfy token list "$PUBLISH_USER" </dev/null 2>/dev/null || true)"
  tok="$(grep -oE 'tk_[a-z0-9]{29}' <<<"$tlist" | head -n 1 || true)"
  [[ $tok =~ ^tk_[a-z0-9]{29}$ ]] || return 0
  (
    umask 077
    printf 'cid=%s\nip=%s\ntopic=%s\ntoken=%s\n' "$cid" "$ip" "$topic" "$tok" >"$WATCH_NTFY_FILE.tmp"
    chmod 600 "$WATCH_NTFY_FILE.tmp"
    mv -f "$WATCH_NTFY_FILE.tmp" "$WATCH_NTFY_FILE"
  ) 2>/dev/null || true
}

watch_alert_channel() {
  if [[ -n $NTFY_ALERT_URL ]]; then echo "ntfy_url"
  elif [[ $WATCH_NTFY == auto ]] && watch_ntfy_read_cache; then echo "ntfy_local"
  elif [[ -n $WEBHOOK_URL ]]; then echo "webhook"
  else echo "none"; fi
}

watch_curl_ntfy() { # url token title priority tags body
  local url=$1 token=$2 title=$3 priority=$4 tags=$5 body=$6
  printf '%s' "$body" | curl -fsS --max-time 10 -X POST \
    -H "Title: $title" \
    -H "Priority: $priority" \
    -H "Tags: $tags" \
    --data-binary @- \
    -K <(
      printf 'url = "%s"\n' "$url"
      [[ -z $token ]] || printf 'header = "Authorization: Bearer %s"\n' "$token"
    ) >/dev/null 2>&1
}

watch_send_alert() { # kind(watch_down|watch_recovered|watch_deploy_stuck) title priority tags body
  local kind=$1 title=$2 priority=$3 tags=$4 body=$5 sent=0 target_url ip_host exec_cid cids
  if ((DRY)); then log "[dry-run] watch would send $kind alert: $title"; return 0; fi
  # Tier 1: explicit NTFY_ALERT_URL (secret passed via curl -K, never argv or logs).
  if [[ -n $NTFY_ALERT_URL ]]; then
    if [[ -n $NTFY_ALERT_TOPIC ]]; then target_url="${NTFY_ALERT_URL%/}/$NTFY_ALERT_TOPIC"; else target_url="$NTFY_ALERT_URL"; fi
    if watch_curl_ntfy "$target_url" "$NTFY_ALERT_TOKEN" "$title" "$priority" "$tags" "$body"; then
      sent=1
    else
      log "Watch alert via NTFY_ALERT_URL failed."
    fi
  # Tier 2: cached local ntfy bridge IP (survives stuck dockerd), refreshing once on failure (rotated token/IP), then docker exec fallback.
  elif [[ $WATCH_NTFY == auto ]] && watch_ntfy_read_cache; then
    local ntfy_ok=0 old_ip=$WN_IP old_topic=$WN_TOPIC old_tok=$WN_TOKEN
    if [[ -n $WN_IP ]]; then
      ip_host="$WN_IP"; [[ $ip_host != *:* ]] || ip_host="[$ip_host]"
      if watch_curl_ntfy "http://${ip_host}:${WATCH_NTFY_PORT}/${WN_TOPIC}" "$WN_TOKEN" "$title" "$priority" "$tags" "$body"; then
        ntfy_ok=1; sent=1
      fi
    fi
    if ((!ntfy_ok)) && have_docker; then
      watch_ntfy_refresh 1 || true
      watch_ntfy_read_cache || true
      if [[ -n $WN_IP ]] && [[ $WN_IP != "$old_ip" || $WN_TOPIC != "$old_topic" || $WN_TOKEN != "$old_tok" ]]; then
        ip_host="$WN_IP"; [[ $ip_host != *:* ]] || ip_host="[$ip_host]"
        if watch_curl_ntfy "http://${ip_host}:${WATCH_NTFY_PORT}/${WN_TOPIC}" "$WN_TOKEN" "$title" "$priority" "$tags" "$body"; then
          ntfy_ok=1; sent=1
        fi
      fi
    fi
    if ((!ntfy_ok)) && have_docker; then
      exec_cid="$WN_CID"
      cids="$(timeout 5 docker ps --filter "label=com.docker.compose.service=ntfy" --format '{{.ID}}' 2>/dev/null || true)"
      if [[ $(grep -c . <<<"$cids" || true) == 1 && ${cids%%$'\n'*} =~ ^[0-9a-f]{12,64}$ ]]; then exec_cid="${cids%%$'\n'*}"; fi
      if [[ -n $exec_cid ]]; then
        # shellcheck disable=SC2016 # inner sh -c expands $NTFY_TOKEN, $NTFY_TOPIC and $cfg inside the container
        if printf '%s' "$body" | NTFY_TOKEN="$WN_TOKEN" NTFY_TOPIC="$WN_TOPIC" timeout 10 docker exec -i -e NTFY_TOKEN -e NTFY_TOPIC "$exec_cid" \
          sh -c 'umask 077; cfg=$(mktemp /tmp/watch-ntfy.XXXXXX); trap "rm -f \"$cfg\"" EXIT; printf "default-host: http://127.0.0.1:80\ndefault-token: %s\n" "$NTFY_TOKEN" >"$cfg"; ntfy publish --config="$cfg" --title="$1" --priority="$2" --tags="$3" "$NTFY_TOPIC"' \
          _ "$title" "$priority" "$tags" >/dev/null 2>&1; then
          ntfy_ok=1; sent=1
        fi
      fi
    fi
    ((ntfy_ok)) || log "Watch alert via local ntfy failed."
  fi
  # Tier 3: host WEBHOOK_URL (in addition to ntfy if configured).
  if [[ -n $WEBHOOK_URL ]]; then
    if json result="$kind" message="$title: $body" from_commit="" to_commit="" at="$(now)" |
      curl -fsS --max-time 10 -X POST -H 'Content-Type: application/json' --data-binary @- -K <(printf 'url = "%s"\n' "$WEBHOOK_URL") >/dev/null 2>&1; then
      sent=1
    else
      log "Watch alert via WEBHOOK_URL failed."
    fi
  fi
  ((sent))
}

watch_capture_evidence() { # reason
  local reason=$1 live="" live_svc="server" d_rc=0 svc cid
  ((!DRY)) || { log "[dry-run] watch would capture evidence to $WATCH_EVIDENCE_FILE"; return 0; }
  if [[ -f $WATCH_EVIDENCE_FILE && ! -L $WATCH_EVIDENCE_FILE ]]; then
    mv -f "$WATCH_EVIDENCE_FILE" "$WATCH_EVIDENCE_PREV" 2>/dev/null || true
    chmod 600 "$WATCH_EVIDENCE_PREV" 2>/dev/null || true
  fi
  if bluegreen_enabled; then
    live="$(live_colour 2>/dev/null || true)"
    [[ -z $live ]] || live_svc="server-$live"
  fi
  (
    umask 077
    {
      printf '=== Boss Man watch evidence at %s ===\n' "$(now)"
      printf 'probe_reason: %s\n' "$reason"
      printf 'mode: %s (live_service=%s)\n' "$(bluegreen_enabled && echo bluegreen || echo single)" "$live_svc"
      if have_docker; then
        d_rc=0
        timeout 10 docker info >/dev/null 2>&1 || d_rc=$?
        printf 'docker_info_exit: %s\n' "$d_rc"
        if ((d_rc == 0)); then
          printf '\n--- docker compose ps -a ---\n'
          watch_compose ps -a 2>&1 || true
          printf '\n--- container inspect ---\n'
          for svc in server-blue server-green server db proxy; do
            cid="$(watch_compose ps -aq "$svc" 2>/dev/null | head -n 1 || true)"
            [[ $cid =~ ^[0-9a-zA-Z]{4,64}$ ]] || continue
            # shellcheck disable=SC2016 # Go template; no Config.Env (never captures secrets)
            timeout 10 docker inspect -f '{{.Name}} status={{.State.Status}} running={{.State.Running}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} restarts={{.RestartCount}} started={{.State.StartedAt}} finished={{.State.FinishedAt}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid" 2>&1 || true
          done
          printf '\n--- last 40 lines of %s logs ---\n' "$live_svc"
          watch_compose logs --no-color --tail 40 "$live_svc" 2>&1 | cut -c1-300 || true
        fi
      else
        printf 'docker_info_exit: unavailable\n'
      fi
      if command -v journalctl >/dev/null 2>&1; then
        printf '\n--- journalctl -u docker (last 15m, max 40 lines) ---\n'
        timeout 5 journalctl -u docker --no-pager --since "15 minutes ago" -n 40 2>/dev/null || true
        printf '\n--- kernel OOM lines (last 30m) ---\n'
        timeout 5 journalctl -k --no-pager --since "30 minutes ago" 2>/dev/null | grep -iE 'out of memory|oom-killer|killed process' | tail -n 20 || true
      elif command -v dmesg >/dev/null 2>&1; then
        printf '\n--- dmesg OOM lines ---\n'
        timeout 5 dmesg -T 2>/dev/null | grep -iE 'out of memory|oom-killer|killed process' | tail -n 20 || true
      fi
    } | watch_redact | head -c 262144 >"$WATCH_EVIDENCE_FILE.tmp"
    chmod 600 "$WATCH_EVIDENCE_FILE.tmp"
    mv -f "$WATCH_EVIDENCE_FILE.tmp" "$WATCH_EVIDENCE_FILE"
  ) 2>/dev/null || true
}

watch_daily_restarts() { # prune timestamps > 24h old and print current count
  local now_s=$1
  local cutoff=$((now_s - 86400)) ts kept="" count=0
  if [[ -f $WATCH_RESTARTS_FILE && ! -L $WATCH_RESTARTS_FILE ]]; then
    while IFS= read -r ts; do
      if [[ $ts =~ ^[0-9]+$ ]] && ((ts >= cutoff)); then
        kept+="$ts"$'\n'
        count=$((count + 1))
      fi
    done <"$WATCH_RESTARTS_FILE"
  fi
  if ((!DRY)); then
    (umask 077; printf '%s' "$kept" >"$WATCH_RESTARTS_FILE.tmp" && chmod 600 "$WATCH_RESTARTS_FILE.tmp" && mv -f "$WATCH_RESTARTS_FILE.tmp" "$WATCH_RESTARTS_FILE") 2>/dev/null || true
  fi
  printf '%s' "$count"
}

watch_record_restart() { # epoch
  ((!DRY)) || return 0
  (umask 077; printf '%s\n' "$1" >>"$WATCH_RESTARTS_FILE"; chmod 600 "$WATCH_RESTARTS_FILE" 2>/dev/null || true) 2>/dev/null || true
}

watch_wait_leader() { # seconds: 0 leader, 1 not yet, 3 held on purpose
  local end=$((SECONDS + $1))
  while :; do
    if watch_probe; then return 0; fi
    ((WATCH_HELD == 0)) || return 3
    ((SECONDS < end)) || return 1
    sleep "$BG_POLL_SECONDS"
  done
}

watch_maintenance_active() { # now_s: returns 0 if a valid root-only maintenance pause or live deploy.sh marker is active
  local now_s=$1 f k v until_s pid reason
  WATCH_PAUSED_UNTIL="" WATCH_PAUSED_REASON=""
  for f in "$WATCH_MAINT_FILE" "$WATCH_MAINT_DEPLOY_FILE"; do
    [[ -f $f && ! -L $f ]] || continue
    [[ $(stat -c %u "$f" 2>/dev/null) == "$(id -u)" && $(stat -c %a "$f" 2>/dev/null) =~ ^[0-7]00$ ]] || continue
    until_s="" pid="" reason=""
    while IFS='=' read -r k v; do
      case $k in
        until) until_s=$v ;;
        pid) pid=$v ;;
        reason) reason=$v ;;
      esac
    done <"$f"
    if [[ ! $until_s =~ ^[0-9]{9,12}$ ]] || ((until_s <= now_s)) || ((until_s > now_s + 86400)); then
      ((DRY)) || rm -f "$f" 2>/dev/null || true
      continue
    fi
    if [[ -n $pid ]]; then
      if [[ ! $pid =~ ^[0-9]{1,7}$ ]] || ! kill -0 "$pid" 2>/dev/null; then
        ((DRY)) || rm -f "$f" 2>/dev/null || true
        continue
      fi
    fi
    WATCH_PAUSED_UNTIL="$(TZ=UTC printf '%(%Y-%m-%dT%H:%M:%SZ)T' "$until_s")"
    WATCH_PAUSED_REASON="${reason:-manual}"
    return 0
  done
  return 1
}

watch_tell() { # colour USR1|USR2: tell_server, time-bounded
  watch_compose_timeout "${WATCH_CMD_TIMEOUT_SECONDS:-60}" exec -T "server-$1" sh -c "kill -$2 1" >>"$LOG" 2>&1 || return $?
  note_told "$1"
}

watch_commit() { # colour: the commit it answers with, or nothing
  jfield commit <<<"$(watch_compose exec -T "server-$1" node -e "fetch('http://127.0.0.1:3100/api/ready').then(async r=>{console.log(await r.text())}).catch(()=>process.exit(1))" 2>/dev/null || true)"
}

watch_report_charge() { # served-colour stood-down-colour now
  local from to msg
  from="$(watch_commit "$1")" to="$(watch_commit "$2")"
  REQ_ID="watch-charge-$3" TARGET=server STARTED="$(now)" FROM="$from" COMMIT="$to"
  msg="Boss Man was not answering: the copy that serves (version ${from:0:8}) was waiting while the other copy (version ${to:0:8}) was in charge, which a host restart part-way through an update can cause. The deployer put version ${from:0:8} back in charge. Your data was not changed."
  write_status rolled_back "$msg"
  post_webhook rolled_back "$msg"
}

watch_wait_promote() { # colour seconds: wait for standby ready, then SIGUSR2 if other isn't leading
  local c=$1 secs=$2 other end=$((SECONDS + $2)) role cmd_to="${WATCH_CMD_TIMEOUT_SECONDS:-60}" cmd_rc=0
  other="$(other_colour "$c")"
  while :; do
    role="$(watch_colour_role "$c")"
    if [[ $role == leader ]]; then return 0; fi
    if [[ $role == held ]]; then return 3; fi
    if [[ $role == standby ]]; then
      if [[ $(watch_colour_role "$other") != leader ]]; then
        log "Watch: server-$c started in standby; sending SIGUSR2 to promote it."
        cmd_rc=0
        watch_tell "$c" USR2 || cmd_rc=$?
        if ((cmd_rc == 124 || cmd_rc == 137)); then
          log "Watch: SIGUSR2 promotion of server-$c timed out after ${cmd_to}s."
          return 124
        fi
      fi
      return 0
    fi
    ((SECONDS < end)) || return 1
    sleep "$BG_POLL_SECONDS"
  done
}

watch_do_recovery() { # executes inside non-blocking $D/lock; sets W_CAUSE W_ACTION W_RECOVERED W_TIMEOUT; 3 if held on purpose
  local cmd_to="${WATCH_CMD_TIMEOUT_SECONDS:-60}"
  local restart_to="${WATCH_CMD_TIMEOUT_SECONDS:-$((BG_STOP_SECONDS + 60))}"
  local cmd_rc=0 now_s
  W_CAUSE="" W_ACTION="none" W_RECOVERED=0 W_TIMEOUT=0
  now_s="$(date -u +%s)"
  # Never touch containers while soak or maintenance pause is active.
  if [[ -e $STATE/soak || -L $STATE/soak ]]; then
    log "Watch: skipping recovery because a post-deploy soak window is active."
    return 2
  fi
  if watch_maintenance_active "$now_s"; then
    log "Watch: skipping recovery because maintenance pause is active ($WATCH_PAUSED_REASON until $WATCH_PAUSED_UNTIL)."
    return 2
  fi
  if bluegreen_enabled; then
    local live other pst prun lst lrun lrole orole
    live="$(live_colour 2>/dev/null || true)"
    if [[ -z $live ]]; then
      W_CAUSE="proxy_include_missing" W_ACTION="none"
      return 1
    fi
    other="$(other_colour "$live")"
    pst="$(watch_cstate proxy)"
    prun="$(running_of "$pst")"
    if [[ $prun != true ]]; then
      log "Watch: proxy is not running; starting proxy without recreating."
      W_CAUSE="proxy_stopped" W_ACTION="start_proxy"
      cmd_rc=0
      watch_compose_timeout "$cmd_to" up -d --no-deps --no-recreate proxy >>"$LOG" 2>&1 || cmd_rc=$? # watch-recover: start stopped proxy only
      if ((cmd_rc == 124 || cmd_rc == 137)); then
        W_TIMEOUT=1
        log "Watch: starting proxy timed out after ${cmd_to}s; treating as failed attempt."
        return 1
      fi
      sleep "$BG_POLL_SECONDS"
      if watch_probe; then W_RECOVERED=1; return 0; fi
      ((WATCH_HELD == 0)) || return 3
    fi
    lst="$(watch_cstate "server-$live")"
    lrun="$(running_of "$lst")"
    if [[ $lrun != true ]]; then
      W_CAUSE="server_exited" W_ACTION="start_server"
      log "Watch: server-$live is not running; starting server-$live."
      cmd_rc=0
      watch_compose_timeout "$cmd_to" up -d --no-deps "server-$live" >>"$LOG" 2>&1 || cmd_rc=$?
      if ((cmd_rc == 124 || cmd_rc == 137)); then
        W_TIMEOUT=1
        log "Watch: starting server-$live timed out after ${cmd_to}s; treating as failed attempt."
        return 1
      fi
      cmd_rc=0
      watch_wait_promote "$live" "$WATCH_RECOVERY_WAIT_SECONDS" || cmd_rc=$?
      if ((cmd_rc == 124)); then W_TIMEOUT=1; return 1; fi
      ((cmd_rc != 3)) || return 3
    else
      lrole="$(watch_colour_role "$live")"
      [[ $lrole != held ]] || return 3
      if [[ $lrole == standby ]]; then
        orole="$(watch_colour_role "$other")"
        cmd_rc=0
        if [[ $orole == leader ]]; then
          # A restart in the middle of a switch leaves the copy that is not served in charge (BOS-4810).
          W_CAUSE="wrong_colour_leading" W_ACTION="promote_standby"
          log "Watch: server-$live is standby while server-$other is leader; putting server-$live back in charge."
          watch_tell "$other" USR1 || cmd_rc=$?
        else
          W_CAUSE="stuck_in_standby" W_ACTION="promote_standby"
          log "Watch: server-$live is running in standby; sending SIGUSR2 to promote it."
        fi
        ((cmd_rc != 0)) || watch_tell "$live" USR2 || cmd_rc=$?
        if ((cmd_rc == 124 || cmd_rc == 137)); then
          W_TIMEOUT=1
          log "Watch: promoting server-$live timed out after ${cmd_to}s; treating as failed attempt."
          return 1
        fi
      else
        W_CAUSE="server_unresponsive" W_ACTION="restart_server"
        log "Watch: server-$live is running but unresponsive; restarting server-$live."
        cmd_rc=0
        watch_compose_timeout "$restart_to" restart -t "$BG_STOP_SECONDS" "server-$live" >>"$LOG" 2>&1 || cmd_rc=$? # watch-recover: restart unresponsive server
        if ((cmd_rc == 124 || cmd_rc == 137)); then
          W_TIMEOUT=1
          log "Watch: restarting server-$live timed out after ${restart_to}s; treating as failed attempt."
          return 1
        fi
        cmd_rc=0
        watch_wait_promote "$live" "$WATCH_RECOVERY_WAIT_SECONDS" || cmd_rc=$?
        if ((cmd_rc == 124)); then W_TIMEOUT=1; return 1; fi
        ((cmd_rc != 3)) || return 3
      fi
    fi
  else
    local sst srun
    sst="$(watch_cstate server)"
    srun="$(running_of "$sst")"
    if [[ $srun != true ]]; then
      W_CAUSE="server_exited" W_ACTION="start_server"
      log "Watch: server is not running; starting server."
      cmd_rc=0
      watch_compose_timeout "$cmd_to" up -d --no-deps server >>"$LOG" 2>&1 || cmd_rc=$?
      if ((cmd_rc == 124 || cmd_rc == 137)); then
        W_TIMEOUT=1
        log "Watch: starting server timed out after ${cmd_to}s; treating as failed attempt."
        return 1
      fi
    else
      [[ $(watch_service_role server) != held ]] || return 3
      W_CAUSE="server_unresponsive" W_ACTION="restart_server"
      log "Watch: server is running but unresponsive; restarting server."
      cmd_rc=0
      watch_compose_timeout "$restart_to" restart -t "$BG_STOP_SECONDS" server >>"$LOG" 2>&1 || cmd_rc=$? # watch-recover: restart unresponsive server
      if ((cmd_rc == 124 || cmd_rc == 137)); then
        W_TIMEOUT=1
        log "Watch: restarting server timed out after ${restart_to}s; treating as failed attempt."
        return 1
      fi
    fi
  fi
  cmd_rc=0
  watch_wait_leader "$WATCH_RECOVERY_WAIT_SECONDS" || cmd_rc=$?
  if ((cmd_rc == 0)); then W_RECOVERED=1; fi
  if ((W_RECOVERED == 1)) && [[ $W_CAUSE == wrong_colour_leading ]]; then watch_report_charge "$live" "$other" "$now_s"; fi
  return "$cmd_rc"
}

watch_write_state() {
  ((!DRY)) || return 0
  (
    umask 077
    {
      printf 'consecutive_fails=%s\n' "$WS_FAILS"
      printf 'down_since=%s\n' "$WS_DOWN_SINCE"
      printf 'active_id=%s\n' "$WS_ACTIVE_ID"
      printf 'active_attempts=%s\n' "$WS_ATTEMPTS"
      printf 'active_paged=%s\n' "$WS_PAGED"
      printf 'active_evidence_taken=%s\n' "$WS_EVIDENCE_TAKEN"
      printf 'active_recovery_done=%s\n' "$WS_RECOVERY_DONE"
      printf 'stuck_alerted_id=%s\n' "$WS_STUCK_ALERTED"
      printf 'last_id=%s\n' "$WS_LAST_ID"
      printf 'last_started_at=%s\n' "$WS_LAST_STARTED"
      printf 'last_recovered_at=%s\n' "$WS_LAST_RECOVERED"
      printf 'last_cause=%s\n' "$WS_LAST_CAUSE"
      printf 'last_action=%s\n' "$WS_LAST_ACTION"
      printf 'last_outcome=%s\n' "$WS_LAST_OUTCOME"
      printf 'last_paged=%s\n' "$WS_LAST_PAGED"
      printf 'last_alert_failed=%s\n' "$WS_LAST_ALERT_FAILED"
      printf 'last_evidence_file=%s\n' "$WS_LAST_EVIDENCE"
      printf 'held=%s\n' "$WS_HELD"
    } >"$WATCH_STATE_FILE.tmp"
    chmod 600 "$WATCH_STATE_FILE.tmp"
    mv -f "$WATCH_STATE_FILE.tmp" "$WATCH_STATE_FILE"
  ) 2>/dev/null || true
}

watch_write_outbox() { # state(healthy|degraded|down|paused)
  ((!DRY)) || return 0
  local st=$1 chan hb=false ds_json=null pu_json=null inc_json=null rec_json=null ev_json=null p_bool=false af_bool=false
  chan="$(watch_alert_channel)"
  [[ -z $HEARTBEAT_URL ]] || hb=true
  [[ -z $WS_DOWN_SINCE ]] || ds_json="$(jstr "$WS_DOWN_SINCE")"
  [[ -z ${WATCH_PAUSED_UNTIL:-} ]] || pu_json="$(jstr "$WATCH_PAUSED_UNTIL")"
  if [[ -n $WS_LAST_ID ]]; then
    [[ -z $WS_LAST_RECOVERED ]] || rec_json="$(jstr "$WS_LAST_RECOVERED")"
    [[ -z $WS_LAST_EVIDENCE ]] || ev_json="$(jstr "$WS_LAST_EVIDENCE")"
    [[ $WS_LAST_PAGED != 1 ]] || p_bool=true
    [[ $WS_LAST_ALERT_FAILED != 1 ]] || af_bool=true
    inc_json="$(printf '{"id": %s, "startedAt": %s, "recoveredAt": %s, "cause": %s, "action": %s, "outcome": %s, "paged": %s, "alertUndelivered": %s, "evidenceFile": %s}' \
      "$(jstr "$WS_LAST_ID")" "$(jstr "$WS_LAST_STARTED")" "$rec_json" "$(jstr "$WS_LAST_CAUSE")" \
      "$(jstr "$WS_LAST_ACTION")" "$(jstr "$WS_LAST_OUTCOME")" "$p_bool" "$af_bool" "$ev_json")"
  fi
  local held_json=""
  [[ $WS_HELD != 1 || $st == paused ]] || held_json=", \"heldOnPurpose\": $(jstr "$WATCH_HELD_WORDS")"
  printf '{"version": 1, "checkedAt": %s, "state": %s, "consecutiveFails": %s, "alertChannel": %s, "heartbeatConfigured": %s, "downSince": %s, "pausedUntil": %s, "lastIncident": %s%s}\n' \
    "$(jstr "$(now)")" "$(jstr "$st")" "$WS_FAILS" "$(jstr "$chan")" "$hb" "$ds_json" "$pu_json" "$inc_json" "$held_json" >"$OUTBOX/watch.json.tmp"
  chmod 644 "$OUTBOX/watch.json.tmp"
  mv -f "$OUTBOX/watch.json.tmp" "$OUTBOX/watch.json"
}

watch_deliver_down_alert() { # title body: sets WS_PAGED/WS_LAST_PAGED only when delivery succeeds; retries next tick on failure; never double-pages
  local title=$1 body=$2
  if ((WS_PAGED == 1)); then
    WS_LAST_PAGED=1
    WS_LAST_OUTCOME="alerted"
    WS_LAST_ALERT_FAILED=0
    return 0
  fi
  if watch_send_alert "watch_down" "$title" "5" "rotating_light" "$body"; then
    WS_PAGED=1
    WS_LAST_PAGED=1
    WS_LAST_OUTCOME="alerted"
    WS_LAST_ALERT_FAILED=0
  else
    WS_PAGED=0
    WS_LAST_PAGED=0
    WS_LAST_OUTCOME="alert_failed"
    WS_LAST_ALERT_FAILED=1
    log "Watch: alert delivery failed across all configured channels (channel=$(watch_alert_channel)); will retry on next tick."
  fi
}

# Held on purpose: no alert, no "back up" notice and no heartbeat; an open outage is dropped unreported.
watch_close_held() { # uses watch_tick_inner's WS_* locals
  ((WS_HELD == 1)) || log "Watch: $WATCH_HELD_WORDS"
  [[ -z $WS_ACTIVE_ID ]] || WS_LAST_ID=""
  WS_HELD=1 WS_FAILS=0 WS_DOWN_SINCE="" WS_ACTIVE_ID="" WS_ATTEMPTS=0 WS_PAGED=0 WS_EVIDENCE_TAKEN=0 WS_RECOVERY_DONE=0
  watch_write_state
  watch_write_outbox "healthy"
}

watch_end_hold() {
  ((WS_HELD == 1)) || return 0
  WS_HELD=0
  log "Watch: this copy is no longer held on purpose; watching normally again."
}

watch_tick_inner() {
  local WS_FAILS=0 WS_DOWN_SINCE="" WS_ACTIVE_ID="" WS_ATTEMPTS=0 WS_PAGED=0 WS_EVIDENCE_TAKEN=0 WS_RECOVERY_DONE=0 WS_STUCK_ALERTED="" WS_HELD=0
  local WS_LAST_ID="" WS_LAST_STARTED="" WS_LAST_RECOVERED="" WS_LAST_CAUSE="" WS_LAST_ACTION="" WS_LAST_OUTCOME="" WS_LAST_PAGED=0 WS_LAST_ALERT_FAILED=0 WS_LAST_EVIDENCE=""
  local WATCH_PAUSED_UNTIL="" WATCH_PAUSED_REASON=""
  if [[ -f $WATCH_STATE_FILE && ! -L $WATCH_STATE_FILE ]]; then
    local k v
    while IFS='=' read -r k v; do
      case $k in
        consecutive_fails) [[ $v =~ ^[0-9]+$ ]] && WS_FAILS=$((10#$v)) ;;
        down_since) WS_DOWN_SINCE=$v ;;
        active_id) WS_ACTIVE_ID=$v ;;
        active_attempts) [[ $v =~ ^[0-9]+$ ]] && WS_ATTEMPTS=$((10#$v)) ;;
        active_paged) [[ $v == 1 ]] && WS_PAGED=1 ;;
        active_evidence_taken) [[ $v == 1 ]] && WS_EVIDENCE_TAKEN=1 ;;
        active_recovery_done) [[ $v == 1 ]] && WS_RECOVERY_DONE=1 ;;
        stuck_alerted_id) WS_STUCK_ALERTED=$v ;;
        last_id) WS_LAST_ID=$v ;;
        last_started_at) WS_LAST_STARTED=$v ;;
        last_recovered_at) WS_LAST_RECOVERED=$v ;;
        last_cause) WS_LAST_CAUSE=$v ;;
        last_action) WS_LAST_ACTION=$v ;;
        last_outcome) WS_LAST_OUTCOME=$v ;;
        last_paged) [[ $v == 1 ]] && WS_LAST_PAGED=1 ;;
        last_alert_failed) [[ $v == 1 ]] && WS_LAST_ALERT_FAILED=1 ;;
        last_evidence_file) WS_LAST_EVIDENCE=$v ;;
        held) [[ $v == 1 ]] && WS_HELD=1 ;;
      esac
    done <"$WATCH_STATE_FILE"
  fi

  local now_iso now_s lock_held=0 deploy_active=0 st_res="" st_started="" st_id="" st_target="" st_commit=""
  now_iso="$(now)"
  now_s="$(date -u +%s)"

  # Check deliberate maintenance pause (--pause-watch or by-hand deploy.sh marker) first.
  if watch_maintenance_active "$now_s"; then
    WS_FAILS=0 WS_DOWN_SINCE=""
    watch_write_state
    watch_write_outbox "paused"
    return 0
  fi

  # Check if a deploy is currently active ($D/lock held, e.g. host-deployer or rebuild-live.sh, or fresh status.json running).
  if watch_deploy_lock_held; then lock_held=1; deploy_active=1; fi
  if [[ -f $OUTBOX/status.json && ! -L $OUTBOX/status.json ]]; then
    local st_body
    st_body="$(cat "$OUTBOX/status.json" 2>/dev/null || true)"
    st_res="$(jfield result <<<"$st_body")"
    if [[ $st_res == running ]]; then
      st_started="$(jfield started <<<"$st_body")"
      st_id="$(jfield id <<<"$st_body")"
      st_target="$(jfield target <<<"$st_body")"
      st_commit="$(jfield to_commit <<<"$st_body")"
      local started_s=0 age=0 stuck_key="${st_id:-$st_started}"
      if [[ -n $st_started ]]; then started_s="$(date -u -d "$st_started" +%s 2>/dev/null || echo 0)"; fi
      if [[ ! $started_s =~ ^[0-9]+$ ]] || ((started_s == 0)); then started_s="$(stat -c %Y "$OUTBOX/status.json" 2>/dev/null || echo "$now_s")"; fi
      age=$((now_s - started_s))
      if ((lock_held == 1 || age < 120)); then
        deploy_active=1
      else
        log "Watch: outbox/status.json says running (${age}s old) without $D/lock held; not suppressing outage watch."
      fi
      if ((lock_held == 1 && age >= WATCH_DEPLOY_STUCK_SECONDS)) && [[ $WS_STUCK_ALERTED != "$stuck_key" ]]; then
        log "Watch: deploy $stuck_key has been running for $((age / 60)) minutes; sending stuck-deploy alert."
        local safe_stuck="${stuck_key//[^A-Za-z0-9._-]/_}"
        WS_LAST_ID="watch-stuck-${safe_stuck:-$now_s}"
        WS_LAST_STARTED="${st_started:-$now_iso}"
        WS_LAST_RECOVERED=""
        WS_LAST_CAUSE="deploy_stuck"
        WS_LAST_ACTION="none"
        WS_LAST_EVIDENCE=""
        if watch_send_alert "watch_deploy_stuck" "Boss Man deploy stuck" "5" "warning" \
          "A ${st_target:-server} deploy (${st_commit:0:8}) has been running for $((age / 60)) minutes (started ${st_started:-unknown}). Check $LOG and docker compose ps on the host."; then
          WS_STUCK_ALERTED="$stuck_key"
          WS_LAST_OUTCOME="alerted"
          WS_LAST_PAGED=1
          WS_LAST_ALERT_FAILED=0
        else
          WS_LAST_OUTCOME="alert_failed"
          WS_LAST_PAGED=0
          WS_LAST_ALERT_FAILED=1
          log "Watch: stuck-deploy alert could not be delivered (channel=$(watch_alert_channel)); will retry on next tick."
        fi
      fi
    else
      WS_STUCK_ALERTED=""
    fi
  else
    WS_STUCK_ALERTED=""
  fi

  # 1. Probe /api/ready (Docker-free first).
  if watch_probe; then
    watch_end_hold
    watch_ntfy_refresh 0 || true
    if ((WS_PAGED == 1)); then
      log "Watch: Boss Man is answering again (was down since ${WS_DOWN_SINCE:-unknown}); sending recovery notice."
      watch_send_alert "watch_recovered" "Boss Man is back up" "3" "white_check_mark" \
        "Boss Man is answering again at $now_iso (was down since ${WS_DOWN_SINCE:-unknown})." || log "Watch: back-up notice could not be delivered."
      WS_LAST_RECOVERED="$now_iso"
      [[ $WS_LAST_OUTCOME == recovered ]] || WS_LAST_OUTCOME="recovered_externally"
    elif [[ -n $WS_ACTIVE_ID && -z $WS_LAST_RECOVERED ]]; then
      WS_LAST_RECOVERED="$now_iso"
      [[ $WS_LAST_OUTCOME == recovered ]] || WS_LAST_OUTCOME="recovered_externally"
    fi
    WS_FAILS=0 WS_DOWN_SINCE="" WS_ACTIVE_ID="" WS_ATTEMPTS=0 WS_PAGED=0 WS_EVIDENCE_TAKEN=0 WS_RECOVERY_DONE=0
    watch_write_state
    watch_write_outbox "healthy"
    if ((!DRY)) && [[ -n $HEARTBEAT_URL ]]; then
      curl -fsS --max-time 5 -K <(printf 'url = "%s"\n' "$HEARTBEAT_URL") >/dev/null 2>&1 || log "Watch heartbeat ping failed."
    fi
    return 0
  fi

  # Once held, a proxy that stops answering is no outage while the server itself still says it is held.
  if ((WATCH_HELD == 1)) || { ((WS_HELD == 1)) && watch_live_server_held; }; then
    watch_close_held
    return 0
  fi
  watch_end_hold

  # Probe failed. Stand aside during deploys or active blue/green soak window.
  if ((deploy_active == 1)); then
    log "Watch: /api/ready did not answer ($WATCH_PROBE_WHY), standing aside while deploy is running."
    watch_write_state
    watch_write_outbox "degraded"
    return 0
  fi
  if [[ -e $STATE/soak || -L $STATE/soak ]]; then
    log "Watch: /api/ready did not answer ($WATCH_PROBE_WHY), standing aside during post-deploy soak window."
    watch_write_state
    watch_write_outbox "degraded"
    return 0
  fi

  WS_FAILS=$((WS_FAILS + 1))
  [[ -n $WS_DOWN_SINCE ]] || WS_DOWN_SINCE="$now_iso"
  if ((WS_FAILS < WATCH_DOWN_TICKS)); then
    log "Watch: /api/ready failed ($WS_FAILS/$WATCH_DOWN_TICKS): $WATCH_PROBE_WHY."
    watch_write_state
    watch_write_outbox "degraded"
    return 0
  fi

  # Threshold reached (WS_FAILS >= WATCH_DOWN_TICKS).
  if [[ -z $WS_ACTIVE_ID ]]; then
    WS_ACTIVE_ID="watch-${now_s}-$$"
    WS_LAST_PAGED=0 WS_LAST_ALERT_FAILED=0 WS_LAST_CAUSE="" WS_LAST_ACTION="" WS_LAST_OUTCOME="" WS_LAST_EVIDENCE=""
  fi
  WS_LAST_ID="$WS_ACTIVE_ID"
  WS_LAST_STARTED="$WS_DOWN_SINCE"
  WS_LAST_RECOVERED=""

  # Capture pre-recovery evidence once per outage BEFORE touching any container.
  if ((WS_EVIDENCE_TAKEN == 0)); then
    watch_capture_evidence "$WATCH_PROBE_WHY"
    WS_EVIDENCE_TAKEN=1
    WS_LAST_EVIDENCE="$WATCH_EVIDENCE_FILE"
  fi

  # Already paged for this outage AND recovery is finished (exhausted/timed out): stay quiet (one alert per outage).
  # If WS_RECOVERY_DONE == 0 (e.g. Docker, db, or a split-brain guard blocked recovery when we paged), keep checking
  # each tick so bounded recovery runs once the precondition clears, without ever sending a second down alert.
  if ((WS_PAGED == 1 && WS_RECOVERY_DONE == 1)); then
    watch_write_state
    watch_write_outbox "down"
    return 0
  fi

  # Check Docker daemon health before touching any container.
  if ! have_docker || ! timeout 10 docker info >/dev/null 2>&1; then
    WS_LAST_CAUSE="docker_unresponsive" WS_LAST_ACTION="none"
    if ((WS_PAGED == 0)); then
      log "Watch: Docker daemon is not answering (down since $WS_DOWN_SINCE); alerting without restarting Docker."
      watch_deliver_down_alert "Boss Man is down (Docker not answering)" \
        "Boss Man has not answered since $WS_DOWN_SINCE ($WATCH_PROBE_WHY), and Docker is not answering on the host. No container restart was attempted. Check: journalctl -u docker -n 50 and $WATCH_EVIDENCE_FILE."
    fi
    watch_write_state
    watch_write_outbox "down"
    return 0
  fi

  # Check database health before bouncing the server.
  if ! watch_db_healthy; then
    WS_LAST_CAUSE="db_unhealthy" WS_LAST_ACTION="none"
    if ((WS_PAGED == 0)); then
      log "Watch: database container (db) is down or unhealthy (down since $WS_DOWN_SINCE); alerting without restarting server or db."
      watch_deliver_down_alert "Boss Man is down (database unhealthy)" \
        "Boss Man has not answered since $WS_DOWN_SINCE and the database container (db) is stopped or unhealthy. No server or database restart was attempted. Check: docker compose ps and docker compose logs --tail 50 db (evidence: $WATCH_EVIDENCE_FILE)."
    fi
    watch_write_state
    watch_write_outbox "down"
    return 0
  fi

  # Bounded recovery check (skipped if recovery already finished/failed/timed out for this outage and we are retrying an undelivered alert).
  local daily
  daily="$(watch_daily_restarts "$now_s")"
  if ((WS_RECOVERY_DONE == 0 && WS_ATTEMPTS < WATCH_MAX_ATTEMPTS && daily < WATCH_MAX_DAILY)); then
    if ((DRY)); then
      log "[dry-run] watch would attempt recovery ($((WS_ATTEMPTS + 1))/$WATCH_MAX_ATTEMPTS, daily $((daily + 1))/$WATCH_MAX_DAILY)"
      return 0
    fi
    local rec_rc=0 W_TIMEOUT=0
    W_CAUSE="" W_ACTION="none" W_RECOVERED=0
    # Acquire $D/lock non-blocking only for the recovery action so we never race a deploy.
    (
      _u="$(umask)"; umask 077
      exec 9>"$D/lock"
      umask "$_u"
      chmod 600 "$D/lock" 2>/dev/null || true
      flock -n 9 || exit 75
      rc=0
      watch_do_recovery || rc=$?
      (umask 077; printf '%s\t%s\t%s\t%s\n' "$W_CAUSE" "$W_ACTION" "$W_RECOVERED" "$W_TIMEOUT" >"$STATE/watch-rec.$$")
      exit "$rc"
    ) || rec_rc=$?
    if [[ -f $STATE/watch-rec.$$ ]]; then
      IFS=$'\t' read -r W_CAUSE W_ACTION W_RECOVERED W_TIMEOUT <"$STATE/watch-rec.$$" || true
      rm -f "$STATE/watch-rec.$$"
    fi
    if ((rec_rc == 3)); then
      watch_close_held
      return 0
    fi
    if ((rec_rc == 75 || rec_rc == 2)); then
      # Deploy lock, maintenance pause, or soak became active just before recovery; stand aside.
      watch_write_state
      watch_write_outbox "degraded"
      return 0
    fi
    WS_LAST_CAUSE="${W_CAUSE:-server_down}"
    WS_LAST_ACTION="${W_ACTION:-none}"
    if [[ $W_ACTION != none ]]; then
      WS_ATTEMPTS=$((WS_ATTEMPTS + 1))
      watch_record_restart "$now_s"
      daily=$((daily + 1))
    fi
    if ((W_RECOVERED == 1)); then
      local rec_at
      rec_at="$(now)"
      log "Watch: recovered Boss Man ($WS_LAST_CAUSE via $WS_LAST_ACTION, attempt $WS_ATTEMPTS/$WATCH_MAX_ATTEMPTS)."
      WS_LAST_OUTCOME="recovered" WS_LAST_RECOVERED="$rec_at" WS_LAST_ALERT_FAILED=0
      if ((WS_PAGED == 1)); then
        WS_LAST_PAGED=1
        watch_send_alert "watch_recovered" "Boss Man is back up" "3" "white_check_mark" \
          "Boss Man is answering again at $rec_at (was down since $WS_DOWN_SINCE; recovered automatically via $WS_LAST_ACTION). Evidence saved to $WATCH_EVIDENCE_FILE." || log "Watch: back-up notice could not be delivered."
      else
        WS_LAST_PAGED=0
        if [[ $WATCH_NOTIFY_ON_RECOVERY == 1 ]]; then
          watch_send_alert "watch_recovered" "Boss Man recovered automatically" "3" "white_check_mark" \
            "Boss Man stopped answering at $WS_DOWN_SINCE ($WS_LAST_CAUSE) and recovered automatically via $WS_LAST_ACTION at $rec_at. Evidence saved to $WATCH_EVIDENCE_FILE." || log "Watch: auto-recovery notice could not be delivered."
        fi
      fi
      WS_FAILS=0 WS_DOWN_SINCE="" WS_ACTIVE_ID="" WS_ATTEMPTS=0 WS_PAGED=0 WS_EVIDENCE_TAKEN=0 WS_RECOVERY_DONE=0
      watch_write_state
      watch_write_outbox "healthy"
      return 0
    fi
    # Recovery did not succeed yet:
    # - Timeout or exhausted recovery budget: stop recovering for this outage and alert once (if not already paged).
    # - Precondition refusal (W_ACTION=none, e.g. proxy_include_missing): alert once, but keep
    #   WS_RECOVERY_DONE=0 so recovery runs automatically if the precondition clears on a later tick.
    if ((W_TIMEOUT == 1)) || ((WS_ATTEMPTS >= WATCH_MAX_ATTEMPTS || daily >= WATCH_MAX_DAILY)); then
      WS_RECOVERY_DONE=1
      if ((W_TIMEOUT == 1)); then
        WS_LAST_CAUSE="${WS_LAST_CAUSE}_timeout"
        if ((WS_PAGED == 0)); then
          log "Watch: recovery command timed out ($WS_LAST_CAUSE via $WS_LAST_ACTION); sending alert."
          watch_deliver_down_alert "Boss Man is down (recovery timed out)" \
            "Boss Man has been down since $WS_DOWN_SINCE (cause: $WS_LAST_CAUSE; tried: $WS_LAST_ACTION, timed out). Check on the host: docker compose ps, journalctl -u docker -n 50, and $WATCH_EVIDENCE_FILE."
        else
          WS_LAST_OUTCOME="alerted"
          log "Watch: recovery command timed out ($WS_LAST_CAUSE via $WS_LAST_ACTION); outage alert already sent."
        fi
      else
        if ((WS_PAGED == 0)); then
          log "Watch: recovery failed ($WS_LAST_CAUSE via $WS_LAST_ACTION, attempts $WS_ATTEMPTS/$WATCH_MAX_ATTEMPTS, daily $daily/$WATCH_MAX_DAILY); sending alert."
          watch_deliver_down_alert "Boss Man is down (recovery failed)" \
            "Boss Man has been down since $WS_DOWN_SINCE (cause: $WS_LAST_CAUSE; tried: $WS_LAST_ACTION, $WS_ATTEMPTS/$WATCH_MAX_ATTEMPTS attempts). Check on the host: docker compose ps, docker compose logs --tail 50, and $WATCH_EVIDENCE_FILE."
        else
          WS_LAST_OUTCOME="alerted"
          log "Watch: recovery failed ($WS_LAST_CAUSE via $WS_LAST_ACTION, attempts $WS_ATTEMPTS/$WATCH_MAX_ATTEMPTS, daily $daily/$WATCH_MAX_DAILY); outage alert already sent."
        fi
      fi
    elif [[ $W_ACTION == none ]]; then
      if ((WS_PAGED == 0)); then
        log "Watch: recovery refused ($WS_LAST_CAUSE, no container touched); sending alert."
        watch_deliver_down_alert "Boss Man is down (recovery failed)" \
          "Boss Man has been down since $WS_DOWN_SINCE (cause: $WS_LAST_CAUSE; no container restart was attempted). Check on the host: docker compose ps, docker compose logs --tail 50, and $WATCH_EVIDENCE_FILE."
      fi
    else
      ((WS_PAGED == 1)) || WS_LAST_OUTCOME="ongoing"
      log "Watch: recovery attempt $WS_ATTEMPTS/$WATCH_MAX_ATTEMPTS did not restore leader yet; will retry next minute."
    fi
    watch_write_state
    watch_write_outbox "down"
    return 0
  fi

  # Recovery budget exhausted (daily cap, WATCH_MAX_ATTEMPTS=0, or retrying a previously undelivered outage alert).
  WS_RECOVERY_DONE=1
  WS_LAST_CAUSE="${WS_LAST_CAUSE:-server_down}"
  [[ -n $WS_LAST_ACTION ]] || WS_LAST_ACTION="none"
  if ((WS_PAGED == 0)); then
    local alert_title="Boss Man is down (restart cap reached)"
    case $WS_LAST_CAUSE in
      *_timeout) alert_title="Boss Man is down (recovery timed out)" ;;
      wrong_colour_leading | proxy_include_missing) alert_title="Boss Man is down (recovery failed)" ;;
    esac
    log "Watch: alerting without restarting (cause: $WS_LAST_CAUSE, attempts $WS_ATTEMPTS/$WATCH_MAX_ATTEMPTS outage, $daily/$WATCH_MAX_DAILY daily)."
    watch_deliver_down_alert "$alert_title" \
      "Boss Man has been down since $WS_DOWN_SINCE (cause: $WS_LAST_CAUSE; $WATCH_PROBE_WHY; automatic restarts $WS_ATTEMPTS/$WATCH_MAX_ATTEMPTS this outage, $daily/$WATCH_MAX_DAILY in 24h). Check on the host: docker compose ps and $WATCH_EVIDENCE_FILE."
  fi
  watch_write_state
  watch_write_outbox "down"
  return 0
}

watch_tick() {
  (
    if ((!DRY)); then
      _u="$(umask)"; umask 077
      exec 8>"$D/watch.lock"
      umask "$_u"
      chmod 600 "$D/watch.lock" 2>/dev/null || true
      flock -n 8 || exit 0
    fi
    watch_tick_inner
  )
}

# Always-on watchman (DR-020 Part H): runs BEFORE $D/lock so a long or hung deploy never silences it.
if ((!ROLLBACK && !ACK && !FACTS && WATCH_ENABLED == 1)); then
  watch_tick || true
fi

# BOS-3064: the lock file is mode 600. flock(2) works on a read-only descriptor, so with the file readable by others any
# local user could hold the lock (`flock "$D/lock" sleep infinity`) and stop every tick and --rollback. Created under umask
# 077; the chmod fixes a file an older copy made at 644 (it also runs when we then fail to get the lock, so a host whose
# lock is held still ends up closed). Nothing but the deployer's own user and the by-hand scripts (root) open it.
_umask="$(umask)"; umask 077
exec 9>"$D/lock"
umask "$_umask"; unset _umask
chmod 600 "$D/lock" 2>/dev/null || true
if ((ROLLBACK)); then flock -w 120 9 || { echo "ERROR: another deployer run holds the lock; try again in a minute." >&2; exit 1; }
else flock -n 9 || exit 0; fi # a run is already going; the next minute tries again
trap on_exit EXIT
sweep_stale_report_runs || true

# BOS-986: a by-hand look at what this host says about itself, on the same terms as a tick, but no request is read
# and no deploy runs. It holds the lock while it writes (so it never races a tick's own report), and writes
# outbox/host.json exactly as a tick would, so a fix's effect can be checked straight away without waiting a minute for
# the next cron run. (BOS-2890: without root, scripts/host-report.sh does the same and is the one to run once the host
# has it.)
if [[ ${FACTS:-0} == 1 ]]; then
  write_host_facts || { echo "ERROR: could not write $OUTBOX/host.json (the reason is above)." >&2; exit 1; }
  echo "Wrote $OUTBOX/host.json"
  exit 0
fi

main
