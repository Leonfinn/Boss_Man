// BOS-4727 (DR-099): agents with no account chosen run on their company's own Claude login, and shares only count and hold
// work booked to an account. agentsOutsideShares names them for the Funding card. linkSameLoginAgents puts them on the plan
// where the company's login is proven to be that plan's own. Anything short of proof links nothing and holds nothing.
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { HARNESS_LOGINS, sourceServesModel } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agentChanges, agents, companies, fundingShares, fundingSources, runs, secretGrantAgents, secretGrants } from "../db/schema.js";
import { currentAgents } from "./agents.js";
import { usableFundingSources } from "./company-funding.js";
import { sharesHoldOn } from "./share-holds.js";

type Source = typeof fundingSources.$inferSelect;

const HARNESS = "claude";
const TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";
/** Names that can make Claude Code pay from somewhere other than the company's setup-token. */
const OTHER_LOGINS: ReadonlySet<string> = new Set([
  ...HARNESS_LOGINS[HARNESS]!.filter((n) => n !== TOKEN_ENV),
  ...["ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"],
]);
/** Whether a change to the grant with this name can change what linkSameLoginAgents finds. */
export const isClaudeLoginName = (envName: string): boolean => envName === TOKEN_ENV || OTHER_LOGINS.has(envName);

/** The history field of a link Boss Man made itself; the owner's own choice is "funding". */
export const FUNDING_LINKED = "funding_linked";

export interface OutsideCompany {
  companyId: string;
  name: string;
  /** The plan is in this company's "Paid from" list, so it can be chosen on an agent now. */
  canChoose: boolean;
  agents: Array<{ id: string; name: string }>;
}

const withNoAccount = () => and(currentAgents(), eq(agents.agentKind, HARNESS), isNull(agents.fundingSourceId));

/** The current agents a plan's shares don't cover because no account is chosen for them, by company. Empty when shares aren't in use on it. */
export async function agentsOutsideShares(db: Db, source: Source): Promise<OutsideCompany[]> {
  if (!sharesHoldOn(source)) return [];
  const [shared] = await db.select({ id: fundingShares.companyId }).from(fundingShares).where(eq(fundingShares.fundingSourceId, source.id)).limit(1);
  if (!shared) return [];
  const rows = await db
    .select({ id: agents.id, name: agents.name, model: agents.model, companyId: agents.companyId, company: companies.name })
    .from(agents)
    .innerJoin(companies, eq(companies.id, agents.companyId))
    .where(withNoAccount())
    .orderBy(companies.name, companies.id, agents.name, agents.id);
  const out: OutsideCompany[] = [];
  for (const a of rows) {
    if (!sourceServesModel(HARNESS, source, a.model ?? "")) continue;
    let co = out.at(-1);
    if (co?.companyId !== a.companyId) {
      co = { companyId: a.companyId, name: a.company, canChoose: (await usableFundingSources(db, a.companyId, [source])).length > 0, agents: [] };
      out.push(co);
    }
    co.agents.push({ id: a.id, name: a.name });
  }
  return out;
}

/**
 * Chooses a shared plan for each agent with no account whose company login is proven to be that plan's own login, so the
 * work it already does there is counted and held. The account that pays, the model, the program and the thinking level all
 * stay as they were. An agent is linked only when every check below passes; the rest are left for agentsOutsideShares to name.
 * Safe to run at any time and as often as wanted. Never throws, and never logs or returns a login. Returns how many it linked.
 */
export async function linkSameLoginAgents(db: Db, deps: { reveal: (secretId: string) => Promise<string | null>; log?: (message: string) => void }): Promise<number> {
  const log = deps.log ?? ((m: string) => console.warn(m));
  try {
    const shared = new Set((await db.selectDistinct({ id: fundingShares.fundingSourceId }).from(fundingShares)).map((s) => s.id));
    if (!shared.size) return 0;
    const candidates = await db.select().from(agents).where(withNoAccount());
    if (!candidates.length) return 0;
    const sources = await db.select().from(fundingSources);
    // Every Claude plan with a stored login counts towards "exactly one matches", shared or not.
    const plans = sources.filter((s) => sharesHoldOn(s) && s.secretId);
    const ranked = sources.filter((s) => sharesHoldOn(s) && s.fallbackRank != null);
    if (!plans.some((p) => shared.has(p.id))) return 0;

    const companyIds = [...new Set(candidates.map((a) => a.companyId))];
    const grants = (await db.select().from(secretGrants).where(inArray(secretGrants.companyId, companyIds))).filter((g) => isClaudeLoginName(g.envName));
    const limits = grants.length ? await db.select().from(secretGrantAgents).where(inArray(secretGrantAgents.grantId, grants.map((g) => g.id))) : [];
    /** A grant limited to nobody in particular reaches every agent. */
    const reaches = (grantId: string, agentId: string) => {
      const only = limits.filter((l) => l.grantId === grantId);
      return !only.length || only.some((l) => l.agentId === agentId);
    };

    // shortcut: local to one call, gone when it returns, so a login is never kept in memory
    const logins = new Map<string, string | null>();
    const login = async (secretId: string) => {
      if (!logins.has(secretId)) logins.set(secretId, await deps.reveal(secretId));
      return logins.get(secretId) ?? null;
    };

    let linked = 0;
    for (const a of candidates) {
      const mine = grants.filter((g) => g.companyId === a.companyId && reaches(g.id, a.id));
      const own = mine.find((g) => g.envName === TOKEN_ENV && !g.deployTargetId);
      if (!own || mine.some((g) => OTHER_LOGINS.has(g.envName))) continue;
      const value = await login(own.secretId);
      if (!value) continue;
      const same: Source[] = [];
      for (const p of plans) if (p.secretId === own.secretId || (await login(p.secretId!)) === value) same.push(p);
      const plan = same.length === 1 ? same[0]! : null;
      if (!plan || !shared.has(plan.id) || !sourceServesModel(HARNESS, plan, a.model ?? "")) continue;
      // Work on a ranked plan can move to the next ranked plan; with no other one in the list it always stays on this login.
      if (plan.fallbackRank != null && ranked.length > 1) continue;
      if (!(await usableFundingSources(db, a.companyId, [plan])).length) continue;
      // The owner cleared the account, or undid a link: that is their choice, so it is never made again.
      const [last] = await db.select({ after: agentChanges.after }).from(agentChanges).where(and(eq(agentChanges.agentId, a.id), inArray(agentChanges.field, ["funding", FUNDING_LINKED]))).orderBy(desc(agentChanges.createdAt)).limit(1);
      if (last && last.after === null) continue;
      // A new company's CEO that has never run is still being set up: its account is the owner's to choose there.
      if (a.role === "ceo" && !(await db.select({ id: runs.id }).from(runs).where(eq(runs.agentId, a.id)).limit(1)).length) continue;
      linked += await db.transaction(async (tx) => {
        // Checked again as it is written, so a choice made meanwhile stands.
        const done = await tx.update(agents).set({ fundingSourceId: plan.id }).where(and(eq(agents.id, a.id), withNoAccount(), sql`${agents.model} is not distinct from ${a.model}`)).returning({ id: agents.id });
        if (done.length) await tx.insert(agentChanges).values({ companyId: a.companyId, agentId: a.id, byAgentId: null, field: FUNDING_LINKED, before: null, after: plan.id });
        return done.length;
      });
    }
    if (linked) log(`share link (BOS-4727): chose the shared plan for ${linked} agent${linked === 1 ? "" : "s"} whose company login is that plan's own.`);
    return linked;
  } catch (err) {
    // drizzle's own message holds the whole query; the reason is its cause.
    const why = err instanceof Error && err.cause instanceof Error ? err.cause : err;
    log(`share link (BOS-4727) could not finish; it runs again at the next start: ${why instanceof Error ? why.message : String(why)}`);
    return 0;
  }
}
