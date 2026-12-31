#!/usr/bin/env bash
# BOS-4805: runs the one block that the website guide "Updating and backups" gives the owner of an install whose Install button cannot
# work, exactly as written there, with a stand-in docker and curl. It is about the owner's two files: whatever fails and however often
# the block is pasted, the originals and the owner's own settings must still be there. No Docker and no network. The same block on a
# real install: scripts/updater-press.sh --by-hand.
set -euo pipefail
cd "$(dirname "$0")/.."
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; [ ! -s "$T/out" ] || sed 's/^/  | /' "$T/out" >&2; exit 1; }

scripts/updater-press.sh --print-block >"$T/block.sh"
grep -q 'docker compose .* up -d' "$T/block.sh" || fail "the guide's block was not found"

mkdir -p "$T/bin" "$T/full-disk" "$T/released"
cp docker-compose.images.yml "$T/released/docker-compose.images.yml"
printf '%s\n' '# made by the release' BOSSMAN_VERSION=0.2.0 BOSSMAN_REGISTRY=ghcr.io/example BOSSMAN_SERVER_DIGEST=sha256:new >"$T/released/images.env"
cat >"$T/bin/curl" <<'EOF'
#!/usr/bin/env bash
out="" url=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; -*) ;; *) url="$1" ;; esac; shift; done
case "$url" in
  */releases.atom) echo '<link href="https://github.com/example/releases/tag/v0.2.0"/>' ;;
  */releases/download/v0.2.0/*) cat "$RELEASED/${url##*/}" >"$out" ;;
  *) echo "unexpected address: $url" >&2; exit 22 ;;
esac
EOF
cat >"$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$DOCKER_LOG"
case "$*" in
  *" config") echo "name: boss-man" ;;
  "ps -aq --filter label=com.bossman.install=boss-man") echo abc123 ;;
  *" $FAILS") echo "made-up failure of: $FAILS" >&2; exit 1 ;;
esac
EOF
# A disk that fills up while the old files are copied: one of the two arrives.
cat >"$T/full-disk/cp" <<EOF
#!/usr/bin/env bash
case "\${*: -1}" in
  files-before-update*) "$(command -v cp)" "\$1" "\${*: -1}"; echo "cp: No space left on device" >&2; exit 1 ;;
esac
exec "$(command -v cp)" "\$@"
EOF
chmod +x "$T/bin/curl" "$T/bin/docker" "$T/full-disk/cp"

install_in() { # <name>: a folder as an owner has it, with own settings (the last line has no line end) and an own change in each file
  mkdir "$T/$1"
  cd "$T/$1"
  printf '%s\n' '# made by the release' BOSSMAN_VERSION=0.1.0 BOSSMAN_REGISTRY=mirror.example.com/me BOSSMAN_SERVER_DIGEST=sha256:old BOSSMAN_HOST_PORT=8080 >images.env
  printf 'BOSSMAN_BIND=0.0.0.0' >>images.env
  echo "# the old install file, with the owner's own change" >docker-compose.images.yml
  mkdir "$T/$1.first"
  cp images.env docker-compose.images.yml "$T/$1.first/"
  : >"$T/docker.log"
}
paste_block() { # [what docker fails on] [a folder with stand-ins to put first]
  PATH="${2:+$2:}$T/bin:$PATH" FAILS="${1:-nothing}" DOCKER_LOG="$T/docker.log" RELEASED="$T/released" bash "$T/block.sh" </dev/null >"$T/out" 2>&1
}
same() { cmp "$1/images.env" "$2/images.env" && cmp "$1/docker-compose.images.yml" "$2/docker-compose.images.yml"; }
untouched() { same . "$T/$1.first" || fail "$1: the owner's files changed"; ! grep -E '^rm | up -d$' "$T/docker.log" || fail "$1: the running install was touched"; }
updated() { # the new release's files with the owner's own settings, and a whole copy of the originals
  cmp docker-compose.images.yml "$T/released/docker-compose.images.yml" || fail "$1: the new install file is not in place"
  printf '%s\n' '# made by the release' BOSSMAN_VERSION=0.2.0 BOSSMAN_REGISTRY=ghcr.io/example BOSSMAN_SERVER_DIGEST=sha256:new BOSSMAN_HOST_PORT=8080 BOSSMAN_BIND=0.0.0.0 | cmp - images.env \
    || fail "$1: images.env is not the release's with the owner's own lines added"
  same files-before-update "$T/$1.first" || fail "$1: the copy of the old files is not the originals"
  [ ! -e files-before-update.part ] || fail "$1: a half copy was left behind"
  tail -n 1 "$T/out" | grep '^The new files are in place\.' >/dev/null || fail "$1: the last line does not say it worked"
}

# 1. It works. BOSSMAN_REGISTRY is on a line the release has too, so the release's value replaces the owner's, as the guide says.
install_in works
paste_block || fail "the block failed"
updated works
[ "$(tail -n 2 "$T/docker.log" | tr '\n' ';')" = "rm -f boss-man-updater;compose --env-file images.env -f docker-compose.images.yml up -d;" ] || fail "it did not end by replacing the updater: $(cat "$T/docker.log")"
for f in images.env files-before-update/images.env; do
  [ "$(find "$f" -perm 600)" = "$f" ] || fail "$f can be read by other users of the machine: $(ls -l "$f")"
done
paste_block || fail "the block failed when pasted again after it worked"
updated works

# 2. The copy of the old files fails halfway, then the owner pastes the block again.
install_in full
! paste_block "" "$T/full-disk" || fail "the block went on after the copy of the old files failed"
grep -q 'No space left' "$T/out" || fail "the block stopped before it copied the old files"
untouched full
[ ! -e files-before-update ] || fail "a half copy of the old files looks like a whole one: $(ls files-before-update)"
paste_block || fail "the second paste failed"
updated full

# 3. The download of the images fails: nothing has changed. The start command fails: pasting again finishes the job.
install_in pull
! paste_block pull || fail "the block went on after the images could not be downloaded"
untouched pull
install_in start
! paste_block "up -d" || fail "the block says it worked although the start command failed"
paste_block || fail "the second paste failed after a failed start"
updated start

# 4. The newest release has no fix: nothing has changed, and it says so.
sed 's/size=16m//' docker-compose.images.yml >"$T/released/docker-compose.images.yml"
install_in nofix
! paste_block || fail "the block installed a release without the fix"
grep -q '^Nothing was changed: the newest release, v0.2.0, does not have the fix yet' "$T/out" || fail "it does not say that the release has no fix"
untouched nofix

echo "PASS: the guide's update-by-hand block keeps the owner's files and settings, whatever fails"
