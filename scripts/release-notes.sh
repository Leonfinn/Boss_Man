#!/usr/bin/env bash
# The body of a weekly beta pre-release (BOS-2662): the "What's new" lines that were added to CHANGELOG.md between the
# last beta's commit and this one. Those lines are written per change, in plain words, by the Release Manager, and the
# website's "What's new" page is built from the same file, so the release and the site say the same thing and nobody
# pastes anything on release day.
#
#   release-notes.sh <previous commit> <this commit>
#
# Prints the notes body (Markdown) on stdout. With no new lines it says so in one sentence. Fails only on a bad argument;
# an earlier commit that is not in the history gives the one-sentence body too (the release must not be held up by notes).
#
# BOS-5158: a line added after the previous release's commit but labelled on main for an image that is already released
# (a git tag v<version>, made only by a public release, not a rehearsal's draft) is left out. It describes work already in
# that earlier image (for example beta.8's 29 December lines, which reached main after beta.8's commit), so it is not new
# in this release. Labels are read from main (RELEASE_DOCS_RECORD_REF, default origin/main), the same place the image
# label gate reads them. Every other added line is printed as before: one labelled for this release, one unlabelled or
# under "Not in an image yet" (which the label gate refuses before a release), and one labelled for an unreleased image.
set -euo pipefail

prev="${1:-}"
cur="${2:?this commit}"
FILE="${RELEASE_NOTES_FILE:-CHANGELOG.md}"

# Where the labels are read from, as in scripts/changelog-label.sh (BOS-3203): main's newest commit, falling back to the
# commit being released only when main is missing (a local copy).
record_ref() {
  local ref="${RELEASE_DOCS_RECORD_REF:-origin/main}"
  if git rev-parse --verify -q "$ref^{commit}" >/dev/null; then echo "$ref"; else echo "$1"; fi
}

# The versions whose image is already released: every git tag v<version> naming a commit. Public releases make that tag
# (scripts/release-publish.sh); a rehearsal's draft makes none.
released_versions() {
  local t
  while IFS= read -r t; do
    t="${t#v}"
    [[ "$t" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || continue
    [ "$t" != "${RELEASE_VERSION:-}" ] || continue
    git rev-parse --verify -q "refs/tags/v$t^{commit}" >/dev/null 2>&1 || continue
    printf '%s\n' "$t"
  done < <(git for-each-ref --format='%(refname:short)' 'refs/tags/v*' 2>/dev/null || true)
}

lines=""
if [ -n "$prev" ] && git cat-file -e "$prev^{commit}" 2>/dev/null; then
  # Added bullet lines only; a reworded line shows once (its new text). -U0: no context lines.
  lines="$(git diff --no-color -U0 "$prev" "$cur" -- "$FILE" | sed -n 's/^+\(- .*\)$/\1/p')"
fi

# Leave out added lines that sit on main under a label for an already-released image (BOS-5158).
if [ -n "$lines" ]; then
  ref="$(record_ref "$cur")"
  if main_text="$(git show "$ref:$FILE" 2>/dev/null)"; then
    released="$(released_versions)"
    if [ -n "$released" ]; then
      addedf="$(mktemp)"; mainf="$(mktemp)"; omitf="$(mktemp)"
      printf '%s\n' "$lines" > "$addedf"
      printf '%s\n' "$main_text" > "$mainf"
      awk -v released="$released" '
        BEGIN { n = split(released, r, "\n"); for (i = 1; i <= n; i++) if (r[i] != "") rel["**In image " r[i] "**"] = 1 }
        FNR == NR { added[$0] = 1; next }
        /^## / { label = ""; next }
        /^\*\*(Not in an image yet:|In image )/ { label = $0; next }
        /^- / && ($0 in added) {
          if (label in rel) seen_rel[$0] = 1; else seen_other[$0] = 1
        }
        END { for (l in added) if ((l in seen_rel) && !(l in seen_other)) print l }
      ' "$addedf" "$mainf" > "$omitf"
      if [ -s "$omitf" ]; then
        lines="$(printf '%s\n' "$lines" | grep -vxF -f "$omitf" || true)"
      fi
      rm -f "$addedf" "$mainf" "$omitf"
    fi
  fi
fi

# The stage word (beta, rc, ...) comes from the one helper that knows it (BOS-2666); no version given means beta.
stage=beta
if [ -n "${RELEASE_VERSION:-}" ]; then
  stage="$("$(dirname "${BASH_SOURCE[0]}")/release-docs-gate.sh" stage-of "$RELEASE_VERSION")"
fi
if [ "$stage" = stable ]; then label="release"; else label="$stage"; fi
if [ -n "$lines" ]; then
  printf "## What's new in this %s\n\n%s\n\n" "$label" "$lines"
else
  printf "No changes you will notice in this %s.\n\n" "$label"
fi
first="$(printf '%s' "${label:0:1}" | tr '[:lower:]' '[:upper:]')"
printf "%s%s. The images are listed, by digest and architecture, in release.json, which is signed (release.json.sigstore.json).\n" "$first" "${label:1}"

# BOS-2903, design 3.4: one pointer line to the website, so a source install knows this release is nothing new for it and
# how to see which image has each change. The address is the configured site's (SITE_URL), never a host typed into the
# repo, the same one scripts/publish-site.sh and the site build use. The words match the website's "Built from source"
# explainer box (apps/site/scripts/build.mjs), which says "You get each change as soon as it is added. Update your server
# to pick it up." SITE_URL is not set (a fork has no website): leave the line out rather than guess an address. An address
# that is not https is left out too, since it could not make a working link.
site_url="${SITE_URL:-}"; site_url="${site_url%/}"
case "$site_url" in
  https://*) ;;
  "") ;;
  *) site_url="" ;;
esac
if [ -n "$site_url" ]; then
  printf "\nBuilt from source? You get each change as soon as it is added. Update your server to pick it up. What's new shows which image has each change: %s/whats-new\n" "$site_url"
fi
