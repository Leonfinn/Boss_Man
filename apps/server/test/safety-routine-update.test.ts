// BOS-5083: routine kernel or Docker updates on the same machine keep saved fence and network-guard choices
// (with one plain notice), an update that makes a protection work enables it immediately, and a different machine
// or a protection that was working and stops working holds new tasks and asks again.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  SAFETY_NO_PLATFORM,
  SAFETY_NOT_CHECKED,
  safetyAlreadyWorking,
  safetyAskReasonLine,
  safetyRecoveredNotice,
  safetyUpdateKeptNotice,
  type PlatformReport,
  type RunnerCommand,
  type SandboxReport,
} from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, companies, decisions, notifications, runners } from "../src/db/schema.js";
import {
  agentHold,
  chooseFence,
  chooseGuard,
  featureStates,
  FENCE_HELD,
  FENCE_KEEP_STOPPED,
  FENCE_RUN_UNFENCED,
  fenceDefaultSweep,
  fenceHold,
  GUARD_HELD,
  GUARD_KEEP_STOPPED,
  GUARD_RUN_WITHOUT,
  guardHoldSweep,
  isFenceChosenOff,
  isGuardChosenOff,
} from "../src/services/fence-default.js";

const HOST_A = "a".repeat(32);
const HOST_B = "b".repeat(32);
const RAW_DAEMON_ID = "example-daemon-id-1234";

const plat = (o: Partial<PlatformReport> = {}): PlatformReport => ({
  kernel: o.kernel ?? "6.1.0-test",
  dockerVersion: o.dockerVersion ?? "27.0.1",
  osType: o.osType ?? "linux",
  ...("hostId" in o ? (o.hostId ? { hostId: o.hostId } : {}) : { hostId: HOST_A }),
});

const report = (o: { level?: SandboxReport["level"]; guard?: "on" | "absent" | null; platform?: PlatformReport | null } = {}): SandboxReport => ({
  landlockAbi: o.level === "unavailable" ? 0 : o.level === "partial" ? 4 : 6,
  errno: null,
  level: o.level ?? "full",
  missing: [],
  userns: false,
  probe: o.level !== "unavailable",
  ...(o.guard === null ? {} : { guard: { state: o.guard ?? "on", reason: o.guard === "absent" ? "connected to the gateway" : "refused at once", errno: null, ms: 3 } }),
  ...(o.platform === null ? {} : { platform: o.platform ?? plat() }),
});

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    limits: { quickBatchMs: 0 },
    workspaceRoot: "/ws",
    requireRunnerProof: true,
  } as never);
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "owner", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company: co, ceo } = (await req("POST", "/api/companies", { name: "Acme" })).json() as { company: { id: string; name: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${co.id}/projects`, { name: "App" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${co.id}/runner`)).json() as { runnerId: string };
  const commands: Extract<RunnerCommand, { type: "run.start" }>[] = [];
  built.runners.connect(reg.runnerId, (c) => (c.type === "run.start" && commands.push(c), true), ["fence"]);
  const send = (r: SandboxReport, at = new Date()) => built.runners.recordSandbox(reg.runnerId, r, at);
  const tick = async () => {
    commands.length = 0;
    await req("POST", "/api/scheduler/tick");
    const started = commands[0];
    if (started) await built.runners.endRun(started.runId, "end_turn", new Date());
    return started;
  };
  const queueWork = () => req("POST", `/api/projects/${project.id}/tickets`, { title: "Work", assigneeAgentId: ceo.id });
  const flagNotices = () =>
    db
      .select()
      .from(notifications)
      .where(and(eq(notifications.companyId, co.id), eq(notifications.level, "flag")))
      .orderBy(desc(notifications.createdAt));
  const cards = (type: string) =>
    db
      .select()
      .from(decisions)
      .where(and(eq(decisions.companyId, co.id), sql`${decisions.context}->>'type' = ${type}`))
      .orderBy(desc(decisions.createdAt));
  const companyRow = async () => (await db.select().from(companies).where(eq(companies.id, co.id)))[0]!;
  return { ...built, db, close, req, co, runnerId: reg.runnerId, commands, send, tick, queueWork, flagNotices, cards, companyRow };
}

describe("BOS-5083: routine updates on the same machine (criterion 1)", () => {
  it("keeps a saved fence choice across kernel and Docker updates, starts new work, and sends one notice (no repeat on 5-min reports)", async () => {
    const c = (ctx = await setup());
    await c.queueWork();
    await c.send(report({ level: "unavailable", guard: "on", platform: plat() }));
    await fenceDefaultSweep(c.db, new Date());
    const [card] = await c.cards("fence_unavailable");
    expect((await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: FENCE_RUN_UNFENCED })).statusCode).toBe(200);
    expect(await c.tick()).toBeDefined();

    // Kernel + Docker update on the same machine (same hostId).
    await c.send(report({ level: "unavailable", guard: "on", platform: plat({ kernel: "6.18.65-rpi", dockerVersion: "29.10.2" }) }));
    await c.queueWork();
    expect(await c.tick()).toBeDefined();
    expect(await fenceDefaultSweep(c.db, new Date())).toMatchObject({ heldCards: 0 });

    const notices = await c.flagNotices();
    const expected = safetyUpdateKeptNotice("Acme", ["fence"]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ title: expected.title, body: expected.body, link: `#/settings/${c.co.id}/runner` });

    // Repeat 5-minute report with the new kernel/Docker sends NO duplicate notice.
    await c.send(report({ level: "unavailable", guard: "on", platform: plat({ kernel: "6.18.65-rpi", dockerVersion: "29.10.2" }) }));
    expect(await c.flagNotices()).toHaveLength(1);
  });

  it("keeps a saved network guard choice across kernel and Docker updates and sends one combined notice when both stay unavailable", async () => {
    const c = (ctx = await setup());
    await c.queueWork();
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat() }));
    expect((await c.req("POST", `/api/companies/${c.co.id}/safety-choice`, { feature: "fence", run: true })).statusCode).toBe(200);
    expect((await c.req("POST", `/api/companies/${c.co.id}/safety-choice`, { feature: "guard", run: true })).statusCode).toBe(200);
    expect(await c.tick()).toBeDefined();

    // Kernel-only update: one combined notice for both fence and guard.
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ kernel: "6.12.1-new" }) }));
    await c.queueWork();
    expect(await c.tick()).toBeDefined();
    const notices1 = await c.flagNotices();
    expect(notices1).toHaveLength(1);
    expect(notices1[0]).toMatchObject(safetyUpdateKeptNotice("Acme", ["fence", "guard"]));

    // Docker-only update after that: one more combined notice, still running.
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ kernel: "6.12.1-new", dockerVersion: "28.5.0" }) }));
    await c.queueWork();
    expect(await c.tick()).toBeDefined();
    expect(await c.flagNotices()).toHaveLength(2);
  });

  it("enables protection immediately when an update makes fence or guard work, with Soo's accurate before/after notice", async () => {
    const c = (ctx = await setup());
    // Healthy first boot sends NO recovery notice.
    await c.send(report({ level: "full", guard: "on", platform: plat() }));
    expect(await c.flagNotices()).toHaveLength(0);

    // Both break, owner keeps fence stopped and runs without guard -> then fence recovers while guard is chosen off -> tasks can start!
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat() }));
    await c.req("POST", `/api/companies/${c.co.id}/safety-choice`, { feature: "fence", run: false });
    await c.req("POST", `/api/companies/${c.co.id}/safety-choice`, { feature: "guard", run: true });
    await c.send(report({ level: "full", guard: "absent", platform: plat({ kernel: "6.18.0-fixed" }) }));

    const row1 = await c.companyRow();
    expect(row1).toMatchObject({ fenceMode: "watch", fenceKeptStoppedAt: null, fenceOffHostId: null, fenceOffFingerprint: null, fenceAskReason: null });
    const noticesAfterFence = await c.flagNotices();
    expect(noticesAfterFence.some((n) => n.title === safetyRecoveredNotice("Acme", ["fence"], "started").title && n.body === safetyRecoveredNotice("Acme", ["fence"], "started").body)).toBe(true);
    expect(noticesAfterFence.some((n) => n.title === safetyUpdateKeptNotice("Acme", ["guard"]).title)).toBe(true);

    // Now guard recovers too (agents were already running without guard) -> "running" notice and pins cleared.
    await c.send(report({ level: "full", guard: "on", platform: plat({ kernel: "6.18.0-fixed" }) }));
    const row2 = await c.companyRow();
    expect(row2).toMatchObject({ guardOffChosenAt: null, guardOffHostId: null, guardOffFingerprint: null, guardAskReason: null });
    const latest = (await c.flagNotices())[0]!;
    expect(latest).toMatchObject(safetyRecoveredNotice("Acme", ["guard"], "running"));

    // Fence recovers while guard is STILL stopping agents -> "stoppedBy: guard" middle line.
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ kernel: "6.18.0-fixed" }) }));
    await c.send(report({ level: "full", guard: "absent", platform: plat({ kernel: "6.18.0-fixed" }) }));
    const latestStoppedBy = (await c.flagNotices())[0]!;
    expect(latestStoppedBy).toMatchObject(safetyRecoveredNotice("Acme", ["fence"], { stoppedBy: "guard" }));
  });
});

describe("BOS-5083: working protection stopping is never dropped silently (criterion 2, Jane Change 1)", () => {
  it("direct Working -> Unavailable clears any stale override in the same write, holds new work, and raises card with stopped_working wording (fence & guard)", async () => {
    const c = (ctx = await setup());
    await c.send(report({ level: "full", guard: "on", platform: plat() }));
    // Inject stale pinned choices as if from pre-BOS-5083 data while already working.
    await c.db
      .update(companies)
      .set({
        fenceMode: "off",
        fenceModeChosenAt: new Date(),
        fenceOffWhileWorking: false,
        fenceOffHostId: `${HOST_A}|linux`,
        fenceOffFingerprint: "6.1.0-test|docker 27.0.1|linux",
        guardOffChosenAt: new Date(),
        guardOffHostId: `${HOST_A}|linux`,
        guardOffFingerprint: "6.1.0-test|docker 27.0.1|linux",
      })
      .where(eq(companies.id, c.co.id));

    // Direct regression on the exact same machine: pins MUST be cleared in the same write and work held!
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat() }));
    const row = await c.companyRow();
    expect(row).toMatchObject({
      fenceMode: "watch",
      fenceOffHostId: null,
      fenceOffFingerprint: null,
      fenceAskReason: "stopped_working",
      guardOffChosenAt: null,
      guardOffHostId: null,
      guardOffFingerprint: null,
      guardAskReason: "stopped_working",
    });

    await c.queueWork();
    expect(await c.tick()).toBeUndefined();
    await fenceDefaultSweep(c.db, new Date());
    await guardHoldSweep(c.db, new Date());
    expect((await c.cards("fence_unavailable"))[0]!.question).toContain(safetyAskReasonLine("fence", "stopped_working")!);
    expect((await c.cards("guard_unavailable"))[0]!.question).toContain(safetyAskReasonLine("guard", "stopped_working")!);
  });

  it("Working -> Working clears stale pre-BOS-5083 overrides silently so a later break holds and asks (both fence and guard)", async () => {
    const c = (ctx = await setup());
    await c.send(report({ level: "full", guard: "on", platform: plat() }));
    await c.db
      .update(companies)
      .set({
        fenceMode: "off",
        fenceModeChosenAt: new Date(),
        fenceOffWhileWorking: false,
        fenceOffHostId: `${HOST_A}|linux`,
        fenceOffFingerprint: "6.1.0-test|docker 27.0.1|linux",
        guardOffChosenAt: new Date(),
        guardOffHostId: `${HOST_A}|linux`,
        guardOffFingerprint: "6.1.0-test|docker 27.0.1|linux",
      })
      .where(eq(companies.id, c.co.id));

    // Working -> Working: silently cleans up stale pins without a spurious "now working" notice.
    await c.send(report({ level: "full", guard: "on", platform: plat() }));
    expect(await c.flagNotices()).toHaveLength(0);
    expect(await c.companyRow()).toMatchObject({ fenceMode: "watch", fenceOffHostId: null, guardOffChosenAt: null, guardOffHostId: null });

    // Later regression on same machine -> held and cards raised!
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat() }));
    await c.queueWork();
    expect(await c.tick()).toBeUndefined();
    expect(await fenceDefaultSweep(c.db, new Date())).toMatchObject({ heldCards: 1 });
    expect(await guardHoldSweep(c.db, new Date())).toMatchObject({ raised: 1 });
  });

  it("a late card answer or Settings click after recovery refuses to save 'run without' so a later break still holds (both fence and guard)", async () => {
    const c = (ctx = await setup());
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat() }));
    await fenceDefaultSweep(c.db, new Date());
    await guardHoldSweep(c.db, new Date());
    const [fenceCard] = await c.cards("fence_unavailable");
    const [guardCard] = await c.cards("guard_unavailable");

    // Simulate runner recovering directly in DB (e.g. race before card closed).
    await c.db.update(runners).set({ sandbox: report({ level: "full", guard: "on", platform: plat() }), sandboxCheckedAt: new Date() }).where(eq(runners.id, c.runnerId));

    // Answering the stale fence card does NOT save Off, withdraws the card, and returns Soo's message.
    const rFence = await c.req("POST", `/api/decisions/${fenceCard!.id}/answer`, { answer: FENCE_RUN_UNFENCED });
    expect(rFence.statusCode).toBe(422);
    expect(rFence.json().message).toBe(safetyAlreadyWorking("fence"));
    expect((await c.cards("fence_unavailable"))[0]!.status).toBe("withdrawn");

    // Answering the stale guard card does NOT save guardOffChosenAt, withdraws the card, and returns Soo's message.
    const rGuard = await c.req("POST", `/api/decisions/${guardCard!.id}/answer`, { answer: GUARD_RUN_WITHOUT });
    expect(rGuard.statusCode).toBe(422);
    expect(rGuard.json().message).toBe(safetyAlreadyWorking("guard"));
    expect((await c.cards("guard_unavailable"))[0]!.status).toBe("withdrawn");

    // Settings click after recovery also refuses to save and signals alreadyWorking=true.
    const sFence = await c.req("POST", `/api/companies/${c.co.id}/safety-choice`, { feature: "fence", run: true });
    expect(sFence.statusCode).toBe(200);
    expect(sFence.json()).toEqual({ ok: true, alreadyWorking: true });
    const sGuard = await c.req("POST", `/api/companies/${c.co.id}/safety-choice`, { feature: "guard", run: true });
    expect(sGuard.statusCode).toBe(200);
    expect(sGuard.json()).toEqual({ ok: true, alreadyWorking: true });

    // Neither override was saved, so when both break again on the same machine, new work is held and cards are raised!
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat() }));
    await c.queueWork();
    expect(await c.tick()).toBeUndefined();
    expect(await fenceDefaultSweep(c.db, new Date())).toMatchObject({ heldCards: 1 });
    expect(await guardHoldSweep(c.db, new Date())).toMatchObject({ raised: 1 });
  });
});

describe("BOS-5083: different machines, empty pins, legacy upgrades and kept-stopped (criterion 3, Jane Change 2)", () => {
  it("holds and asks again on a different machine even with identical kernel, Docker version and OS", async () => {
    const c = (ctx = await setup());
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_A }) }));
    await c.req("POST", `/api/companies/${c.co.id}/safety-choice`, { feature: "fence", run: true });
    await c.req("POST", `/api/companies/${c.co.id}/safety-choice`, { feature: "guard", run: true });
    await c.queueWork();
    expect(await c.tick()).toBeDefined();

    // Machine B has the EXACT SAME kernel, dockerVersion, osType — only hostId differs!
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_B }) }));
    await c.queueWork();
    expect(await c.tick()).toBeUndefined();

    // Saved choices remain unchanged (still pinned to HOST_A) and askReason is set to different_machine.
    expect(await c.companyRow()).toMatchObject({
      fenceOffHostId: `${HOST_A}|linux`,
      guardOffHostId: `${HOST_A}|linux`,
      fenceAskReason: "different_machine",
      guardAskReason: "different_machine",
    });

    await fenceDefaultSweep(c.db, new Date());
    await guardHoldSweep(c.db, new Date());
    expect((await c.cards("fence_unavailable"))[0]!.question).toContain(safetyAskReasonLine("fence", "different_machine")!);
    expect((await c.cards("guard_unavailable"))[0]!.question).toContain(safetyAskReasonLine("guard", "different_machine")!);
    const runnerRes = (await c.req("GET", `/api/companies/${c.co.id}/runner`)).json();
    expect(runnerRes.safety.fence.askReason).toBe("different_machine");
    expect(runnerRes.safety.guard.askReason).toBe("different_machine");
  });

  it("fails closed when hostId is absent and kernel/Docker changes, with Soo's platform_changed_no_host_id wording", async () => {
    const c = (ctx = await setup());
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ hostId: undefined }) }));
    await c.req("POST", `/api/companies/${c.co.id}/safety-choice`, { feature: "fence", run: true });
    await c.req("POST", `/api/companies/${c.co.id}/safety-choice`, { feature: "guard", run: true });

    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ hostId: undefined, kernel: "6.8.0-new" }) }));
    await c.queueWork();
    expect(await c.tick()).toBeUndefined();
    expect(await c.companyRow()).toMatchObject({ fenceAskReason: "platform_changed_no_host_id", guardAskReason: "platform_changed_no_host_id" });
    await fenceDefaultSweep(c.db, new Date());
    await guardHoldSweep(c.db, new Date());
    expect((await c.cards("fence_unavailable"))[0]!.question).toContain(safetyAskReasonLine("fence", "platform_changed_no_host_id")!);
    expect((await c.cards("guard_unavailable"))[0]!.question).toContain(safetyAskReasonLine("guard", "platform_changed_no_host_id")!);
  });

  it("auto-binds hostId once to a legacy fingerprint-only choice on exact match and never overwrites an existing hostId", async () => {
    const c = (ctx = await setup());
    await c.db
      .update(companies)
      .set({
        fenceMode: "off",
        fenceModeChosenAt: new Date(),
        fenceOffWhileWorking: false,
        fenceOffHostId: null,
        fenceOffFingerprint: "6.1.0-test|docker 27.0.1|linux",
        guardOffChosenAt: new Date(),
        guardOffHostId: null,
        guardOffFingerprint: "6.1.0-test|docker 27.0.1|linux",
      })
      .where(eq(companies.id, c.co.id));

    // Exact platform match with HOST_A attaches HOST_A once (no spurious notice).
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_A }) }));
    expect(await c.companyRow()).toMatchObject({ fenceOffHostId: `${HOST_A}|linux`, guardOffHostId: `${HOST_A}|linux` });
    expect(await c.flagNotices()).toHaveLength(0);

    // Subsequent kernel update on HOST_A keeps both choices!
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_A, kernel: "6.9.0-up" }) }));
    await c.queueWork();
    expect(await c.tick()).toBeDefined();

    // Moving to HOST_B must NEVER overwrite HOST_A and must hold!
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_B, kernel: "6.9.0-up" }) }));
    expect(await c.companyRow()).toMatchObject({ fenceOffHostId: `${HOST_A}|linux`, guardOffHostId: `${HOST_A}|linux` });
    await c.queueWork();
    expect(await c.tick()).toBeUndefined();
  });

  it("pins Settings → Permissions Off on an unavailable host, refuses Off without a platform, leaves deliberate working Off unpinned, and pins legacy unpinned Off on first unavailable report", async () => {
    const c = (ctx = await setup());
    // 1. No sandbox report yet: PATCH fenceMode="off" refused with 409 SAFETY_NOT_CHECKED.
    const rNoReport = await c.req("PATCH", `/api/companies/${c.co.id}`, { fenceMode: "off" });
    expect(rNoReport.statusCode).toBe(409);
    expect(rNoReport.json()).toMatchObject({ error: "not_checked", message: SAFETY_NOT_CHECKED });

    // 2. Sandbox report with NO platform: PATCH, POST /safety-choice, and card answer all refused with SAFETY_NO_PLATFORM.
    await c.send(report({ level: "unavailable", guard: "absent", platform: null }));
    const rNoPlatPatch = await c.req("PATCH", `/api/companies/${c.co.id}`, { fenceMode: "off" });
    expect(rNoPlatPatch.statusCode).toBe(409);
    expect(rNoPlatPatch.json()).toMatchObject({ error: "no_platform", message: SAFETY_NO_PLATFORM });
    const rNoPlatChoice = await c.req("POST", `/api/companies/${c.co.id}/safety-choice`, { feature: "guard", run: true });
    expect(rNoPlatChoice.statusCode).toBe(409);
    expect(rNoPlatChoice.json()).toMatchObject({ error: "no_platform", message: SAFETY_NO_PLATFORM });

    // 3. Settings → Permissions Off while unavailable WITH platform is pinned (not fenceOffWhileWorking).
    await c.send(report({ level: "unavailable", guard: "on", platform: plat({ hostId: HOST_A }) }));
    expect((await c.req("PATCH", `/api/companies/${c.co.id}`, { fenceMode: "off" })).statusCode).toBe(200);
    expect(await c.companyRow()).toMatchObject({ fenceOffWhileWorking: false, fenceOffHostId: `${HOST_A}|linux` });

    // 4. Settings → Permissions Off while fence is proven working sets fenceOffWhileWorking=true and stays unpinned.
    await c.send(report({ level: "full", guard: "on", platform: plat({ hostId: HOST_A }) }));
    expect((await c.req("PATCH", `/api/companies/${c.co.id}`, { fenceMode: "off" })).statusCode).toBe(200);
    expect(await c.companyRow()).toMatchObject({ fenceOffWhileWorking: true, fenceOffHostId: null, fenceOffFingerprint: null });
    // Even if fence becomes unavailable on another machine, deliberate working Off stays untouched while guard is enforced.
    await c.send(report({ level: "unavailable", guard: "on", platform: plat({ hostId: HOST_B }) }));
    await c.queueWork();
    expect(await c.tick()).toBeDefined();

    // 5. Legacy unpinned fence Off (fenceOffWhileWorking=false, no hostId, no fingerprint) gets pinned on first unavailable report.
    await c.db
      .update(companies)
      .set({ fenceMode: "off", fenceModeChosenAt: new Date(), fenceOffWhileWorking: false, fenceOffHostId: null, fenceOffFingerprint: null })
      .where(eq(companies.id, c.co.id));
    await c.send(report({ level: "unavailable", guard: "on", platform: plat({ hostId: HOST_A }) }));
    expect(await c.companyRow()).toMatchObject({ fenceOffHostId: `${HOST_A}|linux`, fenceOffFingerprint: "6.1.0-test|docker 27.0.1|linux" });
    await c.queueWork();
    expect(await c.tick()).toBeDefined();
    // Later move to HOST_B now holds!
    await c.send(report({ level: "unavailable", guard: "on", platform: plat({ hostId: HOST_B }) }));
    await c.queueWork();
    expect(await c.tick()).toBeUndefined();
  });

  it("kept-stopped survives a same-machine update and clears on a different machine", async () => {
    const c = (ctx = await setup());
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_A }) }));
    await c.req("POST", `/api/companies/${c.co.id}/safety-choice`, { feature: "fence", run: false });
    await c.req("POST", `/api/companies/${c.co.id}/safety-choice`, { feature: "guard", run: false });

    // Same-machine update keeps keptStoppedAt and raises no nag card.
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_A, kernel: "6.18.0-up" }) }));
    expect((await c.companyRow()).fenceKeptStoppedAt).not.toBeNull();
    expect((await c.companyRow()).guardKeptStoppedAt).not.toBeNull();
    expect(await fenceDefaultSweep(c.db, new Date())).toMatchObject({ heldCards: 0 });
    expect(await guardHoldSweep(c.db, new Date())).toMatchObject({ raised: 0 });

    // Different machine clears keptStoppedAt and asks fresh with different_machine.
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_B, kernel: "6.18.0-up" }) }));
    expect(await c.companyRow()).toMatchObject({ fenceKeptStoppedAt: null, guardKeptStoppedAt: null, fenceAskReason: "different_machine", guardAskReason: "different_machine" });
    expect(await fenceDefaultSweep(c.db, new Date())).toMatchObject({ heldCards: 1 });
    expect(await guardHoldSweep(c.db, new Date())).toMatchObject({ raised: 1 });
  });
});

describe("BOS-5083: concurrency locking, sweep/gate parity and privacy (Jane Changes 3 & checklist)", () => {
  it("serialises overlapping recordSandbox reports and overlapping owner choices without leaving stale overrides", async () => {
    const c = (ctx = await setup());
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_A }) }));

    // Race a recovery report against an owner clicking "run without" for both fence and guard.
    await Promise.all([
      c.send(report({ level: "full", guard: "on", platform: plat({ hostId: HOST_A }) })),
      chooseFence(c.db, c.co.id, true, new Date()),
      chooseGuard(c.db, c.co.id, true, new Date()),
    ]);
    // Regardless of which transaction won the lock first, if the runner's latest report is working, neither pinned override may survive!
    // (If choose won first, recordSandbox(working) ran second and cleared it; if recordSandbox ran first, choose saw working and refused to save!)
    const row = await c.companyRow();
    expect(row.fenceMode).toBe("watch");
    expect(row.fenceOffHostId).toBeNull();
    expect(row.guardOffChosenAt).toBeNull();
    expect(row.guardOffHostId).toBeNull();

    // Race two overlapping updates on the same machine: both commit cleanly with no hang or error.
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_A }) }));
    await chooseFence(c.db, c.co.id, true, new Date());
    await Promise.all([
      c.send(report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_A, kernel: "6.10.0" }) })),
      c.send(report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_A, kernel: "6.11.0" }) })),
    ]);
    expect((await c.companyRow()).fenceOffHostId).toBe(`${HOST_A}|linux`);
  });

  it("gate (agentHold / fenceHold), Settings (featureStates) and sweeps (fenceDefaultSweep / guardHoldSweep) agree on every matching case", async () => {
    const c = (ctx = await setup());
    const now = new Date();
    const cases: Array<{
      name: string;
      co: Partial<typeof companies.$inferInsert>;
      sandbox: SandboxReport;
      fenceAllowed: boolean;
      guardAllowed: boolean;
    }> = [
      { name: "same hostId after kernel+Docker update", co: { fenceMode: "off", fenceModeChosenAt: now, fenceOffWhileWorking: false, fenceOffHostId: `${HOST_A}|linux`, fenceOffFingerprint: "6.1.0|docker 27|linux", guardOffChosenAt: now, guardOffHostId: `${HOST_A}|linux`, guardOffFingerprint: "6.1.0|docker 27|linux" }, sandbox: report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_A, kernel: "6.18.0", dockerVersion: "29.0" }) }), fenceAllowed: true, guardAllowed: true },
      { name: "different hostId with identical versions", co: { fenceMode: "off", fenceModeChosenAt: now, fenceOffWhileWorking: false, fenceOffHostId: `${HOST_A}|linux`, fenceOffFingerprint: "6.1.0-test|docker 27.0.1|linux", guardOffChosenAt: now, guardOffHostId: `${HOST_A}|linux`, guardOffFingerprint: "6.1.0-test|docker 27.0.1|linux" }, sandbox: report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_B }) }), fenceAllowed: false, guardAllowed: false },
      { name: "empty pin (fenceOffWhileWorking=false)", co: { fenceMode: "off", fenceModeChosenAt: now, fenceOffWhileWorking: false, fenceOffHostId: null, fenceOffFingerprint: null, guardOffChosenAt: now, guardOffHostId: null, guardOffFingerprint: null }, sandbox: report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_A }) }), fenceAllowed: false, guardAllowed: false },
      { name: "deliberate Off while working", co: { fenceMode: "off", fenceModeChosenAt: now, fenceOffWhileWorking: true, fenceOffHostId: null, fenceOffFingerprint: null, guardOffChosenAt: null, guardOffHostId: null, guardOffFingerprint: null }, sandbox: report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_B }) }), fenceAllowed: true, guardAllowed: false },
      { name: "no hostId exact legacy fingerprint", co: { fenceMode: "off", fenceModeChosenAt: now, fenceOffWhileWorking: false, fenceOffHostId: null, fenceOffFingerprint: "6.1.0-test|docker 27.0.1|linux", guardOffChosenAt: now, guardOffHostId: null, guardOffFingerprint: "6.1.0-test|docker 27.0.1|linux" }, sandbox: report({ level: "unavailable", guard: "absent", platform: plat({ hostId: undefined }) }), fenceAllowed: true, guardAllowed: true },
      { name: "no hostId changed kernel", co: { fenceMode: "off", fenceModeChosenAt: now, fenceOffWhileWorking: false, fenceOffHostId: null, fenceOffFingerprint: "6.1.0-test|docker 27.0.1|linux", guardOffChosenAt: now, guardOffHostId: null, guardOffFingerprint: "6.1.0-test|docker 27.0.1|linux" }, sandbox: report({ level: "unavailable", guard: "absent", platform: plat({ hostId: undefined, kernel: "6.9.0" }) }), fenceAllowed: false, guardAllowed: false },
      { name: "missing platform on runner", co: { fenceMode: "off", fenceModeChosenAt: now, fenceOffWhileWorking: false, fenceOffHostId: `${HOST_A}|linux`, fenceOffFingerprint: "6.1.0-test|docker 27.0.1|linux", guardOffChosenAt: now, guardOffHostId: `${HOST_A}|linux`, guardOffFingerprint: "6.1.0-test|docker 27.0.1|linux" }, sandbox: report({ level: "unavailable", guard: "absent", platform: null }), fenceAllowed: false, guardAllowed: false },
    ];

    for (const tc of cases) {
      await c.db.delete(decisions).where(eq(decisions.companyId, c.co.id));
      await c.db
        .update(companies)
        .set({ fenceKeptStoppedAt: null, guardKeptStoppedAt: null, fenceAskReason: null, guardAskReason: null, ...tc.co })
        .where(eq(companies.id, c.co.id));
      await c.db.update(runners).set({ sandbox: tc.sandbox, sandboxCheckedAt: now }).where(eq(runners.id, c.runnerId));
      const row = await c.companyRow();

      expect(isFenceChosenOff(row, tc.sandbox.platform), tc.name).toBe(tc.fenceAllowed);
      expect(isGuardChosenOff(row, tc.sandbox.platform), tc.name).toBe(tc.guardAllowed);
      expect(fenceHold(row, tc.sandbox.level, tc.sandbox.platform ?? null), tc.name).toBe(tc.fenceAllowed ? null : FENCE_HELD);
      const expectedHold = !tc.fenceAllowed ? FENCE_HELD : !tc.guardAllowed ? GUARD_HELD : null;
      expect(agentHold(row, tc.sandbox, now, { requireProof: true, now }), tc.name).toBe(expectedHold);
      const fs = featureStates(row, tc.sandbox);
      expect(fs.fence.runWithout, tc.name).toBe(tc.fenceAllowed);
      expect(fs.guard.runWithout, tc.name).toBe(tc.guardAllowed);

      const fSweep = await fenceDefaultSweep(c.db, now);
      const gSweep = await guardHoldSweep(c.db, now);
      expect(fSweep.heldCards, tc.name).toBe(tc.fenceAllowed ? 0 : 1);
      expect(gSweep.raised, tc.name).toBe(tc.guardAllowed ? 0 : 1);
    }
  });

  it("never stores or returns a raw Docker daemon ID anywhere in DB tables or runner settings", async () => {
    const c = (ctx = await setup());
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_A }) }));
    await c.req("POST", `/api/companies/${c.co.id}/safety-choice`, { feature: "fence", run: true });
    await c.send(report({ level: "unavailable", guard: "absent", platform: plat({ hostId: HOST_A, kernel: "6.18.0" }) }));
    const dump = JSON.stringify({
      company: await c.companyRow(),
      runner: await c.db.select().from(runners).where(eq(runners.id, c.runnerId)),
      notifications: await c.flagNotices(),
      decisions: await c.db.select().from(decisions).where(eq(decisions.companyId, c.co.id)),
      activity: await c.db.select().from(activity).where(eq(activity.companyId, c.co.id)),
      api: (await c.req("GET", `/api/companies/${c.co.id}/runner`)).json(),
    });
    expect(dump).not.toContain(RAW_DAEMON_ID);
  });
});
