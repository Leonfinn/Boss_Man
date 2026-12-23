// BOS-4626: the Board, the tickets tool and the end sweep must agree on a watch's end date. This server-side look-up
// gathers the parent and folded builds a check ticket depends on and applies boardWatchEnd with their criteria, so a
// check ticket with folded criteria shows the same end the sweep uses and no-code merged tickets get their end too.
import { inArray } from "drizzle-orm";
import { boardWatchEnd, readCriteria, type WatchEnd, type WatchEndTicket } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { checkTicketLinks, tickets } from "../db/schema.js";

export type WatchEndRow = Pick<
  typeof tickets.$inferSelect,
  "id" | "mergeCommit" | "mergedAt" | "liveAt" | "watchUntil" | "acceptanceCriteria" | "checksTicketId" | "checksCriterion" | "goLiveWait" | "systemState" | "outcome"
>;

const landed = (t: { mergeCommit: string | null; mergedAt: Date | null }): boolean => !!(t.mergeCommit || t.mergedAt);

/** The watch end of each watching row given: criteria-aware, including a check ticket's folded builds. */
export async function watchEndsFor(db: Db, rows: readonly WatchEndRow[]): Promise<Map<string, WatchEnd>> {
  // not state: locals of this one read, rebuilt from the database on every call.
  const out = new Map<string, WatchEnd>();
  const watching = rows;
  if (!watching.length) return out;
  const checks = watching.filter((r) => !landed(r) && r.checksTicketId);
  const parentIds = [...new Set(checks.map((r) => r.checksTicketId!))];
  // not state: a local of this one read.
  const parents = new Map<string, typeof tickets.$inferSelect>();
  if (parentIds.length) for (const p of await db.select().from(tickets).where(inArray(tickets.id, parentIds))) parents.set(p.id, p);
  const links = checks.length ? await db.select().from(checkTicketLinks).where(inArray(checkTicketLinks.checkTicketId, checks.map((r) => r.id))) : [];
  const foldedIds = [...new Set(links.map((l) => l.ticketId))];
  // not state: a local of this one read.
  const folded = new Map<string, typeof tickets.$inferSelect>();
  if (foldedIds.length) for (const b of await db.select().from(tickets).where(inArray(tickets.id, foldedIds))) folded.set(b.id, b);

  for (const r of watching) {
    if (landed(r)) {
      out.set(r.id, boardWatchEnd(r));
      continue;
    }
    if (!r.checksTicketId) {
      out.set(r.id, { endsAt: null, explicit: false });
      continue;
    }
    const p = parents.get(r.checksTicketId);
    if (!p || !landed(p) || (p.goLiveWait && !p.liveAt)) {
      out.set(r.id, { endsAt: null, explicit: false });
      continue;
    }
    const n = r.checksCriterion ?? 1;
    const pcrit = readCriteria(p.acceptanceCriteria)[n - 1];
    const parentTicket: WatchEndTicket = { mergeCommit: p.mergeCommit, mergedAt: p.mergedAt, liveAt: p.liveAt, watchUntil: p.watchUntil, acceptanceCriteria: pcrit ? [pcrit] : [] };
    const foldedTickets: WatchEndTicket[] = [];
    let pending = false;
    for (const l of links.filter((x) => x.checkTicketId === r.id)) {
      const b = folded.get(l.ticketId);
      if (!b || b.outcome === "cancelled") continue;
      if (!landed(b)) continue;
      // A folded build merged but still waiting for go-live holds the check's end, as the sweep does.
      if (b.goLiveWait && !b.liveAt) {
        pending = true;
        break;
      }
      const bcrit = readCriteria(b.acceptanceCriteria)[l.criterion - 1];
      foldedTickets.push({ mergeCommit: b.mergeCommit, mergedAt: b.mergedAt, liveAt: b.liveAt, watchUntil: b.watchUntil, acceptanceCriteria: bcrit ? [bcrit] : [] });
    }
    if (pending) {
      out.set(r.id, { endsAt: null, explicit: false });
      continue;
    }
    out.set(r.id, boardWatchEnd({ mergeCommit: r.mergeCommit, mergedAt: r.mergedAt, liveAt: r.liveAt, watchUntil: r.watchUntil }, parentTicket, foldedTickets));
  }
  return out;
}
