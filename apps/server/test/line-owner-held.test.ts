// BOS-3907: line-owner-held.ts on its own (BOS-3247). Whether an owner-signed-off ticket has waited in the merge line past
// SIGNED_OFF_HELD_MS, read straight from the stored merge checks and the sign-off facts (derivedSignoff), with a fixed clock.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { checkJobs, companies, projects, ticketReviews, tickets } from "../src/db/schema.js";
import { ownerSignedOffHeld, SIGNED_OFF_HELD_MS } from "../src/services/line-owner-held.js";

const MIN = 60_000;

async function setup() {
  const { db, close } = await openPglite();
  const now = new Date("2026-12-10T14:00:00Z");
  const [company] = await db.insert(companies).values({ name: "App Co" }).returning();
  const companyId = company!.id;
  const [site] = await db.insert(projects).values({ companyId, name: "Site" }).returning();
  const [other] = await db.insert(projects).values({ companyId, name: "Other" }).returning();
  let n = 0;
  /** A high-risk ticket in review whose newest review is the owner's approval, so derivedSignoff says signed_off. */
  const signedOff = async (projectId: string) => {
    n++;
    const [t] = await db.insert(tickets).values({ companyId, projectId, title: `Signed-off ${n}`, number: n, systemState: "review", risk: "high" }).returning();
    await db.insert(ticketReviews).values({ ticketId: t!.id, reviewer: "the owner", verdict: "approved", createdAt: new Date(now.getTime() - 10 * MIN) });
    return t!;
  };
  /** A high-risk ticket in review that the owner has not signed off (no owner review at all). */
  const notSignedOff = async (projectId: string) => {
    n++;
    const [t] = await db.insert(tickets).values({ companyId, projectId, title: `Unsigned ${n}`, number: n, systemState: "review", risk: "high" }).returning();
    return t!;
  };
  const queuedMerge = async (t: { id: string }, queuedAt: Date, projectId = site!.id) =>
    (
      await db
        .insert(checkJobs)
        .values({ companyId, projectId, ticketId: t.id, kind: "merge", scope: "full", commit: "a".repeat(40), tree: "b".repeat(40), state: "queued", queuedAt })
        .returning()
    )[0]!;
  return { db, close, now, companyId, siteId: site!.id, otherId: other!.id, signedOff, notSignedOff, queuedMerge };
}

let ctx: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.close();
});

describe("ownerSignedOffHeld", () => {
  it("is true once a signed-off ticket has waited the full 2 hours", async () => {
    const t = await ctx.signedOff(ctx.siteId);
    await ctx.queuedMerge(t, new Date(ctx.now.getTime() - SIGNED_OFF_HELD_MS));
    expect(await ownerSignedOffHeld(ctx.db, ctx.companyId, ctx.siteId, ctx.now)).toBe(true);
    expect(await ownerSignedOffHeld(ctx.db, ctx.companyId, null, ctx.now)).toBe(true);
  });

  it("is false a moment under 2 hours", async () => {
    const t = await ctx.signedOff(ctx.siteId);
    await ctx.queuedMerge(t, new Date(ctx.now.getTime() - SIGNED_OFF_HELD_MS + MIN));
    expect(await ownerSignedOffHeld(ctx.db, ctx.companyId, ctx.siteId, ctx.now)).toBe(false);
  });

  it("is false for a long wait that is not signed off", async () => {
    const t = await ctx.notSignedOff(ctx.siteId);
    await ctx.queuedMerge(t, new Date(ctx.now.getTime() - SIGNED_OFF_HELD_MS - MIN));
    expect(await ownerSignedOffHeld(ctx.db, ctx.companyId, ctx.siteId, ctx.now)).toBe(false);
  });

  it("with a projectId only that project's waits count; without one, any of the company's", async () => {
    // The signed-off long wait is in the other project.
    const t = await ctx.signedOff(ctx.otherId);
    await ctx.queuedMerge(t, new Date(ctx.now.getTime() - SIGNED_OFF_HELD_MS - MIN), ctx.otherId);
    expect(await ownerSignedOffHeld(ctx.db, ctx.companyId, ctx.siteId, ctx.now)).toBe(false);
    expect(await ownerSignedOffHeld(ctx.db, ctx.companyId, ctx.otherId, ctx.now)).toBe(true);
    expect(await ownerSignedOffHeld(ctx.db, ctx.companyId, null, ctx.now)).toBe(true);
  });
});
