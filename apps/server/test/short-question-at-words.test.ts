import { describe, expect, it } from "vitest";
import { linkWords } from "@boss-man/shared";
import { atWords } from "../src/services/closed-notice.js";
import { shortQuestion, shortQuestionWithLinks } from "../src/services/merge-queue.js";

describe("shortQuestion", () => {
  it("returns a short one-line question unchanged, trimmed at both ends", () => {
    expect(shortQuestion("  Merge this?  ")).toBe("Merge this?");
  });

  it("gives only the first non-blank line, skipping blank and space-only lines", () => {
    expect(shortQuestion("First\nSecond\nThird")).toBe("First");
    expect(shortQuestion("\n   \n\t\n  Real line  \nlater")).toBe("Real line");
  });

  it("treats \\r\\n line endings like \\n", () => {
    expect(shortQuestion("First\r\nSecond")).toBe("First");
    expect(shortQuestion("\r\n  \r\nReal\r\nlater")).toBe("Real");
  });

  it("gives an empty string for an empty or all-blank question", () => {
    expect(shortQuestion("")).toBe("");
    expect(shortQuestion(" \n  \r\n\t")).toBe("");
  });

  it("keeps a line of exactly 140 characters", () => {
    const line = "a".repeat(140);
    expect(shortQuestion(line)).toBe(line);
  });

  it("cuts a 141-character line to 139 characters plus an ellipsis", () => {
    const out = shortQuestion("a".repeat(141));
    expect(out).toBe(`${"a".repeat(139)}…`);
    expect(out).toHaveLength(140);
  });

  it("honours a custom max and trims a space just before the cut", () => {
    const long = "word ".repeat(40);
    const out = shortQuestion(long, 80);
    expect(out.endsWith("…")).toBe(true);
    expect(out.length).toBeLessThanOrEqual(80);

    // Character 79 (index 78) is a space: the cut must drop it.
    const spaced = `${"a".repeat(78)} ${"b".repeat(30)}`;
    const trimmed = shortQuestion(spaced, 80);
    expect(trimmed).toBe(`${"a".repeat(78)}…`);
    expect(trimmed.endsWith(" …")).toBe(false);
  });
});

describe("shortQuestion and shortQuestionWithLinks with a wiki link (BOS-4167)", () => {
  const link = "[Where the 253 GB on the data disk goes](#/wiki/c1/engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes)";

  it("shows the page title in a label, never raw or cut-off Markdown", () => {
    const out = shortQuestion(`Please read ${link} before you answer this card and then reply to it.`, 80);
    expect(out).toContain("Where the 253 GB on the data disk goes");
    expect(out).not.toContain("](#/wiki/");
    expect(out).not.toContain("engineering/bos-3455");
    expect(out.length).toBeLessThanOrEqual(80);
    expect(out.endsWith("…")).toBe(true);
  });

  it("keeps the whole link when a clickable card shortens a long question", () => {
    const out = shortQuestionWithLinks(`Read ${link} and ${"detail ".repeat(30)}before replying.`, 140);
    expect(out).toContain(link);
    expect(out).not.toMatch(/\]\([^)]*$/);
    expect(linkWords(out).length).toBeLessThanOrEqual(140);
    expect(out.endsWith("…")).toBe(true);
  });

  it("stops before a link that would cross the cut rather than splitting it", () => {
    const out = shortQuestionWithLinks(`${"word ".repeat(23)}${link} after.`, 140);
    expect(out).not.toContain("](#/wiki/");
    expect(out).not.toContain("[Where");
    expect(out.endsWith("…")).toBe(true);
  });

  it("keeps a short page-linked question whole even when its stored address is long", () => {
    const q = `Please read ${link} and reply.`;
    expect(shortQuestionWithLinks(q, 140)).toBe(q);
  });

  it("keeps a bare #/wiki address whole too", () => {
    const route = "#/wiki/c1/engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes";
    const whole = shortQuestionWithLinks(`See ${route} and ${"detail ".repeat(30)}before replying.`, 140);
    expect(whole).toContain(route);
    expect(whole).not.toMatch(/#\/wiki\/[^\s]*…$/);
    const stopped = shortQuestionWithLinks(`${"word ".repeat(30)}${route} after.`, 140);
    expect(stopped).not.toContain("#/wiki");
  });
});

describe("atWords", () => {
  it("does not pad the day and drops the seconds", () => {
    expect(atWords(new Date("2026-11-08T13:47:44Z"))).toBe("8 Nov, 13:47 UTC");
  });

  it("pads hours and minutes to 2 digits", () => {
    expect(atWords(new Date("2026-11-08T05:07:00Z"))).toBe("8 Nov, 05:07 UTC");
  });

  it("is always UTC at month and day edges", () => {
    expect(atWords(new Date("2026-10-31T23:30:00Z"))).toBe("31 Oct, 23:30 UTC");
    expect(atWords(new Date("2026-12-01T00:00:00Z"))).toBe("1 Dec, 00:00 UTC");
  });
});
