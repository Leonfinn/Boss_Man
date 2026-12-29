import { describe, expect, it } from "vitest";
import { STAGE_STATES, stateWords, stateWordsInSentence, ticketStage } from "../src/stage-words.js";
import { SYSTEM_STATES } from "../src/board.js";

describe("stateWords: the one base word for a stored state (BOS-3711)", () => {
  it("names each of the seven states, with review as 'In review', never 'Review'", () => {
    expect(stateWords("backlog")).toBe("Backlog");
    expect(stateWords("ready")).toBe("Ready");
    expect(stateWords("in_progress")).toBe("In progress");
    expect(stateWords("blocked")).toBe("Blocked");
    expect(stateWords("watching")).toBe("Watching");
    expect(stateWords("review")).toBe("In review");
    expect(stateWords("done")).toBe("Done");
  });

  it("reads a cancelled finished ticket as Cancelled, and passes an unknown state through", () => {
    expect(stateWords("done", "cancelled")).toBe("Cancelled");
    expect(stateWords("done", "completed")).toBe("Done");
    expect(stateWords("sideways")).toBe("sideways");
  });

  it("STAGE_STATES is the same seven as the board, so a new state cannot slip past", () => {
    expect([...STAGE_STATES]).toEqual([...SYSTEM_STATES]);
  });

  it("reads mid-sentence with 'in the backlog', and lowercase otherwise", () => {
    expect(stateWordsInSentence("backlog")).toBe("in the backlog");
    expect(stateWordsInSentence("in_progress")).toBe("in progress");
    expect(stateWordsInSentence("blocked")).toBe("blocked");
    expect(stateWordsInSentence("review")).toBe("in review");
    expect(stateWordsInSentence("done", "cancelled")).toBe("cancelled");
  });
});

describe("ticketStage: the honest stage, the owner's words, and what it waits on (BOS-3711)", () => {
  it("a plain stored state reads its base word and waits on nothing", () => {
    expect(ticketStage({ systemState: "in_progress" })).toEqual({ stage: "in_progress", words: "In progress", waitsOn: null });
    expect(ticketStage({ systemState: "ready" })).toEqual({ stage: "ready", words: "Ready", waitsOn: null });
    expect(ticketStage({ systemState: "watching" })).toEqual({ stage: "watching", words: "Watching", waitsOn: null });
  });

  it("a finished ticket is Done or Cancelled whatever else it carries", () => {
    expect(ticketStage({ systemState: "done", waitingOnOwner: true })).toEqual({ stage: "done", words: "Done", waitsOn: null });
    expect(ticketStage({ systemState: "done", outcome: "cancelled" })).toEqual({ stage: "cancelled", words: "Cancelled", waitsOn: null });
  });

  it("in review, the review sub-stage names the words", () => {
    expect(ticketStage({ systemState: "review", reviewStage: "awaiting_review" })).toMatchObject({ stage: "in_review", words: "In review", waitsOn: "a reviewer" });
    expect(ticketStage({ systemState: "review" })).toMatchObject({ stage: "in_review", words: "In review", waitsOn: "a reviewer" });
    expect(ticketStage({ systemState: "review", reviewStage: "checking" })).toMatchObject({ stage: "being_checked", words: "Being checked", waitsOn: "its check" });
    expect(ticketStage({ systemState: "review", reviewStage: "merging" })).toMatchObject({ stage: "approved_waiting_to_merge", words: "Approved, merging", waitsOn: "its merge" });
    expect(ticketStage({ systemState: "review", reviewStage: "held" })).toMatchObject({ stage: "passed_held", words: "Passed, held", waitsOn: "a reviewer's hold to be released" });
  });

  it("waiting on the owner comes first, on any stored state: it reads 'Waiting for you', never its raw state", () => {
    // The bug BOS-3711 fixes: a ticket in the Board's "Your review" lane read Blocked, Watching or In review on its page.
    for (const systemState of ["backlog", "ready", "in_progress", "blocked", "watching", "review"]) {
      expect(ticketStage({ systemState, waitingOnOwner: true })).toEqual({ stage: "waiting_for_you", words: "Waiting for you", waitsOn: "you" });
    }
  });

  it("a Blocked ticket's waitsOn names the task, event or date, as the Board's lane does", () => {
    const now = Date.parse("2026-12-05T12:00:00Z");
    const onTicket = ticketStage(
      { systemState: "blocked", blockedBy: [{ ticketId: "t2", ticketNumber: 42, ticketState: "review", engagementId: null, decisionId: null }] },
      now,
      (n) => (n ? `BOS-${n}` : null),
    );
    expect(onTicket).toEqual({ stage: "blocked", words: "Blocked", waitsOn: "BOS-42 (in review)" });
    expect(ticketStage({ systemState: "blocked", watchTrigger: "server_update" }, now)).toMatchObject({ waitsOn: "the next server update" });
    expect(ticketStage({ systemState: "blocked", blockedUntil: "2026-12-09T09:00:00Z" }, now)).toMatchObject({ waitsOn: "9 Dec" });
    expect(ticketStage({ systemState: "blocked" }, now)).toEqual({ stage: "blocked", words: "Blocked", waitsOn: null });
  });
});
