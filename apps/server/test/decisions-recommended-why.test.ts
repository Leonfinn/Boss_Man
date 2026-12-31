import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions } from "../src/db/schema.js";

// BOS-3849 (ticket A of six from BOS-3847): a decision card keeps a one-line reason (at most 160 characters) beside its
// recommended answer, and a card whose recommended answer is not one of its buttons is still raised but reported.
// These fail on the code before: the column and the `why` input did not exist, and nothing named a card kind.

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  // Everything the server logs, so a test can read what it said about a card.
  const logged: string[] = [];
  const stream = new Writable({ write: (chunk, _enc, cb) => (logged.push(String(chunk)), cb()) });
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", logger: { level: "trace", stream } });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST", url: string, payload: unknown) => built.app.inject({ method, url, headers: { cookie }, payload: payload as object });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const raise = (question: string, extra: Record<string, unknown> = {}) =>
    built.decisions.raise({ companyId: company.id, agentId: worker.id, question, options: ["Yes", "No"], recommended: "Yes", triedFirst: "Looked at both.", ...extra });
  const rowOf = async (id: string) => (await built.decisions.queue({ includeAll: true })).find((r) => r.id === id);
  const said = (needle: string) => logged.filter((l) => l.includes(needle));
  return { ...built, db, close, company, worker, cookie, raise, rowOf, said };
}

describe("a card saves a reason for its recommended answer", () => {
  it("the queue and the card read carry it, word for word", async () => {
    const c = (ctx = await setup());
    const d = await c.raise("Use deSEC for DNS?", { why: "Boss Man's rule: it is the cheaper of the two." });
    expect((await c.rowOf(d.id))!.recommendedWhy).toBe("Boss Man's rule: it is the cheaper of the two.");
    expect((await c.decisions.cardById(d.id, c.company.id))!.recommendedWhy).toBe("Boss Man's rule: it is the cheaper of the two.");
  });

  it("a card saved with no reason has none, and a blank one counts as none", async () => {
    const c = (ctx = await setup());
    const plain = await c.raise("Which colour?");
    const blank = await c.raise("Which font?", { why: "   \n  " });
    expect((await c.rowOf(plain.id))!.recommendedWhy).toBeNull();
    expect((await c.rowOf(blank.id))!.recommendedWhy).toBeNull();
  });

  it("keeps one line of at most 160 characters", async () => {
    const c = (ctx = await setup());
    const d = await c.raise("Which logo?", { why: `${"word ".repeat(60)}\n\nsecond paragraph` });
    const why = (await c.rowOf(d.id))!.recommendedWhy!;
    expect(why.length).toBeLessThanOrEqual(160);
    expect(why).not.toMatch(/\n/);
    expect(why.endsWith("…")).toBe(true);
    const exact = await c.raise("Which icon?", { why: "x".repeat(160) });
    expect((await c.rowOf(exact.id))!.recommendedWhy).toBe("x".repeat(160));
  });
});

describe("a recommended answer that is not one of the buttons", () => {
  it("is still raised and open, and the server names the card kind once", async () => {
    const c = (ctx = await setup());
    const d = await c.raise("Wait for the runner update?", { recommended: "Update the runners now", why: "This reason belongs to a button that does not exist." });
    const row = await c.rowOf(d.id);
    expect(row).toBeTruthy();
    expect(row!.status).toBe("open");
    const lines = c.said("is not one of its 2 buttons");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(d.id);
    expect(lines[0]).toContain("kind question");
    // Reading the queue again does not say it again.
    await c.decisions.queue({ includeAll: true });
    await c.decisions.queue({ includeAll: true });
    expect(c.said("is not one of its 2 buttons")).toHaveLength(1);
  });

  it("a card a system job wrote straight into the table is found by the queue read, with its kind", async () => {
    const c = (ctx = await setup());
    const [row] = await c.db.insert(decisions).values({ companyId: c.company.id, kind: "budget", question: "Raise the cap?", options: ["Raise it", "Leave it"], recommendedOption: "Raise it by half", context: { type: "budget" } }).returning();
    const listed = await c.rowOf(row!.id);
    expect(listed).toBeTruthy();
    const lines = c.said("is not one of its 2 buttons");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("kind budget");
    expect(lines[0]).toContain("type budget");
  });

  it("says nothing about a card whose recommended answer is a button, or a one-button card that names it", async () => {
    const c = (ctx = await setup());
    await c.raise("Which colour?");
    await c.db.insert(decisions).values({ companyId: c.company.id, kind: "question", question: "Disk is nearly full.", options: ["Got it"], recommendedOption: "Got it", context: { type: "alert" } });
    await c.decisions.queue({ includeAll: true });
    expect(c.said("is not one of its")).toHaveLength(0);
  });
});
