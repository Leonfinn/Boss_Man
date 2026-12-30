// BOS-4576: the minutes of each stage of a server update that also updates the runners, through the real app: the host's
// status and drain files go in, and server_status's holdRecords and the watcher's wake come out. The clock is pinned.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, companies, projects, runs, settings, tickets, wakes } from "../src/db/schema.js";
import { getHold } from "../src/services/maintenance.js";
import { stagesLine, STAGE_TEXT, switchText, updateStages, type UpdateStages } from "../src/services/update-stages.js";
import { signedInOwner } from "./helpers/owner-session.js";

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const at = (mins: number) => new Date(T0 + mins * 60_000).toISOString();
const goTo = (mins: number) => vi.setSystemTime(new Date(T0 + mins * 60_000));
const A = "a".repeat(40);
const B = "b".repeat(40);

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  goTo(0);
});
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  if (ctx) await rm(ctx.dir, { recursive: true, force: true });
  ctx = undefined;
  vi.useRealTimers();
});

/** One company whose runner is not on the new image; making a runner again takes two minutes on the pinned clock. */
async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), "bm-stages-"));
  await mkdir(path.join(dir, "inbox"));
  await mkdir(path.join(dir, "outbox"));
  await writeFile(path.join(dir, "key"), `${"k".repeat(43)}\n`);
  let current = false;
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
    if ((init?.method ?? "GET") === "GET" && url.pathname === "/runners") return json([{ slug: "app-co", state: "running", status: "Up", image: "boss-man-runner:current", current }]);
    if (url.pathname.endsWith("/recreate")) {
      current = true;
      vi.setSystemTime(new Date(Date.now() + 2 * 60_000));
    }
    return json({ slug: "app-co", id: "x" });
  }) as typeof globalThis.fetch;
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => new Date(), fetch, deployerDir: dir, launcher: { url: "http://launcher:3105", keyFile: path.join(dir, "key") } });
  const cookie = await signedInOwner(db);
  const [co] = await db.insert(companies).values({ name: "App Co" }).returning();
  const [ceo] = await db.insert(agents).values({ companyId: co!.id, name: "Ceo", role: "ceo", agentKind: "claude-code" }).returning();
  await db.insert(settings).values({ key: `runner-slug:${co!.id}`, value: "app-co" });
  // Its runner is connected, so the hold ends in the pass that switches it.
  const reg = (await built.app.inject({ method: "POST", url: `/api/companies/${co!.id}/runner`, headers: { cookie } })).json() as { runnerId: string };
  built.runners.connect(reg.runnerId, () => true);
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const [watcher] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "watcher", number: 1, assigneeAgentId: ceo!.id, systemState: "watching", mergeCommit: A, watchingFor: "the next runner update", watchTrigger: "runner_update" }).returning();

  const drain = async (reason?: string) => {
    await writeFile(path.join(dir, "inbox", "drain.json"), JSON.stringify({ by: "update-runner.sh", ...(reason ? { reason } : {}) }));
    await built.maintenance.step();
  };
  const buildFails = async () => {
    await writeFile(path.join(dir, "inbox", "drain-cancel.json"), "{}");
    await built.maintenance.step();
  };
  /** The host reports how a server update ended, `mins` after T0. */
  const server = async (result: string, mins: number) => {
    await writeFile(path.join(dir, "outbox", "status.json"), JSON.stringify({ id: randomUUID(), target: "server", result, message: `It ended ${result}.`, from_commit: A, to_commit: B, started: at(mins - 2), ended: at(mins), backup: "", soak_seconds: 900, runner_changed: "true" }));
    await built.selfDeploy.sync();
  };
  /** An agent run the swap waits for, until the returned function ends it. */
  const busy = async () => {
    const id = randomUUID();
    await db.insert(runs).values({ id, companyId: co!.id, agentId: ceo!.id, purpose: null, model: "m", startedAt: new Date() });
    return () => db.update(runs).set({ endedAt: new Date() }).where(eq(runs.id, id));
  };
  const records = async () => ((await built.serverStatus.status(co!.id)) as { holdRecords: { kind: string; endedAt: string | null; stages: UpdateStages | null }[] }).holdRecords;
  const wakeNote = async () => (await db.select().from(wakes).where(eq(wakes.ticketId, watcher!.id))).find((w) => w.reason === "watch trigger")?.note;
  return { ...built, db, close, dir, drain, buildFails, server, busy, records, wakeNote };
}

describe("the stages of an update that also updates the runners (BOS-4576)", () => {
  it("keeps the start and end of all four, in server_status and in the wake of a ticket watching for it", async () => {
    const c = (ctx = await setup());
    await c.server("deployed", 0);
    goTo(15);
    await c.selfDeploy.sync();
    goTo(16);
    await c.drain("building");
    const endRun = await c.busy();
    goTo(22);
    await c.drain();
    expect((await c.records())[0]!.stages).toMatchObject({ drain: { from: at(22), to: null, minutes: null }, swap: null });
    goTo(40);
    await endRun();
    await c.maintenance.step();
    expect(await getHold(c.db)).toBeNull();
    expect((await c.records())[0]!.stages).toEqual({
      trial: { from: at(0), to: at(15), minutes: 15 },
      build: { from: at(16), to: at(22), minutes: 6 },
      drain: { from: at(22), to: at(40), minutes: 18 },
      swap: { from: at(40), to: at(42), minutes: 2 },
    });
    expect(await c.wakeNote()).toContain("stages: trial 15 min, runner build 6 min, drain 18 min, swap 2 min");
  });

  it("keeps the build's start when a wrap-up was on, on the update's own record", async () => {
    const c = (ctx = await setup());
    await c.maintenance.start({ kind: "wrapup" });
    goTo(1);
    await c.drain("building");
    goTo(12);
    await c.drain();
    const [update, wrap] = await c.records();
    expect(wrap).toMatchObject({ kind: "wrapup", stages: null });
    expect(update).toMatchObject({ kind: "update", stages: { trial: null, build: { from: at(1), to: at(12), minutes: 11 }, drain: { from: at(12), to: at(12) }, swap: { minutes: 2 } } });
  });

  it("does not count a failed build, or a trial that was switched back, in the next update", async () => {
    const c = (ctx = await setup());
    await c.server("deployed", 0);
    goTo(5);
    await c.server("rolled_back", 5);
    goTo(20);
    await c.selfDeploy.sync();
    await c.drain("building");
    goTo(25);
    await c.buildFails();
    expect(await getHold(c.db)).toBeNull();
    expect((await c.records())[0]!.stages).toBeNull();
    goTo(30);
    await c.drain();
    expect((await c.records())[0]!.stages).toMatchObject({ trial: null, build: null, drain: { from: at(30) } });
  });

  it("counts a trial once: a second runner update after it has none", async () => {
    const c = (ctx = await setup());
    await c.server("deployed", 0);
    // The owner presses hours later; the first pass after the trial comes late, and the trial still ends at its own end.
    goTo(180);
    await c.selfDeploy.sync();
    await c.drain();
    expect(await getHold(c.db)).toBeNull();
    expect((await c.records())[0]!.stages!.trial).toEqual({ from: at(0), to: at(15), minutes: 15 });
    goTo(200);
    await c.drain();
    expect((await c.records())[0]!.stages!.trial).toBeNull();
  });
});

describe("updateStages", () => {
  const ev = (mins: number, text: string) => ({ at: at(mins), text });
  it("is null for a record from before the times were kept", () => {
    expect(updateStages({ events: [ev(0, "Wrap-up asked")], endedAt: new Date(at(5)) })).toBeNull();
  });
  it("runs the drain to the last runner's switch, since another company may still be working at the first", () => {
    const s = updateStages({ events: [ev(0, STAGE_TEXT.drainFrom), ev(1, switchText("a")), ev(9, switchText("b"))], endedAt: new Date(at(10)) })!;
    expect(stagesLine(s)).toBe("trial not recorded, runner build not recorded, drain 9 min, swap 1 min");
  });
  it("ends the drain with the hold when nothing was switched (cancelled)", () => {
    expect(updateStages({ events: [ev(0, STAGE_TEXT.drainFrom)], endedAt: new Date(at(4)) })).toMatchObject({ drain: { minutes: 4 }, swap: null });
  });
});
