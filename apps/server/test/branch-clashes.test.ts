// BOS-4470: the trial merge's clash records (branch_clashes) and their size ceiling. One open row per clashing pair however
// often the pair is tried; a clean try or a merge clears it; rows cleared over 90 days ago are pruned daily; and over the
// 10 MB ceiling the CEO gets one card, not one per day.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { branchClashes, companies, projects, tickets } from "../src/db/schema.js";
import { BRANCH_CLASHES_CEILING_BYTES, clearClashesOf, openClashFile, pruneBranchClashes, recordClashes } from "../src/services/branch-clashes.js";

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
let held: { id: string; companyId: string; projectId: string };
let otherId: string;
let thirdId: string;

beforeEach(async () => {
  ({ db, close } = await openPglite());
  const [co] = await db.insert(companies).values({ name: "App Co" }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Customer app" }).returning();
  const mk = async (title: string) => (await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title }).returning())[0]!;
  const b = await mk("Held");
  held = { id: b.id, companyId: co!.id, projectId: p!.id };
  otherId = (await mk("Ahead")).id;
  thirdId = (await mk("Also ahead")).id;
});
afterEach(async () => {
  await close();
});

const rows = () => db.select().from(branchClashes);
const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);

describe("clash records (BOS-4470)", () => {
  it("one row per clashing pair across 50 repeat tests", async () => {
    for (let i = 0; i < 50; i++) await recordClashes(db, held, { clashes: [{ ticketId: otherId, files: ["apps/server/src/app.ts"] }], clean: [] }, at(50 - i));
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ ticketId: held.id, otherTicketId: otherId, files: ["apps/server/src/app.ts"], clearedAt: null });
    expect(await openClashFile(db, held.id, [thirdId, otherId])).toEqual({ otherId, file: "apps/server/src/app.ts" });
  });

  it("a pair that still clashes, but in another file now, keeps its one row and names the new file", async () => {
    await recordClashes(db, held, { clashes: [{ ticketId: otherId, files: ["a.ts"] }], clean: [] }, at(2));
    await recordClashes(db, held, { clashes: [{ ticketId: otherId, files: ["b.ts"] }], clean: [] }, at(1));
    expect((await rows()).map((r) => [r.files, r.clearedAt])).toEqual([[["b.ts"], null]]);
    expect(await openClashFile(db, held.id, [otherId])).toEqual({ otherId, file: "b.ts" });
  });

  it("a clean test clears the pair's open row; a later clash opens a new one", async () => {
    await recordClashes(db, held, { clashes: [{ ticketId: otherId, files: ["a.ts"] }], clean: [] }, at(3));
    await recordClashes(db, held, { clashes: [], clean: [otherId] }, at(2));
    expect((await rows()).map((r) => !!r.clearedAt)).toEqual([true]);
    await recordClashes(db, held, { clashes: [{ ticketId: otherId, files: ["a.ts"] }], clean: [] }, at(1));
    expect((await rows()).filter((r) => !r.clearedAt)).toHaveLength(1);
  });

  it("a merge of either ticket clears every open row it is part of", async () => {
    await recordClashes(db, held, { clashes: [{ ticketId: otherId, files: ["a.ts"] }, { ticketId: thirdId, files: ["b.ts"] }], clean: [] }, at(2));
    expect(await clearClashesOf(db, otherId)).toBe(1);
    expect((await rows()).filter((r) => !r.clearedAt).map((r) => r.otherTicketId)).toEqual([thirdId]);
    expect(await clearClashesOf(db, held.id)).toBe(1);
    expect((await rows()).filter((r) => !r.clearedAt)).toEqual([]);
  });

  it("keeps at most 20 paths of 240 characters per row, and never file contents", async () => {
    const files = Array.from({ length: 30 }, (_, i) => `${"d/".repeat(150)}f${i}.ts`);
    await recordClashes(db, held, { clashes: [{ ticketId: otherId, files }], clean: [] }, at(1));
    const [r] = await rows();
    expect(r!.files).toHaveLength(20);
    for (const f of r!.files) expect(f.length).toBeLessThanOrEqual(240);
  });

  it("the daily prune deletes rows cleared over 90 days ago and keeps open and recent ones", async () => {
    const now = new Date();
    const day = 86_400_000;
    const base = { companyId: held.companyId, projectId: held.projectId, ticketId: held.id };
    await db.insert(branchClashes).values([
      { ...base, otherTicketId: otherId, files: ["old.ts"], foundAt: new Date(now.getTime() - 120 * day), clearedAt: new Date(now.getTime() - 91 * day) },
      { ...base, otherTicketId: otherId, files: ["recent.ts"], foundAt: new Date(now.getTime() - 30 * day), clearedAt: new Date(now.getTime() - 10 * day) },
      { ...base, otherTicketId: thirdId, files: ["open.ts"], foundAt: new Date(now.getTime() - 200 * day) },
    ]);
    const r = await pruneBranchClashes(db, { now, tableBytes: async () => 1024 });
    expect(r).toMatchObject({ deleted: 1, alerted: false });
    expect((await rows()).map((x) => x.files[0]).sort()).toEqual(["open.ts", "recent.ts"]);
  });

  it("over the 10 MB ceiling the CEO gets one card, and no second while it is open", async () => {
    const raised: Array<{ kind: string; question: string }> = [];
    const alert = async (input: { kind: string; question: string; companyId: string }) => {
      raised.push(input);
      // The ladder records the card; the second pass must see it open.
      const { decisions } = await import("../src/db/schema.js");
      await db.insert(decisions).values({ companyId: input.companyId, kind: "question", question: input.question, recommendedOption: "Open a ticket", tier: "ceo", status: "open", context: { ladder: { kind: input.kind } } } as never);
      return { id: "card" };
    };
    const over = async () => BRANCH_CLASHES_CEILING_BYTES + 1;
    expect((await pruneBranchClashes(db, { tableBytes: over, alert: alert as never })).alerted).toBe(true);
    expect((await pruneBranchClashes(db, { tableBytes: over, alert: alert as never })).alerted).toBe(false);
    expect(raised).toHaveLength(1);
    expect(raised[0]!.kind).toBe("branch_clashes_table_size");
    expect(raised[0]!.question).toContain("above their 10 MB ceiling");
    // Under the ceiling: nothing.
    expect((await pruneBranchClashes(db, { tableBytes: async () => 1024, alert: alert as never })).alerted).toBe(false);
  });

  it("measures the real table with pg_total_relation_size", async () => {
    await recordClashes(db, held, { clashes: [{ ticketId: otherId, files: ["a.ts"] }], clean: [] }, at(1));
    const r = await pruneBranchClashes(db);
    expect(r.bytes).toBeGreaterThan(0);
    expect((await db.select().from(branchClashes).where(eq(branchClashes.ticketId, held.id))).length).toBe(1);
  });
});
