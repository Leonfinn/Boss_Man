#!/usr/bin/env bash
# Tests scripts/release-install-script.sh, scripts/extract-guide-command.mjs, and their wiring in
# .github/workflows/release.yml and .github/workflows/install-test.yml (BOS-4145).
# No Docker daemon and no network: uses a temp git repo, real apps/site/scripts/build.mjs, and fake curl/docker/cosign.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo_root="$(cd "$here/.." && pwd)"
S="$here/release-install-script.sh"
E="$here/extract-guide-command.mjs"
REL_WF="$repo_root/.github/workflows/release.yml"
INST_WF="$repo_root/.github/workflows/install-test.yml"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*"; exit 1; }

[ -f "$E" ] || fail "missing $E"

# 1. Version boundary: 0.1.0-beta.5 and later require install-images.sh; 0.1.0-beta.4 and older are legacy.
for v in 0.1.0-beta.5 v0.1.0-beta.5 0.1.0-beta.6 0.1.0-beta.10 0.1.0-rc.1 0.1.0 0.1.1-alpha.1 0.2.0-beta.1 1.0.0; do
  "$S" requires-script "$v" || fail "requires-script should require install-images.sh for $v"
  if "$S" is-legacy-manual workflow_dispatch "$v"; then fail "is-legacy-manual must be false for $v"; fi
done
for v in 0.0.9 0.1.0-alpha.1 0.1.0-alpha.99 0.1.0-beta 0.1.0-beta.1 0.1.0-beta.4 v0.1.0-beta.4; do
  if "$S" requires-script "$v"; then fail "requires-script should treat $v as legacy (<= 0.1.0-beta.4)"; fi
  "$S" is-legacy-manual workflow_dispatch "$v" || fail "is-legacy-manual should allow manual run for $v"
  if "$S" is-legacy-manual schedule "$v"; then fail "is-legacy-manual must be false for schedule on $v"; fi
  if "$S" is-legacy-manual workflow_run "$v"; then fail "is-legacy-manual must be false for workflow_run on $v"; fi
done
if "$S" requires-script "not-a-version" >"$T/out" 2>"$T/err"; then fail "requires-script must fail on invalid version"; fi
grep -q "not like" "$T/err" || fail "invalid version error must explain expected format: $(cat "$T/err")"

# 2. check-commit on a real git repo: checkout at head WITH scripts/install-images.sh, testing an older commit WITHOUT it.
G="$T/git-repo"; mkdir -p "$G/scripts"
git -C "$G" init -q
git -C "$G" -c user.email=t@example.com -c user.name=t commit -q --allow-empty -m old
old_sha="$(git -C "$G" rev-parse HEAD)"
printf '#!/bin/sh\necho ok\n' > "$G/scripts/install-images.sh"
git -C "$G" add scripts/install-images.sh
git -C "$G" -c user.email=t@example.com -c user.name=t commit -q -m new
new_sha="$(git -C "$G" rev-parse HEAD)"

for ev in schedule workflow_dispatch; do
  for v in 0.1.0-beta.5 0.1.0-beta.10 0.1.0 0.2.0-beta.1; do
    if (cd "$G" && "$S" check-commit "$ev" "$v" "$old_sha") >"$T/out" 2>"$T/err"; then
      fail "check-commit must refuse $ev $v when commit lacks scripts/install-images.sh"
    fi
    grep -q '::error ' "$T/err" || fail "refusal for $ev $v must emit ::error:: (got: $(cat "$T/err"))"
    grep -q '::notice' "$T/err" && fail "refusal for $ev $v must not be a notice"
  done
done
# Scheduled run on beta.4 without the script is also refused (only manual runs keep the old path).
if (cd "$G" && "$S" check-commit schedule 0.1.0-beta.4 "$old_sha") >"$T/out" 2>"$T/err"; then
  fail "check-commit must refuse non-manual schedule run on 0.1.0-beta.4 without script"
fi
# Manual run on beta.4 and older keeps the legacy path with a notice.
out="$(cd "$G" && "$S" check-commit workflow_dispatch 0.1.0-beta.4 "$old_sha" 2>"$T/err")" \
  || fail "manual 0.1.0-beta.4 without script must succeed on legacy path: $(cat "$T/err")"
[ "$out" = legacy-missing ] || fail "manual 0.1.0-beta.4 expected legacy-missing, got '$out'"
grep -q '::notice ' "$T/err" || fail "manual 0.1.0-beta.4 legacy path must emit ::notice::"
# Commit with scripts/install-images.sh passes for every version/event.
out="$(cd "$G" && "$S" check-commit schedule 0.1.0-beta.5 "$new_sha" 2>"$T/err")" \
  || fail "commit with scripts/install-images.sh must pass: $(cat "$T/err")"
[ "$out" = present ] || fail "expected present, got '$out'"

# 3. check-release-assets: install-test.yml fails when release lacks install-images.sh (or its sig) for beta.5+ or workflow_run;
#    manual runs for beta.4 and older keep the old path.
A="$T/assets"; mkdir -p "$A"
echo '{}' > "$A/release.json"
for ev_v in "workflow_run:0.1.0-beta.5" "workflow_dispatch:0.1.0-beta.5" "workflow_run:0.1.0-beta.4" "workflow_dispatch:0.1.0"; do
  ev="${ev_v%%:*}"; v="${ev_v#*:}"
  if "$S" check-release-assets "$ev" "$v" "$A" >"$T/out" 2>"$T/err"; then
    fail "check-release-assets must fail on missing install-images.sh for $ev $v"
  fi
  grep -q '::error ' "$T/err" || fail "missing asset for $ev $v must emit ::error::"
done
# Manual run for beta.4 with neither script nor sig keeps the legacy path.
out="$("$S" check-release-assets workflow_dispatch 0.1.0-beta.4 "$A" 2>"$T/err")" \
  || fail "manual 0.1.0-beta.4 without install-images.sh must keep legacy path: $(cat "$T/err")"
[ "$out" = legacy-missing ] || fail "expected legacy-missing, got '$out'"
grep -q '::notice ' "$T/err" || fail "legacy manual path must emit ::notice::"
# Half-published (script without signature) must ALWAYS fail, even on manual beta.4.
echo '#!/bin/sh' > "$A/install-images.sh"
if "$S" check-release-assets workflow_dispatch 0.1.0-beta.4 "$A" >"$T/out" 2>"$T/err"; then
  fail "install-images.sh without signature must fail even on manual beta.4"
fi
if "$S" check-release-assets workflow_run 0.1.0-beta.5 "$A" >"$T/out" 2>"$T/err"; then
  fail "install-images.sh without signature must fail on beta.5"
fi
echo '{}' > "$A/install-images.sh.sigstore.json"
out="$("$S" check-release-assets workflow_run 0.1.0-beta.5 "$A" 2>"$T/err")" \
  || fail "release with install-images.sh and signature must pass: $(cat "$T/err")"
[ "$out" = has-script ] || fail "expected has-script, got '$out'"

# 4. Built guide page extraction using the real apps/site/scripts/build.mjs (no external deps).
# Build a real copy of the site into $T/site-real. If one-command.md currently carries install-images.sh (normal state;
# temporarily absent only while BOS-4140's take-down is on main ahead of BOS-4137), verify direct extraction on it too.
SITE_OUT="$T/site-real" node "$repo_root/apps/site/scripts/build.mjs" >"$T/site-build.log" 2>&1 \
  || fail "real site build failed: $(cat "$T/site-build.log")"
if grep -qF '/install-images.sh"' "$repo_root/apps/site/src/guides/_shared/install/one-command.md"; then
  cmd_real="$("$S" extract-guide-command "$T/site-real/guides/install-on-linux.html")" \
    || fail "extract-guide-command failed on real built install-on-linux.html"
  # shellcheck disable=SC2016 # the extracted command holds literal $S and $V
  [[ "$cmd_real" == *'printf '"'"'%s\n'"'"' "$S" | bash -s -- --version "$V";'* ]] || fail "unexpected command from real built page: $cmd_real"
  [[ "$cmd_real" != *"&quot;"* ]] || fail "HTML entities left in extracted command: $cmd_real"
fi

# Always test the real site builder on a known one-command fixture (the releases-feed + buffered-download shape from BOS-4825/BOS-4828),
# so extraction + execution are always verified end-to-end regardless of whether BOS-4140's temporary take-down is merged.
cp -a "$repo_root/apps/site/src" "$T/site-src"
cat > "$T/cmd" <<'EOF'
V=$(curl -fsSL https://github.com/example/boss-man/releases.atom | grep -o 'releases/tag/v[0-9][0-9A-Za-z.-]*' | head -n 1 | cut -d / -f 3); if [ -n "$V" ] && S=$(curl -fsSL "https://github.com/example/boss-man/releases/download/$V/install-images.sh") && [ -n "$S" ]; then printf '%s\n' "$S" | bash -s -- --version "$V"; else echo "Nothing was installed: the Boss Man installer could not be downloaded. Wait a few minutes and paste the command again."; false; fi
EOF
# The guide also shows the command with --host, which the extractor must not take for the primary one.
# shellcheck disable=SC2016 # the backticks are Markdown and the $V is the command's own text
{
  printf 'Paste this command:\n\n```sh Run on the machine\n'
  cat "$T/cmd"
  printf '```\n\nOr this one:\n\n```sh Run on the machine\n'
  sed 's/--version "\$V"/& --host 127.0.0.1/' "$T/cmd"
  printf '```\n'
} > "$T/site-src/guides/_shared/install/one-command.md"
node --input-type=module -e '
import { pathToFileURL } from "node:url";
const { build } = await import(pathToFileURL(process.argv[1]).href);
build({ srcDir: process.argv[2], outDir: process.argv[3] });
' "$repo_root/apps/site/scripts/build.mjs" "$T/site-src" "$T/site-fixture" >/dev/null \
  || fail "fixture site build failed"
FIXTURE_HTML="$T/site-fixture/guides/install-on-linux.html"
extracted="$("$S" extract-guide-command "$FIXTURE_HTML")" || fail "extract-guide-command failed on built fixture page"
want_cmd="$(cat "$T/cmd")"
[ "$extracted" = "$want_cmd" ] || fail "extracted command mismatch: got [$extracted] want [$want_cmd]"

# Extraction failure cases: missing command, placeholder in command, ambiguous two commands.
cat > "$T/missing.html" <<'EOF'
<div class="g-code"><pre><code>echo hello</code></pre><button type="button" data-copy>Copy</button></div>
EOF
if "$S" extract-guide-command "$T/missing.html" >"$T/out" 2>"$T/err"; then fail "missing command must fail"; fi
cat > "$T/placeholder.html" <<'EOF'
<div class="g-code"><pre><code>curl -fsSL &quot;https://github.com/&lt;owner&gt;/&lt;repo&gt;/releases/download/v0.1.0-beta.5/install-images.sh&quot; | bash</code></pre><button type="button" data-copy>Copy</button></div>
EOF
if "$S" extract-guide-command "$T/placeholder.html" >"$T/out" 2>"$T/err"; then fail "placeholder in command must fail"; fi
grep -q 'placeholder' "$T/err" || fail "placeholder error must say placeholder: $(cat "$T/err")"
cat > "$T/ambiguous.html" <<'EOF'
<div class="g-code"><pre><code>curl -fsSL https://github.com/a/b/releases/download/v1/install-images.sh | bash</code></pre><button type="button" data-copy>Copy</button></div>
<div class="g-code"><pre><code>curl -fsSL https://github.com/a/b/releases/download/v2/install-images.sh | bash</code></pre><button type="button" data-copy>Copy</button></div>
EOF
if "$S" extract-guide-command "$T/ambiguous.html" >"$T/out" 2>"$T/err"; then fail "two matching commands must fail"; fi

# 5. End-to-end run-guide-command with fake curl/docker/cosign (runs the REAL scripts/install-images.sh via the built guide's exact command text).
mkdir -p "$T/bin" "$T/web/v0.1.0-beta.5" "$T/web/v0.1.0-beta.4"
cp "$repo_root/scripts/install-images.sh" "$T/web/v0.1.0-beta.5/install-images.sh"
echo "services: {}" > "$T/web/v0.1.0-beta.5/docker-compose.images.yml"
printf 'BOSSMAN_VERSION=0.1.0-beta.5\nBOSSMAN_REGISTRY=registry.invalid/me\nBOSSMAN_SERVER_DIGEST=sha256:aaaa\n' > "$T/web/v0.1.0-beta.5/images.env"
echo "sig" > "$T/web/v0.1.0-beta.5/docker-compose.images.yml.sigstore.json"
echo "sig" > "$T/web/v0.1.0-beta.5/images.env.sigstore.json"
echo "services: {}" > "$T/web/v0.1.0-beta.4/docker-compose.images.yml"
printf 'BOSSMAN_REGISTRY=registry.invalid/me\n' > "$T/web/v0.1.0-beta.4/images.env"
: > "$T/sock"

cat > "$T/bin/docker" <<'FAKE'
#!/usr/bin/env bash
echo "docker $* (COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME:-})" >> "$FAKE_LOG"
case "$*" in
  *"run --rm setup"*)
    echo "Created master.key"
    echo "Created db_password"
    echo "Setup is done. Two small keys were made, and you need a copy of both:"
    echo "  (umask 077; docker run --rm tar czf - > boss-man-keys.tgz)" ;;
  "ps -aq"*) ;;
  "volume ls"*) ;;
esac
exit 0
FAKE
cat > "$T/bin/cosign" <<'FAKE'
#!/usr/bin/env bash
echo "cosign $*" >> "$FAKE_LOG"
if [ -n "${FAKE_COSIGN_FAIL:-}" ]; then
  echo "cosign: simulated verification failure" >&2
  exit 1
fi
exit 0
FAKE
cat > "$T/bin/curl" <<'FAKE'
#!/usr/bin/env bash
echo "curl $*" >> "$FAKE_LOG"
out="" url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
case "$url" in
  https://github.com/*/releases.atom)
    printf '<entry><link rel="alternate" type="text/html" href="%s/tag/%s"/></entry>\n' "${url%.atom}" "${FAKE_TAG:?}" ;;
  https://github.com/*/releases/download/*/*)
    rest="${url#*/releases/download/}"
    tag="${rest%%/*}"
    file="${rest#*/}"
    src="$FAKE_WEB/$tag/$file"
    if [ ! -f "$src" ]; then
      echo "curl: (22) The requested URL returned error: 404" >&2
      exit 22
    fi
    if [ -n "$out" ]; then cp "$src" "$out"; else cat "$src"; fi ;;
  http://127.0.0.1:*/api/health)
    exit 0 ;;
  *)
    echo "curl: unexpected url $url" >&2
    exit 6 ;;
esac
FAKE
chmod +x "$T/bin/docker" "$T/bin/cosign" "$T/bin/curl"

# 5a. Passing run against v0.1.0-beta.5 (upstream repo matches guide verbatim, EXPECT_VERSION matches, teardown sets COMPOSE_PROJECT_NAME).
: > "$T/fake.log"
rm -f "$T/secs"
env PATH="$T/bin:$PATH" FAKE_LOG="$T/fake.log" FAKE_WEB="$T/web" FAKE_TAG="v0.1.0-beta.5" \
  GITHUB_REPOSITORY="example/boss-man" BOSSMAN_DOCKER_SOCK="$T/sock" BOSSMAN_INSTALL_HOST="plain" \
  EXPECT_VERSION="0.1.0-beta.5" INSTALL_SECONDS_FILE="$T/secs" \
  "$S" run-guide-command "$FIXTURE_HTML" >"$T/run.out" 2>&1 \
  || fail "run-guide-command failed on valid beta.5 release: $(cat "$T/run.out")"
grep -q 'https://github.com/example/boss-man/releases.atom' "$T/fake.log" || fail "guide command did not read the releases feed"
grep -q 'https://github.com/example/boss-man/releases/download/v0.1.0-beta.5/install-images.sh' "$T/fake.log" || fail "guide command did not download install-images.sh"
grep -q 'cosign verify-blob' "$T/fake.log" || fail "install-images.sh did not verify release files with cosign"
grep -Eq 'docker compose -p (bmguide[0-9]+) .*down -v --remove-orphans \(COMPOSE_PROJECT_NAME=\1\)' "$T/fake.log" \
  || fail "run-guide-command teardown did not pass matching COMPOSE_PROJECT_NAME to docker compose down: $(cat "$T/fake.log")"
[ -s "$T/secs" ] || fail "INSTALL_SECONDS_FILE was not written"

# 5b. Passing run on a fork repo (GITHUB_REPOSITORY != guide repo, EXPECT_VERSION unset as on workflow_dispatch): works for any install whose repo is on GitHub.
: > "$T/fake.log"
env PATH="$T/bin:$PATH" FAKE_LOG="$T/fake.log" FAKE_WEB="$T/web" FAKE_TAG="v0.1.0-beta.5" \
  GITHUB_REPOSITORY="fork-owner/custom-boss" BOSSMAN_DOCKER_SOCK="$T/sock" BOSSMAN_INSTALL_HOST="plain" \
  "$S" run-guide-command "$FIXTURE_HTML" >"$T/fork.out" 2>&1 \
  || fail "run-guide-command failed on fork repo: $(cat "$T/fork.out")"
grep -q 'https://github.com/fork-owner/custom-boss/releases.atom' "$T/fake.log" || fail "fork repo did not read the fork's releases feed"
grep -q 'https://github.com/fork-owner/custom-boss/releases/download/v0.1.0-beta.5/install-images.sh' "$T/fake.log" || fail "fork repo did not download from fork release"
grep -q 'https://github.com/fork-owner/custom-boss/.github/workflows/release.yml@refs/heads/main' "$T/fake.log" || fail "fork repo did not pass BOSSMAN_INSTALL_REPO for cosign identity"

# 5c. Failing run against v0.1.0-beta.4 (404 on install-images.sh): must FAIL loudly with the plain message and non-zero exit.
: > "$T/fake.log"
if env PATH="$T/bin:$PATH" FAKE_LOG="$T/fake.log" FAKE_WEB="$T/web" FAKE_TAG="v0.1.0-beta.4" \
  GITHUB_REPOSITORY="example/boss-man" BOSSMAN_DOCKER_SOCK="$T/sock" BOSSMAN_INSTALL_HOST="plain" \
  "$S" run-guide-command "$FIXTURE_HTML" >"$T/fail404.out" 2>&1; then
  fail "run-guide-command must fail when install-images.sh returns 404 (beta.4)"
fi
grep -q '404' "$T/fail404.out" || fail "404 output missing from failed run: $(cat "$T/fail404.out")"
grep -q 'Nothing was installed: the Boss Man installer could not be downloaded.' "$T/fail404.out" || fail "404 run did not say nothing was installed: $(cat "$T/fail404.out")"
grep -q 'exited 1\.' "$T/fail404.out" || fail "404 run must exit non-zero directly (not exit 0): $(cat "$T/fail404.out")"

# 5c2. No release can be found (the feed is not answered): the command downloads nothing, says so and fails.
: > "$T/fake.log"
if env PATH="$T/bin:$PATH" FAKE_LOG="$T/fake.log" FAKE_WEB="$T/web" FAKE_TAG="" \
  GITHUB_REPOSITORY="example/boss-man" BOSSMAN_DOCKER_SOCK="$T/sock" BOSSMAN_INSTALL_HOST="plain" \
  "$S" run-guide-command "$FIXTURE_HTML" >"$T/nofeed.out" 2>&1; then
  fail "run-guide-command must fail when no release can be found"
fi
grep -q 'Nothing was installed: the Boss Man installer could not be downloaded.' "$T/nofeed.out" || fail "a release that could not be found was not said: $(cat "$T/nofeed.out")"
if grep -q 'releases/download' "$T/fake.log"; then fail "something was downloaded with no release found: $(cat "$T/fake.log")"; fi

# 5d. Failing run when EXPECT_VERSION does not match BOSSMAN_VERSION in images.env (workflow_run API lag / stale release).
: > "$T/fake.log"
if env PATH="$T/bin:$PATH" FAKE_LOG="$T/fake.log" FAKE_WEB="$T/web" FAKE_TAG="v0.1.0-beta.5" \
  GITHUB_REPOSITORY="example/boss-man" BOSSMAN_DOCKER_SOCK="$T/sock" BOSSMAN_INSTALL_HOST="plain" \
  EXPECT_VERSION="0.1.0-beta.6" \
  "$S" run-guide-command "$FIXTURE_HTML" >"$T/wrongver.out" 2>&1; then
  fail "run-guide-command must fail when EXPECT_VERSION=0.1.0-beta.6 does not match installed BOSSMAN_VERSION=0.1.0-beta.5"
fi
grep -q '::error title=Built guide install command installed wrong version::.*0\.1\.0-beta\.6.*0\.1\.0-beta\.5' "$T/wrongver.out" \
  || fail "wrong-version error annotation missing expected versions: $(cat "$T/wrongver.out")"

# 5e. Non-zero exit from real install-images.sh (cosign failure) must emit the true exit code, never "exited 0".
: > "$T/fake.log"
if env PATH="$T/bin:$PATH" FAKE_LOG="$T/fake.log" FAKE_WEB="$T/web" FAKE_TAG="v0.1.0-beta.5" \
  GITHUB_REPOSITORY="example/boss-man" BOSSMAN_DOCKER_SOCK="$T/sock" BOSSMAN_INSTALL_HOST="plain" \
  FAKE_COSIGN_FAIL=1 \
  "$S" run-guide-command "$FIXTURE_HTML" >"$T/cosignfail.out" 2>&1; then
  fail "run-guide-command must fail when install-images.sh exits non-zero (cosign failure)"
fi
grep -q '::error title=Built guide install command failed::.*exited 1\.' "$T/cosignfail.out" \
  || fail "non-zero install-images.sh exit must emit 'exited 1.' annotation: $(cat "$T/cosignfail.out")"

# 5f. Non-zero exit AFTER writing files and printing "Boss Man is running" must still fail with the exact exit code.
mkdir -p "$T/web/v0.1.0-beta.9"
cat > "$T/web/v0.1.0-beta.9/install-images.sh" <<'BADSCRIPT'
#!/usr/bin/env bash
mkdir -p "$HOME/boss-man"
echo "services: {}" > "$HOME/boss-man/docker-compose.images.yml"
echo "BOSSMAN_VERSION=0.1.0-beta.9" > "$HOME/boss-man/images.env"
echo "install-images: Boss Man is running."
exit 7
BADSCRIPT
: > "$T/fake.log"
if env PATH="$T/bin:$PATH" FAKE_LOG="$T/fake.log" FAKE_WEB="$T/web" FAKE_TAG="v0.1.0-beta.9" \
  GITHUB_REPOSITORY="example/boss-man" BOSSMAN_DOCKER_SOCK="$T/sock" BOSSMAN_INSTALL_HOST="plain" \
  EXPECT_VERSION="0.1.0-beta.9" \
  "$S" run-guide-command "$FIXTURE_HTML" >"$T/latefail.out" 2>&1; then
  fail "run-guide-command must fail when install-images.sh exits 7 even after printing 'Boss Man is running'"
fi
grep -q '::error title=Built guide install command failed::.*exited 7\.' "$T/latefail.out" \
  || fail "late non-zero exit must emit 'exited 7.' annotation: $(cat "$T/latefail.out")"

# 6. Workflow wiring checks (skipped only when BOS-2300 pre-review CI swapped .github/workflows to main's copy).
head_subj=""
if [ -e "$repo_root/.git" ]; then head_subj="$(git -C "$repo_root" log -1 --format=%s)"; fi
if [ "$head_subj" != "GitHub CI before review (workflows from main)" ]; then
  # release.yml checks check-commit both in resolve (before tagging) and in release, and states the manual beta.4 legacy path.
  [ "$(grep -c 'scripts/release-install-script.sh check-commit' "$REL_WF")" -ge 2 ] \
    || fail "release.yml must call scripts/release-install-script.sh check-commit in both resolve and release jobs"
  awk '/scripts\/release-install-script\.sh check-commit/{if(!g)g=NR} /imagetools create .*-t /{if(!c)c=NR} END{exit !(g && c && g < c)}' "$REL_WF" \
    || fail "release.yml must refuse a commit missing scripts/install-images.sh before tagging images"
  grep -q '0.1.0-beta.4 and older' "$REL_WF" || fail "release.yml must state the manual beta.4 and older legacy path"
  if grep -q 'so this release carries no one-command install script' "$REL_WF"; then
    fail "release.yml still carries the old silent ::notice:: fallback for missing scripts/install-images.sh"
  fi
  # install-test.yml checks check-release-assets, builds the site, runs run-guide-command, and states the manual beta.4 legacy path.
  grep -q 'scripts/release-install-script.sh check-release-assets' "$INST_WF" \
    || fail "install-test.yml must call scripts/release-install-script.sh check-release-assets"
  grep -q 'node apps/site/scripts/build.mjs' "$INST_WF" \
    || fail "install-test.yml must build the site before extracting the guide command"
  grep -q 'scripts/release-install-script.sh run-guide-command' "$INST_WF" \
    || fail "install-test.yml must run the command extracted from the built guide page"
  grep -q '0.1.0-beta.4 and older' "$INST_WF" || fail "install-test.yml must state the manual beta.4 and older legacy path"
  if grep -qF '[ ! -e install-images.sh ] || files+=(install-images.sh)' "$INST_WF"; then
    fail "install-test.yml still has the silent skip when install-images.sh is missing"
  fi
fi

echo "release-install-script.test.sh: ok"
