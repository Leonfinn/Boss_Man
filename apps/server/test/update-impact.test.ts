// BOS-3729: the price of frequent updates, per UTC day, from records Boss Man already keeps. It reads server
// takeovers and restarted merge attempts from the merge line and update holds from update_holds, and keeps at most
// 30 daily entries per company. All rows here are made up; no real clocks or hosts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { activity, companies, projects, settings, tickets, updateHolds } from "../src/db/schema.js";
import { eq } from "drizzle-orm";
import { CAP_RELEASED_EVENT, heldMinutesOnDay, REFRESH_EVERY_MS, UPDATE_IMPACT_KEEP_DAYS, UPDATE_IMPACT_KEY, UPDATE_IMPACT_RULE_VERSION, updateImpactService } from "../src/services/update-impact.js";
import { serverStatusService } from "../src/services/server-status.js";

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
let companyId: string;
let projectId: string;

beforeEach(async () => {
  ({ db, close } = await openPglite());
  const [c] = await db.insert(companies).values({ name: "Co" }).returning();
  companyId = c!.id;
  const [p] = await db.insert(projects).values({ companyId, name: "Project" }).returning();
  projectId = p!.id;
});
afterEach(async () => {
  await close();
});

async function ticket(title = "Ticket"): Promise<string> {
  const [t] = await db.insert(tickets).values({ companyId, projectId, title }).returning();
  return t!.id;
}

/** One merge-line row: a takeover (a server took charge) or a ticket event. */
async function line(at: string, event: string, opts: { ticketId?: string; by?: string; passed?: boolean | null; jobId?: string; reused?: boolean } = {}) {
  const detail: Record<string, unknown> = { event };
  if (event === "takeover") Object.assign(detail, { by: opts.by ?? "deploy", commit: null });
  else if (opts.by !== undefined) detail.by = opts.by;
  if (opts.passed !== undefined) detail.passed = opts.passed;
  if (opts.jobId !== undefined) detail.jobId = opts.jobId;
  if (opts.reused) detail.reused = true;
  await db.insert(activity).values({ companyId, ticketId: opts.ticketId ?? null, at: new Date(at), kind: "merge_line", summary: `${event} row`, detail });
}

/** One update hold row; an update hold (kind "update") is what holds new run starts for an update. */
async function hold(start: string, end: string | null, kind = "update", extra: { reason?: string; events?: { at: string; text: string }[] } = {}) {
  await db.insert(updateHolds).values({ startedAt: new Date(start), endedAt: end ? new Date(end) : null, kind, reason: extra.reason ?? "test", events: extra.events ?? [] });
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
    // 4 Dec: two server takeovers, one merge check restarted by the first switch, two overlapping update holds (60m together).
    const a = await ticket("Restarted on 4 Dec");
    await line("2026-12-04T07:50:00Z", "check_started", { ticketId: a });
    await line("2026-12-04T08:00:00Z", "takeover");
    await line("2026-12-04T08:05:00Z", "check_queued", { ticketId: a });
    await line("2026-12-04T12:00:00Z", "takeover");
    await hold("2026-12-04T10:00:00Z", "2026-12-04T10:40:00Z");
    await hold("2026-12-04T10:20:00Z", "2026-12-04T11:00:00Z");
    // A standalone owner wrap-up keeps starts out too, but it is not the price of an update, so it is left out.
    await hold("2026-12-04T10:05:00Z", "2026-12-04T12:00:00Z", "wrapup", {
      reason: "asking agents to wrap up",
      events: [{ at: "2026-12-04T10:05:00Z", text: "Wrap-up tied to: nothing (no update was waiting)" }],
    });
    // An ordinary merge attempt (not interrupted by a switch) is not counted.
    const ordinary = await ticket("Ordinary merge");
    await line("2026-12-04T09:30:00Z", "attempt", { ticketId: ordinary, by: "Rex - Code Reviewer" });
    await line("2026-12-04T09:31:00Z", "check_started", { ticketId: ordinary });
    await line("2026-12-04T09:45:00Z", "check_ended", { ticketId: ordinary, passed: true });
    // 5 Dec: one takeover, two restarted merges, one update hold spilling 30 minutes into 6 Dec.
    const b = await ticket("Restarted on 5 Dec (1)");
    const c = await ticket("Restarted on 5 Dec (2)");
    await line("2026-12-05T07:40:00Z", "check_started", { ticketId: b });
    await line("2026-12-05T07:45:00Z", "check_started", { ticketId: c });
    await line("2026-12-05T08:00:00Z", "takeover");
    await line("2026-12-05T08:10:00Z", "check_started", { ticketId: b });
    await line("2026-12-05T08:15:00Z", "check_started", { ticketId: c });
    await hold("2026-12-05T23:30:00Z", "2026-12-06T00:30:00Z");

    const days = await svc().sourceDays(companyId, "2026-12-04", "2026-12-06");
    expect(days.find((d) => d.day === "2026-12-04")).toMatchObject({ serverUpdates: 2, runnerUpdates: 2, heldMinutes: 60, restartedMerges: 1 });
    expect(days.find((d) => d.day === "2026-12-05")).toMatchObject({ serverUpdates: 1, runnerUpdates: 1, heldMinutes: 30, restartedMerges: 2 });
    expect(days.find((d) => d.day === "2026-12-06")).toMatchObject({ serverUpdates: 0, runnerUpdates: 0, heldMinutes: 30, restartedMerges: 0 });
  });

  it("does not count an approved merge only waiting for a place in the merge queue at the switch", async () => {
    const t = await ticket("Waiting in the queue");
    await line("2026-12-25T20:30:00Z", "approved", { ticketId: t, by: "Rex - Code Reviewer" });
    await line("2026-12-25T20:30:01Z", "attempt", { ticketId: t, by: "Rex - Code Reviewer" });
    await line("2026-12-25T20:30:02Z", "hold_started", { ticketId: t });
    await line("2026-12-25T20:59:56Z", "takeover");
    // The resume pass starts it again, even though it had no check running.
    await line("2026-12-25T21:00:30Z", "attempt", { ticketId: t, by: "Boss Man (the server restarted during this merge; starting it again)" });
    await line("2026-12-25T21:00:31Z", "hold_started", { ticketId: t });
    const days = await svc().sourceDays(companyId, "2026-12-25", "2026-12-25");
    expect(days[0]).toMatchObject({ serverUpdates: 1, restartedMerges: 0 });
  });

  it("counts once a merge whose check was running at the switch and had to be run again", async () => {
    const t = await ticket("Mid-check at switch");
    await line("2026-12-25T19:57:29Z", "check_started", { ticketId: t, jobId: "job-old" });
    await line("2026-12-25T20:59:56Z", "takeover");
    await line("2026-12-25T21:03:05Z", "check_queued", { ticketId: t, jobId: "job-new" });
    await line("2026-12-25T21:03:06Z", "check_started", { ticketId: t, jobId: "job-new" });
    await line("2026-12-25T21:04:00Z", "check_ended", { ticketId: t, passed: null, jobId: "job-new" });
    await line("2026-12-25T21:05:00Z", "check_queued", { ticketId: t, jobId: "job-new2" });
    await line("2026-12-25T21:05:01Z", "check_started", { ticketId: t, jobId: "job-new2" });
    // A merge whose running check carried on (same job, reused: true, then finished with a result) is not counted.
    const carried = await ticket("Carried on");
    await line("2026-12-25T20:50:00Z", "check_started", { ticketId: carried, jobId: "job-carry" });
    await line("2026-12-25T21:00:30Z", "check_queued", { ticketId: carried, jobId: "job-carry", reused: true });
    await line("2026-12-25T21:00:31Z", "check_started", { ticketId: carried, jobId: "job-carry" });
    await line("2026-12-25T21:10:00Z", "check_ended", { ticketId: carried, passed: true, jobId: "job-carry" });
    const days = await svc().sourceDays(companyId, "2026-12-25", "2026-12-25");
    expect(days[0]).toMatchObject({ serverUpdates: 1, restartedMerges: 1 });
  });

  it("does not count a re-run that ended with no verdict before a later switch", async () => {
    const t = await ticket("Ended rerun, later retry");
    await line("2026-12-25T08:00:00Z", "check_started", { ticketId: t, jobId: "job-1" });
    await line("2026-12-25T08:30:00Z", "check_ended", { ticketId: t, passed: false, jobId: "job-1" });
    // `rerun` is written after the re-run ended; passed null means it ended without a verdict.
    await line("2026-12-25T09:00:00Z", "rerun", { ticketId: t, passed: null });
    await line("2026-12-25T20:59:56Z", "takeover");
    // An ordinary retry much later, with a different job.
    await line("2026-12-25T22:00:00Z", "check_queued", { ticketId: t, jobId: "job-2" });
    await line("2026-12-25T22:00:01Z", "check_started", { ticketId: t, jobId: "job-2" });
    const days = await svc().sourceDays(companyId, "2026-12-25", "2026-12-25");
    expect(days[0]).toMatchObject({ serverUpdates: 1, restartedMerges: 0 });
  });

  it("does not count a carried-on check when a null rerun is written after the takeover", async () => {
    const t = await ticket("Carried on with rerun row");
    await line("2026-12-25T20:50:00Z", "check_started", { ticketId: t, jobId: "job-carry" });
    await line("2026-12-25T20:59:56Z", "takeover");
    await line("2026-12-25T21:00:30Z", "check_queued", { ticketId: t, jobId: "job-carry", reused: true });
    await line("2026-12-25T21:00:31Z", "rerun", { ticketId: t, passed: null });
    await line("2026-12-25T21:00:32Z", "check_started", { ticketId: t, jobId: "job-carry" });
    await line("2026-12-25T21:10:00Z", "check_ended", { ticketId: t, passed: true, jobId: "job-carry" });
    const days = await svc().sourceDays(companyId, "2026-12-25", "2026-12-25");
    expect(days[0]).toMatchObject({ serverUpdates: 1, restartedMerges: 0 });
  });

  it("counts a check carried through one switch that is lost at a second switch (backdated start)", async () => {
    const t = await ticket("Carried then lost at second switch");
    await line("2026-12-25T09:51:00Z", "check_started", { ticketId: t, jobId: "job-a" });
    await line("2026-12-25T10:00:00Z", "takeover");
    // The new server adopts the running job: check_queued (reused, dated now) and a check_started dated at the job's original start.
    await line("2026-12-25T10:00:30Z", "check_queued", { ticketId: t, jobId: "job-a", reused: true });
    await line("2026-12-25T09:51:00Z", "check_started", { ticketId: t, jobId: "job-a" });
    await line("2026-12-25T10:20:00Z", "takeover");
    await line("2026-12-25T10:22:00Z", "check_queued", { ticketId: t, jobId: "job-b" });
    await line("2026-12-25T10:22:01Z", "check_started", { ticketId: t, jobId: "job-b" });
    const days = await svc().sourceDays(companyId, "2026-12-25", "2026-12-25");
    expect(days[0]).toMatchObject({ serverUpdates: 2, restartedMerges: 1 });
  });

  it("does not count a check that carried on through a switch and stopped later for an ordinary restack", async () => {
    const t = await ticket("Carried on then restacked");
    await line("2026-12-25T20:50:00Z", "check_started", { ticketId: t, jobId: "job-a" });
    await line("2026-12-25T20:59:56Z", "takeover");
    await line("2026-12-25T21:00:30Z", "check_queued", { ticketId: t, jobId: "job-a", reused: true });
    await line("2026-12-25T21:00:31Z", "check_started", { ticketId: t, jobId: "job-a" });
    await line("2026-12-25T21:40:00Z", "check_ended", { ticketId: t, passed: null, jobId: "job-a" });
    await line("2026-12-25T21:45:00Z", "check_queued", { ticketId: t, jobId: "job-b" });
    await line("2026-12-25T21:45:01Z", "check_started", { ticketId: t, jobId: "job-b" });
    const days = await svc().sourceDays(companyId, "2026-12-25", "2026-12-25");
    expect(days[0]).toMatchObject({ serverUpdates: 1, restartedMerges: 0 });
  });

  it("recounts days stored under the old rule instead of comparing them with new days", async () => {
    await line("2026-12-25T20:59:56Z", "takeover");
    const t = await ticket("Mid-check at switch");
    await line("2026-12-25T19:57:29Z", "check_started", { ticketId: t });
    await line("2026-12-25T21:03:05Z", "check_queued", { ticketId: t });
    const oldDay = {
      day: "2026-12-25",
      serverUpdates: 1,
      runnerUpdates: 0,
      heldMinutes: 0,
      restartedMerges: 29,
    };
    const now25 = new Date("2026-12-25T23:00:00Z");
    // Stored just now (so not stale by time), with no rule version: it was counted the old way.
    await db.insert(settings).values({
      key: `${UPDATE_IMPACT_KEY}${companyId}`,
      value: { refreshedAt: now25.toISOString(), days: [oldDay] },
    });

    const days = await updateImpactService(db, () => now25).recent(companyId);
    const got = days.find((d) => d.day === "2026-12-25");
    expect(got).toMatchObject({ serverUpdates: 1, restartedMerges: 1 });
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, `${UPDATE_IMPACT_KEY}${companyId}`));
    expect(row!.value).toMatchObject({ ruleVersion: UPDATE_IMPACT_RULE_VERSION });
  });

  it("counts building holds and wrap-up holds tied to an update, without double counting a taken-over wrap-up", async () => {
    // A failed build: blocks starts for 45 minutes, its row stays "building", and no runner update follows.
    await hold("2026-12-04T08:00:00Z", "2026-12-04T08:45:00Z", "building", { reason: "building the new runner image" });
    // The owner's standalone wrap-up: left out.
    await hold("2026-12-04T09:00:00Z", "2026-12-04T09:30:00Z", "wrapup", {
      reason: "asking agents to wrap up",
      events: [{ at: "2026-12-04T09:00:00Z", text: "Wrap-up tied to: nothing (no update was waiting)" }],
    });
    // A wrap-up tied to a server update: counted as held time, not as a runner update.
    await hold("2026-12-04T10:00:00Z", "2026-12-04T10:20:00Z", "wrapup", {
      reason: "asking agents to wrap up for the server update",
      events: [{ at: "2026-12-04T10:00:00Z", text: "Wrap-up tied to: the server update (approved)" }],
    });
    // Boss Man's own wrap-up for a runner update, taken over at 11:10: the wrap-up row closes and the update row
    // opens at that same minute, so the two count 10 + 20 = 30 minutes together (no double count).
    await hold("2026-12-04T11:00:00Z", "2026-12-04T11:10:00Z", "wrapup", {
      reason: "Boss Man is wrapping up for the runner update",
      events: [{ at: "2026-12-04T11:00:00Z", text: "Wrap-up tied to: the runner update (queued)" }],
    });
    await hold("2026-12-04T11:10:00Z", "2026-12-04T11:30:00Z", "update", { reason: "runner update" });
    // A settings-change hold is left out: it is not the price of an update.
    await hold("2026-12-04T13:00:00Z", "2026-12-04T13:30:00Z", "settings", { reason: "setting change" });
    // BOS-4330: so is a server update's own wait, under which new runs still start (up to its cap).
    await hold("2026-12-04T14:00:00Z", "2026-12-04T14:45:00Z", "server", { reason: "server update" });

    const days = await svc().sourceDays(companyId, "2026-12-04", "2026-12-04");
    expect(days[0]).toMatchObject({ serverUpdates: 0, runnerUpdates: 1, heldMinutes: 45 + 20 + 30, restartedMerges: 0 });
  });

  it("counts a wrap-up that started standalone and later joined a server update, from the tie time", async () => {
    await hold("2026-12-04T10:00:00Z", "2026-12-04T10:40:00Z", "wrapup", {
      reason: "asking agents to wrap up",
      events: [
        { at: "2026-12-04T10:00:00Z", text: "Wrap-up tied to: nothing (no update was waiting)" },
        { at: "2026-12-04T10:05:00Z", text: "Wrap-up tied to: the server update (approved)" },
      ],
    });
    // A wrap-up tied only to nothing is still left out.
    await hold("2026-12-04T11:00:00Z", "2026-12-04T11:30:00Z", "wrapup", {
      reason: "asking agents to wrap up",
      events: [{ at: "2026-12-04T11:00:00Z", text: "Wrap-up tied to: nothing (no update was waiting)" }],
    });
    const days = await svc().sourceDays(companyId, "2026-12-04", "2026-12-04");
    expect(days[0]).toMatchObject({ serverUpdates: 0, runnerUpdates: 0, heldMinutes: 35, restartedMerges: 0 });
  });

  it("stops counting a hold when the hard cap released new work", async () => {
    await hold("2026-12-04T10:00:00Z", "2026-12-04T12:00:00Z", "update", {
      events: [{ at: "2026-12-04T11:00:00Z", text: CAP_RELEASED_EVENT }],
    });
    const days = await svc().sourceDays(companyId, "2026-12-04", "2026-12-04");
    expect(days[0]!.heldMinutes).toBe(60);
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
