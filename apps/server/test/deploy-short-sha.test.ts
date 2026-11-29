// BOS-3059 (row 91 of the untested-helpers page): the pure `short` helper in deploys.ts.
// A full sha is shortened to its first 7 characters for display; a missing one reads "none".
import { describe, expect, it } from "vitest";
import { short } from "../src/services/deploys.js";

describe("short", () => {
  it("gives the first 7 characters of a full sha", () => {
    expect(short("0123456789abcdef0123456789abcdef01234567")).toBe("0123456");
  });

  it("slices anything longer than 7 characters down to 7", () => {
    expect(short("abcdefgh")).toBe("abcdefg");
  });

  it("leaves a sha of exactly 7 characters whole", () => {
    expect(short("abcdefg")).toBe("abcdefg");
  });

  it("gives a sha shorter than 7 characters back whole", () => {
    expect(short("abcdef")).toBe("abcdef");
    expect(short("a")).toBe("a");
  });

  it('says "none" for null, undefined and the empty string', () => {
    expect(short(null)).toBe("none");
    expect(short(undefined)).toBe("none");
    expect(short("")).toBe("none");
  });
});
