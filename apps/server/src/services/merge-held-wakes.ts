/**
 * BOS-4735: an approved ticket that waits to merge (a waits-on link, its own quick check, a sign-off or other card, a
 * reviewer's or Boss Man's hold, a release window) merges by itself once the hold ends. A system wake its assignee got before
 * that could only end in "still waiting" (BOS-4434, 21 Dec 2026), so the scheduler drops it when nothing in it asks them to act.
 * A wake that asks for something runs, and so does one we can't be sure of. The other hold, before review, is overlap-hold.ts.
 *
 * holdAtStart() names either hold for the run's own record, so runs history can say whether a run started on a held ticket.
 */
import { eq, inArray } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, tickets } from "../db/schema.js";
import { CARRY_ON_NOTE } from "./check-wording.js";
import { EVENT_ARRIVED_REASON, EVENT_CARD, EVENT_CHECK_FAILED, EVENT_REPLIED } from "./event-waits.js";
import { heldBeforeReviewLine, isHeldBeforeReview } from "./overlap-hold.js";
import { CHECK_WAIT_LABEL, GITHUB_WAIT_LABEL, holdView, mergeHolds, type MergeHold } from "./review-holds.js";
import { passedReviewTickets } from "./review-kinds.js";
import { ASKED_ONCE, CARD_ANSWER, PLAN_APPROVED_NOTE } from "./wake-reasons.js";

/** The start of the reason a wake dropped by this rule carries; the scheduler also writes that drop on the ticket. */
export const WAITING_TO_MERGE_DROP = "the ticket is approved and waiting to merge";

/**
 * Whether a wake asks its agent for nothing while their approved ticket waits to merge. One waiting wake can carry several
 * notes (notify joins them), so what it asks is looked for anywhere in the note. Not listed, so always run: a message, a nudge,
 * "decision answered", a review, "assigned", "chased" and "check_result" (which has its own rule, BOS-4204).
 */
export function asksNothingWhileMergeHeld(reason: string, note: string | null | undefined): boolean {
  const has = (...words: string[]) => words.some((w) => (note ?? "").includes(w));
  switch (reason) {
    case "idle slot":
    case "idle agents":
    case "spare capacity":
    case "urgent idle":
    case "checking an old card":
      return true;
    case "missed work":
      return !has(PLAN_APPROVED_NOTE);
    // A blocker finished: the merge follows by itself. A card's answer, or the one question about a "done" link, needs the agent.
    case "unblocked":
      return !has(CARD_ANSWER, ASKED_ONCE);
    // A merge, a state change or a passed check. A reply, an answered card or a failed check is something to act on.
    case EVENT_ARRIVED_REASON:
      return !has(EVENT_REPLIED, EVENT_CARD, EVENT_CHECK_FAILED);
    // Only Boss Man's own "carry on". A check the agent booked is about something Boss Man can't see, so it runs.
    case "check due":
      return has(CARRY_ON_NOTE);
    default:
      return false;
  }
}

/** The holds in plain words: "waits on BOS-12; waits for the owner's sign-off". A review hold keeps the label the board shows. */
async function holdWords(db: Db, ticketId: string, prefix: string | null, holds: MergeHold[], now: Date): Promise<string> {
  const out: string[] = [];
  for (const h of holds) {
    if (h.kind === "signoff") out.push("waits for the owner's sign-off");
    else if (h.kind === "card") out.push("waits for a card to be answered");
    else if (h.kind === "check") out.push(h.github ? GITHUB_WAIT_LABEL : CHECK_WAIT_LABEL);
    else if (h.kind === "release_window") out.push(h.label);
    else if (h.kind === "waits") {
      const rows = await db.select({ id: tickets.id, number: tickets.number, title: tickets.title }).from(tickets).where(inArray(tickets.id, h.ids));
      out.push(`waits on ${h.ids.flatMap((id) => rows.filter((r) => r.id === id)).map((r) => ticketRef(prefix, r.number) ?? `"${r.title}"`).join(", ")}`);
    } else {
      const v = await holdView(db, ticketId, now);
      if (v) out.push(v.system ? v.label : `held by ${v.reviewer ?? "a reviewer"}: ${v.label}`);
    }
  }
  return [...new Set(out)].join("; ") || "held";
}

/** What holds the merge of a ticket whose reviews have all passed, in plain words; null when it is not in review, not approved, or not held. */
export async function waitingToMerge(db: Db, ticketId: string, now: Date = new Date()): Promise<string | null> {
  const [t] = await db.select({ state: tickets.systemState, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, ticketId));
  if (t?.state !== "review" || !(await passedReviewTickets(db, [ticketId])).has(ticketId)) return null;
  const holds = await mergeHolds(db, ticketId);
  return holds.length ? holdWords(db, ticketId, t.prefix, holds, now) : null;
}

/** Why the assignee's wake is dropped, naming the hold, or null to let it run. */
export async function mergeHeldDrop(db: Db, w: { ticketId: string; reason: string; note: string | null }, now: Date): Promise<string | null> {
  if (!asksNothingWhileMergeHeld(w.reason, w.note)) return null;
  const hold = await waitingToMerge(db, w.ticketId, now);
  return hold ? `${WAITING_TO_MERGE_DROP} (${hold}), so there was nothing to do` : null;
}

export type HoldKind = "none" | "before_review" | "waiting_to_merge";

/** Which hold the ticket is under now, and its words, as kept on a run at its start. */
export async function holdAtStart(db: Db, ticketId: string, now: Date): Promise<{ kind: HoldKind; detail: string | null }> {
  if (await isHeldBeforeReview(db, ticketId)) {
    const [t] = await db.select({ prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, ticketId));
    return { kind: "before_review", detail: await heldBeforeReviewLine(db, ticketId, t?.prefix) };
  }
  const merge = await waitingToMerge(db, ticketId, now);
  return merge ? { kind: "waiting_to_merge", detail: merge } : { kind: "none", detail: null };
}
