#!/usr/bin/env bash
# Container tests for the built images, run natively on each CPU architecture by CI's `images` job (BOS-971).
# Needs Docker and the images boss-man-runner:ci and boss-man-netguard:current (build them first).
#   scripts/image-tests.sh                 all tests
#   scripts/image-tests.sh canary fence    only the named ones: canary, hardened, sigusr1, fence, netguard, no-anthropic, updater (needs boss-man-updater:ci),
#                                          setup-keys (needs boss-man-updater:ci and boss-man-launcher:current)
# The no-Anthropic check is a normal one now that the Claude pack has landed (BOS-972). XFAIL_NO_ANTHROPIC=1
# still marks it as expected to fail, for trying an old image.
# Safe to run twice: it removes the containers and the network it makes, even when a test fails.
set -euo pipefail

RUNNER_IMAGE="${RUNNER_IMAGE:-boss-man-runner:ci}"
GUARD_IMAGE="${GUARD_IMAGE:-boss-man-netguard:current}"
XFAIL_NO_ANTHROPIC="${XFAIL_NO_ANTHROPIC:-0}"
ARCH="${ARCH:-}"
tag="bm-imgtest-$$"
net="$tag-net"
made=()
vols=()
tmpfiles=()

say() { echo "image-tests[$ARCH]: $*"; }
fail() { echo "image-tests[$ARCH]: FAIL: $*" >&2; exit 1; }
cleanup() {
  local c
  for c in "${made[@]}"; do docker rm -f -v "$c" >/dev/null 2>&1 || true; done
  for c in "${vols[@]}"; do docker volume rm "$c" >/dev/null 2>&1 || true; done
  for c in "${tmpfiles[@]}"; do rm -f "$c" >/dev/null 2>&1 || true; done
  docker network rm "$net" >/dev/null 2>&1 || true
}

# BOS-5032: pulls a short, names-only summary of every failing session/check out of canary-main.ts's JSON output.
# Without this, a failure after sessions.codex is cut off by CI log-line clipping and shows only "exit code 1".
canary_failure_summary() {
  node -e '
    const raw = process.argv[1] || "";
    const line = raw.split(/\r?\n/).find((l) => l.startsWith("{"));
    if (!line) process.exit(0);
    let r;
    try { r = JSON.parse(line); } catch { process.exit(0); }
    const parts = [];
    if (r.managedPolicies && !r.managedPolicies.ok) parts.push("managedPolicies: " + (r.managedPolicies.errors || []).join("; "));
    for (const [group, map] of [["sessions", r.sessions], ["fenceOff", r.fenceOff]]) {
      for (const [kind, res] of Object.entries(map || {})) {
        if (res && !res.ok) parts.push(group + "." + kind + ": " + res.detail + " [" + (res.report || []).join(" | ") + "]");
      }
    }
    if (r.addons && !r.addons.ok) parts.push("addons: " + (r.addons.failures || []).join("; "));
    if (parts.length) console.log(parts.join(" ; ").replace(/[\r\n%]/g, " ").slice(0, 1500));
  ' "$1" 2>/dev/null || true
}

# The same canary update-runner.sh gates a rebuild on: a session of each agent kind works with no network.
test_canary() {
  local out rc=0 summary=""
  out="$(docker run --rm --network none --cap-drop ALL --security-opt no-new-privileges:true "$RUNNER_IMAGE" node --disable-sigusr1 --import tsx src/canary-main.ts)" || rc=$?
  printf '%s\n' "$out"
  if ((rc != 0)); then
    summary="$(canary_failure_summary "$out")"
    if [[ -n "$summary" ]]; then
      echo "image-tests[$ARCH]: canary failure summary: $summary" >&2
      if [[ -n "${GITHUB_ACTIONS:-}" ]]; then echo "::error title=canary failed ($ARCH)::$summary"; fi
    fi
    return "$rc"
  fi
  say "canary ok"
}

# The Landlock fence, for real: the helper must confine a write to its folder on this architecture's kernel and
# syscall numbers. Uses the default Docker seccomp profile and no added privileges, as the live runner does.
test_fence() {
  local out
  out="$(docker run --rm --cap-drop ALL --security-opt no-new-privileges:true "$RUNNER_IMAGE" node --disable-sigusr1 --import tsx src/fence-probe-main.ts)" \
    || fail "the Landlock fence doesn't work in the runner image: $out"
  say "fence ok: $out"
}

# BOS-4628: watches a signalled Node process (real container or local process) and fails if SIGUSR1 opens
# Node's debugger ("Debugger listening") or stops the process. Node opens a debugger within milliseconds;
# default watch is 3 s (30 tenths), matching hardened's signal_opens.
# Arguments: <logs_fn> <alive_fn> [watch_tenths]
sigusr1_watch() {
  local logs_fn="$1" alive_fn="$2" watch="${3:-30}"
  local i=0 logs=""
  while ((i++ < watch)); do
    logs="$("$logs_fn")"
    if grep -q "Debugger listening" <<<"$logs"; then
      echo "SIGUSR1 opened Node's debugger:" >&2
      grep -m 3 "Debugger listening" <<<"$logs" >&2
      return 1
    fi
    if ! "$alive_fn"; then
      echo "SIGUSR1 stopped the process instead of keeping it running" >&2
      return 1
    fi
    sleep 0.1
  done
  logs="$("$logs_fn")"
  if grep -q "Debugger listening" <<<"$logs"; then
    echo "SIGUSR1 opened Node's debugger:" >&2
    grep -m 3 "Debugger listening" <<<"$logs" >&2
    return 1
  fi
  if ! "$alive_fn"; then
    echo "SIGUSR1 stopped the process instead of keeping it running" >&2
    return 1
  fi
  return 0
}

# BOS-4628: the runner's own Node process (started by the image's default CMD) ignores SIGUSR1 without
# opening a debugger and stays up, as one Node process (no tsx CLI wrapper).
test_sigusr1() {
  local tokfile c tries=0 ready="" logs="" pids_out="" line="" pid="" cmdline=""
  tokfile="$(mktemp)"
  tmpfiles+=("$tokfile")
  printf 'sigusr1-image-test-token\n' >"$tokfile"
  chmod 0644 "$tokfile"
  c="$tag-sigusr1"
  made+=("$c")
  docker run -d --init --name "$c" --network none --cap-drop ALL --security-opt no-new-privileges:true \
    --tmpfs /home/node/workspaces:uid=1000,gid=1000 \
    --tmpfs /home/node/runner-data:uid=1000,gid=1000 \
    --tmpfs /home/node/.claude:uid=1000,gid=1000 \
    --tmpfs /home/node/.local/share/opencode:uid=1000,gid=1000 \
    -v "$tokfile:/run/secrets/runner_token:ro" \
    -e BOSSMAN_RUNNER_TOKEN_FILE=/run/secrets/runner_token \
    -e BOSSMAN_URL=ws://127.0.0.1:1/api/runner/connect \
    "$RUNNER_IMAGE" >/dev/null
  while ((tries++ < 225)); do
    logs="$(docker logs "$c" 2>&1)"
    if grep -qF "[runner] connection error:" <<<"$logs"; then
      ready=1
      break
    fi
    [[ "$(docker inspect --format '{{.State.Running}}' "$c")" == true ]] || fail "the runner stopped before ready: $(tail -10 <<<"$logs")"
    sleep 0.2
  done
  [[ -n "$ready" ]] || fail "the runner did not reach its main loop within 45s: $(tail -10 <<<"$logs")"
  # Note for docker exec commands here: they can only use what the plain runner image has.
  # The plain runner image has no kill or ps (procps) unless add-ons are built, so use bash
  # builtins (e.g. `bash -c 'kill …'`) and /proc + coreutils (cat, tr) rather than external procps binaries.
  # Find every Node process running src/main.ts inside the container and signal it as uid 1000 (the same
  # user as an agent's command). Must be exactly one Node process (no tsx CLI wrapper) started with --disable-sigusr1.
  pids_out="$(docker exec "$c" bash -c '
    set -eu
    found=()
    for p in /proc/[0-9]*; do
      pid="${p#/proc/}"
      [ "$(cat "$p/comm" 2>/dev/null || true)" = node ] || continue
      cmd="$(tr "\0" " " < "$p/cmdline" 2>/dev/null || true)"
      case "$cmd" in *"src/main.ts"*) found+=("$pid");; esac
    done
    if ((${#found[@]})); then printf "%s\n" "${found[@]}"; fi
  ')" || fail "could not inspect runner processes inside $c"
  local -a pids=()
  while IFS= read -r line; do [[ -n "$line" ]] && pids+=("$line"); done <<<"$pids_out"
  ((${#pids[@]} == 1)) || fail "expected exactly 1 runner Node process (no tsx wrapper), found ${#pids[@]} (${pids[*]:-none})"
  pid="${pids[0]}"
  cmdline="$(docker exec "$c" bash -c 'tr "\0" " " < "/proc/$1/cmdline"' _ "$pid")" \
    || fail "could not read /proc/$pid/cmdline inside $c"
  case " $cmdline " in
    *" --disable-sigusr1 "*) ;;
    *) fail "runner pid $pid was not started with --disable-sigusr1: $cmdline" ;;
  esac
  docker exec "$c" bash -c 'kill -USR1 "$1"' _ "$pid" || fail "could not send SIGUSR1 to runner pid $pid"
  sigusr1_container_logs() { docker logs "$c" 2>&1; }
  sigusr1_container_alive() { [[ "$(docker inspect --format '{{.State.Running}}' "$c")" == true ]]; }
  sigusr1_watch sigusr1_container_logs sigusr1_container_alive 30 \
    || fail "runner SIGUSR1 check failed; logs:"$'\n'"$(docker logs "$c" 2>&1 | tail -15)"
  docker exec "$c" bash -c 'kill -0 "$1"' _ "$pid" || fail "runner pid $pid is no longer running after SIGUSR1"
  say "sigusr1 ok (runner pid $pid ignored SIGUSR1, no debugger opened, stayed up)"
}

ip_of() { docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1"; }
# Opens a TCP connection from inside the container $1 to $2:8080; prints "open" or "closed <code>".
dial() {
  docker exec "$1" node -e '
    const s = require("net").connect({ host: process.argv[1], port: 8080, timeout: 3000 });
    s.on("connect", () => { console.log("open"); process.exit(0); });
    s.on("error", (e) => { console.log("closed " + e.code); process.exit(1); });
    s.on("timeout", () => { console.log("closed timeout"); process.exit(1); });
  ' "$2" 2>&1 || true
}

# The network guard, for real: it shares a container's network namespace, opens one allowed address (private,
# like the server on the stack network) and must refuse another private address that was not allowed.
test_netguard() {
  docker network create "$net" >/dev/null
  local serve='require("http").createServer((q, r) => r.end("ok")).listen(8080)'
  local name
  for name in victim allowed denied; do
    made+=("$tag-$name")
  done
  docker run -d --name "$tag-victim" --network "$net" --entrypoint sleep "$RUNNER_IMAGE" 600 >/dev/null
  docker run -d --name "$tag-allowed" --network "$net" --entrypoint node "$RUNNER_IMAGE" -e "$serve" >/dev/null
  docker run -d --name "$tag-denied" --network "$net" --entrypoint node "$RUNNER_IMAGE" -e "$serve" >/dev/null
  local allowed denied
  allowed="$(ip_of "$tag-allowed")"
  denied="$(ip_of "$tag-denied")"
  [[ -n "$allowed" && -n "$denied" ]] || fail "test containers have no address on $net"
  sleep 2 # let both servers start listening

  # Before the guard: both are reachable, so a later refusal is the guard's doing.
  [[ "$(dial "$tag-victim" "$allowed")" == open ]] || fail "before the guard, the allowed address should be reachable"
  [[ "$(dial "$tag-victim" "$denied")" == open ]] || fail "before the guard, the other address should be reachable"

  made+=("$tag-guard")
  docker run -d --name "$tag-guard" --network "container:$tag-victim" --cap-drop ALL --cap-add NET_ADMIN \
    --security-opt no-new-privileges:true --read-only -e "NETGUARD_ALLOW=$allowed:8080" "$GUARD_IMAGE" >/dev/null
  local loaded="" tries=0
  while ((tries++ < 30)); do
    if docker exec "$tag-guard" nft list table inet bossman_netguard 2>/dev/null | grep -q "ip daddr $allowed tcp dport 8080 accept"; then loaded=1; break; fi
    [[ "$(docker inspect --format '{{.State.Running}}' "$tag-guard")" == true ]] || fail "the guard stopped: $(docker logs "$tag-guard" 2>&1 | tail -5)"
    sleep 1
  done
  [[ -n "$loaded" ]] || fail "the guard never loaded its full rules: $(docker logs "$tag-guard" 2>&1 | tail -5)"

  [[ "$(dial "$tag-victim" "$allowed")" == open ]] || fail "the allowed address must stay reachable behind the guard"
  local got
  got="$(dial "$tag-victim" "$denied")"
  [[ "$got" == closed* ]] || fail "a private address that was not allowed must be refused behind the guard, got: $got"
  say "netguard ok (allowed $allowed open; $denied: $got)"
}

# The published runner image must hold no Anthropic code (DR-050). Looks for the npm scope and Claude Code's
# files and command; any hit is listed. Expected to fail until the Claude pack ticket lands.
test_no_anthropic() {
  local hits
  hits="$(docker run --rm --entrypoint sh "$RUNNER_IMAGE" -c '
    find / -xdev \( -path /proc -o -path /sys \) -prune -o \
      ! -path /etc/claude-code \
      \( -type d -path "*/node_modules/@anthropic-ai" -o -name claude -o -name "claude-code*" -o -name "claude-agent-sdk*" \) -print 2>/dev/null | head -20
    test -z "${CLAUDE_CODE_EXECUTABLE:-}" || echo "env CLAUDE_CODE_EXECUTABLE=$CLAUDE_CODE_EXECUTABLE"
  ')"
  if [[ -n "$hits" ]]; then
    if [[ "$XFAIL_NO_ANTHROPIC" == 1 ]]; then
      say "no-anthropic: EXPECTED FAIL (Claude pack not landed yet); found:"
      printf '    %s\n' "${hits//$'\n'/$'\n'    }"
      return 0
    fi
    fail "the runner image holds Anthropic code:"$'\n'"$hits"
  fi
  if [[ "$XFAIL_NO_ANTHROPIC" == 1 ]]; then
    fail "no-anthropic passes now: the Claude pack has landed, so remove XFAIL_NO_ANTHROPIC from CI"
  fi
  say "no-anthropic ok"
}

# Agent programs start from files no command can read (BOS-4449, DR-098 section 9.1), for real on this architecture, as the
# runner's user (uid 1000) with every capability dropped, as a live runner runs:
#  1. the private Node, OpenCode's program and Codex's programs are root's, mode 0111: uid 1000 can't read, chmod, overwrite
#     or replace them, and can't rename any folder above them (Jane, finding A: /usr/local/lib/bossman is root's all the way up);
#  2. a program started from the private Node keeps its environment from another process of the same user, and from itself;
#  3. the Claude pack is a read-only mount in the runner: chmod and overwrite of its claude program are refused (EROFS);
#  4. the image says it is hardened (BOSSMAN_HARDENED_PROGRAMS=1), so the runner starts the programs this way and checks them.
test_hardened() {
  local out
  out="$(docker run --rm --network none --cap-drop ALL --security-opt no-new-privileges:true --entrypoint bash "$RUNNER_IMAGE" -c '
    set -u
    h=/usr/local/lib/bossman
    bad() { echo "BAD: $*"; }
    test "$(id -u)" = 1000 || bad "not uid 1000"
    test "${BOSSMAN_HARDENED_PROGRAMS:-}" = 1 || bad "BOSSMAN_HARDENED_PROGRAMS is not 1"
    t=$(case "$(dpkg --print-architecture)" in amd64) echo x86_64-unknown-linux-musl;; arm64) echo aarch64-unknown-linux-musl;; esac)
    files=("$h/node-private/node" "$h/sh-private/sh" "$h/opencode/lib/node_modules/opencode-ai/bin/opencode.exe")
    for f in "$h"/app/node_modules/.pnpm/@openai+codex@*-linux-*/node_modules/@openai/codex/vendor/"$t"/bin/*; do files+=("$f"); done
    test "${#files[@]}" -ge 5 || bad "expected the private Node, private sh, OpenCode and at least two Codex programs, found ${#files[@]}"
    # BOS-5032: OpenCode'\''s command wrapper is root-owned 0755 and runs on the execute-only shell above.
    wrap="$h/app/apps/runner/src/fence/strip-env-shell.sh"
    test "$(stat -c "%a %U %G" "$wrap")" = "755 root root" || bad "$wrap is $(stat -c "%a %U %G" "$wrap"), not 755 root root"
    test "$(head -n 1 "$wrap")" = "#!$h/sh-private/sh" || bad "$wrap shebang is $(head -n 1 "$wrap"), not #!$h/sh-private/sh"
    if chmod 0700 "$wrap" 2> /dev/null; then bad "$wrap mode could be changed"; fi
    if (: > "$wrap") 2> /dev/null; then bad "$wrap could be overwritten"; fi
    if mv "$wrap" "$wrap.x" 2> /dev/null; then bad "$wrap could be renamed"; fi
    # The link codex-acp is pointed at (CODEX_PATH): root-owned, and it leads to one of the execute-only Codex programs above.
    test "$(stat -c %U "$h/codex")" = root || bad "$h/codex is not root-owned"
    case "$(readlink -f "$h/codex")" in "$h"/app/node_modules/.pnpm/*/vendor/"$t"/bin/codex) ;; *) bad "$h/codex does not lead to Codex'"'"'s program for $t" ;; esac
    for f in "${files[@]}"; do
      test "$(stat -c "%a %U %G" "$f")" = "111 root root" || bad "$f is $(stat -c "%a %U %G" "$f"), not 111 root root"
      if cat "$f" > /dev/null 2>&1; then bad "$f can be read"; fi
      if chmod 0755 "$f" 2> /dev/null; then bad "$f mode could be changed"; fi
      if (: > "$f") 2> /dev/null; then bad "$f could be overwritten"; fi
      if mv "$f" "$f.x" 2> /dev/null; then bad "$f could be renamed"; fi
    done
    d="$(dirname "${files[2]}")"
    while [ "$d" != / ]; do
      test "$(stat -c %U "$d")" = root || bad "$d is not root-owned"
      if mv "$d" "$d.x" 2> /dev/null; then bad "$d could be renamed"; fi
      d="$(dirname "$d")"
    done
    for d in "$h" "$h/app" "$h/app/node_modules" "$h/node-private" "$h/sh-private" "$h/opencode"; do
      if mv "$d" "$d.x" 2> /dev/null; then bad "$d could be renamed"; fi
    done
    test -z "$(find "$h" -xdev ! -user root -print -quit)" || bad "a file under $h is not root-owned"
    test -z "$(find "$h" -xdev -writable -print -quit)" || bad "uid 1000 can write under $h"
    # 2: a program from the private Node, holding a dummy login, read by another process of the same user and by itself.
    FAKE_LOGIN=dummy "$h/node-private/node" -e "setTimeout(() => {}, 20000)" &
    p=$!
    # Wait until the forked shell has exec'"'"'d the program (its name becomes node), at most 10 s.
    for _ in $(seq 100); do grep -qx node "/proc/$p/comm" 2> /dev/null && break; sleep 0.1; done
    grep -qx node "/proc/$p/comm" || bad "the private Node program did not start"
    if tr "\0" "\n" < "/proc/$p/environ" 2> /dev/null | grep -q FAKE_LOGIN; then bad "the private Node program'\''s environment can be read"; fi
    if (exec < "/proc/$p/mem") 2> /dev/null; then bad "the private Node program'\''s memory can be opened"; fi
    kill "$p"
    self="$("$h/node-private/node" -e "try { require(\"fs\").readFileSync(\"/proc/self/environ\"); console.log(\"read\") } catch (e) { console.log(e.code) }")"
    test "$self" = EACCES || bad "the private Node program could read its own environment ($self)"
    # 2b (BOS-5032): the private sh keeps its environment and memory refused while strip-env-shell.sh unsets logins, and execs the real shell with them gone.
    FAKE_LOGIN=dummy "$h/sh-private/sh" -c "sleep 20; true" &
    p=$!
    for _ in $(seq 100); do grep -qx sh "/proc/$p/comm" 2> /dev/null && break; sleep 0.1; done
    grep -qx sh "/proc/$p/comm" || bad "the private sh did not start"
    if tr "\0" "\n" < "/proc/$p/environ" 2> /dev/null | grep -q FAKE_LOGIN; then bad "the private sh'\''s environment can be read"; fi
    if (exec < "/proc/$p/mem") 2> /dev/null; then bad "the private sh'\''s memory can be opened"; fi
    kill "$p" 2> /dev/null || true
    wait "$p" 2> /dev/null || true
    stripped="$(BOSSMAN_REAL_SHELL=/bin/bash BOSSMAN_STRIP_NAMES=FAKE_LOGIN FAKE_LOGIN=dummy "$wrap" -c '\''printf "%s:%s" "${FAKE_LOGIN:-gone}" "$SHELL"'\'')"
    test "$stripped" = "gone:/bin/bash" || bad "strip-env-shell.sh did not strip FAKE_LOGIN and exec /bin/bash (got: $stripped)"
    # 3: the private Node as the runner starts an adapter (--disable-sigusr1) opens no debugger on SIGUSR1 (the signal then
    # ends it, which is fine: no login leaves it). Node opens a debugger within milliseconds; the watch is 3 s. The control,
    # without the switch, must open one, so a probe that sees nothing proves something. Each Node is signalled only once it
    # has written its ready file: earlier, SIGUSR1 ends any Node. The canary checks the real adapters were started with the
    # switch (canary.ts runNodesWithSwitch). A debugger is seen by Node'\''s own "Debugger listening" line on its error output,
    # with --inspect-port=0 (any free port), as program-check.test.ts does: round 2 matched a port number and had it wrong.
    signal_opens() {
      local ready err p
      ready="$(mktemp)" && rm -f "$ready"
      err="$(mktemp)"
      "$h/node-private/node" --inspect-port=0 "$@" -e "require(\"fs\").writeFileSync(process.argv[1], \"\"); setTimeout(() => {}, 20000)" "$ready" 2> "$err" &
      p=$!
      for _ in $(seq 100); do test -e "$ready" && break; sleep 0.1; done
      test -e "$ready" || bad "the private Node did not start"
      kill -USR1 "$p"
      for _ in $(seq 30); do
        if grep -q "Debugger listening" "$err"; then
          kill "$p" 2> /dev/null; wait "$p" 2> /dev/null; rm -f "$ready" "$err"; return 0
        fi
        sleep 0.1
      done
      kill "$p" 2> /dev/null; wait "$p" 2> /dev/null; rm -f "$ready" "$err"; return 1
    }
    signal_opens || bad "no debugger seen in the private Node without --disable-sigusr1 (the control), so the probe proves nothing"
    if signal_opens --disable-sigusr1; then bad "SIGUSR1 opened a debugger in the private Node started with --disable-sigusr1"; fi
    echo checked "${#files[@]}" files
  ' 2>&1)" || fail "hardened check did not run: $out"
  [[ "$out" != *BAD:* ]] || fail "agent programs are not out of reach:"$'\n'"$out"
  local first="$out"
  # 4: the pack volume, filled once (as the installer would), then mounted read-only as the runner mounts it.
  local vol="$tag-pack"
  docker volume create "$vol" >/dev/null
  vols+=("$vol")
  out="$(docker run --rm --network none --entrypoint sh -v "$vol:/opt/bossman-claude" "$RUNNER_IMAGE" -c 'printf x > /opt/bossman-claude/claude.exe && chmod 0111 /opt/bossman-claude/claude.exe && echo filled' 2>&1)" || { docker volume rm "$vol" >/dev/null; fail "couldn't fill the test pack volume: $out"; }
  out="$(docker run --rm --network none --cap-drop ALL --entrypoint sh -v "$vol:/opt/bossman-claude:ro" "$RUNNER_IMAGE" -c '
    f=/opt/bossman-claude/claude.exe
    chmod 0755 "$f" 2>&1 | grep -q "Read-only file system" && echo chmod-erofs
    (: > "$f") 2>&1 | grep -q "Read-only file system" && echo write-erofs
    test "$(stat -c %a "$f")" = 111 && echo still-111' 2>&1)" || true # judged below, with the output in the FAIL line
  docker volume rm "$vol" >/dev/null
  [[ "$out" == *chmod-erofs*write-erofs*still-111* ]] || fail "the read-only pack mount allowed a change: $out"
  say "hardened ok ($(grep -o 'checked [0-9]* files' <<<"$first" || true); pack mount read-only: chmod and write refused with EROFS)"
  # The image's size and its largest layers, for the size before and after (Dougal): one file stored once, no duplicate layer.
  say "image size: $(docker image inspect --format '{{.Size}}' "$RUNNER_IMAGE") bytes; largest layers:"
  # sed reads to the end: a `head -8` here closes the pipe on sort, which under pipefail ends the script at random (141).
  docker history --no-trunc --format '{{.Size}}	{{.CreatedBy}}' "$RUNNER_IMAGE" | cut -c1-160 | sort -h -r | sed -n '1,8s/^/    /p'
}

# The updater image (BOS-1225, design section 10), for real on this architecture:
#  1. group 0 (a Docker Desktop socket gives it) can write nothing the image ships;
#  2. without its settings it refuses to start and names the first missing one;
#  3. with them, as uid 1000 with every capability dropped and a read-only root, it answers GET /status with the right key,
#     refuses a wrong key and a missing key (so the sigstore package and the compiled code are all in the image).
# Needs the image UPDATER_IMAGE (default boss-man-updater:ci). Not part of the default set: CI names it.
test_updater() {
  local img="${UPDATER_IMAGE:-boss-man-updater:ci}" bad out c keyfile
  bad="$(docker run --rm --entrypoint sh "$img" -c 'find /app /NOTICE /run/updater /state /usr/local/bin /usr/local/lib/node_modules ! -type l -group 0 -perm /g+w | head -10')"
  [[ -z "$bad" ]] || fail "group 0 could write files the updater image ships:"$'\n'"$bad"
  out="$(docker run --rm --user 1000:1000 --cap-drop ALL --read-only "$img" 2>&1)" && fail "the updater started with no settings"
  [[ "$out" == *UPDATER_REPO* ]] || fail "the updater's start-up message should name the first missing setting, got: $out"
  keyfile="$(mktemp)"
  local testkey
  testkey="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')" # a fresh throwaway value each run, 48 characters
  printf '%s\n' "$testkey" >"$keyfile"
  chmod 0644 "$keyfile"
  c="$tag-updater"
  made+=("$c")
  docker run -d --name "$c" --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges:true --read-only \
    --tmpfs /state:uid=1000,gid=1000 -v "$keyfile:/run/updater/key:ro" \
    -e UPDATER_REPO=acme/boss-man -e UPDATER_REGISTRY=ghcr.io/acme -e UPDATER_INSTALL_LABEL=boss-man.install=imgtest \
    -e UPDATER_CURRENT_VERSION=0.1.0 -e UPDATER_PACK_VOLUME=imgtest-pack -e UPDATER_NETWORK=imgtest_default -e UPDATER_NAME_PREFIX=imgtest-updater "$img" >/dev/null
  local tries=0 code=""
  while ((tries++ < 30)); do
    code="$(docker exec -e "TESTKEY=$testkey" "$c" node -e 'fetch("http://127.0.0.1:3106/status",{headers:{authorization:"Bearer "+process.env.TESTKEY}}).then(async r=>{console.log(r.status+" "+(await r.json()).stage)},()=>{console.log("down")})' 2>/dev/null || true)"
    [[ "$code" == "200 idle" ]] && break
    [[ "$(docker inspect --format '{{.State.Running}}' "$c")" == true ]] || fail "the updater stopped: $(docker logs "$c" 2>&1 | tail -5)"
    sleep 1
  done
  [[ "$code" == "200 idle" ]] || fail "GET /status with the right key should give 200 idle, got: $code. $(docker logs "$c" 2>&1 | tail -5)"
  code="$(docker exec "$c" node -e 'fetch("http://127.0.0.1:3106/status",{headers:{authorization:"Bearer wrong"}}).then(r=>console.log(r.status))')"
  [[ "$code" == 401 ]] || fail "a wrong key should be refused with 401, got: $code"
  code="$(docker exec "$c" node -e 'fetch("http://127.0.0.1:3106/status").then(r=>console.log(r.status))')"
  [[ "$code" == 401 ]] || fail "no key should be refused with 401, got: $code"
  rm -f "$keyfile"
  say "updater ok (group 0 writes nothing; settings are required; /status needs the key)"
}

# BOS-5125: TrueNAS starts the app with a plain `up -d`, which makes every container before setup runs, so the new updater-key volume
# takes the owner of the updater image's /run/updater. setup, run as the compose file runs it, must still write the key there.
test_setup_keys() {
  local launcher="${LAUNCHER_IMAGE:-boss-man-launcher:current}" updater="${UPDATER_IMAGE:-boss-man-updater:ci}"
  local key="$tag-key" cfg="$tag-config" db="$tag-db" c="$tag-key-holder" owner out
  vols+=("$key" "$cfg" "$db")
  made+=("$c")
  docker create --name "$c" -v "$key:/run/updater" "$updater" >/dev/null
  owner="$(docker run --rm --entrypoint stat -v "$key:/k" "$updater" -c %u:%g /k)"
  [[ "$owner" == 1000:1000 ]] || fail "setup-keys no longer reproduces a TrueNAS start: the new volume is owned by $owner, not 1000:1000"
  # The output holds the one-time setup code, so only its other lines are ever printed.
  out="$(docker run --rm --user 0:0 --network none --read-only --cap-drop ALL --cap-add CHOWN --security-opt no-new-privileges:true \
    -v "$cfg:/config" -v "$db:/db-secret" -v "$key:/updater-key" "$launcher" node dist/setup.js 2>&1)" ||
    fail "setup failed on a volume the updater image made first: $(grep -v 'setup code' <<<"$out" | tail -5)"
  grep -q '^Created updater key$' <<<"$out" || fail "setup did not say it made the updater key"
  docker run --rm --user 1000:1000 --cap-drop ALL --entrypoint sh -v "$key:/run/updater:ro" "$updater" -c 'cat /run/updater/key >/dev/null' ||
    fail "the updater's user cannot read the key setup made"
  owner="$(docker run --rm --entrypoint stat -v "$key:/k" "$updater" -c %u:%g /k)"
  [[ "$owner" == 1000:1000 ]] || fail "setup did not give the key folder back: it is owned by $owner"
  say "setup-keys ok (a TrueNAS-style start: setup writes the updater's key and the updater reads it)"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  ARCH="${ARCH:-$(docker version --format '{{.Server.Arch}}' 2>/dev/null || uname -m)}"
  trap cleanup EXIT
  tests=("$@")
  ((${#tests[@]})) || tests=(canary fence netguard no-anthropic)
  for t in "${tests[@]}"; do
    case "$t" in
      # BOS-4449 & BOS-4628: hardened and sigusr1 run with canary too, so CI's existing `canary` step proves
      # them on both architectures before sign-off and publish; `hardened` and `sigusr1` alone run just each.
      canary) test_canary; test_hardened; test_sigusr1 ;;
      hardened) test_hardened ;;
      sigusr1) test_sigusr1 ;;
      fence) test_fence ;;
      netguard) test_netguard ;;
      no-anthropic) test_no_anthropic ;;
      updater) test_updater ;;
      setup-keys) test_setup_keys ;;
      *) fail "unknown test $t (canary, hardened, sigusr1, fence, netguard, no-anthropic, updater, setup-keys)" ;;
    esac
  done
  say "all requested tests passed"
fi
