// BOS-3955: the committed 21 Dec fixture (test/fixtures/merge-line-21-dec.ts, exported from merge_line_records, ids as
// letters, no names or host details) replayed through the check queue at 1, 3 and 5 slots. BOS-4520's failure decision is
// replayed through the real merge-train landing code in merge-train-landing.test.ts at 1, 3 and 5 seats.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { resetTrains } from "../src/services/merge-train.js";
import { DEC21_CHECK_JOBS, DEC21_INCIDENT, DEC21_LINE } from "./fixtures/merge-line-21-dec.js";
import { replayCheckQueue } from "./helpers/check-queue-replay.js";

const shared = openPglite();
afterAll(async () => (await shared).close());
beforeEach(() => resetTrains());

describe("21 Dec fixture: the 18:02 incident and its old timings", () => {
  it("reproduces the old wait: head failed 18:02:31, re-ran queued 18:41:27 and failed 18:44:30, stacked restarted 18:44:31-38", () => {
    // test-clock-ok: these times only read rows out of the recorded 21 Dec fixture; they are never compared with the clock.
    expect(DEC21_LINE.length).toBe(98);
    expect(DEC21_CHECK_JOBS.length).toBe(21);
    expect(DEC21_INCIDENT.stacked).toHaveLength(3);
    expect(DEC21_INCIDENT.ahead).toHaveLength(1);
    expect(DEC21_INCIDENT.ahead[0]).not.toBe(DEC21_INCIDENT.head);
    expect(DEC21_INCIDENT.aheadPassedAt).toEqual(["2026-12-21T18:41:23.146Z"]);
    expect(DEC21_INCIDENT.slots).toBe(5);
    expect(DEC21_INCIDENT.firstFailureAt).toBe("2026-12-21T18:02:31.727Z");
    expect(DEC21_INCIDENT.headRerunQueuedAt).toBe("2026-12-21T18:41:27.572Z");
    expect(DEC21_INCIDENT.headLeftAt).toBe("2026-12-21T18:44:30.916Z");
    expect(DEC21_INCIDENT.headRerunRowAt).toBe("2026-12-21T18:44:30.803Z");
    expect(DEC21_INCIDENT.restackedAt.every((at) => at > DEC21_INCIDENT.headLeftAt && at < "2026-12-21T18:44:39Z")).toBe(true);
    const waited = Date.parse(DEC21_INCIDENT.restackedAt[0]!) - Date.parse(DEC21_INCIDENT.firstFailureAt);
    expect(waited).toBeGreaterThan(40 * 60_000);
    // The head's check job ran from 17:58:22 to 18:02:31, then was queued again at 18:41:27: the one re-run the fix skips.
    const headJobs = DEC21_CHECK_JOBS.filter((j) => j.who === DEC21_INCIDENT.head && j.kind === "merge");
    expect(headJobs.map((j) => [j.queued, j.outcome])).toEqual([
      ["2026-12-21T17:30:34.960Z", "failed"],
      ["2026-12-21T18:41:27.566Z", "failed"],
    ]);
  });
});

describe("21 Dec check queue replay (BOS-3955)", () => {
  for (const slots of [1, 3, 5]) {
    it(`${slots} slot${slots > 1 ? "s" : ""}: every queued job starts and no merge check waits behind a later-queued pre-review check`, async () => {
      const res = await replayCheckQueue((await shared).db, DEC21_CHECK_JOBS, slots);
      expect(res.total).toBe(DEC21_CHECK_JOBS.length);
      // Every job the queue kept (not cancelled as superseded) must have started: none is stranded in the queue.
      expect(res.nonCancelled).toBeGreaterThan(15);
      expect(res.unstarted).toBe(0);
      expect(res.violations).toEqual([]);
      expect(res.maxWaiting).toBeGreaterThan(0);
    }, 30_000);
  }
});
