// BOS-4286: one-off clean-up of the owner's Decisions queue when this change goes live.
// Closes already-open stale-blocker alerts (which now go to the CEO only) and already-open "Got it"
// report cards whose ticket is done, recording the reason on each card for the owner's audit list
// (decisions.recentlyAdvised) and the activity log. Guarded by a settings row so it runs once and
// never closes future report cards or future CEO-only stale-blocker alerts on later restarts.
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { decisions, settings, tickets } from "../db/schema.js";
import { closeCardBySystem } from "./card-validity.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Guard key in `settings` so the one-off clean-up runs once after deploy. */
export const QUEUE_CLEANUP_DONE = "decisions_queue_cleanup:bos-4286";

export const STALE_BLOCKER_CLEANUP_NOTE =
  "One-off queue clean-up (BOS-4286): stale-blocker alerts now go to the CEO only and never to the owner's queue.";
export const REPORT_CARD_CLEANUP_NOTE =
  "One-off queue clean-up (BOS-4286): this ticket is already done and reported in chat.";

/**
 * Closes open stale-blocker alerts and open done-ticket report cards, leaving every other open card untouched.
 * Each closed card gets `status: "withdrawn"` and `context.withdrawn` via `closeCardBySystem`, so it appears
 * in the owner's audit list (`decisions.recentlyAdvised`) and activity log with its plain-words reason.
 */
export async function cleanupOwnerDecisionsQueue(
  db: Db,
  opts: { now?: () => Date } = {},
): Promise<{ staleBlockers: number; reportCards: number }> {
  const now = opts.now ?? (() => new Date());

  const openStale = await db
    .select({ id: decisions.id, companyId: decisions.companyId, question: decisions.question })
    .from(decisions)
    .where(and(eq(decisions.status, "open"), or(eq(decisions.kind, "stale_blocker"), sql`${decisions.context}->>'type' = 'stale_blocker'`)));

  let staleBlockers = 0;
  for (const d of openStale) {
    if (await closeCardBySystem(db, d, STALE_BLOCKER_CLEANUP_NOTE, { now })) staleBlockers++;
  }

  const openReports = await db
    .select({ id: decisions.id, companyId: decisions.companyId, question: decisions.question, context: decisions.context })
    .from(decisions)
    .where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'report_ready'`));

  const reportTicketIds = [
    ...new Set(
      openReports.flatMap((d) => {
        const tid = (d.context as { ticketId?: unknown } | null)?.ticketId;
        return typeof tid === "string" && UUID_RE.test(tid) ? [tid] : [];
      }),
    ),
  ];
  const ticketStates = new Map(
    (reportTicketIds.length
      ? await db
          .select({ id: tickets.id, companyId: tickets.companyId, state: tickets.systemState })
          .from(tickets)
          .where(inArray(tickets.id, reportTicketIds))
      : []
    ).map((t) => [`${t.companyId}:${t.id}`, t.state] as const),
  );

  let reportCards = 0;
  for (const d of openReports) {
    const tid = (d.context as { ticketId?: unknown } | null)?.ticketId;
    if (typeof tid !== "string" || ticketStates.get(`${d.companyId}:${tid}`) !== "done") continue;
    if (await closeCardBySystem(db, d, REPORT_CARD_CLEANUP_NOTE, { now })) reportCards++;
  }

  return { staleBlockers, reportCards };
}

/**
 * Runs the one-off queue clean-up once on leader promotion, guarded by `QUEUE_CLEANUP_DONE` in `settings`.
 * A failure leaves the guard unset so the next start retries. Never throws.
 */
export async function cleanupOwnerDecisionsQueueOnce(
  db: Db,
  log: (message: string) => void = (m) => console.warn(m),
  opts: { now?: () => Date } = {},
): Promise<{ applied: boolean; staleBlockers: number; reportCards: number }> {
  try {
    const [done] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, QUEUE_CLEANUP_DONE));
    if (done) return { applied: false, staleBlockers: 0, reportCards: 0 };
    const { staleBlockers, reportCards } = await cleanupOwnerDecisionsQueue(db, opts);
    const at = (opts.now ?? (() => new Date()))().toISOString();
    await db
      .insert(settings)
      .values({ key: QUEUE_CLEANUP_DONE, value: { at, staleBlockers, reportCards } })
      .onConflictDoNothing();
    if (staleBlockers || reportCards) {
      log(
        `owner decisions queue clean-up (BOS-4286): closed ${staleBlockers} stale-blocker alert${staleBlockers === 1 ? "" : "s"} and ${reportCards} done-ticket report card${reportCards === 1 ? "" : "s"}.`,
      );
    }
    return { applied: true, staleBlockers, reportCards };
  } catch (err) {
    log(`owner decisions queue clean-up (BOS-4286) failed, will retry on next start: ${err instanceof Error ? err.message : String(err)}`);
    return { applied: false, staleBlockers: 0, reportCards: 0 };
  }
}
