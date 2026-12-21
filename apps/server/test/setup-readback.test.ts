// BOS-4235 (cock-ups review R3, 10 Dec 11:36): a go-live setup card whose step names a fact Boss Man can read is read back about
// 15 minutes after the owner presses "Done"; the card comes back with the reading when the old state still shows. Every
// value is a made-up example. The clock is passed in, so nothing here sleeps.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, decisions, tickets } from "../src/db/schema.js";
import { TODO_DONE, TODO_PARTLY, raiseOwnerSetup } from "../src/services/decisions.js";
import type { LauncherChecks } from "../src/services/launcher.js";
import { checkOwnerSetup } from "../src/services/owner-setup-check.js";
import { READBACK_AFTER_MS, READBACK_GIVE_UP_MS, READBACK_MAX_REOPENS, setupReadbackService } from "../src/services/setup-readback.js";
import { READBACK_FACT_KEYS, takeReadbacks } from "../src/services/setup-readback-facts.js";

const GIB = 1024 ** 3;
const FACT = "runner memory cap removed";
const FACTS = { values: {}, serverHost: null, hosts: [] };
const STEPS = ["Open Settings → Server and runner → Limits and checks and note the memory line.",`[reread ${FACT}] Open Settings → Server and runner → Updates and press Build and update runners.`];
const reading = (envMemoryCap: number | null | undefined) => ({ requested: 1, slots: 1, memoryBytes: 9 * GIB, reason: null, runners: [], budget: { hostBytes: 32 * GIB, needBytes: GIB, runnersBytes: GIB, scaled: false, over: false, ...(envMemoryCap === undefined ? {} : { envMemoryCap }) } }) as unknown as LauncherChecks;

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});
async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const co = (await req("POST", "/api/companies", { name: "Card Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "App" })).json() as { id: string };
  const ticket = (await db.insert(tickets).values({ companyId: co.company.id, projectId: project.id, title: "Drop the memory cap", systemState: "done" }).returning())[0]!;
  const raise = async () => {
    const card = await raiseOwnerSetup(db, { companyId: co.company.id, tickets: [{ ticketId: ticket.id, title: ticket.title, why: "Boss Man sizes the runners itself.", ifSkipped: "Runners stay limited to 9 GB." }], steps: STEPS, commit: "a".repeat(40), facts: FACTS });
    await db.update(tickets).set({ ownerSetupDecisionId: card!.id }).where(eq(tickets.id, ticket.id));
    return card!.id;
  };
  const answered = async (id: string) => (await built.decisions.answer(id, TODO_DONE, { by: "owner" }), (await db.select().from(decisions).where(eq(decisions.id, id)))[0]!);
  /** The read-back service on a clock `afterMs` after the card was answered, reading `lc` from the launcher. */
  const readback = (card: { answeredAt: Date | null }, afterMs: number, lc: () => LauncherChecks | null) => setupReadbackService(db, { sources: { launcherChecks: async () => lc() }, now: () => new Date(card.answeredAt!.getTime() + afterMs) });
  const open = () => db.select().from(decisions).where(and(eq(decisions.companyId, co.company.id), eq(decisions.status, "open")));
  return { ...built, db, close, companyId: co.company.id, ticket, raise, answered, readback, open };
}

describe("the [reread <fact>] marker", () => {
  it("comes off the owner's text and is kept on the card as the step to read back", async () => {
    ctx = await setup();
    const id = await ctx.raise();
    const [card] = await ctx.db.select().from(decisions).where(eq(decisions.id, id));
    expect(card!.question).not.toContain("[reread");
    expect(card!.question).toContain("2. Open Settings → Server and runner → Updates and press Build and update runners.");
    expect((card!.context as { readbacks?: unknown }).readbacks).toEqual([{ step: 2, fact: FACT }]);
  });

  it("an unknown fact is refused when the steps are written, listing the facts Boss Man can read", () => {
    const c = checkOwnerSetup(["[reread the moon is full] Open Settings → Server and runner and press Save."], {}, "write");
    expect([...c.hard, ...c.soft]).toEqual([expect.objectContaining({ step: 1, rule: "R20", problem: expect.stringContaining(FACT) })]);
    expect(READBACK_FACT_KEYS).toEqual([FACT]);
  });

  it("is case and spacing tolerant, and takes the step number after a [when] step is dropped", () => {
    expect(takeReadbacks(["[Reread  Runner_Memory-Cap REMOVED] Do it."])).toEqual({ steps: ["Do it."], readbacks: [{ step: 1, fact: FACT }], findings: [] });
  });
});

describe("the read-back about 15 minutes after Done (criteria 1 and 2)", () => {
  it("reopens the card with the reading when the launcher still reports the old envMemoryCap", async () => {
    ctx = await setup();
    const id = await ctx.raise();
    const card = await ctx.answered(id);
    expect(await ctx.open()).toEqual([]);
    // 10 minutes after Done: too early, nothing is read.
    expect(await ctx.readback(card, READBACK_AFTER_MS - 60_000, () => reading(9 * GIB)).pass()).toEqual({ read: 0, reopened: 0, unreadable: 0 });
    expect(await ctx.open()).toEqual([]);
    // 15 minutes after Done: the launcher still reports the 9 GB cap from the old .env line.
    expect(await ctx.readback(card, READBACK_AFTER_MS, () => reading(9 * GIB)).pass()).toEqual({ read: 1, reopened: 1, unreadable: 0 });
    const [again] = await ctx.open();
    expect(again!.question).toContain("you pressed \"Done\" about 15 minutes ago");
    expect(again!.question).toContain("Step 2: the runner launcher still reports BOSSMAN_RUNNER_MEMORY as set, to 9 GB");
    expect(again!.question).toContain("1. Open Settings → Server and runner → Limits and checks and note the memory line.");
    expect(again!.options).toEqual([TODO_DONE, TODO_PARTLY]);
    expect(again!.tier).toBe("owner");
    expect(again!.context).toMatchObject({ type: "owner_setup", reopenedFrom: id, reopens: 1, readbacks: [{ step: 2, fact: FACT }] });
    // The answered card records what was read and which card replaced it; the ticket now points at the open one.
    const [old] = await ctx.db.select().from(decisions).where(eq(decisions.id, id));
    expect((old!.context as { readback: unknown }).readback).toMatchObject({ result: "not taken", reopenedAs: again!.id });
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, ctx.ticket.id)))[0]!.ownerSetupDecisionId).toBe(again!.id);
    expect((await ctx.db.select().from(activity).where(eq(activity.ticketId, ctx.ticket.id))).map((a) => a.summary).join("\n")).toContain("The card is open again");
    // A later pass does not raise a second one.
    expect(await ctx.readback(card, READBACK_AFTER_MS + 120_000, () => reading(9 * GIB)).pass()).toEqual({ read: 0, reopened: 0, unreadable: 0 });
    expect(await ctx.open()).toHaveLength(1);
  });

  it("leaves the card closed when the re-read shows the new value (envMemoryCap null)", async () => {
    ctx = await setup();
    const card = await ctx.answered(await ctx.raise());
    const svc = ctx.readback(card, READBACK_AFTER_MS + 30_000, () => reading(null));
    expect(await svc.pass()).toEqual({ read: 1, reopened: 0, unreadable: 0 });
    expect(await ctx.open()).toEqual([]);
    const [done] = await ctx.db.select().from(decisions).where(eq(decisions.id, card.id));
    expect((done!.context as { readback: unknown }).readback).toMatchObject({ result: "took" });
    // It is read once: a second pass finds nothing left to read.
    expect(await svc.pass()).toEqual({ read: 0, reopened: 0, unreadable: 0 });
  });

  it("reads nothing from a card answered Partly, or from one with no [reread] step", async () => {
    ctx = await setup();
    const partly = await ctx.raise();
    await ctx.decisions.answer(partly, TODO_PARTLY, { by: "owner" });
    const [p] = await ctx.db.select().from(decisions).where(eq(decisions.id, partly));
    expect(await ctx.readback(p!, READBACK_AFTER_MS, () => reading(9 * GIB)).pass()).toEqual({ read: 0, reopened: 0, unreadable: 0 });
    // (Partly hands the CEO a card of its own, BOS-2077; none of them is a read-back card.)
    expect((await ctx.open()).filter((d) => d.dedupeKey?.startsWith("owner-setup-reread:"))).toEqual([]);
    const plain = (await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Steps: 1. Press Save.", options: [TODO_DONE], recommendedOption: TODO_DONE, tier: "owner", context: { type: "owner_setup", ticketId: ctx.ticket.id, steps: ["Press Save."], commit: "b".repeat(40) } }).returning())[0]!;
    const done = await ctx.answered(plain.id);
    expect(await ctx.readback(done, READBACK_AFTER_MS, () => reading(9 * GIB)).pass()).toEqual({ read: 0, reopened: 0, unreadable: 0 });
    expect((await ctx.open()).filter((d) => d.dedupeKey?.startsWith("owner-setup-reread:"))).toEqual([]);
  });

  it.each([
    ["the launcher does not answer", () => null],
    ["an older launcher has no budget.envMemoryCap field", () => reading(undefined)],
  ])("%s: nothing is assumed, it is tried again, and after the give-up time the ticket says it could not be read", async (_name, lc) => {
    ctx = await setup();
    const card = await ctx.answered(await ctx.raise());
    expect(await ctx.readback(card, READBACK_AFTER_MS, lc).pass()).toEqual({ read: 0, reopened: 0, unreadable: 1 });
    expect(await ctx.open()).toEqual([]);
    expect(await ctx.readback(card, READBACK_GIVE_UP_MS, lc).pass()).toEqual({ read: 0, reopened: 0, unreadable: 1 });
    expect(await ctx.open()).toEqual([]);
    expect((await ctx.db.select().from(activity).where(eq(activity.ticketId, ctx.ticket.id))).map((a) => a.summary).join("\n")).toContain("could not read back the setup");
    expect(await ctx.readback(card, READBACK_GIVE_UP_MS + 60_000, lc).pass()).toEqual({ read: 0, reopened: 0, unreadable: 0 });
  });

  it("a card that came back and was answered Done again is read again, and stops coming back after the limit", async () => {
    ctx = await setup();
    let card = await ctx.answered(await ctx.raise());
    for (let n = 1; n <= READBACK_MAX_REOPENS; n++) {
      expect(await ctx.readback(card, READBACK_AFTER_MS, () => reading(9 * GIB)).pass()).toMatchObject({ reopened: 1 });
      const [next] = await ctx.open();
      expect(next!.context).toMatchObject({ reopens: n });
      card = await ctx.answered(next!.id);
    }
    expect(await ctx.readback(card, READBACK_AFTER_MS, () => reading(9 * GIB)).pass()).toEqual({ read: 1, reopened: 0, unreadable: 0 });
    expect(await ctx.open()).toEqual([]);
    expect((await ctx.db.select().from(activity).where(eq(activity.ticketId, ctx.ticket.id))).map((a) => a.summary).join("\n")).toContain(`came back ${READBACK_MAX_REOPENS} times`);
  });
});
