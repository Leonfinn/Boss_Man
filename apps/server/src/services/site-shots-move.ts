// BOS-4147: DB and diff reads behind the apps/site/ per-engine screenshot gate at move-to-review, review diff, and
// review approval; the pure rules live in site-shots-gate.ts. Mirrors render-check-move.ts: a project without a repo,
// or a diff the runner cannot supply, skips cleanly so a runner outage cannot freeze moves or reviews.
import { and, asc, desc, eq, gte, inArray, like, min, notInArray, sql } from "drizzle-orm";
import type { WorkspaceDiff } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { APPROVE_MERGE, APPROVE_WORK } from "./decisions.js";
import { activity, decisions, projects, reviewRequests, ticketImageOpens, ticketImages, ticketReviews, tickets, ticketTransitions } from "../db/schema.js";
import {
  countingSiteShots,
  missingSiteSlots,
  siteFiles,
  siteShotsMoveRefusal,
  siteShotsReviewRefusal,
  slotLabel,
  type SiteShotFacts,
} from "./site-shots-gate.js";

type DiffReads = {
  diff(ticketId: string, companyId?: string): Promise<WorkspaceDiff>;
};

/**
 * The branch's apps/site/ files, or null when they can't be told. With staleBase set the runner couldn't measure from main
 * (GitHub unreachable, say), so the list can hold main's own site edits: judging it would refuse a ticket that never
 * touched the site, with no way round.
 */
async function branchSiteFiles(review: DiffReads, ticketId: string, companyId: string): Promise<string[] | null> {
  const d = await review.diff(ticketId, companyId).catch(() => null);
  return !d || d.staleBase ? null : siteFiles(d);
}

/**
 * When the owner last sent the ticket back by answering a card, or null. Those answers write no ticket_reviews row (one
 * would count towards the "review looks stuck" limit), so they are read from their own records: a sign-off card answered
 * with anything but an approval (as priorSignoff in signoff.ts reads it), and the merge_stopped_by_answer line that
 * decisions.ts writes when the owner refuses an agent's question card. Sending back a check that couldn't finish is left
 * out: nobody judged the page.
 */
async function ownerCardSentBackAt(db: Db, ticketId: string, companyId: string, since: Date): Promise<Date | null> {
  const [signoff] = await db
    .select({ at: decisions.answeredAt })
    .from(decisions)
    .where(
      and(
        eq(decisions.companyId, companyId),
        eq(decisions.status, "answered"),
        sql`${decisions.context}->>'type' = 'risk_review'`,
        sql`${decisions.context}->>'ticketId' = ${ticketId}`,
        notInArray(decisions.answer, [APPROVE_MERGE, APPROVE_WORK]),
        gte(decisions.answeredAt, since),
      ),
    )
    .orderBy(desc(decisions.answeredAt))
    .limit(1);
  const [refused] = await db
    .select({ at: activity.at })
    .from(activity)
    .where(and(eq(activity.companyId, companyId), eq(activity.ticketId, ticketId), eq(activity.kind, "merge_stopped_by_answer"), gte(activity.at, since)))
    .orderBy(desc(activity.at))
    .limit(1);
  return latest(signoff?.at, refused?.at);
}

const latest = (...dates: (Date | null | undefined)[]): Date | null => dates.reduce<Date | null>((a, b) => (b && (!a || b > a) ? b : a), null);

/**
 * When a review last sent the ticket back for changes, or null. Read from ticket_reviews, which gets one row when a whole
 * round fails (or the owner requests changes on the ticket page), not from one reviewer's verdict: a colleague still
 * reviewing the same round must be able to approve on its pictures. A send-back whose changes were all overruled doesn't
 * count, because the same code goes on.
 */
async function reviewSentBackAt(db: Db, ticketId: string): Promise<Date | null> {
  const sentBack = await db
    .select({ at: ticketReviews.createdAt })
    .from(ticketReviews)
    .where(and(eq(ticketReviews.ticketId, ticketId), eq(ticketReviews.verdict, "changes_requested")))
    .orderBy(desc(ticketReviews.createdAt));
  if (!sentBack.length) return null;
  const asked = await db
    .select({ round: reviewRequests.round, status: reviewRequests.status, from: reviewRequests.createdAt, to: reviewRequests.decidedAt })
    .from(reviewRequests)
    .where(and(eq(reviewRequests.ticketId, ticketId), inArray(reviewRequests.status, ["changes_requested", "overruled"])));
  const standing = new Set(asked.filter((r) => r.status === "changes_requested").map((r) => r.round));
  // An overruled row's decidedAt is when it was overruled, so the send-back it caused lies between its two times.
  const overruled = asked.filter((r) => r.status === "overruled" && !standing.has(r.round));
  return sentBack.find((s) => !overruled.some((r) => r.to && r.from <= s.at && s.at <= r.to))?.at ?? null;
}

async function loadSiteShots(db: Db, ticketId: string, companyId: string, ticketCreatedAt: Date): Promise<SiteShotFacts[]> {
  // The first in_progress transition (falling back to ticket creation), as in render-check-move.ts, or the last send-back
  // if later: after one, someone found the page wrong and it is about to change. Only a person's or reviewer's judgement
  // counts, on purpose: a merge of main, a failed check or the owner dragging a stuck ticket on the board costs no new pictures.
  const [started] = await db
    .select({ at: min(ticketTransitions.at) })
    .from(ticketTransitions)
    .where(and(eq(ticketTransitions.ticketId, ticketId), eq(ticketTransitions.toState, "in_progress")));
  const start = started?.at ? new Date(started.at) : ticketCreatedAt;
  const since = latest(start, await reviewSentBackAt(db, ticketId), await ownerCardSentBackAt(db, ticketId, companyId, start))!;
  const rows = await db
    .select({
      id: ticketImages.id,
      name: ticketImages.name,
      caption: ticketImages.caption,
      agentId: ticketImages.agentId,
      createdAt: ticketImages.createdAt,
    })
    .from(ticketImages)
    .where(and(eq(ticketImages.ticketId, ticketId), eq(ticketImages.companyId, companyId), like(ticketImages.type, "image/%")))
    .orderBy(asc(ticketImages.createdAt));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    caption: r.caption,
    byAgent: !!r.agentId,
    current: r.createdAt.getTime() >= since.getTime(),
  }));
}

async function openedImageIds(db: Db, companyId: string, agentId: string | null, imageIds: readonly string[]): Promise<Set<string>> {
  if (!agentId || !imageIds.length) return new Set();
  const rows = await db
    .select({ imageId: ticketImageOpens.imageId })
    .from(ticketImageOpens)
    .where(and(eq(ticketImageOpens.companyId, companyId), eq(ticketImageOpens.agentId, agentId), inArray(ticketImageOpens.imageId, [...imageIds])));
  return new Set(rows.map((r) => r.imageId));
}

export async function siteCheckForMove(
  db: Db,
  review: DiffReads,
  input: { ticketId: string; companyId: string },
): Promise<{ refusal?: string; skipped?: boolean; site?: boolean }> {
  const [t] = await db
    .select({ url: projects.repoUrl, createdAt: tickets.createdAt })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(and(eq(tickets.id, input.ticketId), eq(tickets.companyId, input.companyId)));
  if (!t?.url) return {};
  const files = await branchSiteFiles(review, input.ticketId, input.companyId);
  if (!files) return { skipped: true };
  if (!files.length) return {};
  const images = await loadSiteShots(db, input.ticketId, input.companyId, t.createdAt);
  const refusal = siteShotsMoveRefusal({ files, images });
  return refusal ? { refusal, site: true } : { site: true };
}

export async function siteReviewCheck(
  db: Db,
  review: DiffReads,
  input: { ticketId: string; companyId: string; reviewerAgentId: string; diff?: WorkspaceDiff | null },
): Promise<string | null> {
  const [t] = await db
    .select({ url: projects.repoUrl, createdAt: tickets.createdAt })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(and(eq(tickets.id, input.ticketId), eq(tickets.companyId, input.companyId)));
  if (!t?.url) return null;
  const files = input.diff !== undefined ? (input.diff && !input.diff.staleBase ? siteFiles(input.diff) : null) : await branchSiteFiles(review, input.ticketId, input.companyId);
  if (!files?.length) return null;
  const images = await loadSiteShots(db, input.ticketId, input.companyId, t.createdAt);
  const openedIds = await openedImageIds(
    db,
    input.companyId,
    input.reviewerAgentId,
    images.map((i) => i.id),
  );
  return siteShotsReviewRefusal({ files, images, openedIds });
}

/** Summary block shown in `review diff` for apps/site/ branches, listing each site screenshot's open_attachment id and status. */
export async function siteDiffShotsBlock(
  db: Db,
  input: { ticketId: string; companyId: string; ticketCreatedAt: Date; reviewerAgentId: string | null; diff: Pick<WorkspaceDiff, "files">; staleBase: string | undefined },
): Promise<string> {
  if (!siteFiles(input.diff).length) return "";
  // The approval check is skipped on such a diff (branchSiteFiles), so say so rather than ask for pictures.
  if (input.staleBase) return "Website screenshots: the list below has apps/site/ files, but they may be main's, so Boss Man can't check the screenshots. If this ticket changes the website, open its Chromium and WebKit screenshots yourself before approving.\n\n";
  const images = await loadSiteShots(db, input.ticketId, input.companyId, input.ticketCreatedAt);
  const counting = countingSiteShots(images);
  const missing = missingSiteSlots(images);
  const openedIds = await openedImageIds(
    db,
    input.companyId,
    input.reviewerAgentId,
    counting.map((c) => c.shot.id),
  );

  const lines: string[] = ["Website screenshots (apps/site/ change — approving requires opening every listed screenshot with open_attachment):"];
  for (const c of counting) {
    const desc = c.shot.caption ? `${c.shot.name} (${c.shot.caption})` : c.shot.name;
    const status = openedIds.has(c.shot.id) ? "opened" : "NOT YET OPENED";
    lines.push(`- [${slotLabel(c.slot)}] ${desc} — open_attachment id="${c.shot.id}" (${status})`);
  }
  if (missing.length) {
    lines.push(`Missing required slots: ${missing.map(slotLabel).join("; ")} (request changes so the author attaches them).`);
  }
  return `${lines.join("\n")}\n\n`;
}
