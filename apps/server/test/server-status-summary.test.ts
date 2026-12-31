import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import type { BlueGreen } from "../src/services/bluegreen.js";
import { sectionPart, serverStatusService, serverStatusSummary, SUMMARY_MAX_CHARS, type ServerStatus } from "../src/services/server-status.js";
import { CAP } from "../src/mcp-common.js";
import { daysFromToday } from "./helpers/today.js";

// BOS-3678: server_status returned its whole object (~65,000 chars) in one block, too big for the CEO's chat to show.
// With no section it now returns a short summary, and one section is read at a time (and in parts) by name.
const NOW = new Date("2026-12-05T15:46:00Z");
const DAILY_AT = `${daysFromToday(-1)}T05:23:00Z`;
const DB = "2026-12-01T00:00:00.000Z";
const colour = (c: string, up: boolean, role: string | null) => ({ colour: c, up, role, commit: up ? "abc" : null, startedAt: null });
const bg = (green: ReturnType<typeof colour>): BlueGreen => ({ enabled: true, self: "blue", colours: [colour("blue", true, "leader"), green] });

let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

/** A real status from the service, with the merge-line readers wired as app.ts wires them, so the summary is measured on real shapes. */
async function realStatus() {
  const opened = await openPglite();
  close = opened.close;
  const train = [{
    projectId: randomUUID(), project: "Development", seats: 2,
    seated: ["BOS-12", "BOS-14"],
    seatDetails: [
      { ticket: "BOS-12", phase: "waiting for GitHub CI since 14:05 UTC", ciSince: "2026-12-05T14:05:00Z", ciRunning: ["tests", "lint"] },
      { ticket: "BOS-14", phase: "checking", ciSince: null, ciRunning: [] },
    ],
    waiting: ["BOS-15", "BOS-16"],
    heldAlone: [{ ticketId: randomUUID(), ticket: "BOS-20", clashWith: ["BOS-12"], files: ["apps/server/src/app.ts"], since: "2026-12-05T13:00:00Z", passed: 1, holdsLine: true }],
    emptySeatSince: null, lastLandingAt: "2026-12-05T14:30:00Z", noLandingSince: null, seeding: false, thrashSince: null,
  }];
  const svc = serverStatusService(opened.db, {
    role: () => "leader", isConnected: () => false, hold: async () => null,
    errors: { recent: () => [], count: () => 0, untagged: () => 0 } as never,
    deploy: async () => ({ enabled: true, pending: false, status: null, available: null }),
    colours: async () => bg(colour("green", true, "standby")),
    mergeTrain: async () => train,
    landingTurns: async () => [],
    runLimits: async () => ({ allCompanies: { limit: 4, running: 2, saved: 4, because: null, since: null, until: null }, company: { limit: 3, running: 1 }, background: { limit: 2, running: 1, saved: 2, because: "a server update's hold", since: "2026-12-05T15:00:00Z", until: "2026-12-05T15:50:00Z" }, mergeChecks: { paused: true } }),
    mergeChecks: async () => ({ running: 1, waitingForGithub: 2 }),
    mergeEstimates: async () => ({ summary: "Banner shows its time.", open: null, last: [] }),
    holdRecords: async () => Array.from({ length: 5 }, (_, i) => ({ startedAt: `2026-12-0${i + 1}T00:00:00Z`, kind: "server", endedAt: null, endTitle: "held", wrapUpLines: ["Wrap-up asked"] })),
    cpuReserve: async () => ({ on: true, reserved: [10, 11], runners: "0-9", threads: 12, why: "auto: 12 threads" }),
    permissions: () => ({ some: "log" }),
    syntheticUsage: async () => [{ measure: "credits", used: 10, limit: 100 }],
    dailyInstall: async () => ({ project: "Site", result: "fail", at: DAILY_AT,url: "https://github.com/example/site/actions/runs/1", headSha: "abc", failedSteps: [{ job: "live install", step: "Run the install commands from the live website, unchanged" }] }),
    claudeQuota: async () => [{ account: "a", windows: [] }],
    addons: async () => ({ ntfy: { state: "running" }, tailscale: { state: "running" }, penpot: { state: "not_set_up" } }) as never,
    hostFacts: async () => ({ facts: {} }) as never,
    memory: { status: () => ({ rssMiB: 100 }) } as never,
    stalls: () => ({ freezes: [], memory: {} }) as never,
    slowOwnerRoutes: () => ({ routes: [] }) as never,
    commit: "abcdef12", startedAt: new Date(DB), now: () => NOW,
  });
  return svc.status(randomUUID());
}

describe("server_status summary (BOS-3678)", () => {
  it("is a short JSON block, not the whole object, and fits the chat", async () => {
    const s = await realStatus();
    const summary = JSON.stringify(serverStatusSummary(s), null, 2);
    expect(summary.length).toBeLessThan(SUMMARY_MAX_CHARS);
    // It is a summary of the sections, not a copy of them: a big section's contents are not carried.
    expect(JSON.stringify(serverStatusSummary({ ...s, permissions: { lots: "z".repeat(50_000) } } as unknown as ServerStatus))).not.toContain("zzzzzz");
  });

  it("names the stack, the run's work and the merge train without copying the whole sections", async () => {
    const s = await realStatus();
    const sm = serverStatusSummary(s) as Record<string, unknown>;
    expect(sm.stack).toBe("healthy");
    expect(sm.runLimits).toMatchObject({ background: { because: "a server update's hold" } });
    expect(sm.mergeChecks).toEqual({ running: 1, waitingForGithub: 2 });
    expect(sm.mergeTrainOn).toBe(false);
    // One line per seat: who, and its phase (the merge train seats the CEO could not read before).
    const mt = sm.mergeTrain as { projects: Array<{ seated: string[] }> };
    expect(mt.projects[0]!.seated).toEqual(["BOS-12: waiting for GitHub CI since 14:05 UTC (since 2026-12-05T14:05:00Z)", "BOS-14: checking"]);
    // Open faults are counted, not dumped.
    expect(sm.faults).toMatchObject({ open: 0 });
    // Every other section is listed by name and size with how to read it, like the wiki's outline.
    const sections = sm.sections as { note: string; sizes: Record<string, string> };
    expect(sections.note).toContain('section=<name>');
    expect(sections.sizes).toHaveProperty("checks");
    expect(sections.sizes).toHaveProperty("mergeTrain");
    expect(sections.sizes.mergeTrain).toMatch(/chars$/);
    // The big blocks themselves are not in the summary.
    expect(sm).not.toHaveProperty("checks");
    expect(sm).not.toHaveProperty("wakes");
  });

  it("BOS-4139: shows the daily install test's last result in the summary itself, and says so when none has been read", async () => {
    const s = await realStatus();
    // Red: its time, the run to open for the output, and the step that failed.
    expect(serverStatusSummary(s).dailyInstall).toMatchObject({ result: "fail", at: DAILY_AT, url: "https://github.com/example/site/actions/runs/1", failedSteps: [{ job: "live install" }] });
    // Green is shown the same way; no run read yet says so in words, never an empty gap.
    expect(serverStatusSummary({ ...s, dailyInstall: { ...(s.dailyInstall as object), result: "pass", failedSteps: [] } } as unknown as ServerStatus).dailyInstall).toMatchObject({ result: "pass", failedSteps: [] });
    expect(JSON.stringify(serverStatusSummary({ ...s, dailyInstall: null } as unknown as ServerStatus).dailyInstall)).toContain("no daily install test run has been read yet");
  });

  it("stays under the size promise even with a large merge train and long sections", async () => {
    const s = await realStatus();
    // Simulate many sections holding a lot: the summary only outlines them, so it does not grow with their contents.
    const big = { ...s, checks: { jobs: Array.from({ length: 500 }, () => ({ id: crypto.randomUUID(), note: "x".repeat(200) })) } } as unknown as ServerStatus;
    expect(JSON.stringify(serverStatusSummary(big), null, 2).length).toBeLessThan(SUMMARY_MAX_CHARS);
  });
});

describe("server_status one section at a time (BOS-3678)", () => {
  it("returns one section whole by name", async () => {
    const s = await realStatus();
    const r = sectionPart(s, "runLimits");
    expect(JSON.parse(r.part)).toMatchObject({ background: { because: "a server update's hold" } });
    expect(r.nextOffset).toBeNull();
    expect(r.size).toBe(r.part.length);
    // mergeTrain comes back in full: the seats, their phases and who waits, exactly as the status holds them.
    const train = JSON.parse(sectionPart(s, "mergeTrain").part);
    expect(train[0].seated).toEqual(["BOS-12", "BOS-14"]);
    expect(train[0].seatDetails.map((d: { phase: string }) => d.phase)).toEqual(["waiting for GitHub CI since 14:05 UTC", "checking"]);
    expect(train[0].waiting).toEqual(["BOS-15", "BOS-16"]);
  });

  it("cuts a long section into parts and says how to continue, until it is read whole", async () => {
    const opened = await openPglite();
    close = opened.close;
    const big = "y".repeat(CAP + 500);
    const s = { ...(await realStatus()), claudeQuota: [{ blob: big }] } as unknown as ServerStatus;
    const first = sectionPart(s, "claudeQuota");
    expect(first.part.length).toBe(CAP);
    expect(first.nextOffset).toBe(CAP);
    const second = sectionPart(s, "claudeQuota", first.nextOffset!);
    expect(second.nextOffset).toBeNull();
    // The two parts together are the whole section: nothing is lost.
    expect(first.part + second.part).toBe(JSON.stringify((s as unknown as Record<string, unknown>).claudeQuota, null, 2));
  });

  it("lists the sections when asked for one that is a stack line or does not exist", async () => {
    const s = await realStatus();
    const missing = sectionPart(s, "nope");
    expect(missing.part).toBe("");
    expect(missing.keys).toContain("runLimits");
    expect(missing.keys).not.toContain("stack");
    expect(sectionPart(s, "stack").part).toBe("");
    // A name from the object's prototype ("constructor", "toString") is not a section: the caller gets the list, not "null".
    for (const proto of ["constructor", "toString", "hasOwnProperty"]) {
      const r = sectionPart(s, proto);
      expect(r.part).toBe("");
      expect(r.size).toBe(0);
      expect(r.keys).toContain("runLimits");
    }
  });

  it("keeps each section's full value reachable: no section's size is lost by the summary", async () => {
    const s = await realStatus();
    for (const k of sectionPart(s, "x").keys) {
      expect(sectionPart(s, k).size, k).toBe(JSON.stringify((s as unknown as Record<string, unknown>)[k], null, 2).length);
    }
  });
});
