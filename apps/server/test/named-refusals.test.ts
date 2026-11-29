// BOS-2995 (background lane, row 82): the two refusal messages a Blocked move gets when it names someone
// or some ticket but links neither. Every value here is made up; nothing opens a database or calls out.
import { describe, expect, it } from "vitest";
import { NAMED_AGENT_REFUSAL, NAMED_TICKET_REFUSAL } from "../src/services/blocked-who-acts.js";

describe("NAMED_AGENT_REFUSAL", () => {
  it("names the colleague whose ticket is not linked", () => {
    expect(NAMED_AGENT_REFUSAL("Basil")).toContain("waits on Basil");
  });

  it("uses the name it is given, not a fixed one", () => {
    expect(NAMED_AGENT_REFUSAL("Rosalie")).toContain("Rosalie's ticket");
    expect(NAMED_AGENT_REFUSAL("Rosalie")).not.toContain("Basil");
  });

  it("says to link the colleague's ticket or ask the CEO to open one", () => {
    const text = NAMED_AGENT_REFUSAL("Basil");
    expect(text).toContain("Link Basil's ticket first");
    expect(text).toContain("update_ticket waitsOn add");
    expect(text).toContain("until done");
    expect(text).toContain("ask the CEO to open one");
  });

  it("says to drop the name when the colleague is not what holds it", () => {
    expect(NAMED_AGENT_REFUSAL("Basil")).toContain("leave their name out of the note");
  });
});

describe("NAMED_TICKET_REFUSAL", () => {
  it("names the ticket reference the note says it waits on", () => {
    expect(NAMED_TICKET_REFUSAL("BOS-123")).toContain("waits on BOS-123");
  });

  it("uses the reference it is given, not a fixed one", () => {
    expect(NAMED_TICKET_REFUSAL("XYZ-9")).toContain("XYZ-9");
    expect(NAMED_TICKET_REFUSAL("XYZ-9")).not.toContain("BOS-123");
  });

  it("gives the waits-on command for that reference", () => {
    const text = NAMED_TICKET_REFUSAL("BOS-123");
    expect(text).toContain("update_ticket waitsOn add BOS-123");
    expect(text).toContain("until merged or done");
  });

  it("says to drop the reference when it is not what holds the ticket", () => {
    expect(NAMED_TICKET_REFUSAL("BOS-123")).toContain("leave it out of the note");
  });
});
