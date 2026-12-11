import type { CSSProperties, ReactNode } from "react";
import { isInsidePart, type Breakdown as BreakdownData } from "@boss-man/shared";

/**
 * BOS-3455: one way to show a total and the parts it is made of. The parts, then a last line for whatever they do not cover
 * ("Not itemised"), then the total, so the lines on screen always add up. A leftover that is negative (the parts came to
 * more than the total) is shown as "Overlap", never as a leftover. Parts shown only for information (already inside another
 * part, or measured on another disk) are listed apart in a line under the table and never added. The caller formats numbers.
 * `id` prefixes the test ids: `<id>-part-<key>`, `<id>-remainder`, `<id>-total`, `<id>-apart`.
 */
export function Breakdown({
  id,
  breakdown,
  format,
  change,
  remainderNote,
  totalLabel,
  ceilingText,
}: {
  id: string;
  breakdown: BreakdownData;
  format: (n: number) => string;
  /** The 7-day change text for a part, or "" when none is known. */
  change?: (value: number, weekAgo: number) => string;
  /** One plain line under the leftover, on what it holds. */
  remainderNote?: string;
  totalLabel: string;
  /** BOS-3548: the line under a part that is watched against a ceiling (its `ceiling` is a number or null, not absent): says the ceiling, or that none is set. */
  ceilingText?: (value: number, ceiling: number | null) => string;
}) {
  const b = breakdown;
  // BOS-3603: a part that sits inside another part (OpenCode's history inside the runner's working data) is listed right under it, marked
  // "of which", and is not in the sum: the lines that are not "of which" add up to the total with the leftover line. Done depth-first, so a
  // part inside an "of which" part stays under it too.
  const ordered = (() => {
    const out: typeof b.parts = [];
    const placed = new Set<string>();
    const place = (p: (typeof b.parts)[number]) => {
      if (placed.has(p.key)) return;
      placed.add(p.key);
      out.push(p);
      for (const c of b.parts) if (c.insideKey === p.key && isInsidePart(c, b.parts)) place(c);
    };
    for (const p of b.parts) if (!isInsidePart(p, b.parts)) place(p);
    for (const p of b.parts) place(p); // anything left (a mark that loops back on itself) still shows
    return out;
  })();
  // BOS-3544: rows are a CSS grid, not a table. A table takes its minimum width from the widest column, so at the owner's
  // text size it could be wider than the card and the figures were clipped to their leading digits ("15." with no unit).
  // With a grid the label column is `minmax(0, 1fr)` and wraps, and the figure column (`auto`) keeps its whole value and unit.
  const row = { display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", alignItems: "baseline", columnGap: 16 };
  const label = { textAlign: "left" as const, overflowWrap: "anywhere" as const, minWidth: 0 };
  const figure = { textAlign: "right" as const, whiteSpace: "nowrap" as const };
  const note = (text: string | null | undefined) => (text ? <div className="muted" style={{ fontSize: 13 }}>{text}</div> : null);
  const changeLine = (p: (typeof b.parts)[number]) =>
    change && p.weekAgo !== null && p.weekAgo !== undefined ? <div className="muted" style={{ fontSize: 13 }}>{change(p.value, p.weekAgo)}</div> : null;
  const line = (testid: string, left: ReactNode, right: ReactNode, style?: CSSProperties) => (
    <div role="row" data-testid={testid} style={{ ...row, ...style }}>
      <div role="cell" style={label}>{left}</div>
      <div role="cell" style={figure} data-testid={`${testid}-value`}>{right}</div>
    </div>
  );
  return (
    <div data-testid={id} role="table" aria-label={totalLabel}>
      <div style={{ marginTop: 4, fontSize: 14 }} role="rowgroup">
        {ordered.map((p) => {
          const inside = isInsidePart(p, b.parts);
          return (
          <div key={p.key} role="row" data-testid={`${id}-part-${p.key}`} data-inside={inside ? "true" : undefined} style={{ ...row, paddingTop: 2, paddingBottom: 2, borderBottom: "1px solid var(--line)" }}>
            <div role="cell" style={inside ? { ...label, paddingLeft: 20 } : label}>
              {inside ? <span className="muted" data-testid={`${id}-of-which-${p.key}`}>of which </span> : null}
              {p.label}
              {note(p.note)}
              {ceilingText && p.ceiling !== undefined ? (
                <div className="muted" style={{ fontSize: 13, maxWidth: 420 }} data-testid={`${id}-ceiling-${p.key}`}>
                  {ceilingText(p.value, p.ceiling)}
                </div>
              ) : null}
            </div>
            <div role="cell" style={figure} data-testid={`${id}-value-${p.key}`}>
              <span data-testid={`${id}-figure-${p.key}`}>{format(p.value)}</span>
              {changeLine(p)}
            </div>
          </div>
          );
        })}
        {b.overlap > 0
          ? line(`${id}-overlap`, <>Overlap{note("The parts above come to more than the total. They were read at different times, or two of them count the same files.")}</>, format(b.overlap), { paddingTop: 2, paddingBottom: 2, borderBottom: "1px solid var(--line)" })
          : line(`${id}-remainder`, <>{b.remainderLabel}{note(remainderNote)}</>, format(b.remainder), { paddingTop: 2, paddingBottom: 2, borderBottom: "1px solid var(--line)" })}
        {line(`${id}-total`, totalLabel, format(b.total), { fontWeight: 600, borderTop: "1px solid currentColor", paddingTop: 2 })}
      </div>
      {b.mostlyNotItemised && b.overlap === 0 && (
        <p className="muted" style={{ margin: "4px 0", fontSize: 13 }} data-testid={`${id}-mostly`}>
          Most of this is not itemised: {format(b.remainder)} of {format(b.total)} is not broken down above.
        </p>
      )}
      {b.apart.length > 0 && (
        <div className="muted" style={{ fontSize: 13, marginTop: 4 }} data-testid={`${id}-apart`}>
          Shown for information, not added above: {b.apart.map((r) => `${r.label} ${format(r.value)}${r.note ? ` (${r.note})` : ""}${ceilingText && r.ceiling !== undefined ? ` (${ceilingText(r.value, r.ceiling)})` : ""}`).join("; ")}.
        </div>
      )}
    </div>
  );
}
