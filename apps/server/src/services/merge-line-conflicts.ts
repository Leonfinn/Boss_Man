// Two read-only warnings about work on the same code (BOS-1411, from the 13 Nov cock-up answer):
//
//  1. Plan overlap: when a plan is approved, its "Files" list is compared with the files of other open work
//     (urgent, in progress or in review). A match names those tickets and suggests a waits-on link. Only text.
//  2. Real conflicts: before the owner's sign-off card is raised, and when a ticket is marked urgent, the
//     runner runs `git merge-tree` of this branch against each approved branch in the merge line. A real
//     conflict (not merely a shared file) adds one line to the card and to the CEO's brief.
//
// Nothing here links tickets, holds a card or changes a merge. The words a note ends with are waits-on advice
// (the same suggestion the CEO would make by hand), so the two warnings and the tools tell one story.
import { and, desc, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { activity, ticketDependencies, tickets } from "../db/schema.js";
import { sharedWithOpenTickets, type BranchOverlap } from "./branch-overlaps.js";
import { MERGE_LINE_KIND } from "./merge-line.js";
import { ticketBlockerFinished } from "./ticket-links.js";

type Ticket = typeof tickets.$inferSelect;

const PLAN_CHARS = 20_000;
const LINE_CHARS = 2_000;
const MAX_PATH = 240;

/**
 * The plans' "Files" list, as the plan writes it. A plan names its files in one of a few shapes:
 * "## Files" (or "**Files:**") followed by bullets or a separated list, or "Files: a.ts, b.ts". Only the file
 * names are read; anything that doesn't look like a repo path is dropped, so chatter under the heading adds no
 * false matches. Empty when the plan names no files.
 */
export function planFiles(plan: string | null | undefined): string[] {
  if (!plan?.trim()) return [];
  // Bounded input (BOS-1529): the regexes below slow with the square of a long run of text with no separators, and
  // this runs on the server's main thread. Read the first PLAN_CHARS of the plan and the first LINE_CHARS of each line.
  const lines = plan.slice(0, PLAN_CHARS).split(/\r?\n/).map((l) => l.slice(0, LINE_CHARS));
  const out: string[] = [];
  const takes = (text: string) => {
    for (const raw of text.split(/,|;|\s{2,}|\s+[-–—]\s+|\s+(?:and)\s+/)) {
      // A real path is at most 240 chars (checked again below); skip a longer segment before the regex runs on it.
      if (raw.length > MAX_PATH + 2) continue;
      const m = /`?([\w./-]*[\w-]\.[A-Za-z0-9]{1,10})`?/.exec(raw.trim());
      if (!m) continue;
      // A path in this repo, not a sentence: no spaces, and not a URL or a version.
      const p = m[1]!.replace(/^\.\//, "").replace(/^\/+/, "");
      if (/\s/.test(p) || /^https?:/i.test(raw.trim()) || !p.includes(".") || p.length > MAX_PATH) continue;
      if (!out.includes(p)) out.push(p);
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // One character class on each side (no adjacent `\s*` groups), so a whitespace-only line stays linear.
    const heading = /^[\s#*_]*(?:the\s+)?files[\s:*_]*(.*)$/i.exec(line);
    if (!heading) continue;
    const inline = heading[1]!.trim();
    if (inline) {
      // "Files: a.ts, b.ts" on one line.
      if (/^[:–—-]\s*$/.test(inline)) continue;
      takes(inline);
      continue;
    }
    // The list runs to the next heading or a blank line followed by a new heading.
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j]!;
      if (/^\s*#{1,6}\s+\S/.test(l) && !/^\s*#{1,6}\s*(?:the\s+)?files/i.test(l)) break;
      if (!l.trim()) continue;
      takes(l.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/, ""));
    }
    break;
  }
  return out;
}

export type PlanOverlap = BranchOverlap;

/**
 * The other open work whose files the plan shares (BOS-1411, warning 1). Files come from what each ticket's branch
 * recorded (`diffFiles`: on a move to review, an approval or a merge attempt), never from a runner call, so approving
 * a plan is still cheap and works with no runner connected. A ticket with no known files can't overlap. Lock and
 * generated files don't count (BOS-2179, one query and one list shared with the branch overlap warning).
 */
export async function planOverlaps(db: Db, t: Ticket, plan: string): Promise<PlanOverlap[]> {
  const mine = planFiles(plan);
  if (!mine.length) return [];
  return sharedWithOpenTickets(db, t, mine);
}

/**
 * The plan-approval note (warning 1). One sentence naming the other tickets and their shared files, then the
 * waits-on suggestion; empty when nothing overlaps. Never links anything: the agent or the CEO decides.
 */
export function planOverlapNote(overlaps: PlanOverlap[]): string {
  if (!overlaps.length) return "";
  const named = overlaps.slice(0, 5).map((o) => `${o.ref ? `${o.ref} "${o.title}"` : `"${o.title}"`} (${o.urgent ? "urgent, " : ""}${o.state === "review" ? "in review" : o.state === "blocked" ? "blocked" : "in progress"})`);
  const more = overlaps.length > named.length ? ` and ${overlaps.length - named.length} more` : "";
  const files = [...new Set(overlaps.flatMap((o) => o.files))].slice(0, 6).join(", ");
  return `Plan overlap: this plan's files (${files}) are also being changed by ${named.join(", ")}${more}. Nothing has been linked. If they should land first, add a waits-on link with update_ticket waitsOn (until merged), and agree the order with the CEO.`;
}

/**
 * BOS-4662: the line on the owner's sign-off card, the CEO's brief and the mark-urgent note. A conflict with a ticket
 * ahead in the merge queue warns that signing now will likely need signing again; one with a ticket waiting behind this
 * one (a same-files hold, a waits-on link, or a lower priority) says signing now is the right order.
 */
export function conflictNote(conflicts: Array<{ ref: string | null; title: string; order?: "ahead" | "behind" }>): string {
  if (!conflicts.length) return "";
  const listOf = (group: typeof conflicts) => {
    const names = group.map((c) => c.ref ?? `"${c.title}"`);
    return names.length === 1 ? names[0]! : names.length === 2 ? `${names[0]} and ${names[1]}` : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  };
  const ahead = conflicts.filter((c) => c.order !== "behind");
  const behind = conflicts.filter((c) => c.order === "behind");
  const parts: string[] = [];
  if (ahead.length) {
    const one = ahead.length === 1;
    parts.push(`Conflicts with ${listOf(ahead)}, which ${one ? "is" : "are"} ahead in the merge queue. If you sign now, ${one ? "it" : "they"}'ll likely need signing again after ${one ? `${listOf(ahead)} lands` : "they land"}.`);
  }
  if (behind.length) {
    const one = behind.length === 1;
    parts.push(`Conflicts with ${listOf(behind)}, which ${one ? "is" : "are"} waiting behind this ticket in the merge queue. Signing now is the right order: ${one ? "it merges" : "they merge"} after this one.`);
  }
  return parts.join(" ");
}

/** The server's last row for the ticket: is it in the merge line (approved and not merged or left)? */
export async function inMergeLine(db: Db, ticketId: string): Promise<{ inLine: boolean; approvedAt: Date | null }> {
  const [row] = await db
    .select({ at: activity.at, detail: activity.detail })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND)))
    .orderBy(desc(activity.at))
    .limit(1);
  const d = row?.detail as { event?: string } | null;
  const inLine = !!d && d.event !== "merged" && d.event !== "left";
  const [approved] = inLine
    ? await db
        .select({ at: activity.at })
        .from(activity)
        .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND), sql`${activity.detail}->>'event' = 'approved'`))
        .orderBy(desc(activity.at))
        .limit(1)
    : [];
  return { inLine, approvedAt: approved?.at ?? null };
}

/**
 * BOS-3414: true when a ticket that already has a merge on main (`mergedAt`, from its earlier pass through the line) was
 * approved again after that merge and has not landed again. Its stored merge commit is then the OLD merge: for work that
 * waits on this ticket "until merged" (the same-file hold), the merge it waits for has not happened. A ticket that is
 * landing right now (merge commit just stored, approval older than the merge) is not pending. With no merge time
 * recorded the answer is false: the stored commit counts as the merge, as before.
 */
export async function remergePending(db: Db, ticketId: string, mergedAt: Date | null): Promise<boolean> {
  if (!mergedAt) return false;
  const line = await inMergeLine(db, ticketId);
  return line.inLine && !!line.approvedAt && line.approvedAt.getTime() > mergedAt.getTime();
}

/**
 * Every ticket of the project that is approved and in the merge line right now, oldest approval first. That is all
 * approved work still waiting to land, not only what is already on main: members of the merge train, tickets
 * waiting for a train seat, ones held for the owner's sign-off, and approved work blocked on a waits-on link
 * (in review or blocked; the line's own last row says whether it is still in).
 */
export async function mergeLineApproved(
  db: Db,
  projectId: string,
  excludeId: string,
): Promise<Array<{ id: string; branch: string; number: number | null; at: Date; urgent: boolean | null; fixesLive: string | null; fixesMergeCheck: boolean; assigneeAgentId: string | null; state: string; mergeCommit: string | null; mergedAt: Date | null }>> {
  const rows = await db
    .select({
      id: tickets.id,
      branch: tickets.branch,
      number: tickets.number,
      state: tickets.systemState,
      urgent: tickets.urgent,
      fixesLive: tickets.fixesLive,
      fixesMergeCheck: tickets.fixesMergeCheck,
      assigneeAgentId: tickets.assigneeAgentId,
      mergeCommit: tickets.mergeCommit,
      mergedAt: tickets.mergedAt,
    })
    .from(tickets)
    // watching: no (DR-080): a watching ticket's branch has merged, so it can't conflict in the merge line.
    .where(and(eq(tickets.projectId, projectId), ne(tickets.id, excludeId), inArray(tickets.systemState, ["review", "blocked"]), isNotNull(tickets.branch)));
  const out: Array<{ id: string; branch: string; number: number | null; at: Date; urgent: boolean | null; fixesLive: string | null; fixesMergeCheck: boolean; assigneeAgentId: string | null; state: string; mergeCommit: string | null; mergedAt: Date | null }> = [];
  for (const r of rows) {
    if (!r.branch) continue;
    const line = await inMergeLine(db, r.id);
    if (line.inLine && line.approvedAt) out.push({ ...r, branch: r.branch, at: line.approvedAt });
  }
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}
