// BOS-993: "Checks at once" reaches the runners with no host step. Saving a new number tells the launcher, and recreates the
// runners (the settings drain: each as its company goes idle, agents woken afterwards) only when one is on a different limit.
// The panel shows the limit in force and why it is lower than the setting.
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, checkWorkers, projects } from "../src/db/schema.js";

let ctx: { app: { close: () => Promise<unknown> }; close: () => Promise<unknown> } | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const KEY = "launcher-key-".padEnd(43, "x");
const GIB = 1024 ** 3;

/** A stand-in launcher: one runner, a plan it works out from `cap` (the most slots the host allows), and a recorded call order. */
function fakeLauncher() {
  const calls: string[] = [];
  // BOS-1498: `agents` is what the server last sent; `sized` turns on the agents formula (off: the old 13 GB base, as the tests
  // above expect); `old` makes it a launcher from before BOS-1498, which refuses any body but { slots }; `runnerBytes` overrides the runner's size.
  const st = { requested: null as number | null, cap: 8, runnerSlots: 1, current: false, agents: null as number | null, sized: false, old: false, runnerBytes: null as number | null, bodies: [] as unknown[] };
  const bytes = (slots: number) => (st.sized && st.agents !== null ? 2 + st.agents + 3 * slots : 13 + 3 * slots) * GIB;
  const plan = () => {
    const slots = st.requested === null ? 1 : Math.min(st.requested, st.cap);
    return { requested: st.requested, slots, memoryBytes: bytes(slots), reason: st.requested !== null && slots < st.requested ? `Not enough free memory for ${st.requested}.` : null, ...(st.old ? {} : { agents: st.agents, why: `${bytes(slots) / GIB} GB: ${st.agents} agents at once and ${slots} check.` }) };
  };
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push(`${method} ${url.pathname}${method === "PUT" && url.pathname === "/checks" ? ` ${body.slots}` : ""}`);
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && url.pathname === "/runners") return json(200, [{ slug: "app-co", state: "running", status: "Up", image: "boss-man-runner:current", current: true }]);
    if (method === "GET" && url.pathname === "/checks") return json(200, { ...plan(), runners: [{ slug: "app-co", slots: st.runnerSlots, memoryBytes: st.runnerBytes ?? bytes(st.runnerSlots) }] });
    if (method === "PUT" && url.pathname === "/checks") {
      st.bodies.push(body);
      if (st.old && Object.keys(body).length !== 1) return json(400, { error: "Send { slots }." });
      st.requested = body.slots;
      if (body.agents !== undefined) st.agents = body.agents;
      return json(200, plan());
    }
    if (method === "PUT") return json(200, { slug: url.pathname.split("/")[2], id: "x" });
    if (method === "POST" && url.pathname === "/runners/app-co/recreate") return (st.runnerSlots = plan().slots), (st.runnerBytes = null), json(200, { slug: "app-co" });
    return json(404, { error: "unknown" });
  }) as typeof globalThis.fetch;
  return { fetch, calls, st };
}

/**
 * BOS-4348 (infra review): a launcher that shares the host (it sends a budget with peerIdleBytes, as since BOS-4106) and sizes
 * app-co's runner from the per-company need it was last sent: 2 GB + 1 GB an agent + 5 GB a check when `checks` is true, at most
 * the 20 GB one runner may have here. Until it is sent a need, the runner keeps its earlier 24 GB (BOS-1498's kept size).
 * apps/launcher/test/memory-budget.test.ts proves the real launcher's sizing for the same input.
 */
function sharingLauncher() {
  const calls: string[] = [];
  const CEILING = 20 * GIB;
  const st = { slots: 1, agents: 6 as number | null, companies: undefined as Record<string, { agents: number; checks: boolean }> | undefined, runnerBytes: 24 * GIB, runnerSlots: 1, memoryLimitSupported: undefined as boolean | null | undefined, bodies: [] as unknown[] };
  const plan = () => {
    const need = st.companies?.["app-co"];
    if (!need) return { plannedBytes: st.runnerBytes, plannedSlots: st.runnerSlots, neededBytes: undefined };
    const neededBytes = (2 + need.agents + (need.checks ? 5 * st.slots : 0)) * GIB;
    const plannedBytes = Math.min(CEILING, neededBytes);
    const plannedSlots = need.checks ? Math.min(st.slots, Math.floor((plannedBytes / GIB - 2 - need.agents) / 5)) : 0;
    return { plannedBytes, plannedSlots, neededBytes };
  };
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push(`${method} ${url.pathname}`);
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    const checks = () => {
      const p = plan();
      const budget = { hostBytes: 40 * GIB, reserveBytes: 6 * GIB, otherLimitedBytes: 8 * GIB, guardBytes: 0, others: [{ name: "some-tool", memoryBytes: 8 * GIB }], unlimited: [], budgetBytes: 26 * GIB, peerIdleBytes: GIB, short: [], needBytes: p.neededBytes ?? p.plannedBytes, runnersBytes: p.plannedBytes, scaled: false, over: false };
      return { requested: st.slots, slots: p.plannedSlots, memoryBytes: p.plannedBytes, reason: null, agents: st.agents, why: `${p.plannedBytes / GIB} GB.`, ceilingBytes: CEILING, budget, companies: st.companies, ...(st.memoryLimitSupported === undefined ? {} : { memoryLimitSupported: st.memoryLimitSupported }), runners: [{ slug: "app-co", slots: st.runnerSlots, memoryBytes: st.runnerBytes, ...p }] };
    };
    if (method === "GET" && url.pathname === "/runners") return json(200, [{ slug: "app-co", state: "running", status: "Up", image: "boss-man-runner:current", current: true }]);
    if (method === "GET" && url.pathname === "/checks") return json(200, checks());
    if (method === "PUT" && url.pathname === "/checks") {
      st.bodies.push(body);
      st.slots = body.slots;
      if (body.agents !== undefined) st.agents = body.agents;
      if (body.companies !== undefined) st.companies = body.companies;
      return json(200, checks());
    }
    if (method === "PUT") return json(200, { slug: url.pathname.split("/")[2], id: "x" });
    if (method === "POST" && url.pathname === "/runners/app-co/recreate") {
      const p = plan();
      st.runnerBytes = p.plannedBytes;
      st.runnerSlots = p.plannedSlots;
      return json(200, { slug: "app-co" });
    }
    return json(404, { error: "unknown" });
  }) as typeof globalThis.fetch;
  return { fetch, calls, st };
}

const setup = () => setupWith(fakeLauncher);

async function setupWith<F extends { fetch: typeof globalThis.fetch; calls: string[] }>(make: () => F) {
  const fake = make();
  const keyFile = path.join(mkdtempSync(path.join(tmpdir(), "bm-key-")), "key");
  writeFileSync(keyFile, `${KEY}\n`);
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, fetch: fake.fetch, launcher: { url: "http://launcher:3105", keyFile }, workspaceRoot: "/ws" } as never);
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "PUT" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  // Starting a company's runner sends PUT /runners/app-co then PUT /runners/app-co/allow; wait for the second, or a loaded
  // runner can land it after the clear below and it becomes calls[0] (BOS-1303).
  await vi.waitFor(() => expect(fake.calls).toContain("PUT /runners/app-co/allow"));
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  built.runners.connect(reg.runnerId, () => true, ["queued_checks"]);
  fake.calls.length = 0;
  return { ...built, db, close, req, fake };
}

describe("Checks at once reaches the runners (BOS-993)", () => {
  it("a changed number tells the launcher first, then recreates the out-of-date runner through the settings drain", async () => {
    const c = (ctx = await setup());
    const r = await c.req("PUT", "/api/settings/check-queue", { mode: "server", slots: 2 });
    expect(r.json()).toMatchObject({ slots: 2, applying: true });
    // BOS-4032: the save first reads the launcher (GET /checks, to learn whether it shares the machine), then sends the number.
    expect(c.fake.calls.filter((x) => x.startsWith("PUT /checks"))[0]).toBe("PUT /checks 2");
    expect(c.fake.calls.some((x) => x.includes("recreate"))).toBe(false);
    // The hold is the settings kind, so the panel says so and agents are woken when it ends.
    // The drain runs on a timer in production; one pass here swaps the idle company's runner.
    await c.maintenance.step();
    expect(c.fake.calls).toContain("POST /runners/app-co/recreate");
    // The recreate hook tells the launcher the number again, so a launcher that lost it still builds the runner right.
    const at = c.fake.calls.indexOf("POST /runners/app-co/recreate");
    expect(c.fake.calls.slice(0, at).filter((x) => x === "PUT /checks 2").length).toBeGreaterThanOrEqual(2);
  });

  it("an unchanged number, or runners already on the limit, start no restart", async () => {
    const c = (ctx = await setup());
    await c.req("PUT", "/api/settings/check-queue", { mode: "server", slots: 1 }); // 1 is the default: nothing changed
    expect(c.fake.calls.filter((x) => x.startsWith("PUT /checks") || x.includes("recreate"))).toEqual([]);
    // A new number the runner already has (the host only allows 1): the launcher is told, nothing is restarted.
    c.fake.st.cap = 1;
    const r = await c.req("PUT", "/api/settings/check-queue", { mode: "server", slots: 3 });
    expect(r.json()).toMatchObject({ slots: 3, applying: false });
    expect(c.fake.calls).toContain("PUT /checks 3");
    expect(c.fake.calls.some((x) => x.includes("recreate"))).toBe(false);
  });

  it("the panel's view carries the limit in force, why it is lower than the setting, and how many runners are still on the old one", async () => {
    const c = (ctx = await setup());
    c.fake.st.cap = 2;
    c.fake.st.requested = 4; // as if the launcher was already told
    await c.req("PUT", "/api/settings/check-queue", { mode: "server", slots: 4 });
    const v = (await c.req("GET", "/api/settings/check-queue")).json() as { slots: number; runner: { slots: number; memoryBytes: number; reason: string | null; pending: number } };
    expect(v.slots).toBe(4);
    expect(v.runner).toMatchObject({ slots: 2, memoryBytes: 19 * GIB, reason: "Not enough free memory for 4." });
  });
});

describe("Agents at once sizes the runners (BOS-1498)", () => {
  it("a changed Agents at once tells the launcher both numbers and recreates a runner that would change; an unchanged one does nothing", async () => {
    const c = (ctx = await setup());
    c.fake.st.sized = true;
    c.fake.st.agents = 6; // the defaults: 4 in a company + 2 background
    c.fake.st.runnerBytes = 11 * GIB;
    // Same limits as the defaults: nothing is sent.
    await c.req("PUT", "/api/run-limits", { instance: 8, company: 4, background: 2 });
    expect(c.fake.st.bodies).toEqual([]);
    const r = await c.req("PUT", "/api/run-limits", { instance: 8, company: 2, background: 0 });
    expect(r.statusCode).toBe(200);
    expect(c.fake.st.bodies).toEqual([{ slots: 1, agents: 2 }]);
    expect((await c.req("GET", "/api/settings/check-queue")).json()).toMatchObject({ runner: { memoryBytes: 7 * GIB, pending: 1, memoryLine: "Has 11 GB now; from its next restart, 7 GB: 2 agents at once and 1 check." } });
    await c.maintenance.step();
    expect(c.fake.calls).toContain("POST /runners/app-co/recreate");
    expect((await c.req("GET", "/api/settings/check-queue")).json()).toMatchObject({ runner: { pending: 0, memoryLine: "7 GB: 2 agents at once and 1 check." } });
  });

  it("BOS-5070: Settings carries the launcher's say that Docker can't limit memory", async () => {
    const c = (ctx = await setupWith(sharingLauncher));
    c.fake.st.memoryLimitSupported = false;
    const view = (await c.req("GET", "/api/settings/check-queue")).json() as { runner: { memoryLine: string } };
    expect(view.runner.memoryLine).toContain("This machine's Docker can't limit memory, so app-co's runner can use as much as is free.");
  });

  it("BOS-5070: the wizard's runner view shows nothing from a launcher that sends no budget", async () => {
    const c = (ctx = await setup());
    c.fake.st.sized = true;
    c.fake.st.agents = 3;
    const companyId = ((await c.req("GET", "/api/companies")).json() as { id: string }[])[0]!.id;
    expect((await c.req("GET", `/api/companies/${companyId}/runner`)).json()).toMatchObject({ memoryLine: null });
  });

  it("a lowered setting with a check worker taking both kinds keeps the runner's check memory, and Settings says why it is under its need (BOS-4348)", async () => {
    // 16 Dec 2026: Boss Man Co has a code project and a check worker taking both kinds. A lowered setting moved the runner off its
    // kept size; the server sent checks: false, so the launcher sized it for agents alone (13 GB) while it still ran 3 checks.
    const c = (ctx = await setupWith(sharingLauncher));
    const companyId = ((await c.req("GET", "/api/companies")).json() as { id: string }[])[0]!.id;
    await c.db.insert(projects).values({ companyId, name: "Code", repoUrl: "https://example.com/app.git" });
    for (let i = 0; i < 12; i++) await c.db.insert(agents).values({ companyId, name: `Agent ${i}`, role: "worker", agentKind: "claude" });
    await c.db.insert(checkWorkers).values({ name: "worker-a", tokenHash: "hash-a", companyIds: [companyId], takes: "both", slots: 3, enabled: true });
    await c.req("PUT", "/api/settings/check-queue", { mode: "server", slots: 3 });
    // The owner lowers Agents at once (4 + 2 background to 4 + 1): the launcher is sent the company's need, checks included.
    expect((await c.req("PUT", "/api/run-limits", { instance: 8, company: 4, background: 1 })).statusCode).toBe(200);
    expect(c.fake.st.bodies.at(-1)).toMatchObject({ slots: 3, companies: { "app-co": { agents: 5, checks: true } } });
    // 2 + 5 + 3 x 5 = 22 GB needed; 20 GB is the most one runner may have here, and Settings says so (not 7 GB for agents alone).
    const view = (await c.req("GET", "/api/settings/check-queue")).json() as { runner: { memoryLine: string; pending: number } };
    expect(view.runner.memoryLine).toContain("app-co's runner can use up to 24 GB now, and up to 20 GB after its next restart. With its settings it needs 22 GB, so its agents may be slow or stop part-way.");
    expect(view.runner.memoryLine).toContain("To give it more memory, give some-tool a smaller memory limit, lower Agents at once or add memory to this machine.");
    expect(view.runner.pending).toBe(1);
    // Once recreated it runs at 20 GB with 2 checks, and still says why it is under its need.
    await c.maintenance.step();
    expect(c.fake.calls).toContain("POST /runners/app-co/recreate");
    expect(c.fake.st).toMatchObject({ runnerBytes: 20 * GIB, runnerSlots: 2 });
    const after = (await c.req("GET", "/api/settings/check-queue")).json() as { runner: { memoryLine: string; pending: number } };
    expect(after.runner).toMatchObject({ pending: 0 });
    expect(after.runner.memoryLine).toContain("app-co's runner can use up to 20 GB. With its settings it needs 22 GB, so its agents may be slow or stop part-way.");
  });

  it("an older launcher that refuses the agents number still gets Checks at once", async () => {
    const c = (ctx = await setup());
    c.fake.st.old = true;
    const r = await c.req("PUT", "/api/settings/check-queue", { mode: "server", slots: 2 });
    expect(r.json()).toMatchObject({ slots: 2, applying: true });
    expect(c.fake.st.bodies).toEqual([{ slots: 2, agents: 6 }, { slots: 2 }]);
    expect(c.fake.st.requested).toBe(2);
  });
});
