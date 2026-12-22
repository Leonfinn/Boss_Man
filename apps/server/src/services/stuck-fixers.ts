/**
 * Who fixes a stuck-work fault (DR-085). Kept apart from stuck-ledger.ts so the rule files (stuck-line-rules.ts) can name a fixer
 * without importing the ledger, which imports them.
 */
import type { Db } from "../db/client.js";
import { currentAgents } from "./agents.js";

/**
 * BOS-2609: the company's infrastructure engineer (the agent hired from the senior-infra template, not retired or paused),
 * or null. self-deploy.ts diagnoser() falls back to the CEO from here; the update-wait rule leaves null to the ladder.
 */
export async function infraEngineer(db: Db, companyId: string): Promise<{ id: string; name: string } | null> {
  const infra = (await currentAgents(db, companyId))
    .filter((a) => a.template === "senior-infra" && !a.paused)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
  return infra ? { id: infra.id, name: infra.name } : null;
}
