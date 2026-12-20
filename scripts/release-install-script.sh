#!/usr/bin/env bash
# Shared rules for scripts/install-images.sh in .github/workflows/release.yml and .github/workflows/install-test.yml (BOS-4145).
#
# From 0.1.0-beta.5 on, every release must include scripts/install-images.sh (signed as install-images.sh), and the Install test
# must fail when a release lacks it and must run the exact one-command install text extracted from the built guide page.
# Manual runs (workflow_dispatch) for 0.1.0-beta.4 and older keep the legacy path without the script.
#
# Subcommands:
#   requires-script <version>                          exit 0 if version >= 0.1.0-beta.5, exit 1 if <= 0.1.0-beta.4 (2 on bad version)
#   is-legacy-manual <event_name> <version>            exit 0 only when event_name == workflow_dispatch and version <= 0.1.0-beta.4
#   check-commit <event_name> <version> <sha>          prints "present" or "legacy-missing"; exits 1 with ::error:: if required and absent
#   check-release-assets <event_name> <version> <dir>  prints "has-script" or "legacy-missing"; exits 1 with ::error:: if required and absent
#   extract-guide-command <built-guide-html>           prints the exact primary one-command install extracted from the built guide page
#   run-guide-command <built-guide-html>               extracts and executes the built guide command in an isolated home/project, checks
#                                                      downloaded files, EXPECT_VERSION (if set) + /api/health, records INSTALL_SECONDS_FILE, and cleans up
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die() { echo "release-install-script: $*" >&2; exit 2; }

# Semver check: exit 0 when <version> >= 0.1.0-beta.5 (requires install-images.sh), exit 1 when <= 0.1.0-beta.4.
cmd_requires_script() {
  local raw="${1:-}"
  raw="${raw#v}"
  [[ "$raw" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)(-([0-9A-Za-z.]+))?$ ]] || die "version '$raw' is not like 0.1.0 or 0.1.0-beta.5"
  local major="${BASH_REMATCH[1]}" minor="${BASH_REMATCH[2]}" patch="${BASH_REMATCH[3]}" pre="${BASH_REMATCH[5]:-}"
  # Strip leading zeros before base-10 arithmetic.
  major=$((10#$major)); minor=$((10#$minor)); patch=$((10#$patch))
  if [ "$major" -gt 0 ]; then return 0; fi
  if [ "$minor" -gt 1 ]; then return 0; fi
  if [ "$minor" -lt 1 ]; then return 1; fi
  if [ "$patch" -gt 0 ]; then return 0; fi
  # 0.1.0 stable or prerelease:
  if [ -z "$pre" ]; then return 0; fi
  case "$pre" in
    alpha|alpha.*) return 1 ;;
    beta) return 1 ;;
    beta.*)
      local rest="${pre#beta.}"
      local num="${rest%%.*}"
      if [[ "$num" =~ ^[0-9]+$ ]]; then
        [ $((10#$num)) -ge 5 ] && return 0 || return 1
      fi
      return 0 ;;
    *) return 0 ;;
  esac
}

# Only manual workflow_dispatch runs for 0.1.0-beta.4 and older keep the legacy path.
cmd_is_legacy_manual() {
  local event="${1:-}" version="${2:-}"
  if [ -z "$event" ] || [ -z "$version" ]; then die "usage: is-legacy-manual <event_name> <version>"; fi
  local rc=0
  cmd_requires_script "$version" || rc=$?
  if [ "$rc" -eq 2 ]; then exit 2; fi
  [ "$event" = workflow_dispatch ] && [ "$rc" -eq 1 ]
}

# Checks whether <sha>'s git tree carries scripts/install-images.sh.
# Prints "present" or "legacy-missing" on stdout; annotations go to stderr so command substitution stays clean.
cmd_check_commit() {
  local event="${1:-}" version="${2:-}" sha="${3:-}"
  if [ -z "$event" ] || [ -z "$version" ] || [ -z "$sha" ]; then die "usage: check-commit <event_name> <version> <sha>"; fi
  # Validate version first even when the commit has the script, so a bad version never passes quietly.
  local req_rc=0
  cmd_requires_script "$version" || req_rc=$?
  [ "$req_rc" -ne 2 ] || exit 2
  if [ -n "$(git ls-tree --name-only "$sha" scripts/install-images.sh)" ]; then
    echo "present"
    return 0
  fi
  if [ "$event" = workflow_dispatch ] && [ "$req_rc" -eq 1 ]; then
    echo "::notice title=Legacy release without install-images.sh::Manual release of $version ($sha): 0.1.0-beta.4 and older keep the legacy path without scripts/install-images.sh." >&2
    echo "legacy-missing"
    return 0
  fi
  echo "::error title=Release refused: missing scripts/install-images.sh::Commit $sha has no scripts/install-images.sh. From 0.1.0-beta.5 on (and for all non-manual runs), every release must include scripts/install-images.sh." >&2
  return 1
}

# Checks downloaded release assets in <dir> for install-images.sh and install-images.sh.sigstore.json.
# Prints "has-script" or "legacy-missing" on stdout; annotations go to stderr.
cmd_check_release_assets() {
  local event="${1:-}" version="${2:-}" dir="${3:-}"
  if [ -z "$event" ] || [ -z "$version" ] || [ -z "$dir" ]; then die "usage: check-release-assets <event_name> <version> <dir>"; fi
  local req_rc=0
  cmd_requires_script "$version" || req_rc=$?
  [ "$req_rc" -ne 2 ] || exit 2
  local has_sh=0 has_sig=0
  [ -s "$dir/install-images.sh" ] && has_sh=1
  [ -s "$dir/install-images.sh.sigstore.json" ] && has_sig=1
  if [ "$has_sh" -eq 1 ] && [ "$has_sig" -eq 1 ]; then
    echo "has-script"
    return 0
  fi
  if [ "$has_sh" -eq 1 ] && [ "$has_sig" -eq 0 ]; then
    echo "::error title=Missing install-images.sh signature::Release v$version has install-images.sh but lacks install-images.sh.sigstore.json." >&2
    return 1
  fi
  if [ "$has_sh" -eq 0 ] && [ "$has_sig" -eq 1 ]; then
    echo "::error title=Missing install-images.sh::Release v$version has install-images.sh.sigstore.json but lacks install-images.sh." >&2
    return 1
  fi
  if [ "$event" = workflow_dispatch ] && [ "$req_rc" -eq 1 ]; then
    echo "::notice title=Legacy manual Install test::Manual Install test for v$version (0.1.0-beta.4 or older): release has no install-images.sh; keeping the legacy path." >&2
    echo "legacy-missing"
    return 0
  fi
  echo "::error title=Release lacks install-images.sh::Release v$version does not contain install-images.sh and install-images.sh.sigstore.json. From 0.1.0-beta.5 on (and for all automatic Release runs), every release must publish and sign install-images.sh." >&2
  return 1
}

cmd_extract_guide_command() {
  local html="${1:-}"
  [ -n "$html" ] || die "usage: extract-guide-command <built-guide-html>"
  node "$HERE/extract-guide-command.mjs" "$html"
}

# Rewrites the GitHub owner/repo in a guide command ONLY when GITHUB_REPOSITORY is set to a different repo (a fork
# testing its own releases without rewriting the upstream guide text). Never hardcodes a repository name.
rewrite_repo_if_fork() {
  local cmd="$1" target="${2:-}"
  [ -n "$target" ] || { printf '%s\n' "$cmd"; return 0; }
  [[ "$target" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "GITHUB_REPOSITORY '$target' is not <owner>/<repo>"
  local guide_repo=""
  if [[ "$cmd" =~ https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/releases/download/ ]]; then
    guide_repo="${BASH_REMATCH[1]}"
  fi
  if [ -n "$guide_repo" ] && [ "$guide_repo" != "$target" ]; then
    echo "release-install-script: fork repo ($target != $guide_repo): targeting $target releases" >&2
    printf '%s\n' "${cmd//"$guide_repo"/"$target"}"
  else
    printf '%s\n' "$cmd"
  fi
}

# Extracts the exact primary one-command install from <built-guide-html> and runs it in an isolated HOME and Compose
# project, verifies the downloaded files, final message and /api/health, records INSTALL_SECONDS_FILE, and cleans up.
cmd_run_guide_command() {
  local html="${1:-}"
  [ -n "$html" ] || die "usage: run-guide-command <built-guide-html>"
  local raw_cmd cmd
  raw_cmd="$(cmd_extract_guide_command "$html")"
  cmd="$(rewrite_repo_if_fork "$raw_cmd" "${GITHUB_REPOSITORY:-}")"

  local log port started rc=0
  GUIDE_WORK="$(mktemp -d)"
  GUIDE_HOME="$GUIDE_WORK/home"
  local tty_file="$GUIDE_WORK/tty"
  log="$GUIDE_WORK/guide-command.log"
  GUIDE_PROJ="bmguide$$"
  port="${BOSSMAN_HOST_PORT:-3100}"
  mkdir -p "$GUIDE_HOME"
  printf '127.0.0.1\n' > "$tty_file"

  cleanup_guide() {
    local dir="${GUIDE_HOME:-}/boss-man"
    if [ -n "${GUIDE_PROJ:-}" ] && command -v docker >/dev/null 2>&1; then
      {
        docker rm -f "${GUIDE_PROJ}-updater" "${GUIDE_PROJ}-launcher"
        docker ps -aq --filter "label=com.bossman.install=$GUIDE_PROJ" | xargs -r docker rm -f
        docker ps -aq --filter "label=com.bossman.install=$GUIDE_PROJ" | xargs -r docker rm -f
        if [ -s "$dir/images.env" ] && [ -s "$dir/docker-compose.images.yml" ]; then
          COMPOSE_PROJECT_NAME="$GUIDE_PROJ" docker compose -p "$GUIDE_PROJ" --env-file "$dir/images.env" -f "$dir/docker-compose.images.yml" down -v --remove-orphans
        fi
        docker volume ls -q --filter "label=com.bossman.install=$GUIDE_PROJ" | xargs -r docker volume rm
        docker volume ls -q --filter "name=^${GUIDE_PROJ}_" | xargs -r docker volume rm
      } >/dev/null 2>&1 || true
    fi
    [ -z "${GUIDE_WORK:-}" ] || rm -rf "$GUIDE_WORK"
  }
  trap cleanup_guide EXIT

  echo "Running guide command from $html:"
  echo "  $cmd"
  started=$SECONDS
  # Run with `bash -e -c` (not pipefail): a user's interactive shell does not set pipefail, and an inner `curl | grep -m1`
  # without ?per_page=1 can exit 23 when grep closes the pipe early. A failed outer `curl | bash` (404) is caught by the
  # post-run checks below (downloaded files, "Boss Man is running" output, and /api/health).
  rc=0
  (
    export HOME="$GUIDE_HOME"
    export COMPOSE_PROJECT_NAME="$GUIDE_PROJ"
    export BOSSMAN_INSTALL_TTY="$tty_file"
    export BOSSMAN_INSTALL_WAIT="${INSTALL_WAIT_SECONDS:-300}"
    if [ -n "${GITHUB_REPOSITORY:-}" ]; then export BOSSMAN_INSTALL_REPO="$GITHUB_REPOSITORY"; fi
    bash -e -c "$cmd"
  ) >"$log" 2>&1 </dev/null || rc=$?
  cat "$log"
  if [ "$rc" -ne 0 ]; then
    echo "::error title=Built guide install command failed::The command extracted from $html exited $rc." >&2
    return 1
  fi
  local dir="$GUIDE_HOME/boss-man"
  if [ ! -s "$dir/docker-compose.images.yml" ] || [ ! -s "$dir/images.env" ]; then
    echo "::error title=Built guide install command produced no install::The command extracted from $html exited 0 but did not download docker-compose.images.yml and images.env (for example, curl returned 404 before piping to bash)." >&2
    return 1
  fi
  if [ -n "${EXPECT_VERSION:-}" ]; then
    local want_ver="${EXPECT_VERSION#v}"
    local got_ver
    got_ver="$(grep -s '^BOSSMAN_VERSION=' "$dir/images.env" | tail -n 1 | cut -d= -f2- || true)"
    if [ "$got_ver" != "$want_ver" ]; then
      echo "::error title=Built guide install command installed wrong version::Expected BOSSMAN_VERSION=$want_ver in $dir/images.env, got '${got_ver:-<missing>}' (the releases API may not have returned v$want_ver first)." >&2
      return 1
    fi
  fi
  if ! grep -q 'Boss Man is running' "$log"; then
    echo "::error title=Built guide install command did not finish::The command extracted from $html did not print 'Boss Man is running'." >&2
    return 1
  fi
  if ! curl -fsS "http://127.0.0.1:$port/api/health" >/dev/null 2>&1; then
    echo "::error title=Built guide install command did not answer /api/health::Server did not answer at http://127.0.0.1:$port/api/health after the guide command finished." >&2
    return 1
  fi
  local elapsed=$((SECONDS - started))
  [ "$elapsed" -ge 1 ] || elapsed=1
  if [ -n "${INSTALL_SECONDS_FILE:-}" ]; then
    echo "$elapsed" > "$INSTALL_SECONDS_FILE"
  fi
  echo "release-install-script: built guide command installed Boss Man and /api/health answered (${elapsed}s)"
}

case "${1:-}" in
  requires-script) shift; cmd_requires_script "$@" ;;
  is-legacy-manual) shift; cmd_is_legacy_manual "$@" ;;
  check-commit) shift; cmd_check_commit "$@" ;;
  check-release-assets) shift; cmd_check_release_assets "$@" ;;
  extract-guide-command) shift; cmd_extract_guide_command "$@" ;;
  run-guide-command) shift; cmd_run_guide_command "$@" ;;
  *) sed -n '2,16p' "$0" >&2; exit 2 ;;
esac
