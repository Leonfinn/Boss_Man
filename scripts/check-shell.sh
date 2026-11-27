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
# inline disable cannot switch that off (it decides "unreachable" first). So the host scripts get one extra step: if a
# diagnostic's "In <file> line N:" header would appear only SC2317 notes, that header and its notes are dropped; the
# script must parse, and any other finding (the header of a real one, or the summary) still fails here.
# (ShellCheck output on stdin: the same output with only-SC2317 diagnostics removed. Node is fine here: this runs in
# the repo and in CI, never on the host.)
drop_unreachable_notes() {
  node -e '
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  const out = [];
  let dropped = false;
  for (const d of s.split(/\n\n+/)) {
    if (!d.trim()) continue;
    if (/^In .*:$/.test(d) && d.includes("SC2317") && !/SC(?!2317)\d+/.test(d)) { dropped = true; continue; }
    out.push(d);
  }
  // With no finding left, the "For more information" footer explains notes nobody now sees.
  if (dropped && out.length && /^For more information:/.test(out[out.length - 1])) out.pop();
  process.stdout.write(out.join("\n\n") + "\n");
});
'
}
host_scripts=() other=()
for f in "${files[@]}"; do
  case $f in scripts/host-deployer.sh | scripts/host-report.sh) host_scripts+=("$f") ;; *) other+=("$f") ;; esac
done
if [ "${#host_scripts[@]}" -gt 0 ]; then
  for f in "${host_scripts[@]}"; do bash -n "$f" || rc=1; done
  # The exit code is shellcheck's, read before the pipe (pipefail is off here), so a real finding still fails.
  sc_rc=0
  shellcheck "${host_scripts[@]}" 2>&1 | drop_unreachable_notes >"$out" || sc_rc=$?
  if [ "$sc_rc" -ne 0 ] && ! grep -q '^In ' "$out"; then rc=$sc_rc; fi
fi
if [ "${#other[@]}" -gt 0 ]; then shellcheck "${other[@]}" >>"$out" 2>&1 || rc=$?; fi
cat "$out"
if [ "$rc" -ne 0 ] && [ -n "${GITHUB_ACTIONS:-}" ]; then
  # The GitHub step log needs a sign-in; an annotation shows on the public job page (BOS-1641).
  text=$(head -n 15 "$out" | cut -c1-300 | sed -e 's/%/%25/g' -e ':a;N;$!ba;s/\n/%0A/g' -e 's/\r//g')
  echo "::error title=ShellCheck failed (exit $rc)::$text"
fi
rm -f "$out"
exit "$rc"
