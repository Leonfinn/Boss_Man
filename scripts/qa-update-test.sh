#!/usr/bin/env bash
# BOS-5090: lets QA press Install on the previous release and get a candidate that is not published yet, on a test machine
# with no Boss Man on it. It serves a two-file copy of "the releases" from this machine and points a fresh install of the
# previous release at it; the signature and image checks stay the real ones. It installs nothing itself.
#   qa-update-test.sh <candidate-version> <candidate-files-folder> <previous-version> <this-machine's-address> [port]
# The address is the one other containers reach this machine by (its network address, never localhost). QA_DOWNLOAD_BASE
# (default https://github.com) is where the previous release is downloaded from.
set -euo pipefail

die() { echo "qa-update-test: $*" >&2; exit 1; }
if [ $# -lt 4 ] || [ $# -gt 5 ]; then die "usage: qa-update-test.sh <candidate-version> <candidate-files-folder> <previous-version> <this-machine's-address> [port]"; fi
version="${1#v}" candidate="$2" previous="${3#v}" address="$4" port="${5:-8765}"
address="${address,,}" # the updater lower-cases a host name before it looks it up in UPDATER_ALLOWED_HOSTS
semver='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$'
[[ $version =~ $semver ]] || die "'$version' is not a version such as 0.1.0-beta.8"
[[ $previous =~ $semver ]] || die "'$previous' is not a version such as 0.1.0-beta.7"
[[ $address =~ ^[A-Za-z0-9.-]+$ ]] || die "'$address' is not a host name or an IPv4 address"
case "$address" in localhost | 127.* | 0.0.0.0) die "'$address' means 'this container' inside a container. Give this machine's network address." ;; esac
[[ $port =~ ^[0-9]{1,5}$ ]] || die "'$port' is not a port number"
for f in release.json release.json.sigstore.json images.env; do
  [ -f "$candidate/$f" ] || die "$candidate/$f is missing: give the folder the candidate's files were copied to"
done
grep -Eq "\"version\"[[:space:]]*:[[:space:]]*\"${version//./\\.}\"" "$candidate/release.json" || die "$candidate/release.json is not version $version"
repo="$(sed -n 's/^BOSSMAN_UPDATER_REPO=//p' "$candidate/images.env" | tr -d '\r' | head -n 1)"
[[ $repo =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*/[A-Za-z0-9_-][A-Za-z0-9._-]*$ ]] || die "$candidate/images.env names no GitHub repository (BOSSMAN_UPDATER_REPO)"
command -v docker >/dev/null 2>&1 || die "docker is not installed"

work="$PWD/qa-update-$version"
[ ! -e "$work" ] || die "$work exists already. Move it away, or run this from another folder."
downloads="${QA_DOWNLOAD_BASE:-https://github.com}/$repo/releases/download/v$previous"
mirror="$work/mirror" files="$work/previous"
compose=docker-compose.images.yml
mkdir -p "$files" "$mirror/repos/$repo" "$mirror/$repo/releases/download/v$version" "$mirror/$repo/releases/download/v$previous"
fetch() { curl -fsSL -o "$1" "$downloads/$2" || die "could not download $downloads/$2. Is $previous a published release?"; }
fetch "$files/$compose" "$compose"
fetch "$files/images.env" images.env
fetch "$work/install-images.sh" install-images.sh
for f in release.json release.json.sigstore.json; do
  cp "$candidate/$f" "$mirror/$repo/releases/download/v$version/$f"
  fetch "$mirror/$repo/releases/download/v$previous/$f" "$f"
done

pre=false; case "$version" in *-*) pre=true ;; esac
printf '[{"tag_name":"v%s","prerelease":%s,"draft":false,"published_at":"%s","html_url":"https://github.com/%s/releases/tag/v%s","body":"QA update test: not published yet.","assets":[{"name":"release.json"}]}]\n' \
  "$version" "$pre" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$repo" "$version" >"$mirror/repos/$repo/releases"

# Up to 0.1.0-beta.7 the updater had no temporary folder, so it could not check any signature and its button could not work.
repair=0
updater="$(awk '/^  updater:$/ { on = 1; next } on && /^  [^ #]/ { on = 0 } on' "$files/$compose")"
case $'\n'"$updater" in *$'\n    tmpfs:'*) ;; *) repair=1 ;; esac

# The updater reads its own two settings; the server it makes reads the other two, from the block the updater builds it from.
url="http://$address:$port"
awk -v url="$url" -v host="$address" -v repair="$repair" '
  { print }
  /^  [^ #]/ { service = $0 }
  repair && service == "  updater:" && /^    read_only: true$/ { print "    tmpfs: [\"/tmp:size=16m,mode=1777\"]"; c++ }
  /^      UPDATER_REPO: / { print "      UPDATER_GITHUB_BASE: \"" url "\""; print "      UPDATER_ALLOWED_HOSTS: \"" host "\""; a++ }
  /^      UPDATER_SPEC_ENV: \|/ { print "        BOSSMAN_RELEASE_API=" url; print "        BOSSMAN_RELEASE_DOWNLOAD=" url; b++ }
  END { exit !(a == 1 && b == 1 && c + 0 == repair) }
' "$files/$compose" >"$files/$compose.new" || die "$compose of $previous is not laid out as this script expects, so it was not changed. Say so in the walk record."
mv "$files/$compose.new" "$files/$compose"
chmod -R a+rX "$mirror"

docker rm -f qa-release-mirror >/dev/null 2>&1 || true
docker run -d --name qa-release-mirror --restart unless-stopped -p "$port:80" -v "$mirror:/www:ro" busybox httpd -f -h /www >/dev/null

cat <<EOF

Ready. $previous will be offered $version from $url.
$([ "$repair" = 0 ] || printf '\nThe Update button of %s cannot work as published: its updater has no temporary folder. This test copy adds one.\nWrite that on the "update" line of the walk record.\n' "$previous")
1. Install the previous release (on a machine with no Boss Man on it):
   BOSSMAN_INSTALL_FILES="$files" bash "$work/install-images.sh" --version "$previous"
2. Open Boss Man, finish setup, and do one task so there is something to lose.
3. Go to Settings → Server and runner → Updates. A few minutes after the first start it offers $version: press Install $version.
4. When you have finished: docker rm -f qa-release-mirror
   This test install keeps looking at this machine for releases, so do not keep using it.
EOF
