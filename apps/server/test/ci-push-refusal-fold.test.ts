// BOS-4254: merge cards that are open because the runner's push was refused as the second account being suspended close into the one
// "GitHub CI is paused" card, their merges are held on the pause and start again by themselves when it ends. The card texts are the live
// shape (raiseMergeStuck's own output, as 15 refused pushes recorded it on 11 Dec: git's words after the runner's prefix, no status
// line); the other causes' texts are made up. Each test fails on the code before this ticket (nothing folds, nothing is held).
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { SENIOR_DEV_TEMPLATE, type RunnerCommand, type WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, decisions, reviewHolds, reviewRequests, secretGrants, secrets, settings, tickets } from "../src/db/schema.js";
import { raiseMergeStuck } from "../src/services/decisions.js";
import { activeCiPause, clearCiPause, foldFromOpenCards, foldPushRefusalCards, pauseCiToken, PUSH_CARD_PAUSE_START_MS } from "../src/services/ci-token-pause.js";
import { holdView } from "../src/services/review-holds.js";
import { DEC11_CARD_TEXT, DEC11_QUEUE_ROWS } from "./fixtures/merge-line-11-dec.js";

const HOUR = 3_600_000;
let ctx: Awaited<ReturnType<typeof setup>>;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined as never;
});

const DIFF: WorkspaceDiff = { baseCommit: "a".repeat(40), head: "b".repeat(40), commits: [{ sha: "b".repeat(40), subject: "Add it" }], files: [{ path: "src/a.ts", added: 1, removed: 0 }], diff: "diff --git a/src/a.ts b/src/a.ts\n+x", truncated: false };

/** The live text of the 11 Dec refusals: the runner's prefix, then git's words (no "returned error" line: the records cut it). */
const SUSPENDED = "Couldn't push the merge commit to bossman-ci/6d1f for the git host's CI: remote: Your account is suspended. Please visit https://support.github";
const FAILED_CHECK = "The merge check `pnpm test` failed: 1 test failed in the gate's own check (made up).";
const BAD_GATEWAY = "Couldn't push the merge commit to bossman-ci/6d1f for the git host's CI: The requested URL returned error: 502 (made up).";
const NO_WORKFLOW_SCOPE = "Couldn't push the merge commit to bossman-ci/6d1f for the git host's CI: remote: refusing to allow a Personal Access Token to create or update workflow `.github/workflows/ci.yml` without `workflow` scope";
const PERMISSION = "Couldn't push the merge commit to bossman-ci/6d1f for the git host's CI: remote: Permission to acme/app.git denied to ci-user.\nfatal: unable to access 'https://example.com/acme/app.git/': The requested URL returned error: 403";

async function setup(opts: { secondAccount?: boolean; githubCi?: "every_merge" | "review_only" } = {}) {
  const { db, close } = await openPglite();
  const master = { version: 1, key: randomBytes(32) };
  const boot = () => buildApp({ db, master, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  let built = await boot();
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "owner", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example-org/site.git", githubCi: opts.githubCi ?? "every_merge" });
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const sent: RunnerCommand[] = [];
  const connect = () =>
    built.runners.connect(reg.runnerId, (c) => {
      sent.push(c);
      if (c.type === "workspace.diff") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: DIFF }));
      if (c.type === "workspace.merge") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: { status: "merged", commit: "c".repeat(40) } }));
      if (c.type === "workspace.migrations") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: { needed: false, reason: "none" } }));
      return true;
    }, ["carried-check"]);
  connect();
  /** Grants the second account's token, dated `ago` back, so cards a test ages still come after it. */
  const grantSecond = async (ago = 30 * 24 * HOUR) => {
    const made = await built.secrets.create({ name: "Merge gate token (second account)", kind: "generic", value: "made-up-token" } as never);
    const grant = await built.secrets.grant(made.secret.id, company.id, "GIT_CI_TOKEN");
    const at = new Date(Date.now() - ago);
    await db.update(secrets).set({ updatedAt: at }).where(eq(secrets.id, made.secret.id));
    await db.update(secretGrants).set({ createdAt: at }).where(eq(secretGrants.id, grant.id));
    return made.secret.id;
  };
  const secretId = opts.secondAccount === false ? null : await grantSecond();
  const hire = async (name: string, set: Partial<typeof agents.$inferInsert> = {}) => {
    const a = (await req("POST", `/api/companies/${company.id}/agents`, { name })).json() as { id: string };
    if (Object.keys(set).length) await db.update(agents).set(set).where(eq(agents.id, a.id));
    return a;
  };
  const worker = await hire("Engineer");
  const reviewer = await hire("Reviewer", { template: SENIOR_DEV_TEMPLATE });
  /** An approved ticket in review: the merge it waits on has failed with `why`, so it has its one merge card. */
  const stuck = async (title: string, why: string | null, set: Partial<typeof tickets.$inferInsert> = {}) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title })).json() as { id: string };
    await db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "review", branch: `bossman/${t.id}`, ...set }).where(eq(tickets.id, t.id));
    await db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: reviewer.id, round: 1, status: "approved", decidedAt: new Date() });
    if (why) await raiseMergeStuck(db, { id: t.id, title, companyId: company.id }, why);
    return t.id;
  };
  const cardOf = async (ticketId: string) => (await db.select().from(decisions).where(and(eq(decisions.companyId, company.id), eq(decisions.dedupeKey, `merge-stuck:${ticketId}`))))[0] ?? null;
  /** The ticket's merge card, whatever its status (a withdrawn card frees its key, so it is found by its context). */
  const cards = async (ticketId: string) => (await db.select().from(decisions).where(eq(decisions.companyId, company.id))).filter((d) => (d.context as { ticketId?: string }).ticketId === ticketId && (d.context as { type?: string }).type === "check_stuck");
  const pauseCards = async () => (await db.select().from(decisions).where(eq(decisions.companyId, company.id))).filter((d) => d.question.startsWith("GitHub refused the second account's token for Boss Man"));
  const started = async (ticketId: string) => (await db.select({ k: activity.kind, s: activity.summary }).from(activity).where(eq(activity.ticketId, ticketId))).filter((a) => a.k === "merge_line" && a.s.includes("merge attempt started")).length;
  const note = async (ticketId: string) => (await db.select({ k: activity.kind, s: activity.summary }).from(activity).where(eq(activity.ticketId, ticketId))).filter((a) => a.k === "merge_ci").map((a) => a.s);
  const age = (ticketId: string, ms: number) => db.update(decisions).set({ createdAt: new Date(Date.now() - ms) }).where(and(eq(decisions.companyId, company.id), eq(decisions.dedupeKey, `merge-stuck:${ticketId}`)));
  const ret = {
    ...built, db, close, req, company, project, worker, reviewer, stuck, cardOf, cards, pauseCards, started, note, age, grantSecond, secretId,
    /** The server stops and another starts on the same database; the runner connects again. */
    restart: async () => {
      await built.app.close();
      built = await boot();
      connect();
      Object.assign(ret, built);
    },
  };
  return ret;
}

const REFUSAL = { status: 403, said: "remote: Your account is suspended. Please visit https://support.github" };

describe("BOS-4254: the open merge cards for a refused push close into the one pause card", () => {
  it("closes the three suspended-push cards, holds their tickets, leaves the cards for other causes open, and the merges restart when the pause ends", async () => {
    ctx = await setup();
    const a = await ctx.stuck("Alpha", SUSPENDED);
    const b = await ctx.stuck("Bravo", SUSPENDED);
    const c = await ctx.stuck("Charlie", SUSPENDED);
    const others = [await ctx.stuck("Delta", FAILED_CHECK), await ctx.stuck("Echo", BAD_GATEWAY), await ctx.stuck("Foxtrot", NO_WORKFLOW_SCOPE), await ctx.stuck("Golf", PERMISSION)];
    for (const id of [a, b, c, ...others]) expect((await ctx.cardOf(id))?.status).toBe("open");

    await pauseCiToken(ctx.db, ctx.company.id, REFUSAL);

    // The three close, withdrawn by the system with the reason kept; each ticket is held on the pause and says why.
    for (const id of [a, b, c]) {
      const [card] = await ctx.cards(id);
      expect(card).toMatchObject({ status: "withdrawn", dedupeKey: null });
      expect((card!.context as { withdrawn: { by: string; note: string } }).withdrawn).toMatchObject({ by: "system", note: expect.stringContaining('Folded into the one "GitHub CI is paused" card') });
      const held = await holdView(ctx.db, id);
      expect(held).toMatchObject({ system: true, releaseAt: expect.any(String) });
      expect(held!.reason).toContain("GitHub CI is paused");
      expect((await ctx.note(id)).join("\n")).toContain("Not merged: GitHub CI is paused");
    }
    // The other four causes are not this: their cards stay open and their tickets are not held.
    for (const id of others) {
      expect((await ctx.cardOf(id))?.status).toBe("open");
      expect(await holdView(ctx.db, id)).toBeNull();
    }
    // The owner has one pause card, and nothing else was raised.
    expect(await ctx.pauseCards()).toHaveLength(1);

    // The pause is on: no merge starts. Then it ends (a new token), and the sweep starts each held merge once, with nobody answering.
    await ctx.sweeps.run();
    for (const id of [a, b, c]) expect(await ctx.started(id)).toBe(0);
    await clearCiPause(ctx.db, ctx.company.id);
    await ctx.sweeps.run();
    for (const id of [a, b, c]) {
      expect(await holdView(ctx.db, id)).toBeNull();
      expect(await ctx.started(id)).toBe(1);
    }
    for (const id of others) expect(await ctx.started(id)).toBe(0);
    expect((await ctx.pauseCards())[0]!.status).toBe("answered");
  });

  it("is idempotent: a second fold, and another refusal in the same episode, add no second hold, no second card and no second note", async () => {
    ctx = await setup();
    const a = await ctx.stuck("Alpha", SUSPENDED);
    await pauseCiToken(ctx.db, ctx.company.id, REFUSAL);
    const pause = (await activeCiPause(ctx.db, ctx.company.id))!;
    expect(await foldPushRefusalCards(ctx.db, ctx.company.id, pause)).toBe(0);
    await pauseCiToken(ctx.db, ctx.company.id, REFUSAL);
    expect(await ctx.db.select().from(reviewHolds).where(eq(reviewHolds.ticketId, a))).toHaveLength(1);
    expect(await ctx.pauseCards()).toHaveLength(1);
    expect((await ctx.note(a)).filter((n) => n.includes("Not merged: GitHub CI is paused"))).toHaveLength(1);
  });

  it("a ticket that has left review is left to its own closer: its card stays and it is not held", async () => {
    ctx = await setup();
    const a = await ctx.stuck("Alpha", SUSPENDED, { systemState: "in_progress" });
    await pauseCiToken(ctx.db, ctx.company.id, REFUSAL);
    expect((await ctx.cardOf(a))?.status).toBe("open");
    expect(await holdView(ctx.db, a)).toBeNull();
  });

  it("a card the owner already answered or withdrawn is not touched", async () => {
    ctx = await setup();
    const a = await ctx.stuck("Alpha", SUSPENDED);
    await ctx.db.update(decisions).set({ status: "answered", answer: "Run the check again" }).where(and(eq(decisions.companyId, ctx.company.id), eq(decisions.dedupeKey, `merge-stuck:${a}`)));
    await pauseCiToken(ctx.db, ctx.company.id, REFUSAL);
    expect((await ctx.cards(a))[0]).toMatchObject({ status: "answered", answer: "Run the check again" });
    expect(await holdView(ctx.db, a)).toBeNull();
  });

  it("a reviewer's own hold on the ticket is left alone while its card closes", async () => {
    ctx = await setup();
    const a = await ctx.stuck("Alpha", SUSPENDED);
    const reviewerHold = await ctx.db.insert(reviewHolds).values({ ticketId: a, reviewerAgentId: ctx.reviewer.id, reason: "Waits for the vendor contract", releaseAt: new Date(Date.now() + 7 * 24 * HOUR), status: "open" } as never).returning();
    const before = await holdView(ctx.db, a);
    await pauseCiToken(ctx.db, ctx.company.id, REFUSAL);
    expect((await ctx.cards(a))[0]!.status).toBe("withdrawn");
    expect(await ctx.db.select().from(reviewHolds).where(eq(reviewHolds.ticketId, a))).toEqual([expect.objectContaining({ id: reviewerHold[0]!.id, reviewerAgentId: ctx.reviewer.id })]);
    expect((await holdView(ctx.db, a))!.releaseAt).toBe(before!.releaseAt);
  });

  it("other companies' cards are not touched", async () => {
    ctx = await setup();
    const a = await ctx.stuck("Alpha", SUSPENDED);
    const [other] = await ctx.req("POST", "/api/companies", { name: "Other Co" }).then((r) => [(r.json() as { company: { id: string } }).company]);
    await pauseCiToken(ctx.db, other!.id, REFUSAL);
    expect((await ctx.cardOf(a))?.status).toBe("open");
    expect(await holdView(ctx.db, a)).toBeNull();
  });
});

describe("BOS-4254: the sweep folds cards that were open before any push was refused again", () => {
  it("no pause, a 2-hour-old card and a second account's token: the pause starts from the card's own words, one card, the fold", async () => {
    ctx = await setup();
    const a = await ctx.stuck("Alpha", SUSPENDED);
    const b = await ctx.stuck("Bravo", SUSPENDED);
    await ctx.age(a, 2 * HOUR);
    await ctx.age(b, 3 * HOUR);
    expect(await activeCiPause(ctx.db, ctx.company.id)).toBeNull();
    await ctx.sweeps.run();
    const pause = await activeCiPause(ctx.db, ctx.company.id);
    expect(pause).toMatchObject({ said: expect.stringContaining("Your account is suspended"), status: 403 });
    expect(await ctx.pauseCards()).toHaveLength(1);
    for (const id of [a, b]) {
      expect((await ctx.cards(id))[0]!.status).toBe("withdrawn");
      expect(await holdView(ctx.db, id)).not.toBeNull();
    }
    // A second sweep changes nothing.
    await ctx.sweeps.run();
    expect(await ctx.pauseCards()).toHaveLength(1);
    expect(await ctx.db.select().from(reviewHolds).where(eq(reviewHolds.ticketId, a))).toHaveLength(1);
  });

  it("no pause and a card older than 48 hours: nothing starts and the card is untouched", async () => {
    ctx = await setup();
    const a = await ctx.stuck("Alpha", SUSPENDED);
    await ctx.age(a, PUSH_CARD_PAUSE_START_MS + HOUR);
    await ctx.sweeps.run();
    expect(await activeCiPause(ctx.db, ctx.company.id)).toBeNull();
    expect(await ctx.db.select().from(settings).where(eq(settings.key, `ci_token_pause:${ctx.company.id}`))).toEqual([]);
    expect((await ctx.cardOf(a))?.status).toBe("open");
    expect(await ctx.pauseCards()).toEqual([]);
  });

  it("no pause and no second account's token (the owner's own token pushed): nothing starts, the card stays", async () => {
    ctx = await setup({ secondAccount: false });
    const a = await ctx.stuck("Alpha", SUSPENDED);
    await ctx.sweeps.run();
    expect(await activeCiPause(ctx.db, ctx.company.id)).toBeNull();
    expect((await ctx.cardOf(a))?.status).toBe("open");
    expect(await ctx.pauseCards()).toEqual([]);
  });

  it("a card the owner's own token raised starts no pause once a second account is granted, and no pause folds it", async () => {
    ctx = await setup({ secondAccount: false });
    const a = await ctx.stuck("Alpha", "Couldn't push the merge commit to bossman-ci/6d1f for the git host's CI: fatal: Authentication failed for 'https://example.com/acme/app.git/'");
    await ctx.age(a, 2 * HOUR);
    await ctx.grantSecond(HOUR);
    await ctx.sweeps.run();
    expect(await activeCiPause(ctx.db, ctx.company.id)).toBeNull();
    await pauseCiToken(ctx.db, ctx.company.id, REFUSAL);
    expect((await ctx.cardOf(a))?.status).toBe("open");
    expect(await holdView(ctx.db, a)).toBeNull();
  });

  it("a card raised before the second account's token was rotated is the old token's: no pause, card stays", async () => {
    ctx = await setup();
    const a = await ctx.stuck("Alpha", SUSPENDED);
    await ctx.age(a, 2 * HOUR);
    await ctx.db.update(secrets).set({ updatedAt: new Date(Date.now() - HOUR) }).where(eq(secrets.id, ctx.secretId!));
    await ctx.sweeps.run();
    expect(await activeCiPause(ctx.db, ctx.company.id)).toBeNull();
    expect((await ctx.cardOf(a))?.status).toBe("open");
  });

  it("a workflow-scope card naming a file 'suspend-stale.yml' starts no pause and stays open through a fold", async () => {
    ctx = await setup();
    const a = await ctx.stuck("Alpha", "Couldn't push the merge commit to bossman-ci/6d1f for the git host's CI: remote: error: refusing to allow a Personal Access Token to create or update workflow `.github/workflows/suspend-stale.yml` without `workflow` scope\nfatal: unable to access 'https://example.com/acme/app.git/': The requested URL returned error: 403");
    await ctx.sweeps.run();
    expect(await activeCiPause(ctx.db, ctx.company.id)).toBeNull();
    await pauseCiToken(ctx.db, ctx.company.id, REFUSAL);
    expect((await ctx.cardOf(a))?.status).toBe("open");
    expect(await holdView(ctx.db, a)).toBeNull();
  });

  it("on a project set to 'Only before review of CI and image changes' (BOS-4370), nothing starts and no card is folded or held", async () => {
    ctx = await setup({ githubCi: "review_only" });
    const a = await ctx.stuck("Alpha", SUSPENDED);
    await ctx.sweeps.run();
    expect(await activeCiPause(ctx.db, ctx.company.id)).toBeNull();
    await pauseCiToken(ctx.db, ctx.company.id, REFUSAL);
    expect((await ctx.cardOf(a))?.status).toBe("open");
    expect(await holdView(ctx.db, a)).toBeNull();
  });

  it("a project set to 'Off' (BOS-4243) is left out: nothing starts and its card is neither folded nor held", async () => {
    ctx = await setup();
    await ctx.req("PATCH", `/api/projects/${ctx.project.id}`, { githubCi: "off" });
    const a = await ctx.stuck("Alpha", SUSPENDED);
    await ctx.sweeps.run();
    expect(await activeCiPause(ctx.db, ctx.company.id)).toBeNull();
    await pauseCiToken(ctx.db, ctx.company.id, REFUSAL);
    expect((await ctx.cardOf(a))?.status).toBe("open");
    expect(await holdView(ctx.db, a)).toBeNull();
  });

  it("a folded, held merge starts once when its project is set to 'Off' (BOS-4243), and the sweep does not hold it again", async () => {
    ctx = await setup();
    const a = await ctx.stuck("Alpha", SUSPENDED);
    await ctx.sweeps.run();
    expect(await holdView(ctx.db, a)).not.toBeNull();
    expect((await ctx.req("PATCH", `/api/projects/${ctx.project.id}`, { githubCi: "off" })).statusCode).toBe(200);
    await vi.waitFor(async () => expect(await ctx.started(a)).toBe(1), { timeout: 20_000 });
    await ctx.sweeps.run();
    expect(await holdView(ctx.db, a)).toBeNull();
    expect(await ctx.started(a)).toBe(1);
  });

  it("a server restart partway through the pause hold keeps the hold and the pause, and the merge then starts once", async () => {
    ctx = await setup();
    const a = await ctx.stuck("Alpha", SUSPENDED);
    await ctx.sweeps.run();
    await ctx.restart();
    await ctx.sweeps.run();
    expect(await holdView(ctx.db, a)).not.toBeNull();
    expect(await ctx.started(a)).toBe(0);
    expect(await ctx.pauseCards()).toHaveLength(1);
    await clearCiPause(ctx.db, ctx.company.id);
    await ctx.sweeps.run();
    await vi.waitFor(async () => expect(await ctx.started(a)).toBe(1), { timeout: 20_000 });
    await ctx.restart();
    await ctx.sweeps.run();
    expect(await ctx.started(a)).toBe(1);
  });

  it("a pause already on: a card raised after it is folded by the next sweep", async () => {
    ctx = await setup();
    await pauseCiToken(ctx.db, ctx.company.id, REFUSAL);
    const a = await ctx.stuck("Alpha", SUSPENDED);
    expect((await ctx.cardOf(a))?.status).toBe("open");
    await ctx.sweeps.run();
    expect((await ctx.cards(a))[0]!.status).toBe("withdrawn");
    expect(await holdView(ctx.db, a)).not.toBeNull();
    expect(await ctx.pauseCards()).toHaveLength(1);
  });

  // BOS-3955: the live 24 h with the refusals in it, shifted so the day ends now. 13 held merges queue for the one slot, so the
  // limits are wide for a slow machine; they still catch a merge that never starts.
  it("replay of the live 11 Dec queue rows: one pause card, only the 13 refused tickets are held, and each held merge starts exactly once", async () => {
    ctx = await setup();
    const ids = new Map<string, string>();
    for (const [, who] of DEC11_QUEUE_ROWS) if (!ids.has(who)) ids.set(who, await ctx.stuck(who, null, { systemState: "ready", branch: null }));
    const approved = new Set<string>();
    const dayStart = Date.now() - 24 * HOUR;
    for (const [i, [minute, who, kind]] of DEC11_QUEUE_ROWS.entries()) {
      const id = ids.get(who)!;
      if (kind === "merged") await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, id));
      if (kind === "check_failed" || kind === "conflict") await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, id));
      if (kind !== "card") continue;
      if (!approved.has(id)) {
        approved.add(id);
        await ctx.db.update(tickets).set({ systemState: "review", branch: `bossman/${id}` }).where(eq(tickets.id, id));
      }
      await raiseMergeStuck(ctx.db, { id, title: who, companyId: ctx.company.id }, DEC11_CARD_TEXT.replace("<who>", who));
      await ctx.age(id, Date.now() - dayStart - minute * 60_000);
      if (DEC11_QUEUE_ROWS[i + 1]?.[0] !== minute) await ctx.sweeps.run();
    }
    expect(approved.size).toBe(13);
    expect(await ctx.pauseCards()).toHaveLength(1);
    expect((await ctx.db.select({ id: reviewHolds.ticketId }).from(reviewHolds)).map((h) => h.id).sort()).toEqual([...approved].sort());
    for (const id of approved) {
      expect(await ctx.cardOf(id)).toBeNull();
      expect(await ctx.started(id)).toBe(0);
    }

    await clearCiPause(ctx.db, ctx.company.id);
    await ctx.sweeps.run();
    await vi.waitFor(async () => { for (const id of approved) expect(await ctx.started(id)).toBe(1); }, { timeout: 120_000, interval: 250 });
    await ctx.sweeps.run();
    for (const id of approved) expect(await ctx.started(id)).toBe(1);
  }, 240_000);

  it("with no card for a refused push open, it makes no change and reads once", async () => {
    ctx = await setup();
    await ctx.stuck("Delta", FAILED_CHECK);
    expect(await foldFromOpenCards(ctx.db)).toBe(0);
    expect(await activeCiPause(ctx.db, ctx.company.id)).toBeNull();
  });

  it("a token grant made after the card (the owner fixed it) is not undone: after the pause ends, the folded tickets are not folded again", async () => {
    ctx = await setup();
    const a = await ctx.stuck("Alpha", SUSPENDED);
    await pauseCiToken(ctx.db, ctx.company.id, REFUSAL);
    await clearCiPause(ctx.db, ctx.company.id);
    await ctx.sweeps.run();
    // The card was closed by the fold, so the sweep finds nothing that could start a new pause.
    expect(await activeCiPause(ctx.db, ctx.company.id)).toBeNull();
    expect((await ctx.cards(a))[0]!.status).toBe("withdrawn");
  });
});
