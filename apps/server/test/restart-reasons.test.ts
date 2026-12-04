// BOS-3468 row 182: RESTART_REASONS is the fixed list of reasons a runner restart can have. The first
// three are the ones Boss Man records itself before it asks for a restart (RestartIntent); the last two
// are what the runner reports in hello, and "unknown" is the fallback. The database reads beside it in
// runner-restarts.ts are not touched here.
import { describe, expect, it } from "vitest";
import { RESTART_REASONS, type RestartIntent, type RestartReason } from "../src/services/runner-restarts.js";

describe("RESTART_REASONS", () => {
  it("lists the six restart reasons in order (row 182)", () => {
    expect(RESTART_REASONS).toEqual([
      "update",
      "setting change",
      "owner restart",
      "host",
      "crash or out of memory",
      "unknown",
    ]);
  });

  it("keeps the three Boss Man intents first, in order", () => {
    const intents: RestartIntent[] = ["update", "setting change", "owner restart"];
    expect(RESTART_REASONS.slice(0, 3)).toEqual(intents);
  });

  it("has no duplicates and no blank entries", () => {
    expect(RESTART_REASONS.length).toBe(6);
    expect(new Set(RESTART_REASONS).size).toBe(RESTART_REASONS.length);
    for (const reason of RESTART_REASONS) expect(reason.trim()).not.toBe("");
  });

  it("types every entry as a RestartReason", () => {
    const reasons = [...RESTART_REASONS] as RestartReason[];
    expect(reasons.every((reason) => RESTART_REASONS.includes(reason))).toBe(true);
  });
});
