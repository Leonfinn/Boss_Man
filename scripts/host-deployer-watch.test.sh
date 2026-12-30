#!/usr/bin/env bash
# Tests the always-on host watchman (DR-020 Part H) in scripts/host-deployer.sh against local stub
# HTTP listeners (/api/ready, ntfy, webhook, heartbeat) and fake docker/journalctl binaries.
# Nothing here touches real Docker or the network. Run: scripts/host-deployer-watch.test.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
DEPLOYER_SRC="${HOST_DEPLOYER_SCRIPT:-$here/host-deployer.sh}"
T="$(mktemp -d)"
set -E
last_err=""; failed_loud=""
trap '[[ $BASHPID != "$$" ]] || last_err="line $LINENO, ${FUNCNAME[0]:-top level}: $BASH_COMMAND"' ERR
on_exit() {
  local rc=$?
  if ((rc != 0 && rc != 143)) && [[ -z $failed_loud && -n $last_err ]]; then
    echo "FAIL: host-deployer-watch.test.sh stopped (exit $rc) at $last_err"
  fi
  # test-lines-ok: exit trap cleanup; optional flock holder may already have exited
  if [[ -n ${lock_pid:-} ]]; then kill "$lock_pid" 2>/dev/null || true; fi
  # test-lines-ok: exit trap cleanup; stub HTTP server may already have exited
  if [[ -n ${srv_pid:-} ]]; then kill "$srv_pid" 2>/dev/null || true; fi
  rm -rf "$T"
}
trap on_exit EXIT
fail() {
  failed_loud=1
  echo "FAIL: $*"
  if [[ -n ${DEBUG:-} ]]; then
    echo "--- DL ---"; if [[ -f $DL ]]; then cat "$DL"; fi
    echo "--- LOG ---"; if [[ -f $D/deployer.log ]]; then cat "$D/deployer.log"; fi
  fi
  exit 1
}
has() { grep -qF -- "$2" "$1" || fail "$1 lacks: $2 (has: $([[ -f $1 ]] && cat "$1" || echo "<missing>"))"; }
hasnt() { [[ ! -f $1 ]] || ! grep -qF -- "$2" "$1" || fail "$1 should not have: $2"; }
jget() { node -e 'const fs=require("fs");const o=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const p=process.argv[2].split(".");let v=o;for(const k of p)v=v==null?undefined:v[k];process.stdout.write(v===undefined?"undefined":String(v))' "$1" "$2"; }

# --- Local stub HTTP server: /api/ready (control via file), /ntfy/*, /hook, /heartbeat ---
W="$T/world"
mkdir -p "$W" "$T/bin"
cat >"$T/stub-http.mjs" <<'JS'
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const W = process.argv[2];
const read = (f, d = "") => { try { return fs.readFileSync(path.join(W, f), "utf8").trim(); } catch { return d; } };
const append = (f, line) => fs.appendFileSync(path.join(W, f), line + "\n");

const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    if (req.url === "/api/ready") {
      const mode = read("ready.mode", "leader");
      if (mode === "leader") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, role: "leader", commit: "a".repeat(40) }));
      } else if (mode === "single") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, role: "single", commit: "a".repeat(40) }));
      } else if (mode === "standby") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, role: "standby", commit: "a".repeat(40) }));
      } else if (mode === "held" || mode === "held-null" || mode === "held-empty") {
        // The server's real reason quotes a section name, so the JSON holds escaped quotes.
        const reason = { "held": 'this copy was moved away: run the "Clearing the mark" command', "held-null": null, "held-empty": "" }[mode];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, role: "standby", commit: "a".repeat(40), standbyReason: reason }));
      } else if (mode === "502") {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("no upstreams available");
      } else {
        // drop / hang -> reset socket
        req.socket.destroy();
      }
      return;
    }
    if (req.url === "/hook") {
      if (fs.existsSync(path.join(W, "hook.fail"))) {
        res.writeHead(500); res.end("down");
        return;
      }
      append("hook.log", body);
      res.writeHead(200); res.end("ok");
      return;
    }
    if (req.url === "/heartbeat") {
      append("heartbeat.log", new Date().toISOString());
      res.writeHead(200); res.end("ok");
      return;
    }
    if (req.url && req.url.startsWith("/")) {
      const reqTok = read("ntfy.require_token", "");
      if (reqTok && req.headers.authorization !== `Bearer ${reqTok}`) {
        res.writeHead(403); res.end("forbidden");
        return;
      }
      append("ntfy.log", JSON.stringify({
        url: req.url,
        auth: req.headers.authorization || "",
        title: req.headers.title || "",
        priority: req.headers.priority || "",
        tags: req.headers.tags || "",
        body,
      }));
      res.writeHead(200); res.end("ok");
      return;
    }
    res.writeHead(404); res.end("nope");
  });
});
srv.listen(0, "127.0.0.1", () => {
  fs.writeFileSync(path.join(W, "http.port"), String(srv.address().port));
});
JS
node "$T/stub-http.mjs" "$W" & srv_pid=$!
for _ in $(seq 50); do [[ -s $W/http.port ]] && break; sleep 0.1; done
PORT="$(cat "$W/http.port")"
[[ $PORT =~ ^[0-9]+$ ]] || fail "stub HTTP server did not start"

# --- Fake git repo + deployer layout ---
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q --bare -b main "$T/origin.git"
git init -q -b main "$T/src"
(cd "$T/src" && git remote add origin "$T/origin.git" && echo hi >README.md && git add README.md && git commit -q -m init && git push -q -u origin main)
D="$T/deployer"
mkdir -p "$D/inbox" "$D/outbox" "$D/state" "$D/proxy"
chmod 700 "$D/state"
DL="$W/docker.log"
: >"$DL"

# --- Fake docker & journalctl ---
cat >"$T/bin/docker" <<'FAKE'
#!/usr/bin/env bash
set -euo pipefail
W="${WATCH_WORLD:?}"
DL="$W/docker.log"
rd() { [[ -f $1 ]] && cat "$1" || printf '%s' "${2:-}"; }
echo "docker $*" >>"$DL"
if [[ -f $W/docker.stuck ]]; then exit 124; fi
case "${1:-}" in
  info) echo "Server Version: 27.0.0"; exit 0 ;;
  ps)
    # Match ntfy service filter
    if [[ "$*" == *"label=com.docker.compose.service=ntfy"* ]]; then
      [[ -f $W/ntfy.cid ]] && cat "$W/ntfy.cid"
      exit 0
    fi
    exit 0 ;;
  inspect)
    fmt=""
    if [[ ${2:-} == -f ]]; then fmt=$3; cid=$4; else cid=$2; fi
    if [[ $cid == "$(rd "$W/ntfy.cid")" && $fmt == *NetworkSettings.Networks* ]]; then
      [[ -f $W/ntfy.ip ]] && cat "$W/ntfy.ip" || true
      exit 0
    fi
    svc="$(rd "$W/svc.$cid" "$cid")"
    run="$(rd "$W/run.$svc" false)"
    health="$(rd "$W/health.$svc" none)"
    exitc="$(rd "$W/exit.$svc" 0)"
    oom="$(rd "$W/oom.$svc" false)"
    if [[ $fmt == "{{.State.Running}} {{if .State.Health}}"* ]]; then
      echo "$run $health"
    elif [[ $fmt == "{{.Id}} {{.State.StartedAt}}"* ]]; then
      echo "$cid 2026-06-15T00:00:00Z 0 $oom $run $exitc"
    else
      echo "/$svc status=$([[ $run == true ]] && echo running || echo exited) running=$run exit=$exitc oom=$oom restarts=0 started=2026-06-15T00:00:00Z finished=2026-06-15T02:59:59Z health=$health"
    fi
    exit 0 ;;
  exec)
    shift
    env_tok="" env_top=""
    while [[ ${1:-} == -* ]]; do
      case "$1" in
        -i | -T) shift ;;
        -e)
          case "$2" in
            NTFY_TOKEN) env_tok="${NTFY_TOKEN:-}" ;;
            NTFY_TOPIC) env_top="${NTFY_TOPIC:-}" ;;
          esac
          shift 2 ;;
        *) shift ;;
      esac
    done
    cid=$1; shift
    if [[ ${1:-} == ntfy && ${2:-} == user && ${3:-} == list ]]; then
      printf 'user bossman-publish (role: user, tier: none)\n- write-only access to topic %s\n' "$(cat "$W/ntfy.topic")"
      exit 0
    fi
    if [[ ${1:-} == ntfy && ${2:-} == token && ${3:-} == list ]]; then
      printf 'user bossman-publish (role: user, tier: none)\n- %s (no label), never expires\n' "$(cat "$W/ntfy.token")"
      exit 0
    fi
    if [[ ${1:-} == sh && ${2:-} == -c ]]; then
      # Simulate ntfy publish fallback: record env-passed topic/token (redacted verify) and stdin body
      body="$(cat)"
      printf 'EXEC_NTFY topic_ok=%s token_ok=%s title=%s priority=%s body=%s\n' \
        "$([[ $env_top == "$(rd "$W/ntfy.topic")" ]] && echo yes || echo no)" \
        "$([[ $env_tok == "$(rd "$W/ntfy.token")" ]] && echo yes || echo no)" \
        "${5:-}" "${6:-}" "$body" >>"$W/exec-ntfy.log"
      exit 0
    fi
    exit 0 ;;
  compose)
    shift
    case "${1:-}" in
      ps)
        if [[ ${2:-} == -a ]]; then
          echo "NAME STATUS"
          for s in server-blue server-green server db proxy; do
            [[ -f $W/cid.$s ]] && echo "$s $([[ $(rd "$W/run.$s") == true ]] && echo Up || echo Exited)"
          done
          exit 0
        fi
        svc="${!#}"
        [[ -f $W/cid.$svc ]] && cat "$W/cid.$svc"
        exit 0 ;;
      logs)
        echo "2026-06-15T02:59:59Z fatal database timeout bearer=SECRET_SHOULD_REDACT"
        exit 0 ;;
      up)
        svc="${!#}"
        if [[ -f $W/recover.fail ]]; then exit 0; fi
        echo true >"$W/run.$svc"
        if [[ -f $W/boot.held ]]; then
          echo held >"$W/role.$svc"
          echo held >"$W/ready.mode"
        elif [[ $svc == server-green ]]; then
          echo standby >"$W/role.server-green"
          echo standby >"$W/ready.mode"
        elif [[ $svc == server-blue ]]; then
          echo leader >"$W/role.server-blue"
          echo leader >"$W/ready.mode"
        elif [[ $svc == server ]]; then
          echo single >"$W/role.server"
          echo single >"$W/ready.mode"
        fi
        exit 0 ;;
      restart)
        svc="${!#}"
        if [[ -f $W/restart.hang ]]; then sleep 30; exit 0; fi
        if [[ -f $W/recover.fail ]]; then exit 0; fi
        echo true >"$W/run.$svc"
        if [[ $svc == server-green ]]; then
          echo standby >"$W/role.server-green"
          echo standby >"$W/ready.mode"
        elif [[ $svc == server-blue ]]; then
          echo leader >"$W/role.server-blue"
          echo leader >"$W/ready.mode"
        elif [[ $svc == server ]]; then
          echo single >"$W/role.server"
          echo single >"$W/ready.mode"
        fi
        exit 0 ;;
      exec)
        # compose exec -T <svc> ...
        svc="$3"
        if [[ $4 == sh ]]; then # sh -c "kill -USRn 1": take charge or stand down
          if [[ -f $W/recover.fail ]]; then exit 0; fi
          case "$6" in
            *USR1*) echo standby >"$W/role.$svc" ;;
            *USR2*) echo leader >"$W/role.$svc"; echo leader >"$W/ready.mode" ;;
          esac
          exit 0
        fi
        role="$(rd "$W/role.$svc")"
        if [[ $role == held ]]; then
          printf '%s\n' '{"ok":true,"role":"standby","standbyReason":"this copy was moved away: run the \"Clearing the mark\" command"}'
          exit 0
        fi
        if [[ -n $role ]]; then
          printf '{"ok":true,"role":"%s","commit":"%s"}\n' "$role" "$(printf 'a%.0s' $(seq 1 40))"
          exit 0
        fi
        exit 1 ;;
    esac
    exit 0 ;;
esac
exit 0
FAKE
chmod +x "$T/bin/docker"

cat >"$T/bin/journalctl" <<'FAKE'
#!/usr/bin/env bash
if [[ $* == *"-k"* ]]; then
  echo "Dec 08 23:02:42 host kernel: Out of memory: Killed process 12345 (opencode)"
else
  echo "Dec 08 23:01:00 host dockerd[999]: health check timed out"
fi
FAKE
chmod +x "$T/bin/journalctl"

# Wrap host-deployer.sh so its hardcoded PATH line includes $T/bin first (same pattern as host-deployer.test.sh)
HD="$T/hd.sh"
sed "s|^export PATH=|export PATH=$T/bin:|" "$DEPLOYER_SRC" >"$HD"
chmod +x "$HD"

set_bluegreen() {
  local live=$1
  printf 'COMPOSE_FILE=docker-compose.yml:deploy/truenas-bluegreen.yml\nBOSSMAN_BIND=127.0.0.1\nBOSSMAN_HOST_PORT=%s\n' "$PORT" >"$T/src/.env"
  printf 'reverse_proxy server-%s-front:3100\n' "$live" >"$D/proxy/active.caddy"
}
set_single() {
  printf 'COMPOSE_FILE=docker-compose.yml\nBOSSMAN_BIND=127.0.0.1\nBOSSMAN_HOST_PORT=%s\n' "$PORT" >"$T/src/.env"
  rm -f "$D/proxy/active.caddy"
}
reset_state() {
  rm -rf "$D/state" "$D/outbox" "$D/inbox" "$D/deployer.log" "$D/watch.lock" "$D/lock"
  mkdir -p "$D/state" "$D/outbox" "$D/inbox"
  chmod 700 "$D/state"
  rm -f "$W/docker.stuck" "$W/recover.fail" "$W/restart.hang" "$W/hook.fail" "$W/ntfy.require_token" "$W/hook.log" "$W/ntfy.log" "$W/heartbeat.log" "$W/exec-ntfy.log" "$W/ntfy.cid" "$W/ntfy.ip" "$W/boot.held"
  rm -f "$W"/cid.* "$W"/svc.* "$W"/run.* "$W"/health.* "$W"/exit.* "$W"/oom.* "$W"/role.*
  : >"$DL"
  echo 111111111111 >"$W/cid.db"; echo db >"$W/svc.111111111111"; echo true >"$W/run.db"; echo healthy >"$W/health.db"
  echo 222222222222 >"$W/cid.proxy"; echo proxy >"$W/svc.222222222222"; echo true >"$W/run.proxy"; echo healthy >"$W/health.proxy"
  echo 333333333333 >"$W/cid.server-blue"; echo server-blue >"$W/svc.333333333333"; echo true >"$W/run.server-blue"; echo leader >"$W/role.server-blue"
  echo 444444444444 >"$W/cid.server-green"; echo server-green >"$W/svc.444444444444"; echo false >"$W/run.server-green"
  echo 555555555555 >"$W/cid.server"; echo server >"$W/svc.555555555555"; echo true >"$W/run.server"; echo single >"$W/role.server"
  echo leader >"$W/ready.mode"
}
write_conf() {
  {
    printf 'REPO=%s\n' "$T/src"
    printf 'AVAILABLE_REFRESH_SECONDS=3600\n'
    printf 'BG_POLL_SECONDS=0.1\n'
    printf 'BG_STOP_SECONDS=5\n'
    printf 'WATCH_RECOVERY_WAIT_SECONDS=5\n'
    printf 'WATCH_NTFY_PORT=%s\n' "$PORT"
    printf '%s\n' "${1:-}"
  } >"$D/host.conf"
  chmod 600 "$D/host.conf"
}
tick() {
  WATCH_WORLD="$W" BOSSMAN_DEPLOYER="$D" "$HD" "$@" >"$T/out" 2>&1 || { cat "$T/out"; fail "host-deployer $* exited non-zero"; }
}

# ==============================================================================
# Scenario 1: Exited server recovery (blue/green + single-server) + evidence
# ==============================================================================
reset_state
set_bluegreen blue
write_conf "WEBHOOK_URL='http://127.0.0.1:$PORT/hook'"
echo false >"$W/run.server-blue"; echo 1 >"$W/exit.server-blue"; echo 502 >"$W/ready.mode"

tick
[[ $(jget "$D/outbox/watch.json" state) == degraded ]] || fail "S1 tick1 state"
[[ $(jget "$D/outbox/watch.json" consecutiveFails) == 1 ]] || fail "S1 tick1 fails"
hasnt "$DL" "compose up"
tick
[[ $(jget "$D/outbox/watch.json" state) == degraded ]] || fail "S1 tick2 state"
[[ $(jget "$D/outbox/watch.json" consecutiveFails) == 2 ]] || fail "S1 tick2 fails"
hasnt "$DL" "compose up"
tick
[[ $(jget "$D/outbox/watch.json" state) == healthy ]] || fail "S1 tick3 did not recover: $(cat "$D/outbox/watch.json")"
[[ $(jget "$D/outbox/watch.json" lastIncident.cause) == server_exited ]] || fail "S1 cause"
[[ $(jget "$D/outbox/watch.json" lastIncident.action) == start_server ]] || fail "S1 action"
[[ $(jget "$D/outbox/watch.json" lastIncident.outcome) == recovered ]] || fail "S1 outcome"
[[ $(jget "$D/outbox/watch.json" lastIncident.paged) == false ]] || fail "S1 should not page on auto-recovery"
has "$DL" "docker compose up -d --no-deps server-blue"
[[ -f $D/state/watch-evidence.log ]] || fail "S1 missing evidence log"
[[ $(stat -c %a "$D/state/watch-evidence.log") == 600 ]] || fail "S1 evidence log mode not 600"
has "$D/state/watch-evidence.log" "docker_info_exit: 0"
has "$D/state/watch-evidence.log" "Out of memory: Killed process"
has "$D/state/watch-evidence.log" "health check timed out"
hasnt "$D/state/watch-evidence.log" "SECRET_SHOULD_REDACT"
[[ ! -s $W/hook.log ]] || fail "S1 unexpected webhook on quiet auto-recovery"

# Single-server exited recovery
reset_state
set_single
write_conf ""
echo false >"$W/run.server"; echo 502 >"$W/ready.mode"
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" state) == healthy ]] || fail "S1-single did not recover"
has "$DL" "docker compose up -d --no-deps server"
echo "ok: S1 exited server recovery (blue/green + single)"

# ==============================================================================
# Scenario 2: Frozen / unresponsive server recovery
# ==============================================================================
reset_state
set_bluegreen blue
write_conf ""
echo true >"$W/run.server-blue"; echo "" >"$W/role.server-blue"; echo 502 >"$W/ready.mode"
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" state) == healthy ]] || fail "S2 frozen server did not recover"
[[ $(jget "$D/outbox/watch.json" lastIncident.cause) == server_unresponsive ]] || fail "S2 cause"
[[ $(jget "$D/outbox/watch.json" lastIncident.action) == restart_server ]] || fail "S2 action"
has "$DL" "docker compose restart -t 5 server-blue"
echo "ok: S2 frozen server recovery"

# ==============================================================================
# Scenario 3: server-green standby promotion + green exited + split-brain guard
# ==============================================================================
reset_state
set_bluegreen green
write_conf "WEBHOOK_URL='http://127.0.0.1:$PORT/hook'"
echo false >"$W/run.server-blue"; echo "" >"$W/role.server-blue"
echo true >"$W/run.server-green"; echo standby >"$W/role.server-green"; echo standby >"$W/ready.mode"
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" state) == healthy ]] || fail "S3 green standby did not promote"
[[ $(jget "$D/outbox/watch.json" lastIncident.cause) == stuck_in_standby ]] || fail "S3 cause"
[[ $(jget "$D/outbox/watch.json" lastIncident.action) == promote_standby ]] || fail "S3 action"
has "$DL" "docker compose exec -T server-green sh -c kill -USR2 1"

# Green exited -> starts in standby -> watchman waits and promotes with SIGUSR2
reset_state
set_bluegreen green
write_conf ""
echo false >"$W/run.server-blue"; echo "" >"$W/role.server-blue"
echo false >"$W/run.server-green"; echo 502 >"$W/ready.mode"
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" state) == healthy ]] || fail "S3b green exited did not start+promote"
has "$DL" "docker compose up -d --no-deps server-green"
has "$DL" "docker compose exec -T server-green sh -c kill -USR2 1"

# BOS-4810: a host restart in the middle of a switch leaves the copy that is not served in charge. It is stood down
# first, then the served one takes charge, and the owner is told.
reset_state
set_bluegreen green
write_conf "WEBHOOK_URL='http://127.0.0.1:$PORT/hook'"
echo true >"$W/run.server-blue"; echo leader >"$W/role.server-blue"
echo true >"$W/run.server-green"; echo standby >"$W/role.server-green"; echo standby >"$W/ready.mode"
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" state) == healthy ]] || fail "S3c the served copy was not put back in charge: $(cat "$D/outbox/watch.json")"
[[ $(jget "$D/outbox/watch.json" lastIncident.cause) == wrong_colour_leading ]] || fail "S3c cause"
[[ $(cat "$W/role.server-blue") == standby && $(cat "$W/role.server-green") == leader ]] || fail "S3c blue=$(cat "$W/role.server-blue") green=$(cat "$W/role.server-green")"
demoted=$(grep -n -m1 -F "server-blue sh -c kill -USR1 1" "$DL" | cut -d: -f1)
promoted=$(grep -n -m1 -F "server-green sh -c kill -USR2 1" "$DL" | cut -d: -f1)
((demoted < promoted)) || fail "S3c the other copy must stand down before the served one takes charge"
[[ $(jget "$D/outbox/status.json" result) == rolled_back ]] || fail "S3c no status for the owner: $(cat "$D/outbox/status.json")"
has "$D/outbox/status.json" "back in charge"
has "$W/hook.log" '"result": "rolled_back"'
echo "ok: S3 server-green standby promotion + wrong copy in charge put right"

# ==============================================================================
# Scenario 4: Deploy & soak stand-aside + independent watch.lock + stuck deploy alert
# ==============================================================================
reset_state
set_bluegreen blue
write_conf "WEBHOOK_URL='http://127.0.0.1:$PORT/hook'
WATCH_DEPLOY_STUCK_SECONDS=60"
echo 502 >"$W/ready.mode"
# Hold $D/lock in background to simulate a long-running deploy (or rebuild-live.sh), using event files (no fixed sleep).
rm -f "$T/lock.ready" "$T/lock.release"
mkfifo "$T/lock.release"
(exec 9>"$D/lock"; flock 9; : >"$T/lock.ready"; read -r _ <"$T/lock.release" || true) & lock_pid=$!
lock_deadline=$((SECONDS + 10))
while [[ ! -f $T/lock.ready ]]; do
  ((SECONDS < lock_deadline)) || fail "S4 lock holder did not acquire $D/lock"
  sleep 0.05
done
# Write a fresh running status.json -> watch runs BEFORE $D/lock, writes watch.json, does NOT restart or alert.
printf '{"id":"dep-1","target":"server","result":"running","started":"%s","to_commit":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(printf 'b%.0s' $(seq 1 40))" >"$D/outbox/status.json"
tick; tick; tick
[[ -f $D/outbox/watch.json ]] || fail "S4 watch did not run while deploy lock held"
[[ $(jget "$D/outbox/watch.json" state) == degraded ]] || fail "S4 state during active deploy"
hasnt "$DL" "compose up"
hasnt "$DL" "compose restart"
[[ ! -s $W/hook.log ]] || fail "S4 alerted during fresh deploy"

# Now make status.json older than WATCH_DEPLOY_STUCK_SECONDS -> sends ONE stuck-deploy alert even while lock held!
old_ts="$(date -u -d '10 minutes ago' +%Y-%m-%dT%H:%M:%SZ)"
printf '{"id":"dep-stuck-1","target":"server","result":"running","started":"%s","to_commit":"%s"}\n' "$old_ts" "$(printf 'b%.0s' $(seq 1 40))" >"$D/outbox/status.json"
tick; tick
[[ $(grep -c '"watch_deploy_stuck"' "$W/hook.log") == 1 ]] || fail "S4 expected exactly 1 stuck-deploy alert, got: $(cat "$W/hook.log")"
# Release the background flock holder cleanly via FIFO.
printf 'go\n' >"$T/lock.release"
wait "$lock_pid" || true
lock_pid=""
rm -f "$T/lock.release" "$T/lock.ready"

# Soak stand-aside
reset_state
set_bluegreen blue
write_conf "WEBHOOK_URL='http://127.0.0.1:$PORT/hook'"
echo "soak-active" >"$D/state/soak"
echo 502 >"$W/ready.mode"
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" state) == degraded ]] || fail "S4 soak should stand aside"
hasnt "$DL" "compose up"
hasnt "$DL" "compose restart"
[[ ! -s $W/hook.log ]] || fail "S4 alerted during soak"
echo "ok: S4 deploy/soak stand-aside + stuck-deploy alert"

# ==============================================================================
# Scenario 5: db down / unhealthy alerts immediately without bouncing server or db
# ==============================================================================
reset_state
set_bluegreen blue
write_conf "WEBHOOK_URL='http://127.0.0.1:$PORT/hook'"
echo false >"$W/run.db"; echo unhealthy >"$W/health.db"; echo 502 >"$W/ready.mode"
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" state) == down ]] || fail "S5 db down state"
[[ $(jget "$D/outbox/watch.json" lastIncident.cause) == db_unhealthy ]] || fail "S5 cause"
[[ $(jget "$D/outbox/watch.json" lastIncident.action) == none ]] || fail "S5 action"
[[ $(jget "$D/outbox/watch.json" lastIncident.paged) == true ]] || fail "S5 paged"
hasnt "$DL" "compose up"
hasnt "$DL" "compose restart"
has "$W/hook.log" "database"
echo "ok: S5 db down alert without server/db bounce"

# ==============================================================================
# Scenario 6: Stuck dockerd alerts via cached local ntfy IP & webhook without dockerd
# ==============================================================================
reset_state
set_bluegreen blue
s6_tok="$(printf '%s_%s%s' 'tk' 'abcdef0123456789' 'abcdefghijklm')"
s6_top="bossman_test_topic_99"
echo "aabbccddeeff1122" >"$W/ntfy.cid"
echo "127.0.0.1" >"$W/ntfy.ip"
echo "$s6_top" >"$W/ntfy.topic"
echo "$s6_tok" >"$W/ntfy.token"
write_conf "WEBHOOK_URL='http://127.0.0.1:$PORT/hook'"

# Healthy tick caches local ntfy route
tick
[[ -f $D/state/watch-ntfy && $(stat -c %a "$D/state/watch-ntfy") == 600 ]] || fail "S6 ntfy cache not mode 600"
[[ $(jget "$D/outbox/watch.json" alertChannel) == ntfy_local ]] || fail "S6 alertChannel"

# Now wedge dockerd AND drop /api/ready -> must alert BOTH local ntfy IP AND webhook without touching dockerd!
touch "$W/docker.stuck"
echo 502 >"$W/ready.mode"
: >"$DL"
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" state) == down ]] || fail "S6 stuck dockerd state"
[[ $(jget "$D/outbox/watch.json" lastIncident.cause) == docker_unresponsive ]] || fail "S6 cause"
[[ $(jget "$D/outbox/watch.json" lastIncident.paged) == true ]] || fail "S6 paged"
has "$W/ntfy.log" "\"url\":\"/$s6_top\""
has "$W/ntfy.log" "\"auth\":\"Bearer $s6_tok\""
has "$W/ntfy.log" "\"priority\":\"5\""
has "$W/hook.log" "Docker not answering"
hasnt "$DL" "docker exec"
hasnt "$DL" "compose up"
hasnt "$DL" "compose restart"
echo "ok: S6 stuck dockerd alert via cached ntfy IP + webhook"

# ==============================================================================
# Scenario 7: Recovery cap, single-alert deduplication, daily cap, and back-up notice
# ==============================================================================
reset_state
set_bluegreen blue
write_conf "WEBHOOK_URL='http://127.0.0.1:$PORT/hook'
WATCH_MAX_ATTEMPTS=2
WATCH_MAX_DAILY=3"
echo 502 >"$W/ready.mode"
touch "$W/recover.fail"
# Ticks 1-2: degraded; Tick 3: attempt 1 (fails, ongoing, no alert yet); Tick 4: attempt 2 (fails, hits cap -> 1 urgent alert)
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" lastIncident.outcome) == ongoing ]] || fail "S7 tick3 should be ongoing"
[[ ! -s $W/hook.log ]] || fail "S7 should not alert before attempt 2"
tick
[[ $(jget "$D/outbox/watch.json" lastIncident.outcome) == alerted ]] || fail "S7 tick4 should be alerted"
[[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S7 expected 1 alert on tick4"
# Ticks 5-6: no more restarts, no duplicate alerts!
restarts_after_4="$(grep -c 'docker compose restart' "$DL")"
tick; tick
[[ $(grep -c 'docker compose restart' "$DL") == "$restarts_after_4" ]] || fail "S7 restarted past WATCH_MAX_ATTEMPTS"
[[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S7 sent duplicate alert"
# Server returns -> ONE recovery notice (priority 3)
rm -f "$W/recover.fail"
echo leader >"$W/ready.mode"
tick
[[ $(jget "$D/outbox/watch.json" state) == healthy ]] || fail "S7 back up state"
[[ $(jget "$D/outbox/watch.json" lastIncident.outcome) == recovered_externally ]] || fail "S7 outcome"
[[ $(grep -c '"watch_recovered"' "$W/hook.log") == 1 ]] || fail "S7 expected 1 recovery notice"
# Next healthy tick does NOT resend recovery notice
tick
[[ $(grep -c '"watch_recovered"' "$W/hook.log") == 1 ]] || fail "S7 duplicate recovery notice"

# Daily cap (2 restarts already used today out of WATCH_MAX_DAILY=3): new outage gets only 1 more restart, then alerts!
echo 502 >"$W/ready.mode"
touch "$W/recover.fail"
restarts_before="$(grep -c 'docker compose restart' "$DL")"
tick; tick; tick
[[ $(grep -c 'docker compose restart' "$DL") == $((restarts_before + 1)) ]] || fail "S7 daily cap should allow 3rd restart"
[[ $(grep -c '"watch_down"' "$W/hook.log") == 2 ]] || fail "S7 daily cap should alert immediately once daily cap hit"
echo "ok: S7 recovery cap, dedupe, daily cap, and back-up notice"

# ==============================================================================
# Scenario 8: Local ntfy cache reuse, docker exec fallback, zero secret leakage, WATCH_NTFY=off
# ==============================================================================
reset_state
set_bluegreen blue
s8_tok="$(printf '%s_%s%s' 'tk' '9988776655443322' '1100abcdefghj')"
s8_top="test_topic_exec_42"
echo "112233445566aabb" >"$W/ntfy.cid"
echo "127.0.0.1" >"$W/ntfy.ip"
echo "$s8_top" >"$W/ntfy.topic"
echo "$s8_tok" >"$W/ntfy.token"
# Point WATCH_NTFY_PORT at a closed port (1) so direct HTTP fails and forces docker exec fallback!
write_conf "WATCH_NTFY_PORT=1
WATCH_MAX_ATTEMPTS=0"
tick
# Second healthy tick with same cid must NOT re-exec ntfy user list / token list
: >"$DL"
tick
hasnt "$DL" "ntfy user list"
hasnt "$DL" "ntfy token list"

# Outage -> direct HTTP fails -> falls back to docker exec -i -e NTFY_TOKEN -e NTFY_TOPIC
echo 502 >"$W/ready.mode"
tick; tick; tick
has "$W/exec-ntfy.log" "EXEC_NTFY topic_ok=yes token_ok=yes"
# Zero secret leakage in outbox/, deployer.log, watch-evidence.log, or docker argv log!
for secret in "$s8_tok" "$s8_top"; do
  ! grep -rqF -- "$secret" "$D/outbox" "$D/deployer.log" "$D/state/watch-evidence.log" "$DL" || fail "S8 secret leaked: $secret"
done

# WATCH_NTFY=off removes cached ntfy file and reports alertChannel=none
echo leader >"$W/ready.mode"
write_conf "WATCH_NTFY=off"
tick
[[ ! -e $D/state/watch-ntfy ]] || fail "S8 WATCH_NTFY=off did not remove watch-ntfy"
[[ $(jget "$D/outbox/watch.json" alertChannel) == none ]] || fail "S8 alertChannel should be none"
echo "ok: S8 local ntfy cache, exec fallback, zero secret leakage, WATCH_NTFY=off"

# ==============================================================================
# Scenario 9: HEARTBEAT_URL healthy-only ping (secret-free outbox/logs)
# ==============================================================================
reset_state
set_bluegreen blue
HB_URL="http://127.0.0.1:$PORT/heartbeat"
write_conf "HEARTBEAT_URL='$HB_URL'"
tick
[[ $(jget "$D/outbox/watch.json" heartbeatConfigured) == true ]] || fail "S9 heartbeatConfigured"
[[ $(grep -c . "$W/heartbeat.log") == 1 ]] || fail "S9 healthy tick did not ping heartbeat"
! grep -rqF -- "$HB_URL" "$D/outbox" "$D/deployer.log" || fail "S9 HEARTBEAT_URL leaked"
echo 502 >"$W/ready.mode"
tick
[[ $(grep -c . "$W/heartbeat.log") == 1 ]] || fail "S9 down tick must NOT ping heartbeat"
echo "ok: S9 HEARTBEAT_URL healthy-only ping"

# ==============================================================================
# Scenario 10: --self-check validation + evidence rotation & 512 KiB ceiling
# ==============================================================================
reset_state
set_bluegreen blue
write_conf "WATCH_ENABLED=1
WATCH_DOWN_TICKS=3
WATCH_RECOVERY_WAIT_SECONDS=45
WATCH_MAX_ATTEMPTS=2
WATCH_MAX_DAILY=3
WATCH_DEPLOY_STUCK_SECONDS=2700
WATCH_NOTIFY_ON_RECOVERY=0
WATCH_NTFY=auto
NTFY_ALERT_URL='http://127.0.0.1:$PORT'
NTFY_ALERT_TOPIC='valid_topic-1'
NTFY_ALERT_TOKEN='tk_testtoken123'
HEARTBEAT_URL='http://127.0.0.1:$PORT/heartbeat'"
tick --self-check

for bad in \
  "WATCH_ENABLED=2" \
  "WATCH_DOWN_TICKS=0" \
  "WATCH_DOWN_TICKS=31" \
  "WATCH_RECOVERY_WAIT_SECONDS=4" \
  "WATCH_RECOVERY_WAIT_SECONDS=301" \
  "WATCH_MAX_ATTEMPTS=11" \
  "WATCH_MAX_DAILY=51" \
  "WATCH_DEPLOY_STUCK_SECONDS=59" \
  "WATCH_CMD_TIMEOUT_SECONDS=0" \
  "WATCH_CMD_TIMEOUT_SECONDS=601" \
  "WATCH_NOTIFY_ON_RECOVERY=yes" \
  "WATCH_NTFY=maybe" \
  "NTFY_ALERT_URL='ftp://example.com/topic'" \
  "NTFY_ALERT_URL='https://ntfy.example.com'" \
  "NTFY_ALERT_TOPIC='bad/topic'" \
  "HEARTBEAT_URL='not-a-url'"; do
  write_conf "$bad"
  if WATCH_WORLD="$W" BOSSMAN_DEPLOYER="$D" "$HD" --self-check >"$T/selfcheck.out" 2>&1; then
    fail "S10 --self-check accepted invalid setting: $bad"
  fi
  [[ -s $T/selfcheck.out ]] || fail "S10 --self-check failed without message: $bad"
done

# Evidence rotation & hard size ceiling (< 512 KiB across 2 files)
write_conf ""
echo 502 >"$W/ready.mode"
echo false >"$W/run.server-blue"
tick; tick; tick # outage 1 -> writes watch-evidence.log
[[ -f $D/state/watch-evidence.log ]] || fail "S10 outage 1 evidence missing"
echo 502 >"$W/ready.mode"
echo false >"$W/run.server-blue"
tick; tick; tick # outage 2 -> rotates to watch-evidence.prev.log
[[ -f $D/state/watch-evidence.log && -f $D/state/watch-evidence.prev.log ]] || fail "S10 evidence rotation missing"
s1="$(stat -c %s "$D/state/watch-evidence.log")"
s2="$(stat -c %s "$D/state/watch-evidence.prev.log")"
((s1 <= 262144 && s2 <= 262144 && s1 + s2 < 524288)) || fail "S10 evidence exceeds 512 KiB ceiling ($s1 + $s2)"
[[ $(stat -c %a "$D/state/watch-evidence.log") == 600 && $(stat -c %a "$D/state/watch-evidence.prev.log") == 600 ]] || fail "S10 evidence mode not 600"
echo "ok: S10 --self-check validation + evidence rotation & 512 KiB ceiling"

# ==============================================================================
# Scenario 11: Hung docker compose restart times out cleanly and alerts immediately
# ==============================================================================
reset_state
set_bluegreen blue
write_conf "WEBHOOK_URL='http://127.0.0.1:$PORT/hook'
WATCH_CMD_TIMEOUT_SECONDS=2
WATCH_MAX_ATTEMPTS=2"
echo true >"$W/run.server-blue"; echo "" >"$W/role.server-blue"; echo 502 >"$W/ready.mode"
touch "$W/restart.hang"
tick; tick
t_start=$SECONDS
tick
t_elapsed=$((SECONDS - t_start))
((t_elapsed < 15)) || fail "S11 hung restart did not time out promptly (${t_elapsed}s)"
[[ $(jget "$D/outbox/watch.json" state) == down ]] || fail "S11 state should be down"
[[ $(jget "$D/outbox/watch.json" lastIncident.cause) == server_unresponsive_timeout ]] || fail "S11 cause: $(cat "$D/outbox/watch.json")"
[[ $(jget "$D/outbox/watch.json" lastIncident.outcome) == alerted ]] || fail "S11 outcome"
[[ $(jget "$D/outbox/watch.json" lastIncident.paged) == true ]] || fail "S11 paged"
has "$W/hook.log" "recovery timed out"
# Next tick must not hang or resend alert
t_start=$SECONDS
tick
((SECONDS - t_start < 10)) || fail "S11 follow-up tick hung"
[[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S11 duplicate alert"
echo "ok: S11 hung docker compose restart times out and alerts"

# ==============================================================================
# Scenario 12: Failed alert delivery is NOT marked sent; retries until a channel succeeds once
# ==============================================================================
reset_state
set_bluegreen blue
write_conf "WEBHOOK_URL='http://127.0.0.1:$PORT/hook'
WATCH_MAX_ATTEMPTS=1"
echo 502 >"$W/ready.mode"
touch "$W/recover.fail" "$W/hook.fail"
# Ticks 1-2 degraded; Tick 3 recovery fails -> webhook fails -> outcome=alert_failed, paged=false, alertUndelivered=true
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" state) == down ]] || fail "S12 tick3 state"
[[ $(jget "$D/outbox/watch.json" lastIncident.outcome) == alert_failed ]] || fail "S12 tick3 outcome: $(cat "$D/outbox/watch.json")"
[[ $(jget "$D/outbox/watch.json" lastIncident.paged) == false ]] || fail "S12 tick3 should NOT mark paged=true"
[[ $(jget "$D/outbox/watch.json" lastIncident.alertUndelivered) == true ]] || fail "S12 tick3 alertUndelivered"
[[ ! -s $W/hook.log ]] || fail "S12 hook should have failed"
# Tick 4 with webhook still failing -> retries without restarting again, still alert_failed
restarts_after_3="$(grep -c 'docker compose restart' "$DL")"
tick
[[ $(grep -c 'docker compose restart' "$DL") == "$restarts_after_3" ]] || fail "S12 should not restart while retrying alert"
[[ $(jget "$D/outbox/watch.json" lastIncident.outcome) == alert_failed ]] || fail "S12 tick4 still alert_failed"
# Webhook recovers -> Tick 5 delivers alert ONCE and marks paged=true, alertUndelivered=false
rm -f "$W/hook.fail"
tick
[[ $(jget "$D/outbox/watch.json" lastIncident.outcome) == alerted ]] || fail "S12 tick5 outcome"
[[ $(jget "$D/outbox/watch.json" lastIncident.paged) == true ]] || fail "S12 tick5 paged"
[[ $(jget "$D/outbox/watch.json" lastIncident.alertUndelivered) == false ]] || fail "S12 tick5 alertUndelivered"
[[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S12 expected exactly 1 alert after retry"
# Tick 6 -> stays quiet (no duplicate)
tick
[[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S12 sent duplicate after successful retry"

# Stuck-deploy alert retry when channel fails then recovers
reset_state
set_bluegreen blue
write_conf "WEBHOOK_URL='http://127.0.0.1:$PORT/hook'
WATCH_DEPLOY_STUCK_SECONDS=60"
echo 502 >"$W/ready.mode"
touch "$W/hook.fail"
rm -f "$T/lock.ready" "$T/lock.release"
mkfifo "$T/lock.release"
(exec 9>"$D/lock"; flock 9; : >"$T/lock.ready"; read -r _ <"$T/lock.release" || true) & lock_pid=$!
lock_deadline=$((SECONDS + 10))
while [[ ! -f $T/lock.ready ]]; do ((SECONDS < lock_deadline)) || fail "S12 lock holder"; sleep 0.05; done
old_ts="$(date -u -d '10 minutes ago' +%Y-%m-%dT%H:%M:%SZ)"
printf '{"id":"dep-stuck-retry","target":"server","result":"running","started":"%s","to_commit":"%s"}\n' "$old_ts" "$(printf 'b%.0s' $(seq 1 40))" >"$D/outbox/status.json"
tick
[[ $(jget "$D/outbox/watch.json" lastIncident.outcome) == alert_failed ]] || fail "S12 stuck alert_failed"
[[ $(jget "$D/outbox/watch.json" lastIncident.paged) == false ]] || fail "S12 stuck paged=false"
rm -f "$W/hook.fail"
tick; tick
[[ $(grep -c '"watch_deploy_stuck"' "$W/hook.log") == 1 ]] || fail "S12 expected 1 stuck-deploy alert after retry"
[[ $(jget "$D/outbox/watch.json" lastIncident.paged) == true ]] || fail "S12 stuck paged=true after retry"
printf 'go\n' >"$T/lock.release"; wait "$lock_pid" || true; lock_pid=""; rm -f "$T/lock.release" "$T/lock.ready"
echo "ok: S12 failed alert delivery retries until a channel succeeds once"

# ==============================================================================
# Scenario 13: Rotated local ntfy token refreshed automatically on send failure
# ==============================================================================
reset_state
set_bluegreen blue
old_tok="$(printf '%s_%s%s' 'tk' '1111111111111111' 'aaaaaaaaaaaaa')"
new_tok="$(printf '%s_%s%s' 'tk' '2222222222222222' 'bbbbbbbbbbbbb')"
s13_top="bossman_rotate_topic"
echo "deadbeef11223344" >"$W/ntfy.cid"
echo "127.0.0.1" >"$W/ntfy.ip"
echo "$s13_top" >"$W/ntfy.topic"
echo "$old_tok" >"$W/ntfy.token"
write_conf "WATCH_MAX_ATTEMPTS=0"
tick
has "$D/state/watch-ntfy" "$old_tok"
# Rotate token in ntfy WITHOUT changing container ID, and require the new token on stub HTTP
echo "$new_tok" >"$W/ntfy.token"
echo "$new_tok" >"$W/ntfy.require_token"
echo 502 >"$W/ready.mode"
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" lastIncident.paged) == true ]] || fail "S13 rotated token alert did not succeed"
has "$W/ntfy.log" "\"auth\":\"Bearer $new_tok\""
has "$D/state/watch-ntfy" "$new_tok"
echo "ok: S13 rotated local ntfy token refreshed on send failure"

# ==============================================================================
# Scenario 14: Maintenance pause (--pause-watch/--resume-watch), deploy.sh marker, stale status.json
# ==============================================================================
reset_state
set_bluegreen blue
write_conf "WEBHOOK_URL='http://127.0.0.1:$PORT/hook'"
echo false >"$W/run.server-blue"; echo 502 >"$W/ready.mode"
tick --pause-watch 30
[[ -f $D/state/watch-maintenance && $(stat -c %a "$D/state/watch-maintenance") == 600 ]] || fail "S14 pause file missing or wrong mode"
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" state) == paused ]] || fail "S14 state should be paused: $(cat "$D/outbox/watch.json")"
[[ $(jget "$D/outbox/watch.json" pausedUntil) != null ]] || fail "S14 pausedUntil should be set"
hasnt "$DL" "compose up"
[[ ! -s $W/hook.log ]] || fail "S14 alerted during maintenance pause"
tick --resume-watch
[[ ! -e $D/state/watch-maintenance ]] || fail "S14 resume did not remove pause file"
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" state) == healthy ]] || fail "S14 did not recover after resume"

# By-hand deploy.sh PID-bound marker: live PID pauses, dead PID is cleaned up and watch recovers
reset_state
set_single
write_conf ""
echo false >"$W/run.server"; echo 502 >"$W/ready.mode"
(umask 077; printf 'pid=%s\nuntil=%s\nreason=deploy.sh\n' "$$" "$(($(date -u +%s) + 300))" >"$D/state/watch-maintenance.deploy"; chmod 600 "$D/state/watch-maintenance.deploy")
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" state) == paused ]] || fail "S14 deploy.sh live PID did not pause"
hasnt "$DL" "compose up"
# Replace with a dead PID -> watch cleans up stale marker and recovers!
(umask 077; printf 'pid=999999\nuntil=%s\nreason=deploy.sh\n' "$(($(date -u +%s) + 300))" >"$D/state/watch-maintenance.deploy"; chmod 600 "$D/state/watch-maintenance.deploy")
tick; tick; tick
[[ ! -e $D/state/watch-maintenance.deploy ]] || fail "S14 stale dead-PID marker was not cleaned up"
[[ $(jget "$D/outbox/watch.json" state) == healthy ]] || fail "S14 did not recover after dead-PID marker cleared"

# Stale status.json (running, 10m old) with NO $D/lock held (crashed deployer) does NOT silence watchman
reset_state
set_bluegreen blue
write_conf ""
old_ts="$(date -u -d '10 minutes ago' +%Y-%m-%dT%H:%M:%SZ)"
printf '{"id":"crashed-dep","target":"server","result":"running","started":"%s","to_commit":"%s"}\n' "$old_ts" "$(printf 'b%.0s' $(seq 1 40))" >"$D/outbox/status.json"
echo false >"$W/run.server-blue"; echo 502 >"$W/ready.mode"
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" state) == healthy ]] || fail "S14 stale unlocked status.json suppressed watchman"
echo "ok: S14 maintenance pause, deploy.sh marker, and stale status.json handling"

# ==============================================================================
# Scenario 15: Post-page recovery when transient Docker/db/split-brain clears
# ==============================================================================
# 15a: Docker unresponsive on threshold tick -> pages once; stays quiet on tick 4; Docker recovers on tick 5 -> starts exited server & sends back-up notice
reset_state
set_bluegreen blue
write_conf "WEBHOOK_URL='http://127.0.0.1:$PORT/hook'
WATCH_NOTIFY_ON_RECOVERY=0"
echo false >"$W/run.server-blue"; echo 1 >"$W/exit.server-blue"; echo 502 >"$W/ready.mode"
touch "$W/docker.stuck"
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" state) == down ]] || fail "S15a tick3 state"
[[ $(jget "$D/outbox/watch.json" lastIncident.cause) == docker_unresponsive ]] || fail "S15a tick3 cause"
[[ $(jget "$D/outbox/watch.json" lastIncident.paged) == true ]] || fail "S15a tick3 paged"
[[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S15a tick3 expected 1 down alert"
hasnt "$DL" "compose up"
# Tick 4: Docker still stuck -> must NOT send duplicate down alert
tick
[[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S15a tick4 sent duplicate alert"
hasnt "$DL" "compose up"
# Tick 5: Docker answers again while server-blue is still exited -> starts server-blue, recovers, sends back-up notice
rm -f "$W/docker.stuck"
tick
[[ $(jget "$D/outbox/watch.json" state) == healthy ]] || fail "S15a tick5 did not recover: $(cat "$D/outbox/watch.json")"
[[ $(jget "$D/outbox/watch.json" lastIncident.cause) == server_exited ]] || fail "S15a tick5 cause"
[[ $(jget "$D/outbox/watch.json" lastIncident.action) == start_server ]] || fail "S15a tick5 action"
[[ $(jget "$D/outbox/watch.json" lastIncident.outcome) == recovered ]] || fail "S15a tick5 outcome"
[[ $(jget "$D/outbox/watch.json" lastIncident.paged) == true ]] || fail "S15a tick5 paged should stay true"
has "$DL" "docker compose up -d --no-deps server-blue"
[[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S15a expected 1 down alert total"
[[ $(grep -c '"watch_recovered"' "$W/hook.log") == 1 ]] || fail "S15a expected 1 back-up notice after paged recovery"

# 15b: db unhealthy on threshold tick -> pages once; db recovers on later tick while server-blue is exited -> starts server-blue & sends back-up notice
reset_state
set_bluegreen blue
write_conf "WEBHOOK_URL='http://127.0.0.1:$PORT/hook'
WATCH_NOTIFY_ON_RECOVERY=0"
echo false >"$W/run.db"; echo unhealthy >"$W/health.db"
echo false >"$W/run.server-blue"; echo 502 >"$W/ready.mode"
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" lastIncident.cause) == db_unhealthy ]] || fail "S15b tick3 cause"
[[ $(jget "$D/outbox/watch.json" lastIncident.paged) == true ]] || fail "S15b tick3 paged"
[[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S15b tick3 expected 1 alert"
hasnt "$DL" "compose up"
# Tick 4: db still unhealthy -> no duplicate alert
tick
[[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S15b tick4 duplicate alert"
# Tick 5: db recovers -> starts server-blue and sends back-up notice
echo true >"$W/run.db"; echo healthy >"$W/health.db"
tick
[[ $(jget "$D/outbox/watch.json" state) == healthy ]] || fail "S15b tick5 did not recover: $(cat "$D/outbox/watch.json")"
[[ $(jget "$D/outbox/watch.json" lastIncident.outcome) == recovered ]] || fail "S15b tick5 outcome"
[[ $(jget "$D/outbox/watch.json" lastIncident.paged) == true ]] || fail "S15b tick5 paged"
has "$DL" "docker compose up -d --no-deps server-blue"
[[ $(grep -c '"watch_recovered"' "$W/hook.log") == 1 ]] || fail "S15b expected 1 back-up notice"

# 15c: a missing proxy include on the threshold tick -> pages once and touches nothing; once it is back -> recovers & sends back-up notice
reset_state
set_bluegreen green
write_conf "WEBHOOK_URL='http://127.0.0.1:$PORT/hook'"
rm -f "$D/proxy/active.caddy"
echo false >"$W/run.server-blue"; echo "" >"$W/role.server-blue"
echo true >"$W/run.server-green"; echo standby >"$W/role.server-green"; echo standby >"$W/ready.mode"
tick; tick; tick
[[ $(jget "$D/outbox/watch.json" lastIncident.cause) == proxy_include_missing ]] || fail "S15c tick3 cause"
[[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S15c tick3 expected 1 alert"
hasnt "$DL" "kill -USR2 1"
tick
[[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S15c tick4 duplicate alert"
hasnt "$DL" "kill -USR2 1"
set_bluegreen green
tick
[[ $(jget "$D/outbox/watch.json" state) == healthy ]] || fail "S15c tick5 did not recover: $(cat "$D/outbox/watch.json")"
[[ $(jget "$D/outbox/watch.json" lastIncident.outcome) == recovered ]] || fail "S15c tick5 outcome"
[[ $(jget "$D/outbox/watch.json" lastIncident.action) == promote_standby ]] || fail "S15c tick5 action"
has "$DL" "docker compose exec -T server-green sh -c kill -USR2 1"
[[ $(grep -c '"watch_recovered"' "$W/hook.log") == 1 ]] || fail "S15c expected 1 back-up notice"

# 15d: Docker recovers after paging, but server recovery fails -> respects WATCH_MAX_ATTEMPTS and never double-pages
reset_state
set_bluegreen blue
write_conf "WEBHOOK_URL='http://127.0.0.1:$PORT/hook'
WATCH_MAX_ATTEMPTS=2"
echo false >"$W/run.server-blue"; echo 502 >"$W/ready.mode"
touch "$W/docker.stuck" "$W/recover.fail"
tick; tick; tick
[[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S15d tick3 expected 1 alert"
rm -f "$W/docker.stuck"
tick; tick # attempts 1 & 2 both fail
[[ $(grep -c 'docker compose up -d --no-deps server-blue' "$DL") == 2 ]] || fail "S15d expected exactly 2 recovery attempts"
[[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S15d must not send a second down alert after recovery fails"
# Tick 6: budget exhausted -> no more attempts, no second alert
tick
[[ $(grep -c 'docker compose up -d --no-deps server-blue' "$DL") == 2 ]] || fail "S15d restarted past WATCH_MAX_ATTEMPTS"
[[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S15d tick6 sent duplicate alert"
echo "ok: S15 post-page recovery after transient Docker/db/split-brain clears"

# ==============================================================================
# Scenario 16: a moved-away copy is held on purpose (BOS-4711), blue/green and single server
# ==============================================================================
HELD_CONF="WEBHOOK_URL='http://127.0.0.1:$PORT/hook'
HEARTBEAT_URL='http://127.0.0.1:$PORT/heartbeat'"
hold_server() { # bluegreen|single
  reset_state
  if [[ $1 == single ]]; then
    set_single; echo held >"$W/role.server"
  else
    set_bluegreen blue; echo held >"$W/role.server-blue"
  fi
  echo held >"$W/ready.mode"
  write_conf "$HELD_CONF"
}
quiet() { # label: nothing was done to the host and nothing was sent
  [[ ! -s $W/hook.log ]] || fail "$1 sent a webhook: $(cat "$W/hook.log")"
  [[ ! -s $W/ntfy.log && ! -s $W/exec-ntfy.log ]] || fail "$1 sent an ntfy notice"
  [[ ! -s $W/heartbeat.log ]] || fail "$1 pinged the heartbeat"
  [[ ! -e $D/state/watch-evidence.log ]] || fail "$1 captured evidence"
  hasnt "$DL" "compose restart"
  hasnt "$DL" "kill -USR"
}
held_log_lines() { grep -cF "Watch: This copy was moved away and is held on purpose" "$D/deployer.log"; }

for mode in bluegreen single; do
  hold_server "$mode"
  tick; tick; tick; tick; tick
  [[ $(jget "$D/outbox/watch.json" state) == healthy ]] || fail "S16 $mode state: $(cat "$D/outbox/watch.json")"
  [[ $(jget "$D/outbox/watch.json" consecutiveFails) == 0 ]] || fail "S16 $mode counted a failure"
  [[ $(jget "$D/outbox/watch.json" downSince) == null ]] || fail "S16 $mode is shown as down"
  has "$D/outbox/watch.json" '"heldOnPurpose": "This copy was moved away and is held on purpose'
  [[ $(held_log_lines) == 1 ]] || fail "S16 $mode expected the hold to be logged once, got $(held_log_lines)"
  quiet "S16 $mode"
  hasnt "$DL" "compose up"

  # Mark cleared: the next tick watches normally again, from a fresh count.
  if [[ $mode == single ]]; then
    echo single >"$W/role.server"; echo single >"$W/ready.mode"
  else
    echo leader >"$W/role.server-blue"; echo leader >"$W/ready.mode"
  fi
  tick
  has "$D/deployer.log" "no longer held on purpose"
  hasnt "$D/outbox/watch.json" "heldOnPurpose"
  [[ $(grep -c . "$W/heartbeat.log") == 1 ]] || fail "S16 $mode healthy tick after clearing did not ping"
  echo 502 >"$W/ready.mode"
  tick
  [[ $(jget "$D/outbox/watch.json" consecutiveFails) == 1 ]] || fail "S16 $mode failure count after clearing"
done
echo "ok: S16 a held copy is left alone and watching resumes when the mark is cleared"

# ==============================================================================
# Scenario 17: standby with no real reason is still a failure
# ==============================================================================
ONE_TRY="$HELD_CONF
WATCH_MAX_ATTEMPTS=1"
for reason in standby held-null held-empty; do
  reset_state
  set_bluegreen blue
  write_conf "$ONE_TRY"
  echo standby >"$W/role.server-blue"; echo "$reason" >"$W/ready.mode"
  touch "$W/recover.fail"
  tick; tick; tick
  [[ $(jget "$D/outbox/watch.json" lastIncident.cause) == stuck_in_standby ]] || fail "S17 $reason cause: $(cat "$D/outbox/watch.json")"
  has "$DL" "docker compose exec -T server-blue sh -c kill -USR2 1"
  [[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S17 $reason expected 1 alert"
  [[ ! -s $W/heartbeat.log ]] || fail "S17 $reason pinged the heartbeat"
  hasnt "$D/outbox/watch.json" "heldOnPurpose"

  reset_state
  set_single
  write_conf "$ONE_TRY"
  echo standby >"$W/role.server"; echo "$reason" >"$W/ready.mode"
  touch "$W/recover.fail"
  tick; tick; tick
  has "$DL" "docker compose restart"
  [[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S17 single $reason expected 1 alert"
  [[ ! -s $W/heartbeat.log ]] || fail "S17 single $reason pinged the heartbeat"
  hasnt "$D/outbox/watch.json" "heldOnPurpose"
done
echo "ok: S17 standby without a reason still recovers and alerts"

# ==============================================================================
# Scenario 18: an open outage closes quietly when the copy turns out to be held
# ==============================================================================
reset_state
set_bluegreen blue
write_conf "$ONE_TRY"
echo false >"$W/run.server-blue"; echo 502 >"$W/ready.mode"
touch "$W/recover.fail"
tick; tick; tick
[[ $(grep -c '"watch_down"' "$W/hook.log") == 1 ]] || fail "S18 expected the outage to be alerted first"
rm -f "$W/recover.fail"
echo true >"$W/run.server-blue"; echo held >"$W/role.server-blue"; echo held >"$W/ready.mode"
tick; tick
hasnt "$W/hook.log" "watch_recovered"
[[ $(grep -c . "$W/hook.log") == 1 ]] || fail "S18 sent a second notice"
[[ ! -s $W/heartbeat.log ]] || fail "S18 pinged the heartbeat"
[[ $(jget "$D/outbox/watch.json" state) == healthy ]] || fail "S18 outage left open"
[[ $(jget "$D/outbox/watch.json" downSince) == null ]] || fail "S18 downSince left set"
echo "ok: S18 an open outage closes with no back-up notice"

# ==============================================================================
# Scenario 19: recovery that turns up a held copy goes quiet
# ==============================================================================
for mode in bluegreen single; do
  reset_state
  if [[ $mode == single ]]; then
    set_single; svc=server
  else
    set_bluegreen blue; svc=server-blue
  fi
  write_conf "$HELD_CONF"
  echo false >"$W/run.$svc"; echo 502 >"$W/ready.mode"
  touch "$W/boot.held"
  tick; tick; tick
  has "$DL" "docker compose up -d --no-deps $svc"
  [[ ! -s $W/hook.log && ! -s $W/heartbeat.log ]] || fail "S19 $mode sent something"
  has "$D/outbox/watch.json" '"heldOnPurpose"'
  [[ $(jget "$D/outbox/watch.json" state) == healthy ]] || fail "S19 $mode state: $(cat "$D/outbox/watch.json")"
  # Evidence was saved before the copy could say it was held; nothing new may follow.
  : >"$DL"; rm -f "$D/state/watch-evidence.log"
  tick; tick; tick
  hasnt "$DL" "compose up"
  quiet "S19 $mode later"
done

# Standby promotion is not tried on a held colour, even when the host port does not answer.
reset_state
set_bluegreen blue
write_conf "$HELD_CONF"
echo held >"$W/role.server-blue"; echo 502 >"$W/ready.mode"
tick; tick; tick
rm -f "$D/state/watch-evidence.log"
tick
quiet "S19 proxy down"
hasnt "$DL" "compose up"
has "$D/outbox/watch.json" '"heldOnPurpose"'
echo "ok: S19 recovery stops as soon as the copy says it is held"

# ==============================================================================
# Scenario 20: once held, a stopped proxy is no outage until the server stops saying so
# ==============================================================================
for mode in bluegreen single; do
  hold_server "$mode"
  tick
  echo 502 >"$W/ready.mode"; echo false >"$W/run.proxy"
  tick; tick; tick
  quiet "S20 $mode"
  hasnt "$DL" "compose up"
  [[ $(held_log_lines) == 1 ]] || fail "S20 $mode logged the hold more than once"
  # The server goes too: that is an outage like any other.
  if [[ $mode == single ]]; then
    echo false >"$W/run.server"; rm -f "$W/role.server"
  else
    echo false >"$W/run.server-blue"; rm -f "$W/role.server-blue"
  fi
  tick
  [[ $(jget "$D/outbox/watch.json" consecutiveFails) == 1 ]] || fail "S20 $mode did not count the failure"
  hasnt "$D/outbox/watch.json" "heldOnPurpose"
done
echo "ok: S20 a held copy with its proxy stopped stays quiet"

echo "PASS: all 20 host-deployer watchman scenarios passed"
