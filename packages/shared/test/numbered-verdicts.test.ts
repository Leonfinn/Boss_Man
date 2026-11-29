import { describe, expect, it } from "vitest";
import { readNumberedVerdicts } from "../src/acceptance.js";

// readNumberedVerdicts (BOS-2942) reads only the verdicts an author gives by number
// ("1 pass, 2 fail", "Criterion 3 passed"), one per criterion in order, null where none is
// stated. It deliberately does no word reading, so a check-ticket close can tell a stated
// verdict from a guessed one. These cases pin the function directly; the row is BOS-2972.

describe("readNumberedVerdicts", () => {
  describe("verdicts given by number", () => {
    it("reads both numbers in \"1 pass, 2 fail\"", () => {
      expect(readNumberedVerdicts(2, "1 pass, 2 fail")).toEqual(["pass", "fail"]);
    });

    it("reads \"Criterion 3 passed\" as a pass for 3, leaving 1 and 2 unreported", () => {
      expect(readNumberedVerdicts(3, "Criterion 3 passed")).toEqual([null, null, "pass"]);
    });

    it("reads the short \"C3 ok\" form", () => {
      expect(readNumberedVerdicts(3, "C3 ok")).toEqual([null, null, "pass"]);
    });

    it("ignores case and reads both PASS and FAIL", () => {
      expect(readNumberedVerdicts(2, "1 PASS, 2 FAIL")).toEqual(["pass", "fail"]);
    });

    it("reads a number followed by a colon or a dash", () => {
      expect(readNumberedVerdicts(2, "1: pass, 2- fail")).toEqual(["pass", "fail"]);
    });

    it("fills only the criteria that are stated", () => {
      expect(readNumberedVerdicts(3, "2 fail")).toEqual([null, "fail", null]);
    });

    it("splits on sentences, semicolons and newlines as well as commas", () => {
      expect(readNumberedVerdicts(3, "1 pass. 2 fail;\n3 done")).toEqual(["pass", "fail", "pass"]);
    });
  });

  describe("a number out of range", () => {
    it("ignores a number above the criterion count", () => {
      expect(readNumberedVerdicts(2, "3 pass")).toEqual([null, null]);
    });

    it("ignores a number below 1", () => {
      expect(readNumberedVerdicts(2, "0 fail")).toEqual([null, null]);
    });

    it("ignores the out-of-range numbers and keeps the valid ones", () => {
      expect(readNumberedVerdicts(2, "1 pass, 5 fail, 2 fail, 0 pass")).toEqual(["pass", "fail"]);
    });
  });

  describe("the first verdict for a number wins", () => {
    it("keeps the earlier pass over a later fail for the same number", () => {
      expect(readNumberedVerdicts(2, "1 pass; 1 fail")).toEqual(["pass", null]);
    });

    it("keeps the earlier fail over a later pass for the same number", () => {
      expect(readNumberedVerdicts(2, "1 fail; 1 pass")).toEqual(["fail", null]);
    });
  });

  describe("a note with no numbered verdict", () => {
    it("gives all null for a null note", () => {
      expect(readNumberedVerdicts(3, null)).toEqual([null, null, null]);
    });

    it("gives all null for an undefined note", () => {
      expect(readNumberedVerdicts(3, undefined)).toEqual([null, null, null]);
    });

    it("gives all null for an empty note", () => {
      expect(readNumberedVerdicts(3, "")).toEqual([null, null, null]);
    });

    it("gives all null for verdict words with no number", () => {
      expect(readNumberedVerdicts(2, "all passed, everything ok")).toEqual([null, null]);
    });

    it("gives all null when the number does not start the segment", () => {
      expect(readNumberedVerdicts(2, "Passed 1 check and failed 2")).toEqual([null, null]);
    });
  });

  it("gives an empty list when there are no criteria", () => {
    expect(readNumberedVerdicts(0, "1 pass")).toEqual([]);
  });
});
