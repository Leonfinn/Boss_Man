// BOS-4580: a reviewer's request for changes stays open until the code changes or the author answers it in words.
// The move to review and overlap-return.ts both read this, so a released hold does not reopen reviews on the same head.
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { activity, agents, wakes } from "../db/schema.js";
import { record } from "./activity.js";
import { latestRows } from "./review-kinds.js";

export const CHANGES_ANSWERED_IN_WORDS_KIND = "changes_requested_answered_in_words";
export const NO_CODE_CHANGE_REASON_MIN = 10;
export const NO_CODE_CHANGE_REASON_MAX = 240;

export type OpenChangeRequest = {
  id: string;
  kind: string;
  reviewer: string | null;
  reviewerAgentId: string | null;
  head: string | null;
  notes: string | null;
};

/** Why a `noCodeChangeReason` is not acceptable, or null when it is. */
export function noCodeChangeReasonProblem(why: string): string | null {
  const t = why.trim();
  if (t.length < NO_CODE_CHANGE_REASON_MIN) return `noCodeChangeReason needs a reason of at least ${NO_CODE_CHANGE_REASON_MIN} characters: say why no code change is needed (e.g. "the missing write-up is added in the state note").`;
  if (/[\r\n]/.test(t)) return "noCodeChangeReason must be one line.";
  return null;
}

/** True when the newest round still has any request for changes not settled in words. */
export async function hasUnansweredChangeRequests(db: Db, ticketId: string): Promise<boolean> {
  return (await openChangeRequestsOnLatestRound(db, ticketId)).length > 0;
}

/** Requests for changes in the ticket's newest round that no word answer has settled. */
export async function openChangeRequestsOnLatestRound(db: Db, ticketId: string): Promise<OpenChangeRequest[]> {
  const rows = (await latestRows(db, ticketId)).filter((r) => r.status === "changes_requested");
  if (!rows.length) return [];
  const answered = await answeredRequestIds(db, ticketId, rows.map((r) => r.id));
  const open = rows.filter((r) => !answered.has(r.id));
  if (!open.length) return [];
  const reviewerIds = [...new Set(open.flatMap((r) => (r.reviewerAgentId ? [r.reviewerAgentId] : [])))];
  const names = reviewerIds.length ? await db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, reviewerIds)) : [];
  const byId = new Map(names.map((a) => [a.id, a.name]));
  return open.map((r) => ({
    id: r.id,
    kind: r.kind,
    reviewer: r.reviewerAgentId ? (byId.get(r.reviewerAgentId) ?? null) : null,
    reviewerAgentId: r.reviewerAgentId,
    head: r.head,
    notes: r.notes,
  }));
}

/** Requests for changes in the ticket's newest round on this head that no word answer has settled. */
export async function openChangeRequestsOnHead(db: Db, ticketId: string, head: string | null): Promise<OpenChangeRequest[]> {
  if (!head) return [];
  return (await openChangeRequestsOnLatestRound(db, ticketId)).filter((r) => r.head === head);
}

async function answeredRequestIds(db: Db, ticketId: string, requestIds: string[]): Promise<Set<string>> {
  if (!requestIds.length) return new Set();
  const wanted = new Set(requestIds);
  const rows = await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, CHANGES_ANSWERED_IN_WORDS_KIND)));
  const out = new Set<string>(); // not state: local to this call
  for (const r of rows) {
    const ids = (r.detail as { requestIds?: unknown } | null)?.requestIds;
    if (!Array.isArray(ids)) continue;
    for (const id of ids) if (typeof id === "string" && wanted.has(id)) out.add(id);
  }
  return out;
}

/** Records that the author answered these requests in words, so a later check does not hold the same head again. */
export async function recordChangesAnsweredInWords(
  db: Db,
  input: { companyId: string; ticketId: string; agentId?: string | null; head: string; reason: string; requests: OpenChangeRequest[]; at?: Date },
) {
  const reason = input.reason.trim();
  await record(db, {
    companyId: input.companyId,
    agentId: input.agentId ?? null,
    ticketId: input.ticketId,
    kind: CHANGES_ANSWERED_IN_WORDS_KIND,
    summary: `Review answered without a code change (still at commit ${input.head.slice(0, 8)}): ${reason}`,
    detail: { head: input.head, reason, requestIds: input.requests.map((r) => r.id) },
    at: input.at,
  });
}

/** True when an "unblocked" wake carries an answer or question the author must still receive (BOS-4580). */
function carriesAuthorAnswer(note: string | null): boolean {
  if (!note) return false;
  return /the answer was:/.test(note) || /This is the only time you are asked/.test(note);
}

/**
 * Drops queued or deferred unblocked wakes for the author on this ticket that are stale release notes, so an old release
 * note cannot overtake a review request. A wake carrying a card answer or the one-time "until done" question stays queued
 * unless `carryAnswers` is set: then it is dropped too and its note returned, so the review wake can carry it (BOS-4580).
 */
export async function dropQueuedUnblockedWakes(
  db: Db,
  agentId: string | null,
  ticketId: string,
  opts: { carryAnswers?: boolean } = {},
): Promise<{ dropped: number; carried: string[] }> {
  if (!agentId) return { dropped: 0, carried: [] };
  const rows = await db
    .select({ id: wakes.id, note: wakes.note })
    .from(wakes)
    .where(and(eq(wakes.agentId, agentId), eq(wakes.ticketId, ticketId), eq(wakes.reason, "unblocked"), inArray(wakes.status, ["queued", "deferred"]), isNull(wakes.runId)));
  const answers = rows.filter((r) => carriesAuthorAnswer(r.note));
  const drop = (opts.carryAnswers ? rows : rows.filter((r) => !carriesAuthorAnswer(r.note))).map((r) => r.id);
  if (!drop.length) return { dropped: 0, carried: [] };
  const updated = await db
    .update(wakes)
    .set({ status: "dropped", statusReason: "a reviewer asked for changes, so this older message is out of date; the author's review message lists the changes" })
    .where(inArray(wakes.id, drop))
    .returning({ id: wakes.id });
  return { dropped: updated.length, carried: opts.carryAnswers ? answers.flatMap((r) => (r.note ? [r.note] : [])) : [] };
}

/** The fixed closing sentence formatReviewComments adds to every review note. */
const REVIEW_REQUEST_CLOSING = "Address each comment, then move the ticket back to review with set_ticket_state.";

/** The open requests as lines for a refusal or note (BOS-4580 final wording). */
export function openChangeRequestsNote(requests: OpenChangeRequest[]): string {
  return requests
    .map((r) => {
      const kind = r.kind ? `${r.kind[0]!.toUpperCase()}${r.kind.slice(1)}` : r.kind;
      let text = r.notes?.trim() ?? "";
      if (text) {
        if (r.reviewer) text = text.replace(/^Review from [^\n]+: changes requested\.\s*/, "").trim();
        if (text.endsWith(REVIEW_REQUEST_CLOSING)) text = text.slice(0, -REVIEW_REQUEST_CLOSING.length).trim();
        if (text.length > 300) text = `${text.slice(0, 300)} … (cut here; the full review is on the ticket)`;
      }
      return `- ${kind} review${r.reviewer ? ` by ${r.reviewer}` : ""}${text ? `: ${text}` : ""}`;
    })
    .join("\n");
}
