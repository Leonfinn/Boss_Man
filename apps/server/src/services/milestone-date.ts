// BOS-3745: the owner's answer to a proposed milestone date.
// Approve changes the milestone's target date itself (no owner hand step), writes the change to the activity log and
// tells the agent that proposed it. Keep the old date changes nothing and tells that agent the date stays.
import { and, eq } from "drizzle-orm";
import { agents, milestones, objectives } from "../db/schema.js";
import type { Db } from "../db/client.js";
import { record } from "./activity.js";
import { APPROVE_MILESTONE_DATE, KEEP_MILESTONE_DATE, type DecisionContext } from "./decisions.js";
import type { planningService } from "./planning.js";

type Ctx = Extract<DecisionContext, { type: "milestone_date" }>;

export function milestoneDateService(db: Db, deps: { planning: ReturnType<typeof planningService>; wake: (agentId: string, input: { reason: string; ticketId?: string | null; note: string }) => Promise<unknown>; now?: () => Date }) {
  const now = deps.now ?? (() => new Date());
  return {
    /** Applies the owner's answer. Called from the decisions answer path, once the card is saved as answered. */
    async answered(ctx: Ctx, companyId: string, answer: string, card: { raisedByAgentId: string | null; question: string }) {
      const approve = answer === APPROVE_MILESTONE_DATE;
      const keep = answer === KEEP_MILESTONE_DATE;
      if (!approve && !keep) throw new Error("Answer the card with Approve or Keep the old date.");
      const [m] = await db
        .select({ id: milestones.id, title: milestones.title, objectiveId: milestones.objectiveId, companyId: objectives.companyId })
        .from(milestones)
        .innerJoin(objectives, eq(objectives.id, milestones.objectiveId))
        .where(and(eq(milestones.id, ctx.milestoneId), eq(objectives.companyId, companyId)));
      // Approve needs the milestone to change its date; Keep changes nothing, so a milestone deleted since can't make it fail.
      if (approve && !m) throw new Error("That milestone is gone, so there is no date to change. Answer Keep the old date, or ask the PM to propose again.");
      const [o] = m ? await db.select({ title: objectives.title }).from(objectives).where(eq(objectives.id, m.objectiveId)) : [];
      const title = m?.title ?? ctx.milestoneTitle;
      const oldText = ctx.oldTargetDate ?? "no date";
      if (approve && m) {
        await deps.planning.updateMilestone(m.id, { targetDate: ctx.targetDate });
        await record(db, { companyId, kind: "roadmap", summary: `The owner approved moving the milestone "${title}" from ${oldText} to ${ctx.targetDate}: ${ctx.reason}`, at: now() });
      } else {
        await record(db, { companyId, kind: "roadmap", summary: `The owner kept the old date for the milestone "${title}" (${oldText}); the proposed ${ctx.targetDate} was not applied: ${ctx.reason}`, at: now() });
      }
      await tell(db, deps, card.raisedByAgentId, !!approve, title, o?.title ?? "its objective", oldText, ctx.targetDate);
      return { applied: approve };
    },
  };
}

async function tell(db: Db, deps: { wake: (agentId: string, input: { reason: string; ticketId?: string | null; note: string }) => Promise<unknown> }, raisedByAgentId: string | null, approve: boolean, milestoneTitle: string, objectiveTitle: string, oldText: string, newDate: string) {
  if (!raisedByAgentId) return;
  const [who] = await db.select({ retiredAt: agents.retiredAt }).from(agents).where(eq(agents.id, raisedByAgentId));
  if (!who || who.retiredAt) return;
  const note = approve
    ? `The owner approved your proposed date change for the milestone "${milestoneTitle}" (${objectiveTitle}): its target date is now ${newDate} (it was ${oldText}). Boss Man changed it, recorded it in the activity log and there is nothing more for you to do.`
    : `The owner kept the old date for the milestone "${milestoneTitle}" (${objectiveTitle}): it stays ${oldText}, and the proposed ${newDate} was not applied. Nothing changed.`;
  await deps.wake(raisedByAgentId, { reason: "milestone date answered", note });
}
