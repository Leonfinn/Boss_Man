import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { Workspaces } from "@boss-man/runner";
import { RELEASED_SCRATCH_KEEP_MS, type DiskReport, type RunnerCommand, type RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, companies, decisions, projects, runners, runs, settings, tickets } from "../src/db/schema.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const GB = 1024 ** 3;
const DAY = 86_400_000;

async function setup(diskLimits: { releaseMerged?: boolean } = {}) {
  const { db, close } = await openPglite();
  let clock = new Date("2026-10-16T09:00:00Z");
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", diskLimits: { defaultCapBytes: 10 * GB, ...diskLimits }, now: () => clock });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true));
  const ticket = async (title: string) => (await req("POST", `/api/projects/${project.id}/tickets`, { title })).json() as { id: string };
  let seq = 0;
  const report = async (
    tickets: Array<{ ticketId: string; bytes: number }>,
    extra = 0,
    space: { freeBytes: number; totalBytes: number; holding?: boolean } = { freeBytes: 0, totalBytes: 0 },
    folders?: Extract<RunnerEvent, { type: "runner.disk" }>["folders"],
    opencodeDatabases?: Extract<RunnerEvent, { type: "runner.disk" }>["opencodeDatabases"],
    storeBytes?: number,
    scratch?: Array<{ ticketId: string; bytes: number }>,
    opencodeTotal?: { maxBytes?: number; settled?: boolean },
  ) => {
    const event: RunnerEvent = {
      type: "runner.disk",
      // An old runner sends no free-space figures at all (totalBytes 0 here is left out).
      ...(space.totalBytes > 0 ? space : {}),
      // Only a runner built with BOS-3938 sends storeBytes (and honours keepScratch).
      ...(storeBytes !== undefined ? { storeBytes } : {}),
      ...(folders ? { folders } : {}),
      ...(opencodeDatabases ? { opencodeDatabases } : {}),
      ...(opencodeTotal?.maxBytes !== undefined ? { opencodeTotalMaxBytes: opencodeTotal.maxBytes } : {}),
      ...(opencodeTotal?.settled !== undefined ? { opencodeTotalSettled: opencodeTotal.settled } : {}),
      ...(scratch ? { scratch } : {}),
      usedBytes: tickets.reduce((a, t) => a + t.bytes, 0) + extra,
      tickets: tickets.map((t) => ({ ...t, projectId: project.id })),
      repos: [{ projectId: project.id, bytes: extra }],
      removed: [],
    };
    await sendAndWait({ seq: ++seq, at: clock.toISOString(), event });
  };
  // The server handles a disk report in the background, after the ingest returns. Waiting for that very handling (not
  // for a fixed time) is what makes "nothing was released" mean the handler ran and released nothing. A handler that
  // throws fails the test here; one that was never started fails the count.
  const onReport = vi.spyOn(built.disk, "onReport");
  const ingestAndWait = async (targetRunner: typeof runnerRow, entry: { seq: number; at: string; event: RunnerEvent }) => {
    const before = onReport.mock.results.length;
    await built.runners.ingest(targetRunner!, entry);
    expect(onReport.mock.results.length, "the server handled the disk report").toBe(before + 1);
    await onReport.mock.results[before]!.value;
  };
  const sendAndWait = (entry: { seq: number; at: string; event: RunnerEvent }) => ingestAndWait(runnerRow, entry);
  // A report from a runner built with BOS-3938 (it sends storeBytes).
  const reportNew = (tickets: Array<{ ticketId: string; bytes: number }>) => report(tickets, 0, undefined, undefined, undefined, 500);
  const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
  // A report as a real runner's clean-up made it.
  const hourly = (disk: DiskReport) => sendAndWait({ seq: ++seq, at: clock.toISOString(), event: { type: "runner.disk", ...disk } });
  return { ...built, db, close, req, company, project, runnerRow: runnerRow!, sent, ticket, report, reportNew, hourly, ingestAndWait, advance };
}

describe("workspace clean-up and disk caps (R54)", () => {
  it("records disk use and releases worktrees of tickets done a week ago, or gone", async () => {
    const c = (ctx = await setup());
    const active = await c.ticket("Still going");
    const done = await c.ticket("Finished");
    await c.req("PATCH", `/api/tickets/${done.id}`, { state: "done" });
    const gone = randomUUID();

    await c.report([{ ticketId: active.id, bytes: 1000 }, { ticketId: done.id, bytes: 2000 }, { ticketId: gone, bytes: 10 }]);
    expect((await c.db.select().from(runners))[0]).toMatchObject({ diskUsedBytes: 3010 });
    // Recently done: kept a while in case it comes back. Unknown: released straight away.
    expect(c.sent).toEqual([{ type: "workspace.release", projectId: c.project.id, ticketId: gone }]);

    c.advance(8 * DAY);
    c.sent.length = 0;
    await c.report([{ ticketId: active.id, bytes: 1000 }, { ticketId: done.id, bytes: 2000 }]);
    expect(c.sent).toEqual([{ type: "workspace.release", projectId: c.project.id, ticketId: done.id }]);
  });

  // BOS-3938: a merged ticket's copy is freed once the ticket has been quiet for a while, never while a run is going on it,
  // and its scratch is kept for the watch.
  it("frees a merged ticket's copy after a quiet spell, keeping its scratch, and never one with a run going or an open one", async () => {
    const c = (ctx = await setup());
    const merged = await c.ticket("Merged and watching");
    const running = await c.ticket("Merged but a run is on it");
    const open = await c.ticket("Not merged");
    const mergedAt = new Date("2026-10-16T08:00:00Z");
    for (const t of [merged, running]) await c.db.update(tickets).set({ mergedAt, systemState: "watching", lastActivityAt: mergedAt }).where(eq(tickets.id, t.id));
    await c.db.insert(runs).values({ companyId: c.company.id, ticketId: running.id, startedAt: mergedAt });
    const all = [merged, running, open].map((t) => ({ ticketId: t.id, bytes: 1000 }));

    // One hour after the merge: too soon, nothing is freed.
    c.advance(3_600_000);
    await c.reportNew(all);
    expect(c.sent).toEqual([]);

    // Past the quiet spell: only the merged ticket with no run is freed, and its scratch is kept.
    c.advance(6 * 3_600_000);
    await c.reportNew(all);
    expect(c.sent).toEqual([{ type: "workspace.release", projectId: c.project.id, ticketId: merged.id, keepScratch: true }]);
  });

  // BOS-4774: only a watching ticket's scratch is kept when a merged copy is freed.
  it("frees a merged, quiet, done ticket's copy without keeping its scratch, and keeps a watching one's", async () => {
    const c = (ctx = await setup());
    const done = await c.ticket("Merged and done");
    const watching = await c.ticket("Merged and watching");
    const mergedAt = new Date("2026-10-16T08:00:00Z");
    await c.db.update(tickets).set({ mergedAt, systemState: "done", lastActivityAt: mergedAt }).where(eq(tickets.id, done.id));
    await c.db.update(tickets).set({ mergedAt, systemState: "watching", lastActivityAt: mergedAt }).where(eq(tickets.id, watching.id));
    c.advance(7 * 3_600_000);
    await c.reportNew([done, watching].map((t) => ({ ticketId: t.id, bytes: 1000 })));
    expect(c.sent).toEqual([
      { type: "workspace.release", projectId: c.project.id, ticketId: done.id },
      { type: "workspace.release", projectId: c.project.id, ticketId: watching.id, keepScratch: true },
    ]);
  });

  // BOS-5007: a finished ticket holds nothing past the quiet spell, merged or not. An unfinished one, or one with a run, is left.
  it("frees a finished, unmerged, quiet ticket's copy, and never an unfinished ticket's or one with a run going", async () => {
    const c = (ctx = await setup());
    const start = new Date("2026-10-16T09:00:00Z");
    const set = async (title: string, systemState: "backlog" | "in_progress" | "blocked" | "review" | "watching" | "done", lastActivityAt = start) => {
      const t = await c.ticket(title);
      await c.db.update(tickets).set({ systemState, lastActivityAt }).where(eq(tickets.id, t.id));
      return t.id;
    };
    const finished = await set("Finished, never merged", "done");
    const running = await set("Finished, run going", "done");
    const recent = await set("Just finished", "done", new Date("2026-10-16T15:00:00Z"));
    const unfinished = [await set("Waiting", "backlog"), await set("Being built", "in_progress"), await set("Stuck", "blocked"), await set("Being reviewed", "review"), await set("Watched, not merged", "watching")];
    await c.db.insert(runs).values({ companyId: c.company.id, ticketId: running, startedAt: start });

    c.advance(7 * 3_600_000);
    await c.reportNew([finished, running, recent, ...unfinished].map((ticketId) => ({ ticketId, bytes: 1000 })));
    expect(c.sent).toEqual([{ type: "workspace.release", projectId: c.project.id, ticketId: finished }]);
  });

  // BOS-5007: a no-code ticket's folder is marked to last a week; finishing the ticket now ends that.
  it("removes a finished no-code ticket's kept folder, keeping an open one's, a running one's and an agent's", async () => {
    const c = (ctx = await setup());
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-disk-runner-")));
    const start = new Date("2026-10-16T09:00:00Z");
    const [done, open, running] = [await c.ticket("Done"), await c.ticket("Still open"), await c.ticket("Done, run going")];
    for (const t of [done, running]) await c.db.update(tickets).set({ systemState: "done", lastActivityAt: start }).where(eq(tickets.id, t.id));
    await c.db.insert(runs).values({ companyId: c.company.id, ticketId: running.id, startedAt: start });
    const agent = randomUUID();
    const all = [done.id, open.id, running.id, agent];
    for (const id of all) writeFileSync(path.join(ws.openNoCheckoutScratch(id), "proof.log"), "kept\n");
    const kept = () => all.map((id) => existsSync(ws.scratchDir(id)));
    // One hourly pass on a folder 6 quiet hours old: the runner cleans up, the server answers its report, the runner obeys.
    const pass = async () => {
      c.sent.length = 0;
      await c.hourly(await ws.housekeeping(Date.now() + RELEASED_SCRATCH_KEEP_MS + 1000));
      for (const cmd of c.sent) if (cmd.type === "workspace.release") await ws.release(cmd, { keepScratch: cmd.keepScratch });
      return c.sent.map((cmd) => (cmd.type === "workspace.release" ? cmd.ticketId : cmd.type));
    };

    // Finished less than 6 hours ago by the server's clock: nothing yet.
    expect(await pass()).toEqual([]);
    c.advance(7 * 3_600_000);
    expect(await pass()).toEqual([done.id]);
    expect((await ws.housekeeping()).releaseFailures).toEqual([]);
    expect(await pass()).toEqual([]);
    expect(kept()).toEqual([false, true, true, true]);
  });

  it("leaves a finished no-code ticket's folder to the week rule when releaseMerged is off", async () => {
    const c = (ctx = await setup({ releaseMerged: false }));
    const done = await c.ticket("Done");
    await c.db.update(tickets).set({ systemState: "done", lastActivityAt: new Date("2026-10-16T09:00:00Z") }).where(eq(tickets.id, done.id));
    c.advance(7 * 3_600_000);
    await c.hourly({ usedBytes: 0, tickets: [], repos: [], removed: [], scratch: [{ ticketId: done.id, bytes: 1000, noCheckout: true }] });
    expect(c.sent).toEqual([]);
  });

  // BOS-4774: markers already written, acted on by the runner's real release and clean-up.
  it("drops a done ticket's keep marker so its folder goes after 6 quiet hours, keeping watching and open tickets' folders", async () => {
    const c = (ctx = await setup());
    await c.db.update(projects).set({ repoUrl: "https://example.com/app.git" }).where(eq(projects.id, c.project.id));
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-disk-runner-")));
    execFileSync("git", ["init", "-q", "--bare", ws.repoDir(c.project.id)]);
    const [done, leaving, watching, open] = [await c.ticket("Done"), await c.ticket("Watching, then done"), await c.ticket("Watching"), await c.ticket("Still open")];
    const state = (id: string, systemState: "done" | "watching") => c.db.update(tickets).set({ systemState }).where(eq(tickets.id, id));
    await state(done.id, "done");
    await state(leaving.id, "watching");
    await state(watching.id, "watching");
    for (const t of [done, leaving, watching, open]) {
      mkdirSync(ws.scratchDir(t.id), { recursive: true });
      writeFileSync(path.join(ws.scratchDir(t.id), "proof.log"), "kept\n");
      await ws.release({ projectId: c.project.id, ticketId: t.id }, { keepScratch: true });
    }
    const kept = () => [done, leaving, watching, open].map((t) => existsSync(ws.scratchDir(t.id)));
    // One hourly pass, 6 quiet hours on: the runner cleans up, the server answers its report, the runner obeys.
    const pass = async () => {
      c.sent.length = 0;
      await c.hourly(await ws.housekeeping(Date.now() + RELEASED_SCRATCH_KEEP_MS + 1000));
      for (const cmd of c.sent) if (cmd.type === "workspace.release") await ws.release(cmd, { keepScratch: cmd.keepScratch });
      return c.sent.map((cmd) => (cmd.type === "workspace.release" ? cmd.ticketId : cmd.type));
    };

    expect(await pass()).toEqual([done.id]);
    expect(kept()).toEqual([true, true, true, true]);
    expect(await pass()).toEqual([]);
    expect(kept()).toEqual([false, true, true, true]);

    // Written directly, so no release is sent as it goes done: the hourly pass alone has to drop the marker.
    await state(leaving.id, "done");
    expect(await pass()).toEqual([leaving.id]);
    await pass();
    expect(kept()).toEqual([false, false, true, true]);
  });

  it("asks for no scratch release while a done ticket has a copy or a run, or for another company's or a no-repo project's", async () => {
    const c = (ctx = await setup());
    const bare = await c.ticket("No repo");
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, bare.id));
    const scratchOnly = (...ids: string[]) => c.report([], 0, undefined, undefined, undefined, 500, ids.map((ticketId) => ({ ticketId, bytes: 1 })));
    await scratchOnly(bare.id);
    expect(c.sent).toEqual([]);

    await c.db.update(projects).set({ repoUrl: "https://example.com/app.git" }).where(eq(projects.id, c.project.id));
    const running = await c.ticket("Done, run going");
    const copied = await c.ticket("Done, copy still there");
    for (const t of [running, copied]) await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, t.id));
    await c.db.insert(runs).values({ companyId: c.company.id, ticketId: running.id, startedAt: new Date("2026-10-16T09:00:00Z") });
    const { company: other } = (await c.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
    const otherProject = (await c.req("POST", `/api/companies/${other.id}/projects`, { name: "Theirs" })).json() as { id: string };
    await c.db.update(projects).set({ repoUrl: "https://example.com/theirs.git" }).where(eq(projects.id, otherProject.id));
    const theirs = (await c.req("POST", `/api/projects/${otherProject.id}/tickets`, { title: "Theirs" })).json() as { id: string };
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, theirs.id));

    await c.report([{ ticketId: copied.id, bytes: 10 }], 0, undefined, undefined, undefined, 500, [running, copied, theirs].map((t) => ({ ticketId: t.id, bytes: 1 })));
    expect(c.sent).toEqual([]);
    // The no-repo ticket is in this project too now, so it is asked for: the same folders, minus the three held back.
    await scratchOnly(bare.id, running.id, theirs.id);
    expect(c.sent).toEqual([{ type: "workspace.release", projectId: c.project.id, ticketId: bare.id }]);
  });

  // Rod's must-fix 1: a runner not yet rebuilt ignores keepScratch and would drop a quiet ticket's scratch during the
  // release, so its report (no storeBytes) frees no merged copy. The done-a-week release is unchanged.
  it("frees no merged copy on a report from a runner not yet rebuilt (no storeBytes)", async () => {
    const c = (ctx = await setup());
    const merged = await c.ticket("Merged and watching");
    const mergedAt = new Date("2026-10-16T08:00:00Z");
    await c.db.update(tickets).set({ mergedAt, systemState: "watching", lastActivityAt: mergedAt }).where(eq(tickets.id, merged.id));
    c.advance(12 * 3_600_000);
    await c.report([{ ticketId: merged.id, bytes: 1000 }]);
    expect(c.sent).toEqual([]);
    // The same ticket on a rebuilt runner's report is freed.
    await c.reportNew([{ ticketId: merged.id, bytes: 1000 }]);
    expect(c.sent).toEqual([{ type: "workspace.release", projectId: c.project.id, ticketId: merged.id, keepScratch: true }]);
  });

  it("keeps merged tickets' copies as before when BOSSMAN_RELEASE_MERGED_WORKSPACES=0 (releaseMerged off)", async () => {
    const c = (ctx = await setup({ releaseMerged: false }));
    const merged = await c.ticket("Merged and watching");
    const mergedAt = new Date("2026-10-16T08:00:00Z");
    await c.db.update(tickets).set({ mergedAt, systemState: "watching", lastActivityAt: mergedAt }).where(eq(tickets.id, merged.id));
    c.advance(12 * 3_600_000);
    await c.reportNew([{ ticketId: merged.id, bytes: 1000 }]);
    expect(c.sent).toEqual([]);
  });

  // BOS-3455: the whole size of the runner's folders is kept with the size of the disk they are on, and an older report that has none leaves them be.
  // BOS-4721: the folder report keeps its own read time; a later report without folders leaves that time where it was.
  it("keeps the runner's folder sizes with its disk size and read time, and a report without them keeps the last ones", async () => {
    const c = (ctx = await setup());
    const folders = [{ key: "opencode" as const, bytes: 80 * GB, inDockerVolume: false }, { key: "claude" as const, bytes: 3 * GB, inDockerVolume: true }];
    await c.report([], 0, { freeBytes: 200 * GB, totalBytes: 500 * GB }, folders);
    const first = (await c.db.select().from(runners))[0]!;
    expect(first.diskFolders).toEqual({ totalBytes: 500 * GB, folders, foldersReadAt: first.diskCheckedAt!.toISOString() });
    c.advance(3_600_000);
    await c.report([], 0, { freeBytes: 190 * GB, totalBytes: 500 * GB });
    const second = (await c.db.select().from(runners))[0]!;
    expect(second.diskFolders).toEqual({ totalBytes: 500 * GB, folders, foldersReadAt: first.diskCheckedAt!.toISOString() });
    expect(second.diskCheckedAt!.getTime()).toBeGreaterThan(first.diskCheckedAt!.getTime());
  });

  // BOS-4561: the company's own ticket copy sizes are stored from the last report, biggest first, and never another company's.
  it("stores the company's own ticket copy sizes from the runner's last report, biggest first", async () => {
    const c = (ctx = await setup());
    const small = await c.ticket("Small");
    const big = await c.ticket("Big");
    const { company: other } = (await c.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
    const otherProject = (await c.req("POST", `/api/companies/${other.id}/projects`, { name: "Theirs" })).json() as { id: string };
    const theirs = (await c.req("POST", `/api/projects/${otherProject.id}/tickets`, { title: "Theirs" })).json() as { id: string };
    const gone = randomUUID();

    await c.report([{ ticketId: small.id, bytes: 1000 }, { ticketId: theirs.id, bytes: 9 * GB }, { ticketId: big.id, bytes: 2 * GB }, { ticketId: gone, bytes: 50 }]);
    expect((await c.db.select().from(runners))[0]!.diskTickets).toEqual({
      total: 2,
      tickets: [{ ticketId: big.id, bytes: 2 * GB }, { ticketId: small.id, bytes: 1000 }],
    });
  });

  // BOS-4561: the stored list is capped at WORKSPACE_DISK_TICKET_LIMIT, keeping the biggest, and says how many the company had.
  it("caps the stored ticket copy list at the stated limit, keeping the biggest and the total", async () => {
    const c = (ctx = await setup());
    const ids: string[] = [];
    for (let i = 0; i < 52; i++) ids.push((await c.ticket(`Ticket ${i}`)).id);
    await c.report(ids.map((ticketId, i) => ({ ticketId, bytes: i + 1 })));
    const stored = (await c.db.select().from(runners))[0]!.diskTickets!;
    expect(stored.total).toBe(52);
    expect(stored.tickets).toHaveLength(50);
    expect(stored.tickets[0]).toEqual({ ticketId: ids[51], bytes: 52 });
    expect(stored.tickets[49]).toEqual({ ticketId: ids[2], bytes: 3 });
  });

  it("tells the owner once a day while a company is over its disk cap, naming the biggest workspaces", async () => {
    const c = (ctx = await setup());
    const big = await c.ticket("Video pipeline");
    const small = await c.ticket("Typo fix");
    await c.report([{ ticketId: big.id, bytes: 9 * GB }, { ticketId: small.id, bytes: 0.5 * GB }], 1 * GB);
    await c.report([{ ticketId: big.id, bytes: 9 * GB }, { ticketId: small.id, bytes: 0.5 * GB }], 1 * GB);
    const alerts = await c.db.select().from(decisions).where(eq(decisions.kind, "question"));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.question).toBe(
      `App Co's workspaces use 10.5 GB, over its 10.0 GB disk cap. The biggest ticket workspaces are "Video pipeline" (9.0 GB), "Typo fix" (0.5 GB). This is a warning: nothing is stopped by it. To raise it, open Settings → Server and runner → Runner → Workspace disk and set "Most disk to use (GB)" higher than its current 10.0 GB; it takes effect at the next hourly clean-up. Otherwise, finish or cancel tickets: their working files are then cleared automatically, usually within a day and sometimes after about a week.`,
    );

    c.advance(DAY);
    await c.report([{ ticketId: big.id, bytes: 9 * GB }], 2 * GB);
    expect(await c.db.select().from(decisions).where(eq(decisions.kind, "question"))).toHaveLength(2);

    // A higher cap for this company stops the alerts.
    expect((await c.req("PATCH", `/api/companies/${c.company.id}`, { diskCapGb: 50 })).json()).toMatchObject({ diskCapBytes: 50 * GB });
    c.advance(DAY);
    await c.report([{ ticketId: big.id, bytes: 9 * GB }], 2 * GB);
    expect(await c.db.select().from(decisions).where(eq(decisions.kind, "question"))).toHaveLength(2);
  });

  it("records who changed the company's disk cap, and resetting it to the server default", async () => {
    const c = (ctx = await setup());
    await c.req("PATCH", `/api/companies/${c.company.id}`, { diskCapGb: 60 });
    await c.req("PATCH", `/api/companies/${c.company.id}`, { diskCapGb: null });
    const rows = await c.db.select().from(activity).where(and(eq(activity.companyId, c.company.id), eq(activity.kind, "settings")));
    expect(rows.map((r) => r.summary)).toEqual(["Owner set the workspace disk cap to 60.0 GB", "Owner reset the workspace disk cap to the server default (20 GB)"]);
    expect((await c.db.select().from(companies).where(eq(companies.id, c.company.id)))[0]!.diskCapBytes).toBeNull();
  });

  it("names where to raise the cap on the card, and says nothing is stopped", async () => {
    const c = (ctx = await setup());
    const big = await c.ticket("Video pipeline");
    await c.report([{ ticketId: big.id, bytes: 21 * GB }], 0);
    const [alert] = await c.db.select().from(decisions).where(eq(decisions.kind, "question"));
    expect(alert!.question).toContain("Settings → Server and runner → Runner → Workspace disk");
    expect(alert!.question).toContain('"Most disk to use (GB)" higher than its current 10.0 GB');
    expect(alert!.question).toContain("This is a warning: nothing is stopped by it.");
  });

  // BOS-3938: a store on another disk is the one case where 1 GB per ticket is real, so the cap card says so.
  it("says on the cap card when the package store is on another disk than the ticket workspaces", async () => {
    const c = (ctx = await setup());
    const big = await c.ticket("Video pipeline");
    const event: RunnerEvent = { type: "runner.disk", usedBytes: 21 * GB, storeOnOtherDisk: true, tickets: [{ ticketId: big.id, projectId: c.project.id, bytes: 21 * GB }], repos: [], removed: [] };
    await c.runners.ingest(c.runnerRow, { seq: 1, at: "2026-10-16T09:00:00.000Z", event });
    await expect.poll(async () => (await c.db.select().from(decisions).where(eq(decisions.kind, "question")))[0]?.question ?? "", { timeout: 10_000 }).toContain("The shared package store is on a different disk from the ticket workspaces");
  });

  it("warns once a day when the host's free space is low, not when it is fine or unreported (BOS-2182)", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Big one");
    const cards = () => c.db.select().from(decisions).where(eq(decisions.kind, "question"));
    // An older runner reports no free space: no card. Plenty free: no card.
    await c.report([{ ticketId: t.id, bytes: 1000 }]);
    await c.report([{ ticketId: t.id, bytes: 1000 }], 0, { freeBytes: 200 * GB, totalBytes: 500 * GB });
    expect(await cards()).toHaveLength(0);
    // Under 10% of 500 GB: one card naming the free space; a repeat the same day adds none.
    await c.report([{ ticketId: t.id, bytes: 3 * GB }], 0, { freeBytes: 40 * GB, totalBytes: 500 * GB });
    await c.report([{ ticketId: t.id, bytes: 3 * GB }], 0, { freeBytes: 30 * GB, totalBytes: 500 * GB });
    const rows = await cards();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.question).toContain("40.0 GB free of 500.0 GB");
    expect(rows[0]!.question).toContain("starts them again by itself");
    // BOS-4788: an unanswered card is not repeated the next day. Small disk: under 5 GB counts as low even when that is over 10%.
    c.advance(DAY);
    await c.report([{ ticketId: t.id, bytes: 1000 }], 0, { freeBytes: 3 * GB, totalBytes: 20 * GB, holding: false });
    expect(await cards()).toHaveLength(1);
    // Held is worse news: its own card, even with the first still open.
    await c.report([{ ticketId: t.id, bytes: 1000 }], 0, { freeBytes: 300 * 1024 ** 2, totalBytes: 20 * GB, holding: true });
    expect((await cards()).at(-1)!.question).toContain("300 MB free");
    expect((await cards()).at(-1)!.question).toContain("are being held now");
    expect(await cards()).toHaveLength(2);
  });

  it("raises a new low-disk card when space is freed and runs out again the same day (BOS-4788)", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Big one");
    const cards = async () => (await c.db.select().from(decisions).where(eq(decisions.kind, "question"))).filter((d) => d.question.startsWith("The runner's disk is running low"));
    const at = (freeBytes: number) => c.report([{ ticketId: t.id, bytes: 1000 }], 0, { freeBytes, totalBytes: 500 * GB });
    await at(40 * GB);
    const [first] = await cards();
    expect((await c.req("POST", `/api/decisions/${first!.id}/answer`, { answer: "Got it" })).statusCode).toBe(200);
    // Still low an hour after the answer: nothing.
    c.advance(3_600_000);
    await at(40 * GB);
    expect(await cards()).toHaveLength(1);
    // Hovering just over the 50 GB level is not "fixed".
    await at(52 * GB);
    await at(40 * GB);
    expect(await cards()).toHaveLength(1);
    await at(200 * GB);
    await at(40 * GB);
    expect((await cards()).filter((d) => d.status === "open")).toHaveLength(1);
    expect(await cards()).toHaveLength(2);
  });

  it("closes unpressed low and held cards once the space is back, so the next shortage is a new card (BOS-4788)", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Big one");
    const cards = async () => (await c.db.select().from(decisions).where(eq(decisions.kind, "question"))).filter((d) => d.question.startsWith("The runner's disk is running low"));
    const open = async () => (await cards()).filter((d) => d.status === "open");
    const at = (freeBytes: number, holding = false) => c.report([{ ticketId: t.id, bytes: 1000 }], 0, { freeBytes, totalBytes: 500 * GB, holding });
    await at(40 * GB);
    await at(512 * 1024 ** 2, true);
    expect(await open()).toHaveLength(2);
    await at(200 * GB);
    await expect.poll(open, { timeout: 10_000 }).toHaveLength(0);
    await at(700 * 1024 ** 2, true);
    await expect.poll(open, { timeout: 10_000 }).toHaveLength(1);
    expect((await open())[0]!.question).toContain("700 MB free");
  });

  it("never releases another company's ticket on a runner's say-so", async () => {
    const c = (ctx = await setup());
    const { company: other } = (await c.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
    const otherProject = (await c.req("POST", `/api/companies/${other.id}/projects`, { name: "Theirs" })).json() as { id: string };
    const theirs = (await c.req("POST", `/api/projects/${otherProject.id}/tickets`, { title: "Theirs" })).json() as { id: string };
    await c.db.update(tickets).set({ systemState: "done", lastActivityAt: new Date("2020-01-01") }).where(eq(tickets.id, theirs.id));
    await c.report([{ ticketId: theirs.id, bytes: 100 }]);
    expect(c.sent).toEqual([]);
    expect((await c.db.select().from(companies).where(eq(companies.id, other.id)))[0]!.diskCapBytes).toBeNull();
  });

  // BOS-4305: a clean-up pass never deletes the copy of a ticket with a run still going, however long it has been done;
  // the first pass after the run ends does.
  it("keeps a long-done ticket's workspace while a run is going on it (BOS-4305)", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Long done, still running");
    await c.req("PATCH", `/api/tickets/${t.id}`, { state: "done" });
    c.advance(8 * DAY);
    const runId = randomUUID();
    await c.db.insert(runs).values({ id: runId, companyId: c.company.id, ticketId: t.id, startedAt: new Date() });
    await c.report([{ ticketId: t.id, bytes: 2000 }]);
    expect(c.sent).toEqual([]);

    await c.db.update(runs).set({ endedAt: new Date() }).where(eq(runs.id, runId));
    await c.report([{ ticketId: t.id, bytes: 2000 }]);
    expect(c.sent).toEqual([{ type: "workspace.release", projectId: c.project.id, ticketId: t.id }]);
  });

  // BOS-4051: each ticket's kept scratch size is kept with the report, and all scratch over 30 GiB raises the disk alert card naming
  // the two biggest tickets by title, once a day, without releasing or deleting a live ticket's folder.
  it("keeps each ticket's scratch size, and all scratch over 30 GiB raises the disk alert card naming the two biggest tickets", async () => {
    const c = (ctx = await setup());
    const soak = await c.ticket("OpenCode soak");
    const proofs = await c.ticket("Long proof run");
    const small = await c.ticket("Small job");
    const scratch = [{ ticketId: soak.id, bytes: 23 * GB }, { ticketId: proofs.id, bytes: 7 * GB }, { ticketId: small.id, bytes: 1000 }];
    await c.report([{ ticketId: soak.id, bytes: 100 }], 0, { freeBytes: 200 * GB, totalBytes: 500 * GB }, undefined, undefined, undefined, scratch);
    // The list is kept on the runner, so the next run on a ticket over 5 GiB can be told its size.
    expect((await c.db.select().from(runners))[0]!.diskScratch).toEqual(scratch);
    // Nothing is released: the tickets' scratch is theirs, not a finished workspace.
    expect(c.sent).toEqual([]);
    const scratchCards = async () => (await c.db.select().from(decisions)).filter((d) => d.dedupeKey?.startsWith("scratch:"));
    const cards = await scratchCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("take 30.0 GB, and should stay under 30.0 GB");
    expect(cards[0]!.question).toContain('"OpenCode soak" (23.0 GB) and "Long proof run" (7.0 GB)');
    expect(cards[0]!.question).not.toContain("Small job");
    expect(cards[0]!.question).toContain("A finished or cancelled ticket's files are cleared automatically, usually within a day, and any ticket's kept files are cleared after a week without a change. To free space sooner, finish or cancel tickets.");
    // Once a day at most.
    await c.report([{ ticketId: soak.id, bytes: 100 }], 0, { freeBytes: 0, totalBytes: 0 }, undefined, undefined, undefined, scratch);
    expect(await scratchCards()).toHaveLength(1);
    // Under 30 GiB together: no card the next day.
    c.advance(DAY);
    await c.report([{ ticketId: soak.id, bytes: 100 }], 0, { freeBytes: 0, totalBytes: 0 }, undefined, undefined, undefined, [{ ticketId: soak.id, bytes: 20 * GB }, { ticketId: proofs.id, bytes: 4 * GB }]);
    expect(await scratchCards()).toHaveLength(1);
    // A report from an older runner has no scratch list and keeps the last one.
    expect((await c.db.select().from(runners))[0]!.diskScratch).toEqual([{ ticketId: soak.id, bytes: 20 * GB }, { ticketId: proofs.id, bytes: 4 * GB }]);
    await c.report([{ ticketId: soak.id, bytes: 100 }]);
    expect((await c.db.select().from(runners))[0]!.diskScratch).toEqual([{ ticketId: soak.id, bytes: 20 * GB }, { ticketId: proofs.id, bytes: 4 * GB }]);
  });

  it("raises no second scratch card while one is open, and names an agent's folder for runs with no ticket (BOS-4051)", async () => {
    const c = (ctx = await setup());
    const soak = await c.ticket("OpenCode soak");
    const agentId = randomUUID();
    await c.db.insert(agents).values({ id: agentId, companyId: c.company.id, name: "Busy Developer", role: "worker", agentKind: "claude_code" });
    const report = () => c.report([], 0, { freeBytes: 0, totalBytes: 0 }, undefined, undefined, undefined, [{ ticketId: agentId, bytes: 25 * GB }, { ticketId: soak.id, bytes: 7 * GB }]);
    const scratchCards = async () => (await c.db.select().from(decisions)).filter((d) => d.dedupeKey?.startsWith("scratch:"));
    await report();
    const [first] = await scratchCards();
    expect(first!.question).toContain('Busy Developer\'s runs with no ticket (25.0 GB) and "OpenCode soak" (7.0 GB)');
    expect(first!.question).not.toContain(agentId);
    c.advance(DAY);
    await report();
    expect(await scratchCards()).toHaveLength(1);
    await c.db.update(decisions).set({ status: "answered" }).where(eq(decisions.id, first!.id));
    await report();
    expect(await scratchCards()).toHaveLength(2);
  });

  it("sums kept scratch across runners sharing a disk, raises one card on the biggest holder without leaking other companies, and keeps it open while combined total stays over 30 GiB (BOS-4911)", async () => {
    const c = (ctx = await setup());
    const alphaBuild = await c.ticket("Alpha build");
    const alphaProofs = await c.ticket("Alpha proofs");

    const addCompany = async (name: string) => {
      const { company } = (await c.req("POST", "/api/companies", { name })).json() as { company: { id: string } };
      const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: `${name} app` })).json() as { id: string };
      const reg = (await c.req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
      const [runnerRow] = await c.db.select().from(runners).where(eq(runners.id, reg.runnerId));
      c.runners.connect(reg.runnerId, () => true);
      let seq = 0;
      const ticket = async (title: string) => (await c.req("POST", `/api/projects/${project.id}/tickets`, { title })).json() as { id: string };
      const reportScratch = async (scratch: Array<{ ticketId: string; bytes: number }>, totalBytes = 500 * GB) => {
        const event: RunnerEvent = {
          type: "runner.disk",
          ...(totalBytes > 0 ? { freeBytes: 200 * GB, totalBytes } : {}),
          usedBytes: scratch.reduce((a, s) => a + s.bytes, 0),
          tickets: [],
          repos: [],
          scratch,
          removed: [],
        };
        await c.ingestAndWait(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event });
      };
      return { company, project, runnerRow: runnerRow!, ticket, reportScratch };
    };

    const beta = await addCompany("Beta Co");
    const gamma = await addCompany("Gamma Co");
    const betaSecret = await beta.ticket("Beta secret");
    const betaAgentId = randomUUID();
    await c.db.insert(agents).values({ id: betaAgentId, companyId: beta.company.id, name: "Beta Dev", role: "worker", agentKind: "claude_code" });
    const gammaSecret = await gamma.ticket("Gamma secret");

    const scratchCards = async () => (await c.db.select().from(decisions)).filter((d) => d.dedupeKey?.startsWith("scratch:"));

    // App Co (14 GB) + Beta Co (11 GB) on the same 500 GB disk = 25 GB <= 30 GB: no card yet.
    await c.report([], 0, { freeBytes: 200 * GB, totalBytes: 500 * GB }, undefined, undefined, undefined, [
      { ticketId: alphaBuild.id, bytes: 9 * GB },
      { ticketId: alphaProofs.id, bytes: 5 * GB },
    ]);
    await beta.reportScratch([{ ticketId: betaSecret.id, bytes: 8 * GB }, { ticketId: betaAgentId, bytes: 3 * GB }], 505 * GB); // within 2% tolerance
    expect(await scratchCards()).toHaveLength(0);

    // Gamma Co (8 GB) on the same disk brings the combined total to 33 GB > 30 GB even though every runner is under 30 GB.
    await gamma.reportScratch([{ ticketId: gammaSecret.id, bytes: 8 * GB }], 500 * GB);
    const afterFirst = await scratchCards();
    expect(afterFirst).toHaveLength(1);
    const first = afterFirst[0]!;
    // Raised once on the company holding the most scratch (App Co: 14 GB > 11 GB > 8 GB).
    expect(first.companyId).toBe(c.company.id);
    expect(first.status).toBe("open");
    expect(first.question).toContain("across the 3 runners on this disk take 33.0 GB, and should stay under 30.0 GB (14.0 GB on App Co's runner)");
    expect(first.question).toContain('The biggest in App Co belong to "Alpha build" (9.0 GB) and "Alpha proofs" (5.0 GB)');
    // Privacy: never shows another company's name, tickets, or agents.
    for (const forbidden of ["Beta Co", "Beta secret", "Beta Dev", "Gamma Co", "Gamma secret"]) {
      expect(first.question).not.toContain(forbidden);
    }

    // Single runner reporting under 30 GB (and another runner overtaking as biggest) keeps the card open and raises no second card.
    await c.report([], 0, { freeBytes: 200 * GB, totalBytes: 500 * GB }, undefined, undefined, undefined, [{ ticketId: alphaBuild.id, bytes: 10 * GB }]);
    await beta.reportScratch([{ ticketId: betaSecret.id, bytes: 13 * GB }, { ticketId: betaAgentId, bytes: 3 * GB }], 505 * GB);
    await gamma.reportScratch([{ ticketId: gammaSecret.id, bytes: 8 * GB }], 500 * GB);
    expect(await scratchCards()).toHaveLength(1);
    expect((await scratchCards())[0]!.status).toBe("open");

    // Still open the next day: no second card.
    c.advance(DAY);
    await beta.reportScratch([{ ticketId: betaSecret.id, bytes: 13 * GB }, { ticketId: betaAgentId, bytes: 3 * GB }], 505 * GB);
    expect(await scratchCards()).toHaveLength(1);

    // Once the owner answers Day 1's card on Day 2, the next report raises one fresh card on Beta Co (now biggest: 16 GB).
    await c.db.update(decisions).set({ status: "answered" }).where(eq(decisions.id, first.id));
    await gamma.reportScratch([{ ticketId: gammaSecret.id, bytes: 8 * GB }], 500 * GB);
    const afterSecond = await scratchCards();
    expect(afterSecond).toHaveLength(2);
    const second = afterSecond.find((d) => d.id !== first.id)!;
    expect(second.companyId).toBe(beta.company.id);
    expect(second.question).toContain("across the 3 runners on this disk take 34.0 GB, and should stay under 30.0 GB (16.0 GB on Beta Co's runner)");
    expect(second.question).toContain('The biggest in Beta Co belong to "Beta secret" (13.0 GB) and Beta Dev\'s runs with no ticket (3.0 GB)');
    for (const forbidden of ["App Co", "Alpha build", "Alpha proofs", "Gamma Co", "Gamma secret"]) {
      expect(second.question).not.toContain(forbidden);
    }

    // Answering Day 2's card and having another company overtake on the same day still raises no second card that day.
    await c.db.update(decisions).set({ status: "answered" }).where(eq(decisions.id, second.id));
    await c.report([], 0, { freeBytes: 200 * GB, totalBytes: 500 * GB }, undefined, undefined, undefined, [{ ticketId: alphaBuild.id, bytes: 20 * GB }]);
    expect(await scratchCards()).toHaveLength(2);
  });

  it("keeps runners on different disks separate and excludes stale runners, while falling back to diskFolders.totalBytes and scoping names to the card's company (BOS-4911)", async () => {
    const c = (ctx = await setup());
    const localTicket = await c.ticket("Local job");
    const addCompany = async (name: string) => {
      const { company } = (await c.req("POST", "/api/companies", { name })).json() as { company: { id: string } };
      const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: `${name} app` })).json() as { id: string };
      const reg = (await c.req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
      const [runnerRow] = await c.db.select().from(runners).where(eq(runners.id, reg.runnerId));
      c.runners.connect(reg.runnerId, () => true);
      const ticket = async (title: string) => (await c.req("POST", `/api/projects/${project.id}/tickets`, { title })).json() as { id: string };
      return { company, runnerRow: runnerRow!, ticket };
    };

    const remote = await addCompany("Remote Co");
    const remoteTicket = await remote.ticket("Remote job");
    const stale = await addCompany("Stale Co");
    const staleTicket = await stale.ticket("Stale job");
    const scratchCards = async () => (await c.db.select().from(decisions)).filter((d) => d.dedupeKey?.startsWith("scratch:"));

    // Stale runner on the same 500 GB disk (> 3 days old) is ignored.
    await c.db
      .update(runners)
      .set({
        diskCheckedAt: new Date("2026-10-10T09:00:00Z"),
        diskFolders: { totalBytes: 500 * GB, folders: [] },
        diskScratch: [{ ticketId: staleTicket.id, bytes: 25 * GB }],
      })
      .where(eq(runners.id, stale.runnerRow.id));

    // Remote runner on a different 900 GB disk has 20 GB; local runner on 500 GB disk has 20 GB: neither disk passes 30 GB.
    await c.ingestAndWait(remote.runnerRow, {
      seq: 1,
      at: "2026-10-16T09:00:00.000Z",
      event: { type: "runner.disk", freeBytes: 400 * GB, totalBytes: 900 * GB, usedBytes: 20 * GB, tickets: [], repos: [], scratch: [{ ticketId: remoteTicket.id, bytes: 20 * GB }], removed: [] },
    });
    await c.report([], 0, { freeBytes: 200 * GB, totalBytes: 500 * GB }, undefined, undefined, undefined, [{ ticketId: localTicket.id, bytes: 20 * GB }]);
    expect(await scratchCards()).toHaveLength(0);

    // Pre-existing runner with diskFolders.totalBytes = 500 GB (no runner_disk_total setting yet) counts when fresh.
    const legacy = await addCompany("Legacy Co");
    const legacyTicket = await legacy.ticket("Legacy job");
    await c.db
      .update(runners)
      .set({
        diskCheckedAt: new Date("2026-10-16T08:00:00Z"),
        diskFolders: { totalBytes: 500 * GB, folders: [] },
        diskScratch: [{ ticketId: legacyTicket.id, bytes: 15 * GB }],
      })
      .where(eq(runners.id, legacy.runnerRow.id));

    // Even if App Co's runner reports a foreign ticket UUID in its scratch list, App Co's card never reveals Remote Co's ticket title.
    await c.report([], 0, { freeBytes: 200 * GB, totalBytes: 500 * GB }, undefined, undefined, undefined, [
      { ticketId: localTicket.id, bytes: 12 * GB },
      { ticketId: remoteTicket.id, bytes: 8 * GB },
    ]);
    const localCards = await scratchCards();
    expect(localCards).toHaveLength(1);
    expect(localCards[0]!.companyId).toBe(c.company.id);
    expect(localCards[0]!.question).toContain("take 35.0 GB, and should stay under 30.0 GB");
    expect(localCards[0]!.question).toContain('"Local job" (12.0 GB)');
    expect(localCards[0]!.question).not.toContain("Remote job");
    expect(localCards[0]!.question).not.toContain("Legacy job");

    // Remote disk (900 GB) crossing 30 GB raises its own separate card.
    await c.ingestAndWait(remote.runnerRow, {
      seq: 2,
      at: "2026-10-16T10:00:00.000Z",
      event: { type: "runner.disk", freeBytes: 400 * GB, totalBytes: 900 * GB, usedBytes: 35 * GB, tickets: [], repos: [], scratch: [{ ticketId: remoteTicket.id, bytes: 35 * GB }], removed: [] },
    });
    const allCards = await scratchCards();
    expect(allCards).toHaveLength(2);
    expect(allCards.map((d) => d.companyId).sort()).toEqual([c.company.id, remote.company.id].sort());
  });

  it("raises one alert for the combined 40.0 GB when two runners on one disk each hold 20 GiB of kept working files (BOS-4911)", async () => {
    const c = (ctx = await setup());
    const alpha = await c.ticket("Alpha proofs");
    const { company: other } = (await c.req("POST", "/api/companies", { name: "Beta Co" })).json() as { company: { id: string } };
    const otherProj = (await c.req("POST", `/api/companies/${other.id}/projects`, { name: "Beta app" })).json() as { id: string };
    const otherReg = (await c.req("POST", `/api/companies/${other.id}/runner`)).json() as { runnerId: string };
    const [otherRunner] = await c.db.select().from(runners).where(eq(runners.id, otherReg.runnerId));
    c.runners.connect(otherReg.runnerId, () => true);
    const beta = (await c.req("POST", `/api/projects/${otherProj.id}/tickets`, { title: "Beta proofs" })).json() as { id: string };
    const scratchCards = async () => (await c.db.select().from(decisions)).filter((d) => d.dedupeKey?.startsWith("scratch:"));

    await c.report([], 0, { freeBytes: 200 * GB, totalBytes: 500 * GB }, undefined, undefined, undefined, [{ ticketId: alpha.id, bytes: 20 * GB }]);
    expect(await scratchCards()).toHaveLength(0);

    await c.ingestAndWait(otherRunner!, {
      seq: 1,
      at: "2026-10-16T09:05:00.000Z",
      event: { type: "runner.disk", freeBytes: 200 * GB, totalBytes: 500 * GB, usedBytes: 20 * GB, tickets: [], repos: [], scratch: [{ ticketId: beta.id, bytes: 20 * GB }], removed: [] },
    });
    const cards = await scratchCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("across the 2 runners on this disk take 40.0 GB, and should stay under 30.0 GB");
  });

  it("persists per-database OpenCode readings and alerts once a day over 10 GB or on two consecutive prune failures (BOS-4049)", async () => {
    const c = (ctx = await setup());
    const agentId = randomUUID();
    await c.db.insert(agents).values({
      id: agentId,
      companyId: c.company.id,
      name: "Busy Developer",
      role: "worker",
      agentKind: "opencode",
    });
    const cards = () => c.db.select().from(decisions).where(eq(decisions.kind, "question"));

    // Under 10 GB and only 1 failure: saved to settings, no owner card yet.
    await c.report([], 0, { freeBytes: 0, totalBytes: 0 }, undefined, [
      { agentId, bytes: 6 * GB, sessions: 120, oldestSessionAgeMs: 3 * DAY, consecutiveFailures: 1, lastFailure: "database is locked" },
    ]);
    const [saved] = await c.db.select().from(settings).where(eq(settings.key, `opencode_dbs:${c.runnerRow.id}`));
    expect(saved?.value).toMatchObject({
      databases: [{ agentId, bytes: 6 * GB, sessions: 120, oldestSessionAgeMs: 3 * DAY, consecutiveFailures: 1 }],
    });
    expect(await cards()).toHaveLength(0);

    // Over 10 GB AND 2 consecutive failures: raises one over-cap card and one prune-failure card, naming the agent.
    await c.report([], 0, { freeBytes: 0, totalBytes: 0 }, undefined, [
      { agentId, bytes: 12.5 * GB, sessions: 300, oldestSessionAgeMs: 4 * DAY, consecutiveFailures: 2, lastFailure: "database is locked" },
      { agentId: null, bytes: 1.5 * GB, sessions: 40, oldestSessionAgeMs: 2 * DAY, consecutiveFailures: 0 },
    ]);
    // Same day repeat adds no duplicates.
    await c.report([], 0, { freeBytes: 0, totalBytes: 0 }, undefined, [
      { agentId, bytes: 13 * GB, sessions: 310, oldestSessionAgeMs: 4 * DAY, consecutiveFailures: 3, lastFailure: "database is locked" },
    ]);
    const rows = await cards();
    expect(rows).toHaveLength(2);
    const capCard = rows.find((r) => r.dedupeKey?.startsWith("opencode-db-cap:"));
    const failCard = rows.find((r) => r.dedupeKey?.startsWith("opencode-prune-fail:"));
    expect(capCard?.question).toContain("Busy Developer (12.5 GB, 300 sessions, oldest 4.0 days old)");
    expect(capCard?.question).toContain("14.0 GB across 2 databases in all");
    expect(capCard?.question).toContain("Settings → Server and runner → Updates → Server health");
    expect(capCard?.question).toContain("Settings → Server and runner → Runner");
    expect(capCard?.question).not.toContain("clean-up failures");
    expect(failCard?.question).toContain("Busy Developer (2 passes in a row: database is locked)");
    expect(failCard?.question).toContain("Settings → Server and runner → Updates → Server health");
    expect(failCard?.question).toContain("Settings → Server and runner → Runner");

    // server_status exposes the newest per-database OpenCode readings under runner.opencodeDatabases.
    const status = await c.serverStatus.status(c.company.id);
    expect(status.runner?.opencodeDatabases).toMatchObject({
      databases: [
        { agentId, bytes: 13 * GB, sessions: 310, oldestSessionAgeMs: 4 * DAY, consecutiveFailures: 3, lastFailure: "database is locked" },
      ],
    });

    // BOS-3475 + BOS-4049: when folders and opencodeDatabases ride together, runners.diskFolders carries the rolled-up summary for the disk card.
    await c.report(
      [],
      0,
      { freeBytes: 200 * GB, totalBytes: 500 * GB },
      [{ key: "runnerData", bytes: 45 * GB, inDockerVolume: false, inside: [{ name: "OpenCode history in agent homes", bytes: 14 * GB }] }],
      [
        { agentId, bytes: 12 * GB, freeBytes: 2 * GB, incremental: true, sessions: 300, oldestSessionAgeMs: 4 * DAY },
        { agentId: null, bytes: 2 * GB, freeBytes: 1 * GB, incremental: false, sessions: 40, oldestSessionAgeMs: 2 * DAY },
      ],
    );
    const [runnerAfter] = await c.db.select({ diskFolders: runners.diskFolders }).from(runners).where(eq(runners.id, c.runnerRow.id));
    // Only the agent's own database: the runner's own (agentId null) is in the OpenCode run history folder, not working data.
    expect(runnerAfter?.diskFolders?.opencodeDatabases).toEqual({
      databases: 1,
      bytes: 12 * GB,
      freeBytes: 2 * GB,
      notIncremental: 0,
      sessions: 300,
      oldestDays: 4,
      largestBytes: 12 * GB,
    });

    // A runner with only its own database (no fence) stores no summary, so the working data line says nothing about OpenCode.
    await c.report(
      [],
      0,
      { freeBytes: 200 * GB, totalBytes: 500 * GB },
      [{ key: "runnerData", bytes: 1 * GB, inDockerVolume: false }],
      [{ agentId: null, bytes: 2 * GB, freeBytes: 0, incremental: true, sessions: 40, oldestSessionAgeMs: 2 * DAY }],
    );
    const [runnerOwnOnly] = await c.db.select({ diskFolders: runners.diskFolders }).from(runners).where(eq(runners.id, c.runnerRow.id));
    expect(runnerOwnOnly?.diskFolders?.opencodeDatabases).toBeUndefined();
  });

  it("matches the clean-up warning to the step that failed: space return or session removal (BOS-4660)", async () => {
    const c = (ctx = await setup());
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    await c.db.insert(agents).values([
      { id: agentId, companyId: c.company.id, name: "Busy Developer", role: "worker", agentKind: "opencode" },
      { id: otherAgentId, companyId: c.company.id, name: "Other Developer", role: "worker", agentKind: "opencode" },
    ]);
    const failCard = async (...databases: Array<{ agentId: string; lastFailure: string }>) => {
      c.advance(DAY);
      const before = new Set((await c.db.select().from(decisions).where(eq(decisions.kind, "question"))).map((r) => r.id));
      await c.report([], 0, { freeBytes: 0, totalBytes: 0 }, undefined, databases.map((d) => ({
        agentId: d.agentId, bytes: 1 * GB, sessions: 10, oldestSessionAgeMs: 3 * DAY, consecutiveFailures: 2, lastFailure: d.lastFailure,
      })));
      const rows = await c.db.select().from(decisions).where(eq(decisions.kind, "question"));
      const card = rows.find((r) => !before.has(r.id) && r.dedupeKey?.startsWith("opencode-prune-fail:"));
      return card!.question;
    };

    // Only the space-return step failed: age-based removal still runs, only freeing space is skipped.
    for (const lastFailure of ["couldn't reclaim space: SQLITE_BUSY", "VACUUM killed after 60 s", "not enough free disk for VACUUM (need 20.0 GB, have 5.0 GB)"]) {
      const question = await failCard({ agentId, lastFailure });
      expect(question).toContain(lastFailure);
      expect(question).not.toContain("not being removed");
      expect(question).toContain("removing old OpenCode sessions by age is not affected");
      expect(question).toContain("free space is not being given back to the disk");
    }

    // Removal itself failed: the card still says old sessions are not being removed.
    for (const lastFailure of [
      "couldn't delete ses_abc: disk I/O error",
      "couldn't list sessions: Error: database disk image is malformed",
      "agent kept running; clean-up could not start after repeated deferrals",
    ]) {
      const removalQuestion = await failCard({ agentId, lastFailure });
      expect(removalQuestion).toContain("old OpenCode sessions are not being removed");
      expect(removalQuestion).not.toContain("not affected");
    }

    // No stated step, or a mix of steps: wording true whether removal or space return failed.
    const unknownQuestion = await failCard({ agentId, lastFailure: "database is locked" });
    expect(unknownQuestion).not.toContain("not being removed");
    expect(unknownQuestion).not.toContain("not affected");
    expect(unknownQuestion).toContain("the clean-up is not finishing");
    const mixedQuestion = await failCard(
      { agentId, lastFailure: "VACUUM killed after 60 s" },
      { agentId: otherAgentId, lastFailure: "couldn't delete ses_abc: disk I/O error" },
    );
    expect(mixedQuestion).not.toContain("not being removed");
    expect(mixedQuestion).not.toContain("not affected");
    expect(mixedQuestion).toContain("the clean-up is not finishing");
  });

  it("says whose new runs the OpenCode clean-up holds: the agent's for its own database, every sharer's for the runner's", async () => {
    const c = (ctx = await setup());
    const over = (agentId: string | null) => ({ agentId, bytes: 12 * GB, sessions: 300, oldestSessionAgeMs: 4 * DAY, consecutiveFailures: 0 });
    const card = async (...databases: ReturnType<typeof over>[]) => {
      c.advance(DAY);
      const capCards = async () =>
        (await c.db.select().from(decisions).where(eq(decisions.kind, "question"))).filter((r) => r.dedupeKey?.startsWith("opencode-db-cap:"));
      const before = new Set((await capCards()).map((r) => r.id));
      await c.report([], 0, { freeBytes: 0, totalBytes: 0 }, undefined, databases);
      return (await capCards()).find((r) => !before.has(r.id))!.question;
    };
    const own = "holds that agent's new runs";
    const shared = "holds all of those agents' new OpenCode runs";

    const sharedOnly = await card(over(null));
    expect(sharedOnly).toContain(shared);
    expect(sharedOnly).not.toContain(own);

    const ownOnly = await card(over(randomUUID()));
    expect(ownOnly).toContain(own);
    expect(ownOnly).not.toContain(shared);

    const both = await card(over(randomUUID()), over(null));
    expect(both).toContain(own);
    expect(both).toContain(shared);
  });

  it("warns once a day when all OpenCode databases together are over 35 GB, naming the total, limit and largest agents (BOS-4776)", async () => {
    const c = (ctx = await setup());
    const names = ["Big Agent", "Second Agent", "Third Agent", "Fourth Agent", "Fifth Agent"];
    const agentIds = names.map((name) => randomUUID());
    await c.db.insert(agents).values(agentIds.map((id, i) => ({ id, companyId: c.company.id, name: names[i]!, role: "worker" as const, agentKind: "opencode" })));
    // Six databases, each under the 10 GB per-database cap, together 39 GB (over the 35 GB total).
    const databases = [
      ...agentIds.map((agentId, i) => ({ agentId, bytes: (9 - i) * GB, sessions: 100, oldestSessionAgeMs: 2 * DAY, consecutiveFailures: 0 })),
      { agentId: null, bytes: 4 * GB, sessions: 50, oldestSessionAgeMs: 2 * DAY, consecutiveFailures: 0 },
    ];
    const totalCards = async () =>
      (await c.db.select().from(decisions).where(eq(decisions.kind, "question"))).filter((r) => r.dedupeKey?.startsWith("opencode-total-over:"));

    const total = { maxBytes: 35 * GB, settled: true };
    await c.report([], 0, { freeBytes: 0, totalBytes: 0 }, undefined, databases, undefined, undefined, total);
    let cards = await totalCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("39.0 GB together across 6 databases");
    expect(cards[0]!.question).toContain("over the 35.0 GB total limit");
    expect(cards[0]!.question).toContain("Big Agent (9.0 GB)");
    expect(cards[0]!.question).toContain("Second Agent (8.0 GB)");
    expect(cards[0]!.question).toContain("Fifth Agent (5.0 GB)");
    expect(cards[0]!.question).toContain("lower BOSSMAN_OPENCODE_SESSION_DAYS");
    // No per-database cap card: every database is under 10 GB.
    const capCards = (await c.db.select().from(decisions).where(eq(decisions.kind, "question"))).filter((r) => r.dedupeKey?.startsWith("opencode-db-cap:"));
    expect(capCards).toHaveLength(0);

    // The same day's later reading adds no second total card.
    await c.report([], 0, { freeBytes: 0, totalBytes: 0 }, undefined, databases, undefined, undefined, total);
    expect(await totalCards()).toHaveLength(1);

    // The next day, still over, gives one more card.
    c.advance(DAY);
    await c.report([], 0, { freeBytes: 0, totalBytes: 0 }, undefined, databases, undefined, undefined, total);
    cards = await totalCards();
    expect(cards).toHaveLength(2);
  });

  it("uses the runner's configured total limit and waits for a settled clean-up pass before warning (BOS-4776)", async () => {
    const c = (ctx = await setup());
    const agentId = randomUUID();
    await c.db.insert(agents).values({ id: agentId, companyId: c.company.id, name: "Big Agent", role: "worker" as const, agentKind: "opencode" });
    // 50 GB across databases, each under the 10 GB per-database cap.
    const databases = Array.from({ length: 10 }, () => ({ agentId, bytes: 5 * GB, sessions: 100, oldestSessionAgeMs: 2 * DAY, consecutiveFailures: 0 }));
    const totalCards = async () =>
      (await c.db.select().from(decisions).where(eq(decisions.kind, "question"))).filter((r) => r.dedupeKey?.startsWith("opencode-total-over:"));

    // Before a pass settles, or with the limit off, raised, or absent (older runner): no card.
    await c.report([], 0, { freeBytes: 0, totalBytes: 0 }, undefined, databases, undefined, undefined, { maxBytes: 35 * GB, settled: false });
    await c.report([], 0, { freeBytes: 0, totalBytes: 0 }, undefined, databases, undefined, undefined, { maxBytes: 0, settled: true });
    await c.report([], 0, { freeBytes: 0, totalBytes: 0 }, undefined, databases, undefined, undefined, { maxBytes: 60 * GB, settled: true });
    await c.report([], 0, { freeBytes: 0, totalBytes: 0 }, undefined, databases);
    expect(await totalCards()).toHaveLength(0);

    // Over the configured limit after a settled pass: one card naming that limit, the total and largest agents.
    await c.report([], 0, { freeBytes: 0, totalBytes: 0 }, undefined, databases, undefined, undefined, { maxBytes: 35 * GB, settled: true });
    const cards = await totalCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("50.0 GB together");
    expect(cards[0]!.question).toContain("over the 35.0 GB total limit");
    expect(cards[0]!.question).toContain("Big Agent (5.0 GB)");
  });

  it("names a damaged database on the total-over warning while still showing the full figure (BOS-4776)", async () => {
    const c = (ctx = await setup());
    const agentId = randomUUID();
    await c.db.insert(agents).values({ id: agentId, companyId: c.company.id, name: "Broken Agent", role: "worker" as const, agentKind: "opencode" });
    const databases = [
      { agentId, bytes: 40 * GB, sessions: 0, oldestSessionAgeMs: null, consecutiveFailures: 2, lastFailure: "couldn't read database for the total limit" },
      { agentId: null, bytes: 2 * GB, sessions: 20, oldestSessionAgeMs: 2 * DAY, consecutiveFailures: 0 },
    ];
    await c.report([], 0, { freeBytes: 0, totalBytes: 0 }, undefined, databases, undefined, undefined, { maxBytes: 35 * GB, settled: true });
    const cards = (await c.db.select().from(decisions).where(eq(decisions.kind, "question"))).filter((r) => r.dedupeKey?.startsWith("opencode-total-over:"));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("42.0 GB together");
    expect(cards[0]!.question).toContain("Broken Agent (40.0 GB, couldn't read database for the total limit)");
  });
});
