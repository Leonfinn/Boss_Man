import { and, eq, gte, inArray, lte, ne, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { costEvents, runs, tickets } from "../db/schema.js";
import { percentile } from "./workflow.js";

/** How many days back to look for finished tickets of the same size (BOS-3766). */
const WINDOW_DAYS = 30;
/** Below this many finished tickets with a recorded cost there is no range to show (BOS-3766: never "$0" or a guess). */
export const MIN_TICKETS = 3;

export type PlanCostRange = { lowMicros: number; highMicros: number };

/**
 * A plain money figure: whole dollars normally ("$4"), cents when under one dollar ("$0.43"). Rounded to whole
 * dollars first, so $4.40 and $4.60 both read "$4". A negative or nonsensical figure reads "$0" (never shown in practice).
 */
export function formatMoney(micros: number): string {
  if (!Number.isFinite(micros) || micros <= 0) return "$0";
  const cents = micros / 10_000;
  if (cents < 100) return `$${(Math.round(cents) / 100).toFixed(2)}`;
  return `$${Math.round(cents / 100)}`;
}

/** The card's one line, e.g. "Similar work cost about $4 to $11". Null when there is no range. */
export function planCostRangeLine(range: PlanCostRange | null): string | null {
  return range ? `Similar work cost about ${formatMoney(range.lowMicros)} to ${formatMoney(range.highMicros)}` : null;
}

/**
 * What work of this size has cost lately, from what is already recorded (BOS-3766). The whole-ticket cost of each
 * finished, non-cancelled ticket of `size` in the same company whose last state change is within 30 days of `now`,
 * summed from its runs' cost events (the same "whole-ticket cost" figure workflow.ts reports: reviews and rework
 * included). The range is the 25th to 75th percentile, in micro-dollars. Null when fewer than MIN_TICKETS such
 * tickets have any recorded cost, and null when `size` is null: never a made-up or zero figure.
 */
export async function planCostRange(db: Db, companyId: string, size: number | null, now: Date): Promise<PlanCostRange | null> {
  if (size === null) return null;
  const since = new Date(now.getTime() - WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const rows = await db
    .select({ id: tickets.id })
    .from(tickets)
    .where(
      and(
        eq(tickets.companyId, companyId),
        eq(tickets.systemState, "done"),
        eq(tickets.size, size),
        or(sql`${tickets.outcome} is null`, ne(tickets.outcome, "cancelled")),
        gte(tickets.stateChangedAt, since),
        lte(tickets.stateChangedAt, now),
      ),
    );
  const ids = rows.map((r) => r.id);
  if (ids.length < MIN_TICKETS) return null;
  const costs = await db
    .select({ ticketId: runs.ticketId, micros: sql<number>`coalesce(sum(${costEvents.costMicros}), 0)::float8` })
    .from(costEvents)
    .innerJoin(runs, eq(runs.id, costEvents.runId))
    .where(inArray(runs.ticketId, ids))
    .groupBy(runs.ticketId);
  // Only tickets that actually recorded a cost count: a ticket with no events is not "$0 of work", it is unmeasured.
  const values = costs.map((c) => Number(c.micros)).filter((m) => m > 0);
  if (values.length < MIN_TICKETS) return null;
  const low = percentile(values, 0.25);
  const high = percentile(values, 0.75);
  if (low === null || high === null) return null;
  return { lowMicros: Math.round(low), highMicros: Math.round(high) };
}
