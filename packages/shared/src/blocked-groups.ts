// BOS-3106: the Blocked lane grouped by what its tickets wait on, and the rule for what counts as Blocked at all.
// One place, so the Board lane, the "Where work stands" strip and the Dashboard (whose count the server makes with the
// SQL twin in go-live-note.ts) give the same numbers. Pure: no clock, no company names; the caller passes `now` and `ref`.

export type BlockWaitInput = {
  systemState: string;
  /** A standing, repeated job. */
  recurring?: boolean | null;
  /** When it may start again (ISO). Sent by the board only when set. */
  blockedUntil?: string | null;
  /** The event (WATCH_TRIGGERS) the ticket waits for, when it names one. Sent by the board only when set. */
  watchTrigger?: string | null;
  blockedBy?: Array<{ ticketId: string | null; ticketNumber?: number | null; ticketState?: string | null; /** BOS-3636: the blocker's Board review sub-lane and whether it waits on the owner, so the label names its lane ("approved, waiting to merge"), not its stored state ("in review"). */ ticketReviewStage?: "awaiting_review" | "merging" | "held" | "checking" | "held_before_review" | "needs_main_merged" | null; ticketWaitingOnOwner?: boolean | null; engagementId: string | null; decisionId: string | null }>;
};

/** "parked": a recurring job waiting for its date (Parked until). "waiting": really blocked. Merged work is in the Watching state, never here (DR-080). */
export type BlockBucket = "parked" | "waiting";

/** A recurring job that sits in Blocked only until its date. It is not stuck, so it is never counted as Blocked. */
export const isParkedByDate = (t: { recurring?: boolean | null; blockedUntil?: string | null }, now: number): boolean =>
  !!t.recurring && !!t.blockedUntil && new Date(t.blockedUntil).getTime() > now;

/** Where a Blocked ticket counts: parked recurring jobs never count as Blocked. */
export const blockBucket = (t: BlockWaitInput, now: number): BlockBucket =>
  isParkedByDate(t, now) ? "parked" : "waiting";

export type BlockGroupKind = "nothing" | "ticket" | "decision" | "engagement" | "event" | "date";

const EVENT_WORDS: Record<string, string> = {
  gate_ci_failed: "the next merge check failure",
  github_main_failed: "the next GitHub failure on main",
  host_script_live: "the next host script going live",
  server_update: "the next server update",
  runner_update: "the next runner update",
};
export type BlockGroupKey = { kind: BlockGroupKind; key: string; /** What the group's tickets wait on: "BOS-2890 (in review)", "1 Dec", "nothing named". */ what: string };

// BOS-3636: the words for the lane a ticket is in, taken from the same function that picks its Board lane, so a
// blocker's label ("waits on BOS-3246 (approved, waiting to merge)") can never contradict the column its card shows.
export type BoardLaneKey = "your_review" | "checking" | "merging" | "held" | "in_review" | "watching" | "blocked" | "backlog" | "ready" | "in_progress" | "done";
export type BoardLane = { key: BoardLaneKey; words: string };
export type BoardLaneInput = {
  systemState: string;
  /** The Board's review sub-lane: "checking", "merging", "held", "held_before_review", "needs_main_merged" or "awaiting_review" (BOS-1906, BOS-667, BOS-808, BOS-3884, BOS-4542). */
  reviewStage?: "awaiting_review" | "merging" | "held" | "checking" | "held_before_review" | "needs_main_merged" | null;
  /** Every ticket whose next step is the owner's sits in "Your review", whatever its column. */
  waitingOnOwner?: boolean | null;
};

/** The lane a card is shown in and its words. One rule for the Board's own lanes and every label that names a ticket's lane. */
export function boardLane(t: BoardLaneInput): BoardLane {
  if (t.waitingOnOwner) return { key: "your_review", words: "waiting for you" };
  switch (t.systemState) {
    case "review":
      // BOS-3636: approved and only waiting to merge reads the same whether it is merging now or held on purpose behind
      // another ticket's merge ("Passed, held"): to the owner both are approved and waiting to merge.
      if (t.reviewStage === "checking") return { key: "checking", words: "being checked" };
      if (t.reviewStage === "held_before_review") return { key: "in_review", words: "held before review" };
      if (t.reviewStage === "needs_main_merged") return { key: "in_review", words: "needs main merged" };
      if (t.reviewStage === "merging" || t.reviewStage === "held") return { key: t.reviewStage, words: "approved, waiting to merge" };
      return { key: "in_review", words: "in review" };
    case "watching":
      return { key: "watching", words: "merged, watching" };
    case "blocked":
      return { key: "blocked", words: "blocked" };
    case "in_progress":
      return { key: "in_progress", words: "in progress" };
    case "ready":
      return { key: "ready", words: "ready" };
    case "done":
      return { key: "done", words: "done" };
    case "backlog":
      return { key: "backlog", words: "not started" };
    default:
      // An unrecognised stored state has no lane words, so the label leaves it out than guess ("BOS-7", not "BOS-7 (parked)").
      return { key: "backlog", words: "" };
  }
}

// BOS-3161: a Watching blocker is merged (live, check running), so say so instead of leaving the state out.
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
    // BOS-3636: the lane the blocker is shown in, never its stored state ("in review" for approved work waiting to merge).
    const st = tk.ticketState ? (boardLane({ systemState: tk.ticketState, reviewStage: tk.ticketReviewStage ?? null, waitingOnOwner: tk.ticketWaitingOnOwner ?? null }).words || null) : null;
    return { kind: "ticket", key: `ticket:${tk.ticketId}`, what: st ? `${name} (${st})` : name };
  }
  if (by.some((b) => b.decisionId)) return { kind: "decision", key: "decision", what: "an answer on a card" };
  if (by.some((b) => b.engagementId)) return { kind: "engagement", key: "engagement", what: "another company's engagement" };
  if (t.watchTrigger) return { kind: "event", key: `event:${t.watchTrigger}`, what: EVENT_WORDS[t.watchTrigger] ?? "an event" };
  if (t.blockedUntil && new Date(t.blockedUntil).getTime() > now) {
    const day = dayWords(t.blockedUntil);
    return { kind: "date", key: `date:${day}`, what: day };
  }
  return { kind: "nothing", key: "nothing", what: "" };
}

export type BlockGroup<T> = BlockGroupKey & { tickets: T[]; /** "7 wait on BOS-2890 (in review)", "4 until 1 Dec", "2 have no blocker recorded". */ line: string };

/** BOS-3161: the fault group is not "nothing named"; it says what it is and the owner's next step. */
export const NOTHING_LINE = (n: number) => `${n} ${n === 1 ? "has" : "have"} no blocker recorded. Boss Man frees these by itself within a few minutes; if they stay, tell the CEO.`;

/** Groups the really-blocked tickets: the "no blocker recorded" group first (a fault), then the biggest group first. */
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
    .map((g) => ({ ...g, line: g.kind === "nothing" ? NOTHING_LINE(g.tickets.length) : g.kind === "date" ? `${g.tickets.length} until ${g.what}` : `${g.tickets.length} wait${g.tickets.length === 1 ? "s" : ""} ${g.kind === "event" ? "for" : "on"} ${g.what}` }))
    .sort((a, b) => rank(a) - rank(b) || b.tickets.length - a.tickets.length || a.what.localeCompare(b.what));
}

/** The lane heading's sentence, with the count said once (the lane badge already shows it): "waiting on 3 things". The "no blocker recorded" group is not a thing waited on. */
export function blockedHeading(groups: Array<{ kind: BlockGroupKind }>): string {
  const things = groups.filter((g) => g.kind !== "nothing").length;
  return things > 0 ? `waiting on ${things} ${things === 1 ? "thing" : "things"}` : "";
}
