#!/usr/bin/env bash
# Checks install-cosign.sh's retries with a stub `curl` on PATH (BOS-4141): a transient download error (503, 429, a
# timeout) is retried, a refusal (404, 403) fails at once, and the pinned SHA-256 is always checked. No network.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="$here/install-cosign.sh"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
fail() { echo "install-cosign.test.sh: FAIL: $*"; exit 1; }

# A stub curl: fails its first STUB_FAILS calls with STUB_ERROR, then "downloads" a file that is not cosign (so the pinned
# SHA-256 refuses it: the test can see the download got through without a real binary). Records each call's args.
mkdir -p "$t/bin"
cat >"$t/bin/curl" <<'SH'
#!/usr/bin/env bash
count=0
[ -f "$STUB_COUNT" ] && count="$(cat "$STUB_COUNT")"
count=$((count + 1))
printf '%s\n' "$count" >"$STUB_COUNT"
printf '%s\n' "$*" >>"$STUB_ARGS"
out=""
while (($# > 0)); do case "$1" in --output) out="$2"; shift 2 ;; *) shift ;; esac; done
if (( count <= STUB_FAILS )); then
  case "$STUB_ERROR" in
    503) echo "curl: (22) The requested URL returned error: 503"; exit 22 ;;
    429) echo "curl: (22) The requested URL returned error: 429"; exit 22 ;;
    timeout) echo "curl: (28) Operation timed out after 120001 milliseconds with 0 bytes received"; exit 28 ;;
    404) echo "curl: (22) The requested URL returned error: 404"; exit 22 ;;
    403) echo "curl: (22) The requested URL returned error: 403"; exit 22 ;;
  esac >&2
fi
echo "not the cosign binary" >"$out"
SH
chmod +x "$t/bin/curl"

run() {
  rm -f "$t/count" "$t/args"; rm -rf "$t/dest"
  ( PATH="$t/bin:$PATH" STUB_COUNT="$t/count" STUB_ARGS="$t/args" COSIGN_ROUND_PAUSE=0 COSIGN_INSTALL_DIR="$t/dest" \
      GITHUB_PATH='' bash "$script" v2.4.1 ) >"$t/out" 2>&1
}
calls() { if [ -f "$t/count" ]; then cat "$t/count"; else echo 0; fi; }

# curl's own retries are for transient errors only: no --retry-all-errors (which retried a 404 for minutes).
grep -qE '^[^#]*--retry-all-errors' "$script" && fail "install-cosign.sh still retries every error (--retry-all-errors)"

# A transient round (503, 429, a timeout) is waited out and tried again; the download then reaches the SHA-256 check.
for err in 503 429 timeout; do
  STUB_FAILS=2 STUB_ERROR="$err" run && fail "a file that is not cosign passed the SHA-256 check ($err)"
  [ "$(calls)" = 3 ] || fail "expected 3 download rounds after two $err failures, got $(calls)"
  grep -q "download round 1 failed" "$t/out" || fail "the retry is not reported for $err: $(cat "$t/out")"
  grep -q "SHA-256 of the download is" "$t/out" || fail "the pinned SHA-256 was not checked after $err: $(cat "$t/out")"
  [ ! -e "$t/dest/cosign" ] || fail "a file that failed the SHA-256 check was installed"
done
grep -q -- '--retry 5' "$t/args" || fail "curl's own transient retries are missing: $(cat "$t/args")"

# A refusal (no such version: 404; no access: 403) fails on the first round with curl's own error, not after minutes.
for err in 404 403; do
  STUB_FAILS=99 STUB_ERROR="$err" run && fail "a $err passed"
  [ "$(calls)" = 1 ] || fail "a $err was retried: $(calls) rounds"
  grep -q "returned error: $err" "$t/out" || fail "curl's own error is not shown for $err: $(cat "$t/out")"
  grep -q "not retrying" "$t/out" || fail "the no-retry line is missing for $err: $(cat "$t/out")"
done

# A transient fault that outlasts every round fails after 4 rounds.
STUB_FAILS=99 STUB_ERROR=503 run && fail "a download that never works passed"
[ "$(calls)" = 4 ] || fail "expected 4 rounds, got $(calls)"
grep -q "download failed after 4 rounds" "$t/out" || fail "the give-up line is missing: $(cat "$t/out")"

# A version with no pinned SHA-256 is refused before any download.
rm -f "$t/count"
( PATH="$t/bin:$PATH" STUB_COUNT="$t/count" STUB_ARGS="$t/args" COSIGN_INSTALL_DIR="$t/dest" bash "$script" v9.9.9 ) >"$t/out" 2>&1 && fail "an unpinned version passed"
[ "$(calls)" = 0 ] || fail "an unpinned version was downloaded"

echo "install-cosign.test.sh: ok"
