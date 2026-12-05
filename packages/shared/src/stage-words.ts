// BOS-3711: one place that turns a ticket's stored state (and its review sub-stage or owner wait) into the words the owner
// reads, so the Board, the ticket page, search, the Dashboard, state history, the download and the server's briefs all say
// the same thing. Ten separate tables used to do this, so a ticket in review read "In review" on one screen and "Review"
// on another, and a ticket waiting on the owner read its raw stored state on its own page.
//
// Two exports:
// - ticketStage(): the full function. Given a ticket record (systemState, reviewStage, waitingOnOwner, outcome, plus what
//   it is blocked on), it returns { stage, words, waitsOn }: the honest stage, the owner's words for it, and who or what it
//   waits on in plain words. Every screen that has a whole card uses this.
// - stateWords(): for a place that only has the stored state (a state-history transition, the download, a search hit
//   without a full card, a CSV row). It gives the same base word the full function gives for that stored state.
//
// The guard (packages/shared/test/stage-words-guard.test.ts) fails a branch that maps two or more stored states to words
// anywhere outside this file, so a new screen cannot bring its own table back.

import { blockGroupKey, type BlockWaitInput } from "./blocked-groups.js";

/** The seven stored system states (kept in step with board.ts SYSTEM_STATES; a test holds them equal). */
export const STAGE_STATES = ["backlog", "ready", "in_progress", "blocked", "watching", "review", "done"] as const;
export type StageSystemState = (typeof STAGE_STATES)[number];

/** The review sub-stages the server computes (BOS-667, BOS-1906, BOS-808), plus "waiting for the owner". */
export type ReviewStage = "awaiting_review" | "merging" | "held" | "checking";

/** The honest stage a ticket is in, richer than the stored state: one word for each shape the owner can see. */
export type TicketStageKind =
  | "backlog"
  | "ready"
  | "in_progress"
  | "blocked"
  | "watching"
  | "in_review"
  | "being_checked"
  | "approved_waiting_to_merge"
  | "passed_held"
  | "waiting_for_you"
  | "done"
  | "cancelled";

/** What the owner reads: the stage word, and who or what it waits on in plain words (null when it waits on nothing). */
export type TicketStage = { stage: TicketStageKind; words: string; waitsOn: string | null };

/** The facts of a ticket the stage reads. All are already on a board card or the ticket page's data. */
export type StageInput = {
  systemState: string;
  /** Set for a finished ticket that was cancelled. */
  outcome?: string | null;
  /** In review and not the owner's: still with its reviewers, approved and merging, held, or being checked. */
  reviewStage?: ReviewStage | null;
  /** The owner has something to answer on it (a sign-off or an open card): its next step is theirs. */
  waitingOnOwner?: boolean | null;
  /** What a Blocked ticket waits on (BOS-3106): a task, a card, an engagement, an event, a date. */
  blockedBy?: BlockWaitInput["blockedBy"];
  blockedUntil?: string | null;
  /** A standing, repeated job: parked (not blocked) while its date is ahead. */
  recurring?: boolean | null;
  /** The event (WATCH_TRIGGERS name) a Blocked ticket waits for. */
  watchTrigger?: string | null;
};

/**
 * The owner's word for a stored state, without any review sub-stage: the one base word every screen agrees on.
 * "In review" for the review state (never "Review"); a cancelled finished ticket reads "Cancelled". A state this
 * function does not know is passed through unchanged, so an older screen never blanks a card.
 */
export function stateWords(systemState: string, outcome?: string | null): string {
  if (systemState === "done") return outcome === "cancelled" ? "Cancelled" : "Done";
  const known: Record<string, string> = {
    backlog: "Backlog",
    ready: "Ready",
    in_progress: "In progress",
    blocked: "Blocked",
    watching: "Watching",
    review: "In review",
  };
  return known[systemState] ?? systemState;
}

/** The word for a review sub-stage that already has its own stage (the base state is "review"). */
function reviewStageWords(stage: ReviewStage): string {
  switch (stage) {
    case "checking":
      return "Being checked";
    case "merging":
      return "Approved, waiting to merge";
    case "held":
      return "Passed, held";
    case "awaiting_review":
      return "In review";
  }
}

/** The stage a review sub-stage stands for. */
function reviewStageKind(stage: ReviewStage): TicketStageKind {
  switch (stage) {
    case "checking":
      return "being_checked";
    case "merging":
      return "approved_waiting_to_merge";
    case "held":
      return "passed_held";
    case "awaiting_review":
      return "in_review";
  }
}

/** What a review sub-stage waits on, in the owner's words. */
function reviewWaitWords(stage: ReviewStage): string {
  switch (stage) {
    case "checking":
      return "its check";
    case "merging":
      return "its merge";
    case "held":
      return "a reviewer's hold to be released";
    case "awaiting_review":
      return "a reviewer";
  }
}

/**
 * The ticket's stage: its honest stage, the owner's words for it, and what it waits on in plain words.
 *
 * - A finished ticket is Done or Cancelled, whatever else its record says.
 * - Waiting on the owner comes first, on any stored state: the ticket's next step is theirs, so it reads
 *   "Waiting for you" wherever it appears, not its raw stored state (the "Blocked on its own page" bug, BOS-3711).
 * - In review, the review sub-stage names the words ("Being checked", "Approved, waiting to merge", "Passed, held",
 *   else "In review").
 * - A Blocked ticket's waitsOn reuses blocked-groups' blockGroupKey, so it names the task, card, event or date the
 *   Board's lane already names.
 *
 * `now` and `ref` are only needed for a blocked ticket's waitsOn (a date, or a blocking task's reference).
 */
export function ticketStage(t: StageInput, now: number = Date.now(), ref: (n: number | null | undefined) => string | null = () => null): TicketStage {
  if (t.systemState === "done") {
    return { stage: t.outcome === "cancelled" ? "cancelled" : "done", words: stateWords("done", t.outcome), waitsOn: null };
  }

  if (t.waitingOnOwner) {
    return { stage: "waiting_for_you", words: "Waiting for you", waitsOn: "you" };
  }

  if (t.systemState === "review" && t.reviewStage) {
    const stage = reviewStageKind(t.reviewStage);
    return { stage, words: reviewStageWords(t.reviewStage), waitsOn: reviewWaitWords(t.reviewStage) };
  }

  if (t.systemState === "blocked") {
    const g = blockGroupKey(
      { systemState: t.systemState, blockedBy: t.blockedBy, blockedUntil: t.blockedUntil, recurring: t.recurring, watchTrigger: t.watchTrigger },
      now,
      ref,
    );
    return { stage: "blocked", words: stateWords("blocked"), waitsOn: g.kind === "nothing" ? null : g.what };
  }

  const stage = t.systemState as TicketStageKind;
  return { stage, words: stateWords(t.systemState, t.outcome), waitsOn: null };
}
