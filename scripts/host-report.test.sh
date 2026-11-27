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
# so does what it says.
node "$here/sync-host-report-facts.mjs" --check >"$T/check" 2>&1 || { cat "$T/check"; fail "host-report.sh and host-deployer.sh hold different facts blocks"; }
(cd "$here/.." && node --test scripts/sync-host-report-facts.test.mjs) >"$T/check" 2>&1 || { cat "$T/check"; fail "the facts-block tool failed its own tests"; }

# 2. Both files parse, and the reporter needs no root and no docker to be written at all.
bash -n "$here/host-report.sh" || fail "host-report.sh does not parse"
bash -n "$here/host-deployer.sh" || fail "host-deployer.sh does not parse"
# The reporter never runs a deploy, a build or a check script, and asks for no privilege.
grep -nE '^\s*(sudo|doas)\b' "$here/host-report.sh" && fail "host-report.sh asks for root"
grep -nE '(deploy|rebuild-live|update-runner)\.sh' "$here/host-report.sh" | grep -v '^\s*[0-9]*:.*#' && fail "host-report.sh runs a deploy script"

# --- a checkout shaped like a real install: <install>/src/scripts and <install>/deployer ---
I="$T/install"; mkdir -p "$I/src/scripts" "$I/src/apps/server" "$I/deployer/inbox" "$I/deployer/outbox" "$I/deployer/state"
cp "$here/host-report.sh" "$I/src/scripts/"
printf '#!/usr/bin/env bash\n' >"$I/src/scripts/deploy.sh"
cp "$here/host-deployer.sh" "$I/src/scripts/host-deployer.sh"
printf 'a\n' >"$I/src/apps/server/a"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q -b main "$I/src"; git -C "$I/src" add -A; git -C "$I/src" commit -qm base
git -C "$I/src" remote add origin "$T/origin.git" # unreachable on purpose: the probe only says "failed", never hides it
unset BOSSMAN_DEPLOYER BOSSMAN_BACKUP_DIR BOSSMAN_DATA

# 3. Run by hand, with nothing set: it writes the report, says nothing, and leaves a file Boss Man can read.
out="$(cd "$I/src" && bash scripts/host-report.sh 2>&1)" || { echo "$out"; fail "host-report failed when run by hand"; }
[[ -z $out ]] || fail "host-report spoke when it had nothing to say: $out"
[[ -f $I/deployer/outbox/host.json ]] || fail "no report written"
has "$I/deployer/outbox/host.json" '{"version": 1, "name":'
has "$I/deployer/outbox/host.json" "\"path\": \"$(cd "$I/deployer" && pwd)\""
[[ $(stat -c %a "$I/deployer/outbox/host.json") == 644 ]] || fail "the report is not mode 644"
# It says which script it runs from: the reporter's own sha, and the deployer copy's (the code that runs as root).
has "$I/deployer/outbox/host.json" "\"deployer\": {\"scriptSha\": \"$(sha256sum "$I/src/scripts/host-report.sh" | cut -d' ' -f1)\", \"repoSha\": \"$(sha256sum "$I/src/scripts/host-deployer.sh" | cut -d' ' -f1)\"}"
# A failed read of origin is reported as "failed", with a short reason that keeps the token-shaped values off.
has "$I/deployer/outbox/host.json" '"probe": "failed"'
hasnt "$I/deployer/outbox/host.json" '"embeddedCredentials": true'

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
sleep 1.1 # writtenAt is to the second: the next runs must differ in it for the comparison to mean anything
(cd "$I/src" && bash scripts/host-report.sh) || fail "the second run failed"
[[ $(cat "$I/deployer/outbox/host.json") != "$old1" ]] || fail "the report was not replaced"
[[ -z $(find "$I/deployer/outbox" -name 'host.json.tmp*') ]] || fail "a temp file was left beside host.json"
(cd "$I/src" && bash scripts/host-report.sh) || fail "the third run failed"
before2="$(cat "$I/deployer/outbox/host.json")" # the latest report: --self-check must leave exactly this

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
printf 'SOAK_SECONDS=abc\n' >"$I/deployer/host.conf"; chmod 600 "$I/deployer/host.conf"
(cd "$I/src" && BOSSMAN_DEPLOYER="$I/deployer" bash scripts/host-deployer.sh --self-check) >"$T/out" 2>&1 && fail "--self-check accepted a bad setting"
has "$T/out" "SOAK_SECONDS is not a whole number"
rm -f "$I/deployer/host.conf"

echo "host-report.test.sh: ok"
