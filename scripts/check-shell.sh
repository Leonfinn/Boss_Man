#!/usr/bin/env bash
# ShellCheck for every tracked *.sh (git ls-files), so a new script is checked without anyone adding it to a list.
# CI runs this; run it yourself before handing work in. Arguments replace the file list (used by check-shell.test.sh).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# Skip list: one "path  # reason" per entry. Keep it short; an entry without a reason is a bug.
skip=(
  # (empty: every tracked shell script is checked)
)
if [ "$#" -gt 0 ]; then
  files=("$@")
else
  files=()
  while IFS= read -r f; do
    for s in ${skip[@]+"${skip[@]}"}; do [ "$f" != "$s" ] || continue 2; done
    files+=("$f")
  done < <(git ls-files '*.sh')
fi
[ "${#files[@]}" -gt 0 ] || { echo "check-shell: no shell scripts found" >&2; exit 1; }
rc=0
out=$(mktemp)
# BOS-2890: scripts/host-deployer.sh keeps one copy of the "This host" facts block, which scripts/host-report.sh runs,
# so in the deployer that block is by design code nothing calls. ShellCheck calls it unreachable (SC2317), and an
# inline disable cannot switch that off (it decides "unreachable" first). So the two host scripts are checked with
# SC2317 excluded on the command line (-e SC2317) and nothing else changed: ShellCheck's own exit code decides, so any
# other finding fails here exactly as it does for every other script. (An earlier version filtered the text output and
# let a real finding through; check-shell.test.sh pins this.)
host_scripts=() other=()
for f in "${files[@]}"; do
  case $f in scripts/host-deployer.sh | scripts/host-report.sh) host_scripts+=("$f") ;; *) other+=("$f") ;; esac
done
if [ "${#host_scripts[@]}" -gt 0 ]; then shellcheck -e SC2317 "${host_scripts[@]}" >"$out" 2>&1 || rc=$?; fi
if [ "${#other[@]}" -gt 0 ]; then shellcheck "${other[@]}" >>"$out" 2>&1 || rc=$?; fi
cat "$out"
if [ "$rc" -ne 0 ] && [ -n "${GITHUB_ACTIONS:-}" ]; then
  # The GitHub step log needs a sign-in; an annotation shows on the public job page (BOS-1641).
  text=$(head -n 15 "$out" | cut -c1-300 | sed -e 's/%/%25/g' -e ':a;N;$!ba;s/\n/%0A/g' -e 's/\r//g')
  echo "::error title=ShellCheck failed (exit $rc)::$text"
fi
rm -f "$out"
exit "$rc"
