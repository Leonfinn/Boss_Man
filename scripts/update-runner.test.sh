#!/usr/bin/env bash
# update-runner.sh against a fake docker: the default asks Boss Man to drain and recreates nothing;
# --now recreates every runner at once; a failed canary changes nothing. Run: scripts/update-runner.test.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*"; exit 1; }
mkdir "$T/bin" "$T/repo" "$T/deployer" "$T/deployer/inbox"
cat >"$T/bin/docker" <<'FAKE'
#!/usr/bin/env bash
echo "docker $*" >>"$FAKE_LOG"
# BOS-4512: the commit the launcher build is stamped with (what compose passes on as the image's build arg).
[[ $* == "compose build launcher" ]] && echo "launcher build BOSSMAN_COMMIT=${BOSSMAN_COMMIT-unset}" >>"$FAKE_LOG"
case "$*" in
  "run --rm"*) exit "${CANARY_RC:-0}" ;;
  "builder prune"*) echo "Total: 1GB"; exit "${PRUNE_RC:-0}" ;;
  "image prune"*) echo "Total reclaimed space: 1GB"; exit "${IMAGE_PRUNE_RC:-0}" ;;
  "image inspect --format"*) echo sha256:oldguard ;;
  "image inspect boss-man-runner:current") [[ ${HAVE_CURRENT:-1} == 1 ]] || exit 1 ;;
  "ps -q"*) [[ ${HAVE_LAUNCHER:-1} == 1 ]] && echo launcher-1 || true ;;
esac
FAKE
chmod +x "$T/bin/docker"
cp "$here/update-runner.sh" "$T/repo/"
mkdir -p "$T/repo/scripts"; cp "$here/prune-build-cache.sh" "$here/prune-images.sh" "$T/repo/scripts/"
export PATH="$T/bin:$PATH" FAKE_LOG="$T/docker.log" BOSSMAN_DEPLOYER="$T/deployer" COMPOSE_PROFILES=launcher
cd "$T/repo"
run() { : >"$FAKE_LOG"; rm -f "$T/deployer/inbox/drain.json" "$T/deployer/inbox/drain-cancel.json"; ./update-runner.sh "$@" >"$T/out" 2>&1; }
# The reason in a request file the script wrote ("none" when it carries no reason).
reason_of() { node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(j.reason ?? "none")' "$1"; }
logged() { grep -qF -- "$1" "$FAKE_LOG"; }
# BOS-3774: what the owner reads in the terminal has no decision number, no "canary", no "colour", "standby" or "leader",
# and writes button paths with an arrow, never ">". Run after each run whose output is checked.
plain_out() {
  local bad
  bad="$(grep -nE 'DR-[0-9]|[Cc]anary|[Cc]olour|[Ss]tandby|[Ll]eader|Settings >|Updates >' "$T/out" || true)"
  [[ -z $bad ]] || fail "$1: the output has words the owner shouldn't read: $bad"
}

# Default: image promoted, drain requested, no runner touched, and the launcher rebuilt (BOS-335).
run
plain_out "default update"
grep -qF "Boss Man is now waiting for running agents to finish. Nothing new starts meanwhile." "$T/out" || fail "the drain request says nothing in plain words"
grep -qF "Settings → Server and runner → Updates → Cancel the runner update." "$T/out" || fail "the cancel path has no arrows"
grep -qF "Asked Boss Man to drain" "$T/out" && fail "the old drain sentence is back"
grep -qF "Running the safety check on the new image" "$T/out" || fail "the safety check step is not named plainly"
grep -qF "the swap itself happens later" "$T/out" || fail "the switch timing line is not in plain words"
logged "docker tag boss-man-runner:candidate boss-man-runner:current" || fail "image not promoted"
logged "docker tag sha256:oldguard boss-man-netguard:pending-previous" || fail "the old network guard was not held before the build (BOS-1417)"
logged "docker tag boss-man-netguard:pending-previous boss-man-netguard:previous" || fail "the previous network guard image was not kept"
logged "recreate-all" && fail "default recreated the runners"
logged "compose up -d --no-build" && fail "default restarted compose runners"
logged "docker compose build launcher" || fail "default did not rebuild the launcher"
logged "compose up -d --no-deps launcher" || fail "default did not recreate the launcher"
# BOS-2924: the build cache is pruned once, after the runner image build finished and before the canary runs.
[[ $(grep -c "docker builder prune --force --filter until=168h" "$FAKE_LOG") == 1 ]] || fail "didn't prune the build cache once"
b=$(grep -n "docker build --pull" "$FAKE_LOG" | head -1 | cut -d: -f1); p=$(grep -n "docker builder prune" "$FAKE_LOG" | head -1 | cut -d: -f1); c=$(grep -n "docker run --rm" "$FAKE_LOG" | head -1 | cut -d: -f1)
((b < p && p < c)) || fail "the prune was not between the image build and the canary ($b, $p, $c)"
# A prune that fails changes nothing about the result.
PRUNE_RC=1 run || fail "a failing build cache prune failed the update"
logged "docker builder prune" || fail "the failing prune was not tried"
logged "docker tag boss-man-runner:candidate boss-man-runner:current" || fail "image not promoted after a failing prune"
logged "docker compose build launcher" || fail "launcher not rebuilt after a failing prune"
# BOS-2925: old untagged images are pruned once, after :current and :previous are tagged (so both are tagged, never
# dangling), and never with --all, so neither can be removed.
[[ $(grep -c "docker image prune --force --filter until=72h" "$FAKE_LOG") == 1 ]] || fail "didn't prune images once"
! grep -Eq "image prune.* (-a|--all)( |$)" "$FAKE_LOG" || fail "the image prune removes tagged images"
t1=$(grep -n "docker tag boss-man-runner:candidate boss-man-runner:current" "$FAKE_LOG" | head -1 | cut -d: -f1); ip=$(grep -n "docker image prune" "$FAKE_LOG" | head -1 | cut -d: -f1)
((t1 < ip)) || fail "the image prune ran before the new image was tagged current ($t1, $ip)"
# A failed canary keeps the old image and prunes no images (the update did not finish).
CANARY_RC=1 run || true
logged "docker image prune" && fail "pruned images after a failed canary (BOS-2925)"
# An image prune that fails changes nothing about the result.
IMAGE_PRUNE_RC=1 run || fail "a failing image prune failed the update"
logged "docker image prune" || fail "the failing image prune was not tried"
logged "docker compose build launcher" || fail "launcher not rebuilt after a failing image prune"
run
[[ -s $T/deployer/inbox/drain.json ]] || fail "no drain request written"
node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$T/deployer/inbox/drain.json" || fail "drain.json is not JSON"
[[ $(find "$T/deployer/inbox" -type f | wc -l) == 1 ]] || fail "temp file left in the inbox"

# A symlink planted at the request's name (the server can write to inbox) is replaced, never followed.
# Also at the temp names a PID-based writer would use, since the next process IDs are guessable.
echo "precious" >"$T/victim"
rm -f "$T/deployer/inbox/drain.json"; ln -s "$T/victim" "$T/deployer/inbox/drain.json"
# shellcheck disable=SC2016 # the node script's ${dir} is JavaScript, not shell
node -e 'const fs=require("fs");const [tgt,dir]=process.argv.slice(1);for(let p=process.pid;p<process.pid+400;p++){try{fs.symlinkSync(tgt,`${dir}/.drain.${p}.tmp`)}catch(e){}}' "$T/victim" "$T/deployer/inbox"
: >"$FAKE_LOG"; ./update-runner.sh >"$T/out" 2>&1
[[ $(cat "$T/victim") == precious ]] || fail "the drain request followed a planted symlink"
[[ -f $T/deployer/inbox/drain.json && ! -L $T/deployer/inbox/drain.json ]] || fail "the planted symlink was not replaced"
find "$T/deployer/inbox" -name '.drain.*' -delete

# --now: the old behaviour, immediately, and no drain request.
run --now
logged "exec launcher-1 node dist/main.js recreate-all" || fail "--now did not recreate the runners"
[[ ! -e $T/deployer/inbox/drain.json ]] || fail "--now asked for a drain"

# No deployer folder (manual run): tells the owner where to start the drain, recreates nothing.
saved="$BOSSMAN_DEPLOYER"; unset BOSSMAN_DEPLOYER
run
plain_out "manual run"
grep -qF "Settings → Server and runner → Updates → Update runners (running agents finish first)" "$T/out" || fail "no manual instructions"
logged "recreate-all" && fail "manual run recreated the runners"
# ...unless .env names the deployer folder, which is how a hand run finds it.
echo "BOSSMAN_DEPLOYER=$saved" >.env
run
[[ -s $T/deployer/inbox/drain.json ]] || fail "a hand run did not find the deployer folder in .env"
rm .env
export BOSSMAN_DEPLOYER="$saved"

# No launcher: nothing to drain onto, so it restarts at once and says so.
HAVE_LAUNCHER=0 run
grep -q "no launcher" "$T/out" || fail "no warning without a launcher"
logged "compose up -d --no-build" || fail "no restart without a launcher"
[[ ! -e $T/deployer/inbox/drain.json ]] || fail "drain asked for without a launcher"

# Rollback drains too; --now makes it immediate.
run --rollback
logged "docker tag boss-man-runner:previous boss-man-runner:current" || fail "rollback did not retag"
logged "docker tag boss-man-netguard:previous boss-man-netguard:current" || fail "rollback did not restore the network guard"
[[ -s $T/deployer/inbox/drain.json ]] || fail "rollback did not ask for a drain"
logged "recreate-all" && fail "rollback recreated at once"
run --rollback --now
logged "recreate-all" || fail "rollback --now did not recreate"

# --settings (BOS-594): no build, the launcher re-reads .env, and a drain marked "setting change"; no runner touched.
run --settings
logged "docker build" && fail "--settings built an image"
logged "compose up -d --no-deps launcher" || fail "--settings did not recreate the launcher"
logged "recreate-all" && fail "--settings recreated the runners at once"
node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if (j.reason !== "setting change") process.exit(1)' "$T/deployer/inbox/drain.json" || fail "--settings drain request does not say setting change"
# ...the image drain's request carries no reason, so the server treats it as an update as before.
run
node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if ("reason" in j) process.exit(1)' "$T/deployer/inbox/drain.json" || fail "an image update's drain request carries a reason"
# ...without a deployer folder it refuses and changes nothing (the Settings button would only drain onto a new image).
saved="$BOSSMAN_DEPLOYER"; unset BOSSMAN_DEPLOYER
if run --settings; then fail "--settings without a deployer folder succeeded"; fi
logged "compose up" && fail "--settings without a deployer folder touched the launcher"
export BOSSMAN_DEPLOYER="$saved"
# ...without a launcher there is nothing to drain onto: refuse unless --now.
if HAVE_LAUNCHER=0 run --settings; then fail "--settings without a launcher succeeded"; fi
logged "compose up" && fail "--settings without a launcher restarted something"
run --settings --now
logged "compose up -d --no-deps launcher" || fail "--settings --now did not recreate the launcher first"
logged "recreate-all" || fail "--settings --now did not recreate the runners"
[[ ! -e $T/deployer/inbox/drain.json ]] || fail "--settings --now asked for a drain"

# BOS-764 (QA, BOS-826): the image is stamped with the commit it is built from, so Boss Man can close a "Build and update runners"
# ask the image already satisfies. Outside a git checkout the stamp is empty (the runner then reports none) and the build still runs.
run
logged "--build-arg BOSSMAN_IMAGE_COMMIT= " || fail "a build outside a checkout did not pass an empty image commit: $(grep 'docker build --pull' "$FAKE_LOG")"
logged "docker tag boss-man-runner:candidate boss-man-runner:current" || fail "a build outside a checkout was not promoted"
git init -q . && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init
head="$(git rev-parse HEAD)"
run
logged "--build-arg BOSSMAN_IMAGE_COMMIT=$head " || fail "the build did not stamp the checkout's commit: $(grep 'docker build --pull' "$FAKE_LOG")"
# ...and the stamp is the 40-character sha the runner and the server both require.
[[ $head =~ ^[0-9a-f]{40}$ ]] || fail "the checkout commit is not a full sha: $head"
# BOS-4512: the launcher is stamped with the same commit, so a by-hand update's launcher step closes on its own answer (GET /version).
logged "launcher build BOSSMAN_COMMIT=$head" || fail "the launcher build was not stamped with the checkout's commit: $(grep 'launcher build' "$FAKE_LOG")"

# BOS-1583: runner add-ons. Hand-set RUNNER_ADDONS in .env keeps working until the owner saves the tick boxes; the saved
# file (inbox/runner-addons, written by the server) then wins; what was built is recorded in outbox/runner-addons.built.
mkdir -p "$T/deployer/outbox"
echo "RUNNER_ADDONS=agent-browser" >>.env
run
logged "--build-arg RUNNER_ADDONS=agent-browser " || fail "RUNNER_ADDONS from .env was not built: $(grep 'docker build --pull' "$FAKE_LOG")"
[[ $(cat "$T/deployer/outbox/runner-addons.built") == agent-browser ]] || fail "the built add-ons were not recorded"
echo "webkit,agent-browser" >"$T/deployer/inbox/runner-addons"
run
logged "--build-arg RUNNER_ADDONS=webkit,agent-browser " || fail "the saved tick boxes did not win over .env"
[[ $(cat "$T/deployer/outbox/runner-addons.built") == webkit,agent-browser ]] || fail "the built record does not follow the saved choice"
# Everything unticked is a plain image, even with .env naming an add-on.
echo "" >"$T/deployer/inbox/runner-addons"
run
logged "--build-arg RUNNER_ADDONS= " || fail "an empty saved choice did not build the plain image"
# Anything that is not a plain id list (the server can write inbox) is ignored with a warning, never built or shell-expanded.
echo 'webkit;touch /tmp/x' >"$T/deployer/inbox/runner-addons"
run
logged "--build-arg RUNNER_ADDONS=agent-browser " || fail "a bad saved file was not ignored"
grep -q "not a plain list of add-on ids" "$T/out" || fail "no warning for a bad saved file"
# A symlink at the saved name is never followed.
rm -f "$T/deployer/inbox/runner-addons"; echo "webkit" >"$T/victim2"; ln -s "$T/victim2" "$T/deployer/inbox/runner-addons"
run
logged "--build-arg RUNNER_ADDONS=agent-browser " || fail "a symlinked saved file was followed"
rm -f "$T/deployer/inbox/runner-addons" "$T/deployer/outbox/runner-addons.built" .env

# BOS-1955: the early "building" hold. On a good run it is asked for before the first docker build, and the real drain
# replaces it with no cancel file; no deployer folder or no launcher means nothing is written at all.
hold_probe="$T/hold-probe"
# A docker wrapper that records, at the first build, whether the building hold file already exists and what it says.
mv "$T/bin/docker" "$T/bin/docker.real"
cat >"$T/bin/docker" <<'WRAP'
#!/usr/bin/env bash
if [[ $1 == build && ! -e $HOLD_PROBE ]]; then
  if [[ -f $BOSSMAN_DEPLOYER/inbox/drain.json ]]; then cat "$BOSSMAN_DEPLOYER/inbox/drain.json" >"$HOLD_PROBE"; else echo none >"$HOLD_PROBE"; fi
fi
exec "$(dirname "$0")/docker.real" "$@"
WRAP
chmod +x "$T/bin/docker"
export HOLD_PROBE="$hold_probe"
rm -f "$hold_probe"; run
grep -q '"reason":"building"' "$hold_probe" || fail "the building hold was not on file before the first docker build: $(cat "$hold_probe")"
[[ $(reason_of "$T/deployer/inbox/drain.json") == none ]] || fail "the real drain did not replace the building hold"
[[ ! -e $T/deployer/inbox/drain-cancel.json ]] || fail "a good update left a cancel file"
grep -q "hold new work while the image is built" "$T/out" || fail "no message about the early hold"
# No launcher: no drain would follow, so no early hold either.
rm -f "$hold_probe"; HAVE_LAUNCHER=0 run
grep -q none "$hold_probe" || fail "an early hold was written with no launcher: $(cat "$hold_probe")"
[[ ! -e $T/deployer/inbox/drain-cancel.json ]] || fail "a cancel file was written with no launcher"
# No deployer folder: nothing written anywhere.
saved="$BOSSMAN_DEPLOYER"; unset BOSSMAN_DEPLOYER
rm -f "$hold_probe"; run
[[ $(find "$T/deployer/inbox" "$T/deployer/state" -type f 2>/dev/null | wc -l) == 0 ]] || fail "request files were written without a deployer folder"
export BOSSMAN_DEPLOYER="$saved"
# A failed build (the docker build itself exits non-zero) cancels the hold by itself.
mv "$T/bin/docker.real" "$T/bin/docker.real.ok"
cat >"$T/bin/docker.real" <<'BAD'
#!/usr/bin/env bash
echo "docker $*" >>"$FAKE_LOG"
if [[ $1 == build && $* == *apps/runner/Dockerfile* ]]; then exit 7; fi
case "$*" in
  "image inspect --format"*) echo sha256:oldguard ;;
  "ps -q"*) echo launcher-1 ;;
esac
BAD
chmod +x "$T/bin/docker.real"
if run; then fail "a failed build succeeded"; fi
[[ $(reason_of "$T/deployer/inbox/drain.json") == building ]] || fail "a failed build changed the hold request"
[[ -s $T/deployer/inbox/drain-cancel.json ]] || fail "a failed build did not cancel the building hold"
mv -f "$T/bin/docker.real.ok" "$T/bin/docker.real"

# A failed canary promotes nothing and asks for nothing (the early hold is cancelled, never turned into a real drain).
if CANARY_RC=1 run; then fail "a failed canary succeeded"; fi
logged "docker tag boss-man-runner:candidate" && fail "a failed canary was promoted"
logged "boss-man-netguard:previous" && fail "a failed canary moved the network guard's :previous tag"
[[ $(reason_of "$T/deployer/inbox/drain.json") == building ]] || fail "a failed canary asked for a real drain"
[[ -s $T/deployer/inbox/drain-cancel.json ]] || fail "a failed canary did not cancel the building hold"
plain_out "failed safety check on an update"
grep -qF "The safety check failed, so nothing changed: the runners keep running the image they have now." "$T/out" || fail "an update's failed safety check lost its message"
logged "compose up" && fail "a failed canary on an existing install started services"
# BOS-1893: on a first install (no :current image) a failed canary still starts db, server and launcher, says so, and exits non-zero.
if HAVE_CURRENT=0 CANARY_RC=1 run; then fail "a failed first-install canary succeeded"; fi
logged "docker compose up -d --no-build db server launcher" || fail "a failed first-install canary did not start db, server, launcher"
plain_out "failed safety check on a first install"
grep -q "first install" "$T/out" || fail "no first-install message"
grep -qF "Boss Man's web page is starting. Agents can't run until the runner image is built." "$T/out" || fail "first install doesn't say agents can't run yet"
grep -qF "the safety check failed" "$T/out" || fail "first install doesn't name the safety check in its next step"
grep -q "keep running the image they have now" "$T/out" && fail "first install got the existing-install message"
logged "recreate-all" && fail "a failed first-install canary recreated runners"
if ./update-runner.sh --bogus >/dev/null 2>&1; then fail "unknown flag accepted"; fi
# A pinned Claude Code version is refused in plain words: no decision number.
if ./update-runner.sh 2.1.50 >"$T/out" 2>&1; then fail "a pinned version was accepted"; fi
plain_out "pinned version"
grep -qF "it is pinned in the repository (apps/runner/claude-pack/package.json)." "$T/out" || fail "the pinned-version refusal lost its message"
# BOS-1913: each step prints its own Timing line, including the switch, and a total.
run
plain_out "timing lines"
for step in "network guard build" "runner image build" "safety check" "launcher rebuild" "runner switch" "total"; do
  grep -q "^Timing: $step" "$T/out" || fail "no Timing line for $step: $(cat "$T/out")"
done
echo "update-runner.test.sh: ok"
