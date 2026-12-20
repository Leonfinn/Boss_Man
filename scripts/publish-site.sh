#!/usr/bin/env bash
# Publishes the website (apps/site) to Cloudflare Pages, and tells IndexNow which pages changed (BOS-1737).
# The one publish procedure: every release ends with it (docs/18-website.md), so the "What's new" page
# reaches the live site and the search engines hear about the changed pages.
#
#   scripts/publish-site.sh
#
# It builds the site from the commit checked out here, saves the live sitemap, deploys, then runs the
# IndexNow notice against the previous sitemap. The notice is best-effort: a failed one never fails a
# publish (it retries once, then runs INDEXNOW_ON_FAILURE, which prints a RAISE-CEO-TICKET line the publishing
# agent turns into a CEO ticket).
#
# Settings come from the environment, never from this file (it works on any host, with any Cloudflare account).
# Store them once in Boss Man's Settings → Secrets (every run gets them); a value set in the command overrides it:
#   SITE_URL            the site's https origin, e.g. https://example.com (the build refuses anything else).
#   UMAMI_SCRIPT_URL    the https address of the Umami script, and UMAMI_WEBSITE_ID the site's ID (both public; set both or
#   UMAMI_WEBSITE_ID    neither). The build then adds the script to every page and its pre-publish check fails the
#                       publish if a page lacks it. Empty: no statistics and a warning.
#   CF_PAGES_PROJECT    the Cloudflare Pages project name. When it is empty, only the build runs and nothing is deployed.
#   INDEXNOW_KEY        the key from Boss Man's Secrets screen. Empty: no key file is served and no notice is sent.
#   INDEXNOW_ON_FAILURE a shell command to run after the notice fails twice (it gets a plain summary in
#                       INDEXNOW_FAILURE). The publish step supplies scripts/request-ceo-ticket.sh, which prints a
#                       RAISE-CEO-TICKET line for the publishing agent to report with create_ticket; set it to
#                       override, or to empty to only print the failure.
#   DIST_TMP            where the build, the previous sitemap and the deploy log are kept; a fresh temp dir by default.
#                       Must be writable and persist until the script ends (not a fixed /tmp path; mktemp is used).
#   WRANGLER            the wrangler command, default "npx --yes wrangler@4".
#   CF_PAGES_BRANCH     the production branch, default main.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

die() { echo "publish-site: $*" >&2; exit 1; }

[ -n "${SITE_URL:-}" ] || die "SITE_URL is not set. Add it in Settings → Secrets (the stored value every run gets), e.g. https://example.com; or set it in the command to override for one publish"
site_url="${SITE_URL%/}"
case "$site_url" in
  https://*) ;;
  *) die "SITE_URL must be an https address, got '$SITE_URL'" ;;
esac

run_dir="${DIST_TMP:-$(mktemp -d)}"
mkdir -p "$run_dir"
dist="$run_dir/dist"
previous="$run_dir/previous-sitemap.xml"
install -d "$dist"

repo_slug="${GITHUB_REPOSITORY:-$(grep -o '"repo": *"https://github.com/[^"]*"' apps/site/src/site.json 2> /dev/null | sed 's|.*github.com/||; s|"$||' || true)}"

# 0. The published releases, so an "In image <version>" badge on What's new may name only a release that exists (BOS-4376).
# A label is written before its release (the weekly docs check labels the next version), and a refused Release leaves it
# unbuilt; until that release exists its badge says "Not in a release yet" with no link. Fail-safe: when the list cannot
# be read, RELEASED_VERSIONS is empty and no release is linked, so a dead release page is never published.
released_versions=""
if [ -n "$repo_slug" ] && command -v jq > /dev/null && command -v curl > /dev/null; then
  releases_url="https://api.github.com/repos/$repo_slug/releases?per_page=100"
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    releases_json="$(printf 'header = "authorization: Bearer %s"\n' "$GITHUB_TOKEN" | curl -fsS --max-time 20 -K - "$releases_url" 2> /dev/null || true)"
  else
    releases_json="$(curl -fsS --max-time 20 "$releases_url" 2> /dev/null || true)"
  fi
  if [ -n "$releases_json" ]; then
    released_versions="$(printf '%s' "$releases_json" | jq -r '[.[] | select(.draft | not) | .tag_name // empty | ltrimstr("v")] | join(",")' 2> /dev/null || true)"
  fi
fi
export RELEASED_VERSIONS="$released_versions"
if [ -n "$released_versions" ]; then
  echo "publish-site: published releases: $released_versions"
else
  echo "publish-site: could not read the published releases, so What's new will show no release links"
fi

# 0b. The install guide's "last tested" line (BOS-1488): save the newest release's install-result.json, which the Install test
# workflow attaches. Best effort, public GitHub data only: when it cannot be fetched (no jq, no network, no release yet) the
# guide says the install has not been measured; it never shows a guess. INSTALL_RESULT_FILE set by the caller wins.
if [ -z "${INSTALL_RESULT_FILE:-}" ]; then
  if command -v jq > /dev/null && command -v curl > /dev/null && [ -n "$repo_slug" ]; then
    result_url="$(curl -fsS --max-time 20 "https://api.github.com/repos/$repo_slug/releases?per_page=10" 2> /dev/null \
      | jq -r '[.[] | select(.draft | not) | .assets[]? | select(.name == "install-result.json") | .browser_download_url] | first // empty' 2> /dev/null || true)"
    if [ -n "$result_url" ] && curl -fsSL --max-time 20 "$result_url" -o "$run_dir/install-result.json" 2> /dev/null; then
      export INSTALL_RESULT_FILE="$run_dir/install-result.json"
      echo "publish-site: install test result saved from the newest release that has one"
    else
      echo "publish-site: no install test result found (the guide will say it has not been measured)"
    fi
  else
    echo "publish-site: curl, jq or the repository name is missing, so no install test result (the guide will say it has not been measured)"
  fi
fi

# 1. Build from this checkout. SITE_OUT keeps the build out of the repo, so a publish never leaves dist/ behind.
commit="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
echo "publish-site: building $site_url from $commit"
SITE_URL="$site_url" SITE_OUT="$dist" node apps/site/scripts/build.mjs
[ -f "$dist/sitemap.xml" ] || die "the build wrote no sitemap.xml"

# 1b. Refuse to publish a page whose copyable command or download link does not work as pasted (BOS-4138). The build above
# already refused a placeholder the reader must fill in (offline); this checks the live side: every address a command or
# download link names answers 200 right now, and every release file the install command picks exists on the release it
# picks. It needs the network, so it lives here, not in the build. The message names each failing page, command and URL.
echo "publish-site: checking every copyable command and download link works as pasted"
node apps/site/scripts/commands.mjs "$dist" || die "a copyable command or download link on the site does not work as pasted (above); refusing to publish"

# 2. Save the live sitemap first, so the notice can tell which pages changed (not sent if nothing is live yet).
node apps/site/scripts/indexnow.mjs --fetch-previous "$previous" || true

# 3. Deploy. With no project set this is a dry run: the build and the checks above still happen.
if [ -z "${CF_PAGES_PROJECT:-}" ]; then
  echo "publish-site: CF_PAGES_PROJECT is empty (add it in Settings → Secrets to deploy); built only, nothing deployed"
  exit 0
fi
# Cloudflare Pages project names are lowercase letters, digits and dashes: refuse a typo before any deploy.
case "$CF_PAGES_PROJECT" in
  *[!a-z0-9-]*|-*|*-) die "CF_PAGES_PROJECT '$CF_PAGES_PROJECT' is not a valid Cloudflare Pages project name (lowercase letters, digits and dashes)" ;;
esac
branch="${CF_PAGES_BRANCH:-main}"
wrangler="${WRANGLER:-npx --yes wrangler@4}"
echo "publish-site: deploying $dist to Cloudflare Pages project $CF_PAGES_PROJECT (branch $branch)"
# shellcheck disable=SC2086
$wrangler pages deploy "$dist" --project-name "$CF_PAGES_PROJECT" --branch "$branch" --commit-dirty=true \
  | tee "$run_dir/deploy.log"

# 4. Tell IndexNow about the changed pages. Never fails the publish: indexnow.mjs always exits 0, and the
#    "|| true" is a second guard in case node itself cannot start.
echo "publish-site: sending the IndexNow notice"
# A notice that fails twice prints a RAISE-CEO-TICKET line (scripts/request-ceo-ticket.sh) for the publishing agent to
# report with create_ticket. An INDEXNOW_ON_FAILURE set in the command replaces it; an empty one leaves the failure in
# the log only. The hook exits non-zero on purpose, so it must not turn a notice failure into a publish failure: the
# `|| true` below keeps that promise.
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -n "${INDEXNOW_ON_FAILURE+set}" ]; then on_failure="$INDEXNOW_ON_FAILURE"; else on_failure="sh $here/request-ceo-ticket.sh"; fi
SITE_URL="$site_url" DIST="$dist" INDEXNOW_ON_FAILURE="$on_failure" node "$here/../apps/site/scripts/indexnow.mjs" --previous "$previous" || true

# 5. Ask GitHub to run the daily install test (BOS-4139) against the page that is now live, so a publish is tested at once and
# not at the next daily run. Best effort and never a failure: it needs GITHUB_TOKEN with permission to run workflows (Actions:
# write), and the workflow must already be on the branch. When it cannot be started, the next daily run still tests the page,
# at most a day later; this says so in the log. LIVE_INSTALL_WORKFLOW="" switches it off; LIVE_INSTALL_DISPATCH_REF is the branch (default main).
live_workflow="${LIVE_INSTALL_WORKFLOW-live-install-test.yml}"
if [ -z "$live_workflow" ]; then
  :
elif [ -z "${GITHUB_TOKEN:-}" ] || [ -z "$repo_slug" ] || ! command -v curl > /dev/null; then
  echo "publish-site: no GitHub token here, so the daily install test was not started for this publish; the next daily run tests the live page"
else
  dispatch_url="https://api.github.com/repos/$repo_slug/actions/workflows/$live_workflow/dispatches"
  if printf 'header = "authorization: Bearer %s"\n' "$GITHUB_TOKEN" \
    | curl -fsS --max-time 20 -X POST -K - -H "accept: application/vnd.github+json" -d "{\"ref\":\"${LIVE_INSTALL_DISPATCH_REF:-main}\"}" "$dispatch_url" > /dev/null 2>&1; then
    echo "publish-site: started the daily install test on the live page ($live_workflow)"
  else
    echo "publish-site: could not start the daily install test (the token may lack permission to run workflows); the next daily run tests the live page, at most a day later"
  fi
fi
echo "publish-site: done"
