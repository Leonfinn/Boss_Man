// The one function that moves a ticket between states (DR-047 points 1 and 2, BOS-298 step 13).
// set_ticket_state, the owner's move and updateTicket all come through here, so the rules (the column,
// the WIP limit, the field rules, the history line, the merge line's "left" event and the steps that follow
// a real change) can't drift apart again. Wakes stay with the callers: they differ by cause.
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { SystemState } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, ticketMessages, tickets, workflowColumns } from "../db/schema.js";
import { record } from "./activity.js";
import { agentWipHold, cantMoveSql, countWip, inHandHold, wasStarted } from "./agent-wip.js";
import { lineEvent } from "./merge-line.js";
import { clearCeoCheckWatch, clearLiveFixTrusted } from "./ceo-check-watch.js";
import { tellOnce } from "./tell-once.js";
import { WorkError } from "./ticket-links.js";
import { milestoneActorFor, prepareTicketMilestones, syncMilestoneDone, syncMilestoneMembership } from "./milestone-history.js";
// A cycle (watching-state → ticket-transition → here), used only inside functions, so it is safe at load time.
import { ensureWatchingColumn } from "./watching-state.js";

export type TicketRow = typeof tickets.$inferSelect;

/** Moving a merged no-code ticket back into one of these clears the stale mark (BOS-532). Review is left to review.ts: only a commit there is real code work. */
const REOPEN_STATES = new Set<SystemState>(["ready", "in_progress"]);

/** BOS-4900: refused when an agent or Boss Man tries to hand in a plan-first ticket whose plan is not approved. */
export const PLAN_APPROVAL_REFUSAL = "This ticket is plan-first and its plan is not approved. Submit the plan and wait for the answer before handing the work in.";
/** BOS-4900: activity kind written once when Boss Man's own move into review is refused for missing plan approval. */
export const PLAN_APPROVAL_REFUSED_KIND = "plan_approval_refused";
/** BOS-4900: wake reason when Boss Man tells an assignee its automatic move into review was refused for missing plan approval. */
export const PLAN_APPROVAL_WAKE_REASON = "plan approval needed";
const PLAN_HAND_IN_FROM = new Set<SystemState>(["backlog", "ready", "in_progress", "blocked"]);

/**
 * BOS-4900: true when a move into review or done must be refused because the ticket is plan-first and its plan
 * is not approved. Applies from backlog, ready, in_progress, blocked, or done with outcome cancelled (tickets
 * already in review or watching, or already completed, can still finish), only for an agent's move (`opts.by`)
 * or Boss Man's own (`opts.internal`), and never for a cancel (to done with cancelled outcome, or a note-only
 * edit on a cancelled ticket).
 */
export function needsPlanApproval(
  t: { planFirst: boolean; planApprovedAt: Date | null; systemState: SystemState; outcome?: string | null },
  target: SystemState,
  opts: { by?: string | null; internal?: boolean; outcome?: "completed" | "cancelled" },
): boolean {
  if (!t.planFirst || t.planApprovedAt || (!opts.by && !opts.internal)) return false;
  const fromHandIn = PLAN_HAND_IN_FROM.has(t.systemState) || (t.systemState === "done" && t.outcome === "cancelled");
  if (!fromHandIn) return false;
  if (target === "review") return true;
  if (target === "done") {
    const nextOutcome = opts.outcome ?? (t.systemState === "done" ? t.outcome : null) ?? "completed";
    return nextOutcome !== "cancelled";
  }
  return false;
}

/** BOS-4900: true when an error from moveTicket is the plan-approval refusal. */
export function isPlanApprovalError(err: unknown): err is WorkError {
  return err instanceof WorkError && err.status === 409 && err.field === "planFirst";
}

export type PlanMoveWake = (agentId: string, input: { ticketId: string; reason: string; note: string; priority?: number }) => Promise<unknown>;

/**
 * BOS-4900: ticket ids (from `ticketIds`) where Boss Man already recorded a refused internal move into review
 * for missing plan approval, so a sweep skips them on later passes instead of repeating work.
 */
export async function planMoveRefusedIds(db: Db, ticketIds: string[]): Promise<Set<string>> {
  if (!ticketIds.length) return new Set();
  const rows = await db
    .select({ ticketId: activity.ticketId })
    .from(activity)
    .where(and(inArray(activity.ticketId, ticketIds), eq(activity.kind, PLAN_APPROVAL_REFUSED_KIND)));
  return new Set(rows.map((r) => r.ticketId).filter((id): id is string => !!id));
}

/**
 * BOS-4900: when Boss Man's own move into review is refused because the ticket is plan-first with no approved plan,
 * tell the ticket (activity, system message, state note) and its assignee (one wake) why, once per ticket.
 */
export async function notePlanMoveRefused(
  db: Db,
  ticket: { id: string; companyId: string; assigneeAgentId: string | null },
  opts: { source: string; at?: Date; wake?: PlanMoveWake; log?: (message: string) => void },
): Promise<boolean> {
  if ((await planMoveRefusedIds(db, [ticket.id])).has(ticket.id)) return false;
  const at = opts.at ?? new Date();
  const summary = `Boss Man could not move this ticket into review: ${PLAN_APPROVAL_REFUSAL}`;
  await record(db, { companyId: ticket.companyId, ticketId: ticket.id, kind: PLAN_APPROVAL_REFUSED_KIND, summary, detail: { source: opts.source }, at });
  await db.insert(ticketMessages).values({ companyId: ticket.companyId, ticketId: ticket.id, author: "system", text: summary, createdAt: at });
  await db
    .update(tickets)
    .set({ stateNote: `Waiting for plan approval: ${PLAN_APPROVAL_REFUSAL}`, stateNoteAt: at, stateNoteStaleAt: null })
    .where(and(eq(tickets.id, ticket.id), eq(tickets.planFirst, true), isNull(tickets.planApprovedAt)));
  if (ticket.assigneeAgentId && opts.wake) {
    const agentId = ticket.assigneeAgentId;
    await tellOnce(
      `plan approval refused ${opts.source} ${ticket.id}`,
      () => opts.wake!(agentId, { ticketId: ticket.id, reason: PLAN_APPROVAL_WAKE_REASON, priority: 2, note: `Boss Man tried to move this ticket into review, but refused it. ${PLAN_APPROVAL_REFUSAL}` }),
      opts.log,
    );
  }
  return true;
}

/**
 * The one refusal for a stale expected_version (R81, BOS-897), shared by set_ticket_state, assign_ticket,
 * update_ticket and updateTicket: it reads the ticket as it is now so the caller can decide again.
 * Scoped to the caller's company, so another company's ticket id reveals nothing.
 */
export async function staleVersionMessage(db: Db, companyId: string, ticketId: string, expected: number): Promise<string> {
  const [now] = await db
    .select({ state: tickets.systemState, version: tickets.version, changed: tickets.lastActivityAt, assignee: agents.name })
    .from(tickets)
    .leftJoin(agents, eq(agents.id, tickets.assigneeAgentId))
    .where(and(eq(tickets.id, ticketId), eq(tickets.companyId, companyId)));
  if (!now) return "No ticket with that ID in your company.";
  return `Nothing changed: the ticket changed since you last saw it (you had version ${expected}). It is now ${now.state}, assigned to ${now.assignee ?? "nobody"}, version ${now.version}, last changed ${now.changed.toISOString()}. Read it again with tickets, then decide.`;
}

/** What follows a real state change. Each is optional; the caller says what it wakes. */
export type MoveHooks = {
  /** BOS-4612: `deferDependents` skips releasing waiting tickets now, so a merge can record every ticket before any release. */
  onDone?: (ticket: TicketRow, opts?: { deferDependents?: boolean }) => unknown;
  /** Opens the review round (the reviews the tier requires are requested and the reviewers woken). */
  onReview?: (ticket: TicketRow) => unknown;
  onFeature?: (featureId: string) => unknown;
};

export type MoveOpts = {
  /** The agent making the move; left out for the owner or Boss Man. */
  by?: string | null;
  /** The states the move may start from; default any. A ticket in another state is refused with a 409. */
  from?: SystemState[];
  /** Refuse (409, with the ticket as it is now) when the version moved on. */
  expectedVersion?: number;
  /** Only a ticket of this company (an agent's scope); another company's id reads as "no such ticket". */
  companyId?: string;
  outcome?: "completed" | "cancelled";
  /** Only with `to` blocked: until when it waits, and why. `null` clears. Left out leaves them as they are. */
  blockedUntil?: Date | null;
  blockedUntilReason?: string | null;
  /** Why, for the history line. */
  note?: string;
  /** Structured detail for the history row, such as Boss Man's own send-back mark (BOS-4636). */
  detail?: Record<string, unknown>;
  /** Skip the column's WIP limit (the owner's override, Boss Man's own moves). */
  overLimit?: boolean;
  /** Boss Man's own move (back from the merge): skips the no-code reopen rule. */
  internal?: boolean;
  /** "new" (default) opens a review round on a real move into review; "keep" leaves the round alone. */
  reviewRound?: "new" | "keep";
  /** A column of the ticket's board (or of `projectId`'s): the state follows the column and `to` is ignored. */
  columnId?: string;
  /** Move to this project's board, keeping the state (the caller has checked it). Skips the WIP limit. */
  projectId?: string;
  /** Other columns of the ticket to write in the same guarded statement (title, note, assignee, ...). */
  fields?: Partial<typeof tickets.$inferInsert>;
  hooks?: MoveHooks;
  now?: Date;
};

/** `held`: the agent's WIP limit kept a new start in Ready (the "Waiting:" note, also written on the ticket); `urgentOver`: an urgent ticket started over the limit. */
export type MoveResult = { ticket: TicketRow; before: TicketRow; changed: boolean; held: string | null; urgentOver: boolean };

/**
 * Moves a ticket to `to` (null keeps its state, for a note or field edit) and writes everything that goes
 * with it, in order: one guarded UPDATE (id, version, the allowed from-states); the column (kept when the
 * state is unchanged, DR-010; else the first column for the state, with the WIP limit); the field rules;
 * one history line; the merge line's "left" event when it leaves review; and, only when the state really
 * changed, the done steps, the review round and the feature sync.
 */
export async function moveTicket(db: Db, ticketId: string, to: SystemState | null, opts: MoveOpts = {}): Promise<MoveResult> {
  const write = () => writeMove(db, ticketId, to, opts);
  // From the limit checks to the write, one start of a company at a time: two starts must not both take the last place.
  // Only a move that may start work waits. A held review's release moves to Ready inside a transaction, which the start in front may itself be waiting for.
  const mayStart = to === "in_progress" || to === "review" || opts.columnId !== undefined;
  const [ref] = mayStart ? await db.select({ companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, ticketId)) : [];
  const { t, updated, target, changed, held, urgentOver, at } = await (ref ? inTurn(ref.companyId, write) : write());
  if (changed) {
    const until = (target === "blocked" || target === "backlog") && updated.blockedUntil && opts.blockedUntil ? ` (until ${updated.blockedUntil.toISOString().slice(0, 16).replace("T", " ")} UTC${updated.blockedUntilReason ? `: ${updated.blockedUntilReason}` : ""})` : "";
    await record(db, { companyId: t.companyId, agentId: opts.by ?? undefined, ticketId: t.id, kind: "state", summary: `${t.systemState} -> ${target}${opts.note?.trim() ? `: ${opts.note.trim()}` : ""}${until}${urgentOver ? " (kept place: started over the usual work limit)" : ""}`, detail: opts.detail ?? null, at });
    // Out of review without a merge (sent back, cancelled, closed by hand) ends its pass through the merge line (BOS-769).
    // A merge records "merged" first, and an unapproved ticket was never in the line, so lineEvent writes nothing for either.
    if (t.systemState === "review") await lineEvent(db, t, { event: "left", to: target }, at);
    if (target === "done") {
      await clearCeoCheckWatch(db, t.id).catch(() => undefined);
      await clearLiveFixTrusted(db, t.id).catch(() => undefined);
      await opts.hooks?.onDone?.(updated);
    }
    if (target === "review" && (opts.reviewRound ?? "new") === "new") await opts.hooks?.onReview?.(updated);
  }

  // A task of the feature started, finished, reopened, moved or was added: the feature's status may need to follow.
  if (opts.hooks?.onFeature) for (const fid of new Set([t.featureId, updated.featureId])) if (fid) await opts.hooks.onFeature(fid);
  return { ticket: updated, before: t, changed, held, urgentOver };
}

// lost on restart, harmless because a restart ends every waiting move too; only one server writes (a standby refuses writes).
const turns = new Map<string, Promise<unknown>>();

function inTurn<T>(companyId: string, fn: () => Promise<T>): Promise<T> {
  const prev = turns.get(companyId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  turns.set(companyId, run.catch(() => undefined));
  return run;
}

async function writeMove(db: Db, ticketId: string, to: SystemState | null, opts: MoveOpts) {
  const at = opts.now ?? new Date();
  const [t] = await db.select().from(tickets).where(opts.companyId ? and(eq(tickets.id, ticketId), eq(tickets.companyId, opts.companyId)) : eq(tickets.id, ticketId));
  if (!t) throw new WorkError(404, opts.companyId ? "No ticket with that ID in your company." : "No such ticket.");
  if (opts.expectedVersion !== undefined && t.version !== opts.expectedVersion) throw new WorkError(409, await staleVersionMessage(db, t.companyId, ticketId, opts.expectedVersion));
  if (opts.from && !opts.from.includes(t.systemState)) throw new WorkError(409, `It is ${t.systemState}, so it can't be moved from there.`);

  // The column: an explicit one, else the first for the state, else (state unchanged) where it is (DR-010).
  const boardId = opts.projectId ?? t.projectId;
  const readCols = () => db.select().from(workflowColumns).where(eq(workflowColumns.projectId, boardId)).orderBy(asc(workflowColumns.position));
  let cols = opts.columnId || (to && to !== t.systemState) || opts.projectId ? await readCols() : [];
  // DR-080: a board from before the Watching state gets its column on the first move there, not a 422.
  if (to === "watching" && !opts.columnId && cols.length && !cols.some((c) => c.systemState === "watching") && (await ensureWatchingColumn(db, boardId))) cols = await readCols();
  let target: SystemState = to ?? t.systemState;
  let columnId: string | null = t.columnId;
  if (opts.columnId) {
    const col = cols.find((c) => c.id === opts.columnId);
    if (!col) throw new WorkError(422, "That column isn't on this project's board.");
    target = col.systemState;
    columnId = col.id;
  } else if (cols.length && (target !== t.systemState || opts.projectId)) {
    const col = cols.find((c) => c.systemState === target);
    if (!col) throw new WorkError(422, "That column isn't on this project's board.");
    columnId = col.id;
  }
  // BOS-4900: an agent or Boss Man cannot hand in a plan-first ticket whose plan is not approved.
  if (needsPlanApproval(t, target, opts)) throw new WorkError(409, PLAN_APPROVAL_REFUSAL, "planFirst");
  // The agent's own limit (BOS-1029): a new start (backlog or ready -> in progress) of an agent at its limit waits in Ready,
  // assigned, with a note saying why. Boss Man's own moves are held too; only the owner's override (overLimit, not internal) skips it.
  let held: string | null = null;
  let urgentOver = false;
  let nextUp = false;
  // BOS-4466: a ticket never started is a new start whichever column it comes from, and going straight to Review starts it too.
  const fromQueue = t.systemState === "backlog" || t.systemState === "ready";
  const unstarted = target !== t.systemState && (target === "in_progress" || target === "review") && !(await wasStarted(db, t.id));
  const gated = !(opts.overLimit && !opts.internal) && !opts.projectId;
  let keptPlace = false;
  if (gated && target === "review" && unstarted) {
    const r = await inHandHold(db, t);
    if (r.hold) throw new WorkError(409, r.hold.reason);
    keptPlace = r.keptPlace;
  }
  if (gated && target === "in_progress" && (fromQueue || unstarted)) {
    const r = await agentWipHold(db, t, { by: opts.by, starting: true });
    urgentOver = r.urgentOver;
    keptPlace = r.keptPlace;
    if (r.hold) {
      nextUp = r.hold.scope === "next_up" && !r.hold.second;
      const ready = t.systemState === "ready" ? { id: t.columnId } : (await db.select().from(workflowColumns).where(and(eq(workflowColumns.projectId, boardId), eq(workflowColumns.systemState, "ready"))).orderBy(asc(workflowColumns.position)))[0];
      if (!ready) throw new WorkError(422, "That column isn't on this project's board.");
      held = r.hold.reason;
      target = "ready";
      columnId = ready.id ?? null;
    }
  }
  if (columnId && columnId !== t.columnId && !opts.overLimit && !opts.projectId && !held) {
    const col = cols.find((c) => c.id === columnId);
    if (col?.wipLimit != null) {
      // The same counting rule as the agent's limit: tickets in this column and state, not counting this one.
      const inCol = await countWip(db, and(eq(tickets.columnId, col.id), eq(tickets.systemState, col.systemState), col.systemState === "in_progress" ? sql`not ${cantMoveSql}` : undefined), t.id);
      if (inCol >= col.wipLimit) throw new WorkError(409, `"${col.name}" is at its limit of ${col.wipLimit}.`);
    }
  }

  // The field rules.
  const changed = target !== t.systemState;
  const fields: Partial<typeof tickets.$inferInsert> = { ...opts.fields };
  if (keptPlace) fields.keptPlace = true;
  if (held) Object.assign(fields, { stateNote: held, stateNoteAt: at, stateNoteStaleAt: null });
  else if (target === "in_progress" && fields.stateNote === undefined && t.wipHeldAt) fields.stateNote = null;
  // The hold is a field, so a later state note can't erase it (BOS-1180): set when held, kept while the ticket stays in Ready, cleared on leaving it.
  if (held) fields.wipHeldAt = t.systemState === "ready" && t.wipHeldAt ? t.wipHeldAt : at; // the first hold's time, so "held for 30 minutes" isn't reset by each refusal
  else if (target !== "ready") fields.wipHeldAt = null;
  // "Next up" (BOS-1908): the one marked hold. A ticket that stays in Ready keeps it; a second hold (waiting behind the Next up) is not marked.
  if (nextUp) fields.nextUpAt = t.systemState === "ready" && t.nextUpAt ? t.nextUpAt : at;
  else if (target !== "ready" || held) fields.nextUpAt = null;
  // "Being checked" (BOS-1906) is a mark on a ticket in review; any move out of review ends it.
  if (target !== "review" && t.checkHoldAt && fields.checkHoldAt === undefined) fields.checkHoldAt = null;
  // "Held before review" (BOS-3884) is the same kind of mark; leaving review ends it.
  if (target !== "review" && t.reviewHeldAt && fields.reviewHeldAt === undefined) fields.reviewHeldAt = null;
  if (t.noCode && t.mergeCommit && !opts.internal && fields.noCode === undefined && changed && REOPEN_STATES.has(target)) fields.noCode = false;
  const set: Partial<typeof tickets.$inferInsert> = {
    ...fields,
    systemState: target,
    columnId,
    outcome: target === "done" ? (opts.outcome ?? (t.systemState === "done" ? t.outcome : null) ?? "completed") : null,
    ...(target === "done" ? { monitorAt: null, monitorOutside: null } : {}),
    // BOS-2997: Backlog takes the re-check date too (the sweep wakes the assignee when it passes). A date left over from a
    // Blocked stay is dropped on the way into Backlog, so it can never fire a wake nobody asked for.
    ...((target === "blocked" || target === "backlog") && opts.blockedUntil !== undefined
      ? { blockedUntil: opts.blockedUntil, blockedUntilReason: opts.blockedUntil ? (opts.blockedUntilReason ?? null) : null }
      : target === "backlog" && t.systemState !== "backlog" && t.blockedUntil
        ? { blockedUntil: null, blockedUntilReason: null }
        : {}),
    lastActivityAt: at,
  };
  // The version and the allowed states go in the same statement as the write, so nothing changes if another write landed after the read above.
  const save = (writer: Db) => writer
    .update(tickets)
    .set(set)
    .where(and(eq(tickets.id, ticketId), opts.companyId ? eq(tickets.companyId, opts.companyId) : undefined, opts.expectedVersion === undefined ? undefined : eq(tickets.version, opts.expectedVersion), opts.from ? inArray(tickets.systemState, opts.from) : undefined))
    .returning();
  // Keep the guarded write and its history together. Hooks below can start other work
  // and must only see a committed move. Read the previous links under the ticket lock.
  const affectsScope = fields.milestoneId !== undefined || fields.featureId !== undefined ||
    (changed && (target === "done" || t.systemState === "done")) || set.outcome !== t.outcome;
  const [updated] = affectsScope ? await db.transaction(async (tx) => {
    const [before] = await tx.select().from(tickets).where(eq(tickets.id, ticketId)).for("update");
    const ids = before ? await prepareTicketMilestones(tx, before, {
      milestoneId: set.milestoneId === undefined ? before.milestoneId : set.milestoneId,
      featureId: set.featureId === undefined ? before.featureId : set.featureId,
    }) : [];
    const rows = await save(tx);
    if (before && rows[0]) {
      await syncMilestoneMembership(tx, ids, at, milestoneActorFor(opts.by, opts.internal));
      await syncMilestoneDone(tx, ids, at);
    }
    return rows;
  }) : await save(db);
  if (!updated) {
    if (opts.expectedVersion !== undefined) throw new WorkError(409, await staleVersionMessage(db, t.companyId, ticketId, opts.expectedVersion));
    throw new WorkError(409, "The ticket changed while it was being moved. Read it again, then decide.");
  }
  return { t, updated, target, changed, held, urgentOver, at };
}
