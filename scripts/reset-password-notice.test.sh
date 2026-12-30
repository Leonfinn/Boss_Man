#!/usr/bin/env bash
# BOS-5047: runs the forgotten-password reset blocks of install-images.test.sh against stand-in docker, curl and jq,
# and checks the public ::notice: printed only on a full pass (blue and green), and never holding a secret.
# shellcheck disable=SC2015,SC2016,SC2317
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fail=1; }

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
src=scripts/install-images.test.sh
{
  sed -n '/^reset_blue_ok=0/,/^# BOS-4285 (/p' "$src"
  sed -n '/^if \[ "\$run_updater_live" = 1 \]; then$/,/^exit "\$fail"$/p' "$src"
} >"$T/blocks.sh"
grep -q '^reset_blue_ok=0' "$T/blocks.sh" && grep -q '^exit "\$fail"$' "$T/blocks.sh" \
  || { bad "the reset blocks were not found in $src"; exit 1; }

cat >"$T/stubs.sh" <<'EOF'
P=smoke base_port=1 reg_host=localhost fail=0 fails=""
ok() { :; }
bad() { echo "FAIL $1"; fail=1; fails="${fails}FAIL $1"; }
call() { :; }
reset_cmd='fake-reset'
fake-reset() {
  local n=2 s=s
  read -r _
  [ -e "$S/green" ] && n=1 s=''
  echo "stray docker line"
  echo "Password updated for owner \"ci-owner\".${LEAK:-}"
  echo "Ended $n existing sign-in session$s."
  echo 'Open Boss Man in your browser and sign in with your new password.'
}
export -f fake-reset
docker() { case "$1" in ps) echo abc ;; inspect) echo /smoke-server-green ;; esac; }
jq() { case "$*" in *-e*) cat >/dev/null ;; *) echo id1 ;; esac; }
curl() {
  local all="$*" hdr="" body="" code=200
  while [ $# -gt 0 ]; do case "$1" in -D) hdr="$2"; shift ;; -o) body="$2"; shift ;; esac; shift; done
  [ -z "$hdr" ] || echo 'set-cookie: bm_session=session-token-value; Path=/' >"$hdr"
  case "$all" in
    */api/setup*) code=201 ;;
    */api/me*) code=401; [ "${STALE:-}" = blue ] && code=200; [ "${STALE:-}" = green ] && [ -e "$S/green" ] && code=200 ;;
    *initial-ci-password*/api/login*) [ -e "$S/reset-done" ] && code=401; case "$all" in *reset-s2*) code=200 ;; esac ;;
    *reset-on-blue*/api/login*) [ -e "$S/green" ] && code=401 ;;
    */api/login*) ;;
    *'-d '*/api/companies*) code=201 ;;
  esac
  case "$all" in *reset-co.body*) : >"$S/reset-done" ;; esac
  [ -z "$body" ] || [ "$body" = /dev/null ] || echo '{}' >"$body"
  case "$all" in *-w*) printf '%s' "$code" ;; esac
}
EOF

# run_case <run_reset_check> <run_updater_live> [VAR=value...]: output in $out, exit status in $rc
run_case() {
  local check="$1" live="$2" S
  shift 2
  S="$(mktemp -d "$T/case.XXXXXX")"
  mkdir -p "$S/scripts"
  echo 'One-time setup code: SETUP-CODE-1' >"$S/inst1.log"
  printf '#!/bin/sh\n: >"%s/green"\n' "$S" >"$S/scripts/updater-live.sh"
  chmod +x "$S/scripts/updater-live.sh"
  out="$(cd "$S" && env S="$S" T="$S" "$@" bash -c "set -uo pipefail; . '$T/stubs.sh'; run_reset_check=$check run_updater_live=$live; . '$T/blocks.sh'" 2>&1)"
  rc=$?
}
notices() { grep -c '^::notice' <<<"$out"; }

run_case 1 1
line="$(grep '^::notice' <<<"$out")"
msgs='Password updated for owner "ci-owner". Ended %s Open Boss Man in your browser and sign in with your new password. '
# shellcheck disable=SC2059
want="::notice title=forgotten-password reset on $(uname -m) (BOS-4985)::blue: command exit 0: $(printf "$msgs" '2 existing sign-in sessions.')| old sessions 401 and 401, old password 401, new password 200, company and ticket still there%0Agreen: command exit 0: $(printf "$msgs" '1 existing sign-in session.')| old session 401, old password 401, new password 200, company and ticket still there"
[ "$rc" = 0 ] && [ "$line" = "$want" ] && ok "a full pass prints one notice with the architecture and the blue and green results" \
  || bad "full pass: rc=$rc output: $out"
grep -qE 'password-(123|456|789)|session-token-value|SETUP-CODE|stray docker' <<<"$line" \
  && bad "the notice holds a secret or a line that is not the command's own: $line" \
  || ok "the notice holds no password, session, setup code or docker line"

run_case 0 1
[ "$rc" = 0 ] && [ "$(notices)" = 0 ] && ok "a skipped reset check prints no notice" || bad "skipped check: rc=$rc output: $out"

run_case 1 0
[ "$rc" = 0 ] && [ "$(notices)" = 0 ] && ok "no update swap, so no green result, prints no notice" || bad "no swap: rc=$rc output: $out"

for colour in blue green; do
  run_case 1 1 STALE="$colour"
  [ "$rc" = 1 ] && [ "$(notices)" = 0 ] && ok "a failure on $colour prints no notice" || bad "failure on $colour: rc=$rc output: $out"
done

run_case 1 1 LEAK=" reset-on-blue-password-456"
[ "$rc" = 1 ] && [ "$(notices)" = 0 ] && grep -qF 'FAIL BOS-5047' <<<"$out" \
  && ok "a password in the command's message fails the check and prints no notice" || bad "leak: rc=$rc output: $out"

exit "$fail"
