// BOS-4167: the server works out which tickets a card names with the same whole-word rule as the web linker, so a
// number inside a page name or address ("engineering/bos-3455-…", "#/wiki/<company>/bos-3455-…") is never handed to
// the card as a ticket, while a real standalone reference still is.
import { describe, expect, it } from "vitest";
import { CARD_REF_PATTERN } from "../src/services/decisions.js";

const found = (text: string) => [...text.matchAll(CARD_REF_PATTERN)].map((m) => `${m[1]!.toUpperCase()}${m[2]}`);

describe("CARD_REF_PATTERN: which ticket numbers a card names (BOS-4167)", () => {
  it("finds a real standalone reference", () => {
    expect(found("Done in BOS-3455.")).toEqual(["BOS-3455"]);
    expect(found("See APP-12 and BOS-3455")).toEqual(["APP-12", "BOS-3455"]);
  });

  it("never reads a number out of a page name, after a slash, dash or hash", () => {
    expect(found("engineering/bos-3455-where-the-253-gb-goes")).toEqual([]);
    expect(found("(page [[engineering/bos-3455-where-the-253-gb-goes]])")).toEqual([]);
    expect(found("[Where the 253 GB goes](#/wiki/c1/engineering/bos-3455-where-the-253-gb-goes)")).toEqual([]);
    expect(found("#/wiki/c1/bos-3455-where-the-253-gb-goes")).toEqual([]);
    expect(found("a-bos-3455 page")).toEqual([]);
  });

  it("does not take half of a longer reference", () => {
    expect(found("BOS-3455-3")).toEqual([]);
  });
});
