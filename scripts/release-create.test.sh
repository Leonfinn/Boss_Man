#!/usr/bin/env bash
# Checks release-create.sh with a stub `gh` on PATH (BOS-4141): a GitHub 429/5xx or timeout on `gh release create` is
# retried without making a second release, a release an earlier try left half-made is finished with
# `gh release upload --clobber` and published, and a refusal fails at once. No GitHub.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="$here/release-create.sh"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
fail() { echo "release-create.test.sh: FAIL: $*"; exit 1; }

# The stub keeps the release in $FAKE/release ("draft" or "published") and logs every call in $FAKE/calls.
# CREATE_FAILS: how many creates fail; CREATE_MODE: after-draft (the draft is made, then an upload gets a 502),
# before (a 503 before anything is made) or refuse (422, already exists). VIEW_MODE=error: view answers 401.
mkdir -p "$t/bin"
cat >"$t/bin/gh" <<'SH'
#!/usr/bin/env bash
echo "$*" >>"$FAKE/calls"
case "$1 $2" in
  "release create")
    n=0; [ -f "$FAKE/creates" ] && n="$(cat "$FAKE/creates")"; n=$((n + 1)); echo "$n" >"$FAKE/creates"
    if (( n <= CREATE_FAILS )); then
      case "$CREATE_MODE" in
        after-draft) echo draft >"$FAKE/release"; echo "HTTP 502: Bad Gateway (https://uploads.github.com/repos/acme/boss-man/releases/1/assets?name=penpot.yml)" >&2 ;;
        before) echo "HTTP 503: Service Unavailable (https://api.github.com/repos/acme/boss-man/releases)" >&2 ;;
        refuse) echo "HTTP 422: Validation Failed (https://api.github.com/repos/acme/boss-man/releases) Release.tag_name already exists" >&2 ;;
      esac
      exit 1
    fi
    case " $* " in *" --draft "*) echo draft >"$FAKE/release" ;; *) echo published >"$FAKE/release" ;; esac
    echo "https://github.com/acme/boss-man/releases/tag/$3" ;;
  "release view")
    if [ "${VIEW_MODE:-}" = error ]; then echo "HTTP 401: Bad credentials (https://api.github.com/graphql)" >&2; exit 1; fi
    [ -f "$FAKE/release" ] || { echo "release not found" >&2; exit 1; }
    echo "{\"tagName\":\"$3\"}" ;;
  "release upload") [ -f "$FAKE/release" ] || exit 1 ;;
  "release edit") [ -f "$FAKE/release" ] || exit 1; echo published >"$FAKE/release" ;;
  *) echo "stub gh: unexpected: $*" >&2; exit 99 ;;
esac
SH
chmod +x "$t/bin/gh"
echo notes >"$t/notes.md"

run() { # create v0.1.0-beta.9 with two files, as a pre-release
  rm -rf "$t/fake"; mkdir -p "$t/fake"
  ( cd "$t" && env PATH="$t/bin:$PATH" FAKE="$t/fake" RETRY_PAUSE=0 CREATE_FAILS="${CREATE_FAILS:-0}" CREATE_MODE="${CREATE_MODE:-before}" \
      VIEW_MODE="${VIEW_MODE:-}" bash "$script" v0.1.0-beta.9 0123456789abcdef0123456789abcdef01234567 "Boss Man 0.1.0-beta.9" \
      "$t/notes.md" yes release.json release.json.sigstore.json ) >"$t/out" 2>&1
}
count() { if [ -f "$t/fake/calls" ]; then grep -c "^release $1" "$t/fake/calls" || true; else echo 0; fi; }

# A clean create: one call, with every file, the flag, the target and the title.
run || fail "a clean create failed: $(cat "$t/out")"
[ "$(count create)" = 1 ] || fail "a clean create was retried"
grep -qF -- "release create v0.1.0-beta.9 release.json release.json.sigstore.json --prerelease --target 0123456789abcdef0123456789abcdef01234567 --title Boss Man 0.1.0-beta.9 --notes-file $t/notes.md" "$t/fake/calls" \
  || fail "wrong create args: $(cat "$t/fake/calls")"
# A stable release has no --prerelease.
rm -rf "$t/fake"; mkdir -p "$t/fake"
( cd "$t" && env PATH="$t/bin:$PATH" FAKE="$t/fake" CREATE_FAILS=0 CREATE_MODE=before bash "$script" v1.0.0 0123456789abcdef0123456789abcdef01234567 "Boss Man 1.0.0" "$t/notes.md" no release.json ) >"$t/out" 2>&1 || fail "a stable create failed"
grep -q -- '--prerelease' "$t/fake/calls" && fail "a stable release was marked pre-release"

# A 503 before anything was made: looked up (not found), created again; one published release in the end.
CREATE_FAILS=1 CREATE_MODE=before run || fail "a 503 was not retried: $(cat "$t/out")"
[ "$(count create)" = 2 ] || fail "503: expected 2 creates: $(cat "$t/fake/calls")"
[ "$(count view)" = 1 ] || fail "503: expected 1 view: $(cat "$t/fake/calls")"
[ "$(count upload)" = 0 ] || fail "503: expected 0 uploads: $(cat "$t/fake/calls")"
[ "$(cat "$t/fake/release")" = published ] || fail "503: the release is not published"

# A 502 part way through the uploads, after the draft was made: never a second create; every file is uploaded again with
# --clobber and the draft is published.
CREATE_FAILS=1 CREATE_MODE=after-draft run || fail "a half-made release was not finished: $(cat "$t/out")"
[ "$(count create)" = 1 ] || fail "a second release was created over a half-made one: $(cat "$t/fake/calls")"
grep -qF -- "release upload v0.1.0-beta.9 release.json release.json.sigstore.json --clobber" "$t/fake/calls" || fail "the files were not uploaded again with --clobber: $(cat "$t/fake/calls")"
grep -qF -- "release edit v0.1.0-beta.9 --draft=false" "$t/fake/calls" || fail "the draft was not published: $(cat "$t/fake/calls")"
[ "$(cat "$t/fake/release")" = published ] || fail "the half-made release is still a draft"
grep -q "made by an earlier try" "$t/out" || fail "the recovery is not reported: $(cat "$t/out")"

# BOS-4148: RELEASE_CREATE_DRAFT=1 (the Release rehearsal) makes a draft and never publishes it, also after a retry.
RELEASE_CREATE_DRAFT=1 run || fail "a draft create failed: $(cat "$t/out")"
grep -qF -- "--draft" "$t/fake/calls" || fail "the draft flag is missing: $(cat "$t/fake/calls")"
[ "$(cat "$t/fake/release")" = draft ] || fail "a rehearsal's release is not a draft"
RELEASE_CREATE_DRAFT=1 CREATE_FAILS=1 CREATE_MODE=after-draft run || fail "a half-made draft was not finished: $(cat "$t/out")"
[ "$(count edit)" = 0 ] || fail "a rehearsal published its draft: $(cat "$t/fake/calls")"
[ "$(cat "$t/fake/release")" = draft ] || fail "the rehearsal's draft was published"
# Without the switch the same create is public (the real run is unchanged).
RELEASE_CREATE_DRAFT=0 run || fail "a normal create failed"
grep -qF -- "--draft" "$t/fake/calls" && fail "the real run made a draft"

# GitHub never works: bounded, then fails.
CREATE_FAILS=99 CREATE_MODE=before RELEASE_CREATE_TRIES=3 run && fail "a GitHub that never works passed"
[ "$(count create)" = 3 ] || fail "expected 3 creates, got $(count create)"
grep -q "still could not be created after 3 tries" "$t/out" || fail "the give-up line is missing: $(cat "$t/out")"

# A refusal (422: the tag already has a release) fails at once with GitHub's words; nothing is uploaded or published.
CREATE_FAILS=99 CREATE_MODE=refuse run && fail "a 422 passed"
[ "$(count create)" = 1 ] || fail "a refusal was retried (creates): $(cat "$t/fake/calls")"
[ "$(count view)" = 0 ] || fail "a refusal called view: $(cat "$t/fake/calls")"
[ "$(count upload)" = 0 ] || fail "a refusal called upload: $(cat "$t/fake/calls")"
grep -q "already exists" "$t/out" || fail "the refusal reason is missing: $(cat "$t/out")"
grep -q "not retrying" "$t/out" || fail "the no-retry line is missing: $(cat "$t/out")"

# When it cannot tell whether an earlier try made the release, it stops rather than risk a second one.
CREATE_FAILS=1 CREATE_MODE=before VIEW_MODE=error run && fail "an unreadable release state passed"
[ "$(count create)" = 1 ] || fail "created again without knowing whether a release exists: $(cat "$t/fake/calls")"
grep -q "stopping rather than risk a second release" "$t/out" || fail "the stop is not explained: $(cat "$t/out")"

# Bad usage never calls gh.
rm -rf "$t/fake"; mkdir -p "$t/fake"
rc=0; ( env PATH="$t/bin:$PATH" FAKE="$t/fake" bash "$script" v1 sha title notes maybe file ) >"$t/out" 2>&1 || rc=$?
[ "$rc" = 2 ] || fail "bad usage must exit 2, got $rc"
[ ! -f "$t/fake/calls" ] || fail "bad usage must not call gh"
grep -q "usage:" "$t/out" || fail "bad usage must print usage: $(cat "$t/out")"

echo "release-create.test.sh: ok"
