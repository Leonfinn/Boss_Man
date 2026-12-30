// BOS-3397: the owner's "the CEO has not answered" notices (host_warning_owner, idle_slots_owner) are raised only while the CEO's
// card is open and no ticket names the cause, close when the card is answered or such a ticket appears, and show live handling.
// The 2 Dec 22:39 shape: a host warning lasted, the CEO opened a ticket naming the key at minute 10 and never answered the card,
// and the clock reached 30 minutes: the old code raised the notice anyway, and nothing ever closed it.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, companies, decisions, projects, tickets } from "../src/db/schema.js";
import { alertClearing, clearWhenOf } from "../src/services/alert-clearing.js";
import { ALERT_KINDS } from "../src/services/alert-kinds.js";
import type { HostFactsRecord } from "../src/services/host-facts.js";
import { hostWarningAlertKey, hostWarningOwnerKey, hostWarningService, type WarningTicket } from "../src/services/host-warnings.js";
import { IDLE_SLOTS_CAUSE, idleSlotsSweep } from "../src/services/idle-slots-alert.js";
import { faultFoldKey, idleSlotsStretchKey, idleSlotsStretchOwnerKey, type DetectedFault } from "../src/services/stuck-ledger-detectors.js";
import { ceoCardAnsweredReason, handlingLine, openTicketNaming } from "../src/services/owner-follow-up.js";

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

const T0 = new Date("2026-12-02T18:00:00Z");
const at = (mins: number) => new Date(T0.getTime() + mins * 60_000);
const KEY = "check.container_status.notRunning";

/** Stands in for the ladder: a raise becomes an open card with its dedupe key and conditions, stamped with the clock's time. */
const insertCard = (now: () => Date) => async (i: Record<string, unknown>) => {
  const [row] = await db
    .insert(decisions)
    .values({ companyId, kind: "question", tier: i.from === "ceo" ? "ceo" : "owner", question: String(i.question), options: ["Got it"], recommendedOption: "Got it", status: "open", dedupeKey: String(i.dedupeKey), context: { clearWhen: i.clearWhen }, createdAt: now() })
    .returning();
  return row;
};
const answer = (id: string, note = "On it: opened a ticket.") => db.update(decisions).set({ status: "answered", answer: note, dedupeKey: null, answeredAt: new Date() }).where(eq(decisions.id, id));
const ownerCards = () => db.select().from(decisions).where(and(eq(decisions.kind, "question"), eq(decisions.dedupeKey, hostWarningOwnerKey(KEY))));

/** `realLookup`: the ticket lookup is app.ts's own (openTicketNaming with the company the service passes), not a stub. */
function hostSetup(realLookup = false) {
  let now = T0;
  let ticket: WarningTicket | null = null;
  let ceoRan = false;
  const rec = (): HostFactsRecord => ({ hostName: "host-a", reportedAt: new Date(now.getTime() - 30_000).toISOString(), facts: { [KEY]: { value: "1", source: "host", at: "x" } } });
  const raise = insertCard(() => now);
  const svc = hostWarningService(db, {
    now: () => now,
    facts: async () => rec(),
    homeCompany: async () => companyId,
    isOpen: async (k) => (await db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.dedupeKey, k), eq(decisions.status, "open")))).length > 0,
    card: async (k) => (await db.select().from(decisions).where(eq(decisions.dedupeKey, k)))[0] ?? null,
    cardById: async (id) => (await db.select().from(decisions).where(eq(decisions.id, id)))[0] ?? null,
    ticketFor: async (k, cid) => (realLookup ? openTicketNaming(db, k, cid) : ticket),
    ceoRanSince: async () => ceoRan,
    raise,
  });
  return {
    svc,
    /** One minute-by-minute pass at `mins` after T0. */
    pass: async (mins: number) => {
      now = at(mins);
      return svc.check();
    },
    setTicket: (t: WarningTicket | null) => (ticket = t),
    setCeoRan: (v: boolean) => (ceoRan = v),
  };
}

describe("host_warning_owner follows the CEO's card (BOS-3397)", () => {
  it("is not raised when a ticket naming the key opened at minute 10 and the card is still unanswered at minute 31", async () => {
    const t = hostSetup();
    await t.pass(0);
    await t.pass(1); // second report: the CEO's card
    expect(await db.select().from(decisions).where(eq(decisions.dedupeKey, hostWarningAlertKey(KEY)))).toHaveLength(1);
    await t.pass(10);
    t.setTicket({ ref: "BOS-3364", title: `Idle copy counted as ${KEY}`, agent: "Zebedee" });
    expect(await t.pass(31)).toEqual([]);
    expect(await t.pass(45)).toEqual([]);
    expect(await ownerCards()).toHaveLength(0);
  });

  it("is raised with 'nobody has looked yet' when nothing names the cause, and the text follows the CEO's run", async () => {
    const t = hostSetup();
    await t.pass(0);
    await t.pass(1);
    expect(await t.pass(20)).toEqual([]);
    expect(await t.pass(31)).toEqual([`${KEY} (owner)`]);
    const [n] = await ownerCards();
    expect(n!.question).toContain("Nobody has looked yet: no run of the CEO has started on it.");
    expect(clearWhenOf(n!.context)).toEqual(expect.arrayContaining([{ kind: "hostWarningGone", key: KEY }, expect.objectContaining({ kind: "ceoCardAnswered" })]));
    // The same text on the next pass: nothing rewritten, nothing raised again.
    expect(await t.pass(32)).toEqual([]);
    t.setCeoRan(true);
    await t.pass(33);
    const [after] = await ownerCards();
    expect(after!.id).toBe(n!.id);
    expect(after!.question).toContain("The CEO has had a run on it but has not answered or opened a ticket yet.");
    expect(after!.question).not.toContain("Nobody has looked yet");
  });

  it("closes when the CEO answers the card (the closer), and is not raised again for that warning", async () => {
    const t = hostSetup();
    await t.pass(0);
    await t.pass(1);
    await t.pass(31);
    const [card] = await db.select().from(decisions).where(eq(decisions.dedupeKey, hostWarningAlertKey(KEY)));
    expect(await ownerCards()).toHaveLength(1);
    const closer = alertClearing(db, { isConnected: () => false, hasRoom: async () => true, now: () => at(32) });
    // Nothing closes it while the card is open (the host still reports the warning here, so hostWarningGone has nothing to say).
    expect(await closer.check()).toBe(0);
    await answer(card!.id);
    expect(await closer.check()).toBe(1);
    expect(await ownerCards()).toHaveLength(0);
    expect(await t.pass(40)).toEqual([]);
    expect(await ownerCards()).toHaveLength(0);
  });

  it("is withdrawn when a ticket naming the key appears after it was raised", async () => {
    const t = hostSetup();
    await t.pass(0);
    await t.pass(1);
    await t.pass(31);
    expect(await ownerCards()).toHaveLength(1);
    t.setTicket({ ref: "BOS-3364", title: KEY, agent: "Zebedee" });
    await t.pass(32);
    expect(await ownerCards()).toHaveLength(0);
    const [gone] = await db.select().from(decisions).where(eq(decisions.status, "withdrawn"));
    expect(JSON.stringify(gone!.context)).toContain("BOS-3364 is open for it");
    expect(await t.pass(50)).toEqual([]); // and it is not raised again
    expect(await ownerCards()).toHaveLength(0);
  });

  it("a ticket in another company that quotes the key neither stops the notice nor withdraws it (security review, round 1)", async () => {
    const [other] = await db.insert(companies).values({ name: "Other" }).returning();
    const [p] = await db.insert(projects).values({ companyId: other!.id, name: "Elsewhere" }).returning();
    await db.insert(tickets).values({ companyId: other!.id, projectId: p!.id, title: `Quote of ${KEY}`, systemState: "in_progress" });
    const t = hostSetup(true);
    await t.pass(0);
    await t.pass(1);
    expect(await t.pass(31)).toEqual([`${KEY} (owner)`]); // raised despite the other company's ticket
    expect(await t.pass(40)).toEqual([]);
    expect(await ownerCards()).toHaveLength(1); // and still there: not withdrawn by it
    // A ticket of the home company that names the key does withdraw it, through the same lookup.
    const [hp] = await db.insert(projects).values({ companyId, name: "Home" }).returning();
    await db.insert(tickets).values({ companyId, projectId: hp!.id, title: `Look at ${KEY}`, systemState: "in_progress" });
    await t.pass(41);
    expect(await ownerCards()).toHaveLength(0);
  });

  it("is not raised when the CEO answered the card before the 30 minutes", async () => {
    const t = hostSetup();
    await t.pass(0);
    await t.pass(1);
    const [card] = await db.select().from(decisions).where(eq(decisions.dedupeKey, hostWarningAlertKey(KEY)));
    await t.pass(10);
    await answer(card!.id, "Not a problem: the idle copy.");
    expect(await t.pass(31)).toEqual([]);
    expect(await ownerCards()).toHaveLength(0);
  });
});

describe("idle_slots_owner follows the CEO's card (BOS-3397)", () => {
  let projectId: string;
  let ivyId: string;
  beforeEach(async () => {
    const [p] = await db.insert(projects).values({ companyId, name: "App" }).returning();
    projectId = p!.id;
    await db.insert(agents).values({ companyId, name: "Boss", role: "ceo", agentKind: "claude" });
    const [ivy] = await db.insert(agents).values({ companyId, name: "Ivy", role: "worker", agentKind: "claude" }).returning();
    ivyId = ivy!.id;
    await db.insert(tickets).values({ companyId, projectId, title: "Next", systemState: "ready", assigneeAgentId: ivyId });
  });
  // The ledger's stand-in (BOS-3345): a fault becomes an open card under its fold key, with its closers, stamped with the clock's time.
  const sweep = (mins: number) => {
    const now = at(mins);
    const fault = async (f: DetectedFault) =>
      insertCard(() => now)({ question: f.evidence, dedupeKey: faultFoldKey(f.companyId, f.key), clearWhen: [f.clearWhen].flat() });
    return idleSlotsSweep(db, { fault, now: () => now });
  };
  // The stretch's clock starts at the first sweep (minute 0).
  const ceoKey = () => faultFoldKey(companyId, idleSlotsStretchKey(companyId, at(0).toISOString()));
  const ownerNotices = () => db.select().from(decisions).where(eq(decisions.dedupeKey, faultFoldKey(companyId, idleSlotsStretchOwnerKey(companyId, at(0).toISOString()))));

  it("raises the notice 30 minutes after the CEO's card while nothing names the cause, with its handling in the text", async () => {
    await sweep(0).run();
    expect((await sweep(15).run()).raised).toBe(1); // the CEO's card
    expect((await sweep(44).run()).raised).toBe(0);
    expect((await sweep(45).run()).raised).toBe(1);
    const [n] = await ownerNotices();
    expect(n!.question).toContain("Nobody has looked yet.");
    expect(clearWhenOf(n!.context)).toEqual(expect.arrayContaining([{ kind: "idleSlotsGone", companyId }, expect.objectContaining({ kind: "ceoCardAnswered" })]));
    expect((await sweep(60).run()).raised).toBe(0);
  });

  it("is not raised when an open ticket carries the cause word, and goes when one appears later", async () => {
    await sweep(0).run();
    await sweep(15).run();
    await db.insert(tickets).values({ companyId, projectId, title: `Why nothing runs (${IDLE_SLOTS_CAUSE})`, systemState: "in_progress", assigneeAgentId: ivyId });
    expect((await sweep(45).run()).raised).toBe(0);
    expect(await ownerNotices()).toHaveLength(0);
  });

  it("withdraws a notice that is out once a ticket names the cause, and closes it when the CEO answers the card", async () => {
    await sweep(0).run();
    await sweep(15).run();
    await sweep(45).run();
    expect(await ownerNotices()).toHaveLength(1);
    const [t] = await db.insert(tickets).values({ companyId, projectId, title: "Fix", body: `about ${IDLE_SLOTS_CAUSE}`, systemState: "in_progress", assigneeAgentId: ivyId }).returning();
    await sweep(46).run();
    expect(await ownerNotices()).toHaveLength(0);
    await db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, t!.id));
    // The ticket is done: the notice may be raised again, then the CEO answers the card and the closer takes it back.
    await sweep(47).run();
    expect(await ownerNotices()).toHaveLength(1);
    const [card] = await db.select().from(decisions).where(eq(decisions.dedupeKey, ceoKey()));
    await answer(card!.id);
    const closer = alertClearing(db, { isConnected: () => false, hasRoom: async () => true, now: () => at(48) });
    expect(await closer.check()).toBe(1);
    expect(await ownerNotices()).toHaveLength(0);
  });
});

describe("the pieces", () => {
  it("handlingLine names the answer, the ticket and its assignee, or that nobody has looked", () => {
    expect(handlingLine({})).toBe("Nobody has looked yet.");
    expect(handlingLine({ ceoRan: false })).toContain("no run of the CEO has started");
    expect(handlingLine({ answer: "Restarted it." })).toBe('The CEO answered: "Restarted it.".');
    expect(handlingLine({ ticket: { ref: "BOS-9", title: "Fix it", agent: "Zebedee", startedAt: "2026-12-02T18:30:00Z" } })).toBe('BOS-9 "Fix it" is open for it, with Zebedee, work started 18:30 UTC.');
    expect(handlingLine({ ticket: { ref: "BOS-9", title: "Fix it", agent: null } })).toBe('BOS-9 "Fix it" is open for it, not assigned to anyone yet.');
  });

  it("ceoCardAnswered holds while the card is open and lets go when it is answered, withdrawn or gone", async () => {
    const card = await insertCard(() => T0)({ question: "q", dedupeKey: "k1", clearWhen: [] });
    expect(await ceoCardAnsweredReason(db, card!.id)).toBeNull();
    await answer(card!.id);
    expect(await ceoCardAnsweredReason(db, card!.id)).toContain("answered");
    await db.update(decisions).set({ status: "withdrawn" }).where(eq(decisions.id, card!.id));
    expect(await ceoCardAnsweredReason(db, card!.id)).toContain("withdrawn");
    expect(await ceoCardAnsweredReason(db, "00000000-0000-4000-8000-000000000000")).toContain("no longer on record");
    expect(clearWhenOf({ clearWhen: [{ kind: "ceoCardAnswered", decisionId: "x" }, { kind: "ceoCardAnswered" }] })).toEqual([{ kind: "ceoCardAnswered", decisionId: "x" }]);
  });

  it("openTicketNaming finds an open ticket by its key in the title or the body, not a done one, and only in the company asked", async () => {
    const [p] = await db.insert(projects).values({ companyId, name: "App" }).returning();
    const [other] = await db.insert(companies).values({ name: "Other" }).returning();
    const [done] = await db.insert(tickets).values({ companyId, projectId: p!.id, title: `Old ${KEY}`, systemState: "done" }).returning();
    expect(await openTicketNaming(db, KEY)).toBeNull();
    await db.insert(tickets).values({ companyId, projectId: p!.id, title: "Other thing", body: `see ${KEY}`, systemState: "in_progress" });
    expect((await openTicketNaming(db, KEY))?.title).toBe("Other thing");
    expect(await openTicketNaming(db, KEY, other!.id)).toBeNull();
    expect(done).toBeTruthy();
  });

  it("every alert kind ending in _owner says which CEO card it follows, or why it starts with the owner", () => {
    const names = Object.keys(ALERT_KINDS).filter((k) => k.endsWith("_owner"));
    expect(names).toEqual(expect.arrayContaining(["host_warning_owner", "idle_slots_owner"]));
    for (const k of names) {
      const row = ALERT_KINDS[k as keyof typeof ALERT_KINDS] as { followsCeoCard?: string; startsWithOwner?: string };
      if (row.followsCeoCard) {
        // The card it follows is a CEO-tier kind of its own.
        expect((ALERT_KINDS as Record<string, { topRung: string }>)[row.followsCeoCard]?.topRung, k).toBe("ceo");
        expect(row.startsWithOwner, k).toBeUndefined();
      } else {
        expect(row.startsWithOwner?.length ?? 0, `${k} must set followsCeoCard or startsWithOwner`).toBeGreaterThan(20);
      }
    }
  });
});
