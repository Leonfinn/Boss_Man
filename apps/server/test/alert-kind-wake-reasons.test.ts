// BOS-3514 (row 203): a fault card's wake carries one of two reasons. UPDATE_FAULT_REASON is the wake
// for a fault about an update itself (so it passes the update hold); FAULT_REASON is every other fault.
// HOST_WARNING_REASON is the separate wake a host-warning card sends the CEO. faultWakeReason reads only
// its stored context argument, so it is pure; the alert-ladder code beside it needs the database.
import { describe, expect, it } from "vitest";
import { FAULT_REASON, HOST_WARNING_REASON, UPDATE_FAULT_REASON, faultWakeReason } from "../src/services/alert-kinds.js";

describe("fault and host-warning wake reasons", () => {
  it("names the two fault wakes and the host-warning wake, all different (row 203)", () => {
    expect(FAULT_REASON).toBe("fault");
    expect(UPDATE_FAULT_REASON).toBe("update fault");
    expect(HOST_WARNING_REASON).toBe("host warning");
    expect(new Set([FAULT_REASON, UPDATE_FAULT_REASON, HOST_WARNING_REASON]).size).toBe(3);
  });

  it("keeps the update-fault reason a distinct, non-empty wake from the ordinary fault", () => {
    expect(UPDATE_FAULT_REASON).toBe(UPDATE_FAULT_REASON.trim());
    expect(UPDATE_FAULT_REASON).not.toBe(FAULT_REASON);
    expect(HOST_WARNING_REASON).not.toBe(FAULT_REASON);
  });
});

describe("faultWakeReason", () => {
  it("returns the update-fault wake for an update-wait-overdue fault", () => {
    expect(faultWakeReason({ fault: { kind: "update-wait-overdue" } })).toBe(UPDATE_FAULT_REASON);
  });

  it("returns the ordinary fault wake when the context has no update-wait-overdue fault", () => {
    const contexts: unknown[] = [
      null,
      undefined,
      {},
      { fault: null },
      { fault: {} },
      { fault: { kind: "hung_run" } },
      { fault: { kind: "" } },
      { fault: { kind: 42 } },
      "update-wait-overdue",
      { kind: "update-wait-overdue" },
    ];
    for (const context of contexts) {
      expect(faultWakeReason(context)).toBe(FAULT_REASON);
    }
  });

  it("matches only the exact update-wait-overdue kind, not a longer or differently-cased name", () => {
    expect(faultWakeReason({ fault: { kind: "update-wait-overdue-again" } })).toBe(FAULT_REASON);
    expect(faultWakeReason({ fault: { kind: "UPDATE-WAIT-OVERDUE" } })).toBe(FAULT_REASON);
  });
});
