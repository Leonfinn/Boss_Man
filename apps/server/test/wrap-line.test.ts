// BOS-3177 (row 112 of the untested-helpers list): direct tests for WRAP_LINE in watch-triggers.ts. It is the fixed
// pattern wrapUpRecord uses to pick the hold record's wrap-up lines out of the other events on an update hold.
import { describe, expect, it } from "vitest";
import { WRAP_LINE } from "../src/services/watch-triggers.js";

describe("WRAP_LINE (BOS-2811, BOS-3177)", () => {
  it.each([
    "Wrap-up tied to: server update 281614ed",
    "Wrap-up tied to: runner update",
    "Wrap-up banner said: wrapping up for the update now",
    "Wrap-up lifted (the owner pressed Ask agents to wrap up)",
    "Wrap-up lifted (superseded by a runner hold)",
  ])("matches a recorded wrap-up line: %j", (line) => {
    expect(WRAP_LINE.test(line)).toBe(true);
  });

  it.each([
    ["Wrap-up asked", "the bare marker, kept separately from the wrap-up lines"],
    ["Server update started", "an ordinary hold event"],
    ["Server update ended", "an ordinary hold event"],
    ["Runner update started", "an ordinary hold event"],
    ["banner said: wrapping up", "the banner words without the Wrap-up prefix"],
    ["tied to: server update", "the tie words without the Wrap-up prefix"],
    ["lifted (superseded)", "the lift words without the Wrap-up prefix"],
    ["Wrap-up", "the prefix alone"],
    ["Wrap-up tied to", "no colon after the tie label"],
    ["Wrap-up banner said", "no colon after the banner label"],
    ["Wrap-up lifted", "no opening bracket after the lift label"],
    ["Something happened: Wrap-up tied to: server update", "a wrap-up line carrying extra text before it"],
    [" wrap-up tied to: server update", "lower case, not the record's wording"],
    ["Wrap-up Tied To: server update", "wrong case inside the label"],
  ])("rejects a non wrap-up line: %j (%s)", (line) => {
    expect(WRAP_LINE.test(line)).toBe(false);
  });

  it("is anchored to the start of the line", () => {
    expect(WRAP_LINE.test("x Wrap-up tied to: server update")).toBe(false);
    expect(WRAP_LINE.test("\nWrap-up tied to: server update")).toBe(false);
  });

  it("matches both server and runner wrap-ups in the same way", () => {
    for (const kind of ["server", "runner"]) {
      expect(WRAP_LINE.test(`Wrap-up tied to: ${kind} update abc123`)).toBe(true);
      expect(WRAP_LINE.test(`Wrap-up banner said: ${kind} update is wrapping up`)).toBe(true);
      expect(WRAP_LINE.test(`Wrap-up lifted (${kind} update ended)`)).toBe(true);
    }
  });
});
