#!/usr/bin/env bash
# Tests for scripts/publish-images.sh with a fake docker and cosign: no registry, no network.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
S=$(mktemp -d); trap 'rm -rf "$S"' EXIT
fail() { echo "publish-images.test.sh: FAIL: $*" >&2; exit 1; }
D1=sha256:$(printf 'a%.0s' {1..64}); D2=sha256:$(printf 'b%.0s' {1..64}); DA=sha256:$(printf '1%.0s' {1..64}); DB=sha256:$(printf '2%.0s' {1..64})
mkdir -p "$S/bin" "$S/state"

# A fake registry: one file per reference holding the digest it points to.
cat >"$S/bin/docker" <<'EOF'
#!/usr/bin/env bash
# Only `docker buildx imagetools create|inspect`.
[ "$1 $2" = "buildx imagetools" ] || exit 99
key() { echo "$1" | tr '/:@' '___'; }
case "$3" in
  create)
    dst=$5; src=$6
    case "$src" in *@*) d=${src#*@} ;; *) d=$(cat "$FAKE_STATE/$(key "$src")") ;; esac
    case "$dst" in *"${FAKE_BAD_COPY:-@none@}"*) d=sha256:$(printf 'f%.0s' {1..64}) ;; esac
    echo "$d" >"$FAKE_STATE/$(key "$dst")" ;;
  inspect)
    ref=$4; fmt=${5:-}
    # BOS-4141: FAKE_DENIED answers a refusal, FAKE_503 a registry fault, FAKE_NOT_FOUND missing digest, on every read.
    [ -z "${FAKE_DENIED:-}" ] || { echo "ERROR: $ref: denied: denied" >&2; exit 1; }
    [ -z "${FAKE_503:-}" ] || { echo "ERROR: unexpected status from GET request to https://ghcr.io/v2/x: 503 Service Unavailable" >&2; exit 1; }
    [ -z "${FAKE_NOT_FOUND:-}" ] || { echo "ERROR: $ref: not found" >&2; exit 1; }
    case "$ref" in *@*) d=${ref#*@} ;; *) d=$(cat "$FAKE_STATE/$(key "$ref")") ;; esac
    case "$fmt" in
      --raw) printf '{"manifests":[{"digest":"%s","platform":{"os":"linux","architecture":"amd64"}},{"digest":"%s","platform":{"os":"linux","architecture":"arm64"}},{"digest":"sha256:cc","platform":{"os":"unknown","architecture":"unknown"}}]}\n' "$FAKE_DA" "$FAKE_DB" ;;
      --format) case "$6" in
        # A tag not written is "not found". FAKE_LAG=n: the first n reads of a written tag fail too, as a just-pushed
        # ghcr.io tag can (BOS-2768).
        '{{json .Manifest}}')
          case "$ref" in *@*) ;; *)
            [ -f "$FAKE_STATE/$(key "$ref")" ] || { echo "ERROR: $ref: not found" >&2; exit 1; }
            n=$(cat "$FAKE_STATE/reads_$(key "$ref")" 2>/dev/null || echo 0); echo $((n + 1)) >"$FAKE_STATE/reads_$(key "$ref")"
            [ "$n" -ge "${FAKE_LAG:-0}" ] || { echo "ERROR: $ref: not found" >&2; exit 1; } ;;
          esac
          printf '{"digest":"%s"}\n' "$d" ;;
        # FAKE_BLOB_FAIL=n: the first n attestation reads fail as a ghcr.io blob download can (BOS-3988).
        '{{json .SBOM}}'|'{{json .Provenance}}')
          if [ -n "${FAKE_BLOB_FAIL:-}" ]; then
            n=0; [ ! -f "$FAKE_STATE/blob_reads" ] || n=$(cat "$FAKE_STATE/blob_reads"); echo $((n + 1)) >"$FAKE_STATE/blob_reads"
            [ "$n" -ge "$FAKE_BLOB_FAIL" ] || { echo 'ERROR: template: :1:7: executing "" at <.Provenance>: error calling Provenance: failed to copy: httpReadSeeker: failed open' >&2; exit 1; }
          fi
          if [ "$6" = '{{json .SBOM}}' ] && [ -n "${FAKE_SBOM:-}" ]; then echo "$FAKE_SBOM"; else echo '{"linux/amd64":{"x":1},"linux/arm64":{"x":1}}'; fi ;;
        # The image config per platform; its revision label comes from a rev_ file beside the reference (none: no label).
        '{{json .Image}}')
          [ -f "$FAKE_STATE/$(key "$ref")" ] || { echo "ERROR: not found" >&2; exit 1; }
          r=$(cat "$FAKE_STATE/rev_$(key "$ref")" 2>/dev/null || true)
          if [ -n "$r" ]; then l=$(printf '{"org.opencontainers.image.revision":"%s"}' "$r"); else l='{}'; fi
          printf '{"linux/amd64":{"config":{"Labels":%s}},"linux/arm64":{"config":{"Labels":%s}}}\n' "$l" "$l" ;;
        *) exit 98 ;; esac ;;
      *) exit 97 ;;
    esac ;;
esac
EOF
cat >"$S/bin/cosign" <<'EOF'
#!/usr/bin/env bash
if [ -n "${FAKE_COSIGN_503:-}" ]; then
  echo 'Error: signing digest: Post "https://rekor.sigstore.dev/api/v1/log/entries": POST https://rekor.sigstore.dev/api/v1/log/entries giving up after 4 attempt(s)' >&2
  exit 1
fi
[ -z "${FAKE_NO_SIG:-}" ]
EOF
chmod +x "$S/bin/docker" "$S/bin/cosign"
run() { env -i PATH="$S/bin:$PATH" TMPDIR="$S" FAKE_STATE="$S/state" FAKE_DA="$DA" FAKE_DB="$DB" GITHUB_REPOSITORY=acme/boss-man "$@"; }
P="scripts/publish-images.sh"

# Prefixes: the default is ghcr.io of the owner; lower case; an unlisted registry is refused.
[ "$(run GITHUB_REPOSITORY_OWNER=Acme $P prefixes)" = ghcr.io/acme ] || fail "default prefix"
[ "$(run IMAGE_PREFIXES="GHCR.io/Me/ docker.io/me" $P prefixes 2>/dev/null)" = ghcr.io/me ] || fail "Docker Hub must be skipped while the setting is off"
out=$(run IMAGE_PREFIXES="ghcr.io/me,docker.io/me2" DOCKERHUB_PUBLISH=true DOCKERHUB_USERNAME=u DOCKERHUB_TOKEN=t $P prefixes)
[ "$out" = "$(printf 'ghcr.io/me\ndocker.io/me2')" ] || fail "both prefixes expected, got: $out"
# Once on, missing secrets or a missing prefix fail loudly, never skip.
if run IMAGE_PREFIXES="ghcr.io/me docker.io/me" DOCKERHUB_PUBLISH=true DOCKERHUB_TOKEN=t $P prefixes 2>"$S/err"; then fail "missing username must fail"; fi
grep -q DOCKERHUB_USERNAME "$S/err" || fail "the error must name the missing secret"
if run IMAGE_PREFIXES="ghcr.io/me docker.io/me" DOCKERHUB_PUBLISH=true DOCKERHUB_USERNAME=u DOCKERHUB_TOKEN= $P prefixes 2>"$S/err"; then fail "empty token must fail"; fi
grep -q DOCKERHUB_TOKEN "$S/err" || fail "the error must name DOCKERHUB_TOKEN"
if run IMAGE_PREFIXES="ghcr.io/me" DOCKERHUB_PUBLISH=true DOCKERHUB_USERNAME=u DOCKERHUB_TOKEN=t $P prefixes 2>/dev/null; then fail "Hub on with no docker.io prefix must fail"; fi
if run IMAGE_PREFIXES="me" $P prefixes 2>/dev/null; then fail "a bare name must fail"; fi
if run IMAGE_PREFIXES="quay.io/me" $P prefixes 2>/dev/null; then fail "a registry with no login step must fail"; fi
if run IMAGE_PREFIXES="docker.io/me" $P prefixes 2>/dev/null; then fail "nothing left to publish to must fail"; fi

# Images: the runner image is not in the default set (it holds Claude Code until BOS-972).
run $P images | grep -x boss-man-runner >/dev/null && fail "runner must not be published by default"
[ "$(run $P images | wc -l)" = 3 ] || fail "three images by default"
if run PUBLISH_IMAGES="evil" $P images 2>/dev/null; then fail "unknown image must fail"; fi
[ "$(run $P dockerfile boss-man-netguard)" = apps/netguard/Dockerfile ] || fail "dockerfile path"
[ "$(run $P tag 0123456789abcdef0123456789abcdef01234567)" = sha-0123456789ab ] || fail "tag"

# Copy: the second registry gets the same digest; a different digest fails.
export_state() { echo "$D1" >"$S/state/ghcr.io_me_boss-man-server_sha-0123456789ab"; }
export_state
run IMAGE_PREFIXES="ghcr.io/me docker.io/me2" DOCKERHUB_PUBLISH=true DOCKERHUB_USERNAME=u DOCKERHUB_TOKEN=t $P copy boss-man-server sha-0123456789ab "$D1" >/dev/null || fail "copy"
[ "$(cat "$S/state/docker.io_me2_boss-man-server_sha-0123456789ab")" = "$D1" ] || fail "copy digest"
if run FAKE_BAD_COPY=docker.io IMAGE_PREFIXES="ghcr.io/me docker.io/me2" DOCKERHUB_PUBLISH=true DOCKERHUB_USERNAME=u DOCKERHUB_TOKEN=t $P copy boss-man-server sha-0123456789ab "$D1" 2>"$S/err"; then fail "different digests must fail"; fi
grep -q "digest" "$S/err" || fail "the mismatch must be explained"
if run IMAGE_PREFIXES="ghcr.io/me" $P copy boss-man-server sha-0123456789ab "$D2" 2>/dev/null; then fail "a digest that is not the pushed one must fail"; fi

# Digest (BOS-2768): a just-written tag that reads as "not found" twice is read on the third try; one that never
# appears fails after the set number of tries, naming the reference.
T=ghcr.io/me/boss-man-netguard:sha-4f49563cd3e9
echo "$D1" >"$S/state/$(echo "$T" | tr '/:@' '___')"
out=$(run FAKE_LAG=2 PUBLISH_READ_STEP=0 $P digest "$T" 2>"$S/err") || fail "a tag readable on the third try must pass: $(cat "$S/err")"
[ "$out" = "$D1" ] || fail "digest after retries, got: $out"
[ "$(grep -c 'cannot be read yet' "$S/err")" = 2 ] || fail "each retry must be logged: $(cat "$S/err")"
if run PUBLISH_READ_TRIES=3 PUBLISH_READ_STEP=0 $P digest ghcr.io/me/boss-man-netguard:sha-000000000000 2>"$S/err"; then fail "a tag that never appears must fail"; fi
grep -q 'sha-000000000000 still cannot be read after 3 tries' "$S/err" || fail "the failure must name the tag: $(cat "$S/err")"

# Verify: signature, SBOM and provenance in every registry.
V="IMAGE_PREFIXES=ghcr.io/me docker.io/me2"
run "$V" DOCKERHUB_PUBLISH=true DOCKERHUB_USERNAME=u DOCKERHUB_TOKEN=t $P verify boss-man-server "$D1" >/dev/null || fail "verify should pass"
if run "$V" DOCKERHUB_PUBLISH=true DOCKERHUB_USERNAME=u DOCKERHUB_TOKEN=t FAKE_NO_SIG=1 $P verify boss-man-server "$D1" 2>/dev/null; then fail "no signature must fail"; fi
if run "$V" DOCKERHUB_PUBLISH=true DOCKERHUB_USERNAME=u DOCKERHUB_TOKEN=t FAKE_SBOM='{"linux/amd64":{"x":1}}' $P verify boss-man-server "$D1" 2>"$S/err"; then fail "an SBOM missing for arm64 must fail"; fi
grep -q "SBOM for linux/arm64" "$S/err" || fail "the missing SBOM must be named"
# BOS-3988: an attestation blob download that fails twice is read again, so verify passes; one that never works fails, naming it.
rm -f "$S/state/blob_reads"
run "$V" FAKE_BLOB_FAIL=2 PUBLISH_READ_STEP=0 $P verify boss-man-server "$D1" >/dev/null 2>"$S/err" || fail "verify must retry a failed attestation read: $(cat "$S/err")"
[ "$(grep -c 'cannot be read yet' "$S/err")" = 2 ] || fail "each attestation retry must be logged: $(cat "$S/err")"
rm -f "$S/state/blob_reads"
if run "$V" FAKE_BLOB_FAIL=99 PUBLISH_READ_TRIES=3 PUBLISH_READ_STEP=0 $P verify boss-man-server "$D1" 2>"$S/err"; then fail "an attestation that never reads must fail"; fi
grep -q "still cannot be read after 3 tries" "$S/err" || fail "the failure must say it ran out of tries: $(cat "$S/err")"
rm -f "$S/state/blob_reads"
# BOS-4448: an outage that outlasts the retries makes verify exit 75, so a caller can tell "unknown" from "not signed".
rc=0; run "$V" FAKE_COSIGN_503=1 RETRY_TRIES=1 RETRY_PAUSE=0 $P verify boss-man-server "$D1" >/dev/null 2>"$S/err" || rc=$?
[ "$rc" = 75 ] || fail "verify must exit 75 when Sigstore keeps failing, got $rc: $(cat "$S/err")"
grep -q "kept failing" "$S/err" || fail "the Sigstore outage must be named: $(cat "$S/err")"
rc=0; run "$V" FAKE_BLOB_FAIL=99 PUBLISH_READ_TRIES=2 PUBLISH_READ_STEP=0 $P verify boss-man-server "$D1" >/dev/null 2>"$S/err" || rc=$?
[ "$rc" = 75 ] || fail "verify must exit 75 when the registry keeps failing on attestation reads, got $rc: $(cat "$S/err")"
rm -f "$S/state/blob_reads"
# BOS-4141: a refusal (denied) is not read again: it fails at once, naming it.
if run "$V" FAKE_DENIED=1 PUBLISH_READ_STEP=0 $P digest "$T" 2>"$S/err"; then fail "a denied read must fail"; fi
grep -q 'not on a transient fault' "$S/err" || fail "a denied read must fail at once: $(cat "$S/err")"
grep -q 'cannot be read yet' "$S/err" && fail "a denied read was retried: $(cat "$S/err")"
# A read by digest that is not found is not waited for either (only a just-written tag can lag).
if run FAKE_NOT_FOUND=1 PUBLISH_READ_STEP=0 $P digest "ghcr.io/me/x@sha256:$(printf 'e%.0s' {1..64})" >/dev/null 2>"$S/err"; then fail "a missing digest must fail"; fi
grep -q 'not on a transient fault' "$S/err" || fail "a missing digest must fail at once: $(cat "$S/err")"
grep -q 'cannot be read yet' "$S/err" && fail "a missing digest was retried: $(cat "$S/err")"
# digest-if-any: the digest when the reference exists, nothing when it does not, a failure when the registry kept failing.
[ "$(run $P digest-if-any "$T")" = "$D1" ] || fail "digest-if-any must give the digest of an existing tag"
out=$(run $P digest-if-any ghcr.io/me/boss-man-netguard:sha-000000000000 2>"$S/err") || fail "digest-if-any must not fail on a missing tag"
[ -z "$out" ] || fail "digest-if-any must print nothing for a missing tag, got: $out"
if run FAKE_503=1 RETRY_PAUSE=0 $P digest-if-any "$T" >/dev/null 2>"$S/err"; then fail "digest-if-any must fail when the registry keeps failing"; fi
grep -q 'kept failing' "$S/err" || fail "the outage must be named, not read as no image: $(cat "$S/err")"
# version-commit: an outage is not "no image has this version".
if run IMAGE_PREFIXES="ghcr.io/vc" FAKE_503=1 RETRY_PAUSE=0 $P version-commit 0.1.0-beta.7 >/dev/null 2>"$S/err"; then fail "version-commit must fail when the registry keeps failing"; fi
grep -q 'kept failing' "$S/err" || fail "version-commit must name the outage: $(cat "$S/err")"

# release.json: digest per image and per architecture, both registries agree.
for n in server launcher netguard; do echo "$D1" >"$S/state/ghcr.io_me_boss-man-${n}_sha-0123456789ab"; echo "$D1" >"$S/state/docker.io_me2_boss-man-${n}_sha-0123456789ab"; done
REAL_COMMIT=$(git rev-parse HEAD) # release-json reads the Claude pack lockfile at the commit being released
WANT_PACK=$(sha256sum apps/runner/claude-pack/package-lock.json | cut -c1-24)
json=$(run "$V" DOCKERHUB_PUBLISH=true DOCKERHUB_USERNAME=u DOCKERHUB_TOKEN=t $P release-json 0.1.0-beta.1 "$REAL_COMMIT" sha-0123456789ab)
# BOS-1225 / BOS-4814: the signed release also names the Claude pack hash (same rule as the runner's lockHash) and the install layout.
echo "$json" | jq -e --arg h "$WANT_PACK" '.packHash == $h and (.packHash | test("^[0-9a-f]{24}$")) and .installLayout == 2' >/dev/null || fail "release.json must carry packHash and installLayout 2: $json"
# BOS-4814: keep release.json's installLayout aligned with the updater's LAYOUT and UPDATER_LAYOUT default.
EMITTED_LAYOUT=$(jq -r '.installLayout' <<<"$json")
grep -qx "export const LAYOUT = ${EMITTED_LAYOUT};" apps/updater/src/spec.ts || fail "apps/updater/src/spec.ts LAYOUT must match release.json installLayout ($EMITTED_LAYOUT)"
grep -qE "layout: num\(\"UPDATER_LAYOUT\", ${EMITTED_LAYOUT}\)" apps/updater/src/config.ts || fail "apps/updater/src/config.ts UPDATER_LAYOUT default must match release.json installLayout ($EMITTED_LAYOUT)"
if run "$V" DOCKERHUB_PUBLISH=true DOCKERHUB_USERNAME=u DOCKERHUB_TOKEN=t $P release-json 0.1.0-beta.1 0123456789abcdef0123456789abcdef01234567 sha-0123456789ab 2>"$S/err"; then fail "a commit without the pack lockfile must fail"; fi
grep -q "Claude pack" "$S/err" || fail "the missing lockfile must be explained"
# The updater image is a known name with its own Dockerfile, and is not published until PUBLISH_IMAGES lists it.
[ "$(run $P dockerfile boss-man-updater)" = apps/updater/Dockerfile ] || fail "updater dockerfile path"
run PUBLISH_IMAGES="boss-man-server boss-man-updater" $P images | grep -x boss-man-updater >/dev/null || fail "the updater image must be publishable"
run $P images | grep -x boss-man-updater >/dev/null && fail "the updater must not be published until PUBLISH_IMAGES lists it"
echo "$json" | jq -e --arg d "$D1" --arg a "$DA" --arg b "$DB" '.schema == 1 and .version == "0.1.0-beta.1" and (.images | length) == 3 and .images[0].digest == $d and .images[0].platforms["linux/amd64"] == $a and .images[0].platforms["linux/arm64"] == $b and (.images[0].platforms | length) == 2 and (.registries | length) == 2' >/dev/null || fail "release.json shape: $json"
# BOS-2935: the add-ons runner image is optional. Never in the default list, has the runner's Dockerfile, and a release lists it
# only when it exists for the tag (the Release workflow builds it and may fail without stopping the release).
[ "$(run $P dockerfile boss-man-runner-addons)" = apps/runner/Dockerfile ] || fail "add-ons dockerfile path"
run $P images | grep -x boss-man-runner-addons >/dev/null && fail "the add-ons image must never be in the merge-time list"
run "$V" RELEASE_ADDONS=1 $P release-images sha-0123456789ab | grep -x boss-man-runner-addons >/dev/null && fail "no add-ons image for the tag: it must not be listed"
echo "$json" | jq -e '[.images[].name] | index("boss-man-runner-addons") == null' >/dev/null || fail "a release without the add-ons build must not list it"
for r in ghcr.io_me docker.io_me2; do echo "$D1" >"$S/state/${r}_boss-man-runner-addons_sha-0123456789ab"; done
run "$V" $P release-images sha-0123456789ab | grep -x boss-man-runner-addons >/dev/null && fail "an add-ons image the workflow did not vouch for (RELEASE_ADDONS=1) must not be listed"
run "$V" RELEASE_ADDONS=1 $P release-images sha-0123456789ab | grep -x boss-man-runner-addons >/dev/null || fail "the add-ons image must be listed once it exists for the tag"
json2=$(run "$V" RELEASE_ADDONS=1 DOCKERHUB_PUBLISH=true DOCKERHUB_USERNAME=u DOCKERHUB_TOKEN=t $P release-json 0.1.0-beta.1 "$REAL_COMMIT" sha-0123456789ab)
echo "$json2" | jq -e --arg d "$D1" '(.images | length) == 3 and ([.images[].name] | index("boss-man-runner-addons") == null) and .addonsImage.name == "boss-man-runner-addons" and .addonsImage.digest == $d and (.addonsImage.platforms | length) == 2' >/dev/null || fail "release.json with the add-ons image: $json2"
rm "$S/state/ghcr.io_me_boss-man-runner-addons_sha-0123456789ab" "$S/state/docker.io_me2_boss-man-runner-addons_sha-0123456789ab"
echo "$D2" >"$S/state/docker.io_me2_boss-man-launcher_sha-0123456789ab"
if run "$V" DOCKERHUB_PUBLISH=true DOCKERHUB_USERNAME=u DOCKERHUB_TOKEN=t $P release-json 0.1.0 "$REAL_COMMIT" sha-0123456789ab 2>/dev/null; then fail "registries that disagree must fail"; fi
if run "$V" $P release-json latest 0123456789abcdef0123456789abcdef01234567 sha-0123456789ab 2>/dev/null; then fail "a bad version must fail"; fi
# resolve-commit: blank = main's head; a typed commit must be 40 hex and on main (a branch-only commit is refused).
G="$S/repo"; mkdir -p "$G"
git_t() { git -C "$G" -c user.name=t -c user.email=t@example.com "$@"; }
git_t init -q -b main; git_t commit -q --allow-empty -m one; OLD=$(git_t rev-parse HEAD)
git_t commit -q --allow-empty -m two; HEAD_SHA=$(git_t rev-parse HEAD)
git_t update-ref refs/remotes/origin/main "$HEAD_SHA"
git_t checkout -q -b side "$OLD"; git_t commit -q --allow-empty -m branch-only; SIDE=$(git_t rev-parse HEAD)
rc() { (cd "$G" && env -i PATH="$PATH" "$OLDPWD/$P" resolve-commit "$@"); }
[ "$(rc "" "$HEAD_SHA")" = "$HEAD_SHA" ] || fail "blank commit must give the default (main's head)"
[ "$(rc "$OLD" "$HEAD_SHA")" = "$OLD" ] || fail "an older commit on main must be accepted"
if rc "$SIDE" "$HEAD_SHA" 2>"$S/err"; then fail "a commit not on main must be refused"; fi
grep -q "not on main" "$S/err" || fail "the refusal must say the commit is not on main"
if rc "${OLD:0:12}" "$HEAD_SHA" 2>"$S/err"; then fail "a short sha must be refused"; fi
grep -q "40-character" "$S/err" || fail "the refusal must say 40 characters"
if rc "$(printf 'A%.0s' {1..40})" "$HEAD_SHA" 2>/dev/null; then fail "non-hex-lowercase must be refused"; fi
if rc "$(printf '0%.0s' {1..40})" "$HEAD_SHA" 2>"$S/err"; then fail "an unknown commit must be refused"; fi
grep -q "not in this repository" "$S/err" || fail "the refusal must say the commit is unknown"
# workflows-match (BOS-2602): GitHub refuses a release (403) on a commit whose workflow files differ from main's.
W="$S/wrepo"; mkdir -p "$W/.github/workflows" "$W/apps"
git_w() { git -C "$W" -c user.name=t -c user.email=t@example.com "$@"; }
git_w init -q -b main; echo one >"$W/.github/workflows/release.yml"; git_w add -A; git_w commit -q -m one; WOLD=$(git_w rev-parse HEAD)
echo code >"$W/apps/x"; git_w add -A; git_w commit -q -m code-only; WSAME=$(git_w rev-parse HEAD)
echo two >"$W/.github/workflows/release.yml"; git_w add -A; git_w commit -q -m workflow; WHEAD=$(git_w rev-parse HEAD)
git_w update-ref refs/remotes/origin/main "$WHEAD"
wm() { (cd "$W" && env -i PATH="$PATH" "$OLDPWD/$P" workflows-match "$@"); }
wm "$WHEAD" || fail "main's head must pass workflows-match"
if wm "$WOLD" 2>"$S/err"; then fail "a commit with older workflow files must be refused before anything is tagged"; fi
grep -q "release.yml" "$S/err" || fail "the refusal must name the differing workflow file"
grep -q "403" "$S/err" || fail "the refusal must say GitHub would answer 403"
if wm "$WSAME" 2>/dev/null; then fail "a code-only commit is still behind main's workflow change and must be refused"; fi
git_w update-ref refs/remotes/origin/main "$WSAME"
wm "$WOLD" || fail "an older commit whose workflow files match main's must pass"
grep -qF "workflows-match \"\$SHA\"" .github/workflows/release.yml || fail "release.yml must check workflows-match on the commit it releases"
awk '/workflows-match "\$SHA"/{w=NR} /imagetools create .*-t "/{if(!c)c=NR} END{exit !(w && c && w < c)}' .github/workflows/release.yml || fail "release.yml must check workflows-match before it tags anything"
# version-commit (BOS-2602): the commit whose images already carry a version, from their revision label.
C1=$(printf 'c%.0s' {1..40}); C2=$(printf 'd%.0s' {1..40})
vc() { run IMAGE_PREFIXES="ghcr.io/vc" $P version-commit "$@"; }
[ -z "$(vc 0.1.0-beta.2)" ] || fail "a version no image carries must give nothing (main's newest is used)"
for n in server launcher netguard; do echo "$D1" >"$S/state/ghcr.io_vc_boss-man-${n}_0.1.0-beta.2"; echo "$C1" >"$S/state/rev_ghcr.io_vc_boss-man-${n}_0.1.0-beta.2"; done
[ "$(vc 0.1.0-beta.2)" = "$C1" ] || fail "a half-finished release must resume on the commit its images were tagged from"
echo "$C2" >"$S/state/rev_ghcr.io_vc_boss-man-launcher_0.1.0-beta.2"
if vc 0.1.0-beta.2 >/dev/null 2>"$S/err"; then fail "images of one version naming two commits must fail"; fi
grep -q "different commits" "$S/err" || fail "the disagreement must be explained"
rm "$S/state/rev_ghcr.io_vc_boss-man-launcher_0.1.0-beta.2"
if vc 0.1.0-beta.2 >/dev/null 2>"$S/err"; then fail "a tagged image with no revision label must fail, not guess"; fi
grep -q "no org.opencontainers.image.revision label" "$S/err" || fail "the missing label must be named"
# release.yml resolves the commit after the registry login (private images), and a blank box uses version-commit.
awk '/DOCKER_LOGIN_REGISTRY: ghcr.io/{if(!l)l=NR} /scripts\/publish-images.sh version-commit/{if(!v)v=NR} END{exit !(l && v && l < v)}' .github/workflows/release.yml || fail "release.yml must call version-commit after the ghcr login"
# BOS-3376: every job that boots setup-buildx pre-pulls the BuildKit image first (with retries) and then pins
# setup-buildx to that same tag, so a Docker Hub timeout cannot fail the build on its own single pull.
# BOS-2300: a branch that edits workflows runs GitHub's before-review CI on MAIN's workflow files (the edit first runs
# at the gate after review), so this branch's script sees a workflow that may predate the change. Check the pairing only
# once the file carries it (a Pull BuildKit step), so a main-side file without it does not fail the before-review run;
# once present, every setup-buildx must be preceded by the pull and followed by the pinned tag, so a half-done edit is caught.
for wf in publish.yml release.yml; do
  grep -q '^ *- name: Pull BuildKit' ".github/workflows/$wf" || continue
  awk '
    /- name: Pull BuildKit/ { pre = NR }
    /uses: docker\/setup-buildx-action@v[0-9]+/ { b = NR; d = 0 }
    /driver-opts: image=moby\/buildkit:buildx-stable-1/ { d = NR; if (pre && b && pre < b && b < d) { pre = b = d = 0; ok++ } else bad = 1 }
    END { exit !(ok && !bad && !pre && !b && !d) }
  ' ".github/workflows/$wf" || fail "$wf must pre-pull BuildKit before each setup-buildx and boot from the same tag"
  # The pairing is one-for-one: as many pulls, setup-buildx boots and pinned tags, so a job that missed its pull or tag is caught.
  pulls=$(grep -c '^ *- name: Pull BuildKit' ".github/workflows/$wf")
  buildx=$(grep -c 'uses: docker/setup-buildx-action@v[0-9]' ".github/workflows/$wf")
  opted=$(grep -c 'driver-opts: image=moby/buildkit:buildx-stable-1' ".github/workflows/$wf")
  if [ "$pulls" != "$buildx" ] || [ "$buildx" != "$opted" ]; then
    fail "$wf must pull BuildKit and pin setup-buildx once per setup-buildx ($pulls pulls, $buildx boots, $opted pinned)"
  fi
done
# BOS-4344: on 16 Dec 2026 every Docker Hub pull on GitHub's runners failed for over an hour, so each job that boots
# setup-buildx sends Docker Hub pulls through mirror.gcr.io: the daemon (use-docker-mirror.sh, before the BuildKit pull) and the
# builder container's own BuildKit (buildkitd-config-inline, which does not read the daemon's mirrors). Same rule as above: checked
# once the file carries the step, so main's older workflow files do not fail the before-review run; once present, one of each
# per setup-buildx.
for wf in publish.yml release.yml; do
  grep -q 'use-docker-mirror.sh' ".github/workflows/$wf" || continue
  buildx=$(grep -c 'uses: docker/setup-buildx-action@v[0-9]' ".github/workflows/$wf")
  # A "paths:" list entry naming the script (release.yml starts the rehearsal when it changes) is not a step, so it is not counted.
  daemon=$(grep -v '^ *- "' ".github/workflows/$wf" | grep -c 'use-docker-mirror.sh')
  inline=$(grep -c 'mirrors = \["mirror.gcr.io"\]' ".github/workflows/$wf")
  if [ "$buildx" != "$daemon" ] || [ "$buildx" != "$inline" ]; then
    fail "$wf must use the Docker Hub mirror for the daemon and the builder once per setup-buildx ($buildx boots, $daemon daemon steps, $inline builder configs)"
  fi
  # The daemon step comes before the BuildKit pull in each job.
  awk '/use-docker-mirror.sh/ { m = NR } /- name: Pull BuildKit/ { if (!(m && m < NR)) bad = 1; m = 0 } END { exit bad }' ".github/workflows/$wf" || fail "$wf must set up the mirror before it pulls BuildKit"
done
# Every refusal before tagging is an annotation (the job log is not readable by agents).
if grep -nE 'echo "[^"]*Pick a new version[^"]*"; exit 1' .github/workflows/release.yml >/dev/null; then fail "a release.yml refusal is printed to the log only"; fi
# release.yml must take its commit from resolve-commit, never trust the raw input or use GITHUB_SHA past it.
grep -q "resolve-commit" .github/workflows/release.yml || fail "release.yml must call resolve-commit"
grep -q 'inputs.commit' .github/workflows/release.yml || fail "release.yml must have the commit input"
if grep -n 'GITHUB_SHA' .github/workflows/release.yml | grep -v 'resolve-commit' | grep -v '^[0-9]*: *#' >/dev/null; then fail "release.yml uses GITHUB_SHA outside resolve-commit"; fi
# BOS-2590: the Release image check names every missing image and says to re-run Publish after PUBLISH_IMAGES grew.
grep -qF "missing=\"\$missing \$name\"" .github/workflows/release.yml || fail "release.yml must collect every image missing for the commit"
grep -q 'Re-run all jobs' .github/workflows/release.yml || fail "release.yml must tell the owner to re-run Publish images"
echo "publish-images.test.sh: ok"
