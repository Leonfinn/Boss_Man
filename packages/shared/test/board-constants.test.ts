import { describe, expect, it } from "vitest";
import { BULK_TICKET_MAX, SYSTEM_STATES, WATCHING_COLUMN, type SystemState } from "../src/board.js";

describe("SYSTEM_STATES: the fixed states every board column shows (R17, DR-080)", () => {
  it("pins the seven system states in order", () => {
    expect(SYSTEM_STATES).toEqual(["backlog", "ready", "in_progress", "blocked", "watching", "review", "done"]);
  });

  it("has no duplicates", () => {
    expect(new Set(SYSTEM_STATES).size).toBe(SYSTEM_STATES.length);
  });

  it("keeps Watching between Blocked and Review", () => {
    expect(SYSTEM_STATES.indexOf("watching")).toBe(SYSTEM_STATES.indexOf("blocked") + 1);
    expect(SYSTEM_STATES.indexOf("review")).toBe(SYSTEM_STATES.indexOf("watching") + 1);
  });

  it("uses only lowercase snake_case names", () => {
    for (const state of SYSTEM_STATES) expect(state).toMatch(/^[a-z]+(?:_[a-z]+)*$/);
  });
});

describe("WATCHING_COLUMN: the column Boss Man fills by itself (DR-080)", () => {
  it("pins the name and its system state", () => {
    expect(WATCHING_COLUMN).toEqual({ name: "Watching", systemState: "watching" });
  });

  it("shows a state that SYSTEM_STATES lists", () => {
    expect(SYSTEM_STATES).toContain(WATCHING_COLUMN.systemState);
  });

  it("has no card limit, since Boss Man moves tickets into it by itself", () => {
    expect(WATCHING_COLUMN.wipLimit).toBeUndefined();
  });

  it("narrows the watching state to a SystemState", () => {
    const state: SystemState = WATCHING_COLUMN.systemState;
    expect(state).toBe("watching");
  });
});

describe("BULK_TICKET_MAX: the most tickets one Board Select action may change (BOS-2193)", () => {
  it("is 100", () => {
    expect(BULK_TICKET_MAX).toBe(100);
  });

  it("is a positive whole number", () => {
    expect(Number.isInteger(BULK_TICKET_MAX)).toBe(true);
    expect(BULK_TICKET_MAX).toBeGreaterThan(0);
  });
});
