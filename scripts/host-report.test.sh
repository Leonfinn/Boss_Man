#!/usr/bin/env bash
# Checks scripts/host-report.sh (BOS-2890): the "This host" report that runs without root, the two places it meets
# the root deployer (root's docker reads, and root's check of the report before publishing), and the deployer's
# --self-check and --report modes. Nothing here touches docker, the network or a real host.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
# test-lines-ok: the redirect only keeps `cat` from complaining about a missing file; the content is still printed and asserted on
has() { grep -qF -- "$2" "$1" || fail "$1 lacks: $2 (has: $(cat "$1" 2>/dev/null))"; }
hasnt() { grep -qF -- "$2" "$1" >"$T/got" || true; [[ ! -s $T/got ]] || fail "$1 should not have: $2 (has: $(cat "$T/got"))"; }

# 1. The facts are built in ONE place, this reporter (Rod, round 7): the deployer, which runs as root, holds none of
# that code, so a fix to what the report says never changes a script that runs as administrator.
for fn in host_extra_facts docker_read env_value file_sha256 PORT_KEYS; do
  if grep -nE "^[[:space:]]*($fn\(\)|$fn=)" "$here/host-deployer.sh"; then fail "host-deployer.sh still defines $fn: the report's facts belong to host-report.sh only"; fi
done
grep -q 'DEPLOYER_FACTS_END' "$here/host-deployer.sh" && fail "host-deployer.sh still marks a copied facts block"
grep -q '^host_extra_facts() {' "$here/host-report.sh" || fail "host-report.sh does not build the facts"

# 2. Both files parse, and the reporter needs no root and no docker to be written at all.
bash -n "$here/host-report.sh" || fail "host-report.sh does not parse"
bash -n "$here/host-deployer.sh" || fail "host-deployer.sh does not parse"
# The reporter never runs a deploy, a build or a check script, and asks for no privilege.
grep -nE '^\s*(sudo|doas)\b' "$here/host-report.sh" && fail "host-report.sh asks for root"
grep -nE '(deploy|rebuild-live|update-runner)\.sh' "$here/host-report.sh" | grep -v '^\s*[0-9]*:.*#' && fail "host-report.sh runs a deploy script"

# --- a checkout shaped like a real install: <install>/src/scripts and <install>/deployer ---
I="$T/install"; mkdir -p "$I/src/scripts" "$I/src/apps/server" "$I/deployer/inbox" "$I/deployer/outbox" "$I/deployer/state"
mkdir -p "$T/bin"
# BOS-2890: the reporter sets a fixed PATH of its own, and only the first executable on a PATH is run, so the tests
# point that one line at a fake-docker folder (fakes for docker, ssh and tailscale live there) instead of the system.
sed "s#^export PATH=.*#export PATH=$T/bin:\$PATH#" "$here/host-report.sh" >"$I/src/scripts/host-report.sh"
chmod +x "$I/src/scripts/host-report.sh"
printf '#!/usr/bin/env bash\n' >"$I/src/scripts/deploy.sh"
cp "$here/host-deployer.sh" "$I/src/scripts/host-deployer.sh"
printf 'a\n' >"$I/src/apps/server/a"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q -b main "$I/src"; git -C "$I/src" add -A; git -C "$I/src" commit -qm base
# BOS-2890: the probe says "failed" for any origin it can reach but not read, an ssh one OR a plain path (a local
# folder, as a test uses). Give it a real-looking ssh origin so the failed-read case is what is exercised, and
# reassign a file origin further down for the "other" case.
printf 'mine\n' >"$I/secret.key"
git -C "$I/src" remote add origin "ssh://git@git.example.test/repo.git"
git -C "$I/src" config core.sshCommand "ssh -i $I/secret.key -o BatchMode=yes -o ConnectTimeout=2"
unset BOSSMAN_DEPLOYER BOSSMAN_BACKUP_DIR BOSSMAN_DATA

# 2a. The one coupling left between the two scripts (Rod, round 7): root makes the docker reads (report_docker_facts in
# the deployer) and records each under dk_key of its arguments, and the reporter's docker_read looks each up by the
# same key. A read the reporter asks for that root does not record is a fact that silently goes missing on every real
# host, so: run the reporter by hand against a fake docker that logs the key of every call, run root's real
# report_docker_facts against the same fake, and require every key the reporter asked for to be one root recorded.
# The fake answers with a stopped server, an unhealthy database, an ntfy container and a running tailscale, so every
# branch of the reads (exit codes, restart policy, health, networks, metrics, add-ons) is taken.
K="$T/keys"; mkdir -p "$K/bin" "$K/root"
cat >"$K/bin/docker" <<'FAKE'
#!/usr/bin/env bash
printf 'docker.%s\n' "$(printf '%s\0' "$@" | sha256sum | cut -c1-24)" >>"$FAKE_DOCKER_LOG"
case "$*" in
  "ps -a --format "*)
    # BOS-4108 review: one unfiltered listing, including a network guard (only boss-man.netguard, no Compose/launcher/
    # install label) and a plain `docker run` container, so both are in Other containers and the total.
    printf 'abc123def456\tbm-server-1\texited\tboss-man\tserver\t-\t-\t-\n'
    printf 'abc123def457\tbm-db-1\trunning\tboss-man\tdb\t-\t-\t-\n'
    printf 'abc123def458\tbm-netguard\trunning\t-\t-\t-\t-\t-\n'
    printf 'abc123def459\tbm-plain\trunning\t-\t-\t-\t-\t-\n' ;;
  "ps -a --filter label=com.docker.compose.project --format "*)
    printf 'abc123def456\tbm-server-1\texited\tExited (1) 2 hours ago\t2 hours ago\tboss-man\tserver\t-\t-\n'
    printf 'abc123def457\tbm-db-1\trunning\tUp 2 hours (unhealthy)\t2 hours ago\tboss-man\tdb\t-\t-\n' ;;
  "ps -a --filter label=boss-man.launcher=1 --format "*) ;;
  "ps -a --filter label=com.bossman.install --format "*) ;;
  "ps -aq --filter label=com.docker.compose.project") printf 'abc123def456\nabc123def457\n' ;;
  "stats --no-stream --format "*)
    # BOS-4108: bm-server-1 is stopped (0 in use), bm-db-1 uses 300MiB of 1GiB; the netguard and plain container too.
    printf 'abc123def456\tbm-server-1\t0B / 0B\n'
    printf 'abc123def457\tbm-db-1\t300MiB / 1GiB\n'
    printf 'abc123def458\tbm-netguard\t2MiB / 4GiB\n'
    printf 'abc123def459\tbm-plain\t5MiB / 15GiB\n' ;;
  "inspect -f {{.LogPath}}|"*)
    case "${*: -1}" in
      # bm-server-1's json-file log has no size limit (max-size unset) and no memory limit; bm-db-1 has 10m and 1GiB.
      abc123def456) printf '/var/lib/docker/containers/abc123def456/abc123def456-json.log|json-file|<no value>|0|boss-man|server|<no value>|<no value>|<no value>\n' ;;
      abc123def457) printf '/var/lib/docker/containers/abc123def457/abc123def457-json.log|json-file|10m|1073741824|boss-man|db|<no value>|<no value>|<no value>\n' ;;
      abc123def458) printf '/var/lib/docker/containers/abc123def458/log|json-file|10m|4294967296|-|-|-|-|-\n' ;;
      abc123def459) printf '/var/lib/docker/containers/abc123def459/log|json-file|10m|0|-|-|-|-|-\n' ;;
    esac ;;
  "ps --filter label=com.docker.compose.service=ntfy --format {{.Names}}") echo bm-ntfy-1 ;;
  # BOS-4512: this project's launchers: the staging stack's (labelled) built from one commit, this install's from another.
  "ps --filter label=com.docker.compose.project=boss-man --filter label=com.docker.compose.service=launcher --format "*) printf 'staging %s\n- %s\n' "$(printf 'a%.0s' {1..40})" "$(printf 'b%.0s' {1..40})" ;;
  # ...and every project's, where a second install's launcher comes first: it must not close this install's step.
  "ps --filter label=com.docker.compose.service=launcher --format "*) printf -- '- %s\n' "$(printf 'c%.0s' {1..40})" ;;
  "ps --filter label=com.docker.compose.service=server --format {{.ID}}") echo abc123def456 ;;
  "ps --filter label=com.docker.compose.service=server-"*) ;;
  "ps -a --filter label=com.docker.compose.service=tailscale --format {{.ID}} {{.State}}") echo 'fedcba987654 running' ;;
  "ps -a --filter label=com.docker.compose.service="*) ;;
  "volume ls --filter label=com.docker.compose.volume="*) ;;
  "inspect -f {{range "*) echo bm_default ;;
  "inspect -f {{.State.Health.FailingStreak}}"*) printf '3\n1 "probe failed"\n' ;;
  "inspect -f {{.HostConfig.RestartPolicy.Name}}"*) echo unless-stopped ;;
  "inspect -f {{.State.StartedAt}}"*) echo 2026-01-01T00:00:00Z ;;
  "exec bm-ntfy-1 "*) echo 'ntfy_subscribers_total 2' ;;
  "system df --format "*) printf 'Images\t40.5GB\t12GB (29%%)\nBuild Cache\t30GB\t30GB (100%%)\nLocal Volumes\t5GB\t1GB (20%%)\nContainers\t2GB\t500MB (24%%)\n' ;;
  *) echo 0 ;;
esac
FAKE
chmod +x "$K/bin/docker"
# Both sides wrap each docker read in `timeout 10`, and root records nothing for a read that ran out of time, while the
# fake has already logged the reporter's ask. On a busy machine (a full check once took 9 minutes for the shell tests)
# two of root's reads overran and this comparison failed with no read missing from the code. So in this comparison the
# fake docker has no time limit; any other command keeps the real `timeout`. What it still catches: a read the
# reporter makes that root's code never makes.
# shellcheck disable=SC2016 # the fake's own script text, expanded when the fake runs
printf '#!/usr/bin/env bash\n[[ ${1:-} =~ ^[0-9]+$ && ${2:-} == docker ]] && { shift; exec "$@"; }\nexec %q "$@"\n' "$(command -v timeout)" >"$K/bin/timeout"
chmod +x "$K/bin/timeout"
# The fake has no real `timeout` in it; if `timeout` resolves to this script, it drops the limit for docker. Check that
# it does before relying on it: on a machine where `timeout` is a builtin or a shell function `command -v` hands back no
# path to run, the wrapper would not mean what the comparison below assumes, and a real limit could kill root's reads
# under load and report a phantom "missing read". This fails loudly with the reason instead.
fake_timeout="$(env PATH="$K/bin:$PATH" bash -c 'command -v timeout' 2>/dev/null || true)" # test-lines-ok: the result is asserted below; a machine with no timeout prints nothing, which is the case it names
[[ -x "$K/bin/timeout" && $fake_timeout == "$K/bin/timeout" ]] \
  || fail "the fake docker timeout did not take effect (timeout resolves to '$fake_timeout'); the parity check needs a real timeout binary on PATH"
sed "s#^export PATH=.*#export PATH=$K/bin:\$PATH#" "$here/host-report.sh" >"$I/src/scripts/host-report-keys.sh"
: >"$K/reporter.log"
(cd "$I/src" && FAKE_DOCKER_LOG="$K/reporter.log" BOSSMAN_REPORT_OUT=- bash scripts/host-report-keys.sh >"$K/by-hand.json" 2>"$K/err") || { cat "$K/err"; fail "the reporter failed against the fake docker"; }
asked="$(sort -u "$K/reporter.log")"
[[ $(wc -l <<<"$asked") -ge 12 ]] || fail "the reporter made too few docker reads to compare ($(wc -l <<<"$asked")); the fake docker no longer takes every branch"
# One folder per awk this machine has, each holding that awk as `awk` (Debian and Ubuntu ship mawk, others gawk or
# busybox). BOS-3230: root's read list once used an awk regex with {6,64}, which mawk 1.3.4 cannot read, so on a
# machine whose awk is mawk root recorded no per-container read and this comparison failed there only.
awk_dirs=()
for a in mawk gawk original-awk busybox awk; do
  p="$(command -v "$a" || true)"; [[ -n $p ]] || continue
  mkdir -p "$T/awk-$a"
  if [[ $a == busybox ]]; then
    busybox awk 'BEGIN { exit 0 }' </dev/null || continue
    printf '#!/bin/sh\nexec %q awk "$@"\n' "$p" >"$T/awk-$a/awk"; chmod +x "$T/awk-$a/awk"
  else
    ln -s "$p" "$T/awk-$a/awk"
  fi
  awk_dirs+=("$T/awk-$a")
done
((${#awk_dirs[@]} > 0)) || fail "no awk found to test with"
# One parity pass: run root's own function against the fake into a fresh folder, under the given awk folder, and return
# the keys the reporter asked for that root never recorded. A real gap (a read the reporter makes but root's code never
# makes) is deterministic, so it shows on every pass; a single rare miss (a read that did not finish on a heavily loaded
# machine) does not. So each awk's comparison is run three times and only fails when a key is missing every time, so a
# one-off miss cannot fail the build while a real one still does. (Three, not two: a full check has been seen to lose
# this same two-read pair of the second container twice under load, so two passes were not enough.)
root_parity() { # awkdir dir out-file -> prints the missing keys
  local awkdir=$1 dir=$2 log=$3
  mkdir -p "$dir"
  (
    eval "$(sed -n '/^ADDON_SERVICES=/p;/^have_docker()/p;/^dk_key()/p;/^report_docker_facts() {/,/^}/p' "$here/host-deployer.sh")"
    declare -F report_docker_facts >/dev/null || fail "report_docker_facts is not in host-deployer.sh"
    mkdir -p "$dir/state"
    PATH="$awkdir:$K/bin:$PATH" STATE="$dir/state" FAKE_DOCKER_LOG="$log" report_docker_facts "$dir"
  )
  local recorded
  recorded="$(cd "$dir" && find . -name 'docker.*.txt' | sed 's#^\./##; s#\.txt$##' | sort -u)"
  comm -23 <(printf '%s\n' "$asked") <(printf '%s\n' "$recorded")
}
# Root's own function, taken from the deployer as it is (with the add-on list and the two helpers it uses), run once
# under each awk. The last run (the machine's own `awk`) leaves the reads in $K/root that the steps below hand over.
for d in "${awk_dirs[@]}"; do
  a="${d##*/awk-}"
  rm -rf "$K/root"; mkdir -p "$K/root"; : >"$K/root.log"
  missing="$(root_parity "$d" "$K/root" "$K/root.log")"
  for pass in 2 3; do
    [[ -z $missing ]] && break
    rm -rf "$K/root"; : >"$K/root$pass.log"
    missing="$(root_parity "$d" "$K/root" "$K/root$pass.log")"
  done
  [[ -z $missing ]] || fail "with $a as awk, the reporter asks for docker reads root never records (add them to report_docker_facts in host-deployer.sh, and keep its awk portable): $missing"
done
# And handed root's reads, the reporter says the same about the containers as when it read docker itself.
(cd "$I/src" && FAKE_DOCKER_LOG="$K/handed.log" BOSSMAN_REPORT_DOCKER_DIR="$K/root" BOSSMAN_REPORT_PROBE=failed BOSSMAN_REPORT_OUT=- bash scripts/host-report-keys.sh >"$K/handed.json" 2>"$K/err") || { cat "$K/err"; fail "the reporter failed on root's recorded reads"; }
[[ ! -s $K/handed.log ]] || fail "handed root's reads, the reporter still ran docker itself"
for part in '"container_status": {' '"restart_counts": {' '"addons": {' '"ntfy": {'; do
  a="$(grep -oF -- "$part" "$K/by-hand.json" >/dev/null && grep -o -- "${part}[^}]*" "$K/by-hand.json" | head -n 1)"
  b="$(grep -o -- "${part}[^}]*" "$K/handed.json" | head -n 1 || true)"
  [[ -n $a ]] || fail "the by-hand report has no $part section"
  [[ $a == "$b" ]] || fail "handed root's reads, the $part section differs: by hand '$a', handed '$b'"
done
grep -qF '"unhealthy": 1' "$K/handed.json" || fail "the fake docker's unhealthy database was not counted"
# 2b-2. BOS-4108: each container's memory in use, memory limit and log limit, and (from root's stat of the log file)
# its log size. bm-db-1 uses 300MiB of a 1GiB limit and its log has a 10m limit; bm-server-1 is stopped and its log
# driver keeps no file. The section is the same by hand and handed root's reads (the parity above covers it).
has "$K/by-hand.json" '"containers": {"bm-server-1": {"memoryBytes": 0, "project": "boss-man", "service": "server"}, "bm-db-1": {"memoryBytes": 314572800, "memoryLimitBytes": 1073741824, "logLimitBytes": 10485760, "project": "boss-man", "service": "db"}, "bm-netguard": {"memoryBytes": 2097152, "memoryLimitBytes": 4294967296, "logLimitBytes": 10485760}, "bm-plain": {"memoryBytes": 5242880, "logLimitBytes": 10485760}}'
has "$K/handed.json" '"containers": {"bm-server-1": {"memoryBytes": 0, "project": "boss-man", "service": "server"}, "bm-db-1": {"memoryBytes": 314572800, "memoryLimitBytes": 1073741824, "logLimitBytes": 10485760, "project": "boss-man", "service": "db"}, "bm-netguard": {"memoryBytes": 2097152, "memoryLimitBytes": 4294967296, "logLimitBytes": 10485760}, "bm-plain": {"memoryBytes": 5242880, "logLimitBytes": 10485760}}'
# Handed root's log sizes, each container's log size is carried, and no empty no-log-limit check fact is written (the
# panel reads the limit from each container's logLimitBytes; BOS-4108 security review).
(cd "$I/src" && BOSSMAN_REPORT_DOCKER_DIR="$K/root" BOSSMAN_REPORT_PROBE=failed BOSSMAN_REPORT_LOG_SIZES=$'abc123def456 2048\nabc123def457 4096' BOSSMAN_REPORT_OUT=- bash scripts/host-report.sh >"$K/logs.json" 2>"$K/err") || { cat "$K/err"; fail "the reporter failed with root's log sizes handed over (BOS-4108)"; }
has "$K/logs.json" '"bm-db-1": {"memoryBytes": 314572800, "memoryLimitBytes": 1073741824, "logBytes": 4096, "logLimitBytes": 10485760, "project": "boss-man", "service": "db"}'
has "$K/logs.json" '"bm-server-1": {"memoryBytes": 0, "logBytes": 2048, "project": "boss-man", "service": "server"}'
hasnt "$K/logs.json" '"container_memory"'
# A failed stats read must not publish every container as 0 bytes in use. docker_read_ok tells failure from an empty
# answer, and the reporter leaves the containers section out (BOS-4108 review: Rex and Dougal).
SF="$T/sfail"; mkdir -p "$SF/bin"
cat >"$SF/bin/docker" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  "ps -a --format "*) printf 'abc123def456\tbm-server-1\trunning\tboss-man\tserver\t-\t-\t-\n' ;;
  "stats --no-stream --format "*) exit 1 ;;
  "inspect -f {{.LogPath}}|"*) printf '/var/lib/docker/containers/abc123def456/log|json-file|10m|1073741824|boss-man|server|<no value>|<no value>|<no value>\n' ;;
  *) exit 0 ;;
esac
FAKE
chmod +x "$SF/bin/docker"
sed "s#^export PATH=.*#export PATH=$SF/bin:\$PATH#" "$here/host-report.sh" >"$I/src/scripts/host-report-sfail.sh"
(cd "$I/src" && BOSSMAN_REPORT_OUT=- bash scripts/host-report-sfail.sh >"$T/sfail.json" 2>"$T/sfail.err") || { cat "$T/sfail.err"; fail "a failing docker stats made the whole report fail (BOS-4108)"; }
hasnt "$T/sfail.json" '"containers":'
hasnt "$T/sfail.json" '"memoryBytes":'
rm -f "$I/src/scripts/host-report-sfail.sh"
# BOS-4108 review: one container whose figure Docker cannot read ("-- / --") and a running one with no stats row must
# have no memoryBytes at all (never 0); a stopped container with no stats row is known stopped, so it reads 0.
UF="$T/unread"; mkdir -p "$UF/bin"
cat >"$UF/bin/docker" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  "ps -a --format "*)
    printf 'abc123def456\tbm-stopped\texited\t-\t-\t-\t-\t-\n'
    printf 'abc123def457\tbm-bad\trunning\t-\t-\t-\t-\t-\n'
    printf 'abc123def458\tbm-missing\trunning\t-\t-\t-\t-\t-\n'
    printf 'abc123def459\tbm-good\trunning\t-\t-\t-\t-\t-\n' ;;
  "stats --no-stream --format "*)
    printf 'abc123def457\tbm-bad\t-- / --\n'
    printf 'abc123def459\tbm-good\t10MiB / 1GiB\n' ;;
  "inspect -f {{.LogPath}}|"*) printf '|json-file|<no value>|0|-|-|-|-|-\n' ;;
  *) exit 0 ;;
esac
FAKE
chmod +x "$UF/bin/docker"
sed "s#^export PATH=.*#export PATH=$UF/bin:\$PATH#" "$here/host-report.sh" >"$I/src/scripts/host-report-unread.sh"
(cd "$I/src" && BOSSMAN_REPORT_OUT=- bash scripts/host-report-unread.sh >"$UF/report.json" 2>"$UF/err") || { cat "$UF/err"; fail "an unreadable container figure made the whole report fail (BOS-4108)"; }
has "$UF/report.json" '"containers": {"bm-stopped": {"memoryBytes": 0}, "bm-bad": {}, "bm-missing": {}, "bm-good": {"memoryBytes": 10485760}}'
rm -f "$I/src/scripts/host-report-unread.sh"
# 2b-3. BOS-4108: the same fields on an image install, whose containers come from three places: Compose (database, proxy,
# backup, updater), the launcher (each runner and its network guard) and the updater's own label (server colours,
# launcher, helpers). The stand-in docker also reports the host's total as stats' limit for a container with no limit;
# the report must leave that out and take only a configured limit from inspect. Root stats each log file itself.
IM="$T/image"; mkdir -p "$IM/src/scripts" "$IM/src/apps/server" "$IM/deployer/inbox" "$IM/deployer/outbox" "$IM/deployer/state" "$IM/bin" "$IM/logs"
sed "s#^export PATH=.*#export PATH=$IM/bin:\$PATH#" "$here/host-report.sh" >"$IM/src/scripts/host-report.sh"
chmod +x "$IM/src/scripts/host-report.sh"
cp "$here/host-deployer.sh" "$IM/src/scripts/host-deployer.sh"
printf 'a\n' >"$IM/src/apps/server/a"
git init -q -b main "$IM/src"; git -C "$IM/src" add -A; git -C "$IM/src" commit -qm base
head -c 5000 /dev/zero >"$IM/logs/db.log"
head -c 7000 /dev/zero >"$IM/logs/proxy.log"
head -c 6000 /dev/zero >"$IM/logs/runner.log"
head -c 100 /dev/zero >"$IM/logs/guard.log"
head -c 8000 /dev/zero >"$IM/logs/server.log"
head -c 9000 /dev/zero >"$IM/logs/launcher.log"
cat >"$IM/bin/docker" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  "ps -a --format "*)
    printf 'aa11bb22cc01\tboss-man-db-1\trunning\tboss-man\tdb\t-\t-\tboss-man\n'
    printf 'aa11bb22cc02\tboss-man-proxy-1\trunning\tboss-man\tproxy\t-\t-\tboss-man\n'
    printf 'aa11bb22cc03\tboss-man-runner-app-co\trunning\t-\t-\t-\t1\tboss-man\n'
    printf 'aa11bb22cc04\tboss-man-netguard-app-co\trunning\t-\t-\t-\t-\tboss-man\n'
    printf 'aa11bb22cc05\tboss-man-server-blue\trunning\t-\t-\t-\t-\tboss-man\n'
    printf 'aa11bb22cc06\tboss-man-launcher\trunning\t-\t-\t-\t-\tboss-man\n' ;;
  "ps -aq --filter label=com.docker.compose.project") printf 'aa11bb22cc01\naa11bb22cc02\n' ;;
  "stats --no-stream --format "*)
    printf 'aa11bb22cc01\tboss-man-db-1\t400MiB / 1GiB\n'
    printf 'aa11bb22cc02\tboss-man-proxy-1\t20MiB / 15.6GiB\n'
    printf 'aa11bb22cc03\tboss-man-runner-app-co\t1500MiB / 4GiB\n'
    printf 'aa11bb22cc04\tboss-man-netguard-app-co\t1MiB / 15.6GiB\n'
    printf 'aa11bb22cc05\tboss-man-server-blue\t300MiB / 2GiB\n'
    printf 'aa11bb22cc06\tboss-man-launcher\t30MiB / 15.6GiB\n' ;;
  "inspect -f {{.LogPath}}|"*)
    case "${*: -1}" in
      aa11bb22cc01) printf '%s|json-file|10m|1073741824|boss-man|db|<no value>|<no value>|boss-man\n' "$FAKE_LOGS/db.log" ;;
      aa11bb22cc02) printf '%s|json-file|<no value>|0|boss-man|proxy|<no value>|<no value>|boss-man\n' "$FAKE_LOGS/proxy.log" ;;
      aa11bb22cc03) printf '%s|json-file|10m|4294967296|<no value>|<no value>|<no value>|1|boss-man\n' "$FAKE_LOGS/runner.log" ;;
      aa11bb22cc04) printf '%s|json-file|<no value>|0|<no value>|<no value>|<no value>|<no value>|boss-man\n' "$FAKE_LOGS/guard.log" ;;
      aa11bb22cc05) printf '%s|json-file|10m|2147483648|<no value>|<no value>|<no value>|<no value>|boss-man\n' "$FAKE_LOGS/server.log" ;;
      aa11bb22cc06) printf '%s|json-file|10m|0|<no value>|<no value>|<no value>|<no value>|boss-man\n' "$FAKE_LOGS/launcher.log" ;;
    esac ;;
  *) exit 0 ;;
esac
FAKE
chmod +x "$IM/bin/docker"
# Root's own reads over the image install's three listings, then root's stat of each log file.
(
  eval "$(sed -n '/^ADDON_SERVICES=/p;/^have_docker()/p;/^dk_key()/p;/^report_docker_facts() {/,/^}/p' "$here/host-deployer.sh")"
  declare -F report_docker_facts >/dev/null || fail "report_docker_facts is not in host-deployer.sh"
  mkdir -p "$IM/root/state"
  PATH="$IM/bin:$PATH" FAKE_LOGS="$IM/logs" STATE="$IM/root/state" report_docker_facts "$IM/root"
)
has "$IM/root/state/report-log-sizes.txt" 'aa11bb22cc03 6000'
has "$IM/root/state/report-log-sizes.txt" 'aa11bb22cc05 8000'
(cd "$IM/src" && FAKE_LOGS="$IM/logs" BOSSMAN_REPORT_DOCKER_DIR="$IM/root" BOSSMAN_REPORT_PROBE=failed BOSSMAN_REPORT_LOG_SIZES="$(cat "$IM/root/state/report-log-sizes.txt")" BOSSMAN_REPORT_OUT=- bash scripts/host-report.sh >"$IM/handed.json" 2>"$IM/err") || { cat "$IM/err"; fail "the reporter failed on the image install's containers (BOS-4108)"; }
has "$IM/handed.json" '"containers": {"boss-man-db-1": {"memoryBytes": 419430400, "memoryLimitBytes": 1073741824, "logBytes": 5000, "logLimitBytes": 10485760, "project": "boss-man", "service": "db", "install": "boss-man"}, "boss-man-proxy-1": {"memoryBytes": 20971520, "logBytes": 7000, "project": "boss-man", "service": "proxy", "install": "boss-man"}, "boss-man-runner-app-co": {"memoryBytes": 1572864000, "memoryLimitBytes": 4294967296, "logBytes": 6000, "logLimitBytes": 10485760, "install": "boss-man", "launcher": true}, "boss-man-netguard-app-co": {"memoryBytes": 1048576, "logBytes": 100, "install": "boss-man"}, "boss-man-server-blue": {"memoryBytes": 314572800, "memoryLimitBytes": 2147483648, "logBytes": 8000, "logLimitBytes": 10485760, "install": "boss-man"}, "boss-man-launcher": {"memoryBytes": 31457280, "logBytes": 9000, "logLimitBytes": 10485760, "install": "boss-man"}}'
hasnt "$IM/handed.json" '"container_memory"'
# By hand, with no root, the memory, memory limit, log limit and labels still show; log sizes come only from root's stat.
(cd "$IM/src" && FAKE_LOGS="$IM/logs" BOSSMAN_REPORT_PROBE=failed BOSSMAN_REPORT_OUT=- bash scripts/host-report.sh >"$IM/by-hand.json" 2>"$IM/err") || { cat "$IM/err"; fail "the reporter failed by hand on the image install (BOS-4108)"; }
has "$IM/by-hand.json" '"boss-man-server-blue": {"memoryBytes": 314572800, "memoryLimitBytes": 2147483648, "logLimitBytes": 10485760, "install": "boss-man"}'
# BOS-4512: the launcher image's source commit (its image label) is in the report, by hand and handed root's read; the staging
# stack's launcher (carrying boss-man.stack) is never taken for this install's.
LAUNCHER_B="$(printf 'b%.0s' {1..40})"
has "$K/by-hand.json" "\"launcher\": {\"imageCommit\": \"$LAUNCHER_B\"}"
has "$K/handed.json" "\"launcher\": {\"imageCommit\": \"$LAUNCHER_B\"}"
! grep -qF -- "$(printf 'a%.0s' {1..40})" "$K/by-hand.json" || fail "the staging stack's launcher commit was reported as this install's"
# 2c. BOS-2919: Docker's disk use from `docker system df`. The fake reports all four types with sizes and reclaimable; the
# section names each with its size and reclaimable in bytes (40.5GB -> 40500000000, 12GB (29%) -> 12000000000). By hand
# (docker itself) and handed root's read, the section is the same, so it is part of the parity above.
has "$K/by-hand.json" '"docker": {"images": {"size": 40500000000, "reclaimable": 12000000000}, "buildCache": {"size": 30000000000, "reclaimable": 30000000000}, "volumes": {"size": 5000000000, "reclaimable": 1000000000}, "containers": {"size": 2000000000, "reclaimable": 500000000}}'
has "$K/handed.json" '"docker": {"images": {"size": 40500000000, "reclaimable": 12000000000}'
hasnt "$K/handed.json" '"docker": {"probeWhy"'
# The once-a-day guard lives in root's read (report_docker_facts): its cache file and day stamp are written under state/.
grep -q 'report-docker-df.txt' "$here/host-deployer.sh" || fail "root's docker read has no once-a-day cache for docker system df (BOS-2919)"
# A docker that fails (or reports nothing) leaves the section out with a reason, and the rest of the report is untouched.
KF="$T/kfail"; mkdir -p "$KF/bin"; printf '#!/usr/bin/env bash\ncase "$*" in "system df --format "*) exit 1 ;; *) printf "abc123def456\\tbm-db-1\\trunning\\tUp 2 hours (healthy)\\t2 hours ago\\tbm\\tdb\\t-\\t-\\n" ;; esac\n' >"$KF/bin/docker"; chmod +x "$KF/bin/docker"
sed "s#^export PATH=.*#export PATH=$KF/bin:\$PATH#" "$here/host-report.sh" >"$I/src/scripts/host-report-kfail.sh"
(cd "$I/src" && BOSSMAN_REPORT_OUT=- bash scripts/host-report-kfail.sh >"$T/kfail.json" 2>"$T/kfail.err") || { cat "$T/kfail.err"; fail "a failing docker system df made the whole report fail (BOS-2919)"; }
has "$T/kfail.json" '"docker": {"probeWhy":'
hasnt "$T/kfail.json" '"docker": {"images"'
has "$T/kfail.json" '"container_status": {' # the rest of the report is still there
rm -f "$I/src/scripts/host-report-keys.sh" "$I/src/scripts/host-report-kfail.sh"

# 2d. BOS-2919: `report_docker_facts` reads `docker system df` at most once a day, does not retry a failed read every
# tick, and never publishes a cache from another day (Dougal's infra review). Run the real function against a fake
# docker that counts its `system df` calls, with a fake `date` that we set to control the day and the attempt hour.
DD="$T/dfday"; mkdir -p "$DD/bin" "$DD/facts"
cat >"$DD/bin/docker" <<'FAKE'
#!/usr/bin/env bash
if [[ $1 == system && $2 == df ]]; then
  printf 'system df\n' >>"$FAKE_DF_CALLS"
  [[ ${FAKE_DF_FAIL:-} == 1 ]] && exit 1
  printf 'Images\t40GB\t12GB (29%%)\nBuild Cache\t30GB\t30GB (100%%)\n'
  exit 0
fi
exit 0
FAKE
# A fake `date` for the two forms the function uses: "-u +%Y-%m-%d" (the day) and "-u +%s" (now, in seconds). Anything
# else falls through to the real date. FAKE_DF_EPOCH sets the clock.
cat >"$DD/bin/date" <<'FAKE'
#!/usr/bin/env bash
if [[ -n ${FAKE_DF_EPOCH:-} ]]; then
  if [[ $* == "-u +%Y-%m-%d" ]]; then date -u -d "@$FAKE_DF_EPOCH" +%Y-%m-%d; exit 0; fi
  if [[ $* == "-u +%s" ]]; then echo "$FAKE_DF_EPOCH"; exit 0; fi
fi
exec /bin/date "$@"
FAKE
chmod +x "$DD/bin/docker" "$DD/bin/date"
dfcall() { # epoch [fail]: run the real report_docker_facts once with the fake clock; prints the system df call count
  : >"$DD/calls"
  (
    eval "$(sed -n '/^ADDON_SERVICES=/p;/^have_docker()/p;/^dk_key()/p;/^report_docker_facts() {/,/^}/p' "$here/host-deployer.sh")"
    declare -F report_docker_facts >/dev/null || fail "report_docker_facts is not in host-deployer.sh"
    rm -rf "$DD/facts"; mkdir -p "$DD/facts" "$DD/state"
    STATE="$DD/state" PATH="$DD/bin:$PATH" FAKE_DF_CALLS="$DD/calls" FAKE_DF_EPOCH="$1" FAKE_DF_FAIL="${2:-}" report_docker_facts "$DD/facts"
  )
  wc -l <"$DD/calls" | tr -d ' '
}
DFKEY="$(printf 'docker.%s' "$(printf '%s\0' system df --format '{{.Type}}\t{{.Size}}\t{{.Reclaimable}}' | sha256sum | cut -c1-24)").txt"
# Day 1000, first tick: one read, and the read is published for the reporter.
[[ $(dfcall 86400000) == 1 ]] || fail "the first tick of the day should read docker system df once"
[[ -s $DD/facts/$DFKEY ]] || fail "today's docker system df read was not published"
# Same day, a later tick: no new read (at most once a day).
[[ $(dfcall 86400300) == 0 ]] || fail "a second tick on the same day must not read docker system df again (at most once a day)"
# Next day: one more read.
[[ $(dfcall 172800000) == 1 ]] || fail "the first tick of the next day should read docker system df once"
# A failed read is stamped: the next tick the same hour does not retry (no 10 s hammering every minute).
rm -f "$DD/state"/report-docker-df.day
[[ $(dfcall 259200000 1) == 1 ]] || fail "a failed day read should be attempted once"
[[ $(dfcall 259200060 1) == 0 ]] || fail "a failed read must not retry on the next tick (it is stamped for the hour)"
# An old cache is never published as today's: yesterday's text with no read today leaves the key out (the reporter then
# writes docker.probeWhy). Set a day-old cache and stamp, make today's read fail, and check nothing is published.
rm -rf "$DD/state" "$DD/facts"; mkdir -p "$DD/state" "$DD/facts"
printf 'Images\t99GB\t1GB (1%%)\n' >"$DD/state/report-docker-df.txt"
date -u -d "@$((518400000 - 86400))" +%Y-%m-%d >"$DD/state/report-docker-df.day"
[[ $(dfcall 518400000 1) == 1 ]] || fail "a day-old cache with no read today should still make one attempt"
[[ ! -e $DD/facts/$DFKEY ]] || fail "a cache from another day must never be published as today's figures (BOS-2919, Dougal)"
rm -rf "$DD"

# 2b. Root publishes a report only if it is JSON the server can read (Freddy, round 8): report_check, taken from the
# deployer as it is, must agree with the server's own reader (JSON.parse, one object, "version" === 1) on every case
# below, under each awk this machine has (Debian and Ubuntu ship mawk, others gawk or busybox). Before this, root
# checked only the first and last byte and a "version": 1 substring, so the two reports Freddy ran were published.
J="$T/json"; mkdir -p "$J/cases"
(
  eval "$(sed -n "/^REPORT_JSON_AWK='/,/^'\$/p;/^report_check() {/,/^}/p" "$here/host-deployer.sh")"
  declare -F report_check >/dev/null || fail "report_check is not in host-deployer.sh"
  [[ -n ${REPORT_JSON_AWK:-} ]] || fail "REPORT_JSON_AWK is not in host-deployer.sh"
  n=0
  jc() { n=$((n + 1)); printf '%s' "$1" >"$J/cases/$n.json"; }
  # Reports root must publish.
  cp "$K/by-hand.json" "$J/cases/real-by-hand.json"; cp "$K/handed.json" "$J/cases/real-handed.json"
  jc '{"version": 1}'
  jc $'\n  {"version":1}\n\n'
  jc $'{"version": 1,\r\n\t"a": [1, -2.5e3, 0, 0.5E+2, true, false, null, "x\\u00e9\\n\\"\\\\\\/", {"b": []}, {}, []]}\n'
  jc '{"a": {"version": 2}, "version": 1, "c": [{"version": 3}]}'
  jc '{"version": 1, "s": "{\"version\": 9}"}'
  # Reports root must refuse (the server's JSON.parse would fail, or would not read version 1).
  jc '{"version": 1, "mode": ,}]}'
  jc '{"version": 12}'
  jc '{"version": "1"}'
  jc '{"version": 1,}'
  jc '{"version": 1}}'
  jc '{"version": 1} x'
  jc '{"version": 1}{"version": 1}'
  jc '[{"version": 1}]'
  jc '"version": 1'
  jc '{"name": "no version"}'
  jc '{"version": 1, "a": 01}'
  jc '{"version": 1, "a": -}'
  jc '{"version": 1, "a": 1.}'
  jc '{"version": 1, "a": .5}'
  jc '{"version": 1, "a": 1e}'
  jc '{"version": 1, "a": tru}'
  jc '{"version": 1, "a": nul}'
  jc '{"version": 1, "a": [1,]}'
  jc '{"version": 1, "a": [}'
  jc '{"version": 1, "a": {"b" 1}}'
  jc '{"version": 1 "a": 2}'
  jc '{"version": 1, "a": "unterminated}'
  jc '{"version": 1, "a": "bad \x escape"}'
  jc '{"version": 1, "a": "short \u12 escape"}'
  jc $'{"version": 1, "a": "raw\ttab"}'
  jc $'{"version": 1, "a": "raw\nnewline"}'
  jc $'{"version": 1, "a": 1\f}'
  jc 'x{"version": 1}'
  jc '{"version": 1, "ownership": ['
  printf '{"version": 1, "a": "nul\000byte"}' >"$J/cases/nul.json"
  : >"$J/cases/empty.json"
  # A big report (about 400 KB on one line) is still read whole, inside root's time limit.
  { printf '{"version": 1, "rows": ['; for ((r = 0; r < 4000; r++)); do printf '{"path": "/srv/example/%s", "mode": "0755", "owner": 1000, "ok": true},' "$r"; done; printf '{}]}\n'; } >"$J/cases/big.json"
  # The oracle: the server's reader.
  # shellcheck disable=SC2016 # node code, not shell
  node -e 'const fs=require("fs");for(const f of process.argv.slice(1)){let ok=false;try{const t=fs.readFileSync(f,"utf8");const h=JSON.parse(t);ok=h!==null&&typeof h==="object"&&!Array.isArray(h)&&h.version===1&&!t.includes("\u0000")}catch{}console.log((ok?"ok ":"bad ")+f)}' "$J/cases"/*.json >"$J/oracle"
  grep -qx "ok $J/cases/real-by-hand.json" "$J/oracle" || fail "the reporter's own report is not JSON the server reads: $(cat "$K/by-hand.json")"
  [[ $(grep -c '^ok ' "$J/oracle") -eq 8 ]] || fail "the oracle should accept exactly the 8 good reports: $(grep '^ok ' "$J/oracle")"
  # Each awk this machine has (the folders made in 2a), as `awk` on the PATH report_check sees.
  for d in "${awk_dirs[@]}"; do
    a="${d##*/awk-}"
    while read -r want f; do
      got=bad; PATH="$d:$PATH" report_check "$f" && got=ok
      [[ $got == "$want" ]] || fail "with $a, report_check says $got where the server's reader says $want for $(basename "$f"): $(head -c 300 "$f")"
    done <"$J/oracle"
  done
)

# 3. Run by hand, with nothing set: it writes the report, says nothing, and leaves a file Boss Man can read.
out="$(cd "$I/src" && bash scripts/host-report.sh 2>&1)" || { echo "$out"; fail "host-report failed when run by hand"; }
[[ -z $out ]] || fail "host-report spoke when it had nothing to say: $out"
[[ -f $I/deployer/outbox/host.json ]] || fail "no report written"
has "$I/deployer/outbox/host.json" '{"version": 1, "name":'
has "$I/deployer/outbox/host.json" "\"path\": \"$(cd "$I/deployer" && pwd)\""
[[ $(stat -c %a "$I/deployer/outbox/host.json") == 644 ]] || fail "the report is not mode 644"
# BOS-990, BOS-2890: scriptSha is the DEPLOYER's sha, never the reporter's (the server compares it with the checkout's
# deployer copy to say whether this host runs the live deployer). By hand that is the checkout's copy; the deployer
# hands its own over as BOSSMAN_REPORT_DEPLOYER_SHA, which wins even when it differs from the checkout's.
has "$I/deployer/outbox/host.json" "\"deployer\": {\"scriptSha\": \"$(sha256sum "$I/src/scripts/host-deployer.sh" | cut -d' ' -f1)\", \"repoSha\": \"$(sha256sum "$I/src/scripts/host-deployer.sh" | cut -d' ' -f1)\"}"
# A failed read of origin is reported as "failed", with a short reason that keeps the token-shaped values off.
has "$I/deployer/outbox/host.json" '"probe": "failed"'
hasnt "$I/deployer/outbox/host.json" '"embeddedCredentials": true'

# 3a. BOS-2890 review, item 1: run as the deployer runs it, the reporter writes to the file BOSSMAN_REPORT_OUT names (a
# folder the checkout's owner can write; outbox is root's), not into outbox, and says nothing when it has nothing to say.
rm -f "$I/deployer/outbox/host.json"
mkdir -p "$I/deployer/state/report/out"
out="$(cd "$I/src" && BOSSMAN_REPORT_OUT="$I/deployer/state/report/out/host.json" bash scripts/host-report.sh 2>&1)" || { echo "$out"; fail "BOSSMAN_REPORT_OUT made the report fail (BOS-2890)"; }
[[ -z $out ]] || fail "host-report spoke with BOSSMAN_REPORT_OUT: $out"
[[ -s $I/deployer/state/report/out/host.json ]] || fail "the report was not written where BOSSMAN_REPORT_OUT said (BOS-2890)"
[[ ! -e $I/deployer/outbox/host.json ]] || fail "the report also landed in outbox when BOSSMAN_REPORT_OUT was set (BOS-2890)"
# Its folder missing is an error, never a silent drop.
if (cd "$I/src" && BOSSMAN_REPORT_OUT="$I/deployer/state/report/nope/host.json" bash scripts/host-report.sh) >"$T/out" 2>&1; then fail "a report path under a missing folder must fail"; fi
has "$T/out" "the folder for"
rm -rf "$I/deployer/state/report"
# BOS-2890 (Jane's blocking 2): the deployer names `-`, and the reporter prints the report to STDOUT and writes no file
# at all, so root reads only a file it opened itself. Any file the reporter might have written must not appear.
rm -f "$I/deployer/outbox/host.json"
so="$(cd "$I/src" && BOSSMAN_REPORT_OUT=- bash scripts/host-report.sh 2>"$T/err")" || { cat "$T/err"; fail "BOSSMAN_REPORT_OUT=- made the report fail (BOS-2890)"; }
[[ $(printf '%s' "$so" | head -c 1) == '{' ]] || fail "BOSSMAN_REPORT_OUT=- did not print a report to stdout: ${so:0:80}"
printf '%s\n' "$so" | grep -q '"version": 1' || fail "the stdout report has no version (BOS-2890)"
[[ ! -e $I/deployer/outbox/host.json ]] || fail "BOSSMAN_REPORT_OUT=- also wrote outbox/host.json (BOS-2890)"
[[ ! -e $I/deployer/outbox/.host.json.tmp ]] || fail "BOSSMAN_REPORT_OUT=- left a temporary file (BOS-2890)"

# 3b. BOS-2890 review: host.conf is root-owned (mode 600), so the deployer's run as the checkout's owner cannot read it.
# That is passed over with one warning line, never an error, and the report is still written: a host with a
# host.conf (webhook, SOAK_SECONDS, STAGING_DIR) keeps its report after every update. A folder named host.conf reaches
# the same "not a plain file this user can read" branch as a 600 file does for that owner. Both moves are guarded by
# the existence check, so nothing is hidden: a missing file stops the test instead of being passed over.
[[ ! -e $I/deployer/host.conf ]] || mv "$I/deployer/host.conf" "$I/deployer/host.conf.keep"
mkdir "$I/deployer/host.conf"
rm -f "$I/deployer/outbox/host.json"
out="$(cd "$I/src" && bash scripts/host-report.sh 2>&1)" || { echo "$out"; fail "an unreadable host.conf made the report fail (BOS-2890)"; }
[[ $out == *"is not a plain file this user can read; using the settings it was given."* ]] || fail "an unreadable host.conf was not passed over with one warning line: $out"
[[ -f $I/deployer/outbox/host.json ]] || fail "an unreadable host.conf stopped the report being written (BOS-2890)"
has "$I/deployer/outbox/host.json" '"container_status"'
rmdir "$I/deployer/host.conf"
[[ ! -e $I/deployer/host.conf.keep ]] || mv "$I/deployer/host.conf.keep" "$I/deployer/host.conf"

# 4. --dry-run changes nothing; a missing outbox is an error, not a half-written file.
before="$(cat "$I/deployer/outbox/host.json")"
(cd "$I/src" && bash scripts/host-report.sh --dry-run) >"$T/out" 2>&1 || { cat "$T/out"; fail "host-report --dry-run failed"; }
has "$T/out" "would write"
[[ $(cat "$I/deployer/outbox/host.json") == "$before" ]] || fail "--dry-run changed the report"
mv "$I/deployer/outbox" "$I/deployer/outbox.keep"
if (cd "$I/src" && bash scripts/host-report.sh) >"$T/out" 2>&1; then fail "a missing outbox must fail"; fi
has "$T/out" "no outbox folder"
mv "$I/deployer/outbox.keep" "$I/deployer/outbox"

# 5. A rebuild never leaves a half-written file: it writes beside and renames, so whoever reads host.json always
# sees a whole report (the server parses it on every sync).
old1="$(cat "$I/deployer/outbox/host.json")"
# writtenAt is to the second, so wait for the wall clock's second to change (a poll, not a fixed sleep: a fixed one
# flakes when the machine is slow and the second has not ticked). Ten seconds is far past a second, so it can't spin.
sec0="$(date +%s)"; waited=0
while [[ $(date +%s) == "$sec0" ]]; do sleep 0.05; waited=$((waited + 1)); ((waited < 200)) || fail "the wall clock did not move on in 10 s"; done
(cd "$I/src" && bash scripts/host-report.sh) || fail "the second run failed"
[[ $(cat "$I/deployer/outbox/host.json") != "$old1" ]] || fail "the report was not replaced"
[[ -z $(find "$I/deployer/outbox" -name 'host.json.tmp*') ]] || fail "a temp file was left beside host.json"
(cd "$I/src" && bash scripts/host-report.sh) || fail "the third run failed"
before2="$(cat "$I/deployer/outbox/host.json")" # the latest report: --self-check must leave exactly this

# BOS-990, BOS-2890: the deployer hands over its OWN sha as deployer.scriptSha (the file that runs), which wins over
# the checkout's copy; never the reporter's own sha. Its own copy (a separate folder, not the checkout) stands in.
SH="$T/sha-hand"; mkdir -p "$SH/src/scripts" "$SH/deployer/outbox" "$SH/deployer/state"
cp "$here/host-report.sh" "$SH/deployer/host-report.sh"
BOSSMAN_DEPLOYER="$SH/deployer" BOSSMAN_REPORT_OUTBOX="$SH/deployer/outbox" BOSSMAN_REPORT_STATE="$SH/deployer/state" \
  BOSSMAN_REPORT_DEPLOYER_SHA="$(sha256sum "$SH/deployer/host-report.sh" | cut -d' ' -f1)" bash "$SH/deployer/host-report.sh" || fail "host-report failed when handed a deployer sha"
has "$SH/deployer/outbox/host.json" "\"deployer\": {\"scriptSha\": \"$(sha256sum "$SH/deployer/host-report.sh" | cut -d' ' -f1)\""

# 6. The deployer hands the report to this script, from the checkout it deploys, and never runs it as a deploy: see
# scripts/host-deployer.test.sh for the tick itself. Here: the deployer knows the reporter by path and no longer
# writes host.json itself.
grep -q 'report_script()' "$here/host-deployer.sh" || fail "host-deployer.sh has no reporter hand-off"
grep -q 'scripts/host-report.sh' "$here/host-deployer.sh" || fail "host-deployer.sh does not name the reporter"
grep -n 'host_extra_facts' "$here/host-deployer.sh" | grep -vE '^\s*[0-9]+:(#|\s*#)' | grep -vE '^\s*[0-9]+:host_extra_facts\(\) \{|^\s*[0-9]+:\s*local extra|^\s*[0-9]+:\s*printf' >/dev/null && fail "the report facts are still built in the deployer outside the copied block"
# The report is not on the INFRA list any more, so a change to it is a normal app update (BOS-2890). The deployer
# itself stays on it.
infra="$(grep -o "^INFRA='[^']*'" "$here/host-deployer.sh" | sed "s/^INFRA='//; s/'\$//")"
[[ $infra =~ host-deployer ]] || fail "host-deployer.sh must stay on the INFRA list"
[[ ! $infra =~ host-report ]] || fail "host-report.sh must not be on the INFRA list"

# 7. --self-check, BOS-2884's control for a new copy of the deployer: it reads the settings and exits 0 without writing
# or running anything. Its output names what it read, and it fails when host.conf is wrong (the copy is then not used).
printf '#!/usr/bin/env bash\n' >"$I/src/scripts/update-runner.sh"
(cd "$I/src" && BOSSMAN_DEPLOYER="$I/deployer" bash scripts/host-deployer.sh --self-check) >"$T/out" 2>&1 || { cat "$T/out"; fail "--self-check failed on a good host"; }
has "$T/out" "self-check ok"
hasnt "$T/out" "ERROR"
[[ ! -e $I/deployer/lock ]] || fail "--self-check took the deployer lock"
[[ ! -e $I/deployer/outbox/status.json ]] || fail "--self-check wrote a status"
[[ $(cat "$I/deployer/outbox/host.json") == "$before2" ]] || fail "--self-check changed the report"
[[ ! -e $I/deployer/outbox/host.json.tmp ]] || fail "--self-check left a temp report"
# A bad SOAK_SECONDS is not a self-check failure: the deployer does not guess at it and falls back to its default
# (main's design, host-deployer.test.sh 857). --self-check still exits 0 so a new copy is usable; the bad value only
# keeps the trial length out of available.json.
printf 'SOAK_SECONDS=abc\n' >"$I/deployer/host.conf"; chmod 600 "$I/deployer/host.conf"
(cd "$I/src" && BOSSMAN_DEPLOYER="$I/deployer" bash scripts/host-deployer.sh --self-check) >"$T/out" 2>&1 || { cat "$T/out"; fail "--self-check failed on a host with a bad SOAK_SECONDS"; }
has "$T/out" "self-check ok"
rm -f "$I/deployer/host.conf"

# 8. BOS-3347: on a checkout root owns the reporter runs as `nobody`, which cannot open a private .env, so the network
# guard's allow lines used to be lost ("the .env is not readable" and the comparison skipped). Root now reads just those
# lines and hands them over as BOSSMAN_REPORT_NETGUARD_ENV / BOSSMAN_REPORT_NETGUARD_LINES; the file and every other key
# stay with root.
# 8a. Root's own function (taken from the deployer as it is) with one change: it only accepts a file the ROOT user owns, and
# this test is not root, so the owner it asks for is swapped for the running user's. The function text is checked to still
# carry that clause, so a rewrite of it cannot slip past this test unseen.
me="$(id -u)"
ng_fn="$(sed -n '/^report_netguard_facts() {/,/^}/p' "$here/host-deployer.sh")"
[[ -n $ng_fn ]] || fail "report_netguard_facts is not in host-deployer.sh"
grep -qF 'file\ 0\ ' <<<"$ng_fn" || fail "report_netguard_facts no longer insists the file is root's (owner 0)"
ng_fn="${ng_fn//file\\ 0\\ /file\\ $me\\ }"
NG="$T/ng"; mkdir -p "$NG"
ng_run() { # file: runs root's function against this .env; prints ENV, then the handed-over lines
  rm -f "$NG/.env"; [[ -z ${1:-} ]] || cp "$1" "$NG/.env"
  [[ -z ${2:-} ]] || chmod "$2" "$NG/.env"
  # shellcheck disable=SC2034 # REPO is read by the eval'd function
  (REPO="$NG"; eval "$ng_fn"; report_netguard_facts; printf 'ENV=%s\n' "$BOSSMAN_REPORT_NETGUARD_ENV"; printf '%s\n' "$BOSSMAN_REPORT_NETGUARD_LINES")
}
printf 'SECRET_TOKEN=abc123\nBOSSMAN_NETGUARD_ALLOW=git.example.lan:3000\n# BOSSMAN_NETGUARD_ALLOW=old.example.lan:1\nexport BOSSMAN_NETGUARD_ALLOW="penpot.example.lan:9001, 10.0.0.9:22 bad;entry" # the design tool\nOTHER_KEY=hunter2\n' >"$T/ng.env"
ng_run "$T/ng.env" 600 >"$T/ng.out"
has "$T/ng.out" "ENV=found"
has "$T/ng.out" "BOSSMAN_NETGUARD_ALLOW=git.example.lan:3000"
has "$T/ng.out" "BOSSMAN_NETGUARD_ALLOW=penpot.example.lan:9001 10.0.0.9:22"
hasnt "$T/ng.out" "abc123"; hasnt "$T/ng.out" "hunter2"; hasnt "$T/ng.out" "old.example.lan"; hasnt "$T/ng.out" "bad;entry"; hasnt "$T/ng.out" "SECRET_TOKEN"
[[ $(grep -c '^BOSSMAN_NETGUARD_ALLOW=' "$T/ng.out") == 2 ]] || fail "root handed over a wrong number of allow lines: $(cat "$T/ng.out")"
# A file others can write is never read (they could have put anything there), and no file hands over nothing.
ng_run "$T/ng.env" 666 >"$T/ng.out"; has "$T/ng.out" "ENV="; hasnt "$T/ng.out" "ENV=found"; hasnt "$T/ng.out" "git.example.lan"
ng_run "$T/ng.env" 620 >"$T/ng.out"; hasnt "$T/ng.out" "ENV=found"
ng_run "" >"$T/ng.out"; hasnt "$T/ng.out" "ENV=found"
# An empty .env, and one with no allow line, are "found" with no lines (the file was read; there is nothing in it to compare).
: >"$T/ng-empty.env"; ng_run "$T/ng-empty.env" 600 >"$T/ng.out"; has "$T/ng.out" "ENV=found"; hasnt "$T/ng.out" "BOSSMAN_NETGUARD_ALLOW"
# A line with no valid entry is still a line (the server counts lines: two or more means an earlier list is ignored).
printf 'BOSSMAN_NETGUARD_ALLOW=nonsense\nBOSSMAN_NETGUARD_ALLOW=a.example:1\n' >"$T/ng-two.env"; ng_run "$T/ng-two.env" 600 >"$T/ng.out"
[[ $(grep -c '^BOSSMAN_NETGUARD_ALLOW=' "$T/ng.out") == 2 ]] || fail "a line with no valid entry was dropped: $(cat "$T/ng.out")"
# At most 16 lines.
for ((i = 0; i < 20; i++)); do printf 'BOSSMAN_NETGUARD_ALLOW=h%s.example:1\n' "$i"; done >"$T/ng-many.env"; ng_run "$T/ng-many.env" 600 >"$T/ng.out"
[[ $(grep -c '^BOSSMAN_NETGUARD_ALLOW=' "$T/ng.out") == 16 ]] || fail "root handed over more than 16 allow lines: $(grep -c '^BOSSMAN_NETGUARD_ALLOW=' "$T/ng.out")"
# 8b. The reporter, with a .env it cannot open (mode 000), says what it was handed instead of "the .env is not readable".
NR="$T/nr"; mkdir -p "$NR/src/scripts" "$NR/deployer/outbox"
cp "$I/src/scripts/host-report.sh" "$NR/src/scripts/host-report.sh"
cp "$T/ng.env" "$NR/src/.env"; chmod 000 "$NR/src/.env"
if [[ ! -r $NR/src/.env ]]; then # (a user that reads any file, such as root, cannot make a file unreadable)
  nr_run() { # block: run the reporter with BOSSMAN_REPORT_ENV set to this block ("" for none)
    (cd "$NR/src" && env -i PATH="$PATH" TMPDIR="$T" BOSSMAN_DEPLOYER="$NR/deployer" REPO="$NR/src" BOSSMAN_REPORT_OUT=- BOSSMAN_REPORT_ENV="$1" bash scripts/host-report.sh) 2>"$T/nr.err"
  }
  nr_run "" >"$T/nr.json" || { cat "$T/nr.err"; fail "the reporter failed on an unreadable .env"; }
  has "$T/nr.json" '"netguardEnv": {"envFound": false, "lines": []}'
  blk="$(printf '%s=%s\0%s=%s\0' BOSSMAN_REPORT_NETGUARD_ENV found BOSSMAN_REPORT_NETGUARD_LINES "$(printf 'BOSSMAN_NETGUARD_ALLOW=a.example:1\nBOSSMAN_NETGUARD_ALLOW=git.example.lan:3000\nBOSSMAN_NETGUARD_ALLOW=penpot.example.lan:9001 10.0.0.9:22')" | base64 -w0)"
  nr_run "$blk" >"$T/nr.json" || { cat "$T/nr.err"; fail "the reporter failed with allow lines handed over"; }
  has "$T/nr.json" '"netguardEnv": {"envFound": true, "lines": [["a.example:1"]'
  has "$T/nr.json" '["git.example.lan:3000"], ["penpot.example.lan:9001", "10.0.0.9:22"]'
  hasnt "$T/nr.json" "abc123"; hasnt "$T/nr.json" "hunter2"
  # What is handed over is filtered again by the reporter: a token that is not host:port, and any other key, never reach the report.
  blk="$(printf '%s=%s\0%s=%s\0' BOSSMAN_REPORT_NETGUARD_ENV found BOSSMAN_REPORT_NETGUARD_LINES "$(printf 'SECRET_TOKEN=abc123\nBOSSMAN_NETGUARD_ALLOW=ok.example:80 secrettoken')" | base64 -w0)"
  nr_run "$blk" >"$T/nr.json" || { cat "$T/nr.err"; fail "the reporter failed with a bad hand-over"; }
  has "$T/nr.json" '"netguardEnv": {"envFound": true, "lines": [["ok.example:80"]]}'
  hasnt "$T/nr.json" "abc123"; hasnt "$T/nr.json" "secrettoken"
fi
chmod 600 "$NR/src/.env"

# 9. BOS-3364: root hands the reporter whether this host is blue/green and which colour leads, from the deployer's own
# reading (its COMPOSE_FILE and the include it wrote), so a reporter that cannot open a private .env still hides the idle
# colour. Root's functions are taken from the deployer as they are; the colour comes from a made-up include.
bg_fns="$(sed -n '/^bluegreen_enabled() {/,/^}/p;/^live_colour() {/,/^}/p;/^report_bluegreen_facts() {/,/^}/p' "$here/host-deployer.sh")"
[[ $bg_fns == *"report_bluegreen_facts() {"* && $bg_fns == *"live_colour() {"* && $bg_fns == *"bluegreen_enabled() {"* ]] || fail "the blue/green functions are not in host-deployer.sh"
BGD="$T/bgfacts"; mkdir -p "$BGD/proxy"; : >"$BGD/.env"
bg_run() { # compose-file-list, include text: prints BG=<value>;COLOUR=<value>
  printf '%s' "$2" >"$BGD/proxy/active.caddy"
  # shellcheck disable=SC2034 # REPO, INCLUDE and COMPOSE_FILE are read by the eval'd functions
  (REPO="$BGD"; INCLUDE="$BGD/proxy/active.caddy"; COMPOSE_FILE="$1"; eval "$bg_fns"; report_bluegreen_facts; printf 'BG=%s;COLOUR=%s\n' "$BOSSMAN_REPORT_BLUEGREEN" "$BOSSMAN_REPORT_LIVE_COLOUR")
}
inc_front=$'# Written by host-deployer.sh. Do not edit. Live colour: green\n(active) {\n\treverse_proxy server-green-front:{args[0]} {\n\t}\n}\n'
inc_old=$'(active) {\n\treverse_proxy server-blue:{args[0]} {\n\t}\n}\n'
[[ $(bg_run "docker-compose.yml:deploy/truenas-bluegreen.yml" "$inc_front") == "BG=yes;COLOUR=green" ]] || fail "root did not hand over blue/green and green (front form)"
[[ $(bg_run "docker-compose.yml:deploy/truenas-bluegreen.yml" "$inc_old") == "BG=yes;COLOUR=blue" ]] || fail "root did not hand over blue/green and blue (old form)"
# Not blue/green: nothing is handed over, even when an include is lying around.
[[ $(bg_run "docker-compose.yml" "$inc_front") == "BG=;COLOUR=" ]] || fail "a host without the blue/green overlay must hand over nothing"
# The setting lives in the checkout's .env, not in root's environment (the usual install): root reads it there.
printf 'COMPOSE_FILE=docker-compose.yml:deploy/truenas-bluegreen.yml\n' >"$BGD/.env"
bg_env_run() { printf '%s' "$1" >"$BGD/proxy/active.caddy"
  # shellcheck disable=SC2034 # REPO and INCLUDE are read by the eval'd functions
  (REPO="$BGD"; INCLUDE="$BGD/proxy/active.caddy"; unset COMPOSE_FILE; eval "$(sed -n '/^env_file_value() {/,/^}/p' "$here/host-deployer.sh")"; eval "$bg_fns"; report_bluegreen_facts; printf 'BG=%s;COLOUR=%s\n' "$BOSSMAN_REPORT_BLUEGREEN" "$BOSSMAN_REPORT_LIVE_COLOUR"); }
[[ $(bg_env_run "$inc_front") == "BG=yes;COLOUR=green" ]] || fail "root did not read COMPOSE_FILE from the .env"
# An include that names no colour: blue/green is on, the colour is empty, never a guess.
[[ $(bg_env_run $'# nothing here\n') == "BG=yes;COLOUR=" ]] || fail "an include with no colour must hand over an empty colour"
# The values reach the reporter through the one block it reads.
grep -qF 'BOSSMAN_REPORT_BLUEGREEN BOSSMAN_REPORT_LIVE_COLOUR' "$here/host-deployer.sh" || fail "report_env_block does not carry the blue/green facts"
grep -qF 'BOSSMAN_REPORT_BLUEGREEN | BOSSMAN_REPORT_LIVE_COLOUR | BOSSMAN_REPORT_LOG_SIZES | BOSSMAN_REPORT_PROJECT | BOSSMAN_REPORT_STACK | BOSSMAN_REPORT_PENPOT_CONFIGURED | BOSSMAN_REPORT_BACKUPS)' "$here/host-report.sh" || fail "the reporter does not accept the blue/green, log-size, project/stack, Penpot and backup hand-over facts"

# 10. BOS-4485: Penpot taken down on purpose (containers removed, volumes and settings kept) is reported as `taken_down`
# (not a warning), never not_set_up; only a host where Penpot was never set up reports not_set_up. Containers that exist
# but are not running stay `stopped`, the warning state (a crash), so a crashed add-on still alerts. This section also
# covers the deployer side: root's report_docker_facts records the Penpot volume reads the reporter asks for, and its
# hand-over of Penpot's settings presence (BOSSMAN_REPORT_PENPOT_CONFIGURED) reaches the reporter through the block.
# The private-.env case of the hand-over is covered as root in scripts/host-deployer.test.sh.
PD="$T/penpot"; mkdir -p "$PD/bin" "$PD/deployer/outbox" "$PD/deployer/state" "$PD/state"
cp -a "$I/src" "$PD/src"
cp "$here/host-deployer.sh" "$PD/src/scripts/host-deployer.sh"
sed "s#^export PATH=.*#export PATH=$PD/bin:\$PATH#" "$here/host-report.sh" >"$PD/src/scripts/host-report.sh"
cat >"$PD/bin/docker" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  "ps -a --filter label=com.docker.compose.service=penpot-frontend --format {{.ID}} {{.State}}")
    [[ ${FAKE_PENPOT_PS_FAIL:-0} == 1 ]] && exit 1
    [[ ${FAKE_PENPOT_CRASHED:-0} == 1 ]] && echo 'abc123def456 exited' ;;
  "volume ls --filter label=com.docker.compose.volume="*)
    [[ ${FAKE_PENPOT_VOLUMES:-0} == 1 ]] && echo myhost_penpot_postgres_v15 ;;
  *) ;;
esac
exit 0
FAKE
chmod +x "$PD/bin/docker"
pd_run() { # volumes(0|1) [crashed(0|1)] [ps-read-failed(0|1)]: run the reporter by hand with Penpot's settings unset
  (cd "$PD/src" && env -u PENPOT_SECRET_KEY -u PENPOT_DB_PASSWORD -u PENPOT_BIND -u PENPOT_PUBLIC_URI \
    BOSSMAN_DEPLOYER="$PD/deployer" BOSSMAN_REPORT_OUT=- FAKE_PENPOT_VOLUMES="$1" FAKE_PENPOT_CRASHED="${2:-0}" FAKE_PENPOT_PS_FAIL="${3:-0}" bash scripts/host-report.sh)
}
rm -f "$PD/src/.env"
pd_run 0 >"$PD/never.json" || fail "the reporter failed with Penpot never set up"
has "$PD/never.json" '"penpot": "not_set_up"'
pd_run 1 >"$PD/volumes.json" || fail "the reporter failed with Penpot's volumes remaining"
has "$PD/volumes.json" '"penpot": "taken_down"'
printf 'PENPOT_BIND=192.0.2.10\nPENPOT_PUBLIC_URI=http://192.0.2.10:9001\n' >"$PD/src/.env"
pd_run 0 >"$PD/settings.json" || fail "the reporter failed with Penpot's settings remaining"
has "$PD/settings.json" '"penpot": "taken_down"'
pd_run 1 >"$PD/both.json" || fail "the reporter failed with Penpot's settings and volumes remaining"
has "$PD/both.json" '"penpot": "taken_down"'
# BOS-4485 review: an empty answer from a failed ps read does not mean "no containers". A configured Penpot with
# Docker failing must not read taken_down (which would silence a real fault); it keeps the warning not_set_up.
pd_run 1 0 1 >"$PD/ps-failed.json" || fail "the reporter failed with Docker failing on Penpot's ps read"
has "$PD/ps-failed.json" '"penpot": "not_set_up"'
hasnt "$PD/ps-failed.json" '"penpot": "taken_down"'
# A handed-over read that was never made (no file) is the same: not taken_down, even with settings remaining.
ER="$PD/emptyreads"; mkdir -p "$ER"
(cd "$PD/src" && env -u PENPOT_SECRET_KEY -u PENPOT_DB_PASSWORD -u PENPOT_BIND -u PENPOT_PUBLIC_URI \
  BOSSMAN_DEPLOYER="$PD/deployer" BOSSMAN_REPORT_OUT=- BOSSMAN_REPORT_DOCKER_DIR="$ER" bash scripts/host-report.sh) >"$PD/handed-missing.json" || fail "the reporter failed on a missing handed-over read"
has "$PD/handed-missing.json" '"penpot": "not_set_up"'
hasnt "$PD/handed-missing.json" '"penpot": "taken_down"'
# A container that exists but is not running is a crash, not a deliberate stop, even when settings and volumes remain.
pd_run 1 1 >"$PD/crashed.json" || fail "the reporter failed with Penpot's container exited"
has "$PD/crashed.json" '"penpot": "stopped"'
hasnt "$PD/crashed.json" '"penpot": "taken_down"'
# The deployer's own docker read records the volume read the reporter asks for, and handed over it gives the same state.
RR="$PD/rootreads"; rm -rf "$RR"; mkdir -p "$RR"
(
  eval "$(sed -n '/^ADDON_SERVICES=/p;/^have_docker()/p;/^dk_key()/p;/^report_docker_facts() {/,/^}/p' "$here/host-deployer.sh")"
  PATH="$PD/bin:$PATH" STATE="$PD/state" FAKE_PENPOT_VOLUMES=1 FAKE_PENPOT_CRASHED=0 report_docker_facts "$RR"
)
(cd "$PD/src" && env -u PENPOT_SECRET_KEY -u PENPOT_DB_PASSWORD -u PENPOT_BIND -u PENPOT_PUBLIC_URI \
  BOSSMAN_DEPLOYER="$PD/deployer" BOSSMAN_REPORT_OUT=- BOSSMAN_REPORT_DOCKER_DIR="$RR" bash scripts/host-report.sh) >"$PD/handed-docker.json" || fail "the reporter failed on root's handed-over reads"
has "$PD/handed-docker.json" '"penpot": "taken_down"'
# Root's hand-over of Penpot's settings presence (a private .env the reporter cannot open) reaches the reporter as yes.
rm -f "$PD/src/.env"
penpot_block="$(printf 'BOSSMAN_REPORT_PENPOT_CONFIGURED=%s\0' yes | base64 -w0)"
(cd "$PD/src" && env -u PENPOT_SECRET_KEY -u PENPOT_DB_PASSWORD -u PENPOT_BIND -u PENPOT_PUBLIC_URI \
  BOSSMAN_DEPLOYER="$PD/deployer" BOSSMAN_REPORT_OUT=- BOSSMAN_REPORT_ENV="$penpot_block" bash scripts/host-report.sh) >"$PD/handed-settings.json" || fail "the reporter failed on the handed-over Penpot settings fact"
has "$PD/handed-settings.json" '"penpot": "taken_down"'
# Even a handed-over "configured" fact cannot make a failed ps read look like a deliberate stop: with Docker failing
# the report still says not_set_up.
(cd "$PD/src" && env -u PENPOT_SECRET_KEY -u PENPOT_DB_PASSWORD -u PENPOT_BIND -u PENPOT_PUBLIC_URI \
  BOSSMAN_DEPLOYER="$PD/deployer" BOSSMAN_REPORT_OUT=- BOSSMAN_REPORT_ENV="$penpot_block" FAKE_PENPOT_PS_FAIL=1 bash scripts/host-report.sh) >"$PD/handed-settings-fail.json" || fail "the reporter failed on the handed-over settings fact with Docker failing"
has "$PD/handed-settings-fail.json" '"penpot": "not_set_up"'
hasnt "$PD/handed-settings-fail.json" '"penpot": "taken_down"'
# The one block root builds carries that fact, and the reporter accepts it.
penpot_env_block_fn="$(sed -n '/^report_env_block() {/,/^}/p' "$here/host-deployer.sh")"
[[ $penpot_env_block_fn == *BOSSMAN_REPORT_PENPOT_CONFIGURED* ]] || fail "report_env_block does not carry BOSSMAN_REPORT_PENPOT_CONFIGURED"
grep -qF 'BOSSMAN_REPORT_PENPOT_CONFIGURED' "$here/host-report.sh" || fail "the reporter does not accept BOSSMAN_REPORT_PENPOT_CONFIGURED"
rm -rf "$PD"

# 11. BOS-4053: backup folder sizes in host.json (both by hand and handed over by root via BOSSMAN_REPORT_BACKUPS).
BKR="$T/bkreport"; mkdir -p "$BKR/daily"
printf '1234567890' >"$BKR/bossman-2026-12-09-0100.sql.gz" # 10 bytes
printf '12345' >"$BKR/bossman-2026-12-09-0200.sql.gz"      # 5 bytes (bossman total 15, 2 files)
printf '1234567' >"$BKR/rebuild-2026-11-30-0100.sql.gz"    # 7 bytes (rebuild total 7, 1 file)
printf '12345678901234567890' >"$BKR/daily/daily-2026-12-09-0300.sql.gz" # 20 bytes (daily total 20, 1 file)
printf 'ignored-file-data' >"$BKR/restore-test-1.sql.gz"
cp "$here/prune-backups.sh" "$I/src/scripts/"
# By hand: reads the configured BOSSMAN_BACKUP_DIR directly.
bko="$(cd "$I/src" && BOSSMAN_BACKUP_DIR="$BKR" BOSSMAN_REPORT_OUT=- bash scripts/host-report.sh 2>"$T/bk.err")" || { cat "$T/bk.err"; fail "host-report failed reading backups"; }
printf '%s\n' "$bko" >"$T/bk.json"
has "$T/bk.json" '"backups": {"totalBytes": 42, "limitBytes": 37580963840, "bossman": {"bytes": 15, "files": 2}, "rebuild": {"bytes": 7, "files": 1}, "daily": {"bytes": 20, "files": 1}}'
# The daily folder is found when BOSSMAN_BACKUP_DIR is set only in .env (as Compose reads it), and the limit set there is
# the one reported; 0 says the limit is off.
printf 'BOSSMAN_BACKUP_DIR=%s\nBOSSMAN_BACKUP_MAX_GB=60\n' "$BKR" >"$I/src/.env"
(cd "$I/src" && env -u BOSSMAN_BACKUP_DIR BOSSMAN_REPORT_OUT=- bash scripts/host-report.sh >"$T/bk.json" 2>"$T/bk.err") || { cat "$T/bk.err"; fail "host-report failed with the backup folder in .env"; }
has "$T/bk.json" '"limitBytes": 64424509440,'
has "$T/bk.json" '"daily": {"bytes": 20, "files": 1}}'
printf 'BOSSMAN_BACKUP_DIR=%s\nBOSSMAN_BACKUP_MAX_GB=0\n' "$BKR" >"$I/src/.env"
(cd "$I/src" && env -u BOSSMAN_BACKUP_DIR BOSSMAN_REPORT_OUT=- bash scripts/host-report.sh >"$T/bk.json" 2>"$T/bk.err") || { cat "$T/bk.err"; fail "host-report failed with the limit off"; }
has "$T/bk.json" '"limitBytes": 0,'
rm -f "$I/src/.env"
# Handed over by root (e.g. private backup folder): report_backup_facts gives the exact seven integers, from the deployer's
# own copy of the clean-up; with no copy it says "none", and the reporter then leaves the sizes out instead of running the
# checkout's script on a tick.
bk_fn="$(for f in close_inherited_fds run_pruner report_backup_facts; do sed -n "/^$f() {/,/^}/p" "$here/host-deployer.sh"; done)"
for f in close_inherited_fds run_pruner report_backup_facts; do [[ $bk_fn == *"$f() {"* ]] || fail "$f is not in host-deployer.sh"; done
hand_bk() { BOSSMAN_BACKUP_DIR="$BKR" D="$T/bkdep" REPO="$I/src" bash -c "$bk_fn; report_backup_facts; printf '%s' \"\$BOSSMAN_REPORT_BACKUPS\""; }
mkdir -p "$T/bkdep"
[[ $(hand_bk) == none ]] || fail "report_backup_facts with no copy of the clean-up gave '$(hand_bk)', want 'none'"
cp "$here/prune-backups.sh" "$T/bkdep/"; chmod 750 "$T/bkdep/prune-backups.sh"
[[ $(hand_bk) == "15:2:7:1:20:1:37580963840" ]] || fail "report_backup_facts gave '$(hand_bk)', want '15:2:7:1:20:1:37580963840'"
bk_blk="$(printf '%s=%s\0' BOSSMAN_BACKUP_DIR "$BKR" BOSSMAN_REPORT_BACKUPS none | base64 -w0)"
(cd "$I/src" && env -i PATH="$PATH" TMPDIR="$T" BOSSMAN_DEPLOYER="$I/deployer" REPO="$I/src" BOSSMAN_REPORT_OUT=- BOSSMAN_REPORT_ENV="$bk_blk" bash scripts/host-report.sh >"$T/bk.json" 2>"$T/bk.err") || { cat "$T/bk.err"; fail "host-report failed with no backup sizes handed over"; }
hasnt "$T/bk.json" '"backups"'
bk_blk="$(printf '%s=%s\0' BOSSMAN_REPORT_BACKUPS "100:2:50:1:200:3:1000" | base64 -w0)"
bkh="$(cd "$I/src" && env -i PATH="$PATH" TMPDIR="$T" BOSSMAN_DEPLOYER="$I/deployer" REPO="$I/src" BOSSMAN_REPORT_OUT=- BOSSMAN_REPORT_ENV="$bk_blk" bash scripts/host-report.sh 2>"$T/bkh.err")" || { cat "$T/bkh.err"; fail "host-report failed with handed BOSSMAN_REPORT_BACKUPS"; }
printf '%s\n' "$bkh" >"$T/bkh.json"
has "$T/bkh.json" '"backups": {"totalBytes": 350, "limitBytes": 1000, "bossman": {"bytes": 100, "files": 2}, "rebuild": {"bytes": 50, "files": 1}, "daily": {"bytes": 200, "files": 3}}'

echo "host-report.test.sh: ok"
