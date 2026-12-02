// BOS-3325 (row 157 of engineering/untested-pure-helpers-current-list-from-24-nov):
// the three fixed refusal strings in owner-todo.ts. Their helpers beside them (waitsOnOwnerNote,
// waitsForNote, noteMatchesQuestion) already have tests in owner-todo.test.ts, so this file pins only the copy.
import { describe, expect, it } from "vitest";
import { OTHER_CARD_HELD, OWNER_WAIT_REFUSAL, WAIT_LINK_REFUSAL } from "../src/services/owner-todo.js";

describe("owner-todo refusal strings", () => {
  it.each([
    ["WAIT_LINK_REFUSAL", WAIT_LINK_REFUSAL, "Not saved."],
    ["OTHER_CARD_HELD", OTHER_CARD_HELD, "Not posted."],
    ["OWNER_WAIT_REFUSAL", OWNER_WAIT_REFUSAL, "Not saved."],
  ])("%s starts with %j so the agent knows the change did not land", (_name, text, prefix) => {
    expect(text.startsWith(prefix)).toBe(true);
  });

  it("WAIT_LINK_REFUSAL names the ways to link a waiting note to what settles it", () => {
    expect(WAIT_LINK_REFUSAL).toMatch(/update_ticket waitsOn add\b/);
    expect(WAIT_LINK_REFUSAL).toMatch(/raise_decision with blocksTicketId/);
    expect(WAIT_LINK_REFUSAL).toMatch(/update_ticket waitsOn addCards/);
    expect(WAIT_LINK_REFUSAL).toMatch(/blocked_until with blocked_reason/);
  });

  it("OTHER_CARD_HELD says to move the card order to chat, or raise the card against this ticket", () => {
    expect(OTHER_CARD_HELD).toMatch(/\bchat\b/);
    expect(OTHER_CARD_HELD).toMatch(/raise it with blocksTicketId set to this ticket/);
  });

  it("OWNER_WAIT_REFUSAL says to raise a card on this ticket, or put go-live steps in ownerSetup", () => {
    expect(OWNER_WAIT_REFUSAL).toMatch(/raise_decision with blocksTicketId set to this ticket/);
    expect(OWNER_WAIT_REFUSAL).toMatch(/ownerSetup/);
  });

  it("keeps the three refusals distinct so each tells the agent what went wrong", () => {
    expect(new Set([WAIT_LINK_REFUSAL, OTHER_CARD_HELD, OWNER_WAIT_REFUSAL]).size).toBe(3);
  });
});
