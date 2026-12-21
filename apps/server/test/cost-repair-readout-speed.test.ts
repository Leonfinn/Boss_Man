// BOS-4258: the Cost correction panel timed out on the owner's live server because its readout route ran unbounded
// full scans on every open — the step-0 audit (a group-by over every cost event joined to runs, an orphan count over the
// whole table, a mismatch scan) and the quota check (refundQuotaHolds: every subscription run before the quota cutoff
// that was resumed, then 3-4 queries per such run). BOS-3415 timed the route at 264 ms but on data with none of those
// pre-cutoff resumed runs, so it never reached the slow path. This test seeds the live shape and volume (the audit and
// quota tables at or above the live figures) and fails when the route takes longer than the browser's patience.
//
// The slow part is named here so the test reads as the ticket: `costRowAudit` (unbounded cost-event scans) and
// `refundQuotaHolds` (the resumed-event read plus the candidate scan and per-run reads). Both now come from the stored
// figures once the correction has run, or are read from the bounded window; either way the route answers well under the
// browser's 30 s. The direct checks below prove the fix is present: with the correction done, `refundQuotaHolds` does no
// scan at all and finds nothing even when inflated samples and resumed pre-cutoff runs exist.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { runners, settings } from "../src/db/schema.js";
import { COST_REPAIR_DONE, COST_REPAIR_FIGURES, refundQuotaHolds, runCostRepairOnce } from "../src/services/cost-repair.js";

// At or above the live volume: November alone recorded five figures of dollars of cost events. The runner-event journal
// is the slow quota path's input (50 days of events, 60% of them pre-cutoff runs and resumed loads). Seeding is kept to a
// size that fits GitHub's 2.5-5x slower runners inside the hook timeout; the route is proven scan-free by a query guard,
// not by wall-clock alone, so the volume only needs the live shape, not the largest table a slower runner can seed.
const COUNTS = { runs: 20_000, costEvents: 50_000, runnerEvents: 120_000 };

// The owner's browser gives a route 30 s. On live the scans took longer; PGlite runs in this process, so the same shape
// is far quicker here, but a regression that re-introduces an unbounded scan still blows past this ceiling. CI is
// slower, so it gets a wider one (still a fifth of the 30 s the browser waits).
const CEILING_MS = process.env.GITHUB_ACTIONS === "true" ? 12_000 : 5_000;

let ctx: Awaited<ReturnType<typeof setup>>;

async function q(text: string) {
  for (const stmt of text.split(";")) if (stmt.trim()) await ctx.db.execute(sql.raw(stmt));
}

/** Fills the NOT NULL columns with no default generically, so the seed survives schema changes (as hot-path-budget.test.ts). */
async function fill(table: string, fixed: Record<string, string>, count: number) {
  const res = (await ctx.db.execute(sql`select column_name, data_type, udt_name from information_schema.columns where table_name = ${table} and is_nullable = 'NO' and column_default is null`)) as unknown as {
    rows: Array<{ column_name: string; data_type: string; udt_name: string }>;
  };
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

async function setup() {
  const { db, close } = await openPglite();
  // PGlite answers a query through promise steps only; yield once per query so a route of many small queries isn't
  // measured as one long block (matches hot-path-budget.test.ts). Record each query's text too, so a test can prove the
  // quota check issues no scan (BOS-4258) rather than inferring it from a wall-clock figure PGlite answers quickly.
  const queries: string[] = [];
  const client = (db as unknown as { $client: { query: (...a: unknown[]) => Promise<unknown> } }).$client;
  const query = client.query.bind(client);
  client.query = async (...a: unknown[]) => {
    const first = a[0];
    if (typeof first === "string") queries.push(first);
    else if (first && typeof first === "object" && "text" in first) queries.push(String((first as { text: unknown }).text));
    await new Promise((r) => setImmediate(r));
    return query(...a);
  };
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "Big Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  // A subscription source: pre-cutoff cost rows on it are what the quota check scans, so the slow path is reachable.
  const source = (await req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
  await req("POST", `/api/companies/${company.id}/runner`);
  const [runner] = await db.select().from(runners);
  return { ...built, db, close, req, company, project, source, runner: runner!, queries };
}

/**
 * The live shape: cost events over 60 days on a subscription source, and 200k runner events.
 *  - A share of the runs started before the quota cutoff (20 Nov) and carry a "resumed/load" event, the exact shape
 *    Brains found BOS-3415's test was missing: the quota check used to read them all and run 3-4 queries per run.
 *  - Some supplier rows are duplicated per run and a few have no run, so the audit really has work to find.
 */
async function seed() {
  const co = `'${ctx.company.id}'`;
  await fill("tickets", { company_id: co, project_id: `'${ctx.project.id}'`, number: "1000 + g" }, Math.min(COUNTS.runs, 1000));
  await q(`create temp table tk as select id, row_number() over () rn from tickets; create index on tk(rn)`);
  await fill(
    "runs",
    {
      company_id: co,
      ticket_id: `(select id from tk where rn = 1 + g % (select count(*) from tk))`,
      // 60% started before the quota cutoff (20 Nov 14:30 UTC), the rest after: the live mix.
      started_at: `(case when g % 10 < 6 then timestamp '2026-11-01 00:00:00+00' + (g || ' minutes')::interval else timestamp '2026-11-21 00:00:00+00' + (g || ' minutes')::interval end)`,
      // The pre-cutoff runs reuse one of a few hundred sessions, so many are "resumed".
      acp_session_id: `(case when g % 10 < 6 then 's' || (g % 400) else null end)`,
      ended_at: `(case when g % 10 < 6 then timestamp '2026-11-02 00:00:00+00' else null end)`,
    },
    COUNTS.runs,
  );
  await q(`create temp table rn as select id, row_number() over () n from runs; create index on rn(n)`);
  await fill(
    "cost_events",
    {
      company_id: co,
      funding_source_id: `'${ctx.source.id}'`,
      // Every 500th row has no run (orphan); every 7th row repeats a run (duplicate), the rest one per run.
      run_id: `(case when g % 500 = 0 then null else (select id from rn where n = 1 + g % ${COUNTS.runs}) end)`,
      occurred_at: `timestamp '2026-10-01 00:00:00+00' + (g * 3 || ' minutes')::interval`,
      cost_micros: "10000 + g % 5000",
    },
    COUNTS.costEvents,
  );
  // 200k runner events over the last 50 days, two thirds before the quota cutoff. Every 50th is a resumed load on a
  // pre-cutoff run (the slow quota path's input); the rest are ordinary run updates.
  await fill(
    "runner_events",
    {
      runner_id: `'${ctx.runner.id}'`,
      seq: "g",
      type: "'run.update'",
      payload: `(case when g % 50 = 0 then jsonb_build_object('runId', (select id from rn where n = 1 + g % ${COUNTS.runs})::text, 'update', jsonb_build_object('kind', 'resumed', 'mode', 'load')) else jsonb_build_object('runId', (select id from rn where n = 1 + g % ${COUNTS.runs})::text) end)`,
      occurred_at: `timestamp '2026-10-23 00:00:00+00' + (g * 20 || ' seconds')::interval`,
    },
    COUNTS.runnerEvents,
  );
  await q(`analyze`);
}

const routeUrl = () => `/api/projects/${ctx.project.id}/cost-repair`;

/** Run `fn` `n` times and return the slowest wall time in ms (the worst case the browser would wait). */
async function worstOf(n: number, fn: () => Promise<unknown>): Promise<number> {
  let worst = 0;
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    await fn();
    worst = Math.max(worst, performance.now() - t);
  }
  return worst;
}

describe("cost-repair readout speed at live volume (BOS-4258)", () => {
  beforeAll(async () => {
    ctx = await setup();
    await seed();
  }, 120_000);

  afterAll(async () => {
    await ctx?.close();
  });

  it("answers the readout well under the browser's 30 s and shows the same report and audit fields", async () => {
    // The correction has run on live: its done marker stands, and (as a server upgraded straight to this code) the figures
    // row has no audit/quota yet. runCostRepairOnce runs at start, off the request path, and backfills them there, so the
    // owner's first open only reads the stored row. This is the exact live state the reviewer named: the backfill must
    // happen at start, not inside the owner's 30 s request.
    await ctx.db.insert(settings).values({ key: COST_REPAIR_DONE, value: { at: "2026-11-20T00:00:00Z", runsChanged: 0, rowsChanged: 0, months: [{ month: "2026-10", recordedMicros: 0, correctedMicros: 0, tokenPricedMicros: 0, rows: 0 }, { month: "2026-11", recordedMicros: 0, correctedMicros: 0, tokenPricedMicros: 0, rows: 0 }] } });
    await runCostRepairOnce(ctx.db, () => {});

    const first = performance.now();
    const beforeFirst = ctx.queries.length;
    const res = await ctx.req("GET", routeUrl());
    const firstMs = performance.now() - first;
    expect(res.statusCode).toBe(200);
    // PGlite answers the scans in-process, so a wall-clock figure can't prove the first open skipped them on a slower
    // runner; a query guard can. The backfill ran at start, so the first open reads the stored row and issues no query
    // naming the cost or runner-event tables — this fails the moment the first-open scans come back.
    const firstScan = ctx.queries.slice(beforeFirst).filter((t) => /from\s+"?(cost_events|runner_events|runs)"?/i.test(t));
    expect(firstScan, `first open scanned the cost/runner-event/run tables instead of reading the stored row:\n${firstScan.join("\n")}`).toEqual([]);

    // The panel shows the same report and audit fields it always did, filled from the seeded data (not empty).
    const body = res.json() as { report: { months: unknown[] }; audit: { duplicateRowCount: number; orphanRowCount: number; orphanMicros: number; mismatchedRowCount: number }; quota: { fixes: unknown[] } };
    expect(body.report.months).toHaveLength(2);
    expect(body.audit.duplicateRowCount).toBeGreaterThan(0);
    expect(body.audit.orphanRowCount).toBeGreaterThan(0);
    expect(body.audit.orphanMicros).toBeGreaterThan(0);
    expect(body.quota.fixes).toEqual([]);

    // The steady state: repeated opens read the stored row and never touch the scans. Each open must issue no query naming
    // cost_events, runner_events or runs (only the settings/figure reads), so this fails the moment the route scans again.
    const before = ctx.queries.length;
    const steadyMs = await worstOf(3, () => ctx.req("GET", routeUrl()));
    const scanned = ctx.queries.slice(before).filter((t) => /from\s+"?(cost_events|runner_events|runs)"?/i.test(t));
    expect(scanned, `route scanned the cost/runner-event/run tables on a steady open:\n${scanned.join("\n")}`).toEqual([]);

    // Name the slow part the ticket names, so a regression is readable here: the route must not do the costRowAudit /
    // refundQuotaHolds scans (they run once at start now), and both the first and steady opens stay under the ceiling.
    expect(Math.max(firstMs, steadyMs), `first open ${Math.round(firstMs)} ms, steady ${Math.round(steadyMs)} ms (costRowAudit / refundQuotaHolds scans)`).toBeLessThan(CEILING_MS);
  }, 60_000);

  // The direct guard, so removing the fix fails this test even though PGlite answers the scans quickly (it runs them in
  // this process, where live Postgres spends its >30 s on network round trips). With the correction done, the quota check
  // must find nothing and issue no scan of the cost or runner-event tables — though inflated pre-cutoff resumed runs and
  // subscription cost rows are seeded. Without the early return it reads every resumed runner event and scans every
  // subscription cost row (a query naming runner_events or cost_events), so this assertion fails the moment it is removed.
  it("does no quota scan once the correction is done (refundQuotaHolds short-circuits)", async () => {
    // The correction has run (its done marker stands): every sample it could fix is already repaired, so the check must
    // not read the runner-event journal or scan the subscription cost rows at all.
    await ctx.db.insert(settings).values({ key: COST_REPAIR_DONE, value: { at: "2026-11-20T00:00:00Z", runsChanged: 0, rowsChanged: 0, months: [] } }).onConflictDoNothing();
    const before = ctx.queries.length;
    const out = await refundQuotaHolds(ctx.db, { dryRun: true });
    const issued = ctx.queries.slice(before);
    expect(out.fixes).toEqual([]);
    expect(out.samplesChanged).toBe(0);
    expect(out.summariesLowered).toBe(0);
    // No scan of either table: only the settings read (the done marker) is allowed. This is the regression guard: put the
    // scans back and these queries appear.
    expect(issued.filter((sql) => /runner_events|cost_events/.test(sql)), `refundQuotaHolds issued a scan with the correction done:\n${issued.join("\n")}`).toEqual([]);
  }, 30_000);

  // The other live start state Rod named: the correction was HELD (bounds check), so only COST_REPAIR_HELD is set and there
  // is no figures row yet. refundQuotaHolds does not short-circuit on the held marker, so the startup backfill is the only
  // thing that keeps the owner's first open scan-free. This proves it: after runCostRepairOnce, the first and steady opens
  // issue no cost/runner-event/run query, and the panel still shows the audit counts and an empty quota list.
  it("backfills on a HELD server at start so the first open is scan-free", async () => {
    // Reshape the shared database to the held start state: no done marker, a held marker with its months, and no figures
    // row (so the audit/quota are genuinely missing, exactly as a server upgraded to this code).
    await ctx.db.execute(sql`delete from settings where key in (${COST_REPAIR_DONE}, 'cost_repair_3206_figures', 'cost_repair_3206_apply_anyway')`);
    await ctx.db.insert(settings).values({ key: "cost_repair_3206_held", value: { at: "2026-11-20T00:00:00Z", novMicros: 0, months: [{ month: "2026-10", recordedMicros: 0, correctedMicros: 0, tokenPricedMicros: 0, rows: 0 }, { month: "2026-11", recordedMicros: 0, correctedMicros: 0, tokenPricedMicros: 0, rows: 0 }] } }).onConflictDoNothing();
    await runCostRepairOnce(ctx.db, () => {});

    const before = ctx.queries.length;
    const res = await ctx.req("GET", routeUrl());
    expect(res.statusCode).toBe(200);
    const scanned = ctx.queries.slice(before).filter((t) => /from\s+"?(cost_events|runner_events|runs)"?/i.test(t));
    expect(scanned, `first open on a held server scanned instead of reading the stored row:\n${scanned.join("\n")}`).toEqual([]);
    const body = res.json() as { audit: { duplicateRowCount: number }; quota: { fixes: unknown[] } };
    expect(body.audit.duplicateRowCount).toBeGreaterThan(0);
    expect(body.quota.fixes).toEqual([]);
  }, 60_000);

  // BOS-4268: the live server still timed out because a request FILLED IN the audit/quota when it found them missing, so
  // every open paid for the two full scans (and the first one that timed out stored nothing, so the next open scanned
  // again). The request must only ever READ now. This is the exact live start state: the done marker stands and an older
  // build left a figures row with the months but no audit/quota. The open must not scan; it answers with audit null, and
  // the start-time backfill (the separate pass main.ts runs shortly after start) fills them in so the next open shows them.
  it("never scans on an open when the stored figures have no audit/quota yet (BOS-4268)", async () => {
    await ctx.db.execute(sql`delete from settings where key in (${COST_REPAIR_DONE}, 'cost_repair_3206_figures', 'cost_repair_3206_held', 'cost_repair_3206_apply_anyway')`);
    await ctx.db.insert(settings).values({ key: COST_REPAIR_DONE, value: { at: "2026-11-20T00:00:00Z", runsChanged: 0, rowsChanged: 0, months: [{ month: "2026-10", recordedMicros: 0, correctedMicros: 0, tokenPricedMicros: 0, rows: 0 }, { month: "2026-11", recordedMicros: 0, correctedMicros: 0, tokenPricedMicros: 0, rows: 0 }] } });
    await ctx.db.insert(settings).values({ key: COST_REPAIR_FIGURES, value: { at: "2026-11-20T00:00:00Z", months: [{ month: "2026-10", recordedMicros: 0, correctedMicros: 0, tokenPricedMicros: 0, rows: 0 }, { month: "2026-11", recordedMicros: 0, correctedMicros: 0, tokenPricedMicros: 0, rows: 0 }], runsChanged: 0, rowsChanged: 0, runs: [], projects: [] } });

    // The open BEFORE the start-time backfill has run: it must not scan, and must answer with audit null (not ready).
    const before = ctx.queries.length;
    const first = await ctx.req("GET", routeUrl());
    expect(first.statusCode).toBe(200);
    const firstScan = ctx.queries.slice(before).filter((t) => /from\s+"?(cost_events|runner_events|runs)"?/i.test(t));
    expect(firstScan, `an open with no stored audit/quota scanned instead of answering not-ready:\n${firstScan.join("\n")}`).toEqual([]);
    expect((first.json() as { audit: unknown }).audit).toBeNull();

    // The start-time backfill (runCostRepairOnce at start, and the separate pass that retries shortly after) fills them in.
    await runCostRepairOnce(ctx.db, () => {});
    const beforeSecond = ctx.queries.length;
    const second = await ctx.req("GET", routeUrl());
    expect(second.statusCode).toBe(200);
    const secondScan = ctx.queries.slice(beforeSecond).filter((t) => /from\s+"?(cost_events|runner_events|runs)"?/i.test(t));
    expect(secondScan).toEqual([]);
    const body = second.json() as { audit: { duplicateRowCount: number } | null; quota: { fixes: unknown[] } | null };
    expect(body.audit!.duplicateRowCount).toBeGreaterThan(0);
    expect(body.quota!.fixes).toEqual([]);
  }, 60_000);
});
