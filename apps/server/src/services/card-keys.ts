// BOS-4788: `decisions.dedupe_key` is unique across every status and raisers insert with "on conflict do nothing", so a
// card that is no longer open silences the next raise of its problem until it lets go of the key.
import { and, eq, ne, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { decisions } from "../db/schema.js";

export const REPEAT_AFTER_MS = 24 * 60 * 60_000;

/** "once": this key is raised once ever. A number: how long after its answer an unchanged problem stays quiet. */
export type Repeat = "once" | number;

const notOpen = (key: string) => and(eq(decisions.dedupeKey, key), ne(decisions.status, "open"));

/** Call just before raising `key`. A card answered `keep` ("Skip for now") holds the key however old it is. */
export async function releaseAnsweredKey(db: Db, key: string, repeat: Repeat = REPEAT_AFTER_MS, now = new Date(), keep?: string): Promise<void> {
  if (repeat === "once") return;
  const before = new Date(now.getTime() - repeat).toISOString();
  await db
    .update(decisions)
    .set({ dedupeKey: null })
    .where(and(notOpen(key), sql`coalesce(${decisions.answeredAt}, ${decisions.createdAt}) <= ${before}::timestamptz`, keep ? sql`${decisions.answer} is distinct from ${keep}` : undefined));
}

/** The code saw the problem gone, so its return is news: no quiet period. */
export async function releaseClearedKey(db: Db, key: string): Promise<void> {
  await db.update(decisions).set({ dedupeKey: null }).where(notOpen(key));
}
