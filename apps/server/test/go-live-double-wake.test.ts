// BOS-4355: a watching ticket with goLiveWait set and watch_trigger server_update/runner_update woke twice on one
// go-live deploy ("watch trigger" and "after merge"); and a queued "after merge" wake was redundant once an open card
// already covered every after-merge check still unreported.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { companies, decisions, runners, settings, tickets, wakes } from "../src/db/schema.js";
import { wakeWatchers } from "../src/services/watch-triggers.js";
import { AFTER_MERGE_REASON, COVERED_AFTER_MERGE_DROP_WHY } from "../src/services/after-merge-wake.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const OLD = "a".repeat(40);
const NEW = "c".repeat(40);
const LIVE = { text: "The panel shows the host on the live server", after: "merge" as const };
const LIVE2 = { text: "A second live check passes", after: "merge" as const };

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  // Make this company the oldest: its merges are Boss Man's own code and go live with the server update.
  await db.update(companies).set({ createdAt: new Date(Date.UTC(1990, 0, 1)) }).where(eq(companies.id, company.id));
  const dev = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const commands: Array<Extract<RunnerCommand, { type: "run.start" }>> = [];
  built.runners.connect(reg.runnerId, (c) => {
    if (c.type === "run.start") commands.push(c);
    return true;
  });
  const serverRuns = (commit: string) =>
    db
      .insert(settings)
      .values({ key: `live_release:${company.id}`, value: { old: commit, new: commit } })
      .onConflictDoUpdate({ target: settings.key, set: { value: { old: commit, new: commit } } });
  const ticket = async (o: { goLiveWait?: string | null; watchTrigger?: string | null; watchingFor?: string | null; touchesRunner?: boolean; criteria?: unknown; note?: string | null } = {}) => {
    const [t] = await db
      .insert(tickets)
      .values({
        companyId: company.id,
        projectId: project.id,
        title: "Live check",
        assigneeAgentId: dev.id,
        systemState: "watching",
        mergeCommit: NEW,
        mergedAt: new Date(),
        touchesRunner: o.touchesRunner ?? false,
        goLiveWait: o.goLiveWait ?? null,
        watchTrigger: o.watchTrigger ?? null,
        watchingFor: o.watchingFor ?? null,
        acceptanceCriteria: (o.criteria ?? [LIVE]) as never,
        stateNote: o.note ?? null,
      })
      .returning();
    return t!;
  };
  const liveWakes = async (ticketId: string) => (await db.select().from(wakes).where(eq(wakes.ticketId, ticketId))).filter((w) => w.reason === "watch trigger" || w.reason === AFTER_MERGE_REASON);
  const notify = (agentId: string, input: { ticketId: string; reason: string; note: string; priority?: number }) => built.scheduler.notify(agentId, input);
  return { ...built, db, close, base, company, dev, project, reg, commands, req, serverRuns, ticket, liveWakes, notify };
}

describe("BOS-4355: one wake when a go-live deploy also fires a watch trigger", () => {
  it("a watching ticket with goLiveWait server and watch_trigger server_update gets only the after-merge wake", async () => {
    const c = (ctx = await setup());
    await c.serverRuns(OLD);
    const t = await c.ticket({ goLiveWait: "server", watchTrigger: "server_update", watchingFor: "the next server update" });
    await c.serverRuns(NEW);
    expect(await wakeWatchers(c.db, c.notify, "server_update", "server update to cccccccc ended")).toBe(0);
    expect(await c.review.releaseGoLiveWaiters(c.company.id)).toBe(1);
    expect((await c.liveWakes(t.id)).map((w) => w.reason)).toEqual([AFTER_MERGE_REASON]);
  });

  it("the same for runner_update, including when the go-live release ran before the update watchers", async () => {
    const c = (ctx = await setup());
    await c.serverRuns(NEW);
    await c.db.update(runners).set({ imageCommit: NEW }).where(eq(runners.companyId, c.company.id));
    const t = await c.ticket({ goLiveWait: "runner", watchTrigger: "runner_update", watchingFor: "the next runner update", touchesRunner: true });
    // The runner's hello releases the go-live wait first, then maintenance reports the update's end.
    expect(await c.review.releaseGoLiveWaiters(c.company.id)).toBe(1);
    const liveSince = new Date(Date.now() - 60_000);
    expect(await wakeWatchers(c.db, c.notify, "runner_update", "runner update ended", { liveSince })).toBe(0);
    expect((await c.liveWakes(t.id)).map((w) => w.reason)).toEqual([AFTER_MERGE_REASON]);
  });

  it("if the watch trigger arrives after the after-merge wake, it joins that wake instead of starting another", async () => {
    const c = (ctx = await setup());
    await c.serverRuns(NEW);
    const t = await c.ticket({ goLiveWait: null, watchTrigger: "server_update", watchingFor: "the next server update" });
    await c.scheduler.notify(c.dev.id, { ticketId: t.id, reason: AFTER_MERGE_REASON, priority: 3, note: "It is live now. Report pass or fail for each check." });
    await wakeWatchers(c.db, c.notify, "server_update", "server update ended");
    const ws = await c.liveWakes(t.id);
    expect(ws).toHaveLength(1);
    expect(ws[0]!.note).toContain("It is live now");
    expect(ws[0]!.note).toContain("Your watch fired");
  });
});

describe("BOS-4355: a queued after-merge wake is dropped when an open card covers its checks", () => {
  it("drops the wake when an open card covers every remaining unreported after-merge criterion", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket({ criteria: ["Review passes", LIVE], note: "1 pass: reviewed" });
    await c.db.insert(decisions).values({
      companyId: c.company.id,
      kind: "question",
      question: "Does the panel show the host?",
      options: ["Yes, it does", "No, it does not"],
      recommendedOption: "Yes, it does",
      raisedByAgentId: c.dev.id,
      context: { type: "question", ticketId: t.id, criterionIndexes: [1], optionVerdicts: { "Yes, it does": "pass", "No, it does not": "fail" } },
    });
    await c.scheduler.notify(c.dev.id, { ticketId: t.id, reason: AFTER_MERGE_REASON, priority: 3, note: "It is live now. Report pass or fail for each check." });
    await c.scheduler.tick();
    const [w] = await c.liveWakes(t.id);
    expect(w!.status).toBe("dropped");
    expect(w!.statusReason).toBe(COVERED_AFTER_MERGE_DROP_WHY);
    expect(c.commands.filter((x) => x.agentId === c.dev.id)).toEqual([]);
  });

  it("keeps the wake when the open card covers only some of the unreported checks", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket({ criteria: [LIVE, LIVE2], note: null });
    await c.db.insert(decisions).values({
      companyId: c.company.id,
      kind: "question",
      question: "Does the first live check pass?",
      options: ["Yes, it does", "No, it does not"],
      recommendedOption: "Yes, it does",
      raisedByAgentId: c.dev.id,
      context: { type: "question", ticketId: t.id, criterionIndexes: [0], optionVerdicts: { "Yes, it does": "pass", "No, it does not": "fail" } },
    });
    await c.scheduler.notify(c.dev.id, { ticketId: t.id, reason: AFTER_MERGE_REASON, priority: 3, note: "It is live now. Report pass or fail for each check." });
    await c.scheduler.tick();
    const [w] = await c.liveWakes(t.id);
    expect(w!.status).not.toBe("dropped");
    expect(c.commands.some((x) => x.agentId === c.dev.id)).toBe(true);
  });
});
