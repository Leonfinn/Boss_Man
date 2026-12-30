#!/usr/bin/env bash
# Tests for scripts/qa-update-test.sh (BOS-5090): fake docker and curl, no network. The compose file it edits is the real one.
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$REPO_ROOT/scripts/qa-update-test.sh"
S="$(mktemp -d)"; trap 'rm -rf "$S"' EXIT; export S
fail() { echo "qa-update-test.test.sh: FAIL: $*" >&2; exit 1; }

mkdir -p "$S/bin" "$S/candidate" "$S/published" "$S/run"
# Fake curl: `curl -fsSL -o <file> <url>` answers with the published release's file of that name.
cat >"$S/bin/curl" <<'EOF'
#!/usr/bin/env bash
echo "$4" >>"$S/urls"
cp "$S/published/${4##*/}" "$3"
EOF
cat >"$S/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$S/docker-args"
EOF
chmod +x "$S/bin/curl" "$S/bin/docker"
cp "$REPO_ROOT/docker-compose.images.yml" "$REPO_ROOT/scripts/install-images.sh" "$S/published/"
for f in images.env release.json release.json.sigstore.json; do echo "published $f" >"$S/published/$f"; done
printf '{\n  "schema": 1,\n  "version": "0.1.0-beta.9"\n}\n' >"$S/candidate/release.json"
echo sig >"$S/candidate/release.json.sigstore.json"
printf 'BOSSMAN_VERSION=0.1.0-beta.9\nBOSSMAN_UPDATER_REPO=acme/boss-man\n' >"$S/candidate/images.env"

run() { (cd "$S/run" && PATH="$S/bin:$PATH" QA_DOWNLOAD_BASE=https://example.com "$SCRIPT" "$@" 2>&1); }

# What cannot work is refused before anything is made or started.
for bad in "0.1.0-beta.9 $S/candidate 0.1.0-beta.8 localhost" "0.1.0-beta.9 $S/candidate 0.1.0-beta.8 127.0.0.1" \
  "0.1.0-beta.10 $S/candidate 0.1.0-beta.8 192.0.2.10" "0.1.0-beta.9 $S/published 0.1.0-beta.8 192.0.2.10" "../x $S/candidate 0.1.0-beta.8 192.0.2.10"; do
  # shellcheck disable=SC2086 # the words of $bad are the arguments
  if out="$(run $bad)"; then fail "should refuse: $bad: $out"; fi
  [ -z "$(ls -A "$S/run")" ] || fail "a refusal must make nothing: $bad"
done
[ ! -e "$S/docker-args" ] || fail "a refusal must start nothing"

out="$(run v0.1.0-beta.9 "$S/candidate" 0.1.0-beta.8 192.0.2.10)" || fail "should prepare the test: $out"
W="$S/run/qa-update-0.1.0-beta.9"
M="$W/mirror"
grep -qx "https://example.com/acme/boss-man/releases/download/v0.1.0-beta.8/docker-compose.images.yml" "$S/urls" || fail "should download the previous release: $(cat "$S/urls")"
grep -q '"tag_name":"v0.1.0-beta.9","prerelease":true,"draft":false' "$M/repos/acme/boss-man/releases" || fail "the list should offer the candidate"
cmp -s "$S/candidate/release.json" "$M/acme/boss-man/releases/download/v0.1.0-beta.9/release.json" || fail "the candidate's release.json should be served as it is"
cmp -s "$S/published/release.json" "$M/acme/boss-man/releases/download/v0.1.0-beta.8/release.json" || fail "the previous release's should be there too"
C="$W/previous/docker-compose.images.yml"
for line in '      UPDATER_GITHUB_BASE: "http://192.0.2.10:8765"' '      UPDATER_ALLOWED_HOSTS: "192.0.2.10"' \
  '        BOSSMAN_RELEASE_API=http://192.0.2.10:8765' '        BOSSMAN_RELEASE_DOWNLOAD=http://192.0.2.10:8765'; do
  [ "$(grep -cxF -- "$line" "$C")" = 1 ] || fail "the compose file should hold once: $line"
done
# Those four lines are the whole change.
[ "$(diff "$S/published/docker-compose.images.yml" "$C" | grep -c '^[<>]')" = 4 ] || fail "only four lines should be added"
case "$out" in *"temporary folder"*) fail "nothing to repair here: $out" ;; esac
grep -qF "run -d --name qa-release-mirror --restart unless-stopped -p 8765:80 -v $M:/www:ro busybox httpd -f -h /www" "$S/docker-args" || fail "should serve the folder: $(cat "$S/docker-args")"
case "$out" in *"BOSSMAN_INSTALL_FILES=\"$W/previous\" bash \"$W/install-images.sh\" --version \"0.1.0-beta.8\""*) ;; *) fail "should print the install command: $out" ;; esac

# It never writes over an earlier run.
if out="$(run 0.1.0-beta.9 "$S/candidate" 0.1.0-beta.8 192.0.2.10)"; then fail "should not write over a run: $out"; fi

# A host name with capitals is allowed in the form the updater compares.
rm -rf "$W"
out="$(run 0.1.0-beta.9 "$S/candidate" 0.1.0-beta.8 QA-Box.Example.com)" || fail "should take a host name: $out"
grep -qxF '      UPDATER_ALLOWED_HOSTS: "qa-box.example.com"' "$C" || fail "the allowed host should be lower case: $(grep ALLOWED "$C")"

# A previous release whose updater has no temporary folder gets one, in the updater only, and the run says so.
rm -rf "$W"
grep -v '^    tmpfs: \["/tmp:' "$REPO_ROOT/docker-compose.images.yml" >"$S/published/docker-compose.images.yml"
out="$(run 0.1.0-beta.9 "$S/candidate" 0.1.0-beta.7 192.0.2.10)" || fail "should repair an old compose file: $out"
[ "$(diff "$S/published/docker-compose.images.yml" "$C" | grep -c '^[<>]')" = 5 ] || fail "five lines should be added to an old file"
[ "$(awk '/^  [^ #]/ { s = $0 } /^    tmpfs: \["\/tmp:size=16m,mode=1777"\]$/ { print s }' "$C")" = "  updater:" ] || fail "the temporary folder belongs to the updater alone"
case "$out" in *"Update button of 0.1.0-beta.7 cannot work as published"*) ;; *) fail "should say it repaired the copy: $out" ;; esac

# A compose file laid out another way is left alone, and nothing is served.
rm -rf "$W"; : >"$S/docker-args"
echo "services: {}" >"$S/published/docker-compose.images.yml"
if out="$(run 0.1.0-beta.9 "$S/candidate" 0.1.0-beta.8 192.0.2.10)"; then fail "should refuse an unknown layout: $out"; fi
[ ! -s "$S/docker-args" ] || fail "nothing should be served for an unknown layout"

echo "qa-update-test.test.sh: ok"
