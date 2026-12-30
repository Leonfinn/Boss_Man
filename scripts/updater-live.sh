#!/usr/bin/env bash
# BOS-4285: real-Docker proof of BOS-1225 criterion 7 (updater self-update) and BOS-1226 criteria 15-17 (blue/green swap,
# alias flip under a running request loop, and blue/green colour-spec parity with compose) on x86 (amd64) and arm64.
#
# Called by scripts/install-images.test.sh (real half) when its registry is local (INSTALL_UPDATER_LIVE=0 opts out, =1 forces),
# after the stack is running, or standalone against any live image install with a pushable local registry:
#   scripts/updater-live.sh <compose project> <images.env>
# Portable across Docker hosts (TrueNAS, Proxmox VM/LXC, plain Linux, GitHub x86/arm64): no hardcoded paths, IPs or host names.
# Needs: docker, jq, curl. Prints no token, key or environment.
# SC2015: ok and bad only print and set a flag. SC2317: cleanup runs from the EXIT trap.
# shellcheck disable=SC2015,SC2317
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
P="${1:?compose project name}"
ENVF="${2:?images.env path}"
UNAME="${P}-updater"
BLUE="${P}-server-blue"
GREEN="${P}-server-green"
DB="${P}-db-1"
fail=0
oks=0
ok() { oks=$((oks + 1)); echo "ok   $1"; }
bad() { echo "FAIL $1"; fail=1; }
val() { grep "^$1=" "$ENVF" | tail -n1 | cut -d= -f2-; }

REG="$(val BOSSMAN_REGISTRY)"
SERVER_DIGEST="$(val BOSSMAN_SERVER_DIGEST)"
UPDATER_DIGEST="$(val BOSSMAN_UPDATER_DIGEST)"
SERVER_IMG="$REG/boss-man-server@$SERVER_DIGEST"
UPDATER_IMG="$REG/boss-man-updater@$UPDATER_DIGEST"
BASE_VER="$(val BOSSMAN_VERSION)"; BASE_VER="${BASE_VER:-0.0.0-install}"
BIND="$(val BOSSMAN_BIND)"; BIND="${BIND:-127.0.0.1}"
PORT="$(val BOSSMAN_HOST_PORT)"; PORT="${PORT:-3100}"
SOCK="${BOSSMAN_DOCKER_SOCK:-/var/run/docker.sock}"
ARCH="$(uname -m)"
T="$(mktemp -d)"
TAGS=""
noticed=0
req_pid=""
busy_pids=()
swap_pid=""

stop_workers() {
  touch "$T/stop_req"
  [ -z "$req_pid" ] || wait "$req_pid" 2>/dev/null || true
  req_pid=""
  local p
  for p in "${busy_pids[@]}"; do
    wait "$p" 2>/dev/null || true
  done
  busy_pids=()
}

cleanup() {
  stop_workers
  [ -z "$swap_pid" ] || wait "$swap_pid" 2>/dev/null || true
  if [ "$noticed" != 1 ]; then
    echo "::error title=BOS-4285 updater live::FAIL ($ARCH), stopped early after $oks ok lines (see the FAIL line in the job log)$(cat "$T/diag" 2>/dev/null)"
  fi
  for t in $TAGS; do docker rmi "$t" >/dev/null 2>&1 || true; done
  rm -rf "$T"
}
trap cleanup EXIT

curl -fsS "http://${REG%%/*}/v2/" >/dev/null 2>&1 || { bad "the registry ${REG%%/*} does not answer, so test images cannot be pushed"; exit 1; }

# Build a small image variant on top of a running stack image, push to the local registry, and remove the local copy so the
# updater's pullByDigest genuinely pulls it by digest from the registry (just like a real update).
variant_remote() { # <short-name> <suffix> <base-ref> <Dockerfile lines after FROM>
  local tag="$REG/boss-man-$1:updater-live-$$-$2" base="$3" digest
  printf 'FROM %s\n%s\n' "$base" "$4" | docker build -q -t "$tag" - >/dev/null || return 1
  docker push -q "$tag" >/dev/null || return 1
  digest="$(docker inspect --format '{{index .RepoDigests 0}}' "$tag" | sed 's/.*@//')"
  docker rmi "$tag" >/dev/null 2>&1 || true
  docker rmi "$REG/boss-man-$1@$digest" >/dev/null 2>&1 || true
  TAGS="$TAGS $REG/boss-man-$1@$digest $REG/boss-man-$1:current"
  echo "$digest"
}

# BOS-4808: give v2 its own main script filename so a mixed HTML/script response from blue vs green fails with 404.
# shellcheck disable=SC2016
S2_DOCKERFILE='USER root
RUN old="$(sed -n '\''s|.*src="/assets/\(main-[^"]*\.js\)".*|\1|p'\'' /app/web/index.html | head -n 1)" \
  && [ -n "$old" ] && [ -f "/app/web/assets/$old" ] \
  && cp "/app/web/assets/$old" /app/web/assets/main-swap-v2.js \
  && rm -f "/app/web/assets/$old" "/app/web/assets/$old.br" "/app/web/assets/$old.gz" \
  && sed -i "s|/assets/$old|/assets/main-swap-v2.js|g" /app/web/index.html \
  && chmod 644 /app/web/assets/main-swap-v2.js /app/web/index.html
USER node
ENV BOSSMAN_COMMIT=ci-swap-v2
LABEL com.bossman.test="swap-v2"'
S2="$(variant_remote server v2 "$SERVER_IMG" "$S2_DOCKERFILE")" || { bad "build the second server image"; exit 1; }
U_BAD="$(variant_remote updater bad "$UPDATER_IMG" 'ENTRYPOINT ["/bin/sh","-c","echo failing updater on purpose >&2; exit 1"]')" || { bad "build the failing updater image"; exit 1; }
U2="$(variant_remote updater v2 "$UPDATER_IMG" 'LABEL com.bossman.test="self-update-v2"')" || { bad "build the second updater image"; exit 1; }
ok "built and pushed three test images by digest (server v2, failing updater, updater v2) and removed local copies"

SOCK_GID="$(stat -c %g "$SOCK")"
run_op() { # <label> <extra docker exec -e args...>
  local label="$1"; shift
  local out
  out="$(docker exec -i --user "1000:${SOCK_GID}" "$@" "$UNAME" node --input-type=module - < scripts/updater-live.mjs 2>"$T/op.${label}.err")" || {
    cat "$T/op.${label}.err" >&2; echo "$out" >&2
    printf ' [%s failed: %s | %s]' "$label" "$(head -c 350 "$T/op.${label}.err" | tr '\n\r' '  ')" "$(printf '%s' "$out" | head -c 250 | tr '\n\r' '  ')" >> "$T/diag"
    return 1
  }
  [ ! -s "$T/op.${label}.err" ] || cut -c1-300 "$T/op.${label}.err" >&2
  tail -n1 <<<"$out"
}

# ==============================================================================
# Part 1: BOS-1226 criterion 17 — blue spec parity with compose and live container
# ==============================================================================
echo "--- BOS-1226 criterion 17: blue colour spec parity with docker-compose.images.yml"
COMPOSE_JSON="$(docker compose -p "$P" --env-file "$ENVF" -f docker-compose.images.yml config --format json 2>"$T/compose.err")" || {
  cat "$T/compose.err" >&2; bad "render docker-compose.images.yml config"; exit 1
}
SPEC_JSON="$(run_op spec -e LIVE_OP=spec -e SPEC_VERSION="$BASE_VER" -e SPEC_SERVER_DIGEST="$SERVER_DIGEST" -e SPEC_UPDATER_DIGEST="$UPDATER_DIGEST")" || {
  bad "export colourSpec from running updater"; exit 1
}
BLUE_INSPECT="$(docker inspect "$BLUE" 2>"$T/blue.err")" || { cat "$T/blue.err" >&2; bad "inspect $BLUE"; exit 1; }

# Compare every UPDATER_SPEC_ENV line from compose against the live blue container's Config.Env.
missing_env="$(jq -rn --argjson cfg "$COMPOSE_JSON" --argjson blue "$BLUE_INSPECT" '
  ($cfg.services.updater.environment.UPDATER_SPEC_ENV | split("\n") | map(gsub("^\\s+|\\s+$"; "")) | map(select(length > 0 and (startswith("#") | not)))) as $want |
  ($blue[0].Config.Env // []) as $have |
  [$want[] | select(. as $w | ($have | index($w)) == null)] | join("; ")
')"
[ -z "$missing_env" ] && ok "17: every UPDATER_SPEC_ENV entry from docker-compose.images.yml is set verbatim on $BLUE" || bad "17: $BLUE missing compose env entries: $missing_env"

# Compare colourSpec fields against the inspected live container (Image, Hostname, Labels, Mounts, HostConfig, Networks, inherited image fields).
blue_parity_err="$(jq -rn --argjson spec "$SPEC_JSON" --argjson blue "$BLUE_INSPECT" '
  $blue[0] as $b | $spec.blue as $s |
  [
    (if $b.Config.Image == $s.Image then empty else "Image: \($b.Config.Image) != \($s.Image)" end),
    (if $b.Config.Hostname == $s.Hostname then empty else "Hostname: \($b.Config.Hostname) != \($s.Hostname)" end),
    (if ($b.Config.Labels // {}) == $s.Labels then empty else "Labels differ: have=\($b.Config.Labels) want=\($s.Labels)" end),
    (if (($b.Config.Labels // {}) | keys | map(select(startswith("com.docker.compose"))) | length) == 0 then empty else "found com.docker.compose label" end),
    (if ($b.Config.StopTimeout // 0) == $s.StopTimeout then empty else "StopTimeout: \($b.Config.StopTimeout) != \($s.StopTimeout)" end),
    (if $b.Config.User == "node" and $b.Config.WorkingDir == "/app/apps/server" and ($b.Config.Cmd == ["node", "dist/main.js"]) and (($b.Config.Healthcheck.Test // []) | length) > 0 then empty else "image-inherited fields changed (User=\($b.Config.User) WorkDir=\($b.Config.WorkingDir) Cmd=\($b.Config.Cmd))" end),
    (if ($b.HostConfig.CapDrop // []) == ["ALL"] and (($b.HostConfig.CapAdd // []) | length) == 0 and $b.HostConfig.Privileged == false and ($b.HostConfig.SecurityOpt // []) == ["no-new-privileges:true"] and (($b.HostConfig.Devices // []) | length) == 0 and (($b.HostConfig.Binds // []) | length) == 0 then empty else "security HostConfig differs" end),
    (if $b.HostConfig.RestartPolicy.Name == "unless-stopped" and $b.HostConfig.MemoryReservation == $s.HostConfig.MemoryReservation and $b.HostConfig.OomScoreAdj == $s.HostConfig.OomScoreAdj and $b.HostConfig.LogConfig.Type == "json-file" and $b.HostConfig.LogConfig.Config["max-size"] == "10m" and $b.HostConfig.LogConfig.Config["max-file"] == "3" then empty else "restart/memory/log HostConfig differs" end),
    (
      ([$s.HostConfig.Mounts[] | {Type, Source, Target, ReadOnly}] | sort_by(.Target)) as $wm |
      ([$b.Mounts[] | {Type, Source: .Name, Target: .Destination, ReadOnly: (.RW | not)}] | sort_by(.Target)) as $hm |
      if $hm == $wm then empty else "Mounts differ: have=\($hm) want=\($wm)" end
    ),
    (
      ([$spec.cfg.network, ($spec.blueNetworks[].network)] | sort) as $wn |
      ($b.NetworkSettings.Networks | keys | sort) as $hn |
      if $hn == $wn then empty else "Networks differ: have=\($hn) want=\($wn)" end
    ),
    (
      ($b.NetworkSettings.Networks[$spec.cfg.frontNetwork].Aliases // []) as $fa |
      if ($fa | index("server-blue-front")) != null and ($fa | index("server-live")) != null then empty else "front aliases missing server-blue-front or server-live: \($fa)" end
    )
  ] | join("; ")
')"
[ -z "$blue_parity_err" ] && ok "17: $BLUE matches colourSpec and docker-compose.images.yml field by field (zero compose labels)" || bad "17: blue parity mismatch: $blue_parity_err"

# ==============================================================================
# Part 2: BOS-1226 criteria 15 & 16 — real blue/green swap + request loop
# ==============================================================================
echo "--- BOS-1226 criteria 15 & 16: real blue/green swap (pull, backup, migrate, handover, flip, soak, stop old) under request loop"
before_ready="$(curl -fsS --max-time 5 "http://${BIND}:${PORT}/api/ready")" || { bad "15: proxy /api/ready failed before swap"; exit 1; }
commit_before="$(jq -r '.commit // ""' <<<"$before_ready")"
[ "$(jq -r '.ok' <<<"$before_ready")" = true ] && [ "$(jq -r '.role' <<<"$before_ready")" = leader ] && [ "$(jq -r '.colour' <<<"$before_ready")" = blue ] \
  && ok "15: before swap, proxy answers leader on blue (commit ${commit_before:0:12})" \
  || { bad "15: unexpected /api/ready before swap: $before_ready"; exit 1; }
before_html="$(curl -fsS --max-time 5 "http://${BIND}:${PORT}/")" || { bad "BOS-4808: proxy / failed before swap"; exit 1; }
script_v1="$(sed -n 's|.*src="/assets/\(main-[^"]*\.js\)".*|\1|p' <<<"$before_html" | head -n 1)"
if [ -n "$script_v1" ] && [ "$script_v1" != "main-swap-v2.js" ]; then
  ok "BOS-4808: before swap, / references $script_v1"
else
  bad "BOS-4808: could not extract original main-*.js from / before swap"
fi

# Start continuous HTTP request loop plus parallel keep-alive workers against the live proxy across the whole swap.
req_loop() {
  local out code body okv role col com
  while [ ! -e "$T/stop_req" ]; do
    out="$(curl -sS --max-time 5 -w $'\n%{http_code}' "http://${BIND}:${PORT}/api/ready" 2>/dev/null || printf '\n000')"
    code="$(tail -n1 <<<"$out")"
    body="$(sed '$d' <<<"$out")"
    if [ "$code" = 200 ]; then
      okv="$(jq -r '.ok // false' <<<"$body" 2>/dev/null || echo false)"
      role="$(jq -r '.role // "-"' <<<"$body" 2>/dev/null || echo -)"
      col="$(jq -r '.colour // "-"' <<<"$body" 2>/dev/null || echo -)"
      com="$(jq -r '.commit // "-"' <<<"$body" 2>/dev/null || echo -)"
      printf '%s %s %s %s %s\n' "$code" "$okv" "$role" "$col" "$com" >> "$T/req.log"
    else
      printf '%s false - - -\n' "$code" >> "$T/req.log"
    fi
    sleep 0.2
  done
}
busy_loop() {
  while [ ! -e "$T/stop_req" ]; do
    curl -sS --max-time 5 -o /dev/null \
      "http://${BIND}:${PORT}/api/health" \
      "http://${BIND}:${PORT}/api/ready" \
      "http://${BIND}:${PORT}/" 2>/dev/null || true
    printf '1\n' >> "$T/busy.log"
    sleep 0.1
  done
}
start_busy_workers() {
  local _
  : > "$T/busy.log"
  for _ in 1 2 3; do
    busy_loop &
    busy_pids+=("$!")
  done
}
# BOS-4808: while the old standby container is still running, assert zero answers from it on /api/health,
# /api/ready and /, that / and its script belong to the new version, and that the WebSocket path reaches the leader.
assert_all_live() { # <label> <want_colour> <want_commit> <want_script> <old_container>
  local label="$1" want_col="$2" want_com="$3" want_js="$4" old_ctr="$5"
  local old_running h_ok=0 h_bad=0 r_ok=0 r_bad=0 p_ok=0 p_bad=0 ws_ok=0 ws_bad=0 _ body code got_js js_code
  old_running="$(docker inspect -f '{{.State.Running}}' "$old_ctr" 2>/dev/null || echo false)"
  [ "$old_running" = true ] \
    && ok "BOS-4808 ($label): standby $old_ctr is still running during the watch check" \
    || bad "BOS-4808 ($label): expected standby $old_ctr to still be running during watch (got $old_running)"

  for _ in $(seq 1 30); do
    body="$(curl -fsS --max-time 5 "http://${BIND}:${PORT}/api/health" 2>/dev/null || true)"
    if [ -n "$body" ] && jq -e --arg c "$want_col" --arg m "$want_com" '.colour == $c and .role == "leader" and .commit == $m' <<<"$body" >/dev/null 2>&1; then
      h_ok=$((h_ok + 1))
    else
      h_bad=$((h_bad + 1))
    fi
  done
  [ "$h_ok" -eq 30 ] && [ "$h_bad" -eq 0 ] \
    && ok "BOS-4808 ($label): 30/30 /api/health answered by $want_col leader (0 from standby)" \
    || bad "BOS-4808 ($label): /api/health had $h_bad wrong answers out of 30 ($h_ok right)"

  for _ in $(seq 1 30); do
    body="$(curl -fsS --max-time 5 "http://${BIND}:${PORT}/api/ready" 2>/dev/null || true)"
    if [ -n "$body" ] && jq -e --arg c "$want_col" --arg m "$want_com" '.ok == true and .colour == $c and .role == "leader" and .commit == $m' <<<"$body" >/dev/null 2>&1; then
      r_ok=$((r_ok + 1))
    else
      r_bad=$((r_bad + 1))
    fi
  done
  [ "$r_ok" -eq 30 ] && [ "$r_bad" -eq 0 ] \
    && ok "BOS-4808 ($label): 30/30 /api/ready answered by $want_col leader (0 from standby)" \
    || bad "BOS-4808 ($label): /api/ready had $r_bad wrong answers out of 30 ($r_ok right)"

  for _ in $(seq 1 20); do
    body="$(curl -fsS --max-time 5 "http://${BIND}:${PORT}/" 2>/dev/null || true)"
    got_js="$(sed -n 's|.*src="/assets/\(main-[^"]*\.js\)".*|\1|p' <<<"$body" | head -n 1)"
    if [ "$got_js" = "$want_js" ]; then
      js_code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "http://${BIND}:${PORT}/assets/${got_js}" 2>/dev/null || echo 000)"
      if [ "$js_code" = 200 ]; then
        p_ok=$((p_ok + 1))
      else
        p_bad=$((p_bad + 1))
      fi
    else
      p_bad=$((p_bad + 1))
    fi
  done
  [ "$p_ok" -eq 20 ] && [ "$p_bad" -eq 0 ] \
    && ok "BOS-4808 ($label): 20/20 page loads named $want_js and the script answered 200 (0 from standby)" \
    || bad "BOS-4808 ($label): page/script check had $p_bad mismatches out of 20 (want $want_js)"

  # WebSocket upgrade path: leader answers 401 unknown_runner (standby would answer 503 standby; broken proxy 502).
  for _ in 1 2 3 4 5; do
    code="$(curl --http1.1 -sS --max-time 5 -o "$T/ws.body" -w '%{http_code}' \
      -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
      -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H 'Sec-WebSocket-Version: 13' \
      "http://${BIND}:${PORT}/api/runner/connect" 2>/dev/null || echo 000)"
    if [ "$code" = 401 ] && grep -q 'unknown_runner' "$T/ws.body" 2>/dev/null; then
      ws_ok=$((ws_ok + 1))
    else
      ws_bad=$((ws_bad + 1))
    fi
  done
  [ "$ws_ok" -eq 5 ] && [ "$ws_bad" -eq 0 ] \
    && ok "BOS-4808 ($label): 5/5 WebSocket upgrade probes to /api/runner/connect reached the leader" \
    || bad "BOS-4808 ($label): WebSocket probe had $ws_bad failures out of 5 (last code=$code body=$(head -c 120 "$T/ws.body" 2>/dev/null))"

  old_running="$(docker inspect -f '{{.State.Running}}' "$old_ctr" 2>/dev/null || echo false)"
  [ "$old_running" = true ] \
    && ok "BOS-4808 ($label): standby $old_ctr remained running until the end of the watch check" \
    || bad "BOS-4808 ($label): standby $old_ctr stopped before the watch check finished (got $old_running)"
}

rm -f "$T/stop_req"; : > "$T/req.log"
req_loop &
req_pid=$!
start_busy_workers
# Wait for a few baseline requests before triggering the swap.
deadline=$((SECONDS + 15))
while [ "$(wc -l < "$T/req.log")" -lt 3 ]; do
  [ "$SECONDS" -lt "$deadline" ] || break
  sleep 0.3
done

# Run the swap in the background with a 45 s soak so we can probe the proxy while BOTH colours are running.
run_op swap -e LIVE_OP=swap -e SWAP_VERSION=0.0.1-liveupdate -e SWAP_SERVER_DIGEST="$S2" -e SWAP_COMMIT=ci-swap-v2 -e UPDATER_SOAK_SECONDS=45 -e UPDATER_SOAK_POLL_SECONDS=2 > "$T/swap.out" &
swap_pid=$!

# Wait until flipAlias has moved server-live onto green (and off blue), while blue is still running in the soak.
flip_deadline=$((SECONDS + 180))
flipped=0
while kill -0 "$swap_pid" 2>/dev/null; do
  if docker inspect "$GREEN" 2>/dev/null | jq -e --arg fn "${P}_front" '((.[0].NetworkSettings.Networks[$fn].Aliases // []) | index("server-live")) != null' >/dev/null 2>&1 \
    && ! docker inspect "$BLUE" 2>/dev/null | jq -e --arg fn "${P}_front" '((.[0].NetworkSettings.Networks[$fn].Aliases // []) | index("server-live")) != null' >/dev/null 2>&1; then
    flipped=1
    break
  fi
  [ "$SECONDS" -lt "$flip_deadline" ] || break
  sleep 0.5
done
if [ "$flipped" = 1 ]; then
  assert_all_live "watch blue->green" green ci-swap-v2 main-swap-v2.js "$BLUE"
else
  bad "BOS-4808: did not observe green holding server-live during the watch window"
fi

wait "$swap_pid"
swap_rc=$?
swap_pid=""
swap_out="$(cat "$T/swap.out" 2>/dev/null || true)"
sleep 2
stop_workers
echo "swap result: $swap_out"

[ "$swap_rc" = 0 ] && [ "$(jq -r '.stage // ""' <<<"$swap_out")" = "done" ] \
  && ok "15: real runSwap pulled v2 by digest from local registry, backed up, migrated, handed over, flipped, soaked and finished" \
  || bad "15: runSwap failed (rc=$swap_rc): $swap_out"

backup_file="$(jq -r '.state.backup // ""' <<<"$swap_out")"
if [[ "$backup_file" =~ ^bossman-[0-9]{8}-[0-9]{6}\.sql\.gz$ ]] && docker exec "$DB" bash -c "test -s /backups/$backup_file && gzip -t /backups/$backup_file" >/dev/null 2>&1; then
  ok "15: pre-migrate pg_dump backup exists in backups volume and passes gzip -t ($backup_file)"
else
  bad "15: pre-migrate backup missing or invalid ($backup_file)"
fi

[ -z "$(docker ps -aq --filter "label=com.bossman.migrate=0.0.1-liveupdate")" ] \
  && ok "15: one-shot migrate container was removed after finishing" \
  || bad "15: migrate container left behind"

GREEN_INSPECT="$(docker inspect "$GREEN" 2>"$T/green.err")" || { cat "$T/green.err" >&2; bad "15: $GREEN was not created"; GREEN_INSPECT='[]'; }
BLUE_AFTER="$(docker inspect "$BLUE" 2>"$T/blue2.err")" || { cat "$T/blue2.err" >&2; bad "15: $BLUE disappeared"; BLUE_AFTER='[]'; }

jq -e --arg img "$REG/boss-man-server@$S2" --arg fn "${P}_front" --arg d "$S2" '
  .[0] | .State.Running == true
    and .Config.Image == $img
    and .Config.Labels["com.bossman.colour"] == "green"
    and .Config.Labels["com.bossman.release"] == "0.0.1-liveupdate"
    and .Config.Labels["com.bossman.digest"] == $d
    and ((.NetworkSettings.Networks[$fn].Aliases // []) | index("server-green-front") != null and index("server-live") != null)
' <<<"$GREEN_INSPECT" >/dev/null \
  && ok "15: $GREEN runs the new digest, holds server-live and server-green-front, and carries release 0.0.1-liveupdate" \
  || bad "15: $GREEN state mismatch: $(jq -c '.[0] | {running: .State.Running, img: .Config.Image, labels: .Config.Labels, front: .NetworkSettings.Networks}' <<<"$GREEN_INSPECT")"

jq -e --arg img "$SERVER_IMG" --arg fn "${P}_front" --arg d "$SERVER_DIGEST" --arg v "$BASE_VER" '
  .[0] | .State.Running == false
    and .Config.Image == $img
    and .Config.Labels["com.bossman.colour"] == "blue"
    and .Config.Labels["com.bossman.release"] == $v
    and .Config.Labels["com.bossman.digest"] == $d
    and (((.NetworkSettings.Networks[$fn].Aliases // []) | index("server-live")) == null)
' <<<"$BLUE_AFTER" >/dev/null \
  && ok "15: old colour $BLUE is kept stopped as standby with its original digest/release and without server-live" \
  || bad "15: old colour $BLUE not left as stopped standby: $(jq -c '.[0] | {running: .State.Running, exit: .State.ExitCode, labels: .Config.Labels, front: .NetworkSettings.Networks}' <<<"$BLUE_AFTER")"

after_ready="$(curl -fsS --max-time 5 "http://${BIND}:${PORT}/api/ready" 2>&1)"
if jq -e '.ok == true and .role == "leader" and .colour == "green" and .commit == "ci-swap-v2"' <<<"$after_ready" >/dev/null 2>&1; then
  ok "15: proxy /api/ready answers leader on green at ci-swap-v2 after swap"
else
  bad "15: proxy /api/ready after swap: $after_ready"
fi

# Criterion 17 second half: green (from runSwap) matches blue (from firstStart) field by field except the exact override list.
green_parity_err="$(jq -rn --argjson b "$BLUE_INSPECT" --argjson g "$GREEN_INSPECT" '
  def strip_env: map(select(test("^BOSSMAN_(COLOUR|ROLE|VERSION|COMMIT)=") | not)) | sort;
  def norm_mounts: map({Type, Source: .Name, Target: .Destination, ReadOnly: (.RW | not)}) | sort_by(.Target);
  $b[0] as $b0 | $g[0] as $g0 |
  [
    (if ($b0.Config.Env | strip_env) == ($g0.Config.Env | strip_env) then empty else "Env differs beyond override list" end),
    (if ($b0.Mounts | norm_mounts) == ($g0.Mounts | norm_mounts) then empty else "Mounts differ" end),
    (if ($b0.HostConfig.CapDrop // []) == ($g0.HostConfig.CapDrop // []) and ($b0.HostConfig.CapAdd // []) == ($g0.HostConfig.CapAdd // []) and $b0.HostConfig.Privileged == $g0.HostConfig.Privileged and ($b0.HostConfig.SecurityOpt // []) == ($g0.HostConfig.SecurityOpt // []) and $b0.HostConfig.RestartPolicy == $g0.HostConfig.RestartPolicy and $b0.HostConfig.MemoryReservation == $g0.HostConfig.MemoryReservation and $b0.HostConfig.OomScoreAdj == $g0.HostConfig.OomScoreAdj and $b0.HostConfig.LogConfig == $g0.HostConfig.LogConfig then empty else "HostConfig differs" end),
    (if $b0.Config.StopTimeout == $g0.Config.StopTimeout and $b0.Config.User == $g0.Config.User and $b0.Config.WorkingDir == $g0.Config.WorkingDir and $b0.Config.Cmd == $g0.Config.Cmd then empty else "image config differs" end),
    (if ($b0.NetworkSettings.Networks | keys | sort) == ($g0.NetworkSettings.Networks | keys | sort) then empty else "network list differs" end),
    (if (($g0.Config.Labels // {}) | keys | map(select(startswith("com.docker.compose"))) | length) == 0 then empty else "green has com.docker.compose label" end)
  ] | join("; ")
')"
[ -z "$green_parity_err" ] && ok "17: $GREEN created by runSwap matches $BLUE field by field except the per-move override list" || bad "17: green-vs-blue parity mismatch: $green_parity_err"

# Criterion 16: count request-loop results across the alias flip.
req_total="$(wc -l < "$T/req.log" | tr -d '[:space:]')"
req_ok="$(awk '$1 == 200 && $2 == "true" { n++ } END { print n + 0 }' "$T/req.log")"
req_fail="$((req_total - req_ok))"
req_blue="$(awk '$1 == 200 && $4 == "blue" { n++ } END { print n + 0 }' "$T/req.log")"
req_green="$(awk '$1 == 200 && $4 == "green" && $5 == "ci-swap-v2" { n++ } END { print n + 0 }' "$T/req.log")"
echo "request loop across flip: $req_ok/$req_total HTTP 200 ok, $req_fail failed ($req_blue blue -> $req_green green)"
# Staging budget: with connect-first alias flip and Caddy's lb_try_duration 15s, <= 2 failed requests across the flip.
if [ "$req_total" -ge 15 ] && [ "$req_blue" -ge 1 ] && [ "$req_green" -ge 1 ] && [ "$req_fail" -le 2 ]; then
  ok "16: alias flip under running request loop stayed within budget ($req_ok/$req_total ok, $req_fail failed, $req_blue blue -> $req_green green)"
else
  bad "16: request loop across flip failed budget ($req_ok/$req_total ok, $req_fail failed, $req_blue blue -> $req_green green)"
fi

# ==============================================================================
# BOS-4814: Docker still restarts the copy the swap put in charge, and it leads again (BOS-4810)
# ==============================================================================
echo "--- BOS-4814: the promoted copy's process ends; Docker starts it again and it leads"
restarts_before="$(docker inspect --format '{{.RestartCount}}' "$GREEN" 2>/dev/null)"
docker exec "$GREEN" sh -c 'kill -TERM 1' >/dev/null || bad "4814: could not end the server process in $GREEN"
deadline=$((SECONDS + 90))
while :; do
  restarts="$(docker inspect --format '{{.RestartCount}}' "$GREEN" 2>/dev/null)"
  restarted="$(curl -fsS --max-time 5 "http://${BIND}:${PORT}/api/ready" 2>/dev/null)"
  if [ "${restarts:-0}" -gt "${restarts_before:-0}" ] && jq -e '.ok == true and .role == "leader" and .colour == "green"' <<<"$restarted" >/dev/null 2>&1; then
    ok "4814: Docker restarted $GREEN after its process ended, and it leads again"
    break
  fi
  if [ "$SECONDS" -ge "$deadline" ]; then
    bad "4814: $GREEN did not come back as leader (restarts ${restarts_before:-?} -> ${restarts:-?}, ready: ${restarted:-no answer})"
    break
  fi
  sleep 1
done

# ==============================================================================
# Part 2b: BOS-4808 — going back during the watch moves every request back too
# ==============================================================================
echo "--- BOS-4808: rollback during watch (green -> blue with green still running), then restore green"
rm -f "$T/stop_req"
start_busy_workers
deadline=$((SECONDS + 15))
while [ "$(wc -l < "$T/busy.log")" -lt 3 ]; do
  [ "$SECONDS" -lt "$deadline" ] || break
  sleep 0.2
done
rb_out="$(run_op rollback -e LIVE_OP=handover -e TO_COLOUR=blue -e FROM_COLOUR=green -e STOP_OLD=0)"
rb_rc=$?
if [ "$rb_rc" = 0 ] && [ "$(jq -r '.ok // false' <<<"$rb_out")" = true ]; then
  ok "BOS-4808: handed over and moved server-live back to blue while green stayed running"
  assert_all_live "rollback green->blue" blue "$commit_before" "$script_v1" "$GREEN"
else
  bad "BOS-4808: rollback handover to blue failed (rc=$rb_rc): $rb_out"
fi
stop_workers
rest_out="$(run_op restore -e LIVE_OP=handover -e TO_COLOUR=green -e FROM_COLOUR=blue -e STOP_OLD=1)"
rest_rc=$?
if [ "$rest_rc" = 0 ] && [ "$(jq -r '.ok // false' <<<"$rest_out")" = true ]; then
  ok "BOS-4808: restored green as live and stopped blue for Part 3"
else
  bad "BOS-4808: restoring green failed (rc=$rest_rc): $rest_out"
fi

# ==============================================================================
# Part 3: BOS-1225 criterion 7 — real updater self-update against local registry
# ==============================================================================
echo "--- BOS-1225 criterion 7: updater self-update (failing updater rejected, then real v2 handover)"
u0_id="$(docker inspect --format '{{.Id}}' "$UNAME")"
SELF_PORT=3107

# 3a: failing updater (exits 1, never calls /handover) -> removed, old updater untouched.
bad_out="$(run_op selfbad -e LIVE_OP=selfupdate -e SELF_VERSION=0.0.2-bad -e SELF_UPDATER_DIGEST="$U_BAD" -e UPDATER_PORT="$SELF_PORT" -e UPDATER_HANDOVER_CALL_SECONDS=12)"
bad_rc=$?
echo "self-update (bad image): $bad_out"
u_after_bad="$(docker inspect --format '{{.Id}} {{.State.Running}} {{.HostConfig.RestartPolicy.Name}}' "$UNAME" 2>/dev/null)"
if [ "$bad_rc" = 0 ] && [ "$(jq -r '.result // ""' <<<"$bad_out")" = failed ] \
  && jq -r '.state.report.text // ""' <<<"$bad_out" | grep -q 'Updater update failed' \
  && [ "$u_after_bad" = "$u0_id true unless-stopped" ] \
  && ! docker inspect "${UNAME}-next" >/dev/null 2>&1; then
  ok "7: broken updater image timed out, was removed, and left the running updater untouched"
else
  bad "7: broken updater image was not handled cleanly (rc=$bad_rc, updater='$u_after_bad', out=$bad_out)"
fi

# 3b: real updater v2 handover against local registry.
good_out="$(run_op selfgood -e LIVE_OP=selfupdate -e SELF_VERSION=0.0.2-selfupdate -e SELF_UPDATER_DIGEST="$U2" -e UPDATER_PORT="$SELF_PORT")"
good_rc=$?
echo "self-update (v2): $good_out"
[ "$good_rc" = 0 ] && [ "$(jq -r '.result // ""' <<<"$good_out")" = handed-over ] && [ "$(jq -r '.exitCode // -1' <<<"$good_out")" = 0 ] \
  && ok "7: old updater pulled v2 by digest, accepted POST /handover from updater-next, swapped names and scheduled exit 0" \
  || bad "7: self-update handover failed (rc=$good_rc): $good_out"

# Verify old updater was renamed to -old and had its restart policy flipped to "no", then stop PID 1 (mirroring exit(0)).
old_rp="$(docker inspect --format '{{.Id}} {{.HostConfig.RestartPolicy.Name}}' "${UNAME}-old" 2>/dev/null)"
[ "$old_rp" = "$u0_id no" ] \
  && ok "7: old updater was renamed to ${UNAME}-old with restart policy 'no'" \
  || bad "7: ${UNAME}-old state before stop: '$old_rp' (expected '$u0_id no')"
docker stop -t 5 "${UNAME}-old" >/dev/null 2>&1 || true
# The new updater removes it once it has stopped (BOS-4820), which may be before this look.
if ! old_stopped="$(docker inspect --format '{{.State.Running}} {{.State.ExitCode}}' "${UNAME}-old" 2>"$T/old.err")" && grep -qi 'no such' "$T/old.err"; then
  ok "7: ${UNAME}-old stopped, and the new updater has already removed it"
elif [ "$old_stopped" = "false 0" ]; then
  ok "7: ${UNAME}-old exited cleanly with code 0 and stayed stopped"
else
  bad "7: ${UNAME}-old after stop: '$old_stopped' $(cut -c1-200 "$T/old.err") (expected 'false 0', or removed)"
fi

# Wait for the new updater container (now named $UNAME) to finish starting and listen on SELF_PORT.
deadline=$((SECONDS + 30))
while ! docker logs "$UNAME" 2>&1 | grep -q "listening on ${SELF_PORT}"; do
  [ "$SECONDS" -lt "$deadline" ] || break
  sleep 1
done
u2_inspect="$(docker inspect "$UNAME" 2>"$T/u2.err")" || { cat "$T/u2.err" >&2; bad "7: new $UNAME missing"; u2_inspect='[]'; }
u2_id="$(jq -r '.[0].Id // ""' <<<"$u2_inspect")"
u2_logs="$(docker logs "$UNAME" 2>&1)"
echo "--- new updater logs (tail):"; tail -n 10 <<<"$u2_logs" | cut -c1-240

if [ -n "$u2_id" ] && [ "$u2_id" != "$u0_id" ] \
  && jq -e --arg img "$REG/boss-man-updater@$U2" --arg d "$U2" --arg sn "${P}_updater" --arg un "$UNAME" '
    .[0] | .State.Running == true
      and .RestartCount == 0
      and .Config.Image == $img
      and .HostConfig.RestartPolicy.Name == "unless-stopped"
      and .Config.Labels["com.bossman.updater"] == "0.0.2-selfupdate"
      and .Config.Labels["com.bossman.digest"] == $d
      and ((.NetworkSettings.Networks[$sn].Aliases // []) | index("updater") != null and index($un) != null)
  ' <<<"$u2_inspect" >/dev/null \
  && grep -q 'took over from the previous updater' <<<"$u2_logs" \
  && grep -q "listening on ${SELF_PORT}" <<<"$u2_logs"; then
  ok "7: new $UNAME runs v2 digest with new container id, RestartCount=0, alias 'updater' and 'took over' log"
else
  bad "7: new $UNAME state/logs mismatch (id=$u2_id old=$u0_id)"
fi

# Criterion 17 bonus: check new self-updated updater container matches compose's updater security & mount spec.
u2_parity_err="$(jq -rn --argjson spec "$SPEC_JSON" --argjson u "$u2_inspect" --argjson cfg "$COMPOSE_JSON" '
  $u[0] as $u0 | $spec.updater as $s |
  [
    (if $u0.HostConfig.ReadonlyRootfs == true and ($u0.HostConfig.CapDrop // []) == ["ALL"] and (($u0.HostConfig.CapAdd // []) | sort) == ["SETGID","SETUID"] and $u0.HostConfig.Privileged == false and ($u0.HostConfig.SecurityOpt // []) == ["no-new-privileges:true"] then empty else "updater security HostConfig differs" end),
    # BOS-4805: the same one temporary folder with the same size limit as compose gives the first updater ("/tmp:size=16m,mode=1777").
    (([$cfg.services.updater.tmpfs[]? | capture("^(?<k>[^:]+):(?<v>.*)$") | {key: .k, value: .v}] | from_entries) as $wt |
      if ($wt | length) == 1 and ($u0.HostConfig.Tmpfs // {}) == $wt then empty else "updater temporary folder differs: have=\($u0.HostConfig.Tmpfs // {}) want=\($wt)" end),
    (if $u0.HostConfig.Memory == $s.HostConfig.Memory and $u0.HostConfig.PidsLimit == $s.HostConfig.PidsLimit and $u0.HostConfig.Binds == $s.HostConfig.Binds then empty else "updater memory/pids/binds differ" end),
    (
      ([$s.HostConfig.Mounts[] | {Type, Source, Target, ReadOnly}] | sort_by(.Target)) as $wm |
      ([$u0.Mounts[] | select(.Type == "volume") | {Type, Source: .Name, Target: .Destination, ReadOnly: (.RW | not)}] | sort_by(.Target)) as $hm |
      if $hm == $wm then empty else "updater Mounts differ: have=\($hm) want=\($wm)" end
    ),
    (if ($u0.NetworkSettings.Networks | keys | sort) == ([$spec.cfg.selfNetwork, $spec.cfg.frontNetwork, $spec.cfg.launcherNetwork, $spec.cfg.egressNetwork] | map(select(. != null and . != "")) | sort) then empty else "updater networks differ: have=\($u0.NetworkSettings.Networks | keys | sort) want=\([$spec.cfg.selfNetwork, $spec.cfg.frontNetwork, $spec.cfg.launcherNetwork, $spec.cfg.egressNetwork] | map(select(. != null and . != "")) | sort)" end)
  ] | join("; ")
')"
[ -z "$u2_parity_err" ] && ok "17: self-updated $UNAME matches compose security, binds, mounts and networks" || bad "17: self-updated updater parity mismatch: $u2_parity_err"

# Query the new updater from inside the live server container ($GREEN) over the private updater network.
call_updater() { # <host> <with-key: 1|0>
  docker exec "$GREEN" node -e '
const fs=require("fs");const [h,p,auth]=process.argv.slice(1);
const headers=auth==="1"?{authorization:"Bearer "+fs.readFileSync("/run/updater/key","utf8").trim()}:{};
fetch("http://"+h+":"+p+"/status",{headers}).then(async r=>{console.log(r.status+" "+await r.text());process.exit(0)}).catch(e=>{console.log("ERR "+String(e));process.exit(1)})' "$1" "$SELF_PORT" "$2"
}
st_alias="$(call_updater updater 1 2>&1)"
st_name="$(call_updater "$UNAME" 1 2>&1)"
st_noauth="$(call_updater updater 0 2>&1)"
if [[ "$st_alias" == 200\ * ]] && jq -e '.stage == "idle" and (.report.text | contains("The updater itself was updated to 0.0.2-selfupdate."))' <<<"${st_alias#200 }" >/dev/null 2>&1 \
  && [[ "$st_name" == 200\ * ]] && [[ "$st_noauth" == 401\ * ]]; then
  ok "7: live server reaches new updater via both 'updater' alias and '$UNAME' (200 with key, 401 without)"
else
  bad "7: status probes to new updater failed (alias='$st_alias' name='$st_name' noauth='$st_noauth')"
fi

# Usability check: restarting the self-updated updater keeps it healthy and cleans up -old automatically (main.ts).
docker restart "$UNAME" >/dev/null 2>&1
deadline=$((SECONDS + 30))
st_restart=""
while :; do
  st_restart="$(call_updater updater 1 2>&1 || true)"
  [[ "$st_restart" == 200\ * ]] && break
  [ "$SECONDS" -lt "$deadline" ] || break
  sleep 1
done
if [[ "$st_restart" == 200\ * ]] && ! docker inspect "${UNAME}-old" >/dev/null 2>&1; then
  ok "7: after restart, self-updated $UNAME answers 200 on /status and automatically removed ${UNAME}-old"
else
  bad "7: after restart, $UNAME status='$st_restart' old_exists=$(docker inspect "${UNAME}-old" >/dev/null 2>&1 && echo yes || echo no)"
fi

# BOS-4820: the updater made by the hand-over carries Compose's labels, so the plain start command adopts it: no name clash, one
# updater, made again from the install file. Twice, then once more after a restart.
jq -e --arg p "$P" '.[0].Config.Labels
  | .["com.docker.compose.project"] == $p and .["com.docker.compose.service"] == "updater" and .["com.docker.compose.oneoff"] == "False"
    and .["com.docker.compose.container-number"] == "1" and (.["com.docker.compose.config-hash"] // "") != ""' <<<"$u2_inspect" >/dev/null \
  && ok "BOS-4820: the self-updated $UNAME carries Compose's five labels" \
  || bad "BOS-4820: labels on $UNAME: $(jq -c '.[0].Config.Labels' <<<"$u2_inspect")"

start_again() { # <which time>
  docker compose -p "$P" --env-file "$ENVF" -f docker-compose.images.yml up -d >"$T/up.log" 2>&1 \
    || { bad "BOS-4820: the start command ($1) failed: $(tail -n 1 "$T/up.log" | cut -c1-300)"; return; }
  local deadline=$((SECONDS + 90)) found=""
  while :; do
    found="$(docker ps -a --format '{{.Names}} {{.Image}}' --filter "name=^$UNAME" | tr '\n' ';')"
    [ "$(docker inspect -f '{{.State.Running}} {{.Config.Image}}' "$UNAME" 2>"$T/up.err")" = "true $UPDATER_IMG" ] \
      && [ "$(docker ps -a --format '{{.Names}}' --filter "name=^$UNAME")" = "$UNAME" ] \
      && docker logs "$UNAME" 2>&1 | grep -q 'listening on' \
      && curl -fsS -o /dev/null --max-time 5 "http://${BIND}:${PORT}/api/health" 2>"$T/up.err" && break
    [ "$SECONDS" -lt "$deadline" ] || { bad "BOS-4820: after the start command ($1) there is not one updater from the install file with the page answering: $found $(cut -c1-200 "$T/up.err")"; return; }
    sleep 2
  done
  ok "BOS-4820: the start command works ($1): one updater, from the install file, and the page answers"
}
start_again "first time"
start_again "second time"
docker restart "$UNAME" >"$T/restart.log" 2>&1 || bad "BOS-4820: $UNAME could not be restarted: $(cut -c1-200 "$T/restart.log")"
start_again "after a restart of the updater"

summary="arch=$ARCH; BOS-1225#7 self-update: bad rejected, v2 handed over (RestartCount=0, /status 200 via updater alias, restart cleaned -old); BOS-1226#15 swap: backup=$backup_file, green leader ci-swap-v2, blue stopped standby; BOS-1226#16 flip loop: $req_ok/$req_total ok, $req_fail failed ($req_blue blue -> $req_green green); BOS-1226#17 parity: blue, green and updater match compose$(cat "$T/diag" 2>/dev/null)"
noticed=1
if [ "$fail" = 0 ]; then
  echo "::notice title=BOS-4285 updater live::PASS, $oks ok lines, none failed: $summary"
else
  echo "::error title=BOS-4285 updater live::FAIL after $oks ok lines (see the FAIL lines in the job log): $summary"
fi
exit "$fail"
