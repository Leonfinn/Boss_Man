// BOS-3152 (row 111): WRAP_LINE is the one pattern the update watcher uses to keep the hold record's wrap-up lines
// (BOS-2811); the wake for a finished update quotes whatever it matched. check-command-helpers.test.ts covers updateDetail
// and its "Recorded wrap-up lines" suffix; nothing ran the pattern itself, so the break it guards is a loose match that
// copies the hold's other lines into the wake, or a tight one that drops a real wrap-up line.
import { describe, expect, it } from "vitest";
import { WRAP_LINE } from "../src/services/watch-triggers.js";

// The hold record writes the line's text on its own ("Wrap-up tied to: …"); wrapUpRecord prefixes the time when it
// copies it into the wake, so the pattern is run on the bare line first — that is what these pin.
describe("WRAP_LINE", () => {
  it("keeps the three lines the hold record writes about a wrap-up", () => {
    expect(WRAP_LINE.test("Wrap-up tied to: server update")).toBe(true);
    expect(WRAP_LINE.test("Wrap-up banner said: Asking agents to wrap up")).toBe(true);
    expect(WRAP_LINE.test("Wrap-up lifted (server update ended)")).toBe(true);
  });

  it("drops the hold's other lines, which are not about the wrap-up", () => {
    expect(WRAP_LINE.test("Hold started: server update")).toBe(false);
    expect(WRAP_LINE.test("Hold lifted (runner rebuild)")).toBe(false);
    expect(WRAP_LINE.test("Server update ended: succeeded")).toBe(false);
    expect(WRAP_LINE.test("A paragraph in the middle mentions a wrap-up tied to: server update")).toBe(false);
    expect(WRAP_LINE.test("Quote: Wrap-up tied to: server update")).toBe(false);
  });

  it("anchors on the words, so a near miss is not a wrap-up line", () => {
    expect(WRAP_LINE.test("Wrap-up tied up in: something")).toBe(false);
    expect(WRAP_LINE.test("Wrap-uptime tied to: server update")).toBe(false);
  });
});
