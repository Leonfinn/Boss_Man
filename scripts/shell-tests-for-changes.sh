#!/usr/bin/env bash
# The shell tests (*.test.sh) whose subject changed (BOS-2286), for a list of changed repo paths on stdin, one per line.
# Prints the tracked shell tests that count as touched, one per line. Run from the repo root. Two users share this one rule:
#   - scripts/check-quick.sh runs these tests in a queued check and at the merge gate;
#   - the merge gate's re-run of a shell test GitHub CI failed (apps/server/src/services/ci-flake.ts, gateRerunCommand) asks
#     it whether the branch touches the test: a touched test is the branch's failure and goes back, an untouched one is
#     re-run as a possible one-off.
# A test counts as touched when
#   - it changed, or it names a changed file by its repo path (deploy/ntfy.yml, docker-compose.yml, .github/workflows/ci.yml),
#   - or it names a changed file of its own folder by file name (scripts/x.test.sh runs "$here/x.sh" and the helpers beside it),
#     except that a fixture-paths-only test ignores test-lines-baseline.json, which it names only in a temp-repo fixture (BOS-4564),
#     both on a code line: a line whose first non-space character is # does not count (a trailing "# ..." after code still
#     does, which can only pick a test too many). A test whose subject is reached indirectly names it on a code line too
#     (install-images.test.sh checks apps/updater/src/config.ts exists),
#   - or it reads the whole repo's file list (a `git ls-files` code line with no `cd` into a temp repo: negated-redirect and
#     shell-tests-needed, 1 and 3 s), whatever changed. host-deployer.test.sh lists files of its own temp repo (cd "$T/src")
#     and takes 7 minutes, so it counts only for its own subject.
# An empty list prints nothing.
set -euo pipefail
changed="$(grep -v '^$' || true)"
[ -n "$changed" ] || exit 0
git ls-files '*.test.sh' | while IFS= read -r t; do
  # A whole-repo line runs git ls-files as code: not in a comment or a quoted string (check-quick.test.sh writes such lines
  # into its fixtures), and not after a cd into a temp repo.
  # The path and name rules read code lines only (BOS-3012): caddy-edge.test.sh named scripts/host-deployer.sh in a comment,
  # so the gate bounced its port flake on a branch that changed host-deployer.sh instead of re-running it.
  code="$(grep -vE '^[[:space:]]*#' "$t" || true)"
  # A test that builds temp-repo fixtures naming real repo paths it never reads (check-quick.test.sh, ~100 fixtures naming
  # apps/server/src/mcp.ts, db/schema.ts, styles.css, ...) says so with a marker comment line, and the repo-path rule skips
  # it (BOS-4516: it took 5 minutes on 18 of 28 pre-review checks, for branches that changed no script). The marker is read
  # from the raw file, since the code lines drop comments. The file-name rule for its own folder and the test changing
  # itself still count, so it runs when check-quick.sh, a scripts/ helper it names, or the test changes.
  path_rule=1
  if grep -qE '^# shell-tests-for-changes: fixture-paths-only[[:space:]]*$' "$t"; then path_rule=0; fi
  # BOS-4539: a test that reads files by a glob (deploy-image-pins.test.sh loops `deploy/*.yml`) names no changed file by path, so
  # a new deploy/x.yml image with no digest passed the queued check and failed the merge check (BOS-4445). A glob token on a code
  # line (a path with a / and a *, nothing else special) counts when a changed file matches it. Read per test from its code
  # lines only, and only for a test whose repo paths count (not the fixture-paths-only marker); a glob that names no repo
  # folder (backups/..., a temp-dir name) matches no changed file and costs nothing.
  glob_hit=0
  if [ "$path_rule" = 1 ]; then
    while IFS= read -r g; do
      [ -n "$g" ] || continue
      while IFS= read -r c; do
        # shellcheck disable=SC2053  # the glob is meant as a pattern
        if [[ $c == $g ]]; then glob_hit=1; break 2; fi
      done <<<"$changed"
    done < <(grep -oE '[A-Za-z0-9_.][A-Za-z0-9_./-]*/[A-Za-z0-9_./-]*\*[A-Za-z0-9_./*-]*' <<<"$code" | sort -u || true)
  fi
  if grep -qxF -- "$t" <<<"$changed" || { grep -E "^[^'#]*git( -C \"[^\"]*\")? ls-files" "$t" | grep -qv 'cd '; } \
    || { [ "$path_rule" = 1 ] && grep -qF -f <(printf '%s\n' "$changed") <<<"$code"; } || [ "$glob_hit" = 1 ]; then
    echo "$t"
    continue
  fi
  dir="$(dirname "$t")"
  while IFS= read -r c; do
    [ "$(dirname "$c")" = "$dir" ] || continue
    base="$(basename "$c")"
    # A fixture-paths-only test names scripts/test-lines-baseline.json only in a temp-repo fixture, never reading the real
    # one (BOS-4564): skip that data file for it. Scripts and other data files beside it (e.g. squeeze-skip.txt) still count.
    if [ "$path_rule" = 0 ] && [ "$base" = "test-lines-baseline.json" ]; then continue; fi
    # The file name as a whole word: x.sh must not match check-x.sh.
    if grep -qE "(^|[^A-Za-z0-9_.-])${base//./\\.}([^A-Za-z0-9_.-]|$)" <<<"$code"; then
      echo "$t"
      break
    fi
  done <<<"$changed"
done
