// BOS-4379: roadmap ticket progress by stage. Reads ticket state, branches, runs, reviews and holds from the
// database only (no GitHub calls), so a feature card can say "1 approved, waiting to merge · 1 being built · 0 of 2 done"
// instead of "Not started" while its work is built and held.
import { eq, inArray } from "drizzle-orm";
import type { FeatureProgress } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, reviewHolds, runs, tickets } from "../db/schema.js";
import { heldTicketIds, mergeHolds, type MergeHold } from "./review-holds.js";
import { passedReviewTickets } from "./review-kinds.js";

export type ProgressTicket = {
  id: string;
  state: string;
  branch: string | null;
  projectId: string;
  fixesMergeCheck: boolean;
  pullRequestUrl: string | null;
  checkHoldAt: Date | null;
};

type Stage = "done" | "approved" | "checking" | "inReview" | "blocked" | "building" | "merged" | "notStarted";

function stageOf(t: ProgressTicket, passed: Set<string>, held: Set<string>, withRun: Set<string>): Stage {
  if (t.state === "done") return "done";
  if (t.state === "watching") return "merged";
  if (t.state === "blocked") return "blocked";
  if (t.state === "review") {
    if (passed.has(t.id) || held.has(t.id) || t.pullRequestUrl) return "approved";
    if (t.checkHoldAt) return "checking";
    return "inReview";
  }
  if (t.state === "in_progress") return "building";
  // BOS-4379: "Not started" only while no ticket has a branch or a run.
  return !!t.branch || withRun.has(t.id) ? "building" : "notStarted";
}

type WaitMeta = { ref: string; title: string; fixesMergeCheck: boolean };
type HoldMeta = { reviewerAgentId: string | null; reviewRequestId: string | null; releaseAt: Date | null };

/** A few words for what holds one approved ticket, from its merge holds (BOS-1173, BOS-4238). */
function holdPhrase(holds: MergeHold[], waits: Map<string, WaitMeta>, holdRows: Map<string, HoldMeta>): string | null {
  const waiting = holds.find((h) => h.kind === "waits");
  if (waiting) {
    const ms = waiting.ids.map((id) => waits.get(id));
    if (ms.length && ms.every((m) => m?.fixesMergeCheck)) return "held behind the merge-check fixes";
    if (waiting.ids.length === 1) {
      const one = waits.get(waiting.ids[0]!);
      return `held behind ${one?.ref ?? "another task"}`;
    }
    return "held behind other work";
  }
  if (holds.some((h) => h.kind === "signoff")) return "held for your sign-off";
  if (holds.some((h) => h.kind === "card")) return "held by a card";
  const hold = holds.find((h) => h.kind === "hold");
  if (hold) {
    const row = holdRows.get(hold.id);
    if (row && row.releaseAt && !row.reviewerAgentId && !row.reviewRequestId) return "held while GitHub CI is paused";
    if (row && (row.reviewerAgentId || row.reviewRequestId)) return "held by a reviewer";
    return "held";
  }
  const check = holds.find((h) => h.kind === "check");
  if (check) return check.kind === "check" && check.github ? "held for its GitHub CI" : "held for its quick check";
  const window = holds.find((h) => h.kind === "release_window");
  if (window) return "held for the release window";
  return null;
}

/** Progress counts for several groups of tickets (feature cards, and each feature's milestones) from one read. */
export async function progressForGroups(db: Db, groups: Array<{ key: string; tickets: ProgressTicket[] }>): Promise<Map<string, FeatureProgress>> {
  const byId = new Map<string, ProgressTicket>(); // not state: local to this one call
  for (const g of groups) for (const t of g.tickets) byId.set(t.id, t);
  const rows = [...byId.values()];
  const ids = rows.map((r) => r.id);
  const reviewIds = rows.filter((r) => r.state === "review").map((r) => r.id);
  const [passed, held, runRows] = await Promise.all([
    passedReviewTickets(db, reviewIds),
    heldTicketIds(db, reviewIds),
    ids.length ? db.selectDistinct({ ticketId: runs.ticketId }).from(runs).where(inArray(runs.ticketId, ids)) : Promise.resolve([]),
  ]);
  const withRun = new Set(runRows.map((r) => r.ticketId).filter((id): id is string => !!id));
  const stages = new Map<string, Stage>(); // not state: local to this one call
  const approvedIds: string[] = [];
  for (const t of rows) {
    const stage = stageOf(t, passed, held, withRun);
    stages.set(t.id, stage);
    if (stage === "approved") approvedIds.push(t.id);
  }
  const holdsByTicket = new Map<string, MergeHold[]>(); // not state: local to this one call
  for (const id of approvedIds) holdsByTicket.set(id, await mergeHolds(db, id).catch(() => []));
  const waitIds = new Set<string>(); // not state: local to this one call
  const holdIds = new Set<string>(); // not state: local to this one call
  for (const holds of holdsByTicket.values()) {
    for (const h of holds) {
      if (h.kind === "waits") for (const id of h.ids) waitIds.add(id);
      if (h.kind === "hold") holdIds.add(h.id);
    }
  }
  const waitMetaRows = waitIds.size
    ? await db
        .select({ id: tickets.id, number: tickets.number, prefix: companies.ticketPrefix, title: tickets.title, fixesMergeCheck: tickets.fixesMergeCheck })
        .from(tickets)
        .innerJoin(companies, eq(companies.id, tickets.companyId))
        .where(inArray(tickets.id, [...waitIds]))
    : [];
  const waits = new Map<string, WaitMeta>(waitMetaRows.map((r) => [r.id, { ref: `${r.prefix}-${r.number}`, title: r.title, fixesMergeCheck: r.fixesMergeCheck }]));
  const holdMetaRows = holdIds.size
    ? await db.select({ id: reviewHolds.id, reviewerAgentId: reviewHolds.reviewerAgentId, reviewRequestId: reviewHolds.reviewRequestId, releaseAt: reviewHolds.releaseAt }).from(reviewHolds).where(inArray(reviewHolds.id, [...holdIds]))
    : [];
  const holdRows = new Map<string, HoldMeta>(holdMetaRows.map((r) => [r.id, r]));
  const phrases = new Map<string, string>(); // not state: local to this one call
  for (const [id, holds] of holdsByTicket) {
    const phrase = holdPhrase(holds, waits, holdRows);
    if (phrase) phrases.set(id, phrase);
  }
  const out = new Map<string, FeatureProgress>(); // not state: local to this one call
  for (const group of groups) {
    const seen = new Set<string>();
    const p: FeatureProgress = { total: group.tickets.length, done: 0, approved: 0, checking: 0, inReview: 0, blocked: 0, building: 0, merged: 0, notStarted: 0 };
    const heldPhrases = new Set<string>();
    for (const t of group.tickets) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      const stage = stages.get(t.id)!;
      if (stage === "done") p.done++;
      else p[stage]++;
      if (stage === "approved") {
        const phrase = phrases.get(t.id);
        if (phrase) heldPhrases.add(phrase);
      }
    }
    p.total = seen.size;
    if (heldPhrases.size) p.held = [...heldPhrases].slice(0, 2).join(" and ");
    out.set(group.key, p);
  }
  return out;
}
