// DR-080 (BOS-3108): merged work waiting on its after-merge checks is in its own state, "watching", not in Blocked.
// Migration 0217 only adds the enum value (docs/10-migrations.md rule 5); this file does the rest after boot (rule 6):
// - ensureWatchingColumns: every board without a Watching column gets one, right after its Blocked column.
// - watchingPlan / moveToWatching: the tickets that should be watching and the move itself. Run on every eventChecks
//   sweep, so today's rows move once after the update and any path that still leaves a merged watch in Blocked or In
//   progress is corrected within a pass. Idempotent: a second pass finds nothing.
// - watchingViolations: the agreement rule as one query (no Blocked ticket is merged, or checks a merged build).
//
// Which tickets should be watching (the DR-080 table):
// - merged (merge_commit set), not done, in Blocked or In progress, with an after-merge criterion not yet reported;
// - a check ticket (checks_ticket_id) whose build is merged and not cancelled, in Ready, In progress or Blocked.
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { failedAfterMerge, unreportedAfterMerge, type SystemState } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { projects, tickets, workflowColumns } from "../db/schema.js";
import { record } from "./activity.js";
import { systemMoveTicket } from "./ticket-transition.js";

export const WATCHING_MOVE_REASON = "Boss Man: merged and watching";
export const HANDBACK_REASON = "Boss Man: merged work never waits in Blocked, and nothing is left to watch: back to its assignee to close";
// watching: no (these are the states a ticket leaves for watching).
const MERGED_FROM: SystemState[] = ["blocked", "in_progress"];
const CHECK_FROM: SystemState[] = ["ready", "in_progress", "blocked"];
const BATCH = 50;

/** Adds a Watching column to one board that has none, right after its last Blocked column. Returns true when it added one. */
export async function ensureWatchingColumn(db: Db, projectId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    // One writer per board: the row lock keeps two passes from both adding a column.
    await tx.execute(sql`select id from ${projects} where id = ${projectId} for update`);
    const cols = await tx.select().from(workflowColumns).where(eq(workflowColumns.projectId, projectId)).orderBy(asc(workflowColumns.position));
    if (!cols.length || cols.some((c) => c.systemState === "watching")) return false;
    const blocked = cols.filter((c) => c.systemState === "blocked").at(-1);
    const position = blocked ? blocked.position + 1 : (cols.at(-1)!.position + 1);
    const names = new Set(cols.map((c) => c.name.trim().toLowerCase()));
    let name = "Watching";
    for (let i = 2; names.has(name.toLowerCase()); i++) name = `Watching ${i}`;
    await tx.update(workflowColumns).set({ position: sql`${workflowColumns.position} + 1` }).where(and(eq(workflowColumns.projectId, projectId), sql`${workflowColumns.position} >= ${position}`));
    await tx.insert(workflowColumns).values({ projectId, name, systemState: "watching", position, wipLimit: null });
    return true;
  });
}

/** Every board that has columns but no Watching column gets one. Returns how many were added. */
export async function ensureWatchingColumns(db: Db): Promise<number> {
  const missing = await db
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        sql`exists (select 1 from ${workflowColumns} c where c.project_id = ${projects.id})`,
        sql`not exists (select 1 from ${workflowColumns} c where c.project_id = ${projects.id} and c.system_state = 'watching')`,
      ),
    );
  let added = 0;
  for (const p of missing) if (await ensureWatchingColumn(db, p.id)) added++;
  return added;
}

export type WatchingPlan = {
  /** The tickets to move, with the state each is in now. */
  moves: { id: string; companyId: string; from: SystemState; why: "merged" | "check" | "handback" }[];
  /** Per company: Blocked, In progress and Watching now, and after the moves. */
  counts: Map<string, { before: StateCounts; after: StateCounts }>;
};
type StateCounts = { blocked: number; in_progress: number; watching: number };

/** Read-only: the tickets that should be watching and are not, and what the counts would be after the move. */
export async function watchingPlan(db: Db): Promise<WatchingPlan> {
  const merged = await db
    .select({ id: tickets.id, companyId: tickets.companyId, state: tickets.systemState, criteria: tickets.acceptanceCriteria, note: tickets.stateNote })
    .from(tickets)
    .where(and(or(isNotNull(tickets.mergeCommit), and(eq(tickets.noCode, true), isNotNull(tickets.mergedAt))), inArray(tickets.systemState, MERGED_FROM), isNull(tickets.outcome)));
  const build = sql`(select (b.merge_commit is not null or (b.no_code = true and b.merged_at is not null)) and b.outcome is distinct from 'cancelled' from ${tickets} b where b.id = ${tickets.checksTicketId})`;
  const checks = await db
    .select({ id: tickets.id, companyId: tickets.companyId, state: tickets.systemState })
    .from(tickets)
    .where(and(isNotNull(tickets.checksTicketId), isNull(tickets.mergeCommit), inArray(tickets.systemState, CHECK_FROM), isNull(tickets.outcome), sql`${build} is true`));
  const watches = (t: (typeof merged)[number]) => unreportedAfterMerge(t.criteria, t.note).length > 0 && !failedAfterMerge(t.criteria, t.note).length;
  const moves: WatchingPlan["moves"] = [
    // A failed after-merge check is real work for its assignee (the end sweep hands it back), so it never moves here.
    ...merged.filter(watches).map((t) => ({ id: t.id, companyId: t.companyId, from: t.state, why: "merged" as const })),
    ...checks.map((t) => ({ id: t.id, companyId: t.companyId, from: t.state, why: "check" as const })),
    // Merged work never waits in Blocked: one with nothing left to watch (a failed check, or every check reported but
    // not closed) goes back to its assignee in In progress, so the agreement rule holds for old rows too.
    ...merged.filter((t) => t.state === "blocked" && !watches(t)).map((t) => ({ id: t.id, companyId: t.companyId, from: t.state, why: "handback" as const })),
  ];
  // not state: a local of this call, built and returned once.
  const counts = new Map<string, { before: StateCounts; after: StateCounts }>();
  const companies = [...new Set(moves.map((m) => m.companyId))];
  if (companies.length) {
    const rows = await db
      .select({ companyId: tickets.companyId, state: tickets.systemState, n: sql<number>`count(*)::int` })
      .from(tickets)
      .where(and(inArray(tickets.companyId, companies), inArray(tickets.systemState, ["blocked", "in_progress", "watching"])))
      .groupBy(tickets.companyId, tickets.systemState);
    for (const c of companies) {
      const before: StateCounts = { blocked: 0, in_progress: 0, watching: 0 };
      for (const r of rows) if (r.companyId === c) before[r.state as keyof StateCounts] = Number(r.n);
      const after = { ...before };
      for (const m of moves) {
        if (m.companyId !== c) continue;
        if (m.from === "blocked" || m.from === "in_progress") after[m.from]--;
        after[m.why === "handback" ? "in_progress" : "watching"]++;
      }
      counts.set(c, { before, after });
    }
  }
  return { moves, counts };
}

/**
 * Moves the planned tickets to watching, in batches, each through Boss Man's own move (guarded on its state, so a
 * ticket that moved meanwhile is left alone). Writes one activity row per company with the counts. Returns how many moved.
 */
export async function moveToWatching(db: Db, plan: WatchingPlan, opts: { now?: () => Date; log?: (line: string) => void } = {}): Promise<number> {
  if (!plan.moves.length) return 0;
  const now = opts.now ?? (() => new Date());
  await ensureWatchingColumns(db);
  // not state: a local count for this call's activity rows.
  const moved = new Map<string, number>();
  for (let i = 0; i < plan.moves.length; i += BATCH) {
    for (const m of plan.moves.slice(i, i + BATCH)) {
      const back = m.why === "handback";
      const r = await systemMoveTicket(db, { ticketId: m.id, from: [m.from], to: back ? "in_progress" : "watching", reason: back ? HANDBACK_REASON : WATCHING_MOVE_REASON, now: now() });
      if (r) moved.set(m.companyId, (moved.get(m.companyId) ?? 0) + 1);
    }
  }
  for (const [companyId, n] of moved) {
    const c = plan.counts.get(companyId);
    const words = c ? ` Blocked ${c.before.blocked} → ${c.after.blocked}, In progress ${c.before.in_progress} → ${c.after.in_progress}, Watching ${c.before.watching} → ${c.after.watching}.` : "";
    await record(db, { companyId, kind: "watching_moved", summary: `Moved ${n} merged ${n === 1 ? "ticket" : "tickets"} out of Blocked or In progress: to Watching while after-merge checks are unreported, else back to its assignee.${words}`, detail: { moved: n, ...(c ? { before: c.before, after: c.after } : {}) } });
    opts.log?.(`watching-state: moved ${n} ticket(s) of company ${companyId} to watching`);
  }
  return [...moved.values()].reduce((a, b) => a + b, 0);
}

/** One sweep pass: columns first, then the moves. Then the agreement rule, logged if anything still breaks it. */
export async function watchingSweep(db: Db, opts: { now?: () => Date; log?: (line: string) => void } = {}): Promise<number> {
  await ensureWatchingColumns(db);
  const n = await moveToWatching(db, await watchingPlan(db), opts);
  const left = await watchingViolations(db);
  if (left.length) opts.log?.(`watching-state: ${left.length} Blocked ticket(s) are merged or check a merged build: ${left.slice(0, 10).join(", ")}`);
  return n;
}

/** set_ticket_state's refusal of Blocked for merged work, or a check whose build merged (DR-080). */
export const MERGED_BLOCKED_REFUSAL =
  "This ticket has merged (or the build it checks has), so it never waits in Blocked: Boss Man keeps it in Watching until its after-merge checks are reported, and closes it at the watch end as not observed (not a fail) if nothing is. Report a check as \"N pass: <what you saw>\" or \"N fail: <why>\" and move it to done; for a check that needs a later event, use state watching with watching_for (one line), watch_until and either watch_trigger (an event Boss Man records) or watch_outside (what Boss Man cannot see).";

/** set_ticket_state's refusal of Watching for anything else (DR-080). */
export const WATCHING_REFUSAL =
  "Only Boss Man puts a ticket in Watching: it is for merged work with after-merge checks still to report, or a check ticket whose build has merged. This ticket is neither. If it waits on something, use Blocked with a waits-on link, an open card or a date at most 3 days ahead; for a longer wait, Backlog with a re-check date.";

/** BOS-4626: a ticket whose approved work landed: a code merge, or a no-code ticket with mergedAt recorded. */
const landedSql = sql`(${tickets.mergeCommit} is not null or (${tickets.noCode} = true and ${tickets.mergedAt} is not null))`;

/** BOS-3707: set_ticket_state's refusal of a watch that names neither the event that wakes it nor an outside reason. */
export const WATCH_NAMES_NOTHING =
  "A watch names what wakes it. Give watching_for (one line) with watch_trigger (an event Boss Man records: gate_ci_failed, github_main_failed, host_script_live, server_update or runner_update) or with watch_outside (one line on what Boss Man cannot see, such as a panel only the owner can open). Words in watching_for never wake you, and a time alone is not a reason. If nothing Boss Man can record or cannot see settles it, report the criteria and finish the watch instead.";

const buildMerged = (checksTicketId: unknown) => sql`exists (select 1 from ${tickets} b where b.id = ${checksTicketId} and (b.merge_commit is not null or (b.no_code = true and b.merged_at is not null)) and b.outcome is distinct from 'cancelled')`;

/** True for a merged ticket, or a check ticket whose build merged and was not cancelled: never Blocked (DR-080). */
export async function mergedOrChecksMerged(db: Db, ticketId: string): Promise<boolean> {
  const [t] = await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.id, ticketId), sql`(${landedSql} or ${buildMerged(tickets.checksTicketId)})`));
  return !!t;
}

/** The DR-080 rule for Watching: merged with an after-merge criterion unreported, or a check whose build merged. */
export async function watchingRule(db: Db, ticketId: string): Promise<"merged" | "check" | null> {
  const [t] = await db.select({ mergeCommit: tickets.mergeCommit, mergedAt: tickets.mergedAt, noCode: tickets.noCode, criteria: tickets.acceptanceCriteria, note: tickets.stateNote, checksTicketId: tickets.checksTicketId, built: sql<boolean>`${buildMerged(tickets.checksTicketId)}` }).from(tickets).where(eq(tickets.id, ticketId));
  if (!t) return null;
  if (t.mergeCommit || (t.noCode && t.mergedAt)) return unreportedAfterMerge(t.criteria, t.note).length ? "merged" : null;
  return t.checksTicketId && t.built ? "check" : null;
}

/**
 * The same two rules for the owner's own moves (state route, bulk move, Board drag by column), so the agreement holds
 * whoever moves the ticket: Blocked is refused for merged work, Watching for anything the rule doesn't cover. Null = allowed.
 */
export async function ownerMoveRefusal(db: Db, ticketId: string, to: { state?: SystemState; columnId?: string }): Promise<string | null> {
  let state = to.state;
  if (to.columnId) {
    const [col] = await db.select({ s: workflowColumns.systemState }).from(workflowColumns).where(eq(workflowColumns.id, to.columnId));
    state = col?.s ?? state;
  }
  const [t] = await db.select({ s: tickets.systemState }).from(tickets).where(eq(tickets.id, ticketId));
  if (!t || !state || state === t.s) return null;
  if (state === "blocked" && (await mergedOrChecksMerged(db, ticketId))) return MERGED_BLOCKED_OWNER;
  if (state === "watching" && !(await watchingRule(db, ticketId))) return WATCHING_OWNER;
  return null;
}
export const MERGED_BLOCKED_OWNER = "This ticket has merged (or the build it checks has), so it goes in Watching, not Blocked: Boss Man closes it when its after-merge checks are reported, or at the watch end.";
export const WATCHING_OWNER = "Watching is only for merged work with after-merge checks still to report, or a check of a merged build; this ticket is neither.";

/**
 * The DR-080 agreement rule: ids of Blocked tickets that are merged, or are check tickets whose build merged and was not
 * cancelled. It should always be empty; the agreement test asserts it after every path that reaches a merge.
 */
export async function watchingViolations(db: Db, companyId?: string): Promise<string[]> {
  const rows = await db
    .select({ id: tickets.id })
    .from(tickets)
    .where(
      and(
        eq(tickets.systemState, "blocked"),
        companyId ? eq(tickets.companyId, companyId) : undefined,
        sql`(${landedSql} or ${buildMerged(tickets.checksTicketId)})`,
      ),
    );
  return rows.map((r) => r.id);
}
