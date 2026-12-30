// BOS-5164: the CEO-cannot-work owner card rows built from the shared start answer: Claude Code gave up,
// and the runner off / not connected. Also the retrying cases, the fence/guard exclusion and one-card folding.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import type { StartHold } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { agents, companies, decisions, runnerConnections, runners, settings } from "../src/db/schema.js";
import { ceoStartCauseService, type CeoStartCause } from "../src/services/ceo-start-cause.js";
import { alertLadder, type Ladder } from "../src/services/alert-ladder.js";
import { alertClearing } from "../src/services/alert-clearing.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const [company] = await db.insert(companies).values({ name: "App Co" }).returning({ id: companies.id, name: companies.name, createdAt: companies.createdAt });
  const [ceo] = await db.insert(agents).values({ companyId: company!.id, name: "CEO", role: "ceo", agentKind: "claude" }).returning({ id: agents.id });
  let clock = new Date();
  const [runner] = await db
    .insert(runners)
    .values({ companyId: company!.id, tokenHash: "x", createdAt: new Date(clock.getTime() - 60 * 60_000) })
    .returning({ id: runners.id });
  let holds: StartHold[] = [];
  let launcherOn = true;
  let container: { state: string; status: string; guardReason?: string } | null = null;
  let launcherError: string | undefined;
  let runBlock: "usage" | "refused" | "google" | null = null;
  const service = ceoStartCauseService(db, {
    ceoRunBlock: async () => runBlock,
    startBlock: async () => ({
      holds,
      ceoBlocked: holds.some((h) => h.code === "account" && h.ceoBlocked === true),
      accountsConnected: false,
    }),
    launcherOn: () => launcherOn,
    launcherStatus: async () => (launcherOn ? { container, ...(launcherError ? { error: launcherError } : {}) } : null),
    now: () => clock,
  });
  const asleep = async (minutes: number) => {
    const connectedAt = new Date(clock.getTime() - (minutes + 30) * 60_000);
    await db.insert(runnerConnections).values({ runnerId: runner!.id, connectedAt, droppedAt: new Date(clock.getTime() - minutes * 60_000), endedHow: "dropped" });
    await db.update(runners).set({ lastSeenAt: connectedAt }).where(eq(runners.id, runner!.id));
  };
  return {
    db,
    close,
    company: company!,
    ceo: ceo!,
    runner: runner!,
    service,
    asleep,
    setHolds: (v: StartHold[]) => (holds = v),
    setLauncher: (v: { on?: boolean; container?: { state: string; status: string; guardReason?: string } | null; error?: string }) => {
      launcherOn = v.on ?? true;
      if ("container" in v) container = v.container ?? null;
      launcherError = v.error;
    },
    setRunBlock: (v: typeof runBlock) => (runBlock = v),
    advance: (minutes: number) => (clock = new Date(clock.getTime() + minutes * 60_000)),
    now: () => clock,
  };
}

const claude = (h: Partial<StartHold>): StartHold => ({ code: "claude_code", agentId: ctx!.ceo.id, companyName: "App Co", ...h });

describe("BOS-5164: Claude Code and runner rows on the CEO-cannot-work card", () => {
  it("Claude Code gave up opens the Soo card with the reason, the try count and Try again", async () => {
    ctx = await setup();
    ctx.setHolds([claude({ variant: "gaveUp", kind: "network", reason: "raw launcher text", attempt: 3 })]);
    const cause = await ctx.service.forCompany(ctx.company.id);
    expect(cause).toMatchObject({ code: "claude_code" });
    expect(cause!.question).toBe(
      "The CEO can't work: Claude Code isn't installed.\n\nClaude Code is the program the CEO runs on. The download failed. Check that this machine can reach the internet. Boss Man tried 3 times and has stopped. Go to Settings → Server and runner → Runner and press Try again.\n\nThis card closes by itself once the CEO can work again.",
    );
  });

  it("the installer reason adds the update sentence, and a try count of 1 or no reason is left out", async () => {
    ctx = await setup();
    ctx.setHolds([claude({ variant: "gaveUp", kind: "installer", reason: "the installer couldn't start", attempt: 1 })]);
    const installer = await ctx.service.forCompany(ctx.company.id);
    expect(installer!.question).toBe(
      "The CEO can't work: Claude Code isn't installed.\n\nClaude Code is the program the CEO runs on. The installer couldn't start. Go to Settings → Server and runner → Runner and press Try again. If that fails too, look for a Boss Man update in Settings → Server and runner → Updates.\n\nThis card closes by itself once the CEO can work again.",
    );
    ctx.setHolds([claude({ variant: "gaveUp", attempt: 2 })]);
    const noReason = await ctx.service.forCompany(ctx.company.id);
    expect(noReason!.question).toContain("Claude Code is the program the CEO runs on. Boss Man tried 2 times and has stopped. Go to Settings");
    expect(noReason!.question).not.toContain("Boss Man update");
  });

  it("Claude Code still installing, waiting or retrying opens no card", async () => {
    ctx = await setup();
    for (const hold of [
      claude({ variant: "installing", installing: true, kind: "network", attempt: 2 }),
      claude({ variant: "waiting", kind: "network", attempt: 2 }),
      claude({ variant: null, nextTryAt: new Date(ctx.now().getTime() + 5 * 60_000).toISOString(), kind: "network", attempt: 2 }),
    ]) {
      ctx.setHolds([hold]);
      expect(await ctx.service.forCompany(ctx.company.id)).toMatchObject({ code: "claude_code", retrying: true });
    }
    // An old gave-up record loses to an install running now (Soo's fix 1).
    ctx.setHolds([claude({ variant: "gaveUp", installing: true, kind: "installer", attempt: 1 })]);
    expect(await ctx.service.forCompany(ctx.company.id)).toMatchObject({ code: "claude_code", retrying: true });
  });

  it("a runner container missing for longer than a routine restart opens the runner-off card with Start runner", async () => {
    ctx = await setup();
    await ctx.asleep(6);
    ctx.setHolds([{ code: "runner", companyName: "App Co" }]);
    ctx.setLauncher({ container: null });
    const cause = await ctx.service.forCompany(ctx.company.id);
    expect(cause).toMatchObject({ code: "runner" });
    expect(cause!.question).toBe(
      "The CEO can't work: the runner is off.\n\nAgents work inside the runner, and it isn't running, so tasks at App Co are waiting. Go to Settings → Server and runner → Runner and press Start runner.\n\nThis card closes by itself once the CEO can work again.",
    );
  });

  it("a container that is there but not connected opens the runner-not-connected card with Reconnect runner", async () => {
    ctx = await setup();
    await ctx.asleep(6);
    ctx.setHolds([{ code: "runner", companyName: "App Co" }]);
    ctx.setLauncher({ container: { state: "running", status: "Up 2 hours" } });
    const cause = await ctx.service.forCompany(ctx.company.id);
    expect(cause!.question).toBe(
      "The CEO can't work: the runner isn't connected.\n\nAgents work inside the runner, and Boss Man can't reach it, so tasks at App Co are waiting. Go to Settings → Server and runner → Runner and press Reconnect runner.\n\nThis card closes by itself once the CEO can work again.",
    );
  });

  it("a brief runner restart, an update hold, or a launcher that can't say opens no runner card", async () => {
    ctx = await setup();
    await ctx.asleep(2);
    ctx.setHolds([{ code: "runner", companyName: "App Co" }]);
    ctx.setLauncher({ container: null });
    expect(await ctx.service.forCompany(ctx.company.id)).toMatchObject({ code: "runner", retrying: true });

    await ctx.asleep(6);
    ctx.setHolds([{ code: "runner", companyName: "App Co" }, { code: "update", companyName: "App Co" }]);
    expect(await ctx.service.forCompany(ctx.company.id)).toMatchObject({ code: "runner", retrying: true });

    ctx.setHolds([{ code: "runner", companyName: "App Co" }]);
    ctx.setLauncher({ container: null, error: "Couldn't reach the launcher" });
    expect(await ctx.service.forCompany(ctx.company.id)).toBeNull();
  });

  it("a runner started by hand (no launcher, or marked as hand-run) opens Soo's hand-run card after the wait", async () => {
    ctx = await setup();
    await ctx.asleep(6);
    ctx.setHolds([{ code: "runner", companyName: "App Co" }]);
    ctx.setLauncher({ on: false });
    const expected =
      "The CEO can't work: the runner isn't connected.\n\nAgents work inside the runner, and Boss Man can't reach it, so tasks at App Co are waiting. This runner was started by hand, so Boss Man can't start it for you. On the machine it runs on, start it again the way you did the first time. If it is already running, restart it. If you have issued a new runner token since then, save the new token there first.\n\nThis card closes by itself once the CEO can work again.";
    expect((await ctx.service.forCompany(ctx.company.id))?.question).toBe(expected);

    ctx.setLauncher({ on: true, container: null });
    await ctx.db.insert(settings).values({ key: `runner-hand:${ctx.company.id}`, value: true });
    expect((await ctx.service.forCompany(ctx.company.id))?.question).toBe(expected);
  });

  it("a runner started by hand that has never connected, or only just went off, opens no card", async () => {
    ctx = await setup();
    ctx.setHolds([{ code: "runner", companyName: "App Co" }]);
    ctx.setLauncher({ on: false });
    expect(await ctx.service.forCompany(ctx.company.id)).toBeNull();

    await ctx.asleep(2);
    expect(await ctx.service.forCompany(ctx.company.id)).toMatchObject({ code: "runner", retrying: true });
  });

  it("no runner card opens when the owner pressed Stop (no container, lastSeenAt cleared, an earlier connection)", async () => {
    ctx = await setup();
    await ctx.asleep(6);
    ctx.setHolds([{ code: "runner", companyName: "App Co" }]);
    ctx.setLauncher({ container: null });
    expect((await ctx.service.forCompany(ctx.company.id))?.code).toBe("runner");
    await ctx.db.update(runners).set({ lastSeenAt: null }).where(eq(runners.id, ctx.runner.id));
    expect(await ctx.service.forCompany(ctx.company.id)).toBeNull();
  });

  it("no runner card opens while the network guard is holding the runner", async () => {
    ctx = await setup();
    await ctx.asleep(6);
    ctx.setHolds([{ code: "runner", companyName: "App Co" }]);
    ctx.setLauncher({ container: { state: "retrying", status: "Guard restarting", guardReason: "new outbound host" } });
    expect(await ctx.service.forCompany(ctx.company.id)).toBeNull();
  });

  it("a fence or guard hold keeps its own card and opens no CEO-cannot-work card", async () => {
    ctx = await setup();
    for (const hold of [
      { code: "fence", companyName: "App Co", cardId: "fence-card" },
      { code: "guard", companyName: "App Co", cardId: "guard-card" },
    ] as StartHold[]) {
      ctx.setHolds([hold]);
      expect(await ctx.service.forCompany(ctx.company.id)).toBeNull();
    }
    // A missing funding row alone does not stop a CEO that can still start.
    ctx.setHolds([{ code: "funding", agentId: ctx.ceo.id, ceoBlocked: true, companyName: "App Co" }]);
    expect(await ctx.service.forCompany(ctx.company.id)).toBeNull();
  });

  it("Claude Code missing for another agent is not the CEO's cause", async () => {
    ctx = await setup();
    ctx.setHolds([{ code: "claude_code", agentId: randomUUID(), variant: "gaveUp", kind: "network", attempt: 2, companyName: "App Co" }]);
    expect(await ctx.service.forCompany(ctx.company.id)).toBeNull();
  });
});

describe("BOS-5164: folding and self-closing for the new rows", () => {
  async function ladderFor(c: NonNullable<typeof ctx>) {
    const clearing = alertClearing(c.db, {
      isConnected: () => true,
      hasRoom: async () => true,
      ceoStartCause: (companyId) => c.service.forCompany(companyId),
      now: c.now,
    });
    const wakes: string[] = [];
    const ladder = alertLadder(c.db, {
      notify: async (agentId) => {
        wakes.push(agentId);
        return { id: randomUUID(), status: "queued" };
      },
      answer: async () => ({}),
      watchdog: {} as never,
      ceoCanRun: async () => true,
      ceoStartCause: (companyId) => c.service.forCompany(companyId),
      clearExpired: async () => clearing.check(),
      now: c.now,
    });
    return { ladder, clearing, wakes };
  }

  const openCards = (c: NonNullable<typeof ctx>, kind: string) =>
    c.db.select().from(decisions).where(and(eq(decisions.companyId, c.company.id), eq(decisions.status, "open"), sql`${decisions.context}->>'decisionsKind' = ${`alert:${kind}`}`));

  const fail = (c: NonNullable<typeof ctx>, ladder: ReturnType<typeof alertLadder>, kind: "could_not_start" | "repeated_failure", key: string) =>
    ladder.raise({ companyId: c.company.id, kind, from: "ceo", about: [c.ceo.id], question: "The CEO could not start.", dedupeKey: key });

  it("repeats and several failure kinds keep one Claude Code owner card, and it closes when the hold clears", async () => {
    ctx = await setup();
    ctx.setHolds([claude({ variant: "gaveUp", kind: "network", attempt: 2 })]);
    const { ladder, clearing, wakes } = await ladderFor(ctx);
    await fail(ctx, ladder, "could_not_start", `start-fail:${ctx.ceo.id}:wake-1`);
    await fail(ctx, ladder, "could_not_start", `start-fail:${ctx.ceo.id}:wake-2`);
    await fail(ctx, ladder, "repeated_failure", `repeat:${ctx.ceo.id}:1`);
    const cards = await openCards(ctx, "ceo_blocked_owner");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("The CEO can't work: Claude Code isn't installed.");
    expect((cards[0]!.context as { ladder: Ladder }).ladder.groupBy).toBe(`ceo-blocked:${ctx.company.id}:claude_code`);
    expect(wakes).toHaveLength(0);
    // Still retrying: the owner card closes as no longer the owner's problem.
    ctx.setHolds([claude({ variant: "installing", installing: true, kind: "network", attempt: 2 })]);
    expect(await clearing.check()).toBe(1);
    expect(await openCards(ctx, "ceo_blocked_owner")).toHaveLength(0);
  });

  it("repeats keep one runner owner card, and it closes when the runner is back", async () => {
    ctx = await setup();
    await ctx.asleep(6);
    ctx.setHolds([{ code: "runner", companyName: "App Co" }]);
    ctx.setLauncher({ container: null });
    const { ladder, clearing, wakes } = await ladderFor(ctx);
    await fail(ctx, ladder, "could_not_start", `start-fail:${ctx.ceo.id}:runner-1`);
    await fail(ctx, ladder, "repeated_failure", `repeat:${ctx.ceo.id}:runner-2`);
    let cards = await openCards(ctx, "ceo_blocked_owner");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("The CEO can't work: the runner is off.");
    expect((cards[0]!.context as { ladder: Ladder }).ladder.groupBy).toBe(`ceo-blocked:${ctx.company.id}:runner`);
    expect(wakes).toHaveLength(0);
    // The runner connects again: the shared start answer drops the runner hold and the card closes by itself.
    ctx.setHolds([]);
    expect(await clearing.check()).toBe(1);
    cards = await openCards(ctx, "ceo_blocked_owner");
    expect(cards).toHaveLength(0);
    const [closed] = await ctx.db.select().from(decisions).where(and(eq(decisions.companyId, ctx.company.id), sql`${decisions.context}->>'decisionsKind' = 'alert:ceo_blocked_owner'`));
    expect(closed).toMatchObject({ status: "withdrawn" });
    expect((closed!.context as { withdrawn?: { note: string } }).withdrawn?.note).toContain("this problem is fixed or no longer applies");
  });

  it("a usage limit or a still-retrying cause opens no owner card at all", async () => {
    ctx = await setup();
    ctx.setHolds([claude({ variant: "installing", installing: true, kind: "network", attempt: 2 })]);
    const { ladder } = await ladderFor(ctx);
    await fail(ctx, ladder, "could_not_start", `start-fail:${ctx.ceo.id}:retry`);
    expect(await openCards(ctx, "ceo_blocked_owner")).toHaveLength(0);

    ctx.setHolds([{ code: "account", agentId: ctx.ceo.id, ceoBlocked: true, companyName: "App Co" }]);
    ctx.setRunBlock("usage");
    await fail(ctx, ladder, "could_not_start", `start-fail:${ctx.ceo.id}:usage`);
    expect(await openCards(ctx, "ceo_blocked_owner")).toHaveLength(0);
  });
});
