// BOS-4147: DB and diff reads behind the apps/site/ per-engine screenshot gate at move-to-review, review diff, and
// review approval; the pure rules live in site-shots-gate.ts. Mirrors render-check-move.ts: a project without a repo,
// or a diff the runner cannot supply, skips cleanly so a runner outage cannot freeze moves or reviews.
import { and, asc, eq, inArray, like, min } from "drizzle-orm";
import type { WorkspaceDiff } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { projects, ticketImageOpens, ticketImages, tickets, ticketTransitions } from "../db/schema.js";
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

async function loadSiteShots(db: Db, ticketId: string, companyId: string, ticketCreatedAt: Date): Promise<SiteShotFacts[]> {
  // Same start bound as render-check-move.ts: first in_progress transition, falling back to ticket creation.
  const [started] = await db
    .select({ at: min(ticketTransitions.at) })
    .from(ticketTransitions)
    .where(and(eq(ticketTransitions.ticketId, ticketId), eq(ticketTransitions.toState, "in_progress")));
  const since = started?.at ? new Date(started.at) : ticketCreatedAt;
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
    sinceStart: r.createdAt.getTime() >= since.getTime(),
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
  const d = await review.diff(input.ticketId, input.companyId).catch(() => null);
  if (!d) return { skipped: true };
  const files = siteFiles(d);
  if (!files.length) return {};
  const images = await loadSiteShots(db, input.ticketId, input.companyId, t.createdAt);
  const refusal = siteShotsMoveRefusal({ files, images });
  return refusal ? { refusal, site: true } : { site: true };
}

export async function siteReviewCheck(
  db: Db,
  review: DiffReads,
  input: { ticketId: string; companyId: string; reviewerAgentId: string },
): Promise<string | null> {
  const [t] = await db
    .select({ url: projects.repoUrl, createdAt: tickets.createdAt })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(and(eq(tickets.id, input.ticketId), eq(tickets.companyId, input.companyId)));
  if (!t?.url) return null;
  const d = await review.diff(input.ticketId, input.companyId).catch(() => null);
  if (!d) return null;
  const files = siteFiles(d);
  if (!files.length) return null;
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
  input: { ticketId: string; companyId: string; ticketCreatedAt: Date; reviewerAgentId: string | null; files: readonly string[] },
): Promise<string> {
  const files = siteFiles({ files: input.files.map((path) => ({ path, added: 0, removed: 0 })) });
  if (!files.length) return "";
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
