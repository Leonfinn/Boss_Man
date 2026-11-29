#!/usr/bin/env bash
# Spoofed-header test through the real deploy/caddy/Caddyfile (no Docker; needs a Caddy binary):
#   CADDY=/path/to/caddy scripts/caddy-edge.test.sh
# CI runs it with the binary taken out of the pinned caddy image. Without CADDY it says SKIP and passes.
# Loopback source addresses stand in for the two kinds of caller: 127.0.0.2 is "the Tailscale container"
# (the one address Caddy is told to believe), 127.0.0.3 is anybody else (a LAN device, a runner).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
if [[ -z ${CADDY:-} ]]; then echo "caddy-edge.test.sh: SKIP (set CADDY=<caddy binary> to run it)"; exit 0; fi
[[ -x $CADDY ]] || fail "CADDY=$CADDY is not an executable"
command -v node >/dev/null || { echo "caddy-edge.test.sh: SKIP (needs node)"; exit 0; }

T="$(mktemp -d)"; pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; rm -rf "$T"; }
trap cleanup EXIT

mkdir -p "$T/caddy" "$T/active"
# The include in the form scripts/host-deployer.sh writes for blue (write_include), with the colour's name replaced by loopback.
cat >"$T/active/active.caddy" <<'INC'
(active) {
	reverse_proxy 127.0.0.1:{args[0]} {
		header_up X-Forwarded-For {client_ip}
		health_uri {args[1]}
		health_interval 1s
		health_timeout 1s
	}
}
INC

# Every port is picked at run time (BOS-3009): fixed ones (38100…) clashed with something else in GitHub's images job,
# and Caddy exited with "bind: address already in use". The backends listen on port 0 and report what they got, so
# they cannot clash. Caddy's three ports are asked of the OS the same way and released for Caddy to take; something
# can grab one in between, so a bind clash picks fresh ports and starts Caddy again (up to 5 times).
# A backend that answers with the forwarding headers it received; it writes its ports to the file named first.
cat >"$T/echo.mjs" <<'JS'
import http from "node:http";
import { renameSync, writeFileSync } from "node:fs";
const ports = await Promise.all([0, 1].map(() => new Promise((ok) => {
  const s = http.createServer((q, r) => {
    r.setHeader("content-type", "application/json");
    r.end(JSON.stringify({ xff: q.headers["x-forwarded-for"] ?? null, xfp: q.headers["x-forwarded-proto"] ?? null }));
  }).listen(0, "127.0.0.1", () => ok(s.address().port));
})));
writeFileSync(process.argv[2] + ".tmp", ports.join(" ") + "\n");
renameSync(process.argv[2] + ".tmp", process.argv[2]); // whole or absent, never half-written
JS
# Prints n free ports, all held at once while picking so they differ (bound on all addresses, as Caddy binds ":port").
cat >"$T/free-ports.mjs" <<'JS'
import net from "node:net";
const servers = await Promise.all(Array.from({ length: Number(process.argv[2]) }, () => new Promise((ok, no) => {
  const s = net.createServer().once("error", no).listen(0, () => ok(s));
})));
console.log(servers.map((s) => s.address().port).join(" "));
for (const s of servers) s.close();
JS
node "$T/echo.mjs" "$T/backend-ports" & pids+=($!)
deadline=$((SECONDS + 30))
until [[ -s $T/backend-ports ]]; do
  kill -0 "${pids[0]}" || fail "the echo backend exited before it listened"
  ((SECONDS < deadline)) || fail "the echo backend never wrote its ports (waited 30 s)"
  sleep 0.1
done
read -r b_ui b_portal <"$T/backend-ports"

caddy_pid="" proxied="" taken=""
for attempt in 1 2 3 4 5; do
  ui="" portal="" admin=""
  read -r ui portal admin < <(node "$T/free-ports.mjs" 3) || true
  [[ -n $admin ]] || fail "could not get three free ports from the OS"
  # The real Caddyfile on test ports.
  sed -e "s/:3100/:$ui/g" -e "s/:3101/:$portal/g" -e "s/localhost:2019/localhost:$admin/" -e "s/import active 3100/import active $b_ui/" -e "s/import active 3101/import active $b_portal/" -e "s#/etc/caddy-active#$T/active#" "$here/deploy/caddy/Caddyfile" >"$T/caddy/Caddyfile"
  BOSSMAN_CADDY_TRUSTED_PROXIES="127.0.0.2/32" "$CADDY" run --config "$T/caddy/Caddyfile" --adapter caddyfile >"$T/caddy.log" 2>&1 & caddy_pid=$!; pids+=("$caddy_pid")

  # Caddy marks a backend down until its first health check passes: wait until it proxies.
  # The event is "a request through Caddy reaches the backend", polled until a deadline (a fixed 20 s was too short on a
  # slow GitHub runner, BOS-1726). It gives up at once if Caddy has exited, and on the deadline prints Caddy's log.
  # The deadline only decides how long a broken setup takes to fail; a working one returns on the first answer.
  # curl's -m keeps one request from hanging the loop if whatever holds a port accepts and never answers.
  deadline=$((SECONDS + 90)) proxied="" taken=""
  until curl -fs -m 5 -o /dev/null --interface 127.0.0.3 "http://127.0.0.1:$ui/api/ready" 2>/dev/null; do
    if ! kill -0 "$caddy_pid" 2>/dev/null; then
      taken="$(grep -o 'listen tcp [^ ]*:[0-9]*: bind: address already in use' "$T/caddy.log" | head -n 1 || true)"
      [[ -n $taken ]] && break
      cat "$T/caddy.log"; fail "Caddy exited before it proxied to the backend (ports ui $ui, portal $portal, admin $admin)"
    fi
    ((SECONDS < deadline)) || { cat "$T/caddy.log"; fail "Caddy never proxied to the backend (waited 90 s, ports ui $ui, portal $portal, admin $admin)"; }
    sleep 0.2
  done
  [[ -z $taken ]] && { proxied=1; break; }
  echo "caddy-edge.test.sh: attempt $attempt: a port was taken before Caddy bound it ($taken); picking new ports" >&2
done
[[ -n $proxied ]] || { cat "$T/caddy.log"; fail "Caddy could not bind its ports in 5 attempts, last: $taken"; }

# seen <source-ip> <port> <xff|-> <xfp|->: prints "xff|xfp" as the backend received them.
seen() {
  local args=(-fs --interface "$1")
  [[ $3 == - ]] || args+=(-H "X-Forwarded-For: $3")
  [[ $4 == - ]] || args+=(-H "X-Forwarded-Proto: $4")
  curl "${args[@]}" "http://127.0.0.1:$2/api/ready" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.xff+"|"+j.xfp)})'
}
expect() { [[ $1 == "$2" ]] || fail "$3: got '$1', wanted '$2'"; }

expect "$(seen 127.0.0.3 "$ui" "6.6.6.6" https)" "127.0.0.3|http" "a LAN caller spoofing both headers"
expect "$(seen 127.0.0.3 "$ui" - -)" "127.0.0.3|http" "a LAN caller sending none"
expect "$(seen 127.0.0.2 "$ui" "100.64.0.9" https)" "100.64.0.9|https" "the trusted hop reporting a tailnet client"
expect "$(seen 127.0.0.2 "$ui" "6.6.6.6, 100.64.0.9" https)" "100.64.0.9|https" "a client prepending a fake address behind the trusted hop"
expect "$(seen 127.0.0.2 "$portal" "100.64.0.9" https)" "127.0.0.2|http" "the portal listener must not believe even the trusted hop"
expect "$(seen 127.0.0.3 "$portal" "6.6.6.6" https)" "127.0.0.3|http" "the portal listener, spoofed"
echo "caddy-edge.test.sh: all checks passed"
