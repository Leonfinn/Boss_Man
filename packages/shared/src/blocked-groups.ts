// BOS-3106: the Blocked lane grouped by what its tickets wait on, and the rule for what counts as Blocked at all.
// One place, so the Board lane, the "Where work stands" strip and the Dashboard (whose count the server makes with the
// SQL twin in go-live-note.ts) give the same numbers. Pure: no clock, no company names; the caller passes `now` and `ref`.
import { isLiveCheckWait } from "./go-live.js";

export type BlockWaitInput = {
  systemState: string;
  mergeCommit?: string | null;
  checksParentMerged?: boolean | null;
  /** A standing, repeated job. */
  recurring?: boolean | null;
  /** When it may start again (ISO). Sent by the board only when set. */
  blockedUntil?: string | null;
  /** The event (WATCH_TRIGGERS) the ticket waits for, when it names one. Sent by the board only when set. */
  watchTrigger?: string | null;
  blockedBy?: Array<{ ticketId: string | null; ticketNumber?: number | null; ticketState?: string | null; engagementId: string | null; decisionId: string | null }>;
};

/** "merged": merged work waiting for its live check (Merged, watching). "parked": a recurring job waiting for its date (Parked until). "waiting": really blocked. */
export type BlockBucket = "merged" | "parked" | "waiting";

/** A recurring job that sits in Blocked only until its date. It is not stuck, so it is never counted as Blocked. */
export const isParkedByDate = (t: { recurring?: boolean | null; blockedUntil?: string | null }, now: number): boolean =>
  !!t.recurring && !!t.blockedUntil && new Date(t.blockedUntil).getTime() > now;

/** Where a Blocked ticket counts: merged work and parked recurring jobs never count as Blocked. */
export const blockBucket = (t: BlockWaitInput, now: number): BlockBucket =>
  isLiveCheckWait(t) ? "merged" : isParkedByDate(t, now) ? "parked" : "waiting";

export type BlockGroupKind = "nothing" | "ticket" | "decision" | "engagement" | "event" | "date";

const EVENT_WORDS: Record<string, string> = {
  gate_ci_failed: "the next merge check failure",
  github_main_failed: "the next GitHub failure on main",
  host_script_live: "the next host script going live",
  server_update: "the next server update",
  runner_update: "the next runner update",
};
export type BlockGroupKey = { kind: BlockGroupKind; key: string; /** What the group's tickets wait on: "BOS-2890 (in review)", "1 Dec", "nothing named". */ what: string };

const STATE_WORDS: Record<string, string> = { backlog: "not started", ready: "ready", in_progress: "in progress", review: "in review", blocked: "blocked", watching: "merged, watching", done: "done" };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "1 Dec" in UTC, so every viewer reads the same day. */
export const dayWords = (iso: string): string => {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};

/** What a really-blocked ticket waits on, first match wins: an open ticket, an owner card, an engagement, a date still ahead, else nothing named. */
export function blockGroupKey(t: BlockWaitInput, now: number, ref: (n: number | null | undefined) => string | null): BlockGroupKey {
  const by = t.blockedBy ?? [];
  const tk = [...by.filter((b) => b.ticketId)].sort((a, b) => (a.ticketNumber ?? 0) - (b.ticketNumber ?? 0))[0];
  if (tk) {
    const name = ref(tk.ticketNumber) ?? "another task";
    const st = tk.ticketState ? STATE_WORDS[tk.ticketState] : null;
    return { kind: "ticket", key: `ticket:${tk.ticketId}`, what: st ? `${name} (${st})` : name };
  }
  if (by.some((b) => b.decisionId)) return { kind: "decision", key: "decision", what: "an answer on a card" };
  if (by.some((b) => b.engagementId)) return { kind: "engagement", key: "engagement", what: "another company's engagement" };
  if (t.watchTrigger) return { kind: "event", key: `event:${t.watchTrigger}`, what: EVENT_WORDS[t.watchTrigger] ?? "an event" };
  if (t.blockedUntil && new Date(t.blockedUntil).getTime() > now) {
    const day = dayWords(t.blockedUntil);
    return { kind: "date", key: `date:${day}`, what: day };
  }
  return { kind: "nothing", key: "nothing", what: "nothing named" };
}

export type BlockGroup<T> = BlockGroupKey & { tickets: T[]; /** "7 wait on BOS-2890 (in review)", "4 until 1 Dec", "2 wait on nothing named". */ line: string };

/** Groups the really-blocked tickets: "waits on nothing named" first (a fault), then the biggest group first. */
export function groupBlocked<T extends BlockWaitInput>(tickets: T[], now: number, ref: (n: number | null | undefined) => string | null): Array<BlockGroup<T>> {
  const by = new Map<string, BlockGroup<T>>();
  for (const t of tickets) {
    const k = blockGroupKey(t, now, ref);
    const g = by.get(k.key) ?? { ...k, tickets: [], line: "" };
    g.tickets.push(t);
    by.set(k.key, g);
  }
  const rank = (g: BlockGroup<T>) => (g.kind === "nothing" ? 0 : 1);
  return [...by.values()]
    .map((g) => ({ ...g, line: g.kind === "date" ? `${g.tickets.length} until ${g.what}` : `${g.tickets.length} wait${g.tickets.length === 1 ? "s" : ""} ${g.kind === "event" ? "for" : "on"} ${g.what}` }))
    .sort((a, b) => rank(a) - rank(b) || b.tickets.length - a.tickets.length || a.what.localeCompare(b.what));
}

/** The lane heading's sentence: "Blocked: 12, waiting on 3 things". Groups that are the fault ("nothing named") are not things. */
export function blockedHeading(total: number, groups: Array<{ kind: BlockGroupKind }>): string {
  const things = groups.filter((g) => g.kind !== "nothing").length;
  return things > 0 ? `Blocked: ${total}, waiting on ${things} ${things === 1 ? "thing" : "things"}` : `Blocked: ${total}`;
}
