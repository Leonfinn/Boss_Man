import { describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import {
  checkGate,
  checkPriority,
  DEFAULT_BACKGROUND_LANE_AGE_MINUTES,
  DEFAULT_MERGE_CHECK_LIMIT,
  laneWords,
  MAX_BACKGROUND_LANE_AGE_MINUTES,
  readLaneAgeMinutes,
} from "../src/services/check-gate.js";
import { eq } from "drizzle-orm";
import { settings } from "../src/db/schema.js";
import { DEPLOY_WAIT_KEY } from "../src/services/deploy-wait-hold.js";
import { MAINTENANCE_KEY } from "../src/services/maintenance.js";

const tick = () => new Promise((r) => setTimeout(r, 20));

async function gateWith() {
  const { db, close } = await openPglite();
  return { gate: checkGate(db), close, db };
}

describe("check gate", () => {
  it("parks new checks while a server update waits for a quiet machine (BOS-420); running ones finish", async () => {
    const { gate, close, db } = await gateWith();
    const order: string[] = [];
    const release: Record<string, () => void> = {};
    const job = (name: string) => gate.run(1, false, () => new Promise<void>((resolve) => { order.push(name); release[name] = resolve; }));
    const a = job("a");
    await tick();
    expect(order).toEqual(["a"]);
    await db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase: "waiting", approvedAt: new Date().toISOString() } });
    const b = job("b");
    await tick();
    expect(order).toEqual(["a"]); // a free slot, but held
    expect(gate.state()).toEqual({ running: 1, waiting: 1 });
    release.a!();
    await a;
    await tick();
    expect(order).toEqual(["a"]);
    await db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
    await gate.pump(); // the wait's end pumps; otherwise the 30 s retry does
    await tick();
    expect(order).toEqual(["a", "b"]);
    release.b!();
    await b;
    await close();
  });

  it("parks new checks while a runner update drains, as the check dispatcher does (BOS-1503, gap found on BOS-2861)", async () => {
    const { gate, close, db } = await gateWith();
    const order: string[] = [];
    const release: Record<string, () => void> = {};
    const job = (name: string) => gate.run(1, false, () => new Promise<void>((resolve) => { order.push(name); release[name] = resolve; }));
    const now = Date.now();
    await db.insert(settings).values({ key: MAINTENANCE_KEY, value: { reason: "runner image update", kind: "update", since: new Date(now).toISOString(), deadline: new Date(now + 30 * 60_000).toISOString(), minutes: 30 } });
    const a = job("a");
    await tick();
    expect(order).toEqual([]); // a free slot, but the runner is about to be swapped
    expect(gate.state()).toEqual({ running: 0, waiting: 1 });
    await db.delete(settings).where(eq(settings.key, MAINTENANCE_KEY));
    await gate.pump();
    await tick();
    expect(order).toEqual(["a"]);
    release.a!();
    await a;
    await close();
  });

  it("a soft hold older than 3 hours parks nothing", async () => {
    const { gate, close, db } = await gateWith();
    await db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase: "waiting", approvedAt: new Date(Date.now() - 4 * 3600_000).toISOString() } });
    await gate.run(1, false, async () => "ran");
    await close();
  });

  it("defaults to two at once and queues the rest in order", async () => {
    const { gate, close } = await gateWith();
    expect(await gate.limit()).toBe(DEFAULT_MERGE_CHECK_LIMIT);
    const order: string[] = [];
    const release: Record<string, () => void> = {};
    const job = (name: string, priority = 1, alone = false) =>
      gate.run(priority, alone, () => new Promise<void>((resolve) => { order.push(name); release[name] = resolve; }));
    const all = [job("a"), job("b"), job("c"), job("d")];
    await tick();
    expect(order).toEqual(["a", "b"]);
    release.a!();
    await tick();
    expect(order).toEqual(["a", "b", "c"]);
    release.b!();
    await tick();
    release.c!();
    release.d!();
    await Promise.all(all);
    await close();
  });

  it("lets urgent and arch-fix tickets jump the queue, and a final retry run alone", async () => {
    const { gate, close } = await gateWith();
    await gate.setLimit(1);
    const order: string[] = [];
    const release: Record<string, () => void> = {};
    const job = (name: string, priority: number, alone = false) =>
      gate.run(priority, alone, () => new Promise<void>((resolve) => { order.push(name); release[name] = resolve; }));
    const all = [job("first", 1)];
    await tick();
    all.push(job("normal", 1), job("urgent", checkPriority({ urgent: true })));
    await tick();
    release.first!();
    await tick();
    expect(order).toEqual(["first", "urgent"]);
    release.urgent!();
    await tick();
    release.normal!();
    await Promise.all(all);
    // BOS-3569 rule E: a title is no priority anyone can claim; "Arch fix" with nothing else is an ordinary ticket.
    expect(checkPriority({ title: "Arch fix 7: one check" })).toBe(1);
    expect(checkPriority({ title: "arch fix: the gate", background: true })).toBe(2);
    expect(checkPriority({ title: "Add a button" })).toBe(1);
    expect(checkPriority({ title: "Add a button", fixesMergeCheck: true })).toBe(0);
    expect(checkPriority({ title: "Add a button", fixesMergeCheck: false })).toBe(1);

    await gate.setLimit(2);
    order.length = 0;
    const more = [job("x", 1), job("alone", 1, true), job("y", 1)];
    await tick();
    expect(order).toEqual(["x"]);
    release.x!();
    await tick();
    expect(order).toEqual(["x", "alone"]);
    release.alone!();
    await tick();
    release.y!();
    await Promise.all(more);
    await close();
  });
});

describe("background work wording (BOS-3642)", () => {
  it("a waiting background check's line starts \"background work\" and never says \"lane\", in each of its three wordings", () => {
    const never = laneWords(2, 0, 0); // the wait is switched off: newer ordinary work always goes first
    const counting = laneWords(2, 80 * 60_000, 120 * 60_000); // 40 minutes of the 2 hours are left
    const aged = laneWords(2, 130 * 60_000, 120 * 60_000); // waited past the limit
    expect(never).toBe("background work: newer ordinary work goes first");
    expect(counting).toBe("background work: newer ordinary work goes first for up to 40 min more");
    expect(aged).toBe("background work, waited over 2 h, so now in line by when it joined");
    for (const line of [never, counting, aged]) {
      expect(line).toMatch(/^background work/);
      expect(line).not.toMatch(/lane/i);
    }
  });
});

describe("background lane age setting (BOS-1803)", () => {
  it("reads a whole number of minutes inside the allowed range", () => {
    expect(readLaneAgeMinutes(60)).toBe(60);
    expect(readLaneAgeMinutes("90")).toBe(90);
  });

  it("accepts both ends of the range", () => {
    expect(readLaneAgeMinutes(0)).toBe(0);
    expect(readLaneAgeMinutes(MAX_BACKGROUND_LANE_AGE_MINUTES)).toBe(MAX_BACKGROUND_LANE_AGE_MINUTES);
  });

  it("falls back to the default for a missing or blank value", () => {
    expect(readLaneAgeMinutes(null)).toBe(DEFAULT_BACKGROUND_LANE_AGE_MINUTES);
    expect(readLaneAgeMinutes(undefined)).toBe(DEFAULT_BACKGROUND_LANE_AGE_MINUTES);
    expect(readLaneAgeMinutes("")).toBe(DEFAULT_BACKGROUND_LANE_AGE_MINUTES);
  });

  it("falls back to the default for a negative, too-large, fractional or non-numeric value", () => {
    expect(readLaneAgeMinutes(-1)).toBe(DEFAULT_BACKGROUND_LANE_AGE_MINUTES);
    expect(readLaneAgeMinutes(MAX_BACKGROUND_LANE_AGE_MINUTES + 1)).toBe(DEFAULT_BACKGROUND_LANE_AGE_MINUTES);
    expect(readLaneAgeMinutes(1.5)).toBe(DEFAULT_BACKGROUND_LANE_AGE_MINUTES);
    expect(readLaneAgeMinutes("abc")).toBe(DEFAULT_BACKGROUND_LANE_AGE_MINUTES);
    expect(readLaneAgeMinutes(Number.NaN)).toBe(DEFAULT_BACKGROUND_LANE_AGE_MINUTES);
  });
});
