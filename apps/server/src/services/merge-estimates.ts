// BOS-3477: the merge line's "last one expected by" time, kept against what really happened.
//
// BOS-2505 gave the banner a time but nobody could tell whether it was right: its one real-use check was "not observed". Here
// every estimate is stored (when it was made, which tickets it covered, the predicted last landing). When those tickets have
// all landed or left the line, the real landing time and the gap are stored too. The last 10 landed predictions give:
//  - a plain line for server_status (estimateLines), and
//  - a verdict: off by more than 15 minutes on average (at least 3 recorded) means the banner says "no reliable estimate yet"
//    instead of a time (estimateAccuracy, read by merge-queue.ts and passed to mergeLineHealth).
//
// One prediction is open per company at a time: it covers the tickets the estimate counted when it was made, and settles
// when none of them is still in the merge line. It is recorded whether or not the banner shows the time, so a withheld
// estimate can earn its way back. Kept in one settings row per company (no migration); written only by the merge-jam sweep.
import { eq } from "drizzle-orm";
import type { EstimateUnreliable } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { settings } from "../db/schema.js";

/** The verdict looks at this many of the newest landed predictions. */
export const ESTIMATE_WINDOW = 10;
/** Fewer landed predictions than this say nothing: the time is shown as usual. */
export const ESTIMATE_MIN_RECORDS = 3;
/** More than this many minutes off on average: no reliable estimate. */
export const ESTIMATE_OFF_BY_MIN = 15;
/** Settled predictions kept per company. */
const KEEP = 50;
/** An open prediction that has not settled in this long is closed as "left": a ticket stuck in the line is not an estimate. */
export const ESTIMATE_STALE_MS = 12 * 3_600_000;

export type OpenEstimate = {
  madeAt: string;
  /** The predicted landing of the last covered ticket (ISO). */
  predictedAt: string;
  /** The tickets the estimate covered. */
  tickets: string[];
  /** Their names for a person: "BOS-3407", or the title when there is no number. */
  refs: string[];
};

export type SettledEstimate = OpenEstimate & {
  settledAt: string;
  /** landed: at least one covered ticket merged and none is left in the line; left: none merged (or the 12 hours ran out). Only "landed" has a gap. */
  how: "landed" | "left";
  /** The last real landing among the covered tickets (ISO); null with "left". */
  actualAt: string | null;
  /** Real minus predicted, in minutes: positive is later than predicted. Null with "left". */
  gapMin: number | null;
};

export type EstimateStore = { open: OpenEstimate | null; settled: SettledEstimate[] };

export const EMPTY_ESTIMATES: EstimateStore = { open: null, settled: [] };

/** The newest landed predictions (at most ESTIMATE_WINDOW), newest first. */
export function landedWindow(store: EstimateStore): SettledEstimate[] {
  return store.settled.filter((s) => s.how === "landed" && s.gapMin !== null).slice(0, ESTIMATE_WINDOW);
}

export type EstimateAccuracy = { count: number; avgGapMin: number | null; unreliable: EstimateUnreliable | null };

/** Pure. How far off the last landed predictions were on average (absolute minutes), and whether that is too far to show a time. */
export function estimateAccuracy(store: EstimateStore): EstimateAccuracy {
  const w = landedWindow(store);
  if (!w.length) return { count: 0, avgGapMin: null, unreliable: null };
  const mean = w.reduce((n, s) => n + Math.abs(s.gapMin!), 0) / w.length;
  const avgGapMin = Math.round(mean);
  return { count: w.length, avgGapMin, unreliable: w.length >= ESTIMATE_MIN_RECORDS && mean > ESTIMATE_OFF_BY_MIN ? { count: w.length, avgGapMin } : null };
}

export type EstimateObservation = {
  now: Date;
  /** Every ticket in the merge line now (waiting or running). */
  lineIds: string[];
  /** The tickets the estimate counts now, with their names; empty when there is no estimate. */
  covered: Array<{ ticketId: string; ref: string }>;
  /** The estimate (ISO), before any withholding; null when it can't be told. */
  clearAt: string | null;
  /** Tickets that merged, with the time (the Merge queue's recent landings). */
  landed: Array<{ ticketId: string; at: string }>;
};

/** Pure. One pass: settle the open prediction when its tickets are all gone, then open the next one when the line has an estimate. */
export function stepEstimates(store: EstimateStore, o: EstimateObservation): EstimateStore {
  const nowMs = o.now.getTime();
  let { open, settled } = store;
  if (open) {
    const inLine = new Set(o.lineIds);
    const pending = open.tickets.some((id) => inLine.has(id));
    const stale = nowMs - Date.parse(open.madeAt) > ESTIMATE_STALE_MS;
    if (!pending || stale) {
      const madeMs = Date.parse(open.madeAt);
      const times = o.landed.filter((l) => open!.tickets.includes(l.ticketId) && Date.parse(l.at) >= madeMs).map((l) => Date.parse(l.at));
      const landed = !pending && times.length > 0;
      const actualMs = landed ? Math.max(...times) : null;
      const done: SettledEstimate = {
        ...open,
        settledAt: o.now.toISOString(),
        how: landed ? "landed" : "left",
        actualAt: actualMs === null ? null : new Date(actualMs).toISOString(),
        gapMin: actualMs === null ? null : Math.round((actualMs - Date.parse(open.predictedAt)) / 60_000),
      };
      settled = [done, ...settled].slice(0, KEEP);
      open = null;
    }
  }
  if (!open && o.clearAt && o.covered.length) {
    open = { madeAt: o.now.toISOString(), predictedAt: o.clearAt, tickets: o.covered.map((c) => c.ticketId), refs: o.covered.map((c) => c.ref) };
  }
  return open === store.open && settled === store.settled ? store : { open, settled };
}

const upTo = (refs: string[], n = 5) => (refs.length <= n ? refs.join(", ") : `${refs.slice(0, n).join(", ")} and ${refs.length - n} more`);
const hhmm = (iso: string) => `${new Date(iso).toISOString().slice(11, 16)} UTC`;

/** One settled prediction in plain words: "made 19:05 UTC for BOS-1, BOS-2: predicted 19:48 UTC, landed 19:41 UTC (7 min earlier)". */
export function estimateRecordText(s: SettledEstimate): string {
  const head = `made ${hhmm(s.madeAt)} for ${upTo(s.refs)}: predicted ${hhmm(s.predictedAt)}`;
  if (s.how === "left" || s.actualAt === null || s.gapMin === null) return `${head}, none of them landed (they left the line, or 12 hours passed)`;
  const gap = s.gapMin === 0 ? "on time" : `${Math.abs(s.gapMin)} min ${s.gapMin < 0 ? "earlier" : "later"}`;
  return `${head}, landed ${hhmm(s.actualAt)} (${gap})`;
}

/** What server_status shows: the verdict in one sentence, the open prediction, and the last 10 against reality. */
export function estimateStatus(store: EstimateStore): { summary: string; open: string | null; last: string[] } {
  const acc = estimateAccuracy(store);
  const summary = !acc.count
    ? "No landed estimate recorded yet."
    : acc.unreliable
      ? `Banner shows no reliable estimate: the last ${acc.count} were off by ${acc.avgGapMin} min on average (the limit is ${ESTIMATE_OFF_BY_MIN}).`
      : acc.count < ESTIMATE_MIN_RECORDS
        ? `${acc.count} landed estimate${acc.count === 1 ? "" : "s"} recorded, off by ${acc.avgGapMin} min on average; the banner needs ${ESTIMATE_MIN_RECORDS} before it can withhold a time.`
        : `Banner shows its time: the last ${acc.count} were off by ${acc.avgGapMin} min on average (the limit is ${ESTIMATE_OFF_BY_MIN}).`;
  const open = store.open ? `open: made ${hhmm(store.open.madeAt)} for ${upTo(store.open.refs)}, predicted ${hhmm(store.open.predictedAt)}` : null;
  return { summary, open, last: store.settled.slice(0, ESTIMATE_WINDOW).map(estimateRecordText) };
}

const KEY = (companyId: string) => `merge_estimates:${companyId}`;

export function mergeEstimateService(db: Db) {
  async function read(companyId: string): Promise<EstimateStore> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, KEY(companyId)));
    const v = row?.value as Partial<EstimateStore> | null | undefined;
    return { open: v?.open ?? null, settled: Array.isArray(v?.settled) ? v!.settled : [] };
  }
  return {
    read,
    /** One pass for a company, from the Merge queue read the sweep already made. Writes only when something changed. */
    async observe(companyId: string, o: EstimateObservation): Promise<void> {
      const before = await read(companyId);
      const after = stepEstimates(before, o);
      if (after === before) return;
      await db.insert(settings).values({ key: KEY(companyId), value: after }).onConflictDoUpdate({ target: settings.key, set: { value: after } });
    },
  };
}
