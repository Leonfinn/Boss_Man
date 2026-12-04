import type { Breakdown as BreakdownData } from "@boss-man/shared";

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
  const cell = { paddingRight: 16, verticalAlign: "top" as const };
  const num = { ...cell, textAlign: "right" as const, whiteSpace: "nowrap" as const };
  const note = (text: string | null | undefined) => (text ? <div className="muted" style={{ fontSize: 13, maxWidth: 420 }}>{text}</div> : null);
  return (
    <div data-testid={id}>
      <div style={{ overflowX: "auto", marginTop: 4 }}>
        <table style={{ borderCollapse: "collapse", fontSize: 14 }}>
          <tbody>
            {b.parts.map((p) => (
              <tr key={p.key} data-testid={`${id}-part-${p.key}`}>
                <td style={cell}>
                  {p.label}
                  {note(p.note)}
                  {ceilingText && p.ceiling !== undefined ? (
                    <div className="muted" style={{ fontSize: 13, maxWidth: 420 }} data-testid={`${id}-ceiling-${p.key}`}>
                      {ceilingText(p.value, p.ceiling)}
                    </div>
                  ) : null}
                </td>
                <td style={num}>{format(p.value)}</td>
                <td className="muted" style={{ verticalAlign: "top", whiteSpace: "nowrap" }}>{change && p.weekAgo !== null && p.weekAgo !== undefined ? change(p.value, p.weekAgo) : ""}</td>
              </tr>
            ))}
            {b.overlap > 0 ? (
              <tr data-testid={`${id}-overlap`}>
                <td style={cell}>
                  Overlap
                  {note("The parts above come to more than the total. They were read at different times, or two of them count the same files.")}
                </td>
                <td style={num}>{format(b.overlap)}</td>
                <td />
              </tr>
            ) : (
              <tr data-testid={`${id}-remainder`}>
                <td style={cell}>
                  {b.remainderLabel}
                  {note(remainderNote)}
                </td>
                <td style={num}>{format(b.remainder)}</td>
                <td />
              </tr>
            )}
            <tr data-testid={`${id}-total`} style={{ fontWeight: 600, borderTop: "1px solid currentColor" }}>
              <td style={{ paddingRight: 16 }}>{totalLabel}</td>
              <td style={num}>{format(b.total)}</td>
              <td />
            </tr>
          </tbody>
        </table>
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
