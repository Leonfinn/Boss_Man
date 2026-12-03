/**
 * The open stuck-work faults that make the merge line stuck, for the "Merges are stuck" banner (BOS-3247). The banner and the
 * jam alert read the Merge queue's one verdict (merge-line-health.ts); that verdict now takes these, so the banner's words come
 * from the fault card itself: what is stuck, who has it, and whether that agent has started a run on it or nobody has.
 */
import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, decisions, runs } from "../db/schema.js";
import type { Ladder } from "./alert-ladder.js";

/** The fault kinds that mean merges are not moving (the rest are the CEO's to look at and do not turn the banner red). */
export const BANNER_FAULT_KINDS = ["seat-no-check", "check-over-limit", "no-landing", "merge-line-stalled", "queue-growing", "shared-check-failure"] as const;

export type LineFault = {
  id: string;
  kind: string;
  /** The fault's own words (its evidence line). */
  words: string;
  since: string;
  /** Whether the card may reach the owner (a fault_owner card). */
  ownerLevel: boolean;
  /** Who has it now, and the time of their newest run since the card was raised (null: none yet); null holder: nobody to name. */
  holder: { name: string; ranAt: string | null } | null;
};

const hhmm = (iso: string) => `${iso.slice(11, 16)} UTC`;

/** "Kit has it and started a run on it at 14:32 UTC" / "... has not started a run on it yet" / "Nobody has picked it up yet". */
export function faultFixText(f: Pick<LineFault, "holder">): string {
  if (!f.holder) return "Nobody has picked it up yet.";
  return f.holder.ranAt ? `${f.holder.name} has it and started a run on it at ${hhmm(f.holder.ranAt)}.` : `${f.holder.name} has it and has not started a run on it yet.`;
}

export async function openLineFaults(db: Db, companyId: string): Promise<LineFault[]> {
  const rows = await db
    .select()
    .from(decisions)
    .where(
      and(
        eq(decisions.companyId, companyId),
        eq(decisions.status, "open"),
        sql`(${decisions.context}->>'decisionsKind') in ('alert:fault', 'alert:fault_owner')`,
        sql`${decisions.context}->'fault'->>'kind' in (${sql.join(BANNER_FAULT_KINDS.map((k) => sql`${k}`), sql`, `)})`,
      ),
    )
    .orderBy(desc(decisions.createdAt))
    .limit(10);
  const out: LineFault[] = [];
  for (const d of rows) {
    const ctx = d.context as { fault?: { kind?: string }; ladder?: Ladder };
    const ladder = ctx.ladder;
    // The agent the card is with now: the named fixer on the first rung, else the company's CEO. The owner's rung names nobody.
    let holderId: string | null = null;
    if (ladder?.rung === "fixer") holderId = ladder.fixerAgentId ?? d.forAgentId ?? null;
    else if (ladder?.rung === "ceo") holderId = (await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"))).limit(1))[0]?.id ?? null;
    let holder: LineFault["holder"] = null;
    if (holderId) {
      const [a] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, holderId));
      if (a) {
        const [r] = await db.select({ at: runs.startedAt }).from(runs).where(and(eq(runs.agentId, holderId), gte(runs.startedAt, new Date(ladder?.since ?? d.createdAt)))).orderBy(desc(runs.startedAt)).limit(1);
        holder = { name: a.name, ranAt: r?.at ? r.at.toISOString() : null };
      }
    }
    out.push({ id: d.id, kind: ctx.fault?.kind ?? "", words: d.question, since: d.createdAt.toISOString(), ownerLevel: (d.context as { decisionsKind?: string }).decisionsKind === "alert:fault_owner", holder });
  }
  return out;
}
