// Where the owner's subscription shares are kept (DR-099, BOS-4675). The rule that uses them is shareLending in the shared package.
import { asc, eq, inArray } from "drizzle-orm";
import { shareTotalProblem } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, fundingShares, fundingSources } from "../db/schema.js";

export interface FundingSharesView {
  /** Companies may borrow what others don't use; false is "Keep it until the reset". */
  lending: boolean;
  total: number;
  shares: Array<{ companyId: string; name: string; percent: number }>;
  /** Every other company: they use what the shares leave, between them. */
  noShare: Array<{ companyId: string; name: string }>;
}

/** Null when there is no such funding source. */
export async function readFundingShares(db: Db, fundingSourceId: string): Promise<FundingSharesView | null> {
  const [source] = await db.select({ lending: fundingSources.lendShares }).from(fundingSources).where(eq(fundingSources.id, fundingSourceId));
  if (!source) return null;
  const saved = await db.select().from(fundingShares).where(eq(fundingShares.fundingSourceId, fundingSourceId));
  const percents = new Map(saved.map((s) => [s.companyId, s.percent]));
  const all = await db.select({ companyId: companies.id, name: companies.name }).from(companies).orderBy(asc(companies.name), asc(companies.id));
  const shares = all.filter((c) => percents.has(c.companyId)).map((c) => ({ ...c, percent: percents.get(c.companyId)! }));
  return { lending: source.lending, total: shares.reduce((sum, s) => sum + s.percent, 0), shares, noShare: all.filter((c) => !percents.has(c.companyId)) };
}

export interface FundingSharesInput {
  /** The whole list: a company left out has no share. */
  shares: Array<{ companyId: string; percent: number }>;
  /** Left as saved when not given. */
  lending?: boolean;
}

/** Replaces a subscription's shares. Answers what stops the save, or null once saved. */
export async function saveFundingShares(db: Db, fundingSourceId: string, input: FundingSharesInput): Promise<"not_found" | { problem: string } | null> {
  const ids = input.shares.map((s) => s.companyId);
  if (new Set(ids).size < ids.length) return { problem: "A company is in the list twice. Give each company one share." };
  const over = shareTotalProblem(input.shares.map((s) => s.percent));
  if (over) return { problem: over };
  return db.transaction(async (tx) => {
    // Two saves at once take turns on the source's row, so the lists never mix and the total can't pass 100.
    const [source] = await tx.select({ kind: fundingSources.kind }).from(fundingSources).where(eq(fundingSources.id, fundingSourceId)).for("no key update");
    if (!source) return "not_found";
    // An empty list is always taken: shares saved before a plan changed kind can still be cleared.
    if (ids.length && source.kind !== "subscription") return { problem: "Only a subscription can be shared between companies: it is the one with a weekly allowance." };
    // Held until the save is done, so a company deleted meanwhile is refused here instead of failing the insert.
    const found = ids.length ? await tx.select({ id: companies.id }).from(companies).where(inArray(companies.id, ids)).orderBy(asc(companies.id)).for("key share") : [];
    if (found.length < ids.length) return { problem: "One of these companies no longer exists. Reload the page and try again." };
    if (input.lending !== undefined) await tx.update(fundingSources).set({ lendShares: input.lending }).where(eq(fundingSources.id, fundingSourceId));
    await tx.delete(fundingShares).where(eq(fundingShares.fundingSourceId, fundingSourceId));
    if (ids.length) await tx.insert(fundingShares).values(input.shares.map((s) => ({ fundingSourceId, companyId: s.companyId, percent: s.percent })));
    return null;
  });
}
