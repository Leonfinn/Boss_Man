// DR-099 (BOS-4676): where each company stands on one weekly meter of a shared subscription, and whether its routine work
// waits. It puts the week so far (plan-share.ts) through the lending rule (share-lending.ts). Pure: no database, no memory.
import { shareMeterWeek, type MeterInput, type WeekCase } from "./plan-share.js";
import { shareLending, type ShareStanding, type ShareWeek } from "./share-lending.js";

export type SharePlan = Pick<ShareWeek, "holdAt" | "lending" | "shares" | "companies">;
export type ShareHeldWhy = "over_share" | "share_lent";

export interface CompanyStanding extends ShareStanding {
  /** Why its routine work waits, or null when it may start. Counts the runs going now, and holds only when sure (see `meterStanding`). */
  held: ShareHeldWhy | null;
  /** Inside its own share, so it doesn't need to borrow here. */
  inside: boolean;
}

export interface MeterStanding {
  window: string;
  /** The reset that starts every share again. */
  weekEndsAt: Date;
  companies: Record<string, CompanyStanding>;
}

/**
 * Every company on one meter; null when it has no weekly reset to share out. `line`, `used` and `kept` are what the meter
 * has shown, for a page. `held` also counts `going`, the work under way. When the figures are in doubt nothing is held: a
 * company waits only if it would with the spotted outside use counted as outside and also with it counted as our own.
 */
export function meterStanding(m: MeterInput, plan: SharePlan, going: WeekCase["going"] = []): MeterStanding | null {
  const on = (how: WeekCase) => {
    const week = shareMeterWeek(m, how);
    return week && { week, companies: shareLending({ ...plan, steps: week.steps, weekLeft: week.weekLeft }).companies };
  };
  const shown = on({});
  const measured = on({ going });
  const allOurs = on({ going, outsideIsOurs: true });
  if (!shown || !measured || !allOurs) return null;
  // A plan at its hold line is held as a whole, by the scheduler's own check: shares add nothing.
  const full = shown.week.readPoints >= plan.holdAt;
  const waits = (s: ShareStanding): ShareHeldWhy | null => {
    if (full) return null;
    if (s.why === "over_share" || s.why === "share_lent") return s.why;
    // Full only by our own guess at the runs going: whoever has used its share waits, the rest start.
    return s.why === "plan_full" && s.used >= s.line ? "over_share" : null;
  };
  const companies: MeterStanding["companies"] = {};
  for (const id of plan.companies) {
    const s = measured.companies[id]!;
    companies[id] = { ...shown.companies[id]!, held: waits(allOurs.companies[id]!) && waits(s), inside: s.why === "kept" || s.why === "in_share" };
  }
  return { window: m.window, weekEndsAt: shown.week.weekEndsAt, companies };
}
