/**
 * Who fixes a stuck-work fault (DR-085). Kept apart from stuck-ledger.ts so the rule files (stuck-line-rules.ts) can name a fixer
 * without importing the ledger, which imports them.
 */
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents } from "../db/schema.js";

/**
 * BOS-2609: the company's infrastructure engineer (the agent hired from the senior-infra template, not retired or paused),
 * or null. self-deploy.ts diagnoser() falls back to the CEO from here; the update-wait rule leaves null to the ladder.
 */
export async function infraEngineer(db: Db, companyId: string): Promise<{ id: string; name: string } | null> {
  const [infra] = await db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.template, "senior-infra"), isNull(agents.retiredAt), eq(agents.paused, false)))
    .orderBy(agents.createdAt)
    .limit(1);
  return infra ?? null;
}
