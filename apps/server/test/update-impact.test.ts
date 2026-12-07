// BOS-3729: the price of frequent updates, per UTC day, from records Boss Man already keeps. It reads server
// takeovers and restarted merge attempts from the merge line and update holds from update_holds, and keeps at most
// 30 daily entries per company. All rows here are made up; no real clocks or hosts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { activity, companies, settings, updateHolds } from "../src/db/schema.js";
import { eq } from "drizzle-orm";
import { heldMinutesOnDay, REFRESH_EVERY_MS, RESTARTED_ATTEMPT_PREFIX, UPDATE_IMPACT_KEEP_DAYS, UPDATE_IMPACT_KEY, updateImpactService } from "../src/services/update-impact.js";
import { serverStatusService } from "../src/services/server-status.js";

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
let companyId: string;

beforeEach(async () => {
  ({ db, close } = await openPglite());
  const [c] = await db.insert(companies).values({ name: "Co" }).returning();
  companyId = c!.id;
});
afterEach(async () => {
  await close();
});

const RESTARTED = `${RESTARTED_ATTEMPT_PREFIX} during this merge; starting it again)`;

/** One merge-line row: a takeover (a server took charge) or an attempt (a merge started). */
async function line(at: string, event: "takeover" | "attempt", by?: string) {
  await db.insert(activity).values({ companyId, at: new Date(at), kind: "merge_line", summary: `${event} row`, detail: event === "takeover" ? { event, by: "deploy", commit: null } : { event, by } });
}

/** One update hold row; an update hold (kind "update") is what holds new run starts for an update. */
async function hold(start: string, end: string | null, kind = "update") {
  await db.insert(updateHolds).values({ startedAt: new Date(start), endedAt: end ? new Date(end) : null, kind, reason: "test" });
}

describe("heldMinutesOnDay", () => {
  const at = (s: string) => Date.parse(s);
  it("counts two overlapping holds once", () => {
    const day = "2026-12-04";
    expect(heldMinutesOnDay(day, [{ start: at("2026-12-04T10:00:00Z"), end: at("2026-12-04T10:40:00Z") }, { start: at("2026-12-04T10:20:00Z"), end: at("2026-12-04T11:00:00Z") }])).toBe(60);
  });
  it("takes only the part of a hold that falls inside the day", () => {
    expect(heldMinutesOnDay("2026-12-05", [{ start: at("2026-12-05T23:30:00Z"), end: at("2026-12-06T00:30:00Z") }])).toBe(30);
    expect(heldMinutesOnDay("2026-12-06", [{ start: at("2026-12-05T23:30:00Z"), end: at("2026-12-06T00:30:00Z") }])).toBe(30);
  });
  it("counts nothing for a hold outside the day", () => {
    expect(heldMinutesOnDay("2026-12-05", [{ start: at("2026-12-04T10:00:00Z"), end: at("2026-12-04T11:00:00Z") }])).toBe(0);
  });
});

describe("update impact per day (BOS-3729)", () => {
  const now = new Date("2026-12-06T12:00:00Z");
  const svc = () => updateImpactService(db, () => now);

  it("reads updates, held minutes and restarted merges back for each of two days", async () => {
    // 4 Dec: two server takeovers, one merge restarted by a switch, two overlapping update holds (60m together).
    await line("2026-12-04T08:00:00Z", "takeover");
    await line("2026-12-04T12:00:00Z", "takeover");
    await line("2026-12-04T09:00:00Z", "attempt", RESTARTED);
    await hold("2026-12-04T10:00:00Z", "2026-12-04T10:40:00Z");
    await hold("2026-12-04T10:20:00Z", "2026-12-04T11:00:00Z");
    // A wrap-up hold keeps starts out too, but it is not the price of an update, so it is left out.
    await hold("2026-12-04T10:05:00Z", "2026-12-04T12:00:00Z", "wrapup");
    // An ordinary merge attempt (not restarted by a switch) is not counted.
    await line("2026-12-04T09:30:00Z", "attempt", "Rex - Code Reviewer");
    // 5 Dec: one takeover, two restarted merges, one update hold spilling 30 minutes into 6 Dec.
    await line("2026-12-05T08:00:00Z", "takeover");
    await line("2026-12-05T09:00:00Z", "attempt", RESTARTED);
    await line("2026-12-05T10:00:00Z", "attempt", RESTARTED);
    await hold("2026-12-05T23:30:00Z", "2026-12-06T00:30:00Z");

    const days = await svc().sourceDays(companyId, "2026-12-04", "2026-12-06");
    expect(days.find((d) => d.day === "2026-12-04")).toMatchObject({ serverUpdates: 2, runnerUpdates: 2, heldMinutes: 60, restartedMerges: 1 });
    expect(days.find((d) => d.day === "2026-12-05")).toMatchObject({ serverUpdates: 1, runnerUpdates: 1, heldMinutes: 30, restartedMerges: 2 });
    expect(days.find((d) => d.day === "2026-12-06")).toMatchObject({ serverUpdates: 0, runnerUpdates: 0, heldMinutes: 30, restartedMerges: 0 });
  });

  it("shows the last 14 days oldest first, zeros where a day had nothing", async () => {
    await line("2026-12-04T08:00:00Z", "takeover");
    const days = await svc().recent(companyId);
    expect(days).toHaveLength(14);
    expect(days[0]!.day).toBe("2026-11-23");
    expect(days.at(-1)!.day).toBe("2026-12-06");
    expect(days.find((d) => d.day === "2026-12-04")!.serverUpdates).toBe(1);
    expect(days.find((d) => d.day === "2026-12-03")!.serverUpdates).toBe(0);
  });

  it("server_status carries the same last-14-days figures", async () => {
    await line("2026-12-04T08:00:00Z", "takeover");
    const svc = updateImpactService(db, () => now);
    const days = await svc.recent(companyId);
    const status = serverStatusService(db, {
      role: () => "leader",
      isConnected: () => false,
      hold: async () => null,
      errors: { recent: () => [], count: () => 0, untagged: () => 0 } as never,
      deploy: async () => ({ enabled: false, status: null, available: null, pending: false }),
      commit: "fc704d69" + "0".repeat(32),
      startedAt: new Date(0),
      updateImpact: () => svc.recent(companyId),
    });
    const got = (await status.status(companyId)) as { updateImpact: unknown };
    expect(got.updateImpact).toEqual(days);
  });

  it("keeps at most 30 daily entries per company and prunes the older ones", async () => {
    // Seed a stored record with 40 days, as if it had been kept for longer.
    const old = Array.from({ length: 40 }, (_, i) => ({
      day: `2026-${String(10 + Math.floor((i + 1) / 31)).padStart(2, "0")}-${String((i % 31) + 1).padStart(2, "0")}`,
      serverUpdates: 1,
      runnerUpdates: 0,
      heldMinutes: 0,
      restartedMerges: 0,
    }));
    await db.insert(settings).values({ key: `${UPDATE_IMPACT_KEY}${companyId}`, value: { refreshedAt: new Date(now.getTime() - REFRESH_EVERY_MS - 1).toISOString(), days: old } });

    const kept = await svc().refresh(companyId);
    expect(kept.length).toBeLessThanOrEqual(UPDATE_IMPACT_KEEP_DAYS);
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, `${UPDATE_IMPACT_KEY}${companyId}`));
    const stored = (row!.value as { days: { day: string }[] }).days;
    expect(stored.length).toBeLessThanOrEqual(UPDATE_IMPACT_KEEP_DAYS);
    // Nothing older than the 30-day window is kept.
    expect(stored.every((d) => d.day >= "2026-11-07")).toBe(true);
    expect(stored.map((d) => d.day).sort()[0]).toBe("2026-11-07");
  });
});
