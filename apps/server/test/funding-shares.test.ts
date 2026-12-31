import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { migrationsFolder } from "../src/db/client.js";
import { companies, fundingShares, fundingSources } from "../src/db/schema.js";
import { makeApp, signIn, type TestApp } from "./helpers.js";

describe("a subscription's shares", () => {
  let t: TestApp;
  let cookie: string;
  let plan: string;
  let acme: string;
  let birch: string;
  let cedar: string;

  const call = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown, app = t.app) =>
    app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });
  const company = async (name: string): Promise<string> => (await call("POST", "/api/companies", { name })).json().company.id;
  const source = async (name: string, kind = "subscription"): Promise<string> => (await call("POST", "/api/funding-sources", { name, kind, provider: "anthropic" })).json().id;
  const save = (shares: Array<[string, number]>, lending?: boolean, id = plan) =>
    call("PUT", `/api/funding-sources/${id}/shares`, { shares: shares.map(([companyId, percent]) => ({ companyId, percent })), lending });
  const read = async (id = plan, app = t.app) => (await call("GET", `/api/funding-sources/${id}/shares`, undefined, app)).json();

  beforeEach(async () => {
    t = await makeApp();
    ({ cookie } = await signIn(t));
    plan = await source("Max plan");
    [acme, birch, cedar] = [await company("Acme"), await company("Birch"), await company("Cedar")];
  });
  afterEach(async () => {
    await t.close();
  });

  it("starts with no shares and lending on, and saves both per subscription", async () => {
    const other = await source("Second plan");
    expect(await read()).toEqual({ lending: true, total: 0, shares: [], noShare: [acme, birch, cedar].map((companyId, i) => ({ companyId, name: ["Acme", "Birch", "Cedar"][i] })) });

    const saved = await save([[birch, 40], [acme, 50]], false);
    expect(saved.statusCode).toBe(200);
    const want = {
      lending: false,
      total: 90,
      shares: [{ companyId: acme, name: "Acme", percent: 50 }, { companyId: birch, name: "Birch", percent: 40 }],
      noShare: [{ companyId: cedar, name: "Cedar" }],
    };
    expect(saved.json()).toEqual(want);
    expect(await read()).toEqual(want);
    expect(await read(other)).toMatchObject({ lending: true, total: 0 });

    // The list is the whole list; lending stays as it was when it isn't sent.
    await save([[cedar, 100]]);
    expect(await read()).toMatchObject({ lending: false, total: 100, shares: [{ companyId: cedar, percent: 100 }] });
    await save([]);
    expect(await read()).toMatchObject({ total: 0, shares: [] });
  });

  it("lets only the owner read or save them", async () => {
    for (const method of ["GET", "PUT"] as const) {
      const res = await t.app.inject({ method, url: `/api/funding-sources/${plan}/shares`, ...(method === "PUT" ? { payload: { shares: [{ companyId: acme, percent: 10 }] } } : {}) });
      expect(res.statusCode).toBe(401);
    }
    expect(await t.db.select().from(fundingShares)).toEqual([]);
  });

  it("refuses more than 100%, says how much to take off, and leaves what was saved alone", async () => {
    await save([[acme, 50]], false);
    const over = await save([[acme, 60], [birch, 50]], true);
    expect(over.statusCode).toBe(400);
    expect(over.json().message).toBe("These shares add up to 110%. Take off 10% so they come to 100% or less.");
    expect(await read()).toMatchObject({ lending: false, total: 50 });
  });

  it("refuses what isn't a share", async () => {
    const gone = "00000000-0000-4000-8000-000000000000";
    for (const shares of [[[acme, -1]], [[acme, 101]], [[acme, 12.5]], [[acme, 10], [acme, 10]], [[gone, 10]]] as Array<Array<[string, number]>>) {
      expect((await save(shares)).statusCode, JSON.stringify(shares)).toBe(400);
    }
    expect((await save([[acme, 10]], undefined, gone)).statusCode).toBe(404);
    expect((await call("GET", `/api/funding-sources/${gone}/shares`)).statusCode).toBe(404);
    const credit = await source("API credit", "api_payg");
    expect((await save([[acme, 10]], undefined, credit)).json().message).toMatch(/^Only a subscription can be shared/);
    expect(await t.db.select().from(fundingShares)).toEqual([]);
  });

  it("lets shares be cleared, not set, once a plan is no longer a subscription", async () => {
    await save([[acme, 50]]);
    await t.db.update(fundingSources).set({ kind: "api_payg" }).where(eq(fundingSources.id, plan));
    expect((await save([[acme, 40]])).statusCode).toBe(400);
    expect(await read()).toMatchObject({ total: 50 });
    expect((await save([])).statusCode).toBe(200);
    expect(await read()).toMatchObject({ total: 0, shares: [] });
  });

  it("keeps one whole list when two saves arrive together", async () => {
    const both = await Promise.all([save([[acme, 80], [birch, 20]]), save([[birch, 70], [cedar, 30]])]);
    expect(both.map((r) => r.statusCode)).toEqual([200, 200]);
    const { total, shares } = await read();
    expect(total).toBe(100);
    expect(shares).toHaveLength(2);
  });

  it("drops a deleted company's shares on every subscription, and a deleted subscription's", async () => {
    const other = await source("Second plan");
    await save([[acme, 50], [birch, 40]]);
    await save([[acme, 30]], undefined, other);
    await t.db.delete(companies).where(eq(companies.id, acme));
    expect(await read()).toMatchObject({ total: 40, shares: [{ companyId: birch }], noShare: [{ companyId: cedar }] });
    expect(await read(other)).toMatchObject({ total: 0, shares: [] });
    await t.db.delete(fundingSources).where(eq(fundingSources.id, plan));
    expect(await t.db.select().from(fundingShares)).toEqual([]);
  });

  it("keeps them through a restart, and a new company joins those with no share", async () => {
    await save([[acme, 50], [birch, 40], [cedar, 10]], false);
    const again = await buildApp({ db: t.db, master: t.master, secureCookies: false });
    try {
      expect(await read(plan, again.app)).toMatchObject({ lending: false, total: 100, noShare: [] });
      const fresh = await company("Dale");
      expect(await read(plan, again.app)).toMatchObject({ lending: false, total: 100, noShare: [{ companyId: fresh, name: "Dale" }] });
    } finally {
      await again.app.close();
    }
  });
});

describe("the migration", () => {
  it("goes on over an install with data, leaves every plan without shares, and keeps saved ones on the next update", async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const { drizzle } = await import("drizzle-orm/pglite");
    const { migrate } = await import("drizzle-orm/pglite/migrator");
    const { vector } = await import("@electric-sql/pglite-pgvector");
    // Found by what it does, not by number: the merge gate may renumber it.
    const tag = readdirSync(migrationsFolder).find((f) => f.endsWith(".sql") && readFileSync(path.join(migrationsFolder, f), "utf8").includes(`CREATE TABLE "funding_shares"`))!.replace(/\.sql$/, "");
    const before = mkdtempSync(path.join(tmpdir(), "bm-mig-"));
    const pg = new PGlite({ extensions: { vector } });
    try {
      // Only what migrate reads: the snapshots beside the journal are most of the folder's size.
      const journal = JSON.parse(readFileSync(path.join(migrationsFolder, "meta/_journal.json"), "utf8")) as { entries: Array<{ tag: string }> };
      const cut = journal.entries.findIndex((e) => e.tag === tag);
      expect(cut).toBeGreaterThan(0);
      journal.entries = journal.entries.slice(0, cut);
      mkdirSync(path.join(before, "meta"));
      writeFileSync(path.join(before, "meta/_journal.json"), JSON.stringify(journal));
      for (const e of journal.entries) copyFileSync(path.join(migrationsFolder, `${e.tag}.sql`), path.join(before, `${e.tag}.sql`));

      const db = drizzle(pg);
      await migrate(db, { migrationsFolder: before });
      const [c] = (await pg.query<{ id: string }>(`insert into companies (name) values ('Acme') returning id`)).rows;
      const [s] = (await pg.query<{ id: string }>(`insert into funding_sources (name, kind, provider, quota_hold_at) values ('Max plan', 'subscription', 'anthropic', 0.9) returning id`)).rows;

      await migrate(db, { migrationsFolder });
      expect((await pg.query(`select name, quota_hold_at, lend_shares from funding_sources`)).rows).toEqual([{ name: "Max plan", quota_hold_at: 0.9, lend_shares: true }]);
      expect((await pg.query(`select * from funding_shares`)).rows).toEqual([]);

      await pg.query(`insert into funding_shares (funding_source_id, company_id, percent) values ($1, $2, 60)`, [s!.id, c!.id]);
      await migrate(db, { migrationsFolder }); // every start runs this
      expect((await pg.query(`select percent from funding_shares`)).rows).toEqual([{ percent: 60 }]);
    } finally {
      await pg.close();
      rmSync(before, { recursive: true, force: true });
    }
  }, 120_000); // It runs every migration from the first: about 2 s here, over 30 s on a slow, busy CPU. The limit only catches a hang.
});
