import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions } from "../src/db/schema.js";

// BOS-3825: the CEO can take back its own unanswered proposal card (model change, instructions, rename, team plan).
// Every row fails on main, where withdrawCard allows an owner-only card only when it is stale.

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  return { ...built, db, close, company, ceo, worker };
}
type C = Awaited<ReturnType<typeof setup>>;

// The shapes the live server records for each proposal (agents.ts): an owner-tier approval raised by the CEO.
const model = { provider: "claude", model: "claude-sonnet-5-5" };
const contexts = (c: C, by: string): Record<string, Record<string, unknown>> => ({
  model_change: { type: "model_change", agentId: c.worker.id, before: model, proposed: { ...model, model: "claude-opus-5-5" }, byAgentId: by },
  instructions: { type: "instructions", agentId: c.worker.id, instructions: "Be brief.", byAgentId: by },
  rename: { type: "rename", agentId: c.worker.id, newName: "Rex", before: "Engineer", byAgentId: by },
  team_plan: { type: "team_plan", projectId: null, covered: "web", hires: [], byAgentId: by },
});
const card = async (c: C, context: Record<string, unknown>, raisedBy: string | null = c.ceo.id) =>
  (
    await c.db
      .insert(decisions)
      .values({ companyId: c.company.id, kind: "approval", question: `The CEO proposes a ${String(context.type)}`, options: ["Approve", "Reject"], recommendedOption: "Approve", tier: "owner", raisedByAgentId: raisedBy, context })
      .returning()
  )[0]!;
const row = async (c: C, id: string) => (await c.db.select().from(decisions).where(eq(decisions.id, id)))[0]!;
const note = "I proposed this by mistake and nobody has answered it, so I am taking it back.";
const withdraw = (c: C, id: string, agentId = c.ceo.id) => c.decisions.withdrawCard({ id, companyId: c.company.id, agentId, note, replacement: { replacedBy: "none" } });

describe("the CEO withdraws its own unanswered proposal (BOS-3825)", () => {
  for (const type of ["model_change", "instructions", "rename", "team_plan"]) {
    it(`${type}: withdrawn, and the note is in the owner's audit list`, async () => {
      const c = (ctx = await setup());
      const d = await card(c, contexts(c, c.ceo.id)[type]!);
      expect(await withdraw(c, d.id)).toMatchObject({ id: d.id });
      expect((await row(c, d.id)).status).toBe("withdrawn");
      const list = await c.decisions.recentlyAdvised();
      const entry = (list as Array<{ id: string; withdrawn?: { note: string } }>).find((e) => e.id === d.id);
      expect(entry?.withdrawn?.note).toContain("taking it back");
    });
  }

  it("a proposal another agent raised stays the owner's", async () => {
    const c = (ctx = await setup());
    for (const type of ["model_change", "instructions", "rename", "team_plan"]) {
      const d = await card(c, contexts(c, c.worker.id)[type]!, c.worker.id);
      await expect(withdraw(c, d.id)).rejects.toThrow(/owner's own choice/);
      expect((await row(c, d.id)).status).toBe("open");
    }
  });

  it("deploys, sign-offs, permissions and other owner-only cards stay refused even if the CEO is named", async () => {
    const c = (ctx = await setup());
    const others: Array<Record<string, unknown>> = [
      { type: "deploy", byAgentId: c.ceo.id },
      { type: "risk_review", byAgentId: c.ceo.id },
      { type: "hire", byAgentId: c.ceo.id },
      { type: "standing_rules", text: "x", byAgentId: c.ceo.id },
      { type: "permission", runnerId: randomUUID(), runId: randomUUID(), requestId: randomUUID(), byAgentId: c.ceo.id },
    ];
    for (const context of others) {
      const d = await card(c, context);
      await expect(withdraw(c, d.id)).rejects.toThrow();
      expect((await row(c, d.id)).status).toBe("open");
    }
  });

  it("an answered proposal is not withdrawn", async () => {
    const c = (ctx = await setup());
    const d = await card(c, contexts(c, c.ceo.id).rename!);
    await c.db.update(decisions).set({ status: "answered", answer: "Reject" }).where(eq(decisions.id, d.id));
    expect(await withdraw(c, d.id)).toBeNull();
    expect((await row(c, d.id)).status).toBe("answered");
  });

  it("only the CEO withdraws", async () => {
    const c = (ctx = await setup());
    const d = await card(c, contexts(c, c.ceo.id).rename!);
    await expect(withdraw(c, d.id, c.worker.id)).rejects.toThrow(/Only the CEO/);
    expect((await row(c, d.id)).status).toBe("open");
  });
});
