// BOS-4262: a gate fault no branch caused (refused push to the git host, runner disk/memory fault) holds the merge queue
// once under one shared-fault card instead of raising one merge-stuck card per ticket, and resumes automatically in order
// once a push or periodic probe succeeds with no owner step.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { SENIOR_DEV_TEMPLATE, type RunnerCommand, type WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, decisions, projects, reviewHolds, reviewHoldWaits, reviewRequests, settings, ticketDependencies, tickets } from "../src/db/schema.js";
import { GATE_FAULT_PROBE_MS, STANDING_GATE_FAULT, gateFaultKey } from "../src/services/gate-fault-hold.js";
import { ensureFaultHold, holdView } from "../src/services/review-holds.js";

const HEAD = "b".repeat(40);
const MERGE = "c".repeat(40);
const MIN = 60_000;

const PUSH_REFUSED_TOKEN =
  "Couldn't push the merge to main: remote: Permission to example/repo.git denied to bossman-bot.\nfatal: unable to access 'https://github.com/example/repo.git/': The requested URL returned error: 403";
const PUSH_REFUSED_BILLING =
  "Couldn't push the merge to main: remote: Your account has been locked due to billing issues.\nfatal: unable to access 'https://github.com/example/repo.git/': The requested URL returned error: 403";
const NON_FF =
  "Couldn't push the merge to main: To https://github.com/example/repo.git\n ! [rejected]        main -> main (non-fast-forward)\nerror: failed to push some refs to 'https://github.com/example/repo.git'";
const PROTECTED =
  "Couldn't push the merge to main: remote: error: GH006: Protected branch update failed for refs/heads/main.\nTo https://github.com/example/repo.git\n ! [remote rejected] main -> main (protected branch hook declined)";
const WORKFLOW_SCOPE =
  "Couldn't push the merge to main: To https://github.com/example/repo.git\n ! [remote rejected] main -> main (refusing to allow a Personal Access Token to create or update workflow `.github/workflows/ci.yml` without `workflow` scope)";
const SECRETS_SCAN = "Couldn't push the merge to main: secrets scan found something in src/config.ts";
const TRANSPORT_BLIP =
  "Couldn't push the merge to main: fatal: unable to access 'https://github.com/example/repo.git/': Could not resolve host: github.com";
const DISK_FULL = "Command failed: Error: ENOSPC: no space left on device, write";
const UNKNOWN_REFUSAL =
  "Couldn't push the merge to main: remote: error: a commit message is longer than this repository allows\n ! [remote rejected] main -> main (custom rule)";

/** One ticket's own error, or wording Boss Man does not know: none of these may stop the merge queue. */
const ONE_TICKETS_OWN = [
  UNKNOWN_REFUSAL,
  "EACCES: permission denied, open '/ws/t1/src/a.ts'",
  "error: unable to unlink old 'src/billing.ts': Permission denied",
  "GitHub said HTTP 422: A pull request already exists for example:bossman/t1.",
  "EROFS: read-only file system, open '/ws/t1/.git/index.lock'",
  'duplicate key value violates unique constraint "billing_entries_pkey"',
  "Couldn't push the merge to main: remote: error: GH007: Your push would publish a private email address.",
  "Couldn't push the merge to main: remote: error: GH008: Your push referenced unknown Git LFS objects.",
  "Couldn't push the merge to main: remote: fatal: pack exceeds maximum allowed size\nerror: failed to push some refs",
  "Couldn't push the merge to main: error: remote unpack failed: index-pack failed",
  "Couldn't push the merge to main: remote: fatal: write error: No space left on device",
  'Couldn\'t read the branch of "Billing page" on the host: fatal: bad revision',
  'Couldn\'t read the branch of "Fix the ENOSPC alert" on the host: fatal: bad revision',
  "git merge-tree failed: CONFLICT (content): Merge conflict in src/read-only.ts",
  "git merge-tree failed: CONFLICT (content): Merge conflict in docs/out of memory.md",
  "error: unable to unlink out of memory.md",
];

// The git host calls a pull request landing makes: none open yet, one opened, then merged. No real host or token is involved.
const prFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const pr = { number: 5, html_url: "https://github.com/example/site/pull/5", state: "open", merged: false, merged_at: null };
  if (method === "GET" && url.includes("/pulls?")) return answer(200, []);
  if (method === "POST" && /\/pulls$/.test(url)) return answer(201, pr);
  if (method === "GET" && /\/pulls\/5$/.test(url)) return answer(200, pr);
  if (method === "PUT" && /\/pulls\/5\/merge$/.test(url)) return answer(200, { merged: true, sha: MERGE });
  return answer(404, { message: `unexpected ${method} ${url}` });
}) as typeof globalThis.fetch;

const WAIT = { timeout: 20_000 };
const TEST_TIMEOUT = 30_000;

type SetupCtx = Awaited<ReturnType<typeof setup>>;
let ctx: SetupCtx | undefined;

afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  let clock = new Date();
  const { db, close } = await openPglite();
  const master = { version: 1, key: randomBytes(32) };
  const makeApp = () =>
    buildApp({
      db,
      master,
      secureCookies: false,
      tickOnWake: false,
      limits: { quickBatchMs: 0 },
      workspaceRoot: "/ws",
      now: () => clock,
      fetch: prFetch,
    });
  let built = await makeApp();
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example/site.git" });
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };

  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const reviewer = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Reviewer" })).json() as { id: string };
  await db.update(agents).set({ template: SENIOR_DEV_TEMPLATE }).where(eq(agents.id, reviewer.id));

  /** Fake git host state: a non-null `refuseError` fails every push (or only ticket `refuseOnly`'s); otherwise it merges. */
  const host = {
    refuseError: PUSH_REFUSED_TOKEN as string | null,
    refuseOnly: null as string | null,
    /** How many of the next pushes go through although `refuseError` is set. */
    letThrough: 0,
    /** While true a push gets no answer until `answer()`. */
    stall: false,
    stalled: [] as (() => void)[],
    answer: () => {
      host.stall = false;
      for (const reply of host.stalled.splice(0)) reply();
    },
    pushAttempts: [] as string[],
    mergedOrder: [] as string[],
  };

  const diff = (): WorkspaceDiff => ({
    baseCommit: "a".repeat(40),
    head: HEAD,
    commits: [{ sha: HEAD, subject: "Work" }],
    files: [{ path: "src/app.ts", added: 1, removed: 0 }],
    diff: "diff --git a/src/app.ts b/src/app.ts\n+x",
    truncated: false,
  });

  const attachRunner = (appObj: typeof built) => {
    appObj.runners.connect(
      reg.runnerId,
      (c: RunnerCommand) => {
        const requestId = (c as { requestId: string }).requestId;
        const reply = (r: { ok: boolean; data?: unknown; error?: string }) =>
          queueMicrotask(() => appObj.runners.resolveReply({ requestId, ...r }));
        if (c.type === "workspace.diff") reply({ ok: true, data: diff() });
        if (c.type === "workspace.carried") reply({ ok: true, data: { carried: [] } });
        if (c.type === "workspace.migrations") reply({ ok: true, data: { needed: false, reason: "none" } });
        if (c.type === "workspace.covers") reply({ ok: true, data: { covers: false, reason: "new code", newCommits: 0, handMerges: 0 } });
        if (c.type === "workspace.merge" || c.type === "workspace.push") {
          const tid = (c as unknown as { ticketId: string }).ticketId;
          host.pushAttempts.push(tid);
          const answer = () => {
            const through = host.letThrough > 0;
            if (through) host.letThrough--;
            if (!through && host.refuseError && (!host.refuseOnly || host.refuseOnly === tid)) {
              reply({ ok: false, error: host.refuseError });
            } else {
              host.mergedOrder.push(tid);
              reply({ ok: true, data: c.type === "workspace.push" ? { status: "pushed", branch: `bossman/${tid}`, commit: HEAD } : { status: "merged", commit: MERGE } });
            }
          };
          if (host.stall) host.stalled.push(answer);
          else answer();
        }
        return true;
      },
      ["carried-check", "signoff-covers"],
    );
  };
  attachRunner(built);

  const ticket = async (title: string) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title })).json() as { id: string };
    await db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "review", branch: `bossman/${t.id}` }).where(eq(tickets.id, t.id));
    return t.id;
  };

  const approve = async (ticketId: string) => {
    await db.insert(reviewRequests).values({ ticketId, kind: "code", reviewerAgentId: reviewer.id, round: 1 });
    return built.review.submit(ticketId, { verdict: "approved", reviewer: "Reviewer", reviewerAgentId: reviewer.id });
  };

  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const faultCards = () =>
    db
      .select()
      .from(decisions)
      .where(and(eq(decisions.companyId, company.id), sql`${decisions.context}->'fault'->>'kind' = 'shared-gate-fault'`));
  const mergeStuckCards = () =>
    db
      .select()
      .from(decisions)
      .where(and(eq(decisions.companyId, company.id), sql`${decisions.dedupeKey} like 'merge-stuck:%'`));

  const waitingOn = async (cardId: string) =>
    (
      await db
        .select({ ticketId: reviewHolds.ticketId })
        .from(reviewHoldWaits)
        .innerJoin(reviewHolds, eq(reviewHolds.id, reviewHoldWaits.holdId))
        .where(and(eq(reviewHoldWaits.blockerDecisionId, cardId), eq(reviewHolds.status, "open")))
    ).map((h) => h.ticketId);
  const queue = async () => (await req("GET", `/api/companies/${company.id}/merge-queue`)).json() as { line: { state: string; title?: string; reason?: string; fix?: string }; waiting: { next: string }[] };

  const advance = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };

  const restart = async () => {
    await built.app.close();
    built = await makeApp();
    attachRunner(built);
  };

  const probe = async () => {
    advance(GATE_FAULT_PROBE_MS + 1000);
    await built.review.releaseHolds();
  };
  const landed = (id: string) => vi.waitFor(async () => expect((await built.review.landing(id))?.state).toBe("finished"), WAIT);
  const merged = (...ids: string[]) =>
    vi.waitFor(async () => {
      for (const id of ids) expect((await row(id)).mergeCommit).toBe(MERGE);
    }, WAIT);
  const asPullRequest = async () => {
    await db.update(projects).set({ landing: "pull_request", gitHost: "github", gitApiBase: "https://api.github.com" }).where(eq(projects.id, project.id));
    const { secret } = (await req("POST", "/api/secrets", { name: "Git token", kind: "generic", value: "not-a-real-token" })).json() as { secret: { id: string } };
    await req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
  };

  return {
    db,
    get built() {
      return built;
    },
    company,
    project,
    host,
    ticket,
    approve,
    row,
    faultCards,
    mergeStuckCards,
    waitingOn,
    queue,
    advance,
    restart,
    req,
    probe,
    landed,
    merged,
    asPullRequest,
    close: async () => {
      await built.app.close();
      await close();
    },
  };
}

describe("gateFaultKey classifier (BOS-4262)", () => {
  it("classifies host push refusals and runner machine faults, normalising branch names and redacting secrets", () => {
    const fakeTokA = ["ghp", "a".repeat(36)].join("_");
    const fakeTokB = ["ghp", "z".repeat(36)].join("_");
    const a = gateFaultKey(
      `Couldn't push the merge commit to bossman-ci/11111111-1111-1111-1111-111111111111: remote: Permission to example/repo.git denied (token ${fakeTokA})`,
    );
    const b = gateFaultKey(
      `Couldn't push the merge commit to bossman-ci/22222222-2222-2222-2222-222222222222: remote: Permission to example/repo.git denied (token ${fakeTokB})`,
    );
    expect(a).not.toBeNull();
    expect(a!.category).toBe("push_refused");
    expect(a!.key).toBe(b!.key);
    expect(a!.summary).not.toContain(fakeTokA);

    const billing = gateFaultKey(PUSH_REFUSED_BILLING);
    expect(billing?.category).toBe("push_refused");

    const disk = gateFaultKey("Command failed: Error: ENOSPC: no space left on device, write");
    expect(disk?.category).toBe("runner_infra");
  });

  it("excludes branch-specific refusals and transient transport blips", () => {
    expect(gateFaultKey(NON_FF)).toBeNull();
    expect(gateFaultKey(PROTECTED)).toBeNull();
    expect(gateFaultKey(WORKFLOW_SCOPE)).toBeNull();
    expect(gateFaultKey(SECRETS_SCAN)).toBeNull();
    expect(gateFaultKey(TRANSPORT_BLIP)).toBeNull();
  });

  it("leaves one ticket's own error, and any wording it does not know, on that ticket", () => {
    expect(ONE_TICKETS_OWN.filter((m) => gateFaultKey(m) !== null)).toEqual([]);
  });
});

describe("shared gate-fault hold and self-resuming merge queue (BOS-4262)", () => {
  it("stops after the first refused merge under one owner card, holds approved tickets, and resumes in order once pushes succeed with no owner step", async () => {
    ctx = await setup();
    const a = await ctx.ticket("Ticket A");
    const b = await ctx.ticket("Ticket B");
    const c = await ctx.ticket("Ticket C");

    // 1. Approve A, B, C while the fake git host refuses every push.
    expect(await ctx.approve(a)).toMatchObject({ outcome: "held" });
    expect(await ctx.approve(b)).toMatchObject({ outcome: "held" });
    expect(await ctx.approve(c)).toMatchObject({ outcome: "held" });

    // Only A attempted a push; B and C were held immediately without ever taking a push slot.
    expect(ctx.host.pushAttempts).toEqual([a]);
    // Exactly one open owner-level shared-gate-fault card and zero per-ticket merge-stuck cards.
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ status: "open", tier: "owner" });
    expect(cards[0]!.question).toContain("paused the merge queue");
    expect(await ctx.mergeStuckCards()).toHaveLength(0);

    // All three tickets wait in review as "Passed, held" (not sent back).
    for (const id of [a, b, c]) {
      expect((await ctx.row(id)).systemState).toBe("review");
      expect(await holdView(ctx.db, id)).toMatchObject({ system: true, reviewer: null });
    }

    // Running sweeps before the probe interval attempts zero extra pushes and raises zero extra cards.
    ctx.advance(2 * MIN);
    await ctx.built.sweeps.run();
    expect(ctx.host.pushAttempts).toEqual([a]);
    expect(await ctx.faultCards()).toHaveLength(1);

    // 2. Flip the fake git host to accept pushes with NO owner action on the card.
    ctx.host.refuseError = null;
    ctx.advance(GATE_FAULT_PROBE_MS);
    await ctx.built.review.releaseHolds();

    // Wait for A (the probe) and then B and C (released in order) to finish merging.
    await ctx.merged(a, b, c);

    // The fault card closed automatically and all 3 tickets merged in queue order.
    const afterCards = await ctx.faultCards();
    expect(afterCards).toHaveLength(1);
    expect(afterCards[0]!.status).toBe("withdrawn");
    expect(ctx.host.mergedOrder).toEqual([a, b, c]);
    // No dangling open review_holds remain on any of the 3 tickets.
    const openHolds = await ctx.db.select().from(reviewHolds).where(eq(reviewHolds.status, "open"));
    expect(openHolds).toHaveLength(0);
  }, TEST_TIMEOUT);

  it("while the host still refuses pushes, each due probe tries one held ticket, the next one each time, under the same card", async () => {
    ctx = await setup();
    const a = await ctx.ticket("Ticket A");
    const b = await ctx.ticket("Ticket B");
    const c = await ctx.ticket("Ticket C");

    expect(await ctx.approve(a)).toMatchObject({ outcome: "held" });
    expect(await ctx.approve(b)).toMatchObject({ outcome: "held" });
    expect(await ctx.approve(c)).toMatchObject({ outcome: "held" });
    expect(ctx.host.pushAttempts).toEqual([a]);

    await ctx.probe();
    await ctx.landed(a);
    expect(ctx.host.pushAttempts).toEqual([a, a]);
    await ctx.probe();
    await ctx.landed(b);

    // One push per probe; still exactly 1 open fault card and 0 merge-stuck cards.
    expect(ctx.host.pushAttempts).toEqual([a, a, b]);
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.status).toBe("open");
    expect(await ctx.mergeStuckCards()).toHaveLength(0);
  }, TEST_TIMEOUT);

  it("branch-specific refusals still follow the per-ticket merge-stuck path and do not stop the merge queue", async () => {
    ctx = await setup();
    const a = await ctx.ticket("Ticket A");
    const b = await ctx.ticket("Ticket B");

    ctx.host.refuseError = PROTECTED;
    await ctx.approve(a).catch(() => undefined);
    expect(await ctx.faultCards()).toHaveLength(0);
    expect(await ctx.mergeStuckCards()).toHaveLength(1);

    // Ticket B is NOT held by A's branch-specific refusal and merges normally once its push succeeds.
    ctx.host.refuseError = null;
    expect(await ctx.approve(b)).toMatchObject({ outcome: "merged" });
    expect((await ctx.row(b)).mergeCommit).toBe(MERGE);
  }, TEST_TIMEOUT);

  it("survives a server restart: keeps the open fault card and probe schedule in PostgreSQL and resumes automatically", async () => {
    ctx = await setup();
    const a = await ctx.ticket("Ticket A");
    const b = await ctx.ticket("Ticket B");

    expect(await ctx.approve(a)).toMatchObject({ outcome: "held" });
    expect(await ctx.approve(b)).toMatchObject({ outcome: "held" });
    expect(ctx.host.pushAttempts).toEqual([a]);

    // Restart the server midway through the probe interval.
    ctx.advance(2 * MIN);
    await ctx.restart();

    // Still inside the 5-minute probe window after restart: no premature probe.
    await ctx.built.review.releaseHolds();
    expect(ctx.host.pushAttempts).toEqual([a]);

    // Host recovers; advance past the remaining interval and run releaseHolds on the restarted server.
    ctx.host.refuseError = null;
    ctx.advance(GATE_FAULT_PROBE_MS);
    await ctx.built.review.releaseHolds();

    await ctx.merged(a, b);
    expect(ctx.host.mergedOrder).toEqual([a, b]);
    expect((await ctx.faultCards())[0]!.status).toBe("withdrawn");
  }, TEST_TIMEOUT);

  for (const [what, error] of [
    ["a refused push", PUSH_REFUSED_TOKEN],
    ["a runner machine fault", DISK_FULL],
  ] as const) {
    it(`answering the card "Got it" for ${what} keeps the merge queue paused and raises no second card`, async () => {
      ctx = await setup();
      ctx.host.refuseError = error;
      const a = await ctx.ticket("Ticket A");
      const b = await ctx.ticket("Ticket B");
      expect(await ctx.approve(a)).toMatchObject({ outcome: "held" });

      const [card] = await ctx.faultCards();
      expect((await ctx.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Got it" })).statusCode).toBe(200);
      await ctx.built.sweeps.run();
      expect(await ctx.approve(b)).toMatchObject({ outcome: "held" });
      expect(ctx.host.pushAttempts).toEqual([a]);

      // Even if another ticket waits on a held blocker for more than 24 h while the answered card stands,
      // staleBlockers treats it as gate-held and raises no false stale_blocker alert (BOS-4286 / BOS-4262).
      const waitingOnA = await ctx.ticket("Blocked on A");
      await ctx.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, waitingOnA));
      await ctx.db.insert(ticketDependencies).values({ blockedTicketId: waitingOnA, blockerTicketId: a });
      ctx.advance(25 * 60 * MIN);
      expect((await ctx.built.sweeps.run()).staleBlockers).toEqual({ open: 0, raised: 0 });
      await ctx.db.delete(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, waitingOnA));

      await ctx.probe();
      await ctx.landed(a);
      expect(ctx.host.pushAttempts).toEqual([a, a]);
      expect(await ctx.faultCards()).toHaveLength(1);
      expect(await ctx.mergeStuckCards()).toHaveLength(0);
      // The answered card no longer shows in Decisions, so the Merge queue has to say why it is stopped.
      const paused = await ctx.queue();
      expect(paused.line).toMatchObject({ state: "stuck", title: "The merge queue is still paused." });
      expect(paused.line.reason).toContain('paused the merge queue for "Site"');
      expect(paused.line.reason).toContain("every 5 minutes");
      expect(paused.line.fix).toContain("The card was answered");
      for (const row of paused.waiting) expect(row.next).toContain("the merge queue is paused by a fault this ticket didn't cause");
      expect(paused.waiting).toHaveLength(2);

      ctx.host.refuseError = null;
      await ctx.probe();
      await ctx.merged(a, b);
      expect(await ctx.faultCards()).toHaveLength(1);
      expect((await ctx.queue()).line.title ?? "").not.toContain("paused");
    }, TEST_TIMEOUT);
  }

  it("a second outage soon after a recovery pauses the merge queue under one card again, and leaves no merge-stuck card open", async () => {
    ctx = await setup();
    const c4 = ctx;
    const [a, b, c, d] = [await ctx.ticket("Ticket A"), await ctx.ticket("Ticket B"), await ctx.ticket("Ticket C"), await ctx.ticket("Ticket D")];
    for (const id of [a, b, c, d]) expect(await ctx.approve(id)).toMatchObject({ outcome: "held" });
    for (const id of [a, b, c]) {
      await ctx.probe();
      await ctx.landed(id);
    }

    // The host takes one push (D's probe), then refuses again: A, B and C were all refused under the first card.
    ctx.host.letThrough = 1;
    await ctx.probe();
    await ctx.merged(d);

    await vi.waitFor(async () => {
      const cards = await c4.faultCards();
      expect(cards.map((x) => x.status).sort()).toEqual(["open", "withdrawn"]);
      const open = cards.find((x) => x.status === "open")!;
      expect((await c4.waitingOn(open.id)).sort()).toEqual([a, b, c].sort());
      expect(await c4.mergeStuckCards()).toEqual([]);
    }, WAIT);

    ctx.host.refuseError = null;
    await ctx.probe();
    await ctx.merged(a, b, c);
  }, TEST_TIMEOUT);

  it("after a push goes through, one ticket's own refusal is its own again: its merge card stays and nothing is paused for it", async () => {
    ctx = await setup();
    const c4 = ctx;
    const a = await ctx.ticket("Ticket A");
    const b = await ctx.ticket("Ticket B");
    ctx.host.refuseOnly = a;
    for (const id of [a, b]) expect(await ctx.approve(id)).toMatchObject({ outcome: "held" });
    await ctx.probe();
    await ctx.landed(a);
    await ctx.probe();
    await ctx.merged(b);
    await vi.waitFor(async () => expect((await c4.mergeStuckCards()).map((x) => x.dedupeKey)).toEqual([`merge-stuck:${a}`]), WAIT);

    const d = await ctx.ticket("Ticket D");
    expect(await ctx.approve(d)).toMatchObject({ outcome: "merged" });

    const e = await ctx.ticket("Ticket E");
    ctx.host.refuseOnly = e;
    expect(await ctx.approve(e)).toMatchObject({ outcome: "held" });
    const open = (await ctx.faultCards()).find((x) => x.status === "open")!;
    expect(await ctx.waitingOn(open.id)).toEqual([e]);
    expect((await ctx.mergeStuckCards()).map((x) => x.dedupeKey)).toEqual([`merge-stuck:${a}`]);
  }, TEST_TIMEOUT);

  it("a held ticket that waited on another ticket meanwhile is probed once that ticket is done", async () => {
    ctx = await setup();
    const a = await ctx.ticket("Ticket A");
    expect(await ctx.approve(a)).toMatchObject({ outcome: "held" });
    const other = await ctx.ticket("Other work");
    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, other));
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: a, blockerTicketId: other });
    await ctx.probe();
    await vi.waitFor(async () => expect(await holdView(ctx!.db, a)).toMatchObject({ label: expect.stringContaining("APP-2") }), WAIT);
    expect(ctx.host.pushAttempts).toEqual([a]);

    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, other));
    ctx.host.refuseError = null;
    await ctx.probe();
    await ctx.merged(a);
  }, TEST_TIMEOUT);

  it("a held ticket still waits for a merge-check fix that is done but not live", async () => {
    ctx = await setup();
    const a = await ctx.ticket("Ticket A");
    expect(await ctx.approve(a)).toMatchObject({ outcome: "held" });
    const fix = await ctx.ticket("Fix the merge check");
    await ctx.db.update(tickets).set({ systemState: "in_progress", fixesMergeCheck: true }).where(eq(tickets.id, fix));
    await ctx.probe();
    await vi.waitFor(async () => expect(await holdView(ctx!.db, a)).toMatchObject({ label: expect.stringContaining("APP-2") }), WAIT);

    // Merged and done, but the running server is an older commit: the fix is not in force yet.
    await ctx.db.update(tickets).set({ systemState: "done", mergeCommit: "d".repeat(40) }).where(eq(tickets.id, fix));
    await ctx.db.insert(settings).values({ key: `live_release:${ctx.company.id}`, value: { new: "e".repeat(40) } });
    ctx.host.refuseError = null;
    await ctx.probe();
    expect((await ctx.built.review.landing(a))?.state).not.toBe("running");
    expect(ctx.host.pushAttempts).toEqual([a]);

    // The server now runs the fix.
    await ctx.db.update(settings).set({ value: { new: "d".repeat(40) } }).where(eq(settings.key, `live_release:${ctx.company.id}`));
    await ctx.probe();
    await ctx.merged(a);
  }, TEST_TIMEOUT);

  it("starts no second probe while one is still running", async () => {
    ctx = await setup();
    const a = await ctx.ticket("Ticket A");
    const b = await ctx.ticket("Ticket B");
    for (const id of [a, b]) expect(await ctx.approve(id)).toMatchObject({ outcome: "held" });

    const c4 = ctx;
    ctx.host.stall = true;
    await ctx.probe();
    await vi.waitFor(() => expect(c4.host.pushAttempts).toEqual([a, a]), WAIT);
    await ctx.probe();
    expect((await ctx.built.review.landing(b))?.state).not.toBe("running");

    ctx.host.refuseError = null;
    ctx.host.answer();
    await ctx.merged(a, b);
  }, TEST_TIMEOUT);

  it("two merges refused at once can both hold the same ticket: one hold, one wait, neither fails", async () => {
    ctx = await setup();
    const a = await ctx.ticket("Ticket A");
    const b = await ctx.ticket("Ticket B");
    expect(await ctx.approve(a)).toMatchObject({ outcome: "held" });
    const card = (await ctx.faultCards())[0]!.id;

    const both = await Promise.all([ensureFaultHold(ctx.db, b, card, "Paused."), ensureFaultHold(ctx.db, b, card, "Paused.")]);

    expect(both.map((r) => r.added).sort()).toEqual([false, true]);
    expect((await ctx.waitingOn(card)).filter((id) => id === b)).toEqual([b]);
  }, TEST_TIMEOUT);

  it("a refusal worded no way Boss Man knows stays on its own ticket: the others merge with no owner step", async () => {
    ctx = await setup();
    const a = await ctx.ticket("Ticket A");
    const b = await ctx.ticket("Ticket B");
    const c = await ctx.ticket("Ticket C");
    ctx.host.refuseError = UNKNOWN_REFUSAL;
    ctx.host.refuseOnly = a;

    await ctx.approve(a).catch(() => undefined);
    expect(await ctx.approve(b)).toMatchObject({ outcome: "merged" });
    expect(await ctx.approve(c)).toMatchObject({ outcome: "merged" });
    expect(await ctx.faultCards()).toHaveLength(0);
    expect((await ctx.mergeStuckCards()).map((d) => d.dedupeKey)).toEqual([expect.stringContaining(a)]);
  }, TEST_TIMEOUT);

  it("a host-worded refusal that is only one ticket's cannot keep the merge queue paused: the next probe takes another ticket", async () => {
    ctx = await setup();
    const a = await ctx.ticket("Ticket A");
    const b = await ctx.ticket("Ticket B");
    const c = await ctx.ticket("Ticket C");
    ctx.host.refuseOnly = a;
    for (const id of [a, b, c]) expect(await ctx.approve(id)).toMatchObject({ outcome: "held" });

    await ctx.probe();
    await ctx.landed(a);
    await ctx.probe();
    await ctx.merged(b, c);
    const c4 = ctx;
    await vi.waitFor(async () => expect((await c4.mergeStuckCards()).map((d) => d.dedupeKey)).toEqual([expect.stringContaining(a)]), WAIT);
    expect((await ctx.faultCards()).map((d) => d.status)).toEqual(["withdrawn"]);
    expect((await ctx.row(a)).systemState).toBe("review");
  }, TEST_TIMEOUT);

  it("a project that lands by pull request resumes once the branch push goes through", async () => {
    ctx = await setup();
    await ctx.asPullRequest();
    const a = await ctx.ticket("Ticket A");
    const b = await ctx.ticket("Ticket B");
    ctx.host.refuseError = `Couldn't push bossman/${a}: remote: Permission to example/site.git denied to bossman-bot.`;

    expect(await ctx.approve(a)).toMatchObject({ outcome: "held" });
    expect(await ctx.approve(b)).toMatchObject({ outcome: "held" });
    expect(await ctx.faultCards()).toHaveLength(1);

    ctx.host.refuseError = null;
    await ctx.probe();
    await ctx.merged(a, b);
    expect((await ctx.faultCards())[0]!.status).toBe("withdrawn");
    expect(await ctx.mergeStuckCards()).toHaveLength(0);
  }, TEST_TIMEOUT);

  it("uses the decisions_shared_gate_fault partial index on hot-path queries over historical answered decisions", async () => {
    ctx = await setup();
    const { db, company, project } = ctx;
    // Populate historical answered decisions so PostgreSQL chooses the partial index over a sequential scan.
    const bulk = Array.from({ length: 300 }, (_, i) => ({
      companyId: company.id,
      kind: "question" as const,
      question: `Historical answered card ${i}`,
      recommendedOption: "OK",
      status: "answered" as const,
      answer: "OK",
      context: { decisionsKind: "question", filler: "x".repeat(256) },
    }));
    await db.insert(decisions).values(bulk);
    await db.execute(sql`ANALYZE decisions`);

    const planText = async (query: ReturnType<typeof sql>) => {
      const res = (await db.execute(sql`EXPLAIN ${query}`)) as { rows: Array<{ "QUERY PLAN": string }> };
      return res.rows.map((r) => r["QUERY PLAN"]).join("\n");
    };

    const standingPlan = await planText(
      sql`SELECT id, company_id, created_at, context FROM decisions WHERE company_id = ${company.id} AND ${STANDING_GATE_FAULT} AND ${decisions.context}->'fault'->>'projectId' = ${project.id} ORDER BY created_at DESC`,
    );
    expect(standingPlan).toContain("decisions_shared_gate_fault");

    const probesPlan = await planText(
      sql`SELECT id, company_id, created_at, context FROM decisions WHERE ${STANDING_GATE_FAULT} ORDER BY created_at ASC, id ASC`,
    );
    expect(probesPlan).toContain("decisions_shared_gate_fault");

    const claimPlan = await planText(
      sql`SELECT id, company_id, created_at, context FROM decisions WHERE company_id = ${company.id} AND (${decisions.context}->>'decisionsKind') in ('alert:fault', 'alert:fault_owner') and ${decisions.context}->'fault'->>'kind' = 'shared-gate-fault' AND ${decisions.context}->'fault'->>'projectId' = ${project.id} AND ${decisions.context}->'fault'->>'clearedBy' is not null ORDER BY created_at DESC`,
    );
    expect(claimPlan).toContain("decisions_shared_gate_fault");

    const forgetPlan = await planText(
      sql`UPDATE decisions SET context = context #- '{fault,own}' WHERE company_id = ${company.id} AND (${decisions.context}->>'decisionsKind') in ('alert:fault', 'alert:fault_owner') and ${decisions.context}->'fault'->>'kind' = 'shared-gate-fault' AND ${decisions.context}->'fault'->>'projectId' = ${project.id} AND ${decisions.context}->'fault'->>'own' is not null`,
    );
    expect(forgetPlan).toContain("decisions_shared_gate_fault");

    const openLinePlan = await planText(
      sql`SELECT id FROM decisions WHERE company_id = ${company.id} AND (status = 'open' OR (${STANDING_GATE_FAULT} AND EXISTS (SELECT 1 FROM review_hold_waits w INNER JOIN review_holds h ON h.id = w.hold_id WHERE w.blocker_decision_id = decisions.id AND h.status = 'open')))`,
    );
    expect(openLinePlan).toContain("decisions_shared_gate_fault");

    const sweepsFaultPlan = await planText(
      sql`SELECT company_id FROM decisions WHERE company_id IN (${company.id}) AND ((status = 'open' AND (dedupe_key LIKE 'merge-pause:%' OR context->>'type' = 'merge_pause')) OR ${STANDING_GATE_FAULT})`,
    );
    expect(sweepsFaultPlan).toContain("decisions_shared_gate_fault");
  }, TEST_TIMEOUT);
});
