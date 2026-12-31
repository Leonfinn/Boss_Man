#!/usr/bin/env bash
# The release's docs gate (BOS-2666): a release only goes out when the docs match the code. It runs in the Release workflow
# before any image is tagged or any GitHub release is made, for the weekly run and for the pressed button alike, and its
# rules are tested without GitHub in scripts/release-docs-gate.test.sh. Generic: the repo comes from GITHUB_REPOSITORY.
#
#   release-docs-gate.sh stage-of <version>   alpha | beta | rc | stable (from 0.1.0-beta.3, 0.2.0-rc.1, 1.0.0). The one
#                                             place that decides the stage: the moving image tag, --prerelease, the notes
#                                             heading and the wording check below all use it.
#   release-docs-gate.sh prev                 the commit the newest GitHub release was made from (empty when none)
#   release-docs-gate.sh covered <sha>        is a recorded docs check good for that commit? (exit 0 or 1, reason on stderr)
#   release-docs-gate.sh candidates [n]       main's first-parent commits, newest first, back to the one holding the
#                                             docs-checked commit (the newest n, 30, when there is no usable record)
#   release-docs-gate.sh newest-covered [n]   the newest of those that is covered; what a pressed run with a blank
#                                             commit box releases (fails with what to do, on stderr)
#   release-docs-gate.sh check <version> <sha> [prev-sha]
#                                             the whole gate: prints one "file:line: reason" per problem, then one line
#                                             "Release blocked: ..." and exits 1; exits 0 when everything is fine.
#
# The four rules (read from the git tree of <sha>, not the working copy; rules 3 and 4 read their record from main, see below):
# 1. Stage wording. README.md and the other root guides, docs/*.md, the website source (apps/site/src), the description
#    of every package.json and the GitHub "About" text (when the API gives it) must not name an OLDER stage than the one
#    being released ("alpha" in a beta). CHANGELOG.md is left out: it is the history. A real mention that is not about the
#    current stage goes in scripts/release-docs-allow.txt with a reason, or carries the words "release-docs-ok" on the line.
# 2. What's new. CHANGELOG.md must have at least one new bullet since the previous release (the same lines
#    scripts/release-notes.sh puts in the release notes). Empty notes fail.
# 3. Docs checked. CHANGELOG.md holds one line "<!-- Docs checked up to <sha> -->", written by the Release Manager after his
#    docs-versus-code check. The rule: every commit after that sha, up to the commit released, may touch only the docs paths
#    in scripts/release-docs-paths.txt. Why this and not "the sha must be the release commit": the line is written by a
#    commit that comes after the code it covers, so "no older than the release commit" would refuse every single week. A
#    code commit after the checked sha means nobody has compared the docs with it yet, so that commit is not released
#    (release-pick.sh uses the same rule to choose the newest commit that is covered).
#    BOS-3203: the line is read from main's newest commit (RELEASE_DOCS_RECORD_REF, default origin/main), not from the commit
#    being released. Read from the released commit, the line had to be in it, and other code always merged between the
#    check and the line's own merge, so no commit was ever covered (release #8). Rules 1 and 2 still read the released commit.
#    BOS-5090: when main's line names a commit the released one does not hold (a check recorded after QA walked it), the
#    newest earlier value of the line that it does hold is used, with the same rule.
# 4. Known issues. The public known-issues page (apps/site/src/guides/known-issues.md) must exist with one
#    "checked: YYYY-MM-DD" line in its front matter, and when there is a previous release, that date may not be older than
#    the previous release's commit date. Re-checking the list is part of the Monday docs-vs-code check and every release
#    (CHANGELOG.md release steps, step 9), so a list nobody refreshed holds the release back instead of going out stale.
#    BOS-4397: like rule 3, the page is read from main's newest commit (record_ref), because the Monday refresh lands on
#    main after the commit a Tuesday release picks; the released commit would still hold last week's date.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ALLOW_FILE="${RELEASE_DOCS_ALLOW:-$HERE/release-docs-allow.txt}"
PATHS_FILE="${RELEASE_DOCS_PATHS:-$HERE/release-docs-paths.txt}"
CHANGELOG="${RELEASE_NOTES_FILE:-CHANGELOG.md}"
KNOWN_ISSUES="${RELEASE_KNOWN_ISSUES:-apps/site/src/guides/known-issues.md}"

die() { echo "release-docs-gate: $*" >&2; exit 2; }

stage_of() {
  case "$1" in
    [0-9]*.[0-9]*.[0-9]*-alpha|[0-9]*.[0-9]*.[0-9]*-alpha.*) echo alpha ;;
    [0-9]*.[0-9]*.[0-9]*-beta|[0-9]*.[0-9]*.[0-9]*-beta.*) echo beta ;;
    [0-9]*.[0-9]*.[0-9]*-rc|[0-9]*.[0-9]*.[0-9]*-rc.*) echo rc ;;
    [0-9]*.[0-9]*.[0-9]*-*) return 1 ;;
    [0-9]*.[0-9]*.[0-9]*) echo stable ;;
    *) return 1 ;;
  esac
}

# The words that name a stage older than $1, as an extended regular expression ("" when there is none).
older_words() {
  case "$1" in
    alpha) echo "" ;;
    beta) echo "alpha" ;;
    rc) echo "alpha|beta" ;;
    stable) echo "alpha|beta|release candidate" ;;
  esac
}

# Where the "Docs checked up to" line is read from (BOS-3203): main's newest commit, not the commit being released. The line
# reaches main through the merge line, after other code has merged, so a released commit that had to hold it was never
# covered (release #8, 1 Dec 2026: no commit on main passed). Read from main, the line covers its checked commit X and any
# later docs-only commits, wherever on main the line itself landed. Falls back to the released commit's own tree only when
# the ref is missing (a local copy with no origin/main): that is the stricter, older rule, never a looser one.
record_ref() {
  local ref="${RELEASE_DOCS_RECORD_REF:-origin/main}"
  if git rev-parse --verify -q "$ref^{commit}" >/dev/null; then echo "$ref"; else echo "$1"; fi
}

# The checked sha written in the CHANGELOG (on main, see record_ref) for releasing commit $1; prints it, or returns 1 with
# the reason on stderr.
checked_sha() {
  local text n src
  src="$(record_ref "$1")"
  text="$(git show "$src:$CHANGELOG" 2>/dev/null)" || { echo "$CHANGELOG is missing at ${src:0:12}" >&2; return 1; }
  n="$(printf '%s\n' "$text" | grep -cE '^<!-- Docs checked up to [0-9a-f]{7,40} -->$' || true)"
  if [ "$n" = 0 ]; then echo "$CHANGELOG has no line \"<!-- Docs checked up to <sha> -->\"" >&2; return 1; fi
  if [ "$n" != 1 ]; then echo "$CHANGELOG has $n \"Docs checked up to\" lines, it must have exactly one" >&2; return 1; fi
  printf '%s\n' "$text" | sed -nE 's/^<!-- Docs checked up to ([0-9a-f]{7,40}) -->$/\1/p'
}

path_is_docs() {
  local f="$1" pat
  while IFS= read -r pat; do
    pat="${pat%%#*}"; pat="$(echo "$pat" | sed -E 's/[[:space:]]+$//; s/^[[:space:]]+//')"
    [ -n "$pat" ] || continue
    # shellcheck disable=SC2254 # the patterns are globs on purpose; * also matches "/"
    case "$f" in $pat) return 0 ;; esac
  done < "$PATHS_FILE"
  return 1
}

# The date (YYYY-MM-DD) the public known-issues page says it was checked, from its front matter at main's newest commit
# (record_ref "$1", falling back to $1 with no main); prints it, or returns 1 with the reason on stderr. One line only,
# strictly in the front matter (the opening --- to the next ---), and a real calendar date.
known_issues_checked() {
  local sha="$1" src text n date parsed
  src="$(record_ref "$sha")"
  text="$(git show "$src:$KNOWN_ISSUES" 2>/dev/null)" || { echo "$KNOWN_ISSUES is missing at ${src:0:12}" >&2; return 1; }
  n="$(printf '%s\n' "$text" | sed -n '1{/^---$/!q}; 2,/^---$/{/^---$/q; p}' | grep -cE '^checked: [0-9]{4}-[0-9]{2}-[0-9]{2}$' || true)"
  if [ "$n" = 0 ]; then echo "$KNOWN_ISSUES has no \"checked: YYYY-MM-DD\" line in its front matter" >&2; return 1; fi
  if [ "$n" != 1 ]; then echo "$KNOWN_ISSUES has $n \"checked:\" lines, it must have exactly one" >&2; return 1; fi
  date="$(printf '%s\n' "$text" | sed -n '1{/^---$/!q}; 2,/^---$/{/^---$/q; p}' | sed -nE 's/^checked: ([0-9]{4}-[0-9]{2}-[0-9]{2})$/\1/p')"
  parsed="$(date -u -d "$date" +%F 2>/dev/null)" || parsed=""
  if [ "$parsed" != "$date" ]; then echo "$KNOWN_ISSUES has \"checked: $date\", which is not a real date" >&2; return 1; fi
  echo "$date"
}

# The newest check main's record line has ever named that commit $1 holds; prints it, or returns 1.
earlier_check() {
  local c full
  while read -r c; do
    full="$(git rev-parse --verify -q "$c^{commit}")" || continue
    git merge-base --is-ancestor "$full" "$1" || continue
    echo "$full"
    return 0
  done < <(git log --first-parent -m -p --format= -G'Docs checked up to' "$(record_ref "$1")" -- "$CHANGELOG" \
    | sed -nE 's/^\+<!-- Docs checked up to ([0-9a-f]{7,40}) -->$/\1/p')
  return 1
}

cmd_covered() {
  local sha="${1:?commit}" checked full older bad="" f
  checked="$(checked_sha "$sha")" || return 1
  full="$(git rev-parse --verify -q "$checked^{commit}")" || { echo "the docs-checked sha $checked is not in this repository's history" >&2; return 1; }
  if ! git merge-base --is-ancestor "$full" "$sha"; then
    # BOS-5090: a commit QA walked is older than any check recorded after the walk, so the check it was walked under counts.
    if older="$(earlier_check "$sha")"; then
      full="$older"
    elif git merge-base --is-ancestor "$sha" "$full"; then
      echo "docs were checked up to ${full:0:12}, which is newer than ${sha:0:12}" >&2
      return 1
    else
      echo "the docs-checked sha ${full:0:12} is not an ancestor of ${sha:0:12}" >&2
      return 1
    fi
  fi
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    path_is_docs "$f" || { bad="$f"; break; }
  done < <(git log --no-merges --name-only --format= "$full..$sha")
  if [ -n "$bad" ]; then
    echo "docs were last checked up to ${full:0:12}, and a later commit changed $bad, which is not a docs file" >&2
    return 1
  fi
}

# What to do when no commit can be released, one sentence. Shared by `newest-covered` and the gate's refusal.
RECORD_HINT="Nothing to press yet: the Release Manager must compare the docs with a newer main commit and record it (the \"Docs checked up to\" line in $CHANGELOG), then press Release again with the commit box blank."

# The commits a release may be picked from (BOS-3203, RCA-012 G3), newest first: main's first-parent commits back to the
# oldest one that holds the recorded checked commit X. No older commit can be covered (it doesn't hold X), and no fixed
# count may stop short of X: main merges 30 commits in about 9 hours, so "the newest 30" lost a Monday check by Tuesday's
# weekly run (58 merges later, 1 Dec 2026). With no usable record, the newest [n] (RELEASE_PICK_DEPTH, 30), as before.
# RELEASE_DOCS_WALK_MAX (5000) only stops a runaway walk.
cmd_candidates() {
  local depth="${1:-${RELEASE_PICK_DEPTH:-30}}" ref x sha
  ref="$(record_ref HEAD)"
  if x="$(checked_sha "$ref" 2>/dev/null)" && x="$(git rev-parse --verify -q "$x^{commit}")"; then
    while read -r sha; do
      git merge-base --is-ancestor "$x" "$sha" || return 0
      echo "$sha"
    done < <(git rev-list --first-parent -n "${RELEASE_DOCS_WALK_MAX:-5000}" "$ref")
  else
    git rev-list --first-parent -n "$depth" "$ref"
  fi
}

# The newest commit on main's first-parent line that a recorded docs check covers (BOS-3203). A pressed run with a blank
# commit box releases this, as the weekly run does (release-pick.sh), not main's newest commit, which is almost never
# covered while main moves. Fails with one plain line saying why and what to do.
# Walked oldest first: once a commit C is not covered (a code change in X..C), no newer first-parent commit is either (it
# holds C, so its X..range holds that change too), so the walk stops there and costs one short git log per commit.
cmd_newest_covered() {
  local ref sha why best="" first_why="" wf_why="" list
  ref="$(record_ref HEAD)"
  list="$(cmd_candidates "$@")"
  while read -r sha; do
    [ -n "$sha" ] || continue
    if ! why="$(cmd_covered "$sha" 2>&1)"; then first_why="$why"; break; fi
    best="$sha"
  done < <(printf '%s\n' "$list" | tac)
  if [ -n "$best" ]; then
    # A commit whose workflow files differ from main's can't be released by this workflow (GitHub answers 403, BOS-2602),
    # so it is never offered: after a workflow change, the docs check must name a commit from after it. Workflow files are
    # not docs paths, so every covered commit has the same ones as the newest covered.
    if git diff --quiet "$best" "$ref" -- .github/workflows/; then echo "$best"; return 0; fi
    wf_why="docs were checked up to ${best:0:12}, but main's workflow files changed after it, and GitHub refuses a release there"
  elif [ -z "$first_why" ]; then
    # No candidate at all: the recorded commit is not on main's line. covered on main's head says why.
    first_why="$(cmd_covered "$(git rev-parse "$ref")" 2>&1)" || true
  fi
  echo "No commit on main has its docs checked (${wf_why:-${first_why:-no commits}}). $RECORD_HINT" >&2
  return 1
}

# "path:line: text" hits of an older stage word in the tree of $1; allowlisted ones removed.
wording_hits() {
  local sha="$1" words="$2" raw line path rest num text a_path a_text
  [ -n "$words" ] || return 0
  raw="$( { git grep -n -I -i -w -E "$words" "$sha" -- 'README.md' 'CONTRIBUTING.md' 'SECURITY.md' 'SUPPORT.md' \
      ':(glob)docs/*.md' 'apps/site/src' 2>/dev/null || true
    git grep -n -I -i -E "\"description\"[[:space:]]*:[[:space:]]*\"([^\"]*[^[:alnum:]\"])?($words)([^[:alnum:]\"][^\"]*)?\"" "$sha" -- ':(glob)**/package.json' 'package.json' 2>/dev/null || true; } | sort -u)"
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    line="${line#"$sha":}"
    path="${line%%:*}"; rest="${line#*:}"; num="${rest%%:*}"; text="${rest#*:}"
    case "$text" in *release-docs-ok*) continue ;; esac
    if [ -f "$ALLOW_FILE" ]; then
      local excused=0
      while IFS='|' read -r a_path a_text _; do
        a_path="$(echo "$a_path" | sed -E 's/^[[:space:]]+|[[:space:]]+$//g')"
        a_text="$(echo "$a_text" | sed -E 's/^[[:space:]]+|[[:space:]]+$//g')"
        case "$a_path" in ''|'#'*) continue ;; esac
        if [ "$a_path" = "$path" ] && [ -n "$a_text" ] && [[ "${text,,}" == *"${a_text,,}"* ]]; then excused=1; break; fi
      done < "$ALLOW_FILE"
      [ "$excused" = 0 ] || continue
    fi
    echo "$path:$num: still says an older stage: $(echo "$text" | sed -E 's/^[[:space:]]+//' | cut -c1-100)"
  done <<< "$raw"
}

cmd_check() {
  local version="${1:?version}" sha="${2:?commit}" prev="${3:-${RELEASE_PREV_SHA:-}}"
  local stage words problems=() hits n why desc repo
  sha="$(git rev-parse --verify -q "$sha^{commit}")" || die "commit $sha is not in this repository"
  stage="$(stage_of "$version")" || { echo "Release blocked: can't tell the stage of version '$version' (use x.y.z, x.y.z-alpha.N, -beta.N or -rc.N)"; return 1; }
  words="$(older_words "$stage")"

  # 1. Stage wording.
  hits="$(wording_hits "$sha" "$words")"
  if [ -n "$hits" ]; then
    echo "$hits"
    n="$(echo "$hits" | wc -l | tr -d ' ')"
    problems+=("stage wording: $n place(s) still name an older stage than $stage (see the lines above)")
  fi
  # The GitHub About text, only when the API gives it (a public repo does). Only the owner can change it.
  repo="${GITHUB_REPOSITORY:-}"
  if [ -n "$repo" ] && [ -n "$words" ] && command -v gh > /dev/null 2>&1; then
    # stderr is kept (2>&1) so a skip can say why; on success gh prints nothing on stderr. BOS-4141: a 429, 5xx or timeout
    # is retried first (retry-external.sh), so a GitHub blip does not skip the check; a refusal still skips it at once.
    if desc="$("$HERE/retry-external.sh" --label "gh api repos/$repo" -- gh api "repos/$repo" --jq '.description // ""' 2>&1)"; then
      if [ -n "$desc" ] && echo "$desc" | grep -qiwE "$words"; then
        echo "GitHub repository About: \"$(echo "$desc" | cut -c1-100)\": still says an older stage. Only the owner can change it (repository page, the gear next to About); the CEO raises that card."
        problems+=("the GitHub About description names an older stage (the owner must change it)")
      fi
    else
      why="$(printf '%s' "$desc" | head -c 200 | tr '\n' ' ')"
      [ -n "${GH_TOKEN:-${GITHUB_TOKEN:-}}" ] || why="no GH_TOKEN or GITHUB_TOKEN is set for this step. ${why}"
      echo "release-docs-gate: SKIPPED the GitHub About check: could not read the About description (${why:-no reason given}). The About text was NOT checked." >&2
    fi
  fi

  # 2. What's new.
  if [ -n "$prev" ] && git cat-file -e "$prev^{commit}" 2>/dev/null; then
    n="$(git diff --no-color -U0 "$prev" "$sha" -- "$CHANGELOG" | grep -c '^+- ' || true)"
  else
    n="$(git show "$sha:$CHANGELOG" 2>/dev/null | grep -c '^- ' || true)"
  fi
  if [ "${n:-0}" -eq 0 ]; then
    echo "$CHANGELOG:1: no new \"What's new\" entry since the last release, so the release notes would be empty"
    problems+=("What's new is empty ($CHANGELOG has no new entry since the last release)")
  fi

  # 3. Docs checked.
  local todo=""
  if ! why="$(cmd_covered "$sha" 2>&1)"; then
    echo "$CHANGELOG: $why"
    problems+=("docs check not recorded for this commit: $why")
    # BOS-3203: say what to press instead. A checked commit exists: leave the box blank (the run then picks it). None: the
    # Release Manager records a check first.
    # The suggested commit must also pass the image label gate, or the next press is refused there (1 Dec 2026: the
    # recorded check named a commit from before the week's labels landed).
    local ok label="$HERE/changelog-label.sh" walked
    # BOS-5090: with a QA pass only the walked commit can be released, so no newer one is ever offered.
    if walked="$("$HERE/release-qa-gate.sh" commit "$version" 2>/dev/null)"; then
      if [ "$walked" = "$sha" ]; then
        todo=" QA passed this commit for $version, so no other will do: the Release Manager must compare the docs with ${sha:0:12} itself and record that (the \"Docs checked up to\" line in $CHANGELOG), then press Release again with the commit box blank."
      else
        todo=" QA passed ${walked:0:12} for $version: run Release again with the commit box blank, which takes that commit."
      fi
    elif ok="$(cmd_newest_covered 2>/dev/null)" && [ "$ok" != "$sha" ]; then
      if [ -x "$label" ] && ! RELEASE_NOTES_FILE="$CHANGELOG" "$label" check "$version" "$prev" "$ok" >/dev/null 2>&1; then
        todo=" The newest commit whose docs were checked, ${ok:0:12}, does not hold the \"In image $version\" labels. $RECORD_HINT (Record it on a commit that holds the labels.)"
      else
        todo=" To release now: run Release again with the commit box blank; it takes ${ok:0:12}, the newest commit whose docs were checked."
      fi
    else
      todo=" $RECORD_HINT"
    fi
  fi

  # 4. Known issues checked since the previous release.
  local ki_date prev_date
  if ! ki_date="$(known_issues_checked "$sha" 2>&1)"; then
    echo "$KNOWN_ISSUES: $ki_date"
    problems+=("known issues page has no usable checked date: $ki_date")
  elif [ -n "$prev" ] && git cat-file -e "$prev^{commit}" 2>/dev/null; then
    prev_date="$(git show -s --format=%cs "$prev")"
    if [[ "$ki_date" < "$prev_date" ]]; then
      echo "$KNOWN_ISSUES: known issues were last checked on $ki_date, older than the previous release ($prev_date at ${prev:0:12}); re-check the list and update the checked date"
      problems+=("known issues list is older than the previous release ($ki_date before $prev_date): re-check every entry, update \"checked:\" in $KNOWN_ISSUES, and release again")
    fi
  fi

  if [ "${#problems[@]}" -gt 0 ]; then
    local joined="" p
    for p in "${problems[@]}"; do joined="${joined:+$joined; }$p"; done
    echo "Release blocked: $joined.$todo"
    return 1
  fi
  echo "release-docs-gate: ok for $version ($stage) at ${sha:0:12}"
}

cmd_prev() {
  local repo tag sha
  repo="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY}"
  # BOS-4141: both reads retry a GitHub 429, 5xx or timeout (retry-external.sh); a refusal fails at once.
  # BOS-4148: never a draft. A rehearsal's throwaway draft is the newest entry while it exists (or after a killed run).
  tag="$("$HERE/retry-external.sh" --label "gh release list" -- gh release list --exclude-drafts --limit 1 --json tagName --jq '.[0].tagName // ""')" || die "could not list the releases"
  [ -n "$tag" ] || return 0
  sha="$("$HERE/retry-external.sh" --label "gh api release $tag" -- gh api "repos/$repo/releases/tags/$tag" --jq .target_commitish)" || die "could not read $tag"
  if [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then echo "$sha"; fi
}

case "${1:-}" in
  stage-of) shift; stage_of "${1:?version}" || { echo "release-docs-gate: can't tell the stage of '$1'" >&2; exit 1; } ;;
  prev) cmd_prev ;;
  covered) shift; cmd_covered "$@" ;;
  candidates) shift; cmd_candidates "$@" ;;
  newest-covered) shift; cmd_newest_covered "$@" ;;
  check) shift; cmd_check "$@" ;;
  *) sed -n '2,15p' "$0" >&2; exit 2 ;;
esac
