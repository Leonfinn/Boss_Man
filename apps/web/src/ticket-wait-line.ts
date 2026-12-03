import { isLiveCheckWait, watchEndsAt } from "@boss-man/shared";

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

export type WaitLine = { kind: "watching" | "go-live" | "blocked-until" | "checking"; text: string; ownerAction: string };

/** The Board card's "Watching for: … · until …" words, shared so the card and the ticket page can't drift apart (BOS-3077). Ends without a full stop. */
export function watchingWords(t: { watchingFor?: string | null; watchUntil?: string | null; watchEndsAt?: string | null; liveAt?: string | null; mergedAt?: string | null }): string {
  // BOS-3119: a split-out check ticket has no watch date of its own; it shares the watch its build began at go-live.
  const date = t.watchEndsAt ?? watchEndsAt({ watchUntil: t.watchUntil ?? null, liveAt: t.liveAt ?? null, mergedAt: t.mergedAt ?? null })?.toISOString();
  return `${t.watchingFor ? `Watching for: ${t.watchingFor}` : "Waiting for the agent to report the after-merge check"}${date ? ` · until ${new Date(date).toLocaleDateString()}${t.watchUntil ? "" : " (14-day default)"}` : ""}`;
}

/**
 * BOS-3077: the one line at the top of the ticket page that says what the ticket is waiting for, in the Board card's
 * words (BOS-1907 "Watching for", BOS-2934 go-live, BOS-1906 "Being checked"), and whether the owner has anything to do.
 * Null when the ticket waits for nothing a card would name (the page already says the rest).
 */
export function waitLine(t: WaitLineTicket, reviewsOpen: boolean): WaitLine | null {
  if (isLiveCheckWait({ systemState: t.systemState, mergeCommit: t.mergeCommit, checksParentMerged: t.checksParentMerged })) {
    // The go-live card note (BOS-1546) already says this in its own box.
    if (t.goLiveNote) return null;
    if (t.goLiveWait) return { kind: "go-live", text: "Merged. Waiting for go-live: the work is not running on your server yet.", ownerAction: "Nothing is stuck. The update card, if one is open, is the only step." };
    const end = watchEndsAt({ watchUntil: t.watchUntil, liveAt: t.liveAt, mergedAt: t.mergedAt });
    return { kind: "watching", text: `Merged and live. ${watchingWords({ watchingFor: t.watchingFor, watchUntil: t.watchUntil, watchEndsAt: end?.toISOString() ?? null })}.`, ownerAction: "Nothing is stuck. This is not blocked and needs nothing from you." };
  }
  if (t.systemState === "blocked" && t.blockedUntil) {
    return { kind: "blocked-until", text: `Blocked until ${new Date(t.blockedUntil).toLocaleString()}${t.blockedUntilReason ? `: ${t.blockedUntilReason}` : ""}.`, ownerAction: "Nothing for you to do. It carries on by itself after that time." };
  }
  if (t.systemState === "review" && t.checkHoldAt && !reviewsOpen) {
    return { kind: "checking", text: "Being checked: its quick check is queued or running. Reviewers are woken when it passes.", ownerAction: "Nothing for you to do yet." };
  }
  return null;
}
