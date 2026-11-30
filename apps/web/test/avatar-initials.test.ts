// Lane row 94 (BOS-3089): Avatar.tsx's `initials`, the fallback when an agent has
// no picture. avatar.test.tsx only sees it as rendered text ("AL"); this file calls it.
import { describe, expect, it } from "vitest";
import { initials } from "../src/components/Avatar";

describe("initials", () => {
  it("takes one letter from each of two words, uppercased", () => {
    expect(initials("Ada Lovelace")).toBe("AL");
  });

  it("gives one letter for a one-word name", () => {
    expect(initials("Ada")).toBe("A");
    expect(initials("rosalie")).toBe("R");
  });

  it("ignores a third word and any after it", () => {
    expect(initials("Ada Lovelace King")).toBe("AL");
    expect(initials("ada lovelace king byron")).toBe("AL");
  });

  it("ignores extra spaces, including leading and trailing ones", () => {
    expect(initials("  Ada   Lovelace  ")).toBe("AL");
    expect(initials("Ada\tLovelace")).toBe("AL");
    expect(initials(" Ada ")).toBe("A");
  });

  it("upper-cases a lower-case name", () => {
    expect(initials("ada lovelace")).toBe("AL");
  });

  it("gives an empty string for an empty or blank name", () => {
    expect(initials("")).toBe("");
    expect(initials("   ")).toBe("");
  });
});
