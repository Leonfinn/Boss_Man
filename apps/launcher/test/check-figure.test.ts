// BOS-4104: the launcher, the check worker and the guides used three figures for one check's memory (3, 5 and 6.9 GB). The
// launcher's image builds only its own code, so it keeps a copy of the shared figure; this fails when the copy drifts.
import { describe, expect, it } from "vitest";
import { CHECK_PEAK_MB } from "../../../packages/shared/src/check-memory.js";
import { RUNNER_BASE_BYTES, RUNNER_PER_SLOT_BYTES } from "../src/spec.js";

describe("the launcher's per-check memory (BOS-4104)", () => {
  it("is Boss Man's one shared figure for a check", () => {
    expect(RUNNER_PER_SLOT_BYTES).toBe(CHECK_PEAK_MB * 1024 ** 2);
  });

  it("keeps a runner made on the old base at 16 GB for one check, so a change of the figure alone recreates nothing", () => {
    expect(RUNNER_BASE_BYTES + RUNNER_PER_SLOT_BYTES).toBe(16 * 1024 ** 3);
  });
});
