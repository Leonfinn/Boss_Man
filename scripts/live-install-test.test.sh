#!/usr/bin/env bash
# BOS-4139: tests for scripts/live-install-test.sh and scripts/live-install-commands.mjs, against a stand-in website (a small local
# server, scripts/live-install-test.fixture-server.mjs) and a fake docker that only records what it was asked. Nothing real is installed.
# SC2015: ok and bad only print and set a flag, so "test && ok || bad" cannot run both. SC2317: the cleanup runs from the EXIT trap.
# SC2016: the expected command text holds $( and $ on purpose: it must not expand.
# shellcheck disable=SC2015,SC2317,SC2016
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fail=1; }

for tool in node jq curl script; do
  # test-lines-ok: a presence probe; a missing tool prints its own "skip" line on the next statement
  command -v "$tool" >/dev/null 2>&1 || { echo "skip: no $tool"; exit 0; }
done

T="$(mktemp -d)"
server_pid=""
cleanup() {
  [ -z "$server_pid" ] || kill "$server_pid" || true
  rm -rf "$T"
}
trap cleanup EXIT

# 1. The extractor: what a visitor's Copy button copies, entities turned back into characters, and only boxes that run the script.
cat > "$T/page-a.html" <<'EOF'
<html><body>
<pre tabindex="0"><code>hostname -I</code></pre>
<pre tabindex="0" role="region"><code>curl -fsSL &quot;https://example.com/releases/$(curl -fsS &quot;https://api.example.com/r?per_page=1&quot; | grep &#39;&quot;tag_name&quot;&#39; | head -n 1)/install-images.sh&quot; | bash -s -- --host &quot;$(hostname -I | cut -d &#39; &#39; -f 1)&quot; &amp;&amp; echo done</code></pre>
</body></html>
EOF
got="$(node scripts/live-install-commands.mjs "$T/page-a.html")"
[ "$(jq 'length' <<<"$got")" = 1 ] && ok "the extractor keeps only the code box that runs install-images.sh" || bad "the extractor kept $(jq 'length' <<<"$got") boxes"
want='curl -fsSL "https://example.com/releases/$(curl -fsS "https://api.example.com/r?per_page=1" | grep '"'"'"tag_name"'"'"' | head -n 1)/install-images.sh" | bash -s -- --host "$(hostname -I | cut -d '"'"' '"'"' -f 1)" && echo done'
[ "$(jq -r '.[0].command' <<<"$got")" = "$want" ] && ok "the extracted command is the text the page shows, entities decoded, nothing rewritten" || bad "the extracted command differs: $(jq -r '.[0].command' <<<"$got")"

# 2. The stand-in website.
mkdir -p "$T/site/guides" "$T/bin" "$T/home"
cat > "$T/bin/docker" <<EOF
#!/usr/bin/env bash
echo "\$*" >> "$T/docker-calls.log"
# Two named volumes a real install leaves behind (Docker 23 and newer keep these through "system prune --volumes").
[ "\$1 \$2 \$3" != "volume ls -q" ] || printf 'boss-man_db-data\nboss-man_config\n'
EOF
chmod +x "$T/bin/docker"
node scripts/live-install-test.fixture-server.mjs "$T/site" "$T/port" &
server_pid=$!
for _ in $(seq 1 100); do [ -s "$T/port" ] && break; sleep 0.1; done
port=""; [ ! -s "$T/port" ] || port="$(cat "$T/port")"
[ -n "$port" ] || { bad "the stand-in website did not start"; exit 1; }
base="http://127.0.0.1:$port"

cat > "$T/site/install-images.sh" <<EOF
#!/usr/bin/env bash
[ ! -e "$T/site/fail-install" ] || { echo "the fake install fails"; exit 3; }
if [ -e "$T/site/rate-then-fail" ]; then
  if [ ! -e "$T/site/rate-seen" ]; then : > "$T/site/rate-seen"; echo "API rate limit exceeded"; exit 3; fi
  echo "a real failure on the second try"; exit 3
fi
if [ -e "$T/site/quota-reset" ] && [ "\$(date +%s)" -lt "\$(cat "$T/site/quota-reset")" ]; then
  echo "curl: (22) The requested URL returned error: 403"; exit 22
fi
host=""
while [ "\$#" -gt 0 ]; do case "\$1" in --host) host="\$2"; shift 2 ;; *) shift ;; esac; done
if [ -z "\$host" ]; then read -r host </dev/tty || host="(no terminal)"; echo "asked: answer=[\$host]"; else echo "given: host=[\$host]"; fi
mkdir -p "\$HOME/boss-man"
printf 'BOSSMAN_BIND=127.0.0.1\nBOSSMAN_HOST_PORT=$port\n' > "\$HOME/boss-man/images.env"
echo "Boss Man is running."
EOF

# Runs the script against the stand-in; the first argument names the output folder.
run() {
  local name="$1"; shift
  env PATH="$T/bin:$PATH" LIVE_INSTALL_THROWAWAY=yes LIVE_INSTALL_SITE_URL="$base" LIVE_INSTALL_OUT="$T/$name" LIVE_INSTALL_RETRY_SLEEP=1 LIVE_INSTALL_HEALTH_SECONDS=3 LIVE_INSTALL_RATE_LIMIT_URL="$base/rate_limit" "$@" scripts/live-install-test.sh > "$T/$name.out" 2>&1
}

# 3. It refuses to run where it could wipe a real machine.
env -u GITHUB_ACTIONS -u LIVE_INSTALL_THROWAWAY PATH="$T/bin:$PATH" LIVE_INSTALL_SITE_URL="$base" LIVE_INSTALL_OUT="$T/refused" scripts/live-install-test.sh > "$T/refused.out" 2>&1
[ "$?" = 2 ] && grep -q "refusing to run" "$T/refused.out" && [ ! -e "$T/refused" ] && ok "it refuses to run without GITHUB_ACTIONS or LIVE_INSTALL_THROWAWAY, and makes nothing" || bad "it ran without a throwaway marker: $(cat "$T/refused.out")"

# 4. A page with no install command fails, and says so.
printf '<html><body><pre><code>sudo apt-get update</code></pre></body></html>' > "$T/site/guides/install-on-linux"
run nocommand
[ "$?" = 1 ] && [ "$(jq -r .result "$T/nocommand/result.json")" = fail ] && jq -r .reason "$T/nocommand/result.json" | grep -q "no install command" && ok "a page with no install command fails (exit 1, reason in result.json)" || bad "no-command page: $(cat "$T/nocommand.out")"

# 5. A page the site does not have fails.
rm -f "$T/site/guides/install-on-linux"
run nopage
[ "$?" = 1 ] && jq -r .reason "$T/nopage/result.json" | grep -q "could not read the live page" && ok "a page that cannot be read fails" || bad "missing page: $(cat "$T/nopage.out")"

# 6. The pasted commands run as shown (the one with a question on a terminal, and the one with --host) and the server answers.
cat > "$T/site/guides/install-on-linux" <<EOF
<html><body>
<pre><code>curl -fsSL &quot;$base/install-images.sh&quot; | bash</code></pre>
<pre><code>curl -fsSL &quot;$base/install-images.sh&quot; | bash -s -- --host &quot;\$(echo 127.0.0.1)&quot;</code></pre>
</body></html>
EOF
run pass
rc=$?
[ "$rc" = 0 ] && [ "$(jq -r .result "$T/pass/result.json")" = pass ] && [ "$(jq '[.commands[] | select(.ok)] | length' "$T/pass/result.json")" = 2 ] && ok "both commands pass: exit 0, two commands ok in result.json" || bad "passing page (exit $rc): $(cat "$T/pass.out")"
grep -q 'asked: answer=\[\]' "$T/pass/output-1.log" && ok "the command with no --host was asked its question on a terminal and answered with Enter" || bad "the question was not answered: $(cat "$T/pass/output-1.log")"
grep -q 'given: host=\[127.0.0.1\]' "$T/pass/output-2.log" && ok "the --host command ran as shown" || bad "the --host command did not run as shown: $(cat "$T/pass/output-2.log")"
[ "$(jq -r .ok "$T/pass/health-1.json")" = true ] && ok "the health answer is kept" || bad "no health answer kept"
grep -q "system prune -af --volumes" "$T/docker-calls.log" && ok "Docker is wiped before and after each command (fake docker saw prune)" || bad "no prune seen: $(cat "$T/docker-calls.log")"
grep -q "volume rm -f boss-man_db-data boss-man_config" "$T/docker-calls.log" && ok "named volumes are removed by name too (Docker 23+ keeps them through system prune)" || bad "no named-volume removal seen: $(cat "$T/docker-calls.log")"
# A trailing slash on the site address is accepted (a repository variable often has one).
run slash LIVE_INSTALL_SITE_URL="$base/" LIVE_INSTALL_OUT_MAX_KB=1
[ "$(jq -r .site "$T/slash/result.json")" = "$base" ] && ok "a trailing / on the site address is stripped, not refused" || bad "trailing slash: $(cat "$T/slash.out")"
# The command files are the page's text, byte for byte.
[ "$(cat "$T/pass/command-2.sh")" = "curl -fsSL \"$base/install-images.sh\" | bash -s -- --host \"\$(echo 127.0.0.1)\"" ] && ok "the command file is the page's text unchanged" || bad "command-2.sh differs: $(cat "$T/pass/command-2.sh")"

# 6b. The case that broke the website (BOS-4137): the release the command picks has no install-images.sh, so the download is a 404.
cat > "$T/site/guides/install-on-linux" <<EOF
<html><body>
<pre><code>curl -fsSL &quot;$base/no-such-release/install-images.sh&quot; | bash</code></pre>
</body></html>
EOF
run notfound
[ "$?" = 1 ] && grep -q "exit code 22" "$T/notfound/output-1.log" && jq -r .reason "$T/notfound/result.json" | grep -q "did not install a healthy Boss Man" && ok "a command whose download is a 404 fails the run (the BOS-4137 case)" || bad "404 case: $(cat "$T/notfound.out")"
cat > "$T/site/guides/install-on-linux" <<EOF
<html><body>
<pre><code>curl -fsSL &quot;$base/install-images.sh&quot; | bash</code></pre>
<pre><code>curl -fsSL &quot;$base/install-images.sh&quot; | bash -s -- --host &quot;\$(echo 127.0.0.1)&quot;</code></pre>
</body></html>
EOF

# 7. A command that stops part-way fails, with its output kept.
: > "$T/site/fail-install"
run stops
[ "$?" = 1 ] && grep -q "the fake install fails" "$T/stops/output-1.log" && jq -r .reason "$T/stops/result.json" | grep -q "did not install a healthy Boss Man" && ok "a command that stops fails the run and its output is kept" || bad "stopping command: $(cat "$T/stops.out")"
rm -f "$T/site/fail-install"

# 7b. GitHub's API limit on try 1 is retried; a real failure on try 2 is the finding and is not retried a third time.
: > "$T/site/rate-then-fail"
run ratelimit
[ "$?" = 1 ] && [ "$(jq -r '.commands[0].attempts' "$T/ratelimit/result.json")" = 2 ] && grep -q "a real failure on the second try" "$T/ratelimit/output-1.log" && ok "a rate limit is retried once, then a real failure stops the retries (only the current try's output is read)" || bad "rate-limit case: attempts $(jq -r '.commands[0].attempts' "$T/ratelimit/result.json"): $(cat "$T/ratelimit.out")"
rm -f "$T/site/rate-then-fail" "$T/site/rate-seen"

# 7b2. BOS-4825: the shared runner's allowance was used up before the run; 90 s retries cannot outlast an hourly window. The stand-in
# refuses like GitHub until the reset it names, so only a run that waits for that reset gets through, on its first try.
quota() { printf '{"resources":{"core":{"remaining":%s,"reset":%s}}}\n' "$1" "$2" > "$T/site/rate_limit"; }
reset=$(($(date +%s) + 3))
echo "$reset" > "$T/site/quota-reset"
quota 0 "$reset"
run waits && [ "$(jq '[.commands[] | select(.ok and .attempts == 1)] | length' "$T/waits/result.json")" = 2 ] && grep -q "waiting .* s for the reset it names" "$T/waits/output-1.log" && ok "a used-up GitHub allowance is waited out to the reset it names, and the commands then pass first time" || bad "used-up allowance: $(cat "$T/waits.out")"

reset=$(($(date +%s) + 3600))
echo "$reset" > "$T/site/quota-reset"
quota 0 "$reset"
run toofar LIVE_INSTALL_QUOTA_WAIT_SECONDS=1
[ "$?" = 1 ] && grep -q "over the 1 s left to wait" "$T/toofar/output-1.log" && grep -q "error: 403" "$T/toofar/output-1.log" && ok "a reset beyond the waiting budget is not waited for: the command runs and its refusal fails the run" || bad "reset too far: $(cat "$T/toofar.out")"
rm -f "$T/site/quota-reset"

quota 40 "$reset"
run plenty && ! grep -q "anonymous requests" "$T/plenty/output-1.log" && ok "an allowance with room left is not waited for" || bad "allowance with room: $(cat "$T/plenty.out")"
rm -f "$T/site/rate_limit"

# 7c. A failed command's log shows every container on the machine, not only compose's.
grep -qx "ps -a" "$T/docker-calls.log" && ok "a failure asks Docker for every container (the updater's server and launcher are not compose services)" || bad "no docker ps -a on failure"

# 8. A server that never answers healthy fails, even when the command ended well.
: > "$T/site/unhealthy"
run sick
[ "$?" = 1 ] && grep -q "health: no answer" "$T/sick/output-1.log" && ok "an install that ends well but does not answer /api/health fails" || bad "unhealthy server: $(cat "$T/sick.out")"
rm -f "$T/site/unhealthy"

# 9. The size ceiling is a failure, not a quiet cost.
run big LIVE_INSTALL_OUT_MAX_KB=1
[ "$?" = 1 ] && jq -r .reason "$T/big/result.json" | grep -q "ceiling" && ok "an output folder over its size ceiling fails the run" || bad "ceiling: $(cat "$T/big.out")"

# 10. The hourly check's key (BOS-4139): the same while the website is unchanged, new after a publish or a changed command.
published_key() { env LIVE_INSTALL_SITE_URL="$base" scripts/live-install-published-key.sh 2>"$T/key.err"; }
rm -f "$T/site/published.txt"
unstamped="$(published_key)"
[ -n "$unstamped" ] && [ "$(published_key)" = "$unstamped" ] && ok "a site with no publish stamp has a steady key" || bad "key with no stamp: $unstamped $(cat "$T/key.err")"
echo "abc1234 first" > "$T/site/published.txt"
first="$(published_key)"
[ -n "$first" ] && [ "$first" != "$unstamped" ] && [ "$(published_key)" = "$first" ] && ok "a publish stamp gives a steady key of its own" || bad "key with a stamp: $first"
echo "abc1234 second" > "$T/site/published.txt"
second="$(published_key)"
[ -n "$second" ] && [ "$second" != "$first" ] && ok "a new publish of the same commit changes the key" || bad "key after a publish: $second"
cp "$T/site/guides/install-on-linux" "$T/guide.saved"
sed 's/install-images\.sh/install-images.sh --yes/g' "$T/guide.saved" > "$T/site/guides/install-on-linux"
changed="$(published_key)"
[ -n "$changed" ] && [ "$changed" != "$second" ] && ok "a changed install command changes the key" || bad "key after a command change: $changed"
rm -f "$T/site/guides/install-on-linux"
missing="$(published_key)"
rc=$?
[ "$rc" != 0 ] && [ -z "$missing" ] && ok "an unreadable page gives no key" || bad "missing page: $missing"
cp "$T/guide.saved" "$T/site/guides/install-on-linux"

exit "$fail"
