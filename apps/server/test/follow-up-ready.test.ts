// BOS-3098 (background lane, row 101): direct tests for followUpReady, the check that a follow-up
// Boss Man opened is ready to build: it has a criterion of its own (the built-in usability gate does
// not count) and a size on the task scale. No database and no clock: every value is passed in.
import { describe, expect, it } from "vitest";
import { USABILITY_CRITERION } from "@boss-man/shared";
import { followUpReady } from "../src/services/hand-offs.js";

const own = "The export downloads a zip";

describe("followUpReady (BOS-2927)", () => {
  it("is ready with a criterion of its own and any size on the task scale", () => {
    for (const size of [1, 2, 3, 5, 8]) {
      expect(followUpReady([own], size)).toBe(true);
    }
  });

  it("is not ready with no criteria at all, whatever the size", () => {
    for (const size of [1, 2, 3, 5, 8]) {
      expect(followUpReady([], size)).toBe(false);
    }
  });

  it("is not ready when the only criterion is the built-in usability gate", () => {
    for (const size of [1, 2, 3, 5, 8]) {
      expect(followUpReady([USABILITY_CRITERION], size)).toBe(false);
    }
  });

  it("recognises the gate by its opening words, in any case and with leading whitespace", () => {
    expect(followUpReady(["usability gate: it works in real use"], 3)).toBe(false);
    expect(followUpReady(["  USABILITY GATE (applies to this ticket too): it works"], 3)).toBe(false);
    expect(followUpReady([{ text: "Usability gate: it works in real use", after: "merge" }], 3)).toBe(false);
  });

  it("counts a criterion that only mentions the usability gate later on as its own", () => {
    expect(followUpReady(["Show the owner that the usability gate passes"], 3)).toBe(true);
  });

  it("counts a plural lookalike such as \"Usability gates\" as its own criterion", () => {
    expect(followUpReady(["Usability gates fail the export"], 3)).toBe(true);
  });

  it("is ready as soon as one criterion is its own, alongside the gate", () => {
    expect(followUpReady([USABILITY_CRITERION, own], 3)).toBe(true);
    expect(followUpReady([own, USABILITY_CRITERION], 8)).toBe(true);
  });

  it("is not ready without a size", () => {
    expect(followUpReady([own], null)).toBe(false);
    expect(followUpReady([own], undefined)).toBe(false);
  });

  it("is not ready with a size that is not on the task scale", () => {
    for (const size of [0, 4, 6, 7, 9, -1, 1.5, Number.NaN]) {
      expect(followUpReady([own], size)).toBe(false);
    }
  });
});
