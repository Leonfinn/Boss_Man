// BOS-3671: the known-failures record. A failed check's signature (the failed step and what failed there) matches a cause and fix
// an agent recorded, and the bounce says "Seen before" in one line. These cover the signature rule, the record's 500-row ceiling
// with its CEO alert and its 90-day drop, and the pre-review bounce with and without a record.
import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { activity, agents, checkJobs, checkResults, companies, failureSignatures, knownFailures, projects, tickets } from "../src/db/schema.js";
import { CHECK_FAILURE_KIND, logFailureKey } from "../src/services/check-failure-key.js";
import { checkHoldService } from "../src/services/check-hold.js";
import { FLAKE_RETRY_KIND } from "../src/services/ci-flake.js";
import { ciSignature, logSignature } from "../src/services/known-failure-signature.js";
import { failureSignatureFor, KNOWN_FAILURES_DAYS, KNOWN_FAILURES_FULL_KIND, KNOWN_FAILURES_MAX, matchKnownFailure, recordKnownFailure, seenBeforeLine } from "../src/services/known-failures.js";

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

/** What check-quick really prints for a failed step: its last lines indented by six, then the steps after it and its closing line. */
const quickLog = (step: string, output: string[]) =>
  ["PASS  merge check: merges cleanly", `FAIL  ${step} (exit 1)`, ...output.map((l) => `      ${l}`), "PASS  migration lint", "SKIP  web build (no web code changed)", "check-quick: FAILED"].join("\n");

const shellcheckOutput = (file: string, line: number, code: string, code2: string) => [
  "",
  `In ${file} line ${line}:`,
  code,
  `${" ".repeat(5)}^---^ ${code2}`,
  "",
  "For more information:",
  `  https://www.shellcheck.net/wiki/${code2.split(" ")[0]}`,
];

const vitestOutput = (test: string, message: string) => [
  " RUN  v3.2.4 /srv/checkout/apps/server",
  ` ❯ test/port.test.ts (3 tests | 1 failed) 812ms`,
  "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯",
  ` FAIL  test/port.test.ts > ${test}`,
  message,
  " ❯ test/port.test.ts:41:22",
  " Test Files  1 failed (1)",
  "      Tests  1 failed | 2 passed (3)",
];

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
  const log = { uuid: "11111111-2222-4333-8444-555555555555", line: 12, hash: "3f9a2b1c7d", time: "09:14:02", name: "LIMIT" };

  it("is the same for two failing lines that differ only in path, hash, time or number", () => {
    const a = logSignature(typecheckLog(log))!;
    expect(a).toBe(logSignature(typecheckLog({ uuid: "99999999-8888-4777-9666-555555555555", line: 40, hash: "0b1c2d3e4f5a6b7c", time: "23:59:59", name: "LIMIT" })));
    // The checkout's path is gone, the file name stays.
    expect(a).toContain("limit.ts");
    expect(a).not.toContain("/home/node");
    // A checkout path with no uuid in it is cut to the file name too.
    const at = (dir: string) => logSignature(quickLog("vitest", [`Error: cannot read ${dir}/apps/web/dist/index.html`]));
    expect(at("/srv/agent-one/repo")).toBe(at("/data/other"));
  });

  it("differs for two different assertions, and for two different test files", () => {
    expect(logSignature(typecheckLog(log))).not.toBe(logSignature(typecheckLog({ ...log, name: "WINDOW" })));
    const x = ciSignature({ workflow: "ci", job: "check", step: "test", test: "apps/server/test/a.test.ts > waits for the port" });
    const y = ciSignature({ workflow: "ci", job: "check", step: "test", test: "apps/server/test/b.test.ts > waits for the port" });
    expect(x).not.toBe(y);
    // GitHub's "ci / job / step" separators are not paths.
    expect(x).toContain("ci:ci / check / test");
  });

  it("differs for one test failing on two different messages, and is the same for the same message", () => {
    const sig = (message: string) => logSignature(quickLog("related tests", vitestOutput("port > opens the port", message)));
    const missing = sig("AssertionError: expected undefined to be 'ready'");
    expect(missing).toContain("port.test.ts > port > opens the port");
    expect(missing).not.toBe(sig("Error: Test timed out in 5000ms."));
    expect(sig("Error: Test timed out in 5000ms.")).toBe(sig("Error: Test timed out in 15000ms."));
    // Long messages that differ only near the end stay apart.
    const long = "AssertionError: expected the page to say ".padEnd(400, "the same words ");
    expect(sig(`${long} apples`)).not.toBe(sig(`${long} pears`));
  });

  it("takes a step with no error line from its own output, so unrelated ShellCheck, guard and merge failures never share one", () => {
    const quoting = quickLog("shellcheck", shellcheckOutput("scripts/backup.sh", 12, "cp $src /backup", "SC2086 (info): Double quote to prevent globbing and word splitting."));
    const unused = quickLog("shellcheck", shellcheckOutput("deploy/start.sh", 40, "port=80", "SC2034 (warning): port appears unused. Verify use (or export if used externally)."));
    const ratchetA = quickLog("test lines ratchet", ["test/a.test.ts:12  bare sleep outside a polling loop", "check-test-lines: 1 new hit"]);
    const ratchetB = quickLog("test lines ratchet", ["test/b.test.ts:90  hidden stderr on a test step", "check-test-lines: 1 new hit"]);
    const clash = quickLog("merge check", ["CONFLICT (content): Merge conflict in apps/server/src/app.ts", "Automatic merge failed; fix conflicts and then commit the result."]);
    const clash2 = quickLog("merge check", ["CONFLICT (content): Merge conflict in apps/web/src/App.tsx", "Automatic merge failed; fix conflicts and then commit the result."]);
    const logs = [quoting, unused, ratchetA, ratchetB, clash, clash2];
    const signatures = logs.map(logSignature);
    expect(signatures).not.toContain(null);
    expect(new Set(signatures).size).toBe(logs.length);
    for (const s of signatures) expect(s).not.toContain("check-quick: failed");
    // The same failure on another ticket, with the line moved, is still the same one.
    expect(logSignature(quickLog("shellcheck", shellcheckOutput("scripts/backup.sh", 31, "cp $src /backup", "SC2086 (info): Double quote to prevent globbing and word splitting.")))).toBe(signatures[0]);
  });

  it("is null when the log shows only that something failed", () => {
    const vague = [
      "",
      "check-quick: FAILED",
      quickLog("shellcheck", []),
      quickLog("typecheck", ["ELIFECYCLE  Command failed with exit code 2."]),
      quickLog("related tests", [" Test Files  1 failed | 3 passed (4)"]),
      "[Earlier in the log: FAIL  typecheck (exit 2)]\n\ncheck-quick: 1 step failed after 31 s",
    ];
    for (const l of vague) expect(logSignature(l), JSON.stringify(l)).toBeNull();
    expect(ciSignature({ workflow: "ci", job: "check", step: "test", test: null })).toBeNull();
    expect(ciSignature({ workflow: "ci", job: "check", step: "test", test: "Process completed with exit code 1." })).toBeNull();
  });

  it("reads as one line naming the cause, the fix and the ticket that found it", () => {
    expect(seenBeforeLine({ cause: "The runner ran out of disk", fix: "Freed the pnpm store", foundRef: "BOS-12" })).toBe("Seen before: The runner ran out of disk. Fix: Freed the pnpm store. Found on BOS-12.");
  });
});

describe("the record's ceiling", () => {
  it("drops the signature matched longest ago when a 501st is recorded, and wakes the CEO once a day", async () => {
    const s = await setup();
    const t = await s.ticket();
    const now = new Date();
    const base = now.getTime() - 11 * DAY;
    // 500 records, each last matched a minute after the one before; row 0 is the oldest.
    await s.db.insert(knownFailures).values(
      Array.from({ length: KNOWN_FAILURES_MAX }, (_, i) => ({ companyId: s.co, signature: `check-step:vitest:failure number ${"x".repeat(i % 7)} ${i.toString(36)}`, cause: "c", fix: "f", lastMatchedAt: new Date(base + i * 60_000) })),
    );
    // The oldest by creation but matched recently is kept: the drop goes by last match.
    await s.db.update(knownFailures).set({ lastMatchedAt: new Date(base + 10 * DAY) }).where(eq(knownFailures.signature, `check-step:vitest:failure number  0`));
    const wakes: Array<{ ceo: string; note: string }> = [];
    const wakeCeo = async (ceo: string, note: string) => void wakes.push({ ceo, note });
    const r = await recordKnownFailure(s.db, { companyId: s.co, signature: "check-step:typecheck:new failure", cause: "c", fix: "f", foundTicketId: t.id, agentId: s.agent, now }, { wakeCeo });
    const left = await s.db.select({ signature: knownFailures.signature }).from(knownFailures).where(eq(knownFailures.companyId, s.co));
    expect(left).toHaveLength(KNOWN_FAILURES_MAX);
    expect(r.dropped).toEqual([`check-step:vitest:failure number x 1`]);
    expect(left.map((l) => l.signature)).toContain("check-step:vitest:failure number  0");
    expect(left.map((l) => l.signature)).toContain("check-step:typecheck:new failure");
    expect(r.ceoWoken).toBe(true);
    expect(wakes).toEqual([{ ceo: s.ceo, note: expect.stringContaining(`passed ${KNOWN_FAILURES_MAX} rows (${KNOWN_FAILURES_MAX + 1})`) }]);
    // A second overflow the same day is recorded as activity but does not wake the CEO again.
    const r2 = await recordKnownFailure(s.db, { companyId: s.co, signature: "check-step:typecheck:another failure", cause: "c", fix: "f", foundTicketId: t.id, agentId: s.agent, now: new Date(now.getTime() + 60_000) }, { wakeCeo });
    expect(r2).toMatchObject({ ceoWoken: false, dropped: [expect.any(String)] });
    expect(wakes).toHaveLength(1);
    expect(await s.db.select().from(activity).where(eq(activity.kind, KNOWN_FAILURES_FULL_KIND))).toHaveLength(2);
  });

  it("drops a signature not matched in 90 days, and a match keeps one alive", async () => {
    const s = await setup();
    const t = await s.ticket();
    const now = new Date();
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
    const read = await failureSignatureFor(s.db, s.co, found.id, job.id);
    expect(read).toEqual({ signature: logSignature(log) });
    const { signature } = read as { signature: string };
    // The cause and fix were typed over several lines; the bounce still gains exactly one.
    await recordKnownFailure(s.db, { companyId: s.co, signature, cause: "The shared types package was not built\n  before the typecheck", fix: "Run the shared build first\r\n\r\nin check-quick", foundTicketId: found.id, agentId: s.agent });

    const t = await s.ticket({ checkHoldAt: new Date() });
    await s.failedJob(t.id, laterLog);
    expect(await s.hold.settle(t.id)).toBe("bounced");
    const note = s.woken.find((w) => w.ticketId === t.id)!.note;
    expect(note.split("Seen before:")).toHaveLength(2);
    expect(note.split("\n")).toContain(`Seen before: The shared types package was not built before the typecheck. Fix: Run the shared build first in check-quick. Found on BOS-${found.number}.`);
  });

  it("does not show one ShellCheck failure's cause on another, nor record a failure that names nothing", async () => {
    const s = await setup();
    const found = await s.ticket({ systemState: "in_progress" });
    const job = await s.failedJob(found.id, quickLog("shellcheck", shellcheckOutput("scripts/backup.sh", 12, "cp $src /backup", "SC2086 (info): Double quote to prevent globbing and word splitting.")));
    const { signature } = (await failureSignatureFor(s.db, s.co, found.id, job.id)) as { signature: string };
    await recordKnownFailure(s.db, { companyId: s.co, signature, cause: "Unquoted variable", fix: "Quote it", foundTicketId: found.id, agentId: s.agent });
    const t = await s.ticket({ checkHoldAt: new Date() });
    await s.failedJob(t.id, quickLog("shellcheck", shellcheckOutput("deploy/start.sh", 40, "port=80", "SC2034 (warning): port appears unused.")));
    expect(await s.hold.settle(t.id)).toBe("bounced");
    expect(s.woken.find((w) => w.ticketId === t.id)!.note).not.toContain("Seen before");

    const vague = await s.failedJob(found.id, quickLog("shellcheck", []));
    expect(await failureSignatureFor(s.db, s.co, found.id, vague.id)).toBe("unspecific");
    expect(await failureSignatureFor(s.db, s.co, (await s.ticket()).id)).toBe("none");
  });

  it("is today's message, unchanged, when no record matches", async () => {
    const s = await setup();
    const other = await s.ticket({ systemState: "in_progress" });
    await recordKnownFailure(s.db, { companyId: s.co, signature: "check-step:typecheck:some other failure", cause: "c", fix: "f", foundTicketId: other.id, agentId: s.agent });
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
    const job = await s.failedJob(t.id, laterLog);
    expect(await s.hold.settle(t.id)).toBe("bounced");
    expect(s.woken.find((w) => w.ticketId === t.id)!.note).not.toContain("Seen before");
    expect(await s.db.select().from(failureSignatures).where(eq(failureSignatures.ticketId, t.id))).toEqual(before.f);
    expect(await s.db.select().from(checkResults).where(eq(checkResults.ticketId, t.id))).toEqual(before.r);
    expect((await s.db.select().from(activity).where(eq(activity.ticketId, t.id))).filter((r) => before.a.some((b) => b.id === r.id))).toEqual(before.a);
    expect(await s.db.select().from(knownFailures).where(eq(knownFailures.companyId, s.co))).toEqual([]);

    // Once a record matches, the same kind of bounce gains the line.
    const { signature } = (await failureSignatureFor(s.db, s.co, t.id, job.id)) as { signature: string };
    await recordKnownFailure(s.db, { companyId: s.co, signature, cause: "c", fix: "f", foundTicketId: t.id, agentId: s.agent });
    await s.db.update(tickets).set({ systemState: "review", checkHoldAt: new Date() }).where(eq(tickets.id, t.id));
    await s.failedJob(t.id, log);
    expect(await s.hold.settle(t.id)).toBe("bounced");
    expect(s.woken.filter((w) => w.ticketId === t.id).at(-1)!.note).toContain("Seen before: c. Fix: f.");
  });
});
