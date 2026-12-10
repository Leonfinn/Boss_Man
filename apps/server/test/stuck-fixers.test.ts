// BOS-3907: stuck-fixers.ts on its own (BOS-2609). The company's infrastructure engineer is the agent hired from the
// senior-infra template, not retired or paused; there is none when no such agent exists.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { agents, companies } from "../src/db/schema.js";
import { infraEngineer } from "../src/services/stuck-fixers.js";

async function setup() {
  const { db, close } = await openPglite();
  const [company] = await db.insert(companies).values({ name: "App Co" }).returning();
  const companyId = company!.id;
  const agent = async (name: string, set: Partial<typeof agents.$inferInsert> = {}) => {
    const [a] = await db.insert(agents).values({ companyId, name, role: "worker", agentKind: "claude", ...set }).returning();
    return a!;
  };
  return { db, close, companyId, agent };
}

let ctx: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.close();
});

describe("infraEngineer", () => {
  it("finds the active senior-infra agent for the company", async () => {
    await ctx.agent("Random Dev", { template: "senior-dev" });
    const infra = await ctx.agent("Infra", { template: "senior-infra" });
    expect(await infraEngineer(ctx.db, ctx.companyId)).toEqual({ id: infra.id, name: "Infra" });
  });

  it("is null when the company has no senior-infra agent", async () => {
    await ctx.agent("Random Dev", { template: "senior-dev" });
    expect(await infraEngineer(ctx.db, ctx.companyId)).toBeNull();
  });

  it("skips a retired or paused senior-infra agent", async () => {
    await ctx.agent("Retired infra", { template: "senior-infra", retiredAt: new Date("2026-12-01T00:00:00Z") });
    await ctx.agent("Paused infra", { template: "senior-infra", paused: true });
    expect(await infraEngineer(ctx.db, ctx.companyId)).toBeNull();
  });

  it("does not return another company's infrastructure engineer", async () => {
    await ctx.agent("Mine", { template: "senior-dev" });
    const [other] = await ctx.db.insert(companies).values({ name: "Other Co" }).returning();
    await ctx.db.insert(agents).values({ companyId: other!.id, name: "Their infra", role: "worker", agentKind: "claude", template: "senior-infra" });
    expect(await infraEngineer(ctx.db, ctx.companyId)).toBeNull();
  });
});
