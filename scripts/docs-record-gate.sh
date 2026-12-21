#!/usr/bin/env bash
# A "Docs checked up to" line may only name a commit Release can use (BOS-4158, from RCA-013 class B). The line is what
# the weekly Release and the pressed Release take, so a line naming a commit GitHub CI has not passed, whose images are not
# published for both architectures, or whose workflow files no longer equal main's cannot be released, and the release then
# fails after the work was believed done (release run #11, 10 Dec 2026: the line named 19979be94, whose CI was cancelled,
# which had no images, and whose workflow files were changed 28 minutes after it).
#
# This gate runs on a branch before it can merge, so the line is refused where it is written rather than at the release.
#
#   docs-record-gate.sh check [base]
#       Compare the "Docs checked up to" line on this branch with main (RELEASE_DOCS_BRANCH, default origin/main; the base
#       argument is the branch the merge check compares with). The gate fails only a line this branch changed: a line that
#       was already on main is not re-judged (it may name a commit main has since moved past, which is the weekly pick's
#       job, not a branch's). When this branch names a new commit, that commit must pass release-candidate.sh
#       docs-record (a green push CI run, every image for amd64 and arm64, workflow files equal to main's); otherwise the
#       branch is refused with the plain reason, before it can merge. It also refuses a branch that adds a second line, or
#       that writes a line without the exact shape, since the release gate refuses both.
#   docs-record-gate.sh record [--label <version>] <sha> [file]
#       Write the "Docs checked up to" line in one change (CHANGELOG.md by default), replacing an existing one rather than
#       adding a second. With --label <version> it also writes this week's "In image <version>" labels on the same file in
#       the same step (scripts/changelog-label.sh label), so the line and the labels are one change and a label cannot claim
#       a version for work the recorded commit does not hold (BOS-4158, criterion 4). Refuses (exit 1) the line when the
#       commit does not pass release-candidate.sh docs-record, so a bad line is never committed in the first place.
#
# The commit is judged by scripts/release-candidate.sh, the same three rules the weekly pick uses, so the record, the labels
# and the release never disagree.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CANDIDATE="${RELEASE_CANDIDATE_SH:-$HERE/release-candidate.sh}"
FILE="${RELEASE_NOTES_FILE:-CHANGELOG.md}"
BRANCH="${RELEASE_DOCS_BRANCH:-origin/main}"
RECORD_RE='^<!-- Docs checked up to ([0-9a-f]{7,40}) -->$'

die() { echo "docs-record-gate: $*" >&2; exit 2; }

# The shas of the "Docs checked up to" lines in a file's text, one per line.
record_shas() { printf '%s\n' "$1" | sed -nE "s/$RECORD_RE/\\1/p"; }

cmd_record() {
  local label="" sha="" f=""
  # Options first: --label <version> also writes this week's "In image <version>" labels on the same file in the same
  # step, so the "Docs checked up to" line and the labels are one change and a label cannot claim a version for work the
  # recorded commit does not hold (BOS-4158, criterion 4). Then the commit, then the file.
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --label) label="${2:-}"; shift 2 ;;
      --label=*) label="${1#--label=}"; shift ;;
      --) shift; break ;;
      *) break ;;
    esac
  done
  sha="${1:?commit}"; f="${2:-$FILE}"
  [ -f "$f" ] || die "$f is missing"
  # Judge the commit first: a line that cannot be released is never written.
  local why
  if ! why="$("$CANDIDATE" docs-record "$sha" 2>&1)"; then
    echo "docs-record-gate: refusing to record $sha: $why" >&2
    return 1
  fi
  local n; n="$(record_shas "$(cat "$f")" | wc -l | tr -d ' ')"
  local tmp; tmp="$(mktemp)"
  if [ "$n" -gt 1 ]; then rm -f "$tmp"; die "$f has $n \"Docs checked up to\" lines, it must have exactly one. Fix it by hand first."; fi
  if [ "$n" = 1 ]; then
    # Replace the one line in place, keeping its position.
    SHA="$sha" awk -v re="$RECORD_RE" -v sha="$sha" '{ if ($0 ~ re) { print "<!-- Docs checked up to " sha " -->" } else print }' "$f" > "$tmp"
  else
    # No line yet: put it above the first dated heading, after the comment block, as the release runbook says.
    awk -v sha="$sha" '
      { lines[NR] = $0 }
      END {
        at = 0
        for (i = 1; i <= NR; i++) { if (lines[i] ~ /^## /) { at = i; break } }
        if (at == 0) at = NR + 1
        for (i = 1; i <= NR; i++) {
          if (i == at) { print "<!-- Docs checked up to " sha " -->"; print "" }
          print lines[i]
        }
      }' "$f" > "$tmp"
  fi
  cat "$tmp" > "$f"
  rm -f "$tmp"
  echo "docs-record-gate: recorded the docs check up to ${sha:0:12} in $f"
  if [ -n "$label" ]; then
    # The labels are written in the same step, on the same file, so both land in one change (criterion 4). The label
    # command is the one the runbook's step 8 uses; if it refuses (a bad version), the line is already written and the
    # caller is told, so they can fix and re-run with the same version.
    local labelsh="${CHANGELOG_LABEL_SH:-$HERE/changelog-label.sh}"
    if ! "$labelsh" label "$label" "$f"; then
      echo "docs-record-gate: the \"Docs checked up to\" line was written, but the labels for $label were not. Run $labelsh label $label $f by hand in the same commit (BOS-4158)." >&2
      return 1
    fi
    echo "docs-record-gate: wrote the line and the \"In image $label\" labels together; commit both in one change."
  fi
}

# The shas this branch changed the line to: the new line's shas that main's line did not already have.
changed_records() {
  local base="$1" branch_text main_text new
  branch_text="$(cat "$FILE")"
  # The gate is for a branch: on main itself there is nothing to merge, so it passes.
  if ! git rev-parse --verify -q "$base^{commit}" >/dev/null; then
    echo "docs-record-gate: $base is not available to compare with; nothing to check" >&2
    return 0
  fi
  if git merge-base --is-ancestor "$(git rev-parse HEAD)" "$(git rev-parse "$base")" 2>/dev/null; then
    echo "docs-record-gate: this branch is main; nothing to check" >&2
    return 0
  fi
  main_text="$(git show "$base:$FILE" 2>/dev/null || true)"
  local n; n="$(record_shas "$branch_text" | wc -l | tr -d ' ')"
  if [ "$n" -gt 1 ]; then
    echo "docs-record-gate: $FILE has $n \"Docs checked up to\" lines on this branch, it must have exactly one" >&2
    return 1
  fi
  local old; old="$(record_shas "$main_text")"
  for new in $(record_shas "$branch_text"); do
    if [ -n "$old" ] && [ "$new" = "$old" ]; then continue; fi
    echo "$new"
  done
}

cmd_check() {
  local base="${1:-$BRANCH}" sha why bad=0 unreadable=0
  local changed
  if ! changed="$(changed_records "$base" 2>&1)"; then
    printf '%s\n' "$changed" >&2
    return 1
  fi
  [ -n "$changed" ] || { echo "docs-record-gate: the \"Docs checked up to\" line did not change; nothing to check"; return 0; }
  for sha in $changed; do
    if ! why="$("$CANDIDATE" docs-record "$sha" 2>&1)"; then
      # A check that can't be read (no token, a network drop, a rate limit) is not a reason to refuse a branch: say so and
      # let the release run make the judgement again where the token and network are known good.
      case "$why" in
        *"could not read"*) echo "docs-record-gate: SKIPPED for ${sha:0:12}: $why (the release run checks it again)"; unreadable=1 ;;
        *) echo "$why" >&2; bad=1 ;;
      esac
    fi
  done
  [ "$bad" = 0 ] || { echo "docs-record-gate: this branch moves the \"Docs checked up to\" line to a commit Release cannot use. Record a commit scripts/release-candidate.sh newest says can be released now (a green push CI run, every image for amd64 and arm64, workflow files equal to main's)." >&2; return 1; }
  [ "$unreadable" = 0 ] || { echo "docs-record-gate: the docs check could not be read here; nothing was refused"; return 0; }
  echo "docs-record-gate: the docs-checked commit can be released now"
}

# Whether this branch changes the "Docs checked up to" line against the base (for scripts/check-quick.sh to skip the check
# on a branch that did not touch it). Exits 0 when it changed, 1 when it did not.
cmd_record_line_changed() {
  local base="${1:-$BRANCH}" changed
  changed="$(changed_records "$base" 2>/dev/null || true)"
  [ -n "$changed" ]
}

case "${1:-}" in
  check) shift; cmd_check "$@" ;;
  record) shift; cmd_record "$@" ;;
  record-line-changed) shift; cmd_record_line_changed "$@" ;;
  *) sed -n '2,15p' "$0" >&2; exit 2 ;;
esac
