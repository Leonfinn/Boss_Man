import { describe, expect, it } from "vitest";
import { readNumber } from "../src/components/NumberField";

// readNumber turns a number box's text into a number (BOS-3679): blank is "no value", a comma is a decimal point.
describe("readNumber", () => {
  it("reads blank and spaces-only text as no value", () => {
    expect(readNumber("")).toBeUndefined();
    expect(readNumber("   ")).toBeUndefined();
  });

  it("reads whole numbers, ignoring surrounding spaces", () => {
    expect(readNumber("12")).toBe(12);
    expect(readNumber(" 12 ")).toBe(12);
  });

  it("reads a comma as the decimal point", () => {
    expect(readNumber("12,5")).toBe(12.5);
    expect(readNumber("12.5")).toBe(12.5);
  });

  it("gives NaN for text that is not a number", () => {
    expect(readNumber("abc")).toBeNaN();
  });

  it("replaces only the first comma, so a second one stays a NaN", () => {
    expect(readNumber("1,2,3")).toBeNaN();
  });
});
