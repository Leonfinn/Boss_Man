// BOS-3586 review: which funding sources a company can actually use, and the automatic subscription pick from them.
// Kept outside funding.ts so a change to the pick does not read as a change to the Funding figures cards.
import { and, eq, inArray, isNull } from "drizzle-orm";
import { accountLoginEnvs, fittingSubscriptionFor, harnessReadsAccount } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { fundingSources, secretGrants } from "../db/schema.js";

type FundingRow = typeof fundingSources.$inferSelect;
type LoginGrant = { secretId: string; envName: string; deployTargetId?: string | null };

/**
 * BOS-3586 review: the funding sources a company can actually use. Funding sources belong to the install, but a run
 * gets its company's own granted credentials (secrets.resolveCompanyEnv, and the setup wizard's "Connected" check
 * reads the same grants), so an account whose secret is granted to another company is not this company's to pay from.
 * A source with no stored secret (a plan signed in on the runner), a source whose secret is granted to this company
 * (a company-wide grant, not a deploy-only one), and the owner's ranked Claude subscriptions (the run token choice
 * swaps those in for every company) are usable. `rows` may be passed when the caller already read them.
 */
export async function usableFundingSources(db: Db, companyId: string, rows?: readonly FundingRow[]): Promise<FundingRow[]> {
  const all = rows ? [...rows] : await db.select().from(fundingSources);
  const secretIds = [...new Set(all.map((s) => s.secretId).filter((x): x is string => !!x))];
  if (!secretIds.length) return all;
  const granted = new Set(
    (
      await db
        .select({ secretId: secretGrants.secretId })
        .from(secretGrants)
        .where(and(eq(secretGrants.companyId, companyId), isNull(secretGrants.deployTargetId), inArray(secretGrants.secretId, secretIds)))
    ).map((g) => g.secretId),
  );
  return all.filter((s) => !s.secretId || granted.has(s.secretId) || (s.kind === "subscription" && s.provider === "anthropic" && s.fallbackRank != null));
}

/**
 * BOS-3586 review: the one automatic pick of a subscription for a company. Keep only the accounts that company can
 * use (`usableFundingSources`), then pick the same way every automatic link does (`fittingSubscriptionFor`): a
 * subscription that can run the harness and model, never a pay-as-you-go account the owner didn't choose.
 */
export async function fittingSubscriptionForCompany(db: Db, companyId: string, harness: string, model = "", rows?: readonly FundingRow[]): Promise<FundingRow | null> {
  return fittingSubscriptionFor(harness, await usableFundingSources(db, companyId, rows), model);
}

/**
 * BOS-4861: a company's usable funding sources, each with the login env names the account really gives this company
 * (`loginEnvs`), so the picker and connect step choose a program by the login the account has.
 */
export async function companyFundingSources(db: Db, companyId: string, rows?: readonly FundingRow[]): Promise<Array<FundingRow & { loginEnvs: string[] }>> {
  const usable = await usableFundingSources(db, companyId, rows);
  const grants = await db
    .select({ secretId: secretGrants.secretId, envName: secretGrants.envName, deployTargetId: secretGrants.deployTargetId })
    .from(secretGrants)
    .where(eq(secretGrants.companyId, companyId));
  return usable.map((s) => ({ ...s, loginEnvs: accountLoginEnvs(s, grants) }));
}

/**
 * BOS-4861: the single funding source a new company's CEO is linked to automatically, or null. It uses the same
 * login rule as the wizard's picker: the source is linked only when the CEO's program reads the account's real
 * login, else the provider and kind decide (a new company has no grants yet, so that fallback applies).
 */
export function singleSourceLink(usable: readonly FundingRow[], grants: readonly LoginGrant[], agentKind: string): string | null {
  if (usable.length !== 1) return null;
  const source = usable[0]!;
  return harnessReadsAccount(source.provider, source.kind, agentKind, accountLoginEnvs(source, grants)) ? source.id : null;
}
