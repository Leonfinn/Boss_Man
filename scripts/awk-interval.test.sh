#!/usr/bin/env bash
# Guard (BOS-3230): no awk program in a tracked shell script uses an interval in a regex, such as /^[0-9a-f]{6,64}$/.
# mawk 1.3.4 (Debian bookworm's default `awk`) has no {n}, {n,} or {n,m}: it reads the braces as plain characters, so
# the regex silently matches nothing. That broke the host deployer's docker reads on any machine whose awk is mawk,
# and the shell test that caught it failed only on such machines (BOS-3230). Write the length out instead:
#   $1 ~ /^[0-9a-f]+$/ && length($1) >= 6 && length($1) <= 64
# (bash's own [[ =~ ]] regexes, grep -E and sed -E do support intervals; only awk programs are checked).
# What counts as awk code: an `awk '…'` program on one line, a program that opens on an `awk … '` line and closes on a
# later line with a lone quote, and a variable whose name ends in AWK set to a quoted program (REPORT_JSON_AWK='…').
# What it does not catch: a program in double quotes spread over several lines, or a regex built from a variable.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/.." && pwd)"
fail() { echo "FAIL: $*"; exit 1; }

interval='(^|[^$\\])\{[0-9]+(,[0-9]*)?\}'
# Prints "line: text" for each awk code line of the input that carries an interval. Comment lines are skipped.
hits() {
  local n=0 in_prog=0 line quotes code rest part
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    quotes="${line//[^\']/}"
    code=0
    if [ "$in_prog" = 1 ]; then
      code=1
      # An odd number of quotes on a line inside a program closes it.
      if [ $((${#quotes} % 2)) = 1 ]; then in_prog=0; fi
    elif [[ $line =~ ^[[:space:]]*# ]]; then
      continue
    elif [[ $line =~ (^|[^[:alnum:]_-])awk([[:space:]]|$) || $line =~ [A-Za-z_]*AWK=\' ]]; then
      # On the line that starts it, only the single-quoted text after `awk` (or AWK=) is awk code: the same line may
      # hold shell code too, such as a bash [[ =~ ]] test, where intervals are fine.
      if [[ $line =~ (^|[^[:alnum:]_-])awk([[:space:]]|$) ]]; then rest="${line#*awk}"; else rest="${line#*AWK=}"; fi
      part=""
      while [[ $rest =~ \'([^\']*)\' ]]; do
        part+=" ${BASH_REMATCH[1]}"; rest="${rest#*"${BASH_REMATCH[0]}"}"
      done
      # A quote left open starts a program that runs on to a later line.
      if [[ $rest == *\'* ]]; then part+=" ${rest#*\'}"; fi
      if [ $((${#quotes} % 2)) = 1 ]; then in_prog=1; fi
      if [[ $part =~ $interval ]]; then printf '%s: %s\n' "$n" "$line"; fi
      continue
    fi
    if [ "$code" = 1 ] && [[ $line =~ $interval ]]; then printf '%s: %s\n' "$n" "$line"; fi
  done
}

# The matcher itself: programs it must flag, and lines it must leave alone.
flag() { [ -n "$(printf '%s\n' "$1" | hits)" ] || fail "the guard misses: $1"; }
safe() { [ -z "$(printf '%s\n' "$1" | hits)" ] || fail "the guard flags a safe line: $1"; }
# shellcheck disable=SC2016 # awk and shell code as sample text
{
  flag "allids=\"\$(awk -F'\\t' '\$1 ~ /^[0-9a-f]{6,64}\$/ { print \$1 }' <<<\"\$listing\")\""
  flag "awk '/x{2}/' f"
  flag "LC_ALL=C awk '\$2 ~ /^[0-9]{3,}\$/' f"
  flag $'awk \'\n  { if ($1 ~ /^a{1,3}$/) print }\n\' f'
  flag $'REPORT_JSON_AWK=\'\n  /[0-9]{4}/ { n++ }\n\''
  safe "allids=\"\$(awk -F'\\t' '\$1 ~ /^[0-9a-f]+\$/ && length(\$1) >= 6 { print \$1 }' <<<\"\$listing\")\""
  safe '[[ $cid =~ ^[0-9a-f]{6,64}$ ]] && echo ok'
  safe "grep -E '^[0-9]{3}\$' f"
  safe "sed -E 's/x{2}/y/' f"
  safe "# awk '/x{2}/' is the old way"
  safe "awk '{ print \${1} }' f"
  safe "v=\"\$(awk -v k=x '\$1 == k { print \$2 }' f)\"; if [[ \$v =~ ^[0-9]{1,15}\$ ]]; then echo; fi"
  safe $'awk \'\n  { print $1 }\n\' f\ngrep -E "[0-9]{2}" g'
}

# Every tracked shell script (or every *.sh below the repo when this is not a git checkout).
# test-lines-ok: a yes/no probe (is this a git checkout?); the else branch is the answer, nothing is lost
if git -C "$root" rev-parse --git-dir >/dev/null 2>&1; then
  mapfile -t files < <(git -C "$root" ls-files -- '*.sh')
else
  mapfile -t files < <(cd "$root" && find . -name node_modules -prune -o -name '*.sh' -type f -print | sed 's#^\./##')
fi
[ "${#files[@]}" -gt 10 ] || fail "found only ${#files[@]} shell scripts under $root; the guard would check nothing"
found=""
for f in "${files[@]}"; do
  # This file's own samples above are the pattern on purpose; the matcher checks on them already prove it works.
  if [ ! -f "$root/$f" ] || [ "$f" = scripts/awk-interval.test.sh ]; then continue; fi
  grep -q 'awk' "$root/$f" || grep -q 'AWK' "$root/$f" || continue
  h="$(hits <"$root/$f")"
  [ -z "$h" ] || found+="$(printf '%s\n' "$h" | sed "s#^#  $f:#")"$'\n'
done
[ -z "$found" ] || fail "an awk regex with an interval ({n}, {n,} or {n,m}); mawk matches nothing with it (see this file's header):
$found"
echo "awk-interval.test.sh: ok (${#files[@]} scripts)"
