// BOS-5074: one shared answer to "can this start, and if not, why?", used by the setup start block, the Board card and
// the task page. A connected runner that reports the fence unavailable and no owner choice must hold the task with the
// fence reason; the message clears by itself once the owner chooses or the fence works.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { RunnerCommand, SandboxReport } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { wakes } from "../src/db/schema.js";
import { FENCE_HELD, GUARD_HELD } from "../src/services/fence-default.js";
import { untilWords } from "../src/services/start-holds.js";

const PLATFORM = { kernel: "6.1.0-test", dockerVersion: "27.0.1", osType: "linux" };
const report = (o: { level?: SandboxReport["level"]; guard?: "on" | "absent" } = {}): SandboxReport => ({
  landlockAbi: 6,
  errno: null,
  level: o.level ?? "full",
  missing: [],
  userns: false,
  probe: true,
  guard: { state: o.guard ?? "on", reason: o.guard === "absent" ? "connected to the gateway" : "refused at once", errno: null, ms: 3 },
  platform: PLATFORM,
});

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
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
  const send = (r: SandboxReport, at = new Date()) => built.runners.recordSandbox(reg.runnerId, r, at);
  const ticket = async (title = "First task") => (await req("POST", `/api/projects/${project.id}/tickets`, { title, assigneeAgentId: ceo.id })).json() as { id: string };
  const block = async () => (await req("GET", `/api/companies/${company.id}/start-block`)).json() as { items: unknown[]; holds: Array<{ code: string; variant?: string | null; cardId?: string | null }>; companyName: string; someCanStart: boolean };
  const board = async (id: string) => ((await req("GET", `/api/projects/${project.id}/board`)).json() as { columns: Array<{ tickets: Array<{ id: string; startHold?: { code: string; reason?: string | null; variant?: string | null; until?: string | null } }> }> }).columns.flatMap((c) => c.tickets).find((t) => t.id === id)?.startHold ?? null;
  const detail = async (id: string) => (await req("GET", `/api/tickets/${id}`)).json() as { startHold?: { code: string; reason?: string | null; variant?: string | null; until?: string | null } | null };
  return { ...built, db, close, req, company, ceo, project, send, ticket, block, board, detail };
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
});
