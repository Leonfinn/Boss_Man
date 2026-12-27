// BOS-3455: a total and its parts that always add up. Every owner-facing card that shows a total with the parts it is made of
// (the disk card's bytes, and later money and token figures) builds it with this, so a gap can never be hidden or shown as if the
// figures were complete: whatever the parts do not cover is one last line, "Not itemised", and a negative one (the parts came to
// more than the total) is reported as an overlap, never clipped to 0. Pure and unit-free: it adds numbers, the caller formats them.

export type BreakdownPart = {
  key: string;
  label: string;
  /** In whatever unit the card uses (bytes, cents, tokens). */
  value: number;
  /** One plain line on what the part is. */
  note?: string | null;
  /** The same part a week ago, when it is known (null or absent: no change is shown, never a guess). */
  weekAgo?: number | null;
  /**
   * BOS-3548: the most this part is expected to hold, for a part that has a clean-up with a ceiling (the disk card's runner folders).
   * A number: the ceiling. Null: this kind of part is watched against a ceiling and none is set. Absent: the card does not use ceilings.
   * Never added to anything: it is for display and for the server's watch.
   */
  ceiling?: number | null;
  /**
   * BOS-3603: the key of another part in `parts` that already holds this one (OpenCode's history inside the runner's working data).
   * The card shows it under that part as "of which" and `breakdown()` does not add it, so the lines on screen still add up to the total.
   * Set only when that part is itself in `parts` (see `markInside`); otherwise this part is a line of its own and is added.
   */
  insideKey?: string | null;
  /**
   * BOS-4721: the biggest parts inside this one (the split the runner measured), when it has them and they are kept as data
   * rather than only in `note` (the disk card's runner folders). The same bytes the note's "Inside:" sentence lists.
   */
  inside?: { name: string; bytes: number }[];
};

export type Breakdown = {
  total: number;
  /** The parts that make up the total, in the order they were given. */
  parts: BreakdownPart[];
  /** Parts shown for information that are NOT added to the sum: already inside another part, or measured somewhere else (another disk). */
  apart: BreakdownPart[];
  /** The sum of `parts`. */
  sum: number;
  /** total − sum. Negative when the parts came to more than the total: see `overlap`. Always `sum + remainder === total`. */
  remainder: number;
  /** How much the parts came to more than the total (0 when they did not). The remainder line is then not shown as a leftover. */
  overlap: number;
  /** The wording of the last line: always "Not itemised" unless a caller names a better one. */
  remainderLabel: string;
  /** True when most of the total (more than `mostlyShare`, 25% by default) is not itemised, so the card says so in words. */
  mostlyNotItemised: boolean;
};

export const NOT_ITEMISED = "Not itemised";

/** The parts a card adds: every part that is not marked as inside another one of the list. A mark naming a part that is absent is ignored (the part is then added). */
export const isInsidePart = (p: BreakdownPart, parts: BreakdownPart[]): boolean => !!p.insideKey && p.insideKey !== p.key && parts.some((o) => o.key === p.insideKey);

export function breakdown(total: number, parts: BreakdownPart[], opts: { apart?: BreakdownPart[]; remainderLabel?: string; mostlyShare?: number } = {}): Breakdown {
  const sum = parts.reduce((a, p) => a + (isInsidePart(p, parts) ? 0 : p.value), 0);
  const remainder = total - sum;
  const mostlyShare = opts.mostlyShare ?? 0.25;
  return {
    total,
    parts,
    apart: opts.apart ?? [],
    sum,
    remainder,
    overlap: remainder < 0 ? -remainder : 0,
    remainderLabel: opts.remainderLabel ?? NOT_ITEMISED,
    mostlyNotItemised: total > 0 && remainder / total > mostlyShare,
  };
}

/** BOS-3472: the overlap line's note, shared by `<Breakdown>` and the cards that keep their own rows. */
export const OVERLAP_NOTE = "The parts above come to more than the total. They were read at different times, or two of them count the same files.";

/**
 * BOS-3472: the last line a card that keeps its own row layout (a list, a table) adds under its parts: "Not itemised" for a
 * leftover, "Overlap" when the parts came to more than the total, or null when the parts cover the total to within
 * `tolerance` (default under one unit: a money figure in micros or a token count can't be split finer, so a float's
 * last-digit error never shows as a line). `mostly` is set when the leftover is more than the card's share (25%), so the
 * card says "most of this is not itemised" in words.
 */
export function leftoverLine(b: Breakdown, tolerance = 1): { kind: "remainder" | "overlap"; label: string; value: number; note: string | null; mostly: boolean } | null {
  if (b.overlap >= tolerance) return { kind: "overlap", label: "Overlap", value: b.overlap, note: OVERLAP_NOTE, mostly: false };
  if (b.remainder < tolerance) return null;
  return { kind: "remainder", label: b.remainderLabel, value: b.remainder, note: null, mostly: b.mostlyNotItemised };
}

/** BOS-3472: the words of the "most of this is not itemised" line, in one place for every card. */
export function mostlyNotItemisedText(b: Breakdown, format: (n: number) => string): string {
  return `Most of this is not itemised: ${format(b.remainder)} of ${format(b.total)} is not broken down above.`;
}
