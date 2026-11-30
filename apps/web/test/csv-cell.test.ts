import { describe, expect, it } from "vitest";
import { cell } from "../src/csv";

describe("cell", () => {
  it("turns numbers into text", () => {
    expect(cell(0)).toBe("0");
    expect(cell(42)).toBe("42");
    expect(cell(-3.5)).toBe("'-3.5");
  });

  it("leaves plain text alone", () => {
    expect(cell("")).toBe("");
    expect(cell("hello")).toBe("hello");
    expect(cell("a=b")).toBe("a=b");
    expect(cell(" spaced ")).toBe(" spaced ");
  });

  it("prefixes a cell starting with a formula character with an apostrophe", () => {
    expect(cell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(cell("+1")).toBe("'+1");
    expect(cell("-1")).toBe("'-1");
    expect(cell("@name")).toBe("'@name");
  });

  it("prefixes a cell starting with a tab or carriage return with an apostrophe", () => {
    expect(cell("\tvalue")).toBe("'\tvalue");
    expect(cell("\rvalue")).toBe('"\'\rvalue"');
  });

  it("quotes a cell holding a comma, quote, newline or carriage return", () => {
    expect(cell("a,b")).toBe('"a,b"');
    expect(cell('he said "hi"')).toBe('"he said ""hi"""');
    expect(cell("line 1\nline 2")).toBe('"line 1\nline 2"');
    expect(cell("line 1\rline 2")).toBe('"line 1\rline 2"');
  });

  it("puts the formula apostrophe inside the quotes when a cell needs both", () => {
    expect(cell("=A,B")).toBe('"\'=A,B"');
    expect(cell('=TEXT(1,"0")')).toBe('"\'=TEXT(1,""0"")"');
  });
});
