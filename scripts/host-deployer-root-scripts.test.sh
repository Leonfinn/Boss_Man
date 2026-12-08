#!/usr/bin/env bash
# BOS-2884: ROOT_SCRIPTS in host.conf. approve (the default): a commit that changes only the scripts root runs is deployed, and the
# deployer's own copy is then the commit's blob (never the working tree), with the old copy kept as host-deployer.sh.prev.
# hand: the same commit is refused as before. Local git "origin" and stub deploy scripts; nothing touches docker or the network.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*"; exit 1; }
has() { grep -qF -- "$2" "$1" || fail "$1 lacks: $2 (has: $(cat "$1"))"; }
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
gpush() { local err; err="$(git -C "$1" push -q "${@:2}" 2>&1)" || fail "push failed: $err"; }

git init -q --bare -b main "$T/origin.git"
git clone -q "$T/origin.git" "$T/w"
mkdir -p "$T/w/scripts" "$T/w/apps/server"
cat >"$T/w/scripts/deploy.sh" <<'STUB'
#!/usr/bin/env bash
echo "deploy.sh $*" >>"$STUB_LOG"
git merge --ff-only --quiet "$4"
printf '{"result":"deployed","message":"ok","to_commit":"%s","backup":"/b/x.sql.gz"}\n' "$4" >"$BOSSMAN_DEPLOY_STATUS"
STUB
printf '#!/usr/bin/env bash\necho old-deployer\n' >"$T/w/scripts/host-deployer.sh"
cp "$here/install-deployer.sh" "$here/deployer-run.sh" "$T/w/scripts/"
chmod +x "$T"/w/scripts/*.sh
echo a >"$T/w/apps/server/a"
git -C "$T/w" add -A; git -C "$T/w" commit -qm base; gpush "$T/w" origin HEAD:main
git clone -q "$T/origin.git" "$T/src"

D="$T/deployer"; mkdir -p "$D/inbox" "$D/outbox"; chmod 755 "$D"
printf '#!/usr/bin/env bash\necho old-deployer\n' >"$D/host-deployer.sh"; chmod 750 "$D/host-deployer.sh"
unset COMPOSE_FILE
export BOSSMAN_DEPLOYER="$D" STUB_LOG="$T/stub.log" BOSSMAN_DEPLOY_STATUS="$T/deploy-status.json" BOSSMAN_BACKUP_DIR="$T/backups"
export BOSSMAN_MEMINFO="$T/meminfo" BOSSMAN_CGROUP_DIR="$T/cgroup"; mkdir -p "$T/cgroup"
printf 'MemTotal: 33554432 kB\nMemFree: 100000 kB\nMemAvailable: 30000000 kB\nSwapTotal: 2097152 kB\nSwapFree: 2097152 kB\n' >"$T/meminfo"
: >"$STUB_LOG"
conf() { printf 'REPO=%s\nAVAILABLE_REFRESH_SECONDS=0\n%s\n' "$T/src" "$1" >"$D/host.conf"; chmod 600 "$D/host.conf"; }
jget() { node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(o[process.argv[2]]))' "$1" "$2"; }
req() { printf '{"id":"%s","target":"server","commit":"%s","requestedAt":"2026-10-20T12:00:00.000Z","approvedBy":"owner-1"}\n' "$(cat /proc/sys/kernel/random/uuid)" "$1" >"$D/inbox/request.json"; }
host() { "$here/host-deployer.sh" >"$T/out" 2>&1 || { cat "$T/out"; fail "host-deployer exited non-zero"; }; }

# A commit that changes only the deployer script (and install-deployer.sh: also root-run).
# shellcheck disable=SC2016
printf '#!/usr/bin/env bash\necho new-deployer\n[[ ${1:-} == --self-check ]] && exit 0\n' >"$T/w/scripts/host-deployer.sh"
git -C "$T/w" add -A; git -C "$T/w" commit -qm "deployer change"; gpush "$T/w" origin HEAD:main
c1="$(git -C "$T/w" rev-parse HEAD)"

# 1. hand: refused exactly as before; nothing deployed.
conf "ROOT_SCRIPTS=hand"
req "$c1" 1; host
[[ $(jget "$D/outbox/status.json" result) == rejected ]] || fail "hand: not refused: $(cat "$D/outbox/status.json")"
has "$D/outbox/status.json" "so it can't go in by the button" # BOS-3773: the status says what to do; the file names are in the host log
has "$D/deployer.log" "files scripts/host-deployer.sh"
[[ ! -s $STUB_LOG ]] || fail "hand: deployed"
cmp -s "$D/host-deployer.sh" <(printf '#!/usr/bin/env bash\necho old-deployer\n') || fail "hand: copy changed"

# 1b. approve, but the tick was not started by deployer-run.sh: it acts as hand (no way back exists) and says why.
conf "ROOT_SCRIPTS=approve"
unset BOSSMAN_RUN_WRAPPER
rm -f "$D/outbox/available.json"; host
has "$D/outbox/available.json" '"rootScripts": "hand"'
has "$D/outbox/available.json" 'run wrapper (deployer-run.sh) is not what the schedule runs yet'
req "$c1" 1b; host
[[ $(jget "$D/outbox/status.json" result) == rejected ]] || fail "approve without the wrapper: not refused: $(cat "$D/outbox/status.json")"
[[ ! -s $STUB_LOG ]] || fail "approve without the wrapper: deployed"
export BOSSMAN_RUN_WRAPPER=1 # what deployer-run.sh sets for every later case

# 2. approve: available.json names the root-run file and the mode, then the commit is deployed.
conf "ROOT_SCRIPTS=approve"
rm -f "$D/outbox/available.json"; host
has "$D/outbox/available.json" '"rootScripts": "approve"'
has "$D/outbox/available.json" '"rootPaths": ["scripts/host-deployer.sh"]'
has "$D/outbox/available.json" '"infraPaths": []'
# The working tree of the checkout differs from the commit: the copy must still be the commit's blob.
rm -f "$D/state/last-server"
req "$c1" 2; host
[[ $(jget "$D/outbox/status.json" result) == deployed ]] || fail "approve: not deployed: $(cat "$D/outbox/status.json")"
git -C "$T/src" show "$c1:scripts/host-deployer.sh" | cmp -s - "$D/host-deployer.sh" || fail "approve: the copy is not the commit's blob"
cmp -s "$D/host-deployer.sh.prev" <(printf '#!/usr/bin/env bash\necho old-deployer\n') || fail "approve: .prev is not the old copy"
[[ $(stat -c %a "$D/host-deployer.sh") == 750 ]] || fail "approve: mode not kept"
[[ -f $D/state/self-swap ]] || fail "approve: no swap record"
has "$D/state/self-swap" "$c1"
[[ -x $D/deployer-run.sh ]] || fail "approve: the run wrapper was not put in place"

# 3. The copy comes from the commit even when the checkout's file is edited afterwards.
printf '#!/usr/bin/env bash\necho tampered\n' >"$T/src/scripts/host-deployer.sh"
BOSSMAN_DEPLOYER="$D" "$T/src/scripts/install-deployer.sh" --commit "$c1" >/dev/null
git -C "$T/src" show "$c1:scripts/host-deployer.sh" | cmp -s - "$D/host-deployer.sh" || fail "the working tree leaked into the copy"
git -C "$T/src" checkout -q -- scripts/host-deployer.sh

# 4. A new copy whose --self-check fails is not swapped in.
# shellcheck disable=SC2016
printf '#!/usr/bin/env bash\n[[ ${1:-} == --self-check ]] && exit 1\n' >"$T/w/scripts/host-deployer.sh"
git -C "$T/w" add -A; git -C "$T/w" commit -qm "broken deployer"; gpush "$T/w" origin HEAD:main
c2="$(git -C "$T/w" rev-parse HEAD)"; git -C "$T/src" fetch -q origin
before="$(cat "$D/host-deployer.sh")"
if BOSSMAN_DEPLOYER="$D" "$T/src/scripts/install-deployer.sh" --commit "$c2" >"$T/inst.out" 2>&1; then fail "a copy that failed --self-check was installed"; fi
has "$T/inst.out" "--self-check"
[[ $(cat "$D/host-deployer.sh") == "$before" ]] || fail "the old copy was disturbed by a failed swap"

# 5. A bad ROOT_SCRIPTS value stops the deployer; --self-check exits 0 and writes nothing.
conf "ROOT_SCRIPTS=sometimes"
if out="$("$here/host-deployer.sh" --self-check 2>&1)"; then fail "a bad ROOT_SCRIPTS was accepted: $out"; fi
conf "ROOT_SCRIPTS=approve"
rm -rf "$D/outbox" "$D/state"; mkdir "$D/outbox"
"$here/host-deployer.sh" --self-check >/dev/null || fail "--self-check failed"
[[ -z $(ls -A "$D/outbox") && ! -e $D/state ]] || fail "--self-check wrote something"

# 6. The pick after "main moved on" never takes a root-run change the owner's card did not name (security review).
# R puts a good deployer back and is deployed; A (app code only) is what the owner approves; B (changes deploy.sh) is newer and checked.
# shellcheck disable=SC2016
printf '#!/usr/bin/env bash\necho new-deployer\n[[ ${1:-} == --self-check ]] && exit 0\n' >"$T/w/scripts/host-deployer.sh"
git -C "$T/w" add -A; git -C "$T/w" commit -qm "deployer fixed"; gpush "$T/w" origin HEAD:main
cr="$(git -C "$T/w" rev-parse HEAD)"
conf "ROOT_SCRIPTS=approve"; rm -rf "$D/state" "$D/outbox/available.json"; req "$cr" 6r; host
[[ $(jget "$D/outbox/status.json" result) == deployed ]] || fail "pick: R not deployed: $(cat "$D/outbox/status.json")"
echo a2 >"$T/w/apps/server/a"; git -C "$T/w" add -A; git -C "$T/w" commit -qm "app change"; gpush "$T/w" origin HEAD:main
ca="$(git -C "$T/w" rev-parse HEAD)"
printf '#!/usr/bin/env bash\necho changed\n' >>"$T/w/scripts/deploy.sh"
git -C "$T/w" add -A; git -C "$T/w" commit -qm "root change"; gpush "$T/w" origin HEAD:main
cb="$(git -C "$T/w" rev-parse HEAD)"
printf '%s\n%s\n' "$ca" "$cb" >"$D/inbox/checked"
rm -rf "$D/state/last-server"; req "$ca" 6a; host
[[ $(jget "$D/outbox/status.json" result) == deployed ]] || fail "pick: A not deployed: $(cat "$D/outbox/status.json")"
[[ $(jget "$D/outbox/status.json" to_commit) == "$ca" ]] || fail "pick: went to $(jget "$D/outbox/status.json" to_commit) instead of A $ca (B $cb)"
has "$D/outbox/status.json" "the deployer kept to ${ca:0:8}"
echo "host-deployer-root-scripts.test.sh: ok"
