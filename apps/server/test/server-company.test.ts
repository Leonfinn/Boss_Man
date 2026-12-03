// BOS-3461: the owner picks which company looks after the server. Every server-level card and alert goes to that
// company's CEO (the oldest company by default); a removed or paused choice falls back to the oldest active company and
// tells the owner once; Boss Man's own repo facts stay on the oldest company whatever the choice.
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, companies, decisions, notifications, settings } from "../src/db/schema.js";
import { oldestCompany, resolveServerCompany, serverCeo, serverCompany, setServerCompany } from "../src/services/server-company.js";
import { serverIsGoLive } from "../src/services/go-live-wait.js";
import { signedInOwner } from "./helpers/owner-session.js";

// Made-up token shape, joined at run time so this file holds no key-shaped line for the secret scans (BOS-1932).
const GIT_TOKEN = ["ghp", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("_");
const DAY = 86_400_000;
const A = "a".repeat(40);
const B = "b".repeat(40);

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  if (ctx?.dir) await rm(ctx.dir, { recursive: true, force: true });
  ctx = undefined;
});

async function setup(opts: { deployer?: boolean } = {}) {
  let dir: string | undefined;
  if (opts.deployer) {
    dir = await mkdtemp(path.join(tmpdir(), "bm-server-company-"));
    await mkdir(path.join(dir, "inbox"));
    await mkdir(path.join(dir, "outbox"));
    await writeFile(path.join(dir, "outbox", "host.json"), JSON.stringify({ version: 1, name: "host-1", writtenAt: "2026-10-20T12:00:00Z", ownership: [], deployer: { scriptSha: "1".repeat(64), repoSha: "1".repeat(64) } }));
  }
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", deployerDir: dir });
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const company = async (name: string) => {
    const r = (await req("POST", "/api/companies", { name })).json() as { company: { id: string }; ceo: { id: string } };
    return { id: r.company.id, ceo: r.ceo.id };
  };
  // Made one after the other, so the first is the oldest.
  const first = await company("First Co");
  const tech = await company("Tech Co");
  return { ...built, db, close, dir, req, first, tech };
}

describe("server company: the lookup (BOS-3461)", () => {
  it("defaults to the oldest company, takes the owner's choice, and null goes back to the default", async () => {
    const c = (ctx = await setup());
    expect(await serverCompany(c.db)).toBe(c.first.id);
    expect(await setServerCompany(c.db, c.tech.id)).toBe(true);
    expect(await serverCompany(c.db)).toBe(c.tech.id);
    expect((await serverCeo(c.db))?.id).toBe(c.tech.ceo);
    // Boss Man's own repo stays on the oldest company whatever the choice.
    expect(await oldestCompany(c.db)).toBe(c.first.id);
    expect(await serverIsGoLive(c.db, c.first.id)).toBe(true);
    expect(await serverIsGoLive(c.db, c.tech.id)).toBe(false);
    expect(await setServerCompany(c.db, null)).toBe(true);
    expect(await serverCompany(c.db)).toBe(c.first.id);
  });

  it("refuses a company that doesn't exist and keeps the saved choice", async () => {
    const c = (ctx = await setup());
    await setServerCompany(c.db, c.tech.id);
    expect(await setServerCompany(c.db, "00000000-0000-4000-8000-000000000000")).toBe(false);
    expect(await serverCompany(c.db)).toBe(c.tech.id);
  });

  it("a paused choice falls back to the oldest active company and tells the owner once; resuming it ends the fallback", async () => {
    const c = (ctx = await setup());
    await setServerCompany(c.db, c.tech.id);
    await c.db.update(companies).set({ paused: true }).where(eq(companies.id, c.tech.id));
    const told: { title: string; body?: string | null }[] = [];
    const notify = async (n: { title: string; body?: string | null }) => void told.push(n);
    expect(await serverCompany(c.db, { notify })).toBe(c.first.id);
    expect(await serverCompany(c.db, { notify })).toBe(c.first.id);
    expect(told).toHaveLength(1);
    expect(told[0]!.title).toBe("Server cards now go to First Co");
    expect(told[0]!.body).toBe("Tech Co is paused, so server cards and alerts go to First Co's CEO. Choose again in Settings → Server and runner → This server.");
    await c.db.update(companies).set({ paused: false }).where(eq(companies.id, c.tech.id));
    expect(await serverCompany(c.db, { notify })).toBe(c.tech.id);
    // Paused again later: a new fallback, so the owner is told again.
    await c.db.update(companies).set({ paused: true }).where(eq(companies.id, c.tech.id));
    await serverCompany(c.db, { notify });
    expect(told).toHaveLength(2);
  });

  it("a removed choice falls back, never to a missing company; the oldest paused one is skipped too", async () => {
    const c = (ctx = await setup());
    await setServerCompany(c.db, c.tech.id);
    await c.db.update(companies).set({ paused: true }).where(eq(companies.id, c.first.id));
    expect(await resolveServerCompany(c.db)).toMatchObject({ id: c.tech.id, fallback: null });
    // As if the chosen company had been removed: the saved id (plain JSON, no foreign key) names nothing.
    await c.db.update(settings).set({ value: { companyId: "00000000-0000-4000-8000-000000000000" } }).where(eq(settings.key, "server_company"));
    const r = await resolveServerCompany(c.db);
    // First Co is paused, so the oldest active one, Tech Co, gets the cards.
    expect(r.id).toBe(c.tech.id);
    expect(r.fallback).toMatchObject({ why: "removed", chosenName: null, usedId: c.tech.id });
    // Every company paused: still the oldest of all, never null while a company exists.
    await c.db.update(companies).set({ paused: true }).where(eq(companies.id, c.tech.id));
    expect(await serverCompany(c.db)).toBe(c.first.id);
  });

  it("serverCeo skips a retired CEO", async () => {
    const c = (ctx = await setup());
    await setServerCompany(c.db, c.tech.id);
    await c.db.update(agents).set({ retiredAt: new Date() }).where(eq(agents.id, c.tech.ceo));
    expect(await serverCeo(c.db)).toBeNull();
  });
});

describe("server company: the owner's route (BOS-3461)", () => {
  it("GET lists every company with the oldest as default; PUT saves, null clears, an unknown id is a 400", async () => {
    const c = (ctx = await setup());
    const view = (await c.req("GET", "/api/settings/server-company")).json();
    expect(view).toMatchObject({ chosen: null, oldestId: c.first.id, inUse: c.first.id, fallback: null });
    expect(view.companies.map((x: { name: string }) => x.name)).toEqual(["First Co", "Tech Co"]);
    const put = await c.req("PUT", "/api/settings/server-company", { companyId: c.tech.id });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ chosen: c.tech.id, inUse: c.tech.id });
    expect((await c.req("PUT", "/api/settings/server-company", { companyId: "00000000-0000-4000-8000-000000000000" })).statusCode).toBe(400);
    expect((await c.req("PUT", "/api/settings/server-company", { companyId: "not-a-uuid" })).statusCode).toBe(400);
    expect((await c.req("PUT", "/api/settings/server-company", { companyId: null })).json()).toMatchObject({ chosen: null, inUse: c.first.id });
  });

  it("GET shows a fallback in force, in the owner's words", async () => {
    const c = (ctx = await setup());
    await c.req("PUT", "/api/settings/server-company", { companyId: c.tech.id });
    await c.db.update(companies).set({ paused: true }).where(eq(companies.id, c.tech.id));
    const view = (await c.req("GET", "/api/settings/server-company")).json();
    expect(view).toMatchObject({ chosen: c.tech.id, inUse: c.first.id, fallback: { why: "paused", words: expect.stringContaining("Tech Co is paused") } });
  });
});

describe("server company: the cards follow the choice (BOS-3461)", () => {
  it("a token-expiry card goes to the chosen company, through app.ts's one lookup", async () => {
    const c = (ctx = await setup());
    await c.req("PUT", "/api/settings/server-company", { companyId: c.tech.id });
    const endsOn = new Date(Date.now() + 3 * DAY).toISOString().slice(0, 10);
    expect((await c.req("POST", "/api/secrets", { name: "Repo git token", kind: "generic", value: GIT_TOKEN, endsOn })).statusCode).toBe(201);
    await c.tokenExpiry.check();
    const cards = (await c.db.select().from(decisions)).filter((d) => d.dedupeKey?.startsWith("alert:token-expiry:"));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.companyId).toBe(c.tech.id);
  });

  it("a server update card is raised in the chosen company, and in the oldest again once the choice is cleared", async () => {
    const c = (ctx = await setup({ deployer: true }));
    let stamp = Date.now() / 1000;
    const available = async (tip: string) => {
      const file = path.join(c.dir!, "outbox", "available.json");
      await writeFile(file, JSON.stringify({ version: 1, checkedAt: "2026-10-20T12:00:00Z", deployed: A, tip, commits: [{ sha: tip, subject: "Add rate limiting" }], paths: ["apps/server/src/x.ts"], infraPaths: [], runnerChanged: false }));
      stamp += 1;
      await utimes(file, stamp, stamp);
    };
    const open = async () => (await c.db.select().from(decisions).where(eq(decisions.status, "open"))).filter((d) => (d.context as { type: string }).type === "self_deploy");
    await c.req("PUT", "/api/settings/server-company", { companyId: c.tech.id });
    await available(B);
    await c.selfDeploy.sync();
    const [card] = await open();
    expect(card).toMatchObject({ companyId: c.tech.id, context: { type: "self_deploy", target: "server", commit: B } });
    // Its push names the chosen company.
    expect(await c.notes.syncDecisions()).toBe(1);
    expect((await c.db.select().from(notifications))[0]).toMatchObject({ companyId: c.tech.id, decisionId: card!.id });
    // Approving it from the chosen company works as before.
    expect((await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Deploy" })).statusCode).toBe(200);
    expect(JSON.parse(await readFile(path.join(c.dir!, "inbox", "request.json"), "utf8"))).toMatchObject({ id: card!.id, target: "server", commit: B });
    expect((await readdir(path.join(c.dir!, "inbox"))).sort()).toEqual(["checked", "request.json"]);
  });
});

describe("one lookup (BOS-3461)", () => {
  it("no server file copies the oldest-company query outside server-company.ts", async () => {
    const src = fileURLToPath(new URL("../src", import.meta.url));
    const hits: string[] = [];
    const walk = async (d: string): Promise<void> => {
      for (const e of await readdir(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.name.endsWith(".ts") && e.name !== "server-company.ts") {
          const text = await readFile(p, "utf8");
          if (/orderBy\(\s*(asc\()?companies\.createdAt\)?\s*\)\s*\.limit\(1\)/.test(text)) hits.push(path.relative(src, p));
        }
      }
    };
    await walk(src);
    // Use serverCompany() for who gets a card, oldestCompany() for Boss Man's own repo (services/server-company.ts).
    expect(hits).toEqual([]);
  });
});
