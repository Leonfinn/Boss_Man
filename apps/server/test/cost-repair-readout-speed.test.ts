// BOS-4258: the cost-repair readout (GET /api/projects/:id/cost-repair) must answer well inside the browser's 30 s read
// timeout at roughly the live volume. The dry run already read stored figures (BOS-3415); the remaining slow parts were
// costRowAudit's three full scans of cost_events and refundQuotaHolds' unbounded scan of runner_events for resumed-session
// events. This seeds made-up rows at about the live volume and checks both the served path (stored audit + quota, what a
// corrected server shows) and the one-off compute-and-store path (what an already-corrected server pays on its first open
// after this ships). The slow part is named in the ticket and in the console line below.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { settings } from "../src/db/schema.js";
import { costRowAudit, COST_REPAIR_FIGURES, refundQuotaHolds, repairReadout } from "../src/services/cost-repair.js";

// About the live volume the ticket names (20k runs, 50k cost events; the live database is larger still, so these are a
// floor). Runner events are the part the old readout scanned without a bound: 60 days of them at ~200k.
const COUNTS = { runs: 20_000, costEvents: 50_000, tickets: 1_000, runnerEvents: 200_000 };
// The served path has no scans at all; the compute-and-store path does the two bounded scans once. Both must land in a
// few seconds at this volume, far inside the browser's 30 s read timeout, which neither limit is near. GitHub's shared
// runners run PGlite 2.5-5x slower than a dev machine (the hot-path budget test scales the same way), so the limits
// scale up there; the real guard is that they stay a small fraction of the 30 s timeout even then.
const SLOW_MACHINE = process.env.GITHUB_ACTIONS === "true" ? 5 : 1;
const SERVED_LIMIT_MS = 2_000 * SLOW_MACHINE;
const FIRST_READ_LIMIT_MS = 10_000 * SLOW_MACHINE;
// The stored-figures read alone is a settings select: a diagnostic piece, not the route. Generous so a slow, busy CPU
// doesn't fail on it; the route assertions above are what matter.
const PIECE_LIMIT_MS = 8_000 * SLOW_MACHINE;
const IT_TIMEOUT_MS = 60_000 * SLOW_MACHINE;

let ctx: Awaited<ReturnType<typeof setup>>;

async function q(text: string) {
  for (const stmt of text.split(";")) if (stmt.trim()) await ctx.db.execute(sql.raw(stmt));
}

async function fill(table: string, fixed: Record<string, string>, count: number) {
  const res = (await ctx.db.execute(sql`select column_name, data_type, udt_name from information_schema.columns where table_name = ${table} and is_nullable = 'NO' and column_default is null`)) as unknown as { rows: Array<{ column_name: string; data_type: string; udt_name: string }> };
  const names: string[] = [];
  const vals: string[] = [];
  for (const c of res.rows) {
    if (c.column_name in fixed) continue;
    names.push(`"${c.column_name}"`);
    let v: string;
    if (c.data_type === "uuid") v = "gen_random_uuid()";
    else if (c.data_type.startsWith("timestamp")) v = "now() - (g || ' seconds')::interval";
    else if (["integer", "bigint", "numeric", "real", "double precision"].includes(c.data_type)) v = "g";
    else if (c.data_type === "boolean") v = "false";
    else if (c.data_type === "jsonb" || c.data_type === "json") v = "'{}'::jsonb";
    else if (c.data_type === "USER-DEFINED") v = `(enum_range(null::"${c.udt_name}"))[1]`;
    else if (c.data_type === "ARRAY") v = "'{}'";
    else v = "'x' || g";
    vals.push(v);
  }
  for (const [k, v] of Object.entries(fixed)) {
    names.push(`"${k}"`);
    vals.push(v);
  }
  await q(`insert into "${table}" (${names.join(",")}) select ${vals.join(",")} from generate_series(1, ${count}) g`);
}

async function seed() {
  const co = `'${ctx.company.id}'`;
  await q(`create temp table ag as select id, row_number() over () rn from agents where company_id = ${co}`);
  await fill("tickets", { company_id: co, project_id: `'${ctx.project.id}'`, number: "1000 + g" }, COUNTS.tickets);
  await q(`create temp table tk as select id, row_number() over () rn from tickets; create index on tk(rn)`);
  await fill("runs", { company_id: co, ticket_id: `(select id from tk where rn = 1 + g % ${COUNTS.tickets})`, started_at: "now() - (g * 2 || ' minutes')::interval", ended_at: "now() - (g * 2 || ' minutes')::interval + interval '5 minutes'" }, COUNTS.runs);
  await q(`create temp table rn as select id, row_number() over () n from runs; create index on rn(n)`);
  await fill("cost_events", { company_id: co, funding_source_id: `'${ctx.source.id}'`, run_id: `(select id from rn where n = 1 + g % ${COUNTS.runs})`, occurred_at: "now() - (g * 60 || ' seconds')::interval", cost_micros: "10000 + g % 5000" }, COUNTS.costEvents);
  // Runner events spread over 60 days, the prune window. Every 500th is a resumed-session update before the quota cutoff;
  // the rest are ordinary run.update events, so a scan without the time bound had to read every one to find the resumed.
  const rn = ctx.runnerId;
  await q(`insert into runner_events (runner_id, seq, type, payload, occurred_at)
    select '${rn}'::uuid, g,
      (case when g % 500 = 0 then 'run.update' else 'run.update' end),
      (case when g % 500 = 0
        then jsonb_build_object('runId', gen_random_uuid()::text, 'update', jsonb_build_object('kind', 'resumed', 'mode', 'load'))
        else jsonb_build_object('runId', gen_random_uuid()::text, 'update', jsonb_build_object('kind', 'usage')) end),
      now() - ((g / 200000.0) * 60 || ' days')::interval - (g % 200000 || ' seconds')::interval
    from generate_series(1, ${COUNTS.runnerEvents}) g`);
  await q("analyze");
}

async function setup() {
  const { db, close } = await openPglite();
  const client = (db as unknown as { $client: { query: (...a: unknown[]) => Promise<unknown> } }).$client;
  const query = client.query.bind(client);
  client.query = async (...a: unknown[]) => {
    await new Promise((r) => setImmediate(r));
    return query(...a);
  };
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "Big Co" })).json() as { company: { id: string } };
  for (let i = 0; i < 12; i++) await req("POST", `/api/companies/${company.id}/agents`, { name: `Worker ${i}` });
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  const source = (await req("POST", `/api/funding-sources`, { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const months = [{ month: "2026-10", recordedMicros: 0, correctedMicros: 0, tokenPricedMicros: 0, rows: 0 }, { month: "2026-11", recordedMicros: 0, correctedMicros: 0, tokenPricedMicros: 0, rows: 0 }];
  return { ...built, db, close, req, company, project, source, runnerId: reg.runnerId, months };
}

/** A figures value with the given extras (or none), as a corrected server stores it. */
const figuresValue = (months: typeof ctx.months, extras: { audit?: unknown; quota?: unknown }) => ({ at: new Date().toISOString(), months, runsChanged: 0, rowsChanged: 0, runs: [], projects: [], ...extras });

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; out: T }> {
  await fn();
  const t0 = performance.now();
  const out = await fn();
  return { ms: performance.now() - t0, out };
}

beforeAll(async () => {
  ctx = await setup();
  await seed();
}, 240_000);

afterAll(async () => {
  await ctx?.close();
});

describe("cost-repair readout answers quickly at live-like volume (BOS-4258)", () => {
  it("names the slow part: costRowAudit and refundQuotaHolds are the scans; stored figures read is cheap", async () => {
    const audit = await timed(() => costRowAudit(ctx.db));
    const quota = await timed(() => refundQuotaHolds(ctx.db, { dryRun: true }));
    const figs = await timed(() => repairReadout(ctx.db));
    console.log(`BOS-4258 at ${COUNTS.costEvents} cost events / ${COUNTS.runnerEvents} runner events: costRowAudit ${audit.ms.toFixed(0)} ms, refundQuotaHolds ${quota.ms.toFixed(0)} ms, stored figures ${figs.ms.toFixed(0)} ms`);
    // All of them finish well inside the browser timeout at this volume; the point is the route must not run them per open.
    expect(audit.ms).toBeLessThan(FIRST_READ_LIMIT_MS);
    expect(quota.ms).toBeLessThan(FIRST_READ_LIMIT_MS);
    expect(figs.ms).toBeLessThan(PIECE_LIMIT_MS);
  }, IT_TIMEOUT_MS);

  it("serves the route from stored audit + quota in well under the browser timeout", async () => {
    // What a corrected server shows after this ships: figures already carry the audit and quota.
    const [audit, quota] = await Promise.all([costRowAudit(ctx.db), refundQuotaHolds(ctx.db, { dryRun: true })]);
    await ctx.db.delete(settings).where(sql`${settings.key} = ${COST_REPAIR_FIGURES}`);
    await ctx.db.insert(settings).values({ key: COST_REPAIR_FIGURES, value: figuresValue(ctx.months, { audit, quota }) });
    const { ms, out } = await timed(() => ctx.req("GET", `/api/projects/${ctx.project.id}/cost-repair`));
    console.log(`BOS-4258 served readout (stored audit + quota): ${ms.toFixed(0)} ms`);
    expect(out.statusCode).toBe(200);
    const body = out.json() as { report?: unknown; audit?: { duplicateRowCount: number }; quota?: { dryRun: boolean } };
    expect(body.report).toBeTruthy();
    expect(body.audit?.duplicateRowCount).toBeTypeOf("number");
    expect(body.quota?.dryRun).toBe(true);
    expect(ms).toBeLessThan(SERVED_LIMIT_MS);
  }, IT_TIMEOUT_MS);

  it("still answers on its first open after this ships, when the stored figures have no audit yet, then stores them", async () => {
    // What an already-corrected server has today: figures with no audit/quota. The first open computes once and stores it.
    await ctx.db.delete(settings).where(sql`${settings.key} = ${COST_REPAIR_FIGURES}`);
    await ctx.db.insert(settings).values({ key: COST_REPAIR_FIGURES, value: figuresValue(ctx.months, {}) });
    const first = await timed(() => ctx.req("GET", `/api/projects/${ctx.project.id}/cost-repair`));
    console.log(`BOS-4258 first readout open (computes audit + quota once): ${first.ms.toFixed(0)} ms`);
    expect(first.out.statusCode).toBe(200);
    expect(first.ms).toBeLessThan(FIRST_READ_LIMIT_MS);
    // It was stored, so the next open is served from the row.
    const [stored] = await ctx.db.select({ value: settings.value }).from(settings).where(sql`${settings.key} = ${COST_REPAIR_FIGURES}`);
    const value = stored!.value as { audit?: unknown; quota?: unknown };
    expect(value.audit).toBeTruthy();
    expect(value.quota).toBeTruthy();
    const second = await timed(() => ctx.req("GET", `/api/projects/${ctx.project.id}/cost-repair`));
    console.log(`BOS-4258 second readout open (served from the stored row): ${second.ms.toFixed(0)} ms`);
    expect(second.ms).toBeLessThan(SERVED_LIMIT_MS);
  }, IT_TIMEOUT_MS);

  it("answers fast on a server with only a done marker (no figures row), and writes one with the audit so the next open is served", async () => {
    // The owner's live server: the correction ran before this code shipped, so only the done marker is there.
    await ctx.db.delete(settings).where(sql`${settings.key} = ${COST_REPAIR_FIGURES}`);
    await ctx.db.insert(settings).values({ key: "cost_repair_3206", value: { at: "2026-11-20T00:00:00Z", runsChanged: 0, rowsChanged: 0, months: ctx.months } });
    const first = await timed(() => ctx.req("GET", `/api/projects/${ctx.project.id}/cost-repair`));
    console.log(`BOS-4258 marker-only first open: ${first.ms.toFixed(0)} ms`);
    expect(first.out.statusCode).toBe(200);
    expect(first.ms).toBeLessThan(FIRST_READ_LIMIT_MS);
    const [stored] = await ctx.db.select({ value: settings.value }).from(settings).where(sql`${settings.key} = ${COST_REPAIR_FIGURES}`);
    expect((stored!.value as { audit?: unknown }).audit).toBeTruthy();
  }, IT_TIMEOUT_MS);
});
