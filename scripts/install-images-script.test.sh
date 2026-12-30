#!/usr/bin/env bash
# scripts/install-images.sh (BOS-3669) against a fake docker, curl and cosign (no daemon, no network): a first run downloads the two
# release files, checks their signatures when cosign exists, asks for (or takes) the address, writes it into images.env, makes the keys
# and starts the stack; a second run keeps everything and says so; bad input stops before anything is written or started.
# The real install (a Docker daemon) is scripts/install-images.test.sh with INSTALL_RELEASE_JSON, which runs this script.
# Run: scripts/install-images-script.test.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*"; [ ! -f "$T/out" ] || cat "$T/out"; echo "--- fake log:"; [ ! -f "$T/log" ] || cat "$T/log"; exit 1; }
mkdir -p "$T/bin" "$T/web"
echo "services: {}" >"$T/web/docker-compose.images.yml"
printf 'BOSSMAN_REGISTRY=registry.invalid/me\nBOSSMAN_SERVER_DIGEST=sha256:aaaa\n' >"$T/web/images.env"
# GitHub's releases feed as it really is: newest first, each entry's link before its notes, and notes that may link an older tag.
cat >"$T/web/releases.atom" <<'FEED'
<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <link type="application/atom+xml" rel="self" href="https://github.com/example/boss-man/releases.atom"/>
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/example/boss-man/releases/tag/v0.2.0-beta.1"/>
    <content type="html">Since &lt;a href=&quot;https://github.com/example/boss-man/releases/tag/v0.1.0&quot;&gt;v0.1.0&lt;/a&gt;</content>
  </entry>
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/example/boss-man/releases/tag/v0.1.0"/>
  </entry>
</feed>
FEED
for f in docker-compose.images.yml images.env; do echo "sig of $f" >"$T/web/$f.sigstore.json"; done

# The fake docker: every call is logged; `run --rm setup` makes a key file once and prints what the real setup prints.
cat >"$T/bin/docker" <<'FAKE'
#!/usr/bin/env bash
echo "docker $*" >>"$FAKE_LOG"
# With FAKE_READS_STDIN set, `run` and `up` read their standard input to the end, as `docker compose run` does when it passes it on.
case "$*" in *" run "*|*" up "*) [ -z "${FAKE_READS_STDIN:-}" ] || cat >/dev/null ;; esac
case "$*" in
  # BOS-3691: what Docker prints inside an LXC container without Nesting (a runtime refusal), and what it prints when a download fails.
  # The LXC probe (a throwaway container before anything is made): FAKE_PROBE_FAIL is a runtime refusal, FAKE_PULL_FAIL a failed download.
  "run --rm hello-world")
    if [ -n "${FAKE_PROBE_FAIL:-}" ]; then echo "docker: Error response from daemon: failed to create task for container: OCI runtime create failed: open sysctl net.ipv4.ip_unprivileged_port_start file: permission denied: unknown." >&2; exit 125; fi
    if [ -n "${FAKE_PULL_FAIL:-}" ]; then echo "Unable to find image 'hello-world:latest' locally; docker: Error response from daemon: pull access denied for hello-world, repository does not exist" >&2; exit 1; fi ;;
  *"run --rm setup"*|*" up -d"*)
    case "$*" in *" up -d"*) [ -z "${FAKE_UP_RUNTIME_FAIL:-}" ] || FAKE_RUNTIME_FAIL=1 ;; esac
    if [ -n "${FAKE_RUNTIME_FAIL:-}" ]; then echo "docker: Error response from daemon: failed to create task for container: OCI runtime create failed: open sysctl net.ipv4.ip_unprivileged_port_start file: permission denied: unknown." >&2; exit 125; fi
    if [ -n "${FAKE_PULL_FAIL:-}" ]; then echo "Error response from daemon: pull access denied for registry.invalid/me/boss-man-server, repository does not exist or may require 'docker login'" >&2; exit 1; fi
    case "$*" in *"run --rm setup"*) [ -z "${FAKE_SETUP_FAIL:-}" ] || { echo "Error response from daemon: pull access denied"; exit 1; } ;; esac
    case "$*" in *" up -d"*) exit 0 ;; esac
    if [ -e "$FAKE_DIR/key-made" ]; then echo "Kept master.key (already there; not changed)"; echo "Kept db_password (already there; not changed)"; echo "Kept setup.code (already there; not changed)"
    else touch "$FAKE_DIR/key-made"; echo "Created master.key"; echo "Created db_password"; echo "Created setup.code"; fi
    echo "One-time setup code: ABCD-EFGH-JKLM-NPQR"
    echo "Enter this code when you create the owner account. If you already have an owner account, ignore it: it no longer works."
    echo "Setup is done. Two small keys were made, and you need a copy of both:"
    echo "  (umask 077; docker run --rm -v boss-man_config:/from/config:ro tar czf - -C /from . > boss-man-keys.tgz)" ;;
  "compose version") [ -z "${NO_COMPOSE:-}" ] || exit 1 ;;
  "info")
    [ -z "${NO_DAEMON:-}" ] || exit 1
    if [ -n "${FAKE_NO_MEMORY_LIMIT:-}" ]; then echo "WARNING: No memory limit support" >&2; echo "WARNING: No swap limit support" >&2; fi
    if [ -n "${FAKE_NO_SWAP_LIMIT:-}" ]; then echo "WARNING: No swap limit support" >&2; fi ;;
esac
exit 0
FAKE
# The fake curl: a download writes the file from $T/web (a missing one fails like curl -f); the releases feed prints releases.atom;
# GitHub's API refuses, as it does once an address has used its 60 an hour; the health probe fails CURL_FAILS times first.
cat >"$T/bin/curl" <<'FAKE'
#!/usr/bin/env bash
echo "curl $*" >>"$FAKE_LOG"
out="" url=""
while [ "$#" -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; -*) shift ;; *) url="$1"; shift ;; esac; done
case "$url" in
  https://api.github.com/*) echo "curl: (22) The requested URL returned error: 403" >&2; exit 22 ;;
  https://github.com/*/releases.atom) [ -f "$FAKE_DIR/web/releases.atom" ] || exit 22; cat "$FAKE_DIR/web/releases.atom" ;;
  https://github.com/*/releases/download/*)
    f="${url##*/}"
    if [ "$f" = install-images.sh ] && [ -n "${FAKE_SCRIPT_FAIL:-}" ]; then
      case "$FAKE_SCRIPT_FAIL" in
        dns) echo "curl: (6) Could not resolve host: github.com" >&2; exit 6 ;;
        404) echo "curl: (22) The requested URL returned error: 404" >&2; exit 22 ;;
        partial) printf 'touch "%s/partial-ran"\necho PARTIAL_SCRIPT_RAN\n' "$FAKE_DIR"; echo "curl: (18) transfer closed with 12345 bytes remaining to read" >&2; exit 18 ;;
        empty) exit 0 ;;
      esac
    fi
    [ -f "$FAKE_DIR/web/$f" ] || exit 22
    if [ -n "$out" ]; then cp "$FAKE_DIR/web/$f" "$out"; else cat "$FAKE_DIR/web/$f"; fi ;;
  http://*/api/health)
    prev=0; [ ! -f "$FAKE_DIR/health-calls" ] || prev=$(cat "$FAKE_DIR/health-calls")
    n=$((prev + 1)); echo "$n" >"$FAKE_DIR/health-calls"
    [ "$n" -gt "${CURL_FAILS:-0}" ] ;;
  *) exit 6 ;;
esac
FAKE
cat >"$T/bin/cosign" <<'FAKE'
#!/usr/bin/env bash
echo "cosign $*" >>"$FAKE_LOG"
[ -z "${COSIGN_FAILS:-}" ]
FAKE
chmod +x "$T/bin/docker" "$T/bin/curl" "$T/bin/cosign"
: >"$T/sock"
# The script must not need openssl, git or sudo: the PATH here is the fakes plus the bare system tools the script itself uses.
export PATH="$T/bin:$PATH" FAKE_LOG="$T/log" FAKE_DIR="$T" BOSSMAN_DOCKER_SOCK="$T/sock" BOSSMAN_INSTALL_WAIT=30 HOME="$T/home"
export BOSSMAN_INSTALL_REPO=example/boss-man
# BOS-4989: controlled memory for the checks: 16 GB and no cgroup limit unless a case says otherwise.
printf 'MemTotal:       16777216 kB\n' >"$T/meminfo"
mkdir -p "$T/cgroup"
export BOSSMAN_INSTALL_MEMINFO="$T/meminfo" BOSSMAN_INSTALL_CGROUP="$T/cgroup"
# The machine this test runs on may itself be a container: the script must be told what kind of host it is pretending to be.
export BOSSMAN_INSTALL_HOST=plain
# A cosign the host may have must not change the result: the script looks for this name, which no host has, until section 3 sets it.
export BOSSMAN_INSTALL_COSIGN=cosign-not-installed
S="$here/install-images.sh"
D="$T/inst"
run() { : >"$FAKE_LOG"; rm -f "$T/health-calls"; "$S" --dir "$D" "$@" >"$T/out" 2>&1 </dev/null; }
logged() { grep -qF -- "$1" "$FAKE_LOG"; }
said() { grep -qF -- "$1" "$T/out"; }

# 1. A first run, address by flag, no cosign: nothing asked, newest release found (the feed's first, a pre-release), files in place.
CURL_FAILS=1 run --host 192.168.1.50 --port 3200 || fail "a first run failed"
logged "https://github.com/example/boss-man/releases.atom" || fail "the releases feed was not read"
logged "api.github.com" && fail "the newest release was asked of GitHub's limited API (BOS-4825)"
logged "releases/download/v0.2.0-beta.1/docker-compose.images.yml" || fail "the newest release's compose file was not downloaded"
logged "releases/download/v0.2.0-beta.1/images.env" || fail "the newest release's images.env was not downloaded"
cmp -s "$T/web/docker-compose.images.yml" "$D/docker-compose.images.yml" || fail "compose file differs from the release's"
head -n 2 "$D/images.env" | cmp -s - "$T/web/images.env" || fail "the release's images.env lines were changed"
for l in BOSSMAN_BIND=192.168.1.50 BOSSMAN_HOST_PORT=3200 BOSSMAN_INSECURE_COOKIES=1; do grep -qxF -- "$l" "$D/images.env" || fail "images.env lacks $l"; done
logged "docker compose --env-file images.env -f docker-compose.images.yml run --rm setup" || fail "the keys step did not run with the guide's command"
logged "docker compose --env-file images.env -f docker-compose.images.yml up -d" || fail "the start command did not run with the guide's command"
logged "curl -fsS http://192.168.1.50:3200/api/health" || fail "health not probed on the host and port"
[ "$(grep -c 'api/health' "$FAKE_LOG")" -ge 2 ] || fail "the wait loop did not retry"
said "http://192.168.1.50:3200" || fail "the final message lacks the address"
said "One-time setup code: ABCD-EFGH-JKLM-NPQR" || fail "the final message lacks the one-time setup code"
said "WARNING:" && fail "a private RFC 1918 address triggered the public-host warning"
said "did not check the signatures: cosign is not installed" || fail "a missing cosign was not said"
said "boss-man-keys.tgz" || fail "the key copy command was not shown after the keys were made"
logged "cosign" && fail "cosign called when it is not installed"
[ -z "$(find "$D" -mindepth 1 -maxdepth 1 -name '.install-*')" ] || fail "a temporary file was left in the install folder"

# 2. Run again: images.env and the compose file are byte for byte the same, the keys step says kept, the start runs again, and no
# download or question happens. --host and --port are ignored with a message.
cp "$D/images.env" "$T/env.before"; cp "$D/docker-compose.images.yml" "$T/compose.before"
run --host 10.0.0.9 --port 3999 || fail "a second run failed"
cmp -s "$T/env.before" "$D/images.env" || fail "images.env was rewritten on a second run"
cmp -s "$T/compose.before" "$D/docker-compose.images.yml" || fail "the compose file was rewritten on a second run"
said "kept as it was" || fail "the second run did not say what it kept"
said "images.env" || fail "the second run did not name images.env"
said "master.key" || fail "the second run did not name the kept keys"
said "ignoring --host and --port" || fail "the second run did not say it ignored the flags"
logged "releases/download" && fail "the second run downloaded something"
logged "releases.atom" && fail "the second run asked GitHub for a release"
logged "up -d" || fail "the second run did not start the stack"
logged "curl -fsS http://192.168.1.50:3200/api/health" || fail "the second run probed the wrong address"
said "Setup is done" && fail "the second run showed the key-copy text again as if keys were new"
# Infra review: a rerun still puts the key copy in front of the owner (a first run may have died at the health wait before they saw it).
said "If you have not copied them" || fail "the second run did not remind the owner to copy the keys"
said "boss-man-keys.tgz" || fail "the second run did not show the key copy command"

# 3. cosign present: both files verified with the release workflow's identity; a failed check installs nothing.
rm -rf "$D" "$T/key-made"
export BOSSMAN_INSTALL_COSIGN=cosign
run --host 0.0.0.0 --version v0.1.0 || fail "a run with cosign failed"
for f in docker-compose.images.yml images.env; do
  logged "cosign verify-blob --bundle" || fail "no cosign check"
  logged "$f.sigstore.json" || fail "the signature of $f was not downloaded"
done
logged "--certificate-identity https://github.com/example/boss-man/.github/workflows/release.yml@refs/heads/main" || fail "cosign was not given the release workflow's identity"
logged "releases/download/v0.1.0/images.env" || fail "--version did not pick that release"
logged "releases.atom" && fail "--version still asked GitHub for the newest"
grep -qxF "BOSSMAN_BIND=0.0.0.0" "$D/images.env" || fail "0.0.0.0 not written"
logged "curl -fsS http://127.0.0.1:3100/api/health" || fail "0.0.0.0 not probed on loopback, port 3100"
said "checked the signatures" || fail "the signature check was not reported"
rm -rf "$D"
if COSIGN_FAILS=1 run --host 127.0.0.1; then fail "passed with a bad signature"; fi
said "does not match the release" || fail "no message for a bad signature"
[ ! -e "$D/images.env" ] || fail "images.env was installed although its signature failed"
logged "up -d" && fail "started although a signature failed"
export BOSSMAN_INSTALL_COSIGN=cosign-not-installed

# 4. The question: with no --host, a terminal answers it; the loopback address needs no insecure-cookie line.
rm -rf "$D" "$T/key-made"
echo "192.168.5.5" >"$T/answer"
BOSSMAN_INSTALL_TTY="$T/answer" run || fail "a run with a question failed"
grep -qxF "BOSSMAN_BIND=192.168.5.5" "$D/images.env" || fail "the answer was not written"
said "Which address" || fail "the question was not shown"
rm -rf "$D"; echo "" >"$T/answer"
BOSSMAN_INSTALL_TTY="$T/answer" run || fail "an empty answer failed"
grep -qxF "BOSSMAN_BIND=127.0.0.1" "$D/images.env" || fail "an empty answer did not give 127.0.0.1"
grep -q 'INSECURE_COOKIES' "$D/images.env" && fail "insecure cookies written for the loopback address"
grep -q 'BOSSMAN_HOST_PORT' "$D/images.env" && fail "a port line written with no --port"
# --yes and no terminal: no question, 127.0.0.1, said.
rm -rf "$D"
BOSSMAN_INSTALL_TTY="$T/answer" run --yes || fail "--yes failed"
said "Which address" && fail "--yes asked the question"
grep -qxF "BOSSMAN_BIND=127.0.0.1" "$D/images.env" || fail "--yes did not default to 127.0.0.1"
# No --host, no --yes and no terminal (the command piped from another program): it stops with a plain sentence, before it makes the
# folder, downloads anything or runs Docker, so nothing is left half-installed.
rm -rf "$D"
if BOSSMAN_INSTALL_TTY="$T/no-such-terminal" run; then fail "a first run with no address and no terminal went on"; fi
said "no terminal to ask for the address on" || fail "no sentence for a missing address"
said "--host <address>" || fail "the refusal does not say how to give the address"
[ ! -e "$D" ] || fail "a folder was made before the refusal"
grep -qE 'curl|docker compose (--env-file|run|up)' "$FAKE_LOG" && fail "something ran before the refusal: $(cat "$FAKE_LOG")"
# On an existing install no question is needed, so a run with no flags and no terminal goes ahead.
BOSSMAN_INSTALL_FILES="$T/web" BOSSMAN_INSTALL_TTY="$T/no-such-terminal" run --host 192.168.7.7 || fail "the setup run for the next check failed"
BOSSMAN_INSTALL_TTY="$T/no-such-terminal" run || fail "a rerun with no flags and no terminal failed"
said "kept as it was" || fail "the flagless rerun did not say what it kept"

# 5. The socket and test hooks: BOSSMAN_DOCKER_SOCK is written into a new images.env; BOSSMAN_INSTALL_FILES skips the download.
rm -rf "$D"
BOSSMAN_INSTALL_FILES="$T/web" run --yes || fail "a run from local files failed"
logged "releases/download" && fail "BOSSMAN_INSTALL_FILES still downloaded"
grep -qxF "BOSSMAN_DOCKER_SOCK=$T/sock" "$D/images.env" || fail "the Docker socket setting was not written to images.env"

# 6. Bad input stops before anything is written or started.
for bad in "--host a;b" "--host x --port 99999" "--port abc" "--version latest" "--bogus" "--host"; do
  rm -rf "$D"
  # shellcheck disable=SC2086
  if run $bad; then fail "accepted: $bad"; fi
  [ ! -e "$D/images.env" ] || fail "wrote images.env for: $bad"
  logged "up -d" && fail "started for: $bad"
done
# One of the two files without the other: refused, nothing changed.
rm -rf "$D"; mkdir -p "$D"; echo x >"$D/images.env"
if run --yes; then fail "accepted a folder with images.env and no compose file"; fi
said "only one of" || fail "no message for one file without the other"
[ "$(cat "$D/images.env")" = x ] || fail "the lone images.env was changed"
# A release that does not exist, and a GitHub that does not answer.
rm -rf "$D"; mv "$T/web/images.env" "$T/web/images.env.off"
if run --yes; then fail "passed with a release that has no images.env"; fi
said "could not download" || fail "no message for a missing release file"
[ -z "$(find "$D" -mindepth 1 -maxdepth 1 -print -quit)" ] || fail "files left after a failed download: $(ls -A "$D")"
mv "$T/web/images.env.off" "$T/web/images.env"
mv "$T/web/releases.atom" "$T/web/releases.atom.off"
if run --yes; then fail "passed when GitHub gave no release feed"; fi
said "Wait a few minutes and run this again, or pick one with --version." || fail "an unanswered release feed was not said in plain words"
mv "$T/web/releases.atom.off" "$T/web/releases.atom"

# 6b. The keys step fails: the message says what to check and which guide section helps, by its title and not by a file name.
rm -rf "$D"
if FAKE_SETUP_FAIL=1 run --yes; then fail "passed with a failing keys step"; fi
said "making the keys failed (see above). Nothing was started." || fail "no plain keys-step failure"
said "check the internet access and run 'docker login'" || fail "the keys-step failure gives no next step"
said 'The guide "Install from ready-made images" has more under "If something goes wrong"' || fail "the keys-step failure names no guide by its title"
if grep -qE 'docs/35|the keys step failed' "$T/out"; then fail "the keys-step failure still names a file or the old words"; fi
! logged "up -d" || fail "the stack was started after the keys step failed"

# 7. The server never answers: a plain message with the log command, not a hang. Docker missing, daemon off, Compose v2 missing, no socket.
rm -rf "$D"
if CURL_FAILS=999 BOSSMAN_INSTALL_WAIT=1 run --yes; then fail "passed with a dead server"; fi
said "logs --tail 30 updater" || fail "no hint for a server that does not answer"
said "Running this again is safe" || fail "a timeout did not say a second run is safe"
# The keys were made in that dead run, and the owner never saw the copy text. The rerun, as the message says, must show it.
run || fail "the rerun after a timeout failed"
said "kept as it was" || fail "the rerun after a timeout did not say what it kept"
said "If you have not copied them" || fail "the rerun after a timeout lost the key copy reminder"
said "boss-man-keys.tgz" || fail "the rerun after a timeout lost the key copy command"
rm -rf "$D"
if NO_COMPOSE=1 run --yes; then fail "passed without compose v2"; fi
said "Compose v2" || fail "no compose message"
if NO_DAEMON=1 run --yes; then fail "passed with no Docker daemon"; fi
said "Docker does not answer" || fail "no daemon message"
if BOSSMAN_DOCKER_SOCK="$T/no-socket" run --yes; then fail "passed with no socket"; fi
said "BOSSMAN_DOCKER_SOCK" || fail "no socket message"
# 8. The pieces around the script agree (read from the repo, no daemon): the release workflow signs and attaches the file the guides'
# pasted command downloads, from the released commit; the Install test workflow checks its signature; both guides show that command.
repo_root="$(cd "$here/.." && pwd)"
rel="$repo_root/.github/workflows/release.yml"
# shellcheck disable=SC2016 # the text searched for holds a literal $RELEASE_SHA
grep -q 'git checkout "\$RELEASE_SHA" -- scripts/install-images.sh' "$rel" || fail "release.yml does not take install-images.sh from the released commit"
# shellcheck disable=SC2016 # the text searched for holds literal $-signs
grep -q 'git checkout "\$RELEASE_SHA" -- docker-compose.images.yml .*deploy/penpot.yml$' "$rel" || fail "release.yml's required-files checkout changed: it must not name the optional script"
grep -q 'cp scripts/install-images.sh install-images.sh; sign_files+=(install-images.sh)' "$rel" || fail "release.yml does not publish and sign scripts/install-images.sh as install-images.sh"
# BOS-4148: the files attached to a release are listed once, in scripts/release-publish.sh, which the real run and the rehearsal both run
# (release.yml calls its `prepare` and `public` steps), so the attach line is searched there.
grep -q 'install-images.sh install-images.sh.sigstore.json' "$repo_root/scripts/release-publish.sh" || fail "release-publish.sh does not attach install-images.sh and its signature to the release"
grep -q 'scripts/release-publish.sh prepare' "$rel" || fail "release.yml does not run release-publish.sh prepare, which builds the file list"
grep -q 'scripts/release-publish.sh public' "$rel" || fail "release.yml does not run release-publish.sh public, which creates the release"
grep -q "pattern 'install-images.sh\*'" "$repo_root/.github/workflows/install-test.yml" || fail "install-test.yml does not download the release's install-images.sh"
# BOS-4825, BOS-4828: each pasted command, run in a plain shell (no pipefail, as on a user's terminal) while the API refuses,
# installs the newest release; when the release or script cannot be downloaded (or is cut off part-way), it runs nothing, writes
# nothing, says nothing was installed and what to do next, and ends with a non-zero exit code.
cp "$S" "$T/web/install-images.sh"
printf '#!/usr/bin/env bash\necho "192.168.7.9 172.17.0.1"\n' >"$T/bin/hostname"; chmod +x "$T/bin/hostname"
echo "" >"$T/answer"
paste() { : >"$FAKE_LOG"; rm -rf "$T/paste" "${T:?}/home" "$T/key-made" "$T/health-calls" "$T/partial-ran"; mkdir -p "$T/paste" "$T/home"; (cd "$T/paste" && BOSSMAN_INSTALL_TTY="${PASTE_TTY:-$T/answer}" bash -c "$1") >"$T/out" 2>&1 </dev/null; }
nothing_installed() {
  said "Nothing was installed: the Boss Man installer could not be downloaded. Wait a few minutes and paste the command again." || fail "a failed install download was not said in plain words: $1"
  grep -q '^docker ' "$FAKE_LOG" && fail "Docker ran after a failed download: $1"
  [ ! -e "$T/partial-ran" ] || fail "a cut-off download ran a partial script: $1"
  said "PARTIAL_SCRIPT_RAN" && fail "a cut-off download ran a partial script: $1"
  [ -z "$(find "$T/home" "$T/paste" -mindepth 1 -print -quit)" ] || fail "something was written after a failed download: $1"
}
nothing_downloaded_by_hand() {
  said "Nothing was downloaded: the newest Boss Man release could not be found." || fail "a release that could not be found was not said in plain words: $1"
  logged "releases/download" && fail "something was downloaded with no release found: $1"
  grep -q '^docker ' "$FAKE_LOG" && fail "Docker ran with no release found: $1"
  [ -z "$(find "$T/home" "$T/paste" -mindepth 1 -print -quit)" ] || fail "something was written with no release found: $1"
}
commands=0
for g in docs/35-install-from-images.md apps/site/src/guides/_shared/install/one-command.md; do
  while IFS= read -r cmd; do
    commands=$((commands + 1))
    paste "$cmd" || fail "$g: the pasted command failed: $cmd"
    said "Boss Man is running" || fail "$g: the pasted command did not finish the install: $cmd"
    logged "releases/download/v0.2.0-beta.1/images.env" || fail "$g: the pasted command did not install the newest release"
    logged "api.github.com" && fail "$g: the pasted command asked GitHub's limited API"
    [ "$(grep -c 'releases\.atom' "$FAKE_LOG")" = 1 ] || fail "$g: the release was looked up again after the command had found it"
    for mode in dns 404 partial empty; do
      if FAKE_SCRIPT_FAIL="$mode" paste "$cmd"; then fail "$g: the pasted command ended well when install-images.sh download failed ($mode)"; fi
      nothing_installed "$cmd ($mode)"
    done
    mv "$T/web/releases.atom" "$T/web/releases.atom.off"
    if paste "$cmd"; then fail "$g: the pasted command ended well with no release found"; fi
    nothing_installed "$cmd (no feed)"
    logged "releases/download" && fail "$g: something was downloaded with no release found: $cmd"
    echo "<html>no releases here</html>" >"$T/web/releases.atom"
    if paste "$cmd"; then fail "$g: the pasted command ended well with a feed that names no release"; fi
    nothing_installed "$cmd (empty feed)"
    logged "releases/download" && fail "$g: something was downloaded with no release in feed: $cmd"
    mv "$T/web/releases.atom.off" "$T/web/releases.atom"
  done < <(grep '^V=.*/install-images\.sh"' "$repo_root/$g")
done
[ "$commands" = 5 ] || fail "expected the 5 pasted commands (2 on the website, 3 in docs/35), ran $commands"
# The command in every guide: the newest release's install-images.sh, the file name release.yml publishes.
for g in docs/35-install-from-images.md apps/site/src/guides/_shared/install/one-command.md; do
  # shellcheck disable=SC2016 # the text searched for holds literal $V and $S
  grep -qF 'printf '\''%s\n'\'' "$S" | bash -s -- --version "$V"' "$repo_root/$g" || fail "$g does not show the one pasted command"
  # BOS-4137: grep reads the whole answer (no -m1) so it cannot cut curl off ("curl: (23)").
  # BOS-4828: download the script into $S before piping to bash so a failed or cut-off download never runs a partial script or exits 0.
  grep -qF "V=\$(curl -fsSL https://github.com/Leonfinn/Boss_Man/releases.atom | grep -o 'releases/tag/v[0-9][0-9A-Za-z.-]*' | head -n 1 | cut -d / -f 3); if [ -n \"\$V\" ] && S=\$(curl -fsSL \"https://github.com/Leonfinn/Boss_Man/releases/download/\$V/install-images.sh\") && [ -n \"\$S\" ]; then" "$repo_root/$g" || fail "$g's command does not download install-images.sh before running bash"
done
# BOS-4828: the two public website commands match docs/35 line for line.
diff -u <(grep '^V=.*/install-images\.sh"' "$repo_root/apps/site/src/guides/_shared/install/one-command.md") <(grep -m 2 '^V=.*/install-images\.sh"' "$repo_root/docs/35-install-from-images.md") \
  || fail "the website's two one-command lines differ from docs/35"
# BOS-4828: the first form still asks its address question on a real terminal (no BOSSMAN_INSTALL_TTY hook),
# and works under POSIX /bin/sh as well as bash.
one="$(grep -m1 '^V=.*/install-images\.sh"' "$repo_root/apps/site/src/guides/_shared/install/one-command.md")"
: >"$FAKE_LOG"; rm -rf "$T/paste" "${T:?}/home" "$T/key-made" "$T/health-calls"; mkdir -p "$T/paste" "$T/home"
printf '%s\n' "$one" >"$T/one-cmd.sh"
(cd "$T/paste" && printf '192.168.8.8\n' | env -u BOSSMAN_INSTALL_TTY script -qefc "bash '$T/one-cmd.sh'" /dev/null) >"$T/out" 2>&1 \
  || fail "the first form failed on a real pseudo-terminal"
said "Which address should the Boss Man web page listen on?" || fail "the first form did not ask its address question on a real terminal"
grep -qxF "BOSSMAN_BIND=192.168.8.8" "$T/home/boss-man/images.env" || fail "the address typed on the real terminal was not written to images.env"
# POSIX sh check (dash on Debian/Ubuntu): succeeds normally and fails cleanly on cut-off partial download.
: >"$FAKE_LOG"; rm -rf "$T/paste" "${T:?}/home" "$T/key-made" "$T/health-calls" "$T/partial-ran"; mkdir -p "$T/paste" "$T/home"
(cd "$T/paste" && BOSSMAN_INSTALL_TTY="$T/answer" sh -c "$one") >"$T/out" 2>&1 </dev/null \
  || fail "the first form failed under /bin/sh"
said "Boss Man is running" || fail "the first form did not finish under /bin/sh"
: >"$FAKE_LOG"; rm -rf "$T/paste" "${T:?}/home" "$T/key-made" "$T/health-calls" "$T/partial-ran"; mkdir -p "$T/paste" "$T/home"
if (cd "$T/paste" && FAKE_SCRIPT_FAIL=partial BOSSMAN_INSTALL_TTY="$T/answer" sh -c "$one") >"$T/out" 2>&1 </dev/null; then
  fail "the first form ended well on partial download under /bin/sh"
fi
nothing_installed "$one (sh partial)"
# BOS-4825: with no terminal, what the refusal says to type, typed into the pasted command where it says, is accepted.
follow() { # follow <command> <placeholder> <value>: sets $followed
  local option anchor
  option="$(sed -n "s/.*type '\([^']*\)' right after '.*/\1/p" "$T/out")"
  anchor="$(sed -n "s/.*' right after '\([^']*\)'.*/\1/p" "$T/out")"
  if [ -z "$option" ] || [ -z "$anchor" ]; then fail "the refusal does not say what to type and where"; fi
  [[ $1 == *"$anchor"* ]] || fail "the pasted command has no '$anchor' to type after"
  option=${option//"$2"/$3}
  followed=${1/"$anchor"/$anchor $option}
}
if PASTE_TTY="$T/no-such-terminal" paste "$one"; then fail "the pasted command went on with no address and no terminal"; fi
follow "$one" "<address>" 192.168.7.9
PASTE_TTY="$T/no-such-terminal" paste "$followed" || fail "the address advice, followed, was not accepted: $followed"
said "http://192.168.7.9:3100" || fail "the address typed as advised was not used"
mkdir -p "$T/pools/tank"
tpaste() { BOSSMAN_INSTALL_HOST=truenas BOSSMAN_INSTALL_POOLS="$T/pools" PASTE_TTY="$T/no-such-terminal" paste "$1"; }
if tpaste "$one"; then fail "TrueNAS: the pasted command went on with no folder and no terminal"; fi
follow "$one" "/mnt/<your pool>" "$T/pools/tank"
if tpaste "$followed"; then fail "TrueNAS: the pasted command went on with no address and no terminal"; fi
follow "$followed" "<address>" 192.168.7.9
tpaste "$followed" || fail "TrueNAS: the folder and address advice, followed, was not accepted: $followed"
[ -s "$T/pools/tank/boss-man/images.env" ] || fail "TrueNAS: the folder typed as advised was not used"
# The by-hand lines that fetch the two files hold to the same rule.
for g in docs/35-install-from-images.md apps/site/src/guides/_shared/install/get-the-files.md; do
  # shellcheck disable=SC2016 # the sed pattern holds a literal $(
  by_hand="$(sed -n '/^V=\$(curl .*cut -d \/ -f 3)$/,/^fi$/p' "$repo_root/$g")"
  [ -n "$by_hand" ] || fail "$g shows no by-hand download lines this test can read"
  paste "$by_hand" || fail "$g: the by-hand lines failed"
  logged "releases/download/v0.2.0-beta.1/images.env" || fail "$g: the by-hand lines did not fetch the newest release"
  mv "$T/web/releases.atom" "$T/web/releases.atom.off"
  paste "$by_hand" || fail "$g: the by-hand lines ended the reader's shell with an error"
  nothing_downloaded_by_hand "$g by hand"
  mv "$T/web/releases.atom.off" "$T/web/releases.atom"
done
rm -f "$T/bin/hostname" "$T/web/install-images.sh"; rm -rf "$T/paste" "${T:?}/home"
# BOS-4825: no pasted command asks GitHub's limited API, and each release lookup a guide shows, run as written against the feed above
# (the API refusing), names the newest release.
for g in docs/15-penpot.md docs/31-phone-notifications.md docs/33-public-portal-cloudflare.md docs/35-install-from-images.md apps/site/src/guides/_shared/install/one-command.md apps/site/src/guides/_shared/install/get-the-files.md; do
  if grep -q 'api\.github\.com' "$repo_root/$g"; then fail "$g asks GitHub's limited API, which answers one address only 60 times an hour"; fi
  found=0
  while IFS= read -r lookup; do
    found=$((found + 1))
    got="$(bash -o pipefail -c "echo \"$lookup\"" 2>&1)" || fail "$g: the release lookup failed: $got"
    [ "$got" = v0.2.0-beta.1 ] || fail "$g: the release lookup gave '$got', not the newest release"
  done < <(grep -o "\$(curl -fsSL [^ ]*releases\.atom[^ ]* | grep -o '[^']*' | head -n 1 | cut -d / -f 3)" "$repo_root/$g")
  [ "$found" -ge 1 ] || fail "$g shows no release lookup this test can read"
done
for p in install-on-linux install-on-proxmox; do
  grep -q '{{> install/one-command}}' "$repo_root/apps/site/src/guides/$p.md" || fail "$p.md does not lead with the one command"
  [ "$(grep -n 'install/one-command' "$repo_root/apps/site/src/guides/$p.md" | cut -d: -f1)" -lt "$(grep -n '^## Do it by hand' "$repo_root/apps/site/src/guides/$p.md" | cut -d: -f1)" ] || fail "$p.md shows the manual steps before the one command"
done
# BOS-3691, BOS-3735: the one command has never run on a real TrueNAS machine, so the TrueNAS site guide leads with installing as an app on
# the Apps screen (Install via YAML), says why, and does not offer the unproven one command at all. docs/35 keeps the command only as a
# labelled preview, with the folder on a pool (the script has no default folder there). When a real run shows the command working,
# change these checks.
tn="$repo_root/apps/site/src/guides/install-on-truenas.md"
grep -qF 'Install via YAML' "$tn" || fail "the TrueNAS guide does not lead with the Apps screen (Install via YAML)"
grep -q 'Why an app on the Apps screen' "$tn" || fail "the TrueNAS guide does not say why it uses the Apps screen"
grep -q 'Not yet confirmed on a real TrueNAS' "$tn" || fail "the TrueNAS guide does not say it is not yet confirmed on a real machine"
if grep -q 'install-images\.sh' "$tn"; then fail "the TrueNAS guide shows the unproven one command"; fi
grep -q '^#### Preview: the one command' "$repo_root/docs/35-install-from-images.md" || fail "docs/35 does not label the TrueNAS one command as a preview"
# shellcheck disable=SC2016 # the text searched for holds literal $S, $V and $PWD
grep -qF 'printf '\''%s\n'\'' "$S" | bash -s -- --version "$V" --dir "$PWD/boss-man"' "$repo_root/docs/35-install-from-images.md" || fail "docs/35 does not show the TrueNAS --dir command"
# BOS-4137: a placeholder in a command line pastes as a shell redirect ("syntax error near unexpected token newline"), so no guide or doc
# shows the install command with one, and no TrueNAS guide block asks the reader to paste `cd <your pool>`.
for g in docs/35-install-from-images.md docs/00-first-time-install.md apps/site/src/guides/install-on-truenas.md apps/site/src/guides/install-on-linux.md apps/site/src/guides/install-on-proxmox.md apps/site/src/guides/_shared/install/one-command.md; do
  if grep 'install-images\.sh' "$repo_root/$g" | grep '| bash' | grep '<[^<>]*>' >/dev/null; then fail "$g: an install-images.sh command line has a <placeholder> in it"; fi
done
if grep -qE '^(cd|mkdir -p) <' "$repo_root/docs/35-install-from-images.md" "$tn"; then fail "docs/35 or the TrueNAS guide has a cd or mkdir command with a <placeholder>"; fi
# The guides name the same two Proxmox settings the script's sentence names.
grep -qF 'Options → Features, tick Nesting and keyctl' "$S" || fail "the script's LXC sentence changed: update the guides"
for g in docs/35-install-from-images.md docs/32-proxmox.md; do grep -q 'Nesting' "$repo_root/$g" || fail "$g does not name the Nesting setting"; done
grep -q 'Nesting' "$repo_root/apps/site/src/guides/install-on-proxmox.md" || fail "the Proxmox guide does not name the Nesting setting"
# Changing BOSSMAN_NETGUARD in images.env does not reach the running launcher (compose owns only the updater), so each place that says
# how to switch it to auto also says to remove the launcher first.
for g in docs/35-install-from-images.md docs/32-proxmox.md apps/site/src/guides/install-on-proxmox.md; do grep -qF 'docker rm -f boss-man-launcher' "$repo_root/$g" || fail "$g does not say to remove the launcher after changing BOSSMAN_NETGUARD"; done
# 9. The release step's script handling, run for real on a small git repo (BOS-4145): from 0.1.0-beta.5 on, a commit lacking
# scripts/install-images.sh is refused (fails, not a notice); manual runs (workflow_dispatch) for 0.1.0-beta.4 and older keep
# the legacy path without the script. The snippet is cut out of release.yml itself so this tests what the workflow runs.
# BOS-2300: during GitHub's pre-review CI ("workflows from main"), release.yml is main's pre-edit copy; skip only the
# release.yml snippet cut there (scripts/release-install-script.test.sh still tests the helper directly).
head_subj=""
if [ -e "$repo_root/.git" ]; then head_subj="$(git -C "$repo_root" log -1 --format=%s)"; fi
if [ "$head_subj" != "GitHub CI before review (workflows from main)" ]; then
  snippet="$T/release-snippet.sh"
  { echo 'set -euo pipefail'; sed -n '/^ *install_script=""$/,/^ *fi$/p' "$rel"; } >"$snippet"
  grep -q 'release-install-script.sh check-commit' "$snippet" || fail "could not cut the script-handling lines out of release.yml"
  G="$T/rel-repo"; mkdir -p "$G/scripts"
  git -C "$G" init -q
  git -C "$G" -c user.email=t@example.com -c user.name=t commit -q --allow-empty -m old
  old_sha="$(git -C "$G" rev-parse HEAD)"
  echo '#!/bin/sh' >"$G/scripts/install-images.sh"; git -C "$G" add scripts/install-images.sh
  git -C "$G" -c user.email=t@example.com -c user.name=t commit -q -m new
  new_sha="$(git -C "$G" rev-parse HEAD)"
  cp "$here/release-install-script.sh" "$G/scripts/release-install-script.sh"
  # The folder is left at the newer head, as the workflow's checkout is main's head: the file is on disk but not in the old commit.
  if ( cd "$G" && GITHUB_EVENT_NAME=workflow_dispatch VERSION=0.1.0-beta.5 RELEASE_SHA="$old_sha" bash -c '. "$1"; echo "script=$install_script"' _ "$snippet" ) >"$T/beta5-old.out" 2>&1; then
    fail "release.yml must fail (not pass) for 0.1.0-beta.5 when commit lacks scripts/install-images.sh: $(cat "$T/beta5-old.out")"
  fi
  grep -q '::error ' "$T/beta5-old.out" || fail "0.1.0-beta.5 refusal did not emit ::error:: $(cat "$T/beta5-old.out")"
  ( cd "$G" && GITHUB_EVENT_NAME=workflow_dispatch VERSION=0.1.0-beta.4 RELEASE_SHA="$old_sha" bash -c '. "$1"; [ -z "$install_script" ] && echo "no script"' _ "$snippet" ) >"$T/old.out" 2>&1 || fail "manual 0.1.0-beta.4 release failed for a commit with no install script: $(cat "$T/old.out")"
  grep -q '^no script$' "$T/old.out" || fail "a commit with no install script was treated as having one: $(cat "$T/old.out")"
  grep -q '::notice ' "$T/old.out" || fail "a legacy beta.4 release without the script did not emit a notice: $(cat "$T/old.out")"
  ( cd "$G" && GITHUB_EVENT_NAME=workflow_dispatch VERSION=0.1.0-beta.5 RELEASE_SHA="$new_sha" bash -c '. "$1"; echo "script=$install_script"' _ "$snippet" ) >"$T/new.out" 2>&1 || fail "the release step failed for a commit with the install script: $(cat "$T/new.out")"
  grep -q '^script=install-images.sh$' "$T/new.out" || fail "a commit with the install script did not pick it: $(cat "$T/new.out")"
fi
# 10. The pasted command is `curl ... | bash`: bash reads the script from the pipe as it runs, so a program that reads the same standard
# input would swallow the rest of the script (Rex's review). The fake `docker compose run` and `up` read their input to the end here;
# the piped script must still make the keys, start the stack, wait for the server and say it is running.
rm -rf "$D" "$T/key-made"; : >"$FAKE_LOG"; rm -f "$T/health-calls"
# shellcheck disable=SC2002 # a pipe on purpose: the same way `curl ... | bash` hands the script to bash
cat "$S" | FAKE_READS_STDIN=1 bash -s -- --dir "$D" --host 192.168.2.2 >"$T/out" 2>&1 || fail "the piped script failed"
said "Boss Man is running" || fail "the piped script did not reach its last message: a program read the rest of the script from the pipe"
logged "run --rm setup" || fail "the piped script did not make the keys"
logged " up -d" || fail "the piped script did not start the stack"
# 11. A Proxmox LXC container (BOS-3691). A runtime refusal while the keys are made or the stack starts is explained with the Proxmox
# setting; a failed download is not (it is the internet, not the container); a plain host never gets the LXC words; a new install
# sets BOSSMAN_NETGUARD=enforce and says so; a rerun keeps images.env as it is.
rm -rf "$D" "$T/key-made"
# First, the early probe: a refusal to start a throwaway container stops the command before anything is made, asked or downloaded.
if BOSSMAN_INSTALL_HOST=lxc FAKE_PROBE_FAIL=1 run --host 127.0.0.1; then fail "the LXC probe passed although Docker could not start a container"; fi
said "Options → Features" || fail "the LXC probe's refusal did not name the Proxmox setting"
said "tick Nesting and keyctl" || fail "the LXC probe's sentence does not name Nesting and keyctl"
[ ! -e "$D" ] || fail "the LXC probe's refusal left a folder behind"
grep -qE 'curl|compose --env-file' "$FAKE_LOG" && fail "something was downloaded or run before the LXC probe's refusal: $(cat "$FAKE_LOG")"
# A failed download of the test image is not the container's fault: the install goes on to its own steps.
if BOSSMAN_INSTALL_HOST=lxc FAKE_PULL_FAIL=1 run --host 127.0.0.1; then fail "passed with a failed download"; fi
logged "run --rm hello-world" || fail "the LXC probe did not run"
said "Options → Features" && fail "a failed download of the probe image was blamed on the LXC container"
rm -rf "$D" "$T/key-made"
if BOSSMAN_INSTALL_HOST=lxc FAKE_RUNTIME_FAIL=1 run --host 127.0.0.1; then fail "passed when Docker could not start a container in an LXC container"; fi
said "Options → Features" || fail "no Proxmox setting named for an LXC container that cannot start a container"
said "Nesting and keyctl" || fail "the sentence does not name Nesting and keyctl"
said "making the keys failed" && fail "the generic keys message was shown instead of the LXC sentence"
logged " up -d" && fail "started although the keys step failed"
rm -rf "$D" "$T/key-made"
if BOSSMAN_INSTALL_HOST=lxc FAKE_PULL_FAIL=1 run --host 127.0.0.1; then fail "passed with a failed download"; fi
said "Options → Features" && fail "a failed download was blamed on the LXC container"
said "making the keys failed" || fail "a failed download did not get the generic message"
rm -rf "$D" "$T/key-made"
if FAKE_RUNTIME_FAIL=1 run --host 127.0.0.1; then fail "passed when Docker could not start a container"; fi
said "Options → Features" && fail "a plain host got the LXC words"
# The start command fails after the keys were made: the same sentence (a plain host gets the generic one).
rm -rf "$D" "$T/key-made"
if BOSSMAN_INSTALL_HOST=lxc FAKE_UP_RUNTIME_FAIL=1 run --host 127.0.0.1; then fail "passed when the start command could not start a container in an LXC container"; fi
said "Options → Features" || fail "the start command's runtime refusal got no Proxmox setting"
rm -rf "$D" "$T/key-made"
if FAKE_UP_RUNTIME_FAIL=1 run --host 127.0.0.1; then fail "passed when the start command failed"; fi
said "the start command failed" || fail "a plain host's start failure lost its generic message"
# A new LXC install sets the guard to enforce and says so; a plain host gets neither; a rerun leaves images.env alone.
rm -rf "$D" "$T/key-made"
BOSSMAN_INSTALL_HOST=lxc run --host 127.0.0.1 || fail "an LXC first run failed"
grep -qxF "BOSSMAN_NETGUARD=enforce" "$D/images.env" || fail "an LXC install did not set BOSSMAN_NETGUARD=enforce"
said "images.env says BOSSMAN_NETGUARD=enforce" || fail "an LXC install did not say the guard is on enforce"
said "Settings → Server and runner → Runner" || fail "the LXC note does not say where to see the guard"
cp "$D/images.env" "$T/env.before"
BOSSMAN_INSTALL_HOST=lxc run || fail "an LXC rerun failed"
cmp -s "$T/env.before" "$D/images.env" || fail "an LXC rerun changed images.env"
rm -rf "$D" "$T/key-made"
run --host 127.0.0.1 || fail "a plain run failed"
grep -q 'NETGUARD' "$D/images.env" && fail "a plain host got a BOSSMAN_NETGUARD line"
said "LXC" && fail "a plain host got the LXC note"
# Docker that does not answer, in an LXC container: names Nesting and keyctl.
rm -rf "$D" "$T/key-made"
if BOSSMAN_INSTALL_HOST=lxc NO_DAEMON=1 run --yes; then fail "passed with no Docker daemon in an LXC container"; fi
said "tick Nesting and keyctl" || fail "no LXC words for a Docker that does not answer"
# The host is found by itself, not only by the hook: PID 1's environment (no systemd-detect-virt here) is read by the real detection,
# so the hook is left out and a fake systemd-detect-virt answers instead.
# shellcheck disable=SC2016 # the fake's text holds a literal $1
printf '#!/usr/bin/env bash\n[ "$1" = --container ] && echo "${FAKE_VIRT:-none}"\n' >"$T/bin/systemd-detect-virt"; chmod +x "$T/bin/systemd-detect-virt"
rm -rf "$D" "$T/key-made"
( unset BOSSMAN_INSTALL_HOST; FAKE_VIRT=lxc run --host 127.0.0.1 ) || fail "a run on a host that reports lxc failed"
grep -qxF "BOSSMAN_NETGUARD=enforce" "$D/images.env" || fail "systemd-detect-virt saying lxc was not noticed"
rm -rf "$D" "$T/key-made"
( unset BOSSMAN_INSTALL_HOST; FAKE_VIRT=docker run --host 127.0.0.1 ) || fail "a run on a host that reports docker failed"
grep -q 'NETGUARD' "$D/images.env" && fail "a Docker container was taken for an LXC container"
# BOS-4186: a normal user cannot open PID 1's environment; the script must say nothing about it. Whether it can be opened is asked by
# opening it, not by test -r: here the file is owned by this user with mode 0400, so -r says yes and the open is still refused. As
# root the open works and this line cannot fail; the gate and the runner run as a normal user.
# test-lines-ok: this only asks "can the file be opened"; the refusal is the answer, not a failure of the test
if { : </proc/1/environ; } 2>/dev/null; then :; else
  ! grep -qF 'Permission denied' "$T/out" || fail "a normal user saw 'Permission denied' for PID 1's environment"
fi
rm -f "$T/bin/systemd-detect-virt"
# 12. TrueNAS (BOS-3691): no default folder (the home folder is on the boot disk), asked for like the address; the answer must be on a
# pool; Docker not answering names the Apps pool setting; with no terminal and no --dir nothing is made. The pools folder is a test
# folder (BOSSMAN_INSTALL_POOLS), so nothing is made in the real /mnt.
POOLS="$T/mnt"; mkdir -p "$POOLS/tank"
trun() { : >"$FAKE_LOG"; rm -f "$T/health-calls"; BOSSMAN_INSTALL_HOST=truenas BOSSMAN_INSTALL_POOLS="$POOLS" BOSSMAN_INSTALL_TTY="$T/no-such-terminal" "$S" "$@" >"$T/out" 2>&1 </dev/null; }
rm -rf "$D" "$T/key-made"
if trun --host 127.0.0.1; then fail "TrueNAS: a run with no folder and no terminal went on"; fi
said "no terminal to ask for the folder on" || fail "TrueNAS: no sentence for a missing folder"
said "--dir /mnt/<your pool>/boss-man" || fail "TrueNAS: the refusal does not show how to give the folder"
[ ! -e "$T/home/boss-man" ] || fail "TrueNAS: the home folder was used"
grep -qE 'docker compose (--env-file|run|up)' "$FAKE_LOG" && fail "TrueNAS: something ran before the refusal"
# Also refused: a folder made straight in /mnt (the 'cd <your pool>' was skipped), a pool that does not exist (a typo), a pool's top,
# a hidden folder and a double slash. Each would otherwise be made on the boot disk, so none may be made.
for bad in /root/boss-man "$T/home/boss-man" "$POOLS/.ix-apps/app_configs/boss-man" "$POOLS/.ix-apps" "$POOLS" "$POOLS/tank/../../x" boss-man \
  "$POOLS/boss-man" "$POOLS/tnak/boss-man" "$POOLS/tank" "$POOLS/.hidden/boss-man" "$POOLS//tank/boss-man"; do
  if trun --host 127.0.0.1 --dir "$bad"; then fail "TrueNAS: accepted the folder $bad"; fi
  said "Nothing was made" || fail "TrueNAS: no refusal sentence for $bad"
  grep -qE 'docker compose (--env-file|run|up)' "$FAKE_LOG" && fail "TrueNAS: something ran for $bad"
done
for made in boss-man tnak .hidden; do [ ! -e "$POOLS/$made" ] || fail "TrueNAS: a refused folder was made in the pools folder: $made"; done
# --yes never asks, and the folder has no default: with no --dir it refuses (even with a terminal to ask on).
echo "$POOLS/tank/boss-man" >"$T/answer"
if BOSSMAN_INSTALL_HOST=truenas BOSSMAN_INSTALL_POOLS="$POOLS" BOSSMAN_INSTALL_TTY="$T/answer" "$S" --yes >"$T/out" 2>&1 </dev/null; then fail "TrueNAS: --yes with no folder went on"; fi
said "--yes never asks a question" || fail "TrueNAS: no sentence for --yes with no folder"
[ ! -e "$POOLS/tank/boss-man" ] || fail "TrueNAS: --yes made the folder"
# A folder on a pool: made, and the install goes through; nothing lands in the home folder.
trun --host 127.0.0.1 --dir "$POOLS/tank/apps/boss-man" || fail "TrueNAS: a folder on a pool failed: $(cat "$T/out")"
[ -s "$POOLS/tank/apps/boss-man/images.env" ] || fail "TrueNAS: images.env is not in the folder asked for"
grep -q 'NETGUARD' "$POOLS/tank/apps/boss-man/images.env" && fail "TrueNAS got a BOSSMAN_NETGUARD line"
# Asked for on a terminal (the pools are listed): the answer is used; an answer off the pools is refused.
rm -rf "$POOLS/tank/apps"
echo "$POOLS/tank/boss-man" >"$T/answer"
: >"$FAKE_LOG"; BOSSMAN_INSTALL_HOST=truenas BOSSMAN_INSTALL_POOLS="$POOLS" BOSSMAN_INSTALL_TTY="$T/answer" "$S" --host 127.0.0.1 >"$T/out" 2>&1 </dev/null || fail "TrueNAS: the folder given on the terminal failed: $(cat "$T/out")"
said "Which folder should Boss Man live in" || fail "TrueNAS: the folder question was not shown"
said "tank" || fail "TrueNAS: the pools were not listed in the question"
[ -s "$POOLS/tank/boss-man/images.env" ] || fail "TrueNAS: the folder typed on the terminal was not used"
echo "/tmp/elsewhere" >"$T/answer"
if BOSSMAN_INSTALL_HOST=truenas BOSSMAN_INSTALL_POOLS="$POOLS" BOSSMAN_INSTALL_TTY="$T/answer" "$S" --host 127.0.0.1 >"$T/out" 2>&1 </dev/null; then fail "TrueNAS: a folder off the pools was accepted from the question"; fi
said "is not on a storage pool" || fail "TrueNAS: an answer off the pools was not refused"
# Docker not answering, or not installed, on TrueNAS names the setting.
if NO_DAEMON=1 trun --host 127.0.0.1 --dir "$POOLS/tank/x"; then fail "TrueNAS: passed with no Docker daemon"; fi
said "Apps → Configuration → Choose Pool" || fail "TrueNAS: no hint for Docker that does not answer"
[ ! -e "$POOLS/tank/x" ] || fail "TrueNAS: a folder was made before Docker was checked"
# --help names the TrueNAS folder rule.
"$S" --help | grep 'TrueNAS' >/dev/null || fail "--help does not mention TrueNAS"
# --help works with nothing installed and prints the options.
"$S" --help | grep -- '--host' >/dev/null || fail "--help does not list --host"

# 13. Public --host warning (BOS-4208): warn on public IPv4 or 0.0.0.0 with public hostname -I; silent on private, loopback, link-local, Tailscale.
rm -rf "$D" "$T/key-made"
run --host 203.0.113.10 || fail "a run with a public IPv4 failed"
said "WARNING: 203.0.113.10 resolves to a public internet address (203.0.113.10)." || fail "no public-address warning for 203.0.113.10"
said "plain HTTP on the internet" || fail "public-address warning does not explain plain HTTP risk"
said "One-time setup code: ABCD-EFGH-JKLM-NPQR" || fail "public-host run did not print the setup code"
for priv in 127.0.0.1 10.0.0.5 172.16.0.5 192.168.10.20 169.254.1.2 100.64.1.2 100.100.100.100; do
  rm -rf "$D" "$T/key-made"
  run --host "$priv" || fail "a run with private/Tailscale address $priv failed"
  said "WARNING:" && fail "private/Tailscale address $priv triggered the public-host warning"
done
# 0.0.0.0 inspects hostname -I: warn when a public address is present, stay silent when only private addresses are present.
cat >"$T/bin/hostname" <<'FAKE'
#!/usr/bin/env bash
echo "${FAKE_HOST_IPS:-192.168.1.20 172.17.0.1}"
FAKE
chmod +x "$T/bin/hostname"
rm -rf "$D" "$T/key-made"
FAKE_HOST_IPS="198.51.100.5 172.17.0.1" run --host 0.0.0.0 || fail "0.0.0.0 with public IP failed"
said "WARNING: 0.0.0.0 resolves to a public internet address (198.51.100.5)." || fail "0.0.0.0 with public IP did not warn"
rm -rf "$D" "$T/key-made"
FAKE_HOST_IPS="192.168.1.20 172.17.0.1" run --host 0.0.0.0 || fail "0.0.0.0 with private IPs failed"
said "WARNING:" && fail "0.0.0.0 with only private IPs triggered the public-host warning"
rm -f "$T/bin/hostname"
# A host name is looked up: a public answer warns, a private one does not.
cat >"$T/bin/getent" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  *public.example.com) echo "203.0.113.20 STREAM public.example.com" ;;
  *home.example.com) echo "192.168.1.30 STREAM home.example.com" ;;
  *) exit 2 ;;
esac
FAKE
chmod +x "$T/bin/getent"
rm -rf "$D" "$T/key-made"
run --host public.example.com || fail "a host name with a public address failed"
said "WARNING: public.example.com resolves to a public internet address (203.0.113.20)." || fail "a host name with a public address did not warn"
rm -rf "$D" "$T/key-made"
run --host home.example.com || fail "a host name with a private address failed"
said "WARNING:" && fail "a host name with a private address triggered the public-host warning"
rm -f "$T/bin/getent"

# 14. Memory (BOS-4989): a machine under 7.5 GB is told its figure and that the install still goes ahead, in stronger words under 2 GB;
# at 7.5 GB or more, or when the total cannot be read or is zero, there is no memory warning. A container limit below the host's RAM
# is used. When Docker says it has no memory limit support, one plain-words note explains the repeated Docker warnings, after any
# low-memory warning; a swap-limit-only warning does not trigger it.
mk_mem() { printf 'MemTotal:       %s kB\n' "$1" >"$2"; }
mk_mem 3984589 "$T/meminfo-3.8"
mk_mem 524288 "$T/meminfo-0.5"
mk_mem 65536 "$T/meminfo-0.06"
mk_mem 2097152 "$T/meminfo-2"
mk_mem 2097151 "$T/meminfo-under-2"
mk_mem 7864319 "$T/meminfo-under-7.5"
mk_mem 7864320 "$T/meminfo-7.5"
mk_mem 8074035 "$T/meminfo-7.7"
mk_mem 16777216 "$T/meminfo-16"
mk_mem 0 "$T/meminfo-zero"
size="What size to choose: https://bossman.website/guides/install-boss-man#what-machine-do-i-need"
m1() { printf 'install-images: WARNING: this machine has %s GB of memory, and we recommend at least 8 GB. An agent may be slow or stop part-way. The install carries on, and you can try one small task. %s' "$1" "$size"; }
m2() { printf 'install-images: WARNING: this machine has %s GB of memory, and we recommend at least 8 GB. Boss Man may be very slow or not start at all. The install carries on, but a bigger machine is the better choice. %s' "$1" "$size"; }
m3="install-images: NOTE: this machine's Docker can't limit how much memory Boss Man uses. If memory runs out, an agent or Boss Man itself may stop. You don't need to do anything now. Docker may print messages below that start \"Your kernel does not support memory\": they mean the same thing."
line() { grep -qxF -- "$1" "$T/out"; }
for c in "3.8 m1 3.8" "2 m1 2" "under-7.5 m1 7.4" "under-2 m2 1.9" "0.5 m2 0.5" "0.06 m2 less_than_0.1"; do
  read -r file msg figure <<<"$c"
  figure="${figure//_/ }"
  rm -rf "$D" "$T/key-made"
  BOSSMAN_INSTALL_MEMINFO="$T/meminfo-$file" run --host 192.168.1.50 || fail "a run with the $file memory file failed"
  line "$("$msg" "$figure")" || fail "the $file memory file did not print the $msg warning with $figure GB"
  [ "$(grep -c 'this machine has' "$T/out")" = 1 ] || fail "the $file memory file did not print exactly one memory warning"
  said "Boss Man is running" || fail "a machine with the $file memory file did not finish installing"
done
for file in 7.5 7.7 16; do
  rm -rf "$D" "$T/key-made"
  BOSSMAN_INSTALL_MEMINFO="$T/meminfo-$file" run --host 192.168.1.50 || fail "a run on a $file GB machine failed"
  said "this machine has" && fail "a $file GB machine got a memory warning"
done
rm -rf "$D" "$T/key-made"
BOSSMAN_INSTALL_MEMINFO="$T/meminfo-16" run --host 192.168.1.50 || fail "a run on a 16 GB machine failed"
said "this machine has" && fail "a 16 GB machine got a memory warning"
rm -rf "$D" "$T/key-made"
BOSSMAN_INSTALL_MEMINFO="$T/meminfo-zero" run --host 192.168.1.50 || fail "a run with a zero memory total failed"
said "this machine has" && fail "a zero memory total got a memory warning"
rm -rf "$D" "$T/key-made"
BOSSMAN_INSTALL_MEMINFO="$T/no-such-meminfo" run --host 192.168.1.50 || fail "a run with no readable memory file failed"
said "this machine has" && fail "a missing memory total got a memory warning"
# A container memory limit below the host's memory is the machine's memory (an LXC without lxcfs).
mkdir -p "$T/cgroup-3gb" "$T/cgroup-max"
printf '3221225472\n' >"$T/cgroup-3gb/memory.max"
printf 'max\n' >"$T/cgroup-max/memory.max"
rm -rf "$D" "$T/key-made"
BOSSMAN_INSTALL_MEMINFO="$T/meminfo-16" BOSSMAN_INSTALL_CGROUP="$T/cgroup-3gb" run --host 192.168.1.50 || fail "a run in a 3 GB container failed"
line "$(m1 3)" || fail "a container memory limit below the host's RAM was not used"
rm -rf "$D" "$T/key-made"
BOSSMAN_INSTALL_MEMINFO="$T/meminfo-16" BOSSMAN_INSTALL_CGROUP="$T/cgroup-max" run --host 192.168.1.50 || fail "a run with an unlimited cgroup failed"
said "this machine has" && fail "an unlimited cgroup limit was treated as a small memory figure"
# Docker warning: no memory limit support gets one plain-words note; swap-limit-only does not.
rm -rf "$D" "$T/key-made"
BOSSMAN_INSTALL_MEMINFO="$T/meminfo-16" FAKE_NO_MEMORY_LIMIT=1 run --host 192.168.1.50 || fail "a run on a machine with no memory limit support failed"
line "$m3" || fail "no plain-words note when Docker reports no memory limit support"
[ "$(grep -cxF -- "$m3" "$T/out")" = 1 ] || fail "the memory-limits note was not printed exactly once"
said "Boss Man is running" || fail "a machine without memory limit support did not finish installing"
rm -rf "$D" "$T/key-made"
BOSSMAN_INSTALL_MEMINFO="$T/meminfo-3.8" FAKE_NO_MEMORY_LIMIT=1 run --host 192.168.1.50 || fail "a small machine with no memory limit support failed"
warning_at="$(grep -nxF -- "$(m1 3.8)" "$T/out" | cut -d: -f1)"
note_at="$(grep -nxF -- "$m3" "$T/out" | cut -d: -f1)"
[ "${note_at:-0}" -gt "${warning_at:-999999}" ] || fail "the memory-limits note did not follow the low-memory warning"
rm -rf "$D" "$T/key-made"
BOSSMAN_INSTALL_MEMINFO="$T/meminfo-16" FAKE_NO_SWAP_LIMIT=1 run --host 192.168.1.50 || fail "a run on a machine with no swap limit support failed"
said "Docker can't limit" && fail "a swap-limit-only warning triggered the no-memory-limits note"

echo "install-images-script.test.sh: ok"
