import { isLiveCheckWait, watchEndsAt } from "@boss-man/shared";
import { dayAndTimeWords, dayWords } from "./dates";

/** The facts of a ticket the wait line reads (all already in the ticket page's data). */
export type WaitLineTicket = {
  systemState: string;
  mergeCommit?: string | null;
  checksParentMerged?: boolean | null;
  goLiveWait?: string | null;
  goLiveNote?: { text: string } | null;
  watchingFor?: string | null;
  watchUntil?: string | null;
  liveAt?: string | null;
  mergedAt?: string | null;
  blockedUntil?: string | null;
  blockedUntilReason?: string | null;
  checkHoldAt?: string | null;
};

/** BOS-3157: the open owner card a ticket waits on, so the watching line can ask for it instead of saying nothing is needed. */
export type OpenOwnerCard = { id: string; question: string };

export type WaitLine = { kind: "watching" | "go-live" | "blocked-until" | "checking"; text: string; ownerAction: string; /** BOS-3157: the card's link when one is open on the ticket. */ cardLink?: string };

/** The Board card's "Watching for: … · until …" words, shared so the card and the ticket page can't drift apart (BOS-3077). Ends without a full stop. */
export function watchingWords(t: { watchingFor?: string | null; watchUntil?: string | null; watchEndsAt?: string | null }): string {
  return `${t.watchingFor ? `Watching for: ${t.watchingFor}` : "Waiting for the agent to report the after-merge check"}${t.watchEndsAt ? ` · until ${dayWords(t.watchEndsAt)}${t.watchUntil ? "" : " (14-day default)"}` : ""}`;
}

/**
 * BOS-3077: the one line at the top of the ticket page that says what the ticket is waiting for, in the Board card's
 * words (BOS-1907 "Watching for", BOS-2934 go-live, BOS-1906 "Being checked"), and whether the owner has anything to do.
 * Null when the ticket waits for nothing a card would name (the page already says the rest).
 */
export function waitLine(t: WaitLineTicket, reviewsOpen: boolean, ownerCard: OpenOwnerCard | null = null): WaitLine | null {
  if (isLiveCheckWait({ systemState: t.systemState, mergeCommit: t.mergeCommit, checksParentMerged: t.checksParentMerged })) {
    // The go-live card note (BOS-1546) already says this in its own box.
    if (t.goLiveNote) return null;
    if (t.goLiveWait) return { kind: "go-live", text: "Merged. Waiting for go-live: the work is not running on your server yet.", ownerAction: "Nothing is stuck. The update card, if one is open, is the only step." };
    const end = watchEndsAt({ watchUntil: t.watchUntil, liveAt: t.liveAt, mergedAt: t.mergedAt });
    // BOS-3157: with a card open on the ticket, "nothing here asks anything of you" would sit right above "Waiting on your decision".
    // The Board card already says it waits for the owner's answer; the page says which question, with its link.
    const words = watchingWords({ watchingFor: t.watchingFor, watchUntil: t.watchUntil, watchEndsAt: end?.toISOString() ?? null });
    if (ownerCard) return { kind: "watching", text: `Merged and live. ${words}. One question needs your answer: ${ownerCard.question}.`, ownerAction: "Nothing is stuck: the work itself is fine; the card below is the only step.", cardLink: `#/decisions/${ownerCard.id}` };
    return { kind: "watching", text: `Merged and live. ${words}.`, ownerAction: "Nothing is stuck. This is not blocked and nothing here asks anything of you." };
  }
  if (t.systemState === "blocked" && t.blockedUntil) {
    return { kind: "blocked-until", text: `Blocked until ${dayAndTimeWords(t.blockedUntil)}${t.blockedUntilReason ? `: ${t.blockedUntilReason}` : ""}.`, ownerAction: "Nothing for you to do. It carries on by itself after that time." };
  }
  if (t.systemState === "review" && t.checkHoldAt && !reviewsOpen) {
    return { kind: "checking", text: "Being checked: its quick check is queued or running. Reviewers are woken when it passes.", ownerAction: "Nothing for you to do yet." };
  }
  return null;
}
