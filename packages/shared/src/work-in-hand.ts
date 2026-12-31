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
  /** BOS-4468 review: when both the company and the assignee are at or over their limits, the assignee's part too. */
  alsoAgent?: { who?: string | null; count: number; limit: number; nextRef?: string | null } | null;
  /** BOS-4468 review: when the agent's extra urgent place is taken while the company is also full and all company urgent places are in use. */
  alsoCompany?: { who?: string | null; count: number; limit: number; ordinaryLimit: number; kept: number } | null;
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
  const keptNote = s.kept === 0 ? "" : s.kept === 1 ? ", with 1 place kept for urgent work" : `, with ${s.kept} places kept for urgent work`;
  const countClause = s.count === 1 ? "1 is already in hand" : `${s.count} are already in hand`;
  const lead = `New tickets are waiting: ${countClause} (started but not finished) and the limit is ${s.limit}${keptNote}. Work already started carries on.`;
  if (toClear === 1) {
    if (s.count === 1) {
      const target = s.nextToLand ? s.nextToLand.ref : "it";
      return `${lead} New tickets start again by themselves once ${target} is merged, done or cancelled. You don't need to do anything.`;
    }
    const closest = s.nextToLand ? ` ${s.nextToLand.ref} looks closest.` : "";
    return `${lead} New tickets start again by themselves once one of those ${s.count} is merged, done or cancelled.${closest} You don't need to do anything.`;
  }
  const onceThreshold = s.ordinaryLimit <= 1 ? "once none are in hand" : `once fewer than ${s.ordinaryLimit} are in hand`;
  if (s.mergedLast7Days > 0) {
    // Work out the estimate from the 7-day total directly, never from the rounded daily rate.
    const rawDays = toClear / (s.mergedLast7Days / 7);
    const eta = rawDays < 0.5 ? "in less than a day" : Math.round(rawDays) === 1 ? "in about 1 day" : `in about ${Math.round(rawDays)} days`;
    return `${lead} New tickets start again by themselves ${onceThreshold}, ${eta} at the pace of the last 7 days. You don't need to do anything.`;
  }
  return `${lead} New tickets start again by themselves ${onceThreshold}. Nothing has merged in the last 7 days, so there is no estimate. Check the Review and Blocked columns for anything waiting on you.`;
}

/** Plain-English 7-day merge pace and current work-in-hand summary for Settings -> Limits and checks. */
export function workInHandSettingsLine(s: Pick<WorkInHandSummary, "count" | "mergedLast7Days" | "mergedPerDay">): string {
  const merged = s.mergedLast7Days === 0
    ? "No tickets merged in the last 7 days."
    : s.mergedLast7Days === 1
      ? "In the last 7 days 1 ticket merged."
      : `In the last 7 days ${s.mergedLast7Days} tickets merged, about ${formatMergedPerDay(s.mergedPerDay)} a day.`;
  const inHand = s.count === 0 ? "None are in hand now." : s.count === 1 ? "1 is in hand now." : `${s.count} are in hand now.`;
  return `${merged} ${inHand}`;
}

function agentShortClause(a: NonNullable<InHandHoldDetail["alsoAgent"]>): string {
  const who = a.who?.trim() || "the assignee";
  const need = Math.max(1, a.count - a.limit + 1);
  if (a.count === 1) return a.nextRef ? `${a.nextRef} finishes` : `${who}'s ticket finishes`;
  if (need === 1) return `one of ${who}'s ${a.count} finishes`;
  if (need >= a.count) return `all ${a.count} of ${who}'s finish`;
  return `${need} of ${who}'s ${a.count} finish`;
}

function agentFullClause(a: NonNullable<InHandHoldDetail["alsoAgent"]>): string {
  const who = a.who?.trim() || "the assignee";
  const need = Math.max(1, a.count - a.limit + 1);
  if (a.count === 1) return `${a.nextRef ?? `${who}'s ticket in hand`} is merged, done or cancelled`;
  if (need === 1) return `one of ${who}'s is merged, done or cancelled`;
  if (need >= a.count) return `all ${a.count} of ${who}'s are merged, done or cancelled`;
  return `${need} of ${who}'s are merged, done or cancelled`;
}

function agentFinishedClause(a: NonNullable<InHandHoldDetail["alsoAgent"]>): string {
  const who = a.who?.trim() || "the assignee";
  const need = Math.max(1, a.count - a.limit + 1);
  if (a.count === 1) return `${a.nextRef ?? `${who}'s ticket in hand`} has finished`;
  if (need === 1) return `one of ${who}'s ${a.count} has finished`;
  if (need >= a.count) return `all ${a.count} of ${who}'s have finished`;
  return `${need} of ${who}'s ${a.count} have finished`;
}

/** Short live "Can start when…" line for a Board card held by the work-in-hand limit. */
export function inHandStartsWhenShort(d: InHandHoldDetail): string {
  if (d.keptTaken) {
    if ((d.full === "agent" && d.agentKeptTaken) || d.kept === 1) {
      return d.keptRef ? `Can start when ${d.keptRef} finishes` : "Can start when the urgent ticket in hand finishes";
    }
    return `Can start when one of the ${d.kept} urgent tickets in hand finishes${d.keptRef ? ` (${d.keptRef} looks closest)` : ""}`;
  }
  if (d.full === "agent") {
    const who = d.who?.trim() || "the assignee";
    const need = Math.max(1, d.count - d.limit + 1);
    if (d.count === 1) return d.nextRef ? `Can start when ${d.nextRef} finishes` : "Can start when the ticket in hand finishes";
    if (need === 1) {
      return `Can start when one of ${who}'s ${d.count} tickets in hand finishes${d.nextRef ? ` (${d.nextRef} looks closest)` : ""}`;
    }
    if (need >= d.count) return `Can start when all ${d.count} of ${who}'s tickets in hand finish`;
    return `Can start when ${need} of ${who}'s ${d.count} tickets in hand finish`;
  }
  const ord = d.ordinaryLimit ?? Math.max(0, d.limit - d.kept);
  const need = Math.max(1, d.count - ord + 1);
  if (d.count === 1) return d.nextRef ? `Can start when ${d.nextRef} finishes` : "Can start when the ticket in hand finishes";
  if (ord <= 1) return `Can start when no tickets are in hand (now ${d.count})`;
  if (d.alsoAgent) {
    return `Can start when fewer than ${ord} tickets are in hand (now ${d.count}) and ${agentShortClause(d.alsoAgent)}`;
  }
  if (need === 1) {
    return `Can start when one of the ${d.count} tickets in hand finishes${d.nextRef ? ` (${d.nextRef} looks closest)` : ""}`;
  }
  return `Can start when fewer than ${ord} tickets are in hand (now ${d.count})`;
}

/** Full live sentence for the Ticket page when held by the work-in-hand limit. */
export function inHandStartsWhenFull(d: InHandHoldDetail): string {
  const whoRaw = d.who?.trim() || (d.full === "agent" ? "the assignee" : "the company");
  const whoCap = whoRaw.charAt(0).toUpperCase() + whoRaw.slice(1);
  if (d.full === "agent") {
    const need = Math.max(1, d.count - d.limit + 1);
    if (d.keptTaken) {
      if (d.agentKeptTaken) {
        const placeWhy = d.keptRef ? `, plus 1 extra for urgent work, used by ${d.keptRef}` : ", plus 1 extra for urgent work, in use";
        const target = d.keptRef ?? "the urgent ticket in hand";
        if (d.alsoCompany) {
          const coRaw = d.alsoCompany.who?.trim() || "the company";
          const coOrd = d.alsoCompany.ordinaryLimit;
          const coKept = d.alsoCompany.kept;
          const coKeptNote = coKept === 0
            ? ""
            : coKept === 1
              ? ", with 1 place kept for urgent work, in use"
              : `, with ${coKept} places kept for urgent work, all in use`;
          const orDrop = need >= d.count || coOrd <= 1
            ? ""
            : need === 1
              ? `, or once fewer than ${coOrd} are in hand and any one of ${whoRaw}'s ${d.count} has finished`
              : `, or once fewer than ${coOrd} are in hand and any ${need} of ${whoRaw}'s ${d.count} have finished`;
          return `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}${placeWhy}), and ${coRaw} has ${d.alsoCompany.count} (limit ${d.alsoCompany.limit}${coKeptNote}). This can start by itself when ${target} is merged, done or cancelled${orDrop}.`;
        }
        const orDrop = need >= d.count
          ? ""
          : need === 1
            ? `, or when any one of the ${d.count} is`
            : `, or when any ${need} of the ${d.count} are`;
        return `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}${placeWhy}). This can start by itself when ${target} is merged, done or cancelled${orDrop}.`;
      }
      const agentDrop = need === 1
        ? (d.count === 1 ? `, or when ${whoRaw}'s ticket in hand is` : `, or when one of ${whoRaw}'s is`)
        : need >= d.count
          ? `, or when all ${d.count} of ${whoRaw}'s are`
          : `, or when ${need} of ${whoRaw}'s are`;
      if (d.kept === 1) {
        const target = d.keptRef ?? "the urgent ticket in hand";
        return `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}), and the company's 1 place for urgent work is in use. This can start by itself when ${target} is merged, done or cancelled${agentDrop}.`;
      }
      const closest = d.keptRef ? ` (${d.keptRef} looks closest)` : "";
      return `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}), and the company's ${d.kept} places for urgent work are all in use. This can start by itself when one of those ${d.kept} tickets is merged, done or cancelled${closest}${agentDrop}.`;
    }
    if (d.count === 1) {
      const target = d.nextRef ?? "it";
      return `${whoCap} has 1 ticket in hand (limit ${d.limit}). This can start by itself when ${target} is merged, done or cancelled.`;
    }
    const closest = d.nextRef ? ` ${d.nextRef} looks closest.` : "";
    if (need === 1) {
      return `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}). This can start by itself when one of them is merged, done or cancelled.${closest}`;
    }
    if (need >= d.count) {
      return `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}). This can start by itself when all ${d.count} are merged, done or cancelled.${closest}`;
    }
    return `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}). This can start by itself when ${need} of them are merged, done or cancelled.${closest}`;
  }
  const ord = d.ordinaryLimit ?? Math.max(0, d.limit - d.kept);
  const need = Math.max(1, d.count - ord + 1);
  const onceThreshold = ord <= 1 ? "once none are in hand" : `once fewer than ${ord} are in hand`;
  if (d.keptTaken) {
    const aWho = d.alsoAgent ? (d.alsoAgent.who?.trim() || "the assignee") : null;
    const agentPart = d.alsoAgent ? `, ${aWho} has ${d.alsoAgent.count} (limit ${d.alsoAgent.limit})` : "";
    const orTail = d.alsoAgent && ord > 1 ? `${onceThreshold} and ${agentFinishedClause(d.alsoAgent)}` : onceThreshold;
    if (d.kept === 1) {
      const target = d.keptRef ?? "the urgent ticket in hand";
      return `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit})${agentPart}, and the 1 place for urgent work is in use. This can start by itself when ${target} is merged, done or cancelled, or ${orTail}.`;
    }
    const closest = d.keptRef ? ` (${d.keptRef} looks closest)` : "";
    return `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit})${agentPart}, and all ${d.kept} places for urgent work are in use. This can start by itself when one of those ${d.kept} tickets is merged, done or cancelled${closest}, or ${orTail}.`;
  }
  const keptNote = d.kept === 0 ? "" : d.kept === 1 ? ", with 1 place kept for urgent work" : `, with ${d.kept} places kept for urgent work`;
  if (d.count === 1) {
    const target = d.nextRef ?? "it";
    return `${whoCap} has 1 ticket in hand (limit ${d.limit}${keptNote}). This can start by itself when ${target} is merged, done or cancelled.`;
  }
  if (d.alsoAgent) {
    const aWho = d.alsoAgent.who?.trim() || "the assignee";
    const head = `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}${keptNote}), and ${aWho} has ${d.alsoAgent.count} (limit ${d.alsoAgent.limit}).`;
    if (ord <= 1) return `${head} This can start by itself once none are in hand.`;
    return `${head} This can start by itself ${onceThreshold} and ${agentFullClause(d.alsoAgent)}.`;
  }
  if (need === 1) {
    const closest = d.nextRef ? ` ${d.nextRef} looks closest.` : "";
    return `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}${keptNote}). This can start by itself when one of them is merged, done or cancelled.${closest}`;
  }
  return `${whoCap} has ${plural(d.count, "ticket")} in hand (limit ${d.limit}${keptNote}). This can start by itself ${onceThreshold}.`;
}
