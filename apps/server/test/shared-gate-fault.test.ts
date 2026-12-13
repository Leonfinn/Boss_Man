// BOS-4262: a gate fault no branch caused (refused push to the git host, runner disk/memory fault) holds the merge queue
// once under one shared-fault card instead of raising one merge-stuck card per ticket, and resumes automatically in order
// once a push or periodic probe succeeds with no owner step.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { SENIOR_DEV_TEMPLATE, type RunnerCommand, type WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, decisions, reviewHolds, reviewRequests, tickets } from "../src/db/schema.js";
import { GATE_FAULT_PROBE_MS, gateFaultKey } from "../src/services/gate-fault-hold.js";
import { holdView } from "../src/services/review-holds.js";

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

type SetupCtx = Awaited<ReturnType<typeof setup>>;
let ctx: SetupCtx | undefined;

afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  let clock = new Date("2026-12-13T10:00:00Z");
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

  /** Fake git host state: when `refuseError` is non-null, every push fails with that error; otherwise it merges. */
  const host = {
    refuseError: PUSH_REFUSED_TOKEN as string | null,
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
        if (c.type === "workspace.merge") {
          const tid = (c as unknown as { ticketId: string }).ticketId;
          host.pushAttempts.push(tid);
          if (host.refuseError) {
            reply({ ok: false, error: host.refuseError });
          } else {
            host.mergedOrder.push(tid);
            reply({ ok: true, data: { status: "merged", commit: MERGE } });
          }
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

  const advance = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };

  const restart = async () => {
    await built.app.close();
    built = await makeApp();
    attachRunner(built);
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
    advance,
    restart,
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
    const c1 = ctx;
    await vi.waitFor(async () => {
      for (const id of [a, b, c]) expect((await c1.row(id)).mergeCommit).toBe(MERGE);
    });

    // The fault card closed automatically and all 3 tickets merged in queue order.
    const afterCards = await ctx.faultCards();
    expect(afterCards).toHaveLength(1);
    expect(afterCards[0]!.status).toBe("withdrawn");
    expect(ctx.host.mergedOrder).toEqual([a, b, c]);
    // No dangling open review_holds remain on any of the 3 tickets.
    const openHolds = await ctx.db.select().from(reviewHolds).where(eq(reviewHolds.status, "open"));
    expect(openHolds).toHaveLength(0);
  });

  it("while the host still refuses pushes, a due probe tries only the first held ticket, folds into the same card, and leaves later tickets untouched", async () => {
    ctx = await setup();
    const a = await ctx.ticket("Ticket A");
    const b = await ctx.ticket("Ticket B");
    const c = await ctx.ticket("Ticket C");

    expect(await ctx.approve(a)).toMatchObject({ outcome: "held" });
    expect(await ctx.approve(b)).toMatchObject({ outcome: "held" });
    expect(await ctx.approve(c)).toMatchObject({ outcome: "held" });
    expect(ctx.host.pushAttempts).toEqual([a]);

    // Advance past the probe interval while the host is still refusing pushes.
    ctx.advance(GATE_FAULT_PROBE_MS + 1000);
    await ctx.built.review.releaseHolds();
    const c2 = ctx;
    await vi.waitFor(async () => {
      const l = await c2.built.review.landing(a);
      expect(l?.state).toBe("finished");
    });

    // Only A was probed; B and C still had zero push attempts; still exactly 1 open fault card and 0 merge-stuck cards.
    expect(ctx.host.pushAttempts).toEqual([a, a]);
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.status).toBe("open");
    expect(await ctx.mergeStuckCards()).toHaveLength(0);
  });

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
  });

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

    const c3 = ctx;
    await vi.waitFor(async () => {
      expect((await c3.row(a)).mergeCommit).toBe(MERGE);
      expect((await c3.row(b)).mergeCommit).toBe(MERGE);
    });
    expect(ctx.host.mergedOrder).toEqual([a, b]);
    expect((await ctx.faultCards())[0]!.status).toBe("withdrawn");
  });
});
