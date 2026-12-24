// BOS-4360 / BOS-3955: the rule "a merge whose check has just passed holds a runner swap" run over 24 hours of the live merge
// queue (16-17 Dec 2026, fixtures/merge-line-16-17-dec.ts), through countedLandings, the one list the drain, the banner and
// server_status read. The records say when a check passed and when its merge landed, not when the push call began, so the
// replay knows no push: what it counts is what the new rule adds to BOS-2479's "only a push counts", which counts none of it.
import { describe, expect, it } from "vitest";
import { countedLandings } from "../src/services/merge-status.js";
import { landingsThatCount, PASS_TO_PUSH_MS } from "../src/services/update-waits.js";
import type { LandingStatus } from "../src/services/review-common.js";
import type { ReviewCtx } from "../src/services/review-ctx.js";
import { DEC17_INCIDENT, DEC17_LINE } from "./fixtures/merge-line-16-17-dec.js";

/** Which landings would hold a swap asked for at `now` (ms from the window's start), from the records up to then. */
async function heldAt(now: number) {
  const running = new Map<string, LandingStatus>();
  const passes = new Map<string, number>();
  for (const r of DEC17_LINE) {
    if (r.at > now) break;
    // A landing runs from its first record to its landing, its failure or its exit. A restack drops the pass with the old tree.
    if (r.event === "merged" || r.event === "attempt_failed" || r.event === "left") running.delete(r.who);
    else running.set(r.who, { state: "running", startedAt: "", command: null, startedBy: "Boss Man" });
    if (r.event === "passed") passes.set(r.who, r.at);
    else passes.delete(r.who);
  }
  const rows = [...passes].map(([ticketId, at]) => ({ ticketId, endedAt: new Date(at) }));
  const ctx = {
    db: { select: () => ({ from: () => ({ where: async () => rows }) }) } as unknown as ReviewCtx["db"],
    landings: running,
    pushing: new Map<string, number>(),
    landingStale: async () => false,
  };
  return { running: [...running.keys()], counted: await countedLandings(ctx, now) };
}

const passes = DEC17_LINE.filter((r) => r.event === "passed");
/** What came next for that ticket after its pass, if anything. */
const next = (p: { at: number; who: string }) => DEC17_LINE.find((r) => r.who === p.who && r.at > p.at);

describe("24 hours of the live merge queue, 16-17 Dec (BOS-4360)", () => {
  it("the incident: at the moment the recreate came, the old rule saw no merge to wait for and the new one sees the merge that was cut off", async () => {
    const { running, counted } = await heldAt(DEC17_INCIDENT.lostAt - 1);
    expect(running).toContain(DEC17_INCIDENT.who);
    expect(landingsThatCount(running, { pushingSince: () => undefined, now: DEC17_INCIDENT.lostAt })).toEqual([]);
    expect(counted).toContainEqual({ id: DEC17_INCIDENT.who, kind: "passed", since: DEC17_INCIDENT.passedAt, endsAt: DEC17_INCIDENT.passedAt + PASS_TO_PUSH_MS });
    // The runner's loss cost the merges behind it their place in the build: four were built again.
    expect(DEC17_LINE.filter((r) => r.event === "restacked" && r.at >= DEC17_INCIDENT.lostAt && r.at < DEC17_INCIDENT.lostAt + 10_000)).toHaveLength(4);
  });

  it("every pass of the day holds a swap from the pass until it lands, and never for longer than PASS_TO_PUSH_MS", async () => {
    expect(passes.length).toBeGreaterThan(60);
    let landedInTime = 0;
    for (const p of passes) {
      const n = next(p);
      const end = Math.min(n?.at ?? Infinity, p.at + PASS_TO_PUSH_MS);
      if (n?.event === "merged" && n.at === end) landedInTime++;
      const has = async (at: number) => (await heldAt(at)).counted.some((c) => c.id === p.who);
      expect(await has(p.at), `${p.who} at its pass`).toBe(true);
      expect(await has(end - 1), `${p.who} until it lands or 5 minutes`).toBe(true);
      if (n?.event !== "passed") expect(await has(end), `${p.who} after that`).toBe(false);
    }
    // 45 of 65 landed inside the time. The rest waited behind another merge (up to 110 minutes), were built again or left: those
    // must not hold the swap that long (BOS-2479). One cut off later is picked up again on its pass (merge-runner-lost-on-push).
    expect([landedInTime, passes.length]).toEqual([45, 65]);
  });

  it("a recreate asked for at any time of the day would have waited 5 minutes at most for passes it already had", async () => {
    // Once a hold is on no new check starts, so only passes from before it, and checks already running, can hold it.
    let longest = 0;
    for (const r of DEC17_LINE) {
      const { counted } = await heldAt(r.at);
      if (counted.length) longest = Math.max(longest, Math.max(...counted.map((c) => c.endsAt)) - r.at);
    }
    expect(longest).toBe(PASS_TO_PUSH_MS);
  });
});
