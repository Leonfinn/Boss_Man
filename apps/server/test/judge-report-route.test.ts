import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { companies, decisions } from "../src/db/schema.js";

// BOS-3001: the agreement report is readable from the running server (it was a CLI needing DATABASE_URL), so the act
// level's safety gate can be measured. Owner only, read-only, scoped to the company in the path, and never counting a
// card the judge settled itself (BOS-339), or the gate would agree with itself.

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

const NOW = new Date("2026-11-21T12:00:00Z");

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => NOW });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const [other] = await db.insert(companies).values({ name: "Other Co" }).returning();
  const card = (answer: string, verdict: string, extra: { by?: string; command?: string } = {}) =>
    db.insert(decisions).values({
      companyId: company.id,
      kind: "permission",
      question: "Clean up",
      status: "answered",
      answer,
      recommendedOption: "Allow once",
      answeredAt: new Date("2026-11-20T10:00:00Z"),
      context: { ...(extra.command ? { explain: { title: "x wants to run a command", summary: "Runs it.", command: extra.command } } : {}), judge: { verdict, row: "ok" }, ...(extra.by ? { settled: { by: extra.by } } : {}) },
    });
  return { built, db, req, company, other: other!, card };
}

describe("the judge report route (BOS-3001)", () => {
  it("answers 401 without the owner's session", async () => {
    const c = await setup();
    const r = await c.built.app.inject({ method: "GET", url: `/api/companies/${c.company.id}/judge-report` });
    expect(r.statusCode).toBe(401);
  });

  it("returns the tally and the CLI's text, and never counts a card the judge settled itself", async () => {
    const c = await setup();
    await c.card("Allow once", "allow", { by: "judge" });
    await c.card("Allow once", "allow");
    await c.card("Deny", "allow", { command: "git push origin HEAD:main" });
    const r = await c.req("GET", `/api/companies/${c.company.id}/judge-report`);
    expect(r.statusCode).toBe(200);
    const body = r.json() as { report: { judged: number; settledByJudge: number; compared: number; falseAllows: { total: number; band: { A: number } } }; text: string };
    expect(body.report.settledByJudge).toBe(1);
    expect(body.report.judged).toBe(2);
    expect(body.report.compared).toBe(2);
    expect(body.report.falseAllows.total).toBe(1);
    expect(body.report.falseAllows.band.A).toBe(1);
    expect(body.text).toContain("not counted: 1");
  });

  it("is scoped to the company in the path and 404s for one that doesn't exist", async () => {
    const c = await setup();
    await c.card("Allow once", "allow");
    const other = await c.req("GET", `/api/companies/${c.other.id}/judge-report`);
    expect(other.statusCode).toBe(200);
    expect((other.json() as { report: { judged: number } }).report.judged).toBe(0);
    const missing = await c.req("GET", "/api/companies/00000000-0000-4000-8000-000000000000/judge-report");
    expect(missing.statusCode).toBe(404);
  });

  it("takes a day window, and refuses a range that ends before it starts", async () => {
    const c = await setup();
    await c.card("Allow once", "allow");
    // A card answered outside the window is left out: --from/--to work like the CLI's.
    const outside = await c.req("GET", `/api/companies/${c.company.id}/judge-report?from=2026-10-01T00:00:00Z&to=2026-10-31T00:00:00Z`);
    expect((outside.json() as { report: { judged: number } }).report.judged).toBe(0);
    const bad = await c.req("GET", `/api/companies/${c.company.id}/judge-report?from=2026-11-20T00:00:00Z&to=2026-11-01T00:00:00Z`);
    expect(bad.statusCode).toBe(400);
    // A future `from` with no `to` ends after now, so it is the same bad range: computed before it is compared.
    const loneFuture = await c.req("GET", `/api/companies/${c.company.id}/judge-report?from=2026-12-01T00:00:00Z`);
    expect(loneFuture.statusCode).toBe(400);
  });
});
