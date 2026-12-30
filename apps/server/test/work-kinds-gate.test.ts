// BOS-3538: the owner's choices for work outside tickets: saving them, and what happens in place of the wake for messages,
// wiki upkeep and the workflow report. Requests from other companies are in work-kinds-engagements.test.ts.
import { randomBytes } from "node:crypto";
import { strFromU8, unzipSync } from "fflate";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WORK_KIND_SWITCHES } from "@boss-man/shared";
import { activity, agents, companies, milestones, nudges, objectives, retros, settings, tickets, wakes } from "../src/db/schema.js";
import { MAX_UNDELIVERED_CHARS, MAX_UNDELIVERED_DISTINCT, undeliveredPromptLines } from "../src/services/undelivered-messages.js";
import { dayIn } from "../src/services/notification-week.js";
import { DAY, HOUR, workKindServer, type WorkKindServer } from "./helpers/work-kinds.js";

let s: WorkKindServer;
beforeEach(async () => {
  s = await workKindServer();
});
afterEach(async () => {
  await s.end();
});

const promptOf = async (agentId: string, since: Date | null = null) => (await undeliveredPromptLines(s.db, { companyId: s.co.id, agentId, since, now: s.at() })).join("\n");
const linesOf = async (kind: string) => (await s.db.select().from(activity).where(and(eq(activity.companyId, s.co.id), eq(activity.kind, kind)))).map((a) => a.summary);

describe("saving a choice", () => {
  it("keeps only what differs from the default, in one row, one kind at a time", async () => {
    expect(await s.savedRow(s.co.id)).toBeUndefined();
    expect((await s.choose(s.co.id, "colleagues", "next_run")).statusCode).toBe(200);
    expect((await s.choose(s.co.id, "workflow_report", "weekly")).statusCode).toBe(200);
    expect(await s.savedRow(s.co.id)).toEqual({ colleagues: "next_run", workflow_report: "weekly" });
    expect((await s.positions(s.co.id)).colleagues).toMatchObject({ position: "next_run" });
    // Back to the default: nothing is stored for it, and the other choice stays.
    await s.choose(s.co.id, "colleagues", "wake");
    expect(await s.savedRow(s.co.id)).toEqual({ workflow_report: "weekly" });
    expect(await s.savedRow(s.other.id)).toBeUndefined();
    expect(await linesOf("settings")).toEqual(expect.arrayContaining([expect.stringContaining("“Weekly”")]));
  });

  it("loses neither of two saves made at once", async () => {
    await Promise.all([s.choose(s.co.id, "colleagues", "next_run"), s.choose(s.co.id, "workflow_report", "weekly"), s.choose(s.co.id, "engagements", "straight")]);
    expect(await s.savedRow(s.co.id)).toEqual({ colleagues: "next_run", workflow_report: "weekly", engagements: "straight" });
  });

  it("refuses a position for chat, a switch for old cards and Off for idle-team alerts, with the reason", async () => {
    for (const [kind, position, why] of [
      ["chat", "off", WORK_KIND_SWITCHES.chat.noSwitch],
      ["old_cards", "off", WORK_KIND_SWITCHES.old_cards.noSwitch],
      ["idle", "off", WORK_KIND_SWITCHES.idle.noOff],
    ] as const) {
      const r = await s.choose(s.co.id, kind, position);
      expect(r.statusCode, kind).toBe(422);
      expect(r.json(), kind).toEqual({ error: "work_kind", message: why });
    }
    expect(await s.savedRow(s.co.id)).toBeUndefined();
    expect((await s.choose(s.co.id, "idle", "boss_only")).statusCode).toBe(200);
    expect((await s.choose("00000000-0000-4000-8000-000000000000", "colleagues", "wake")).statusCode).toBe(404);
  });

  it("travels with an exported company, without the note of today's wiki run", async () => {
    await s.choose(s.co.id, "colleagues", "next_run");
    await s.choose(s.co.id, "wiki_upkeep", "once_a_day");
    await s.notify(s.co.keeper.id, { reason: "wiki upkeep", priority: 1 });
    const raw = (await s.req("GET", `/api/companies/${s.co.id}/export`)).rawPayload;
    const files = unzipSync(new Uint8Array(raw));
    expect(JSON.parse(strFromU8(files["settings.json"]!))).toMatchObject({ workKinds: { colleagues: "next_run", wiki_upkeep: "once_a_day" } });
    const zip = Buffer.from(raw).toString("base64");
    const res = await s.req("POST", "/api/companies/import/preview", { zip, name: "Copy Co" });
    expect(res.statusCode, res.body).toBe(200);
    const pre = res.json() as { settings: string[] };
    expect(pre.settings.filter((l) => l.includes("Pass on at their next run"))).toHaveLength(1);
    const made = await s.req("POST", "/api/companies/import", { zip, name: "Copy Co" });
    expect(made.statusCode).toBe(201);
    const { companyId } = made.json() as { companyId: string };
    expect(await s.savedRow(companyId)).toEqual({ colleagues: "next_run", wiki_upkeep: "once_a_day" });
    expect(await s.db.select().from(settings).where(eq(settings.key, `work_kinds_daily:${companyId}`))).toEqual([]);
  });
});

describe("switches that were there already", () => {
  const row = () => s.savedRow(s.co.id);

  it("stuck work: the Scrum Master on the Watchdog page is the switch", async () => {
    expect((await s.positions(s.co.id)).stuck_watch).toMatchObject({ position: "boss_only" });
    expect((await s.choose(s.co.id, "stuck_watch", "scrum_master")).statusCode).toBe(422);
    expect((await s.choose(s.co.id, "stuck_watch", "scrum_master", { agentId: s.co.sam.id })).statusCode).toBe(200);
    expect((await s.watchdog.status(s.co.id)).scrumMaster).toMatchObject({ id: s.co.sam.id });
    await s.choose(s.co.id, "stuck_watch", "boss_only");
    expect((await s.watchdog.status(s.co.id)).scrumMaster).toBeNull();
    // Changed where it always was, it shows here at once.
    await s.watchdog.update(s.co.id, { scrumMasterAgentId: s.co.alex.id });
    expect((await s.positions(s.co.id)).stuck_watch).toMatchObject({ position: "scrum_master" });
    expect(await row()).toBeUndefined();
  });

  it("a plan at risk: “CEO manages at risk” on the milestones is the switch", async () => {
    expect((await s.choose(s.co.id, "plan_at_risk", "ceo_replans")).statusCode).toBe(422);
    const [o] = await s.db.insert(objectives).values({ companyId: s.co.id, title: "Goal" }).returning();
    const [m] = await s.db.insert(milestones).values({ objectiveId: o!.id, title: "Step" }).returning();
    const managed = async () => (await s.db.select().from(milestones).where(eq(milestones.id, m!.id)))[0]!.ceoManagesRisk;
    expect((await s.choose(s.co.id, "plan_at_risk", "ceo_replans")).statusCode).toBe(200);
    expect(await managed()).toBe(true);
    await s.db.update(milestones).set({ ceoManagesRisk: false });
    expect((await s.positions(s.co.id)).plan_at_risk).toMatchObject({ position: "roadmap_only" });
    expect(await row()).toBeUndefined();
  });

  it("search by meaning and the second opinion: refused with no provider, kept in their own settings", async () => {
    const provider = { baseUrl: "https://models.example.com/v1", model: "some/model" };
    for (const kind of ["meaning_search", "second_opinion"]) expect((await s.choose(s.co.id, kind, "on")).statusCode, kind).toBe(422);
    await s.semantic.setSettings(s.co.id, provider);
    expect((await s.choose(s.co.id, "meaning_search", "on")).statusCode).toBe(200);
    expect(await s.semantic.settings(s.co.id)).toMatchObject({ enabled: true, ...provider });
    await s.semantic.setSettings(s.co.id, { enabled: false });
    expect((await s.positions(s.co.id)).meaning_search).toMatchObject({ position: "words_only" });

    const opinion = async () => (await s.req("GET", `/api/companies/${s.co.id}/second-opinion`)).json();
    await s.req("PUT", `/api/companies/${s.co.id}/second-opinion`, { enabled: true, ...provider, secretId: null });
    expect((await s.positions(s.co.id)).second_opinion).toMatchObject({ position: "on" });
    expect((await s.choose(s.co.id, "second_opinion", "rules_only")).statusCode).toBe(200);
    expect(await opinion()).toMatchObject({ enabled: false, ...provider });
    expect(await row()).toBeUndefined();
  });

  it("wiki upkeep: a paused keeper still means off, and the choice can't pretend otherwise", async () => {
    await s.db.update(agents).set({ paused: true }).where(eq(agents.id, s.co.keeper.id));
    expect((await s.positions(s.co.id)).wiki_upkeep).toMatchObject({ position: "off" });
    expect((await s.choose(s.co.id, "wiki_upkeep", "once_a_day")).statusCode).toBe(422);
    await s.db.update(agents).set({ paused: false }).where(eq(agents.id, s.co.keeper.id));
    expect((await s.positions(s.co.id)).wiki_upkeep).toMatchObject({ position: "after_work" });
    expect(await row()).toBeUndefined();
  });
});

describe("messages that name no ticket", () => {
  const nudge = async (from: string, to: string, why: string, ticketId: string | null = null) => s.scheduler.nudge({ runId: await s.runOf(from), fromAgentId: from, to, ticketId, why });

  it("waits for the agent's next run, which reads it, and tells the sender so", async () => {
    await s.choose(s.co.id, "colleagues", "next_run");
    const r = await nudge(s.co.sam.id, s.co.alex.id, "Which colour should the button be?");
    expect(r).toMatchObject({ ok: true, wakeId: null, delivered: expect.stringContaining("not woken") });
    expect(await s.wakesFor(s.co.alex.id)).toEqual([]);
    expect(await promptOf(s.co.alex.id)).toContain("Which colour should the button be?");
    // Read once the agent has run.
    s.pass(HOUR);
    expect(await promptOf(s.co.alex.id, new Date(s.at().getTime() - 1))).toBe("");
    // It counts as sent, not dropped, so nothing chases it.
    const sent = await s.db.select().from(nudges).where(eq(nudges.toAgentId, s.co.alex.id));
    expect(sent.map((n) => n.dropped)).toEqual([false]);
    expect(await s.wakesFor(s.co.sam.id, "nudge dropped")).toEqual([]);
  });

  it("goes by the same rule when the wake is asked for directly", async () => {
    await s.choose(s.co.id, "colleagues", "next_run");
    const r = await s.scheduler.wake({ agentId: s.co.alex.id, reason: "message", note: "Hello from Sam", causedByRunId: await s.runOf(s.co.sam.id) });
    expect(r).toMatchObject({ id: null, outcome: "stepped_down", step: "pass_on" });
    expect(await s.wakesFor(s.co.alex.id)).toEqual([]);
    expect(await promptOf(s.co.alex.id)).toContain("Hello from Sam");
  });

  it("still wakes for a ticket, for an answer to the agent's own question, and for the owner", async () => {
    await s.choose(s.co.id, "colleagues", "next_run");
    expect(await nudge(s.co.alex.id, s.co.sam.id, "My question to Sam")).toMatchObject({ wakeId: null });
    s.pass(60_000);
    expect(await nudge(s.co.sam.id, s.co.alex.id, "Here is the answer")).toMatchObject({ ok: true, wakeId: expect.any(String) });
    // The exchange is over, so the next message is a question of its own.
    s.pass(60_000);
    expect(await nudge(s.co.sam.id, s.co.alex.id, "One more thing")).toMatchObject({ wakeId: null });
    expect(await s.notify(s.co.ceo.id, { reason: "message", note: "From the owner" })).toMatchObject({ outcome: "queued" });
    const t = await s.ticket();
    s.pass(HOUR);
    expect(await nudge(s.co.sam.id, s.co.ceo.id, "About the ticket", t.id)).toMatchObject({ ok: true, wakeId: expect.any(String) });
  });

  it("wakes the agent once, after 24 hours unread, however many wait", async () => {
    await s.choose(s.co.id, "colleagues", "next_run");
    await nudge(s.co.sam.id, s.co.alex.id, "First");
    await nudge(s.co.ceo.id, s.co.alex.id, "Second");
    s.pass(23 * HOUR);
    await s.scheduler.slow();
    expect(await s.wakesFor(s.co.alex.id)).toEqual([]);
    s.pass(2 * HOUR);
    await s.scheduler.slow();
    await s.scheduler.slow();
    const woken = await s.wakesFor(s.co.alex.id);
    expect(woken).toHaveLength(1);
    expect(woken[0]!.note).toContain("2 messages");
    expect(await promptOf(s.co.alex.id)).toMatch(/First[\s\S]*Second|Second[\s\S]*First/);
  });

  it("wakes the agent when no more can be kept, so no message is lost", async () => {
    await s.choose(s.co.id, "colleagues", "next_run");
    const runId = await s.runOf(s.co.sam.id);
    for (let i = 0; i < MAX_UNDELIVERED_DISTINCT; i++) expect(await s.notify(s.co.alex.id, { reason: "message", note: `Message number ${i}`, causedByRunId: runId })).toMatchObject({ outcome: "stepped_down" });
    expect(await s.notify(s.co.alex.id, { reason: "message", note: "One too many", causedByRunId: runId })).toMatchObject({ outcome: "queued" });
    const [w] = await s.wakesFor(s.co.alex.id);
    expect(w!.note).toContain("One too many");
  });

  it("wakes the agent with the whole of a message too long to keep, whether or not others wait", async () => {
    await s.choose(s.co.id, "colleagues", "next_run");
    const long = `${"x".repeat(MAX_UNDELIVERED_CHARS)} and the part that matters`;
    for (const [to, first] of [[s.co.alex.id, null], [s.co.ceo.id, long.slice(0, MAX_UNDELIVERED_CHARS)]] as const) {
      // The second agent already has a kept message that is the same as far as the cut.
      if (first) expect(await nudge(s.co.sam.id, to, first)).toMatchObject({ ok: true, wakeId: null });
      expect(await nudge(s.co.sam.id, to, long)).toMatchObject({ ok: true, wakeId: expect.any(String) });
      expect((await s.wakesFor(to)).map((w) => w.note).join("\n")).toContain(long);
      expect(await promptOf(to)).not.toContain("the part that matters");
    }
  });
});

describe("wiki upkeep", () => {
  /** The next 03:00 UTC, which is when the day's one run is due. */
  const nextThree = (from: Date) => {
    const t = new Date(from);
    t.setUTCHours(3, 0, 0, 0);
    return t > from ? t : new Date(t.getTime() + DAY);
  };
  const finish = async () => {
    const t = await s.ticket();
    await s.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, t.id));
    return s.notify(s.co.keeper.id, { reason: "wiki upkeep", priority: 1 });
  };

  it("runs once a day at 03:00, however much was finished, and not on a day with nothing to file", async () => {
    await s.choose(s.co.id, "wiki_upkeep", "once_a_day");
    const due = nextThree(s.at());
    s.setClock(new Date(due.getTime() - 60_000));
    expect(await finish()).toMatchObject({ outcome: "stepped_down", step: "once_a_day" });
    await finish();
    await s.scheduler.slow();
    expect(await s.wakesFor(s.co.keeper.id)).toEqual([]);
    expect(await linesOf("wiki_daily")).toHaveLength(1);
    s.setClock(due);
    await s.scheduler.slow();
    await s.scheduler.slow();
    expect(await s.wakesFor(s.co.keeper.id, "wiki upkeep")).toHaveLength(1);
    s.pass(DAY);
    await s.scheduler.slow();
    expect(await s.wakesFor(s.co.keeper.id, "wiki upkeep")).toHaveLength(1);
    expect(dayIn("UTC", due)).not.toBe(dayIn("UTC", s.at()));
  });

  it("does nothing when off, says so once a day, and stops a run that hasn't started", async () => {
    const before = await finish();
    expect(before.outcome).not.toBe("stepped_down");
    await s.choose(s.co.id, "wiki_upkeep", "off");
    expect((await s.wakesFor(s.co.keeper.id)).map((w) => w.status)).toEqual(["dropped"]);
    expect(await finish()).toMatchObject({ outcome: "stepped_down", step: "off" });
    await finish();
    expect(await linesOf("work_kind_off")).toHaveLength(1);
    s.pass(2 * DAY);
    await s.scheduler.slow();
    expect(await s.wakesFor(s.co.keeper.id)).toHaveLength(1);
  });

  it("moves a waiting run to the day's one run, and back to at once when the owner turns it up again", async () => {
    await finish();
    await s.choose(s.co.id, "wiki_upkeep", "once_a_day");
    expect(await s.db.select().from(settings).where(eq(settings.key, `work_kinds_daily:${s.co.id}`))).toHaveLength(1);
    await s.choose(s.co.id, "wiki_upkeep", "after_work");
    await s.scheduler.slow();
    expect((await s.wakesFor(s.co.keeper.id)).filter((w) => w.status !== "dropped")).toHaveLength(1);
  });
});

describe("the workflow report", () => {
  const reports = async () => (await s.db.select().from(retros).where(eq(retros.companyId, s.co.id))).length;
  beforeEach(async () => {
    const old = new Date(s.at().getTime() - 30 * DAY);
    await s.db.update(companies).set({ createdAt: old }).where(eq(companies.id, s.co.id));
    await s.db.insert(retros).values({ companyId: s.co.id, agentId: s.co.ceo.id, startedAt: new Date(s.at().getTime() - 2 * DAY), since: old, until: new Date(s.at().getTime() - 2 * DAY), doneCount: 5 });
    await s.db.insert(tickets).values(Array.from({ length: 25 }, (_, i) => ({ companyId: s.co.id, projectId: s.co.project.id, title: `Done ${i}`, systemState: "done" as const, stateChangedAt: new Date(s.at().getTime() - HOUR) })));
  });

  it("weekly: 25 finished tickets don't start one early, and a week does", async () => {
    await s.choose(s.co.id, "workflow_report", "weekly");
    expect(await s.retro.start(s.co.id)).toMatchObject({ started: false, reason: "Not due yet." });
    await s.choose(s.co.id, "workflow_report", "daily");
    s.pass(6 * DAY);
    await s.choose(s.co.id, "workflow_report", "weekly");
    expect(await s.retro.start(s.co.id)).toMatchObject({ started: true });
  });

  it("daily, the default: the same 25 tickets start one", async () => {
    expect(await s.retro.start(s.co.id)).toMatchObject({ started: true });
  });

  it("scorecard only: none is written, but the owner can still start one by hand", async () => {
    await s.choose(s.co.id, "workflow_report", "scorecard");
    s.pass(30 * DAY);
    expect(await s.retro.start(s.co.id)).toMatchObject({ started: false });
    expect(await s.db.select().from(wakes).where(eq(wakes.reason, "retro"))).toEqual([]);
    const before = await reports();
    expect(await s.retro.start(s.co.id, { force: true })).toMatchObject({ started: true });
    expect(await reports()).toBe(before + 1);
    expect(await s.db.select().from(wakes).where(eq(wakes.reason, "retro"))).toHaveLength(1);
    expect((await s.req("GET", `/api/companies/${s.co.id}/workflow`)).statusCode).toBe(200);
  });
});

it("wakes as always when the saved choices can't be read", async () => {
  await s.db.insert(settings).values({ key: `work_kinds:${s.co.id}`, value: randomBytes(4).toString("hex") });
  expect(await s.notify(s.co.alex.id, { reason: "message", note: "Hello", causedByRunId: await s.runOf(s.co.sam.id) })).toMatchObject({ outcome: "queued" });
  expect((await s.choose(s.co.id, "colleagues", "next_run")).statusCode).toBe(200);
  expect(await s.savedRow(s.co.id)).toEqual({ colleagues: "next_run" });
});
