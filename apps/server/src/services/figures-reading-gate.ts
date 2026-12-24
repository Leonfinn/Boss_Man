// BOS-3472 point 5: a branch that adds or changes a figures card (a TOTALS_CARDS card's builder, or the shared total-and-
// parts pieces) reaches review only with one reading on real data: "parts + leftover = total, leftover N%". Tests with
// made-up figures prove the arithmetic; only real data shows that a big part is missing (the 3 Dec disk card: 203 GB of
// 253 GB in no part). Works like `surfaces` (BOS-2733): the author gives it with the move and it is kept in the state note.
// Pure: the caller reads the diff.
import { FIGURES_READING_FILES, type WorkspaceDiff } from "@boss-man/shared";
import { FIGURES_READING_CARDS, figuresReadingFiles } from "./figures-card-reading.js";

export const FIGURES_READING_MAX = 300;
/** "leftover 12%", "leftover: 0.4 %", "leftover ~31%": the share the card's leftover is of its total. */
const LEFTOVER_SHARE = /\bleftover\s*[:=]?\s*~?\s*-?\d+(?:\.\d+)?\s*%/i;

/** The branch's changed files that build or show a figures card. */
export function figuresCardFiles(d: Pick<WorkspaceDiff, "files">): string[] {
  return d.files.map((f) => f.path).filter((p) => FIGURES_READING_FILES.includes(p));
}

/** A problem with the author's reading, or null. */
export function figuresReadingProblem(line: string): string | null {
  const t = line.trim();
  if (/[\r\n]/.test(t)) return "figuresReading must be one line.";
  if (!t.includes("=") || !LEFTOVER_SHARE.test(t)) return `figuresReading needs the reading in this shape: "parts + leftover = total, leftover N%", with the figures read on real data, e.g. "Server health disk: 49.6 GB + 203.4 GB = 253 GB, leftover 80%".`;
  return null;
}

/** True when the summary itself already carries a reading in the asked shape. */
export function summaryHasFiguresReading(summary: string | undefined): boolean {
  return !!summary && summary.includes("=") && LEFTOVER_SHARE.test(summary);
}

export function figuresReadingRefusal(files: string[]): string {
  const named = files.slice(0, 5).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");
  // Name the tool only for cards the tool can actually read: a disk-only branch has no such card.
  const covered = FIGURES_READING_CARDS.filter((card) => files.some((f) => figuresReadingFiles(card).includes(f)));
  const tool = covered.length
    ? `Read it on the live server with the figures_reading tool (cards: ${covered.join(", ")}), then move to review again with`
    : "Read it on the live server, then move to review again with";
  return `This branch changes a figures card (${named}), so the move to review needs one reading on real data (BOS-3472): the card's parts, its "Not itemised" leftover and its total as the live server (or a real copy of its data) shows them, and the leftover's share. ${tool} figuresReading: "parts + leftover = total, leftover N%", e.g. "Spend page, last 30 days: $41.20 + $0.00 = $41.20, leftover 0%". A leftover over 25% is shown on the card as "most of this is not itemised"; say what it holds if you know.`;
}
