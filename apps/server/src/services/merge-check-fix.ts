// BOS-4386: a ticket marked as the fix for the merge check (fixesMergeCheck) is the one thing every approved merge waits on, so
// marking it starts it: a ticket in Backlog goes to Ready, its assignee is woken at once (the mark also lets it past the agent's
// in-progress limit, see jumpsLimits in agent-wip.ts; past the work-in-hand limit only with the CEO's own mark, BOS-4466), and the
// CEO is told. Before this, a fix marked while in Backlog was never woken and the red banner on Decisions said "nobody is working
// on it" for hours (17 Dec, BOS-4381).
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, runs, settings, tickets, wakes } from "../db/schema.js";
import { agentWipHold, hasKeptMark, hasOpenPlanCard, runningOtherTicket } from "./agent-wip.js";
import { systemMoveTicket } from "./ticket-transition.js";
import { openBlockers, type OpenBlocker } from "./ticket-links.js";

/** The wake reason for the CEO; a waiting-class reason in wake-classes.ts. */
export const MERGE_FIX_MARKED_REASON = "merge fix marked";
/** The assignee's wake: the ordinary "assigned" one, which starts a ticket in Ready. */
const ASSIGNED_REASON = "assigned";
/** High priority: it is not held by quiet hours, and it is queued ahead of the assignee's ordinary work. */
const WAKE_PRIORITY = 3;
/** The sweep's least time between two starts of one fix's assignee, and the most starts in a day (the mark's own counts). */
export const MERGE_FIX_RETRY_MS = 15 * 60_000;
export const MERGE_FIX_STARTS_PER_DAY = 3;

type Wake = (agentId: string, input: { reason: string; note: string; ticketId?: string | null; causedByRunId?: string | null; priority?: number }) => Promise<unknown>;

const TOLD_KEY = (ticketId: string) => `merge_fix_told:${ticketId}`;

/** True when the CEO has not yet heard of this fix in this situation; kept in the database, so a restart doesn't repeat it. */
async function claimTold(db: Db, ticketId: string, situation: string): Promise<boolean> {
  const value = { situation };
  const won = await db
    .insert(settings)
    .values({ key: TOLD_KEY(ticketId), value })
    .onConflictDoUpdate({ target: settings.key, set: { value }, setWhere: sql`${settings.value}->>'situation' is distinct from ${situation}` })
    .returning({ key: settings.key });
  return won.length > 0;
}

/** The mark was cleared: a later mark of the same ticket is news again. */
export async function forgetMergeFix(db: Db, ticketId: string): Promise<void> {
  await db.delete(settings).where(eq(settings.key, TOLD_KEY(ticketId)));
}

async function waitWords(db: Db, companyId: string, blockers: OpenBlocker[]): Promise<string> {
  const [co] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, companyId));
  const names = blockers.map((b) =>
    b.kind === "decision" ? "an open card" : b.kind === "engagement" ? "an engagement that isn't signed off" : ((b.number != null ? ticketRef(co?.prefix, b.number) : null) ?? `"${b.title}"`),
  );
  return `waits on ${[...new Set(names)].join(" and ")}`;
}

/** Whether the sweep may wake this assignee again: none waiting, none in the last 15 minutes, under the day's cap. */
async function mayWakeAgain(db: Db, ticketId: string, agentId: string, at: Date): Promise<boolean> {
  const mine = and(eq(wakes.ticketId, ticketId), eq(wakes.agentId, agentId));
  const [waiting] = await db.select({ id: wakes.id }).from(wakes).where(and(mine, inArray(wakes.status, ["queued", "deferred"]))).limit(1);
  if (waiting) return false;
  const today = await db.select({ at: wakes.createdAt }).from(wakes).where(and(mine, eq(wakes.reason, ASSIGNED_REASON), gt(wakes.createdAt, new Date(at.getTime() - 86_400_000))));
  return today.length < MERGE_FIX_STARTS_PER_DAY && !today.some((w) => w.at.getTime() > at.getTime() - MERGE_FIX_RETRY_MS);
}

type Start = { ticketId: string; byAgentId: string | null; runId: string | null; sweepAt?: Date };

async function start(db: Db, wake: Wake | undefined, input: Start): Promise<{ said: string; woke: boolean }> {
  let lifted = false;
  const done = (said: string, woke = false) => ({ said: lifted ? `${said} Its park date was cleared.` : said, woke });
  const [t] = await db.select().from(tickets).where(eq(tickets.id, input.ticketId));
  if (!t || !["backlog", "ready", "blocked"].includes(t.systemState)) return done("");
  const unpark = () => db.update(tickets).set({ blockedUntil: null, blockedUntilReason: null }).where(eq(tickets.id, t.id));
  const until = t.systemState === "backlog" ? t.blockedUntil : null;
  const parked = !!until && until.getTime() > (input.sweepAt?.getTime() ?? Date.now());
  const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, t.companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
  // Once per fix and situation: the sweep passes every minute, and each CEO wake can start a paid run.
  const tellCeo = async (situation: string, note: string) => {
    if (!ceo || !wake || !(await claimTold(db, t.id, `${situation}:${t.assigneeAgentId ?? ""}`))) return;
    // The CEO who made the mark heard it from their own call.
    if (ceo.id === input.byAgentId) return;
    await Promise.resolve(wake(ceo.id, { reason: MERGE_FIX_MARKED_REASON, ticketId: t.id, causedByRunId: input.runId, priority: WAKE_PRIORITY, note: `"${t.title}" is marked as the fix for the merge check${note}` })).catch(() => forgetMergeFix(db, t.id));
  };
  // A date someone parked it until holds against the sweep; marking it by hand lifts it.
  if (parked) {
    if (input.sweepAt) {
      await tellCeo(`parked ${until.toISOString()}`, `, but it is parked in Backlog until ${until.toISOString().slice(0, 16).replace("T", " ")} UTC, so it was not started. Mark it as the fix again to start it now, or mark another ticket.`);
      return done("");
    }
    await unpark();
    lifted = true;
  }
  if (!t.assigneeAgentId) {
    await tellCeo("unassigned", `, but nobody is assigned, so nobody will start it. Assign it to someone now: the banner on Decisions says merges are stuck until it lands.`);
    return done("It is marked as the fix, but nobody is assigned, so nobody will start it: assign it now.");
  }
  const [assignee] = await db.select({ name: agents.name, paused: agents.paused, retiredAt: agents.retiredAt }).from(agents).where(eq(agents.id, t.assigneeAgentId));
  const who = assignee?.name ?? "its assignee";
  if (t.systemState === "blocked") {
    await tellCeo("blocked", `, but it is Blocked, so ${who} was not woken. Look at what holds it, or mark another ticket as the fix.`);
    return done(`It is marked as the fix, but it is Blocked, so ${who} was not woken: clear what holds it.`);
  }
  const blockers = await openBlockers(db, t.id);
  const waits = blockers.length
    ? await waitWords(db, t.companyId, blockers)
    : t.planFirst && !t.planApprovedAt && (await hasOpenPlanCard(db, t.id))
      ? "waits for its plan to be approved"
      : null;
  if (waits) {
    await tellCeo("waits", `, but it ${waits}, so ${who} was not woken. It starts when that clears; clear it, or mark another ticket as the fix.`);
    return done(`It is marked as the fix, but it ${waits}, so ${who} was not woken. It starts when that clears.`);
  }
  let moved = "";
  if (t.systemState === "backlog") {
    // Boss Man's own move (it skips the column's limit); the wake below is the start.
    const to = await systemMoveTicket(db, { ticketId: t.id, from: ["backlog"], to: "ready", reason: "Boss Man: marked as the fix for the merge check, moved to Ready so its assignee starts at once.", now: new Date() });
    if (!to) {
      await tellCeo("unmoved", ` but could not be moved out of Backlog (it changed while it was being moved). Look at it so ${who} can start it.`);
      return done(`It is marked as the fix, but it could not be moved out of Backlog, so ${who} was not woken.`);
    }
    moved = "moved from Backlog to Ready, ";
    // A date that has passed goes too, so the re-check sweep doesn't wake the assignee a second time.
    if (until && !parked) await unpark();
  }
  if (assignee?.paused || assignee?.retiredAt) {
    const gone = assignee.retiredAt ? "has been retired" : "is paused";
    await tellCeo("paused", `, but ${who} ${gone}, so nobody will start it. Give it to someone who can.`);
    return done(`It is marked as the fix, ${moved}but ${who} ${gone}, so nobody will start it: give it to someone else.`);
  }
  // BOS-4466: the work-in-hand limit holds a fix that has no kept place; a wake would only be refused.
  const [marked] = await db.select().from(tickets).where(eq(tickets.id, t.id));
  const { hold } = await agentWipHold(db, marked!, { by: input.byAgentId });
  if (hold?.scope === "in_hand") {
    const kept = hasKeptMark(marked!) ? "" : " If you mark it urgent yourself, it may take a kept place.";
    await tellCeo("in hand", `, but the work-in-hand limit holds it, so ${who} was not woken. ${hold.reason}${kept}`);
    return done(`It is marked as the fix, ${moved}but ${who} was not woken. ${hold.reason}`);
  }
  if (t.assigneeAgentId === input.byAgentId) {
    await tellCeo("started", `: ${moved}${who} marked it and is its assignee, so no wake was sent. Once their run starts, the banner on Decisions says who is fixing it and since when.`);
    return done(`It is marked as the fix, ${moved}and you are its assignee, so no wake was sent: start it now.`);
  }
  const woke = !!wake && (!input.sweepAt || (await mayWakeAgain(db, t.id, t.assigneeAgentId, input.sweepAt)));
  if (woke) {
    await Promise.resolve(wake(t.assigneeAgentId, { reason: ASSIGNED_REASON, ticketId: t.id, causedByRunId: input.runId, priority: WAKE_PRIORITY, note: `"${t.title}" is now marked as the fix for the merge check: every approved merge waits on it. Start it now, ahead of your other work that is not urgent.` })).catch(() => undefined);
  }
  const busy = await runningOtherTicket(db, t.assigneeAgentId, t.id);
  const when = busy ? `was woken and starts it when their run on ${busy.ref} ends` : "was woken to start it";
  // A CEO who is the assignee has the "assigned" wake already.
  if (ceo?.id !== t.assigneeAgentId) await tellCeo("started", `: ${moved}${who} ${when}. Once their run on it starts, the banner on Decisions says who is fixing it and since when.`);
  const ceoTold = ceo && ceo.id !== input.byAgentId && ceo.id !== t.assigneeAgentId ? " and the CEO was told" : "";
  return done(`It is marked as the fix, ${moved}${who} ${busy ? when : `${when} now`}${ceoTold}.`, woke);
}

/**
 * Starts a ticket just marked as the merge-check fix. Returns one plain sentence for the caller's reply ("" when the ticket was
 * already past the start, e.g. in progress or in review: nothing to move or wake).
 */
export async function startMergeCheckFix(db: Db, wake: Wake | undefined, input: { ticketId: string; byAgentId: string | null; runId: string | null }): Promise<string> {
  return (await start(db, wake, input)).said;
}

/**
 * BOS-4386 (Brains): the sweep's own pass, so a fix created already marked, or sent back to Backlog later, is started too (no other
 * sweep covers Backlog: R82 covers Ready, urgent idle covers In progress). It does what the mark does for a marked fix in Backlog or
 * Ready with no live run, but wakes the assignee only as `mayWakeAgain` allows. Returns how many assignees it woke.
 */
export async function startIdleMergeFixes(db: Db, wake: Wake, at: Date): Promise<number> {
  const rows = await db
    .select({ id: tickets.id })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(eq(tickets.fixesMergeCheck, true), inArray(tickets.systemState, ["backlog", "ready"]), eq(companies.paused, false)));
  let started = 0;
  for (const { id } of rows) {
    const [live] = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.ticketId, id), isNull(runs.endedAt))).limit(1);
    if (live) continue;
    if ((await start(db, wake, { ticketId: id, byAgentId: null, runId: null, sweepAt: at })).woke) started++;
  }
  return started;
}
