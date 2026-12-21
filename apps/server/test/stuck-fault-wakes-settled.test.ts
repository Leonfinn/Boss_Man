// BOS-4124: a stuck-work fault wake ("fault" or "update fault", to the fixer or the CEO) is dropped when its fault card closes,
// the way BOS-3558 drops the CEO's card wakes. On 11 Dec a fixer wake queued for a fault was held behind an update; the card
// was withdrawn two minutes after it was raised (a check started), and the scheduler still launched a full run 104 minutes later.
// These tests drive the real app: a fault raised on the ledger, the card closed by alert-clearing or by hand, and the scheduler.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, decisions, tickets, wakes } from "../src/db/schema.js";
import { faultCardsOfNote } from "../src/services/settled-card-wakes.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const FIXER_DROP = "the fault card it was for was already closed";

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "App" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const commands: Extract<RunnerCommand, { type: "run.start" }>[] = [];
  built.runners.connect(reg.runnerId, (c) => {
    if (c.type === "run.start") commands.push(c);
    return true;
  });
  const fixer = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Dougal" })).json() as { id: string };
  const ticket = async (title: string) => (await db.insert(tickets).values({ companyId: company.id, projectId: project.id, title, assigneeAgentId: fixer.id, systemState: "in_progress" }).returning())[0]!;
  /** A worker's question card that the fault names in clearWhen: the fault goes the moment this card is no longer open. */
  const trigger = async (ticketId: string, question: string) =>
    built.decisions.raise({ companyId: company.id, agentId: fixer.id, question, options: ["Yes", "No"], recommended: "Yes", blocksTicketId: ticketId, triedFirst: "Looked at both", ceoFirst: false });
  let n = 0;
  /** A fault on a ticket that clears when `triggerId` is closed; its fixer is `fixerId`. */
  const fault = async (ticketId: string, triggerId: string, fixerId: string = fixer.id) =>
    built.ledger.raiseFault({ companyId: company.id, kind: "blocker-done-not-moved", key: `fault-${++n}`, ticketId, evidence: "Waiting for a check slot.", fixerAgentId: fixerId, blocksOwner: false, clearWhen: { kind: "ceoCardAnswered", decisionId: triggerId } });
  const faultWakes = () => db.select().from(wakes).where(inArray(wakes.reason, ["fault", "update fault"]));
  const waiting = async () => (await faultWakes()).filter((w) => w.status === "queued" || w.status === "deferred");
  const withdraw = (id: string) => db.update(decisions).set({ status: "withdrawn" }).where(eq(decisions.id, id));
  const status = async (id: string) => (await db.select().from(decisions).where(eq(decisions.id, id)))[0]!.status;
  return { ...built, db, close, company, ceo, fixer, ticket, trigger, fault, faultWakes, waiting, withdraw, status, commands };
}

describe("a fault wake goes when its fault card closes (BOS-4124)", () => {
  it("drops the fixer's wake when alert-clearing withdraws the fault, and starts no run", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the page");
    const trig = await c.trigger(t.id, "Which wording?");
    const f = await c.fault(t.id, trig.id);
    // Control: the fixer has a queued fault wake whose note carries the fixer's header.
    const [w] = await c.waiting();
    expect(w).toMatchObject({ agentId: c.fixer.id, reason: "fault", status: "queued" });
    expect(w!.note).toContain(`(fault ${f!.id})`);

    await c.withdraw(trig.id);
    await c.alerts.sweep();
    expect(await c.status(f!.id)).toBe("withdrawn");
    expect(await c.waiting()).toEqual([]);
    expect((await c.faultWakes()).find((x) => x.id === w!.id)).toMatchObject({ status: "dropped", statusReason: FIXER_DROP });
    const lines = (await c.db.select().from(activity).where(eq(activity.kind, "wake_dropped"))).map((a) => a.summary);
    expect(lines).toContain(`Dropped a "fault" wake: ${FIXER_DROP}`);
    expect(lines.join("\n")).not.toContain("for the CEO");
    await c.scheduler.tick();
    expect(c.commands.filter((x) => x.agentId === c.fixer.id)).toEqual([]);
  });

  it("drops a wake whose fault card was closed some other way, when the scheduler reaches it", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the page");
    const trig = await c.trigger(t.id, "Which wording?");
    const f = await c.fault(t.id, trig.id);
    await c.withdraw(f!.id);
    expect(await c.waiting()).toHaveLength(1);
    await c.scheduler.tick();
    expect(await c.waiting()).toEqual([]);
    expect(c.commands.filter((x) => x.agentId === c.fixer.id)).toEqual([]);
  });

  it("keeps the wake of a fault that is still open, and starts its run", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the page");
    const trig = await c.trigger(t.id, "Which wording?");
    await c.fault(t.id, trig.id);
    await c.alerts.sweep();
    expect(await c.waiting()).toHaveLength(1);
    await c.scheduler.tick();
    expect(c.commands.some((x) => x.agentId === c.fixer.id)).toBe(true);
  });

  it("keeps a joined wake while any fault in it is still open", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the page");
    const t1 = await c.trigger(t.id, "Which wording?");
    const t2 = await c.trigger(t.id, "Which colour?");
    const a = await c.fault(t.id, t1.id);
    const b = await c.fault(t.id, t2.id);
    // Two faults, one ticket and one fixer: the second note joined the first wake (scheduler notify).
    const joined = await c.waiting();
    expect(joined).toHaveLength(1);
    expect(joined[0]!.note).toContain(`(fault ${a!.id})`);
    expect(joined[0]!.note).toContain(`(fault ${b!.id})`);
    await c.withdraw(t1.id);
    await c.alerts.sweep();
    expect(await c.status(a!.id)).toBe("withdrawn");
    expect(await c.status(b!.id)).toBe("open");
    expect(await c.waiting()).toHaveLength(1);
    await c.withdraw(t2.id);
    await c.alerts.sweep();
    expect(await c.waiting()).toEqual([]);
  });

  it("starts a joined wake with the open fault's note only, and says the closed fault is closed (BOS-4184)", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the page");
    const t1 = await c.trigger(t.id, "Which wording?");
    const t2 = await c.trigger(t.id, "Which colour?");
    const a = await c.fault(t.id, t1.id);
    const b = await c.fault(t.id, t2.id);
    const head = (id: string) => `Boss Man's stuck-work check found something for you to fix (fault ${id}).`;
    // Control: the joined note holds both faults' paragraphs, each with its own card text.
    const [joined] = await c.waiting();
    expect(joined!.note).toContain(head(a!.id));
    expect(joined!.note).toContain(head(b!.id));
    await c.withdraw(t1.id);
    await c.alerts.sweep();
    expect(await c.status(a!.id)).toBe("withdrawn");
    expect(await c.status(b!.id)).toBe("open");
    await c.scheduler.tick();
    const start = c.commands.find((x) => x.agentId === c.fixer.id);
    expect(start).toBeDefined();
    expect(start!.prompt).toContain(head(b!.id));
    expect(start!.prompt).not.toContain(head(a!.id));
    expect(start!.prompt).toContain(`Already closed (fault ${a!.id})`);
    expect(start!.prompt).not.toContain(`Already closed (fault ${b!.id})`);
  });

  it("keeps the note as written when every fault in the joined wake is open (BOS-4184)", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the page");
    const t1 = await c.trigger(t.id, "Which wording?");
    const t2 = await c.trigger(t.id, "Which colour?");
    const a = await c.fault(t.id, t1.id);
    const b = await c.fault(t.id, t2.id);
    const [joined] = await c.waiting();
    await c.scheduler.tick();
    const start = c.commands.find((x) => x.agentId === c.fixer.id);
    expect(start).toBeDefined();
    expect(start!.prompt).toContain(joined!.note!);
    expect(start!.prompt).not.toContain("Already closed");
    expect(joined!.note).toContain(a!.id);
    expect(joined!.note).toContain(b!.id);
  });

  it("drops the CEO's fault wake too, when the fixer was skipped and the card went straight to the CEO", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the page");
    const trig = await c.trigger(t.id, "Which wording?");
    await c.db.update(agents).set({ paused: true }).where(eq(agents.id, c.fixer.id));
    const f = await c.fault(t.id, trig.id);
    const [w] = await c.waiting();
    expect(w).toMatchObject({ agentId: c.ceo.id, reason: "fault" });
    expect(w!.note).toContain(`(decision ${f!.id})`);
    await c.withdraw(trig.id);
    await c.alerts.sweep();
    expect(await c.waiting()).toEqual([]);
    expect((await c.faultWakes()).find((x) => x.id === w!.id)?.statusReason).toBe(FIXER_DROP);
    await c.scheduler.tick();
    expect(c.commands.filter((x) => x.agentId === c.ceo.id)).toEqual([]);
  });

  it("drops an update fault wake the same way", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the page");
    const trig = await c.trigger(t.id, "Which wording?");
    const f = await c.fault(t.id, trig.id);
    const [w] = await c.waiting();
    await c.db.update(wakes).set({ reason: "update fault" }).where(eq(wakes.id, w!.id));
    await c.withdraw(f!.id);
    await c.scheduler.tick();
    expect((await c.faultWakes()).find((x) => x.id === w!.id)).toMatchObject({ status: "dropped", statusReason: FIXER_DROP });
    expect(c.commands.filter((x) => x.agentId === c.fixer.id)).toEqual([]);
  });

  it("does not drop a fault wake whose note has anything but fault notes in it", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the page");
    const trig = await c.trigger(t.id, "Which wording?");
    const f = await c.fault(t.id, trig.id);
    await c.db.update(wakes).set({ note: `The owner wrote to you first.\n\nBoss Man's stuck-work check found something for you to fix (fault ${f!.id}).` }).where(and(eq(wakes.agentId, c.fixer.id), eq(wakes.reason, "fault")));
    await c.withdraw(f!.id);
    await c.scheduler.tick();
    expect(c.commands.some((x) => x.agentId === c.fixer.id)).toBe(true);
  });

  it("does not drop a fault wake with other text after the fault note, and starts its run", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the page");
    const trig = await c.trigger(t.id, "Which wording?");
    const f = await c.fault(t.id, trig.id);
    const [w] = await c.db.select().from(wakes).where(and(eq(wakes.agentId, c.fixer.id), eq(wakes.reason, "fault")));
    await c.db.update(wakes).set({ note: `${w!.note}\n\nThe owner wrote to you after this: please also check the footer.` }).where(eq(wakes.id, w!.id));
    await c.withdraw(f!.id);
    await c.scheduler.tick();
    expect(c.commands.some((x) => x.agentId === c.fixer.id)).toBe(true);
    expect((await c.faultWakes()).find((x) => x.id === w!.id)?.status).not.toBe("dropped");
  });
});

describe("which fault cards a fault wake note names (BOS-4124)", () => {
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "22222222-2222-4222-8222-222222222222";
  it("reads the fixer's and the CEO's headers, across blank lines inside the card's own text", () => {
    expect(faultCardsOfNote(`Boss Man's stuck-work check found something for you to fix (fault ${A}).\n<untrusted source="x">\nline\n\nline two\n</untrusted>`)).toEqual([A]);
    expect(faultCardsOfNote(`A stuck-work fault Boss Man found is with you (decision ${A}): why.\nx\n\nBoss Man's stuck-work check found something for you to fix (fault ${B}).`)).toEqual([A, B]);
  });
  it("is null when the note does not open with a fault header", () => {
    expect(faultCardsOfNote(null)).toBeNull();
    expect(faultCardsOfNote("")).toBeNull();
    expect(faultCardsOfNote(`The owner wrote to you.\n\nBoss Man's stuck-work check found something for you to fix (fault ${A}).`)).toBeNull();
    expect(faultCardsOfNote(`Look at card ${A}.`)).toBeNull();
  });
  it("is null when other text follows the fault note, as a later paragraph", () => {
    const own = `Boss Man's stuck-work check found something for you to fix (fault ${A}).\n<untrusted source="x">\nline\n\nline two\n</untrusted>\nLook into it now.`;
    expect(faultCardsOfNote(own)).toEqual([A]);
    expect(faultCardsOfNote(`${own}\n\nThe owner wrote to you after this.`)).toBeNull();
    expect(faultCardsOfNote(`${own}\n\nSee ${B} for the details.`)).toBeNull();
  });
  it("ignores headers inside the card's own text and keeps a note whose untrusted block never closes", () => {
    const inner = `<untrusted source="x">\nsee (fault ${B})\n</untrusted>`;
    expect(faultCardsOfNote(`Found something (fault ${A}).\n${inner}`)).toEqual([A]);
    expect(faultCardsOfNote(`Found something (fault ${A}).\n<untrusted source="x">\nline\n\nline two`)).toBeNull();
  });
});
