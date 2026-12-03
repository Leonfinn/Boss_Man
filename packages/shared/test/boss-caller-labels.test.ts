// BOS-3400: the caller labels a Boss Man cost row carries (row 172 of the untested-helpers sweep).
import { describe, expect, it } from "vitest";
import { BOSS_CALLER_LABELS, type BossCaller } from "../src/boss-calls.js";

const KNOWN_CALLERS: BossCaller[] = ["wiki_embeddings", "ticket_meaning", "owner_answer_meaning", "second_opinion"];

describe("BOSS_CALLER_LABELS", () => {
  it("labels every caller with the wording the Funding page shows", () => {
    expect(BOSS_CALLER_LABELS).toEqual({
      wiki_embeddings: "Wiki search embeddings",
      ticket_meaning: "Ticket meaning search",
      owner_answer_meaning: "Owner-answer meaning search",
      second_opinion: "Permission second opinion",
    });
  });

  it("has exactly one entry for each known caller and nothing else", () => {
    expect(Object.keys(BOSS_CALLER_LABELS).sort()).toEqual([...KNOWN_CALLERS].sort());
    for (const caller of KNOWN_CALLERS) {
      expect(BOSS_CALLER_LABELS[caller]).toBeTruthy();
    }
  });
});
