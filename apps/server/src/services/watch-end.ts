// BOS-4626: the Board, the tickets tool and the end sweep must agree on a watch's end date. This server-side look-up
// gathers the parent and folded builds a check ticket depends on and applies boardWatchEnd with their criteria, so a
// check ticket with folded criteria shows the same end the sweep uses and no-code merged tickets get their end too.
import { and, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { boardWatchEnd, hasLanded, readCriteria, type WatchEnd, type WatchEndTicket } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { checkTicketLinks, tickets } from "../db/schema.js";

export type WatchEndRow = Pick<
  typeof tickets.$inferSelect,
  "id" | "companyId" | "mergeCommit" | "noCode" | "mergedAt" | "liveAt" | "watchUntil" | "acceptanceCriteria" | "stateNote" | "checksTicketId" | "checksCriterion" | "goLiveWait" | "systemState" | "outcome"
>;

/** The watch end of each watching row given: criteria-aware, including a check ticket's folded builds. */
export async function watchEndsFor(db: Db, rows: readonly WatchEndRow[]): Promise<Map<string, WatchEnd>> {
  // not state: locals of this one read, rebuilt from the database on every call.
  const out = new Map<string, WatchEnd>();
  if (!rows.length) return out;
  const checks = rows.filter((r) => !hasLanded(r) && r.checksTicketId);
  const parentIds = [...new Set(checks.map((r) => r.checksTicketId!))];
  // not state: a local of this one read.
  const parents = new Map<string, typeof tickets.$inferSelect>();
  if (parentIds.length) for (const p of await db.select().from(tickets).where(inArray(tickets.id, parentIds))) parents.set(p.id, p);
  const links = checks.length ? await db.select().from(checkTicketLinks).where(inArray(checkTicketLinks.checkTicketId, checks.map((r) => r.id))) : [];
  const foldedIds = [...new Set(links.map((l) => l.ticketId))];
  // not state: a local of this one read.
  const folded = new Map<string, typeof tickets.$inferSelect>();
  if (foldedIds.length) for (const b of await db.select().from(tickets).where(inArray(tickets.id, foldedIds))) folded.set(b.id, b);
  // BOS-4626: a landed build's own watch end ignores criteria already reported and criteria tied to an open check
  // ticket, as buildWatchSweep does; gather those ties in two batched reads.
  // not state: local sets of this one read.
  const tied = new Map<string, Set<number>>();
  const landed = rows.filter((r) => hasLanded(r));
  if (landed.length) {
    const ids = landed.map((r) => r.id);
    const add = (ticketId: string | null, criterion: number | null) => {
      if (!ticketId || criterion === null) return;
      const set = tied.get(ticketId) ?? new Set<number>();
      set.add(criterion - 1);
      tied.set(ticketId, set);
    };
    for (const o of await db.select({ ticketId: tickets.checksTicketId, criterion: tickets.checksCriterion }).from(tickets).where(and(inArray(tickets.checksTicketId, ids), ne(tickets.systemState, "done"), isNotNull(tickets.checksCriterion)))) add(o.ticketId, o.criterion);
    for (const l of await db
      .select({ ticketId: checkTicketLinks.ticketId, criterion: checkTicketLinks.criterion })
      .from(checkTicketLinks)
      .innerJoin(tickets, eq(tickets.id, checkTicketLinks.checkTicketId))
      .where(and(inArray(checkTicketLinks.ticketId, ids), ne(tickets.systemState, "done")))) add(l.ticketId, l.criterion);
  }

  for (const r of rows) {
    if (hasLanded(r)) {
      out.set(
        r.id,
        boardWatchEnd({
          mergeCommit: r.mergeCommit,
          noCode: r.noCode,
          mergedAt: r.mergedAt,
          liveAt: r.liveAt,
          watchUntil: r.watchUntil,
          acceptanceCriteria: r.acceptanceCriteria,
          stateNote: r.stateNote,
          skipCriteria: tied.get(r.id),
        }),
      );
      continue;
    }
    if (!r.checksTicketId) {
      out.set(r.id, { endsAt: null, explicit: false });
      continue;
    }
    const p = parents.get(r.checksTicketId);
    if (!p || !hasLanded(p) || (p.goLiveWait && !p.liveAt) || (r.companyId && p.companyId !== r.companyId)) {
      out.set(r.id, { endsAt: null, explicit: false });
      continue;
    }
    const n = r.checksCriterion ?? 1;
    const pcrit = readCriteria(p.acceptanceCriteria)[n - 1];
    const parentTicket: WatchEndTicket = { mergeCommit: p.mergeCommit, noCode: p.noCode, mergedAt: p.mergedAt, liveAt: p.liveAt, watchUntil: p.watchUntil, acceptanceCriteria: pcrit ? [pcrit] : [] };
    const foldedTickets: WatchEndTicket[] = [];
    let pending = false;
    for (const l of links.filter((x) => x.checkTicketId === r.id)) {
      const b = folded.get(l.ticketId);
      if (!b || b.outcome === "cancelled") continue;
      if (!hasLanded(b)) continue;
      if (r.companyId && b.companyId !== r.companyId) continue;
      // A folded build merged but still waiting for go-live holds the check's end, as the sweep does.
      if (b.goLiveWait && !b.liveAt) {
        pending = true;
        break;
      }
      const bcrit = readCriteria(b.acceptanceCriteria)[l.criterion - 1];
      foldedTickets.push({ mergeCommit: b.mergeCommit, noCode: b.noCode, mergedAt: b.mergedAt, liveAt: b.liveAt, watchUntil: b.watchUntil, acceptanceCriteria: bcrit ? [bcrit] : [] });
    }
    if (pending) {
      out.set(r.id, { endsAt: null, explicit: false });
      continue;
    }
    out.set(r.id, boardWatchEnd({ mergeCommit: r.mergeCommit, noCode: r.noCode, mergedAt: r.mergedAt, liveAt: r.liveAt, watchUntil: r.watchUntil }, parentTicket, foldedTickets));
  }
  return out;
}
