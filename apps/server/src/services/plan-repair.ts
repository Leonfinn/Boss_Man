// BOS-4425: a plan-first ticket's approved plan was replaced by an approver's note.
// Every non-review run on a plan-first ticket with no approved plan was put in plan mode, including the approver
// woken to answer its plan card. To leave plan mode the approver sent a note of their own through the plan door,
// and planRequest saved it as the ticket's plan. Approving the card then froze that note as "Approved plan".
// The live path is fixed in scheduler.ts, decisions.ts and mcp.ts; this one-time pass puts the planner's plan back
// on the past tickets where an approver's note replaced it. It reads the plan text kept on the plan card the
// planner raised (ExitPlanMode, and submit_plan cards since this change) and restores it when it differs from the
// ticket's stored plan. A ticket whose planner's card has no plan text (an older submit_plan card) is left alone and
// named in the log, so its plan can be pointed to where it is kept.
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { decisions, settings, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { APPROVE_PLAN } from "./decisions.js";

/** The guard that makes the repair run once, however often the server starts. */
export const PLAN_REPAIR_DONE = "plan_repair:bos-4425";

export type PlanRepairItem = { ticketId: string; companyId: string; title: string; reason: string };
export type PlanRepairReport = { restored: PlanRepairItem[]; unresolved: PlanRepairItem[] };

/**
 * Restores approved plan-first tickets whose stored plan is not the planner's latest plan from before approval, using
 * the plan text on that planner's plan card. Leaves a ticket alone when no such plan text exists (an older submit_plan
 * card), naming it in `unresolved`. Idempotent: a second call finds the stored plan already matches.
 */
export async function repairOverwrittenPlans(db: Db): Promise<PlanRepairReport> {
  const restored: PlanRepairItem[] = [];
  const unresolved: PlanRepairItem[] = [];
  const rows = await db
    .select({ id: tickets.id, companyId: tickets.companyId, title: tickets.title, assigneeAgentId: tickets.assigneeAgentId, plan: tickets.plan, planApprovedAt: tickets.planApprovedAt })
    .from(tickets)
    .where(and(eq(tickets.planFirst, true), isNotNull(tickets.planApprovedAt), isNotNull(tickets.plan), isNotNull(tickets.assigneeAgentId)));
  if (!rows.length) return { restored, unresolved };
  const companyIds = [...new Set(rows.map((r) => r.companyId))];
  const cards = await db
    .select({ id: decisions.id, context: decisions.context, raisedByAgentId: decisions.raisedByAgentId, status: decisions.status, answer: decisions.answer, createdAt: decisions.createdAt })
    .from(decisions)
    .where(and(inArray(decisions.companyId, companyIds), sql`${decisions.context}->>'plan' = 'true'`, sql`${decisions.context}->>'type' in ('permission', 'question')`));
  // not state: a local grouping built and used within this one pass, not kept between calls.
  const byTicket = new Map<string, typeof cards>();
  for (const c of cards) {
    const ticketId = (c.context as { ticketId?: unknown; ladder?: { ticketId?: unknown } }).ticketId;
    if (typeof ticketId !== "string") continue;
    const list = byTicket.get(ticketId);
    if (list) list.push(c);
    else byTicket.set(ticketId, [c]);
  }
  for (const t of rows) {
    const mine = byTicket.get(t.id) ?? [];
    const approvedAt = t.planApprovedAt!.getTime();
    // The planner's plan card created before the approval, with the plan text kept on it.
    const plannerCards = mine
      .filter((c) => c.raisedByAgentId === t.assigneeAgentId && c.createdAt.getTime() <= approvedAt)
      .map((c) => ({ card: c, planText: (c.context as { planText?: unknown }).planText }))
      .filter((c): c is { card: (typeof mine)[number]; planText: string } => typeof c.planText === "string" && c.planText.trim().length > 0)
      .sort((a, b) => a.card.createdAt.getTime() - b.card.createdAt.getTime() || a.card.id.localeCompare(b.card.id));
    const approvedByOther = mine.some((c) => c.raisedByAgentId !== t.assigneeAgentId && c.status === "answered" && c.answer === APPROVE_PLAN);
    if (!plannerCards.length) {
      if (approvedByOther) unresolved.push({ ticketId: t.id, companyId: t.companyId, title: t.title, reason: "an approver's plan card was approved, and no plan text is kept on any plan card the planner raised" });
      continue;
    }
    const planText = plannerCards[plannerCards.length - 1]!.planText;
    if (t.plan === planText) continue;
    await db.update(tickets).set({ plan: planText }).where(eq(tickets.id, t.id));
    await record(db, { companyId: t.companyId, ticketId: t.id, kind: "plan_restored", summary: "Restored the planner's plan on this ticket: an approver's note had replaced it (BOS-4425).", detail: { cardId: plannerCards[plannerCards.length - 1]!.card.id }, at: new Date() });
    restored.push({ ticketId: t.id, companyId: t.companyId, title: t.title, reason: approvedByOther ? "an approver's plan card was approved and had replaced the planner's plan" : "the stored plan differed from the planner's plan card" });
  }
  return { restored, unresolved };
}

/** The one-time start-up pass, guarded by a setting so it runs once; a failure leaves the guard unset for the next start. */
export async function repairOverwrittenPlansOnce(db: Db, log: (message: string) => void = (m) => console.warn(m)): Promise<{ applied: boolean; restored: number; unresolved: number }> {
  try {
    const [done] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, PLAN_REPAIR_DONE));
    if (done) return { applied: false, restored: 0, unresolved: 0 };
    const report = await repairOverwrittenPlans(db);
    await db.insert(settings).values({ key: PLAN_REPAIR_DONE, value: { at: new Date().toISOString(), restored: report.restored, unresolved: report.unresolved } }).onConflictDoNothing();
    if (report.restored.length || report.unresolved.length) {
      log(`plan repair (BOS-4425): restored the planner's plan on ${report.restored.length} ticket${report.restored.length === 1 ? "" : "s"}; ${report.unresolved.length} ticket${report.unresolved.length === 1 ? " has" : "s have"} no planner plan text on a card.`);
      for (const r of report.restored) log(`  restored ${r.ticketId} "${r.title}": ${r.reason}`);
      for (const r of report.unresolved) log(`  unresolved ${r.ticketId} "${r.title}": ${r.reason}`);
    }
    return { applied: true, restored: report.restored.length, unresolved: report.unresolved.length };
  } catch (err) {
    log(`plan repair (BOS-4425) failed, will try again on the next start: ${err instanceof Error ? err.message : String(err)}`);
    return { applied: false, restored: 0, unresolved: 0 };
  }
}
