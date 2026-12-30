/**
 * The open stuck-work faults that make the merge line stuck, for the "Merges are stuck" banner (BOS-3247). The banner and the
 * jam alert read the Merge queue's one verdict (merge-line-health.ts); that verdict now takes these, so the banner's words come
 * from the fault card itself: what is stuck, who has it, and whether that agent has started a run on it or nobody has.
 * BOS-3447: who has it is actsNext's answer for the card's current rung, the same one every other alert line reads.
 */
import { and, desc, eq, exists, gte, or, sql } from "drizzle-orm";
import { actsNext, holdsLine, type ActsNext } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, decisions, reviewHolds, reviewHoldWaits, runs } from "../db/schema.js";
import type { Ladder } from "./alert-ladder.js";
import { faultHasAnyKind, matchingFaultKey, matchingFaultKind } from "./fault-match.js";
import { STANDING_GATE_FAULT } from "./gate-fault-hold.js";

/** The fault kinds that mean merges are not moving (the rest are the CEO's to look at and do not turn the banner red). */
export const BANNER_FAULT_KINDS = ["seat-no-check", "passed-not-landed", "check-over-limit", "no-landing", "merge-slot-stalled", "merge-line-stalled", "queue-growing", "shared-check-failure", "shared-gate-fault"] as const;

export type LineFault = {
  id: string;
  kind: string;
  /** The fault's own words (its evidence line). */
  words: string;
  since: string;
  /** BOS-4671: a no-landing fault about one ticket's GitHub CI wait, which other checks running does not answer. */
  ciWait?: boolean;
  /** Whether the card may reach the owner (a fault_owner card). */
  ownerLevel: boolean;
  /** Who acts next on the card now (actsNext), and the time of that agent's newest run since the card was raised (null: none yet). Null: nobody to name. */
  holder: { acts: ActsNext; ranAt: string | null } | null;
  /** BOS-4262: an answered gate-fault card that still holds the merge queue, so nobody is to be named. */
  answered?: boolean;
};

/** "Kit has it and started a run on it at 14:32 UTC" / "... has not started a run on it yet" / "The owner has it" / "Nobody has picked it up yet". */
export function faultFixText(f: Pick<LineFault, "holder" | "answered">): string {
  if (f.answered) return "The card was answered. Boss Man tries again every 5 minutes and starts merging by itself once a try goes through.";
  if (!f.holder) return "Nobody has picked it up yet.";
  return holdsLine(f.holder.acts, f.holder.ranAt);
}

export async function openLineFaults(db: Db, companyId: string, at: Date = new Date()): Promise<LineFault[]> {
  // BOS-4262: "Got it" doesn't restart the merge queue, so while a ticket waits on an answered gate-fault card this still says so.
  const waitedOn = db
    .select({ id: reviewHolds.id })
    .from(reviewHoldWaits)
    .innerJoin(reviewHolds, eq(reviewHolds.id, reviewHoldWaits.holdId))
    .where(and(eq(reviewHoldWaits.blockerDecisionId, decisions.id), eq(reviewHolds.status, "open")));
  const rows = await db
    .select()
    .from(decisions)
    .where(
      and(
        eq(decisions.companyId, companyId),
        or(eq(decisions.status, "open"), and(STANDING_GATE_FAULT, exists(waitedOn))),
        sql`(${decisions.context}->>'decisionsKind') in ('alert:fault', 'alert:fault_owner')`,
        faultHasAnyKind(decisions.context, BANNER_FAULT_KINDS),
      ),
    )
    .orderBy(desc(decisions.createdAt))
    .limit(10);
  const out: LineFault[] = [];
  for (const d of rows) {
    const ctx = d.context as { fault?: { kind?: string; key?: string }; ladder?: Ladder };
    const ladder = ctx.ladder;
    const answered = d.status === "answered";
    let holder: LineFault["holder"] = null;
    if (ladder && !answered) {
      // The agent the card is with now: the named fixer on the first rung (forAgentId), else the company's CEO on the CEO's rung.
      // The owner's rung has no agent, but the owner has it, and the banner says so rather than "nobody".
      const fixerId = ladder.rung === "fixer" ? (ladder.fixerAgentId ?? d.forAgentId ?? null) : null;
      const [named] = fixerId ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, fixerId)) : [];
      const acts = actsNext({ open: true, rung: ladder.rung, forAgentName: named?.name ?? null, planBy: ladder.planBy, planRung: ladder.planRung, since: ladder.since, minutes: ladder.minutes }, at);
      const holderId =
        ladder.rung === "fixer"
          ? fixerId
          : ladder.rung === "ceo"
            ? ((await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"))).limit(1))[0]?.id ?? null)
            : null;
      if (acts.who === "owner" || (holderId && (acts.name || acts.who === "ceo"))) {
        const [r] = holderId ? await db.select({ at: runs.startedAt }).from(runs).where(and(eq(runs.agentId, holderId), gte(runs.startedAt, new Date(ladder.since ?? d.createdAt)))).orderBy(desc(runs.startedAt)).limit(1) : [];
        holder = { acts, ranAt: r?.at ? r.at.toISOString() : null };
      }
    }
    const kind = matchingFaultKind(d.context, BANNER_FAULT_KINDS) ?? ctx.fault?.kind ?? "";
    const ciWait = kind === "no-landing" && matchingFaultKey(d.context, "no-landing", (k) => k.includes(":ci:")) !== null;
    const question = d.question.replace(/\s*\(found \d+ times?\)\s*$/, "");
    out.push({ id: d.id, kind, words: answered ? `The merge queue is still paused. ${question}` : question, since: d.createdAt.toISOString(), ciWait, ownerLevel: (d.context as { decisionsKind?: string }).decisionsKind === "alert:fault_owner", holder, ...(answered ? { answered } : {}) });
  }
  return out;
}
