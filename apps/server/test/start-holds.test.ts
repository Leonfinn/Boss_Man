// BOS-5074: one shared answer to "can this start, and if not, why?", used by the setup start block, the Board card and
// the task page. A connected runner that reports the fence unavailable and no owner choice must hold the task with the
// fence reason; the message clears by itself once the owner chooses or the fence works.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { startPromise, type RunnerCommand, type SandboxReport, type StartHold } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite, type Db } from "../src/db/client.js";
import { activity, checkJobs, companies, decisions, runs, tickets, wakes } from "../src/db/schema.js";
import { FENCE_HELD, FENCE_KEEP_STOPPED, FENCE_RUN_UNFENCED, fenceDefaultSweep, GUARD_HELD, GUARD_KEEP_STOPPED, guardHoldSweep } from "../src/services/fence-default.js";
import { HOLD_RELEASED_REASON } from "../src/services/maintenance.js";
import { untilWords } from "../src/services/start-holds.js";
import { HELD_ASSIGNED_TICKET, HELD_CHECK_RESULT } from "../src/services/wake-reasons.js";

const PLATFORM = { kernel: "6.1.0-test", dockerVersion: "27.0.1", osType: "linux" };
const report = (o: { level?: SandboxReport["level"]; guard?: "on" | "absent"; platform?: typeof PLATFORM } = {}): SandboxReport => ({
  landlockAbi: 6,
  errno: null,
  level: o.level ?? "full",
  missing: [],
  userns: false,
  probe: true,
  guard: { state: o.guard ?? "on", reason: o.guard === "absent" ? "connected to the gateway" : "refused at once", errno: null, ms: 3 },
  platform: o.platform ?? PLATFORM,
});

/** Counts the select reads a request makes (BOS-5074 review: no per-task query growth on a Board read). */
function countReads(inner: Db) {
  const reads = { on: false, queries: 0 };
  const wrap = (b: object): object =>
    new Proxy(b, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (typeof v !== "function") return v;
        if (prop === "then")
          return (ok?: (r: unknown) => unknown, bad?: (e: unknown) => unknown) =>
            v.call(
              target,
              (r: unknown) => {
                if (reads.on && Array.isArray(r)) reads.queries++;
                return ok ? ok(r) : r;
              },
              bad,
            );
        return (...a: unknown[]) => {
          const out = v.apply(target, a);
          return out && typeof out === "object" ? wrap(out) : out;
        };
      },
    });
  const db = new Proxy(inner, {
    get: (t, p) =>
      p === "select" || p === "selectDistinct"
        ? (...a: unknown[]) => wrap((t[p] as (...x: unknown[]) => object).apply(t, a))
        : Reflect.get(t, p, t),
  }) as Db;
  return { db, reads };
}

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db: rawDb, close } = await openPglite();
  const counted = countReads(rawDb);
  const db = counted.db;
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 60_000 }, workspaceRoot: "/ws", requireRunnerProof: true, now: () => new Date("2026-12-28T21:00:00Z") } as never);
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  // A working account for the CEO, so the only thing missing is the fence.
  const { secret } = (await req("POST", "/api/secrets", { name: "CEO Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json() as { secret: { id: string } };
  await req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
  const plan = (await req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic", secretId: secret.id })).json() as { id: string };
  expect((await req("PATCH", `/api/agents/${ceo.id}`, { fundingSourceId: plan.id, agentKind: "claude", model: "claude-sonnet-4-5" })).statusCode).toBe(200);
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  built.runners.connect(reg.runnerId, (c: RunnerCommand) => c.type === "run.start", ["fence"]);
  const send = (r: SandboxReport, at = new Date("2026-12-28T21:00:00Z")) => built.runners.recordSandbox(reg.runnerId, r, at);
  const ticket = async (title = "First task") => (await req("POST", `/api/projects/${project.id}/tickets`, { title, assigneeAgentId: ceo.id })).json() as { id: string };
  const block = async () => (await req("GET", `/api/companies/${company.id}/start-block`)).json() as { items: Array<{ id: string }>; holds: StartHold[]; companyName: string; someCanStart: boolean };
  const board = async (id: string) => ((await req("GET", `/api/projects/${project.id}/board`)).json() as { columns: Array<{ tickets: Array<{ id: string; startHold?: { code: string; reason?: string | null; variant?: string | null; until?: string | null } }> }> }).columns.flatMap((c) => c.tickets).find((t) => t.id === id)?.startHold ?? null;
  const detail = async (id: string) => (await req("GET", `/api/tickets/${id}`)).json() as { startHold?: { code: string; reason?: string | null; variant?: string | null; until?: string | null } | null };
  const cards = async (type: "fence_unavailable" | "guard_unavailable") =>
    (await db.select().from(decisions).where(eq(decisions.companyId, company.id))).filter((d) => (d.context as { type?: string } | null)?.type === type);
  // test-lines-ok: Settings choices and episode cards are written from separate real-time calls, so the later choice must have a later timestamp
  const pause = () => new Promise((r) => setTimeout(r, 5));
  return { ...built, db, reads: counted.reads, close, req, company, ceo, project, plan: plan.id, send, ticket, block, board, detail, cards, pause };
}

describe("the shared start check (BOS-5074)", () => {
  it("holds the first task for the fence and clears once the owner chooses or the fence works", async () => {
    const c = (ctx = await setup());
    await c.send(report({ level: "unavailable" }));
    const first = await c.ticket();
    const b = await c.block();
    expect(b.items).toEqual([]);
    expect(b.holds.map((h) => h.code)).toContain("fence");
    expect(b.holds.find((h) => h.code === "fence")?.variant ?? null).toBeNull();
    // A company-wide hold means no agent can start, so the Dashboard agrees with the bar.
    expect(b.someCanStart).toBe(false);
    // Board card and task page carry the same answer, with the assignee's name for {who}.
    const onBoard = await c.board(first.id);
    expect(onBoard).toMatchObject({ code: "fence", agentName: "CEO" });
    expect((await c.detail(first.id)).startHold).toMatchObject({ code: "fence", agentName: "CEO" });

    // Fence works again: the message clears on the next read, before any scheduler pass.
    await c.send(report({ level: "full", guard: "on" }));
    expect((await c.block()).holds.some((h) => h.code === "fence")).toBe(false);
    expect((await c.board(first.id))?.code).toBe("starting");
    expect((await c.detail(first.id)).startHold?.code).toBe("starting");

    // Unavailable again, then the owner chooses Off in Settings: clears the same way.
    await c.send(report({ level: "unavailable" }));
    expect((await c.board(first.id))?.code).toBe("fence");
    expect((await c.req("POST", `/api/companies/${c.company.id}/safety-choice`, { feature: "fence", run: true })).statusCode).toBe(200);
    expect((await c.block()).holds.some((h) => h.code === "fence")).toBe(false);
    expect((await c.board(first.id))?.code).toBe("starting");
  });

  it("BOS-5076: before the runner's first report there is no safety choice, and 'run without' is refused", async () => {
    const c = (ctx = await setup());
    const safety = async () => ((await c.req("GET", `/api/companies/${c.company.id}/runner`)).json() as { safety: unknown }).safety;
    expect(await safety()).toBeNull();
    for (const feature of ["fence", "guard"]) {
      expect((await c.req("POST", `/api/companies/${c.company.id}/safety-choice`, { feature, run: true })).statusCode).toBe(409);
    }
    const [row] = await c.db.select().from(companies).where(eq(companies.id, c.company.id));
    expect(row).toMatchObject({ fenceMode: "watch", fenceModeChosenAt: null, guardOffChosenAt: null });
    await c.send(report({ level: "unavailable", guard: "absent" }));
    expect(await safety()).toMatchObject({ fence: { proven: false }, guard: { proven: false } });
  });

  it("names the network guard when it is absent and no choice is made", async () => {
    const c = (ctx = await setup());
    await c.send(report({ level: "full", guard: "absent" }));
    const t = await c.ticket();
    expect((await c.block()).holds.map((h) => h.code)).toContain("guard");
    expect((await c.board(t.id))?.code).toBe("guard");
    expect((await c.detail(t.id)).startHold?.code).toBe("guard");
  });

  it("says when the task is only waiting for its run, when nothing is queued, and when the stored reason is unknown", async () => {
    const c = (ctx = await setup());
    await c.send(report());
    const t = await c.ticket();
    // The assigned wake waits its 10 s batch window: the task is only starting.
    expect((await c.board(t.id))?.code).toBe("starting");
    expect((await c.detail(t.id)).startHold?.code).toBe("starting");
    // A stored reason no one knows: say so with the reason, never "Starting soon" for ever.
    await c.db.update(wakes).set({ status: "deferred", statusReason: "a brand new hold" }).where(and(eq(wakes.ticketId, t.id), eq(wakes.status, "deferred")));
    expect(await c.board(t.id)).toMatchObject({ code: "unknown_reason", reason: "a brand new hold" });
    // Nothing is queued and nothing holds it: say so instead of claiming a start.
    await c.db.delete(wakes).where(eq(wakes.ticketId, t.id));
    expect((await c.board(t.id))?.code).toBe("no_start");
    expect((await c.detail(t.id)).startHold?.code).toBe("no_start");
  });

  it("maps the scheduler's stored holds to the same codes", async () => {
    const c = (ctx = await setup());
    await c.send(report({ level: "unavailable" }));
    const t = await c.ticket();
    await c.db.update(wakes).set({ status: "deferred", statusReason: FENCE_HELD }).where(eq(wakes.ticketId, t.id));
    expect((await c.board(t.id))?.code).toBe("fence");
    await c.send(report({ level: "full", guard: "absent" }));
    await c.db.update(wakes).set({ status: "deferred", statusReason: GUARD_HELD }).where(eq(wakes.ticketId, t.id));
    expect((await c.board(t.id))?.code).toBe("guard");
  });

  it("says when a quiet-hours wait ends in Soo's {time} form, and leaves it out when unknown", async () => {
    const c = (ctx = await setup());
    await c.send(report());
    const t = await c.ticket();
    const now = new Date("2026-12-28T21:00:00Z");
    await c.db.update(wakes).set({ status: "deferred", statusReason: "quiet hours", notBefore: new Date("2026-12-29T07:00:00Z") }).where(eq(wakes.ticketId, t.id));
    expect(await c.board(t.id)).toMatchObject({ code: "quiet_hours", until: ", on 29 Dec at 07:00 UTC" });
    await c.db.update(wakes).set({ notBefore: new Date("2026-12-28T23:30:00Z") }).where(eq(wakes.ticketId, t.id));
    const same = await c.board(t.id);
    expect(same).toMatchObject({ code: "quiet_hours", until: ", at 23:30 UTC" });
    await c.db.update(wakes).set({ notBefore: null }).where(eq(wakes.ticketId, t.id));
    expect((await c.board(t.id))?.until ?? null).toBeNull();
    expect(untilWords(new Date("2026-12-28T14:05:00Z"), now)).toBe(", at 14:05 UTC");
    expect(untilWords(new Date("2026-12-30T14:05:00Z"), now)).toBe(", on 30 Dec at 14:05 UTC");
  });

  it("words budget resets and a used-up probe without claiming a reset that was not given", async () => {
    const c = (ctx = await setup());
    await c.send(report());
    const t = await c.ticket();
    await c.db.update(wakes).set({ status: "deferred", statusReason: "budget limit reached", notBefore: new Date("2026-12-28T23:00:00Z") }).where(eq(wakes.ticketId, t.id));
    expect(await c.board(t.id)).toMatchObject({ code: "budget", variant: "reset", until: " at 23:00 UTC" });
    await c.db.update(wakes).set({ statusReason: "budget limit reached", notBefore: null }).where(eq(wakes.ticketId, t.id));
    expect(await c.board(t.id)).toMatchObject({ code: "budget", variant: null, until: null });
    await c.db
      .update(wakes)
      .set({ statusReason: "subscription used up: waiting for Claude Max to reset (no reset time given; Boss Man tries one run on it at 14:00 UTC)", notBefore: new Date("2026-12-28T23:30:00Z") })
      .where(eq(wakes.ticketId, t.id));
    expect(await c.board(t.id)).toMatchObject({ code: "used_up", variant: "noReset", until: " at 23:30 UTC" });
    await c.db
      .update(wakes)
      .set({ statusReason: "subscription used up: waiting for Claude Max to reset at Mon 28 Dec 23:30 UTC", notBefore: new Date("2026-12-28T23:30:00Z") })
      .where(eq(wakes.ticketId, t.id));
    expect(await c.board(t.id)).toMatchObject({ code: "used_up", variant: null, until: ", at 23:30 UTC" });
  });

  it("sends a paused assignee so the wizard and new-task form do not promise a start", async () => {
    const c = (ctx = await setup());
    await c.send(report());
    expect((await c.req("PATCH", `/api/agents/${c.ceo.id}`, { paused: true })).statusCode).toBe(200);
    const b = await c.block();
    expect(b.holds).toContainEqual(expect.objectContaining({ code: "agent_paused", agentId: c.ceo.id, agentName: "the CEO" }));
    const promise = startPromise({ block: b, assigneeId: c.ceo.id, assigneeName: "CEO", companyName: "App Co", companyId: c.company.id, mode: "wizard" });
    expect(promise?.text).toBe("Give it to the CEO. They start once you press Start next to their name on the Agents page.");
    const t = await c.ticket();
    expect((await c.board(t.id))?.code).toBe("agent_paused");
    expect((await c.detail(t.id)).startHold?.code).toBe("agent_paused");
  });

  it("ignores a colleague's wake on the task when reading the assignee's start", async () => {
    const c = (ctx = await setup());
    await c.send(report());
    const t = await c.ticket();
    const colleague = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Colleague" })).json() as { id: string };
    const until = new Date("2026-12-29T07:00:00Z");
    await c.db.update(wakes).set({ status: "deferred", statusReason: "quiet hours", notBefore: until }).where(and(eq(wakes.ticketId, t.id), eq(wakes.agentId, c.ceo.id)));
    // A later wake for a colleague on the same task must not hide the assignee's own quiet-hours wait.
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: colleague.id, ticketId: t.id, reason: "message", status: "queued", statusReason: null, priority: 2, createdAt: new Date(Date.now() + 60_000) });
    expect(await c.board(t.id)).toMatchObject({ code: "quiet_hours", until: ", on 29 Dec at 07:00 UTC" });
    // With no wake of its own, the answer is "nothing is set to start it", not the colleague's "Starting soon".
    await c.db.delete(wakes).where(and(eq(wakes.ticketId, t.id), eq(wakes.agentId, c.ceo.id)));
    expect((await c.board(t.id))?.code).toBe("no_start");
  });

  it("maps the scheduler's ordinary wait reasons to shared holds instead of raw internal text", async () => {
    const c = (ctx = await setup());
    await c.send(report());
    const t = await c.ticket();
    for (const reason of [HELD_CHECK_RESULT, HELD_ASSIGNED_TICKET]) {
      await c.db.update(wakes).set({ status: "queued", statusReason: reason }).where(and(eq(wakes.ticketId, t.id), eq(wakes.agentId, c.ceo.id)));
      const hold = await c.board(t.id);
      expect(hold).toMatchObject({ code: "slots_agent" });
      expect(hold?.reason ?? null).toBeNull();
    }
    await c.db.update(wakes).set({ status: "queued", statusReason: HOLD_RELEASED_REASON }).where(and(eq(wakes.ticketId, t.id), eq(wakes.agentId, c.ceo.id)));
    expect(await c.board(t.id)).toMatchObject({ code: "starting" });
    await c.db.update(wakes).set({ status: "queued", statusReason: "runner offline" }).where(and(eq(wakes.ticketId, t.id), eq(wakes.agentId, c.ceo.id)));
    expect((await c.board(t.id))?.code).toBe("runner");
  });

  it("shows fence 'kept stopped' only when the current episode's choice says so, not from an old choice or saved Watch", async () => {
    const c = (ctx = await setup());
    // Card answered Keep agents stopped in the current episode: stopped.
    await c.send(report({ level: "unavailable" }));
    await fenceDefaultSweep(c.db, new Date());
    const [firstCard] = await c.cards("fence_unavailable");
    expect((await c.req("POST", `/api/decisions/${firstCard!.id}/answer`, { answer: FENCE_KEEP_STOPPED })).statusCode).toBe(200);
    expect((await c.block()).holds.find((h) => h.code === "fence")).toMatchObject({ variant: "stopped" });
    // Fence works, then fails again: a new episode asks again instead of repeating the old choice.
    await c.pause();
    await c.send(report({ level: "full" }));
    await fenceDefaultSweep(c.db, new Date());
    await c.pause();
    await c.send(report({ level: "unavailable" }));
    await fenceDefaultSweep(c.db, new Date());
    const open = (await c.cards("fence_unavailable")).find((d) => d.status === "open")!;
    const choice = (await c.block()).holds.find((h) => h.code === "fence");
    expect(choice).toMatchObject({ cardId: open.id });
    expect(choice?.variant ?? null).toBeNull();
  });

  it("does not treat a saved Watch mode as 'kept stopped'", async () => {
    const c = (ctx = await setup());
    await c.send(report({ level: "full" }));
    expect((await c.req("PATCH", `/api/companies/${c.company.id}`, { fenceMode: "watch" })).statusCode).toBe(200);
    await c.pause();
    await c.send(report({ level: "unavailable" }));
    await fenceDefaultSweep(c.db, new Date());
    const open = (await c.cards("fence_unavailable")).find((d) => d.status === "open")!;
    const hold = (await c.block()).holds.find((h) => h.code === "fence");
    expect(hold).toMatchObject({ cardId: open.id });
    expect(hold?.variant ?? null).toBeNull();
  });

  it("uses the latest Settings fence choice in the current episode and ignores an older 'keep stopped'", async () => {
    const c = (ctx = await setup());
    await c.send(report({ level: "unavailable" }));
    await fenceDefaultSweep(c.db, new Date());
    await c.pause();
    expect((await c.req("POST", `/api/companies/${c.company.id}/safety-choice`, { feature: "fence", run: false })).statusCode).toBe(200);
    expect((await c.block()).holds.find((h) => h.code === "fence")).toMatchObject({ variant: "stopped" });
    // Fence works and fails again later: the old Settings "keep stopped" is not this episode's choice.
    await c.pause();
    await c.send(report({ level: "full" }));
    await fenceDefaultSweep(c.db, new Date());
    await c.pause();
    await c.send(report({ level: "unavailable" }));
    await fenceDefaultSweep(c.db, new Date());
    const open = (await c.cards("fence_unavailable")).find((d) => d.status === "open")!;
    const choice = (await c.block()).holds.find((h) => h.code === "fence");
    expect(choice).toMatchObject({ cardId: open.id });
    expect(choice?.variant ?? null).toBeNull();
    // A real "keep stopped" chosen in this episode shows as stopped again.
    await c.pause();
    await c.req("POST", `/api/companies/${c.company.id}/safety-choice`, { feature: "fence", run: false });
    expect((await c.block()).holds.find((h) => h.code === "fence")).toMatchObject({ variant: "stopped" });
    // A later "Run agents without the fence", then a host update: the old "keep stopped" does not come back.
    await c.pause();
    await c.req("POST", `/api/companies/${c.company.id}/safety-choice`, { feature: "fence", run: true });
    await c.pause();
    await c.send(report({ level: "unavailable", platform: { ...PLATFORM, kernel: "6.8.0-new" } }));
    await fenceDefaultSweep(c.db, new Date());
    const next = (await c.cards("fence_unavailable")).find((d) => d.status === "open")!;
    const after = (await c.block()).holds.find((h) => h.code === "fence");
    expect(after).toMatchObject({ cardId: next.id });
    expect(after?.variant ?? null).toBeNull();
  });

  it("answering Run without the fence lets the episode key go so a host update asks again", async () => {
    const c = (ctx = await setup());
    await c.send(report({ level: "unavailable" }));
    await fenceDefaultSweep(c.db, new Date());
    const [card] = await c.cards("fence_unavailable");
    expect((await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: FENCE_RUN_UNFENCED })).statusCode).toBe(200);
    const [answered] = await c.cards("fence_unavailable");
    expect(answered).toMatchObject({ status: "answered", dedupeKey: null });
    await c.pause();
    await c.send(report({ level: "unavailable", platform: { ...PLATFORM, kernel: "6.8.0-new" } }));
    await fenceDefaultSweep(c.db, new Date());
    const next = (await c.cards("fence_unavailable")).find((d) => d.status === "open")!;
    const hold = (await c.block()).holds.find((h) => h.code === "fence");
    expect(hold).toMatchObject({ cardId: next.id });
    expect(hold?.variant ?? null).toBeNull();
  });

  it("does the same for the network guard: current 'keep stopped' shows, old choice or host update asks again", async () => {
    const c = (ctx = await setup());
    await c.send(report({ guard: "absent" }));
    await guardHoldSweep(c.db, new Date());
    await c.pause();
    expect((await c.req("POST", `/api/companies/${c.company.id}/safety-choice`, { feature: "guard", run: false })).statusCode).toBe(200);
    expect((await c.block()).holds.find((h) => h.code === "guard")).toMatchObject({ variant: "stopped" });
    // Guard proven, then absent on a new kernel: old keep-stopped does not apply.
    await c.pause();
    await c.send(report({ guard: "on" }));
    await guardHoldSweep(c.db, new Date());
    await c.pause();
    await c.send(report({ guard: "absent", platform: { ...PLATFORM, kernel: "6.8.0-new" } }));
    await guardHoldSweep(c.db, new Date());
    const open = (await c.cards("guard_unavailable")).find((d) => d.status === "open")!;
    const choice = (await c.block()).holds.find((h) => h.code === "guard");
    expect(choice).toMatchObject({ cardId: open.id });
    expect(choice?.variant ?? null).toBeNull();
    // Chose Run without the guard on that kernel, then another kernel change: asked again, not "kept stopped".
    await c.pause();
    expect((await c.req("POST", `/api/companies/${c.company.id}/safety-choice`, { feature: "guard", run: true })).statusCode).toBe(200);
    await c.pause();
    await c.send(report({ guard: "absent", platform: { ...PLATFORM, kernel: "6.9.0-newer" } }));
    await guardHoldSweep(c.db, new Date());
    const next = (await c.cards("guard_unavailable")).find((d) => d.status === "open")!;
    const after = (await c.block()).holds.find((h) => h.code === "guard");
    expect(after).toMatchObject({ cardId: next.id });
    expect(after?.variant ?? null).toBeNull();
    // A card answered Keep agents stopped in this episode shows stopped.
    expect((await c.req("POST", `/api/decisions/${next.id}/answer`, { answer: GUARD_KEEP_STOPPED })).statusCode).toBe(200);
    expect((await c.block()).holds.find((h) => h.code === "guard")).toMatchObject({ variant: "stopped" });
  });

  for (const [feature, sweep, type, broken] of [
    ["fence", fenceDefaultSweep, "fence_unavailable", { level: "unavailable" }],
    ["guard", guardHoldSweep, "guard_unavailable", { guard: "absent" }],
  ] as const) {
    const choose = (c: Awaited<ReturnType<typeof setup>>, run: boolean) => c.req("POST", `/api/companies/${c.company.id}/safety-choice`, { feature, run });
    const open = async (c: Awaited<ReturnType<typeof setup>>) => (await c.cards(type)).filter((d) => d.status === "open");
    const hold = async (c: Awaited<ReturnType<typeof setup>>) => (await c.block()).holds.find((h) => h.code === feature);

    it(`BOS-5076: stopping agents again after running without the ${feature} shows the choice, not a new question`, async () => {
      const c = (ctx = await setup());
      await c.send(report(broken));
      await sweep(c.db, new Date());
      expect((await choose(c, true)).statusCode).toBe(200);
      expect(await hold(c)).toBeUndefined();
      expect((await choose(c, false)).statusCode).toBe(200);
      await sweep(c.db, new Date());
      expect(await open(c)).toEqual([]);
      expect(await hold(c)).toMatchObject({ variant: "stopped" });
    });

    it(`BOS-5076: a ${feature} card left open with the old one-paragraph text gets the new words`, async () => {
      const c = (ctx = await setup());
      await c.send(report(broken));
      await sweep(c.db, new Date());
      const [card] = await open(c);
      await c.db.update(decisions).set({ question: "Boss Man Co's agent work is held: an old card in one paragraph." }).where(eq(decisions.id, card!.id));
      await sweep(c.db, new Date());
      expect(await open(c)).toEqual([expect.objectContaining({ id: card!.id, question: card!.question })]);
    });

    it(`BOS-5076: a Settings choice to keep agents stopped answers the open ${feature} card`, async () => {
      const c = (ctx = await setup());
      await c.send(report(broken));
      await sweep(c.db, new Date());
      expect(await open(c)).toHaveLength(1);
      expect((await choose(c, false)).statusCode).toBe(200);
      await sweep(c.db, new Date());
      expect(await open(c)).toEqual([]);
      expect(await hold(c)).toMatchObject({ variant: "stopped" });
    });

    it(`BOS-5076: a ${feature} card still open after the owner chose to keep agents stopped is closed, and the choice stays`, async () => {
      const c = (ctx = await setup());
      await c.send(report(broken));
      await sweep(c.db, new Date());
      const [card] = await open(c);
      // What the upgrade leaves for an earlier Settings choice: the choice saved, its card never closed.
      await c.db.update(companies).set(feature === "fence" ? { fenceKeptStoppedAt: new Date() } : { guardKeptStoppedAt: new Date() }).where(eq(companies.id, c.company.id));
      await sweep(c.db, new Date());
      await sweep(c.db, new Date());
      expect((await c.cards(type)).map((d) => [d.id, d.status, d.dedupeKey])).toEqual([[card!.id, "withdrawn", null]]);
      expect(await hold(c)).toMatchObject({ variant: "stopped" });
    });

    it(`BOS-5076: a kept-stopped ${feature} choice survives a host update and ends once the ${feature} works`, async () => {
      const c = (ctx = await setup());
      await c.send(report(broken));
      await sweep(c.db, new Date());
      await choose(c, false);
      await c.send(report({ ...broken, platform: { ...PLATFORM, kernel: "6.8.0-new" } }));
      await sweep(c.db, new Date());
      expect(await open(c)).toEqual([]);
      expect(await hold(c)).toMatchObject({ variant: "stopped" });
      await c.send(report());
      await sweep(c.db, new Date());
      expect(await hold(c)).toBeUndefined();
      await c.send(report(broken));
      await sweep(c.db, new Date());
      expect(await open(c)).toHaveLength(1);
      expect((await hold(c))?.variant ?? null).toBeNull();
    });

    it(`BOS-5076: the ${feature} is never turned off unless the owner answers that it should be`, async () => {
      const c = (ctx = await setup());
      const unchanged = async () => {
        const [co] = await c.db.select().from(companies).where(eq(companies.id, c.company.id));
        expect(co!.fenceMode).not.toBe("off");
        expect(co!.guardOffChosenAt).toBeNull();
        expect(await hold(c)).toBeDefined();
      };
      await c.send(report(broken));
      await sweep(c.db, new Date());
      await sweep(c.db, new Date());
      await unchanged();
      const [card] = await open(c);
      expect((await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Keep agents stopped" })).statusCode).toBe(200);
      await c.send(report({ ...broken, platform: { ...PLATFORM, kernel: "6.8.0-new" } }));
      await sweep(c.db, new Date());
      await unchanged();
      await choose(c, false);
      await sweep(c.db, new Date());
      await unchanged();
    });
  }

  it("keeps the start reason after a colleague's run, an owner chat run or a refused start", async () => {
    const c = (ctx = await setup());
    await c.send(report());
    const t = await c.ticket();
    const colleague = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Colleague" })).json() as { id: string };
    // A colleague's finished run on the task, an owner chat run about it, and a limit-refused start that left it in Ready.
    await c.db.insert(runs).values({ companyId: c.company.id, agentId: colleague.id, ticketId: t.id, startedAt: new Date("2026-12-28T20:00:00Z"), endedAt: new Date("2026-12-28T20:05:00Z") });
    expect((await c.board(t.id))?.code).toBe("starting");
    expect((await c.detail(t.id)).startHold?.code).toBe("starting");
    await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.ceo.id, ticketId: t.id, purpose: "chat", startedAt: new Date("2026-12-28T20:10:00Z") });
    expect((await c.board(t.id))?.code).toBe("starting");
    await c.db.update(tickets).set({ systemState: "ready", wipHeldAt: new Date("2026-12-28T20:20:00Z") }).where(eq(tickets.id, t.id));
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: t.id, kind: "state", summary: "refused start held by the WIP limit", at: new Date("2026-12-28T20:20:00Z") });
    expect((await c.board(t.id))?.code).toBe("starting");
    expect((await c.detail(t.id)).startHold?.code).toBe("starting");
    // Only a real move into progress (wasStarted) stops explaining it.
    await c.db.update(tickets).set({ firstStartedAt: new Date("2026-12-28T20:30:00Z") }).where(eq(tickets.id, t.id));
    expect(await c.board(t.id)).toBeNull();
  });

  it("picks the queue wait words from which limits are over, not from the stored reason text", async () => {
    const c = (ctx = await setup());
    await c.send(report());
    // The queue limits exempt the CEO's own tickets, so use an ordinary worker.
    const worker = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Worker" })).json() as { id: string };
    expect((await c.req("PATCH", `/api/agents/${worker.id}`, { fundingSourceId: c.plan, agentKind: "claude", model: "claude-sonnet-4-5" })).statusCode).toBe(200);
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Worker task", assigneeAgentId: worker.id })).json() as { id: string };
    const openOwnerCard = async () => {
      await c.db.insert(decisions).values({ companyId: c.company.id, kind: "question", tier: "owner", question: "Which way?", options: ["Yes", "No"], recommendedOption: "Yes" });
    };
    const queuedCheck = async () => {
      const r = await c.ticket("Change being checked");
      await c.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, r.id));
      await c.db.delete(wakes).where(eq(wakes.ticketId, r.id));
      await c.db.insert(checkJobs).values({ companyId: c.company.id, projectId: c.project.id, ticketId: r.id, kind: "pre_review", scope: "quick", state: "queued", commit: "a".repeat(40), tree: "a".repeat(40) });
    };
    // Only items needing the owner are over their limit.
    await c.db.update(companies).set({ holdStartsOwnerWaiting: 1 }).where(eq(companies.id, c.company.id));
    await openOwnerCard();
    expect(await c.board(t.id)).toMatchObject({ code: "queue", variant: "ownerQueue" });
    expect((await c.detail(t.id)).startHold).toMatchObject({ code: "queue", variant: "ownerQueue" });
    // Both the owner's items and the check queue are over their limits.
    await c.db.update(companies).set({ holdStartsQuickChecksQueued: 1 }).where(eq(companies.id, c.company.id));
    await queuedCheck();
    expect(await c.board(t.id)).toMatchObject({ code: "queue", variant: "ownerQueueBoth" });
    // Only the check queue is over: plain queue words, no owner button.
    await c.db.update(companies).set({ holdStartsOwnerWaiting: null }).where(eq(companies.id, c.company.id));
    const plain = await c.board(t.id);
    expect(plain).toMatchObject({ code: "queue" });
    expect(plain?.variant ?? null).toBeNull();
  });

  it("does not grow the database reads of a Board start check with the number of unstarted tasks", async () => {
    const c = (ctx = await setup());
    await c.send(report());
    // Turn both queue start limits on too, so the queue counts path is part of what is measured.
    expect((await c.req("PATCH", `/api/companies/${c.company.id}`, { holdStartsQuickChecksQueued: 100, holdStartsOwnerWaiting: 100 })).statusCode).toBe(200);
    const add = async (n: number) => {
      for (let i = 0; i < n; i++) await c.ticket(`Start check task ${n}-${i}`);
    };
    const readsForBoard = async () => {
      c.reads.on = true;
      c.reads.queries = 0;
      const r = await c.req("GET", `/api/projects/${c.project.id}/board`);
      c.reads.on = false;
      expect(r.statusCode).toBe(200);
      return c.reads.queries;
    };
    await add(15);
    await readsForBoard(); // settle any first-read cache (queue tally) before counting
    const small = await readsForBoard();
    await add(15);
    const large = await readsForBoard();
    expect(small).toBeGreaterThan(0);
    expect(large).toBeLessThanOrEqual(small + 2);
  });
});
