// BOS-3187 (row 117 of the untested-helpers list): direct tests for wrapTextWords in wrap-up-words.ts. It is the one
// place a WrapText is reduced to the words the owner reads: a plain string stays as it is, and a linked word gives its
// text (the link is only for the web to render, never part of the recorded words).
import { describe, expect, it } from "vitest";
import { WRAP_CANCEL_LINK, WRAP_CANCEL_WORDS, wrapTextWords, type WrapText } from "../src/wrap-up-words.js";

describe("wrapTextWords (BOS-3139, BOS-3187)", () => {
  it("returns a plain string unchanged", () => {
    expect(wrapTextWords("Wrapping up for the runner update.")).toBe("Wrapping up for the runner update.");
  });

  it("returns the text of a linked word and drops the link", () => {
    const linked: WrapText = { link: WRAP_CANCEL_LINK, text: WRAP_CANCEL_WORDS };
    expect(wrapTextWords(linked)).toBe("Settings → Server and runner → Updates");
    expect(wrapTextWords(linked)).not.toContain("#/settings/updates");
  });

  it("uses the text, not the link, even when they differ", () => {
    expect(wrapTextWords({ link: "#/some/page", text: "the Updates page" })).toBe("the Updates page");
  });

  it("keeps an empty string empty, plain or linked", () => {
    expect(wrapTextWords("")).toBe("");
    expect(wrapTextWords({ link: WRAP_CANCEL_LINK, text: "" })).toBe("");
  });

  it.each([
    "You asked agents to wrap up at 11:29.",
    "No update was approved, going in or queued.",
    " Settings → Server and runner → Updates. ",
  ])("does not trim or otherwise reshape the words: %j", (words) => {
    expect(wrapTextWords(words)).toBe(words);
    expect(wrapTextWords({ link: WRAP_CANCEL_LINK, text: words })).toBe(words);
  });

  it("gives the same joined words the banner records, so a linked banner reads as its string", () => {
    const parts: WrapText[] = ["You asked agents to wrap up at 11:29. Press Cancel wrap-up on ", { link: WRAP_CANCEL_LINK, text: WRAP_CANCEL_WORDS }, "."];
    expect(parts.map(wrapTextWords).join("")).toBe(`You asked agents to wrap up at 11:29. Press Cancel wrap-up on ${WRAP_CANCEL_WORDS}.`);
  });
});
