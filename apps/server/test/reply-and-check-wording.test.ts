// BOS-2945: three small wording helpers no test file named (row 58 of the untested-helpers list):
// chat.ts stripChangeLines, decisions.ts attachedLine and event-check-end.ts isEventCriterion.
// Test-only: no source change.
import { describe, expect, it } from "vitest";
import { stripChangeLines } from "../src/services/chat.js";
import { attachedLine } from "../src/services/decisions.js";
import { isEventCriterion } from "../src/services/event-check-end.js";

const ID1 = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";
const image = (id: string) => `![shot](/api/ticket-images/${id})`;

describe("stripChangeLines", () => {
  it("drops a saved 'Done in this reply:' line and keeps the reply around it", () => {
    expect(stripChangeLines("Sent the update.\nDone in this reply: BOS-1 (moved to review)\nThanks.")).toBe("Sent the update.\nThanks.");
  });

  it("drops the 'No changes made in this reply.' line", () => {
    expect(stripChangeLines("All good.\nNo changes made in this reply.")).toBe("All good.");
  });

  it("drops both lines and trims what is left", () => {
    expect(stripChangeLines("Done in this reply: 2 changes\nNo changes made in this reply.\n")).toBe("");
    expect(stripChangeLines("Reply.\n\nDone in this reply: a ticket\n")).toBe("Reply.");
  });

  it("needs the space after the colon that a saved line has", () => {
    expect(stripChangeLines("Done in this reply: ")).toBe("");
    expect(stripChangeLines("Done in this reply:")).toBe("Done in this reply:");
  });

  it("leaves the phrase alone when it is not a line of its own", () => {
    expect(stripChangeLines("The text said Done in this reply: three tickets in passing.")).toBe("The text said Done in this reply: three tickets in passing.");
    expect(stripChangeLines("done in this reply: lower case is not it")).toBe("done in this reply: lower case is not it");
  });

  it("needs the full sentence, so a missing full stop is kept", () => {
    expect(stripChangeLines("No changes made in this reply")).toBe("No changes made in this reply");
  });

  it("trims trailing whitespace even when there is no change line", () => {
    expect(stripChangeLines("Reply.  \n\n")).toBe("Reply.");
  });
});

describe("attachedLine", () => {
  const one = (id: string) => ` They attached a picture or file (id ${id}): open each with open_attachment, passing the id, before you act on the answer.`;
  const many = (...ids: string[]) => ` They attached ${ids.length} pictures or files (ids ${ids.join(", ")}): open each with open_attachment, passing the id, before you act on the answer.`;

  it("is empty when nothing is attached", () => {
    expect(attachedLine("Yes", null)).toBe("");
    expect(attachedLine("No picture here", "just a note")).toBe("");
    expect(attachedLine("", undefined)).toBe("");
  });

  it("names one picture attached in the answer, or in the note", () => {
    expect(attachedLine(`Done ${image(ID1)}`, null)).toBe(one(ID1));
    expect(attachedLine("Done", `Here it is: ${image(ID1)}`)).toBe(one(ID1));
  });

  it("names every picture across the answer and the note", () => {
    expect(attachedLine(image(ID1), `and ${image(ID2)}`)).toBe(many(ID1, ID2));
  });

  it("counts a repeated id once, in lower case", () => {
    expect(attachedLine(image(ID1.toUpperCase()), `again ${image(ID1)}`)).toBe(one(ID1));
  });

  it("ignores a ticket-images link that is not an id", () => {
    expect(attachedLine("![x](/api/ticket-images/not-a-uuid)")).toBe("");
    expect(attachedLine("![x](/api/tickets/11111111-1111-4111-8111-111111111111)")).toBe("");
  });
});

describe("isEventCriterion", () => {
  it("is true for a criterion that waits on a listed future event", () => {
    expect(isEventCriterion("the next real update")).toBe(true);
    expect(isEventCriterion("one real install")).toBe(true);
    expect(isEventCriterion("the first real stuck alert")).toBe(true);
    expect(isEventCriterion("on the owner's phone")).toBe(true);
    expect(isEventCriterion("The Next Real Update")).toBe(true);
  });

  it("is false for an ordinary go-live reading", () => {
    expect(isEventCriterion("the live page shows the new prices")).toBe(false);
    expect(isEventCriterion("the merged build serves /health")).toBe(false);
    expect(isEventCriterion("")).toBe(false);
  });

  it("is false for a duration watch, which the assignee reports", () => {
    expect(isEventCriterion("over 3 days live")).toBe(false);
    expect(isEventCriterion("for 48 hours")).toBe(false);
    expect(isEventCriterion("a week after go-live")).toBe(false);
  });

  it("is false when the criterion names both an event and a duration", () => {
    expect(isEventCriterion("the next real update, then over 3 days live")).toBe(false);
  });

  it("is false for wordings that are not an event or a long watch", () => {
    expect(isEventCriterion("within 2 days")).toBe(false);
    expect(isEventCriterion("for 12 hours")).toBe(false);
    expect(isEventCriterion("the next release date")).toBe(false);
  });
});
