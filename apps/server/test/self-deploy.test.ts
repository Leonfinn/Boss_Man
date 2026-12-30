import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { DEPLOY_STATUS_RESULTS, DEPLOY_UNCHANGED_REASON, diagnosisTitle, selfDeployService, updateNoticeTitle } from "../src/services/self-deploy.js";
import { currentHold, FAILED_UPDATE_REASON, linkHold, releaseHold } from "../src/services/owner-holds.js";
import { wakeWatchers } from "../src/services/watch-triggers.js";
import { setOwnerTodoFacts } from "../src/services/decisions.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { commandProblem, lintOwnerSteps, parseStep, sh, step } from "../src/services/steps.js";
import { moveTicket } from "../src/services/ticket-moves.js";
import { STARTED_ON_WAKE, systemMoveTicket } from "../src/services/ticket-transition.js";
import { agents, companies, activity, decisions, notifications, ownerHolds, projects, runners, runs, settings, tickets, updateHolds, wakes } from "../src/db/schema.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  if (ctx?.dir) await rm(ctx.dir, { recursive: true, force: true });
  ctx = undefined;
});

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
// What the host reports about itself (BOS-269): a deliberately non-default install, blue/green with green live.
const LAYOUT = { srcDir: "/srv/bm/src", deployerDir: "/srv/bm/deployer", bluegreen: true, liveColour: "green" };

async function setup(opts: { deployer?: boolean; launcher?: boolean } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "bm-deployer-"));
  await mkdir(path.join(dir, "inbox"));
  await mkdir(path.join(dir, "outbox"));
  // What the host recorded about itself (BOS-427): its name goes on every command block.
  // BOS-990: it reports a deployer script that is the live version, so no "copy the deployer script" card is raised here.
  await writeFile(path.join(dir, "outbox", "host.json"), JSON.stringify({ version: 1, name: "nas01", writtenAt: "2026-10-20T12:00:00Z", ownership: [], deployer: { scriptSha: "1".repeat(64), repoSha: "1".repeat(64) } }));
  // The app uses a counting handle on the same database, so a test can prove a pass made no queries (BOS-414).
  const made: string[] = [];
  const logQuery = { logQuery: (sql: string) => made.push(sql) };
  const { db, close } = await openPglite(undefined, logQuery);
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, deployerDir: opts.deployer === false ? undefined : dir, ...(opts.launcher ? { launcher: { url: "http://launcher.test:3105", keyFile: "/nonexistent/launcher-key" } } : {}) });
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  await req("POST", "/api/companies", { name: "App Co" });
  // The poller skips a pass when a file keeps its size and mtime (BOS-414), and a file system stamps mtime
  // to a coarse tick: two same-sized writes within one tick looked untouched (BOS-560). Each write gets
  // its own mtime, a second later than the last, so a rewrite is always a change, however fast the runner.
  let stamp = Date.now() / 1000;
  const outbox = async (name: string, body: unknown) => {
    const file = path.join(dir, "outbox", name);
    await writeFile(file, JSON.stringify(body));
    stamp += 1;
    await utimes(file, stamp, stamp);
  };
  const available = (over: Record<string, unknown> = {}) =>
    outbox("available.json", { version: 1, checkedAt: "2026-10-20T12:00:00Z", deployed: A, tip: B, commits: [{ sha: B, subject: "Add rate limiting" }], paths: ["apps/server/src/x.ts"], infraPaths: [], runnerChanged: false, ...over });
  const status = (over: Record<string, unknown>) =>
    outbox("status.json", { id: "", target: "server", result: "deployed", message: "Deployed.", from_commit: A, to_commit: B, started: "2026-10-20T12:01:00Z", ended: "2026-10-20T12:03:00Z", backup: "", ...over });
  const open = async () => (await db.select().from(decisions).where(eq(decisions.status, "open"))).filter((d) => (d.context as { type: string }).type === "self_deploy");
  const todos = async () => (await db.select().from(decisions).where(eq(decisions.status, "open"))).filter((d) => (d.context as { type: string }).type === "owner_todo");
  return { ...built, db, close, dir, req, available, status, open, todos, made, outbox };
}

describe("self-deploy (docs/09-self-deploy.md)", () => {
  it("saves the ticked runner add-ons for the host script and keeps ids it carries (BOS-1583)", async () => {
    const c = (ctx = await setup());
    expect((await c.req("GET", "/api/self-deploy/runner-addons")).json()).toEqual({ enabled: true, saved: null, built: null });
    // What update-runner.sh recorded after its last build: one add-on, plus one this catalogue does not list.
    await writeFile(path.join(c.dir, "outbox", "runner-addons.built"), "agent-browser,future-thing\n");
    expect((await c.req("GET", "/api/self-deploy/runner-addons")).json()).toMatchObject({ saved: null, built: ["agent-browser", "future-thing"] });
    const put = await c.req("PUT", "/api/self-deploy/runner-addons", { ids: ["webkit", "webkit", "nope"] });
    // Unknown ids from the owner are dropped; the one already built and unknown here is carried, so nothing is lost.
    expect(put.json()).toEqual({ saved: ["future-thing", "webkit"] });
    expect(await readFile(path.join(c.dir, "inbox", "runner-addons"), "utf8")).toBe("future-thing,webkit\n");
    expect((await readdir(path.join(c.dir, "inbox"))).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    // Unticking everything saves an empty line: the plain image.
    expect((await c.req("PUT", "/api/self-deploy/runner-addons", { ids: [] })).json()).toEqual({ saved: ["future-thing"] });
  });

  it("Recent updates pages older rows with `before`, newest first (BOS-2277)", async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies);
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      const at = new Date(Date.UTC(2026, 9, 1 + i));
      const [d] = await c.db
        .insert(decisions)
        .values({ companyId: co!.id, kind: "question", tier: "owner", question: `u${i}`, options: ["Done"], recommendedOption: "Done", status: "answered", answeredAt: at, context: { type: "self_deploy", target: "server", commit: A, changes: [] } as never })
        .returning();
      ids.push(d!.id);
    }
    const newest = ids.slice().reverse(); // newest first
    const first = (await c.req("GET", "/api/self-deploy/history?limit=3")).json() as { id: string }[];
    expect(first.map((r) => r.id)).toEqual(newest.slice(0, 3));
    const next = (await c.req("GET", `/api/self-deploy/history?limit=10&before=${first[2]!.id}`)).json() as { id: string }[];
    expect(next.map((r) => r.id)).toEqual(newest.slice(3));
    const none = (await c.req("GET", `/api/self-deploy/history?before=${ids[0]}`)).json();
    expect(none).toEqual([]);
  });

  it("Recent updates settles old server rows with no result and counts the real changes (BOS-2549)", async () => {
    const c = (ctx = await setup());
    await c.available({});
    const [co] = await c.db.select().from(companies);
    const named = Array.from({ length: 20 }, (_, i) => ({ ticketId: `t${i}`, ref: `BOS-${i}`, title: `T${i}` }));
    const add = async (day: number, commit: string, update?: object) =>
      (await c.db.insert(decisions).values({ companyId: co!.id, kind: "question", tier: "owner", question: `u${day}`, options: ["Done"], recommendedOption: "Done", status: "answered", answeredAt: new Date(Date.UTC(2026, 9, day)), context: { type: "self_deploy", target: "server", commit, changes: ["a", "b"], ...(update ? { update } : {}) } as never }).returning())[0]!.id;
    const replaced = await add(1, "c".repeat(40));
    const live = await add(2, A, { changes: named, more: 18, total: 90 });
    const newest = await add(3, "d".repeat(40));
    const rows = (await c.req("GET", "/api/self-deploy/history?limit=10")).json() as { id: string; result: string | null; changes: number; shown: number; replacedBy: string | null }[];
    const by = (id: string) => rows.find((r) => r.id === id)!;
    expect(by(newest).result).toBe("unknown"); // nothing live names it (R59), so it never reads Waiting
    expect(by(live)).toMatchObject({ result: "deployed", changes: 38, shown: 20 });
    expect(by(replaced)).toMatchObject({ result: "replaced", replacedBy: A.slice(0, 8), changes: 2, shown: 2 });
  });

  // R59 (BOS-2571), the agreement test: a server row reads Waiting (result null) exactly when a live record names its id.
  describe("Recent updates: Waiting only while a live record names the row (R59)", () => {
    type Row = { id: string; result: string | null; replacedBy: string | null };
    const rowsOf = async (c: Awaited<ReturnType<typeof setup>>) => (await c.req("GET", "/api/self-deploy/history?limit=10")).json() as Row[];
    const addCard = async (c: Awaited<ReturnType<typeof setup>>, day: number, commit: string, result?: object) => {
      const [co] = await c.db.select().from(companies);
      return (await c.db.insert(decisions).values({ companyId: co!.id, kind: "question", tier: "owner", question: `u${day}`, options: ["Done"], recommendedOption: "Done", status: "answered", answeredAt: new Date(Date.UTC(2026, 9, day)), context: { type: "self_deploy", target: "server", commit, changes: [], ...(result ? { result } : {}) } as never }).returning())[0]!.id;
    };
    const live = { deploy_wait: "wait row", held: "held row", inbox: "inbox request", host: "host status running" } as const;
    // The newest card is the only one that can still be waiting; an older one with nothing live is settled, never Waiting.
    for (const [kind, name] of Object.entries(live)) {
      it(`${name} names the card: Waiting; the same card without it: unknown`, async () => {
        const c = (ctx = await setup());
        await c.available({});
        const id = await addCard(c, 5, C);
        expect((await rowsOf(c)).find((r) => r.id === id)!.result).toBe("unknown");
        if (kind === "deploy_wait") await c.db.insert(settings).values({ key: "deploy_wait", value: { decisionId: id } });
        if (kind === "held") await c.db.insert(settings).values({ key: "self_deploy_held_server", value: { id, commit: C, since: "2026-10-05T00:00:00Z" } });
        if (kind === "inbox") await writeFile(path.join(c.dir, "inbox", "request.json"), JSON.stringify({ id, target: "server", commit: C }));
        if (kind === "host") await c.status({ id, target: "server", result: "running", ended: "" });
        expect((await rowsOf(c)).find((r) => r.id === id)!.result).toBeNull();
      });
    }
    // Table over every way a server update ends: what the card carries, and what its row must read (never Waiting).
    // Each stored end is written by a path tested where it happens (deploy-wait.test.ts: cancel, take-back, unsent, replace in
    // wait; here: replace while held); this table checks that Recent updates reads each one.
    const endings: { name: string; result?: object; liveCommit?: boolean; want: string }[] = [
      { name: "cancelled while waiting", result: { result: "cancelled", message: "m", at: "2026-10-05T00:00:00Z" }, want: "cancelled" },
      { name: "request taken back after send", result: { result: "cancelled", message: "taken back", at: "2026-10-05T00:00:00Z" }, want: "cancelled" },
      { name: "wait ended unsent", result: { result: "not_sent", message: "m", at: "2026-10-05T00:00:00Z" }, want: "not_sent" },
      { name: "replaced in the wait", result: { result: "replaced", message: "m", at: "2026-10-05T00:00:00Z", by: "x" }, want: "replaced" },
      { name: "replaced while held", result: { result: "replaced", message: "m", at: "2026-10-05T00:00:00Z", by: "x" }, want: "replaced" },
      { name: "host deployed it", liveCommit: true, want: "deployed" },
      { name: "nothing records an end", want: "unknown" },
    ];
    for (const e of endings) {
      it(`ending '${e.name}' reads ${e.want}, never Waiting`, async () => {
        const c = (ctx = await setup());
        await c.available({});
        if (e.want !== "unknown") await addCard(c, 9, B); // a newer card exists (the row is not the newest), except where the row must read unknown
        const id = await addCard(c, 5, e.liveCommit ? A : C, e.result);
        const row = (await rowsOf(c)).find((r) => r.id === id)!;
        expect(row.result).toBe(e.want);
      });
    }
    it("a host status overwritten by another id (ack-/health-) does not keep a row Waiting", async () => {
      const c = (ctx = await setup());
      await c.available({});
      const id = await addCard(c, 5, C);
      await c.status({ id: `ack-${id}`, target: "server", result: "running", ended: "" });
      expect((await rowsOf(c)).find((r) => r.id === id)!.result).toBe("unknown");
    });
    it("stored ends win: cancelled, not sent and replaced read as such, and a replaced row names the newer commit", async () => {
      const c = (ctx = await setup());
      await c.available({});
      const newer = await addCard(c, 9, B);
      const cancelled = await addCard(c, 5, C, { result: "cancelled", message: "m", at: "2026-10-05T00:00:00Z" });
      const notSent = await addCard(c, 6, C, { result: "not_sent", message: "m", at: "2026-10-06T00:00:00Z" });
      const replaced = await addCard(c, 7, C, { result: "replaced", message: "m", at: "2026-10-07T00:00:00Z", by: newer });
      const rows = await rowsOf(c);
      const by = (id: string) => rows.find((r) => r.id === id)!;
      expect(by(cancelled).result).toBe("cancelled");
      expect(by(notSent).result).toBe("not_sent");
      expect(by(replaced)).toMatchObject({ result: "replaced", replacedBy: B.slice(0, 8) });
    });
  });

  it("refuses to save add-ons when self-deploy is not set up (BOS-1583)", async () => {
    const c = (ctx = await setup({ deployer: false }));
    expect((await c.req("GET", "/api/self-deploy/runner-addons")).json()).toMatchObject({ enabled: false });
    expect((await c.req("PUT", "/api/self-deploy/runner-addons", { ids: ["webkit"] })).statusCode).toBe(409);
  });

  it("tells the owner a refused runner update is only a note, in plain words (BOS-364)", async () => {
    const c = (ctx = await setup());
    await c.status({ id: randomUUID(), target: "runner", result: "rejected", message: "The runners were not updated. Nothing is broken and nothing needs doing now.", to_commit: B, ended: "2026-10-20T12:03:00Z" });
    await c.selfDeploy.sync();
    expect((await c.db.select().from(notifications))[0]).toMatchObject({ level: "note", title: expect.stringContaining("Runner update not started") });
  });

  describe("the staging line on a deploy card (BOS-1472)", () => {
    const stagingResult = (over: Record<string, unknown>) => ({ id: randomUUID(), target: "staging", result: "deployed", message: "Staging runs it.", to_commit: B, started: "2026-10-20T12:00:00Z", ended: "2026-10-20T12:05:00Z", at: "2026-10-20T12:05:00Z", smoke: "passed", ...over });
    const cardFor = async (c: Awaited<ReturnType<typeof setup>>) => {
      await c.available();
      await c.selfDeploy.sync();
      const [d] = await c.open();
      return d!.question;
    };

    it("says not checked when staging has nothing for this commit", async () => {
      const c = (ctx = await setup());
      expect(await cardFor(c)).toContain("Staging: not checked.");
    });

    it("says passed on the commit when staging deployed exactly it and every smoke check passed", async () => {
      const c = (ctx = await setup());
      await writeFile(path.join(c.dir, "outbox", "staging-status.json"), JSON.stringify(stagingResult({})));
      expect(await cardFor(c)).toContain(`Staging: passed on ${B.slice(0, 8)}.`);
    });

    it("asks staging to check the commit once when a card is open, and keeps the card's line true to the result", async () => {
      const c = (ctx = await setup());
      const request = path.join(c.dir, "inbox", "staging-request.json");
      await c.selfDeploy.stagingTick(); // lane off: nothing is asked
      await writeFile(path.join(c.dir, "outbox", "staging-lane.json"), JSON.stringify({ configured: "true" }));
      await cardFor(c);
      await c.selfDeploy.stagingTick();
      expect(JSON.parse(await readFile(request, "utf8"))).toMatchObject({ target: "staging", commit: B });
      expect((await c.open())[0]!.question).toMatch(/Staging: being checked now/);
      await rm(request); // the host took it
      await c.selfDeploy.stagingTick(); // asked once per commit
      await expect(readFile(request, "utf8")).rejects.toThrow();
      await writeFile(path.join(c.dir, "outbox", "staging-status.json"), JSON.stringify(stagingResult({})));
      await c.selfDeploy.stagingTick();
      const q = (await c.open())[0]!.question;
      expect(q).toContain(`Staging: passed on ${B.slice(0, 8)}.`);
      expect(q.match(/Staging:/g)).toHaveLength(1);
    });

    it("names the failed checks, and says not checked on this commit when staging runs another one", async () => {
      const c = (ctx = await setup());
      await writeFile(path.join(c.dir, "outbox", "staging-status.json"), JSON.stringify(stagingResult({ smoke: "failed", failed_checks: "board, signin" })));
      expect(await cardFor(c)).toContain(`Staging: failed on ${B.slice(0, 8)} (board, signin).`);
      const d = (ctx = await setup());
      await writeFile(path.join(d.dir, "outbox", "staging-status.json"), JSON.stringify(stagingResult({ to_commit: A })));
      expect(await cardFor(d)).toContain(`not checked on this commit (staging runs ${A.slice(0, 8)})`);
    });
  });

  it("does not offer again a commit the host just refused as no longer the tip, until the host rewrites the offer", async () => {
    const c = (ctx = await setup());
    await c.status({ id: randomUUID(), result: "rejected", message: "Rejected: not the tip of main.", to_commit: B, ended: "2026-10-20T12:03:00Z" });
    await c.available({ checkedAt: "2026-10-20T12:00:00Z" });
    await c.selfDeploy.sync();
    expect(await c.open()).toHaveLength(0);
    await c.available({ checkedAt: "2026-10-20T12:04:00Z" });
    await c.selfDeploy.sync();
    expect(await c.open()).toHaveLength(1);
  });

  it("does not offer the commit it just deployed while the host's offer still names it", async () => {
    const c = (ctx = await setup());
    await c.status({ id: randomUUID(), result: "deployed", to_commit: B, ended: "2026-10-20T12:03:00Z" });
    await c.available({ checkedAt: "2026-10-20T12:00:00Z" });
    await c.selfDeploy.sync();
    expect(await c.open()).toHaveLength(0);
  });

  // BOS-2755: on 26 Nov a server update with a wrap-up went in and woke none of the tickets watching for one.
  it("wakes the server_update watchers once when a server update ends, naming it and the wrap-up pressed for it", async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies).limit(1);
    const [ceo] = await c.db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, co!.id), eq(agents.role, "ceo")));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
    const watch = (number: number, watchingFor: string, watchTrigger: string | null) => c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `watcher ${number}`, number, assigneeAgentId: ceo!.id, systemState: "watching", mergeCommit: A, watchingFor, watchTrigger }).returning();
    const [byTrigger] = await watch(801, "the next server update", "server_update");
    // A watch set before the trigger existed names the update only in words (BOS-3707: words never wake a watch).
    const [byWords] = await watch(802, "the next real server update where the owner presses Ask agents to wrap up", null);
    const [runnerOnly] = await watch(803, "the runner swap", "runner_update");
    await watch(804, "a week with no new stuck alerts", null);
    const [onMain] = await watch(805, "a GitHub release", "github_main_failed");
    // The owner's wrap-up for it had already lifted (it lifts when the server is in) before the host's "ended" is read.
    await c.db.insert(updateHolds).values({ startedAt: new Date("2026-10-20T12:00:30Z"), kind: "wrapup", reason: "asking agents to wrap up for the server update", endedAt: new Date("2026-10-20T12:02:40Z"), events: [{ at: "2026-10-20T12:00:30Z", text: "Wrap-up tied to: the server update (approved)" }, { at: "2026-10-20T12:00:30Z", text: "Wrap-up banner said: Wrapping up for the server update you approved at 11:58 UTC." }, { at: "2026-10-20T12:02:40Z", text: "Wrap-up lifted (update live): Wrap-up over" }, { at: "2026-10-20T12:00:31Z", text: "Stop-and-update-now chosen: runs still going are stopped" }] });
    const woken = async () => (await c.db.select().from(wakes)).filter((x) => x.reason === "watch trigger");
    await c.status({ id: randomUUID(), result: "deployed", to_commit: B });
    await c.selfDeploy.sync();
    await c.selfDeploy.sync();
    const first = await woken();
    // BOS-3707: the watch that names the update only in words is not woken (it was, by every server and runner update).
    expect(byWords!.id).not.toBe(byTrigger!.id);
    expect(first.map((w) => w.ticketId)).toEqual([byTrigger!.id]);
    expect(first[0]!.note).toContain('a server update ended (server update to bbbbbbbb ended "deployed" from 12:01 UTC to 12:03 UTC on 2026-10-20; a wrap-up was pressed for it (asked 12:00 UTC) Recorded wrap-up lines:');
    // BOS-2811: the woken agent is given the recorded lines to quote, and only the wrap-up ones.
    expect(first[0]!.note).toContain("[12:00 UTC: Wrap-up tied to: the server update (approved)] [12:00 UTC: Wrap-up banner said: Wrapping up for the server update you approved at 11:58 UTC.] [12:02 UTC: Wrap-up lifted (update live): Wrap-up over]");
    expect(first[0]!.note).not.toContain("Stop-and-update-now");
    // A failed runner build ends the runner update: its watchers are woken; a refused one is not an update.
    await c.status({ id: randomUUID(), target: "runner", result: "rejected", to_commit: B, ended: "2026-10-20T13:00:00Z" });
    await c.selfDeploy.sync();
    expect((await woken()).some((w) => w.ticketId === runnerOnly!.id)).toBe(false);
    await c.status({ id: randomUUID(), target: "runner", result: "failed", to_commit: B, started: "2026-10-20T14:00:00Z", ended: "2026-10-20T14:05:00Z" });
    await c.selfDeploy.sync();
    const runnerWake = (await woken()).find((w) => w.ticketId === runnerOnly!.id);
    expect(runnerWake?.note).toContain('runner update to bbbbbbbb ended "failed" from 14:00 UTC to 14:05 UTC on 2026-10-20; no wrap-up was pressed for it');
    // Neither update woke the ticket watching for something else; its own (older) event still wakes it, and only it.
    expect((await woken()).some((w) => w.ticketId === onMain!.id)).toBe(false);
    const before = (await woken()).length;
    expect(await wakeWatchers(c.db, (agentId, input) => c.scheduler.notify(agentId, input), "github_main_failed", "ci → test on main")).toBe(1);
    const after = await woken();
    expect(after).toHaveLength(before + 1);
    expect(after.some((w) => w.ticketId === onMain!.id)).toBe(true);
  });

  it("raises one owner decision when main moves, and approving it writes the request file", async () => {
    const c = (ctx = await setup());
    await c.available({ commits: [{ sha: B, subject: "Add rate limiting" }], paths: ["apps/server/src/x.ts", "apps/server/drizzle/0049_x.sql", "apps/server/drizzle/meta/_journal.json", "apps/server/drizzle/meta/0049_snapshot.json"] });
    await c.selfDeploy.sync();
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect(d!.question).toContain("1 change is ready (including 1 database migration).");
    expect(await c.open()).toHaveLength(1);
    expect(d).toMatchObject({ tier: "owner", options: ["Deploy", "Leave it for now"], recommendedOption: "Deploy", context: { type: "self_deploy", target: "server", commit: B, fromCommit: A } });
    expect((d!.context as { update: { total: number; otherCommits: string[] } }).update).toMatchObject({ total: 1, otherCommits: ["Add rate limiting"] });
    expect(await c.notes.syncDecisions()).toBe(1);
    expect((await c.db.select().from(notifications))[0]).toMatchObject({ level: "ask", decisionId: d!.id });

    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" })).statusCode).toBe(200);
    const files = await readdir(path.join(c.dir, "inbox"));
    // BOS-753: the checked merges go beside the request (an empty list here: nothing has merged in this test).
    expect(files.sort()).toEqual(["checked", "request.json"]);
    const body = JSON.parse(await readFile(path.join(c.dir, "inbox", "request.json"), "utf8"));
    expect(body).toMatchObject({ id: d!.id, target: "server", commit: B });
    expect(Object.keys(body).sort()).toEqual(["approvedBy", "commit", "id", "requestedAt", "target"]);
    // A request is already waiting for the host, so nothing new is raised or approved until it is taken.
    await c.available({ tip: C });
    await c.selfDeploy.sync();
    expect(await c.open()).toHaveLength(0);
  });

  it("gives the server and runner update cards Why lines that stay true while an approved update waits (BOS-3855)", async () => {
    const one = (ctx = await setup());
    await one.available();
    await one.selfDeploy.sync();
    expect((await one.open())[0]!.recommendedWhy).toBe("The merge queue is empty, so this is a good time to update.");

    const two = (ctx = await setup());
    await two.available({ commits: [{ sha: B, subject: "First fix" }, { sha: C, subject: "Second fix" }], paths: ["apps/server/src/a.ts", "apps/server/src/b.ts"] });
    await two.selfDeploy.sync();
    expect((await two.open())[0]!.recommendedWhy).toBe("The merge queue is empty, so this is a good time to update.");

    const plain = (ctx = await setup());
    await plain.available({ commits: [], paths: ["apps/server/src/x.ts"] });
    await plain.selfDeploy.sync();
    expect((await plain.open())[0]!.recommendedWhy).toBe("The merge queue is empty, so this is a good time to update.");

    // A runner card works out its state for the Why line on every raise, not only from the Settings button.
    const runnerCard = async (opts: { image: string | null; deployed: string; merges?: Array<[string, boolean]> }) => {
      const c = (ctx = await setup());
      const [co] = await c.db.select().from(companies).limit(1);
      const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
      let number = 3800;
      for (const [sha, touches] of opts.merges ?? []) {
        await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `Merge ${number}`, number: number, mergeCommit: sha, mergedAt: new Date(Date.UTC(2026, 10, 2, 10, number++)), touchesRunner: touches });
      }
      await c.db.insert(runners).values({ companyId: co!.id, tokenHash: "x", imageCommit: opts.image });
      await c.available({ deployed: opts.deployed, tip: opts.deployed });
      await c.selfDeploy.updateRunners();
      return (await c.open())[0]!;
    };

    const needed = await runnerCard({ image: A, deployed: B, merges: [[A, false], [B, true]] });
    expect(needed).toMatchObject({ context: { target: "runner" }, recommendedOption: "Update runners", recommendedWhy: "the runners are on older code; the new image is checked first" });
    expect(needed.recommendedWhy).not.toContain("get time to finish");

    const upToDate = await runnerCard({ image: B, deployed: B });
    expect(upToDate).toMatchObject({ context: { target: "runner" }, recommendedOption: "Not now", recommendedWhy: "the runners are already up to date, so they would come back with the same code" });

    const unknown = await runnerCard({ image: null, deployed: B });
    expect(unknown).toMatchObject({ context: { target: "runner" }, recommendedOption: "Update runners", recommendedWhy: "Boss Man can't tell if the runners are up to date; updating puts them on the version the server runs" });
  });

  it("lists only the cards a restart would reset on the update card, not every owner to-do (BOS-551)", async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies);
    const raise = (question: string, context: Record<string, unknown>) =>
      c.db.insert(decisions).values({ companyId: co!.id, kind: "question", tier: "owner", question, options: ["Done", "Skip"], recommendedOption: "Done", context: context as never }).returning();
    // A measurement the raising agent marked as reset by a restart: it must be done before the update.
    const [measure] = await raise("Read the memory figure", { type: "question", steps: ["Read the memory figure in Settings."], resetsOnRestart: true });
    // An unrelated setup card with steps: it must not clutter the update card.
    await raise("Turn on ntfy", { type: "question", steps: ["Open Settings → Add-ons → ntfy."] });
    // An update hand-apply to-do: it is itself an update, so leave it out.
    await c.db.insert(decisions).values({ companyId: co!.id, kind: "approval", tier: "owner", question: "Apply the last update by hand", options: ["Done"], recommendedOption: "Done", context: { type: "owner_todo", ofDecisionId: randomUUID(), steps: ["Apply it."], target: "server" } as never });

    await c.available({ commits: [{ sha: B, subject: "Add rate limiting" }], paths: ["apps/server/src/x.ts"] });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect((d!.context as { doAfter?: Array<{ decisionId: string; label: string }> }).doAfter).toEqual([{ decisionId: measure!.id, label: "Read the memory figure" }]);
  });

  it("a root-run script change with ROOT_SCRIPTS=approve is an ordinary Deploy card that names the files and says they run as administrator (BOS-2884)", async () => {
    const c = (ctx = await setup());
    await c.available({
      commits: [{ sha: B, subject: "Change the deployer" }],
      paths: ["scripts/host-deployer.sh", "scripts/daily-backup.sh"],
      rootScripts: "approve",
      rootPaths: ["scripts/host-deployer.sh", "scripts/daily-backup.sh"],
    });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    const ctxd = d!.context as { infra?: boolean; update?: { risks: string[] } };
    expect(ctxd.infra).toBeUndefined();
    expect(d!.options).toEqual(["Deploy", "Leave it for now"]);
    expect(d!.question).toContain("host-deployer.sh and daily-backup.sh");
    expect(d!.question).toContain("as administrator (root) on your server");
    expect(d!.question).toContain("old copy is put back");
    expect(ctxd.update!.risks.join(" ")).toContain("as administrator (root) on your server");
    // Every word, so a typo in the owner-facing sentence is caught (the double "in" of round 1).
    expect(d!.question).toContain("host-deployer.sh and daily-backup.sh. Deploy puts them in with the rest.");
    expect(d!.question).not.toMatch(/\b(\w+) \1\b/);
  });

  it("the phone Deploy card names only the root-run scripts up to phoneTip, not a later commit's (BOS-2975)", async () => {
    const c = (ctx = await setup());
    // Newest first: tip C (a hand change that also changes deploy.sh), phoneTip B (changes daily-backup.sh), D.
    const D = "d".repeat(40);
    const commits = [{ sha: C, subject: "Compose and deploy script" }, { sha: B, subject: "Backup script" }, { sha: D, subject: "Tidy" }];
    await c.available({
      tip: C, commits,
      paths: ["docker-compose.images.yml", "scripts/deploy.sh", "scripts/daily-backup.sh"],
      infraPaths: ["docker-compose.images.yml"],
      rootScripts: "approve",
      rootPaths: ["scripts/deploy.sh", "scripts/daily-backup.sh"],
      phoneTip: B, phonePaths: ["scripts/daily-backup.sh"], phoneRootPaths: ["scripts/daily-backup.sh"],
    });
    await c.selfDeploy.sync();
    const cards = await c.open();
    const phone = cards.find((d) => (d.context as { commit: string }).commit === B)!;
    expect(phone.options).toContain("Deploy");
    expect(phone.question).toContain("daily-backup.sh");
    expect(phone.question).not.toContain("deploy.sh and");
    expect(phone.question).not.toMatch(/scripts\/deploy\.sh|\bdeploy\.sh\b(?!\w)/);
    expect((phone.context as { update: { risks: string[] } }).update.risks.join(" ")).not.toMatch(/\bdeploy\.sh\b/);
  });

  it("an older host without phoneRootPaths: the phone card keeps only the root-run scripts inside its own paths (BOS-2975)", async () => {
    const c = (ctx = await setup());
    const D = "d".repeat(40);
    const commits = [{ sha: C, subject: "Compose and deploy script" }, { sha: B, subject: "Backup script" }, { sha: D, subject: "Tidy" }];
    await c.available({
      tip: C, commits,
      paths: ["docker-compose.images.yml", "scripts/deploy.sh", "scripts/daily-backup.sh"],
      infraPaths: ["docker-compose.images.yml"],
      rootScripts: "approve",
      rootPaths: ["scripts/deploy.sh", "scripts/daily-backup.sh"],
      phoneTip: B, phonePaths: ["scripts/daily-backup.sh"],
    });
    await c.selfDeploy.sync();
    const cards = await c.open();
    const phone = cards.find((d) => (d.context as { commit: string }).commit === B)!;
    expect(phone.question).toContain("daily-backup.sh");
    expect(phone.question).not.toMatch(/\bdeploy\.sh\b/);
  });

  it("while the host's schedule does not run the run wrapper,the card stays on the by-hand path and says the one step that turns approve on (BOS-2884)", async () => {
    const c = (ctx = await setup());
    await c.available({
      commits: [{ sha: B, subject: "Change the deployer" }],
      paths: ["scripts/host-deployer.sh"],
      infraPaths: ["scripts/host-deployer.sh"],
      rootScripts: "hand",
      rootReason: "the run wrapper (deployer-run.sh) is not what the schedule runs yet, so a bad new deployer copy would have no way back",
      rootPaths: ["scripts/host-deployer.sh"],
      deployerDir: "/srv/example/deployer",
    });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    const ctxd = d!.context as { infra?: boolean; update?: { risks: string[] } };
    expect(ctxd.infra).toBe(true);
    const risks = ctxd.update!.risks.join(" ");
    expect(risks).toContain("change the command of the server's every-minute deployer job to /srv/example/deployer/deployer-run.sh");
    expect(risks).not.toContain("{{");
    expect(risks).toContain("System > Advanced > Cron Jobs");
    expect(risks).toContain("not yet confirmed on TrueNAS");
    expect(risks).not.toContain("docs/09");
    expect(ctxd.update!.risks.join(" ")).toContain("no way back");
  });

  it("tells the owner once, naming the failed version, when the wrapper put the old deployer copy back (BOS-2884)", async () => {
    const c = (ctx = await setup());
    await c.available({});
    await c.outbox("self-update.json", { result: "restored", failedCommit: B, reason: "the new copy exited with 3", restoredAt: "2026-10-20T12:10:00Z" });
    await c.selfDeploy.sync();
    await c.selfDeploy.sync();
    const told = (await c.db.select().from(notifications)).filter((n) => n.title.includes("old one is back"));
    expect(told).toHaveLength(1);
    expect(told[0]!.body).toContain(B.slice(0, 8));
    expect(told[0]!.body).toContain("exited with 3");
    // Nothing for the owner to do: a flag, not a page to their phone (the team fixes it).
    expect(told[0]!.level).toBe("flag");
    expect(told[0]!.body).not.toContain("Nothing for you to do");
  });

  it("an older host (no rootScripts) keeps the by-hand card for a root-run script change (BOS-2884)", async () => {
    const c = (ctx = await setup());
    await c.available({ commits: [{ sha: B, subject: "Change the deployer" }], paths: ["scripts/host-deployer.sh"], infraPaths: ["scripts/host-deployer.sh"] });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect((d!.context as { infra?: boolean }).infra).toBe(true);
    expect(d!.question).not.toContain("as administrator");
  });

  it("names the merged tickets and what changes the risk, on the card and the to-do (BOS-213)", async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const [t191] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "rebuild-live.sh waits on hosts without node", number: 191 }).returning();
    const [t200] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Plan page titles are cut off", number: 200 }).returning();
    await c.available({
      commits: [
        { sha: C, subject: `Merge "rebuild-live.sh waits on hosts without node" (${t191!.id})` },
        { sha: B, subject: `Merge "Plan page titles are cut off" (${t200!.id})` },
        { sha: A, subject: "Bump a dependency" },
      ],
      paths: ["scripts/rebuild-live.sh", "apps/server/drizzle/0050_x.sql", "apps/launcher/src/main.ts", "scripts/host-deployer.sh", "apps/runner/Dockerfile"],
      infraPaths: ["scripts/rebuild-live.sh", "scripts/host-deployer.sh"],
      runnerChanged: true,
    });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    type Update = { from: string; to: string; total: number; files: number; changes: Array<{ ticketId: string; ref: string; title: string }>; otherCommits: string[]; handBecause?: string; handFiles?: string[]; handEffect?: "server" | "deployer" | "both"; needsDeployerCopy?: boolean; needsRunnerUpdate?: boolean; risks: string[] };
    const update = (d!.context as { update: Update }).update;
    expect(update).toMatchObject({
      from: A,
      to: B,
      total: 3,
      files: 5,
      changes: [
        { ticketId: t191!.id, ref: "BOS-191", title: "rebuild-live.sh waits on hosts without node" },
        { ticketId: t200!.id, ref: "BOS-200", title: "Plan page titles are cut off" },
      ],
      otherCommits: ["Bump a dependency"],
    });
    expect(update.handBecause).toContain("scripts/rebuild-live.sh");
    expect(update.handFiles).toEqual(["scripts/rebuild-live.sh", "scripts/host-deployer.sh"]);
    expect(update.handEffect).toBe("both");
    expect(update.needsDeployerCopy).toBe(true);
    expect(update.needsRunnerUpdate).toBe(true);
    expect(update.risks.join(" ")).toContain("database migration");
    expect(update.risks.join(" ")).toContain("host-deployer.sh");
    expect(update.risks.join(" ")).toContain("launcher");
    expect(update.risks.join(" ")).toContain("runner");
    // The steps are on the approval card before it is approved (BOS-213).
    expect((d!.context as { handSteps: string[] }).handSteps.length).toBeGreaterThan(0);
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Approve" });
    const [todo] = await c.todos();
    expect((todo!.context as { update: Update }).update).toEqual(update);
  });

  it("a newer server update card covers the older hand-apply to-do and lists the tickets it carries (BOS-683, DR-036)", async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const [t490] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "rebuild-live.sh fix", number: 490 }).returning();
    // An older server hand-apply to-do is open: its commit (C) was approved but never applied.
    await c.db.insert(decisions).values({ companyId: co!.id, kind: "question", tier: "owner", question: "Apply the last update by hand", options: ["Done"], recommendedOption: "Done", dedupeKey: `owner-todo:self-deploy:${C}`, context: { type: "owner_todo", ofDecisionId: randomUUID(), steps: ["Apply it."], target: "server", commit: C, fromCommit: A } as never });
    // Main moves again, carrying BOS-490, and the host offers the newer commit by hand.
    await c.available({ deployed: A, tip: B, commits: [{ sha: B, subject: `Merge "rebuild-live.sh fix" (${t490!.id})` }], paths: ["scripts/rebuild-live.sh"], infraPaths: ["scripts/rebuild-live.sh"] });
    await c.selfDeploy.sync();
    // The new card is raised, and it names the ticket it carries.
    const [card] = await c.open();
    expect(card!.question).toContain("BOS-490: rebuild-live.sh fix");
    // The older to-do is gone from the owner's queue, having been marked covered by the newer card.
    const [remaining] = await c.todos();
    expect(remaining).toBeUndefined();
    const answered = (await c.db.select().from(decisions)).find((d) => (d.context as { type: string; commit?: string }).type === "owner_todo" && (d.context as { commit?: string }).commit === C);
    expect(answered!.status).toBe("answered");
    expect(answered!.answer).toContain(`Covered by the newer update card ("Apply this update on the machine that runs Boss Man")`);
    expect(answered!.answer).toContain("BOS-490");
  });

  it("shows the first 20 tickets and says how many more there are (BOS-213)", async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const commits: Array<{ sha: string; subject: string }> = [];
    for (let i = 1; i <= 21; i++) {
      const [t] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `Change ${i}`, number: 300 + i }).returning();
      commits.push({ sha: `${i}`.padStart(40, "0"), subject: `Merge "Change ${i}" (${t!.id})` });
    }
    await c.available({ commits, paths: ["apps/server/src/x.ts"] });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    const update = (d!.context as { update: { total: number; changes: unknown[]; more: number } }).update;
    expect(update.total).toBe(21);
    expect(update.changes).toHaveLength(20);
    expect(update.more).toBe(1);
  });

  // BOS-1826: the host sent only the newest 30 commits, so the card said "30 changes" however many were waiting, and a
  // live fix further back lost its urgent heading. The host now sends the whole range; this pins that the server counts
  // and reads all of it: 120 commits, a live fix at the 45th, and every commit counted once as a ticket or another commit.
  it("counts and heads a range of 120 commits, a live fix at the 45th still heading the card (BOS-1826)", async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const commits: Array<{ sha: string; subject: string }> = [];
    const sha = () => (commits.length + 1).toString(16).padStart(40, "0");
    const ids: string[] = [];
    for (let i = 1; i <= 25; i++) {
      const [t] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `Change ${i}`, number: 1000 + i, ...(i === 12 ? { fixesLive: "the board is blank" } : {}) }).returning();
      ids.push(t!.id);
      commits.push({ sha: sha(), subject: `Merge "Change ${i}" (${t!.id})` });
      for (let k = 1; k <= 3; k++) commits.push({ sha: sha(), subject: `Step ${k} of change ${i}` });
    }
    commits.push({ sha: sha(), subject: `Merge "Change 2" (${ids[1]})` }); // a ticket merged a second time
    while (commits.length < 120) commits.push({ sha: sha(), subject: `Bump ${commits.length}` });
    expect(commits.findIndex((x) => x.subject.includes(ids[11]!))).toBe(44);
    await c.available({ commits, paths: ["scripts/rebuild-live.sh", "apps/server/src/x.ts"], infraPaths: ["scripts/rebuild-live.sh"] });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    type U = { total: number; changes: unknown[]; more: number; otherCommits: string[]; otherMore?: number };
    const u = (d!.context as { update: U }).update;
    expect(u.total).toBe(120);
    expect(u.changes).toHaveLength(20);
    expect(u.more).toBe(5);
    expect(u.otherCommits).toHaveLength(30);
    expect(u.otherMore).toBe(65);
    // Every commit is counted once: 25 tickets, plus 95 others (75 branch steps, the repeat merge, 19 bumps).
    expect(u.changes.length + u.more + u.otherCommits.length + u.otherMore!).toBe(u.total);
    const heading = "Urgent: contains the fix for the board is blank (BOS-1012)";
    expect(d!.question.split("\n\n")[0]).toBe(`${heading}.`);
    // The card that clears an older one names 10 tickets and counts the other 15, not only those past the 20th.
    expect(d!.question).toContain("BOS-1010: Change 10; and 15 more.");
    // Main moves on by one commit: the fix is still in the range, so the new card is headed again but is a repeat.
    await c.available({ tip: C, commits: [{ sha: C, subject: "Tidy a comment" }, ...commits], paths: ["scripts/rebuild-live.sh"], infraPaths: ["scripts/rebuild-live.sh"] });
    await c.selfDeploy.sync();
    const [d2] = await c.open();
    expect(d2!.id).not.toBe(d!.id);
    expect((d2!.context as { urgent?: { heading: string; repeat?: boolean } }).urgent).toMatchObject({ heading, repeat: true });
    expect((d2!.context as { update: U }).update.total).toBe(121);
  });

  it("will not take a second approval while a deploy is running, and withdraws a question main has outrun", async () => {
    const c = (ctx = await setup());
    await c.available();
    await c.selfDeploy.sync();
    const [first] = await c.open();
    await c.available({ tip: C });
    await c.selfDeploy.sync();
    const [second] = await c.open();
    expect(second!.id).not.toBe(first!.id);
    expect((await c.db.select().from(decisions).where(eq(decisions.id, first!.id)))[0]!.status).toBe("withdrawn");
    await c.status({ id: second!.id, result: "running", message: "Running", ended: "" });
    const r = await c.req("POST", `/api/decisions/${second!.id}/answer`, { answer: "Deploy" });
    expect(r.statusCode).toBe(422);
    expect(r.json().message).toContain("running");
    expect((await readdir(path.join(c.dir, "inbox"))).length).toBe(0);
  });

  it("tells the owner how it went once, and offers the runner update as its own decision", async () => {
    const c = (ctx = await setup());
    await c.available({ runnerChanged: true, commits: [{ sha: B, subject: 'Merge "Plan: rate limits" (x)' }, { sha: A, subject: "Add rate limiting" }] });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" });
    await rm(path.join(c.dir, "inbox", "request.json"));
    await c.status({ id: d!.id, result: "deployed", message: "Deployed aaaaaaaa to bbbbbbbb." });
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
    await c.selfDeploy.sync();
    const told = await c.db.select().from(notifications);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ level: "note", title: `Boss Man updated with 2 changes (${B.slice(0, 8)})`, decisionId: null, body: "Deployed aaaaaaaa to bbbbbbbb.\n\nWhat changed:\n- Add rate limiting" });
    expect((await c.db.select().from(decisions).where(eq(decisions.id, d!.id)))[0]!.context).toMatchObject({ result: { result: "deployed" } });
    const [runner] = await c.open();
    expect(runner).toMatchObject({ options: ["Update runners", "Not now"], context: { type: "self_deploy", target: "runner", commit: B } });
    expect(runner!.question).toContain(`This rebuilds the runner containers from the version Boss Man runs (${B.slice(0, 8)}); the server itself doesn't change.`);
    // BOS-1805: the host's offer (here still listing "Add rate limiting") is what the next SERVER deploy brings; the runner
    // image is built from the live commit, so the runner card never lists that range as its own.
    expect((runner!.context as { update?: unknown; changes?: unknown }).update).toBeUndefined();
    expect((runner!.context as { changes?: unknown }).changes).toBeUndefined();
    expect((await c.req("POST", `/api/decisions/${runner!.id}/answer`, { answer: "Update runners" })).statusCode).toBe(200);
    expect(JSON.parse(await readFile(path.join(c.dir, "inbox", "request.json"), "utf8"))).toMatchObject({ target: "runner", commit: B });
    expect((await c.req("GET", "/api/self-deploy")).json()).toMatchObject({ enabled: true, pending: true, status: { result: "deployed" } });
  });

  // BOS-835 / BOS-3980: merge checks run in the runner, so a server update alone leaves them on old code (BOS-690's
  // renumbering was on main and live on the server, yet BOS-619 and BOS-708 still bounced). BOS-3720: on the one-click
  // Deploy card the point lives in the question's own "after the trial" sentence, not in a repeated risk line, and the
  // card no longer says "separate approval after this" or "Boss Man raises that card after the trial".
  it("names Build and update runners and stale merge checks in the question on a server card whose update changes runner code", async () => {
    const c = (ctx = await setup());
    await c.available({ runnerChanged: true });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect(d!.question).toContain("Settings → Server and runner → Updates → Build and update runners");
    expect(d!.question).toContain("merge checks keep running the old code");
    expect(d!.question).not.toContain("merge gate");
    expect(d!.question).not.toContain("separate approval after this");
    expect(d!.question).not.toContain("Boss Man raises that card after the trial");
    expect(d!.options).toEqual(["Deploy, then update runners after the trial", "Deploy", "Leave it for now"]);
  });

  it("says nothing about the runners on a server card whose update leaves runner code alone", async () => {
    const c = (ctx = await setup());
    await c.available({ runnerChanged: false });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect(d!.question).not.toContain("Build and update runners");
    expect(d!.question).not.toContain("merge gate");
    expect(d!.question).not.toContain("merge checks");
    const risks = (d!.context as { update: { risks: string[] } }).update.risks;
    expect(risks.some((r) => r.includes("merge gate") || r.includes("merge checks") || r.includes("Build and update runners"))).toBe(false);
  });

  // QA (BOS-848): the hand-apply card is built on another branch of the same code, and the runner's own card must not repeat the line.
  it("names stale merge checks in the risks of a hand-apply card whose update changes runner code, and not otherwise", async () => {
    const c = (ctx = await setup());
    await c.available({ infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml", "apps/runner/Dockerfile"], runnerChanged: true });
    await c.selfDeploy.sync();
    const [yes] = await c.open();
    const yesRisks = (yes!.context as { update: { risks: string[] } }).update.risks;
    expect(yesRisks.some((r) => r.includes("Build and update runners") && r.includes("merge checks"))).toBe(true);
    expect(yesRisks.some((r) => r.includes("merge gate"))).toBe(false);
    await c.db.delete(decisions);
    await c.available({ infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml"], runnerChanged: false });
    await c.selfDeploy.sync();
    const [no] = await c.open();
    const noRisks = (no!.context as { update: { risks: string[] } }).update.risks;
    expect(noRisks.some((r) => r.includes("merge gate") || r.includes("merge checks") || r.includes("Build and update runners"))).toBe(false);
  });

  it("does not add the 'after this, rebuild the runners' line to the runner update card itself", async () => {
    const c = (ctx = await setup());
    await c.available({ runnerChanged: true });
    await c.selfDeploy.updateRunners(); // the card the press raises; the route then approves it (BOS-2859)
    const runnerCards = (await c.open()).filter((d) => (d.context as { target?: string }).target === "runner");
    expect(runnerCards.length).toBeGreaterThan(0);
    for (const d of runnerCards) expect(d.question).not.toContain("merge checks keep running the old code");
  });

  it("pages the owner when a deploy fails, and flags a refusal", async () => {
    const c = (ctx = await setup());
    await c.status({ id: "", result: "failed", message: "server not healthy after 120s" });
    await c.selfDeploy.sync();
    await c.status({ id: "not-a-uuid", result: "rejected", message: "Rejected: only one server deploy every 10 minutes." });
    await c.selfDeploy.sync();
    expect((await c.db.select().from(notifications)).map((n) => n.level).sort()).toEqual(["flag", "page"]);
  });

  it("leaves an owner to-do with the steps, the check and the rollback when a hand-apply change is approved", async () => {
    const c = (ctx = await setup());
    await c.available({ infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml"], ...LAYOUT });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect(d).toMatchObject({ options: ["Approve", "Leave it for now"], context: { infra: true } });
    // BOS-3074 / BOS-3980: a plain question first, then what Approve does; the reason it is by hand is said once, on the web card.
    expect(d!.question.split("\n\n")[0]).toBe("Apply this update on the machine that runs Boss Man?");
    expect(d!.question).toContain("Pressing Approve doesn't change anything yet");
    expect(d!.question).not.toContain("applied by hand");
    // The numbered list holds only steps: no layout line before them, no "no copy needed" line after.
    expect((d!.context as { handSteps: string[] }).handSteps.join("\n")).not.toMatch(/single-server steps|blue\/green steps|no copy needed/);
    // Only the server's deployment files changed: no deployer copy or runner update is needed (BOS-218).
    expect((d!.context as { update: { handEffect?: string; needsDeployerCopy?: boolean; needsRunnerUpdate?: boolean } }).update).toMatchObject({ handEffect: "server", needsDeployerCopy: false, needsRunnerUpdate: false });
    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Approve" })).statusCode).toBe(200);
    // Nothing goes to the host: the change can only be applied by hand.
    expect(await readdir(path.join(c.dir, "inbox"))).toEqual([]);
    // The approval clears, and an owner to-do takes its place on the queue.
    expect((await c.db.select().from(decisions).where(eq(decisions.id, d!.id)))[0]!.status).toBe("answered");
    const [todo] = await c.todos();
    // A server update offers to quiet the machine first (BOS-420).
    expect(todo).toMatchObject({ kind: "question", tier: "owner", options: ["Quiet the machine first", "Done, it's applied", "A step failed"], recommendedOption: "Quiet the machine first" });
    expect(todo!.context).toMatchObject({ type: "owner_todo", ofDecisionId: d!.id, target: "server", commit: B, fromCommit: A });
    const steps = (todo!.context as { steps: string[] }).steps;
    expect(steps.length).toBeGreaterThan(1);
    // The approved commit is pinned in every step: main may have moved on by the time it is applied (BOS-124).
    expect(steps.join("\n")).toContain(B);
    expect(steps.join("\n")).not.toContain("origin/main");
    expect(todo!.context).toMatchObject({ check: expect.stringContaining(B.slice(0, 8)), rollback: expect.stringContaining(A) });
    // BOS-3074: the second card is a next step, not the first card again: no quoted headline, and it says what the buttons do.
    expect(todo!.question).toContain("Next step: run the update");
    expect(todo!.question).toContain("nothing has run yet");
    expect(todo!.question).toContain(`answer "Quiet the machine first" first`);
    expect(todo!.question).not.toContain("was approved");
    // Every command is written in full, with the folders the host reported.
    expect(steps.join("\n")).toContain("cd /srv/bm/src && git checkout main");
    // git runs in a umask 022 subshell (DR-028): under a root shell's 077 the checkout came out unreadable on 6 Nov.
    expect(steps.join("\n")).toContain("\n(umask 022 && cd /srv/bm/src && git checkout main && git fetch origin && git merge --ff-only " + B + " && git rev-parse HEAD)\n");
    // This change touches neither the deployer nor the launcher.
    expect(steps.join("\n")).not.toContain("no copy needed");
    expect(steps.join("\n")).not.toContain("chown root:root");
    expect(steps.join("\n")).not.toContain("docker compose build launcher");
    // No step names a colour (R31c, BOS-2619): rebuild-live.sh waits for the new copy and tells it to take charge.
    expect(steps.join("\n")).not.toMatch(/server-(?:blue|green)|SIGUSR2/);
    expect(todo!.context).toMatchObject({ check: expect.stringContaining("This server: Role reads leader (or single on a server that runs one copy)") });
    // No fixed claim about the watchdog (a per-company setting an update never changes) or a vague Reviews look.
    expect((todo!.context as { check: string }).check).not.toMatch(/watchdog|look as expected/i);
    expect(todo!.context).toMatchObject({ rollback: expect.stringContaining("\n(umask 022 && cd /srv/bm/src && git checkout " + A + " && scripts/rebuild-live.sh)\n") });
  });

  describe("hand-apply cards (BOS-269)", () => {
    const stepsOf = async (c: Awaited<ReturnType<typeof setup>>, over: Record<string, unknown>) => {
      await c.available({ infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml"], ...over });
      await c.selfDeploy.sync();
      const [d] = await c.open();
      return d!.context as { handSteps?: string[]; rollback?: string; infra?: boolean; update?: { needsRunnerUpdate?: boolean } };
    };
    const commands = (texts: string[]) => texts.flatMap((t) => parseStep(t)).filter((p) => p.type === "command").map((p) => p.text);

    it("uses the folders the host reports and never the guide's", async () => {
      const c = (ctx = await setup());
      const x = await stepsOf(c, { ...LAYOUT, bluegreen: false });
      const text = [...x.handSteps!, x.rollback!].join("\n");
      // deploy.sh's own git checkout/merge write the checkout, so both run in the umask subshell (DR-028).
      expect(commands(x.handSteps!)).toContain("(umask 022 && cd /srv/bm/src && scripts/deploy.sh --commit " + B + ")");
      expect(text).not.toContain("rebuild-live.sh");
      expect(text).not.toContain("/mnt/tank/apps/boss-man");
      expect(commands([x.rollback!])).toEqual(["(umask 022 && cd /srv/bm/src && scripts/deploy.sh --rollback)"]);
    });

    // BOS-3074: both layouts get the same plain headline and numbered steps that are all things to do.
    it.each([["single-server", { ...LAYOUT, bluegreen: false }], ["blue/green", LAYOUT]])("a %s install's hand card asks a plain question and numbers only steps (BOS-3074)", async (_name, layout) => {
      const c = (ctx = await setup());
      await c.available({ infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml"], ...layout });
      await c.selfDeploy.sync();
      const [d] = await c.open();
      expect(d!.question.split("\n\n")[0]).toBe("Apply this update on the machine that runs Boss Man?");
      expect(d!.question).not.toMatch(/Main has moved|applied by hand/);
      const steps = (d!.context as { handSteps: string[] }).handSteps;
      expect(steps.join("\n")).not.toMatch(/This install runs|steps below|no copy needed/);
      expect(steps.join("\n")).toContain(`stop and answer "A step failed"`);
    });

    it("picks rebuild-live.sh on blue/green and names no colour in a command (BOS-2619)", async () => {
      const c = (ctx = await setup());
      const x = await stepsOf(c, LAYOUT);
      const cmds = commands(x.handSteps!);
      expect(cmds).toContain("cd /srv/bm/src && scripts/rebuild-live.sh");
      expect(cmds.join("\n")).not.toMatch(/server-(?:blue|green)/);
      expect(cmds.join("\n")).not.toContain("scripts/deploy.sh");
      expect(x.rollback).toContain("scripts/rebuild-live.sh");
    });

    it("says plainly when the folder or layout is not reported, and prints no guessed command", async () => {
      const c = (ctx = await setup());
      const x = await stepsOf(c, {}); // an older host script reports neither
      const text = [...x.handSteps!, x.rollback!].join("\n");
      expect(commands(x.handSteps!)).toEqual([]);
      expect(text).not.toContain("```");
      expect(text).not.toContain("/mnt/tank/apps/boss-man");
      expect(text).toContain("can't tell where it is installed");
      expect(text).toContain("can't tell whether this install runs blue/green");
      expect(x.rollback).toContain("no command is shown");
    });

    it("does not print a folder that is unsafe to paste", async () => {
      const c = (ctx = await setup());
      const x = await stepsOf(c, { ...LAYOUT, srcDir: "/srv/my bm/src; rm -rf /" });
      expect(commands(x.handSteps!).join("\n")).not.toContain("rm -rf");
      expect(x.handSteps!.join("\n")).toContain("can't tell where it is installed");
    });

    it("shows no command when the host hasn't recorded its name yet (BOS-427), and still passes the lint", async () => {
      const c = (ctx = await setup());
      await rm(path.join(c.dir, "outbox", "host.json"));
      const x = await stepsOf(c, LAYOUT);
      expect(commands(x.handSteps!)).toEqual([]);
      expect([...x.handSteps!, x.rollback!].join("\n")).toContain("hasn't been told this machine's name");
      expect(lintOwnerSteps([...x.handSteps!, x.rollback!]).refuse).toEqual([]);
    });

    it("adds the rebuild-the-runners step only when the runner changed, and the card agrees", async () => {
      const c = (ctx = await setup());
      const no = await stepsOf(c, LAYOUT);
      expect(no.handSteps!.join("\n")).not.toContain("Build and update runners");
      expect(no.update!.needsRunnerUpdate).toBe(false);
      await c.db.delete(decisions);
      const yes = await stepsOf(c, { ...LAYOUT, runnerChanged: true, paths: ["docker-compose.yml", "apps/runner/Dockerfile"] });
      expect(yes.handSteps!.join("\n")).toContain("Build and update runners");
      expect(yes.update!.needsRunnerUpdate).toBe(true);
    });

    it("does not need applying by hand for a build-only script such as the icon generator", async () => {
      const c = (ctx = await setup());
      // The host decides infraPaths; make-app-icons.mjs is not on its list, so it arrives as an ordinary change.
      await c.available({ infraPaths: [], paths: ["scripts/make-app-icons.mjs", "apps/web/public/icon.png"] });
      await c.selfDeploy.sync();
      const [d] = await c.open();
      expect(d!.options).toEqual(["Deploy", "Leave it for now"]);
      expect((d!.context as { infra?: boolean }).infra).toBeUndefined();
    });

    it("passes the owner-step lint on every hand-apply card Boss Man can build, and never points to a guide (BOS-417)", async () => {
      const c = (ctx = await setup());
      const layouts: Array<Record<string, unknown>> = [{}, LAYOUT, { ...LAYOUT, bluegreen: false }, { ...LAYOUT, liveColour: undefined }, { ...LAYOUT, deployerDir: undefined }, { srcDir: LAYOUT.srcDir }, { bluegreen: true }, { bluegreen: false }];
      const changes: Array<Record<string, unknown>> = [
        {},
        { infraPaths: ["scripts/host-deployer.sh"], paths: ["scripts/host-deployer.sh"] },
        { paths: ["docker-compose.yml", "apps/launcher/src/main.ts"] },
        { paths: ["docker-compose.yml", "apps/runner/Dockerfile"], runnerChanged: true },
        { infraPaths: ["scripts/host-deployer.sh"], paths: ["scripts/host-deployer.sh", "apps/launcher/src/main.ts", "apps/runner/Dockerfile"], runnerChanged: true },
      ];
      let cards = 0;
      let gitCommands = 0;
      for (const layout of layouts)
        for (const change of changes) {
          await c.db.delete(decisions);
          const x = (await stepsOf(c, { ...layout, ...change })) as { handSteps?: string[]; rollback?: string; check?: string };
          const all = [...x.handSteps!, ...(x.rollback ? [x.rollback] : []), ...(x.check ? [x.check] : [])];
          const where = JSON.stringify({ layout, change });
          // R11 (DR-024) is an agent's claim about rehearsal, checked when an agent raises a card (checkAsk); these
          // cards are Boss Man's own and never go through it, so only the other rules apply.
          expect(lintOwnerSteps(all, [{ name: "nas01", ownership: [] }]).refuse.filter((f) => f.rule !== "R11"), where).toEqual([]);
          expect(all.join("\n"), where).not.toMatch(/docs\/0\d/);
          // Every git the server writes runs in the umask subshell (DR-028), never after a bare umask; so does
          // deploy.sh, which runs git checkout/merge itself (the lint can't see inside a script).
          for (const k of commands(all).filter((k) => /\bgit\b|scripts\/deploy\.sh/.test(k))) {
            expect(k, where).toMatch(/^\(umask 022 && cd \/srv\/bm\/src && (git|scripts\/deploy\.sh) [^()]*\)/);
            gitCommands++;
          }
          cards++;
        }
      expect(cards).toBe(40);
      // The pin and the blue/green rollback are among them, so the loop above checked something.
      expect(gitCommands).toBeGreaterThan(20);
      // The 6 Nov card's own bare steps are refused by the lint (R14), so a generator that dropped the subshell fails here.
      for (const bare of ["cd /srv/bm/src && git checkout main && git fetch origin && git merge --ff-only " + B + " && git rev-parse HEAD", "cd /srv/bm/src && git checkout " + A + " && scripts/rebuild-live.sh"])
        expect(lintOwnerSteps([step("Run this:", sh(bare, { host: "nas01", as: "root" }))], [{ name: "nas01", ownership: [] }]).refuse.map((f) => f.rule)).toContain("R14");
      // The old fallback fails it, so this test would have caught it.
      expect(lintOwnerSteps(["Boss Man can't tell where it is installed, so no command is shown here. The folder is in docs/06-install-truenas.md; ask us on this ticket for the exact commands."]).refuse).not.toEqual([]);
    });

    // BOS-2619: Boss Man's own owner-card check held the by-hand card (a copy opening the deployer to everyone, and a step
    // naming the standby colour). Run the real steps through it with the host's facts: blue/green on, each colour live in
    // turn, the install folder private, and also the case where the colour flipped after the card was written.
    it("passes the owner-card check with blue/green on, whichever colour is live (BOS-2619)", async () => {
      const c = (ctx = await setup());
      const hosts = [{ name: "nas01", ownership: [{ path: "/srv/bm/src", owner: "root", group: "root", mode: "755", role: "backups" as const }, { path: "/srv/bm/deployer", owner: "root", group: "root", mode: "755" }] }];
      const compose = (liveColour: string) => ({ files: ["docker-compose.yml", "deploy/bluegreen.yml"], bluegreen: true, liveColour });
      for (const [written, liveNow] of [["blue", "blue"], ["green", "green"], ["green", "blue"], ["blue", "green"]] as const) {
        await c.db.delete(decisions);
        const x = (await stepsOf(c, { ...LAYOUT, liveColour: written, infraPaths: ["scripts/host-deployer.sh"], paths: ["scripts/host-deployer.sh"] })) as { handSteps?: string[]; rollback?: string; check?: string };
        const all = [...x.handSteps!, x.rollback!, ...(x.check ? [x.check] : [])];
        const where = `written ${written}, live now ${liveNow}`;
        expect(all.join("\n"), where).toContain("install -v -m 0750 -o root -g root /srv/bm/src/scripts/host-deployer.sh /srv/bm/deployer/host-deployer.sh");
        expect(all.join("\n"), where).not.toMatch(/server-(?:blue|green)/);
        expect(lintOwnerSteps(all, { hosts, serverHost: "nas01", compose: compose(liveNow) }).refuse.filter((f) => f.rule !== "R11"), where).toEqual([]);
      }
    });

    it("renders every command as its own block holding only the command, on the recorded host as root (BOS-427)", async () => {
      const c = (ctx = await setup());
      const x = await stepsOf(c, { ...LAYOUT, infraPaths: ["scripts/host-deployer.sh"], paths: ["scripts/host-deployer.sh", "apps/launcher/src/main.ts"], runnerChanged: true });
      const all = [...x.handSteps!, x.rollback!];
      const cmds = commands(all);
      expect(cmds.length).toBeGreaterThan(4);
      for (const k of cmds) expect(commandProblem(k)).toBeNull();
      // Each fenced block is exactly one command; no command text is left in the sentences.
      for (const t of all) for (const p of parseStep(t)) if (p.type === "text") expect(p.text).not.toMatch(/\b(?:cd \/|scripts\/|docker compose|git (?:checkout|merge))/);
      // Every block says where it runs and as whom; the host line is not part of what the owner pastes.
      expect(all.join("\n").match(/```sh host="nas01" as="root"\n/g)!.length).toBe(cmds.length);
    });
  });

  it("copies host-deployer.sh and rebuilds the launcher only when the change touches them", async () => {
    const c = (ctx = await setup());
    await c.available({ infraPaths: ["scripts/host-deployer.sh"], paths: ["scripts/host-deployer.sh", "apps/launcher/src/main.ts"], ...LAYOUT });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    // The deployer is the only deployment file touched, so hand-applying only needs the copy (BOS-218).
    const update = (d!.context as { update: { handEffect?: string; needsDeployerCopy?: boolean; needsRunnerUpdate?: boolean } }).update;
    expect(update).toMatchObject({ handEffect: "deployer", needsDeployerCopy: true, needsRunnerUpdate: false });
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Approve" });
    const [todo] = await c.todos();
    const steps = (todo!.context as { steps: string[] }).steps;
    const text = steps.join("\n");
    expect(text).toContain(
      "install -v -m 0750 -o root -g root /srv/bm/src/scripts/host-deployer.sh /srv/bm/deployer/host-deployer.sh",
    );
    expect(text).not.toContain("host-deployer.sh didn't change");
    expect(text).toContain("docker compose build launcher && docker compose up -d --no-deps launcher");
    expect(text).toContain("Runners keep their old limits until the next runner update.");
  });

  it("clears the owner to-do when the owner marks it done", async () => {
    const c = (ctx = await setup());
    await c.available({ infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml"] });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Approve" });
    const [todo] = await c.todos();
    expect((await c.req("POST", `/api/decisions/${todo!.id}/answer`, { answer: "Done, it's applied" })).statusCode).toBe(200);
    expect(await c.open()).toHaveLength(0);
    expect(await c.todos()).toHaveLength(0);
    expect((await c.db.select().from(decisions).where(eq(decisions.id, todo!.id)))[0]!.status).toBe("answered");
  });

  it("keeps the owner to-do while the live commit is still what ran at approval", async () => {
    const c = (ctx = await setup());
    await c.available({ infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml"] });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Approve" });
    // The host still reports the old commit: nothing has been applied yet.
    await c.available({ deployed: A, tip: A, infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml"] });
    await c.selfDeploy.sync();
    expect(await c.todos()).toHaveLength(1);
  });

  it("clears the owner to-do once the live commit changes, without the owner doing anything", async () => {
    const c = (ctx = await setup());
    await c.available({ infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml"] });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Approve" });
    expect(await c.todos()).toHaveLength(1);
    // The hand-apply landed on a later commit than the approved one (BOS-124): the live commit is no
    // longer what ran at approval, so the to-do clears itself.
    await c.available({ deployed: C, tip: C, infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml"] });
    await c.selfDeploy.sync();
    expect((await c.open()).some((x) => (x.context as { type: string }).type === "owner_todo")).toBe(false);
  });

  it("keeps the owner to-do when a step failed, so it is still on their queue", async () => {
    const c = (ctx = await setup());
    await c.available({ infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml"] });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Approve" });
    const [todo] = await c.todos();
    const res = await c.req("POST", `/api/decisions/${todo!.id}/answer`, { answer: "A step failed", note: "rebuild-live.sh stopped: disk full" });
    expect(res.statusCode).toBe(200);
    // The change is not applied, so the card stays open for another try, with the owner's note kept.
    const [after] = await c.todos();
    expect(after).toMatchObject({ id: todo!.id, status: "open", answer: null });
    expect((after!.context as { lastFailure: { note: string } }).lastFailure.note).toBe("rebuild-live.sh stopped: disk full");
    // No agent raised the to-do, so the CEO is told what went wrong.
    const ws = await c.db.select().from(wakes);
    expect(ws.some((w) => w.reason === "decision" && (w.note ?? "").includes("disk full"))).toBe(true);
  });

  it("keeps an approved one-click deploy closing as before: no to-do is left", async () => {
    const c = (ctx = await setup());
    await c.available();
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" })).statusCode).toBe(200);
    // The approval clears and nothing is left on the queue.
    expect((await c.db.select().from(decisions).where(eq(decisions.id, d!.id)))[0]!.status).toBe("answered");
    expect(await c.todos()).toHaveLength(0);
  });

  it("does not ask again about a commit the owner put off, until they press Deploy latest", async () => {
    const c = (ctx = await setup());
    await c.available();
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Leave it for now" });
    await c.selfDeploy.sync();
    expect(await c.open()).toHaveLength(0);
    const r = await c.req("POST", "/api/self-deploy/deploy-latest");
    expect(r.statusCode).toBe(200);
    expect(await c.open()).toHaveLength(1);
    await c.available({ deployed: B });
    const up = await c.req("POST", "/api/self-deploy/deploy-latest");
    expect(up.statusCode).toBe(409);
    // Nothing new yet: the host is asked to look at main on its next tick, in case something has just merged.
    expect(up.json().message).toContain("Looking at main again now");
    expect(await readdir(path.join(c.dir, "inbox"))).toContain("check");
  });

  it("refuses the runner update while a merged fix to the runner update itself is not live, and names the ticket (BOS-1467)", async () => {
    const c = (ctx = await setup());
    await c.available({ deployed: B });
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    // Merged (C, after the live B) with a change to scripts/update-runner.sh; the server still runs B.
    await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Fix update-runner.sh", number: 1417, mergeCommit: C, mergedAt: new Date(), touchesRunnerUpdate: true });
    await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Earlier merge", number: 1400, mergeCommit: B, mergedAt: new Date(Date.now() - 60_000) });
    await c.db.insert(settings).values({ key: `live_release:${co!.id}`, value: { old: B, new: B } });
    const r = await c.req("POST", "/api/self-deploy/update-runners");
    expect(r.statusCode).toBe(409);
    expect(r.json().message).toBe("Waiting for BOS-1417 to go live: it fixes the runner update itself.");
    // Refused, not queued, and no card raised.
    expect(await c.open()).toHaveLength(0);
    // Once the server runs it, the press goes through.
    await c.db.update(settings).set({ value: { old: B, new: C } }).where(eq(settings.key, `live_release:${co!.id}`));
    expect((await c.req("POST", "/api/self-deploy/update-runners")).statusCode).toBe(200);
  });

  it("goes ahead, and says why it couldn't confirm, when the live commit can't be placed (BOS-1644, R26)", async () => {
    const c = (ctx = await setup());
    await c.available({ deployed: B });
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Fix update-runner.sh", number: 1417, mergeCommit: C, mergedAt: new Date(), touchesRunnerUpdate: true });
    // The server runs a commit that is no ticket's recorded merge and nothing places it: "can't tell", not "no".
    await c.db.insert(settings).values({ key: `live_release:${co!.id}`, value: { old: B, new: B } });
    const r = await c.req("POST", "/api/self-deploy/update-runners");
    expect(r.statusCode).toBe(200);
    expect(r.json().note).toContain("couldn't confirm that BOS-1417");
  });

  it("does not refuse for a merge that never touched the runner update path (BOS-1467)", async () => {
    const c = (ctx = await setup());
    await c.available({ deployed: B });
    const [co] = await c.db.select().from(companies).limit(1);
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Other fix", number: 1418, mergeCommit: C, mergedAt: new Date(), touchesRunnerUpdate: false });
    await c.db.insert(settings).values({ key: `live_release:${co!.id}`, value: { old: B, new: B } });
    expect((await c.req("POST", "/api/self-deploy/update-runners")).statusCode).toBe(200);
  });

  it("builds the runners from what is deployed, on request: the press is the approval, no card is left open (BOS-2859)", async () => {
    const c = (ctx = await setup());
    await c.available({ deployed: B });
    const r = await c.req("POST", "/api/self-deploy/update-runners");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ approved: true, decisionId: expect.any(String) });
    // Nothing waits in Decisions: the request is with the host already.
    expect(await c.open()).toHaveLength(0);
    expect(JSON.parse(await readFile(path.join(c.dir, "inbox", "request.json"), "utf8"))).toMatchObject({ id: r.json().decisionId, target: "runner", commit: B });
    // The card is kept as the record of the approval: answered "Update runners", so Recent updates lists it.
    const [d] = await c.db.select().from(decisions).where(eq(decisions.id, r.json().decisionId));
    expect(d).toMatchObject({ status: "answered", answer: "Update runners", context: { target: "runner", commit: B, requested: true } });
    expect((await c.req("GET", "/api/self-deploy/history")).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: d!.id })]));
    // The audit log says who approved it and where.
    const lines = (await c.db.select().from(activity).where(eq(activity.kind, "decision_answered"))).map((a) => a.summary);
    expect(lines.some((s) => s.includes("Update runners (approved by owner via Updates panel)"))).toBe(true);
    // Pressing again while it is with the host is not a second approval.
    const again = await c.req("POST", "/api/self-deploy/update-runners");
    expect(again.statusCode).toBe(409);
    expect(again.json().message).toContain("already under way");
  });

  it("a press answers the runner card Boss Man already raised for the same commit, so one update has one approval (BOS-2859)", async () => {
    const c = (ctx = await setup());
    await c.available({ deployed: B });
    // The card Boss Man raised by itself (not the owner's press): it stays on the queue as before until something answers it.
    await c.selfDeploy.updateRunners();
    await c.db.update(decisions).set({ context: sql`${decisions.context} - 'requested'` }).where(eq(decisions.status, "open"));
    const [auto] = await c.open();
    expect(auto).toMatchObject({ context: { target: "runner", commit: B } });
    expect((auto!.context as { requested?: boolean }).requested).toBeUndefined();
    const r = await c.req("POST", "/api/self-deploy/update-runners");
    expect(r.json()).toMatchObject({ approved: true, decisionId: auto!.id });
    expect(await c.open()).toHaveLength(0);
    const all = (await c.db.select().from(decisions)).filter((d) => (d.context as { type: string; target?: string }).type === "self_deploy" && (d.context as { target?: string }).target === "runner");
    expect(all.map((d) => [d.id, d.status, d.answer])).toEqual([[auto!.id, "answered", "Update runners"]]);
    expect(JSON.parse(await readFile(path.join(c.dir, "inbox", "request.json"), "utf8"))).toMatchObject({ id: auto!.id, target: "runner", commit: B });
  });

  it("a press the approval path refuses leaves its card open with the reason, and says so (BOS-2859)", async () => {
    const c = (ctx = await setup());
    // The server update to C was switched back, but the host still reports C as what runs: answering is refused.
    await c.status({ id: randomUUID(), result: "rolled_back", message: "Switched back.", to_commit: C });
    await c.available({ deployed: C });
    const r = await c.req("POST", "/api/self-deploy/update-runners");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ approved: false, message: expect.stringContaining("has not succeeded") });
    expect((await c.open()).map((d) => d.id)).toEqual([r.json().decisionId]);
  });

  it("builds runners for what runs after a rolled-back deploy, but not for the commit that failed", async () => {
    const c = (ctx = await setup());
    await c.status({ id: randomUUID(), result: "rolled_back", message: "Switched back.", to_commit: C });
    await c.available({ deployed: B });
    await c.selfDeploy.updateRunners(); // the card the press raises; the route then approves it (BOS-2859)
    const [ok] = await c.open();
    expect((await c.req("POST", `/api/decisions/${ok!.id}/answer`, { answer: "Update runners" })).statusCode).toBe(200);
    await c.app.close();
    await c.close();
    await rm(c.dir, { recursive: true, force: true });
    const d = (ctx = await setup());
    await d.status({ id: randomUUID(), result: "rolled_back", message: "Switched back.", to_commit: C });
    await d.available({ deployed: C });
    await d.selfDeploy.updateRunners(); // the card the press raises; the route then approves it (BOS-2859)
    const [bad] = await d.open();
    const r = await d.req("POST", `/api/decisions/${bad!.id}/answer`, { answer: "Update runners" });
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
    expect(r.json().message ?? r.body).toContain("has not succeeded");
  });

  it("is off without a deployer folder, and refuses a Deploy answer", async () => {
    const c = (ctx = await setup({ deployer: false }));
    expect((await c.req("GET", "/api/self-deploy")).json()).toMatchObject({ enabled: false, status: null });
    await c.selfDeploy.sync();
    expect(await c.open()).toHaveLength(0);
  });

  // BOS-414: the pass used to run every 5 s; now it skips the pass when the host's files haven't changed.
  describe("skips a pass when the host's files haven't changed (BOS-414)", () => {
    afterEach(() => vi.useRealTimers());

    it("makes no database queries when status.json and available.json are unchanged", async () => {
      const c = (ctx = await setup());
      await c.available();
      await c.selfDeploy.sync(); // the first pass reads the files
      const start = c.made.length;
      await c.selfDeploy.sync();
      await c.selfDeploy.sync();
      expect(c.made.slice(start)).toEqual([]);
    });

    it("runs again as soon as one of the files changes, and at least once a minute whatever the files say", async () => {
      // Only the clock: the pass must still be able to read the files.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-20T12:05:00Z"));
      const c = (ctx = await setup());
      await c.available();
      await c.selfDeploy.sync();
      const start = c.made.length;
      await c.selfDeploy.sync();
      expect(c.made.slice(start)).toEqual([]);
      // A new offer changes available.json: the pass runs and raises the Deploy card.
      await c.available({ tip: C });
      await c.selfDeploy.sync();
      expect((await c.open()).filter((d) => (d.context as { commit: string }).commit === C)).toHaveLength(1);
      // Nothing new for a minute: the forced pass still reads the files and the database.
      vi.setSystemTime(new Date("2026-10-20T12:06:01Z"));
      const ranFrom = c.made.length;
      await c.selfDeploy.sync();
      expect(c.made.length).toBeGreaterThan(ranFrom);
    });

    // BOS-414 review: the poller runs every 30 s, so skipped calls must not push the forced pass back.
    it("forces a pass a minute after the last one that ran, even when every 30 s call since then was skipped", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-20T12:05:00Z"));
      const c = (ctx = await setup());
      await c.available({ deployed: B });
      await c.selfDeploy.sync(); // the pass that runs, at 12:05:00
      const ranFrom = c.made.length;
      // Unchanged files, called every 30 s: the 30 s call skips and must not move the clock.
      vi.setSystemTime(new Date("2026-10-20T12:05:30Z"));
      await c.selfDeploy.sync();
      expect(c.made.slice(ranFrom)).toEqual([]);
      // At the minute mark, still unchanged, the forced pass runs and reads the database.
      vi.setSystemTime(new Date("2026-10-20T12:06:00Z"));
      await c.selfDeploy.sync();
      expect(c.made.length).toBeGreaterThan(ranFrom);
      // And the next window is measured from that pass, not from the skipped call before it.
      const ranAgain = c.made.length;
      vi.setSystemTime(new Date("2026-10-20T12:06:30Z"));
      await c.selfDeploy.sync();
      expect(c.made.slice(ranAgain)).toEqual([]);
      vi.setSystemTime(new Date("2026-10-20T12:07:00Z"));
      await c.selfDeploy.sync();
      expect(c.made.length).toBeGreaterThan(ranAgain);
    });

    it("skips nothing once a deploy has finished, and runs again the moment its result lands", async () => {
      // Only the clock: the result lands well inside the minute, so the forced pass must not explain the run.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-20T12:05:00Z"));
      const c = (ctx = await setup());
      await c.available();
      await c.selfDeploy.sync();
      // The host says it is deploying: status.json changed, so the pass reads it and records "running".
      await c.status({ id: randomUUID(), result: "running", message: "Deploying.", to_commit: B });
      await c.selfDeploy.sync();
      // Nothing has changed since: nothing to do.
      const start = c.made.length;
      await c.selfDeploy.sync();
      expect(c.made.slice(start)).toEqual([]);
      // The result lands: the pass runs at once, well inside the minute, and tells the owner.
      // The message differs in length from "running"/"Deploying.", so the file token (mtime:size) changes even when both writes land in one clock tick.
      await c.status({ id: randomUUID(), result: "deployed", message: "Deployed and healthy on the new version.", to_commit: B, ended: "2026-10-20T12:05:30Z" });
      await c.selfDeploy.sync();
      expect(c.made.length).toBeGreaterThan(start);
      expect((await c.db.select().from(notifications)).map((n) => n.title)).toContain("Boss Man updated (20 Oct, 12:05 UTC, bbbbbbbb)");
    });
  });

  describe("runner update waits for the server update trial (BOS-368)", () => {
    afterEach(() => vi.useRealTimers());
    const target = (d: { context: unknown }) => d.context as { target: string; commit: string };

    async function deployedInTrial(over: Record<string, unknown> = {}) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-03T01:00:00Z"));
      const c = (ctx = await setup());
      // A runner card from before the server update, for what ran then.
      await c.available({ deployed: A, tip: A });
      await c.selfDeploy.updateRunners(); // the card the press raises; the route then approves it (BOS-2859)
      const [early] = await c.open();
      await c.available({ runnerChanged: true });
      await c.selfDeploy.sync();
      const [server] = (await c.open()).filter((d) => target(d).target === "server");
      await c.req("POST", `/api/decisions/${server!.id}/answer`, { answer: "Deploy" });
      await rm(path.join(c.dir, "inbox", "request.json"));
      await c.status({ id: server!.id, result: "deployed", message: "Switched in.", ended: "2026-11-03T01:01:00Z", ...over });
      await c.available({ deployed: B, tip: B, runnerChanged: true });
      await c.selfDeploy.sync();
      return { c, early: early!, server: server! };
    }

    it("holds the runner offer until the trial is over, and refuses the button and a runner card during it", async () => {
      const { c, early } = await deployedInTrial();
      expect((await c.open()).filter((d) => target(d).target === "runner" && target(d).commit === B)).toHaveLength(0);
      expect((await c.req("POST", "/api/self-deploy/update-runners")).json().message).toContain("trial");
      // BOS-1010: the earlier card was closed when the server update was approved, so answering it now says so (never a
      // silent refusal), and the reason is the trial.
      const r = await c.req("POST", `/api/decisions/${early.id}/answer`, { answer: "Update runners" });
      // BOS-1086: the card is no longer closed by a server update; answering it in the trial says so plainly.
      expect(r.statusCode).toBe(422);
      expect(JSON.stringify(r.json())).toContain("trial");
      // After the trial (the host's 900 s window), still on B: the runner card appears by itself (BOS-953: no margin).
      // The press made inside the trial was queued (BOS-1086), so the update starts by itself: a request for the host, no card.
      vi.setSystemTime(new Date("2026-11-03T01:16:01Z"));
      await c.selfDeploy.sync();
      expect(JSON.parse(await readFile(path.join(c.dir, "inbox", "request.json"), "utf8"))).toMatchObject({ target: "runner", commit: B });
    });

    const runnerCards = async (c: Awaited<ReturnType<typeof setup>>, commit: string) => (await c.open()).filter((d) => target(d).target === "runner" && target(d).commit === commit);

    it("takes the window from the host's status file, not from the server's own environment (BOS-401)", async () => {
      vi.stubEnv("BOSSMAN_SOAK_SECONDS", "9999");
      try {
        const { c } = await deployedInTrial({ soak_seconds: "60" });
        // 60 s window from 01:01:00 = 01:02:00 (BOS-953: the window itself, no extra margin); the env value would hold it for hours.
        vi.setSystemTime(new Date("2026-11-03T01:01:30Z"));
        await c.selfDeploy.sync();
        expect(await runnerCards(c, B)).toHaveLength(0);
        vi.setSystemTime(new Date("2026-11-03T01:02:30Z"));
        await c.selfDeploy.sync();
        expect(await runnerCards(c, B)).toHaveLength(1);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("holds the runner update after a server update that has no self-deploy decision: a rollback, a hand-apply (BOS-401)", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-03T01:00:00Z"));
      const c = (ctx = await setup());
      await c.available({ deployed: A, tip: A });
      await c.selfDeploy.updateRunners(); // the card the press raises; the route then approves it (BOS-2859)
      const [early] = await c.open();
      // The host reports a server update nobody asked for through a decision (empty id).
      await c.status({ id: "", result: "deployed", message: "Switched in.", ended: "2026-11-03T01:01:00Z", soak_seconds: "300" });
      await c.available({ deployed: B, tip: B });
      await c.selfDeploy.sync();
      expect((await c.req("POST", "/api/self-deploy/update-runners")).json().message).toContain("trial");
      const r = await c.req("POST", `/api/decisions/${early!.id}/answer`, { answer: "Update runners" });
      expect(r.statusCode).toBeGreaterThanOrEqual(400);
      // After the host's 300 s window the hold is over and the button works again (BOS-953: the window itself, no margin).
      vi.setSystemTime(new Date("2026-11-03T01:06:30Z"));
      await c.selfDeploy.sync();
      // The press made during the trial (above) was queued, so the update now starts by itself (BOS-1086).
      expect(JSON.parse(await readFile(path.join(c.dir, "inbox", "request.json"), "utf8"))).toMatchObject({ target: "runner", commit: B });
    });

    it("keeps an older held runner update when a newer server update lands inside the window (BOS-401)", async () => {
      const { c } = await deployedInTrial();
      // A second server update to C, 5 minutes in, with no runner change of its own.
      vi.setSystemTime(new Date("2026-11-03T01:06:00Z"));
      await c.status({ id: "", result: "deployed", message: "Switched in.", from_commit: B, to_commit: C, ended: "2026-11-03T01:06:00Z" });
      await c.available({ deployed: C, tip: C });
      await c.selfDeploy.sync();
      vi.setSystemTime(new Date("2026-11-03T01:25:00Z"));
      await c.selfDeploy.sync();
      const cards = (await c.open()).filter((d) => target(d).target === "runner" && target(d).commit === C);
      expect(cards).toHaveLength(1);
      expect(cards[0]!.context).toMatchObject({ commit: C, fromCommit: A });
    });

    it("replaces an open runner card for an older commit by one for the live version, never leaving two (BOS-947)", async () => {
      const { c } = await deployedInTrial();
      vi.setSystemTime(new Date("2026-11-03T01:18:01Z"));
      await c.selfDeploy.sync();
      expect(await runnerCards(c, B)).toHaveLength(1);
      // A later server update to C with no runner change of its own, while the card for B is still open.
      vi.setSystemTime(new Date("2026-11-03T01:30:00Z"));
      await c.status({ id: "", result: "deployed", message: "Switched in.", from_commit: B, to_commit: C, ended: "2026-11-03T01:30:00Z" });
      await c.available({ deployed: C, tip: C });
      await c.selfDeploy.sync();
      vi.setSystemTime(new Date("2026-11-03T01:50:00Z"));
      await c.selfDeploy.sync();
      expect(await runnerCards(c, C)).toHaveLength(1);
      expect(await runnerCards(c, B)).toHaveLength(0);
      expect((await c.open()).filter((d) => target(d).target === "runner")).toHaveLength(1);
    });

    it("withdraws runner cards and drops the held offer when the server is switched back", async () => {
      const { c, server } = await deployedInTrial();
      // Switched back two minutes in; the host may name the commits either way round.
      await c.status({ id: server.id, result: "rolled_back", message: "Switched back.", from_commit: B, to_commit: A, ended: "2026-11-03T01:03:00Z" });
      await c.available({ deployed: A, tip: B, runnerChanged: true });
      await c.selfDeploy.sync();
      expect((await c.open()).filter((d) => target(d).target === "runner")).toHaveLength(0);
      vi.setSystemTime(new Date("2026-11-03T01:30:00Z"));
      await c.selfDeploy.sync();
      expect((await c.open()).filter((d) => target(d).target === "runner")).toHaveLength(0);
      // The withdrawn card for A must not block a fresh runner offer for A (Freddy, round 6: dedupe key kept).
      await c.selfDeploy.updateRunners(); // the card the press raises; the route then approves it (BOS-2859)
      expect((await c.open()).filter((d) => target(d).target === "runner" && target(d).commit === A)).toHaveLength(1);
    });

    // BOS-384 (Dougal): the trial length is the host's own SOAK_SECONDS, published in available.json as soakSeconds.
    it("takes the trial length from the host's setting, not a hard-coded 15 minutes", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-03T01:00:00Z"));
      const c = (ctx = await setup());
      await c.available({ runnerChanged: true, soakSeconds: 120 });
      await c.selfDeploy.sync();
      const [server] = await c.open();
      await c.req("POST", `/api/decisions/${server!.id}/answer`, { answer: "Deploy" });
      await rm(path.join(c.dir, "inbox", "request.json"));
      await c.status({ id: server!.id, result: "deployed", message: "Switched in.", ended: "2026-11-03T01:01:00Z" });
      await c.available({ deployed: B, tip: B, runnerChanged: true, soakSeconds: 120 });
      await c.selfDeploy.sync();
      // The message names the host's window, not a fixed 15 minutes.
      const msg = (await c.req("POST", "/api/self-deploy/update-runners")).json().message;
      expect(msg).toContain("2-minute trial");
      expect(msg).not.toContain("15-minute");
      // The hold ends at the host's 120 s window (BOS-953: no extra margin), not at the old 900 s.
      vi.setSystemTime(new Date("2026-11-03T01:03:01Z"));
      await c.selfDeploy.sync();
      // The press above was queued, so the update starts by itself at the end of the 120 s window (BOS-1086).
      expect(JSON.parse(await readFile(path.join(c.dir, "inbox", "request.json"), "utf8"))).toMatchObject({ target: "runner", commit: B });
    });

    // BOS-3240: the trial banner shows the one runner answer (BOS-1648), so (a) that answer must be about the version on
    // trial, not the one before it, and (b) the card at the trial's end must agree with it: one card exactly when it
    // said "needed". The deployer's own diff says no runner change in both cases, as when the runners are already
    // behind from an older change whose offer was dropped (Brains, 1 Dec): before the fix no card came while the
    // banner said "needed".
    it.each([
      ["needed", true],
      ["not_needed", false],
    ] as const)("the trial's runner answer is about the trial version, and a card follows at its end only when it says needed (%s)", async (state, touches) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-03T01:00:00Z"));
      const c = (ctx = await setup());
      const [co] = await c.db.select().from(companies).limit(1);
      await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
      const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
      await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Older merge", number: 3001, mergeCommit: A, mergedAt: new Date("2026-11-02T10:00:00Z"), touchesRunner: false });
      await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "On trial", number: 3002, mergeCommit: B, mergedAt: new Date("2026-11-02T11:00:00Z"), touchesRunner: touches });
      // The runners were built from A, what the server ran before.
      await c.db.insert(runners).values({ companyId: co!.id, tokenHash: "x", imageCommit: A });
      await c.available({ deployed: A, tip: A });
      await c.selfDeploy.sync();
      // A server update to B with no self-deploy card and no runner change in the deployer's range.
      await c.status({ id: "", result: "deployed", message: "Switched in.", from_commit: A, to_commit: B, ended: "2026-11-03T01:01:00Z" });
      await c.available({ deployed: B, tip: B, runnerChanged: false });
      await c.selfDeploy.sync();
      // In the trial: the page's answer is about B (the trial version), naming its ticket.
      vi.setSystemTime(new Date("2026-11-03T01:05:00Z"));
      await c.selfDeploy.sync();
      const view = (await c.req("GET", "/api/self-deploy")).json() as { trial: unknown; runnerUpdate: { state: string; tickets: string[]; words: string } };
      expect(view.trial).not.toBeNull();
      expect((await c.db.select().from(settings).where(eq(settings.key, `live_release:${co!.id}`)))[0]!.value).toMatchObject({ new: B });
      expect(view.runnerUpdate.state).toBe(state);
      expect(view.runnerUpdate.words).toContain("BOS-3002");
      expect(await runnerCards(c, B)).toHaveLength(0);
      // After the trial: one runner card exactly when the answer said needed.
      vi.setSystemTime(new Date("2026-11-03T01:16:30Z"));
      await c.selfDeploy.sync();
      await c.selfDeploy.sync();
      expect(await runnerCards(c, B)).toHaveLength(state === "needed" ? 1 : 0);
      expect((await c.req("GET", "/api/self-deploy")).json().runnerUpdate.state).toBe(state);
    });

    it("falls back to 15 minutes when an older host reports no trial length", async () => {
      const { c } = await deployedInTrial();
      expect((await c.req("POST", "/api/self-deploy/update-runners")).json().message).toContain("15-minute trial");
    });

    // BOS-953: the trial ends as soon as the standby colour is stopped, or the window has passed, whichever is first.
    const coloursWith = (self: "blue" | "green", other: boolean): { enabled: true; self: string; colours: Array<{ colour: string; up: boolean; role: string | null; commit: string | null; startedAt: string | null }> } => ({
      enabled: true,
      self,
      colours: [self, self === "blue" ? "green" : "blue"].map((colour) => ({ colour, up: colour === self ? true : other, role: colour === self ? "leader" : "standby", commit: null, startedAt: null })),
    });
    /** A second copy of the same service over the box the app already set up, with a controlled colour probe. */
    const withColours = (c: Awaited<ReturnType<typeof setup>>, colours: () => Promise<ReturnType<typeof coloursWith>>) =>
      selfDeployService(c.db, { dir: c.dir, notify: async () => ({}), colours, log: () => {} });

    it("shows the time the trial ends while it is really running (BOS-953)", async () => {
      const { c } = await deployedInTrial();
      // Still inside the 15 minutes, standby up: the trial is running and names 01:16.
      const svc = withColours(c, async () => coloursWith("green", true));
      vi.setSystemTime(new Date("2026-11-03T01:05:00Z"));
      const o = await svc.overview();
      expect(o.trial).toBeTruthy();
      expect(Date.parse(o.trial!.endsAt)).toBe(Date.parse("2026-11-03T01:16:00Z"));
      // BOS-1010: the trial is named plainly with the time it ends; the reply is never a silent refusal.
      const msg = (await svc.updateRunners() as { message?: string }).message ?? "";
      expect(msg).toContain("Runners will update at");
      expect(msg).toContain("15-minute trial");
    });

    it("ends the trial at once once the standby colour is stopped, before the 15 minutes are up (BOS-953)", async () => {
      const { c } = await deployedInTrial();
      vi.setSystemTime(new Date("2026-11-03T01:10:00Z"));
      // BLUE is the standby here (green is live) and it is already "Not running": the trial is over.
      const stopped = withColours(c, async () => coloursWith("green", false));
      expect((await stopped.overview()).trial).toBeNull();
      expect((await stopped.updateRunners() as { decisionId?: string }).decisionId).toBeTruthy();
      // The other colour still up: the trial is not over.
      const running = withColours(c, async () => coloursWith("green", true));
      expect((await running.overview()).trial).toBeTruthy();
    });

    it("ends the trial when 15 minutes have passed with a deployed result (BOS-953)", async () => {
      const { c } = await deployedInTrial();
      const svc = withColours(c, async () => coloursWith("green", true));
      vi.setSystemTime(new Date("2026-11-03T01:15:59Z"));
      expect((await svc.overview()).trial).toBeTruthy();
      vi.setSystemTime(new Date("2026-11-03T01:16:00Z"));
      expect((await svc.overview()).trial).toBeNull();
    });

    it("still ends the trial 15 minutes on after a later deploy was refused for the rate limit (BOS-953)", async () => {
      const { c } = await deployedInTrial();
      const svc = withColours(c, async () => coloursWith("green", true));
      // A rate-limited refusal overwrote the host's status file; the older update's trial must still end on time.
      await c.status({ id: "", target: "server", result: "rejected", message: "Rejected: only one server deploy every 10 minutes. Try again in 4 minute(s).", from_commit: B, to_commit: C, ended: "2026-11-03T01:08:00Z" });
      vi.setSystemTime(new Date("2026-11-03T01:16:00Z"));
      await svc.sync();
      expect((await svc.overview()).trial).toBeNull();
      expect(await runnerCards(c, B)).toHaveLength(1);
    });

    it("counts the rate-limit wait down from the real time and says you can deploy now once it is over (BOS-953)", async () => {
      const c = (ctx = await setup());
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-03T01:20:00Z"));
      const svc = withColours(c, async () => coloursWith("green", true));
      // Refused at 01:11 with "try again in 4 minutes": the wait ends 01:15.
      await c.status({ id: "", target: "server", result: "rejected", message: "Rejected: only one server deploy every 10 minutes. Try again in 4 minute(s).", from_commit: A, to_commit: B, ended: "2026-11-03T01:11:00Z" });
      expect((await svc.overview()).deployWait).toMatchObject({ until: "2026-11-03T01:15:00.000Z" });
      // A later state replaces the refusal: no wait line.
      await c.status({ id: "", target: "server", result: "deployed", message: "Switched in.", from_commit: A, to_commit: B, ended: "2026-11-03T01:14:00Z" });
      expect((await svc.overview()).deployWait).toBeNull();
    });

    // BOS-384 (Freddy): a server-path withdraw frees its dedupe key, so a later offer for that commit is not dropped.
    it("frees the dedupe key of a server card it withdraws once main is back on what runs", async () => {
      const c = (ctx = await setup());
      await c.available();
      await c.selfDeploy.sync();
      const [first] = await c.open();
      // The host catches up by hand: what runs is now the offered commit, so the open question is withdrawn.
      await c.available({ deployed: B, tip: B });
      await c.selfDeploy.sync();
      expect((await c.db.select().from(decisions).where(eq(decisions.id, first!.id)))[0]).toMatchObject({ status: "withdrawn", dedupeKey: null });
      // Main moves on, then back to B: a fresh card is raised for B, not silently swallowed by the old key.
      await c.available({ tip: C });
      await c.selfDeploy.sync();
      await c.available({ tip: B });
      await c.selfDeploy.sync();
      expect((await c.open()).filter((d) => target(d).target === "server" && target(d).commit === B)).toHaveLength(1);
    });

    // BOS-384 (Freddy): the "seen" mark is saved after the notify and withdraws, so a crash between them loses nothing.
    it("re-runs the notify and withdraws after a crash before the seen mark is saved", async () => {
      const c = (ctx = await setup());
      // A runner card from before the server update, for what ran then; the switch-back must withdraw it.
      await c.available({ deployed: A, tip: A });
      await c.selfDeploy.updateRunners(); // the card the press raises; the route then approves it (BOS-2859)
      expect((await c.open()).filter((d) => target(d).target === "runner")).toHaveLength(1);
      // The owner is told the switch-back happened, but the notify fails: the run dies before the seen mark is saved.
      const notify = c.notes.notify;
      (c.notes as { notify: unknown }).notify = vi.fn().mockRejectedValueOnce(new Error("crash"));
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-03T01:03:30Z"));
      await c.status({ id: randomUUID(), result: "rolled_back", message: "Switched back.", from_commit: B, to_commit: A, ended: "2026-11-03T01:03:00Z" });
      await expect(c.selfDeploy.sync()).rejects.toThrow("crash");
      // Nothing was marked seen, and the card the crash left behind is still open.
      expect(await c.db.select().from(settings).where(eq(settings.key, "self_deploy"))).toHaveLength(0);
      (c.notes as { notify: unknown }).notify = notify;
      // The next pass (a minute later, after BOS-414's fingerprint window) runs it all again, safely: the
      // withdraw happens, and the owner gets exactly one note.
      vi.setSystemTime(new Date("2026-11-03T01:05:00Z"));
      await c.selfDeploy.sync();
      const seen = (await c.db.select().from(settings).where(eq(settings.key, "self_deploy")))[0]!.value as { notified: string };
      expect(seen.notified).toMatch(/:rolled_back:2026-11-03T01:03:00Z$/);
      const told = (await c.db.select().from(notifications)).filter((n) => n.level !== "ask");
      expect(told).toHaveLength(1);
      // A further pass changes nothing: the mark now holds.
      vi.setSystemTime(new Date("2026-11-03T01:06:00Z"));
      await c.selfDeploy.sync();
      expect((await c.db.select().from(notifications)).filter((n) => n.level !== "ask")).toHaveLength(1);
    });
  });

  // BOS-647: the owner's "Restart the server" button. The click is the approval; the host does the rest.
  describe("Restart the server (BOS-647)", () => {
    const inbox = (c: { dir: string }) => path.join(c.dir, "inbox", "request.json");

    it("writes one restart request for the commit that runs, with no decision card", async () => {
      const c = (ctx = await setup());
      await c.available({ deployed: B, tip: C, bluegreen: true });
      const r = await c.req("POST", "/api/self-deploy/restart");
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ commit: B, bluegreen: true });
      const body = JSON.parse(await readFile(inbox(c), "utf8"));
      // The commit is what runs, never the tip: a restart must not bring anything new in.
      expect(body).toMatchObject({ id: r.json().requestId, target: "restart", commit: B });
      expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(Object.keys(body).sort()).toEqual(["approvedBy", "commit", "id", "requestedAt", "target"]);
      expect(await c.open()).toHaveLength(0);
      // One request at a time.
      const again = await c.req("POST", "/api/self-deploy/restart");
      expect(again.statusCode).toBe(409);
      expect(again.json().message).toContain("already waiting");
    });

    it("refuses when self-deploy is off, the host hasn't reported, or a deploy is running", async () => {
      const off = (ctx = await setup({ deployer: false }));
      expect((await off.req("POST", "/api/self-deploy/restart")).json().message).toContain("aren't set up on this install");
      await off.app.close();
      await off.close();
      await rm(off.dir, { recursive: true, force: true });

      const c = (ctx = await setup());
      const none = await c.req("POST", "/api/self-deploy/restart");
      expect(none.statusCode).toBe(409);
      expect(none.json().message).toContain("has not reported");
      await c.available({ deployed: B });
      await c.status({ id: randomUUID(), result: "running", message: "Running", to_commit: C, ended: "" });
      const busy = await c.req("POST", "/api/self-deploy/restart");
      expect(busy.statusCode).toBe(409);
      expect(busy.json().message).toContain("running now");
      expect(await readdir(path.join(c.dir, "inbox"))).toEqual([]);
    });

    it("is owner-only: no session, no restart", async () => {
      const c = (ctx = await setup());
      await c.available({ deployed: B });
      const r = await c.app.inject({ method: "POST", url: "/api/self-deploy/restart", payload: {} });
      expect([401, 403]).toContain(r.statusCode);
      expect(await readdir(path.join(c.dir, "inbox"))).toEqual([]);
    });

    it("tells the owner how it went, and starts no runner trial", async () => {
      const c = (ctx = await setup());
      await c.available({ deployed: B, tip: B });
      await c.status({ id: randomUUID(), target: "restart", result: "deployed", message: "Restarted at bbbbbbbb.", from_commit: B, to_commit: B });
      await c.selfDeploy.sync();
      const told = async (title: string) => (await c.db.select().from(notifications)).find((n) => n.title === title);
      expect(await told("Boss Man restarted (20 Oct, 12:03 UTC, bbbbbbbb)")).toMatchObject({ level: "note" });
      // A restart is not an update: the runner hold and the last-update record are left alone.
      const held = await c.db.select().from(settings).where(eq(settings.key, "self_deploy_runner_due"));
      const last = await c.db.select().from(settings).where(eq(settings.key, "self_deploy_last_server"));
      expect([held, last]).toEqual([[], []]);
      for (const [result, title, level] of [
        ["rejected", "Restart refused", "flag"],
        ["failed", "Restart failed (20 Oct, 12:03 UTC, bbbbbbbb)", "page"],
        ["rolled_back", "Restart switched back (20 Oct, 12:03 UTC, bbbbbbbb)", "page"],
      ] as const) {
        await c.status({ id: randomUUID(), target: "restart", result, message: "x", from_commit: B, to_commit: B });
        await c.selfDeploy.sync();
        expect(await told(title), result).toMatchObject({ level });
      }
    });
  });

  // BOS-487 (DR-020 B and C): the host says which services an update changes; a changed database or proxy gets its own card.
  describe("changed database and proxy (BOS-487)", () => {
    const commands = (texts: string[]) => texts.flatMap((t) => parseStep(t)).filter((p) => p.type === "command").map((p) => p.text);
    const handCard = async (c: Awaited<ReturnType<typeof setup>>, over: Record<string, unknown>) => {
      await c.available({ infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml"], ...LAYOUT, servicesChecked: true, ...over });
      await c.selfDeploy.sync();
      const [d] = await c.open();
      return d!.context as { handSteps?: string[]; rollback?: string; update?: { risks: string[] } };
    };
    const svcCards = async (c: Awaited<ReturnType<typeof setup>>) => (await c.todos()).filter((d) => d.dedupeKey?.startsWith("self-deploy:services:"));
    /** A second service instance on the same database with its own "quiet" answer, so a test can say the host is busy. */
    const withQuiet = (c: Awaited<ReturnType<typeof setup>>, quiet: () => Promise<boolean>) => selfDeployService(c.db, { dir: c.dir, notify: async () => undefined, hosts: async () => [{ name: "nas01", ownership: [] }], hostQuiet: quiet });
    /** Server update B ended well at 12:03; a call at 12:30 is past its standby window (the default 15 minutes + margin). */
    const deployedAndLater = async (c: Awaited<ReturnType<typeof setup>>, over: Record<string, unknown>, at = "2026-10-20T12:30:00Z") => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-20T12:04:00Z"));
      await c.available({ deployed: B, tip: B, commits: [], paths: [], ...LAYOUT, servicesChecked: true, changedServices: [], ...over });
      await c.status({ id: "", result: "deployed", from_commit: A, to_commit: B });
      await c.selfDeploy.sync();
      vi.setSystemTime(new Date(at));
    };
    afterEach(() => vi.useRealTimers());

    it("says plainly that the database's settings change, and never gives a restart as part of the server update", async () => {
      const c = (ctx = await setup());
      const x = await handCard(c, { changedServices: ["db"] });
      const text = x.handSteps!.join("\n");
      expect(x.update!.risks).toContain("This update changes the database's settings. Applying the update does not restart it; a separate card follows, with a backup first.");
      expect(text).toContain("A separate card follows");
      expect(text).not.toContain("Only if the database settings changed");
      expect(commands(x.handSteps!).join("\n")).not.toMatch(/ up -d --no-deps (db|proxy)|pg_dump/);
      expect(lintOwnerSteps([...x.handSteps!, x.rollback!], [{ name: "nas01", ownership: [] }]).refuse.filter((f) => f.rule !== "R11")).toEqual([]);
    });

    it("says the same about the proxy, and about both", async () => {
      const c = (ctx = await setup());
      const x = await handCard(c, { changedServices: ["proxy"] });
      expect(x.update!.risks).toContain("This update changes the proxy's settings. Applying the update does not restart it; a separate card follows.");
      await c.available({ changedServices: ["db", "proxy"], infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml"], ...LAYOUT, servicesChecked: true, tip: C });
      await c.selfDeploy.sync();
      const d = (await c.open()).find((o) => (o.context as { commit: string }).commit === C)!;
      const r = (d.context as { update: { risks: string[] } }).update.risks.join("\n");
      expect(r).toContain("database's settings");
      expect(r).toContain("proxy's settings");
    });

    it("says nothing about the database when the update does not change it", async () => {
      const c = (ctx = await setup());
      const x = await handCard(c, { changedServices: ["server"] });
      const all = [...x.handSteps!, ...x.update!.risks].join("\n");
      expect(all).not.toMatch(/database|proxy|separate card/i);
      // An older host script reports nothing about services at all: still nothing.
      const c2 = await handCard(c, { servicesChecked: undefined, tip: C });
      expect([...c2.handSteps!, ...c2.update!.risks].join("\n")).not.toMatch(/database's|proxy's|separate card|could not compare/i);
    });

    it("says honestly that the host could not compare, without a command, when the compose settings changed", async () => {
      const c = (ctx = await setup());
      const x = await handCard(c, { servicesChecked: false });
      const text = x.handSteps!.join("\n");
      expect(text).toContain("could not compare this host's service settings");
      expect(commands(x.handSteps!).join("\n")).not.toMatch(/ up -d --no-deps (db|proxy)/);
    });

    it("raises the database card once the server update has ended well, its standby window is over and the host is quiet", async () => {
      const c = (ctx = await setup());
      const svc = withQuiet(c, async () => true);
      // Inside the window: nothing yet.
      await deployedAndLater(c, { pendingServices: ["db"], dbStartedAt: "2026-10-20T10:00:00Z" }, "2026-10-20T12:10:00Z");
      await svc.sync();
      expect(await svcCards(c)).toHaveLength(0);
      // Past it: one card, with the backup first, the restart, and the checks.
      vi.setSystemTime(new Date("2026-10-20T12:30:00Z"));
      await c.available({ deployed: B, tip: B, commits: [], paths: [], ...LAYOUT, servicesChecked: true, changedServices: [], pendingServices: ["db"] });
      await svc.sync();
      const [card] = await svcCards(c);
      expect(card!.dedupeKey).toBe(`self-deploy:services:db:${B}`);
      expect(card!.tier).toBe("owner");
      const ctx2 = card!.context as { steps: string[]; check?: string; rollback?: string; target?: string };
      expect(ctx2.target).toBeUndefined(); // not a server update's to-do: the server catching up must not clear it
      const cmds = commands(ctx2.steps);
      expect(ctx2.steps[0]).toContain("unreachable for a few seconds");
      expect(cmds[0]).toContain("pg_dump");
      expect(cmds[0]).toContain(`db-backup-before-${B.slice(0, 8)}.sql.gz`);
      expect(cmds[0]).toContain("gzip -t");
      expect(cmds[1]).toBe("cd /srv/bm/src && docker compose up -d --no-deps db");
      expect(cmds.join("\n")).toContain("docker compose ps db");
      expect(cmds.join("\n")).toContain("server-green");
      // Raised before restart steps run: the order is backup, then the restart.
      expect(cmds.findIndex((x) => x.includes("pg_dump"))).toBeLessThan(cmds.findIndex((x) => x.includes("up -d")));
      expect(lintOwnerSteps(ctx2.steps, [{ name: "nas01", ownership: [] }]).refuse.filter((f) => f.rule !== "R11")).toEqual([]);
      // A second pass raises no second card (one per service and commit).
      vi.setSystemTime(new Date("2026-10-20T12:32:00Z"));
      await svc.sync();
      expect(await svcCards(c)).toHaveLength(1);
    });

    // BOS-2336: each refusal below fails on the old code, which put the owner's card out whatever the host's facts said.
    it("holds the database card when the host's own name is not the one its steps run on (R6): a CEO card, none for the owner", async () => {
      const c = (ctx = await setup());
      const svc = withQuiet(c, async () => true);
      await deployedAndLater(c, { pendingServices: ["db"] });
      setOwnerTodoFacts(async () => ({ serverHost: "other-box", hosts: [{ name: "other-box", ownership: [] }] }));
      try {
        await svc.sync();
      } finally {
        setOwnerTodoFacts(null);
      }
      expect(await svcCards(c)).toHaveLength(0);
      const fix = (await c.db.select().from(decisions)).filter((d) => d.dedupeKey?.startsWith("owner-todo-fix:self-deploy:services:db:"));
      expect(fix).toHaveLength(1);
      expect(fix[0]!.tier).toBe("ceo");
      expect(fix[0]!.question).toContain(`but Boss Man runs on "other-box"`); // the R6 host fence
    });

    it("holds the proxy card when its check names the standby colour (R31c): a CEO card, none for the owner", async () => {
      const c = (ctx = await setup());
      const svc = withQuiet(c, async () => true);
      await deployedAndLater(c, { pendingServices: ["proxy"] });
      setOwnerTodoFacts(async () => ({ serverHost: "nas01", values: { "compose.files": "docker-compose.yml,deploy/bluegreen.yml", "compose.bluegreen": "true", "compose.liveColour": "blue", "compose.cmd": "cd /srv/bm/src && docker compose -f docker-compose.yml -f deploy/bluegreen.yml", "paths.src": "/srv/bm/src" } }));
      try {
        await svc.sync();
      } finally {
        setOwnerTodoFacts(null);
      }
      expect(await svcCards(c)).toHaveLength(0);
      const fix = (await c.db.select().from(decisions)).filter((d) => d.dedupeKey?.startsWith("owner-todo-fix:self-deploy:services:proxy:"));
      expect(fix).toHaveLength(1);
      expect(fix[0]!.question).toContain("the copy that is not live");
    });

    it("waits for a quiet host: nothing is raised while it is busy, and the next pass raises it", async () => {
      const c = (ctx = await setup());
      let quiet = false;
      const svc = withQuiet(c, async () => quiet);
      await deployedAndLater(c, { pendingServices: ["db"] });
      await svc.sync();
      expect(await svcCards(c)).toHaveLength(0);
      quiet = true;
      vi.setSystemTime(new Date("2026-10-20T12:32:00Z"));
      await svc.sync();
      expect(await svcCards(c)).toHaveLength(1);
    });

    it("raises nothing when the last server update did not end well, or the host did not compare", async () => {
      const c = (ctx = await setup());
      const svc = withQuiet(c, async () => true);
      await deployedAndLater(c, { pendingServices: ["db"], servicesChecked: false });
      await svc.sync();
      expect(await svcCards(c)).toHaveLength(0);
      const c2 = (ctx = await setup());
      const svc2 = withQuiet(c2, async () => true);
      vi.setSystemTime(new Date("2026-10-20T12:30:00Z"));
      await c2.available({ deployed: B, tip: B, commits: [], paths: [], ...LAYOUT, servicesChecked: true, pendingServices: ["db"] });
      await c2.status({ id: "", result: "rolled_back", from_commit: B, to_commit: B });
      await svc2.sync();
      expect(await svcCards(c2)).toHaveLength(0);
    });

    it("gives the proxy card no backup, and clears a card by itself once the host sees the service recreated", async () => {
      const c = (ctx = await setup());
      const svc = withQuiet(c, async () => true);
      await deployedAndLater(c, { pendingServices: ["proxy"] });
      await svc.sync();
      const [card] = await svcCards(c);
      expect(card!.dedupeKey).toBe(`self-deploy:services:proxy:${B}`);
      const steps = (card!.context as { steps: string[] }).steps;
      expect(commands(steps).join("\n")).not.toContain("pg_dump");
      expect(commands(steps)[0]).toBe("cd /srv/bm/src && docker compose up -d --no-deps proxy");
      expect(lintOwnerSteps(steps, [{ name: "nas01", ownership: [] }]).refuse.filter((f) => f.rule !== "R11")).toEqual([]);
      // The host reports nothing pending any more: the card clears. An answer-less pass from an older host does not clear it.
      vi.setSystemTime(new Date("2026-10-20T12:31:00Z"));
      await c.available({ deployed: B, tip: B, commits: [], paths: [], ...LAYOUT, pendingServices: [] });
      await svc.sync();
      expect(await svcCards(c)).toHaveLength(1);
      vi.setSystemTime(new Date("2026-10-20T12:32:00Z"));
      await c.available({ deployed: B, tip: B, commits: [], paths: [], ...LAYOUT, servicesChecked: true, pendingServices: [] });
      await svc.sync();
      expect(await svcCards(c)).toHaveLength(0);
    });

    it("lints every variant of the card: db, proxy, both, unknown host, unknown folder", async () => {
      const facts = [{ name: "nas01", ownership: [] }];
      const seen: string[][] = []; // the first card of each variant, by variant number
      for (const [i, over] of [
        { pendingServices: ["db"] },
        { pendingServices: ["proxy"] },
        { pendingServices: ["db", "proxy"] },
        { pendingServices: ["db", "proxy"], bluegreen: undefined, liveColour: undefined },
        { pendingServices: ["db", "proxy"], srcDir: undefined },
        { pendingServices: ["db", "proxy"], bluegreen: false },
      ].entries()) {
        const c = (ctx = await setup());
        const svc = withQuiet(c, async () => true);
        await deployedAndLater(c, over);
        await svc.sync();
        const cards = await svcCards(c);
        expect(cards.length, `variant ${i}`).toBe((over.pendingServices as string[]).length);
        for (const card of cards) {
          const x = card.context as { steps: string[]; rollback?: string; check?: string };
          seen[i] ??= x.steps;
          expect(lintOwnerSteps([...x.steps, ...(x.rollback ? [x.rollback] : [])], facts).refuse.filter((f) => f.rule !== "R11"), `variant ${i}`).toEqual([]);
        }
        vi.useRealTimers();
        await ctx?.app.close();
        await ctx?.close();
        await rm(ctx!.dir, { recursive: true, force: true });
        ctx = undefined;
      }
      // Unknown host folder: no command at all, and it says so.
      const noSrc = seen[4]!.join("\n");
      expect(noSrc).toContain("can't tell where it is installed");
      expect(commands(seen[4]!)).toEqual([]);
      // Unknown blue/green layout: the ready check falls back to words.
      expect(seen[3]!.join("\n")).toContain("can't tell which server copy is live");
    });
  });
});

// BOS-420: the Deploy button and the hand-apply to-do go through the quiet-machine wait (deploy-wait.ts).
describe("self-deploy waits for a quiet machine (BOS-420)", () => {
  const headroom = (c: Awaited<ReturnType<typeof setup>>, availableMb: number) =>
    writeFile(path.join(c.dir, "outbox", "headroom.json"), JSON.stringify({ version: 1, writtenAt: new Date().toISOString(), availableMb, needMb: 4096 }));
  const waitRow = async (c: Awaited<ReturnType<typeof setup>>) => (await c.db.select().from(settings).where(eq(settings.key, "deploy_wait")))[0]?.value as { phase: string; origin: string; decisionId: string } | undefined;

  it("Deploy on a machine short of memory writes no request; the wait sends it once memory is free", async () => {
    const c = (ctx = await setup());
    await headroom(c, 1024);
    await c.available();
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" })).statusCode).toBe(200);
    expect(await readdir(path.join(c.dir, "inbox"))).toEqual([]);
    expect(await waitRow(c)).toMatchObject({ phase: "waiting", origin: "approve", decisionId: d!.id });
    expect((await c.req("GET", "/api/self-deploy/wait")).json()).toMatchObject({ on: true, phase: "waiting", quiet: { ready: false } });

    await headroom(c, 8192);
    await c.deployWait.step();
    // The request, plus the checked-merges list BOS-753 writes beside every server request.
    expect((await readdir(path.join(c.dir, "inbox"))).sort()).toEqual(["checked", "request.json"]);
    expect(JSON.parse(await readFile(path.join(c.dir, "inbox", "request.json"), "utf8"))).toMatchObject({ id: d!.id, commit: B });
    expect((await waitRow(c))?.phase).toBe("sent");
  });

  it("the owner can cancel a waiting update from Settings; nothing reaches the host", async () => {
    const c = (ctx = await setup());
    await headroom(c, 1024);
    await c.available();
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" });
    expect((await c.req("POST", "/api/self-deploy/wait/cancel")).json()).toEqual({ cancelled: true });
    expect(await waitRow(c)).toBeUndefined();
    expect(await readdir(path.join(c.dir, "inbox"))).toEqual([]);
  });

  it("Quiet the machine first on a hand-apply to-do starts a hand wait, keeps the to-do open and shows how quiet it is", async () => {
    const c = (ctx = await setup());
    await headroom(c, 1024);
    await c.available({ infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml"], ...LAYOUT });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Approve" });
    const [todo] = await c.todos();
    expect((await c.req("POST", `/api/decisions/${todo!.id}/answer`, { answer: "Quiet the machine first" })).statusCode).toBe(200);
    expect(await waitRow(c)).toMatchObject({ phase: "waiting", origin: "hand", decisionId: d!.id });
    const [still] = await c.todos();
    expect(still!.id).toBe(todo!.id);
    expect((still!.context as { quiet?: { ready: boolean; freeMb: number } }).quiet).toMatchObject({ ready: false, freeMb: 1024 });
    // Nothing is ever sent for a hand-applied update.
    await headroom(c, 8192);
    await c.deployWait.step();
    expect(await readdir(path.join(c.dir, "inbox"))).toEqual([]);
    const [ready] = await c.todos();
    expect((ready!.context as { quiet?: { ready: boolean } }).quiet?.ready).toBe(true);
    expect((await c.db.select().from(notifications)).some((n) => n.title === "Ready: the machine is quiet")).toBe(true);
  });
});

// BOS-3238 (1 Dec, the second time): BOS-2561 stopped a second card for the SAME commit only, and only from the button. A newer
// commit that passed while an approved update waited for a quiet machine raised a second Deploy card listing the same tickets.
describe("no second Deploy card while an approved server update is on its way (BOS-3238)", () => {
  const headroom = (c: Awaited<ReturnType<typeof setup>>, availableMb: number) =>
    writeFile(path.join(c.dir, "outbox", "headroom.json"), JSON.stringify({ version: 1, writtenAt: new Date().toISOString(), availableMb, needMb: 4096 }));
  const NEWER = { sha: C, subject: "Newer work" };
  const BOTH = [{ sha: B, subject: "Add rate limiting" }, NEWER];

  it("raises no card for a commit that passes while the approved update waits for a quiet machine; after it ran, a card lists only what is newer than the live version", async () => {
    const c = (ctx = await setup());
    await headroom(c, 1024);
    await c.available();
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" });
    expect(await readdir(path.join(c.dir, "inbox"))).toEqual([]); // not sent: the machine is not quiet
    // main moves on while the update waits: the host will take the newest passed version, so nothing new to decide
    await c.available({ tip: C, commits: BOTH });
    await c.selfDeploy.sync();
    expect(await c.open()).toHaveLength(0);
    // The machine goes quiet; the request is sent, taken and done: it went to B (the host took B, C came after).
    await headroom(c, 8192);
    await c.deployWait.step();
    await rm(path.join(c.dir, "inbox", "request.json"));
    await c.status({ id: d!.id, result: "deployed", from_commit: A, to_commit: B, ended: "2026-10-20T12:03:00Z" });
    await c.deployWait.step();
    await c.available({ deployed: B, tip: C, commits: [NEWER], checkedAt: "2026-10-20T12:10:00Z" });
    await c.selfDeploy.sync();
    const open = await c.open();
    expect(open).toHaveLength(1);
    expect(open[0]!.context).toMatchObject({ target: "server", commit: C, fromCommit: B });
    // It lists only the change since the live version, not the ones the update already carried.
    expect(open[0]!.question).toContain("Update Boss Man now? 1 change is ready.");
    expect(open[0]!.question).not.toContain("->");
    expect(JSON.stringify(open[0]!.context)).toContain("Newer work");
    expect(JSON.stringify(open[0]!.context)).not.toContain("Add rate limiting");
  });

  it("raises no card while the approved update is held behind a runner update either", async () => {
    const c = (ctx = await setup());
    await c.available();
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" });
    // The shape a queued runner update leaves while it waits for its trial to end: the approval is kept in the server's
    // own row and nothing is in the host's inbox.
    await rm(path.join(c.dir, "inbox", "request.json"));
    const soon = new Date(Date.now() + 10 * 60_000).toISOString();
    await c.db.insert(settings).values({ key: "self_deploy_runner_due", value: { commit: A, fromCommit: A, after: soon, offer: true, needs: A, pressed: new Date().toISOString() } });
    await c.db.insert(settings).values({ key: "self_deploy_held_server", value: { id: d!.id, commit: B, since: new Date().toISOString() } });
    await c.available({ tip: C, commits: BOTH });
    await c.selfDeploy.sync();
    expect(await c.open()).toHaveLength(0);
  });

  it("deployLatest says the approved update is waiting, with nothing in the host's inbox yet", async () => {
    const c = (ctx = await setup());
    await headroom(c, 1024);
    await c.available();
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" });
    // The state that was missed: a deploy_wait row, no inbox file, no host status. Both the button and the poll read it.
    expect(await readdir(path.join(c.dir, "inbox"))).toEqual([]);
    expect((await c.db.select().from(settings).where(eq(settings.key, "deploy_wait")))[0]?.value).toMatchObject({ phase: "waiting", origin: "approve", decisionId: d!.id });
    expect(await c.selfDeploy.deployLatest()).toMatchObject({ error: expect.stringContaining("already approved and waiting") });
    expect(await c.open()).toHaveLength(0);
  });

  it("holds the card through the standby window and the handover too, where a second approval is refused, and raises it when they end", async () => {
    const c = (ctx = await setup());
    await headroom(c, 8192);
    await c.available();
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" });
    await rm(path.join(c.dir, "inbox", "request.json"));
    // The host just deployed B (ended now), so the update is live and in its standby window.
    await c.status({ id: d!.id, result: "deployed", from_commit: A, to_commit: B, started: new Date(Date.now() - 60_000).toISOString(), ended: new Date().toISOString() });
    await c.deployWait.step();
    const row = async () => (await c.db.select().from(settings).where(eq(settings.key, "deploy_wait")))[0]?.value as { phase: string } | undefined;
    expect((await row())?.phase).toBe("window");
    const fresh = () => new Date(Date.now() + 60_000).toISOString();
    await c.available({ deployed: B, tip: C, commits: [NEWER], checkedAt: fresh() });
    await c.selfDeploy.sync();
    expect(await c.open()).toHaveLength(0);
    expect(await c.selfDeploy.deployLatest()).toMatchObject({ error: expect.stringContaining("already approved and on trial") });
    // Handover to the runner update: the same.
    await c.db.update(settings).set({ value: { ...(await row()), phase: "handover", handoverSince: new Date().toISOString() } }).where(eq(settings.key, "deploy_wait"));
    await c.available({ deployed: B, tip: C, commits: [NEWER], checkedAt: fresh() });
    await c.selfDeploy.sync();
    expect(await c.open()).toHaveLength(0);
    expect(await c.selfDeploy.deployLatest()).toMatchObject({ error: expect.stringContaining("already approved and handing over to the runner update") });
    // Both are over: the card for what is newer than the live version comes.
    await c.db.delete(settings).where(eq(settings.key, "deploy_wait"));
    await c.available({ deployed: B, tip: C, commits: [NEWER], checkedAt: fresh() });
    await c.selfDeploy.sync();
    expect((await c.open()).map((x) => x.context)).toMatchObject([{ commit: C, fromCommit: B }]);
  });

  it("raises nothing from an offer written before the host's last server deploy ended, whatever version that deploy took", async () => {
    const c = (ctx = await setup());
    // The host deployed B (the newest passed version when it ran); this offer still counts from A to C.
    await c.status({ result: "deployed", from_commit: A, to_commit: B, ended: "2026-10-20T12:03:00Z" });
    await c.available({ deployed: A, tip: C, commits: BOTH, checkedAt: "2026-10-20T12:00:00Z" });
    await c.selfDeploy.sync();
    expect(await c.open()).toHaveLength(0);
    // The host rewrites its offer from B: now the card is for the one change after it.
    await c.available({ deployed: B, tip: C, commits: [NEWER], checkedAt: "2026-10-20T12:10:00Z" });
    await c.selfDeploy.sync();
    expect((await c.open()).map((d) => d.context)).toMatchObject([{ commit: C, fromCommit: B }]);
  });

  it("closes an open card whose range starts at a version that no longer runs, with a line in the feed, and raises the right one", async () => {
    const c = (ctx = await setup());
    await c.available();
    await c.selfDeploy.sync();
    const [old] = await c.open();
    expect(old!.context).toMatchObject({ commit: B, fromCommit: A });
    // Something else put a version in (the same tip is still offered): the old card counts changes that are already live.
    const D = "d".repeat(40);
    await c.available({ deployed: D, tip: B, commits: [{ sha: B, subject: "Add rate limiting" }], checkedAt: "2026-10-20T12:10:00Z" });
    await c.selfDeploy.sync();
    const [gone] = await c.db.select().from(decisions).where(eq(decisions.id, old!.id));
    expect(gone).toMatchObject({ status: "withdrawn" });
    const msg = (gone!.context as { result?: { message: string } }).result?.message ?? "";
    expect(msg).toContain("Closed the server update card:");
    expect(msg).toContain(`version ${D.slice(0, 8)} runs now`);
    expect(msg).not.toContain("->");
    expect(msg).not.toMatch(/Deploy card/);
    expect(msg.match(/\b[0-9a-f]{8}\b/gi) ?? []).toHaveLength(1);
    expect((await c.db.select().from(activity)).some((a) => a.summary.includes("Closed the server update card:") && a.summary.includes(`version ${D.slice(0, 8)} runs now`) && !a.summary.includes("->"))).toBe(true);
    const open = await c.open();
    expect(open).toHaveLength(1);
    expect(open[0]!.id).not.toBe(old!.id);
    expect(open[0]!.context).toMatchObject({ commit: B, fromCommit: D });
  });

  it("a runner update waiting for runs to finish takes the press and the second card", async () => {
    const c = (ctx = await setup());
    await c.available({ deployed: A, tip: A, commits: [] });
    const since = new Date();
    const value = { reason: "runner update", kind: "update", since: since.toISOString(), deadline: new Date(since.getTime() + 30 * 60_000).toISOString(), minutes: 30 };
    await c.db.insert(settings).values({ key: "maintenance", value });
    expect(await c.selfDeploy.updateRunners()).toMatchObject({ error: expect.stringContaining("already under way") });
    expect((await c.open()).filter((d) => (d.context as { target: string }).target === "runner")).toHaveLength(0);
  });
});

// BOS-639: on 6–7 Nov the BOS-410 memory fix merged at 08:44, but its deploy card looked like every other
// one, and the live server stayed on the old code for 12 hours. A ticket marked "fixes live" now heads the
// card, pages the owner once and sorts first; an unmarked card is unchanged.
describe("a deploy card carrying the fix for a live problem (BOS-639)", () => {
  const HEADING = "Urgent: contains the fix for server freezes as memory climbs (BOS-410)";
  async function seed(c: Awaited<ReturnType<typeof setup>>, opts: { marked: boolean }) {
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    // Urgent and high priority on both: the marker is never guessed from either.
    const [fix] = await c.db
      .insert(tickets)
      .values({ companyId: co!.id, projectId: p!.id, title: "Server memory fix", number: 410, urgent: true, risk: "high", ...(opts.marked ? { fixesLive: "server freezes as memory climbs." } : {}) })
      .returning();
    const [other] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Plan page titles are cut off", number: 200, urgent: true }).returning();
    const commits = [
      { sha: B, subject: `Merge "Server memory fix" (${fix!.id})` },
      { sha: C, subject: `Merge "Plan page titles are cut off" (${other!.id})` },
    ];
    // A hands-on card (steps for the owner) raised after the deploy card: the do-this-next order (BOS-551)
    // breaks the tie between two hands-on cards newest first, so without the marker it goes on top.
    const newer = async () =>
      (await c.db.insert(decisions).values({ companyId: co!.id, kind: "question", question: "A newer question", options: ["Done", "Not now"], recommendedOption: "Done", context: { type: "question", steps: ["Open Settings → Secrets and add the key"] }, createdAt: new Date(Date.now() + 60_000) }).returning())[0]!;
    return { co: co!, fix: fix!, commits, newer };
  }
  type Urgent = { heading: string; fixes: Array<{ ticketId: string; ref: string; symptom: string }>; repeat?: boolean };
  const urgentOf = (d: { context: unknown }) => (d.context as { urgent?: Urgent }).urgent;

  it("heads the card with the symptom, pages the owner once, and sorts it first", async () => {
    const c = (ctx = await setup());
    const s = await seed(c, { marked: true });
    await c.available({ commits: s.commits });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect(d!.question.split("\n\n")[0]).toBe(`${HEADING}.`);
    expect(d!.question).toContain("Update Boss Man now?");
    expect(urgentOf(d!)).toEqual({ heading: HEADING, fixes: [{ ticketId: s.fix.id, ref: "BOS-410", symptom: "server freezes as memory climbs." }] });
    // Boss Man still never deploys by itself: the owner approves.
    expect(await readdir(path.join(c.dir, "inbox"))).toEqual([]);
    expect(d!.options).toEqual(["Deploy", "Leave it for now"]);

    const newer = await s.newer();
    await c.notes.syncDecisions();
    const sent = await c.db.select().from(notifications);
    expect(sent.find((n) => n.decisionId === d!.id)).toMatchObject({ requested: "page", level: "page", title: HEADING });
    expect(sent.find((n) => n.decisionId === newer.id)).toMatchObject({ level: "ask" });
    const queue = (await c.req("GET", "/api/decisions")).json() as Array<{ id: string }>;
    expect(queue.map((q) => q.id)).toEqual([d!.id, newer.id]);

    // Main moves on: the new card still leads with the fix and still sorts first, but the owner isn't paged again.
    await c.available({ tip: C, commits: [...s.commits, { sha: C, subject: "Tidy a comment" }] });
    await c.selfDeploy.sync();
    const [d2] = await c.open();
    expect(d2!.id).not.toBe(d!.id);
    expect(d2!.question.split("\n\n")[0]).toBe(`${HEADING}.`);
    expect(urgentOf(d2!)).toMatchObject({ heading: HEADING, repeat: true });
    await c.notes.syncDecisions();
    expect((await c.db.select().from(notifications)).find((n) => n.decisionId === d2!.id)).toMatchObject({ requested: "ask", title: HEADING });
    expect((await c.db.select().from(notifications)).filter((n) => n.requested === "page")).toHaveLength(1);
    expect(((await c.req("GET", "/api/decisions")).json() as Array<{ id: string }>)[0]!.id).toBe(d2!.id);
  });

  it("quiet hours still lower the page", async () => {
    const c = (ctx = await setup());
    const s = await seed(c, { marked: true });
    const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
    await c.notes.setSettings({ ...(await c.notes.getSettings()), quietHours: { start: hhmm(Date.now() - 3_600_000), end: hhmm(Date.now() + 3_600_000), timeZone: "UTC" } });
    await c.available({ commits: s.commits });
    await c.selfDeploy.sync();
    await c.notes.syncDecisions();
    const [n] = await c.db.select().from(notifications);
    expect(n).toMatchObject({ requested: "page", demotedBy: "quiet hours", title: HEADING });
    expect(n!.level).not.toBe("page");
  });

  it("an unmarked card is unchanged: no heading, an ordinary ask, newest first", async () => {
    const c = (ctx = await setup());
    const s = await seed(c, { marked: false });
    await c.available({ commits: s.commits });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect(d!.question).toMatch(/^Update Boss Man now\? /);
    expect(d!.question).not.toContain("Urgent");
    expect(urgentOf(d!)).toBeUndefined();
    const newer = await s.newer();
    await c.notes.syncDecisions();
    expect((await c.db.select().from(notifications)).find((n) => n.decisionId === d!.id)).toMatchObject({ requested: "ask", level: "ask", title: "App Co needs a decision" });
    expect(((await c.req("GET", "/api/decisions")).json() as Array<{ id: string }>).map((q) => q.id)).toEqual([newer.id, d!.id]);
  });

  // BOS-1462: a live fix whose only step is the runner update used to get a silent, routine runner card.
  it("a runner card carries the heading and pages once when a fixes-live ticket only needs the runners rebuilt", async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const [fix] = await c.db
      .insert(tickets)
      .values({ companyId: co!.id, projectId: p!.id, title: "Runner fix", number: 410, systemState: "done", mergeCommit: B, ownerSetup: "Build and update runners", fixesLive: "server freezes as memory climbs." })
      .returning();
    // The server card carries no marked ticket itself; the fix is only in the runner image.
    await c.available({ runnerChanged: true, commits: [{ sha: B, subject: "Add rate limiting" }] });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" });
    await rm(path.join(c.dir, "inbox", "request.json"));
    await c.status({ id: d!.id, result: "deployed", message: "Deployed aaaaaaaa to bbbbbbbb." });
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
    const [runner] = await c.open();
    expect(runner).toMatchObject({ context: { type: "self_deploy", target: "runner", commit: B } });
    expect(runner!.question.split("\n\n")[0]).toBe(`${HEADING}.`);
    expect(urgentOf(runner!)).toEqual({ heading: HEADING, fixes: [{ ticketId: fix!.id, ref: "BOS-410", symptom: "server freezes as memory climbs." }] });
    await c.notes.syncDecisions();
    const sent = await c.db.select().from(notifications);
    expect(sent.find((n) => n.decisionId === runner!.id)).toMatchObject({ requested: "page", level: "page", title: HEADING });

    // A second runner card for the same fix (the owner said "Not now", then pressed the button) is a repeat: it
    // keeps the heading text but is routine again, so the owner is not paged twice for one fix.
    await c.req("POST", `/api/decisions/${runner!.id}/answer`, { answer: "Not now" });
    await c.selfDeploy.updateRunners(); // the card the press raises; the route then approves it (BOS-2859)
    const [again] = (await c.open()).filter((d) => (d.context as { target?: string }).target === "runner");
    expect(again!.id).not.toBe(runner!.id);
    expect(urgentOf(again!)).toMatchObject({ heading: HEADING, repeat: true });
    await c.notes.syncDecisions();
    const all = await c.db.select().from(notifications);
    expect(all.filter((n) => n.requested === "page")).toHaveLength(1);
    expect(all.find((n) => n.decisionId === again!.id)).toMatchObject({ requested: "ask", title: HEADING });
  });

  // BOS-1805 (18 Nov 14:59): a runner card for the live 84aa64cc was headed "Urgent: contains the fix for … (BOS-1762)"
  // because the heading was read from the host's offer (what the NEXT server deploy brings), and BOS-1762 had only just
  // reached main as 7704a0c6. The owner rebuilt the runners and nothing changed.
  it("a runner card is headed only by a fix its image contains, never by the server offer's range (BOS-1805)", async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const MERGE_FIX = "Merges keep re-testing every time main moves";
    // Merged as C (runner code), waiting to go live: not done, and no setup step but the runner update.
    const [fix] = await c.db
      .insert(tickets)
      .values({ companyId: co!.id, projectId: p!.id, title: "Merge gate fix", number: 1762, systemState: "blocked", mergeCommit: C, touchesRunner: true, mergedAt: new Date(), fixesLive: MERGE_FIX })
      .returning();
    const heading = `Urgent: contains the fix for ${MERGE_FIX} (BOS-1762)`;

    // The server runs A; the fix is in the offer A..C only. The runner card is for A, whose image lacks the fix.
    await c.available({ deployed: A, tip: C, commits: [{ sha: C, subject: `Merge "Merge gate fix" (${fix!.id})` }] });
    const r = await c.selfDeploy.updateRunners();
    const [card] = await c.db.select().from(decisions).where(eq(decisions.id, (r as { decisionId: string }).decisionId));
    expect(card!.context).toMatchObject({ target: "runner", commit: A });
    expect(card!.question).not.toContain("Urgent");
    expect((card!.context as { urgent?: unknown }).urgent).toBeUndefined();

    // Once the server runs C, the runner card for C builds the fix into the image: now it carries the heading.
    await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Not now" });
    await c.available({ deployed: C, tip: C, commits: [] });
    const r2 = await c.selfDeploy.updateRunners();
    const [card2] = await c.db.select().from(decisions).where(eq(decisions.id, (r2 as { decisionId: string }).decisionId));
    expect(card2!.context).toMatchObject({ target: "runner", commit: C });
    expect(card2!.question.split("\n\n")[0]).toBe(`${heading}.`);
  });
});

// BOS-1805 (18 Nov 14:37): the owner answered "Deploy" and the live commit never moved, with nobody told why.
describe("an approved server update that leaves the live commit unchanged (BOS-1805)", () => {
  it("tells the owner and wakes the CEO with the host's reason", async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies).limit(1);
    const [ceo] = await c.db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, co!.id), eq(agents.role, "ceo")));
    await c.available();
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" })).statusCode).toBe(200);
    await rm(path.join(c.dir, "inbox", "request.json"));
    await c.status({ id: d!.id, result: "rejected", message: "Refused: another deploy ran 3 minutes ago. Try again in 7 minute(s).", from_commit: A, to_commit: B });
    await c.selfDeploy.sync();
    await c.selfDeploy.sync();
    const refused = (await c.db.select().from(notifications)).find((n) => n.title.startsWith("Update refused: server update"));
    expect(refused?.title).toContain(B.slice(0, 8));
    expect(refused?.body).toContain("Try again in 7 minute(s)");
    const told = (await c.db.select().from(wakes)).filter((w) => w.agentId === ceo!.id && w.reason === DEPLOY_UNCHANGED_REASON);
    expect(told).toHaveLength(1);
    expect(told[0]!.note).toContain(`card ${d!.id.slice(0, 8)}`);
    expect(told[0]!.note).toContain('the host reported "rejected": Refused: another deploy ran 3 minutes ago.');
  });

  it("a deploy that changed the live commit wakes nobody", async () => {
    const c = (ctx = await setup());
    await c.available();
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" });
    await rm(path.join(c.dir, "inbox", "request.json"));
    await c.status({ id: d!.id, result: "deployed", message: "Deployed aaaaaaaa to bbbbbbbb." });
    await c.selfDeploy.sync();
    expect((await c.db.select().from(wakes)).filter((w) => w.reason === DEPLOY_UNCHANGED_REASON)).toHaveLength(0);
  });

  // BOS-5101: "nothing new" because the approved commit is already live (even inside a later commit) is not an update
  // that left the server as it was, so it wakes nobody.
  it("nothing new when the live server already contains the approved commit wakes nobody", async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies).limit(1);
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const now = Date.now();
    await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Approved", number: 4001, mergeCommit: B, mergedAt: new Date(now - 120_000) });
    await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Later", number: 4002, mergeCommit: C, mergedAt: new Date(now - 60_000) });
    await c.available({ deployed: A, tip: B });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" });
    await rm(path.join(c.dir, "inbox", "request.json"));
    await c.available({ deployed: C, tip: C });
    await c.status({ id: d!.id, result: "nothing_new", message: "Nothing new: cccccccc is already deployed.", from_commit: C, to_commit: C });
    await c.selfDeploy.sync();
    expect((await c.db.select().from(wakes)).filter((w) => w.reason === DEPLOY_UNCHANGED_REASON)).toHaveLength(0);
  });

  it("BOS-5101: a replay refusal is read by lastReplay() from replayed.json (new host) or status.json (old host) and left out of status()", async () => {
    const c = (ctx = await setup());
    const svc = selfDeployService(c.db, { dir: c.dir, notify: async () => ({}) });
    const id = randomUUID();
    const now = Date.now();
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
    const replay = { id, target: "server", result: "rejected", message: "Rejected: this request was already handled.", from_commit: A, to_commit: B, started: iso(10_000), ended: iso(9_000), backup: "" };
    await c.status({ id: B, result: "deployed", message: "Deployed.", ended: iso(60_000) });
    await c.outbox("replayed.json", { ...replay, replayed: "true" });
    expect(await svc.status()).toMatchObject({ id: B, result: "deployed" });
    expect(await svc.lastReplay()).toMatchObject({ id, result: "rejected", replayed: "true" });
    // Old host script wrote the replay refusal over status.json, and an older rate-limit refusal is still in refused.json.
    await rm(path.join(c.dir, "outbox", "replayed.json"));
    await c.status(replay);
    await c.outbox("refused.json", { id: randomUUID(), target: "server", result: "rejected", message: "Refused: another deploy ran 3 minutes ago. Try again in 7 minute(s).", from_commit: A, to_commit: B, started: iso(300_000), ended: iso(299_000), backup: "" });
    expect(await svc.status()).toBeNull();
    expect(await svc.lastReplay()).toMatchObject({ id, result: "rejected" });
    expect((await svc.overview()).previousRun).toBeNull();
    // A runner-target replay is ignored as a result too: a real runner build stays the last result.
    await rm(path.join(c.dir, "outbox", "refused.json"));
    await c.status({ id: randomUUID(), target: "runner", result: "deployed", message: "Runner image built.", ended: iso(20_000) });
    await c.outbox("replayed.json", { ...replay, id: randomUUID(), target: "runner", replayed: "true" });
    expect(await svc.status()).toMatchObject({ target: "runner", result: "deployed" });
  });
});

// BOS-2554 (24 Nov 22:25): the update to f30c4e2f failed at "Building green"; Boss Man at once offered a new card with
// Deploy recommended while an agent's card asked the owner for the deploy log "before you press Deploy again".
describe("after a failed update the next card is held while it is diagnosed (BOS-2554, DR-076 A)", () => {
  const ceoWakes = async (c: Awaited<ReturnType<typeof setup>>) => {
    const [co] = await c.db.select().from(companies).limit(1);
    const [ceo] = await c.db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, co!.id), eq(agents.role, "ceo")));
    // BOS-2609: every CEO wake about a broken update has its own reason, which passes every update and wrap-up hold.
    return (await c.db.select().from(wakes)).filter((w) => w.agentId === ceo!.id && w.reason === FAILED_UPDATE_REASON);
  };
  const release =(c: Awaited<ReturnType<typeof setup>>, outcome: "retry_safe" | "do_not_retry", ownerText: string, subject?: "server_deploy" | "runner_update") => releaseHold(c.db, { by: "Dougal", isCeo: true, outcome, ownerText, ...(subject ? { subject } : {}) });
  const failOnce = async (c: Awaited<ReturnType<typeof setup>>) => {
    await c.available();
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" })).statusCode).toBe(200);
    await rm(path.join(c.dir, "inbox", "request.json"));
    await c.status({ id: d!.id, result: "failed", message: "Building green failed." });
    // The host rewrites its offer after the run: main is still ahead of what runs.
    await c.available();
    await c.selfDeploy.sync();
    return d!;
  };
  const serverCards = async (c: Awaited<ReturnType<typeof setup>>) => (await c.open()).filter((d) => (d.context as { target?: string }).target === "server");

  it("failed update + open diagnosis: no card by itself, the CEO is told how to release it, and the owner's own press says Held with Not now recommended", async () => {
    const c = (ctx = await setup());
    await failOnce(c);
    expect(await serverCards(c)).toHaveLength(0);
    // The pass runs every 30 s: still nothing on later passes.
    await c.available();
    await c.selfDeploy.sync();
    expect(await serverCards(c)).toHaveLength(0);
    const told = await ceoWakes(c);
    expect(told).toHaveLength(1);
    expect(told[0]!.note).toContain("action release_hold, outcome retry_safe");
    expect(told[0]!.note).toContain("within 120 minutes");
    // Deploy latest (the owner's own press) still gets a card, but it never recommends Deploy.
    const r = (await c.selfDeploy.deployLatest()) as { decisionId: string };
    const [held] = await c.db.select().from(decisions).where(eq(decisions.id, r.decisionId));
    expect(held!.recommendedOption).toBe("Leave it for now");
    // BOS-2609: no project to open a diagnosis ticket in here, so the card says nobody is assigned, never "being looked into".
    expect(held!.question).toMatch(/^Held: the last server update \(to bbbbbbbb\) failed at [^.]*\. The CEO was alerted: raised at \d\d:\d\d UTC, nobody has picked it up yet\./);
    expect(held!.question).not.toContain("being looked into");
    expect(held!.question).toContain("If a card asks you for the update's log, answer that one first.");
    const hold = (await currentHold(c.db, "server_deploy"))!;
    expect(held!.context).toMatchObject({ holdStamp: `${hold.id}:held` });
    // The Settings overview carries the hold, with the same words.
    expect((await c.selfDeploy.overview()).failureHolds).toEqual([expect.objectContaining({ subject: "server_deploy", commit: B, outcome: null, words: expect.stringMatching(/^Held: /) })]);
  });

  it("diagnosis says retry is safe: the owner gets one card with Deploy recommended and the agent's words on it", async () => {
    const c = (ctx = await setup());
    await failOnce(c);
    await c.selfDeploy.deployLatest(); // a held card from an owner's press, which must be replaced, not left beside it
    const r = await release(c, "retry_safe", "The build ran out of disk space; space is freed, so a retry is safe.");
    expect(r.ok).toBe(true);
    await c.available();
    await c.selfDeploy.sync();
    const cards = await serverCards(c);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.recommendedOption).toBe("Deploy");
    expect(cards[0]!.question).toMatch(/^The last server update \(to bbbbbbbb\) failed at .*\. Dougal looked into it: The build ran out of disk space; space is freed, so a retry is safe\./);
    // Releasing twice says so, and changes nothing.
    expect((await release(c, "retry_safe", "again")).ok).toBe(false);
  });

  it("only the CEO, or the assignee of the ticket the CEO linked, may release (Brains, DR-076 A)", async () => {
    const c = (ctx = await setup());
    await failOnce(c);
    const [co] = await c.db.select().from(companies).limit(1);
    const [dougal] = await c.db.insert(agents).values({ companyId: co!.id, name: "Dougal", role: "worker", agentKind: "claude" }).returning();
    const [rex] = await c.db.insert(agents).values({ companyId: co!.id, name: "Rex", role: "worker", agentKind: "claude" }).returning();
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const [t] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Update failed at Building green", number: 2550, assigneeAgentId: dougal!.id }).returning();
    const as = (a: { id: string; name: string }) => releaseHold(c.db, { by: a.name, agentId: a.id, isCeo: false, outcome: "retry_safe", ownerText: "Disk freed." });
    // Unlinked: nobody but the CEO, and the refusal says how to get it linked.
    const unlinked = await as(dougal!);
    expect(unlinked).toMatchObject({ ok: false, text: expect.stringContaining("link_hold") });
    expect((await currentHold(c.db, "server_deploy"))!.releasedAt).toBeNull();
    // The CEO links it to Dougal's ticket: Dougal may release, Rex still may not.
    expect((await linkHold(c.db, { ticketId: t!.id })).ok).toBe(true);
    expect(await as(rex!)).toMatchObject({ ok: false, text: expect.stringContaining("assignee of the ticket diagnosing") });
    const r = await as(dougal!);
    expect(r.ok).toBe(true);
    expect((await currentHold(c.db, "server_deploy"))).toMatchObject({ releasedBy: "Dougal", outcome: "retry_safe", ticketId: t!.id });
  });

  it("link_hold with nothing held says so", async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies).limit(1);
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const [t] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "x", number: 1 }).returning();
    expect(await linkHold(c.db, { ticketId: t!.id })).toEqual({ ok: false, text: expect.stringContaining("Nothing is held") });
  });

  it("diagnosis says do not retry: the failed version is never offered by itself, a newer one is, with Deploy recommended", async () => {
    const c = (ctx = await setup());
    await failOnce(c);
    await release(c, "do_not_retry", "This version has a broken migration; the fix is merging now.");
    await c.available();
    await c.selfDeploy.sync();
    expect(await serverCards(c)).toHaveLength(0);
    // The owner's own press for that very version: Leave it for now recommended, with the reason.
    const r = (await c.selfDeploy.deployLatest()) as { decisionId: string };
    const [same] = await c.db.select().from(decisions).where(eq(decisions.id, r.decisionId));
    expect(same!.recommendedOption).toBe("Leave it for now");
    expect(same!.question).toContain("it should not be tried again. Dougal: This version has a broken migration");
    // The fix merges: main moves on, and the newer version is offered with Deploy recommended.
    await c.available({ tip: C, commits: [{ sha: C, subject: "Fix the migration" }, { sha: B, subject: "Add rate limiting" }] });
    await c.selfDeploy.sync();
    const cards = await serverCards(c);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ recommendedOption: "Deploy", context: { commit: C } });
    expect(cards[0]!.question).toContain("that version won't be offered again. Dougal: This version has a broken migration");
  });

  it("no diagnosis: after the hold time the card goes to the owner saying the cause is unknown, Not now recommended, and the CEO is woken", async () => {
    const c = (ctx = await setup());
    await failOnce(c);
    await c.db.update(ownerHolds).set({ releaseBy: new Date(Date.now() - 60_000) });
    await c.available();
    await c.selfDeploy.sync();
    const cards = await serverCards(c);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.recommendedOption).toBe("Leave it for now");
    expect(cards[0]!.question).toMatch(/^The last server update \(to bbbbbbbb\) failed at .*\. Nobody has confirmed the cause yet, so trying again may fail the same way: wait until we tell you a retry is safe\./);
    // BOS-3079: the card's own option stays "Leave it for now" (a button on that card); its words never point the owner at one on Settings.
    expect(cards[0]!.question).not.toContain("Leave it for now is recommended");
    expect(cards[0]!.question).not.toContain("Not now is recommended");
    expect(await currentHold(c.db, "server_deploy")).toMatchObject({ releasedBy: "timeout", outcome: "unknown" });
    // A note joins a wake still waiting (the failure's own wake here), so count the notes, not the rows.
    const timeoutNotes = async () => (await ceoWakes(c)).map((w) => w.note ?? "").join("\n").split("Nobody released the hold on the server update").length - 1;
    expect(await timeoutNotes()).toBe(1);
    // Later passes don't tell the CEO again.
    await c.available();
    await c.selfDeploy.sync();
    expect(await timeoutNotes()).toBe(1);
    // A release after that replaces the "cause unknown" card with the plain one.
    expect((await release(c, "retry_safe", "A one-off network blip.")).ok).toBe(true);
    await c.available();
    await c.selfDeploy.sync();
    const after = await serverCards(c);
    expect(after).toHaveLength(1);
    expect(after[0]!.recommendedOption).toBe("Deploy");
    expect(after[0]!.question).toContain("Dougal looked into it: A one-off network blip.");
  });

  it("the hold time is a setting", async () => {
    const c = (ctx = await setup());
    await c.db.insert(settings).values({ key: "owner_hold_minutes", value: 30 });
    await failOnce(c);
    const h = (await currentHold(c.db, "server_deploy"))!;
    expect(h.releaseBy.getTime() - h.createdAt.getTime()).toBe(30 * 60_000);
  });

  it("a later successful deploy ends the hold, and a refusal never starts one", async () => {
    const c = (ctx = await setup());
    await failOnce(c);
    await c.status({ id: randomUUID(), result: "deployed", message: "Deployed by hand.", ended: "2026-10-20T13:03:00Z" });
    await c.selfDeploy.sync();
    expect(await currentHold(c.db, "server_deploy")).toBeNull();
    await c.status({ id: randomUUID(), result: "rejected", message: "Refused: another deploy ran 3 minutes ago.", ended: "2026-10-20T13:05:00Z" });
    await c.available({ deployed: B, tip: C, commits: [{ sha: C, subject: "More" }] });
    await c.selfDeploy.sync();
    expect(await currentHold(c.db, "server_deploy")).toBeNull();
    const cards = await serverCards(c);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.recommendedOption).toBe("Deploy");
    expect(cards[0]!.context).not.toHaveProperty("holdStamp");
  });

  it("a failed runner build holds the runner card the same way, and its release brings it back", async () => {
    const c = (ctx = await setup());
    await c.available({ runnerChanged: true });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" });
    await rm(path.join(c.dir, "inbox", "request.json"));
    await c.status({ id: d!.id, result: "deployed", message: "Deployed aaaaaaaa to bbbbbbbb." });
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
    const [runner] = await c.open();
    expect(runner!.context).toMatchObject({ target: "runner" });
    expect((await c.req("POST", `/api/decisions/${runner!.id}/answer`, { answer: "Update runners" })).statusCode).toBe(200);
    await rm(path.join(c.dir, "inbox", "request.json"));
    await c.status({ id: runner!.id, target: "runner", result: "failed", message: "The runner image build failed.", from_commit: B, to_commit: B, ended: "2026-10-20T12:10:00Z" });
    await c.selfDeploy.sync();
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
    expect(await c.open()).toHaveLength(0);
    expect(await currentHold(c.db, "runner_update")).toMatchObject({ commit: B, result: "failed", releasedAt: null });
    expect((await ceoWakes(c)).at(-1)!.note).toContain("A runner update (to bbbbbbbb) ended \"failed\"");
    expect((await release(c, "retry_safe", "The registry was down for a minute; it is back.")).ok).toBe(true);
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
    // Released: the kept offer comes back by itself, recommending the update, with the agent's words.
    const cards = await c.open();
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ recommendedOption: "Update runners", context: { target: "runner", commit: B } });
    expect(cards[0]!.question).toContain("Dougal looked into it: The registry was down for a minute; it is back.");
  });

  it("the owner's Build and update runners press while a runner hold is open is queued, and starts once it is released", async () => {
    const c = (ctx = await setup());
    await c.available({ deployed: B, tip: B });
    await c.status({ id: randomUUID(), target: "runner", result: "failed", message: "The runner image build failed.", from_commit: B, to_commit: B, ended: "2026-10-20T12:10:00Z" });
    await c.selfDeploy.sync();
    expect(await c.selfDeploy.updateRunners()).toMatchObject({ queued: true, message: expect.stringContaining("The last runner update failed and the runners can't be updated until we know a retry is safe. The CEO was alerted: raised at") });
    await c.selfDeploy.sync();
    expect(await readdir(path.join(c.dir, "inbox"))).not.toContain("request.json");
    await release(c, "retry_safe", "Fixed.");
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
    expect(JSON.parse(await readFile(path.join(c.dir, "inbox", "request.json"), "utf8"))).toMatchObject({ target: "runner", commit: B });
  });

  // BOS-4751: the "Runner update is waiting" notice is told once per press and blocker kind, not once per change to the
  // live pickup sentence the failed-update hold includes (who started on the diagnosis, and when).
  it("the waiting notice is told once per hold even as the pickup sentence changes (BOS-4751)", async () => {
    const c = (ctx = await setup());
    await c.available({ deployed: B, tip: B });
    await c.status({ id: randomUUID(), target: "runner", result: "failed", message: "The runner image build failed.", from_commit: B, to_commit: B, ended: "2026-10-20T12:10:00Z" });
    await c.selfDeploy.sync();
    expect(await c.selfDeploy.updateRunners()).toMatchObject({ queued: true });
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
    const notices = async () => (await c.db.select().from(notifications)).filter((n) => n.title === "Runner update is waiting");
    expect(await notices()).toHaveLength(1);
    expect((await notices())[0]!.body).toContain("The last runner update failed and the runners can't be updated until we know a retry is safe");
    // The diagnosis picks up: a ticket is linked and its assignee's run starts, so pickupWords' sentence changes.
    const [co] = await c.db.select().from(companies).limit(1);
    const [agent] = await c.db.insert(agents).values({ companyId: co!.id, name: "Dougal", role: "worker", agentKind: "claude" }).returning();
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const [t] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Diagnose the runner build", number: 1, assigneeAgentId: agent!.id }).returning();
    const hold = (await currentHold(c.db, "runner_update"))!;
    await c.db.update(ownerHolds).set({ ticketId: t!.id }).where(eq(ownerHolds.id, hold.id));
    await c.db.insert(runs).values({ companyId: co!.id, agentId: agent!.id, ticketId: t!.id, purpose: "ticket", startedAt: new Date(Date.now() + 1000) });
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
    expect((await c.selfDeploy.overview()).runnerQueue!.blocked).toContain("Dougal started work on it");
    expect(await notices()).toHaveLength(1);
  });

  // BOS-2616 (25 Nov): 51c5b40a went live by hand (rebuild-live.sh writes no deployer status), its runner build failed,
  // and the kept retry was dropped on the next pass because the last server deploy on record named an older version.
  // The release then had nothing to bring back, yet said the card would come back.
  describe("the retry after a failed runner update survives a hand-applied server (BOS-2616)", () => {
    const failRunnerAfterHandApply = async (c: Awaited<ReturnType<typeof setup>>, last: { result: string; to: string }) => {
      // The last deploy the host deployer ran; the hand-apply to B since then left no record of its own.
      await c.db.insert(settings).values({ key: "self_deploy_last_server", value: { result: last.result, from: A, to: last.to, ended: "2026-10-20T11:00:00Z" } });
      await c.available({ deployed: B, tip: B });
      await c.status({ id: randomUUID(), target: "runner", result: "failed", message: "The runner action stopped with an error (exit 1).", from_commit: B, to_commit: B, ended: "2026-10-20T12:10:00Z" });
      await c.selfDeploy.sync();
      // Later passes while the hold is diagnosed must keep the retry.
      await c.available({ deployed: B, tip: B });
      await c.selfDeploy.sync();
      expect(await c.open()).toHaveLength(0);
    };

    it.each([
      ["an older deploy", { result: "deployed", to: A }],
      ["a failed deploy", { result: "failed", to: B }],
    ])("last deployer record is %s: the release puts the card on the queue at once and the reply says so", async (_, last) => {
      const c = (ctx = await setup());
      await failRunnerAfterHandApply(c, last);
      const r = await releaseHold(c.db, { by: "Dougal", isCeo: true, outcome: "retry_safe", ownerText: "Docker's registry was unreachable for a moment; nothing changed." });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      // The owner-holds reply alone never promises the card.
      expect(r.text).not.toMatch(/on the owner's queue|Within a minute/);
      const said = await c.selfDeploy.afterHoldRelease(r.hold);
      const cards = await c.open();
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ recommendedOption: "Update runners", context: { target: "runner", commit: B } });
      expect(cards[0]!.question).toContain("Dougal looked into it: Docker's registry was unreachable for a moment");
      expect(said).toBe("The runner update card (bbbbbbbb) is on the owner's queue now, with your words on it, recommending going ahead.");
    });

    it("a retry lost before this fix is put back by the release", async () => {
      const c = (ctx = await setup());
      await failRunnerAfterHandApply(c, { result: "deployed", to: A });
      await c.db.delete(settings).where(eq(settings.key, "self_deploy_runner_due"));
      const r = await releaseHold(c.db, { by: "Dougal", isCeo: true, outcome: "retry_safe", ownerText: "A network blip." });
      expect(await c.selfDeploy.afterHoldRelease(r.ok ? r.hold : (undefined as never))).toContain("is on the owner's queue now");
      expect(await c.open()).toHaveLength(1);
    });

    it("released while something still blocks the card: the reply says it is not there yet, and why", async () => {
      const c = (ctx = await setup());
      await failRunnerAfterHandApply(c, { result: "deployed", to: A });
      // A server update waiting for the host blocks the runner card (BOS-1010).
      await writeFile(path.join(c.dir, "inbox", "request.json"), JSON.stringify({ id: randomUUID(), target: "server", commit: B }));
      const r = await releaseHold(c.db, { by: "Dougal", isCeo: true, outcome: "retry_safe", ownerText: "A network blip." });
      const said = await c.selfDeploy.afterHoldRelease(r.ok ? r.hold : (undefined as never));
      expect(said).toMatch(/^The runner update card is not on the owner's queue yet: a server update is already waiting for the host/);
      expect(said).not.toContain("is on the owner's queue now");
      expect(await c.open()).toHaveLength(0);
      // Once that clears, the next pass raises it.
      await rm(path.join(c.dir, "inbox", "request.json"));
      await c.available({ deployed: B, tip: B });
      await c.selfDeploy.sync();
      expect((await c.open()).map((d) => (d.context as { target: string }).target)).toEqual(["runner"]);
    });

    it("released when no runner update is needed: no card, and the reply and the Updates panel say why", async () => {
      const c = (ctx = await setup());
      // The runners report an image built from the version the server runs: nothing to rebuild.
      const [co] = await c.db.select().from(companies).limit(1);
      await c.db.insert(runners).values({ companyId: co!.id, tokenHash: "x", imageCommit: B });
      await failRunnerAfterHandApply(c, { result: "deployed", to: A });
      const r = await releaseHold(c.db, { by: "Dougal", isCeo: true, outcome: "retry_safe", ownerText: "A network blip." });
      const said = await c.selfDeploy.afterHoldRelease(r.ok ? r.hold : (undefined as never));
      expect(said).toMatch(/^No runner update card follows, because none is needed: Runners are up to date/);
      expect(await c.open()).toHaveLength(0);
      const panel = (await c.selfDeploy.overview()).failureHolds.find((h) => h.subject === "runner_update");
      expect(panel?.words).toContain("No runner update card follows: Runners are up to date");
    });

    it("a server hold, or do_not_retry, keeps the tool's own words", async () => {
      const c = (ctx = await setup());
      await failRunnerAfterHandApply(c, { result: "deployed", to: A });
      const r = await releaseHold(c.db, { by: "Dougal", isCeo: true, outcome: "do_not_retry", ownerText: "Broken image." });
      expect(await c.selfDeploy.afterHoldRelease(r.ok ? r.hold : (undefined as never))).toBeNull();
    });
  });

  it("a switch-back withdraws a Deploy card raised during the trial", async () => {
    const c = (ctx = await setup());
    await c.available({ deployed: B, tip: C, commits: [{ sha: C, subject: "More" }] });
    await c.selfDeploy.sync();
    const [trial] = await serverCards(c);
    expect(trial).toBeDefined();
    await c.status({ id: randomUUID(), result: "rolled_back", message: "Switched back.", from_commit: B, to_commit: A, ended: "2026-10-20T13:03:00Z" });
    await c.selfDeploy.sync();
    expect(await serverCards(c)).toHaveLength(0);
    expect(await currentHold(c.db, "server_deploy")).toMatchObject({ result: "rolled_back" });
    // DR-058: the withdrawn card says why and what happens instead, and the owner's feed line says the next card is held.
    const [gone] = await c.db.select().from(decisions).where(eq(decisions.id, trial!.id));
    expect(JSON.stringify((gone!.context as { closedNotice?: unknown }).closedNotice)).toContain("Withdrawn by Boss Man: the last update (to aaaaaaaa) failed, so this card is held while we find out why. What happens instead: a new card follows once we know a retry is safe, or in 120 minutes at the latest.");
    expect((await c.db.select().from(notifications)).map((n) => n.body).join("\n")).toContain("The next update card is held while we find out why.");
  });
});

// BOS-2609 (25 Nov 16:02): the panel said the failed runner update was "being looked into" while nobody was assigned or
// working on it; the owner had to ask. Boss Man now opens and assigns the diagnosis itself, and the panel says who is on
// it only once their run has started.
describe("a failed update is picked up by someone, and the panel says who (BOS-2609)", () => {
  type Ctx = Awaited<ReturnType<typeof setup>>;
  async function team(c: Ctx, opts: { infra?: boolean } = {}) {
    const [co] = await c.db.select().from(companies).limit(1);
    const [ceo] = await c.db.select({ id: agents.id, name: agents.name }).from(agents).where(and(eq(agents.companyId, co!.id), eq(agents.role, "ceo")));
    const p = (await c.req("POST", `/api/companies/${co!.id}/projects`, { name: "Development" })).json() as { id: string };
    await c.db.update(projects).set({ repoUrl: "https://example.com/boss-man.git" }).where(eq(projects.id, p.id));
    const [infra] = opts.infra ? await c.db.insert(agents).values({ companyId: co!.id, name: "Dougal", role: "worker", agentKind: "claude", template: "senior-infra" }).returning() : [];
    return { co: co!, ceo: ceo!, project: p, infra };
  }
  const fail = async (c: Ctx, ended = "2026-10-20T12:03:00Z") => {
    await c.status({ id: randomUUID(), target: "runner", result: "failed", message: "The runner image build failed: no space left on device.", from_commit: B, to_commit: B, ended });
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
  };
  const diagnoses = (c: Ctx) => c.db.select().from(tickets);
  const words = async (c: Ctx) => (await c.selfDeploy.overview()).failureHolds![0]!.words;
  const refOf = async (c: Ctx, t: { number: number | null }) => {
    const [co] = await c.db.select().from(companies).limit(1);
    return `${co!.ticketPrefix || "T"}-${t.number}`;
  };

  it("failure → an urgent ticket with the failure's facts, assigned to the infrastructure engineer, linked to the hold, and they are woken on it", async () => {
    const c = (ctx = await setup());
    const { ceo, project, infra } = await team(c, { infra: true });
    await fail(c);
    const [t, ...more] = await diagnoses(c);
    expect(more).toHaveLength(0);
    expect(t).toMatchObject({ projectId: project.id, assigneeAgentId: infra!.id, urgent: true, risk: "medium", systemState: "ready" });
    expect(t!.title).toBe("Find out why the runner update failed");
    expect(t!.body).toContain("no space left on device");
    expect(t!.body).toContain(B);
    expect(t!.body).toContain("Host: nas01.");
    expect(await currentHold(c.db, "runner_update")).toMatchObject({ ticketId: t!.id, wokenAt: expect.any(Date) });
    const all = await c.db.select().from(wakes);
    // The board's own "assigned" notice may come too; the wake that passes the holds is the failed-update one.
    expect(all.filter((w) => w.agentId === infra!.id && w.reason === FAILED_UPDATE_REASON).map((w) => w.ticketId)).toEqual([t!.id]);
    // The CEO is told too, with the ticket named, on the reason that passes every hold.
    const told = all.filter((w) => w.agentId === ceo.id && w.reason === FAILED_UPDATE_REASON);
    expect(told).toHaveLength(1);
    expect(told[0]!.note).toContain(`the diagnosis ticket ${await refOf(c, t!)}, assigned to Dougal, linked to the hold`);
    // So Dougal may release it without the CEO linking it first.
    expect((await releaseHold(c.db, { by: "Dougal", agentId: infra!.id, isCeo: false, outcome: "retry_safe", ownerText: "Disk freed." })).ok).toBe(true);
  });

  // The engineer holds their 4 and the company is over its own limit; the start is the call a wake makes.
  for (const taken of [false, true]) {
    it(`the diagnosis ticket ${taken ? "waits while the kept place is taken, then starts" : "starts"} on the wake, past both work-in-hand limits (BOS-4466)`, async () => {
      const c = (ctx = await setup());
      const { ceo, project, infra } = await team(c, { infra: true });
      await c.db.insert(settings).values({ key: "work_in_hand_limits", value: { agent: 4, company: 3, kept: 1 } });
      const ticket = async (assigneeAgentId: string, urgent = false) => (await c.req("POST", `/api/projects/${project.id}/tickets`, { title: "Earlier work", assigneeAgentId, urgent })).json() as { id: string };
      const onWake = async (id: string) => (await systemMoveTicket(c.db, { ticketId: id, from: ["backlog", "ready"], to: "in_progress", reason: STARTED_ON_WAKE, now: new Date() }))?.systemState;
      for (let i = 0; i < 4; i++) {
        const { id } = await ticket(infra!.id);
        await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, id));
        await c.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, id));
      }
      const owners = taken ? await ticket(ceo.id, true) : null;
      if (owners) expect(await onWake(owners.id)).toBe("in_progress");
      await fail(c);
      const t = (await diagnoses(c)).find((x) => x.title === "Find out why the runner update failed")!;
      if (owners) {
        expect(await onWake(t.id)).toBe("ready");
        await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, owners.id));
      }
      expect(await onWake(t.id)).toBe("in_progress");
      expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]).toMatchObject({ keptMarkBy: "system", keptPlace: true });
    });
  }

  it("with no infrastructure engineer the CEO gets the ticket", async () => {
    const c = (ctx = await setup());
    const { ceo } = await team(c);
    await fail(c);
    const [t] = await diagnoses(c);
    expect(t!.assigneeAgentId).toBe(ceo.id);
    expect((await c.db.select().from(wakes)).some((w) => w.agentId === ceo.id && w.ticketId === t!.id && w.reason === FAILED_UPDATE_REASON)).toBe(true);
  });

  it("the panel says no run has started until the assignee's run starts, then who and since when", async () => {
    const c = (ctx = await setup());
    const { co, infra } = await team(c, { infra: true });
    await fail(c);
    const [t] = await diagnoses(c);
    const ref = await refOf(c, t!);
    expect(await words(c)).toMatch(new RegExp(`^Held: the last runner update \\(built from bbbbbbbb\\) failed at [^.]*\\. ${ref} is assigned to Dougal, woken at \\d\\d:\\d\\d UTC; no run has started on it yet\\.`));
    expect(await words(c)).not.toContain("started work");
    // A chat about the ticket, or a run from before the failure, is not the diagnosis.
    const hold = (await currentHold(c.db, "runner_update"))!;
    await c.db.insert(runs).values({ companyId: co.id, agentId: infra!.id, ticketId: t!.id, purpose: "chat", startedAt: new Date(hold.createdAt.getTime() + 60_000) });
    await c.db.insert(runs).values({ companyId: co.id, agentId: infra!.id, ticketId: t!.id, startedAt: new Date(hold.createdAt.getTime() - 60_000), endedAt: hold.createdAt });
    expect(await words(c)).toContain("no run has started on it yet");
    const at = new Date(Date.UTC(2030, 0, 1, 16, 5));
    await c.db.insert(runs).values({ companyId: co.id, agentId: infra!.id, ticketId: t!.id, startedAt: at });
    expect(await words(c)).toContain(`Dougal started work on it on ${ref} at 16:05 UTC.`);
    // The owner's own Build and update runners press says the same, read at that moment.
    expect(await c.selfDeploy.updateRunners()).toMatchObject({ message: expect.stringContaining(`Dougal started work on it on ${ref} at 16:05 UTC.`) });
  });

  it("a repeat failure while the ticket is open opens no second ticket; the hold keeps it and the assignee is woken again", async () => {
    const c = (ctx = await setup());
    const { infra } = await team(c, { infra: true });
    await fail(c);
    const first = (await currentHold(c.db, "runner_update"))!;
    await fail(c, "2026-10-20T12:30:00Z");
    const second = (await currentHold(c.db, "runner_update"))!;
    expect(second.id).not.toBe(first.id);
    const ts = await diagnoses(c);
    expect(ts).toHaveLength(1);
    expect(second.ticketId).toBe(ts[0]!.id);
    const notes = (await c.db.select().from(wakes)).filter((w) => w.agentId === infra!.id).map((w) => w.note ?? "").join("\n");
    expect(notes).toContain("failed again while this ticket was diagnosing the last failure");
    // Once that ticket is done, the next failure gets a fresh one.
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, ts[0]!.id));
    await fail(c, "2026-10-20T13:00:00Z");
    expect(await diagnoses(c)).toHaveLength(2);
  });

  it("the CEO linking the hold to another ticket wakes its assignee on the reason no hold stops, once", async () => {
    const c = (ctx = await setup());
    const { co, project } = await team(c, { infra: true });
    await fail(c);
    const [rex] = await c.db.insert(agents).values({ companyId: co.id, name: "Rex", role: "worker", agentKind: "claude" }).returning();
    const other = (await c.req("POST", `/api/projects/${project.id}/tickets`, { title: "Runner build disk", assigneeAgentId: rex!.id })).json() as { id: string; number: number };
    expect((await linkHold(c.db, { ticketId: other.id })).ok).toBe(true);
    expect(await currentHold(c.db, "runner_update")).toMatchObject({ ticketId: other.id, wokenAt: null });
    const rexWakes = async () => (await c.db.select().from(wakes)).filter((w) => w.agentId === rex!.id && w.reason === FAILED_UPDATE_REASON);
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
    expect((await rexWakes()).map((w) => w.ticketId)).toEqual([other.id]);
    expect(await words(c)).toMatch(new RegExp(`${await refOf(c, other)} is assigned to Rex, woken at \\d\\d:\\d\\d UTC; no run has started on it yet\\.`));
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
    expect(await rexWakes()).toHaveLength(1);
  });

  it("15 minutes with no run wakes the CEO again, once; a started run stops it; a restart during the hold keeps it all", async () => {
    const c = (ctx = await setup());
    const { ceo, co, infra } = await team(c, { infra: true });
    await fail(c);
    const [t] = await diagnoses(c);
    const chases = async () => (await c.db.select().from(wakes)).filter((w) => w.agentId === ceo.id && w.reason === FAILED_UPDATE_REASON).map((w) => w.note ?? "").join("\n").split("Nobody has started on the failed runner update").length - 1;
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
    expect(await chases()).toBe(0); // not 15 minutes yet
    await c.db.update(ownerHolds).set({ wokenAt: new Date(Date.now() - 16 * 60_000) });
    // A restart: a fresh service on the same database, with no memory of the last pass.
    const woken: { agentId: string; reason: string; note: string }[] = [];
    const fresh = selfDeployService(c.db, { dir: c.dir, notify: async () => undefined, wake: async (agentId, input) => void woken.push({ agentId, ...input }) });
    await fresh.sync();
    expect(woken.map((w) => [w.agentId, w.reason])).toEqual([[ceo.id, FAILED_UPDATE_REASON]]);
    expect(woken[0]!.note).toContain(`${await refOf(c, t!)}, assigned to Dougal`);
    expect(woken[0]!.note).toContain("says nobody has picked it up");
    expect(await currentHold(c.db, "runner_update")).toMatchObject({ ticketId: t!.id, releasedAt: null, chasedAt: expect.any(Date) });
    // Only once.
    await c.available({ deployed: B, tip: B });
    await fresh.sync();
    expect(woken).toHaveLength(1);
    // A hold whose diagnosis has started is never chased.
    await c.db.update(ownerHolds).set({ chasedAt: null });
    await c.db.insert(runs).values({ companyId: co.id, agentId: infra!.id, ticketId: t!.id, startedAt: new Date() });
    await c.available({ deployed: B, tip: B });
    await fresh.sync();
    expect(woken).toHaveLength(1);
  });

  it("a hold linked to an unassigned ticket with no wake time still chases the CEO after 15 minutes, once (BOS-2624)", async () => {
    const c = (ctx = await setup());
    const { ceo, project } = await team(c, { infra: true });
    await fail(c);
    const other = (await c.req("POST", `/api/projects/${project.id}/tickets`, { title: "Nobody's ticket" })).json() as { id: string };
    expect((await linkHold(c.db, { ticketId: other.id })).ok).toBe(true);
    expect(await currentHold(c.db, "runner_update")).toMatchObject({ ticketId: other.id, wokenAt: null });
    const woken: { agentId: string; reason: string; note: string }[] = [];
    const fresh = selfDeployService(c.db, { dir: c.dir, notify: async () => undefined, wake: async (agentId, input) => void woken.push({ agentId, ...input }) });
    await c.available({ deployed: B, tip: B });
    await fresh.sync();
    expect(woken).toHaveLength(0); // not 15 minutes yet
    await c.db.update(ownerHolds).set({ createdAt: new Date(Date.now() - 16 * 60_000) });
    await c.available({ deployed: B, tip: B });
    await fresh.sync();
    expect(woken.map((w) => [w.agentId, w.reason])).toEqual([[ceo.id, FAILED_UPDATE_REASON]]);
    await c.available({ deployed: B, tip: B });
    await fresh.sync();
    expect(woken).toHaveLength(1);
  });
});

describe("an approval when main moves on before the host runs it (BOS-753)", () => {
  const D = "d".repeat(40);
  const E = "e".repeat(40);
  async function merged(c: Awaited<ReturnType<typeof setup>>) {
    const [co] = await c.db.select().from(companies).limit(1);
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const add = (title: string, mergeCommit: string, checkedCommit: string | null) =>
      c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title, mergeCommit, checkedCommit });
    return { add };
  }
  const checkedFile = (c: Awaited<ReturnType<typeof setup>>) => readFile(path.join(c.dir, "inbox", "checked"), "utf8");

  it("writes the merges that passed the merge gate beside the request, and keeps the list current while it waits", async () => {
    const c = (ctx = await setup());
    const m = await merged(c);
    await m.add("Checked merge", C, C);
    await m.add("Merged with no check", D, null); // e.g. a project with no merge check: never offered as checked
    await c.available();
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" })).statusCode).toBe(200);
    // The request still names the commit the owner approved; the list only lets the host go further along main.
    expect(JSON.parse(await readFile(path.join(c.dir, "inbox", "request.json"), "utf8"))).toMatchObject({ commit: B });
    expect(await checkedFile(c)).toBe(`${C}\n`);
    // A merge lands in the minute before the host's tick: the next pass adds it, so it can be the one that goes out.
    await m.add("Merged just after the press", E, E);
    await c.selfDeploy.sync();
    expect((await checkedFile(c)).split("\n").filter(Boolean).sort()).toEqual([C, E].sort());
  });

  it("tells the owner which commit went out and why, and takes the runner offer from what really went out", async () => {
    const c = (ctx = await setup());
    await c.available({ runnerChanged: false, commits: [{ sha: B, subject: "Add rate limiting" }] });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect(d!.question).toContain("If more work merges before the host runs it, the newest version that has passed its checks goes out instead.");
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" });
    await rm(path.join(c.dir, "inbox", "request.json"));
    const message = `Deployed aaaaaaaa to cccccccc. You approved bbbbbbbb; main had moved on to cccccccc by the time the deployer ran, so the deployer took that newest checked version instead. It includes everything you approved.`;
    await c.status({ id: d!.id, result: "deployed", message, to_commit: C, requested_commit: B, runner_changed: "true" });
    await c.available({ deployed: C, tip: C });
    await c.selfDeploy.sync();
    const [told] = await c.db.select().from(notifications);
    expect(told).toMatchObject({ title: `Boss Man updated (20 Oct, 12:03 UTC, ${C.slice(0, 8)})` });
    expect(told!.body).toContain(`You approved ${B.slice(0, 8)}`);
    expect(told!.body).toContain(`What changed, up to the approved ${B.slice(0, 8)} (the newer merges up to ${C.slice(0, 8)} went out too):`);
    // The Updates panel shows the host's message as the last deploy.
    expect((await c.req("GET", "/api/self-deploy")).json()).toMatchObject({ status: { result: "deployed", to_commit: C, requested_commit: B, message } });
    // The card's range had no runner change, but what went out did: the runner update is offered for it.
    const [runner] = await c.open();
    expect(runner).toMatchObject({ context: { type: "self_deploy", target: "runner", commit: C } });
  });

  it("offers no runner update when the card's range changed the runner but the host says what went out did not", async () => {
    const c = (ctx = await setup());
    await c.available({ runnerChanged: true });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" });
    await rm(path.join(c.dir, "inbox", "request.json"));
    await c.status({ id: d!.id, result: "deployed", to_commit: C, requested_commit: B, runner_changed: "false" });
    await c.available({ deployed: C, tip: C });
    await c.selfDeploy.sync();
    expect(await c.open()).toHaveLength(0);
  });

  // BOS-2561: "Try again" must not raise a second Deploy card for a version already approved and waiting or running.
  it("deployLatest refuses while an approved server update for the offered commit waits or runs, and raises a card otherwise", async () => {
    const c = (ctx = await setup());
    await c.available();
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" });
    // Approved, request waiting in the inbox: no open card, and the button says why instead of raising one.
    const waiting = await c.selfDeploy.deployLatest();
    expect(waiting).toMatchObject({ error: expect.stringContaining("already approved and waiting") });
    expect(await c.open()).toHaveLength(0);
    // Running on the host.
    await rm(path.join(c.dir, "inbox", "request.json"));
    await c.status({ id: d!.id, result: "running", to_commit: B, started: new Date().toISOString(), ended: "" });
    expect(await c.selfDeploy.deployLatest()).toMatchObject({ error: expect.stringContaining("already approved and running") });
    expect(await c.open()).toHaveLength(0);
    // Nothing approved or running: a card is raised as before.
    await c.status({ id: d!.id, result: "failed", to_commit: B });
    expect(await c.selfDeploy.deployLatest()).toMatchObject({ decisionId: expect.any(String) });
  });

  // BOS-3238: this test used to say the opposite ("still raises a card"), which is the 1 Dec duplicate: the host takes the newest
  // checked commit from the approved one, so a card for the newer tip asks the owner about work the approval already carries.
  it("deployLatest refuses, and raises no card, when the waiting approved update is for an older commit than the offered tip", async () => {
    const c = (ctx = await setup());
    await c.available();
    await c.selfDeploy.sync();
    const [d] = await c.open();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" });
    await c.available({ tip: C, commits: [{ sha: B, subject: "Add rate limiting" }, { sha: C, subject: "Newer work" }] });
    expect(await c.selfDeploy.deployLatest()).toMatchObject({ error: expect.stringContaining(`already approved and waiting. The newest version that has passed its checks (${C.slice(0, 8)}) goes out with it`) });
    expect(await c.open()).toHaveLength(0);
  });

  describe("the host deployer's report line", () => {
    const host = (c: Awaited<ReturnType<typeof setup>>, writtenAt: string) =>
      writeFile(path.join(c.dir, "outbox", "host.json"), JSON.stringify({ version: 1, name: "nas01", writtenAt, ownership: [] }));

    it("does not say it has not reported when it reported a minute ago, and asks it to look at main again", async () => {
      const c = (ctx = await setup());
      // Just after a deploy the host removes its offer; host.json is rewritten every tick.
      const fresh = new Date(Date.now() - 60_000).toISOString();
      await host(c, fresh);
      expect((await c.req("GET", "/api/self-deploy")).json()).toMatchObject({ available: null, deployer: { reportedAt: fresh, late: false } });
      const r = await c.selfDeploy.deployLatest();
      expect(r).toMatchObject({ error: expect.stringContaining("The host deployer is running (last report at") });
      expect((r as { error: string }).error).not.toContain("cron");
      expect(await readdir(path.join(c.dir, "inbox"))).toContain("check");
      expect(await c.selfDeploy.updateRunners()).toMatchObject({ error: expect.not.stringContaining("cron") });
    });

    it("says it is overdue, with when it last reported, once nothing has come for ten minutes", async () => {
      const c = (ctx = await setup());
      const stale = new Date(Date.now() - 11 * 60_000).toISOString();
      await host(c, stale);
      expect((await c.req("GET", "/api/self-deploy")).json()).toMatchObject({ deployer: { reportedAt: stale, late: true }, lateAfterMinutes: 10 });
      const r = await c.selfDeploy.deployLatest();
      expect((r as { error: string }).error).toContain(`The host deployer last reported at ${stale.slice(0, 10)} ${stale.slice(11, 16)} UTC, more than 10 minutes ago`);
      expect((r as { error: string }).error).toContain("Check that its cron job is running.");
    });

    it("is not overdue while a deploy holds the deployer's lock, and says it never reported when nothing ever came", async () => {
      const c = (ctx = await setup());
      await host(c, new Date(Date.now() - 30 * 60_000).toISOString());
      await c.status({ result: "running", started: new Date(Date.now() - 20 * 60_000).toISOString(), ended: "" });
      expect((await c.req("GET", "/api/self-deploy")).json()).toMatchObject({ deployer: { late: false } });
      await rm(path.join(c.dir, "outbox", "host.json"));
      await rm(path.join(c.dir, "outbox", "status.json"));
      expect((await c.req("GET", "/api/self-deploy")).json()).toMatchObject({ deployer: { reportedAt: null, late: true } });
      expect(await c.selfDeploy.deployLatest()).toEqual({ error: "The host deployer has not reported yet. Check that its cron job is running." });
    });
  });

  // BOS-990: the host reports the sha of its own deployer script; one owner card while it is behind or unknown.
  describe("deployer script version (BOS-990)", () => {
    const OLD = "1".repeat(64);
    const NEW = "2".repeat(64);
    const PATHS = { install: "/srv/bm", src: "/srv/bm/src", deployer: "/srv/bm/deployer" };
    // Each report also rewrites the offer file, so the poller sees a change and runs its pass (BOS-414).
    const report = async (c: Awaited<ReturnType<typeof setup>>, deployer: unknown) => {
      await writeFile(path.join(c.dir, "outbox", "host.json"), JSON.stringify({ version: 1, name: "nas01", writtenAt: "2026-10-20T12:00:00Z", ownership: [], paths: PATHS, ...(deployer ? { deployer } : {}) }));
      await c.available();
    };
    const cards = async (c: Awaited<ReturnType<typeof setup>>) => (await c.todos()).filter((d) => d.dedupeKey === "self-deploy:deployer-script");
    const ago = async (c: Awaited<ReturnType<typeof setup>>, ms: number) => {
      const value = { state: "behind", since: new Date(Date.now() - ms).toISOString() };
      await c.db.insert(settings).values({ key: "deployer_script_state", value }).onConflictDoUpdate({ target: settings.key, set: { value } });
      await c.available();
    };

    it("says current when the shas match, and raises nothing", async () => {
      const c = (ctx = await setup());
      await report(c, { scriptSha: NEW, repoSha: NEW });
      await c.selfDeploy.sync();
      expect(await c.selfDeploy.deployerScript()).toEqual({ state: "current" });
      expect(await cards(c)).toHaveLength(0);
    });

    it("an old deployer that reports no version is unknown and gets the card once", async () => {
      const c = (ctx = await setup());
      await report(c, undefined);
      await c.selfDeploy.sync();
      await c.selfDeploy.sync();
      expect((await c.selfDeploy.deployerScript()).state).toBe("unknown");
      const [card] = await cards(c);
      expect(await cards(c)).toHaveLength(1);
      expect(card!.question).toContain("Your host's deployer script is older than the running version");
      const steps = (card!.context as { steps: string[]; rollback: string }).steps.join("\n");
      expect(steps).toContain("cp -p /srv/bm/deployer/host-deployer.sh /srv/bm/deployer/host-deployer.sh.old && BOSSMAN_DEPLOYER=/srv/bm/deployer /srv/bm/src/scripts/install-deployer.sh");
      expect(steps).toContain('host="nas01" as="root"');
      expect((card!.context as { rollback: string }).rollback).toContain("cp -p /srv/bm/deployer/host-deployer.sh.old /srv/bm/deployer/host-deployer.sh");
    });

    // BOS-2336: the deployer-script card is checked when raised and when its steps are refreshed.
    const fixCards = async (c: Awaited<ReturnType<typeof setup>>) => (await c.db.select().from(decisions)).filter((d) => d.dedupeKey === "owner-todo-fix:self-deploy:deployer-script");
    // Its steps are a file copy, not a compose command, so R31 has nothing to refuse here (the proxy card above covers R31).
    it("holds a new deployer-script card on an R6 refusal, and the owner gets none", async () => {
      const c = (ctx = await setup());
      await report(c, undefined);
      setOwnerTodoFacts(async () => ({ serverHost: "other-box", hosts: [{ name: "other-box", ownership: [] }] }));
      try {
        await c.selfDeploy.sync();
      } finally {
        setOwnerTodoFacts(null);
      }
      expect(await cards(c)).toHaveLength(0);
      const fix = await fixCards(c);
      expect(fix).toHaveLength(1);
      expect(fix[0]!.tier).toBe("ceo");
      expect(fix[0]!.question).toContain(`but Boss Man runs on "other-box"`); // the R6 host fence
    });

    it("keeps the open deployer-script card's old steps when the refreshed ones are refused, and tells the CEO", async () => {
      const c = (ctx = await setup());
      await report(c, undefined);
      await c.selfDeploy.sync();
      const [first] = await cards(c);
      const oldSteps = (first!.context as { steps: string[] }).steps;
      // The host's folders change, so the steps are rewritten; the facts now say the server runs elsewhere (R6).
      await writeFile(path.join(c.dir, "outbox", "host.json"), JSON.stringify({ version: 1, name: "nas01", writtenAt: "2026-10-20T12:05:00Z", ownership: [], paths: { ...PATHS, deployer: "/srv/bm/deployer2" } }));
      await c.available();
      setOwnerTodoFacts(async () => ({ serverHost: "other-box", hosts: [{ name: "other-box", ownership: [] }] }));
      try {
        await c.selfDeploy.sync();
      } finally {
        setOwnerTodoFacts(null);
      }
      const [after] = await cards(c);
      expect((after!.context as { steps: string[] }).steps).toEqual(oldSteps);
      const fix = await fixCards(c);
      expect(fix).toHaveLength(1);
      expect(fix[0]!.question).toContain(`but Boss Man runs on "other-box"`); // the R6 host fence
    });

    it("no report at all raises nothing", async () => {
      const c = (ctx = await setup());
      await rm(path.join(c.dir, "outbox", "host.json"));
      await c.selfDeploy.sync();
      expect((await c.selfDeploy.deployerScript()).state).toBe("none");
      expect(await cards(c)).toHaveLength(0);
    });

    it("behind waits out the copy grace, then raises one card, and closes it when the shas match", async () => {
      const c = (ctx = await setup());
      await report(c, { scriptSha: OLD, repoSha: NEW });
      await c.selfDeploy.sync();
      const first = await c.selfDeploy.deployerScript();
      expect(first.state).toBe("behind");
      expect(first.since).toBeTruthy();
      expect(await cards(c)).toHaveLength(0); // an update's own copy step is given a few minutes
      await ago(c, 20 * 60_000);
      await c.selfDeploy.sync();
      await c.selfDeploy.sync();
      expect(await cards(c)).toHaveLength(1);
      await report(c, { scriptSha: NEW, repoSha: NEW });
      await c.selfDeploy.sync();
      expect(await cards(c)).toHaveLength(0);
      expect(await c.selfDeploy.deployerScript()).toEqual({ state: "current" });
      expect((await c.db.select().from(decisions).where(eq(decisions.dedupeKey, "self-deploy:deployer-script"))).length).toBe(0);
    });

    it("raises a new card when the script falls behind again after its card was answered (BOS-4788)", async () => {
      const c = (ctx = await setup());
      await report(c, { scriptSha: OLD, repoSha: NEW });
      await c.selfDeploy.sync();
      await ago(c, 20 * 60_000);
      await c.selfDeploy.sync();
      const [first] = await cards(c);
      expect((await c.req("POST", `/api/decisions/${first!.id}/answer`, { answer: (first!.options as string[])[0]! })).statusCode).toBe(200);
      await report(c, { scriptSha: NEW, repoSha: NEW });
      await c.selfDeploy.sync();
      await report(c, { scriptSha: OLD, repoSha: NEW });
      await c.selfDeploy.sync();
      await ago(c, 20 * 60_000);
      await c.selfDeploy.sync();
      const again = await cards(c);
      expect(again).toHaveLength(1);
      expect(again[0]!.id).not.toBe(first!.id);
    });

    // BOS-2684: the host script going live wakes the tickets that watch for it, once each, and nobody else.
    it("wakes the host_script_live watchers when the script catches up, once, and not for other triggers", async () => {
      const c = (ctx = await setup());
      const [co] = await c.db.select().from(companies).limit(1);
      const [ceo] = await c.db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, co!.id), eq(agents.role, "ceo")));
      const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
      const watch = (number: number, trigger: string) => c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `watcher ${number}`, number, assigneeAgentId: ceo!.id, systemState: "watching", mergeCommit: "a".repeat(40), watchingFor: "host script live", watchTrigger: trigger }).returning();
      const [w] = await watch(701, "host_script_live");
      await watch(702, "gate_ci_failed");
      const woken = async () => (await c.db.select().from(wakes)).filter((x) => x.reason === "watch trigger");
      await report(c, { scriptSha: OLD, repoSha: NEW });
      await c.selfDeploy.sync();
      expect((await c.selfDeploy.deployerScript()).state).toBe("behind");
      expect(await woken()).toHaveLength(0);
      await report(c, { scriptSha: NEW, repoSha: NEW });
      await c.selfDeploy.sync();
      await c.selfDeploy.sync();
      const after = await woken();
      expect(after).toHaveLength(1);
      expect(after[0]!.ticketId).toBe(w!.id);
    });

    it("keeps the line (BOS-1057) when host.json is unreadable after a report was recorded", async () => {
      const c = (ctx = await setup());
      await report(c, { scriptSha: OLD, repoSha: NEW });
      await c.req("GET", "/api/host-facts"); // records the facts
      await writeFile(path.join(c.dir, "outbox", "host.json"), "{ half written");
      expect((await c.req("GET", "/api/host-facts")).json()).toMatchObject({ deployerScript: { state: "behind" } });
    });

    it("shows the line in Settings → This host's facts", async () => {
      const c = (ctx = await setup());
      await report(c, { scriptSha: OLD, repoSha: NEW });
      expect((await c.req("GET", "/api/host-facts")).json()).toMatchObject({ deployerScript: { state: "behind" }, facts: { "deployer.scriptSha": { value: OLD }, "deployer.repoSha": { value: NEW } } });
    });
  });
});

// BOS-2783 (27 Nov): the owner applied a by-hand update (pin, rebuild-live.sh, copy host-deployer.sh, Build and update
// runners). As soon as the server ran its commit the card closed with "You don't need to finish these steps", and a new
// one-click card said it "brings in everything this one did", while the host still ran the old deployer script and the
// runners an older image. The steps outside the server now move to one card that closes on the host's own evidence.
describe("a by-hand update's steps outside the server outlive its live commit (BOS-2783)", () => {
  const OLD = "1".repeat(64);
  const NEW = "2".repeat(64);
  const PATHS = { install: "/srv/bm", src: "/srv/bm/src", deployer: "/srv/bm/deployer" };
  const HAND = { infraPaths: ["docker-compose.yml", "scripts/host-deployer.sh"], paths: ["docker-compose.yml", "scripts/host-deployer.sh", "apps/runner/x.ts"], runnerChanged: true, ...LAYOUT };
  // The host's own report of its deployer script; the offer file is rewritten too, so the poller runs its pass (BOS-414).
  const deployer = async (c: Awaited<ReturnType<typeof setup>>, scriptSha: string, over: Record<string, unknown> = {}) => {
    await writeFile(path.join(c.dir, "outbox", "host.json"), JSON.stringify({ version: 1, name: "nas01", writtenAt: "2026-10-20T12:00:00Z", ownership: [], paths: PATHS, deployer: { scriptSha, repoSha: NEW }, launcher: { imageCommit: launcherReport.commit } }));
    await c.available(over);
  };
  // BOS-4512: the launcher image's source commit as the host reports it ("" = no launcher running, or an image without the label).
  const launcherReport = { commit: "" };
  // BOS-4512: the card the owner follows stays open; there is no second "hand-left" card any more.
  const separateCard = async (c: Awaited<ReturnType<typeof setup>>) => (await c.todos()).filter((d) => d.dedupeKey === "self-deploy:hand-left");
  /** The by-hand to-dos still open whose server part is live: the owner's own card, rewritten in place. */
  const handLeft = async (c: Awaited<ReturnType<typeof setup>>) => (await c.todos()).filter((d) => (d.context as { target?: string; handLeft?: unknown }).target === "server" && !!(d.context as { handLeft?: unknown }).handLeft);
  const byId = async (c: Awaited<ReturnType<typeof setup>>, id: string) => (await c.db.select().from(decisions).where(eq(decisions.id, id)))[0]!;
  const notice = (d: { context: unknown }) => (d.context as { closedNotice?: { text: string; stepsLeft?: boolean } }).closedNotice;
  /** A hand card for B (deployer copy + runner rebuild) raised while the live commit is A, the runners built from A. */
  const handCard = async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.insert(runners).values({ companyId: co!.id, tokenHash: "x", imageCommit: A });
    await deployer(c, NEW, HAND);
    await c.selfDeploy.sync();
    const [card] = await c.open();
    expect(card!.context).toMatchObject({ infra: true, update: { needsDeployerCopy: true, needsRunnerUpdate: true } });
    return { c, co: co!, card: card! };
  };

  it("the server reaching the commit while the deployer script is old keeps the owner's own card open, with only the copy and the rebuild left (BOS-4512)", async () => {
    const { c, card } = await handCard();
    await c.req("POST", `/api/decisions/${card.id}/answer`, { answer: "Approve" });
    const [todo] = (await c.todos()).filter((d) => (d.context as { target?: string }).target === "server");
    // The owner ran the pin and rebuild-live.sh: the server runs B. The copy step isn't done (the host still runs OLD).
    await deployer(c, OLD, { ...HAND, deployed: B, tip: B });
    await c.selfDeploy.sync();
    // 21 Dec: the card the owner is following does not close or move on the live commit; it says what is done and what is left.
    const same = await byId(c, todo!.id);
    expect(same.status).toBe("open");
    expect(same.question).toContain("Finish the by-hand update: the server already runs bbbbbbbb.");
    expect(same.question).toContain("Done so far: the server runs it.");
    expect(same.question).toContain("Still to do: copy the deployer script into the deployer folder; and rebuild the runners");
    // Only those two steps remain on it, with the host's own folders; the server steps the owner ran are gone from the list.
    const steps = (same.context as { steps: string[] }).steps.join("\n");
    expect(steps).toContain("BOSSMAN_DEPLOYER=/srv/bm/deployer /srv/bm/src/scripts/install-deployer.sh");
    expect(steps).toContain("Build and update runners");
    expect(steps).not.toContain("rebuild-live.sh");
    expect(steps).not.toContain("git merge --ff-only");
    expect(same.context).toMatchObject({ handLeft: { deployer: true, launcher: false, runner: true }, handProgress: { deployer: "todo", runner: "todo" } });
    // No second card holds them, and the separate deployer-script card isn't raised beside it, even after its grace.
    expect(await separateCard(c)).toHaveLength(0);
    const value = { state: "behind", since: new Date(Date.now() - 60 * 60_000).toISOString() };
    await c.db.insert(settings).values({ key: "deployer_script_state", value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    await c.available({ ...HAND, deployed: B, tip: B });
    await c.selfDeploy.sync();
    expect((await c.todos()).filter((d) => d.dedupeKey === "self-deploy:deployer-script")).toHaveLength(0);
    expect(await handLeft(c)).toHaveLength(1);
    expect((await byId(c, todo!.id)).status).toBe("open");
  });

  const serverTodos = async (c: Awaited<ReturnType<typeof setup>>) => (await c.todos()).filter((d) => (d.context as { target?: string }).target === "server");
  const stepText = (d: { context: unknown }) => (d.context as { steps: string[] }).steps.join("\n");
  /** The R6 host fence refuses every step list while `run` goes. */
  const refusingSteps = async (run: () => Promise<void>) => {
    setOwnerTodoFacts(async () => ({ serverHost: "other-box", hosts: [{ name: "other-box", ownership: [] }] }));
    try {
      await run();
    } finally {
      setOwnerTodoFacts(null);
    }
  };
  const NEWER_ONE_CLICK = { deployed: B, tip: C, commits: [{ sha: C, subject: "Add a button" }], paths: ["apps/server/src/x.ts"], infraPaths: [], runnerChanged: false };

  it("a never-approved card whose to-do the card check refuses is tried again until it goes out, and no notice names a card that isn't there", async () => {
    const { c, card } = await handCard();
    await refusingSteps(async () => {
      await deployer(c, OLD, NEWER_ONE_CLICK);
      await c.selfDeploy.sync();
    });
    expect(await serverTodos(c)).toHaveLength(0);
    const old = await byId(c, card.id);
    expect(old.status).toBe("withdrawn");
    expect(notice(old)!.text).toContain("two steps are still to do");
    expect(notice(old)!.text).not.toContain("Finish the by-hand update");
    // The facts are right again: the next pass puts every unconfirmed step on the owner's queue, although the card is gone.
    await deployer(c, OLD, NEWER_ONE_CLICK);
    await c.selfDeploy.sync();
    const [todo] = await handLeft(c);
    expect(stepText(todo!)).toContain("install-deployer.sh");
    expect(stepText(todo!)).toContain("Build and update runners");
    await deployer(c, OLD, NEWER_ONE_CLICK);
    await c.selfDeploy.sync();
    expect((await handLeft(c)).map((d) => d.id)).toEqual([todo!.id]);
  });

  it("a to-do whose rewritten steps the card check refuses is not closed as covered by a newer card", async () => {
    const { c, card } = await handCard();
    await c.req("POST", `/api/decisions/${card.id}/answer`, { answer: "Approve" });
    const [todo] = await serverTodos(c);
    await refusingSteps(async () => {
      await deployer(c, OLD, NEWER_ONE_CLICK);
      await c.selfDeploy.sync();
    });
    expect((await byId(c, todo!.id)).status).toBe("open");
  });

  it("once the server is live the card no longer offers to quiet the machine, and recommends saying it's applied", async () => {
    const { c, card } = await handCard();
    await c.req("POST", `/api/decisions/${card.id}/answer`, { answer: "Approve" });
    const [todo] = await serverTodos(c);
    expect(todo!.options).toContain("Quiet the machine first");
    await c.db.update(decisions).set({ context: { ...(todo!.context as object), quiet: { ready: true } } as never }).where(eq(decisions.id, todo!.id));
    await deployer(c, OLD, { ...HAND, deployed: B, tip: B });
    await c.selfDeploy.sync();
    const same = await byId(c, todo!.id);
    expect(same.options).not.toContain("Quiet the machine first");
    expect(same.options).toContain("Done, it's applied");
    // BOS-3853 (D4): a report of done steps is not advice, so the card tags no button.
    expect(same.recommendedOption).toBe("");
    expect(same.recommendedWhy).toBeNull();
    expect(same.context).not.toHaveProperty("quiet");
  });

  it("a leftovers-only card from before this change is trimmed and closes once the host confirms them", async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.insert(runners).values({ companyId: co!.id, tokenHash: "x", imageCommit: A });
    const [row] = await c.db
      .insert(decisions)
      .values({ companyId: co!.id, kind: "question", question: "Finish the by-hand update.", options: ["Done, it's applied", "A step failed"], recommendedOption: "Done, it's applied", tier: "owner", dedupeKey: "self-deploy:hand-left", context: { type: "owner_todo", ofDecisionId: "00000000-0000-0000-0000-000000000000", steps: ["Old steps."], ownerMustDo: true, handLeft: { deployer: true, runner: true } } as never })
      .returning();
    await deployer(c, OLD, { ...HAND, deployed: B, tip: B });
    await c.selfDeploy.sync();
    expect((await byId(c, row!.id)).status).toBe("open");
    expect(stepText(await byId(c, row!.id))).toContain("install-deployer.sh");
    await c.db.update(runners).set({ imageCommit: B }).where(eq(runners.companyId, co!.id));
    await deployer(c, NEW, { ...HAND, deployed: B, tip: B });
    await c.selfDeploy.sync();
    expect((await byId(c, row!.id)).status).toBe("answered");
  });

  // BOS-4512 (21 Dec): the owner's card for ab6b0234 → ceb5d349 asked to pin, rebuild-live.sh, copy host-deployer.sh, rebuild the
  // launcher and the runners. The server came up and a newer card was raised two minutes later; the owner's card was gone.
  describe("the launcher step (BOS-4512)", () => {
    const LAUNCHER_HAND = { infraPaths: ["docker-compose.yml", "apps/launcher/src/main.ts"], paths: ["docker-compose.yml", "apps/launcher/src/main.ts"], runnerChanged: false, ...LAYOUT };
    // This install runs a launcher (BOSSMAN_LAUNCHER=1); what it was built from comes from the host's report (launcherReport).
    const launcherCard = async (withLauncher = true) => {
      launcherReport.commit = "";
      const c = (ctx = await setup({ launcher: withLauncher }));
      const [co] = await c.db.select().from(companies).limit(1);
      // Record Boss Man's own merges A..B with no runner change, so the runner rule can tell the runner needs no rebuild
      // for this by-hand update (as in real use, where merges are recorded).
      const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
      await c.db.insert(tickets).values([
        { companyId: co!.id, projectId: p!.id, title: "Before", number: 4501, mergeCommit: A, mergedAt: new Date("2026-11-02T10:00:00Z"), touchesRunner: false },
        { companyId: co!.id, projectId: p!.id, title: "This update", number: 4502, mergeCommit: B, mergedAt: new Date("2026-11-02T11:00:00Z"), touchesRunner: false },
      ]);
      await c.db.insert(runners).values({ companyId: co!.id, tokenHash: "x", imageCommit: A });
      await deployer(c, NEW, LAUNCHER_HAND);
      await c.selfDeploy.sync();
      const [card] = await c.open();
      expect(card!.context).toMatchObject({ infra: true, update: { needsLauncherRebuild: true } });
      // The step stamps the build with the pinned commit, so the launcher can say where it came from.
      expect((card!.context as { handSteps: string[] }).handSteps.join("\n")).toContain(`BOSSMAN_COMMIT=${B} docker compose build launcher`);
      await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Approve" });
      const [todo] = (await c.todos()).filter((d) => (d.context as { target?: string }).target === "server");
      return { c, co: co!, todo: todo! };
    };

    it("stays open after the server is live and a newer card is raised, until the launcher reports it was built from the commit", async () => {
      const { c, todo } = await launcherCard();
      // The server runs B and main moved on to C at once (the owner's 12:42 → 12:44 case). The launcher still runs its old build.
      launcherReport.commit = "";
      await deployer(c, NEW, { ...LAUNCHER_HAND, deployed: B, tip: C, commits: [{ sha: C, subject: "Add a button" }], paths: ["apps/server/src/x.ts"], infraPaths: [], runnerChanged: false });
      await c.selfDeploy.sync();
      const open = await byId(c, todo.id);
      expect(open.status).toBe("open");
      expect(open.question).toContain("Still to do: rebuild the launcher.");
      expect(open.question).toContain("Done so far: the server runs it.");
      const steps = (open.context as { steps: string[] }).steps.join("\n");
      expect(steps).toContain("docker compose build launcher");
      expect(steps).not.toContain("git merge --ff-only");
      // The newer card sits beside it, names the leftover and does not take it.
      const [newer] = (await c.open()).filter((d) => (d.context as { target: string }).target === "server");
      expect(newer!.question).toContain('The launcher still needs rebuilding, which this deploy doesn\'t do: see the card "Finish the by-hand update".');
      // The launcher answers an older commit: still open. Then the commit it was built from: closes, naming what the host confirmed.
      launcherReport.commit = A;
      await deployer(c, NEW, { ...LAUNCHER_HAND, deployed: B, tip: C });
      await c.selfDeploy.sync();
      expect((await byId(c, todo.id)).status).toBe("open");
      launcherReport.commit = B;
      await deployer(c, NEW, { ...LAUNCHER_HAND, deployed: B, tip: C });
      await c.selfDeploy.sync();
      const done = await byId(c, todo.id);
      expect(done.status).toBe("answered");
      expect(done.answer).toContain("Nothing else is left to do: the launcher is built from this update.");
    });

    it("a launcher that reports no commit keeps the step for the owner, until a runner update finished after the server reached the commit (it rebuilds the launcher too)", async () => {
      const { c, co, todo } = await launcherCard();
      await deployer(c, NEW, { ...LAUNCHER_HAND, deployed: B, tip: B });
      await c.selfDeploy.sync();
      const waiting = await byId(c, todo.id);
      expect(waiting.status).toBe("open");
      expect(waiting.context).toMatchObject({ handLeft: { launcher: true }, handProgress: { launcher: "todo" } });
      // The runners are rebuilt from B (Build and update runners ran after the server reached it): the launcher was rebuilt with them.
      await c.db.update(runners).set({ imageCommit: B }).where(eq(runners.companyId, co.id));
      await deployer(c, NEW, { ...LAUNCHER_HAND, deployed: B, tip: B });
      await c.selfDeploy.sync();
      const done = await byId(c, todo.id);
      expect(done.status).toBe("answered");
      expect(done.answer).toContain("the runner update rebuilt the launcher too");
    });

    it("a to-do written before this change keeps its launcher step while a queued runner update covers it", async () => {
      const { c, todo } = await launcherCard();
      const before = todo.context as { update: Record<string, unknown> };
      const { needsLauncherRebuild: _new, ...update } = before.update;
      await c.db.update(decisions).set({ context: { ...before, update } as never }).where(eq(decisions.id, todo.id));
      await c.db.insert(settings).values({ key: "self_deploy_runner_due", value: { commit: B, fromCommit: A, after: new Date(Date.now() + 60 * 60_000).toISOString(), offer: true, needs: A, pressed: new Date().toISOString() } });
      for (let pass = 0; pass < 2; pass++) {
        await deployer(c, NEW, { ...LAUNCHER_HAND, deployed: B, tip: B });
        await c.selfDeploy.sync();
        const open = await byId(c, todo.id);
        expect(open.status).toBe("open");
        expect(open.context).toMatchObject({ handProgress: { launcher: "underway" } });
      }
      await c.db.delete(settings).where(eq(settings.key, "self_deploy_runner_due"));
      await deployer(c, NEW, { ...LAUNCHER_HAND, deployed: B, tip: B });
      await c.selfDeploy.sync();
      expect(stepText(await byId(c, todo.id))).toContain("docker compose build launcher");
    });

    it("an install with no launcher has no step to wait for", async () => {
      const { c, todo } = await launcherCard(false);
      await deployer(c, NEW, { ...LAUNCHER_HAND, deployed: B, tip: B });
      await c.selfDeploy.sync();
      expect((await byId(c, todo.id)).status).toBe("answered");
    });

    // The ticket's own case: a hand card with deployer, launcher and runner steps, the server reaches the commit, a newer one-click card is raised.
    it("with the deployer, launcher and runner steps all unconfirmed, the same card lists exactly those after the server is live and after a newer card is raised", async () => {
      launcherReport.commit = "";
      const c = (ctx = await setup({ launcher: true }));
      const [co] = await c.db.select().from(companies).limit(1);
      await c.db.insert(runners).values({ companyId: co!.id, tokenHash: "x", imageCommit: A });
      const ALL = { infraPaths: ["docker-compose.yml", "scripts/host-deployer.sh", "apps/launcher/src/main.ts"], paths: ["docker-compose.yml", "scripts/host-deployer.sh", "apps/launcher/src/main.ts", "apps/runner/x.ts"], runnerChanged: true, ...LAYOUT };
      await deployer(c, NEW, ALL);
      await c.selfDeploy.sync();
      const [card] = await c.open();
      await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Approve" });
      const [todo] = (await c.todos()).filter((d) => (d.context as { target?: string }).target === "server");
      const stepsOf = async () => ((await byId(c, todo!.id)).context as { steps: string[] }).steps.join("\n");
      // The server runs B; the host still runs the old deployer script, the old launcher and the old runners.
      await deployer(c, OLD, { ...ALL, deployed: B, tip: B });
      await c.selfDeploy.sync();
      expect((await byId(c, todo!.id)).status).toBe("open");
      let steps = await stepsOf();
      expect(steps).toContain("install-deployer.sh");
      expect(steps).toContain("docker compose build launcher");
      expect(steps).toContain("Build and update runners");
      expect(steps).not.toContain("rebuild-live.sh");
      // A newer one-click card is raised for C: the owner's card is still there, with the same three steps, and says so on the newer card.
      await deployer(c, OLD, { deployed: B, tip: C, commits: [{ sha: C, subject: "Add a button" }], paths: ["apps/server/src/x.ts"], infraPaths: [], runnerChanged: false });
      await c.selfDeploy.sync();
      const same = await byId(c, todo!.id);
      expect(same.status).toBe("open");
      steps = await stepsOf();
      expect(steps).toContain("install-deployer.sh");
      expect(steps).toContain("docker compose build launcher");
      expect(steps).toContain("Build and update runners");
      const [newer] = (await c.open()).filter((d) => (d.context as { target: string }).target === "server");
      expect(newer!.question).toContain("The launcher and the runners still need rebuilding");
      // The host confirms the deployer copy: exactly the launcher and the runners are left on the same card.
      await deployer(c, NEW, { deployed: B, tip: C, commits: [{ sha: C, subject: "Add a button" }], paths: ["apps/server/src/x.ts"], infraPaths: [], runnerChanged: false });
      await c.selfDeploy.sync();
      steps = await stepsOf();
      expect(steps).not.toContain("install-deployer.sh");
      expect(steps).toContain("docker compose build launcher");
      expect(steps).toContain("Build and update runners");
      expect((await byId(c, todo!.id)).question).toContain("Still to do: rebuild the launcher; and rebuild the runners");
    });
  });

  // 28 Nov (48bc09aa): the card's step 1 pins the source checkout, and the host's `deployed` is that checkout's HEAD. The
  // card closed then, mid-way, while the server (blue, started 10:36) still ran the old build. What runs is the build.
  describe("the checkout pinned ahead of the running server (28 Nov)", () => {
    let before: string | undefined;
    beforeEach(() => (before = process.env.BOSSMAN_COMMIT));
    afterEach(() => {
      if (before === undefined) delete process.env.BOSSMAN_COMMIT;
      else process.env.BOSSMAN_COMMIT = before;
    });
    const serverCards = async (c: Awaited<ReturnType<typeof setup>>) => (await c.open()).filter((d) => (d.context as { target?: string }).target === "server");

    it("an approved hand to-do stays open until the server itself runs the commit, then keeps what is left on the same card", async () => {
      const { c, card } = await handCard();
      await c.req("POST", `/api/decisions/${card.id}/answer`, { answer: "Approve" });
      const [todo] = (await c.todos()).filter((d) => (d.context as { target?: string }).target === "server");
      // Step 1 done: the checkout is at B. The server still runs its A build (rebuild-live.sh not run yet).
      process.env.BOSSMAN_COMMIT = A;
      await deployer(c, OLD, { ...HAND, deployed: B, tip: B });
      await c.selfDeploy.sync();
      expect((await byId(c, todo!.id)).status).toBe("open");
      expect(await handLeft(c)).toHaveLength(0);
      expect(await serverCards(c)).toHaveLength(0);
      // The approved to-do holds the rebuild: no finish-the-update card beside it (BOS-3039).
      expect(await finish(c)).toHaveLength(0);
      // rebuild-live.sh finished: the process in charge is the B build. Now the to-do closes and the rest moves on.
      process.env.BOSSMAN_COMMIT = B;
      await c.available({ ...HAND, deployed: B, tip: B });
      await c.selfDeploy.sync();
      const same = await byId(c, todo!.id);
      expect(same.status).toBe("open");
      expect(same.question).toContain("Still to do: copy the deployer script into the deployer folder; and rebuild the runners");
      expect(await separateCard(c)).toHaveLength(0);
      expect(await handLeft(c)).toHaveLength(1);
    });

    // BOS-3038 (Freddy's review): the host counts the card's range from what runs (A) while its checkout is ahead (B). The
    // card must start from A too: from the checkout it closed as "applied" with A still running, and its go-back step
    // checked out the checkout, not the running version.
    it("a hand card raised with the checkout ahead starts from what runs: its to-do stays open until the server runs the update, and it goes back to what ran", async () => {
      const c = (ctx = await setup());
      process.env.BOSSMAN_COMMIT = A;
      const ahead = { deployed: B, tip: C, running: A, commits: [{ sha: C, subject: "Change the compose file" }], paths: ["docker-compose.yml"], infraPaths: ["docker-compose.yml"], runnerChanged: false, ...LAYOUT };
      await c.available(ahead);
      await c.selfDeploy.sync();
      const [card] = await serverCards(c);
      expect(card!.context).toMatchObject({ infra: true, commit: C, fromCommit: A, rollback: expect.stringContaining(`git checkout ${A} && scripts/rebuild-live.sh`) });
      expect((await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Approve" })).statusCode).toBe(200);
      const [todo] = (await c.todos()).filter((d) => (d.context as { target?: string }).target === "server");
      expect(todo!.context).toMatchObject({ commit: C, fromCommit: A });
      // The owner chose "Quiet the machine first": a hand wait holds merge checks and runs until the update reaches the server.
      await writeFile(path.join(c.dir, "outbox", "headroom.json"), JSON.stringify({ version: 1, writtenAt: new Date().toISOString(), availableMb: 8192, needMb: 4096 }));
      expect((await c.req("POST", `/api/decisions/${todo!.id}/answer`, { answer: "Quiet the machine first" })).statusCode).toBe(200);
      // The owner's step 1 has pinned the checkout; the host reports the same, and the server still runs A.
      await c.available({ ...ahead, deployed: C });
      await c.selfDeploy.sync();
      expect((await byId(c, todo!.id)).status).toBe("open");
      // Freddy's second round: pinning the checkout is not the update reaching the server, so the wait and its hold stay.
      expect(await c.deployWait.step()).not.toBeNull();
      // rebuild-live.sh finished: the C build runs, and the to-do closes by itself.
      process.env.BOSSMAN_COMMIT = C;
      await c.available({ ...ahead, deployed: C, tip: C, running: C, commits: [], paths: [], infraPaths: [] });
      await c.selfDeploy.sync();
      expect((await byId(c, todo!.id)).status).toBe("answered");
    });

    it("a hand card not yet approved is not withdrawn as live, and no newer card replaces it, while the server runs the old build", async () => {
      const { c, card } = await handCard();
      process.env.BOSSMAN_COMMIT = A;
      await deployer(c, OLD, { ...HAND, deployed: B, tip: B });
      await c.selfDeploy.sync();
      expect((await byId(c, card.id)).status).toBe("open");
      // main moves on while the owner is part-way: still the one card, not a new one counted from the checkout.
      await deployer(c, OLD, { deployed: B, tip: C, commits: [{ sha: C, subject: "Add a button" }], paths: ["apps/server/src/x.ts"], infraPaths: [], runnerChanged: false });
      await c.selfDeploy.sync();
      expect((await serverCards(c)).map((d) => d.id)).toEqual([card.id]);
      // The open hand card covers the rebuild: no finish-the-update card beside it (BOS-3039).
      expect(await finish(c)).toHaveLength(0);
    });

    // BOS-3039: the checkout moved ahead with no card open (pinned by hand, its card dismissed, or closed before BOS-2783
    // went live): nothing said the server still needed rebuilding. One card now does, once per checkout commit.
    const finish = async (c: Awaited<ReturnType<typeof setup>>) => (await c.todos()).filter((d) => d.dedupeKey?.startsWith("self-deploy:finish-rebuild:"));
    /** The checkout at B with main's tip there too, the server running its A build, the runners built from A. No card. */
    const pinnedByHand = async (over: Record<string, unknown> = {}, beforeSync?: () => void) => {
      const c = (ctx = await setup());
      const [co] = await c.db.select().from(companies).limit(1);
      await c.db.insert(runners).values({ companyId: co!.id, tokenHash: "x", imageCommit: A });
      process.env.BOSSMAN_COMMIT = A;
      // After setup: buildApp wires its own card-check facts (setOwnerTodoFacts).
      beforeSync?.();
      await c.available({ deployed: B, tip: B, commits: [], paths: [], ...LAYOUT, ...over });
      await c.selfDeploy.sync();
      return { c, co: co! };
    };

    it("a by-hand to-do whose server part is live doesn't hold the rebuild of a checkout pinned further ahead (BOS-4512)", async () => {
      const { c, card } = await handCard();
      await c.req("POST", `/api/decisions/${card.id}/answer`, { answer: "Approve" });
      process.env.BOSSMAN_COMMIT = B;
      await deployer(c, OLD, { ...HAND, deployed: B, tip: B });
      await c.selfDeploy.sync();
      expect(await handLeft(c)).toHaveLength(1);
      // The checkout is pinned to C by hand; the server still runs B.
      await deployer(c, OLD, { deployed: C, tip: C, commits: [], paths: [], infraPaths: [], runnerChanged: false, ...LAYOUT });
      await c.selfDeploy.sync();
      expect(await finish(c)).toHaveLength(1);
      // And the card this pass raised is not closed again as covered.
      await deployer(c, OLD, { deployed: C, tip: C, commits: [], paths: [], infraPaths: [], runnerChanged: false, ...LAYOUT });
      await c.selfDeploy.sync();
      expect(await finish(c)).toHaveLength(1);
    });

    it("raises one card with the rebuild and runner steps, never a second on later passes, and closes it once the server runs the commit", async () => {
      const { c } = await pinnedByHand();
      const [card] = await finish(c);
      expect(card).toBeDefined();
      expect(card!.question).toContain("Finish the update: the machine's copy of Boss Man's code is at bbbbbbbb, but the server still runs aaaaaaaa");
      const steps = (card!.context as { steps: string[] }).steps.join("\n");
      expect(steps).toContain("cd /srv/bm/src && scripts/rebuild-live.sh");
      expect(steps).toContain("Build and update runners");
      // Only the steps left: the checkout is already pinned, so no pin step.
      expect(steps).not.toContain("git merge --ff-only");
      expect(card!.context).toMatchObject({ commit: B, fromCommit: A });
      expect(await serverCards(c)).toHaveLength(0);
      // The minute pass runs again: still the one card.
      await c.available({ deployed: B, tip: B, commits: [], paths: [], ...LAYOUT });
      await c.selfDeploy.sync();
      expect((await finish(c)).map((d) => d.id)).toEqual([card!.id]);
      // rebuild-live.sh finished: the B build is in charge, and the card closes by itself.
      process.env.BOSSMAN_COMMIT = B;
      await c.available({ deployed: B, tip: B, commits: [], paths: [], ...LAYOUT });
      await c.selfDeploy.sync();
      expect(await finish(c)).toHaveLength(0);
      const [closed] = await c.db.select().from(decisions).where(eq(decisions.id, card!.id));
      expect(closed!.status).toBe("answered");
      expect(closed!.answer).toContain("The server runs bbbbbbbb now");
      expect(notice(closed!)!.text).toContain("The server runs bbbbbbbb now, so the rebuild is done.");
    });

    it("is raised at most once per checkout commit: the owner's Done is not undone while the server still lags", async () => {
      const { c } = await pinnedByHand();
      const [card] = await finish(c);
      expect((await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Done, it's applied" })).statusCode).toBe(200);
      // Older than the usual day's quiet: once per checkout commit means once (BOS-4788).
      await c.db.update(decisions).set({ answeredAt: new Date(Date.now() - 30 * 86_400_000) }).where(eq(decisions.id, card!.id));
      await c.available({ deployed: B, tip: B, commits: [], paths: [], ...LAYOUT });
      await c.selfDeploy.sync();
      expect(await finish(c)).toHaveLength(0);
      // The checkout moves on to another commit: that one gets its card.
      await c.available({ deployed: C, tip: C, commits: [], paths: [], ...LAYOUT });
      await c.selfDeploy.sync();
      const [next] = await finish(c);
      expect(next!.question).toContain("is at cccccccc, but the server still runs aaaaaaaa");
    });

    it("on a single server the step rebuilds with deploy.sh --force at the checkout commit", async () => {
      const { c } = await pinnedByHand({ bluegreen: false });
      const [card] = await finish(c);
      const steps = (card!.context as { steps: string[] }).steps.join("\n");
      expect(steps).toContain(`(umask 022 && cd /srv/bm/src && scripts/deploy.sh --commit ${B} --force)`);
      expect(steps).not.toContain("rebuild-live.sh");
      expect(card!.question).toContain("This card holds only those steps");
    });

    // BOS-3038: the host reads the live server's own commit (`running`). With no build commit in this process (a dev build) that
    // read stands in for what runs, ahead of the checkout; the process's own BOSSMAN_COMMIT still wins when it is set.
    it("takes what runs from the host's `running` when this process has no build commit", async () => {
      const { c } = await pinnedByHand({ running: A }, () => delete process.env.BOSSMAN_COMMIT);
      const [card] = await finish(c);
      expect(card!.question).toContain("but the server still runs aaaaaaaa");
      expect(card!.context).toMatchObject({ commit: B, fromCommit: A });
    });

    it("ignores `running` when it is missing, empty or not a commit, or when this process's own build commit says otherwise", async () => {
      const c = (ctx = await setup());
      delete process.env.BOSSMAN_COMMIT;
      // A host script from before this sends no `running`: the checkout stands in, so nothing is behind.
      for (const over of [{}, { running: "" }, { running: "not-a-commit" }]) {
        await c.available({ deployed: B, tip: B, commits: [], paths: [], ...LAYOUT, ...over });
        await c.selfDeploy.sync();
        expect(await finish(c)).toHaveLength(0);
      }
      // The server's own build is the ground truth: it runs B, whatever the host read.
      process.env.BOSSMAN_COMMIT = B;
      await c.available({ deployed: B, tip: B, commits: [], paths: [], ...LAYOUT, running: A });
      await c.selfDeploy.sync();
      expect(await finish(c)).toHaveLength(0);
    });

    it("raises nothing when the server runs the checkout, or a newer card from the checkout covers it", async () => {
      // A dev build (no BOSSMAN_COMMIT): what runs is the checkout, so nothing is behind.
      const c = (ctx = await setup());
      delete process.env.BOSSMAN_COMMIT;
      await c.available({ deployed: B, tip: B, commits: [], paths: [], ...LAYOUT });
      await c.selfDeploy.sync();
      expect(await finish(c)).toHaveLength(0);
      // main moved on to C: the one-click card raised from the checkout deploys C, which rebuilds the server.
      process.env.BOSSMAN_COMMIT = A;
      await c.available({ deployed: B, tip: C, commits: [{ sha: C, subject: "Add a button" }], paths: ["apps/server/src/x.ts"], ...LAYOUT });
      await c.selfDeploy.sync();
      expect((await serverCards(c)).map((d) => (d.context as { commit: string }).commit)).toEqual([C]);
      expect(await finish(c)).toHaveLength(0);
    });

    it("raises no rebuild card while that commit's failed update is held for diagnosis (DR-076 A), and raises it once the hold ends", async () => {
      const c = (ctx = await setup());
      const [co] = await c.db.select().from(companies).limit(1);
      await c.db.insert(runners).values({ companyId: co!.id, tokenHash: "x", imageCommit: A });
      process.env.BOSSMAN_COMMIT = A;
      await c.db.insert(ownerHolds).values({ subject: "server_deploy", commit: B, result: "failed", reason: "The trial build crashed", createdAt: new Date(), releaseBy: new Date(Date.now() + 60 * 60_000) });
      await c.available({ deployed: B, tip: B, commits: [], paths: [], ...LAYOUT });
      await c.selfDeploy.sync();
      expect(await finish(c)).toHaveLength(0);
      // The diagnosis ends the hold: the card comes on the next pass (the held pass did not mark the commit seen).
      await c.db.update(ownerHolds).set({ endedAt: new Date() });
      await c.available({ deployed: B, tip: B, commits: [], paths: [], ...LAYOUT });
      await c.selfDeploy.sync();
      expect(await finish(c)).toHaveLength(1);
    });

    it("holds the finish-the-update card on an R6 refusal, once: the owner gets none and the CEO gets the fix card", async () => {
      try {
        const { c } = await pinnedByHand({}, () => setOwnerTodoFacts(async () => ({ serverHost: "other-box", hosts: [{ name: "other-box", ownership: [] }] })));
        expect(await finish(c)).toHaveLength(0);
        const fixes = async () => (await c.db.select().from(decisions)).filter((d) => d.dedupeKey === `owner-todo-fix:self-deploy:finish-rebuild:${B}`);
        expect(await fixes()).toHaveLength(1);
        expect((await fixes())[0]!.question).toContain(`but Boss Man runs on "other-box"`);
        // The next minute's pass doesn't try again for the same commit.
        await c.available({ deployed: B, tip: B, commits: [], paths: [], ...LAYOUT });
        await c.selfDeploy.sync();
        expect(await finish(c)).toHaveLength(0);
        expect(await fixes()).toHaveLength(1);
      } finally {
        setOwnerTodoFacts(null);
      }
    });

    // BOS-3180 (1 Dec 08:10, card 32242a15): a blue/green deploy B -> C went live, B kept as the trial's standby. The
    // offer file, rewritten only every 5 minutes, still said the checkout was at B, and the card asked for a rebuild to B.
    it("never asks to rebuild back to an older commit: not from an offer file older than the deploy, nor a checkout the server contains", async () => {
      const c = (ctx = await setup());
      const [co] = await c.db.select().from(companies).limit(1);
      const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
      await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Earlier merge", number: 1400, mergeCommit: B, mergedAt: new Date(Date.now() - 60_000) });
      await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Later merge", number: 1401, mergeCommit: C, mergedAt: new Date() });
      process.env.BOSSMAN_COMMIT = C;
      await c.status({ from_commit: A, to_commit: C, ended: "2026-10-20T12:03:00Z" });
      // The offer file from before the deploy: its checkout is the commit the deploy replaced (A, which merge order can't
      // place, so only the file's age tells it is stale).
      await c.available({ checkedAt: "2026-10-20T12:00:00Z", deployed: A, tip: C, commits: [], paths: [], ...LAYOUT });
      await c.selfDeploy.sync();
      expect(await finish(c)).toHaveLength(0);
      // A fresh file whose checkout really is behind what runs: the server contains B, so nothing is left to rebuild.
      // tip B, so no one-click card from B is raised to count as cover: only the merge order stops this one.
      await c.available({ checkedAt: "2026-10-20T12:05:00Z", deployed: B, tip: B, commits: [], paths: [], ...LAYOUT });
      await c.selfDeploy.sync();
      expect(await finish(c)).toHaveLength(0);
      // Control, same company and files: the checkout ahead of what runs (live B, checkout C) still gets its card.
      process.env.BOSSMAN_COMMIT = B;
      await c.status({ from_commit: A, to_commit: B, ended: "2026-10-20T12:03:00Z" });
      await c.available({ checkedAt: "2026-10-20T12:06:00Z", deployed: C, tip: C, commits: [], paths: [], ...LAYOUT });
      await c.selfDeploy.sync();
      const [card] = await finish(c);
      expect(card!.question).toContain("is at cccccccc, but the server still runs bbbbbbbb");
    });

    it("a card already open closes when a newer update card takes over the rebuild", async () => {
      const { c } = await pinnedByHand();
      const [card] = await finish(c);
      await c.available({ deployed: B, tip: C, commits: [{ sha: C, subject: "Add a button" }], paths: ["apps/server/src/x.ts"], ...LAYOUT });
      await c.selfDeploy.sync();
      expect(await serverCards(c)).toHaveLength(1);
      expect(await finish(c)).toHaveLength(0);
      const [closed] = await c.db.select().from(decisions).where(eq(decisions.id, card!.id));
      expect(closed!.answer).toContain("Another update card now holds the rebuild");
    });
  });

  it("drops each step the host confirms and closes once none is left, saying what was confirmed", async () => {
    const { c, co, card } = await handCard();
    await c.req("POST", `/api/decisions/${card.id}/answer`, { answer: "Approve" });
    await deployer(c, OLD, { ...HAND, deployed: B, tip: B });
    await c.selfDeploy.sync();
    const [first] = await handLeft(c);
    // The owner copies the script: the host now runs NEW. Only the rebuild is left, on the same card.
    await deployer(c, NEW, { ...HAND, deployed: B, tip: B });
    await c.selfDeploy.sync();
    const [second] = await handLeft(c);
    expect(second!.id).toBe(first!.id);
    expect(second!.context).toMatchObject({ handLeft: { deployer: false, runner: true }, handProgress: { deployer: "done", runner: "todo" } });
    expect(second!.question).toContain("Done so far: the server runs it; copy the deployer script into the deployer folder.");
    expect(second!.question).toContain("Still to do: rebuild the runners");
    expect((second!.context as { steps: string[] }).steps.join("\n")).not.toContain("install-deployer.sh");
    // The runners are rebuilt from B: nothing is left and the card closes by itself.
    await c.db.update(runners).set({ imageCommit: B }).where(eq(runners.companyId, co.id));
    await c.available({ ...HAND, deployed: B, tip: B });
    await c.selfDeploy.sync();
    expect(await handLeft(c)).toHaveLength(0);
    const done = await byId(c, first!.id);
    expect(done.status).toBe("answered");
    expect(done.answer).toContain("Nothing else is left to do: the host runs the current deployer script, and the runners are built from the version the server runs");
  });

  it("a newer one-click card raised while the steps are left names them and lists their card first; the hand card's notice says so", async () => {
    // The 27 Nov path: the hand card was never approved, and main moved on to C (one click) as the server came up on B.
    const { c, card } = await handCard();
    await deployer(c, OLD, { deployed: B, tip: C, commits: [{ sha: C, subject: "Add a button" }], paths: ["apps/server/src/x.ts"], infraPaths: [], runnerChanged: false });
    await c.selfDeploy.sync();
    // BOS-4512: the unapproved card's steps go to a to-do of its own, which stays open (never a separate "hand-left" card).
    const [left] = await handLeft(c);
    expect(left).toBeDefined();
    expect(await separateCard(c)).toHaveLength(0);
    const [newer] = (await c.open()).filter((d) => (d.context as { target: string }).target === "server");
    expect(newer!.id).not.toBe(card.id);
    // A good automatic deploy copies the deployer script in by itself (BOS-1588); the runner rebuild it never does.
    expect(newer!.question).toContain("Left over from the last by-hand update: The host still runs the old deployer script; this deploy copies the new one in by itself once it succeeds.");
    expect(newer!.question).toContain('The runners still need rebuilding, which this deploy doesn\'t do: see the card "Finish the by-hand update".');
    expect(left!.question).toContain("The next automatic server update also copies the deployer script in by itself");
    expect(((newer!.context as { doAfter?: { decisionId: string }[] }).doAfter ?? []).map((l) => l.decisionId)).toContain(left!.id);
    // The old hand card is withdrawn with a notice that its server part is live and two steps are left, not "everything".
    const old = await byId(c, card.id);
    expect(old.status).toBe("withdrawn");
    expect(notice(old)!.text).toContain("This card's server part is already live.");
    expect(notice(old)!.text).toContain("two steps are still to do");
    expect(notice(old)!.text).not.toContain("brings in everything this one did");
  });

  it("keeps the owner's card as it was on an R6 refusal of the rewritten steps: the CEO gets the fix card", async () => {
    const { c, card } = await handCard();
    await c.req("POST", `/api/decisions/${card.id}/answer`, { answer: "Approve" });
    const [todo] = (await c.todos()).filter((d) => (d.context as { target?: string }).target === "server");
    await deployer(c, OLD, { ...HAND, deployed: B, tip: B });
    setOwnerTodoFacts(async () => ({ serverHost: "other-box", hosts: [{ name: "other-box", ownership: [] }] }));
    try {
      await c.selfDeploy.sync();
    } finally {
      setOwnerTodoFacts(null);
    }
    // The refused rewrite changes nothing the owner sees: the card stays open with its approved steps.
    expect(await handLeft(c)).toHaveLength(0);
    expect((await byId(c, todo!.id)).status).toBe("open");
    const fix = (await c.db.select().from(decisions)).filter((d) => d.dedupeKey === `owner-todo-fix:owner-todo:self-deploy:${B}`);
    expect(fix).toHaveLength(1);
    expect(fix[0]!.tier).toBe("ceo");
    expect(fix[0]!.question).toContain(`but Boss Man runs on "other-box"`); // the R6 host fence
  });

  it("a hand card whose steps outside the server are all confirmed closes saying nothing is left, and leaves no card", async () => {
    const { c, co, card } = await handCard();
    await c.req("POST", `/api/decisions/${card.id}/answer`, { answer: "Approve" });
    const [todo] = (await c.todos()).filter((d) => (d.context as { target?: string }).target === "server");
    // Everything was done before Boss Man looked: the host runs NEW and the runners are built from B.
    await c.db.update(runners).set({ imageCommit: B }).where(eq(runners.companyId, co.id));
    await deployer(c, NEW, { ...HAND, deployed: B, tip: B });
    await c.selfDeploy.sync();
    expect(await handLeft(c)).toHaveLength(0);
    const closed = await byId(c, todo!.id);
    expect(notice(closed)!.text).toContain("Nothing else is left to do: the host runs the current deployer script, and the runners are built from the version the server runs.");
    expect(notice(closed)!.stepsLeft).toBeUndefined();
  });

  // BOS-2887: the hand card's own "then the runners" answer, so the owner never presses Build and update runners after it.
  describe("approve, then update runners after the trial (BOS-2887)", () => {
    afterEach(() => vi.useRealTimers());
    const COMBINED = "Approve, then update runners after the trial";
    const inbox = (c: Awaited<ReturnType<typeof setup>>) => path.join(c.dir, "inbox", "request.json");
    /** The host's pass at `at` (its sign of life), with the offer rewritten so the poller runs (BOS-414). */
    const tick = async (c: Awaited<ReturnType<typeof setup>>, at: string, over: Record<string, unknown>) => {
      vi.setSystemTime(new Date(at));
      await writeFile(path.join(c.dir, "outbox", "host.json"), JSON.stringify({ version: 1, name: "nas01", writtenAt: at, ownership: [], paths: PATHS, deployer: { scriptSha: NEW, repoSha: NEW } }));
      await c.available(over);
      await c.selfDeploy.sync();
    };
    const approved = async (answer: string) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-20T12:00:10Z"));
      const { c, card } = await handCard();
      expect(card.options).toEqual([COMBINED, "Approve", "Leave it for now"]);
      expect((await c.req("POST", `/api/decisions/${card.id}/answer`, { answer })).statusCode).toBe(200);
      const [todo] = (await c.todos()).filter((d) => (d.context as { target?: string }).target === "server");
      return { c, todo: todo! };
    };

    it("leaves the runner step off the to-do, queues the update when the host runs the commit, and starts it after the trial", async () => {
      const { c, todo } = await approved(COMBINED);
      // The last deploy the host's deployer reported is an older automatic one to A: a hand-apply never replaces it.
      const last = { result: "deployed", from: "0".repeat(40), to: A, ended: "2026-10-19T09:00:00Z" };
      await c.db.insert(settings).values({ key: "self_deploy_last_server", value: last }).onConflictDoUpdate({ target: settings.key, set: { value: last } });
      expect(todo.context).toMatchObject({ thenRunners: true });
      const steps = (todo.context as { steps: string[] }).steps.join("\n");
      expect(steps).not.toContain("Build and update runners");
      expect(todo.question).toContain("Boss Man updates the runners (and the launcher) by itself after the trial");
      // Not yet applied: nothing is queued.
      await tick(c, "2026-10-20T12:01:00Z", HAND);
      expect((await c.selfDeploy.overview()).runnerQueue).toBeNull();
      // The owner applied it by hand: the server runs B (a hand-apply writes no deploy status). The runner update is
      // queued, so the owner's card lists no runner step to run, but it stays open (BOS-4512) until the host confirms the
      // runners; nothing is sent before the trial is over.
      await tick(c, "2026-10-20T12:02:00Z", { ...HAND, deployed: B, tip: B });
      expect((await c.selfDeploy.overview()).runnerQueue).toMatchObject({ startsAt: expect.any(String) });
      const waiting = await byId(c, todo.id);
      expect(waiting.status).toBe("open");
      expect(waiting.context).toMatchObject({ handLeft: { runner: true }, handProgress: { runner: "underway" } });
      expect(waiting.question).toContain("Already under way on its own card or in the queue, and this card waits for the host to confirm it: rebuild the runners");
      expect((waiting.context as { steps: string[] }).steps.join("\n")).not.toContain("Build and update runners");
      await expect(readFile(inbox(c), "utf8")).rejects.toThrow();
      // After the trial it starts by itself, for the version the server runs.
      await tick(c, "2026-10-20T12:17:30Z", { ...HAND, deployed: B, tip: B });
      expect(JSON.parse(await readFile(inbox(c), "utf8"))).toMatchObject({ target: "runner", commit: B });
      // Once only: after it went to the host, a later pass queues nothing again.
      await rm(inbox(c));
      await tick(c, "2026-10-20T12:40:00Z", { ...HAND, deployed: B, tip: B });
      await expect(readFile(inbox(c), "utf8")).rejects.toThrow();
      expect((await c.selfDeploy.overview()).runnerQueue).toBeNull();
    });

    it("still queues it when the owner marked the to-do done before the host reported the new commit", async () => {
      const { c, todo } = await approved(COMBINED);
      expect((await c.req("POST", `/api/decisions/${todo.id}/answer`, { answer: "Done, it's applied" })).statusCode).toBe(200);
      await tick(c, "2026-10-20T12:02:00Z", { ...HAND, deployed: B, tip: B });
      expect((await c.selfDeploy.overview()).runnerQueue).toMatchObject({ startsAt: expect.any(String) });
    });

    it("plain Approve keeps the runner step for the owner and queues nothing", async () => {
      const { c, todo } = await approved("Approve");
      expect(todo.context).not.toHaveProperty("thenRunners");
      expect((todo.context as { steps: string[] }).steps.join("\n")).toContain("Build and update runners");
      await tick(c, "2026-10-20T12:02:00Z", { ...HAND, deployed: B, tip: B });
      expect((await c.selfDeploy.overview()).runnerQueue).toBeNull();
      const kept = await byId(c, todo.id);
      expect(kept.status).toBe("open");
      expect(kept.context).toMatchObject({ handLeft: { runner: true }, handProgress: { runner: "todo" } });
      expect(kept.question).toContain("Still to do: rebuild the runners");
    });

    // BOS-2966: 28 Nov. A runs (48bc09aa), card bd8e69cf for B (a4c57da2) answered with the combined option at 18:58,
    // the server live on B at 19:01. The runner update the owner chose there was cancelled as "no longer on the version
    // the runner update was queued for", because it stayed pinned to A.
    const put = async (c: Awaited<ReturnType<typeof setup>>, key: string, value: unknown) =>
      c.db.insert(settings).values({ key, value: value as never }).onConflictDoUpdate({ target: settings.key, set: { value: value as never } });
    const due = async (c: Awaited<ReturnType<typeof setup>>) => (await c.db.select().from(settings).where(eq(settings.key, "self_deploy_runner_due")))[0]?.value as { commit: string; hand?: boolean } | null | undefined;
    const CANCEL = "no longer on the version the runner update was queued for";

    it("28 Nov replay: a runner update queued for the version before the by-hand update follows it and goes ahead (BOS-2966)", async () => {
      const { c } = await approved(COMBINED);
      // The deployer's own record is older than the hand-apply and isn't "deployed to A" (here the host's refusal of a
      // later request): a hand-apply never replaces it, so it says nothing about what runs.
      await put(c, "self_deploy_last_server", { result: "rejected", from: A, to: A, ended: "2026-10-20T11:30:00Z" });
      // A press already queued for A at 18:58, waiting out an earlier trial.
      await put(c, "self_deploy_runner_due", { commit: A, fromCommit: A, after: "2026-10-20T12:30:00Z", offer: true, needs: A, pressed: "2026-10-20T11:58:00Z", priorOffer: false });
      await tick(c, "2026-10-20T12:00:30Z", HAND);
      // 19:01: the server runs B.
      await tick(c, "2026-10-20T12:01:00Z", { ...HAND, deployed: B, tip: B });
      expect(await due(c)).toMatchObject({ commit: B, hand: true });
      // After the trial: sent for B, never cancelled.
      await tick(c, "2026-10-20T12:31:00Z", { ...HAND, deployed: B, tip: B });
      expect(JSON.parse(await readFile(inbox(c), "utf8"))).toMatchObject({ target: "runner", commit: B });
      expect((await c.selfDeploy.overview()).queueCancelled).toBeNull();
    });

    it("is not queued while the server still runs the version before, even when the card's starting version was read from a moved checkout (BOS-2966)", async () => {
      const { c, todo } = await approved(COMBINED);
      // The card's fromCommit came from the checkout, which named C, not A that ran.
      await c.db.update(decisions).set({ context: { ...(todo.context as object), fromCommit: C } as never }).where(eq(decisions.id, todo.id));
      await tick(c, "2026-10-20T12:01:00Z", HAND);
      expect(await due(c)).toBeFalsy();
      await tick(c, "2026-10-20T12:02:00Z", { ...HAND, deployed: B, tip: B });
      expect(await due(c)).toMatchObject({ commit: B, hand: true });
    });

    it("an older failed deployer record does not cancel it: only what runs decides (BOS-2966)", async () => {
      const { c } = await approved(COMBINED);
      await put(c, "self_deploy_last_server", { result: "failed", from: A, to: C, ended: "2026-10-20T09:00:00Z" });
      await tick(c, "2026-10-20T12:02:00Z", { ...HAND, deployed: B, tip: B });
      await tick(c, "2026-10-20T12:17:30Z", { ...HAND, deployed: B, tip: B });
      expect(JSON.parse(await readFile(inbox(c), "utf8"))).toMatchObject({ target: "runner", commit: B });
    });

    for (const [ends, on] of [["switched back", A], ["another update went in", C]] as const)
      it(`is still cancelled, with the reason, when the server ends on a different version: ${ends} (BOS-2966)`, async () => {
        const { c } = await approved(COMBINED);
        await tick(c, "2026-10-20T12:02:00Z", { ...HAND, deployed: B, tip: B });
        expect(await due(c)).toMatchObject({ commit: B });
        await tick(c, "2026-10-20T12:17:30Z", { ...HAND, deployed: on, tip: on });
        await expect(readFile(inbox(c), "utf8")).rejects.toThrow();
        expect(await due(c)).toBeFalsy();
        expect((await c.selfDeploy.overview()).queueCancelled?.why).toContain(CANCEL);
      });

    it("the cancel line goes once a newer runner update starts: a Build and update runners press after it (BOS-2966)", async () => {
      const { c } = await approved(COMBINED);
      await tick(c, "2026-10-20T12:02:00Z", { ...HAND, deployed: B, tip: B });
      await tick(c, "2026-10-20T12:17:30Z", { ...HAND, deployed: A, tip: A });
      expect((await c.selfDeploy.overview()).queueCancelled?.why).toContain(CANCEL);
      // 19:07: the owner presses Build and update runners; the card it raises is approved, and the update goes to the host.
      vi.setSystemTime(new Date("2026-10-20T12:20:00Z"));
      const press = (await c.selfDeploy.updateRunners()) as { decisionId?: string };
      expect(press.decisionId).toBeTruthy();
      expect((await c.req("POST", `/api/decisions/${press.decisionId}/answer`, { answer: "Update runners" })).statusCode).toBe(200);
      expect(JSON.parse(await readFile(inbox(c), "utf8"))).toMatchObject({ target: "runner" });
      expect((await c.selfDeploy.overview()).queueCancelled).toBeNull();
      // Still gone once the host has taken the request and is building.
      await rm(inbox(c));
      await c.status({ id: press.decisionId, target: "runner", result: "running", message: "Building…", to_commit: A, started: "2026-10-20T12:20:30Z", ended: "" });
      expect((await c.selfDeploy.overview()).queueCancelled).toBeNull();
    });

    it("a cancel line stored before this fix is hidden once a runner update started after it, and kept otherwise (BOS-2966)", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-20T12:30:00Z"));
      const c = (ctx = await setup());
      await put(c, "self_deploy_runner_queue_cancelled", { at: "2026-10-20T12:01:00Z", why: `The server is ${CANCEL}, so it was cancelled.` });
      // The last host run is a server update from before it: the line still belongs to the latest runner update.
      await c.status({ target: "server", result: "deployed", started: "2026-10-20T11:50:00Z", ended: "2026-10-20T11:52:00Z" });
      expect((await c.selfDeploy.overview()).queueCancelled?.why).toContain(CANCEL);
      // A runner update the host started at 19:07, after the cancel: the old line is gone.
      await c.status({ id: randomUUID(), target: "runner", result: "running", message: "Building…", to_commit: B, started: "2026-10-20T12:07:00Z", ended: "" });
      expect((await c.selfDeploy.overview()).queueCancelled).toBeNull();
    });
  });
});

// BOS-2966 criterion 4: the automatic deployer path keeps moving a press queued before the deploy onto the deployed commit.
describe("a press queued before an automatic deploy follows it (BOS-2966)", () => {
  afterEach(() => vi.useRealTimers());
  it("re-targets the queued press to the deployed commit and sends it after the trial", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-10T17:00:00Z"));
    const c = (ctx = await setup());
    const inbox = path.join(c.dir, "inbox", "request.json");
    const hostTicks = (at: string) => writeFile(path.join(c.dir, "outbox", "host.json"), JSON.stringify({ version: 1, name: "nas01", writtenAt: at, ownership: [] }));
    const pressed = { commit: A, fromCommit: A, after: "2026-11-10T17:05:00Z", offer: true, needs: A, pressed: "2026-11-10T16:59:00Z", priorOffer: false };
    await c.db.insert(settings).values({ key: "self_deploy_runner_due", value: pressed as never });
    await c.status({ id: randomUUID(), target: "server", result: "deployed", from_commit: A, to_commit: B, started: "2026-11-10T17:00:30Z", ended: "2026-11-10T17:01:00Z" });
    await c.available({ deployed: B, tip: B });
    await hostTicks("2026-11-10T17:01:30Z");
    await c.selfDeploy.sync();
    const [row] = await c.db.select().from(settings).where(eq(settings.key, "self_deploy_runner_due"));
    expect(row!.value).toMatchObject({ commit: B, pressed: "2026-11-10T16:59:00Z" });
    expect((row!.value as { hand?: boolean }).hand).toBeUndefined();
    await expect(readFile(inbox, "utf8")).rejects.toThrow();
    vi.setSystemTime(new Date("2026-11-10T17:16:30Z"));
    await hostTicks("2026-11-10T17:16:30Z");
    await c.selfDeploy.sync();
    expect(JSON.parse(await readFile(inbox, "utf8"))).toMatchObject({ target: "runner", commit: B });
    expect((await c.selfDeploy.overview()).queueCancelled).toBeNull();
  });
});

// BOS-1010: the runner-update card is only raised when it can be acted on (no server deploy approved, waiting, running
// or in its trial, and no host wait), and a later runner card withdraws every earlier one, by any path.
describe("the runner update card only when it can be acted on, and one at a time (BOS-1010)", () => {
  afterEach(() => vi.useRealTimers());
  const target = (d: { context: unknown }) => d.context as { target: string; commit: string };
  const runnerCards = async (c: Awaited<ReturnType<typeof setup>>) => (await c.open()).filter((d) => target(d).target === "runner");
  const serverCards = async (c: Awaited<ReturnType<typeof setup>>) => (await c.open()).filter((d) => target(d).target === "server");
  const inbox = (c: Awaited<ReturnType<typeof setup>>) => path.join(c.dir, "inbox", "request.json");
  const withdrawals = async (c: Awaited<ReturnType<typeof setup>>) => (await c.db.select().from(activity)).filter((a) => a.kind === "decision_withdrawn").map((a) => a.summary);
  /** host.json is the deployer's only sign of life, and its rewrite is what BOS-414's file fingerprint sees, so the next pass runs. */
  const hostTicks = (c: Awaited<ReturnType<typeof setup>>, at: string) => writeFile(path.join(c.dir, "outbox", "host.json"), JSON.stringify({ version: 1, name: "nas01", writtenAt: at, ownership: [] }));

  /** B runs, the trial is over, and an open runner card for B is on the queue (the state at 18:25 on 9 Nov). */
  async function cardOpenForB() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-09T18:25:00Z"));
    const c = (ctx = await setup());
    await hostTicks(c, "2026-11-09T18:25:00Z");
    await c.available({ deployed: B, tip: B });
    // The card the press raises (since BOS-2859 the route then approves it; these tests are about the card itself).
    expect(((await c.selfDeploy.updateRunners()) as { decisionId?: string }).decisionId).toBeTruthy();
    expect(await runnerCards(c)).toHaveLength(1);
    return c;
  }

  it("closes an open runner card with a plain reason when a server update is approved, and offers the fresh one after its trial", async () => {
    const c = await cardOpenForB();
    const [first] = await runnerCards(c);
    // A merge lands that changes the runner: a server update is offered beside the runner card.
    await c.available({ deployed: B, tip: C, runnerChanged: true, commits: [{ sha: C, subject: "Tidy a comment" }] });
    await hostTicks(c, "2026-11-09T18:26:00Z");
    await c.selfDeploy.sync();
    const [server] = await serverCards(c);
    expect(server).toBeTruthy();
    expect((await c.req("POST", `/api/decisions/${server!.id}/answer`, { answer: "Deploy" })).statusCode).toBe(200);
    // BOS-1086: the pass sees the approved request waiting for the host, and the runner card is NOT closed: the runners
    // are built from the live version when the update starts, so the card stays valid (no close-and-re-raise churn).
    await hostTicks(c, "2026-11-09T18:27:00Z");
    await c.selfDeploy.sync();
    expect(await runnerCards(c)).toHaveLength(1);
    expect((await withdrawals(c)).join(" ")).not.toContain("A server update started");
    // The host runs it: the server update goes live at 18:28, in its 15-minute trial until 18:43.
    vi.setSystemTime(new Date("2026-11-09T18:28:03Z"));
    await rm(inbox(c));
    await c.status({ id: server!.id, result: "deployed", message: "Switched in.", from_commit: B, to_commit: C, started: "2026-11-09T18:27:50Z", ended: "2026-11-09T18:28:03Z" });
    await c.available({ deployed: C, tip: C, runnerChanged: true });
    await hostTicks(c, "2026-11-09T18:28:30Z");
    await c.selfDeploy.sync();
    expect(await runnerCards(c)).toHaveLength(1); // the old card for B stays; the trial holds the one for C
    // Four minutes on the host rewrites host.json: the runner card is offered once the trial is over, by itself.
    vi.setSystemTime(new Date("2026-11-09T18:47:00Z"));
    await hostTicks(c, "2026-11-09T18:47:00Z");
    // BOS-414's fingerprint is real file times; and the host removes its offer after a deploy, so this pass also sees
    // status.json gone.
    await rm(path.join(c.dir, "outbox", "status.json"));
    await c.selfDeploy.sync();
    const cards = await runnerCards(c);
    expect(cards).toHaveLength(1);
    // The fresh card names the version Boss Man runs now, never the old one.
    expect(target(cards[0]!)).toMatchObject({ commit: C });
  });

  it("raises no runner card while a server update is approved and waiting for the host", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-09T18:10:26Z"));
    const c = (ctx = await setup());
    await hostTicks(c, "2026-11-09T18:10:26Z");
    // A server update is offered and approved; it waits for the host's next tick.
    await c.available({ deployed: A, tip: B, runnerChanged: true });
    await c.selfDeploy.sync();
    const [server] = await serverCards(c);
    expect((await c.req("POST", `/api/decisions/${server!.id}/answer`, { answer: "Deploy" })).statusCode).toBe(200);
    // The trial of an earlier deploy has just ended while the request waits: no runner card may be raised (9 Nov 18:26).
    vi.setSystemTime(new Date("2026-11-09T18:25:00Z"));
    await hostTicks(c, "2026-11-09T18:25:00Z");
    await c.selfDeploy.sync();
    expect(await runnerCards(c)).toHaveLength(0);
  });

  it("raises no runner card while a server deploy is running", async () => {
    const c = await cardOpenForB();
    // A deploy is running (the host says so): the open card stays (BOS-1086) and nothing second is raised.
    await c.status({ id: "", result: "running", message: "Deploying…", target: "server", to_commit: C, started: "2026-11-09T18:26:00Z", ended: "" });
    await hostTicks(c, "2026-11-09T18:26:00Z");
    await c.selfDeploy.sync();
    expect(await runnerCards(c)).toHaveLength(1);
    // Pressing the button now is never a refusal: it is queued and says why it waits.
    const r = await c.req("POST", "/api/self-deploy/update-runners");
    expect(r.statusCode).toBe(200);
    expect(r.json().queued).toBe(true);
    expect(r.json().message).toContain("running now");
  });

  it("BOS-1469: a waiting request comes first, the refusal before it is only the previous attempt", async () => {
    const c = (ctx = await setup());
    await c.available({ deployed: B, tip: B });
    // The real last run, then a rate-limit refusal the host kept in its own file.
    await c.status({ id: randomUUID(), target: "runner", result: "deployed", message: "Image built.", to_commit: B, started: "2026-11-14T16:40:00Z", ended: "2026-11-14T16:50:00Z" });
    await writeFile(path.join(c.dir, "outbox", "refused.json"), JSON.stringify({ id: "", target: "runner", result: "rejected", message: "Rejected: only one runner deploy every 10 minutes. Try again in 2 minute(s).", from_commit: B, to_commit: B, started: "2026-11-14T16:57:00Z", ended: "2026-11-14T16:57:00Z", backup: "" }));
    let o = await c.selfDeploy.overview();
    expect(o.status?.result).toBe("rejected");
    expect(o.previousRun?.message).toBe("Image built.");
    expect(o.active).toBeNull();
    // Runner refusals get the "press again at" line too: 16:57 + 2 minutes, for the runner kind only.
    expect(o.deployWait).toEqual({ until: "2026-11-14T16:59:00.000Z", target: "runner" });
    // The press is accepted: a request now waits in the inbox. The refusal must not read as its answer.
    await writeFile(path.join(c.dir, "inbox", "request.json"), JSON.stringify({ id: randomUUID(), target: "runner", commit: B }));
    o = await c.selfDeploy.overview();
    expect(o.active).toMatchObject({ phase: "waiting", what: "Build and update runners" });
    expect(o.status?.message).not.toMatch(/Try again in/);
    expect(o.previousRun?.message).toBe("Image built.");
    expect(o.runnerImage).toEqual({ running: null, needed: B });
    expect(o.deployWait).toBeNull(); // a newer accepted request: no "try again" for the old refusal
  });

  it("BOS-1469: a refusal older than the real run (left over from before a restart) is not the newest word", async () => {
    const c = (ctx = await setup());
    await c.available({ deployed: B, tip: B });
    await c.status({ id: randomUUID(), target: "runner", result: "deployed", message: "Image built.", to_commit: B, started: "2026-11-14T17:00:00Z", ended: "2026-11-14T17:05:00Z" });
    await writeFile(path.join(c.dir, "outbox", "refused.json"), JSON.stringify({ id: "", target: "runner", result: "rejected", message: "Rejected: only one runner deploy every 10 minutes. Try again in 2 minute(s).", from_commit: B, to_commit: B, started: "2026-11-14T16:57:00Z", ended: "2026-11-14T16:57:00Z", backup: "" }));
    const o = await c.selfDeploy.overview();
    expect(o.status?.result).toBe("deployed");
    expect(o.previousRun).toBeNull();
    expect(o.deployWait).toBeNull();
  });

  it("BOS-1469: an approval inside the host's 10-minute limit is told so at once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-14T17:00:00Z"));
    const c = (ctx = await setup());
    await c.status({ id: randomUUID(), target: "runner", result: "deployed", message: "Image built.", to_commit: B, started: "2026-11-14T16:55:00Z", ended: "2026-11-14T16:58:00Z" });
    await expect(c.selfDeploy.check({ type: "self_deploy", target: "runner", commit: B, fromCommit: B } as never)).rejects.toThrow(/one runner deploy every 10 minutes/);
    // A different kind of deploy has its own limit.
    await expect(c.selfDeploy.check({ type: "self_deploy", target: "server", commit: B, fromCommit: A } as never)).resolves.not.toThrow();
  });

  it("raises no runner card while the host's 'try again in N minutes' wait is on", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-09T18:30:00Z"));
    const c = (ctx = await setup());
    await c.status({ id: "", result: "rejected", message: "Try again in 5 minute(s).", target: "server", ended: "2026-11-09T18:29:00Z" });
    await c.available({ deployed: B, tip: B });
    const r = await c.req("POST", "/api/self-deploy/update-runners");
    expect(r.statusCode).toBe(200);
    expect(r.json().queued).toBe(true);
    expect(r.json().message).toMatch(/(?:wait|updated until)/i);
    // Once the wait has passed the queued update starts by itself (BOS-1086).
    vi.setSystemTime(new Date("2026-11-09T18:35:00Z"));
    await hostTicks(c, "2026-11-09T18:35:00Z");
    await c.selfDeploy.sync();
    expect(JSON.parse(await readFile(inbox(c), "utf8"))).toMatchObject({ target: "runner", commit: B });
  });

  it("a later pass that sees a newer server version raises the card for the live version, never two", async () => {
    const c = await cardOpenForB();
    // A runner card for B is open; then Boss Man moves to C by a deploy the card path did not see. The card for B is
    // withdrawn as the card for C is raised, so the owner never has two runner cards.
    await c.available({ deployed: C, tip: C });
    await hostTicks(c, "2026-11-09T18:26:00Z");
    await c.selfDeploy.sync();
    const cards = await runnerCards(c);
    expect(cards).toHaveLength(1);
  });

  it("a card raised for the live version withdraws an earlier open card (the BOS-947 replacement + BOS-1010)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-03T01:00:00Z"));
    const c = (ctx = await setup());
    await hostTicks(c, "2026-11-03T01:00:00Z");
    // A runner card for A, from what ran before the server update.
    await c.available({ deployed: A, tip: A });
    await c.selfDeploy.updateRunners(); // the card the press raises; the route then approves it (BOS-2859)
    const [early] = await runnerCards(c);
    expect(target(early!)).toMatchObject({ commit: A });
    // A server update to B is offered: the open runner card stays (BOS-1086), and, once B's trial is over, the fresh card
    // for B is raised by the trial-end path, names the live version and replaces it.
    await c.available({ deployed: A, tip: B, runnerChanged: true, commits: [{ sha: B, subject: "Add rate limiting" }] });
    await hostTicks(c, "2026-11-03T01:00:30Z");
    await c.selfDeploy.sync();
    expect(await runnerCards(c)).toHaveLength(1);
    vi.setSystemTime(new Date("2026-11-03T01:01:00Z"));
    await c.status({ id: "", result: "deployed", message: "Switched in.", from_commit: A, to_commit: B, runner_changed: "true", ended: "2026-11-03T01:01:00Z" });
    await c.available({ deployed: B, tip: B, runnerChanged: true });
    // The host takes its request from the inbox once it has run it, so the next pass sees nothing waiting.
    await rm(inbox(c), { force: true });
    await hostTicks(c, "2026-11-03T01:01:30Z");
    await c.selfDeploy.sync();
    // The trial holds the new runner card until it is over (01:16); the old one stays meanwhile.
    expect(await runnerCards(c)).toHaveLength(1);
    vi.setSystemTime(new Date("2026-11-03T01:20:00Z"));
    // The host rewrites a file, so BOS-414's fingerprint changes and the pass runs; the trial ended at 01:16.
    await hostTicks(c, "2026-11-03T01:20:00Z");
    await rm(path.join(c.dir, "outbox", "status.json"));
    await c.selfDeploy.sync();
    const cards = await runnerCards(c);
    expect(cards).toHaveLength(1);
    expect(target(cards[0]!)).toMatchObject({ commit: B });
    expect(cards[0]!.id).not.toBe(early!.id);
  });

  it("a retry after 'Not now' still leaves exactly one open runner card", async () => {
    const c = await cardOpenForB();
    const [first] = await runnerCards(c);
    expect(await c.selfDeploy.updateRunners()).toEqual({ decisionId: first!.id });
    // An answered card holds the plain key, so the button raises a keyed copy (the retry path): still only one open.
    await c.db.update(decisions).set({ status: "answered", answer: "Not now", dedupeKey: null, answeredAt: new Date() }).where(eq(decisions.id, first!.id));
    const r = (await c.selfDeploy.updateRunners()) as { decisionId?: string };
    expect(r.decisionId).toBeTruthy();
    expect(await runnerCards(c)).toHaveLength(1);
  });

  it("a card the Settings button raises withdraws an earlier open automatic card, leaving one (round 4, Settings path)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-09T18:25:00Z"));
    const c = (ctx = await setup());
    await hostTicks(c, "2026-11-09T18:25:00Z");
    // An automatic card for B is open, and Boss Man has since moved to C: an automatic offer for C can't raise (it is C's
    // trial, or a stale quick moment), so plant the older automatic card directly and let the button raise for C.
    await c.available({ deployed: C, tip: C });
    await c.db.insert(decisions).values({ companyId: (await c.db.select().from(companies))[0]!.id, kind: "approval", question: "Update the runners to bbbbbbbb?", options: ["Update runners", "Not now"], recommendedOption: "Update runners", dedupeKey: `self-deploy:runner:${B}`, context: { type: "self_deploy", target: "runner", commit: B, fromCommit: A }, createdAt: new Date("2026-11-09T17:00:00Z") });
    expect(await runnerCards(c)).toHaveLength(1);
    // The button raises its own card for the live version (C); the earlier automatic card is withdrawn with the plain reason.
    // (The service step; since BOS-2859 the route then approves that card at once.)
    const r = (await c.selfDeploy.updateRunners()) as { decisionId?: string };
    expect(r.decisionId).toBeTruthy();
    const cards = await runnerCards(c);
    expect(cards).toHaveLength(1);
    expect(target(cards[0]!)).toMatchObject({ commit: C });
    expect((await withdrawals(c)).join(" ")).toContain(`Replaced by a newer runner update for ${C.slice(0, 8)}`);
  });

  it("raises the card by itself once the trial ends with nothing pending, and never pushes it to the phone", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-09T18:10:00Z"));
    const c = (ctx = await setup());
    await hostTicks(c, "2026-11-09T18:10:00Z");
    // Phone pushes are set for asks, and the phone is set up.
    await c.notes.setSettings({ ...(await c.notes.getSettings()), pushLevels: ["page", "ask"], ntfy: { url: "https://ntfy.example.ts.net", topic: "bossman", tokenSecretId: null } });
    const pushed: unknown[] = [];
    (c.notes as { push?: unknown }).push = vi.fn(async () => { pushed.push(1); });
    // A server update goes live with runner code changed: the trial runs to 18:25:30.
    await c.available({ runnerChanged: true });
    await c.selfDeploy.sync();
    const [server] = await serverCards(c);
    await c.req("POST", `/api/decisions/${server!.id}/answer`, { answer: "Deploy" });
    await rm(inbox(c));
    await c.status({ id: server!.id, result: "deployed", message: "Switched in.", from_commit: A, to_commit: B, ended: "2026-11-09T18:10:30Z" });
    await c.available({ deployed: B, tip: B, runnerChanged: true });
    await hostTicks(c, "2026-11-09T18:11:00Z");
    await c.selfDeploy.sync();
    // After the trial the card is raised by itself; the sweep records its note and the phone is never pushed it.
    vi.setSystemTime(new Date("2026-11-09T18:25:31Z"));
    await hostTicks(c, "2026-11-09T18:25:31Z");
    await c.selfDeploy.sync();
    const [card] = await runnerCards(c);
    expect(card).toBeTruthy();
    const before = pushed.length;
    await c.notes.syncDecisions();
    expect(pushed.length).toBe(before);
    // It is still in the feed, at level ask, and says it was not sent to the phone.
    const told = (await c.db.select().from(notifications)).find((n) => n.decisionId === card!.id);
    expect(told).toMatchObject({ requested: "ask", pushedAt: null });
  });

  it("a press during a race is never a silent refusal: it says why and when, and the card is closed", async () => {
    const c = await cardOpenForB();
    // A server update's request is already waiting for the host (approved just before the press): the button can't work.
    await writeFile(inbox(c), JSON.stringify({ id: randomUUID(), target: "server", commit: C, requestedAt: new Date().toISOString(), approvedBy: "owner" }));
    const r = await c.req("POST", "/api/self-deploy/update-runners");
    expect(r.statusCode).toBe(200);
    expect(r.json().queued).toBe(true);
    expect(r.json().message).toContain("waiting for the host");
    // The pass leaves the open runner card alone (BOS-1086): closing and re-raising it is what starved the update.
    await hostTicks(c, "2026-11-09T18:26:00Z");
    await c.selfDeploy.sync();
    expect(await runnerCards(c)).toHaveLength(1);
  });

  it("clears leftover duplicate runner cards already open when this ships, keeping the one for the live version", async () => {
    const c = await cardOpenForB();
    const [live] = await runnerCards(c);
    // A second, older duplicate for an earlier version (as a past release could leave beside it): planted directly, since
    // raising a card now always withdraws the others.
    await c.db.insert(decisions).values({ companyId: live!.companyId, kind: "approval", question: "Update the runners to aaaaaaaa?", options: ["Update runners", "Not now"], recommendedOption: "Update runners", dedupeKey: "self-deploy:runner:dup-test", context: { type: "self_deploy", target: "runner", commit: A, fromCommit: A }, createdAt: new Date("2026-11-09T17:00:00Z") });
    expect(await runnerCards(c)).toHaveLength(2);
    await hostTicks(c, "2026-11-09T18:26:00Z");
    await c.selfDeploy.sync();
    // Only the card for the live version (B) is left, and the duplicate was withdrawn with a plain reason.
    const cards = await runnerCards(c);
    expect(cards).toHaveLength(1);
    expect(target(cards[0]!)).toMatchObject({ commit: B });
    expect((await withdrawals(c)).join(" ")).toContain("Replaced by a newer runner update for");
  });
});

describe("runner updates queue instead of being refused (BOS-1086)", () => {
  afterEach(() => vi.useRealTimers());
  const target = (d: { context: unknown }) => d.context as { target: string; commit: string };
  const runnerCards = async (c: Awaited<ReturnType<typeof setup>>) => (await c.open()).filter((d) => target(d).target === "runner");
  const inbox = (c: Awaited<ReturnType<typeof setup>>) => path.join(c.dir, "inbox", "request.json");
  const hostTicks = (c: Awaited<ReturnType<typeof setup>>, at: string) => writeFile(path.join(c.dir, "outbox", "host.json"), JSON.stringify({ version: 1, name: "nas01", writtenAt: at, ownership: [] }));

  it("a newer server update card does not refuse the runner update (the 10 Nov complaint)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-10T17:00:00Z"));
    const c = (ctx = await setup());
    await hostTicks(c, "2026-11-10T17:00:00Z");
    // B runs, the trial is long over, and main has moved on to C: an open server card for C.
    await c.available({ deployed: B, tip: C });
    await c.selfDeploy.sync();
    expect((await c.open()).filter((d) => target(d).target === "server")).toHaveLength(1);
    const r = await c.req("POST", "/api/self-deploy/update-runners");
    expect(r.statusCode).toBe(200);
    // BOS-2859: the press is the approval, so the runner update goes to the host for B at once, beside the server card.
    expect(r.json()).toMatchObject({ approved: true, decisionId: expect.any(String) });
    expect(JSON.parse(await readFile(inbox(c), "utf8"))).toMatchObject({ target: "runner", commit: B });
    await hostTicks(c, "2026-11-10T17:01:00Z");
    await c.selfDeploy.sync();
    expect(await runnerCards(c)).toHaveLength(0);
    expect((await c.open()).filter((d) => target(d).target === "server")).toHaveLength(1);
  });

  it("a press during the trial is kept when something blocks at the trial's end, and the update starts once it clears", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-10T17:00:00Z"));
    const c = (ctx = await setup());
    await hostTicks(c, "2026-11-10T17:00:00Z");
    await c.status({ id: randomUUID(), target: "server", result: "deployed", from_commit: A, to_commit: B, ended: "2026-11-10T17:01:00Z" });
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
    // Pressed inside the trial (ends 17:16): queued with the time, not refused.
    const press = await c.req("POST", "/api/self-deploy/update-runners");
    expect(press.statusCode).toBe(200);
    expect(press.json().queued).toBe(true);
    expect(press.json().message).toContain("Runners will update at");
    // At the trial's end a server request is waiting for the host: the runner update must wait, not vanish.
    vi.setSystemTime(new Date("2026-11-10T17:16:30Z"));
    await writeFile(inbox(c), JSON.stringify({ id: randomUUID(), target: "server", commit: C, requestedAt: new Date().toISOString(), approvedBy: "owner" }));
    await hostTicks(c, "2026-11-10T17:16:30Z");
    await c.selfDeploy.sync();
    // The host took the server request; the runner update goes by itself.
    await rm(inbox(c));
    vi.setSystemTime(new Date("2026-11-10T17:17:30Z"));
    await hostTicks(c, "2026-11-10T17:17:30Z");
    await c.selfDeploy.sync();
    expect(JSON.parse(await readFile(inbox(c), "utf8"))).toMatchObject({ target: "runner", commit: B });
  });
});

// BOS-2701 (26 Nov 13:19): the host removes available.json after every deploy and rewrites it on its next tick. The
// trial banner says "press Build and update runners" in that very minute, and the press was refused with "reading main
// again... try again in a minute". Every stage now queues the press; only a deployer that never reported or is late refuses.
describe("Build and update runners just after a server update is queued, not refused (BOS-2701)", () => {
  afterEach(() => vi.useRealTimers());
  const inbox = (c: Awaited<ReturnType<typeof setup>>) => path.join(c.dir, "inbox", "request.json");
  const hostTicks = (c: Awaited<ReturnType<typeof setup>>, at: string) => writeFile(path.join(c.dir, "outbox", "host.json"), JSON.stringify({ version: 1, name: "nas01", writtenAt: at, ownership: [] }));
  const offerGone = (c: Awaited<ReturnType<typeof setup>>) => rm(path.join(c.dir, "outbox", "available.json"));
  const deployedB = { id: randomUUID(), target: "server", result: "deployed", from_commit: A, to_commit: B, started: "2026-11-26T13:14:00Z", ended: "2026-11-26T13:18:00Z" };

  it("a press within 2 minutes of the deploy, offer file gone and the poller not yet run, is queued for the trial's end and starts by itself", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T13:19:00Z"));
    const c = (ctx = await setup());
    await hostTicks(c, "2026-11-26T13:18:30Z");
    await c.status(deployedB);
    await offerGone(c).catch(() => undefined);
    const press = await c.req("POST", "/api/self-deploy/update-runners");
    expect(press.statusCode).toBe(200);
    expect(press.json()).toMatchObject({ queued: true, startsAt: "2026-11-26T13:33:00.000Z" });
    expect(press.json().message).toContain("Runners will update at");
    expect(JSON.stringify(press.json())).not.toContain("Try again");
    // The poller then reads the deploy (finished() keeps the press) and the host rewrites its offer: still queued.
    vi.setSystemTime(new Date("2026-11-26T13:20:00Z"));
    await c.available({ deployed: B, tip: B, commits: [], checkedAt: "2026-11-26T13:20:00Z" });
    await hostTicks(c, "2026-11-26T13:20:00Z");
    await c.selfDeploy.sync();
    await expect(readFile(inbox(c), "utf8")).rejects.toThrow();
    // After the trial the runner update goes to the host for B, with no card and no second press.
    vi.setSystemTime(new Date("2026-11-26T13:33:30Z"));
    await hostTicks(c, "2026-11-26T13:33:30Z");
    await c.selfDeploy.sync();
    expect(JSON.parse(await readFile(inbox(c), "utf8"))).toMatchObject({ target: "runner", commit: B });
    expect((await c.open()).filter((d) => (d.context as { target: string }).target === "runner")).toHaveLength(0);
  });

  it("a press during the trial, after the poller read the deploy and the offer is still gone, is queued for the trial's end", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T13:18:30Z"));
    const c = (ctx = await setup());
    await hostTicks(c, "2026-11-26T13:18:30Z");
    await c.status(deployedB);
    await c.selfDeploy.sync();
    vi.setSystemTime(new Date("2026-11-26T13:25:00Z"));
    const press = await c.selfDeploy.updateRunners();
    expect(press).toMatchObject({ queued: true, startsAt: "2026-11-26T13:33:00.000Z" });
    expect(press).not.toHaveProperty("error");
  });

  it("a press after the trial with the offer still gone is queued and sent on the next pass", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T13:18:30Z"));
    const c = (ctx = await setup());
    await hostTicks(c, "2026-11-26T13:18:30Z");
    await c.status(deployedB);
    await c.selfDeploy.sync();
    vi.setSystemTime(new Date("2026-11-26T13:40:00Z"));
    await hostTicks(c, "2026-11-26T13:39:30Z");
    const press = await c.selfDeploy.updateRunners();
    expect(press).toMatchObject({ queued: true, startsAt: null, message: expect.stringContaining("starts by itself within a minute or two") });
    vi.setSystemTime(new Date("2026-11-26T13:40:30Z"));
    await hostTicks(c, "2026-11-26T13:40:30Z");
    await c.selfDeploy.sync();
    expect(JSON.parse(await readFile(inbox(c), "utf8"))).toMatchObject({ target: "runner", commit: B });
  });

  it("is still refused, with what to check, when the deployer is late", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T14:00:00Z"));
    const c = (ctx = await setup());
    await hostTicks(c, "2026-11-26T13:18:30Z");
    await c.status(deployedB);
    expect(await c.selfDeploy.updateRunners()).toMatchObject({ error: expect.stringContaining("Check that its cron job is running.") });
  });
});

describe("a queued runner update, its cancel and the deploys behind it (BOS-1086)", () => {
  afterEach(() => vi.useRealTimers());
  const inbox = (c: Awaited<ReturnType<typeof setup>>) => path.join(c.dir, "inbox", "request.json");
  const hostTicks = (c: Awaited<ReturnType<typeof setup>>, at: string) => writeFile(path.join(c.dir, "outbox", "host.json"), JSON.stringify({ version: 1, name: "nas01", writtenAt: at, ownership: [] }));
  /** B went live at 17:01 (trial to 17:16) and the owner pressed Build and update runners at once. */
  async function queuedInTrial() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-10T17:00:00Z"));
    const c = (ctx = await setup());
    await hostTicks(c, "2026-11-10T17:00:00Z");
    await c.status({ id: randomUUID(), target: "server", result: "deployed", from_commit: A, to_commit: B, ended: "2026-11-10T17:01:00Z" });
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
    const press = await c.req("POST", "/api/self-deploy/update-runners");
    expect(press.json().queued).toBe(true);
    return c;
  }

  it("cancels the queued update when the server update is switched back, and says why", async () => {
    const c = await queuedInTrial();
    vi.setSystemTime(new Date("2026-11-10T17:05:00Z"));
    await c.status({ id: randomUUID(), target: "server", result: "rolled_back", message: "Switched back.", from_commit: B, to_commit: A, ended: "2026-11-10T17:05:00Z" });
    await c.available({ deployed: A, tip: B });
    await hostTicks(c, "2026-11-10T17:05:00Z");
    await c.selfDeploy.sync();
    const o = await c.selfDeploy.overview();
    expect(o.runnerQueue).toBeNull();
    expect(o.queueCancelled?.why).toContain("switched back");
    // Long after the old trial would have ended nothing is sent: the runners never update to a rolled-back version.
    vi.setSystemTime(new Date("2026-11-10T17:30:00Z"));
    await hostTicks(c, "2026-11-10T17:30:00Z");
    await c.selfDeploy.sync();
    await expect(readFile(inbox(c), "utf8")).rejects.toThrow();
  });

  it("lets the owner cancel the queued update", async () => {
    const c = await queuedInTrial();
    expect((await c.selfDeploy.overview()).runnerQueue).toMatchObject({ startsAt: expect.any(String) });
    expect((await c.req("POST", "/api/self-deploy/cancel-runner-queue")).json().cancelled).toBe(true);
    expect((await c.selfDeploy.overview()).runnerQueue).toBeNull();
    vi.setSystemTime(new Date("2026-11-10T17:30:00Z"));
    await hostTicks(c, "2026-11-10T17:30:00Z");
    await c.selfDeploy.sync();
    await expect(readFile(inbox(c), "utf8")).rejects.toThrow();
  });

  it("holds a deploy approved while the runner update is queued, then sends it once the runner update has run", async () => {
    const c = await queuedInTrial();
    // Main moves on to C; the owner approves the deploy inside the trial.
    await c.available({ deployed: B, tip: C, commits: [{ sha: C, subject: "Tidy" }] });
    await hostTicks(c, "2026-11-10T17:02:00Z");
    await c.selfDeploy.sync();
    const [server] = (await c.open()).filter((d) => (d.context as { target: string }).target === "server");
    expect((await c.req("POST", `/api/decisions/${server!.id}/answer`, { answer: "Deploy" })).statusCode).toBe(200);
    // It must not reach the host (it would restart the trial clock in front of the runner update).
    await expect(readFile(inbox(c), "utf8")).rejects.toThrow();
    expect((await c.selfDeploy.overview()).heldDeploy).toMatchObject({ id: server!.id, commit: C });
    // The trial ends: the runner update goes first.
    vi.setSystemTime(new Date("2026-11-10T17:16:30Z"));
    await hostTicks(c, "2026-11-10T17:16:30Z");
    await c.selfDeploy.sync();
    expect(JSON.parse(await readFile(inbox(c), "utf8"))).toMatchObject({ target: "runner" });
    // The host takes it and builds; the deploy still waits.
    await rm(inbox(c));
    await c.status({ id: randomUUID(), target: "runner", result: "running", message: "Building…", to_commit: B, started: "2026-11-10T17:17:00Z", ended: "" });
    await hostTicks(c, "2026-11-10T17:17:00Z");
    await c.selfDeploy.sync();
    await expect(readFile(inbox(c), "utf8")).rejects.toThrow();
    // The image is built (the drain takes over from here): the deploy goes by itself.
    await c.status({ id: randomUUID(), target: "runner", result: "deployed", message: "New runner image ready.", to_commit: B, started: "2026-11-10T17:17:00Z", ended: "2026-11-10T17:20:00Z" });
    await hostTicks(c, "2026-11-10T17:20:30Z");
    await c.selfDeploy.sync();
    expect(JSON.parse(await readFile(inbox(c), "utf8"))).toMatchObject({ id: server!.id, target: "server", commit: C });
    expect((await c.selfDeploy.overview()).heldDeploy).toBeNull();
  });

  it("R59 (BOS-2571): a newer approval overwriting the held deploy writes 'replaced' on the held card, and its row never reads Waiting", async () => {
    const c = await queuedInTrial();
    const D = "d".repeat(40);
    await c.available({ deployed: B, tip: C, commits: [{ sha: C, subject: "Tidy" }] });
    await hostTicks(c, "2026-11-10T17:02:00Z");
    await c.selfDeploy.sync();
    const serverCards = async () => (await c.open()).filter((d) => (d.context as { target: string }).target === "server");
    const [first] = await serverCards();
    expect((await c.req("POST", `/api/decisions/${first!.id}/answer`, { answer: "Deploy" })).statusCode).toBe(200);
    expect((await c.selfDeploy.overview()).heldDeploy).toMatchObject({ id: first!.id });
    // A newer approval for a later commit reaches send() while the first is still held (the card route refuses a second
    // answer while one waits, so this is the service path itself), and overwrites the held record.
    const [co] = await c.db.select().from(companies);
    const [second] = await c.db
      .insert(decisions)
      .values({ companyId: co!.id, kind: "question", tier: "owner", question: "newer", options: ["Deploy"], recommendedOption: "Deploy", status: "answered", answeredAt: new Date("2026-11-10T17:03:00Z"), context: { type: "self_deploy", target: "server", commit: D, changes: [] } as never })
      .returning();
    await c.selfDeploy.send({ target: "server", commit: D }, second!.id);
    expect((await c.selfDeploy.overview()).heldDeploy).toMatchObject({ id: second!.id, commit: D });
    const [row] = await c.db.select().from(decisions).where(eq(decisions.id, first!.id));
    expect((row!.context as { result?: unknown }).result).toMatchObject({ result: "replaced", by: second!.id });
    const rows = (await c.req("GET", "/api/self-deploy/history?limit=10")).json() as { id: string; result: string | null }[];
    expect(rows.find((r) => r.id === first!.id)!.result).toBe("replaced");
    expect(rows.find((r) => r.id === second!.id)!.result).toBeNull(); // the held id is the live record naming it
  });

  it("BOS-3078: an approved by-hand update whose to-do is open reads by_hand; once the to-do closes it reads unknown", async () => {
    const c = await queuedInTrial();
    const D = "d".repeat(40);
    const [co] = await c.db.select().from(companies);
    const [card] = await c.db
      .insert(decisions)
      .values({ companyId: co!.id, kind: "question", tier: "owner", question: "by hand", options: ["Approve"], recommendedOption: "Approve", status: "answered", answeredAt: new Date("2026-11-10T17:03:00Z"), context: { type: "self_deploy", target: "server", commit: D, changes: [], infra: true } as never })
      .returning();
    const [todo] = await c.db
      .insert(decisions)
      .values({ companyId: co!.id, kind: "question", tier: "owner", question: "apply by hand", options: ["Done"], recommendedOption: "Done", status: "open", context: { type: "owner_todo", ofDecisionId: card!.id, steps: ["x"], target: "server", commit: D } as never })
      .returning();
    const read = async () => ((await c.req("GET", "/api/self-deploy/history?limit=10")).json() as { id: string; result: string | null }[]).find((r) => r.id === card!.id)!.result;
    expect(await read()).toBe("by_hand");
    await c.db.update(decisions).set({ status: "answered" }).where(eq(decisions.id, todo!.id));
    expect(await read()).toBe("unknown");
    // The server now runs that commit: the row is a finished update.
    await c.available({ deployed: D, tip: D, commits: [] });
    expect(await read()).toBe("deployed");
  });
});

describe("one rule decides the runner update on the Deploy card (BOS-3720)", () => {
  // Seed Boss Man's own view of the runners (image built from A, live at A, merges A then B with the given runner
  // touches) so the unified answer can answer for the deploy target B without any host runnerChanged flag.
  async function withRunner(c: Awaited<ReturnType<typeof setup>>, touchesB: boolean | null) {
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Before the image", number: 3701, mergeCommit: A, mergedAt: new Date("2026-11-02T10:00:00Z"), touchesRunner: false });
    await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "The change being deployed", number: 3702, mergeCommit: B, mergedAt: new Date("2026-11-02T11:00:00Z"), touchesRunner: touchesB });
    await c.db.insert(runners).values({ companyId: co!.id, tokenHash: "x", imageCommit: A });
    await c.db.insert(settings).values({ key: `live_release:${co!.id}`, value: { old: A, new: A } });
  }

  it("offers and recommends the combined answer when the rule says a runner update is needed, even if the host said no", async () => {
    const c = (ctx = await setup());
    await withRunner(c, true);
    await c.available({ deployed: A, tip: B, runnerChanged: false });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect(d!.options).toEqual(["Deploy, then update runners after the trial", "Deploy", "Leave it for now"]);
    expect(d!.recommendedOption).toBe("Deploy, then update runners after the trial");
    expect(d!.question).toContain('Choose "Deploy, then update runners after the trial"');
    expect((d!.context as { runnerChanged?: boolean }).runnerChanged).toBe(true);
    expect((d!.context as { update?: { needsRunnerUpdate?: boolean } }).update?.needsRunnerUpdate).toBe(true);
  });

  it("says plainly that the runners don't need updating when the rule says no, even if the host said yes", async () => {
    const c = (ctx = await setup());
    await withRunner(c, false);
    await c.available({ deployed: A, tip: B, runnerChanged: true });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect(d!.options).toEqual(["Deploy", "Leave it for now"]);
    expect(d!.recommendedOption).toBe("Deploy");
    expect(d!.question).toContain("Runners don't need updating for this one.");
    expect(d!.question).not.toContain("After this,");
    expect((d!.context as { runnerChanged?: boolean }).runnerChanged).toBeUndefined();
  });

  it("offers and recommends the combined answer when the rule can't tell (never a silent plain Deploy)", async () => {
    const c = (ctx = await setup());
    // A runner whose image never said its commit: the answer is "can't tell", so the combined answer is offered.
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.insert(runners).values({ companyId: co!.id, tokenHash: "x", imageCommit: null });
    await c.available({ deployed: A, tip: B, runnerChanged: false });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect(d!.options).toEqual(["Deploy, then update runners after the trial", "Deploy", "Leave it for now"]);
    expect(d!.recommendedOption).toBe("Deploy, then update runners after the trial");
  });

  // Rod and Dougal (BOS-3720): the Updates panel's sentence reads overview().runnerUpdate. With a pending deploy it must be
  // the answer for the version the Deploy card is about (the offered tip), not for what runs now, or the panel and the card
  // disagree. Both directions: needed -> card offers the combined answer and the panel says needed; not needed -> card says
  // plainly and the panel says so too.
  it("the Updates panel's runner answer agrees with the Deploy card while a deploy is pending (needed)", async () => {
    const c = (ctx = await setup());
    await withRunner(c, true);
    await c.available({ deployed: A, tip: B, runnerChanged: false });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    const o = await c.selfDeploy.overview();
    expect(d!.options).toEqual(["Deploy, then update runners after the trial", "Deploy", "Leave it for now"]);
    expect(o.runnerUpdate).toMatchObject({ state: "needed" });
    expect(o.runnerUpdate!.words).toContain("will run"); // for a pending version, not "runs"
  });

  it("the Updates panel's runner answer agrees with the Deploy card while a deploy is pending (not needed)", async () => {
    const c = (ctx = await setup());
    await withRunner(c, false);
    await c.available({ deployed: A, tip: B, runnerChanged: true });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    const o = await c.selfDeploy.overview();
    expect(d!.options).toEqual(["Deploy", "Leave it for now"]);
    expect(d!.question).toContain("Runners don't need updating for this one.");
    expect(o.runnerUpdate).toMatchObject({ state: "not_needed" });
  });

  it("once nothing is pending, the panel answers for what runs (the live commit)", async () => {
    const before = process.env.BOSSMAN_COMMIT;
    process.env.BOSSMAN_COMMIT = B;
    try {
      const c = (ctx = await setup());
      await withRunner(c, true);
      // The release log records B as live now, so the panel's answer is for what runs.
      const [co] = await c.db.select().from(companies).limit(1);
      await c.db.update(settings).set({ value: { old: A, new: B } }).where(eq(settings.key, `live_release:${co!.id}`));
      await c.available({ deployed: B, tip: B, runnerChanged: false });
      const o = await c.selfDeploy.overview();
      expect(o.runnerUpdate).toMatchObject({ state: "needed" });
      expect(o.runnerUpdate!.words).toContain("the server runs");
      expect(o.runnerUpdate!.words).not.toContain("will run");
    } finally {
      if (before === undefined) delete process.env.BOSSMAN_COMMIT;
      else process.env.BOSSMAN_COMMIT = before;
    }
  });
});

describe("the combined button: deploy, then update runners after the trial (BOS-1086)", () => {
  afterEach(() => vi.useRealTimers());
  const inbox = (c: Awaited<ReturnType<typeof setup>>) => path.join(c.dir, "inbox", "request.json");
  const hostTicks = (c: Awaited<ReturnType<typeof setup>>, at: string) => writeFile(path.join(c.dir, "outbox", "host.json"), JSON.stringify({ version: 1, name: "nas01", writtenAt: at, ownership: [] }));
  async function approved() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-10T17:00:00Z"));
    const c = (ctx = await setup());
    await hostTicks(c, "2026-11-10T17:00:00Z");
    await c.available({ runnerChanged: true });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect(d!.options).toEqual(["Deploy, then update runners after the trial", "Deploy", "Leave it for now"]);
    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy, then update runners after the trial" })).statusCode).toBe(200);
    expect(JSON.parse(await readFile(inbox(c), "utf8"))).toMatchObject({ target: "server", commit: B });
    await rm(inbox(c));
    return { c, d: d! };
  }

  it("queues the runner update when the deploy lands, and starts it by itself when the trial ends", async () => {
    const { c, d } = await approved();
    await c.status({ id: d.id, target: "server", result: "deployed", from_commit: A, to_commit: B, ended: "2026-11-10T17:01:00Z", runner_changed: "true" });
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
    expect((await c.selfDeploy.overview()).runnerQueue).toMatchObject({ startsAt: expect.any(String) });
    await expect(readFile(inbox(c), "utf8")).rejects.toThrow();
    // BOS-3720: a runner update queued from the Deploy card raises no separate "Update the runners" card for that version.
    const runnerOpen = async () => (await c.open()).filter((x) => (x.context as { target?: string }).target === "runner");
    expect(await runnerOpen()).toHaveLength(0);
    vi.setSystemTime(new Date("2026-11-10T17:16:30Z"));
    await hostTicks(c, "2026-11-10T17:16:30Z");
    await c.selfDeploy.sync();
    expect(JSON.parse(await readFile(inbox(c), "utf8"))).toMatchObject({ target: "runner", commit: B });
    expect(await runnerOpen()).toHaveLength(0);
  });

  // BOS-5101: the host says "nothing new" because the approved commit is already live (inside a newer C). The owner's
  // "update runners after the trial" must still run: queue the owner's press for the live commit with no trial to wait for.
  it("nothing_new when the approved commit is already live still queues and sends the runner update the owner chose", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    vi.setSystemTime(new Date(t0));
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies).limit(1);
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    await c.db.insert(tickets).values([
      { companyId: co!.id, projectId: p!.id, title: "Approved", number: 4001, mergeCommit: B, mergedAt: new Date(t0 - 120_000), touchesRunner: true },
      { companyId: co!.id, projectId: p!.id, title: "Later", number: 4002, mergeCommit: C, mergedAt: new Date(t0 - 60_000), touchesRunner: true },
    ]);
    await hostTicks(c, new Date(t0).toISOString());
    await c.available({ deployed: A, tip: B, runnerChanged: true });
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy, then update runners after the trial" })).statusCode).toBe(200);
    await rm(inbox(c), { force: true });
    // The live server is already C, which contains the approved B: the host reports nothing new and starts no trial.
    await c.available({ deployed: C, tip: C });
    await c.status({ id: d!.id, target: "server", result: "nothing_new", message: "Nothing new: cccccccc is already deployed.", from_commit: C, to_commit: C, started: new Date(t0 + 20_000).toISOString(), ended: new Date(t0 + 20_000).toISOString() });
    await hostTicks(c, new Date(t0 + 30_000).toISOString());
    vi.setSystemTime(new Date(t0 + 30_000));
    await c.selfDeploy.sync();
    expect(JSON.parse(await readFile(inbox(c), "utf8"))).toMatchObject({ target: "runner", commit: C });
  });

  // BOS-4751: the deploy card's "then update runners" queued a runner update that could not start because a merged
  // scripts/update-runner.sh change was newer than the live server commit. Work must not be held for it and the owner
  // must be told once, with the same reason the Updates panel shows.
  it("with a merged update-runner.sh change newer than the live server: no wrap-up hold, and one plain notice with the ticket the panel names", async () => {
    const { c, d } = await approved();
    const [co] = await c.db.select().from(companies);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Earlier merge", number: 1700, mergeCommit: B, mergedAt: new Date("2026-11-10T16:50:00Z") });
    await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Fix update-runner.sh", number: 1701, mergeCommit: C, mergedAt: new Date("2026-11-10T16:55:00Z"), touchesRunnerUpdate: true });
    await c.db.insert(settings).values({ key: `live_release:${co!.id}`, value: { old: B, new: B } }).onConflictDoUpdate({ target: settings.key, set: { value: { old: B, new: B } } });
    await c.status({ id: d.id, target: "server", result: "deployed", from_commit: A, to_commit: B, ended: "2026-11-10T17:01:00Z", runner_changed: "true" });
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
    const q = (await c.selfDeploy.overview()).runnerQueue!;
    expect(q.blocked).toContain("BOS-1701 to go live");
    expect(q.why).toBe(q.blocked);
    const notices = async () => (await c.db.select().from(notifications)).filter((n) => n.title === "Runner update is waiting");
    expect(await notices()).toHaveLength(1);
    const body = (await notices())[0]!.body;
    expect(body).toContain("BOS-1701 to go live");
    expect(body).toContain("You don't need to do anything for the runner update");
    expect(body).toContain("you may be asked to approve it");
    await c.maintenance.step();
    expect((await c.req("GET", "/api/maintenance")).json()).toMatchObject({ on: false });
    vi.setSystemTime(new Date("2026-11-10T17:17:00Z"));
    await hostTicks(c, "2026-11-10T17:17:00Z");
    await c.selfDeploy.sync();
    expect(await notices()).toHaveLength(1);
  });

  // BOS-4751: approving the server update that brings the runner-update fix live (C) must not deadlock behind the queued
  // runner update that is waiting for that very server update. It is sent, not parked in HELD_SERVER; once C is live
  // the queued press carries over to C and starts by itself after C's trial.
  it("approving the server update that brings the fix live is sent, not held behind the blocked queued runner update, and the runner update starts by itself after the new trial", async () => {
    const { c, d } = await approved();
    // B goes live and the owner's runner update is queued for the end of its trial.
    await c.status({ id: d.id, target: "server", result: "deployed", from_commit: A, to_commit: B, ended: "2026-11-10T17:01:00Z", runner_changed: "true" });
    await c.available({ deployed: B, tip: B });
    await c.selfDeploy.sync();
    expect((await c.selfDeploy.overview()).runnerQueue).toMatchObject({ pressedAt: expect.any(String) });
    // A merged fix to scripts/update-runner.sh (C) is newer than what runs (B), so the queued update is blocked until C is live.
    vi.setSystemTime(new Date("2026-11-10T17:02:00Z"));
    await hostTicks(c, "2026-11-10T17:02:00Z");
    const [co] = await c.db.select().from(companies);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Earlier merge", number: 1700, mergeCommit: B, mergedAt: new Date("2026-11-10T16:50:00Z") });
    await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Fix update-runner.sh", number: 1701, mergeCommit: C, mergedAt: new Date("2026-11-10T17:01:30Z"), touchesRunnerUpdate: true });
    await c.db.insert(settings).values({ key: `live_release:${co!.id}`, value: { old: B, new: B } }).onConflictDoUpdate({ target: settings.key, set: { value: { old: B, new: B } } });
    expect((await c.selfDeploy.overview()).runnerQueue!.blocked).toContain("BOS-1701 to go live");
    // The trial ends; main moves to C and the owner approves the server update that brings the fix live.
    vi.setSystemTime(new Date("2026-11-10T17:17:00Z"));
    await hostTicks(c, "2026-11-10T17:17:00Z");
    await c.available({ deployed: B, tip: C, commits: [{ sha: C, subject: "Fix update-runner.sh" }] });
    await c.db.delete(settings).where(eq(settings.key, "deploy_wait")); // the trial is over and the wait has ended
    await c.selfDeploy.sync();
    const [server] = (await c.open()).filter((x) => (x.context as { target?: string }).target === "server");
    const answer = await c.req("POST", `/api/decisions/${server!.id}/answer`, { answer: "Deploy" });
    expect(answer.statusCode, answer.body).toBe(200);
    // Sent to the host, not parked in HELD_SERVER: holding it behind the runner update would deadlock both.
    expect(JSON.parse(await readFile(inbox(c), "utf8"))).toMatchObject({ id: server!.id, target: "server", commit: C });
    expect((await c.selfDeploy.overview()).heldDeploy).toBeNull();
    await rm(inbox(c));
    // C goes live with the fix; the runner update carries over to C and starts after its trial.
    await c.status({ id: server!.id, target: "server", result: "deployed", from_commit: B, to_commit: C, ended: "2026-11-10T17:20:00Z", runner_changed: "false" });
    await c.available({ deployed: C, tip: C });
    await c.db.update(settings).set({ value: { old: B, new: C } }).where(eq(settings.key, `live_release:${co!.id}`));
    await c.selfDeploy.sync();
    const queued = (await c.selfDeploy.overview()).runnerQueue!;
    expect(queued).toMatchObject({ startsAt: "2026-11-10T17:35:00.000Z" });
    expect(queued.blocked).toBeNull();
    await expect(readFile(inbox(c), "utf8")).rejects.toThrow();
    vi.setSystemTime(new Date("2026-11-10T17:35:30Z"));
    await hostTicks(c, "2026-11-10T17:35:30Z");
    await c.selfDeploy.sync();
    expect(JSON.parse(await readFile(inbox(c), "utf8"))).toMatchObject({ target: "runner", commit: C });
  });

  it("is cancelled, with the reason, when the deploy is switched back", async () => {
    const { c, d } = await approved();
    await c.status({ id: d.id, target: "server", result: "rolled_back", message: "Switched back.", from_commit: B, to_commit: A, ended: "2026-11-10T17:02:00Z" });
    await c.available({ deployed: A, tip: B });
    await c.selfDeploy.sync();
    const o = await c.selfDeploy.overview();
    expect(o.runnerQueue).toBeNull();
    expect(o.queueCancelled?.why).toContain("switched back");
    vi.setSystemTime(new Date("2026-11-10T17:40:00Z"));
    await hostTicks(c, "2026-11-10T17:40:00Z");
    await c.selfDeploy.sync();
    await expect(readFile(inbox(c), "utf8")).rejects.toThrow();
  });
});

// BOS-2901: a hand update whose first commits need no hands gets a phone Deploy card for those, and a hand card for the rest.
describe("phone card before a hand card (BOS-2901)", () => {
  const D = "d".repeat(40);
  const E = "e".repeat(40);
  it("raises a phone card for phoneTip with the urgent heading, and a hand card after it, side by side", async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const [fix] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Sweep fix", number: 2871, fixesLive: "the sweep stops" }).returning();
    const [later] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Compose change", number: 2803 }).returning();
    // Newest first: the tip C (a hand change), then phoneTip B (the fix), then an older safe commit D.
    const commits = [{ sha: C, subject: `Merge "Compose change" (${later!.id})` }, { sha: B, subject: `Merge "Sweep fix" (${fix!.id})` }, { sha: D, subject: "Tidy" }];
    await c.available({ tip: C, commits, paths: ["docker-compose.images.yml", "apps/server/src/x.ts"], infraPaths: ["docker-compose.images.yml"], phoneTip: B, phonePaths: ["apps/server/src/x.ts"], phoneRunnerChanged: false });
    await c.selfDeploy.sync();
    const cards = await c.open();
    expect(cards).toHaveLength(2);
    const phone = cards.find((d) => (d.context as { commit: string }).commit === B)!;
    const hand = cards.find((d) => (d.context as { commit: string }).commit === C)!;
    const pc = phone.context as { infra?: boolean; urgent?: { heading: string }; update: { total: number; files: number; changes: Array<{ ref: string }> } };
    expect(pc.infra).toBeUndefined();
    expect(phone.options).toContain("Deploy");
    expect(pc.urgent?.heading).toContain("BOS-2871");
    expect(pc.update.total).toBe(2);
    expect(pc.update.files).toBe(1);
    expect(pc.update.changes.map((x) => x.ref)).toEqual(["BOS-2871"]);
    const hc = hand.context as { infra?: boolean; afterPhone?: string; urgent?: unknown; update: { total: number } };
    expect(hc.infra).toBe(true);
    expect(hc.afterPhone).toBe(B);
    expect(hc.urgent).toBeUndefined();
    expect(hc.update.total).toBe(1);
    expect(hand.question).toContain("after the phone update");
    // A second pass changes nothing: both stay open.
    await c.selfDeploy.sync();
    expect((await c.open()).map((d) => d.id).sort()).toEqual([phone.id, hand.id].sort());
    // Main moves on by another hand change: the phone card stays, the hand card is replaced by one for the new tip.
    await c.available({ tip: E, commits: [{ sha: E, subject: "More compose" }, ...commits], paths: ["docker-compose.images.yml", "apps/server/src/x.ts"], infraPaths: ["docker-compose.images.yml"], phoneTip: B, phonePaths: ["apps/server/src/x.ts"] });
    await c.selfDeploy.sync();
    const after = await c.open();
    expect(after.map((d) => (d.context as { commit: string }).commit).sort()).toEqual([B, E].sort());
    expect(after.find((d) => (d.context as { commit: string }).commit === B)!.id).toBe(phone.id);
  });

  it("raises the one card as before without phoneTip, and ignores a phoneTip that is not listed, is the tip or is live", async () => {
    const c = (ctx = await setup());
    const base = { tip: C, commits: [{ sha: C, subject: "Compose" }, { sha: B, subject: "Safe" }], paths: ["docker-compose.images.yml"], infraPaths: ["docker-compose.images.yml"] };
    for (const phoneTip of [undefined, D, C, A]) {
      await c.available({ ...base, ...(phoneTip ? { phoneTip, phonePaths: [] } : {}) });
      await c.selfDeploy.sync();
      const cards = await c.open();
      expect(cards).toHaveLength(1);
      expect(cards[0]!.context).toMatchObject({ commit: C });
      expect((cards[0]!.context as { afterPhone?: string }).afterPhone).toBeUndefined();
    }
  });

  // BOS-3645 (plain-words sweep E4, E5): what the owner reads when staging or the updater is off names no setting, file or guide path.
  describe("owner-facing refusals in plain words (BOS-3645)", () => {
    const INTERNAL = /STAGING_DIR|host\.conf|docs\/|BOSSMAN_DEPLOYER_DIR|Self-deploy|scripts\//;

    it("Deploy to staging with staging off says so in a sentence that points to the staging guide", async () => {
      const c = (ctx = await setup());
      const res = await c.req("POST", "/api/self-deploy/deploy-staging");
      expect(res.statusCode).toBe(409);
      const message = (res.json() as { message: string }).message;
      expect(message).toBe("Staging isn't set up on this host yet. The staging guide has the one-time steps.");
      expect(message).not.toMatch(INTERNAL);
    });

    it("approving an update on an install with no updater answers without a setting name or the word Self-deploy", async () => {
      const c = (ctx = await setup({ deployer: false }));
      const approve = c.selfDeploy.check({ type: "self_deploy", target: "server", commit: B, fromCommit: A } as never);
      await expect(approve).rejects.toThrow("Updates from this page aren't set up on this install. The install guide has the steps.");
      await approve.catch((e: Error) => expect(e.message).not.toMatch(INTERNAL));
      const pressed = await c.selfDeploy.deployLatest();
      expect(pressed).toEqual({ error: "Updates from this page aren't set up on this install. The install guide has the steps." });
      const restart = await c.selfDeploy.restartServer();
      expect(JSON.stringify(restart)).not.toMatch(INTERNAL);
    });

    it("no owner-facing string in self-deploy.ts says 'Self-deploy is not set up' or names the staging setting", async () => {
      const source = await readFile(path.join(import.meta.dirname, "../src/services/self-deploy.ts"), "utf8");
      expect(source).not.toContain("Self-deploy is not set up");
      expect(source).not.toContain("staging lane is off");
      expect(source).not.toContain("in its standby window");
    });
  });

  // BOS-3980: update card, update notices and failed-update diagnosis ticket in plain owner words.
  describe("plain words on update cards, notices and diagnosis tickets (BOS-3980)", () => {
    it("gives every stored deploy result a plain diagnosis ticket title with no underscore or commit code", () => {
      for (const target of ["server", "runner"] as const) {
        for (const result of DEPLOY_STATUS_RESULTS) {
          const title = diagnosisTitle(target, result);
          expect(title).toMatch(/^Find out why the (server|runner) update /);
          expect(title).not.toContain("_");
          expect(title).not.toContain("rolled_back");
          expect(title).not.toContain("nothing_new");
          expect(title).not.toMatch(/[0-9a-f]{7,}/i);
        }
      }
      expect(diagnosisTitle("server", "rolled_back")).toBe("Find out why the server update was switched back");
      expect(diagnosisTitle("server", "partial")).toBe("Find out why the server update only half finished");
      expect(diagnosisTitle("server", "failed")).toBe("Find out why the server update failed");
      expect(diagnosisTitle("runner", "rolled_back")).toBe("Find out why the runner update was switched back");
    });

    it("opens the failed-update ticket with a plain owner paragraph first and puts agent details below 'For the agent:'", async () => {
      const c = (ctx = await setup());
      const [co] = await c.db.select().from(companies).limit(1);
      const p = (await c.req("POST", `/api/companies/${co!.id}/projects`, { name: "Development" })).json() as { id: string };
      await c.db.update(projects).set({ repoUrl: "https://example.com/boss-man.git" }).where(eq(projects.id, p.id));
      await c.status({ id: randomUUID(), target: "server", result: "rolled_back", message: "Health check timed out; switched back.", from_commit: A, to_commit: B, started: "2026-12-08T00:38:24.506Z", ended: "2026-12-08T00:39:10.000Z" });
      await c.available({ deployed: A, tip: B });
      await c.selfDeploy.sync();
      const [t] = await c.db.select().from(tickets);
      expect(t!.title).toBe("Find out why the server update was switched back");
      expect(t!.title).not.toContain("rolled_back");
      expect(t!.title).not.toContain(B.slice(0, 8));
      const parts = t!.body!.split("\n\nFor the agent:\n");
      expect(parts).toHaveLength(2);
      const [ownerPara, agentPart] = parts as [string, string];
      // Plain owner paragraph: what happened, usual date format, what Boss Man did, nothing needed.
      expect(ownerPara).toContain("The server update was switched back on 8 Dec, 00:39 UTC.");
      expect(ownerPara).toContain("Boss Man opened this ticket by itself");
      expect(ownerPara).toContain("holding the next server update card");
      expect(ownerPara).toContain("Nothing is needed from you right now.");
      // No internal names, tool names, commit ids or ISO timestamps above "For the agent:".
      expect(ownerPara).not.toMatch(/rolled_back|server_status|release_hold|retry_safe|do_not_retry|ownerText/);
      expect(ownerPara).not.toMatch(/[0-9a-f]{8,}/i);
      expect(ownerPara).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
      // Agent diagnostics remain intact below "For the agent:".
      expect(agentPart).toContain(`(result "rolled_back")`);
      expect(agentPart).toContain(A);
      expect(agentPart).toContain(B);
      expect(agentPart).toContain("2026-12-08T00:38:24.506Z");
      expect(agentPart).toContain("server_status");
      expect(agentPart).toContain("release_hold");
      expect(agentPart).toContain("retry_safe or do_not_retry");
    });

    it("words update card headlines as plain sentences with no commit code or '->', and shows a short code at most once", async () => {
      const c = (ctx = await setup());
      // 1. One-click server card with 2 changes ready
      await c.available({
        commits: [{ sha: B, subject: "First fix" }, { sha: C, subject: "Second fix" }],
        paths: ["apps/server/src/a.ts", "apps/server/src/b.ts"],
        runnerChanged: true,
      });
      await c.selfDeploy.sync();
      const [oneClick] = await c.open();
      const oneClickHead = oneClick!.question.split("\n\n")[0]!;
      expect(oneClickHead).toContain("Update Boss Man now? 2 changes are ready.");
      expect(oneClickHead).not.toContain("->");
      expect(oneClickHead).not.toMatch(/[0-9a-f]{7,}/i);
      expect(oneClick!.question.match(new RegExp(B.slice(0, 8), "gi")) ?? []).toHaveLength(0);
      expect(oneClick!.question).toContain("merge checks keep running the old code");
      expect(oneClick!.question).not.toMatch(/merge gate/i);

      // 2. Hand-apply server card
      await c.db.delete(decisions);
      await c.available({ infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml", "apps/runner/Dockerfile"], runnerChanged: true });
      await c.selfDeploy.sync();
      const [hand] = await c.open();
      const handHead = hand!.question.split("\n\n")[0]!;
      expect(handHead).toBe("Apply this update on the machine that runs Boss Man?");
      expect(handHead).not.toContain("->");
      expect(handHead).not.toMatch(/[0-9a-f]{7,}/i);
      expect(hand!.question.match(new RegExp(B.slice(0, 8), "gi")) ?? []).toHaveLength(1);

      // 3. Runner update card
      await c.db.delete(decisions);
      await c.available({ deployed: B, tip: B });
      await c.selfDeploy.updateRunners();
      const [runner] = await c.open();
      const runnerHead = runner!.question.split("\n\n")[0]!;
      expect(runnerHead).toBe("Update the runners now?");
      expect(runnerHead).not.toContain("->");
      expect(runnerHead).not.toMatch(/[0-9a-f]{7,}/i);
      expect(runner!.question.match(new RegExp(B.slice(0, 8), "gi")) ?? []).toHaveLength(1);
    });

    it("names updates in plain words on Update failed, Boss Man updated and already-live notices", async () => {
      const base = { id: "", target: "server" as const, message: "x", from_commit: A, to_commit: B, started: "2026-12-08T00:38:00Z", ended: "2026-12-08T00:39:00Z", backup: "" };
      const failed = updateNoticeTitle({ ...base, result: "failed" });
      expect(failed).toBe(`Update failed: server update from 8 Dec, 00:39 UTC (${B.slice(0, 8)})`);
      expect(failed).not.toBe(`Update failed: ${B.slice(0, 8)}`);

      const switchedBack = updateNoticeTitle({ ...base, result: "rolled_back" });
      expect(switchedBack).toBe(`Update failed: server update from 8 Dec, 00:39 UTC was switched back (${B.slice(0, 8)})`);

      const updatedByTime = updateNoticeTitle({ ...base, result: "deployed" });
      expect(updatedByTime).toBe(`Boss Man updated (8 Dec, 00:39 UTC, ${B.slice(0, 8)})`);
      expect(updatedByTime).not.toBe(`Boss Man updated to ${B.slice(0, 8)}`);

      const updatedWithChanges = updateNoticeTitle(
        { ...base, result: "deployed" },
        { type: "self_deploy", target: "server", commit: B, fromCommit: A, changes: ["First", "Second"] },
      );
      expect(updatedWithChanges).toBe(`Boss Man updated with 2 changes (${B.slice(0, 8)})`);
    });

    it("never says 'merge gate' in any non-comment code in self-deploy.ts", async () => {
      const source = await readFile(path.join(import.meta.dirname, "../src/services/self-deploy.ts"), "utf8");
      const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(codeOnly).not.toMatch(/merge gate/i);
    });
  });

  describe("host watchman (outbox/watch.json, BOS-4025)", () => {
    it("exposes watch state in overview(), titles incidents by outcome, and persists dedupe across server restarts", async () => {
      const c = (ctx = await setup());
      await c.available({});
      const baseWatch = {
        version: 1 as const,
        checkedAt: "2026-06-15T03:05:00Z",
        state: "healthy" as const,
        consecutiveFails: 0,
        alertChannel: "ntfy_local" as const,
        heartbeatConfigured: false,
        downSince: null,
        pausedUntil: null,
      };
      const watchPayload = {
        ...baseWatch,
        lastIncident: {
          id: "watch-1781492400-42",
          startedAt: "2026-06-15T03:00:00Z",
          recoveredAt: "2026-06-15T03:03:20Z",
          cause: "server_exited",
          action: "start_server",
          outcome: "recovered",
          paged: false,
          alertUndelivered: false,
          evidenceFile: "/srv/bm/deployer/state/watch-evidence.log",
        },
      };
      await c.outbox("watch.json", watchPayload);

      const ov = await c.selfDeploy.overview();
      expect(ov.watch).toEqual(watchPayload);

      await c.selfDeploy.sync();
      await c.selfDeploy.sync();

      const recoveredFlags = (await c.db.select().from(notifications)).filter((n) => n.title === "Boss Man recovered from an outage");
      expect(recoveredFlags).toHaveLength(1);
      expect(recoveredFlags[0]!.level).toBe("flag");
      expect(recoveredFlags[0]!.body).toContain("server_exited");
      expect(recoveredFlags[0]!.body).toContain("start_server");
      expect(recoveredFlags[0]!.body).toContain("Host diagnostics were saved before recovery");

      const ceoWakes = (await c.db.select().from(wakes)).filter((w) => w.reason === "host warning" && w.note?.includes("watch-1781492400-42"));
      expect(ceoWakes).toHaveLength(1);
      expect(ceoWakes[0]!.note).toContain("/srv/bm/deployer/state/watch-evidence.log");

      // "alerted" outcome (no recoveredAt yet) -> titled for active/recorded outage, persisted across server restart.
      await c.outbox("watch.json", {
        ...baseWatch,
        checkedAt: "2026-06-15T03:30:00Z",
        lastIncident: {
          id: "watch-alerted-1",
          startedAt: "2026-06-15T03:25:00Z",
          recoveredAt: null,
          cause: "db_unhealthy",
          action: "none",
          outcome: "alerted",
          paged: true,
          alertUndelivered: false,
          evidenceFile: "/srv/bm/deployer/state/watch-evidence.log",
        },
      });
      await c.selfDeploy.sync();
      const alertedFlags1 = (await c.db.select().from(notifications)).filter((n) => n.title === "Boss Man outage recorded on host");
      expect(alertedFlags1).toHaveLength(1);
      expect((await c.db.select().from(wakes)).filter((w) => w.note?.includes("watch-alerted-1"))).toHaveLength(1);

      // Simulate server restart partway with a brand-new app/service instance on the same DB: seen-setting persists.
      const restarted1 = await buildApp({ db: c.db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, deployerDir: c.dir });
      try {
        await restarted1.selfDeploy.sync();
      } finally {
        await restarted1.app.close();
      }
      expect((await c.db.select().from(notifications)).filter((n) => n.title === "Boss Man outage recorded on host")).toHaveLength(1);
      expect((await c.db.select().from(wakes)).filter((w) => w.note?.includes("watch-alerted-1"))).toHaveLength(1);

      // "recovered_externally" outcome -> distinct title, also deduped across a server restart.
      await c.outbox("watch.json", {
        ...baseWatch,
        checkedAt: "2026-06-15T04:05:00Z",
        lastIncident: {
          id: "watch-1781496000-99",
          startedAt: "2026-06-15T04:00:00Z",
          recoveredAt: "2026-06-15T04:04:00Z",
          cause: "db_unhealthy",
          action: "none",
          outcome: "recovered_externally",
          paged: true,
          alertUndelivered: false,
          evidenceFile: "/srv/bm/deployer/state/watch-evidence.log",
        },
      });
      await c.selfDeploy.sync();
      const extFlags = (await c.db.select().from(notifications)).filter((n) => n.title === "Boss Man is back up after an outage");
      expect(extFlags).toHaveLength(1);
      expect((await c.db.select().from(wakes)).filter((w) => w.note?.includes("watch-1781496000-99"))).toHaveLength(1);

      const restarted2 = await buildApp({ db: c.db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, deployerDir: c.dir });
      try {
        await restarted2.selfDeploy.sync();
      } finally {
        await restarted2.app.close();
      }
      expect((await c.db.select().from(notifications)).filter((n) => n.title === "Boss Man is back up after an outage")).toHaveLength(1);
      expect((await c.db.select().from(wakes)).filter((w) => w.note?.includes("watch-1781496000-99"))).toHaveLength(1);

      // "deploy_stuck" incident -> titled as stuck deploy, never "recovered".
      await c.outbox("watch.json", {
        ...baseWatch,
        checkedAt: "2026-06-15T05:00:00Z",
        lastIncident: {
          id: "watch-stuck-dep-1",
          startedAt: "2026-06-15T04:10:00Z",
          recoveredAt: null,
          cause: "deploy_stuck",
          action: "none",
          outcome: "alerted",
          paged: true,
          alertUndelivered: false,
          evidenceFile: null,
        },
      });
      await c.selfDeploy.sync();
      expect((await c.db.select().from(notifications)).filter((n) => n.title === "Boss Man deploy stuck on host")).toHaveLength(1);
    });

    it("raises one quiet owner card when alertChannel is none and withdraws it once ntfy or webhook is active", async () => {
      const c = (ctx = await setup());
      await c.available({});
      await c.outbox("watch.json", {
        version: 1,
        checkedAt: "2026-06-15T03:00:00Z",
        state: "healthy",
        consecutiveFails: 0,
        alertChannel: "none",
        heartbeatConfigured: false,
        downSince: null,
        pausedUntil: null,
        lastIncident: null,
      });

      await c.selfDeploy.sync();
      await c.selfDeploy.sync();

      const openCards = (await c.todos()).filter((d) => d.dedupeKey === "self-deploy:watch-alert-channel");
      expect(openCards).toHaveLength(1);
      expect(openCards[0]!.tier).toBe("owner");
      expect(openCards[0]!.question).toContain("Nobody would be told if Boss Man went down");
      const steps = (openCards[0]!.context as { steps: string[] }).steps;
      expect(steps.join("\n")).toContain("Settings → Notifications");
      expect(steps.join("\n")).toContain("Set up ntfy for me");
      expect(steps.join("\n")).toContain("host.conf");

      // Once an outside alert channel becomes active, the card closes automatically.
      await c.outbox("watch.json", {
        version: 1,
        checkedAt: "2026-06-15T03:01:00Z",
        state: "healthy",
        consecutiveFails: 0,
        alertChannel: "ntfy_local",
        heartbeatConfigured: false,
        downSince: null,
        pausedUntil: null,
        lastIncident: null,
      });
      await c.selfDeploy.sync();

      const stillOpen = (await c.todos()).filter((d) => d.dedupeKey === "self-deploy:watch-alert-channel");
      expect(stillOpen).toHaveLength(0);
      const [closed] = await c.db.select().from(decisions).where(eq(decisions.id, openCards[0]!.id));
      expect(closed!.status).toBe("answered");
      expect(closed!.answer).toContain("outside alert channel is now active");

      // BOS-4788: the channel goes away again, the owner answers Done, and it works and then goes away once more.
      const channel = async (alertChannel: string, minute: string) => {
        await c.outbox("watch.json", { version: 1, checkedAt: `2026-06-15T03:${minute}:00Z`, state: "healthy", consecutiveFails: 0, alertChannel, heartbeatConfigured: false, downSince: null, pausedUntil: null, lastIncident: null });
        await c.selfDeploy.sync();
        return (await c.todos()).filter((d) => d.dedupeKey === "self-deploy:watch-alert-channel");
      };
      const [second] = await channel("none", "02");
      expect((await c.req("POST", `/api/decisions/${second!.id}/answer`, { answer: "Done, it's applied" })).statusCode).toBe(200);
      await channel("ntfy_local", "03");
      expect(await channel("none", "04")).toHaveLength(1);
    });

    it("holds the watch-alert-channel card when the card check refuses its steps", async () => {
      const c = (ctx = await setup());
      await c.available({});
      await c.outbox("watch.json", {
        version: 1,
        checkedAt: "2026-06-15T03:00:00Z",
        state: "healthy",
        consecutiveFails: 0,
        alertChannel: "none",
        heartbeatConfigured: false,
        downSince: null,
        pausedUntil: null,
        lastIncident: null,
      });
      setOwnerTodoFacts(async () => ({ values: { "paths.deployer": "{{unresolved}}" } }));
      try {
        await c.selfDeploy.sync();
      } finally {
        setOwnerTodoFacts(null);
      }
      const openCards = (await c.todos()).filter((d) => d.dedupeKey === "self-deploy:watch-alert-channel");
      expect(openCards).toHaveLength(0);
      const fix = (await c.db.select().from(decisions)).filter((d) => d.dedupeKey === "owner-todo-fix:self-deploy:watch-alert-channel");
      expect(fix).toHaveLength(1);
      expect(fix[0]!.tier).toBe("ceo");
      expect(fix[0]!.question).toContain("{{unresolved}}");
    });

    it("ignores watch.json checkedAt-only rewrites in the unchanged() sync fingerprint", async () => {
      const c = (ctx = await setup());
      await c.available({});
      await c.outbox("watch.json", {
        version: 1,
        checkedAt: "2026-06-15T03:00:00Z",
        state: "healthy",
        consecutiveFails: 0,
        alertChannel: "ntfy_local",
        heartbeatConfigured: false,
        downSince: null,
        pausedUntil: null,
        lastIncident: null,
      });
      await c.selfDeploy.sync();

      // Rewrite watch.json with ONLY a new checkedAt: sync() must skip without querying the DB.
      await c.outbox("watch.json", {
        version: 1,
        checkedAt: "2026-06-15T03:01:00Z",
        state: "healthy",
        consecutiveFails: 0,
        alertChannel: "ntfy_local",
        heartbeatConfigured: false,
        downSince: null,
        pausedUntil: null,
        lastIncident: null,
      });
      c.made.length = 0;
      await c.selfDeploy.sync();
      expect(c.made).toHaveLength(0);

      // Changing alertChannel DOES break the fingerprint and runs sync().
      await c.outbox("watch.json", {
        version: 1,
        checkedAt: "2026-06-15T03:02:00Z",
        state: "healthy",
        consecutiveFails: 0,
        alertChannel: "none",
        heartbeatConfigured: false,
        downSince: null,
        pausedUntil: null,
        lastIncident: null,
      });
      c.made.length = 0;
      await c.selfDeploy.sync();
      expect(c.made.length).toBeGreaterThan(0);
    });
  });
});

describe("the deploy rule on server deploy cards and Settings (BOS-3850)", () => {
  const serviceWithLine = (c: Awaited<ReturnType<typeof setup>>, line: () => number) =>
    selfDeployService(c.db, { dir: c.dir, notify: async () => ({}), mergeLine: async () => ({ count: line(), heldByFix: new Map<string, number>() }), log: () => {} });

  it("a busy line with nothing urgent raises no card, and Settings says what is waiting; a quiet line raises Deploy with the Why and saved facts", async () => {
    let line = 4;
    const c = (ctx = await setup());
    const svc = serviceWithLine(c, () => line);
    await c.available();
    await svc.sync();
    expect(await c.open()).toHaveLength(0);
    const busy = await svc.overview();
    expect(busy.deployRule).toMatchObject({ row: 8, action: "leave", button: "Leave it for now", changeCount: 1 });
    expect(busy.deployRule!.why).toBe("Nothing in it is urgent (1 change) and 4 tickets are in the merge queue. Updating now would hold them up for at least 15 minutes.");
    expect(busy.deployRule!.asksAgain).toBe("Boss Man will ask you when 3 or fewer tickets are in the merge queue, as soon as an urgent fix is merged.");
    // The owner's own Deploy latest still raises the card at any time, with the rule's Leave it for now answer and Why line.
    expect(await svc.deployLatest()).toHaveProperty("decisionId");
    const [forced] = await c.open();
    expect(forced).toMatchObject({ recommendedOption: "Leave it for now", recommendedWhy: expect.stringContaining("Nothing in it is urgent (1 change) and 4 tickets are in the merge queue") });
    expect((forced!.context as { ruleFacts?: { mergeLineCount?: number } }).ruleFacts?.mergeLineCount).toBe(4);

    // When the line drops to 3, the card the owner asked for stays open and its advice flips to Deploy (no copy).
    line = 3;
    await c.available();
    await svc.sync();
    const afterForced = await c.open();
    expect(afterForced).toHaveLength(1);
    expect(afterForced[0]!.id).toBe(forced!.id);
    const [d] = afterForced;
    expect(d).toMatchObject({
      options: ["Deploy", "Leave it for now"],
      recommendedOption: "Deploy",
      recommendedWhy: "Only 3 tickets are in the merge queue, so this is a good time to update.",
    });
    expect((d!.context as { ruleFacts?: { mergeLineCount?: number; changeCount?: number } }).ruleFacts).toMatchObject({ mergeLineCount: 3, changeCount: 1 });
    const quiet = await svc.overview();
    expect(quiet.deployRule).toMatchObject({ action: "deploy", button: "Deploy", changeCount: 1, asksAgain: null });
  });

  it("refreshes an open card on each pass: 4 and 5 keep Deploy, 6 flips to Leave; Leave is remembered until the line is quiet again", async () => {
    let line = 3;
    const c = (ctx = await setup());
    const svc = serviceWithLine(c, () => line);
    await c.available();
    await svc.sync();
    expect((await c.open())[0]!.recommendedOption).toBe("Deploy");

    line = 4;
    await svc.syncPass(await svc.status(), await svc.available());
    let card = (await c.open())[0]!;
    expect(card.recommendedOption).toBe("Deploy");
    expect(card.recommendedWhy).toBe("4 tickets are in the merge queue, few enough to update now.");
    expect((card.context as { ruleFacts?: { wasDeploying?: boolean } }).ruleFacts?.wasDeploying).toBe(true);

    line = 5;
    await svc.syncPass(await svc.status(), await svc.available());
    card = (await c.open())[0]!;
    expect(card.recommendedOption).toBe("Deploy");
    expect(card.recommendedWhy).toBe("5 tickets are in the merge queue, few enough to update now.");

    line = 6;
    await svc.syncPass(await svc.status(), await svc.available());
    card = (await c.open())[0]!;
    expect(card.recommendedOption).toBe("Leave it for now");
    expect(card.recommendedWhy).toContain("Nothing in it is urgent (1 change) and 6 tickets are in the merge queue");
    expect((await svc.overview()).deployRule).toMatchObject({ row: 8, action: "leave", button: "Leave it for now" });
    expect((await svc.overview()).deployRule!.asksAgain).toMatch(/^Boss Man will ask you when 3 or fewer tickets are in the merge queue/);

    await svc.press(card.context as Parameters<typeof svc.press>[0], card.id, "Leave it for now");
    const memory = async () => (await c.db.select().from(settings).where(eq(settings.key, "self_deploy_leave_for_now")))[0]?.value;
    expect(await memory()).toMatchObject({ mergeLineCount: 6 });
    // Answer as the real route does: the answered card keeps its dedupeKey.
    await c.db.update(decisions).set({ status: "answered", answer: "Leave it for now", answeredAt: new Date() }).where(eq(decisions.id, card.id));

    // The line drops to 4 with the SAME tip: still Leave, so no card and the memory stays.
    line = 4;
    await svc.syncPass(await svc.status(), await svc.available());
    expect(await c.open()).toHaveLength(0);
    expect(await memory()).toMatchObject({ mergeLineCount: 6 });

    // The line drops to 3 with the SAME tip: the pass asks again with a fresh key, and the memory clears.
    line = 3;
    await svc.syncPass(await svc.status(), await svc.available());
    const [again] = await c.open();
    expect(again).toBeTruthy();
    expect((again!.context as { commit?: string }).commit).toBe(B);
    expect(again!.recommendedOption).toBe("Deploy");
    expect(again!.dedupeKey).not.toBe(card.dedupeKey);
    expect(await memory()).toBeUndefined();

    // A card that says Deploy goes back to Leave it for now at 6; after the owner presses Leave, five further merges
    // while 4 are still waiting raise no new card and keep the memory.
    line = 6;
    await svc.syncPass(await svc.status(), await svc.available());
    const [flipped] = await c.open();
    expect(flipped!.recommendedOption).toBe("Leave it for now");
    await svc.press(flipped!.context as Parameters<typeof svc.press>[0], flipped!.id, "Leave it for now");
    await c.db.update(decisions).set({ status: "answered", answer: "Leave it for now", answeredAt: new Date() }).where(eq(decisions.id, flipped!.id));
    line = 4;
    let lastSha = C;
    for (let i = 1; i <= 5; i++) {
      lastSha = i.toString(16).padStart(40, "0");
      await c.available({
        tip: lastSha,
        commits: [
          { sha: B, subject: "Add rate limiting" },
          { sha: C, subject: "Add caching" },
          ...Array.from({ length: i }, (_, j) => ({ sha: (j + 1).toString(16).padStart(40, "0"), subject: `Add change ${j + 1}` })),
        ],
      });
      await svc.sync();
      expect(await c.open()).toHaveLength(0);
      expect(await memory()).toMatchObject({ mergeLineCount: 6 });
    }
  });

  it("after Leave it for now, a fresh card for a changed tip stays the same card on the next pass", async () => {
    let line = 3;
    const c = (ctx = await setup());
    const svc = serviceWithLine(c, () => line);
    await c.available();
    await svc.sync();
    expect((await c.open())[0]!.recommendedOption).toBe("Deploy");

    // The line gets busy; the owner presses Leave it for now on the open card.
    line = 6;
    await svc.syncPass(await svc.status(), await svc.available());
    const [leaveCard] = await c.open();
    expect(leaveCard!.recommendedOption).toBe("Leave it for now");
    await svc.press(leaveCard!.context as Parameters<typeof svc.press>[0], leaveCard!.id, "Leave it for now");
    await c.db.update(decisions).set({ status: "answered", answer: "Leave it for now", answeredAt: new Date() }).where(eq(decisions.id, leaveCard!.id));
    const memory = async () => (await c.db.select().from(settings).where(eq(settings.key, "self_deploy_leave_for_now")))[0]?.value;
    expect(await memory()).toMatchObject({ mergeLineCount: 6 });

    // New work merges and the queue drops to 3: the fresh card is raised for the new tip with a new key.
    line = 3;
    await c.available({ tip: C, commits: [{ sha: C, subject: "Add caching" }, { sha: B, subject: "Add rate limiting" }] });
    await svc.sync();
    const [fresh] = await c.open();
    expect(fresh).toBeTruthy();
    expect((fresh!.context as { commit?: string }).commit).toBe(C);
    expect(fresh!.recommendedOption).toBe("Deploy");
    expect(await memory()).toBeUndefined();

    // The next pass sees the same tip and line: the card the owner is reading stays, not withdrawn and replaced.
    await svc.syncPass(await svc.status(), await svc.available());
    const after = await c.open();
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(fresh!.id);
    expect(after[0]!.recommendedOption).toBe("Deploy");
  });

  it("after Leave it for now, a phone-and-by-hand pair raised with a fresh key stays the same two cards on the next pass", async () => {
    let line = 3;
    const c = (ctx = await setup());
    const svc = serviceWithLine(c, () => line);
    const pair = {
      tip: C,
      commits: [{ sha: C, subject: "Compose change" }, { sha: B, subject: "Safe change" }],
      paths: ["docker-compose.images.yml", "apps/server/src/x.ts"],
      infraPaths: ["docker-compose.images.yml"],
      phoneTip: B,
      phonePaths: ["apps/server/src/x.ts"],
      phoneRunnerChanged: false,
    };
    await c.available(pair);
    await svc.sync();
    expect(await c.open()).toHaveLength(2);

    // The line gets busy; the owner presses Leave it for now on both cards.
    line = 6;
    await svc.syncPass(await svc.status(), await svc.available());
    for (const card of await c.open()) {
      await svc.press(card.context as Parameters<typeof svc.press>[0], card.id, "Leave it for now");
      await c.db.update(decisions).set({ status: "answered", answer: "Leave it for now", answeredAt: new Date() }).where(eq(decisions.id, card.id));
    }
    const memory = async () => (await c.db.select().from(settings).where(eq(settings.key, "self_deploy_leave_for_now")))[0]?.value;
    expect(await memory()).toMatchObject({ mergeLineCount: 6 });

    // The line is quiet again: the pair is raised with a fresh key for the same tip and phone tip.
    line = 3;
    await svc.syncPass(await svc.status(), await svc.available());
    const fresh = await c.open();
    expect(fresh).toHaveLength(2);
    expect(await memory()).toBeUndefined();

    // The next pass keeps both cards the owner is reading, with no copy raised.
    await svc.syncPass(await svc.status(), await svc.available());
    const after = await c.open();
    expect(after.map((d) => d.id).sort()).toEqual(fresh.map((d) => d.id).sort());
  });

  it("at 4 and 5 in the merge queue an open Deploy card keeps Deploy in Settings and at the press", async () => {
    let line = 3;
    const c = (ctx = await setup());
    const svc = serviceWithLine(c, () => line);
    await c.available();
    await svc.sync();
    expect((await c.open())[0]!.recommendedOption).toBe("Deploy");
    for (const n of [4, 5]) {
      line = n;
      await svc.syncPass(await svc.status(), await svc.available());
      const [card] = await c.open();
      expect(card!.recommendedOption).toBe("Deploy");
      expect(card!.recommendedWhy).toBe(`${n} tickets are in the merge queue, few enough to update now.`);
      expect((await svc.overview()).deployRule).toMatchObject({
        row: 7,
        action: "deploy",
        button: "Deploy",
        why: `${n} tickets are in the merge queue, few enough to update now.`,
        asksAgain: null,
      });
      await svc.press(card!.context as Parameters<typeof svc.press>[0], card!.id, "Deploy");
      const [after] = await c.db.select().from(decisions).where(eq(decisions.id, card!.id));
      expect(after!.recommendedOption).toBe("Deploy");
      expect(after!.recommendedWhy).toBe(`${n} tickets are in the merge queue, few enough to update now.`);
    }
  });

  it("after Leave it for now, the 8-hour ceiling raises a fresh card for the same commit", async () => {
    let line = 3;
    const c = (ctx = await setup());
    const svc = serviceWithLine(c, () => line);
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const mergedAt = new Date();
    const [t] = await c.db
      .insert(tickets)
      .values({ companyId: co!.id, projectId: p!.id, title: "A slow wait", number: 3861, mergeCommit: B, mergedAt, stateChangedAt: mergedAt })
      .returning();
    await c.available({ commits: [{ sha: B, subject: `Merge "A slow wait" (${t!.id})` }], paths: ["apps/server/src/x.ts"] });
    await svc.sync();
    expect((await c.open())[0]!.recommendedOption).toBe("Deploy");

    line = 6;
    await svc.syncPass(await svc.status(), await svc.available());
    const [leaveCard] = await c.open();
    expect(leaveCard!.recommendedOption).toBe("Leave it for now");
    await svc.press(leaveCard!.context as Parameters<typeof svc.press>[0], leaveCard!.id, "Leave it for now");
    await c.db.update(decisions).set({ status: "answered", answer: "Leave it for now", answeredAt: new Date() }).where(eq(decisions.id, leaveCard!.id));

    // Nine hours pass on the same tip: the ceiling now says Deploy, so a fresh card is raised despite the old key.
    await c.db.update(tickets).set({ mergedAt: new Date(Date.now() - 9 * 3_600_000) }).where(eq(tickets.id, t!.id));
    await svc.syncPass(await svc.status(), await svc.available());
    const [again] = await c.open();
    expect(again).toBeTruthy();
    expect((again!.context as { commit?: string }).commit).toBe(B);
    expect(again!.recommendedOption).toBe("Deploy");
    expect(again!.recommendedWhy).toContain("waited since");
  });

  it("keeps the remembered Leave it for now when the first re-raise fails, then raises on the next pass", async () => {
    let line = 3;
    const c = (ctx = await setup());
    const svc = serviceWithLine(c, () => line);
    await c.available();
    await svc.sync();
    line = 6;
    await svc.syncPass(await svc.status(), await svc.available());
    const [card] = await c.open();
    expect(card!.recommendedOption).toBe("Leave it for now");
    await svc.press(card!.context as Parameters<typeof svc.press>[0], card!.id, "Leave it for now");
    await c.db.update(decisions).set({ status: "answered", answer: "Leave it for now", answeredAt: new Date() }).where(eq(decisions.id, card!.id));
    const memory = async () => (await c.db.select().from(settings).where(eq(settings.key, "self_deploy_leave_for_now")))[0]?.value;
    expect(await memory()).toMatchObject({ mergeLineCount: 6 });

    line = 3;
    const originalInsert = c.db.insert.bind(c.db);
    const spy = vi.spyOn(c.db, "insert").mockImplementation(((table: unknown, ...rest: unknown[]) => {
      if (table === decisions) throw new Error("first raise failed");
      return (originalInsert as unknown as (t: unknown, ...r: unknown[]) => unknown)(table, ...rest);
    }) as typeof c.db.insert);
    try {
      await expect(svc.syncPass(await svc.status(), await svc.available())).rejects.toThrow("first raise failed");
    } finally {
      spy.mockRestore();
    }
    // The failed raise left no card and kept the memory, so the next pass still has the fresh key.
    expect(await c.open()).toHaveLength(0);
    expect(await memory()).toMatchObject({ mergeLineCount: 6 });

    await svc.syncPass(await svc.status(), await svc.available());
    const [again] = await c.open();
    expect(again).toBeTruthy();
    expect((again!.context as { commit?: string }).commit).toBe(B);
    expect(again!.recommendedOption).toBe("Deploy");
    expect(await memory()).toBeUndefined();
  });

  it("the same open card changes from Leave it for now at 9 in the line to Deploy at 2, and notifies only when the answer changes", async () => {
    let line = 3;
    const refreshed: string[] = [];
    const c = (ctx = await setup());
    const svc = selfDeployService(c.db, {
      dir: c.dir,
      notify: async () => ({}),
      mergeLine: async () => ({ count: line, heldByFix: new Map<string, number>() }),
      refreshCardNotice: async (id) => {
        refreshed.push(id);
        return true;
      },
      log: () => {},
    });
    await c.available();
    await svc.sync();
    expect(await c.open()).toHaveLength(1);
    const [card] = await c.open();
    expect(card!.recommendedOption).toBe("Deploy");

    line = 6;
    await svc.syncPass(await svc.status(), await svc.available());
    expect((await c.open())[0]!.recommendedOption).toBe("Leave it for now");
    expect(refreshed).toEqual([card!.id]);

    line = 9;
    await svc.syncPass(await svc.status(), await svc.available());
    expect((await c.open())[0]!.recommendedOption).toBe("Leave it for now");
    expect(refreshed).toEqual([card!.id]);

    line = 2;
    await svc.syncPass(await svc.status(), await svc.available());
    const open = await c.open();
    expect(open).toHaveLength(1);
    expect(open[0]!.id).toBe(card!.id);
    expect(open[0]!.recommendedOption).toBe("Deploy");
    expect(open[0]!.recommendedWhy).toBe("Only 2 tickets are in the merge queue, so this is a good time to update.");
    expect(refreshed).toEqual([card!.id, card!.id]);

    // Nothing changed on the next pass: no new card and no new notification.
    await svc.syncPass(await svc.status(), await svc.available());
    expect(await c.open()).toHaveLength(1);
    expect(refreshed).toEqual([card!.id, card!.id]);
  });

  it("raises no card when the range changes no deployable code", async () => {
    const c = (ctx = await setup());
    const svc = serviceWithLine(c, () => 0);
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const [t] = await c.db
      .insert(tickets)
      .values({ companyId: co!.id, projectId: p!.id, title: "Docs only", number: 3852, mergeCommit: B, mergedAt: new Date(), deploysNothing: true })
      .returning();
    await c.available({ commits: [{ sha: B, subject: `Merge "Docs only" (${t!.id})` }], paths: ["docs/guide.md"] });
    await svc.sync();
    expect(await c.open()).toHaveLength(0);
  });

  it("raises Deploy on a busy line when a live fix is in range, and the Why names it", async () => {
    const c = (ctx = await setup());
    const svc = serviceWithLine(c, () => 5);
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const [t] = await c.db
      .insert(tickets)
      .values({ companyId: co!.id, projectId: p!.id, title: "Fix the freeze", number: 3851, mergeCommit: B, mergedAt: new Date(), fixesLive: "server freezes as memory climbs" })
      .returning();
    await c.available({ commits: [{ sha: B, subject: `Merge "Fix the freeze" (${t!.id})` }], paths: ["apps/server/src/x.ts"] });
    await svc.sync();
    const [d] = await c.open();
    expect(d).toMatchObject({ options: ["Deploy", "Leave it for now"], recommendedOption: "Deploy" });
    expect(d!.recommendedWhy).toContain('It fixes a live problem: "server freezes as memory climbs" (BOS-3851)');
    expect(d!.recommendedWhy).toContain("5 tickets in the merge queue would wait");
    expect((d!.context as { ruleFacts?: { liveFixes?: { symptom: string }[] } }).ruleFacts?.liveFixes?.[0]?.symptom).toBe("server freezes as memory climbs");
    expect((await svc.overview()).deployRule).toMatchObject({ action: "deploy", button: "Deploy", asksAgain: null });
  });

  it("on a busy line the ceiling (oldest change waited 8 hours) raises Deploy at once", async () => {
    const c = (ctx = await setup());
    const svc = serviceWithLine(c, () => 5);
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const [t] = await c.db
      .insert(tickets)
      .values({ companyId: co!.id, projectId: p!.id, title: "A slow wait", number: 3860, mergeCommit: B, mergedAt: new Date(Date.now() - 9 * 3_600_000) })
      .returning();
    await c.available({ commits: [{ sha: B, subject: `Merge "A slow wait" (${t!.id})` }], paths: ["apps/server/src/x.ts"] });
    await svc.sync();
    const [d] = await c.open();
    expect(d).toMatchObject({ options: ["Deploy", "Leave it for now"], recommendedOption: "Deploy" });
    expect(d!.recommendedWhy).toContain("waited since");
    expect((d!.context as { ruleFacts?: { changeCount?: number } }).ruleFacts?.changeCount).toBe(1);
  });

  it("the by-hand card recommends the combined answer when runner code changed and plain Approve otherwise, and neither card says 'separate approval after this'", async () => {
    const c = (ctx = await setup());
    await c.available({ infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml", "apps/runner/Dockerfile"], runnerChanged: true });
    await c.selfDeploy.sync();
    const [withRunners] = await c.open();
    expect(withRunners).toMatchObject({
      options: ["Approve, then update runners after the trial", "Approve", "Leave it for now"],
      recommendedOption: "Approve, then update runners after the trial",
    });
    expect(withRunners!.question).not.toContain("separate approval after this");
    await c.db.delete(decisions);
    await c.available({ infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml"], runnerChanged: false });
    await c.selfDeploy.sync();
    const [plain] = await c.open();
    expect(plain).toMatchObject({ options: ["Approve", "Leave it for now"], recommendedOption: "Approve" });
    expect(plain!.question).not.toContain("separate approval after this");
  });

  it("the press saves the fresh facts at the press and acts on the button pressed", async () => {
    const c = (ctx = await setup());
    await c.available();
    const [co] = await c.db.select().from(companies).limit(1);
    const [card] = await c.db
      .insert(decisions)
      .values({
        companyId: co!.id,
        kind: "approval",
        tier: "owner",
        question: "Update Boss Man now? 1 change is ready.",
        options: ["Deploy", "Leave it for now"],
        recommendedOption: "Leave it for now",
        recommendedWhy: "Nothing in it is urgent (1 change) and 9 tickets are in the merge queue. Updating now would hold them up for about 30 minutes.",
        dedupeKey: `self-deploy:server:${B}`,
        context: { type: "self_deploy", target: "server", commit: B, fromCommit: A } as never,
      })
      .returning();
    const r = await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Deploy" });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(await readFile(path.join(c.dir, "inbox", "request.json"), "utf8"))).toMatchObject({ target: "server", commit: B });
    const [pressed] = await c.db.select().from(decisions).where(eq(decisions.id, card!.id));
    expect(pressed!.recommendedOption).toBe("Deploy");
    expect(pressed!.recommendedWhy).toBe("The merge queue is empty, so this is a good time to update.");
    expect((pressed!.context as { ruleFacts?: { mergeLineCount?: number } }).ruleFacts?.mergeLineCount).toBe(0);
  });

  const failServerUpdate = async (c: Awaited<ReturnType<typeof setup>>) => {
    await c.available();
    await c.selfDeploy.sync();
    const [d] = await c.open();
    expect(d!.recommendedOption).toBe("Deploy");
    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Deploy" })).statusCode).toBe(200);
    await rm(path.join(c.dir, "inbox", "request.json"));
    await c.status({ id: d!.id, result: "failed", message: "Building green failed." });
    await c.available();
    await c.selfDeploy.sync();
  };
  const serverCardsOf = async (c: Awaited<ReturnType<typeof setup>>) => (await c.open()).filter((d) => (d.context as { target?: string }).target === "server");

  it("after Leave it for now on a failed update with a quiet queue, the owner is asked again once the cause is known", async () => {
    const c = (ctx = await setup());
    await failServerUpdate(c);
    const r = (await c.selfDeploy.deployLatest()) as { decisionId: string };
    const [held] = await c.db.select().from(decisions).where(eq(decisions.id, r.decisionId));
    expect(held).toMatchObject({
      recommendedOption: "Leave it for now",
      recommendedWhy: "The last update failed and nobody has confirmed the cause yet.",
    });
    expect((await c.req("POST", `/api/decisions/${held!.id}/answer`, { answer: "Leave it for now" })).statusCode).toBe(200);
    const memory = async () => (await c.db.select().from(settings).where(eq(settings.key, "self_deploy_leave_for_now")))[0]?.value;
    expect(await memory()).toMatchObject({ row: 1, mergeLineCount: 0 });

    expect((await releaseHold(c.db, { by: "Dougal", isCeo: true, outcome: "retry_safe", ownerText: "The build ran out of disk space; a retry is safe." })).ok).toBe(true);
    await c.available();
    await c.selfDeploy.sync();
    const cards = await serverCardsOf(c);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      recommendedOption: "Deploy",
      recommendedWhy: "The merge queue is empty, so this is a good time to update.",
    });
    expect(await memory()).toBeUndefined();
  });

  it("a do-not-retry version says it should not be tried again, not that the cause is unknown", async () => {
    const c = (ctx = await setup());
    await failServerUpdate(c);
    expect((await releaseHold(c.db, { by: "Dougal", isCeo: true, outcome: "do_not_retry", ownerText: "This version has a broken migration; the fix is merging now." })).ok).toBe(true);
    await c.available();
    await c.selfDeploy.sync();
    expect(await serverCardsOf(c)).toHaveLength(0);
    const r = (await c.selfDeploy.deployLatest()) as { decisionId: string };
    const [same] = await c.db.select().from(decisions).where(eq(decisions.id, r.decisionId));
    expect(same).toMatchObject({
      recommendedOption: "Leave it for now",
      recommendedWhy: "This version failed and should not be tried again.",
    });
    expect(same!.recommendedWhy).not.toContain("nobody has confirmed");
  });

  it("an unreadable merge queue never says the queue is quiet: no card, Settings says so, and Deploy latest says so", async () => {
    const c = (ctx = await setup());
    const svc = selfDeployService(c.db, {
      dir: c.dir,
      notify: async () => ({}),
      mergeLine: async () => {
        throw new Error("merge queue read failed");
      },
      log: () => {},
    });
    await c.available();
    await svc.sync();
    expect(await serverCardsOf(c)).toHaveLength(0);
    const overview = await svc.overview();
    expect(overview.deployRule).toMatchObject({ row: 8, action: "leave", button: "Leave it for now" });
    expect(overview.deployRule!.why).toBe("Nothing in it is urgent, and Boss Man can't read the merge queue just now.");
    expect(await svc.deployLatest()).toHaveProperty("decisionId");
    const [forced] = await serverCardsOf(c);
    expect(forced).toMatchObject({
      recommendedOption: "Leave it for now",
      recommendedWhy: "Nothing in it is urgent, and Boss Man can't read the merge queue just now.",
    });
  });

  it("an open card keeps its last answer and Why line while the merge queue can't be read", async () => {
    const c = (ctx = await setup());
    let readable = true;
    const svc = selfDeployService(c.db, {
      dir: c.dir,
      notify: async () => ({}),
      mergeLine: async () => {
        if (!readable) throw new Error("merge queue read failed");
        return { count: 2, heldByFix: new Map<string, number>() };
      },
      log: () => {},
    });
    await c.available();
    await svc.sync();
    const [card] = await serverCardsOf(c);
    expect(card).toMatchObject({
      recommendedOption: "Deploy",
      recommendedWhy: "Only 2 tickets are in the merge queue, so this is a good time to update.",
    });
    readable = false;
    await svc.syncPass(await svc.status(), await svc.available());
    const [still] = await serverCardsOf(c);
    expect(still!.id).toBe(card!.id);
    expect(still).toMatchObject({
      recommendedOption: "Deploy",
      recommendedWhy: "Only 2 tickets are in the merge queue, so this is a good time to update.",
    });
  });

  it("an urgent fix still deploys when the merge queue can't be read, with no queue figure in its Why line", async () => {
    const c = (ctx = await setup());
    const svc = selfDeployService(c.db, {
      dir: c.dir,
      notify: async () => ({}),
      mergeLine: async () => {
        throw new Error("merge queue read failed");
      },
      log: () => {},
    });
    const [co] = await c.db.select().from(companies).limit(1);
    await c.db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co!.id));
    const [p] = await c.db.insert(projects).values({ companyId: co!.id, name: "Development" }).returning();
    const [t] = await c.db
      .insert(tickets)
      .values({ companyId: co!.id, projectId: p!.id, title: "Fix the freeze", number: 3851, mergeCommit: B, mergedAt: new Date(), fixesLive: "server freezes as memory climbs" })
      .returning();
    await c.available({ commits: [{ sha: B, subject: `Merge "Fix the freeze" (${t!.id})` }], paths: ["apps/server/src/x.ts"] });
    await svc.sync();
    const [d] = await serverCardsOf(c);
    expect(d).toMatchObject({ recommendedOption: "Deploy" });
    expect(d!.recommendedWhy).toBe('It fixes a live problem: "server freezes as memory climbs" (BOS-3851).');
  });

  it("the by-hand card's Why line promises neither a trial nor a queue wait", async () => {
    const c = (ctx = await setup());
    let line = 9;
    const svc = serviceWithLine(c, () => line);
    await c.available({ infraPaths: ["docker-compose.yml"], paths: ["docker-compose.yml", "apps/runner/Dockerfile"], runnerChanged: true });
    await svc.sync();
    expect(await serverCardsOf(c)).toHaveLength(0);
    const r = (await svc.deployLatest()) as { decisionId: string };
    const [busy] = await c.db.select().from(decisions).where(eq(decisions.id, r.decisionId));
    expect(busy).toMatchObject({
      options: ["Approve, then update runners after the trial", "Approve", "Leave it for now"],
      recommendedOption: "Leave it for now",
      recommendedWhy: "Nothing in it is urgent (1 change) and 9 tickets are in the merge queue. The update restarts Boss Man, which can set them back.",
    });
    expect(busy!.recommendedWhy).not.toMatch(/15-minute|trial|would wait/);
    line = 0;
    await c.db.delete(decisions);
    await svc.syncPass(await svc.status(), await svc.available());
    const [quiet] = await serverCardsOf(c);
    expect(quiet).toMatchObject({
      recommendedOption: "Approve, then update runners after the trial",
    });
    expect(quiet!.recommendedWhy).toMatch(/^The merge queue is empty, so this is a good time to update\. The runners need updating too/);
    expect(quiet!.recommendedWhy).not.toMatch(/15-minute|trial|would wait/);
  });
});
