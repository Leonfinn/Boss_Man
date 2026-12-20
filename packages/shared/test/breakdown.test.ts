import { describe, expect, it } from "vitest";
import { breakdown, isInsidePart, NOT_ITEMISED } from "../src/breakdown.js";

// BOS-3455: the shared total-and-parts shape. Made-up figures.
const p = (key: string, value: number) => ({ key, label: key, value });

describe("breakdown", () => {
  it("always adds up: parts plus the remainder are the total", () => {
    for (const [total, values] of [[100, [10, 20, 30]], [100, []], [100, [100]], [7, [3, 5]], [0, [0]]] as const) {
      const b = breakdown(total, values.map((v, i) => p(`p${i}`, v)));
      expect(b.sum + b.remainder).toBe(total);
    }
  });

  it("names the leftover 'Not itemised' unless a caller words it better", () => {
    expect(breakdown(100, [p("a", 10)]).remainderLabel).toBe(NOT_ITEMISED);
    expect(NOT_ITEMISED).toBe("Not itemised");
    expect(breakdown(100, [p("a", 10)], { remainderLabel: "Anything else" }).remainderLabel).toBe("Anything else");
  });

  it("never clips a negative remainder: it is kept, and also reported as an overlap", () => {
    const b = breakdown(100, [p("a", 70), p("b", 50)]);
    expect(b.remainder).toBe(-20);
    expect(b.overlap).toBe(20);
    expect(b.mostlyNotItemised).toBe(false);
    expect(breakdown(100, [p("a", 100)]).overlap).toBe(0);
  });

  it("says most of the total is not itemised only above a quarter by default", () => {
    expect(breakdown(100, [p("a", 75)]).mostlyNotItemised).toBe(false); // exactly 25% left
    expect(breakdown(100, [p("a", 74)]).mostlyNotItemised).toBe(true);
    expect(breakdown(100, [p("a", 40)], { mostlyShare: 0.5 }).mostlyNotItemised).toBe(true);
    expect(breakdown(100, [p("a", 60)], { mostlyShare: 0.5 }).mostlyNotItemised).toBe(false);
    expect(breakdown(0, []).mostlyNotItemised).toBe(false);
  });

  it("keeps a part measured somewhere else apart: it is shown, never added", () => {
    const apart = [p("elsewhere", 500)];
    const b = breakdown(100, [p("a", 40)], { apart });
    expect(b.apart).toBe(apart);
    expect(b.sum).toBe(40);
    expect(b.remainder).toBe(60);
  });

  // BOS-3603
  it("does not add a part that sits inside another part of the list: the lines that are not 'of which' add up", () => {
    const b = breakdown(100, [p("data", 60), { ...p("history", 45), insideKey: "data" }, p("other", 10)]);
    expect(b.sum).toBe(70);
    expect(b.remainder).toBe(30);
    expect(b.overlap).toBe(0);
    expect(isInsidePart(b.parts[1]!, b.parts)).toBe(true);
    expect(isInsidePart(b.parts[0]!, b.parts)).toBe(false);
  });
  it("adds a part whose holder is not in the list, or that names itself", () => {
    expect(breakdown(100, [{ ...p("history", 45), insideKey: "gone" }]).sum).toBe(45);
    expect(breakdown(100, [{ ...p("history", 45), insideKey: "history" }]).sum).toBe(45);
    expect(breakdown(100, [{ ...p("history", 45), insideKey: null }]).sum).toBe(45);
  });
});
