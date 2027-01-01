import { blockGroupKey, isParkedByDate, reviewStageWords } from "@boss-man/shared";
import { dayAndTimeWords, dayWords } from "./dates";

/** The facts of a ticket the wait line reads (all already in the ticket page's data). */
export type WaitLineTicket = {
  systemState: string;
  goLiveWait?: string | null;
  goLiveNote?: { text: string } | null;
  watchingFor?: string | null;
  watchUntil?: string | null;
  /** BOS-4626: the server's criteria-aware watch end, the same date the Board shows. */
  watchEndsAt?: string | null;
  /** BOS-4626: true when the server fell back to the 14-day default (no recorded date and no criteria rule). */
  watchEndDefault?: boolean;
  liveAt?: string | null;
  mergedAt?: string | null;
  blockedUntil?: string | null;
  blockedUntilReason?: string | null;
  /** A standing, repeated job: parked (not blocked) while its date is ahead. */
  recurring?: boolean | null;
  checkHoldAt?: string | null;
  /** BOS-4423: set while the push for GitHub's CI before review waits for GitHub write budget. */
  githubBudgetWait?: string | null;
  /** BOS-4231: its quick check has passed and GitHub's CI before review is held (a refused push or an open merge-check fix). */
  checkDeferred?: { why: "push" | "fix"; fixes: string[]; hostWords?: string } | null;
  /** The event (WATCH_TRIGGERS) a blocked ticket waits for (BOS-3163). */
  watchTrigger?: string | null;
};

/** BOS-4231: why a held ticket's GitHub CI before review is deferred, in plain words (one clause, no full stop). */
export function checkDeferredReason(d: { why: "push" | "fix"; fixes: string[]; hostWords?: string }): string {
  if (d.why === "fix") return `it waits on ${d.fixes.length ? d.fixes.join(", ") : "a merge-check fix"} (which fixes the merge check) to be merged and live`;
  const host = d.hostWords?.trim();
  return `GitHub refused Boss Man's push or could not be reached${host ? ` (${host})` : ""}`;
}

/** BOS-4231: the next step for a deferred ticket, in plain words (one sentence). */
export function checkDeferredStarts(d: { why: "push" | "fix"; fixes: string[] }): string {
  return d.why === "fix" ? "It starts by itself once that is done." : "Boss Man tries it again by itself.";
}

/** What the ticket still waits on, from the page's links request (only the open ones count, as on the Board). */
export type WaitLineBlocker = { kind: "ticket" | "engagement" | "decision"; id: string; number?: number | null; ref: string | null; state: string; /** BOS-3636: a blocking ticket's Board lane, so the line names it ("approved, waiting to merge"), not its stored state. */ reviewStage?: "awaiting_review" | "merging" | "held" | "checking" | "held_before_review" | null; waitingOnOwner?: boolean; open: boolean; until?: "merged" | "done"; link: string };

/**
 * BOS-3162: the words for a ticket in Blocked with a date. A repeating job whose date is still ahead is "Parked until 5 Dec"
 * (the Board's lane name, a day only, since the job runs on its day); any other ticket is "Blocked until 5 Dec, 17:37".
 * The reason's own full stop is not doubled ("Runs every Saturday." never becomes "Runs every Saturday..").
 */
export function blockedUntilWords(t: { recurring?: boolean | null; blockedUntil?: string | null; blockedUntilReason?: string | null }, now: number = Date.now()): string {
  if (!t.blockedUntil) return "";
  const parked = !!t.recurring && isParkedByDate(t, now);
  const reason = t.blockedUntilReason?.trim();
  const nowDate = new Date(now);
  return `${parked ? `Parked until ${dayWords(t.blockedUntil, nowDate)}` : `Blocked until ${dayAndTimeWords(t.blockedUntil, nowDate)}`}${reason ? `: ${reason}` : ""}${reason && /[.!?]$/.test(reason) ? "" : "."}`;
}

/** BOS-3157: the open owner card a ticket waits on, so the watching line can ask for it instead of saying nothing is needed. */
export type OpenOwnerCard = { id: string; question: string };

export type WaitLine = {
  kind: "watching" | "go-live" | "blocked-until" | "checking" | "blocked-on-ticket" | "blocked-on-event";
  text: string;
  ownerAction: string;
  /** BOS-3742: the owner terms list's meaning of the stage word this line uses ("Being checked"), so it is explained where it first appears. */
  stageMeaning?: string;
  /** BOS-3163: the task it waits on, linked, after `text`; `after` closes the sentence. */
  link?: { label: string; href: string; after: string };
  /** BOS-3157: the card's link when one is open on the ticket. */
  cardLink?: string;
};

/** The Board card's "Watching for: … · until …" words, shared so the card and the ticket page can't drift apart (BOS-3077). Ends without a full stop. */
export function watchingWords(t: { watchingFor?: string | null; watchEndsAt?: string | null; watchEndDefault?: boolean }): string {
  return `${t.watchingFor ? `Watching for: ${t.watchingFor}` : "Waiting for the agent to report the after-merge check"}${t.watchEndsAt ? ` · until ${dayWords(t.watchEndsAt)}${t.watchEndDefault ? " (14-day default)" : ""}` : ""}`;
}

/**
 * BOS-3077: the one line at the top of the ticket page that says what the ticket is waiting for, in the Board card's
 * words (BOS-1907 "Watching for", BOS-2934 go-live, BOS-1906 "Being checked"), and whether the owner has anything to do.
 * Null when the ticket waits for nothing a card would name (the page already says the rest).
 */
export function waitLine(t: WaitLineTicket, reviewsOpen: boolean, waitsOn: WaitLineBlocker[] = [], ownerCard: OpenOwnerCard | null = null, now: number = Date.now()): WaitLine | null {
  if (t.systemState === "watching") {
    // The go-live card note (BOS-1546) already says this in its own box.
    if (t.goLiveNote) return null;
    // BOS-3681: the recorded merge is already live; later commits on the branch still need merging, with no update card.
    if (t.goLiveWait === "later") return { kind: "go-live", text: "Merged. Waiting for go-live: later commits on its branch still need merging (the recorded merge is already live).", ownerAction: "Nothing is stuck. Its agent still has to merge the later commits; no server update or update card is involved." };
    if (t.goLiveWait) return { kind: "go-live", text: "Merged. Waiting for go-live: the work is not running on your server yet.", ownerAction: "Nothing is stuck. The update card, if one is open, is the only step." };
    // BOS-4626: the server's watch end, criteria-aware and the same date the Board card shows.
    // BOS-3157: with a card open on the ticket, "nothing here asks anything of you" would sit right above "Waiting on your decision".
    // The Board card already says it waits for the owner's answer; the page says which question, with its link.
    const words = watchingWords({ watchingFor: t.watchingFor, watchEndsAt: t.watchEndsAt ?? null, watchEndDefault: t.watchEndDefault });
    if (ownerCard) return { kind: "watching", text: `Merged and live. ${words}. One question needs your answer: ${ownerCard.question}.`, ownerAction: "Nothing is stuck: the work itself is fine; the card below is the only step.", cardLink: `#/decisions/${ownerCard.id}` };
    return { kind: "watching", text: `Merged and live. ${words}.`, ownerAction: "Nothing is stuck. This is not blocked and nothing here asks anything of you." };
  }
  if (t.systemState === "blocked") {
    // BOS-3163: a task or an event, in the Board group line's words (blockGroupKey: same order, same "BOS-10 (in review)").
    // A card is shown by its own box at the top (TicketOpenCards), and a date by the line below, so those fall through.
    const open = waitsOn.filter((w) => w.open);
    const blockedBy = open.map((w) => ({ ticketId: w.kind === "ticket" ? w.id : null, ticketNumber: w.kind === "ticket" ? (w.number ?? null) : null, ticketState: w.kind === "ticket" ? w.state : null, ticketReviewStage: w.kind === "ticket" ? (w.reviewStage ?? null) : null, ticketWaitingOnOwner: w.kind === "ticket" ? (w.waitingOnOwner ?? null) : null, engagementId: w.kind === "engagement" ? w.id : null, decisionId: w.kind === "decision" ? w.id : null }));
    const g = blockGroupKey({ ...t, blockedBy }, now, (n) => (n ? (open.find((w) => w.kind === "ticket" && w.number === n)?.ref ?? null) : null));
    if (g.kind === "ticket") {
      const b = open.find((w) => `ticket:${w.id}` === g.key)!;
      return { kind: "blocked-on-ticket", text: "Blocked: waits on ", link: { label: g.what, href: b.link, after: "." }, ownerAction: `Nothing for you to do. It carries on by itself when that task is ${b.until === "merged" ? "merged" : "done"}.` };
    }
    if (g.kind === "event") return { kind: "blocked-on-event", text: `Blocked: waits for ${g.what}.`, ownerAction: "Nothing for you to do. Its agent is woken when that happens." };
  }
  if (t.systemState === "blocked" && t.blockedUntil) {
    // BOS-3162: a repeating job waiting for its date is parked, not blocked (the Board's "Parked until" lane).
    const parked = !!t.recurring && isParkedByDate(t, now);
    return { kind: "blocked-until", text: blockedUntilWords(t, now), ownerAction: parked ? "Nothing is stuck. This repeating job runs again by itself on that day." : "Nothing for you to do. It carries on by itself after that time." };
  }
  // BOS-4423: the quick check is over by now and the push is queued, so "queued or running" would be wrong.
  if (t.githubBudgetWait && (t.systemState === "review" || t.systemState === "in_progress")) {
    const checking = t.systemState === "review" && !!t.checkHoldAt && !reviewsOpen;
    // No stage meaning here: it says the quick check is running.
    return { kind: "checking", text: `${checking ? "Being checked: " : ""}GitHub's CI before review is ${t.githubBudgetWait}.`, ownerAction: `Nothing for you to do. Boss Man pushes the branch by itself then${checking ? ", and reviewers are woken when GitHub's CI passes" : ""}.` };
  }
  if (t.systemState === "review" && t.checkHoldAt && !reviewsOpen) {
    if (t.checkDeferred) {
      return { kind: "checking", text: `Quick check passed, held for GitHub CI: ${checkDeferredReason(t.checkDeferred)}. ${checkDeferredStarts(t.checkDeferred)}`, ownerAction: "Nothing for you to do; it starts by itself." };
    }
    return { kind: "checking", text: "Being checked: its quick check is queued or running. Reviewers are woken when it passes.", ownerAction: "Nothing for you to do yet.", stageMeaning: reviewStageWords("checking") };
  }
  return null;
}
