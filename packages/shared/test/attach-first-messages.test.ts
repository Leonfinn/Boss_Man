import { describe, expect, it } from "vitest";
import { ATTACH_FIRST, NOTE_FIRST } from "../src/attach-options.js";

// BOS-3307 (row 148): the plain messages the owner sees when they press an option that needs a hand-over first.
describe("ATTACH_FIRST (row 148)", () => {
  it("pins the message shown when an attachment is missing", () => {
    expect(ATTACH_FIRST).toBe("Attach the screenshot first");
  });
});

describe("NOTE_FIRST (row 148)", () => {
  it("pins the message shown when the note is empty", () => {
    expect(NOTE_FIRST).toBe("Paste it in the note first");
  });
});
