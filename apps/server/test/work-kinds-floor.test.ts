// BOS-3538: what no choice about work outside tickets may change. With nothing saved every wake is the one it was; with
// everything turned down as far as it goes, chat, the owner, answers and an agent's own tickets still wake.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WAKE_REASON_KIND, WORK_KIND_ORDER, WORK_KIND_SWITCHES, type StepDown } from "@boss-man/shared";
import { agents, companies, settings, wakes } from "../src/db/schema.js";
import type { WakeInput } from "../src/services/scheduler.js";
import { DAY, workKindServer, type WorkKindServer } from "./helpers/work-kinds.js";

let s: WorkKindServer;
beforeEach(async () => {
  s = await workKindServer();
});
afterEach(async () => {
  await s.end();
});

const REASONS = Object.keys(WAKE_REASON_KIND);
/** The parts of a queued wake that decide when and how the agent is woken. */
const shape = (w: typeof wakes.$inferSelect | undefined) => w && { reason: w.reason, status: w.status, statusReason: w.statusReason, note: w.note, priority: w.priority, notBefore: w.notBefore, ticketId: w.ticketId, depth: w.causationDepth };

describe("with nothing saved", () => {
  for (const age of ["a fresh company", "a company from a year ago"])
    it(`queues the same wake for every reason as without the gate, for ${age}`, async () => {
      if (age !== "a fresh company") {
        await s.db.update(companies).set({ createdAt: new Date(s.at().getTime() - 365 * DAY) }).where(eq(companies.id, s.co.id));
        await s.watchdog.update(s.co.id, { scrumMasterAgentId: s.co.alex.id });
      }
      const runId = await s.runOf(s.co.sam.id);
      // A new agent for each call, so no wake joins another.
      const one = async (reason: string, extra: Partial<WakeInput>, gate?: { step: StepDown | null }) => {
        const [a] = await s.db.insert(agents).values({ companyId: s.co.id, name: "Worker", role: "worker", agentKind: "claude", model: "claude-sonnet-4-6" }).returning();
        const r = await s.notify(a!.id, { reason, note: `About ${reason}`, ...extra, ...(gate ? { gate } : {}) });
        return { outcome: r.outcome, wake: shape((await s.wakesFor(a!.id))[0]) };
      };
      const differ: string[] = [];
      for (const reason of REASONS) {
        const from = ["message", "nudge"].includes(reason) ? { causedByRunId: runId } : {};
        const card = [
          "engagement",
          "idle engagements",
          "update alert",
          "failed update",
          "host warning",
          "runner update: can't tell",
          "deploy left the server unchanged",
          "live commit not placed",
          "github security",
          "github alerts unreadable",
        ].includes(reason)
          ? { ownerCard: async () => true }
          : {};
        const gated = await one(reason, { ...from, ...card });
        const bypassed = await one(reason, { ...from, ...card }, { step: null });
        expect(gated.outcome, reason).not.toBe("stepped_down");
        if (JSON.stringify(gated) !== JSON.stringify(bypassed)) differ.push(`${reason}: ${JSON.stringify(gated)} not ${JSON.stringify(bypassed)}`);
      }
      expect(differ).toEqual([]);
      // Asking changed nothing either: no row was written for the company.
      expect(await s.savedRow(s.co.id)).toBeUndefined();
    });
});

describe("with everything turned down as far as it goes", () => {
  beforeEach(async () => {
    const lowest = Object.fromEntries(WORK_KIND_ORDER.filter((k) => WORK_KIND_SWITCHES[k].store === "row").map((k) => [k, WORK_KIND_SWITCHES[k].positions.at(-1)!.id]));
    // Straight into the database, with positions no save accepts as well: the floor doesn't rest on the refusals.
    await s.db.insert(settings).values({ key: `work_kinds:${s.co.id}`, value: { ...lowest, chat: "off", old_cards: "off", merge_line: "off", booked_checks: "off", ticket_work: "off", idle: "off" } });
  });

  it("the choices are in force: a plain message between two agents waits", async () => {
    expect(await s.notify(s.co.alex.id, { reason: "message", note: "Hello", causedByRunId: await s.runOf(s.co.sam.id) })).toMatchObject({ outcome: "stepped_down" });
  });

  it("every reason still wakes, but for the five the owner can turn down", async () => {
    const stepped: string[] = [];
    for (const reason of REASONS) {
      const [a] = await s.db.insert(agents).values({ companyId: s.co.id, name: "Worker", role: "worker", agentKind: "claude", model: "claude-sonnet-4-6" }).returning();
      if ((await s.notify(a!.id, { reason, note: `About ${reason}` })).outcome === "stepped_down") stepped.push(reason);
    }
    // Sent by nobody's run, a message is the owner's or Boss Man's, so it isn't here; nor is a request with no card to take its place.
    expect(stepped.sort()).toEqual(["retro", "wiki upkeep"]);
  });

  it("the owner's chat message, an answer to a card, and an agent's own next ticket all wake the agent", async () => {
    const chat = await s.req("POST", `/api/companies/${s.co.id}/chat`, { text: "How is it going?" });
    expect(chat.statusCode, chat.body).toBeLessThan(300);
    expect((await s.db.select().from(wakes).where(eq(wakes.reason, "owner_chat"))).length).toBeGreaterThan(0);
    const t = await s.ticket();
    for (const reason of ["decision answered", "idle slot"]) expect(await s.notify(s.co.alex.id, { reason, note: "Go on", ticketId: t.id }), reason).toMatchObject({ id: expect.any(String) });
    for (const reason of ["message", "nudge"]) expect(await s.notify(s.co.sam.id, { reason, note: "About the ticket", ticketId: t.id, causedByRunId: await s.runOf(s.co.alex.id) }), reason).toMatchObject({ id: expect.any(String) });
  });
});
