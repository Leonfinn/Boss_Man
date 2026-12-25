#!/usr/bin/env bash
# BOS-4139: the daily install test. Reads the install commands off the LIVE website, exactly as the page shows them, runs each one
# unchanged on a clean machine and checks that Boss Man answers /api/health. A page that shows no command, a command that stops
# part-way, or a server that never answers is a failure: this exits 1 and says why on a line starting "FAIL:" (also in result.json).
#
#   LIVE_INSTALL_SITE_URL=https://example.com scripts/live-install-test.sh
#
# THROWAWAY MACHINES ONLY. The page's text is run as it is, and between commands the script wipes every container, volume and image
# on the machine's Docker, so each command starts clean (and so the next one has the port free). It refuses to run unless
# GITHUB_ACTIONS=true or LIVE_INSTALL_THROWAWAY=yes (set that only on a machine or VM made for this and thrown away after).
#
# Settings (environment):
#   LIVE_INSTALL_SITE_URL         the site's https origin, no path (required)
#   LIVE_INSTALL_PAGES            guide pages to read, space separated, path under the origin (default guides/install-on-linux)
#   LIVE_INSTALL_OUT              where the output goes (default ./live-install-out): page copies, commands.json, one output log per
#                                 command, result.json. Keep this folder as the run's evidence.
#   LIVE_INSTALL_ATTEMPTS         tries per command when GitHub's anonymous API limit (60 an hour per address) answers (default 3)
#   LIVE_INSTALL_RETRY_SLEEP      seconds between those tries (default 90)
#   LIVE_INSTALL_QUOTA_WAIT_SECONDS  most this run waits, in all, for that limit to reset before a command that asks GitHub's API
#                                 (default 2700: the workflow's job limit is 60 minutes and the installs need the rest)
#   LIVE_INSTALL_RATE_LIMIT_URL   where GitHub says how much of the limit is left (default https://api.github.com/rate_limit)
#   LIVE_INSTALL_COMMAND_SECONDS  longest one command may run (default 1500)
#   LIVE_INSTALL_HEALTH_SECONDS   how long /api/health may take to answer after a command ended well (default 120)
#   LIVE_INSTALL_OUT_MAX_KB      the output folder's size ceiling (default 5120 = 5 MB); a bigger one fails the run, so growth is seen
#
# A command with no --host in it asks one question on a terminal (the page says so). It is run on a pseudo-terminal and answered with
# Enter, which is what a visitor does to listen on this machine only. Every other command is run as it is.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
site="${LIVE_INSTALL_SITE_URL:-}"
pages="${LIVE_INSTALL_PAGES:-guides/install-on-linux}"
out="${LIVE_INSTALL_OUT:-./live-install-out}"
attempts="${LIVE_INSTALL_ATTEMPTS:-3}"
retry_sleep="${LIVE_INSTALL_RETRY_SLEEP:-90}"
cmd_seconds="${LIVE_INSTALL_COMMAND_SECONDS:-1500}"
out_max_kb="${LIVE_INSTALL_OUT_MAX_KB:-5120}"
health_seconds="${LIVE_INSTALL_HEALTH_SECONDS:-120}"
quota_wait_left="${LIVE_INSTALL_QUOTA_WAIT_SECONDS:-2700}"
quota_url="${LIVE_INSTALL_RATE_LIMIT_URL:-https://api.github.com/rate_limit}"

if [ "${GITHUB_ACTIONS:-}" != true ] && [ "${LIVE_INSTALL_THROWAWAY:-}" != yes ]; then
  echo "live-install-test: refusing to run: it runs the website's commands and wipes Docker on this machine. Run it on a throwaway machine (GitHub Actions sets GITHUB_ACTIONS=true), or set LIVE_INSTALL_THROWAWAY=yes there." >&2
  exit 2
fi
site="${site%/}"
[[ "$site" =~ ^https?://[A-Za-z0-9.:_-]+$ ]] || { echo "live-install-test: LIVE_INSTALL_SITE_URL must be an origin like https://example.com (no path), got '${site}'." >&2; exit 2; }

echo "live-install-test: machine $(uname -m), site $site, pages $pages"
mkdir -p "$out/pages"
results="$out/results.jsonl"
: > "$results"
reason=""
fail() { reason="$1"; echo "FAIL: $reason"; }
finish() {
  local result=pass
  [ -z "$reason" ] || result=fail
  # The ceiling: a run's evidence must stay small, so a log that starts to grow is a visible failure, not a quiet cost.
  local kb
  kb="$(du -sk "$out" | cut -f1)"
  if [ "$kb" -gt "$out_max_kb" ] && [ -z "$reason" ]; then reason="the output folder is ${kb} KB, over its ${out_max_kb} KB ceiling (a command printed far more than usual)"; result=fail; echo "FAIL: $reason"; fi
  jq -n --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg site "$site" --arg pages "$pages" --arg result "$result" --arg reason "$reason" --argjson kb "$kb" \
    --slurpfile commands "$results" \
    '{at: $at, site: $site, pages: ($pages | split(" ")), result: $result, reason: (if $reason == "" then null else $reason end), outputKb: $kb, commands: $commands}' > "$out/result.json"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      echo "### Daily install test: ${result}"
      echo
      echo "Site: ${site} (${pages})"
      [ -z "$reason" ] || echo "Why it failed: ${reason}"
      echo
      jq -r '.commands[] | "- command \(.n): \(if .ok then "passed" else "FAILED" end), \(.seconds) s, \(.attempts) attempt(s), output: \(.log)"' "$out/result.json"
    } >> "$GITHUB_STEP_SUMMARY"
  fi
  echo "live-install-test: ${result}${reason:+: $reason}"
  [ "$result" = pass ]
  exit $?
}

# 1. The live pages, as a visitor's browser gets them.
page_files=()
for p in $pages; do
  f="$out/pages/$(printf '%s' "$p" | tr '/' '_').html"
  if ! curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors --max-time 60 -o "$f" "$site/$p"; then
    fail "could not read the live page $site/$p"
    finish
  fi
  page_files+=("$f")
done

# 2. The commands on them.
if ! node "$here/live-install-commands.mjs" "${page_files[@]}" > "$out/commands.json"; then fail "could not read the commands out of the pages"; finish; fi
count="$(jq 'length' "$out/commands.json")"
if [ "$count" -eq 0 ]; then
  fail "the live page shows no install command (no code box runs install-images.sh): $site/${pages// /, $site/}"
  finish
fi
echo "live-install-test: found $count install command(s) on the live page(s):"
jq -r '.[] | "  [\(.index)] \(.command)"' "$out/commands.json"

wipe_docker() {
  command -v docker >/dev/null 2>&1 || return 0
  docker ps -aq | xargs -r docker rm -f >/dev/null || true
  docker system prune -af --volumes || true
  # Docker 23 and newer: "system prune --volumes" leaves NAMED volumes alone, and the install's compose project uses six of them
  # (keys, database, config, backups), so a second command would run on the first one's leftovers. Remove every volume by name.
  docker volume ls -q | xargs -r docker volume rm -f >/dev/null || true
}

# GitHub-hosted machines share addresses, so the anonymous allowance (60 an hour) can be used up before this run starts, and it only
# comes back at the time GitHub names. Asking costs none of it. One install asks twice (the command, then install-images.sh); 5
# leaves a margin. An unreadable answer, or a reset beyond the budget, runs the command anyway and lets it fail as a visitor's would.
wait_for_github_quota() {
  local answer remaining reset wait
  answer="$(curl -fsS --max-time 20 "$quota_url" 2>/dev/null)" || return 0
  remaining="$(jq -r '.resources.core.remaining' <<<"$answer" 2>/dev/null)"
  reset="$(jq -r '.resources.core.reset' <<<"$answer" 2>/dev/null)"
  [[ "$remaining" =~ ^[0-9]+$ && "$reset" =~ ^[0-9]+$ ]] || return 0
  [ "$remaining" -lt 5 ] || return 0
  wait=$((reset - $(date +%s) + 5))
  [ "$wait" -gt 0 ] || wait=5
  if [ "$wait" -gt "$quota_wait_left" ]; then
    echo "=== GitHub allows this machine $remaining more anonymous requests and the reset is ${wait} s away, over the ${quota_wait_left} s left to wait; running the command anyway" | tee -a "$log"
    return 0
  fi
  echo "=== GitHub allows this machine $remaining more anonymous requests; waiting ${wait} s for the reset it names" | tee -a "$log"
  sleep "$wait"
  quota_wait_left=$((quota_wait_left - wait))
}

# 3. Run each one on a clean machine: nothing from an earlier command, no cached images.
n=0
while [ "$n" -lt "$count" ]; do
  n=$((n + 1))
  command_text="$(jq -r ".[$((n - 1))].command" "$out/commands.json")"
  script_file="$out/command-$n.sh"
  printf '%s\n' "$command_text" > "$script_file"
  log="$out/output-$n.log"
  : > "$log"
  ok=false
  tries=0
  started=$SECONDS
  while [ "$tries" -lt "$attempts" ]; do
    tries=$((tries + 1))
    wipe_docker >> "$log" 2>&1
    [[ "$command_text" != *"${quota_url%/rate_limit}"* ]] || wait_for_github_quota
    attempt_from="$(wc -c < "$log")"
    home="$(mktemp -d)"
    echo "=== command $n, attempt $tries: $command_text" | tee -a "$log"
    rc=0
    if [[ "$command_text" == *"--host"* || "$command_text" == *"--yes"* ]]; then
      env HOME="$home" timeout --kill-after=30 "$cmd_seconds" bash -o pipefail "$script_file" 2>&1 | tee -a "$log"
      rc="${PIPESTATUS[0]}"
    else
      # The one question the page describes: answered with Enter, on a pseudo-terminal, as a visitor at a keyboard would.
      printf '\n' | env HOME="$home" timeout --kill-after=30 "$cmd_seconds" script -qefc "bash -o pipefail '$script_file'" /dev/null 2>&1 | tee -a "$log"
      rc="${PIPESTATUS[1]}"
    fi
    health="not checked"
    if [ "$rc" -eq 0 ]; then
      # The command ended well; Boss Man must now answer on the address and port the install wrote down.
      envfile="$home/boss-man/images.env"
      bind="$(grep -s '^BOSSMAN_BIND=' "$envfile" | tail -n 1 | cut -d= -f2- || true)"
      port="$(grep -s '^BOSSMAN_HOST_PORT=' "$envfile" | tail -n 1 | cut -d= -f2- || true)"
      bind="${bind:-127.0.0.1}"; [ "$bind" != 0.0.0.0 ] || bind=127.0.0.1
      port="${port:-3100}"
      health="no answer at http://$bind:$port/api/health"
      deadline=$((SECONDS + health_seconds))
      body=""
      until body="$(curl -fsS --max-time 20 "http://$bind:$port/api/health")" && jq -e '.ok == true' <<<"$body" >/dev/null; do
        [ "$SECONDS" -lt "$deadline" ] || break
        sleep 3
      done
      if [ -n "${body:-}" ] && jq -e '.ok == true' <<<"$body" >/dev/null; then
        health="healthy"
        printf '%s\n' "$body" > "$out/health-$n.json"
      fi
      echo "=== command $n: install ended well; health: $health" | tee -a "$log"
      [ "$health" != healthy ] || ok=true
    else
      echo "=== command $n: the command stopped with exit code $rc" | tee -a "$log"
    fi
    # Docker's own picture of the stack, kept for whoever reads the failure.
    if [ "$ok" != true ] && [ -f "$home/boss-man/docker-compose.images.yml" ] && command -v docker >/dev/null 2>&1; then
      (cd "$home/boss-man" && docker compose --env-file images.env -f docker-compose.images.yml ps -a && docker compose --env-file images.env -f docker-compose.images.yml logs --tail 40) >> "$log" 2>&1 || true
    fi
    # The server and the launcher are made by the updater through Docker's API, not by compose, so compose does not list them.
    if [ "$ok" != true ] && command -v docker >/dev/null 2>&1; then
      {
        echo "=== every container on the machine"
        docker ps -a
        for c in $(docker ps -aq --filter label=com.bossman.install); do
          echo "=== last lines of $(docker inspect --format '{{.Name}}' "$c")"
          docker logs --tail 40 "$c" 2>&1
        done
      } >> "$log" 2>&1 || true
    fi
    wipe_docker >> "$log" 2>&1
    rm -rf "$home"
    [ "$ok" != true ] || break
    # Only GitHub's anonymous API limit is worth another try; any other failure is the finding, not a hiccup.
    # Read only this attempt's output: an earlier attempt's limit message must not excuse a real failure on a later one.
    if tail -c "+$((attempt_from + 1))" "$log" | grep -qiE 'rate limit|curl: \(22\).*(403|429)' && [ "$tries" -lt "$attempts" ]; then
      echo "=== command $n: GitHub's anonymous API limit answered; trying again in ${retry_sleep} s" | tee -a "$log"
      sleep "$retry_sleep"
      continue
    fi
    break
  done
  jq -n --argjson n "$n" --arg command "$command_text" --argjson ok "$ok" --argjson seconds "$((SECONDS - started))" --argjson attempts "$tries" --arg health "$health" --arg log "output-$n.log" \
    '{n: $n, command: $command, ok: $ok, seconds: $seconds, attempts: $attempts, health: $health, log: $log}' >> "$results"
  if [ "$ok" != true ]; then
    [ -n "$reason" ] || fail "command $n from the live page did not install a healthy Boss Man ($health; see $log)"
  fi
done
finish
