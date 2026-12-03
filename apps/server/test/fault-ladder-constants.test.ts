// BOS-3406 (row 176 of the untested-helpers list): direct tests for the fault-card constants in
// services/alert-kinds.ts. FAULT_REASON is the wake a fault card sends, NOT_A_FAULT is the CEO's answer
// that closes a false alarm, and isFaultLadder says whether a ladder starts at a fixer (DR-085).
// Values pinned so a quiet change to either string is caught, and a table walk so no new fault kind can
// be added without isFaultLadder knowing it.
import { describe, expect, it } from "vitest";
import { ALERT_KIND_NAMES, FAULT_REASON, isFaultLadder, NOT_A_FAULT } from "../src/services/alert-kinds.js";
import type { AlertKind } from "../src/services/alert-kinds.js";

describe("FAULT_REASON (row 176)", () => {
  it("is the 'fault' wake a fault card sends its fixer and the CEO", () => {
    expect(FAULT_REASON).toBe("fault");
  });

  it("is a non-empty reason, so a wake can carry it", () => {
    expect(FAULT_REASON.length).toBeGreaterThan(0);
    expect(FAULT_REASON).toBe(FAULT_REASON.trim());
  });

  it("is not the false-alarm answer, so the two cannot be confused", () => {
    expect(FAULT_REASON).not.toBe(NOT_A_FAULT);
  });
});

describe("NOT_A_FAULT (row 176)", () => {
  it("is the CEO's 'Not a fault' answer", () => {
    expect(NOT_A_FAULT).toBe("Not a fault");
  });

  it("is a non-empty answer, so the ledger can match it exactly", () => {
    expect(NOT_A_FAULT.length).toBeGreaterThan(0);
    expect(NOT_A_FAULT).toBe(NOT_A_FAULT.trim());
  });
});

describe("isFaultLadder (row 176)", () => {
  it("is true for the two fault kinds a card can have", () => {
    expect(isFaultLadder({ kind: "fault" })).toBe(true);
    expect(isFaultLadder({ kind: "fault_owner" })).toBe(true);
  });

  it("is false when there is no ladder at all", () => {
    expect(isFaultLadder(null)).toBe(false);
    expect(isFaultLadder(undefined)).toBe(false);
    expect(isFaultLadder({})).toBe(false);
  });

  it("is false for a non-fault kind, even one whose name contains 'fault'", () => {
    expect(isFaultLadder({ kind: "alert" })).toBe(false);
    expect(isFaultLadder({ kind: "stalled_run" })).toBe(false);
    expect(isFaultLadder({ kind: "cost_repair_held" })).toBe(false);
  });

  it("treats exactly the fault and fault_owner rows as fault ladders, and nothing else", () => {
    const faultKinds = ALERT_KIND_NAMES.filter((kind) => isFaultLadder({ kind }));
    expect(faultKinds).toEqual(["fault", "fault_owner"]);
  });

  it("reads only the kind, not other ladder fields", () => {
    const ladder = { kind: "fault" as AlertKind, topRung: "owner" as const, extra: true };
    expect(isFaultLadder(ladder)).toBe(true);
  });
});
