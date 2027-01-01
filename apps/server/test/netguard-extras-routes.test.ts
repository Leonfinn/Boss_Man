// BOS-3267: Settings → Extra addresses for a company, end to end on the server: the owner adds and removes, the company's
// allow list the launcher is sent carries it (with the private mark), nobody else can write, and a company package carries none.
import { randomBytes } from "node:crypto";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, companies, companyNetworkExtras, mcpServers, projects } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { GUARD_REFUSAL_RULE } from "@boss-man/shared";
import { record } from "../src/services/activity.js";
import { exportCompany } from "../src/services/company-export.js";
import { readPackage } from "../src/services/company-import.js";
import { LAUNCHER_ALLOW_MAX, MAX_EXTRAS_PER_COMPANY } from "../src/services/netguard-extras.js";

// The real activity writer, wrapped so one test can make it fail at the last step of an add.
vi.mock("../src/services/activity.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/services/activity.js")>();
  return { ...real, record: vi.fn(real.record) };
});

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const KEY = "launcher-key-".padEnd(43, "x");
type Call = { method: string; path: string; body: { allow?: string[]; private?: string[] } | undefined };

/** A stand-in launcher that remembers the calls it got. `down` makes every call fail like a launcher that is not running. */
function fakeLauncher() {
  const calls: Call[] = [];
  let guardAllow: string[] = [];
  let guardAvailable = true;
  let down = false;
  /** When set, the next allow-list send is "slow on the wire": it reaches the launcher (is recorded) only when this opens. */
  let gate: Promise<void> | undefined;
  let sawGated: (() => void) | undefined;
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (gate && method === "PUT" && url.pathname.endsWith("/allow")) {
      const wait = gate;
      gate = undefined;
      sawGated?.();
      await wait;
    }
    calls.push({ method, path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (down) throw new Error("connect ECONNREFUSED");
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && url.pathname === "/netguard") return guardAvailable ? json(200, { mode: "auto", allow: guardAllow }) : json(503, { error: "unavailable" });
    if (method === "GET" && url.pathname === "/runners") return json(200, []);
    if (method === "PUT") return json(200, { slug: url.pathname.split("/")[2], id: "abc" });
    return json(404, { error: "unknown" });
  }) as typeof globalThis.fetch;
  /** Makes the next allow-list send arrive late. Returns when it has started waiting, and the way to let it through. */
  const holdNextAllow = () => {
    let open!: () => void;
    gate = new Promise<void>((r) => (open = r));
    const started = new Promise<void>((r) => (sawGated = r));
    return { started, release: open };
  };
  return { fetch, calls, setDown: (v: boolean) => (down = v), setGuardAllow: (v: string[]) => (guardAllow = v), setGuardAvailable: (v: boolean) => (guardAvailable = v), holdNextAllow };
}

/** A made-up DNS: names not in the table do not exist. */
const dns = (table: Record<string, string[]> = {}) => async (host: string) => {
  const r = table[host];
  if (!r) throw new Error("ENOTFOUND");
  return r;
};

async function setup(table: Record<string, string[]> = {}) {
  const fake = fakeLauncher();
  const keyFile = path.join(mkdtempSync(path.join(tmpdir(), "bm-key-")), "key");
  writeFileSync(keyFile, `${KEY}\n`);
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, fetch: fake.fetch, launcher: { url: "http://launcher:3105", keyFile }, lookup: dns(table), workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "DELETE", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const make = async (name: string) => ((await req("POST", "/api/companies", { name })).json() as { company: { id: string } }).company.id;
  const homelab = await make("Home Lab Co");
  const other = await make("Other Co");
  // Company creation starts each runner in the background: GET /runners, then PUT the runner, then PUT its allow list (the last
  // call of the start). Wait until each company's allow list has reached the launcher, then run one send of our own per company:
  // sends are in order per company, so ours returns only after the start's send is done. Nothing of the setup is in flight when
  // the call log is cleared, so a later test's "nothing was sent" is about that test alone.
  await vi.waitFor(() => {
    for (const slug of ["home-lab-co", "other-co"]) expect(fake.calls.some((c) => c.method === "PUT" && c.path === `/runners/${slug}/allow`), slug).toBe(true);
  });
  await built.launcher.syncAllow(homelab);
  await built.launcher.syncAllow(other);
  fake.calls.length = 0;
  return { ...built, db, close, req, fake, homelab, other };
}
const allowPuts = (c: { fake: { calls: Call[] } }, slug: string) => c.fake.calls.filter((x) => x.method === "PUT" && x.path === `/runners/${slug}/allow`);

// Every test opens its own database and builds the whole app (the first one in a worker also loads it cold: 3 s on a quiet machine, more on a busy one).
// The package's vitest config allows 30 s for that; a run started from the repo root doesn't read it and would cut the first test at vitest's 5 s default, so the limit is stated here.
describe("extra addresses for a company (BOS-3267)", { timeout: 30_000 }, () => {
  it("gives each worker the same scoped addresses sent to its runner, with and without extras (BOS-4523)", async () => {
    const c = (ctx = await setup());
    c.fake.setGuardAllow(["192.168.10.1:22"]);
    await c.db.insert(mcpServers).values({ companyId: c.homelab, name: "Tools", url: "https://tools.example.lan:8443/mcp?key=made-up", transport: "http", allowPrivate: true });
    await c.db.insert(projects).values({ companyId: c.homelab, name: "Repo", repoUrl: "https://git.example.lan/group/repo.git", allowPrivate: true });
    await c.req("POST", `/api/companies/${c.homelab}/netguard-extras`, { address: "192.168.1.50:8443", note: "Example API" });
    await c.launcher.syncAllow(c.homelab);
    await c.launcher.syncAllow(c.other);
    await c.app.listen({ host: "127.0.0.1", port: 0 });
    const base = `http://127.0.0.1:${(c.app.server.address() as { port: number }).port}/mcp`;
    const read = async (companyId: string) => {
      const [worker] = await c.db.insert(agents).values({ companyId, name: `Worker ${randomUUID()}`, role: "worker", agentKind: "claude" } as never).returning();
      const token = await issueRunToken(c.db, { companyId, agentId: worker!.id, runId: randomUUID() });
      const client = new Client({ name: "test", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(base), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      try {
        const result = await client.callTool({ name: "network_guard_addresses", arguments: {} }) as { isError?: boolean; content: Array<{ text: string }> };
        expect(result.isError).not.toBe(true);
        return JSON.parse(result.content[0]!.text) as { serverWide: string[] | null; serverWideNote: string | null; company: { allow: string[]; private: string[]; automatic: string[]; extras: string[] }; extrasNote: string | null; rule: string };
      } finally { await client.close(); }
    };
    const a = await read(c.homelab);
    const b = await read(c.other);
    expect(a.serverWide).toEqual(["192.168.10.1:22"]);
    expect(a.company).toEqual({ ...allowPuts(c, "home-lab-co").at(-1)!.body, automatic: ["tools.example.lan:8443", "git.example.lan:443"], extras: ["192.168.1.50:8443"] });
    expect(b.company).toEqual({ ...allowPuts(c, "other-co").at(-1)!.body, automatic: [], extras: [] });
    expect(b.serverWide).toEqual(a.serverWide);
    expect(a.rule).toBe(GUARD_REFUSAL_RULE.slice(2));
    expect(a.rule).toContain("immediately refuses private connections outside its allowed addresses");
    expect(a.serverWideNote).toBeNull();
    expect(b.extrasNote).toBe("No extra addresses are configured for your company.");
    c.fake.setGuardAllow([]);
    expect((await read(c.other)).serverWideNote).toBe("No server-wide entries are configured.");
    c.fake.setGuardAvailable(false);
    const missing = await read(c.other);
    expect(missing.serverWide).toBeNull();
    expect(missing.serverWideNote).toBe("The server-wide list is unavailable.");
    expect(JSON.stringify(a)).not.toContain("/mcp?key=");
    expect(JSON.stringify(b)).not.toContain("192.168.1.50");
  });
  it("adds one for one company: the list sent to the launcher has it, with the private mark, and the other company's does not", async () => {
    const c = (ctx = await setup());
    const r = await c.req("POST", `/api/companies/${c.homelab}/netguard-extras`, { address: "192.168.1.50:8443", note: "TrueNAS API" });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toEqual({ added: ["192.168.1.50:8443"], sync: "sent" });
    // The same path as tool servers: PUT /runners/<slug>/allow with the plain list and the private list.
    const put = allowPuts(c, "home-lab-co").at(-1)!;
    expect(put.body).toEqual({ allow: ["192.168.1.50:8443"], private: ["192.168.1.50:8443"] });
    expect(allowPuts(c, "other-co")).toHaveLength(0);
    // Only this company's own list changes: the other company still gets an empty one.
    await c.req("POST", `/api/companies/${c.other}/netguard-extras`, { address: "192.168.1.60:80" });
    expect(allowPuts(c, "other-co").at(-1)!.body).toEqual({ allow: ["192.168.1.60:80"], private: ["192.168.1.60:80"] });
    expect(allowPuts(c, "home-lab-co").at(-1)!.body?.allow).toEqual(["192.168.1.50:8443"]);
  });

  it("a company with no extras gets exactly the list it got before this change: only its git host, and the other company none", async () => {
    const c = (ctx = await setup());
    // A project created before the feature (a git host, no extras row anywhere).
    await c.db.insert(projects).values({ companyId: c.homelab, name: "Site", repoUrl: "https://git.example.com/acme/site.git" });
    expect(await c.launcher.syncAllow(c.homelab)).toBe("sent");
    expect(allowPuts(c, "home-lab-co").at(-1)!.body).toEqual({ allow: ["git.example.com:443"], private: [] });
    expect(await c.launcher.syncAllow(c.other)).toBe("sent");
    expect(allowPuts(c, "other-co").at(-1)!.body).toEqual({ allow: [], private: [] });
    // The .env line (BOSSMAN_NETGUARD_ALLOW) is read by the launcher itself, never through this list, so adding an extra later leaves it alone.
    await c.req("POST", `/api/companies/${c.homelab}/netguard-extras`, { address: "192.168.1.50:8443" });
    expect([...(allowPuts(c, "home-lab-co").at(-1)!.body?.allow ?? [])].sort()).toEqual(["192.168.1.50:8443", "git.example.com:443"]);
  });

  it("makes one entry per port, lists them with the company and note, and removes them", async () => {
    const c = (ctx = await setup());
    const r = await c.req("POST", `/api/companies/${c.homelab}/netguard-extras`, { address: "192.168.1.50:80,443", note: "Home Assistant" });
    expect(r.json().added).toEqual(["192.168.1.50:80", "192.168.1.50:443"]);
    const list = (await c.req("GET", "/api/netguard-extras")).json() as { extras: { id: string; company: string; address: string; note: string; trusted: boolean; notAllowed: string | null }[]; companies: { name: string }[]; limits: { perCompany: number } };
    expect(list.extras.map((e) => [e.company, e.address, e.note, e.trusted, e.notAllowed])).toEqual([
      ["Home Lab Co", "192.168.1.50:443", "Home Assistant", true, null],
      ["Home Lab Co", "192.168.1.50:80", "Home Assistant", true, null],
    ]);
    expect(list.limits.perCompany).toBe(MAX_EXTRAS_PER_COMPANY);
    expect(list.companies.map((x) => x.name)).toEqual(["Home Lab Co", "Other Co"]);

    const gone = await c.req("DELETE", `/api/netguard-extras/${list.extras[0]!.id}`);
    expect(gone.json()).toMatchObject({ removed: "192.168.1.50:443", sync: "sent" });
    expect(allowPuts(c, "home-lab-co").at(-1)!.body?.allow).toEqual(["192.168.1.50:80"]);
    await c.req("DELETE", `/api/netguard-extras/${list.extras[1]!.id}`);
    expect(allowPuts(c, "home-lab-co").at(-1)!.body).toEqual({ allow: [], private: [] });
    expect((await c.req("DELETE", `/api/netguard-extras/${list.extras[1]!.id}`)).statusCode).toBe(404);
  });

  it("refuses a bad entry with its reason, saves nothing and sends nothing", async () => {
    const c = (ctx = await setup());
    for (const address of ["http://192.168.1.50/", "192.168.1.0/24:80", "*:80", "192.168.1.50:80-90", "[fd00::1]:80", "127.0.0.1:5432", "169.254.169.254:80", "db:5432", "93.184.216.34:443", "typo.example.com:80"]) {
      const r = await c.req("POST", `/api/companies/${c.homelab}/netguard-extras`, { address });
      expect(r.statusCode, address).toBe(400);
      expect(r.json().message, address).toMatch(/\S/);
    }
    expect(await c.db.select().from(companyNetworkExtras)).toHaveLength(0);
    expect(allowPuts(c, "home-lab-co")).toHaveLength(0);
    expect((await c.req("POST", "/api/companies/00000000-0000-4000-8000-000000000000/netguard-extras", { address: "192.168.1.50:80" })).statusCode).toBe(404);
    expect((await c.req("POST", `/api/companies/${c.homelab}/netguard-extras`, { address: "192.168.1.50:80", note: "x".repeat(81) })).statusCode).toBe(400);
  });

  it("needs a tick for an address in Docker's own range", async () => {
    const c = (ctx = await setup());
    const url = `/api/companies/${c.homelab}/netguard-extras`;
    const first = await c.req("POST", url, { address: "172.18.0.5:8080" });
    expect(first.statusCode).toBe(409);
    expect(first.json()).toMatchObject({ error: "needs_confirm" });
    expect(await c.db.select().from(companyNetworkExtras)).toHaveLength(0);
    expect((await c.req("POST", url, { address: "172.18.0.5:8080", confirmDockerRange: true })).statusCode).toBe(201);
  });

  it("refuses a duplicate, too many addresses for one company, and a list over the launcher's 100", async () => {
    const c = (ctx = await setup());
    const url = `/api/companies/${c.homelab}/netguard-extras`;
    expect((await c.req("POST", url, { address: "192.168.1.50:80" })).statusCode).toBe(201);
    expect((await c.req("POST", url, { address: "192.168.1.50:80" })).json()).toMatchObject({ error: "already_added" });
    for (let i = 1; i < MAX_EXTRAS_PER_COMPANY; i++) expect((await c.req("POST", url, { address: `192.168.2.${i}:80` })).statusCode).toBe(201);
    const over = await c.req("POST", url, { address: "192.168.3.1:80" });
    expect(over.statusCode).toBe(409);
    expect(over.json()).toMatchObject({ error: "too_many" });
    // A port list that would pass the limit is refused whole, not cut.
    await c.req("DELETE", `/api/netguard-extras/${(await c.db.select().from(companyNetworkExtras))[0]!.id}`);
    expect((await c.req("POST", url, { address: "192.168.3.1:80,81" })).statusCode).toBe(409);
    expect(await c.db.select().from(companyNetworkExtras)).toHaveLength(MAX_EXTRAS_PER_COMPANY - 1);
  });

  it("two adds at the same moment can't both fit into the last two places: one is refused and the list stays within the limit", async () => {
    const c = (ctx = await setup());
    const url = `/api/companies/${c.homelab}/netguard-extras`;
    for (let i = 1; i <= MAX_EXTRAS_PER_COMPANY - 2; i++) expect((await c.req("POST", url, { address: `192.168.2.${i}:80` })).statusCode).toBe(201);
    c.fake.calls.length = 0;
    const [a, b] = await Promise.all([c.req("POST", url, { address: "192.168.5.1:80,81" }), c.req("POST", url, { address: "192.168.5.2:80,81" })]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
    expect(await c.db.select().from(companyNetworkExtras).where(eq(companyNetworkExtras.companyId, c.homelab))).toHaveLength(MAX_EXTRAS_PER_COMPANY);
    // Whatever was sent to the launcher stayed within the extras limit.
    for (const put of allowPuts(c, "home-lab-co")) expect(put.body?.allow?.length ?? 0).toBeLessThanOrEqual(MAX_EXTRAS_PER_COMPANY);
  });

  it("an add that fails part-way leaves nothing behind: no rows, nothing sent, and the owner can try again", async () => {
    const c = (ctx = await setup());
    const url = `/api/companies/${c.homelab}/netguard-extras`;
    // The failure comes after the rows are inserted and before the add is complete (the activity line is the last step inside it).
    const original = vi.mocked(record).getMockImplementation()!;
    vi.mocked(record).mockImplementation((d, e) => {
      if (e.summary.startsWith("Owner opened")) throw new Error("injected failure after the insert");
      return original(d, e);
    });
    try {
      const failed = await c.req("POST", url, { address: "192.168.5.1:80,81" });
      expect(failed.statusCode).toBe(500);
    } finally {
      vi.mocked(record).mockImplementation(original);
    }
    expect(await c.db.select().from(companyNetworkExtras)).toHaveLength(0);
    expect(allowPuts(c, "home-lab-co")).toHaveLength(0);
    const again = await c.req("POST", url, { address: "192.168.5.1:80,81" });
    expect(again.statusCode).toBe(201);
    expect(await c.db.select().from(companyNetworkExtras)).toHaveLength(2);
  });

  it("a slow send for an earlier add can't put the older list back after a later add: the runner ends with both", async () => {
    const c = (ctx = await setup());
    const url = `/api/companies/${c.homelab}/netguard-extras`;
    // Add A's send is held on the way to the launcher; add B is saved and sent while it waits.
    const held = c.fake.holdNextAllow();
    const a = c.req("POST", url, { address: "192.168.5.1:80" });
    await held.started;
    const b = c.req("POST", url, { address: "192.168.5.2:80" });
    await vi.waitFor(async () => expect(await c.db.select().from(companyNetworkExtras)).toHaveLength(2));
    held.release();
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.statusCode, rb.statusCode]).toEqual([201, 201]);
    // What the launcher received last holds both addresses, whichever send was slow.
    expect([...(allowPuts(c, "home-lab-co").at(-1)!.body?.allow ?? [])].sort()).toEqual(["192.168.5.1:80", "192.168.5.2:80"]);
  });

  it("counts the company's tool servers and git hosts against the launcher's limit of 100 and refuses an add that would pass it", async () => {
    const c = (ctx = await setup());
    const url = `/api/companies/${c.homelab}/netguard-extras`;
    await c.db.insert(mcpServers).values(Array.from({ length: LAUNCHER_ALLOW_MAX - 5 }, (_, i) => ({ companyId: c.homelab, name: `tool-${i}`, url: `https://tool${i}.example.com/mcp`, transport: "http" as const })));
    const over = await c.req("POST", url, { address: "192.168.1.50:80,81,82,83,84,85" });
    expect(over.statusCode).toBe(409);
    expect(over.json()).toMatchObject({ error: "too_many" });
    expect(await c.db.select().from(companyNetworkExtras)).toHaveLength(0);
    expect((await c.req("POST", url, { address: "192.168.1.50:80,81,82,83,84" })).statusCode).toBe(201);
    expect(allowPuts(c, "home-lab-co").at(-1)!.body?.allow).toHaveLength(LAUNCHER_ALLOW_MAX);
  });

  it("saves it even when the launcher is down and says it goes out later; a server restart's sync sends it", async () => {
    const c = (ctx = await setup());
    c.fake.setDown(true);
    const r = await c.req("POST", `/api/companies/${c.homelab}/netguard-extras`, { address: "192.168.1.50:8443" });
    expect(r.statusCode).toBe(201);
    expect(r.json().sync).toBe("later");
    c.fake.setDown(false);
    c.fake.calls.length = 0;
    await c.launcher.syncAll(1, 1);
    expect(allowPuts(c, "home-lab-co").at(-1)!.body?.allow).toEqual(["192.168.1.50:8443"]);
  });

  it("a name that resolves to private addresses is trusted for them; a name later re-pointed is shown as not allowed", async () => {
    const c = (ctx = await setup({ "nas.example.com": ["192.168.1.50"] }));
    expect((await c.req("POST", `/api/companies/${c.homelab}/netguard-extras`, { address: "nas.example.com:443" })).statusCode).toBe(201);
    expect(allowPuts(c, "home-lab-co").at(-1)!.body).toEqual({ allow: ["nas.example.com:443"], private: ["nas.example.com:443"] });
    // A row saved without the private mark (a name that was public when saved) is not kept private by the guard, and the page says so.
    await c.db.update(companyNetworkExtras).set({ allowPrivate: false });
    const list = (await c.req("GET", "/api/netguard-extras")).json() as { extras: { trusted: boolean; notAllowed: string | null }[] };
    expect(list.extras[0]!.trusted).toBe(false);
    expect(list.extras[0]!.notAllowed).toMatch(/Not allowed/);
  });

  it("never sends a row that names one of Boss Man's own services, even if one was saved by hand", async () => {
    const c = (ctx = await setup());
    await c.db.insert(companyNetworkExtras).values([
      { companyId: c.homelab, address: "db:5432", allowPrivate: true },
      { companyId: c.homelab, address: "192.168.1.50:80", allowPrivate: true },
    ]);
    await c.launcher.syncAllow(c.homelab);
    expect(allowPuts(c, "home-lab-co").at(-1)!.body?.allow).toEqual(["192.168.1.50:80"]);
  });

  it("an agent or a visitor cannot add or remove, and the page is the owner's alone", async () => {
    const c = (ctx = await setup());
    const bearer = { authorization: "Bearer not-the-owner" };
    for (const [method, url, payload] of [
      ["POST", `/api/companies/${c.homelab}/netguard-extras`, { address: "192.168.1.50:80" }],
      ["DELETE", "/api/netguard-extras/00000000-0000-4000-8000-000000000000", undefined],
      ["GET", "/api/netguard-extras", undefined],
    ] as const) {
      expect((await c.app.inject({ method, url, payload: payload as object | undefined })).statusCode, `${method} ${url} without a login`).toBe(401);
      expect((await c.app.inject({ method, url, headers: bearer, payload: payload as object | undefined })).statusCode, `${method} ${url} with a made-up token`).toBe(401);
    }
    expect(await c.db.select().from(companyNetworkExtras)).toHaveLength(0);
  });

  it("leaves an activity line with the address and company, and removes the rows with the company; a package carries none", async () => {
    const c = (ctx = await setup());
    await c.req("POST", `/api/companies/${c.homelab}/netguard-extras`, { address: "192.168.1.50:8443", note: "TrueNAS API" });
    const [row] = await c.db.select().from(companyNetworkExtras);
    await c.req("DELETE", `/api/netguard-extras/${row!.id}`);
    const lines = (await c.db.select().from(activity).where(eq(activity.kind, "settings"))).map((a) => a.summary);
    expect(lines).toEqual([
      "Owner opened 192.168.1.50:8443 for Home Lab Co (network guard extra address)",
      "Owner closed 192.168.1.50:8443 for Home Lab Co (network guard extra address)",
    ]);

    await c.req("POST", `/api/companies/${c.homelab}/netguard-extras`, { address: "192.168.1.51:8443", note: "TrueNAS API" });
    const out = await exportCompany(c.db, c.homelab, { wiki: true, tickets: "all" });
    const text = JSON.stringify(readPackage(out!.bytes));
    expect(text).not.toContain("192.168.1.51");
    expect(text).not.toContain("network_guard_extras");
    await c.db.delete(companies).where(eq(companies.id, c.homelab));
    expect(await c.db.select().from(companyNetworkExtras)).toHaveLength(0);
  });
});
