// BOS-4470: how the server asks the runner for a trial merge. A sweep step has one time budget for all its requests, an answer
// cut short still counts for the tickets it reached, an older runner never says "clean", and the "no agent can review" sweep
// stops asking (and raises no card) once its time is used up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { RunnerCommand } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { agents, companies, decisions, projects, runners, tickets } from "../src/db/schema.js";
import { lineEvent } from "../src/services/merge-line.js";
import { sweepNoReviewerCards } from "../src/services/signoff.js";
import { TRIAL_REQUEST_MS, TRIAL_STEP_BUDGET_MS, trialBatch, trialWithin, type TrialRunners } from "../src/services/trial-clash.js";
import { fakeTrialRunner } from "./helpers/trial-runner.js";

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
let companyId: string;
let projectId: string;
let devId: string;

beforeEach(async () => {
  ({ db, close } = await openPglite());
  companyId = (await db.insert(companies).values({ name: "App Co" }).returning())[0]!.id;
  projectId = (await db.insert(projects).values({ companyId, name: "Customer app" }).returning())[0]!.id;
  devId = (await db.insert(agents).values({ companyId, name: "Dev", role: "worker", agentKind: "claude" } as never).returning())[0]!.id;
});
afterEach(async () => {
  vi.useRealTimers();
  await close();
});

const mk = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) => (await db.insert(tickets).values({ companyId, projectId, title, ...over }).returning())[0]!.id;

describe("one time budget for a step's trial merges", () => {
  it("each request waits at most what is left, and none reaches the runner once nothing is", async () => {
    const waits: Array<number | undefined> = [];
    let clock = 0;
    const base: TrialRunners = {
      isConnected: () => true,
      can: () => true,
      request: async (_id, _build, timeoutMs) => {
        waits.push(timeoutMs);
        clock += 6_000;
        return undefined as never;
      },
    };
    const within = trialWithin(base, TRIAL_STEP_BUDGET_MS, () => clock);
    const ask = () => within.request("r", () => ({}) as RunnerCommand, TRIAL_REQUEST_MS);
    for (let i = 0; i < 3; i++) await ask();
    expect(waits).toEqual([15_000, 9_000, 3_000]);
    await expect(ask()).rejects.toThrow("time for trial merges is used up");
    expect(waits).toHaveLength(3);
  });
});

describe("what a batch's answer says", () => {
  it("an answer cut short counts for the tickets it reached; the rest are missing, not unreadable", async () => {
    const [b, c, a] = [await mk("Held 1"), await mk("Held 2"), await mk("Ahead")];
    const [r] = await db.insert(runners).values({ companyId, tokenHash: "t" }).returning();
    let n = 0;
    const svc: TrialRunners = {
      isConnected: (id) => id === r!.id,
      can: (_id, f) => f === "trial-merge",
      request: async () => {
        if (++n > 1) throw new Error("The runner didn't answer in time.");
        return { done: false, fetched: true, items: [{ ticketId: b, head: "f".repeat(40), mainClash: [], ahead: [{ ticketId: a, result: "clean", files: [] }] }] } as never;
      },
    };
    const items = [b, c].map((ticketId) => ({ ticketId, ahead: [a] }));
    expect(await trialBatch(db, svc, companyId, projectId, items, true)).toEqual([{ ticketId: b, clashes: [], clean: [a], unreadable: [] }]);
    // Nothing answered at all is "no answer".
    expect(await trialBatch(db, svc, companyId, projectId, items, true)).toBeNull();
  });

  it("an older runner names the clashes it found and calls nothing clean", async () => {
    const [b, a1, a2] = [await mk("Held"), await mk("Clashes"), await mk("Not listed")];
    const [r] = await db.insert(runners).values({ companyId, tokenHash: "t" }).returning();
    const svc: TrialRunners = {
      isConnected: (id) => id === r!.id,
      can: (_id, f) => f === "merge-conflicts",
      request: async () => ({ conflicts: [{ ticketId: a1, clashes: true, files: ["app.ts"] }] }) as never,
    };
    expect(await trialBatch(db, svc, companyId, projectId, [{ ticketId: b, ahead: [a1, a2] }], true)).toEqual([{ ticketId: b, clashes: [{ ticketId: a1, files: ["app.ts"] }], clean: [], unreadable: [a2] }]);
  });
});

describe('the "no agent can review" sweep with a runner that hangs', () => {
  it("stops at the first ticket that used the time up: one request, and no card for the tickets it didn't get to", async () => {
    const longAgo = new Date(Date.now() - 60 * 60_000);
    const files = ["app.ts"];
    const ahead = await mk("Approved", { systemState: "review", diffFiles: files, pullRequestUrl: "https://example.com/pr/1" });
    await lineEvent(db, { id: ahead, companyId }, { event: "approved", by: "Reviewer" });
    for (let i = 0; i < 3; i++) await mk(`Waiting ${i}`, { systemState: "review", diffFiles: files, assigneeAgentId: devId, stateChangedAt: longAgo });
    const trial = await fakeTrialRunner(db, companyId, () => []);
    vi.useFakeTimers({ toFake: ["Date"] });
    // The runner takes the whole of the step's time and then fails, as a hanging one does.
    trial.setGate(async () => {
      vi.setSystemTime(Date.now() + TRIAL_STEP_BUDGET_MS);
      throw new Error("The runner didn't answer in time.");
    });

    await sweepNoReviewerCards(db, undefined, undefined, trial);

    expect(trial.requests).toHaveLength(1);
    expect(trial.requests[0]!.timeoutMs).toBeLessThanOrEqual(TRIAL_STEP_BUDGET_MS);
    const cards = await db.select({ q: decisions.question }).from(decisions).where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open")));
    // The one ticket it asked about gets its card as before (no answer never holds); the other two wait for the next pass.
    expect(cards.filter((c) => c.q.includes("No agent can review it"))).toHaveLength(1);
  });
});
