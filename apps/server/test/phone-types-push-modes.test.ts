import { describe, expect, it } from "vitest";
import {
  PHONE_PUSH_MODES,
  PHONE_TYPES,
  ROUTINE_PRIORITY,
  URGENT_PRIORITY,
} from "../src/services/notifications.js";

// The phone lists drive the devices form's options (BOS-3328, row 159 of the BOS-3309 sweep).
// Pinned here so a rename, reorder or dropped value is a deliberate change, not a silent one.
describe("notifications phone settings", () => {
  it("pins the phone types the owner can pick", () => {
    expect(PHONE_TYPES).toEqual(["android", "iphone", "both"]);
    expect(new Set(PHONE_TYPES).size).toBe(PHONE_TYPES.length);
  });

  it("pins the push modes the owner can pick", () => {
    expect(PHONE_PUSH_MODES).toEqual(["urgent", "all"]);
    expect(new Set(PHONE_PUSH_MODES).size).toBe(PHONE_PUSH_MODES.length);
  });

  it("keeps urgent pushes above routine ones on the ntfy priority scale", () => {
    expect(URGENT_PRIORITY).toBe(5);
    expect(ROUTINE_PRIORITY).toBe(3);
    expect(URGENT_PRIORITY).toBeGreaterThan(ROUTINE_PRIORITY);
  });
});
