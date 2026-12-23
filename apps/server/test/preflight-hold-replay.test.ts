// BOS-4231 under the BOS-3955 replay rule: 24 hours of anonymised live check_jobs rows (19 Dec 2026, letters for ticket ids,
// no agent or host names; test/fixtures/check-line-19-dec.ts) replayed through the real check-hold service. The changed
// send-back rule is that a passed quick check whose pre-review GitHub CI cannot start (a refused push) keeps the ticket in
// review as Being checked instead of sending it back to In progress, while a failed quick check still sends it back.
import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { checkHoldService } from "../src/services/check-hold.js";
import { CHECK_QUEUE_MODE_KEY } from "../src/services/check-queue.js";
import type { PreflightHoldState } from "../src/services/ci-preflight.js";
import { DEC19_CHECK_ROWS } from "./fixtures/check-line-19-dec.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

describe("24h live check-line replay with a refused GitHub CI push (BOS-4231 / BOS-3955)", () => {
  it("keeps passed hand-ins held while the push is refused, sends real failures back, and releases them once the host answers", async () => {
    const { db } = await shared;
    await db.delete(checkJobs);
    await db.delete(settings);
    await db.insert(settings).values({ key: CHECK_QUEUE_MODE_KEY, value: "server" });
    const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
    const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
    await db.insert(runners).values({ companyId: co!.id, name: "r", tokenHash: `h${Math.random()}` } as never);
    const [a] = await db.insert(agents).values({ companyId: co!.id, name: "A", role: "worker", agentKind: "claude" } as never).returning();

    const ticketByLetter = new Map<string, string>();
    let num = 0;
    for (const row of DEC19_CHECK_ROWS) {
      if (ticketByLetter.has(row.who)) continue;
      const [tk] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `T-${row.who}`, number: ++num, assigneeAgentId: a!.id, systemState: "in_progress" } as never).returning();
      ticketByLetter.set(row.who, tk!.id);
    }

    const rows = DEC19_CHECK_ROWS.filter((r) => r.kind === "pre_review" && r.scope === "quick" && !r.reused && r.tree && r.outcome !== "running");
    expect(rows.length).toBeGreaterThan(20);
    const first = Date.parse(rows[0]!.queued);
    const last = Date.parse(rows[rows.length - 1]!.queued);
    expect(last - first).toBeGreaterThanOrEqual(20 * 3_600_000);
    // The refusal lasts the first half of the recorded day; after that GitHub answers again.
    const refusalEnds = first + (last - first) / 2;

    let ciState: PreflightHoldState = { state: "passed" };
    const opened: string[] = [];
    const bounced: string[] = [];
    const hold = checkHoldService(db, {
      openReviews: async (id) => void opened.push(id),
      wake: async (id) => void bounced.push(id),
      ci: async () => ciState,
    });

    let heldThroughRefusal = 0;
    let failedSentBack = 0;
    let released = 0;

    for (const [i, row] of rows.entries()) {
      const ticketId = ticketByLetter.get(row.who)!;
      const queuedAt = new Date(Date.parse(row.queued) + i);
      const endedAt = new Date(queuedAt.getTime() + Math.max(10, row.durationSec || 60) * 1000);
      const passed = row.outcome === "passed";
      await db.insert(checkJobs).values({
        companyId: co!.id,
        projectId: p!.id,
        ticketId,
        kind: "pre_review",
        scope: "quick",
        commit: `c-${i}-${row.tree}`,
        tree: row.tree,
        state: passed ? "passed" : row.outcome === "cancelled" ? "cancelled" : "failed",
        queuedAt,
        endedAt,
      } as never);
      // Each row is the ticket's hand-in: it is in review as Being checked when its quick check ends.
      await db.update(tickets).set({ systemState: "review", checkHoldAt: endedAt }).where(eq(tickets.id, ticketId));
      const refused = endedAt.getTime() < refusalEnds;
      ciState = refused ? { state: "deferred", detail: "GitHub refused Boss Man's git account or could not be reached: Your account is suspended." } : { state: "passed" };
      const result = await hold.settle(ticketId);
      if (!passed) {
        expect(result).toBe("bounced");
        failedSentBack++;
        continue;
      }
      if (refused) {
        // The changed rule: a real quick-check pass is kept, the ticket stays in review, and nobody is woken.
        expect(result).toBe("waiting");
        const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
        expect(t).toMatchObject({ systemState: "review" });
        expect(t!.checkHoldAt).not.toBeNull();
        heldThroughRefusal++;
      } else {
        expect(result).toBe("released");
        released++;
      }
    }

    expect(heldThroughRefusal).toBeGreaterThan(0);
    expect(failedSentBack).toBeGreaterThan(0);
    expect(released).toBeGreaterThan(0);

    // The host answers again: every ticket still held from the refused spell is released by the normal settle sweep.
    ciState = { state: "passed" };
    const stillHeld = await db.select({ id: tickets.id }).from(tickets).where(eq(tickets.systemState, "review"));
    for (const { id } of stillHeld) {
      const [t] = await db.select().from(tickets).where(eq(tickets.id, id));
      if (!t?.checkHoldAt) continue;
      expect(await hold.settle(id)).toBe("released");
    }
    const left = await db.select({ id: tickets.id, systemState: tickets.systemState, checkHoldAt: tickets.checkHoldAt }).from(tickets).where(eq(tickets.companyId, co!.id));
    expect(left.filter((t) => t.systemState === "review" && t.checkHoldAt)).toEqual([]);
  }, 60_000);
});
