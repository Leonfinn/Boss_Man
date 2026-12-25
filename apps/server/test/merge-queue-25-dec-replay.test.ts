// BOS-4792 under the BOS-3955 replay rule: the 24 hours of 24-25 Dec (fixtures/merge-line-24-25-dec.ts) replayed through the
// check queue at 1, 3 and 5 slots. The incident itself is replayed through the real merge landing code in
// merge-train-landing.test.ts.
import { afterAll, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { DEC25_CHECK_JOBS, DEC25_INCIDENT, DEC25_LINE } from "./fixtures/merge-line-24-25-dec.js";
import { replayCheckQueue } from "./helpers/check-queue-replay.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

describe("25 Dec fixture: the merge that did not compile and was checked twice", () => {
  it("records the two checks of the same code, and the three checks stacked behind it", () => {
    const merges = (who: string) => DEC25_CHECK_JOBS.filter((j) => j.who === who && j.kind === "merge");
    const [first, second, ...more] = merges(DEC25_INCIDENT.uncompiled).filter((j) => j.queued >= DEC25_LINE[0]!.at && j.outcome === "failed");
    expect([more.length, second!.tree]).toEqual([0, first!.tree]);
    expect(DEC25_LINE.filter((r) => r.who === DEC25_INCIDENT.uncompiled).map((r) => r.event)).toContain("rerun");
    for (const who of DEC25_INCIDENT.behind) expect(DEC25_LINE.some((r) => r.who === who && r.event === "restacked")).toBe(true);
  });

  for (const slots of [1, 3, 5]) {
    it(`${slots} slot${slots > 1 ? "s" : ""}: every queued job starts and no merge check waits behind a later-queued pre-review check`, async () => {
      const res = await replayCheckQueue((await shared).db, DEC25_CHECK_JOBS, slots);
      expect(res.total).toBe(DEC25_CHECK_JOBS.length);
      expect(res.unstarted).toBe(0);
      expect(res.violations).toEqual([]);
      expect(res.maxWaiting).toBeGreaterThanOrEqual(5);
    }, 120_000);
  }
});
