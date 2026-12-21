#!/usr/bin/env bash
# Checks cosign-sign.sh's retry behaviour with a stub `cosign` on PATH (BOS-4128). No registry or Sigstore is contacted.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="$here/cosign-sign.sh"
wf="$here/../.github/workflows/publish.yml"
release_wf="$here/../.github/workflows/release.yml"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
fail() { echo "FAIL: $*"; exit 1; }

# A stub cosign that fails the first $1 calls, then succeeds. Records each call's args.
# STUB_ERROR picks the failure: rekor (the real 11 Dec 2026 error), 503, timeout, denied, forbidden, missing, or flag.
mkstub() {
  local fails="$1"
  mkdir -p "$t/bin"
  cat >"$t/bin/cosign" <<'SH'
#!/usr/bin/env bash
count=0
[ -f "$STUB_COUNT" ] && count="$(cat "$STUB_COUNT")"
count=$((count + 1))
printf '%s\n' "$count" >"$STUB_COUNT"
printf '%s\n' "$*" >>"$STUB_ARGS"
if (( count <= STUB_FAILS )); then
  case "$STUB_ERROR" in
    rekor)
      echo 'Error: signing [ghcr.io/example/boss-man-runner@sha256:0000]: signing digest: Post "https://rekor.sigstore.dev/api/v1/log/entries": POST https://rekor.sigstore.dev/api/v1/log/entries giving up after 4 attempt(s)' >&2
      echo 'main.go:74: error during command execution: signing [ghcr.io/example/boss-man-runner@sha256:0000]: signing digest: Post "https://rekor.sigstore.dev/api/v1/log/entries": POST https://rekor.sigstore.dev/api/v1/log/entries giving up after 4 attempt(s)' >&2 ;;
    503)
      echo 'Error: signing [ghcr.io/example/boss-man-runner@sha256:0000]: [POST /api/v1/log/entries][503] createLogEntryDefault' >&2 ;;
    429)
      echo 'Error: signing [ghcr.io/example/boss-man-runner@sha256:0000]: [POST /api/v1/log/entries][429] Too Many Requests' >&2 ;;
    timeout)
      echo 'Error: getting key from Fulcio: Post "https://fulcio.sigstore.dev/api/v2/signingCert": dial tcp: i/o timeout' >&2 ;;
    denied)
      echo 'Error: signing [ghcr.io/example/boss-man-runner@sha256:0000]: denied: permission_denied: write_package' >&2 ;;
    forbidden)
      echo 'Error: getting key from Fulcio: status 403 Forbidden: missing id-token permission' >&2 ;;
    missing)
      echo 'Error: signing [ghcr.io/example/boss-man-runner@sha256:0000]: MANIFEST_UNKNOWN: manifest unknown' >&2 ;;
    flag)
      echo 'Error: unknown flag: --bogus' >&2 ;;
  esac
  exit 1
fi
echo "Pushing signature to: ghcr.io/example/boss-man-runner"
SH
  chmod +x "$t/bin/cosign"
  export STUB_FAILS="$fails" STUB_COUNT="$t/count" STUB_ARGS="$t/args"
  rm -f "$t/count" "$t/args"
}

run() {
  ( PATH="$t/bin:$PATH" COSIGN_SIGN_PAUSE=0 STUB_ERROR="${STUB_ERROR:-rekor}" bash "$script" "$@" ) >"$t/out" 2>&1
}

REF="ghcr.io/example/boss-man-runner@sha256:0000000000000000000000000000000000000000000000000000000000000000"

# The 11 Dec 2026 Rekor error is retried and signing then succeeds.
mkstub 2
run sign --yes "$REF" || fail "two Rekor failures were not retried: $(cat "$t/out")"
grep -q "Pushing signature to:" "$t/out" || fail "no success after retry: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 3 ] || fail "expected 3 attempts, got $(wc -l <"$t/args")"
grep -qF -- "sign --yes $REF" "$t/args" || fail "the command's args were not passed on: $(cat "$t/args")"
grep -q "try 1/4" "$t/out" || fail "the retry is not reported: $(cat "$t/out")"

# A Rekor/Fulcio 503, 429 or network timeout is retried too.
mkstub 1
STUB_ERROR=503 run sign --yes "$REF" || fail "a 503 was not retried: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 2 ] || fail "expected 2 attempts on 503, got $(wc -l <"$t/args")"

mkstub 1
STUB_ERROR=429 run sign --yes "$REF" || fail "a 429 was not retried: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 2 ] || fail "expected 2 attempts on 429, got $(wc -l <"$t/args")"

mkstub 1
STUB_ERROR=timeout run sign-blob --yes --bundle release.json.sigstore.json release.json || fail "a Fulcio timeout on sign-blob was not retried: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 2 ] || fail "expected 2 attempts on timeout, got $(wc -l <"$t/args")"
grep -qF -- "sign-blob --yes --bundle release.json.sigstore.json release.json" "$t/args" || fail "sign-blob args were not passed on: $(cat "$t/args")"

# A clean sign runs once and its output still reaches the job log.
mkstub 0
run sign --yes "$REF" || fail "a clean sign failed: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 1 ] || fail "a clean sign was retried: $(wc -l <"$t/args") attempts"
grep -q "Pushing signature to:" "$t/out" || fail "cosign's own output is not shown: $(cat "$t/out")"

# Real refusals, missing digests, and bad flags are not retried, and cosign's own error is shown.
for err in denied forbidden missing flag; do
  mkstub 999
  STUB_ERROR="$err" run sign --yes "$REF" && fail "a permanent error ($err) passed"
  [ "$(wc -l <"$t/args")" -eq 1 ] || fail "a permanent error ($err) was retried: $(wc -l <"$t/args") attempts"
  grep -q "not retrying" "$t/out" || fail "the no-retry message is missing for $err: $(cat "$t/out")"
done

# A Sigstore outage that outlasts every try fails (it is not retried forever).
mkstub 999
run sign --yes "$REF" && fail "a persistent Rekor failure passed"
[ "$(wc -l <"$t/args")" -eq 4 ] || fail "expected 4 attempts, got $(wc -l <"$t/args")"
grep -q "still failed after 4 tries" "$t/out" || fail "the give-up message is missing: $(tail -n 3 "$t/out")"

# Only sign and sign-blob are accepted; anything else fails with exit 2 without invoking cosign.
mkstub 0
rc=0; run verify "$REF" || rc=$?
[ "$rc" -eq 2 ] || fail "expected exit 2 for non-signing subcommand, got $rc"
[ ! -f "$t/count" ] || fail "cosign was called for a non-signing subcommand"
rc=0; run || rc=$?
[ "$rc" -eq 2 ] || fail "expected exit 2 for missing args, got $rc"
[ ! -f "$t/count" ] || fail "cosign was called with no args"

# BOS-2300: GitHub's pre-review CI runs this branch's test against MAIN's workflow file, which predates the change.
# Check the publish.yml wiring once the file carries cosign-sign.sh; once present, every `cosign sign` must go through
# the helper copied from $WORKFLOW_SHA (BOS-3497), never bare `cosign sign` or the checkout's `scripts/cosign-sign.sh`.
if grep -q 'cosign-sign\.sh' "$wf"; then
  # shellcheck disable=SC2016
  grep -q '"$RUNNER_TEMP/publish-tools/scripts/cosign-sign.sh" sign --yes' "$wf" || fail "publish.yml does not sign through publish-tools/scripts/cosign-sign.sh"
  grep -qE '^[^#]*cosign sign([[:space:]]|$)' "$wf" && fail "publish.yml still has a bare cosign sign without retries"
  grep -qE '(^|[[:space:]])scripts/cosign-sign\.sh' "$wf" && fail "publish.yml runs the checkout's scripts/cosign-sign.sh, which an older checked-out commit lacks"
  awk '
    /^  [a-zA-Z0-9_-]+:/ { job = $1; sub(/:$/, "", job) }
    /git show "\$WORKFLOW_SHA:scripts\/\$f"/ { fetched[job] = 1 }
    /^ *for f in .*; do$/ {
      line = $0; sub(/^ *for f in /, "", line); sub(/; do$/, "", line)
      n = split(line, arr, /[[:space:]]+/)
      for (i = 1; i <= n; i++) copied[job, arr[i]] = 1
    }
    /publish-tools\/scripts\/cosign-sign\.sh/ { called[job] = 1 }
    END {
      if (!called["merge"]) exit 1
      if (!fetched["merge"] || !copied["merge", "cosign-sign.sh"]) exit 2
    }
  ' "$wf" || fail "publish.yml merge job must fetch and copy cosign-sign.sh from WORKFLOW_SHA"
fi

# BOS-4129: release.yml signs release.json and the install files through scripts/cosign-sign.sh (the release job checks
# out main itself, so the helper is always present at scripts/cosign-sign.sh). Guarded for BOS-2300 pre-review CI, where
# this branch's test runs against main's workflow file before BOS-4129 merges; once cosign-sign.sh is present in
# release.yml, every sign-blob call must go through it and no bare `cosign sign-blob` (or `cosign sign`) may remain.
if grep -q 'cosign-sign\.sh' "$release_wf"; then
  grep -qF 'scripts/cosign-sign.sh sign-blob --yes' "$release_wf" || fail "release.yml does not sign blobs through scripts/cosign-sign.sh"
  grep -qE '^[^#]*cosign sign(-blob)?([[:space:]]|$)' "$release_wf" && fail "release.yml still has a bare cosign sign/sign-blob without retries"
fi

echo "cosign-sign.test.sh: ok"
