// Custom board columns over fixed system states (R17). Owners rename and split columns
// freely; agents only ever see the fixed states, so renaming a column never confuses them.

// DR-080 (BOS-3108): "watching" is merged work (or a check ticket whose build merged) waiting on its after-merge
// checks. Only Boss Man puts a ticket there; it leaves by itself when the checks are reported or the watch ends.
export const SYSTEM_STATES = ["backlog", "ready", "in_progress", "blocked", "watching", "review", "done"] as const;
export type SystemState = (typeof SYSTEM_STATES)[number];

export type ColumnSpec = { name: string; systemState: SystemState; wipLimit?: number | null };

export const WATCHING_COLUMN: ColumnSpec = { name: "Watching", systemState: "watching" };

export const DEFAULT_COLUMNS: ColumnSpec[] = [
  { name: "Backlog", systemState: "backlog" },
  { name: "Ready", systemState: "ready" },
  { name: "In progress", systemState: "in_progress" },
  { name: "Blocked", systemState: "blocked" },
  WATCHING_COLUMN,
  { name: "Review", systemState: "review" },
  { name: "Done", systemState: "done" },
];

/**
 * A board saved before DR-080 has no Watching column: add one right after its (last) Blocked column, under a name no
 * other column uses. Unchanged when it already has one. Used by company import, so an old export still loads.
 */
export function withWatchingColumn<C extends ColumnSpec>(columns: C[]): (C | ColumnSpec)[] {
  if (columns.some((c) => c.systemState === "watching")) return columns;
  const names = new Set(columns.map((c) => c.name.trim().toLowerCase()));
  let name = WATCHING_COLUMN.name;
  for (let i = 2; names.has(name.toLowerCase()); i++) name = `${WATCHING_COLUMN.name} ${i}`;
  let at = -1;
  columns.forEach((c, i) => (c.systemState === "blocked" ? (at = i) : null));
  const out: (C | ColumnSpec)[] = [...columns];
  out.splice(at + 1, 0, { name, systemState: "watching" });
  return out;
}

/** Every state needs at least one column, or tickets in it would vanish from the board. */
export function columnProblems(columns: ColumnSpec[]): string[] {
  const problems: string[] = [];
  if (columns.length === 0) problems.push("A board needs at least one column per state.");
  const names = new Set<string>();
  for (const c of columns) {
    const key = c.name.trim().toLowerCase();
    if (!key) problems.push("Column names can't be empty.");
    if (names.has(key)) problems.push(`Two columns are called "${c.name}".`);
    names.add(key);
    if (c.wipLimit != null && (!Number.isInteger(c.wipLimit) || c.wipLimit < 1)) problems.push(`"${c.name}" needs a card limit of 1 or more, or none.`);
    // DR-080: Boss Man moves tickets into Watching by itself, so a card limit there could only be broken, never kept.
    else if (c.wipLimit != null && c.systemState === "watching") problems.push(`"${c.name}" shows Watching, which Boss Man fills by itself, so it can't have a card limit.`);
  }
  for (const s of SYSTEM_STATES) {
    if (!columns.some((c) => c.systemState === s)) problems.push(`No column shows the "${s}" state.`);
  }
  return problems;
}

/** A ticket's due date: its own, else its milestone's target date (R16). */
export function effectiveDueDate(ticketDue: string | null, milestoneTarget: string | null): string | null {
  return ticketDue ?? milestoneTarget ?? null;
}

/** A ticket's state note for an agent, with its age; flagged when the ticket has moved or the owner has acted since it was written (R85, BOS-123). */
export function stateNoteLine(
  t: { stateNote: string | null; stateNoteAt: Date | null; lastActivityAt: Date; stateNoteStaleAt?: Date | null; stateNoteStaleReason?: string | null },
  now: Date,
): string | null {
  if (!t.stateNote || !t.stateNoteAt) return null;
  const ago = (d: Date) => {
    const m = Math.max(0, Math.round((now.getTime() - d.getTime()) / 60_000));
    return m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
  };
  const byOwner = t.stateNoteStaleAt != null && t.stateNoteStaleAt > t.stateNoteAt;
  // Say what the owner did and when, so the reader checks that and not the whole note (BOS-1192).
  const flag = byOwner ? ` (${staleNoteWhy(t.stateNoteStaleReason, ago(t.stateNoteStaleAt!))})` : t.stateNoteAt < t.lastActivityAt ? " (may be out of date)" : "";
  return `State note (${ago(t.stateNoteAt)} ago): ${t.stateNote}${flag}`;
}

/** The plain statement that goes after a state note the owner's action touched: what they did and how long ago (BOS-1192). */
export function staleNoteWhy(reason: string | null | undefined, ago: string): string {
  return reason ? `after this was written, ${reason}, ${ago} ago` : `the owner acted on this ticket ${ago} ago, after this was written`;
}

/** A company's ticket prefix, as in HOL-12: 1 to 10 capital letters or digits. */
export const TICKET_PREFIX = /^[A-Z0-9]{1,10}$/;
/** The prefix a company starts with: the first three letters or digits of its name (as migration 0056 did). */
export const defaultTicketPrefix = (name: string) => name.replace(/[^A-Za-z0-9]/g, "").slice(0, 3).toUpperCase() || "TKT";
/** The most tickets one Board "Select" action may change in a request (BOS-2193). */
export const BULK_TICKET_MAX = 100;
/** How a ticket is referred to, e.g. HOL-12; null for one without a number yet. */
export const ticketRef = (prefix: string | null | undefined, number: number | null | undefined) => (number ? `${prefix || "T"}-${number}` : null);

/** Who a system note on a ticket is from: Boss Man, or the tool it was imported from (delivery "from:<tool>"). */
export function systemAuthor(delivery: string | null | undefined): string {
  return delivery?.startsWith("from:") ? `${delivery.slice(5)} (imported)` : "Boss Man";
}
