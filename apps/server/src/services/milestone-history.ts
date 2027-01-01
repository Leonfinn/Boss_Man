// BOS-4925: a milestone's history and the scope it had when its date was set.
// Every date set or change records the old and new date, who, when and why, and snapshots the tickets and points
// in the milestone that day. From then on each ticket that joins or leaves is recorded as it happens. The day the
// last ticket finishes, the day it was marked done is recorded. Existing milestones are filled in once from the
// milestone review log and ticket creation times, and every such figure is marked estimated.
import { and, asc, eq, inArray, isNotNull, isNull, like, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { activity, agents, companies, decisions, features, milestoneHistory, milestoneMembers, milestoneScopes, milestones, objectives, settings, tickets, wikiPages } from "../db/schema.js";
import { ticketsOfMilestones } from "./milestone-tickets.js";
import { activitySummary } from "./activity.js";

export type MilestoneActor = { kind: "owner" | "agent" | "system"; agentId?: string | null };

/** Who changed a ticket or milestone: an agent when it has an id, else an internal call or the owner. */
export function milestoneActorFor(byAgentId: string | null | undefined, internal = false): MilestoneActor {
  if (byAgentId) return { kind: "agent", agentId: byAgentId };
  if (internal) return { kind: "system" };
  return { kind: "owner" };
}

export type MilestoneChange = {
  at: string;
  oldDate: string | null;
  newDate: string | null;
  who: string | null;
  reason: string | null;
  estimated: boolean;
};

export type MilestoneScopeAtDate = { at: string; kind: string; ticketCount: number; points: number; estimated: boolean };

export type AddedSinceDateSet = {
  /** Only confirmed joins are known because the original scope is missing. */
  partial?: true;
  count: number;
  points: number;
  tickets: Array<{ id: string; ref: string; title: string; points: number }>;
};

export type MilestoneHistoryView = {
  /** The day its date was set, its first target date, every later date change, and the day it was marked done. */
  dateSetAt: string | null;
  firstTargetDate: string | null;
  dateSetEstimated: boolean;
  dateChanges: MilestoneChange[];
  /** When the milestone became done (its last ticket finished, or its last open ticket left). */
  doneAt: string | null;
  /** When its last ticket finished; differs from doneAt when a ticket leaving made the milestone done. */
  lastFinishedAt: string | null;
  doneEstimated: boolean;
  /** The latest scope recorded, the day its date was set or last changed. */
  scope: MilestoneScopeAtDate | null;
  /** Without a scope, report only known additions to an already dated milestone. */
  addedSince: AddedSinceDateSet | null;
};

export const MILESTONE_HISTORY_BACKFILL_DONE = "milestone_history_backfill:bos-4925";

/** Points of a sized ticket; a missing size, or one that reads as zero, adds nothing. Same rule as planning's forecast. */
export const milestonePoints = (size: number | null | undefined): number => (typeof size === "number" && Number.isFinite(size) && size >= 1 ? Math.round(size) : 0);

type MemberRow = { id: string; milestoneId: string; ref: string; title: string; size: number | null; createdAt: Date; state: string; changedAt: Date };

/**
 * The tickets in the given milestones now, under the roadmap's one rule: a ticket's own milestone wins, else its
 * feature's. Cancelled tickets are left out, as they are from the roadmap's counts and points.
 */
export async function currentMilestoneMembers(db: Db, milestoneIds: string[]): Promise<Map<string, MemberRow[]>> {
  // not state: a per-call local, lives for one query
  const out = new Map<string, MemberRow[]>();
  if (!milestoneIds.length) return out;
  const rows = await db
    .select({
      id: tickets.id,
      milestoneId: tickets.milestoneId,
      featureMilestoneId: features.milestoneId,
      title: tickets.title,
      size: tickets.size,
      createdAt: tickets.createdAt,
      state: tickets.systemState,
      changedAt: tickets.stateChangedAt,
      number: tickets.number,
      prefix: companies.ticketPrefix,
    })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .leftJoin(features, eq(features.id, tickets.featureId))
    .where(
      and(
        sql`${tickets.outcome} is distinct from 'cancelled'`,
        or(inArray(tickets.milestoneId, milestoneIds), and(isNull(tickets.milestoneId), inArray(features.milestoneId, milestoneIds))),
      ),
    )
    .orderBy(asc(tickets.createdAt));
  for (const r of rows) {
    const msId = r.milestoneId ?? r.featureMilestoneId;
    if (!msId || !milestoneIds.includes(msId)) continue;
    const row: MemberRow = { id: r.id, milestoneId: msId, ref: `${r.prefix}-${r.number}`, title: r.title, size: r.size, createdAt: r.createdAt, state: r.state, changedAt: r.changedAt };
    const list = out.get(msId) ?? [];
    list.push(row);
    out.set(msId, list);
  }
  return out;
}

/** Milestones a ticket counts under now: its own, else its feature's. */
export async function milestoneIdsOfTicket(db: Db, ticket: { milestoneId: string | null; featureId: string | null }): Promise<string[]> {
  // not state: a per-call local, lives for one call
  const ids = new Set<string>();
  if (ticket.milestoneId) ids.add(ticket.milestoneId);
  if (ticket.featureId) {
    const [f] = await db.select({ milestoneId: features.milestoneId }).from(features).where(eq(features.id, ticket.featureId)).for("share");
    if (f?.milestoneId) ids.add(f.milestoneId);
  }
  return [...ids];
}

/** Resolve feature links while locked, before inserting or moving the ticket. */
export async function prepareTicketMilestones(db: Db, ...links: { milestoneId: string | null; featureId: string | null }[]) {
  const ids: string[] = [];
  for (const link of links) ids.push(...await milestoneIdsOfTicket(db, link));
  return prepareMilestoneMembership(db, ids);
}

/** Called inside the writer's transaction. Only the pre-write rows can establish
 * the old scope. Keep the locks through reconciliation, in the same order as sync. */
export async function prepareMilestoneMembership(db: Db, links: (string | null)[]) {
  const ids = [...new Set(links.filter((id): id is string => !!id))].sort();
  if (!ids.length) return ids;
  const [guard] = await db.select({ key: settings.key }).from(settings).where(eq(settings.key, MILESTONE_HISTORY_BACKFILL_DONE));
  if (!guard) await recoverMilestones(db, { ids });
  return ids;
}

/** Record the factual changes after the write. */
export async function syncNewTicketMilestones(db: Db, ids: string[], at: Date, actor: MilestoneActor): Promise<void> {
  if (!ids.length) return;
  await syncMilestoneMembership(db, ids, at, actor);
  await syncMilestoneDone(db, ids, at);
}

export async function syncMilestoneMembership(db: Db, milestoneIds: string[], at: Date, actor: MilestoneActor = { kind: "system" }): Promise<void> {
  const ids = [...new Set(milestoneIds.filter(Boolean))];
  if (!ids.length) return;
  await db.transaction(async (tx) => {
    // Serialise refreshes in a stable order before reading either side. NO KEY UPDATE
    // coexists with the foreign key checks of other tickets joining the same milestone.
    await tx.select({ id: milestones.id }).from(milestones).where(inArray(milestones.id, ids)).orderBy(milestones.id).for("no key update");
    await reconcileMembers(tx, ids, at, actor);
  });
}

async function reconcileMembers(db: Db, ids: string[], at: Date, actor: MilestoneActor) {
  const current = await currentMilestoneMembers(db, ids);
  const storedRows = await db.select().from(milestoneMembers).where(inArray(milestoneMembers.milestoneId, ids));
  // not state: a per-call local, built from the rows just read
  const stored = new Map<string, Map<string, (typeof storedRows)[number]>>();
  for (const r of storedRows) {
    const m = stored.get(r.milestoneId) ?? new Map();
    m.set(r.ticketId, r);
    stored.set(r.milestoneId, m);
  }
  for (const id of ids) {
    const nowRows = current.get(id) ?? [];
    const mine = stored.get(id) ?? new Map();
    const currentIds = new Set(nowRows.map((t) => t.id));
    for (const t of nowRows) {
      if (mine.has(t.id)) continue;
      await db.insert(milestoneMembers).values({ milestoneId: id, ticketId: t.id, joinedAt: at, estimated: false }).onConflictDoNothing();
      await db.insert(milestoneHistory).values({ milestoneId: id, kind: "joined", ticketId: t.id, at, actorKind: actor.kind, agentId: actor.agentId ?? null, estimated: false });
    }
    for (const [ticketId] of mine) {
      if (currentIds.has(ticketId)) continue;
      await db.delete(milestoneMembers).where(and(eq(milestoneMembers.milestoneId, id), eq(milestoneMembers.ticketId, ticketId)));
      await db.insert(milestoneHistory).values({ milestoneId: id, kind: "left", ticketId, at, actorKind: actor.kind, agentId: actor.agentId ?? null, estimated: false });
    }
  }
}

/**
 * Records the moment a milestone becomes done (its last ticket finishes, or its last open ticket leaves), separately
 * from when that last ticket finished; records a reopening when it stops being done. `at` is the moment of the change
 * that made or ended Done.
 */
export async function syncMilestoneDone(db: Db, milestoneIds: string[], at: Date = new Date()): Promise<void> {
  const ids = [...new Set(milestoneIds.filter(Boolean))];
  if (!ids.length) return;
  const current = await currentMilestoneMembers(db, ids);
  const events = await db
    .select({ id: milestoneHistory.id, milestoneId: milestoneHistory.milestoneId, kind: milestoneHistory.kind, at: milestoneHistory.at, lastFinishedAt: milestoneHistory.lastFinishedAt })
    .from(milestoneHistory)
    .where(and(inArray(milestoneHistory.milestoneId, ids), inArray(milestoneHistory.kind, ["done", "reopened"])))
    .orderBy(asc(milestoneHistory.at));
  for (const id of ids) {
    const rows = current.get(id) ?? [];
    let wasDone = false;
    let latestDone: (typeof events)[number] | undefined;
    for (const e of events) {
      if (e.milestoneId !== id) continue;
      wasDone = e.kind === "done";
      if (e.kind === "done") latestDone = e;
    }
    const isDone = rows.length > 0 && rows.every((t) => t.state === "done");
    if (isDone) {
      const lastFinishedAt = new Date(Math.max(...rows.map((t) => t.changedAt.getTime())));
      if (!wasDone) {
        await db.insert(milestoneHistory).values({ milestoneId: id, kind: "done", at, lastFinishedAt, actorKind: "system", estimated: false });
      } else if (latestDone && (!latestDone.lastFinishedAt || lastFinishedAt.getTime() > latestDone.lastFinishedAt.getTime())) {
        await db.update(milestoneHistory).set({ lastFinishedAt }).where(eq(milestoneHistory.id, latestDone.id));
      }
    } else if (wasDone) {
      await db.insert(milestoneHistory).values({ milestoneId: id, kind: "reopened", at, actorKind: "system", estimated: false });
    }
  }
}

/** The scope (tickets and points) a milestone has now, saved as the snapshot for the date just set or changed. */
export async function recordMilestoneScope(db: Db, milestoneId: string, at: Date, kind: string, estimated = false): Promise<void> {
  const rows = (await currentMilestoneMembers(db, [milestoneId])).get(milestoneId) ?? [];
  const snapshot = rows.map((t) => ({ id: t.id, ref: t.ref, size: t.size }));
  await db.insert(milestoneScopes).values({
    milestoneId,
    at,
    kind,
    tickets: snapshot,
    ticketCount: snapshot.length,
    totalPoints: snapshot.reduce((n, t) => n + milestonePoints(t.size), 0),
    estimated,
  });
}

/** Records a milestone being made, so later membership changes are never mistaken for an unbackfilled one. */
export async function recordMilestoneCreated(db: Db, milestoneId: string, at: Date, actor: MilestoneActor = { kind: "system" }): Promise<void> {
  await db.insert(milestoneHistory).values({ milestoneId, kind: "created", at, actorKind: actor.kind, agentId: actor.agentId ?? null, estimated: false });
}

/**
 * Records the day a milestone's date was set (the first date it ever had) or changed, with the old and new date, who,
 * when and why, and snapshots its scope that day. Later ticket joins and leaves are recorded by syncMilestoneMembership.
 */
export async function recordMilestoneDateChange(
  db: Db,
  input: { milestoneId: string; oldDate: string | null; newDate: string | null; at: Date; actor: MilestoneActor; reason?: string | null; estimated?: boolean },
): Promise<void> {
  if (input.oldDate === input.newDate) return;
  // Both edit paths hold the milestone lock. Recover the pre-edit baseline
  // before a live event can cause the background pass to skip this milestone.
  const [guard] = await db.select({ key: settings.key }).from(settings).where(eq(settings.key, MILESTONE_HISTORY_BACKFILL_DONE));
  if (!guard) await recoverMilestones(db, { ids: [input.milestoneId], oldDate: input.oldDate });
  // Clearing a legacy target proves it had a date even if its first setting is unknown.
  const [prior] = await db.select({ id: milestoneHistory.id }).from(milestoneHistory).where(and(
    eq(milestoneHistory.milestoneId, input.milestoneId),
    inArray(milestoneHistory.kind, ["date_set", "date_change"]),
  )).limit(1);
  const kind = !prior && input.oldDate === null && input.newDate !== null ? "date_set" : "date_change";
  const estimated = input.estimated ?? false;
  await db.insert(milestoneHistory).values({
    milestoneId: input.milestoneId,
    kind,
    at: input.at,
    oldDate: kind === "date_set" ? null : input.oldDate,
    newDate: input.newDate,
    actorKind: input.actor.kind,
    agentId: input.actor.agentId ?? null,
    reason: input.reason?.trim() || null,
    estimated,
  });
  await syncMilestoneMembership(db, [input.milestoneId], input.at, input.actor);
  await recordMilestoneScope(db, input.milestoneId, input.at, kind, estimated);
}

/** The history and the "added since" figures for the milestones given, read in a few queries. */
export async function roadmapMilestoneHistory(db: Db, ms: Array<{ id: string; targetDate: string | null }>): Promise<Map<string, MilestoneHistoryView>> {
  // not state: a per-call local, lives for one call
  const out = new Map<string, MilestoneHistoryView>();
  const ids = ms.map((m) => m.id);
  if (!ids.length) return out;
  const events = await db.select().from(milestoneHistory).where(inArray(milestoneHistory.milestoneId, ids)).orderBy(asc(milestoneHistory.at));
  const scopes = await db.select().from(milestoneScopes).where(inArray(milestoneScopes.milestoneId, ids)).orderBy(asc(milestoneScopes.at));
  const agentIds = [...new Set(events.map((e) => e.agentId).filter((id): id is string => !!id))];
  const agentNames = new Map((agentIds.length ? await db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, agentIds)) : []).map((a) => [a.id, a.name]));
  const memberRows = await ticketsOfMilestones(db, ids);
  // not state: a per-call local, built from the rows just read
  const members = new Map<string, typeof memberRows>();
  for (const t of memberRows) members.set(t.milestoneId, [...(members.get(t.milestoneId) ?? []), t]);
  for (const m of ms) {
    const mine = events.filter((e) => e.milestoneId === m.id);
    const setEvent = mine.find((e) => e.kind === "date_set");
    const doneEvent = mine.filter((e) => e.kind === "done").at(-1);
    const dateChanges: MilestoneChange[] = mine
      .filter((e) => e.kind === "date_change")
      .map((e) => ({
        at: e.at.toISOString(),
        oldDate: e.oldDate,
        newDate: e.newDate,
        who: e.actorKind === "owner" ? "the owner" : e.actorKind === "ceo" ? "the CEO"
          : e.actorKind === "agent" ? (e.agentId ? (agentNames.get(e.agentId) ?? "an agent") : "an agent") : null,
        reason: e.reason,
        estimated: e.estimated,
      }));
    const latestScope = scopes.filter((s) => s.milestoneId === m.id).at(-1);
    const current = members.get(m.id) ?? [];
    let addedSince: AddedSinceDateSet | null = null;
    // A dated legacy milestone may have been empty at startup. Count only
    // confirmed joins still present, never infer an empty original scope.
    const before = new Set(latestScope?.tickets?.map((t) => t.id));
    const joined = new Set(mine.filter(e => e.kind === "joined" && !e.estimated).map(e => e.ticketId));
    const added = current.filter(t => latestScope ? !before.has(t.id) : joined.has(t.id));
    if (latestScope || (m.targetDate && added.length)) {
      addedSince = {
        ...(!latestScope && { partial: true as const }),
        count: added.length,
        points: added.reduce((n, t) => n + milestonePoints(t.size), 0),
        tickets: added.map((t) => ({ id: t.id, ref: t.ref, title: t.title, points: milestonePoints(t.size) })),
      };
    }
    out.set(m.id, {
      dateSetAt: setEvent?.at.toISOString() ?? null,
      firstTargetDate: setEvent?.newDate ?? null,
      dateSetEstimated: setEvent?.estimated ?? false,
      dateChanges,
      doneAt: doneEvent?.at.toISOString() ?? null,
      lastFinishedAt: (doneEvent?.lastFinishedAt ?? doneEvent?.at)?.toISOString() ?? null,
      doneEstimated: doneEvent?.estimated ?? false,
      scope: latestScope ? { at: latestScope.at.toISOString(), kind: latestScope.kind, ticketCount: latestScope.ticketCount, points: latestScope.totalPoints, estimated: latestScope.estimated } : null,
      addedSince,
    });
  }
  return out;
}

const MONTHS: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3, may: 4, jun: 5, june: 5,
  jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

/** The dated review sections of a milestone review log, oldest first. Pure, so the estimate can be tested on its own. */
export function parseMilestoneReviewEntries(body: string): Array<{ at: Date; text: string }> {
  const entries: Array<{ at: Date; text: string }> = [];
  let current: { at: Date; text: string } | null = null;
  for (const line of body.split(/\r?\n/)) {
    const heading = /^#{2,6}\s+(.*)$/.exec(line);
    if (heading) {
      const m = /\bReview\b[^\n]*?:\s*(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})(?:,\s*(\d{1,2}):(\d{2}))?/i.exec(heading[1]!);
      const month = m ? MONTHS[m[2]!.slice(0, 3).toLowerCase()] : undefined;
      if (m && month !== undefined) {
        const at = new Date(Date.UTC(Number(m[3]), month, Number(m[1]), Number(m[4] ?? 0), Number(m[5] ?? 0)));
        if (!Number.isNaN(at.getTime())) {
          if (current) entries.push(current);
          current = { at, text: line };
          continue;
        }
      }
    }
    if (current) current.text += `\n${line}`;
  }
  if (current) entries.push(current);
  return entries.sort((a, b) => a.at.getTime() - b.at.getTime());
}

// Reviews sometimes omit punctuation. Keep the words after a colon, including the week number.
const normaliseTitle = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const shortTitle = (title: string) => normaliseTitle(title.split(":")[0]!);
// A qualified successor can still be referred to by the original's bare name.
const bareTitle = (title: string) => normaliseTitle(title.split(":")[0]!.replace(/\s*\([^)]*\)\s*$/, ""));

// Older reviews omit everything after the colon. Require the whole cell or
// bullet subject to match, and only when the name is unique in this company.
function matchesShortTitle(name: string, title: string, allowShort: boolean) {
  return allowShort && name.length >= 6 && name === shortTitle(title);
}

function titleMatches(text: string, title: string, allowShort = false) {
  const full = normaliseTitle(title);
  const base = normaliseTitle(title.replace(/\s*\([^)]*\)\s*$/, ""));
  const words = " " + normaliseTitle(text) + " ";
  if (full && (words.includes(" " + full + " ") || (base.length >= 4 && words.includes(" " + base + " ")))) return true;
  return matchesShortTitle(normaliseTitle(text), title, allowShort);
}

const isoDay = (y: number, m: number, d: number) => `${String(y).padStart(4, "0")}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

/** Every dated day on a line, with where it starts, resolving a bare day and month against the entry's year. */
function datesOnLine(line: string, entryAt: Date) {
  const out: Array<{ index: number; end: number; date: string }> = [];
  for (const m of line.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    const y = Number(m[1]);
    const mo = Number(m[2]) - 1;
    const d = Number(m[3]);
    const probe = new Date(Date.UTC(y, mo, d));
    if (probe.getUTCFullYear() === y && probe.getUTCMonth() === mo && probe.getUTCDate() === d) out.push({ index: m.index, end: m.index + m[0].length, date: isoDay(y, mo, d) });
  }
  const year = entryAt.getUTCFullYear();
  for (const m of line.matchAll(/\b(\d{1,2})\s+([A-Za-z]{3,9})\.?(?:\s+(\d{4}))?\b/g)) {
    const mo = MONTHS[m[2]!.toLowerCase()];
    const d = Number(m[1]);
    if (mo === undefined) continue;
    let y = m[3] ? Number(m[3]) : year;
    if (!m[3]) {
      const candidate = Date.UTC(y, mo, d);
      const diffDays = (candidate - entryAt.getTime()) / 86_400_000;
      if (diffDays < -180) y += 1;
      else if (diffDays > 180) y -= 1;
    }
    const probe = new Date(Date.UTC(y, mo, d));
    if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo || probe.getUTCDate() !== d) continue;
    out.push({ index: m.index, end: m.index + m[0].length, date: isoDay(y, mo, d) });
  }
  return out.sort((a, b) => a.index - b.index);
}

/** The target date a review-log entry records for a milestone, or null when the entry gives none. */
export function targetDateFromReviewEntry(entry: { at: Date; text: string }, title: string, allowShort = false): string | null {
  return reviewObservation(entry, title, allowShort)?.targetDate ?? null;
}

type ReviewObservation = { at: Date; targetDate: string; ceoMovedFrom?: string; fromCreation?: boolean };

function reviewObservation(entry: { at: Date; text: string }, title: string, allowShort: boolean): ReviewObservation | null {
  const lines = entry.text.split(/\r?\n/);
  // The later columns contain forecasts and references to other milestones.
  // Prefer the recorded target over any dates in the surrounding commentary.
  for (const line of lines) {
    if (!line.trimStart().startsWith("|")) continue;
    const [, name, target] = line.split("|");
    if (!name) continue;
    const created = name.match(/^\s*\*\*New:\*\*\s+(.+)$/i);
    const matches = created
      ? normaliseTitle(created[1]!) === normaliseTitle(title) || matchesShortTitle(normaliseTitle(created[1]!), title, allowShort)
      : titleMatches(name, title, allowShort);
    if (!matches) continue;
    if (!target) return null;
    const [current, previous] = datesOnLine(target, entry.at);
    if (!current) return null;
    // Only the matched target cell ties the role to this move. Managing
    // risk alone says nothing about who set the date.
    const observation: ReviewObservation = { at: entry.at, targetDate: current.date };
    if (previous && /^\s*\(\s*(?:the\s+)?CEO moved it from\s+$/i.test(target.slice(current.end, previous.index))) {
      observation.ceoMovedFrom = previous.date;
    }
    return observation;
  }
  const targetDate = proseTarget(lines, entry, title, allowShort);
  return targetDate ? { at: entry.at, targetDate } : null;
}

function proseTarget(lines: string[], entry: { at: Date }, title: string, allowShort: boolean): string | null {
  for (const line of lines) {
    if (line.trimStart().startsWith("|")) continue;
    // Creation bullets put the target either immediately after the quoted
    // title or after the objective and horizon. Ignore dates in later prose.
    const creation = line.match(/^\s*-\s+(?:New milestone|\*\*New:)\s+"([^"]+)"(?:,\s*([^,]+),|\s*\([^,]+,[^,]+,\s*([^)]+)\))/i);
    if (creation && normaliseTitle(creation[1]!) === normaliseTitle(title)) {
      const field = (creation[2] ?? creation[3]!).trim();
      const [target] = datesOnLine(field, entry.at);
      if (target?.index === 0 && target.end === field.length) return target.date;
    }
    // A rule or review can date a whole list. Require the milestone itself
    // to label a parenthesised target or be the subject of a dated move.
    const [first, second] = datesOnLine(line, entry.at);
    if (!first) continue;
    const prefix = line.slice(0, first.index);
    const name = normaliseTitle(prefix);
    const full = normaliseTitle(title);
    const subject = name.startsWith(full) ? full : normaliseTitle(title.replace(/\s*\([^)]*\)\s*$/, ""));
    // Some entries qualify the roadmap date with a different proposed date.
    const targetEnd = /^\s*(?:\)|on the roadmap\b|,\s*(?:CEO manages|added by the CEO)\b)/i;
    const labelledTarget = /\(\s*$/.test(prefix) && targetEnd.test(line.slice(first.end));
    if (labelledTarget && matchesShortTitle(name, title, allowShort)) return first.date;
    if (!subject || !name.startsWith(subject) || !titleMatches(line, title)) continue;
    if (labelledTarget && name === subject) return first.date;
    const clause = name.slice(subject.length);
    if (/^ (?:target(?: date)?|due|(?:was )?move[ds] to)$/.test(clause)) return first.date;
    if (/^ (?:was )?move[ds] from$/.test(clause) && second && normaliseTitle(line.slice(first.end, second.index)) === "to") return second.date;
  }
  return null;
}

type PlannedDateEvent = {
  kind: "date_set" | "date_change";
  at: Date;
  oldDate: string | null;
  newDate: string | null;
  actorKind: "owner" | "agent" | "system" | "ceo";
  agentId: string | null;
  reason: string | null;
  estimated: boolean;
};

/**
 * Builds a milestone's date history from dated review-log targets (estimates) and confirmed owner approvals (facts).
 * A confirmed decision wins over an estimate of the same move; missing old dates stay unset.
 */
export function planMilestoneDateHistory(
  observations: ReviewObservation[],
  confirmed: Array<{ at: Date; oldDate: string | null; newDate: string | null; reason: string | null }>,
): PlannedDateEvent[] {
  const items = [
    ...confirmed.map((c) => ({ type: "decision" as const, at: c.at, oldDate: c.oldDate, newDate: c.newDate, reason: c.reason })),
    ...observations.map((o) => ({ type: "observation" as const, ...o })),
  ].sort((a, b) => a.at.getTime() - b.at.getTime() || Number(a.type === "observation") - Number(b.type === "observation"));
  const out: PlannedDateEvent[] = [];
  for (const item of items) {
    const last = out.at(-1);
    if (item.type === "decision") {
      if (item.oldDate === item.newDate) continue;
      // Only the most recent estimate can describe this move. An earlier cycle
      // through the same dates, or another confirmed answer, has its own scope.
      if (last?.estimated && last.newDate === item.newDate) out.pop();
      out.push({
        kind: !out.length && item.oldDate === null ? "date_set" : "date_change",
        at: item.at, oldDate: item.oldDate, newDate: item.newDate,
        actorKind: "owner", agentId: null, reason: item.reason, estimated: false,
      });
    } else if (item.targetDate !== last?.newDate) {
      out.push({
        kind: last ? "date_change" : "date_set",
        at: item.at, oldDate: last?.newDate ?? null, newDate: item.targetDate,
        // Preserve the historical role without assigning it to today's CEO.
        actorKind: item.ceoMovedFrom && item.ceoMovedFrom === last?.newDate ? "ceo" : "system", agentId: null, estimated: true,
        reason: last || item.fromCreation ? null : "Estimated from the first milestone review that names it",
      });
    }
  }
  return out;
}

/**
 * BOS-4925: recover dates from creation activity, reviews and confirmed approvals, falling back to ticket times.
 * Scope and membership are estimates. A failure leaves the guard unset for the next start.
 */
export async function backfillMilestoneHistory(db: Db, log: (message: string) => void = () => undefined): Promise<{ applied: boolean; milestones: number }> {
  try {
    const [guard] = await db.select({ key: settings.key }).from(settings).where(eq(settings.key, MILESTONE_HISTORY_BACKFILL_DONE));
    if (guard) return { applied: false, milestones: 0 };
    const filled = await recoverMilestones(db);
    await db.insert(settings).values({ key: MILESTONE_HISTORY_BACKFILL_DONE, value: { at: new Date().toISOString(), milestones: filled } }).onConflictDoNothing();
    if (filled) log(`milestone history backfill (BOS-4925): filled ${filled} existing milestone${filled === 1 ? "" : "s"}, marked estimated.`);
    return { applied: true, milestones: filled };
  } catch (err) {
    log(`milestone history backfill (BOS-4925) failed, will try again on the next start: ${err instanceof Error ? err.message : String(err)}`);
    return { applied: false, milestones: 0 };
  }
}

async function recoverMilestones(db: Db, live?: { ids: string[]; oldDate?: string | null }) {
  const all = await db
    .select({ id: milestones.id, title: milestones.title, targetDate: milestones.targetDate, companyId: objectives.companyId, objective: objectives.title })
    .from(milestones)
    .innerJoin(objectives, eq(objectives.id, milestones.objectiveId));
  const selected = live ? all.filter(m => live.ids.includes(m.id)).sort((a, b) => a.id.localeCompare(b.id)) : all;
  const companyIds = [...new Set(selected.map((m) => m.companyId))];
  const pages = companyIds.length
    ? await db
        .select({ companyId: wikiPages.companyId, slug: wikiPages.slug, body: wikiPages.body })
        .from(wikiPages)
        .where(and(inArray(wikiPages.companyId, companyIds), isNull(wikiPages.deletedAt), sql`${wikiPages.slug} like '%milestone-review-log%'`))
    : [];
  // not state: each recovery reads and indexes the saved review pages afresh.
  const reviewsByCompany = new Map<string, Array<{ at: Date; text: string }>>();
  for (const p of pages) reviewsByCompany.set(p.companyId, parseMilestoneReviewEntries(p.body));
  // BOS-4925: confirmed owner approvals on milestone_date cards are dated facts, but the activity log distinguishes a
  // move that was applied from an approval for the date it already had (milestone-date.ts writes both).
  const decisionRows = companyIds.length
    ? await db
        .select({ companyId: decisions.companyId, answer: decisions.answer, context: decisions.context, answeredAt: decisions.answeredAt })
        .from(decisions)
        .where(and(inArray(decisions.companyId, companyIds), eq(decisions.status, "answered"), isNotNull(decisions.answeredAt), sql`${decisions.context}->>'type' = 'milestone_date'`))
    : [];
  const roadmapActivity = companyIds.length
    ? await db
        .select({ companyId: activity.companyId, at: activity.at, summary: activity.summary })
        .from(activity)
        .where(and(inArray(activity.companyId, companyIds), eq(activity.kind, "roadmap"), or(
          like(activity.summary, 'The owner approved moving the milestone "%'),
          like(activity.summary, 'The owner approved %which was already its date%'),
          like(activity.summary, '% added the milestone "%'),
        )))
    : [];
  // add_milestone logged names, not IDs. Require a complete objective and a
  // one-to-one match even when recovering just one milestone during a live edit.
  // not state: each recovery rebuilds this index from saved Roadmap activity.
  const creations = new Map<string, ReviewObservation | null>();
  for (const row of roadmapActivity) {
    const match = /^[^":]+ added the milestone "(.+?)"(?: \((\d{4}-\d{2}-\d{2})\))? under "(.+?)":/.exec(row.summary);
    if (!match) continue;
    const [, title, targetDate, objective] = match;
    const matches = all.filter(m => m.companyId === row.companyId && activitySummary(m.title) === title && activitySummary(m.objective) === objective);
    if (matches.length !== 1) continue;
    const id = matches[0]!.id;
    const valid = targetDate && datesOnLine(targetDate, row.at)[0]?.date === targetDate;
    creations.set(id, valid && !creations.has(id) ? { at: row.at, targetDate, fromCreation: true } : null);
  }
  const approvalActivity = roadmapActivity.filter(row => row.summary.startsWith("The owner approved "));
  const approvalKind = (summary: string, ctx: { milestoneTitle?: string; oldTargetDate?: string | null; targetDate?: string; reason?: string }): "applied" | "already" | null => {
    if (!ctx.milestoneTitle) return null;
    const oldText = ctx.oldTargetDate ?? "no date";
    const move = `The owner approved moving the milestone "${ctx.milestoneTitle}" from ${oldText} to ${ctx.targetDate}:`;
    // The reason may be cut short, but both dates must be visible.
    if (activitySummary(move).endsWith(` from ${oldText} to ${ctx.targetDate}:`) &&
        summary === activitySummary(`${move} ${ctx.reason ?? ""}`)) return "applied";
    if (summary.startsWith(activitySummary(`The owner approved ${ctx.targetDate} for the milestone "${ctx.milestoneTitle}", which was already its date`))) return "already";
    return null;
  };
  type Move = { at: Date; oldDate: string | null; newDate: string | null; reason: string | null };
  // not state: both maps are rebuilt from saved decisions and activity for this recovery only.
  const decisionsByMilestone = new Map<string, Move[]>();
  // Activity has no card ID. Two answers can also compete for the same log line.
  const candidates = new Map<(typeof approvalActivity)[number], { id: string; move: Move } | null>();
  for (const d of decisionRows) {
    if (d.answer !== "Approve" || !d.answeredAt) continue;
    const ctx = d.context as { type?: string; milestoneId?: string; milestoneTitle?: string; oldTargetDate?: string | null; targetDate?: string; reason?: string };
    if (ctx.type !== "milestone_date" || !ctx.milestoneId || !ctx.targetDate) continue;
    if (!all.some((m) => m.id === ctx.milestoneId && m.companyId === d.companyId)) continue;
    // An answer alone cannot prove the move took effect. A rename, missing
    // activity or competing matches must leave the review estimate intact.
    const matches = approvalActivity.filter(a => a.companyId === d.companyId &&
      Math.abs(a.at.getTime() - d.answeredAt!.getTime()) <= 15 * 60_000 && approvalKind(a.summary, ctx));
    for (const match of matches) {
      if (matches.length !== 1 || candidates.has(match) || approvalKind(match.summary, ctx) !== "applied") {
        candidates.set(match, null);
      } else {
        candidates.set(match, { id: ctx.milestoneId, move: { at: d.answeredAt, oldDate: ctx.oldTargetDate ?? null, newDate: ctx.targetDate, reason: ctx.reason ?? null } });
      }
    }
  }
  for (const candidate of candidates.values()) {
    if (!candidate) continue;
    const list = decisionsByMilestone.get(candidate.id) ?? [];
    list.push(candidate.move);
    decisionsByMilestone.set(candidate.id, list);
  }
  let filled = 0;
  for (const m of selected) {
    if (live?.oldDate !== undefined) m.targetDate = live.oldDate;
    // One transaction per milestone: a failure part way leaves none of its history behind, so the retry writes it all.
    const didFill = await db.transaction(async (tx) => {
      await tx.select({ id: milestones.id }).from(milestones).where(eq(milestones.id, m.id)).for("no key update");
      // A factual join can be the first event for an empty legacy milestone.
      // Never use that new member's creation date to invent an earlier scope on retry.
      const [prior] = await tx.select({ id: milestoneHistory.id }).from(milestoneHistory).where(eq(milestoneHistory.milestoneId, m.id)).limit(1);
      if (prior) return false;
      const members = (await currentMilestoneMembers(tx, [m.id])).get(m.id) ?? [];
      const reviews = reviewsByCompany.get(m.companyId) ?? [];
      const short = shortTitle(m.title);
      const allowShort = !all.some((other) => other.companyId === m.companyId && other.id !== m.id
        && (shortTitle(other.title) === short || bareTitle(other.title) === short));
      const observations = reviews
        .map((r) => reviewObservation(r, m.title, allowShort))
        .filter((o): o is ReviewObservation => o !== null);
      const confirmed = (decisionsByMilestone.get(m.id) ?? []).slice().sort((a, b) => a.at.getTime() - b.at.getTime());
      const creation = creations.get(m.id);
      const firstReview = observations[0];
      const firstMove = confirmed[0];
      // A later creation suggests a reused name. Without a review, check
      // against the first confirmed move's origin or the surviving target.
      if (creation && (!firstReview || creation.at < firstReview.at) && (!firstMove || creation.at < firstMove.at)) {
        const reviewedBeforeMove = firstReview && (!firstMove || firstReview.at < firstMove.at);
        if (reviewedBeforeMove || creation.targetDate === (firstMove ? firstMove.oldDate : m.targetDate)) observations.unshift(creation);
      }
      let timeline = planMilestoneDateHistory(observations, confirmed);
      if (!timeline.length) {
        const match = reviews.find((r) => titleMatches(r.text, m.title));
        const earliestTicket = members.map((t) => t.createdAt).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
        const dateSetAt = match?.at ?? earliestTicket;
        if (m.targetDate && dateSetAt) {
          timeline = [
            {
              kind: "date_set",
              at: dateSetAt,
              oldDate: null,
              newDate: m.targetDate,
              actorKind: "system",
              agentId: null,
              estimated: true,
              reason: match ? "Estimated from the first milestone review that names it" : "Estimated from its earliest ticket",
            },
          ];
        }
      }
      for (const event of timeline) {
        await tx.insert(milestoneHistory).values({
          milestoneId: m.id,
          kind: event.kind,
          at: event.at,
          oldDate: event.kind === "date_set" ? null : event.oldDate,
          newDate: event.newDate,
          actorKind: event.actorKind,
          agentId: event.agentId,
          reason: event.reason,
          estimated: event.estimated,
        });
        const atSet = members.filter((t) => t.createdAt.getTime() <= event.at.getTime()).map((t) => ({ id: t.id, ref: t.ref, size: t.size }));
        await tx.insert(milestoneScopes).values({
          milestoneId: m.id,
          at: event.at,
          kind: event.kind,
          tickets: atSet,
          ticketCount: atSet.length,
          totalPoints: atSet.reduce((n, t) => n + milestonePoints(t.size), 0),
          estimated: true,
        });
      }
      await seedMembers(tx, m.id, members);
      return true;
    });
    if (didFill) filled++;
  }
  return filled;
}

async function seedMembers(tx: Db, milestoneId: string, members: MemberRow[]) {
  for (const t of members) {
    await tx.insert(milestoneMembers).values({ milestoneId: milestoneId, ticketId: t.id, joinedAt: t.createdAt, estimated: true }).onConflictDoNothing();
    const [same] = await tx.select({ id: milestoneHistory.id }).from(milestoneHistory).where(and(eq(milestoneHistory.milestoneId, milestoneId), eq(milestoneHistory.kind, "joined"), eq(milestoneHistory.ticketId, t.id))).limit(1);
    if (!same) await tx.insert(milestoneHistory).values({ milestoneId: milestoneId, kind: "joined", ticketId: t.id, at: t.createdAt, actorKind: "system", estimated: true, reason: "Estimated from when the ticket was created" });
  }
  if (members.length && members.every((t) => t.state === "done")) {
    const finishedAt = new Date(Math.max(...members.map((t) => t.changedAt.getTime())));
    const [done] = await tx.select({ id: milestoneHistory.id }).from(milestoneHistory).where(and(eq(milestoneHistory.milestoneId, milestoneId), eq(milestoneHistory.kind, "done"))).limit(1);
    if (!done) await tx.insert(milestoneHistory).values({ milestoneId: milestoneId, kind: "done", at: finishedAt, lastFinishedAt: finishedAt, actorKind: "system", estimated: true, reason: "Estimated from when its last ticket finished" });
  }
}

/** A package contains current membership, without the original date-setting
 * event. Use the import instant for the estimated snapshot so all members count. */
export async function initialiseImportedMilestones(db: Db, ids: string[]) {
  if (!ids.length) return;
  const at = new Date();
  const imported = await db.select().from(milestones).where(inArray(milestones.id, ids));
  const members = await currentMilestoneMembers(db, ids);
  for (const m of imported) {
    await seedMembers(db, m.id, members.get(m.id) ?? []);
    if (!m.targetDate) continue;
    await db.insert(milestoneHistory).values({ milestoneId: m.id, kind: "date_set", at, newDate: m.targetDate, actorKind: "system", estimated: true });
    await recordMilestoneScope(db, m.id, at, "date_set", true);
  }
}
