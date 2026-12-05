// BOS-3671: the known-failures record. A failed check's signature (the BOS-3247 failure key, paths cut to file names) matches a
// cause and fix an agent recorded, and the bounce says "Seen before" in one line. These cover the signature rule, the record's
// 500-row ceiling with its CEO alert and its 90-day drop, and the pre-review bounce with and without a record.
import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { activity, agents, checkJobs, checkResults, companies, failureSignatures, knownFailures, projects, tickets } from "../src/db/schema.js";
import { CHECK_FAILURE_KIND, ciFailureKey, logFailureKey } from "../src/services/check-failure-key.js";
import { checkHoldService } from "../src/services/check-hold.js";
import { FLAKE_RETRY_KIND } from "../src/services/ci-flake.js";
import { failureKeyFor, KNOWN_FAILURES_DAYS, KNOWN_FAILURES_FULL_KIND, KNOWN_FAILURES_MAX, knownFailureSignature, matchKnownFailure, recordKnownFailure, seenBeforeLine } from "../src/services/known-failures.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

const DAY = 24 * 3_600_000;

/** A quick check's log tail: the failed step, then a typecheck error naming a file in this ticket's checkout. */
const typecheckLog = (o: { uuid: string; line: number; hash: string; time: string; name: string }) =>
  [
    `check-quick: started ${o.time} on commit ${o.hash}`,
    "FAIL  typecheck (exit 2)",
    `/home/node/workspaces/tickets/${o.uuid}/apps/server/src/services/limit.ts(${o.line},7): error TS2304: Cannot find name '${o.name}'.`,
    `check-quick: 1 step failed after ${o.line * 3} s`,
  ].join("\n");

async function setup() {
  const { db } = await shared;
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}`, ticketPrefix: "BOS" } as never).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const [a] = await db.insert(agents).values({ companyId: co!.id, name: "Author", role: "worker", agentKind: "claude" } as never).returning();
  const [ceo] = await db.insert(agents).values({ companyId: co!.id, name: "Boss", role: "ceo", agentKind: "claude" } as never).returning();
  let n = 3600;
  const ticket = async (patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "T", number: ++n, assigneeAgentId: a!.id, systemState: "review", ...patch } as never).returning())[0]!;
  const woken: Array<{ agentId: string; ticketId: string; note: string }> = [];
  const hold = checkHoldService(db, { openReviews: async () => undefined, wake: async (agentId, w) => void woken.push({ agentId, ticketId: w.ticketId, note: w.note }) });
  const failedJob = (ticketId: string, logTail: string) =>
    db.insert(checkJobs).values({ companyId: co!.id, projectId: p!.id, ticketId, kind: "pre_review", scope: "quick", commit: "headcommit1", tree: `tree-${Math.random()}`, state: "failed", reason: "typecheck failed", logTail }).returning().then((r) => r[0]!);
  return { db, co: co!.id, agent: a!.id, ceo: ceo!.id, ticket, hold, woken, failedJob };
}

describe("the failure signature", () => {
  it("is the same for two failing lines that differ only in path, hash, time or number", () => {
    const a = logFailureKey(typecheckLog({ uuid: "11111111-2222-4333-8444-555555555555", line: 12, hash: "3f9a2b1c7d", time: "09:14:02", name: "LIMIT" }))!.key;
    const b = logFailureKey(typecheckLog({ uuid: "99999999-8888-4777-9666-555555555555", line: 40, hash: "0b1c2d3e4f5a6b7c", time: "23:59:59", name: "LIMIT" }))!.key;
    expect(knownFailureSignature(a)).toBe(knownFailureSignature(b));
    // The checkout's path is gone, the file name stays.
    expect(knownFailureSignature(a)).toContain("limit.ts");
    expect(knownFailureSignature(a)).not.toContain("/home/node");
    // A checkout path that normaliseFailure leaves whole (no uuid in it) is cut to the file name too.
    expect(knownFailureSignature("check-step:vitest:error at /srv/agent-one/repo/apps/web/test/a.test.ts:<n>")).toBe(knownFailureSignature("check-step:vitest:error at /data/other/apps/web/test/a.test.ts:<n>"));
  });

  it("differs for two different assertions, and for two different test files", () => {
    const a = logFailureKey(typecheckLog({ uuid: "11111111-2222-4333-8444-555555555555", line: 12, hash: "3f9a2b1c7d", time: "09:14:02", name: "LIMIT" }))!.key;
    const b = logFailureKey(typecheckLog({ uuid: "11111111-2222-4333-8444-555555555555", line: 12, hash: "3f9a2b1c7d", time: "09:14:02", name: "WINDOW" }))!.key;
    expect(knownFailureSignature(a)).not.toBe(knownFailureSignature(b));
    const x = ciFailureKey({ workflow: "ci", job: "check", step: "test", test: "apps/server/test/a.test.ts > waits for the port" }).key;
    const y = ciFailureKey({ workflow: "ci", job: "check", step: "test", test: "apps/server/test/b.test.ts > waits for the port" }).key;
    expect(knownFailureSignature(x)).not.toBe(knownFailureSignature(y));
    // GitHub's "ci / job / step" separators are not paths.
    expect(knownFailureSignature(x)).toContain("ci:ci / check / test");
  });

  it("reads as one line naming the cause, the fix and the ticket that found it", () => {
    expect(seenBeforeLine({ signature: "s", cause: "The runner ran out of disk", fix: "Freed the pnpm store", foundRef: "BOS-12" })).toBe("Seen before: The runner ran out of disk. Fix: Freed the pnpm store. Found on BOS-12.");
  });
});

describe("the record's ceiling", () => {
  it("drops the signature matched longest ago when a 501st is recorded, and wakes the CEO once a day", async () => {
    const s = await setup();
    const t = await s.ticket();
    const base = Date.parse("2026-12-01T00:00:00Z");
    // 500 records, each last matched a minute after the one before; row 0 is the oldest.
    await s.db.insert(knownFailures).values(
      Array.from({ length: KNOWN_FAILURES_MAX }, (_, i) => ({ companyId: s.co, signature: `check-step:vitest:failure number ${"x".repeat(i % 7)} ${i.toString(36)}`, cause: "c", fix: "f", lastMatchedAt: new Date(base + i * 60_000) })),
    );
    // The oldest by creation but matched recently is kept: the drop goes by last match.
    await s.db.update(knownFailures).set({ lastMatchedAt: new Date(base + 10 * DAY) }).where(eq(knownFailures.signature, `check-step:vitest:failure number  0`));
    const wakes: Array<{ ceo: string; note: string }> = [];
    const wakeCeo = async (ceo: string, note: string) => void wakes.push({ ceo, note });
    const now = new Date(base + 11 * DAY);
    const r = await recordKnownFailure(s.db, { companyId: s.co, key: "check-step:typecheck:new failure", cause: "c", fix: "f", foundTicketId: t.id, agentId: s.agent, now }, { wakeCeo });
    const left = await s.db.select({ signature: knownFailures.signature }).from(knownFailures).where(eq(knownFailures.companyId, s.co));
    expect(left).toHaveLength(KNOWN_FAILURES_MAX);
    expect(r.dropped).toEqual([`check-step:vitest:failure number x 1`]);
    expect(left.map((l) => l.signature)).toContain("check-step:vitest:failure number  0");
    expect(left.map((l) => l.signature)).toContain("check-step:typecheck:new failure");
    expect(r.ceoWoken).toBe(true);
    expect(wakes).toEqual([{ ceo: s.ceo, note: expect.stringContaining(`passed ${KNOWN_FAILURES_MAX} rows (${KNOWN_FAILURES_MAX + 1})`) }]);
    // A second overflow the same day is recorded as activity but does not wake the CEO again.
    const r2 = await recordKnownFailure(s.db, { companyId: s.co, key: "check-step:typecheck:another failure", cause: "c", fix: "f", foundTicketId: t.id, agentId: s.agent, now: new Date(now.getTime() + 60_000) }, { wakeCeo });
    expect(r2).toMatchObject({ ceoWoken: false, dropped: [expect.any(String)] });
    expect(wakes).toHaveLength(1);
    expect(await s.db.select().from(activity).where(eq(activity.kind, KNOWN_FAILURES_FULL_KIND))).toHaveLength(2);
  });

  it("drops a signature not matched in 90 days, and a match keeps one alive", async () => {
    const s = await setup();
    const t = await s.ticket();
    const now = new Date("2026-12-05T12:00:00Z");
    const old = new Date(now.getTime() - (KNOWN_FAILURES_DAYS + 1) * DAY);
    const recent = new Date(now.getTime() - (KNOWN_FAILURES_DAYS - 1) * DAY);
    await s.db.insert(knownFailures).values([
      { companyId: s.co, signature: "check-step:a:stale", cause: "c", fix: "f", foundTicketId: t.id, lastMatchedAt: old },
      { companyId: s.co, signature: "check-step:a:fresh", cause: "c", fix: "f", foundTicketId: t.id, lastMatchedAt: recent },
    ]);
    expect(await matchKnownFailure(s.db, s.co, "check-step:a:stale", now)).toBeNull();
    expect(await matchKnownFailure(s.db, s.co, "check-step:a:fresh", now)).toMatchObject({ cause: "c", fix: "f", foundRef: `BOS-${(await s.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.number}` });
    const rows = await s.db.select().from(knownFailures).where(eq(knownFailures.companyId, s.co));
    expect(rows.map((r) => r.signature)).toEqual(["check-step:a:fresh"]);
    expect(rows[0]!.lastMatchedAt.getTime()).toBe(now.getTime());
  });
});

describe("the bounce message before review", () => {
  const log = typecheckLog({ uuid: "11111111-2222-4333-8444-555555555555", line: 12, hash: "3f9a2b1c7d", time: "09:14:02", name: "LIMIT" });
  const laterLog = typecheckLog({ uuid: "99999999-8888-4777-9666-555555555555", line: 31, hash: "a0b1c2d3e4", time: "17:40:11", name: "LIMIT" });

  it("gains one Seen before line after the signature is recorded, naming the cause, the fix and the ticket that found it", async () => {
    const s = await setup();
    const found = await s.ticket({ systemState: "in_progress" });
    const job = await s.failedJob(found.id, log);
    // The ticket's own failure was keyed when it failed (BOS-3247's activity row); record_failure reads that key by job.
    await s.db.insert(activity).values({ companyId: s.co, ticketId: found.id, kind: CHECK_FAILURE_KIND, summary: "A check failed", detail: { key: logFailureKey(log)!.key, source: "pre_review", files: [], jobId: job.id } });
    const key = await failureKeyFor(s.db, s.co, found.id, job.id);
    expect(key).toBe(logFailureKey(log)!.key);
    await recordKnownFailure(s.db, { companyId: s.co, key: key!, cause: "The shared types package was not built before the typecheck", fix: "Run the shared build first in check-quick", foundTicketId: found.id, agentId: s.agent });

    const t = await s.ticket({ checkHoldAt: new Date() });
    await s.failedJob(t.id, laterLog);
    expect(await s.hold.settle(t.id)).toBe("bounced");
    const note = s.woken.find((w) => w.ticketId === t.id)!.note;
    expect(note.split("Seen before:")).toHaveLength(2);
    expect(note).toContain(`Seen before: The shared types package was not built before the typecheck. Fix: Run the shared build first in check-quick. Found on BOS-${found.number}.`);
  });

  it("is today's message, unchanged, when no record matches", async () => {
    const s = await setup();
    const other = await s.ticket({ systemState: "in_progress" });
    await recordKnownFailure(s.db, { companyId: s.co, key: "check-step:typecheck:some other failure", cause: "c", fix: "f", foundTicketId: other.id, agentId: s.agent });
    const t = await s.ticket({ checkHoldAt: new Date() });
    const job = await s.failedJob(t.id, laterLog);
    expect(await s.hold.settle(t.id)).toBe("bounced");
    const note = s.woken.find((w) => w.ticketId === t.id)!.note;
    expect(note).toBe(`You handed this ticket in, and Boss Man ran its quick check. The quick check of ${job.commit.slice(0, 8)} failed: typecheck failed\n\nIt is back in In progress and no reviewer was woken. Fix it, commit, and move it to review again.\n\nEnd of the log:\n${laterLog}`);
  });

  it("leaves existing failure rows and flake rows as they were, with no Seen before line until a record matches", async () => {
    const s = await setup();
    const t = await s.ticket({ checkHoldAt: new Date() });
    // Rows written before this change: a BOS-3247 failure key, a loop-detection signature, a GitHub flake retry.
    await s.db.insert(activity).values({ companyId: s.co, ticketId: t.id, kind: CHECK_FAILURE_KIND, summary: "A check failed", detail: { key: logFailureKey(log)!.key, source: "pre_review", files: [] } });
    await s.db.insert(failureSignatures).values({ companyId: s.co, ticketId: t.id, signature: "sig", sample: log });
    await s.db.insert(checkResults).values({ companyId: s.co, ticketId: t.id, sha: "c".repeat(40), kind: FLAKE_RETRY_KIND, passed: true, detail: "apps/server/test/a.test.ts" });
    const before = { a: await s.db.select().from(activity).where(eq(activity.ticketId, t.id)), f: await s.db.select().from(failureSignatures).where(eq(failureSignatures.ticketId, t.id)), r: await s.db.select().from(checkResults).where(eq(checkResults.ticketId, t.id)) };
    await s.failedJob(t.id, laterLog);
    expect(await s.hold.settle(t.id)).toBe("bounced");
    expect(s.woken.find((w) => w.ticketId === t.id)!.note).not.toContain("Seen before");
    expect(await s.db.select().from(failureSignatures).where(eq(failureSignatures.ticketId, t.id))).toEqual(before.f);
    expect(await s.db.select().from(checkResults).where(eq(checkResults.ticketId, t.id))).toEqual(before.r);
    expect((await s.db.select().from(activity).where(eq(activity.ticketId, t.id))).filter((r) => before.a.some((b) => b.id === r.id))).toEqual(before.a);
    expect(await s.db.select().from(knownFailures).where(eq(knownFailures.companyId, s.co))).toEqual([]);

    // Once a record matches, the same kind of bounce gains the line.
    await recordKnownFailure(s.db, { companyId: s.co, key: (await failureKeyFor(s.db, s.co, t.id))!, cause: "c", fix: "f", foundTicketId: t.id, agentId: s.agent });
    await s.db.update(tickets).set({ systemState: "review", checkHoldAt: new Date() }).where(eq(tickets.id, t.id));
    await s.failedJob(t.id, log);
    expect(await s.hold.settle(t.id)).toBe("bounced");
    expect(s.woken.filter((w) => w.ticketId === t.id).at(-1)!.note).toContain("Seen before: c. Fix: f.");
  });
});
