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

/** The review sub-stages the server computes (BOS-667, BOS-1906, BOS-808, BOS-3884). */
export type ReviewStage = "awaiting_review" | "merging" | "held" | "checking" | "held_before_review";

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

/**
 * The owner's words for a stored state inside a sentence: "in the backlog", "in progress", "ready", "blocked".
 * Backlog takes "in the ..." because that is how it reads mid-sentence ("the ticket is now in the backlog").
 */
export function stateWordsInSentence(systemState: string, outcome?: string | null): string {
  return systemState === "backlog" ? "in the backlog" : stateWords(systemState, outcome).toLowerCase();
}

/** The word for a review sub-stage that already has its own stage (the base state is "review"). */
function reviewStageWords(stage: ReviewStage): string {
  switch (stage) {
    case "checking":
      return "Being checked";
    case "merging":
      return "Approved, merging";
    case "held":
      return "Passed, held";
    case "held_before_review":
      return "In review";
    case "awaiting_review":
      return "In review";
  }
}

/** BOS-3711: the lowercase words for a card's Board lane (a label after a ticket reference: "BOS-10 (in review)"). */
const laneCasual = (word: string): string => word.toLowerCase();

/** The stage a review sub-stage stands for. */
function reviewStageKind(stage: ReviewStage): TicketStageKind {
  switch (stage) {
    case "checking":
      return "being_checked";
    case "merging":
      return "approved_waiting_to_merge";
    case "held":
      return "passed_held";
    case "held_before_review":
      return "in_review";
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
    case "held_before_review":
      return "another task's merge";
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
 * - In review, the review sub-stage names the words ("Being checked", "Approved, merging", "Passed, held",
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

  if (t.systemState === "review") {
    const reviewStage: ReviewStage = t.reviewStage ?? "awaiting_review";
    const stage = reviewStageKind(reviewStage);
    return { stage, words: reviewStageWords(reviewStage), waitsOn: reviewWaitWords(reviewStage) };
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

/**
 * BOS-3636 / BOS-3711: the lane a card is shown in on the Board, and its lowercase words. One rule for the Board's own
 * lanes and every label that names a ticket's lane (a blocker's "waits on BOS-3246 (approved, waiting to merge)").
 *
 * It is built on the same words as ticketStage(), so a card's lane and its own page cannot disagree: waiting on the owner
 * is "waiting for you"; approved work waiting to merge (merging now or held behind another) is "approved, waiting to merge".
 */
export type BoardLaneKey = "your_review" | "checking" | "merging" | "held" | "in_review" | "watching" | "blocked" | "backlog" | "ready" | "in_progress" | "done";
export type BoardLane = { key: BoardLaneKey; words: string };
export type BoardLaneInput = {
  systemState: string;
  /** The Board's review sub-lane: "checking", "merging", "held", "held_before_review" or "awaiting_review" (BOS-1906, BOS-667, BOS-808, BOS-3884). */
  reviewStage?: ReviewStage | null;
  /** Every ticket whose next step is the owner's sits in "Your review", whatever its column. */
  waitingOnOwner?: boolean | null;
};

export function boardLane(t: BoardLaneInput): BoardLane {
  if (t.waitingOnOwner) return { key: "your_review", words: "waiting for you" };
  switch (t.systemState) {
    case "review":
      // Approved and only waiting to merge reads the same whether it is merging now or held on purpose behind another
      // ticket's merge: to the owner both are approved and waiting to merge.
      if (t.reviewStage === "checking") return { key: "checking", words: laneCasual(reviewStageWords("checking")) };
      if (t.reviewStage === "held_before_review") return { key: "in_review", words: "held before review" };
      if (t.reviewStage === "merging" || t.reviewStage === "held") return { key: t.reviewStage, words: "approved, waiting to merge" };
      return { key: "in_review", words: laneCasual(reviewStageWords("awaiting_review")) };
    case "watching":
      return { key: "watching", words: "merged, watching" };
    case "backlog":
      // Not started: the lane's own word for a ticket no one has picked up (BOS-3636).
      return { key: "backlog", words: "not started" };
    case "blocked":
    case "in_progress":
    case "ready":
    case "done":
      return { key: t.systemState, words: laneCasual(stateWords(t.systemState)) };
    default:
      // An unrecognised stored state has no lane words, so the label leaves it out than guess ("BOS-7", not "BOS-7 (parked)").
      return { key: "backlog", words: "" };
  }
}
