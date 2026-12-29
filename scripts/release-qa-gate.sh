#!/usr/bin/env bash
# The release's QA gate (BOS-5090): a version is only published when QA walked through that exact commit. release.yml runs
# it before any image is tagged or any GitHub release is made, however the run was started. Tested without GitHub in
# scripts/release-qa-gate.test.sh.
#
#   release-qa-gate.sh template <version> <sha>  print a blank record for QA to fill in
#   release-qa-gate.sh check <version> <sha>     exit 0 when the recorded pass names that version and commit; else one line
#                                                per problem, then one line "Release blocked: ..." and exit 1
#   release-qa-gate.sh commit <version>          the commit QA passed for that version; exit 1 when there is no full pass
#
# The record is docs/qa-passes/<version>.md, read from main (RELEASE_QA_RECORD_REF, default origin/main), never from the
# commit being released: it names that commit, so it can only land after it. It holds one "Version:" line, one "Commit:"
# line (40 hex) and one "- [pass] <step>" line for every step below. Any other mark in the list is not a pass.
# The pass is QA's to give: the author name on the commit that last changed the file must end " - QA", as Boss Man's QA
# agents' commits do. That stops a mistake, not someone who sets that name on purpose.
set -euo pipefail

DIR="docs/qa-passes"
REF="${RELEASE_QA_RECORD_REF:-origin/main}"
STEPS=(
  "install|installed the candidate on a clean machine"
  "first-run|went through the first-run screens to a working company"
  "add-subscription|added a subscription, and the coding tool installed and signed in"
  "task|an agent finished a real task"
  "update|updated from the previous release to the candidate with the Update button"
  "screens|opened every main screen with no errors"
)

die() { echo "release-qa-gate: $*" >&2; exit 2; }

valid_version() { [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || die "version '$1' is not like 0.1.0 or 0.1.0-beta.1"; }

cmd_template() {
  local version="${1:?version}" sha="${2:?commit}" step
  valid_version "$version"
  printf '# QA walk of %s\n\nSave as %s/%s.md. Change [ ] to [pass] or [fail] on every step.\n\nVersion: %s\nCommit: %s\n\n' \
    "$version" "$DIR" "$version" "$version" "$sha"
  for step in "${STEPS[@]}"; do printf -- '- [ ] %s: %s\n' "${step%%|*}" "${step#*|}"; done
}

# Sets PASSED (the commit the record names), AUTHOR and PROBLEMS (every reason the record is not a full pass).
PASSED="" AUTHOR="" PROBLEMS=()
read_record() {
  local version="$1" path text versions commits step id lines mark
  PASSED="" AUTHOR="" PROBLEMS=()
  path="$DIR/$version.md"
  git rev-parse --verify -q "$REF^{commit}" > /dev/null || { PROBLEMS=("$REF can't be read, so no QA pass can be read"); return 0; }
  if ! text="$(git show "$REF:$path" 2>/dev/null | tr -d '\r')"; then
    PROBLEMS=("QA has not passed version $version ($path is not on main)")
    return 0
  fi

  versions="$(printf '%s\n' "$text" | sed -nE 's/^Version:[[:space:]]*(.*[^[:space:]])[[:space:]]*$/\1/p')"
  if [ "$versions" != "$version" ]; then
    PROBLEMS+=("the QA pass in $path is for version '$(printf '%s' "$versions" | tr '\n' ' ' | cut -c1-80)', not $version")
  fi
  commits="$(printf '%s\n' "$text" | sed -nE 's/^Commit:[[:space:]]*(.*[^[:space:]])[[:space:]]*$/\1/p')"
  if [[ "$commits" =~ ^[0-9a-f]{40}$ ]]; then PASSED="$commits"; else
    PROBLEMS+=("$path needs exactly one \"Commit:\" line with the full 40-character commit")
  fi

  # Every ticked list line counts, known step or not: one "[fail]" anywhere means the walk did not pass.
  while IFS= read -r lines; do
    [ -n "$lines" ] || continue
    PROBLEMS+=("not passed: $(echo "$lines" | cut -c1-120)")
  done < <(printf '%s\n' "$text" | grep -E '^[[:space:]]*[-*+][[:space:]]+\[[^]]*\]([[:space:]]|$)' | grep -vE '^[[:space:]]*[-*+][[:space:]]+\[pass\][[:space:]]' || true)
  for step in "${STEPS[@]}"; do
    id="${step%%|*}"
    mark="$(printf '%s\n' "$text" | grep -cE "^- \[pass\] $id(:|[[:space:]]|$)" || true)"
    [ "$mark" != 0 ] || PROBLEMS+=("no \"- [pass] $id\" line (${step#*|})")
  done

  AUTHOR="$(git log -1 --format=%an "$REF" -- "$path")"
  [[ "$AUTHOR" == *" - QA" ]] || PROBLEMS+=("$path was last changed by '$AUTHOR', not by QA; only QA records a pass")
}

blocked() { # <what to do>
  local joined="" p
  for p in "${PROBLEMS[@]}"; do echo "release-qa-gate: $p"; joined="${joined:+$joined; }$p"; done
  echo "Release blocked: $joined. $1"
  return 1
}

cmd_check() {
  local version="${1:?version}" sha="${2:?commit}"
  valid_version "$version"
  sha="$(git rev-parse --verify -q "$sha^{commit}")" || die "commit $2 is not in this repository"
  read_record "$version"
  if [ -n "$PASSED" ] && [ "$PASSED" != "$sha" ]; then
    PROBLEMS+=("QA passed commit $PASSED for $version, not $sha, the commit being released")
    if [ "${#PROBLEMS[@]}" = 1 ]; then
      blocked "Run Release with $PASSED in the commit box, or have QA walk $sha first."
      return 1
    fi
  fi
  if [ "${#PROBLEMS[@]}" -gt 0 ]; then
    blocked "QA must walk version $version at the commit being released and record the pass first (docs/25-published-images.md)."
    return 1
  fi
  echo "release-qa-gate: QA pass read for version $version at commit $sha, recorded by $AUTHOR in $DIR/$version.md"
}

cmd_commit() {
  local version="${1:?version}"
  valid_version "$version"
  read_record "$version"
  [ "${#PROBLEMS[@]}" = 0 ] || return 1
  echo "$PASSED"
}

case "${1:-}" in
  template) shift; cmd_template "$@" ;;
  check) shift; cmd_check "$@" ;;
  commit) shift; cmd_commit "$@" ;;
  *) sed -n '2,/^set -euo/{/^#/p}' "$0" >&2; exit 2 ;;
esac
