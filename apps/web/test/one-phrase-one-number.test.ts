import { describe, expect, it } from "vitest";
import { phrasesWithTwoNumbers } from "./one-phrase-one-number";

// BOS-3043: the helper that finds a count phrase showing two different numbers on one page (BOS-2965).

describe("phrasesWithTwoNumbers", () => {
  it("passes when each phrase shows one number, even if it shows it more than once", () => {
    const text = "5 waiting for go-live · 3 watching\nMerged\n8\n5 waiting for go-live 3 watching";
    expect(phrasesWithTwoNumbers(text, [{ phrase: "Merged", n: 8 }])).toEqual([]);
  });

  it("fails and names the phrase and both numbers when a phrase shows two", () => {
    expect(phrasesWithTwoNumbers("58 watching and later 60 watching")).toEqual(['"watching" shows 58 and 60']);
  });

  it("counts a lane heading's number with its phrase", () => {
    expect(phrasesWithTwoNumbers("3 watching", [{ phrase: "watching", n: 5 }])).toEqual(['"watching" shows 3 and 5']);
  });

  it("does not read a number glued to the end of a word as a count", () => {
    expect(phrasesWithTwoNumbers("Merged60 watching and 2 watching")).toEqual([]);
  });

  it("reads only the phrases it is given", () => {
    expect(phrasesWithTwoNumbers("1 apples 2 apples", [], ["apples"])).toEqual(['"apples" shows 1 and 2']);
    expect(phrasesWithTwoNumbers("1 apples 2 apples", [], ["pears"])).toEqual([]);
  });
});
