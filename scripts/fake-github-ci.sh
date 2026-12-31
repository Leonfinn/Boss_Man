#!/usr/bin/env bash
# Test stand-in only, never used by a release: GitHub's answers about main's CI runs (BOS-4846), so the tests of
# release-candidate.sh, release-pick.sh and release.yml's button step all read the same shapes. No network.
#
#   FAKE=<folder> fake-github-ci.sh <path after /repos/<owner>/<repo>, with its query>
#
# $FAKE/ci/<sha> holds the CI runs of one commit, oldest first, one JSON object per line. What a line leaves out is filled
# in: {} is a push run on main that passed with every job run. Fields: event, status, conclusion, branch, attempt (2 = a
# re-run), jobs ({"<job>": "<conclusion>"}, null for a job that has not finished; an unfinished run lists its jobs so).
# $FAKE/ci-error answers every call with the body GitHub gives for a repository the token can't see.
# Every path asked for is added to $FAKE/calls.
set -euo pipefail

path="${1:?path}"
printf '%s\n' "$path" >>"$FAKE/calls"
if [ -e "$FAKE/ci-error" ]; then
  echo '{"message":"Not Found","documentation_url":"https://docs.github.com"}'
  exit 0
fi

query() { printf '%s' "$path" | sed -nE "s/^[^?]*\\?(.*&)?$1=([^&]*).*/\\2/p"; }

shopt -s nullglob
runs="$(jq -n -c '
  [inputs | . + {sha: (input_filename | split("/") | last)}] | group_by(.sha) | map(to_entries) | add // []
  | to_entries | map(.key as $n | .value.key as $nth | .value.value
    | (.status // "completed") as $status
    | {id: (1000 + $n), head_sha: .sha, head_branch: (.branch // "main"), event: (.event // "push"), status: $status,
       conclusion: (if $status == "completed" then (.conclusion // "success") else null end),
       run_attempt: (.attempt // 1),
       created_at: "2026-01-01T00:00:0\($nth)Z", html_url: "https://github.example/runs/\(1000 + $n)",
       jobs: ((.jobs // ({"changes": "success", "web-browser": "success", "check": "success", "images (amd64)": "success"}
           | if $status == "completed" then . else map_values(null) end))
         | to_entries | map({name: .key, status: (if .value then "completed" else "queued" end), conclusion: .value}))})' "$FAKE"/ci/* /dev/null)"

case "$path" in
  /actions/workflows/ci.yml/runs\?*)
    sha="$(query head_sha)"; page="$(query page)"; per="$(query per_page)"
    printf '%s' "$runs" | jq -c --arg sha "$sha" --argjson page "${page:-1}" --argjson per "${per:-30}" '
      map(select($sha == "" or .head_sha == $sha) | del(.jobs))
      | {total_count: length, workflow_runs: .[(($page - 1) * $per):($page * $per)]}' ;;
  /actions/runs/*/jobs\?*)
    id="${path#/actions/runs/}"; id="${id%%/*}"
    printf '%s' "$runs" | jq -c --argjson id "$id" '.[] | select(.id == $id) | {total_count: (.jobs | length), jobs}' ;;
  *) echo "fake-github-ci: unexpected call $path" >&2; exit 22 ;;
esac
