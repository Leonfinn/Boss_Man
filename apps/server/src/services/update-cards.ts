/**
 * The two update faults of DR-085 / BOS-3246 (design section 10, rows 6b and 6c), read from the update cards' own stored end
 * (`decisions.context.result`, card-end.ts and self-deploy.ts `finished`), the way the ledger reconciles blocker waits:
 *
 *  - `update-cancelled-unattended` (C1): a card whose update ended "cancelled" by someone other than the owner's press. The
 *    owner's press stamps `by: "owner"` (deploy-wait.ts cancel). Today nothing else stamps "cancelled"; this is the tripwire
 *    for the day something does (and `CardEnd` now requires a `by` on a cancel, so a new caller cannot leave it out). A cancel
 *    with no `by` counts as the owner's only when it carries the owner's press wording; otherwise it is unattended.
 *  - `card-closed-not-live` (C2): a card that closed (deployed, partial, failed, rolled back or refused) while the server that is
 *    running is not on its commit and no newer update has started. The ledger gives the swap 10 minutes (the old server keeps
 *    answering for a moment after the host says deployed).
 *
 * Both start a row in `expectations` (once: the unique start) at the time the card ended; the rules in stuck-ledger.ts check them.
 */
import { and, desc, eq, gt, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { decisions } from "../db/schema.js";
import { commitIsLive } from "./go-live-wait.js";

/** How far back the reconcile reads: an end older than this was dealt with or is history. */
const LOOK_BACK_MS = 24 * 3_600_000;

/** The owner's own Cancel wording (deploy-wait.ts), the only cancel that existed before `by` was stamped. */
const OWNER_PRESS_WORDS = /^cancelled by the owner\b/i;
/** The results that close a server update card (self-deploy.ts `finished`) with the commit possibly not running. */
const CLOSED_RESULTS = new Set(["deployed", "partial", "failed", "rolled_back", "rejected"]);

type EndedCard = { id: string; companyId: string; commit: string | null; target: string | null; result: string; message: string; by: string | null; at: Date };

async function endedCards(db: Db, since: Date): Promise<EndedCard[]> {
  const rows = await db
    .select({ id: decisions.id, companyId: decisions.companyId, context: decisions.context })
    .from(decisions)
    .where(and(sql`${decisions.context}->>'type' = 'self_deploy'`, sql`${decisions.context}->'result'->>'at' >= ${since.toISOString()}`))
    .orderBy(desc(decisions.createdAt))
    .limit(100);
  const out: EndedCard[] = [];
  for (const r of rows) {
    const c = r.context as { commit?: unknown; target?: unknown; result?: { result?: unknown; message?: unknown; by?: unknown; at?: unknown } };
    const res = c.result;
    if (!res || typeof res.result !== "string" || typeof res.at !== "string") continue;
    const at = new Date(res.at);
    if (Number.isNaN(at.getTime())) continue;
    out.push({ id: r.id, companyId: r.companyId, commit: typeof c.commit === "string" ? c.commit : null, target: typeof c.target === "string" ? c.target : null, result: res.result, message: typeof res.message === "string" ? res.message : "", by: typeof res.by === "string" ? res.by : null, at });
  }
  return out;
}

export type StartExpectation = (e: { companyId: string; kind: "update-cancelled-unattended" | "card-closed-not-live"; subject: string; ref: Record<string, unknown>; startedAt: Date }) => Promise<void>;

/** Starts the rows for update cards that ended in the last 24 hours. Idempotent: the same end starts the same row. Returns how many it wrote or re-wrote. */
export async function startUpdateCardExpectations(db: Db, t: Date, start: StartExpectation): Promise<number> {
  let n = 0;
  for (const c of await endedCards(db, new Date(t.getTime() - LOOK_BACK_MS))) {
    // The owner's own press is the one cancel that is not a fault. A cancel with no `by` is a record from before the field
    // existed (or one a caller wrote without it): it is the owner's only when it carries the owner's press wording, which was the
    // one cancel there was. Anything else, a missing `by` included, is unattended.
    if (c.result === "cancelled" && !(c.by === "owner" || (!c.by && OWNER_PRESS_WORDS.test(c.message)))) {
      await start({ companyId: c.companyId, kind: "update-cancelled-unattended", subject: c.id, ref: { commit: c.commit, by: c.by ?? "no one recorded", message: c.message.slice(0, 200) }, startedAt: c.at });
      n++;
    }
    // Every end that closes the card with the server not on its commit: the swap said deployed, or the update failed, was
    // only partly done, was rolled back or was refused. `nothing_new` and `running` are not ends that leave a loose commit.
    if (CLOSED_RESULTS.has(c.result) && c.target === "server" && c.commit) {
      await start({ companyId: c.companyId, kind: "card-closed-not-live", subject: c.id, ref: { commit: c.commit, result: c.result, closedAt: c.at.toISOString() }, startedAt: c.at });
      n++;
    }
  }
  return n;
}

/** A newer server update card than this one exists (answered, open or withdrawn): this update was superseded, so it is not a loose end. */
async function supersededBy(db: Db, companyId: string, cardId: string): Promise<boolean> {
  const [card] = await db.select({ createdAt: decisions.createdAt }).from(decisions).where(eq(decisions.id, cardId));
  if (!card) return false;
  const [newer] = await db
    .select({ id: decisions.id })
    .from(decisions)
    .where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'type' = 'self_deploy'`, sql`${decisions.context}->>'target' = 'server'`, gt(decisions.createdAt, card.createdAt)))
    .limit(1);
  return !!newer;
}

/** Why the update's commit is no longer a loose end (running, or superseded), or null while it is. `live` is this process's own commit (BOSSMAN_COMMIT). */
export async function updateEndMetReason(db: Db, p: { companyId: string; cardId: string; commit: unknown; live: string | null }): Promise<string | null> {
  if (typeof p.commit !== "string" || !p.commit) return "no commit is recorded on that update";
  const want = p.commit.toLowerCase();
  const live = p.live?.toLowerCase() ?? null;
  if (live && (live === want || live.startsWith(want) || want.startsWith(live))) return "the server runs that commit";
  if (await commitIsLive(db, p.companyId, p.commit, "server", { serverFallback: p.live })) return "the server runs that commit or a later one";
  if (await supersededBy(db, p.companyId, p.cardId)) return "a newer update was started";
  return null;
}
