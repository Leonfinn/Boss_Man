#!/usr/bin/env bash
# Tests for scripts/changelog-label.sh (BOS-2841) on a throw-away git repository: no GitHub, no network.
# One test per case: a release labels only its own lines, a re-run is a no-op, the docs gate's two-line refusal still
# fires on a labelled file, and the release gate passes a labelled commit and refuses an unlabelled one.
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
L="$REPO_ROOT/scripts/changelog-label.sh"
GATE="$REPO_ROOT/scripts/release-docs-gate.sh"
S="$(mktemp -d)"; trap 'rm -rf "$S"' EXIT
fail() { echo "changelog-label.test.sh: FAIL: $*" >&2; exit 1; }

G="$S/repo"; mkdir -p "$G"
git -C "$G" init -q -b main
git -C "$G" config user.email t@example.com; git -C "$G" config user.name t
commit() { git -C "$G" add -A; git -C "$G" commit -qm "$1"; git -C "$G" rev-parse HEAD; }
NOT_YET='**Not in an image yet:** comes with the next weekly image (Tuesdays).'

# Released earlier: 1 Dec holds an older image label. 8 Dec has a split day: newer lines not in an image, older ones in beta.3.
write_file() { # $1 = the lines under the 8 Dec "not yet" label
  cat >"$G/CHANGELOG.md" <<EOF
# What's new

<!-- Docs checked up to 0123456789abcdef0123456789abcdef01234567 -->

## 8 December 2026

$NOT_YET

$1

**In image 0.1.0-beta.3**

- Older line on the same day.

## 1 December 2026

**In image 0.1.0-beta.3**

- Old line.
EOF
}
write_file "- First new line."
prev="$(commit prev)"
write_file "- First new line.
- Second new line."
cur="$(commit cur)"
cp "$G/CHANGELOG.md" "$S/before.md"

# 1. Unlabelled: the release gate refuses, naming the line and saying what to do.
if out="$(cd "$G" && "$L" check 0.1.0-beta.4 "$prev" "$cur" 2>&1)"; then fail "the gate passed an unlabelled commit"; fi
grep -q 'CHANGELOG.md:.*Not in an image yet' <<<"$out" || fail "the refusal does not name the file and line: $out"
tail -n 1 <<<"$out" | grep 'label 0.1.0-beta.4' >/dev/null || fail "the last line does not say how to fix it: $out"
# BOS-3203: the label gate reads labels from main (RELEASE_DOCS_RECORD_REF), where the website reads them, not from the
# released commit, so a code merge after the docs-check sha cannot push the picked commit back before the labels.
tail -n 1 <<<"$out" | grep -i 'label them on main' >/dev/null || fail "the last line does not say to label on main: $out"

# 2. A release labels only its own lines.
(cd "$G" && "$L" label 0.1.0-beta.4 > "$S/label.out")
grep -q 'labelled 1 date section' "$S/label.out" || fail "expected one section labelled: $(cat "$S/label.out")"
[ "$(grep -c '^\*\*In image 0.1.0-beta.4\*\*$' "$G/CHANGELOG.md")" = 1 ] || fail "expected exactly one beta.4 label"
[ "$(grep -c '^\*\*In image 0.1.0-beta.3\*\*$' "$G/CHANGELOG.md")" = 2 ] || fail "an older label was touched"
grep -q 'Not in an image yet' "$G/CHANGELOG.md" && fail "a not-yet label is left"
# Everything else is byte for byte what it was: the diff is one line.
changed="$(diff "$S/before.md" "$G/CHANGELOG.md" | grep -c '^[<>]' || true)"
[ "$changed" = 2 ] || fail "more than the one label line changed ($changed diff lines)"

# 3. A re-run is a no-op (a resumed release cannot add a second label).
cp "$G/CHANGELOG.md" "$S/once.md"
(cd "$G" && "$L" label 0.1.0-beta.4 > "$S/label2.out")
grep -q 'labelled 0 date section' "$S/label2.out" || fail "re-run reported work: $(cat "$S/label2.out")"
cmp -s "$S/once.md" "$G/CHANGELOG.md" || fail "a re-run changed the file"
(cd "$G" && "$L" label 0.1.0-beta.5 > /dev/null)
cmp -s "$S/once.md" "$G/CHANGELOG.md" || fail "a later version relabelled an already labelled section"

# 4. A label with no entry under it is left alone.
printf '# x\n\n## 9 December 2026\n\n%s\n\n## 8 December 2026\n\n- A line.\n' "$NOT_YET" > "$S/empty.md"
"$L" label 0.1.0-beta.4 "$S/empty.md" > /dev/null
grep -q '^\*\*Not in an image yet' "$S/empty.md" || fail "an empty section was labelled"

# 5. The file's own rules still hold: one "Docs checked up to" line, dates valid and newest first.
[ "$(grep -c '^<!-- Docs checked up to [0-9a-f]\{40\} -->$' "$G/CHANGELOG.md")" = 1 ] || fail "the Docs checked line changed"
dates="$(sed -n 's/^## \([0-9]* [A-Za-z]* 20[0-9][0-9]\)$/\1/p' "$G/CHANGELOG.md")"
[ "$dates" = "$(printf '8 December 2026\n1 December 2026')" ] || fail "date headings changed: $dates"

# 6. The docs gate's own two-line refusal still fires on a labelled file (a second recorded check is still refused).
cur2="$(commit labelled)"
printf '\n<!-- Docs checked up to fedcba9876543210fedcba9876543210fedcba98 -->\n' >> "$G/CHANGELOG.md"
cur3="$(commit twochecks)"
if out="$(cd "$G" && RELEASE_PREV_SHA="$prev" "$GATE" check 0.1.0-beta.4 "$cur3" 2>&1)"; then fail "the docs gate passed a file with two checked lines"; fi
grep -q 'exactly one' <<<"$out" || fail "the docs gate did not refuse on the two lines: $out"

# 7. The release gate passes the labelled commit.
(cd "$G" && "$L" check 0.1.0-beta.4 "$prev" "$cur2") || fail "the gate refused a labelled commit"

# 7b. BOS-4112: a code commit merged on main after the docs-check sha pushes the release's pick back to a commit whose
# own CHANGELOG has no labels yet. Reading the released commit's tree (the old way) refuses it, though the labels are on
# main where the website reads them. The gate must read the labels from main (RELEASE_DOCS_RECORD_REF), so it passes.
# Released sha is still `cur` (unlabelled); main is `cur2` (labelled) plus a later non-CHANGELOG code commit.
git -C "$G" reset -q --soft "$cur2"   # undo nothing in history; ensure main points at the labelled tree
printf 'x\n' > "$G/scripts-code.txt"; mkdir -p "$G/apps"; printf 'code\n' > "$G/apps/code.ts"
code_main="$(commit code-merge-after-labels)"   # main's newest: labels plus a later code change
if (cd "$G" && RELEASE_DOCS_RECORD_REF="$code_main" "$L" check 0.1.0-beta.4 "$prev" "$cur" 2>&1); then :
else fail "the gate refused a commit whose labels are on main but not in its own tree (BOS-4112)"; fi
# And it still refuses when the labels are absent from main too.
git -C "$G" checkout -q "$cur"
if (cd "$G" && RELEASE_DOCS_RECORD_REF="$cur" "$L" check 0.1.0-beta.4 "$prev" "$cur" 2>&1); then fail "the gate passed when main has no labels either"; fi
git -C "$G" checkout -q "$code_main"

# 8. A bad version is refused, nothing is written.
if "$L" label "not a version" "$S/empty.md" > "$S/bad.out" 2>&1; then fail "a bad version was accepted"; fi
grep -q 'is not like' "$S/bad.out" || fail "the bad-version refusal gave no reason: $(cat "$S/bad.out")"

# 9. BOS-5158: a line added after release N's commit but labelled on main for N (an already released image) is accepted
# by the gate for N+1 and left out of N+1's notes, while a line labelled for N+1 is still listed. A new line with no
# label, under "Not in an image yet", or labelled for an image that is not released is still refused.
R="$S/repo-bos-5158"; mkdir -p "$R"
git -C "$R" init -q -b main
git -C "$R" config user.email t@example.com; git -C "$R" config user.name t
rcommit() { git -C "$R" add -A; git -C "$R" commit -qm "$1"; git -C "$R" rev-parse HEAD; }
cat >"$R/CHANGELOG.md" <<EOF
# What's new

## 1 December 2026

**In image 0.1.0-beta.10**

- Old line in the released image.
EOF
relN="$(rcommit "release N")"
git -C "$R" tag v0.1.0-beta.10 "$relN"
cat >"$R/CHANGELOG.md" <<EOF
# What's new

## 3 December 2026

**In image 0.1.0-beta.11**

- New line labelled for beta.11.

## 2 December 2026

**In image 0.1.0-beta.10**

- Late line labelled for beta.10.

## 1 December 2026

**In image 0.1.0-beta.10**

- Old line in the released image.
EOF
curN1="$(rcommit "release N+1 lines")"
if ! out="$(cd "$R" && RELEASE_DOCS_RECORD_REF="$curN1" "$L" check 0.1.0-beta.11 "$relN" "$curN1" 2>&1)"; then
  fail "BOS-5158: the gate refused a line labelled for an already released image: $out"
fi
notes="$(cd "$R" && RELEASE_DOCS_RECORD_REF="$curN1" "$REPO_ROOT/scripts/release-notes.sh" "$relN" "$curN1")"
grep -qx -- "- New line labelled for beta.11." <<<"$notes" || fail "BOS-5158: notes left out a line labelled for this release: $notes"
grep -q "Late line labelled for beta.10" <<<"$notes" && fail "BOS-5158: notes listed a line labelled for an already released image: $notes"

# No label above a new line: refused, as before.
git -C "$R" reset -q --hard "$relN"
cat >"$R/CHANGELOG.md" <<EOF
# What's new

## 3 December 2026

- New line with no image label.

## 1 December 2026

**In image 0.1.0-beta.10**

- Old line in the released image.
EOF
bad="$(rcommit "unlabelled line")"
if out="$(cd "$R" && RELEASE_DOCS_RECORD_REF="$bad" "$L" check 0.1.0-beta.11 "$relN" "$bad" 2>&1)"; then fail "BOS-5158: the gate passed a new line with no image label"; fi
grep -q 'no image label above this entry' <<<"$out" || fail "BOS-5158: the refusal did not name the missing label: $out"

# Under "Not in an image yet": refused, as before.
git -C "$R" reset -q --hard "$relN"
cat >"$R/CHANGELOG.md" <<EOF
# What's new

## 3 December 2026

$NOT_YET

- New line still waiting for an image.

## 1 December 2026

**In image 0.1.0-beta.10**

- Old line in the released image.
EOF
bad="$(rcommit "not-yet line")"
if out="$(cd "$R" && RELEASE_DOCS_RECORD_REF="$bad" "$L" check 0.1.0-beta.11 "$relN" "$bad" 2>&1)"; then fail "BOS-5158: the gate passed a line under Not in an image yet"; fi
grep -q 'Not in an image yet' <<<"$out" || fail "BOS-5158: the refusal did not name the not-yet label: $out"

# Labelled for an image that is not released: refused. beta.12 has no release tag.
git -C "$R" reset -q --hard "$relN"
cat >"$R/CHANGELOG.md" <<EOF
# What's new

## 3 December 2026

**In image 0.1.0-beta.12**

- New line labelled for an image not released yet.

## 1 December 2026

**In image 0.1.0-beta.10**

- Old line in the released image.
EOF
bad="$(rcommit "unreleased label")"
if out="$(cd "$R" && RELEASE_DOCS_RECORD_REF="$bad" "$L" check 0.1.0-beta.11 "$relN" "$bad" 2>&1)"; then fail "BOS-5158: the gate passed a line labelled for an image that is not released"; fi
grep -q 'In image 0.1.0-beta.12' <<<"$out" || fail "BOS-5158: the refusal did not name the unreleased label: $out"

# The notes still list an unlabelled added line (only a line labelled for a released image is left out).
notes="$(cd "$R" && RELEASE_DOCS_RECORD_REF="$bad" "$REPO_ROOT/scripts/release-notes.sh" "$relN" "$bad")"
grep -qx -- "- New line labelled for an image not released yet." <<<"$notes" || fail "BOS-5158: notes dropped a line whose image is not released: $notes"

echo "changelog-label.test.sh: all passed"
