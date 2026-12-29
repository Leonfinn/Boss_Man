// BOS-4468 (T2 of BOS-4433): shared work-in-hand summary types and plain-English wording helpers for the Board,
// Ticket page, Workflow report, and Settings. Kept in shared so server and web always agree on the exact lines.

export type WorkInHandNext = { id: string; ref: string; title: string; state: string };

export type WorkInHandSummary = {
  /** Started, not merged or done (whole company, excluding owner-assigned). */
  count: number;
  /** Company work-in-hand limit (Settings). */
  limit: number;
  /** Places kept at the top of the company limit for urgent, live-fix, or root-of-wait work. */
  kept: number;
  /** Ordinary starts pause at count >= ordinaryLimit (limit - kept). */
  ordinaryLimit: number;
  /** Kept places currently held by started work. */
  keptInUse: number;
  /** Tickets merged in this company over the last 7 days. */
  mergedLast7Days: number;
  /** Tickets merged per day over the last 7 days (rounded to 1 decimal place). */
  mergedPerDay: number;
  /** Closest ticket in hand to merging or finishing, if any. */
  nextToLand: WorkInHandNext | null;
};

export type WorkInHandDailyRow = { date: string; merged: number; cancelled: number };

export type WorkInHandReport = WorkInHandSummary & {
  /** Last 7 UTC days, oldest first: how many tickets merged or were cancelled each day. */
  daily: WorkInHandDailyRow[];
};

/** Compact live detail attached to a `hand_agent` or `hand_company` StartHold. */
export type InHandHoldDetail = {
  full: "agent" | "company";
  who?: string | null;
  count: number;
  limit: number;
  ordinaryLimit?: number;
  kept: number;
  keptTaken?: boolean;
  /** True when the agent's own kept place is taken (false when the company's kept places are what's taken). */
  agentKeptTaken?: boolean;
  /** Closest ticket in hand to merging or finishing in this scope (e.g. "BOS-4402"). */
  nextRef?: string | null;
  /** Closest kept-place ticket in this scope when keptTaken is true (e.g. "BOS-99"). */
  keptRef?: string | null;
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Whole numbers without ".0"; decimals to one place (e.g. 0 -> "0", 6 -> "6", 5.4 -> "5.4"). */
export function formatMergedPerDay(mergedPerDay: number): string {
  if (!Number.isFinite(mergedPerDay) || mergedPerDay <= 0) return "0";
  const rounded = Math.round(mergedPerDay * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** Whether ordinary new starts are paused at the company's work-in-hand limit. */
export const workInHandPaused = (s: Pick<WorkInHandSummary, "count" | "ordinaryLimit">): boolean => s.count >= s.ordinaryLimit;

/**
 * Plain-English Board and Reports notice shown whenever ordinary starts pause at the company's work-in-hand limit,
 * including go-live day (e.g. 169 of 40) so it never reads like a fault. Null while under the limit.
 */
export function workInHandPauseLine(s: WorkInHandSummary): string | null {
  if (!workInHandPaused(s)) return null;
  const toClear = Math.max(1, s.count - s.ordinaryLimit + 1);
  const keptNote = s.kept === 0 ? "" : s.kept === 1 ? " (1 place is kept for urgent work)" : ` (${s.kept} places are kept for urgent work)`;
  const lead = s.kept > 0
    ? `Work in hand is ${s.count} of ${s.limit}: ordinary new starts are paused while work finishes${keptNote}.`
    : `Work in hand is ${s.count} of ${s.limit}: new starts are paused while work finishes.`;
  if (toClear === 1) {
    const next = s.nextToLand ? ` Next closest to landing: ${s.nextToLand.ref}.` : "";
    return `${lead} They resume as soon as 1 ticket in hand is merged, done or cancelled.${next}`;
  }
  if (s.mergedPerDay > 0) {
    const rawDays = toClear / s.mergedPerDay;
    const rate = formatMergedPerDay(s.mergedPerDay);
    const rateUnit = s.mergedPerDay === 1 ? "merge" : "merges";
    const eta = rawDays < 0.5 ? "less than a day" : Math.round(rawDays) === 1 ? "about 1 day" : `about ${Math.round(rawDays)} days`;
    return `${lead} They resume under ${s.ordinaryLimit} — ${eta} at this week's rate of ${rate} ${rateUnit} a day.`;
  }
  return `${lead} They resume under ${s.ordinaryLimit} (${toClear} to clear; no merges in the last 7 days to estimate how long).`;
}

const possessive = (who: string | null | undefined) => (who ? `${who}'s` : "their");

/** Short live "Starts when…" line for a Board card held by the work-in-hand limit. */
export function inHandStartsWhenShort(d: InHandHoldDetail): string {
  if (d.keptTaken) {
    if ((d.full === "agent" && d.agentKeptTaken) || d.kept === 1) {
      return d.keptRef ? `Starts when the kept place (${d.keptRef}) is free` : "Starts when the kept place is free";
    }
    return d.keptRef
      ? `Starts when one of the ${d.kept} kept places is free (next: ${d.keptRef})`
      : `Starts when one of the ${d.kept} kept places is free`;
  }
  if (d.full === "agent") {
    const need = Math.max(1, d.count - d.limit + 1);
    if (d.count === 1 && d.nextRef) return `Starts when ${d.nextRef} is merged, done or cancelled`;
    if (need === 1) {
      return d.nextRef
        ? `Starts when ${d.nextRef} or another of ${possessive(d.who)} ${d.count} in hand is merged, done or cancelled`
        : `Starts when 1 of ${possessive(d.who)} ${d.count} in hand is merged, done or cancelled`;
    }
    return `Starts when ${need} of ${possessive(d.who)} ${d.count} in hand are merged, done or cancelled${d.nextRef ? ` (next: ${d.nextRef})` : ""}`;
  }
  const ord = d.ordinaryLimit ?? Math.max(0, d.limit - d.kept);
  const need = Math.max(1, d.count - ord + 1);
  if (need === 1) {
    return d.nextRef
      ? `Starts when ${d.nextRef} or another ticket in hand is merged, done or cancelled`
      : "Starts when 1 ticket in hand is merged, done or cancelled";
  }
  return `Starts when work in hand drops under ${ord} (now ${d.count}${d.nextRef ? `; next: ${d.nextRef}` : ""})`;
}

/** Full live sentence for the Ticket page when held by the work-in-hand limit. */
export function inHandStartsWhenFull(d: InHandHoldDetail): string {
  const whoRaw = d.who?.trim() || (d.full === "agent" ? "the assignee" : "the company");
  const whoCap = whoRaw.charAt(0).toUpperCase() + whoRaw.slice(1);
  if (d.full === "agent") {
    const need = Math.max(1, d.count - d.limit + 1);
    if (d.keptTaken) {
      if (d.agentKeptTaken) {
        const placeWhy = d.keptRef ? `, plus 1 kept place, taken by ${d.keptRef}` : ", plus 1 kept place, which is taken";
        const free = d.keptRef ? `the kept place (${d.keptRef}) is free` : "the kept place is free";
        const drop = d.count === 1 ? "that ticket is merged, done or cancelled" : need === 1 ? "1 of them is merged, done or cancelled" : `${need} of them are merged, done or cancelled`;
        return `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}${placeWhy}). Starts when ${free}, or when ${drop}.`;
      }
      const allTaken = d.kept === 1 ? "the company's 1 kept place is taken" : `all ${d.kept} of the company's kept places are taken`;
      const free = d.kept === 1
        ? (d.keptRef ? `the kept place (${d.keptRef}) is free` : "the kept place is free")
        : `one of the ${d.kept} kept places is free${d.keptRef ? ` (next: ${d.keptRef})` : ""}`;
      const drop = d.count === 1 ? "that ticket is merged, done or cancelled" : need === 1 ? "1 of theirs is merged, done or cancelled" : `${need} of theirs are merged, done or cancelled`;
      return `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}), and ${allTaken}. Starts when ${free}, or when ${drop}.`;
    }
    if (d.count === 1 && d.nextRef) {
      return `${whoCap} has 1 ticket in hand (limit ${d.limit}). Starts when ${d.nextRef} is merged, done or cancelled.`;
    }
    if (need === 1) {
      return d.nextRef
        ? `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}). Starts when ${d.nextRef} or another of them is merged, done or cancelled.`
        : `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}). Starts when 1 of them is merged, done or cancelled.`;
    }
    return `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}). Starts when ${need} of them are merged, done or cancelled${d.nextRef ? ` (next: ${d.nextRef})` : ""}.`;
  }
  const ord = d.ordinaryLimit ?? Math.max(0, d.limit - d.kept);
  const need = Math.max(1, d.count - ord + 1);
  if (d.keptTaken) {
    const allTaken = d.kept === 1 ? "the 1 kept place is taken" : `all ${d.kept} kept places are taken`;
    const free = d.kept === 1
      ? (d.keptRef ? `the kept place (${d.keptRef}) is free` : "the kept place is free")
      : `one of the ${d.kept} kept places is free${d.keptRef ? ` (next: ${d.keptRef})` : ""}`;
    return `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}), and ${allTaken}. Starts when ${free}, or when work in hand drops under ${ord}.`;
  }
  const keptNote = d.kept === 0 ? "" : d.kept === 1 ? ", with 1 place kept for urgent work" : `, with ${d.kept} places kept for urgent work`;
  if (need === 1) {
    return d.nextRef
      ? `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}${keptNote}). Starts when ${d.nextRef} or another ticket in hand is merged, done or cancelled.`
      : `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}${keptNote}). Starts when 1 ticket in hand is merged, done or cancelled.`;
  }
  return `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}${keptNote}). Starts when work in hand drops under ${ord} (${need} to clear${d.nextRef ? `; next: ${d.nextRef}` : ""}).`;
}
