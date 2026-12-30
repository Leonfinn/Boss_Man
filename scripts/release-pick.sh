#!/usr/bin/env bash
# What the weekly Release run (BOS-2662) releases, decided in one place so it can be tested without GitHub or a registry
# (scripts/release-pick.test.sh). Prints key=value lines on stdout, notes for people on stderr:
#
#   release-pick.sh pick
#     sha=<40 hex>        the newest commit of main that is green and has every image published and signed
#     tag=sha-<12 hex>    its image tag
#     version=<x.y.z-beta.N>   the next beta number after the newest vX.Y.Z-beta.N release
#     prev_sha=<sha>      the commit the newest beta was released from (empty when there is none), for the notes
#   or, when nothing may be released this week, a single line
#     skip=<one-line reason>
#   or, when green commits exist but none has a recorded docs check (BOS-2666), or a checked commit newer than the last beta
#   has a CI job whose newest real run did not pass and nothing newer can go instead (BOS-4846); the run fails so the CEO
#   hears of it
#     refuse=<one-line reason>
# A commit also needs a recorded docs check: release-docs-gate.sh covered (every commit since the "Docs checked up to"
# sha touches docs only). So the newest covered commit is released, not simply the newest green one. A covered commit whose
# .github/workflows/ differ from main's is passed over too (GitHub refuses that release; BOS-3203): after a workflow change
# the refusal says the docs check must name a commit from after it.
#
# A commit qualifies when ALL hold: the CI workflow (ci.yml) passed on it as a push, with every job's newest real run on it
# or before it a pass (`release-candidate.sh ci`, BOS-4846: GitHub calls a run that skipped its tests a success); every image in PUBLISH_IMAGES is in the
# first registry under its sha tag for linux/amd64 and linux/arm64; and `publish-images.sh verify` accepts every image
# (signature, SBOM and provenance in every registry). origin/main's first-parent commits are looked at, newest first, back to
# the one that holds the docs-checked commit (`release-docs-gate.sh candidates`; the newest RELEASE_PICK_DEPTH, default 30,
# when there is no usable record), and the first that qualifies wins; a red or half-published commit is never chosen.
# A chosen commit that is the last beta's own commit, or older than it, is "nothing new": skipped, no release (not in a
# rehearsal, REHEARSAL=1: see above).
#
# Needs: git with origin/main, gh (GH_TOKEN), docker buildx, cosign, jq; the same settings as publish-images.sh.
# GITHUB_REPOSITORY comes from GitHub's context, so a fork works with no change.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PUBLISH="${PUBLISH_IMAGES_SH:-$HERE/publish-images.sh}"
REPO="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY}"
DEPTH="${RELEASE_PICK_DEPTH:-30}"
CAND="${RELEASE_CANDIDATE_SH:-$HERE/release-candidate.sh}"
GATE="${RELEASE_DOCS_GATE_SH:-$HERE/release-docs-gate.sh}"
QA="${RELEASE_QA_GATE_SH:-$HERE/release-qa-gate.sh}"
# BOS-4141: every GitHub API and registry read goes through the shared retry (429, 5xx, timeouts retried; a refusal at
# once). A registry or API that kept failing ends the run with a reason (exit 75 from the helper), never a quiet skip of a
# good commit.
RETRY="$HERE/retry-external.sh"
# BOS-4006: hours a weekly run waits after the newest beta (5 days: a Tuesday release, then Wed to Fri lines skip, and the
# next week's first line is 7 days on). 0 switches the wait off.
MIN_AGE_HOURS="${RELEASE_MIN_AGE_HOURS:-120}"
# BOS-4148: 1 in a Release rehearsal (release.yml sets it for a run that releases nothing): the pick then ignores the two
# "nothing to do this week" skips above (the wait after the newest beta, and "nothing new since it"), and with no checked
# commit to take it falls back to the newest green one with images, so there is nearly always something to rehearse.
REHEARSAL="${REHEARSAL:-0}"

say() { echo "release-pick: $*" >&2; }
die() { echo "release-pick: $*" >&2; exit 1; }

# The newest beta release by number (not by date), as JSON {t: tag, p: publishedAt, k: [major, minor, patch, n]}, or nothing.
latest_beta() {
  local list
  list="$("$RETRY" --label "gh release list" -- gh release list --limit 200 --json tagName,publishedAt)" || die "could not list the releases"
  echo "$list" | jq -c '[.[] | select(.tagName | test("^v[0-9]+\\.[0-9]+\\.[0-9]+-beta\\.[0-9]+$"))
    | {t: .tagName, p: (.publishedAt // ""), k: (.tagName | ltrimstr("v") | split("-beta.") | [(.[0] | split(".") | map(tonumber)), [(.[1] | tonumber)]] | add)}]
    | sort_by(.k) | last // empty'
}

# BOS-4846: the rule is release-candidate.sh's, so the weekly pick, the docs-check record and the pressed Release can't
# disagree. Returns 0 passed, 1 not passed, 3 not yet (nothing failed, a CI run is still going), the reason in CI_WHY. When
# GitHub can't be read (75), and only then, it is asked again.
CI_WHY=""
ci_passed() {
  local rc=0 err="$RELEASE_CANDIDATE_CACHE/why"
  "$CAND" ci "$1" >/dev/null 2>"$err" || rc=$?
  if [ "$rc" = 75 ]; then
    rc=0
    "$RETRY" --label "read main's CI results" -- "$CAND" ci "$1" >/dev/null 2>"$err" || rc=$?
    case "$rc" in 0 | 1 | 3) ;; *) cat "$err" >&2 ;; esac
  fi
  CI_WHY="$(grep "^${1:0:12}: " "$err" | tail -n 1 | sed "s/^${1:0:12}: //")" || CI_WHY=""
  case "$rc" in
    0 | 1 | 3) return "$rc" ;;
    *) die "could not read the CI runs of $1: $(tail -n 1 "$err")" ;;
  esac
}

# Every image there, for both architectures, and verified in every registry. Says why on stderr when not.
images_ready() {
  local sha="$1" tag first name d raw rc
  tag="$("$PUBLISH" tag "$sha")"
  first="$("$PUBLISH" prefixes | head -n 1)"
  for name in $("$PUBLISH" images); do
    rc=0
    d="$("$RETRY" --label "read $first/$name:$tag" -- docker buildx imagetools inspect "$first/$name:$tag" --format '{{json .Manifest}}' 2>/dev/null)" || rc=$?
    [ "$rc" != 75 ] || die "${sha:0:12}: the registry kept failing while reading $first/$name:$tag, so whether it is published is unknown"
    d="$(printf '%s' "$d" | jq -r .digest 2>/dev/null)" || d=""
    if [ -z "$d" ] || [ "$d" = null ]; then say "${sha:0:12}: no $name image yet"; return 1; fi
    rc=0
    raw="$("$RETRY" --label "read $first/$name@$d" -- docker buildx imagetools inspect "$first/$name@$d" --raw 2>/dev/null)" || rc=$?
    [ "$rc" != 75 ] || die "${sha:0:12}: the registry kept failing while reading $first/$name@$d"
    printf '%s' "$raw" \
      | jq -e '[.manifests[] | select(.platform.os == "linux") | .platform.architecture] | (index("amd64") != null) and (index("arm64") != null)' >/dev/null 2>&1 \
      || { say "${sha:0:12}: $name is not published for both amd64 and arm64"; return 1; }
    rc=0
    "$PUBLISH" verify "$name" "$d" >/dev/null 2>&1 || rc=$?
    # BOS-4448: verify exits 75 when a registry or Sigstore outage outlasts its retries; stop the run, never skip the commit.
    [ "$rc" != 75 ] || die "${sha:0:12}: the signing or registry check kept failing while verifying $name, so whether it is signed is unknown"
    [ "$rc" = 0 ] || { say "${sha:0:12}: $name is not signed or lacks its SBOM or provenance"; return 1; }
  done
}

# Is the commit the newest beta's own, or older than it?
already_released() { # <sha> <the newest beta's commit, or empty>
  [ -n "$2" ] && { [ "$1" = "$2" ] || git merge-base --is-ancestor "$1" "$2" 2>/dev/null; }
}

cmd_pick() {
  local latest tag="" core="" n=0 version prev="" sha chosen=""
  latest="$(latest_beta)"
  if [ -n "$latest" ]; then
    tag="$(echo "$latest" | jq -r .t)"
    core="$(echo "$tag" | sed -E 's/^v([0-9]+\.[0-9]+\.[0-9]+)-beta\.[0-9]+$/\1/')"
    n="$(echo "$tag" | sed -E 's/^.*-beta\.([0-9]+)$/\1/')"
    prev="$("$RETRY" --label "gh api release $tag" -- gh api "repos/$REPO/releases/tags/$tag" --jq .target_commitish)" || die "could not read $tag"
    [[ "$prev" =~ ^[0-9a-f]{40}$ ]] || prev=""
    # BOS-4006: the schedule has several lines in a week (GitHub starts and drops scheduled runs late), so only the first
    # run that gets through releases: a run within RELEASE_MIN_AGE_HOURS of the newest beta ends with a skip. No date known
    # (an old fixture, a release GitHub lists without one) means no wait.
    local published age_h
    published="$(echo "$latest" | jq -r '.p // ""')"
    # BOS-4148: a rehearsal (REHEARSAL=1, release.yml) rehearses whatever the next release would be, whenever it runs, so it
    # never waits after the newest beta.
    if [ "$REHEARSAL" != 1 ] && [ -n "$published" ] && [ "$MIN_AGE_HOURS" -gt 0 ] && published="$(date -u -d "$published" +%s 2>/dev/null)"; then
      age_h=$(( ( $(date -u +%s) - published ) / 3600 ))
      if [ "$age_h" -lt "$MIN_AGE_HOURS" ]; then
        echo "skip=Weekly release skipped: $tag was released $age_h hours ago, and a weekly run waits $MIN_AGE_HOURS hours (the schedule has several lines in a week in case GitHub drops one)."
        return 0
      fi
    fi
  else
    core="0.1.0"
  fi
  version="$core-beta.$((n + 1))"

  local uncovered="" wf_old="" ci_bad="" ci_bad_why="" ci_bad_rc=0 why list rc
  # BOS-3203 (RCA-012 G3): main's commits back to the one the docs check names, not a fixed newest 30. The check is local
  # and comes first, so GitHub's API is asked about CI only for covered commits and until the newest green uncovered one
  # is known: a walk of hundreds of commits costs no more API calls than before.
  list="$("$GATE" candidates "$DEPTH")" || die "could not list main's commits"
  # BOS-5090: QA's record lands on main after the commit QA walked, so a real run that walked newest first would always
  # take a commit QA never saw. With a pass for this version, only the passed commit is judged.
  # BOS-5160: an unpressed rehearsal also picks that passed commit when it can be released, so the walked commit still
  # gets its own PASSED line after a later docs-only commit; otherwise the rehearsal picks as usual.
  local walked="" why_not=""
  if walked="$("$QA" commit "$version")" && [ -n "$walked" ]; then
    if [ "$REHEARSAL" != 1 ]; then
      say "QA passed ${walked:0:12} for $version, so only that commit is looked at"
      list="$walked"
    else
      local qa_why=""
      if ! git rev-parse --verify -q "$walked^{commit}" >/dev/null || ! git merge-base --is-ancestor "$walked" origin/main 2>/dev/null; then
        qa_why="it is not on origin/main"
      elif ! qa_why="$("$GATE" covered "$walked" 2>&1)"; then
        qa_why="${qa_why:-no docs check covers it}"
      elif ! git diff --quiet "$walked" origin/main -- .github/workflows/; then
        qa_why="main's workflow files changed after it"
      elif ! ci_passed "$walked"; then
        qa_why="main CI has not passed on it: $CI_WHY"
      elif ! images_ready "$walked"; then
        qa_why="its images are not all published and signed"
      else
        say "QA passed ${walked:0:12} for $version and it can be released, so this rehearsal picks it"
        chosen="$walked"
      fi
      if [ -z "$chosen" ]; then
        say "QA passed ${walked:0:12} for $version, but it cannot be released (${qa_why%.}); rehearsing as usual"
      fi
      walked=""
    fi
  fi
  if [ -z "$chosen" ]; then
    while read -r sha; do
      [ -n "$sha" ] || continue
      # BOS-2666: only a commit whose docs were checked (every commit since the recorded check touches docs only).
      # The newest green commit that fails it is remembered.
      if ! why="$("$GATE" covered "$sha" 2>&1)"; then
        say "${sha:0:12}: $why"
        why_not="$why"
        if [ -z "$uncovered" ] && ci_passed "$sha"; then uncovered="$sha"; fi
        continue
      fi
      rc=0; ci_passed "$sha" || rc=$?
      # A commit that only waits for a CI run, but whose workflow files changed since, can't be released however that run ends:
      # the workflow check below says so.
      if [ "$rc" = 1 ] || { [ "$rc" = 3 ] && git diff --quiet "$sha" origin/main -- .github/workflows/; }; then
        say "${sha:0:12}: main CI has not passed on it: $CI_WHY"
        why_not="main CI has not passed on it: $CI_WHY"
        # A commit with no finished green run is waited for, as before. The newest other one is remembered for the end of the
        # walk: someone must act when its tests really failed (or never really ran), and it is waited for when nothing failed.
        case "$CI_WHY" in
          "no green CI run"*) ;;
          *) [ -n "$ci_bad" ] || { ci_bad="$sha"; ci_bad_why="$CI_WHY"; ci_bad_rc="$rc"; } ;;
        esac
        continue
      fi
      # BOS-3203 (RCA-012 G1): a commit whose workflow files differ from main's can't be released by this workflow (GitHub
      # answers 403, BOS-2602; resolve's workflows-match refuses it), so it is never picked, the same rule as
      # `release-docs-gate.sh newest-covered`. After a workflow change the docs check must name a commit from after it.
      if ! git diff --quiet "$sha" origin/main -- .github/workflows/; then
        say "${sha:0:12}: its docs were checked, but main's workflow files changed after it, and GitHub refuses a release there"
        [ -n "$uncovered" ] || uncovered="$sha"
        [ -n "$wf_old" ] || wf_old="$sha"
        continue
      fi
      images_ready "$sha" || { why_not="its images are not all published and signed"; continue; }
      chosen="$sha"
      break
    done <<< "$list"
  fi

  # BOS-4148: code merges after every docs check, so a mid-week rehearsal often has no checked commit to take. It rehearses
  # the newest one this workflow could release apart from that; release.yml's docs gate then says it is not ready.
  if [ -z "$chosen" ] && [ "$REHEARSAL" = 1 ]; then
    while read -r sha; do
      [ -n "$sha" ] || continue
      ! "$GATE" covered "$sha" > /dev/null 2>&1 || continue # a checked one was judged above
      git diff --quiet "$sha" origin/main -- .github/workflows/ || continue
      ci_passed "$sha" || continue
      images_ready "$sha" || continue
      say "${sha:0:12}: rehearsed although its docs are not checked"
      chosen="$sha"
      break
    done <<< "$list"
  fi

  # BOS-4846: a checked commit newer than the last beta failed its tests and nothing newer than that beta can go instead:
  # refuse, so the run fails and people hear of it, rather than a quiet skip. When nothing failed and only a CI run is still
  # going, nobody has to act: skip, and the next scheduled run (or the press) looks again.
  if [ -n "$ci_bad" ] && ! already_released "$ci_bad" "$prev" \
    && { [ -z "$chosen" ] || { [ "$REHEARSAL" != 1 ] && already_released "$chosen" "$prev"; }; }; then
    if [ "$ci_bad_rc" = 3 ]; then
      echo "skip=Weekly release skipped: ${ci_bad:0:12} has its docs checked, but $ci_bad_why The next scheduled run does that by itself."
      return 0
    fi
    echo "refuse=Weekly release refused: ${ci_bad:0:12} has its docs checked, but $ci_bad_why"
    return 0
  fi

  if [ -z "$chosen" ]; then
    # BOS-5090: with a QA pass no other commit will do, so the advice is about that one.
    if [ -n "$walked" ] && [ "$uncovered" = "$walked" ]; then
      if ! git diff --quiet "$walked" origin/main -- .github/workflows/; then
        echo "refuse=Weekly release refused: QA passed ${walked:0:12} for $version, but main's workflow files changed after it, and GitHub refuses a release there. QA must walk a newer commit and record that pass."
      else
        echo "refuse=Weekly release refused: QA passed ${walked:0:12} for $version, but no docs check covers it. The Release Manager must compare the docs with that commit itself, record it in the \"Docs checked up to\" line in CHANGELOG.md and land that on main."
      fi
      return 0
    fi
    if [ -n "$walked" ]; then
      echo "refuse=Weekly release refused: QA passed ${walked:0:12} for $version, but it cannot be released: ${why_not%.}."
      return 0
    fi
    # BOS-4158: say the REAL reason each of the newest candidates was turned down (no green CI run, images missing, workflow
    # files differ from main's), not a blanket "no commit has a recorded docs check" that hid why run #11 (10 Dec 2026)
    # refused. release-candidate.sh is the one command that judges a commit the way Release needs; it runs here over the
    # newest commits the walk looked at, so the run page names the reason for each.
    if [ -n "$uncovered" ] && ! already_released "$uncovered" "$prev"; then
      local real="" reasons_out="" check_sh="$CAND"
      local probe=()
      # The newest few commits the walk examined, newest first, so the report stays short.
      mapfile -t probe < <(printf '%s\n' "$list" | head -n "${RELEASE_REFUSE_REPORT:-5}")
      if [ -x "$check_sh" ] && [ "${#probe[@]}" -gt 0 ]; then
        local explain_err="" explain_rc=0
        explain_err="$(mktemp "${TMPDIR:-/tmp}/pick-explain.XXXXXX")" || explain_err=/dev/null
        # shellcheck disable=SC2086  # one commit per argument; shas have no spaces
        reasons_out="$("$check_sh" explain "${probe[@]}" 2>"$explain_err")" || explain_rc=$?
        if [ "$explain_rc" -ge 2 ]; then
          # explain died (exit 2: a setting missing, a repository it cannot read): say why on the run page rather than
          # fall silently to the old blanket wording, and keep any line it printed first.
          say "release-candidate.sh explain failed (exit $explain_rc): $(tr '\n' ' ' <"$explain_err" | head -c 500)"
        fi
        [ "$explain_err" = /dev/null ] || rm -f "$explain_err"
      fi
      if [ -n "$reasons_out" ]; then
        real="$(printf '%s' "$reasons_out" | grep -v ': ok$' | tr '\n' '; ' | sed 's/; $//')"
      fi
      local since="${tag:-the start}"
      local fallback="no commit since $since has a recorded docs check"
      if [ -n "$wf_old" ]; then
        # BOS-4158: the workflow-change case is the specific cause and must be named first, whatever the probe could read
        # (a repository the probe cannot see gives only "could not read ..."; a blank probe must not hide the real cause).
        fallback="docs were last checked up to ${wf_old:0:12}, but main's workflow files changed after it"
        if [ -n "$real" ]; then real="$fallback ($real)"; else real="$fallback"; fi
      elif [ -z "$real" ] || ! printf '%s' "$real" | grep -qvE 'could not read'; then
        # A probe that could read nothing ("could not read the CI runs", "could not read the images") is not a reason for
        # people: say plainly that no candidate since the last check has a recorded docs check.
        real="$fallback"
      fi
      local tail=" The Release Manager must record a docs check (the \"Docs checked up to\" line in CHANGELOG.md) for a main commit that scripts/release-candidate.sh newest says can be released (a green push CI run, every image for amd64 and arm64, workflow files equal to main's), then land it on main."
      echo "refuse=Weekly release refused: $real.$tail"
      return 0
    fi
    echo "skip=Weekly release skipped: no commit on main since the docs check is green with every image published and signed."
    return 0
  fi
  # BOS-4148: a rehearsal of "nothing new" still rehearses the commit (the pressed Release takes it too).
  if [ "$REHEARSAL" != 1 ] && already_released "$chosen" "$prev"; then
    echo "skip=Weekly release skipped: nothing new on main since $tag."
    return 0
  fi
  echo "sha=$chosen"
  echo "tag=$("$PUBLISH" tag "$chosen")"
  echo "version=$version"
  echo "prev_sha=$prev"
}

# One folder for what GitHub answered, so judging many commits reads main's CI runs once.
RELEASE_CANDIDATE_CACHE="$(mktemp -d "${TMPDIR:-/tmp}/pick-cache.XXXXXX")"
export RELEASE_CANDIDATE_CACHE
trap 'rm -rf "$RELEASE_CANDIDATE_CACHE"' EXIT

case "${1:-}" in
  pick) shift; cmd_pick "$@" ;;
  *) sed -n '2,/^set -euo/{/^#/p}' "$0" >&2; exit 2 ;;
esac
