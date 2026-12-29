// BOS-4466: who marked a ticket urgent, as fixing a live fault or as fixing the merge check, for the work-in-hand limit's kept places.
// Only the owner's mark and the CEO's mark may take a kept place (`hasKeptMark` in agent-wip.ts reads `tickets.kept_mark_by`). An
// agent's own mark, a manager's mark and a reviewer's mark do not. The columns are written here and nowhere else, by the
// owner's routes (`{ owner: true }`) and by the CEO's tools (`{ agentId }` of a CEO). A write of the mark that does not stamp
// `kept_mark_at` loses the kept mark in the database itself (trigger `tickets_first_start`), so a writer that forgets this
// helper fails closed: the ticket just waits in line like any other.
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, tickets } from "../db/schema.js";

export type KeptMarkBy = "owner" | "ceo" | "system";

/**
 * The columns to write with one of those marks, or `{}` when this writer's mark takes no kept place. `system` is only for three
 * tickets Boss Man opens itself, which do real harm while they wait (the CEO's rulings on BOS-4466): a check on main is failing
 * (main-ci.ts, the daily test of the website's install command included), a server or runner update failed (self-deploy.ts) and a
 * secret leaked (github-watch.ts). Their code passes `keptBySystem` to createTicket; no agent, tool input or route may.
 */
export async function keptMarkColumns(db: Db, who: { owner?: boolean; system?: boolean; agentId?: string | null }, at: Date): Promise<Pick<typeof tickets.$inferInsert, "keptMarkBy" | "keptMarkAt">> {
  if (who.owner && !who.agentId) return { keptMarkBy: "owner", keptMarkAt: at };
  if (who.system && !who.agentId) return { keptMarkBy: "system", keptMarkAt: at };
  if (!who.agentId) return {};
  const [a] = await db.select({ role: agents.role }).from(agents).where(eq(agents.id, who.agentId));
  return a?.role === "ceo" ? { keptMarkBy: "ceo", keptMarkAt: at } : {};
}
