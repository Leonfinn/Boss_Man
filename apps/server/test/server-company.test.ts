// BOS-3461: the owner picks which company looks after the server. Every server-level card and alert goes to that
// company's CEO (the oldest company by default); a removed or paused choice falls back to the oldest active company and
// tells the owner once; Boss Man's own repo facts stay on the oldest company whatever the choice.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, companies, decisions, projects, settings, tickets, wakes } from "../src/db/schema.js";
import { HOST_FACTS_KEY } from "../src/services/host-facts.js";
import { hostWarningAlertKey } from "../src/services/host-warnings.js";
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
  let offset = 0;
  const clock = () => new Date(Date.now() + offset);
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", deployerDir: dir, now: clock });
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const company = async (name: string) => {
    const r = (await req("POST", "/api/companies", { name })).json() as { company: { id: string }; ceo: { id: string } };
    return { id: r.company.id, ceo: r.ceo.id };
  };
  // The companies exist before any choice is saved (criterion 3). The first is made plainly older: two made in the same
  // millisecond would tie on createdAt.
  const first = await company("First Co");
  const tech = await company("Tech Co");
  await db.update(companies).set({ createdAt: new Date("2026-01-01T00:00:00Z") }).where(eq(companies.id, first.id));
  return { ...built, db, close, dir, req, first, tech, company, clock, advance: (ms: number) => (offset += ms) };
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

describe("server company: the choice is kept and logged (BOS-3461)", () => {
  it("a saved choice survives a server restart (a new app on the same database) and is logged in Activity", async () => {
    const c = (ctx = await setup());
    expect((await c.req("PUT", "/api/settings/server-company", { companyId: c.tech.id })).statusCode).toBe(200);
    const logged = await c.db.select().from(activity).where(eq(activity.companyId, c.tech.id));
    expect(logged.map((a) => a.summary)).toContain("Owner chose Tech Co to look after this server: server cards and alerts now go to its CEO");
    // The restart: this app closes and a new one starts on the same database, as a server update does.
    await c.app.close();
    const again = await buildApp({ db: c.db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
    ctx = { ...c, app: again.app };
    const cookie = await signedInOwner(c.db, "leon2");
    const view = (await again.app.inject({ method: "GET", url: "/api/settings/server-company", headers: { cookie } })).json();
    expect(view).toMatchObject({ chosen: c.tech.id, inUse: c.tech.id });
  });
});

// Criteria 2 and 3: each of the 7 kinds of server card, with a newer company chosen (it goes there, not to the oldest)
// and with no choice saved on companies that existed before the setting (it goes to the oldest, as before).
type Ctx = NonNullable<typeof ctx>;
type Scenario = { name: string; deployer?: boolean; run: (c: Ctx) => Promise<string | null> };

let stamp = Date.now() / 1000;
/** Writes a deployer outbox file with its own mtime, so the poller always sees a change (BOS-560). */
const outbox = async (c: Ctx, name: string, body: unknown) => {
  const file = path.join(c.dir!, "outbox", name);
  await writeFile(file, JSON.stringify(body));
  stamp += 1;
  await utimes(file, stamp, stamp);
};
const available = (c: Ctx, over: Record<string, unknown> = {}) =>
  outbox(c, "available.json", { version: 1, checkedAt: "2026-10-20T12:00:00Z", deployed: A, tip: B, commits: [{ sha: B, subject: "Add rate limiting" }], paths: ["apps/server/src/x.ts"], infraPaths: [], runnerChanged: false, ...over });
const status = (c: Ctx, over: Record<string, unknown>) =>
  outbox(c, "status.json", { id: "", target: "server", result: "deployed", message: "Deployed.", from_commit: A, to_commit: B, started: "2026-10-20T12:01:00Z", ended: "2026-10-20T12:03:00Z", backup: "", ...over });
const selfDeployCard = async (c: Ctx, target: "server" | "runner") =>
  (await c.db.select().from(decisions).where(eq(decisions.status, "open"))).find((d) => (d.context as { type: string; target?: string }).type === "self_deploy" && (d.context as { target?: string }).target === target);
const HOST_KEY = "check.container_status.notRunning";

const scenarios: Scenario[] = [
  {
    name: "server update card",
    deployer: true,
    run: async (c) => {
      await available(c);
      await c.selfDeploy.sync();
      return (await selfDeployCard(c, "server"))?.companyId ?? null;
    },
  },
  {
    name: "runner update card",
    deployer: true,
    run: async (c) => {
      // A server update that changed runner code goes live; the runner card follows it (self-deploy.test.ts's recipe).
      await available(c, { runnerChanged: true });
      await c.selfDeploy.sync();
      const server = await selfDeployCard(c, "server");
      expect((await c.req("POST", `/api/decisions/${server!.id}/answer`, { answer: "Deploy" })).statusCode).toBe(200);
      await rm(path.join(c.dir!, "inbox", "request.json"));
      await status(c, { id: server!.id, result: "deployed", message: "Deployed aaaaaaaa to bbbbbbbb." });
      await available(c, { deployed: B, tip: B });
      await c.selfDeploy.sync();
      await c.selfDeploy.sync();
      return (await selfDeployCard(c, "runner"))?.companyId ?? null;
    },
  },
  {
    name: "failed-update ticket",
    deployer: true,
    run: async (c) => {
      // Each company has a repo project, so the ticket's company is the lookup's choice, not the only place it could go.
      for (const co of [c.first, c.tech]) {
        const p = (await c.req("POST", `/api/companies/${co.id}/projects`, { name: "Development" })).json() as { id: string };
        await c.db.update(projects).set({ repoUrl: "https://example.com/repo.git" }).where(eq(projects.id, p.id));
      }
      await status(c, { id: randomUUID(), target: "runner", result: "failed", message: "The runner image build failed: no space left on device.", from_commit: B, to_commit: B });
      await available(c, { deployed: B, tip: B });
      await c.selfDeploy.sync();
      const made = (await c.db.select().from(tickets)).filter((t) => t.title.startsWith("Diagnose the failed"));
      expect(made).toHaveLength(1);
      return made[0]!.companyId;
    },
  },
  {
    name: "daily-backup alert",
    run: async (c) => {
      // No backup since the watch started three days ago: overdue.
      await c.db.insert(settings).values({ key: "daily_backup_watch_since", value: { since: new Date(c.clock().getTime() - 3 * DAY).toISOString() } });
      expect((await c.dailyBackup.check()).raised).toBe(true);
      const card = (await c.db.select().from(decisions)).find((d) => d.question.includes("daily database backup is overdue"));
      return card?.companyId ?? null;
    },
  },
  {
    name: "token-expiry card",
    run: async (c) => {
      const endsOn = new Date(c.clock().getTime() + 3 * DAY).toISOString().slice(0, 10);
      expect((await c.req("POST", "/api/secrets", { name: "Repo git token", kind: "generic", value: GIT_TOKEN, endsOn })).statusCode).toBe(201);
      await c.tokenExpiry.check();
      return (await c.db.select().from(decisions)).find((d) => d.dedupeKey?.startsWith("alert:token-expiry:"))?.companyId ?? null;
    },
  },
  {
    name: "host warning",
    run: async (c) => {
      // Two host reports a minute apart showing the warning (host-warning-wake.test.ts's recipe).
      const report = async () => {
        const at = c.clock().toISOString();
        const value = { hostName: "host-a", reportedAt: at, facts: { [HOST_KEY]: { value: "1", source: "host", at } } };
        await c.db.insert(settings).values({ key: HOST_FACTS_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
      };
      await report();
      await c.hostWarnings.check();
      c.advance(60_000);
      await report();
      await c.hostWarnings.check();
      return (await c.db.select().from(decisions).where(eq(decisions.dedupeKey, hostWarningAlertKey(HOST_KEY))))[0]?.companyId ?? null;
    },
  },
  {
    name: "platform copy of a no-progress alert",
    run: async (c) => {
      // A third company whose runner is offline (a platform-side cause) and whose work has waited over an hour.
      const docs = await c.company("Docs Co");
      await c.req("POST", `/api/companies/${docs.id}/runner`);
      await c.db.insert(wakes).values({ companyId: docs.id, agentId: docs.ceo, reason: "engagement", status: "queued", createdAt: new Date(c.clock().getTime() - 61 * 60_000) });
      await c.sweeps.run();
      const copy = (await c.db.select().from(decisions)).find((d) => (d.context as { ladder?: { kind?: string } }).ladder?.kind === "no_progress" && d.companyId !== docs.id);
      expect(copy?.question).toMatch(/Another company, Docs Co, is making no progress/);
      return copy?.companyId ?? null;
    },
  },
];

describe("server company: every server card follows the choice (BOS-3461)", () => {
  for (const s of scenarios) {
    it(`${s.name}: goes to the chosen newer company's CEO, not the oldest`, async () => {
      const c = (ctx = await setup({ deployer: s.deployer }));
      expect((await c.req("PUT", "/api/settings/server-company", { companyId: c.tech.id })).statusCode).toBe(200);
      expect(await s.run(c)).toBe(c.tech.id);
    });
    it(`${s.name}: with no choice saved, still goes to the oldest company, as before`, async () => {
      const c = (ctx = await setup({ deployer: s.deployer }));
      expect(await s.run(c)).toBe(c.first.id);
    });
  }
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
