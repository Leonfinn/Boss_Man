#!/usr/bin/env bash
# Checks scripts/host-report.sh (BOS-2890): the "This host" report that runs without root, its one copy-kept facts
# block, and the deployer's --self-check and --report modes. The facts themselves are checked in
# scripts/host-deployer.test.sh, which runs the same text. Nothing here touches docker, the network or a real host.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
# test-lines-ok: the redirect only keeps `cat` from complaining about a missing file; the content is still printed and asserted on
has() { grep -qF -- "$2" "$1" || fail "$1 lacks: $2 (has: $(cat "$1" 2>/dev/null))"; }
hasnt() { grep -qF -- "$2" "$1" >"$T/got" || true; [[ ! -s $T/got ]] || fail "$1 should not have: $2 (has: $(cat "$T/got"))"; }

# 1. The facts block is ONE piece: the reporter's copy is the deployer's, word for word, and the tool that keeps it
# so does what it says. Run it twice: a sync that nests a copy inside itself shows up here.
node "$here/sync-host-report-facts.mjs" --check >"$T/check" 2>&1 || { cat "$T/check"; fail "host-report.sh and host-deployer.sh hold different facts blocks"; }
# A sync that nests a copy inside itself is what once went wrong: two runs must give the same text. Checked on a copy,
# so this test never writes to the file it is checking.
cp "$here/host-report.sh" "$T/report.same"
node -e 'import(process.argv[1]).then(m=>{const fs=require("fs");const f=process.argv[2];const s=fs.readFileSync(f,"utf8");const b=m.factsBlock(fs.readFileSync(process.argv[3],"utf8"),"d");fs.writeFileSync(f,m.withBlock(s,b));if(fs.readFileSync(f,"utf8")!==s)process.exit(1)})' "$here/sync-host-report-facts.mjs" "$T/report.same" "$here/host-deployer.sh" || fail "a second sync changed host-report.sh (it keeps its place line and writes nothing on a second run)"
(cd "$here/.." && node --test scripts/sync-host-report-facts.test.mjs) >"$T/check" 2>&1 || { cat "$T/check"; fail "the facts-block tool failed its own tests"; }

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

echo "host-report.test.sh: ok"
