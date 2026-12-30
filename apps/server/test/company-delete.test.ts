import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, budgetPolicies, checkJobs, checkWorkers, companies, costEvents, engagements, fundingQuotaHolds, fundingSources, fundingWindowSummaries, notifications, projects, providerQuotaReadings, providerQuotaWarnings, providerUsageReadings, quotaSamples, runs, secretGrants, secrets, settings, tickets, wikiPages } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { companyDeleteService } from "../src/services/company-delete.js";

// BOS-3869: the owner deletes a company from Settings. Every row linked to it goes, its runner and folder go through the
// launcher, money already spent stays counted, nothing of another company changes, and no agent can reach any of it.

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const KEY = "launcher-key-".padEnd(43, "x");

/** A stand-in launcher: remembers runners and purged slugs; can be down, or be an older one with no purge. */
function fakeLauncher() {
  const calls: string[] = [];
  const running = new Set<string>();
  const purged: string[] = [];
  const mode = { down: false, old: false, slowPurge: false, holdPurge: null as Promise<void> | null, holdBySlug: {} as Record<string, Promise<void>>, purgeFailsFolder: false, hangPurge: false };
  const slow = { started: false, polls: 0 };
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (mode.down) throw new Error("connect ECONNREFUSED");
    const slug = url.pathname.split("/")[2]!;
    if (method === "GET" && url.pathname === "/runners") return json(200, [...running].map((s) => ({ slug: s, state: "running", status: "Up", image: "boss-man-runner:current", guard: "on" })));
    if (method === "GET" && url.pathname.endsWith("/purge")) {
      slow.polls++;
      if (mode.hangPurge && slug === "trial-co") return json(200, { state: "running" });
      if (mode.slowPurge && slow.polls === 1) return json(200, { state: "running" });
      if (mode.slowPurge) purged.push(slug);
      return json(200, { state: "done", slug, removed: running.delete(slug), guardRemoved: true, freedBytes: mode.slowPurge ? 7777 : 4096 });
    }
    if (method === "GET") return json(200, []);
    if (method === "PUT") return running.add(slug), json(200, { slug, id: "abc" });
    if (method === "DELETE") return json(200, { slug, removed: running.delete(slug) });
    if (method === "POST" && url.pathname.endsWith("/purge")) {
      if (mode.old) return json(404, { error: "Unknown call." });
      if (mode.holdPurge) await mode.holdPurge;
      if (mode.holdBySlug[slug]) await mode.holdBySlug[slug];
      if ((mode.hangPurge && slug === "trial-co") || (mode.slowPurge && !slow.started)) {
        if (mode.slowPurge) slow.started = true;
        throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
      }
      if (mode.purgeFailsFolder) {
        running.delete(slug);
        return json(502, { error: "The company's folder couldn't be removed." });
      }
      purged.push(slug);
      return json(200, { slug, removed: running.delete(slug), guardRemoved: true, freedBytes: 4096 });
    }
    return json(404, { error: "Unknown call." });
  }) as typeof globalThis.fetch;
  return { fetch, calls, running, purged, mode };
}

async function setup(options: { launcher?: boolean; purgeDeadlineMs?: number } = {}) {
  const fake = fakeLauncher();
  const keyFile = path.join(mkdtempSync(path.join(tmpdir(), "bm-key-")), "key");
  writeFileSync(keyFile, `${KEY}\n`);
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, fetch: fake.fetch, launcherPurgePollMs: 1, launcherPurgeDeadlineMs: options.purgeDeadlineMs, launcher: options.launcher === false ? undefined : { url: "http://launcher:3105", keyFile } });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "DELETE" | "PATCH", url: string, payload?: unknown, headers: Record<string, string> = { cookie }) => built.app.inject({ method, url, headers, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const [source] = await db.insert(fundingSources).values({ name: "Shared key", kind: "api_payg", provider: "anthropic" }).returning();
  const [secret] = await db.insert(secrets).values({ name: "SHARED_TOKEN", kind: "token", ciphertext: "x", wrappedKey: "x", hint: "…xx" }).returning();
  const [worker] = await db.insert(checkWorkers).values({ name: "Check box", tokenHash: randomUUID(), companyIds: [] }).returning();

  /** A company with something in most places: agents, a project, a ticket, a wiki page, a live run, a cost row, a grant, a queued check, settings and budget limits. */
  async function seed(name: string) {
    const { company, ceo } = (await req("POST", "/api/companies", { name })).json() as { company: { id: string; name: string }; ceo: { id: string } };
    // A new company's runner starts in the background: wait for its last launcher call so nothing lands after a snapshot.
    if (options.launcher !== false) await vi.waitFor(() => expect(fake.calls).toContain(`PUT /runners/${name.toLowerCase().replace(/ /g, "-")}/allow`), { timeout: 10_000 });
    const [project] = await db.insert(projects).values({ companyId: company.id, name: "Site" }).returning();
    const [ticket] = await db.insert(tickets).values({ companyId: company.id, projectId: project!.id, title: "Build it" }).returning();
    await db.insert(wikiPages).values({ companyId: company.id, slug: "notes", title: "Notes", body: "hello" });
    const runId = randomUUID();
    await db.insert(runs).values({ id: runId, companyId: company.id, agentId: ceo.id, ticketId: ticket!.id, startedAt: new Date() });
    await db.insert(costEvents).values({ runId, fundingSourceId: source!.id, companyId: company.id, projectId: project!.id, agentId: ceo.id, costMicros: 2_500_000 });
    await db.insert(secretGrants).values({ secretId: secret!.id, companyId: company.id, envName: "SHARED_TOKEN" });
    await db.insert(checkJobs).values({ companyId: company.id, projectId: project!.id, ticketId: ticket!.id, kind: "quick", commit: "a".repeat(40), tree: "b".repeat(40) });
    await db.insert(settings).values([
      { key: `runner-hand:${company.id}`, value: true },
      { key: `models:${company.id}`, value: ["x"] },
    ]);
    await db.insert(budgetPolicies).values([
      { scopeKind: "company", scopeId: company.id, windowKind: "calendar_month", limitMicros: 1, onLimit: "ask" },
      { scopeKind: "project", scopeId: project!.id, windowKind: "calendar_month", limitMicros: 1, onLimit: "ask" },
      { scopeKind: "agent", scopeId: ceo.id, windowKind: "calendar_month", limitMicros: 1, onLimit: "ask" },
    ]);
    await db
      .update(checkWorkers)
      .set({ companyIds: sql`${checkWorkers.companyIds} || ${JSON.stringify([company.id])}::jsonb` })
      .where(eq(checkWorkers.id, worker!.id));
    return { company, ceo, project: project!, ticket: ticket!, runId };
  }
  return { ...built, db, close, req, fake, cookie, seed, source: source!, secret: secret!, worker: worker! };
}

/** Rows per table holding this company id in a company_id-like column, found from the database itself so a new table is covered. */
async function rowsOf(db: Awaited<ReturnType<typeof setup>>["db"], companyId: string) {
  const cols = (await db.execute(sql`select table_name, column_name from information_schema.columns where table_schema = 'public' and column_name like '%company_id' and data_type = 'uuid' order by 1, 2`)) as unknown as { rows: Array<{ table_name: string; column_name: string }> };
  const out: Record<string, number> = {};
  for (const c of cols.rows) {
    const r = (await db.execute(sql`select count(*)::int as n from ${sql.identifier(c.table_name)} where ${sql.identifier(c.column_name)} = ${companyId}`)) as unknown as { rows: Array<{ n: number }> };
    const n = Number(r.rows[0]?.n ?? 0);
    if (n) out[`${c.table_name}.${c.column_name}`] = n;
  }
  return out;
}

describe("deleting a company (BOS-3869)", () => {
  it("removes every row of the company, purges its runner and folder, keeps its spending and changes nothing of the other company", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    const b = await c.seed("Main Co");
    const bBefore = await rowsOf(c.db, b.company.id);
    const aBefore = await rowsOf(c.db, a.company.id);
    expect(Object.keys(aBefore).length).toBeGreaterThan(8);
    const [{ total: spentBefore } = { total: 0 }] = await c.db.select({ total: sql<number>`sum(${costEvents.costMicros})::bigint` }).from(costEvents).where(eq(costEvents.fundingSourceId, c.source.id));

    const res = await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: "Trial Co", freedBytes: 4096, folderLeft: false, leftOnHost: false });

    // Nothing left that names the company, in any table, except the kept history.
    const left = await rowsOf(c.db, a.company.id);
    expect(Object.keys(left).filter((k) => !["permission_decisions.company_id", "secret_access_log.company_id"].includes(k))).toEqual([]);
    expect(await c.db.select().from(companies).where(eq(companies.id, a.company.id))).toEqual([]);
    // Settings keyed by it, the runner slug and the marker are gone; budget limits on it, its project and its agent too.
    expect((await c.db.select().from(settings)).filter((s) => s.key.includes(a.company.id))).toEqual([]);
    expect((await c.db.select().from(budgetPolicies)).map((p) => p.scopeId).filter((id) => [a.company.id, a.project.id, a.ceo.id].includes(id))).toEqual([]);
    expect((await c.db.select().from(checkWorkers).where(eq(checkWorkers.id, c.worker.id)))[0]!.companyIds).toEqual([b.company.id]);
    // The secret stays (it belongs to the install); only the grant went.
    expect(await c.db.select().from(secrets).where(eq(secrets.id, c.secret.id))).toHaveLength(1);
    expect((await c.db.select().from(secretGrants)).map((g) => g.companyId)).toEqual([b.company.id]);
    // Spending is kept with no company, so the shared source still counts it.
    const [{ total: spentAfter } = { total: 0 }] = await c.db.select({ total: sql<number>`sum(${costEvents.costMicros})::bigint` }).from(costEvents).where(eq(costEvents.fundingSourceId, c.source.id));
    expect(Number(spentAfter)).toBe(Number(spentBefore));
    expect((await c.db.select().from(costEvents)).filter((e) => e.companyId === null)).toHaveLength(1);
    // The funding page names that spending "Deleted company".
    expect((await c.funding.byCompany(c.source.id)).map((u) => [u.name, u.costMicros])).toContainEqual(["Deleted company", 2_500_000]);
    // The launcher purged it.
    expect(c.fake.purged).toEqual(["trial-co"]);
    // The other company is exactly as it was.
    expect(await rowsOf(c.db, b.company.id)).toEqual(bBefore);
    expect(c.fake.running.has("main-co")).toBe(true);
    // A scheduler pass after the delete doesn't trip on the gone company.
    await c.scheduler.tickOnce();
    // The cascade indexes on the tables linked through tickets are present (migration 0285).
    const idx = (await c.db.execute(sql`select indexname from pg_indexes where indexname in ('activity_ticket', 'runs_run_ticket', 'wakes_ticket') order by 1`)) as unknown as { rows: Array<{ indexname: string }> };
    expect(idx.rows.map((r) => r.indexname)).toEqual(["activity_ticket", "runs_run_ticket", "wakes_ticket"]);
  });

  it("forgets a no-key source's readings and hold when the deleted company's grant was its only key", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    const [source] = await c.db.insert(fundingSources).values({ name: "Synthetic plan", kind: "subscription", provider: "synthetic" }).returning();
    const [key] = await c.db.insert(secrets).values({ name: "Synthetic account key", kind: "token", ciphertext: "x", wrappedKey: "x", hint: "…xx" }).returning();
    await c.db.insert(secretGrants).values({ secretId: key!.id, companyId: a.company.id, envName: "SYNTHETIC_API_KEY" });
    // No run has used it yet: Trial Co's agent is only set to pay from it, which is enough for its key to be the one read (BOS-4715).
    await c.db.update(agents).set({ fundingSourceId: source!.id }).where(eq(agents.id, a.ceo.id));
    await c.db.insert(providerQuotaReadings).values({ fundingSourceId: source!.id, used: 10, limit: 100 });
    await c.db.insert(providerQuotaWarnings).values({ fundingSourceId: source!.id, period: "p", threshold: 80 });
    await c.db.insert(quotaSamples).values({ fundingSourceId: source!.id, window: "five_hour", utilization: 0.5 });
    await c.db.insert(fundingWindowSummaries).values({ fundingSourceId: source!.id, window: "five_hour", resetsAt: new Date(), peakUtilization: 0.5 });
    await c.db.insert(fundingQuotaHolds).values({ fundingSourceId: source!.id, window: "five_hour" });
    await c.db.insert(providerUsageReadings).values({ fundingSourceId: source!.id, scope: "key", usedMicros: 123 });
    await c.db
      .update(fundingSources)
      .set({ usedUpUntil: new Date(), usedUpSince: new Date(), usedUpResetKnown: true, usedUpWindow: "monthly", quotaHeldNotified: true, quotaOverageNotified: true })
      .where(eq(fundingSources.id, source!.id));

    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(200);

    // The source itself stays, but nothing read from the gone account's key does.
    const [after] = await c.db.select().from(fundingSources).where(eq(fundingSources.id, source!.id));
    expect(after).toMatchObject({ usedUpUntil: null, usedUpSince: null, usedUpResetKnown: false, usedUpWindow: null, quotaHeldNotified: false, quotaOverageNotified: false });
    expect(await c.db.select().from(providerQuotaReadings).where(eq(providerQuotaReadings.fundingSourceId, source!.id))).toEqual([]);
    expect(await c.db.select().from(providerQuotaWarnings).where(eq(providerQuotaWarnings.fundingSourceId, source!.id))).toEqual([]);
    expect(await c.db.select().from(quotaSamples).where(eq(quotaSamples.fundingSourceId, source!.id))).toEqual([]);
    expect(await c.db.select().from(fundingWindowSummaries).where(eq(fundingWindowSummaries.fundingSourceId, source!.id))).toEqual([]);
    expect(await c.db.select().from(fundingQuotaHolds).where(eq(fundingQuotaHolds.fundingSourceId, source!.id))).toEqual([]);
    expect(await c.db.select().from(providerUsageReadings).where(eq(providerUsageReadings.fundingSourceId, source!.id))).toEqual([]);
  });

  it("keeps a no-key source's readings when another company still reads the same key after the delete", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    const b = await c.seed("Main Co");
    const [source] = await c.db.insert(fundingSources).values({ name: "Ollama plan", kind: "api_payg", provider: "ollama" }).returning();
    const [key] = await c.db.insert(secrets).values({ name: "Ollama key", kind: "token", ciphertext: "x", wrappedKey: "x", hint: "…xx" }).returning();
    await c.db.insert(secretGrants).values([
      { secretId: key!.id, companyId: a.company.id, envName: "OLLAMA_API_KEY" },
      { secretId: key!.id, companyId: b.company.id, envName: "OLLAMA_API_KEY" },
    ]);
    await c.db.update(runs).set({ fundingSourceId: source!.id }).where(eq(runs.id, a.runId));
    await c.db.update(runs).set({ fundingSourceId: source!.id }).where(eq(runs.id, b.runId));
    await c.db.insert(providerUsageReadings).values({ fundingSourceId: source!.id, scope: "account", usedMicros: 456 });
    await c.db.update(fundingSources).set({ usedUpUntil: new Date(), usedUpWindow: "monthly" }).where(eq(fundingSources.id, source!.id));

    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(200);

    expect(await c.db.select().from(providerUsageReadings).where(eq(providerUsageReadings.fundingSourceId, source!.id))).toHaveLength(1);
    const [after] = await c.db.select().from(fundingSources).where(eq(fundingSources.id, source!.id));
    expect(after).toMatchObject({ usedUpWindow: "monthly" });
    expect(after?.usedUpUntil).not.toBeNull();
  });

  it("leaves a shared Ollama source's hold and history alone when the deleted company has its own key but never used it", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    const b = await c.seed("Main Co");
    const [source] = await c.db.insert(fundingSources).values({ name: "Ollama plan", kind: "api_payg", provider: "ollama" }).returning();
    const [mainKey] = await c.db.insert(secrets).values({ name: "Main Ollama key", kind: "token", ciphertext: "x", wrappedKey: "x", hint: "…xx" }).returning();
    const [trialKey] = await c.db.insert(secrets).values({ name: "Trial Ollama key", kind: "token", ciphertext: "x", wrappedKey: "x", hint: "…xx" }).returning();
    await c.db.insert(secretGrants).values([
      { secretId: mainKey!.id, companyId: b.company.id, envName: "OLLAMA_API_KEY" },
      { secretId: trialKey!.id, companyId: a.company.id, envName: "OLLAMA_API_KEY" },
    ]);
    // Only Main Co ever ran on the source; Trial Co has its own provider key but never used it.
    await c.db.update(runs).set({ fundingSourceId: source!.id }).where(eq(runs.id, b.runId));
    await c.db.insert(providerUsageReadings).values({ fundingSourceId: source!.id, scope: "account", usedMicros: 456 });
    await c.db.insert(quotaSamples).values({ fundingSourceId: source!.id, window: "weekly", utilization: 0.9 });
    await c.db.insert(fundingWindowSummaries).values({ fundingSourceId: source!.id, window: "weekly", resetsAt: new Date(), peakUtilization: 0.9 });
    await c.db.insert(fundingQuotaHolds).values({ fundingSourceId: source!.id, window: "weekly" });
    await c.db.insert(providerQuotaReadings).values({ fundingSourceId: source!.id, used: 10, limit: 100 });
    await c.db.insert(providerQuotaWarnings).values({ fundingSourceId: source!.id, period: "p", threshold: 80 });
    const holdUntil = new Date(Date.now() + 86_400_000);
    await c.db.update(fundingSources).set({ usedUpUntil: holdUntil, usedUpWindow: "weekly" }).where(eq(fundingSources.id, source!.id));

    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(200);

    const [after] = await c.db.select().from(fundingSources).where(eq(fundingSources.id, source!.id));
    expect(after).toMatchObject({ usedUpWindow: "weekly" });
    expect(after?.usedUpUntil?.getTime()).toBe(holdUntil.getTime());
    expect(await c.db.select().from(providerUsageReadings).where(eq(providerUsageReadings.fundingSourceId, source!.id))).toHaveLength(1);
    expect(await c.db.select().from(quotaSamples).where(eq(quotaSamples.fundingSourceId, source!.id))).toHaveLength(1);
    expect(await c.db.select().from(fundingWindowSummaries).where(eq(fundingWindowSummaries.fundingSourceId, source!.id))).toHaveLength(1);
    expect(await c.db.select().from(fundingQuotaHolds).where(eq(fundingQuotaHolds.fundingSourceId, source!.id))).toHaveLength(1);
    expect(await c.db.select().from(providerQuotaReadings).where(eq(providerQuotaReadings.fundingSourceId, source!.id))).toHaveLength(1);
    expect(await c.db.select().from(providerQuotaWarnings).where(eq(providerQuotaWarnings.fundingSourceId, source!.id))).toHaveLength(1);
  });

  it("leaves a shared Synthetic source's hold and history alone when the deleted company has a second key but never used it", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    const b = await c.seed("Main Co");
    const [source] = await c.db.insert(fundingSources).values({ name: "Synthetic plan", kind: "subscription", provider: "synthetic" }).returning();
    const [mainKey] = await c.db.insert(secrets).values({ name: "Main Synthetic key", kind: "token", ciphertext: "x", wrappedKey: "x", hint: "…xx" }).returning();
    const [trialKey] = await c.db.insert(secrets).values({ name: "Trial Synthetic key", kind: "token", ciphertext: "x", wrappedKey: "x", hint: "…xx" }).returning();
    await c.db.insert(secretGrants).values([
      { secretId: mainKey!.id, companyId: b.company.id, envName: "SYNTHETIC_API_KEY" },
      { secretId: trialKey!.id, companyId: a.company.id, envName: "SYNTHETIC_API_KEY" },
    ]);
    // Only Main Co ever ran on the source; Trial Co has its own provider key but never used it.
    await c.db.update(runs).set({ fundingSourceId: source!.id }).where(eq(runs.id, b.runId));
    await c.db.insert(providerUsageReadings).values({ fundingSourceId: source!.id, scope: "key", usedMicros: 123 });
    await c.db.insert(quotaSamples).values({ fundingSourceId: source!.id, window: "five_hour", utilization: 0.5 });
    await c.db.insert(fundingWindowSummaries).values({ fundingSourceId: source!.id, window: "five_hour", resetsAt: new Date(), peakUtilization: 0.5 });
    await c.db.insert(fundingQuotaHolds).values({ fundingSourceId: source!.id, window: "five_hour" });
    await c.db.insert(providerQuotaReadings).values({ fundingSourceId: source!.id, used: 10, limit: 100 });
    await c.db.insert(providerQuotaWarnings).values({ fundingSourceId: source!.id, period: "p", threshold: 80 });
    const holdUntil = new Date(Date.now() + 86_400_000);
    await c.db.update(fundingSources).set({ usedUpUntil: holdUntil, usedUpWindow: "five_hour" }).where(eq(fundingSources.id, source!.id));

    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(200);

    const [after] = await c.db.select().from(fundingSources).where(eq(fundingSources.id, source!.id));
    expect(after).toMatchObject({ usedUpWindow: "five_hour" });
    expect(after?.usedUpUntil?.getTime()).toBe(holdUntil.getTime());
    expect(await c.db.select().from(providerUsageReadings).where(eq(providerUsageReadings.fundingSourceId, source!.id))).toHaveLength(1);
    expect(await c.db.select().from(quotaSamples).where(eq(quotaSamples.fundingSourceId, source!.id))).toHaveLength(1);
    expect(await c.db.select().from(fundingWindowSummaries).where(eq(fundingWindowSummaries.fundingSourceId, source!.id))).toHaveLength(1);
    expect(await c.db.select().from(fundingQuotaHolds).where(eq(fundingQuotaHolds.fundingSourceId, source!.id))).toHaveLength(1);
    expect(await c.db.select().from(providerQuotaReadings).where(eq(providerQuotaReadings.fundingSourceId, source!.id))).toHaveLength(1);
    expect(await c.db.select().from(providerQuotaWarnings).where(eq(providerQuotaWarnings.fundingSourceId, source!.id))).toHaveLength(1);
  });

  it("leaves a Synthetic source's hold alone when the deleted company held the only key but neither used it nor was set to pay from it (BOS-4715)", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    const b = await c.seed("Main Co");
    const [source] = await c.db.insert(fundingSources).values({ name: "Synthetic plan", kind: "subscription", provider: "synthetic" }).returning();
    const [trialKey] = await c.db.insert(secrets).values({ name: "Trial Synthetic key", kind: "token", ciphertext: "x", wrappedKey: "x", hint: "…xx" }).returning();
    await c.db.insert(secretGrants).values({ secretId: trialKey!.id, companyId: a.company.id, envName: "SYNTHETIC_API_KEY" });
    await c.db.update(runs).set({ fundingSourceId: source!.id }).where(eq(runs.id, b.runId));
    const holdUntil = new Date(Date.now() + 86_400_000);
    await c.db.update(fundingSources).set({ usedUpUntil: holdUntil, usedUpWindow: "five_hour" }).where(eq(fundingSources.id, source!.id));

    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(200);

    const [after] = await c.db.select().from(fundingSources).where(eq(fundingSources.id, source!.id));
    expect(after?.usedUpUntil?.getTime()).toBe(holdUntil.getTime());
  });

  it("starts a shared Synthetic source afresh when the deleted company was only set to pay from it, with a different key (BOS-4715)", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    const b = await c.seed("Main Co");
    const [source] = await c.db.insert(fundingSources).values({ name: "Synthetic plan", kind: "subscription", provider: "synthetic" }).returning();
    const [mainKey] = await c.db.insert(secrets).values({ name: "Main Synthetic key", kind: "token", ciphertext: "x", wrappedKey: "x", hint: "…xx" }).returning();
    const [trialKey] = await c.db.insert(secrets).values({ name: "Trial Synthetic key", kind: "token", ciphertext: "x", wrappedKey: "x", hint: "…xx" }).returning();
    await c.db.insert(secretGrants).values([
      { secretId: mainKey!.id, companyId: b.company.id, envName: "SYNTHETIC_API_KEY" },
      { secretId: trialKey!.id, companyId: a.company.id, envName: "SYNTHETIC_API_KEY" },
    ]);
    // Main Co ran on it and Trial Co's agent was set to it, so no single key could be chosen; after the delete Main Co's is.
    await c.db.update(runs).set({ fundingSourceId: source!.id }).where(eq(runs.id, b.runId));
    await c.db.update(agents).set({ fundingSourceId: source!.id }).where(eq(agents.id, a.ceo.id));
    await c.db.insert(providerQuotaReadings).values({ fundingSourceId: source!.id, used: 10, limit: 100 });
    await c.db.insert(quotaSamples).values({ fundingSourceId: source!.id, window: "synthetic_weekly", utilization: 0.97 });

    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(200);

    expect(await c.db.select().from(providerQuotaReadings).where(eq(providerQuotaReadings.fundingSourceId, source!.id))).toEqual([]);
    expect(await c.db.select().from(quotaSamples).where(eq(quotaSamples.fundingSourceId, source!.id))).toEqual([]);
  });

  it("clears a shared Ollama source's hold and history when the deleted company used it and its key goes", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    const b = await c.seed("Main Co");
    const [source] = await c.db.insert(fundingSources).values({ name: "Ollama plan", kind: "api_payg", provider: "ollama" }).returning();
    const [mainKey] = await c.db.insert(secrets).values({ name: "Main Ollama key", kind: "token", ciphertext: "x", wrappedKey: "x", hint: "…xx" }).returning();
    const [trialKey] = await c.db.insert(secrets).values({ name: "Trial Ollama key", kind: "token", ciphertext: "x", wrappedKey: "x", hint: "…xx" }).returning();
    await c.db.insert(secretGrants).values([
      { secretId: mainKey!.id, companyId: b.company.id, envName: "OLLAMA_API_KEY" },
      { secretId: trialKey!.id, companyId: a.company.id, envName: "OLLAMA_API_KEY" },
    ]);
    // Both companies used the source, on different keys, so removing Trial Co takes its account's key out of effect.
    await c.db.update(runs).set({ fundingSourceId: source!.id }).where(eq(runs.id, a.runId));
    await c.db.update(runs).set({ fundingSourceId: source!.id }).where(eq(runs.id, b.runId));
    await c.db.insert(providerUsageReadings).values({ fundingSourceId: source!.id, scope: "account", usedMicros: 456 });
    await c.db.insert(quotaSamples).values({ fundingSourceId: source!.id, window: "weekly", utilization: 0.9 });
    await c.db.update(fundingSources).set({ usedUpUntil: new Date(), usedUpWindow: "weekly" }).where(eq(fundingSources.id, source!.id));

    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(200);

    const [after] = await c.db.select().from(fundingSources).where(eq(fundingSources.id, source!.id));
    expect(after).toMatchObject({ usedUpUntil: null, usedUpWindow: null });
    expect(await c.db.select().from(providerUsageReadings).where(eq(providerUsageReadings.fundingSourceId, source!.id))).toEqual([]);
    expect(await c.db.select().from(quotaSamples).where(eq(quotaSamples.fundingSourceId, source!.id))).toEqual([]);
  });

  it("refuses a wrong name, the last company and a company with open work with another company, and changes nothing", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    const wrong = await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "trial co" });
    expect([wrong.statusCode, wrong.json().error]).toEqual([400, "name_mismatch"]);
    const last = await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" });
    expect([last.statusCode, last.json().error]).toEqual([409, "last_company"]);

    const b = await c.seed("Main Co");
    const [e] = await c.db.insert(engagements).values({ requesterCompanyId: b.company.id, providerCompanyId: a.company.id, title: "Design the logo", scope: "logo", status: "in_progress" }).returning();
    const open = await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" });
    expect([open.statusCode, open.json().error]).toEqual([409, "open_engagements"]);
    expect(open.json().message).toContain("Design the logo");
    expect((await c.db.select().from(companies)).map((x) => x.id).sort()).toEqual([a.company.id, b.company.id].sort());
    expect(c.fake.purged).toEqual([]);
    expect((await c.db.select().from(companies).where(eq(companies.id, a.company.id)))[0]!.paused).toBe(false);

    // A signed-off engagement is history: the delete goes ahead.
    await c.db.update(engagements).set({ status: "signed_off" }).where(eq(engagements.id, e!.id));
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(200);
  });

  it("stops a live run and a queued check of the company first", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    const b = await c.seed("Main Co");
    const [job] = await c.db.select().from(checkJobs).where(eq(checkJobs.companyId, a.company.id));
    // The service with its steps recorded in order, against the real database.
    const steps: string[] = [];
    const svc = companyDeleteService(c.db, {
      cancelRun: async (runId, companyId) => void steps.push(`run ${runId} ${companyId}`),
      cancelCheck: async (jobId) => void steps.push(`check ${jobId}`),
      purge: async () => (steps.push("purge"), { slug: "trial-co", folderRemoved: true, freedBytes: 1, launcher: true }),
      log: () => {},
    });
    await svc.remove(a.company.id, "Trial Co");
    expect(steps).toEqual([`run ${a.runId} ${a.company.id}`, `check ${job!.id}`, "purge"]);
    // The other company's run and check were left alone.
    expect(await c.db.select().from(runs).where(eq(runs.id, b.runId))).toHaveLength(1);
  });

  it("launcher down: the company is kept, paused, with the failed step on the page; Try again finishes it", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    c.fake.mode.down = true;
    const res = await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" });
    expect([res.statusCode, res.json().error]).toEqual([502, "delete_failed"]);
    expect(res.json().message).toContain("removing its runner and its folder on the server");
    const [kept] = await c.db.select().from(companies).where(eq(companies.id, a.company.id));
    expect(kept?.paused).toBe(true);
    expect(await c.db.select().from(tickets).where(eq(tickets.id, a.ticket.id))).toHaveLength(1);
    const pending = (await c.req("GET", "/api/company-deletes")).json() as { pending: Array<{ companyId: string; name: string; step: string; error: string | null }> };
    expect(pending.pending).toEqual([expect.objectContaining({ companyId: a.company.id, name: "Trial Co", step: "removing its runner and its folder on the server", error: expect.stringContaining("ECONNREFUSED") })]);

    c.fake.mode.down = false;
    const again = await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" });
    expect(again.statusCode).toBe(200);
    expect(await c.db.select().from(companies).where(eq(companies.id, a.company.id))).toEqual([]);
    expect(((await c.req("GET", "/api/company-deletes")).json() as { pending: unknown[] }).pending).toEqual([]);
  });

  it("a delete that stopped halfway is finished at the next server start", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    c.fake.mode.down = true;
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    c.fake.mode.down = false;
    await c.companyDelete.resumeAll();
    expect(await c.db.select().from(companies).where(eq(companies.id, a.company.id))).toEqual([]);
    expect(c.fake.purged).toEqual(["trial-co"]);
    expect((await c.db.select().from(settings)).filter((s) => s.key.includes(a.company.id))).toEqual([]);
  });

  it("an older launcher (no purge): the runner is removed, the company deleted, and the folder purged at the next start once the launcher is updated", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    c.fake.mode.old = true;
    const res = await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ folderLeft: true });
    expect(c.fake.calls).toContain("DELETE /runners/trial-co");
    expect(await c.db.select().from(companies).where(eq(companies.id, a.company.id))).toEqual([]);
    // Only the slug is kept, for the launcher sync to purge.
    expect((await c.db.select().from(settings)).filter((s) => s.key.includes(a.company.id)).map((s) => s.key)).toEqual([`runner-slug:${a.company.id}`]);
    c.fake.mode.old = false;
    await c.launcher.syncAll(1);
    expect(c.fake.purged).toEqual(["trial-co"]);
    expect((await c.db.select().from(settings)).filter((s) => s.key.includes(a.company.id))).toEqual([]);
  });

  it("works on an install with no launcher (runners registered by hand)", async () => {
    const c = (ctx = await setup({ launcher: false }));
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    const res = await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: "Trial Co", freedBytes: 0, folderLeft: false, leftOnHost: true });
    expect(c.fake.calls).toEqual([]);
  });

  it("resuming clears a stopped delete, so a later server start does not delete the resumed company", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    c.fake.mode.down = true;
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    const resume = await c.req("POST", `/api/companies/${a.company.id}/pause`, { paused: false });
    expect(resume.statusCode).toBe(200);
    expect(((await c.req("GET", "/api/company-deletes")).json() as { pending: unknown[] }).pending).toEqual([]);
    c.fake.mode.down = false;
    await c.companyDelete.resumeAll();
    const [kept] = await c.db.select().from(companies).where(eq(companies.id, a.company.id));
    expect(kept?.paused).toBe(false);
    expect(c.fake.purged).toEqual([]);
  });

  it("a company unpaused directly is not deleted by resumeAll, even if the other company is deleted first", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    const b = await c.seed("Main Co");
    c.fake.mode.down = true;
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    c.fake.mode.down = false;
    await c.scheduler.setCompanyPause(a.company.id, false);
    expect((await c.req("DELETE", `/api/companies/${b.company.id}`, { name: "Main Co" })).statusCode).toBe(200);
    await c.companyDelete.resumeAll();
    expect((await c.db.select().from(companies)).map((x) => x.id)).toEqual([a.company.id]);
    expect(c.fake.purged).toEqual(["main-co"]);
  });

  it("renaming cancels a stopped delete and restores the company to unpaused; a restart does not delete it", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    c.fake.mode.down = true;
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    c.fake.mode.down = false;
    expect((await c.req("PATCH", `/api/companies/${a.company.id}`, { name: "Keep This One" })).statusCode).toBe(200);
    expect(((await c.req("GET", "/api/company-deletes")).json() as { pending: unknown[] }).pending).toEqual([]);
    await c.companyDelete.resumeAll();
    const [kept] = await c.db.select().from(companies).where(eq(companies.id, a.company.id));
    expect([kept?.name, kept?.paused]).toEqual(["Keep This One", false]);
    expect(c.fake.purged).toEqual([]);
  });

  it("resumeAll refuses the last company and keeps the marker with the reason", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    const b = await c.seed("Main Co");
    c.fake.mode.down = true;
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    c.fake.mode.down = false;
    expect((await c.req("DELETE", `/api/companies/${b.company.id}`, { name: "Main Co" })).statusCode).toBe(200);
    await c.companyDelete.resumeAll();
    expect((await c.db.select().from(companies)).map((x) => x.id)).toEqual([a.company.id]);
    expect(c.fake.purged).toEqual(["main-co"]);
    const pending = (await c.req("GET", "/api/company-deletes")).json() as { pending: Array<{ companyId: string; error: string | null; running: boolean }> };
    expect(pending.pending).toEqual([expect.objectContaining({ companyId: a.company.id, error: "This is the only company, so it can't be deleted.", running: false })]);
  });

  it("resumeAll refuses a company that gained open work with another company, and leaves both alone", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    const b = await c.seed("Main Co");
    c.fake.mode.down = true;
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    c.fake.mode.down = false;
    await c.db.insert(engagements).values({ requesterCompanyId: b.company.id, providerCompanyId: a.company.id, title: "Design the logo", scope: "logo", status: "in_progress" });
    await c.companyDelete.resumeAll();
    expect((await c.db.select().from(companies)).map((x) => x.id).sort()).toEqual([a.company.id, b.company.id].sort());
    expect(await c.db.select().from(engagements)).toHaveLength(1);
    expect(c.fake.purged).toEqual([]);
    const pending = (await c.req("GET", "/api/company-deletes")).json() as { pending: Array<{ error: string | null }> };
    expect(pending.pending[0]?.error).toContain("Design the logo");
  });

  it("two deletes at once: one goes through and the other is refused as the last company", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    const b = await c.seed("Main Co");
    const [r1, r2] = await Promise.all([c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" }), c.req("DELETE", `/api/companies/${b.company.id}`, { name: "Main Co" })]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 409]);
    const refused = r1.statusCode === 409 ? r1 : r2;
    expect(refused.json().error).toBe("last_company");
    expect(await c.db.select().from(companies)).toHaveLength(1);
    expect(c.fake.purged).toHaveLength(1);
  });

  it("a running delete is listed as running, refuses a second press and refuses to start its runner; syncAll never pushes an allow list after a purge", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    let release!: () => void;
    c.fake.mode.holdPurge = new Promise<void>((r) => (release = r));
    c.fake.calls.length = 0;
    const first = c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" });
    await vi.waitFor(
      async () => {
        const p = (await c.req("GET", "/api/company-deletes")).json() as { pending: Array<{ running: boolean }> };
        expect(p.pending[0]?.running).toBe(true);
      },
      { timeout: 10_000 },
    );
    const again = await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" });
    expect([again.statusCode, again.json().error]).toEqual([409, "in_progress"]);
    const start = await c.req("POST", `/api/companies/${a.company.id}/runner/launch`);
    expect(start.statusCode).toBe(409);
    expect(c.fake.calls.filter((x) => x.startsWith("PUT /runners/trial-co"))).toEqual([]);
    release();
    expect((await first).statusCode).toBe(200);
    expect(((await c.req("GET", "/api/company-deletes")).json() as { pending: unknown[] }).pending).toEqual([]);
  });

  it("at restart syncAll and resumeAll together never push an allow list for the doomed company after its purge", async () => {
    const c = (ctx = await setup());
    const x = await c.seed("Trial Co");
    await c.seed("Main Co");
    c.fake.mode.down = true;
    expect((await c.req("DELETE", `/api/companies/${x.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    c.fake.mode.down = false;
    c.fake.calls.length = 0;
    await Promise.all([c.launcher.syncAll(1), c.companyDelete.resumeAll()]);
    expect(c.fake.calls).not.toContain("PUT /runners/trial-co/allow");
    expect(c.fake.calls).toContain("POST /runners/trial-co/purge");
    expect(await c.db.select().from(companies).where(eq(companies.id, x.company.id))).toEqual([]);
  });

  it("a purge that outlasts the launcher request timeout is polled until it finishes instead of failing", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    c.fake.mode.slowPurge = true;
    const res = await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: "Trial Co", freedBytes: 7777, folderLeft: false, leftOnHost: false });
    expect(c.fake.calls.filter((x) => x === "GET /runners/trial-co/purge").length).toBe(2);
    expect(await c.db.select().from(companies).where(eq(companies.id, a.company.id))).toEqual([]);
  });

  it("tells the owner once when a stopped delete stays stuck past the stated time", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    c.fake.mode.down = true;
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    const old = new Date(Date.now() - 16 * 60_000).toISOString();
    const key = `company-delete:${a.company.id}`;
    const [row] = await c.db.select().from(settings).where(eq(settings.key, key));
    await c.db.update(settings).set({ value: { ...(row!.value as object), startedAt: old } }).where(eq(settings.key, key));
    await c.companyDelete.resumeAll();
    const notes = await c.db.select().from(notifications).where(eq(notifications.companyId, a.company.id));
    expect(notes.map((n) => n.title)).toEqual(["Deleting Trial Co is stuck"]);
    expect(notes[0]!.level).toBe("flag");
    expect(notes[0]!.link).toBe("#/settings/delete");
    const [after] = await c.db.select().from(settings).where(eq(settings.key, key));
    expect((after!.value as { notifiedAt?: string | null }).notifiedAt).toBeTruthy();
    await c.companyDelete.resumeAll();
    expect(await c.db.select().from(notifications).where(eq(notifications.companyId, a.company.id))).toHaveLength(1);
  });

  it("keeping a company after a purge removed its runner starts the runner again", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    c.fake.mode.purgeFailsFolder = true;
    const del = await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" });
    expect([del.statusCode, del.json().error]).toEqual([502, "delete_failed"]);
    expect(c.fake.running.has("trial-co")).toBe(false);
    c.fake.mode.purgeFailsFolder = false;
    c.fake.calls.length = 0;
    const keep = await c.req("POST", `/api/companies/${a.company.id}/pause`, { paused: false });
    expect(keep.statusCode).toBe(200);
    expect(c.fake.calls).toContain("PUT /runners/trial-co");
    expect(c.fake.running.has("trial-co")).toBe(true);
    const [kept] = await c.db.select().from(companies).where(eq(companies.id, a.company.id));
    expect(kept?.paused).toBe(false);
    expect(((await c.req("GET", "/api/company-deletes")).json() as { pending: unknown[] }).pending).toEqual([]);
  });

  it("renaming a company after a purge removed its runner starts the runner again", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    c.fake.mode.purgeFailsFolder = true;
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    expect(c.fake.running.has("trial-co")).toBe(false);
    c.fake.mode.purgeFailsFolder = false;
    c.fake.calls.length = 0;
    expect((await c.req("PATCH", `/api/companies/${a.company.id}`, { name: "New Name" })).statusCode).toBe(200);
    expect(c.fake.calls).toContain("PUT /runners/trial-co");
    expect(c.fake.running.has("trial-co")).toBe(true);
    const [kept] = await c.db.select().from(companies).where(eq(companies.id, a.company.id));
    expect([kept?.name, kept?.paused]).toEqual(["New Name", false]);
  });

  it("keeping a company whose runner can't be started tells the owner", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    c.fake.mode.purgeFailsFolder = true;
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    c.fake.mode.purgeFailsFolder = false;
    c.fake.mode.down = true;
    expect((await c.req("POST", `/api/companies/${a.company.id}/pause`, { paused: false })).statusCode).toBe(200);
    const notes = await c.db.select().from(notifications).where(eq(notifications.companyId, a.company.id));
    expect(notes.map((n) => n.title)).toContain("Trial Co's runner didn't start");
    const [kept] = await c.db.select().from(companies).where(eq(companies.id, a.company.id));
    expect(kept?.paused).toBe(false);
  });

  it("a failed company read in resumeAll keeps the marker instead of dropping a stopped delete", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    c.fake.mode.down = true;
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    c.fake.mode.down = false;
    const key = `company-delete:${a.company.id}`;
    const orig = c.db.select.bind(c.db);
    let failed = false;
    const spy = vi.spyOn(c.db, "select").mockImplementation(((fields?: unknown, ...rest: unknown[]) => {
      if (!failed && fields && typeof fields === "object" && "paused" in (fields as object) && "name" in (fields as object)) {
        failed = true;
        throw new Error("database restarting");
      }
      return (orig as (...args: unknown[]) => unknown)(fields, ...rest);
    }) as unknown as typeof c.db.select);
    try {
      await c.companyDelete.resumeAll();
    } finally {
      spy.mockRestore();
    }
    expect(failed).toBe(true);
    expect(await c.db.select().from(settings).where(eq(settings.key, key))).toHaveLength(1);
    const [kept] = await c.db.select().from(companies).where(eq(companies.id, a.company.id));
    expect(kept?.paused).toBe(true);
    expect(c.fake.purged).toEqual([]);
    await c.companyDelete.resumeAll();
    expect(await c.db.select().from(companies).where(eq(companies.id, a.company.id))).toEqual([]);
  });

  it("a purge that never ends times out with an error, tells the owner, and lets another company be deleted", async () => {
    const c = (ctx = await setup({ purgeDeadlineMs: 40 }));
    const a = await c.seed("Trial Co");
    const b = await c.seed("Main Co");
    c.fake.mode.down = true;
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    c.fake.mode.down = false;
    c.fake.mode.hangPurge = true;
    const key = `company-delete:${a.company.id}`;
    const [row] = await c.db.select().from(settings).where(eq(settings.key, key));
    await c.db.update(settings).set({ value: { ...(row!.value as object), startedAt: new Date(Date.now() - 16 * 60_000).toISOString() } }).where(eq(settings.key, key));
    c.fake.calls.length = 0;
    await c.companyDelete.resumeAll();
    expect(c.fake.calls.some((x) => x === "GET /runners/trial-co/purge")).toBe(true);
    const notes = await c.db.select().from(notifications).where(eq(notifications.companyId, a.company.id));
    expect(notes.map((n) => n.title)).toContain("Deleting Trial Co is stuck");
    const [after] = await c.db.select().from(settings).where(eq(settings.key, key));
    expect((after!.value as { error?: string | null }).error).toContain("taking too long");
    // The stuck company doesn't hold up another company's delete.
    c.fake.mode.hangPurge = false;
    const other = await c.req("DELETE", `/api/companies/${b.company.id}`, { name: "Main Co" });
    expect(other.statusCode).toBe(200);
    expect(await c.db.select().from(companies).where(eq(companies.id, b.company.id))).toEqual([]);
    // Keep works after the timeout and starts the runner the failed purge may have removed.
    c.fake.calls.length = 0;
    const keep = await c.req("POST", `/api/companies/${a.company.id}/pause`, { paused: false });
    expect(keep.statusCode).toBe(200);
    expect(c.fake.calls).toContain("PUT /runners/trial-co");
  });

  it("a purge that hangs does not hold up another company's delete", async () => {
    const c = (ctx = await setup({ purgeDeadlineMs: 120 }));
    const a = await c.seed("Trial Co");
    const b = await c.seed("Main Co");
    await c.seed("Other Co");
    c.fake.mode.down = true;
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    c.fake.mode.down = false;
    c.fake.mode.hangPurge = true;
    c.fake.calls.length = 0;
    const retry = c.companyDelete.resumeAll();
    await vi.waitFor(() => expect(c.fake.calls).toContain("POST /runners/trial-co/purge"), { timeout: 10_000 });
    const other = await c.req("DELETE", `/api/companies/${b.company.id}`, { name: "Main Co" });
    expect(other.statusCode).toBe(200);
    expect(await c.db.select().from(companies).where(eq(companies.id, b.company.id))).toEqual([]);
    await retry;
    // The stalled company is still there, paused, with the timeout recorded.
    const [stalled] = await c.db.select().from(companies).where(eq(companies.id, a.company.id));
    expect(stalled?.paused).toBe(true);
  });

  it("a Try again runs while another company's purge is still going, and shows as running, not as stopped", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    const b = await c.seed("Main Co");
    await c.seed("Other Co");
    c.fake.mode.down = true;
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    c.fake.mode.down = false;
    let releaseB!: () => void;
    c.fake.mode.holdBySlug["main-co"] = new Promise<void>((r) => (releaseB = r));
    const delB = c.req("DELETE", `/api/companies/${b.company.id}`, { name: "Main Co" });
    await vi.waitFor(
      async () => {
        const p = (await c.req("GET", "/api/company-deletes")).json() as { pending: Array<{ companyId: string; running: boolean }> };
        expect(p.pending.find((x) => x.companyId === b.company.id)?.running).toBe(true);
      },
      { timeout: 10_000 },
    );
    let releaseA!: () => void;
    c.fake.mode.holdBySlug["trial-co"] = new Promise<void>((r) => (releaseA = r));
    const delA = c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" });
    await vi.waitFor(
      async () => {
        const p = (await c.req("GET", "/api/company-deletes")).json() as { pending: Array<{ companyId: string; running: boolean; error: string | null }> };
        const row = p.pending.find((x) => x.companyId === a.company.id);
        expect([row?.running, row?.error]).toEqual([true, null]);
      },
      { timeout: 10_000 },
    );
    releaseA();
    releaseB();
    expect((await delA).statusCode).toBe(200);
    expect((await delB).statusCode).toBe(200);
  });

  it("a rename refused with 400 does not cancel a stopped delete or resume the company", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    c.fake.mode.down = true;
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    c.fake.mode.down = false;
    const res = await c.req("PATCH", `/api/companies/${a.company.id}`, { name: "New Name", fenceMode: "enforce" });
    expect(res.statusCode).toBe(400);
    const [kept] = await c.db.select().from(companies).where(eq(companies.id, a.company.id));
    expect([kept?.name, kept?.paused]).toEqual(["Trial Co", true]);
    const pending = (await c.req("GET", "/api/company-deletes")).json() as { pending: Array<{ companyId: string }> };
    expect(pending.pending.map((p) => p.companyId)).toEqual([a.company.id]);
  });

  it("a retry that is running refuses Keep, so the two can't overlap", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    c.fake.mode.down = true;
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    c.fake.mode.down = false;
    let release!: () => void;
    c.fake.mode.holdPurge = new Promise<void>((r) => (release = r));
    c.fake.calls.length = 0;
    const retry = c.companyDelete.resumeAll();
    await vi.waitFor(() => expect(c.fake.calls).toContain("POST /runners/trial-co/purge"), { timeout: 10_000 });
    const keep = await c.req("POST", `/api/companies/${a.company.id}/pause`, { paused: false });
    expect([keep.statusCode, keep.json().error]).toEqual([409, "in_progress"]);
    release();
    await retry;
    expect(await c.db.select().from(companies).where(eq(companies.id, a.company.id))).toEqual([]);
  });

  it("Keep clears the stuck notice for the cancelled delete", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    c.fake.mode.down = true;
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" })).statusCode).toBe(502);
    const key = `company-delete:${a.company.id}`;
    const [row] = await c.db.select().from(settings).where(eq(settings.key, key));
    await c.db.update(settings).set({ value: { ...(row!.value as object), startedAt: new Date(Date.now() - 16 * 60_000).toISOString() } }).where(eq(settings.key, key));
    await c.companyDelete.resumeAll();
    expect((await c.db.select().from(notifications).where(eq(notifications.companyId, a.company.id))).map((n) => n.title)).toContain("Deleting Trial Co is stuck");
    c.fake.mode.down = false;
    expect((await c.req("POST", `/api/companies/${a.company.id}/pause`, { paused: false })).statusCode).toBe(200);
    const titles = (await c.db.select().from(notifications).where(eq(notifications.companyId, a.company.id))).map((n) => n.title);
    expect(titles).not.toContain("Deleting Trial Co is stuck");
    expect(((await c.req("GET", "/api/company-deletes")).json() as { pending: unknown[] }).pending).toEqual([]);
  });
});

describe("agents can't delete a company (BOS-3869)", () => {
  it("the route needs the owner's session: no cookie or a run token gets 401 and the company stays", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    await c.seed("Main Co");
    const token = await issueRunToken(c.db, { companyId: a.company.id, agentId: a.ceo.id, runId: a.runId });
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" }, {})).statusCode).toBe(401);
    expect((await c.req("DELETE", `/api/companies/${a.company.id}`, { name: "Trial Co" }, { authorization: `Bearer ${token}` })).statusCode).toBe(401);
    expect((await c.req("GET", "/api/company-deletes", undefined, { authorization: `Bearer ${token}` })).statusCode).toBe(401);
    expect(await c.db.select().from(companies).where(eq(companies.id, a.company.id))).toHaveLength(1);
  });

  it("no agent tool deletes a company: the CEO's tool list has none, and no MCP file reaches the delete", async () => {
    const c = (ctx = await setup());
    const a = await c.seed("Trial Co");
    const token = await issueRunToken(c.db, { companyId: a.company.id, agentId: a.ceo.id, runId: a.runId });
    const res = await c.app.inject({ method: "POST", url: "/mcp", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } });
    expect(res.statusCode).toBe(200);
    const names = [...res.body.matchAll(/"name":"([a-z_]+)"/g)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThan(10);
    expect(names.filter((n) => /compan/.test(n) && /delet|remov|purge/.test(n))).toEqual([]);
    // The run, chat and PA tool builders all live in src/mcp*.ts: none of them may reach the delete service or delete a company row.
    const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src");
    const mcpFiles = readdirSync(src).filter((f) => /^mcp.*\.ts$/.test(f));
    expect(mcpFiles.length).toBeGreaterThan(5);
    for (const f of mcpFiles) {
      const text = readFileSync(path.join(src, f), "utf8");
      expect(text, f).not.toMatch(/company-delete|companyDelete|delete\(companies\)|\/purge/);
    }
  });
});
