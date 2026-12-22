#!/usr/bin/env bash
# Checks deploy-staging.sh against throwaway folders and a fake docker: the isolation guard, deploy, repeat and rollback.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
fail() { echo "FAIL: $*"; exit 1; }

# A "production" install and a "staging" install side by side, the staging one a real git checkout.
mkdir -p "$t/prod/secrets" "$t/bin"
printf 'POSTGRES_PASSWORD=prodpw\nBOSSMAN_DATA=/srv/prod\n' >"$t/prod/.env"; echo k1 >"$t/prod/secrets/master.key"; touch "$t/prod/docker-compose.yml"
git init -q "$t/origin"; git -C "$t/origin" config user.email t@t; git -C "$t/origin" config user.name t
mkdir -p "$t/origin/scripts" "$t/origin/deploy"; cp "$here/deploy-staging.sh" "$here/deploy.sh" "$here/update-runner.sh" "$t/origin/scripts/"; touch "$t/origin/docker-compose.yml" "$t/origin/deploy/staging.yml"
git -C "$t/origin" add -A; git -C "$t/origin" commit -qm one; one="$(git -C "$t/origin" rev-parse HEAD)"
echo 2 >"$t/origin/f"; git -C "$t/origin" add -A; git -C "$t/origin" commit -qm two; two="$(git -C "$t/origin" rev-parse HEAD)"
git clone -q "$t/origin" "$t/staging" 2>/dev/null; git -C "$t/staging" checkout -q "$one"
mkdir -p "$t/staging/secrets"; echo k2 >"$t/staging/secrets/master.key"
good() { printf 'POSTGRES_PASSWORD=stagingpw\nBOSSMAN_HOST_PORT=3200\nBOSSMAN_PORTAL_HOST_PORT=3201\nBOSSMAN_DATA=/srv/stg\nCOMPOSE_PROFILES=launcher\nCOMPOSE_PROJECT_NAME=boss-man-staging\nCOMPOSE_FILE=docker-compose.yml:deploy/staging.yml\nBOSSMAN_INSECURE_COOKIES=1\n' >"$t/staging/.env"; }
cat >"$t/bin/docker" <<'FAKE'
#!/usr/bin/env bash
echo "docker $*" >>"$FAKE_LOG"
[[ -n ${FAKE_FAIL:-} && $* == *"$FAKE_FAIL"* ]] && { echo "fake docker: failed" >&2; exit 1; }
case "$*" in
  *"ps -aq --filter label=boss-man.stack=staging --filter label=boss-man.launcher=1"*) printf '%s' "${FAKE_STG_RUNNERS:-}" ;;
  *"ps -aq --filter label=boss-man.stack=staging --filter label=boss-man.netguard=1"*) printf '%s' "${FAKE_STG_GUARDS:-}" ;;
  *"ps -aq --filter label=boss-man.stack=staging --filter label=boss-man.claude-pack=1"*) printf '%s' "${FAKE_STG_PACK:-}" ;;
  *"ps -q"*) echo cid ;; "inspect -f"*) cat "$FAKE_HEALTH" ;; "image inspect"*) exit "${FAKE_NO_IMAGE:-0}" ;;
esac
FAKE
chmod +x "$t/bin/docker"
export FAKE_LOG="$t/docker.log" FAKE_HEALTH="$t/health" BOSSMAN_HEALTH_TIMEOUT=2 PATH="$t/bin:$PATH"; echo healthy >"$t/health"
s="$t/staging/scripts/deploy-staging.sh"
expect_refuse() { # message-fragment
  if out="$("$s" --check 2>&1)"; then fail "should have refused: $1"; fi
  [[ $out == *"$1"* ]] || fail "refusal did not mention '$1': $out"
}

good; "$s" --check >/dev/null || fail "good .env was refused"
good; echo 'COMPOSE_PROJECT_NAME=boss-man' >>"$t/staging/.env"; expect_refuse "production project"
good; sed -i 's/3200/3100/' "$t/staging/.env"; expect_refuse "BOSSMAN_HOST_PORT"
good; sed -i 's#/srv/stg#/srv/prod#' "$t/staging/.env"; expect_refuse "BOSSMAN_DATA is the same"
good; sed -i 's/stagingpw/prodpw/' "$t/staging/.env"; expect_refuse "POSTGRES_PASSWORD is the same"
good; echo k1 >"$t/staging/secrets/master.key"; expect_refuse "master.key is identical"; echo k2 >"$t/staging/secrets/master.key"
good; sed -i '/BOSSMAN_DATA/d' "$t/staging/.env"; expect_refuse "BOSSMAN_DATA"
good; sed -i '/^COMPOSE_FILE/d' "$t/staging/.env"; expect_refuse "COMPOSE_FILE"
# Plain http with Secure cookies: sign-in would loop back to login. A trusted HTTPS proxy is the other way out.
good; sed -i '/^BOSSMAN_INSECURE_COOKIES/d' "$t/staging/.env"; expect_refuse "BOSSMAN_INSECURE_COOKIES=1"
good; sed -i 's/^BOSSMAN_INSECURE_COOKIES=1/BOSSMAN_INSECURE_COOKIES=0/' "$t/staging/.env"; expect_refuse "BOSSMAN_INSECURE_COOKIES=1"
good; sed -i 's/^BOSSMAN_INSECURE_COOKIES=1/BOSSMAN_TRUSTED_PROXIES=172.30.0.9/' "$t/staging/.env"; "$s" --check >/dev/null || fail "trusted proxy without insecure cookies was refused"

# Stricter .env reading: "export", quotes and trailing comments still count.
good; sed -i 's|^COMPOSE_PROJECT_NAME=.*|export COMPOSE_PROJECT_NAME="boss-man"  # oops|' "$t/staging/.env"; expect_refuse "production project"
good; sed -i 's|^BOSSMAN_HOST_PORT=3200|BOSSMAN_HOST_PORT=3100 # prod|' "$t/staging/.env"; expect_refuse "BOSSMAN_HOST_PORT"
good; sed -i 's|^BOSSMAN_DATA=.*|BOSSMAN_DATA="/srv/stg" # ok|' "$t/staging/.env"; "$s" --check >/dev/null || fail "quoted value with a comment was refused"
# No other install to compare against: refuses unless told so.
good
mkdir "$t/alone" && git clone -q "$t/origin" "$t/alone/staging" 2>/dev/null && mkdir -p "$t/alone/staging/secrets" && echo k2 >"$t/alone/staging/secrets/master.key" && cp "$t/staging/.env" "$t/alone/staging/.env"
if out="$("$t/alone/staging/scripts/deploy-staging.sh" --check 2>&1)"; then fail "no-peer check passed"; fi
[[ $out == *BOSSMAN_PRODUCTION_DIRS* ]] || fail "no-peer refusal: $out"
BOSSMAN_ISOLATION_NO_PEERS=1 "$t/alone/staging/scripts/deploy-staging.sh" --check >/dev/null || fail "no-peer override refused"
BOSSMAN_PRODUCTION_DIRS="$t/prod" "$t/alone/staging/scripts/deploy-staging.sh" --check >/dev/null || fail "explicit production dir refused"
# Two deploys at once: the second refuses while the first holds the lock.
good; (exec 8>"$t/staging/.git/staging-deploy.lock"; flock -n 8 && sleep 3) & sleep 1
if out="$("$s" "$two" 2>&1)"; then fail "ran while another deploy held the lock"; fi
[[ $out == *"already running"* ]] || fail "lock refusal: $out"
wait

# deploy.sh and update-runner.sh are production's: in a staging folder they refuse before touching docker.
good; : >"$FAKE_LOG"
for sc in deploy.sh update-runner.sh; do
  if out="$(cd "$t/staging" && "scripts/$sc" 2>&1)"; then fail "$sc ran in a staging folder"; fi
  [[ $out == *"not the production install"* ]] || fail "$sc refusal: $out"
done
[[ ! -s $FAKE_LOG ]] || fail "docker was called by a refused script: $(cat "$FAKE_LOG")"
# A staging folder whose .env names no project and no stack is still caught by its overlay.
printf 'COMPOSE_FILE=docker-compose.yml:deploy/staging.yml # overlay\n' >"$t/staging/.env"
for sc in deploy.sh update-runner.sh; do
  if out="$(cd "$t/staging" && "scripts/$sc" 2>&1)"; then fail "$sc ran with only the staging overlay set"; fi
  [[ $out == *"not the production install"* ]] || fail "$sc overlay refusal: $out"
done
good

good; : >"$FAKE_LOG"
"$s" --dry-run "$two" >"$t/dry.out"
grep -q '^\[dry-run\] .*docker\|\[dry-run\] dc\|\[dry-run\]' "$t/dry.out" || fail "dry run printed nothing"
[[ $(git -C "$t/staging" rev-parse HEAD) == "$one" ]] || fail "dry run moved the checkout"
! grep -q 'compose' "$FAKE_LOG" || fail "dry run called docker compose"

: >"$FAKE_LOG"
"$s" "$two" >/dev/null || fail "deploy failed"
[[ $(git -C "$t/staging" rev-parse HEAD) == "$two" ]] || fail "did not land on the requested commit"
grep -q -- "-p boss-man-staging -f docker-compose.yml -f deploy/staging.yml build server launcher netguard" "$FAKE_LOG" || fail "build command: $(cat "$FAKE_LOG")"
grep -q -- "-p boss-man-staging .* up -d server launcher" "$FAKE_LOG" || fail "up command"
! grep -q -- "-p boss-man " "$FAKE_LOG" || fail "touched the production project"
"$s" "$two" >/dev/null || fail "second deploy of the same commit failed"
[[ $(git -C "$t/staging" rev-parse HEAD) == "$two" ]] || fail "repeat moved the checkout"

"$s" --rollback >/dev/null || fail "rollback failed"
[[ $(git -C "$t/staging" rev-parse HEAD) == "$one" ]] || fail "rollback did not return to the previous commit"

# A branch name means the remote's branch, not a stale local one; a failed deploy is never a rollback target.
echo 3 >"$t/origin/f"; git -C "$t/origin" add -A; git -C "$t/origin" commit -qm three; three="$(git -C "$t/origin" rev-parse HEAD)"
echo 4 >"$t/origin/f"; git -C "$t/origin" add -A; git -C "$t/origin" commit -qm four; four="$(git -C "$t/origin" rev-parse HEAD)"
branch="$(git -C "$t/origin" rev-parse --abbrev-ref HEAD)"
"$s" "$branch" >/dev/null || fail "deploy of branch failed"
[[ $(git -C "$t/staging" rev-parse HEAD) == "$four" ]] || fail "branch name deployed a stale local branch"
echo unhealthy >"$t/health"
if "$s" "$three" >/dev/null 2>&1; then fail "unhealthy deploy reported success"; fi
echo healthy >"$t/health"
"$s" "$two" >/dev/null || fail "deploy after a failed one"
"$s" --rollback >/dev/null || fail "rollback 2"
[[ $(git -C "$t/staging" rev-parse HEAD) == "$four" ]] || fail "rollback landed on $(git -C "$t/staging" rev-parse HEAD), not the last healthy commit"
# A failed image build stops before anything starts (BOS-1169: the runner image's apt-get failed on the owner's host
# and the script still started db, launcher and server), and the failed commit is not recorded as healthy.
for f in "build server" "build runner-app-co"; do
  : >"$FAKE_LOG"
  if FAKE_FAIL="$f" FAKE_NO_IMAGE=1 "$s" "$two" >"$t/fail.out" 2>&1; then fail "deploy went on after a failed '$f'"; fi
  ! grep -q " up -d" "$FAKE_LOG" || fail "started the stack after a failed '$f': $(cat "$FAKE_LOG")"
  grep -q "nothing was started" "$t/fail.out" || fail "failed '$f' message: $(cat "$t/fail.out")"
  [[ $(cat "$t/staging/.git/staging-healthy-commit") == "$four" ]] || fail "failed '$f' recorded as healthy"
done
grep -q "build runner-app-co" "$FAKE_LOG" || fail "runner build case never reached the runner build"

# BOS-4484: --stop stops staging's launcher first, stops & removes staging's launcher-managed containers (runners, netguards),
# then brings down the staging compose stack WITHOUT -v (keeping volumes, data and images), never touching production.
: >"$FAKE_LOG"
FAKE_STG_RUNNERS=$'stg-r1\nstg-r2\n' FAKE_STG_GUARDS=$'stg-g1\n' "$s" --stop >/dev/null || fail "--stop failed"
grep -q -- "-p boss-man-staging -f docker-compose.yml -f deploy/staging.yml stop launcher" "$FAKE_LOG" || fail "--stop did not stop launcher first: $(cat "$FAKE_LOG")"
grep -q -- "^docker stop stg-r1 stg-r2 stg-g1$" "$FAKE_LOG" || fail "--stop did not stop staging runners and netguards: $(cat "$FAKE_LOG")"
grep -q -- "^docker rm -f stg-r1 stg-r2 stg-g1$" "$FAKE_LOG" || fail "--stop did not remove staging runners and netguards: $(cat "$FAKE_LOG")"
grep -q -- "-p boss-man-staging -f docker-compose.yml -f deploy/staging.yml down --remove-orphans" "$FAKE_LOG" || fail "--stop did not bring down staging compose: $(cat "$FAKE_LOG")"
! grep -q -- "down.*-v" "$FAKE_LOG" || fail "--stop passed -v (would delete volumes): $(cat "$FAKE_LOG")"
! grep -q -- "-p boss-man " "$FAKE_LOG" || fail "--stop touched production project: $(cat "$FAKE_LOG")"
# Order check: launcher stops before runners are removed, and runners are removed before compose down removes the network.
l_stop="$(grep -n "stop launcher" "$FAKE_LOG" | head -n 1 | cut -d: -f1)"
l_rm="$(grep -n "^docker rm -f stg-r1" "$FAKE_LOG" | head -n 1 | cut -d: -f1)"
l_down="$(grep -n "down --remove-orphans" "$FAKE_LOG" | head -n 1 | cut -d: -f1)"
((l_stop < l_rm && l_rm < l_down)) || fail "--stop order wrong (launcher=$l_stop rm=$l_rm down=$l_down): $(cat "$FAKE_LOG")"
# Idempotent: safe to run twice when staging is already stopped (no running staging runners).
: >"$FAKE_LOG"
"$s" --stop >/dev/null || fail "second --stop (already stopped) failed"
! grep -q "^docker rm" "$FAKE_LOG" || fail "second --stop tried to remove containers when none existed: $(cat "$FAKE_LOG")"
# --dry-run --stop changes nothing.
: >"$FAKE_LOG"
"$s" --dry-run --stop >"$t/dry-stop.out"
grep -q "\[dry-run\]" "$t/dry-stop.out" || fail "--dry-run --stop printed nothing"
[[ ! -s $FAKE_LOG ]] || fail "--dry-run --stop called docker: $(cat "$FAKE_LOG")"
# --stop refuses extra commit or --rollback, and refuses an invalid BOSSMAN_STACK.
if out="$("$s" --stop "$two" 2>&1)"; then fail "--stop accepted a commit: $out"; fi
[[ $out == *"takes no commit"* ]] || fail "--stop commit error: $out"
if out="$("$s" --stop --rollback 2>&1)"; then fail "--stop accepted --rollback: $out"; fi
[[ $out == *"takes no commit"* ]] || fail "--stop rollback error: $out"
good; echo 'BOSSMAN_STACK=runner' >>"$t/staging/.env"
if out="$("$s" --stop 2>&1)"; then fail "--stop accepted reserved BOSSMAN_STACK=runner: $out"; fi
[[ $out == *"not a valid staging stack name"* ]] || fail "--stop stack error: $out"
good
# Start-from-stopped path: deploying after --stop brings staging back up cleanly and stays isolated from production.
: >"$FAKE_LOG"
"$s" "$two" >/dev/null || fail "start-from-stopped deploy failed"
grep -q -- "-p boss-man-staging .* up -d server launcher" "$FAKE_LOG" || fail "start-from-stopped did not start stack: $(cat "$FAKE_LOG")"
! grep -q -- "-p boss-man " "$FAKE_LOG" || fail "start-from-stopped touched production: $(cat "$FAKE_LOG")"

echo "deploy-staging.test.sh: ok"
