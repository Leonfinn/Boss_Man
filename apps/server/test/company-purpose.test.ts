import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { eq, sql } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { companies } from "../src/db/schema.js";

// BOS-3256: a company's purpose is a preset that fills its toggles from the spec's B table. Each toggle can be
// changed on its own and is kept as the owner left it. A company with no purpose reads "not set" and keeps
// today's behaviour for every toggle, so an existing company is never changed by this shipping.

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const company = async (name: string) => ((await req("POST", "/api/companies", { name })).json() as { company: { id: string } }).company;
  const read = async (id: string) => (await db.select({ purpose: companies.purpose, toggles: companies.purposeToggles }).from(companies).where(eq(companies.id, id)))[0]!;
  const checklist = async (id: string) => (await req("GET", `/api/companies/${id}/setup-checklist`)).json() as Array<{ id: string }>;
  return { ...built, db, close, req, company, read, checklist };
}

describe("company purpose (BOS-3256)", () => {
  it("starts not set, with no toggles, and the setup checklist keeps today's code steps", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Fresh Co");
    expect((await c.read(co.id)).purpose).toBeNull();
    // No purpose, no repo: today's answer is the no-code path (BOS-2813), so no git or checks step.
    const ids = (await c.checklist(co.id)).map((i) => i.id);
    expect(ids).not.toContain("git");
    expect(ids).not.toContain("checks");
  });

  it("picking Code stores it and fills every toggle from the preset table", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Code Co");
    expect((await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" })).statusCode).toBe(200);
    const row = await c.read(co.id);
    expect(row.purpose).toBe("code");
    expect(row.toggles).toMatchObject({ setupCodeSteps: true, codeRules: true, codeLessonSkills: true, hireRolesFirst: ["Senior Developer", "QA", "Security Reviewer", "Release Manager"] });
    // Code turns on the setup guide's git and checks steps even with no repo yet.
    const ids = (await c.checklist(co.id)).map((i) => i.id);
    expect(ids).toContain("git");
    expect(ids).toContain("checks");
  });

  it("BOS-3941: the company list carries the live merge train switch, so Purpose and toggles shows what is really on", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Train Co");
    const train = async () => ((await c.req("GET", "/api/companies")).json() as Array<{ id: string; mergeTrainOn: boolean | null }>).find((x) => x.id === co.id)!.mergeTrainOn;
    expect(await train()).toBe(false);
    expect((await c.req("PUT", "/api/settings/check-queue", { mode: "server", slots: 1, train: true })).statusCode).toBe(200);
    // The company has no purpose and nothing stored for the train: the live switch is still what the page reads.
    expect(await train()).toBe(true);
  });

  it("BOS-3941: picking a purpose keeps the stored merge train flag at what is really on, never the preset's Off", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Train Code Co");
    await c.req("PUT", "/api/settings/check-queue", { mode: "server", slots: 1, train: true });
    expect((await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" })).statusCode).toBe(200);
    // The Code preset says mergeTrain Off; the old code stored that over a company whose merge line runs a train.
    expect((await c.read(co.id)).toggles).toMatchObject({ mergeTrain: true, codeRules: true });
  });

  it("picking Documents leaves the code steps out and leads the hire form with Writer and Researcher", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Docs Co");
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "documents" });
    const ids = (await c.checklist(co.id)).map((i) => i.id);
    expect(ids).not.toContain("git");
    expect(ids).not.toContain("checks");
    expect((await c.read(co.id)).toggles).toMatchObject({ setupCodeSteps: false, hireRolesFirst: ["Writer", "Researcher"], documentsCloseWithoutRepo: true });
  });

  it("changes one toggle on its own and keeps the rest as the purpose left them", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Toggle Co");
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    // The owner turns the setup code steps off by hand; the other code toggles stay on.
    expect((await c.req("PATCH", `/api/companies/${co.id}`, { purposeToggles: { setupCodeSteps: false } })).statusCode).toBe(200);
    expect((await c.read(co.id)).toggles).toMatchObject({ setupCodeSteps: false, codeRules: true });
    expect((await c.checklist(co.id)).map((i) => i.id)).not.toContain("git");
  });

  it("picking another purpose replaces the toggle list with that purpose's preset", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Switch Co");
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "media" });
    expect((await c.read(co.id)).toggles).toMatchObject({ setupCodeSteps: false, codeRules: false, hireRolesFirst: ["Designer", "Writer"] });
  });

  it("BOS-5137: leaves legacy stored toggles alone and ignores them when changing another toggle", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Legacy Co");
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    const row = (await c.read(co.id)).toggles as unknown as Record<string, unknown>;
    await c.db.execute(sql`UPDATE companies SET purpose_toggles = purpose_toggles || '{"decisionRecords": true, "infraReviewOffered": true}'::jsonb WHERE id = ${co.id}`);
    expect((await c.req("PATCH", `/api/companies/${co.id}`, { purposeToggles: { setupCodeSteps: false } })).statusCode).toBe(200);
    const after = (await c.read(co.id)).toggles as unknown as Record<string, unknown>;
    expect(after).toMatchObject({ ...row, setupCodeSteps: false, decisionRecords: true, infraReviewOffered: true });
  });

  it("refuses a purpose that is not one of the four", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Bad Co");
    expect((await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "marketing" })).statusCode).toBe(400);
  });

  it("adds the columns with existing companies left not set, so nothing changes for them", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Old Co");
    // Drop what the migration adds, so the committed SQL has to put it back, then read an existing row.
    await c.db.execute(sql.raw(`ALTER TABLE "companies" DROP COLUMN "purpose"`));
    await c.db.execute(sql.raw(`ALTER TABLE "companies" DROP COLUMN "purpose_toggles"`));
    const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../drizzle/0220_company_purpose.sql");
    for (const stmt of readFileSync(dir, "utf8").split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean)) await c.db.execute(sql.raw(stmt));
    const [row] = await c.db.select({ purpose: companies.purpose, toggles: companies.purposeToggles }).from(companies).where(eq(companies.id, co.id));
    expect(row).toEqual({ purpose: null, toggles: null });
  });
});
