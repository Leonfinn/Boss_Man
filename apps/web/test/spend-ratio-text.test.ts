import { describe, expect, it } from "vitest";
import { ratioText } from "../src/pages/SpendReport";

describe("ratioText", () => {
  it("says no tokens priced for null", () => {
    expect(ratioText(null)).toBe("no tokens priced");
  });

  it("shows one decimal place with an x", () => {
    expect(ratioText(3.14)).toBe("3.1x");
    expect(ratioText(0.7)).toBe("0.7x");
    expect(ratioText(1)).toBe("1.0x");
  });

  it("treats zero as a real ratio, not as missing", () => {
    expect(ratioText(0)).toBe("0.0x");
  });

  it("rounds to the nearest tenth", () => {
    expect(ratioText(0.04)).toBe("0.0x");
    expect(ratioText(2.26)).toBe("2.3x");
    expect(ratioText(12.34)).toBe("12.3x");
  });
});
