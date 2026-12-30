#!/usr/bin/env bash
# Guard (BOS-4814): no script or guide sends the server its take-charge or stand-down signal from outside the container
# (`docker kill` or `compose kill` with a signal). Docker takes that as a stop by hand, and from then on does not start the
# container again after a crash or a host restart. Send it from inside: docker exec <container> sh -c 'kill -USR2 1'.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/.." && pwd)"
fail() { echo "FAIL: $*"; exit 1; }

pattern='(docker|compose)([[:space:]]+[^[:space:]|;&]+)*[[:space:]]+kill([[:space:]]+[^[:space:]|;&]+)*[[:space:]]+(-s|--signal)([[:space:]]+|=)?"?(SIG)?USR[12]'
hits() { grep -nE -- "$pattern" || true; }

while IFS= read -r line; do
  [ -n "$(printf '%s\n' "$line" | hits)" ] || fail "the guard misses: $line"
done <<'EOF'
docker kill -s SIGUSR2 boss-man-server-blue
docker compose kill -s SIGUSR2 server-green
docker kill --signal=USR1 <container>
compose kill -s USR1 "server-$1" >>"$LOG"
docker compose -f a.yml kill --signal SIGUSR1 server-blue
EOF
while IFS= read -r line; do
  [ -z "$(printf '%s\n' "$line" | hits)" ] || fail "the guard flags a safe line: $line"
done <<'EOF'
docker exec boss-man-server-blue sh -c 'kill -USR2 1'
docker compose exec -T server-green sh -c 'kill -USR2 1'
Never `docker kill -s`: Docker takes that as a stop by hand.
docker kill some-container
EOF

mapfile -t files < <(git -C "$root" ls-files -- '*.sh' '*.md')
[ "${#files[@]}" -gt 10 ] || fail "found only ${#files[@]} files under $root; the guard would check nothing"
found=""
for f in "${files[@]}"; do
  if [ ! -f "$root/$f" ] || [ "$f" = scripts/signal-from-inside.test.sh ]; then continue; fi
  h="$(hits <"$root/$f")"
  [ -z "$h" ] || found+="$(printf '%s\n' "$h" | sed "s#^#  $f:#")"$'\n'
done
[ -z "$found" ] || fail "a signal sent from outside the container (see this file's header):
$found"
echo "signal-from-inside.test.sh: ok (${#files[@]} files)"
