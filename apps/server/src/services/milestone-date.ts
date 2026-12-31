// BOS-3745: the owner's answer to a proposed milestone date.
// Approve changes the milestone's target date itself (no owner hand step), writes the change to the activity log and
// tells the agent that proposed it. Keep the old date changes nothing and tells that agent what the date is.
// The card can sit open for days. If the date was changed or the milestone deleted meanwhile, Approve changes nothing:
// it throws a staleCard error, and decisions.ts closes the card with the reason (as for a stale model change, BOS-3824).
import { and, eq, isNull } from "drizzle-orm";
import { agents, milestones, objectives } from "../db/schema.js";
import type { Db } from "../db/client.js";
import { record } from "./activity.js";
import { APPROVE_MILESTONE_DATE, KEEP_MILESTONE_DATE, type DecisionContext } from "./decisions.js";
import { recordMilestoneDateChange } from "./milestone-history.js";

type Ctx = Extract<DecisionContext, { type: "milestone_date" }>;
type Wake = (agentId: string, input: { reason: string; ticketId?: string | null; note: string }) => Promise<unknown>;

export function milestoneDateService(db: Db, deps: { wake: Wake; now?: () => Date }) {
  const now = deps.now ?? (() => new Date());

  async function tell(agentId: string | null, note: string) {
    if (!agentId) return;
    const [who] = await db.select({ retiredAt: agents.retiredAt }).from(agents).where(eq(agents.id, agentId));
    if (!who || who.retiredAt) return;
    await deps.wake(agentId, { reason: "milestone date answered", note });
  }

  return {
    /** Applies the owner's answer. Called from the decisions answer path, once the card is saved as answered. */
    async answered(ctx: Ctx, companyId: string, answer: string, card: { raisedByAgentId: string | null; question: string }) {
      const approve = answer === APPROVE_MILESTONE_DATE;
      if (!approve && answer !== KEEP_MILESTONE_DATE) throw new Error("Answer the card with Approve or Keep the old date.");
      const read = async () =>
        (
          await db
            .select({ id: milestones.id, title: milestones.title, targetDate: milestones.targetDate, objective: objectives.title })
            .from(milestones)
            .innerJoin(objectives, eq(objectives.id, milestones.objectiveId))
            .where(and(eq(milestones.id, ctx.milestoneId), eq(objectives.companyId, companyId)))
        )[0];
      let m = await read();
      const title = m?.title ?? ctx.milestoneTitle;
      const name = `"${title}"${m ? ` (${m.objective})` : ""}`;
      const oldText = ctx.oldTargetDate ?? "no date";
      const log = (summary: string) => record(db, { companyId, kind: "roadmap", summary: `${summary}: ${ctx.reason}`, at: now() });

      if (approve) {
        const at = now();
        // BOS-4925: the approved date change and its history are one write, so a failure in either leaves the date unchanged for a retry.
        // Only from the date the card shows, in one statement, so a date the owner sets at the same moment is never overwritten.
        const currentMilestone = m;
        const moved = currentMilestone
          ? await db.transaction(async (tx) => {
              const [row] = await tx
                .update(milestones)
                .set({ targetDate: ctx.targetDate })
                .where(and(eq(milestones.id, currentMilestone.id), ctx.oldTargetDate === null ? isNull(milestones.targetDate) : eq(milestones.targetDate, ctx.oldTargetDate)))
                .returning({ id: milestones.id });
              if (row) await recordMilestoneDateChange(tx, { milestoneId: currentMilestone.id, oldDate: ctx.oldTargetDate, newDate: ctx.targetDate, at, actor: { kind: "owner" }, reason: ctx.reason });
              return row;
            })
          : undefined;
        if (moved) {
          await log(`The owner approved moving the milestone "${title}" from ${oldText} to ${ctx.targetDate}`);
          await tell(card.raisedByAgentId, `The owner approved your proposed date change for the milestone ${name}: its target date is now ${ctx.targetDate} (it was ${oldText}). Boss Man changed it, recorded it in the activity log and there is nothing more for you to do.`);
          return { applied: true };
        }
        m = await read();
        // Already on the approved date (set by hand, or a press repeated after a fault): what the owner approved is true.
        if (m?.targetDate === ctx.targetDate) {
          await log(`The owner approved ${ctx.targetDate} for the milestone "${title}", which was already its date`);
          await tell(card.raisedByAgentId, `The owner approved your proposed date for the milestone ${name}: its target date is ${ctx.targetDate}. There is nothing more for you to do.`);
          return { applied: true };
        }
        const why = m
          ? `the date of the milestone "${title}" was changed after this card was sent: it is now ${m.targetDate ?? "no date"}, not ${oldText}`
          : `the milestone "${title}" has been deleted`;
        await tell(card.raisedByAgentId, `Your proposal to move the milestone ${name} to ${ctx.targetDate} was not applied, and its card is closed: ${why}.${m ? " If it still needs to move, propose a date again from the current one." : ""}`);
        throw Object.assign(new Error(why), { staleCard: true });
      }

      const current = m?.targetDate ?? "no date";
      const stands = !m ? "the milestone has since been deleted" : m.targetDate === ctx.oldTargetDate ? `it stays ${oldText}` : `its date was changed after you asked and is now ${current}`;
      await log(`The owner kept the old date for the milestone "${title}"${m ? ` (now ${current})` : " (since deleted)"}; the proposed move from ${oldText} to ${ctx.targetDate} was not applied`);
      await tell(card.raisedByAgentId, `The owner chose Keep the old date for the milestone ${name}: ${stands}. Your proposed move to ${ctx.targetDate} was not applied.`);
      return { applied: false };
    },
  };
}
